'use strict'
// Adversarial parity, cache-invalidation and caller-mutation tests for the cross-call caches in brain/crafting/{names,planner,chests}.js
// and brain/skillcontract/craftplan.js.
//
// Two oracles:
//   1. the stock modules of origin/main 81e2c86 (before the caches), loaded straight from git (`git show`); those tests skip when the
//      commit is not in the local history;
//   2. the optimized modules themselves on a forced cache miss (a fresh recipesOf wrapper / a fresh Set / a fresh create()), which
//      always runs.
// Every comparison is field by field: key order of the result objects, Map insertion order, recipe object identity, item key order.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const { execFileSync } = require('node:child_process')
const { Vec3 } = require('vec3')
const mcData = require('minecraft-data')('1.21.6')
const { Recipe } = require('prismarine-recipe')(mcData)
const { withPlankVariants } = require('../brain/autopilot/plankvariants')

const names = require('../brain/crafting/names')
const planner = require('../brain/crafting/planner')
const chestsMod = require('../brain/crafting/chests')
const { planCraft } = require('../brain/skillcontract/craftplan')

const ROOT = path.join(__dirname, '..')
const BASE = '81e2c86'
function loadAt(rel) {
  let src
  try { src = execFileSync('git', ['show', `${BASE}:${rel}`], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) } catch { return null }
  const file = path.join(ROOT, rel)
  const m = new Module(file + '#stock', module)
  m.filename = file
  m.paths = Module._nodeModulePaths(path.dirname(file))
  m._compile(src, file)
  return m.exports
}
const stock = {
  names: loadAt('brain/crafting/names.js'),
  planner: loadAt('brain/crafting/planner.js'),
  chests: loadAt('brain/crafting/chests.js'),
  craftplan: loadAt('brain/skillcontract/craftplan.js')
}
const noBase = (m) => m ? false : `stock ${BASE} not in git history`

function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296 } }
const pick = (r, a) => a[Math.floor(r() * a.length)]
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const idOf = (n) => mcData.itemsByName[n].id
const itemNames = new Set(mcData.itemsArray.map(i => i.name))
const blockNames = new Set(mcData.blocksArray.map(b => b.name))

// ======================================================================================================================= names
const QUERIES = [
  'torch', 'torches', 'glass', 'glass panes', 'galss', 'pikaxe', 'pickaxe', 'pick axe', 'pickaxes', 'stone pickaxes', 'planks', 'plank',
  'bed', 'beds', 'stairs', 'stair', 'crafting tabel', 'crafting table', 'table', 'workbench', 'work bench', 'cobble', 'not_an_item_xyz',
  'zzzq', 'ab', '', '   ', 'some glass panes please', 'a stack of sticks', 'the nearest chest', 'iron', 'iron ingots', 'leaves', 'leaf',
  'wolves', 'potatoes', 'berries', 'glow berries', 'oak', 'oak_log', 'OAK LOG', 'dark-oak planks', "jack o'lantern", 'jack o lantern',
  'diamond swrod', 'netherite_upgrade_smithing_template', 'smithing', 'boat', 'chest boat', 'redstone', 'redstone torch', 'sss', 's',
  'grass', 'tall grass', 'moss', 'mos', 'bucket of water', 'water bucket', 'lava', 'shulker', 'shulkerbox', 'goldn apple', 'gold'
]
const view = (r) => ({ keys: Object.keys(r), rank: r.rank, matches: r.matches, inside: r.inside })

test('names: optimized resolve equals stock on registry sets, every query, Set and array inputs, repeated calls', { skip: noBase(stock.names) }, () => {
  const itemArr = [...itemNames]
  for (const set of [itemNames, blockNames, itemArr]) {
    for (let round = 0; round < 3; round++) {          // round 0 plain scan, round 1 builds the index, round 2 uses it
      for (const q of QUERIES) {
        for (const fuzzy of [true, false]) {
          assert.deepStrictEqual(view(names.resolve(set, q, { fuzzy })), view(stock.names.resolve(set, q, { fuzzy })), `${q} fuzzy=${fuzzy} round ${round}`)
        }
      }
    }
  }
})

test('names: synthetic adversarial sets (long names, empty segments, plurals, typos) equal stock', { skip: noBase(stock.names) }, () => {
  const r = rng(7)
  const parts = ['glass', 'pane', 'panes', 'box', 'boxes', 'wolf', 'wolves', 'berry', 'berries', 'oak', 'log', 'logs', 'ss', 's', 'es', 'ies',
    'ves', 'oes', 'potato', 'potatoes', 'leaf', 'leaves', 'stair', 'stairs', 'bed', 'red', 'a', '', 'x9', 'moss', 'mos', 'tables', 'table']
  const long = Array.from({ length: 70 }, (_, i) => (i % 3 ? 'glass' : 'pane')).join('_')
  const long2 = Array.from({ length: 64 }, () => 'oak').join('_')
  for (let trial = 0; trial < 40; trial++) {
    const set = new Set([long, long2, 'a__b', '_x', 'y_', 'glass', 'glass_pane'])
    const n = 20 + Math.floor(r() * 200)
    for (let i = 0; i < n; i++) {
      const k = 1 + Math.floor(r() * 4)
      set.add(Array.from({ length: k }, () => pick(r, parts)).join('_'))
    }
    const qs = []
    for (let i = 0; i < 25; i++) qs.push(Array.from({ length: 1 + Math.floor(r() * 3) }, () => pick(r, parts)).join(' '))
    qs.push('glass pane glass', 'pane glass', 'oak oak oak', 'glas', 'glasss', 'panse', 'gls pane')
    for (let round = 0; round < 3; round++) {
      for (const q of qs) for (const fuzzy of [true, false]) {
        assert.deepStrictEqual(view(names.resolve(set, q, { fuzzy })), view(stock.names.resolve(set, q, { fuzzy })), `trial ${trial} ${q}`)
      }
    }
  }
})

