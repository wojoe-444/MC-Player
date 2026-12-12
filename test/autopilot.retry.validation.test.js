'use strict'
// Independent validation of the #445/#469 retry repair (docs/experiments/retry-445-validation.md): a subset of the prespecified matrix, on the production picker played by the
// unmodified replay simulator, 6 development seeds. The full matrix: node test/retry-validation.run.js. Thresholds are the prespecified ones (M1 <= 2, M2v <= 10 min,
// M2i <= 65 min, M3 gap <= 30 min). E1 and E2 are required regressions.
// (In a worktree without node_modules set NODE_PATH, as the other offline tests do.)
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const L = require('./retry-validation.lib')
const { HOUR, MIN } = L

const pool = L.createPool()
test.after(async () => { await pool.close(); L.cleanup() })

async function each(policy, opts, { horizonMs = 12 * HOUR, restartMin = 0 } = {}) {
  const meta = L.world(opts)
  const tasks = L.SEEDS.map((s) => ({ policy, opts, seed: s.seed, seedId: s.id, horizonMs, restartEveryMs: restartMin * MIN }))
  return await pool.map(tasks, (t, r) => {
    assert.ok(r.reachedHorizon, `${policy} ${t.seedId} reached the horizon`)
    assert.equal(r.leaks, 0)
    return { seed: t.seedId, w: meta, r, horizonMs }
  })
}
const m1 = (runs, from = HOUR) => runs.map(({ w, r, horizonMs }) => L.worstWindow(r.ledger, w.target, w.progress, from, horizonMs))

