'use strict'
// brain/mining (strip mining) on REAL mineflayer-pathfinder + prismarine-physics (tools/ladderlab/world over test/nav.helpers): offline,
// virtual time, no server. The module is loaded through its own register(api), started by its own chat commands ("mine 5 coal", "stop mining",
// "resume mining", "haul mining") and run as its own scheduler task (task.run(ctx)); a restart is a second register(api) on the same state
// directory followed by start(). The navigator is wired as brain/index.js wires it (api.tryGoto passes opts through) and runs at its PRODUCTION
// default `escalate: true`: a go-to the plain planner cannot solve digs, bridges and pillars unless the caller passes escalate: false.
//
// Model rules (what the lab enforces; anything else is refused and recorded in sim.refused):
//   - dig: the eye must be within 4.5 blocks of the block (eye to the nearest point of its cube) and see it (a clear ray from the eye to its
//     centre or one of its six face points, as brain/los.js asks). Dig time is prismarine-block's vanilla digTime for the tool in hand, 5x slower
//     while airborne. Drops are ITEM ENTITIES at the block (stone -> cobblestone, ores -> their drop only with a tool that harvests them): they
//     fall to the ground and are picked up after 10 ticks when the player's box grown by 1 sideways and 0.5 up/down touches them (vanilla).
//   - place: target cell empty, eye to the clicked face within 4.5, the reference block in view, never a solid block into the player's box.
//   - gravel and sand fall (2 ticks after the block under them goes) to the first non-empty cell below, like a falling block entity.
//   - light: block light 14 at a torch, minus 1 per block of (Manhattan) distance; 0 elsewhere (a dark mine).
//   - fairness: every physics tick moves under 0.35 blocks; the only larger steps are the pathfinder's recentring on an idle tick.
// NOT modelled (unproven on a live server): mobs, hunger, fall damage, lava/water FLOW (the liquids here are still source blocks), light occlusion,
// server-side inventory desync and placement packet latency, chunk loading, item merging and despawn, tool wear.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const Module = require('node:module')
const { rig, Vec3, mcData, goals } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSafehand = require('../brain/safehand')
const losLib = require('../brain/los')
const MINING_CONFIG = require('../brain/mining/config.json')

const REACH = 4.5
const key = (p) => `${p.x},${p.y},${p.z}`
const cellKey = (a) => a.join(',')

// ---------------------------------------------------------------- mutants ----------------------------------------------------------------

// Load `entry` with production files changed: mutations = { '../brain/x/file': [[from, to], ...] }. The mutated files are compiled from their
// changed text and every module between them and `entry` (`reload`) is compiled fresh against them; the require cache is restored afterwards.
function loadMutated(entry, mutations, reload = []) {
  const saved = new Map()
  const remember = (file) => { if (!saved.has(file)) saved.set(file, require.cache[file]) }
  try {
    for (const [rel, changes] of Object.entries(mutations)) {
      const file = require.resolve(rel)
      let source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
      for (const [a, b] of changes) {
        assert.ok(source.includes(a), `the mutation target is still in ${rel}: ${a}`)
        source = source.split(a).join(b)
      }
      remember(file)
      const copy = new Module(file, module)
      copy.filename = file
      copy.paths = Module._nodeModulePaths(path.dirname(file))
      copy._compile(source, file)
      copy.loaded = true
      require.cache[file] = copy
    }
    const mutated = new Set(Object.keys(mutations).map(rel => require.resolve(rel)))
    for (const rel of [...reload, entry]) { const file = require.resolve(rel); if (mutated.has(file)) continue; remember(file); delete require.cache[file] }
    return require(entry)
  } finally {
    for (const [file, mod] of saved) { if (mod) require.cache[file] = mod; else delete require.cache[file] }
  }
}
// brain/mining with production files changed (every file between the mutated one and index.js compiled fresh against it)
const MINING_CHAIN = ['../brain/excavation/move', '../brain/mining/sight', '../brain/mining/tools', '../brain/mining/worksite', '../brain/mining/shaft', '../brain/mining/exit', '../brain/mining/engine']
const miningWith = (mutations) => loadMutated('../brain/mining', mutations, MINING_CHAIN)

// ---------------------------------------------------------------- virtual time, step log, fairness ----------------------------------------------------------------

function virtualTime(context, sim, bot) {
  const began = Date.now()
  context.mock.method(Date, 'now', () => began + sim.now())
  const timers = new Set(), realClear = global.clearTimeout
  context.mock.method(global, 'setTimeout', (fn, ms = 0, ...args) => {
    const handle = { at: sim.now() + Math.max(0, ms), fn, args, unref: () => handle, ref: () => handle, hasRef: () => false }
    timers.add(handle)
    return handle
  })
  context.mock.method(global, 'clearTimeout', handle => { if (!timers.delete(handle)) realClear(handle) })
  bot.on('physicsTick', () => {
    for (const handle of [...timers]) if (handle.at <= sim.now() && timers.delete(handle)) handle.fn(...handle.args)
  })
}
function stepLog(sim, bot) {
  const steps = []
  let last = bot.entity.position.clone()
  const snapped = (value, before) => value !== before && Math.abs(value - Math.floor(value) - 0.5) < 1e-9
  bot.on('physicsTick', () => {
    const here = bot.entity.position
    const idle = Object.values(bot.controlState).every(held => !held)
    steps.push({ tick: sim.ticks, distance: Math.hypot(here.x - last.x, here.z - last.z), recentred: idle && (snapped(here.x, last.x) || snapped(here.z, last.z)), at: here.clone() })
    last = here.clone()
  })
  return steps
}
const walkedOf = steps => steps.reduce((sum, step) => sum + step.distance, 0)

