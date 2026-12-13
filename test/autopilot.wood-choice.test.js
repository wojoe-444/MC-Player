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

function rig(t, stock = false, arm) {
  if (arm) {
    const env = { BENCH_PORT: '25599', BOT_WORLD_ID: 'campaign:fixture:1', OFFLINE_WOOD_PROBE: '1' }
    for (const [k, v] of Object.entries(env)) {
      const old = process.env[k]
      process.env[k] = v
      t.after(() => { if (old === undefined) delete process.env[k]; else process.env[k] = old })
    }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wood-choice-'))
  const prior = process.env.AUTOPILOT_WOOD_CHOICE
  const registry = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  process.env.AUTOPILOT_WOOD_CHOICE = arm || 'on'
  const origin = new Vec3(0, 64, 0), near = new Vec3(16, 64, 0), far = new Vec3(-20, 64, 0)
  const kit = ['furnace', 'stone_sword', 'torch', 'bread', 'cobblestone', 'oak_planks', 'crafting_table', 'stick', 'stone_pickaxe', 'ladder']
  // The real kit check counts separate serviceable tools, not a stack of two.
  const bag = stock ? kit.flatMap(name => name === 'stone_pickaxe'
    ? [0, 1].map(() => ({ name, count: 1, maxDurability: 131, durabilityUsed: 0 }))
    : [{ name, count: 16 }]) : []
  const bot = Object.assign(new EventEmitter(), {
    version: '1.21.6', username: 'WoodTester', game: { dimension: 'overworld' },
    time: { day: 2, timeOfDay: 6000 }, health: 20, food: 20, entities: {}, clickWindow() {}, equip() {},
    entity: { position: origin, yaw: 0, pitch: 0 }, registry: { blocksArray: [] },
    inventory: Object.assign(new EventEmitter(), { emptySlotCount: () => 12, items: () => bag }), blockAt: () => null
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
      if (count > 0) {
        bag.push({ name: 'oak_log', count })
        if (arm) bag.push({ name: 'oak_sapling', count: 1 })
        bot.inventory.emit('updateSlot')
      }
    },
    equipFor: async () => true,
    approach: async b => {
      now += b.position.x < 0 ? 6000 : 12000
      bot.entity.position = b.position.offset(0, 0, 1)
      bot.emit('move')
      bot.emit('physicsTick')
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

const probe = require('../tools/offline/lib/wood-probe')
function evidence(r, arm) {
  const rows = fs.readFileSync(r.api.statePath('wood-probe.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  return probe.collect(rows, arm)
}

for (const stock of [false, true]) for (const arm of ['off', 'on']) {
  test('disposable ' + (stock ? 'stock' : 'starter') + ' replay ' + arm + ' measures both stops', async t => {
    const r = rig(t, stock, arm)
    r.train()
    r.restart()
    assert.equal(await r.run(), arm === 'on' ? -20 : 16)
    const result = evidence(r, arm)
    assert.equal(result.status, arm === 'on' ? 'changed choice' : 'control')
    const [s] = result.steps
    assert.equal(s.loaded, 'ok')
    assert.equal(s.legs, 2)
    assert.equal(s.firstPickup.ms, arm === 'on' ? 6000 : 12000)
    assert.equal(s.firstPickup.ticks, 1)
    assert.equal(s.attempts[0].target[0], r.cuts[0])
    assert.equal(s.ms, 18000)
    assert.equal(s.logs, 2)
    assert.equal(s.saplings, 2)
    assert.equal(s.quotaAt, null)
    assert.ok(s.distance > 52 && s.distance < 57)
    assert.equal(r.bot.inventory.listenerCount('updateSlot'), 0)
  })
}

test('wood probe retains zero pickup and no opportunity', async t => {
  const r = rig(t, false, 'on')
  r.train(10, 8)
  r.restart()
  r.S.pickup = async () => {}
  await r.run()
  const result = evidence(r, 'on')
  assert.equal(result.status, 'no opportunity')
  assert.equal(result.steps[0].logs, 0)
  assert.equal(result.steps[0].firstPickup, null)
})

test('dry run of paired development manifests, controls and missing evidence', async t => {
  const M = require('../tools/offline/lib/manifest')
  const { set, ...world } = require('../tools/offline/worlds').DEV[0]
  const sc = require('../tools/offline/scenarios').scenarios.find(s => s.name === 'grove-fresh-start')
  const plan = require('../tools/offline/lib/fixture').plan(sc, world)
  const config = require('../tools/offline/lib/campaign-run').configOf({ sc, world, plan, bot: 'ozo' })
  const campaign = { id: 'synthetic', epoch: 1, from: { seq: 7 }, config }
  const cond = M.conditions({ sc, world, plan, timeLimitSec: 360, campaign: { id: campaign.id, epoch: 1, from: 7 } })
  const pair = []
  for (const arm of ['off', 'on']) await t.test(arm, async child => {
    const manifest = M.runManifest({ cond, code: { commit: 'synthetic' }, profile: { bot: 'ozo', flags: probe.flags(arm) },
      deps: {}, botRandom: 741, world })
    const o = { sc, world, campaign, manifest, woodProbe: { arm, seq: 7 }, bot: 'ozo', commit: 'synthetic', botRandom: 741 }
    probe.validate(o)
    for (const change of [{ ignoreWorld: true }, { ports: {} }, { world: { ...world, seed: 0 } },
      { campaign: { ...campaign, fresh: true } }, { woodProbe: { arm, seq: 8 } }, { bot: 'smeo' }]) {
      assert.throws(() => probe.validate({ ...o, ...change }))
    }
    const r = rig(child, false, arm)
    r.train()
    r.restart()
    await r.run()
    pair.push({ manifest, campaign: { resume: { ok: true }, stop: 'time' }, woodStart: { inv: {}, day: 6000, pos: [0, 64, 0], hp: 20, food: 20, deaths: 0 },
      woodProbe: evidence(r, arm) })
  })
  const [off, on] = pair
  assert.notEqual(off.manifest.runKey, on.manifest.runKey)
  assert.equal(probe.compare(off, on), 'changed first choice')
  assert.equal(probe.compare(off, { ...on, woodStart: { ...on.woodStart, inv: { oak_log: 1 } } }), 'unmatched start')
  const missingHp = pair.map(r => ({ ...r, woodStart: { ...r.woodStart, hp: null } }))
  assert.equal(probe.compare(...missingHp), 'incomplete')
  const missingTarget = structuredClone(on)
  delete missingTarget.woodProbe.steps[0].attempts[0].target
  assert.equal(probe.compare(off, missingTarget), 'incomplete')
  assert.equal(probe.compare(off, { ...on, restarts: 1 }), 'incomplete')
  const ready = { event: 'ready', arm: 'on' }
  assert.equal(probe.collect([], 'on').status, 'incomplete')
  assert.equal(probe.collect([ready, { event: 'start' }], 'on').status, 'incomplete')
  assert.equal(probe.compare(off, { ...on, woodProbe: probe.collect([ready], 'on') }), 'no opportunity')
})

test('probe records quota separately and closes on timeout', async t => {
  const r = rig(t, false, 'on')
  r.train()
  r.restart()
  const items = r.S.items()
  r.S.pickup = async () => {
    items.push({ name: 'oak_log', count: 7 })
    r.bot.inventory.emit('updateSlot')
    await r.advance(1000)
    throw Object.assign(Error('late'), { name: 'StepTimeout' })
  }
  await r.G.step()
  const [step] = evidence(r, 'on').steps
  assert.equal(step.outcome, 'timeout')
  assert.equal(step.quotaAt.ms, 6000)
  assert.ok(step.ms > step.quotaAt.ms)
  assert.equal(r.bot.inventory.listenerCount('updateSlot'), 0)
})
