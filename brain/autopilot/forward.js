// brain/autopilot/forward.js: a lightweight forward model for ONE decision: how to get the next raw material of a long goal (issue #455, roadmap #439 R3 Imagination).
// Pure: no bot, no files, no clock of its own (facts.now), no randomness. docs/FORWARD-MODEL.md is the long version.
//
// The question: pursue.js needs `need` more of an ore item. What are the ways, what would each cost, and is any of them better than what pursue does today?
//   retrieve  take it from a container the world memory says holds it (and that the bot may take from)
//   revisit   walk back to a mine the world memory remembers and take what is left
//   branch    start a new tunnel at the ore's depth: what pursue.js has always done (the DEFAULT)
//   defer     do nothing now (cooldown) because nothing is worth it, or nothing fits the time that is left
// Up to two of the first three may be chained (horizon 2): "revisit the small vein, then branch for the rest".
//
// ORDER IS THE POINT, as in brain/skilllearn/rules.js:
//   1. SCREEN   every candidate meets the rules first: forbidden / ask-first / unsafe (a recorded lava or death at the site) / a site cooling after an empty or failed visit / the
//               skill's own side-effect-free preflight / a site seen empty or never seen. A candidate that fails is NOT priced and NOT ranked; it is listed with its reasons.
//   2. PRICE    only survivors get an estimate, from what the other modules measured: S.learn (skill cost, reliability, yield), the travel network (verified routes), the world memory
//               (walked legs, how sure it is the ore is still there). Pricing is bounded (maxEvals estimates, at most maxSites + maxStocks + 1 candidates).
//   3. FIT      a priced candidate that cannot finish inside the time that is left (cautious time + a return margin) or would spend a reserve (food, torches, a bag slot) is removed.
//   4. RANK     survivors, and chains of at most two of them, are ranked by CAUTIOUS units per minute (the low end of each estimate), never the mean.
// A score never re-admits what a rule removed: the screen has no number in it.
//
// AUTONOMY AND THE DEFAULT. The default is what pursue.js would do anyway (branch). The model only moves the bot off it when the winner (a) rests on measured evidence (a site that is
// not stale, an estimate that is not the bare default) and (b) beats the default by MARGIN on the cautious score; otherwise the advice is `no-preference` and the default runs. If the
// default itself does not fit (the deadline, a reserve), the best survivor runs, or `defer` when nothing is worth the time. Nothing here moves the bot, grants a permission or lifts a rule.
'use strict'
const rules = require('../skilllearn/rules')
const { createModel } = require('../skilllearn/model')
const { richnessOf, bucket } = require('../skilllearn/adapt')

const LIMITS = Object.freeze({ maxInput: 12, maxSites: 3, maxStocks: 2, topFirst: 4, maxPlans: 24, maxEvals: 48, why: 280 })
const CFG = Object.freeze({
  margin: 1.25,              // the winner must beat the default's cautious score by this factor to move the bot off it
  minScore: 0.1,             // cautious units per minute below which nothing is worth the time (defer)
  minBelief: 0.35,           // below this the memory itself says "look again": a lead, not evidence (the world memory's own stale line)
  returnMarginMs: 45000,     // the time kept in hand after the cautious end of a plan
  foodMsPerPoint: 180000,    // food spent per minute of work: one point in three minutes (generous)
  foodFloor: 6,              // pursue's own need(): it does not start below 6 food points
  torchFloor: 4,             // the tunnel stops below 4 torches (pursue.js tunnel stop)
  torchesPerBranch: 8,       // a 48-block tunnel with a torch every 6 blocks
  guessMsPerBlock: 400, guessP: 0.85, guessPLow: 0.55,
  maxProbes: 1,              // a remembered mine nothing has measured yet may be visited ONCE on belief alone, to find out (the only way a record of it can start)
  probeBelief: 0.7,          // ... when the memory is sure of it,
  probeMaxMs: 180000         // ... and the cautious trip is short (3 minutes)
})
const TERRAINS = ['unknown', 'level', 'sloped', 'steep']
const CONF_RANK = { none: 0, low: 1, medium: 2, high: 3 }
// the kinds of hazard that make a remembered site unsafe to walk to (the travel network's own list, brain/nav/travel/plan.js HAZARD_KIND)
const HAZARD_KIND = /lava|fire|magma|cactus|death|mob:|void|drop/

