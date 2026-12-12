// brain/contracts/replay: records in, an expedition out (issue #458). Pure: no files, no clock. Built for a record that is NOT complete: a chain with no observation, a forecast with no
// probability, an episode that never ended, lines that are not records at all. Every hole is reported in `gaps` instead of throwing or being filled with a guess.
//
//   reconstruct(records, { ep })     the chains of one episode in order, with their alternatives, failures, interruptions, restarts and resumes
//   reconstruct(records, { cid })    one chain, plus the chains it resumed (followed back through `resumes`)
//
// records may be contract records ({ ev, cid, ... }) or journal events ({ k: 'trace', ev, ... }); anything else in the list is skipped and counted.
'use strict'
const C = require('./index')

const t = (r) => { const x = Date.parse(r.at); return Number.isFinite(x) ? x : null }
const ORDER = { episode: 0, goal: 1, observation: 2, candidate: 3, exclusion: 4, forecast: 5, selection: 6, decision: 7, skill: 8, interruption: 9, outcome: 10 }

function usable(r) { return r && typeof r === 'object' && typeof r.ev === 'string' && typeof r.cid === 'string' && C.KINDS[r.ev] && !(Number.isInteger(r.v) && r.v > C.VERSION) }

function newChain(cid) { return { cid, action: null, by: null, goal: null, at: null, end: null, facts: null, planner: null, why: null, alternatives: null, skill: null, outcome: null, interruptions: [], resumes: null, status: 'unfinished', gaps: [] } }

function buildChain(cid, recs) {
  const ch = newChain(cid), alt = { candidates: [], exclusions: [], forecasts: [], selection: null }
  for (const r of recs) {
    ch.at = ch.at || r.at || null; ch.end = r.at || ch.end
    switch (r.ev) {
      case 'observation': ch.facts = r.facts || {}; ch.observedBy = r.source || null; break
      case 'goal': ch.goal = r.goal || ch.goal; break
      case 'candidate': alt.candidates.push({ id: r.cand, action: r.action || null, args: r.args || null }); break
      case 'exclusion': alt.exclusions.push({ cand: r.cand, rule: r.rule || null, why: r.why || null }); break
      case 'forecast': alt.forecasts.push({ cand: r.cand, p: r.p != null ? r.p : null, cost: r.cost || null, gain: r.gain || null, basis: r.basis || null }); break
      case 'selection': alt.selection = { chosen: r.chosen, basis: r.basis || null, margin: r.margin != null ? r.margin : null, of: r.of != null ? r.of : null }; break
      case 'decision': ch.action = r.action || ch.action; ch.by = r.by || ch.by; ch.goal = r.goal || ch.goal; ch.planner = r.planner || null; ch.why = r.why || null; ch.resumes = r.resumes || null; ch.args = r.args || null; break
      case 'skill': ch.skill = { skill: r.skill, skillV: r.skillV != null ? r.skillV : null, expect: r.expect || null }; break
      case 'interruption': ch.interruptions.push({ at: r.at || null, reason: r.reason, by: r.by || null, resumable: !!r.resumable, why: r.why || null }); ch.action = ch.action || r.action || null; break
      case 'outcome': ch.outcome = { status: r.status, verified: r.verified || 'none', why: r.why || null, ms: r.ms != null ? r.ms : null, evidence: r.evidence || null }; ch.action = ch.action || r.action || null; break
      default: break
    }
  }
  if (alt.candidates.length || alt.exclusions.length || alt.forecasts.length || alt.selection) ch.alternatives = alt
  if (!recs.some(r => r.ev === 'observation')) ch.gaps.push('no-observation')
  if (!recs.some(r => r.ev === 'decision')) ch.gaps.push('no-decision')
  if (ch.alternatives) {
    const ids = new Set(alt.candidates.map(c => c.id))
    if (alt.selection && alt.candidates.length && !ids.has(alt.selection.chosen)) ch.gaps.push('selection-not-a-candidate')
    if (alt.candidates.length && !alt.selection) ch.gaps.push('no-selection')
    if (alt.candidates.length && !alt.forecasts.length) ch.gaps.push('no-forecast')
    if (alt.forecasts.some(f => f.p == null)) ch.gaps.push('forecast-without-p')
  }
  if (ch.outcome) ch.status = ch.outcome.status
  else if (ch.interruptions.length) ch.status = 'interrupted'
  else ch.gaps.push('no-outcome')
  if (ch.outcome && ch.outcome.verified !== 'checked') ch.gaps.push('outcome-not-checked')
  return ch
}

