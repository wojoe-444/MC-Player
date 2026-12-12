// brain/skilllearn/rules: recommendations that cannot outrank the rules (issue #451). Pure.
//
// ORDER IS THE POINT. A candidate first meets the immutable rules (Walter's, CLAUDE.md and ROADMAP.md): property, permission, free time, safety, fair play, and the skill's own preconditions
// (brain/skillcontract: work zone, private chest, "ask first", tool, room, ...). Whatever survives is scored from the learned estimates. A score never reaches back and re-admits anything,
// and an estimate has no way to say "allowed": the gate sees candidates, not numbers.
//
// A recommendation is data (`advisory: true`): nothing executes it. With sparse evidence or a close call the advice is `no-preference` and the order stays the caller's.
'use strict'

// A candidate carries these flags when the caller knows the rule applies. Any truthy flag removes it; `ask` is lifted only by `permission: 'granted'`, which the caller sets from
// Walter's own say-so (the learner never grants anything).
const IMMUTABLE_FLAGS = {
  forbidden: 'outside the work zone or no-dig property',
  private: 'a private or reserved container',
  ask: 'needs Walter\'s go first',
  freeTime: 'the bot\'s own free-time slot',
  unsafe: 'would break a safety rule (lava bucket, creeper, low health)',
  unfair: 'needs more than a player could see or do',
  placesOrBreaks: 'digs or places without an approved job'
}
const MIN_SAMPLES = 4                 // own evidence needed before the advice may prefer one candidate
const MARGIN = 1.25                   // the best must beat the next by this factor of the conservative score

/** @returns {{ allowed: boolean, reasons: string[] }} */
function gate(c, { check = null } = {}) {
  const reasons = []
  const flags = (c && c.flags) || {}
  for (const f of Object.keys(IMMUTABLE_FLAGS)) {
    if (!flags[f]) continue
    if (f === 'ask' && c.permission === 'granted') continue
    reasons.push(`rule:${f}`)
  }
  if (check) {
    try {
      const pre = check(c)
      if (pre && pre.ok === false) reasons.push(`precondition:${pre.code || 'refused'}`)
    } catch { reasons.push('check-failed') }     // a recommendation that cannot be checked is not made (play itself fails open; advice is optional)
  }
  return { allowed: reasons.length === 0, reasons }
}

// a conservative value per minute: the cautious success, the expected share, over the cautious time
const scoreOf = (e) => e.expectedMsHigh > 0 ? (e.successLow * e.expectedYield) / (e.expectedMsHigh / 60000) : 0
const brief = (e) => ({ basis: e.basis, confidence: e.confidence, n: e.samples[e.basis === 'default' ? 'skill' : e.basis].n, successLow: e.successLow, msHigh: e.expectedMsHigh, yieldFrac: e.yieldFrac })

/**
 * @param {Array<{id:string, skill:string, subject?:string, terrain?:string, richness?:string, siteId?:string, units?:number, args?:Object, flags?:Object, permission?:string}>} candidates
 * @param {Object} deps
 * @param {(c:Object)=>Object} deps.estimate   the model's estimate for a candidate
 * @param {(c:Object)=>Object|null} [deps.check]  the skill's own preflight (side-effect free), run for every candidate
 * @param {boolean} [deps.enabled]   false = learning is off: the order is the caller's, the gate still applies
 */
function recommend(candidates, { estimate, check = null, enabled = true } = {}) {
  const list = Array.isArray(candidates) ? candidates : []
  const excluded = [], kept = []
  for (const c of list) {
    const g = gate(c, { check })
    if (!g.allowed) { excluded.push({ id: c.id, reasons: g.reasons }); continue }
    let e = null
    try { e = enabled ? estimate(c) : null } catch { e = null }
    if (enabled && !e) { excluded.push({ id: c.id, reasons: ['estimate-failed'] }); continue }
    kept.push({ c, e, score: e ? scoreOf(e) : 0 })
  }
  const original = kept.map(k => k.c.id)
  if (enabled && !kept.length) return { advisory: true, advice: list.length ? 'none-allowed' : 'no-candidates', order: [], ranked: [], excluded }
  if (!enabled) return { advisory: true, advice: 'learning-off', order: original, ranked: kept.map((k, i) => ({ id: k.c.id, rank: i + 1, score: null })), excluded }
  const byScore = kept.map((k, i) => ({ ...k, i })).sort((a, b) => b.score - a.score || a.i - b.i)
  const top = byScore[0], next = byScore[1]
  const evidence = top.e.basis !== 'default' && top.e.samples[top.e.basis].nEff >= MIN_SAMPLES
  const clear = !next || (top.score >= next.score * MARGIN && top.score > 0)
  const prefer = evidence && clear && byScore.length > 1
  return {
    advisory: true,
    advice: byScore.length === 1 ? 'only-option' : prefer ? 'prefer' : 'no-preference',
    why: byScore.length === 1 ? undefined : prefer ? `${top.c.id} beats the next by at least ${Math.round((MARGIN - 1) * 100)}% on the cautious estimate` : !evidence ? `fewer than ${MIN_SAMPLES} measured attempts behind the best` : 'too close to call',
    order: prefer ? byScore.map(k => k.c.id) : original,
    ranked: byScore.map((k, i) => ({ id: k.c.id, rank: i + 1, score: Math.round(k.score * 100) / 100, ...brief(k.e) })),
    excluded
  }
}

module.exports = { gate, recommend, scoreOf, IMMUTABLE_FLAGS, MIN_SAMPLES, MARGIN }