test('names: Set / array changes between calls show up at once (same-size swaps, add, delete, clear, in-place array edits)', () => {
  const set = new Set(itemNames)
  const fresh = (q, o) => names.resolve(new Set(set), q, o)     // a new Set object always takes the plain-scan path
  const check = (q) => assert.deepStrictEqual(view(names.resolve(set, q)), view(fresh(q)), q)
  for (let i = 0; i < 3; i++) for (const q of ['glass', 'galss', 'planks', 'bed']) check(q)   // index built and used
  set.delete('glass'); set.add('glasz')                          // same size, different content
  for (const q of ['glass', 'galss', 'glasz', 'glass panes']) check(q)
  assert.equal(names.resolve(set, 'glass').matches.includes('glass'), false)
  set.add('glass')
  for (const q of ['glass', 'galss']) check(q)
  set.delete('oak_planks'); set.delete('glasz'); set.add('oak_planks')     // reordering only
  for (const q of ['planks', 'oak planks']) check(q)
  set.add('zz_unique_test_item')
  assert.deepStrictEqual(names.resolve(set, 'unique test item').matches, ['zz_unique_test_item'])
  set.clear()
  assert.deepStrictEqual(view(names.resolve(set, 'glass')), view(fresh('glass')))
  // arrays: same object edited in place
  const arr = ['oak_planks', 'spruce_planks', 'glass', 'glass_pane']
  const checkArr = (q) => assert.deepStrictEqual(view(names.resolve(arr, q)), view(names.resolve(arr.slice(), q)), `array ${q}`)
  for (let i = 0; i < 3; i++) { checkArr('planks'); checkArr('glass') }
  assert.deepStrictEqual(names.resolve(arr, 'planks').matches, ['oak_planks', 'spruce_planks'])
  arr[1] = 'birch_planks'                                         // same length, element replaced in place
  checkArr('planks'); checkArr('spruce planks')
  assert.deepStrictEqual(names.resolve(arr, 'planks').matches, ['oak_planks', 'birch_planks'])
  arr.push('acacia_planks', 'acacia_planks')                    // duplicates in an array, as new Set(names) dedupes them
  for (let i = 0; i < 3; i++) checkArr('planks')
  assert.deepStrictEqual(names.resolve(arr, 'planks').matches, ['oak_planks', 'birch_planks', 'acacia_planks'])
  arr.length = 0
  assert.deepStrictEqual(names.resolve(arr, 'planks').matches, [])
})

test('names: equal Sets share an index by content, and editing one of them never leaks into the others', () => {
  const s1 = new Set(itemNames), s2 = new Set(itemNames)
  for (let i = 0; i < 3; i++) for (const s of [s1, s2]) assert.deepStrictEqual(names.resolve(s, 'glass').matches, ['glass'])
  s1.delete('glass'); s1.add('glasz')
  const s3 = new Set(s1)                                  // same content as the edited s1, a new object
  for (let i = 0; i < 3; i++) {
    assert.deepStrictEqual(view(names.resolve(s1, 'glass')), view(names.resolve([...s1], 'glass', {})), 'edited set')
    assert.deepStrictEqual(names.resolve(s2, 'glass').matches, ['glass'], 'untouched twin')
    assert.deepStrictEqual(view(names.resolve(s3, 'glass')), view(names.resolve([...s1], 'glass', {})), 'copy of the edited set')
    assert.deepStrictEqual(view(names.resolve(new Set(itemNames), 'galss')), view(names.resolve(s2, 'galss')), 'fresh equal set')
  }
  assert.equal(names.resolve(s3, 'glass').matches.includes('glass'), false)
})

test('names: mutating returned arrays never changes a later answer', () => {
  for (let i = 0; i < 3; i++) names.resolve(itemNames, 'planks')
  const a = names.resolve(itemNames, 'planks')
  const want = JSON.stringify(a)
  a.matches.push('bogus'); a.matches.reverse(); a.inside.length = 0; a.rank = 99
  assert.equal(JSON.stringify(names.resolve(itemNames, 'planks')), want)
  const b = names.resolve(itemNames, 'galss')
  b.matches[0] = 'nope'
  assert.deepStrictEqual(names.resolve(itemNames, 'galss').matches, ['glass'])
})

// ======================================================================================================================= planner
const recipeMemo = new Map()
const recipesOf = (id) => {
  if (!recipeMemo.has(id)) recipeMemo.set(id, Recipe.find(id, null))
  return recipeMemo.get(id)
}
const planView = (p) => ({
  keys: Object.keys(p), ok: p.ok, target: p.target, wanted: p.wanted, yield: p.yield, needsTable: p.needsTable, exhausted: p.exhausted,
  steps: p.steps.map(s => ({ keys: Object.keys(s), id: s.id, times: s.times, recipe: s.recipe })),
  take: [...p.take], useInv: [...p.useInv], missing: [...p.missing]
})
// deepStrictEqual compares the recipe objects by structure; identity is checked separately
function samePlan(a, b, msg) {
  assert.deepStrictEqual(planView(a), planView(b), msg)
  for (let i = 0; i < a.steps.length; i++) assert.equal(a.steps[i].recipe, b.steps[i].recipe, `${msg}: step ${i} recipe identity`)
}
const INV = new Map([
  [idOf('stone_pickaxe'), 1], [idOf('cobblestone'), 128], [idOf('torch'), 48], [idOf('oak_log'), 12], [idOf('birch_planks'), 8],
  [idOf('stick'), 6], [idOf('coal'), 22], [idOf('raw_iron'), 14], [idOf('iron_ingot'), 5], [idOf('crafting_table'), 1]
])
const CHEST = new Map([[idOf('oak_log'), 128], [idOf('spruce_log'), 64], [idOf('cobblestone'), 512], [idOf('iron_ingot'), 24], [idOf('sand'), 128], [idOf('white_wool'), 12], [idOf('redstone'), 40]])
const TARGETS = ['torch', 'stone_pickaxe', 'iron_pickaxe', 'chest', 'ladder', 'bookshelf', 'enchanting_table', 'red_bed', 'piston', 'barrel',
  'glass_pane', 'iron_block', 'iron_ingot', 'stick', 'oak_planks', 'crafting_table', 'furnace', 'shield', 'white_bed', 'oak_door', 'diamond_block']

