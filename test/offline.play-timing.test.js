'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { replay } = require('./offline-guard-cadence.fixture')
const { start } = require('../tools/offline/lib/play-timing')

for (const block of [false, true]) {
  test('play timing preserves sampling and observes ' + (block ? 'a blocked loop' : 'a pending reply'), async () => {
    const options = { delay: 112428, block }
    const plain = await replay({ ...options, diagnostic: false })
    const r = await replay(options)
    assert.equal(plain.timing, undefined)
    assert.deepEqual(r.commands, plain.commands)
    assert.equal(JSON.stringify(r.samples), JSON.stringify(plain.samples))
    assert.equal(r.finished, plain.finished)
    assert.equal(r.samples.at(-1).t, 36.3)
    const t = r.timing
    assert.equal(t.truncated, false)
    assert.deepEqual(t.sleeps.at(-1), [33300, 3000, 36300])
    const sample = t.samples.at(-1)
    assert.deepEqual(sample.commands[0], [36300, 148728])
    assert.equal(sample.commands.length, 6)
    assert.equal(sample.endMs, 148728)
    assert.equal(t.guards[0].spacingMs, null)
    assert.deepEqual(t.guards[1], {
      dueMs: 63001, startMs: 148728, endMs: 149028,
      spacingMs: 115728, latenessMs: 85727, elapsedMs: 300
    })
    assert.equal(t.maxHeartbeatGapMs, block ? 113728 : 1300)
    assert.equal(t.beats.some(at => at > 36300 && at < 148728), !block)
    assert.doesNotMatch(JSON.stringify(t), /fixture|entity|daytime|scoreboard|deaths/)
  })
}

test('supervisor work is separate from sleep and command spans', async () => {
  const { timing } = await replay({ tickCost: 4200 })
  assert.deepEqual(timing.ticks[0], [3000, 7200])
  assert.deepEqual(timing.sleeps[1], [7200, 3000, 10200])
  assert.equal(timing.samples[0].endMs, 3000)
})

for (const second of ['up', 'exception']) {
  test('ordinary guard ' + second + ' ends timing and drains the virtual queue', async () => {
    const r = await replay({ second })
    assert.equal(r.timing.endMs, 63600)
    assert.equal(r.timing.guards.at(-1).endMs, r.finished)
    assert.equal(r.timing.ticks.length, r.samples.length - 1)
    assert.equal(r.checks.at(-1).outcome, second)
    if (second === 'up') assert.match(r.aborted, /live activity detected/)
    else assert.equal(r.error, 'periodic world check failed')
  })
}

test('bounded streams, rejected commands and unknown coverage', async () => {
  let now = 0, callback, cancelled = false
  const timing = start(30000, () => BigInt(now) * 1000000n,
    fn => { callback = fn; return 7 }, id => { cancelled = id === 7 })
  const sample = timing.sample({ cmd: async () => { now++; throw Error('PRIVATE') } })
  await assert.rejects(sample.cmd('PRIVATE'), /PRIVATE/)
  sample.finish()
  for (let i = 0; i < 4100; i++) {
    now += 1000
    callback()
    timing.sleep(3000)()
    timing.tick({ tick() {} })
    timing.guard(() => {})
    timing.sample({}).finish()
  }
  const t = timing.stop()
  assert.ok(cancelled && t.truncated)
  assert.equal(t.maxHeartbeatGapMs, null)
  assert.deepEqual(t.samples[0].commands, [[0, 1]])
  assert.deepEqual([t.beats, t.samples, t.sleeps, t.ticks, t.guards].map(a => a.length), [4096, 1280, 1280, 1280, 256])
  assert.doesNotMatch(JSON.stringify(t), /PRIVATE/)
})

test('a full hour at the fastest ordinary three-second cadence retains the final sample', () => {
  let now = 0, beat
  const timing = start(30000, () => BigInt(now) * 1000000n, fn => { beat = fn; return 1 }, () => {})
  for (let i = 1; i <= 1200; i++) {
    const wake = timing.sleep(3000)
    for (let n = 0; n < 3; n++) { now += 1000; beat() }
    wake()
    timing.sample({}).finish()
    if (i % 11 === 0) timing.guard(() => {})
    timing.tick({ tick () {} })
  }
  const result = timing.stop()
  assert.equal(result.truncated, false)
  assert.equal(result.maxHeartbeatGapMs, 1000)
  assert.equal(result.samples.at(-1).endMs, 3600000)
  assert.equal(result.ticks.length, 1200)
  assert.equal(result.sleeps.length, 1200)
})
