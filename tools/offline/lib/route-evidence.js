'use strict'
// The evaluator's reading of brain/nav/travel/evidence.js (BOT_ROUTE_EVIDENCE=1, offline only). The bot never loads this file.
//
//   assess(text | null) -> { verdict, episodes, opportunities, read, considered, altered, dispatched, arrived, retainedUsed, retainedArrived, learnedInArmUsed, noCredit, ... }
//
// Credit rules (controls in test/travel.evidence.test.js):
//   * no file / no header           verdict 'unknown': a missing record is not a zero
//   * a header and no episode       verdict 'no-opportunity': the decision was never asked, so it can neither help nor hurt
//   * mode off                      no read: no credit
//   * read but no change            shadow, not recurring, cooling, no route, late, missing supplies: no credit
//   * changed but nothing walked    altered and zero pathfinder dispatches: no credit
//   * learned in the same arm       every chosen leg is absent from the arm's FIRST header: the route was learned in this run, so it is not retained memory
//   * a record that skips a stage   (dispatched without a chosen route, arrived without a dispatch, shadow that walked, ...) is invalid and earns nothing
// Provenance comes from the salted content fingerprint against the first header of the arm, never from the episode's own session flag (a restart writes a new header whose
// baseline already holds what the arm learned) and never from local segment ids (s1, s2 ... are reused by every fresh network).
const { OUTCOMES, baselineOf } = require('../../../brain/nav/travel/evidence')   // the closed list is the bot's; nothing flows the other way
const FP = /^[0-9a-f]{16}$/
const MAX_LINES = 5000

function parse(text) {
  const out = { headers: [], episodes: [], malformed: 0, truncated: false }
  if (text == null) return null
  const lines = String(text).split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim()) continue
    if (out.headers.length + out.episodes.length + out.malformed >= MAX_LINES) { out.truncated = true; break }
    let r
    try { r = JSON.parse(line) } catch { out.malformed++; continue }
    if (!r || r.v !== 1 || typeof r.session !== 'string') { out.malformed++; continue }
    if (r.kind === 'route-evidence-header') {
      const b = r.baseline
      if (!b || !Array.isArray(b.segmentFps) || !Array.isArray(b.obstacleFps) || !b.segmentFps.every(x => FP.test(x)) || !b.obstacleFps.every(x => FP.test(x))) { out.malformed++; continue }
      out.headers.push({ session: r.session, loaded: String(r.loaded), segments: new Set(b.segmentFps), obstacles: new Set(b.obstacleFps) })
    } else if (r.kind === 'route-evidence') out.episodes.push({ ...r, headed: out.headers.some(h => h.session === r.session) })
    else out.malformed++
  }
  return out
}

// the stage ladder: each stage needs the one before it; returns a reason or null
function invalid(e) {
  if (!e.headed) return 'episode before its header'
  if (e.opportunity !== true) return 'no opportunity'
  if (!['on', 'shadow', 'off'].includes(e.mode)) return 'unknown mode'
  if (!OUTCOMES.has(e.outcome)) return 'unknown outcome'
  if (!Array.isArray(e.legs) || !e.legs.every(l => l && FP.test(l.fp))) return 'bad legs'
  if (!Number.isInteger(e.dispatches) || e.dispatches < 0) return 'bad dispatch count'
  if (e.legs.some(l => !Number.isSafeInteger(l.dispatches) || l.dispatches < 0) ||
      e.legs.reduce((n, l) => n + l.dispatches, 0) > e.dispatches) return 'bad leg dispatch count'
  if (e.mode === 'off' && (e.read || e.considered || e.routeFound || e.legs.length || e.dispatches || e.outcome !== 'mode-off')) return 'mode off but acted'
  if (e.read && e.mode === 'off') return 'read with mode off'
  if (e.considered && !e.read) return 'considered without a read'
  if (e.routeFound && (!e.considered || !e.legs.length)) return 'route without planning'
  if (e.altered && (e.mode !== 'on' || !e.routeFound || e.wouldAlter)) return 'altered outside mode on'
  if (e.wouldAlter && (e.mode !== 'shadow' || e.altered || e.dispatches || e.outcome !== 'shadow')) return 'shadow that acted'
  if (e.dispatches > 0 && !e.altered) return 'dispatched without a chosen route'
  if (e.outcome === 'arrived' && !(e.altered && e.dispatches > 0)) return 'arrived without a dispatch'
  return null
}

