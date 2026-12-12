// Issue #466: bounded, redacted capture of a documented failure and its offline replay (tools/offline/replay.js, tools/offline/lib/replay-*.js).
// Local fixtures only: synthetic source files in a temp folder, a plain-object world and a fake clock under the bot's real step picker. No Minecraft, no server, no network, no live data.
//   acceptance 1: a documented stall (and a diversion) reproduces repeatedly; state differences are reported; a replay that cannot reproduce the symptom is REJECTED
//   acceptance 2: bounded disk use, redaction and safe cleanup; evaluator ground truth stays apart from the player's observations
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { spawnSync } = require('child_process')
const Cap = require('../tools/offline/lib/replay-capture')
const Sc = require('../tools/offline/lib/replay-scenario')
const Sim = require('../tools/offline/lib/replay-sim')
const O = require('../tools/offline/lib/replay-oracle')
const D = require('../tools/offline/lib/replay-demo')

const tmp = []
const mk = (p = 'replay-') => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); tmp.push(d); return d }
test.after(() => { for (const d of tmp) try { fs.rmSync(d, { recursive: true, force: true }) } catch { /* temp */ } })
const FREE = 1e13
const bigStore = (dir, limits) => Cap.openStore(dir, { create: true, freeBytes: FREE, limits })
function fixture(kind = 'repeat-failure', o = {}) {
  const dir = mk(), fx = D.makeSources(path.join(dir, 'src'), { kind, ...o })
  const built = Cap.buildCapture(fx.opts)
  assert.ok(built.ok, built.reason)
  const store = bigStore(path.join(dir, 'store'))
  const saved = store.save(built)
  assert.ok(saved.ok, saved.reason)
  return { dir, fx, built, store, saved, loaded: () => store.load(saved.id) }
}
const slow = { timeout: 180000 }

// ---------------------------------------------------------------- the oracle (pure)
test('symptom definitions are closed and bounded; anything else is refused with a reason', () => {
  assert.ok(O.validateSymptom({ kind: 'repeat-failure', step: 'iron', minRuns: 5, windowMs: 3600000 }).ok)
  for (const bad of [null, { kind: 'whatever' }, { kind: 'repeat-failure', step: 'Iron!', minRuns: 5, windowMs: 3600000 }, { kind: 'repeat-failure', step: 'iron', minRuns: 1, windowMs: 3600000 }, { kind: 'repeat-failure', step: 'iron', minRuns: 5, windowMs: 1000 }, { kind: 'repeat-failure', step: 'iron', minRuns: 5, windowMs: 3600000, progress: ['a b'] }, { kind: 'cycle', minRepeats: 5, windowMs: 3600000, steps: ['a'] }]) assert.equal(O.validateSymptom(bad).ok, false, JSON.stringify(bad))
  const v = O.validateSymptom({ kind: 'cycle', minRepeats: 3, windowMs: 3600000, extra: 'dropped' })
  assert.equal(v.symptom.extra, undefined)
})

test('repeat-failure: a productive run ends the streak; unknown gains are not progress and not failure; a claimed success that gained nothing is counted as one', () => {
  const sym = { kind: 'repeat-failure', step: 'iron', minRuns: 3, windowMs: 3600000, progress: ['raw_iron'] }
  const row = (i, o = {}) => ({ i, step: 'iron', t: i * 60000, ms: 30000, failed: null, claimed: true, gained: {}, ...o })
  const fails = [0, 1, 2, 3].map((i) => row(i, { failed: 'missing-tool', claimed: false }))
  assert.equal(O.measure(sym, fails).observed.runs, 4)
  assert.equal(O.measure(sym, [fails[0], fails[1], row(2, { gained: { raw_iron: 2 } }), fails[3]]).present, false, 'a productive run in the middle breaks the streak')
  const lying = [0, 1, 2].map((i) => row(i))
  const m = O.measure(sym, lying)
  assert.deepEqual([m.present, m.observed.falseSuccess, m.observed.failedRuns], [true, 3, 0], 'the ledger says nothing was gained although every run claimed success')
  const unknown = O.measure(sym, [0, 1, 2].map((i) => row(i, { gained: null })))
  assert.equal(unknown.observed.unknownRuns, 3)
  assert.equal(O.measure(sym, [row(0, { gained: { cobblestone: 4 } })]).present, false)
  assert.equal(O.measure(sym, [0, 1, 2].map((i) => row(i, { t: i * 7200000, failed: 'x' }))).present, false, 'three failures two hours apart are not inside a one-hour window')
})

test('cycle: periods of two and three, broken by progress, and the goal that never gets a turn', () => {
  const seq = (names, n, extra = () => ({})) => Array.from({ length: n }, (_, i) => ({ i, step: names[i % names.length], t: i * 30000, ms: 30000, failed: null, claimed: true, gained: {}, ...extra(i) }))
  const sym = { kind: 'cycle', minRepeats: 4, windowMs: 3600000, progress: ['raw_iron'] }
  assert.deepEqual(O.measure(sym, seq(['a', 'b'], 12)).observed.pattern, ['a', 'b'])
  const three = O.measure(sym, seq(['a', 'b', 'c'], 15)); assert.deepEqual([three.present, three.observed.period, three.observed.reps], [true, 3, 5])
  assert.equal(O.measure(sym, seq(['a', 'b'], 12, (i) => (i === 5 ? { gained: { raw_iron: 1 } } : {}))).present, false, 'progress in the middle: no stretch of four repeats is left')
  assert.equal(O.measure(sym, seq(['a', 'a', 'a', 'a', 'a', 'a', 'a', 'a'], 8)).present, false, 'one step repeated is not a cycle')
  const g = { ...sym, goal: 'iron', maxGoalRuns: 0 }
  assert.equal(O.measure(g, seq(['a', 'b'], 12)).present, true)
  assert.equal(O.measure(g, seq(['a', 'b'], 12), { goalDue: () => false }).present, false, 'a goal that was not due is not a diversion')
  const withGoal = seq(['a', 'b'], 12); withGoal.splice(6, 0, { i: 99, step: 'iron', t: 6 * 30000 + 1, ms: 1000, failed: null, claimed: true, gained: {} })
  assert.equal(O.measure({ ...g, minRepeats: 5 }, withGoal).present, false, 'the goal ran inside the stretch')
})

