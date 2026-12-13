'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { analyse } = require('../tools/offline/relaunch-timeline')

const T0 = Date.UTC(2026, 11, 13, 7, 0, 0)
const at = (s) => new Date(T0 + s * 1000).toISOString()

function runDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relaunch-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.mkdirSync(path.join(dir, 'bot'))
  fs.writeFileSync(path.join(dir, 'bot', 'join.log'), [
    `SUPERVISOR started join.js pid 11 at ${at(0)}`, 'STATE play', 'LOGIN', 'BRAIN loaded',
    'KICKED {"translate":"disconnect.timeout"}', 'END socketClosed', 'SUPERVISOR join.js exited (code 1) after 100s; restarting in 3s',
    `SUPERVISOR started join.js pid 12 at ${at(103)}`, 'STATE play', 'LOGIN', 'BRAIN loaded',
    'ERROR Error: write ECONNABORTED', 'END socketClosed', 'SUPERVISOR join.js exited (code 1) after 60s; restarting in 3s',
    `SUPERVISOR started join.js pid 13 at ${at(166)}`, 'STATE play',
    'ERROR Error: read ECONNRESET', 'END socketClosed', 'SUPERVISOR join.js exited (code 1) after 35s; restarting in 3s',
    `SUPERVISOR started join.js pid 14 at ${at(204)}`
  ].join('\n'))
  const row = (endS, ms, extra) => ({ at: T0 + endS * 1000, ms, ...extra })
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ clientLag: { ozo: { truncated: false, rows: [
    row(10.1, 100, { kind: 'startup', pid: 11, phase: 'require', status: 'ok' }),
    row(12, 1900, { kind: 'startup', pid: 11, phase: 'register', status: 'ok' }),
    row(12.5, 500, { kind: 'startup', pid: 11, phase: 'start', status: 'ok' }),
    row(13, 3000, { kind: 'stall', step: 'stone', task: 'autopilot' }),              // starts with the register phase: includes startup
    row(99, 30000, { kind: 'timer', source: 'brain/placed.js:54:59' }),             // the block that ends just before the kick
    row(110.1, 100, { kind: 'startup', pid: 12, phase: 'require', status: 'ok' }),
    row(160, 49900, { kind: 'startup', pid: 12, phase: 'register', status: 'ok' }),
    row(161, 1000, { kind: 'startup', pid: 12, phase: 'start', status: 'ok' }),
    row(162.8, 52700, { kind: 'stall', step: 'iron', task: 'autopilot' })
  ] } } }))
  // observer: polls every 2 s; it loses 60 s while a brain blocks and 40 s after the last client stopped
  const obs = [[0, 0], [20, 10], [100, 20], [180, 60], [190, 65], [240, 70]]
  fs.writeFileSync(path.join(dir, 'hour-observations.jsonl'), obs.map(([s, n]) => JSON.stringify({ at: T0 + s * 1000, n, missions: { private: true } })).join('\n') + '\n')
  return dir
}

test('lines up lives, startup-inclusive stalls and observer gaps', (t) => {
  const r = analyse(runDir(t))
  assert.deepEqual(r.lives.map(l => [l.pid, l.endClass, l.login, l.brainLoaded]), [[11, 'server-kick', true, true], [12, 'write-aborted', true, true], [13, 'read-reset', false, false], [14, 'running-at-stop', false, false]])
  assert.equal(r.lives[0].spawnToBrainMs, 10000)
  assert.deepEqual(r.lives[0].startupStall, { ms: 3000, step: 'stone', afterStartupMs: 600 })
  assert.deepEqual(r.lives[0].longestNearExit, { kind: 'timer', ms: 30000, source: 'brain/placed.js:54:59', endsBeforeExitMs: 1000 })
  assert.deepEqual(r.lives[1].phases, { require: 100, register: 49900, start: 1000 })
  assert.equal(r.lives[1].startupStall.afterStartupMs, 1800)
  assert.equal(r.lives[2].startupStall, null)
  const w = r.observer.windows.map(x => [x.excessMs, x.brainRunning])
  assert.deepEqual(w, [[60000, true], [40000, false]])
  assert.deepEqual(r.observer.windows[0].clientRows, [{ kind: 'timer', ms: 30000, source: 'brain/placed.js:54:59' }])
  assert.ok(!JSON.stringify(r).includes('private'), 'observer payloads are not copied')
})

test('missing files give empty results instead of throwing', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relaunch-empty-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const r = analyse(dir)
  assert.deepEqual(r.lives, [])
  assert.deepEqual(r.observer.windows, [])
})

test('first callback separates early gameplay stalls even with a reused PID', t => {
  const dir = runDir(t)
  const log = path.join(dir, 'bot', 'join.log')
  fs.writeFileSync(log, fs.readFileSync(log, 'utf8').replace('pid 12', 'pid 11'))
  const file = path.join(dir, 'result.json')
  const result = JSON.parse(fs.readFileSync(file))
  result.clientLag.ozo.rows = [
    { at: T0 + 100, ms: 50, kind: 'startup', pid: 11, phase: 'register' },
    { at: T0 + 600, ms: 500, kind: 'startup', pid: 11, phase: 'first-callback' },
    { at: T0 + 2600, ms: 2000, kind: 'stall', pid: 11 },
    { at: T0 + 104000, ms: 900, kind: 'startup', pid: 11, phase: 'register' }
  ]
  fs.writeFileSync(file, JSON.stringify(result))
  const [one, two] = analyse(dir).lives
  assert.equal(one.startupStall, null)
  assert.deepEqual(one.phases, { register: 50, 'first-callback': 500 })
  assert.deepEqual(two.phases, { register: 900 })
})
