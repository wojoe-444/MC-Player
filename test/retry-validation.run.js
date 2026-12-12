'use strict'
// Runs the prespecified matrix of docs/experiments/retry-445-validation.md and prints one JSON document (rows per case, policy, restart cadence, seed).
// Usage: node test/retry-validation.run.js [--only C1,C3,...] [--jobs N] > out.json        (no server, no network, no live state)
const L = require('./retry-validation.lib')
const { HOUR, MIN } = L

const CASES = []
const add = (c) => CASES.push(c)
// C1 varied churn (wood no-target, nothing ever comes back)
for (const churn of ['apple', 'new-kinds', 'two-sources']) for (const rs of [0, 45, 7, 46]) {
  add({ case: 'C1', name: `wood/${churn}`, opts: { churn }, horizonMs: 12 * HOUR, restartMin: rs, policies: rs === 0 || rs === 45 ? ['repaired', 'K1_parent', 'K6_apple_junk', 'K7_window_24h', 'K5_no_restore'] : ['repaired'] })
}
add({ case: 'C1d', name: 'wood/new-kinds/30h', opts: { churn: 'new-kinds' }, horizonMs: 30 * HOUR, restartMin: 0, policies: ['repaired', 'K7_window_24h'] })
// C2 non-wood failures
for (const fail of ['coal-no-target', 'iron-missing-tool', 'iron-unreachable']) for (const rs of [0, 45]) {
  add({ case: 'C2', name: `${fail}/new-kinds`, opts: { fail, churn: 'new-kinds' }, horizonMs: 12 * HOUR, restartMin: rs, policies: ['repaired', 'K1_parent', 'K4_wood_only'] })
}
// C3 genuine recovery, then a second dry spell
const R = [[3 * HOUR, '3h'], [5 * HOUR, '5h'], [7 * HOUR + 20 * MIN, '7h20']]
for (const [fail, how] of [['wood-no-target', 'bag'], ['wood-no-target', 'visible'], ['wood-no-target', 'invisible'], ['coal-no-target', 'invisible'], ['iron-missing-tool', 'bag']]) {
  for (const [at, label] of R) for (const rs of (fail === 'wood-no-target' && how !== 'invisible' ? [0, 45, 7, 46] : [0, 45])) {
    add({ case: 'C3', name: `${fail}/${how}@${label}`, opts: { fail, churn: 'new-kinds', returnAt: at, returnHow: how, goneAt: at + 30 * MIN }, horizonMs: at + 30 * MIN + 4 * HOUR, restartMin: rs,
      policies: rs === 0 ? ['repaired', 'K1_parent', 'K2_clock_only', 'K3_never'] : ['repaired'] })
  }
}
// C4 starvation baseline: the original world with retry off
add({ case: 'C4', name: 'wood/apple/retry-off', opts: { churn: 'apple', retry: 'off' }, horizonMs: 12 * HOUR, restartMin: 0, policies: ['repaired'] })
add({ case: 'C4', name: 'wood/apple/retry-off', opts: { churn: 'apple', retry: 'off' }, horizonMs: 12 * HOUR, restartMin: 45, policies: ['repaired'] })
// E1 (found while reading the code): a restart after an escalated hold has expired but before the probe drops the record. A slow chore widens that gap.
for (const rs of [0, 45, 46, 47, 50]) add({ case: 'E1', name: 'wood/apple/long-chore', opts: { churn: 'apple', longChore: true }, horizonMs: 12 * HOUR, restartMin: rs, policies: ['repaired', 'K1_parent', 'D1_drop_expired_escalated'] })
// E2 (found while reading the code): logs in view that cannot be cut (a log-built house) 10 minutes in every 30, no bag churn at all
for (const rs of [0, 45]) add({ case: 'E2', name: 'wood/house/no-churn', opts: { churn: 'none', house: true }, horizonMs: 12 * HOUR, restartMin: rs, policies: ['repaired', 'K1_parent', 'D2_repeat_sightings'] })
for (const rs of [0]) add({ case: 'E2', name: 'wood/no-house/no-churn', opts: { churn: 'none' }, horizonMs: 12 * HOUR, restartMin: rs, policies: ['repaired', 'K1_parent'] })

function summarizeCase(c, policy, w, s, r) {
  const o = w.opts, H = c.horizonMs
  const row = { case: c.case, name: c.name, policy, restartMin: c.restartMin, seed: s.id, reached: r.reachedHorizon, restarts: r.restarts, leaks: r.leaks,
    runs: r.ledger.filter((x) => x.step === w.target).length }
  if (o.returnAt == null) row.m1 = L.worstWindow(r.ledger, w.target, w.progress, HOUR, H)
  else {
    row.m1Before = L.worstWindow(r.ledger, w.target, w.progress, HOUR, o.returnAt)
    let from = o.returnAt
    if (o.returnHow === 'bag') { const g = r.ledger.find((x) => x.step === 'gift' && Object.keys(x.gained).length); from = g ? g.t : null; row.giftMin = g ? Math.round((g.t - o.returnAt) / MIN * 10) / 10 : null }
    const lat = from == null ? null : L.recovery(r.ledger, w.target, w.progress, from)
    row.m2Min = lat == null ? null : Math.round(lat / MIN * 10) / 10
    row.m1After = L.worstWindow(r.ledger, w.target, w.progress, o.goneAt + HOUR, H)
  }
  const st = L.chore(r.ledger, 'storage', HOUR, H), fm = L.chore(r.ledger, 'farm', HOUR, H)
  row.storage = st.runs; row.storageGapMin = st.maxGapMin; row.storageMinPerHour = st.minPerHour
  row.farm = fm.runs; row.farmGapMin = fm.maxGapMin; row.farmMinPerHour = fm.minPerHour
  return row
}

async function runCase(c, policy, s) {
  const w = L.world(c.opts)
  const r = await L.play(policy, w, { seed: s.seed, horizonMs: c.horizonMs, restartEveryMs: c.restartMin * MIN })
  return summarizeCase(c, policy, w, s, r)
}

async function main(only, { jobs } = {}) {
  const tasks = []
  for (const c of CASES) {
    if (only && !only.includes(c.case)) continue
    const meta = L.world(c.opts)
    for (const p of c.policies) for (const s of L.SEEDS) {
      tasks.push({ c, meta, policy: p, s, opts: c.opts, seed: s.seed, horizonMs: c.horizonMs, restartEveryMs: c.restartMin * MIN })
    }
  }
  const pool = L.createPool({ jobs })
  try {
    return await pool.map(tasks, (t, r) => summarizeCase(t.c, t.policy, t.meta, t.s, r))
  } finally {
    await pool.close()
    L.cleanup()
  }
}

if (require.main === module) {
  const i = process.argv.indexOf('--only')
  const only = i > 0 ? process.argv[i + 1].split(',') : null
  const j = process.argv.indexOf('--jobs')
  const jobs = j > 0 ? Number(process.argv[j + 1]) : undefined
  main(only, { jobs }).then((rows) => console.log(JSON.stringify({ seeds: L.SEEDS, rows }, null, 1))).catch((e) => { console.error(e); L.cleanup(); process.exitCode = 1 })
}
module.exports = { CASES, runCase, main }
