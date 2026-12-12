// brain/skillcontract/run: the one function that runs a skill under its contract (issue #443):
//
//   preflight (spec.check)  ->  predict  ->  snapshot  ->  EXECUTE (the existing skill, untouched)  ->  snapshot  ->  verify  ->  diagnose  ->  recover option
//
// What it guarantees, and what it does not:
//   * A skill whose precondition fails is NOT executed: it gets a structured rejection (code, need, have, recover) and the legacy-shaped value of "no" (0 / false / { ok: false }).
//   * The executor's return value is passed through unchanged, except where a spec's `reconcile` says the world disagrees (smelt). The verdict is data beside it, never a throw.
//   * A cancellation (AbortError, StepTimeout, anything the host's `isCancel` names) is recorded as `aborted` with whatever was measured, then RETHROWN: the scheduler's abort path is not touched.
//   * It FAILS OPEN: a spec or reader that throws means the skill runs as it did before the contract existed.
//   * Trace records (brain/runlog, bot._runInfo.trace) say `verified: 'checked'` only for outcomes a read of the world supports; see delta.judge. A rejection that never ran says `none`.
//   * It never moves the bot, never gives or takes a lease, and does not decide anything: it reads, runs the skill it was handed and reports.
'use strict'
const D = require('./delta')

const HISTORY = 40

/**
 * @param {Object} o
 * @param {Object} o.specs                         id -> spec (specs.makeSpecs)
 * @param {{inv?:Function,pos?:Function}} o.view   readers for the snapshot
 * @param {()=>Object|null} [o.trace]              the recorder, looked up per call (bot._runInfo.trace); null = no trace
 * @param {()=>boolean} [o.enabled]                the rollback switch; false = every call is just the executor
 * @param {(e:any)=>boolean} [o.isCancel]          true for an abort / time box error
 * @param {()=>Promise<void>} [o.settle]           re-sync the bag with the server (called once before a suspected false success is believed)
 * @param {()=>number} [o.now]
 * @param {(tag:string,msg:string)=>void} [o.log]
 * @param {()=>string|null} [o.parent]             the correlation id of the step this run belongs to (recorded as args.step)
 * @param {number} [o.maxTracedPerMin]             a cap so skills cannot starve the shared trace budget
 * @param {{start?:Function,end?:Function}|null} [o.observe]  a read-only observer (brain/skilllearn, #451): start(info) -> token before the skill runs, end(token, info) after the result is remembered
 *                                                 (also for a cancelled run, before it is rethrown, and for a rejection, with token null). Never awaited and never able to change the call: a throw is swallowed.
 */