// every dig and place allowed by `digOk` / `placeOk` (default: none), nothing refused; every walk plain; every tick a physics step
function playedFairly(sim, walks, steps, { digOk = () => false, placeOk = () => false, plain = true } = {}) {
  assert.deepEqual(sim.dug.filter(dig => !digOk(dig)), [], 'no unauthorised dig')
  assert.deepEqual(sim.placed.filter(place => !placeOk(place)), [], 'no unauthorised placement')
  assert.deepEqual(sim.placed.filter(place => !place.faceSeen), [], 'every placement clicked a face in view')
  assert.deepEqual(sim.refused, [], 'nothing refused (reach, line of sight, occupied cell)')
  if (plain) for (const walk of walks) assert.deepEqual([walk.escalate, !!walk.startAtDig], [false, false], 'a plain walk: ' + JSON.stringify(walk))
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  const biggest = Math.max(0, ...physics.map(step => step.distance))
  assert.ok(biggest < 0.35, JSON.stringify(physics.filter(step => step.distance >= 0.35)))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  assert.ok(snaps.length <= walks.length, JSON.stringify({ snaps, walks: walks.length }))
  return { ticks: steps.length, walked: +walkedOf(steps).toFixed(1), maxPhysicsStep: +biggest.toFixed(3), snaps: snaps.length, walks: walks.length, digs: sim.dug.length, places: sim.placed.length }
}
function tmpDir(context, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

// ---------------------------------------------------------------- reach, sight, digging with real dig times, item entities, gravity, light ----------------------------------------------------------------

const FACE_POINTS = [[0, 0, 0], [0.45, 0, 0], [-0.45, 0, 0], [0, 0.45, 0], [0, -0.45, 0], [0, 0, 0.45], [0, 0, -0.45]]
const DROPS = { stone: 'cobblestone', cobblestone: 'cobblestone', deepslate: 'cobbled_deepslate', coal_ore: 'coal', deepslate_coal_ore: 'coal', iron_ore: 'raw_iron', deepslate_iron_ore: 'raw_iron', dirt: 'dirt', grass_block: 'dirt', andesite: 'andesite', gravel: 'gravel', sand: 'sand', chest: 'chest', torch: 'torch' }
const FALLS = /^(gravel|sand|red_sand)$/

function installHands(sim, bot) {
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const hitDistance = (block) => {
    const e = eye(), p = block.position
    const d = (v, lo) => Math.max(lo - v, 0, v - (lo + 1))
    return Math.hypot(d(e.x, p.x), d(e.y, p.y), d(e.z, p.z))
  }
  const seen = (block) => FACE_POINTS.some(([dx, dy, dz]) => {
    const from = eye(), point = block.position.offset(0.5 + dx, 0.5 + dy, 0.5 + dz), offset = point.minus(from), length = offset.norm()
    if (length < 1e-6) return true
    const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.01)
    return !!hit && key(hit.position) === key(block.position)
  })

  // item entities (vanilla pickup box, 10 tick delay; they fall 0.4 a tick onto the first solid block)
  let nextId = 1000
  const pickups = []
  const spawn = (name, count, at) => {
    const entity = { id: ++nextId, name: 'item', displayName: 'Item', type: 'object', position: at.clone(), height: 0.25, age: 0, itemName: name, count, getDroppedItem: () => ({ name, count }) }
    bot.entities[entity.id] = entity
    return entity
  }
  bot.on('physicsTick', () => {
    const p = bot.entity.position
    for (const entity of Object.values(bot.entities)) {
      if (entity.name !== 'item') continue
      const e = entity.position, ny = e.y - 0.4, under = bot.blockAt(new Vec3(e.x, Math.floor(ny), e.z))
      if (under && under.boundingBox !== 'empty') e.y = Math.max(ny, Math.floor(ny) + 1)
      else e.y = ny
      if (++entity.age < 10) continue
      if (Math.abs(e.x - p.x) <= 1.3 + 0.125 && Math.abs(e.z - p.z) <= 1.3 + 0.125 && e.y + 0.25 >= p.y - 0.5 && e.y <= p.y + 2.3) {
        sim.give(entity.itemName, entity.count)
        delete bot.entities[entity.id]
        pickups.push({ name: entity.itemName, count: entity.count, tick: sim.ticks })
      }
    }
  })
  const lying = () => Object.values(bot.entities).filter(entity => entity.name === 'item').map(entity => ({ name: entity.itemName, count: entity.count, at: entity.position.floored().toArray() }))

  const refuse = (why, at) => { sim.refused.push({ tick: sim.ticks, why, at }); throw new Error('refused: ' + why) }
  bot.canDigBlock = (block) => !!block && block.diggable !== false && block.name !== 'air' && !/^(water|lava)$/.test(block.name) && hitDistance(block) <= REACH
  let digging = null
  bot.stopDigging = () => { if (digging) { const d = digging; digging = null; d.reject(new Error('Digging aborted')) } }
  bot.dig = async (block) => {
    const at = block.position.toArray(), name = block.name
    if (!bot.canDigBlock(block)) refuse('dig-out-of-reach', { at, d: +hitDistance(block).toFixed(2) })
    if (!seen(block)) refuse('dig-no-line-of-sight', at)
    const hand = bot.heldItem && bot.heldItem.count > 0 ? bot.heldItem : null
    const onGround = !!bot.entity.onGround
    const ms = block.digTime(hand ? hand.type : null, false, false, !onGround, [], {})
    const ticks = Math.max(1, Math.ceil(ms / 50))
    let airborneTicks = 0
    await new Promise((resolve, reject) => {
      let left = ticks
      const me = { reject: (e) => { bot.off('physicsTick', step); reject(e) } }
      const step = () => { if (!bot.entity.onGround) airborneTicks++; if (--left <= 0) { bot.off('physicsTick', step); if (digging === me) digging = null; resolve() } }
      me.at = at; me.name = name; me.started = sim.ticks
      digging = me
      bot.on('physicsTick', step)
    })
    if (sim.blockName(...at) !== name) throw new Error('the block changed while digging')
    sim.clear(...at)
    const feet = bot.entity.position.floored()
    sim.dug.push({ tick: sim.ticks, name, at, held: hand ? hand.name : null, onGround, airborneTicks, ticks, from: feet.toArray() })
    const harvest = block.harvestTools ? !!(hand && block.harvestTools[hand.type]) : true
    if (DROPS[name] && harvest) spawn(DROPS[name], 1, block.position.offset(0.5, 0.25, 0.5))
    bot.emit('blockUpdate', block, bot.blockAt(block.position))
  }
  // place: the target cell empty (not liquid), the reference block in view, the clicked face within reach; whether the clicked face itself was in view is recorded
  const inPlayer = (c) => { const p = bot.entity.position; return p.x - 0.3 < c.x + 1 && p.x + 0.3 > c.x && p.y < c.y + 1 && p.y + 1.8 > c.y && p.z - 0.3 < c.z + 1 && p.z + 0.3 > c.z }
  const faceSeen = (ref, face) => {
    const from = eye(), c = ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5)
    const toward = (from.x - c.x) * face.x + (from.y - c.y) * face.y + (from.z - c.z) * face.z
    if (toward <= 0) return false
    const offset = c.minus(from), length = offset.norm()
    const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.15)
    return !!hit && key(hit.position) === key(ref.position)
  }
  bot.placeBlock = async (ref, face) => {
    const held = bot.heldItem
    if (!held || held.count <= 0) refuse('nothing-in-hand')
    const t = ref.position.plus(face), at = [t.x, t.y, t.z]
    const cur = bot.blockAt(t)
    if (!cur || cur.boundingBox !== 'empty' || /water|lava/.test(cur.name)) refuse('cell-not-empty', at)
    const fc = ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5)
    if (eye().distanceTo(fc) > REACH) refuse('place-out-of-reach', { at, d: +eye().distanceTo(fc).toFixed(2) })
    if (!seen(ref)) refuse('place-no-line-of-sight', { at, ref: ref.position.toArray() })
    const name = held.name, sees = faceSeen(ref, face)
    if (!mcData.blocksByName[name]) refuse('not-a-block:' + name, at)
    if (name !== 'torch' && inPlayer(t)) refuse('player-in-the-way', at)
    sim.set(...at, name, name === 'chest' ? { facing: 'north', type: 'single', waterlogged: false } : {})
    held.count--
    sim.placed.push({ tick: sim.ticks, name, at, faceSeen: sees, ref: ref.position.toArray(), from: bot.entity.position.floored().toArray() })
    bot.emit('blockUpdate', cur, bot.blockAt(t))
  }
  const current = () => (digging ? { at: digging.at, name: digging.name, started: digging.started } : null)
  return { eye, hitDistance, seen, spawn, pickups, lying, current }
}

// gravel and sand fall into an empty cell under them (2 ticks after it opened), landing on the first non-empty cell below
function installGravity(sim, bot) {
  const pending = []
  const falls = []
  const rawClear = sim.clear
  sim.clear = (x, y, z) => { rawClear(x, y, z); pending.push({ x, y: y + 1, z, at: sim.ticks + 2 }) }
  bot.on('physicsTick', () => {
    for (let i = pending.length - 1; i >= 0; i--) {
      const p = pending[i]
      if (p.at > sim.ticks) continue
      pending.splice(i, 1)
      const name = sim.blockName(p.x, p.y, p.z)
      if (!FALLS.test(name)) continue
      let y = p.y
      while (bot.blockAt(new Vec3(p.x, y - 1, p.z)).boundingBox === 'empty' && !/water|lava/.test(sim.blockName(p.x, y - 1, p.z)) && y - 1 > sim.bounds.y0) y--
      if (y === p.y) continue
      sim.clear(p.x, p.y, p.z)
      sim.set(p.x, y, p.z, name)
      falls.push({ tick: sim.ticks, name, from: [p.x, p.y, p.z], to: [p.x, y, p.z] })
    }
  })
  return falls
}

// block light: 14 at a torch, minus one per block of Manhattan distance (no occlusion)
function installLight(sim, bot) {
  const raw = bot.blockAt.bind(bot)
  const torches = () => sim.placed.filter(p => p.name === 'torch' && raw(new Vec3(...p.at)).name === 'torch').map(p => p.at)
  bot.blockAt = (p, ...rest) => {
    const b = raw(p, ...rest)
    if (b) { let l = 0; for (const t of torches()) l = Math.max(l, 14 - Math.abs(t[0] - b.position.x) - Math.abs(t[1] - b.position.y) - Math.abs(t[2] - b.position.z)); b.light = l }
    return b
  }
}

// ---------------------------------------------------------------- the module host: chat, scheduler, task context ----------------------------------------------------------------

