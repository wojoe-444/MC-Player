// brain/pilot/proposals.js: a bounded, opt-in proposal interface between a strategy model and the real-time bot (issue #454, roadmap #439).
// Strategy is slow, costs money and can be wrong; control is fast and must never wait for it. So the model only ever PROPOSES, in the background, and the bot USES a
// proposal only if it is still fresh, still true, still allowed and not a repeat. Everything else is a recorded fallback and the deterministic play carries on.
//
//   request(kind, { trigger, key, facts, context, steps, day })   non-blocking: checks the switches and caps, then starts ONE provider call in the background. Never throws.
//   take(kind, { facts, approved, blocked, ... })                  the bot's side: null when nothing is ready, else { ok, proposal } or { ok:false, reason } after live revalidation.
//   complete(id, { ok, note })                                     how it went when used; a failed plan is not proposed again for a while.
//   status()                                                       switches, caps, usage and the fallback counters, for chat and the dashboard.
//
// Bounds (all in config, all enforced here before and after the call; defaults below): one call in flight; a timeout per kind; calls per hour and per day; estimated cost per
// call and per day (the estimate is charged before the call and reconciled with the real usage when it comes; a timeout is charged in full); a minimum gap per kind; the same
// question (kind + trigger + key) is not asked twice inside its window; three provider failures in a row open a breaker for five minutes. The ledger is kept in a file so a
// restart does not reset the day's budget. Off by default: with `enabled` false nothing is built, called, written or charged.
// The provider is a plain object { propose({ id, kind, system, user, maxTokens, timeoutMs, signal }) -> { ok, content, usage?, costUsd? } }; tests use a fake. fromTalker() adapts
// brain/pilot/talker for the live bot (it is the only code here that can reach a model, and only when switched on).
'use strict'
const fs = require('fs')
const path = require('path')
const R = require('./proposal-rules')
const { similarAsk } = require('../memory/brief')

const DEFAULTS = Object.freeze({
  enabled: false,
  model: 'anthropic/claude-haiku-5.5',
  timeoutMs: { event: 6000, dawn: 20000, reflection: 20000 },
  minGapMs: { event: 20000, dawn: 10 * 60000, reflection: 10 * 60000 },
  dedupMs: { event: 3 * 60000, dawn: 6 * 3600000, reflection: 30 * 60000 },
  executedMs: { ok: 2 * 60000, failed: 10 * 60000, dawn: 6 * 3600000, reflection: 30 * 60000 },
  maxCallsPerHour: 12,
  maxCallsPerDay: 60,
  maxCostUsdPerCall: 0.02,
  maxCostUsdPerDay: 0.25,
  maxPromptChars: 8000,
  maxOutputTokens: 500,
  priceUsdPerMTok: { in: 1, out: 5 },
  breaker: { failures: 3, cooldownMs: 5 * 60000 },
  recent: 12,
})
const HOUR = 3600000
const merge = (d, o) => { const out = { ...d }; for (const k of Object.keys(o || {})) out[k] = d[k] && typeof d[k] === 'object' && !Array.isArray(d[k]) && o[k] && typeof o[k] === 'object' ? { ...d[k], ...o[k] } : o[k]; return out }
const day = (t) => new Date(t).toISOString().slice(0, 10)
const round6 = (x) => Math.round(x * 1e6) / 1e6
const short = (s, n = 160) => String(s == null ? '' : s).replace(/\s+/g, ' ').slice(0, n)

