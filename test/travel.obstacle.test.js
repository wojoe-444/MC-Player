const test = require('node:test')
const assert = require('node:assert/strict')
const H = require('./travel.helpers')
const { attach } = require('../brain/nav/travel')

const cfg = { obstacleProximity: true }
const p = (x, z, y = 64) => ({ x, y, z })
const first = p(-31, 1), again = p(-31, -3), to = p(28, 0)

test('production switch is explicit, independent of route mode, and defaults to the old split', () => {
  for (const value of [undefined, '1', 'off', 'on']) {
    const h = attach({ api: { worldId: 'edge-test', profile: { get: () => ({ name: 'tester' }) } },
      bot: {}, dir: null, env: { BOT_ROUTE_OBSTACLE_PROXIMITY: value } })
    assert.equal(h.mode(), 'off')
    const net = h.net
    net.noteObstacle({ from: first, to, err: 'timeout' })
    assert.equal(net.obstacleKey(first, to), '-3,0>2,0')
    assert.equal(net.obstacleHits(again, to), value === 'on' ? 1 : 0)
    assert.equal(net.obstacleHits(again, { ...to, y: null }), value === 'on' ? 1 : 0)
    assert.equal(net.noteObstacle({ from: again, to, err: 'stuck' }), value === 'on' ? 2 : 1)
    assert.equal(net.obstacleKey(again, to), value === 'on' ? '-3,0>2,0' : '-3,-1>2,0')
  }
})

test('an equal-distance lookup is stable across map order and never combines prior counts', () => {
  const { net } = H.open({ cfg })
  const goal = p(50, 50), query = p(1, 1)
  for (const from of [p(-2, 1), p(1, -2)]) assert.equal(net.noteObstacle({ from, to: goal }), 1)
  const key = net.obstacleKey(query, goal)
  net.data.obstacles = Object.fromEntries(Object.entries(net.data.obstacles).reverse())
  assert.equal(net.obstacleKey(query, goal), key)
  assert.equal(net.noteObstacle({ from: query, to: goal }), 2)
  assert.equal(net.data.obstacles[key].n, 2)
})

test('fixed radius, elevation, goal and bearing apply even inside one cell', () => {
  for (const [a, b, goal, other = goal] of [
    [first, p(-31, 6), to], [first, p(-28, -2), to], [first, p(1000, 1), to],
    [first, p(-31, 1, 65), to], [first, again, to, p(28, 0, 65)], [first, first, to, p(29, 0)],
    [p(1, 2), p(3, 2), p(2, 2)], [p(1, 2), p(2, 1), p(2, 2)], [p(1, 2), p(2, 2), p(2, 2)]
  ]) {
    const { net } = H.open({ cfg })
    net.noteObstacle({ from: a, to: goal })
    net.obstacleTried(a, goal, false)
    assert.equal(net.obstacleHits(b, other), 0)
    assert.equal(net.noteObstacle({ from: b, to: other }), 1)
    assert.notEqual(net.obstacleKey(a, goal), net.obstacleKey(b, other))
    assert.equal(net.noteObstacle({ from: b, to: other }), 2)
    assert.equal(net.obstacleHits(a, goal), 1)
  }
})

test('a rounded revisit cannot move the anchor, including after reload and eviction', () => {
  const dir = H.tmp(), c = H.clock(), options = { dir, c, cfg: { ...cfg, caps: { obstacles: 2 } } }
  const { net } = H.open(options)
  net.noteObstacle({ from: first, to })
  assert.equal(net.noteObstacle({ from: p(-30.758, -3.026), to }), 2)
  const next = p(-31, -7)
  c.adv(1)
  assert.equal(net.noteObstacle({ from: next, to }), 1)
  c.adv(1)
  net.noteObstacle({ from: p(-31, -12), to })
  const loaded = H.open(options).net
  assert.equal(Object.keys(loaded.data.obstacles).length, 2)
  assert.equal(loaded.obstacleHits(first, to), 0)
  assert.equal(loaded.obstacleHits(next, to), 1)
  assert.equal(loaded.obstacleHits(p(-31, -12), to), 1)
})