// opts.baseline: { segmentFps, obstacleFps } computed by the harness from the arm's starting network file (baselineOf(checkpointJson, salt)). Prefer it: it does not depend on
// the bot having written its first header, so a lost or truncated first header cannot turn in-arm learning into retained credit.
function assess(text, opts = {}) {
  const p = parse(text)
  const empty = { verdict: 'unknown', why: 'no evidence file', headers: 0, sessions: 0, episodes: 0 }
  if (!p) return empty
  if (!p.headers.length) return { ...empty, why: 'no header (evidence was not on)', malformed: p.malformed }
  const b = opts.baseline
  const arm = b ? { loaded: 'harness', segments: new Set(b.segmentFps || []), obstacles: new Set(b.obstacleFps || []) } : p.headers[0]
  const sessions = new Set(p.headers.map(h => h.session))
  const seen = new Set()
  const n = { opportunities: 0, read: 0, retainedRead: 0, considered: 0, altered: 0, shadow: 0, dispatched: 0, arrived: 0, retainedUsed: 0, retainedArrived: 0, learnedInArmUsed: 0, idWouldMislead: 0, sessionFlagWouldMislead: 0 }
  const noCredit = {}, invalids = {}, outcomes = {}
  for (const e of p.episodes) {
    const why = invalid(e)
    if (why) { invalids[why] = (invalids[why] || 0) + 1; continue }
    const k = e.session + ':' + e.seq
    if (seen.has(k)) { invalids['duplicate episode'] = (invalids['duplicate episode'] || 0) + 1; continue }
    seen.add(k)
    outcomes[e.outcome] = (outcomes[e.outcome] || 0) + 1
    n.opportunities++
    const legs = e.legs.map(l => ({ ...l, armBaseline: arm.segments.has(l.fp) }))
    for (const l of legs) {
      if (!!l.idAtBaseline !== l.armBaseline) n.idWouldMislead++
      if (!!l.atBaseline !== l.armBaseline) n.sessionFlagWouldMislead++
    }
    const retainedLeg = legs.some(l => l.armBaseline)
    const retainedObstacle = !!(e.obstacle && FP.test(e.obstacle.fp) && arm.obstacles.has(e.obstacle.fp))
    if (e.read) { n.read++; if (retainedObstacle || (e.considered && retainedLeg)) n.retainedRead++ }
    if (e.considered) n.considered++
    if (e.wouldAlter) n.shadow++
    if (e.altered) n.altered++
    if (e.dispatches > 0) n.dispatched++
    if (e.outcome === 'arrived') n.arrived++
    let reason = null
    if (!e.read) reason = 'no read'
    else if (!e.altered) reason = 'no change'
    else if (!e.dispatches) reason = 'not dispatched'
    else if (!legs.some(l => l.dispatches)) reason = 'no leg dispatched'
    else if (!legs.some(l => l.armBaseline && l.dispatches)) reason = 'learned in arm'
    if (reason) {
      noCredit[reason] = (noCredit[reason] || 0) + 1
      if (reason === 'learned in arm') n.learnedInArmUsed++
      continue
    }
    n.retainedUsed++
    if (e.outcome === 'arrived') n.retainedArrived++
  }
  const verdict = n.opportunities === 0 ? (Object.keys(invalids).length ? 'invalid' : 'no-opportunity') : n.retainedUsed > 0 ? 'retained-route-used' : 'not-used'
  return { verdict, baselineSource: b ? 'harness' : 'first header', headers: p.headers.length, sessions: sessions.size, armBaseline: { loaded: arm.loaded, segments: arm.segments.size, obstacles: arm.obstacles.size },
    episodes: p.episodes.length, ...n, noCredit, invalid: invalids, outcomes, malformed: p.malformed, truncated: p.truncated }
}

module.exports = { assess, parse, invalid, baselineOf, OUTCOMES }
