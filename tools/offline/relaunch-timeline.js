#!/usr/bin/env node
'use strict'
// Read-only: why did a single-bot offline run keep relaunching its client? Lines up, per client life,
// the supervisor tail (bot/join.log), the bounded clientLag rows in result.json and, when present, the
// protocol observer's poll counter (hour-observations.jsonl: only the fields at and n).
//   node tools/offline/relaunch-timeline.js <runDir> [--poll-ms=2000] [--json]
// Writes nothing. Prints only timings, PIDs, end classes and relative source locations; no messages,
// names, positions or paths. Unlike tools/offline/client-loss.js it needs no server.log or samples, so it
// also works on aborted runs that kept neither; it therefore cannot see the server's side of a disconnect.
const fs = require('node:fs')
const path = require('node:path')
const { parseJoinTail } = require('./lib/client-loss')

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return null } }
const readText = (f) => { try { return fs.readFileSync(f, 'utf8') } catch { return '' } }
const iso = (ms) => Number.isFinite(ms) ? new Date(ms).toISOString().slice(11, 23) : '-'
const sec = (ms) => Number.isFinite(ms) ? (ms / 1000).toFixed(1) : '-'

// Per life, the markers join.js prints without timestamps; parseJoinTail keeps the rest.
function markers(text) {
  const out = []
  let cur = null
  for (const line of String(text).split(/\r?\n/)) {
    if (/^SUPERVISOR started join\.js pid \d+ at \S+/.test(line)) { cur = { statePlay: false, login: false, brain: false, aborted: false }; out.push(cur) }
    else if (!cur) continue
    else if (line === 'STATE play') cur.statePlay = true
    else if (line === 'LOGIN') cur.login = true
    else if (line === 'BRAIN loaded') cur.brain = true
    else if (/^ERROR .*ECONNABORTED/.test(line)) cur.aborted = true
  }
  return out
}

function endClass(l) {
  if (l.exitAfterS == null) return 'running-at-stop'
  if (l.kicked) return 'server-kick'
  if (l.reset) return 'read-reset'
  if (l.aborted) return 'write-aborted'
  return 'other'
}

// The observer polls every pollMs; between two retained rows, (elapsed - pollMs * polls) is time it did not get to poll.
function observerWindows(rows, pollMs, minExcessMs) {
  const out = []
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i]
    if (!Number.isFinite(a.at) || !Number.isFinite(b.at) || !Number.isFinite(a.n) || !Number.isFinite(b.n)) continue
    const excess = (b.at - a.at) - pollMs * (b.n - a.n)
    if (excess >= minExcessMs) out.push({ from: a.at, to: b.at, polls: b.n - a.n, excessMs: excess })
  }
  return out
}

