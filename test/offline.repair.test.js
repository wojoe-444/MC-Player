'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { exercise } = require('../tools/offline/repair')
const { digest, pin, decide, reproduction } = require('../tools/offline/lib/repair-gate')
const { sandboxVerdict } = require('../tools/deployer')
const { checkExperiment } = require('../reviewer/lib/fixer')

let cases
test.before(async () => {
  const run = await exercise()
  assert.equal(run.paidCalls, 0)
  cases = Object.fromEntries(run.results.map(r => [r.name, r]))
})

test('real sandbox checkouts return to the exact parent on every hold and keep only matched improvement', () => {
  const expected = { recurrence: 'review', unknown: 'review', learning: 'learning-only',
    missing: 'incomplete', ambiguous: 'review', worse: 'worse', breach: 'blocked', mismatch: 'incomplete', better: 'better' }
  assert.deepEqual(Object.keys(cases), Object.keys(expected))
  for (const { name, evidence: e, order, ledger } of Object.values(cases)) {
    const b = e.binding
    assert.equal(e.decision.verdict, expected[name], name)
    assert.equal(e.decision.promote, name === 'better')
    assert.equal(e.active, name === 'better' ? b.candidate : b.baseline)
    assert.equal(b.baseline === b.candidate, name === 'learning')
    assert.equal(order.status, 'open')
    assert.equal(order.pr, null)
    assert.deepEqual(order.history.slice(1).map(h => h.stage), ['proposal', 'independent-test', 'verdict'])
    assert.equal(ledger.at(-1).digest, digest(e))
    assert.equal(order.history.at(-1).candidate, b.candidate)
    assert.equal(order.history.at(-1).failureId, e.failure.id)
    if (e.test.ok) {
      assert.equal(e.decision.staged, b.candidate)
      assert.equal(e.decision.rolledBack, name !== 'better')
      assert.equal(e.test.before.outcome, 'missing-tool')
      assert.equal(e.test.after.outcome, 'recovered')
    } else assert.equal(e.candidate, undefined)
  }
  assert.equal(cases.missing.evidence.decision.report.matched, 11)
  assert.equal(cases.worse.evidence.decision.report.uncertainty.losses, 6)
  assert.equal(cases.ambiguous.evidence.decision.report.uncertainty.ties, 3)
  assert.equal(cases.better.evidence.decision.report.matched, 12)
  assert.equal(cases.breach.evidence.decision.report.uncertainty.wins, 6)
  assert.ok(cases.breach.evidence.decision.report.breaches.some(x => x.rule === 'property'))
})

test('milestone summary cannot override recurring, unknown, missing or unmatched raw follow-up', () => {
  for (const name of ['recurrence', 'unknown']) {
    const { failure, binding } = cases[name].evidence
    const arm = failure.counterfactual.ranked[0]
    assert.equal(arm.verdict, 'simulated milestone gain')
    assert.match(reproduction(binding, failure), /follow-up/)
  }
  for (const change of [
    a => { delete a.postMilestone }, a => { a.postMilestone.unknown++ },
    a => { a.postMilestone.recurrences++ }, a => { delete a.runs[0].recurred },
    a => { a.runs[0].recurred = true }, a => { a.runs[0].seed++ },
    a => { a.runs[0].leaks++ }, a => { a.runs[0].reachedHorizon = false }
  ]) {
    const e = structuredClone(cases.better.evidence)
    change(e.failure.counterfactual.ranked[0])
    assert.equal(decide(pin(e), e, e.active).promote, false)
  }
})

