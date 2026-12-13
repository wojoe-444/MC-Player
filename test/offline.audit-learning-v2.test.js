'use strict'
// Review of #470 protocol v2 (settled-base-learning-v2, #558) before a freeze.
// Offline only: no server, bed, live or held-out data, network or paid calls.
// Evidence and interpretation: docs/AUDIT-LEARNING-V2-PREFLIGHT.md.
//
// * CONTROL   a falsification attempt that the current harness defeats. Must pass.
// * REGRESSION   protects the resume hook and opportunity reporting.
// * LIMIT     documents current behaviour a reader must know. Passes today.
// * ANALYSIS  exact arithmetic over the frozen constants. Passes today.
//
// The server is a model: its clock runs at 20 ticks per wall second from the
// moment it is "up" until the first `tick freeze`, as a resumed world does.
// Everything between is the real R.session and the real learning-bed play().
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const { join } = require('path')
const { EventEmitter } = require('events')
const T = require('../tools/offline/lib/learning-trial')
const B = require('../tools/offline/lib/learning-bed')
const R = require('../tools/offline/lib/experience-route')
const K = require('../tools/offline/lib/experience-fork')
const F = require('../tools/offline/lib/campaign-fs')
const A = require('../tools/offline/lib/agents')

const TPS = 20
const SAVED = 600000                          // gametime in the day-25 checkpoint's level.dat
const DAYTIME = 4000                          // its daylight, well inside one phase
const SCAN_MS = 1350                          // measured: one guard process scan, 1,330-1,415 ms on this machine
const home = { pos: [3.5, 64, 3.5], hp: 20, food: 20, inventory: {} }
// Wait without spinning a core.
const block = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

function fakeServer(events) {
  let frozen = false, game = SAVED, day = 25 * 24000 + DAYTIME, since = 0
  const settle = () => {
    if (frozen) return
    const n = Math.floor((performance.now() - since) * TPS / 1000)
    game += n; day += n; since += n * 1000 / TPS
  }
  const said = n => 'The time is ' + n
  return {
    start() { since = performance.now() },
    async cmd(c) {
      settle()
      if (c === 'tick freeze' || c === 'tick unfreeze') {
        events.push(c)
        frozen = c === 'tick freeze'
        if (!frozen) since = performance.now()
        return frozen ? 'The game is frozen' : 'The game is running normally'
      }
      if (c === 'list') return 'There are 1 of a max of 4 players online: ' + A.SINGLE_NAME
      if (c.startsWith('execute if')) return 'Test passed'
      if (c.endsWith(' Inventory')) return '[]'
      if (c.endsWith(' Pos')) return '[3.5d, 64.0d, 3.5d]'
      if (c.endsWith(' Health')) return A.SINGLE_NAME + ' has the following entity data: 20.0f'
      if (c.endsWith(' foodLevel')) return A.SINGLE_NAME + ' has the following entity data: 20'
      if (c.endsWith(' deaths')) return A.SINGLE_NAME + ' has 0 [deaths]'
      if (c === 'time query gametime') return said(game)
      if (c === 'time query daytime') return said(day % 24000)
      if (c === 'time query day') return said(Math.floor(day / 24000))
      if (c === 'save-all flush') return 'Saved the game'
      throw new Error('unmodelled command ' + c)
    }
  }
}

