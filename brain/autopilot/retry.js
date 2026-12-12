// brain/autopilot/retry.js: the pure core of the retry policy (issue #445, roadmap #439 R1). docs/RETRY.md is the long version.
//
// Question it answers: "the last attempt at this step failed; is it worth trying it again NOW?". The answer comes from what the failure said (the skill contract's code or cause,
// brain/skillcontract) and from a fingerprint of the state the failure was read in (position, bag, tools, a terrain sample, dimension). A retry is held only while nothing
// that could change the answer has changed; the moment the route, the bag (the items the failure named, a tool tier, free slots) or the terrain changes, it is allowed again.
//
//   unavailable   the contract said "no" before any work (missing tool / ingredient / fuel / station / target / room, a rule): reading the world again gives the same answer, no free retry
//   no-effect     it ran and changed nothing the world can show, or reported success the world does not show: one free retry, then held
//   soft          a time-box or an error: two free retries (it may be a bug or bad luck, not the world)
//   cycle         several steps keep re-arming each other with nothing gained (A,B,C,A,B,C ...; commit.js only sees A,B,A,B)
//   transient     an abort (a survival step took the body, the scheduler, a restart): never counted, never clears or starts a hold
//   partial / ok  something came in (or the step succeeded): the hold on that step is dropped
//
// Everything here is bounded: a hold has a time limit (and grows once, then stops growing), reopens and failing episodes are counted so a step cannot be retried for ever by wandering,
// at most a few explores per hour, and survival steps, free time and synthetic steps are never held (`exempt`). No bot, no clock of its own (now is injected), no files.
'use strict'
const { LOG_RE } = require('./timber')

const MIN = 60000
const wood = id => id === 'wood' || id === 'wood-stock'
const MAX_SITES = 24
const sites = xs => Array.isArray(xs) ? xs.slice(0, MAX_SITES).filter(x => typeof x === 'string' && /^-?\d{1,8},-?\d{1,8}$/.test(x)) : []
const LIMITS = Object.freeze({
  routeBlocks: 16, routeDy: 8, nearBlocks: 3,            // moved this far from where the failure ended = a different route
  maxKeys: 24, ring: 30, maxCycle: 6, cycleWindowMs: 60 * MIN,
  maxReopens: 4, maxEpisodes: 6, maxPartial: 6, episodeWindowMs: 2 * 3600000,
  escalatedTtlMs: 45 * MIN, maxTtlMs: 60 * MIN, staleMs: 3 * 3600000,
  exploresPerHour: 3, watch: 6, reason: 170, inv: 40,
})
const CLASS = Object.freeze({
  unavailable: { free: 0, ttl: 15 * MIN },
  'no-effect': { free: 1, ttl: 10 * MIN },
  soft: { free: 2, ttl: 5 * MIN },
  cycle: { free: 0, ttl: 15 * MIN },
})
// the codes skillcontract/reasons.js gives for a "no" that was READ from the world
const UNAVAIL = new Set(['missing-tool', 'missing-ingredient', 'no-station', 'no-fuel', 'no-target', 'unreachable', 'no-room', 'forbidden', 'bad-args'])
// what can make the same call worth another try, per code. inv: the bag (the named items, a tool tier, free slots); route: the bot is somewhere else; terrain: the blocks around it changed
const DEPS = Object.freeze({
  'missing-tool': ['inv'], 'missing-ingredient': ['inv'], 'no-fuel': ['inv'], 'no-room': ['inv'], 'bad-args': ['inv'], 'no-station': ['inv', 'route'],
  'no-target': ['route', 'terrain'], unreachable: ['route', 'terrain'], forbidden: [],
})
const DEPS_ANY = Object.freeze(['inv', 'route', 'terrain'])
const DEPS_CYCLE = Object.freeze(['inv'])                            // the cycle includes the walking: only something that enters the bag breaks it
const TTL_CODE = Object.freeze({ forbidden: 60 * MIN })                 // a rule does not change by itself: look again in an hour
const STEP_RE = /^[a-z][a-z0-9-]{0,39}$/
const NOISE = /^(cobblestone|cobbled_deepslate|dirt|gravel|sand|stone|deepslate|andesite|diorite|granite|tuff|netherrack|blackstone|rotten_flesh|bone|arrow|gunpowder|spider_eye|string|flint|\w+_seeds)$/
const WHY_CODE = [[/\bno (log|tree)\b|no [\w ]*in sight|nothing in sight|no passive animal|no heading|no path/i, 'no-target'], [/not made|\bshort\b|no (wood|planks|ingredient)/i, 'missing-ingredient']]

