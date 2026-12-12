// brain/contracts/adapters: the pure mapping from what the existing logs and hooks already say to contract records. No clock, no files, no bot.
// The existing hooks only ever SELF-report (G.onStepEnd says "ok" because the step thinks it worked), so those outcomes are `verified: 'self'`; only a check that reads the world
// afterwards (skills with `verifies`, #443) may say `checked`.
'use strict'

const OUT = { ok: 'success', explore: 'partial', fail: 'failure', error: 'failure', timeout: 'failure', aborted: 'aborted', parked: 'aborted' }

// G.onStepEnd({ step, out, ms, why }) -> the outcome fields
function fromStepEnd(r) {
  if (!r || !r.step) return null
  const out = String(r.out || 'ok'), status = OUT[out] || 'unknown'
  const o = { status, verified: status === 'aborted' || status === 'unknown' ? 'none' : 'self', action: String(r.step), evidence: { out } }
  if (Number.isFinite(r.ms)) o.ms = Math.round(r.ms)
  if (r.why) o.why = String(r.why)
  return o
}
// a runlog/steps.jsonl-shaped row { day, x, y, z, hp, held } -> observation facts
function factsFromStepRow(row) {
  const f = {}
  if (!row) return f
  if (Number.isFinite(row.x) && Number.isFinite(row.z)) f.pos = [row.x, Math.round(row.y), row.z]
  if (Number.isFinite(row.hp)) f.hp = Math.round(row.hp)
  if (row.held) f.held = row.held
  if (Number.isFinite(row.day)) f.day = row.day
  if (row.prev) f.prev = row.prev
  return f
}
module.exports = { fromStepEnd, factsFromStepRow, OUT }
