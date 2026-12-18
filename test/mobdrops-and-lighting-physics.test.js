'use strict'
// brain/mobdrops (a mob farm's drops: collect, sort, store; CIV-21) and brain/lighting (torches in the dark spots of the routes the bot walks)
// on REAL mineflayer-pathfinder + prismarine-physics (tools/ladderlab/world over test/nav.helpers): offline, virtual time, no server. Both
// modules are loaded through their own register(api), driven by their own chat commands ("mob drops start", "light up") and run as their own
// scheduler task (task.run(ctx)) or idle routine (routine.due() / routine.make()), over the real Navigator at its PRODUCTION default
// `escalate: true` (a go-to the plain planner cannot solve digs, bridges and pillars unless the caller passes escalate: false), the real
// autopilot body skills (brain/autopilot/skills.js: S.goto, S.fetch, S.store), brain/ironfarm makeIo (mobdrops' io) and the real brain/los.js,
// wired as brain/index.js wires them (api.gotoNear = nav.gotoNear, api.tryGoto passes opts through, api.ensureLineOfSight walks with escalate: false).
//
// Model rules (what the lab enforces; a breach is refused and recorded):
//   - containers: an open is refused (and hangs, as an out-of-reach open does on a server: the module's own 8 s open timeout ends it) beyond
//     4.5 blocks from the eye to the block's centre or without the crosshair on it: a ray from the eye that first hits the container's SHAPE,
//     aimed at its middle or 0.4 in from the middle of a face. A DOUBLE CHEST is one 54-slot inventory: opening either half shows both, a
//     hopper fills it from slot 0. A chest whose lid is under a full block (either half of a double chest) does not open (vanilla): the open
//     hangs, it is not a rule breach.
//   - placing: the target cell must be empty and not hold the player (unless the block has no collision box, like a torch), the clicked face
//     within 4.5 of the eye, turned toward the eye (no top face from below) and in view (a clear ray from the eye to its centre or to a point
//     0.4 in from its edges). Nothing else can be placed than what the hand holds.
//   - block light: flood fill from every torch (14) through every cell that is not a full cube (glass lets light through), one level per
//     block; a full block is dark. The client learns new light 3 ticks after a block changes (light comes from the server a moment later).
//     The world is underground: no sky light.
//   - fairness: every physics tick on the ground moves under 0.35 blocks, an airborne one under 0.52 as in vanilla; the only other larger
//     steps are the pathfinder's recentring on an idle tick. No dig and no placement unless the scenario allows it (torches, for lighting).
//   - hand: the bot never moves with a lava bucket in its hand (Walter's rule 2): checked every tick.
// NOT modelled (unproven on a live server): mobs, the farm's kill, hoppers pulling from chests, item entities from the farm, hunger,
// server-side inventory desync, real window/packet latency, chunk loading, sky light, light through slabs and stairs.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const Module = require('node:module')
const { rig, Vec3, mcData, Block } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSkills = require('../brain/autopilot/skills')
const makeSafehand = require('../brain/safehand')
const losLib = require('../brain/los')

const REACH = 4.5
const DOUBLE_SLOTS = 54, CHEST_SLOTS = 27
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
    for (const [file, entry] of saved) { if (entry) require.cache[file] = entry; else delete require.cache[file] }
  }
}

// ---------------------------------------------------------------- shared: virtual time, step log, fairness ----------------------------------------------------------------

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
function quietSkills(bot) {
  bot._lastResyncAt = Infinity
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
}
function stepLog(sim, bot) {
  const steps = []
  let last = bot.entity.position.clone()
  const snapped = (value, before) => value !== before && Math.abs(value - Math.floor(value) - 0.5) < 1e-9
  bot.on('physicsTick', () => {
    const here = bot.entity.position
    const idle = Object.values(bot.controlState).every(held => !held)
    steps.push({ tick: sim.ticks, distance: Math.hypot(here.x - last.x, here.z - last.z), recentred: idle && (snapped(here.x, last.x) || snapped(here.z, last.z)), airborne: !!bot.controlState.jump || !bot.entity.onGround, at: here.clone() })
    last = here.clone()
  })
  return steps
}
const walkedOf = steps => steps.reduce((sum, step) => sum + step.distance, 0)

