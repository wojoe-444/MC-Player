'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')
const { T0, MIN } = require('./autopilot.retry.helpers')

// Real picker, step, plan, contract, sight selection and chop loop. Fake world,
// visibility, navigation and physical dig. No registry or checkpoint outside dir.
function world(t, id, mode = 'on') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retry-tree-'))
  const w = { now: T0, trunks: [], bag: [], slots: 20, scans: 0, events: [] }
  const old = Date.now
  Date.now = () => w.now
  let G
  t.after(() => {
    G?.dispose()
    Date.now = old
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const retryMode = process.env.AUTOPILOT_RETRY
  delete process.env.AUTOPILOT_RETRY
  t.after(() => { if (retryMode !== undefined) process.env.AUTOPILOT_RETRY = retryMode })
  const registry = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  t.after(() => { if (registry === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = registry })
  const bot = Object.assign(new EventEmitter(), {
    clickWindow() {}, equip() {}, unequip() {}, _placed: { v: 1, at: () => null }, username: 'test', version: '1.21.6', entity: { position: new Vec3(30, 64, 0) },
    registry: require('minecraft-data')('1.21.6'), game: { dimension: 'overworld', hashedSeed: [1, 2] },
    time: { day: 3, timeOfDay: 6000 }, food: 20, health: 20,
    inventory: { items: () => w.bag, slots: [] }, pathfinder: { setMovements() {}, setGoal() {} },
    blockAt(p) {
      const log = w.trunks.some(q => q.equals(p))
      return { harvestTools: w.needsTool ? { 999: true } : null, name: log ? 'oak_log' : 'air', position: p, boundingBox: log ? 'block' : 'empty' }
    },
    findBlocks({ matching }) { w.scans++; return matching.includes(this.registry.blocksByName.oak_log.id) ? w.trunks.slice() : [] }
  })
  const api = { statePath: f => path.join(dir, f), now: () => w.now, log() {}, say() {}, nav: { reach: {}, nav: {}, goto: async () => ({ ok: false, err: 'noPath' }) } }
  const S = require('../brain/autopilot/skills')({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  Object.assign(S, {
    ctx: { checkpoint() {}, sleep: async () => {} }, freeSlots: () => w.slots,
    canSee: () => !w.hidden, pickup: async () => 0,
    hazardNear: () => ({}),
    equipFor: async () => true
  })
  bot.dig = async b => { if (w.good !== b.position.x) return; w.trunks = w.trunks.filter(p => !p.equals(b.position)); w.bag.push({ name: b.name, count: 1 }) }
  G = require('../brain/autopilot/goals')(S, {}, api, () => {})
  G.state.home = [0, 64, 0]
  require('../brain/autopilot/plan')(G, S, {}, api, () => {})
  const step = G.steps.find(s => s.id === id)
  G.steps.splice(0, G.steps.length, step)
  G.onStepEnd = e => w.events.push(e)
  if (mode) G.retry.setMode(mode)
  w.run = async () => {
    await G.step()
    assert.equal(G.lastStep, id)
    assert.notEqual(w.events.at(-1).out, 'error')
    assert.equal(G.retry.faults, 0)
    return G.retry._policy()?.keys[id]
  }
  w.restart = () => {
    G.retry.dispose()
    G.retry = require('../brain/autopilot/retries')(G, S, api, () => {})
    G.retry.blocks(id)
    assert.equal(G.retry.lastLoad.restored, 1)
  }
  w.chore = async name => {
    // Change the bag so the picker's four-identical-picks guard does not park storage.
    G.steps.unshift({ id: name, need: () => true, run: async () => {
      if (name === 'storage') w.bag[0] = { name: 'dirt', count: (w.bag[0]?.count || 0) + 1 }
      return true
    } })
    await G.step()
    assert.equal(G.lastStep, name)
    G.steps.shift()
  }
  return Object.assign(w, { bot, api, G, S })
}

for (const id of ['wood', 'wood-stock']) {
  for (const kind of ['absent', 'blocked', 'hidden', 'full', 'protected']) test(id + ' actual outcome ' + kind, async t => {
    const w = world(t, id)
    w.hidden = kind === 'hidden'
    if (w.hidden || kind === 'blocked') w.trunks.push(new Vec3(w.hidden ? 44 : 31, 64, 0))
    if (kind === 'full') w.slots = 1
    if (kind === 'protected') w.api.treefarm = { naturalPolicy: () => ({ natural: false, why: 'kept' }), farm: { has: () => true, harvest: async () => ({ logs: 0 }) } }
    const r = await w.run()
    const history = w.S.contract.history()
    assert.ok(history.every(e => e.skill === 'goto'))
    if (w.hidden) assert.equal(history.at(-1).cause, 'no-effect')
    if (kind === 'blocked') assert.match(w.S.chopWhy, /no log cut/)
    if (kind === 'protected') {
      assert.match(w.events[0].why, /kept/)
      assert.equal(r.fp.natural, false)
    }
    assert.equal(w.events[0].out, 'fail')
    assert.equal(r.code, ['absent', 'blocked'].includes(kind) ? 'no-target' : 'no-effect')
  })
}

async function escalate(w, id) {
  for (let i = 0; i < 6; i++) {
    w.bot.entity.position.x += 20
    w.now += 6 * MIN
    const r = await w.run()
    if (r.escalated) return r
    await w.chore('eat')
  }
  assert.fail(id + ' did not escalate')
}

for (const id of ['wood', 'wood-stock']) {
  for (const [same, first, delay, latency] of [[true, 40, 6, 39], [false, 20, 6, 34], [false, 40, 6, 14], [false, 40, 20, 1]]) {
    test(id + ' after failed trunk, same column = ' + same + ', sighting at ' + first + ', delay ' + delay, async t => {
      const w = world(t, id)
      await escalate(w, id)
      const x = w.bot.entity.position.x
      w.trunks = [new Vec3(x + 1, 64, 0)]
      w.now += first * MIN
      const held = await w.run()
      assert.ok(held.escalated)
      assert.deepEqual(held.failedSites, [x + 1 + ',0'])
      w.now += delay * MIN
      w.restart()
      const scans = w.scans
      await w.chore('storage')
      await w.chore('eat')
      w.good = same ? x + 1 : x - 1
      w.trunks.push(new Vec3(w.good, 65, 0))
      const start = w.now
      w.now += MIN // next scheduled look, past the observation cache
      while (w.G.pick()?.id !== id && w.now - start <= 65 * MIN) w.now += MIN
      assert.equal(w.scans, scans, 'no findBlocks while checking holds')
      assert.equal((w.now - start) / MIN, latency)
      await w.run()
      assert.equal(w.events.at(-1).out, 'ok')
      assert.ok(w.S.logs() > 0)
      assert.equal(w.G.retry.holds(id), null)
    })
  }

  test(id + ' mixed actual failures across restarts and immediate timber gain', async t => {
    const w = world(t, id)
    await escalate(w, id)
    const attempts = []
    const start = w.now
    for (let m = 1; m <= 480; m++) {
      w.now = start + m * MIN
      w.bot.entity.position.x += 3
      w.hidden = attempts.length % 2 === 0
      w.trunks = w.hidden ? [w.bot.entity.position.offset(14, 0, 0)] : []
      if (m % 23 === 0) w.restart()
      if (m % 5 === 0) await w.chore('storage')
      if (w.G.pick()?.id !== id) continue
      const r = await w.run()
      assert.equal(r.code, w.hidden ? 'no-effect' : 'no-target')
      assert.ok(r.escalated && r.blocked)
      attempts.push(m)
      assert.ok(attempts.filter(at => at > m - 60).length <= 2)
    }
    assert.ok(attempts.length >= 9)
    w.now += MIN
    w.restart()
    assert.ok(w.G.retry.holds(id))
    w.bag.push({ name: 'spruce_log', count: 1 })
    w.now += 2000
    assert.equal(w.G.pick()?.id, id)
  })

  test(id + ' excludes hidden, missing-tool, banned, no-dig, out-of-zone and established logs', async t => {
    const w = world(t, id)
    await escalate(w, id)
    const p = w.bot.entity.position.offset(1, 0, 0)
    w.trunks = [p]
    const scans = w.scans
    for (const reason of ['hidden', 'tool', 'banned', 'noDig', 'zone', 'house']) {
      w.now += MIN
      w.hidden = reason === 'hidden'
      w.needsTool = reason === 'tool'
      if (reason === 'banned') w.S.ban('b' + w.S.key(p), 1000)
      w.S.zone = () => reason === 'noDig' ? { noDig: [{ ...p, r: 2 }] } : reason === 'zone' ? { workZone: { x: 0, z: 0, r: 1 } } : null
      if (reason === 'house') w.G.state.home = [p.x, p.y, p.z]
      assert.ok(w.G.retry.blocks(id), reason)
    }
    assert.equal(w.scans, scans)
  })

  test(id + ' storage freeing the second slot wakes a full bag', async t => {
    const w = world(t, id)
    const hold = await escalate(w, id)
    w.now = hold.until
    w.slots = 1
    assert.equal((await w.run()).code, 'no-effect')
    w.now += 6 * MIN
    w.slots = 2
    assert.equal(w.G.pick()?.id, id)
  })

  test(id + ' respects farm refusal without scanning it again, planks still wake', async t => {
    const w = world(t, id)
    const hold = await escalate(w, id)
    let checks = 0
    w.api.treefarm = {
      naturalPolicy() { checks++; return { natural: false, why: 'kept' } },
      farm: { has: () => true, harvest: async () => ({ logs: 0 }) }
    }
    w.now = hold.until
    const r = await w.run()
    assert.ok(r.escalated && r.code === 'no-effect')
    w.now += 20 * MIN
    w.restart()
    const before = checks
    w.trunks = [w.bot.entity.position.offset(1, 0, 0)]
    w.now += MIN
    assert.ok(w.G.retry.blocks(id))
    assert.equal(checks, before)
    w.bag.push({ name: 'oak_planks', count: 1 })
    w.now += 2000
    assert.equal(w.G.pick()?.id, id)
  })

  test(id + ' repeated novel false sites cannot bypass the rolling limit', async t => {
    const w = world(t, id)
    await escalate(w, id)
    const attempts = [0]
    for (let m = 5; m <= 240; m += 5) {
      w.now += 5 * MIN
      w.bot.entity.position.x += 10
      w.trunks = [w.bot.entity.position.offset(1, 0, 0)]
      if (m % 15 === 0) w.restart()
      await w.chore('storage')
      if (w.G.pick()?.id !== id) continue
      const r = await w.run()
      assert.ok(r.escalated)
      attempts.push(m)
      assert.ok(attempts.filter(at => at > m - 60).length <= 2)
    }
    assert.ok(attempts.length >= 6)
  })

  for (const mode of [null, 'shadow']) test(id + ' unchanged picker in ' + (mode || 'default mode'), async t => {
    const w = world(t, id, mode)
    await w.run()
    assert.equal(w.G.retry.mode(), mode || 'off')
    w.now += 2 * MIN
    assert.equal(w.G.pick()?.id, id)
    assert.equal(w.G.retry.counters.recorded, mode ? 1 : 0)
  })
}
