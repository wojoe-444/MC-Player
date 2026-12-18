// Item / block name resolution for "craft <item>" and "find <thing>". Pure: takes lists of registry names, no bot access.
//
// The legacy find stripped a trailing "s" from everything, so "find glass" searched for "glas". Here the name is tried exactly
// first, and plural forms are only compared token by token ("glass" stays "glass"; "planks" matches oak_planks).
//
//   resolve(names, 'glass panes')   -> { rank:1, matches:['glass_pane'] }
//   resolve(names, 'planks')        -> { rank:2, matches:['acacia_planks', 'bamboo_planks', ...] }
//   resolve(names, 'galss')         -> { rank:3, matches:['glass'] }            (typo, only when nothing else matches)
//   resolve(names, 'zzz')           -> { rank:null, matches:[] }
//
// rank 0 = exact registry name, 1 = same words (plural/underscore differences), 2 = the words appear inside the name
// ("bed" -> red_bed), 3 = close spelling.

const FILLER = /\b(?:any|some|all|a|an|the|more|of|my|few|couple|nearest|closest|nearby|near me|around here|around)\b/g
const TRAILING = /\b(?:in (?:my |the )?(?:chests?|storage|inventory|bag)|near me|nearby|around(?: here)?|please)\b\s*$/

// Words people say that are not registry names.
const ALIASES = { table: 'crafting_table', 'work bench': 'crafting_table', workbench: 'crafting_table', cobble: 'cobblestone', 'pick axe': 'pickaxe' }

function variants(w) {
  const out = new Set([w])
  if (w.endsWith('ies') && w.length > 4) out.add(w.slice(0, -3) + 'y')
  if (w.endsWith('oes') && w.length > 4) out.add(w.slice(0, -2))
  if (w.endsWith('ves') && w.length > 4) { out.add(w.slice(0, -3) + 'f'); out.add(w.slice(0, -1)) }
  if (w.endsWith('es') && w.length > 3) out.add(w.slice(0, -2))
  if (w.endsWith('s') && !w.endsWith('ss') && w.length > 2) out.add(w.slice(0, -1))
  return out
}
// Returns true iff `base` is a singular form produced by variants(plural) (excluding plural === base).
function isVariantOf(plural, base) {
  const pl = plural.length, bl = base.length, diff = pl - bl
  if (diff !== 1 && diff !== 2) return false
  if (pl <= 2 || plural.charCodeAt(pl - 1) !== 115) return false // must end with 's'
  if (diff === 1) {
    // 's' (not 'ss', len > 2) also subsumes 'ves' -> slice(0, -1)
    return plural.charCodeAt(pl - 2) !== 115 && plural.startsWith(base)
  }
  // diff === 2: 'es' (len > 3, subsumes 'oes'), 'ies' -> 'y' (len > 4), 'ves' -> 'f' (len > 4)
  if (pl <= 3 || plural.charCodeAt(pl - 2) !== 101) return false // must end with 'es'
  if (plural.startsWith(base)) return true
  if (pl <= 4) return false
  const c3 = plural.charCodeAt(pl - 3), bLast = base.charCodeAt(bl - 1)
  if (!((c3 === 105 && bLast === 121) || (c3 === 118 && bLast === 102))) return false
  for (let i = 0, end = pl - 3; i < end; i++) if (plural.charCodeAt(i) !== base.charCodeAt(i)) return false
  return true
}

// "pickaxes" vs "pickaxe", "torches" vs "torch", "glass" vs "glass" (but never "glass" vs "glas")
const sameWord = (a, b) => a === b || isVariantOf(a, b) || isVariantOf(b, a)

// Shared scratch rows for Optimal-string-alignment distance (reused synchronously, no cross-call state).
let _levCap = 64
let _r0 = new Int32Array(_levCap)
let _r1 = new Int32Array(_levCap)
let _r2 = new Int32Array(_levCap)
function ensureLevCap(need) {
  if (need <= _levCap) return
  while (_levCap < need) _levCap <<= 1
  _r0 = new Int32Array(_levCap)
  _r1 = new Int32Array(_levCap)
  _r2 = new Int32Array(_levCap)
}

