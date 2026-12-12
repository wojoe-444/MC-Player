// brain/runlog/trace: the recorder for contract records (brain/contracts, issue #441). It is the one writer of brain/state/runlog/trace.jsonl, so every module that wants a decision
// on the record goes through bot._runInfo.trace instead of opening files. It observes: it never moves the bot, never reads the model, and a failed write is only counted.
//
//   trace.jsonl         one contract record per line (rotated at limits.maxBytes, `keep` old files kept)
//   trace-state.json    { v, pid, seq, open: { cid: { action, by, at } } }: the chains that have begun and not ended, so a hot reload of runlog (same process) keeps them
//
// Every call returns null instead of throwing; with the recorder disabled every call is a no-op that returns null, so call sites need no checks.
'use strict'
const fs = require('fs')
const path = require('path')
const C = require('../contracts')

const DEFAULTS = {
  maxBytes: 2 * 1024 * 1024,    // trace.jsonl is rotated past this
  keep: 1,                      // rotated files kept (trace.jsonl.1 ...)
  perMin: 120,                  // records per minute, all chains together (a runaway caller costs this much and no more)
  maxPerCid: 40,                // records per chain (a loop emitting candidates cannot fill the file)
  maxRecBytes: 2048,            // one serialised record; a bigger one loses its free-form fields and is marked trunc
  maxOpen: 32                   // chains begun and not ended; the oldest is dropped past this
}
const BIG_FIELDS = ['facts', 'evidence', 'args', 'expect']

function createTraceRecorder({ dir, now = Date.now, enabled = () => true, limits = {}, botName = null, log = () => {}, pid = process.pid } = {}) {
  const L = { ...DEFAULTS, ...limits }
  const file = path.join(dir, 'trace.jsonl'), stateFile = path.join(dir, 'trace-state.json')
  const counts = { written: 0, disabled: 0, limited: 0, invalid: 0, scrubbed: 0, truncated: 0, failedWrites: 0 }
  const chainN = new Map()
  let tokens = L.perMin, tokenAt = now()

  let st = { v: 1, pid, seq: 0, open: {} }
  try { const s = JSON.parse(fs.readFileSync(stateFile, 'utf8')); if (s && typeof s === 'object') st = { ...st, ...s, open: s.open && typeof s.open === 'object' ? s.open : {}, pid: s.pid } } catch { /* first run */ }
  st.pid = pid

  const on = () => { try { return !!enabled() } catch { return true } }
  function saveState() { try { fs.writeFileSync(stateFile, JSON.stringify(st)) } catch { counts.failedWrites++ } }
  function rotate() {
    try {
      if (fs.statSync(file).size <= L.maxBytes) return
      for (let i = L.keep; i >= 1; i--) { const from = i === 1 ? file : `${file}.${i - 1}`; try { if (i === L.keep) fs.rmSync(`${file}.${i}`, { force: true }); fs.renameSync(from, `${file}.${i}`) } catch { /* that one is not there */ } }
    } catch { /* no file yet */ }
  }
  function newCid() { st.seq++; return C.makeCid(now(), st.seq) }

  // the one place a record is built, cleaned, checked and written
  function emit(ev, cid, fields = {}) {
    if (!on()) { counts.disabled++; return null }
    const t = now()
    tokens = Math.min(L.perMin, tokens + ((t - tokenAt) / 60000) * L.perMin); tokenAt = t
    const n = chainN.get(cid) || 0
    if (tokens < 1 || (n >= L.maxPerCid && ev !== 'outcome')) { counts.limited++; return null }
    const raw = { ...fields, v: C.VERSION, ev, cid, at: C.iso(t), n: st.seq }
    if (botName) raw.bot = botName
    if (st.ep && !('ep' in fields)) raw.ep = st.ep
    const { rec, dropped } = C.scrub(raw)
    counts.scrubbed += dropped
    let line = JSON.stringify(rec)
    if (line.length > L.maxRecBytes) { for (const f of BIG_FIELDS) delete rec[f]; rec.trunc = 1; line = JSON.stringify(rec); counts.truncated++ }
    const v = C.validate(rec)
    if (!v.ok || line.length > L.maxRecBytes) { counts.invalid++; log('trace', `dropped ${ev} ${cid}: ${v.errors.join('; ') || 'too big'}`); return null }
    try { rotate(); fs.appendFileSync(file, line + '\n') } catch { counts.failedWrites++; return null }
    tokens -= 1; counts.written++
    chainN.set(cid, n + 1); if (chainN.size > 200) chainN.delete(chainN.keys().next().value)
    return rec
  }

  const api = {
    v: 1,
    enabled: on,
    // a chain begins with what was seen: -> cid
    observe({ source, facts } = {}, cid = null) { try { cid = cid || newCid(); return emit('observation', cid, { source, facts }) ? cid : null } catch { return null } },
    // what was chosen. cid null = a chain with no observation (readers report the gap). -> cid
    decide(cid, { by, action, goal, args, why, planner = 'unknown', resumes } = {}) {
      try {
        cid = cid || newCid()
        const rec = emit('decision', cid, { by, action, goal, args, why, planner, resumes })
        if (!rec) return null
        st.open[cid] = { action: rec.action, by: rec.by, at: rec.at }
        const keys = Object.keys(st.open); if (keys.length > L.maxOpen) for (const k of keys.slice(0, keys.length - L.maxOpen)) delete st.open[k]
        saveState()
        return cid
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
    // the most recent open chain that matches { action, by }
    findOpen({ action, by } = {}) {
      let best = null
      for (const [cid, o] of Object.entries(st.open)) if ((!action || o.action === action) && (!by || o.by === by) && (!best || o.at >= best.at)) best = { cid, ...o }
      return best ? best.cid : null
    },
    open() { return Object.entries(st.open).map(([cid, o]) => ({ cid, ...o })) },
    status() { return { enabled: on(), ...counts, open: Object.keys(st.open).length, file } },
    flush() { saveState() },
    _state: st
  }
  return api
}

// a recorder that does nothing, for code that runs where no runlog module is loaded
const noop = Object.freeze({ v: 1, enabled: () => false, observe: () => null, decide: () => null, start: () => null, outcome: () => null, findOpen: () => null, open: () => [], status: () => ({ enabled: false }), flush() {} })

module.exports = { createTraceRecorder, DEFAULTS, noop }
