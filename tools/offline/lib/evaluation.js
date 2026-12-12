'use strict'

const { trialKey, inspect, metrics } = require('./evidence')

// A seed gets one vote, even across scenarios and repeats. Exact two-sided
// sign test on discordant seeds, conditional on independent exchangeable seeds.
function uncertainty(pairs) {
  const votes = new Map()
  for (const { trial, baseline, candidate } of pairs) {
    const seed = String(trial.seed)
    votes.set(seed, (votes.get(seed) || 0) + Number(candidate.pass) - Number(baseline.pass))
  }
  const values = [...votes.values()]
  const wins = values.filter(x => x > 0).length, losses = values.filter(x => x < 0).length
  const n = wins + losses
  let logTerm = -n * Math.LN2, tail = 0
  for (let k = 0; k <= Math.min(wins, losses); k++) {
    tail += Math.exp(logTerm)
    logTerm += Math.log((n - k) / (k + 1))
  }
  return { wins, losses, ties: values.length - n, pTwoSided: n ? Math.min(1, 2 * tail) : null }
}

function comparePair(b, c) {
  const regressions = [], improvements = [], unknown = []
  const delta = (label, change) => {
    if (change < 0) regressions.push(label)
    if (change > 0) improvements.push(label)
  }
  delta('pass', Number(c.pass) - Number(b.pass))
  const before = new Map(b.checks.map(x => [x.id, x.ok]))
  for (const check of c.checks) delta(check.id, Number(check.ok) - Number(before.get(check.id)))
  delta('flags/hour', b.weight * c.seconds - c.weight * b.seconds)
  for (const key of Object.keys(metrics)) {
    const x = b.metrics[key], y = c.metrics[key]
    if (x === null || y === null) {
      if (x !== y) unknown.push(key)
    } else delta(key, typeof x === 'boolean' ? Number(y) - Number(x) : x - y)
  }
  return { regressions, improvements, unknown }
}

function evaluate(candidate, baseline, plan) {
  const missing = [], breaches = [], holds = [], pairs = []
  const expected = new Map()
  if (!Array.isArray(plan) || !plan.length) missing.push('no declared trials')
  for (const trial of Array.isArray(plan) ? plan : []) {
    const key = trialKey(trial)
    if (!key || expected.has(key)) missing.push('invalid or duplicate planned trial ' + key)
    else expected.set(key, trial)
  }
  if (new Set([...expected.values()].map(x => x.partition)).size > 1) missing.push('mixed partitions')

  if ([...expected.values()].some(t => t.partition === 'development')) holds.push('development trials cannot authorize promotion')
  if (candidate?.commit && candidate.commit === baseline?.commit) holds.push('same revision on both sides')

  function index(side, suite) {
    const runs = new Map()
    if (!/^[a-f0-9]{40}$/i.test(suite?.commit || '')) missing.push(side + ' unpinned commit')
    if (suite?.aborted || suite?.error || suite?.complete === false) missing.push(side + ' incomplete suite')
    for (const run of Array.isArray(suite?.runs) ? suite.runs : []) {
      const key = trialKey(run)
      const label = side + ' ' + (key || run?.scenario || 'unknown trial')
      if (!run) { missing.push(label); continue }
      const row = inspect(run)
      for (const rule of row.breaches) breaches.push({ side, key, rule, id: row.id })
      if (!key || !expected.has(key)) missing.push(label + ' unexpected or invalid conditions')
      if (runs.has(key)) { missing.push(label + ' duplicate'); runs.set(key, null); continue }
      if (run.commit !== suite.commit) row.issues.push('commit mismatch')
      for (const issue of row.issues) missing.push(label + ' ' + issue)
      if (row.unknownRules.length) holds.push(label + ' unverified ' + row.unknownRules.join(', '))
      runs.set(key, row.issues.length ? null : row)
    }
    return runs
  }
  const b = index('baseline', baseline), c = index('candidate', candidate)
  for (const [key, trial] of expected) {
    if (!b.has(key)) missing.push('baseline missing ' + key)
    if (!c.has(key)) missing.push('candidate missing ' + key)
    const before = b.get(key), after = c.get(key)
    if (!before || !after) continue
    const schema = row => JSON.stringify(row.checks.map(x => [x.id, x.critical === true]).sort(([a], [b]) => a.localeCompare(b)))
    if (schema(before) !== schema(after)) { missing.push('different checks ' + key); continue }
    const diff = comparePair(before, after)
    if (diff.unknown.length) holds.push(key + ' unpaired metrics ' + diff.unknown.join(', '))
    pairs.push({ trial, baseline: before, candidate: after, ...diff })
  }
  const scenarios = [...new Set([...expected.values()].map(t => t.scenario))].map(scenario => {
    const rows = pairs.filter(p => p.trial.scenario === scenario)
    return { scenario, pairs: rows.length, ...uncertainty(rows),
      regressions: rows.filter(p => p.regressions.length).length, improvements: rows.filter(p => p.improvements.length).length }
  })
  const stats = uncertainty(pairs)
  const regressions = scenarios.filter(s => s.regressions).map(s => s.scenario)
  const improvements = scenarios.filter(s => s.improvements).map(s => s.scenario)
  const significant = stats.pTwoSided !== null && stats.pTwoSided < 0.05
  let verdict = 'review'
  if (breaches.some(x => x.side === 'candidate')) verdict = 'blocked'
  else if (missing.length) verdict = 'incomplete'
  else if (significant && stats.losses > stats.wins) verdict = 'worse'
  else if (!breaches.length && !holds.length && !regressions.length && significant) verdict = 'better'
  if (regressions.length) holds.push('regressions in ' + regressions.join(', '))
  if (!significant) holds.push('insufficient directional evidence')
  return { verdict, eligible: verdict === 'better', candidate: candidate?.commit, baseline: baseline?.commit,
    expected: expected.size, matched: pairs.length, missing, breaches, holds, regressions, improvements, uncertainty: stats, scenarios, pairs }
}

function evaluationTable(report) {
  const { wins, losses, ties, pTwoSided } = report.uncertainty
  const out = ['**' + report.verdict + '** ' + report.matched + '/' + report.expected + ' pairs',
    'Seed wins/losses/ties ' + [wins, losses, ties].join('/') + ', two-sided sign p ' + (pTwoSided ?? 'unknown'),
    ...report.breaches.map(x => x.side + ' breached ' + x.rule + ' ' + x.key), ...report.missing, ...report.holds, '']
  const columns = ['scenario', 'seed', 'repeat', 'pass', 'seconds', 'weight', ...Object.keys(metrics), 'regressions', 'improvements']
  const row = cells => '| ' + cells.map(x => String(x).replaceAll('|', '&#124;').replace(/[\r\n]/g, ' ')).join(' | ') + ' |'
  out.push('Baseline → candidate', '', row(columns), row(columns.map(() => '---')))
  for (const p of report.pairs) {
    const change = get => [get(p.baseline) ?? 'unknown', get(p.candidate) ?? 'unknown'].join(' → ')
    out.push(row([p.trial.scenario, p.trial.seed, p.trial.repeatIndex, change(x => x.pass), change(x => x.seconds),
      change(x => x.weight), ...Object.keys(metrics).map(k => change(x => x.metrics[k])), p.regressions.join(', '), p.improvements.join(', ')]))
  }
  return out.join('\n')
}

module.exports = { evaluate, evaluationTable }