test('planner: plan / maxFeasible equal stock on hits and misses across targets, bags, depths, budgets and forbidden lists', { skip: noBase(stock.planner) }, () => {
  const r = rng(11)
  const bags = [new Map(), INV, [[idOf('oak_log'), 3]], null]
  for (const t of TARGETS) {
    for (const inv of bags) {
      for (const [count, extra] of [[1, {}], [4, {}], [64, {}], [3, { maxDepth: 1 }], [5, { budget: 3 }], [2, { forbidden: ['stick'] }], [1, { budget: 0 }]]) {
        const args = { registry: mcData, recipesOf, target: idOf(t), count, inventory: inv, chests: inv === INV ? CHEST : new Map(), ...extra }
        const want = stock.planner.plan(args)
        for (let k = 0; k < 2; k++) samePlan(planner.plan(args), want, `${t} x${count} ${JSON.stringify(extra)} call ${k}`)
      }
      const margs = { registry: mcData, recipesOf, target: idOf(t), inventory: inv, chests: inv === INV ? CHEST : new Map() }
      const max = 1 + Math.floor(r() * 300)
      for (let k = 0; k < 2; k++) assert.equal(planner.maxFeasible(margs, max), stock.planner.maxFeasible(margs, max), `max ${t} ${max}`)
    }
  }
  // random bags
  const pool = ['oak_log', 'spruce_log', 'oak_planks', 'stick', 'cobblestone', 'iron_ingot', 'coal', 'charcoal', 'string', 'white_wool', 'red_dye', 'leather', 'paper', 'redstone', 'sand']
  for (let trial = 0; trial < 60; trial++) {
    const inv = new Map(), ch = new Map()
    for (let i = 0; i < 5; i++) inv.set(idOf(pick(r, pool)), Math.floor(r() * 20))
    for (let i = 0; i < 5; i++) ch.set(idOf(pick(r, pool)), Math.floor(r() * 40))
    const args = { registry: mcData, recipesOf, target: idOf(pick(r, TARGETS)), count: 1 + Math.floor(r() * 9), inventory: inv, chests: ch }
    const want = stock.planner.plan(args)
    for (let k = 0; k < 2; k++) samePlan(planner.plan(args), want, `random ${trial}`)
    assert.equal(planner.maxFeasible(args, 50), stock.planner.maxFeasible(args, 50))
  }
})

test('planner: a hit equals a forced miss (fresh recipesOf wrapper), and the cache really is used', () => {
  let calls = 0
  const counted = (id) => { calls++; return recipesOf(id) }
  for (const t of TARGETS) {
    const args = { registry: mcData, recipesOf: counted, target: idOf(t), count: 3, inventory: INV, chests: CHEST }
    const first = planner.plan(args)
    const second = planner.plan(args)
    samePlan(second, first, t)
    samePlan(second, planner.plan({ ...args, recipesOf: (id) => recipesOf(id) }), `${t} vs fresh wrapper`)
  }
  // the hit path re-validates through recipesOf (once per recipe list read) and does not search again
  const args = { registry: mcData, recipesOf: counted, target: idOf('red_bed'), count: 1, inventory: new Map(), chests: new Map() }
  planner.plan(args)
  calls = 0
  planner.plan(args)
  const hitCalls = calls
  calls = 0
  planner.plan({ ...args, recipesOf: (id) => counted(id) })
  assert.ok(hitCalls > 0 && hitCalls <= calls, `hit re-validates every recipe list it depends on (${hitCalls} vs ${calls})`)
})

