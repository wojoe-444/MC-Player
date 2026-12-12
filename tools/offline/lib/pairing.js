// Pairing: the baseline's runs and the candidate's runs of the SAME initial conditions, side by side, and an honest list of what could not be paired. Pure.
// This does not score anything (the verdicts are lib/score.js's, and the evaluation work's); it says which comparisons are possible and why the rest are not.
//
// A run is { scenario, outcome, manifest: { conditionKey, runKey, world: { id }, repeatIndex, profile, dependencies } }. Two runs are a pair when they have the same
// scenario, world id and repeat index. The pair is COMPLETE when both sides finished and say something about the bot (pass or bot-failure) and their conditionKeys are
// equal (same seed, terrain, stage and time limit). Everything else is listed in `incomplete` with a reason, never dropped:
//   missing-baseline / missing-candidate   that side has no run for this world and repeat
//   baseline-<outcome> / candidate-<outcome>   that side ended fixture-invalid, infra-error or aborted
//   conditions-differ                       the two sides were not given identical initial conditions: the pair says nothing about the code
'use strict'
const { COUNTS } = require('./fixture')

const idOf = (r) => `${r.scenario}|${r.manifest && r.manifest.world ? r.manifest.world.id : '?'}|${r.manifest ? r.manifest.repeatIndex : '?'}`
const outcomeOf = (r) => r.outcome || (r.aborted ? 'aborted' : r.error ? (/^fixture-invalid/.test(r.error) ? 'fixture-invalid' : 'infra-error') : r.pass ? 'pass' : 'bot-failure')

function pair(baseline, candidate) {
  const b = new Map(baseline.map(r => [idOf(r), r])), c = new Map(candidate.map(r => [idOf(r), r]))
  const ids = [...new Set([...b.keys(), ...c.keys()])].sort()
  const complete = [], incomplete = []
  for (const id of ids) {
    const [scenario, world, rep] = id.split('|'), x = b.get(id), y = c.get(id), row = { scenario, world, repeatIndex: rep === '?' ? null : +rep }
    if (!x || !y) { incomplete.push({ ...row, reason: x ? 'missing-candidate' : 'missing-baseline' }); continue }
    const ox = outcomeOf(x), oy = outcomeOf(y)
    if (!COUNTS(ox) || !COUNTS(oy)) { incomplete.push({ ...row, reason: [!COUNTS(ox) && 'baseline-' + ox, !COUNTS(oy) && 'candidate-' + oy].filter(Boolean).join('+'), baseline: ox, candidate: oy }); continue }
    if (x.manifest.conditionKey !== y.manifest.conditionKey) { incomplete.push({ ...row, reason: 'conditions-differ', baseline: ox, candidate: oy }); continue }
    complete.push({ ...row, baseline: ox, candidate: oy, conditionKey: x.manifest.conditionKey, profileDiffers: JSON.stringify(x.manifest.profile) !== JSON.stringify(y.manifest.profile),
      depsDiffer: JSON.stringify(x.manifest.dependencies && x.manifest.dependencies.resolved) !== JSON.stringify(y.manifest.dependencies && y.manifest.dependencies.resolved) })
  }
  // the 2x2 of complete pairs (baseline result x candidate result): the discordant cells are the evidence of a change
  const cells = { passPass: 0, passFail: 0, failPass: 0, failFail: 0 }
  for (const p of complete) cells[(p.baseline === 'pass' ? 'pass' : 'fail') + (p.candidate === 'pass' ? 'Pass' : 'Fail')]++
  return { planned: ids.length, complete: complete.length, incomplete, cells, pairs: complete }
}

function summary(p) {
  const why = {}; for (const i of p.incomplete) why[i.reason] = (why[i.reason] || 0) + 1
  return `${p.complete}/${p.planned} pairs complete` + (p.incomplete.length ? `; ${p.incomplete.length} incomplete (${Object.entries(why).map(([k, v]) => `${k} x${v}`).join(', ')})` : '')
    + `; pass/pass ${p.cells.passPass}, pass->fail ${p.cells.passFail}, fail->pass ${p.cells.failPass}, fail/fail ${p.cells.failFail}`
}

module.exports = { pair, summary, idOf, outcomeOf }
