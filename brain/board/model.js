// brain/board/model: the rules of the shared board (issue #462, roadmap #439 R4). PURE: no files, no clock, no bot, no process. Everything the board "knows" is
// derived by replaying its journal through step(), so the same journal always gives the same board, whoever reads it and whenever.
//
// What is on a board (all of it voluntarily published by its OWNER, a writer named in the board's header):
//   fact     a thing the owner chose to say ("iron seen here", "this chest is open to anyone"). Nothing else is ever read from the owner.
//   offer    material the owner says it could give: { item, quantity }. The owner's real stock is its own business; the board holds only this sentence.
//            `common: true`: something nobody owns (what is left in a shared chest): anyone may reserve it, the publisher too, and whoever reserved it says "taken" (fulfil) itself.
//   request  material or help the owner asks for: { item, quantity } (the request is exclusive to one claimant at a time).
// What others can do about it (never to a record's owner's property, only to the board):
//   hold     a time-limited reservation of N units of an offer, or an exclusive claim on a request. It EXPIRES: past `expiresAt` it counts for nothing.
// What the owner of the target can do: adjust its offer, retract it, revoke a hold on it, fulfil a hold (say "I handed it over").
// What a hold NEVER is: permission. Nothing here moves an item, opens a chest or lets anyone take anything; the owner decides and the world's rules still apply.
//
// Time is whatever unit the board's header names ('tick' in a campaign). A board's clock only moves forward: it is the largest `at` of any accepted event, so a writer whose
// own clock is a little behind (the world's time packet is up to a second old) can never bring a released or expired hold back.
// Races: the journal's order IS the arbitration. Events are appended one at a time (store.js holds an exclusive lock), so of two holds for the last unit the one that was
// appended first wins and the other is told `insufficient`. A retry with the same `op` returns the first answer and changes nothing (idempotency).
'use strict'
const crypto = require('crypto')

const SCHEMA = 1
const KINDS = ['fact', 'offer', 'request']
const LID_RE = /^[a-z0-9][a-z0-9_.-]{0,47}$/              // the part of a record id the owner chooses: the id is "<owner>/<lid>"
const WRITER_RE = /^[a-z][a-z0-9_-]{0,23}$/
const OP_RE = /^[A-Za-z0-9_.:-]{1,64}$/                    // the caller's idempotency key (per writer)
const ITEM_RE = /^[a-z0-9_]{1,48}$/
const TOPIC_RE = /^[a-z0-9][a-z0-9_.:-]{0,39}$/
const CREDENTIAL_LIKE = /(^|[^a-z])(token|secret|passw(or)?d|passwd|credential|api[_-]?key|auth[_-]?cache|bearer)([^a-z]|$)/i
const MAX_BODY_BYTES = 1024

// a tick is 50 ms. Limits are written into the header so every writer of one board agrees on them.
function defaultLimits(unit = 'tick') {
  const k = unit === 'ms' ? 50 : 1
  return { record: { min: 20 * k, default: 72000 * k, max: 480000 * k }, hold: { min: 20 * k, default: 6000 * k, max: 36000 * k }, maxRenewals: 10, maxOpenRecordsPerWriter: 200, maxActiveHoldsPerWriter: 20, maxQuantity: 10000, maxEvents: 20000, maxBytes: 4 * 1024 * 1024 }
}

const canon = (v) => JSON.stringify(v, (k, x) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(key => [key, x[key]])) : x)
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')
const fail = (code, reason, extra) => ({ ok: false, code, reason, ...extra })
const isInt = (n) => Number.isSafeInteger(n)

function checkHeader(h) {
  if (!h || h.t !== 'header' || h.schema !== SCHEMA) return 'not a board header of this schema'
  if (typeof h.world !== 'string' || !h.world.trim() || /unknown/i.test(h.world)) return 'a board needs a real world id'
  if (!['tick', 'ms'].includes(h.unit)) return 'unit must be tick or ms'
  if (!Array.isArray(h.writers) || h.writers.length < 1 || h.writers.some(w => !WRITER_RE.test(w)) || new Set(h.writers).size !== h.writers.length) return 'writers must be distinct ids'
  if (!h.limits || !h.limits.hold || !h.limits.record) return 'no limits'
  return null
}