function createProposals(opts = {}) {
  const cfg = merge(DEFAULTS, opts.config)
  const now = opts.now || (() => Date.now())
  const setTimer = opts.setTimer || setTimeout, clearTimer = opts.clearTimer || clearTimeout
  const provider = opts.provider || null
  const switchOn = typeof opts.enabled === 'function' ? opts.enabled : () => cfg.enabled === true
  const logFile = opts.logFile || null, ledgerFile = opts.ledgerFile || null
  const sink = typeof opts.log === 'function' ? opts.log : null

  const stats = { requested: 0, started: 0, accepted: 0, used: 0, fallbacks: 0, byReason: {}, byKind: {}, late: 0 }
  const recent = []
  const inflight = new Map()                    // id -> entry
  const ready = {}                              // kind -> { id, kind, trigger, proposal, basedOn, at, ms }
  const asked = new Map()                       // question key -> time
  const lastStart = {}                          // kind -> time
  const executed = new Map()                    // proposal hash -> { t, ok }
  const breaker = { fails: 0, openUntil: 0 }
  let seq = 0
  let ledger = { v: 1, day: day(now()), calls: 0, costUsd: 0, stamps: [], byKind: {} }

  // ------------------------------------------------------------------ records
  const writeLog = (rec) => {
    const line = { t: new Date(now()).toISOString(), ...rec }
    recent.push(line); if (recent.length > cfg.recent) recent.shift()
    if (sink) { try { sink(line) } catch { /* a log hook never breaks the bot */ } }
    if (!logFile) return
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true })
      fs.appendFileSync(logFile, JSON.stringify(line) + '\n')
      if (fs.statSync(logFile).size > 400000) { const l = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean); fs.writeFileSync(logFile, l.slice(Math.floor(l.length / 2)).join('\n') + '\n') }
    } catch { /* logging only */ }
  }
  const count = (kind, reason) => { stats.byReason[reason] = (stats.byReason[reason] || 0) + 1; const k = (stats.byKind[kind] = stats.byKind[kind] || { requested: 0, accepted: 0, fallback: 0 }); k.fallback++ }
  // every way a proposal does not get used ends here: counted, logged with its reason, and the caller carries on with deterministic play
  const fallback = (kind, reason, extra = {}) => {
    if (reason === 'disabled') { stats.byReason.disabled = (stats.byReason.disabled || 0) + 1; return { ok: false, reason } }       // switched off: nothing is a "fallback" and nothing is logged
    stats.fallbacks++; count(kind, reason)
    writeLog({ ev: 'fallback', kind, reason, ...extra })
    return { ok: false, reason, ...(extra.why ? { why: extra.why } : {}) }
  }

  // ------------------------------------------------------------------ the ledger (calls and money, per hour and per day, survives a restart)
  let ledgerBlocked = false
  const loadLedger = () => {
    if (!ledgerFile) return
    try {
      const j = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'))
      if (j?.v !== 1 || typeof j.day !== 'string' || day(Date.parse(j.day)) !== j.day ||
          !Number.isSafeInteger(j.calls) || j.calls < 0 || !Number.isFinite(j.costUsd) || j.costUsd < 0 ||
          !Array.isArray(j.stamps) || !j.stamps.every(Number.isFinite)) throw new Error('invalid proposal ledger')
      ledger = { ...j, byKind: j.byKind || {} }
    } catch (e) { if (e.code !== 'ENOENT') ledgerBlocked = true }
  }
  const saveLedger = () => {
    if (!ledgerFile || ledgerBlocked) return
    try { fs.mkdirSync(path.dirname(ledgerFile), { recursive: true }); const tmp = ledgerFile + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(ledger)); fs.renameSync(tmp, ledgerFile) } catch { ledgerBlocked = true }
  }
  const roll = () => {
    const t = now(), d = day(t)
    if (ledger.day < d) ledger = { v: 1, day: d, calls: 0, costUsd: 0, stamps: ledger.stamps, byKind: {} }
    ledger.stamps = ledger.stamps.filter(s => t - s < HOUR)
  }
  loadLedger()
  const tokens = (chars) => Math.ceil(chars / 4)
  const cost = (tin, tout) => round6((tin * cfg.priceUsdPerMTok.in + tout * cfg.priceUsdPerMTok.out) / 1e6)

  // ------------------------------------------------------------------ request (non-blocking)
  const enabled = () => { try { return !!switchOn() && !!provider } catch { return false } }

  function request(kind, o) {
    o = o && typeof o === 'object' ? o : {}
    stats.requested++
    try {
      if (!switchOn() || !provider) return fallback(kind, 'disabled')           // no switch or nobody to ask: off, not a failure
      if (!R.KINDS.includes(kind)) return fallback(String(kind), 'bad-request', { why: 'unknown kind' })
      const trigger = String(o.trigger || '')
      if (!R.TRIGGERS[kind].includes(trigger)) return fallback(kind, 'bad-request', { trigger, why: `trigger "${short(trigger, 20)}" is not one of ${R.TRIGGERS[kind].join('/')}` })
      if (!o.facts || typeof o.facts !== 'object') return fallback(kind, 'bad-request', { trigger, why: 'no facts to base the question on' })
      const t = now()
      ;(stats.byKind[kind] = stats.byKind[kind] || { requested: 0, accepted: 0, fallback: 0 }).requested++
      if (breaker.openUntil > t) return fallback(kind, 'breaker', { trigger, why: `open for ${Math.ceil((breaker.openUntil - t) / 1000)} s more` })
      const key = `${kind}:${trigger}:${short(o.key == null ? '' : o.key, 60)}`
      for (const e of inflight.values()) return fallback(kind, e.key === key ? 'duplicate-inflight' : 'busy', { trigger, key })
      const lastAsk = asked.get(key)
      if (lastAsk != null && t - lastAsk < cfg.dedupMs[kind]) return fallback(kind, 'duplicate', { trigger, key, why: `asked ${Math.round((t - lastAsk) / 1000)} s ago` })
      if (lastStart[kind] != null && t - lastStart[kind] < cfg.minGapMs[kind]) return fallback(kind, 'gap', { trigger, key, why: `last ${kind} call ${Math.round((t - lastStart[kind]) / 1000)} s ago` })
      roll()
      if (ledgerBlocked || ledger.day > day(now())) return fallback(kind, 'ledger-unavailable')
      if (ledger.calls >= cfg.maxCallsPerDay) return fallback(kind, 'cap-calls-day', { trigger, key })
      if (ledger.stamps.length >= cfg.maxCallsPerHour) return fallback(kind, 'cap-calls-hour', { trigger, key })
      const id = `${kind}-${++seq}`
      const p = R.prompt(kind, { id, trigger, facts: o.facts, context: o.context, steps: o.steps }, cfg.maxPromptChars)
      const est = cost(tokens(p.system.length + p.user.length), cfg.maxOutputTokens)
      if (est > cfg.maxCostUsdPerCall) return fallback(kind, 'cap-cost-call', { trigger, key, cost: est })
      if (ledger.costUsd + est > cfg.maxCostUsdPerDay) return fallback(kind, 'cap-cost-day', { trigger, key, cost: est, spent: round6(ledger.costUsd) })
      // go: charge the estimate now (a call that never answers still cost something), reconcile when it settles
      ledger.calls++; ledger.stamps.push(t); ledger.costUsd = round6(ledger.costUsd + est); ledger.byKind[kind] = (ledger.byKind[kind] || 0) + 1; saveLedger()
      if (ledgerBlocked) return fallback(kind, 'ledger-unavailable')
      asked.set(key, t); lastStart[kind] = t
      for (const [k, at] of asked) if (t - at > 24 * HOUR) asked.delete(k)
      const entry = { id, kind, trigger, key, basedOn: { ...o.facts }, at: t, est, steps: o.steps || [], day: o.day != null ? o.day : o.facts.day, prompt: p }
      inflight.set(id, entry)
      stats.started++
      entry.done = run(entry)
      return { ok: true, id, done: entry.done }
    } catch (e) { return fallback(kind, 'internal-error', { why: short(e && e.message) }) }
  }

  async function run(entry) {
    const ctl = typeof AbortController === 'function' ? new AbortController() : null
    const timeoutMs = cfg.timeoutMs[entry.kind]
    let timer = null
    const call = Promise.resolve().then(() => provider.propose({ id: entry.id, kind: entry.kind, system: entry.prompt.system, user: entry.prompt.user, maxTokens: cfg.maxOutputTokens, timeoutMs, signal: ctl ? ctl.signal : undefined })).then(r => ({ r }), err => ({ err }))
    const timeout = new Promise(res => { timer = setTimer(() => res({ timedOut: true }), timeoutMs) })
    let out
    try { out = await Promise.race([call, timeout]) } finally { try { clearTimer(timer) } catch { /* timer gone */ } }
    const ms = now() - entry.at
    inflight.delete(entry.id)
    try {
      if (out.timedOut) {
        if (ctl) { try { ctl.abort() } catch { /* nothing to abort */ } }
        fail(entry, 'timeout', { ms, why: `no answer in ${timeoutMs} ms` })
        call.then(late => { stats.late++; writeLog({ ev: 'late', id: entry.id, kind: entry.kind, ms: now() - entry.at, ok: !!(late.r && late.r.ok) }) })      // arrives after the bot moved on: logged, never used
        return
      }
      if (out.err) { fail(entry, 'provider-error', { ms, why: short(out.err && out.err.message), charge: 0 }); return }
      const r = out.r
      if (r == null || (typeof r === 'object' && r.ok !== false && r.content == null && r.proposal == null && r.data == null)) { fail(entry, 'missing', { ms, why: 'the provider returned nothing' }); return }
      if (r.ok === false) { fail(entry, 'provider-' + short(r.kind || 'error', 20), { ms, why: short(r.message || r.kind), charge: 0, noBreaker: ['no-key', 'rate', 'payment', 'auth'].includes(r.kind) }); return }
      reconcile(entry, r)
      const raw = r.content != null ? r.content : (r.proposal != null ? r.proposal : r.data)
      if (typeof raw === 'string' && raw.length > cfg.maxOutputTokens * 8) { fail(entry, 'malformed', { ms, why: 'answer is far longer than asked', charge: null }); return }
      const parsed = R.parse(entry.kind, raw, { id: entry.id, steps: entry.steps, day: entry.day, now: now() })
      if (!parsed.ok) { fail(entry, parsed.reason, { ms, why: parsed.why, action: parsed.action, charge: null, noBreaker: ['unauthorized', 'empty'].includes(parsed.reason) }); return }
      breaker.fails = 0
      stats.accepted++
      const prev = ready[entry.kind]
      if (prev) writeLog({ ev: 'superseded', id: prev.id, kind: prev.kind, by: entry.id })
      ready[entry.kind] = { id: entry.id, kind: entry.kind, trigger: entry.trigger, proposal: parsed.proposal, basedOn: entry.basedOn, at: now(), askedAt: entry.at, ms }
      writeLog({ ev: 'ready', id: entry.id, kind: entry.kind, trigger: entry.trigger, ms, summary: summarize(parsed.proposal) })
    } catch (e) { fail(entry, 'internal-error', { ms, why: short(e && e.message), charge: null }) }
  }

  // a charge of null keeps the estimate already taken; a number replaces it (0 = the call never reached the model)
  function fail(entry, reason, o = {}) {
    if (o.charge === 0 && ledger.day === day(entry.at)) { ledger.costUsd = Math.max(0, round6(ledger.costUsd - entry.est)); saveLedger() }
    if (!o.noBreaker) { breaker.fails++; if (breaker.fails >= cfg.breaker.failures) { breaker.openUntil = now() + cfg.breaker.cooldownMs; breaker.fails = 0; writeLog({ ev: 'breaker-open', until: new Date(breaker.openUntil).toISOString() }) } }
    fallback(entry.kind, reason, { id: entry.id, trigger: entry.trigger, ms: o.ms, why: o.why, action: o.action })
  }
  function reconcile(entry, r) {
    let actual = null
    if (r.usage && Number.isFinite(r.usage.inTokens) && Number.isFinite(r.usage.outTokens)) actual = cost(r.usage.inTokens, r.usage.outTokens)
    else if (Number.isFinite(r.costUsd)) actual = round6(Math.max(0, r.costUsd))
    else if (typeof r.content === 'string') actual = Math.min(entry.est, cost(tokens(entry.prompt.system.length + entry.prompt.user.length), tokens(r.content.length)))
    if (actual == null || actual < 0 || !Number.isFinite(actual) || ledger.day !== day(entry.at)) return
    ledger.costUsd = Math.max(0, round6(ledger.costUsd - entry.est + actual)); entry.cost = actual; saveLedger()
  }
  function summarize(p) {
    if (p.kind === 'event') return p.actions.map(a => a.action + (Object.keys(a.args).length ? JSON.stringify(a.args).slice(0, 50) : '')).join(' + ')
    if (p.kind === 'dawn') return short(`${p.brief.intent} | focus ${p.brief.focus.join(',') || '-'} | hold ${p.brief.holds.map(h => h.step).join(',') || '-'} | free ${p.brief.freeTime.choice}`, 160)
    return short(p.lesson || p.note, 120)
  }

  // ------------------------------------------------------------------ take (the bot's side, at the moment of use)
  // o: { facts (live, same shape as the request's), approved: Set of job actions that are allowed now, blocked(action,args) -> reason|null, recentLessons: [text] }
  function take(kind, o = {}) {
    const rd = ready[kind]
    if (!rd) return null
    delete ready[kind]
    const t = now(), ageMs = t - rd.askedAt
    const why = (reason, extra = {}) => fallback(kind, reason, { id: rd.id, trigger: rd.trigger, ageMs, ...extra })
    try {
      if (!switchOn()) return why('disabled')
      const d = R.drift(kind, rd.basedOn, o.facts, ageMs)
      if (d) return why(d.startsWith('state-changed') ? 'stale' : d, { why: d })
      const denied = R.permit(rd.proposal, { trigger: rd.trigger, facts: o.facts, approved: o.approved, blocked: o.blocked })
      if (denied) return why(denied.reason, { why: denied.why, action: denied.action })
      const hash = R.hashOf(rd.proposal), prev = executed.get(hash)
      if (prev) {
        const win = kind === 'event' ? (prev.ok ? cfg.executedMs.ok : cfg.executedMs.failed) : cfg.executedMs[kind]
        if (t - prev.t < win) return why('duplicate-proposal', { why: `same ${kind} proposal ${prev.ok ? 'used' : 'failed'} ${Math.round((t - prev.t) / 1000)} s ago`, hash })
      }
      if (kind === 'reflection' && (o.recentLessons || []).some(l => similarAsk(l, rd.proposal.lesson))) return why('duplicate-proposal', { why: 'a lesson that says the same is already kept', hash })
      for (const [h, v] of executed) if (t - v.t > 24 * HOUR) executed.delete(h)
      executed.set(hash, { t, ok: true, id: rd.id })
      stats.used++; (stats.byKind[kind] = stats.byKind[kind] || { requested: 0, accepted: 0, fallback: 0 }).accepted++
      writeLog({ ev: 'accepted', id: rd.id, kind, trigger: rd.trigger, ageMs, summary: summarize(rd.proposal), hash })
      return { ok: true, id: rd.id, trigger: rd.trigger, proposal: rd.proposal, ageMs, hash }
    } catch (e) { return why('internal-error', { why: short(e && e.message) }) }
  }

  // the bot decided not to use a ready answer for a reason of its own (e.g. a brief is already active): counted and logged like any other fallback
  function discard(kind, reason, why) { const rd = ready[kind]; if (!rd) return false; delete ready[kind]; fallback(kind, reason, { id: rd.id, trigger: rd.trigger, why }); return true }

  function complete(id, o = {}) {
    for (const [h, v] of executed) if (v.id === id) { v.ok = o.ok !== false; v.t = now() }
    writeLog({ ev: 'outcome', id, ok: o.ok !== false, note: short(o.note, 120) })
  }

  function status() {
    roll()
    return {
      enabled: enabled(), switchedOn: (() => { try { return !!switchOn() } catch { return false } })(), provider: !!provider, model: cfg.model,
      caps: { maxCallsPerHour: cfg.maxCallsPerHour, maxCallsPerDay: cfg.maxCallsPerDay, maxCostUsdPerCall: cfg.maxCostUsdPerCall, maxCostUsdPerDay: cfg.maxCostUsdPerDay, timeoutMs: { ...cfg.timeoutMs } },
      usage: { ledgerBlocked, day: ledger.day, callsToday: ledger.calls, callsThisHour: ledger.stamps.length, costUsdToday: round6(ledger.costUsd), byKind: { ...ledger.byKind } },
      breaker: { open: breaker.openUntil > now(), fails: breaker.fails }, inflight: inflight.size, ready: Object.keys(ready),
      stats: { ...stats, byReason: { ...stats.byReason }, byKind: JSON.parse(JSON.stringify(stats.byKind)) }, recent: recent.slice(-6),
    }
  }
  const peek = (kind) => (ready[kind] ? { id: ready[kind].id, trigger: ready[kind].trigger, at: ready[kind].at } : null)
  const idle = () => Promise.all([...inflight.values()].map(e => e.done).filter(Boolean)).then(() => undefined)

  return { enabled, request, take, discard, complete, status, peek, idle, cfg: () => cfg, KINDS: R.KINDS }
}

// Adapts the pilot's talker (one key, one breaker, same endpoint as the quick voice) to the provider shape. It is only ever called after the switches and caps above say yes.
function fromTalker(talker, c = {}) {
  return {
    available: () => !!(talker && talker.hasKey && talker.hasKey()),
    async propose({ system, user, maxTokens, timeoutMs }) {
      if (!talker || typeof talker.raw !== 'function' || !talker.hasKey || !talker.hasKey()) return { ok: false, kind: 'no-key' }
      const r = await talker.raw({ model: c.model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], maxTokens, temperature: c.temperature == null ? 0.3 : c.temperature, timeoutMs, extraBody: c.extraBody })
      if (!r || !r.ok) return { ok: false, kind: (r && r.kind) || 'error', message: r && r.message }
      return { ok: true, content: r.content, usage: r.usage && Number.isFinite(r.usage.prompt_tokens) ? { inTokens: r.usage.prompt_tokens, outTokens: r.usage.completion_tokens || 0 } : null }
    },
  }
}

module.exports = { createProposals, fromTalker, DEFAULTS, rules: R }
