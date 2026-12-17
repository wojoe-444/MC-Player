// CIV-03 (issue #730): the shadow reward, run on the offline bed's own results. Read-only: it reads a run folder (result.json and samples.jsonl) and prints the
// shadow report beside the run's own verdict. It writes nothing, changes no check, pass, outcome, verdict or cache entry, and promotes nothing.
//
//   node tools/civ/shadow-offline.js run <runDir|result.json> [...] [--json]     score finished C1 runs (bed.js run --scenarios c1-chamber; the folders are in ~/.mc-player-offline/runs)
//   node tools/civ/shadow-offline.js examine [--json]                           the paired reward examinations (exit 1 if one fails)
//
// What a C1 run observes:
//   start      every stock and delivery chest and every built block, probed before the bot process starts and again at release (the world frozen, the kit given),
//              and the bag read twice around that second probe (result.startObservation, lib/c1-chamber.js observeStart). A read missed at either moment leaves its
//              item or place unobserved; anything that changed between the reads refuses the whole start. Runs from before this record have no start: unscored.
//   end        the bag (the last server sample; a sample where the bot could not be read is a placeholder, so the end bag is unobserved, never an older sample),
//              every stock and delivery chest and every built block (end probes), the server's crafted/mined/used counters, deaths.
//   NEVER      the declared stock and kit as an observation: they stay assumedStart, for the provisional figure that is never compared or promoted.
//
// Two bots (result.players, the runner's players/<id>/samples.jsonl): one 'bag:<id>' place per bot, each from its own start read and its own last sample (a bag
// missing at either end leaves the whole run unscored); the server's crafted, mined and used counters (one stats file per bot) and each bot's deaths are pooled;
// the chests, the delivery chest and the built blocks are the one world's probes, read once (players that disagree on them leave them unobserved). The pooled
// counters name every player, so the reward refuses a run where one of them has no bag. A single-bot run reads exactly as it always did.
'use strict'
const fs = require('fs')
const path = require('path')
const SR = require('./shadow-reward')
const EX = require('./shadow-examinations')
const C1 = require('../offline/lib/c1-chamber')

const readSamples = (file) => { try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) } catch { return [] /* none or torn: unobserved */ } }
// one bot: samples is that bot's list, where it always was. Two or more: { id: list } from players/<id>/samples.jsonl.
function readRun(p) {
  const file = fs.statSync(p).isDirectory() ? path.join(p, 'result.json') : p
  const result = JSON.parse(fs.readFileSync(file, 'utf8')), dir = path.dirname(file)
  const samples = result.players && typeof result.players === 'object'
    ? Object.fromEntries(Object.keys(result.players).map(id => [id, /^[a-z0-9_-]+$/i.test(id) ? readSamples(path.join(dir, 'players', id, 'samples.jsonl')) : []]))
    : readSamples(path.join(dir, 'samples.jsonl'))
  return { file, result, samples }
}

const sumBy = (rows) => { const t = {}; for (const r of rows) for (const [k, n] of Object.entries(r)) t[k] = (t[k] || 0) + n; return t }
const isCount = (v) => Number.isSafeInteger(v) && v >= 0
// the players' counters pooled: a group one player's server never wrote is that player's zero; a malformed group or count poisons the pooled one (the reward reads null)
function poolStats(list) {
  if (list.some(st => !st || typeof st !== 'object')) return null
  const out = {}
  for (const g of ['crafted', 'mined', 'used']) {
    const groups = list.map(st => st[g]).filter(x => x !== undefined && x !== null)
    if (!groups.length) continue
    if (groups.some(x => typeof x !== 'object' || Array.isArray(x))) { out[g] = 'malformed'; continue }
    const t = {}
    for (const grp of groups) for (const [k, n] of Object.entries(grp)) t[k] = Object.hasOwn(t, k) && !isCount(t[k]) ? null : isCount(n) ? (t[k] || 0) + n : null
    out[g] = t
  }
  return out
}
const c1Of = (checks) => { const c = (checks || []).find(x => x.detail && x.detail.c1); return c ? c.detail.c1 : null }
const sameJson = (list) => list.every(x => JSON.stringify(x) === JSON.stringify(list[0]))
// a bot's end bag: its last sample, unless the bot could not be read there (a placeholder is unobserved, never an older sample)
const endBag = (samples) => { const tail = (samples || []).at(-1); return tail && tail.inventoryObserved !== false && Array.isArray(tail.pos) && tail.pos.length === 3 && tail.inv && typeof tail.inv === 'object' ? tail.inv : null }
// the deaths scoreboard is new with each bed world, so a bot's highest sample is its deaths; a bot with no sample of it leaves the pooled count unobserved
const deathsOf = (samples) => { const rows = (samples || []).filter(s => Number.isSafeInteger(s.deaths)); return rows.length ? Math.max(...rows.map(s => s.deaths)) : null }

