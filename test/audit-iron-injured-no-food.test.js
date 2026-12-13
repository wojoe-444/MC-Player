// Audit (2026-12-13, docs/AUDIT-IRON-SURVIVAL-2026-12-13.md): an injured bot with nothing left to eat, in the middle of the autopilot's iron step.
// These fixtures pin what the production decisions answer today. They are written to PASS against the current code: each `known defect` assertion
// records the defective answer, so a fix will turn it red on purpose and the assertion should then be flipped (the comment says to what).
//
//   1. the real iron step (brain/autopilot/plan.js): the tunnel's stop test and the after-tunnel "back up" test ignore health. With health 11, a food bar of
//      16 and no food in the bag the tunnel is not stopped and the bot is not sent up. Only the food bar at 8 or lower does that (control).
//   2. the real tunnel (brain/autopilot/mining.js M.tunnel): below 10 hp with no food, every cell starts with a 45 s wall-in (M.defend) that cannot heal
//      (natural regeneration needs a food bar of 18 or more, and there is nothing to eat), then the tunnel digs on to full length. Each wall-in also plugs
//      the corridor behind the bot (the way back to the shaft) with cobblestone; only blocks ahead are dug out again.
//   3. control: the same tunnel at 14 hp runs straight through with no wall-in.
// The world, the clock and the skills are stubbed; only plan.js and mining.js decide.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')

const key = (x, y, z) => `${x},${y},${z}`
const Goals = {
  GoalNear: class { constructor (x, y, z, r) { Object.assign(this, { x, y, z, r }) } },
  GoalBlock: class { constructor (x, y, z) { Object.assign(this, { x, y, z }) } }
}

// ---------- 1. the iron step's own stop and surface decisions (same rig as test/fix-flag-custom-shaft-round-trip.test.js) ----------
function stepRig ({ health, food, foodPoints }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-iron-injured-'))
  const clock = { now: 1794000000000 }
  const realNow = Date.now
  Date.now = () => clock.now
  const cells = new Map([[key(0, 64, 0), 'red_bed']])
  const name = (x, y, z) => cells.get(key(x, y, z)) || (y <= 63 ? 'stone' : 'air')
  const block = (x, y, z) => { const n = name(x, y, z); return { name: n, boundingBox: n === 'air' || n === 'torch' ? 'empty' : 'block', position: new Vec3(x, y, z) } }
  const bot = new EventEmitter()
  bot.entity = { position: new Vec3(0.5, 56, 0.5), onGround: true, yaw: 0 }
  bot.version = '1.21.6'
  bot.time = { day: 3, timeOfDay: 2000 }
  bot.health = health; bot.food = food; bot.username = 'audit-test'
  bot.registry = { blocksArray: [{ name: 'torch', id: 50 }, { name: 'wall_torch', id: 51 }, { name: 'red_bed', id: 52 }], blocksByName: {}, blocksByStateId: {} }
  bot.world = { getBlockStateId: () => null }
  bot.blockAt = (p) => block(p.x, p.y, p.z)
  bot.findBlocks = () => []
  bot.controlState = {}; bot.setControlState = () => {}; bot.clearControlStates = () => {}; bot.lookAt = async () => {}
  const count = (w) => {
    if (w === 'torch') return 40
    if (w instanceof RegExp && w.test('iron_pickaxe')) return 2
    return 0
  }
  const base = {
    bot, goals: Goals,
    v: (x, y, z) => new Vec3(x, y, z), flo: (p) => new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)),
    block: (p) => block(p.x, p.y, p.z), isAir: (b) => !!b && b.name === 'air', isLiquid: () => false, isWaterish: () => false,
    passable: (b) => !!b && b.boundingBox === 'empty', solid: (b) => !!b && b.boundingBox === 'block',
    dist: (p) => bot.entity.position.distanceTo(p), count,
    has: (n) => n === 'shield', foodPoints: () => foodPoints, rawFood: () => 0,
    items: () => [], toolTier: () => 3, freeSlots: () => 20, isNight: () => false, skyVisible: () => true,
    check () {}, wait: async () => {}, say () {}, aborted: () => false, isAbort: () => false, stepDeadline: 0,
    goto: async (goal) => { clock.now += 5000; bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5); return { ok: true } }
  }
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  const prevReg = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  const G = require('../brain/autopilot/goals')(S, {}, api, () => {})
  G.state.home = [0, 64, 0]
  G.state.mine = { entry: [0, 65, 0], bottom: [0, 55, 0], wall: [1, 0], ladder: true, shaft: 'test-shaft', dir0: 0, path: [] }
  // the tunnel is recorded, not run: it reports a full-length branch, as one dug at low health does (fixture 2 shows that it does)
  const M = {
    stops: [], ups: 0,
    tunnel: async (dirIdx, len, opts) => { M.stops.push(!!opts.stop()); return { len, mined: 0, reason: 'length' } }
  }
  require('../brain/autopilot/plan')(G, S, M, api, () => {})
  // plan.js installs its own M.goSurface (the ladder climb); it is recorded, not run, like the tunnel
  M.goSurface = async () => { M.ups++; return 'ok' }
  const iron = G.steps.find(s => s.id === 'iron')
  return {
    G, iron, M, S, bot,
    dispose: () => { try { G.dispose && G.dispose() } catch {} ; Date.now = realNow; if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg }
  }
}

