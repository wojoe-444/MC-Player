'use strict'
const { rebuild, digest } = require('./replay-scenario')
const { stateDiff } = require('./replay-oracle')
const { policy, isolated } = require('./counterfactual-run')

const arms = ['continue', 'defer', 'reroute', 'substitute']
const range = xs => xs.length ? [Math.min(...xs), Math.max(...xs)] : null

function summarize(arm, runs, control, plan) {
  const completed = runs.filter(r => r.complete)
  const wins = runs.filter((r, i) => r.complete && !control[i].complete).length
  const losses = runs.filter((r, i) => !r.complete && control[i].complete).length
  const risk = runs.filter((r, i) => r.reserveBreach || r.failures > control[i].failures).length
  const recurrences = completed.filter(r => r.recurred === true).length
  const observed = completed.filter(r => typeof r.recurred === 'boolean').length
  const reasons = []
  if (arm !== 'continue') {
    if (wins !== runs.length) reasons.push('no consistent paired completion gain')
    if (risk) reasons.push('reserve breach or increased failed attempts')
    if (runs.some(r => r.picked === false)) reasons.push('skill not observed before outcome')
    if (runs.some(r => !r.reachedHorizon)) reasons.push('incomplete replay')
  }
  return {
    arm, verdict: arm === 'continue' ? 'control' : reasons.length ? 'inconclusive' : 'simulated milestone gain',
    explanation: reasons.length ? reasons.join(', ') : arm === 'continue' ? 'original policy' : 'reached the milestone on every seed without extra failures or food breach before pickup. ' +
      (observed ? 'Original symptom returned after pickup in ' + recurrences + ' of ' + observed + ' observed runs.' : 'No follow-up observations.'),
    postMilestone: { observed, recurrences, unknown: completed.length - observed },
    wins, losses, completed: completed.length, completionMs: range(completed.map(r => r.timeMs)),
    symptomRepeats: runs.filter(r => r.symptomSeen).length,
    uncertainty: completed.length > 0 && completed.length < runs.length ? 'mixed outcomes' : 'consistent across sampled clocks only',
    failedAttempts: range(runs.map(r => r.failures)), riskPairs: risk,
    plan, runs
  }
}

async function compare(capture, observations = {}, { seeds = [11, 12, 13, 14, 15], maxSteps = 4000 } = {}) {
  if (!Array.isArray(seeds) || seeds.length < 3 || seeds.length > 20 || new Set(seeds).size !== seeds.length ||
      !seeds.every(s => Number.isInteger(s) && s >= 0 && s <= 0xffffffff) ||
      !Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 4000) throw new Error('invalid paired budget')
  const { player, oracle, header, id } = structuredClone(capture)
  const observed = structuredClone(observations)
  seeds = seeds.slice()
  const sym = oracle.symptom
  const failure = { id, commit: player.commit, symptom: sym, captured: oracle.capturedSymptom, gaps: header?.gaps }
  const report = failure.counterfactual = { v: 1, simulated: true, mission: 'obtain two raw iron', ranked: [], skipped: [] }
  const reject = reason => { report.rejected = reason; return failure }
  const rb = rebuild(player, oracle)
  if (!rb.ok) return reject(rb.code)
  const base = rb.scenario
  if (!oracle.canary || JSON.stringify([player, observed]).includes(oracle.canary)) return reject('boundary broken')
  if (!oracle.capturedSymptom?.present || stateDiff(player.state, base.world).length ||
      header?.truncated?.some(t => /^(state|memories|mobs)/.test(t.field))) return reject('unverified checkpoint')
  if ((sym.step || sym.goal) !== 'iron' || !sym.progress?.includes('raw_iron') || player.state.bag.raw_iron ||
      !player.stepList || base.steps.some(s => !oracle.physics?.[s.id] || ['retrieve', 'revisit'].includes(s.id)) ||
      base.steps.find(s => ['stash', 'iron'].includes(s.id))?.id !== (sym.kind === 'cycle' ? 'stash' : 'iron') ||
      player.stepList.some(s => !s.due)) return reject('requires supplied iron fixture and explicit picker conditions')
  for (const skill of ['retrieve', 'revisit']) {
    if (oracle.physics[skill]) base.physics[skill] = oracle.physics[skill]
  }
  report.budget = { seeds, maxSteps, horizonMs: base.horizonMs, jitter: base.jitter }
  report.checkpoint = digest({ base, player, observed, budget: report.budget })
  report.knownLoss = header?.truncated || []
  report.config = base.config
  report.provenance = rb.provenance
  report.ranking = 'Consistent safe milestone gains first, then more paired wins, fewer risk pairs and lower worst completion time. Check full-window recurrence separately.'
  let control
  for (const arm of arms) {
    const { steps, ...plan } = policy(arm, player, observed, base.horizonMs)
    if (!steps || (plan.skill && !base.physics[plan.skill])) {
      report.skipped.push({ arm, ...plan, skip: plan.skip || 'unknown skill effects' })
      continue
    }
    const scenario = arm === 'continue' ? base : { ...base, steps }
    const runs = []
    for (const seed of seeds) {
      runs.push(await isolated({ counterfactual: true, scenario, symptom: sym, seed, canary: oracle.canary, maxSteps, skill: plan.skill }))
    }
    if (runs.some(r => r.leaks)) {
      report.ranked = []
      return reject('boundary broken')
    }
    if (arm === 'continue') {
      report.control = summarize(arm, runs, runs, plan)
      if (runs.some(r => !r.reachedHorizon || !r.symptomSeen || r.complete)) return reject('original failure not reliably reproduced within budget')
      control = runs
    } else report.ranked.push(summarize(arm, runs, control, plan))
  }
  report.ranked.sort((a, b) => Number(a.verdict === 'inconclusive') - Number(b.verdict === 'inconclusive') ||
    b.wins - a.wins || a.riskPairs - b.riskPairs || (a.completionMs?.[1] ?? Infinity) - (b.completionMs?.[1] ?? Infinity))
  return failure
}

module.exports = { compare, summarize }