function reconstruct(input, { ep = null, cid = null } = {}) {
  const skipped = { notRecords: 0, unreadable: 0 }
  const recs = []
  for (const x of Array.isArray(input) ? input : []) {
    if (!x || typeof x !== 'object') { skipped.notRecords++; continue }
    if (!usable(x)) { skipped.unreadable++; continue }
    recs.push(x)
  }
  recs.sort((a, b) => (t(a) || 0) - (t(b) || 0) || (a.n || 0) - (b.n || 0) || ORDER[a.ev] - ORDER[b.ev])

  let pick = recs
  if (ep) pick = recs.filter(r => r.ep === ep || r.cid === ep)
  else if (cid) {
    const byCid = new Map(); for (const r of recs) (byCid.get(r.cid) || byCid.set(r.cid, []).get(r.cid)).push(r)
    const want = new Set(); let cur = cid
    while (cur && !want.has(cur) && byCid.has(cur)) { want.add(cur); const d = byCid.get(cur).find(r => r.ev === 'decision' && r.resumes); cur = d && d.resumes }
    pick = recs.filter(r => want.has(r.cid))
  }

  const groups = new Map(), epRecs = []
  for (const r of pick) { if (r.ev === 'episode') { epRecs.push(r); continue } (groups.get(r.cid) || groups.set(r.cid, []).get(r.cid)).push(r) }
  const chains = [...groups.entries()].map(([id, rs]) => buildChain(id, rs)).sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0))
  const start = epRecs.find(r => r.phase === 'start'), end = [...epRecs].reverse().find(r => r.phase === 'end')

  const failures = chains.filter(c => c.status === 'failure' || c.status === 'aborted').map(c => ({ cid: c.cid, action: c.action, status: c.status, why: c.outcome && c.outcome.why || (c.interruptions[0] && c.interruptions[0].why) || null }))
  const interruptions = chains.flatMap(c => c.interruptions.map(i => ({ cid: c.cid, action: c.action, ...i })))
  const resumed = chains.filter(c => c.resumes).map(c => ({ from: c.resumes, to: c.cid, action: c.action }))
  const last = chains[chains.length - 1] || null
  let status = end ? end.status || 'unknown' : null, derived = false
  if (!status) { derived = true; status = !chains.length ? 'empty' : last.status === 'success' && !chains.some(c => c.status === 'failure') ? 'success' : (chains.some(c => c.status === 'failure') && last.status !== 'success') ? 'failure' : 'unfinished' }
  const gaps = {}; for (const c of chains) for (const g of c.gaps) gaps[g] = (gaps[g] || 0) + 1
  if (!start && ep) gaps['no-episode-start'] = 1
  if (start && !end) gaps['no-episode-end'] = 1
  const firstFailure = chains.find(c => c.status === 'failure') || null
  return {
    ep: ep || (start && start.cid) || null, cid, name: start && start.name || null, goal: start && start.goal || null,
    from: (start && start.at) || (chains[0] && chains[0].at) || null, to: (end && end.at) || (last && last.end) || null,
    status, statusDerived: derived, chains, failures, firstFailure: firstFailure && { cid: firstFailure.cid, action: firstFailure.action, why: firstFailure.outcome && firstFailure.outcome.why || null, after: chains.indexOf(firstFailure) },
    interruptions, restarts: interruptions.filter(i => i.reason === 'restart').length, resumed, gaps, skipped
  }
}

// a short text of what happened, for a person or a log line
function render(x) {
  const L = [`${x.name || x.ep || x.cid || 'trace'}${x.goal ? ' (' + x.goal + ')' : ''}: ${x.status}${x.statusDerived ? ' (derived: the episode has no end record)' : ''}, ${x.chains.length} chain(s), ${x.interruptions.length} interruption(s), ${x.restarts} restart(s)`]
  for (const c of x.chains) {
    const alt = c.alternatives ? ` [${c.alternatives.candidates.length} candidates, ${c.alternatives.exclusions.length} excluded${c.alternatives.selection ? ', chose ' + c.alternatives.selection.chosen : ''}]` : ''
    const intr = c.interruptions.map(i => `interrupted (${i.reason})`).join(', ')
    L.push(`  ${c.at ? c.at.slice(11, 19) : '--:--:--'} ${c.cid} ${c.action || '?'}${alt}: ${c.status}${c.outcome && c.outcome.why ? ' - ' + c.outcome.why : ''}${intr ? '; ' + intr : ''}${c.resumes ? '; resumes ' + c.resumes : ''}${c.gaps.length ? '  (missing: ' + c.gaps.join(', ') + ')' : ''}`)
  }
  if (x.firstFailure) L.push(`first failure: ${x.firstFailure.action || x.firstFailure.cid}${x.firstFailure.why ? ' - ' + x.firstFailure.why : ''}`)
  return L.join('\n')
}

module.exports = { reconstruct, render }