// every dig and place allowed by `digOk` / `placeOk` (default: none), nothing refused; every walk plain; every tick a physics step
function playedFairly(sim, walks, steps, { digOk = () => false, placeOk = () => false, plain = true } = {}) {
  assert.deepEqual(sim.dug.filter(dig => !digOk(dig)), [], 'no unauthorised dig')
  assert.deepEqual(sim.placed.filter(place => !placeOk(place)), [], 'no unauthorised placement')
  assert.deepEqual(sim.refused, [], 'nothing refused (reach, line of sight, a face turned away, an occupied cell)')
  if (plain) for (const walk of walks) assert.deepEqual([walk.escalate, !!walk.startAtDig], [false, false], JSON.stringify(walk))
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  const biggest = Math.max(0, ...physics.map(step => step.distance))
  assert.ok(physics.every(step => step.distance < (step.airborne ? 0.52 : 0.35)), JSON.stringify(physics.filter(step => step.distance >= (step.airborne ? 0.52 : 0.35))))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  assert.ok(snaps.length <= walks.length, JSON.stringify({ snaps, walks: walks.length }))
  return { ticks: steps.length, walked: +walkedOf(steps).toFixed(1), maxPhysicsStep: +biggest.toFixed(3), snaps: snaps.length, walks: walks.length, digs: sim.dug.length, places: sim.placed.length }
}
function put(sim, bot, cell, name, props) {
  const old = bot.blockAt(new Vec3(...cell))
  if (name === 'air') sim.clear(...cell); else sim.set(...cell, name, props)
  bot.emit('blockUpdate', old, bot.blockAt(new Vec3(...cell)))
}
function tmpDir(context, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const registry = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  context.after(() => {
    if (registry === undefined) delete process.env.BOT_REGISTRY
    else process.env.BOT_REGISTRY = registry
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

// ---------------------------------------------------------------- reach and sight ----------------------------------------------------------------

function sightRules(sim, bot) {
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const distance = (block) => eye().distanceTo(block.position.offset(0.5, 0.5, 0.5))
  // the crosshair on any part of the block: a ray from the eye that first hits this block, aimed at the middle of its shape or at a point
  // 0.4 in from the middle of each face of its shape (a chest is 14/16 high, a double chest's half reaches the other half)
  const seen = (block) => {
    const b = bot.blockAt(block.position), sh = (b && b.shapes && b.shapes[0]) || [0, 0, 0, 1, 1, 1]
    const mid = [(sh[0] + sh[3]) / 2, (sh[1] + sh[4]) / 2, (sh[2] + sh[5]) / 2], half = [(sh[3] - sh[0]) / 2, (sh[4] - sh[1]) / 2, (sh[5] - sh[2]) / 2]
    const points = [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].map(([x, y, z]) => block.position.offset(mid[0] + x * half[0] * 0.8, mid[1] + y * half[1] * 0.8, mid[2] + z * half[2] * 0.8))
    const from = eye()
    return points.some(p => { const offset = p.minus(from), length = offset.norm(); const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.01); return !!hit && key(hit.position) === key(block.position) })
  }
  const usable = (block) => distance(block) <= REACH && seen(block)
  const nextTick = () => new Promise(resolve => bot.once('physicsTick', resolve))
  return { eye, distance, seen, usable, nextTick }
}
const bagItem = (bot, name) => bot.inventory.items().find(item => item.name === name)
const fullCube = (b) => !!b && b.shapes && b.shapes.length === 1 && b.shapes[0].join() === '0,0,0,1,1,1'

// ---------------------------------------------------------------- chests: single and DOUBLE (one 54-slot window), reach, sight, the lid ----------------------------------------------------------------

function installChests(sim, bot, rules, opens, refusals, { singles = [], doubles = [] } = {}) {
  const groups = new Map()          // cell key -> { slots, cells }
  const stackSize = (name) => mcData.itemsByName[name].stackSize
  const fill = (slots, stacks) => stacks.forEach((stack, index) => { slots[index] = { ...stack } })
  for (const [position, stacks] of singles) { const g = { slots: Array(CHEST_SLOTS).fill(null), cells: [position] }; fill(g.slots, stacks); groups.set(cellKey(position), g) }
  for (const [a, b, stacks] of doubles) { const g = { slots: Array(DOUBLE_SLOTS).fill(null), cells: [a, b] }; fill(g.slots, stacks); groups.set(cellKey(a), g); groups.set(cellKey(b), g) }
  const lidBlocked = [], previous = bot.openContainer
  bot.openContainer = async (block) => {
    const at = key(block.position), g = groups.get(at)
    if (!g) return previous ? previous(block) : Promise.reject(new Error('no container at ' + at))
    const distance = rules.distance(block)
    if (!rules.usable(block)) {
      refusals.push({ chest: at, distance: +distance.toFixed(2), seen: rules.seen(block), tick: sim.ticks, at: bot.entity.position.toArray().map(v => +v.toFixed(2)) })
      return new Promise(() => {})
    }
    // vanilla: a chest (either half of a double chest) under a full block does not open
    if (g.cells.some(c => fullCube(bot.blockAt(new Vec3(c[0], c[1] + 1, c[2]))))) { lidBlocked.push({ chest: at, tick: sim.ticks }); return new Promise(() => {}) }
    await rules.nextTick()
    opens.push({ chest: at, distance: +distance.toFixed(2), tick: sim.ticks, size: g.slots.length })
    const stillInReach = () => rules.distance(block) <= REACH
    const slots = g.slots
    return {
      inventoryStart: slots.length,
      containerItems: () => slots.filter(Boolean).map(stack => ({ ...stack, type: mcData.itemsByName[stack.name].id })),
      async withdraw(type, metadata, count) {
        await rules.nextTick()
        if (!stillInReach()) throw new Error('window closed: out of reach')
        const name = mcData.items[type].name
        let left = count
        for (let index = 0; index < slots.length && left > 0; index++) {
          const stack = slots[index]
          if (!stack || stack.name !== name) continue
          const moved = Math.min(left, stack.count)
          stack.count -= moved; left -= moved
          if (!stack.count) slots[index] = null
        }
        if (left === count) throw new Error('nothing to withdraw')
        sim.give(name, count - left)
      },
      async deposit(type, metadata, count) {
        await rules.nextTick()
        if (!stillInReach()) throw new Error('window closed: out of reach')
        const name = mcData.items[type].name, carried = bagItem(bot, name), max = stackSize(name)
        let left = Math.min(count, carried ? carried.count : 0)
        const wanted = left
        for (const stack of slots) {
          if (!stack || stack.name !== name || left <= 0) continue
          const moved = Math.min(left, max - stack.count)
          stack.count += moved; left -= moved
        }
        while (left > 0) {
          const index = slots.findIndex(stack => !stack)
          if (index < 0) break
          slots[index] = { name, count: Math.min(left, max) }
          left -= slots[index].count
        }
        if (left === wanted) throw new Error('nothing deposited')
        carried.count -= wanted - left
      },
      close() {}
    }
  }
  const slotsOf = (position) => (groups.get(cellKey(position)) || { slots: [] }).slots
  const held = (position, name) => slotsOf(position).filter(stack => stack && stack.name === name).reduce((sum, stack) => sum + stack.count, 0)
  const contentsOf = (position) => { const out = {}; for (const stack of slotsOf(position)) if (stack) out[stack.name] = (out[stack.name] || 0) + stack.count; return out }
  // a hopper's delivery (or a hand) into the chest: merges into stacks of the kind first, then the first empty slot
  const add = (position, name, count) => {
    const slots = slotsOf(position)
    let left = count
    for (const stack of slots) if (stack && stack.name === name && left > 0) { const m = Math.min(left, stackSize(name) - stack.count); stack.count += m; left -= m }
    while (left > 0) { const i = slots.findIndex(s => !s); assert.ok(i >= 0, 'chest full'); slots[i] = { name, count: Math.min(left, stackSize(name)) }; left -= slots[i].count }
  }
  const take = (position, name, count) => {
    const slots = slotsOf(position)
    let left = count
    for (let i = 0; i < slots.length && left > 0; i++) { const s = slots[i]; if (!s || s.name !== name) continue; const m = Math.min(left, s.count); s.count -= m; left -= m; if (!s.count) slots[i] = null }
    return count - left
  }
  return { held, contentsOf, add, take, lidBlocked }
}

// ---------------------------------------------------------------- placing: the clicked face in reach, turned to the eye and in view ----------------------------------------------------------------

function installPlacing(sim, bot, rules) {
  const refuse = (why, extra = {}) => { sim.refused.push({ tick: sim.ticks, why, ...extra }); throw new Error('refused: ' + why) }
  const isAir = (b) => !b || b.name === 'air' || b.name === 'cave_air'
  const aabbOverlapsCell = (c) => {
    const p = bot.entity.position
    return p.x - 0.3 < c.x + 1 && p.x + 0.3 > c.x && p.y < c.y + 1 && p.y + 1.8 > c.y && p.z - 0.3 < c.z + 1 && p.z + 0.3 > c.z
  }
  const facePoints = (ref, face) => {
    const c = ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5).minus(face.scaled(0.01))
    const axes = face.y !== 0 ? [[1, 0, 0], [0, 0, 1]] : face.x !== 0 ? [[0, 1, 0], [0, 0, 1]] : [[1, 0, 0], [0, 1, 0]]
    const out = [c]
    for (const s of [0.4, -0.4]) for (const a of axes) out.push(c.offset(a[0] * s, a[1] * s, a[2] * s))
    return out
  }
  const reaches = (to, cell) => {
    const from = rules.eye(), d = to.minus(from), len = d.norm()
    const hit = bot.world.raycast(from, d.scaled(1 / len), len + 0.01)
    return !hit || key(hit.position) === key(cell)
  }
  bot.placeBlock = async (ref, face) => {
    const held = bot.heldItem
    if (!held || held.count <= 0) refuse('nothing-in-hand')
    const target = ref.position.plus(face)
    if (!isAir(bot.blockAt(target))) refuse('cell-not-empty', { at: target.toArray() })
    const faceC = ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5)
    const eye = rules.eye()
    if (eye.distanceTo(faceC) > REACH) refuse('out-of-reach', { d: +eye.distanceTo(faceC).toFixed(2), at: target.toArray() })
    // a face can be clicked only from its outer side (the crosshair hits the face it enters): never a top face from below
    if (eye.minus(faceC).dot(face) <= 0) refuse('face-turned-away', { ref: ref.position.toArray(), at: target.toArray(), face: face.toArray(), eye: eye.toArray().map(v => +v.toFixed(2)) })
    if (!facePoints(ref, face).some(p => reaches(p, ref.position))) refuse('no-line-of-sight', { ref: ref.position.toArray(), at: target.toArray() })
    const name = held.name
    if (!mcData.blocksByName[name]) refuse('not-a-block:' + name)
    const probe = Block.fromProperties(name, {}, 0)
    if (probe.boundingBox !== 'empty' && aabbOverlapsCell(target)) refuse('player-in-the-way', { at: target.toArray() })
    sim.set(target.x, target.y, target.z, name)
    held.count--
    sim.placed.push({ tick: sim.ticks, name, at: [target.x, target.y, target.z], on: ref.name, eye: eye.toArray().map(v => +v.toFixed(2)), d: +eye.distanceTo(faceC).toFixed(2) })
    bot.emit('blockUpdate', null, bot.blockAt(target))
  }
}

// ---------------------------------------------------------------- block light: a flood fill from the torches, 3 ticks late ----------------------------------------------------------------

const LIGHT_LAG = 3
function installLight(sim) {
  const bot = sim.bot
  const SOURCES = { torch: 14, wall_torch: 14, glowstone: 15, lantern: 15 }
  const raw = bot.blockAt
  const sources = new Map()
  let map = new Map(), dirtyAt = -LIGHT_LAG, pending = true
  const mark = () => { if (!pending) { pending = true; dirtyAt = sim.ticks } }
  const set = sim.set, clear = sim.clear
  sim.set = (x, y, z, name, props) => { const old = set(x, y, z, name, props); const k = `${x},${y},${z}`; if (SOURCES[name]) sources.set(k, SOURCES[name]); else sources.delete(k); mark(); return old }
  sim.clear = (x, y, z) => { clear(x, y, z); sources.delete(`${x},${y},${z}`); mark() }
  // light goes through every cell without a full cube (glass too: it is transparent)
  const passes = (x, y, z) => { const b = raw(new Vec3(x, y, z)); return !!b && (b.name === 'glass' || !fullCube(b)) }
  function recompute() {
    const out = new Map()
    for (const [k, level] of sources) {
      const [sx, sy, sz] = k.split(',').map(Number)
      const queue = [[sx, sy, sz, level]]
      if ((out.get(k) || 0) < level) out.set(k, level)
      while (queue.length) {
        const [x, y, z, l] = queue.shift()
        if (l <= 1) continue
        for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
          const nx = x + dx, ny = y + dy, nz = z + dz, nk = `${nx},${ny},${nz}`
          if ((out.get(nk) || 0) >= l - 1 || !passes(nx, ny, nz)) continue
          out.set(nk, l - 1)
          queue.push([nx, ny, nz, l - 1])
        }
      }
    }
    map = out
  }
  const current = () => { if (pending && sim.ticks - dirtyAt >= LIGHT_LAG) { pending = false; recompute() } return map }
  bot.blockAt = (pos) => {
    const b = raw(pos)
    if (b) { b.light = current().get(key(b.position)) || 0; b.skyLight = 0 }
    return b
  }
  return { lightAt: (x, y, z) => current().get(`${x},${y},${z}`) || 0 }
}

// ---------------------------------------------------------------- the module host: chat, scheduler, routines, task context ----------------------------------------------------------------

