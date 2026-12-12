// brain/skilllearn/model: what the bot has learned about its own skills (issue #451, roadmap #439, R2 Experience). Pure: no bot, no files, an injected clock.
//
// WHAT IT LEARNS, per skill and per context, from attempts the skill contract (#443) measured:
//   successProb   how often the attempt really reached its prediction (status 'success', read from the world)
//   msPerUnit     how long it took, per unit of work (a block walked, an item asked for)
//   yieldFrac     what share of the asked amount the world showed afterwards
//   yieldPerMin   measured gain per minute of work (interrupted attempts count here: a rate survives being cut short)
//
// HOW IT STAYS HONEST
//   * Contexts nest: skill  >  subject (iron_ore)  >  context (subject x terrain x how rich the site is)  >  site (one place under that condition). An estimate starts from a CONSERVATIVE
//     DEFAULT and is pulled toward each level's own evidence in proportion to how much of it there is (a shrinkage of at most K_SHRINK pseudo-attempts), so a context with no data answers
//     with its parent's numbers and says so (`basis`, `samples`), and one lucky attempt cannot make anything look certain. Each level contributes only the evidence its child does not
//     already hold (parent minus child), so one attempt is never counted at three levels.
//   * `successLow` / `msHigh` are the cautious ends of the estimate (about the 10th / 90th percentile). Recommendations use them, not the mean.
//   * Evidence decays by half-life of the injected clock, so an old mine does not outvote this week; `samples.nEff` is the decayed count, `n` the raw one.
//   * Only measured attempts teach it (verified: 'checked', ran: true). Rejections (nothing was attempted), unmeasured outcomes and calls that were blocked by something other than
//     the skill (a full bag, a missing tool) are COUNTED but never move reliability. Interrupted attempts are never a failure and never a success; their measured gain still counts toward the rate.
//   * Every attempt is first predicted from what was known BEFORE it, and the error is kept (`error`): Brier score of the success estimate (against the default's own, for comparison),
//     relative error of the time, absolute error of the yield share.
//   * A site never visited answers from its context. The same place on different ground (or at another richness) is a different site node, so what it learned under the old conditions
//     is not applied to the new ones; siteChanged() cuts a place's evidence to a quarter when something is known to have changed there (terraformed, mined out, built over).
// Nothing here decides anything. It answers questions; brain/skilllearn/rules.js is the only thing that ranks, and only after the immutable rules have removed what may not be done.
'use strict'
const S = require('./stats')

const DAY = 86400000
const Z = 1.28                       // ~ 90% one-sided
const K0 = 3                         // pseudo-attempts behind a default: low, so a few real attempts outweigh it
const K_SHRINK = 4                   // the most a parent level may weigh against a child's own evidence
const K_RATE_MIN = 3                 // same, in minutes of work, for the rate
const SITE_CHANGE = 0.25             // share of a place's own evidence kept once it is known to have changed
const MAX_NODES = 400
const MAX_MS = 30 * 60000
const MAX_RESETS = 20

// Conservative defaults: slower and less reliable than a good day, used only until evidence replaces them. ms is per unit (per block walked, per item asked for, per call for store/fetch).
const DEFAULTS = {
  goto: { p: 0.75, ms: 600, yf: 0.7, cv: 0.6 },
  gather: { p: 0.5, ms: 25000, yf: 0.6, cv: 0.6 },
  craft: { p: 0.8, ms: 2500, yf: 0.8, cv: 0.6 },
  smelt: { p: 0.7, ms: 12000, yf: 0.7, cv: 0.6 },
  store: { p: 0.8, ms: 6000, yf: 0.7, cv: 0.6 },
  fetch: { p: 0.7, ms: 6000, yf: 0.6, cv: 0.6 }
}
const FALLBACK = { p: 0.5, ms: 20000, yf: 0.5, cv: 0.6 }

// causes that say "something other than the skill stopped it" (the precondition no longer held). They are not evidence about the skill.
const BLOCKED = new Set(['no-room', 'missing-tool', 'missing-ingredient', 'no-fuel', 'no-station', 'forbidden', 'bad-args', 'no-body'])

