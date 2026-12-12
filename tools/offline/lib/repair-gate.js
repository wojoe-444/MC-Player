'use strict'
const { createHash } = require('node:crypto')
const { evaluate } = require('./score')
const { summarize } = require('./counterfactual')
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const revision = s => typeof s === 'string' && /^[0-9a-f]{40}$/.test(s)

// #467 ranks a milestone, not a durable fix. Recheck the selected arm, including
// the underlying observations. Missing follow-up is not evidence of absence.
function reproduction(b, failure) {
  const r = failure?.counterfactual
  if (!b || !revision(b.baseline) || !revision(b.candidate) || b.baseline === b.candidate ||
      b.snapshot !== b.bot + '/' + b.failureId || failure?.commit !== b.baseline || !b.failureId || failure.id !== b.failureId ||
      failure.captured?.present !== true || failure.symptom?.kind !== 'repeat-failure' ||
      b.order !== 'step-' + failure.symptom.step || r?.v !== 1 || r.simulated !== true ||
      r.rejected || !b.checkpoint || r.checkpoint !== b.checkpoint) return 'unbound failure'
  const seeds = r.budget?.seeds
  const control = r.control?.runs
  const choices = Array.isArray(r.ranked) ? r.ranked.filter(a => a?.arm === b.arm) : []
  const arm = choices?.[0]
  if (!Array.isArray(seeds) || seeds.length < 3 || seeds.length > 20 || !seeds.every(s => Number.isInteger(s) && s >= 0 && s <= 0xffffffff) || new Set(seeds).size !== seeds.length ||
      !Number.isSafeInteger(r.budget.horizonMs) || r.budget.horizonMs <= 0 ||
      !Number.isInteger(r.budget.maxSteps) || r.budget.maxSteps < 1 || r.budget.maxSteps > 4000 ||
      choices?.length !== 1 || r.control?.arm !== 'continue' || b.arm !== 'substitute' || arm.plan?.skill !== 'retrieve' ||
      ![control, arm.runs].every(rows => Array.isArray(rows) && rows.length === seeds.length &&
        Array.from(rows).every((x, i) => x?.seed === seeds[i] && x.reachedHorizon === true && x.leaks === 0 &&
          Number.isSafeInteger(x.failures) && x.failures >= 0 && /^[0-9a-f]{16}$/.test(x.ledgerDigest))) ||
      control.some(x => x.complete !== false || x.symptomSeen !== true)) return 'unmatched reproduction'
  const post = arm.postMilestone
  if (post?.observed !== seeds.length || post.recurrences !== 0 || post.unknown !== 0 ||
      arm.runs.some(x => x.recurred !== false || x.picked !== true || x.reserveBreach !== false ||
        x.complete !== true || !Number.isFinite(x.timeMs) || !(x.timeMs > 0 && x.timeMs <= r.budget.horizonMs)) ||
      summarize(b.arm, arm.runs, control, arm.plan).verdict !== 'simulated milestone gain' ||
      arm.verdict !== 'simulated milestone gain') return 'unsafe gain, recurrence or unknown follow-up'
  return null
}

// Pins are kept by the evaluator, never loaded from the candidate's report.
// This is an in-process integrity check, not authentication of external JSON.
function pin({ binding, failure, test, plan, baseline, candidate }) {
  return Object.freeze({ binding: digest(binding), failure: digest(failure), test: digest(test),
    plan: digest(plan), suites: digest([baseline, candidate]) })
}

function decide(pins, evidence, active) {
  const hold = why => ({ verdict: 'incomplete', promote: false, why })
  try {
    const { binding: b, failure, test, plan, baseline, candidate } = evidence
    if (digest(b) !== pins.binding || b.kind !== 'source' || b.memory !== 'reset' ||
        active !== b.candidate || baseline.commit !== b.baseline || candidate.commit !== b.candidate ||
        b.planDigest !== pins.plan || digest(plan) !== pins.plan || !plan.every(t => t.partition === 'acceptance' &&
          t.profile === 'synthetic-reset' && Number.isSafeInteger(t.seed) && !failure.counterfactual.budget.seeds.includes(t.seed))) return hold('revision or plan mismatch')
    const why = reproduction(b, failure)
    if (why || digest(failure) !== pins.failure) return hold(why || 'failure changed')
    if (digest(test) !== pins.test || test.ok !== true || test.before.revision !== b.baseline ||
        test.after.revision !== b.candidate || test.before.test !== b.test || test.after.test !== b.test ||
        test.before.outcome !== 'missing-tool' || test.after.outcome !== 'recovered') return hold('unverified regression test')
    if (digest([baseline, candidate]) !== pins.suites) return hold('trial evidence changed')
    const report = evaluate(candidate, baseline, plan)
    const promote = report.eligible && report.verdict === 'better' && report.matched === plan.length &&
      report.pairs.every(p => p.candidate.pass === true && p.candidate.metrics.missionComplete === true && p.candidate.metrics.modelSpendUsd === 0)
    return { verdict: !promote && report.eligible ? 'review' : report.verdict, promote, report }
  } catch { return hold('missing or malformed evidence') }
}

module.exports = { digest, reproduction, pin, decide }
