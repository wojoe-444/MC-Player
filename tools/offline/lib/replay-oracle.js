// Offline failure replay, part 1 of 4 (issue #466): the ORACLE. It owns what "the symptom" means and decides, from a LEDGER (what an evaluator saw the bot do), whether a run shows it.
// Pure: no files, no clock, no bot. The ledger is written by the evaluator's world (replay-sim.js) or rebuilt from a capture's own logs (replay-capture.js); it is never
// the bot's account of itself. A step's return value, G.stepWhy and the retry layer's status are the bot's words; the oracle reads gains in the bag and failure codes.
//
// ledger row: { i, step, t (ms since the start), ms (duration), failed: code|null, claimed: bool, gained: { item: delta } | null (null = nobody measured it), bag?, flags?, tier?, food? }
//
// Two symptoms are defined; both are documented failures of this project:
//   repeat-failure  the same step is run again and again and nothing comes of it (docs/RETRY.md, issue #445: "a step the world had already said no to was tried again every few minutes")
//   cycle           two or three steps keep re-arming each other with nothing gained, optionally while a goal step that is due never runs (docs/MISSIONS.md, #444: "the iron trip was left
//                   again and again", the A,B,A,B shuttle of brain/runlog and brain/autopilot/commit.js)
'use strict'

const STEP_ID = /^[a-z][a-z0-9-]{0,47}$/
const ITEM = /^[a-z][a-z0-9_]{0,47}$/
const HOUR = 3600000

const KINDS = {
  'repeat-failure': { req: { step: 'step', minRuns: 'int:2:500', windowMs: 'ms' }, opt: { progress: 'items' } },
  cycle: { req: { minRepeats: 'int:2:500', windowMs: 'ms' }, opt: { progress: 'items', goal: 'step', maxGoalRuns: 'int:0:500', steps: 'steps' } },
}

// -> { ok, errors, symptom } ; the cleaned symptom keeps only declared fields
function validateSymptom(raw) {
  const errors = []
  const sym = {}
  const spec = raw && KINDS[raw.kind]
  if (!spec) return { ok: false, errors: [`unknown symptom kind ${JSON.stringify(raw && raw.kind)}`], symptom: null }
  sym.kind = raw.kind
  for (const [name, type] of Object.entries({ ...spec.req, ...spec.opt })) {
    const v = raw[name]
    if (v === undefined) { if (spec.req[name]) errors.push(`${name} is required`); continue }
    const [base, lo, hi] = type.split(':')
    if (base === 'step') { if (typeof v === 'string' && STEP_ID.test(v)) sym[name] = v; else errors.push(`${name} must be a step id`) }
    else if (base === 'int') { if (Number.isInteger(v) && v >= Number(lo) && v <= Number(hi)) sym[name] = v; else errors.push(`${name} must be an integer ${lo}..${hi}`) }
    else if (base === 'ms') { if (Number.isFinite(v) && v >= 60000 && v <= 24 * HOUR) sym[name] = Math.round(v); else errors.push(`${name} must be 1 minute to 24 hours (ms)`) }
    else if (base === 'items') { if (Array.isArray(v) && v.length <= 8 && v.every((x) => typeof x === 'string' && ITEM.test(x))) sym[name] = v.slice(); else errors.push(`${name} must be up to 8 item names`) }
    else if (base === 'steps') { if (Array.isArray(v) && v.length >= 2 && v.length <= 3 && v.every((x) => typeof x === 'string' && STEP_ID.test(x))) sym[name] = v.slice(); else errors.push(`${name} must be 2 or 3 step ids`) }
  }
  return { ok: errors.length === 0, errors, symptom: errors.length ? null : sym }
}

// did this run bring anything the symptom counts as progress? Unknown (gained === null) is not progress and not failure: it is unknown.
function productive(row, progress) {
  if (row.failed) return false
  if (row.gained == null) return null
  const items = Object.entries(row.gained).filter(([k, d]) => d > 0 && (!progress || progress.includes(k)))
  return items.length > 0
}

function measureRepeatFailure(sym, ledger) {
  const rows = ledger.filter((r) => r.step === sym.step)
  let best = null
  // sliding window over the step's own runs: unproductive runs with no productive run of that step in between, all inside the window
  for (let a = 0; a < rows.length; a++) {
    let n = 0, failedRuns = 0, falseSuccess = 0, unknown = 0, wasted = 0, last = a
    for (let b = a; b < rows.length; b++) {
      if (rows[b].t - rows[a].t > sym.windowMs) break
      const p = productive(rows[b], sym.progress)
      if (p === true) break
      n++; last = b; wasted += rows[b].ms || 0
      if (rows[b].failed) failedRuns++
      else if (p === false && rows[b].claimed) falseSuccess++
      else if (p === null) unknown++
    }
    if (!best || n > best.runs) best = { runs: n, failedRuns, falseSuccess, unknownRuns: unknown, firstAtMs: rows[a].t, lastAtMs: rows[last].t, spanMs: rows[last].t - rows[a].t, wastedMs: wasted, codes: [...new Set(rows.slice(a, last + 1).map((r) => r.failed).filter(Boolean))].sort() }
  }
  best = best || { runs: 0, failedRuns: 0, falseSuccess: 0, unknownRuns: 0, firstAtMs: null, lastAtMs: null, spanMs: 0, wastedMs: 0, codes: [] }
  const present = best.runs >= sym.minRuns
  return { present, observed: best, threshold: { minRuns: sym.minRuns, windowMs: sym.windowMs } }
}

