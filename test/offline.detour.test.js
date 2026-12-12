'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { Reach } = require('../brain/nav/reach')
const { createUse } = require('../brain/nav/travel/use')
const H = require('./travel.helpers')
const D = require('../tools/offline/lib/detour')

test('first hit stops before escalation, second uses production prefer and dispatches the full line', async () => {
  // Fixture only: inject a retryable plain failure and instant vertex arrivals.
  const { net } = H.open()
  const points = [[-22.5, 64, 0.5], [-186, 64, 0], [-186, 64, -39], [28, 64, 0]]
  net.recordJourney(H.journey(points))
  net.recordJourney(H.journey(points.slice().reverse()))
  const bot = new EventEmitter()
  bot.entity = { position: new Vec3(...points[0]) }
  const goal = new goals.GoalNear(28, 64, 0, 1)
  const trace = []
  const emit = e => trace.push({ ...e, t: trace.length })
  const nav = { bot, async gotoOnce(g) {
    if (g === goal && bot.entity.position.x < 0) return { ok: false, err: 'no path' }
    bot.entity.position = new Vec3(g.x, g.y, g.z)
    return { ok: true }
  } }
  const reach = new Reach({ nav, bot, goals })
  nav.goto = reach.goto.bind(reach)
  const use = createUse({ net, nav, bot, goals, mode: () => 'on', bag: () => ({}), tod: () => 1000 })
  nav.travel = { net, use, prefer: use.prefer }
  const first = await D.attempt(nav, goal, emit)
  assert.equal(first.ok, false)
  assert.equal(reach.stats.escalations, 0)
  emit({ kind: 'sample', during: true })
  emit({ kind: 'done', ok: false })
  assert.ok(D.qualifies(trace))
  assert.ok(!D.qualifies([...trace, { kind: 'goal' }]))
  assert.ok(!D.qualifies([...trace, { kind: 'died' }]))
  trace.length = 0
  const ready = D.snapshot(nav.travel)
  emit({ kind: 'ready', ...ready })
  const r = await D.attempt(nav, goal, emit)
  assert.equal(r.via, 'verified-route')
  assert.equal(reach.stats.escalations, 0)
  emit({ kind: 'done', ...r })
  emit({ kind: 'goal' })
  const keys = [Object.values(ready.routes)[0].key]
  assert.equal(D.audit(trace, keys), false, 'missing server observation')
  const vertex = trace.find(e => e.stage === 'vertex')
  trace.push({ kind: 'sample', during: true, action: 'probe', pos: [-186, 64, -39], t: vertex.t + 1 })
  assert.ok(D.audit(trace, keys))
  assert.equal(D.audit(trace.filter(e => e !== vertex), keys), false)
  vertex.waypoint[0]++
  assert.equal(D.audit(trace, keys), false)
  reach.detach()
})

test('route identity ignores counters but includes direction and interior geometry', () => {
  const s = { id: 's3', mode: 'walk', points: [[0, 64, 0], [1, 64, 1], [30, 64, 0]] }
  const key = D.content(s).key
  assert.equal(key, D.content({ ...s, id: 's42' }).key)
  assert.notEqual(key, D.content({ ...s, points: s.points.slice().reverse() }).key)
  s.points[1][2]++
  assert.notEqual(key, D.content(s).key)
})

test('reset refuses an extra file, loaded obstacle or segment, retained refuses changed content', () => {
  const files = { 'profile.json': '', 'goals.json': '', 'zone.json': '', 'strategy.md': '' }
  const empty = { routes: {}, obstacles: {} }
  D.checkLaunch(empty, files)
  assert.throws(() => D.checkLaunch(empty, { ...files, 'travel-network.json': '' }))
  assert.throws(() => D.checkLaunch({ ...empty, obstacles: { a: { n: 1 } } }, files))
  assert.throws(() => D.checkLaunch({ ...empty, routes: { s3: {} } }, files))
  assert.throws(() => D.checkLaunch({ ...empty, routes: { s3: 'changed' } }, files, { ...empty, routes: { s3: 'old' } }))
})
