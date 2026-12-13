// CIV-03 (issue #730): the shadow reward, run on the offline bed's own results. Read-only: it reads a run folder (result.json and samples.jsonl) and prints the
// shadow report beside the run's own verdict. It writes nothing, changes no check, pass, outcome, verdict or cache entry, and promotes nothing.
//
//   node tools/civ/shadow-offline.js run <runDir|result.json> [...] [--json]     score finished C1 runs (bed.js run --scenarios c1-chamber; the folders are in ~/.mc-player-offline/runs)
//   node tools/civ/shadow-offline.js examine [--json]                           the paired reward examinations (exit 1 if one fails)
//
// What a C1 run observes today, and what it does not:
//   observed   the bag at the end (the last server sample), every stock and delivery chest at the end (end probes), the built blocks at the end (end probes),
//              the built blocks at the start (the fixture check on the saved world before the bot starts), the server's crafted/mined/used counters, deaths.
//   NOT        the chests at the start and the bag at the start: the runner probes only at the end, and its first sample is taken after the bot is released.
//              They stand as assumed (the declared stock and kit): the run is reported unscored, with a provisional figure that is never compared or promoted.
//              Observing them needs a start-of-run probe in lib/runner.js, which changes the bed's VERSION and every cached run key: a person's decision.
'use strict'
const fs = require('fs')
const path = require('path')
const SR = require('./shadow-reward')
const EX = require('./shadow-examinations')
const C1 = require('../offline/lib/c1-chamber')

function readRun(p) {
  const file = fs.statSync(p).isDirectory() ? path.join(p, 'result.json') : p
  const result = JSON.parse(fs.readFileSync(file, 'utf8'))
  let samples = []
  try { samples = fs.readFileSync(path.join(path.dirname(file), 'samples.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) } catch { /* none: unobserved */ }
  return { file, result, samples }
}

const sumBy = (rows) => { const t = {}; for (const r of rows) for (const [k, n] of Object.entries(r)) t[k] = (t[k] || 0) + n; return t }

// a finished C1 run -> a shadow episode. Every unobserved side stays null; the fixture's declarations are only ever `assumedStart`.
function fromC1Run(result, samples = []) {
  if (result.players) throw new Error('two-bot runs are not scored yet (one bag per bot and pooled counters are still to be wired)')
  const sc = C1.byName(result.scenario)
  if (!sc) throw new Error(`"${result.scenario}" is not a C1 fixture: only C1 runs carry the evidence this reads`)
  const L = sc.c1.layout, stock = sc.c1.stock, plan = C1.stockCmds(L, stock).plan
  const check = (result.checks || []).find(c => c.detail && c.detail.c1), d = check ? check.detail.c1 : null
  const probed = (counts) => counts ? { source: 'world-probe', counts: Object.fromEntries(Object.entries(counts).filter(([, v]) => v != null)), complete: false } : null
  const holdings = {}
  L.chests.forEach((_, i) => {
    holdings[`chest:${i}`] = { start: null, assumedStart: sumBy(plan[i].map(s => ({ [s.name]: s.n }))), end: probed(d && d.chests[i]), supplied: true }
  })
  holdings.delivery = { start: null, assumedStart: {}, end: probed(d && d.delivered) }
  const atZero = samples.find(s => s.t === 0 && s.inv), last = samples.filter(s => s.inv).at(-1)
  holdings['bag:ozo'] = { start: atZero ? { source: 'server-sample', counts: atZero.inv, complete: true } : null, assumedStart: Object.fromEntries(sc.c1.starting), end: last ? { source: 'server-sample', counts: last.inv, complete: true } : null }
  const fixtureOk = !!(result.fixture && result.fixture.ok) && !['fixture-invalid', 'infra-error', 'aborted'].includes(result.outcome)
  const startInfra = Object.fromEntries(Object.entries(sc.expect().blocks).map(([k, n]) => [k.replace(/^minecraft:/, ''), n]))
  const endInfra = d && d.infra && Object.keys(startInfra).every(k => d.infra[k] != null) ? Object.fromEntries(Object.keys(startInfra).map(k => [k, d.infra[k]])) : null
  const deathRows = samples.filter(s => Number.isSafeInteger(s.deaths))
  return {
    // only what C1 stocks is measured here: every one of those is probed in every chest; anything else a chest might hold is not
    values: Object.fromEntries(Object.keys(stock).map(k => [k, SR.DEFAULTS.values[k] || { weight: 1, cap: 64 }])),
    holdings,
    stats: d && d.stats ? { source: 'server-stats', ...d.stats } : null,
    infrastructure: { start: fixtureOk ? { source: 'saved-world', counts: startInfra } : null, end: endInfra ? { source: 'world-probe', counts: endInfra } : null },
    // the deaths scoreboard is new with each bed world, so its highest sample is the run's deaths (the runner's own judge reads it the same way)
    deaths: deathRows.length ? { source: 'server-sample', count: Math.max(...deathRows.map(s => s.deaths)) } : null,
    safety: (result.checks || []).filter(c => /death|pillar/i.test(c.id)).map(c => ({ id: c.id, ok: !!c.ok })),
    run: { pass: result.pass, outcome: result.outcome, failed: result.failed || [] }
  }
}

function scoreRun(p) {
  const { file, result, samples } = readRun(p)
  return { file, report: SR.score(fromC1Run(result, samples)) }
}

module.exports = { readRun, fromC1Run, scoreRun }

if (require.main === module) {
  const argv = process.argv.slice(2), json = argv.includes('--json'), cmd = argv[0], rest = argv.slice(1).filter(a => a !== '--json')
  if (cmd === 'examine') {
    const rows = EX.examineAll()
    if (json) console.log(JSON.stringify(rows, null, 1))
    else for (const r of rows) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.id}: ${r.why}`)
    process.exit(rows.every(r => r.ok) ? 0 : 1)
  } else if (cmd === 'run' && rest.length) {
    let bad = 0
    for (const p of rest) {
      try {
        const { file, report } = scoreRun(p)
        console.log(json ? JSON.stringify({ file, report }, null, 1) : `${file}\n${SR.summary(report)}\n`)
      } catch (e) { bad++; console.error(`${p}: ${e.message}`) }
    }
    process.exit(bad ? 1 : 0)
  } else {
    console.log('usage: node tools/civ/shadow-offline.js run <runDir|result.json> [...] [--json] | examine [--json]')
    process.exit(cmd ? 1 : 0)
  }
}
