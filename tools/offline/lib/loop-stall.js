'use strict'
// Timestamped event-loop stall lines for a child process's own log (the detour walker's walker.log).
// Diagnostic only: it never changes what the process does, and it writes at most maxLines stall lines.
//
// Why: the 12 December south-wide training lost its client to a server "Timed out" with no way to
// tell from walker.log when, or whether, the walker's event loop had stopped (docs/DETOUR-TIMEOUT-2026-12-12.md).
// Each line carries wall time (to line up with the server log), how late the timer fired and the CPU
// this process used meanwhile. CPU includes all threads and can exceed one core. A low share can indicate
// waiting or scheduling delays. Neither value identifies a cause on its own.
function createStallWatch({ write = s => process.stderr.write(s + '\n'), now = () => performance.now(), cpu = () => process.cpuUsage(),
  wall = () => new Date().toISOString(), everyMs = 250, thresholdMs = 2000, maxLines = 20 } = {}) {
  let last = now(), lastCpu = cpu(), lines = 0, timer = null
  const note = s => { try { write('[loop-stall] ' + wall() + ' ' + s) } catch { /* diagnostics are best effort */ } }
  const emit = s => { if (lines < maxLines) { lines++; note(s + (lines === maxLines ? ' (line cap reached)' : '')) } }
  function check() {
    const t = now(), c = cpu()
    const gap = t - last, late = gap - everyMs
    if (late >= thresholdMs) {
      const used = (c.user - lastCpu.user + c.system - lastCpu.system) / 1000
      emit(`late=${(late / 1000).toFixed(3)}s cpu=${(used / 1000).toFixed(3)}s share=${gap > 0 ? (used / gap).toFixed(2) : 'n/a'}`)
    }
    last = t; lastCpu = c
  }
  return {
    check,
    start() { if (timer) return this; note(`watching every ${everyMs}ms, threshold ${thresholdMs}ms`); last = now(); lastCpu = cpu(); timer = setInterval(check, everyMs); timer.unref?.(); return this },
    stop() { clearInterval(timer); timer = null },
    note,   // one-off lines (a fatal error) bypass the stall cap
    get lines() { return lines }
  }
}

module.exports = { createStallWatch }
