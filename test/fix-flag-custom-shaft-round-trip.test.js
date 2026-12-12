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
    G, iron, M, S, bot, dir,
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
  S.goto = async () => ({ ok: true })
  assert.equal(await iron.run(), false)
  assert.equal(trip.stage, 'return')
  assert.equal(trip.delivered, 0)
})

test('unrelated underground start goes home first and short ladder craft never opens a shaft', async t => {
  const { G, M, S, iron, trip, bot } = expedition(t)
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
