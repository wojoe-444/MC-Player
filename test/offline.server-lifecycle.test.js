'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const { gzipSync } = require('node:zlib')
const { execFileSync } = require('node:child_process')
const capture = require('../tools/offline/lib/server-lifecycle')
const L = require('../tools/offline/lib/client-loss')
const cli = require.resolve('../tools/offline/client-loss')
const t0 = Date.UTC(2026, 11, 13, 4, 50)
const names = ['OzoOffline', 'SmeoOffline']
const agents = names.map((username, i) => ({ username, id: ['ozo', 'smeo'][i] }))
const line = (time, msg) => '[' + time + '] [Server thread/INFO]: ' + msg + '\r\n'
const login = (time, who) => line(time, who + '[/127.0.0.1:54321] logged in with entity id 1 at (private)')
const lost = (time, who, reason = 'Disconnected') => line(time, who + ' lost connection: ' + reason)
const start = line('23:49:30', 'Done (4.1s)!') + login('23:49:58', names[0]) + login('23:49:59', names[1])
const restart = lost('23:54:03', names[1]) + login('23:54:04', names[1])
const tail = lost('00:02:02', names[1]) + lost('00:02:02', names[0]) + line('00:02:03', 'Stopping server')
const read = dir => JSON.parse(execFileSync(process.execPath, [cli, dir, '--json'], { encoding: 'utf8' }))

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifecycle-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const server = path.join(dir, 'server'), logs = path.join(server, 'logs')
  fs.mkdirSync(logs, { recursive: true })
  const write = (file, data) => fs.writeFileSync(path.join(dir, file), data)
  write('result.json', JSON.stringify({ agents, seconds: 722, campaign: { lifecycle: [{ at: t0 - 9000, t: -9 }] },
    clientLag: { smeo: { rows: [], truncated: false } } }))
  for (const { id } of agents) {
    fs.mkdirSync(path.join(dir, 'players', id), { recursive: true })
    write('players/' + id + '/join-tail.log', 'SUPERVISOR started join.js pid 12 at 2026-12-13T04:49:51Z\n')
    write('players/' + id + '/samples.jsonl', '{"t":0}\n')
  }
  return { dir, server, write, save: () => capture.save(server, dir, names, t0) }
}

test('one launch across midnight retains a requested restart once, despite stale, compressed, corrupt and missing archives', t => {
  const { dir, write, save } = fixture(t)
  write('server/logs/2026-12-12-1.log.gz', gzipSync(start + restart))
  write('server/logs/2026-12-12-3.log.gz', 'corrupt')
  write('server/logs/2026-12-11-1.log.gz', gzipSync(start + lost('23:54:05', names[1], 'Timed out')))
  write('server/logs/unrelated.log', start + restart)
  write('server.log', tail)
  write('server/server.log', start + line('23:50:00', '<user> secret') + login('23:50:01', 'Stranger') +
    lost('23:50:02', 'Stranger') + restart + tail)
  write('host-canary.jsonl', Array.from({ length: 32 }, (_, i) => JSON.stringify({ atMs: t0 + (213 + i) * 1000,
    gapMs: i ? 1000 : null, freeMiB: 4000 }) + '\n').join(''))
  save()
  const { rows, summary } = read(dir)
  assert.deepEqual(rows.map(r => [r.id, r.t]), [['smeo', 243], ['smeo', 722], ['ozo', 722]])
  assert.equal(rows[0].host.maxGapMs, 1000)
  assert.deepEqual(rows[0].clientLag, { truncated: false, rows: [] })
  assert.equal(summary.coverage.complete, true)
  assert.equal(summary.timeouts, 0)
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'server-lifecycle.json'), 'utf8'), /private|secret|Stranger|127\.0|54321/)
  assert.equal(fs.readFileSync(path.join(dir, 'server.log'), 'utf8'), tail)
})

test('legacy ordinary run still aligns, including overload, with arbitrary disconnect text redacted', t => {
  const { dir, write } = fixture(t)
  write('server.log', start + lost('23:50:30', names[0], 'Timed out') +
    line('23:50:31', "Can't keep up! Running 3000ms or 60 ticks behind") +
    lost('23:50:32', names[1], 'secret') + line('23:50:33', 'Stopping server'))
  const { rows, summary } = read(dir)
  assert.equal(summary.coverage.source, 'legacy')
  assert.equal(summary.coverage.complete, true)
  assert.equal(rows[0].t, 30)
  assert.equal(rows[0].overloadAfter.lagMs, 3000)
  assert.equal(rows[1].reason, 'Other')
})