// One probe arm through the real session and play(). `stallMs` models any
// synchronous harness work that a wall-clock timer schedules after the server
// is up: learning.js check() walks the whole workspace every 30 s, and the
// session guard runs a PowerShell process scan every 30 s.
async function probeArm(t, arm, stallMs = 0, freezeOnConnect = true) {
  const root = fs.mkdtempSync(join(os.tmpdir(), 'learning-v2-audit-'))
  t.after(() => F.removeInside(os.tmpdir(), root))
  const code = join(root, 'code')
  fs.mkdirSync(code)
  fs.writeFileSync(join(code, 'join.js'), '')
  const build = { dir: code, commit: 'c'.repeat(40), digest: K.buildDigest(code).digest }
  const events = [], server = fakeServer(events)
  let up = false, pending = stallMs > 0
  const check = () => {
    if (!up) return
    events.push('harness check')
    if (pending) { pending = false; block(stallMs) }
  }
  const job = { id: 'probe-' + arm + '-25', kind: 'probe', arm, day: 25, from: 'retained-25', ticks: 10, limitSeconds: 30 }
  const result = await R.session({ bedDir: root, build, modules: root, java: 'java', jar: 'jar' }, join(root, 'scratch'), job, {
    preflight: async () => ({ ok: true }),
    worldUp: () => ({ up: false, reasons: [] }),
    guardMs: 3600000,
    prepare(dir) {
      fs.mkdirSync(join(dir, 'server', 'world'), { recursive: true })
      return { bot: join(dir, 'bot'), world: join(dir, 'server', 'world'), saved: { ...home, time: SAVED }, digest: build.digest }
    },
    async launch({ onChild }) {
      const child = Object.assign(new EventEmitter(), { pid: 1, exitCode: null, signalCode: null, kill() {} })
      onChild(child)
      server.start()
      up = true
      events.push('server up')
      const stop = () => { child.exitCode = 0; child.emit('close') }
      return { rcon: { cmd: async c => {
        if (c !== 'stop') return server.cmd(c)
        stop()
        return 'Stopping the server'
      }, close() {} }, stop, log: () => '[Server thread/INFO]: Stopping server\nSaving players\nSaving worlds\nThreadedAnvilChunkStorage: All dimensions are saved' }
    },
    onConnect: freezeOnConnect ? B.freezeResume : undefined,
    run: (rc, installed, ctx, spec, monitor) => B.play(rc, installed, ctx, spec, monitor, () => {}),
    check,
    verify: () => build.digest
  })
  return { result, events, job }
}

function pairReport(arms, days = [25]) {
  const rows = []
  for (const day of days) {
    for (const job of T.schedule().filter(j => j.kind === 'probe' && j.day === day)) {
      const a = arms[job.arm]
      rows.push({ job, live: a.live, ticks: a.ticks, clock: a.clock, scores: a.scores,
        start: { world: 'same', state: job.arm, memoryFiles: job.arm === 'retained' ? ['memory/map'] : [] } })
    }
  }
  return T.report({ plan: { policy: T.policy }, attempts: [], rows })
}
const asRow = ({ result }) => ({ live: result.live, ticks: result.ticks, clock: result.clock,
  scores: T.score(result.trace, result.ticks, 0, null) })

test('CONTROL V1 two honest probe arms through the real session and play() are matched', async t => {
  const retained = await probeArm(t, 'retained'), reset = await probeArm(t, 'reset')
  for (const arm of [retained, reset]) {
    const drift = arm.result.clock.zero - SAVED
    assert.ok(drift >= 0 && drift <= 2, 'model startup drift ' + drift)
    assert.equal(arm.result.status, 'completed')
  }
  const curve = pairReport({ retained: asRow(retained), reset: asRow(reset) }).curves.find(c => c.kind === 'probe')
  assert.equal(curve.status, 'matched')
  assert.equal(curve.delta.efficiency, 0)
})

test('LIMIT V2 without the resume hook harness checks run after the server is up and before the first tick freeze', async t => {
  const { events, result } = await probeArm(t, 'reset', SCAN_MS, false)
  const first = events.indexOf('tick freeze')
  assert.deepEqual(events.slice(0, first + 1), ['server up', 'harness check', 'harness check', 'tick freeze'])
  // One process-scan-sized stall is charged to this arm's start clock.
  assert.ok(result.clock.zero - SAVED > T.policy.probeJitter, 'stall ticks ' + (result.clock.zero - SAVED))
})

