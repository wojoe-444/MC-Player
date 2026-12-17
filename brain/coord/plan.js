// brain/coord/plan: the shared settlement plan (issue #739, CIV-24). See README.md.
'use strict'
const fs = require('fs')
const path = require('path')
const { acquire } = require('../board/store')

const CLAIM_TTL = 10 * 60 * 1000
const COOL_MS = 15 * 60 * 1000
const KEEP_RESULTS = 200
const KEEP_CLOSED = 100
const key = (p) => p.join(',')
const isPos = (p) => Array.isArray(p) && p.length === 3 && p.every(Number.isInteger)
const targetId = (t) => `${t.job}:${t.item}@${key(t.chest)}`
// Windows refuses to rename over a file another process has open for a moment (an unlocked read of the plan, a virus scan): EPERM, EACCES or
// EBUSY. The plan is written by renaming a finished temp file over it, so such a refusal is retried briefly instead of failing the bot's run.
const BUSY = ['EPERM', 'EACCES', 'EBUSY']
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
function retried(fn, tries = 100) {
  for (let i = 0; ; i++) {
    try { return fn() } catch (e) { if (i >= tries || !BUSY.includes(e && e.code)) throw e; pause(10) }
  }
}

function checkTarget(t) {
  if (!t || typeof t.job !== 'string' || !t.job) return 'a target needs a job'
  if (typeof t.item !== 'string' || !t.item) return 'a target needs an item'
  if (!isPos(t.chest)) return 'a target needs the chest its stock is read from'
  if (!(Number(t.level) > 0)) return 'a target needs a level above 0'
  return null
}

