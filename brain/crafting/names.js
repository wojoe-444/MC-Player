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

function resolve(names, query, { fuzzy = true } = {}) {
  let ws = words(query)
  if (!ws.length) return { rank: null, matches: [], inside: [] }
  const joined = ws.join('_')
  const set = names instanceof Set ? names : new Set(names)
  if (set.has(joined)) return { rank: 0, matches: [joined], inside: scanTokens(set, joined.split('_'), false).inside }
  const alias = ALIASES[ws.join(' ')]
  if (alias && set.has(alias)) return { rank: 1, matches: [alias], inside: [] }
  if (alias === 'pickaxe') ws = ['pickaxe']

  const { inside, same } = scanTokens(set, ws, true)
  // rank 1: same words in the same order
  if (same.length) return { rank: 1, matches: same.sort(), inside }
  if (inside.length) return { rank: 2, matches: inside, inside }
  if (!fuzzy) return { rank: null, matches: [], inside }
  // rank 3: typo. Only for words of 4+ letters; distance budget grows with the length.
  const q = joined
  const budget = q.length <= 5 ? 1 : q.length <= 9 ? 2 : 3
  if (q.length < 4) return { rank: null, matches: [], inside }
  let best = Infinity, hit = []
  for (const n of set) {
    const limit = best < budget ? best : budget
    if (Math.abs(n.length - q.length) > limit) continue
    const d = levBounded(q, n, limit)
    if (d <= limit) { if (d < best) { best = d; hit = [n] } else if (d === best) hit.push(n) }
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
