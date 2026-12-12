// Stage timings of a run, and of a set of runs. Pure.
//   stageTimes(sc, ctx)        -> { stages: { id: seconds|null }, furthest, stalledBefore }     a scenario's own stages (sc.stages) on the run's clock
//   stepSeconds(steps, t0, end) -> { step: seconds }                                            where the bot's brain spent the run (steps.jsonl: step changes)
//   summarize(rows)            -> per stage: how many runs reached it, and the min / median / max seconds among those that did
'use strict'

function stageTimes(sc, ctx) {
  if (typeof sc.stages !== 'function') return { stages: {}, furthest: null, stalledBefore: null }
  const list = sc.stages(ctx), stages = {}
  for (const [id, t] of list) stages[id] = typeof t === 'number' ? Math.round(t) : null
  // the order the scenario lists them in is the order of the work; "furthest" is the last one reached in that order, "stalledBefore" the next one
  let furthest = null, stalledBefore = null
  for (const [id] of list) { if (stages[id] != null) { furthest = id; stalledBefore = null } else if (stalledBefore == null) stalledBefore = id }
  return { stages, furthest, stalledBefore }
}

function stepSeconds(steps, t0, end, top = 12) {
  const out = {}
  const rows = (steps || []).filter(s => typeof s.t === 'number' && s.t <= end).sort((a, b) => a.t - b.t)
  for (let i = 0; i < rows.length; i++) {
    const from = Math.max(rows[i].t, t0), to = i + 1 < rows.length ? rows[i + 1].t : end
    if (to > from) out[rows[i].step] = (out[rows[i].step] || 0) + (to - from) / 1000
  }
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1]).slice(0, top).map(([k, v]) => [k, Math.round(v)]))
}

const median = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2)) : null }
// rows: [{ stages: { id: seconds|null } }] in the order of the work; only runs that count (pass / bot-failure) should be passed in
function summarize(rows) {
  const ids = []; for (const r of rows) for (const id of Object.keys(r.stages || {})) if (!ids.includes(id)) ids.push(id)
  return ids.map(id => {
    const ts = rows.map(r => (r.stages || {})[id]).filter(t => typeof t === 'number')
    return { stage: id, reached: ts.length, of: rows.length, min: ts.length ? Math.min(...ts) : null, median: median(ts), max: ts.length ? Math.max(...ts) : null }
  })
}

module.exports = { stageTimes, stepSeconds, summarize, median }
