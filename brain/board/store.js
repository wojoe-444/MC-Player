// brain/board/store: the shared board as a folder two or more processes can write at once (issue #462). A board is one append-only journal, board.jsonl, in one folder:
//   line 1   the header: { t: 'header', schema, world, unit, writers: [ids], limits, created }  (written once by init(); a writer never creates a board, it only opens one)
//   line n   one accepted event: { seq, at, w, op, t, ...args, res, prev, h }   prev = the hash of the line before, h = sha256(prev + "\n" + canonical(the line without h))
// Writers are independent processes. The only thing they share is this folder; each appends under an exclusive lock (board.lock, created with O_EXCL) so the journal's order is a
// total order, and that order decides races (model.js). Readers take no lock: they read whole lines and ignore a torn last line. A writer that finds a torn tail (a process killed
// mid-append) removes it under the lock before appending. A lock whose owner process is gone (same machine) is recovered; a lock of a live process is never broken.
// A hash that does not match, a line out of sequence or an unreadable middle line marks the board `broken` from there on: it can still be read up to that point, nothing more is written.
// No credentials, no bot, no network: this file requires only fs, path, os and crypto.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const M = require('./model')

const FILE = 'board.jsonl', LOCK = 'board.lock'
const sleepMs = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { /* retry at once */ } }
const defaultAlive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code !== 'ESRCH' } }
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return null } }
const fail = (code, reason, extra) => ({ ok: false, code, reason, ...extra })

// ---- the lock (exclusive creation; dead-owner recovery serialised by a second exclusive file)
function acquire(file, { waitMs = 8000, alive = defaultAlive } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const token = crypto.randomBytes(8).toString('hex'), mine = { pid: process.pid, host: os.hostname(), token, at: Date.now() }
  const t0 = Date.now()
  for (;;) {
    try {
      fs.writeFileSync(file, JSON.stringify(mine), { flag: 'wx' })
      return { ok: true, release: () => { const h = readJson(file); if (h && h.token === token) try { fs.unlinkSync(file) } catch { /* gone */ } } }
    } catch (e) { if (!['EEXIST', 'EPERM', 'EACCES'].includes(e.code)) throw e }
    const h = readJson(file)
    const dead = (o) => o && o.host === mine.host && Number.isSafeInteger(o.pid) && o.pid > 0 && typeof o.token === 'string' && !alive(o.pid)
    if (dead(h)) {
      const guard = file + '.recovery'; let got = false
      try {
        fs.writeFileSync(guard, JSON.stringify(mine), { flag: 'wx' }); got = true
        const cur = readJson(file)
        if (cur && cur.token === h.token && dead(cur)) { fs.unlinkSync(file); continue }
      } catch (e) { if (!['EEXIST', 'ENOENT', 'EPERM', 'EACCES'].includes(e.code)) throw e } finally { if (got) try { fs.unlinkSync(guard) } catch { /* gone */ } }
    }
    if (Date.now() - t0 >= waitMs) return { ok: false, holder: h && { pid: h.pid } }
    sleepMs(8)
  }
}

// the lock files of a board whose writers are all gone (the bed calls this after it killed the bots): removes a lock whose owner is dead, never one whose owner is alive
function recoverLock(dir, { alive = defaultAlive } = {}) {
  const out = { removed: [] }
  for (const n of [LOCK, LOCK + '.recovery']) {
    const f = path.join(dir, n), h = readJson(f)
    if (!fs.existsSync(f)) continue
    if (h && h.host === os.hostname() && Number.isSafeInteger(h.pid) && alive(h.pid)) { out.alive = h.pid; continue }
    try { fs.unlinkSync(f); out.removed.push(n) } catch { /* gone */ }
  }
  return out
}

// ---- creating a board (the bed does this once per world, before any writer starts)
function init({ dir, world, writers, unit = 'tick', limits, now = Date.now }) {
  if (!dir) throw new Error('a board needs a folder')
  const header = { t: 'header', schema: M.SCHEMA, world, unit, writers: [...writers], limits: limits || M.defaultLimits(unit), created: new Date(now()).toISOString() }
  const bad = M.checkHeader(header); if (bad) return fail('invalid', bad)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, FILE)
  const lk = acquire(path.join(dir, LOCK)); if (!lk.ok) return fail('locked', 'the board is locked by another process')
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > 0) {
      const first = readFirstLine(file), cur = first && safeParse(first)
      if (!cur || M.checkHeader(cur)) return fail('corrupt', 'the board file exists but its header is unreadable')
      if (cur.world !== world) return fail('wrong-world', `this folder holds the board of ${cur.world}, not ${world}`)
      if (M.canon(cur.writers) !== M.canon(header.writers) || cur.unit !== unit) return fail('header-mismatch', 'the board exists with other writers or another unit')
      return { ok: true, created: false, header: cur }
    }
    const line = JSON.stringify(header)
    fs.writeFileSync(file, line + '\n')
    return { ok: true, created: true, header }
  } finally { lk.release() }
}
const safeParse = (s) => { try { return JSON.parse(s) } catch { return null } }
function readFirstLine(file) { const fd = fs.openSync(file, 'r'); try { const b = Buffer.alloc(8192), n = fs.readSync(fd, b, 0, b.length, 0), s = b.toString('utf8', 0, n), i = s.indexOf('\n'); return i < 0 ? null : s.slice(0, i) } finally { fs.closeSync(fd) } }