test('a suffix cannot use a disconnect or later login as its clock, even near a quarter hour', t => {
  const { dir, write } = fixture(t)
  for (const suffix of [tail, restart + tail, login('00:04:59', names[0]) + login('00:04:59', names[1]) + lost('00:05:30', names[0], 'Timed out')]) {
    write('server.log', suffix)
    const { rows, summary } = read(dir)
    assert.equal(summary.coverage.anchored, false)
    assert.equal(summary.coverage.complete, false)
    assert.ok(rows.length)
    for (const r of rows) for (const key of ['at', 't', 'host', 'clientLag', 'lifeS', 'pid', 'offlineS', 'overloadAfter']) assert.equal(r[key], null)
    assert.doesNotMatch(execFileSync(process.execPath, [cli, dir], { encoding: 'utf8' }), /00:00:00|Invalid Date/)
  }
  assert.ok(L.parseServerLog(restart + tail, t0).every(e => e.at === null))
  assert.ok(L.parseServerLog(tail, t0).every(e => e.at === null))
})

test('missing stdout and corrupt sidecar never trigger an archive search', t => {
  const { dir, write, save } = fixture(t)
  write('server/logs/2026-12-12-1.log.gz', gzipSync(start + restart + tail))
  save()
  assert.equal(read(dir).summary.coverage.complete, false)
  write('server-lifecycle.json', '{')
  write('server.log', tail)
  const { rows, summary } = read(dir)
  assert.equal(summary.coverage.anchored, false)
  assert.equal(rows.length, 2)
})

test('event and input caps retain a prefix and mark it incomplete', t => {
  const { dir, write, save } = fixture(t)
  write('server/server.log', start + restart + 'x'.repeat(8 * 1024 * 1024) + '\n' + tail)
  save()
  const { rows, summary } = read(dir)
  assert.equal(rows[0].t, 243)
  assert.ok(summary.coverage.issues.includes('truncated'))
  const record = L.scanServerLog(start + restart.repeat(2100))
  assert.equal(record.events.length, 4096)
  assert.equal(record.truncated, true)
})

for (const refused of [false, true]) test('runner failure cleanup, start refused = ' + refused, async t => {
  const { dir, server, write } = fixture(t)
  const manager = require('../tools/bench/lib/server')
  const { runScenario } = require('../tools/offline/lib/runner')
  const sc = require('../tools/offline/scenarios').scenarios.find(s => s.name === 'grove-fresh-start')
  write('server/server.log', start + restart + tail)
  t.mock.method(manager, 'start', async () => {
    if (refused) throw Error('refused')
    write('server/server.log', start)
    return { rcon: { cmd: async () => { throw Error('fixture failed') } },
      stop: async () => fs.appendFileSync(path.join(server, 'server.log'), tail) }
  })
  const result = await runScenario({ bedDir: dir, bots: ['ozo', 'smeo'], sc, campaign: { restore: () => ({ ok: true }) } })
  assert.equal(result.pass, false)
  assert.equal(result.error, refused ? 'refused' : 'fixture failed')
  const run = path.join(dir, 'runs', result.id)
  assert.equal(fs.existsSync(path.join(run, 'server-lifecycle.json')), !refused)
  const { summary, rows } = read(run)
  assert.equal(rows.length, refused ? 0 : 2)
  assert.equal(summary.coverage.anchored, false)
})

test('mismatched run identity or play clock invalidates a well-formed record', t => {
  const { dir, write, save } = fixture(t)
  write('server/server.log', start + restart + tail)
  write('server.log', tail)
  save()
  const original = JSON.parse(fs.readFileSync(path.join(dir, 'server-lifecycle.json')))
  for (const patch of [{ runId: 'earlier' }, { t0: t0 - 900000 }]) {
    write('server-lifecycle.json', JSON.stringify({ ...original, ...patch }))
    const { rows, summary } = read(dir)
    assert.equal(summary.coverage.source, 'fallback')
    assert.equal(summary.coverage.complete, false)
    assert.equal(rows.length, 2)
    assert.ok(rows.every(r => r.t === null))
  }
})

test('missing play clock or one missing initial login prevents all time correlations', t => {
  const { dir, write } = fixture(t)
  write('server.log', start.replace(login('23:49:59', names[1]), '') + restart + tail)
  assert.equal(read(dir).summary.coverage.anchored, false)
  write('server.log', start + restart + tail)
  write('result.json', JSON.stringify({ agents, seconds: 722 }))
  const { rows, summary } = read(dir)
  assert.ok(summary.coverage.issues.includes('missing-play-clock'))
  assert.equal(summary.host.bins15min.timeouts, null)
  assert.equal(summary.crossPlayerPairs, null)
  assert.ok(rows.every(r => r.t === null))
})
