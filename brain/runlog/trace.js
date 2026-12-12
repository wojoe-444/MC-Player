// brain/runlog/trace: the recorder for contract records (brain/contracts, issues #441 and #458). It is the one writer of brain/state/runlog/trace.jsonl, so every module that wants a
// decision on the record goes through bot._runInfo.trace instead of opening files. It observes: it never moves the bot, never reads the model, and a failed write is only counted.
//
//   trace.jsonl         one contract record per line (rotated at limits.maxBytes, `keep` old files kept, files older than `maxDays` deleted)
//   trace-state.json    { v, pid, seq, ep, open, interrupted }: chains begun and not ended, chains stopped but resumable, the current episode.
//                       Same pid at load = a hot reload (open chains stay open); another pid = a restart (open chains are written as interrupted, reason 'restart')
//
// Every call returns null instead of throwing; with the recorder disabled every call is a no-op that returns null and nothing is written, so call sites need no checks.
'use strict'
const fs = require('fs')
const path = require('path')
const C = require('../contracts')

const DAY_MS = 86400000
const DEFAULTS = {
  maxBytes: 2 * 1024 * 1024,    // trace.jsonl is rotated past this
  keep: 3,                      // rotated files kept (trace.jsonl.1 ...): at most (keep + 1) * maxBytes on disk
  maxDays: 14,                  // a rotated file not written for this long is deleted
  perMin: 120,                  // records per minute, all chains together (a runaway caller costs this much and no more)
  maxPerCid: 60,                // records per chain (outcomes always get through)
  maxRecBytes: 2048,            // one serialised record; a bigger one loses its free-form fields and is marked trunc
  maxOpen: 32,                  // chains begun and not ended; the oldest is dropped past this
  maxInterrupted: 8,            // resumable chains remembered
  resumeWithinMs: 6 * 3600000,  // a decision for the same action this soon after an interruption is a resume of it
  maxAlt: 8                     // candidates / exclusions / forecasts recorded per decision
}
const BIG_FIELDS = ['facts', 'evidence', 'args', 'expect', 'budget', 'cost', 'gain']

