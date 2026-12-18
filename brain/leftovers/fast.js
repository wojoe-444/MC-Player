// brain/leftovers/fast.js: the same two detectors as lib.js (scaffold, trees), run over block state ids from stock Prismarine chunks instead of block names.
//
// lib.js stays the reference: it is what runs whenever this file cannot prove it would give the same answer (bot._disableFastScan, a non-stock
// bot.blockAt / bot.findBlocks / world, a column whose reads are not stock, an odd input). Everything here mirrors lib.js line for line; only how a cell is
// read and remembered changes:
//   * a cell is read as a state id through the column's own getBlockStateId (no Block object, no Vec3 per read), and what the rules ask of a name
//     (log? leaves? solid? solid ground? part of a house? same species?) is looked up in per-registry tables filled lazily with lib.js's own regexes;
//   * cell keys are small integers (offsets from an origin packed into one number) instead of "x,y,z" strings, with the string as the key past +-512;
//   * the tree flood marks visited cells in a reusable typed-array grid (its box is fixed: treeBox across, 40 up and down) instead of a Set;
//   * a flood's result is a pure function of its seed while the world cannot change, so one synchronous scan() floods each seed once, even when the
//     bot and home overlap (memo: per scan, dropped when it returns; nothing about the world outlives a scan).
// Parity with lib.js is proven by test/leftovers-opt-parity.test.js and by tools/leftovers-scan-bench.js (same digest with and without --reference).
'use strict'
const L = require('./lib')

const { SCAFFOLD, LOG, LEAVES, HOUSE, DEFAULTS, FLUID, BUILD_VIA, still, solid } = L
const SIX = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]

// thrown by a reader that meets something it cannot read the stock way: the caller redoes the whole scan on the reference path
const BAIL = new Error('leftovers fast path: not stock, use the reference')

// ---- what a state id means (static registry data: safe to keep across scans; never world data) ----
const F_DONE = 128, F_NULL = 64, F_UNKNOWN = 32, F_LOG = 1, F_LEAVES = 2, F_SOLID = 4, F_GROUND = 8, F_HOUSE = 16
const TABLES = new WeakMap()                                                             // blocksByStateId -> table
function tableFor(byState) {
  let t = TABLES.get(byState)
  if (!t) { t = { byState, flags: new Uint8Array(1024), nid: new Int32Array(1024), names: new Array(1024).fill(null), nameIds: new Map() }; TABLES.set(byState, t) }
  return t
}
// classify one state id the way lib.js's read() + regexes would see it (the name the registry gives it). An id the registry does not know is
// F_UNKNOWN: bot.blockAt makes a Block named '' for it where a name lookup says null, and lib.js treats the two differently (changed vs unloaded,
// a dead end vs a partial tree), so the reader hands such a scan to the reference.
function classify(t, sid) {
  const b = t.byState[sid]
  if (!b) return F_DONE | F_UNKNOWN                                                      // not stored: no table grown to a junk id's size
  const name = b.name
  if (sid >= t.flags.length) {
    let n = t.flags.length; while (n <= sid) n *= 2
    const f = new Uint8Array(n); f.set(t.flags); t.flags = f
    const d = new Int32Array(n); d.set(t.nid); t.nid = d
    const a = new Array(n).fill(null); for (let i = 0; i < t.names.length; i++) a[i] = t.names[i]; t.names = a
  }
  let f = F_DONE
  if (name == null) f |= F_NULL
  else {
    if (LOG.test(name)) f |= F_LOG
    if (LEAVES.test(name)) f |= F_LEAVES
    if (solid(name)) { f |= F_SOLID; if (!FLUID.test(name)) f |= F_GROUND }
    if (name && HOUSE.test(name)) f |= F_HOUSE
    let id = t.nameIds.get(name); if (id === undefined) { id = t.nameIds.size; t.nameIds.set(name, id) }
    t.nid[sid] = id
  }
  t.names[sid] = name
  t.flags[sid] = f
  return f
}

