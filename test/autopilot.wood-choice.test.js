'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')
const memory = require('../brain/memory/world')
const { createObserver } = require('../brain/memory/world/observer')

function rig(t, stock = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wood-choice-'))
  const prior = process.env.AUTOPILOT_WOOD_CHOICE
  const registry = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  process.env.AUTOPILOT_WOOD_CHOICE = 'on'
  const origin = new Vec3(0, 64, 0), near = new Vec3(16, 64, 0), far = new Vec3(-20, 64, 0)
  const kit = ['furnace', 'stone_sword', 'torch', 'bread', 'cobblestone', 'oak_planks', 'crafting_table', 'stick', 'stone_pickaxe', 'ladder']
  const bag = stock ? kit.map(name => ({ name, count: name === 'stone_pickaxe' ? 2 : 16 })) : []
  const bot = Object.assign(new EventEmitter(), {
    version: '1.21.6', username: 'WoodTester', game: { dimension: 'overworld' },
    time: { day: 2, timeOfDay: 6000 }, health: 20, food: 20, entities: {}, clickWindow() {}, equip() {},
    entity: { position: origin, yaw: 0, pitch: 0 }, registry: { blocksArray: [] },
    inventory: { emptySlotCount: () => 12, items: () => bag }, blockAt: () => null
  })
  let now = Date.now()
  const api = { statePath: f => path.join(dir, f), now: () => now, worldId: 'wood-fixture',
    profile: { get: () => ({ role: 'hillclimber', name: bot.username }) } }
  const open = () => memory.open({ dir, world: { id: api.worldId }, player: bot.username, now: api.now })
  bot._memory = { world: open() }
  const events = [], cuts = [], digTimes = []
  t.mock.method(Date, 'now', api.now)
  const log = (tag, msg) => { if (tag === 'WOOD_CHOICE') events.push(JSON.parse(msg)) }
  t.after(() => { clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer) })
  const S = require('../brain/autopilot/skills')({ bot, api, log })
  const G = require('../brain/autopilot/goals')(S, {}, api, log)
  t.after(() => {
    G.dispose()
    bot._memory.world?.dispose()
    bot._skillLearn?.dispose()
    if (registry === undefined) delete process.env.BOT_REGISTRY
    else process.env.BOT_REGISTRY = registry
    if (prior === undefined) delete process.env.AUTOPILOT_WOOD_CHOICE
    else process.env.AUTOPILOT_WOOD_CHOICE = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const trees = [near, far].map(position => ({ position, name: 'oak_log' }))
  bot.findBlocks = ({ matching }) => matching.includes(S.mcData.blocksByName.oak_log.id) ? trees.map(b => b.position) : []
  bot.dig = async b => { digTimes.push(now); cuts.push(b.position.x); trees.splice(trees.indexOf(b), 1) }
  Object.assign(S, {
    exposed: () => true, canSee: () => true, block: p => trees.find(b => b.position.equals(p)),
    skyVisible: () => true, wait: async () => {},
    pickup: async () => {
      const count = cuts.length - S.logs()
      if (count > 0) bag.push({ name: 'oak_log', count })
    },
    equipFor: async () => true,
    approach: async b => {
      now += b.position.x < 0 ? 6000 : 12000
      bot.entity.position = b.position.offset(0, 0, 1)
      return true
    },
    toolTier: () => stock ? 2 : 0
  })
  G.state.home = [0, 64, 0]
  if (stock) require('../brain/autopilot/plan')(G, S, {}, api, log)
  const id = stock ? 'wood-stock' : 'wood'

  const train = (slow = 12, fast = 6) => {
    for (const [p, seconds] of [[near, slow], [far, fast]]) {
      for (let i = 0; i < 2; i++) {
        const observer = createObserver({ bot, mem: bot._memory.world, now: api.now, Vec3, cfg: { rays: 0 } })
        bot.entity.position = origin
        observer.sample()
        now += seconds * 1000
        bot.entity.position = p
        observer.sample()
        now += 7000
        observer.sample()
        assert.equal(observer.stats.errors, 0, observer.stats.lastError)
      }
    }
    bot.entity.position = origin
    assert.equal(bot._memory.world.travelCost(origin, far).samples, 2)
  }
  const run = async () => {
    const start = now
    assert.equal(G.pick().id, id)
    await G.step()
    assert.equal(G.lastStep, id)
    assert.equal(G.failedCount || 0, 0, G.log.join('\n'))
    assert.equal(digTimes[0] - start, cuts[0] < 0 ? 6000 : 12000)
    return cuts[0]
  }
  return { train, bot, G, S, api, trees, events, cuts, run, origin, near, far,
    advance: async ms => { now += ms },
    age: () => { now += 3600001 },
    restart: () => { bot._memory.world.save(); bot._memory.world.dispose(); bot._memory.world = open() } }
}

for (const stock of [false, true]) {
  test((stock ? 'wood-stock' : 'wood') + ' chooses a faster first stop after observed walks and store restart', async t => {
    const r = rig(t, stock)
    r.train()
    r.restart()
    assert.equal(await r.run(), -20)
    assert.deepEqual(r.cuts, [-20, 16])
    assert.equal(r.events[0].bagDelta, 1)
    assert.equal(r.events[0].ms, 6000)
    assert.equal(r.events[0].savedSecondsLowerEstimate, 6)
  })
}

for (const [name, setup] of Object.entries({
  cold: () => {},
  disabled: r => { r.train(); delete process.env.AUTOPILOT_WOOD_CHOICE },
  'unreliable skill': r => {
    r.train()
    const learner = r.S.learn.handle
    for (let i = 0; i < 10; i++) {
      const token = learner.begin({ skill: 'goto', terrain: 'level', siteId: '-2,8,0', dim: 'overworld' })
      const result = learner.finish(token, { ran: true, verified: 'checked', status: 'failure', ms: 30000, units: 20, gain: 0 })
      assert.equal(result.kind, 'counted')
    }
  },
  stale: r => { r.train(); r.age() },
  'over walk budget': r => r.train(30, 14),
  tie: r => r.train(10, 8),
  conflict: r => { r.train(); r.bot._memory.world.observeTravel({ via: 'walked', from: r.origin, to: r.far, ms: 50000 }) },
  'lower yield': r => { r.train(); r.trees.push({ position: r.near.offset(0, 1, 0), name: 'oak_log' }) },
  'lost sight': r => { r.train(); r.S.canSee = b => b.position.x > 0 },
  depleted: r => { r.train(); r.trees.pop() },
  hazard: r => { r.train(); r.bot._memory.world.observeHazard({ via: 'self', h: 'death', pos: r.far }) },
  dusk: r => { r.train(); r.bot.time.timeOfDay = 11400 },
  missing: r => { r.bot._memory.world.dispose(); r.bot._memory.world = null }
})) test(name + ' keeps nearest', async t => {
  const r = rig(t)
  setup(r)
  assert.equal(await r.run(), 16)
  assert.deepEqual(r.events, [])
})

for (const guard of ['no-dig', 'ask', 'work zone', 'established']) test(guard + ' excludes the faster tree throughout harvest', async t => {
  const r = rig(t)
  r.train()
  if (guard === 'no-dig') r.S.noDigAt = p => p.x < 0
  if (guard === 'work zone') r.S.inZone = p => p.x >= 0
  if (guard === 'established') r.S.isEstablished = b => b.position.x < 0
  if (guard === 'ask') {
    const w = r.bot._memory.world
    assert.ok(w.observeBlock({ pos: r.far, via: 'sight', eye: r.origin, name: 'oak_log' }).ok)
    assert.ok(w.told({ kind: 'cell', pos: r.far, access: 'ask' }).ok)
    r.restart()
  }
  await r.run()
  assert.deepEqual(r.cuts, [16])
})

test('survival precedes free time and both precede the comparison', async t => {
  const r = rig(t)
  r.train()
  const whimsy = require('../brain/autopilot/whimsy')(r.G, r.S, {}, r.api, () => {})
  whimsy.setInterests(false)
  r.G.steps.push(whimsy)
  t.after(whimsy.stop)
  r.S.wait = r.advance
  r.bot.look = async () => {}
  r.G.brief = { at: new Date().toISOString(), until: Date.now() + 60000, freeTime: { choice: 'home' } }
  r.bot.food = 8
  r.S.foodPoints = () => 10
  r.S.eat = async () => { r.bot.food = 20; return true }
  await r.G.step()
  assert.equal(r.G.lastStep, 'eat')
  await r.G.step()
  assert.equal(r.G.lastStep, 'whimsy')
  assert.equal(r.G.state.whimsyDay, 2)
  assert.deepEqual(r.cuts, [])
})

test('cold stock takes the nearer trunk in the same full picker', async t => {
  const r = rig(t, true)
  assert.equal(await r.run(), 16)
  assert.equal(r.S.logs(), 2)
})

test('a cut without a pickup is visible in the outcome', async t => {
  const r = rig(t)
  r.train()
  r.S.pickup = async () => {}
  await r.run()
  assert.equal(r.events[0].cut, 1)
  assert.equal(r.events[0].bagDelta, 0)
})

test('ownership change during approach is checked at the dig', async t => {
  const r = rig(t)
  r.train()
  const w = r.bot._memory.world
  assert.ok(w.observeBlock({ pos: r.far, via: 'sight', eye: r.origin, name: 'oak_log' }).ok)
  const approach = r.S.approach
  r.S.approach = async b => {
    if (b.position.x < 0) assert.ok(w.told({ kind: 'cell', pos: r.far, access: 'ask' }).ok)
    return approach(b)
  }
  await r.G.step()
  assert.deepEqual(r.cuts, [16])
  assert.equal(r.events[0].bagDelta, 0)
})

test('natural tree policy still has the first refusal', async t => {
  const r = rig(t)
  r.train()
  r.api.treefarm = { naturalPolicy: () => ({ natural: false, why: 'keep' }) }
  await r.G.step()
  assert.equal(r.G.lastStep, 'wood')
  assert.deepEqual(r.cuts, [])
  assert.deepEqual(r.events, [])
})
