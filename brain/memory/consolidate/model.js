// brain/memory/consolidate/model: bounded, evidence-linked experience for ONE world and ONE player (issue #450, roadmap #439 R2). Docs: docs/EXPERIENCE-MEMORY.md.
//
//   episodes     what happened, deduplicated: the same failure for the same reason at the same place is one record with a count, not forty lines
//   facts        what is believed now about a subject (route:a->b#status = abandoned), with the source, a confidence that ages, and the history of what it replaced
//   procedures   lessons earned from repeated, consistent failure ("do not retry step:x near site:y while <reason> holds"), revoked by a later success
//   promises     what the player has promised somebody; kept until kept, broken or released, never forgotten by a restart or a cap
//
// Every record carries `ev`: up to five pieces of evidence (id, time, source, kind, text) that a reader can check against the journal. A record with no evidence is refused.
// Nothing here calls a model, the network, the world or the planner; time is injected (`now`). All tables are capped; the sweep drops the weakest first and never an open promise.
'use strict'
const I = require('../world/ids')
const T = require('./text')

const CAPS = { episodes: 250, facts: 200, procedures: 60, promises: 120, okStats: 200, seen: 3000, contradictions: 100, reports: 20, hist: 6, ev: 5, text: 160, recall: 20 }
const HALF_LIFE = { fact: 14 * T.DAY, status: 30 * T.DAY, episode: 30 * T.DAY, procedure: 30 * T.DAY }
const STALE_CONF = 0.35, EXPIRE_CONF = 0.08
const NEAR_RADIUS = 48, POS_FRESH_MS = 30 * 60000
const MIN_FAILS = 3                                        // a lesson needs this many separate, consistent failures
const RANK = { self: 4, observed: 3, told: 2, legacy: 1, inferred: 0 }
const BASE = { self: 0.95, observed: 0.85, told: 0.6, legacy: 0.5, inferred: 0.3 }
const FAIL_OUTS = new Set(['fail', 'error', 'timeout', 'aborted', 'parked'])
const OWNERS = /^[a-z0-9_.-]{1,40}$/

