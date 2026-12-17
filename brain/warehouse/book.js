// brain/warehouse/book: the shared reservation book for the warehouse (issue #733, CIV-13). One JSON file that every bot process opens; each
// change is a read-modify-write under the board's exclusive lock (brain/board/store.js acquire), so two consumers can never reserve the same items.
//   hold = { id, by, request, item, chest:[x,y,z], count, state, at, readSeq, takeSeq?, taken, delivered, returned, lost, why? }
//   state: held (reserved, still in the chest) -> carried (taken; `taken` is the measured bag gain) -> closed (delivered, returned, lost or released)
// A chest read is stamped with the book's sequence number before the chest is opened. Stock is free for a new reservation when it is
//   read count - every held hold on that chest - every take recorded after the read - the protected reserve (warehouse-wide, per item).
// A take recorded after the read may already be missing from the read; counting it again only ever reserves less, never the same items twice.
// The book records no stock: every amount comes from a chest read or a bag count taken just before.
'use strict'
const fs = require('fs')
const path = require('path')
const { acquire } = require('../board/store')

const HOLD_TTL = 10 * 60 * 1000
const KEEP_CLOSED = 200
const key = (p) => p.join(',')
// Windows briefly refuses renaming over a file while another process has it open for an unlocked read (EPERM, EACCES, EBUSY): retry briefly.
const BUSY = ['EPERM', 'EACCES', 'EBUSY']
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
function retried(fn, tries = 100) {
  for (let i = 0; ; i++) {
    try { return fn() } catch (e) { if (i >= tries || !BUSY.includes(e && e.code)) throw e; pause(10) }
  }
}

function openBook(file, { now = Date.now, ttl = HOLD_TTL, waitMs = 8000, keepClosed = KEEP_CLOSED } = {}) {
  const read = () => {
    let raw
    try { raw = retried(() => fs.readFileSync(file, 'utf8')) } catch (e) { if (e.code === 'ENOENT') return { seq: 0, prunedSeq: 0, holds: [] }; throw e }
    const b = JSON.parse(raw)
    if (!b || !Array.isArray(b.holds) || !Number.isInteger(b.seq)) throw new Error('the warehouse book is unreadable')
    b.prunedSeq = b.prunedSeq || 0
    return b
  }
  const write = (b) => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(b, null, 1)); retried(() => fs.renameSync(tmp, file))
  }
  const tidy = (b) => {
    const t = now()
    for (const h of b.holds) if (h.state === 'held' && t - h.at > ttl) { h.state = 'closed'; h.why = 'expired'; h.closedAt = t }
    const closed = b.holds.filter(h => h.state === 'closed')
    const old = closed.filter(h => t - (h.closedAt || h.at) > ttl).slice(0, Math.max(0, closed.length - keepClosed))
    for (const h of old) if (h.takeSeq) b.prunedSeq = Math.max(b.prunedSeq, h.takeSeq)
    if (old.length) { const gone = new Set(old.map(h => h.id)); b.holds = b.holds.filter(h => !gone.has(h.id)) }
  }
  const tx = (fn) => {
    const lk = acquire(`${file}.lock`, { waitMs })
    if (!lk.ok) throw new Error('the warehouse book is locked by another process')
    try { const b = read(); tidy(b); const r = fn(b); write(b); return r } finally { lk.release() }
  }
  const find = (b, id) => { const h = b.holds.find(x => x.id === id); if (!h) throw new Error(`no hold ${id} in the warehouse book`); return h }
  const copy = (h) => ({ ...h, chest: [...h.chest] })

  // free stock of `item` in each read chest for a new reservation, before the protected reserve
  function freeIn(b, item, reads) {
    return reads.map(r => {
      if (!Number.isInteger(r.seq) || r.seq < b.prunedSeq) return { chest: r.chest, count: 0, seq: r.seq, stale: true }
      const mine = b.holds.filter(h => h.item === item && key(h.chest) === key(r.chest))
      const held = mine.filter(h => h.state === 'held').reduce((a, h) => a + h.count, 0)
      const since = mine.filter(h => h.takeSeq > r.seq).reduce((a, h) => a + (h.taken || 0), 0)
      return { chest: r.chest, count: Math.max(0, r.count - held - since), seq: r.seq, stock: r.count }
    })
  }

  return {
    file,
    seq: () => read().seq,
    holds: () => read().holds.map(copy),
    active: (by) => read().holds.filter(h => h.state !== 'closed' && (!by || h.by === by)).map(copy),
    // reserve up to `want` of `item` across the read chests, never below `keep` in the warehouse; -> { holds, free, stock, kept }
    reserve({ by, request, item, want, reads, keep = 0 }) {
      return tx((b) => {
        const per = freeIn(b, item, reads || [])
        const stock = per.reduce((a, r) => a + (r.stock || 0), 0)
        const committed = per.reduce((a, r) => a + ((r.stock || 0) - r.count), 0)
        const free = Math.max(0, stock - committed - Math.max(0, keep))
        let left = Math.min(Math.max(0, Math.floor(want) || 0), free)
        const holds = []
        for (const r of per.filter(x => x.count > 0).sort((a, z) => z.count - a.count)) {
          if (left <= 0) break
          const n = Math.min(left, r.count); left -= n
          const h = { id: `${by}:${++b.seq}`, by, request, item, chest: [...r.chest], count: n, state: 'held', at: now(), readSeq: r.seq, taken: 0, delivered: 0, returned: 0, lost: 0 }
          b.holds.push(h); holds.push(copy(h))
        }
        return { holds, free, stock, kept: Math.min(stock - committed, Math.max(0, keep)) }
      })
    },
    // record the measured withdrawal; a take of 0 closes the hold. Items that left the chest are recorded even when the hold was released or
    // expired meanwhile (a stop during the withdrawal): the book must follow the world.
    take(id, got) {
      return tx((b) => {
        const h = find(b, id)
        if (h.takeSeq) throw new Error(`hold ${id} was already taken`)
        const n = Math.max(0, Math.min(h.count, Math.floor(got) || 0))
        h.taken = n; h.takeSeq = ++b.seq; h.takenAt = now()
        if (n > 0) { h.state = 'carried'; delete h.why; delete h.closedAt } else if (h.state === 'held') { h.state = 'closed'; h.why = 'nothing-taken'; h.closedAt = now() }
        return copy(h)
      })
    },
    // a carried hold settles as items leave the bag: delivered to the consumer, returned to a chest, or lost (no longer in the bag)
    settle(id, { delivered = 0, returned = 0, lost = 0 } = {}) {
      return tx((b) => {
        const h = find(b, id)
        if (h.state !== 'carried') throw new Error(`hold ${id} is ${h.state}, not carried`)
        h.delivered += delivered; h.returned += returned; h.lost += lost
        if (h.delivered + h.returned + h.lost >= h.taken) { h.state = 'closed'; h.why = h.lost ? 'lost' : h.returned ? 'returned' : 'delivered'; h.closedAt = now() }
        return copy(h)
      })
    },
    // give back reservations that were never taken; filter(h) picks them (default: all of `by`'s held holds)
    release(by, why = 'released', filter = () => true) {
      return tx((b) => {
        const out = []
        for (const h of b.holds) if (h.state === 'held' && h.by === by && filter(h)) { h.state = 'closed'; h.why = why; h.closedAt = now(); out.push(copy(h)) }
        return out
      })
    }
  }
}

module.exports = { openBook, HOLD_TTL, key }
