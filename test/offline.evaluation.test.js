'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { evaluate, evaluationTable, scenarioResult } = require('../tools/offline/lib/score')

function fixture(n = 6, partition = 'acceptance') {
  const plan = Array.from({ length: n }, (_, seed) => ({
    scenario: 'iron', version: 'v1', seed, terrain: 'flat', profile: 'ozo', partition,
    limitSeconds: 900, repeatIndex: 0, dependencies: { java: '21', game: '1.21.6' }
  }))
  function suite(commit, ok) {
    return { commit, runs: plan.map(t => ({
      ...t, commit, id: commit[0] + t.seed, seconds: 900,
      invariants: { fairPlay: true, property: true, approvedJobs: true, permissions: true, freeTime: true },
      flags: { weight: 0 }, checks: [{ id: 'return', ok }], pass: ok
    })) }
  }
  const c = suite('c'.repeat(40), true), b = suite('b'.repeat(40), false)
  return { c, b, plan, report: () => evaluate(c, b, plan) }
}

test('exact sign test pairs by conditions regardless of ordering', () => {
  const { c, b, plan, report } = fixture()
  c.runs.reverse()
  c.runs[0].dependencies = { game: '1.21.6', java: '21' }
  const r = report()
  assert.equal(r.eligible, true)
  assert.equal(r.verdict, 'better')
  assert.ok(Math.abs(r.uncertainty.pTwoSided - 0.03125) < 1e-10)
  assert.equal(evaluate(b, c, plan).verdict, 'worse')
  assert.equal(fixture(5).report().verdict, 'review')
})

test('repeated runs of one seed provide one independent vote', () => {
  const { c, b, plan, report } = fixture()
  for (const rows of [plan, c.runs, b.runs]) rows.forEach((r, i) => Object.assign(r, { seed: 7, repeatIndex: i }))
  assert.equal(report().uncertainty.wins, 1)
  assert.equal(report().verdict, 'review')
})

test('development or identical revisions cannot qualify for promotion', () => {
  assert.equal(fixture(8, 'development').report().eligible, false)
  const { c, b, report } = fixture()
  c.commit = b.commit
  c.runs.forEach(r => { r.commit = b.commit })
  assert.equal(report().verdict, 'review')
})

test('missing, mismatched, malformed and incomplete runs fail closed', () => {
  for (const edit of [
    c => c.runs.pop(), c => c.runs.push(c.runs[0]), c => { c.commit = 'HEAD' },
    c => { c.runs[0].checks[0].id = 'different' },
    ...Object.entries({ aborted: true, error: 'timeout', skipped: true, unreachable: true, depsDiffer: true,
      seed: 99, limitSeconds: 50, checks: null, pass: false, seconds: 0, metrics: { interventions: -1 },
      flags: { byKind: { idle: 1 }, weight: 3 } }).map(([k, v]) => c => { c.runs[0][k] = v })
  ]) {
    const { c, report } = fixture(10)
    edit(c)
    assert.equal(report().verdict, 'incomplete', String(edit))
  }
  assert.equal(evaluate({}, {}, []).verdict, 'incomplete')
})

test('invariant breaches override gains, unknown rules withhold promotion', () => {
  const { c, report } = fixture()
  delete c.runs[0].invariants.property
  assert.equal(report().verdict, 'review')
  c.runs[0].invariants.freeTime = false
  assert.equal(report().verdict, 'blocked')
  assert.match(evaluationTable(report()), /breached freeTime/)
  c.runs[0].invariants.freeTime = true
  c.runs[0].checks.push({ id: 'permission', ok: false, critical: true })
  c.runs[0].pass = false
  assert.equal(report().verdict, 'blocked')
})

test('one regressed scenario stays visible despite a large net gain', () => {
  const { c, b, plan, report } = fixture(12)
  for (const a of [c.runs, b.runs, plan]) a[0].scenario = 'grove'
  for (const a of [c.runs, b.runs]) a[0].pass = a[0].checks[0].ok = !a[0].pass
  assert.ok(report().uncertainty.pTwoSided < 0.05)
  assert.deepEqual(report().regressions, ['grove'])
  assert.equal(report().verdict, 'review')
})

test('unobserved, one-sided, zero and worsening measurements are distinct', () => {
  const { c, b, report } = fixture()
  assert.equal(report().pairs[0].candidate.metrics.completionSeconds, null)
  assert.match(evaluationTable(report()), /unknown/)
  c.runs[0].metrics = { modelSpendUsd: 0, cooperation: false }
  assert.equal(report().verdict, 'review')
  b.runs[0].metrics = { modelSpendUsd: 1, cooperation: true }
  assert.deepEqual(report().pairs[0].regressions, ['cooperation'])
  assert.ok(report().pairs[0].improvements.includes('modelSpendUsd'))
})

test('only attributed free-time idle is discounted, leaving legacy weights intact', () => {
  const { c, report } = fixture()
  const flags = ['idle', 'idle', 'oscillating'].map((kind, i) => ({
    kind, sev: 'high', data: { step: i === 1 ? 'iron' : 'whimsy' }
  }))
  const result = scenarioResult({ scenario: 'iron', checks: c.runs[0].checks, flags, seconds: 900 })
  c.runs[0].flags = result.flags
  assert.equal(result.flags.weight, 9)
  assert.equal(report().pairs[0].candidate.weight, 6)
  assert.equal(report().verdict, 'review')
})
