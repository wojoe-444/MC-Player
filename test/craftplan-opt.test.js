'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const mcData = require('minecraft-data')('1.21.6')
const { Recipe } = require('prismarine-recipe')(mcData)
const { withPlankVariants } = require('../brain/autopilot/plankvariants')
const { planCraft, MAX_DEPTH, MAX_NODES } = require('../brain/skillcontract/craftplan')

// Reference unoptimized implementation (exact original logic) for exhaustive parity checking.
function refPlanCraft({ item, count = 1, have = {}, recipesOf, tableOk = false, allowTable = true }) {
  let nodes = 0, over = false
  const topRecipes = recipesOf(item) || []
  if (!topRecipes.length) return { ok: false, missing: [{ name: item, count }], needsTable: false, noRecipe: true, nodes: 0 }
  const COMMON = /^(cobblestone|oak_)/
  function take(inv, name, n, depth, stack) {
    if (over) return { ok: true, inv, missing: [], table: false, used: 0 }
    if (++nodes > MAX_NODES) { over = true; return { ok: true, inv, missing: [], table: false, used: 0 } }
    const hold = inv[name] || 0
    if (hold >= n) return { ok: true, inv: { ...inv, [name]: hold - n }, missing: [], table: false, used: n }
    const short = n - hold
    const base = { ...inv, [name]: 0 }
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
      if (miss.some(m => m.loop && m.name === name)) continue
      if (ok) { cur = { ...cur, [name]: (cur[name] || 0) + times * per - short }; return { ok: true, inv: cur, missing: [], table: needTable, used } }
      const total = miss.reduce((x, m) => x + m.count, 0), common = miss.some(m => COMMON.test(m.name)) ? 1 : 0
      if (!best || total < best.total || (total === best.total && (used > best.used || (used === best.used && common > best.common)))) best = { total, miss, table: needTable, used, common }
    }
    if (!best) return { ok: false, inv, missing: [{ name, count: short }], table: false, used: hold }
    return { ok: false, inv, missing: best.miss, table: best.table, used: best.used }
  }
  let res = take({ ...have }, item, count, 0, new Set())
  let needsTable = !!res.table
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

const recipeMemo = new Map()
function recipesOf(name) {
  if (recipeMemo.has(name)) return recipeMemo.get(name)
  const item = mcData.itemsByName[name]
  const raw = item ? withPlankVariants(Recipe.find(item.id, null), item, mcData, Recipe) : []
  const out = raw.map(r => ({
    result: { count: r.result.count },
    requiresTable: !!r.requiresTable,
    ingredients: r.delta.filter(d => d.count < 0).map(d => ({ name: mcData.items[d.id].name, count: -d.count }))
  }))
  recipeMemo.set(name, out)
  return out
}

const stripNodes = (r) => ({ ok: r.ok, unknown: !!r.unknown, noRecipe: !!r.noRecipe, needsTable: r.needsTable, missing: r.missing })

test('craftplan: exact decision parity with reference across ordinary mining/crafting items and bags', () => {
  const items = [
    'wooden_pickaxe', 'wooden_axe', 'wooden_shovel', 'wooden_sword', 'wooden_hoe',
    'stone_pickaxe', 'stone_axe', 'stone_shovel', 'stone_sword', 'stone_hoe',
    'iron_pickaxe', 'iron_axe', 'iron_shovel', 'iron_sword', 'iron_hoe',
    'diamond_pickaxe', 'golden_pickaxe', 'crafting_table', 'furnace', 'chest', 'barrel',
    'ladder', 'torch', 'stick', 'oak_planks', 'spruce_planks', 'birch_planks',
    'shield', 'bow', 'bucket', 'shears', 'bookshelf', 'piston', 'white_bed', 'red_bed',
    'oak_door', 'oak_stairs', 'oak_slab', 'oak_fence', 'iron_block', 'iron_ingot',
    'gold_ingot', 'coal_block', 'coal', 'glass_pane', 'enchanting_table', 'anvil', 'hopper',
    'not_an_item_xyz'
  ]
  const bags = [
    {},
    { cobblestone: 2, iron_ingot: 1, coal: 2, white_wool: 2 },
    { oak_log: 1, cobblestone: 3, iron_ingot: 2, stick: 1 },
    { stripped_spruce_log: 2, cobblestone: 12, iron_ingot: 6, coal: 8, oak_planks: 3 },
    { oak_planks: 5, stick: 2 },
    { oak_planks: 7, stick: 2 },
    { iron_block: 1, stick: 2, oak_planks: 4 }
  ]
  for (const item of items) {
    for (const have of bags) {
      for (const tableOk of [false, true]) {
        for (const allowTable of [true, false]) {
          const ref = refPlanCraft({ item, count: 1, have, recipesOf, tableOk, allowTable })
          const opt = planCraft({ item, count: 1, have, recipesOf, tableOk, allowTable })
          assert.deepEqual(opt, ref, `mismatch for ${item} tableOk=${tableOk} allowTable=${allowTable} bag=${JSON.stringify(have)}`)
        }
      }
    }
  }
})

