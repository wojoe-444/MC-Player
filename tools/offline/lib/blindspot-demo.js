// Benchmark blind spots, part 3 of 3 (issue #469): the DEMONSTRATION. One documented promise of the retry policy (#445, docs/RETRY.md "Bounded retries"):
//   "after 4 reopens, or 6 failing episodes, the hold is escalated: 45 minutes, and only a bag change (or the clock) reopens it. Wandering cannot retry a step for ever."
// Its unit test ("wandering does not retry for ever", test/autopilot.retry.test.js) and a two-hour replay both pass. A twelve-hour campaign of the same code in the same world
// does not: once the first failing episode is two hours old (retry.js LIMITS.episodeWindowMs), a failure after a bag change starts a FRESH episode with its reopen count at
// zero, the escalation is gone and the step is retried and walked for again, about five times an hour instead of at most two.
//
// The world is a fixture (step ids of the real list, due-conditions and physics written for the test): no log anywhere in reach, so `wood` fails with no-target every time
// (a desert, an ocean, a cleared plain), and routine bag churn: an apple is picked and eaten every twenty minutes. The picker, the retry layer and its checkpoint are the
// production files, unmodified (brain/autopilot/goals.js, retries.js, retry.js, commit.js), played by tools/offline/lib/replay-sim.js with a fake clock.
'use strict'
const Scan = require('./blindspot-scan')
const C = require('./blindspot-challenge')
const { T0 } = require('./replay-scenario')

const MIN = 60000, HOUR = 60 * MIN

function scenario() {
  return {
    v: 1,
    world: { t0: T0, tier: 1, food: 20, slots: 20, night: false, tod: 6000, pos: [0, 64, 0], bag: { torch: 10 }, flags: {}, hidden: {}, nearby: null, cells: {} },
    steps: [
      { id: 'eat', due: [{ foodLte: 4 }], cool: 0 },
      { id: 'wood', due: [{ bagLt: ['oak_log', 8] }], cool: 20000 },
      { id: 'storage', due: [{ everyMs: 5 * MIN }], cool: 60000 },
      { id: 'forage', due: [{ bagMissing: 'apple' }, { everyMs: 20 * MIN }], cool: 60000 },
      { id: 'snack', due: [{ bagGte: ['apple', 1] }, { everyMs: 20 * MIN }], cool: 60000 },
    ],
    physics: {
      eat: { cost: 4000, effect: { foodSet: 12 } },
      wood: { cost: 25000, skill: 'gather', fail: { always: true, code: 'no-target', why: 'no log in sight' }, effect: { bagAdd: { oak_log: 4 } } },
      storage: { cost: 40000, effect: {} },
      forage: { cost: 30000, effect: { bagAdd: { apple: 1 } } },
      snack: { cost: 5000, effect: { bagSub: { apple: 1 } } },
    },
    jitter: 0.1,
    config: { retry: 'on', missions: false },
  }
}

// the promise as a check on the evaluator's ledger: after the first hour, at most two unproductive wood runs in any hour (an escalated hold lasts 45 minutes)
const CHECK = { symptom: { kind: 'repeat-failure', step: 'wood', minRuns: 3, windowMs: HOUR, progress: ['oak_log'] }, settleMs: HOUR }
const FEATURES = ['bag-churn', 'no-logs']
const DEFAULTS = { shortMs: 2 * HOUR, campaignMs: 12 * HOUR, restartEveryMs: 45 * MIN, seeds: ['dev-01', 'dev-02', 'dev-03', 'dev-04', 'dev-05', 'dev-06'] }
const CONTROLS = {
  positive: [
    { name: 'retry-off', patch: { retry: 'off' }, why: 'the picker before #445: the documented stall (docs/RETRY.md), known bad' },
    { name: 'retry-shadow', patch: { retry: 'shadow' }, why: 'the retry layer records but never holds: known bad for this check' },
  ],
  negative: [
    { name: 'no-bag-churn', patch: { dropSteps: ['forage', 'snack'] }, why: 'the same failure without the apple: escalation is kept, the documented bound holds' },
    { name: 'wood-works', patch: { succeed: ['wood'] }, why: 'logs in reach: nothing to retry' },
  ],
}