function openPlan(file, { now = Date.now, ttl = CLAIM_TTL, coolMs = COOL_MS, waitMs = 8000, keepResults = KEEP_RESULTS } = {}) {
  const empty = () => ({ seq: 0, targets: [], claims: [], results: [] })
  const read = () => {
    let raw
    try { raw = retried(() => fs.readFileSync(file, 'utf8')) } catch (e) { if (e.code === 'ENOENT') return empty(); throw e }
    const p = JSON.parse(raw)
    if (!p || !Number.isInteger(p.seq) || !Array.isArray(p.targets) || !Array.isArray(p.claims)) throw new Error('the settlement plan is unreadable')
    p.results = Array.isArray(p.results) ? p.results : []
    return p
  }
  const write = (p) => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(p, null, 1)); retried(() => fs.renameSync(tmp, file))
  }
  const close = (p, c, state, why) => { c.state = state; c.why = why; c.closedAt = now(); c.closeSeq = ++p.seq }
  const tidy = (p) => {
    const t = now()
    for (const c of p.claims) if (c.state === 'active' && c.until <= t) close(p, c, 'expired', 'lease ran out')
    const closed = p.claims.filter(c => c.state !== 'active')
    if (closed.length > KEEP_CLOSED) {
      const gone = new Set(closed.slice(0, closed.length - KEEP_CLOSED).map(c => c.id))
      p.claims = p.claims.filter(c => !gone.has(c.id))
    }
    if (p.results.length > keepResults) p.results = p.results.slice(-keepResults)
  }
  const tx = (fn) => {
    const lk = acquire(`${file}.lock`, { waitMs })
    if (!lk.ok) throw new Error('the settlement plan is locked by another process')
    try { const p = read(); tidy(p); const r = fn(p); write(p); return r } finally { lk.release() }
  }
  const view = () => { const p = read(); tidy(p); return p }
  const copy = (x) => JSON.parse(JSON.stringify(x))
  const live = (p, c) => c.state === 'active' && c.until > now() && !(p.targets.find(t => t.id === c.target) || {}).cancelled

  return {
    file,
    seq: () => read().seq,
    snapshot: () => copy(view()),
    targets: () => copy(view().targets),
    open: () => copy(view().targets.filter(t => !t.cancelled)),
    claims: (by) => copy(view().claims.filter(c => c.state === 'active' && (!by || c.by === by))),
    results: () => copy(read().results),
    setTarget(spec, owner) {
      const bad = checkTarget(spec)
      if (bad) throw new Error(bad)
      return tx((p) => {
        const id = spec.id || targetId(spec)
        const prev = p.targets.find(t => t.id === id)
        const t = { id, job: spec.job, item: spec.item, chest: [...spec.chest], level: Math.floor(Number(spec.level)), priority: Math.floor(Number(spec.priority) || 0),
          params: copy(spec.params || {}), owner: owner || spec.owner || null, at: now(), cancelled: false, coolUntil: 0 }
        if (prev) Object.assign(prev, t, { createdAt: prev.createdAt }); else p.targets.push({ ...t, createdAt: now() })
        p.seq++
        return copy(prev || p.targets.at(-1))
      })
    },
    cancel(id, by) {
      return tx((p) => {
        const t = p.targets.find(x => x.id === id)
        if (!t) return null
        t.cancelled = true; t.cancelledBy = by || null; t.cancelledAt = now()
        const stopped = []
        for (const c of p.claims) if (c.target === id && c.state === 'active') { close(p, c, 'cancelled', `cancelled by ${by || 'the owner'}`); stopped.push(c.by) }
        p.seq++
        return { target: copy(t), stopped }
      })
    },
    claim({ by, target, readSeq, before }) {
      return tx((p) => {
        const t = p.targets.find(x => x.id === target)
        if (!t) return { ok: false, why: 'no such target' }
        if (t.cancelled) return { ok: false, why: 'cancelled by its owner' }
        const held = p.claims.find(c => c.target === target && c.state === 'active')
        if (held && held.by !== by) return { ok: false, why: `${held.by} is working it`, holder: held.by }
        if (t.coolUntil > now()) return { ok: false, why: `blocked: ${t.coolWhy || 'cooling down'}` }
        if (!Number.isInteger(readSeq)) return { ok: false, why: 'the stock read has no sequence' }
        const after = p.claims.find(c => c.target === target && c.state !== 'active' && c.closeSeq > readSeq)
        if (after) return { ok: false, why: 'stale read: work finished after it', stale: true }
        if (held) { held.until = now() + ttl; return { ok: true, claim: copy(held) } }
        const c = { id: `${by}:${++p.seq}`, by, target, state: 'active', at: now(), until: now() + ttl, readSeq, before }
        p.claims.push(c)
        return { ok: true, claim: copy(c) }
      })
    },
    hold(id, renewAfter = ttl / 4) {
      const p = view()
      const c = p.claims.find(x => x.id === id)
      if (!c || !live(p, c)) return false
      if (c.until - now() > ttl - renewAfter) return true
      return tx((q) => {
        const d = q.claims.find(x => x.id === id)
        if (!d || !live(q, d)) return false
        d.until = now() + ttl
        return true
      })
    },
    finish(id, { status, why, before, after, cool = false, coolWhy } = {}) {
      return tx((p) => {
        const c = p.claims.find(x => x.id === id)
        if (!c) throw new Error(`no claim ${id} in the settlement plan`)
        const gain = Number.isInteger(before) && Number.isInteger(after) ? after - before : null
        const r = { claim: id, by: c.by, target: c.target, status, why, before, after, gain, at: now(), lateFor: c.state === 'active' ? null : c.state }
        p.results.push(r)
        if (c.state === 'active') close(p, c, 'done', status); else c.closeSeq = ++p.seq
        const t = p.targets.find(x => x.id === c.target)
        if (t && cool) { t.coolUntil = now() + coolMs; t.coolWhy = coolWhy || why || status }
        if (t && !cool && gain > 0) { t.coolUntil = 0; delete t.coolWhy }
        return copy(r)
      })
    },
    release(by, why = 'released', filter = () => true) {
      return tx((p) => {
        const out = []
        for (const c of p.claims) if (c.state === 'active' && c.by === by && filter(c)) { close(p, c, 'released', why); out.push(copy(c)) }
        return out
      })
    },
    output() {
      const out = { total: 0, byTarget: {}, byBot: {} }
      for (const r of read().results) {
        if (!(r.gain > 0)) continue
        out.total += r.gain
        out.byTarget[r.target] = (out.byTarget[r.target] || 0) + r.gain
        out.byBot[r.by] = (out.byBot[r.by] || 0) + r.gain
      }
      return out
    }
  }
}

module.exports = { openPlan, targetId, checkTarget, CLAIM_TTL, COOL_MS, KEEP_CLOSED, key, isPos }