const num = (x) => typeof x === 'number' && Number.isFinite(x)
const clamp01 = (x) => Math.max(0, Math.min(1, x))
const r2 = (x) => Math.round(x * 100) / 100
const r1 = (x) => Math.round(x * 10) / 10
const dist3 = (a, b) => Math.hypot(a.x - b.x, (a.y - b.y) * 0.5, a.z - b.z)
const cut = (s, n) => { s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s }
const posOk = (p) => !!p && num(p.x) && num(p.y) && num(p.z)
const posStr = (p) => `(${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)})`

/**
 * @param {Object} facts   see the header of forwards.js (the runtime builds it) or test/forward.core.test.js (fixtures)
 * @param {Object} deps
 * @param {(q:Object)=>Object|null} [deps.estimate]   S.learn.estimate: { skill, subject, terrain, richness, siteId, units } -> the learner's estimate. Missing = the conservative defaults.
 * @param {(a:Object)=>{ok:boolean, reasons?:string[]}} [deps.preflight]  the skill's own side-effect-free check for a candidate action
 * @param {(a:Object)=>boolean} [deps.permits]        true when Walter has granted what an `ask` access needs (nothing in this repo grants it today)
 * @param {(a:{x,y,z}, b:{x,y,z})=>Object|null} [deps.hop]   the walk from one site to the next, in the shape of a travel source
 * @param {Object} [cfg]
 */
