// Benchmark blind spots and regression challenges (issue #469): tools/offline/blindspots.js and lib/blindspot-*.js. No Minecraft, no server, no network, no live data:
// the bot's real step picker and retry layer on the replay simulator's plain-object world with a fake clock, and temporary folders.
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const Scan = require('../tools/offline/lib/blindspot-scan')
const C = require('../tools/offline/lib/blindspot-challenge')
const D = require('../tools/offline/lib/blindspot-demo')
const Sim = require('../tools/offline/lib/replay-sim')
const R = require('./fixtures/retry-5386a8e/retry')
const { historical, base } = require('./retry-comparison')

const MIN = 60000, HOUR = 60 * MIN
const SEEDS = ['dev-01', 'dev-02', 'dev-03']
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p))
const COMMIT = 'c8c15bf482ece023237bb0f8ba5d9ad76f72aea8'
const shortRec = (o = {}) => ({ id: 't-short', version: 'v1', commit: COMMIT, partition: 'development', horizonMs: 2 * HOUR, restarts: 0, features: ['bag-churn'], covers: [{ step: 'wood', symptom: 'repeat-failure' }], pass: true, ...o })
const campRec = (o = {}) => ({ id: 'c-long', commit: COMMIT, partition: 'development', horizonMs: 12 * HOUR, restarts: 15, features: ['bag-churn'], failures: [{ symptom: D.CHECK.symptom, onsetMs: 145 * MIN, seen: { present: 3, of: 3 } }], ...o })

// ------------------------------------------------------------------ the mechanism, on the pure core of the retry policy (brain/autopilot/retry.js)
test('5386a8e mechanism: an escalated hold stays escalated inside the two-hour episode window, and is reset by a bag change after it', () => {
  const clock = { t: Date.UTC(2026, 11, 1) }
  const p = R.createPolicy({ now: () => clock.t })
  const fp = (x, inv) => ({ pos: [x, 64, 0], inv: inv || { torch: 10 }, tier: { pickaxe: 1 }, free: 20, dim: 'overworld', terrain: null })
  const noTarget = [{ skill: 'gather', ran: false, status: 'failure', code: 'no-target', why: 'no log in sight' }]
  const fail = (f) => p.record({ step: 'wood', out: 'fail', results: noTarget.map((r) => ({ ...r, at: clock.t })), fp0: f, fp1: f })
  // the unit test's sequence (test/autopilot.retry.test.js "wandering does not retry for ever"): fail, walk away (reopens), fail, ... until escalated
  let x = 0
  fail(fp(x))
  for (let i = 0; i < 4; i++) { clock.t += MIN; assert.equal(p.blocked('wood', fp(x + 20)), null, 'a new place reopens it'); x += 40; fail(fp(x)) }
  assert.ok(p.keys.wood.escalated, 'escalated after four reopens')
  clock.t += MIN
  assert.ok(p.blocked('wood', fp(x + 300)), 'inside the window a new place no longer reopens it: the short test passes')
  // a campaign carries on: the hold expires, the bot picks an apple, and the next failure is more than two hours after the first
  clock.t += 2 * HOUR
  assert.equal(p.blocked('wood', fp(x, { torch: 10, apple: 1 })), null, 'expired (or the apple, a new kind of item) reopens it, as documented')
  x += 40; fail(fp(x, { torch: 10, apple: 1 }))
  assert.equal(p.keys.wood.escalated, false, 'a fresh episode: the escalation is gone')
  assert.equal(p.keys.wood.reopens, 0, 'and so is the reopen count')
  clock.t += MIN
  assert.equal(p.blocked('wood', fp(x + 20, { torch: 10, apple: 1 })), null, 'wandering reopens it again')
})

// ------------------------------------------------------------------ the scan
test('scan: a campaign failure that every covering short test of the same commit passed is a blind spot, with its candidate reasons', () => {
  const r = Scan.scan([shortRec()], [campRec({ features: ['bag-churn', 'night'] })])
  assert.equal(r.blindSpots.length, 1)
  const b = r.blindSpots[0]
  assert.match(b.id, /^bs-[0-9a-f]{12}$/)
  assert.deepEqual(b.reasons.map((x) => x.code), ['horizon', 'restarts', 'world'])
  assert.deepEqual(b.reasons[2].missing, ['night'])
  assert.equal(Scan.scan([shortRec()], [campRec({ features: ['bag-churn', 'night'] })]).blindSpots[0].id, b.id, 'the id is stable')
})

