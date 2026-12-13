'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const canary = require('../tools/offline/lib/fs-canary')
const { report } = require('../tools/offline/fs-latency')
const enabled = { campaign: {}, ignoreWorld: false, fsCanary: true, hostCanary: true }

function temp(t) {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'fs-canary-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('requires both opt-ins and a guarded ordinary campaign', () => {
  for (const override of [{ campaign: null }, { ignoreWorld: true }, { fsCanary: false },
    { hostCanary: false }, { field: {} }, { woodProbe: {} }, { sc: { projectTrial: true } },
    { guardEveryMs: 1 }, { worldUp: () => false }]) {
    assert.equal(canary.start({ ...enabled, ...override }, '.'), null)
  }
})

test('abort stops an independent worker, leaving only sanitized exclusive evidence', async t => {
  const dir = temp(t), file = path.join(dir, 'fs-canary.jsonl')
  const stop = canary.start(enabled, dir)
  try {
    for (let i = 0; i < 100 && !fs.statSync(file, { throwIfNoEntry: false })?.size; i++) await delay(20)
  } finally { await stop() }
  const raw = fs.readFileSync(file, 'utf8')
  const rows = raw.trim().split('\n').map(JSON.parse)
  assert.deepEqual(rows.pop(), { complete: rows.length })
  assert.deepEqual(Object.keys(rows[0]), ['seq', 'atMs', 'gapMs', 'waitMs', 'startMs', 'endMs', 'times'])
  assert.deepEqual(Object.keys(rows[0].times), canary.phases)
  assert.ok(Object.values(rows[0].times).every(ms => Number.isFinite(ms) && ms >= 0))
  await canary.start(enabled, dir)()
  assert.equal(fs.readFileSync(file, 'utf8'), raw)
  assert.deepEqual(fs.readdirSync(dir), ['fs-canary.jsonl'])
})

test('failed operations clean up only the owned file', t => {
  const dir = temp(t)
  for (const method of ['writeFileSync', 'renameSync', 'statSync']) {
    const io = Object.create(fs)
    io[method] = () => { throw Error('private') }
    assert.throws(() => canary.probe(dir, io))
    assert.deepEqual(fs.readdirSync(dir), [])
  }
  const file = path.join(dir, 'a')
  fs.writeFileSync(file, 'original')
  assert.throws(() => canary.probe(dir))
  assert.equal(fs.readFileSync(file, 'utf8'), 'original')
})

function fixture(dir, mode = 'rename') {
  const host = (mode === 'timer' ? [1000, 4000, 5000] : [1000, 2000, 3000, 4000, 5000])
    .map((atMs, i, all) => ({ atMs, gapMs: i ? atMs - all[i - 1] : null }))
  const probe = [1000, 4000, 5000].map((atMs, i) => {
    const times = Object.fromEntries(canary.phases.map(p => [p, 0]))
    if (!i && mode === 'rename') times.rename = 2000
    return { seq: i + 1, atMs, startMs: atMs, endMs: atMs + times.rename,
      gapMs: [null, 3000, 1000][i], waitMs: [null, mode === 'timer' ? 3000 : 1000, 1000][i], times }
  })
  const lag = { truncated: false, rows: [{ at: 3000, ms: 1800, kind: 'timer', source: 'private' }] }
  function save() {
    const write = (name, rows) => fs.writeFileSync(path.join(dir, name), rows.map(r => JSON.stringify(r)).join('\n') + '\n')
    write('host-canary.jsonl', host)
    write('fs-canary.jsonl', [...probe, { complete: probe.length }])
    write('result.json', [{ clientLag: { private: lag } }])
  }
  save()
  return { host, probe, lag, save }
}

test('same probe gap separates a slow rename from timer starvation', t => {
  const dir = temp(t)
  fixture(dir)
  const result = report(dir)
  assert.doesNotMatch(JSON.stringify(result), /private/)
  assert.equal(result.windows[0].signal, 'filesystem')
  assert.deepEqual(result.windows[0].slow, [{ phase: 'rename', ms: 2000, endDeltaMs: 0 }])
  fixture(dir, 'timer')
  const [timer] = report(dir).windows
  assert.equal(timer.signal, 'timer')
  assert.equal(timer.timerLateMs, 2000)
  assert.equal(timer.hostGapMs, 3000)
  assert.deepEqual(timer.slow, [])
})

test('an earlier rename cannot explain a later client window, overlapping delays are mixed', t => {
  const dir = temp(t)
  const f = fixture(dir)
  f.lag.rows.push({ at: 4600, ms: 1200, kind: 'stall' })
  f.save()
  assert.equal(report(dir).windows[1].signal, 'no-slow-sample')
  f.host.splice(1, 2)
  f.host[1].gapMs = 3000
  f.save()
  assert.equal(report(dir).windows[0].signal, 'mixed')
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ aborted: 'private', clientLag: { x: f.lag } }))
  assert.deepEqual(report(dir), { signal: 'unknown' })
})

test('missing, torn, internally inconsistent or uncovered evidence is unknown', t => {
  const dir = temp(t)
  const unknown = () => assert.deepEqual(report(dir), { signal: 'unknown' })
  unknown()
  for (const change of [
    f => f.host.splice(1, 1), f => f.probe.splice(1, 1),
    f => { delete f.probe[0].times.rename }, f => { f.lag.truncated = true },
    f => { f.lag.rows[0].at = 6000 }, f => { f.lag.rows = [] }
  ]) {
    const f = fixture(dir)
    change(f)
    f.save()
    unknown()
  }
  for (const name of ['host-canary.jsonl', 'fs-canary.jsonl', 'result.json']) {
    fixture(dir)
    fs.appendFileSync(path.join(dir, name), '{"private"')
    unknown()
  }
})
