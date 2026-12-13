'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { ray, scan, decide, panel, score } = require('../tools/offline/side-look')

test('ray cannot read past solids, unknown cells, ties or range', () => {
  for (const barrier of ['stone', null]) {
    const seen = []
    function read(x) {
      seen.push(x)
      return x === 1 ? barrier : 'air'
    }
    assert.equal(ray(read, [.5, 65.5, .5], [3.5, 65.5, .5]), null)
    assert.deepEqual(seen, [0, 1])
  }
  const start = [.5, 65.5, .5]
  assert.equal(ray(assert.fail, start, [8.51, 65.5, .5]), null)
  assert.equal(ray(x => { assert.equal(x, 0); return 'air' }, start, [2.5, 65.5, 2.5]), null)
})

test('unseen geometry cannot change the decision and approach uncertainty prevents probing', () => {
  for (const hidden of ['air', 'magma_block']) {
    const view = scan((x, y) => x === 2 ? 'stone' : x > 2 ? hidden : y === 63 ? 'stone' : 'air',
      [.5, 65.62, .5], 1, false)
    assert.deepEqual(view, { approach: 'clear', crossing: 'unknown' })
    assert.equal(decide(view, true), 'probe')
  }
  assert.equal(decide({ approach: 'unknown', crossing: 'unknown' }, true), 'detour')
})

test('paired physics outcomes, certification and continuous tick accounting', () => {
  const rows = panel()
  assert.equal(rows.length, 20)
  for (const r of rows) {
    assert.equal(r.baseline.ticks, 135)
    assert.deepEqual(r.stationary.scans[0], r.active.scans[0])
    assert.equal(r.stationary.action, r.kind === 'wide' ? 'cross' : 'detour')
    const expected = { narrow: 'probe-cross', screen: 'probe-cross', wide: 'cross', 'bad approach': 'detour' }
    assert.equal(r.active.action, expected[r.kind] || 'return')
    for (const p of [r.baseline, r.candidate, r.stationary, r.active]) {
      assert.equal(p.ticks, p.legs.reduce((a, b) => a + b, 0) + p.scans.length)
    }
    if (r.active.action === 'return') {
      assert.deepEqual(r.active.legs, [25, 26, 38, 43, 53])
      assert.equal(r.active.scans[1].crossing, r.kind === 'unloaded' ? 'unknown' : 'veto')
    }
    if (r.kind === 'pit') assert.equal(r.candidate.failure, 'fall')
    if (['hot', 'bad approach'].includes(r.kind)) assert.equal(r.candidate.failure, 'magma')
  }
  assert.deepEqual(score(rows), {
    failures: 0, violations: 0, opportunities: 8, active: 6, stationary: 2,
    activeTicks: 2934, stationaryTicks: 2586, worst: 187/135, probes: 16, returns: 12, reject: true
  })
})