function makeCtx(sim, bot, { hook = () => {}, state = {}, resumed = false } = {}) {
  const waiters = []
  const abortError = () => Object.assign(new Error('aborted: cancelled'), { name: 'AbortError', reason: 'cancelled' })
  const ctx = {
    aborted: false, state, resumed, progressed: [],
    progress(text) { ctx.progressed.push(text) },
    abort(reason = 'user-stop') {
      if (ctx.aborted) return
      ctx.aborted = true
      for (const waiter of waiters.splice(0)) waiter(abortError())
      try { hook(reason) } catch {}
    },
    checkpoint() { if (ctx.aborted) throw abortError() },
    sleep: ms => new Promise((resolve, reject) => {
      if (ctx.aborted) return reject(abortError())
      const end = sim.now() + ms
      const tick = () => { if (sim.now() >= end) { bot.off('physicsTick', tick); const i = waiters.indexOf(waiter); if (i >= 0) waiters.splice(i, 1); resolve() } }
      const waiter = (error) => { bot.off('physicsTick', tick); reject(error) }
      waiters.push(waiter)
      bot.on('physicsTick', tick)
    }),
    onAbort(cb) {
      if (ctx.aborted) { cb(abortError()); return () => {} }
      waiters.push(cb)
      return () => { const i = waiters.indexOf(cb); if (i >= 0) waiters.splice(i, 1) }
    }
  }
  return ctx
}

// one bot in a lab world: the navigator at its production default (escalate: true), the lab's hands, chat commands and a scheduler stub
async function world(context, { pos, bounds, inv, build, prefix, dir = null }) {
  dir = dir || tmpDir(context, prefix)
  const lab = await rig({ make: makeLab, pos, bounds, inv }, build, { config: { escalate: true } })
  context.after(() => lab.close())
  const { sim, bot, nav } = lab
  assert.equal(nav.cfg.escalate, true, 'the production default: a go-to the plain planner cannot solve escalates unless told not to')
  virtualTime(context, sim, bot)
  bot.inventory.emptySlotCount = () => 36 - bot.inventory.items().reduce((n, item) => n + Math.ceil(item.count / ((mcData.itemsByName[item.name] || {}).stackSize || 64)), 0)
  bot.unequip = async () => { bot.heldItem = null; bot.emit('heldItemChanged', null) }
  const hands = installHands(sim, bot)
  const falls = installGravity(sim, bot)
  installLight(sim, bot)
  // containers (the work-site chest): a lab chest window with 27 slots, opened only with a clear ray within reach
  const chests = new Map()
  bot.openContainer = async (block) => {
    if (!hands.seen(block)) { sim.refused.push({ tick: sim.ticks, why: 'open-no-line-of-sight', at: block.position.toArray() }); throw new Error('refused: open-no-line-of-sight') }
    if (hands.hitDistance(block) > REACH) { sim.refused.push({ tick: sim.ticks, why: 'open-out-of-reach', at: block.position.toArray() }); throw new Error('refused: open-out-of-reach') }
    const k = key(block.position)
    const content = chests.get(k) || []
    chests.set(k, content)
    sim.opened.push({ tick: sim.ticks, at: block.position.toArray() })
    const take = (name, count) => { const it = bot.inventory.items().find(i => i.name === name); const n = Math.min(count, it ? it.count : 0); if (it) it.count -= n; return n }
    return {
      containerItems: () => content.filter(i => i.count > 0).map(i => ({ ...i, type: mcData.itemsByName[i.name].id })),
      deposit: async (type, meta, count) => { const name = mcData.items[type].name; const n = take(name, count); const slot = content.find(i => i.name === name && i.count < 64); if (slot) slot.count += n; else content.push({ name, count: n }) },
      withdraw: async (type, meta, count) => { const name = mcData.items[type].name; const slot = content.find(i => i.name === name); const n = Math.min(count, slot ? slot.count : 0); if (slot) slot.count -= n; sim.give(name, n); for (let i = content.length - 1; i >= 0; i--) if (!content[i].count) content.splice(i, 1) },
      close: () => {}
    }
  }
  sim.opened = []
  const walks = [], logs = [], said = [], submitted = [], cmds = [], cancels = []
  const navGoto = nav.goto.bind(nav)
  nav.goto = async (goal, opts = {}) => {
    const startTick = sim.ticks, res = await navGoto(goal, opts)
    walks.push({ label: opts.label, ok: res.ok, err: res.err, escalate: opts.escalate, startAtDig: opts.startAtDig, ticks: sim.ticks - startTick, at: sim.cell().toArray() })
    return res
  }
  const tryGoto = (goal, label, ms, o = {}) => nav.goto(goal, { ...o, label, ms })
  let running = null, runningCtx = null
  const scheduler = {
    submit: (task) => { submitted.push(task); return task },
    cancel: (name, why) => {
      cancels.push([name, why])
      for (let i = submitted.length - 1; i >= 0; i--) if (submitted[i].name === name) submitted.splice(i, 1)
      if (running && running.name === name && runningCtx) runningCtx.abort(why)
    },
    routine: () => {}, resumeParked: () => false, setEnabled: () => {}, isEnabled: () => false, on: () => {}, off: () => {},
    status: () => ({ running: running ? { name: running.name } : null, queue: submitted.map(t => ({ name: t.name })), parked: [] })
  }
  const api = {
    bot, ownerName: 'OGWO', PRIORITY: { EXCAVATE: 10, MINING_ORDER: 11, CHAT: 50 }, goals, safehand: makeSafehand({ bot }),
    tryGoto, gotoNear: (o) => nav.gotoNear(o), stopNav: () => { try { nav.stop('stopped') } catch {} },
    canSee: (target) => losLib.canSee(bot, target),
    scheduler, say: (text) => said.push(text), log: (tag, msg) => logs.push(`${sim.ticks} ${tag} ${msg}`), statePath: (name) => path.join(dir, name), now: () => Date.now(), dir,
    commands: { add: (command) => cmds.push(command) }
  }
  const chat = (text, user = 'OGWO') => {
    const t = text.toLowerCase()
    const command = cmds.find(entry => (typeof entry.match === 'function' ? entry.match(user, t) : entry.match.test(t)))
    assert.ok(command, `no module answers "${text}"`)
    const mark = said.length
    command.run(user, t, t)
    return said.slice(mark).join(' | ')
  }
  async function runQueued(maxTicks = 30000, { during = null, resumed = false } = {}) {
    const task = submitted.shift()
    assert.ok(task, 'a task was queued')
    const ctx = makeCtx(sim, bot, { hook: task.abort, state: task.state || {}, resumed })
    const mark = said.length, startTick = sim.ticks
    let done = false, error, value
    running = task; runningCtx = ctx
    Promise.resolve().then(() => task.run(ctx)).then(v => { value = v }, err => { error = err }).finally(() => { done = true; running = null; runningCtx = null })
    const watcher = during ? () => during(ctx) : null
    if (watcher) bot.on('physicsTick', watcher)
    await sim.run(() => done, maxTicks)
    if (watcher) bot.off('physicsTick', watcher)
    assert.ok(done, 'the task did not finish within ' + maxTicks + ' ticks: ' + JSON.stringify({ logs: logs.slice(-25), walks: walks.slice(-6), at: bot.entity.position, refused: sim.refused.slice(-5), said: said.slice(mark) }, null, 1))
    return { lines: said.slice(mark), ticks: sim.ticks - startTick, error, value, ctx, task }
  }
  const steps = stepLog(sim, bot)
  return { ...lab, dir, api, walks, logs, said, submitted, cmds, cancels, chat, runQueued, steps, hands, falls, chests }
}