const cut = (s, n) => { s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s }
const finite = Number.isFinite
// a short stable string for "the same bag": names and counts, sorted
function invSig(inv) {
  if (!inv || typeof inv !== 'object') return null
  let h = 5381; const s = Object.keys(inv).sort().map(k => k + ':' + inv[k]).join('|')
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}
// a fingerprint cut down to what is kept in a hold and in the checkpoint
function trim(fp) {
  if (!fp || typeof fp !== 'object') return null
  const inv = {}
  if (fp.inv && typeof fp.inv === 'object') for (const k of Object.keys(fp.inv).slice(0, LIMITS.inv)) { const n = Number(fp.inv[k]); if (finite(n)) inv[cut(k, 40)] = n }
  const tier = {}
  if (fp.tier && typeof fp.tier === 'object') for (const k of Object.keys(fp.tier).slice(0, 6)) { const n = Number(fp.tier[k]); if (finite(n)) tier[cut(k, 16)] = n }
  return {
    pos: Array.isArray(fp.pos) && fp.pos.length >= 3 && fp.pos.every(finite) ? fp.pos.slice(0, 3).map(n => Math.round(n * 10) / 10) : null,
    dim: typeof fp.dim === 'string' ? cut(fp.dim, 40) : null,
    terrain: typeof fp.terrain === 'string' ? cut(fp.terrain, 40) : null,
    visibleLog: fp.visibleLog === true, logSites: sites(fp.logSites), natural: fp.natural !== false,
    free: finite(fp.free) ? fp.free : null,
    inv: fp.inv ? inv : null, tier,
  }
}
// did anything come into the bag (or a tool tier rise, or room open up) between two fingerprints?
function progressed(a, b) {
  if (!a || !b) return false
  const ia = a.inv, ib = b.inv
  if (ia && ib) for (const k of Object.keys(ib)) if ((ib[k] || 0) > (ia[k] || 0)) return true
  const ta = a.tier || {}, tb = b.tier || {}
  for (const k of Object.keys(tb)) if ((tb[k] || 0) > (ta[k] || 0)) return true
  return a.free != null && b.free != null && b.free - a.free >= 2
}
// item names that count as "the same kind of thing": any pickaxe, any planks, any log
const family = (n) => { const m = /(_pickaxe|_axe|_shovel|_hoe|_sword)$/.exec(n); if (m) return m[1]; if (/planks$/.test(n)) return 'planks'; if (LOG_RE.test(n)) return 'log'; return n }

