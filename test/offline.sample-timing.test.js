'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createSampleTiming } = require('../tools/offline/lib/sample-timing')
const T = require('../tools/offline/route-field-timing')

function fakeDelay() {
  return { count: 0, max: 0, enable() {}, disable() { this.off = true }, reset() { this.count = 0; this.max = 0 },
    hold(ms) { this.count++; this.max = Math.max(this.max, ms * 1e6) } }
}

test('each row splits its interval in loop order on the trace clock, keeps missing parts null and caps rows', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'timing-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  let clock = 0, cpuUs = 0
  const delay = fakeDelay()
  const file = path.join(root, 'timing.jsonl')
  const tm = createSampleTiming({ file, maxRows: 3, now: () => clock, wall: () => 1e12 + clock, cpu: () => ({ user: cpuUs, system: 0 }), delay })
  tm.mark('send') // before start: ignored
  const zero = 1000
  clock = zero
  tm.start(zero)
  const at = ms => { clock = ms }
  // first sample: no sleep yet
  at(1001); tm.mark('send'); at(1006); tm.mark('reply'); at(1007); tm.sample((1007 - zero) / 1000)
  // ordinary cycle
  at(1008); tm.mark('sleep'); at(1460); tm.mark('wake'); at(1461); tm.mark('send'); at(1466); tm.mark('reply'); at(1468)
  tm.sample((1468 - zero) / 1000)
  // slow RCON answer while the runner loop stays free
  at(1469); tm.mark('sleep'); at(1920); tm.mark('wake'); at(1921); tm.mark('send'); at(5700); tm.mark('reply'); at(5702)
  tm.sample((5702 - zero) / 1000)
  // runner held during the sleep, with little CPU
  at(5703); tm.mark('sleep'); delay.hold(3000); cpuUs += 20000; at(9153); tm.mark('wake'); at(9154); tm.mark('send'); at(9159); tm.mark('reply'); at(9160)
  tm.sample((9160 - zero) / 1000)
  const [a, b, c] = tm.rows
  assert.deepEqual([a.afterMs, a.sleepMs, a.timerLateMs, a.preMs, a.rttMs, a.postMs, a.intervalMs], [null, null, null, 1, 5, 1, 7])
  for (const r of tm.rows) {
    const sum = [r.afterMs, r.sleepMs, r.preMs, r.rttMs, r.postMs].reduce((s, v) => s + (v ?? 0), 0)
    assert.ok(Math.abs(sum - r.intervalMs) < 0.01, JSON.stringify(r))
  }
  assert.equal(b.timerLateMs, 2)
  assert.equal(c.rttMs, 3779)
  assert.equal(c.loopMaxMs, null)
  assert.equal(tm.rows.length, 3, 'cap')
  assert.ok(tm.flush())
  assert.ok(delay.off)
  assert.equal(tm.flush(), false, 'writes once')
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)
  assert.deepEqual(lines.at(-1), { kind: 'end', rows: 3, dropped: 1, sleepMs: 450, maxRows: 3 })
  // flush never throws: an existing file is refused, a missing file name is a no-op
  const again = createSampleTiming({ file, delay: null })
  assert.equal(again.flush(), false)
  assert.equal(createSampleTiming({ delay: null }).flush(), false)
})

test('a held runner loop shows in loopMax with the real event-loop monitor', async () => {
  const tm = createSampleTiming({})
  const zero = performance.now()
  tm.start(zero)
  await new Promise(r => setTimeout(r, 60))
  const until = Date.now() + 300
  while (Date.now() < until) { /* hold the loop */ }
  await new Promise(r => setTimeout(r, 60))
  tm.sample((performance.now() - zero) / 1000)
  tm.flush()
  assert.ok(tm.rows[0].loopMaxMs >= 250, JSON.stringify(tm.rows[0]))
  assert.ok(tm.rows[0].cpuMs >= 100, JSON.stringify(tm.rows[0]))
})