// ---- reading the world ----
// The column methods must be the stock ones of the class prismarine-chunk builds for this registry (compared by source text, since each
// require('prismarine-chunk')(registry) makes a new class): a column with its own getBlock/getBlockStateId reads differently from bot.blockAt.
const norm = (s) => String(s).replace(/\s+/g, ' ').trim()
const EXPECT_COL_GET = 'getBlockStateId (pos) { const section = this.sections[(pos.y - this.minY) >> 4] return section ? section.get(toSectionPos(pos, this.minY)) : 0 }'
const EXPECT_SEC_GET = 'get (pos) { return this.data.get(getBlockIndex(pos)) }'
const STOCK_SRC = new WeakMap()                                                       // registry -> { getBlock, getBlockStateId } source
const FN_OK = new WeakMap()                                                              // function -> verdict
function stockSources(registry) {
  let s = STOCK_SRC.get(registry)
  if (s === undefined) {
    s = null
    try {
      const C = require('prismarine-chunk')(registry), P = C.prototype
      let secGet = null
      try { const S = C.section; if (S && S.prototype && typeof S.prototype.get === 'function') secGet = Function.prototype.toString.call(S.prototype.get) } catch {}
      const getBlockStateId = Function.prototype.toString.call(P.getBlockStateId)
      // the section shortcut assumes exactly the 1.18+ layout (sections by (y - minY) >> 4, index (y << 8) | (z << 4) | x): any other text, no shortcut
      if (norm(getBlockStateId) !== EXPECT_COL_GET || norm(secGet || '') !== EXPECT_SEC_GET) secGet = null
      s = { getBlock: Function.prototype.toString.call(P.getBlock), getBlockStateId, secGet }
    } catch {}
    STOCK_SRC.set(registry, s)
  }
  return s
}
function stockFn(fn, src) {
  if (typeof fn !== 'function') return false
  let v = FN_OK.get(fn)
  if (v === undefined) { v = Function.prototype.toString.call(fn); FN_OK.set(fn, v) }
  return v === src
}
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k)
function stockColumn(col, src) {
  return !!col && typeof col === 'object' && !own(col, 'getBlock') && !own(col, 'getBlockStateId') &&
    stockFn(col.getBlock, src.getBlock) && stockFn(col.getBlockStateId, src.getBlockStateId)
}

// A section's own storage, read without its get() chain (ChunkColumn.getBlockStateId -> toSectionPos -> ChunkSection.get -> container.get ->
// BitArrayNoSpan.get: six calls and an object per cell). Only for the stock classes, recognised by prototype and by the get() each one had when this
// file loaded. A section, container or bit array with a get() of its own, or a stock class whose get() was replaced, hands the scan to the reference
// (BAIL): the log seeds come from findBlocks, whose fast path reads sections raw, so reading such a section the stock way here would not be enough.
// Only when this prismarine-chunk's layout is not the one the shortcut knows (no secGet) is a section read through the column's getBlockStateId.
let PC = null, BA = null
try { PC = require('prismarine-chunk/src/pc/common/PaletteContainer'); BA = require('prismarine-chunk/src/pc/common/BitArrayNoSpan') } catch {}
const GET0 = PC && BA && PC.SingleValueContainer && PC.IndirectPaletteContainer && PC.DirectPaletteContainer
  ? { sv: PC.SingleValueContainer.prototype.get, ind: PC.IndirectPaletteContainer.prototype.get, dir: PC.DirectPaletteContainer.prototype.get, bits: BA.prototype.get }
  : null
