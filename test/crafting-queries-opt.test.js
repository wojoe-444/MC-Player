'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')
const mcData = require('minecraft-data')('1.21.6')
const { Recipe } = require('prismarine-recipe')(mcData)
const names = require('../brain/crafting/names')
const planner = require('../brain/crafting/planner')
const chestsMod = require('../brain/crafting/chests')
const { createRecipeBook } = require('../brain/crafting/recipebook')

const idOf = (n) => mcData.itemsByName[n].id
const itemNames = new Set(mcData.itemsArray.map(i => i.name))

function refLev(a, b) {
  const m = a.length, n = b.length
  if (!m) return n
  if (!n) return m
  const d = Array.from({ length: m + 1 }, (_, i) => { const r = new Array(n + 1).fill(0); r[0] = i; return r })
  for (let j = 0; j <= n; j++) d[0][j] = j
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const c = a[i - 1] === b[j - 1] ? 0 : 1
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + c)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1)
    }
  }
  return d[m][n]
}

test('names: sameWord matches variants() across tricky plurals and registry tokens', () => {
  const words = [
    'glass', 'glas', 'glasses', 'box', 'boxes', 'torch', 'torches', 'berry', 'berries',
    'wolf', 'wolves', 'knive', 'knives', 'potato', 'potatoes', 'stick', 'sticks',
    'pickaxe', 'pickaxes', 'plank', 'planks', 'ss', 's', 'as', 'es', 'ies', 'ves', 'oes',
    'oak', 'birch', 'leaves', 'leaf', 'moss', 'mos', 'bushes', 'bush', 'stairs', 'stair'
  ]
  for (const a of words) {
    const va = names.variants(a)
    for (const b of words) {
      const expected = a === b || va.has(b) || names.variants(b).has(a)
      assert.equal(names.sameWord(a, b), expected, `sameWord(${a}, ${b})`)
    }
  }
})

test('names: lev matches reference OSA distance including transpositions and long strings', () => {
  const pairs = [
    ['', 'abc'], ['abc', ''], ['galss', 'glass'], ['pikaxe', 'pickaxe'],
    ['crafting_tabel', 'crafting_table'], ['abcdef', 'azced'],
    ['a'.repeat(70) + 'xy', 'a'.repeat(70) + 'yx']
  ]
  for (const [a, b] of pairs) {
    assert.equal(names.lev(a, b), refLev(a, b), `lev(${a}, ${b})`)
  }
})

test('names: resolve reflects dynamic name-set changes immediately (no stale cache)', () => {
  const dyn = new Set(['oak_planks', 'spruce_planks'])
  assert.deepEqual(names.resolve(dyn, 'planks').matches, ['oak_planks', 'spruce_planks'])
  dyn.add('birch_planks')
  assert.deepEqual(names.resolve(dyn, 'planks').matches, ['oak_planks', 'birch_planks', 'spruce_planks'])
  dyn.delete('oak_planks')
  assert.deepEqual(names.resolve(dyn, 'planks').matches, ['birch_planks', 'spruce_planks'])
})

test('planner: nested rollback never leaks failed candidate mutations and never mutates caller maps', () => {
  const rc = new Map()
  const recipesOf = (id) => { if (!rc.has(id)) rc.set(id, Recipe.find(id, null)); return rc.get(id) }
  const inv = new Map([[idOf('oak_log'), 1], [idOf('birch_planks'), 1], [idOf('cobblestone'), 2]])
  const chests = new Map([[idOf('spruce_log'), 1], [idOf('gold_block'), 2]])
  const invSnap = [...inv.entries()]
  const chestSnap = [...chests.entries()]

  const p = planner.plan({ registry: mcData, recipesOf, target: idOf('stone_pickaxe'), count: 1, inventory: inv, chests })
  assert.equal(p.ok, false)
  assert.deepEqual([...inv.entries()], invSnap, 'caller inventory map untouched')
  assert.deepEqual([...chests.entries()], chestSnap, 'caller chests map untouched')
  assert.equal(p.missing.get(idOf('cobblestone')), 1)

  // Now with sufficient cobblestone, must succeed cleanly with exact chest/inv accounting
  inv.set(idOf('cobblestone'), 3)
  const p2 = planner.plan({ registry: mcData, recipesOf, target: idOf('stone_pickaxe'), count: 1, inventory: inv, chests })
  assert.equal(p2.ok, true)
  assert.equal(p2.useInv.get(idOf('cobblestone')), 3)
  assert.equal(p2.take.size, 0, 'bag oak_log alone supplies sticks; no chest log taken')
})

test('planner: dynamic chestAllowed, custom forbidden, custom recipesOf, and budget exhaustion', () => {
  const rc = new Map()
  const recipesOf = (id) => { if (!rc.has(id)) rc.set(id, Recipe.find(id, null)); return rc.get(id) }
  const chests = new Map([[idOf('glass'), 12]])

  let allow = false
  const p1 = planner.plan({ registry: mcData, recipesOf, target: idOf('glass_pane'), count: 16, inventory: new Map(), chests, chestAllowed: () => allow })
  assert.equal(p1.ok, false)
  allow = true
  const p2 = planner.plan({ registry: mcData, recipesOf, target: idOf('glass_pane'), count: 16, inventory: new Map(), chests, chestAllowed: () => allow })
  assert.equal(p2.ok, true)

  // Custom forbidden blocks oak_planks for sticks, forcing birch_planks
  const p3 = planner.plan({
    registry: mcData, recipesOf, target: idOf('stick'), count: 4,
    inventory: new Map([[idOf('oak_planks'), 4], [idOf('birch_planks'), 4]]),
    chests: new Map(), forbidden: ['oak_planks']
  })
  assert.equal(p3.ok, true)
  assert.equal(p3.useInv.get(idOf('birch_planks')), 2)
  assert.equal(p3.useInv.get(idOf('oak_planks')), undefined)

  // Budget exhaustion
  const p4 = planner.plan({ registry: mcData, recipesOf, target: idOf('red_bed'), count: 1, inventory: new Map(), chests: new Map(), budget: 2 })
  assert.equal(p4.ok, false)
  assert.equal(p4.exhausted, true)
  assert.ok(p4.missing.size > 0)

  // Custom recipesOf changing between calls is observed immediately
  let toggle = false
  const dynRec = (id) => toggle && id === idOf('stick') ? [] : recipesOf(id)
  assert.equal(planner.plan({ registry: mcData, recipesOf: dynRec, target: idOf('stick'), count: 4, inventory: new Map([[idOf('oak_planks'), 2]]), chests: new Map() }).ok, true)
  toggle = true
  assert.equal(planner.plan({ registry: mcData, recipesOf: dynRec, target: idOf('stick'), count: 4, inventory: new Map([[idOf('oak_planks'), 2]]), chests: new Map() }).ok, false)
})

