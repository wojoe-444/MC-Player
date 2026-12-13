// Work order flag-custom-shaft-round-trip: vertical legs of 10+ blocks with no digs or places. The iron step (brain/autopilot/plan.js) rides the ladder shaft
// down and then runs its tunnel. The tunnel's stop test had a clause for the next gear's iron (nextGearCost(), 1 ingot while no shield is held). With iron
// in the bag and no wood for a shield, that clause was already true, so the tunnel stopped before its first cell: the trip rode down, dug nothing, climbed
// back up, and was due again at once. The test drives the real iron step on a made-up shaft (bot at y56, bottom at y55) and records what the tunnel's stop
// test answers at the start of the trip. The tunnel and the climb are stubbed; the ride itself is not needed to show the stop.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')

const key = (x, y, z) => `${x},${y},${z}`

// a made-up flat world: stone up to y63, air above, a red bed at home 0,64,0; the bot stands in a shaft at 0.5,56,0.5 (entry 0,65,0, bottom 0,55,0).
function rig({ ingots, shield, freeSlots = 20 }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-shaft-trip-'))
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
  bot.health = 20; bot.food = 20; bot.username = 'fixer-test'
  bot.registry = { blocksArray: [{ name: 'torch', id: 50 }, { name: 'wall_torch', id: 51 }, { name: 'red_bed', id: 52 }], blocksByName: {}, blocksByStateId: {} }
  bot.world = { getBlockStateId: () => null }
  bot.blockAt = (p) => block(p.x, p.y, p.z)
  bot.findBlocks = () => []
  bot.controlState = {}; bot.setControlState = () => {}; bot.clearControlStates = () => {}; bot.lookAt = async () => {}
  const count = (w) => {
    if (w === 'torch') return 40
    if (w === 'iron_ingot') return ingots
    if (w instanceof RegExp && w.test('iron_pickaxe')) return 2     // two pickaxes: the spare-tool rule passes
    return 0
  }
  const base = {
    bot, goals: { GoalNear: class { constructor (x, y, z, r) { Object.assign(this, { x, y, z, r }) } }, GoalBlock: class { constructor (x, y, z) { Object.assign(this, { x, y, z }) } } },
    v: (x, y, z) => new Vec3(x, y, z), flo: (p) => new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)),
    block: (p) => block(p.x, p.y, p.z), isAir: (b) => !!b && b.name === 'air', isLiquid: () => false, isWaterish: () => false,
    passable: (b) => !!b && b.boundingBox === 'empty', solid: (b) => !!b && b.boundingBox === 'block',
    dist: (p) => bot.entity.position.distanceTo(p), count,
    has: (n) => n === 'shield' && shield, foodPoints: () => 20, rawFood: () => 0,
    items: () => [], toolTier: () => 3, freeSlots: () => freeSlots, isNight: () => false, skyVisible: () => true,
    check() {}, wait: async () => {}, say() {}, aborted: () => false, isAbort: () => false, stepDeadline: 0,
    goto: async (goal) => { clock.now += 5000; bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5); return { ok: true } },
  }
  base.ctx = null // An unowned walk has stable identity across awaits.
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  const prevReg = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')     // no shared registry here
  const G = require('../brain/autopilot/goals')(S, {}, api, () => {})
  G.state.home = [0, 64, 0]
  G.state.mine = { entry: [0, 65, 0], bottom: [0, 55, 0], wall: [1, 0], ladder: true, shaft: 'test-shaft', dir0: 0, path: [] }
  // the tunnel and the climb are recorded, not run: what the tunnel's stop test says at the start of the trip is the thing under test
  const M = {
    stops: [], tunnelLens: [], ups: 0,
    tunnel: async (dirIdx, len, opts) => { M.stops.push(opts.stop()); M.tunnelLens.push(len); return { len: 0, mined: 0, reason: 'stop' } },
    goSurface: async () => { M.ups++; return 'ok' },
  }
  require('../brain/autopilot/plan')(G, S, M, api, () => {})
  const iron = G.steps.find(s => s.id === 'iron')
  return {
    G, iron, M, S, bot, dir, clock, api,
    dispose: () => { try { G.dispose && G.dispose() } catch {} ; Date.now = realNow; if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg }
  }
}

test('an iron trip with 20 ingots, no shield and no wood digs its tunnel: the tunnel is not stopped before its first cell', async () => {
  const r = rig({ ingots: 20, shield: false })
  try {
    assert.ok(r.iron.need(), 'the iron step is due (20 ingots is under 32)')
    await r.iron.run()
    assert.equal(r.M.stops.length, 1, 'the trip did not reach its tunnel once (the test setup is wrong, not the bot)')
    assert.equal(r.M.stops[0], false, 'the tunnel was stopped before its first cell: with no shield the next gear is 1 ingot and it is banked, so the trip ' +
      'rode the shaft down, dug nothing and climbed back up')
  } finally { r.dispose() }
})

test('control: with the shield held the tunnel is not stopped for the gear either (20 ingots)', async () => {
  const r = rig({ ingots: 20, shield: true })
  try {
    await r.iron.run()
    assert.equal(r.M.stops.length, 1, 'the trip reached its tunnel once')
    assert.equal(r.M.stops[0], false, 'with the shield on there is no gear stop')
  } finally { r.dispose() }
})

test('control: the tunnel still stops on its own conditions (no free slots left)', async () => {
  const r = rig({ ingots: 20, shield: false, freeSlots: 3 })
  try {
    await r.iron.run()
    assert.equal(r.M.stops.length, 1, 'the trip reached its tunnel once')
    assert.equal(r.M.stops[0], true, 'a full bag still stops the tunnel')
  } finally { r.dispose() }
})

function expedition(t) {
  const r = rig({ ingots: 16, shield: true })
  t.after(r.dispose)
  const { G, S, bot, M } = r
  const bag = { raw_iron: 2, iron_ingot: 16 }
  const count = S.count
  S.count = k => bag[k] ?? count(k)
  G.mission.optIn(true)
  assert.ok(G.mission.begin('iron-expedition', { target: 4 }).ok)
  const sh = { id: 'shared', entry: [0, 65, 0], bottom: [0, 55, 0], wall: [1, 0] }
  bot.entity.position = new Vec3(0.5, 55, 0.5)
  const original = S.block
  S.block = p => p.equals(new Vec3(...sh.bottom)) ? { name: 'ladder', position: p, boundingBox: 'empty' } : original(p)
  M.LD.shafts = () => [sh]
  M.LD.down = M.LD.dig = () => assert.fail('already at the registered bottom')
  M.LD.up = async () => { bot.entity.position = new Vec3(1, 65, 0); return true }
  M.tunnel = async (dir, len, options) => {
    assert.ok(options.targets.test('iron_ore'))
    assert.equal(!!options.stop(), false)
    bag.raw_iron += 4
    options.onPickup()
    assert.ok(options.stop())
    return { len: 2, mined: 4, reason: 'stop' }
  }
  return { ...r, bag, trip: G.mission.shipment(), smelt: G.steps.find(s => s.id === 'iron-smelt') }
}

test('expedition reuses a registered shaft and credits only newly smelted cargo', async t => {
  const { G, iron, trip, smelt, S, bag } = expedition(t)
  assert.ok(await iron.run())
  assert.equal(G.state.mine.shaft, 'shared')
  assert.equal(trip.stage, 'deliver')
  assert.equal(trip.cargo, 4)
  assert.equal(iron.need(), false)
  assert.ok(smelt.need())
  S.smelt = async () => 4
  assert.equal(await smelt.run(), false)
  assert.equal(trip.delivered, 0)
  S.smelt = async (name, n) => { bag.raw_iron -= n; bag.iron_ingot += n; return n }
  assert.ok(await smelt.run())
  assert.equal(bag.raw_iron, 2)
  assert.equal(trip.delivered, 4)
  G.mission.steer(null, {})
  assert.equal(G.mission.status().history.at(-1).status, 'done')
})

// Production pickup, return, fuel policy, skill contract and smelt loop. The
// tunnel, climb, visible station and ten-second furnace ticks are simulated.
async function deliveryRig(t, fuel) {
  const r = expedition(t)
  const { iron, trip, bot, api, S, bag, clock } = r
  assert.ok(await iron.run())
  assert.equal(trip.stage, 'deliver')
  Object.assign(bag, fuel)
  bot.clickWindow = bot.equip = async () => {}
  bot.inventory = { items: () => Object.entries(bag).filter(([, count]) => count).map(([name, count]) => ({ name, count })) }
  bot.findBlock = () => ({ name: 'furnace', position: new Vec3(2, 65, 0) })
  const skills = require('../brain/autopilot/skills')({ bot, api, log: () => {} })
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
  t.after(() => bot._skillLearn?.dispose())
  skills.canSee = () => true
  skills.junk = S.junk
  S.fuelPlan = skills.fuelPlan
  S.smelt = skills.smelt
  const loads = []
  bot.openFurnace = async () => {
    let start, n, fuelName
    return {
      inputItem: () => null, fuelItem: () => null, close() {},
      putFuel(id, meta, qty) {
        fuelName = skills.mcData.items[id].name
        bag[fuelName] -= qty
      },
      putInput(id, meta, qty) {
        loads.push([fuelName, qty])
        bag.raw_iron -= qty
        n = qty
        start = clock.now
      },
      outputItem: () => n ? { count: Math.min(n, Math.floor((clock.now - start) / 10000)) } : null,
      takeOutput() { bag.iron_ingot += n }
    }
  }
  skills.wait = async ms => { clock.now += ms }
  return { ...r, skills, loads }
}

const spareTools = { wooden_pickaxe: 1, stone_pickaxe: 1, wooden_axe: 1, stone_axe: 1, wooden_shovel: 1, stone_shovel: 1 }
test('one coal covers the shipment even with three different spare wooden tools', async t => {
  const { trip, smelt, loads, clock, bag } = await deliveryRig(t, { ...spareTools, coal: 1 })
  const start = clock.now
  for (let i = 0; i < 4 && trip.cargo; i++) assert.ok(await smelt.run())
  assert.equal(trip.delivered, 4)
  assert.equal(bag.raw_iron, 2)
  assert.equal(bag.iron_ingot, 20)
  assert.equal(clock.now - start, 40000)
  assert.deepEqual(loads, [['coal', 4]])
  assert.equal(bag.coal, 0)
  for (const name of Object.keys(spareTools)) assert.equal(bag[name], 1)
})

test('shipment batching leaves project-reserved coal untouched', async t => {
  const { trip, smelt, loads, skills, bag } = await deliveryRig(t, { ...spareTools, coal: 1 })
  skills.inProjectField = () => true
  skills.projectBill = () => ({ coal: 1 })
  assert.ok(await smelt.run())
  assert.equal(bag.coal, 1)
  assert.equal(trip.delivered, 1)
  assert.equal(trip.cargo, 3)
  assert.match(loads[0][0], /^wooden_/)
})

test('shipment fuel falls back to a spare tool without spending logs, then waits for fuel', async t => {
  const { trip, smelt, loads, bag } = await deliveryRig(t, { wooden_axe: 1, stone_axe: 1, oak_log: 3 })
  assert.ok(await smelt.run())
  assert.deepEqual(loads, [['wooden_axe', 1]])
  assert.equal(bag.oak_log, 3)
  assert.equal(trip.cargo, 3)
  bag.oak_log = 0
  assert.equal(smelt.need(), false)
  bag.charcoal = 1
  assert.ok(await smelt.run())
  assert.equal(trip.delivered, 4)
})

