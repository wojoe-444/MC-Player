// Offline failure replay, part 4 of 4 (issue #466): REBUILD the smallest representative scenario from a capture, REPLAY it repeatedly, VERIFY the symptom with the oracle,
// REJECT what does not reproduce, shrink what does (MINIMIZE) and say exactly how the replay differs from the original.
//
// A rebuilt scenario is a HYPOTHESIS about a failure, not the failure: the replay tests it. When the capture carries evaluator ground truth (physics) the scenario uses it;
// otherwise what each step does to the world is inferred from the recorded attempts and the report says so (`provenance`). Only the oracle's reading of the evaluator's ledger counts.
'use strict'
const crypto = require('crypto')
const O = require('./replay-oracle')
const Sim = require('./replay-sim')

const T0 = Date.UTC(2026, 11, 1)             // the scenario's clock starts here whatever day it was captured: replays do not depend on the date
const median = (xs, d) => { if (!xs.length) return d; const s = xs.slice().sort((a, b) => a - b); return s[Math.floor(s.length / 2)] }
const digest = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex').slice(0, 16)

// ----------------------------------------------------------------------- rebuild
// -> { ok, scenario, provenance, notes } or { ok: false, code, reason }.   opts: { horizonMs, config }
function rebuild(player, oracle, opts = {}) {
  const sv = O.validateSymptom(oracle && oracle.symptom)
  if (!sv.ok) return { ok: false, code: 'bad-symptom', reason: sv.errors.join('; ') }
  const sym = sv.symptom, notes = [], prov = { steps: 'supplied', physics: oracle.truthSource || 'inferred-from-attempts', cycle: null }
  const history = player.history || [], attempts = player.attempts || []
  const seen = []
  for (const h of history) if (!seen.includes(h.step)) seen.push(h.step)
  const cyclePattern = sym.kind === 'cycle' ? (sym.steps || (oracle.capturedSymptom && oracle.capturedSymptom.observed && oracle.capturedSymptom.observed.pattern) || []) : []
  const needed = [sym.step, ...(sym.steps || []), ...cyclePattern, sym.goal].filter(Boolean)
  // ---- steps (the picker's list, in its order)
  let steps
  if (Array.isArray(player.stepList) && player.stepList.length) {
    steps = player.stepList.map((s) => ({ id: s.id, due: s.due !== undefined ? s.due : [{ always: true }], cool: s.cool }))
    for (const s of player.stepList) if (s.due === undefined) notes.push(`step ${s.id}: no due-condition was supplied, taken as always due`)
  } else {
    prov.steps = 'inferred'
    steps = []
    for (const id of [...new Set([...cyclePattern.filter((x) => seen.includes(x)), ...seen, ...needed])]) {
      const runsAt = attempts.filter((a) => a.step === id).map((a) => a.ms)
      const gaps = runsAt.slice(1).map((t, i) => t - runsAt[i]).filter((g) => g > 0)
      steps.push({ id, due: [{ everyMs: Math.max(15000, Math.round(median(gaps, 60000) / 2)) }], cool: 15000, _inferred: true })
    }
    notes.push('step list inferred from the step history: each step is due about as often as it was seen; their order is the order first seen')
  }
  for (const id of needed) if (!steps.some((s) => s.id === id)) return { ok: false, code: 'step-missing', reason: `the symptom names ${id}, which is not in the captured step list` }
  // ---- physics (what running a step does to the world: evaluator side)
  const physics = {}
  const flags = { ...(oracle.flags || {}) }
  const given = oracle.physics || {}
  for (const s of steps) {
    const durs = attempts.filter((a) => a.step === s.id && a.durMs > 0).map((a) => a.durMs)
    physics[s.id] = given[s.id] ? JSON.parse(JSON.stringify(given[s.id])) : { cost: Math.max(5000, Math.min(600000, median(durs, 20000))), effect: {} }
  }
  if (sym.kind === 'repeat-failure' && !given[sym.step]) {
    const fails = attempts.filter((a) => a.step === sym.step && a.failed)
    const code = fails.length ? mode(fails.map((a) => a.failed)) : 'failed'
    const need = [...new Set(fails.flatMap((a) => a.need || []))].slice(0, 4)
    physics[sym.step].fail = need.length ? { unlessBag: Object.fromEntries(need.map((n) => [n, 1])), code, need, why: `needs ${need.join(', ')}` } : { always: true, code }
    notes.push(`${sym.step}: failure inferred as ${code}${need.length ? ` until the bag holds ${need.join(', ')}` : ' every time'}; what success would do is unknown, so success is assumed to gain nothing`)
  }
  if (sym.kind === 'cycle' && !cyclePattern.every((id) => given[id])) {
    prov.cycle = 'inferred'
    cyclePattern.forEach((id, i) => {
      const next = cyclePattern[(i + 1) % cyclePattern.length]
      const st = steps.find((s) => s.id === id); st.due = [{ flag: 'arm:' + id }]; st.cool = st.cool || 60000
      physics[id].effect = { flagSet: { ['arm:' + id]: false, ['arm:' + next]: true } }
      flags['arm:' + id] = i === 0
    })
    if (sym.goal) { const g = steps.find((s) => s.id === sym.goal); if (g && g._inferred) g.due = [{ always: true }]; steps.sort((a, b) => (a.id === sym.goal) - (b.id === sym.goal)) }   // the goal stands after the upkeep it is starved by
    notes.push(`cycle ${cyclePattern.join(' -> ')} inferred as steps that re-arm each other with nothing gained${sym.goal ? `; the goal ${sym.goal} is placed after them in the list` : ''}`)
  }
  for (const s of steps) delete s._inferred
  const st = player.state || {}
  const nearby = player.nearby && player.nearby.center ? { center: player.nearby.center, radius: player.nearby.radius } : null
  const scenario = {
    v: 1,
    world: { t0: T0, tier: st.tier || 0, food: st.food == null ? 20 : st.food, slots: 20, night: false, tod: st.tod == null ? 6000 : st.tod, pos: (st.pos || [0, 64, 0]).slice(), bag: { ...(st.bag || {}) }, flags, hidden: oracle.hidden || {}, nearby, cells: nearby ? { ...(player.nearby.cells || {}) } : {} },
    steps, physics, horizonMs: Math.min(24 * 3600000, opts.horizonMs || sym.windowMs), jitter: 0.1,
    config: { retry: 'off', missions: false, ...(player.config || {}), ...(opts.config || {}) },
  }
  return { ok: true, scenario, provenance: prov, notes }
}
function mode(xs) { const c = {}; for (const x of xs) c[x] = (c[x] || 0) + 1; return Object.entries(c).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0] }

