// brain/contracts/validate: readers are tolerant, writers are strict. validate() says what is wrong with one record; read() turns any line or object into a record or a reason,
// and never throws. Records of a newer version or of a kind this code does not know are SKIPPED and counted, never guessed at or crashed on.
'use strict'
const S = require('./schema')
const { CID_RE } = require('./ids')

function typeError(name, type, v) {
  const [base, arg] = type.split(':')
  switch (base) {
    case 'str': return typeof v !== 'string' || !v ? `${name}: want a non-empty string` : (v.length > (Number(arg) || 80) + 1 ? `${name}: longer than ${arg}` : null)
    case 'cid': return typeof v === 'string' && CID_RE.test(v) ? null : `${name}: not a correlation id`
    case 'int': return Number.isInteger(v) ? null : `${name}: want an integer`
    case 'num': return typeof v === 'number' && Number.isFinite(v) ? null : `${name}: want a number`
    case 'prob': return typeof v === 'number' && v >= 0 && v <= 1 ? null : `${name}: want a number from 0 to 1`
    case 'bool': return typeof v === 'boolean' ? null : `${name}: want true or false`
    case 'obj': return v && typeof v === 'object' && !Array.isArray(v) ? null : `${name}: want an object`
    case 'enum': return (S.ENUMS[arg] || []).includes(v) ? null : `${name}: "${v}" is not one of ${(S.ENUMS[arg] || []).join('|')}`
    default: return `${name}: unknown field type ${type}`
  }
}

// -> { ok, status, v, ev, errors, extra }
//   status: 'ok' | 'invalid' (malformed) | 'unknown-version' (v is newer than this code) | 'unknown-ev' (a kind added after this code)
function validate(rec) {
  const out = { ok: false, status: 'invalid', v: null, ev: null, errors: [], extra: [] }
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) { out.errors.push('not an object'); return out }
  out.v = rec.v; out.ev = rec.ev
  if (!Number.isInteger(rec.v) || rec.v < 1) { out.errors.push('v: want an integer from 1'); return out }
  if (rec.v > S.VERSION) { out.status = 'unknown-version'; out.errors.push(`v ${rec.v} is newer than ${S.VERSION}`); return out }
  if (typeof rec.ev !== 'string' || !rec.ev) { out.errors.push('ev: missing'); return out }
  const kind = S.KINDS[rec.ev]
  if (!kind) { out.status = 'unknown-ev'; out.errors.push(`ev "${rec.ev}" is not a kind of version ${rec.v}`); return out }
  for (const [name, type] of Object.entries(S.ENVELOPE)) {
    if (rec[name] === undefined) { if (['v', 'ev', 'cid', 'at'].includes(name)) out.errors.push(`${name}: missing`); continue }
    const e = typeError(name, type, rec[name]); if (e) out.errors.push(e)
  }
  if (typeof rec.at === 'string' && !Number.isFinite(Date.parse(rec.at))) out.errors.push('at: not a time')
  for (const [name, type] of Object.entries(kind.req)) { if (rec[name] === undefined) out.errors.push(`${name}: missing`); else { const e = typeError(name, type, rec[name]); if (e) out.errors.push(e) } }
  for (const [name, type] of Object.entries(kind.opt)) if (rec[name] !== undefined) { const e = typeError(name, type, rec[name]); if (e) out.errors.push(e) }
  for (const k of Object.keys(rec)) if (!(k in S.ENVELOPE) && !(k in kind.req) && !(k in kind.opt)) out.extra.push(k)
  if (!out.errors.length) { out.ok = true; out.status = 'ok' }
  return out
}

// Bring a record of an older version up to S.VERSION through MIGRATIONS (version -> fn). Returns the record, or null when a step is missing or throws.
function upgrade(rec, migrations = S.MIGRATIONS, target = S.VERSION) {
  let r = rec
  try {
    while (r && r.v < target) { const m = migrations[r.v]; if (typeof m !== 'function') return null; r = m({ ...r }); if (!r || !(r.v > rec.v)) return null }
  } catch { return null }
  return r
}

// A line of text or an object -> { rec, status, errors }. rec is null unless the record is usable. status adds 'malformed' (not JSON) and 'upgraded' to validate()'s.
function read(input, migrations = S.MIGRATIONS) {
  let rec = input
  if (typeof input === 'string') { try { rec = JSON.parse(input) } catch { return { rec: null, status: 'malformed', errors: ['not JSON'] } } }
  if (rec && typeof rec === 'object' && Number.isInteger(rec.v) && rec.v >= 1 && rec.v < S.VERSION) {
    const up = upgrade(rec, migrations)
    if (!up) return { rec: null, status: 'invalid', errors: [`no migration from v${rec.v}`] }
    const v = validate(up)
    return v.ok ? { rec: up, status: 'upgraded', errors: [] } : { rec: null, status: v.status, errors: v.errors }
  }
  const v = validate(rec)
  return { rec: v.ok ? rec : null, status: v.status, errors: v.errors }
}

module.exports = { validate, upgrade, read }
