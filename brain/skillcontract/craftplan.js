// brain/skillcontract/craftplan: "can this item be made from what is in the bag?", answered before any walking, placing or clicking (issue #443).
// Pure: it takes the recipes and the bag as data. It mirrors what autopilot/skills.js S.craft does (every recipe for the item, ingredients made first, planks from logs ...)
// but only COUNTS: an exhaustive search over the same recipe list, so it can only say "impossible" when no recipe path exists. When it cannot tell (too many nodes) it says so
// (`unknown: true`) and the caller must let the skill run: a wrong "no" would stop the bot from playing, a wrong "yes" only costs the work the skill would have done anyway.
'use strict'

const MAX_DEPTH = 4          // the same depth S.craft recurses to
const MAX_NODES = 4000       // search budget; past it the answer is "unknown"
const COMMON = /^(cobblestone|oak_)/
const LOG_SUFFIX = /_(log|stem)$/

/**
 * @param {Object} o
 * @param {string} o.item                       item name to make
 * @param {number} o.count                      how many the bag must hold afterwards
 * @param {Object<string,number>} o.have        bag counts by item name (not changed)
 * @param {(name:string)=>Array<{result:{count:number}, ingredients:Array<{name:string,count:number}>, requiresTable:boolean}>} o.recipesOf  every recipe for an item name ([] = none / not craftable)
 * @param {boolean} [o.tableOk=false]           a crafting table is within reach or in the bag (a recipe that needs one is then free of that cost)
 * @param {boolean} [o.allowTable=true]         false = only recipes that need no table (S.craft `noTable`)
 * @returns {{ ok: boolean, unknown?: boolean, missing: Array<{name:string,count:number}>, needsTable: boolean, noRecipe?: boolean, nodes: number }}
 *   missing = what the bag lacks, as the raw things at the bottom of the tree (the most promising attempt), never an intermediate that the bag could make
 */