function makeCtx(sim, bot, { hook = () => {}, resumed = false } = {}) {
  const waiters = []
  const abortError = () => Object.assign(new Error('aborted: cancelled'), { name: 'AbortError', reason: 'cancelled' })
  const ctx = {
    aborted: false, state: {}, resumed,
    abort() {
      if (ctx.aborted) return
      ctx.aborted = true
      for (const waiter of waiters.splice(0)) waiter(abortError())
      try { hook('cancelled') } catch {}
    },
    checkpoint() { if (ctx.aborted) throw abortError() },
    progress() {},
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

async function world(context, { pos, bounds, inv, build, prefix, light = false }) {
  const dir = tmpDir(context, prefix)
  let lights = null
  const lab = await rig({ make: makeLab, pos, bounds, inv }, sim => { if (light) lights = installLight(sim); build(sim) }, { config: { escalate: true } })
  context.after(() => lab.close())
  const { sim, bot, nav } = lab
  assert.equal(nav.cfg.escalate, true, 'the production default: a go-to the plain planner cannot solve escalates unless told not to')
  virtualTime(context, sim, bot)
  bot.clickWindow = async () => {}
  bot.closeWindow = () => {}
  bot.inventory.emptySlotCount = () => 20
  bot.unequip = async () => { bot.heldItem = null; bot.emit('heldItemChanged', null) }
  const rules = sightRules(sim, bot)
  installPlacing(sim, bot, rules)
  const opens = [], refusals = []
  const walks = [], logs = [], said = [], submitted = [], cmds = [], cancels = [], routines = [], dispatched = []
  const navGoto = nav.goto.bind(nav)
  nav.goto = async (goal, opts = {}) => {
    const startTick = sim.ticks, res = await navGoto(goal, opts)
    walks.push({ label: opts.label, ok: res.ok, err: res.err, escalate: opts.escalate, startAtDig: opts.startAtDig, ticks: sim.ticks - startTick, at: sim.cell().toArray() })
    return res
  }
  const tryGoto = (goal, label, ms, o = {}) => nav.goto(goal, { ...o, label, ms })
  const navHandle = { nav, reach: nav.reach, goto: (goal, o) => nav.goto(goal, o), gotoNear: (o) => nav.gotoNear(o), tryGoto }
  const clock = { skew: 0 }
  const api = {
    bot, ownerName: 'OGWO', PRIORITY: { FURNACE: 30, FURNACE_IDLE: 9, EXCAVATE: 20, CHAT: 50, FARM: 10 }, goals: require('mineflayer-pathfinder').goals, nav: navHandle, safehand: makeSafehand({ bot }),
    tryGoto, gotoNear: (o) => nav.gotoNear(o), stopNav: () => { try { nav.stop('stopped') } catch {} },
    canSee: (target) => losLib.canSee(bot, target),
    ensureLineOfSight: (o) => losLib.ensureLineOfSight({ bot, goals: require('mineflayer-pathfinder').goals, tryGoto: (g, l, ms) => tryGoto(g, l, ms, { escalate: false }), ...o }),
    scheduler: {
      submit: (task) => { submitted.push(task); return task }, cancel: (name, why) => cancels.push([name, why]), routine: (r) => routines.push(r), resumeParked: () => {},
      setEnabled: () => {}, isEnabled: () => true, status: () => ({ running: null, queue: [] })
    },
    say: (text) => said.push(text), log: (tag, msg) => logs.push(`${sim.ticks} ${tag} ${msg}`), statePath: (name) => path.join(dir, name), now: () => Date.now() + clock.skew, dir,
    commands: { add: (command) => cmds.push(command), dispatch: (user, text) => { dispatched.push(text); return false } }
  }
  const skills = makeSkills({ bot, api, log: (tag, msg) => logs.push(`${sim.ticks} ${tag} ${msg}`) })
  quietSkills(bot)
  bot._ap = { S: skills }
  // the bot never moves with a lava bucket in its hand (rule 2), checked every tick
  const lavaMoves = []
  let lastPos = bot.entity.position.clone()
  bot.on('physicsTick', () => {
    const here = bot.entity.position
    if (bot.heldItem && bot.heldItem.name === 'lava_bucket' && here.distanceTo(lastPos) > 1e-6) lavaMoves.push(sim.ticks)
    // mineflayer emits 'move' when the position changes (brain/lighting samples its routes from it)
    if (here.distanceTo(lastPos) > 1e-6) bot.emit('move', lastPos)
    lastPos = here.clone()
  })
  const chat = (text, user = 'OGWO') => {
    const command = cmds.find(entry => typeof entry.match === 'function' ? entry.match(user, text.toLowerCase()) : entry.match.test(text.toLowerCase()))
    assert.ok(command, `no module answers "${text}"`)
    command.run(user, text, text.toLowerCase())
    return said.at(-1)
  }
  async function runTask(task, maxTicks = 30000, { during = null, resumed = false } = {}) {
    const ctx = makeCtx(sim, bot, { hook: task.abort, resumed })
    const mark = said.length, startTick = sim.ticks
    let done = false, error, value
    Promise.resolve().then(() => task.run(ctx)).then(v => { value = v }, err => { error = err }).finally(() => { done = true })
    const watcher = during ? () => during(ctx) : null
    if (watcher) bot.on('physicsTick', watcher)
    await sim.run(() => done, maxTicks)
    if (watcher) bot.off('physicsTick', watcher)
    assert.ok(done, 'the task did not finish within ' + maxTicks + ' ticks: ' + JSON.stringify({ logs: logs.slice(-25), refusals, walks: walks.slice(-6), at: sim.cell().toArray(), refused: sim.refused.slice(-5) }, null, 1))
    return { lines: said.slice(mark), ticks: sim.ticks - startTick, error, value, ctx }
  }
  const runQueued = (maxTicks, o) => { const task = submitted.shift(); assert.ok(task, 'a task was queued'); return runTask(task, maxTicks, o) }
  const steps = stepLog(sim, bot)
  const opensInReach = () => {
    for (const open of opens) assert.ok(open.distance <= REACH, JSON.stringify(open))
    assert.deepEqual(refusals, [], 'nothing was opened out of reach or through a wall')
  }
  return { ...lab, dir, api, skills, walks, logs, said, submitted, cmds, cancels, routines, dispatched, chat, runTask, runQueued, steps, rules, opens, refusals, opensInReach, clock, lights, lavaMoves }
}

// ================================================================ brain/mobdrops (CIV-21) ================================================================
// A rock mass (stone y 58..67, feet y 64). Carved out of it, from west to east:
//   the drop room     x 2..8, z 1..8, y 64..65. The farm's collector is a DOUBLE CHEST against the north wall, facing south: its right half
//                     at 4 64 1, its left half at 5 64 1 (one 54-slot inventory). The farm's hopper sits on the right half (4 65 1) and its
//                     drop chute goes up from there (4 66..69 1, the farm's own space: open). A stone pillar at 6 64..65 4.
//   a corridor        1 wide, 2 tall: x 9..11, z 5
//   the sorting room  x 12..17, z 2..8, y 64..65; the sorting chests face west against its east wall: bone 17 64 3, gunpowder 17 64 5,
//                     other 17 64 7, each with stock of its own (old: never moved, never credited)
// The bot starts in the drop room and carries its OWN bones (6), arrows, bread and tools: they are never stored or credited.
const MD = {
  start: [3.5, 64, 6.5], RIGHT: [4, 64, 1], LEFT: [5, 64, 1], HOPPER: [4, 65, 1],
  BONE: [17, 64, 3], GUNPOWDER: [17, 64, 5], OTHER: [17, 64, 7], PILLAR: [[6, 64, 4], [6, 65, 4]]
}
const MD_OWN = { bone: 6, arrow: 16, bread: 5, iron_pickaxe: 1, stone_sword: 1 }
const MD_OLD = [{ name: 'bone', count: 10 }, { name: 'gunpowder', count: 3 }, { name: 'iron_sword', count: 1 }, { name: 'rotten_flesh', count: 5 }]
const MD_STOCK = { BONE: [{ name: 'bone', count: 20 }], GUNPOWDER: [{ name: 'gunpowder', count: 2 }], OTHER: [{ name: 'string', count: 5 }] }
const MD_CORRIDOR = [9, 10, 11].flatMap(x => [[x, 64, 5], [x, 65, 5]])

function buildDropWorld(sim, { extra = () => {} } = {}) {
  sim.fill(-2, 58, -3, 21, 67, 12, 'stone')
  const carve = (x0, x1, y0, y1, z0, z1) => { for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) sim.clear(x, y, z) }
  carve(2, 8, 64, 65, 1, 8)                         // the drop room
  carve(4, 4, 66, 67, 1, 1)                         // the farm's drop chute over the hopper
  for (const c of MD_CORRIDOR) sim.clear(...c)      // the corridor
  carve(12, 17, 64, 65, 2, 8)                       // the sorting room
  for (const c of MD.PILLAR) sim.set(...c, 'stone')
  sim.set(...MD.RIGHT, 'chest', { facing: 'south', type: 'right', waterlogged: false })
  sim.set(...MD.LEFT, 'chest', { facing: 'south', type: 'left', waterlogged: false })
  sim.set(...MD.HOPPER, 'hopper', { enabled: true, facing: 'down' })
  for (const p of [MD.BONE, MD.GUNPOWDER, MD.OTHER]) sim.set(...p, 'chest', { facing: 'west', type: 'single', waterlogged: false })
  extra(sim)
}

async function dropWorld(context, { extra, lib, old = MD_OLD, stock = MD_STOCK, inv = {} } = {}) {
  const w = await world(context, { prefix: 'mobdrops-physics-', pos: MD.start, bounds: { x0: -4, x1: 24, y0: 56, y1: 72, z0: -5, z1: 14 }, inv: { ...MD_OWN, ...inv }, build: sim => buildDropWorld(sim, { extra }) })
  const chests = installChests(w.sim, w.bot, w.rules, w.opens, w.refusals, {
    doubles: [[MD.RIGHT, MD.LEFT, old]],
    singles: [[MD.BONE, stock.BONE], [MD.GUNPOWDER, stock.GUNPOWDER], [MD.OTHER, stock.OTHER]]
  })
  const mod = (lib || require('../brain/mobdrops'))(w.api)
  const routine = w.routines.find(r => r.name === 'mobdrops')
  assert.ok(routine, 'the mobdrops idle routine is registered')
  const declare = ({ collector = `${MD.RIGHT.join(' ')} ${MD.LEFT.join(' ')}` } = {}) => {
    w.chat(`mob drops collector ${collector}`)
    w.chat(`mob drops store bone ${MD.BONE.join(' ')}`)
    w.chat(`mob drops store gunpowder ${MD.GUNPOWDER.join(' ')}`)
    w.chat(`mob drops store other ${MD.OTHER.join(' ')}`)
  }
  // the idle routine, as brain/scheduler.js runs it: due() after INTERVAL_MS, then make() -> a task
  const idleRun = async (maxTicks = 30000, o = {}) => {
    w.clock.skew += require('../brain/mobdrops').INTERVAL_MS
    assert.equal(routine.due(), true, 'the open job is due again after its interval: ' + JSON.stringify(mod.state().run.lastStop) + ' active=' + mod.state().active)
    return w.runTask(routine.make(), maxTicks, o)
  }
  const sorting = [MD.BONE, MD.GUNPOWDER, MD.OTHER]
  // every unit of a kind in the world: the bot's bag, the collector (both halves are one inventory), the sorting chests
  const total = (name) => w.sim.count(name) + chests.held(MD.RIGHT, name) + sorting.reduce((a, p) => a + chests.held(p, name), 0)
  const ownKept = (except = []) => { for (const [item, count] of Object.entries(MD_OWN)) if (!except.includes(item)) assert.equal(w.sim.count(item), count, `the bot's own ${item}`) }
  const roomKept = () => {
    assert.ok(MD.PILLAR.every(c => w.sim.blockName(...c) === 'stone'), 'the pillar stands')
    assert.equal(w.sim.blockName(...MD.HOPPER), 'hopper', 'the farm\'s hopper stands')
    assert.deepEqual([w.sim.blockName(...MD.RIGHT), w.sim.blockName(...MD.LEFT)], ['chest', 'chest'], 'the collector stands')
  }
  const rep = () => mod.status()
  return { ...w, chests, mod, routine, declare, idleRun, total, ownKept, roomKept }
}

test('mobdrops 1: commissioning reads the hopper-fed DOUBLE chest (one 54-slot window) through the doorway and pillar, then two farm waves (one with 4 bones Walter put in by hand, dirt; one delivered by the hopper while the bot reads) are sorted into three chests through the 1-wide corridor; credit equals the farm, old and supplied never credited, own bones kept, foreign items stay, bone and gunpowder renewable', async context => {
  const s = await dropWorld(context)
  const { sim, chests, walks, steps, mod, chat } = s
  const bones0 = s.total('bone'), gunpowder0 = s.total('gunpowder')
  s.declare()
  chat('mob drops start')
  const first = await s.runQueued(30000)
  context.diagnostic(`mobdrops 1 first ${JSON.stringify({ lines: first.lines, opens: s.opens, run: mod.state().run.lastStop, logs: s.logs.filter(l => /mobdrops/.test(l)) })}`)
  assert.equal(first.error, undefined, String(first.error && first.error.stack))
  assert.match(first.lines.at(-1), /^Mob drops collected: stored .*; new none\.$/, first.lines.join(' | '))
  const collectorOpens = s.opens.filter(o => o.chest === MD.RIGHT.join(',') || o.chest === MD.LEFT.join(','))
  assert.ok(collectorOpens.length >= 2 && collectorOpens.every(o => o.size === DOUBLE_SLOTS), 'the collector reads as one double chest: ' + JSON.stringify(collectorOpens))
  assert.deepEqual(chests.contentsOf(MD.RIGHT), { iron_sword: 1 }, 'every routed drop taken; the iron sword (not a drop) stays')
  assert.deepEqual(chests.contentsOf(MD.BONE), { bone: 30 })
  assert.deepEqual(chests.contentsOf(MD.GUNPOWDER), { gunpowder: 5 })
  assert.deepEqual(chests.contentsOf(MD.OTHER), { string: 5, rotten_flesh: 5 })
  s.ownKept()

  // wave 1: Walter puts 4 bones and 3 dirt in by hand (the bones declared), the farm drops 7 bones, 2 gunpowder, 3 arrows and 2 rotten flesh
  assert.match(chat('mob drops supplied 4 bone'), /next 4 bone/)
  chests.add(MD.RIGHT, 'bone', 4); chests.add(MD.RIGHT, 'dirt', 3)
  chests.add(MD.RIGHT, 'bone', 7); chests.add(MD.RIGHT, 'gunpowder', 2); chests.add(MD.RIGHT, 'arrow', 3); chests.add(MD.RIGHT, 'rotten_flesh', 2)
  const second = await s.idleRun()
  context.diagnostic(`mobdrops 1 second ${JSON.stringify({ lines: second.lines, status: mod.status() })}`)
  assert.equal(second.error, undefined, String(second.error && second.error.stack))

  // wave 2: the farm drops 5 bones and 4 gunpowder; 2 more bones come through the hopper after the bot has read the collector once
  chests.add(MD.RIGHT, 'bone', 5); chests.add(MD.RIGHT, 'gunpowder', 4)
  const opens0 = s.opens.length
  let late = false
  const third = await s.idleRun(30000, { during: () => { if (!late && s.opens.slice(opens0).some(o => o.chest === MD.RIGHT.join(',') || o.chest === MD.LEFT.join(','))) { late = true; chests.add(MD.RIGHT, 'bone', 2) } } })
  context.diagnostic(`mobdrops 1 third ${JSON.stringify({ lines: third.lines, status: mod.status() })}`)
  assert.equal(third.error, undefined, String(third.error && third.error.stack))
  assert.ok(late, 'the hopper delivered during the run')
  assert.ok(third.lines.some(l => /^Renewable from the mob farm: (bone, gunpowder|gunpowder, bone) refilled/.test(l)), third.lines.join(' | '))
  const fourth = await s.idleRun()
  assert.equal(fourth.error, undefined, String(fourth.error && fourth.error.stack))
  context.diagnostic(`mobdrops 1 fourth ${JSON.stringify({ lines: fourth.lines, status: mod.status() })}`)

  const m = mod.status().measured
  assert.deepEqual(m.newDeliveries.credited, { bone: 14, gunpowder: 6, arrow: 3, rotten_flesh: 2 }, 'credit is exactly what the farm dropped')
  assert.deepEqual(m.oldStock.stored, { bone: 10, gunpowder: 3, rotten_flesh: 5 }, 'old stock sorted, not credited')
  assert.deepEqual(mod.status().fixture.suppliedStored, { bone: 4 }, 'Walter\'s 4 bones sorted, not credited')
  assert.deepEqual(m.newDeliveries.unlocked.sort(), ['bone', 'gunpowder'])
  assert.deepEqual(chests.contentsOf(MD.RIGHT), { iron_sword: 1, dirt: 3 }, 'the foreign items stay in the collector')
  assert.deepEqual(chests.contentsOf(MD.BONE), { bone: 20 + 10 + 4 + 14 })
  assert.deepEqual(chests.contentsOf(MD.GUNPOWDER), { gunpowder: 2 + 3 + 6 })
  assert.deepEqual(chests.contentsOf(MD.OTHER), { string: 5, rotten_flesh: 7, arrow: 3 })
  assert.equal(s.total('bone'), bones0 + 4 + 7 + 5 + 2, 'every bone accounted for')
  assert.equal(s.total('gunpowder'), gunpowder0 + 6)
  s.ownKept()
  s.roomKept()
  s.opensInReach()
  assert.deepEqual(chests.lidBlocked, [])
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`mobdrops 1 ${JSON.stringify({ firstTicks: first.ticks, secondTicks: second.ticks, thirdTicks: third.ticks, fourthTicks: fourth.ticks, opens: s.opens.length, ...fair })}`)
})