test('planner: recipes changed in place, swapped, or answered by another function are seen at once', { skip: noBase(stock.planner) }, () => {
  // a private recipe store the test edits between calls
  const store = new Map()
  const mine = (id) => { if (!store.has(id)) store.set(id, Recipe.find(id, null).slice()); return store.get(id) }
  const args = () => ({ registry: mcData, recipesOf: mine, target: idOf('torch'), count: 8, inventory: new Map([[idOf('oak_log'), 2], [idOf('coal'), 2]]), chests: new Map() })
  const same = (msg) => { const a = args(); samePlan(planner.plan(a), stock.planner.plan(a), msg); assert.equal(planner.maxFeasible(a, 64), stock.planner.maxFeasible(a, 64), msg) }
  same('initial'); same('initial hit')
  // 1. remove the coal recipe for torches (array edited in place)
  const torches = mine(idOf('torch'))
  const removed = torches.splice(torches.findIndex(x => x.delta.some(d => d.id === idOf('coal'))), 1)
  same('torch coal recipe removed'); same('again')
  torches.push(...removed)
  same('restored (order changed)')
  // 2. edit an ingredient count inside a recipe's delta
  const stickRecipes = mine(idOf('stick'))
  const oakStick = stickRecipes.find(x => x.delta.some(d => d.id === idOf('oak_planks')))
  const d = oakStick.delta.find(x => x.id === idOf('oak_planks'))
  d.count = -40
  same('oak stick needs 40 planks'); same('again')
  d.count = -2
  same('back to 2')
  // 3. result count edited in place
  const oakPl = mine(idOf('oak_planks'))[0]
  const oldRes = oakPl.result.count
  oakPl.result.count = 1
  same('oak planks yield 1')
  oakPl.result.count = oldRes
  // 4. requiresTable flipped in place on every torch recipe (needsTable must follow)
  const before = planner.plan(args()).needsTable
  for (const t of mine(idOf('torch'))) t.requiresTable = !t.requiresTable
  same('torch requiresTable flipped')
  assert.notEqual(planner.plan(args()).needsTable, before, 'needsTable follows the edited recipes')
  for (const t of mine(idOf('torch'))) t.requiresTable = !t.requiresTable
  // 5. whole list swapped for an empty one, then for equal-content copies (step recipes must be the NEW objects)
  store.set(idOf('stick'), [])
  same('no stick recipes')
  store.set(idOf('stick'), Recipe.find(idOf('stick'), null))
  same('fresh stick recipe objects')
  planner.plan(args())
  // every list replaced by equal-content clones (new recipe objects): a hit must hand out the NEW objects
  for (const [id, list] of store) store.set(id, list.map(x => Object.assign(Object.create(Object.getPrototypeOf(x)), x)))
  const p = planner.plan(args())
  assert.ok(p.steps.length > 0)
  for (const s of p.steps) assert.ok(mine(s.id).includes(s.recipe), 'step recipe comes from the current recipe arrays')
  same('cloned recipe objects')
  // 6. a different recipesOf (no torch recipes at all) never shares the cache
  const none = (id) => id === idOf('torch') ? [] : mine(id)
  const a2 = { ...args(), recipesOf: none }
  samePlan(planner.plan(a2), stock.planner.plan(a2), 'other function')
  assert.equal(planner.plan(a2).ok, false)
  assert.equal(planner.plan(args()).ok, true)
  // 7. a recipesOf whose answer flips with outside state, same function object
  let toggle = false
  const dyn = (id) => toggle && id === idOf('stick') ? [] : recipesOf(id)
  const a3 = { registry: mcData, recipesOf: dyn, target: idOf('stick'), count: 4, inventory: new Map([[idOf('oak_planks'), 2]]), chests: new Map() }
  assert.equal(planner.plan(a3).ok, true); assert.equal(planner.plan(a3).ok, true)
  toggle = true
  samePlan(planner.plan(a3), stock.planner.plan(a3), 'toggled'); assert.equal(planner.plan(a3).ok, false)
  toggle = false
  assert.equal(planner.plan(a3).ok, true)
})

test('planner: caller mutation of inputs between calls and of returned Maps / steps never leaks into a later answer', { skip: noBase(stock.planner) }, () => {
  const inv = new Map([[idOf('oak_log'), 3], [idOf('coal'), 4]])
  const ch = new Map([[idOf('cobblestone'), 20]])
  const forbidden = ['lava_bucket']
  const args = { registry: mcData, recipesOf, target: idOf('stone_pickaxe'), count: 2, inventory: inv, chests: ch, forbidden }
  const check = (msg) => { samePlan(planner.plan(args), stock.planner.plan(args), msg); assert.equal(planner.maxFeasible(args, 9), stock.planner.maxFeasible(args, 9), msg) }
  check('a'); check('a hit')
  inv.set(idOf('oak_log'), 0); check('logs gone')
  inv.delete(idOf('oak_log')); check('logs key deleted')
  inv.set(idOf('oak_log'), 3); check('logs back (new insertion order)')
  ch.set(idOf('cobblestone'), 2); check('chest cobble 2')
  ch.set(idOf('cobblestone'), 20); check('chest cobble 20')
  forbidden.push('stick'); check('sticks forbidden (array edited in place)')
  forbidden.length = 1; check('sticks allowed again')
  // returned objects
  const p = planner.plan(args)
  const want = planView(planner.plan({ ...args, recipesOf: (id) => recipesOf(id) }))
  p.take.set(999, 1); p.take.clear(); p.useInv.set(idOf('oak_log'), 1e6); p.missing.set(idOf('diamond'), 5)
  p.steps.push({ id: 1, recipe: null, times: 1 }); if (p.steps[0]) p.steps[0].times = 999
  p.ok = !p.ok; p.yield = -1
  assert.deepStrictEqual(planView(planner.plan(args)), want)
  // chestAllowed: never cached, a callback that changes its mind is honoured
  let allow = true
  const ca = { ...args, chestAllowed: () => allow }
  samePlan(planner.plan(ca), stock.planner.plan(ca), 'chestAllowed on')
  allow = false
  samePlan(planner.plan(ca), stock.planner.plan(ca), 'chestAllowed off')
  // inventories given as arrays of pairs, edited in place
  const pairs = [[idOf('oak_log'), 3]]
  const pa = { ...args, inventory: pairs }
  samePlan(planner.plan(pa), stock.planner.plan(pa), 'pairs'); samePlan(planner.plan(pa), stock.planner.plan(pa), 'pairs hit')
  pairs[0][1] = 0
  samePlan(planner.plan(pa), stock.planner.plan(pa), 'pairs edited')
  // registry: another registry object never shares the cache
  const reg2 = { ...mcData }
  samePlan(planner.plan({ ...args, registry: reg2 }), stock.planner.plan({ ...args, registry: reg2 }), 'registry copy')
})