// a finished C1 run -> a shadow episode. Every unobserved side stays null; the fixture's declarations are only ever `assumedStart`.
function fromC1Run(result, samples = []) {
  const many = !!result.players
  if (many && (typeof result.players !== 'object' || Array.isArray(result.players) || !Object.keys(result.players).length)) throw new Error('result.players is malformed: no bot to score')
  const sc = C1.byName(result.scenario)
  if (!sc) throw new Error(`"${result.scenario}" is not a C1 fixture: only C1 runs carry the evidence this reads`)
  const L = sc.c1.layout, stock = sc.c1.stock, plan = C1.stockCmds(L, stock).plan
  const ids = many ? Object.keys(result.players) : ['ozo']
  // per bot: its own samples and its own judged evidence (two bots: under players[id], where its stats file was read; one bot: the top level, as always)
  const samplesBy = many ? Object.fromEntries(ids.map(id => [id, samples && !Array.isArray(samples) && Array.isArray(samples[id]) ? samples[id] : []])) : { ozo: samples || [] }
  const perBot = many ? ids.map(id => c1Of(result.players[id] && result.players[id].checks)) : [c1Of(result.checks)]
  // the world's probes are one world's: read once, and unobserved if the bots' copies disagree or one is missing
  const world = perBot.every(Boolean) && sameJson(perBot.map(x => [x.chests, x.delivered, x.infra])) ? perBot[0] : null
  const d = many ? (world ? { chests: world.chests, delivered: world.delivered, infra: world.infra, stats: poolStats(perBot.map(x => x.stats)) } : null) : perBot[0]
  const probed = (counts) => counts ? { source: 'world-probe', counts: Object.fromEntries(Object.entries(counts).filter(([, v]) => v != null)), complete: false } : null
  const fixtureOk = !!(result.fixture && result.fixture.ok) && !['fixture-invalid', 'infra-error', 'aborted'].includes(result.outcome)
  const st = C1.startEvidence(sc, result.startObservation), seen = fixtureOk && st.still
  const bagIds = Object.keys(st.bags)
  // one bot: its single start read, as always. Two: each bot's own read, by its id; a bot without one has no observed start.
  const bagStart = (id) => !seen ? null : many ? (Object.hasOwn(st.bags, id) ? st.bags[id] : null) : bagIds.length === 1 ? st.bags[bagIds[0]] : null
  const problems = [...st.problems]
  if (many) { for (const id of bagIds.filter(b => !ids.includes(b))) problems.push(`a start bag for ${id}, who is not a player of this run`); for (const id of ids.filter(b => !bagIds.includes(b))) problems.push(`no start bag read for ${id}`) }
  const holdings = {}
  L.chests.forEach((_, i) => {
    holdings[`chest:${i}`] = { start: seen ? probed(st.chests[i]) : null, assumedStart: sumBy(plan[i].map(s => ({ [s.name]: s.n }))), end: probed(d && d.chests[i]), supplied: true }
  })
  holdings.delivery = { start: seen ? probed(st.delivered) : null, assumedStart: {}, end: probed(d && d.delivered) }
  for (const id of ids) {
    const b0 = bagStart(id), b1 = endBag(samplesBy[id])
    holdings[`bag:${id}`] = { start: b0 ? { source: 'server-sample', counts: b0, complete: true } : null, assumedStart: Object.fromEntries(sc.c1.starting), end: b1 ? { source: 'server-sample', counts: b1, complete: true } : null }
  }
  const kinds = [...new Set(C1.infraCells(L).map(([n]) => n))]
  const infraOf = (o) => o && kinds.every(k => o[k] != null) ? Object.fromEntries(kinds.map(k => [k, o[k]])) : null
  const startInfra = seen ? infraOf(st.infra) : null, endInfra = infraOf(d && d.infra)
  const deathsBy = ids.map(id => deathsOf(samplesBy[id])), deaths = deathsBy.some(n => n == null) ? null : deathsBy.reduce((a, n) => a + n, 0)
  return {
    // only what C1 stocks is measured here: every one of those is probed in every chest; anything else a chest might hold is not
    values: Object.fromEntries(Object.keys(stock).map(k => [k, SR.DEFAULTS.values[k] || { weight: 1, cap: 64 }])),
    holdings,
    stats: d && d.stats ? { source: 'server-stats', ...d.stats, ...(many ? { players: ids } : {}) } : null,
    ...(many ? { players: ids } : {}),
    infrastructure: { start: startInfra ? { source: 'world-probe', counts: startInfra } : null, end: endInfra ? { source: 'world-probe', counts: endInfra } : null },
    // each bot's highest sample is its deaths (the runner's own judge reads it the same way); two bots' deaths are pooled
    deaths: deaths == null ? null : { source: 'server-sample', count: deaths },
    safety: (result.checks || []).filter(c => /death|pillar/i.test(c.id)).map(c => ({ id: c.id, ok: !!c.ok })),
    run: { pass: result.pass, outcome: result.outcome, failed: result.failed || [] },
    start: { observed: seen, problems: fixtureOk ? problems : ['the fixture was not verified or the run did not finish', ...problems] }
  }
}

function scoreRun(p) {
  const { file, result, samples } = readRun(p)
  const ep = fromC1Run(result, samples)
  return { file, report: SR.score(ep), start: ep.start }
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
        const { file, report, start } = scoreRun(p)
        const why = start.problems.length ? `\n  start: ${start.problems.slice(0, 8).join('; ')}${start.problems.length > 8 ? ` (+${start.problems.length - 8} more)` : ''}` : ''
        console.log(json ? JSON.stringify({ file, report, start }, null, 1) : `${file}\n${SR.summary(report)}${why}\n`)
      } catch (e) { bad++; console.error(`${p}: ${e.message}`) }
    }
    process.exit(bad ? 1 : 0)
  } else {
    console.log('usage: node tools/civ/shadow-offline.js run <runDir|result.json> [...] [--json] | examine [--json]')
    process.exit(cmd ? 1 : 0)
  }
}