// what a failed attempt was. a: { step, out, why, results: [skill contract results since the step began], fp0, fp1 }
function classify(a) {
  const out = a.out, results = (Array.isArray(a.results) ? a.results : []).filter(r => r && typeof r === 'object' && r.skill)
  if (out === 'aborted') return { cls: 'transient', code: 'interrupted' }
  if (out === 'parked') return { cls: 'transient', code: 'parked' }
  const prog = progressed(a.fp0, a.fp1)
  const bad = results.filter(r => r.status === 'failure' || r.falseSuccess), good = results.filter(r => r.status === 'success' && !r.falseSuccess)
  const last = bad[bad.length - 1] || null
  const watchOf = (r) => {
    const w = []
    for (const m of (r && r.missing) || []) if (m && typeof m.name === 'string') w.push(m.name)
    const need = r && r.need
    if (Array.isArray(need)) { for (const n of need) if (typeof n === 'string') w.push(n) }
    else if (need && typeof need === 'object') for (const k of Object.keys(need)) if (/^[a-z_]+$/.test(k) && k !== 'freeSlots') w.push(k)
    if (r && r.recover && typeof r.recover.item === 'string') w.push(r.recover.item)
    return [...new Set(w)].slice(0, LIMITS.watch)
  }
  if (out === 'ok' || out === 'explore') {
    if (last && !good.length && !prog) return { cls: 'no-effect', code: last.falseSuccess ? 'false-success' : 'contradicted', why: `reported success, the world shows no change (${last.skill}${last.code || last.cause ? ' ' + (last.code || last.cause) : ''})`, watch: watchOf(last), recover: last.recover || null }
    return { cls: 'ok' }
  }
  const cut0 = results.filter(r => r.status === 'aborted' || r.cause === 'cancelled').pop()           // the run was cut short after its last failure: an interruption, not an answer
  if (cut0 && (!last || results.indexOf(cut0) > results.indexOf(last))) return { cls: 'transient', code: 'interrupted' }
  if (last && last.ran === false) return { cls: 'unavailable', code: last.code || 'bad-args', why: last.why || last.code, watch: watchOf(last), recover: last.recover || null }
  if (last && UNAVAIL.has(last.cause) && !prog) return { cls: 'unavailable', code: last.cause, why: last.why || last.cause, watch: watchOf(last), recover: last.recover || null }
  if (prog) return { cls: 'partial', code: 'partial' }
  if (out === 'timeout') return { cls: 'soft', code: 'timeout', why: 'the time box ran out with nothing to show' }
  if (out === 'error') return { cls: 'soft', code: 'error', why: 'the step threw' }
  if (last) {
    if (last.cause === 'cancelled' || last.status === 'aborted') return { cls: 'transient', code: 'interrupted' }
    if (last.cause === 'timeout') return { cls: 'soft', code: 'timeout', why: last.why || 'timeout' }
    if (last.cause === 'error') return { cls: 'soft', code: 'error', why: last.why || 'error' }
    return { cls: 'no-effect', code: last.cause === 'false-success' ? 'false-success' : 'no-effect', why: last.why || 'it changed nothing', watch: watchOf(last), recover: last.recover || null }
  }
  if (a.why) for (const [re, code] of WHY_CODE) if (re.test(String(a.why))) return { cls: 'unavailable', code, why: cut(a.why, 120), watch: [], recover: null }
  return { cls: 'no-effect', code: 'no-effect', why: a.why ? cut(a.why, 120) : 'it changed nothing', watch: [], recover: null }
}

// what the failure's recovery option names, as the routine steps that can supply it (data only; the picker decides whether they are eligible)
function prereqSteps(recover) {
  if (!recover || typeof recover !== 'object') return []
  const it = String(recover.item || ''), k = recover.kind
  if (k === 'make-room') return ['storage', 'discard', 'stash']
  if (!it) return []
  if (/^wooden_/.test(it)) return ['wooden-tools', 'wood']
  if (/^stone_/.test(it)) return ['stone-tools', 'stone']
  if (/^(iron|diamond)_/.test(it)) return ['tool-kit']
  if (LOG_RE.test(it) || /^(logs?|crafting_table)$|(^|_)(planks|stick)s?$/.test(it)) return ['wood']
  if (/cobble|^stone$/.test(it)) return ['stone']
  if (/^(coal|charcoal)$/.test(it)) return ['coal']
  if (it === 'furnace') return ['furnace']
  if (it === 'torch') return ['torches']
  return []
}