// A synthetic arm: steady walking, one 4.2 s gap where the walker barely moves and then replays.
function arm(root, name, { timing, warnAt, gapRow } = {}) {
  const dir = path.join(root, name)
  fs.mkdirSync(path.join(dir, 'server'), { recursive: true })
  const trace = [], rows = []
  let t = 0, x = -68.5
  const wall0 = Date.UTC(2026, 11, 13, 3, 42, 0)
  for (let i = 1; i <= 30; i++) {
    const gap = i === 12
    const dt = gap ? 4.241 : 0.455
    const step = gap ? 0.56 : i > 12 && i <= 16 ? 7.5 : 2.5
    t += dt
    x += step
    trace.push({ kind: 'sample', action: 'probe', pos: [x, 64, -38.5], during: i < 30, t })
    rows.push({ n: i, t, atMs: wall0 + t * 1000, intervalMs: dt * 1000, afterMs: 1, sleepMs: 451, timerLateMs: 1, preMs: 0.5, rttMs: dt * 1000 - 453, postMs: 0.5,
      loopMaxMs: 20, cpuMs: 5, ...(gap ? gapRow : {}) })
  }
  fs.writeFileSync(path.join(dir, 'trace.jsonl'), trace.map(r => JSON.stringify(r) + '\n').join(''))
  if (timing) fs.writeFileSync(path.join(dir, 'timing.jsonl'), [...rows, { kind: 'end', rows: rows.length, dropped: 0 }].map(r => JSON.stringify(r) + '\n').join(''))
  let log = '[00:00:00] [Server thread/INFO]: Done (0.3s)!\n'
  if (warnAt != null) {
    const d = new Date(wall0 + warnAt * 1000)
    const p = v => String(v).padStart(2, '0')
    log += `[${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}] [Server thread/WARN]: Can't keep up! Is the server overloaded? Running 3100ms or 62 ticks behind\n`
  }
  fs.writeFileSync(path.join(dir, 'server/server.log'), log)
  fs.writeFileSync(path.join(dir, 'walker.log'), 'nav attached\n')
  // Without runner stamps the report anchors on the trace file's last write.
  const last = new Date(wall0 + t * 1000)
  fs.utimesSync(path.join(dir, 'trace.jsonl'), last, last)
  return dir
}

test('the report separates a late RCON answer, a held runner and an unrecorded split, and prints no positions', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'timing-report-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const rtt = T.analyze(arm(root, 'rtt', { timing: true }))
  assert.equal(rtt.gaps.length, 1)
  const [g] = rtt.gaps
  assert.deepEqual([g.from, g.to, Math.round(g.intervalMs)], [11, 12, 4241])
  assert.match(g.runner, /^RCON answer late \(3788 ms\).*no server warning/)
  assert.match(g.walker, /^movement consistent with catch-up/)
  assert.equal(g.server, 'no server lag warning')
  const partial = T.attribute({ intervalMs: 4241, timing: { rttMs: 3788, loopMaxMs: null }, walker: [], server: [] }, 455)
  assert.match(partial.runner, /loop delay unknown.*server contribution unknown/)
  assert.equal(rtt.clock, 'runner wall stamps (timing.jsonl)')

  const held = T.analyze(arm(root, 'held', { timing: true, gapRow: { loopMaxMs: 3700, cpuMs: 30, rttMs: 3700 } })).gaps[0]
  assert.match(held.runner, /^runner event loop held 3700 ms \(low process CPU\)/)

  const old = T.analyze(arm(root, 'old', { warnAt: 7.5 }))
  assert.equal(old.timing, false)
  assert.match(old.clock, /^approximate/)
  assert.equal(old.gaps[0].runner, 'runner split not recorded')
  assert.match(old.gaps[0].server, /^server 3100 ms behind/)

  const text = T.main([path.join(root, 'rtt'), path.join(root, 'old'), '--min-gap-ms', '1000'])
  assert.match(text, /RCON round trip/)
  assert.doesNotMatch(text, /-38\.5|64,/)
  assert.throws(() => T.main([]), /usage/)
  assert.throws(() => T.main([root, '--bogus']), /unknown option/)
})