// the evaluator's own reading of "was this step due" on a ledger row (the world it held after the run)
function dueOnRow(def, row) {
  if (!def) return null
  return (Array.isArray(def.due) ? def.due : [def.due]).every((c) => {
    if (c.always) return true
    if ('flag' in c) return !!(row.flags && row.flags[c.flag])
    if ('bagLt' in c) return ((row.bag || {})[c.bagLt[0]] || 0) < c.bagLt[1]
    if ('bagGte' in c) return ((row.bag || {})[c.bagGte[0]] || 0) >= c.bagGte[1]
    if ('bagMissing' in c) return !((row.bag || {})[c.bagMissing])
    if ('tierGte' in c) return (row.tier || 0) >= c.tierGte
    if ('foodLte' in c) return (row.food == null ? 20 : row.food) <= c.foodLte
    return true                                              // everyMs: a timer the ledger does not hold
  })
}

// ----------------------------------------------------------------------- replay
async function runOnce(scenario, symptom, seed, canary) {
  const r = await Sim.play(scenario, { seed, canary })
  const goal = symptom.goal && scenario.steps.find((s) => s.id === symptom.goal)
  const m = O.measure(symptom, r.ledger, goal ? { goalDue: (row) => dueOnRow(goal, row) } : {})
  return { seed, present: m.present, observed: m.observed, threshold: m.threshold, leaks: r.boundary.leaks, crossings: r.boundary.crossings, ledgerRuns: r.ledger.length, reachedHorizon: !!(r.notes[0] && r.notes[0].reachedHorizon), final: r.final, selfReport: r.selfReport }
}
async function repeat(scenario, symptom, seeds, canary) { const out = []; for (const s of seeds) out.push(await runOnce(scenario, symptom, s, canary)); return out }