test('REGRESSION V3 a synchronous harness stall does not disqualify the resumed pair', async t => {
    const retained = await probeArm(t, 'retained'), reset = await probeArm(t, 'reset', SCAN_MS)
    const curve = pairReport({ retained: asRow(retained), reset: asRow(reset) }).curves.find(c => c.kind === 'probe')
    const drift = [retained, reset].map(a => a.result.clock.zero - SAVED)
    assert.equal(curve.status, 'matched', 'start drift by arm ' + JSON.stringify(drift) + '; reset events ' + JSON.stringify(reset.events))
  })

test('CONTROL V3b freeze before the first workspace check and reject command failures', async t => {
  await assert.rejects(B.freezeResume({ cmd: async () => 'Unknown command' }, { saved: {} }), /could not freeze/)
  await B.freezeResume({ cmd: async () => assert.fail('new world should be staged first') }, {})
  const retained = await probeArm(t, 'retained', 0, true), reset = await probeArm(t, 'reset', SCAN_MS, true)
  for (const a of [retained, reset]) {
    assert.deepEqual(a.events.slice(0, 3), ['server up', 'tick freeze', 'harness check'])
    assert.ok(a.result.clock.zero - SAVED <= 2)
  }
  assert.equal(pairReport({ retained: asRow(retained), reset: asRow(reset) }).curves.find(c => c.kind === 'probe').status, 'matched')
})

test('REGRESSION V4 four idle probes contribute no measured ties', () => {
  const idle = { live: home, ticks: 6000, clock: { saved: SAVED, zero: SAVED, day: 25, daytime: 14000 },
    scores: T.score(Array.from({ length: 100 }, () => home), 6000, 0, null) }
  const r = pairReport({ retained: idle, reset: idle }, T.policy.probeDays)
  assert.ok(r.curves.filter(c => c.kind === 'probe').every(c => c.status === 'matched'))
  for (const k of ['efficiency', 'independence']) {
    assert.deepEqual(r.probeSummary[k], { observed: 0, planned: 4, ties: 0, idleTies: 4, unknownActivityTies: 0, meanDelta: null, independentHistoryCI: null }, k)
  }
  for (const k of ['navigation', 'recovery', 'ambitions']) assert.equal(r.probeSummary[k].observed, 0, k)
  const first = r.curves.find(c => c.kind === 'probe')
  assert.equal(first.delta.independence, 0)
  assert.deepEqual(first.opportunity.reset, { daytime: 14000, daylightTicks: 0, trips: 0, crafted: 0, injuries: 0 })
  const unknown = { ...idle, scores: T.score([home], 6000, null, null) }
  const missing = pairReport({ retained: idle, reset: unknown })
  assert.equal(missing.probeSummary.independence.unknownActivityTies, 1)
  assert.equal(missing.probeSummary.efficiency.idleTies, 0)
  assert.equal(missing.curves.find(c => c.kind === 'probe').opportunity.reset.crafted, null)
  const active = { ...idle, scores: T.score([{ ...home, hp: 8, pos: [21, 64, 3] }, home], 6000, 1, null) }
  const measured = pairReport({ retained: active, reset: active })
  for (const k of ['efficiency', 'independence', 'navigation', 'recovery']) assert.equal(measured.probeSummary[k].ties, 1)
  assert.deepEqual(measured.curves.find(c => c.kind === 'probe').opportunity.retained,
    { daytime: 14000, daylightTicks: 0, trips: 1, crafted: 1, injuries: 1 })
})

