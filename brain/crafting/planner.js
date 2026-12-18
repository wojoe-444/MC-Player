// Crafting planner: pure arithmetic over registry recipes, no bot, no I/O. Decides what to craft in which order, how much of
// each ingredient comes from the inventory and how much has to be taken from chests ("only take what is needed"), and what is
// still missing when it cannot be done.
//
//   const p = plan({ registry, recipesOf, target, count, inventory: Map(id->n), chests: Map(id->n) })
//   p.ok, p.steps [{id, recipe, times}], p.take Map(id->n) from chests, p.useInv Map, p.missing Map, p.needsTable, p.yield
//
// `recipesOf(itemId)` returns prismarine-recipe style recipes: { result:{id,count}, delta:[{id,count}], requiresTable }.
// Ingredients are looked up in this order: items the plan itself made in excess, the inventory, then the chests. When an
// ingredient is not there but has a recipe (logs -> planks -> sticks) it is crafted, up to `maxDepth` levels deep.

const DEFAULTS = { maxDepth: 3, budget: 6000 }
const DEFAULT_FORBIDDEN = ['lava_bucket', 'water_bucket', 'milk_bucket', 'powder_snow_bucket']
// when nothing separates the variants (all ingredients missing), report the ordinary one: oak before cherry, cobblestone before blackstone
const WOODS = ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry', 'bamboo', 'crimson', 'warped', 'cobblestone', 'cobbled_deepslate', 'blackstone']

// `deps` (optional) records every recipesOf() answer the plan reads, for the cross-call cache below.
function createPlanContext(opts, deps) {
  const { registry } = opts
  const userRecipesOf = opts.recipesOf
  const recipesOf = deps ? (id) => deps.see(id, userRecipesOf(id)) : userRecipesOf
  const idOf = (name) => registry.itemsByName[name] && registry.itemsByName[name].id
  const forbidden = new Set()
  const forbList = opts.forbidden || DEFAULT_FORBIDDEN
  for (let i = 0; i < forbList.length; i++) {
    const id = idOf(forbList[i])
    if (id != null) forbidden.add(id)
  }
  const woodRanks = new Map()
  const inputsCache = new Map()
  const prefCache = new Map()
  const decompressCache = new Map()
  const usableTopCache = new Map()
  const usableSubCache = new Map()

  function woodRank(id) {
    let r = woodRanks.get(id)
    if (r !== undefined) return r
    const it = registry.items[id]
    const n = (it && it.name) || String(id)
    r = 50
    for (let i = 0; i < WOODS.length; i++) {
      const w = WOODS[i]
      if (n === w || (n.length > w.length && n.charCodeAt(w.length) === 95 && n.startsWith(w))) { r = i; break }
    }
    woodRanks.set(id, r)
    return r
  }

  function inputsOf(rec) {
    let ins = inputsCache.get(rec)
    if (ins !== undefined) return ins
    ins = []
    const delta = rec.delta
    for (let i = 0; i < delta.length; i++) {
      const d = delta[i]
      if (d.count < 0) ins.push({ id: d.id, need: -d.count })
    }
    inputsCache.set(rec, ins)
    return ins
  }

  function prefOf(rec) {
    let p = prefCache.get(rec)
    if (p !== undefined) return p
    const ins = inputsOf(rec)
    p = 99
    for (let i = 0; i < ins.length; i++) {
      const r = woodRank(ins[i].id)
      if (r < p) p = r
    }
    prefCache.set(rec, p)
    return p
  }

  // Crafting an item back out of its storage block ("uncrafting" iron_block into 9 ingots) is only done when asked for outright.
  function isDecompress(rec) {
    const ins = inputsOf(rec)
    if (ins.length !== 1 || ins[0].need !== 1) return false
    const src = ins[0].id, res = rec.result.id
    const key = src * 65536 + res
    const cached = decompressCache.get(key)
    if (cached !== undefined) return cached
    const srcRecs = recipesOf(src)
    let back = false
    for (let i = 0; i < srcRecs.length; i++) {
      const rIns = inputsOf(srcRecs[i])
      if (rIns.length === 1 && rIns[0].id === res) { back = true; break }
    }
    decompressCache.set(key, back)
    return back
  }

  function usable(rec, sub) {
    const ins = inputsOf(rec)
    for (let i = 0; i < ins.length; i++) if (forbidden.has(ins[i].id)) return false
    if (sub && isDecompress(rec)) return false
    return true
  }

  function usableRecipes(id, sub) {
    const cache = sub ? usableSubCache : usableTopCache
    let list = cache.get(id)
    if (list !== undefined) return list
    const raw = recipesOf(id)
    list = []
    for (let i = 0; i < raw.length; i++) {
      const r = raw[i]
      if (usable(r, sub)) list.push(r)
    }
    cache.set(id, list)
    return list
  }

  return { inputsOf, prefOf, usableRecipes }
}

