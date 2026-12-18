'use strict'
// brain/excavation (Walter's room) and brain/build (the lookout tower) on REAL mineflayer-pathfinder + prismarine-physics
// (tools/ladderlab/world over test/nav.helpers): offline, virtual time, no server. Both modules are loaded through their own register(api),
// driven by their own chat commands ("excavate", "build tower", ...) and run as their own scheduler task (task.run(ctx)), with the
// navigator wired as brain/index.js wires it (api.tryGoto passes opts through, api.ensureLineOfSight walks with escalate: false) and at its
// PRODUCTION default `escalate: true`: a go-to the plain planner cannot solve digs, bridges and pillars unless the caller passes escalate: false.
//
// Model rules (what the lab enforces; anything else is refused and recorded in sim.refused):
//   - dig: the eye must be within 4.5 blocks of the block (eye to the nearest point of its cube: where a crosshair ray would hit it; vanilla
//     1.21 allows 4.5 + 1) and see it (a clear ray from the eye to its centre or one of its six face points, as brain/los.js asks). Dig time is
//     prismarine-block's vanilla digTime for the tool in hand, 5x slower while airborne. bot.stopDigging() aborts the dig as mineflayer does.
//     Drops are ITEM ENTITIES at the block (stone -> cobblestone, ores -> their drop, only with the right tool): they fall to the ground and are
//     picked up after 10 ticks when the player's box grown by 1 sideways touches them (vanilla). An item left lying at the end is a pile.
//   - place: tools/ladderlab/world.js (target cell empty, eye to the clicked face within 4.5, a clear ray to that face, never into the player's
//     own box, ladders on full blocks only). A door takes both halves.
//   - fairness: every physics tick moves under 0.35 blocks; the only larger steps are the pathfinder's recentring on an idle tick.
// NOT modelled (unproven on a live server): mobs, hunger, fall damage, lava/water flow, gravel physics, server-side inventory desync and
// placement packet latency, chunk loading, item merging and despawn, tool wear.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const Module = require('node:module')
const { rig, Vec3, mcData, goals } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSafehand = require('../brain/safehand')
const losLib = require('../brain/los')

const REACH = 4.5
const key = (p) => `${p.x},${p.y},${p.z}`
const cellKey = (a) => a.join(',')
// a dig of a block the bot itself placed there before (its pillar)
const pillarDig = (sim, dig) => sim.placed.some(p => cellKey(p.at) === cellKey(dig.at) && p.tick <= dig.tick)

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

// ---------------------------------------------------------------- virtual time, step log, fairness (as test/bricks-and-treefarm-physics.test.js) ----------------------------------------------------------------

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
// (and every placement clicked a face the eye could see, unless `hiddenFaceOk` names it: see the build's outer deck ring)
function playedFairly(sim, walks, steps, { digOk = () => false, placeOk = () => false, hiddenFaceOk = () => false, plain = true } = {}) {
  assert.deepEqual(sim.dug.filter(dig => !digOk(dig)), [], 'no unauthorised dig')
  assert.deepEqual(sim.placed.filter(place => !placeOk(place)), [], 'no unauthorised placement')
  assert.deepEqual(sim.placed.filter(place => !place.faceSeen && !hiddenFaceOk(place)), [], 'every placement clicked a face in view')
  assert.deepEqual(sim.refused, [], 'nothing refused (reach, line of sight, occupied cell)')
  if (plain) for (const walk of walks) assert.deepEqual([walk.escalate, !!walk.startAtDig], [false, false], 'a plain walk: ' + JSON.stringify(walk))
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  const biggest = Math.max(0, ...physics.map(step => step.distance))
  assert.ok(biggest < 0.35, JSON.stringify(physics.filter(step => step.distance >= 0.35)))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  assert.ok(snaps.length <= walks.length, JSON.stringify({ snaps, walks: walks.length }))
  return { ticks: steps.length, walked: +walkedOf(steps).toFixed(1), maxPhysicsStep: +biggest.toFixed(3), snaps: snaps.length, walks: walks.length, digs: sim.dug.length, places: sim.placed.length, hiddenFaces: sim.placed.filter(place => !place.faceSeen).length }
}
function tmpDir(context, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

// ---------------------------------------------------------------- reach, sight, digging with real dig times, item entities ----------------------------------------------------------------

const FACE_POINTS = [[0, 0, 0], [0.45, 0, 0], [-0.45, 0, 0], [0, 0.45, 0], [0, -0.45, 0], [0, 0, 0.45], [0, 0, -0.45]]
const DROPS = { stone: 'cobblestone', cobblestone: 'cobblestone', coal_ore: 'coal', iron_ore: 'raw_iron', dirt: 'dirt', grass_block: 'dirt', andesite: 'andesite', chest: 'chest' }

function installHands(sim, bot) {
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  // eye to the nearest point of the block's cube (where a ray from the crosshair meets it)
  const hitDistance = (block) => {
    const e = eye(), p = block.position
    const d = (v, lo) => Math.max(lo - v, 0, v - (lo + 1))
    return Math.hypot(d(e.x, p.x), d(e.y, p.y), d(e.z, p.z))
  }
  const centreDistance = (block) => eye().distanceTo(block.position.offset(0.5, 0.5, 0.5))
  const seen = (block) => FACE_POINTS.some(([dx, dy, dz]) => {
    const from = eye(), point = block.position.offset(0.5 + dx, 0.5 + dy, 0.5 + dz), offset = point.minus(from), length = offset.norm()
    if (length < 1e-6) return true
    const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.01)
    return !!hit && key(hit.position) === key(block.position)
  })
  const nextTick = () => new Promise(resolve => bot.once('physicsTick', resolve))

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
      if (Math.abs(e.x - p.x) <= 1.425 && Math.abs(e.z - p.z) <= 1.425 && e.y + 0.25 >= p.y - 0.5 && e.y <= p.y + 2.3) {
        sim.give(entity.itemName, entity.count)
        delete bot.entities[entity.id]
        pickups.push({ name: entity.itemName, count: entity.count, tick: sim.ticks })
      }
    }
  })
  const lying = () => Object.values(bot.entities).filter(entity => entity.name === 'item').map(entity => ({ name: entity.itemName, count: entity.count, at: entity.position.floored().toArray() }))

  const refuse = (why, at) => { sim.refused.push({ tick: sim.ticks, why, at }); throw new Error('refused: ' + why) }
  bot.canDigBlock = (block) => !!block && block.diggable !== false && block.name !== 'air' && hitDistance(block) <= REACH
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
    await new Promise((resolve, reject) => {
      let left = ticks
      const me = { reject: (e) => { bot.off('physicsTick', step); reject(e) } }
      const step = () => { if (--left <= 0) { bot.off('physicsTick', step); if (digging === me) digging = null; resolve() } }
      digging = me
      bot.on('physicsTick', step)
    })
    if (sim.blockName(...at) !== name) throw new Error('the block changed while digging')
    sim.clear(...at)
    sim.dug.push({ tick: sim.ticks, name, at, held: hand ? hand.name : null, onGround, ticks })
    const harvest = block.harvestTools ? !!(hand && block.harvestTools[hand.type]) : true
    if (DROPS[name] && harvest) spawn(DROPS[name], 1, block.position.offset(0.5, 0.25, 0.5))
    bot.emit('blockUpdate', block, bot.blockAt(block.position))
  }
  // place: the lab's rules (tools/ladderlab/world.js) with the sight rule of brain/los.js: the reference block must be in view (refused otherwise).
  // Whether the CLICKED FACE itself was in view (the first thing a ray from the eye to the face's centre meets is the reference block, entering
  // through that face's side) is recorded as place.faceSeen: a vanilla client can only send a face its crosshair hits, the server does not check.
  const fullSolid = (b) => b && b.shapes && b.shapes.length === 1 && b.shapes[0].join() === '0,0,0,1,1,1'
  const inPlayer = (c) => { const p = bot.entity.position; return p.x - 0.3 < c.x + 1 && p.x + 0.3 > c.x && p.y < c.y + 1 && p.y + 1.8 > c.y && p.z - 0.3 < c.z + 1 && p.z + 0.3 > c.z }
  const faceSeen = (ref, face) => {
    const from = eye(), c = ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5)
    const toward = (from.x - c.x) * face.x + (from.y - c.y) * face.y + (from.z - c.z) * face.z
    if (toward <= 0) return false                                  // the face points away from the eye
    const offset = c.minus(from), length = offset.norm()
    const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.15)          // the lab ray samples every 0.1: run on into the block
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
    if (name === 'ladder') {
      if (face.y !== 0) refuse('ladder-needs-a-side-face', at)
      if (!fullSolid(ref)) refuse('ladder-needs-a-full-block-behind', at)
      sim.set(...at, 'ladder', { facing: { '1,0': 'east', '-1,0': 'west', '0,1': 'south', '0,-1': 'north' }[face.x + ',' + face.z], waterlogged: false })
    } else if (/_door$/.test(name)) {
      const up = bot.blockAt(t.offset(0, 1, 0))
      if (face.y !== 1 || !up || up.name !== 'air') refuse('door-needs-floor-and-room', at)
      if (inPlayer(t) || inPlayer(t.offset(0, 1, 0))) refuse('player-in-the-way', at)
      sim.set(...at, name, { half: 'lower', facing: 'north', hinge: 'left', open: false, powered: false })
      sim.set(t.x, t.y + 1, t.z, name, { half: 'upper', facing: 'north', hinge: 'left', open: false, powered: false })
    } else {
      if (!mcData.blocksByName[name]) refuse('not-a-block:' + name, at)
      const shaped = name !== 'torch' && !/_bed$/.test(name)
      if (shaped && inPlayer(t)) refuse('player-in-the-way', at)
      sim.set(...at, name)
    }
    held.count--
    sim.placed.push({ tick: sim.ticks, name, at, faceSeen: sees, ref: ref.position.toArray() })
    bot.emit('blockUpdate', cur, bot.blockAt(t))
  }
  return { eye, hitDistance, centreDistance, seen, nextTick, spawn, pickups, lying }
}