// Optimal-string-alignment distance: a swapped neighbour pair ("galss") costs 1.
// When maxDist is finite, aborts early and returns maxDist + 1 if the exact distance must exceed maxDist.
function levBounded(a, b, maxDist) {
  const m = a.length, n = b.length
  if (!m) return n
  if (!n) return m
  if (Math.abs(m - n) > maxDist) return maxDist + 1
  ensureLevCap(n + 1)
  let prev2 = _r0, prev1 = _r1, curr = _r2
  for (let j = 0; j <= n; j++) prev1[j] = j
  let prevMin = 0
  for (let i = 1; i <= m; i++) {
    curr[0] = i
    let rowMin = i
    const ai = a.charCodeAt(i - 1)
    const aiPrev = i > 1 ? a.charCodeAt(i - 2) : -1
    for (let j = 1; j <= n; j++) {
      const bj = b.charCodeAt(j - 1)
      const c = ai === bj ? 0 : 1
      let v = prev1[j] + 1
      const ins = curr[j - 1] + 1
      if (ins < v) v = ins
      const sub = prev1[j - 1] + c
      if (sub < v) v = sub
      if (i > 1 && j > 1 && ai === b.charCodeAt(j - 2) && aiPrev === bj) {
        const tr = prev2[j - 2] + 1
        if (tr < v) v = tr
      }
      curr[j] = v
      if (v < rowMin) rowMin = v
    }
    if (rowMin > maxDist && prevMin > maxDist) return maxDist + 1
    prevMin = rowMin
    const tmp = prev2; prev2 = prev1; prev1 = curr; curr = tmp
  }
  return prev1[n]
}

function lev(a, b) {
  return levBounded(a, b, Infinity)
}

// Clean up what Walter typed: "some glass panes" -> ['glass','pane']. Returns the word list.
function words(query) {
  let q = String(query == null ? '' : query).toLowerCase().replace(/[^a-z0-9_\s'-]/g, ' ').replace(/['’]/g, '')
  q = q.replace(TRAILING, ' ').replace(FILLER, ' ').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim()
  return q ? q.split(' ') : []
}

// Compare slice n[s..e) against word w using the exact same rules as sameWord(n.slice(s, e), w) without allocating.
function sameSlice(n, s, e, w) {
  const len = e - s, wl = w.length
  const diff = len - wl
  if (diff < -2 || diff > 2) return false
  if (diff === 0) {
    for (let i = 0; i < wl; i++) if (n.charCodeAt(s + i) !== w.charCodeAt(i)) return false
    return true
  }
  if (diff > 0) {
    // check isVariantOf(n[s..e), w)
    if (len <= 2 || n.charCodeAt(e - 1) !== 115) return false
    if (diff === 1) {
      if (n.charCodeAt(e - 2) === 115) return false
      for (let i = 0; i < wl; i++) if (n.charCodeAt(s + i) !== w.charCodeAt(i)) return false
      return true
    }
    if (len <= 3 || n.charCodeAt(e - 2) !== 101) return false
    let match = true
    for (let i = 0; i < wl; i++) if (n.charCodeAt(s + i) !== w.charCodeAt(i)) { match = false; break }
    if (match) return true
    if (len <= 4) return false
    const c3 = n.charCodeAt(e - 3), bLast = w.charCodeAt(wl - 1)
    if (!((c3 === 105 && bLast === 121) || (c3 === 118 && bLast === 102))) return false
    for (let i = 0, end = len - 3; i < end; i++) if (n.charCodeAt(s + i) !== w.charCodeAt(i)) return false
    return true
  }
  // diff < 0: check isVariantOf(w, n[s..e))
  const d = -diff
  if (wl <= 2 || w.charCodeAt(wl - 1) !== 115) return false
  if (d === 1) {
    if (w.charCodeAt(wl - 2) === 115) return false
    for (let i = 0; i < len; i++) if (w.charCodeAt(i) !== n.charCodeAt(s + i)) return false
    return true
  }
  if (wl <= 3 || w.charCodeAt(wl - 2) !== 101) return false
  let match = true
  for (let i = 0; i < len; i++) if (w.charCodeAt(i) !== n.charCodeAt(s + i)) { match = false; break }
  if (match) return true
  if (wl <= 4) return false
  const c3 = w.charCodeAt(wl - 3), bLast = n.charCodeAt(e - 1)
  if (!((c3 === 105 && bLast === 121) || (c3 === 118 && bLast === 102))) return false
  for (let i = 0, end = wl - 3; i < end; i++) if (w.charCodeAt(i) !== n.charCodeAt(s + i)) return false
  return true
}

const _segS = new Int32Array(64)
const _segE = new Int32Array(64)