function createTraceRecorder({ dir, now = Date.now, enabled = () => true, limits = {}, botName = null, log = () => {}, pid = process.pid } = {}) {
  const L = { ...DEFAULTS, ...limits }
  const file = path.join(dir, 'trace.jsonl'), stateFile = path.join(dir, 'trace-state.json')
  const counts = { written: 0, disabled: 0, limited: 0, invalid: 0, scrubbed: 0, truncated: 0, failedWrites: 0, pruned: 0, interrupted: 0, resumed: 0 }
  const chainN = new Map()
  let tokens = L.perMin, tokenAt = now()

  let st = { v: 1, pid, seq: 0, ep: null, open: {}, interrupted: [] }
  let prevPid
  try {
    const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    if (s && typeof s === 'object') st = { ...st, ...s, open: s.open && typeof s.open === 'object' ? s.open : {}, interrupted: Array.isArray(s.interrupted) ? s.interrupted : [] }
    prevPid = s && s.pid
  } catch { /* first run */ }
  st.pid = pid

  const on = () => { try { return !!enabled() } catch { return false } }
  function saveState() { try { fs.writeFileSync(stateFile, JSON.stringify(st)) } catch { counts.failedWrites++ } }
  const rotated = (i) => `${file}.${i}`
  function prune() {                                       // age: a rotated file nobody wrote to for maxDays goes; count: nothing past `keep` exists (rotate() removes it)
    const t = now()
    for (let i = 1; i <= L.keep + 4; i++) {
      try { const s = fs.statSync(rotated(i)); if (i > L.keep || t - s.mtimeMs > L.maxDays * DAY_MS) { fs.rmSync(rotated(i), { force: true }); counts.pruned++ } } catch { /* not there */ }
    }
  }
  function rotate() {
    try {
      if (fs.statSync(file).size <= L.maxBytes) return
      fs.rmSync(rotated(L.keep), { force: true })
      for (let i = L.keep; i >= 1; i--) { try { fs.renameSync(i === 1 ? file : rotated(i - 1), rotated(i)) } catch { /* that one is not there */ } }
      prune()
    } catch { /* no file yet */ }
  }
  function newCid(prefix = 'c') { st.seq++; return C.makeCid(now(), st.seq, prefix) }

  // the one place a record is built, cleaned, checked and written
  function emit(ev, cid, fields = {}) {
    if (!on()) { counts.disabled++; return null }
    const t = now()
    tokens = Math.min(L.perMin, tokens + ((t - tokenAt) / 60000) * L.perMin); tokenAt = t
    const n = chainN.get(cid) || 0
    if (tokens < 1 || (n >= L.maxPerCid && ev !== 'outcome' && ev !== 'interruption')) { counts.limited++; return null }
    const raw = { ...fields, v: C.VERSION, ev, cid, at: C.iso(t), n: st.seq }
    if (botName) raw.bot = botName
    if (st.ep && ev !== 'episode') raw.ep = st.ep
    else if (ev === 'episode') raw.ep = cid
    const { rec, dropped } = C.scrub(raw)
    counts.scrubbed += dropped
    let line = JSON.stringify(rec)
    if (Buffer.byteLength(line) > L.maxRecBytes) { for (const f of BIG_FIELDS) delete rec[f]; rec.trunc = 1; line = JSON.stringify(rec); counts.truncated++ }
    const v = C.validate(rec)
    if (!v.ok || Buffer.byteLength(line) > L.maxRecBytes) { counts.invalid++; log('trace', `dropped ${ev} ${cid}: ${v.errors.join('; ') || 'too big'}`); return null }
    try { rotate(); fs.appendFileSync(file, line + '\n') } catch { counts.failedWrites++; return null }
    tokens -= 1; counts.written++
    chainN.set(cid, n + 1); if (chainN.size > 200) chainN.delete(chainN.keys().next().value)
    return rec
  }

  function remember(cid, o) {                              // a resumable chain: remembered so the next decision for the same action says it resumes this one
    st.interrupted.push({ cid, action: o.action, by: o.by, at: o.at, ep: o.ep || null })
    if (st.interrupted.length > L.maxInterrupted) st.interrupted.splice(0, st.interrupted.length - L.maxInterrupted)
  }
  function takeResumable(action) {
    const t = now()
    st.interrupted = st.interrupted.filter(x => t - Date.parse(x.at) <= L.resumeWithinMs)
    const i = st.interrupted.findIndex(x => x.action === action && (x.ep || null) === (st.ep || null))
    return i < 0 ? null : st.interrupted.splice(i, 1)[0]
  }

  // A different pid than the one that wrote the state = the process restarted: every chain it had open ended without an outcome. Record that, once, so the record says why it stops.
  if (on()) {
    prune()
    if (prevPid !== undefined && prevPid !== pid) {
      const lost = Object.entries(st.open)
      st.open = {}
      for (const [cid, o] of lost) {
        const rec = emit('interruption', cid, { reason: 'restart', by: o.by, action: o.action, resumable: true, why: 'the bot restarted before this chain ended' })
        if (rec) { counts.interrupted++; remember(cid, { ...o, ep: st.ep }) }
      }
      saveState()
    }
  } else if (prevPid !== undefined && prevPid !== pid) { st.open = {} }

  const api = {
    v: 1,
    enabled: on,
    // a chain begins with what was seen: -> cid
    observe({ source, facts } = {}, cid = null) { try { cid = cid || newCid(); return emit('observation', cid, { source, facts }) ? cid : null } catch { return null } },
    // what was chosen. cid null = a chain with no observation (readers report the gap). A decision for an action whose chain was interrupted soon before says it resumes that chain. -> cid
    decide(cid, { by, action, goal, args, why, planner = 'unknown', resumes } = {}) {
      try {
        cid = cid || newCid()
        if (!resumes) { const r = on() ? takeResumable(action) : null; if (r) { resumes = r.cid; counts.resumed++ } }
        const rec = emit('decision', cid, { by, action, goal, args, why, planner, resumes })
        if (!rec) return null
        st.open[cid] = { action: rec.action, by: rec.by, at: rec.at }
        const keys = Object.keys(st.open); if (keys.length > L.maxOpen) for (const k of keys.slice(0, keys.length - L.maxOpen)) delete st.open[k]
        saveState()
        return cid
      } catch { return null }
    },
    // what was weighed before the choice, all optional and bounded (maxAlt of each): { goal, candidates: [{ id, action, args, src }], exclusions: [{ cand, rule, why }], forecasts: [{ cand, p, cost, gain, basis }], selection: { chosen, basis, margin } }
    // -> the number of records written
    alternatives(cid, { goal, candidates = [], exclusions = [], forecasts = [], selection } = {}) {
      try {
        if (!cid || !on()) return null
        let n = 0
        const w = (ev, f) => { if (emit(ev, cid, f)) n++ }
        const lim = (a) => (Array.isArray(a) ? a : []).slice(0, L.maxAlt)
        if (goal) w('goal', typeof goal === 'string' ? { goal } : goal)
        lim(candidates).forEach((c, i) => c && w('candidate', { cand: c.id || 'c' + (i + 1), action: c.action, args: c.args, src: c.src }))
        for (const x of lim(exclusions)) if (x) w('exclusion', { cand: x.cand, rule: x.rule, why: x.why })
        for (const f of lim(forecasts)) if (f) w('forecast', f)
        if (selection) w('selection', { ...selection, of: selection.of != null ? selection.of : (Array.isArray(candidates) && candidates.length) || undefined })
        return n
      } catch { return null }
    },
    start(cid, { skill, skillV, args, expect } = {}) { try { return cid ? emit('skill', cid, { skill, skillV, args, expect }) : null } catch { return null } },
    // how it ended; closes the chain. verified: none | self | checked (see contracts/schema.js)
    outcome(cid, { status, verified = 'none', ms, evidence, why, action } = {}) {
      try {
        if (!cid) return null
        const rec = emit('outcome', cid, { status, verified, ms, evidence, why, action })
        if (rec && st.open[cid]) { delete st.open[cid]; saveState() }
        return rec
      } catch { return null }
    },
    // a chain stopped before its outcome. resumable: it will be picked up again (a preempted task, a restart): the next decision for the same action carries resumes
    interrupt(cid, { reason = 'unknown', by, action, resumable = false, why } = {}) {
      try {
        if (!cid) return null
        const o = st.open[cid] || {}
        const rec = emit('interruption', cid, { reason, by: by || o.by, action: action || o.action, resumable, why })
        if (rec) { counts.interrupted++; if (resumable && rec.action) remember(cid, { action: rec.action, by: rec.by, at: rec.at, ep: st.ep }); delete st.open[cid]; saveState() }
        return rec
      } catch { return null }
    },
    // an expedition: a run of chains toward one aim. Records written until endEpisode carry its id (ep); it survives a restart, so the chains on both sides share it. -> ep
    episode({ name, goal } = {}) {
      try {
        if (!on()) return null
        if (st.ep) api.endEpisode({ status: 'aborted', why: 'replaced by another episode' })
        const ep = newCid('ep'); st.ep = ep
        if (!emit('episode', ep, { phase: 'start', name, goal })) { st.ep = null; return null }
        saveState(); return ep
      } catch { return null }
    },
    endEpisode({ status = 'unknown', why } = {}) {
      try {
        if (!st.ep) return null
        const ep = st.ep, rec = emit('episode', ep, { phase: 'end', status, why })
        st.ep = null; saveState(); return rec
      } catch { return null }
    },
    currentEpisode: () => st.ep || null,
    // the most recent open chain that matches { action, by }
    findOpen({ action, by } = {}) {
      let best = null
      for (const [cid, o] of Object.entries(st.open)) if ((!action || o.action === action) && (!by || o.by === by) && (!best || o.at >= best.at)) best = { cid, ...o }
      return best ? best.cid : null
    },
    open() { return Object.entries(st.open).map(([cid, o]) => ({ cid, ...o })) },
    status() { return { enabled: on(), ...counts, open: Object.keys(st.open).length, ep: st.ep || null, file, limits: L } },
    flush() { if (on()) saveState() },
    _state: st
  }
  return api
}

// a recorder that does nothing, for code that runs where no runlog module is loaded
const noop = Object.freeze({ v: 1, enabled: () => false, observe: () => null, decide: () => null, alternatives: () => null, start: () => null, outcome: () => null, interrupt: () => null, episode: () => null, endEpisode: () => null, currentEpisode: () => null, findOpen: () => null, open: () => [], status: () => ({ enabled: false }), flush() {} })

module.exports = { createTraceRecorder, DEFAULTS, noop }