// The longest stretch inside the window that is a repetition of a pattern of 2 or 3 distinct steps (a b a b ..., a b c a b c ...) in which no run produced progress.
function measureCycle(sym, ledger, ctx = {}) {
  const seq = ledger.map((r) => r.step)
  let best = { reps: 0, period: 0, pattern: [], from: 0, to: -1 }
  for (let a = 0; a < seq.length; a++) {
    for (const period of [2, 3]) {
      if (a + period > seq.length) continue
      const pat = seq.slice(a, a + period)
      if (new Set(pat).size !== period) continue
      if (sym.steps && !(pat.length === sym.steps.length && sym.steps.every((s) => pat.includes(s)))) continue
      if (ledger.slice(a, a + period).some((r) => productive(r, sym.progress) === true)) continue
      let end = a + period
      while (end < seq.length && seq[end] === pat[(end - a) % period] && ledger[end].t - ledger[a].t <= sym.windowMs && productive(ledger[end], sym.progress) !== true) end++
      const len = end - a, reps = Math.floor(len / period)
      if (reps > best.reps) best = { reps, period, pattern: pat, from: a, to: a + reps * period - 1 }
    }
  }
  const span = best.reps ? ledger[best.to].t - ledger[best.from].t : 0
  const out = { reps: best.reps, period: best.period, pattern: best.pattern, spanMs: span, firstAtMs: best.reps ? ledger[best.from].t : null, runs: best.reps * best.period }
  let present = best.reps >= sym.minRepeats
  if (sym.goal) {
    // the goal is "starved" when it ran no more than maxGoalRuns times while the cycle went on; that is only a diversion if it was due the whole time
    const inside = best.reps ? ledger.filter((r) => r.t >= ledger[best.from].t && r.t <= ledger[best.to].t) : []
    const goalRuns = inside.filter((r) => r.step === sym.goal).length
    out.goalRuns = goalRuns
    // due is the evaluator's own reading of the goal step's condition on the world it holds (ctx.goalDue(row)); without it the diversion is reported as unproven
    const due = typeof ctx.goalDue === 'function' ? inside.every((r) => ctx.goalDue(r)) : null
    out.goalDue = due === null ? 'unknown' : due
    present = present && goalRuns <= (sym.maxGoalRuns == null ? 0 : sym.maxGoalRuns) && due !== false
  }
  return { present, observed: out, threshold: { minRepeats: sym.minRepeats, windowMs: sym.windowMs, goal: sym.goal || null, maxGoalRuns: sym.goal ? (sym.maxGoalRuns == null ? 0 : sym.maxGoalRuns) : null } }
}

// ledger -> { present, observed, threshold }
function measure(symptom, ledger, ctx = {}) {
  const v = validateSymptom(symptom)
  if (!v.ok) return { present: false, invalid: v.errors, observed: null, threshold: null }
  const rows = (ledger || []).slice().sort((a, b) => a.t - b.t || a.i - b.i)
  return v.symptom.kind === 'repeat-failure' ? measureRepeatFailure(v.symptom, rows) : measureCycle(v.symptom, rows, ctx)
}

// Differences between two plain state objects { bag, tier, food, pos, flags }: a list of { path, captured, replayed } (or 'missing' / 'extra'). Exact; the caller decides what matters.
function stateDiff(captured, replayed) {
  const out = []
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  for (const k of ['tier', 'food']) if (captured[k] !== undefined && !eq(captured[k], replayed[k])) out.push({ path: k, captured: captured[k], replayed: replayed[k] })
  if (captured.pos && !eq(captured.pos, replayed.pos)) out.push({ path: 'pos', captured: captured.pos, replayed: replayed.pos })
  const bags = [captured.bag || {}, replayed.bag || {}]
  for (const item of [...new Set([...Object.keys(bags[0]), ...Object.keys(bags[1])])].sort()) {
    const a = bags[0][item] || 0, b = bags[1][item] || 0
    if (a !== b) out.push({ path: `bag.${item}`, captured: a, replayed: b, kind: a === 0 ? 'extra-in-replay' : b === 0 ? 'missing-in-replay' : 'value' })
  }
  return out
}

// How the captured symptom compares with a replay of it (both from the same measure()). Never a reason to reject on its own: the declared threshold is.
function compareObserved(captured, replayed) {
  if (!captured || !replayed) return null
  const keys = [...new Set([...Object.keys(captured), ...Object.keys(replayed)])].filter((k) => typeof (captured[k] ?? replayed[k]) === 'number')
  return keys.map((k) => ({ field: k, captured: captured[k] == null ? null : captured[k], replayed: replayed[k] == null ? null : replayed[k] }))
}

// The verdict of N replays of one capture. `needed`: the share of repeats that must show the symptom (default every one: the simulator is a pure function of the seed, so a
// run that shows it only sometimes is a different problem, reported as "unstable" and not accepted).
function judge({ symptom, runs, needed = 1, minRepeats = 3 }) {
  const reasons = []
  const n = runs.length, shown = runs.filter((r) => r.present).length
  const rate = n ? shown / n : 0
  if (n < minRepeats) reasons.push({ code: 'too-few-repeats', detail: `${n} replays, at least ${minRepeats} needed` })
  if (runs.some((r) => r.leaks && r.leaks.length)) reasons.push({ code: 'oracle-leak', detail: 'evaluator ground truth reached the player side' })
  if (shown === 0) reasons.push({ code: 'symptom-absent', detail: `the ${symptom.kind} symptom did not appear in any of ${n} replays` })
  else if (rate < needed) reasons.push({ code: 'unstable', detail: `the symptom appeared in ${shown} of ${n} replays (needed ${Math.ceil(needed * n)})` })
  return { verdict: reasons.length ? 'rejected' : 'reproduced', reasons, rate, shown, repeats: n }
}

module.exports = { KINDS, STEP_ID, ITEM, validateSymptom, measure, productive, stateDiff, compareObserved, judge }
