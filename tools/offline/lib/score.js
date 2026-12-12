// Pure scoring for the offline bed: one scenario run -> a result, a set of runs of one code -> a suite, two suites -> a verdict.
// The flag weights and the "clearly worse" rule are the deployer's own (tools/deployer.js: high 3, med 1; at least 1.5x and 6 more), so an offline verdict and a live
// one speak the same language.
'use strict'
const WEIGHT = { high: 3, med: 1, low: 0 }
const WORSE = { ratio: 1.5, plus: 6 }

function weighFlags(flags) {
  const byKind = {}; let weight = 0
  for (const f of flags || []) { const w = WEIGHT[f.sev] ?? 1; weight += w; byKind[f.kind] = (byKind[f.kind] || 0) + 1 }
  return { weight, count: (flags || []).length, byKind }
}

// seconds the bot stood still (within 1.5 blocks over 30 s, bag unchanged), leaving out the time its current step was its own free time (whimsy):
// the hillclimb must never optimise the bot's free time away (docs/HILLCLIMB-INSIGHTS.md, "The bot can own part of this").
// samples: [{ t (s), pos, inv }], steps: [{ t (ms epoch), step }], t0: epoch ms of sample t = 0
function stall(samples, steps = [], t0 = 0) {
  const stepAt = (sec) => { const ms = t0 + sec * 1000; let cur = null; for (const s of steps) { if (s.t <= ms) cur = s.step; else break } return cur }
  const bag = (inv) => Object.entries(inv || {}).sort().join(',')
  let still = 0, free = 0
  for (let i = 1; i < samples.length; i++) {
    const s = samples[i], dt = s.t - samples[i - 1].t
    if (!s.pos) continue
    const win = samples.filter(w => w.t >= s.t - 30 && w.t <= s.t)
    if (s.t - win[0].t < 27) continue
    const isStill = win.every(w => w.pos && Math.hypot(w.pos[0] - s.pos[0], w.pos[1] - s.pos[1], w.pos[2] - s.pos[2]) < 1.5 && bag(w.inv) === bag(s.inv))
    if (!isStill) continue
    if (/whimsy|free/i.test(stepAt(s.t) || '')) free += dt; else still += dt
  }
  const span = samples.length ? samples[samples.length - 1].t - samples[0].t : 0
  return { stillSec: Math.round(still), freeStillSec: Math.round(free), pct: span > 0 ? +(100 * still / span).toFixed(1) : 0 }
}

// one run -> { scenario, pass, checks, flags: { weight, count, byKind }, perHour, minutes, ... }
function scenarioResult({ scenario, checks, flags, seconds, extra = {} }) {
  const fl = weighFlags(flags), hours = Math.max(seconds, 60) / 3600
  // Preserve legacy totals. The paired evaluator can discount only idle flags
  // attributed to the player's reserved step, never unrelated flags during it.
  const freeIdle = (flags || []).filter(f => f.kind === 'idle' && /^(whimsy|free[ -]?time)$/i.test(f.data?.step))
  if (fl.byKind.idle) fl.freeIdleWeight = weighFlags(freeIdle).weight
  return { scenario, pass: checks.every(c => c.ok), failed: checks.filter(c => !c.ok).map(c => c.id), checks, flags: fl, weightPerHour: +(fl.weight / hours).toFixed(1), seconds: Math.round(seconds), ...extra }
}

// runs of one code (any number per scenario) -> suite. A scenario passes when most of its runs pass (ties fail). Aborted runs are left out and named.
function suite(runs, { code, commit, label } = {}) {
  const by = {}
  for (const r of runs) (by[r.scenario] = by[r.scenario] || []).push(r)
  const scen = Object.entries(by).map(([name, rs]) => {
    const done = rs.filter(r => !r.aborted && !r.error)
    const passes = done.filter(r => r.pass).length
    return { scenario: name, runs: done.length, passes, pass: done.length > 0 && passes * 2 > done.length, weight: done.reduce((a, r) => a + r.flags.weight, 0), seconds: done.reduce((a, r) => a + r.seconds, 0),
      failed: [...new Set(done.flatMap(r => r.failed || []))], aborted: rs.length - done.length, errors: rs.filter(r => r.error).map(r => r.error) }
  })
  const weight = scen.reduce((a, s) => a + s.weight, 0), seconds = scen.reduce((a, s) => a + s.seconds, 0)
  return { code, commit, label, at: new Date().toISOString(), scenarios: scen, passCount: scen.filter(s => s.pass).length, total: scen.length, weight, seconds,
    weightPerHour: seconds ? +(weight * 3600 / seconds).toFixed(1) : 0, complete: scen.every(s => s.runs > 0) }
}

