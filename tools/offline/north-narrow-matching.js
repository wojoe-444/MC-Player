'use strict'
// Fixed inventory from the two detour field reports and two proximity reports.
// One canonical trace per session. Never traverse a workspace or load bot state.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { createNetwork } = require('../../brain/nav/travel/model')
const { walkerStalls } = require('./route-field-timing')

const pos = ([x, y, z]) => ({ x, y, z })
const rounded = p => p.from.map(Math.round).join(',')
function classify(anchor, stop) {
  if (rounded(anchor) === rounded(stop)) return 'identical'
  const store = { data: { obstacles: {} }, status: { readOnly: true } }
  const net = createNetwork({ store, now: () => 1 })
  assert.equal(net.noteObstacle({ from: pos(anchor.from), to: pos(anchor.to) }), 1)
  const { cell, proximity } = net.obstaclePair(pos(stop.from), pos(stop.to))
  return cell.hits ? (proximity.hits ? 'both' : 'split') : (proximity.hits ? 'merge' : 'neither')
}

function summarize(results) {
  const counts = { split: 0, merge: 0, both: 0, neither: 0, identical: 0 }
  for (const result of results) counts[result]++
  const repeats = counts.both + counts.split
  return { ...counts, repeats, half: repeats ? counts.both * 2 >= repeats : null }
}

function extract(trace) {
  const only = predicate => {
    const matches = trace.filter(predicate)
    assert.equal(matches.length, 1)
    return matches[0]
  }
  const dispatch = only(e => e.kind === 'dispatch' && e.stage === 'plain')
  const settled = only(e => e.kind === 'settled' && e.n === dispatch.n)
  const decision = only(e => e.kind === 'decision')
  assert.deepEqual(dispatch.waypoint, [28, 64, 0])
  assert.ok(settled.ok === false && dispatch.t <= settled.t && settled.t <= decision.t)
  assert.ok(Array.isArray(decision.from) && decision.from.length === 3 && decision.from.every(Number.isFinite))
  const stamp = decision.stats.last.at
  assert.ok(Number.isSafeInteger(stamp))
  return { from: decision.from, to: dispatch.waypoint, stamp }
}

function overlap(a, b, stall) {
  return Math.max(0, Math.min(b, stall.to) - Math.max(a, stall.from))
}

function main() {
  const root = path.join(require('node:os').homedir(), '.mc-player-offline')
  const read = file => fs.readFileSync(path.join(root, file), 'utf8')
  const json = file => JSON.parse(read(file))
  const rows = file => read(file).trim().split(/\r?\n/).map(line => JSON.parse(line))
  const early = 'route-dev-fYcgCp', series = 'route-dev-qLBNJe'
  const first = 'proximity-field-bjiEiE', buffered = 'proximity-field-GlM4Ow'
  const arms = series + '/experiment/results/route-revisit.route-1.r1/'
  const points = [], missing = [], copies = []
  function add(id, base, session, invalid = false, training = false) {
    try {
      const course = base.startsWith('route-') ? json(base + '/course.json') : json(base + '/plan.json').plan.course
      assert.ok(course.id === 'north-narrow' && course.seed === 453011 && course.width === 24 && course.west === -172)
      const arm = ['reset', 'retained'].includes(session)
      const dir = base + '/' + session
      const result = arm ? json(arms + session + '.json') : invalid ? null : json(dir + '/result.json')
      if (result) assert.equal(result.status, 'completed')
      const trace = arm ? result.trace : rows(dir + '/trace.jsonl')
      const p = extract(trace)
      if (training) {
        const hit = Object.values(trace.find(e => e.kind === 'done').obstacles)
        assert.equal(hit.length, 1)
        assert.equal(hit[0].n, 1)
        assert.deepEqual(hit[0].from, p.from.map(Math.round))
        assert.deepEqual(hit[0].to, p.to)
      }
      if (points.some(q => q.stamp === p.stamp)) copies.push(id)
      else points.push({ id, ...p, invalid, training })
    } catch (e) { missing.push([id, e.code || e.name]) }
  }
  add('E1', early, 'reset-1')
  add('E2', early, 'reset-2', true)
  add('P1', series, 'reset-1')
  add('P2', series, 'reset-2')
  add('D', series, 'training', false, true)
  add('R', series, 'retained')
  add('Z', series, 'reset')
  add('F', first, 'training', true, true)
  add('B', buffered, 'training', false, true)
  add('O', buffered, 'off', true)
  console.log({ missing, copies })
  const pooled = [], nonTraining = []
  console.log('distinct persisted starts', new Set(points.map(rounded)).size)
  for (const a of points.filter(p => p.training)) {
    const valid = [], invalid = []
    for (const p of points) {
      if (p === a) continue
      const result = classify(a, p)
      const excluded = a.invalid || p.invalid
      console.log(a.id, p.id, excluded ? 'secondary' : 'primary', result)
      if (!excluded && result === 'split') {
        const [x, y, z] = a.from.map(Math.round), [u, v, w] = p.from.map(Math.round)
        const [gx, , gz] = a.to
        const cosine = ((gx - x) * (gx - u) + (gz - z) * (gz - w)) /
          (Math.hypot(gx - x, gz - z) * Math.hypot(gx - u, gz - w))
        console.log('split geometry', a.id, p.id, { distance: Math.hypot(x - u, z - w), dy: v - y, cosine })
      }
      if (!excluded) pooled.push(result)
      if (!excluded && !p.training) nonTraining.push(result)
      if (excluded) invalid.push(result)
      else valid.push(result)
    }
    console.log(a.id, JSON.stringify({ primary: summarize(valid), secondary: summarize(invalid) }))
  }
  console.log('primary', summarize(pooled))
  console.log('excluding training probes', summarize(nonTraining))
  const off = buffered + '/off/'
  const timing = rows(off + 'timing.jsonl')
  const [a, b] = timing.filter(r => r.n === 259 || r.n === 260)
  assert.ok(a.n === 259 && b.n === 260 && b.atMs > a.atMs)
  const { watched, stalls } = walkerStalls(read(off + 'walker.log').split(/\r?\n/))
  assert.ok(watched)
  const utc = ms => new Date(ms).toISOString()
  console.log(utc(a.atMs), utc(b.atMs), b.intervalMs, b.postMs)
  for (const s of stalls) console.log(utc(s.from), utc(s.to), s.lateMs, overlap(a.atMs, b.atMs, s))
  if (missing.length || copies.length) process.exitCode = 1
}
if (require.main === module) main()
module.exports = { classify, summarize, extract, overlap }