test('existing split records keep their own history and exact key on restart', () => {
  const dir = H.tmp()
  const { net } = H.open({ dir })
  for (const from of [first, again]) net.noteObstacle({ from, to })
  net.obstacleTried(again, to, false)
  const loaded = H.open({ dir, cfg }).net
  assert.equal(loaded.noteObstacle({ from: again, to }), 2)
  loaded.obstacleTried(again, to, false)
  assert.ok(loaded.obstacleCool(again, to) > 0)
  assert.equal(loaded.obstacleCool(first, to), 0)
  assert.equal(loaded.obstacleHits(first, to), 1)
})

const { createUse } = require('../brain/nav/travel/use')

for (const horizontal of [false, true]) {
  test(`one rounded step cannot bypass cooldown after restart (${horizontal ? 'horizontal' : 'fixed'} goal)`, async () => {
    const options = { dir: H.tmp(), cfg, c: H.clock() }
    const { net } = H.open(options)
    const start = p(0, 0), goal = p(40, 0), elevated = p(0, 0, 65.2)
    for (let i = 0; i < 2; i++) {
      net.recordJourney(H.journey([[0, 64, 0], [40, 64, 0]]))
      net.noteObstacle({ from: start, to: goal })
      net.obstacleTried(start, goal, false)
    }
    const target = horizontal ? { x: 40, z: 0 } : goal
    const visit = async () => {
      const loaded = H.open(options).net
      const use = createUse({ net: loaded, bot: { entity: { position: elevated } },
        mode: () => 'shadow', bag: () => ({ items: {} }), tod: () => 1000 })
      await use.prefer({ target })
      return { loaded, stats: use.stats }
    }
    assert.equal((await visit()).stats.notRecurring, 1)
    const { loaded, stats } = await visit()
    assert.equal(stats.cooling, 1)
    assert.equal(stats.shadow, 0)
    assert.equal(loaded.obstacleHits(start, goal), 2)
    assert.equal(loaded.obstacleHits(elevated, target), 2)
    assert.equal(loaded.obstacleCool(elevated, target), 30 * 60000)
    assert.equal(loaded.obstacleCool(elevated, p(40, 0, 65)), 0)
    assert.equal(loaded.obstacleCool(p(0, 0, 66), target), 0)
    options.c.adv(30 * 60000)
    assert.equal((await visit()).stats.shadow, 1)
  })
}

test('an exact suffixed anchor survives eviction and recreation of a nearby plain key', () => {
  const options = { dir: H.tmp(), c: H.clock(), cfg: { ...cfg, caps: { obstacles: 2 } } }
  const { net, c } = H.open(options)
  const a = p(1, 1), b = p(9, 1), near = p(8, 1)
  net.noteObstacle({ from: a, to })
  c.adv(1)
  net.noteObstacle({ from: b, to })
  const key = net.obstacleKey(b, to)
  assert.match(key, /:/)
  c.adv(1)
  net.noteObstacle({ from: p(100, 1), to })
  assert.equal(net.obstacleHits(a, to), 0)
  const legacy = H.open({ ...options, cfg: {} }).net
  legacy.noteObstacle({ from: near, to })
  const loaded = H.open(options).net
  assert.equal(loaded.obstacleKey(b, to), key)
  assert.equal(loaded.noteObstacle({ from: b, to }), 2)
  assert.equal(loaded.obstacleHits(near, to), 1)
})

test('an unambiguous verified walk dispatches the same waypoints in both modes', async () => {
  async function walk(obstacleProximity) {
    const { net } = H.open({ cfg: { obstacleProximity } })
    for (let i = 0; i < 2; i++) net.recordJourney(H.journey([[0, 64, 0], [40, 64, 0]]))
    const bot = { entity: { position: p(0, 0) } }, calls = [], target = p(40, 0)
    class GoalNear { constructor(x, y, z) { Object.assign(this, { x, y, z }) } }
    const nav = { async gotoOnce(goal) {
      calls.push([goal.x, goal.y, goal.z])
      bot.entity.position = goal
      return { ok: true }
    } }
    const use = createUse({ net, bot, nav, goals: { GoalNear }, mode: () => 'on',
      bag: () => ({ items: {} }), tod: () => 1000 })
    assert.equal(await use.prefer({ target, goal: target }), null)
    assert.equal(calls.length, 0)
    const result = await use.prefer({ target, goal: target })
    assert.equal(result.ok, true)
    assert.ok(calls.length > 1)
    return { result, calls, obstacles: net.data.obstacles }
  }
  assert.deepEqual(await walk(true), await walk(false))
})