test('known defect: injured (11/20), food bar 16, nothing to eat: the iron tunnel is not stopped and the bot is not sent up afterwards', async () => {
  const r = stepRig({ health: 11, food: 16, foodPoints: 0 })    // 9.5-12 hp: above the safety module's hold, below the tunnel's own 12
  try {
    await r.iron.run()
    assert.equal(r.M.stops.length, 1, 'the iron step did not reach its tunnel (fixture setup, not the bot)')
    // known defect: should be true once the stop test has a health/no-food clause
    assert.equal(r.M.stops[0], false, 'the tunnel stop test now looks at health: flip this assertion')
    // known defect: should be 1 once the after-tunnel test sends an injured bot with nothing to eat up
    assert.equal(r.M.ups, 0, 'the iron step now sends an injured bot with no food up: flip this assertion')
  } finally { r.dispose() }
})

test('control: the food bar at 8 does stop the tunnel and send the bot up (the only hunger exit the step has)', async () => {
  const r = stepRig({ health: 20, food: 8, foodPoints: 0 })
  try {
    await r.iron.run()
    assert.equal(r.M.stops.length, 1)
    assert.equal(r.M.stops[0], true, 'food bar 8 stops the tunnel')
    assert.equal(r.M.ups, 1, 'food bar 8 sends the bot up after the tunnel')
  } finally { r.dispose() }
})

test('bound: once the iron step has ended, the picker does not send the foodless bot back to iron (restock is picked; with food it eats)', () => {
  const r = stepRig({ health: 11, food: 16, foodPoints: 0 })
  try {
    assert.equal(r.iron.need(), false, 'with no food in the bag the iron step is not due')
    assert.equal(r.G.pickPlain()?.id, 'restock', 'the next pick goes for food from the chests (it climbs out first: restock is a surface step)')
  } finally { r.dispose() }
  const fed = stepRig({ health: 11, food: 16, foodPoints: 6 })
  try { assert.equal(fed.G.pickPlain()?.id, 'eat', 'with food in the bag an injured bot eats first') } finally { fed.dispose() }
})

