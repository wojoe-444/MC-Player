// brain/autopilot/forwardledger.js: the forecast ledger of the forward model (issue #455): every forecast the model makes, and what really happened. Pure: injected clock, no files.
//
//   open(forecast)                      -> id     a forecast is made (the plan that will run, with its estimates)
//   close(id, outcome)                  -> entry  it ran: { units, ms, ok } as MEASURED by the caller (a bag count before and after, the clock), never as claimed
//   abandon(id, why)                    the run was cut short (an abort, a restart): kept as interrupted, never as a success or a failure, never in the error statistics
//   coolSite(key, until, why, at)       a site that gave nothing (or could not be reached) is not offered again until `until`, or until it is seen again after `at`
//   bias(kind)                          -> { n, ms, yield } actual / forecast, shrunk toward 1 (K pseudo-runs), for the kinds the learner cannot see (the tunnel)
//   summary()                           -> counts and the error of the forecasts (units, time, calibration of p), the number brain/memory and the dashboard can show
// Bounded: the last MAX entries, a handful of cooling sites. The file is the runtime's business (forwards.js); this holds and answers.
'use strict'

const MAX = 60, MAX_COOL = 24, MAX_OPEN = 8, K = 3
const num = (x) => typeof x === 'number' && Number.isFinite(x)
const r3 = (x) => Math.round(x * 1000) / 1000
const smape = (a, b) => { const d = (Math.abs(a) + Math.abs(b)) / 2; return d > 0 ? Math.abs(a - b) / d : 0 }
const mean = (a) => a.length ? a.reduce((s, x) => s + x, 0) / a.length : null

function createLedger({ now = Date.now, data = null } = {}) {
  let seq = 0
  const open = new Map()
  let entries = [], cool = {}, counts = { opened: 0, closed: 0, abandoned: 0, shadow: 0 }
  if (data && typeof data === 'object') {
    if (Array.isArray(data.entries)) entries = data.entries.filter(e => e && num(e.t) && e.forecast && e.actual).slice(-MAX)
    if (data.cool && typeof data.cool === 'object') for (const [k, v] of Object.entries(data.cool).slice(0, MAX_COOL)) if (v && num(v.until)) cool[String(k).slice(0, 80)] = { until: v.until, at: num(v.at) ? v.at : 0, why: String(v.why || '').slice(0, 80) }
    if (data.counts) for (const k of Object.keys(counts)) if (num(data.counts[k]) && data.counts[k] >= 0) counts[k] = data.counts[k]
  }

  function openForecast(f, { mode = 'on', chosen = null } = {}) {
    if (!f || typeof f !== 'object') return null
    const id = `f${now().toString(36)}-${++seq}`
    open.set(id, { id, t: now(), mode, forecast: { id: f.id, kind: f.kind, probe: !!f.probe, plan: f.plan, ask: f.ask, units: f.units, unitsLow: f.unitsLow, ms: f.ms, msHigh: f.msHigh, p: f.p, confidence: f.confidence, basis: f.basis, trip: f.trip, bias: f.bias || null, site: f.site || null }, chosen })
    while (open.size > MAX_OPEN) open.delete(open.keys().next().value)
    counts.opened++
    return id
  }
  // a shadow forecast is only counted: nothing ran under it, so it can never be compared with an outcome
  const noteShadow = () => { counts.shadow++ }

  function close(id, outcome) {
    const o = open.get(id); if (!o) return null
    open.delete(id)
    if (!outcome || !num(outcome.units) || !num(outcome.ms)) return null
    const f = o.forecast, units = Math.max(0, outcome.units), ms = Math.max(0, outcome.ms), ask = Math.max(1, f.ask || 1)
    const ok = outcome.ok != null ? !!outcome.ok : units >= ask
    const entry = {
      id, t: now(), kind: f.kind, plan: f.plan, forecast: f, actual: { units, ms, ok, why: String(outcome.why || '').slice(0, 100) },
      error: { units: r3(Math.abs(f.units - Math.min(units, ask)) / ask), time: r3(smape(f.ms, ms)), brier: r3(Math.pow((num(f.p) ? f.p : 0.5) - (ok ? 1 : 0), 2)), belowLow: units < f.unitsLow, overHigh: ms > f.msHigh }
    }
    entries.push(entry); if (entries.length > MAX) entries.shift()
    counts.closed++
    return entry
  }
  // how many forecasts of a leg to this place have been settled (the forward model's own visits: a probe is allowed once)
  const visits = (key) => entries.filter(e => e.forecast && e.forecast.site && e.forecast.site.key === key && e.kind !== 'branch').length
  function abandon(id, why) { if (open.delete(id)) { counts.abandoned++; return true } return false }

  function coolSite(key, until, why, at = now()) {
    if (!key || !num(until)) return
    cool[String(key).slice(0, 80)] = { until, at, why: String(why || '').slice(0, 80) }
    const ks = Object.keys(cool)
    if (ks.length > MAX_COOL) for (const k of ks.sort((a, b) => cool[a].until - cool[b].until).slice(0, ks.length - MAX_COOL)) delete cool[k]
  }
  const coolOf = (key) => { const c = cool[key]; return c && c.until > now() ? c : (c ? (delete cool[key], null) : null) }

  // actual / forecast, over the last few closed runs of a kind, shrunk toward 1 by K pseudo-runs (one bad day cannot rewrite the model)
  function bias(kind) {
    const es = entries.filter(e => e.kind === kind).slice(-12)
    if (!es.length) return { n: 0, ms: 1, yield: 1 }
    const rms = mean(es.map(e => (e.forecast.ms > 0 ? e.actual.ms / e.forecast.ms : 1))), ry = mean(es.map(e => (e.forecast.units > 0 ? e.actual.units / e.forecast.units : 1)))
    const w = es.length / (es.length + K)
    return { n: es.length, ms: r3(1 + w * (rms - 1)), yield: r3(1 + w * (ry - 1)) }
  }

  function summary() {
    const es = entries
    const by = {}
    for (const e of es) { const b = by[e.kind] || (by[e.kind] = { n: 0, units: [], time: [], brier: [], below: 0, over: 0 }); b.n++; b.units.push(e.error.units); b.time.push(e.error.time); b.brier.push(e.error.brier); if (e.error.belowLow) b.below++; if (e.error.overHigh) b.over++ }
    const per = {}
    for (const [k, b] of Object.entries(by)) per[k] = { n: b.n, unitsError: r3(mean(b.units)), timeError: r3(mean(b.time)), brier: r3(mean(b.brier)), belowCautiousUnits: b.below, overCautiousTime: b.over }
    return {
      ...counts, open: open.size, entries: es.length, cooling: Object.keys(cool).filter(k => cool[k].until > now()).length,
      unitsError: es.length ? r3(mean(es.map(e => e.error.units))) : null, timeError: es.length ? r3(mean(es.map(e => e.error.time))) : null, brier: es.length ? r3(mean(es.map(e => e.error.brier))) : null,
      belowCautiousUnits: es.filter(e => e.error.belowLow).length, overCautiousTime: es.filter(e => e.error.overHigh).length, byKind: per, last: es.length ? es[es.length - 1] : null
    }
  }
  const toJSON = () => ({ entries: entries.slice(-MAX), cool: { ...cool }, counts: { ...counts } })
  return { open: openForecast, noteShadow, close, abandon, coolSite, coolOf, bias, visits, summary, toJSON, entries: () => entries.slice() }
}

module.exports = { createLedger, MAX, K }