function decide(facts, deps = {}, cfgIn = {}) {
  const cfg = { ...CFG, ...cfgIn }
  const need = Math.max(1, Math.round(num(facts.need) ? facts.need : 1))
  const now = num(facts.now) ? facts.now : 0
  const budget = { evals: 0, maxEvals: LIMITS.maxEvals, actions: 0, plans: 0, inputCut: 0, truncated: false }
  const eliminated = []
  const out = (extra) => ({ v: 1, item: facts.item || null, need, budget, eliminated, ...extra })
  if (!posOk(facts.here)) return out({ advice: 'no-facts', choice: null, why: 'no position to plan from', ranked: [] })

  // ------------------------------------------------------------ estimates (bounded, cached)
  let fallbackModel = null
  const fallback = (q) => { fallbackModel = fallbackModel || createModel({ now: () => now }); return fallbackModel.estimate(q) }
  const cache = new Map()
  const est = (q) => {
    const k = JSON.stringify([q.skill, q.subject, q.terrain, q.richness, q.siteId, q.units])
    if (cache.has(k)) return cache.get(k)
    if (budget.evals >= LIMITS.maxEvals) { budget.truncated = true; return null }
    budget.evals++
    let e = null
    try { e = deps.estimate ? deps.estimate(q) : null } catch { e = null }
    if (!e) { try { e = fallback(q) } catch { e = null } }
    cache.set(k, e)
    return e
  }
  const ctxLevel = (e) => Math.max(e.samples.context.nEff, e.samples.site.nEff)
  // terrain is coarse and not known for a remembered place: ask about each and keep the one the learner has the most evidence for (ties: unknown)
  const estBest = (q) => {
    let best = null
    for (const terrain of TERRAINS) {
      const e = est({ ...q, terrain }); if (!e) break
      if (!best || ctxLevel(e) > ctxLevel(best)) best = e
    }
    return best
  }
  const workOf = (e) => ({
    ms: e.expectedMs, msHigh: e.expectedMsHigh, perUnitMs: e.msPerUnit, perUnitHigh: e.msHigh, yf: e.yieldFrac, yfLow: e.yieldFracLow, p: e.successProb, pLow: e.successLow,
    conf: e.confidence, basis: e.basis, n: e.samples[e.basis === 'default' ? 'skill' : e.basis] ? e.samples[e.basis === 'default' ? 'skill' : e.basis].n : 0
  })

  // a walk: a verified route beats a walked leg beats the learner's walking estimate beats a guess from distance (each says which it was)
  function trip(src, from, to) {
    const dist = posOk(from) && posOk(to) ? dist3(from, to) : null
    if (src && src.route && num(src.route.ticks) && src.route.ticks > 0) {
      const rel = clamp01(num(src.route.reliability) ? src.route.reliability : 0.9)
      return { ms: src.route.ticks * 50, msHigh: (num(src.route.worst) ? src.route.worst : src.route.ticks * 1.25) * 50, p: rel, pLow: rel * 0.95, basis: 'verified-route', conf: 'high' }
    }
    const t = src && src.travel
    if (t && t.known && num(t.secs) && t.secs >= 0) {
      const sr = clamp01(num(t.successRate) ? t.successRate : 1), many = (t.samples || 0) >= 3
      const hi = Array.isArray(t.range) && num(t.range[1]) ? Math.max(t.range[1], t.secs * 1.25) : t.secs * 1.5
      return { ms: t.secs * 1000, msHigh: hi * 1000, p: sr, pLow: sr * (many ? 0.9 : 0.8), basis: t.basis || 'walked', conf: many ? 'medium' : 'low', stale: !!t.stale }
    }
    if (dist != null && dist >= 3) {
      const e = est({ skill: 'goto', subject: 'any', terrain: 'unknown', richness: 'unknown', units: Math.round(dist) })
      if (e && e.basis !== 'default') return { ms: e.expectedMs, msHigh: e.expectedMsHigh, p: e.successProb, pLow: e.successLow, basis: 'learned-walk', conf: e.confidence }
    }
    const secs = t && num(t.secs) ? t.secs : dist != null ? walkGuessMs(dist, cfg) / 1000 : 60
    return { ms: secs * 1000, msHigh: secs * 2000, p: cfg.guessP, pLow: cfg.guessPLow, basis: 'straight-line-guess', conf: 'none' }
  }
  const noTrip = { ms: 0, msHigh: 0, p: 1, pLow: 1, basis: 'none', conf: 'high' }

  // ------------------------------------------------------------ 1. SCREEN: the rules, before any number
  const raw = []
  const add = (kind, s) => { if (raw.length < LIMITS.maxInput * 2) raw.push({ id: `${kind}:${s.key}`, kind, site: s }) }
  const cutIn = (a) => { const l = Array.isArray(a) ? a : []; budget.inputCut += Math.max(0, l.length - LIMITS.maxInput); return l.slice(0, LIMITS.maxInput) }
  for (const s of cutIn(facts.sites)) if (s) add('revisit', s)
  for (const s of cutIn(facts.stocks)) if (s) add('retrieve', s)
  const survivors = []
  for (const a of raw) {
    const s = a.site, why = []
    if (!posOk(s.pos)) { eliminated.push({ id: a.id, kind: a.kind, stage: 'screen', reasons: ['no-position'] }); continue }
    if (['depleted', 'forbidden', 'expired'].includes(s.status)) why.push(`status:${s.status}`)
    else if (!['available', 'stale', 'unloaded'].includes(s.status)) why.push(`status:${s.status || 'unknown'}`)
    // the rule flags go through the same gate the learner's recommendations use
    const flags = {}
    if (s.access && s.access.mode === 'forbidden') flags.forbidden = true
    if (s.access && s.access.mode === 'ask') flags.ask = true
    if (s.hazard && HAZARD_KIND.test(String(s.hazard))) flags.unsafe = true
    const permission = flags.ask && deps.permits && safe(() => deps.permits(a)) === true ? 'granted' : undefined
    const g = rules.gate({ id: a.id, flags, permission })
    for (const r of g.reasons) why.push(r + (r === 'rule:unsafe' && s.hazard ? ` (${s.hazard})` : r === 'rule:ask' && s.access && s.access.reason ? ` (${s.access.reason})` : ''))
    if (num(s.coolUntil) && s.coolUntil > now && !(num(s.lastSeenAt) && num(s.failedAt) && s.lastSeenAt > s.failedAt)) why.push(`cooling:${cut(s.coolWhy || 'an empty or failed visit', 60)}`)
    if (a.kind === 'retrieve' && !(num(s.count) && s.count >= 1)) why.push('nothing-held')
    if (a.kind === 'retrieve' && facts.reserve && num(facts.reserve.freeSlots) && facts.reserve.freeSlots < 2) why.push('no-room')
    if (a.kind === 'revisit' && facts.reserve && num(facts.reserve.freeSlots) && facts.reserve.freeSlots < 2) why.push('no-room')
    if (!why.length && deps.preflight) {
      const p = safe(() => deps.preflight(a), { ok: false, reasons: ['check-failed'] })
      if (p && p.ok === false) for (const r of (p.reasons && p.reasons.length ? p.reasons : ['precondition:refused'])) why.push(r)
    }
    if (why.length) eliminated.push({ id: a.id, kind: a.kind, stage: 'screen', reasons: why }); else survivors.push(a)
  }
  // the default (branch) is screened too: pursue's own gates stay in pursue.js, so what arrives here is "it would run"; the facts may still say it cannot
  const dflt = facts.branch && facts.branch.available !== false ? { id: 'branch', kind: 'branch' } : null
  if (!dflt) eliminated.push({ id: 'branch', kind: 'branch', stage: 'screen', reasons: [facts.branch && facts.branch.why ? cut(facts.branch.why, 80) : 'not-available'] })

  // bounded: the nearest survivors of each kind (the rest are listed, not forgotten)
  const nearest = (kind, max) => {
    const all = survivors.filter(a => a.kind === kind).sort((a, b) => dist3(facts.here, a.site.pos) - dist3(facts.here, b.site.pos))
    for (const a of all.slice(max)) eliminated.push({ id: a.id, kind, stage: 'budget', reasons: [`beyond-the-${max}-nearest`] })
    return all.slice(0, max)
  }
  const kept = [...nearest('retrieve', LIMITS.maxStocks), ...nearest('revisit', LIMITS.maxSites)]
  if (dflt) kept.push(dflt)
  budget.actions = kept.length

  // ------------------------------------------------------------ 2. PRICE the survivors
  const priced = []
  for (const a of kept) {
    const p = price(a)
    if (!p) { eliminated.push({ id: a.id, kind: a.kind, stage: 'budget', reasons: ['estimate-budget'] }); continue }
    priced.push(p)
  }
  function price(a) {
    if (a.kind === 'branch') {
      const b = facts.branch || {}
      // The learner does not see a tunnel (skill contract: gather only, with the ore in view), and what it learned about gathering visible veins says nothing about FINDING one. So the branch
      // is priced from the learner's conservative default for gather, then corrected by this planner's own measured track record of branches (the ledger's ratios), never by a vein's record.
      let e = null; try { e = fallback({ skill: 'gather', subject: facts.subject || 'any', terrain: 'unknown', richness: 'unknown', units: need }) } catch { e = null }
      if (!e) return null
      const w = workOf(e), bias = facts.bias && facts.bias.branch && facts.bias.branch.n >= 2 ? facts.bias.branch : null
      // a measured track record of this planner's own branch forecasts (ratios actual / forecast), shrunk and bounded; the learner does not see the tunnel, so this is the only place it is learned
      const k = bias && num(bias.ms) ? Math.max(0.5, Math.min(4, bias.ms)) : 1, y = bias && num(bias.yield) ? Math.max(0.25, Math.min(1.5, bias.yield)) : 1
      const over = num(b.overheadMs) ? b.overheadMs : 0, back = num(b.returnMs) ? b.returnMs : 0
      const yf = clamp01(w.yf * y), yfLow = Math.min(yf, clamp01(w.yfLow * y))
      return finishAction({ ...a, ask: need, legs: { out: { ...noTrip, ms: over, msHigh: over * 1.25, basis: 'descent' }, work: { ...w, ms: w.ms * k, msHigh: w.msHigh * k, yf, yfLow }, back: { ...noTrip, ms: back, msHigh: back * 1.25 } }, pFound: 1, pFoundLow: 1, torches: facts.branch && num(facts.branch.torches) ? facts.branch.torches : cfg.torchesPerBranch, bias: bias ? { n: bias.n, ms: r2(k), yield: r2(y) } : null })
    }
    const s = a.site
    const out = trip(s, facts.here, s.pos)
    const back = facts.home && posOk(facts.home) ? trip(s.back ? { travel: s.back.travel, route: s.back.route } : s, s.pos, facts.home) : out
    if (a.kind === 'retrieve') {
      const ask = Math.min(need, Math.max(1, Math.floor(s.count)))
      const e = est({ skill: 'fetch', subject: facts.item || 'any', terrain: 'unknown', richness: 'unknown', units: 1 }); if (!e) return null
      const w = workOf(e), pF = clamp01(num(s.conf) ? s.conf : 0.5)
      // a fetch takes the whole stack in one call: time per call, yield share of what was asked
      return finishAction({ ...a, ask, legs: { out, work: w, back }, pFound: pF, pFoundLow: pF * pF, torches: 0 })
    }
    const ask = Math.min(need, Math.max(1, Math.floor(s.observed || 1)))
    const richness = richnessOf(s.observed || 0), siteId = bucket([s.pos.x, s.pos.y, s.pos.z]) || undefined
    const e = estBest({ skill: 'gather', subject: facts.subject || 'any', richness, siteId, units: ask }); if (!e) return null
    const w = workOf(e), pF = clamp01(num(s.conf) ? s.conf : 0.5)
    return finishAction({ ...a, ask, legs: { out, work: w, back }, pFound: pF, pFoundLow: pF * pF, torches: 0, belief: { conf: r2(pF), status: s.status, ageMin: num(s.ageMs) ? Math.round(s.ageMs / 60000) : null, observed: s.observed } })
  }
  function finishAction(x) {
    const { out, work, back } = x.legs
    const units = out.p * x.pFound * work.yf * x.ask
    const unitsLow = out.pLow * x.pFoundLow * work.yfLow * x.ask
    const ms = out.ms + work.ms + back.ms, msHigh = out.msHigh + work.msHigh + back.msHigh
    const conf = minConf([work.conf, out.conf, x.kind === 'branch' ? work.conf : (x.pFound >= 0.7 ? 'high' : x.pFound >= cfg.minBelief ? 'medium' : 'low')])
    return { ...x, units, unitsLow: Math.min(unitsLow, units), ms, msHigh, p: out.p * x.pFound * work.p, pLow: out.pLow * x.pFoundLow * work.pLow, conf, basis: work.basis, workN: work.n, tripBasis: out.basis }
  }

  // ------------------------------------------------------------ 3. FIT: the time that is left and the reserves
  const fit = []
  const deadline = num(facts.deadlineMs) ? facts.deadlineMs : null
  const res = facts.reserve || {}
  const reasonsFit = (c) => {
    const why = []
    if (deadline != null && c.msHigh + cfg.returnMarginMs > deadline) why.push(`deadline: cautious ${r1(c.msHigh / 60000)} min + margin > ${r1(deadline / 60000)} min left`)
    if (num(res.food) && res.food - c.msHigh / cfg.foodMsPerPoint < (num(res.foodFloor) ? res.foodFloor : cfg.foodFloor)) why.push(`reserve:food (${res.food} points, floor ${num(res.foodFloor) ? res.foodFloor : cfg.foodFloor})`)
    if (c.torches && num(res.torches) && res.torches - c.torches < (num(res.torchFloor) ? res.torchFloor : cfg.torchFloor)) why.push(`reserve:torches (${res.torches} - ${c.torches} < ${num(res.torchFloor) ? res.torchFloor : cfg.torchFloor})`)
    return why
  }
  for (const c of priced) {
    const why = reasonsFit(c)
    if (why.length) eliminated.push({ id: c.id, kind: c.kind, stage: 'fit', reasons: why, estimate: brief(c) }); else fit.push(c)
  }

  // ------------------------------------------------------------ 4. RANK singles and chains of two, by the cautious score
  const scoreOf = (p) => p.msHigh > 0 ? Math.min(p.unitsLow, need) / (p.msHigh / 60000) : 0
  const plans = fit.map(c => planOf([c]))
  function planOf(list) {
    const first = list[0]
    if (list.length === 1) return { ids: [first.id], list, units: Math.min(first.units, need), unitsLow: Math.min(first.unitsLow, need), ms: first.ms, msHigh: first.msHigh, p: first.p, pLow: first.pLow, conf: first.conf, ask: first.ask }
    const a = first, b = list[1]
    const left = Math.max(1, need - Math.min(a.units, need)), k = Math.min(1, left / b.ask)
    const hopSrc = b.kind !== 'branch' && deps.hop ? safe(() => deps.hop(a.site.pos, b.site.pos)) : null
    const hop = b.kind === 'branch' ? { ...noTrip, ms: b.legs.out.ms, msHigh: b.legs.out.msHigh } : trip(hopSrc ? { travel: hopSrc } : null, a.site.pos, b.site.pos)
    const ms = a.legs.out.ms + a.legs.work.ms + hop.ms + b.legs.work.ms * k + b.legs.back.ms
    const msHigh = a.legs.out.msHigh + a.legs.work.msHigh + hop.msHigh + b.legs.work.msHigh * k + b.legs.back.msHigh
    const uB = b.units * k * a.legs.out.p * hop.p, uBLow = b.unitsLow * k * a.legs.out.pLow * hop.pLow
    return { ids: [a.id, b.id], list, units: Math.min(need, a.units + uB), unitsLow: Math.min(need, a.unitsLow + uBLow), ms, msHigh, p: a.p * b.p, pLow: a.pLow * b.pLow, conf: minConf([a.conf, b.conf]), ask: need, hop: { ms: Math.round(hop.ms), basis: hop.basis }, torches: b.torches || 0 }
  }
  // chains: the first of two is a retrieve or a revisit (a branch is a long tunnel: nothing is planned after it); only from the best few singles, only where one does not already cover the need
  const singles = plans.filter(p => scoreOf(p) > 0).sort((x, y) => scoreOf(y) - scoreOf(x))
  const chains = []
  for (const A of singles.slice(0, LIMITS.topFirst)) {
    const a = A.list[0]
    if (a.kind === 'branch' || a.units >= need) continue
    for (const B of singles.slice(0, LIMITS.topFirst + 1)) {
      const b = B.list[0]
      if (b === a || (chains.length + plans.length) >= LIMITS.maxPlans) continue
      const ch = planOf([a, b])
      // a chain must still fit and must beat running its first leg alone, else it is only a longer way to the same thing
      if (reasonsFit({ msHigh: ch.msHigh, torches: ch.torches }).length) { eliminated.push({ id: ch.ids.join(' > '), kind: 'chain', stage: 'fit', reasons: reasonsFit({ msHigh: ch.msHigh, torches: ch.torches }) }); continue }
      if (scoreOf(ch) > scoreOf(A)) chains.push(ch)
    }
  }
  const all = [...plans, ...chains].slice(0, LIMITS.maxPlans)
  budget.plans = all.length
  const ranked = all.map((p, i) => ({ p, i, s: scoreOf(p) })).sort((x, y) => y.s - x.s || x.i - y.i)
  const rankedOut = ranked.slice(0, 6).map((r, i) => ({ rank: i + 1, id: r.p.ids.join(' > '), score: r2(r.s), ...briefPlan(r.p) }))
  const defaultRow = ranked.find(r => r.p.ids.length === 1 && r.p.ids[0] === 'branch') || null

  // ------------------------------------------------------------ the verdict
  const decision = (choice, advice, why, extra = {}) => {
    const chosen = choice && choice.p
    const forecast = chosen ? forecastOf(chosen) : { id: 'defer', kind: 'defer', units: 0, unitsLow: 0, ms: 0, msHigh: 0, p: 1, ask: 0 }
    const text = cut(why, LIMITS.why)
    return out({
      advice, changed: advice === 'change' || advice === 'default-unfit' || advice === 'defer',
      choice: chosen ? { id: chosen.ids.join(' > '), kind: chosen.list[0].kind, plan: chosen.ids, ask: chosen.ask } : { id: 'defer', kind: 'defer', plan: ['defer'], ask: 0 },
      default: { id: 'branch', fits: !!defaultRow, score: defaultRow ? r2(defaultRow.s) : null },
      why: text, forecast, next: chosen ? actionForecast(chosen.list[0]) : null, defaultForecast: defaultRow ? actionForecast(defaultRow.p.list[0]) : null, ranked: rankedOut, ...extra
    })
  }
  const nothing = !ranked.length || ranked[0].s < cfg.minScore
  // "nothing is worth the time" is a verdict about the DEFAULT too, so it needs the same footing as any other move off it: the tunnel has a measured track record (the ledger), or it does not fit
  // at all. Without a record the conservative defaults make every score small, and deferring on them would stop the bot exploring, which is how a record gets made.
  const trackRecord = !!(facts.bias && facts.bias.branch && facts.bias.branch.n >= 2)
  if (nothing && ranked.length && defaultRow && !trackRecord) return decision(defaultRow, 'default', `branch stays: the best is only ${r2(ranked[0].s)} units/min, under ${cfg.minScore}, but every number is a default and the tunnel has no track record yet (${explain(defaultRow.p)})`, { tradeoff: null })
  if (nothing) {
    const dl = eliminated.filter(e => e.stage === 'fit' && e.reasons.some(r => /^deadline/.test(r))).length
    const why = !ranked.length ? (dl ? `defer: ${dl} candidate(s) cannot finish inside the ${r1((deadline || 0) / 60000)} min left` : 'defer: no candidate survives the rules and the reserves') : `defer: the best is ${r2(ranked[0].s)} units/min, under ${cfg.minScore} (${ranked[0].p.ids.join(' > ')})`
    return decision(null, 'defer', why, { tradeoff: null })
  }
  const best = ranked[0]
  if (!defaultRow) return decision(best, 'default-unfit', `${best.p.ids.join(' > ')}: ${explain(best.p)}; the default branch does not fit (${(eliminated.find(e => e.id === 'branch') || { reasons: ['not available'] }).reasons.join('; ')})`, { tradeoff: tradeoff(best, null) })
  if (best === defaultRow) return decision(best, 'default', `branch stays: ${explain(best.p)}${ranked[1] ? `; next ${ranked[1].p.ids.join(' > ')} ${r2(ranked[1].s)} units/min` : ''}`, { tradeoff: null })
  // a challenger: evidence first, then the margin
  const evidence = evidenceOf(best.p)
  if (!evidence.ok) return decision(defaultRow, 'no-preference', `branch kept: ${best.p.ids.join(' > ')} scores ${r2(best.s)} vs ${r2(defaultRow.s)} but ${evidence.why}`, { tradeoff: tradeoff(best, defaultRow), challenger: best.p.ids.join(' > ') })
  if (best.s < defaultRow.s * cfg.margin) return decision(defaultRow, 'no-preference', `branch kept: ${best.p.ids.join(' > ')} ${r2(best.s)} vs ${r2(defaultRow.s)} units/min is under the ${Math.round((cfg.margin - 1) * 100)}% margin`, { tradeoff: tradeoff(best, defaultRow), challenger: best.p.ids.join(' > ') })
  return decision(best, 'change', `${best.p.ids.join(' > ')} over branch: ${r2(best.s)} vs ${r2(defaultRow.s)} cautious units/min; ${explain(best.p)} against ${explain(defaultRow.p)}`, { tradeoff: tradeoff(best, defaultRow) })

  // ------------------------------------------------------------ explanations (numbers, not adjectives)
  // a challenger rests on measurement, not on defaults: the remembered ore is believed (not a stale lead) AND at least the walk or the work has been measured
  function evidenceOf(p) {
    for (const c of p.list) {
      if (c.kind === 'branch') continue
      if (!(num(c.pFound) && c.pFound >= cfg.minBelief)) return { ok: false, why: `${c.id} is a lead, not evidence (belief ${r2(c.pFound)} < ${cfg.minBelief}: look again first)` }
      const measuredTrip = ['verified-route', 'walked', 'walked-reverse', 'learned-walk'].includes(c.legs.out.basis), measuredWork = c.legs.work.basis !== 'default'
      // nothing measured: one short, well-believed first visit is allowed, because without it no measurement of this place could ever begin (a probe; the ledger counts it)
      c.probe = !measuredTrip && !measuredWork && (c.site.probes || 0) < cfg.maxProbes && c.pFound >= cfg.probeBelief && c.legs.out.msHigh + c.legs.back.msHigh <= cfg.probeMaxMs
      if (!measuredTrip && !measuredWork && !c.probe) return { ok: false, why: `nothing about ${c.id} is measured yet (the walk is a guess and the skill estimate is the default)` }
    }
    return { ok: true }
  }
  function explain(p) { return `${r1(p.units)} units (cautious ${r1(p.unitsLow)}) in ${r1(p.ms / 60000)} min (cautious ${r1(p.msHigh / 60000)}), p ${r2(p.p)} (cautious ${r2(p.pLow)}), ${p.conf} confidence` }
  function tradeoff(win, other) {
    const w = briefPlan(win.p), o = other ? briefPlan(other.p) : null
    const t = { winner: { id: win.p.ids.join(' > '), score: r2(win.s), ...w }, against: o ? { id: other.p.ids.join(' > '), score: r2(other.s), ...o } : null }
    if (o) {
      const dUnits = w.unitsLow / Math.max(0.01, o.unitsLow), dTime = o.msHigh / Math.max(1, w.msHigh)
      t.deciding = dTime >= dUnits ? (dTime > 1.15 ? 'time' : 'yield') : (dUnits > 1.15 ? 'yield' : 'time')
      t.deltas = { unitsLowRatio: r2(dUnits), cautiousTimeRatio: r2(dTime) }
    }
    return t
  }
  function briefPlan(p) { return { units: r2(p.units), unitsLow: r2(p.unitsLow), min: r1(p.ms / 60000), minHigh: r1(p.msHigh / 60000), p: r2(p.p), pLow: r2(p.pLow), confidence: p.conf, ask: p.ask } }
  function brief(c) { return { units: r2(c.units), unitsLow: r2(c.unitsLow), min: r1(c.ms / 60000), minHigh: r1(c.msHigh / 60000), p: r2(c.p), pLow: r2(c.pLow), confidence: c.conf } }
  // the forecast of ONE action (the first leg of a plan: pursue.js runs one leg, then plans again from what it finds): this is what an outcome is compared with
  function actionForecast(c) {
    return { id: c.id, kind: c.kind, probe: !!c.probe, plan: [c.id], ask: Math.round(c.ask), units: r2(c.units), unitsLow: r2(c.unitsLow), ms: Math.round(c.ms), msHigh: Math.round(c.msHigh), p: r2(c.p), pLow: r2(c.pLow), confidence: c.conf, basis: c.basis, trip: c.tripBasis || null, belief: c.belief || null, bias: c.bias || null, site: c.site ? { key: c.site.key, pos: c.site.pos } : null }
  }
  function forecastOf(p) {
    const lead = p.list[0]
    return {
      id: p.ids.join(' > '), kind: lead.kind, plan: p.ids, ask: Math.round(p.ask), units: r2(p.units), unitsLow: r2(p.unitsLow), ms: Math.round(p.ms), msHigh: Math.round(p.msHigh), p: r2(p.p), pLow: r2(p.pLow),
      confidence: p.conf, basis: lead.basis, trip: lead.tripBasis || null, belief: lead.belief || null, bias: lead.bias || null, site: lead.site ? { key: lead.site.key, pos: lead.site.pos } : null,
      sites: p.list.filter(c => c.site).map(c => ({ key: c.site.key, pos: c.site.pos, kind: c.kind }))
    }
  }
}

function safe(f, d) { try { return f() } catch { return d === undefined ? null : d } }
function minConf(list) { let m = 'high'; for (const c of list) if (CONF_RANK[c] < CONF_RANK[m]) m = c; return m }

function walkGuessMs(distance, cfg = CFG) { return distance * cfg.guessMsPerBlock }

module.exports = { walkGuessMs, decide, LIMITS, CFG, HAZARD_KIND, TERRAINS }