// ---------------------------------------------------------------- the module host: chat, scheduler, task context ----------------------------------------------------------------

// the task context as brain/scheduler.js builds it: abort() wakes every sleeper with an AbortError and runs the task's abort hook,
// checkpoint() throws once aborted, onAbort(cb) fires once, state is per task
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
  bot.clickWindow = async () => {}
  bot.closeWindow = () => {}
  // 36 slots, real stack sizes
  bot.inventory.emptySlotCount = () => 36 - bot.inventory.items().reduce((n, item) => n + Math.ceil(item.count / ((mcData.itemsByName[item.name] || {}).stackSize || 64)), 0)
  bot.nearestEntity = (match = () => true) => {
    let best = null, bestD = Infinity
    for (const entity of Object.values(bot.entities)) {
      if (!match(entity)) continue
      const d = entity.position.distanceTo(bot.entity.position)
      if (d < bestD) { best = entity; bestD = d }
    }
    return best
  }
  bot.unequip = async () => { bot.heldItem = null; bot.emit('heldItemChanged', null) }
  const hands = installHands(sim, bot)
  const walks = [], logs = [], said = [], submitted = [], cmds = [], cancels = []
  const navGoto = nav.goto.bind(nav)
  nav.goto = async (goal, opts = {}) => {
    const startTick = sim.ticks, res = await navGoto(goal, opts)
    walks.push({ label: opts.label, ok: res.ok, err: res.err, escalate: opts.escalate, startAtDig: opts.startAtDig, ticks: sim.ticks - startTick, at: sim.cell().toArray() })
    return res
  }
  // brain/index.js's tryGoto / gotoNear / canSee / ensureLineOfSight as modules see them
  const tryGoto = (goal, label, ms, o = {}) => nav.goto(goal, { ...o, label, ms })
  let running = null
  const scheduler = {
    submit: (task) => { submitted.push(task); return task }, cancel: (name, why) => cancels.push([name, why]), routine: () => {},
    resumeParked: () => false, setEnabled: () => {}, isEnabled: () => false, on: () => {}, off: () => {},
    status: () => ({ running: running ? { name: running.name } : null, queue: submitted.map(t => ({ name: t.name })), parked: [] })
  }
  const api = {
    bot, ownerName: 'OGWO', PRIORITY: { EXCAVATE: 5, OUTING: 45, CHAT: 50 }, goals, safehand: makeSafehand({ bot }),
    tryGoto, gotoNear: (o) => nav.gotoNear(o), stopNav: () => { try { nav.stop('stopped') } catch {} },
    canSee: (target) => losLib.canSee(bot, target),
    ensureLineOfSight: (o) => losLib.ensureLineOfSight({ bot, goals, tryGoto: (g, l, ms) => tryGoto(g, l, ms, { escalate: false }), ...o }),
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
  // run the queued task under a task context while the world ticks; `during(ctx)` may abort it
  async function runQueued(maxTicks = 30000, { during = null, resumed = false } = {}) {
    const task = submitted.shift()
    assert.ok(task, 'a task was queued')
    const ctx = makeCtx(sim, bot, { hook: task.abort, state: task.state || {}, resumed })
    const mark = said.length, startTick = sim.ticks
    let done = false, error, value
    running = task
    Promise.resolve().then(() => task.run(ctx)).then(v => { value = v }, err => { error = err }).finally(() => { done = true; running = null })
    const watcher = during ? () => during(ctx) : null
    if (watcher) bot.on('physicsTick', watcher)
    await sim.run(() => done, maxTicks)
    if (watcher) bot.off('physicsTick', watcher)
    assert.ok(done, 'the task did not finish within ' + maxTicks + ' ticks: ' + JSON.stringify({ logs: logs.slice(-25), walks: walks.slice(-6), at: bot.entity.position, refused: sim.refused.slice(-5), said: said.slice(mark) }, null, 1))
    return { lines: said.slice(mark), ticks: sim.ticks - startTick, error, value, ctx, task }
  }
  const steps = stepLog(sim, bot)
  return { ...lab, dir, api, walks, logs, said, submitted, cmds, cancels, chat, runQueued, steps, hands }
}

// ================================================================ brain/excavation ================================================================
// A rock mass (stone) with Walter's room already open two blocks tall (feet y 64, the floor y 63), as the real room was before the job:
//   room     x 0..5, z 0..5 (four 3x3 sections), open y 64..65; rock y 66..73 is the job (bands: base 66-69 and ceiling 70 from the floor,
//            high 71-73 from a 4 block pillar); y 74 and up stays as the room's roof
//   corridor x -1, z 2 (2 tall) from an antechamber x -5..-2, z 0..4 where the bot starts
// The rock has some dirt, coal and iron ore and andesite in it (real tool choice: shovel for dirt, the lowest pickaxe for the rest).
const EX = {
  box: { x1: 0, x2: 5, z1: 0, z2: 5 }, floorY: 64, digFrom: 66, digTo: 73, hallMinY: 151, groupSize: 3, entry: [2, 64, 2],
  bands: [
    { id: 'base', from: 66, to: 69, access: 'floor', key: 'done' },
    { id: 'ceiling', from: 70, to: 70, access: 'floor', key: 'doneCeiling' },
    { id: 'high', from: 71, to: 73, access: 'pillar', key: 'doneHigh' }
  ],
  worksite: { enabled: true, cell: [0, 64, 2], search: 5 },
  pillar: { blocks: 4, minCobble: 6, aimOffset: 0 }
}
const EX_START = [-3.5, 64, 2.5]
const EX_CORRIDOR = [[-1, 64, 2], [-1, 65, 2]]
const EX_OWN = { stone_pickaxe: 1, iron_pickaxe: 1, iron_shovel: 1, bread: 12, cobblestone: 20, torch: 16, diamond: 3, oak_sapling: 4 }
const EX_PERSONAL = ['stone_pickaxe', 'iron_pickaxe', 'iron_shovel', 'bread', 'torch', 'diamond', 'oak_sapling']
const EX_ORES = { '1,67,1': 'coal_ore', '4,68,4': 'iron_ore', '2,71,3': 'coal_ore', '3,66,0': 'dirt', '0,69,5': 'dirt', '5,72,1': 'andesite', '1,73,4': 'iron_ore' }
const inRoomVolume = ([x, y, z]) => x >= EX.box.x1 && x <= EX.box.x2 && z >= EX.box.z1 && z <= EX.box.z2 && y >= EX.digFrom && y <= EX.digTo

