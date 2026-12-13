'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { capture } = require('../tools/offline/lib/client-lag')
const preload = fs.readFileSync(require.resolve('../tools/bench/offline-preload'), 'utf8')
const runner = fs.readFileSync(require.resolve('../tools/offline/lib/runner'), 'utf8')

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'lighting-progress-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const pending = []
  function client(pid, enabled = true) {
    let now = 0
    const proc = { pid, env: enabled ? { OFFLINE_LIGHTING_PROGRESS: '1' } : {},
      hrtime: { bigint: () => BigInt(now) * 1000000n } }
    const disk = {
      appendFileSync(file, data) { assert.equal(file, 'idle.log'); fs.appendFileSync(path.join(dir, file), data) },
      appendFile(file, data) { pending.push(data) }
    }
    vm.runInNewContext(preload, { process: proc, require: name => name === 'module' ? {} : disk })
    proc._offlineBrainStartup('require')
    proc._offlineBrainStartup('done')
    return ms => {
      const mark = proc._offlineLightingSave()
      mark('write')
      if (ms == null) return
      now += ms
      mark('rename')
      mark('ok')
    }
  }
  function flush(rows = pending) {
    fs.writeFileSync(path.join(dir, 'offline-lighting.log'), rows.join(''))
  }
  return { dir, client, pending, flush }
}

test('ordinary preload cannot distinguish below threshold, never invoked and interrupted', t => {
  const { dir, client, pending } = fixture(t)
  const save = client(1, false)
  const before = capture(dir)
  save(999)
  save(null)
  assert.deepEqual(pending, [])
  assert.deepEqual(capture(dir), before)
  assert.equal(capture(dir, 1).lightingTruncated, true)
})

test('paired capture counts terminal observations, detects dropped markers and retains slow detail', t => {
  const { dir, client, pending, flush } = fixture(t)
  const save = client(1)
  save(999)
  flush()
  const fast = capture(dir, 1)
  assert.deepEqual(fast.lightingProgress, [{ pid: 1, ready: true, started: 1, finished: 1, slow: 0 }])
  assert.deepEqual(fast.lighting, [])
  assert.equal(fast.lightingTruncated, false)
  save(1000)
  flush([...pending].reverse())
  const lag = capture(dir, 1)
  assert.equal(lag.lightingTruncated, false)
  assert.equal(lag.lighting[0].asyncWriteMs, 1000)
  assert.equal(lag.lightingProgress[0].slow, 1)
  for (const row of pending) {
    flush(pending.filter(x => x !== row))
    assert.equal(capture(dir, 1).lightingTruncated, true, row)
  }
  flush(pending.filter(x => !x.startsWith('save 1 1 ')))
  assert.equal(capture(dir, 1).lightingTruncated, true)
  flush([...pending, 'private text\n', 'save 1 3 beg'])
  const torn = capture(dir, 1)
  assert.equal(torn.lightingTruncated, true)
  assert.equal(torn.truncated, false)
  assert.ok(!JSON.stringify(torn).includes('private'))
})

test('runner collection retains an interrupted first client across restart and recorded abort', t => {
  const { dir, client, flush } = fixture(t)
  client(41)(null)
  client(42)(50)
  flush()
  const start = pid => 'SUPERVISOR started join.js pid ' + pid + ' at 2026-12-13T00:00:00.000Z\n'
  fs.writeFileSync(path.join(dir, 'join.log'), start(41) +
    'SUPERVISOR join.js exited (code 1) after 1s; restarting in 3s\n' + start(42))
  const collect = runner.slice(runner.indexOf('function collectRelaunches'), runner.indexOf('const finishFail'))
  const abort = runner.slice(runner.indexOf('if (aborted) { log('), runner.indexOf('// ---- judge'))
  for (const aborted of [null, 'fixture']) {
    const result = vm.runInNewContext('(function () {' + collect + '\ncollectRelaunches();' + abort + '\nreturn base })()', {
      fs, path, runDir: dir, base: {}, recorder: {}, A: [{ id: 'x', botDir: dir }],
      sup: { report: () => ({ x: { events: [{ event: 'start' }] } }) },
      tails: {}, offsets: { x: [0] }, planned: { x: 0 },
      relaunches: require('../tools/offline/lib/relaunches').relaunches,
      require: () => ({ capture }), aborted, log() {}, sc: {}, Sc: { weighFlags() {} }, seconds: 1, many: false, cleanup() {}
    })
    const saved = aborted ? JSON.parse(fs.readFileSync(path.join(dir, 'result.json'))) : result
    assert.equal(saved.relaunches.x.childStarts, 2)
    assert.deepEqual(saved.clientLag.x.lightingProgress, [
      { pid: 41, ready: true, started: 1, finished: 0, slow: 0 },
      { pid: 42, ready: true, started: 1, finished: 1, slow: 0 }
    ])
    assert.equal(saved.clientLag.x.lightingTruncated, true)
  }
})

test('missing client and per-process cap cannot masquerade as clean coverage', t => {
  const { dir, client, pending, flush } = fixture(t)
  const save = client(42)
  flush()
  assert.equal(capture(dir, 2).lightingTruncated, true)
  for (let i = 0; i < 600; i++) save(1)
  assert.equal(pending.length, 1 + 512 * 2 + 1)
  flush()
  assert.equal(capture(dir, 1).lightingTruncated, true)
  flush(['x'.repeat(65536) + '\n', pending[0]])
  assert.equal(capture(dir, 1).lightingTruncated, true)
})

test('runner strips inherited progress and opts in only with the paired recorder', () => {
  const envFunction = runner.slice(runner.indexOf('function botEnv('), runner.indexOf('function startBot('))
  const enable = runner.slice(runner.indexOf('    if (recorder) for (const env'), runner.indexOf('    if (wood) {', runner.indexOf('const envs =')))
  for (const recorder of [undefined, {}]) {
    const envs = vm.runInNewContext(envFunction + "\nconst envs = { x: botEnv('fixture', 1, { name: 'fixture' }) }\n" + enable + '\nenvs', {
      recorder, path, __dirname, SECRET_ENV: /^SECRET/, fs: { mkdirSync() {} },
      process: { env: { OFFLINE_LIGHTING_PROGRESS: '1', offline_lighting_progress: '1' } }
    })
    assert.equal(envs.x.offline_lighting_progress, undefined)
    assert.equal(envs.x.OFFLINE_LIGHTING_PROGRESS, recorder && '1')
  }
})