function analyse(dir, { pollMs = 2000, minExcessMs = 8000 } = {}) {
  const tail = readText(path.join(dir, 'bot', 'join.log'))
  const lives = parseJoinTail(tail), marks = markers(tail)
  const result = readJson(path.join(dir, 'result.json')) || {}
  const lagBot = result.clientLag && Object.keys(result.clientLag)[0]
  const lag = ((lagBot && result.clientLag[lagBot].rows) || []).map(r => ({ ...r, start: r.at - r.ms }))
  const obs = readText(path.join(dir, 'hour-observations.jsonl')).split('\n').filter(Boolean)
    .map(l => { try { const j = JSON.parse(l); return { at: j.at, n: j.n } } catch { return null } }).filter(Boolean)

  const out = lives.map((l, i) => {
    const m = marks[i] || {}
    const end = l.exitAfterS == null ? null : l.start + l.exitAfterS * 1000
    const phases = {}
    // A supervisor may receive the same PID on a later launch.
    const belongs = r => (r.pid == null || r.pid === l.pid) && r.at >= l.start && r.at < (lives[i + 1]?.start ?? Infinity)
    for (const r of lag) if (r.kind === 'startup' && r.pid === l.pid && belongs(r)) phases[r.phase] = { start: r.start, ms: r.ms, status: r.status }
    const brainFrom = phases.require ? phases.require.start : null
    // Only legacy logs include registration in the first stall.
    const reg = phases.register
    const rows = lag.filter(r => r.kind !== 'startup' && belongs(r) && (end == null || r.start <= end + 1000))
    const startupStall = reg && !phases['first-callback'] ? rows.find(r => r.kind === 'stall' && Math.abs(r.start - reg.start) <= 1000) : null
    // the longest client block overlapping the 35 s before the exit (vanilla drops a client 15 to 30 s after a missed keep-alive)
    const tailRows = end == null ? [] : rows.filter(r => r.at >= end - 35000)
    const lastBlock = tailRows.reduce((b, r) => (!b || r.ms > b.ms) ? r : b, null)
    return {
      life: i + 1, pid: l.pid, start: l.start, end, lifeS: l.exitAfterS, code: l.code, endClass: endClass({ ...l, aborted: m.aborted }),
      statePlay: !!m.statePlay, login: !!m.login, brainLoaded: !!m.brain,
      spawnToBrainMs: brainFrom == null ? null : brainFrom - l.start,
      phases: Object.fromEntries(Object.entries(phases).map(([k, v]) => [k, v.ms])),
      startupStall: startupStall ? { ms: startupStall.ms, step: startupStall.step, afterStartupMs: startupStall.ms - ((reg ? reg.ms : 0) + (phases.start ? phases.start.ms : 0)) } : null,
      longestNearExit: lastBlock ? { kind: lastBlock.kind, ms: lastBlock.ms, source: lastBlock.source || lastBlock.step || lastBlock.phase || null, endsBeforeExitMs: end - lastBlock.at } : null,
      brainFrom
    }
  })

  const inBrain = (a, b) => out.some(l => l.brainFrom != null && l.brainFrom < b && (l.end == null || l.end > a))
  const windows = observerWindows(obs, pollMs, minExcessMs).map(w => ({
    ...w,
    clientRows: lag.filter(r => r.kind !== 'startup' && r.ms >= 1000 && r.start < w.to && r.at > w.from).map(r => ({ kind: r.kind, ms: r.ms, source: r.source || r.step || null })),
    startupRows: lag.filter(r => r.kind === 'startup' && r.ms >= 1000 && r.start < w.to && r.at > w.from).map(r => ({ phase: r.phase, ms: r.ms })),
    brainRunning: inBrain(w.from, w.to)
  }))
  return { lives: out.map(({ brainFrom, ...l }) => l), observer: { rows: obs.length, pollMs, minExcessMs, windows }, lagTruncated: !!(lagBot && result.clientLag[lagBot].truncated) }
}

function print(r) {
  console.log('life pid    start        lifeS end            login brain spawn->brain  require/setup/register/start/first-callback ms  startup-stall(after)  longest block in last 35 s')
  for (const l of r.lives) {
    const p = l.phases, ph = ['require', 'setup', 'register', 'start', 'first-callback'].map(k => p[k] == null ? '-' : p[k]).join('/')
    const ss = l.startupStall ? `${sec(l.startupStall.ms)} s "${l.startupStall.step}" (+${sec(l.startupStall.afterStartupMs)})` : '-'
    const lb = l.longestNearExit ? `${l.longestNearExit.kind} ${sec(l.longestNearExit.ms)} s ${l.longestNearExit.source || ''} (ends ${sec(l.longestNearExit.endsBeforeExitMs)} s before exit)` : '-'
    console.log([l.life, l.pid, iso(l.start), l.lifeS ?? '-', l.endClass, l.login ? 'y' : 'n', l.brainLoaded ? 'y' : 'n', sec(l.spawnToBrainMs), ph, ss, lb].join('  '))
  }
  console.log(`\nobserver: ${r.observer.rows} retained rows; windows where it lost >= ${sec(r.observer.minExcessMs)} s of ${r.observer.pollMs} ms polls`)
  for (const w of r.observer.windows) {
    const rows = w.clientRows.map(c => `${c.kind === 'stall' ? 'S' : 'T'}${sec(c.ms)}`).join(' ') + (w.startupRows.length ? ' ' + w.startupRows.map(s => `${s.phase}${sec(s.ms)}`).join(' ') : '')
    console.log(`${iso(w.from)}-${iso(w.to)} polls ${w.polls} lost ${sec(w.excessMs)} s  brain ${w.brainRunning ? 'running' : 'NOT running'}  client: ${rows || '-'}`)
  }
  if (r.lagTruncated) console.log('\nclientLag was truncated: early rows may be missing')
}

if (require.main === module) {
  const args = process.argv.slice(2)
  const dir = args.find(a => !a.startsWith('--'))
  if (!dir) { console.error('usage: node tools/offline/relaunch-timeline.js <runDir> [--poll-ms=2000] [--json]'); process.exit(2) }
  const pollMs = +((args.find(a => a.startsWith('--poll-ms=')) || '').split('=')[1] || 2000)
  const r = analyse(dir, { pollMs })
  if (args.includes('--json')) console.log(JSON.stringify(r, null, 1))
  else print(r)
}
module.exports = { analyse, markers, observerWindows }
