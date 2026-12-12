// brain/memory/consolidate/text: the small pure helpers every record goes through (issue #450): redaction, subject names, reason keys, evidence ids.
'use strict'
const crypto = require('crypto')

const h = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 10)
const DAY = 86400000

// Privacy: nothing that looks like a contact detail, a path on the machine or a credential is ever stored, even if a module hands it over.
const SCRUB = [
  [/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]'],
  [/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '[ip]'],
  [/[A-Za-z]:\\(?:[^\\\s]+\\)*[^\\\s]*/g, '[path]'],
  [/\/(?:home|Users|root|mnt|var|etc)\/[^\s]*/g, '[path]'],
  [/\b(?:token|secret|password|passwd|api[_-]?key|authorization|bearer)\b\s*[:=]?\s*\S+/gi, '[secret]'],
  [/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{28,}\b/g, '[token]'],
]
function redact(s, n = 160) {
  let t = String(s == null ? '' : s).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
  for (const [re, to] of SCRUB) t = t.replace(re, to)
  return t.length > n ? t.slice(0, n - 1) + '…' : t
}

// "the same reason": numbers and coordinates collapse, so "lava at 10,64,3" and "lava at 11,64,3" are one recurring observation
const reasonKey = (s) => { const t = String(s == null ? '' : s).toLowerCase().replace(/-?\d+(?:\.\d+)?/g, '#').replace(/[^a-z#]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60); return t || 'unknown' }

const KINDS = ['route', 'site', 'place', 'step', 'area', 'resource']
const KIND_RE = new RegExp('^(' + KINDS.join('|') + '):')
function normSubject(s) {
  let t = String(s == null ? '' : s).toLowerCase().trim().replace(/\s*:\s*/g, ':').replace(/\s*(?:->|→|=>)\s*/g, '->').replace(/\s+/g, '-').replace(/[^a-z0-9:._>|-]+/g, '').replace(/\.{2,}/g, '.').replace(/^-+|-+$/g, '').slice(0, 80)
  if (!t) return null
  if (!KIND_RE.test(t)) t = 'place:' + t
  return t.length > 6 && t.split(':')[1] ? t : null
}
const nameOf = (subject) => String(subject).slice(String(subject).indexOf(':') + 1)
const namesOf = (subject) => { const n = nameOf(subject); return subject.startsWith('route:') ? [n, ...n.split('->')] : [n] }
// does a record about (subject, near) answer a question about `q`? "site:iron-east" is exact; "iron-east" matches the name of any kind or an end of a route
function matchesQuery(rec, q) {
  const raw = String(q == null ? '' : q).toLowerCase().trim(); if (!raw) return false
  const qs = normSubject(raw); if (!qs) return false
  if (KIND_RE.test(raw)) return rec.subject === qs || rec.near === qs
  const qn = nameOf(qs)
  return namesOf(rec.subject).includes(qn) || (!!rec.near && namesOf(rec.near).includes(qn))
}
const iso = (t) => new Date(t).toISOString()
const effConf = (cf, t, now, hl) => cf * Math.pow(0.5, Math.max(0, now - t) / hl)

module.exports = { h, DAY, redact, reasonKey, normSubject, nameOf, namesOf, matchesQuery, KINDS, iso, effConf }