test('craftplan: ancestor-cycle results are never mis-memoized across different call stacks', () => {
  // Synthetic cycle: root -> [a, b]; b -> a (fails via loop when a is ancestor, succeeds/fails differently when a is not)
  const recs = {
    root: [
      { result: { count: 1 }, requiresTable: false, ingredients: [{ name: 'a', count: 1 }, { name: 'c', count: 1 }] },
      { result: { count: 1 }, requiresTable: false, ingredients: [{ name: 'b', count: 1 }, { name: 'd', count: 1 }] }
    ],
    a: [{ result: { count: 1 }, requiresTable: false, ingredients: [{ name: 'b', count: 1 }] }],
    b: [
      { result: { count: 1 }, requiresTable: false, ingredients: [{ name: 'a', count: 1 }] },
      { result: { count: 1 }, requiresTable: false, ingredients: [{ name: 'raw_b', count: 2 }] }
    ],
    c: [{ result: { count: 1 }, requiresTable: false, ingredients: [{ name: 'raw_c', count: 5 }] }],
    d: []
  }
  const r = (n) => recs[n] || []
  const ref = refPlanCraft({ item: 'root', count: 1, have: {}, recipesOf: r, tableOk: true })
  const opt = planCraft({ item: 'root', count: 1, have: {}, recipesOf: r, tableOk: true })
  assert.deepEqual(stripNodes(opt), stripNodes(ref))
})

test('craftplan: caller have object is never mutated, dynamic recipesOf is live, and runaway hits unknown', () => {
  const bag = { oak_log: 3, iron_ingot: 3 }
  const snap = { ...bag }
  const okRes = planCraft({ item: 'iron_pickaxe', count: 1, have: bag, recipesOf, tableOk: false })
  assert.equal(okRes.ok, true)
  assert.deepEqual(bag, snap, 'caller bag untouched')

  // Dynamic recipesOf change observed immediately (no cross-call cache)
  let enabled = true
  const dyn = (n) => enabled ? recipesOf(n) : []
  assert.equal(planCraft({ item: 'stick', count: 4, have: { oak_planks: 2 }, recipesOf: dyn, tableOk: true }).ok, true)
  enabled = false
  assert.equal(planCraft({ item: 'stick', count: 4, have: { oak_planks: 2 }, recipesOf: dyn, tableOk: true }).noRecipe, true)

  // Runaway tree still triggers unknown fail-open
  const loop = (n) => [{ result: { count: 1 }, requiresTable: false, ingredients: [{ name: n + 'a', count: 1 }, { name: n + 'b', count: 1 }, { name: n + 'c', count: 1 }, { name: n + 'd', count: 1 }, { name: n + 'e', count: 1 }, { name: n + 'f', count: 1 }, { name: n + 'g', count: 1 }, { name: n + 'h', count: 1 }, { name: n + 'i', count: 1 }] }]
  const run = planCraft({ item: 'x', count: 1, have: {}, recipesOf: (n) => n.length > 6 ? [] : loop(n), tableOk: true })
  assert.equal(run.ok, true)
  assert.equal(run.unknown, true)
})

test('memoized failures consume the same search budget as repeated branches', () => {
  const recipe = name => ({ ingredients: [{ name, count: 1 }] })
  const repeated = Array(2100).fill(recipe('sub'))
  const opts = { item: 'root', recipesOf: name => name === 'root' ? repeated : name === 'sub' ? [recipe('raw')] : [] }
  assert.deepEqual(planCraft(opts), refPlanCraft(opts))
  assert.equal(planCraft(opts).unknown, true)
})