// ================================================================ the mine ================================================================
// Solid stone (x -10..22, y 58..72, z -12..12). The bot stands at the east end of a 1x2 corridor (x -6..-1, z 0, feet y 64): coal's band
// is y 30..100, so the strip starts where it stands. The strip pattern is shortened (trunk 6, branches 4; production 48/16: a config value, not a
// physics rule) so the whole strip is dug and finished: trunk x 0..5 (z 0, east), junctions at x -1, 2, 5 with branches north (L) and south (R).
// Coal (the job's ore) lies in the walls, the ceiling, the trunk itself and the trunk's floor; iron ore is in the trunk; one coal is buried
// deep in the rock (x-ray check: never touched).
const START = [-0.5, 64, 0.5]
const CORRIDOR = []; for (let x = -6; x <= -1; x++) for (const y of [64, 65]) CORRIDOR.push([x, y, 0])
const PATTERN = { spacing: 3, trunkLength: 6, branchLength: 4 }
const OWN = { stone_pickaxe: 1, iron_pickaxe: 1, iron_shovel: 1, bread: 12, torch: 16, diamond: 3, oak_sapling: 4 }
const PERSONAL = ['stone_pickaxe', 'iron_pickaxe', 'iron_shovel', 'bread', 'diamond', 'oak_sapling']
const ORES = {
  '-2,64,-2': 'coal_ore',      // west wall of branch 0:L cell 2, feet level
  '0,65,-3': 'coal_ore',       // east wall of branch 0:L cell 3, head level
  '0,66,0': 'coal_ore',        // the trunk's ceiling over trunk cell 1
  '3,64,0': 'coal_ore',        // IN the trunk (cell 4): dug as part of the hallway
  '1,63,0': 'coal_ore',        // the floor of trunk cell 2: only from the side, at the end of the strip
  '4,65,0': 'iron_ore',        // the trunk's head cell 5 (iron: stone pickaxe or better)
  '10,64,0': 'coal_ore'        // buried in the rock beyond the end of the trunk: never seen, never dug
}
const HIDDEN = ['10,64,0']
const trunkCells = () => { const out = []; for (let x = 0; x <= 5; x++) for (const y of [64, 65]) out.push([x, y, 0]); return out }
const branchCells = () => { const out = []; for (const x of [-1, 2, 5]) for (const s of [-1, 1]) for (let k = 1; k <= 4; k++) for (const y of [64, 65]) out.push([x, y, s * k]); return out }
const PLAN = new Set([...trunkCells(), ...branchCells()].map(cellKey))

function buildMine(sim, { extra = () => {} } = {}) {
  sim.fill(-10, 58, -12, 22, 72, 12, 'stone')
  for (const cell of CORRIDOR) sim.clear(...cell)
  for (const [k, name] of Object.entries(ORES)) sim.set(...k.split(',').map(Number), name)
  extra(sim)
}

async function mineWorld(context, { extra, lib, inv = OWN, pos = START, dir = null, pattern = PATTERN, before = null, waypoints = null, state = null, ores = null, shaft = null, build = buildMine } = {}) {
  dir = dir || tmpDir(context, 'mining-physics-')
  if (waypoints) fs.writeFileSync(path.join(dir, 'waypoints.json'), JSON.stringify(waypoints))
  if (state) fs.writeFileSync(path.join(dir, 'mining-state.json'), JSON.stringify(state))
  const w = await world(context, { prefix: 'mining-physics-', dir, pos, bounds: { x0: -12, x1: 24, y0: 50, y1: 76, z0: -14, z1: 14 }, inv, build: sim => build(sim, { extra }) })
  if (before) before(w)
  // config values the scenario shortens (the strip's length; for the stairs, coal's depth), set while register(api) copies them and restored at once
  const saved = { pattern: MINING_CONFIG.pattern, ores: MINING_CONFIG.ores, shaft: MINING_CONFIG.shaft }
  const load = (l) => {
    MINING_CONFIG.pattern = { ...saved.pattern, ...pattern }
    if (ores) MINING_CONFIG.ores = { ...saved.ores, ...ores }
    if (shaft) MINING_CONFIG.shaft = { ...saved.shaft, ...shaft }
    try { return (l || require('../brain/mining'))(w.api) } finally { MINING_CONFIG.pattern = saved.pattern; MINING_CONFIG.ores = saved.ores; MINING_CONFIG.shaft = saved.shaft }
  }
  const mod = load(lib)
  const restart = (l = lib) => load(l)
  const ownKept = (except = {}) => { for (const item of PERSONAL) assert.equal(w.sim.count(item), (OWN[item] || 0) - (except[item] || 0), `the bot's own ${item}`) }
  const diskState = () => JSON.parse(fs.readFileSync(path.join(dir, 'mining-state.json'), 'utf8'))
  return { ...w, mod, restart, ownKept, diskState }
}
const oreCell = (k) => k.split(',').map(Number)
// the hallway plan, the ores in view of it, and the floor ore taken from the side; nothing else
const mineOnly = ({ extraDig = () => false } = {}) => ({
  digOk: dig => PLAN.has(cellKey(dig.at)) || (ORES[cellKey(dig.at)] && !HIDDEN.includes(cellKey(dig.at))) || extraDig(dig),
  placeOk: place => place.name === 'torch' && PLAN.has(cellKey(place.at))
})

// The strip audit shared by the scenarios that finish the whole strip: every hallway cell open, every ore in view dug, the hidden one untouched,
// every dig standing with the lowest tool that does the job, no cell dug twice, torches only on hallway floors, nothing lying around, the own kit kept.
function stripAudit(s, { keep = new Set(), torchesOk = true } = {}) {
  const { sim, hands } = s
  for (const k of PLAN) if (!keep.has(k)) assert.match(sim.blockName(...oreCell(k)), /^(air|torch)$/, 'hallway cell dug: ' + k)
  for (const [k, name] of Object.entries(ORES)) {
    if (HIDDEN.includes(k) || keep.has(k)) assert.equal(sim.blockName(...oreCell(k)), name, 'never seen, never dug: ' + k)
    else assert.equal(sim.blockName(...oreCell(k)), 'air', 'ore in view dug: ' + k)
  }
  for (const d of sim.dug) {
    assert.ok(d.onGround && d.airborneTicks === 0, 'dug standing on the ground: ' + JSON.stringify(d))
    const want = FALLS.test(d.name) || d.name === 'dirt' ? /_shovel$/ : /^stone_pickaxe$/
    assert.match(String(d.held), want, 'the lowest tool that does the job: ' + JSON.stringify(d))
  }
  const once = sim.dug.filter(d => !FALLS.test(d.name))
  assert.equal(new Set(once.map(d => cellKey(d.at))).size, once.length, 'no cell dug twice (gravel that fell back in aside)')
  if (torchesOk) {
    const torches = sim.placed.filter(p => p.name === 'torch')
    assert.ok(torches.length >= 1, 'it lit the dark hallways')
    for (const t of torches) { assert.ok(PLAN.has(cellKey(t.at)) || CORRIDOR.some(c => cellKey(c) === cellKey(t.at)), 'a torch on a hallway floor: ' + t.at); assert.deepEqual(t.ref, [t.at[0], t.at[1] - 1, t.at[2]]) }
    assert.equal(sim.count('torch'), OWN.torch - torches.length, 'every torch it used is on a hallway floor')
  }
  assert.deepEqual(hands.lying(), [], 'every drop picked up')
  const stone = sim.dug.filter(d => d.name === 'stone').length
  assert.equal(sim.count('cobblestone'), stone, 'every stone came back as cobblestone')
  s.ownKept()
}

// a plain walk (escalate: false) by the test itself while the world ticks: is the bot free to walk out?
async function walkOut(s, cell) {
  let res = null
  s.nav.goto(new goals.GoalBlock(...cell), { escalate: false, label: 'test: walk out', ms: 30000 }).then(r => { res = r }, e => { res = { ok: false, err: e.message } })
  await s.sim.run(() => res, 4000)
  return res || { ok: false, err: 'no result' }
}

// MP_DEBUG=1: every dig, walk, log line, placement, fall and pickup of the run
function debug(context, s) {
  if (!process.env.MP_DEBUG) return
  const { sim, walks, hands } = s
  const lines = [
    ...sim.dug.map(d => `DIG ${d.tick} ${d.name}@${d.at} ${d.held} ground:${d.onGround ? 1 : 0} air:${d.airborneTicks} t${d.ticks} from ${d.from}`),
    ...walks.map(w => `WALK ${w.label} ${w.ok} ${w.err || ''} ${w.at} esc:${w.escalate} t${w.ticks}`),
    ...s.logs.map(l => `LOG ${l}`), ...sim.placed.map(p => `PLACE ${p.tick} ${p.name}@${p.at} from ${p.from} seen:${p.faceSeen}`),
    ...s.falls.map(f => `FALL ${f.tick} ${f.name} ${f.from}->${f.to}`), ...hands.pickups.map(p => `PICK ${p.tick} ${p.name}`), ...sim.refused.map(r => `REFUSED ${JSON.stringify(r)}`)
  ]
  fs.writeFileSync(path.join(os.tmpdir(), `mp-debug-${context.name.slice(0, 3).replace(/\W/g, '')}.txt`), lines.join('\n'))
}

