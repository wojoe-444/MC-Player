'use strict'

// Relative monotonic milliseconds only. Keep a bounded prefix of each stream.
function start(period, now = () => process.hrtime.bigint(), schedule = setTimeout, cancel = clearTimeout) {
  const origin = now()
  const ms = () => Number((now() - origin) / 1000000n)
  const data = {
    version: 1, heartbeatMs: 1000, beats: [], sleeps: [], samples: [], ticks: [], guards: [],
    truncated: false, endMs: null
  }
  function append(rows, limit, row) {
    if (rows.length < limit) rows.push(row)
    else data.truncated = true
    return row
  }
  let timer, previous = null
  function arm() {
    timer = schedule(beat, data.heartbeatMs)
    timer.unref?.()
  }
  function beat() {
    if (data.endMs !== null) return
    append(data.beats, 4096, ms())
    arm()
  }
  arm()
  return {
    sleep(requestedMs) {
      const span = append(data.sleeps, 1280, [ms(), requestedMs, null])
      return () => { span[2] = ms() }
    },
    sample(rc) {
      const row = append(data.samples, 1280, { startMs: ms(), commands: [], endMs: null })
      return {
        cmd(command) {
          const span = append(row.commands, 6, [ms(), null])
          const settle = () => { span[1] = ms() }
          // Observe settlement without replacing the promise or handling the sample's error.
          let reply
          try { reply = rc.cmd(command) } catch (error) { settle(); throw error }
          reply.then(settle, settle)
          return reply
        },
        finish() { row.endMs = ms() }
      }
    },
    tick(supervisor) {
      const span = append(data.ticks, 1280, [ms(), null])
      try { return supervisor.tick() } finally { span[1] = ms() }
    },
    guard(check) {
      const startMs = ms()
      // Nominal first eligible millisecond for the runner's strict > comparison.
      const dueMs = (previous ?? 0) + period + 1
      const row = append(data.guards, 256, {
        dueMs, startMs, spacingMs: previous === null ? null : startMs - previous,
        latenessMs: startMs - dueMs, endMs: null, elapsedMs: null
      })
      previous = startMs
      try { return check() } finally {
        row.endMs = ms()
        row.elapsedMs = row.endMs - startMs
      }
    },
    stop() {
      cancel(timer)
      data.endMs ??= ms()
      // A blocked final sample can end play before an overdue callback runs.
      data.maxHeartbeatGapMs = null
      if (!data.truncated && data.beats.length) {
        let last = 0, max = 0
        for (const at of data.beats) { max = Math.max(max, at - last); last = at }
        data.maxHeartbeatGapMs = Math.max(max, data.endMs - last)
      }
      return data
    }
  }
}

module.exports = { start }