// ---------------------------------------------------------------- capture, redaction, bounds
test('a capture keeps what the bot saw, redacted, and puts ground truth in a separate file', () => {
  const f = fixture('repeat-failure')
  const raw = ['player.json', 'oracle.json', 'capture.json'].map((n) => fs.readFileSync(path.join(f.saved.dir, n), 'utf8'))
  const [player, oracle, header] = raw
  for (const s of f.fx.secrets) for (const [i, text] of raw.entries()) {
    if (s === 'OzoGo444' && i === 1) continue
    assert.ok(!text.includes(s), `${s} leaked into ${['player', 'oracle', 'header'][i]}.json`)
  }
  assert.ok(!/token=abc123|hunter2|sk-live/.test(player + header), 'the secret-looking values are gone')
  assert.ok(!player.includes('should-not-copy') && !player.includes('world/level.dat'), 'the checkpoint reference holds counters and a digest, never its token or its file table')
  const p = JSON.parse(player), o = JSON.parse(oracle)
  assert.ok(o.canary.startsWith('ORACLE-') && !player.includes(o.canary) && !header.includes(o.canary))
  assert.ok(!player.includes('ORACLE-ONLY') && !player.includes('stonePickaxeSource'), 'the evaluator\'s cause and hidden state are not in the player half')
  assert.deepEqual(Object.keys(p.state.bag).sort(), ['bread', 'cobblestone', 'oak_log', 'torch', 'wooden_pickaxe'])
  assert.equal(p.state.tier, 1)
  assert.ok(p.history.length <= 200 && p.attempts.some((a) => a.failed === 'missing-tool' && a.need[0] === 'stone_pickaxe'))
  assert.equal(p.checkpoint.seq, 3)
  assert.ok(p.flags.some((x) => x.kind === 'repeated_failure' && !/someone|192\.168/.test(x.msg)))
  assert.ok(p.memories.length >= 3 && p.memories.every((m) => /iron|storage/i.test(m.text)), JSON.stringify(p.memories))
  assert.ok(!JSON.stringify(p.memories).includes('sk-live'), 'the policy that carried a secret named no step, and its value would be redacted anyway')
  assert.ok(!JSON.stringify(p.memories).includes('quiet room') && !JSON.stringify(p.memories).includes('pond'), 'the bot\'s own projects and wishes are never copied')
  assert.ok(p.nearby && Object.keys(p.nearby.cells).length > 0 && p.nearby.radius === 6)
  assert.ok(f.built.header.truncated.some((t) => t.field === 'nearby'))
  assert.ok(f.built.header.redaction.replaced >= 2 && f.built.header.redaction.dropped >= 1)
  assert.equal(o.truthSource, 'fixture-author')
  assert.ok(o.capturedSymptom.present)
})

test('the symptom is verified in the source logs first; a capture of something that is not there is refused', () => {
  const dir = mk(), fx = D.makeSources(path.join(dir, 'src'))
  const tooStrict = Cap.buildCapture({ ...fx.opts, symptom: { ...fx.opts.symptom, minRuns: 80 } })
  assert.equal(tooStrict.code, 'symptom-not-in-source')
  assert.equal(Cap.buildCapture({ ...fx.opts, symptom: { kind: 'repeat-failure', step: 'nothing', minRuns: 3, windowMs: 3600000 } }).code, 'symptom-not-in-source')
  assert.equal(Cap.buildCapture({ ...fx.opts, symptom: { kind: 'bogus' } }).code, 'bad-symptom')
  assert.equal(Cap.buildCapture({ ...fx.opts, sources: { ...fx.opts.sources, snapshot: undefined } }).code, 'no-snapshot')
  assert.equal(Cap.buildCapture({ ...fx.opts, sources: { ...fx.opts.sources, stepsFile: path.join(dir, 'none.jsonl') } }).code, 'missing-source')
  assert.equal(Cap.buildCapture({ ...fx.opts, at: fx.T_END - 30 * 86400000 }).code, 'no-history-in-window', 'a failure window with no history in it')
})