function newState(header) {
  return { header, seq: 0, clock: 0, head: null, records: new Map(), holds: new Map(), ops: new Map(), writers: new Map(header.writers.map(w => [w, { events: 0, hellos: 0, pids: [], firstAt: null, lastAt: null }])), ignored: 0 }
}

// ---- derived facts (always relative to a clock)
const recordLive = (r, clock) => r.status === 'open' && clock < r.expiresAt
const holdActive = (state, h, clock) => { if (h.status !== 'active' || clock >= h.expiresAt) return false; const t = state.records.get(h.target); return !!t && recordLive(t, clock) }
function activeHolds(state, targetId, clock) { const out = []; for (const h of state.holds.values()) if (h.target === targetId && holdActive(state, h, clock)) out.push(h); return out }
function remaining(r) { return r.kind === 'request' ? 1 : r.kind === 'offer' ? r.quantity - r.consumed : 0 }
function availability(state, r, clock) {
  if (!recordLive(r, clock) || r.kind === 'fact') return 0
  const held = activeHolds(state, r.id, clock).reduce((a, h) => a + h.units, 0)
  return Math.max(0, remaining(r) - held)
}

const ttlOf = (limits, ev) => ev.ttl === undefined ? limits.default : ev.ttl
function ttlProblem(limits, ttl) { return !isInt(ttl) || ttl < limits.min || ttl > limits.max ? `ttl must be a whole number between ${limits.min} and ${limits.max}` : null }

function bodyProblem(body) {
  if (body === undefined) return null
  let s; try { s = JSON.stringify(body) } catch { return 'body is not JSON' }
  if (s === undefined) return 'body is not JSON'
  if (Buffer.byteLength(s) > MAX_BODY_BYTES) return `body is over ${MAX_BODY_BYTES} bytes`
  if (CREDENTIAL_LIKE.test(s)) return 'body looks like it carries a credential; the board never holds one'
  return null
}

const PERMISSION = { granted: false, reason: 'a reservation or claim is a note of intent, never permission: only the owner can give an item away, and the world rules (ask first, no raiding) still apply' }

// ---- the rules. step(state, ev) validates first and mutates only when the event is accepted.
// ev: { seq, at, w (writer), op, t (type), ...args }. -> { ok: true, res, noLog? } | { ok: false, code, reason }
function step(state, ev) {
  const H = state.header, L = H.limits
  if (!ev || typeof ev !== 'object') return fail('invalid', 'not an event')
  if (!H.writers.includes(ev.w)) return fail('unknown-writer', `${ev.w} is not a writer of this board`)
  if (typeof ev.op !== 'string' || !OP_RE.test(ev.op)) return fail('invalid', 'op must be 1-64 characters of letters, digits and _ . : -')
  if (!Number.isFinite(ev.at) || ev.at < 0) return fail('invalid', 'at must be a finite, non-negative number')
  const clock = Math.max(state.clock, ev.at)
  const key = `${ev.w}/${ev.op}`, payload = sha(canon(Object.fromEntries(Object.entries(ev).filter(([k]) => !['seq', 'at', 'res', 'prev', 'h'].includes(k)))))
  const seen = state.ops.get(key)
  if (seen) return seen.payload === payload ? { ok: true, duplicate: true, noLog: true, res: seen.res } : fail('op-conflict', `op ${ev.op} was used before for something else`)
  const handler = HANDLERS[ev.t]
  if (!handler) return fail('invalid', `unknown event type ${ev.t}`)
  const r = handler(state, ev, clock, L)
  if (!r.ok) return r
  if (r.noLog) return r
  state.clock = clock
  state.seq = Math.max(state.seq, ev.seq || 0)
  const w = state.writers.get(ev.w)
  w.events++; w.lastAt = clock; if (w.firstAt == null) w.firstAt = clock
  state.ops.set(key, { payload, res: r.res, seq: ev.seq })
  return r
}