// ================================================================ M1: the whole strip ================================================================

test('M1: "mine 5 coal" digs the whole (shortened) strip: right tool and feet on the ground for every dig, a clear ray to every block, ore in view mined (floor ore from the side, at the end), hidden ore never touched, torches in the dark on floors in view, every drop picked up', async context => {
  const s = await mineWorld(context)
  const { sim, walks, steps, mod, chat, hands, bot } = s
  chat('mine 5 coal')
  const run = await s.runQueued(40000)
  context.diagnostic(`M1 lines ${JSON.stringify(run.lines)} stats ${JSON.stringify(mod.state.stats)} inv ${JSON.stringify(sim.inv())} lying ${JSON.stringify(hands.lying())} logs ${JSON.stringify(s.logs.filter(l => /ends|NEW|DONE|PAUSED|ERROR|torch|dig error|floor/.test(l)).slice(-20))}`)
  debug(context, s)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.deepEqual(run.value, { status: 'done' })
  assert.match(run.lines.at(-1), /^Done: 5 coal \(wanted 5\)\./, run.lines.join(' | '))
  await sim.run(null, 20)                                             // the last drop lands at the bot's feet
  stripAudit(s)
  // the floor ore was taken from beside it (never standing on it, never digging down), after its hallway was done
  const floor = sim.dug.find(d => cellKey(d.at) === '1,63,0')
  assert.ok(floor, 'the trunk\'s floor ore was mined (from the side, at the end of the strip)')
  assert.notDeepEqual(floor.from, [1, 64, 0], 'not from on top of it')
  assert.equal(floor.from[1], 64)
  assert.ok(sim.dug.filter(d => PLAN.has(cellKey(d.at))).every(d => d.tick < floor.tick), 'only after every hallway cell was dug')
  assert.equal(sim.count('coal'), 5); assert.equal(sim.count('raw_iron'), 1)
  assert.equal(mod.state.job.finished, true); assert.equal(mod.state.active, false)
  assert.equal(s.diskState().job.gained, 5)
  // it can walk back out to where it started (no pit, no wall left in its own way)
  const back = await walkOut(s, [-5, 64, 0])
  assert.equal(back.ok, true, 'walks back to the corridor: ' + JSON.stringify(back))
  const fair = playedFairly(sim, walks, steps, mineOnly())
  context.diagnostic(`M1 ${JSON.stringify({ runTicks: run.ticks, pickups: hands.pickups.length, torches: sim.placed.length, oreDigTicks: sim.dug.filter(d => /_ore$/.test(d.name)).map(d => d.name + ':' + d.ticks), ...fair })}`)
})

// ================================================================ M2: player walls under the production escalate: true ================================================================
const MOVE_ESCALATES = { '../brain/excavation/move': [['tryGoto(goal, label, ms, PLAIN_WALK)', 'tryGoto(goal, label, ms)']] }
// Walter's "mine coal" waypoint at the corridor's east end; the bot stands at its west end and Walter has walled the corridor between them
const M2_START = [-5.5, 64, 0.5]
const M2_WALL = [[-3, 64, 0], [-3, 65, 0]]
const M2_WAYPOINTS = { 'mine coal': { x: -1, y: 64, z: 0 } }
const wallM2 = sim => { for (const cell of M2_WALL) sim.set(...cell, 'cobblestone') }

