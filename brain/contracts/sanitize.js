// brain/contracts/sanitize: what a record may carry. Writers call scrub(); a record that went through it holds no credential, no chat or private message text, no raw model reasoning,
// and is bounded in size. Pure. (Issue #458: "exclude credentials, private messages and raw model reasoning".)
//
// Three layers, so one miss is not a leak: (1) only the fields the kind declares survive (unknown ones, e.g. `thinking`, are dropped);
// (2) free-form objects (facts, args, evidence, ...) lose every key that names a secret, a message or a thought; (3) every string is pattern-redacted and cut.
'use strict'
const S = require('./schema')
const { CID_RE } = require('./ids')

const SECRET_KEY = /pass(word|wd|phrase)?|token|secret|credential|api[-_]?key|auth|cookie|session|bearer|private[-_]?key|access[-_]?key|signature/i
const PRIVATE_KEY = /^(chat|message|messages|msg|whisper|whispers|dm|tell|say|text|transcript|conversation|prompt|completion|response|reasoning|thinking|thought|thoughts|cot|chain_?of_?thought|scratchpad|rationale|analysis|reply|email|username|user)$/i
const SECRET_VALUE = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}/g, /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{12,}/g, /\bxox[abpr]-[A-Za-z0-9-]{10,}/g, /\bAKIA[0-9A-Z]{12,}/g,
  /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{4,}/g, /\bBearer\s+[\w.~+/-]{8,}=*/gi,
  /\b(?:password|passwd|pwd|token|secret|api[_-]?key|authorization)\s*[=:]\s*\S+/gi,
  /[\w.+-]+@[\w-]+\.[\w.-]+/g, /[A-Za-z0-9+/_-]{40,}={0,2}/g
]
const PRIVATE_VALUE = /^<[\w]{3,16}>\s|\bwhispers?(?: to you)?\s*:|\bmessage from\b|\b(?:tells?|says) you\s*:/i

const cut = (s, n) => { s = s.replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s }
function redact(s, max, ctx) {
  s = String(s)
  if (PRIVATE_VALUE.test(s)) { ctx.dropped++; return '[private]' }
  for (const re of SECRET_VALUE) s = s.replace(re, () => { ctx.dropped++; return '[redacted]' })
  return cut(s, max)
}

// value -> a bounded, JSON-safe copy; undefined = drop it. depth 0 is the object the field holds.
function clean(v, ctx, depth = 0, { maxStr = 80, maxKeys = 20, maxArr = 8, maxDepth = 2 } = {}) {
  if (v === null) return null
  if (typeof v === 'string') return redact(v, maxStr, ctx)
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 1000) / 1000 : undefined
  if (typeof v === 'boolean') return v
  if (Array.isArray(v)) {
    if (depth > maxDepth) return undefined
    const out = []
    for (const x of v.slice(0, maxArr)) { const c = clean(x, ctx, depth + 1, { maxStr, maxKeys, maxArr, maxDepth }); if (c !== undefined) out.push(c) }
    return out
  }
  if (typeof v === 'object') {
    if (depth > maxDepth) return undefined
    const out = {}
    let n = 0
    for (const [k, x] of Object.entries(v)) {
      if (n >= maxKeys) { ctx.dropped++; break }
      if (SECRET_KEY.test(k) || PRIVATE_KEY.test(k)) { ctx.dropped++; continue }
      const c = clean(x, ctx, depth + 1, { maxStr, maxKeys, maxArr, maxDepth }); if (c === undefined) continue
      out[cut(String(k), 40)] = c; n++
    }
    return out
  }
  return undefined
}

// A raw record (any object) -> { rec, dropped }: only the envelope and the kind's declared fields, each cut to its type. Whether the result is VALID is validate()'s question.
function scrub(raw) {
  const ctx = { dropped: 0 }, rec = {}
  if (!raw || typeof raw !== 'object') return { rec, dropped: 0 }
  const kind = S.KINDS[raw.ev]
  const spec = Object.assign({}, S.ENVELOPE, kind && kind.req, kind && kind.opt)
  for (const [name, type] of Object.entries(spec)) {
    const v = raw[name]
    if (v === undefined || v === null) continue
    const [base, arg] = type.split(':')
    if (base === 'str') { if (typeof v === 'string' || typeof v === 'number') rec[name] = redact(v, Number(arg) || 80, ctx) }
    else if (base === 'cid') { if (typeof v === 'string' && CID_RE.test(v)) rec[name] = v }
    else if (base === 'enum') { if (typeof v === 'string') rec[name] = v.slice(0, 24) }
    else if (base === 'obj') { const c = clean(v, ctx); if (c && typeof c === 'object' && !Array.isArray(c)) rec[name] = c }
    else if (base === 'bool') { if (typeof v === 'boolean') rec[name] = v }
    else if (typeof v === 'number' && Number.isFinite(v)) rec[name] = base === 'int' ? Math.round(v) : Math.round(v * 1000) / 1000
  }
  for (const k of Object.keys(raw)) if (!(k in spec)) ctx.dropped++
  return { rec, dropped: ctx.dropped }
}

module.exports = { scrub, clean, redact, SECRET_KEY, PRIVATE_KEY }