function scanTokens(set, ws, collectSame) {
  const wlen = ws.length
  const inside = []
  const same = collectSame ? [] : null
  for (const n of set) {
    let count = 0, pos = 0
    const nlen = n.length
    while (count < 64) {
      const u = n.indexOf('_', pos)
      if (u < 0) { _segS[count] = pos; _segE[count] = nlen; count++; break }
      _segS[count] = pos; _segE[count] = u; count++; pos = u + 1
    }
    if (count === 64 && pos <= nlen) {
      // Fallback for pathologically long underscore-delimited names
      const t = n.split('_')
      if (collectSame && t.length === wlen && t.every((w, i) => sameWord(w, ws[i]))) same.push(n)
      else if (t.length > wlen) {
        for (let i = 0; i + wlen <= t.length; i++) if (ws.every((w, j) => sameWord(t[i + j], w))) { inside.push(n); break }
      }
      continue
    }
    if (count < wlen) continue
    if (count === wlen) {
      if (collectSame) {
        let ok = true
        for (let j = 0; j < wlen; j++) if (!sameSlice(n, _segS[j], _segE[j], ws[j])) { ok = false; break }
        if (ok) same.push(n)
      }
      continue
    }
    for (let i = 0, last = count - wlen; i <= last; i++) {
      let ok = true
      for (let j = 0; j < wlen; j++) if (!sameSlice(n, _segS[i + j], _segE[i + j], ws[j])) { ok = false; break }
      if (ok) { inside.push(n); break }
    }
  }
  inside.sort((a, b) => a.length - b.length || (a < b ? -1 : 1))
  return { inside, same }
}

// ---------- per-name-set index ----------
// The registry name sets live for the whole session and are asked the same kind of question over and over. The index is built
// from a snapshot of the set and is used only while the set still holds exactly the snapshot: every call walks the caller's
// Set / array and compares it element by element with the snapshot (O(names), no allocation), so an add / delete / swap shows up
// on the very next call. It is built on the second sighting of the same object (a one-off Set costs only the snapshot copy).
// Nothing in it is ever handed to the caller: every result array is new.
// Results do not depend on the set's iteration order (every list is sorted by a total order before it is returned).
const INDEX = new WeakMap()   // Set | Array -> { list, raw?, idx (null until built) }
const RECENT = []            // the last few snapshots that got an index (records are never edited after their index is built)
const LONG_SEGS = 64          // names with this many "_" segments go through the original split() path, exactly as scanTokens does

function sameList(a, list) {
  if (a.length !== list.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== list[i]) return false
  return true
}
function sameSetList(set, list) {
  if (set.size !== list.length) return false
  let i = 0
  for (const n of set) if (n !== list[i++]) return false
  return true
}

// alphabet for the typo lower bound: a-z, 0-9, '_', anything else
const HIST = 38
const histSlot = (c) => (c >= 97 && c <= 122) ? c - 97 : (c >= 48 && c <= 57) ? c - 22 : c === 95 ? 36 : 37

function buildIndex(list) {
  const N = list.length
  for (let i = 0; i < N; i++) if (typeof list[i] !== 'string') return null
  const tokId = new Map(), tokStr = [], tokByLen = [], postName = [], postPos = []
  const nameToks = new Array(N), nameLen = new Int32Array(N), long = []
  const byLen = []
  const hist = new Uint16Array(N * HIST)
  for (let i = 0; i < N; i++) {
    const n = list[i], len = n.length
    nameLen[i] = len
    ;(byLen[len] || (byLen[len] = [])).push(i)
    for (let k = 0; k < len; k++) { const h = i * HIST + histSlot(n.charCodeAt(k)); if (hist[h] < 65535) hist[h]++ }
    const segs = n.split('_')
    if (segs.length >= LONG_SEGS) { nameToks[i] = null; long.push(n); continue }
    const ids = new Int32Array(segs.length)
    for (let p = 0; p < segs.length; p++) {
      const t = segs[p]
      let id = tokId.get(t)
      if (id === undefined) {
        id = tokStr.length
        tokId.set(t, id); tokStr.push(t); postName.push([]); postPos.push([])
        ;(tokByLen[t.length] || (tokByLen[t.length] = [])).push(id)
      }
      ids[p] = id
      postName[id].push(i); postPos[id].push(p)
    }
    nameToks[i] = ids
  }
  const T = tokStr.length
  return {
    list, nameSet: new Set(list), nameToks, nameLen, long, byLen, hist, tokStr, tokByLen, postName, postPos,
    tokStamp: new Int32Array(T), tokBits: new Int32Array(T), nameStamp: new Int32Array(N), stamp: 0
  }
}

