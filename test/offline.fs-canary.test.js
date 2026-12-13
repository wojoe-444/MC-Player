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

function ironBaseline() {
  const { request, version } = require('../tools/offline/lib/baseline-canaries')
  const sc = require('../tools/offline/scenarios').scenarios.find(s => s.name === 'iron-shaft-round-trip')
  const world = require('../tools/offline/worlds').DEV[0]
  const commit = 'a'.repeat(40)
  const flags = request({ list: [sc], set: 'dev', hostCanary: true, fsCanary: true })
  const manifest = require('../tools/offline/lib/manifest').runManifest({
    cond: { scenario: sc.name }, code: { commit }, world, fresh: true, bedVersion: version('test', flags)
  })
  return { ...flags, sc, world, commit, manifest, ignoreWorld: false }
}

test('baseline requires a paired dev iron request and a guarded, pinned ordinary run', t => {
  const { request } = require('../tools/offline/lib/baseline-canaries')
  const host = require('../tools/offline/lib/host-canary')
  const o = ironBaseline(), dir = temp(t)
  assert.equal(request({}), null)
  for (const override of [{ set: 'legacy' }, { set: 'acceptance' }, { allowAcceptance: true },
    { list: [o.sc, o.sc] }, { list: [{ name: 'other' }] }, { hostCanary: false }, { fsCanary: false }]) {
    assert.throws(() => request({ ...o, list: [o.sc], set: 'dev', ...override }))
  }
  for (const override of [{ baselineCanaries: undefined }, { hostCanary: 1 }, { fsCanary: false },
    { ignoreWorld: true }, { ignoreWorld: undefined }, { ports: {} }, { guardEveryMs: 0 }, { worldUp: () => false },
    { field: {} }, { woodProbe: {} }, { sc: { ...o.sc, projectTrial: {} } }, { bots: ['ozo'] }, { campaign: {} },
    { world: { ...o.world, set: 'acceptance' } }, { manifest: null }, { commit: 'HEAD' },
    { manifest: { ...o.manifest, fresh: false } }, { manifest: { ...o.manifest, bedVersion: 'test' } }]) {
    for (const worker of [host, canary]) assert.equal(worker.start({ ...o, ...override }, dir), null)
  }
  assert.deepEqual(fs.readdirSync(dir), [])
})

test('dev iron workers close on early stop and remove scratch', async t => {
  const o = ironBaseline(), dir = temp(t)
  const stopHost = require('../tools/offline/lib/host-canary').start(o, dir)
  const stopProbe = canary.start(o, dir)
  const files = ['fs-canary.jsonl', 'host-canary.jsonl']
  try {
    for (let i = 0; i < 150 && !files.every(f => fs.statSync(path.join(dir, f), { throwIfNoEntry: false })?.size); i++) await delay(20)
  } finally { await Promise.all([stopProbe(), stopHost()]) }
  assert.deepEqual(fs.readdirSync(dir).sort(), files)
  assert.equal(require('../tools/offline/lib/host-canary').start(o, dir), null)
  const rows = fs.readFileSync(path.join(dir, files[0]), 'utf8').trim().split('\n').map(JSON.parse)
  assert.deepEqual(rows.pop(), { complete: rows.length })
  assert.ok(rows.length && fs.statSync(path.join(dir, files[1])).size)
})

test('partial abort keeps only bracketed measurements, never emits a score or changes strict reporting', t => {
  const { partialReport } = require('../tools/offline/fs-latency')
  const dir = temp(t), f = fixture(dir)
  const file = path.join(dir, 'result.json')
  const save = overrides => fs.writeFileSync(file, JSON.stringify({ outcome: 'aborted', aborted: 'private',
    pass: false, clientLag: { private: f.lag }, ...overrides }))
  const unknown = { incomplete: true, signal: 'unknown' }
  assert.deepEqual(partialReport(dir), unknown)
  f.lag.rows.push({ at: 1800, ms: 1000, kind: 'timer' }, { at: 5100, ms: 1100, kind: 'stall' })
  save()
  const before = fs.readFileSync(file)
  const r = partialReport(dir)
  assert.deepEqual(Object.keys(r), ['incomplete', 'windows'])
  assert.equal(r.incomplete, true)
  assert.deepEqual(r.windows.map(w => w.signal), ['filesystem', 'unknown', 'unknown'])
  assert.doesNotMatch(JSON.stringify(r), /private|pass|score|outcome/)
  assert.deepEqual(report(dir), { signal: 'unknown' })
  assert.deepEqual(fs.readFileSync(file), before)
  for (const change of [{ outcome: 'pass' }, { aborted: '' }, { pass: true }, { error: 'private' },
    { fixtureInvalid: true }, { clientLag: { x: { ...f.lag, truncated: true } } }]) {
    save(change)
    assert.deepEqual(partialReport(dir), unknown)
  }
  for (const name of ['host-canary.jsonl', 'fs-canary.jsonl']) {
    f.save()
    save()
    const evidence = path.join(dir, name)
    fs.appendFileSync(evidence, '{"private"')
    assert.deepEqual(partialReport(dir).windows.map(w => w.signal), ['unknown', 'unknown', 'unknown'])
    fs.unlinkSync(evidence)
    assert.deepEqual(partialReport(dir).windows.map(w => w.signal), ['unknown', 'unknown', 'unknown'])
  }
})

test('instrumentation leaves ordinary keys intact and gives diagnostics a separate run key', () => {
  const { version } = require('../tools/offline/lib/baseline-canaries')
  const { runManifest } = require('../tools/offline/lib/manifest')
  const o = ironBaseline()
  const options = { cond: o.manifest.conditions, code: o.manifest.code, world: o.world }
  const plain = runManifest({ ...options, bedVersion: 'test' })
  assert.equal(version('test', null), 'test')
  assert.equal(plain.conditionKey, o.manifest.conditionKey)
  assert.notEqual(plain.runKey, o.manifest.runKey)
})
