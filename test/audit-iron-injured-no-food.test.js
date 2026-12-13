// Mandatory regressions for docs/AUDIT-IRON-SURVIVAL-2026-12-13.md.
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
  // Record stop decisions independently of the tunnel mechanics.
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

test('iron stops on injury during the branch and climbs before extending a worked-out level', async t => {
  const { iron, M, bot, G } = stepRigFor(t, 20, 16)
  G.state.mineEmpty = 2
  M.LD.shafts = () => assert.fail('no extension')
  let calls = 0
  M.tunnel = async (dir, len, opts) => {
    calls++
    assert.equal(!!opts.stop(), false)
    bot.health = 11
    assert.ok(opts.stop())
    return { len, mined: 0, reason: 'length' }
  }
  await iron.run()
  assert.equal(calls, 1)
  assert.equal(M.ups, 1)
  assert.equal(G.state.mineEmpty, 2)
})

function stepRigFor (t, health, food, foodPoints = 0) {
  const r = stepRig({ health, food, foodPoints })
  t.after(r.dispose)
  return r
}

for (const [health, food, points, leave] of [[11, 16, 0, true], [11.99, 17, 0, true], [12, 17, 0, false], [11, 18, 0, false], [11, 16, 1, false]]) {
  test('iron entry at hp ' + health + ', food ' + food + ', usable ' + points, async t => {
    const { iron, M, S } = stepRigFor(t, health, food, points)
    S.rawFood = () => 3
    if (leave) assert.equal(iron.need(), false)
    await iron.run()
    assert.deepEqual(M.stops, leave ? [] : [false])
    assert.equal(M.ups, Number(leave))
  })
}

test('reserved carrots and raw meat do not count as usable meals', t => {
  const { bot, iron, S } = stepRigFor(t, 11, 17)
  const bag = [{ name: 'beef', count: 4 }, { name: 'golden_carrot', count: 1 }]
  bot.inventory = { items: () => bag }
  bot.clickWindow = bot.equip = async () => {}
  t.after(() => { clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer); bot.emit('end') })
  const skills = require('../brain/autopilot/skills')({ bot, api: {}, log () {} })
  S.foodPoints = skills.foodPoints
  S.rawFood = skills.rawFood
  assert.equal(S.foodPoints(), 6)
  assert.equal(iron.need(), false)
  bag.push({ name: 'bread', count: 1 })
  assert.equal(iron.need(), true)
})

test('cancellation takes precedence over an injured retreat', async t => {
  const { iron, S, M } = stepRigFor(t, 11, 16)
  S.check = () => { throw Object.assign(new Error('cancelled'), { name: 'AbortError' }) }
  await assert.rejects(iron.run(), { name: 'AbortError' })
  assert.equal(M.ups, 0)
  assert.deepEqual(M.stops, [])
})

test('plain shaft gather stops on injury and skips tunnelling', async t => {
  const { iron, M, S, bot } = stepRigFor(t, 20, 16)
  S.underground = () => true
  const checks = []
  S.gather = async (ore, n, opts) => {
    checks.push(opts.stopWhen())
    bot.health = 10
    checks.push(opts.stopWhen())
  }
  await iron.run()
  assert.deepEqual(checks, [false, true])
  assert.deepEqual(M.stops, [])
  assert.equal(M.ups, 1)
})

test('control: the food bar at 8 does stop the tunnel and send the bot up', async () => {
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
  M.defend = async (...args) => { defends++; inDefendLoop = true; try { return await defend(...args) } finally { inDefendLoop = false } }
  return {
    M, S, bot, placed, logs, clock, name,
    retreat: () => require('../brain/autopilot/skills').cannotHeal(S),
    defends: () => defends, sealedWaitMs: () => sealedWaitMs,
    dispose: () => { Date.now = realNow }
  }
}

test('quiet tunnel at 9.8 hp stops without sealing the way back or waiting for regeneration', async t => {
  const r = tunnelRig({ health: 9.8 })
  t.after(r.dispose)
  const start = r.clock.now
  const out = await r.M.tunnel(0, 6, { stop: () => false, retreat: r.retreat })
  assert.equal(out.reason, 'injured')
  assert.equal(out.len, 0)
  assert.equal(r.defends(), 0)
  assert.equal(r.sealedWaitMs(), 0)
  assert.equal(r.clock.now, start)
  assert.equal(r.placed.length, 0)
  for (const y of [20, 21]) assert.equal(r.name(-1, y, 0), 'air')
})

test('real iron step and tunnel stop between head and feet digs', async t => {
  const step = stepRigFor(t, 20, 16)
  const r = tunnelRig({ health: 20 })
  t.after(r.dispose)
  let digs = 0
  r.S.clearCell = async () => { digs++; step.bot.health = r.bot.health = 11; return 'ok' }
  step.M.tunnel = r.M.tunnel
  await step.iron.run()
  assert.equal(digs, 1)
  assert.equal(step.M.ups, 1)
  assert.equal(r.placed.length, 0)
})

test('a last meal that fails to restore regeneration ends the defense wait', async t => {
  const r = tunnelRig({ health: 9.8 })
  t.after(r.dispose)
  let points = 1
  r.S.foodPoints = () => points
  r.S.eat = async () => { points = 0; r.bot.food++; return true }
  const out = await r.M.tunnel(0, 6, { retreat: r.retreat })
  assert.equal(r.bot.food, 17)
  assert.equal(out.len, 0)
  assert.equal(r.defends(), 1)
  assert.ok(r.sealedWaitMs() <= 1500)
})

test('hostile defense seals once and stops waiting when the threat leaves', async t => {
  const r = tunnelRig({ health: 9.8 })
  t.after(r.dispose)
  const mob = { name: 'creeper', position: new Vec3(-2, 20, 0) }
  r.S.hostilesNear = () => r.sealedWaitMs() ? [] : [mob]
  const out = await r.M.tunnel(0, 6, { retreat: r.retreat })
  assert.equal(out.len, 0)
  assert.equal(r.defends(), 1)
  assert.ok(r.placed.length > 0)
  assert.equal(r.sealedWaitMs(), 1500)
})

test('control: the same tunnel at 14 hp runs straight through, no wall-in, a few seconds per cell', async () => {
  const r = tunnelRig({ health: 14 })
  const t0 = r.clock.now
  try {
    const out = await r.M.tunnel(0, 6, { stop: () => false, retreat: r.retreat })
    assert.equal(out.reason, 'length')
    assert.equal(out.len, 6)
    assert.equal(r.defends(), 0)
    assert.equal(r.placed.length, 0)
    assert.ok(r.clock.now - t0 < 6 * 10000, `took ${Math.round((r.clock.now - t0) / 1000)} s`)
  } finally { r.dispose() }
})