const COUNTERS = ['recorded', 'rejected', 'unverified', 'ignored', 'interrupted', 'blocked', 'refused', 'trivial']
const LEVELS = ['skill', 'subject', 'context', 'site']

const clean = (x, d = 'unknown') => { const s = String(x == null || x === '' ? d : x).replace(/[|\s]+/g, '_').slice(0, 48); return s || d }

function blankNode() {
  return { n: 0, t0: 0, t: 0, ok: S.stat(), ms: S.stat(), yf: S.stat(), gain: 0, min: 0, interrupted: 0, blocked: 0, err: { brier: S.stat(), base: S.stat(), time: S.stat(), yf: S.stat() }, changes: 0 }
}
function cleanNode(j) {
  const b = blankNode()
  if (!j || typeof j !== 'object') return b
  const n = (x) => S.num(x) && x >= 0 ? x : 0
  b.n = n(j.n); b.t0 = n(j.t0); b.t = n(j.t); b.gain = n(j.gain); b.min = n(j.min); b.interrupted = n(j.interrupted); b.blocked = n(j.blocked); b.changes = n(j.changes)
  b.ok = S.cleanStat(j.ok); b.ms = S.cleanStat(j.ms); b.yf = S.cleanStat(j.yf)
  const e = j.err || {}; b.err = { brier: S.cleanStat(e.brier), base: S.cleanStat(e.base), time: S.cleanStat(e.time), yf: S.cleanStat(e.yf) }
  return b
}
function decayNode(node, f) {
  if (!(f < 1)) return node
  S.decayStat(node.ok, f); S.decayStat(node.ms, f); S.decayStat(node.yf, f)
  node.gain *= f; node.min *= f
  for (const k of Object.keys(node.err)) S.decayStat(node.err[k], f)
  return node
}
function copyNode(n) {
  return { ...n, ok: S.copyStat(n.ok), ms: S.copyStat(n.ms), yf: S.copyStat(n.yf), err: { brier: S.copyStat(n.err.brier), base: S.copyStat(n.err.base), time: S.copyStat(n.err.time), yf: S.copyStat(n.err.yf) } }
}

function keysOf(a) {
  const skill = clean(a.skill), subject = clean(a.subject, 'any'), terrain = clean(a.terrain), richness = clean(a.richness)
  return {
    skill: `s|${skill}`,
    subject: `u|${skill}|${subject}`,
    context: `c|${skill}|${subject}|${terrain}|${richness}`,
    site: a.siteId ? `x|${skill}|${subject}|${clean(a.dim, 'overworld')}|${clean(a.siteId)}|${terrain}|${richness}` : null       // a place under one condition: nested in the context, so evidence is never counted twice
  }
}

/**
 * @param {Object} o
 * @param {()=>number} [o.now]
 * @param {number} [o.halfLifeMs]   evidence halves in weight every this long (default 7 days)
 * @param {Object} [o.data]         what toJSON() returned earlier ({ nodes, counters, resets })
 */
