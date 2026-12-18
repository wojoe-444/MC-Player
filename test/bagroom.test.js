'use strict'
// brain/bagroom planCompactions / plan: the pure slot arithmetic of packing a bag (no world, no clicks). The physics lab
// (test/bagroom.physics.test.js) executes the same plans click by click on a real prismarine-windows inventory.
const test = require('node:test')
const assert = require('node:assert/strict')
const { planCompactions, plan, KEEP, COMPACT } = require('../brain/bagroom')
const { CHARCOAL_LOGS } = require('../brain/autopilot/timber')
const mcData = require('minecraft-data')('1.21.6')

const filler = (n) => Array.from({ length: n }, (_, i) => ({ name: 'filler_' + i, count: 1 }))
const stacks = (name, ...counts) => counts.map(count => ({ name, count }))
const full = (...parts) => { const inv = parts.flat(); return [...inv, ...filler(36 - inv.length)] }
const crafts = (r) => r.steps.filter(s => s.kind === 'craft')
const stackSize = (name) => (mcData.itemsByName[name] ? mcData.itemsByName[name].stackSize : 64)

test('the live bag: 176 clay_ball (64+64+48) in a full bag -> 44 clay, 3 slots -> 1, two crafting rounds, nothing left over', () => {
  const r = planCompactions(full(stacks('clay_ball', 64, 64, 48)), { reserved: {}, free: 0, stackSize })
  assert.deepEqual(crafts(r).map(s => [s.input, s.output, s.size, s.batches, s.made, s.left, s.slotsBefore, s.slotsAfter, s.gain]), [['clay_ball', 'clay', 2, 44, 44, 0, 3, 1, 2]])
  assert.equal(r.gain, 2)
  assert.equal(r.freeAfter, 2)
})

test('177 clay_ball (64+64+49) -> 44 clay + 1 clay_ball, +1; 65 (64+1) is skipped because it would free 0 slots', () => {
  const a = planCompactions(full(stacks('clay_ball', 64, 64, 49)), { reserved: {}, free: 0, stackSize })
  assert.deepEqual(crafts(a).map(s => [s.made, s.left, s.gain]), [[44, 1, 1]])
  const b = planCompactions(full(stacks('clay_ball', 64, 1)), { reserved: {}, free: 0, stackSize })
  assert.deepEqual(b.steps, [])
  assert.match(b.skipped[0].reason, /would free 0 slots \(2 -> 2\)/)
})

test('reserved.json amounts are never packed: 100 reserved of 176 -> nothing (it frees 0); 48 reserved -> 32 clay and the 48 stay', () => {
  const inv = full(stacks('clay_ball', 64, 64, 48))
  assert.deepEqual(crafts(planCompactions(inv, { reserved: { clay_ball: 100 }, free: 0, stackSize })), [])
  const r = crafts(planCompactions(inv, { reserved: { clay_ball: 48 }, free: 0, stackSize }))
  assert.deepEqual(r.map(s => [s.made, s.left, s.keep]), [[32, 48, 48]])
})

test('3x3 storage blocks need a table; coal keeps KEEP_COAL (16) plus its reserve, wheat keeps 16', () => {
  const inv = full(stacks('coal', 64, 64, 10))
  const no = planCompactions(inv, { reserved: {}, free: 0, stackSize })
  assert.deepEqual(crafts(no), [])
  assert.match(no.skipped.find(s => s.input === 'coal').reason, /crafting table/)
  const yes = crafts(planCompactions(inv, { reserved: {}, free: 0, stackSize, table: true }))
  assert.deepEqual(yes.map(s => [s.output, s.made, s.left, s.gain]), [['coal_block', 13, 21, 1]])
  const reserved = crafts(planCompactions(inv, { reserved: { coal: 30 }, free: 0, stackSize, table: true }))
  assert.ok(reserved.every(s => s.left >= 46), JSON.stringify(reserved))
  const wheat = crafts(planCompactions(full(stacks('wheat', 64, 64, 20)), { reserved: {}, free: 0, stackSize, table: true }))
  assert.deepEqual(wheat.map(s => [s.output, s.made, s.left]), [['hay_block', 14, 22]])
})

test('snowballs stack to 16: 4 slots of 16 -> 16 snow blocks in one slot (+3); a grid cell never holds more than a stack', () => {
  const r = crafts(planCompactions(full(stacks('snowball', 16, 16, 16, 16)), { reserved: {}, free: 0, stackSize }))
  assert.deepEqual(r.map(s => [s.output, s.made, s.left, s.slotsBefore, s.slotsAfter]), [['snow_block', 16, 0, 4, 1]])
})

test('partial stacks of one item are merged first (lossless): 253 cobblestone in 5 slots -> 4', () => {
  const r = planCompactions(full(stacks('cobblestone', 64, 64, 64, 60, 1)), { reserved: {}, free: 0, stackSize })
  assert.deepEqual(r.steps.map(s => [s.kind, s.name, s.slotsBefore, s.slotsAfter]), [['merge', 'cobblestone', 5, 4]])
  assert.equal(r.gain, 1)
  // a merge that frees nothing is not planned
  assert.deepEqual(planCompactions(full(stacks('cobblestone', 64, 40, 40)), { reserved: {}, free: 0, stackSize }).steps, [])
  // items with components (a renamed stack) are never merged
  assert.deepEqual(planCompactions(full([{ name: 'cobblestone', count: 10 }, { name: 'cobblestone', count: 10, nbt: { name: 'x' } }]), { reserved: {}, free: 0, stackSize }).steps, [])
})

test('the recipe table matches the real 1.21.6 recipes (prismarine-recipe): every input fills a 2x2 or 3x3 grid into one output', () => {
  const { Recipe } = require('prismarine-recipe')(mcData)
  for (const R of COMPACT) {
    const recipes = Recipe.find(mcData.itemsByName[R.output].id)
    const cells = (r) => (r.inShape ? r.inShape.flat().filter(c => c.id !== -1) : r.ingredients || [])
    const ok = recipes.some(r => cells(r).length === R.k && cells(r).every(c => c.id === mcData.itemsByName[R.input].id) && r.result.count === R.r &&
      (!r.inShape || (r.inShape.length === R.size && r.inShape[0].length === R.size)))
    assert.ok(ok, `${R.k} ${R.input} -> ${R.output}`)
  }
})

test('KEEP holds every overworld wood (Earth-map *_wood, stripped_*) and the nether stems; plan() never stashes them', () => {
  for (const wood of [...CHARCOAL_LOGS, 'crimson_stem', 'warped_hyphae', 'stripped_crimson_stem']) assert.ok(KEEP.test(wood), wood)
  assert.deepEqual(plan(CHARCOAL_LOGS.map(name => ({ name, count: 64 })), { reserved: {} }), [])
  assert.ok(!KEEP.test('cobblestone') && !KEEP.test('dirt') && !KEEP.test('mud'))
})
