// Review of #628 (docs/AUDIT-IRON-SURVIVAL-2026-12-13.md): what happens after an
// injured, foodless iron trip retreats. Rig and ladder simulation copied from
// test/fix-flag-custom-shaft-round-trip.test.js (rig, ledge).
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

// An empty trip with nothing to eat at the bottom of a 32-block shaft, bread
// only in the home chest. Real: plan.js, ladder.js climb, expedition route,
// goals/missions picker, restock and eat steps. Simulated: column physics,
// chest, eating and the injury itself.
function foodOnlyAtHome(t) {
  const r = ledge(t)
  const { S, M, bot, sim, bag } = r
  bag.bread = 0
  S.foodPoints = () => bag.bread * 5
  S.eat = async () => { if (!bag.bread) return false; bag.bread--; bot.food = Math.min(20, bot.food + 5); return true }
  S.goals.GoalLookAtBlock = class { constructor (p) { Object.assign(this, { x: p.x, y: p.y, z: p.z }) } }
  bot.registry.blocksArray.push({ name: 'chest', id: 54 })
  bot.findBlocks = ({ matching }) => matching.includes(54) ? [new Vec3(5, 64, 5)] : []
  bot.openContainer = async () => ({
    items: () => bag.bread ? [{ name: 'bread', type: 297, count: bag.bread }] : [],
    containerItems: () => [{ name: 'bread', type: 297, count: 10 }],
    withdraw: async (type, meta, n) => { bag.bread += n },
    close () {}
  })
  M.tunnel = async (d, len, opts) => {
    sim.events.push('branch ' + Math.floor(bot.entity.position.y))
    bot.health = 11; bot.food = 16
    assert.ok(opts.retreat())
    return { len: 1, mined: 0, reason: 'injured' }
  }
  return r
}

test('liveness: injured empty trip climbs the real ladder, restocks at home, eats, and iron is due again', async t => {
  const { iron, sim, bot, trip, G, bag } = foodOnlyAtHome(t)
  assert.equal(await iron.run(), 'retreated')
  G.mission.stepEnded('iron', 'aborted', 100)
  assert.equal(G.stepWhy, 'injured without usable food')
  assert.deepEqual(sim.events, ['branch 32'])
  assert.ok(G.ironRoute.atHome())
  assert.equal(trip.stage, 'prepare')
  assert.equal(iron.need(), false)
  // The rig's bed is not at home, so rebed is due; that is rig noise.
  const seq = []
  for (let k = 0; k < 12; k++) {
    const p = G.pick()
    if (!p || p.id === 'iron') { seq.push(p ? p.id : 'none'); break }
    if (p.id === 'restock' || p.id === 'eat') {
      const ok = await p.run()
      G.mission.stepEnded(p.id, ok ? 'ok' : 'fail', 10)
      seq.push(p.id + (ok ? '' : ':fail'))
      G.cool[p.id] = Date.now() + 1000
      continue
    }
    G.cool[p.id] = Date.now() + 3600000
  }
  assert.deepEqual(seq, ['restock', 'eat', 'iron'])
  assert.equal(bot.food, 20)
  assert.equal(bag.bread, 9)
  assert.equal(G.mission.status().active.trip.stage, 'prepare')
})

test('a verified food retreat preserves the mission and its two prior failures', async t => {
  const { iron, G } = foodOnlyAtHome(t)
  // Two ordinary failed iron runs earlier in the same mission, e.g. a
  // blocked tunnel and a shaft that stopped at the entry.
  G.mission.stepEnded('iron', 'fail', 100)
  G.mission.stepEnded('iron', 'fail', 100)
  const before = G.mission.status().active
  const outcomes = []
  G.onStepEnd = row => outcomes.push(row.out)
  G.pick = () => iron
  await G.step()
  assert.ok(G.ironRoute.atHome())
  assert.deepEqual(outcomes, ['aborted'])
  const after = G.mission.status().active
  assert.equal(after.id, before.id)
  assert.equal(after.spent.runs, before.spent.runs)
  assert.equal(after.spent.fails, 2)
  assert.equal(after.trip.delivered, 0)
  assert.equal(G.failedCount || 0, 0)
  assert.equal(G.done || 0, 0)
  G.mission.stepEnded('iron', 'fail', 100)
  assert.match(G.mission.status().history.at(-1).why, /3 failures in a row/)
})

test('an unsuccessful food retreat still charges a failure', async t => {
  const { iron, G, M } = foodOnlyAtHome(t)
  M.LD.up = async () => false
  M.LD.repair = async () => false
  G.pick = () => iron
  await G.step()
  assert.equal(G.ironRoute.atHome(), false)
  assert.equal(G.stepWhy, 'blocked ladder on return')
  assert.equal(G.mission.status().active.spent.fails, 1)
  assert.equal(G.failedCount, 1)
})
