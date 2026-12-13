'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { classify, summarize, extract, overlap } = require('../tools/offline/north-narrow-matching')
const point = (x, y = 64, goal = 28) => ({ from: [x, y, 0], to: [goal, 64, 0] })

test('single-anchor production hits, raw cell boundary and persisted equality', () => {
  const a = point(11.4)
  assert.equal(classify(a, point(10)), 'both')
  assert.equal(classify(a, point(12)), 'merge')
  assert.equal(classify(a, point(1)), 'split')
  assert.equal(classify(a, point(20)), 'neither')
  assert.equal(classify(a, point(11.2)), 'identical')
  assert.equal(classify(point(11.9), point(13)), 'merge')
})
test('opposite bearings and height changes cannot earn proximity hits', () => {
  assert.equal(classify(point(3, 64, 4), point(5, 64, 4)), 'split')
  assert.equal(classify(point(3), point(4, 65)), 'split')
})
test('only same-cell repeats enter the inclusive half threshold', () => {
  assert.equal(summarize(['merge', 'identical']).half, null)
  assert.equal(summarize(['both', 'split', 'neither']).half, true)
  assert.equal(summarize(['split', 'merge']).half, false)
})
test('a sample cannot replace a missing decision', () => {
  assert.throws(() => extract([{ kind: 'dispatch', stage: 'plain', n: 1 },
    { kind: 'settled', n: 1 }, { kind: 'sample', pos: [1, 64, 0] }]))
})
test('interval overlap can precede the actual stall log line', () => {
  assert.equal(overlap(3, 7, { from: 1, to: 8 }), 4)
  assert.equal(overlap(3, 7, { from: 8, to: 10 }), 0)
})
