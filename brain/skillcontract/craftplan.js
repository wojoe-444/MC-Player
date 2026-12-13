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
function planCraft({ item, count = 1, have = {}, recipesOf, tableOk = false, allowTable = true }) {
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

  // Per-call filtered recipe list cache and stack-independent failed-subgoal memo (scoped to this planCraft call only).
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

  // take(name, n, depth, stack) -> { ok, missing, table, used, minLoop }.
  // On ok: true, `inv` holds the updated ledger. On ok: false, `inv` is rolled back to its entry state.
  // used = how many units of what the bag really holds this attempt spends: of two equally short attempts the one that uses what is in the bag is the one worth reporting.
  function take(name, n, depth, stack) {
    if (over) return { ok: true, missing: [], table: false, used: 0, minLoop: Infinity }
    if (++nodes > MAX_NODES) { over = true; return { ok: true, missing: [], table: false, used: 0, minLoop: Infinity } }
    const hold = inv[name] || 0
    if (hold >= n) {
      setInv(name, hold - n)
      return { ok: true, missing: [], table: false, used: n, minLoop: Infinity }
    }
    const short = n - hold
    // an item already being made higher up (iron_ingot <- iron_block <- 9 iron_ingot) is a loop, not a source: it counts as short, and the attempt that needs it is the worst one
    const loopDepth = stack.get(name)
    if (loopDepth !== undefined) return { ok: false, missing: [{ name, count: short, loop: true }], table: false, used: hold, minLoop: loopDepth }
    const rs = depth >= MAX_DEPTH ? [] : getRecipes(name)
    if (!rs.length) return { ok: false, missing: [{ name, count: short }], table: false, used: hold, minLoop: Infinity }

    const mKey = `${stateId}|${depth}|${n}|${name}`
    const cached = failMemo.get(mKey)
    if (cached !== undefined) return cached

    const entryMark = uLen
    if (hold > 0) setInv(name, 0)
    const baseMark = uLen
    const myDepth = stack.size + 1
    let best = null, minLoop = Infinity
    stack.set(name, myDepth)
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
        if (sub.minLoop < minLoop) minLoop = sub.minLoop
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
        return { ok: true, missing: [], table: needTable, used, minLoop: Infinity }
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
      ? { ok: false, missing: [{ name, count: short }], table: false, used: hold, minLoop: minLoop < myDepth ? minLoop : Infinity }
      : { ok: false, missing: best.miss, table: best.table, used: best.used, minLoop: minLoop < myDepth ? minLoop : Infinity }
    if (!over && minLoop >= myDepth) failMemo.set(mKey, out)
    return out
  }

  let res = take(item, count, 0, new Map())
  let needsTable = !!res.table
  // a recipe that needs a table, and no table at hand: the table is one more thing to make (4 planks); the plan asks for it once
  if (res.ok && needsTable && !tableOk) {
    const t = take('crafting_table', 1, 1, new Map())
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

module.exports = { planCraft, MAX_DEPTH, MAX_NODES }
