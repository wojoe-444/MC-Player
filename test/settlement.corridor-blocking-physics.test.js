'use strict'
// Two players' SOLID 0.6 x 1.8 bodies in a 1-wide corridor, on REAL mineflayer-pathfinder + prismarine-physics (tools/ladderlab/world over
// test/nav.helpers): offline, virtual time, no server. Closes the gap test/settlement.trading-and-contention-physics.test.js left open
// ("players do not collide or push each other: two bots pass through each other in the corridor").
//
// The body model: each bot's physics step sees every other player's box as a solid collision box (added to the block shapes the physics engine
// collides with, during that bot's simulatePlayer call only; the planner, line of sight and every other block read see the world unchanged).
// The bodies step one after the other each tick, so a bot can never move into the other's box; the lab measures the body-to-body distance
// every tick and counts every overlap (none is allowed).
//
// Layout (rock from y 60 to 68, feet at y 64):
//   west room   x 0..5,  z -3..3     chest WC at 1,64,-3
//   corridor    x 6..19, z 0         1 wide, 2 tall, walled with cobblestone (z -1 and z 1)
//   alcove      x 9,     z 1         one passing pocket off the corridor (2 tall), 3 blocks west of where the bots meet
//   east room   x 20..25, z -3..3    chest EC at 24,64,3
// The west bot walks to EC, the east bot to WC (each through the brain/nav navigator's gotoNear with escalate: false), and must open it from
// within 4.5 blocks with a clear ray from the eye.
//
//   1  head-on, OzoGo444 (west) and Smeo444 (east): Smeo444's name sorts last, it backs out of the corridor into the east room, Ozo passes.
//   2  the same scenario with the yield logic switched off on both bots (config.yield = false): a deadlock. Neither bot ever gets past the
//      other, three go-to attempts each; proves the solid bodies are real and the yield is what resolves them.
//   3  a person (OGWO) stands still in the corridor: the bot waits (bounded), gives up with 'blocked by player', digs and places nothing, and
//      does not escalate even with the production default (escalate: true). Mutation check: without the yield module the escalating go-to
//      treats it as 'stuck' and digs.
//   4  the names swapped (Smeo444 west, OzoGo444 east): the west bot yields now, into the alcove. 4b: the bot that should yield runs without
//      the yield logic (a player that never backs off): the other one holds, sees nothing back off (live re-check) and yields itself.
// NOT modelled (unproven on a live server): vanilla players are not solid to each other, they push (a small velocity impulse per tick, and
// only when the server's team collision rule allows it); the server's own position correction, knockback, lag between the two clients, and a
// human who walks into a bot that is waiting in a pocket.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { rig, Vec3 } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const { goals } = require('./nav.helpers')

const REACH = 4.5
const WC = [1, 64, -3], EC = [24, 64, 3]
const ALCOVE = [9, 64, 1]
const CORRIDOR = { x0: 6, x1: 19, z: 0 }
const WALLS = []
for (let x = CORRIDOR.x0; x <= CORRIDOR.x1; x++) for (const z of [-1, 1]) for (const y of [64, 65]) if (!(x === ALCOVE[0] && z === ALCOVE[2])) WALLS.push([x, y, z])
const BOUNDS = { x0: -2, x1: 27, y0: 58, y1: 70, z0: -5, z1: 5 }
const BODY = { w: 0.6, h: 1.8 }

function build(sim) {
  sim.fill(-2, 60, -5, 27, 68, 5, 'stone')
  const carve = (x0, x1, z0, z1, y1) => { for (let x = x0; x <= x1; x++) for (let y = 64; y <= y1; y++) for (let z = z0; z <= z1; z++) sim.clear(x, y, z) }
  carve(0, 5, -3, 3, 66)
  carve(20, 25, -3, 3, 66)
  for (const cell of WALLS) sim.set(...cell, 'cobblestone')
  carve(CORRIDOR.x0, CORRIDOR.x1, CORRIDOR.z, CORRIDOR.z, 65)
  carve(ALCOVE[0], ALCOVE[0], ALCOVE[2], ALCOVE[2], 65)
  sim.set(...WC, 'chest', { facing: 'south', type: 'single', waterlogged: false })
  sim.set(...EC, 'chest', { facing: 'north', type: 'single', waterlogged: false })
}