test('shipment fuel respects take-cover priority and failed furnace open', async t => {
  const { trip, smelt, bot, G, bag } = await deliveryRig(t, { ...spareTools, charcoal: 1 })
  const hooks = { eligible: s => s === smelt, info: () => ({}) }
  assert.equal(G.mission.steer({ id: 'take-cover' }, hooks).id, 'take-cover')
  let opens = 0
  bot.openFurnace = async () => { opens++; throw new Error('out of reach') }
  assert.equal(await smelt.run(), false)
  assert.equal(opens, 1)
  assert.equal(trip.delivered, 0)
  assert.equal(bag.raw_iron, 6)
  assert.equal(bag.charcoal, 1)
})

test('shipment fuel interruption after loading leaves no receipt on checkpoint reload', async t => {
  const { G, smelt, skills, dir, bag, loads } = await deliveryRig(t, { ...spareTools, charcoal: 1 })
  skills.wait = async () => { throw Object.assign(new Error('preempted'), { name: 'AbortError' }) }
  await assert.rejects(smelt.run(), /preempted/)
  assert.deepEqual(loads, [['charcoal', 4]])
  assert.equal(bag.raw_iron, 2)
  assert.equal(bag.iron_ingot, 16)
  G.mission.stepEnded('iron-smelt', 'aborted', 100)
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'autopilot-missions.json')))
  const { trip } = require('../brain/autopilot/mission').normalize(saved.missions[0]).mission
  assert.equal(trip.delivered, 0)
  assert.equal(await G.ironRoute.deliver(trip), false)
  assert.equal(trip.delivered, 0)
  assert.equal(loads.length, 1)
})

// Characterize the shared-station risk. The window closes on abort, but its
// contents and burning coal survive. Only advance the loaded furnace explicitly.
function persistentFurnace({ bot, skills, bag, clock }) {
  const f = { input: null, output: null, fuel: null, opens: 0, closes: 0, accessible: true }
  let heat = 0, progress = 0
  function take(slot) {
    const stack = f[slot]
    bag[stack.name] = (bag[stack.name] || 0) + stack.count
    f[slot] = null
  }
  function put(slot, id, count) {
    const name = skills.mcData.items[id].name
    if (bag[name] < count || (f[slot] && f[slot].name !== name)) throw new Error('invalid transfer')
    bag[name] -= count
    f[slot] = { name, count: (f[slot]?.count || 0) + count }
  }
  bot.openFurnace = async () => {
    f.opens++
    if (!f.accessible) throw new Error('out of reach')
    return {
      inputItem: () => f.input, outputItem: () => f.output, fuelItem: () => f.fuel,
      takeInput: () => take('input'), takeOutput: () => take('output'), takeFuel: () => take('fuel'),
      putInput: (id, meta, n) => put('input', id, n), putFuel: (id, meta, n) => put('fuel', id, n),
      close() { f.closes++ }
    }
  }
  skills.wait = async ms => {
    clock.now += ms
    for (let elapsed = 0; elapsed < ms; elapsed += 1000) {
      if (!heat && f.input && ['coal', 'charcoal'].includes(f.fuel?.name)) {
        heat = 80
        if (!--f.fuel.count) f.fuel = null
      }
      if (!heat) continue
      heat--
      if (f.input?.name !== 'raw_iron' || ++progress < 10) continue
      progress = 0
      if (!--f.input.count) f.input = null
      f.output = { name: 'iron_ingot', count: (f.output?.count || 0) + 1 }
    }
  }
  return f
}

function reloadShipment({ G, S, api }) {
  G.mission.dispose()
  api.pid = (api.pid ?? process.pid) + 1
  G.mission = require('../brain/autopilot/missions')(G, S, api, () => {})
  G.mission.optIn(true)
  G.mission.init()
  assert.ok(G.mission.lastRevalidation.restart)
  return G.mission.shipment()
}

async function interruptedLoad(t) {
  const r = await deliveryRig(t, { coal: 1 })
  const { skills, smelt, G, bag, clock } = r
  const f = persistentFurnace(r)
  const tick = skills.wait, start = clock.now
  skills.wait = async ms => {
    await tick(ms)
    if (clock.now - start >= 20000) throw Object.assign(new Error('preempted'), { name: 'AbortError' })
  }
  await assert.rejects(smelt.run(), /preempted/)
  skills.wait = tick
  G.mission.stepEnded('iron-smelt', 'aborted', 20000)
  assert.deepEqual([f.opens, f.closes, f.input.count, f.output.count, f.fuel], [1, 1, 2, 2, null])
  assert.deepEqual([bag.raw_iron, bag.iron_ingot, bag.coal], [2, 16, 0])
  return { ...r, f }
}

test('interrupted shipment waits for fuel then mines again despite four finished ingots', async t => {
  const r = await interruptedLoad(t)
  const { f, bag, iron, smelt, skills, G, bot } = r
  const trip = reloadShipment(r)
  assert.deepEqual([trip.stage, trip.cargo, trip.delivered], ['deliver', 4, 0])
  await skills.wait(20000)
  assert.equal(f.input, null)
  assert.equal(f.output.count, 4)
  assert.equal(smelt.need(), false)
  assert.equal(iron.need(), false)
  assert.ok(G.ironRoute.needsWood())
  bag.coal = 1
  assert.ok(smelt.need())
  assert.equal(await smelt.run(), false)
  assert.deepEqual([trip.stage, trip.cargo, trip.delivered, f.opens], ['prepare', 0, 0, 1])
  assert.ok(iron.need())
  // Simulate the descent to the registered bottom as on the first trip.
  bot.entity.position = new Vec3(0.5, 55, 0.5)
  assert.ok(await iron.run(), G.stepWhy)
  assert.deepEqual([trip.cargo, bag.raw_iron, f.output.count], [4, 6, 4])
  f.accessible = false
  assert.equal(await smelt.run(), false)
  assert.deepEqual([f.opens, f.output.count, bag.coal, trip.delivered], [2, 4, 1, 0])
  f.accessible = true
  const start = r.clock.now
  assert.ok(await smelt.run())
  assert.equal(r.clock.now - start, 40000)
  assert.deepEqual([bag.raw_iron, bag.iron_ingot, trip.delivered, trip.cargo], [2, 24, 4, 0])
  assert.equal(reloadShipment(r), undefined)
  assert.equal(G.mission.status().history.at(-1).status, 'done')
})

test('cancelled shipment leaves partial output and input in place across restart', async t => {
  const r = await interruptedLoad(t)
  assert.ok(r.G.mission.abort())
  assert.equal(reloadShipment(r), undefined)
  assert.equal(r.G.mission.status().history.at(-1).status, 'abandoned')
  assert.deepEqual([r.f.opens, r.f.input.count, r.f.output.count, r.bag.iron_ingot], [1, 2, 2, 16])
})

test('shipment cannot distinguish another identical partial load from its own', async t => {
  const r = await deliveryRig(t, { coal: 1 })
  const f = persistentFurnace(r)
  f.input = { name: 'raw_iron', count: 2 }
  f.output = { name: 'iron_ingot', count: 2 }
  assert.ok(await r.smelt.run())
  // Two old ingots are swept up, four cook, and two leftover ores return
  // to the bag. Net raw loss limits the receipt despite six ingots gained.
  assert.deepEqual([r.bag.raw_iron, r.bag.iron_ingot], [4, 22])
  assert.deepEqual([r.trip.delivered, r.trip.cargo], [2, 2])
  assert.deepEqual([f.input, f.output], [null, null])
})

test('ordinary shipment clears unrelated station stacks with no ownership check', async t => {
  const r = await deliveryRig(t, { coal: 1 })
  const f = persistentFurnace(r)
  f.input = { name: 'raw_copper', count: 2 }
  f.output = { name: 'copper_ingot', count: 3 }
  f.fuel = { name: 'charcoal', count: 1 }
  assert.ok(await r.smelt.run())
  const { bag, trip } = r
  assert.deepEqual([bag.raw_copper, bag.copper_ingot, bag.charcoal], [2, 3, 1])
  assert.deepEqual([bag.raw_iron, bag.iron_ingot, trip.delivered], [2, 20, 4])
})

test('shipment fuel batch requires both raw loss and ingot gain at home', async t => {
  const { trip, smelt, S, bot, bag } = await deliveryRig(t, { ...spareTools, coal: 1 })
  for (const [raw, ingots, away] of [[6, 20, false], [2, 16, false], [2, 20, true]]) {
    bag.raw_iron = 6
    bag.iron_ingot = 16
    S.smelt = async () => {
      bag.raw_iron = raw
      bag.iron_ingot = ingots
      if (away) bot.entity.position = new Vec3(20, 65, 0)
      return 4
    }
    assert.equal(await smelt.run(), false)
    assert.equal(trip.delivered, 0)
  }
})

test('interrupted extraction checkpoints inventory, return outranks mining even with spent supplies', async t => {
  const { G, iron, trip, smelt, M, S, dir } = expedition(t)
  M.LD.up = async () => { throw new Error('interrupted') }
  await assert.rejects(iron.run(), /interrupted/)
  G.mission.stepEnded('iron', 'aborted', 100)
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'autopilot-missions.json')))
  const Mi = require('../brain/autopilot/mission')
  const root = Mi.normalize(saved.missions[0]).mission
  assert.deepEqual(root.trip, trip)
  assert.equal(root.trip.stage, 'return')
  assert.equal(smelt.need(), false)
  S.freeSlots = () => 1
  assert.ok(iron.need())
  const hooks = { eligible: s => s === iron, info: () => ({}) }
  for (const id of ['eat', 'whimsy']) assert.equal(G.mission.steer({ id }, hooks).id, id)
  assert.equal(G.mission.steer({ id: 'storage' }, hooks), iron)
  M.LD.up = async () => true // false positive, still under the bed
  S.goals.GoalNear = require('mineflayer-pathfinder').goals.GoalNear
  S.goto = async () => ({ ok: true })
  assert.equal(await iron.run(), false)
  assert.equal(trip.stage, 'return')
  assert.equal(trip.delivered, 0)
})

test('injury on the walk back to the foot cancels the next branch and climbs without credit', async t => {
  const { M, iron, S, bot, trip, G } = expedition(t)
  S.hostilesNear = () => []
  let branches = 0
  M.tunnel = async (dir, len) => {
    branches++
    bot.entity.position = new Vec3(0.5, 55, 5.5)
    return { len, mined: 0, reason: 'length' }
  }
  const walk = S.goto
  S.goto = async (goal, opts) => {
    const result = await walk(goal, opts)
    bot.health = 11
    bot.food = 16
    S.foodPoints = () => 0
    return result
  }
  assert.equal(await iron.run(), 'retreated')
  assert.equal(branches, 1)
  assert.ok(G.ironRoute.atHome())
  assert.equal(trip.stage, 'prepare')
  assert.equal(trip.delivered, 0)
  assert.equal(iron.need(), false)
})