function createModel({ now = Date.now, halfLifeMs = 7 * DAY, data = null } = {}) {
  const half = S.num(halfLifeMs) && halfLifeMs > 0 ? halfLifeMs : 7 * DAY
  const nodes = {}
  const counters = Object.fromEntries(COUNTERS.map(c => [c, 0]))
  let resets = []
  if (data && typeof data === 'object') {
    for (const [k, v] of Object.entries(data.nodes || {})) if (/^[scux]\|/.test(k)) nodes[k] = cleanNode(v)
    for (const c of COUNTERS) if (S.num(data.counters && data.counters[c]) && data.counters[c] >= 0) counters[c] = data.counters[c]
    if (Array.isArray(data.resets)) resets = data.resets.filter(r => r && S.num(r.at)).slice(-MAX_RESETS)
  }

  const factor = (node, t) => { const dt = t - node.t; return node.t > 0 && dt > 0 ? Math.pow(0.5, dt / half) : 1 }
  const view = (node, t) => decayNode(copyNode(node), factor(node, t))
  const touch = (node, t) => { decayNode(node, factor(node, t)); node.t = t; if (!node.t0) node.t0 = t; return node }

  // a parent's evidence minus its child's (weights and sums are additive, and decay is exponential, so the difference is exactly what the parent saw elsewhere)
  const minus = (p, c, lo, hi) => { const w = p.w - c.w; if (w < 1e-9) return S.stat(); return { w, m: Math.max(lo, Math.min(hi, (p.w * p.m - c.w * c.m) / w)), M2: Math.max(0, p.M2 - c.M2) } }
  function partition(p, c) {
    if (!c) return p
    return { ...p, ok: minus(p.ok, c.ok, 0, 1), ms: minus(p.ms, c.ms, 0, Infinity), yf: minus(p.yf, c.yf, 0, 1), gain: Math.max(0, p.gain - c.gain), min: Math.max(0, p.min - c.min) }
  }

  // ------------------------------------------------------------------ estimate
  /**
   * @param {{skill:string, subject?:string, terrain?:string, richness?:string, siteId?:string, dim?:string, units?:number}} q
   * @returns the estimate (always advisory: nothing in play reads it)
   */
  function estimate(q, { at = now() } = {}) {
    const dflt = DEFAULTS[q.skill] || FALLBACK
    const units = Math.max(1, S.num(q.units) ? q.units : 1)
    const ks = keysOf(q)
    let cur = { p: dflt.p, sp: K0, ms: dflt.ms, vms: Math.pow(dflt.cv * dflt.ms, 2), sms: K0, yf: dflt.yf, syf: K0, rate: dflt.yf * 60000 / dflt.ms, sr: K0 }
    const samples = {}
    let basis = 'default'
    const views = {}
    for (const lvl of LEVELS) { const key = ks[lvl]; views[lvl] = key && nodes[key] ? view(nodes[key], at) : null }
    for (let i = 0; i < LEVELS.length; i++) {
      const lvl = LEVELS[i], node = views[lvl]
      samples[lvl] = node ? { n: node.n, nEff: S.round(node.ok.w, 2), interrupted: node.interrupted, blocked: node.blocked } : { n: 0, nEff: 0, interrupted: 0, blocked: 0 }
      // this level's own evidence: what it holds that the next deeper node (which will be blended after it) does not
      const child = LEVELS.slice(i + 1).map(l => views[l]).find(Boolean)
      const b = node ? partition(node, child) : blankNode()
      const mix = (w, c, mP, sP) => { const k = Math.min(K_SHRINK, sP); return { m: (w * c + k * mP) / (w + k), s: w + k, k } }
      const ok = mix(b.ok.w, b.ok.m, cur.p, cur.sp)
      const ms = mix(b.ms.w, b.ms.m, cur.ms, cur.sms)
      const yf = mix(b.yf.w, b.yf.m, cur.yf, cur.syf)
      const kv = Math.min(K_SHRINK, cur.sms)
      const vms = (b.ms.w * S.variance(b.ms) + kv * cur.vms) / (b.ms.w + kv)
      const kr = Math.min(K_RATE_MIN, cur.sr)
      const rate = (b.gain + kr * cur.rate) / (b.min + kr)
      cur = { p: ok.m, sp: ok.s, ms: ms.m, vms, sms: ms.s, yf: yf.m, syf: yf.s, rate, sr: b.min + kr }
      if (node && node.ok.w >= 0.9) basis = lvl
    }
    const sdP = Math.sqrt(cur.p * (1 - cur.p) / (cur.sp + 1))
    const sdMs = Math.sqrt(cur.vms * (1 + 1 / (cur.sms + 1)))
    const sdYf = Math.sqrt(cur.yf * (1 - cur.yf) / (cur.syf + 1))
    // prediction error: the most specific level that has measured any
    let errNode = null, errLevel = null
    for (const lvl of ['context', 'skill']) { const nd = views[lvl]; if (nd && nd.err.brier.w >= 0.9) { errNode = nd; errLevel = lvl; break } }
    const error = errNode
      ? { level: errLevel, n: S.round(errNode.err.brier.w, 2), brier: S.round(errNode.err.brier.m), baselineBrier: S.round(errNode.err.base.m), timeError: errNode.err.time.w >= 0.9 ? S.round(errNode.err.time.m) : null, yieldError: errNode.err.yf.w >= 0.9 ? S.round(errNode.err.yf.m) : null }
      : { level: null, n: 0, brier: null, baselineBrier: null, timeError: null, yieldError: null }
    // confidence follows the evidence at the specificity ASKED for (this context, this site), not the depth of its parents: a context never tried answers from its parent and says 'low'
    const specific = Math.max(samples.context.nEff, samples.site.nEff)
    const confidence = basis === 'default' ? 'none' : specific < 3 ? 'low' : specific < 8 ? 'medium' : 'high'
    return {
      advisory: true, skill: q.skill, subject: q.subject || 'any', terrain: q.terrain || 'unknown', richness: q.richness || 'unknown', site: q.siteId || null,
      basis, confidence, samples,
      successProb: S.round(cur.p), successLow: S.round(Math.max(0, cur.p - Z * sdP)),
      msPerUnit: Math.round(cur.ms), msHigh: Math.round(cur.ms + Z * sdMs),
      yieldFrac: S.round(cur.yf), yieldFracLow: S.round(Math.max(0, cur.yf - Z * sdYf)),
      yieldPerMin: S.round(cur.rate, 2),
      units, expectedMs: Math.round(cur.ms * units), expectedMsHigh: Math.round((cur.ms + Z * sdMs) * units), expectedYield: S.round(cur.yf * units, 2),
      strength: S.round(cur.sp, 2), error,
      defaults: { successProb: dflt.p, msPerUnit: dflt.ms, yieldFrac: dflt.yf }
    }
  }

  // ------------------------------------------------------------------ record
  /**
   * One attempt, as the adapter (adapt.js) built it from a skill contract result.
   * @param {{skill:string, subject?:string, terrain?:string, richness?:string, siteId?:string, dim?:string, units?:number, status?:string, verified?:string, ran?:boolean, cause?:string, ms?:number, gain?:number|null, asked?:number|null}} a
   * @returns {{ kind: 'counted'|'interrupted'|'blocked'|'rejected'|'unverified'|'ignored', ... }}
   */
  function record(a) {
    if (!a || typeof a.skill !== 'string' || !a.skill) { counters.ignored++; return { kind: 'ignored', why: 'no-skill' } }
    const t = now()
    const kind = a.ran === false ? 'rejected'
      : a.status === 'aborted' ? 'interrupted'
        : a.verified !== 'checked' ? 'unverified'
          : !['success', 'failure', 'partial'].includes(a.status) ? 'ignored'
            : a.cause && BLOCKED.has(a.cause) ? 'blocked' : 'counted'
    const ks = keysOf(a)
    const chain = LEVELS.map(l => ks[l]).filter(Boolean)
    const ms = Math.min(Math.max(0, S.num(a.ms) ? a.ms : 0), MAX_MS)
    const hasGain = S.num(a.gain) && a.gain >= 0
    if (kind === 'rejected' || kind === 'unverified' || kind === 'ignored') { counters[kind]++; return { kind } }
    if (kind === 'blocked') {
      counters.blocked++
      for (const k of chain) { const nd = nodes[k] || (nodes[k] = blankNode()); touch(nd, t); nd.blocked++ }
      return { kind }
    }
    if (kind === 'interrupted') {
      counters.interrupted++
      for (const k of chain) {
        const nd = nodes[k] || (nodes[k] = blankNode()); touch(nd, t); nd.interrupted++
        if (a.verified === 'checked' && hasGain && ms > 0) { nd.gain += a.gain; nd.min += ms / 60000 }       // a rate survives being cut short; a success rate and a time do not
      }
      evict(); return { kind }
    }
    // ---- counted: predict from what was known BEFORE this attempt, keep the error, then learn ----
    const units = Math.max(1, S.num(a.units) ? a.units : 1)
    const y = a.status === 'success' ? 1 : 0
    const frac = hasGain && a.asked > 0 ? S.clamp01(a.gain / a.asked) : a.status === 'success' ? 1 : a.status === 'failure' ? 0 : null
    const pred = estimate(a, { at: t })
    const dflt = DEFAULTS[a.skill] || FALLBACK
    const brier = Math.pow(pred.successProb - y, 2), base = Math.pow(dflt.p - y, 2)
    const tErr = S.smape(pred.msPerUnit * units, ms), yErr = frac == null ? null : Math.abs(pred.yieldFrac - frac)
    for (const lvl of LEVELS) {
      const k = ks[lvl]; if (!k) continue
      let nd = nodes[k]
      if (!nd) nd = nodes[k] = blankNode()
      touch(nd, t)
      nd.n++
      S.add(nd.ok, y); S.add(nd.ms, ms / units)
      if (frac != null) S.add(nd.yf, frac)
      if (hasGain) { nd.gain += a.gain; nd.min += ms / 60000 }
      if (lvl === 'context' || lvl === 'skill') {
        S.add(nd.err.brier, brier); S.add(nd.err.base, base); S.add(nd.err.time, tErr)
        if (yErr != null) S.add(nd.err.yf, yErr)
      }
    }
    counters.recorded++
    evict()
    return { kind, predicted: { successProb: pred.successProb, msPerUnit: pred.msPerUnit, yieldFrac: pred.yieldFrac, basis: pred.basis }, error: { brier, time: tErr, yield: yErr } }
  }

  // a restart or a lost call: no outcome at all, so only the interruption is counted (the context, if it is known, is a level of the chain)
  function noteInterrupted(a) {
    if (!a || typeof a.skill !== 'string' || !a.skill) return false
    const t = now(), ks = keysOf(a)
    const chain = ['skill', 'subject', 'site'].map(l => ks[l]).filter(Boolean)
    if (a.terrain && a.terrain !== 'unknown' && a.richness && a.richness !== 'unknown') chain.push(ks.context)
    counters.interrupted++
    for (const k of chain) { const nd = nodes[k] || (nodes[k] = blankNode()); touch(nd, t); nd.interrupted++ }
    evict(); return true
  }

  function noteRefused() { counters.refused++ }
  function noteTrivial() { counters.trivial++ }

  // the site is known to have changed (terraformed, mined out, rebuilt): keep a quarter of what it taught
  function siteChanged(siteId, { dim = null, skill = null } = {}) {
    let n = 0
    for (const [k, nd] of Object.entries(nodes)) {
      if (k[0] !== 'x') continue
      const p = k.split('|')
      if (p[4] !== clean(siteId)) continue
      if (skill && p[1] !== clean(skill)) continue
      if (dim && p[3] !== clean(dim)) continue
      decayNode(nd, SITE_CHANGE); nd.changes++; n++
    }
    return n
  }

  /** forget: everything, one skill, or one skill + subject. Returns how many nodes went. The act is logged (the evidence that it happened, not what it forgot). */
  function reset({ skill = null, subject = null } = {}) {
    let n = 0
    for (const k of Object.keys(nodes)) {
      const p = k.split('|')
      if (skill && p[1] !== clean(skill)) continue
      if (subject && (p[0] === 's' || p[2] !== clean(subject))) continue
      delete nodes[k]; n++
    }
    if (!skill && !subject) for (const c of COUNTERS) counters[c] = 0
    resets.push({ at: now(), skill: skill || null, subject: subject || null, removed: n }); if (resets.length > MAX_RESETS) resets.shift()
    return n
  }

  // bounded: the oldest site and context nodes go first (skill and subject nodes are few and carry the most evidence)
  function evict() {
    const ks = Object.keys(nodes); if (ks.length <= MAX_NODES) return
    const rank = { x: 0, c: 1, u: 2, s: 3 }
    ks.sort((a, b) => rank[a[0]] - rank[b[0]] || nodes[a].t - nodes[b].t)
    for (const k of ks.slice(0, ks.length - MAX_NODES)) delete nodes[k]
  }

  const toJSON = () => ({ nodes, counters: { ...counters }, resets: resets.slice() })
  const summary = () => ({ nodes: Object.keys(nodes).length, counters: { ...counters }, resets: resets.length, lastReset: resets.length ? resets[resets.length - 1] : null, halfLifeMs: half })
  return { estimate, record, noteInterrupted, noteRefused, noteTrivial, siteChanged, reset, toJSON, summary, nodes, keysOf }
}

module.exports = { createModel, DEFAULTS, FALLBACK, BLOCKED, LEVELS, K0, K_SHRINK, SITE_CHANGE, MAX_NODES, DAY, clean }