function buildRoom(sim, { extra = () => {} } = {}) {
  sim.fill(-7, 60, -3, 8, 76, 8, 'stone')
  for (let x = 0; x <= 5; x++) for (let z = 0; z <= 5; z++) for (let y = 64; y <= 65; y++) sim.clear(x, y, z)
  for (let x = -5; x <= -2; x++) for (let z = 0; z <= 4; z++) for (let y = 64; y <= 65; y++) sim.clear(x, y, z)
  for (const cell of EX_CORRIDOR) sim.clear(...cell)
  for (const [k, name] of Object.entries(EX_ORES)) sim.set(...k.split(',').map(Number), name)
  extra(sim)
}

async function roomWorld(context, { extra, lib, config = {}, inv = EX_OWN, pos = EX_START, dir = null, before = null } = {}) {
  const w = await world(context, { prefix: 'excavation-physics-', dir, pos, bounds: { x0: -9, x1: 10, y0: 56, y1: 80, z0: -5, z1: 10 }, inv, build: sim => buildRoom(sim, { extra }) })
  if (before) before(w)
  w.api.excavationConfig = { ...EX, ...config }
  const mod = (lib || require('../brain/excavation'))(w.api)
  const volumeCells = () => { const out = []; for (let x = EX.box.x1; x <= EX.box.x2; x++) for (let z = EX.box.z1; z <= EX.box.z2; z++) for (let y = EX.digFrom; y <= EX.digTo; y++) out.push([x, y, z]); return out }
  const solidLeft = (except = new Set()) => volumeCells().filter(c => !except.has(cellKey(c)) && w.sim.blockName(...c) !== 'air')
  const ownKept = () => { for (const item of EX_PERSONAL) assert.equal(w.sim.count(item), EX_OWN[item], `the bot's own ${item}`) }
  // what the job may touch: natural blocks inside the room volume, and the cobblestone it placed itself as a pillar (then only those cells)
  const pillarCells = () => new Set(w.sim.placed.filter(p => p.name === 'cobblestone').map(p => cellKey(p.at)))
  const jobOnly = (protect = new Set()) => ({
    digOk: dig => (inRoomVolume(dig.at) && !protect.has(cellKey(dig.at))) || (dig.name === 'cobblestone' && pillarCells().has(cellKey(dig.at))),
    placeOk: place => place.name === 'cobblestone' && place.at[0] >= EX.box.x1 && place.at[0] <= EX.box.x2 && place.at[2] >= EX.box.z1 && place.at[2] <= EX.box.z2 && place.at[1] >= EX.floorY && place.at[1] < EX.floorY + 4
  })
  // every pillar block it put down is gone again, and the saved state no longer lists a pillar
  const pillarGone = () => {
    for (const p of w.sim.placed) assert.equal(w.sim.blockName(...p.at), 'air', 'pillar block taken down at ' + p.at)
    assert.equal(mod.state.pillar, null, 'no pillar in the saved state')
    const disk = JSON.parse(fs.readFileSync(path.join(w.dir, 'excavation-state.json'), 'utf8'))
    assert.equal(disk.pillar, null, 'no pillar on disk')
  }
  return { ...w, mod, volumeCells, solidLeft, ownKept, jobOnly, pillarGone }
}

test('E1: "excavate" carves the four-section room (base and ceiling bands from the floor, the high band from a 4 block pillar, taken down again): 0 blocks left, nothing outside the box touched, right tool and feet on the ground for every dig', async context => {
  const s = await roomWorld(context)
  const { sim, walks, steps, mod, chat, hands } = s
  assert.equal(s.solidLeft().length, 6 * 6 * 8)
  chat('excavate')
  const run = await s.runQueued(60000)
  if (process.env.EX_DEBUG) context.diagnostic(JSON.stringify({ logs: s.logs.filter(l => !/pillar-down|pillar ok/.test(l)).slice(0, 80), walks: walks.filter(w => !w.ok || w.escalate !== false).slice(0, 20), dugOutside: sim.dug.filter(d => !inRoomVolume(d.at)).map(d => d.name + '@' + d.at) }))
  context.diagnostic(`E1 lines ${JSON.stringify(run.lines)} skipped ${JSON.stringify(mod.state.skipped)} inv ${JSON.stringify(sim.inv())} logs ${JSON.stringify(s.logs.filter(l => /pillar|unreachable|SWEEP|DONE|PAUSED|ERROR/.test(l)).slice(-12))}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.match(run.lines.at(-1), /^Excavation finished: 288 blocks dug\. Nothing skipped\./, run.lines.join(' | '))
  assert.deepEqual(s.solidLeft(), [], 'every block of the room volume is dug')
  assert.equal(mod.state.finished, true)
  assert.deepEqual([mod.state.done.length, mod.state.doneCeiling.length, mod.state.doneHigh.length], [4, 4, 4])
  s.pillarGone()
  const pillars = sim.placed.length
  assert.ok(pillars >= 4 && pillars <= 16, 'one pillar of at most 4 blocks per section: ' + pillars)
  // the drops are collected where they lie: no walk to a drop still in the air (a goal nothing can walk to)
  const dropWalks = walks.filter(w => w.label === 'a drop')
  assert.deepEqual(dropWalks.filter(w => !w.ok), [], 'every walk to a drop reached it')
  // the right tool and the feet on the ground for every dig of the room
  const room = sim.dug.filter(d => !pillarDig(sim, d))
  assert.equal(room.length, 288)
  assert.ok(room.every(d => inRoomVolume(d.at)))
  for (const d of room) {
    const want = d.name === 'dirt' ? /_shovel$/ : /^stone_pickaxe$/
    assert.match(String(d.held), want, 'the lowest tool that does the job for ' + JSON.stringify(d))
    assert.ok(d.onGround, 'dug standing, not airborne: ' + JSON.stringify(d))
  }
  for (const d of sim.dug.filter(d => pillarDig(sim, d))) { assert.match(String(d.held), /^stone_pickaxe$/, 'pillar block with a pickaxe: ' + JSON.stringify(d)); assert.ok(d.onGround, 'pillar block dug standing: ' + JSON.stringify(d)) }
  assert.deepEqual(hands.lying(), [], 'no item left on the ground')
  s.ownKept()
  assert.equal(sim.count('cobblestone'), EX_OWN.cobblestone + room.filter(d => d.name === 'stone').length, 'every stone came back as cobblestone; every pillar block too')
  assert.equal(sim.count('coal'), 2); assert.equal(sim.count('raw_iron'), 2); assert.equal(sim.count('dirt'), 2); assert.equal(sim.count('andesite'), 1)
  const fair = playedFairly(sim, walks, steps, s.jobOnly())
  context.diagnostic(`E1 ${JSON.stringify({ runTicks: run.ticks, roomDigs: room.length, pillarBlocks: pillars, pickups: hands.pickups.length, ...fair })}`)
})

// the excavation module with production files changed (move.js and engine.js are compiled fresh, index.js against them)
const excavationWith = (mutations) => loadMutated('../brain/excavation', mutations, ['../brain/excavation/engine'])
const MOVE_ESCALATES = { '../brain/excavation/move': [['tryGoto(goal, label, ms, PLAIN_WALK)', 'tryGoto(goal, label, ms)']] }
const DROPS_IN_THE_AIR = { '../brain/excavation/engine': [['if (airborne(item.position)) { const y0 = fallY.get(item.id); if (y0 !== undefined && Math.abs(y0 - item.position.y) < 0.05) hung.add(item.id); else { fallY.set(item.id, item.position.y); await ctx.sleep(250) } continue }', '']] }

test('E1 (mutation check): collectDrops without the "let it land first" wait walks to drops still in the air: walks that cannot reach them', async context => {
  const s = await roomWorld(context, { lib: excavationWith(DROPS_IN_THE_AIR) })
  s.chat('excavate')
  const run = await s.runQueued(60000)
  const failed = s.walks.filter(w => w.label === 'a drop' && !w.ok)
  context.diagnostic(`E1 mutant drops ${JSON.stringify({ lines: run.lines.slice(-1), failedDropWalks: failed.length, sample: failed.slice(0, 2) })}`)
  assert.ok(failed.length >= 4, 'drop walks to a mid-air goal fail: ' + failed.length)
})

// ---------------------------------------------------------------- E2: a player wall in the only corridor to the room ----------------------------------------------------------------
const wallCorridor = sim => { for (const cell of EX_CORRIDOR) sim.set(...cell, 'cobblestone') }

test('E2: Walter walls the corridor to the room with cobblestone (production escalate: true): nothing is dug or placed, the wall stands, the job says it could not walk to the sections and stays "not finished"', async context => {
  const s = await roomWorld(context, { extra: wallCorridor })
  const { sim, walks, steps, mod, chat, hands } = s
  chat('excavate')
  const run = await s.runQueued(30000)
  context.diagnostic(`E2 lines ${JSON.stringify(run.lines)} walks ${JSON.stringify(walks.map(w => [w.label, w.ok, w.escalate]).slice(0, 8))}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.match(run.lines.at(-1), /^Excavation not finished: 288 block\(s\) are still uncut \(4 section\(s\) I could not walk to\)/, run.lines.join(' | '))
  assert.ok(EX_CORRIDOR.every(cell => sim.blockName(...cell) === 'cobblestone'), 'the player wall stands')
  assert.equal(s.solidLeft().length, 288)
  assert.equal(mod.state.finished, false)
  assert.deepEqual(mod.state.unreachable.sort(), ['0,0', '0,3', '3,0', '3,3'])
  assert.equal(mod.state.pillar, null)
  assert.ok(sim.bot.entity.position.x < -1, 'still on its side of the wall: ' + sim.bot.entity.position)
  assert.deepEqual(hands.lying(), [])
  s.ownKept()
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`E2 ${JSON.stringify({ runTicks: run.ticks, refusedWalks: walks.filter(w => !w.ok).length, ...fair })}`)
})