test('injured cargo survives interrupted ascent and only a verified smelt earns credit', async t => {
  const { M, iron, S, bot, trip, G, smelt, bag } = expedition(t)
  const up = M.LD.up
  M.LD.up = async () => { throw Object.assign(new Error('cancelled'), { name: 'AbortError' }) }
  M.tunnel = async (dir, len, opts) => {
    bot.health = 9.8
    bot.food = 17
    S.foodPoints = () => 0
    assert.ok(opts.stop())
    bag.raw_iron++
    opts.onPickup()
    return { len: 1, mined: 1, reason: 'injured' }
  }
  await assert.rejects(iron.run(), { name: 'AbortError' })
  assert.equal(trip.stage, 'return')
  assert.equal(trip.cargo, 1)
  assert.equal(trip.delivered, 0)
  assert.ok(iron.need())
  const hooks = { eligible: s => s === iron, info: () => ({}) }
  assert.equal(G.mission.steer({ id: 'eat' }, hooks).id, 'eat')
  M.tunnel = () => assert.fail('no new mining')
  M.LD.up = up
  assert.ok(await iron.run())
  assert.equal(trip.stage, 'deliver')
  assert.equal(trip.delivered, 0)
  S.smelt = async () => { bag.raw_iron--; bag.iron_ingot++; return 1 }
  assert.ok(await smelt.run())
  assert.equal(trip.delivered, 1)
  assert.equal(bag.raw_iron, 2)
})

test('unrelated underground start goes home first and short ladder craft never opens a shaft', async t => {
  const { G, M, S, iron, trip, bot } = expedition(t)
  S.goals.GoalNear = require('mineflayer-pathfinder').goals.GoalNear
  // Land beside the bed, not inside its collision box.
  S.goto = async goal => {
    bot.entity.position = new Vec3(1.5, 64, 0.5)
    assert.ok(goal.isEnd(bot.entity.position.floored()))
    return { ok: true }
  }
  G.state.mine = null
  M.LD.shafts = () => []
  S.logs = () => 30
  S.hazardNear = () => ({})
  M.LD.ensureLadders = async () => 0
  assert.equal(await iron.run(), false)
  assert.equal(bot.entity.position.y, 64)
  assert.match(G.stepWhy, /short of ladders/)
  assert.equal(trip.stage, 'prepare')
  assert.equal(G.state.mine, null)
})

test('an interrupted dig releases lighting and saves only the observed rung', async t => {
  const { M, S, bot, dispose } = rig({ ingots: 0, shield: true })
  t.after(dispose)
  const entry = new Vec3(7, 64, -2)
  const records = []
  M.LD.putShaft = sh => records.push(structuredClone(sh))
  S.count = () => 6
  S.goto = async () => { bot.entity.position = entry.offset(0.3, 0, 0.5) }
  const old = S.block
  let rung = null
  S.block = p => rung?.equals(p) ? { name: 'ladder', position: p, boundingBox: 'empty' } : old(p)
  S.digBlock = async b => {
    assert.equal(bot._ladderWork.x, entry.x)
    bot.entity.position.y = b.position.y
    return true
  }
  S.placeAgainst = async (block, face) => { rung = block.position.plus(face); return true }
  S.check = () => { if (rung) throw new Error('interrupted') }
  await assert.rejects(M.LD.dig(entry, 48, { expedition: true }), /interrupted/)
  assert.deepEqual(records.map(sh => sh.bottom), [[7, 63, -2]])
  assert.equal(records[0].digging, true)
  assert.equal(bot._ladderWork, undefined)
})

test('mission avoids protected ground, restocks, repairs a false placement and resumes a dropped rung before mining and smelting', async t => {
  const { G, iron, M, S, bot, dispose } = rig({ ingots: 0, shield: true })
  t.after(dispose)
  G.state.mine = null
  bot.entity.position = new Vec3(0.5, 64, 0.5)
  G.mission.optIn(true)
  assert.ok(G.mission.begin('iron-expedition', { target: 4 }).ok)
  const bag = { ladder: 0, raw_iron: 2, iron_ingot: 0 }
  const count = S.count, original = S.block, changes = new Map()
  S.count = k => bag[k] ?? count(k)
  let logs = 12, saved, attempts = 0, interrupt = true, climbs = 0, blocked = 0
  S.logs = () => logs
  S.craft = async (name, n) => {
    assert.equal(name, 'ladder')
    if (logs < 15) return false
    bag.ladder = n
    return true
  }
  S.block = p => changes.get(String(p)) || original(p)
  const set = (p, name) => changes.set(String(p), { name, position: p, boundingBox: 'empty', getProperties: () => ({ facing: 'west' }) })
  M.LD.shafts = () => saved ? [structuredClone(saved)] : []
  M.LD.putShaft = sh => {
    assert.equal(S.block(new Vec3(...sh.bottom)).name, 'ladder')
    saved = structuredClone(sh)
  }
  S.digBlock = async b => {
    assert.equal(S.isEstablished(b), false, 'protected home shell')
    assert.equal(b.position.y, bot.entity.position.y - 1)
    bot.entity.position = b.position.offset(0.25, 0, 0.5)
    set(b.position, 'air')
    if (interrupt && b.position.y === 60) {
      interrupt = false
      throw Object.assign(new Error('pause'), { name: 'AbortError' })
    }
    return true
  }
  M.LD.centre = async () => true
  S.placeAgainst = async (b, face, name) => {
    if (name !== 'ladder') return false
    if (++attempts === 1) return true // false acknowledgement
    if (attempts === 2) return false
    set(b.position.plus(face), 'ladder')
    bag.ladder--
    return true
  }
  S.hostilesNear = () => []
  S.hazardNear = p => {
    if (saved && p.z > saved.entry[2]) { blocked++; return { lava: true } }
    return {}
  }
  S.seen = (re, opts) => {
    assert.ok(opts.needSight)
    if (bot.entity.position.y > 54) return [] // more ore remains visible after four confirmed drops
    const p = new Vec3(...saved.bottom)
    return [p.offset(1, 0, 0), p.offset(0, -1, 0), p.offset(-2, 0, 0)].map(position => ({ name: 'iron_ore', position }))
  }
  S.clearCell = async p => { set(p, 'air'); return 'ok' }
  S.mine = async (b, opts) => {
    assert.equal(b.position.x, saved.entry[0] - 2)
    assert.equal(opts.escalate, false)
    assert.equal(bag.raw_iron, 2, 'do not keep digging after a useful shipment')
    bag.raw_iron += 4
    return true
  }
  S.pickup = async () => {}
  S.nearSpawner = () => false
  S.underground = () => false
  bot.lookAt = async p => { bot.entity.position = p.offset(0, -1.6, 0) }
  const mining = require('../brain/autopilot/mining')(S, { log() {} }, () => {})
  mining.st = G.state
  M.tunnel = mining.tunnel
  M.LD.up = async sh => {
    climbs++
    for (let y = sh.bottom[1]; y < sh.entry[1]; y++) assert.equal(S.block(new Vec3(sh.entry[0], y, sh.entry[2])).name, 'ladder')
    bot.entity.position = new Vec3(...sh.entry).offset(1, 0, 0)
    return true
  }
  assert.equal(await iron.run(), false)
  assert.equal(saved, undefined)
  assert.ok(G.steps.find(s => s.id === 'wood-stock').need(), '12 logs are enough for upkeep but not for the shaft')
  assert.equal(iron.need(), false)
  logs = 16
  assert.ok(iron.need())
  await assert.rejects(iron.run(), /pause/)
  assert.equal(saved.bottom[1], 61)
  assert.equal(bot._ladderWork, undefined)
  assert.equal(bot.entity.position.y, 60)
  assert.ok(await iron.run(), G.stepWhy)
  assert.equal(saved.bottom[1], 54)
  assert.equal(attempts, 12)
  assert.ok(blocked)
  assert.equal(climbs, 1)
  const trip = G.mission.shipment()
  assert.equal(trip.stage, 'deliver')
  assert.equal(trip.cargo, 4)
  S.smelt = async (input, n) => { bag[input] -= n; bag.iron_ingot += n; return n }
  assert.ok(await G.steps.find(s => s.id === 'iron-smelt').run())
  assert.equal(bag.raw_iron, 2)
  assert.equal(trip.delivered, 4)
})

test('site selection skips the home shell even with a full kit and no zone configured', async t => {
  const { G, iron, M, S, bot, dispose } = rig({ ingots: 0, shield: true })
  t.after(dispose)
  G.state.mine = null
  bot.entity.position = new Vec3(0.5, 64, 0.5)
  G.mission.optIn(true)
  assert.ok(G.mission.begin('iron-expedition').ok)
  S.count = () => 64
  S.hazardNear = () => ({})
  M.LD.shafts = () => []
  let selected
  M.LD.dig = async p => { selected = p; return null }
  assert.equal(await iron.run(), false)
  assert.ok(selected)
  assert.equal(S.isEstablished(S.block(selected.offset(0, -1, 0))), false)
  S.noDigAt = () => true
  selected = null
  assert.equal(await iron.run(), false)
  assert.equal(selected, null)
})

test('a first-drop interruption leaves a resumable surface datum and persistent placement refusal never authorizes another break', async t => {
  const { M, S, bot, dispose } = rig({ ingots: 0, shield: true })
  t.after(dispose)
  const entry = new Vec3(8, 64, 0), gap = entry.offset(0, -1, 0)
  let saved, digs = 0, attempts = 0
  M.LD.putShaft = sh => { saved = structuredClone(sh) }
  M.LD.centre = async () => true
  S.count = () => 12
  S.digBlock = async () => {
    digs++
    bot.entity.position = gap.offset(0.25, 0, 0.5)
    throw new Error('disconnected')
  }
  await assert.rejects(M.LD.dig(entry, 56, { expedition: true }), /disconnected/)
  assert.deepEqual(saved?.bottom, [8, 64, 0])
  assert.ok(saved.digging)
  assert.equal(saved.targetY, 56)
  const original = S.block
  S.block = p => gap.equals(p) ? { name: 'air', position: gap, boundingBox: 'empty' } : original(p)
  S.goto = async () => assert.fail('must secure the open gap in place')
  S.placeAgainst = async () => { attempts++; return true }
  assert.equal(await M.LD.dig(entry, 56, { expedition: true, into: saved }), null)
  assert.equal(attempts, 3)
  assert.equal(digs, 1)
  assert.equal(saved.bottom[1], 64)
  assert.equal(bot._ladderWork, undefined)
})

test('delivery missing fuel yields to wood, keeps survival and free time, then walks home before smelting', async t => {
  const { G, iron, trip, smelt, S, bot, bag } = expedition(t)
  assert.ok(await iron.run())
  S.fuelPlan = () => null
  const wood = G.steps.find(s => s.id === 'wood-stock')
  const hooks = { eligible: s => s === wood && s.need(), info: () => ({}) }
  assert.equal(smelt.need(), false)
  for (const id of ['eat', 'whimsy']) assert.equal(G.mission.steer({ id }, hooks).id, id)
  assert.equal(G.mission.steer({ id: 'storage' }, hooks), wood)
  bot.entity.position = new Vec3(20, 64, 0)
  S.fuelPlan = () => ({ name: 'oak_log', have: 4, per: 1.5 })
  S.smelt = async (name, n) => {
    assert.ok(G.ironRoute.atHome())
    bag.raw_iron -= n
    bag.iron_ingot += n
    return n
  }
  assert.ok(smelt.need())
  assert.ok(await smelt.run())
  assert.equal(trip.delivered, 4)
})