function createContract({ specs, view, trace = () => null, enabled = () => true, isCancel = () => false, settle = null, now = Date.now, log = () => {}, parent = () => null, maxTracedPerMin = 12, scope = () => null, observe = null } = {}) {
  const counts = { runs: 0, rejected: 0, success: 0, failure: 0, partial: 0, aborted: 0, unknown: 0, falseSuccess: 0, traced: 0, traceSkipped: 0, failOpen: 0 }
  const history = [], lastBy = {}
  // nesting is counted per scope (the scheduler task that is running the skill: the autopilot's gather and the husbandry task's craft interleave at every await, and neither is inside the other)
  const depths = new Map(); let tracedAt = []
  const scopeNow = () => { try { return scope() } catch { return null } }
  // the key is taken once at the start of a run and used for its whole life: the scope can change under a running skill (S.withCtx swaps it), and a +1 must be undone on the same key
  const getDepth = (k) => depths.get(k) || 0
  const bump = (k, d) => { const n = (depths.get(k) || 0) + d; if (n > 0) depths.set(k, n); else depths.delete(k) }

  const watch = (fn, ...a) => { try { return observe && typeof observe[fn] === 'function' ? observe[fn](...a) : undefined } catch { return undefined } }
  const remember = (res) => { history.push(res); if (history.length > HISTORY) history.shift(); lastBy[res.skill] = res }
  const okToTrace = () => { const t = now(); tracedAt = tracedAt.filter(x => t - x < 60000); if (tracedAt.length >= maxTracedPerMin) { counts.traceSkipped++; return false } tracedAt.push(t); return true }

  // ---- trace: every call is guarded; the contract never depends on it ----
  function traceBegin(key, spec, args, before, expect) {
    try {
      const tr = trace(); if (!tr || !(tr.enabled ? tr.enabled() : true) || getDepth(key) > 1 || !okToTrace()) return null
      const cid = tr.observe({ source: 'skills', facts: { pos: before.pos ? before.pos.map(Math.round) : undefined, free: before.free } })
      if (!cid) return null
      const step = (() => { try { return parent() } catch { return null } })()
      tr.decide(cid, { by: 'skills', action: spec.id, planner: 'deterministic', why: `${spec.id} called by the autopilot`, args: { ...(spec.traceArgs ? spec.traceArgs(args) : {}), step: step || undefined } })
      tr.start(cid, { skill: spec.id, skillV: spec.version, args: spec.traceArgs ? spec.traceArgs(args) : undefined, expect })
      counts.traced++
      return cid
    } catch { return null }
  }
  function traceEnd(cid, spec, res) {
    try {
      const tr = trace(); if (!tr || !cid) return
      tr.outcome(cid, { status: res.status, verified: res.verified, ms: res.ms, action: spec.id, evidence: res.evidence, why: res.why })
    } catch { /* observer */ }
  }
  // goto is traced after the fact and only when it mattered (it is called hundreds of times a night)
  function traceNotable(key, spec, args, before, res) {
    try {
      const tr = trace(); if (!tr || !(tr.enabled ? tr.enabled() : true) || getDepth(key) > 0) return
      const far = (res.evidence && res.evidence.walked || 0) >= 16
      if (res.status === 'success' && !far && !res.falseSuccess && res.ms < 8000) return
      const cid = traceBegin(key, spec, args, before, res.expect); if (cid) traceEnd(cid, spec, res)
    } catch { /* observer */ }
  }

  function diagnose(spec, args, res, pre2, err) {
    const out = { cause: null, recover: null }
    if (err && res.status === 'aborted') { out.cause = err.name === 'StepTimeout' ? 'timeout' : 'cancelled'; out.recover = { kind: 'wait', note: out.cause === 'timeout' ? 'the step time box ran out; resume later' : 'cancelled by the scheduler; resume when it hands the body back', then: 'retry' }; return out }
    if (res.status === 'success') return out
    if (res.falseSuccess) { out.cause = 'false-success'; out.recover = { kind: 'retry', note: 'the skill reported success but the world shows less; check the bag before relying on it', then: 'verify' }; return out }
    if (pre2 && pre2.ok === false) { out.cause = pre2.code; out.recover = pre2.recover; out.need = pre2.need; return out }     // the precondition no longer holds: that is why it stopped
    if (err) { out.cause = 'error'; out.recover = { kind: 'retry', note: String(err && err.message || err).slice(0, 100), then: 'abandon', cooldownMs: 60000 }; return out }
    out.cause = res.status === 'partial' ? 'partial' : 'no-effect'
    out.recover = { kind: 'retry', note: res.status === 'partial' ? 'it made progress and stopped; the remainder needs another try or another place' : 'it changed nothing; do not repeat it unchanged', cooldownMs: res.status === 'partial' ? 15000 : 60000, then: 'abandon' }
    return out
  }

  /**
   * Run one skill under its contract.
   * @returns {Promise<{ value: any, result: Object }>}  value = what the caller of the legacy function gets; result = the structured SkillResult
   */
  async function run(id, args, exec, { caller } = {}) {
    const spec = specs[id]
    const storage = id === 'fetch' || id === 'store'
    if (!spec || !enabled()) return { value: storage ? 0 : await exec({ note() {} }), result: null }
    counts.runs++
    const key = scopeNow()
    // ---- preflight ----
    let pre
    try { pre = spec.check(args) } catch (e) {
      if (storage) pre = { ok: false, code: 'forbidden', why: 'storage checks unavailable', recover: { kind: 'ask' } }
      else { counts.failOpen++; log('SKILLCONTRACT', id + '.check failed open: ' + e.message); pre = { ok: true } }
    }
    if (pre && pre.skip) return { value: storage ? 0 : await exec({ note() {} }), result: null }
    if (pre && pre.ok === false) {
      counts.rejected++
      const res = { v: 1, skill: id, skillV: spec.version, stage: 'preflight', ok: false, ran: false, status: 'failure', verified: 'none', code: pre.code, why: pre.why, need: pre.need, have: pre.have, missing: pre.missing, recover: pre.recover, ms: 0, at: now(), caller }
      remember(res)
      watch('end', null, { result: res, args, spec, rejected: true })
      {
        try { const tr = trace(); if (tr && (tr.enabled ? tr.enabled() : true) && getDepth(key) === 0 && okToTrace()) {
          const before = D.snapshot(view, now())
          const cid = tr.observe({ source: 'skills', facts: { pos: before.pos ? before.pos.map(Math.round) : undefined } })
          if (cid) { tr.decide(cid, { by: 'skills', action: id, planner: 'deterministic', why: `rejected before work: ${pre.code}`, args: { ...(spec.traceArgs ? spec.traceArgs(args) : {}), step: (() => { try { return parent() } catch { return undefined } })() || undefined } })
            tr.outcome(cid, { status: 'failure', verified: 'none', action: id, why: `precondition ${pre.code}: ${String(pre.why || '').slice(0, 100)}`, evidence: { stage: 'preflight', ran: false, code: pre.code, need: pre.need, have: pre.have } }); counts.traced++ } } } catch { /* observer */ }
      }
      let value; try { value = spec.reject(pre, args) } catch { value = undefined }
      if (value && typeof value === 'object') { try { Object.defineProperty(value, 'contract', { value: res, enumerable: false, configurable: true }) } catch { /* frozen */ } }       // not enumerable: it must not leak into a caller's JSON or log line
      return { value, result: res }
    }
    // ---- predict, run, verify ----
    const ctx = pre && pre.ctx
    const t0 = now()
    const before = D.snapshot(view, t0)
    try { before.free = view.free ? view.free() : undefined } catch { /* optional */ }
    let expect; try { expect = spec.predict(args, before, ctx) } catch { expect = undefined }
    const token = watch('start', { skill: id, args, before, ctx, spec })
    bump(key, 1)
    const cid = spec.trace === 'live' ? traceBegin(key, spec, args, before, expect) : null
    const notes = { box: null }
    const ctl = { note(k, v) { if (k === 'box') notes.box = v; else notes[k] = v } }
    let value, err = null
    try { value = await exec(ctl) } catch (e) { err = e }
    bump(key, -1)
    const cancelled = !!err && !!isCancel(err)
    let after = D.snapshot(view, now())
    let delta = D.diff(before, after, notes)
    const claim = err ? null : safe(() => spec.claim(value, args), null)
    let v = safe(() => spec.verify({ args, before, after, delta, notes, ctx, claim }), { fraction: null, channels: [], evidence: {} })
    let verdict = D.judge({ fraction: v.fraction, claim, measuredAmount: v.measuredAmount, cancelled, threw: !!err && !cancelled, channels: usable(spec, v.channels, delta) })
    // the bag can lag the server: before believing "reported success, world shows less", sync once and read again
    if (verdict.falseSuccess && settle && !cancelled) {
      try { await settle() } catch { /* a failed sync leaves the first reading */ }
      after = D.snapshot(view, now()); delta = D.diff(before, after, notes)
      v = safe(() => spec.verify({ args, before, after, delta, notes, ctx, claim }), v)
      verdict = D.judge({ fraction: v.fraction, claim, measuredAmount: v.measuredAmount, cancelled, threw: false, channels: usable(spec, v.channels, delta) })
    }
    // ---- diagnose, recover ----
    let pre2 = null
    if (verdict.status !== 'success') pre2 = safe(() => spec.check(args), null)
    const res = {
      v: 1, skill: id, skillV: spec.version, stage: err ? 'error' : 'done', ran: true, ok: verdict.status === 'success', status: verdict.status, verified: verdict.verified,
      falseSuccess: verdict.falseSuccess || undefined, claim: claim || undefined, expect,
      evidence: { ...(v.evidence || {}), walked: delta.moved != null ? delta.moved : undefined, dy: delta.dy != null && delta.dy ? delta.dy : undefined, inv: delta.inv && Object.keys(delta.inv).length <= 8 ? delta.inv : undefined, box: delta.box && Object.keys(delta.box).length <= 8 ? delta.box : undefined, channels: usable(spec, v.channels, delta), measuredAmount: v.measuredAmount },
      ms: now() - t0, at: now(), caller, cid: cid || undefined
    }
    const dg = diagnose(spec, args, { ...res, status: verdict.status }, pre2, err)
    res.cause = dg.cause || undefined; res.recover = dg.recover || undefined; if (dg.need) res.need = dg.need
    if (err) res.why = String(err && err.message || err).slice(0, 120)
    else if (res.falseSuccess) res.why = `reported ${claim && claim.amount != null ? claim.amount : 'success'}, the world shows ${v.measuredAmount != null ? v.measuredAmount : 'less'}`
    else if (res.cause) res.why = String(dg.recover && dg.recover.note || res.cause).slice(0, 120)
    counts[verdict.status] = (counts[verdict.status] || 0) + 1; if (res.falseSuccess) counts.falseSuccess++
    remember(res)
    watch('end', token, { result: res, args, ctx, before, after, delta, spec, error: err || undefined })
    if (spec.trace === 'live') traceEnd(cid, spec, res); else traceNotable(key, spec, args, before, res)
    if (err) {
      // the legacy function threw: so does the caller (an abort must reach the scheduler). The record has already been written.
      throw err
    }
    let out = value
    if (spec.reconcile) { try { out = spec.reconcile(value, { ...verdict, measuredAmount: v.measuredAmount }, args, ctx, spec.fuelNames && spec.fuelNames()) } catch { out = value } }
    if (out && typeof out === 'object' && !Array.isArray(out) && Object.isExtensible(out)) { try { Object.defineProperty(out, 'contract', { value: res, enumerable: false, configurable: true }) } catch { /* frozen */ } }
    return { value: out, result: res }
  }

  const usable = (spec, channels, delta) => (channels || []).filter(c => c === 'position' ? delta.readable.position : c === 'inventory' ? delta.readable.inventory : c === 'world' ? delta.readable.world : false)
  function safe(f, dflt) { try { return f() } catch (e) { counts.failOpen++; return dflt } }

  return {
    run, specs,
    last: (id) => id ? lastBy[id] || null : history[history.length - 1] || null,
    history: () => history.slice(),
    status: () => ({ ...counts, depth: getDepth(scopeNow()), recent: history.slice(-5).map(r => ({ skill: r.skill, status: r.status, code: r.code || r.cause, verified: r.verified })) })
  }
}

module.exports = { createContract }