const K_NONE = 0, K_SINGLE = 1, K_PALETTE = 2, K_DIRECT = 3, K_GENERIC = 4
const sec = (k, v, pal, b) => ({ k, v, pal, data: b ? b.data : null, bpv: b ? b.bitsPerValue : 0, vpl: b ? b.valuesPerLong : 0, mask: b ? b.valueMask : 0 })
const SEC_NONE = sec(K_NONE, 0, null, null), SEC_GENERIC = sec(K_GENERIC, 0, null, null)
function stockBits(b) {
  return !!b && Object.getPrototypeOf(b) === BA.prototype && !own(b, 'get') && BA.prototype.get === GET0.bits && b.data instanceof Uint32Array &&
    isInt(b.bitsPerValue) && isInt(b.valuesPerLong) && b.valuesPerLong > 0 && isInt(b.valueMask)
}
function sectionReader(s, src) {
  if (!s) return SEC_NONE                                                                // stock: `section ? section.get(...) : 0`
  if (!GET0 || !src.secGet) return SEC_GENERIC
  if (typeof s !== 'object' || own(s, 'get') || !stockFn(s.get, src.secGet)) throw BAIL
  const c = s.data
  if (!c || typeof c !== 'object' || own(c, 'get')) throw BAIL
  const p = Object.getPrototypeOf(c)
  if (p === PC.SingleValueContainer.prototype && p.get === GET0.sv) return sec(K_SINGLE, c.value, null, null)
  if (p === PC.IndirectPaletteContainer.prototype && p.get === GET0.ind && Array.isArray(c.palette) && stockBits(c.data)) return sec(K_PALETTE, 0, c.palette, c.data)
  if (p === PC.DirectPaletteContainer.prototype && p.get === GET0.dir && stockBits(c.data)) return sec(K_DIRECT, 0, null, c.data)
  throw BAIL
}
// BitArrayNoSpan.prototype.get, verbatim
function bits(s, index) {
  const startLongIndex = Math.floor(index / s.vpl)
  const indexInLong = (index - startLongIndex * s.vpl) * s.bpv
  if (indexInLong >= 32) {
    const indexInStartLong = indexInLong - 32
    const startLong = s.data[startLongIndex * 2 + 1]
    return (startLong >>> indexInStartLong) & s.mask
  }
  const startLong = s.data[startLongIndex * 2]
  const indexInStartLong = indexInLong
  let result = startLong >>> indexInStartLong
  const endBitOffset = indexInStartLong + s.bpv
  if (endBitOffset > 32) {
    const endLong = s.data[startLongIndex * 2 + 1]
    result |= endLong << (32 - indexInStartLong)
  }
  return result & s.mask
}

// A reader for one scan: returns the state id at a cell, or -1 where lib.js's read() would return null (no column, or no block for that id).
// Columns and their sections are looked up once per scan (the world cannot change inside a synchronous scan) and forgotten with the reader.
function makeReader(world, registry) {
  const src = stockSources(registry)
  if (!src || !registry.blocksByStateId) return null
  const t = tableFor(registry.blocksByStateId)
  const cols = new Map()
  const P = { x: 0, y: 0, z: 0 }
  let lcx = 0, lcz = 0, lrec = null, have = false
  function column(cx, cz) {
    const ck = cz >= -2097152 && cz < 2097152 ? cx * 4194304 + cz : `${cx},${cz}`     // |cz| < 2^21 for any Minecraft coordinate; past that a string: no two columns share a key
    let rec = cols.get(ck)
    if (rec === undefined) {
      let col
      try { col = world.getColumn(cx, cz) || null } catch { throw BAIL }
      if (col !== null && !stockColumn(col, src)) throw BAIL
      rec = null
      if (col !== null) {
        const direct = Array.isArray(col.sections) && isInt(col.minY)
        rec = { col, direct, minY: direct ? col.minY : 0, n: direct ? col.sections.length : 0, secs: direct ? new Array(col.sections.length).fill(null) : null }
      }
      cols.set(ck, rec)
    }
    lcx = cx; lcz = cz; lrec = rec; have = true
    return rec
  }
  function rd(x, y, z) {
    const cx = x >> 4, cz = z >> 4
    const rec = have && cx === lcx && cz === lcz ? lrec : column(cx, cz)
    if (rec === null) return -1
    let sid
    const si = (y - rec.minY) >> 4
    let s = SEC_GENERIC
    if (rec.direct) {
      if (si < 0 || si >= rec.n) s = SEC_NONE                                            // stock: this.sections[out of range] is undefined -> 0
      else { s = rec.secs[si]; if (s === null) { try { s = rec.secs[si] = sectionReader(rec.col.sections[si], src) } catch { throw BAIL } } }
    }
    switch (s.k) {
      case K_NONE: sid = 0; break
      case K_SINGLE: sid = s.v; break
      case K_PALETTE: sid = s.pal[bits(s, (((y - rec.minY) & 15) << 8) | ((z & 15) << 4) | (x & 15))]; break
      case K_DIRECT: sid = bits(s, (((y - rec.minY) & 15) << 8) | ((z & 15) << 4) | (x & 15)); break
      default:
        P.x = x & 15; P.y = y; P.z = z & 15
        try { sid = rec.col.getBlockStateId(P) } catch { throw BAIL }
    }
    if (typeof sid !== 'number' || (sid >>> 0) !== sid) throw BAIL                        // never from a stock chunk; let the reference decide
    let f = sid < t.flags.length ? t.flags[sid] : 0
    if (f === 0) f = classify(t, sid)
    if (f & F_UNKNOWN) throw BAIL
    return (f & F_NULL) ? -1 : sid
  }
  rd.t = t
  // lib.js's read(), for the cases handed back to lib.js. A cell not on the integer grid is the reference's to read (bot.blockAt floors, a shift does not).
  rd.nameAt = (x, y, z) => { if (!isInt(x) || !isInt(y) || !isInt(z)) throw BAIL; const s = rd(x, y, z); return s < 0 ? null : t.names[s] }
  return rd
}