test('mid-climb gap retries only after an observed repair, never breaks a foreign light', async t => {
  const { M, iron, S, bot, trip, bag } = expedition(t)
  const gap = new Vec3(0, 60, 0), original = S.block
  let climbs = 0, placements = 0, cell = 'torch'
  bag.ladder = 3
  S.block = p => {
    if (p.x || p.z || p.y < 55 || p.y >= 65) return original(p)
    return { position: p, name: p.equals(gap) ? cell : 'ladder', boundingBox: 'empty' }
  }
  S.placedLog = { at: () => ({ by: 'neighbour' }) }
  S.canSee = () => true
  bot.dig = S.digBlock = async () => assert.fail('not ours')
  S.placeAgainst = async (b, face) => {
    assert.ok(b.position.plus(face).equals(gap))
    if (++placements === 2) cell = 'ladder'
    return true
  }
  M.LD.up = async () => {
    climbs++
    bot.entity.position = cell === 'ladder' ? new Vec3(1, 65, 0) : new Vec3(0.5, 58, 0.5)
    return cell === 'ladder'
  }
  assert.equal(await iron.run(), false)
  assert.equal(placements, 0)
  assert.equal(trip.stage, 'return')
  cell = 'air'
  assert.equal(await iron.run(), false)
  assert.equal(climbs, 2, 'no repeated climb on a false acknowledgement')
  assert.ok(await iron.run())
  assert.equal(climbs, 4)
  assert.equal(trip.stage, 'deliver')
  assert.equal(trip.cargo, 4)
})

test('two dry branches extend the same shaft and receipt includes only ore from the extension', async t => {
  const { M, iron, S, bot, trip, bag } = expedition(t)
  bag.ladder = 20
  bot.entity.position = new Vec3(0.5, 55, 0.5)
  S.hostilesNear = () => []
  const block = S.block
  S.block = p => p.equals(new Vec3(0, 55, 0)) ? { position: p, name: 'ladder' } : block(p)
  const headings = []
  M.tunnel = async (dir, len) => {
    headings.push(dir)
    bot.entity.position = new Vec3(0.5, 55, 0.5 + len)
    return { len, mined: 0, reason: 'length' }
  }
  M.LD.dig = async (p, target, opts) => {
    assert.equal(opts.into.id, 'shared')
    assert.equal(target, 47)
    assert.equal(opts.expedition, true)
    bag.raw_iron++
    bot.entity.position = new Vec3(0.5, target, 0.5)
    return { ...opts.into, bottom: [0, target, 0] }
  }
  assert.ok(await iron.run())
  assert.deepEqual(headings, [1, 2])
  assert.equal(trip.cargo, 1)
  assert.equal(trip.stage, 'deliver')
})

// #446. Real plan, ladder controls, registry checkpoints and shipment accounting.
// Only the horizontal walk, world ticks, inventory and branch yield are scripted.
function ledge(t) {
  const r = rig({ ingots: 0, shield: true })
  t.after(r.dispose)
  const { bot, S, M, G, clock } = r
  G.state.home = [5, 64, 3]
  G.mission.optIn(true)
  assert.ok(G.mission.begin('iron-expedition', { target: 16 }).ok)
  const bag = { ladder: 22, raw_iron: 2, iron_ingot: 0 }
  const count = S.count, block = S.block
  S.count = k => bag[k] ?? count(k)
  const shaft = { id: 'east', by: bot.username, entry: [10, 64, 3], bottom: [10, 32, 3], wall: [1, 0] }
  const sim = { shaft, jam: false, stuck: false, moves: 0, events: [], yield: 0 }
  M.LD.shafts = () => [structuredClone(sim.shaft)]
  M.LD.putShaft = sh => { sim.shaft = structuredClone(sh) }
  const column = new Map()
  for (let y = 32; y < 64; y++) column.set(y, 'ladder')
  S.block = p => p.x === 10 && p.z === 3 && column.has(p.y)
    ? { position: p, name: column.get(p.y), boundingBox: 'empty' } : block(p)
  S.seen = S.hostilesNear = () => []
  S.placedLog = { at: () => ({ by: bot.username }) }
  S.canSee = () => true
  S.digBlock = async b => {
    const y = b.position.y
    sim.events.push('dig ' + b.name + y)
    column.set(y, y === 28 && b.name === 'stone' ? 'torch' : 'air')
    if (b.name === 'stone') bot.entity.position.x = y === 27 ? 10.18 : 10.4 // overhang at the open branch
    return true
  }
  S.placeAgainst = async (wall, face, name) => {
    if (name !== 'ladder') return false
    const p = wall.position.plus(face)
    assert.equal(Math.floor(bot.entity.position.y), p.y)
    sim.events.push('place ' + p.y)
    column.set(p.y, name)
    bag.ladder--
    return true
  }
  bot.entity.position = new Vec3(10.4, 32, 3.5)
  let aim
  bot.lookAt = async p => { aim = p }
  bot.setControlState = (k, v) => { bot.controlState[k] = v }
  bot.clearControlStates = () => { bot.controlState = {} }
  function tick(ms) {
    clock.now += ms
    for (let i = 0; i < ms; i += 50) {
      const p = bot.entity.position, c = bot.controlState
      if (c.jump && c.forward) {
        p.y += 0.12
        if (p.y > 64.5) { p.x = 11.65; p.y = 64.55; bot.entity.onGround = true; return }
        continue
      }
      if (p.x > 11 && p.y > 64) p.y = 64
      if (c.forward) {
        sim.moves++
        if (p.x > 11) p.x = 10.5125 // standing on the east plate
        else if (!sim.stuck) p.x += Math.sign(aim.x - p.x) * Math.min(Math.abs(aim.x - p.x), 0.1)
      }
      if (c.sneak || p.x < 10.3 || p.x >= 10.5125 || (sim.jam && p.y === 28)) continue
      if (column.has(Math.floor(p.y - 0.001))) p.y = Math.max(Math.floor(p.y - 0.001), p.y - 0.15)
    }
  }
  const timer = global.setTimeout
  global.setTimeout = (fn, ms) => { tick(ms); fn() }
  t.after(() => { global.setTimeout = timer })
  S.wait = async ms => tick(ms)
  S.goto = async goal => {
    if (goal.y === 64) bot.entity.position = new Vec3(goal.x + 0.5, 64, goal.z + 0.5)
    return { ok: true }
  }
  M.tunnel = async (d, len, opts) => {
    sim.events.push('branch ' + Math.floor(bot.entity.position.y))
    if (sim.yield) { bag.raw_iron += sim.yield; opts.onPickup() }
    return { len, mined: sim.yield, reason: 'length' }
  }
  S.smelt = async (input, n) => { bag[input] -= n; bag.iron_ingot += n; return n }
  return { ...r, sim, bag, column, trip: G.mission.shipment(), smelt: G.steps.find(s => s.id === 'iron-smelt') }
}

for (const dropped of [true, false]) test('injury during a shaft break climbs from the last secure rung, dropped=' + dropped, async t => {
  const { iron, sim, S, bot, trip } = ledge(t)
  const dig = S.digBlock
  S.digBlock = async b => {
    const ok = await dig(b)
    if (dropped) bot.entity.position.y = 31
    bot.health = 11
    bot.food = 17
    S.foodPoints = () => 0
    return ok
  }
  assert.equal(await iron.run(), false)
  assert.deepEqual(sim.events.slice(2), dropped ? ['dig stone31', 'place 31'] : ['dig stone31'])
  assert.equal(sim.shaft.bottom[1], dropped ? 31 : 32)
  assert.equal(sim.shaft.digging, true)
  assert.equal(sim.shaft.targetY, 24)
  assert.equal(Math.floor(bot.entity.position.y), 64)
  assert.equal(trip.delivered, 0)
})

test('446: recover the opposite ledge after repairing Y28 without another break at Y27', async t => {
  const { iron, sim, G } = ledge(t)
  const ok = await iron.run()
  assert.deepEqual(sim.events.slice(-5), ['place 26', 'dig stone25', 'place 25', 'dig stone24', 'place 24'], G.stepWhy)
  assert.ok(ok)
  assert.equal(sim.shaft.bottom[1], 24)
  assert.equal(sim.events.filter(e => e === 'dig stone27').length, 1)
})

test('446: interrupted extension, surface re-entry and repair of the pending rung', async t => {
  const { iron, sim, G, bot } = ledge(t)
  sim.jam = true
  assert.equal(await iron.run(), false)
  assert.match(G.stepWhy, /extension interrupted: did not drop/)
  assert.deepEqual(sim.events.slice(-4), ['dig stone28', 'dig torch28', 'place 28', 'dig stone27'])
  assert.equal(sim.shaft.bottom[1], 28)
  assert.equal(Math.floor(bot.entity.position.y), 64)
  sim.jam = false
  sim.yield = 1
  const failures = []
  for (let i = 0; i < 2 && !await iron.run(); i++) failures.push(G.stepWhy)
  assert.deepEqual(failures, [])
  assert.ok(sim.events.includes('place 27') && sim.events.indexOf('place 27') < sim.events.indexOf('dig stone26'))
  assert.equal(sim.shaft.bottom[1], 24)
  assert.equal(sim.events.at(-1), 'branch 24')
})

test('446: stuck entry yields promptly and suppresses unchanged re-entry', async t => {
  const { iron, sim, bot, clock } = ledge(t)
  bot.entity.position = new Vec3(10.5125, 64, 3.5)
  sim.stuck = true
  const start = clock.now
  assert.equal(await iron.run(), false)
  assert.ok(clock.now - start < 6000)
  assert.equal(iron.need(), false)
  const moves = sim.moves
  assert.equal(await iron.run(), false)
  assert.equal(sim.moves, moves)
  assert.ok(!Object.values(bot.controlState).some(Boolean))
  assert.deepEqual(sim.events, [])
  clock.now += 180000
  assert.ok(iron.need())
})

test('446: a false walk success beside the foot cannot authorize extraction', async t => {
  const { iron, sim, bot, trip } = ledge(t)
  bot.entity.position = new Vec3(9.5, 32, 3.5)
  sim.yield = 1
  assert.equal(await iron.run(), false)
  assert.deepEqual(sim.events, [])
  assert.equal(trip.stage, 'descend')
})

test('446: second load through the entry plate retains the first receipt across checkpoint reloads', async t => {
  const { iron, sim, smelt, api, S, bag, G } = ledge(t)
  for (const n of [1, 3]) {
    sim.yield = n
    assert.ok(await iron.run(), G.stepWhy)
    assert.equal(G.mission.shipment().cargo, n)
    assert.ok(await smelt.run())
    G.mission = require('../brain/autopilot/missions')(G, S, api, () => {})
    G.mission.optIn(true)
    G.mission.init()
    assert.equal(G.mission.shipment().delivered, n === 1 ? 1 : 4)
    assert.equal(G.mission.shipment().cargo, 0)
    assert.equal(bag.raw_iron, 2)
  }
})