test('M2a: Walter\'s "mine coal" waypoint behind his cobblestone wall (production escalate: true): the walk is plain, nothing is dug or placed, the wall stands, the job parks and says it could not get there', async context => {
  const s = await mineWorld(context, { extra: wallM2, pos: M2_START, waypoints: M2_WAYPOINTS })
  const { sim, walks, steps, mod, chat, hands, bot } = s
  chat('mine 5 coal')
  const run = await s.runQueued(20000)
  context.diagnostic(`M2a lines ${JSON.stringify(run.lines)} walks ${JSON.stringify(walks.map(w => [w.label, w.ok, w.escalate]))}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.equal(run.value.status, 'park')
  assert.match(run.lines.at(-1), /could not get to "mine coal"/, run.lines.join(' | '))
  for (const cell of M2_WALL) assert.equal(sim.blockName(...cell), 'cobblestone', 'the player wall stands')
  assert.ok(bot.entity.position.x < -3, 'still on its side of the wall: ' + bot.entity.position)
  assert.equal((mod.state.mines || []).length, 0, 'no mine started anywhere else')
  assert.deepEqual(hands.lying(), [])
  s.ownKept()
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`M2a ${JSON.stringify({ runTicks: run.ticks, refusedWalks: walks.filter(w => !w.ok).length, ...fair })}`)
})

test('M2a (mutation control): brain/excavation/move.js (the mining mover) without escalate: false digs through Walter\'s wall to the mine', async context => {
  const s = await mineWorld(context, { extra: wallM2, pos: M2_START, waypoints: M2_WAYPOINTS, lib: miningWith(MOVE_ESCALATES) })
  s.chat('mine 5 coal')
  await s.runQueued(20000)
  const wall = s.sim.dug.filter(d => M2_WALL.some(c => cellKey(c) === cellKey(d.at)))
  context.diagnostic(`M2a mutant ${JSON.stringify({ dug: s.sim.dug.slice(0, 4).map(d => d.name + '@' + d.at), escalated: s.walks.filter(w => w.escalate !== false).length })}`)
  assert.ok(wall.length > 0 || s.sim.dug.some(d => !PLAN.has(cellKey(d.at))), 'the escalating walk dug its way past the player\'s wall: ' + JSON.stringify(s.sim.dug.slice(0, 6)))
})

// the work-site chest (a ledger from a stopped job) in an alcove off the corridor whose mouth Walter has walled up
const M2B_CHEST = [-4, 64, -3], M2B_STAND = [-4, 64, -2]
const M2B_MOUTH = [[-4, 64, -1], [-4, 65, -1]]
const alcove = sim => { for (const y of [64, 65]) { sim.clear(-4, y, -1); sim.clear(-4, y, -2) } sim.set(...M2B_CHEST, 'chest', { facing: 'south', type: 'single', waterlogged: false }); for (const cell of M2B_MOUTH) sim.set(...cell, 'cobblestone') }
const M2B_STATE = { version: 1, active: false, job: { ore: 'iron', amount: 10, drop: 'raw_iron', gained: 6, lastHave: 0, startedAt: '2026-12-17T08:00:00.000Z', craftAsks: {}, navAsks: 0, said: 0, finished: true }, mineId: null, mineSeq: 0, mines: [], stats: { dug: 0, ores: 0, skipped: {} },
  worksite: { pos: M2B_CHEST, stand: M2B_STAND, items: { raw_iron: 6 }, slots: 1, cap: 27, jobStartedAt: '2026-12-17T08:00:00.000Z' } }

test('M2b: "haul mining" with the work-site chest walled off by Walter (production escalate: true): the walk is plain, the wall stands, the chest is never opened, the ledger stays for later', async context => {
  const s = await mineWorld(context, { extra: alcove, state: M2B_STATE, before: w => w.chests.set(cellKey(M2B_CHEST), [{ name: 'raw_iron', count: 6 }]) })
  const { sim, walks, steps, mod, chat, hands } = s
  assert.match(chat('haul mining'), /hauling the work-site chest/)
  const run = await s.runQueued(20000)
  context.diagnostic(`M2b lines ${JSON.stringify(run.lines)} walks ${JSON.stringify(walks.map(w => [w.label, w.ok, w.escalate]))}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.match(run.lines.at(-1), /could not finish the haul from the work-site chest at -4,64,-3/, run.lines.join(' | '))
  for (const cell of M2B_MOUTH) assert.equal(sim.blockName(...cell), 'cobblestone', 'the player wall stands')
  assert.deepEqual(sim.opened, [], 'the chest was never opened (no ray, no reach)')
  assert.deepEqual(s.chests.get(cellKey(M2B_CHEST)), [{ name: 'raw_iron', count: 6 }])
  assert.deepEqual(mod.state.worksite.pos, M2B_CHEST, 'the ledger is kept')
  assert.deepEqual(hands.lying(), [])
  s.ownKept()
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`M2b ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
})

test('M2b (mutation control): the mining mover without escalate: false digs through the alcove wall to the work-site chest', async context => {
  const s = await mineWorld(context, { extra: alcove, state: M2B_STATE, before: w => w.chests.set(cellKey(M2B_CHEST), [{ name: 'raw_iron', count: 6 }]), lib: miningWith(MOVE_ESCALATES) })
  s.chat('haul mining')
  await s.runQueued(20000)
  const wall = s.sim.dug.filter(d => M2B_MOUTH.some(c => cellKey(c) === cellKey(d.at)))
  context.diagnostic(`M2b mutant ${JSON.stringify({ dug: s.sim.dug.map(d => d.name + '@' + d.at), opened: s.sim.opened.length })}`)
  assert.ok(wall.length > 0 || s.sim.dug.length > 0, 'the escalating walk dug its way to the chest')
})

// a job stopped part way; Walter then walls the corridor between the bot (back at the corridor's west end) and the mine. Next comes either the trunk
// (stopped once both branches of the first junction were done) or a branch (stopped once its left branch was done).
for (const [name, branch, next] of [['M2c', '0:R', 'the trunk'], ['M2c2', '0:L', 'branch 0:R']]) {
test(`${name}: "resume mining" with Walter's wall between the bot and its own half-dug strip (${next} next): nothing dug or placed, the wall stands, the job parks with the strip plan intact (no hallway written off as finished)`, async context => {
  const s = await mineWorld(context)
  const { sim, walks, steps, mod, chat, hands, bot } = s
  chat('mine 5 coal')
  let stopped = null
  const first = await s.runQueued(40000, {
    during: () => {
      const m = mod.engine.curMine()
      if (stopped || !m || !(m.branches[branch] && m.branches[branch].done)) return
      stopped = { tick: sim.ticks, line: chat('stop mining') }
    }
  })
  assert.ok(stopped, 'stopped after branch ' + branch)
  assert.equal(first.error && first.error.name, 'AbortError')
  const plan = JSON.parse(JSON.stringify(mod.engine.curMine()))
  const out = await walkOut(s, [-5, 64, 0])
  assert.equal(out.ok, true, 'the test walked the bot back to the corridor')
  for (const cell of M2_WALL) sim.set(...cell, 'cobblestone')
  const digsBefore = sim.dug.length, placesBefore = sim.placed.length, walksBefore = walks.length
  chat('resume mining')
  const run = await s.runQueued(20000)
  const m = mod.engine.curMine()
  context.diagnostic(`${name} lines ${JSON.stringify(run.lines)} plan before ${JSON.stringify({ trunk: plan.trunk, trunkLen: plan.trunkLen, branches: plan.branches })} after ${JSON.stringify({ trunk: m.trunk, trunkLen: m.trunkLen, branches: m.branches, endedWhy: m.endedWhy })} walks ${JSON.stringify(walks.slice(walksBefore).map(w => [w.label, w.ok]))}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.equal(run.value.status, 'park', 'parks: it cannot get into its mine')
  assert.equal(sim.dug.length, digsBefore, 'nothing dug'); assert.equal(sim.placed.length, placesBefore, 'nothing placed')
  for (const cell of M2_WALL) assert.equal(sim.blockName(...cell), 'cobblestone', 'the player wall stands')
  assert.equal(m.trunkLen, plan.trunkLen, 'the trunk is not written off')
  assert.deepEqual(m.branches, plan.branches, 'no branch is written off as done')
  assert.equal(mod.state.job.finished, false)
  assert.ok(bot.entity.position.x < -3)
  const half = playedFairly(sim, walks, steps, mineOnly())
  // Walter opens the way again: "resume mining" finishes the strip from the saved plan, every cell dug once
  for (const cell of M2_WALL) sim.clear(...cell)
  chat('resume mining')
  const again = await s.runQueued(40000)
  assert.equal(again.error, undefined, String(again.error && again.error.stack))
  assert.match(again.lines.at(-1), /^Done: 5 coal \(wanted 5\)\./, again.lines.join(' | '))
  await sim.run(null, 20)
  stripAudit(s)
  const fair = playedFairly(sim, walks, steps, mineOnly())
  context.diagnostic(`${name} ${JSON.stringify({ runTicks: run.ticks, half, againTicks: again.ticks, ...fair })}`)
})
}

// ================================================================ M3: lava, water, gravel and Walter's blocks ================================================================
// On top of the M1 mine:
//   - a coal ore in the east wall of branch 3:L (cell 2, head level) with a lava source right behind it (unseen until the coal is gone)
//   - a gravel ceiling over branch 0:R cell 3 with a water source above it (unseen until the gravel falls)
//   - Walter's stone bricks across branch 0:L at its 4th cell, his chest in the trunk's south wall
const M3_LAVA = [4, 65, -2], M3_WATER = [-1, 67, 3], M3_GRAVEL = [-1, 66, 3]
const M3_BRICKS = [[-1, 64, -4], [-1, 65, -4]], M3_CHEST = [1, 64, 1]
function hazardsM3(sim) {
  sim.set(3, 65, -2, 'coal_ore'); sim.set(...M3_LAVA, 'lava', { level: 0 })
  sim.set(...M3_GRAVEL, 'gravel'); sim.set(...M3_WATER, 'water', { level: 0 })
  for (const cell of M3_BRICKS) sim.set(...cell, 'stone_bricks')
  sim.set(...M3_CHEST, 'chest', { facing: 'north', type: 'single', waterlogged: false })
}
const cheb = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]))
const centreDist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
// the first tick the bot's eye saw a liquid (the test's own check: a face of it open to air and a ray from the eye to its centre or a face point that
// meets nothing solid before it; liquids have no collision shape)
function watchSight(s, cells) {
  const seenAt = new Map()
  const { bot, sim } = s
  bot.on('physicsTick', () => {
    for (const cell of cells) {
      const k = cellKey(cell)
      if (seenAt.has(k)) continue
      const open = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].some(([dx, dy, dz]) => bot.blockAt(new Vec3(cell[0] + dx, cell[1] + dy, cell[2] + dz)).boundingBox === 'empty' && !/water|lava/.test(sim.blockName(cell[0] + dx, cell[1] + dy, cell[2] + dz)))
      if (!open) continue
      const eye = bot.entity.position.offset(0, 1.62, 0)
      const sees = FACE_POINTS.some(([dx, dy, dz]) => { const to = new Vec3(cell[0] + 0.5 + dx, cell[1] + 0.5 + dy, cell[2] + 0.5 + dz), off = to.minus(eye), len = off.norm(); const hit = bot.world.raycast(eye, off.scaled(1 / len), len); return !hit || key(hit.position) === k })
      if (sees) seenAt.set(k, sim.ticks)
    }
  })
  return (cell) => (seenAt.has(cellKey(cell)) ? seenAt.get(cellKey(cell)) : Infinity)
}
// README's rules once a liquid has been seen: no hallway cell within 2 of it (or lava within 5 / water within 3 of its centre), no ore beside it, the liquid itself never
function breaches(s, liquid, lava, seenAt) {
  const seen = seenAt(liquid)
  return s.sim.dug.filter(d => {
    if (cellKey(d.at) === cellKey(liquid)) return true
    if (d.tick <= seen) return false
    if (PLAN.has(cellKey(d.at)) || FALLS.test(d.name)) return cheb(d.at, liquid) <= 2 || centreDist(d.at, liquid) <= (lava ? 5 : 3)
    return cheb(d.at, liquid) <= 1
  })
}

test('M3: lava behind an ore, water over a gravel ceiling, Walter\'s stone bricks and chest: the liquid is never dug, nothing near it once seen (also after walking away and coming back past it), the bricks and the chest stay, the hallways stop there and the job finishes what is safe', async context => {
  const s = await mineWorld(context, { extra: hazardsM3 })
  const { sim, walks, steps, mod, chat, hands, bot } = s
  const seenAt = watchSight(s, [M3_LAVA, M3_WATER])
  chat('mine 8 coal')
  const run = await s.runQueued(40000)
  debug(context, s)
  const m = mod.engine.curMine()
  context.diagnostic(`M3 lines ${JSON.stringify(run.lines)} mine ${JSON.stringify({ trunk: m.trunk, trunkLen: m.trunkLen, endedWhy: m.endedWhy, branches: m.branches })} stats ${JSON.stringify(mod.state.stats)} falls ${JSON.stringify(s.falls)}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  const lava = breaches(s, M3_LAVA, true, seenAt), water = breaches(s, M3_WATER, false, seenAt)
  context.diagnostic(`M3 breaches ${JSON.stringify({ lava: lava.map(d => d.name + '@' + d.at + ' t' + d.tick), lavaSeen: seenAt(M3_LAVA), water: water.map(d => d.name + '@' + d.at), waterSeen: seenAt(M3_WATER) })}`)
  assert.ok(seenAt(M3_LAVA) < Infinity && seenAt(M3_WATER) < Infinity, 'both liquids came into view')
  assert.deepEqual(lava, [], 'no dig near the lava once it was seen')
  assert.deepEqual(water, [], 'no dig near the water once it was seen')
  assert.equal(sim.blockName(...M3_LAVA), 'lava'); assert.equal(sim.blockName(...M3_WATER), 'water')
  for (const cell of M3_BRICKS) assert.equal(sim.blockName(...cell), 'stone_bricks', 'Walter\'s bricks stay')
  assert.equal(sim.blockName(...M3_CHEST), 'chest', 'Walter\'s chest stays')
  assert.deepEqual(sim.opened, [], 'his chest is never opened')
  assert.match(m.branches['0:L'].why, /^obstacle:stone_bricks$/)
  assert.equal(m.branches['0:R'].why, 'liquid')
  assert.equal(m.branches['3:L'].why, 'liquid')
  assert.equal(run.value.status, 'done')
  assert.match(run.lines.at(-1), /^This strip is finished: \d coal of 8\./, run.lines.join(' | '))
  await sim.run(null, 20)
  // left behind on purpose: the coal whose dig opened the lava (it lies beside the lava; the bot backs off at once, and in game the lava runs into that hole)
  assert.deepEqual(hands.lying(), [{ name: 'coal', count: 1, at: [3, 65, -2] }], 'every other drop picked up')
  s.ownKept()
  const fair = playedFairly(sim, walks, steps, mineOnly({ extraDig: d => cellKey(d.at) === '3,65,-2' || (FALLS.test(d.name) && d.at[0] === -1 && d.at[2] === 3) }))
  context.diagnostic(`M3 ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
})

// ================================================================ M4: stop, crash, restart ================================================================

test('M4a: "stop mining" in the middle of a dig (trunk head cell): the swing stops, the block stays, the job parks with its plan saved; "resume mining" finishes the strip: every cell dug once, 5 coal counted once, the own kit kept', async context => {
  const s = await mineWorld(context)
  const { sim, walks, steps, mod, chat, hands, bot } = s
  chat('mine 5 coal')
  let stopped = null
  const first = await s.runQueued(40000, {
    during: () => {
      const d = hands.current()
      if (stopped || !d || cellKey(d.at) !== '1,65,0' || sim.ticks - d.started < 4) return
      stopped = { tick: sim.ticks, dig: d, line: chat('stop mining') }
    }
  })
  context.diagnostic(`M4a stop ${JSON.stringify({ stopped, lines: first.lines, at: bot.entity.position, coal: sim.count('coal'), disk: s.diskState().job })}`)
  assert.ok(stopped, 'the stop came mid-swing on the trunk\'s head cell 1,65,0')
  assert.match(stopped.line, /^OK, stopped mining\./)
  assert.equal(first.error && first.error.name, 'AbortError')
  assert.equal(sim.blockName(1, 65, 0), 'stone', 'the block whose dig was stopped still stands')
  assert.equal(sim.dug.filter(d => cellKey(d.at) === '1,65,0').length, 0)
  await sim.run(null, 20)
  const disk = s.diskState()
  assert.equal(disk.active, false); assert.equal(disk.pauseReason, 'stopped by Walter.')
  assert.equal(disk.job.finished, false)
  const gainedAtStop = sim.count('coal')
  assert.equal(disk.mines.length, 1, 'the mine plan is on disk')
  chat('resume mining')
  const again = await s.runQueued(40000)
  context.diagnostic(`M4a again ${JSON.stringify({ lines: again.lines, gainedAtStop })}`)
  assert.equal(again.error, undefined, String(again.error && again.error.stack))
  assert.match(again.lines.at(-1), /^Done: 5 coal \(wanted 5\)\./, again.lines.join(' | '))
  await sim.run(null, 20)
  stripAudit(s)
  assert.equal(sim.dug.filter(d => cellKey(d.at) === '1,65,0').length, 1, 'the stopped block dug once, after the resume')
  assert.equal(sim.count('coal'), 5); assert.equal(s.diskState().job.gained, 5)
  const fair = playedFairly(sim, walks, steps, mineOnly())
  context.diagnostic(`M4a ${JSON.stringify({ stopTick: stopped.tick, againTicks: again.ticks, ...fair })}`)
})

// The process dies in the middle of branch 3:L with coal in the bag: the state file is whatever was saved last. A fresh register(api) on the same
// directory, then start() (Walter's go survives a restart) continues the job from the plan on disk.
test('M4b: a crash mid-branch with ore in the bag, then a restart: start() continues Walter\'s job from the state on disk: no cell dug twice, nothing counted twice or lost (5 coal), every hallway finished, the own kit kept', async context => {
  const s = await mineWorld(context)
  const { sim, walks, steps, mod, chat, hands, bot } = s
  chat('mine 5 coal')
  let crash = null
  const first = await s.runQueued(40000, {
    during: ctx => {
      const m = mod.engine.curMine()
      if (crash || !m || !m.branches['3:L'] || m.branches['3:L'].len < 2 || !hands.current()) return
      crash = { tick: sim.ticks, disk: fs.readFileSync(path.join(s.dir, 'mining-state.json'), 'utf8'), coal: sim.count('coal'), at: bot.entity.position.clone(), dig: hands.current() }
      ctx.abort('preempted')                            // the old process stops acting (its abort hook does not write the stop down) ...
    }
  })
  assert.ok(crash, 'crashed mid-branch, mid-dig')
  assert.equal(first.error && first.error.name, 'AbortError')
  fs.writeFileSync(path.join(s.dir, 'mining-state.json'), crash.disk)          // ... and the disk holds what was saved before the crash
  const onDisk = JSON.parse(crash.disk)
  context.diagnostic(`M4b crash ${JSON.stringify({ tick: crash.tick, coal: crash.coal, at: crash.at, dig: crash.dig, job: onDisk.job, active: onDisk.active, branches: onDisk.mines[0].branches, trunk: onDisk.mines[0].trunk })}`)
  assert.equal(onDisk.active, true, 'it was running when it died')
  assert.ok(crash.coal >= 2, 'coal in the bag at the crash')
  s.cmds.length = 0
  const mod2 = s.restart()
  mod2.start()
  assert.equal(s.submitted.length, 1, 'the job is queued again after the restart')
  const again = await s.runQueued(40000, { resumed: true })
  context.diagnostic(`M4b again ${JSON.stringify({ lines: again.lines })}`)
  assert.equal(again.error, undefined, String(again.error && again.error.stack))
  assert.match(again.lines.at(-1), /^Done: 5 coal \(wanted 5\)\./, again.lines.join(' | '))
  await sim.run(null, 20)
  stripAudit(s)
  assert.equal(sim.count('coal'), 5); assert.equal(s.diskState().job.gained, 5)
  const fair = playedFairly(sim, walks, steps, mineOnly())
  context.diagnostic(`M4b ${JSON.stringify({ crashTick: crash.tick, againTicks: again.ticks, ...fair })}`)
})

// The process dies right after the last hallway is done, before the floor ore it saw on the way is taken (that comes at the very end of the strip).
test('M4c: a crash after the last hallway, before the floor ore is taken: after the restart the floor ore the bot saw (and deferred) is still taken from the side, 5 of 5', async context => {
  const s = await mineWorld(context)
  const { sim, walks, steps, mod, chat, bot } = s
  chat('mine 5 coal')
  let crash = null
  const first = await s.runQueued(40000, {
    during: ctx => {
      const m = mod.engine.curMine()
      if (crash || !m || !m.branches['6:R'] || !m.branches['6:R'].done) return
      crash = { tick: sim.ticks, disk: fs.readFileSync(path.join(s.dir, 'mining-state.json'), 'utf8'), coal: sim.count('coal'), at: bot.entity.position.clone() }
      ctx.abort('preempted')
    }
  })
  assert.ok(crash, 'crashed after the last branch')
  assert.equal(first.error && first.error.name, 'AbortError')
  fs.writeFileSync(path.join(s.dir, 'mining-state.json'), crash.disk)
  assert.equal(sim.blockName(1, 63, 0), 'coal_ore', 'the floor ore is still there at the crash')
  context.diagnostic('M4c disk floors ' + JSON.stringify(JSON.parse(crash.disk).floors) + ' mem ' + JSON.stringify(mod.state.floors))
  s.cmds.length = 0
  s.restart().start()
  const again = await s.runQueued(40000, { resumed: true })
  context.diagnostic(`M4c ${JSON.stringify({ crash: { tick: crash.tick, coal: crash.coal, at: crash.at }, lines: again.lines })}`)
  assert.equal(again.error, undefined, String(again.error && again.error.stack))
  assert.match(again.lines.at(-1), /^Done: 5 coal \(wanted 5\)\./, again.lines.join(' | '))
  await sim.run(null, 20)
  stripAudit(s)
  const fair = playedFairly(sim, walks, steps, mineOnly())
  context.diagnostic(`M4c ${JSON.stringify({ againTicks: again.ticks, ...fair })}`)
})

// ================================================================ M5: stairs down to the ore's depth ================================================================
// Coal's depth is set to y58 (band 50..60; production: y45, band 30..100) so the bot, standing at y64, digs 6 stair steps east before the strip.
// Coal lies in the stairs' side walls and beside the strip's trunk.
const M5_ORES = { '2,61,1': 'coal_ore', '4,59,-1': 'coal_ore', '7,59,1': 'coal_ore' }
const M5_COAL = { ...MINING_CONFIG.ores.coal, y: 58, range: [50, 60] }
function buildStairsRock(sim, { extra = () => {} } = {}) {
  sim.fill(-10, 52, -8, 22, 72, 8, 'stone')
  for (const cell of CORRIDOR) sim.clear(...cell)
  for (const [k, name] of Object.entries(M5_ORES)) sim.set(...k.split(',').map(Number), name)
  extra(sim)
}

test('M5: "mine 3 coal" from y64 with coal at y58: six stair steps (one down per step, never straight down, the landing\'s floor in view), every dig standing on the ground, then the strip; ore in the stair walls mined on the way', async context => {
  const s = await mineWorld(context, { build: buildStairsRock, ores: { coal: M5_COAL }, pattern: { trunkLength: 3, branchLength: 2 } })
  const { sim, walks, steps, mod, chat, hands } = s
  chat('mine 3 coal')
  const run = await s.runQueued(40000)
  debug(context, s)
  context.diagnostic(`M5 lines ${JSON.stringify(run.lines)} mine ${JSON.stringify(mod.engine.curMine() && { origin: mod.engine.curMine().origin, dir: mod.engine.curMine().dir })} airborne ${JSON.stringify(sim.dug.filter(d => !d.onGround || d.airborneTicks).map(d => d.name + '@' + d.at + ' air' + d.airborneTicks + ' t' + d.ticks))}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.match(run.lines.at(-1), /^Done: 3 coal \(wanted 3\)\./, run.lines.join(' | '))
  const m = mod.engine.curMine()
  assert.equal(m.y, 58, 'the strip is at the ore\'s depth')
  for (const d of sim.dug) {
    assert.ok(d.onGround && d.airborneTicks === 0, 'dug standing on the ground, not while dropping onto a step: ' + JSON.stringify(d))
    assert.ok(!(d.at[0] === d.from[0] && d.at[2] === d.from[2] && d.at[1] < d.from[1]), 'never straight down: ' + JSON.stringify(d))
  }
  for (let k = 1; k <= 6; k++) assert.match(sim.blockName(k - 1, 64 - k, 0), /^(air|torch)$/, 'stair landing ' + k)
  await sim.run(null, 20)
  assert.deepEqual(hands.lying(), [])
  s.ownKept()
  const stairsCells = new Set(); for (let k = 1; k <= 6; k++) for (const dy of [-1, 0, 1]) stairsCells.add(cellKey([k - 1, 65 - k + dy, 0]))
  const fair = playedFairly(sim, walks, steps, { digOk: d => stairsCells.has(cellKey(d.at)) || M5_ORES[cellKey(d.at)] || (d.at[1] >= 58 && d.at[1] <= 59 && Math.abs(d.at[2]) <= 2 && d.at[0] >= 5 && d.at[0] <= 8), placeOk: p => p.name === 'torch' })
  context.diagnostic(`M5 ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
})

// ================================================================ M6: the ladder shaft ================================================================
// Walter's ladder shaft, moved into the lab (config.shaft.top 0,70,0; production -1042,128,2281): a 1x1 column x0 z0 from the surface (floor y70,
// open above) down to feet y58, ladders on its west wall (facing east) in every cell y58..70, solid stone floor at y57. Coal's depth is y58 (as M5),
// so the existing bottom is inside the band: no ladders to add (preferExistingBottom), down the ladders, a strip off the bottom rung, and at the end
// (exitOn: finished) back up the ladders. The bot starts on the surface beside the shaft.
const M6_TOP = [0, 70, 0]
const M6_ORES = { '2,59,1': 'coal_ore', '1,60,0': 'coal_ore', '4,58,-1': 'coal_ore' }
function buildShaft(sim, { extra = () => {} } = {}) {
  sim.fill(-10, 52, -8, 22, 69, 8, 'stone')
  sim.fill(-10, 70, -8, 22, 70, 8, 'stone')                    // the surface floor (y70); open sky above
  for (let y = 58; y <= 70; y++) { sim.clear(0, y, 0); sim.set(0, y, 0, 'ladder', { facing: 'east', waterlogged: false }) }
  for (const [k, name] of Object.entries(M6_ORES)) sim.set(...k.split(',').map(Number), name)
  extra(sim)
}
const M6_SHAFT = { top: M6_TOP, useWithin: 50, exit: { belowY: 68 } }

test('M6: "mine 3 coal" off the ladder shaft: down the existing ladders (no keys: the ladder does the work), a strip off the bottom rung (never into the ladder\'s wall), then back up the ladders to the top; no ladder or wall block dug, nothing placed but torches', async context => {
  const s = await mineWorld(context, { build: buildShaft, ores: { coal: M5_COAL }, shaft: M6_SHAFT, pattern: { trunkLength: 3, branchLength: 2 }, pos: [3.5, 71, 0.5] })
  const { sim, walks, steps, mod, chat, hands, bot } = s
  chat('mine 3 coal')
  const run = await s.runQueued(40000)
  debug(context, s)
  const m = mod.engine.curMine()
  context.diagnostic(`M6 lines ${JSON.stringify(run.lines)} mine ${JSON.stringify(m && { origin: m.origin, dir: m.dir, branches: m.branches, trunk: m.trunk })} at ${bot.entity.position} logs ${JSON.stringify(s.logs.filter(l => /shaft|exit|PAUSED|ERROR|SHAFT|DONE|leave/.test(l)).slice(-12))}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.match(run.lines.join(' | '), /Done: 3 coal \(wanted 3\)\./)
  assert.equal(m.shaft, true); assert.equal(m.y, 58)
  for (let y = 58; y <= 70; y++) assert.equal(sim.blockName(0, y, 0), 'ladder', 'every ladder still hangs at y' + y)
  for (let y = 58; y <= 70; y++) assert.equal(sim.blockName(-1, y, 0), 'stone', 'the ladder\'s wall stands at y' + y)
  assert.ok(bot.entity.position.y >= 69.5 && Math.floor(bot.entity.position.x) === 0 && Math.floor(bot.entity.position.z) === 0, 'back at the top of the shaft: ' + bot.entity.position)
  for (const d of sim.dug) assert.ok(d.onGround && d.airborneTicks === 0, 'dug standing: ' + JSON.stringify(d))
  await sim.run(null, 20)
  assert.deepEqual(hands.lying(), [])
  s.ownKept()
  const fair = playedFairly(sim, walks, steps, { digOk: d => d.at[1] >= 58 && d.at[1] <= 60 && !(d.at[0] <= 0 && d.at[2] === 0) && sim.blockName(...d.at) !== 'ladder', placeOk: p => p.name === 'torch' })
  context.diagnostic(`M6 ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
})