test('scan: caught, uncovered, other commits, held-out partitions and invalid records are told apart', () => {
  assert.equal(Scan.scan([shortRec({ pass: false })], [campRec()]).caught.length, 1, 'a failing covering test caught it')
  const other = Scan.scan([shortRec({ commit: 'deadbeef' })], [campRec()])
  assert.equal(other.blindSpots.length, 0); assert.match(other.uncovered[0].why, /other commits/)
  assert.match(Scan.scan([shortRec({ covers: [{ step: 'stone' }] })], [campRec()]).uncovered[0].why, /no short test covers/)
  const held = Scan.scan([shortRec({ partition: 'acceptance' })], [campRec({ partition: 'acceptance' })])
  assert.equal(held.excluded.length, 2); assert.equal(held.blindSpots.length + held.uncovered.length, 0, 'held-out records are never mined')
  const bad = Scan.scan([{ id: 'x' }], [{ id: 'y', commit: 'zz' }])
  assert.equal(bad.invalid.length, 2)
  const seeds = Scan.scan([shortRec({ horizonMs: 12 * HOUR, restarts: 2 })], [campRec({ failures: [{ symptom: D.CHECK.symptom, onsetMs: 100 * MIN, seen: { present: 1, of: 3 } }] })])
  assert.deepEqual(seeds.blindSpots[0].reasons.map((x) => x.code), ['seeds'])
  const none = Scan.scan([shortRec({ horizonMs: 12 * HOUR, restarts: 2 })], [campRec()])
  assert.deepEqual(none.blindSpots[0].reasons.map((x) => x.code), ['unexplained'])
  assert.equal(Scan.scan([shortRec()], [campRec({ failures: [{ symptom: D.CHECK.symptom, onsetMs: null, seen: { present: 0, of: 3 } }] })]).blindSpots.length, 0, 'not seen in any seed is not a failure')
})

// ------------------------------------------------------------------ seeds, patches, generation
test('seeds: only development worlds; acceptance worlds and their seeds are refused as held out', () => {
  assert.deepEqual(C.resolveSeeds(SEEDS).map((s) => s.id), SEEDS)
  assert.throws(() => C.resolveSeeds(['dev-01', 'dev-02', 'acc-01']), (e) => e.code === 'held-out')
  assert.throws(() => C.resolveSeeds(['dev-01', 'dev-02', 'dev-99']), (e) => e.code === 'bad-seeds')
  assert.throws(() => C.resolveSeeds(['dev-01', 'dev-02']), (e) => e.code === 'bad-seeds', 'fewer than three')
  const W = require('../tools/offline/worlds')
  const acc = new Set(W.loadAcceptance().map((w) => w.seed))
  assert.ok(W.DEV.every((w) => !acc.has(w.seed)), 'no development seed is a held-out seed')
})

function spec(o = {}) {
  const spot = Scan.scan([shortRec()], [campRec()]).blindSpots[0]
  return { title: 't', by: 'gen', blindSpot: spot, scenario: D.scenario(), check: D.CHECK, horizons: { shortMs: 2 * HOUR, campaignMs: 6 * HOUR }, restartEveryMs: 45 * MIN, controls: D.CONTROLS, seeds: SEEDS, ...o }
}
test('generate: a versioned, content-addressed, quarantined challenge; bad specs and held-out seeds are refused', () => {
  const a = C.generate(spec(), { codeFp: 'x' }), b = C.generate(spec(), { codeFp: 'y' })
  assert.match(a.id, /^bc-[0-9a-f]{12}$/); assert.equal(a.id, b.id, 'same content, same id')
  assert.equal(a.status, 'quarantined'); assert.equal(a.schemaVersion, 1); assert.equal(a.generator.version, C.GENERATOR_VERSION)
  assert.equal(a.scoring.affectsVerdicts, false)
  assert.notEqual(C.generate(spec({ check: { ...D.CHECK, settleMs: 30 * MIN } })).id, a.id, 'a changed check is a new challenge')
  assert.throws(() => C.generate(spec({ seeds: ['dev-01', 'dev-02', 'acc-03'] })), (e) => e.code === 'held-out')
  assert.throws(() => C.generate(spec({ controls: { positive: D.CONTROLS.positive, negative: [] } })), (e) => e.code === 'bad-spec')
  assert.throws(() => C.generate(spec({ controls: { positive: [{ name: 'x', patch: { dropSteps: ['wood'] } }], negative: D.CONTROLS.negative } })), /may not drop the checked step/)
  assert.throws(() => C.generate(spec({ controls: { positive: [{ name: 'x', patch: { teleport: true } }], negative: D.CONTROLS.negative } })), /unknown patch key/)
  assert.throws(() => C.generate(spec({ check: { ...D.CHECK, settleMs: 3 * HOUR } })), /settleMs/)
  assert.throws(() => C.generate(spec({ by: '' })), /by:/)
})

