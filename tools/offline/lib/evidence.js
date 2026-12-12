'use strict'

// Boundary with the bed's artifacts. A plan is declared BEFORE either run.
// Never infer missing conditions from the other arm or the expected plan.
const named = x => typeof x === 'string' && x.trim().length > 0
const count = x => Number.isSafeInteger(x) && x >= 0
const amount = x => Number.isFinite(x) && x >= 0
const rules = ['fairPlay', 'property', 'approvedJobs', 'permissions', 'freeTime']

function trialKey(t) {
  if (!t || ![t.scenario, t.version, t.terrain, t.profile].every(named) ||
      !['development', 'acceptance'].includes(t.partition) ||
      !(named(t.seed) || Number.isSafeInteger(t.seed)) || !count(t.repeatIndex) ||
      !Number.isFinite(t.limitSeconds) || t.limitSeconds <= 0) return null
  const deps = t.dependencies
  if (!deps || typeof deps !== 'object' || Array.isArray(deps) || !Object.keys(deps).length ||
      !Object.entries(deps).every(([k, v]) => named(k) && named(v))) return null
  return JSON.stringify([t.scenario, t.version, t.partition, String(t.seed), t.terrain, t.profile,
    t.limitSeconds, t.repeatIndex, Object.keys(deps).sort().map(k => [k, deps[k]])])
}

const metrics = {
  missionComplete: x => typeof x === 'boolean',
  completionSeconds: amount,
  recoverySeconds: amount,
  interventions: count,
  stewardship: x => typeof x === 'boolean',
  cooperation: x => typeof x === 'boolean',
  learning: x => typeof x === 'boolean',
  modelSpendUsd: amount
}

function observations(run, checks) {
  const m = { ...run.metrics }
  // Existing pit and cleanup probes measure these directly. A run duration
  // is not a completion time and a scenario pass is not a mission sensor.
  const pit = checks.find(c => c.id === 'out within 3 minutes')
  if (run.scenario === 'pit-escape' && pit) m.recoverySeconds ??= pit.value
  const cleanup = checks.filter(c => ['trees left half felled', 'floating logs', 'new pillars left standing'].includes(c.id))
  if (cleanup.length) m.stewardship ??= cleanup.every(c => c.ok)
  return Object.fromEntries(Object.entries(metrics).map(([k, valid]) => [k, valid(m[k]) ? m[k] : null]))
}

function inspect(run) {
  const checks = Array.isArray(run.checks) ? run.checks.filter(Boolean) : []
  const issues = [], breaches = [], unknownRules = []
  for (const name of new Set([...rules, ...Object.keys(run.invariants || {})])) {
    if (run.invariants?.[name] === false) breaches.push(name)
    else if (run.invariants?.[name] !== true) unknownRules.push(name)
  }
  for (const c of checks) if (c.critical === true && c.ok === false) breaches.push(c.id || 'unnamed critical check')
  for (const k of ['aborted', 'error', 'skipped', 'unreachable', 'depsDiffer']) {
    if (run[k]) issues.push(k + ' ' + run[k])
  }
  if (run.status != null && run.status !== 'completed') issues.push('status ' + run.status)
  if (!checks.length || checks.length !== run.checks.length || checks.some(c => !named(c.id) || typeof c.ok !== 'boolean') ||
      new Set(checks.map(c => c.id)).size !== checks.length || run.pass !== checks.every(c => c.ok)) issues.push('invalid checks or outcome')
  if (!amount(run.seconds) || !run.seconds) issues.push('invalid elapsed time')
  const flags = run.flags
  const free = flags?.freeIdleWeight ?? (flags?.byKind?.idle ? null : 0)
  if (!count(flags?.weight) || !count(free) || free > flags.weight) issues.push('unknown flag weight or idle attribution')
  const values = observations(run, checks)
  for (const key of Object.keys(metrics)) {
    if (run.metrics?.[key] != null && values[key] === null) issues.push('invalid ' + key)
  }
  return { id: run.id, pass: run.pass, seconds: run.seconds, weight: count(free) && count(flags?.weight) ? flags.weight - free : null,
    checks, metrics: values, unknownRules, breaches, issues }
}

module.exports = { trialKey, inspect, metrics }