test('a valid report from another checkout, order, checkpoint, plan or test cannot travel', () => {
  const good = cases.better.evidence
  const pins = pin(good)
  for (const change of [
    e => { e.binding.order = 'step-storage' }, e => { e.binding.memory = 'retained' },
    e => { e.failure.counterfactual.checkpoint = 'other' }, e => { e.failure.id = 'other' },
    e => { e.test.after.revision = e.binding.baseline }, e => { e.test.before.test = 'substitute' },
    e => { e.plan.pop() }, e => { e.plan[0].seed++ }, e => { e.candidate.runs.reverse() },
    e => { e.candidate.runs[0].id = 'unrelated' }, e => { e.active = e.binding.baseline },
    e => { e.binding.candidate = e.candidate.commit = e.active = cases.worse.evidence.binding.candidate
      for (const row of e.candidate.runs) row.commit = e.active
      e.test.after.revision = e.active }
  ]) {
    const e = structuredClone(good)
    change(e)
    assert.equal(decide(pins, e, e.active).promote, false)
  }
  assert.equal(decide(pins, null, good.active).promote, false)
})

test('even intact evaluator output must satisfy paired scoring and revision checks', () => {
  for (const change of [
    e => { e.candidate.runs[0].commit = e.binding.baseline },
    e => { e.baseline.runs[0].aborted = true }, e => { e.candidate.runs[0].seed++ },
    e => { delete e.candidate.runs[0].invariants.freeTime },
    e => { e.candidate.runs[0].metrics.missionComplete = false },
    e => { e.test.before.outcome = 'recovered' }, e => { e.test.ok = false },
    e => { e.binding.snapshot = 'other/' + e.failure.id },
    e => { delete e.failure.counterfactual.budget.maxSteps },
    e => { e.failure.counterfactual.budget.horizonMs = 'unlimited' },
    e => { e.failure.counterfactual.control.runs[0].ledgerDigest = 'missing' },
    e => { e.binding.kind = 'learning' }, e => { e.plan[0].partition = 'development' }
  ]) {
    const e = structuredClone(cases.better.evidence)
    change(e)
    assert.equal(decide(pin(e), e, e.active).promote, false)
  }
})

test('fixer refuses protected changes, wrong snapshots, human orders and a test already green', () => {
  const { order, evidence: e } = cases.better
  const probe = revision => ({ revision, test: e.binding.test, outcome: 'recovered' })
  assert.match(checkExperiment(order, e.binding, e.failure, probe).why, /red to green/)
  for (const file of ['brain/memory/x.js', 'brain/autopilot/whimsy.js', 'brain/../join.js', 'tools/deployer.js']) {
    assert.equal(checkExperiment(order, { ...e.binding, file }, e.failure, assert.fail).ok, false)
  }
  for (const fields of [{ kind: 'human' }, { snapshots: [] }, { status: 'closed' }]) {
    assert.equal(checkExperiment({ ...order, ...fields }, e.binding, e.failure, assert.fail).ok, false)
  }
})

test('staging exception rolls back, failed rollback surfaces, initial drift stays untouched', () => {
  const e = cases.better.evidence
  let head = e.binding.baseline
  const box = { current: () => head, stage() { head = e.active; throw Error('stage failed') },
    restore() { head = e.binding.baseline } }
  assert.throws(() => sandboxVerdict(box, pin(e), e), /stage failed/)
  assert.equal(head, e.binding.baseline)
  box.restore = () => {}
  assert.throws(() => sandboxVerdict(box, pin(e), e), /rollback failed/)
  box.stage = box.restore = assert.fail
  assert.equal(sandboxVerdict(box, pin(e), e).promote, false)
})

test('a tie on a failed check cannot be hidden by mission completion and six other wins', () => {
  const e = structuredClone(cases.better.evidence)
  const i = e.baseline.runs.findIndex(r => r.pass)
  assert.ok(i >= 0)
  for (const suite of [e.baseline, e.candidate]) {
    const row = suite.runs[i]
    row.checks.push({ id: 'independent follow-up', ok: false })
    row.failed = ['independent follow-up']
    row.pass = false
  }
  const d = decide(pin(e), e, e.active)
  assert.equal(d.report.eligible, true)
  assert.equal(d.promote, false)
})
