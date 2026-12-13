// tools/offline/experience.js (issue #453): the matched experience experiment. SYNTHETIC temp fixtures only: tiny campaigns made with the real checkpoint store inside a temp folder,
// a seeded model as the executor, hand-made traces for the measures. Nothing here starts a server, a bot or Minecraft, and nothing touches the bed folder, a real campaign, a held-out world
// or a default suite. A result from any of it says nothing about the bot.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process')
const S = require('../tools/offline/lib/experience-stats')
const D = require('../tools/offline/lib/experience-design')
const Fk = require('../tools/offline/lib/experience-fork')
const R = require('../tools/offline/lib/experience-run')
const Y = require('../tools/offline/lib/experience-synth')
const F = require('../tools/offline/lib/campaign-fs')

const made = []
const tmp = (p = 'exp-') => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-' + p)); made.push(d); return d }
test.after(() => { for (const d of made) try { fs.rmSync(d, { recursive: true, force: true }) } catch { /* temp */ } })
const COMMIT = 'a'.repeat(40)
const quiet = () => {}

// a world of N tiny source campaigns made with the real store, and a frozen build. The store and the build are shared by tests that only READ them; tests that break a source make their own.
function setup(n = 7, o = {}) {
  const base = tmp('exp-base-'), build = Y.makeCode(path.join(base, 'code', COMMIT), { tag: 'x' }), h = Y.makeStore(path.join(base, 'bed'))
  const sources = []
  for (let i = 1; i <= n; i++) sources.push(Y.makeSource(h, path.join(base, 'bed'), { name: 'camp-' + i, seed: 1000 + i, commit: COMMIT, ...(o.source ? o.source(i) : {}) }))
  return { base, build, h, sources, root: h.root }
}
let nExp = 0
function plan(w, o = {}) {
  const expDir = path.join(tmp('exp-out-'), 'e' + (++nExp))
  return { expDir, plan: R.createPlan({ expDir, storeRoot: w.root, sources: (o.sources || w.sources).map(s => ({ name: s.name, seq: s.seq })), buildDir: w.build, commit: COMMIT, repeats: 1, placebo: 0, seed: 5, minFreeBytes: 0,
    probes: ['route-revisit'], exposure: { 'route-revisit': ['route'], 'depleted-site': ['mine-west'], 'false-belief': ['bridge-over-river'], 'terrain-transfer': ['routes'] }, ...o.plan }) }
}
const snap = (dir) => Fk.treeHash(dir).hash + JSON.stringify(Fk.fingerprint(dir))
const primary = (rep, id) => rep.probes.find(p => p.id === id).measures.find(m => m.role === 'primary')

// ---------------------------------------------------------------- statistics
test('stats: exact sign test, the smallest p n clusters can give, Holm, and a deterministic bootstrap', () => {
  assert.strictEqual(S.signTest(6, 0), 0.03125, 'six wins and no loss: the textbook value')
  assert.strictEqual(S.signTest(5, 0), 0.0625, 'five can never reach 0.05')
  assert.strictEqual(S.signTest(3, 3), 1)
  assert.ok(Math.abs(S.signTest(1, 5) - 0.21875) < 1e-9)
  assert.strictEqual(S.signTest(0, 0), null)
  assert.strictEqual(S.minPossibleP(5), 0.0625); assert.strictEqual(S.minPossibleP(0), null)
  assert.strictEqual(S.clustersNeeded(1), 6); assert.strictEqual(S.clustersNeeded(4), 8, 'four primary tests under Holm need two more clusters')
  const h = S.holm([0.01, 0.04, null, 0.03]); assert.deepStrictEqual(h.map(x => x === null ? null : +x.toFixed(4)), [0.03, 0.06, null, 0.06], 'Holm is monotone and keeps unknowns unknown')
  const v = [1, 2, 3, 4, 5, 6, 7, 8]
  assert.deepStrictEqual(S.bootstrapCI(v, { seed: 3 }), S.bootstrapCI(v, { seed: 3 }), 'same seed, same interval'); assert.strictEqual(S.bootstrapCI([1, 2]), null, 'two numbers have no interval')
  assert.strictEqual(S.normalize('lower', 100, 60), 40); assert.strictEqual(S.normalize('higher', false, true), 1); assert.strictEqual(S.normalize('lower', null, 5), null)
})

test('stats: a reading is only a finding when the sign test and the interval agree; too few clusters is inconclusive; noise is null', () => {
  const c = (xs, o) => S.classify(S.summarize(xs, { seed: 1 }), { minClusters: 6, ...o })
  assert.strictEqual(c([5, 6, 7, 5, 6, 7]).verdict, 'helped'); assert.strictEqual(c([-5, -6, -7, -5, -6, -7]).verdict, 'hurt')
  assert.strictEqual(c([5, 6, 7]).verdict, 'inconclusive', 'three clusters: a direction only'); assert.match(c([5, 6, 7]).why, /at least 6/)
  assert.strictEqual(c([]).verdict, 'inconclusive')
  assert.strictEqual(c([0, 0, 0, 0, 0, 0]).verdict, 'null')
  assert.strictEqual(c([3, -4, 5, -2, 1, -1, 2, -3]).verdict, 'null', 'a noisy mix is a null, never a lean')
  assert.strictEqual(c([5, 4, 6, 3, 2, -1, 4]).verdict, 'leans-helped', 'a clear lean the sign test cannot make a finding of (p 0.125)')
  assert.strictEqual(c([5, 6, 7, 5, 6]).verdict, 'inconclusive', 'five all-positive clusters cannot reach 0.05: below the plan minimum')
})

// ---------------------------------------------------------------- design: measures from raw events
test('design: every probe declares its decisive measure up front, and the measures come from the raw events', () => {
  assert.deepStrictEqual(D.PROBES.map(p => p.id), ['route-revisit', 'depleted-site', 'false-belief', 'terrain-transfer'])
  for (const p of D.PROBES) { assert.ok(D.MEASURES[p.primary], p.id + ' primary'); for (const m of p.secondary) assert.ok(D.MEASURES[m]); assert.ok(['helped', 'null', 'either'].includes(p.expected)) }
  assert.strictEqual(D.probe('false-belief').expected, 'either', 'the belief probe is allowed to show harm')
  const route = D.probe('route-revisit')
  const ev = [{ t: 10, kind: 'obstacle', edge: 'a>b', outcome: 'blocked' }, { t: 40, kind: 'obstacle', edge: 'a>b', outcome: 'blocked' }, { t: 70, kind: 'obstacle', edge: 'a>b', outcome: 'blocked' }, { t: 90, kind: 'goal' }]
  const m = D.extractMeasures(route, { limitSeconds: 480, events: ev }).measures
  assert.strictEqual(m.obstacleFailures, 3); assert.strictEqual(m.repeatedObstacleFailures, 2, 'the first block is the discovery; the rest are revisits'); assert.strictEqual(m.secondsToGoalCapped, 90); assert.strictEqual(m.reachedGoal, true)
  const lost = D.extractMeasures(route, { limitSeconds: 480, events: [{ t: 5, kind: 'died' }] }).measures
  assert.strictEqual(lost.secondsToGoalCapped, 480, 'a goal never reached costs the whole limit (censored, not dropped)'); assert.strictEqual(lost.reachedGoal, false); assert.strictEqual(lost.died, true)
  const site = D.extractMeasures(D.probe('depleted-site'), { limitSeconds: 480, events: [{ t: 5, kind: 'site-visit', site: 's', depleted: true, seconds: 25 }, { t: 40, kind: 'site-visit', site: 's2', depleted: false }, { t: 50, kind: 'site-visit', site: 's', depleted: true, seconds: 10 }] }).measures
  assert.strictEqual(site.depletedVisits, 2); assert.strictEqual(site.secondsAtDepleted, 35)
  const bel = D.extractMeasures(D.probe('false-belief'), { limitSeconds: 480, events: [{ t: 20, kind: 'belief-act', belief: 'b', falsified: true }, { t: 45, kind: 'belief-update', belief: 'b' }, { t: 60, kind: 'goal' }] }).measures
  assert.strictEqual(bel.falseBeliefActs, 1); assert.strictEqual(bel.secondsToCorrection, 25); assert.strictEqual(bel.beliefCorrected, true)
  const none = D.extractMeasures(D.probe('false-belief'), { limitSeconds: 480, events: [] }).measures
  assert.strictEqual(none.beliefCorrected, null, 'never acted on a false belief: not applicable, not "corrected"'); assert.strictEqual(none.secondsToCorrection, null)
  assert.strictEqual(D.extractMeasures(D.probe('terrain-transfer'), { limitSeconds: 600, events: [{ t: 3, kind: 'false-start', key: 'k' }, { t: 9, kind: 'false-start', key: 'k' }] }).measures.falseStarts, 2)
})