test('V4 mixed windows preserve differences and distinguish incomplete activity from zero', () => {
  const rows = T.schedule().filter(j => j.kind === 'probe').map(job => {
    const retained = job.arm === 'retained'
    const crafted = job.day === 75 ? null : job.day === 100 ? 2 : 0
    const sample = job.day === 50 && retained ? { ...home, food: 10 } : home
    return { job, live: home, ticks: 6099, scores: T.score([sample], 6099, crafted, null),
      clock: { saved: SAVED, zero: SAVED, day: job.day, daytime: 23000 },
      start: { world: 'same', state: job.arm, memoryFiles: retained ? ['m'] : [] } }
  })
  const r = T.report({ rows, attempts: [], plan: { policy: T.policy } })
  assert.equal(r.curves.find(c => c.kind === 'probe').opportunity.retained.daylightTicks, 3200)
  assert.deepEqual(r.probeSummary.independence, { planned: 4, observed: 2, ties: 1, idleTies: 1,
    unknownActivityTies: 1, meanDelta: -0.5, independentHistoryCI: null })
  assert.equal(r.probeSummary.efficiency.observed, 1)
  assert.equal(r.probeSummary.efficiency.idleTies, 2)
})

// The bot's own daylight gates, read from the brain so the numbers below move if they do.
function overlap(start, ticks, from, to) {
  let n = 0
  for (let k = 0; k <= 1; k++) {
    const lo = Math.max(start, from + k * 24000), hi = Math.min(start + ticks, to + k * 24000)
    n += Math.max(0, hi - lo)
  }
  return n
}
test('ANALYSIS V5 inherited probe start times: share of 6,000-tick windows with no daylight work and phase-gate cost', () => {
  const src = f => fs.readFileSync(join(__dirname, '..', f), 'utf8')
  assert.match(src('brain/autopilot/wood-choice.js'), /tick >= 1800 && tick < 11500/)
  assert.match(src('brain/autopilot/projectsolo.js'), /timeOfDay >= 1800 && bot\.time\.timeOfDay < 11500/)
  assert.match(src('brain/index.js'), /dayEnd: 11500, names: \['build', 'mining', 'treefarm'\], undergroundOk: \['mining'\]/)
  assert.equal(T.policy.probeTicks, 6000)
  const windows = Array.from({ length: 24000 }, (_, t) => overlap(t, T.policy.probeTicks, 1800, 11500))
  const none = windows.filter(n => n === 0).length, minute = windows.filter(n => n <= 1200).length
  assert.equal(none, 8301)                    // daytime 11500..19800: no tick inside the 1800-11500 gates unless a sleep skips the night
  assert.equal(minute, 10701)                 // at most one real minute of it
  // The v2 phase screen itself is cheap: at the full 20-tick jitter it rejects about 2% of uniform starts.
  let rejected = 0
  const jobs = T.schedule().filter(j => j.kind === 'probe' && j.day === 25)
  for (let t = 0; t < 24000; t += 10) {
    const clock = arm => {
      const d = arm === 'retained' ? T.policy.probeJitter : 0, abs = 25 * 24000 + t + d
      return { saved: SAVED, zero: SAVED + d, day: Math.floor(abs / 24000), daytime: abs % 24000 }
    }
    const rows = jobs.map(job => ({ job, live: home, ticks: 6000, clock: clock(job.arm), scores: T.score([home], 6000, 0, null),
      start: { world: 'w', state: job.arm, memoryFiles: job.arm === 'retained' ? ['m'] : [] } }))
    const probe = T.report({ plan: { policy: T.policy }, attempts: [], rows }).curves.find(c => c.kind === 'probe')
    for (const arm of ['retained', 'reset']) {
      assert.equal(probe.opportunity[arm].daytime, clock(arm).daytime)
      assert.equal(probe.opportunity[arm].daylightTicks, windows[clock(arm).daytime])
    }
    if (probe.status !== 'matched') rejected++
  }
  assert.ok(rejected > 0 && rejected / 2400 < 0.025, 'rejected ' + rejected + ' of 2400')
  // An honest pair at a start with no daylight work is still eligible.
  const night = { live: home, ticks: 6000, clock: { saved: SAVED, zero: SAVED, day: 25, daytime: 14000 }, scores: T.score([home], 6000, 0, null) }
  assert.equal(pairReport({ retained: night, reset: night }).curves.find(c => c.kind === 'probe').status, 'matched')
})
