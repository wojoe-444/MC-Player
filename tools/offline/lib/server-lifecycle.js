'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { scanServerLog, align } = require('./client-loss')

const FILE = 'server-lifecycle.json'
function readPrefix(file, limit) {
  if (!fs.lstatSync(file).isFile()) throw Error('not a regular file')
  const fd = fs.openSync(file, 'r')
  try {
    const size = fs.fstatSync(fd).size
    const buf = Buffer.alloc(Math.min(limit, size))
    if (fs.readSync(fd, buf, 0, buf.length, 0) !== buf.length) throw Error('short read')
    return { text: buf.toString(), truncated: size > limit }
  } finally { fs.closeSync(fd) }
}

function scan(file, names) {
  const { text, truncated } = readPrefix(file, 8 * 1024 * 1024)
  const record = scanServerLog(truncated ? text.slice(0, text.lastIndexOf('\n') + 1) : text, names)
  record.truncated ||= truncated || text.includes('\uFFFD')
  return record
}

// bench/lib/server opens stdout with 'w' and clears logs before spawning.
// Only call after start resolved, while this run still owns the bed.
function save(serverDir, runDir, names, t0) {
  let record
  try { record = scan(path.join(serverDir, 'server.log'), names) }
  catch { record = { events: [], ready: false, stopped: false, truncated: true } }
  try {
    fs.writeFileSync(path.join(runDir, FILE), JSON.stringify({ version: 1, runId: path.basename(runDir), t0, ...record }), { flag: 'wx' })
  } catch { /* optional diagnostics must never change the verdict */ }
}

function validEvent(e, names) {
  if (!Number.isSafeInteger(e?.local) || e.local < 0) return false
  if (e.k === 'overload') return Number.isSafeInteger(e.lagMs) && Number.isSafeInteger(e.ticks)
  if (!names.includes(e.who)) return false
  if (e.k === 'join') return e.reason == null
  if (e.k === 'timeout') return e.reason === 'Timed out'
  return e.k === 'disconnect' && ['Disconnected', 'Other'].includes(e.reason)
}

function load(runDir, names, clock, runId = path.basename(runDir)) {
  let source = 'stdout', record, t0 = clock
  try {
    const { text, truncated } = readPrefix(path.join(runDir, FILE), 512 * 1024)
    record = JSON.parse(text)
    // The runner rounds lifecycle times to tenths of a second.
    if (truncated || record.version !== 1 || record.runId !== runId ||
        (record.t0 !== null && (!Number.isSafeInteger(record.t0) || (clock != null && Math.abs(record.t0 - clock) > 100))) ||
        !['ready', 'stopped', 'truncated'].every(k => typeof record[k] === 'boolean') ||
        !Array.isArray(record.events) || record.events.length > 4096 ||
        !record.events.every(e => validEvent(e, names))) throw Error('invalid record')
    if (Number.isSafeInteger(record.t0)) t0 = record.t0
  } catch (err) {
    source = err.code === 'ENOENT' ? 'legacy' : 'invalid'
    record = null
  }
  if (!record?.ready || !record.events.length) {
    try {
      const latest = scan(path.join(runDir, 'server.log'), names)
      if (latest.ready || !record?.events.length) { record = latest; source = source === 'legacy' ? source : 'fallback' }
    } catch { /* no usable latest.log */ }
  }
  const { server, coverage } = align(record || { events: [] }, t0, names)
  return { server, t0, coverage: { source, ...coverage } }
}

module.exports = { save, load }
