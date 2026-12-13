'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const cp = require('child_process')
const register = require('../brain/runlog')
const { botEnv } = require('../tools/offline/lib/runner')
const sha = '123456789' + 'a'.repeat(31)

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runlog-pin-'))
  const git = path.join(root, '.git'), head = path.join(git, 'HEAD')
  fs.mkdirSync(git)
  const original = process.env
  process.env = { offline_runlog_commit: sha, OFFLINE_RUNLOG_COMMIT: sha }
  t.after(() => { process.env = original; fs.rmSync(root, { recursive: true, force: true }) })
  const calls = []
  let clock = 0, timer
  t.mock.method(cp, 'execFileSync', (file, args) => {
    calls.push([file, args[0]])
    return args[0] === 'log' ? 'subject' : clock ? 'bbbbbbbbb' : 'aaaaaaaaa'
  })
  t.mock.method(global, 'setInterval', (fn, ms) => { if (ms === 61000) timer = fn; return 1 })
  const bot = { time: { day: 0 } }
  const api = { bot, repoRoot: root, statePath: rel => path.join(root, rel), now: () => clock }
  function tick() { clock += 61000; bot.time.day++; timer() }
  const rows = () => fs.readFileSync(path.join(root, 'runlog', 'commits.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  return { root, git, head, calls, api, bot, tick, rows }
}

for (const campaign of [null, { id: 'test', epoch: 1 }]) {
  test('prepared ' + (campaign ? 'campaign working copy' : 'offline archive') + ' reads HEAD once and never invokes Git', t => {
    const r = fixture(t)
    const commit = sha + (campaign ? '+changes' : '')
    fs.writeFileSync(r.head, commit + '\n')
    process.env = botEnv(r.root, 25630, { commit, campaign })
    assert.equal(process.env.OFFLINE_RUNLOG_COMMIT, commit)
    assert.equal(process.env.offline_runlog_commit, undefined)
    const read = fs.readFileSync
    let reads = 0
    t.mock.method(fs, 'readFileSync', (file, ...args) => {
      if (file === r.head) reads++
      return read(file, ...args)
    })
    const mod = register(r.api)
    mod.start()
    for (let day = 1; day <= 100; day++) {
      r.tick()
      assert.deepEqual(r.bot._runInfo.dayCommits(day - 1), ['123456789'])
    }
    assert.deepEqual(r.bot._runInfo.dayCommits(0), [])
    assert.deepEqual(r.rows(), [{ t: 0, day: 0, commit: '123456789', subject: null }])
    assert.equal(reads, 1)
    assert.deepEqual(r.calls, [])
    mod.stop()
  })
}

test('runner drops ambient and malformed pins', t => {
  const r = fixture(t)
  for (const commit of [undefined, '123456789', sha + '+other']) {
    const env = botEnv(r.root, 25630, { commit })
    assert.equal(Object.keys(env).some(k => /^OFFLINE_RUNLOG_COMMIT$/i.test(k)), false)
  }
})

for (const [name, override, head = sha] of [
  ['missing pin', { OFFLINE_RUNLOG_COMMIT: undefined }],
  ['invalid pin', { OFFLINE_RUNLOG_COMMIT: '123456789' }, '123456789'],
  ['different full revision', {}, sha + '+changes'],
  ['missing HEAD', {}, null],
  ['no bench port', { BENCH_PORT: undefined }],
  ['live world', { BOT_WORLD_ID: 'live:test' }],
  ['detached checkout', {}]
]) {
  test(name + ' retains Git refresh and subjects', t => {
    const r = fixture(t)
    process.env = { ...botEnv(r.root, 25630, { commit: sha }), ...override }
    if (head) fs.writeFileSync(r.head, head + '\n')
    if (name === 'detached checkout') fs.mkdirSync(path.join(r.git, 'objects'))
    const mod = register(r.api)
    mod.start()
    r.tick()
    assert.deepEqual(r.calls, [['git', 'rev-parse'], ['git', 'log'], ['git', 'rev-parse'], ['git', 'log']])
    assert.deepEqual(r.rows().map(x => [x.commit, x.subject]), [['aaaaaaaaa', 'subject'], ['bbbbbbbbb', 'subject']])
    mod.stop()
  })
}

test('injected readers still override a valid pin', t => {
  const r = fixture(t)
  fs.writeFileSync(r.head, sha + '\n')
  process.env = botEnv(r.root, 25630, { commit: sha })
  const mod = register({ ...r.api, readCommit: () => 'hook' + r.bot.time.day, readSubject: () => 'test' })
  mod.start()
  r.tick()
  assert.deepEqual(r.rows().map(x => [x.commit, x.subject]), [['hook0', 'test'], ['hook1', 'test']])
  assert.deepEqual(r.calls, [])
  mod.stop()
})