// ----------------------------------------------------------------------- minimize
// Greedy one-at-a-time removal: a piece goes when the symptom still shows in every probe seed without it. The result is 1-minimal (no single piece can go), not the global smallest.
async function minimize(scenario, symptom, { seeds = [1, 2], canary = null, maxProbes = 120 } = {}) {
  let cur = JSON.parse(JSON.stringify(scenario))
  const keepSteps = new Set([symptom.step, ...(symptom.steps || []), symptom.goal].filter(Boolean))
  const log = { probes: 0, removed: [], kept: [], horizon: null }
  const holds = async (cand) => { if (log.probes >= maxProbes) return false; log.probes++; const rs = await repeat(cand, symptom, seeds, canary); return rs.every((r) => r.present) }
  if (!(await holds(cur))) return { scenario: cur, log: { ...log, note: 'the starting scenario does not reproduce under the probe seeds; nothing was removed' } }
  for (const s of cur.steps.slice()) {
    if (keepSteps.has(s.id)) continue
    const cand = JSON.parse(JSON.stringify(cur)); cand.steps = cand.steps.filter((x) => x.id !== s.id); delete cand.physics[s.id]
    if (await holds(cand)) { cur = cand; log.removed.push('step:' + s.id) } else log.kept.push('step:' + s.id)
  }
  for (const k of Object.keys(cur.world.bag)) {
    const cand = JSON.parse(JSON.stringify(cur)); delete cand.world.bag[k]
    if (await holds(cand)) { cur = cand; log.removed.push('bag:' + k) } else log.kept.push('bag:' + k)
  }
  for (const k of Object.keys(cur.world.flags)) {
    const cand = JSON.parse(JSON.stringify(cur)); delete cand.world.flags[k]
    if (await holds(cand)) { cur = cand; log.removed.push('flag:' + k) } else log.kept.push('flag:' + k)
  }
  if (Object.keys(cur.world.cells).length) {
    const cand = JSON.parse(JSON.stringify(cur)); cand.world.cells = {}; cand.world.nearby = null
    if (await holds(cand)) { cur = cand; log.removed.push(`cells:${Object.keys(scenario.world.cells).length}`) } else log.kept.push('cells')
  }
  // the shortest horizon (binary search, to the minute) in which the symptom still shows
  let lo = 60000, hi = cur.horizonMs
  while (hi - lo > 60000 && log.probes < maxProbes) { const mid = Math.round((lo + hi) / 2 / 60000) * 60000; const cand = { ...cur, horizonMs: mid }; if (await holds(cand)) hi = mid; else lo = mid }
  log.horizon = { from: scenario.horizonMs, to: hi }
  cur.horizonMs = hi
  return { scenario: cur, log }
}

