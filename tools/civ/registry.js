// CIV-01 (issue #728, roadmap #725): the capability registry. One small JSON file (docs/civ/capabilities.json) says, per capability, how far it has been PROVEN,
// with the evidence, the assumptions it rests on, what certification still needs and what it unlocks downstream. This module validates it and prints the handoff.
//
//   statuses     planned       nothing yet
//                provisional   built and checked offline at most (unit tests, the stage simulator, a stocked fixture). Allowed with assumptions only.
//                demonstrated  a passing PLAYED run (offline bed or live) is on record
//                regressed     a played run failed after a demonstration, or a known break is open
//                certified     a bounded played demonstration (runs and minutes stated) on real, OBSERVED stock that was not supplied, and nothing left to certify
//   evidence     { kind: unit|simulation|offline-server|live, ref, at, result: pass|fail, supplied?, observedStock?, bounded?: { runs, minutes }, summary }
//
// The rules a test pins (test/civ.registry.test.js): missing evidence never certifies or demonstrates anything; unit and simulation evidence never lift a capability past
// provisional; supplied inputs (a stocked fixture) never certify; a capability records no inventory or stock of its own (real play observes the chests, never a flag).
'use strict'
const fs = require('fs')
const path = require('path')

const FILE = path.join(__dirname, '..', '..', 'docs', 'civ', 'capabilities.json')
const STATUSES = ['planned', 'provisional', 'demonstrated', 'regressed', 'certified']
const KINDS = ['unit', 'simulation', 'offline-server', 'live']
const PLAYED = new Set(['offline-server', 'live'])
// a capability is a claim about ability, not a ledger: stock and inventory are read from the world when they are needed
const FORBIDDEN = ['inventory', 'stock', 'items', 'have', 'count', 'available']

const load = (file = FILE) => JSON.parse(fs.readFileSync(file, 'utf8'))

function validate(reg) {
  const problems = [], caps = reg.capabilities || [], ids = new Set(caps.map(c => c.id))
  const bad = (c, why) => problems.push(`${c.id || '?'}: ${why}`)
  if (!Array.isArray(reg.handoff) || !reg.handoff.length) problems.push('registry: no handoff')
  if (!Array.isArray(reg.nonGoals) || !reg.nonGoals.length) problems.push('registry: no non-goals')
  if (ids.size !== caps.length) problems.push('registry: duplicate capability ids')
  for (const c of caps) {
    if (!c.id || !c.title) bad(c, 'needs an id and a title')
    if (!STATUSES.includes(c.status)) { bad(c, `unknown status "${c.status}"`); continue }
    for (const k of FORBIDDEN) if (k in c) bad(c, `records "${k}": a capability never holds stock or inventory (read the world instead)`)
    for (const u of [...(c.unlocks || []), ...(c.requires || [])]) if (!ids.has(u)) bad(c, `refers to unknown capability "${u}"`)
    const ev = c.evidence || []
    for (const e of ev) {
      if (!KINDS.includes(e.kind)) bad(c, `evidence of unknown kind "${e.kind}"`)
      if (!e.ref || !e.at) bad(c, 'evidence needs a ref and a date')
      if (!['pass', 'fail'].includes(e.result)) bad(c, 'evidence needs a result (pass or fail)')
    }
    const played = ev.filter(e => PLAYED.has(e.kind) && e.result === 'pass')
    if (c.status === 'demonstrated' && !played.length) bad(c, 'demonstrated without a passing played run (unit and simulation evidence stop at provisional)')
    if (c.status === 'regressed' && !ev.some(e => e.result === 'fail')) bad(c, 'regressed without a failing run on record')
    if (c.status === 'certified') {
      const ok = played.filter(e => e.supplied === false && e.observedStock === true && e.bounded && e.bounded.runs >= 1 && e.bounded.minutes > 0)
      if (!ok.length) bad(c, 'certified without a bounded played run on observed, unsupplied stock')
      if ((c.remaining || []).length) bad(c, 'certified with certification work still listed')
    }
    if (c.status !== 'planned' && !(c.remaining || []).length && c.status !== 'certified') bad(c, 'lists nothing remaining to certify (say what is left, or certify it)')
  }
  return { ok: !problems.length, problems }
}

// the highest status the evidence alone supports: what a reviewer compares the recorded status with
function supported(c) {
  const ev = c.evidence || [], played = ev.filter(e => PLAYED.has(e.kind))
  const lastPlayed = played[played.length - 1]
  if (lastPlayed && lastPlayed.result === 'fail' && played.some(e => e.result === 'pass')) return 'regressed'
  if (played.some(e => e.result === 'pass' && e.supplied === false && e.observedStock === true && e.bounded && e.bounded.runs >= 1 && e.bounded.minutes > 0) && !(c.remaining || []).length) return 'certified'
  if (played.some(e => e.result === 'pass')) return 'demonstrated'
  return ev.length || (c.assumptions || []).length ? 'provisional' : 'planned'
}

// three separate lists, never merged: what is assumed, what has run, what certification still needs
function report(reg) {
  const caps = reg.capabilities || []
  const unlockedBy = (id) => caps.filter(c => (c.unlocks || []).includes(id)).map(c => c.id)
  return {
    assumptions: caps.flatMap(c => (c.assumptions || []).map(text => ({ id: c.id, text }))),
    evidence: caps.flatMap(c => (c.evidence || []).map(e => ({ id: c.id, ...e }))),
    remaining: caps.flatMap(c => (c.remaining || []).map(text => ({ id: c.id, text }))),
    statuses: caps.map(c => ({ id: c.id, status: c.status, supported: supported(c), unlocks: c.unlocks || [], unlockedBy: unlockedBy(c.id) }))
  }
}

function markdown(reg) {
  const r = report(reg), out = ['# CIV capability handoff', '', ...reg.handoff.map(h => `- ${h}`), '', '## Status', '', '| capability | recorded | evidence supports | unlocks |', '| --- | --- | --- | --- |']
  for (const s of r.statuses) out.push(`| ${s.id} | ${s.status} | ${s.supported} | ${s.unlocks.join(', ') || '-'} |`)
  out.push('', '## Fixture assumptions (not evidence)', '', ...(r.assumptions.length ? r.assumptions.map(a => `- ${a.id}: ${a.text}`) : ['- none']))
  out.push('', '## Executable evidence', '', ...(r.evidence.length ? r.evidence.map(e => `- ${e.id}: ${e.kind} ${e.result} (${e.ref}, ${e.at})${e.summary ? ': ' + e.summary : ''}`) : ['- none']))
  out.push('', '## Remaining before certification', '', ...(r.remaining.length ? r.remaining.map(a => `- ${a.id}: ${a.text}`) : ['- none']))
  out.push('', '## Non-goals', '', ...reg.nonGoals.map(n => `- ${n}`))
  return out.join('\n')
}

module.exports = { FILE, STATUSES, KINDS, FORBIDDEN, load, validate, supported, report, markdown }

if (require.main === module) {
  // node tools/civ/registry.js   validates the registry and prints the handoff (exit 1 when it does not validate)
  const reg = load(), v = validate(reg)
  console.log(markdown(reg))
  if (!v.ok) { console.error('\nINVALID:\n' + v.problems.join('\n')); process.exit(1) }
}
