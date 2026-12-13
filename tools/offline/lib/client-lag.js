'use strict'
const fs = require('node:fs')
const path = require('node:path')

// idle.log also contains unrelated private text. Keep only recognized timing
// fields and relative source locations, never messages or absolute paths.
function capture(dir) {
  let fd
  try {
    const file = path.join(dir, 'idle.log')
    if (!fs.lstatSync(file).isFile()) return null
    fd = fs.openSync(file, 'r')
    const size = fs.fstatSync(fd).size
    const buf = Buffer.alloc(Math.min(size, 4 * 1024 * 1024))
    const offset = size - buf.length
    if (fs.readSync(fd, buf, 0, buf.length, offset) !== buf.length) return null
    const lines = buf.toString().split(/\r?\n/)
    const partial = lines.pop()
    let truncated = offset > 0 || !!partial
    if (offset) lines.shift()
    const rows = []
    for (const line of lines) {
      const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) lag (.{1,512})$/.exec(line)
      if (!m || !Number.isFinite(Date.parse(m[1]))) continue
      const at = Date.parse(m[1])
      const stall = /^event loop stalled (\d{1,9}) ms \(step ([\w.-]{1,64}), task ([\w.-]{1,64})\)$/.exec(m[2])
      const slow = /^slow (timer|event '[\w:.-]+'|'[\w:.-]+' handler) (\d{1,9}) ms[,;]/.exec(m[2])
      const startup = /^startup ([1-9]\d{0,9}) (require|setup|register|start) (\d{1,9}) ms (ok|failed)$/.exec(m[2])
      if (startup) rows.push({ at, ms: +startup[3], kind: 'startup', pid: +startup[1], phase: startup[2], status: startup[4] })
      else if (stall) rows.push({ at, ms: +stall[1], kind: 'stall', step: stall[2], task: stall[3] })
      else if (slow) {
        const source = /\/(brain\/[\w./-]+\.js:\d+:\d+|join\.js:\d+:\d+)\)?$/.exec(m[2].replaceAll('\\', '/'))
        rows.push({ at, ms: +slow[2], kind: slow[1], source: source?.[1] ?? null })
      } else truncated = true
    }
    return { truncated: truncated || rows.length > 512, rows: rows.slice(-512) }
  } catch { return null }
  finally { if (fd != null) fs.closeSync(fd) }
}

// A stalled callback can report only after the loop resumes. Compare the
// interval, allowing one second for server timestamp precision.
function overlap(lag, at, life) {
  if (!lag || !Array.isArray(lag.rows)) return null
  return { truncated: lag.truncated, rows: lag.rows.filter(r =>
    r.at >= at - 15000 && r.at - r.ms <= at + 1000 &&
    (r.kind !== 'startup' || !life || (r.pid === life.pid && r.at >= life.start))) }
}
module.exports = { capture, overlap }