function createExperience({ store, world, player, now = Date.now, log = () => {}, places = () => [], cfg = {} }) {
  const D = store.data
  const caps = Object.assign({}, CAPS, cfg.caps || {})
  const seen = new Set(D.seen)
  const nowT = () => now()
  const touch = () => store.touch()

  const reject = (why, code = 'invalid') => { D.rejected[code] = (D.rejected[code] || 0) + 1; D.rejected.last = { code, why: String(why).slice(0, 120), t: nowT() }; return { ok: false, code, why } }
  const log1 = (c) => { D.contradictions.unshift(c); if (D.contradictions.length > caps.contradictions) D.contradictions.length = caps.contradictions }

  // ---------- evidence ----------
  // The id is a function of the source, the kind, the time and the content: the same journal line read twice is the same evidence.
  function evidence({ src = 'journal', k, at, text, raw }) {
    return { id: 'e-' + T.h(`${src}|${k}|${at}|${raw != null ? raw : text}`), at, src, k, text: T.redact(text, caps.text) }
  }
  function pushEv(rec, ev) {
    if (!ev || rec.ev.some(e => e.id === ev.id)) return
    rec.ev.push(ev)
    if (rec.ev.length > caps.ev) rec.ev.splice(1, rec.ev.length - caps.ev)           // the first and the newest stay; the middle goes
  }

  // ---------- where: the nearest named place, so "the mine step failed" can become "failed near site:iron-east" ----------
  function nearPlace(pos) {
    const p = Array.isArray(pos) ? { x: pos[0], y: pos[1], z: pos[2] } : pos
    if (!I.isPos(p)) return null
    let best = null, bd = NEAR_RADIUS
    for (const pl of places() || []) {
      if (!pl || !pl.name || !I.isPos(pl) || I.normDim(pl.dim) !== 'overworld') continue
      const d = I.dist(p, pl); if (d <= bd) { bd = d; best = pl }
    }
    if (best) return T.normSubject(String(best.name))
    return null
  }
  const areaOf = (pos) => { const p = Array.isArray(pos) ? { x: pos[0], y: pos[1], z: pos[2] } : pos; return I.isPos(p) ? `area:overworld|${Math.floor(p.x / 32)}|${Math.floor(p.z / 32)}` : null }

  // ---------- episodes ----------
  function addEpisode({ kind, subject, near = null, outcome, why, at, pos = null, ev, day = null, vis = 'public' }) {
    const reason = T.reasonKey(why)
    const id = 'ep-' + T.h(`${kind}|${subject}|${near || ''}|${outcome}|${reason}`)
    let e = D.episodes[id]
    if (!e) e = D.episodes[id] = { id, kind, subject, near, outcome, reason, why: T.redact(why, caps.text) || 'no reason recorded', n: 0, t0: at, t: at, pos: null, days: [], ev: [], vis }
    e.n++; e.t0 = Math.min(e.t0, at)
    if (at >= e.t) { e.t = at; if (why) e.why = T.redact(why, caps.text) || e.why; if (pos) e.pos = pos }
    if (Number.isFinite(day) && !e.days.includes(day)) { e.days.push(day); if (e.days.length > 10) e.days.shift() }
    pushEv(e, ev)
    return e
  }
  const okKey = (subject, near) => `${subject}@${near || ''}`
  function addOk(subject, near, at, ev) {
    const k = okKey(subject, near), s = D.okStats[k] || (D.okStats[k] = { subject, near, n: 0, t: 0, ev: [] })
    s.n++; if (at >= s.t) s.t = at; pushEv(s, ev)
    const keys = Object.keys(D.okStats)
    if (keys.length > caps.okStats) { keys.sort((a, b) => D.okStats[a].t - D.okStats[b].t); for (const x of keys.slice(0, keys.length - caps.okStats)) delete D.okStats[x] }
  }

  // ---------- facts: contradictions resolved with provenance ----------
  // rank: self 4 (its own act or body), observed 3 (a recorded outcome), told 2, legacy 1, inferred 0.
  // * two first-hand records (rank 3 or 4): the newer wins, because it is simply the state of the world now
  // * otherwise the stronger source wins; a weaker newer claim is refused (and logged) unless the belief it contradicts has aged below the stale line
  // * news older than the held record never replaces it (it is kept in the history as `late-refused`)
  function setFact({ subject, attr, value, why = null, src = 'observed', at, ev, vis = 'public' }) {
    if (!(src in RANK)) return reject('unknown fact source ' + src)
    if (!ev) return reject('a fact needs evidence')
    const key = `${subject}#${attr}`, rank = RANK[src], w = why ? T.redact(why, caps.text) : null
    const f = D.facts[key]
    if (!f) { D.facts[key] = { id: 'ft-' + T.h(key), key, subject, attr, value, why: w, src, rank, t0: at, t: at, cf: BASE[src], n: 1, ev: [ev], hist: [], vis, disputed: null }; return { ok: true, created: true } }
    if (f.value === value) {
      f.n++; f.cf = Math.min(0.99, Math.max(f.cf, BASE[src]) + (1 - f.cf) * 0.1); pushEv(f, ev)
      if (at >= f.t) { f.t = at; if (w) f.why = w; f.src = rank >= f.rank ? src : f.src; f.rank = Math.max(f.rank, rank) }
      if (f.disputed && f.disputed.at < at) f.disputed = null
      return { ok: true, confirmed: true }
    }
    const was = { value: f.value, why: f.why, src: f.src, at: f.t, ev: f.ev.map(e => e.id).slice(-2) }
    if (at < f.t - 1000) {
      f.hist.unshift({ ...{ value, why: w, src, at, ev: [ev.id] }, status: 'late-refused' }); f.hist.length = Math.min(f.hist.length, caps.hist)
      log1({ t: nowT(), key, was: f.value, now: value, by: src, rule: 'late-refused', ev: ev.id }); D.rejected.late++; D.rejected.last = { code: 'late', why: key, t: nowT() }
      return { ok: true, rejected: 'late' }
    }
    const firstHand = rank >= 3 && f.rank >= 3, stale = T.effConf(f.cf, f.t, nowT(), HALF_LIFE[attr === 'status' ? 'status' : 'fact']) < STALE_CONF
    if (firstHand || rank >= f.rank || stale) {
      const rule = firstHand ? 'newer-first-hand' : rank >= f.rank ? 'stronger-source' : 'stale-yielded'
      f.hist.unshift({ ...was, by: ev.id, rule }); if (f.hist.length > caps.hist) f.hist.length = caps.hist
      log1({ t: nowT(), key, was: f.value, now: value, by: src, rule, ev: ev.id })
      Object.assign(f, { value, why: w, src, rank, t: at, cf: BASE[src], n: 1, disputed: null }); pushEv(f, ev)
      return { ok: true, replaced: true, rule }
    }
    f.disputed = { value, why: w, src, at, ev: ev.id }
    log1({ t: nowT(), key, was: f.value, now: value, by: src, rule: 'refused-weaker', ev: ev.id, rejected: true }); D.rejected.weaker++; D.rejected.last = { code: 'weaker', why: key, t: nowT() }
    return { ok: true, rejected: 'weaker' }
  }

  // ---------- promises: kept across restarts and caps ----------
  const promiseId = (to, text) => 'pm-' + T.h(`${to}|${T.reasonKey(text)}`)
  function promiseMake({ text, to = 'walter', due = null, vis = 'private', at = nowT(), ev = null, src = 'self', need = null }) {
    const body = T.redact(text, 200), who = String(to == null ? '' : to).toLowerCase().trim()
    if (body.length < 4) return reject('a promise needs words')
    if (!OWNERS.test(who)) return reject('a promise needs a plain name of who it is made to')
    const id = promiseId(who, body), e = ev || evidence({ src: 'direct', k: 'promise', at, text: body })
    // need (optional, issue #463): the units this promise commits, { item, n }, so whoever offers that item can see what is already spoken for. A malformed one is dropped, never guessed.
    const nd = need && typeof need === 'object' && /^[a-z0-9_]{1,48}$/.test(String(need.item)) && Number.isSafeInteger(need.n) && need.n > 0 && need.n <= 100000 ? { item: String(need.item), n: need.n } : null
    let p = D.promises[id]
    if (p) {
      if (p.status === 'open') { p.n++; pushEv(p, e); if (Number.isFinite(due) && (!p.due || due > p.due)) p.due = due; touch(); return { ok: true, id, again: true } }
      p.hist.unshift({ status: p.status, closed: p.closed, why: p.why }); p.hist.length = Math.min(p.hist.length, caps.hist)
      Object.assign(p, { text: body, status: 'open', made: at, closed: null, why: null, due: Number.isFinite(due) ? due : null, n: p.n + 1 }); if (nd) p.need = nd; else delete p.need; pushEv(p, e); touch(); return { ok: true, id, reopened: true }
    }
    if (Object.keys(D.promises).length >= caps.promises) {
      const closed = Object.values(D.promises).filter(x => x.status !== 'open').sort((a, b) => (a.closed || 0) - (b.closed || 0))
      if (!closed.length) return reject('every promise slot holds an open promise: keep, break or release one first', 'promiseCap')       // an open promise is never dropped to make room
      delete D.promises[closed[0].id]
    }
    D.promises[id] = { id, text: body, to: who, made: at, due: Number.isFinite(due) ? due : null, status: 'open', closed: null, why: null, src, vis: vis === 'shared' ? 'shared' : 'private', n: 1, ev: [e], hist: [], ...(nd ? { need: nd } : {}) }
    touch(); return { ok: true, id }
  }
  function promiseClose(ref, status, why, at = nowT(), ev = null) {
    const p = findPromise(ref)
    if (!p) return reject('no such promise', 'invalid')
    if (p.status !== 'open') return { ok: true, id: p.id, already: p.status }
    if (status !== 'kept' && String(why || '').trim().length < 4) return reject('breaking or releasing a promise needs a reason, said honestly')
    p.status = status; p.closed = at; p.why = why ? T.redact(why, caps.text) : null; pushEv(p, ev || evidence({ src: 'direct', k: 'promise-' + status, at, text: `${status}: ${p.text}` }))
    touch(); return { ok: true, id: p.id, status }
  }
  function findPromise(ref) {
    if (!ref) return null
    if (typeof ref === 'object') ref = ref.id || ref.text
    const s = String(ref); if (D.promises[s]) return D.promises[s]
    const open = Object.values(D.promises).filter(p => p.status === 'open'), k = T.reasonKey(s)
    return open.find(p => T.reasonKey(p.text) === k) || open.find(p => p.text.toLowerCase().includes(s.toLowerCase().trim())) || Object.values(D.promises).find(p => T.reasonKey(p.text) === k) || null
  }
  const promiseView = (p, t = nowT()) => ({ id: p.id, text: p.text, to: p.to, made: p.made, due: p.due, status: p.status, overdue: p.status === 'open' && p.due != null && t > p.due, closed: p.closed, why: p.why, vis: p.vis, n: p.n, ev: p.ev.slice(), hist: p.hist.slice(), ...(p.need ? { need: { ...p.need } } : {}) })
  function promises(q = {}) {
    const t = nowT(), want = q.status || null
    return Object.values(D.promises).filter(p => (!want || p.status === want) && (!q.to || p.to === String(q.to).toLowerCase())).sort((a, b) => (a.status === 'open' ? 0 : 1) - (b.status === 'open' ? 0 : 1) || (a.due ?? Infinity) - (b.due ?? Infinity) || b.made - a.made).map(p => promiseView(p, t))
  }

  // ---------- ingest: one event of the journal's shape ({ at, k, ... }) ----------
  // The accepted kinds and what they mean are in docs/EXPERIENCE-MEMORY.md. Anything else (chat, items, flags, free time) is never taken in.
  function ingest(e, { src = 'journal', legacy = false, raw = null } = {}) {
    if (!e || typeof e !== 'object' || typeof e.k !== 'string') return reject('not an event')
    if (e.world != null && String(e.world) !== world.id) return reject('event names another world', 'foreignWorld')
    if (e.player != null && String(e.player).toLowerCase() !== player) return reject('event names another player', 'foreignPlayer')
    const at = typeof e.at === 'number' ? e.at : Date.parse(e.at)
    if (!Number.isFinite(at)) return reject('event has no time')
    if (at > nowT() + 60000) return reject('event is from the future')
    const text = summary(e), ev = evidence({ src: legacy ? 'legacy' : src, k: e.k, at, text, raw: raw != null ? raw : JSON.stringify(e) })
    if (seen.has(ev.id)) return { ok: true, duplicate: true }
    const r = apply(e, at, ev, legacy)
    if (r && r.ok && !r.ignored) { seen.add(ev.id); D.seen.push(ev.id); if (D.seen.length > caps.seen) { for (const x of D.seen.splice(0, D.seen.length - caps.seen)) seen.delete(x) }; touch() }
    return r || { ok: true, ignored: true }
  }
  function summary(e) {
    switch (e.k) {
      case 'result': return `${e.step} ended ${e.out}${e.why ? ': ' + e.why : ''}`
      case 'death': return `died: ${e.cause || 'unknown'}${e.doing ? ' while ' + e.doing : ''}`
      case 'alarm': return `${e.type} ${e.ev}${e.cause ? ': ' + e.cause : ''}${e.step ? ' in ' + e.step : ''}`
      case 'abandon': case 'resume': case 'visit': return `${e.k} ${e.subject}${e.why ? ': ' + e.why : ''}`
      case 'fact': return `${e.subject} ${e.attr} = ${e.value}${e.why ? ': ' + e.why : ''}`
      case 'promise': case 'promise-kept': case 'promise-broken': case 'promise-released': return `${e.k}: ${e.text || e.id || ''}`
      default: return String(e.k)
    }
  }
  function apply(e, at, ev, legacy) {
    const src = legacy ? 'legacy' : 'observed', day = Number.isFinite(e.day) ? e.day : null
    const lastPos = () => { const lp = D.cursor.lastPos; return lp && at - lp.at <= POS_FRESH_MS && at >= lp.at ? lp.pos : null }
    switch (e.k) {
      case 'step': { if (Array.isArray(e.pos) && e.pos.length === 3 && e.pos.every(Number.isFinite)) { if (!D.cursor.lastPos || at >= D.cursor.lastPos.at) D.cursor.lastPos = { at, pos: e.pos } } return { ok: true, ignored: true } }
      case 'result': {
        const step = e.step ? T.normSubject('step:' + e.step) : null; if (!step) return reject('result without a step')
        const pos = lastPos(), near = pos ? nearPlace(pos) : null, out = String(e.out || 'ok')
        if (!FAIL_OUTS.has(out)) { addOk(step, near, at, ev); return { ok: true, ok1: true } }
        addEpisode({ kind: 'fail', subject: step, near, outcome: out, why: e.why || out, at, pos, ev, day }); return { ok: true }
      }
      case 'death': {
        const pos = Array.isArray(e.pos) && e.pos.length === 3 && e.pos.every(Number.isFinite) ? e.pos : null
        const subject = (pos && nearPlace(pos)) || areaOf(pos); if (!subject) return reject('a death needs a place')
        addEpisode({ kind: 'death', subject, outcome: 'died', why: e.cause || 'unknown', at, pos, ev, day })
        setFact({ subject, attr: 'danger', value: 'deadly', why: e.cause || null, src: legacy ? 'legacy' : 'self', at, ev }); return { ok: true }
      }
      case 'alarm': {
        if (e.ev !== 'raised') return { ok: true, ignored: true }
        const subject = e.step ? T.normSubject('step:' + e.step) : T.normSubject('step:' + String(e.type || 'alarm').toLowerCase()); const pos = Array.isArray(e.pos) && e.pos.length === 3 ? e.pos : lastPos()
        addEpisode({ kind: 'stall', subject, near: pos ? nearPlace(pos) : null, outcome: 'stalled', why: e.cause || e.type || 'stalled', at, pos, ev, day }); return { ok: true }
      }
      case 'abandon': {
        const subject = T.normSubject(e.subject); if (!subject) return reject('abandon needs a subject')
        const why = e.why ? String(e.why) : null, pos = Array.isArray(e.pos) && e.pos.length === 3 ? e.pos : null
        addEpisode({ kind: 'abandon', subject, outcome: 'abandoned', why: why || 'no reason recorded', at, pos, ev, day })
        const r = setFact({ subject, attr: 'status', value: 'abandoned', why, src, at, ev }); return r.ok ? { ...r, episode: true } : r
      }
      case 'resume': case 'visit': {
        const subject = T.normSubject(e.subject); if (!subject) return reject(e.k + ' needs a subject')
        addOk(subject, null, at, ev)
        const r = setFact({ subject, attr: 'status', value: 'active', why: e.why || null, src, at, ev }); return r.ok ? { ...r, episode: true } : r
      }
      case 'fact': {
        const subject = T.normSubject(e.subject); if (!subject || !/^[a-z][a-z0-9_-]{0,23}$/.test(String(e.attr || ''))) return reject('a fact needs a subject and an attribute')
        const value = typeof e.value === 'string' ? e.value.slice(0, 60) : typeof e.value === 'boolean' || Number.isFinite(e.value) ? e.value : null; if (value == null) return reject('a fact needs a plain value')
        const fsrc = e.src in RANK && e.src !== 'self' ? e.src : src
        return setFact({ subject, attr: e.attr, value, why: e.why || null, src: fsrc, at, ev, vis: fsrc === 'told' ? 'private' : (e.vis === 'private' ? 'private' : 'public') })
      }
      case 'promise': return promiseMake({ text: e.text, to: e.to || 'walter', due: Number.isFinite(e.due) ? e.due : Number.isFinite(Date.parse(e.due)) ? Date.parse(e.due) : null, vis: e.vis, at, ev })
      case 'promise-kept': return promiseClose(e.id || e.text, 'kept', e.why, at, ev)
      case 'promise-broken': return promiseClose(e.id || e.text, 'broken', e.why, at, ev)
      case 'promise-released': return promiseClose(e.id || e.text, 'released', e.why, at, ev)
      default: return { ok: true, ignored: true }
    }
  }

  // ---------- consolidation: dedupe was done on the way in; this derives lessons, ages beliefs and enforces the caps ----------
  function consolidate() {
    const t = nowT(), rep = { at: t, lessons: { new: 0, revoked: 0, reactivated: 0 }, dropped: { episodes: 0, facts: 0, procedures: 0, promises: 0 } }
    for (const e of Object.values(D.episodes)) {
      if (e.kind !== 'fail' && e.kind !== 'stall') continue
      const pid = 'pc-' + T.h(`${e.subject}|${e.near || ''}|${e.reason}`), ok = D.okStats[okKey(e.subject, e.near)] || null
      let p = D.procedures[pid]
      if (!p) {
        if (e.n < MIN_FAILS || e.ev.length < 1) continue
        if (ok && ok.t > e.t) continue                                                        // it has worked since: nothing to warn about
        p = D.procedures[pid] = { id: pid, kind: 'avoid', subject: e.subject, near: e.near, reason: e.reason, why: e.why, advice: advice(e), n: e.n, t0: e.t0, t: e.t, cf: 0, status: 'active', ev: e.ev.slice(), hist: [], vis: e.vis }
        p.cf = lessonConf(e.n); rep.lessons.new++; continue
      }
      const grew = e.n > p.n || e.t > p.t
      p.n = e.n; p.t = Math.max(p.t, e.t); p.why = e.why; p.ev = e.ev.slice(); p.cf = lessonConf(e.n)
      if (p.status === 'active' && ok && ok.t > e.t) {
        p.status = 'revoked'; p.hist.unshift({ status: 'revoked', at: ok.t, by: ok.ev.map(x => x.id).slice(-1)[0] || null, why: 'it worked after the last failure' }); p.hist.length = Math.min(p.hist.length, caps.hist)
        log1({ t, key: p.id, was: 'avoid', now: 'revoked', by: 'observed', rule: 'success-after-failure', ev: ok.ev.slice(-1)[0] ? ok.ev.slice(-1)[0].id : null }); rep.lessons.revoked++
      } else if (p.status === 'revoked' && grew && !(ok && ok.t > e.t)) {
        p.status = 'active'; p.hist.unshift({ status: 'reactivated', at: e.t, why: 'failed again' }); p.hist.length = Math.min(p.hist.length, caps.hist); rep.lessons.reactivated++
      }
    }
    // age: beliefs that fell below the expiry line are dropped; over a cap, the weakest go
    for (const [id, f] of Object.entries(D.facts)) if (T.effConf(f.cf, f.t, t, HALF_LIFE[f.attr === 'status' ? 'status' : 'fact']) < EXPIRE_CONF) { delete D.facts[id]; rep.dropped.facts++ }
    for (const [id, p] of Object.entries(D.procedures)) if (T.effConf(p.cf, p.t, t, HALF_LIFE.procedure) < EXPIRE_CONF) { delete D.procedures[id]; rep.dropped.procedures++ }
    for (const [id, e] of Object.entries(D.episodes)) if (T.effConf(0.9, e.t, t, HALF_LIFE.episode * Math.max(1, Math.log2(1 + e.n))) < EXPIRE_CONF) { delete D.episodes[id]; rep.dropped.episodes++ }
    trim(D.episodes, caps.episodes, (e) => e.n * Math.pow(0.5, (t - e.t) / HALF_LIFE.episode), rep.dropped, 'episodes')
    trim(D.facts, caps.facts, (f) => f.cf * f.n * Math.pow(0.5, (t - f.t) / HALF_LIFE.fact), rep.dropped, 'facts')
    trim(D.procedures, caps.procedures, (p) => (p.status === 'active' ? 2 : 1) * p.cf * Math.pow(0.5, (t - p.t) / HALF_LIFE.procedure), rep.dropped, 'procedures')
    const closed = Object.values(D.promises).filter(p => p.status !== 'open')
    const closedCap = Math.max(10, caps.promises - Object.values(D.promises).filter(p => p.status === 'open').length)
    if (closed.length > closedCap) { closed.sort((a, b) => (a.closed || 0) - (b.closed || 0)); for (const p of closed.slice(0, closed.length - closedCap)) { delete D.promises[p.id]; rep.dropped.promises++ } }
    D.reports.unshift({ ...rep, counts: counts() }); D.reports.length = Math.min(D.reports.length, caps.reports)
    touch(); return rep
  }
  function trim(table, cap, score, dropped, name) {
    const ids = Object.keys(table); if (ids.length <= cap) return
    ids.sort((a, b) => score(table[a]) - score(table[b]))
    for (const id of ids.slice(0, ids.length - cap)) { delete table[id]; dropped[name]++ }
  }
  const lessonConf = (n) => Math.min(0.9, 0.35 + 0.1 * n)
  function advice(e) { return `do not retry ${e.subject}${e.near ? ' near ' + e.near : ''} for "${e.why}" until something relevant has changed (check it first, then try once)` }
  const counts = () => ({ episodes: Object.keys(D.episodes).length, facts: Object.keys(D.facts).length, procedures: Object.keys(D.procedures).length, promises: Object.keys(D.promises).length, openPromises: Object.values(D.promises).filter(p => p.status === 'open').length })

  // ---------- recall ----------
  const tokens = (s) => String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter(x => x.length > 1)
  const dated = (t) => T.iso(t).slice(0, 16).replace('T', ' ')
  const status = (conf) => (conf < EXPIRE_CONF ? 'expired' : conf < STALE_CONF ? 'stale' : 'fresh')
  function views() {
    const t = nowT(), out = []
    for (const e of Object.values(D.episodes)) { const c = T.effConf(0.9, e.t, t, HALF_LIFE.episode); out.push({ id: e.id, kind: 'episode', subject: e.subject, near: e.near, vis: e.vis, conf: c, n: e.n, t0: e.t0, t: e.t, text: `${e.subject}${e.near ? ' near ' + e.near : ''} ${e.outcome}: ${e.why}${e.n > 1 ? ` (x${e.n}, ${dated(e.t0)} to ${dated(e.t)})` : ` (${dated(e.t)})`}`, ev: e.ev, rec: e }) }
    for (const f of Object.values(D.facts)) { const c = T.effConf(f.cf, f.t, t, HALF_LIFE[f.attr === 'status' ? 'status' : 'fact']); out.push({ id: f.id, kind: 'fact', subject: f.subject, near: null, vis: f.vis, conf: c, n: f.n, t0: f.t0, t: f.t, text: `${f.subject} ${f.attr} is ${f.value}${f.why ? ' (' + f.why + ')' : ''} per ${f.src}${f.hist.length ? `; replaced ${f.hist.length} earlier claim${f.hist.length > 1 ? 's' : ''}` : ''}`, ev: f.ev, rec: f }) }
    for (const p of Object.values(D.procedures)) { const c = T.effConf(p.cf, p.t, t, HALF_LIFE.procedure); out.push({ id: p.id, kind: 'procedure', subject: p.subject, near: p.near, vis: p.vis, conf: c, n: p.n, t0: p.t0, t: p.t, text: `${p.status === 'active' ? '' : '(' + p.status + ') '}${p.advice}; ${p.n} failures, last ${dated(p.t)}`, ev: p.ev, rec: p }) }
    for (const p of Object.values(D.promises)) out.push({ id: p.id, kind: 'promise', subject: null, near: null, vis: p.vis, conf: 1, n: p.n, t0: p.made, t: p.closed || p.made, text: `promised ${p.to}: ${p.text} [${p.status}${p.status === 'open' && p.due != null && t > p.due ? ', overdue' : ''}${p.why ? ': ' + p.why : ''}]`, ev: p.ev, rec: p })
    return out
  }
  const item = (v) => ({ id: v.id, kind: v.kind, subject: v.subject, near: v.near, text: v.text, conf: Math.round(v.conf * 100) / 100, status: v.kind === 'promise' ? v.rec.status : status(v.conf), n: v.n, firstAt: v.t0, lastAt: v.t, evidence: v.ev.map(e => ({ ...e })), ...(v.kind === 'fact' && v.rec.hist.length ? { history: v.rec.hist.map(h => ({ ...h })) } : {}), ...(v.kind === 'fact' && v.rec.disputed ? { disputed: { ...v.rec.disputed } } : {}), ...(v.kind === 'procedure' ? { lesson: v.rec.status, advice: v.rec.advice } : {}) })
  // recall({ q?, subject?, kind?, max?, includeStale?, shareable? }): what the player remembers that matches, strongest first, each with its evidence.
  // `shareable` leaves out private records: it is how anything that leaves the player (a brief, a log line) reads this memory.
  function recall(q = {}) {
    const max = Math.max(1, Math.min(caps.recall, q.max || 8)), want = tokens(q.q), kinds = q.kind ? [].concat(q.kind) : null
    let list = views().filter(v => (!kinds || kinds.includes(v.kind)) && (!q.shareable || v.vis !== 'private') && v.conf >= EXPIRE_CONF && (q.includeStale !== false || v.conf >= STALE_CONF))
    if (q.subject) list = list.filter(v => v.subject && T.matchesQuery(v, q.subject))
    if (want.length) {
      list = list.map(v => { const blob = tokens(`${v.subject || ''} ${v.near || ''} ${v.text}`); const hit = want.filter(w => blob.includes(w)).length; return { v, s: hit / want.length } }).filter(x => x.s > 0).map(x => ({ ...x.v, score: x.s * (0.3 + x.v.conf) }))
    } else list = list.map(v => ({ ...v, score: v.conf * Math.min(1, 0.4 + 0.15 * v.n) }))
    list.sort((a, b) => b.score - a.score || b.t - a.t)
    const items = list.slice(0, max).map(item)
    return { verdict: items.length ? 'found' : 'unknown', items, total: list.length, note: items.length ? undefined : 'nothing recorded matches: this player has no memory of it (that says nothing about the world)' }
  }

  // why({ subject }) / why('site:iron-east'): why was this route or site abandoned? Answers only from recorded abandonment events. Unknown stays unknown.
  function why(q) {
    const subject = typeof q === 'object' && q ? q.subject : q, shareable = !!(q && q.shareable)
    if (!subject || !T.normSubject(subject)) return { subject: subject || null, known: false, verdict: 'unknown', answer: 'unknown: no subject given', reasons: [], related: [] }
    const eps = Object.values(D.episodes).filter(e => T.matchesQuery(e, subject) && (!shareable || e.vis !== 'private'))
    const facts = Object.values(D.facts).filter(f => f.attr === 'status' && T.matchesQuery(f, subject) && (!shareable || f.vis !== 'private'))
    const prefer = (x) => ({ site: 0, route: 1, place: 2, area: 3, step: 4, resource: 5 }[x.subject.split(':')[0]] ?? 9)
    const aband = eps.filter(e => e.kind === 'abandon'), wasAband = (f) => f.value === 'abandoned' || f.hist.some(h => h.value === 'abandoned'), subjects = [...new Set([...aband.map(e => e.subject), ...facts.filter(wasAband).map(f => f.subject)])].sort((a, b) => prefer({ subject: a }) - prefer({ subject: b }))
    const related = eps.filter(e => e.kind !== 'abandon').sort((a, b) => b.t - a.t).slice(0, 4).map(e => ({ id: e.id, text: `${e.subject}${e.near ? ' near ' + e.near : ''} ${e.outcome}: ${e.why} (x${e.n}, last ${dated(e.t)})`, evidence: e.ev.map(x => ({ ...x })) }))
    if (!subjects.length) {
      return { subject, known: false, verdict: 'unknown', answer: related.length ? `unknown: I have no record that I abandoned ${subject}. I do remember ${related.length} related trouble${related.length > 1 ? 's' : ''}, but trouble is not a decision.` : `unknown: I have no record about ${subject}.`, reasons: [], related }
    }
    const main = subjects[0], f = facts.find(x => x.subject === main) || null, mine = aband.filter(e => e.subject === main).sort((a, b) => b.t - a.t)
    const reasons = mine.map(e => ({ reason: e.why, n: e.n, firstAt: e.t0, lastAt: e.t, evidence: e.ev.map(x => ({ ...x })) }))
    if (!reasons.length && f) reasons.push({ reason: f.why || 'no reason recorded', n: f.n, firstAt: f.t0, lastAt: f.t, evidence: f.ev.map(x => ({ ...x })) })
    const t = nowT(), conf = f ? T.effConf(f.cf, f.t, t, HALF_LIFE.status) : null
    const resumed = !!f && f.value === 'active'
    const known = reasons.length > 0 && !(reasons.length === 1 && reasons[0].reason === 'no reason recorded')
    const verdict = resumed ? 'resumed' : 'abandoned'
    const top = reasons.find(r => r.reason !== 'no reason recorded') || reasons[0]
    const answer = resumed
      ? `${main} was abandoned${top ? ` (${top.reason}, ${dated(top.lastAt)})` : ''} but I went back to it afterwards (${dated(f.t)})`
      : known ? `I abandoned ${main} because ${top.reason}${top.n > 1 ? ` (${top.n} times, last ${dated(top.lastAt)})` : ` (${dated(top.lastAt)})`}${reasons.length > 1 ? `; also: ${reasons.slice(1, 3).map(r => r.reason).join('; ')}` : ''}`
        : `I abandoned ${main}, but no reason was recorded: the reason is unknown`
    return { subject: main, known, verdict, status: f ? f.value : 'abandoned', answer: (conf != null && conf < STALE_CONF ? 'long ago, and it may have changed: ' : '') + answer, stale: conf != null && conf < STALE_CONF, conf: conf != null ? Math.round(conf * 100) / 100 : null, reasons, history: f ? f.hist.map(x => ({ ...x })) : [], other: subjects.slice(1), related }
  }

  // The few lines anything outside the player may read (the dawn brief, reflect text): shareable records only, newest evidence first, never a private promise's words.
  function forBrief({ max = 5 } = {}) {
    const t = nowT(), lines = []
    const procs = Object.values(D.procedures).filter(p => p.status === 'active' && p.vis !== 'private' && T.effConf(p.cf, p.t, t, HALF_LIFE.procedure) >= STALE_CONF).sort((a, b) => b.cf - a.cf || b.t - a.t).slice(0, 3)
    for (const p of procs) lines.push(`lesson: ${p.advice}; ${p.n} failures, ${p.ev.length} evidence`)
    const ab = Object.values(D.facts).filter(f => f.attr === 'status' && f.value === 'abandoned' && f.vis !== 'private' && T.effConf(f.cf, f.t, t, HALF_LIFE.status) >= STALE_CONF).sort((a, b) => b.t - a.t).slice(0, 2)
    for (const f of ab) lines.push(`abandoned: ${f.subject}${f.why ? ' because ' + f.why : ' (reason unknown)'}`)
    const open = Object.values(D.promises).filter(p => p.status === 'open'), overdue = open.filter(p => p.due != null && t > p.due)
    for (const p of open.filter(p => p.vis === 'shared').slice(0, 2)) lines.push(`promise to ${p.to}: ${p.text}${p.due != null && t > p.due ? ' (overdue)' : ''}`)
    const priv = open.filter(p => p.vis !== 'shared')
    if (priv.length) lines.push(`${priv.length} private promise${priv.length > 1 ? 's' : ''} open${overdue.filter(p => p.vis !== 'shared').length ? `, ${overdue.filter(p => p.vis !== 'shared').length} overdue` : ''} (kept by the player, not shown)`)
    return lines.length ? { lines: lines.slice(0, max), counts: counts() } : null
  }
  const digest = () => ({ v: 1, world: world.id, player, ...counts(), rejected: D.rejected, contradictions: D.contradictions.length, lastPass: D.reports[0] || null, file: store.file, loaded: store.status.loaded, readOnly: store.status.readOnly, quarantined: store.status.quarantined })

  return {
    world, player, data: D, store,
    ingest, consolidate, recall, why, forBrief, digest, counts,
    learn: (o) => { const subject = T.normSubject(o && o.subject); if (!subject) return reject('a fact needs a subject'); const at = o.at != null ? o.at : nowT(); const ev = evidence({ src: 'direct', k: 'fact', at, text: `${subject} ${o.attr} = ${o.value}${o.why ? ': ' + o.why : ''}` }); const r = setFact({ subject, attr: String(o.attr || '').slice(0, 24), value: o.value, why: o.why, src: o.src || 'observed', at, ev, vis: o.vis === 'private' || o.src === 'told' ? 'private' : 'public' }); touch(); return r },
    promise: { make: promiseMake, keep: (ref, why) => promiseClose(ref, 'kept', why), break: (ref, why) => promiseClose(ref, 'broken', why), release: (ref, why) => promiseClose(ref, 'released', why), list: promises, get: (ref) => { const p = findPromise(ref); return p ? promiseView(p) : null } },
    promises, contradictions: () => D.contradictions.slice(),
    dispose: () => store.dispose()
  }
}

module.exports = { createExperience, CAPS, HALF_LIFE, RANK, MIN_FAILS, STALE_CONF, EXPIRE_CONF }