function createPolicy({ now = Date.now, exempt = new Set(), limits = {} } = {}) {
  const L = { ...LIMITS, ...limits }
  let keys = {}, ring = [], streaks = {}, explores = []
  const stats = { recorded: 0, suspended: 0, reopened: 0, cycles: 0, transient: 0, explored: 0, escalated: 0, byClass: {}, reopenedBy: {} }
  const isExempt = (id) => exempt.has(id) || id === 'whimsy' || /^(mission|retry)-/.test(id)

  // has anything that could change the answer changed since the failure ended? -> why, or null
  function changed(r, cur, allowSighting = true) {
    const a = r.fp || {}, deps = r.deps || []
    if (!cur) return null
    if (a.dim && cur.dim && a.dim !== cur.dim && r.code !== 'forbidden') return 'dimension'
    const woodTarget = wood(r.step) && r.code !== 'forbidden'
    // Use the step and code here so v1 checkpoints without a watch list work too.
    if (woodTarget) {
      if (a.free != null && a.free <= 1 && cur.free > 1) return 'inventory: free slots'
      if (a.inv && cur.inv) for (const k of Object.keys(cur.inv)) {
        if ((LOG_RE.test(k) || /_planks$/.test(k)) && cur.inv[k] > (a.inv[k] || 0)) return 'inventory: ' + k
      }
    }
    if (deps.includes('route') && a.pos && cur.pos) {
      const d = Math.hypot(a.pos[0] - cur.pos[0], a.pos[2] - cur.pos[2])
      if (d >= L.routeBlocks || Math.abs(a.pos[1] - cur.pos[1]) >= L.routeDy) return 'route'
    }
    if (deps.includes('inv')) { const x = invChange(r, a, cur); if (x) return 'inventory: ' + x }
    if (deps.includes('terrain') && a.terrain && cur.terrain && a.terrain !== cur.terrain && a.pos && cur.pos && Math.hypot(a.pos[0] - cur.pos[0], a.pos[2] - cur.pos[2]) <= L.nearBlocks && Math.abs(a.pos[1] - cur.pos[1]) <= 2) return 'terrain'
    // A sighting can justify a probe, but cannot renew the route budget.
    if (allowSighting && woodTarget && cur.visibleLog && a.natural !== false) {
      if (!cur.logSites?.length) {
        if (!a.visibleLog && !(r.escalated && r.logTried)) return 'visible log'
      } else if ((r.failedSites || []).length < MAX_SITES &&
        cur.logSites.some(site => !r.failedSites?.includes(site)) &&
        (r.probes?.length !== 2 || now() - r.probes[0] >= 60 * MIN)) return 'visible log'
    }
    return null
  }
  function invChange(r, a, cur) {
    if (!a.inv || !cur.inv) return null
    const watch = r.watch || []
    for (const w of watch) { const f = family(w); for (const k of Object.keys(cur.inv)) if (family(k) === f && (cur.inv[k] || 0) > (a.inv[k] || 0)) return k }
    if (r.code === 'no-room' && cur.free != null && a.free != null && cur.free - a.free >= 2) return 'free slots'
    for (const k of Object.keys(cur.tier || {})) if ((cur.tier[k] || 0) > ((a.tier || {})[k] || 0)) return 'tier ' + k
    // Speculative inventory changes are useful only before escalation. Otherwise
    // a recurring unrelated pickup can buy a fresh route budget every two hours.
    if (!r.escalated && !watch.length && r.code !== 'no-room') for (const k of Object.keys(cur.inv)) if (!(k in a.inv) && !NOISE.test(k)) return 'new ' + k
    return null
  }

  const escalates = r => r.reopens >= L.maxReopens || r.episodes >= L.maxEpisodes
  function suspend(r, t, why) {
    const base = (CLASS[r.cls] || CLASS['no-effect']).ttl
    r.escalated = escalates(r)
    if (r.escalated) { r.deps = ['inv']; stats.escalated++ }
    const ttl = r.escalated ? L.escalatedTtlMs : Math.min(L.maxTtlMs, (TTL_CODE[r.code] || base) * (1 + Math.min(r.reopens, 2)))
    r.blocked = true; r.until = t + ttl; r.explored = false; r.skips = 0
    // A second failed probe close to the first also delays the clock probe.
    if (r.probes?.length === 2) r.until = Math.max(r.until, r.probes[0] + 60 * MIN)
    r.promote = prereqSteps(r.recover)
    const what = r.cls === 'unavailable' ? `cannot run (${r.code}: ${cut(r.why, 90)})` : r.cls === 'cycle' ? why : r.escalated ? `failed in ${r.episodes} attempts (${r.code}${r.why ? ': ' + cut(r.why, 60) : ''})` : `ran ${r.fails} time(s) with nothing changing (${r.code}${r.why ? ': ' + cut(r.why, 70) : ''})`
    r.reason = cut(`${r.step} ${what}; waits for ${r.escalated ? 'a relevant resource' : r.deps.length ? r.deps.join(' / ') + ' to change' : 'the rule to lift'} or ${Math.round((r.until - t) / MIN)} min`, L.reason)
    stats.suspended++
  }
  function reopen(r, why) {
    r.blocked = false; r.fails = 0; r.reopens++; r.reopenedBy = cut(why, 40); r.promote = []; r.at = now()
    stats.reopened++; const k = String(why).split(':')[0]; stats.reopenedBy[k] = (stats.reopenedBy[k] || 0) + 1
  }
  const mk = (id, c, a, t, prev) => {
    // Changing the failure label is not new evidence. Preserve an escalated
    // wood episode through clock probes, even beyond the episode window.
    const continuing = wood(id) && prev?.escalated && !changed(prev, trim(a.fp0 || a.fp1), false)
    const fresh = !prev || (!continuing && t - prev.since >= L.episodeWindowMs)
    return {
      step: id, cls: c.cls, code: c.code, why: cut(c.why, 120), watch: (c.watch || []).slice(0, L.watch), deps: (c.cls === 'cycle' ? DEPS_CYCLE : UNAVAIL.has(c.code) ? DEPS[c.code] : DEPS_ANY).slice(), recover: c.recover ? { kind: c.recover.kind, item: c.recover.item } : null,
      fp: trim(a.fp1) || trim(a.fp0), fails: 1, episodes: fresh ? 1 : prev.episodes + 1, reopens: fresh ? 0 : prev.reopens, since: fresh ? t : prev.since, at: t,
      blocked: false, until: 0, explored: false, promote: [], skips: 0, reason: '', escalated: false,
    }
  }

  // the same step, the same failure, started from the state the last failure ended in: an unchanged retry
  function record(a) {
    const t = now(), id = a && a.step
    if (!id || typeof id !== 'string' || !STEP_RE.test(id)) return null
    stats.recorded++
    const c = classify(a); stats.byClass[c.cls] = (stats.byClass[c.cls] || 0) + 1
    if (c.cls === 'transient') { stats.transient++; return { cls: c.cls, code: c.code } }       // an interruption proves nothing about the step: no count, no hold, no cycle entry
    ring.push({ id, cls: c.cls, t, bag: invSig(a.fp1 && a.fp1.inv), fp: trim(a.fp1) }); if (ring.length > L.ring) ring.shift()
    let res = { cls: c.cls, code: c.code, held: null, cycle: null }
    if (!isExempt(id)) {
      let cls = c.cls
      if (cls === 'ok') { delete keys[id]; streaks[id] = 0 }
      else if (cls === 'partial') {
        streaks[id] = (streaks[id] || 0) + 1
        if (streaks[id] <= L.maxPartial) delete keys[id]
        else { c.cls = cls = 'no-effect'; c.code = 'slow'; c.why = `${streaks[id]} partial runs without finishing` }
      }
      if (cls !== 'ok' && !(cls === 'partial')) {
        let r = keys[id]
        const same = r && r.code === c.code && r.cls === cls && !changed(r, trim(a.fp0 || a.fp1), false)
        // Charge failed views even on clock probes. Picker reads alone spend nothing.
        const previous = r
        const logTried = wood(id) && (r?.logTried || r?.reopenedBy === 'visible log' || a.fp0?.visibleLog || a.fp1?.visibleLog)
        if (same) { r.fails++; r.at = t; r.fp = trim(a.fp1) || r.fp; if (r.blocked) r.blocked = false }
        else r = keys[id] = mk(id, c, a, t, r)
        if (logTried) r.logTried = true
        if (wood(id)) {
          r.failedSites = [...new Set([...(previous?.failedSites || []), ...sites(a.fp0?.logSites), ...sites(a.fp1?.logSites)])].slice(0, MAX_SITES)
          if (escalates(r)) {
            r.probes = [...(previous?.probes || []), t].slice(-2)
          }
        }
        if ((wood(id) && escalates(r)) || r.fails > (CLASS[cls] || CLASS['no-effect']).free || r.episodes > L.maxEpisodes) { suspend(r, t); res.held = r.reason }
      }
    }
    const cy = detectCycle(t)
    if (cy) res.cycle = cy
    prune(t)
    return res
  }

  // A,B,C,A,B,C with the bag the same after each pass and a failure in each pass: hold the failing members until something changes
  function detectCycle(t) {
    for (let p = 2; p <= L.maxCycle; p++) {
      if (ring.length < 2 * p) break
      const x = ring.slice(-2 * p), a = x.slice(0, p), b = x.slice(p)
      if (new Set(a.map(e => e.id)).size < 2) continue
      if (!a.every((e, i) => e.id === b[i].id && e.bag != null && e.bag === b[i].bag)) continue
      if (b[p - 1].t - a[0].t > L.cycleWindowMs) continue
      const fail = (e) => e.cls === 'unavailable' || e.cls === 'no-effect' || e.cls === 'soft' || e.cls === 'cycle'
      const members = [...new Set(a.filter((e, i) => fail(e) && fail(b[i])).map(e => e.id))].filter(id => !isExempt(id))
      if (!members.length) continue
      const seq = a.map(e => e.id).join('>')
      stats.cycles++
      for (const id of members) {
        const last = [...b].reverse().find(e => e.id === id)
        if (keys[id] && keys[id].blocked) continue
        const r = keys[id] = mk(id, { cls: 'cycle', code: 'cycle', why: `repeating ${seq} twice` }, { fp1: last && last.fp }, t, keys[id])
        suspend(r, t, `is part of the cycle ${seq}, run twice with the bag unchanged`)
      }
      ring = []
      return { seq, held: members }
    }
    return null
  }

  function prune(t) {
    for (const id of Object.keys(keys)) { const r = keys[id]; if (!r.blocked && t - r.at > L.staleMs) delete keys[id]; else if (r.blocked && t > r.until + L.staleMs) delete keys[id] }
    const ids = Object.keys(keys); if (ids.length > L.maxKeys) for (const id of ids.sort((x, y) => keys[x].at - keys[y].at).slice(0, ids.length - L.maxKeys)) delete keys[id]
  }

  // -> the hold on this step, or null. A step whose hold has run out, or whose relevant state has changed, is reopened here.
  function blocked(id, cur) {
    const r = keys[id]
    if (!r || !r.blocked || isExempt(id)) return null
    const t = now()
    if (t >= r.until) { reopen(r, 'expired'); return null }
    const ch = changed(r, cur)
    if (ch) { reopen(r, ch); return null }
    r.skips = Math.min(1e6, (r.skips || 0) + 1)
    return r
  }
  const holds = (id) => { const r = keys[id]; return r && r.blocked && now() < r.until && !isExempt(id) ? r : null }       // no reopening, no counting: a pure look

  // the one distinct approach a hold offers before it just waits: go somewhere else (only where the failure depends on where the bot is), bounded per hour
  function approach(id) {
    const r = holds(id)
    if (!r || r.explored || !r.deps.includes('route') || r.code === 'forbidden') return null
    const t = now(); explores = explores.filter(x => t - x < 3600000)
    return explores.length >= L.exploresPerHour ? null : { kind: 'explore', for: id, why: r.reason }
  }
  function takeApproach(id) { const r = keys[id]; if (!r) return false; r.explored = true; explores.push(now()); stats.explored++; return true }
  // routine steps that could supply what a held step lacks, in the order the held steps were held (the picker keeps only the ones that are eligible)
  function promoted() { const out = []; for (const r of Object.values(keys).sort((x, y) => x.at - y.at)) if (r.blocked && now() < r.until) for (const p of r.promote || []) if (!out.includes(p)) out.push(p); return out }

  const slim = (r) => ({ step: r.step, cls: r.cls, code: r.code, why: r.why, watch: r.watch, deps: r.deps, recover: r.recover, fp: r.fp, fails: r.fails, episodes: r.episodes, reopens: r.reopens, since: r.since, at: r.at, blocked: r.blocked, until: r.until, explored: r.explored, promote: r.promote, reason: r.reason, escalated: r.escalated, logTried: r.logTried, failedSites: r.failedSites, probes: r.probes })
  function snapshot() { prune(now()); return { v: 1, keys: Object.values(keys).sort((x, y) => x.at - y.at).slice(-L.maxKeys).map(slim), explores: explores.filter(x => now() - x < 3600000), streaks: { ...streaks } } }
  // a checkpoint is a hypothesis: bad records are dropped, expired holds are not revived, strings are cut
  function restore(s) {
    if (!s || typeof s !== 'object' || s.v !== 1 || !Array.isArray(s.keys)) return 0
    const t = now(); let n = 0; keys = {}
    for (const r of s.keys.slice(0, L.maxKeys)) {
      if (!r || typeof r !== 'object' || typeof r.step !== 'string' || !STEP_RE.test(r.step) || !CLASS[r.cls] || typeof r.code !== 'string') continue
      if (![r.since, r.at, r.until].every(finite) || r.at > t + 60000 || t - r.at > L.staleMs) continue
      // Preserve counters for the overdue probe. holds() and promoted()
      // already ignore expired deadlines. blocked() reopens on first use.
      if (r.blocked && r.until <= t && r.escalated !== true) continue
      if (r.until - t > L.maxTtlMs + MIN) continue
      keys[r.step] = {
        step: r.step, cls: r.cls, code: cut(r.code, 30), why: cut(r.why, 120), watch: (Array.isArray(r.watch) ? r.watch : []).filter(x => typeof x === 'string').slice(0, L.watch).map(x => cut(x, 40)),
        deps: (Array.isArray(r.deps) ? r.deps : []).filter(x => ['inv', 'route', 'terrain'].includes(x)), recover: r.recover && typeof r.recover === 'object' ? { kind: cut(r.recover.kind, 16), item: r.recover.item ? cut(r.recover.item, 40) : undefined } : null,
        fp: trim(r.fp), fails: Math.max(0, Math.min(99, r.fails | 0)), episodes: Math.max(1, Math.min(99, r.episodes | 0)), reopens: Math.max(0, Math.min(99, r.reopens | 0)), since: r.since, at: r.at,
        blocked: r.blocked === true, until: r.until, explored: r.explored === true, promote: (Array.isArray(r.promote) ? r.promote : []).filter(x => typeof x === 'string' && STEP_RE.test(x)).slice(0, 4), skips: 0, reason: cut(r.reason, L.reason), escalated: r.escalated === true, logTried: r.logTried === true,
      }
      if (wood(r.step)) {
        keys[r.step].failedSites = sites(r.failedSites)
        keys[r.step].probes = Array.isArray(r.probes) ? r.probes.slice(-2).filter(x => finite(x) && x <= t && t - x < 60 * MIN) : []
      }
      n++
    }
    explores = (Array.isArray(s.explores) ? s.explores : []).filter(x => finite(x) && t - x < 3600000 && x <= t).slice(-L.exploresPerHour)
    streaks = {}; if (s.streaks && typeof s.streaks === 'object') for (const k of Object.keys(s.streaks).slice(0, 40)) if (STEP_RE.test(k) && finite(s.streaks[k])) streaks[k] = Math.max(0, Math.min(99, s.streaks[k] | 0))
    ring = []
    return n
  }
  function status() {
    const t = now()
    return { held: Object.values(keys).filter(r => r.blocked && t < r.until).map(r => ({ step: r.step, cls: r.cls, code: r.code, reason: r.reason, until: r.until, reopens: r.reopens, episodes: r.episodes, escalated: r.escalated, skips: r.skips })),
      open: Object.values(keys).filter(r => !r.blocked).map(r => ({ step: r.step, cls: r.cls, code: r.code, fails: r.fails })), recent: ring.slice(-8).map(e => `${e.id}:${e.cls}`), explores: explores.length, stats: { ...stats, byClass: { ...stats.byClass }, reopenedBy: { ...stats.reopenedBy } } }
  }
  return { record, blocked, holds, approach, takeApproach, promoted, snapshot, restore, status, stats, clear() { keys = {}; ring = []; streaks = {}; explores = [] }, get keys() { return keys } }
}

module.exports = { LIMITS, CLASS, UNAVAIL, DEPS, classify, progressed, invSig, trim, prereqSteps, createPolicy, family }
