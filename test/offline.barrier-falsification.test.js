'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { makeSim, Vec3 } = require('./nav.helpers')
const { observe, sample, compare, run, score, advance } = require('../tools/offline/barrier-falsification')

test('adding an occluded wall cannot change first-hit evidence', () => {
  const sim = makeSim({ pos: [3.5, 64, 6.5] })
  try {
    const read = () => observe(sim.bot, new Vec3(30.5, 64, 6.5))
    sim.fill(6, 64, -8, 6, 66, 24, 'stone')
    const before = read()
    assert.equal(before.sights.length, 25)
    assert.equal(before.sights[12].x, 6)
    sim.fill(7, 64, -8, 7, 66, 24, 'gold_block')
    assert.deepEqual(read(), before)
  } finally {
    sim.dispose()
  }
})

test('reverse views fail the side check even with goal equality isolated', () => {
  const a = sample([4, 6]), b = sample([8, 6], { goal: -18 })
  // Unit probe only. Remove the goal veto after sampling the actual reverse sight.
  assert.deepEqual(compare(a, { ...b, to: a.to }), { counts: [7, 7, 7], candidate: 'split' })
})

test('fixed cases preserve errors and distinguish abstention from rejection', () => {
  const rows = run()
  assert.equal(rows.length, 12)
  assert.deepEqual(rows.map(r => [r.cell, r.proximity, r.candidate].map(s => s[0]).join('')),
    ['mmm', 'msm', 'smm', 'ssm', 'mms', 'mms', 'mmm', 'mma', 'mss', 'sss', 'mma', 'mma'])
  assert.deepEqual(score(rows, 'candidate'), {
    matches: 4, splits: 0, falseMerges: 1, rejected: 4, unknownCalls: 0, abstentions: [0, 1, 2]
  })
  assert.equal(advance(rows), false)
  const corrected = rows.map(r => r.name === 'opening' ? { ...r, candidate: 'split' } : r)
  assert.equal(advance(corrected), true)
})
