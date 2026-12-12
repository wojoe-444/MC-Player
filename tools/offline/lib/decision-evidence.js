'use strict'
// Keep structured, per-segment evidence only. Never copy the raw trace, reasons,
// chat, positions, inventory, private state or arbitrary observation payloads.
const fs = require('fs')
const path = require('path')
const MAX_EVENTS = 2000
function decisionEvidence(dir, since, until) {
  const events = []
  const out = { files: 0, skipped: 0, malformed: 0, truncated: false, events }
  const steps = new Map()
  for (const suffix of ['.3', '.2', '.1', '']) {
    const file = path.join(dir, 'trace.jsonl' + suffix)
    let text
    try {
      const stat = fs.lstatSync(file)
      if (!stat.isFile() || stat.size > 3 * 1024 * 1024) { out.skipped++; continue }
      text = fs.readFileSync(file, 'utf8')
      out.files++
    } catch (e) { if (e.code !== 'ENOENT') out.skipped++; continue }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let r
      try { r = JSON.parse(line) } catch { out.malformed++; continue }
      const at = typeof r?.at === 'string' ? Date.parse(r.at) : NaN
      if (r?.v !== 1 || !Number.isFinite(at) || typeof r.cid !== 'string') { out.malformed++; continue }
      if (at < since || at > until) continue
      const ms = at - since
      if (r.ev === 'observation' && r.source === 'retry' && typeof r.facts?.step === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(r.facts.step)) {
        steps.set(r.cid, r.facts.step)
      } else if (r.ev === 'selection' && steps.has(r.cid) && ['retry-shadow', 'retry-cycle', 'retry-unavailable', 'retry-unchanged-retry'].includes(r.basis)) {
        events.push({ ms, event: 'retry', step: steps.get(r.cid), basis: r.basis })
        steps.delete(r.cid)
      } else if (r.ev === 'episode' && ['start', 'end'].includes(r.phase)) {
        const status = ['success', 'failure', 'aborted', 'cancelled'].includes(r.status) ? r.status : undefined
        events.push({ ms, event: 'episode', phase: r.phase, iron: r.name === 'iron-expedition' || undefined, status })
      } else if (r.ev === 'interruption' && r.ep) {
        events.push({ ms, event: 'interruption', resumable: r.resumable === true })
      }
      if (events.length >= MAX_EVENTS) { out.truncated = true; return out }
    }
  }
  return out
}
module.exports = { decisionEvidence }