test('sources are read only when they are plain, non-secret files outside live folders', () => {
  const dir = mk(), fx = D.makeSources(path.join(dir, 'src'))
  const copy = (name) => { const p = path.join(dir, name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.copyFileSync(fx.opts.sources.stepsFile, p); return p }
  assert.equal(Cap.buildCapture({ ...fx.opts, sources: { ...fx.opts.sources, stepsFile: copy('.env') } }).code, 'secret-source')
  assert.equal(Cap.buildCapture({ ...fx.opts, sources: { ...fx.opts.sources, stepsFile: copy('bot.local.env') } }).code, 'secret-source')
  assert.equal(Cap.buildCapture({ ...fx.opts, sources: { ...fx.opts.sources, stepsFile: copy('MC-Player-live/brain/state/runlog/steps.jsonl') } }).code, 'live-source')
  assert.equal(Cap.buildCapture({ ...fx.opts, sources: { ...fx.opts.sources, stepsFile: copy('.minecraft/steps.jsonl') } }).code, 'live-source')
  assert.equal(Cap.buildCapture({ ...fx.opts, sources: { ...fx.opts.sources, stepsFile: dir } }).code, 'not-a-file')
  const link = path.join(dir, 'link.jsonl')
  let linked = true
  try { fs.symlinkSync(fx.opts.sources.stepsFile, link) } catch { linked = false }
  if (linked) assert.equal(Cap.buildCapture({ ...fx.opts, sources: { ...fx.opts.sources, stepsFile: link } }).code, 'link-source')
})

test('inputs are bounded: a huge log is read from its tail, rows and lists are capped, and every cut is recorded', () => {
  const dir = mk(), fx = D.makeSources(path.join(dir, 'src'))
  const big = path.join(dir, 'big-steps.jsonl')
  const rows = fs.readFileSync(fx.opts.sources.stepsFile, 'utf8').split('\n').filter(Boolean)
  const pad = 'x'.repeat(400)
  fs.writeFileSync(big, Array.from({ length: 12 }, () => rows.map((r) => JSON.stringify({ ...JSON.parse(r), pad }))).flat().join('\n') + '\n')
  assert.ok(fs.statSync(big).size > 2 * Cap.LIMITS.maxSourceBytes)
  const snap = JSON.parse(JSON.stringify(fx.opts.sources.snapshot)); snap.bag = Array.from({ length: 90 }, (_, i) => ({ slot: i, name: 'item_' + String.fromCharCode(97 + (i % 26)) + Math.floor(i / 26), count: i + 1 }))
  snap.mobs = Array.from({ length: 30 }, (_, i) => ({ name: 'zombie', x: i, y: 64, z: 0 }))
  const b = Cap.buildCapture({ ...fx.opts, sources: { ...fx.opts.sources, stepsFile: big, snapshot: snap } })
  assert.ok(b.ok, b.reason)
  assert.ok(b.player.history.length <= Cap.LIMITS.maxHistory && b.player.attempts.length <= Cap.LIMITS.maxAttempts)
  assert.equal(Object.keys(b.player.state.bag).length, Cap.LIMITS.maxBag)
  assert.equal(b.player.mobs.length, Cap.LIMITS.maxMobs)
  const cuts = b.header.truncated.map((t) => t.field)
  for (const f of ['steps.jsonl', 'state.bag', 'mobs']) assert.ok(cuts.includes(f), `${f} cut not recorded: ${cuts}`)
  assert.ok(JSON.stringify(b.player).length < Cap.LIMITS.maxCaptureBytes)
})

// ---------------------------------------------------------------- the store: disk use, retention, cleanup
test('a capture is verified on load: tampering, a missing file and a leaked canary are all refused', () => {
  const f = fixture('repeat-failure')
  assert.ok(f.store.load(f.saved.id).ok)
  const pf = path.join(f.saved.dir, 'player.json'), orig = fs.readFileSync(pf)
  fs.writeFileSync(pf, orig.toString().replace('"hp":20', '"hp":19')); assert.equal(f.store.load(f.saved.id).code, 'corrupt')
  fs.writeFileSync(pf, orig); assert.ok(f.store.load(f.saved.id).ok)
  fs.rmSync(path.join(f.saved.dir, 'oracle.json')); assert.equal(f.store.load(f.saved.id).code, 'corrupt')
  assert.equal(f.store.load('../../etc').code, 'invalid-id')
  const leaky = JSON.parse(JSON.stringify(f.built)); leaky.player.note = leaky.oracle.canary
  assert.equal(bigStore(mk()).save(leaky).code, 'canary-in-player', 'a bundle that already leaks is never written')
})

test('disk use is bounded: per capture, per store, by count, and by free space; saving the same capture twice changes nothing', () => {
  const dir = mk(), fx = D.makeSources(path.join(dir, 'src'))
  const built = Cap.buildCapture(fx.opts)
  assert.equal(bigStore(path.join(dir, 's1'), { maxCaptureBytes: 1000 }).save(built).code, 'too-large')
  assert.equal(Cap.openStore(path.join(dir, 's2'), { create: true, freeBytes: 1000 }).save(built).code, 'disk-low')
  assert.equal(Cap.openStore(path.join(dir, 's3'), { create: true, freeBytes: () => { throw new Error('no statfs') } }).save(built).code, 'disk-unknown')
  assert.equal(fs.readdirSync(path.join(dir, 's3')).filter((n) => n.startsWith('rc-') || n.startsWith('.tmp')).length, 0, 'a refused save leaves nothing behind')
  const s = bigStore(path.join(dir, 's4'))
  const a = s.save(built), again = s.save(built)
  assert.ok(a.ok && again.ok && again.duplicate && again.id === a.id)
  assert.equal(s.usage().captures, 1)
  assert.equal(bigStore(path.join(dir, 's5'), { maxTotalBytes: 10 }).save(built).code, 'store-budget')
})

test('retention evicts the oldest captures, never the one being saved, and only when that makes room', () => {
  const dir = mk(), store = bigStore(path.join(dir, 'store'), { maxCaptures: 2 })
  const ids = []
  for (let i = 0; i < 4; i++) {
    const fx = D.makeSources(path.join(dir, 'src' + i), { seed: 10 + i })
    const b = Cap.buildCapture({ ...fx.opts, now: Date.UTC(2026, 11, 11, 10 + i) })
    const r = store.save(b); assert.ok(r.ok, r.reason); ids.push(r.id)
  }
  const left = store.list().captures.map((c) => c.id)
  assert.equal(left.length, 2)
  assert.deepEqual(left.sort(), ids.slice(2).sort(), 'the two newest are kept')
  const tight = bigStore(path.join(dir, 'tight'), { maxTotalBytes: 60000 })   // fits one capture, never two
  const fx = D.makeSources(path.join(dir, 'srcT'), { seed: 99 })
  assert.ok(tight.save(Cap.buildCapture(fx.opts)).ok)
  const fx2 = D.makeSources(path.join(dir, 'srcU'), { seed: 98, kind: 'cycle' })
  const r2 = tight.save(Cap.buildCapture(fx2.opts)); assert.ok(r2.ok, r2.reason); assert.equal(r2.evicted.length, 1)
  assert.equal(tight.list().captures.length, 1)
})

test('cleanup removes killed saves and captures that no longer verify, touches nothing it did not create, and purge needs its word', () => {
  const f = fixture('repeat-failure')
  const root = f.store.root
  fs.mkdirSync(path.join(root, '.tmp-rc-0123456789ab-abcdef')); fs.writeFileSync(path.join(root, '.tmp-rc-0123456789ab-abcdef', 'player.json'), '{}')
  fs.copyFileSync(path.join(f.saved.dir, 'capture.json'), path.join(root, '.tmp-rc-0123456789ab-abcdef', 'capture.json'))
  fs.writeFileSync(path.join(root, 'notes.txt'), 'somebody else\'s file')
  fs.mkdirSync(path.join(root, 'rc-ffffffffffff')); fs.writeFileSync(path.join(root, 'rc-ffffffffffff', 'capture.json'), '{"marker":"mc-replay-captures","files":{}}')
  const dry = f.store.cleanup({ dryRun: true })
  assert.deepEqual(dry.removed.sort(), ['.tmp-rc-0123456789ab-abcdef', 'rc-ffffffffffff'].sort())
  assert.ok(fs.existsSync(path.join(root, 'rc-ffffffffffff')), 'a dry run removes nothing')
  const done = f.store.cleanup()
  assert.deepEqual(done.unknown, ['notes.txt'])
  assert.ok(fs.existsSync(path.join(root, 'notes.txt')) && fs.existsSync(f.saved.dir), 'a stranger\'s file and the good capture stay')
  assert.ok(!fs.existsSync(path.join(root, 'rc-ffffffffffff')) && !fs.existsSync(path.join(root, '.tmp-rc-0123456789ab-abcdef')))
  assert.equal(f.store.purge({}).code, 'confirm'); assert.ok(fs.existsSync(f.saved.dir))
  assert.deepEqual(f.store.purge({ confirm: 'purge-all' }).removed, [f.saved.id])
  assert.ok(fs.existsSync(path.join(root, 'notes.txt')), 'even purge leaves what is not ours')
  assert.equal(f.store.remove('rc-000000000000').code, 'no-capture')
})

test('one writer at a time: a held lock refuses a second writer, and a dead owner\'s lock is recovered', () => {
  const f = fixture('repeat-failure')
  const lockFile = path.join(f.store.root, '.store.lock')
  const held = require('../tools/offline/lib/campaign-lock').acquire(lockFile, { purpose: 'test holder' })
  assert.ok(held.ok)
  const other = D.makeSources(path.join(f.dir, 'other'), { kind: 'cycle' }), b = Cap.buildCapture(other.opts)
  assert.equal(f.store.save(b).code, 'locked'); assert.equal(f.store.remove(f.saved.id).code, 'locked'); assert.equal(f.store.cleanup().code, 'locked'); assert.equal(f.store.purge({ confirm: 'purge-all' }).code, 'locked')
  assert.ok(f.store.load(f.saved.id).ok, 'reading needs no lock, and nothing was written')
  held.release()
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 2147483000, host: os.hostname(), token: 'dead', purpose: 'a writer that was killed', at: 1 }))
  assert.ok(f.store.save(b).ok, 'a dead owner on this machine does not block the store')
  assert.ok(!fs.existsSync(lockFile), 'and the lock is released')
  assert.deepEqual(f.store.list().unknown, [], 'the lock file is not reported as a stranger\'s file')
})