function planCraftRaw({ item, count = 1, have = {}, recipesOf, tableOk = false, allowTable = true }) {
  let nodes = 0, over = false
  const topRecipes = recipesOf(item) || []
  if (!topRecipes.length) return { ok: false, missing: [{ name: item, count }], needsTable: false, noRecipe: true, nodes: 0 }

  // Mutable inventory ledger with lightweight undo log + state-version tracking:
  // a failed branch rolls inv AND stateId back to the exact entry state without copying the full bag object.
  const inv = Object.assign(Object.create(null), have)
  const uKey = [], uVal = [], uState = []
  let uLen = 0, stateId = 0, nextStateId = 0
  const setInv = (k, v) => {
    const prev = inv[k]
    if (prev === v || (!prev && !v)) return
    uKey[uLen] = k; uVal[uLen] = prev; uState[uLen] = stateId; uLen++
    inv[k] = v
    stateId = ++nextStateId
  }
  const rollback = (mark) => {
    while (uLen > mark) {
      uLen--
      inv[uKey[uLen]] = uVal[uLen]
      stateId = uState[uLen]
    }
  }

  // Per-call filtered recipe list cache and path-specific failed-subgoal memo (scoped to this planCraft call only).
  const recCache = new Map()
  const getRecipes = (name) => {
    let rs = recCache.get(name)
    if (rs !== undefined) return rs
    const raw = recipesOf(name) || []
    rs = allowTable ? raw : raw.filter(r => !r.requiresTable)
    recCache.set(name, rs)
    return rs
  }
  const failMemo = new Map()

  // take(name, n, depth, stack) -> { ok, missing, table, used }.
  // On ok: true, `inv` holds the updated ledger. On ok: false, `inv` is rolled back to its entry state.
  // used = how many units of what the bag really holds this attempt spends: of two equally short attempts the one that uses what is in the bag is the one worth reporting.
  function take(name, n, depth, stack) {
    if (over) return { ok: true, missing: [], table: false, used: 0 }
    if (++nodes > MAX_NODES) { over = true; return { ok: true, missing: [], table: false, used: 0 } }
    const hold = inv[name] || 0
    if (hold >= n) {
      setInv(name, hold - n)
      return { ok: true, missing: [], table: false, used: n }
    }
    const short = n - hold
    // an item already being made higher up (iron_ingot <- iron_block <- 9 iron_ingot) is a loop, not a source: it counts as short, and the attempt that needs it is the worst one
    if (stack.has(name)) return { ok: false, missing: [{ name, count: short, loop: true }], table: false, used: hold }
    const rs = depth >= MAX_DEPTH ? [] : getRecipes(name)
    if (!rs.length) return { ok: false, missing: [{ name, count: short }], table: false, used: hold }

    // A path that did not encounter a loop can still loop under a different ancestor.
    const mKey = JSON.stringify([stateId, depth, n, name, ...stack.keys()])
    const cached = failMemo.get(mKey)
    if (cached && nodes + cached.cost <= MAX_NODES) {
      nodes += cached.cost // keep the same fail-open boundary as a full traversal
      return cached.out
    }
    const startNodes = nodes

    const entryMark = uLen
    if (hold > 0) setInv(name, 0)
    const baseMark = uLen
    let best = null
    stack.add(name)
    for (let ri = 0; ri < rs.length; ri++) {
      const r = rs[ri]
      const per = Math.max(1, r.result && r.result.count || 1), times = Math.ceil(short / per)
      const ings = r.ingredients
      const miss = []
      let needTable = !!r.requiresTable, ok = true, used = hold, selfLoop = false
      for (let ii = 0; ii < ings.length; ii++) {
        const ing = ings[ii]
        const sub = take(ing.name, ing.count * times, depth + 1, stack)
        used += sub.used
        if (!sub.ok) {
          ok = false
          const sm = sub.missing
          for (let j = 0; j < sm.length; j++) {
            const m = sm[j]
            if (m.loop && m.name === name) selfLoop = true
            miss.push(m)
          }
        }
        if (sub.table) needTable = true
      }
      if (selfLoop) { rollback(baseMark); continue }            // this way needs the item itself: not a way to make it
      if (ok) {
        stack.delete(name)
        const leftover = times * per - short
        if (leftover > 0) setInv(name, (inv[name] || 0) + leftover)
        return { ok: true, missing: [], table: needTable, used }
      }
      rollback(baseMark)
      let total = 0, common = 0
      for (let j = 0; j < miss.length; j++) {
        total += miss[j].count
        if (!common && COMMON.test(miss[j].name)) common = 1
      }
      if (!best || total < best.total || (total === best.total && (used > best.used || (used === best.used && common > best.common)))) best = { total, miss, table: needTable, used, common }
    }
    stack.delete(name)
    rollback(entryMark)
    // every way to make it needs the thing itself (a compress/decompress loop), or there was none: then the item is the raw material that is short
    const out = !best
      ? { ok: false, missing: [{ name, count: short }], table: false, used: hold }
      : { ok: false, missing: best.miss, table: best.table, used: best.used }
    if (!over) failMemo.set(mKey, { out, cost: nodes - startNodes })
    return out
  }

  let res = take(item, count, 0, new Set())
  let needsTable = !!res.table
  // a recipe that needs a table, and no table at hand: the table is one more thing to make (4 planks); the plan asks for it once
  if (res.ok && needsTable && !tableOk) {
    const t = take('crafting_table', 1, 1, new Set())
    if (!t.ok) res = { ok: false, missing: t.missing, table: true }
  }
  if (!res.ok && !over) {
    const merged = {}
    for (let i = 0; i < res.missing.length; i++) {
      const m = res.missing[i]
      const nm = !(have[m.name] > 0) && LOG_SUFFIX.test(m.name) ? 'log' : m.name
      merged[nm] = (merged[nm] || 0) + m.count
    }
    return { ok: false, missing: Object.entries(merged).map(([name, c]) => ({ name, count: c })), needsTable, nodes }
  }
  return { ok: true, unknown: over || undefined, missing: [], needsTable, nodes }
}

// ---------- cross-call result cache ----------
// The same "can I make this from my bag?" question is asked again and again (every tick of a skill contract, every retry). A
// cached answer is used only when every input it was computed from is unchanged, checked on each call:
//   - the very same recipesOf function (WeakMap key: a different callback never shares an entry),
//   - item, count, and the truthiness of tableOk / allowTable,
//   - the bag: its own enumerable keys and values, in order, primitives only (a plain object or a null-prototype one),
//   - every recipesOf(name) answer the search read: recipesOf is called again for each of them, in the order the search first
//     asked, and must match a fingerprint of everything the search reads from a recipe (result count as used, requiresTable,
//     every ingredient name and count). A list that was swapped, grown, shrunk or edited in place is a miss.
// A recipesOf that answers the same name with two different arrays inside one search, or odd data, is never cached.
// Every hit returns a new result object with new missing entries.
const RESULT_CACHE = new WeakMap()   // recipesOf -> Map(key -> entry[])
const CACHE_KEYS = 256, CACHE_PER_KEY = 4
const isPrim = (v) => v === undefined || (v !== null && typeof v !== 'object' && typeof v !== 'function')

