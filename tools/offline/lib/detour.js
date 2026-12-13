'use strict'
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { waypointsOf } = require('../../../brain/nav/travel/follow')
const { P } = require('../../../brain/nav/travel/model')
const { original } = require('./detour-courses')
const { walls } = original
const xyz = p => [p.x, p.y, p.z]
function content(seg) {
  const points = seg.fast && seg.ok >= 3 ? seg.fast.points : seg.points
  const key = createHash('sha256').update(JSON.stringify([seg.mode, points.map(p => xyz(P(p)))])).digest('hex')
  return { key, line: JSON.stringify(points), vertices: waypointsOf(seg).map(p => xyz(P(p)).map(Math.floor)) }
}
function snapshot(t) {
  return { obstacles: t.net.data.obstacles, routes: Object.fromEntries(Object.entries(t.net.data.segments).map(([id, s]) => [id, content(s)])) }
}

// Observe the real Reach -> prefer -> follow chain. The only intervention is
// cancellation at handback, before Reach can start its terrain-editing planner.
async function attempt(nav, goal, emit) {
  const t = nav.travel, once = nav.gotoOnce, prefer = t.prefer
  let stop = false, active = false, seq = 0
  nav.gotoOnce = async function (g, opts) {
    const pending = once.call(this, g, opts)
    const n = ++seq
    const match = active && /\((\w+) (\d+)\/(\d+)\)$/.exec(opts.label)
    const event = { kind: 'dispatch', n, waypoint: xyz(g), stage: !active ? 'plain' : match ? 'vertex' : 'final' }
    if (match) {
      const [, id, i, total] = match
      const { key } = content(t.net.data.segments[id])
      Object.assign(event, { id, key, index: +i, total: +total })
      emit({ kind: 'memory-used', key, waypoint: xyz(g), n })
    }
    emit(event)
    const r = await pending
    emit({ kind: 'settled', n, ok: r.ok, err: r.err })
    return r
  }
  t.prefer = async function (o) {
    const from = nav.bot.entity.position.clone()
    const prior = t.net.obstacleHits(from, o.target)
    active = true
    let r
    try {
      r = await prefer.call(this, o)
      emit({ kind: 'decision', prior, hits: t.net.obstacleHits(from, o.target), from: xyz(from),
        plain: o.plain.err, via: r?.via, stats: t.use.status() })
      for (const id of r?.legs || []) emit({ kind: 'traverse', edge: content(t.net.data.segments[id]).key })
      return r
    } finally { active = false; stop = !r?.ok }
  }
  try {
    const r = await nav.goto(goal, { label: 'pocket', isAborted: () => stop })
    if (!active && seq === 1 && !stop) emit({ kind: 'decision', bypass: true, ok: r.ok })
    return r
  } finally { nav.gotoOnce = once; t.prefer = prefer }
}

async function walk(action, nav, goals, emit, survey = original.survey) {
  const back = [...survey.slice(0, -1).reverse(), { x: -28, y: 64, z: 0 }]
  const t = nav.travel
  const p = survey.at(-1)
  const goal = q => new goals.GoalNear(q.x, q.y, q.z, 1)
  let r
  if (action === 'probe' || action === 'encounter') r = await attempt(nav, goal(p), emit)
  else {
    for (const q of action === 'return' ? back : survey) {
      r = await nav.goto(goal(q), { label: action, escalate: false })
      emit({ kind: 'survey', target: q, ok: r.ok })
      if (!r.ok) break
      await new Promise(resolve => process.once('message', resolve))
    }
  }
  const plan = action === 'return' && t.route(survey.at(-1))
  const verified = plan.ok && plan.legs.every(l => l.seg.verifiedBy === 'round-trip') ? plan.legs.map(l => content(l.seg).key) : []
  if (action === 'return' || action === 'probe') t.stop()
  const receipt = t.evidence?.on && { session: t.evidence.session, writer: t.evidence.status(), saveErrors: t.store.status.saveErrors }
  emit({ kind: 'done', action, ok: r.ok, via: r.via, err: r.err, verified, ...snapshot(t), ...(receipt && { receipt }) })
}

function clean(trace) {
  return !trace.some(e => ['rule-breach', 'died'].includes(e.kind))
}
function qualifies(trace) {
  const d = trace.find(e => e.kind === 'decision')
  const end = trace.find(e => e.kind === 'done')
  return clean(trace) && d?.prior === 0 && d.hits === 1 && d.stats.notRecurring === 1 &&
    !!d.plain && end?.ok === false && !trace.some(e => ['goal', 'memory-used'].includes(e.kind)) &&
    trace.some(e => e.kind === 'sample' && e.during)
}
function passed(trace, action, course = original) {
  return trace.some(e => e.kind === 'sample' && e.during && e.action === action && e.pos[0] < course.west && course.side * e.pos[2] > course.width)
}
function audit(trace, keys, course = original) {
  const d = trace.find(e => e.kind === 'decision')
  const ready = trace.find(e => e.kind === 'ready')
  const expected = keys.flatMap(key => {
    const route = Object.values(ready.routes).find(r => r.key === key)
    return route.vertices.map((p, i) => [key, i + 1, route.vertices.length, p])
  })
  const vertices = trace.filter(e => e.stage === 'vertex')
  const actual = vertices.map(e => [e.key, e.index, e.total, e.waypoint])
  return clean(trace) && d?.prior === 1 && d.hits === 2 && d.via === 'verified-route' &&
    trace.some(e => e.kind === 'done' && e.ok && e.via === d.via) && trace.some(e => e.kind === 'goal') &&
    expected.length > 0 && JSON.stringify(actual) === JSON.stringify(expected) &&
    vertices.every(v => trace.some(e => e.kind === 'settled' && e.n === v.n && e.ok)) &&
    passed(trace.filter(e => e.t >= vertices[0].t && e.t <= d.t), 'probe', course)
}
function checkLaunch(ready, files, trained) {
  if (trained) {
    assert.deepEqual(ready.routes, trained.routes)
    assert.deepEqual(ready.obstacles, trained.obstacles)
  } else {
    assert.deepEqual(Object.keys(files).sort(), ['goals.json', 'profile.json', 'strategy.md', 'zone.json'])
    assert.deepEqual(ready.segments ?? [], [])
    assert.deepEqual(ready.routes, {})
    assert.deepEqual(ready.obstacles, {})
  }
}
module.exports = { walls, content, snapshot, walk, attempt, qualifies, passed, audit, checkLaunch, clean }