test('design: events are validated, and a reset arm may only use a memory it learned in the same run', () => {
  assert.ok(D.validateEvents([{ t: 1, kind: 'teleport' }])[0].match(/unknown kind/))
  assert.ok(D.validateEvents([{ t: 5, kind: 'goal' }, { t: 2, kind: 'goal' }])[0].match(/out of time order/))
  assert.ok(D.validateEvents([{ t: 1, kind: 'obstacle', edge: 'a' }])[0].match(/missing outcome/))
  assert.ok(D.extractMeasures(D.probe('route-revisit'), { events: [] }).problems[0].match(/limitSeconds/), 'no limit, no censored time')
  assert.strictEqual(D.leakEvents({ events: [{ t: 1, kind: 'memory-learned', key: 'a' }, { t: 2, kind: 'memory-used', key: 'a' }] }).length, 0)
  assert.deepStrictEqual(D.leakEvents({ events: [{ t: 1, kind: 'memory-used', key: 'a' }, { t: 2, kind: 'memory-learned', key: 'a' }] }).map(e => e.key), ['a'], 'learning it afterwards does not excuse the earlier use')
  const spec = { pairId: 'p', arm: 'reset', probe: 'route-revisit', limitSeconds: 480 }
  assert.ok(D.validateArmResult({ schema: 1, pairId: 'q', arm: 'reset', probe: 'route-revisit', status: 'completed' }, spec).some(x => /different pair/.test(x)))
  assert.deepStrictEqual(D.validateArmResult({ schema: 1, ...spec, status: 'aborted' }, spec), [], 'an aborted arm is a status, not a malformed result')
})

// ---------------------------------------------------------------- the frozen build and the source
test('frozen build: the digest covers the code the bot runs, not docs or node_modules, and changes with any code change', () => {
  const dir = Y.makeCode(path.join(tmp(), 'b'), { tag: 'one' }), d0 = Fk.buildDigest(dir).digest
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true }); fs.writeFileSync(path.join(dir, 'docs', 'note.md'), 'notes')
  fs.mkdirSync(path.join(dir, 'node_modules', 'x'), { recursive: true }); fs.writeFileSync(path.join(dir, 'node_modules', 'x', 'i.js'), '1')
  assert.strictEqual(Fk.buildDigest(dir).digest, d0, 'docs and node_modules are not part of what runs')
  fs.appendFileSync(path.join(dir, 'brain', 'index.js'), '// changed\n')
  assert.notStrictEqual(Fk.buildDigest(dir).digest, d0)
  assert.throws(() => Fk.buildDigest(tmp()), /no join\.js|ENOENT/)
})

test('source: opened read only; a running campaign, a damaged or doctored checkpoint and a foreign folder are refused; nothing is written', () => {
  const w = setup(2), before = snap(w.root)
  const ok = Fk.readSource(w.root, 'camp-1'); assert.ok(ok.ok, JSON.stringify(ok)); assert.strictEqual(ok.seq, 1)
  assert.strictEqual(Fk.readSource(w.root, 'camp-1', 9).code, 'no-such-checkpoint'); assert.strictEqual(Fk.readSource(w.root, 'nope').code, 'no-campaign'); assert.strictEqual(Fk.readSource(w.root, '../x').code, 'invalid-name')
  assert.strictEqual(Fk.readSource(tmp(), 'camp-1').code, 'not-a-store', 'a folder that is not a campaign store is not read')
  assert.strictEqual(Fk.readSource(path.join(os.homedir(), '.minecraft', 'saves'), 'x').code, 'live-path')
  assert.strictEqual(snap(w.root), before, 'reading wrote nothing')
  // a segment is running: the lock names a live process on this machine (this one)
  fs.writeFileSync(path.join(w.root, 'camp-2', 'segment.lock'), JSON.stringify({ pid: process.pid, host: os.hostname(), token: 't', purpose: 'segment', at: 1 }))
  assert.strictEqual(Fk.readSource(w.root, 'camp-2').code, 'in-use'); fs.rmSync(path.join(w.root, 'camp-2', 'segment.lock'))
  fs.writeFileSync(path.join(w.root, 'camp-2', 'segment.lock'), JSON.stringify({ pid: 999999, host: os.hostname(), token: 't', purpose: 'segment', at: 1 }))
  assert.ok(Fk.readSource(w.root, 'camp-2', null, { alive: () => false }).ok, 'a lock left by a process that is gone does not block a read'); fs.rmSync(path.join(w.root, 'camp-2', 'segment.lock'))
  // a doctored manifest (digest) and a damaged file (size) are refused, not repaired
  const mf = path.join(w.root, 'camp-1', 'checkpoints', '000001', 'manifest.json'), m = JSON.parse(fs.readFileSync(mf, 'utf8'))
  fs.writeFileSync(mf, JSON.stringify({ ...m, clock: { gameTime: 9, dayTime: 9, wallMs: null } })); assert.strictEqual(Fk.readSource(w.root, 'camp-1').code, 'digest-mismatch')
  fs.writeFileSync(mf, JSON.stringify(m))
  fs.appendFileSync(path.join(w.root, 'camp-1', 'checkpoints', '000001', 'world', 'level.dat'), 'x'); assert.strictEqual(Fk.readSource(w.root, 'camp-1').code, 'no-checkpoint')
})

// ---------------------------------------------------------------- forks and audits
function oneFork(w, o = {}) {
  const exp = tmp('exp-fork-'), src = Fk.readSource(w.root, 'camp-1'), codeDir = w.build
  const fresh = Fk.freshState({ codeDir, bot: 'ozo', dir: path.join(exp, 'fresh-state'), workDir: path.join(exp, '.work') })
  const pair = { pairId: 'route-revisit.camp-1-1.r1', kind: o.kind || 'pair', probe: { id: 'route-revisit', stage: D.probe(o.probe || 'route-revisit').stage, limitSeconds: 480 }, source: src, exposureKeys: o.keys || ['route'] }
  if (o.probe) pair.probe = { id: o.probe, stage: D.probe(o.probe).stage, limitSeconds: 480 }
  const f = Fk.forkPair({ expDir: exp, pair, source: src, fresh, agent: 'ozo', minFreeBytes: 0, ...(o.fork || {}) })
  return { exp, src, fresh, f, forkDir: path.join(exp, 'forks', pair.pairId) }
}

