// brain/autopilot/projectverify.js: does a finished facility do what it is for? (issue #456; the project graph's counterpart to brain/outcome.) Pure: no bot, no clock, no files.
//
// brain/outcome says it for the mob farm, the tree farm and the pens (a farm that passed every inspection made nothing for a day, on a Peaceful world). A project can end in any facility
// (an observatory, a mining base, a greenhouse), so the same question is asked here from a SPEC in the project node, with the same vocabulary:
//
//   building   the structure is not complete (a checkpoint may say it was interrupted): it is not judged on output, and the eligible clock does not run
//   blocked    a precondition is false and no code will fix it (Peaceful, a rule that is off, a gate the spec names): `who` says who can change it
//   broken     the structure is complete but it cannot do its job: a function check fails (no sky above the dome), an inspection fails, or it made nothing / far too little over its eligible time
//   warming    complete, nothing wrong, still inside its grace (eligible hours): too early to say
//   producing  output at a believable rate over the eligible time
//
// "Eligible time" is time the facility COULD have worked: structure complete, gates open, the bot online and in range (accrue() below). Hours the bot was away, asleep far off, or the
// facility unfinished do not count for or against it. Delegating kinds (mobfarm, treefarm, pen) are judged by brain/outcome/expect.js itself, so the two never disagree.
'use strict'
const E = require('../outcome/expect')

const HOUR = 3600000
const MAX_STEP_MS = 10 * 60000              // one accrual step never credits more than this (a long gap is not credited: the bot was not watching)
const isNum = (x) => typeof x === 'number' && Number.isFinite(x)
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x)
const cut = (s, n) => { s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s }

// spec: { label, unit, purpose, graceH, perHour, outcomeKind?: 'mobfarm'|'treefarm'|'pen', outcomeBuild?: the id brain/outcome knows the build by, range?: blocks,
//         gates?: [{ id, key, in: [values], who: 'human'|'code', why }]          blocked while env[key] is one of the values
//         checks?: [{ id, key, gte?: n, is?: v, why }]                          function checks against evidence.facts[key]; a failing check on a complete structure is `broken` at once }
function normSpec(s) {
  if (!isObj(s)) return null
  const outcomeKind = s.outcomeKind && E.SPECS[s.outcomeKind] ? s.outcomeKind : null
  const base = outcomeKind ? E.SPECS[outcomeKind] : null
  const unit = cut(s.unit || (base && base.unit) || '', 30), label = cut(s.label || (base && base.label) || '', 40)
  const graceH = isNum(s.graceH) ? Math.max(0, Math.min(240, s.graceH)) : base ? base.graceH : null
  const perHour = isNum(s.perHour) ? Math.max(0, Math.min(10000, s.perHour)) : base ? base.perHour : null
  if (!unit || !label || graceH == null || perHour == null) return null
  const gates = (Array.isArray(s.gates) ? s.gates : []).slice(0, 4).filter(g => isObj(g) && /^[a-z0-9-]{1,30}$/.test(g.id) && /^[A-Za-z0-9_]{1,30}$/.test(g.key) && Array.isArray(g.in) && g.in.length && g.in.length <= 6).map(g => ({ id: g.id, key: g.key, in: g.in.slice(0, 6), who: g.who === 'code' ? 'code' : 'human', why: cut(g.why || g.id, 160) }))
  const checks = (Array.isArray(s.checks) ? s.checks : []).slice(0, 6).filter(c => isObj(c) && /^[a-z0-9-]{1,30}$/.test(c.id) && /^[A-Za-z0-9_]{1,30}$/.test(c.key) && (isNum(c.gte) || c.is !== undefined)).map(c => ({ id: c.id, key: c.key, ...(isNum(c.gte) ? { gte: c.gte } : { is: c.is }), why: cut(c.why || c.id, 160) }))
  return { label, unit, purpose: cut(s.purpose || (base && base.purpose) || '', 160), graceH, perHour, outcomeKind, outcomeBuild: typeof s.outcomeBuild === 'string' && /^[a-z0-9._-]{1,48}$/i.test(s.outcomeBuild) ? s.outcomeBuild : null, range: isNum(s.range) ? Math.max(8, Math.min(256, s.range)) : 128, gates, checks }
}

