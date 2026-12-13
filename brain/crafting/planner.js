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
const WOOD_RANK_BY_REG = new WeakMap()

function getWoodRanks(registry) {
  let ranks = WOOD_RANK_BY_REG.get(registry)
  if (!ranks) {
    ranks = new Map()
    WOOD_RANK_BY_REG.set(registry, ranks)
  }
  return ranks
}

function createPlanContext(opts) {
  const { registry, recipesOf } = opts
  const idOf = (name) => registry.itemsByName[name] && registry.itemsByName[name].id
  const forbidden = new Set()
  const forbList = opts.forbidden || DEFAULT_FORBIDDEN
  for (let i = 0; i < forbList.length; i++) {
    const id = idOf(forbList[i])
    if (id != null) forbidden.add(id)
  }
  const woodRanks = getWoodRanks(registry)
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

function plan(opts) {
  return planWithCtx(opts, createPlanContext(opts))
}

// Largest count (1..max) the plan can do right now, 0 when not even one is possible. Feasibility only shrinks as count grows.
function maxFeasible(args, max = 2304) {
  const ctx = createPlanContext(args)
  if (!planWithCtx({ ...args, count: 1 }, ctx).ok) return 0
  let lo = 1, hi = Math.max(1, max)
  if (planWithCtx({ ...args, count: hi }, ctx).ok) return hi
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (planWithCtx({ ...args, count: mid }, ctx).ok) lo = mid; else hi = mid }
  return lo
}

const tally = (m, nameOf) => [...m.entries()].filter(([, n]) => n > 0).map(([id, n]) => `${n} ${String(nameOf(id)).replace(/_/g, ' ')}`)

module.exports = { plan, maxFeasible, tally }
