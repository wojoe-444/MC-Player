'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { fixture } = require('../tools/offline/counterfactual')
const { compare, summarize } = require('../tools/offline/lib/counterfactual')
const { isolated, score, policy } = require('../tools/offline/lib/counterfactual-run')
const { rebuild } = require('../tools/offline/lib/replay-scenario')
const seeds = [11, 12, 13]

test('the original cycle starves iron, three interventions change the actual picker and share clocks', async () => {
  const { capture, observations } = fixture('cycle')
  const before = structuredClone(capture)
  const pending = compare(capture, observations, { seeds: seeds.slice() })
  // The comparison must snapshot inputs synchronously before yielding to a worker.
  capture.oracle.physics.retrieve.effect = {}
  observations.mine.hazard = 'lava'
  const failure = await pending
  assert.deepEqual(failure.captured, before.oracle.capturedSymptom)
  const r = failure.counterfactual
  assert.equal(r.simulated, true)
  assert.equal(r.control.symptomRepeats, 3)
  assert.equal(r.control.completed, 0)
  assert.ok(r.control.runs.every(x => x.first === 'stash' && x.timeMs === null))
  assert.deepEqual(r.ranked.map(x => x.arm), ['substitute', 'defer', 'reroute'])
  for (const [i, a] of r.ranked.entries()) {
    assert.equal(a.wins, 3)
    assert.equal(a.verdict, 'simulated milestone gain')
    assert.deepEqual(a.postMilestone, { observed: 3, recurrences: 3, unknown: 0 })
    assert.deepEqual(a.runs.map(x => x.seed), seeds)
    assert.ok(a.runs.every(x => x.first === ['retrieve', 'iron', 'revisit'][i] && x.reachedHorizon && !x.leaks))
    assert.ok(a.completionMs[0] < a.completionMs[1])
    assert.equal(a.symptomRepeats, 3, 'the cycle can return after the milestone')
  }
  assert.equal(r.ranked[0].plan.forecast.id, 'retrieve:cache')
  assert.equal(r.ranked[2].plan.forecast.id, 'revisit:vein')
  assert.ok(!JSON.stringify(failure).includes(before.oracle.canary))
  assert.ok(!JSON.stringify(failure).includes('ORACLE-ONLY'))
})

test('stopping retries alone earns nothing, absent tool screens the mine, personal stock succeeds', async () => {
  const { capture, observations } = fixture('repeat-failure')
  const before = structuredClone(capture)
  const { counterfactual: r } = await compare(capture, observations, { seeds })
  assert.deepEqual(capture, before)
  assert.ok(r.control.runs.every(x => x.first === 'iron' && x.failures >= 20))
  assert.ok(r.skipped[0].eliminated.some(x => x.reasons.includes('missing-tool')))
  const [stock, wait] = r.ranked
  assert.equal(stock.completed, 3)
  assert.equal(stock.postMilestone.recurrences, 3)
  assert.match(stock.explanation, /returned after pickup/)
  assert.equal(wait.symptomRepeats, 0)
  assert.equal(wait.completed, 0)
  assert.equal(wait.verdict, 'inconclusive')
  assert.deepEqual(wait.failedAttempts, [0, 0])
})

test('a held retry in one worker cannot teach a sibling or a repeat', async () => {
  const { capture: { player, oracle } } = fixture('repeat-failure')
  const { scenario } = rebuild(player, oracle)
  scenario.config.retry = 'on'
  const input = { counterfactual: true, scenario, symptom: oracle.symptom, seed: 11, canary: oracle.canary }
  const original = await isolated(input)
  assert.deepEqual(original.retry.held, ['iron'])
  const sibling = structuredClone(input)
  sibling.scenario.world.bag.stone_pickaxe = 1
  const clean = await isolated(sibling)
  assert.equal(clean.first, 'iron')
  assert.equal(clean.complete, true)
  assert.deepEqual(clean.retry.held, [])
  assert.deepEqual(await isolated(input), original)
})

test('healthy control, contaminated observation, step cap and duplicate jitter seeds cannot qualify', async () => {
  const { capture, observations } = fixture('repeat-failure')
  await assert.rejects(compare(capture, observations, { seeds: [1, 2, 1] }), /budget/)
  const dirty = await compare(capture, { ...observations, hint: capture.oracle.canary })
  assert.equal(dirty.counterfactual.rejected, 'boundary broken')
  const cut = await compare(capture, observations, { seeds, maxSteps: 1 })
  assert.ok(cut.counterfactual.rejected)
  assert.deepEqual(cut.counterfactual.ranked, [])
  delete capture.oracle.physics.iron.fail
  const fixed = await compare(capture, observations, { seeds })
  assert.ok(fixed.counterfactual.rejected)
  assert.equal(fixed.counterfactual.control.completed, 3)
  assert.deepEqual(fixed.counterfactual.ranked, [])
})

test('a lying skill and an unknown skill cannot win even with good forecasts', async () => {
  const { capture, observations } = fixture('cycle')
  capture.oracle.physics.retrieve.effect = {}
  delete capture.oracle.physics.revisit
  const { counterfactual: r } = await compare(capture, observations, { seeds })
  assert.equal(r.skipped[0].skip, 'unknown skill effects')
  const stock = r.ranked.find(x => x.arm === 'substitute')
  assert.ok(stock.runs.every(x => x.picked && !x.complete))
  assert.equal(stock.verdict, 'inconclusive')
})

test('property, hazard, depletion and deadline screen options before dispatch', () => {
  const { capture, observations } = fixture('cycle')
  for (const change of [{ access: { mode: 'ask' } }, { hazard: 'lava' }, { status: 'depleted' }]) {
    const stock = { ...observations.stock, ...change }
    assert.ok(policy('substitute', capture.player, { stock }, 5400000).skip)
  }
  assert.ok(policy('reroute', capture.player, observations, 60000).skip)
})

test('late rewards are censored, mixed wins, excess failures and reserve breaches remain inconclusive', () => {
  const { capture: { player, oracle } } = fixture('cycle')
  const { scenario } = rebuild(player, oracle)
  const row = { step: 'retrieve', t: 0, ms: scenario.horizonMs, bag: { raw_iron: 2 }, food: 17 }
  const replay = { ledger: [row], boundary: { leaks: [] }, notes: [{ reachedHorizon: true }], selfReport: {} }
  const run = () => score(scenario, oracle.symptom, replay, 1, 'retrieve')
  const win = run()
  assert.equal(win.complete, true)
  assert.equal(win.recurred, null, 'a last-instant pickup has no follow-up evidence')
  row.ms++
  const late = run()
  assert.equal(late.complete, false)
  assert.equal(late.timeMs, null)
  for (const other of [late, { ...win, failures: 1 }, { ...win, reserveBreach: true }, { ...win, picked: false }]) {
    const a = summarize('substitute', [win, win, other], [late, late, late], {})
    assert.equal(a.verdict, 'inconclusive')
  }
})
