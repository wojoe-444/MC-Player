'use strict'

// One byte range per run.js launch. A pending backoff at the end of a range
// cannot turn the first child of the next supervisor into an automatic restart.
function children(log, offsets) {
  if (!log || !offsets.length) return null
  let starts = 0, exits = 0
  for (const [i, from] of offsets.entries()) {
    const to = offsets[i + 1] ?? log.length
    if (!Number.isSafeInteger(from) || from < 0 || from >= to || to > log.length) return null
    let running = false, seen = false
    for (const line of log.toString('utf8', from, to).split(/\r?\n/)) {
      if (!line.includes('SUPERVISOR ')) continue
      if (/^SUPERVISOR started join\.js pid [1-9]\d* at \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(line)) {
        if (running) return null
        starts++
        seen = running = true
      } else if (/^SUPERVISOR join\.js exited \(code (?:null|\d+)\) after \d+s; restarting in \d+s$/.test(line)) {
        if (!running) return null
        exits++
        running = false
      } else return null // unknown format, torn record or an in-supervisor deploy request
    }
    if (!seen) return null
  }
  return { starts, exits, automatic: starts - offsets.length }
}

function relaunches(log, offsets, events, planned) {
  // The legacy retry counter also increments on gave-up. Count launches only.
  const supervisor = events.filter(e => e.event === 'restart').length
  const requested = events.filter(e => e.event === 'restart-requested').length
  const launches = events.filter(e => e.event === 'start').length + supervisor + requested
  const child = launches === offsets.length ? children(log, offsets) : null
  return {
    childStarts: child?.starts ?? null, childExits: child?.exits ?? null,
    automaticChildRestarts: child?.automatic ?? null,
    supervisorRestarts: supervisor, plannedRestarts: planned, otherRequestedRestarts: requested - planned,
    unrequestedRestarts: child ? child.automatic + supervisor : null
  }
}

module.exports = { relaunches }