// The retained samples are rounded. Check the proposed contact points
// independently with Mineflayer's collision boxes, gravity and inertia.
for (const mode of ['delayed', 'approach', 'moving', 'drop', 'plate']) test('446: prismarine physics ' + mode + ' ' + (mode === 'drop' ? 'branch lip' : 'entry plate'), async t => {
  const { bot, S, M, clock, dispose } = rig({ ingots: 0, shield: true })
  t.after(dispose)
  const drop = mode === 'drop'
  const data = require('minecraft-data')(bot.version)
  const Block = require('prismarine-block')(bot.version)
  const { Physics, PlayerState } = require('prismarine-physics')
  const sh = { id: 'east', entry: [10, 64, 3], bottom: [10, 28, 3], wall: [1, 0], expedition: true }
  let open = false, placed = false
  const world = { getBlock(p) {
    const { x, y, z } = p.floored()
    let name = y >= 64 ? 'air' : 'stone'
    if (x === 10 && z === 3 && y < 64 && y >= 28) name = 'ladder'
    if (drop && x === 9 && z === 3 && (y === 28 || y === 29)) name = 'air'
    if (open && x === 10 && z === 3 && y === 27) name = placed ? 'ladder' : 'air'
    const type = data.blocksByName[name]
    const b = name === 'ladder' ? Block.fromProperties(type.id, { facing: 'west', waterlogged: false }, 0) : Block.fromStateId(type.defaultState, 0)
    b.position = p.floored()
    return b
  } }
  const physics = Physics(data, world)
  bot.entity.position = drop ? new Vec3(10.18, 28, 3.5) : new Vec3(10.514, 64, 3.5)
  Object.assign(bot.entity, { velocity: new Vec3(0, 0, 0), effects: {}, pitch: 0 })
  bot.inventory = { slots: [] }
  bot.lookAt = async p => { const d = p.minus(bot.entity.position); bot.entity.yaw = Math.atan2(-d.x, -d.z) }
  bot.setControlState = (k, v) => { bot.controlState[k] = v }
  bot.clearControlStates = () => { bot.controlState = {} }
  const tick = ms => {
    if (mode === 'delayed' && bot.controlState.forward) ms *= 2
    clock.now += ms
    for (let i = 0; i < ms; i += 50) physics.simulatePlayer(new PlayerState(bot, { forward: false, back: false, left: false, right: false, ...bot.controlState }), world).apply(bot)
  }
  const timer = global.setTimeout
  global.setTimeout = (fn, ms) => { tick(ms); fn() }
  t.after(() => { global.setTimeout = timer })
  S.wait = async ms => tick(ms)
  S.block = world.getBlock
  S.count = () => 1
  S.seen = () => []
  S.goto = async () => ({ ok: true })
  M.LD.putShaft = () => {}
  S.digBlock = async () => { open = true; tick(500); assert.equal(bot.entity.position.y, 28); return true }
  S.placeAgainst = async () => { placed = true; return true }
  if (drop) {
    await M.LD.dig(new Vec3(...sh.bottom), 27, { into: sh, expedition: true })
    assert.ok(placed, sh.end + String(bot.entity.position))
  } else {
    if (mode !== 'plate') {
      bot.entity.position = new Vec3(mode === 'delayed' ? 11.8 : 11.5, 64, 3.5)
      if (mode === 'moving') bot.entity.velocity.x = -0.12
      assert.ok(await M.LD.enterTop(sh, { expedition: true }))
    } else tick(500)
    assert.equal(bot.entity.position.y, 64)
    assert.ok(await M.LD.rideTo(sh, 28), String(bot.entity.position))
  }
  assert.deepEqual(bot.entity.position.floored(), new Vec3(10, drop ? 27 : 28, 3))
  assert.ok(!Object.values(bot.controlState).some(Boolean))
})

test('446: abort during a pulse releases controls and preserves the last rung', async t => {
  const { bot, S, iron, sim } = ledge(t)
  bot.entity.position = new Vec3(10.514, 64, 3.5)
  const wait = S.wait
  S.wait = async ms => {
    if (bot.controlState.forward) throw Object.assign(new Error('pause'), { name: 'AbortError' })
    await wait(ms)
  }
  await assert.rejects(iron.run(), /pause/)
  assert.ok(!Object.values(bot.controlState).some(Boolean))
  assert.equal(sim.shaft.bottom[1], 32)
  assert.deepEqual(sim.events, [])
})

test('446: no movement pulse over a newly unsafe landing', async t => {
  const { S, bot, M, sim, column } = ledge(t)
  bot.entity.position = new Vec3(10.18, 28, 3.5)
  sim.shaft.bottom[1] = 28
  column.set(28, 'ladder')
  const dig = S.digBlock, block = S.block
  S.digBlock = async b => {
    await dig(b)
    S.block = p => p.equals(new Vec3(10, 26, 3)) ? { name: 'magma_block', boundingBox: 'block', position: p } : block(p)
    return true
  }
  const sh = await M.LD.dig(new Vec3(10, 28, 3), 24, { expedition: true, into: sim.shaft })
  assert.equal(sh.end, 'did not drop')
  assert.equal(sh.bottom[1], 28)
  assert.equal(sim.moves, 0)
  assert.deepEqual(sim.events, ['dig stone27'])
})

for (const distinct of [true, false]) test('446: close spacing requires two newly exposed corridors, distinct=' + distinct, async t => {
  const { M, iron, S, bag, G } = expedition(t)
  bag.ladder = 20
  S.hostilesNear = () => []
  const headings = []
  M.tunnel = async (dir, len, opts) => {
    headings.push(dir)
    const b = { name: 'stone', position: new Vec3(distinct ? dir : 1, 55, 2) }
    opts.onView(b)
    opts.onView(b)
    opts.onView({ name: 'iron_ore', position: new Vec3(5, 56, 0) }, true)
    return { len, mined: 0, reason: 'length' }
  }
  let drop
  M.LD.dig = async (p, target, opts) => {
    drop = p.y - target
    assert.equal(opts.into.id, 'shared')
    return { ...opts.into, bottom: [0, target, 0] }
  }
  assert.ok(await iron.run())
  assert.deepEqual(headings, [1, 2])
  assert.equal(drop, distinct ? 4 : 8)
  assert.deepEqual(G.state.ironViews[0].views, ['1,55,2'])
  assert.deepEqual(G.state.ironViews[0].ores, ['5,56,0'])
})

test('446: prefer unworked rock without crossing the ladder wall or starting another branch with cargo', async t => {
  const { G, M, iron, bag } = expedition(t)
  const level = JSON.stringify(['shared', 0, 55, 0])
  G.state.ironViews = Array.from({ length: 24 }, () => ({ level, dir: 1, len: 12, views: [] }))
  G.state.mineDir = 3
  const dirs = []
  M.tunnel = async (dir, len, opts) => {
    dirs.push(dir)
    bag.raw_iron++
    opts.onPickup()
    return { len: 1, mined: 1, reason: 'stop' }
  }
  assert.ok(await iron.run())
  assert.deepEqual(dirs, [2])
  assert.equal(G.state.ironViews.length, 24)
  assert.equal(G.state.ironViews.at(-1).dir, 2)
})

for (const fresh of [true, false]) test('446: skip a cut recess even as a fallback, fresh heading=' + fresh, async t => {
  const { G, M, iron, bag } = expedition(t)
  const level = JSON.stringify(['shared', 0, 55, 0])
  G.state.mineDir = 3
  G.state.ironViews = [
    { level, dir: 1, len: 7, views: [], floor: [{ cut: true, back: false }] },
    { level, dir: 2, len: 12, views: [] },
    { level, dir: 3, len: fresh ? 0 : 12, views: [] }
  ]
  M.tunnel = async (dir, len, opts) => {
    assert.equal(dir, fresh ? 3 : 2)
    bag.raw_iron++
    opts.onPickup()
    return { len: 1, mined: 1, reason: 'stop' }
  }
  assert.ok(await iron.run())
})

function handoff(t) {
  const r = ledge(t)
  const { G, sim, api, bot } = r
  G.state.mine = { ...structuredClone(sim.shaft), ladder: true, shaft: sim.shaft.id, path: [] }
  fs.writeFileSync(api.statePath('goals.json'), JSON.stringify([['raw_iron', 8]]))
  r.pursue = G.steps.find(s => s.id === 'pursue')
  return r
}

test('446: pursue interruption hands the last verified ladder to iron', async t => {
  const { pursue, S, G, bot, iron, sim, column } = handoff(t)
  const place = S.placeAgainst
  S.placeAgainst = async (...args) => Math.floor(bot.entity.position.y) !== 29 && place(...args)
  assert.equal(await pursue.run(), false)
  assert.equal(sim.shaft.bottom[1], 30, G.stepWhy)
  assert.equal(sim.shaft.digging, true)
  assert.equal(bot._ladderWork, undefined)
  assert.equal(column.get(29), 'air')
  S.placeAgainst = place
  sim.yield = 1
  assert.ok(await iron.run(), G.stepWhy)
  assert.ok(sim.events.indexOf('place 29') >= 0)
  assert.equal(sim.events.filter(e => e === 'dig stone29').length, 1)
  assert.equal(sim.events.at(-1), 'branch 29')
  assert.equal(G.state.ironAccess.at(-1).cachedY, 32)
  assert.equal(G.state.ironAccess.at(-1).registered, 30)
})

test('446: pursue abort in the first break persists the pending rung before any placement', async t => {
  const { pursue, S, iron, sim, bot, column, G } = handoff(t)
  const dig = S.digBlock
  S.digBlock = async b => {
    assert.equal(bot._ladderWork.x, b.position.x)
    await dig(b)
    bot.entity.position.y = b.position.y
    throw new Error('interrupted')
  }
  await assert.rejects(pursue.run(), /interrupted/)
  assert.equal(bot._ladderWork, undefined)
  assert.equal(sim.shaft.digging, true)
  assert.equal(sim.shaft.targetY, 31)
  assert.equal(sim.shaft.bottom[1], 32)
  S.digBlock = dig
  sim.yield = 1
  assert.ok(await iron.run(), G.stepWhy)
  assert.equal(column.get(31), 'ladder')
  assert.deepEqual(sim.events.slice(0, 3), ['dig stone31', 'place 31', 'branch 31'])
})

for (const obstacle of ['own', 'foreign torch', 'foreign shaft', 'water', 'missing rung', 'unrelated']) {
  test('446: legacy failed hang requires matching owner, rung and landing: ' + obstacle, async t => {
    const { iron, S, bot, sim, column, G } = handoff(t)
    sim.shaft.end = obstacle === 'unrelated' ? 'target' : 'ladder would not hang at y31'
    sim.yield = 1
    bot.entity.position.y = 31
    column.set(31, 'torch')
    if (obstacle === 'foreign torch') S.placedLog.at = () => ({ by: 'other' })
    if (obstacle === 'foreign shaft') sim.shaft.by = 'other'
    if (obstacle === 'water') S.isWaterish = b => b.position.y === 30
    if (obstacle === 'missing rung') column.set(32, 'air')
    assert.equal(await iron.run(), obstacle === 'own', G.stepWhy)
    if (obstacle === 'own') assert.deepEqual(sim.events.slice(0, 3), ['dig torch31', 'place 31', 'branch 31'])
    else assert.ok(!sim.events.some(e => /branch|dig torch31|place 31/.test(e)))
  })
}

