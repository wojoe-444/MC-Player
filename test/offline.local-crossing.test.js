'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { sight, observe, scenes, trial, score } = require('../tools/offline/local-crossing')

test('no reads past the first obstruction or unloaded cell, even for diagonal rays', () => {
  for (const stop of [null, 'stone']) {
    let reads = 0
    const result = observe((x, y, z) => {
      reads++
      assert.ok(x <= 2)
      if (x === 2) return stop
      return y === 63 ? 'stone' : 'air'
    })
    assert.ok(reads <= 165 * 12)
    assert.deepEqual(result.visible, [])
    // Oblique targets may be hidden by another cell in the same plane.
    assert.equal(result.states[0], stop ? 'blocked' : 'unknown')
    assert.equal(result.decision, 'unknown')
  }
  const fail = () => assert.fail('out of range')
  assert.equal(sight(fail, [9, 65, 0]), null)
  assert.equal(sight((x, y, z) => x || z ? fail() : 'air', [2.5, 65.62, 2.5]), null)
})

test('serial physics replay preserves rejection and distinguishes fall, contact and obstruction', () => {
  const rows = scenes.map(trial)
  assert.deepEqual(score(rows), {
    total: 24, invalid: 0, controls: 2, clear: 1, unsafe: 0, falseBlocked: 0,
    unknown: 10, chosen: 1, opportunities: 8, deferredSavings: 7,
    visible: 17, visibleSavings: 8, reject: true
  })
  const byId = Object.fromEntries(rows.map(r => [r.id, r]))
  for (const r of rows) assert.equal(r.detour, 125)
  assert.equal(byId.center.times[0], 39)
  assert.equal(byId['center-cut'].decision, 'unknown')
  assert.deepEqual(byId['center-cut'].times, byId.center.times)
  for (const z of [-1, 1]) {
    const row = name => byId[name + (z < 0 ? '-' : '+')]
    assert.equal(row('single').times[z], 71)
    assert.equal(row('far').times[z * 2], 79)
    assert.equal(row('hole').times[z], 'fall')
    assert.equal(row('ledge').times[z], 'fall')
    assert.equal(row('magma').times[z], 'magma')
    assert.equal(row('adjacent').times[z], 'timeout')
    assert.deepEqual(row('head').visible, [])
  }
})