function planWithCtx(opts, ctx) {
  const { target, count = 1 } = opts
  const maxDepth = opts.maxDepth ?? DEFAULTS.maxDepth
  let budget = opts.budget ?? DEFAULTS.budget
  const chestOk = opts.chestAllowed || null
  const { inputsOf, prefOf, usableRecipes } = ctx

  const s = { inv: new Map(opts.inventory || []), chest: new Map(opts.chests || []), extra: new Map(), take: new Map(), useInv: new Map(), missing: new Map(), steps: [] }
  const uMap = [], uKey = [], uVal = []
  let uLen = 0

  const setM = (m, id, val) => {
    const prev = m.get(id)
    uMap[uLen] = m; uKey[uLen] = id; uVal[uLen] = prev; uLen++
    m.set(id, val)
  }
  const bump = (m, id, n) => {
    const prev = m.get(id)
    uMap[uLen] = m; uKey[uLen] = id; uVal[uLen] = prev; uLen++
    m.set(id, (prev || 0) + n)
  }
  const rollback = (mark, stepsLen) => {
    while (uLen > mark) {
      uLen--
      const m = uMap[uLen], k = uKey[uLen], prev = uVal[uLen]
      if (prev === undefined) m.delete(k); else m.set(k, prev)
    }
    s.steps.length = stepsLen
  }

  const chestAvail = (id) => (!chestOk || chestOk(id)) ? (s.chest.get(id) || 0) : 0
  const avail = (id) => (s.extra.get(id) || 0) + (s.inv.get(id) || 0) + chestAvail(id)

  // takes up to n of `id` from surplus, then inventory, then chests; returns what is still needed
  function takeFrom(id, n) {
    let have = s.extra.get(id) || 0
    if (have > 0 && n > 0) { const t = have < n ? have : n; setM(s.extra, id, have - t); n -= t }
    if (n > 0) {
      have = s.inv.get(id) || 0
      if (have > 0) { const t = have < n ? have : n; setM(s.inv, id, have - t); bump(s.useInv, id, t); n -= t }
    }
    if (n > 0) {
      const c = chestAvail(id)
      if (c > 0) { const t = c < n ? c : n; setM(s.chest, id, c - t); bump(s.take, id, t); n -= t }
    }
    return n
  }

  const obtainMemo = new Map()
  function obtainable(id, depth) {
    if (avail(id) > 0) return true
    if (depth >= maxDepth) return false
    const key = depth < 16 ? (id * 16 + depth) : `${id}|${depth}`
    const cached = obtainMemo.get(key)
    if (cached !== undefined) return cached
    obtainMemo.set(key, false)   // cycle guard
    const recs = usableRecipes(id, true)
    let ok = false
    for (let i = 0; i < recs.length; i++) {
      const ins = inputsOf(recs[i])
      let allOk = true
      for (let j = 0; j < ins.length; j++) {
        if (!obtainable(ins[j].id, depth + 1)) { allOk = false; break }
      }
      if (allOk) { ok = true; break }
    }
    obtainMemo.set(key, ok)
    return ok
  }

  // Try the recipe variants (13 kinds of planks make sticks, coal or charcoal make torches): the ones the bot can actually
  // supply go first. Returns the number of items still missing (0 = done) and updates `s`.
  function craftIt(id, n, depth, sub) {
    const all = usableRecipes(id, sub)
    if (!all.length || depth >= maxDepth + (sub ? 0 : 1)) { bump(s.missing, id, n); return n }
    const feasible = []
    for (let i = 0; i < all.length; i++) {
      const ins = inputsOf(all[i])
      let ok = true
      for (let j = 0; j < ins.length; j++) {
        if (!obtainable(ins[j].id, depth + 1)) { ok = false; break }
      }
      if (ok) feasible.push(all[i])
    }
    const pool = feasible.length ? feasible : all
    const cands = new Array(pool.length)
    for (let i = 0; i < pool.length; i++) {
      const r = pool[i]
      const times = Math.ceil(n / r.result.count)
      const ins = inputsOf(r)
      let cover = 0
      for (let j = 0; j < ins.length; j++) {
        const av = avail(ins[j].id)
        const req = ins[j].need * times
        cover += av < req ? av : req
      }
      cands[i] = { r, ins, i, times, cover, pref: prefOf(r) }
    }
    if (cands.length > 1) cands.sort((a, b) => b.cover - a.cover || a.pref - b.pref || a.i - b.i)
    let best = null
    for (let ci = 0; ci < cands.length; ci++) {
      if (--budget < 0) break
      const c = cands[ci]
      const mark = uLen, stepsLen = s.steps.length
      let miss = 0
      const ins = c.ins
      for (let j = 0; j < ins.length; j++) miss += need(ins[j].id, ins[j].need * c.times, depth + 1)
      if (miss === 0) {
        s.steps.push({ id, recipe: c.r, times: c.times })
        const made = c.times * c.r.result.count
        if (made > n) bump(s.extra, id, made - n)
        return 0
      }
      if (!best || miss < best.miss) {
        const cnt = uLen - mark
        const chMap = new Array(cnt), chKey = new Array(cnt), chVal = new Array(cnt)
        for (let j = 0; j < cnt; j++) {
          const m = uMap[mark + j], k = uKey[mark + j]
          chMap[j] = m; chKey[j] = k; chVal[j] = m.get(k)
        }
        const chSteps = s.steps.length > stepsLen ? s.steps.slice(stepsLen) : null
        best = { miss, chMap, chKey, chVal, chSteps }
      }
      rollback(mark, stepsLen)
    }
    if (best) {
      const { chMap, chKey, chVal, chSteps } = best
      for (let j = 0; j < chMap.length; j++) {
        const m = chMap[j], k = chKey[j], v = chVal[j]
        const prev = m.get(k)
        uMap[uLen] = m; uKey[uLen] = k; uVal[uLen] = prev; uLen++
        if (v === undefined) m.delete(k); else m.set(k, v)
      }
      if (chSteps) for (let j = 0; j < chSteps.length; j++) s.steps.push(chSteps[j])
      return best.miss
    }
    bump(s.missing, id, n)
    return n
  }

  // an ingredient: surplus / inventory / chests first, then crafted
  function need(id, n, depth) {
    n = takeFrom(id, n)
    if (n <= 0) return 0
    return craftIt(id, n, depth, true)
  }

  const miss = craftIt(target, count, 0, false)
  const top = s.steps.length ? s.steps[s.steps.length - 1] : null
  const topRec = top && top.id === target ? top : null
  const made = topRec ? topRec.times * topRec.recipe.result.count : 0
  let needsTable = false
  for (let i = 0; i < s.steps.length; i++) if (s.steps[i].recipe.requiresTable) { needsTable = true; break }
  const out = {
    ok: miss === 0 && !!topRec, target, wanted: count, yield: made, steps: s.steps,
    take: s.take, useInv: s.useInv, missing: s.missing,
    needsTable, exhausted: budget < 0
  }
  if (!out.ok && !out.missing.size) out.missing = new Map([[target, count]])
  return out
}

