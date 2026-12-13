#!/usr/bin/env node
// Reproducible offline benchmark & exact-parity checker for brain/skillcontract/craftplan.js.
'use strict'
const { createHash } = require('node:crypto')
const { performance } = require('node:perf_hooks')
const mcData = require('minecraft-data')('1.21.6')
const { Recipe } = require('prismarine-recipe')(mcData)
const { withPlankVariants } = require('../brain/autopilot/plankvariants')
const { planCraft } = require('../brain/skillcontract/craftplan')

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

function sha(obj) {
  return createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 16)
}

function normRes(r) {
  return { ok: r.ok, unknown: !!r.unknown, noRecipe: !!r.noRecipe, needsTable: r.needsTable, missing: r.missing }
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

const fullBag = {
  stone_pickaxe: 1, iron_pickaxe: 1, wooden_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1,
  cobblestone: 128, cobbled_deepslate: 64, torch: 48, bread: 24, cooked_beef: 16,
  oak_log: 12, birch_planks: 8, stick: 6, coal: 22, raw_iron: 14, iron_ingot: 5,
  dirt: 64, gravel: 32, andesite: 45, diorite: 20, granite: 18, ladder: 12,
  crafting_table: 1, furnace: 1, wheat_seeds: 24, oak_sapling: 8, rotten_flesh: 11, bone: 7
}

const shortBag = {
  cobblestone: 2, iron_ingot: 1, coal: 2, dirt: 64, gravel: 32, andesite: 45,
  diorite: 20, granite: 18, rotten_flesh: 11, bone: 7, wheat_seeds: 24, string: 1,
  sand: 16, redstone: 1, leather: 1, paper: 2, white_wool: 2
}

const ordinaryCases = [
  ['wooden_pickaxe', 1, {}, false, true],
  ['wooden_pickaxe', 1, shortBag, false, true],
  ['wooden_pickaxe', 1, { oak_planks: 5, stick: 2 }, false, true],
  ['wooden_pickaxe', 1, { oak_planks: 7, stick: 2 }, false, true],
  ['stone_pickaxe', 1, {}, false, true],
  ['stone_pickaxe', 1, shortBag, false, true],
  ['stone_pickaxe', 1, { cobblestone: 3 }, true, true],
  ['stone_pickaxe', 1, fullBag, false, true],
  ['iron_pickaxe', 1, shortBag, false, true],
  ['iron_pickaxe', 1, fullBag, false, true],
  ['crafting_table', 1, {}, false, true],
  ['crafting_table', 1, { stripped_spruce_log: 1 }, false, true],
  ['ladder', 6, shortBag, false, true],
  ['ladder', 12, fullBag, false, true],
  ['torch', 16, shortBag, false, true],
  ['torch', 32, fullBag, false, true],
  ['chest', 2, shortBag, false, true],
  ['chest', 2, fullBag, false, true],
  ['barrel', 2, shortBag, false, true],
  ['shield', 1, shortBag, false, true],
  ['shield', 1, fullBag, false, true],
  ['bookshelf', 1, shortBag, false, true],
  ['piston', 1, shortBag, false, true],
  ['white_bed', 1, shortBag, false, true],
  ['furnace', 1, shortBag, false, true],
  ['iron_sword', 1, shortBag, false, true],
  ['stone_axe', 1, shortBag, false, true],
  ['stone_shovel', 1, shortBag, false, true],
  ['wooden_hoe', 1, shortBag, false, true],
  ['oak_door', 3, shortBag, false, true],
]

// Warm recipeMemo outside timed loop
for (const it of mcData.itemsArray) recipesOf(it.name)

const rOrd = timeMedian(() => ordinaryCases.map(([item, count, have, tableOk, allowTable]) => normRes(planCraft({ item, count, have, recipesOf, tableOk, allowTable }))), 3, 9, 2)

const woodenCases = [
  ['wooden_pickaxe', 1, shortBag],
  ['wooden_axe', 1, shortBag],
  ['wooden_shovel', 1, shortBag],
  ['wooden_hoe', 1, shortBag],
  ['wooden_sword', 1, shortBag],
  ['stone_pickaxe', 1, shortBag],
  ['stone_axe', 1, shortBag],
  ['iron_pickaxe', 1, shortBag],
  ['white_bed', 1, shortBag],
  ['barrel', 1, shortBag],
]
const rShort = timeMedian(() => woodenCases.map(([item, count, have]) => normRes(planCraft({ item, count, have, recipesOf, tableOk: false }))), 3, 9, 2)

const rFull = timeMedian(() => [
  ['stone_pickaxe', 2], ['iron_pickaxe', 1], ['torch', 32], ['ladder', 12],
  ['chest', 4], ['furnace', 2], ['shield', 1], ['stone_sword', 1], ['stone_shovel', 1], ['stone_axe', 1]
].map(([item, count]) => normRes(planCraft({ item, count, have: fullBag, recipesOf, tableOk: false }))), 3, 9, 10)

console.log(`${'planCraft ordinary mix (30 cases)'.padEnd(42)} ${rOrd.ms.toFixed(3).padStart(8)} ms   sha=${sha(rOrd.last)}`)
console.log(`${'planCraft missing-wood tools (10 cases)'.padEnd(42)} ${rShort.ms.toFixed(3).padStart(8)} ms   sha=${sha(rShort.last)}`)
console.log(`${'planCraft feasible mining kit (10 cases)'.padEnd(42)} ${rFull.ms.toFixed(3).padStart(8)} ms   sha=${sha(rFull.last)}`)