test('a folder that is not a store is never adopted; the store never lives in or reads a live folder', () => {
  const dir = mk(), other = path.join(dir, 'precious'); fs.mkdirSync(other); fs.writeFileSync(path.join(other, 'a.txt'), 'x')
  const fx = D.makeSources(path.join(dir, 'src')), built = Cap.buildCapture(fx.opts)
  const r = Cap.openStore(other, { create: true, freeBytes: FREE }).save(built)
  assert.equal(r.code, 'not-ours'); assert.deepEqual(fs.readdirSync(other), ['a.txt'])
  assert.equal(Cap.openStore(path.join(dir, '.minecraft', 'saves', 'replays'), { create: true, freeBytes: FREE }).save(built).code, 'live-path')
  assert.equal(Cap.openStore(path.join(dir, 'nothing'), { create: false }).list().code, 'no-store', 'reading a store that is not there creates nothing')
  assert.ok(!fs.existsSync(path.join(dir, 'nothing')))
})

test('a save killed halfway leaves the previous captures intact and a leftover that cleanup removes', () => {
  const f = fixture('repeat-failure')
  const fx = D.makeSources(path.join(f.dir, 'src2'), { seed: 3, kind: 'cycle' })
  const b2 = Cap.buildCapture(fx.opts)
  const realRename = fs.renameSync
  fs.renameSync = () => { throw Object.assign(new Error('killed'), { code: 'EIO' }) }
  let r
  try { r = f.store.save(b2) } finally { fs.renameSync = realRename }
  assert.equal(r.code, 'write-failed')
  assert.ok(f.store.load(f.saved.id).ok, 'the earlier capture is untouched')
  assert.equal(f.store.list().captures.length, 1)
  assert.deepEqual(f.store.list().leftovers.length, 0, 'the failed save cleaned its own folder up')
})

