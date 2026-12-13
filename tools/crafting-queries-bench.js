#!/usr/bin/env node
// Reproducible offline benchmark & exact-parity checker for crafting name resolution,
// recipe planning / maxFeasible, chest index/totals/assign, and recipe-book matching.
'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { performance } = require('node:perf_hooks')
const { Vec3 } = require('vec3')
const mcData = require('minecraft-data')('1.21.6')
const { Recipe } = require('prismarine-recipe')(mcData)
const names = require('../brain/crafting/names')
const planner = require('../brain/crafting/planner')
const chestsMod = require('../brain/crafting/chests')
const { createRecipeBook } = require('../brain/crafting/recipebook')

const idOf = (n) => mcData.itemsByName[n].id
const itemNames = new Set(mcData.itemsArray.map(i => i.name))

const recipeCache = new Map()
const recipesOf = (id) => {
  if (!recipeCache.has(id)) recipeCache.set(id, Recipe.find(id, null))
  return recipeCache.get(id)
}

function sha(obj) {
  return createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 16)
}

function serMap(m) {
  return [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
}

function serPlan(p) {
  return {
    ok: p.ok, target: p.target, wanted: p.wanted, yield: p.yield,
    needsTable: p.needsTable, exhausted: p.exhausted,
    steps: p.steps.map(s => [s.id, s.times, s.recipe.result.id, s.recipe.result.count, s.recipe.delta.filter(d => d.count < 0).map(d => [d.id, d.count])]),
    take: serMap(p.take), useInv: serMap(p.useInv), missing: serMap(p.missing)
  }
}

function timeMedian(fn, warmup = 3, rounds = 9, inner = 1) {
  for (let i = 0; i < warmup; i++) fn()
  const samples = []
  let last
  for (let r = 0; r < rounds; r++) {
    const t0 = performance.now()
    for (let k = 0; k < inner; k++) last = fn()
    samples.push((performance.now() - t0) / inner)
  }
  samples.sort((a, b) => a - b)
  return { ms: samples[samples.length >> 1], last }
}

function buildFixtures() {
  const invMap = new Map([
    [idOf('stone_pickaxe'), 1], [idOf('iron_pickaxe'), 1], [idOf('cobblestone'), 128],
    [idOf('torch'), 48], [idOf('bread'), 24], [idOf('oak_log'), 12], [idOf('birch_planks'), 8],
    [idOf('stick'), 6], [idOf('coal'), 22], [idOf('raw_iron'), 14], [idOf('iron_ingot'), 5],
    [idOf('dirt'), 64], [idOf('ladder'), 12], [idOf('crafting_table'), 1], [idOf('furnace'), 1]
  ])
  const chestMap = new Map([
    [idOf('oak_log'), 128], [idOf('spruce_log'), 64], [idOf('cobblestone'), 512],
    [idOf('coal'), 96], [idOf('iron_ingot'), 24], [idOf('stick'), 32],
    [idOf('sand'), 128], [idOf('glass'), 64], [idOf('white_wool'), 12],
    [idOf('redstone'), 40], [idOf('gold_ingot'), 12], [idOf('diamond'), 2]
  ])

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'craft-bench-'))
  const idx = {}
  for (let i = 0; i < 60; i++) {
    const x = (i % 10) * 3, z = Math.floor(i / 10) * 3
    const items = {
      cobblestone: 64 + (i % 4) * 32,
      oak_log: 16 + (i % 3) * 16,
      iron_ingot: i % 5 === 0 ? 16 : 0,
      coal: 24 + (i % 2) * 16,
      dirt: 64,
      oak_planks: 32,
      stick: 16,
      sand: 64,
      ...(i === 2 ? { lava_bucket: 2, bucket: 4 } : {})
    }
    for (const k of Object.keys(items)) if (!items[k]) delete items[k]
    idx[`${x},64,${z}`] = { at: 1000, items }
    idx[`${x + 1},64,${z}`] = { at: 1000, items }
  }
  fs.writeFileSync(path.join(tmp, 'chest-index.json'), JSON.stringify(idx))
  const overlayFile = path.join(tmp, 'overlay.json')
  fs.writeFileSync(overlayFile, JSON.stringify({
    '0,64,0': { at: 2000, items: { cobblestone: 128, oak_log: 48, iron_ingot: 20 } },
    '3,64,0': { gone: true, at: 2000 }
  }))
  const furnaceConfig = {
    stations: [{
      units: [
        { fuel: [6, 64, 0], input: [9, 64, 0], output: [12, 64, 0] },
        { fuel: [15, 64, 0], input: [18, 64, 0], output: [21, 64, 0] }
      ]
    }]
  }
  const reservedSet = new Set(['24,64,0', '27,64,0'])
  const chests = chestsMod.create({
    dir: tmp,
    overlayFile,
    furnaceConfig,
    rules: {
      neverTakeItems: ['lava_bucket'],
      furnaceChestRules: { fuel: 'all', input: 'all', output: ['bucket', 'lava_bucket'] },
      reserved: () => reservedSet
    }
  })

  // Recipe book (~1000 displays)
  const rbMap = new Map()
  let did = 1
  for (const it of mcData.itemsArray) {
    const rs = Recipe.find(it.id, null)
    for (const r of rs.slice(0, 2)) {
      const ings = r.delta.filter(d => d.count < 0).map(d => ({ type: 'item', data: d.id }))
      const shaped = !!r.inShape
      rbMap.set(did++, {
        type: shaped ? 'crafting_shaped' : 'crafting_shapeless',
        data: {
          result: { type: 'item', data: it.id },
          width: shaped ? Math.max(...r.inShape.map(x => x.length)) : undefined,
          height: shaped ? r.inShape.length : undefined,
          ingredients: ings
        }
      })
    }
  }
  // Add a tag-based display too
  rbMap.set(did++, {
    type: 'crafting_shaped',
    data: {
      result: { type: 'item', data: idOf('stick') },
      width: 1, height: 2,
      ingredients: [{ type: 'tag', data: 'minecraft:planks' }, { type: 'tag', data: 'minecraft:planks' }]
    }
  })
  const book = createRecipeBook({ _recipeBook: rbMap })
  const sampleRecipes = ['torch', 'stone_pickaxe', 'iron_pickaxe', 'chest', 'oak_planks', 'stick', 'ladder', 'furnace', 'crafting_table', 'glass_pane', 'bookshelf', 'piston']
    .map(n => recipesOf(idOf(n))[0])

  return { tmp, invMap, chestMap, chests, book, sampleRecipes }
}