// the index for this name collection when it still matches its snapshot, else null (caller uses the plain scan)
function indexFor(names) {
  const isSet = names instanceof Set
  if (!isSet && !Array.isArray(names)) return null
  const rec = INDEX.get(names)
  if (rec) {
    if (isSet ? sameSetList(names, rec.list) : sameList(names, rec.raw)) {
      if (!rec.idx) {
        rec.idx = buildIndex(rec.list)
        if (rec.idx) { RECENT.unshift(rec); if (RECENT.length > 4) RECENT.pop() }
      }
      return rec.idx
    }
  }
  // A new object (or one that changed): reuse a recently built index whose snapshot it equals element by element (callers that
  // rebuild the same registry Set), else snapshot it now and build on the next call that finds it unchanged.
  for (let i = 0; i < RECENT.length; i++) {
    const r = RECENT[i]
    if (isSet ? (!r.raw && sameSetList(names, r.list)) : (r.raw && sameList(names, r.raw))) { INDEX.set(names, r); return r.idx }
  }
  const fresh = isSet ? { list: [...names], idx: null } : { raw: names.slice(), list: [...new Set(names)], idx: null }
  INDEX.set(names, fresh)
  return null
}

// scanTokens() over the index: same lists (before sorting) as the plain scan, found through the token postings
function scanIndexed(ix, ws, collectSame) {
  const wlen = ws.length
  if (wlen > 30) return scanTokens(ix.list, ws, collectSame)
  if (ix.stamp > 2e9) { ix.stamp = 0; ix.tokStamp.fill(0); ix.nameStamp.fill(0) }
  const stamp = ++ix.stamp
  const { tokStr, tokByLen, tokStamp, tokBits, nameStamp, nameToks, postName, postPos } = ix
  // which distinct tokens are "the same word" as ws[j] (exactly the plain scan's sameSlice test, which never matches a length off by more than 2)
  let feasible = true
  for (let j = 0; j < wlen; j++) {
    const w = ws[j], wl = w.length, bit = 1 << j
    let anyJ = false
    for (let L = wl > 2 ? wl - 2 : 0; L <= wl + 2; L++) {
      const bucket = tokByLen[L]
      if (!bucket) continue
      for (let b = 0; b < bucket.length; b++) {
        const t = bucket[b], s = tokStr[t]
        if (!sameSlice(s, 0, s.length, w)) continue
        if (tokStamp[t] !== stamp) { tokStamp[t] = stamp; tokBits[t] = 0 }
        tokBits[t] |= bit
        anyJ = true
      }
    }
    if (!anyJ) { feasible = false; break }   // a word no token matches: no name can match
  }
  const inside = []
  const same = collectSame ? [] : null
  if (feasible) {
    const bucketsChecked = []
    const w0 = ws[0], wl0 = w0.length
    for (let L = wl0 > 2 ? wl0 - 2 : 0; L <= wl0 + 2; L++) if (tokByLen[L]) bucketsChecked.push(tokByLen[L])
    for (let bi = 0; bi < bucketsChecked.length; bi++) {
      const bucket = bucketsChecked[bi]
      for (let b = 0; b < bucket.length; b++) {
        const t0 = bucket[b]
        if (tokStamp[t0] !== stamp || !(tokBits[t0] & 1)) continue
        const pn = postName[t0], pp = postPos[t0]
        for (let k = 0; k < pn.length; k++) {
          const i = pn[k]
          if (nameStamp[i] === stamp) continue        // already listed
          const toks = nameToks[i], cnt = toks.length, p = pp[k]
          if (cnt < wlen) continue
          if (cnt === wlen) { if (!collectSame || p !== 0) continue } else if (p > cnt - wlen) continue
          let ok = true
          for (let j = 1; j < wlen; j++) {
            const t = toks[p + j]
            if (tokStamp[t] !== stamp || !(tokBits[t] & (1 << j))) { ok = false; break }
          }
          if (!ok) continue
          nameStamp[i] = stamp
          if (cnt === wlen) same.push(ix.list[i]); else inside.push(ix.list[i])
        }
      }
    }
  }
  if (ix.long.length) {
    // the plain scan's split() fallback for pathologically long names, unchanged
    const r = scanTokens(ix.long, ws, collectSame)
    for (let i = 0; i < r.inside.length; i++) inside.push(r.inside[i])
    if (collectSame) for (let i = 0; i < r.same.length; i++) same.push(r.same[i])
  }
  inside.sort((a, b) => a.length - b.length || (a < b ? -1 : 1))
  return { inside, same }
}