const hashOf = (prev, line) => crypto.createHash('sha256').update((prev || '') + '\n' + M.canon(line)).digest('hex')

// ---- replaying a journal. Pure over the bytes it is given. -> { state, offset, broken, problems }
function replay(text, into = null) {
  const out = into || { state: null, offset: 0, broken: null, problems: [] }
  let pos = 0
  for (;;) {
    const nl = text.indexOf('\n', pos); if (nl < 0) break                                    // the rest is a torn tail (or nothing)
    const raw = text.slice(pos, nl); pos = nl + 1; out.offset += Buffer.byteLength(raw) + 1
    if (out.broken) continue
    if (!raw.trim()) { out.broken = { why: 'an empty line in the middle of the journal' }; continue }
    const ev = safeParse(raw)
    if (!ev || typeof ev !== 'object') { out.broken = { why: 'a line is not JSON', at: out.state ? out.state.seq + 1 : 0 }; continue }
    if (!out.state) {
      const bad = M.checkHeader(ev); if (bad) { out.broken = { why: 'bad header: ' + bad }; continue }
      out.state = M.newState(ev); continue
    }
    const st = out.state, { h, ...body } = ev
    if (ev.seq !== st.seq + 1) { out.broken = { why: `line ${ev.seq} follows line ${st.seq}`, at: ev.seq }; continue }
    if (ev.prev !== st.head || h !== hashOf(ev.prev, body)) { out.broken = { why: 'the hash chain does not hold', at: ev.seq }; continue }
    const { res, prev, ...args } = body
    const r = M.step(st, args)
    if (!r.ok || r.noLog) { st.ignored++; out.problems.push({ seq: ev.seq, why: r.ok ? 'a duplicate event' : `${r.code}: ${r.reason}` }); st.seq = ev.seq }
    st.head = h
  }
  return out
}

// ---- a handle on one board for one writer
// opts: { dir, writer, world?, now?, lockWaitMs?, alive? }   now() -> the board's clock in the header's unit (a campaign: the world's age in ticks)
function open(opts) {
  const { dir, writer, world = null, lockWaitMs = 8000, alive } = opts
  if (!dir) return fail('invalid', 'a board needs a folder')
  const file = path.join(dir, FILE)
  if (!fs.existsSync(file)) return fail('no-board', `no board in ${dir}: the world's runner creates it (a writer never does)`)
  const h = new Handle(dir, file, writer, world, opts.now || null, lockWaitMs, alive)
  const r = h.refresh(); if (!r.ok) return r
  return { ok: true, board: h }
}

class Handle {
  constructor(dir, file, writer, world, now, lockWaitMs, alive) { Object.assign(this, { dir, file, writer, world, nowFn: now, lockWaitMs, alive }); this.cache = null }
  now() { const t = this.nowFn ? this.nowFn() : null; return Number.isFinite(t) && t >= 0 ? t : null }

  // read what is new in the journal (no lock). -> { ok } | refusal
  refresh() {
    let size; try { size = fs.statSync(this.file).size } catch { return fail('no-board', 'the board file is gone') }
    if (!this.cache || size < this.cache.offset) this.cache = { state: null, offset: 0, broken: null, problems: [] }
    if (size > this.cache.offset) {
      const fd = fs.openSync(this.file, 'r')
      try { const b = Buffer.alloc(size - this.cache.offset), n = fs.readSync(fd, b, 0, b.length, this.cache.offset); replay(b.toString('utf8', 0, n), this.cache) } finally { fs.closeSync(fd) }
    }
    const st = this.cache.state
    if (!st) return fail('corrupt', 'the board has no readable header')
    if (this.world && st.header.world !== this.world) return fail('wrong-world', `this board is the world ${st.header.world}; this writer is in ${this.world}`)
    if (this.writer && !st.header.writers.includes(this.writer)) return fail('unknown-writer', `${this.writer} is not a writer of this board (${st.header.writers.join(', ')})`)
    return { ok: true }
  }
  get state() { return this.cache && this.cache.state }
  get header() { return this.state && this.state.header }