// ---- keys ----
// Offsets from an origin, each in [-512, 512), packed into one small integer; a cell further out keeps lib.js's "x,y,z" string. A cell always gets the
// same kind of key, and a number never equals a string, so a Set or Map holds both kinds safely. Callers pass integer coordinates only.
function keyer(ox, oy, oz) {
  return function K(x, y, z) {
    const a = x - ox + 512, b = y - oy + 512, c = z - oz + 512
    if (a >= 0 && a < 1024 && b >= 0 && b < 1024 && c >= 0 && c < 1024) return (a * 1024 + b) * 1024 + c
    return `${x},${y},${z}`
  }
}
const isInt = Number.isInteger
const intXYZ = (p) => !!p && isInt(p.x) && isInt(p.y) && isInt(p.z)

// ---- scaffold (lib.js scaffold, state ids) ----
// Returns null when it cannot vouch for an exact answer (an input lib.js would treat differently): the caller then runs lib.js.
function scaffold({ cells, rd, isOurs, now, skipCell = () => false, opt = {} }) {
  const o = { ...DEFAULTS, ...opt }
  for (const c of cells) if (c.op === 'p' && !intXYZ(c)) return null
  const t = rd.t
  const c0 = cells.find(c => c.op === 'p')
  const K = c0 ? keyer(c0.x, c0.y, c0.z) : keyer(0, 0, 0)
  const cand = new Map()
  const reasons = { placed: 0, notFiller: 0, notOurs: 0, young: 0, buildJob: 0, shelter: 0, unloaded: 0, changed: 0, houseWall: 0, covered: 0 }
  for (const c of cells) {
    if (c.op !== 'p') continue
    reasons.placed++
    if (!SCAFFOLD.test(c.block || '')) { reasons.notFiller++; continue }
    if (!isOurs(c.by)) { reasons.notOurs++; continue }
    if (now - c.t < o.minAgeMs) { reasons.young++; continue }
    if (c.space && BUILD_VIA.test(c.via || '')) { reasons.buildJob++; continue }
    if (skipCell(c.x, c.y, c.z)) { reasons.shelter++; continue }
    const sid = rd(c.x, c.y, c.z)
    if (sid < 0) { reasons.unloaded++; continue }
    if (!still(c.block, t.names[sid])) { reasons.changed++; continue }
    cand.set(K(c.x, c.y, c.z), c)
  }
  for (const [k, c] of [...cand]) {
    let wall = false
    for (let i = 0; i < 6; i++) {
      const d = SIX[i], s = rd(c.x + d[0], c.y + d[1], c.z + d[2])
      if (s >= 0 && (t.flags[s] & F_HOUSE)) { wall = true; break }
    }
    if (wall) { cand.delete(k); reasons.houseWall++ }
  }
  for (const [k, c] of [...cand]) {
    let covered = false
    for (let dy = 1; dy <= o.coverMax; dy++) {
      const s = rd(c.x, c.y + dy, c.z)
      if (s < 0) break
      if ((t.flags[s] & F_SOLID) && !cand.has(K(c.x, c.y + dy, c.z))) { covered = true; break }
    }
    if (covered) { cand.delete(k); reasons.covered++ }
  }
  const seen = new Set(), clusters = []
  for (const [k0, c0] of cand) {
    if (seen.has(k0)) continue
    const cells2 = [], q = [c0]; seen.add(k0)
    while (q.length && cells2.length < o.maxClusterCells) {
      const c = q.pop(); cells2.push(c)
      for (let i = 0; i < 6; i++) { const d = SIX[i], k = K(c.x + d[0], c.y + d[1], c.z + d[2]); if (seen.has(k)) continue; const n = cand.get(k); if (n) { seen.add(k); q.push(n) } }
    }
    clusters.push(scaffoldCluster(cells2, o, now))
  }
  clusters.sort((a, b) => (b.h - a.h) || (b.n - a.n))
  return { clusters, candidates: cand.size, reasons, blocks: clusters.reduce((s, c) => s + c.n, 0) }
}
// verbatim from lib.js
function scaffoldCluster(cells2, o, now) {
  const b = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity, z0: Infinity, z1: -Infinity }
  let t0 = Infinity, t1 = 0
  const by = {}, blocks = {}, via = {}
  for (const c of cells2) {
    b.x0 = Math.min(b.x0, c.x); b.x1 = Math.max(b.x1, c.x); b.y0 = Math.min(b.y0, c.y); b.y1 = Math.max(b.y1, c.y); b.z0 = Math.min(b.z0, c.z); b.z1 = Math.max(b.z1, c.z)
    t0 = Math.min(t0, c.t); t1 = Math.max(t1, c.t)
    by[c.by] = (by[c.by] || 0) + 1; blocks[c.block] = (blocks[c.block] || 0) + 1; if (c.via) via[c.via] = (via[c.via] || 0) + 1
  }
  const h = b.y1 - b.y0 + 1, w = b.x1 - b.x0 + 1, d = b.z1 - b.z0 + 1
  const kind = h >= o.pillarMinH ? (w <= 2 && d <= 2 ? 'pillar' : 'tower') : 'stray'
  const top = (m) => Object.entries(m).sort((a, z) => z[1] - a[1])[0]
  const id = `scaffold@${b.x0},${b.y0},${b.z0}`
  return { id, what: 'scaffold', kind, n: cells2.length, h, w, d, box: b, pos: [b.x0, b.y0, b.z0], top: [b.x0, b.y1, b.z0], block: (top(blocks) || [null])[0], by: (top(by) || [null])[0], via: Object.keys(via).sort((a, z) => via[z] - via[a])[0] || null,
    ageMin: Math.round((now - t1) / 60000), firstAgeMin: Math.round((now - t0) / 60000), cells: cells2.map(c => [c.x, c.y, c.z]) }
}