test('446: pursue leaves another player’s pending shaft untouched', async t => {
  const { pursue, sim } = handoff(t)
  sim.shaft.by = 'other'
  sim.shaft.digging = true
  assert.equal(await pursue.run(), false)
  assert.deepEqual(sim.events, [])
})

test('446: completed pursue extension feeds iron the observed new foot without credit for prior ore', async t => {
  const { pursue, iron, G, sim, bag, trip } = handoff(t)
  await pursue.run()
  assert.equal(sim.shaft.digging, false)
  assert.equal(sim.shaft.bottom[1], 16)
  assert.equal(G.state.mine.bottom[1], 16)
  bag.raw_iron += 2
  sim.yield = 1
  assert.ok(await iron.run(), G.stepWhy)
  assert.equal(sim.events.at(-1), 'branch 16')
  assert.equal(trip.cargo, 1)
  assert.equal(trip.stage, 'deliver')
})

// Same registered foot and two dry walks. Only the previous pickup and
// the opt-in differ. Movement and the observation stream are scripted.
function searchRig(t, enabled = true) {
  const r = expedition(t)
  const old = process.env.AUTOPILOT_IRON_SEARCH
  process.env.AUTOPILOT_IRON_SEARCH = enabled ? '1' : '0'
  t.after(() => {
    if (old == null) delete process.env.AUTOPILOT_IRON_SEARCH
    else process.env.AUTOPILOT_IRON_SEARCH = old
  })
  const { G, S, bag, M, bot } = r
  const shaft = M.LD.shafts()[0]
  bag.ladder = 12
  S.hostilesNear = () => []
  const walks = [], drops = []
  M.tunnel = async (dir, len, opts) => {
    assert.ok(M.LD.inColumn(shaft))
    assert.equal(opts.stop(), false)
    walks.push([dir, len])
    const [dx, dz] = [[1, 0], [0, 1], [-1, 0], [0, -1]][dir]
    for (let i = 1; i <= len; i++) {
      opts.onView({ name: 'stone', position: new Vec3(i * dx, 57, i * dz) })
    }
    bot.entity.position = new Vec3(0.5 + dx * len, 55, 0.5 + dz * len)
    return { len, mined: 0, reason: 'length' }
  }
  M.LD.dig = async (p, target, opts) => {
    assert.equal(opts.into.id, shaft.id)
    drops.push(target)
    shaft.bottom = [0, target, 0]
    bot.entity.position = new Vec3(0.5, target, 0.5)
    return shaft
  }
  G.state.ironViews = [{ level: JSON.stringify(['shared', 0, 55, 0]), dir: 3, len: 4,
    reason: 'stop', views: ['1,55,-4'], ores: ['1,55,-4'], at: Date.now(), y: 55, pickup: 1 }]
  return { ...r, walks, drops, shaft }
}

for (const enabled of [false, true]) test('446: two misses after pickup, adaptive=' + enabled, async t => {
  const { iron, G, walks, drops, trip } = searchRig(t, enabled)
  assert.ok(await iron.run())
  assert.deepEqual(walks, enabled ? [[1, 20], [2, 20]] : [[1, 12], [2, 12]])
  assert.deepEqual(drops, enabled ? [] : [51])
  if (enabled) {
    assert.equal(G.state.ironViews.at(-1).novel, 20)
    assert.equal(G.state.mineEmpty, 0)
    assert.ok(await iron.run())
    assert.deepEqual(walks.at(-1), [3, 20])
    assert.deepEqual(drops, [51])
  }
  assert.equal(trip.delivered, 0)
})

test('446: dry samples without a pickup still explore deeper', async t => {
  const { G, iron, walks, drops } = searchRig(t)
  G.state.ironViews[0].pickup = 0
  assert.ok(await iron.run())
  assert.deepEqual(walks, [[1, 12], [2, 12]])
  assert.deepEqual(drops, [51])
})

test('446: reload observed pickup, blocked return stays return and blocks new mining', async t => {
  const { G, iron, bag, M, trip, dir, S } = searchRig(t)
  G.state.ironViews = []
  M.tunnel = async (d, len, opts) => {
    assert.equal(len, 12)
    opts.onView({ name: 'iron_ore', position: new Vec3(1, 55, 1) }, true)
    bag.raw_iron++
    opts.onPickup()
    return { len: 1, mined: 1, reason: 'stop' }
  }
  M.LD.up = M.LD.repair = async () => false
  assert.equal(await iron.run(), false)
  assert.equal(trip.stage, 'return')
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'autopilot-state.json')))
  assert.equal(saved.ironViews[0].pickup, 1)
  assert.equal(require('../brain/autopilot/iron-search').choose({
    history: saved.ironViews, headings: [1, 2, 3], shaft: M.LD.shafts()[0],
    now: Date.now(), remaining: 300000, ladders: 8
  }).length, 20)
  M.tunnel = () => assert.fail('never mine during blocked return')
  S.freeSlots = () => 1
  assert.equal(await iron.run(), false)
  assert.equal(trip.delivered, 0)
})

test('446: opposite vertical distributions, stale sites, diminishing returns, supply and time cost', () => {
  const { choose } = require('../brain/autopilot/iron-search')
  const now = 2000000
  const row = (y, pickup, at = now) => ({ level: JSON.stringify(['mine', -5, y, 6]), y, at,
    dir: 1, len: 12, novel: 45, reason: pickup ? 'stop' : 'length', pickup, ores: pickup ? ['-4,' + y + ',6'] : [] })
  const rank = (y, history, opts = {}) => choose({ shaft: { id: 'mine', bottom: [-5, y, 6], entry: [-5, 75, 6] },
    history, now, headings: [1, 2, 3], ladders: 8, remaining: 300000, ...opts })
  for (const [rich, poor] of [[60, 28], [28, 60]]) {
    const history = [row(rich, 2), row(poor, 0)]
    assert.equal(rank(rich, history).length, 20)
    assert.equal(rank(poor, history).length, 12)
    assert.equal(rank(rich - 4, history).stay, true)
    assert.equal(rank(rich, history, { remaining: 150000 }).length, 12)
    assert.equal(rank(rich, [row(rich, 2, 0)]).support, 0)
    assert.equal(rank(rich, [{ ...row(rich, 2), level: 'another' }]).support, 0)
    assert.ok(rank(rich, [...history, row(rich, 0)]).value < rank(rich, history).value)
    assert.equal(rank(poor, history, { ladders: 2 }).stay, true)
    assert.equal(rank(rich, [{ ...row(rich, 2), floor: [{ cut: true }] }], { headings: [1] }).dir, undefined)
  }
})


test('446: changed registry and blocked walk cannot start an extension', async t => {
  const { G, S, M, iron, walks, drops, trip, shaft } = searchRig(t)
  G.state.ironViews = []
  const go = S.goto
  S.goto = async (goal, opts) => {
    if (walks.length < 2) return go(goal, opts)
    assert.equal(opts.dig, false)
    assert.equal(opts.escalate, false)
    return { ok: false }
  }
  assert.equal(await iron.run(), false)
  assert.deepEqual(drops, [])
  assert.equal(trip.delivered, 0)
  S.goto = go
  M.LD.dig = () => assert.fail('pending shaft cannot be extended')
  shaft.digging = true
  shaft.by = 'someone-else'
  assert.equal(await iron.run(), false)
  assert.equal(walks.length, 2)
})

test('446: repeated exposed faces add no dry evidence, lower return cost favours local search', () => {
  const { choose } = require('../brain/autopilot/iron-search')
  const sample = { y: 40, at: 100, level: JSON.stringify(['mine', 0, 40, 0]), dir: 1, len: 12, reason: 'length', novel: 0 }
  const rank = top => choose({ shaft: { id: 'mine', bottom: [0, 40, 0], entry: [0, top, 0] },
    history: [sample], now: 101, headings: [1, 2, 3], ladders: 8, remaining: 300000 })
  assert.equal(rank(60).dry, 0)
  assert.ok(rank(60).value > rank(85).value)
  assert.equal(rank(60).dir, 2)
})

const revisit = require('../brain/autopilot/iron-revisit')
function productive(y, n = 4, pickup = 1) {
  const face = [1, y, n].join(',')
  return { level: JSON.stringify(['shared', 0, y, 0]), dir: 1, y, len: n,
    at: Date.now(), reason: 'stop', pickup, ores: [[-1, y, n].join(',')], views: [face] }
}

test('revisit ranks swapped yields, charges both prefix walks and rejects stale or unsafe lines', () => {
  const shaft = { id: 'shared', bottom: [0, 35, 0], entry: [0, 65, 0], wall: [1, 0] }
  const pick = (h, log = []) => revisit.choose(shaft, h, log, Date.now())
  for (const y of [39, 43]) {
    assert.equal(pick([39, 43].map(h => productive(h, 4, h === y ? 2 : 0))).y, y)
  }
  assert.equal(pick([productive(39, 12), productive(43, 4)]).y, 43)
  assert.equal(pick([{ ...productive(39), ores: ['1,39,4'] }]), undefined)
  for (const change of [{ pickup: 0 }, { ores: [] }, { views: [] }, { at: Date.now() - 1800001 },
    { at: Date.now() + 10000 }, { reason: 'stuck' }, { floor: [{ cut: true }] }, { level: 'another' }]) {
    assert.equal(pick([{ ...productive(39), ...change }]), undefined)
  }
  assert.equal(pick([productive(39), { ...productive(39), reason: 'water' }]), undefined)
  assert.equal(pick([productive(39)], [{ id: 'shared', bottom: 35 }]), undefined)
  assert.equal(pick([productive(39)], Array(4).fill({ id: 'shared' })), undefined)
})

function revisitRig(t) {
  const r = searchRig(t)
  const { shaft, bot, G, S, M, bag } = r
  const prev = process.env.AUTOPILOT_IRON_REVISIT
  process.env.AUTOPILOT_IRON_REVISIT = '1'
  t.after(() => {
    if (prev == null) delete process.env.AUTOPILOT_IRON_REVISIT
    else process.env.AUTOPILOT_IRON_REVISIT = prev
  })
  shaft.by = bot.username
  G.state.ironViews = [productive(59)]
  const cells = new Map(), digs = []
  const set = (x, y, z, name) => cells.set(key(x, y, z), name)
  for (let y = 55; y < 65; y++) { set(0, y, 0, 'ladder'); set(1, y, 0, 'stone') }
  for (let i = 1; i <= 4; i++) for (const y of [59, 60]) set(0, y, i, 'air')
  const orig = S.block
  S.block = p => {
    const name = cells.get(key(p.x, p.y, p.z))
    if (!name) return orig(p)
    return { name, position: p, boundingBox: /air|ladder/.test(name) ? 'empty' : 'block' }
  }
  S.stepDeadline = Date.now() + 600000
  S.hazardNear = () => ({})
  S.inZone = S.canSee = S.inReach = S.canHarvest = () => true
  S.placedLog = { at: () => null }
  M.LD.rooms = () => []
  const realRide = M.LD.rideTo
  M.LD.rideTo = async (sh, y) => {
    assert.deepEqual(sh.bottom, [0, 55, 0])
    bot.entity.position = new Vec3(0.5, y, 0.5)
    return true
  }
  M.torch = async () => {}
  S.wait = async ms => {
    if (ms === 50) bot.entity.position = new Vec3(0.5, 59, M.LD.inColumn(shaft) ? 1.5 : 0.5)
  }
  S.digBlock = async (b, { beforeDig }) => {
    assert.ok(beforeDig())
    assert.ok(bot.entity.onGround && !M.LD.inColumn(shaft))
    digs.push(b.position.toArray())
    if (b.name === 'iron_ore') bag.raw_iron++
    set(...b.position.toArray(), 'air')
    return true
  }
  return { ...r, set, digs, realRide }
}

