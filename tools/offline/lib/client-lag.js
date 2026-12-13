'use strict'
const fs = require('node:fs')
const path = require('node:path')
// Only checked-in module folders may leave the private log.
const knownModules = new Set(`lag safety chat pilot router excavation nav treefarm husbandry routines crafting build
  lighting mining villagers dashboard autopilot combat survival mode clearbox breath senses plugins hurt behavior
  pilot-kit telemetry runlog roadmap acquired inspect outcome schematic journal memory bases ledger difficulty
  leftovers board negotiate`.split(/\s+/))

// idle.log also contains unrelated private text. Keep only recognized timing
// fields and relative source locations, never messages or absolute paths.
function tail(file, limit) {
  let fd
  try {
    if (!fs.lstatSync(file).isFile()) return null
    fd = fs.openSync(file, 'r')
    const size = fs.fstatSync(fd).size
    const buf = Buffer.alloc(Math.min(size, limit))
    const offset = size - buf.length
    if (fs.readSync(fd, buf, 0, buf.length, offset) !== buf.length) return null
    const lines = buf.toString().split(/\r?\n/)
    const partial = lines.pop()
    if (offset) lines.shift()
    return { lines, truncated: offset > 0 || !!partial }
  } catch { return null }
  finally { if (fd != null) fs.closeSync(fd) }
}

function capture(dir, expectedClients) {
  const idle = tail(path.join(dir, 'idle.log'), 4 * 1024 * 1024)
  const saves = tail(path.join(dir, 'offline-lighting.log'), 64 * 1024)
  if (!idle && !saves && expectedClients === undefined) return null
  const lag = idle ? parseIdle(idle) : { rows: [], truncated: true }
  const clients = new Map()
  if (saves) {
    const lighting = []
    let incomplete = saves.truncated
    for (const line of saves.lines) {
      if (expectedClients !== undefined && line.startsWith('save ')) {
        const mark = /^save ([1-9]\d{0,9}) (0|[1-9]\d{0,2}) (ready|begin|below|slow)$/.exec(line)
        if (!mark || +mark[2] > 512 || (+mark[2] === 0) !== (mark[3] === 'ready')) {
          incomplete = true
          continue
        }
        const pid = +mark[1], id = +mark[2], event = mark[3]
        if (!clients.has(pid)) {
          if (clients.size >= 32) { incomplete = true; continue }
          clients.set(pid, { pid, ready: false, begins: new Set(), ends: new Set(), slow: 0 })
        }
        const c = clients.get(pid)
        if (!id) {
          if (c.ready) incomplete = true
          c.ready = true
        } else {
          const ids = event === 'begin' ? c.begins : c.ends
          if (ids.has(id)) incomplete = true
          ids.add(id)
          if (event === 'slow') c.slow++
        }
        continue
      }
      const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) ([1-9]\d{0,9}) (\d{1,9}) (\d{1,9}) (\d{1,9}) (snapshot|write|rename) (ok|failed|stopped)$/.exec(line)
      if (!m || !Number.isFinite(Date.parse(m[1])) || Math.max(+m[3], +m[4], +m[5]) < 1000) {
        incomplete = true
        continue
      }
      const at = Date.parse(m[1])
      lighting.push({ at, start: at - m[3] - m[4] - m[5], pid: +m[2], snapshotMs: +m[3],
        asyncWriteMs: +m[4], renameSyncMs: +m[5], phase: m[6], status: m[7] })
    }
    lag.lighting = lighting.slice(-128)
    lag.lightingTruncated = incomplete || lighting.length > 128
  }
  if (expectedClients !== undefined) {
    // A balanced prefix says nothing about an entirely lost suffix.
    const observed = Array.from(clients.values(), ({ pid, ready, begins, ends, slow }) => {
      const started = begins.size, finished = ends.size
      if (!ready || started !== finished || Math.max(0, ...begins, ...ends) !== started ||
          slow !== lag.lighting.filter(r => r.pid === pid).length) lag.lightingTruncated = true
      return { pid, ready, started, finished, slow }
    })
    if (!clients.size || clients.size !== expectedClients || lag.lighting?.some(r => !clients.has(r.pid))) lag.lightingTruncated = true
    lag.lightingProgress = observed
  }
  return lag
}

function parseIdle({ lines, truncated }) {
  const rows = [], modules = []
  let modulesIncomplete = false
  for (const line of lines) {
    const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) lag (.{1,512})$/.exec(line)
    if (!m || !Number.isFinite(Date.parse(m[1]))) continue
    const at = Date.parse(m[1])
    const prefix = /^pid ([1-9]\d{0,9}) /.exec(m[2])
    const identity = prefix ? { pid: +prefix[1] } : {}
    const body = prefix ? m[2].slice(prefix[0].length) : m[2]
    const stall = /^event loop stalled (\d{1,9}) ms \(step ([\w.-]{1,64}), task ([\w.-]{1,64})\)$/.exec(body)
    const slow = /^slow (timer|event '[\w:.-]+'|'[\w:.-]+' handler) (\d{1,9}) ms[,;]/.exec(body)
    const startup = /^startup ([1-9]\d{0,9}) (require|setup|register|start|first-callback) (\d{1,9}) ms (ok|failed)$/.exec(m[2])
    const detail = /^module ([1-9]\d{0,9}) ([a-z0-9-]{1,32}) (require|setup) (\d{1,9}) ms (ok|failed)$/.exec(m[2])
    if (startup) rows.push({ at, ms: +startup[3], kind: 'startup', pid: +startup[1], phase: startup[2], status: startup[4] })
    else if (detail && knownModules.has(detail[2])) modules.push({ at, pid: +detail[1], module: detail[2], phase: detail[3], ms: +detail[4], status: detail[5] })
    else if (m[2].startsWith('module ')) modulesIncomplete = true
    else if (stall) rows.push({ at, ...identity, ms: +stall[1], kind: 'stall', step: stall[2], task: stall[3] })
    else if (slow) {
      const source = /\/(brain\/[\w./-]+\.js:\d+:\d+|join\.js:\d+:\d+)\)?$/.exec(m[2].replaceAll('\\', '/'))
      rows.push({ at, ...identity, ms: +slow[2], kind: slow[1], source: source?.[1] ?? null })
    } else truncated = true
  }
  // Nested measurements must neither evict nor double-count aggregate rows.
  return { truncated: truncated || rows.length > 512, rows: rows.slice(-512),
    ...(modules.length || modulesIncomplete ? { modules: modules.slice(-1024), modulesTruncated: modulesIncomplete || modules.length > 1024 || truncated } : {}) }
}

// A stalled callback can report only after the loop resumes. Compare the
// interval, allowing one second for server timestamp precision.
function overlap(lag, at, life) {
  if (!lag || !Array.isArray(lag.rows)) return null
  const matches = r =>
    r.at >= at - 15000 && (r.start ?? r.at - r.ms) <= at + 1000 &&
    (!life || (r.at >= life.start && (r.pid == null || r.pid === life.pid)))
  return { truncated: lag.truncated, rows: lag.rows.filter(matches),
    ...(Array.isArray(lag.lighting) ? { lighting: lag.lighting.filter(matches), lightingTruncated: lag.lightingTruncated } : {}),
    ...(Array.isArray(lag.modules) ? { modules: lag.modules.filter(matches), modulesTruncated: lag.modulesTruncated } : {}) }
}
module.exports = { capture, overlap }