// ---------- 2. the real tunnel at low health with nothing to eat ----------
function tunnelRig ({ health, food = 16 }) {
  const clock = { now: 1794000000000 }
  const realNow = Date.now
  Date.now = () => clock.now
  const cells = new Map()
  const open = (x, y, z) => cells.set(key(x, y, z), 'air')
  // a corridor back toward the shaft (-x) and the bot standing at its end, facing +x (rock)
  for (let x = -3; x <= 0; x++) { open(x, 20, 0); open(x, 21, 0) }
  const name = (x, y, z) => cells.get(key(x, y, z)) || 'stone'
  const block = (p) => { const n = name(p.x, p.y, p.z); return { name: n, boundingBox: n === 'air' ? 'empty' : 'block', position: new Vec3(p.x, p.y, p.z) } }
  const bot = new EventEmitter()
  bot.entity = { position: new Vec3(0.5, 20, 0.5), onGround: true, yaw: 0 }
  bot.health = health; bot.food = food
  bot.controlState = {}; bot.setControlState = (k, on) => { bot.controlState[k] = on }; bot.clearControlStates = () => { bot.controlState = {} }; bot.lookAt = async () => {}
  bot._client = { write () {} }
  const placed = []
  let sealedWaitMs = 0, inDefendLoop = false
  const base = {
    bot, goals: Goals,
    v: (x, y, z) => new Vec3(x, y, z), flo: (p) => new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)),
    block, isAir: (b) => !!b && b.name === 'air', isLiquid: () => false, isWaterish: () => false,
    passable: (b) => !!b && b.boundingBox === 'empty', solid: (b) => !!b && b.boundingBox === 'block',
    hazardNear: () => ({}), freeSlots: () => 20, hostilesNear: () => [], seen: () => [], canSee: () => true,
    has: (n) => n === 'cobblestone', count: () => 0, foodPoints: () => 0, rawFood: () => 0,
    eat: async () => false, toolTier: () => 2, stepDeadline: 0,
    check () {}, stopMoving () { bot.controlState = {} }, pickup: async () => {},
    wait: async (ms) => { clock.now += ms; if (inDefendLoop && ms === 1500) sealedWaitMs += ms },
    clearCell: async (c) => { cells.set(key(c.x, c.y, c.z), 'air'); return 'ok' },
    placeAgainst: async (ref, face, mat) => { const p = ref.position.plus(face); cells.set(key(p.x, p.y, p.z), mat); placed.push(p); return true },
    goto: async (goal) => { clock.now += 1000; bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5); return { ok: true } },
    digBlock: async () => true, mine: async () => false, noteSpawners () {}, nearSpawner: () => false
  }
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const logs = []
  const M = require('../brain/autopilot/mining')(S, { log: (tag, m) => logs.push(m) }, () => {})
  // count the wall-ins: M.defend is the production function; it is only wrapped to know when its 45 s wait is running
  const defend = M.defend
  let defends = 0
  M.defend = async (hs) => { defends++; inDefendLoop = true; try { return await defend(hs) } finally { inDefendLoop = false } }
  return {
    M, bot, placed, logs, clock, name,
    defends: () => defends, sealedWaitMs: () => sealedWaitMs,
    dispose: () => { Date.now = realNow }
  }
}

test('known defect: below 10 hp with nothing to eat, every tunnel cell costs a 45 s wall-in that cannot heal, then the tunnel digs on to full length', async () => {
  const r = tunnelRig({ health: 9.8 })    // just above the safety module's default hold (minFightHealth 9.5), below M.defend's wall-in threshold (10)
  const t0 = r.clock.now
  try {
    const out = await r.M.tunnel(0, 6, { stop: () => false })
    // known defect: should stop early (a 'hurt'/'no-food' reason) once the tunnel or its caller looks at health with no food
    assert.equal(out.reason, 'length', 'the tunnel now ends early when hurt with nothing to eat: flip this assertion')
    assert.equal(out.len, 6, 'all six cells were dug at 9.8 hp')
    assert.equal(r.defends(), 6, 'one wall-in per cell')
    assert.ok(r.sealedWaitMs() >= 6 * 44000, `each wall-in waited out its 45 s (waited ${r.sealedWaitMs()} ms in total)`)
    assert.ok(r.clock.now - t0 >= 6 * 45000, `a 6-cell tunnel took ${Math.round((r.clock.now - t0) / 1000)} s of game time`)
    assert.equal(r.bot.health, 9.8, 'nothing healed the bot (no food: the fixture models vanilla, where regeneration needs a food bar of 18)')
    // the wall-ins plugged the corridor behind the bot (the way back to the shaft); the tunnel only digs cobble out ahead
    assert.equal(r.name(-1, 20, 0), 'cobblestone', 'the corridor behind the first cell is walled')
    assert.ok(r.placed.length >= 12, `two blocks behind the bot per wall-in (placed ${r.placed.length})`)
    for (let x = -1; x <= 4; x++) assert.equal(r.name(x, 20, 0), 'cobblestone', `cell x=${x} behind the bot is walled`)
  } finally { r.dispose() }
})

test('control: the same tunnel at 14 hp runs straight through, no wall-in, a few seconds per cell', async () => {
  const r = tunnelRig({ health: 14 })
  const t0 = r.clock.now
  try {
    const out = await r.M.tunnel(0, 6, { stop: () => false })
    assert.equal(out.reason, 'length')
    assert.equal(out.len, 6)
    assert.equal(r.defends(), 0)
    assert.equal(r.placed.length, 0)
    assert.ok(r.clock.now - t0 < 6 * 10000, `took ${Math.round((r.clock.now - t0) / 1000)} s`)
  } finally { r.dispose() }
})