const HANDLERS = {
  // a writer says it is here (which process, when). Carries nothing about the player.
  hello(state, ev, clock) {
    if (ev.pid !== undefined && !isInt(ev.pid)) return fail('invalid', 'pid must be a whole number')
    const w = state.writers.get(ev.w); w.hellos++; if (isInt(ev.pid) && !w.pids.includes(ev.pid)) w.pids.push(ev.pid)
    return { ok: true, res: { hello: true } }
  },

  publish(state, ev, clock, L) {
    if (!KINDS.includes(ev.kind)) return fail('invalid', `kind must be ${KINDS.join(', ')}`)
    if (typeof ev.lid !== 'string' || !LID_RE.test(ev.lid)) return fail('invalid', 'lid must be 1-48 characters of lowercase letters, digits and _ . -')
    const id = `${ev.w}/${ev.lid}`
    if (state.records.has(id)) return fail('exists', `${id} is already on the board (retract it first, or pick another lid)`)
    const ttl = ttlOf(L.record, ev), tp = ttlProblem(L.record, ttl); if (tp) return fail('invalid', tp)
    const bp = bodyProblem(ev.body); if (bp) return fail('invalid', bp)
    const rec = { id, kind: ev.kind, owner: ev.w, createdAt: clock, expiresAt: clock + ttl, status: 'open', seq: ev.seq || 0, body: ev.body === undefined ? null : ev.body, consumed: 0 }
    if (ev.kind === 'fact') {
      if (typeof ev.topic !== 'string' || !TOPIC_RE.test(ev.topic)) return fail('invalid', 'a fact needs a topic (1-40 characters: lowercase letters, digits and _ . : -)')
      if (ev.item !== undefined && !ITEM_RE.test(ev.item)) return fail('invalid', 'item must be a block or item id')
      rec.topic = ev.topic; if (ev.item !== undefined) rec.item = ev.item
    } else {
      if (typeof ev.item !== 'string' || !ITEM_RE.test(ev.item)) return fail('invalid', 'an offer or request needs an item id')
      if (!isInt(ev.quantity) || ev.quantity < 1 || ev.quantity > L.maxQuantity) return fail('invalid', `quantity must be a whole number from 1 to ${L.maxQuantity}`)
      if (ev.common !== undefined && (ev.kind !== 'offer' || ev.common !== true)) return fail('invalid', 'common is true, and only for an offer')
      if (ev.common) rec.common = true
      rec.item = ev.item; rec.quantity = ev.kind === 'request' ? 1 : ev.quantity; rec.wants = ev.kind === 'request' ? ev.quantity : undefined
      if (ev.topic !== undefined) { if (!TOPIC_RE.test(ev.topic)) return fail('invalid', 'bad topic'); rec.topic = ev.topic }
    }
    let open = 0; for (const r of state.records.values()) if (r.owner === ev.w && recordLive(r, clock)) open++
    if (open >= L.maxOpenRecordsPerWriter) return fail('too-many', `${ev.w} already has ${open} open records`)
    state.records.set(id, rec)
    return { ok: true, res: { id, kind: rec.kind, expiresAt: rec.expiresAt } }
  },

  // the owner changes how many units an offer holds (it took some for itself, found more). Never below what others hold now: revoke those first.
  adjust(state, ev, clock, L) {
    const r = state.records.get(ev.id)
    if (!r) return fail('no-such-record', `no record ${ev.id}`)
    if (r.owner !== ev.w) return fail('not-owner', `${ev.id} belongs to ${r.owner}`)
    if (r.kind !== 'offer' || !recordLive(r, clock)) return fail('not-open', `${ev.id} is not an open offer`)
    if (!isInt(ev.quantity) || ev.quantity < 1 || ev.quantity > L.maxQuantity) return fail('invalid', `quantity must be a whole number from 1 to ${L.maxQuantity}`)
    const held = activeHolds(state, r.id, clock).reduce((a, h) => a + h.units, 0)
    if (ev.quantity - r.consumed < held) return fail('held', `${held} units are held by others; revoke those holds first`, { held })
    r.quantity = ev.quantity
    return { ok: true, res: { id: r.id, quantity: r.quantity } }
  },

  retract(state, ev, clock) {
    const r = state.records.get(ev.id)
    if (!r) return fail('no-such-record', `no record ${ev.id}`)
    if (r.owner !== ev.w) return fail('not-owner', `${ev.id} belongs to ${r.owner}`)
    if (r.status !== 'open') return { ok: true, noLog: true, res: { id: r.id, status: r.status, noop: true } }
    r.status = 'retracted'
    return { ok: true, res: { id: r.id, status: 'retracted' } }
  },

  hold(state, ev, clock, L) {
    if (typeof ev.lid !== 'string' || !LID_RE.test(ev.lid)) return fail('invalid', 'lid must be 1-48 characters of lowercase letters, digits and _ . -')
    const id = `${ev.w}/${ev.lid}`
    if (state.holds.has(id)) return fail('exists', `${id} is already a hold`)
    const t = state.records.get(ev.target)
    if (!t) return fail('no-such-record', `no record ${ev.target}`)
    if (!recordLive(t, clock)) return fail('not-open', `${t.id} is ${t.status === 'open' ? 'expired' : t.status}`)
    if (t.kind === 'fact') return fail('not-holdable', 'a fact is information; only offers and requests can be held')
    if (t.owner === ev.w && !t.common) return fail('own-record', 'a writer cannot hold its own record (only an offer of something COMMON, that nobody owns, can be reserved by the one who published it)')
    const ttl = ttlOf(L.hold, ev), tp = ttlProblem(L.hold, ttl); if (tp) return fail('invalid', tp)
    const units = ev.units === undefined ? 1 : ev.units
    if (!isInt(units) || units < 1) return fail('invalid', 'units must be a whole number of at least 1')
    if (t.kind === 'request' && units !== 1) return fail('invalid', 'a request is claimed whole: units is 1')
    const mine = activeHolds(state, t.id, clock).find(h => h.owner === ev.w)
    if (mine) return fail('already-holding', `${ev.w} already holds ${t.id} (${mine.id}); renew or release it`, { hold: mine.id })
    let act = 0; for (const h of state.holds.values()) if (h.owner === ev.w && holdActive(state, h, clock)) act++
    if (act >= L.maxActiveHoldsPerWriter) return fail('too-many', `${ev.w} already has ${act} active holds`)
    const avail = availability(state, t, clock)
    if (units > avail) return fail('insufficient', t.kind === 'request' ? `${t.id} is already claimed` : `only ${avail} of ${t.item} left on ${t.id}`, { available: avail })
    const h = { id, target: t.id, owner: ev.w, units, createdAt: clock, expiresAt: clock + ttl, renewals: 0, status: 'active', seq: ev.seq || 0 }
    state.holds.set(id, h)
    return { ok: true, res: { id, target: t.id, kind: t.kind === 'offer' ? 'reservation' : 'claim', units, expiresAt: h.expiresAt, permission: false } }
  },

  renew(state, ev, clock, L) {
    const h = state.holds.get(ev.hold)
    if (!h) return fail('no-such-hold', `no hold ${ev.hold}`)
    if (h.owner !== ev.w) return fail('not-owner', `${ev.hold} belongs to ${h.owner}`)
    if (!holdActive(state, h, clock)) return fail('expired', `${ev.hold} is no longer active; hold the target again`)
    if (h.renewals >= L.maxRenewals) return fail('too-many', `${ev.hold} was renewed ${h.renewals} times already`)
    const ttl = ttlOf(L.hold, ev), tp = ttlProblem(L.hold, ttl); if (tp) return fail('invalid', tp)
    h.expiresAt = clock + ttl; h.renewals++
    return { ok: true, res: { id: h.id, expiresAt: h.expiresAt } }
  },

  // the holder lets go. Already over (expired, revoked, released): nothing to do, nothing logged.
  release(state, ev, clock) {
    const h = state.holds.get(ev.hold)
    if (!h) return fail('no-such-hold', `no hold ${ev.hold}`)
    if (h.owner !== ev.w) return fail('not-owner', `${ev.hold} belongs to ${h.owner}`)
    if (!holdActive(state, h, clock)) return { ok: true, noLog: true, res: { id: h.id, status: holdStatus(state, h, clock), noop: true } }
    h.status = 'released'
    return { ok: true, res: { id: h.id, status: 'released' } }
  },

  // the owner of the TARGET says no to a holder (its stock is its own)
  revoke(state, ev, clock) {
    const h = state.holds.get(ev.hold), t = h && state.records.get(h.target)
    if (!h) return fail('no-such-hold', `no hold ${ev.hold}`)
    if (t.owner !== ev.w) return fail('not-owner', `${t.id} belongs to ${t.owner}; only it can revoke a hold on it`)
    if (!holdActive(state, h, clock)) return { ok: true, noLog: true, res: { id: h.id, status: holdStatus(state, h, clock), noop: true } }
    h.status = 'revoked'
    return { ok: true, res: { id: h.id, status: 'revoked' } }
  },

  // the owner of the TARGET says "it was handed over": an offer's units are used up, a request is closed. It records a statement; it moves nothing.
  fulfil(state, ev, clock) {
    const h = state.holds.get(ev.hold), t = h && state.records.get(h.target)
    if (!h) return fail('no-such-hold', `no hold ${ev.hold}`)
    if (t.owner !== ev.w && !(t.common && h.owner === ev.w)) return fail('not-owner', `${t.id} belongs to ${t.owner}; only it can say a hold was fulfilled`)
    if (!holdActive(state, h, clock)) return fail('not-active', `${h.id} is ${holdStatus(state, h, clock)}`)
    h.status = 'fulfilled'
    if (t.kind === 'offer') { t.consumed += h.units; if (t.consumed >= t.quantity) t.status = 'closed' } else t.status = 'closed'
    return { ok: true, res: { id: h.id, status: 'fulfilled', target: t.id, targetStatus: t.status } }
  },
}