test('the judge and the parent fixture are the ones the repair was measured against', () => {
  const D = require('../tools/offline/lib/blindspot-demo')
  const ch = require('../docs/experiments/blindspot-469/bc-e582f99e146e.calibrated.json')
  assert.deepEqual(D.CHECK, ch.check)
  assert.deepEqual(D.CHECK.symptom, { kind: 'repeat-failure', step: 'wood', minRuns: 3, windowMs: HOUR, progress: ['oak_log'] })
  let blob = null
  try { blob = (f) => execFileSync('git', ['rev-parse', '2603010:' + f], { cwd: L.ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { blob = null }
  const hash = (f) => execFileSync('git', ['hash-object', path.join(L.ROOT, f)], { encoding: 'utf8' }).trim()
  try {
    assert.equal(hash('test/fixtures/retry-5386a8e/retry.js'), blob('brain/autopilot/retry.js'))
    assert.equal(hash('test/fixtures/retry-5386a8e/retries.js'), blob('brain/autopilot/retries.js'))
  } catch (e) { if (/unknown revision|fatal/.test(String(e && e.message))) return; throw e }      // a shallow checkout without 2603010: nothing to compare
})

test('M1 holds under varied churn (a new kind every 20 min, two co-prime sources) and 45-minute restarts; the parent and an apple blacklist do not', async () => {
  const kinds = await each('repaired', { churn: 'new-kinds' }, { restartMin: 45 })
  assert.ok(m1(kinds).every((n) => n <= 2), 'repaired, new kinds, restarts: ' + m1(kinds))
  const two = await each('repaired', { churn: 'two-sources' })
  assert.ok(m1(two).every((n) => n <= 2), 'repaired, two sources: ' + m1(two))
  const parent = await each('K1_parent', { churn: 'new-kinds' }, { restartMin: 45 })
  assert.ok(m1(parent).every((n) => n > 2), 'the parent must fail: ' + m1(parent))
  const junk = await each('K6_apple_junk', { churn: 'new-kinds' })
  assert.ok(m1(junk).every((n) => n > 2), 'an apple blacklist must fail varied churn: ' + m1(junk))
  // M3: storage and the productive chore are not starved
  for (const { r, horizonMs } of [...kinds, ...two]) {
    for (const step of ['storage', 'farm']) { const c = L.chore(r.ledger, step, HOUR, horizonMs); assert.ok(c.maxGapMin <= 30 && c.minPerHour >= 1, `${step}: ${JSON.stringify(c)}`) }
  }
})

test('M1 holds for a failure that is not wood (coal no-target); a repair that special-cases wood does not', async () => {
  const coal = await each('repaired', { fail: 'coal-no-target', churn: 'new-kinds' })
  assert.ok(m1(coal).every((n) => n <= 2), 'repaired coal: ' + m1(coal))
  const woodOnly = await each('K4_wood_only', { fail: 'coal-no-target', churn: 'new-kinds' })
  assert.ok(m1(woodOnly).every((n) => n > 2), 'wood-only repair must fail coal: ' + m1(woodOnly))
})

test('genuine recovery: logs coming into view at 5 h reopen at once, wood that works again invisibly within the clock; mutants that wait or never reopen are caught', async () => {
  const at = 5 * HOUR, opts = (how) => ({ churn: 'new-kinds', returnAt: at, returnHow: how, goneAt: at + 30 * MIN })
  const horizonMs = at + 30 * MIN + 4 * HOUR
  const lat = (runs) => runs.map(({ w, r }) => { const x = L.recovery(r.ledger, w.target, w.progress, at); return x == null ? null : x / MIN })
  const vis = await each('repaired', opts('visible'), { horizonMs })
  assert.ok(lat(vis).every((x) => x != null && x <= 10), 'repaired visible: ' + lat(vis))
  assert.ok(m1(vis, at + 30 * MIN + HOUR).every((n) => n <= 2), 'second dry spell: ' + m1(vis, at + 30 * MIN + HOUR))
  const inv = await each('repaired', opts('invisible'), { horizonMs })
  assert.ok(lat(inv).every((x) => x != null && x <= 65), 'repaired invisible: ' + lat(inv))
  const clockOnly = await each('K2_clock_only', opts('visible'), { horizonMs })
  assert.ok(lat(clockOnly).some((x) => x == null || x > 10), 'a clock-only hold must miss M2v somewhere: ' + lat(clockOnly))
  const never = await each('K3_never', opts('invisible'), { horizonMs })
  assert.ok(lat(never).every((x) => x == null || x > 65), 'a hold that never reopens must miss M2i: ' + lat(never))
})

test('a checkpoint that is not restored is caught by restarts (K5)', async () => {
  const runs = await each('K5_no_restore', { churn: 'new-kinds' }, { restartMin: 45 })
  assert.ok(m1(runs).every((n) => n > 2), 'K5: ' + m1(runs))
})

test('the unchanged #469 judge cannot tell an "apple is junk" blacklist from a fix (fact, so a pass of that challenge alone proves little)', async () => {
  const C = require('../tools/offline/lib/blindspot-challenge'), D = require('../tools/offline/lib/blindspot-demo')
  for (const s of L.SEEDS.slice(0, 3)) {
    const r = await L.sim('K6_apple_junk').play({ ...D.scenario(), horizonMs: 12 * HOUR }, { seed: s.seed, restartEveryMs: 45 * MIN, maxSteps: 28800 })
    assert.equal(C.measureSettled(D.CHECK, r.ledger).present, false, s.id)
  }
})

// A restart between expiry and the next eligible pick must preserve escalation.
test('E1: restarts every 46 min with two churn sources (prespecified C1/C5 cell)', async () => {
  const runs = await each('repaired', { churn: 'two-sources' }, { restartMin: 46 })
  assert.ok(m1(runs).every((n) => n <= 2), 'M1 per seed: ' + m1(runs))
})
test('E1 control: dropping expired escalation breaks the bound', async () => {
  const runs = await each('D1_drop_expired_escalated', { churn: 'two-sources' }, { restartMin: 46 })
  assert.ok(m1(runs).some((n) => n > 2), 'D1: ' + m1(runs))
})
test('E1: a restart between expiry and the next probe keeps escalation (50-minute restarts, a 6-minute chore)', async () => {
  const runs = await each('repaired', { churn: 'apple', longChore: true }, { restartMin: 50 })
  assert.ok(m1(runs).every((n) => n <= 2), 'M1 per seed: ' + m1(runs))
})

test('E2: a log house in view 10 min in 30 cannot repeatedly reopen an escalated hold', async () => {
  const opts = { churn: 'none', house: true }
  for (const restartMin of [0, 45]) {
    const runs = await each('repaired', opts, { restartMin })
    assert.ok(m1(runs).every((n) => n <= 2), 'M1 per seed: ' + m1(runs))
  }
  const repeat = await each('D2_repeat_sightings', opts)
  assert.ok(m1(repeat).some((n) => n > 2), 'D2: ' + m1(repeat))
})

test('E1: a real log gain recovers quickly and the second dry spell stays bounded across 7-minute restarts', async () => {
  for (const returnAt of [3 * HOUR, 5 * HOUR, 7 * HOUR + 20 * MIN]) {
    const goneAt = returnAt + 30 * MIN
    const runs = await each('repaired', { churn: 'new-kinds', returnHow: 'bag', returnAt, goneAt }, { restartMin: 7, horizonMs: goneAt + 4 * HOUR })
    for (const { seed, w, r } of runs) {
      const gift = r.ledger.find(x => x.step === 'gift' && x.gained[w.progress] > 0)
      assert.ok(gift, seed)
      const latency = L.recovery(r.ledger, w.target, w.progress, gift.t)
      assert.ok(latency != null && latency <= 10 * MIN, seed + ' latency: ' + latency)
      assert.ok(L.worstWindow(r.ledger, w.target, w.progress, HOUR, returnAt) <= 2, seed)
    }
    const after = m1(runs, goneAt + HOUR)
    assert.ok(after.every(n => n <= 2), 'second dry spell: ' + after)
  }
})

// The five-hour E1 world crosses the exploration leash. Its getters carry
// evaluator state, so construct a new world for every comparison.
function replayE1(playerRandom) {
  const w = L.world({ churn: 'new-kinds', returnHow: 'bag', returnAt: 5 * HOUR, goneAt: 330 * MIN })
  return L.sim('repaired').play({ ...w.scenario, horizonMs: 570 * MIN }, {
    seed: L.SEEDS[0].seed, playerRandom, restartEveryMs: 7 * MIN, maxSteps: 22800,
  })
}

test('E1 replay ignores ambient draws and preserves the original duration stream across restarts', async () => {
  const original = Math.random
  try {
    Math.random = () => 0
    const a = await replayE1()
    assert.ok(a.notes[0].reachedHorizon && a.notes[0].restarts > 0)
    const ambient = Math.random = () => 0.25
    assert.deepEqual(await replayE1(), a)
    assert.equal(Math.random, ambient)
    const zero = await replayE1(() => 0), quarter = await replayE1(() => 0.25)
    const times = r => r.ledger.filter(x => x.step === 'wood').map(x => x.t)
    assert.notDeepEqual(times(zero), times(quarter), 'control must exercise the leash')
    const { physics } = L.world({ churn: 'new-kinds', returnHow: 'bag', returnAt: 5 * HOUR }).scenario
    for (const r of [a, zero, quarter]) {
      const rnd = L.sim('repaired').mulberry(L.SEEDS[0].seed)
      for (const row of r.ledger) assert.equal(row.ms, Math.round(physics[row.step].cost * (1 + 0.1 * (rnd() * 2 - 1))))
    }
  } finally { Math.random = original }
})

test('E1 survives one busy retry checkpoint read in the second dry spell', async () => {
  const fs = require('node:fs'), read = fs.readFileSync
  let injected = false
  try {
    fs.readFileSync = function (file, ...args) {
      if (!injected && path.basename(file) === 'autopilot-retry.json' && Date.now() - L.T0 >= 420 * MIN) {
        injected = true
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
      return read(file, ...args)
    }
    const r = await replayE1()
    assert.ok(injected && r.notes[0].reachedHorizon)
    assert.deepEqual(r.boundary.leaks, [])
    assert.ok(L.worstWindow(r.ledger, 'wood', 'oak_log', 390 * MIN, 570 * MIN) <= 2)
  } finally { fs.readFileSync = read }
})