test('planner: a recipesOf that answers one id with different arrays inside one plan is never cached', { skip: noBase(stock.planner) }, () => {
  // oak_log is asked twice per plan: once by the "is planks <- log a decompress?" check, once when logs have to be crafted.
  // The second answer changes between calls (logs from dirt, or no recipe), the first never does.
  const log = idOf('oak_log'), dirt = idOf('dirt')
  const fromDirt = [{ result: { id: log, count: 1 }, delta: [{ id: dirt, count: -1 }, { id: log, count: 1 }], requiresTable: false }]
  let calls = 0, epoch = 0
  const fn = (id) => id !== log ? recipesOf(id) : (calls++ === 0 ? [] : (epoch ? fromDirt : []))
  const args = { registry: mcData, recipesOf: fn, target: idOf('stick'), count: 4, inventory: new Map([[dirt, 10]]), chests: new Map() }
  for (const e of [0, 1, 0, 1]) {
    epoch = e
    calls = 0; const got = planner.plan(args)
    calls = 0; const want = stock.planner.plan(args)
    samePlan(got, want, `epoch ${e}`)
    calls = 0; const gotMax = planner.maxFeasible(args, 20)
    calls = 0; assert.equal(gotMax, stock.planner.maxFeasible(args, 20), `max epoch ${e}`)
  }
})

// ======================================================================================================================= chests
function chestPair(dir, opts = {}) {
  const ovA = path.join(dir, 'overlay-a.json'), ovB = path.join(dir, 'overlay-b.json')
  const overlay = opts.overlay || {}
  fs.writeFileSync(ovA, JSON.stringify(overlay)); fs.writeFileSync(ovB, JSON.stringify(overlay))
  const reserved = opts.reserved || new Set()
  const output = opts.output || ['bucket', 'lava_bucket']
  const mk = (mod, ov) => mod.create({
    dir, overlayFile: ov, now: () => 5000,
    furnaceConfig: { stations: [{ units: [{ fuel: [20, 64, 0], input: [23, 64, 0], output: [26, 64, 0] }] }] },
    rules: { neverTakeItems: ['lava_bucket'], furnaceChestRules: { fuel: 'all', input: 'all', output }, reserved: () => reserved }
  })
  return { a: mk(chestsMod, ovA), b: stock.chests ? mk(stock.chests, ovB) : null, reserved, output }
}
const entView = (list) => list.map(e => ({ keys: Object.keys(e), key: e.key, vec: e.pos instanceof Vec3, pos: [e.pos.x, e.pos.y, e.pos.z], items: Object.entries(e.items), at: e.at }))
const routeView = (route) => route.map(x => ({ keys: Object.keys(x), key: x.key, pos: [x.pos.x, x.pos.y, x.pos.z], take: [...x.take] }))
const TAKE = new Map([[idOf('cobblestone'), 150], [idOf('oak_log'), 40], [idOf('iron_ingot'), 10], [idOf('glass'), 5]])
function sameChests(p, msg, from = new Vec3(0, 64, 0)) {
  const la = p.a.entries(), lb = p.b.entries()
  assert.deepStrictEqual(entView(la), entView(lb), `${msg}: entries`)
  assert.deepStrictEqual([...p.a.totals(la, mcData)], [...p.b.totals(lb, mcData)], `${msg}: totals`)
  const skip = new Set(la.length ? [la[0].key] : [])
  assert.deepStrictEqual([...p.a.totals(la, mcData, skip)], [...p.b.totals(lb, mcData, skip)], `${msg}: totals skip`)
  assert.deepStrictEqual(routeView(p.a.assign(la, mcData, TAKE, from)), routeView(p.b.assign(lb, mcData, TAKE, from)), `${msg}: assign`)
  assert.deepStrictEqual(routeView(p.a.assign(la, mcData, TAKE, from, skip)), routeView(p.b.assign(lb, mcData, TAKE, from, skip)), `${msg}: assign skip`)
  return la
}
// an index whose JSON text has the same length for every `v` in 10..99
function indexText(v, n = 12, extra = {}) {
  const idx = {}
  for (let i = 0; i < n; i++) {
    const x = (i % 6) * 3, z = Math.floor(i / 6) * 3
    const items = { cobblestone: v, oak_log: 10 + ((v + i) % 90), glass: i % 2 ? 64 : 10, ...(i === 1 ? { lava_bucket: 1 } : {}) }
    idx[`${x},64,${z}`] = { at: 100, items }
    idx[`${x + 1},64,${z}`] = { at: 100, items: i % 3 ? items : { ...items, glass: 11 } }
  }
  Object.assign(idx, extra)
  return JSON.stringify(idx)
}
function countReads(file, fn) {
  const orig = fs.readFileSync
  let n = 0
  fs.readFileSync = function (f, ...rest) { if (path.resolve(String(f)) === path.resolve(file)) n++; return orig.call(this, f, ...rest) }
  try { fn() } finally { fs.readFileSync = orig }
  return n
}