// ---- trees (lib.js trees, state ids) ----
const YBOX = 40                                                                          // lib.js: Math.abs(y - s.y) > 40
// visited marks: a cell is marked when grid[i] === gen; a new gen clears the whole grid at once
function stamps() { return { a: new Uint32Array(0), gen: 0 } }
function stampGrid(st, size) {
  if (st.a.length < size) { st.a = new Uint32Array(size); st.gen = 0 }
  if (st.gen >= 0xfffffff0) { st.a.fill(0); st.gen = 0 }
  st.gen++
  return st.a
}
const FLOOD = stamps(), LEAF = stamps()
// lib.js's 26 neighbours, in its loop order (dx, then dy, then dz)
const NX = [], NY = [], NZ = []
for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) if (dx || dy || dz) { NX.push(dx); NY.push(dy); NZ.push(dz) }
// lib.js's flood from one seed (same queue order, same box, same stop), for a seed whose own cell holds species `nid`.
// { logs, partial, rest } where rest = cells still queued when it stopped (lib.js's q.length).
function flood(rd, s, nid, tb, maxLogs) {
  const t = rd.t, W = 2 * tb + 1, H = 2 * YBOX + 1, HW = H * W
  const grid = stampGrid(FLOOD, W * HW), gen = FLOOD.gen
  const off = new Int32Array(26)
  for (let n = 0; n < 26; n++) off[n] = NX[n] * HW + NY[n] * W + NZ[n]
  const sx = s.x, sy = s.y, sz = s.z
  const logs = [], q = [{ x: sx, y: sy, z: sz }], qi = [(tb * H + YBOX) * W + tb]
  grid[qi[0]] = gen
  let head = 0, partial = false
  while (head < q.length && logs.length < maxLogs) {
    const p = q[head], pi = qi[head]; head++
    logs.push(p)
    const ex = p.x - sx, ey = p.y - sy, ez = p.z - sz
    const inner = ex > -tb && ex < tb && ez > -tb && ez < tb && ey > -YBOX && ey < YBOX     // every neighbour is inside the box
    for (let n = 0; n < 26; n++) {
      const x = p.x + NX[n], y = p.y + NY[n], z = p.z + NZ[n]
      if (!inner) {
        const ox = x - sx + tb, oy = y - sy + YBOX, oz = z - sz + tb
        if (ox < 0 || ox >= W || oz < 0 || oz >= W || oy < 0 || oy >= H) continue         // lib.js checks the box after the visited set; nothing outside the box is ever in it
      }
      const i = pi + off[n]
      if (grid[i] === gen) continue
      grid[i] = gen
      const c = rd(x, y, z)
      if (c < 0) { partial = true; continue }
      if (t.nid[c] === nid) { q.push({ x, y, z }); qi.push(i) }
    }
  }
  return { logs, partial, rest: q.length - head }
}