test('revisit enters fresh rock only on a real landing, keeps the bottom and requires a home receipt', async t => {
  const { G, iron, set, digs, shaft, trip, S, bag, smelt, walks } = revisitRig(t)
  set(1, 59, 5, 'iron_ore')
  assert.ok(await iron.run(), G.stepWhy)
  assert.deepEqual(walks, [])
  assert.deepEqual(digs, [[1, 60, 4], [1, 59, 4], [1, 59, 5]])
  assert.deepEqual(G.state.mine.bottom, [0, 55, 0])
  assert.deepEqual(shaft.bottom, G.state.mine.bottom)
  assert.equal(G.state.ironRevisits[0].stage, 'home')
  assert.equal(trip.delivered, 0)
  assert.equal(trip.cargo, 1)
  S.smelt = async () => 1
  assert.equal(await smelt.run(), false)
  S.smelt = async () => { bag.raw_iron--; bag.iron_ingot++; return 1 }
  assert.ok(await smelt.run())
  assert.equal(trip.delivered, 1)
})

test('dry revisit walks back to the real foot and stays spent after reload', async t => {
  const { G, iron, dir, bot, shaft, trip } = revisitRig(t)
  assert.ok(await iron.run(), G.stepWhy)
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'autopilot-state.json')))
  assert.equal(saved.ironRevisits[0].len, 12)
  assert.equal(saved.ironRevisits[0].stage, 'bottom')
  assert.deepEqual(bot.entity.position.floored().toArray(), shaft.bottom)
  assert.equal(revisit.choose(shaft, saved.ironViews, saved.ironRevisits, Date.now()), undefined)
  assert.equal(G.state.mineEmpty || 0, 0)
  assert.equal(trip.delivered, 0)
})

for (const mode of ['missing landing', 'broken prefix', 'missing rung', 'liquid', 'private', 'owner', 'late']) {
  test('revisit falls back at bottom without moving for ' + mode, async t => {
    const { iron, S, M, set, shaft, digs, walks } = revisitRig(t)
    if (mode === 'missing landing') set(0, 58, 1, 'air')
    if (mode === 'broken prefix') set(0, 60, 3, 'stone')
    if (mode === 'missing rung') set(0, 61, 0, 'air')
    if (mode === 'liquid') S.hazardNear = p => ({ water: p.z === 2 })
    if (mode === 'private') M.LD.rooms = () => [{ box: { x0: 0, x1: 2, y0: 58, y1: 60, z0: 2, z1: 5 } }]
    if (mode === 'owner') shaft.by = 'other'
    if (mode === 'late') S.stepDeadline = Date.now() + 160000
    M.LD.rideTo = () => assert.fail('must not climb')
    await iron.run()
    assert.ok(walks.length)
    assert.deepEqual(digs, [])
  })
}

test('stuck on a suspended rung never digs, retries, or fabricates a return', async t => {
  const { iron, S, digs, G, trip } = revisitRig(t)
  S.wait = async () => {}
  assert.equal(await iron.run(), false)
  assert.equal(G.state.ironRevisits[0].reason, 'landing')
  assert.deepEqual(digs, [])
  assert.equal(trip.delivered, 0)
})

test('abort during crossing releases controls and persists the attempt', async t => {
  const { iron, S, bot, digs, dir } = revisitRig(t)
  let released = false
  bot.clearControlStates = () => { released = true }
  S.wait = async () => { throw new Error('abort crossing') }
  await assert.rejects(iron.run(), /abort crossing/)
  assert.ok(released)
  assert.deepEqual(digs, [])
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'autopilot-state.json'))).ironRevisits[0].stage, 'climb')
})

for (const dir of [1, 2, 3]) test('revisit physically steps off and back onto a ladder, heading ' + dir, async t => {
  const { bot, S, M, G, clock, iron, shaft, set, realRide } = revisitRig(t)
  const [dx, dz] = [[1, 0], [0, 1], [-1, 0], [0, -1]][dir]
  const face = [dx * 4 + dz, 59, dz * 4 + dx].join(',')
  G.state.ironViews = [{ ...productive(59), dir, views: [face], ores: [[dx * 4, 61, dz * 4].join(',')] }]
  for (let i = 1; i <= 4; i++) for (const y of [59, 60]) set(i * dx, y, i * dz, 'air')
  const data = require('minecraft-data')(bot.version)
  const Block = require('prismarine-block')(bot.version)
  const { Physics, PlayerState } = require('prismarine-physics')
  const block = S.block
  const world = { getBlock(p) {
    const name = block(p.floored()).name
    const type = data.blocksByName[name]
    const b = name === 'ladder' ? Block.fromProperties(type.id, { facing: 'west', waterlogged: false }, 0) : Block.fromStateId(type.defaultState, 0)
    b.position = p.floored()
    return b
  } }
  const physics = Physics(data, world)
  Object.assign(bot.entity, { velocity: new Vec3(0, 0, 0), effects: {}, pitch: 0 })
  bot.inventory = { slots: [] }
  bot.lookAt = async p => { const d = p.minus(bot.entity.position); bot.entity.yaw = Math.atan2(-d.x, -d.z) }
  bot.setControlState = (k, v) => { bot.controlState[k] = v }
  bot.clearControlStates = () => { bot.controlState = {} }
  const tick = ms => {
    clock.now += ms
    for (let i = 0; i < ms; i += 50) physics.simulatePlayer(new PlayerState(bot, { forward: false, back: false, left: false, right: false, ...bot.controlState }), world).apply(bot)
  }
  const timer = global.setTimeout
  global.setTimeout = (fn, ms) => { tick(ms); fn() }
  t.after(() => { global.setTimeout = timer })
  S.wait = async ms => tick(ms)
  S.block = world.getBlock
  M.LD.rideTo = realRide
  M.LD.repair = M.LD.enterColumn = () => assert.fail('side trips cannot excavate or repair access')
  const go = S.goto
  S.goto = async goal => { bot.entity.velocity = new Vec3(0, 0, 0); return go(goal) }
  S.digBlock = async () => false
  await iron.run()
  const a = G.state.ironRevisits[0]
  assert.equal(a.stage, 'bottom', JSON.stringify([a, bot.entity.position]))
  assert.equal(a.walked, 4)
  assert.deepEqual(bot.entity.position.floored().toArray(), shaft.bottom)
  assert.ok(!Object.values(bot.controlState).some(Boolean))
})

test('revisit loaded return after restart refuses a broken path and recovers without cutting again', async t => {
  const { G, S, iron, digs, set, dir, trip, smelt, bag, api } = revisitRig(t)
  set(1, 59, 5, 'iron_ore')
  const go = S.goto
  S.goto = async goal => {
    if (trip.cargo) throw new Error('interrupted loaded')
    return go(goal)
  }
  await assert.rejects(iron.run(), /interrupted loaded/)
  assert.equal(trip.cargo, 1)
  assert.equal(trip.delivered, 0)
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'autopilot-state.json')))
  G.state.ironRevisits = saved.ironRevisits
  G.mission = require('../brain/autopilot/missions')(G, S, api, () => {})
  G.mission.optIn(true)
  G.mission.init()
  S.goto = go
  set(0, 58, 2, 'air')
  assert.equal(await iron.run(), false)
  assert.equal(G.mission.shipment().stage, 'return')
  assert.equal(smelt.need(), false)
  set(0, 58, 2, 'stone')
  assert.ok(await iron.run(), G.stepWhy)
  assert.equal(G.mission.shipment().stage, 'deliver')
  assert.equal(digs.length, 3)
  S.smelt = async () => { bag.raw_iron--; bag.iron_ingot++; return 1 }
  assert.ok(await smelt.run())
  assert.equal(G.mission.shipment().delivered, 1)
})

for (const condition of ['changed owner', 'lost footing', 'blocked', 'wrong arrival', 'protected', 'spent pick', 'danger']) {
  test('revisit rechecks the actual fork before cutting when ' + condition, async t => {
    const { S, G, iron, digs, shaft, set, bot, trip } = revisitRig(t)
    const go = S.goto
    S.goto = async goal => {
      if (goal.z !== 4) return go(goal)
      if (condition === 'wrong arrival') return { ok: true }
      if (condition === 'changed owner') shaft.by = 'somebody'
      if (condition === 'lost footing') set(0, 58, 1, 'air')
      if (condition === 'blocked') set(1, 59, 4, 'air')
      if (condition === 'protected') S.placedLog.at = () => ({ by: 'other' })
      if (condition === 'spent pick') S.toolTier = () => 0
      if (condition === 'danger') bot.health = 8
      return go(goal)
    }
    assert.equal(await iron.run(), false)
    assert.deepEqual(digs, [])
    assert.equal(trip.delivered, 0)
    assert.equal(G.state.ironRevisits.length, 1)
    assert.deepEqual(G.state.mine.bottom, [0, 55, 0])
  })
}

test('revisit opt-out leaves the original bottom planner in control', async t => {
  const { G, iron, walks, M } = revisitRig(t)
  delete process.env.AUTOPILOT_IRON_REVISIT
  M.LD.rideTo = () => assert.fail('unexpected revisit')
  await iron.run()
  assert.ok(walks.length)
  assert.equal(G.state.ironRevisits, undefined)
})

test('revisit climb propagates an interrupt without repair or held keys', async t => {
  const { S, bot, shaft, realRide, M } = revisitRig(t)
  M.LD.repair = M.LD.enterColumn = () => assert.fail('no new access')
  bot.setControlState = (k, v) => { bot.controlState[k] = v }
  bot.clearControlStates = () => { bot.controlState = {} }
  S.check = () => { throw new Error('climb interrupted') }
  await assert.rejects(realRide(shaft, 59, 15000, { existingOnly: true }), /climb interrupted/)
  assert.deepEqual(bot.controlState, {})
})