function pushFingerprint(fp, r) {
  if (!r) { fp.push(-1); return true }                     // `recipesOf(name) || []`: every falsy answer means "none"
  if (!Array.isArray(r)) return false
  fp.push(r.length)
  for (let i = 0; i < r.length; i++) {
    const rec = r[i]
    if (!rec || typeof rec !== 'object' || !Array.isArray(rec.ingredients)) return false
    const per = Math.max(1, rec.result && rec.result.count || 1)
    const ings = rec.ingredients
    fp.push(per, !!rec.requiresTable, ings.length)
    for (let j = 0; j < ings.length; j++) {
      const ing = ings[j]
      if (!ing || !isPrim(ing.name) || !isPrim(ing.count)) return false
      fp.push(ing.name, ing.count)
    }
  }
  return true
}
function matchFingerprint(r, fp, p) {
  if (!r) return fp[p] === -1 ? p + 1 : -1
  if (!Array.isArray(r) || fp[p++] !== r.length) return -1
  for (let i = 0; i < r.length; i++) {
    const rec = r[i]
    if (!rec || typeof rec !== 'object' || !Array.isArray(rec.ingredients)) return -1
    const ings = rec.ingredients
    if (fp[p] !== Math.max(1, rec.result && rec.result.count || 1) || fp[p + 1] !== !!rec.requiresTable || fp[p + 2] !== ings.length) return -1
    p += 3
    for (let j = 0; j < ings.length; j++) {
      const ing = ings[j]
      if (!ing || fp[p] !== ing.name || fp[p + 1] !== ing.count) return -1
      p += 2
    }
  }
  return p
}

function snapBag(have) {
  if (have === null || typeof have !== 'object' || Array.isArray(have)) return null
  const proto = Object.getPrototypeOf(have)
  if (proto !== Object.prototype && proto !== null) return null
  if (Object.getOwnPropertySymbols(have).length) return null
  const keys = Object.keys(have), out = new Array(keys.length * 2)
  for (let i = 0; i < keys.length; i++) {
    const v = have[keys[i]]
    if (!isPrim(v)) return null
    out[2 * i] = keys[i]; out[2 * i + 1] = v
  }
  return out
}
function sameArr(a, b) {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}
const copyResult = (r) => {
  const out = { ...r }
  out.missing = r.missing.map(m => ({ ...m }))
  return out
}

function planCraft(o) {
  const { item, count = 1, have = {}, recipesOf, tableOk = false, allowTable = true } = o
  if (typeof recipesOf !== 'function' || typeof item !== 'string' || typeof count !== 'number') return planCraftRaw(o)
  const bag = snapBag(have)
  if (!bag) return planCraftRaw(o)
  let slot = RESULT_CACHE.get(recipesOf)
  if (!slot) RESULT_CACHE.set(recipesOf, (slot = new Map()))
  const key = item + '|' + count + '|' + (tableOk ? 1 : 0) + (allowTable ? 1 : 0)
  let list = slot.get(key)
  if (list) {
    for (let i = 0; i < list.length; i++) {
      const e = list[i]
      if (!sameArr(e.bag, bag)) continue
      const names = e.names, fp = e.fp
      let p = 0
      for (let j = 0; j < names.length && p >= 0; j++) p = matchFingerprint(recipesOf(names[j]), fp, p)
      if (p === fp.length) return copyResult(e.res)
      list.splice(i, 1)          // its recipes changed: it can never match again
      break
    }
  }
  // record every recipesOf answer the search reads
  const names = [], fp = [], seen = new Map()
  let stable = true
  const tracked = (name) => {
    const r = recipesOf(name)
    if (!stable) return r
    if (seen.has(name)) { if (seen.get(name) !== r) stable = false; return r }
    if (!isPrim(name) || !pushFingerprint(fp, r)) { stable = false; return r }
    seen.set(name, r); names.push(name)
    return r
  }
  const res = planCraftRaw({ item, count, have, recipesOf: tracked, tableOk, allowTable })
  if (stable) {
    if (!list) {
      if (slot.size >= CACHE_KEYS) slot.delete(slot.keys().next().value)
      slot.set(key, (list = []))
    }
    if (list.length >= CACHE_PER_KEY) list.shift()
    list.push({ bag, names, fp, res: copyResult(res) })
  }
  return res
}

module.exports = { planCraft, MAX_DEPTH, MAX_NODES }
