// brain/skillcontract/craftplan: "can this item be made from what is in the bag?", answered before any walking, placing or clicking (issue #443).
// Pure: it takes the recipes and the bag as data. It mirrors what autopilot/skills.js S.craft does (every recipe for the item, ingredients made first, planks from logs ...)
// but only COUNTS: an exhaustive search over the same recipe list, so it can only say "impossible" when no recipe path exists. When it cannot tell (too many nodes) it says so
// (`unknown: true`) and the caller must let the skill run: a wrong "no" would stop the bot from playing, a wrong "yes" only costs the work the skill would have done anyway.
'use strict'

const MAX_DEPTH = 4          // the same depth S.craft recurses to
const MAX_NODES = 4000       // search budget; past it the answer is "unknown"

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

  // take(inv, name, n, depth, stack) -> { ok, inv (the ledger after), missing, table, used }. inv is copied on write: a failed branch leaves the caller's ledger alone.
  // used = how many units of what the bag really holds this attempt spends: of two equally short attempts the one that uses what is in the bag is the one worth reporting.
  const COMMON = /^(cobblestone|oak_)/
  function take(inv, name, n, depth, stack) {
    if (over) return { ok: true, inv, missing: [], table: false, used: 0 }
    if (++nodes > MAX_NODES) { over = true; return { ok: true, inv, missing: [], table: false, used: 0 } }
    const hold = inv[name] || 0
    if (hold >= n) return { ok: true, inv: { ...inv, [name]: hold - n }, missing: [], table: false, used: n }
    const short = n - hold
    const base = { ...inv, [name]: 0 }
    // an item already being made higher up (iron_ingot <- iron_block <- 9 iron_ingot) is a loop, not a source: it counts as short, and the attempt that needs it is the worst one
    if (stack.has(name)) return { ok: false, inv, missing: [{ name, count: short, loop: true }], table: false, used: hold }
    const rs = depth >= MAX_DEPTH ? [] : (recipesOf(name) || []).filter(r => allowTable || !r.requiresTable)
    if (!rs.length) return { ok: false, inv, missing: [{ name, count: short }], table: false, used: hold }
    let best = null
    for (const r of rs) {
      const per = Math.max(1, r.result && r.result.count || 1), times = Math.ceil(short / per)
      let cur = base, miss = [], needTable = !!r.requiresTable, ok = true, used = hold
      stack.add(name)
      for (const ing of r.ingredients) {
        const sub = take(cur, ing.name, ing.count * times, depth + 1, stack)
        cur = sub.inv; used += sub.used
        if (!sub.ok) { ok = false; miss = miss.concat(sub.missing) }
        if (sub.table) needTable = true
      }
      stack.delete(name)
      if (miss.some(m => m.loop && m.name === name)) continue            // this way needs the item itself: not a way to make it
      if (ok) { cur = { ...cur, [name]: (cur[name] || 0) + times * per - short }; return { ok: true, inv: cur, missing: [], table: needTable, used } }
      const total = miss.reduce((x, m) => x + m.count, 0), common = miss.some(m => COMMON.test(m.name)) ? 1 : 0
      if (!best || total < best.total || (total === best.total && (used > best.used || (used === best.used && common > best.common)))) best = { total, miss, table: needTable, used, common }
    }
    // every way to make it needs the thing itself (a compress/decompress loop), or there was none: then the item is the raw material that is short
    if (!best) return { ok: false, inv, missing: [{ name, count: short }], table: false, used: hold }
    return { ok: false, inv, missing: best.miss, table: best.table, used: best.used }
  }

  const stack = new Set()
  let res = take({ ...have }, item, count, 0, stack)
  let needsTable = !!res.table
  // a recipe that needs a table, and no table at hand: the table is one more thing to make (4 planks); the plan asks for it once
  if (res.ok && needsTable && !tableOk) {
    const t = take(res.inv, 'crafting_table', 1, 1, new Set())
    if (!t.ok) res = { ok: false, inv: res.inv, missing: t.missing, table: true }
  }
  if (!res.ok && !over) {
    const merged = {}
    for (const m of res.missing) { const nm = !(have[m.name] > 0) && /_(log|stem)$/.test(m.name) ? 'log' : m.name; merged[nm] = (merged[nm] || 0) + m.count }
    return { ok: false, missing: Object.entries(merged).map(([name, c]) => ({ name, count: c })), needsTable, nodes }
  }
  return { ok: true, unknown: over || undefined, missing: [], needsTable, nodes }
}

module.exports = { planCraft, MAX_DEPTH, MAX_NODES }