// ---------------------------------------------------------------- virtual time, step log, fairness (as test/settlement.trading-and-contention-physics.test.js) ----------------------------------------------------------------

function virtualTime(context, sim) {
  const began = Date.now()
  context.mock.method(Date, 'now', () => began + sim.now())
  const timers = new Set(), realClear = global.clearTimeout
  context.mock.method(global, 'setTimeout', (fn, ms = 0, ...args) => {
    const handle = { at: sim.now() + Math.max(0, ms), fn, args, unref: () => handle, ref: () => handle, hasRef: () => false }
    timers.add(handle)
    return handle
  })
  context.mock.method(global, 'clearTimeout', handle => { if (!timers.delete(handle)) realClear(handle) })
  sim.bot.on('physicsTick', () => {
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
function recordWalks(sim, nav, walks = [], who = null) {
  const goto = nav.goto.bind(nav)
  nav.goto = async (goal, opts = {}) => {
    const startTick = sim.ticks, res = await goto(goal, opts)
    walks.push({ who, label: opts.label, ok: res.ok, err: res.err, escalate: opts.escalate, startAtDig: opts.startAtDig, ticks: sim.ticks - startTick, at: nav.bot.entity.position.floored().toArray() })
    return res
  }
  return walks
}
// Nothing dug, placed or refused in the shared world; every walk plain (escalate: false); every physics tick under 0.35 blocks. The pathfinder
// recentres the body (under 0.35 per axis) when a walk ends: once per go-to, and once per walk into a yield pocket.
function playedFairly(lab, t) {
  const { sim, walks, steps, nav } = lab
  assert.deepEqual([sim.dug, sim.placed, sim.refused], [[], [], []], 'nothing dug, placed or refused')
  for (const walk of walks) assert.deepEqual([walk.escalate, !!walk.startAtDig], [false, false], JSON.stringify(walk))
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  const biggest = Math.max(0, ...physics.map(step => step.distance))
  assert.ok(biggest < 0.35, JSON.stringify(physics.filter(step => step.distance >= 0.35)))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  assert.ok(snaps.length <= walks.length + nav.yieldGate.stats.yielded, JSON.stringify({ snaps, walks: walks.length }))
  assert.ok(t.world.intact(), 'the corridor\'s cobblestone walls are all still there')
  return { physicsTicks: steps.length, walked: +steps.reduce((sum, step) => sum + step.distance, 0).toFixed(1), maxPhysicsStep: +biggest.toFixed(3), snaps: snaps.length, walks: walks.length, digs: sim.dug.length, places: sim.placed.length }
}

function tmpDir(context, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

// ---------------------------------------------------------------- two solid bodies in one world ----------------------------------------------------------------

// the guest lab reads and changes the owner's blocks: one world, two bodies, two pathfinders, two physics engines
function shareWorld(owner, guest) {
  guest.bot.blockAt = owner.bot.blockAt
  guest.set = owner.set; guest.clear = owner.clear; guest.fill = owner.fill
  guest.bot.findBlocks = owner.bot.findBlocks
  guest.dug = owner.dug; guest.placed = owner.placed; guest.refused = owner.refused
}

const boxOf = (p) => [p.x - BODY.w / 2, p.y, p.z - BODY.w / 2, p.x + BODY.w / 2, p.y + BODY.h, p.z + BODY.w / 2]
// While one bot's physics steps, every block cell that another player's box reaches also carries that box as a collision shape (block
// relative). prismarine-physics then collides with it exactly as with a wall: the body stops at the other body's face, slides along it, and
// cannot step onto it (1.8 is far above the 0.6 step height).
// Only the body's own physics step sees the other box: from the start of sim.tick until its 'physicsTick' event (a listener put first clears
// the flag). The pathfinder's look-ahead (lib/physics.js canStraightLine / canWalkJump, which also calls bot.physics.simulatePlayer from
// its physicsTick handler) sees blocks only, as on a real client, so it keeps pressing forward into a body exactly as it would on a server.
// The pathfinder also moves a body outside physics: when a walk ends it recentres it on the block (fullStop, up to 0.3 per axis). A recentre
// that would put the body inside another one is refused like any other move into a solid (the body stays where physics left it); every
// refusal is counted in `refusedSnaps`.
function solidBodies(labs, refusedSnaps = []) {
  const blockAt = labs[0].bot.blockAt
  const overlapping = (p, q) => Math.abs(p.x - q.x) < BODY.w - 1e-3 && Math.abs(p.z - q.z) < BODY.w - 1e-3 && Math.abs(p.y - q.y) < BODY.h
  for (const me of labs) {
    const others = labs.filter(lab => lab !== me)
    let stepping = false, afterPhysics = null
    const tick = me.sim.tick
    me.sim.tick = (...args) => {
      stepping = true
      try { return tick(...args) } finally {
        stepping = false
        const p = me.bot.entity.position
        if (afterPhysics && (p.x !== afterPhysics.x || p.z !== afterPhysics.z) && others.some(o => overlapping(p, o.bot.entity.position))) {
          refusedSnaps.push({ who: me.bot.username, tick: me.sim.ticks, from: afterPhysics.toArray().map(v => +v.toFixed(3)), to: p.toArray().map(v => +v.toFixed(3)) })
          p.x = afterPhysics.x; p.z = afterPhysics.z
        }
      }
    }
    me.bot.prependListener('physicsTick', () => { stepping = false; afterPhysics = me.bot.entity.position.clone() })
    me.bot.blockAt = (pos, ...rest) => {
      const block = blockAt(pos, ...rest)
      if (!stepping || !block) return block
      const x = block.position.x, y = block.position.y, z = block.position.z
      let extra = null
      for (const other of others) {
        const b = boxOf(other.bot.entity.position)
        if (x < b[3] && x + 1 > b[0] && y < b[4] && y + 1 > b[1] && z < b[5] && z + 1 > b[2]) (extra || (extra = [])).push([b[0] - x, b[1] - y, b[2] - z, b[3] - x, b[4] - y, b[5] - z])
      }
      if (extra) block.shapes = block.shapes.concat(extra)          // a fresh Block per read: the registry's shared shape arrays are untouched
      return block
    }
  }
}

// a strict chest open: the eye within 4.5 blocks of the chest's cube (the 1.21 server allows 4.5 + 1 to the block's box) and a clear ray from
// the eye to the chest's centre (Walter's rules 1 and 3)
function openStrict(lab, pos, opens, refusals) {
  const bot = lab.bot, eye = bot.entity.position.offset(0, 1.62, 0), centre = new Vec3(pos[0] + 0.5, pos[1] + 0.5, pos[2] + 0.5)
  const offset = centre.minus(eye), length = offset.norm()
  const near = (v, lo) => Math.max(lo, Math.min(lo + 1, v))
  const distance = Math.hypot(eye.x - near(eye.x, pos[0]), eye.y - near(eye.y, pos[1]), eye.z - near(eye.z, pos[2]))
  const hit = bot.world.raycast(eye, offset.scaled(1 / length), length + 0.01)
  const seen = !!hit && hit.position.x === pos[0] && hit.position.y === pos[1] && hit.position.z === pos[2]
  const entry = { who: bot.username, chest: pos.join(','), distance: +distance.toFixed(2), seen, tick: lab.sim.ticks }
  if (distance > REACH || !seen) { refusals.push(entry); return false }
  opens.push(entry)
  return true
}

async function twoBodies(context, { west = 'OzoGo444', east = 'Smeo444', westPos = [2.5, 64, 0.5], eastPos = [22.5, 64, 0.5], yieldWest = {}, yieldEast = {}, escalate = true } = {}) {
  tmpDir(context, 'corridor-bodies-')
  const A = await rig({ make: makeLab, pos: westPos, bounds: BOUNDS, inv: { bread: 4 } }, build, { config: { escalate, yield: yieldWest } })
  const owner = A.sim
  const B = await rig({ make: (o) => { const s = makeLab(o); shareWorld(owner, s); return s }, pos: eastPos, bounds: BOUNDS, inv: { bread: 4 } }, () => {}, { config: { escalate, yield: yieldEast } })
  context.after(() => { B.close(); A.close() })
  A.bot.username = A.bot.entity.username = west
  B.bot.username = B.bot.entity.username = east
  B.bot.entity.id = 2
  for (const [me, other] of [[A, B], [B, A]]) { other.bot.entity.name = 'player'; me.bot.entities[other.bot.entity.id] = other.bot.entity }
  const refusedSnaps = []
  solidBodies([A, B], refusedSnaps)
  virtualTime(context, A.sim)
  for (const [lab, who] of [[A, 'west'], [B, 'east']]) {
    lab.who = who
    lab.walks = recordWalks(lab.sim, lab.nav, [], who)
    lab.steps = stepLog(lab.sim, lab.bot)
  }
  const world = { intact: () => WALLS.every(cell => A.sim.blockName(...cell) === 'cobblestone') }
  // body to body, every tick: the x/z distance between the centres (overlap when both are under 0.6 and the heights overlap)
  const bodies = { minSep: Infinity, overlaps: [], passed: [], refusedSnaps, order: Math.sign(B.bot.entity.position.x - A.bot.entity.position.x) }
  const measure = () => {
    const pa = A.bot.entity.position, pb = B.bot.entity.position
    const sep = Math.max(Math.abs(pa.x - pb.x), Math.abs(pa.z - pb.z))
    if (Math.abs(pa.y - pb.y) < BODY.h) {
      bodies.minSep = Math.min(bodies.minSep, sep)
      if (sep < BODY.w - 1e-3) bodies.overlaps.push({ tick: A.sim.ticks, a: pa.toArray().map(v => +v.toFixed(3)), b: pb.toArray().map(v => +v.toFixed(3)), sep: +sep.toFixed(3) })
    }
    const order = Math.sign(pb.x - pa.x)
    if (order && order !== bodies.order) { bodies.passed.push({ tick: A.sim.ticks, at: [+pa.x.toFixed(2), +pb.x.toFixed(2)] }); bodies.order = order }
  }
  // one shared clock: both bodies step once per tick, the west one first (its tick fires the virtual timers)
  async function run(pred, maxTicks) {
    for (let i = 0; i < maxTicks; i++) {
      A.sim.tick(); B.sim.tick()
      measure()
      await new Promise(r => setImmediate(r))
      if (pred()) return { ok: true, ticks: i + 1 }
    }
    return { ok: false, ticks: maxTicks }
  }
  const opens = [], refusals = []
  // walk to the far chest through the navigator's gotoNear (escalate: false, as every settlement job walks) and open it; a caller's retries
  function trip(lab, chest, { attempts = 3, escalate: esc = false } = {}) {
    const out = { done: false, ok: false, attempts: 0, errs: [] }
    ;(async () => {
      for (let i = 0; i < attempts && !out.ok; i++) {
        out.attempts++
        const reached = await lab.nav.gotoNear({ pos: new Vec3(...chest), label: 'the far chest', ms: 60000, escalate: esc })
        if (reached && openStrict(lab, chest, opens, refusals)) { out.ok = true; out.tick = lab.sim.ticks; break }
        out.errs.push(lab.nav.lastApproach?.err || 'no reach')
      }
    })().catch(e => { out.error = e }).finally(() => { out.done = true })
    return out
  }
  return { A, B, world, bodies, run, trip, opens, refusals }
}

const yields = (lab) => lab.nav.yieldGate.history.map(h => ({ ...h }))
const metrics = (t, r) => ({ ticks: r.ticks, minSeparation: +t.bodies.minSep.toFixed(3), overlaps: t.bodies.overlaps.length, refusedSnaps: t.bodies.refusedSnaps.length, passes: t.bodies.passed.length })

// ---------------------------------------------------------------- scenario 1: head-on, the name that sorts last yields ----------------------------------------------------------------

test('scenario 1: two solid bodies meet head-on in a 1-wide corridor; Smeo444 (name sorts last) backs into the east room, OzoGo444 passes, both open the far chest; nothing dug or placed, no overlap', async context => {
  const t = await twoBodies(context)
  const { A, B, run, trip, bodies } = t
  const ozo = trip(A, EC), smeo = trip(B, WC)
  const r = await run(() => ozo.done && smeo.done, 3000)
  assert.ok(r.ok, 'no end within 3000 ticks')
  for (const x of [ozo, smeo]) if (x.error) throw x.error
  assert.deepEqual([ozo.ok, smeo.ok, ozo.attempts, smeo.attempts], [true, true, 1, 1], JSON.stringify({ ozo, smeo, refusals: t.refusals, walks: [...A.walks, ...B.walks], a: A.logs.slice(-6), b: B.logs.slice(-6) }))
  // the bodies were solid all the way, and they got past each other exactly once
  assert.deepEqual(bodies.overlaps, [], 'no tick with the two boxes overlapping')
  assert.ok(bodies.minSep >= BODY.w - 1e-3, String(bodies.minSep))
  assert.equal(bodies.passed.length, 1, JSON.stringify(bodies.passed))
  // who did what: Smeo444 yielded once into a cell of the east room (off the corridor), Ozo444 held and went on
  const [ys] = yields(B), [ya] = yields(A)
  assert.equal(yields(B).length, 1, JSON.stringify(yields(B)))
  assert.deepEqual([ys.role, ys.flipped, ys.outcome], ['yield', false, 'resumed'], JSON.stringify(ys))
  assert.ok(ys.pocket[0] >= 20 && ys.pocket[2] !== 0, 'a room cell off the corridor axis: ' + JSON.stringify(ys.pocket))
  assert.deepEqual([ya.role, ya.outcome], ['hold', 'resumed'], JSON.stringify(ya))
  assert.equal(A.nav.yieldGate.stats.yielded, 0)
  assert.deepEqual(t.refusals, [])
  assert.ok(t.opens.length === 2 && t.opens.every(o => o.distance <= REACH && o.seen))
  const fair = { ozo: playedFairly(A, t), smeo: playedFairly(B, t) }
  assert.equal(A.nav.reach.stats.escalations + B.nav.reach.stats.escalations, 0)
  context.diagnostic(`scenario 1 ${JSON.stringify({ ...metrics(t, r), arrived: { ozo: ozo.tick, smeo: smeo.tick }, yields: { smeo: ys, ozo: ya }, fair })}`)
})

// ---------------------------------------------------------------- scenario 2: the control, no yield ----------------------------------------------------------------

test('scenario 2 (control): the same meeting with the yield logic off on both bots deadlocks: three go-to attempts each, neither gets past the other, the bodies never overlap', async context => {
  const t = await twoBodies(context, { yieldWest: false, yieldEast: false })
  const { A, B, run, trip, bodies } = t
  const ozo = trip(A, EC), smeo = trip(B, WC)
  const r = await run(() => ozo.done && smeo.done, 6000)
  for (const x of [ozo, smeo]) if (x.error) throw x.error
  assert.deepEqual([ozo.ok, smeo.ok], [false, false], JSON.stringify({ ozo, smeo }))
  assert.deepEqual(bodies.passed, [], 'they never got past each other')
  assert.deepEqual(bodies.overlaps, [], 'and never through each other')
  assert.ok(bodies.minSep >= BODY.w - 1e-3)
  // they did touch: the bodies stopped each other in the corridor
  assert.ok(bodies.minSep < BODY.w + 0.05, String(bodies.minSep))
  assert.deepEqual([A.nav.yieldGate.stats.episodes, B.nav.yieldGate.stats.episodes], [0, 0])
  for (const lab of [A, B]) assert.deepEqual([lab.sim.dug, lab.sim.placed], [[], []])
  assert.ok(t.world.intact())
  context.diagnostic(`scenario 2 control ${JSON.stringify({ ...metrics(t, r), ended: r.ok, ozo: { attempts: ozo.attempts, errs: ozo.errs, x: +A.bot.entity.position.x.toFixed(2) }, smeo: { attempts: smeo.attempts, errs: smeo.errs, x: +B.bot.entity.position.x.toFixed(2) } })}`)
})

// ---------------------------------------------------------------- scenario 3: a person standing in the corridor ----------------------------------------------------------------

async function personInTheCorridor(context, opts = {}) {
  // OGWO (a person, no navigator of its own) stands still in the middle of the corridor; the bot starts in the west room
  const t = await twoBodies(context, { west: 'OzoGo444', east: 'OGWO', eastPos: [12.5, 64, 0.5], ...opts })
  t.B.nav.detach()                                                   // the person's body only: no pathfinder goals, no nav
  return t
}

test('scenario 3: a person standing still in the 1-wide corridor; the bot waits a bounded time, ends with "blocked by player", never digs the cobblestone walls, never escalates (even with the production escalate: true default)', async context => {
  const t = await personInTheCorridor(context)
  const { A, B, run, trip, bodies } = t
  const still = B.bot.entity.position.clone()
  const ozo = trip(A, EC, { attempts: 2 })
  const r = await run(() => ozo.done, 2000)
  assert.ok(r.ok, 'the bot did not give up within 2000 ticks')
  if (ozo.error) throw ozo.error
  assert.equal(ozo.ok, false)
  assert.deepEqual(ozo.errs, ['blocked by player', 'blocked by player'], JSON.stringify({ ozo, logs: A.logs.slice(-8) }))
  const h = yields(A)
  assert.ok(h.length === 2 && h.every(e => e.role === 'blocked' && e.pocket === null && /stood in the only way/.test(e.outcome)), JSON.stringify(h))
  assert.ok(B.bot.entity.position.distanceTo(still) < 1e-6, 'the person was not pushed')
  assert.deepEqual([bodies.passed, bodies.overlaps], [[], []])
  assert.ok(A.bot.entity.position.x < B.bot.entity.position.x)
  const fair = playedFairly(A, t)
  // the production default: a go-to without escalate: false. 'blocked by player' is not an error reach.js retries, so nothing escalates
  const before = A.walks.length
  let res = null
  A.nav.goto(new goals.GoalNear(...EC, 3), { label: 'the far chest (production default)', ms: 60000 }).then(x => { res = x })
  const r2 = await run(() => res, 2000)
  assert.ok(r2.ok)
  assert.deepEqual([res.ok, res.err], [false, 'blocked by player'], JSON.stringify(res))
  assert.equal(A.walks[before].escalate, undefined, 'this walk used the navigator default')
  assert.equal(A.nav.reach.stats.escalations, 0)
  assert.deepEqual([A.sim.dug, A.sim.placed], [[], []])
  assert.ok(t.world.intact())
  context.diagnostic(`scenario 3 ${JSON.stringify({ ...metrics(t, r), gaveUpAfterTicks: h.map(e => e.ticks), productionDefault: { ticks: r2.ticks, err: res.err, escalations: A.nav.reach.stats.escalations }, fair })}`)
})

test('scenario 3 (mutation check): without the yield module the same production-default go-to calls it "stuck" and escalates to the digging planner round the person', async context => {
  const t = await personInTheCorridor(context, { yieldWest: false })
  const { A, run } = t
  let res = null
  A.nav.goto(new goals.GoalNear(...EC, 3), { label: 'the far chest (production default)', ms: 60000 }).then(x => { res = x })
  await run(() => res || A.sim.dug.length > 0 || A.sim.placed.length > 0, 4000)
  assert.ok(A.nav.reach.stats.escalations > 0, JSON.stringify({ res, logs: A.logs.slice(-8) }))
  context.diagnostic(`scenario 3 mutant ${JSON.stringify({ escalations: A.nav.reach.stats.escalations, dug: A.sim.dug.map(d => d.name + '@' + d.at.join(',')), placed: A.sim.placed.length, res })}`)
})

// ---------------------------------------------------------------- scenario 4: names swapped; a partner that never backs off ----------------------------------------------------------------

test('scenario 4: the names swapped (Smeo444 west, OzoGo444 east); now the west bot yields, into the alcove, and both open the far chest', async context => {
  const t = await twoBodies(context, { west: 'Smeo444', east: 'OzoGo444' })
  const { A, B, run, trip, bodies } = t
  const west = trip(A, EC), east = trip(B, WC)
  const r = await run(() => west.done && east.done, 3000)
  assert.ok(r.ok)
  for (const x of [west, east]) if (x.error) throw x.error
  assert.deepEqual([west.ok, east.ok, west.attempts, east.attempts], [true, true, 1, 1], JSON.stringify({ west, east, a: A.logs.slice(-6), b: B.logs.slice(-6) }))
  assert.deepEqual(bodies.overlaps, [])
  assert.equal(bodies.passed.length, 1)
  const [yw] = yields(A), [ye] = yields(B)
  assert.deepEqual([yw.role, yw.pocket, yw.outcome], ['yield', ALCOVE, 'resumed'], JSON.stringify(yw))
  assert.deepEqual([ye.role, ye.outcome], ['hold', 'resumed'], JSON.stringify(ye))
  const fair = { west: playedFairly(A, t), east: playedFairly(B, t) }
  context.diagnostic(`scenario 4 ${JSON.stringify({ ...metrics(t, r), arrived: { west: west.tick, east: east.tick }, yields: { west: yw, east: ye }, fair })}`)
})

test('scenario 4b (live re-check): Smeo444 should yield but runs without the yield logic and keeps pushing; OzoGo444 holds, sees it never back off, yields into the alcove itself, and both get through', async context => {
  const t = await twoBodies(context, { yieldEast: false })
  const { A, B, run, trip, bodies } = t
  const ozo = trip(A, EC), smeo = trip(B, WC)
  const r = await run(() => ozo.done && smeo.done, 4000)
  assert.ok(r.ok)
  for (const x of [ozo, smeo]) if (x.error) throw x.error
  assert.deepEqual([ozo.ok, smeo.ok], [true, true], JSON.stringify({ ozo, smeo, a: A.logs.slice(-8), b: B.logs.slice(-8) }))
  assert.deepEqual(bodies.overlaps, [])
  assert.equal(bodies.passed.length, 1)
  const [ya] = yields(A)
  assert.deepEqual([ya.role, ya.flipped, ya.pocket, ya.outcome], ['hold', true, ALCOVE, 'resumed'], JSON.stringify(yields(A)))
  assert.equal(B.nav.yieldGate.stats.episodes, 0)
  const fair = playedFairly(A, t)
  for (const lab of [A, B]) assert.deepEqual([lab.sim.dug, lab.sim.placed], [[], []])
  context.diagnostic(`scenario 4b ${JSON.stringify({ ...metrics(t, r), arrived: { ozo: ozo.tick, smeo: smeo.tick }, attempts: { ozo: ozo.attempts, smeo: smeo.attempts, smeoErrs: smeo.errs }, ozoYield: ya, fair })}`)
})
