// brain/memory/consolidate/sources: reads the bot's own journal (brain/journal day files) a bounded amount at a time (issue #450).
// Only events of the kinds this memory understands are taken, and only events the ledger says belong to THIS world and player.
// Chat, items, free-time notes, briefs and flags are never read into experience: they may hold what a person said, and they teach nothing about places and routes.
'use strict'
const fs = require('fs')
const path = require('path')

const KINDS = new Set(['step', 'result', 'death', 'alarm', 'abandon', 'resume', 'visit', 'fact', 'promise', 'promise-kept', 'promise-broken', 'promise-released'])
const LIMITS = { events: 4000, bytes: 4 * 1024 * 1024, keepDays: 40 }
const DAY_FILE = /^(\d{4}-\d\d-\d\d)\.jsonl$/

// Reads what is new in the day files since `cursor.files` and advances the cursor past only the complete lines it consumed.
// -> { events: [{ e, raw, legacy }], read, skipped: { foreign, kind, torn }, more }
function readJournal({ dir, cursor, admits, limits = {}, nowMs = Date.now() }) {
  const lim = { ...LIMITS, ...limits }
  const out = { events: [], read: 0, skipped: { foreign: 0, kind: 0, torn: 0 }, more: false }
  let names = []
  try { names = fs.readdirSync(dir).filter(f => DAY_FILE.test(f)).sort() } catch { return out }
  let bytes = 0
  const cutoff = new Date(nowMs - lim.keepDays * 86400000).toISOString().slice(0, 10)
  for (const d of Object.keys(cursor.files)) if (!names.includes(d + '.jsonl') && d < cutoff) delete cursor.files[d]
  for (const name of names) {
    if (out.read >= lim.events || bytes >= lim.bytes) { out.more = true; break }
    const date = name.slice(0, 10), file = path.join(dir, name), cur = cursor.files[date] || (cursor.files[date] = { off: 0 })
    let size = 0; try { size = fs.statSync(file).size } catch { continue }
    if (size < cur.off) { cur.off = 0; delete cur.discard }                                      // replaced or rewritten: read again (evidence ids make a repeat harmless)
    if (size === cur.off) continue
    const want = Math.min(size - cur.off, lim.bytes - bytes)
    let buf
    try { const fd = fs.openSync(file, 'r'); try { buf = Buffer.alloc(want); const n = fs.readSync(fd, buf, 0, want, cur.off); buf = buf.subarray(0, n) } finally { fs.closeSync(fd) } } catch { continue }
    let start = 0
    while (out.read < lim.events) {
      const nl = buf.indexOf(10, start); if (nl < 0) break
      const line = buf.toString('utf8', start, nl).trim(); start = nl + 1; out.read++
      if (cur.discard) { delete cur.discard; continue }
      if (!line) continue
      let e; try { e = JSON.parse(line) } catch { out.skipped.torn++; continue }
      if (!e || typeof e.k !== 'string') { out.skipped.torn++; continue }
      if (!KINDS.has(e.k)) { out.skipped.kind++; continue }
      const t = Date.parse(e.at); if (!Number.isFinite(t)) { out.skipped.torn++; continue }
      const who = admits(t)
      if (!who) { out.skipped.foreign++; continue }
      out.events.push({ e, raw: line, legacy: who === 'legacy' })
    }
    // Skip oversized records in bounded slices, including the tail in the next pass.
    if (!start && buf.length === lim.bytes) {
      if (!cur.discard) out.skipped.torn++
      cur.discard = true
      start = buf.length
    }
    cur.off += start; bytes += buf.length
    if (cur.off < size) out.more = true
  }
  out.events.sort((a, b) => (a.e.at < b.e.at ? -1 : a.e.at > b.e.at ? 1 : 0))
  return out
}
module.exports = { readJournal, KINDS, LIMITS }