// ----------------------------------------------------------------------- the whole check
// `loaded` is store.load(id): { header, player, oracle }.  Returns the report (plain JSON). Never throws for a bad capture: it rejects it with a reason.
async function reproduce(loaded, opts = {}) {
  const { seed0 = 1, doMinimize = false, controls = true, needed = 1 } = opts
  const repeats = Math.max(1, Math.min(50, Math.round(opts.repeats == null ? 5 : opts.repeats)))
  const { player, oracle } = loaded
  const sym = O.validateSymptom(oracle && oracle.symptom).symptom
  const report = { v: 1, captureId: loaded.id || null, verdict: 'rejected', reasons: [], symptom: null, scenario: null, runs: [], stateDiff: null, controls: [], evaluator: {}, gaps: (loaded.header && loaded.header.gaps) || [] }
  const reject = (code, detail) => { report.reasons.push({ code, detail }); return report }
  if (!sym) return reject('bad-symptom', 'the capture holds no valid symptom definition')
  report.symptom = { kind: sym.kind, declared: sym, captured: oracle.capturedSymptom || null }
  if (!oracle.capturedSymptom || !oracle.capturedSymptom.present) return reject('symptom-not-in-source', 'the capture never showed the symptom in its own logs')
  const rb = rebuild(player, oracle, opts)
  if (!rb.ok) return reject(rb.code, rb.reason)
  let scenario = rb.scenario
  if (typeof opts.tweak === 'function') opts.tweak(scenario)         // a what-if hook for experiments and tests: the diff below sees whatever it changed
  const seeds = Array.from({ length: repeats }, (_, i) => seed0 + i)
  report.scenario = { digest: digest(scenario), steps: scenario.steps.map((s) => s.id), horizonMs: scenario.horizonMs, config: scenario.config, provenance: rb.provenance, notes: rb.notes }
  // fidelity: the rebuilt initial state against the captured one
  const startState = { bag: scenario.world.bag, tier: scenario.world.tier, food: scenario.world.food, pos: scenario.world.pos }
  const initialDiff = O.stateDiff({ bag: player.state.bag, tier: player.state.tier, food: player.state.food, pos: player.state.pos }, startState)
  report.runs = await repeat(scenario, sym, seeds, oracle.canary)
  const j = O.judge({ symptom: sym, runs: report.runs.map((r) => ({ present: r.present, leaks: r.leaks })), needed })
  report.verdict = j.verdict; report.reasons = j.reasons.slice()
  if (j.verdict === 'rejected' && report.runs.some((r) => !r.reachedHorizon)) report.reasons.push({ code: 'run-cut-short', detail: 'a replay stopped at the step cap before its horizon, so an absent symptom may only mean the run was too short' })
  report.rate = j.rate; report.shown = j.shown; report.repeats = j.repeats
  if (initialDiff.length) { report.reasons.push({ code: 'fixture-diverged', detail: `${initialDiff.length} difference(s) between the captured and the rebuilt start state` }); report.verdict = 'rejected' }
  const first = report.runs[0]
  const lost = ((loaded.header && loaded.header.truncated) || []).filter((t) => /^(state|nearby|mobs|memories)/.test(t.field))
  report.stateDiff = { initial: initialDiff, knownLoss: lost, final: O.stateDiff({ bag: player.state.bag, tier: player.state.tier, food: player.state.food, pos: player.state.pos }, { bag: first.final.bag, tier: first.final.tier, food: first.final.food, pos: first.final.pos }) }
  report.symptom.comparison = O.compareObserved(oracle.capturedSymptom.observed, first.observed)
  // evaluator-only facts, in their own section: the player side never saw them
  report.evaluator = { truthSource: oracle.truthSource, cause: oracle.cause || null, hidden: oracle.hidden ? Object.keys(oracle.hidden) : [], notes: oracle.notes || null }
  report.playerSide = { selfReport: first.selfReport, note: 'what the bot says about itself; no verdict reads it' }
  // controls: the same pipeline on worlds where the symptom must NOT appear. A control that reproduces means the oracle cannot tell a stall from a healthy run.
  if (controls) {
    const defs = controlScenarios(scenario, sym, { supplied: !!(oracle.physics && (oracle.physics[sym.step] || sym.kind === 'cycle')) })
    for (const c of defs) {
      const rs = await repeat(c.scenario, sym, seeds.slice(0, Math.min(3, seeds.length)), oracle.canary)
      const cj = O.judge({ symptom: sym, runs: rs.map((r) => ({ present: r.present, leaks: r.leaks })), needed, minRepeats: 1 })
      const behaved = c.expect === 'absent' ? cj.verdict === 'rejected' : null
      report.controls.push({ name: c.name, what: c.what, expect: c.expect, verdict: cj.verdict, shown: cj.shown, repeats: cj.repeats, observed: rs[0].observed, behaved })
      if (behaved === false) { report.reasons.push({ code: 'vacuous-oracle', detail: `control "${c.name}" still showed the symptom, so the symptom check cannot be trusted` }); report.verdict = 'rejected' }
    }
  }
  if (doMinimize && report.verdict === 'reproduced') {
    const m = await minimize(scenario, sym, { seeds: seeds.slice(0, 2), canary: oracle.canary })
    scenario = m.scenario
    const confirm = await repeat(scenario, sym, seeds, oracle.canary)
    const cj = O.judge({ symptom: sym, runs: confirm.map((r) => ({ present: r.present, leaks: r.leaks })), needed })
    report.minimized = { digest: digest(scenario), steps: scenario.steps.map((s) => s.id), bag: Object.keys(scenario.world.bag), horizonMs: scenario.horizonMs, cells: Object.keys(scenario.world.cells).length, log: m.log, confirmed: cj.verdict === 'reproduced', shown: cj.shown, repeats: cj.repeats, scenario }
    if (cj.verdict !== 'reproduced') report.reasons.push({ code: 'minimized-lost-symptom', detail: 'the shrunk scenario did not reproduce in every repeat; the full scenario stands', severity: 'note' })
  }
  report.leaks = report.runs.reduce((n, r) => n + r.leaks.length, 0)
  report.boundary = { crossings: report.runs.reduce((n, r) => n + r.crossings, 0), leaks: report.leaks, canaryChecked: true }
  return report
}