// ---------------------------------------------------------------- replay: the documented stall
test('the documented stall (#445: iron retried every few minutes with a missing tool) reproduces in every repeat, with evaluator physics and with inferred physics', slow, async () => {
  for (const withPhysics of [true, false]) {
    const f = fixture('repeat-failure', { withPhysics })
    const rep = await Sc.reproduce(f.loaded(), { repeats: 5, controls: false })
    assert.equal(rep.verdict, 'reproduced', JSON.stringify(rep.reasons))
    assert.deepEqual([rep.shown, rep.repeats, rep.rate], [5, 5, 1])
    assert.equal(rep.scenario.provenance.physics, withPhysics ? 'fixture-author' : 'inferred-from-attempts')
    for (const r of rep.runs) {
      assert.ok(r.observed.runs >= 20 && r.observed.failedRuns === r.observed.runs, `seed ${r.seed}: ${JSON.stringify(r.observed)}`)
      assert.deepEqual(r.observed.codes, ['missing-tool'])
    }
    assert.ok(new Set(rep.runs.map((r) => r.observed.lastAtMs)).size > 1, 'the seeds really differ (different clocks over one world)')
    assert.equal(rep.symptom.captured.observed.codes[0], 'missing-tool')
    assert.ok(rep.symptom.comparison.some((c) => c.field === 'runs' && c.captured >= 20 && c.replayed >= 20), 'captured and replayed numbers are reported side by side')
  }
})

test('the same capture and seeds give the same report; other seeds give other clocks and the same verdict', slow, async () => {
  const f = fixture('repeat-failure')
  const strip = (r) => JSON.stringify({ v: r.verdict, runs: r.runs.map((x) => [x.seed, x.observed]), diff: r.stateDiff })
  const a = await Sc.reproduce(f.loaded(), { repeats: 3, controls: false }), b = await Sc.reproduce(f.loaded(), { repeats: 3, controls: false })
  assert.equal(strip(a), strip(b))
  const c = await Sc.reproduce(f.loaded(), { repeats: 3, seed0: 50, controls: false })
  assert.equal(c.verdict, 'reproduced'); assert.notEqual(strip(a), strip(c))
})

test('state differences are reported precisely: none at the start, and the ones at the end are listed with both values', slow, async () => {
  const f = fixture('repeat-failure')
  const rep = await Sc.reproduce(f.loaded(), { repeats: 3, controls: false })
  assert.deepEqual(rep.stateDiff.initial, [])
  assert.ok(rep.stateDiff.final.every((d) => 'path' in d && 'captured' in d && 'replayed' in d))
  assert.ok(rep.stateDiff.knownLoss.some((t) => t.field === 'nearby'), 'what the capture bounds cut is listed as known loss')
  const tweaked = await Sc.reproduce(f.loaded(), { repeats: 3, controls: false, tweak: (s) => { s.world.bag.oak_log = 1; s.world.food = 3 } })
  assert.equal(tweaked.verdict, 'rejected')
  assert.ok(tweaked.reasons.some((r) => r.code === 'fixture-diverged'))
  assert.deepEqual(tweaked.stateDiff.initial.map((d) => d.path).sort(), ['bag.oak_log', 'food'])
  assert.deepEqual(tweaked.stateDiff.initial.find((d) => d.path === 'bag.oak_log'), { path: 'bag.oak_log', captured: 6, replayed: 1, kind: 'value' })
})

