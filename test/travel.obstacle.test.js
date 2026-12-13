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
