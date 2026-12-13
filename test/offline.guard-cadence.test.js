'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { replay } = require('./offline-guard-cadence.fixture')

const delay = 112428
const starts = r => r.checks.map(c => c.atMs)
const costs = r => r.checks.map(c => c.elapsedMs)

test('ordinary sampling preserves the strict 30 s boundary and command order', async () => {
  const baseline = await replay()
  const watched = await replay({ watch: true })
  assert.equal(baseline.aborted, null)
  assert.deepEqual(starts(baseline), [33000, 63300])
  assert.deepEqual(starts(watched), starts(baseline))
  assert.deepEqual(watched.commands, baseline.commands)
  assert.equal(watched.samples.length, 22)
  assert.equal(watched.finished, baseline.finished)
})

test('a long synchronous check costs time but is not the start-to-start gap', async () => {
  const r = await replay({ cost: 15605 })
  assert.deepEqual(costs(r), [15605, 15605])
  assert.deepEqual(starts(r), [33000, 63605])
})

for (const block of [false, true]) {
  test(block ? 'a blocked loop also delays the timer' : 'a timer covers a pending reply', async () => {
    const baseline = await replay({ delay, block })
    const watched = await replay({ delay, block, watch: true })
    assert.deepEqual(starts(baseline), [33000, 148728])
    assert.deepEqual(costs(baseline), [300, 300])
    assert.deepEqual(starts(watched), block ? starts(baseline) : [33000, 63001, 93002, 123003])
    assert.ok(costs(watched).every(ms => ms === 300))
    assert.equal(watched.aborted, null)
    assert.deepEqual(watched.commands, baseline.commands)
    assert.equal(watched.samples.length, 12)
    assert.equal(watched.samples.at(-1).t, 36.3) // pre-read timestamp, not receipt
  })
}

test('a reply coinciding with a timer does not trigger two checks', async () => {
  const r = await replay({ delay: 26701, watch: true })
  assert.deepEqual(starts(r), [33000, 63001])
  assert.equal(r.aborted, null)
})

for (const second of ['up', 'exception']) {
  test('timer stops on ' + second + ' before reply and fences late commands', async () => {
    const r = await replay({ delay, second, watch: true })
    assert.equal(r.finished, 63301)
    assert.deepEqual(starts(r), [33000, 63001])
    assert.equal(r.checks.at(-1).outcome, second)
    if (second === 'up') assert.equal(r.aborted, 'live activity detected')
    else assert.equal(r.error, 'periodic world check failed')
    assert.equal(r.samples.length, 11)
    assert.equal(r.commands.length, 67) // includes the already outstanding Pos
  })
}