test('a replay that cannot reproduce the symptom is rejected, with the reason', slow, async () => {
  const f = fixture('repeat-failure')
  // 1. the documented repair (#445's retry policy) switched on: the stall is gone, so this world is no longer a reproduction
  const fixed = await Sc.reproduce(f.loaded(), { repeats: 3, controls: false, config: { retry: 'on' } })
  assert.equal(fixed.verdict, 'rejected'); assert.equal(fixed.reasons[0].code, 'symptom-absent'); assert.equal(fixed.shown, 0)
  assert.ok(fixed.runs.every((r) => r.observed.runs < 20), JSON.stringify(fixed.runs.map((r) => r.observed.runs)))
  // 2. a capture whose evaluator physics do not fail: the bot's own logs say it did, the replay says it works
  const l = f.loaded(); l.oracle.physics.iron = { cost: 30000, effect: { bagAdd: { raw_iron: 2 } } }
  const healthy = await Sc.reproduce(l, { repeats: 3, controls: false })
  assert.equal(healthy.verdict, 'rejected'); assert.equal(healthy.reasons[0].code, 'symptom-absent')
  // 3. a step list that does not contain the failing step
  const l2 = f.loaded(); l2.player.stepList = l2.player.stepList.filter((s) => s.id !== 'iron')
  const missing = await Sc.reproduce(l2, { repeats: 3, controls: false })
  assert.equal(missing.verdict, 'rejected'); assert.equal(missing.reasons[0].code, 'step-missing'); assert.deepEqual(missing.runs, [])
  // 4. too few repeats to say anything
  const few = await Sc.reproduce(f.loaded(), { repeats: 2, controls: false })
  assert.equal(few.verdict, 'rejected'); assert.equal(few.reasons[0].code, 'too-few-repeats')
  // 5. a capture that never showed the symptom in its own logs
  const l3 = f.loaded(); l3.oracle.capturedSymptom = { present: false }
  assert.equal((await Sc.reproduce(l3, { repeats: 3 })).reasons[0].code, 'symptom-not-in-source')
})

test('a replay cut short by the step cap says so instead of reading its silence as "no symptom"', slow, async () => {
  const f = fixture('repeat-failure')
  const rep = await Sc.reproduce(f.loaded(), { repeats: 3, controls: false, horizonMs: 24 * 3600000, config: { retry: 'on' } })
  assert.equal(rep.verdict, 'rejected')
  assert.deepEqual(rep.reasons.map((r) => r.code), ['symptom-absent', 'run-cut-short'])
  assert.ok(rep.runs.every((r) => !r.reachedHorizon))
  const normal = await Sc.reproduce(f.loaded(), { repeats: 3, controls: false })
  assert.ok(normal.runs.every((r) => r.reachedHorizon))
})

test('a symptom that shows in only some repeats is "unstable", not accepted', slow, async (t) => {
  const f = fixture('repeat-failure')
  const l = f.loaded()
  const rb = Sc.rebuild(l.player, l.oracle)
  const counts = []
  for (let s = 1; s <= 5; s++) counts.push((await Sc.runOnce(rb.scenario, { ...l.oracle.symptom, minRuns: 2 }, s, null)).observed.runs)
  const top = Math.max(...counts)
  if (top === Math.min(...counts)) return t.skip('the jitter gave every seed the same count on this machine: nothing to tell apart')
  l.oracle.symptom.minRuns = top
  const rep = await Sc.reproduce(l, { repeats: 5, controls: false })
  assert.equal(rep.verdict, 'rejected'); assert.equal(rep.reasons[0].code, 'unstable')
  assert.ok(rep.shown > 0 && rep.shown < 5)
  assert.equal((await Sc.reproduce(l, { repeats: 5, controls: false, needed: 0.2 })).verdict, 'reproduced', 'a looser acceptance share is the caller\'s explicit choice')
})

test('controls: worlds where the symptom must be absent are checked, and an oracle that cannot tell them apart rejects the capture', slow, async () => {
  const f = fixture('repeat-failure')
  const rep = await Sc.reproduce(f.loaded(), { repeats: 3 })
  assert.equal(rep.verdict, 'reproduced')
  const byName = Object.fromEntries(rep.controls.map((c) => [c.name, c]))
  assert.deepEqual([byName['need-supplied'].verdict, byName['need-supplied'].behaved], ['rejected', true])
  assert.deepEqual([byName['step-works'].verdict, byName['step-works'].behaved], ['rejected', true])
  assert.equal(byName['retry-on'].behaved, null, 'the repair control is informational')
  assert.equal(byName['retry-on'].verdict, 'rejected', 'with the retry policy on, the same world no longer stalls (documented in docs/RETRY.md)')
  // a symptom with no way to see progress calls everything a stall: the controls catch it
  const l = f.loaded(); l.oracle.symptom.progress = []
  const vac = await Sc.reproduce(l, { repeats: 3 })
  assert.equal(vac.verdict, 'rejected'); assert.ok(vac.reasons.some((r) => r.code === 'vacuous-oracle'))
})

test('inferred physics: the control that depends on unobserved success is informational, the oracle check is not', slow, async () => {
  const f = fixture('repeat-failure', { withPhysics: false })
  const rep = await Sc.reproduce(f.loaded(), { repeats: 3 })
  assert.equal(rep.verdict, 'reproduced')
  const byName = Object.fromEntries(rep.controls.map((c) => [c.name, c]))
  assert.equal(byName['need-supplied'].expect, null, 'success was never observed, so what supplying the need does is not asserted')
  assert.equal(byName['step-works'].behaved, true)
  assert.ok(rep.scenario.notes.some((n) => /success is assumed to gain nothing/.test(n)))
  assert.ok(rep.gaps.some((g) => /physics: no evaluator ground truth/.test(g)))
})

// ---------------------------------------------------------------- the boundary between evaluator and player
test('the oracle reads the evaluator\'s ledger, not the bot\'s word: a step that claims success and gains nothing is still a stall', slow, async () => {
  const f = fixture('repeat-failure')
  const l = f.loaded(); l.oracle.physics.iron = { cost: 30000, effect: {} }      // never fails, never gains: the bot has nothing to complain about
  const rep = await Sc.reproduce(l, { repeats: 3, controls: false })
  assert.equal(rep.verdict, 'reproduced', JSON.stringify(rep.reasons))
  const o = rep.runs[0].observed
  assert.ok(o.falseSuccess >= 20 && o.failedRuns === 0, JSON.stringify(o))
  assert.deepEqual(rep.playerSide.selfReport.fails && rep.playerSide.selfReport.fails.iron || 0, 0, 'the bot believes every attempt worked')
})

