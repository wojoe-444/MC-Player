'use strict'
// Read only sorted, complete evidence. Never echo input names, text, or exceptions.
const fs = require('node:fs')
const path = require('node:path')
const { phases, period, maxRows } = require('./lib/fs-canary')

function check(ok) {
  if (!ok) throw Error('incomplete evidence')
}
const timestamp = n => Number.isSafeInteger(n) && n > 0
const duration = n => Number.isFinite(n) && n >= 0
function read(dir, name) {
  const file = path.join(dir, name)
  const stat = fs.lstatSync(file)
  check(stat.isFile() && stat.size <= 48 * 1024 * 1024)
  return fs.readFileSync(file, 'utf8')
}
function series(dir, probe) {
  const raw = read(dir, probe ? 'fs-canary.jsonl' : 'host-canary.jsonl')
  check(raw.endsWith('\n'))
  const lines = raw.trimEnd().split(/\r?\n/)
  if (probe) check(JSON.parse(lines.pop()).complete === lines.length)
  check(lines.length >= 2 && lines.length <= maxRows)
  const rows = lines.map(line => JSON.parse(line))
  for (const [i, r] of rows.entries()) {
    const prev = rows[i - 1]
    check(timestamp(r.atMs) && (prev
      ? r.gapMs === r.atMs - prev.atMs && r.gapMs >= period - 10
      : r.gapMs === null))
    if (!probe) continue
    check(r.seq === i + 1 && timestamp(r.startMs) && timestamp(r.endMs) &&
      r.startMs >= r.atMs && r.endMs >= r.startMs)
    check(prev ? duration(r.waitMs) && r.waitMs >= period - 10 &&
      r.atMs - prev.endMs >= r.waitMs - 5 : r.waitMs === null)
    let total = 0
    for (const phase of phases) {
      check(duration(r.times[phase]))
      total += r.times[phase]
    }
    check(Math.abs(total - (r.endMs - r.startMs)) <= 5)
  }
  return rows
}

function window(rows, from, to) {
  check(rows[0].atMs <= from && rows.at(-1).atMs >= to)
  return rows.filter(r => r.gapMs !== null && r.atMs > from && r.atMs - r.gapMs < to)
}

function compare(host, probe, from, to) {
  const control = window(host, from, to)
  const samples = window(probe, from, to)
  const hostGapMs = Math.max(...control.map(r => r.gapMs))
  const probeGapMs = Math.max(...samples.map(r => r.gapMs))
  let timerLateMs = 0, unexplained = false
  const slow = []
  for (const r of samples) {
    // The gap ending at this tick includes the PREVIOUS tick's file operations.
    const prev = probe[r.seq - 2]
    if (r.atMs - r.waitMs + period < to) timerLateMs = Math.max(timerLateMs, r.waitMs - period)
    if (prev.startMs - prev.atMs > 100 || r.atMs - r.waitMs - prev.endMs > 100) unexplained = true
    let cursor = prev.startMs
    for (const phase of phases) {
      const ms = prev.times[phase]
      const end = cursor + ms
      if (ms >= 100 && cursor < to && end > from) slow.push({ phase, ms, endDeltaMs: end - to })
      cursor = end
    }
  }
  // A long control gap may begin in the window but only become late afterwards.
  const hostLate = control.some(r => r.gapMs > 1100 && r.atMs - r.gapMs + period < to)
  const late = hostLate || timerLateMs > 100
  const signal = unexplained ? 'unknown' : slow.length ? (late ? 'mixed' : 'filesystem')
    : late ? 'timer' : 'no-slow-sample'
  return { signal, hostGapMs, hostLate, probeGapMs, timerLateMs, slow }
}

function clientWindows({ clientLag, agents }) {
  check(clientLag && typeof clientLag === 'object' && !Array.isArray(clientLag))
  const clients = Object.values(clientLag)
  check(clients.length >= 1 && clients.length <= 2)
  if (agents !== undefined) check(Array.isArray(agents) && agents.length === clients.length &&
    agents.every(a => Object.hasOwn(clientLag, a.id)))
  const windows = []
  for (const [client, lag] of clients.entries()) {
    check(lag.truncated === false && Array.isArray(lag.rows) && lag.rows.length > 0 && lag.rows.length <= 512)
    for (const { at, ms, kind } of lag.rows) {
      check(timestamp(at) && Number.isSafeInteger(ms) && ms >= 0 && typeof kind === 'string' &&
        /^(startup|timer|stall|event '[\w:.-]+'|'[\w:.-]+' handler)$/.test(kind))
      if (kind === 'startup' || ms < 1000) continue
      windows.push({ client, at, ms })
    }
  }
  check(windows.length)
  return windows
}

function compareWindows(dir, windows, partial) {
  let host, probe
  try {
    host = series(dir, false)
    probe = series(dir, true)
  } catch (e) {
    if (!partial) throw e
    return windows.map(w => ({ ...w, signal: 'unknown' }))
  }
  return windows.map(w => {
    const from = w.at - w.ms
    if (partial && [host, probe].some(rows => rows[0].atMs > from || rows.at(-1).atMs < w.at)) {
      return { ...w, signal: 'unknown' }
    }
    return { ...w, ...compare(host, probe, from, w.at) }
  })
}

function report(dir) {
  try {
    const result = JSON.parse(read(dir, 'result.json'))
    check(!result.aborted && result.outcome !== 'aborted' && !result.error)
    return { windows: compareWindows(dir, clientWindows(result), false) }
  } catch { return { signal: 'unknown' } }
}

// A clean worker shutdown can bracket individual stalls even when the guard ended play.
function partialReport(dir) {
  try {
    const result = JSON.parse(read(dir, 'result.json'))
    check(result.outcome === 'aborted' && typeof result.aborted === 'string' && result.aborted.trim() &&
      result.pass === false && !result.error && !result.fixtureInvalid)
    return { incomplete: true, windows: compareWindows(dir, clientWindows(result), true) }
  } catch { return { incomplete: true, signal: 'unknown' } }
}

if (require.main === module) {
  const result = process.argv[2] === '--partial-abort' ? partialReport(process.argv[3]) : report(process.argv[2])
  console.log(JSON.stringify(result))
  if (result.incomplete || !result.windows || result.windows.some(w => w.signal === 'unknown')) process.exitCode = 2
}
module.exports = { report, partialReport }