test('chests: live index updates, live reserved-set revocation, and empty double-chest edge case', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chests-opt-'))
  try {
    const idxFile = path.join(dir, 'chest-index.json')
    const overlayFile = path.join(dir, 'overlay.json')
    fs.writeFileSync(idxFile, JSON.stringify({
      '0,64,0': { items: { glass: 10 }, at: 1 },
      '1,64,0': { items: { glass: 10 }, at: 1 },
      '5,64,0': { items: {}, at: 1 },
      '6,64,0': { items: {}, at: 1 },
      '10,64,0': { items: { iron_ingot: 8 }, at: 1 }
    }))
    const reserved = new Set()
    const output = ['bucket']
    const chests = chestsMod.create({
      dir, overlayFile,
      furnaceConfig: { stations: [{ units: [{ fuel: [20, 64, 0], output: [25, 64, 0] }] }] },
      rules: { neverTakeItems: ['lava_bucket'], furnaceChestRules: { fuel: 'all', output }, reserved: () => reserved }
    })

    // Double chest deduped; empty adjacent chests both kept (matching Object.keys(e.items).length guard)
    const e1 = chests.entries()
    assert.equal(e1.length, 4)
    assert.equal(chests.totals(e1, mcData).get(idOf('iron_ingot')), 8)

    // Live reserved revocation takes effect immediately
    reserved.add('10,64,0')
    assert.equal(chests.totals(e1, mcData).get(idOf('iron_ingot')), undefined)
    assert.equal(chests.allowed(new Vec3(10, 64, 0), 'iron_ingot'), false)
    assert.deepEqual(chests.assign(e1, mcData, new Map([[idOf('iron_ingot'), 4]]), new Vec3(0, 64, 0)), [])

    // Live chest-index.json edit on disk takes effect immediately (no cross-tick disk cache)
    fs.writeFileSync(idxFile, JSON.stringify({
      '0,64,0': { items: { glass: 24 }, at: 2 }
    }))
    const e2 = chests.entries()
    assert.equal(e2.length, 1)
    assert.equal(chests.totals(e2, mcData).get(idOf('glass')), 24)

    // Furnace protection on adjacent half of double chest
    assert.equal(chests.allowed(new Vec3(21, 64, 0), 'coal'), false)
    assert.equal(chests.allowed(new Vec3(26, 64, 0), 'bucket'), false)
    assert.equal(chests.allowed(new Vec3(26, 64, 0), 'glass'), true)
    output.push('glass')
    assert.equal(chests.allowed(new Vec3(26, 64, 0), 'glass'), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('recipebook: packet updates and direct Map mutations stay visible', () => {
  const client = new EventEmitter()
  const bot = { _client: client }
  const book = createRecipeBook(bot)
  const stickRec = Recipe.find(idOf('stick'), null)[0]
  const plankId = stickRec.delta.find(d => d.count < 0).id

  assert.equal(book.find(stickRec), null)

  // Add tag display first (score 1) via packet
  client.emit('recipe_book_add', {
    replace: false,
    entries: [{
      recipe: {
        displayId: 10,
        display: {
          type: 'crafting_shaped',
          data: { result: { type: 'item', data: idOf('stick') }, width: 1, height: 2, ingredients: [{ type: 'tag', data: 'planks' }] }
        }
      }
    }]
  })
  assert.deepEqual(book.find(stickRec), { id: 10, shaped: true, width: 1, height: 2, score: 1 })

  // Direct map mutation adds exact-item display (score 2) — must win immediately
  bot._recipeBook.set(20, {
    type: 'crafting_shaped',
    data: { result: { type: 'item', data: idOf('stick') }, width: 1, height: 2, ingredients: [{ type: 'item', data: plankId }] }
  })
  assert.deepEqual(book.find(stickRec), { id: 20, shaped: true, width: 1, height: 2, score: 2 })

  const display = book.map.get(20).data
  display.ingredients[0].data = idOf('stone')
  assert.equal(book.find(stickRec).id, 10)
  display.ingredients[0].data = plankId
  display.result.data = idOf('stone')
  assert.equal(book.find(stickRec).id, 10)
  display.result.data = idOf('stick')
  assert.equal(book.find(stickRec).id, 20)
  assert.equal(book.map.set, Map.prototype.set)

  // Remove exact display via packet — falls back to tag display
  client.emit('recipe_book_remove', { recipeIds: [20] })
  assert.deepEqual(book.find(stickRec), { id: 10, shaped: true, width: 1, height: 2, score: 1 })

  // Direct clear removes everything
  bot._recipeBook.clear()
  assert.equal(book.find(stickRec), null)
})