// ---------- cross-call result cache ----------
// The same question is asked again and again (decide, then run; maxFeasible after a failed plan; every chat retry). A cached answer
// is used only when EVERY input it was computed from is still the same, checked on each call:
//   - the very same recipesOf function and registry object (WeakMap keys: a different callback or registry never shares an entry),
//   - target, count, maxDepth, budget and the forbidden list (by value),
//   - inventory and chests contents, entry by entry in iteration order (Maps or arrays of pairs with primitive keys and values only),
//   - every recipesOf(id) answer the plan read: recipesOf is called again for each of them, in the order the plan first asked, and
//     its answer must match a fingerprint of everything the planner reads from a recipe (result id/count, requiresTable, every delta
//     id/count). A recipe list that was swapped, grown, shrunk or edited in place is a miss and the plan is computed again.
// Not cached at all: a chestAllowed callback (it is the caller's code and may change its mind), non-Map/array inputs, odd recipe data.
// Every hit builds a fresh result (new step objects, new Maps); step.recipe is taken from the recipe arrays recipesOf returns NOW, so
// recipe object identity is what a fresh plan would give. The registry is treated as immutable data (minecraft-data is).
const RESULT_CACHE = new WeakMap()   // recipesOf -> WeakMap(registry -> Map(key -> entry[]))
const CACHE_KEYS = 128, CACHE_PER_KEY = 4
const isPrim = (v) => v === undefined || (v !== null && typeof v !== 'object' && typeof v !== 'function')

