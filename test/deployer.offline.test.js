// tools/deployer.js judge with the offline test bed (--offline-dir): the bed's verdict stands in only when no bot played; a live verdict always wins;
// without the bed's folder the judge is exactly what it was. Real git in temp folders, like test/deployer.test.js.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), os = require('os'), path = require('path')
const { execFileSync } = require('child_process')
const D = require('../tools/deployer')
const St = require('../tools/offline/lib/store')

const sh = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim()
function rig() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'depoff-'))
  const origin = path.join(root, 'origin'), live = path.join(root, 'live'), rt = path.join(root, 'rt'), bed = path.join(root, 'bed')
  fs.mkdirSync(origin); sh(origin, 'init', '-q', '-b', 'main')
  const put = (f, c) => { fs.mkdirSync(path.dirname(path.join(origin, f)), { recursive: true }); fs.writeFileSync(path.join(origin, f), c); sh(origin, 'add', '-A'); sh(origin, 'commit', '-qm', 'c ' + f) }
  put('brain/autopilot/skills.js', '1'); put('join.js', '1')
  execFileSync('git', ['clone', '-q', origin, live]); fs.mkdirSync(rt); fs.mkdirSync(bed)
  put('brain/autopilot/skills.js', '2')
  const o = { code: live, runtimes: [rt], testCmd: 'node -e "process.exit(0)"' }
  D.deploy(o)
  const dep = JSON.parse(fs.readFileSync(path.join(live, 'deploys.jsonl'), 'utf8').trim().split('\n')[0])
  const state = (f) => { const p = path.join(rt, 'brain', 'state', f); fs.mkdirSync(path.dirname(p), { recursive: true }); return p }
  return { root, origin, live, rt, bed, o, dep, head: (d) => sh(d, 'rev-parse', 'HEAD'), steps: (ts) => fs.writeFileSync(state('runlog/steps.jsonl'), ts.map(t => JSON.stringify({ t, step: 'wood' })).join('\n') + '\n'), flags: (ts) => fs.writeFileSync(state('telemetry/flags.jsonl'), ts.map(t => JSON.stringify({ at: new Date(t).toISOString(), sev: 'high', kind: 'x' })).join('\n') + '\n') }
}
const MIN = 60000

test('liveMinutes: 10-minute buckets with any step change or flag inside the window', () => {
  assert.strictEqual(D.liveMinutes([{ t: 1 * MIN }, { t: 2 * MIN }, { t: 25 * MIN }], [{ at: new Date(41 * MIN).toISOString() }], 0, 60 * MIN), 30)
  assert.strictEqual(D.liveMinutes([], [], 0, 60 * MIN), 0)
  assert.strictEqual(D.liveMinutes([{ t: -5 * MIN }, { t: 61 * MIN }], [], 0, 60 * MIN), 0)
})

test('offline bed, no bot played: no verdict yet -> wait and ask the bed; then the bed\'s "worse" takes the deploy back, its "ok" passes it', () => {
  const r = rig(), now = r.dep.t + 60 * MIN
  r.steps([r.dep.t - 30 * MIN])                                     // the bot played before the deploy, then went offline
  const w = D.judge({ ...r.o, now, offlineDir: r.bed })
  assert.strictEqual(w.result, 'wait'); assert.match(w.reason, /offline/)
  const req = St.requests(r.bed); assert.strictEqual(req.length, 1); assert.strictEqual(req[0].to, r.dep.to); assert.strictEqual(req[0].from, r.dep.from)
  D.judge({ ...r.o, now, offlineDir: r.bed }); assert.strictEqual(St.requests(r.bed).length, 1, 'asked once')
  St.saveVerdict(r.bed, { candidate: sh(r.live, 'rev-parse', r.dep.to), baseline: sh(r.live, 'rev-parse', r.dep.from), verdict: 'worse', why: ['2 scenarios went from pass to fail'] })
  const j = D.judge({ ...r.o, now, offlineDir: r.bed })
  assert.strictEqual(j.result, 'reverted'); assert.strictEqual(j.source, 'offline'); assert.strictEqual(r.head(r.live).slice(0, 9), r.dep.from)
  const rec = fs.readFileSync(path.join(r.live, 'deploys.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).pop()
  assert.strictEqual(rec.event, 'revert'); assert.strictEqual(rec.source, 'offline'); assert.strictEqual(rec.offline.verdict, 'worse')

  const r2 = rig(); r2.steps([])
  St.saveVerdict(r2.bed, { candidate: r2.dep.to, baseline: r2.dep.from, verdict: 'ok', why: ['5/5 pass'] })
  const ok = D.judge({ ...r2.o, now: r2.dep.t + 60 * MIN, offlineDir: r2.bed })
  assert.strictEqual(ok.result, 'ok'); assert.strictEqual(ok.source, 'offline'); assert.strictEqual(r2.head(r2.live), r2.head(r2.origin))
})

test('offline bed: a live verdict wins whenever a bot played; no wait past six hours; no bed folder or no step log means the old judge', () => {
  // played all through the window, calm: live ok, even with an offline "worse" on record
  const r = rig(), now = r.dep.t + 60 * MIN
  r.steps(Array.from({ length: 12 }, (_, i) => r.dep.t + i * 5 * MIN))
  St.saveVerdict(r.bed, { candidate: r.dep.to, baseline: r.dep.from, verdict: 'worse', why: ['x'] })
  const live = D.judge({ ...r.o, now, offlineDir: r.bed })
  assert.strictEqual(live.result, 'ok'); assert.strictEqual(live.source, undefined); assert.strictEqual(r.head(r.live), r.head(r.origin))
  // offline, no verdict, more than six hours: judged the old way (zero flags -> ok), marked as having no live evidence
  const r2 = rig(); r2.steps([])
  const late = D.judge({ ...r2.o, now: r2.dep.t + 7 * 3600000, offlineDir: r2.bed })
  assert.strictEqual(late.result, 'ok'); assert.strictEqual(late.noLiveEvidence, true)
  // no bed folder: exactly the old judge (no wait, no request)
  const r3 = rig(); r3.steps([])
  assert.strictEqual(D.judge({ ...r3.o, now: r3.dep.t + 60 * MIN, offlineDir: path.join(r3.root, 'no-such-bed') }).result, 'ok')
  assert.strictEqual(D.judge({ ...rig().o, now: Date.now() + 60 * MIN }).result, 'ok', 'without --offline-dir')
  // a bot whose code has no step log (older than brain/runlog): nothing can be said about live time, the old judge
  const r4 = rig(); r4.flags([])
  assert.strictEqual(D.judge({ ...r4.o, now: r4.dep.t + 60 * MIN, offlineDir: r4.bed }).result, 'ok')
  assert.strictEqual(St.requests(r4.bed).length, 0)
})