test('E2 (mutation check): brain/excavation/move.js without its plain walk digs its way past the player\'s wall (a tunnel through the rock beside it) to reach a section', async context => {
  const s = await roomWorld(context, { extra: wallCorridor, lib: excavationWith(MOVE_ESCALATES) })
  s.chat('excavate')
  const run = await s.runQueued(60000)
  const outside = s.sim.dug.filter(d => !inRoomVolume(d.at) && !pillarDig(s.sim, d))
  context.diagnostic(`E2 mutant ${JSON.stringify({ lines: run.lines.slice(-1), dugOutsideTheRoom: outside.map(d => d.name + '@' + d.at), escalated: s.walks.filter(w => w.escalate !== false).length })}`)
  assert.ok(outside.length > 0, 'the escalating walk dug its way past the player\'s wall (outside the room): ' + JSON.stringify(s.sim.dug.slice(0, 6)))
})

// ---------------------------------------------------------------- E3: lava next to the room, Walter's blocks inside it ----------------------------------------------------------------
// lava behind the east wall next to (5,68,3) and in the roof over (1,73,1); Walter's stone bricks at (3,67,4), his chest at (4,66,1) and a plank at (0,70,0)
const EX_LAVA = [[6, 68, 3], [1, 74, 1]]
const EX_LAVA_NEXT = [[5, 68, 3], [1, 73, 1]]
const EX_WALTER = { '3,67,4': 'stone_bricks', '4,66,1': 'chest', '0,70,0': 'oak_planks' }
const hazards = sim => {
  for (const cell of EX_LAVA) sim.set(...cell, 'lava', { level: 0 })
  for (const [k, name] of Object.entries(EX_WALTER)) sim.set(...k.split(',').map(Number), name, name === 'chest' ? { facing: 'north', type: 'single', waterlogged: false } : {})
}