test('nothing from the evaluator reaches the player side; a fixture that puts a secret where the bot can read it is caught and rejected', slow, async () => {
  const f = fixture('repeat-failure')
  const ok = await Sc.reproduce(f.loaded(), { repeats: 3, controls: false })
  assert.ok(ok.boundary.crossings > 100 && ok.boundary.leaks === 0 && ok.boundary.canaryChecked)
  const l = f.loaded(); l.oracle.physics.iron.fail.why = 'because ' + l.oracle.canary           // the contract hands a step's `why` to the bot: this is a fixture-author mistake
  const bad = await Sc.reproduce(l, { repeats: 3, controls: false })
  assert.equal(bad.verdict, 'rejected'); assert.ok(bad.reasons.some((r) => r.code === 'oracle-leak')); assert.ok(bad.leaks > 0)
  // and the world's hidden state is not part of what the bot is handed
  const l2 = f.loaded(); l2.oracle.hidden = { vault: l2.oracle.canary }
  const clean = await Sc.reproduce(l2, { repeats: 3, controls: false })
  assert.equal(clean.verdict, 'reproduced'); assert.equal(clean.leaks, 0)
  assert.ok(clean.evaluator.hidden.includes('vault') && !JSON.stringify(clean.playerSide).includes(l2.oracle.canary), 'hidden state is reported on the evaluator side only')
})

// ---------------------------------------------------------------- a diversion
test('the documented diversion (#444: upkeep steps re-arm each other and the due iron step never runs) reproduces; a goal that was not due is rejected', slow, async () => {
  const f = fixture('cycle')
  const rep = await Sc.reproduce(f.loaded(), { repeats: 4 })
  assert.equal(rep.verdict, 'reproduced', JSON.stringify(rep.reasons))
  for (const r of rep.runs) assert.deepEqual([r.observed.goalRuns, r.observed.goalDue, r.observed.pattern], [0, true, ['stash', 'storage']])
  assert.equal(rep.symptom.captured.observed.goalDue, 'unknown', 'the capture alone cannot say the goal was due; the replay can')
  const c = Object.fromEntries(rep.controls.map((x) => [x.name, x]))
  assert.deepEqual([c['no-rearm'].verdict, c['no-rearm'].behaved], ['rejected', true])
  // the goal is not due in this world: the same stash/storage pattern is upkeep, not a diversion
  const l = f.loaded(); l.player.stepList = l.player.stepList.map((s) => (s.id === 'iron' ? { ...s, due: [{ bagGte: ['raw_iron', 99] }] } : s))
  const notDue = await Sc.reproduce(l, { repeats: 3, controls: false })
  assert.equal(notDue.verdict, 'rejected'); assert.equal(notDue.reasons[0].code, 'symptom-absent')
  assert.equal(notDue.runs[0].observed.goalDue, false)
})

test('a cycle capture without evaluator physics is rebuilt from the observed pattern and says so', slow, async () => {
  const f = fixture('cycle', { withPhysics: false })
  const rep = await Sc.reproduce(f.loaded(), { repeats: 3, controls: false })
  assert.equal(rep.verdict, 'reproduced', JSON.stringify(rep.reasons))
  assert.equal(rep.scenario.provenance.cycle, 'inferred')
  assert.ok(rep.scenario.notes.some((n) => /cycle stash -> storage inferred/.test(n)))
})

// ---------------------------------------------------------------- the smallest scenario
test('minimizing keeps the symptom in every repeat and drops everything it does not need', slow, async () => {
  const f = fixture('repeat-failure')
  const rep = await Sc.reproduce(f.loaded(), { repeats: 3, controls: false, doMinimize: true })
  const m = rep.minimized
  assert.ok(m.confirmed && m.shown === m.repeats)
  assert.deepEqual(m.steps, ['iron'])
  assert.equal(m.cells, 0)
  assert.ok(m.horizonMs < rep.scenario.horizonMs && m.horizonMs >= 60 * 60000)
  assert.ok(m.log.removed.includes('step:storage') && m.log.removed.some((x) => x.startsWith('bag:')))
  assert.ok(m.log.probes <= 120)
  const again = await Sc.repeat(m.scenario, f.loaded().oracle.symptom, [11, 12, 13], null)
  assert.ok(again.every((r) => r.present), 'the shrunk scenario reproduces on seeds nobody tuned it on')
  const cyc = await Sc.reproduce(fixture('cycle').loaded(), { repeats: 3, controls: false, doMinimize: true })
  assert.deepEqual(cyc.minimized.steps.sort(), ['iron', 'stash', 'storage'], 'the cycle needs both upkeep steps and the goal it starves')
  assert.ok(cyc.minimized.log.kept.includes('flag:arm:stash'), 'the arming flag is what starts the cycle')
})

