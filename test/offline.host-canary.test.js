'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { setTimeout: delay } = require('node:timers/promises')
const canary = require('../tools/offline/lib/host-canary')
const enabled = { campaign: {}, hostCanary: true }

function temp(t) {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'canary-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('wall gaps include the timer period and preserve clock jumps and missing memory', () => {
  assert.deepEqual(canary.sample(1000, null, () => 2097153), { atMs: 1000, gapMs: null, freeMiB: 2 })
  assert.deepEqual(canary.sample(17000, 1000, () => { throw Error('private') }),
    { atMs: 17000, gapMs: 16000, freeMiB: null })
  assert.deepEqual(canary.sample(500, 1000, () => NaN), { atMs: 500, gapMs: -500, freeMiB: null })
})

test('requires explicit opt-in and a guarded campaign', () => {
  for (const o of [{ campaign: {} }, { hostCanary: true }, { ...enabled, ignoreWorld: true }])
    assert.equal(canary.start(o, '.'), null)
})

test('worker writes only measurements, closes its file and tolerates unavailable output', async t => {
  const dir = temp(t), file = path.join(dir, 'host-canary.jsonl')
  const stop = canary.start(enabled, dir)
  try {
    for (let i = 0; i < 100 && (!fs.existsSync(file) || !fs.statSync(file).size); i++) await delay(25)
    const row = JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0])
    assert.deepEqual(Object.keys(row), ['atMs', 'gapMs', 'freeMiB'])
    assert.equal(row.gapMs, null)
  } finally { await stop() }
  const before = fs.readFileSync(file)
  const again = canary.start(enabled, dir)
  await delay(200)
  await again()
  assert.deepEqual(fs.readFileSync(file), before)
})

test('a parent that omits cleanup exits naturally with an active worker', t => {
  const dir = temp(t)
  const script = `
    const stop = require(process.argv[1]).start({ campaign: {}, hostCanary: true }, process.argv[2])
    if (!stop) throw Error('worker unavailable')
    const file = require('node:path').join(process.argv[2], 'host-canary.jsonl')
    const timer = setInterval(() => {
      if (require('node:fs').statSync(file, { throwIfNoEntry: false })?.size) clearInterval(timer)
    }, 25)
  `
  const result = spawnSync(process.execPath, ['-e', script, require.resolve('../tools/offline/lib/host-canary'), dir],
    { timeout: 5000, windowsHide: true })
  assert.equal(result.status, 0, String(result.error || result.stderr))
  assert.ok(fs.statSync(path.join(dir, 'host-canary.jsonl')).size)
})

test('host sample spanning a disconnect survives a torn tail, missing windows stay unknown', t => {
  const { readHost } = require('../tools/offline/client-loss')
  const { hostWindow } = require('../tools/offline/lib/client-loss')
  const file = path.join(temp(t), 'host-canary.jsonl')
  assert.equal(readHost(file), null)
  const samples = [canary.sample(0, null, () => 1048576), canary.sample(20000, 0, () => 2097152), canary.sample(45000, 20000, () => 0)]
  fs.writeFileSync(file, samples.map(r => JSON.stringify(r)).join('\n') + '\n{"at')
  const host = readHost(file)
  assert.deepEqual(hostWindow(host, 31000), { maxGapMs: 25000, minFreeMiB: 2 })
  assert.equal(hostWindow(host, 29000), null)
  assert.equal(hostWindow(host, 46000), null)
  fs.appendFileSync(file, '\n')
  assert.equal(readHost(file), null)
})