test('chests: rapid same-size and different-size rewrites of chest-index.json show up on the very next call', { skip: noBase(stock.chests) }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chest-parity-'))
  try {
    const idxFile = path.join(dir, 'chest-index.json')
    fs.writeFileSync(idxFile, indexText(10))
    const p = chestPair(dir, { overlay: { '0,64,0': { at: 200, items: { glass: 3 } }, '3,64,0': { gone: true, at: 200 } } })
    const len0 = indexText(10).length
    // back-to-back rewrites, several inside one file-system timestamp tick, all the same length
    for (let v = 11; v < 60; v++) {
      assert.equal(indexText(v).length, len0)
      fs.writeFileSync(idxFile, indexText(v))
      const la = sameChests(p, `rapid v=${v}`)
      assert.equal(la.find(e => e.key === '6,64,0').items.cobblestone, v, `rapid v=${v} sees the new file`)
    }
    // tight loop: write, read, write again at once. Back-to-back writes often share every stat field (same tick, same size, same
    // inode), which is exactly what the racy-file guard is for.
    for (let v = 10; v < 90; v++) {
      fs.writeFileSync(idxFile, indexText(v))
      assert.equal(p.a.entries().find(e => e.key === '6,64,0').items.cobblestone, v, `tight loop v=${v}`)
    }
    // settle: later calls are served from the cache, and a same-size edit still shows up
    sleep(120)
    sameChests(p, 'settled first read')
    assert.equal(countReads(idxFile, () => { p.a.entries(); p.a.entries(); p.a.entries() }), 0, 'settled file is not read again')
    fs.writeFileSync(idxFile, indexText(77))
    assert.equal(p.a.entries().find(e => e.key === '6,64,0').items.cobblestone, 77, 'same-size edit after settling')
    sameChests(p, 'after same-size edit')
    sleep(120); p.a.entries()
    fs.writeFileSync(idxFile, indexText(77, 12, { '40,64,40': { at: 1, items: { diamond: 2 } } }))   // different size, a chest added
    sameChests(p, 'chest added')
    assert.ok(p.a.entries().some(e => e.key === '40,64,40'))
    sleep(120); p.a.entries()
    fs.writeFileSync(idxFile, indexText(77, 6))                                                       // chests removed
    sameChests(p, 'chests removed')
    // same content, then touch: mtime set back to the cached value after a same-size content change (ctime still moves)
    // both versions carry the same whole-second mtime, so only ctime tells them apart
    const T = 1700000000
    fs.utimesSync(idxFile, T, T)
    sleep(120); p.a.entries(); p.a.entries()
    fs.writeFileSync(idxFile, indexText(88, 6))
    fs.utimesSync(idxFile, T, T)
    assert.equal(fs.statSync(idxFile).size, indexText(77, 6).length)
    assert.equal(p.a.entries().find(e => e.key === '6,64,0').items.cobblestone, 88, 'content changed, mtime set back')
    sameChests(p, 'content changed, mtime restored')
    // deleted file, then created again
    fs.rmSync(idxFile)
    sameChests(p, 'index deleted')
    fs.writeFileSync(idxFile, indexText(12))
    sameChests(p, 'index re-created')
    // broken JSON (a half-written file) then fixed
    fs.writeFileSync(idxFile, '{"0,64,0": {"items": {"glass"')
    sameChests(p, 'broken json')
    fs.writeFileSync(idxFile, indexText(13))
    sameChests(p, 'fixed json')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('chests: overlay observe/gone, reserved() and furnace rules changing between calls, nested item values', { skip: noBase(stock.chests) }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chest-parity-'))
  try {
    const idxFile = path.join(dir, 'chest-index.json')
    fs.writeFileSync(idxFile, indexText(30))
    sleep(120)
    const p = chestPair(dir)
    sameChests(p, 'start'); sameChests(p, 'start cached')
    for (const c of [p.a, p.b]) c.observe('6,64,0', { cobblestone: 1, glass: 5 })
    sameChests(p, 'observed')
    for (const c of [p.a, p.b]) c.gone('9,64,0')
    sameChests(p, 'gone')
    for (const c of [p.a, p.b]) c.observe('50,64,50', { iron_ingot: 7 })
    sameChests(p, 'observed a new chest')
    // the items object handed to observe() is kept by reference, as before: a later edit to it shows up in both
    const seen = { oak_log: 3 }
    for (const c of [p.a, p.b]) c.observe('12,64,0', seen)
    sameChests(p, 'observe by reference')
    seen.oak_log = 64; seen.glass = 1
    sameChests(p, 'observed object edited later')
    // overlay.json edited on disk: read once at create() in stock, so not seen until a new instance; same here
    fs.writeFileSync(path.join(dir, 'overlay-a.json'), JSON.stringify({ '0,64,0': { gone: true, at: 9e9 } }))
    fs.writeFileSync(path.join(dir, 'overlay-b.json'), JSON.stringify({ '0,64,0': { gone: true, at: 9e9 } }))
    sameChests(p, 'overlay file edited externally')
    // reserved set and furnace output rules edited live
    p.reserved.add('6,64,0'); sameChests(p, 'reserved add')
    p.reserved.delete('6,64,0'); p.reserved.add('7,64,0'); sameChests(p, 'reserved swap')
    p.output.push('glass'); sameChests(p, 'output rule edited', new Vec3(26, 64, 0))
    // a furnace-station chest in the index
    sleep(60)
    fs.writeFileSync(idxFile, indexText(31, 12, { '27,64,0': { at: 1, items: { glass: 9, bucket: 2, lava_bucket: 1 } }, '23,64,0': { at: 1, items: { cobblestone: 64 } } }))
    sameChests(p, 'station chests')
    // nested (non-number) item values: never cached, still equal to stock
    sleep(60)
    fs.writeFileSync(idxFile, JSON.stringify({ '0,64,0': { at: 1, items: { glass: { n: 1 } } }, '1,64,0': { at: 1, items: { glass: { n: 1 } } } }))
    sleep(120)
    const l1 = p.a.entries()
    assert.deepStrictEqual(entView(l1), entView(p.b.entries()))
    l1[0].items.glass.n = 99
    assert.equal(p.a.entries()[0].items.glass.n, 1, 'nested values are never shared between calls')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('chests: mutating returned entries, positions, item objects and lists never corrupts the cache', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chest-parity-'))
  try {
    fs.writeFileSync(path.join(dir, 'chest-index.json'), indexText(40))
    sleep(120)
    const c = chestsMod.create({ dir, overlayFile: path.join(dir, 'ov.json') })
    const fresh = () => chestsMod.create({ dir, overlayFile: path.join(dir, 'ov.json') }).entries()
    const want = entView(fresh())
    c.entries()
    const l = c.entries()
    assert.deepStrictEqual(entView(l), want)
    l[0].items.cobblestone = 0; delete l[0].items.oak_log; l[0].items.zzz = 1
    l[1].pos.x = 999; l[1].pos = new Vec3(1, 2, 3); l[2].key = 'bogus'; l[2].at = -1
    l.pop(); l.reverse()
    assert.deepStrictEqual(entView(c.entries()), want)
    const r = c.assign(c.entries(), mcData, TAKE, new Vec3(0, 64, 0))
    r[0].take.clear()
    assert.deepStrictEqual(routeView(c.assign(c.entries(), mcData, TAKE, new Vec3(0, 64, 0))), routeView(chestsMod.create({ dir, overlayFile: path.join(dir, 'ov.json') }).assign(fresh(), mcData, TAKE, new Vec3(0, 64, 0))))
    // two entries() results never share objects
    const x = c.entries(), y = c.entries()
    assert.notEqual(x[0], y[0]); assert.notEqual(x[0].items, y[0].items); assert.notEqual(x[0].pos, y[0].pos)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('chests: odd entries handed to totals / assign behave as stock (missing items, string counts, zero counts)', { skip: noBase(stock.chests) }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chest-parity-'))
  try {
    fs.writeFileSync(path.join(dir, 'chest-index.json'), '{}')
    const p = chestPair(dir)
    const list = [
      { key: '0,64,0', pos: new Vec3(0, 64, 0), items: { cobblestone: '5', oak_log: 0, iron_ingot: -3 }, at: 1 },
      { key: '2,64,0', pos: new Vec3(2, 64, 0), items: undefined, at: 1 },
      { key: '4,64,0', pos: new Vec3(4, 64, 0), items: Object.create({ cobblestone: 64 }), at: 1 },
      { key: '6,64,0', pos: new Vec3(6, 64, 0), items: { cobblestone: 64, oak_log: 64 }, at: 1 },
      { key: '8,64,0', pos: new Vec3(8, 64, 0), items: { cobblestone: 64, oak_log: 64 }, at: 1 }
    ]
    Object.defineProperty(list[3].items, 'iron_ingot', { value: 50, enumerable: false })
    for (const from of [new Vec3(0, 64, 0), new Vec3(9, 64, 0), new Vec3(5, 64, 0)]) {
      assert.deepStrictEqual(routeView(p.a.assign(list, mcData, TAKE, from)), routeView(p.b.assign(list, mcData, TAKE, from)))
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// ======================================================================================================================= craftplan
const nameMemo = new Map()
function nameRecipes(name) {
  if (nameMemo.has(name)) return nameMemo.get(name)
  const item = mcData.itemsByName[name]
  const raw = item ? withPlankVariants(Recipe.find(item.id, null), item, mcData, Recipe) : []
  const out = raw.map(r => ({
    result: { count: r.result.count },
    requiresTable: !!r.requiresTable,
    ingredients: r.delta.filter(d => d.count < 0).map(d => ({ name: mcData.items[d.id].name, count: -d.count }))
  }))
  nameMemo.set(name, out)
  return out
}
const cpView = (r) => ({ keys: Object.keys(r), ...r, missing: r.missing.map(m => ({ keys: Object.keys(m), ...m })) })
const SHORT = { cobblestone: 2, iron_ingot: 1, coal: 2, dirt: 64, string: 1, sand: 16, redstone: 1, leather: 1, paper: 2, white_wool: 2 }
const FULL = { cobblestone: 128, oak_log: 12, birch_planks: 8, stick: 6, coal: 22, iron_ingot: 5, crafting_table: 1, stone_pickaxe: 1 }
const CP_ITEMS = ['wooden_pickaxe', 'stone_pickaxe', 'iron_pickaxe', 'crafting_table', 'ladder', 'torch', 'chest', 'barrel', 'shield', 'bookshelf',
  'piston', 'white_bed', 'furnace', 'iron_sword', 'oak_door', 'iron_block', 'diamond_pickaxe', 'not_an_item', 'beacon', 'hopper', 'stick']

test('craftplan: planCraft equals stock on hits and misses across items, bags, table flags', { skip: noBase(stock.craftplan) }, () => {
  const r = rng(5)
  const bags = [{}, SHORT, FULL, { oak_planks: 5, stick: 2 }, { stripped_spruce_log: 1 }, Object.assign(Object.create(null), { oak_log: 2 })]
  for (const item of CP_ITEMS) for (const have of bags) for (const [tableOk, allowTable] of [[false, true], [true, true], [false, false], ['yes', 1]]) {
    for (const count of [1, 3, 64]) {
      const args = { item, count, have, recipesOf: nameRecipes, tableOk, allowTable }
      const want = cpView(stock.craftplan.planCraft(args))
      for (let k = 0; k < 2; k++) assert.deepStrictEqual(cpView(planCraft(args)), want, `${item} x${count} ${JSON.stringify(have)} ${tableOk}/${allowTable} call ${k}`)
    }
  }
  const pool = ['oak_log', 'spruce_log', 'oak_planks', 'stick', 'cobblestone', 'iron_ingot', 'coal', 'string', 'white_wool', 'leather', 'paper', 'redstone', 'iron_block']
  for (let trial = 0; trial < 80; trial++) {
    const have = {}
    for (let i = 0; i < 6; i++) have[pick(r, pool)] = Math.floor(r() * 12)
    const args = { item: pick(r, CP_ITEMS), count: 1 + Math.floor(r() * 5), have, recipesOf: nameRecipes, tableOk: r() < 0.5 }
    const want = cpView(stock.craftplan.planCraft(args))
    for (let k = 0; k < 2; k++) assert.deepStrictEqual(cpView(planCraft(args)), want, `random ${trial}`)
  }
})

test('craftplan: bag edits, recipe edits in place, another recipesOf, and mutating the returned result', { skip: noBase(stock.craftplan) }, () => {
  const store = new Map()
  const mine = (name) => { if (!store.has(name)) store.set(name, JSON.parse(JSON.stringify(nameRecipes(name)))); return store.get(name) }
  const have = { cobblestone: 3, oak_log: 1 }
  const args = { item: 'stone_pickaxe', count: 1, have, recipesOf: mine }
  const same = (msg) => assert.deepStrictEqual(cpView(planCraft(args)), cpView(stock.craftplan.planCraft(args)), msg)
  same('a'); same('a hit')
  have.oak_log = 0; same('no logs')
  delete have.oak_log; same('key deleted')
  have.oak_planks = 2; same('planks added')
  have.oak_planks = 3; same('three planks')
  // recipe data edited in place
  const sp = mine('stone_pickaxe')
  const withTable = { ...args, tableOk: true }
  const sameT = (msg) => assert.deepStrictEqual(cpView(planCraft(withTable)), cpView(stock.craftplan.planCraft(withTable)), msg)
  sameT('table at hand'); sameT('table at hand, hit')
  const okBefore = planCraft(withTable).ok
  for (const r of sp) for (const ing of r.ingredients) if (ing.name === 'stick') ing.count = 50
  same('pickaxe needs 50 sticks'); sameT('pickaxe needs 50 sticks, table at hand')
  assert.equal(okBefore, true)
  assert.equal(planCraft(withTable).ok, false, 'ingredient count edit changes the answer')
  for (const r of sp) for (const ing of r.ingredients) if (ing.name === 'stick') ing.count = 2
  same('back to 2 sticks')
  sp[0].ingredients[0].count = 1; same('cheaper pickaxe')
  sp[0].requiresTable = false; same('no table'); sp[0].requiresTable = true
  mine('stick')[0].result.count = 1; same('one stick per craft')
  mine('stick').length = 0; same('no stick recipes')
  store.set('stick', null); same('null answer')
  store.delete('stick'); same('fresh copies')
  // another function
  const other = (name) => name === 'stone_pickaxe' ? [] : mine(name)
  assert.deepStrictEqual(cpView(planCraft({ ...args, recipesOf: other })), cpView(stock.craftplan.planCraft({ ...args, recipesOf: other })))
  same('back to mine')
  // returned result mutated
  const res = planCraft(args)
  const want = JSON.stringify(cpView(planCraft({ ...args, recipesOf: (n) => mine(n) })))
  res.ok = !res.ok; res.missing.push({ name: 'x', count: 1 }); if (res.missing[0]) res.missing[0].count = 999; res.needsTable = 'no'
  assert.equal(JSON.stringify(cpView(planCraft(args))), want)
  // the object a MISS returns is not the one kept in the cache
  const missArgs = { item: 'iron_pickaxe', count: 1, have: { iron_ingot: 1, zz_unique_bag_marker: 1 }, recipesOf: mine }
  const wantMiss = JSON.stringify(cpView(stock.craftplan.planCraft(missArgs)))
  const first = planCraft(missArgs)
  first.ok = 'x'; first.missing.length = 0; first.needsTable = 7
  assert.equal(JSON.stringify(cpView(planCraft(missArgs))), wantMiss)
  // A recipesOf that answers one name with two different arrays inside one search is never cached: the top-level answer for the
  // item only gates "has a recipe", the second one drives the search, and here the second one changes between calls.
  let calls = 0, epoch = 0
  const sticks = mine('stick').length ? mine('stick') : nameRecipes('stick')
  const unstable = (name) => name !== 'stick' ? nameRecipes(name) : (calls++ === 0 ? sticks : (epoch ? sticks.slice() : []))
  const u = { item: 'stick', count: 4, have: { oak_planks: 2 }, recipesOf: unstable }
  for (const e of [0, 1, 0, 1]) {
    epoch = e
    calls = 0; const got = cpView(planCraft(u))
    calls = 0; const want = cpView(stock.craftplan.planCraft(u))
    assert.deepStrictEqual(got, want, `unstable answers, epoch ${e}`)
  }
})

test('craftplan: node-budget overflow ("unknown") and no-recipe answers equal stock and a forced miss', { skip: noBase(stock.craftplan) }, () => {
  // a deep recipe chain that blows the node budget
  const deep = (name) => {
    const m = /^n(\d+)$/.exec(name)
    if (!m) return []
    const k = +m[1]
    return k > 30 ? [] : Array.from({ length: 6 }, (_, i) => ({ result: { count: 1 }, requiresTable: false, ingredients: [{ name: `n${k + 1}`, count: 1 }, { name: `x${i}`, count: 1 }] }))
  }
  for (const item of ['n0', 'n3', 'zzz']) {
    const args = { item, count: 2, have: {}, recipesOf: deep }
    const want = cpView(stock.craftplan.planCraft(args))
    assert.deepStrictEqual(cpView(planCraft(args)), want)
    assert.deepStrictEqual(cpView(planCraft(args)), want)
    assert.deepStrictEqual(cpView(planCraft({ ...args, recipesOf: (n) => deep(n) })), want)
  }
})