// runs the candidate at one horizon on the seeds -> the runs
async function runSeeds(scn, seeds, horizonMs, restartEveryMs) {
  const out = []
  for (const s of seeds) out.push(await C.runOne(scn, CHECK, { seed: s.seed, horizonMs, restartEveryMs }))
  return out
}

// opts: { commit, shortMs, campaignMs, restartEveryMs, seeds, by, store (an openStore result or null), calibrator, now }
async function run(opts = {}) {
  const o = { ...DEFAULTS, ...opts }
  const commit = o.commit || '0000000'
  const seeds = C.resolveSeeds(o.seeds)
  const scn = scenario()
  // 1. the short test: the promise checked on a two-hour replay, one segment
  const shortRuns = await runSeeds(scn, seeds, o.shortMs, 0)
  const shortTest = { id: 'retry-escalation-2h', version: 'v1', commit, partition: 'development', horizonMs: o.shortMs, restarts: 0, features: FEATURES, covers: [{ step: 'wood', symptom: 'repeat-failure' }],
    pass: shortRuns.every((r) => !r.present), source: 'replay of docs/RETRY.md "Bounded retries"; same claim as test/autopilot.retry.test.js "wandering does not retry for ever"' }
  // 2. the campaign: the same world and code for twelve hours, in segments with a restart every 45 minutes (as #452 campaigns are run)
  const campaignRuns = await runSeeds(scn, seeds, o.campaignMs, o.restartEveryMs)
  const best = campaignRuns.filter((r) => r.present).map((r) => r.observed.runs)
  const campaign = { id: 'retry-wood-campaign-12h', commit, partition: 'development', horizonMs: o.campaignMs, restarts: Math.max(0, ...campaignRuns.map((r) => r.restarts)), features: FEATURES,
    failures: [Scan.failureFromRuns(CHECK.symptom, campaignRuns, best.length ? { maxRunsPerWindow: Math.max(...best) } : undefined)] }
  // 3. scan: the blind spot and its candidate reasons
  const scanned = Scan.scan([shortTest], [campaign])
  const spot = scanned.blindSpots[0] || null
  const report = { commit, seeds: seeds.map((s) => s.id), check: CHECK, shortTest, shortRuns: shortRuns.map(slim), campaign, campaignRuns: campaignRuns.map(slim), scan: scanned, challenge: null, calibration: null }
  if (!spot) return report
  // 4. generate a quarantined challenge and calibrate it
  let ch = C.generate({ title: 'wood retried for ever once the first failing episode is two hours old', by: o.by || 'blindspots-demo', blindSpot: spot, scenario: scn, check: CHECK,
    horizons: { shortMs: o.shortMs, campaignMs: o.campaignMs }, restartEveryMs: o.restartEveryMs, controls: CONTROLS, seeds: o.seeds }, { now: o.now })
  if (o.store) { const had = o.store.load(ch.id); if (had) ch = had; o.store.save(ch) }
  const generatedStatus = ch.status
  const cal = await C.calibrate(ch, { by: o.calibrator || 'blindspots-calibrator', now: o.now })
  ch = cal.challenge
  if (o.store) o.store.save(ch)
  report.challenge = { id: ch.id, version: ch.version, lineage: ch.lineage, generatedStatus, status: ch.status, statusWhy: ch.statusWhy }
  report.calibration = cal.calibration
  report.challengeDoc = ch
  return report
}
const slim = (r) => ({ seed: r.seed, present: r.present, onsetMs: r.onsetMs, maxRunsPerWindow: r.observed && r.observed.runs, reachedHorizon: r.reachedHorizon, restarts: r.restarts })

module.exports = { run, scenario, CHECK, CONTROLS, DEFAULTS, FEATURES }
