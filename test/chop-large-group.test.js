'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { rig, Vec3 } = require('./nav.helpers')
const makeSkills = require('../brain/autopilot/skills')

// Real sight, navigation, physics, mining and zone rules. The synthetic server
// credits each dig immediately. No drops, saplings or live tree farm.
async function grove(t, { height = 10, branch = true, other = false, noPath = false, rule = 'zone' } = {}) {
  const tip = new Vec3(10, 64 + height, 2)
  const r = await rig({ bounds: { x0: -12, x1: 16, z0: -10, z1: 10, y0: 60, y1: 180 } }, s => {
    s.floor(-10, -8, 14, 8, 63, 'grass_block')
    s.fill(8, 64, 0, 9, tip.y - 1, 1, 'spruce_log')
    if (branch) s.set(tip.x, tip.y, tip.z, 'spruce_log')
    if (other) s.fill(-9, 64, 0, -9, 68, 0, 'oak_log')
  })
  t.after(() => r.close())
  const { bot, sim, nav } = r
  const epoch = Date.now()
  t.mock.method(Date, 'now', () => epoch + sim.now())
  bot.inventory.emptySlotCount = () => 20
  bot.clickWindow = async () => {}
  bot._lastResyncAt = Infinity
  let walks = 0, finishes = 0, reads = 0
  const cuts = []
  bot.dig = async b => {
    cuts.push(b)
    sim.clear(b.position.x, b.position.y, b.position.z)
    sim.give(b.name)
  }
  const api = {
    nav: { nav, reach: nav.reach, goto(g, opts) { walks++; return noPath ? { ok: false, err: 'no path' } : nav.goto(g, opts) } },
    treefarm: { engine: { async finishRemnant() { finishes++ } } }
  }
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
  S.ctx = { checkpoint() {}, sleep: async () => {} }
  const zone = { noDig: [{ x: tip.x, z: tip.z, r: 0.1 }] }
  if (rule === 'allow') zone.allow = [{ x0: 10, x1: 10, z0: 2, z1: 2, y0: tip.y, y1: tip.y, blocks: '^spruce_log$' }]
  S.zone = () => rule === 'work' ? { workZone: { x: 0, z: 0, r: 10 } } : zone
  const blockAt = bot.blockAt
  bot.blockAt = (...args) => { reads++; return blockAt(...args) }
  return async (start, want = 1) => {
    const groups = []
    const seen = S.seen
    if (start) S.seen = () => [S.block(start)].filter(b => b.name === 'spruce_log' && !S.banned('b' + S.key(start)))
    const before = [walks, finishes, reads, cuts.length, S.logs()]
    let done = false, got, error
    S.chopTree(want, { escalate: false, digTerrain: false, compareWood: rule === 'work',
      onProtected: tree => groups.push(tree.map(b => S.key(b.position))) })
      .then(n => { got = n }, e => { error = e }).finally(() => { done = true })
    await sim.run(() => done, 4000)
    S.seen = seen
    assert.ok(done)
    if (error) throw error
    const dug = cuts.slice(before[3])
    t.diagnostic(JSON.stringify({ start: start || 'sight', got, walks: walks - before[0], finishes: finishes - before[1],
      reads: reads - before[2], digs: dug.length, groups: groups.map(g => g.length) }))
    assert.equal(S.logs() - before[4], got)
    assert.ok(dug.every(b => !b.position.equals(tip) || rule === 'allow'))
    return { got, walks: walks - before[0], finishes: finishes - before[1], reads: reads - before[2], dug, groups }
  }
}

function untouched(r, size) {
  assert.equal(r.walks, 0)
  assert.equal(r.finishes, 0)
  assert.equal(r.got, 0)
  assert.deepEqual(r.dug, [])
  assert.deepEqual(r.groups.map(g => new Set(g).size), [size])
}

test('hidden protected branch beyond 40, repeated from real sight', async t => {
  const run = await grove(t)
  const first = await run()
  const second = await run()
  for (const r of [first, second]) {
    untouched(r, 41)
    assert.ok(r.groups[0].includes('10,74,2'))
  }
})

for (const start of [new Vec3(8, 64, 0), new Vec3(9, 73, 1), new Vec3(10, 74, 2)]) {
  test('only candidate at ' + start, async t => untouched(await (await grove(t))(start), 41))
}

test('comparison also checks a work-zone boundary beyond the batch', async t => {
  untouched(await (await grove(t, { rule: 'work' }))(), 41)
})

test('separate reachable oak still supplies five logs', async t => {
  const r = await (await grove(t, { other: true }))(null, 5)
  assert.equal(r.got, 5)
  assert.ok(r.dug.every(b => b.name === 'oak_log'))
  assert.equal(r.finishes, 0)
  assert.deepEqual(r.groups.map(g => g.length), [41])
})

test('explicit allow for the branch preserves healthy large-tree progress', async t => {
  const r = await (await grove(t, { rule: 'allow' }))()
  assert.equal(r.got, 24)
  assert.deepEqual(r.groups, [])
})

test('unreachable protected trunk never starts a failed route', async t => {
  untouched(await (await grove(t, { noPath: true }))(new Vec3(8, 64, 0)), 41)
})

test('a complete healthy 400-log component still permits the original ground pass', async t => {
  const r = await (await grove(t, { height: 100, branch: false }))(new Vec3(8, 64, 0))
  assert.equal(r.got, 24)
  assert.deepEqual(r.groups, [])
})

test('an unresolved 401st log fails closed with bounded reads even when allowed', async t => {
  const run = await grove(t, { height: 100, rule: 'allow' })
  const r = await run(new Vec3(8, 64, 0))
  untouched(r, 400)
  assert.ok(r.reads <= 400 * 27)
})