// rank-3 typo search over the index: the same answer as the plain loop (every name at the smallest distance <= budget), visiting
// names nearest in length first and skipping those whose letter counts alone prove the distance is over the current limit
// (one edit changes the letter histogram's L1 distance by at most 2, a swap by 0, so distance >= ceil(L1 / 2)).
function fuzzyIndexed(ix, q, budget) {
  const ql = q.length, hq = new Int32Array(HIST)
  for (let k = 0; k < ql; k++) hq[histSlot(q.charCodeAt(k))]++
  const { byLen, hist, list } = ix
  let best = Infinity, hit = []
  for (let delta = 0; delta <= budget; delta++) {
    for (let side = 0; side < (delta ? 2 : 1); side++) {
      const L = side ? ql + delta : ql - delta
      const bucket = L >= 0 ? byLen[L] : undefined
      if (!bucket) continue
      for (let b = 0; b < bucket.length; b++) {
        const limit = best < budget ? best : budget
        if (delta > limit) break
        const i = bucket[b], base = i * HIST, cap = 2 * limit + 1
        let l1 = 0
        for (let c = 0; c < HIST; c++) {
          const x = hq[c] - hist[base + c]
          l1 += x < 0 ? -x : x
          if (l1 > cap) break
        }
        if (((l1 + 1) >> 1) > limit) continue
        const n = list[i]
        const d = levBounded(q, n, limit)
        if (d <= limit) { if (d < best) { best = d; hit = [n] } else if (d === best) hit.push(n) }
      }
    }
  }
  return hit
}

function resolve(names, query, { fuzzy = true } = {}) {
  let ws = words(query)
  if (!ws.length) return { rank: null, matches: [], inside: [] }
  const joined = ws.join('_')
  const ix = indexFor(names)
  const set = ix ? null : (names instanceof Set ? names : new Set(names))
  const has = ix ? (n) => ix.nameSet.has(n) : (n) => set.has(n)
  const scan = ix ? (w, c) => scanIndexed(ix, w, c) : (w, c) => scanTokens(set, w, c)
  if (has(joined)) return { rank: 0, matches: [joined], inside: scan(joined.split('_'), false).inside }
  const alias = ALIASES[ws.join(' ')]
  if (alias && has(alias)) return { rank: 1, matches: [alias], inside: [] }
  if (alias === 'pickaxe') ws = ['pickaxe']

  const { inside, same } = scan(ws, true)
  // rank 1: same words in the same order
  if (same.length) return { rank: 1, matches: same.sort(), inside }
  if (inside.length) return { rank: 2, matches: inside, inside }
  if (!fuzzy) return { rank: null, matches: [], inside }
  // rank 3: typo. Only for words of 4+ letters; distance budget grows with the length.
  const q = joined
  const budget = q.length <= 5 ? 1 : q.length <= 9 ? 2 : 3
  if (q.length < 4) return { rank: null, matches: [], inside }
  let best = Infinity, hit = []
  if (ix) hit = fuzzyIndexed(ix, q, budget)
  else {
    for (const n of set) {
      const limit = best < budget ? best : budget
      if (Math.abs(n.length - q.length) > limit) continue
      const d = levBounded(q, n, limit)
      if (d <= limit) { if (d < best) { best = d; hit = [n] } else if (d === best) hit.push(n) }
    }
  }
  return hit.length ? { rank: 3, matches: hit.sort(), inside } : { rank: null, matches: [], inside }
}

const pretty = (name) => String(name).replace(/_/g, ' ')

// Splits "3 torches" / "torches 3" / "x16 glass pane" / "glass pane x 16" / "a stack of sticks" into { count, what }.
const STACKS = /\b(?:a|one|1) stack of\b/
function parseCount(text, max = 2304) {
  let t = String(text || '').trim()
  let count = null
  let m
  if (STACKS.test(t)) { count = 64; t = t.replace(STACKS, ' ') }
  else if ((m = /^(?:x\s*)?(\d{1,4})\s*(?:x\s+|of\s+)?(.+)$/.exec(t))) { count = Number(m[1]); t = m[2] }
  else if ((m = /^(.+?)\s+(?:x\s*)?(\d{1,4})$/.exec(t))) { count = Number(m[2]); t = m[1] }
  else if ((m = /^(.+?)\s+(?:x\s*)?(\d{1,4})\s+(?:please|pls)$/.exec(t))) { count = Number(m[2]); t = m[1] }
  return { count: count == null ? 1 : Math.max(1, Math.min(max, count)), explicit: count != null, what: t.replace(/\s+/g, ' ').trim() }
}

module.exports = { resolve, words, parseCount, pretty, sameWord, variants, lev }
