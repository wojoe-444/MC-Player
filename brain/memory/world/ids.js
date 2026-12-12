// brain/memory/world/ids: names for a world and a player that can never collide or escape the memory folder (issue #448).
// Two worlds that share coordinates, or two players in one world, must never read each other's memory; the first defence is a file name that
// is a function of BOTH ids (the second is the header check in store.js, the third is that a handle only ever holds one world and one player).
'use strict'
const crypto = require('crypto')

const MAX_ID = 120
const slug = (s, max = 40) => String(s == null ? '' : s).normalize('NFKD').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, max)
const hash = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 10)

// a readable slug plus a hash of the RAW id: "Café" and "Cafe" slug alike but never hash alike, and "../x" can never name a parent folder
const safeName = (raw, max = 40) => `${slug(raw, max) || 'x'}-${hash(raw)}`

// ids are opaque, non-empty, bounded strings; 'unknown' and friends are refused so that "no identity" can never become a shared bucket
const BAD_ID = /^(unknown|undefined|null|none|default|world|player|test|)$/i
function validId(raw) {
  if (typeof raw !== 'string') return false
  const s = raw.trim()
  return s.length > 0 && s.length <= MAX_ID && !BAD_ID.test(s) && !/[\u0000-\u001f]/.test(s)
}

const normDim = (d) => { const s = String(d == null ? 'overworld' : d).replace(/^minecraft:/, '').toLowerCase(); return s === 'nether' ? 'the_nether' : s === 'end' ? 'the_end' : s }
const flo = (p) => ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) })
const cellKey = (dim, p) => { const f = flo(p); return `${normDim(dim)}|${f.x}|${f.y}|${f.z}` }
const parseCell = (k) => { const a = String(k).split('|'); return { dim: a[0], x: Number(a[1]), y: Number(a[2]), z: Number(a[3]) } }
const chunkKey = (dim, x, z) => `${normDim(dim)}|${Math.floor(x) >> 4}|${Math.floor(z) >> 4}`
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
const num = (x) => typeof x === 'number' && Number.isFinite(x)
const isPos = (p) => !!p && num(p.x) && num(p.y) && num(p.z)

module.exports = { MAX_ID, slug, hash, safeName, validId, normDim, flo, cellKey, parseCell, chunkKey, dist, num, isPos }
