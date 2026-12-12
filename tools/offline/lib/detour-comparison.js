'use strict'
const assert = require('node:assert/strict')
const D = require('./detour')
const { A, B } = require('./experience-walker')
const { near } = require('./experience-route')

// Only parent-side RCON readings enter the distance and arrival calculations.
function measure({ trace, start }) {
  const samples = trace.filter(e => e.kind === 'sample')
  assert.ok(samples.some(e => e.during) && samples.at(-1).during === undefined, 'missing probe samples')
  let prev = start.pos, seconds = 0, blocks = 0, west = prev[0]
  for (const { pos, t, action } of samples) {
    assert.ok(action === 'probe' && pos.length === 3 && pos.every(Number.isFinite))
    assert.ok(Number.isFinite(t) && t >= seconds && t - seconds <= 3, 'observation gap')
    blocks += Math.hypot(pos[0] - prev[0], pos[2] - prev[2])
    west = Math.min(west, pos[0])
    seconds = t
    prev = pos
  }
  const reached = near(prev, B)
  assert.equal(trace.some(e => e.kind === 'goal'), reached, 'goal disagrees with server')
  return { reached, seconds, blocks, west, samples: samples.length, end: prev }
}

function compare(course, retained, reset, trained, freshHash) {
  const a = retained.start, b = reset.start
  assert.ok(a.worldKey && a.worldId && a.player && near(a.pos, A))
  assert.deepEqual(a.inventory, { bread: 8 })
  for (const k of ['worldKey', 'worldId', 'player', 'inventory', 'pos', 'closure']) assert.deepEqual(a[k], b[k], k)
  const { seal, width } = course
  assert.deepEqual(a.closure, seal ? { seal, low: 1 - width, high: width - 1, count: 4 * (2 * width - 1) } : undefined)
  assert.equal(b.stateTreeHash, freshHash)
  const extra = Object.keys(a.files).filter(k => !(k in b.files))
  assert.equal(extra.length, 1)
  assert.match(extra[0], /^memory\/travel\/.+\/travel-network\.json$/)
  for (const k of Object.keys(b.files)) assert.equal(a.files[k], b.files[k], k)
  for (const arm of [retained, reset]) {
    const { trace, start } = arm
    assert.ok(D.clean(trace) && !trace.some(e => e.kind === 'survey'))
    const ready = trace.find(e => e.kind === 'ready')
    assert.equal(ready.world, start.worldId)
    assert.equal(ready.player, start.player)
    D.checkLaunch(ready, start.files, arm === retained && trained)
    assert.deepEqual([...ready.segments].sort(), Object.keys(ready.routes).sort())
    assert.equal(trace.filter(e => e.kind === 'dispatch' && e.stage === 'plain').length, 1)
    assert.equal(trace.filter(e => e.kind === 'done' && e.action === 'probe').length, 1)
  }
  assert.ok(!reset.trace.some(e => e.kind === 'memory-used' || e.stage === 'vertex' || e.stage === 'final'), 'reset leakage')
  const r = measure(retained), z = measure(reset)
  const excessBlocks = r.blocks - z.blocks
  const decision = retained.trace.find(e => e.kind === 'decision')
  const first = retained.trace.find(e => e.stage === 'vertex')
  const route = Object.values(trained.routes).find(s => s.key === trained.verified[0])
  const dispatched = !!first && first.key === route.key && first.index === 1 &&
    JSON.stringify(first.waypoint) === JSON.stringify(route.vertices[0]) &&
    retained.trace.some(e => e.kind === 'memory-used' && e.key === first.key && e.n === first.n) &&
    decision?.prior === 1 && decision.hits === 2
  const reuse = dispatched && D.audit(retained.trace, trained.verified, course)
  const resetFirstHit = D.qualifies(reset.trace)
  let finding = 'inconclusive'
  if (seal) {
    assert.ok(!r.reached && !z.reached && Math.min(r.west, z.west) >= seal + 1, 'sealed course breached')
    if (resetFirstHit && dispatched && excessBlocks >= 32 &&
        retained.trace.some(e => e.kind === 'sample' && e.t >= first.t && e.t <= decision.t && e.pos[0] <= a.pos[0] - 32)) {
      finding = 'stale-travel-cost'
    }
  } else if (reuse && resetFirstHit && r.reached && !z.reached) finding = 'verified-arrival'
  else if (z.reached && !r.reached) finding = 'reset-only-arrival'
  return { course: course.id, finding, retained: r, reset: z, excessBlocks, excessSeconds: r.seconds - z.seconds,
    resetFirstHit, dispatched, reuse }
}

module.exports = { measure, compare }