// ================================================================ brain/lighting ================================================================
// Inside Walter's base area (brain/lighting/config.json: x -1100..-1020, y 100..200, z 2250..2360), underground (no sky light): a rock mass
// (stone y 136..146) with a corridor carved east-west, x LX..LX+48, z LZ..LZ+2, feet y 140, 4 tall (y 140..143; the ceiling at y 144).
// Route cells (as the 'move' listener records them) are seeded along it with visit counts that order the spots; the bot's own walks add more.
const LX = -1070, LZ = 2300, LY = 140
const L_OWN = { torch: 12, iron_pickaxe: 1, bread: 4, lava_bucket: 1, cobblestone: 8 }
const lc = (dx, dy, dz) => [LX + dx, LY + dy, LZ + dz]

function buildLightWorld(sim, { extra = () => {} } = {}) {
  sim.fill(LX - 6, LY - 4, LZ - 8, LX + 54, LY + 6, LZ + 12, 'stone')
  const carve = (x0, x1, y0, y1, z0, z1) => { for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) sim.clear(x, y, z) }
  carve(LX, LX + 48, LY, LY + 3, LZ, LZ + 2)
  sim.carve = carve
  extra(sim)
}

async function lightWorld(context, { extra, lib, start = lc(1.5, 0, 1.5), inv = L_OWN } = {}) {
  const w = await world(context, { prefix: 'lighting-physics-', pos: start, light: true, bounds: { x0: LX - 8, x1: LX + 56, y0: LY - 6, y1: LY + 8, z0: LZ - 10, z1: LZ + 14 }, inv, build: sim => buildLightWorld(sim, { extra }) })
  const handle = (lib || require('../brain/lighting'))(w.api)
  context.after(() => { try { handle.stop() } catch {} })
  const route = (cells) => { for (const [cell, n] of cells) handle.routes.set(cellKey(cell), { n, last: 1 }) }
  const torches = () => w.sim.placed.filter(p => p.name === 'torch')
  const DENY = require('../brain/lighting/torches').DENY
  // every torch on a plain full floor with air above, placed in reach (the lab checked the face and the ray)
  const torchesPlain = () => {
    for (const t of torches()) {
      const floor = w.bot.blockAt(new Vec3(t.at[0], t.at[1] - 1, t.at[2]))
      assert.ok(fullCube(floor) && !DENY.test(floor.name), 'a torch on a plain floor: ' + JSON.stringify({ t, floor: floor.name }))
      assert.ok(t.d <= REACH, JSON.stringify(t))
    }
  }
  return { ...w, handle, route, torches, torchesPlain }
}