// A scan's flood memo: what the world holds cannot change while one synchronous scan() runs, so a seed's flood is the same for every centre.
// Made by scan(), dropped when it returns.
function newMemo(origin) {
  return { K: keyer(Math.floor(origin.x), Math.floor(origin.y), Math.floor(origin.z)), tag: null, map: new Map() }
}

// `memo`: newMemo() for this scan, or null. Returns null when it cannot vouch for an exact answer: the caller runs lib.js.
function trees({ seeds, rd, get = () => null, dug = [], isOurs = () => false, now, opt = {}, memo = null }) {
  const o = { ...DEFAULTS, ...opt }
  const tb = o.treeBox
  if (!isInt(tb) || tb < 0 || tb > 64) return null
  for (const s of seeds) if (!intXYZ(s)) return null
  const t = rd.t
  const s0 = seeds[0]
  const K = s0 ? keyer(s0.x, s0.y, s0.z) : keyer(0, 0, 0)
  const tag = `${tb}/${o.treeMaxLogs}`
  if (memo && memo.tag === null) memo.tag = tag
  const M = memo && memo.tag === tag ? memo : null                                       // a memo made with other limits is not used
  const floodOf = (s, nid) => {
    if (!M) return flood(rd, s, nid, tb, o.treeMaxLogs)
    const mk = M.K(s.x, s.y, s.z)
    let f = M.map.get(mk)
    if (!f) { f = flood(rd, s, nid, tb, o.treeMaxLogs); M.map.set(mk, f) }
    return f
  }
  const seen = new Set(), clusters = []
  const claimed = new Set()
  for (const s of seeds) {
    if (seen.has(K(s.x, s.y, s.z))) continue
    const sid = rd(s.x, s.y, s.z)
    if (sid < 0 || !(t.flags[sid] & F_LOG)) continue
    const first = t.names[sid]
    const f = floodOf(s, t.nid[sid])
    const logs = f.logs
    for (const p of logs) seen.add(K(p.x, p.y, p.z))
    if (f.partial || f.rest) continue
    // lib.js asks the ledger (a bot placed a log?) before it looks under the logs; both only skip the tree, so the cheap world test goes first
    if (f.grounded === undefined) f.grounded = isGrounded(rd, logs)
    if (f.grounded) continue
    if (logs.some(p => { const r = get(p.x, p.y, p.z); return r && r.op === 'p' && isOurs(r.by) })) continue
    for (const p of logs) claimed.add(K(p.x, p.y, p.z))
    const b = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity, z0: Infinity, z1: -Infinity }
    for (const p of logs) { b.x0 = Math.min(b.x0, p.x); b.x1 = Math.max(b.x1, p.x); b.y0 = Math.min(b.y0, p.y); b.y1 = Math.max(b.y1, p.y); b.z0 = Math.min(b.z0, p.z); b.z1 = Math.max(b.z1, p.z) }
    const leaves = countLeaves(rd, b, logs)
    let cut = null
    for (const p of logs) for (let dx = -1; dx <= 1; dx++) for (let dy = -2; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      const r = get(p.x + dx, p.y + dy, p.z + dz)
      if (r && r.op === 'd' && LOG.test(r.block || '') && (!cut || r.t > cut.t)) cut = r
    }
    const low = logs.reduce((m, p) => (p.y < m.y ? p : m), logs[0])
    clusters.push({ id: `tree@${low.x},${low.y},${low.z}`, what: 'tree', kind: 'ungrounded', n: logs.length, species: first.replace(/_log$/, ''), leaves, h: b.y1 - b.y0 + 1, box: b, pos: [low.x, low.y, low.z],
      by: cut ? cut.by : null, via: cut ? cut.via : null, space: cut ? cut.space : null, cutAgeMin: cut ? Math.round((now - cut.t) / 60000) : null, logs: logs.map(p => [p.x, p.y, p.z]) })
  }
  const cuts = dug.filter(d => LOG.test(d.block || '') && isOurs(d.by) && now - d.t >= o.cutMinAgeMs)
  if (cuts.length) {
    for (const d of cuts) if (!intXYZ(d)) return null
    const cutAt = new Map(); for (const d of cuts) cutAt.set(K(d.x, d.y, d.z), d)
    const done = new Set()
    for (const s of seeds) {
      const k0 = K(s.x, s.y, s.z)
      if (seen.has(k0) && claimed.has(k0) || done.has(k0)) continue
      const sid = rd(s.x, s.y, s.z); if (sid < 0 || !(t.flags[sid] & F_LOG)) continue
      const first = t.names[sid]
      if (!cuts.some(d => Math.abs(d.x - s.x) <= o.cutReach + 2 && Math.abs(d.z - s.z) <= o.cutReach + 2)) continue
      const f = floodOf(s, t.nid[sid])
      const F = f.logs
      for (const p of F) done.add(K(p.x, p.y, p.z))
      if (f.partial || f.rest) continue
      if (F.some(p => cutAt.has(K(p.x, p.y, p.z)))) continue
      if (F.some(p => { const r = get(p.x, p.y, p.z); return r && r.op === 'p' && isOurs(r.by) })) continue
      const R = [], cutBy = []
      let lowCut = null
      for (const p of F) for (let dx = -1; dx <= 1; dx++) for (let dy = -2; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
        const d = cutAt.get(K(p.x + dx, p.y + dy, p.z + dz))
        if (d && (!lowCut || d.y < lowCut.y)) lowCut = d
      }
      if (!lowCut) continue
      for (const p of F) if (!claimed.has(K(p.x, p.y, p.z)) && p.y > lowCut.y) { R.push(p); cutBy.push(lowCut) }
      if (!R.length) continue
      for (const p of R) claimed.add(K(p.x, p.y, p.z))
      const b = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity, z0: Infinity, z1: -Infinity }
      for (const p of R) { b.x0 = Math.min(b.x0, p.x); b.x1 = Math.max(b.x1, p.x); b.y0 = Math.min(b.y0, p.y); b.y1 = Math.max(b.y1, p.y); b.z0 = Math.min(b.z0, p.z); b.z1 = Math.max(b.z1, p.z) }
      const leaves = countLeaves(rd, b, R)
      const cut = cutBy.reduce((m, d) => (!m || d.t > m.t ? d : m), null)
      const low = R.reduce((m, p) => (p.y < m.y ? p : m), R[0])
      clusters.push({ id: `tree@${low.x},${low.y},${low.z}`, what: 'tree', kind: 'cut', n: R.length, species: first.replace(/_log$/, ''), leaves, h: b.y1 - b.y0 + 1, box: b, pos: [low.x, low.y, low.z],
        by: cut.by, via: cut.via, space: cut.space || null, cutAgeMin: Math.round((now - cut.t) / 60000), logs: R.map(p => [p.x, p.y, p.z]) })
    }
  }
  clusters.sort((a, b) => (b.leaves - a.leaves) || (b.n - a.n))
  return { clusters, logs: clusters.reduce((s, c) => s + c.n, 0), leaves: clusters.reduce((s, c) => s + c.leaves, 0) }
}
// some log has solid, non-fluid ground right under it, or the cell under it is unknown (lib.js: unknown counts as grounded)
function isGrounded(rd, logs) {
  const t = rd.t
  for (const p of logs) {
    const s = rd(p.x, p.y - 1, p.z)
    if (s < 0 || (t.flags[s] & F_GROUND)) return true
  }
  return false
}
// the leaves within 2 of any log, each cell counted once (lib.js: a Set of seen cells; here a grid over the logs' box b plus 2)
function countLeaves(rd, b, logs) {
  const t = rd.t
  const x0 = b.x0 - 2, y0 = b.y0 - 2, z0 = b.z0 - 2, DY = b.y1 - b.y0 + 5, DZ = b.z1 - b.z0 + 5
  const grid = stampGrid(LEAF, (b.x1 - b.x0 + 5) * DY * DZ), gen = LEAF.gen
  let leaves = 0
  for (const p of logs) for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) for (let dz = -2; dz <= 2; dz++) {
    const x = p.x + dx, y = p.y + dy, z = p.z + dz
    const i = ((x - x0) * DY + (y - y0)) * DZ + (z - z0)
    if (grid[i] === gen) continue
    grid[i] = gen
    const s = rd(x, y, z); if (s >= 0 && (t.flags[s] & F_LEAVES)) leaves++
  }
  return leaves
}

module.exports = { makeReader, scaffold, trees, newMemo, BAIL, _keyer: keyer }