// candidate against baseline, same scenarios -> { verdict: 'worse' | 'ok' | 'better' | 'incomplete', why[], regressions, improvements, weight }
// worse: the deployer's rule on the weighted flags (per hour, so runs of a different length still compare), or more scenarios went from pass to fail than the other way, by 2 or more.
// One scenario flipping alone is not called worse: a single run of a real bot is a noisy sample (the guide's "gate on rates").
function compare(cand, base) {
  const names = cand.scenarios.map(s => s.scenario).filter(n => base.scenarios.some(b => b.scenario === n))
  const missing = names.filter(n => !(cand.scenarios.find(s => s.scenario === n).runs && base.scenarios.find(s => s.scenario === n).runs))
  if (!names.length || missing.length) return { verdict: 'incomplete', why: [`no complete run of ${missing.join(', ') || 'any shared scenario'} on both sides`], regressions: [], improvements: [] }
  const c = (n) => cand.scenarios.find(s => s.scenario === n), b = (n) => base.scenarios.find(s => s.scenario === n)
  const regressions = names.filter(n => b(n).pass && !c(n).pass), improvements = names.filter(n => !b(n).pass && c(n).pass)
  const ph = (side) => { const sec = names.reduce((a, n) => a + side(n).seconds, 0), w = names.reduce((a, n) => a + side(n).weight, 0); return { w, sec, perHour: sec ? w * 3600 / sec : 0 } }
  const pc = ph(c), pb = ph(b)
  // the deployer's rule, on the candidate's flags scaled to the baseline's time
  const candW = pb.sec ? pc.perHour * pb.sec / 3600 : pc.w
  const flagsWorse = candW >= WORSE.ratio * pb.w && candW - pb.w >= WORSE.plus
  const why = []
  if (flagsWorse) why.push(`weighted flags ${pb.w} -> ${Math.round(candW)} over the same time (at least ${WORSE.ratio}x and ${WORSE.plus} more)`)
  if (regressions.length - improvements.length >= 2) why.push(`${regressions.length} scenario(s) went from pass to fail (${regressions.join(', ')})${improvements.length ? `, ${improvements.length} the other way` : ''}`)
  const verdict = why.length ? 'worse' : (improvements.length > regressions.length || (pb.w >= 6 && candW <= pb.w / WORSE.ratio)) ? 'better' : 'ok'
  if (!why.length) why.push(`${cand.passCount}/${cand.total} pass against ${base.passCount}/${base.total}; weighted flags ${pb.w} -> ${Math.round(candW)}${regressions.length ? `; regressed: ${regressions.join(', ')}` : ''}${improvements.length ? `; improved: ${improvements.join(', ')}` : ''}`)
  return { verdict, why, regressions, improvements, weight: { baseline: pb.w, candidate: Math.round(candW) } }
}

function table(rows) {
  const out = ['| scenario | pass | weighted flags (per hour) | failed checks | key numbers |', '| --- | --- | ---: | --- | --- |']
  for (const r of rows) {
    const nums = (r.checks || []).filter(c => typeof c.value === 'number' || typeof c.value === 'string').map(c => `${c.id}: ${c.value}`).join('; ')
    out.push(`| ${r.scenario} | ${r.aborted ? 'aborted' : r.error ? 'error' : r.pass ? 'pass' : 'FAIL'} | ${r.flags ? `${r.flags.weight} (${r.weightPerHour}/h)` : ''} | ${(r.failed || []).join('; ') || (r.error ? String(r.error).slice(0, 80) : '')} | ${nums.slice(0, 200)} |`)
  }
  return out.join('\n')
}
function compareTable(cand, base, v) {
  const out = [`Verdict: **${v.verdict}**: ${v.why.join('; ')}`, '', '| scenario | baseline | candidate | flags baseline | flags candidate |', '| --- | --- | --- | ---: | ---: |']
  for (const s of cand.scenarios) { const b = base.scenarios.find(x => x.scenario === s.scenario) || {}; out.push(`| ${s.scenario} | ${b.pass ? 'pass' : 'FAIL'}${b.failed && b.failed.length ? ` (${b.failed.join('; ')})` : ''} | ${s.pass ? 'pass' : 'FAIL'}${s.failed.length ? ` (${s.failed.join('; ')})` : ''} | ${b.weight ?? ''} | ${s.weight} |`) }
  return out.join('\n')
}

// Explicit opt-in until bed, fixer and deployer can all preserve review holds.
const { evaluate, evaluationTable } = require('./evaluation')
module.exports = { WEIGHT, WORSE, weighFlags, stall, scenarioResult, suite, compare, table, compareTable, evaluate, evaluationTable }