  // one write: validate against the journal as it is NOW, under the lock, and append. args: { t, op?, ...fields }
  write(t, args = {}) {
    if (!this.writer) return fail('read-only', 'this handle has no writer')
    // Only the handle may set journal metadata or the writer identity.
    if (['seq', 'at', 'w', 't', 'res', 'prev', 'h'].some(k => Object.hasOwn(args, k))) return fail('invalid', 'reserved board field')
    const generated = args.op === undefined
    const op = generated ? `auto-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}` : args.op
    const lk = acquire(path.join(this.dir, LOCK), { waitMs: this.lockWaitMs, alive: this.alive }); if (!lk.ok) return fail('locked', `the board is locked by another process${lk.holder ? ` (pid ${lk.holder.pid})` : ''}; try again`)
    try {
      this.cache = null                                                                         // under the lock the journal is read afresh: the order of appends is the arbitration
      const r0 = this.refresh(); if (!r0.ok) return r0
      const c = this.cache
      if (c.broken) return fail('corrupt', `the board is broken from line ${c.broken.at || '?'} (${c.broken.why}); nothing more is written`)
      let st = c.state
      // a torn tail (a writer died mid-append): remove it before appending
      const size = fs.statSync(this.file).size
      if (size > c.offset) { fs.truncateSync(this.file, c.offset) }
      if (st.seq >= st.header.limits.maxEvents || c.offset >= st.header.limits.maxBytes) return fail('full', 'the board is full; nothing more can be added')
      const t0 = this.now()
      if (t0 == null) return fail('no-clock', 'this writer has no clock yet (the world has not told it the time)')
      const { op: _op, ...rest } = args
      const ev = { seq: st.seq + 1, at: Math.max(t0, st.clock), w: this.writer, op, t, ...rest }
      const r = M.step(st, ev)
      if (!r.ok) return { ...r, op }
      if (r.noLog) { return { ok: true, ...(r.duplicate ? { duplicate: true } : {}), op, ...r.res, board: this.briefOf() } }
      const body = { ...ev, res: r.res, prev: st.head }, line = JSON.stringify({ ...body, h: hashOf(st.head, body) })
      try {
        const fd = fs.openSync(this.file, 'a')
        try { fs.writeSync(fd, line + '\n'); try { fs.fsyncSync(fd) } catch { /* best effort */ } } finally { fs.closeSync(fd) }
      } catch (e) { this.cache = null; return fail('io', 'could not write the board: ' + e.message) }
      st.head = JSON.parse(line).h; c.offset += Buffer.byteLength(line) + 1
      return { ok: true, op, seq: ev.seq, ...r.res, board: this.briefOf() }
    } finally { lk.release() }
  }
  briefOf() { const s = this.state; return { seq: s.seq, head: s.head && s.head.slice(0, 12) } }

  // ---- the writer's verbs. Every one takes { op } (a retry key: the same op returns the first answer and changes nothing)
  hello(o = {}) { return this.write('hello', { op: o.op, pid: process.pid }) }
  publish(o) { const { kind, lid, topic, item, quantity, body, ttl, common, op } = o || {}; return this.write('publish', clean({ kind, lid, topic, item, quantity, body, ttl, common, op })) }
  fact(o) { return this.publish({ ...o, kind: 'fact' }) }
  offer(o) { return this.publish({ ...o, kind: 'offer' }) }
  request(o) { return this.publish({ ...o, kind: 'request' }) }
  adjust(o) { return this.write('adjust', clean({ id: o.id, quantity: o.quantity, op: o.op })) }
  retract(o) { return this.write('retract', clean({ id: o.id, op: o.op })) }
  hold(o) { return this.write('hold', clean({ target: o.target, lid: o.lid, units: o.units, ttl: o.ttl, op: o.op })) }
  renew(o) { return this.write('renew', clean({ hold: o.hold, ttl: o.ttl, op: o.op })) }
  release(o) { return this.write('release', clean({ hold: o.hold, op: o.op })) }
  revoke(o) { return this.write('revoke', clean({ hold: o.hold, op: o.op })) }
  fulfil(o) { return this.write('fulfil', clean({ hold: o.hold, op: o.op })) }

  // ---- reading (no lock)
  view(o = {}) { const r = this.refresh(); if (!r.ok) return r; return { ok: true, ...M.view(this.state, { ...o, now: o.now != null ? o.now : this.now() || 0 }), broken: this.cache.broken } }
  holds(o = {}) { const r = this.refresh(); if (!r.ok) return r; return { ok: true, holds: M.holdsView(this.state, { ...o, now: o.now != null ? o.now : this.now() || 0 }) } }
  summary(o = {}) { const r = this.refresh(); if (!r.ok) return r; return { ok: true, ...M.summary(this.state, o.now != null ? o.now : this.now() || 0), broken: this.cache.broken, problems: this.cache.problems.slice(0, 10) } }
  // a reservation or a claim never lets anyone take anything. Asking is allowed and the answer is always no.
  permission() { return { ...M.PERMISSION } }
}
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))

// ---- reading a board's folder without a writer (the bed's evidence, tests): -> summary + verification
function inspect(dir, { now = 0 } = {}) {
  const file = path.join(dir, FILE)
  if (!fs.existsSync(file)) return fail('no-board', `no board in ${dir}`)
  const text = fs.readFileSync(file, 'utf8'), r = replay(text)
  if (!r.state) return fail('corrupt', 'the board has no readable header')
  const sum = M.summary(r.state, now)
  const torn = Buffer.byteLength(text) - r.offset
  return { ok: !r.broken && !r.problems.length, ...sum, broken: r.broken, problems: r.problems.slice(0, 10), tornBytes: torn, bytes: Buffer.byteLength(text), file }
}

module.exports = { FILE, LOCK, init, open, inspect, recoverLock, replay, acquire }