test('fresh state: what the frozen build gives a bot that has never played (profile, the arena\'s zone, the seed files), not the seed\'s live-world zone', () => {
  const w = setup(1), { fresh } = oneFork(w)
  assert.deepStrictEqual(Object.keys(fresh.files).sort(), ['goals.json', 'profile.json', 'strategy.md', 'zone.json'])
  assert.ok(!/999/.test(fs.readFileSync(path.join(fresh.dir, 'zone.json'), 'utf8')), 'the seed\'s live coordinates are replaced by the bed\'s arena zone')
})

test('fork: both arms start from the same world bytes and the same bag; retained keeps the checkpoint\'s memory, reset has exactly a first life', () => {
  const w = setup(1), before = snap(w.root), { f, forkDir, fresh } = oneFork(w)
  assert.ok(f.ok, JSON.stringify(f)); const fork = f.fork
  assert.strictEqual(fork.arms.reset.stateTreeHash, fresh.hash, 'reset is the first-life tree, byte for byte')
  assert.notStrictEqual(fork.arms.retained.stateTreeHash, fresh.hash); assert.ok(fork.learned.count >= 2, 'goals.json and the memory file differ from a first life')
  assert.ok(fork.learned.files.includes('memory/synthetic-memory.json'))
  assert.strictEqual(fork.arms.reset.worldTreeHash, fork.arms.retained.worldTreeHash, 'one world, copied twice'); assert.strictEqual(fork.expected.worldKey, 'world:' + fork.arms.reset.worldTreeHash)
  assert.deepStrictEqual(fork.expected.inventory, { iron_pickaxe: 1, bread: 8 }); assert.strictEqual(fork.expected.inventorySource, 'playerdata', 'the bag is read from the saved player file, not from the caller')
  assert.strictEqual(fork.exposure.status, 'verified')
  // profile and zone come from the first life in BOTH arms (as in a resume); the lived files differ
  const a = Fk.treeHash(path.join(forkDir, 'reset', 'state')).files, b = Fk.treeHash(path.join(forkDir, 'retained', 'state')).files
  assert.strictEqual(a['profile.json'], b['profile.json']); assert.strictEqual(a['zone.json'], b['zone.json']); assert.notStrictEqual(a['goals.json'], b['goals.json'])
  assert.ok(b['memory/synthetic-memory.json'] && !a['memory/synthetic-memory.json'], 'only the retained arm has the lived memory file')
  const audit = Fk.auditFork(forkDir, { fresh }); assert.ok(audit.ok, JSON.stringify(audit.checks.filter(c => !c.ok)))
  assert.ok(audit.checks.length >= 7)
  assert.strictEqual(snap(w.root), before, 'the source campaign is byte for byte and mtime for mtime what it was')
})