function holdStatus(state, h, clock) {
  if (h.status !== 'active') return h.status
  const t = state.records.get(h.target)
  if (clock >= h.expiresAt) return 'expired'
  return t && recordLive(t, clock) ? 'active' : 'void'
}

// ---- reading (pure views of a state at a clock)
function recordView(state, r, clock) {
  const live = recordLive(r, clock)
  const holders = r.kind === 'fact' ? [] : activeHolds(state, r.id, clock).map(h => ({ id: h.id, owner: h.owner, units: h.units, expiresAt: h.expiresAt }))
  const v = { id: r.id, kind: r.kind, owner: r.owner, createdAt: r.createdAt, expiresAt: r.expiresAt, status: live ? 'open' : r.status === 'open' ? 'expired' : r.status }
  if (r.topic !== undefined) v.topic = r.topic
  if (r.item !== undefined) v.item = r.item
  if (r.body !== null) v.body = r.body
  if (r.common) v.common = true
  if (r.kind === 'offer') { v.quantity = r.quantity; v.consumed = r.consumed; v.reserved = holders.reduce((a, h) => a + h.units, 0); v.available = availability(state, r, clock) }
  if (r.kind === 'request') { v.wants = r.wants; v.claimed = holders.length > 0; v.available = availability(state, r, clock) }
  if (r.kind !== 'fact') v.holders = holders
  return v
}
function view(state, { now = 0, kind, topic, item, owner, includeDead = false } = {}) {
  const clock = Math.max(state.clock, now || 0), out = []
  for (const r of state.records.values()) {
    if (kind && r.kind !== kind) continue
    if (topic && r.topic !== topic) continue
    if (item && r.item !== item) continue
    if (owner && r.owner !== owner) continue
    if (!includeDead && !recordLive(r, clock)) continue
    out.push(recordView(state, r, clock))
  }
  return { world: state.header.world, unit: state.header.unit, clock, records: out }
}
function holdsView(state, { now = 0, owner, target, includeDead = false } = {}) {
  const clock = Math.max(state.clock, now || 0), out = []
  for (const h of state.holds.values()) {
    if (owner && h.owner !== owner) continue
    if (target && h.target !== target) continue
    const status = holdStatus(state, h, clock)
    if (!includeDead && status !== 'active') continue
    const t = state.records.get(h.target)
    out.push({ id: h.id, target: h.target, kind: t && t.kind === 'offer' ? 'reservation' : 'claim', item: t && t.item, owner: h.owner, units: h.units, status, createdAt: h.createdAt, expiresAt: h.expiresAt, renewals: h.renewals, permission: false })
  }
  return out
}
function summary(state, now = 0) {
  const clock = Math.max(state.clock, now || 0), by = { fact: 0, offer: 0, request: 0 }; let holds = 0
  for (const r of state.records.values()) if (recordLive(r, clock)) by[r.kind]++
  for (const h of state.holds.values()) if (holdActive(state, h, clock)) holds++
  return { world: state.header.world, unit: state.header.unit, seq: state.seq, clock, head: state.head, open: by, activeHolds: holds, ignored: state.ignored, writers: Object.fromEntries([...state.writers].map(([id, w]) => [id, { events: w.events, hellos: w.hellos, pids: [...w.pids], lastAt: w.lastAt }])) }
}

module.exports = { SCHEMA, KINDS, LID_RE, WRITER_RE, OP_RE, defaultLimits, checkHeader, newState, step, recordLive, holdActive, holdStatus, availability, view, holdsView, summary, canon, sha, PERMISSION, MAX_BODY_BYTES }
