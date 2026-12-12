// The report of a baseline: one commit through scenarios x worlds x repeats, told so that nobody has to read the runs to see what happened. Pure.
//
// Every planned run ends in exactly one outcome (lib/fixture.js outcome):
//   pass / bot-failure   the bot played; the checks said yes or no. Only these say anything about the bot.
//   fixture-invalid      the stage could not measure the bot (iron out of the work zone, blocks the server did not place...): the bot was never started
//   infra-error          the server or the bot did not start, a command crashed, the run timed out: nothing is known about the bot
//   aborted              Walter's game or a live bot appeared: the run was stopped, not judged
// The success rate is over pass + bot-failure only, with its 95% Wilson interval, so a few runs cannot read as a certainty.
'use strict'
const { outcome: outcomeOf, COUNTS } = require('./fixture')
const Stg = require('./stages')

// Wilson score interval for k successes in n trials
function wilson(k, n, z = 1.96) {
  if (!n) return null
  const p = k / n, d = 1 + z * z / n, c = p + z * z / (2 * n), m = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))
  return [+Math.max(0, (c - m) / d).toFixed(3), +Math.min(1, (c + m) / d).toFixed(3)]
}

function report({ sha, ref, scenarios, worlds, repeat, fresh, runs, startedAt, finishedAt, bedVersion, guard, scale = 1 }) {
  const rows = runs.map(r => ({ ...r, outcome: r.outcome || outcomeOf(r) }))
  const counts = { planned: scenarios.length * worlds.length * repeat, ran: rows.length, pass: 0, 'bot-failure': 0, 'fixture-invalid': 0, 'infra-error': 0, aborted: 0, cached: rows.filter(r => r.cached).length }
  for (const r of rows) counts[r.outcome]++
  const per = scenarios.map(sc => {
    const mine = rows.filter(r => r.scenario === sc.name), counted = mine.filter(r => COUNTS(r.outcome)), pass = counted.filter(r => r.outcome === 'pass').length
    const stalled = {}; for (const r of counted.filter(x => x.outcome === 'bot-failure')) { const k = r.stalledBefore || '(no stage list)'; stalled[k] = (stalled[k] || 0) + 1 }
    const steps = {}; for (const r of counted) for (const [k, v] of Object.entries(r.stepSeconds || {})) steps[k] = (steps[k] || 0) + v
    const failedChecks = {}; for (const r of counted) for (const f of r.failed || []) failedChecks[f] = (failedChecks[f] || 0) + 1
    return { scenario: sc.name, minutes: sc.minutes * scale, counted: counted.length, pass, botFailure: counted.length - pass, successRate: counted.length ? +(pass / counted.length).toFixed(3) : null, wilson95: wilson(pass, counted.length),
      stageTimings: Stg.summarize(counted), stalledBeforeStage: stalled, failedChecks, brainStepSeconds: Object.fromEntries(Object.entries(steps).sort((a, b) => b[1] - a[1]).slice(0, 10)) }
  })
  const notBot = rows.filter(r => !COUNTS(r.outcome)).map(r => ({ scenario: r.scenario, world: r.world && r.world.id, repeatIndex: r.manifest && r.manifest.repeatIndex, outcome: r.outcome, why: r.error || r.aborted || null }))
  return { schema: 1, commit: sha, ref, startedAt, finishedAt, bedVersion, fresh: !!fresh, repeat, timeLimitScale: scale, worlds: worlds.map(w => ({ id: w.id, set: w.set, seed: w.seed, terrain: w.terrain })), guard, counts, perScenario: per, notBotRuns: notBot,
    runs: rows.map(r => ({ scenario: r.scenario, world: r.world && r.world.id, repeatIndex: r.manifest && r.manifest.repeatIndex, outcome: r.outcome, pass: r.pass, failed: r.failed, seconds: r.seconds, furthestStage: r.furthestStage || null, stalledBefore: r.stalledBefore || null, stages: r.stages, conditionKey: r.manifest && r.manifest.conditionKey, runKey: r.manifest && r.manifest.runKey, cached: r.cached || undefined, id: r.id })),
    limitations: [
      'The bot is a real, non-deterministic player: identical initial conditions do not give identical play. Repeats and worlds are how that noise is measured.',
      'Worlds are built flat (plus placed trees, ores and hills) on a vanilla server: a pass here is not a pass in Walter\'s Fabric world.',
      'Stage times are read from the server every 3 s and are rounded to it; they are a timeline of the run, not a profile of the bot\'s code.'] }
}

const pct = (x) => x == null ? 'n/a' : (x * 100).toFixed(0) + '%'
function markdown(rep) {
  const c = rep.counts, out = [`# Offline baseline: ${rep.commit.slice(0, 9)}${rep.ref && rep.ref !== rep.commit ? ` (${rep.ref})` : ''}`, '',
    `${rep.startedAt} to ${rep.finishedAt}; bed version ${rep.bedVersion}; ${rep.worlds.length} world(s) (${[...new Set(rep.worlds.map(w => w.set))].join(', ')}) x ${rep.repeat} repeat(s)${rep.fresh ? '; fresh (no cached run used)' : ''}; client closed (guard on).`, '',
    `Runs: ${c.ran}/${c.planned} ran (${c.cached} from the run cache). **pass ${c.pass}, bot-failure ${c['bot-failure']}** | fixture-invalid ${c['fixture-invalid']}, infra-error ${c['infra-error']}, aborted ${c.aborted}  (the second group says nothing about the bot)`, '']
  for (const p of rep.perScenario) {
    out.push(`## ${p.scenario} (${p.minutes} min limit)`, '', `Counted runs ${p.counted}: ${p.pass} pass, ${p.botFailure} bot failure. Success rate ${pct(p.successRate)}${p.wilson95 ? ` (95% interval ${pct(p.wilson95[0])} to ${pct(p.wilson95[1])})` : ''}.`, '')
    if (p.stageTimings.length) { out.push('| stage | reached | min s | median s | max s |', '| --- | ---: | ---: | ---: | ---: |'); for (const s of p.stageTimings) out.push(`| ${s.stage} | ${s.reached}/${s.of} | ${s.min ?? ''} | ${s.median ?? ''} | ${s.max ?? ''} |`); out.push('') }
    if (Object.keys(p.stalledBeforeStage).length) out.push('Bot failures stalled before: ' + Object.entries(p.stalledBeforeStage).map(([k, v]) => `${k} x${v}`).join(', '), '')
    if (Object.keys(p.failedChecks).length) out.push('Failed checks: ' + Object.entries(p.failedChecks).map(([k, v]) => `${k} x${v}`).join(', '), '')
    if (Object.keys(p.brainStepSeconds).length) out.push('Brain step seconds (all counted runs): ' + Object.entries(p.brainStepSeconds).map(([k, v]) => `${k} ${v}`).join(', '), '')
  }
  if (rep.notBotRuns.length) { out.push('## Runs that say nothing about the bot', ''); for (const r of rep.notBotRuns) out.push(`- ${r.scenario} [${r.world}] #${r.repeatIndex}: **${r.outcome}**${r.why ? ' - ' + r.why : ''}`); out.push('') }
  out.push('## Limits', '', ...rep.limitations.map(l => '- ' + l), '')
  return out.join('\n')
}

module.exports = { report, markdown, wilson }
