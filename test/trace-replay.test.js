// brain/runlog trace recorder + brain/contracts replay (issue #458): decision alternatives, interruptions across restarts, a failed expedition rebuilt from incomplete events,
// what must never be recorded, retention limits and a disabled recorder.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), os = require('os'), path = require('path'), { execFileSync } = require('child_process')
const EventEmitter = require('events')
const C = require('../brain/contracts')
const { createTraceRecorder } = require('../brain/runlog/trace')
const runlog = require('../brain/runlog')
const journal = require('../brain/journal')

const T0 = Date.parse('2026-12-11T10:00:00Z')
function mk(opts = {}) {
  const dir = opts.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'trace-'))
  let clock = opts.t0 || T0
  const tr = createTraceRecorder({ dir, now: () => clock, botName: 'OzoGo444', pid: opts.pid || 100, enabled: opts.enabled, limits: opts.limits })
  return { dir, tr, tick: (ms) => { clock += ms }, lines: () => { try { return fs.readFileSync(path.join(dir, 'trace.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) } catch { return [] } }, file: (n) => path.join(dir, n) }
}

test('alternatives: goal, candidates, exclusions, forecasts and the selection share the decision\'s cid, bounded, and read back as one story', () => {
  const m = mk()
  const cid = m.tr.observe({ source: 'senses', facts: { hp: 20, pos: [1, 64, 2] } })
  const cands = Array.from({ length: 12 }, (_, i) => ({ id: 'c' + (i + 1), action: 'act' + i }))
  m.tr.decide(cid, { by: 'autopilot', action: 'act1', goal: 'iron', planner: 'deterministic' })
  const n = m.tr.alternatives(cid, {
    goal: 'iron', candidates: cands,
    exclusions: [{ cand: 'c1', rule: 'no-tool', why: 'bag has no pickaxe' }],
    forecasts: [{ cand: 'c2', p: 0.7, cost: { ms: 90000 }, basis: 'static' }, { cand: 'c3', p: 1.4 }],
    selection: { chosen: 'c2', basis: 'highest p' }
  })
  m.tr.outcome(cid, { status: 'success', verified: 'self' })
  const rows = m.lines()
  assert.strictEqual(n, 1 + 8 + 1 + 1 + 1, 'twelve candidates are cut to eight; the forecast with p 1.4 is invalid and dropped')
  assert.ok(rows.every(r => r.cid === cid && C.validate(r).ok))
  const x = C.reconstruct(rows, { cid })
  const ch = x.chains[0]
  assert.deepStrictEqual([ch.alternatives.candidates.length, ch.alternatives.exclusions[0].rule, ch.alternatives.forecasts[0].p, ch.alternatives.selection.chosen, ch.alternatives.selection.of], [8, 'no-tool', 0.7, 'c2', 12])
  assert.strictEqual(ch.status, 'success')
  assert.ok(ch.gaps.includes('outcome-not-checked'))
})

test('a restart writes the open chain as interrupted, and the next decision for that action says it resumes it; the episode id survives', () => {
  const a = mk({ pid: 100 })
  const ep = a.tr.episode({ name: 'iron trip 1', goal: 'iron' })
  const c1 = a.tr.observe({ source: 'runlog', facts: { hp: 20 } }); a.tr.decide(c1, { by: 'autopilot', action: 'mine' })
  a.tick(60000)
  assert.strictEqual(a.tr._state.open[c1].action, 'mine')
  // same process, module reloaded: nothing is interrupted
  const reload = createTraceRecorder({ dir: a.dir, now: () => T0 + 61000, pid: 100 })
  assert.strictEqual(reload.findOpen({ action: 'mine' }), c1); assert.strictEqual(reload.currentEpisode(), ep)
  assert.ok(!a.lines().some(r => r.ev === 'interruption'))
  // new process: the chain ends as interrupted
  const b = mk({ dir: a.dir, pid: 200, t0: T0 + 120000 })
  const intr = b.lines().filter(r => r.ev === 'interruption')
  assert.deepStrictEqual(intr.map(r => [r.cid, r.reason, r.resumable, r.ep]), [[c1, 'restart', true, ep]])
  assert.strictEqual(b.tr.findOpen({ action: 'mine' }), null)
  const c2 = b.tr.observe({ source: 'runlog' }); b.tr.decide(c2, { by: 'autopilot', action: 'mine' })
  b.tr.outcome(c2, { status: 'success', verified: 'checked' })
  const dec = b.lines().find(r => r.ev === 'decision' && r.cid === c2)
  assert.strictEqual(dec.resumes, c1); assert.strictEqual(dec.ep, ep, 'the episode carried across the restart')
  const x = C.reconstruct(b.lines(), { cid: c2 })
  assert.deepStrictEqual(x.chains.map(c => c.cid), [c1, c2], 'one chain asked for, the chain it resumed comes with it')
  assert.deepStrictEqual(x.resumed, [{ from: c1, to: c2, action: 'mine' }]); assert.strictEqual(x.restarts, 1)
})

test('a failed expedition is rebuilt from events with fields missing: no observation, no forecast p, no episode end, lines that are not records', () => {
  const t = (s) => new Date(T0 + s * 1000).toISOString()
  const ev = [
    { v: 1, ev: 'episode', cid: 'ep-1', ep: 'ep-1', at: t(0), phase: 'start', name: 'iron trip', goal: 'iron' },
    { v: 1, ev: 'observation', cid: 'c-a', ep: 'ep-1', at: t(1), source: 'senses', facts: { hp: 20 } },
    { v: 1, ev: 'decision', cid: 'c-a', ep: 'ep-1', at: t(2), by: 'autopilot', action: 'craft-pickaxe' },
    { v: 1, ev: 'outcome', cid: 'c-a', ep: 'ep-1', at: t(30), status: 'success', verified: 'checked', ms: 28000 },
    { v: 1, ev: 'decision', cid: 'c-b', ep: 'ep-1', at: t(40), by: 'autopilot', action: 'tunnel' },                    // no observation
    { v: 1, ev: 'candidate', cid: 'c-b', ep: 'ep-1', at: t(41), cand: 'x1', action: 'tunnel' },
    { v: 1, ev: 'candidate', cid: 'c-b', ep: 'ep-1', at: t(41), cand: 'x2', action: 'stair' },
    { v: 1, ev: 'forecast', cid: 'c-b', ep: 'ep-1', at: t(42), cand: 'x1' },                                              // no p
    { v: 1, ev: 'selection', cid: 'c-b', ep: 'ep-1', at: t(43), chosen: 'x9' },                                           // not a candidate
    { v: 1, ev: 'interruption', cid: 'c-b', ep: 'ep-1', at: t(100), reason: 'restart', resumable: true },
    { v: 1, ev: 'decision', cid: 'c-c', ep: 'ep-1', at: t(200), by: 'autopilot', action: 'tunnel', resumes: 'c-b' },
    { v: 1, ev: 'outcome', cid: 'c-c', ep: 'ep-1', at: t(260), status: 'failure', verified: 'self', why: 'lava ahead' },
    { v: 1, ev: 'observation', cid: 'c-z', ep: 'ep-2', at: t(5), source: 'other' },                                       // another episode
    null, 'junk', 42, { ev: 'outcome' }, { v: 9, ev: 'outcome', cid: 'c-q', at: t(1), status: 'success' }, { v: 1, ev: 'telepathy', cid: 'c-q', at: t(1) }
  ]
  const x = C.reconstruct(ev, { ep: 'ep-1' })
  assert.deepStrictEqual([x.status, x.statusDerived, x.name, x.chains.map(c => c.cid)], ['failure', true, 'iron trip', ['c-a', 'c-b', 'c-c']])
  assert.deepStrictEqual(x.firstFailure && [x.firstFailure.action, x.firstFailure.why, x.firstFailure.after], ['tunnel', 'lava ahead', 2])
  assert.deepStrictEqual(x.chains.map(c => c.status), ['success', 'interrupted', 'failure'])
  assert.deepStrictEqual(x.chains[1].gaps.sort(), ['forecast-without-p', 'no-observation', 'selection-not-a-candidate'], 'the holes are named')
  assert.strictEqual(x.restarts, 1); assert.deepStrictEqual(x.resumed, [{ from: 'c-b', to: 'c-c', action: 'tunnel' }])
  assert.strictEqual(x.gaps['no-episode-end'], 1); assert.strictEqual(x.skipped.notRecords, 3); assert.strictEqual(x.skipped.unreadable, 3)
  assert.match(C.render(x), /first failure: tunnel - lava ahead/)
  assert.doesNotThrow(() => C.reconstruct(undefined)); assert.doesNotThrow(() => C.reconstruct([{ ev: 'outcome', cid: 'c-1' }], { ep: 'nope' }))
  assert.strictEqual(C.reconstruct([], { ep: 'x' }).status, 'empty')
})

test('privacy: credentials, chat and private messages, and raw model reasoning never reach the trace file or the journal', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-priv-'))
  const bot = new EventEmitter(); bot.username = 'OzoGo444'; bot.time = { day: 1 }; bot._ap = { G: {} }
  const api = { bot, statePath: (r) => path.join(dir, r), now: () => T0, log() {}, readCommit: () => 'a', readSubject: () => 's', registryFile: path.join(dir, 'x.json'), botNames: new Set() }
  const rl = runlog(api); rl.start(); const jr = journal(api); jr.start()
  const tr = bot._runInfo.trace
  const cid = tr.observe({ source: 'social', facts: { hp: 20, whisper: 'Smeojy: bring me the diamonds', last_chat: 'x', msg: 'hi', accessToken: 'abc', line: '<Smeojy> come to base', mail: 'fixturecontact@example.org' } })
  tr.decide(cid, { by: 'model', action: 'mine', planner: 'model', why: 'Authorization: Bearer sk-ant-api03-SECRETSECRETSECRET', args: { reasoning: 'let me think step by step', thinking: 'hmm', prompt: 'You are the mind of', password: 'p', note: 'ok' } })
  tr.alternatives(cid, { candidates: [{ id: 'a', action: 'mine', args: { token: 't', text: 'chat text' } }], exclusions: [{ cand: 'a', rule: 'r', why: 'api_key=abcd1234abcd1234' }] })
  tr.outcome(cid, { status: 'failure', why: 'said: <Smeojy> hello there', evidence: { chat: 'hushhush', cookie: 'c', hp: 3 } })
  jr._tick.collect()
  const all = fs.readFileSync(path.join(dir, 'runlog', 'trace.jsonl'), 'utf8') + fs.readdirSync(path.join(dir, 'journal')).map(f => fs.readFileSync(path.join(dir, 'journal', f), 'utf8')).join('\n')
  for (const bad of ['diamonds', 'Smeojy', 'accessToken', 'abc"', 'sk-ant', 'SECRETSECRET', 'step by step', 'hmm', 'You are the mind', 'chat text', 'abcd1234', 'example.org', 'hushhush', 'hello there', 'fixturecontact']) assert.ok(!all.includes(bad), `leaked: ${bad}`)
  assert.ok(all.includes('"hp":20') && all.includes('"note":"ok"'), 'the harmless facts are kept')
  assert.ok(rl.status().trace.scrubbed >= 10)
  rl.stop(); jr.stop()
})

test('retention: the file rotates at the size cap, only `keep` old files stay, old ones age out, records per minute and per chain are capped, a big record loses its free-form fields', () => {
  const m = mk({ limits: { maxBytes: 1500, keep: 2, maxDays: 14, perMin: 1000, maxPerCid: 5 } })
  for (let i = 0; i < 40; i++) { const c = m.tr.observe({ source: 's', facts: { i } }); m.tr.decide(c, { by: 'b', action: 'a' + i }); m.tr.outcome(c, { status: 'success' }) }
  const files = fs.readdirSync(m.dir).filter(f => f.startsWith('trace.jsonl')).sort()
  assert.deepStrictEqual(files, ['trace.jsonl', 'trace.jsonl.1', 'trace.jsonl.2'])
  assert.ok(files.every(f => fs.statSync(m.file(f)).size < 1500 + 400))
  // age
  const old = new Date(T0 - 20 * 86400000); fs.utimesSync(m.file('trace.jsonl.2'), old, old)
  const m2 = mk({ dir: m.dir, pid: 100, limits: { maxBytes: 1500, keep: 2, maxDays: 14 } })
  assert.ok(!fs.existsSync(m.file('trace.jsonl.2')) && fs.existsSync(m.file('trace.jsonl.1')), 'a rotated file past maxDays is deleted at start')
  assert.ok(m2.tr.status().pruned >= 1)
  // per-chain cap: outcomes still get through
  const x = mk({ limits: { maxPerCid: 3, perMin: 1000 } }); const c = x.tr.observe({ source: 's' })
  for (let i = 0; i < 10; i++) x.tr.start(c, { skill: 'k' + i })
  assert.ok(x.tr.outcome(c, { status: 'failure' })); assert.strictEqual(x.lines().length, 4); assert.strictEqual(x.tr.status().limited, 8)
  // per-minute cap refills with time
  const r = mk({ limits: { perMin: 5 } })
  for (let i = 0; i < 20; i++) r.tr.observe({ source: 's' })
  assert.strictEqual(r.lines().length, 5); r.tick(60000); r.tr.observe({ source: 's' }); assert.ok(r.lines().length > 5)
  // size
  const b = mk({ limits: { maxRecBytes: 700 } }); const bc = b.tr.observe({ source: 's', facts: Object.fromEntries(Array.from({ length: 20 }, (_, i) => ['k' + i, 'ab '.repeat(26)])) })
  const rec = b.lines()[0]; assert.ok(bc && JSON.stringify(rec).length <= 700); assert.strictEqual(rec.trunc, 1); assert.strictEqual(rec.facts, undefined)
})

test('a disabled recorder writes nothing, returns null everywhere, leaves play and the other logs alone, and switches on and off without a restart', () => {
  const off = mk({ enabled: () => false })
  assert.strictEqual(off.tr.observe({ source: 's' }), null); assert.strictEqual(off.tr.decide(null, { by: 'b', action: 'a' }), null)
  assert.strictEqual(off.tr.alternatives('c-1', { candidates: [{ action: 'x' }] }), null); assert.strictEqual(off.tr.outcome('c-1', { status: 'success' }), null)
  assert.strictEqual(off.tr.episode({ name: 'x' }), null); assert.strictEqual(off.tr.interrupt('c-1', {}), null)
  assert.deepStrictEqual(fs.readdirSync(off.dir), [], 'no trace file, no state file')
  assert.ok(off.tr.status().disabled >= 3 && off.tr.status().written === 0)
  // through the real module: the flag file, then the profile, with the 5 s check interval
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-off-')); let clock = T0
  const bot = new EventEmitter(); bot.username = 'OzoGo444'; bot.time = { day: 1 }; bot._ap = { G: { lastStep: null } }
  const api = { bot, statePath: (r) => path.join(dir, r), now: () => clock, log() {}, readCommit: () => 'a', readSubject: () => 's' }
  const rl = runlog(api); rl.start()
  const steps = () => { try { return fs.readFileSync(path.join(dir, 'runlog', 'trace.jsonl'), 'utf8').trim().split('\n').filter(Boolean).length } catch { return 0 } }
  bot._ap.G.lastStep = 'a'; assert.strictEqual(steps(), 2)
  fs.writeFileSync(path.join(dir, 'trace-off'), ''); clock += 6000; bot._ap.G.lastStep = 'b'
  assert.strictEqual(steps(), 2, 'switched off by a file'); assert.ok(fs.readFileSync(path.join(dir, 'runlog', 'steps.jsonl'), 'utf8').includes('"step":"b"'), 'the step log is unaffected')
  fs.unlinkSync(path.join(dir, 'trace-off')); fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({ version: 1, name: 'OzoGo444', trace: { enabled: false } })); clock += 6000; bot._ap.G.lastStep = 'c'
  assert.strictEqual(steps(), 2, 'switched off by profile.json')
  fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({ version: 1, name: 'OzoGo444' })); clock += 6000; bot._ap.G.lastStep = 'd'
  assert.ok(steps() > 2, 'back on'); rl.stop()
})

test('the journal files interruptions and failed episodes as salient, counts them in the rollup, and tools/journal.js trace rebuilds the expedition from the day files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-j-'))
  const bot = new EventEmitter(); bot.username = 'OzoGo444'; bot.time = { day: 3 }; bot._ap = { G: {} }
  const api = { bot, statePath: (r) => path.join(dir, r), now: () => T0 + 600000, log() {}, readCommit: () => 'a', readSubject: () => 's', registryFile: path.join(dir, 'x.json'), botNames: new Set() }
  const rl = runlog(api); rl.start(); const jr = journal(api); jr.start()
  const tr = bot._runInfo.trace
  const ep = tr.episode({ name: 'iron trip', goal: 'iron' })
  const c = tr.observe({ source: 'senses' }); tr.decide(c, { by: 'autopilot', action: 'tunnel' }); tr.alternatives(c, { candidates: [{ id: 'x1', action: 'tunnel' }], selection: { chosen: 'x1' } })
  tr.interrupt(c, { reason: 'preempt', resumable: true }); tr.interrupt(tr.observe({ source: 's' }), { reason: 'death' })
  tr.endEpisode({ status: 'failure', why: 'died to lava' })
  jr._tick.collect(); jr._tick.rollDate('2026-12-11')
  const evs = fs.readFileSync(path.join(dir, 'journal', '2026-12-11.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).filter(e => e.k === 'trace')
  assert.deepStrictEqual(evs.filter(e => e.sal).map(e => `${e.ev}:${e.reason || e.status}`), ['interruption:death', 'episode:failure'], 'a preemption is not salient; a death and a failed episode are')
  const day = JSON.parse(fs.readFileSync(path.join(dir, 'journal', '2026-12-11.day.json'), 'utf8'))
  assert.deepStrictEqual([day.trace.interruptions, day.trace.episodes, day.trace.candidates], [{ preempt: 1, death: 1 }, { started: 1, ended: { failure: 1 } }, 1])
  const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'tools', 'journal.js'), '--state', dir, 'trace', ep]).toString()
  assert.match(out, /iron trip \(iron\): failure/); assert.match(out, /tunnel/)
  rl.stop(); jr.stop()
})

test('interruptions persist only sanitized metadata and a broken enable check fails closed', () => {
  const m = mk()
  const cid = m.tr.decide(null, { by: 'runlog', action: 'iron' })
  assert.ok(m.tr.interrupt(cid, { reason: 'preempt', resumable: true, action: 'token=secretvalue', by: 'fixture@example.org' }))
  const state = fs.readFileSync(m.file('trace-state.json'), 'utf8')
  assert.doesNotMatch(state, /secretvalue|fixture@example/)
  assert.match(state, /redacted/)
  const disabled = mk({ enabled: () => { throw new Error('unavailable') } })
  assert.strictEqual(disabled.tr.observe({ source: 'runlog', facts: {} }), null)
  assert.deepStrictEqual(disabled.lines(), [])
})
