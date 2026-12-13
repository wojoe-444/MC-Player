'use strict'
// tools/offline/lib/client-loss: the read-only forensics for lost clients in a saved run (docs/SETTLEMENT-465-CLIENT-LOSS.md). Synthetic records only.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const L = require('../tools/offline/lib/client-loss')

test('server log local times are anchored on the run clock, across midnight', () => {
  const t0 = Date.UTC(2026, 11, 13, 4, 59, 59)          // 23:59:59 at UTC-5
  const ev = L.parseServerLog([
    '[23:59:59] [Server thread/INFO]: OzoOffline[/127.0.0.1:5000] logged in with entity id 1 at (0.5, 64.0, 0.5)',
    '[00:00:05] [Server thread/INFO]: OzoOffline lost connection: Timed out',
    '[00:00:09] [Server thread/WARN]: Can\'t keep up! Is the server overloaded? Running 3000ms or 60 ticks behind',
    '[00:00:20] [Server thread/INFO]: OzoOffline lost connection: Disconnected'].join('\n'), t0)
  assert.deepEqual(ev.map(e => [e.k, (e.at - t0) / 1000]), [['join', 0], ['timeout', 6], ['overload', 10], ['disconnect', 21]])
  assert.equal(ev[2].lagMs, 3000)
  assert.equal(ev[3].reason, 'Disconnected')
})

test('a supervisor tail splits into client processes and marks a startup timer that fired after the socket closed', () => {
  const lives = L.parseJoinTail([
    'SUPERVISOR started join.js pid 11 at 2026-12-12T23:58:59.500Z', 'LOGIN', 'BRAIN loaded', 'KICKED {"translate":"disconnect.timeout"}', 'ERROR Error: read ECONNRESET',
    'END socketClosed', 'STATUS {"health":20}', 'SUPERVISOR join.js exited (code 1) after 35s; restarting in 6s',
    'SUPERVISOR started join.js pid 12 at 2026-12-12T23:59:41.000Z', 'STATUS {"health":20}', 'ERROR Error: read ECONNRESET', 'END socketClosed'].join('\n'))
  assert.equal(lives.length, 2)
  assert.deepEqual([lives[0].pid, lives[0].exitAfterS, lives[0].restartDelayS, lives[0].kicked, lives[0].reset, lives[0].lateTimer], [11, 35, 6, true, true, true])
  assert.deepEqual([lives[1].kicked, lives[1].reset, lives[1].lateTimer, lives[1].exitAfterS], [false, true, false, null])
})

test('a timeout is lined up with its client, the server and the bed loop, with base rates', () => {
  const t0 = Date.UTC(2026, 11, 12, 23, 59, 0)           // 18:59:00 at UTC-5
  const server = L.parseServerLog([
    '[18:59:01] [Server thread/INFO]: OzoOffline[/127.0.0.1:5000] logged in with entity id 1 at (0.5, 64.0, 0.5)',
    '[18:59:31] [Server thread/INFO]: OzoOffline lost connection: Timed out',
    '[18:59:35] [Server thread/WARN]: Can\'t keep up! Is the server overloaded? Running 4000ms or 80 ticks behind',
    '[18:59:45] [Server thread/INFO]: OzoOffline[/127.0.0.1:5001] logged in with entity id 2 at (0.5, 64.0, 0.5)',
    '[19:05:00] [Server thread/INFO]: OzoOffline lost connection: Disconnected'].join('\n'), t0)
  const lives = L.parseJoinTail(['SUPERVISOR started join.js pid 11 at 2026-12-12T23:58:59.500Z', 'KICKED x', 'END socketClosed', 'STATUS {}',
    'SUPERVISOR join.js exited (code 1) after 35s; restarting in 6s', 'SUPERVISOR started join.js pid 12 at 2026-12-12T23:59:41.000Z'].join('\n'))
  // the bed loop: every 3 s, the server ticking (daytime +20/s); one 12 s loop at 15-27 s with the server still ticking (the bed did not run),
  // and one 9 s loop at 120-129 s in which the server skipped 120 ticks (its own stall)
  const samples = []
  let t = 0, day = 1000
  while (t < 360) {
    samples.push({ t, day: day % 24000 })
    const dt = t === 15 ? 12 : t === 120 ? 9 : 3
    day += dt * 20 - (t === 120 ? 120 : 0); t += dt
  }
  const { rows, summary } = L.analyze({ t0, seconds: 360, server, players: [{ id: 'ozo', username: 'OzoOffline', lives }], samples })
  const to = rows.find(r => r.kind === 'timeout')
  assert.equal(to.lifeS, 30)                              // the first keep-alive of a fresh client went unanswered
  assert.equal(to.noticedS, 3.5)                          // 23:58:59.5 + 35 s - 23:59:31
  assert.equal(to.lateTimer, true)
  assert.equal(to.nextStartupS, 4)                        // spawned 23:59:41.0, logged in 23:59:45
  assert.equal(to.offlineS, 14)
  assert.deepEqual(to.overloadAfter, { afterS: 4, lagMs: 4000 })
  assert.equal(to.pre.canaryS, 9)                         // 12 s loop, 3 s expected
  assert.equal(to.pre.serverStall, false)
  assert.equal(rows.find(r => r.kind === 'disconnect').noticedS, null)
  assert.equal(summary.timeouts, 1)
  assert.equal(summary.serverSide.daylightCycling, true)
  assert.equal(summary.serverSide.overloadsWithin30sAfterTimeout, 1)
  assert.equal(summary.clientSide.shortLives, 1)
  assert.equal(summary.host.canaryIntervals, 1)
  assert.ok(summary.host.preCanaryBaseRate > 0 && summary.host.preCanaryBaseRate < 1)
  assert.ok(summary.serverSide.preServerStallBaseRate > 0 && summary.serverSide.preServerStallBaseRate < 1)  // the 120-129 s stall
})