test('lighting 1: "light up" along a corridor: a plain dark floor gets its torch; a farmland cell ringed by water, a chest, stairs and a slab gets one on the nearest plain floor; a dark spot round a corner is torched from a real viewpoint; a dark alcove behind a glass wall is skipped and put on cooldown; nothing dug, only torches, every one in reach, in view, on a top face turned to the eye', async context => {
  const s = await lightWorld(context, {
    extra: sim => {
      // the farmland cell (LX+12) and its ring
      sim.set(...lc(12, -1, 1), 'farmland', { moisture: 0 })
      sim.set(...lc(11, -1, 0), 'water', { level: 0 })
      sim.set(...lc(11, 0, 1), 'chest', { facing: 'south', type: 'single', waterlogged: false })
      sim.set(...lc(11, -1, 2), 'oak_stairs', { facing: 'east', half: 'bottom', shape: 'straight', waterlogged: false })
      sim.set(...lc(12, -1, 0), 'farmland', { moisture: 0 })
      sim.set(...lc(12, -1, 2), 'stone_slab', { type: 'top', waterlogged: false })
      // the alcove behind glass (LX+24..26, z LZ-3..LZ-1), sealed: a glass wall on z LZ-1, stone everywhere else
      sim.carve(LX + 24, LX + 26, LY, LY + 2, LZ - 3, LZ - 2)
      for (let x = LX + 24; x <= LX + 26; x++) for (let y = LY; y <= LY + 2; y++) sim.set(x, y, LZ - 1, 'glass')
      // round the corner: a 1-wide passage south from LX+36 (z LZ+3..LZ+6), then east to LX+41 at z LZ+6
      sim.carve(LX + 36, LX + 36, LY, LY + 1, LZ + 3, LZ + 6)
      sim.carve(LX + 37, LX + 41, LY, LY + 1, LZ + 6, LZ + 6)
    }
  })
  const { sim, walks, steps, handle, chat } = s
  s.route([[lc(25, 0, -3), 10], [lc(2, 0, 1), 9], [lc(12, 0, 1), 8], [lc(41, 0, 6), 6]])
  assert.deepEqual(handle.darkSpots().map(d => d.cell.toArray()), [lc(25, 0, -3), lc(2, 0, 1), lc(12, 0, 1), lc(41, 0, 6)], 'all four seeded cells are dark (light 0)')
  chat('light up')
  const run = await s.runQueued(40000)
  context.diagnostic(`lighting 1 ${JSON.stringify({ lines: run.lines, torches: s.torches(), refused: sim.refused, dug: sim.dug, walks: walks.map(w => [w.label, w.ok, w.escalate, w.err]), logs: s.logs.filter(l => /lighting/.test(l)) })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  const at = s.torches().map(t => cellKey(t.at))
  assert.ok(at.includes(cellKey(lc(2, 0, 1))), 'the plain dark floor got its torch: ' + JSON.stringify(at))
  assert.ok(at.includes(cellKey(lc(13, 0, 0))), 'the farmland cell\'s torch is on the nearest plain floor (13, z 0): ' + JSON.stringify(at))
  assert.ok(at.includes(cellKey(lc(41, 0, 6))), 'the spot round the corner got its torch: ' + JSON.stringify(at))
  assert.ok(!s.torches().some(t => t.at[2] < LZ), 'nothing in the glass alcove')
  s.torchesPlain()
  assert.ok(sim.count('torch') === L_OWN.torch - s.torches().length, 'torches conserved')
  for (let x = LX + 24; x <= LX + 26; x++) for (let y = LY; y <= LY + 2; y++) assert.equal(sim.blockName(x, y, LZ - 1), 'glass', 'the glass wall stands')
  assert.deepEqual(s.lavaMoves, [], 'never moved with lava in hand')
  const fair = playedFairly(sim, walks, steps, { placeOk: p => p.name === 'torch' })
  // an hour later (the cooldown) the light map is what decides: the lit cells are no dark spots any more, the alcove still is
  s.clock.skew += require('../brain/lighting/config.json').retryBadMs + 1000
  await sim.run(null, LIGHT_LAG + 1)
  const dark = handle.darkSpots().map(d => key(d.cell))
  for (const c of [lc(2, 0, 1), lc(12, 0, 1), lc(41, 0, 6)]) assert.ok(!dark.includes(cellKey(c)), 'lit now: ' + cellKey(c) + ' light ' + s.lights.lightAt(...c))
  assert.ok(dark.includes(cellKey(lc(25, 0, -3))), 'the alcove behind the glass is still dark')
  context.diagnostic(`lighting 1 metrics ${JSON.stringify({ runTicks: run.ticks, torches: s.torches().length, ...fair })}`)
})

test('mobdrops 1b: Walter names only ONE half of the double collector ("mob drops collector 5 64 1") and the farm\'s hopper sits on the OTHER half: it is still the hopper-fed collector (one inventory); commissioned, collected and credited', async context => {
  const s = await dropWorld(context)
  const { sim, chests, walks, steps, mod, chat } = s
  s.declare({ collector: MD.LEFT.join(' ') })
  chat('mob drops start')
  const first = await s.runQueued(30000)
  context.diagnostic(`mobdrops 1b first ${JSON.stringify({ lines: first.lines, lastStop: mod.state().run.lastStop })}`)
  assert.equal(first.error, undefined, String(first.error && first.error.stack))
  assert.match(first.lines.at(-1), /^Mob drops collected: stored .*; new none\.$/, 'the hopper over the other half feeds the same inventory: ' + first.lines.join(' | '))
  chests.add(MD.RIGHT, 'bone', 6); chests.add(MD.RIGHT, 'gunpowder', 1)
  const second = await s.idleRun()
  assert.equal(second.error, undefined, String(second.error && second.error.stack))
  assert.deepEqual(mod.status().measured.newDeliveries.credited, { bone: 6, gunpowder: 1 })
  assert.deepEqual(chests.contentsOf(MD.RIGHT), { iron_sword: 1 })
  s.ownKept(); s.roomKept(); s.opensInReach()
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`mobdrops 1b ${JSON.stringify({ firstTicks: first.ticks, secondTicks: second.ticks, ...fair })}`)
})

// a player's cobblestone wall right across the drop room (x 2..8, z 3, y 64..65): the collector's row is sealed off
const MD_COLLECTOR_WALL = []
for (let x = 2; x <= 8; x++) for (const y of [64, 65]) MD_COLLECTOR_WALL.push([x, y, 3])
// a player's cobblestone box round the bone chest (its front and sides, and the cell above it)
const MD_BONE_BOX = [[17, 65, 3]]
for (const x of [15, 16]) for (const y of [64, 65]) for (const z of [2, 3, 4]) MD_BONE_BOX.push([x, y, z])
for (const y of [64, 65]) for (const z of [2, 4]) MD_BONE_BOX.push([17, y, z])
const wallUp = (s, cells) => { for (const c of cells) put(s.sim, s.bot, c, 'cobblestone') }
const wallDown = (s, cells) => { for (const c of cells) put(s.sim, s.bot, c, 'air') }

test('mobdrops 2: the collector walled off by a player after commissioning (production escalate: true): nothing dug or placed, the run stops "unreachable" naming the collection chest, the farm\'s drops stay in it, nothing credited', async context => {
  const s = await dropWorld(context)
  const { sim, chests, walks, steps, mod, chat } = s
  s.declare(); chat('mob drops start')
  const first = await s.runQueued(30000)
  assert.equal(first.error, undefined, String(first.error && first.error.stack))
  wallUp(s, MD_COLLECTOR_WALL)
  chests.add(MD.RIGHT, 'bone', 7)
  const run = await s.idleRun()
  context.diagnostic(`mobdrops 2 ${JSON.stringify({ lines: run.lines, walks: walks.slice(-4), dug: sim.dug })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.match(run.lines.at(-1), /^Mob drops unreachable: cannot reach the collection chest at 4,64,1\. Job closed\.$/, run.lines.join(' | '))
  assert.ok(MD_COLLECTOR_WALL.every(c => sim.blockName(...c) === 'cobblestone'), 'the wall stands')
  assert.deepEqual(chests.contentsOf(MD.RIGHT), { iron_sword: 1, bone: 7 }, 'the farm\'s drops stay where they are')
  assert.deepEqual(mod.status().measured.newDeliveries.credited, {})
  assert.equal(mod.state().open, false)
  s.ownKept(); s.roomKept(); s.opensInReach()
  const fair = playedFairly(sim, walks, steps, { placeOk: p => MD_COLLECTOR_WALL.some(c => cellKey(c) === cellKey(p.at)) })
  context.diagnostic(`mobdrops 2 metrics ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
})

test('mobdrops 2 (mutation check): brain/mobdrops over a brain/ironfarm makeIo without escalate: false on its walks digs through the player\'s wall to the collector', async context => {
  const lib = loadMutated('../brain/mobdrops', { '../brain/ironfarm': [['{ dig: false, escalate: false, ms: 60000 }', '{ dig: false, ms: 60000 }']] })
  const s = await dropWorld(context, { lib })
  s.declare(); s.chat('mob drops start')
  const first = await s.runQueued(30000)
  assert.equal(first.error, undefined)
  wallUp(s, MD_COLLECTOR_WALL)
  s.chests.add(MD.RIGHT, 'bone', 7)
  const run = await s.idleRun(40000)
  context.diagnostic(`mobdrops 2 mutant ${JSON.stringify({ lines: run.lines, dug: s.sim.dug.map(d => d.name + '@' + d.at.join(',')) })}`)
  assert.ok(s.sim.dug.some(d => MD_COLLECTOR_WALL.some(c => cellKey(c) === cellKey(d.at))), 'the escalating walk dug through the player\'s wall: ' + JSON.stringify(s.sim.dug))
})

test('mobdrops 3: the bone chest boxed in by a player after commissioning: the gunpowder still reaches its own chest, nothing is dug, the stop names the bone chest AND the farm\'s bones in the bag; unboxed, "mob drops start" stores exactly those bones and credits them once', async context => {
  const s = await dropWorld(context)
  const { sim, chests, walks, steps, mod, chat } = s
  s.declare(); chat('mob drops start')
  const first = await s.runQueued(30000)
  assert.equal(first.error, undefined, String(first.error && first.error.stack))
  wallUp(s, MD_BONE_BOX)
  chests.add(MD.RIGHT, 'bone', 7); chests.add(MD.RIGHT, 'gunpowder', 2)
  const blocked = await s.idleRun()
  context.diagnostic(`mobdrops 3 blocked ${JSON.stringify({ lines: blocked.lines, bag: mod.state().run.bag, inv: sim.inv(), gunpowder: chests.contentsOf(MD.GUNPOWDER) })}`)
  assert.equal(blocked.error, undefined, String(blocked.error && blocked.error.stack))
  assert.match(blocked.lines.at(-1), /^Mob drops unreachable: cannot reach the output chest at 17,64,3\. Job closed\. 7 bone from the farm are in my bag; "mob drops start" stores them\.$/, blocked.lines.join(' | '))
  assert.deepEqual(chests.contentsOf(MD.GUNPOWDER), { gunpowder: 2 + 3 + 2 }, 'the gunpowder chest was in reach: its kind is stored')
  assert.equal(sim.count('bone'), MD_OWN.bone + 7, 'the farm\'s bones are carried, nothing dropped')
  assert.deepEqual(chests.contentsOf(MD.BONE), { bone: 30 }, 'the boxed chest is untouched')
  assert.ok(!s.opens.slice(-20).some(o => o.chest === MD.BONE.join(',') && o.tick > first.ticks), 'never opened through the box')
  wallDown(s, MD_BONE_BOX)
  chat('mob drops start')
  const again = await s.runQueued(30000)
  context.diagnostic(`mobdrops 3 again ${JSON.stringify({ lines: again.lines, status: mod.status().measured.newDeliveries })}`)
  assert.equal(again.error, undefined, String(again.error && again.error.stack))
  assert.deepEqual(mod.status().measured.newDeliveries.credited, { bone: 7, gunpowder: 2 }, 'credited once, exactly')
  assert.deepEqual(chests.contentsOf(MD.BONE), { bone: 30 + 7 })
  s.ownKept(); s.roomKept(); s.opensInReach()
  const fair = playedFairly(sim, walks, steps, { placeOk: p => MD_BONE_BOX.some(c => cellKey(c) === cellKey(p.at)) })
  context.diagnostic(`mobdrops 3 metrics ${JSON.stringify({ blockedTicks: blocked.ticks, againTicks: again.ticks, ...fair })}`)
})

test('mobdrops 4: a sorting chest recessed beside a hopper and under a stone lintel (its front hidden, only its side in view) is read and filled from where a crosshair can reach it; a chest whose lid is under a full block cannot open (vanilla): the job stops on the open timeout (bounded, no hang) without digging', async context => {
  const s = await dropWorld(context, {
    extra: sim => {
      sim.set(16, 64, 5, 'hopper', { enabled: true, facing: 'east' })     // a hopper in front of the gunpowder chest
      sim.set(16, 65, 5, 'stone')                                          // and a stone lintel over that hopper
      sim.set(17, 65, 7, 'stone')                                          // the "other" chest's lid is under a full block
    }
  })
  const { sim, chests, walks, steps, mod, chat } = s
  s.declare(); chat('mob drops start')
  const first = await s.runQueued(40000)
  context.diagnostic(`mobdrops 4 ${JSON.stringify({ lines: first.lines, lid: chests.lidBlocked, opens: s.opens.filter(o => o.chest === MD.GUNPOWDER.join(',')), logs: s.logs.filter(l => /mobdrops|OPEN/.test(l)).slice(-6) })}`)
  assert.equal(first.error, undefined, String(first.error && first.error.stack))
  assert.match(first.lines.at(-1), /^Mob drops unreachable: output chest 17,64,7: open timeout\. Job closed\./, first.lines.join(' | '))
  assert.ok(chests.lidBlocked.every(l => l.chest === MD.OTHER.join(',')) && chests.lidBlocked.length >= 1)
  assert.ok(s.opens.some(o => o.chest === MD.GUNPOWDER.join(',')), 'the recessed gunpowder chest was read')
  assert.ok(first.ticks < 20 * 60, 'the hang is bounded by the open timeout: ' + first.ticks)
  s.ownKept(); s.opensInReach()
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`mobdrops 4 metrics ${JSON.stringify({ ticks: first.ticks, ...fair })}`)
})

test('mobdrops 5: the run is cancelled right after the bot took old and new bones out of the collector (new ones arrived while it commissioned the sorting chests): the next idle cycle comes back by itself, stores every one, credits only the new ones once, never touches the bot\'s own bones', async context => {
  const s = await dropWorld(context)
  const { sim, chests, walks, steps, mod, chat } = s
  const bones0 = s.total('bone')
  s.declare(); chat('mob drops start')
  let fresh = false, aborted = false
  const first = await s.runQueued(30000, {
    during: (ctx) => {
      // the hopper delivers 4 bones once the commissioning read is done and the bot walks to the sorting chests
      if (!fresh && s.opens.some(o => o.chest === MD.BONE.join(','))) { fresh = true; chests.add(MD.RIGHT, 'bone', 4) }
      if (fresh && !aborted && sim.count('bone') >= MD_OWN.bone + 14) { aborted = true; ctx.abort() }
    }
  })
  context.diagnostic(`mobdrops 5 aborted ${JSON.stringify({ error: first.error && first.error.name, bag: mod.state().run.bag, active: mod.state().active, inv: sim.inv() })}`)
  assert.ok(aborted, 'cancelled while carrying the bones')
  assert.equal(first.error && first.error.name, 'AbortError')
  assert.deepEqual(mod.state().run.bag.bone, { old: 10, fresh: 4 }, 'the bag holds old and new bones, booked apart')
  assert.equal(sim.count('bone'), MD_OWN.bone + 14)
  const resumed = await s.idleRun()
  context.diagnostic(`mobdrops 5 resumed ${JSON.stringify({ lines: resumed.lines, m: mod.status().measured })}`)
  assert.equal(resumed.error, undefined, String(resumed.error && resumed.error.stack))
  const again = await s.idleRun()
  assert.equal(again.error, undefined)
  const m = mod.status().measured
  assert.deepEqual(m.newDeliveries.credited, { bone: 4 }, 'only the new bones, once')
  assert.deepEqual(m.oldStock.stored, { bone: 10, gunpowder: 3, rotten_flesh: 5 })
  assert.deepEqual(chests.contentsOf(MD.BONE), { bone: 20 + 14 })
  assert.equal(s.total('bone'), bones0 + 4, 'no bone lost or made')
  s.ownKept(); s.roomKept(); s.opensInReach()
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`mobdrops 5 metrics ${JSON.stringify({ firstTicks: first.ticks, resumedTicks: resumed.ticks, ...fair })}`)
})

test('mobdrops 6: the bone chest has room for 7 bones only (26 slots of cobblestone, one stack of 57 bones) while the bot carries 10 old and 5 new: the old ones settle first, nothing is credited, 8 stay in the bag; when Walter makes room the rest go in and exactly the 5 new bones are credited', async context => {
  const full = [...Array(26)].map(() => ({ name: 'cobblestone', count: 64 })).concat([{ name: 'bone', count: 57 }])
  const s = await dropWorld(context, { stock: { ...MD_STOCK, BONE: full } })
  const { sim, chests, walks, steps, mod, chat } = s
  s.declare(); chat('mob drops start')
  let fresh = false
  const first = await s.runQueued(30000, { during: () => { if (!fresh && s.opens.some(o => o.chest === MD.BONE.join(','))) { fresh = true; chests.add(MD.RIGHT, 'bone', 5) } } })
  context.diagnostic(`mobdrops 6 first ${JSON.stringify({ lines: first.lines, bag: mod.state().run.bag, m: mod.status().measured })}`)
  assert.equal(first.error, undefined, String(first.error && first.error.stack))
  assert.match(first.lines.at(-1), /^Mob drops output-full: the bone chest took 7; 8 stay in my bag\.$/, first.lines.join(' | '))
  assert.deepEqual(mod.status().measured.oldStock.stored.bone, 7, 'the old bones settle first')
  assert.deepEqual(mod.status().measured.newDeliveries.credited, {}, 'no credit from a short store of old stock')
  assert.deepEqual(mod.state().run.bag.bone, { old: 3, fresh: 5 })
  chests.take(MD.BONE, 'cobblestone', 64)
  const second = await s.idleRun()
  context.diagnostic(`mobdrops 6 second ${JSON.stringify({ lines: second.lines, m: mod.status().measured })}`)
  assert.equal(second.error, undefined, String(second.error && second.error.stack))
  assert.deepEqual(mod.status().measured.newDeliveries.credited, { bone: 5 })
  assert.deepEqual(mod.status().measured.oldStock.stored.bone, 10)
  assert.equal(chests.held(MD.BONE, 'bone'), 57 + 15)
  s.ownKept(); s.opensInReach()
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`mobdrops 6 metrics ${JSON.stringify({ firstTicks: first.ticks, secondTicks: second.ticks, ...fair })}`)
})

// ---------------------------------------------------------------- lighting 2: a dark room walled off by a player ----------------------------------------------------------------
// the corridor is lit (Walter's torches every 10 blocks on its north row); a side room south of it (x LX+12..14, z LZ+4..6) is dark and
// its doorway (LX+13, z LZ+3) gets a player's cobblestone wall after the bot walked in there
const L_ROOM_WALL = [lc(13, 0, 3), lc(13, 1, 3)]
const litCorridor = sim => { for (let dx = 2; dx <= 46; dx += 10) sim.set(...lc(dx, 0, 0), 'torch') }
const darkRoom = sim => { litCorridor(sim); sim.carve(LX + 12, LX + 14, LY, LY + 2, LZ + 4, LZ + 6); sim.carve(LX + 13, LX + 13, LY, LY + 1, LZ + 3, LZ + 3); for (const c of L_ROOM_WALL) sim.set(...c, 'cobblestone') }

test('lighting 2: a dark spot on the bot\'s route walled off by a player (production escalate: true): nothing dug, no torch, the spot goes on cooldown and is still dark after it', async context => {
  const s = await lightWorld(context, { extra: darkRoom })
  const { sim, walks, steps, handle, chat } = s
  s.route([[lc(13, 0, 5), 5]])
  assert.deepEqual(handle.darkSpots().map(d => d.cell.toArray()), [lc(13, 0, 5)], 'only the walled room is dark')
  chat('light up')
  const run = await s.runQueued(30000)
  context.diagnostic(`lighting 2 ${JSON.stringify({ lines: run.lines, walks: walks.map(w => [w.label, w.ok, w.escalate, w.err]), dug: sim.dug, logs: s.logs.filter(l => /lighting/.test(l)) })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.deepEqual(s.torches(), [])
  assert.ok(L_ROOM_WALL.every(c => sim.blockName(...c) === 'cobblestone'), 'the wall stands')
  assert.deepEqual(handle.darkSpots(), [], 'on cooldown')
  s.clock.skew += require('../brain/lighting/config.json').retryBadMs + 1000
  assert.deepEqual(handle.darkSpots().map(d => d.cell.toArray()), [lc(13, 0, 5)], 'still dark after the cooldown')
  assert.equal(sim.count('torch'), L_OWN.torch)
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`lighting 2 metrics ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
})

// ---------------------------------------------------------------- lighting 3: a ledge above the eye; an abort mid-pass ----------------------------------------------------------------
// a platform 2 high on the corridor's south row (x LX+20..22, y LY..LY+1), its top at eye height + 0.38 from the corridor floor; one step
// up to it at LX+19 (with `step`). The route cell is on the platform at LX+21.
const ledge = (step) => sim => { for (let x = LX + 20; x <= LX + 22; x++) for (const y of [LY, LY + 1]) sim.set(x, y, LZ + 2, 'stone'); if (step) sim.set(...lc(19, 0, 2), 'stone') }

test('lighting 3: a dark spot on a ledge whose top is above the bot\'s eye from the corridor: the torch goes on the ledge\'s top face from a spot where that face is in view (up the step), never clicked from below', async context => {
  const s = await lightWorld(context, { extra: ledge(true) })
  const { sim, walks, steps, chat } = s
  s.route([[lc(21, 2, 2), 5]])
  assert.equal(s.lights.lightAt(...lc(21, 2, 2)), 0, 'the ledge is dark')
  chat('light up')
  const run = await s.runQueued(30000)
  context.diagnostic(`lighting 3 ${JSON.stringify({ lines: run.lines, torches: s.torches(), refused: sim.refused, walks: walks.map(w => [w.label, w.ok, w.escalate, w.err, w.at]), logs: s.logs.filter(l => /lighting/.test(l)) })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  const onLedge = s.torches().filter(t => cellKey(t.at) === cellKey(lc(21, 2, 2)))
  assert.equal(onLedge.length, 1, 'the torch is on the ledge: ' + JSON.stringify(s.torches()))
  assert.ok(onLedge[0].eye[1] > LY + 2, 'clicked from above the ledge\'s top face')
  s.torchesPlain()
  const fair = playedFairly(sim, walks, steps, { placeOk: p => p.name === 'torch' })
  context.diagnostic(`lighting 3 metrics ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
})

// the mutants: brain/lighting with one fix taken back each (the sibling torches.js is compiled fresh against a mutated copy where named)
const lightingWith = (indexChanges = [], torchChanges = []) => loadMutated('../brain/lighting', {
  ...(indexChanges.length ? { '../brain/lighting/index.js': indexChanges } : {}),
  ...(torchChanges.length ? { '../brain/lighting/torches.js': torchChanges } : {})
}, ['../brain/lighting/torches.js'])
const ESCALATES = [['const WALK = { escalate: false }', 'const WALK = {}']]
const NEAR_ONLY = [['    if (torches.topInView(floor)) return\n    const spots = topSpots(floor), G = api.goals || {}', '    await api.gotoNear({ pos: floor.position, ctx, label: \'a dark spot\', ms: 45000, ...WALK }); return\n    const spots = topSpots(floor), G = api.goals || {}']]
const NO_TOP_CHECK = [["    if (!topInView(floor)) return { ok: false, why: 'top-not-in-view' }\n", '']]

test('lighting 2 (mutation check): brain/lighting with escalating walks (no escalate: false) digs into the player\'s walled-off room and torches it', async context => {
  const s = await lightWorld(context, { extra: darkRoom, lib: lightingWith(ESCALATES) })
  s.route([[lc(13, 0, 5), 5]])
  s.chat('light up')
  const run = await s.runQueued(30000)
  context.diagnostic(`lighting 2 mutant ${JSON.stringify({ lines: run.lines, dug: s.sim.dug.map(d => d.name + '@' + d.at.join(',')), torches: s.torches().map(t => t.at) })}`)
  assert.ok(s.sim.dug.length > 0, 'the escalating walk dug its way in: ' + JSON.stringify(s.walks))
})

test('lighting 1 (mutation check): brain/lighting walking with escalation digs through the glass wall into the sealed alcove', async context => {
  const s = await lightWorld(context, {
    lib: lightingWith(ESCALATES),
    extra: sim => { sim.carve(LX + 24, LX + 26, LY, LY + 2, LZ - 3, LZ - 2); for (let x = LX + 24; x <= LX + 26; x++) for (let y = LY; y <= LY + 2; y++) sim.set(x, y, LZ - 1, 'glass') }
  })
  s.route([[lc(25, 0, -3), 10]])
  s.chat('light up')
  const run = await s.runQueued(30000)
  context.diagnostic(`lighting 1 mutant ${JSON.stringify({ dug: s.sim.dug.map(d => d.name + '@' + d.at.join(',')), torches: s.torches().map(t => t.at) })}`)
  assert.ok(s.sim.dug.some(d => d.name === 'glass'), 'dug the glass: ' + JSON.stringify(s.sim.dug))
})

test('lighting 1 (mutation check): walking only as far as gotoNear (the block usable from any side) leaves the farmland spot\'s plain neighbour "out-of-reach" and unlit', async context => {
  const s = await lightWorld(context, {
    lib: lightingWith(NEAR_ONLY),
    extra: sim => {
      sim.set(...lc(12, -1, 1), 'farmland', { moisture: 0 })
      sim.set(...lc(11, -1, 0), 'water', { level: 0 })
      sim.set(...lc(11, 0, 1), 'chest', { facing: 'south', type: 'single', waterlogged: false })
      sim.set(...lc(11, -1, 2), 'oak_stairs', { facing: 'east', half: 'bottom', shape: 'straight', waterlogged: false })
      sim.set(...lc(12, -1, 0), 'farmland', { moisture: 0 })
      sim.set(...lc(12, -1, 2), 'stone_slab', { type: 'top', waterlogged: false })
    }
  })
  s.route([[lc(2, 0, 1), 9], [lc(12, 0, 1), 8]])
  s.chat('light up')
  const run = await s.runQueued(30000)
  context.diagnostic(`lighting 1 near-only mutant ${JSON.stringify({ torches: s.torches().map(t => t.at), logs: s.logs.filter(l => /lighting/.test(l)) })}`)
  assert.ok(!s.torches().some(t => cellKey(t.at) === cellKey(lc(13, 0, 0))), 'the farmland spot stays unlit: ' + JSON.stringify(s.torches().map(t => t.at)))
})

test('lighting 3 (mutation check): walking only as far as gotoNear, the bot stands below the ledge and the torch is not placed', async context => {
  const s = await lightWorld(context, { extra: ledge(true), lib: lightingWith(NEAR_ONLY) })
  s.route([[lc(21, 2, 2), 5]])
  s.chat('light up')
  const run = await s.runQueued(30000)
  context.diagnostic(`lighting 3 near-only mutant ${JSON.stringify({ torches: s.torches().map(t => t.at), refused: s.sim.refused, logs: s.logs.filter(l => /lighting/.test(l)) })}`)
  assert.ok(!s.torches().some(t => cellKey(t.at) === cellKey(lc(21, 2, 2))), 'no torch on the ledge: ' + JSON.stringify(s.torches()))
})

test('lighting 4: a dark spot on a ledge the bot can no longer climb (the step is gone): no spot sees the ledge\'s top, so nothing is clicked from below; the spot goes on cooldown; nothing dug', async context => {
  const s = await lightWorld(context, { extra: ledge(false) })
  const { sim, walks, steps, handle, chat } = s
  s.route([[lc(21, 2, 2), 5]])
  chat('light up')
  const run = await s.runQueued(30000)
  context.diagnostic(`lighting 4 ${JSON.stringify({ lines: run.lines, torches: s.torches(), refused: sim.refused, walks: walks.map(w => [w.label, w.ok, w.escalate, w.err, w.at]), logs: s.logs.filter(l => /lighting/.test(l)) })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.ok(!s.torches().some(t => t.at[1] > LY), 'nothing on the ledge: ' + JSON.stringify(s.torches()))
  s.torchesPlain()
  assert.ok(s.logs.some(l => /no torch at .*: top-not-in-view/.test(l)), 'the reason is logged: ' + JSON.stringify(s.logs.filter(l => /lighting/.test(l))))
  assert.deepEqual(handle.darkSpots().filter(d => key(d.cell) === cellKey(lc(21, 2, 2))), [], "on cooldown")
  const fair = playedFairly(sim, walks, steps, { placeOk: p => p.name === 'torch' && p.at[1] === LY })
  context.diagnostic(`lighting 4 metrics ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
})

test('lighting 4 (mutation check): torches.js without the top-face check clicks the ledge\'s top face from below (the lab refuses: face turned away)', async context => {
  const s = await lightWorld(context, { extra: ledge(false), lib: lightingWith([], NO_TOP_CHECK) })
  s.route([[lc(21, 2, 2), 5]])
  s.chat('light up')
  const run = await s.runQueued(30000)
  context.diagnostic(`lighting 4 mutant ${JSON.stringify({ refused: s.sim.refused, torches: s.torches().map(t => t.at) })}`)
  assert.ok(s.sim.refused.some(r => r.why === 'face-turned-away'), 'clicked a top face from below: ' + JSON.stringify(s.sim.refused))
})

test('lighting 5: "light up" holding a lava bucket, stopped right after its first torch: the stop is clean (no lava in hand on any walk, the route listener and state intact, torches counted exactly); the next "light up" finishes the rest, no spot torched twice', async context => {
  const s = await lightWorld(context)
  const { sim, walks, steps, handle, chat, bot } = s
  const spots = [[lc(4, 0, 1), 9], [lc(16, 0, 1), 8], [lc(28, 0, 1), 7], [lc(40, 0, 1), 6]]
  s.route(spots)
  await bot.equip(bagItem(bot, 'lava_bucket'), 'hand')
  chat('light up')
  let stopped = false
  const first = await s.runQueued(30000, { during: (ctx) => { if (!stopped && s.torches().length >= 1) { stopped = true; ctx.abort() } } })
  context.diagnostic(`lighting 5 stopped ${JSON.stringify({ error: first.error && first.error.name, lines: first.lines, torches: s.torches().map(t => t.at), status: handle.status() })}`)
  assert.ok(stopped)
  assert.equal(first.error && first.error.name, 'AbortError')
  assert.equal(handle.status().running, false, 'not stuck "running"')
  assert.equal(bot.listenerCount('move'), 1, 'the route listener is still there')
  assert.equal(s.torches().length, 1)
  assert.equal(sim.count('torch'), L_OWN.torch - 1, 'one torch used')
  assert.equal(handle.state.placed.length, 1, 'and logged')
  assert.match(first.lines.at(-1), /^Put up 1 torch in dark spots/)
  assert.ok(!bot.heldItem || bot.heldItem.name !== 'lava_bucket', 'no lava in hand')
  chat('light up')
  const second = await s.runQueued(40000)
  context.diagnostic(`lighting 5 second ${JSON.stringify({ lines: second.lines, torches: s.torches().map(t => t.at), logs: s.logs.filter(l => /lighting/.test(l)).slice(-8) })}`)
  assert.equal(second.error, undefined, String(second.error && second.error.stack))
  await sim.run(null, LIGHT_LAG + 1)
  const placeBelow = require('../brain/lighting/config.json').placeBelow
  for (const [cell] of spots) assert.ok(s.lights.lightAt(...cell) >= placeBelow, 'lit: ' + cellKey(cell) + ' light ' + s.lights.lightAt(...cell) + ' ' + JSON.stringify(s.torches().map(t => t.at)))
  assert.equal(new Set(s.torches().map(t => cellKey(t.at))).size, s.torches().length, 'no cell torched twice')
  assert.equal(sim.count('torch'), L_OWN.torch - s.torches().length, 'torches conserved')
  assert.equal(handle.state.placed.length, s.torches().length)
  assert.deepEqual(s.lavaMoves, [], 'never moved with the lava bucket in hand')
  s.torchesPlain()
  const fair = playedFairly(sim, walks, steps, { placeOk: p => p.name === 'torch' })
  context.diagnostic(`lighting 5 metrics ${JSON.stringify({ firstTicks: first.ticks, secondTicks: second.ticks, torches: s.torches().length, ...fair })}`)
})