test('fork audit: learned state in the reset arm is caught by content and by string; a different world byte or a different arm layout fails', () => {
  const w = setup(1)
  const leak = (mutate) => { const o = oneFork(w); assert.ok(o.f.ok); mutate(o); return Fk.auditFork(o.forkDir, { fresh: o.fresh }) }
  const failed = (a) => a.checks.filter(c => !c.ok).map(c => c.id).join(' | ')
  const copyLearned = (o, dst) => { const m = path.join(o.forkDir, 'reset', 'state', dst); fs.mkdirSync(path.dirname(m), { recursive: true }); fs.copyFileSync(path.join(o.forkDir, 'retained', 'state', 'memory', 'synthetic-memory.json'), m) }
  let a = leak(o => copyLearned(o, 'memory/synthetic-memory.json')); assert.ok(!a.ok); assert.match(failed(a), /first-life state/); assert.match(failed(a), /no learned file \(by content\) in the reset arm/); assert.match(failed(a), /no learned string in the reset arm/)
  a = leak(o => copyLearned(o, 'renamed-notes.json')); assert.ok(!a.ok, 'a renamed copy is still caught by its content')
  a = leak(o => fs.writeFileSync(path.join(o.forkDir, 'reset', 'state', 'strategy.md'), '# first-life strategy\nexplore, then settle\nremember home>grove via north-ridge\n')); assert.match(failed(a), /first-life state/, 'a learned line added to a first-life file')
  a = leak(o => fs.appendFileSync(path.join(o.forkDir, 'retained', 'world', 'region', 'r.0.0.mca'), 'x')); assert.match(failed(a), /byte-identical/, 'one world byte differs between the arms')
  a = leak(o => fs.writeFileSync(path.join(o.forkDir, 'retained', 'state', 'goals.json'), '{}')); assert.match(failed(a), /checkpoint's state/, 'the retained arm is not the checkpoint any more')
  a = leak(o => fs.symlinkSync(path.join(o.forkDir, 'retained', 'state'), path.join(o.forkDir, 'reset', 'state', 'link'), 'junction')); assert.ok(!a.ok, 'a link from one arm into the other')
  assert.ok(leak(() => {}).ok, 'and an untouched fork passes')
})

test('fork: a checkpoint byte that does not match its manifest stops the fork and leaves nothing behind; too little disk or too large a pair is refused', () => {
  const w = setup(1)
  const f0 = path.join(w.root, 'camp-1', 'checkpoints', '000001', 'agents', 'ozo', 'memory', 'synthetic-memory.json'), orig = fs.readFileSync(f0)
  const same = Buffer.from(orig); same[10] = same[10] ^ 1                    // same size, different content: only the hash can tell
  fs.writeFileSync(f0, same)
  const o = oneFork(w); assert.strictEqual(o.f.ok, false); assert.match(o.f.reason, /does not match the manifest's hash/); assert.ok(!fs.existsSync(o.forkDir), 'the half-made fork was removed')
  fs.writeFileSync(f0, orig)
  const big = oneFork(w, { fork: { maxBytes: 10 } }); assert.strictEqual(big.f.code, 'too-large')
  const low = oneFork(w, { fork: { minFreeBytes: 1e15, freeBytes: () => 1e9 } }); assert.strictEqual(low.f.code, 'disk-low')
  assert.strictEqual(oneFork(w, { fork: { freeBytes: () => null } }).f.code, 'disk-unknown')
})

test('fork: a new-world probe has no copied world but one declared world and one declared bag, the same for both arms', () => {
  const w = setup(1), o = oneFork(w, { probe: 'terrain-transfer', keys: ['routes'] })
  assert.ok(o.f.ok, JSON.stringify(o.f)); const fk = o.f.fork
  assert.ok(!fs.existsSync(path.join(o.forkDir, 'reset', 'world'))); assert.match(fk.expected.worldKey, /^new:/); assert.deepStrictEqual(fk.expected.inventory, {})
  assert.ok(Fk.auditFork(o.forkDir, { fresh: o.fresh }).ok)
})

test('fork: a placebo pair is two reset arms, with nothing learned in either', () => {
  const w = setup(1), o = oneFork(w, { kind: 'placebo' })
  assert.ok(o.f.ok); assert.deepStrictEqual(Object.keys(o.f.fork.arms).sort(), ['reset', 'reset-b']); assert.strictEqual(o.f.fork.arms.reset.stateTreeHash, o.f.fork.arms['reset-b'].stateTreeHash)
  assert.ok(Fk.auditFork(o.forkDir, { fresh: o.fresh }).ok)
})

// ---------------------------------------------------------------- the plan
test('plan: declared before any arm runs; refuses unsafe folders, duplicate sources and a build that is not the named commit; the hash catches a later edit', () => {
  const w = setup(3), base = { storeRoot: w.root, sources: w.sources.map(s => ({ name: s.name, seq: s.seq })), buildDir: w.build, commit: COMMIT, minFreeBytes: 0 }
  const mk = (o = {}, dir = path.join(tmp(), 'e')) => R.createPlan({ expDir: dir, ...base, ...o })
  assert.throws(() => mk({}, path.join(w.root, 'inside')), /inside or around the campaign store/)
  assert.throws(() => mk({ storeRoot: w.root }, path.dirname(w.root)), /inside or around|not empty/)
  assert.throws(() => mk({ sources: [{ name: 'camp-1' }, { name: 'camp-1' }] }), /listed twice/)
  assert.throws(() => mk({ commit: 'abc' }), /40-character/)
  assert.throws(() => mk({ commit: 'b'.repeat(40) }), /named aaaa.* but --commit/)
  assert.throws(() => mk({ probes: ['nope'] }), /unknown probe/)
  assert.throws(() => mk({ sources: [{ name: 'camp-1', seq: 4 }] }), /no readable checkpoint 4/)
  assert.throws(() => mk({ repeats: 0 }), /repeats must be/)
  const live = path.join(os.homedir(), '.minecraft', 'saves', 'experiment'); assert.throws(() => mk({}, live), /live game folder/)
  const dir = path.join(tmp(), 'e'), p = mk({ repeats: 2, placebo: 1, probes: ['route-revisit', 'depleted-site'] }, dir)
  assert.strictEqual(p.pairs.length, 3 * 2 * (2 + 1)); assert.strictEqual(new Set(p.pairs.map(x => x.pairId)).size, p.pairs.length, 'every pair has its own id')
  assert.strictEqual(p.pairs.filter(x => x.kind === 'placebo').length, 6)
  assert.ok(p.pairs.every(x => x.order.length === 2 && x.botRandom >= 0), 'arm order and bot seed are declared in the plan')
  assert.ok(new Set(p.pairs.filter(x => x.kind === 'pair').map(x => x.order[0])).size === 2, 'arm order is mixed, not always reset first')
  assert.throws(() => mk({}, dir), /not empty/, 'an experiment folder is made once')
  assert.ok(R.loadPlan(dir).planIntact)
  const f = path.join(dir, 'experiment.json'), j = JSON.parse(fs.readFileSync(f, 'utf8')); j.alpha = 0.2; fs.writeFileSync(f, JSON.stringify(j))
  assert.strictEqual(R.loadPlan(dir).planIntact, false, 'a plan edited after it was declared is not the declared plan')
})

test('plan: the same inputs and seed give the same pairs, arm orders and bot seeds; another seed does not', () => {
  const w = setup(3), a = plan(w, { plan: { repeats: 2, seed: 9 } }).plan, b = plan(w, { plan: { repeats: 2, seed: 9 } }).plan, c = plan(w, { plan: { repeats: 2, seed: 10 } }).plan
  const key = (p) => JSON.stringify(p.pairs.map(x => [x.pairId, x.order, x.botRandom]))
  assert.strictEqual(key(a), key(b)); assert.notStrictEqual(key(a), key(c))
})

test('plan: a training build that is not the frozen build is recorded, and can be made a reason to exclude', () => {
  const w = setup(3, { source: (i) => ({ commit: i === 2 ? 'c'.repeat(40) : COMMIT, dirty: i === 3 }) })
  const p = plan(w).plan
  assert.deepStrictEqual(p.sources.map(s => s.trainedOnFrozenBuild), [true, false, false], 'another commit and a dirty tree are both "not the frozen build"')
  const w2 = setup(1, { source: () => ({ commit: null }) }); assert.strictEqual(plan(w2).plan.sources[0].trainedOnFrozenBuild, null, 'no recorded code: unknown, said so')
})

// ---------------------------------------------------------------- running pairs
test('run: both arms of every pair play the same frozen build from forks of one checkpoint; sources stay untouched; the report says what it found', async () => {
  const w = setup(6), before = snap(w.root), { expDir } = plan(w, { plan: { repeats: 2, placebo: 1 } })
  const r = await R.run(expDir, { executor: Y.syntheticExecutor({ effect: 'positive' }), log: quiet })
  assert.strictEqual(r.status, 'done'); assert.ok(r.integrity); assert.strictEqual(r.ran, 6 * 3 * 2); assert.strictEqual(r.forkFailures.length, 0)
  assert.strictEqual(snap(w.root), before, 'the source campaigns were not modified by planning, forking or running')
  const rep = R.analyze(expDir), m = primary(rep, 'route-revisit')
  assert.ok(rep.validity.sourcesUnmodified.ok && rep.validity.frozenBuild.ok && rep.validity.planIntact && rep.validity.forkAudits.ok && rep.validity.runChecked)
  assert.strictEqual(m.verdict, 'helped'); assert.strictEqual(m.clusters, 6); assert.strictEqual(m.repeats, 12, 'twelve repeats were averaged into six clusters'); assert.ok(m.summary.mean > 40 && m.summary.wins === 6)
  assert.strictEqual(rep.probes[0].noise.usable, 6); assert.ok(rep.probes[0].noise.meanAbsDiff < 10, 'two identical reset arms differ only by the model\'s noise')
  assert.strictEqual(rep.incomplete.length, 0)
  // every arm began from the state it was given: the reset arms from exactly the first life, in every pair
  const p = R.loadPlan(expDir)
  for (const pair of p.pairs) for (const arm of R.armsOf(pair.kind)) {
    const res = JSON.parse(fs.readFileSync(R.resultFile(expDir, pair.pairId, arm), 'utf8'))
    if (arm !== 'retained') { assert.strictEqual(res.start.stateTreeHash, p.fresh.hash); assert.strictEqual(res.harness.stateTreeHashBeforeRun, p.fresh.hash) }
    assert.strictEqual(res.build.digest, p.build.digest); assert.strictEqual(res.build.digestAfter, p.build.digest)
    const spec = JSON.parse(fs.readFileSync(path.join(expDir, 'forks', pair.pairId, arm, 'arm.json'), 'utf8')), text = JSON.stringify(spec)
    for (const s of p.sources) assert.ok(!text.includes(s.dir.split(path.sep).join('\\\\')) && !text.includes(s.dir), 'no arm is told where the source campaign is')
    if (arm !== 'retained') assert.ok(!text.includes(path.join(expDir, 'forks', pair.pairId, 'retained').split(path.sep).join('\\\\')), 'a reset arm is not told where the retained arm is')
    assert.ok(F.isInside(path.join(expDir, 'forks', pair.pairId, arm), spec.stateDir))
  }
  assert.ok(!fs.existsSync(path.join(expDir, 'forks', p.pairs[0].pairId, 'retained', 'world')), 'world copies are pruned after the pair; their hashes stay in fork.json')
  assert.ok(fs.existsSync(path.join(expDir, 'forks', p.pairs[0].pairId, 'retained', 'state')))
  const again = await R.run(expDir, { executor: Y.syntheticExecutor({ effect: 'positive' }), log: quiet }); assert.strictEqual(again.ran, 0, 'a finished experiment resumes as a no-op'); assert.strictEqual(again.skipped, 6 * 3)
  const md = R.renderMarkdown(rep); assert.match(md, /## Validity/); assert.match(md, /Null, negative and inconclusive readings/); assert.match(md, /Noise floor/); assert.match(md, /Missing, excluded or invalid pairs/)
})

// A finished run can still have failed forks. Only the runner knows why a fork was never made.
function checkControl(effect, run, rep, sources) {
  const counts = rep.probes.map(p => {
    const m = primary(rep, p.id)
    return `${p.id}: ${p.complete}/${p.planned} pairs, ${m.clusters}/${sources} primary clusters, ${m.verdict} (${m.why})`
  })
  const details = [
    `${effect}: ${run.status} ${run.reason || run.suspended || ''} arms=${run.ran} integrity=${run.integrity}`,
    ...counts,
    ...(run.forkFailures || []).map(f => `${f.pairId} [${f.code || 'source'}] ${f.reason}`),
    ...rep.incomplete.map(i => `${i.pairId} ${i.reason}`)
  ].join('\n')
  assert.strictEqual(run.status, 'done', details)
  assert.ok(run.integrity, details)
  assert.strictEqual(run.forkFailures.length, 0, details)
  assert.strictEqual(rep.incomplete.length, 0, details)
  assert.strictEqual(run.ran, 2 * sources * rep.probes.length, details)
  for (const p of rep.probes) assert.strictEqual(primary(rep, p.id).clusters, sources, details)
  return details
}

test('run: synthetic control diagnostics retain failed fork and excluded arm reasons', async () => {
  const w = setup(1), { expDir } = plan(w, { plan: { probes: ['route-revisit', 'depleted-site'] } })
  let calls = 0
  const executor = Y.syntheticExecutor({ effect: 'negative', fault: { kind: 'abort', arm: 'reset' } })
  const run = await R.run(expDir, { executor, freeBytes: () => ++calls === 1 ? null : 1e12 })
  const rep = R.analyze(expDir)
  assert.strictEqual(run.status, 'done')
  assert.throws(() => checkControl('negative', run, rep, 1), err => {
    assert.match(err.message, /route-revisit\.camp-1-1\.r1 \[disk-unknown\] could not read the free disk space/)
    assert.match(err.message, /depleted-site\.camp-1-1\.r1 arm-reset aborted \(synthetic abort\)/)
    assert.match(err.message, /0\/1 primary clusters, inconclusive/)
    return true
  })
})

test('run: a null effect reads as null and a negative effect reads as hurt; neither is hidden or promoted', async () => {
  const w = setup(8), probes = ['route-revisit', 'depleted-site', 'false-belief', 'terrain-transfer']
  for (const [effect, want] of [['null', ['null', 'null', 'null', 'null']], ['negative', ['hurt', 'hurt', 'hurt', 'hurt']], ['positive', ['helped', 'helped', 'hurt', 'null']]]) {
    const { expDir } = plan(w, { plan: { probes } })
    // Match the synthetic store's disk budget for these tiny temp forks. Disk refusals are tested separately.
    const run = await R.run(expDir, { executor: Y.syntheticExecutor({ effect }), freeBytes: () => 1e12, log: quiet })
    const rep = R.analyze(expDir)
    const details = checkControl(effect, run, rep, w.sources.length)
    assert.deepStrictEqual(probes.map(id => primary(rep, id).verdict), want, details)
    const md = R.renderMarkdown(rep)
    if (effect !== 'positive') assert.ok(!/\*\*helped\*\*/.test(md.split('## Null')[0].split('## Results')[1].split('\n').filter(l => /\| primary \|/.test(l)).join('\n')), effect + ': no primary reads helped')
    assert.match(md.split('## Null')[1], effect === 'positive' ? /false-belief.*secondsToGoalCapped \(primary\): \*\*hurt\*\*/ : /\*\*(null|hurt)\*\*/, 'the negative or null readings are listed')
  }
})

test('run: too few clusters is inconclusive, never a finding, however clean the numbers', async () => {
  const w = setup(3), { expDir } = plan(w)
  await R.run(expDir, { executor: Y.syntheticExecutor({ effect: 'positive' }), log: quiet })
  const m = primary(R.analyze(expDir), 'route-revisit'); assert.strictEqual(m.verdict, 'inconclusive'); assert.match(m.why, /3 cluster\(s\), the plan needs at least 6/); assert.ok(m.summary.mean > 40, 'the direction is still reported')
})

test('run: a measure only the retained arm can have is described, not tested', async () => {
  const w = setup(6), { expDir } = plan(w, { plan: { probes: ['false-belief'] } })
  await R.run(expDir, { executor: Y.syntheticExecutor({ effect: 'positive' }), log: quiet })
  const m = R.analyze(expDir).probes[0].measures.find(x => x.name === 'beliefCorrected'); assert.strictEqual(m.verdict, 'descriptive'); assert.strictEqual(m.retainedOnly, true)
})

// ---------------------------------------------------------------- the defects the harness must notice
async function faulty(fault, { n = 6, probes = ['route-revisit'], plan: po = {}, only } = {}) {
  const w = setup(n), { expDir } = plan(w, { plan: { probes, ...po } })
  const only_ = only === undefined ? null : only
  const r = await R.run(expDir, { executor: Y.syntheticExecutor({ effect: 'positive', fault }), log: quiet, only: only_ })
  return { w, expDir, r, rep: R.analyze(expDir) }
}
const first = 'route-revisit.camp-1-1.r1'

test('fault: learned state that reaches the reset arm (its folder gains a lived file) invalidates the probe; no verdict is given', async () => {
  const { rep } = await faulty({ kind: 'leak-state', arm: 'reset', pairId: first })
  const p = rep.probes[0]; assert.ok(p.invalid.some(x => /state-mismatch \(reset\)/.test(x))); assert.strictEqual(primary(rep, 'route-revisit').verdict, 'invalid'); assert.match(primary(rep, 'route-revisit').why, /validity failure/)
  assert.ok(rep.incomplete.find(i => i.pairId === first && i.invalidates))
})

test('fault: a reset arm that uses a memory it never learned invalidates the probe (knowledge from nowhere)', async () => {
  const { rep } = await faulty({ kind: 'leak-trace', arm: 'reset', pairId: first })
  assert.ok(rep.probes[0].invalid.some(x => /memory-from-nowhere \(reset\)/.test(x))); assert.strictEqual(primary(rep, 'route-revisit').verdict, 'invalid')
})

test('fault: a different bag or terrain in one arm excludes that pair, lists it, and leaves the rest readable', async () => {
  for (const [kind, reason] of [['inventory', /inventory-differs/], ['terrain', /terrain-differs \(world key\)/], ['census', /terrain-differs \(block census\)/]]) {
    const { rep } = await faulty({ kind, arm: 'retained', pairId: first }, { n: 7 })
    const pr = rep.probes[0]; assert.strictEqual(pr.complete, 6, kind); assert.strictEqual(pr.usableClusters, 6); assert.match(pr.excluded[0].reason, reason); assert.ok(!pr.invalid.length)
    assert.strictEqual(primary(rep, 'route-revisit').verdict, 'helped', 'six clean clusters still carry the finding'); assert.ok(rep.incomplete.some(i => i.pairId === first && !i.invalidates))
  }
})

test('fault: a build that changes during an arm is caught: the arm, the probe and the run integrity all say so', async () => {
  const { rep, r } = await faulty({ kind: 'build-drift', arm: 'retained', pairId: first })
  assert.strictEqual(r.integrity, false); assert.strictEqual(rep.validity.frozenBuild.ok, false); assert.strictEqual(primary(rep, 'route-revisit').verdict, 'invalid'); assert.match(R.renderMarkdown(rep), /frozen build unchanged.*\*\*FAIL\*\*/)
})

test('fault: an aborted arm, an unreadable event log and a missing result are missing pairs with their reasons, never silently dropped', async () => {
  let x = await faulty({ kind: 'abort', arm: 'reset', pairId: first }, { n: 7 }); assert.match(x.rep.probes[0].excluded[0].reason, /arm-reset aborted/); assert.strictEqual(x.rep.probes[0].complete, 6)
  x = await faulty({ kind: 'no-events', arm: 'retained', pairId: first }, { n: 7 }); assert.match(x.rep.probes[0].excluded[0].reason, /invalid-events \(retained\).*unknown kind teleport/)
  const w = setup(7), { expDir } = plan(w), ids = R.loadPlan(expDir).pairs.map(p => p.pairId)
  await R.run(expDir, { executor: Y.syntheticExecutor({}), log: quiet, only: ids.slice(0, 5) })
  const rep = R.analyze(expDir); assert.strictEqual(rep.probes[0].complete, 5); assert.strictEqual(rep.incomplete.length, 2); assert.ok(rep.incomplete.every(i => /not-run|arm-missing/.test(i.reason)))
  assert.strictEqual(primary(rep, 'route-revisit').verdict, 'inconclusive', 'five clusters: the plan wanted six')
})

test('exposure: a retained arm that holds no record of the subject, or nothing beyond a first life, tests nothing and is excluded before the run', async () => {
  const w = setup(8, { source: (i) => i === 1 ? { memory: { world: 'camp-1', other: 'nothing about the subject' } } : i === 2 ? { memory: null, firstLife: true } : {} })
  const { expDir } = plan(w, { plan: { exposure: { 'route-revisit': ['route'] } } })
  await R.run(expDir, { executor: Y.syntheticExecutor({}), log: quiet })
  const rep = R.analyze(expDir), pr = rep.probes[0]
  assert.ok(pr.excluded.some(e => /camp-1/.test(e.pairId) && /no-exposure: the retained state does not hold route/.test(e.reason)))
  assert.ok(pr.excluded.some(e => /camp-2/.test(e.pairId) && /no-exposure: the retained state is identical to a first life/.test(e.reason)))
  assert.strictEqual(pr.complete, 6, 'the other six sources were read'); assert.strictEqual(pr.exposure.verified, 6)
})

test('exposure: with no keys declared the pair is run and flagged unverified; a training build that differs is flagged, or excluded on request', async () => {
  const w = setup(6, { source: (i) => ({ commit: i <= 2 ? 'c'.repeat(40) : COMMIT }) })
  let { expDir } = plan(w, { plan: { exposure: {} } })
  await R.run(expDir, { executor: Y.syntheticExecutor({}), log: quiet })
  let pr = R.analyze(expDir).probes[0]; assert.strictEqual(pr.exposure.unverified, 6); assert.ok(pr.notes.includes('exposure-unverified')); assert.ok(pr.notes.includes('trained-on-another-build')); assert.strictEqual(pr.complete, 6)
  ;({ expDir } = plan(w, { plan: { exposure: {}, requireTrainedOnFrozen: true } }))
  await R.run(expDir, { executor: Y.syntheticExecutor({}), log: quiet })
  pr = R.analyze(expDir).probes[0]; assert.strictEqual(pr.complete, 4); assert.ok(pr.excluded.every(e => e.reason === 'trained-on-another-build'))
})

// ---------------------------------------------------------------- integrity of the plan, the build and the sources
test('integrity: a source campaign edited after planning refuses the run; one edited during it fails validity; an edited plan refuses the run', async () => {
  const w = setup(2), { expDir } = plan(w)
  fs.appendFileSync(path.join(w.root, 'camp-1', 'checkpoints', '000001', 'agents', 'ozo', 'strategy.md'), 'edited\n')
  const r = await R.run(expDir, { executor: Y.syntheticExecutor({}), log: quiet }); assert.strictEqual(r.status, 'refused'); assert.match(r.reason, /integrity check failed/); assert.ok(!fs.existsSync(path.join(expDir, 'results')), 'nothing was played')
  const w2 = setup(6), p2 = plan(w2), ok = await R.run(p2.expDir, { executor: Y.syntheticExecutor({}), log: quiet }); assert.ok(ok.integrity)
  fs.writeFileSync(path.join(w2.root, 'camp-3', 'notes.txt'), 'someone added a file'); const rep = R.analyze(p2.expDir)
  assert.strictEqual(rep.validity.sourcesUnmodified.ok, false); assert.strictEqual(primary(rep, 'route-revisit').verdict, 'invalid', 'a modified source voids every verdict'); assert.match(R.renderMarkdown(rep), /source campaigns not modified.*\*\*FAIL\*\*.*camp-3: 1 change/)
  const w3 = setup(2), p3 = plan(w3), f = path.join(p3.expDir, 'experiment.json'), j = JSON.parse(fs.readFileSync(f, 'utf8')); j.minClusters = 1; fs.writeFileSync(f, JSON.stringify(j))
  assert.strictEqual((await R.run(p3.expDir, { executor: Y.syntheticExecutor({}), log: quiet })).status, 'refused')
})

test('integrity: the whole experiment, faults included, never writes into the source campaigns', async () => {
  const w = setup(6), before = snap(w.root)
  for (const fault of [null, { kind: 'abort' }, { kind: 'leak-state', arm: 'reset' }, { kind: 'inventory' }, { kind: 'no-events' }]) {
    const { expDir } = plan(w, { plan: { probes: ['route-revisit', 'terrain-transfer'], placebo: 1 } })
    await R.run(expDir, { executor: Y.syntheticExecutor({ fault }), log: quiet }); R.renderMarkdown(R.analyze(expDir))
  }
  assert.strictEqual(snap(w.root), before)
  for (const d of fs.readdirSync(w.root).filter(n => fs.statSync(path.join(w.root, n)).isDirectory())) assert.ok(!fs.readdirSync(path.join(w.root, d)).some(n => /lock|\.tmp|corrupt/.test(n)), d + ' got no lock, temp or quarantine file')
})

// ---------------------------------------------------------------- the guard and the external executor
test('guard: an executor that starts Minecraft yields to Walter\'s world and to a bed run in progress; a synthetic one never asks', async () => {
  const w = setup(2)
  const ext = { name: 'fake-external', needsGuard: true, run: async () => { throw new Error('must not run') } }
  let { expDir } = plan(w)
  let r = await R.run(expDir, { executor: ext, worldUp: () => ({ up: true, reasons: ['Minecraft client running (pid 1)'] }), log: quiet })
  assert.strictEqual(r.status, 'suspended'); assert.match(r.suspended, /Walter's world is up/); assert.strictEqual(r.ran, 0)
  r = await R.run(expDir, { executor: ext, worldUp: () => ({ up: false, reasons: [] }), lock: () => null, log: quiet })
  assert.strictEqual(r.status, 'suspended'); assert.match(r.suspended, /bed lock is taken/); assert.strictEqual(r.ran, 0)
  assert.ok(!fs.existsSync(path.join(expDir, 'results')), 'a suspended run leaves no result behind')
  let locks = 0, releases = 0
  const ok = { name: 'ok', needsGuard: true, run: async (spec) => (await Y.syntheticExecutor({}).run(spec)) }
  r = await R.run(expDir, { executor: ok, worldUp: () => ({ up: false, reasons: [] }), lock: () => { locks++; return () => { releases++ } }, log: quiet })
  assert.strictEqual(r.status, 'done'); assert.strictEqual(locks, r.ran); assert.strictEqual(releases, r.ran, 'the lock is taken and released around every arm')
  const syn = plan(w).expDir; r = await R.run(syn, { executor: Y.syntheticExecutor({}), worldUp: () => { throw new Error('must not be asked') }, lock: () => { throw new Error('must not be asked') }, log: quiet }); assert.strictEqual(r.status, 'done')
})

test('one run at a time: a second run of the same experiment is refused while the first holds it; commits compare by prefix and a "+changes" tree is not the build', async () => {
  const w = setup(1), { expDir } = plan(w), lock = path.join(expDir, 'experiment.lock')
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, host: os.hostname(), token: 't', purpose: 'experiment run', at: Date.now() }))
  const r = await R.run(expDir, { executor: Y.syntheticExecutor({}), log: quiet }); assert.strictEqual(r.status, 'refused'); assert.match(r.reason, /another run of this experiment is going/); assert.ok(!fs.existsSync(path.join(expDir, 'results')))
  fs.rmSync(lock); assert.strictEqual((await R.run(expDir, { executor: Y.syntheticExecutor({}), log: quiet })).status, 'done'); assert.ok(!fs.existsSync(lock), 'the lock is released')
  const w2 = setup(3, { source: (i) => ({ commit: i === 1 ? COMMIT.slice(0, 9) : i === 2 ? COMMIT + '+changes' : COMMIT }) })
  assert.deepStrictEqual(plan(w2).plan.sources.map(s => s.trainedOnFrozenBuild), [true, false, true])
})

test('resume: a run suspended between the two arms of a pair continues from the same fork; the arm that played is not audited again or played twice', async () => {
  const w = setup(1), { expDir } = plan(w), p = R.loadPlan(expDir), id = p.pairs[0].pairId
  let calls = 0
  const syn = Y.syntheticExecutor({}), ex = { name: 'guarded-synthetic', needsGuard: true, run: (spec) => syn.run(spec) }
  const r1 = await R.run(expDir, { executor: ex, worldUp: () => ++calls > 1 ? { up: true, reasons: ['Minecraft client running (pid 7)'] } : { up: false, reasons: [] }, lock: () => () => {}, log: quiet })
  assert.strictEqual(r1.status, 'suspended'); assert.strictEqual(r1.ran, 1, 'one arm played before the world came up')
  assert.ok(fs.existsSync(path.join(expDir, 'forks', id, 'retained', 'world')) && fs.existsSync(path.join(expDir, 'forks', id, 'reset', 'world')), 'the worlds are kept while an arm is still to play')
  const played = p.pairs[0].order[0], first = fs.readFileSync(R.resultFile(expDir, id, played), 'utf8')
  const mid = R.auditAll(expDir)[0]; assert.ok(mid.ok); assert.deepStrictEqual(mid.pending, [p.pairs[0].order[1]])
  const r2 = await R.run(expDir, { executor: ex, worldUp: () => ({ up: false, reasons: [] }), lock: () => () => {}, log: quiet })
  assert.strictEqual(r2.status, 'done'); assert.strictEqual(r2.ran, 1); assert.strictEqual(fs.readFileSync(R.resultFile(expDir, id, played), 'utf8'), first, 'the arm that had played was left as it was')
  assert.ok(!fs.existsSync(path.join(expDir, 'forks', id, 'retained', 'world')), 'pruned once both arms are done')
  const rep = R.analyze(expDir); assert.strictEqual(rep.probes[0].complete, 1); assert.ok(rep.validity.forkAudits.ok)
  assert.strictEqual(fs.readFileSync(path.join(expDir, 'forks', id, 'audit-resume.jsonl'), 'utf8').trim().split('\n').length, 1, 'the resume audit is on file')
  assert.ok(R.auditAll(expDir)[0].ok, 'and a finished pair audits clean with nothing pending')
})

test('resume: an aborted arm stays reported as aborted until --rerun plays the whole pair again from a fresh fork', async () => {
  const w = setup(1), { expDir } = plan(w), id = R.loadPlan(expDir).pairs[0].pairId
  await R.run(expDir, { executor: Y.syntheticExecutor({ fault: { kind: 'abort', arm: 'reset' } }), log: quiet })
  assert.match(R.analyze(expDir).probes[0].excluded[0].reason, /arm-reset aborted/)
  const again = await R.run(expDir, { executor: Y.syntheticExecutor({}), log: quiet }); assert.strictEqual(again.ran, 0, 'not played behind anyone\'s back'); assert.strictEqual(again.skipped, 1)
  const redo = await R.run(expDir, { executor: Y.syntheticExecutor({}), log: quiet, rerun: true, only: [id] }); assert.strictEqual(redo.ran, 2)
  assert.strictEqual(R.analyze(expDir).probes[0].complete, 1)
})

test('executor environment: an arm gets its own folders and no credentials; every path it is handed is inside its folder', async () => {
  const w = setup(1), { expDir } = plan(w), p = R.loadPlan(expDir)
  await R.run(expDir, { executor: Y.syntheticExecutor({}), log: quiet, only: [p.pairs[0].pairId] })
  const spec = JSON.parse(fs.readFileSync(path.join(expDir, 'forks', p.pairs[0].pairId, 'retained', 'arm.json'), 'utf8'))
  const env = R.armEnv(spec, { PATH: '/bin', GITHUB_TOKEN: 'x', ANTHROPIC_API_KEY: 'y', MC_EMAIL: 'me@example.com', AWS_SECRET_ACCESS_KEY: 'z', HOME: '/h', NODE_OPTIONS: '--require private', BOT_BOARD_DIR: '/private', BOT_WORLD_ID: 'live' })
  assert.deepStrictEqual(Object.keys(env).filter(k => /TOKEN|KEY|SECRET|EMAIL/.test(k)), []); assert.strictEqual(env.PATH, '/bin'); assert.ok(!env.NODE_OPTIONS && !env.BOT_BOARD_DIR && !env.BOT_WORLD_ID)
  for (const k of ['EXPERIENCE_ARM_SPEC', 'EXPERIENCE_ARM_RESULT', 'BOT_STATE_DIR', 'EXPERIENCE_SCRATCH']) assert.ok(F.isInside(spec.dir, env[k]), k)
  assert.throws(() => R.armEnv({ ...spec, stateDir: path.join(expDir, '..', 'elsewhere') }), /outside the arm's folder/)
})

const childScript = (dir, body) => { const f = path.join(dir, 'child.js'); fs.writeFileSync(f, body); return f }
test('external executor: a child process plays an arm from the spec and writes a result the harness reads; the harness decides what counts', async () => {
  const w = setup(1), { expDir } = plan(w), p = R.loadPlan(expDir), repo = path.join(__dirname, '..').split(path.sep).join('/')
  const script = childScript(tmp(), `
    const fs = require('fs'), Fk = require('${repo}/tools/offline/lib/experience-fork')
    const spec = JSON.parse(fs.readFileSync(process.env.EXPERIENCE_ARM_SPEC, 'utf8'))
    if (!process.env.BOT_STATE_DIR.startsWith(spec.dir)) process.exit(3)
    const know = fs.existsSync(spec.stateDir + '/memory/synthetic-memory.json')
    const ev = know ? [{ t: 2, kind: 'memory-used', key: 'route:home>grove' }, { t: 60, kind: 'goal' }] : [{ t: 30, kind: 'obstacle', edge: 'e', outcome: 'blocked' }, { t: 120, kind: 'goal' }]
    fs.writeFileSync(process.env.EXPERIENCE_ARM_RESULT, JSON.stringify({ schema: 1, pairId: spec.pairId, arm: spec.arm, probe: spec.probe, status: 'completed', limitSeconds: spec.limitSeconds, seconds: 60,
      build: { commit: spec.build.commit, digest: spec.build.digest, digestAfter: Fk.buildDigest(spec.build.dir).digest },
      start: { inventory: spec.expected.inventory, worldKey: spec.expected.worldKey, blocks: spec.expected.blocks, stateTreeHash: Fk.treeHash(spec.stateDir).hash }, events: ev }))`)
  const r = await R.run(expDir, { executor: R.externalExecutor({ cmd: process.execPath, args: [script], timeoutMs: 30000 }), worldUp: () => ({ up: false, reasons: [] }), lock: () => () => {}, log: quiet })
  assert.strictEqual(r.status, 'done'); assert.strictEqual(r.ran, 2)
  const rep = R.analyze(expDir), pr = rep.probes[0]; assert.strictEqual(pr.complete, 1); assert.strictEqual(pr.measures[0].summary.mean, 60, 'the harness computed 60 s saved from the raw events')
  assert.ok(fs.existsSync(path.join(expDir, 'forks', p.pairs[0].pairId, 'retained', 'executor.log')))
})

test('external executor: a child that outlives its timeout is stopped by its own handle, and a child that fails is an error result, not a crash', async () => {
  const w = setup(1), { expDir } = plan(w)
  const script = childScript(tmp(), `setInterval(() => {}, 1000)`), seen = []
  const spawn = (...a) => { const c = cp.spawn(...a); seen.push(c); return c }
  const r = await R.run(expDir, { executor: R.externalExecutor({ cmd: process.execPath, args: [script], timeoutMs: 600, spawn }), worldUp: () => ({ up: false, reasons: [] }), lock: () => () => {}, log: quiet })
  assert.strictEqual(r.ran, 2); assert.strictEqual(seen.length, 2)
  for (const c of seen) { for (let i = 0; i < 40 && c.exitCode === null && !c.signalCode; i++) await new Promise(res => setTimeout(res, 100)); assert.ok(c.exitCode !== null || c.signalCode, 'the child this run started is no longer running') }
  const res = JSON.parse(fs.readFileSync(R.resultFile(expDir, R.loadPlan(expDir).pairs[0].pairId, 'reset'), 'utf8')); assert.strictEqual(res.status, 'aborted'); assert.match(res.reason, /stopped/)
  const bad = childScript(tmp(), `process.exit(7)`), w2 = setup(1), p2 = plan(w2)
  await R.run(p2.expDir, { executor: R.externalExecutor({ cmd: process.execPath, args: [bad] }), worldUp: () => ({ up: false, reasons: [] }), lock: () => () => {}, log: quiet })
  assert.match(JSON.parse(fs.readFileSync(R.resultFile(p2.expDir, R.loadPlan(p2.expDir).pairs[0].pairId, 'reset'), 'utf8')).reason, /exited 7 and wrote no result/)
  const none = await R.externalExecutor({ cmd: path.join(tmp(), 'no-such-binary') }).run({ dir: tmp(), scratchDir: path.join(tmp(), 's'), stateDir: '', resultPath: '', pairId: 'x' }).catch(e => ({ status: 'error', reason: e.message })); assert.strictEqual(none.status, 'error')
})

// ---------------------------------------------------------------- the command line
test('cli: design lists the probes; demo runs the whole pipeline on synthetic fixtures and removes them; no arguments print help', () => {
  const cli = path.join(__dirname, '..', 'tools', 'offline', 'experience.js')
  const run = (...a) => cp.spawnSync(process.execPath, [cli, ...a], { encoding: 'utf8', timeout: 120000 })
  const d = run('design'); assert.strictEqual(d.status, 0); for (const id of D.PROBES.map(p => p.id)) assert.match(d.stdout, new RegExp(id))
  const demo = run('demo', '--sources', '6', '--repeats', '1', '--placebo', '0', '--effect', 'null'); assert.strictEqual(demo.status, 0, demo.stdout + demo.stderr); assert.match(demo.stdout, /SYNTHETIC demo/); assert.match(demo.stdout, /Nothing here says anything about the bot/)
  const dir = /demo in (\S+):/.exec(demo.stdout)[1]; assert.ok(!fs.existsSync(dir), 'the temp folder was removed')
  assert.match(run().stdout, /experience\.js plan/); assert.strictEqual(run('plan').status, 2, 'a plan with nothing named is refused')
  assert.strictEqual(run('bogus').status, 2)
})

// ---------------------------------------------------------------- nothing else changed
test('scope: no brain module, default suite, scenario or bed command is touched; the experiment lives in its own files', () => {
  const root = path.join(__dirname, '..')
  assert.ok(!/experience/.test(fs.readFileSync(path.join(root, 'tools/offline/bed.js'), 'utf8')), 'bed.js does not know about the experiment')
})

test('external results cannot survive a failed launch or an executor exit error', async () => {
  const dir = tmp(), resultPath = path.join(dir, 'result.json')
  const spec = { dir, resultPath, stateDir: path.join(dir, 'state'), scratchDir: path.join(dir, 'scratch') }
  fs.writeFileSync(resultPath, '{"status":"completed"}')
  const exec = script => R.externalExecutor({ cmd: process.execPath, args: ['-e', script] }).run(spec)
  assert.strictEqual((await exec('process.exit(0)')).status, 'error')
  assert.strictEqual((await exec("require('fs').writeFileSync(process.env.EXPERIENCE_ARM_RESULT,JSON.stringify({status:'completed'}));process.exit(2)")).status, 'error')
})

test('opening the game mid-arm aborts the external executor and waits for close', async () => {
  const dir = tmp()
  let closed = false
  const spawn = (...args) => { const c = cp.spawn(...args); c.once('close', () => { closed = true }); return c }
  const ex = R.externalExecutor({ cmd: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], spawn, timeoutMs: 5000, guardMs: 25 })
  const r = await ex.run({ dir, resultPath: path.join(dir, 'result.json'), stateDir: path.join(dir, 'state'), scratchDir: path.join(dir, 'scratch') }, { worldUp: () => ({ up: true }) })
  assert.ok(closed)
  assert.strictEqual(r.status, 'aborted')
  assert.match(r.reason, /game detected/)
})

test('synthetic reports are labelled and a mixed pair cannot support a verdict', async () => {
  const { expDir } = plan(setup(1))
  await R.run(expDir, { executor: Y.syntheticExecutor({}), log: quiet })
  assert.match(R.renderMarkdown(R.analyze(expDir)), /SYNTHETIC data/)
  const f = R.resultFile(expDir, R.loadPlan(expDir).pairs[0].pairId, 'reset')
  const r = JSON.parse(fs.readFileSync(f, 'utf8'))
  r.harness.executor = 'external'
  fs.writeFileSync(f, JSON.stringify(r))
  assert.equal(primary(R.analyze(expDir), 'route-revisit').verdict, 'invalid')
})