// ---------------------------------------------------------------- the simulator is safe to run
test('the simulator restores the clock, the environment and its temp folder, even when the run throws', slow, async () => {
  const f = fixture('repeat-failure')
  const rb = Sc.rebuild(f.loaded().player, f.loaded().oracle)
  const before = { now: Date.now, retry: process.env.AUTOPILOT_RETRY, reg: process.env.BOT_REGISTRY }
  process.env.AUTOPILOT_RETRY = 'shadow'
  const leftovers = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('replay-sim-')).length
  const n0 = leftovers()
  await Sim.play(rb.scenario, { seed: 1 })
  assert.equal(Date.now, before.now); assert.equal(process.env.AUTOPILOT_RETRY, 'shadow'); assert.equal(process.env.BOT_REGISTRY, before.reg)
  const broken = JSON.parse(JSON.stringify(rb.scenario)); broken.world.pos = null
  await assert.rejects(() => Sim.play(broken, { seed: 1 }))
  assert.equal(Date.now, before.now); assert.equal(process.env.AUTOPILOT_RETRY, 'shadow'); assert.equal(leftovers(), n0, 'no temp folders left behind')
  if (before.retry === undefined) delete process.env.AUTOPILOT_RETRY; else process.env.AUTOPILOT_RETRY = before.retry
})

test('the replay code needs no Minecraft, server, network or child process', () => {
  const files = fs.readdirSync(path.join(__dirname, '..', 'tools', 'offline', 'lib')).filter((n) => /^replay-/.test(n)).map((n) => path.join(__dirname, '..', 'tools', 'offline', 'lib', n)).concat(path.join(__dirname, '..', 'tools', 'offline', 'replay.js'))
  assert.ok(files.length >= 5)
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8')
    for (const banned of ["require('child_process')", "require('net')", "require('http')", "require('https')", "require('mineflayer')", "require('dgram')"]) assert.ok(!text.includes(banned), `${path.basename(file)} requires ${banned}`)
  }
})

// ---------------------------------------------------------------- the command line
test('the command line: demo reproduces and exits 0; a store round trip; a rejected replay exits 1; a refused capture exits 2', slow, () => {
  const run = (...a) => spawnSync(process.execPath, [path.join(__dirname, '..', 'tools', 'offline', 'replay.js'), ...a], { encoding: 'utf8', env: { ...process.env, NODE_PATH: process.env.NODE_PATH || '' }, timeout: 170000 })
  const demo = run('demo', '--repeats', '3')
  assert.equal(demo.status, 0, demo.stdout + demo.stderr)
  assert.match(demo.stdout, /REPRODUCED/); assert.match(demo.stdout, /replays +3 of 3 showed the symptom/); assert.match(demo.stdout, /boundary +\d+ values crossed to the player side, 0 carried/)
  const dir = mk(), root = path.join(dir, 'store')
  const fx = D.makeSources(path.join(dir, 'src'))
  const symptom = JSON.stringify(fx.opts.symptom)
  const stepList = path.join(dir, 'steps.json'); fs.writeFileSync(stepList, JSON.stringify(fx.opts.sources.stepList))
  const evaluator = path.join(dir, 'evaluator.json'); fs.writeFileSync(evaluator, JSON.stringify(fx.opts.evaluator))
  const snap = path.join(dir, 'snap.json'); fs.writeFileSync(snap, JSON.stringify(fx.opts.sources.snapshot))
  const results = path.join(dir, 'results.json'); fs.writeFileSync(results, JSON.stringify(fx.opts.sources.results))
  const cap = run('capture', '--root', root, '--symptom', symptom, '--steps', fx.opts.sources.stepsFile, '--trace', fx.opts.sources.traceFile, '--flags', fx.opts.sources.flagsFile, '--snapshot', snap, '--results', results, '--memory', fx.opts.sources.memoryFile, '--step-list', stepList, '--evaluator', evaluator, '--at', String(fx.T_END))
  assert.equal(cap.status, 0, cap.stdout + cap.stderr)
  const id = JSON.parse(cap.stdout).id
  assert.match(run('list', '--root', root).stdout, new RegExp(id))
  assert.equal(run('verify', id, '--root', root).status, 0)
  const shown = run('show', id, '--root', root).stdout
  assert.ok(!/ORACLE-/.test(shown), 'show never prints the evaluator half')
  const ok = run('run', id, '--root', root, '--repeats', '3', '--no-controls')
  assert.equal(ok.status, 0, ok.stdout + ok.stderr)
  fs.writeFileSync(path.join(root, id, 'player.json'), '{}')
  assert.equal(run('run', id, '--root', root).status, 2, 'a capture that fails its hash is refused, not replayed')
  assert.equal(run('capture', '--root', root, '--symptom', symptom, '--steps', path.join(dir, '.env'), '--snapshot', snap).status, 2)
  assert.equal(run('cleanup', '--root', root).status, 0)
})

test('cleanup, remove and purge leave unmarked lookalikes and unexpected files alone', () => {
  const f = fixture('repeat-failure')
  const names = ['rc-aaaaaaaaaaaa', '.tmp-rc-aaaaaaaaaaaa-bbbbbb']
  for (const name of names) fs.mkdirSync(path.join(f.store.root, name))
  fs.writeFileSync(path.join(f.saved.dir, 'notes.txt'), 'keep')
  assert.equal(f.store.remove(names[0]).ok, false)
  assert.equal(f.store.remove(f.saved.id).ok, false)
  assert.deepEqual(f.store.cleanup().removed, [])
  assert.deepEqual(f.store.purge({confirm:'purge-all'}).removed, [])
  for (const name of names) assert.ok(fs.existsSync(path.join(f.store.root, name)))
  assert.ok(fs.existsSync(path.join(f.saved.dir, 'notes.txt')))
})