function makeDeps() {
  const ids = [], arrs = [], fp = [], index = new Map()
  const d = {
    ok: true, ids, arrs, fp, index,
    see(id, r) {
      if (!d.ok) return r
      const at = index.get(id)
      if (at !== undefined) { if (arrs[at] !== r) d.ok = false; return r }
      if (!isPrim(id) || !pushFingerprint(fp, r)) { d.ok = false; return r }
      index.set(id, ids.length); ids.push(id); arrs.push(r)
      return r
    }
  }
  return d
}

function pushFingerprint(fp, r) {
  if (!Array.isArray(r)) return false
  fp.push(r.length)
  for (let i = 0; i < r.length; i++) {
    const rec = r[i]
    if (!rec || typeof rec !== 'object' || !rec.result || !Array.isArray(rec.delta)) return false
    const d = rec.delta, rid = rec.result.id, rc = rec.result.count
    if (!isPrim(rid) || !isPrim(rc)) return false
    fp.push(rid, rc, !!rec.requiresTable, d.length)
    for (let j = 0; j < d.length; j++) {
      const x = d[j]
      if (!x || !isPrim(x.id) || !isPrim(x.count)) return false
      fp.push(x.id, x.count)
    }
  }
  return true
}

// returns the position after this recipe list's fingerprint, or -1 when anything differs
function matchFingerprint(r, fp, p) {
  if (!Array.isArray(r) || fp[p++] !== r.length) return -1
  for (let i = 0; i < r.length; i++) {
    const rec = r[i]
    if (!rec || typeof rec !== 'object' || !rec.result || !Array.isArray(rec.delta)) return -1
    const d = rec.delta
    if (fp[p] !== rec.result.id || fp[p + 1] !== rec.result.count || fp[p + 2] !== !!rec.requiresTable || fp[p + 3] !== d.length) return -1
    p += 4
    for (let j = 0; j < d.length; j++) {
      const x = d[j]
      if (!x || fp[p] !== x.id || fp[p + 1] !== x.count) return -1
      p += 2
    }
  }
  return p
}