// evidence: { structure: { state: 'complete'|'partial'|..., pct?, interrupted?, id? }|null, liveMs, got, facts?: {key: value}, inspection?: { ok, faults? }, seen?, shadedFrac? }
// env: what the bot can legitimately read about the world ({ difficulty, ... }).  -> { state, why: [..], who?, liveH, got, ... }
function verdict(spec, evidence = {}, env = {}) {
  const st = evidence.structure || null
  const liveH = Math.max(0, (evidence.liveMs || 0) / HOUR), got = Math.max(0, evidence.got || 0)    // evidence.got == null means nothing counts it
  const v = { label: spec.label, unit: spec.unit, purpose: spec.purpose, graceH: spec.graceH, expectedPerHour: spec.perHour, liveH: Math.round(liveH * 10) / 10, got, ratePerHour: liveH > 0 ? Math.round((got / liveH) * 100) / 100 : null, state: 'warming', why: [], gates: [] }
  if (!st) { v.state = 'not-built'; v.why = ['nothing of it is built yet']; return v }
  if (st.state !== 'complete') {
    v.state = 'building'; v.interrupted = !!st.interrupted
    v.why = [`${st.pct != null ? st.pct + '% of ' : ''}${spec.label} is built${st.interrupted ? ' (interrupted: resumes from its checkpoint, no cell is placed twice)' : ''}: it is not judged on output until every checked cell matches`]
    return v
  }
  // gates: preconditions nobody in the code can change
  const failed = spec.gates.filter(g => g.in.includes(env[g.key])).map(g => ({ id: g.id, who: g.who, why: g.why }))
  if (failed.length) { v.state = 'blocked'; v.gates = failed; v.who = failed.some(g => g.who === 'human') ? 'human' : 'code'; v.why = failed.map(g => g.why); return v }
  // the structure matches its design, but does it do its function? (a complete observatory with no sky above it, a farm whose inspection failed after it was finished)
  const facts = evidence.facts || {}
  // a check whose fact nobody reported is NOT a failed check (the roadmap's rule: a missing record is neither a success nor a failure): it makes the verdict `unmeasured`, never `broken`
  const bad = [], unread = []
  for (const c of spec.checks) {
    const val = facts[c.key]
    if (val === undefined || val === null) { unread.push(c); continue }
    const ok = c.gte !== undefined ? isNum(val) && val >= c.gte : val === c.is
    if (!ok) bad.push(`${c.why} (${c.key} ${JSON.stringify(val)}, wants ${c.gte !== undefined ? '>= ' + c.gte : JSON.stringify(c.is)})`)
  }
  if (evidence.inspection && evidence.inspection.ok === false) bad.push(`its own inspection found ${(evidence.inspection.faults || []).length || 'some'} fault(s) after it was finished`)
  if (bad.length) { v.state = 'broken'; v.why = bad; v.kind = 'function'; return v }
  if (unread.length) { v.state = 'unmeasured'; v.why = [`nothing reports ${unread.map(c => c.key).join(', ')}, so whether ${spec.label} can do its job cannot be checked`]; return v }
  // a registered build kind: brain/outcome is the judge (same grace, same bar, same wording)
  if (spec.outcomeKind) {
    const o = E.evaluate({ id: 'p', kind: spec.outcomeKind, liveMs: evidence.liveMs || 0, got, shadedFrac: evidence.shadedFrac != null ? evidence.shadedFrac : null, seen: evidence.seen }, env)
    v.state = o.state === 'overdue' ? 'broken' : o.state === 'unknown' ? 'warming' : o.state; v.why = o.why || []; if (o.who) v.who = o.who; if (o.gates) v.gates = o.gates; v.kind = o.state === 'overdue' ? 'output' : undefined
    return v
  }
  if (liveH < spec.graceH) { v.why = [`${v.liveH} of ${spec.graceH} eligible h of grace used`]; return v }
  // nothing counts this facility's output: say so instead of calling it broken (the roadmap's rule: a missing record is not a failure and not a success)
  if (evidence.got == null) { v.state = 'unmeasured'; v.why = [`${spec.label} was eligible for ${v.liveH} h, but no counter measures its ${spec.unit}: it cannot be called working or broken`]; return v }
  const want = spec.perHour * liveH
  if (got <= 0) { v.state = 'broken'; v.kind = 'output'; v.why = [`${spec.label} was eligible for ${v.liveH} h and produced no ${spec.unit} (expected at least ${Math.max(1, Math.round(want))})`] }
  else if (got < want * 0.25) { v.state = 'broken'; v.kind = 'output'; v.why = [`${spec.label} produced ${got} ${spec.unit} in ${v.liveH} eligible h, a quarter of the ${Math.round(want)} the bar asks for`] }
  else { v.state = 'producing'; v.why = [`${got} ${spec.unit} in ${v.liveH} eligible h`] }
  return v
}

// One accrual step. entry: { liveMs, lastAt, base, got0 }. ctx: { now, online, near, complete, open } (all booleans except now). The step is the time since the last call, capped, and only
// credited when everything that makes the facility ABLE to work holds at both ends of it (the last call and this one): a gap while the bot was elsewhere earns nothing.
function accrue(entry, ctx) {
  const dt = entry.lastAt == null ? 0 : Math.max(0, Math.min(ctx.now - entry.lastAt, MAX_STEP_MS))
  const was = !!entry.eligible, is = !!(ctx.online && ctx.near && ctx.complete && ctx.open)
  if (dt > 0 && was && is) entry.liveMs = (entry.liveMs || 0) + dt
  entry.lastAt = ctx.now; entry.eligible = is
  return entry
}

module.exports = { HOUR, MAX_STEP_MS, normSpec, verdict, accrue }
