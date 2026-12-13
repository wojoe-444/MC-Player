'use strict'
// Per-sample timing for the detour runner's RCON position loop (timing.jsonl next to trace.jsonl).
// Diagnostic only. It never changes what the runner samples, when it samples, or how the trace is judged.
//
// Why: the 12 December placebo A probe lost 4.241 s between two position samples, and the saved trace
// could not say whether the runner's timer fired late, its event loop was held, or the RCON answer was
// slow (docs/ROUTE-FIELD-GAP-2026-12-12.md). Each row splits one sample interval, on the same clock
// as the trace's t, into the parts the loop passes through in order:
//   after   previous sample stamp -> sleep start (trace append of the previous sample, survey ack)
//   sleep   the fixed sleep as it actually lasted; timerLate = sleep minus the requested sleep
//   pre     sleep end -> RCON command sent (monitor checks)
//   rtt     RCON command sent -> answer received (server thread, RCON listener and loopback socket,
//           plus any time the runner's own loop was held before it could take the answer)
//   post    answer -> this sample's stamp (command log append, parsing)
// loopMax is the longest event-loop delay seen in the interval and cpu the process CPU time in it.
// A long loopMax with little CPU points to waiting or descheduling, a long one with high CPU to
// synchronous work. None of these identifies a cause on its own; the server log is the only
// server-side lag record and its silence cannot establish a duration.
//
// Rows stay in memory (capped) and are written once by flush(), after the probe, so recording adds no
// file I/O to the sampling loop. flush() never throws.
const fs = require('node:fs')
const { monitorEventLoopDelay } = require('node:perf_hooks')

const round = v => v == null ? null : Math.round(v * 1000) / 1000

function createSampleTiming({ file, sleepMs = 450, maxRows = 1500, now = () => performance.now(), wall = () => Date.now(),
  cpu = () => process.cpuUsage(), delay = monitorEventLoopDelay({ resolution: 20 }) } = {}) {
  const rows = []
  let zero = null, prev = null, marks = {}, dropped = 0, lastCpu = null, flushed = false, n = 0
  try { delay?.enable() } catch { delay = null }
  const loopMax = () => {
    try {
      const max = delay && delay.count > 0 ? delay.max / 1e6 : null
      delay?.reset()
      return round(max)
    } catch { return null }
  }
  const cpuMs = () => {
    try {
      const c = cpu(), used = lastCpu ? (c.user - lastCpu.user + c.system - lastCpu.system) / 1000 : null
      lastCpu = c
      return round(used)
    } catch { return null }
  }
  return {
    // zero is the trace clock origin (performance.now at gameplay start)
    start(z) { zero = z; prev = z; marks = {}; n = 0; cpuMs(); loopMax() },
    mark(name) { if (zero != null) marks[name] = now() },
    sample(t) {
      if (zero == null || !Number.isFinite(t)) return
      const stamp = zero + t * 1000
      // Only marks taken inside this interval, in loop order, count. Missing parts stay null, never zero.
      const order = ['sleep', 'wake', 'send', 'reply']
      const at = {}
      let floor = prev
      for (const k of order) {
        const v = marks[k]
        if (Number.isFinite(v) && v >= floor && v <= stamp) { at[k] = v; floor = v }
      }
      const span = (a, b) => a != null && b != null ? round(b - a) : null
      const slept = at.sleep != null && at.wake != null
      const row = {
        n: ++n, t, atMs: wall(), intervalMs: round(stamp - prev),
        afterMs: slept ? span(prev, at.sleep) : null,
        sleepMs: slept ? span(at.sleep, at.wake) : null,
        timerLateMs: slept ? round(at.wake - at.sleep - sleepMs) : null,
        preMs: span(slept ? at.wake : prev, at.send),
        rttMs: span(at.send, at.reply),
        postMs: span(at.reply, stamp),
        loopMaxMs: loopMax(), cpuMs: cpuMs()
      }
      prev = stamp
      marks = {}
      if (rows.length < maxRows) rows.push(row)
      else dropped++
    },
    get rows() { return rows },
    flush() {
      if (flushed) return false
      flushed = true
      try { delay?.disable() } catch { /* best effort */ }
      if (!file) return false
      try {
        const end = { kind: 'end', rows: rows.length, dropped, sleepMs, maxRows }
        fs.writeFileSync(file, [...rows, end].map(r => JSON.stringify(r) + '\n').join(''), { flag: 'wx' })
        return true
      } catch { return false }
    }
  }
}

module.exports = { createSampleTiming }