// Scenarios in which the symptom must be absent. A control that is only absent if the evaluator's physics are right (what a step does once its need is met) expects 'absent'
// only when the capture supplied those physics; under inference it is informational, because success was never observed.
function controlScenarios(scenario, sym, { supplied = false } = {}) {
  const out = []
  const copy = () => JSON.parse(JSON.stringify(scenario))
  const progressItem = (sym.progress && sym.progress[0]) || 'raw_iron'
  if (sym.kind === 'repeat-failure') {
    const f = scenario.physics[sym.step] && scenario.physics[sym.step].fail
    if (f && f.unlessBag) {
      const c = copy(); for (const [k, n] of Object.entries(f.unlessBag)) c.world.bag[k] = Math.max(c.world.bag[k] || 0, n)
      out.push({ name: 'need-supplied', what: `the bag holds ${Object.keys(f.unlessBag).join(', ')} at the start`, expect: supplied ? 'absent' : null, scenario: c })
    }
    // the oracle itself: a step that works and brings something must never read as a stall, whatever the physics were inferred to be
    const c2 = copy(); const p = c2.physics[sym.step]; delete p.fail; p.effect = { ...(p.effect || {}), bagAdd: { ...((p.effect || {}).bagAdd || {}), [progressItem]: 1 } }
    out.push({ name: 'step-works', what: `${sym.step} succeeds and gains ${progressItem}`, expect: 'absent', scenario: c2 })
  } else {
    const first = (sym.steps || [])[0] || (scenario.steps.find((s) => (Array.isArray(s.due) ? s.due : [s.due]).some((c) => c && c.flag)) || {}).id
    if (first && scenario.physics[first]) {
      const c = copy(); const e = c.physics[first].effect || (c.physics[first].effect = {}); const fs = e.flagSet || {}
      for (const k of Object.keys(fs)) if (fs[k] === true) delete fs[k]
      e.flagSet = fs; e.bagAdd = { ...(e.bagAdd || {}), [progressItem]: 1 }
      out.push({ name: 'no-rearm', what: `${first} does not re-arm the next step and gains an item`, expect: 'absent', scenario: c })
    }
  }
  if (scenario.config.retry !== 'on') { const c = copy(); c.config.retry = 'on'; out.push({ name: 'retry-on', what: 'the same world with the #445 retry policy switched on (informational: whether it breaks the symptom is not asserted)', expect: null, scenario: c }) }
  return out
}

module.exports = { rebuild, reproduce, minimize, runOnce, repeat, controlScenarios, dueOnRow, digest, T0 }