test('judgeControls: vacuous, oversensitive and unstable controls each keep a challenge in quarantine', () => {
  const p = (n, present, of = 3) => ({ name: n, present, of })
  assert.deepEqual(C.judgeControls({ positive: [p('a', 3)], negative: [p('b', 0)] }), [])
  assert.deepEqual(C.judgeControls({ positive: [p('a', 0)], negative: [p('b', 0)] }).map((x) => x.code), ['vacuous'])
  assert.deepEqual(C.judgeControls({ positive: [p('a', 3)], negative: [p('b', 3)] }).map((x) => x.code), ['oversensitive'])
  assert.deepEqual(C.judgeControls({ positive: [p('a', 2)], negative: [p('b', 1)] }).map((x) => x.code), ['unstable', 'unstable'])
})

// ------------------------------------------------------------------ the demonstration, end to end on the real picker
test('5386a8e demo: the short test passes, the campaign of the same code fails on every seed, the horizon is the necessary reason, and the challenge calibrates', () => historical(async ({ C, D }) => {
  const root = tmp('bs-demo-')
  try {
    const store = C.openStore(root, { create: true })
    const r = await D.run({ commit: base, seeds: SEEDS, campaignMs: 6 * HOUR, store, now: () => Date.UTC(2026, 11, 12) })
    assert.equal(r.shortTest.pass, true, 'the short test passes')
    assert.ok(r.shortRuns.every((x) => x.reachedHorizon && x.maxRunsPerWindow <= 2))
    assert.deepEqual(r.campaign.failures[0].seen, { present: 3, of: 3 }, 'the campaign fails on every seed')
    assert.ok(r.campaign.failures[0].onsetMs > 2 * HOUR, 'after the short horizon')
    assert.ok(r.campaignRuns.every((x) => x.reachedHorizon && x.restarts > 0 && x.maxRunsPerWindow >= 4))
    assert.equal(r.scan.blindSpots.length, 1)
    const cal = r.calibration
    assert.equal(cal.blindSpot, 'confirmed')
    assert.deepEqual(cal.attribution.map((x) => [x.reason, x.necessary]), [['horizon', true], ['restarts', false]])
    assert.deepEqual(cal.controls.positive.map((x) => x.present), [3, 3]); assert.deepEqual(cal.controls.negative.map((x) => x.present), [0, 0])
    assert.equal(cal.verdict, 'calibrated'); assert.deepEqual(cal.problems, [])
    assert.equal(r.challenge.generatedStatus, 'quarantined'); assert.equal(r.challenge.status, 'calibrated')
    assert.ok(fs.existsSync(path.join(root, 'calibrated', r.challenge.id + '.json')))
    assert.ok(!fs.existsSync(path.join(root, 'quarantined', r.challenge.id + '.json')), 'save, then evict the old status copy')
    // independent review
    const ch = store.load(r.challenge.id)
    assert.throws(() => C.review(ch, { reviewer: 'blindspots-demo', verdict: 'accept' }), (e) => e.code === 'not-independent')
    assert.throws(() => C.review(ch, { reviewer: 'Blindspots-Calibrator', verdict: 'accept' }), (e) => e.code === 'not-independent')
    const ok = C.review(ch, { reviewer: 'reviewer-b', verdict: 'accept', notes: 'looked at the controls' })
    assert.equal(ok.status, 'reviewed'); assert.match(ok.statusWhy, /changes no verdict/)
    store.save(ok)
    assert.deepEqual(store.list().map((x) => x.status), ['reviewed'])
    const no = C.review(ch, { reviewer: 'reviewer-b', verdict: 'reject', notes: 'too narrow' })
    assert.equal(no.status, 'quarantined')
    // flaky history: an earlier calibration of the same code and seeds with other control outcomes quarantines it whatever the new run says
    const fake = JSON.parse(JSON.stringify(ch)); fake.calibrations[0].controls.negative[0].present = 1
    const again = await C.calibrate(fake, { by: 'cal2' })
    assert.equal(again.challenge.status, 'quarantined'); assert.ok(again.calibration.problems.some((x) => x.code === 'flaky-history'))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
}))

test('production: the same churn no longer produces a challenge', async () => {
  const r = await D.run({ seeds: SEEDS, campaignMs: 6 * HOUR })
  assert.equal(r.shortTest.pass, true)
  assert.ok(r.campaignRuns.every(x => x.reachedHorizon && x.restarts === 7 && !x.present && x.maxRunsPerWindow === 2))
  assert.deepEqual(r.scan.blindSpots, [])
  assert.equal(r.challenge, null)
  assert.equal(r.calibration, null)
})

test('calibration rejects a vacuous check and an oversensitive one (real runs, not just the pure verdict)', async () => {
  const vac = C.generate(spec({ check: { ...D.CHECK, symptom: { ...D.CHECK.symptom, minRuns: 60 } }, horizons: { shortMs: 2 * HOUR, campaignMs: 4 * HOUR }, restartEveryMs: 0 }))
  const v = await C.calibrate(vac, { by: 'cal' })
  assert.equal(v.challenge.status, 'quarantined'); assert.ok(v.calibration.problems.some((x) => x.code === 'vacuous'))
  assert.equal(v.calibration.blindSpot, 'absent')
  assert.ok(v.calibration.attribution.every((x) => x.necessary === null), 'no failure in the campaign: no reason can be called necessary')
  const over = C.generate(spec({ check: { ...D.CHECK, symptom: { ...D.CHECK.symptom, minRuns: 2 } }, horizons: { shortMs: 2 * HOUR, campaignMs: 4 * HOUR }, restartEveryMs: 0 }))
  const o = await C.calibrate(over, { by: 'cal' })
  assert.equal(o.challenge.status, 'quarantined'); assert.ok(o.calibration.problems.some((x) => x.code === 'oversensitive'))
  assert.throws(() => C.review(o.challenge, { reviewer: 'reviewer-b', verdict: 'accept' }), (e) => e.code === 'not-calibrated')
})

// ------------------------------------------------------------------ store safety
test('store: refuses a non-empty unmarked folder and a live path; versions a new challenge of the same lineage', () => {
  const root = tmp('bs-store-')
  try {
    fs.writeFileSync(path.join(root, 'notes.txt'), 'mine')
    assert.throws(() => C.openStore(root, { create: true }), (e) => e.code === 'not-ours')
    assert.ok(fs.existsSync(path.join(root, 'notes.txt')), 'nothing touched')
    assert.throws(() => C.openStore(path.join(root, 'x', '.minecraft', 'saves', 'w'), { create: true }), (e) => e.code === 'live-path')
    assert.throws(() => C.openStore(path.join(root, 'none')), (e) => e.code === 'no-store')
    const s = C.openStore(path.join(root, 'store'), { create: true })
    const a = C.generate(spec()), b = C.generate(spec({ check: { ...D.CHECK, settleMs: 30 * MIN } }))
    assert.equal(s.save(a).version, 1); assert.equal(s.save(b).version, 2, 'same blind spot, new content: version 2')
    assert.deepEqual(s.list().map((x) => [x.status, x.version]), [['quarantined', 1], ['quarantined', 2]])
    assert.ok(fs.existsSync(path.join(root, 'store', 'quarantined', a.id + '.json')))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// ------------------------------------------------------------------ the simulator's campaign segments (replay-sim restartEveryMs)
test('replay-sim: campaign segments restart the brain from its state folder; the retry checkpoint carries over, in-memory cooldowns do not', async () => {
  const scn = (retry) => ({ ...D.scenario(), steps: D.scenario().steps.filter((s) => !['forage', 'snack'].includes(s.id)), config: { retry, missions: false }, horizonMs: 3 * HOUR })
  const woodFails = (r) => r.ledger.filter((x) => x.step === 'wood' && x.failed).length
  const one = await Sim.play(scn('off'), { seed: 1, maxSteps: 20000 })
  const seg = await Sim.play(scn('off'), { seed: 1, maxSteps: 20000, restartEveryMs: 30 * MIN })
  assert.equal(seg.notes[0].restarts, 5); assert.equal(seg.notes[0].reachedHorizon, true); assert.equal(one.notes[0].restarts, undefined, 'no segments by default')
  assert.ok(woodFails(seg) > woodFails(one), `the plain picker forgets its growing cooldown at each restart (${woodFails(seg)} > ${woodFails(one)})`)
  const onOne = await Sim.play(scn('on'), { seed: 1, maxSteps: 20000 }), onSeg = await Sim.play(scn('on'), { seed: 1, maxSteps: 20000, restartEveryMs: 30 * MIN })
  assert.ok(woodFails(onSeg) <= woodFails(onOne) + 1, `the retry checkpoint survives restarts (${woodFails(onSeg)} vs ${woodFails(onOne)})`)
})

// ------------------------------------------------------------------ scoring is out of reach; the CLI's exit codes
test('nothing here reads or writes the scoring code', () => {
  for (const f of ['tools/offline/blindspots.js', 'tools/offline/lib/blindspot-scan.js', 'tools/offline/lib/blindspot-challenge.js', 'tools/offline/lib/blindspot-demo.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8')
    assert.doesNotMatch(src, /require\([^)]*(score|evaluation|evidence|pairing)['"]\)/, f)
  }
})

test('cli: scan exits 1 on a blind spot, 0 without, and lists held-out records as excluded', async () => {
  const dir = tmp('bs-cli-')
  const { main } = require('../tools/offline/blindspots')
  const argv = process.argv, log = console.log
  const run = async (...a) => { process.argv = ['node', 'blindspots.js', ...a]; const out = []; console.log = (...x) => out.push(x.join(' ')); try { return { code: await main(), out: out.join('\n') } } finally { process.argv = argv; console.log = log } }
  try {
    fs.writeFileSync(path.join(dir, 's.jsonl'), JSON.stringify(shortRec()) + '\n')
    fs.writeFileSync(path.join(dir, 'c.json'), JSON.stringify([campRec(), campRec({ id: 'c-acc', partition: 'acceptance' })]))
    const r = await run('scan', '--short', path.join(dir, 's.jsonl'), '--campaign', path.join(dir, 'c.json'))
    assert.equal(r.code, 1); assert.match(r.out, /blind spots: 1/); assert.match(r.out, /excluded: campaign c-acc/)
    fs.writeFileSync(path.join(dir, 's2.json'), JSON.stringify([shortRec({ pass: false })]))
    assert.equal((await run('scan', '--short', path.join(dir, 's2.json'), '--campaign', path.join(dir, 'c.json'))).code, 0)
    await assert.rejects(run('calibrate', 'bc-000000000000', '--root', path.join(dir, 'nostore')), (e) => e.code === 'no-store', 'no store is a refusal (exit 2 from the command line)')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('the code fingerprint does not depend on line endings', () => {
  const root = tmp('bs-fp-')
  try {
    for (const [i, f] of C.CODE_FILES.entries()) { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), `line ${i}\nnext\n`) }
    const lf = C.codeFingerprint(root)
    for (const f of C.CODE_FILES) fs.writeFileSync(path.join(root, f), fs.readFileSync(path.join(root, f), 'utf8').replace(/\n/g, '\r\n'))
    assert.equal(C.codeFingerprint(root), lf)
    fs.appendFileSync(path.join(root, C.CODE_FILES[0]), 'changed\n')
    assert.notEqual(C.codeFingerprint(root), lf, 'a real change still changes it')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('replay restores globals even when the player throws during boot', async () => {
  const random = Math.random, now = Date.now
  const before = [process.env.AUTOPILOT_RETRY, process.env.BOT_REGISTRY]
  await assert.rejects(Sim.play(D.scenario(), { playerRandom: () => { throw new Error('boot failed') } }), /boot failed/)
  assert.strictEqual(Math.random, random)
  assert.strictEqual(Date.now, now)
  assert.deepStrictEqual([process.env.AUTOPILOT_RETRY, process.env.BOT_REGISTRY], before)
})

test('replay rejects persistent checkpoint failures, including final disposal', async () => {
  const rename = fs.renameSync
  try {
    fs.renameSync = function (src, dest) {
      if (path.basename(dest) === 'autopilot-retry.json') throw Object.assign(new Error('locked'), { code: 'EPERM' })
      return rename(src, dest)
    }
    const scn = D.scenario()
    scn.steps = scn.steps.filter(s => s.id === 'storage')
    await assert.rejects(Sim.play(scn, { maxSteps: 1 }), /checkpoint save failed: EPERM/)
  } finally { fs.renameSync = rename }
})

test('a missing retry checkpoint after a restart invalidates replay', async () => {
  const read = fs.readFileSync
  try {
    fs.readFileSync = function (file, ...args) {
      if (path.basename(file) === 'autopilot-retry.json') throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      return read(file, ...args)
    }
    await assert.rejects(Sim.play(D.scenario(), { restartEveryMs: MIN }), /retry checkpoint lost at restart 1/)
  } finally { fs.readFileSync = read }
})