test('E3: lava next to two dig cells and Walter\'s stone bricks, chest and plank inside the room: none of those five is touched, every other block is dug, the job finishes and says what it skipped', async context => {
  const s = await roomWorld(context, { extra: hazards })
  const { sim, walks, steps, mod, chat, hands } = s
  chat('excavate')
  const run = await s.runQueued(60000)
  context.diagnostic(`E3 lines ${JSON.stringify(run.lines)} skipped ${JSON.stringify(mod.state.skipped)} lying ${JSON.stringify(hands.lying())} placed ${JSON.stringify(sim.placed.map(p => p.at.join(',')))}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.match(run.lines.at(-1), /^Excavation finished: 283 blocks dug\. Skipped: .*\. 5 drop\(s\) lie on blocks I left standing, out of my reach \(e\.g\. \d+,\d+,\d+\)\.$/, run.lines.join(' | '))
  for (const why of ['lava-adjacent', 'protected:stone_bricks', 'protected:chest', 'protected:oak_planks']) assert.match(run.lines.at(-1), new RegExp(`\\d+ ${why}`), why)
  assert.doesNotMatch(run.lines.at(-1), /no-line-of-sight|out-of-reach/, 'a block dug later (by a sweep) is not reported as skipped')
  assert.deepEqual(Object.keys(mod.state.skipped).sort(), ['lava-adjacent', 'protected:chest', 'protected:oak_planks', 'protected:stone_bricks'])
  const keep = new Set([...EX_LAVA_NEXT.map(cellKey), ...Object.keys(EX_WALTER)])
  assert.deepEqual(s.solidLeft(keep), [], 'every other block of the room is dug')
  for (const cell of EX_LAVA) assert.equal(sim.blockName(...cell), 'lava')
  for (const cell of EX_LAVA_NEXT) assert.equal(sim.blockName(...cell), 'stone', 'the block between the room and the lava stays at ' + cell)
  for (const [k, name] of Object.entries(EX_WALTER)) assert.equal(sim.blockName(...k.split(',').map(Number)), name, 'Walter\'s ' + name + ' stays')
  assert.equal(mod.state.finished, true)
  s.pillarGone()
  // the drops of the blocks above Walter's plank and bricks came to rest on them, out of reach: reported (above), not chased
  const ledges = new Set(['0,71,0', '3,68,4'])
  context.diagnostic('E3 lying at the end ' + JSON.stringify(hands.lying()))
  await sim.run(null, 20)
  assert.deepEqual(hands.lying().filter(item => !ledges.has(cellKey(item.at))), [], 'nothing else lying around')
  assert.equal(hands.lying().length, 5)
  assert.deepEqual(walks.filter(w => w.label === 'a drop' && !w.ok), [], 'no walk to a drop it cannot get to')
  s.ownKept()
  const fair = playedFairly(sim, walks, steps, s.jobOnly(keep))
  context.diagnostic(`E3 ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
})

// ---------------------------------------------------------------- E4: stopped while up on the pillar; a restart with the pillar on disk ----------------------------------------------------------------

test('E4: "pause excavation" while the bot stands on a 3 block pillar: it digs down ONLY its pillar, ends on the floor, keeps everything; "resume excavation" finishes the room without digging any cell twice', async context => {
  const s = await roomWorld(context)
  const { sim, walks, steps, mod, chat, hands, bot } = s
  chat('excavate')
  let stoppedAt = null
  const stopped = await s.runQueued(60000, {
    during: ctx => {
      const p = mod.state.pillar
      if (stoppedAt || !p || p.cells.length < 3 || bot.entity.position.y < EX.floorY + 3 - 0.01 || !bot.entity.onGround) return
      stoppedAt = { tick: sim.ticks, cells: [...p.cells], feet: +bot.entity.position.y.toFixed(2), line: chat('pause excavation') }
      ctx.abort('user-stop')
    }
  })
  context.diagnostic(`E4 stopped ${JSON.stringify({ stoppedAt, lines: stopped.lines, at: bot.entity.position, pillar: mod.state.pillar })}`)
  assert.ok(stoppedAt, 'the stop came while the bot stood on its pillar')
  assert.equal(stopped.error && stopped.error.name, 'AbortError')
  assert.match(stoppedAt.line, /pausing the excavation/)
  await sim.run(null, 40)
  for (const cell of stoppedAt.cells) assert.equal(sim.blockName(...cell.split(',').map(Number)), 'air', 'pillar block gone at ' + cell)
  assert.equal(mod.state.pillar, null)
  assert.ok(Math.abs(bot.entity.position.y - EX.floorY) < 0.01, 'back on the floor: ' + bot.entity.position)
  assert.equal(mod.state.active, false)
  assert.deepEqual(hands.lying(), [])
  s.ownKept()
  const half = playedFairly(sim, walks, steps, s.jobOnly())

  chat('resume excavation')
  const again = await s.runQueued(60000)
  context.diagnostic(`E4 again ${JSON.stringify({ lines: again.lines, skipped: mod.state.skipped })}`)
  assert.equal(again.error, undefined, String(again.error && again.error.stack))
  assert.match(again.lines.at(-1), /^Excavation finished: 288 blocks dug\./, again.lines.join(' | '))
  assert.deepEqual(s.solidLeft(), [])
  const room = sim.dug.filter(d => !pillarDig(sim, d))
  assert.equal(new Set(room.map(d => cellKey(d.at))).size, room.length, 'no room cell dug twice')
  s.pillarGone()
  assert.deepEqual(hands.lying(), [])
  s.ownKept()
  const fair = playedFairly(sim, walks, steps, s.jobOnly())
  context.diagnostic(`E4 ${JSON.stringify({ stoppedAt, half, againTicks: again.ticks, ...fair })}`)
})

// A crash while up on the pillar: section 0,0 had its base and ceiling dug, the bot stood on 3 cobblestone blocks at (1,64..66,1) and the state on
// disk lists them (plus the 4th cell it had not placed yet). Walter's own cobblestone block sits in the corridor wall next to the antechamber.
const EX_CRASH_PILLAR = [[1, 64, 1], [1, 65, 1], [1, 66, 1]]
const EX_WALTER_COBBLE = [-2, 65, 5]
function crashedRoom(sim) {
  for (let x = 0; x <= 2; x++) for (let z = 0; z <= 2; z++) for (let y = 66; y <= 70; y++) sim.clear(x, y, z)
  for (const cell of EX_CRASH_PILLAR) sim.set(...cell, 'cobblestone')
  sim.set(...EX_WALTER_COBBLE, 'cobblestone')
}
function crashedState(dir) {
  const state = { version: 1, active: true, finished: false, done: ['0,0'], doneCeiling: ['0,0'], doneHigh: [], pillar: { x: 1, z: 1, cells: [...EX_CRASH_PILLAR.map(cellKey), '1,67,1'] }, leftCells: 0, dug: 45, skipped: {}, startedAt: '2026-12-17T08:00:00.000Z', finishedAt: null, total: 4, pauseReason: null, unreachable: [], importedFrom: null, updatedAt: '2026-12-17T08:10:00.000Z' }
  fs.writeFileSync(path.join(dir, 'excavation-state.json'), JSON.stringify(state))
}

test('E4b: a restart with the pillar on disk and the bot still on top of it: start() resumes Walter\'s go, the 3 recorded blocks come down first (nothing else), then the room is finished', async context => {
  const dir = tmpDir(context, 'excavation-physics-crash-')
  crashedState(dir)
  const s = await roomWorld(context, { extra: crashedRoom, dir, pos: [1.5, 67, 1.5] })
  const { sim, walks, steps, mod, hands, bot } = s
  assert.equal(sim.blockName(1, 66, 1), 'cobblestone')
  assert.ok(Math.abs(bot.entity.position.y - 67) < 0.01, 'standing on the pillar: ' + bot.entity.position)
  mod.start()
  const run = await s.runQueued(60000)
  context.diagnostic(`E4b lines ${JSON.stringify(run.lines)} first digs ${JSON.stringify(sim.dug.slice(0, 4).map(d => d.name + '@' + d.at))}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.deepEqual(sim.dug.slice(0, 3).map(d => cellKey(d.at)), ['1,66,1', '1,65,1', '1,64,1'], 'the recorded pillar comes down first, top first')
  assert.ok(sim.dug.slice(0, 3).every(d => d.onGround && /pickaxe/.test(d.held)))
  assert.equal(sim.blockName(...EX_WALTER_COBBLE), 'cobblestone', 'Walter\'s own cobblestone stays')
  assert.match(run.lines.at(-1), /^Excavation finished: 288 blocks dug\. Nothing skipped\./, run.lines.join(' | '))
  assert.deepEqual(s.solidLeft(), [])
  s.pillarGone()
  for (const cell of EX_CRASH_PILLAR) assert.equal(sim.blockName(...cell), 'air')
  assert.deepEqual(hands.lying(), [])
  for (const item of EX_PERSONAL) assert.equal(sim.count(item), EX_OWN[item], `the bot's own ${item}`)
  const crashCells = new Set(EX_CRASH_PILLAR.map(cellKey))
  const fair = playedFairly(sim, walks, steps, { digOk: d => crashCells.has(cellKey(d.at)) || s.jobOnly().digOk(d), placeOk: s.jobOnly().placeOk })
  context.diagnostic(`E4b ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
})

// ================================================================ brain/build (the lookout tower) ================================================================
// A flat grass meadow (ground y 63, stone below). The site centre is set to 12,12 with a 2 block survey radius, so the survey picks the origin
// 10,64,10: the 5x5 ring x 10..14, z 10..14, the deck x 9..15, z 9..15, the pillar in column 12,12. The bot starts west of it at 3.5,64,12.5.
const BLUEPRINT = require('../brain/build/blueprint')
const BU = { site: { x: 10, z: 10, radius: 2, maxDy: 1, yRange: 48 }, protect: [], limits: { surveyRetries: 3, surveyRetryMs: 10000 } }
const BU_O = { ox: 10, oy: 64, oz: 10 }
const BU_START = [3.5, 64, 12.5]
const BU_MATERIALS = { stone_bricks: 118, spruce_log: 36, spruce_planks: 52, spruce_door: 1, ladder: 10, torch: 4, cobblestone: 24 }
const BU_OWN = { stone_pickaxe: 1, bread: 10, diamond: 2, oak_sapling: 3 }
const BU_STEPS = BLUEPRINT.tower(BU_O)
const BU_CELLS = new Set(BU_STEPS.map(st => st.key))

function buildMeadow(sim, { extra = () => {} } = {}) {
  sim.fill(-6, 56, -6, 30, 62, 30, 'stone')
  sim.fill(-6, 63, -6, 30, 63, 30, 'grass_block')
  extra(sim)
}

async function meadowWorld(context, { extra, lib, config = {}, inv = { ...BU_MATERIALS, ...BU_OWN }, pos = BU_START, dir = null } = {}) {
  const w = await world(context, { prefix: 'build-physics-', dir, pos, bounds: { x0: -8, x1: 32, y0: 14, y1: 114, z0: -8, z1: 32 }, inv, build: sim => buildMeadow(sim, { extra }) })
  w.api.buildConfig = { ...BU, ...config }
  const mod = (lib || require('../brain/build'))(w.api)
  const ownKept = () => { for (const [item, count] of Object.entries(BU_OWN)) assert.equal(w.sim.count(item), count, `the bot's own ${item}`) }
  const centre = { x: BU_O.ox + 2, z: BU_O.oz + 2 }
  // what the job may touch: blueprint pieces in their cells, its own pillar cobblestone in the centre column (and then only those cells)
  const pillarCell = (at) => at[0] === centre.x && at[2] === centre.z && at[1] >= BU_O.oy && at[1] <= BU_O.oy + 10
  const jobOnly = {
    digOk: dig => dig.name === 'cobblestone' && pillarCell(dig.at) && pillarDig(w.sim, dig),
    placeOk: place => (place.name === 'cobblestone' && pillarCell(place.at)) || BU_STEPS.some(st => st.key === cellKey(place.at) && st.item === place.name)
  }
  // README "Deviations": the outer deck ring is placed against the OUTWARD face of the inner ring from the pillar in the middle (the block is in view,
  // the face is not; no fair face exists from there). Only those 20 pieces may click a hidden face.
  const OUTER_DECK = new Set(BU_STEPS.filter(st => st.phase === 'deck' && BLUEPRINT.OUTER.some(([x, z]) => st.x === BU_O.ox + x && st.z === BU_O.oz + z)).map(st => st.key))
  jobOnly.hiddenFaceOk = place => OUTER_DECK.has(cellKey(place.at))
  const built = () => BU_STEPS.filter(st => !st.optional && BLUEPRINT.satisfied(st, w.sim.blockName(st.x, st.y, st.z)))
  const pillarLeft = () => { const out = []; for (let y = BU_O.oy; y <= BU_O.oy + 11; y++) if (w.sim.blockName(centre.x, y, centre.z) === 'cobblestone') out.push(y); return out }
  return { ...w, mod, ownKept, centre, jobOnly, built, pillarLeft, OUTER_DECK }
}

test('B1: "build tower" on a flat meadow: survey, 9 courses + floor + deck + parapet + torches from a 10 block pillar, the pillar taken down, ladder, centre fills, the door from outside; every piece in reach and in view, the bot ends outside the door', async context => {
  const s = await meadowWorld(context)
  const { sim, walks, steps, mod, chat, hands, bot } = s
  const line = chat('build tower')
  assert.equal(line, '', 'queued quietly')
  const run = await s.runQueued(40000)
  context.diagnostic(`B1 lines ${JSON.stringify(run.lines)} state ${JSON.stringify({ phase: mod.state.phase, skipped: mod.state.skipped, pillar: mod.state.pillar, blocks: mod.state.blocks })} logs ${JSON.stringify(s.logs.filter(l => !/pillar ok/.test(l)).slice(-15))}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.deepEqual(mod.state.site && [mod.state.site.ox, mod.state.site.oy, mod.state.site.oz], [10, 64, 10])
  assert.equal(run.lines.at(-1), 'My tower is finished at 10, 64, 10.', run.lines.join(' | '))
  const missing = BU_STEPS.filter(st => !st.optional && !BLUEPRINT.satisfied(st, sim.blockName(st.x, st.y, st.z)))
  assert.deepEqual(missing.map(st => `${st.phase}@${st.key}`), [], 'every blueprint piece stands')
  assert.equal(mod.state.finished, true)
  assert.deepEqual(s.logs.filter(l => /could not reach/.test(l)), [], 'every standing place reached at the first try (the bot landed before it was judged)')
  assert.deepEqual(s.pillarLeft(), [], 'the pillar is gone')
  assert.equal(mod.state.pillar, null)
  const p = bot.entity.position
  assert.ok(Math.floor(p.x) === 12 && Math.floor(p.z) === 15 && Math.abs(p.y - 64) < 0.01, 'outside the door: ' + p)
  assert.deepEqual(hands.lying(), [], 'no item left on the ground')
  for (const [item, count] of Object.entries(BU_MATERIALS)) if (item !== 'cobblestone') assert.equal(sim.count(item), count - BU_STEPS.filter(st => !st.optional && st.item === item).length, 'used exactly the blueprint\'s ' + item)
  assert.equal(sim.count('cobblestone'), BU_MATERIALS.cobblestone, 'every pillar block came back')
  const down = sim.dug.filter(d => pillarDig(sim, d))
  assert.equal(down.length, 10)
  assert.deepEqual(down.filter(d => !d.onGround || !/_pickaxe$/.test(d.held)), [], 'every pillar block dug standing (not mid-fall) with a pickaxe')
  s.ownKept()
  const fair = playedFairly(sim, walks, steps, s.jobOnly)
  context.diagnostic(`B1 ${JSON.stringify({ runTicks: run.ticks, pieces: mod.state.blocks, pillarBlocks: sim.placed.filter(x => x.name === 'cobblestone').length, ...fair })}`)
})

// the scheduler's retry: the same task (same task state) runs again until it is done or parks
async function runUntilSettled(s, maxRuns = 8, maxTicks = 40000) {
  const runs = []
  for (let i = 0; i < maxRuns; i++) {
    const run = await s.runQueued(maxTicks, { resumed: i > 0 })
    runs.push(run)
    if (!run.value || run.value.status !== 'retry') return { runs, last: run, lines: runs.flatMap(r => r.lines) }
    s.submitted.unshift(run.task)
  }
  assert.fail('still retrying after ' + maxRuns + ' runs')
}

// ---------------------------------------------------------------- B2: the site fenced in by Walter ----------------------------------------------------------------
// A 3 high stone brick wall all round the yard x 4..20, z 4..20 (outside the survey's 11x11 reads), the bot outside it at 1.5,64,12.5.
const BU_YARD = []
for (let y = 64; y <= 66; y++) for (let i = 4; i <= 20; i++) { BU_YARD.push([i, y, 4], [i, y, 20]); if (i > 4 && i < 20) BU_YARD.push([4, y, i], [20, y, i]) }
const fenceSite = sim => { for (const cell of BU_YARD) sim.set(...cell, 'stone_bricks') }
const buildWith = (mutations) => loadMutated('../brain/build', mutations, ['../brain/build/engine'])

test('B2: the site inside Walter\'s walled yard (production escalate: true): the survey finds it, but nothing is dug, placed or climbed; after a few retries the tower parks and says it cannot walk there', async context => {
  const s = await meadowWorld(context, { extra: fenceSite, pos: [1.5, 64, 12.5] })
  const { sim, walks, steps, mod, chat, hands, bot } = s
  chat('build tower')
  const { runs, last, lines } = await runUntilSettled(s)
  context.diagnostic(`B2 ${JSON.stringify({ runs: runs.length, values: runs.map(r => r.value), lines, walks: walks.map(w => [w.label, w.ok, w.escalate]) })}`)
  assert.equal(last.error, undefined, String(last.error && last.error.stack))
  assert.equal(last.value.status, 'park')
  assert.match(lines.at(-1), /^Tower: I cannot walk to the site at 10, 64, 10 \(.*\)\. I will not dig or build my way in\.$/, lines.join(' | '))
  assert.ok(BU_YARD.every(cell => sim.blockName(...cell) === 'stone_bricks'), 'the yard wall stands')
  assert.equal(s.built().length, 0, 'nothing of the tower was placed')
  assert.equal(mod.state.pillar, null)
  assert.ok(bot.entity.position.x < 4, 'still outside the yard: ' + bot.entity.position)
  assert.deepEqual(hands.lying(), [])
  s.ownKept()
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`B2 fair ${JSON.stringify({ ticks: runs.reduce((n, r) => n + r.ticks, 0), refusedWalks: walks.filter(w => !w.ok).length, ...fair })}`)
})

test('B2 (mutation check): brain/build/engine.js without its plain walk digs or builds its way into Walter\'s yard', async context => {
  const lib = buildWith({ '../brain/build/engine': [['const work = Promise.resolve(tryGoto(goal, label, ms, PLAIN_WALK))', 'const work = Promise.resolve(tryGoto(goal, label, ms))']] })
  const s = await meadowWorld(context, { extra: fenceSite, pos: [1.5, 64, 12.5], lib })
  s.chat('build tower')
  const run = await s.runQueued(40000)
  const foreign = [...s.sim.dug.filter(d => !s.jobOnly.digOk(d)), ...s.sim.placed.filter(p => !s.jobOnly.placeOk(p))]
  context.diagnostic(`B2 mutant ${JSON.stringify({ lines: run.lines.slice(-2), foreign: foreign.slice(0, 6).map(x => x.name + '@' + x.at), escalated: s.walks.filter(w => w.escalate !== false).map(w => [w.label, w.ok]) })}`)
  assert.ok(foreign.length > 0, 'the escalating walk dug or placed blocks that are not the tower\'s to get in')
})

test('B2 (mutation check): without the site-walk retry limit the walled-off tower retries for ever and never tells Walter', async context => {
  const lib = buildWith({ '../brain/build/engine': [['if (ctx.state.siteTries > L.surveyRetries)', 'if (false)']] })
  const s = await meadowWorld(context, { extra: fenceSite, pos: [1.5, 64, 12.5], lib })
  s.chat('build tower')
  await assert.rejects(runUntilSettled(s, 6), /still retrying after 6 runs/)
})

test('E3 (mutation check): without the ledge filter the job chases drops lying on Walter\'s blocks (failed walks) and says nothing about them', async context => {
  const s = await roomWorld(context, { extra: hazards, lib: excavationWith({ '../brain/excavation/engine': [[' && !onLedge(e.position) && !hung.has(e.id))', ' && !hung.has(e.id))'], ['const ledge = ledgeDrops(), ', 'const ledge = [], ']] }) })
  s.chat('excavate')
  const run = await s.runQueued(60000)
  const failed = s.walks.filter(w => w.label === 'a drop' && !w.ok)
  context.diagnostic(`E3 mutant ledge ${JSON.stringify({ last: run.lines.at(-1), failedDropWalks: failed.length })}`)
  assert.ok(failed.length > 0, 'walks to drops on a ledge fail')
  assert.doesNotMatch(run.lines.at(-1), /drop\(s\) lie on blocks/)
})

test('E3 (mutation check): without unskip() the finished line reports blocks as "not in view" that a sweep dug later', async context => {
  const s = await roomWorld(context, { extra: hazards, lib: excavationWith({ '../brain/excavation/engine': [['    state.dug++\n    unskip(key)', '    state.dug++']] }) })
  s.chat('excavate')
  const run = await s.runQueued(60000)
  context.diagnostic(`E3 mutant skip ${JSON.stringify({ last: run.lines.at(-1) })}`)
  assert.match(run.lines.at(-1), /\d+ no-line-of-sight/)
})

test('E4b (mutation check): with the leftover pillar removed AFTER the first scan (the old order) the first pass leaves its column out and reports blocks as not in view', async context => {
  const dir = tmpDir(context, 'excavation-physics-crash-')
  crashedState(dir)
  const lib = excavationWith({ '../brain/excavation/engine': [
    ["    if (state.pillar) { note('removing a pillar left from an earlier run'); await pillar.dismantle(ctx) }\n    const first0 = await loadedScan(ctx)", '    const first0 = await loadedScan(ctx)'],
    ["    state.active = true; state.pauseReason = null; state.finished = false; save()\n    const total = all.length", "    state.active = true; state.pauseReason = null; state.finished = false; save()\n    if (state.pillar) { note('removing a pillar left from an earlier run'); await pillar.dismantle(ctx) }\n    const total = all.length"],
    ['    state.dug++\n    unskip(key)', '    state.dug++']
  ] })
  const s = await roomWorld(context, { extra: crashedRoom, dir, pos: [1.5, 67, 1.5], lib })
  s.mod.start()
  const run = await s.runQueued(60000)
  context.diagnostic(`E4b mutant ${JSON.stringify({ last: run.lines.at(-1), skipped: s.mod.state.skipped })}`)
  assert.ok(s.mod.state.skipped['no-line-of-sight'] > 0, 'the first pass skipped blocks behind the forgotten column: ' + JSON.stringify(s.mod.state.skipped))
})

// ---------------------------------------------------------------- B3: stopped while up on the tower pillar; a restart with the pillar on disk ----------------------------------------------------------------

test('B3: "pause building" while the bot stands 6 blocks up on its pillar: it digs ONLY its pillar down, ends on the ground inside the ring, every placed piece stays; "resume building" finishes the tower', async context => {
  const s = await meadowWorld(context)
  const { sim, walks, steps, mod, chat, hands, bot } = s
  chat('build tower')
  let stoppedAt = null
  const stopped = await s.runQueued(40000, {
    during: ctx => {
      const p = mod.state.pillar
      if (stoppedAt || !p || p.cells.length < 6 || bot.entity.position.y < BU_O.oy + 6 - 0.01 || !bot.entity.onGround) return
      stoppedAt = { tick: sim.ticks, cells: [...p.cells], feet: +bot.entity.position.y.toFixed(2), pieces: s.built().length, line: chat('pause building') }
      ctx.abort('user-stop')
    }
  })
  await sim.run(null, 40)
  context.diagnostic(`B3 stopped ${JSON.stringify({ stoppedAt, lines: stopped.lines, at: bot.entity.position, pillar: mod.state.pillar, built: s.built().length })}`)
  assert.ok(stoppedAt, 'the stop came while the bot stood on its pillar')
  assert.equal(stopped.error && stopped.error.name, 'AbortError')
  assert.match(stoppedAt.line, /pausing the tower/)
  assert.deepEqual(s.pillarLeft(), [], 'the pillar is gone')
  assert.equal(mod.state.pillar, null)
  assert.ok(Math.abs(bot.entity.position.y - BU_O.oy) < 0.01 && Math.floor(bot.entity.position.x) === s.centre.x, 'down on the ground in the middle: ' + bot.entity.position)
  assert.ok(s.built().length >= stoppedAt.pieces, 'every piece placed before the stop still stands')
  assert.equal(mod.state.active, false)
  assert.deepEqual(hands.lying(), [])
  assert.equal(sim.count('cobblestone'), BU_MATERIALS.cobblestone, 'every pillar block came back')
  const half = playedFairly(sim, walks, steps, s.jobOnly)

  chat('resume building')
  const again = await s.runQueued(40000)
  context.diagnostic(`B3 again ${JSON.stringify({ lines: again.lines, skipped: mod.state.skipped })}`)
  assert.equal(again.error, undefined, String(again.error && again.error.stack))
  assert.equal(again.lines.at(-1), 'My tower is finished at 10, 64, 10.', again.lines.join(' | '))
  assert.equal(s.built().length, BU_STEPS.filter(st => !st.optional).length)
  assert.deepEqual(s.pillarLeft(), [])
  assert.deepEqual(hands.lying(), [])
  assert.equal(sim.count('cobblestone'), BU_MATERIALS.cobblestone)
  s.ownKept()
  const fair = playedFairly(sim, walks, steps, s.jobOnly)
  context.diagnostic(`B3 ${JSON.stringify({ stoppedAt: { ...stoppedAt, cells: stoppedAt.cells.length }, half, againTicks: again.ticks, ...fair })}`)
})

// A crash with the bot up on the pillar: courses 0..4 and the floor stand, 5 cobblestone blocks at 12,64..68,12 with the bot on top. The state on disk
// lists them, the 6th cell (recorded before it was placed, as pillar.js does, and never placed) and, tampered, 9,64,9 where Walter has a cobblestone block.
const BU_CRASH_PILLAR = [64, 65, 66, 67, 68].map(y => [12, y, 12])
const BU_WALTER_COBBLE = [9, 64, 9]
const BU_CRASH_STEPS = BU_STEPS.filter(st => st.stage === 'pillar' && st.feet <= 4)
function crashedTower(sim) {
  for (const st of BU_CRASH_STEPS) sim.set(st.x, st.y, st.z, st.block)
  for (const cell of BU_CRASH_PILLAR) sim.set(...cell, 'cobblestone')
  sim.set(...BU_WALTER_COBBLE, 'cobblestone')
}
function crashedTowerState(dir) {
  const state = {
    version: 1, active: true, finished: false, site: { ox: 10, oy: 64, oz: 10, score: -63000, flat: 0, ground: 63, dist: 0, low: [] }, centre: { x: 10, z: 10 }, phase: 'walls',
    pillar: { x: 12, z: 12, cells: [...BU_CRASH_PILLAR.map(cellKey), '12,69,12', cellKey(BU_WALTER_COBBLE)] }, placed: BU_CRASH_STEPS.map(st => st.key), blocks: BU_CRASH_STEPS.length,
    skipped: {}, startedAt: '2026-12-17T09:00:00.000Z', finishedAt: null, pauseReason: null, updatedAt: '2026-12-17T09:05:00.000Z'
  }
  fs.writeFileSync(path.join(dir, 'build-state.json'), JSON.stringify(state))
}

test('B3b: a restart with the pillar on disk and the bot on top: start() takes down ONLY the recorded pillar cells in the pillar column (Walter\'s cobblestone named in a tampered record stays), then carries on and finishes the tower', async context => {
  const dir = tmpDir(context, 'build-physics-crash-')
  crashedTowerState(dir)
  const inv = { ...BU_OWN }
  for (const [item, count] of Object.entries(BU_MATERIALS)) inv[item] = count - BU_CRASH_STEPS.filter(st => st.item === item).length
  inv.cobblestone = BU_MATERIALS.cobblestone - BU_CRASH_PILLAR.length
  const s = await meadowWorld(context, { extra: crashedTower, dir, pos: [12.5, 69, 12.5], inv })
  const { sim, walks, steps, mod, hands, bot } = s
  assert.ok(Math.abs(bot.entity.position.y - 69) < 0.01, 'standing on the pillar: ' + bot.entity.position)
  mod.start()
  const run = await s.runQueued(40000)
  context.diagnostic(`B3b lines ${JSON.stringify(run.lines)} first digs ${JSON.stringify(sim.dug.slice(0, 6).map(d => d.name + '@' + d.at))}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.deepEqual(sim.dug.slice(0, 5).map(d => cellKey(d.at)), ['12,68,12', '12,67,12', '12,66,12', '12,65,12', '12,64,12'], 'the recorded pillar comes down first, top first')
  assert.ok(sim.dug.slice(0, 5).every(d => d.onGround && /pickaxe/.test(d.held)), 'standing, pickaxe in hand')
  assert.equal(sim.blockName(...BU_WALTER_COBBLE), 'cobblestone', 'Walter\'s cobblestone stays')
  assert.equal(run.lines.at(-1), 'My tower is finished at 10, 64, 10.', run.lines.join(' | '))
  assert.equal(s.built().length, BU_STEPS.filter(st => !st.optional).length)
  assert.deepEqual(s.pillarLeft(), [])
  assert.equal(mod.state.pillar, null)
  assert.deepEqual(hands.lying(), [])
  assert.equal(sim.count('cobblestone'), BU_MATERIALS.cobblestone, 'the crashed pillar\'s blocks came back too')
  s.ownKept()
  const crash = new Set(BU_CRASH_PILLAR.map(cellKey))
  const fair = playedFairly(sim, walks, steps, { ...s.jobOnly, digOk: d => crash.has(cellKey(d.at)) || s.jobOnly.digOk(d) })
  context.diagnostic(`B3b ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
})

test('B1 (mutation check): brain/build/pillar.js without the land-first wait digs the pillar down mid-fall, 5x slower', async context => {
  const lib = loadMutated('../brain/build', { '../brain/build/pillar': [['      for (let i = 0; i < 40 && bot.entity.onGround === false; i++) await sleep(25)\n', '']] }, ['../brain/build/engine'])
  const s = await meadowWorld(context, { lib })
  s.chat('build tower')
  await s.runQueued(40000)
  const airborne = s.sim.dug.filter(d => pillarDig(s.sim, d) && !d.onGround)
  context.diagnostic(`B1 mutant pillar ${JSON.stringify({ airborne: airborne.length, ticks: airborne.map(d => d.ticks).slice(0, 3) })}`)
  assert.ok(airborne.length >= 5, 'pillar blocks dug while falling: ' + airborne.length)
})

test('B1 (mutation check): the old centre-fill references (the east face of the plank under the bot\'s own feet) are clicks on a face the eye cannot see', async context => {
  const lib = loadMutated('../brain/build', { '../brain/build/blueprint': [
    ["face: [-1, 0, 0], refKind: 'side', ref: [3, DECK, 2], course: DECK, phase: 'fill'", "face: [1, 0, 0], refKind: 'side', ref: [1, DECK, 2], course: DECK, phase: 'fill'"],
    ["face: [-1, 0, 0], refKind: 'side', ref: [3, 4, 2], course: 4, phase: 'fill'", "face: [1, 0, 0], refKind: 'side', ref: [1, 4, 2], course: 4, phase: 'fill'"]
  ] }, ['../brain/build/engine'])
  const s = await meadowWorld(context, { lib })
  s.chat('build tower')
  await s.runQueued(40000)
  const hidden = s.sim.placed.filter(p => !p.faceSeen && !s.OUTER_DECK.has(cellKey(p.at)))
  context.diagnostic(`B1 mutant fills ${JSON.stringify(hidden.map(p => p.name + '@' + p.at + ' ref ' + p.ref))}`)
  assert.deepEqual(hidden.map(p => cellKey(p.at)).sort(), ['12,68,12', '12,73,12'])
})

test('B1 (mutation check): judging the stand before the bot has landed on it misses the fill-floor stand (a wasted placement pass)', async context => {
  const lib = loadMutated('../brain/build', { '../brain/build/engine': [['    for (let i = 0; i < 20 && bot.entity.onGround === false; i++) await ctx.sleep(50)\n', '']] })
  const s = await meadowWorld(context, { lib })
  s.chat('build tower')
  await s.runQueued(40000)
  const missed = s.logs.filter(l => /could not reach/.test(l))
  context.diagnostic(`B1 mutant stand ${JSON.stringify(missed)}`)
  assert.ok(missed.length > 0)
})