// flat [k, v, k, v, ...] of a Map / array of pairs, or null when it cannot be compared safely
const EMPTY = []
function snapPairs(src) {
  if (src == null) return EMPTY
  const out = []
  if (src instanceof Map) {
    let ok = true
    src.forEach((v, k) => { if (!isPrim(k) || !isPrim(v)) ok = false; out.push(k, v) })
    return ok ? out : null
  }
  if (!Array.isArray(src)) return null
  for (let i = 0; i < src.length; i++) {
    const e = src[i]
    if (!Array.isArray(e) || !isPrim(e[0]) || !isPrim(e[1])) return null
    out.push(e[0], e[1])
  }
  return out
}
function snapList(list) {
  if (!Array.isArray(list)) return null
  const out = new Array(list.length)
  for (let i = 0; i < list.length; i++) { const v = list[i]; if (!isPrim(v)) return null; out[i] = v }
  return out
}
function sameArr(a, b) {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

// the cache slot for these args plus the by-value part of the key, or null when this call must not use the cache
function cacheQuery(args, kind, n) {
  const fn = args.recipesOf, reg = args.registry
  if (typeof fn !== 'function' || !reg || typeof reg !== 'object' || args.chestAllowed) return null
  const target = args.target
  const maxDepth = args.maxDepth ?? DEFAULTS.maxDepth
  const budget = args.budget ?? DEFAULTS.budget
  if (typeof target !== 'number' || typeof n !== 'number' || typeof maxDepth !== 'number' || typeof budget !== 'number') return null
  const forb = snapList(args.forbidden || DEFAULT_FORBIDDEN)
  const inv = snapPairs(args.inventory)
  const chest = inv && snapPairs(args.chests)
  if (!forb || !inv || !chest) return null
  let byReg = RESULT_CACHE.get(fn)
  if (!byReg) RESULT_CACHE.set(fn, (byReg = new WeakMap()))
  let slot = byReg.get(reg)
  if (!slot) byReg.set(reg, (slot = new Map()))
  return { slot, key: kind + target + '|' + n + '|' + maxDepth + '|' + budget, target, n, maxDepth, budget, forb, inv, chest }
}

// the recipe arrays of a matching entry (all re-fetched and fingerprint-checked), or null
function cacheLookup(q, fn) {
  const list = q.slot.get(q.key)
  if (!list) return null
  for (let i = 0; i < list.length; i++) {
    const e = list[i]
    if (e.target !== q.target || e.n !== q.n || e.maxDepth !== q.maxDepth || e.budget !== q.budget) continue
    if (!sameArr(e.forb, q.forb) || !sameArr(e.inv, q.inv) || !sameArr(e.chest, q.chest)) continue
    const ids = e.ids, fp = e.fp, arrs = new Array(ids.length)
    let p = 0
    for (let j = 0; j < ids.length && p >= 0; j++) { const r = fn(ids[j]); p = matchFingerprint(r, fp, p); arrs[j] = r }
    if (p === fp.length) return { e, arrs }
    // recipes changed since: this entry can never match again
    list.splice(i, 1)
    return null
  }
  return null
}

function cacheStore(q, deps, res) {
  if (!deps.ok) return
  let list = q.slot.get(q.key)
  if (!list) {
    if (q.slot.size >= CACHE_KEYS) q.slot.delete(q.slot.keys().next().value)
    q.slot.set(q.key, (list = []))
  }
  if (list.length >= CACHE_PER_KEY) list.shift()
  list.push({ target: q.target, n: q.n, maxDepth: q.maxDepth, budget: q.budget, forb: q.forb, inv: q.inv, chest: q.chest, ids: deps.ids, fp: deps.fp, res })
}

const flatMap = (m) => { const a = []; m.forEach((v, k) => { a.push(k, v) }); return a }
const mapOfFlat = (a) => { const m = new Map(); for (let i = 0; i < a.length; i += 2) m.set(a[i], a[i + 1]); return m }

// a plan result as plain data (step recipes as positions in the recorded recipe arrays), or null when it cannot be
function recordPlan(out, deps) {
  const steps = out.steps, n = steps.length
  const sId = new Array(n), sDep = new Array(n), sRec = new Array(n), sTimes = new Array(n)
  for (let i = 0; i < n; i++) {
    const st = steps[i]
    const di = deps.index.get(st.id)
    const ri = di === undefined ? -1 : deps.arrs[di].indexOf(st.recipe)
    if (ri < 0) return null
    sId[i] = st.id; sDep[i] = di; sRec[i] = ri; sTimes[i] = st.times
  }
  return { ok: out.ok, yield: out.yield, needsTable: out.needsTable, exhausted: out.exhausted, sId, sDep, sRec, sTimes, take: flatMap(out.take), useInv: flatMap(out.useInv), missing: flatMap(out.missing) }
}

function replayPlan(r, arrs, target, count) {
  const n = r.sId.length, steps = new Array(n)
  for (let i = 0; i < n; i++) steps[i] = { id: r.sId[i], recipe: arrs[r.sDep[i]][r.sRec[i]], times: r.sTimes[i] }
  return {
    ok: r.ok, target, wanted: count, yield: r.yield, steps,
    take: mapOfFlat(r.take), useInv: mapOfFlat(r.useInv), missing: mapOfFlat(r.missing),
    needsTable: r.needsTable, exhausted: r.exhausted
  }
}

function plan(opts) {
  const q = cacheQuery(opts, 'p', opts.count === undefined ? 1 : opts.count)
  if (!q) return planWithCtx(opts, createPlanContext(opts))
  const hit = cacheLookup(q, opts.recipesOf)
  if (hit) return replayPlan(hit.e.res, hit.arrs, q.target, q.n)
  const deps = makeDeps()
  const out = planWithCtx(opts, createPlanContext(opts, deps))
  if (deps.ok) { const res = recordPlan(out, deps); if (res) cacheStore(q, deps, res) }
  return out
}

// Largest count (1..max) the plan can do right now, 0 when not even one is possible. Feasibility only shrinks as count grows.
function maxFeasibleRaw(args, max, deps) {
  const ctx = createPlanContext(args, deps)
  if (!planWithCtx({ ...args, count: 1 }, ctx).ok) return 0
  let lo = 1, hi = Math.max(1, max)
  if (planWithCtx({ ...args, count: hi }, ctx).ok) return hi
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (planWithCtx({ ...args, count: mid }, ctx).ok) lo = mid; else hi = mid }
  return lo
}
function maxFeasible(args, max = 2304) {
  const q = cacheQuery(args, 'm', max)
  if (!q) return maxFeasibleRaw(args, max, null)
  const hit = cacheLookup(q, args.recipesOf)
  if (hit) return hit.e.res
  const deps = makeDeps()
  const out = maxFeasibleRaw(args, max, deps)
  cacheStore(q, deps, out)
  return out
}

const tally = (m, nameOf) => [...m.entries()].filter(([, n]) => n > 0).map(([id, n]) => `${n} ${String(nameOf(id)).replace(/_/g, ' ')}`)

module.exports = { plan, maxFeasible, tally }