test('the 30 s process guard of the bed loop is not counted as starvation', () => {
  const samples = []
  // the guard runs after the sample at 30 s, so that loop is 10 s long
  for (let t = 0, day = 0; t < 120; ) { samples.push({ t, day }); const dt = t === 30 ? 10 : 3; day += dt * 20; t += dt }
  const { list } = L.intervals(samples, 0)
  const long = list.filter(iv => iv.dt > 6)
  assert.ok(long.length >= 1 && long.every(iv => iv.guard))
  assert.ok(long.every(iv => iv.lost === 0))
})

test('without a daylight cycle no tick loss is claimed', () => {
  const samples = Array.from({ length: 40 }, (_, i) => ({ t: i * 3, day: 6000 }))
  const r = L.intervals(samples, 0)
  assert.equal(r.cycling, false)
  assert.ok(r.list.every(iv => iv.lost === null))
})

test('spearman ranks ties', () => {
  assert.equal(L.spearman([1, 2, 3, 4], [10, 20, 30, 40]), 1)
  assert.equal(L.spearman([1, 2, 3, 4], [4, 3, 2, 1]), -1)
  assert.equal(L.spearman([1, 1, 1], [1, 2, 3]), null)
})

test('retained timing is bounded and excludes other messages and absolute paths', t => {
  const fs = require('node:fs'), path = require('node:path')
  const { capture, overlap } = require('../tools/offline/lib/client-lag')
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'lag-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  assert.equal(capture(dir), null)
  assert.equal(overlap(undefined, 0), null)
  const iso = '2026-12-12T23:30:00.000Z', at = Date.parse(iso)
  const file = path.join(dir, 'idle.log')
  const stall = iso + ' lag event loop stalled 23000 ms (step wood-stock, task autopilot)\n'
  fs.writeFileSync(file, iso + ' chat private\n' + stall + iso + ' lag slow timer 22000 ms, created at C:\\private\\brain\\nav\\index.js:42:3\n')
  const lag = capture(dir)
  assert.equal(lag.truncated, false)
  assert.equal(lag.rows[0].step, 'wood-stock')
  assert.equal(lag.rows[1].source, 'brain/nav/index.js:42:3')
  assert.ok(!JSON.stringify(lag).includes('private'))
  assert.equal(overlap(lag, at - 18000).rows.length, 2)
  assert.equal(overlap(lag, at + 30000).rows.length, 0)
  fs.writeFileSync(file, stall.repeat(520))
  assert.equal(capture(dir).rows.length, 512)
  assert.equal(capture(dir).truncated, true)
})