function main() {
  const f = buildFixtures()
  try {
    const nameQueries = [
      ['torch', {}], ['glass', {}], ['glass panes', {}], ['torches', {}],
      ['planks', {}], ['pickaxe', {}], ['bed', {}], ['stairs', {}],
      ['galss', {}], ['pikaxe', {}], ['crafting tabel', {}], ['not_an_item_xyz', {}],
      ['stone pickaxes', { fuzzy: false }]
    ]
    const rNames = timeMedian(() => nameQueries.map(([q, o]) => names.resolve(itemNames, q, o)), 3, 9, 2)

    const planCases = [
      ['torch', 32], ['stone_pickaxe', 2], ['iron_pickaxe', 2], ['chest', 4],
      ['ladder', 18], ['bookshelf', 3], ['enchanting_table', 1], ['red_bed', 1],
      ['piston', 4], ['barrel', 4], ['glass_pane', 16]
    ]
    const empty = new Map()
    const rPlan = timeMedian(() => {
      const out = []
      for (const [n, c] of planCases) out.push(serPlan(planner.plan({ registry: mcData, recipesOf, target: idOf(n), count: c, inventory: f.invMap, chests: f.chestMap })))
      for (const n of ['stone_pickaxe', 'chest', 'piston', 'ladder', 'red_bed']) out.push(serPlan(planner.plan({ registry: mcData, recipesOf, target: idOf(n), count: 1, inventory: empty, chests: empty })))
      return out
    }, 3, 9, 2)

    const maxCases = [['torch', 256], ['chest', 64], ['stone_pickaxe', 20], ['piston', 16], ['bookshelf', 16], ['glass_pane', 200]]
    const rMax = timeMedian(() => maxCases.map(([n, c]) => planner.maxFeasible({ registry: mcData, recipesOf, target: idOf(n), inventory: f.invMap, chests: f.chestMap }, c)), 3, 9, 2)

    const decideCases = [['bed', 1], ['pickaxe', 2], ['door', 4], ['planks', 64]]
    const rDecide = timeMedian(() => {
      const out = []
      for (const [q, cnt] of decideCases) {
        const res = names.resolve(itemNames, q)
        const craftable = res.matches.filter(n => recipesOf(idOf(n)).length)
        for (const n of craftable) {
          const id = idOf(n)
          const p = planner.plan({ registry: mcData, recipesOf, target: id, count: cnt, inventory: f.invMap, chests: f.chestMap })
          const max = p.ok ? cnt : planner.maxFeasible({ registry: mcData, recipesOf, target: id, inventory: f.invMap, chests: f.chestMap }, cnt)
          out.push([n, max, serPlan(p)])
        }
      }
      return out
    }, 2, 7, 1)

    const takeMap = new Map([[idOf('cobblestone'), 200], [idOf('oak_log'), 64], [idOf('iron_ingot'), 30], [idOf('coal'), 48]])
    const rChests = timeMedian(() => {
      const list = f.chests.entries()
      const totals = f.chests.totals(list, mcData)
      const route = f.chests.assign(list, mcData, takeMap, new Vec3(0, 64, 0))
      return {
        entries: list.map(e => [e.key, e.at, Object.entries(e.items).sort()]),
        totals: serMap(totals),
        route: route.map(r => [r.key, serMap(r.take)])
      }
    }, 3, 9, 3)

    const rBook = timeMedian(() => f.sampleRecipes.map(r => f.book.find(r)), 3, 9, 20)

    const rows = [
      ['names.resolve (13 queries)', rNames.ms, sha(rNames.last)],
      ['planner.plan (16 cases)', rPlan.ms, sha(rPlan.last)],
      ['planner.maxFeasible (6 cases)', rMax.ms, sha(rMax.last)],
      ['decide-sim (bed/pickaxe/door/planks)', rDecide.ms, sha(rDecide.last)],
      ['chests (entries+totals+assign, 60 dbl)', rChests.ms, sha(rChests.last)],
      ['recipebook.find (12 recipes / ~990)', rBook.ms, sha(rBook.last)]
    ]
    for (const [label, ms, digest] of rows) {
      console.log(`${label.padEnd(42)} ${ms.toFixed(3).padStart(8)} ms   sha=${digest}`)
    }
  } finally {
    fs.rmSync(f.tmp, { recursive: true, force: true })
  }
}

main()