// Real inventory counts, contract, recipe selection, recursive crafting and
// expedition steps. Only the world, timber pickups and recipe clicks are fake.
function ladderPrep(t, supplies) {
  const { G, S, M, bot, iron, api, dispose, clock } = rig({ ingots: 0, shield: true })
  t.after(dispose)
  bot.entity.position = new Vec3(0.5, 64, 0.5)
  bot.entity.height = 1.8
  G.state.mine = null
  M.LD.shafts = () => []
  M.LD.dig = async () => { throw Error('ready to dig') }
  S.hazardNear = () => ({})
  const data = require('minecraft-data')(bot.version)
  const { Recipe } = require('prismarine-recipe')(data)
  const bag = { torch: 32, iron_pickaxe: 2, bread: 4, ...supplies }
  const have = id => bag[data.items[id].name] || 0
  bot.inventory = {
    items: () => Object.entries(bag).filter(([, count]) => count).map(([name, count]) => ({ name, count, type: data.itemsByName[name].id })),
    count: have, emptySlotCount: () => 20, slots: []
  }
  bot.recipesAll = id => Recipe.find(id, null)
  const enough = (r, n) => r.delta.every(d => have(d.id) + n * d.count >= 0)
  bot.recipesFor = id => bot.recipesAll(id).filter(r => enough(r, 1))
  bot.craft = async (r, n) => {
    if (!enough(r, n)) throw Error('missing ingredient')
    for (const d of r.delta) bag[data.items[d.id].name] = have(d.id) + n * d.count
  }
  bot.equip = bot.clickWindow = async () => {}
  const skills = require('../brain/autopilot/skills')({ bot, api, log() {} })
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
  skills.resyncInventory = skills.wait = async () => {}
  skills.tableNear = skills.ensureTable = () => ({ position: new Vec3(1, 64, 0) })
  for (const k of ['count', 'items', 'logs', 'planks', 'craft', 'consts']) S[k] = skills[k]
  G.mission.optIn(true)
  assert.ok(G.mission.begin('iron-expedition', { target: 16 }).ok)
  return { G, S, M, bag, iron, skills, bot, clock, wood: G.steps.find(s => s.id === 'wood-stock') }
}

test('prepare a new shaft from a short bag', async t => {
  const { iron, G, S, wood, bag } = ladderPrep(t, { ladder: 3, oak_log: 2 })
  S.chopTree = async want => { bag.oak_log += want; return want }
  assert.equal(iron.need(), false)
  assert.ok(wood.need())
  assert.equal(G.pick()?.id, 'wood-stock')
  assert.ok(await wood.run())
  assert.ok(iron.need())
  await assert.rejects(iron.run(), /ready to dig/)
  assert.equal(bag.ladder, 51)
})

test('prepare a new shaft with many small timber stacks', async t => {
  const { iron, bag } = ladderPrep(t, { ladder: 6, oak_log: 3, birch_log: 2, jungle_log: 2,
    spruce_log: 2, cherry_log: 2, acacia_log: 2, mangrove_log: 1 })
  assert.ok(iron.need())
  await assert.rejects(iron.run(), /ready to dig/)
  assert.equal(bag.ladder, 51)
})

test('normal wood reserve is short for a new shaft, never for a registered finished shaft', t => {
  const { M, iron, wood, bag } = ladderPrep(t, { ladder: 3, oak_log: 12 })
  assert.equal(iron.need(), false)
  assert.ok(wood.need())
  bag.stick = 16
  assert.ok(iron.need())
  bag.stick = 0
  M.LD.shafts = () => [{ entry: [7, 64, 0], bottom: [7, 48, 0] }]
  assert.ok(iron.need())
  assert.equal(wood.need(), false)
})

test('a rejected craft still fails preparation and an interruption propagates', async t => {
  const { G, S, iron } = ladderPrep(t, { ladder: 3, oak_log: 14 })
  assert.ok(iron.need())
  S.bot.craft = async () => { throw Error('click refused') }
  assert.equal(await iron.run(), false)
  assert.equal(G.stepWhy, 'short of ladders 3/50')
  assert.equal(G.mission.shipment().stage, 'prepare')
  S.check = () => { throw Object.assign(Error('stop'), { name: 'AbortError' }) }
  await assert.rejects(iron.run(), { name: 'AbortError' })
  assert.equal(G.state.mine, null)
})

test('a partial timber pickup keeps the new shaft pending without charging a failed iron start', async t => {
  const { G, S, iron, wood, bag } = ladderPrep(t, { ladder: 3, oak_log: 2 })
  const before = JSON.stringify(G.mission.shipment())
  S.chopTree = async () => { bag.oak_log++; return 1 }
  assert.ok(await wood.run())
  assert.equal(bag.oak_log, 3)
  assert.equal(iron.need(), false)
  assert.equal(wood.need(), true)
  assert.equal(JSON.stringify(G.mission.shipment()), before)
  assert.equal(G.state.mine, null)
  assert.equal(bag.ladder, 3)
})

test('torch reserve keeps the repeat shipment on iron-smelt', async t => {
  const prep = ladderPrep(t, { torch: 8, coal: 5, stick: 8, raw_iron: 2, cobblestone: 64, furnace: 1, stone_axe: 1, stone_sword: 1 })
  const { G, S, skills, bag, iron } = prep
  G.state.mine = { ladder: true }
  S.fuelPlan = skills.fuelPlan
  const route = G.ironRoute, trip = route.trip()
  S.has = skills.has
  trip.delivered = 4
  G.state.restockAt = Date.now() + 60000
  let crafts = 0
  const craft = S.craft
  S.craft = (...args) => { crafts++; return craft(...args) }
  const step = G.pick()
  assert.equal(step?.id, 'torches')
  assert.ok(await step.run())
  assert.ok(iron.need())
  trip.baseline = bag.raw_iron
  route.mark(trip, 'extract', 'repeat trip')
  bag.raw_iron += 4
  route.pickup(trip)
  assert.ok(await route.exit(trip))
  const next = G.pick()
  let failedWood = 0
  if (next?.id === 'wood-stock' && !await next.run()) failedWood++
  assert.deepEqual([crafts, bag.torch, bag.coal, next?.id, failedWood], [4, 24, 1, 'iron-smelt', 0])
  const furnace = persistentFurnace(prep)
  skills.ensureFurnace = async () => ({ name: 'furnace' })
  S.smelt = skills.smelt
  assert.ok(await next.run())
  assert.deepEqual([furnace.opens, bag.coal, bag.iron_ingot], [1, 0, 4])
  assert.deepEqual([trip.delivered, trip.cargo, bag.raw_iron], [8, 0, 2])
})

for (const [label, stock, expected] of [
  ['below 24, lighting comes first', { torch: 7, coal: 5 }, [27, 0]],
  ['split fuels, keep one total', { torch: 8, coal: 2, charcoal: 3 }, [24, 1]],
  ['charcoal only', { torch: 20, charcoal: 2 }, [24, 1]],
  ['abundant fuel still fills the stack', { torch: 8, coal: 16 }, [64, 2]],
  ['one fuel still reaches the departure minimum', { torch: 8, charcoal: 1 }, [12, 0]]
]) {
  test('torch reserve: ' + label, async t => {
    const { G, S } = ladderPrep(t, { stick: 16, ...stock })
    const step = G.steps.find(s => s.id === 'torches')
    assert.ok(step.need())
    assert.ok(await step.run())
    assert.deepEqual([S.count('torch'), S.count(/^(coal|charcoal)$/)], expected)
  })
}

test('torch reserve releases the last coal when preparation ends during a craft', async t => {
  const { G, S, bag } = ladderPrep(t, { torch: 20, stick: 2, coal: 2 })
  const craft = S.craft
  S.craft = async (...args) => {
    const result = await craft(...args)
    G.mission.optIn(false)
    return result
  }
  assert.ok(await G.steps.find(s => s.id === 'torches').run())
  assert.deepEqual([bag.torch, bag.coal], [28, 0])
})

function ordinarySmelt(t) {
  const r = ladderPrep(t, { torch: 20, stick: 3, furnace: 1, coal: 1, charcoal: 0, raw_iron: 0 })
  r.G.mission.optIn(false)
  r.skills.ensureFurnace = async () => ({ name: 'furnace' })
  r.S.smelt = r.skills.smelt
  return { ...r, furnace: persistentFurnace(r), smelt: r.G.steps.find(s => s.id === 'iron-smelt') }
}

test('mixed fuel: three ordinary torch and mining cycles use one furnace visit each', async t => {
  const { G, skills, smelt, furnace, bag, clock } = ordinarySmelt(t)
  const torches = G.steps.find(s => s.id === 'torches')
  let elapsed = 0
  for (let i = 1; i <= 3; i++) {
    assert.ok(torches.need())
    assert.ok(await torches.run())
    assert.deepEqual([bag.torch, bag.coal + bag.charcoal], [24, 0])
    // Simulate torch use, mining pickups and charcoal restock between loads.
    bag.torch -= 4
    bag.raw_iron += 12
    bag.coal++
    bag.charcoal += 2
    const start = clock.now
    for (let j = 0; j < 2 && smelt.need(); j++) assert.ok(await smelt.run())
    elapsed += clock.now - start
    assert.deepEqual([bag.raw_iron, bag.iron_ingot, bag.coal + bag.charcoal], [0, 12 * i, 1])
    await skills.wait(90000) // let any leftover heat expire
  }
  assert.deepEqual([furnace.opens, furnace.closes, elapsed], [3, 3, 360000])
})

test('mixed fuel: a preloaded coal stays in the furnace and covers the batch with one more coal', async t => {
  const { smelt, furnace, bag } = ordinarySmelt(t)
  Object.assign(bag, { raw_iron: 12, charcoal: 2 })
  furnace.fuel = { name: 'coal', count: 1 }
  assert.ok(await smelt.run())
  assert.deepEqual([bag.iron_ingot, bag.coal, bag.charcoal, furnace.opens], [12, 0, 2, 1])
})

test('mixed fuel: prefer coal on ties and never count project charcoal toward a full load', t => {
  const { skills, bag } = ordinarySmelt(t)
  const plan = n => skills.fuelPlan(n, { emptyFuelSlot: true })
  bag.charcoal = 2
  assert.equal(plan(8).name, 'coal')
  for (const n of [9, 12, 14]) assert.equal(plan(n).name, 'charcoal')
  assert.equal(plan(15).name, 'coal')
  bag.coal++
  assert.equal(plan(12).name, 'coal')
  bag.coal--
  skills.inProjectField = () => true
  skills.projectBill = () => ({ charcoal: 1 })
  assert.equal(plan(12).name, 'coal')
})

test('mixed fuel: an uncollected furnace output earns no ingots', async t => {
  const { bot, smelt, furnace, bag, G } = ordinarySmelt(t)
  Object.assign(bag, { raw_iron: 12, charcoal: 2 })
  const open = bot.openFurnace
  bot.openFurnace = async () => ({ ...await open(), takeOutput() { throw Error('click refused') } })
  const credits = []
  G.dayCount = (name, n) => credits.push([name, n])
  assert.equal(await smelt.run(), false)
  assert.deepEqual(credits, [['ingots', 0]])
  assert.deepEqual([furnace.output.count, bag.iron_ingot || 0], [12, 0])
})

test('mixed fuel: cancellation closes the furnace without claiming output', async t => {
  const { skills, smelt, furnace, bag } = ordinarySmelt(t)
  Object.assign(bag, { raw_iron: 12, charcoal: 2 })
  skills.wait = async () => { throw Object.assign(Error('stop'), { name: 'AbortError' }) }
  await assert.rejects(smelt.run(), { name: 'AbortError' })
  assert.deepEqual([furnace.opens, furnace.closes, furnace.input.count, furnace.fuel.name, bag.coal, bag.iron_ingot || 0],
    [1, 1, 12, 'charcoal', 1, 0])
})
