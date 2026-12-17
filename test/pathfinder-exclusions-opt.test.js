'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')

const VERSION = '1.21.6'
const registry = require('prismarine-registry')(VERSION)
const Chunk = require('prismarine-chunk')(registry)
const World = require('prismarine-world')(registry)
const mineflayerBlocks = require('mineflayer/lib/plugins/blocks')
const { Movements } = require('mineflayer-pathfinder')

const makeSkills = require('../brain/autopilot/skills')
const makeGoals = require('../brain/autopilot/goals')
const makePlan = require('../brain/autopilot/plan')

function makeRig (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-ex-opt-'))
  const prevReg = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  t.after(() => {
    if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const bot = new EventEmitter()
  bot.version = VERSION
  bot.registry = registry
  bot.game = { minY: -64, height: 384 }
  bot._client = new EventEmitter()
  bot.entity = { position: new Vec3(0.5, 64, 0.5), onGround: true, yaw: 0, eyeHeight: 1.62 }
  bot.entities = { 1: bot.entity }
  bot.time = { day: 5, timeOfDay: 4000 }
  bot.health = 20
  bot.food = 20
  bot.username = 'OzoGo444'
  bot.isSleeping = false
  bot.inventory = { slots: new Array(46).fill(null), emptySlotCount: () => 20, items: () => [] }
  bot.getEquipmentDestSlot = (s) => ({ head: 5, torso: 6, legs: 7, feet: 8, 'off-hand': 45 }[s])
  bot.pathfinder = { setMovements () {}, setGoal () {}, bestHarvestTool: () => null }
  bot.clickWindow = async () => {}
  bot.equip = async () => {}
  bot.unequip = async () => {}
  bot.controlState = {}
  bot.setControlState = () => {}
  bot.clearControlStates = () => {}
  bot.lookAt = async () => {}

  const world = new World(null, null, 0).sync
  bot.world = world
  mineflayerBlocks(bot, { version: VERSION })
  bot.world = world

  const stone = registry.blocksByName.stone.defaultState
  const grass = registry.blocksByName.grass_block.defaultState
  const tmp = new Vec3(0, 0, 0)
  for (let cx = -1; cx <= 1; cx++) {
    for (let cz = -1; cz <= 1; cz++) {
      const col = new Chunk({ minY: -64, worldHeight: 384 })
      for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) {
        for (let y = 60; y <= 62; y++) { tmp.x = x; tmp.y = y; tmp.z = z; col.setBlockStateId(tmp, stone) }
        tmp.x = x; tmp.y = 63; tmp.z = z; col.setBlockStateId(tmp, grass)
      }
      world.setColumn(cx, cz, col, false)
    }
  }
  const set = (x, y, z, id) => {
    const col = world.getColumn(x >> 4, z >> 4)
    if (col) col.setBlockStateId(new Vec3(x & 15, y, z & 15), id)
  }

  const api = {
    statePath: (f) => path.join(dir, f),
    profile: { get: () => ({ role: 'hillclimber', steps: null }) },
    say () {}, log () {}
  }
  const S = makeSkills({ bot, api, log () {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  const G = makeGoals(S, {}, api, () => {})
  G.state.home = [0, 64, 0]
  set(0, 64, 0, registry.blocksByName.red_bed.defaultState)
  makePlan(G, S, {}, api, () => {})
  t.after(() => { try { G.dispose && G.dispose() } catch {} })
  return { bot, world, set, S, G }
}

test('Movements exclusionStep matches reference on interior cells, chunk borders, berry ages, dynamic edits, and roofBox', (t) => {
  const { bot, set } = makeRig(t)
  const mv = new Movements(bot)
  const berryMin = registry.blocksByName.sweet_berry_bush.minStateId
  const air = registry.blocksByName.air.defaultState

  // Interior bush at (5, 64, 5) with age 3; chunk-border bush at (15, 64, 8) and (16, 64, 15)
  set(5, 64, 5, berryMin + 3)
  set(15, 64, 8, berryMin + 1)
  set(16, 64, 15, berryMin + 2)

  const checkStep = (x, y, z, expectBerry) => {
    const blk = bot.blockAt(new Vec3(x, y, z), false)
    bot._disableFastScan = true
    const ref = mv.exclusionStep(blk)
    bot._disableFastScan = false
    const opt = mv.exclusionStep(blk)
    assert.equal(opt, ref, `exclusionStep mismatch at (${x},${y},${z}): opt=${opt} ref=${ref}`)
    if (expectBerry) assert.ok(opt >= 6, `expected berry margin penalty at (${x},${y},${z})`)
    else assert.equal(opt, 0, `expected 0 penalty at (${x},${y},${z})`)
  }

  // Interior neighbors of (5,64,5)
  checkStep(6, 64, 5, true)
  checkStep(4, 64, 5, true)
  checkStep(5, 64, 6, true)
  checkStep(5, 64, 4, true)
  checkStep(7, 64, 5, false)
  // Chunk-border cross-chunk neighbors
  checkStep(16, 64, 8, true) // adjacent to (15,64,8) across X chunk border
  checkStep(14, 64, 8, true)
  checkStep(15, 64, 15, true) // adjacent to (16,64,15) across X border at Z border
  checkStep(16, 64, 16, true) // adjacent to (16,64,15) across Z chunk border
  checkStep(12, 64, 12, false) // empty chunk interior (SingleValue / no-berry palette skip)

  // Dynamic removal: removing bush clears penalty immediately (no stale cache)
  set(5, 64, 5, air)
  checkStep(6, 64, 5, false)

  // RoofBox penalty still applies identically
  bot._roofBox = () => ({ x0: -2, x1: 2, z0: -2, z1: 2, y: 67 })
  const roofBlk = bot.blockAt(new Vec3(0, 67, 0), false)
  bot._disableFastScan = true
  const refRoof = mv.exclusionStep(roofBlk)
  bot._disableFastScan = false
  const optRoof = mv.exclusionStep(roofBlk)
  assert.equal(optRoof, refRoof)
  assert.ok(optRoof >= 60)
})

test('Movements exclusionPlace and exclusionBreak / S.isEstablished match reference and handle dynamic edits', (t) => {
  const { bot, set, S, G } = makeRig(t)
  const mv = new Movements(bot)
  const water = registry.blocksByName.water.defaultState
  const stone = registry.blocksByName.stone.defaultState

  set(10, 63, 10, water)
  const aboveWater = bot.blockAt(new Vec3(10, 64, 10), false)
  const inWater = bot.blockAt(new Vec3(10, 63, 10), false)
  const dryAir = bot.blockAt(new Vec3(12, 64, 12), false)

  for (const b of [aboveWater, inWater, dryAir]) {
    bot._disableFastScan = true
    const ref = mv.exclusionPlace(b)
    bot._disableFastScan = false
    const opt = mv.exclusionPlace(b)
    assert.equal(opt, ref)
  }
  assert.ok(mv.exclusionPlace(aboveWater) >= 1000)
  assert.ok(mv.exclusionPlace(inWater) >= 1000)
  assert.equal(mv.exclusionPlace(dryAir), 0)

  // Dynamic replacement of water with stone clears exclusionPlace immediately
  set(10, 63, 10, stone)
  assert.equal(mv.exclusionPlace(bot.blockAt(new Vec3(10, 64, 10), false)), 0)

  // S.isEstablished: built block, homeBox block, farm plot, non-built outside home
  G.state.farm = [[14, 63, 14]]
  assert.equal(S.isEstablished({ name: 'oak_planks', position: new Vec3(20, 64, 20), boundingBox: 'block' }), true)
  assert.equal(S.isEstablished({ name: 'stone', position: new Vec3(2, 64, 2), boundingBox: 'block' }), true) // inside homeBox
  assert.equal(S.isEstablished({ name: 'dirt', position: new Vec3(14, 63, 14), boundingBox: 'block' }), true) // in st.farm
  assert.equal(S.isEstablished({ name: 'stone', position: new Vec3(20, 64, 20), boundingBox: 'block' }), false)
})

// ---------------------------------------------------------------------------------------------------------------------
// #771: Movements.getBlock without the full Block rebuild, getNumEntitiesAt without the string key. Every world value is
// read live on every call; the only reuse is registry data per stateId. These tests compare against the stock functions
// object for object, change the world, the bot state and the protection rules between and during searches, and check that
// a deliberately stale implementation is caught.
// ---------------------------------------------------------------------------------------------------------------------
const FS = require('../brain/autopilot/fastscan')
const AStar = require('mineflayer-pathfinder/lib/astar')
const Move = require('mineflayer-pathfinder/lib/move')
const { goals } = require('mineflayer-pathfinder')
const Mv = Movements.prototype

// stock Movements.getBlock (with the stock bot.blockAt -> Block.fromStateId chain) vs the fast path, object for object
function assertSameBlock (mv, pos, dx, dy, dz, msg) {
  const ref = Mv._origGetBlock.call(mv, pos, dx, dy, dz)
  const opt = FS.movementsGetBlock(mv, pos, dx, dy, dz, Mv._origGetBlock)
  assert.notEqual(opt, undefined, `fast path not taken: ${msg}`)
  assert.deepStrictEqual(opt, ref, msg)
  assert.deepStrictEqual(Object.keys(opt), Object.keys(ref), `key order: ${msg}`)
  assert.equal(Object.getPrototypeOf(opt), Object.getPrototypeOf(ref), `prototype: ${msg}`)
  assert.deepStrictEqual(Object.keys(opt.biome), Object.keys(ref.biome), `biome key order: ${msg}`)
  assert.deepStrictEqual(Object.keys(opt._properties), Object.keys(ref._properties), `property order: ${msg}`)
  assert.notEqual(opt._properties, ref._properties)
  assert.notEqual(opt.computedStates, ref.computedStates)
  assert.ok(opt.position !== ref.position && opt.position.constructor === ref.position.constructor)
  return opt
}

test('#771 fast Movements.getBlock equals the stock one for every block state of 1.21.6, with light, biome and block entities', (t) => {
  const { bot, world } = makeRig(t)
  const mv = new Movements(bot)
  const col = world.getColumn(1, 1)
  const states = []
  for (const b of registry.blocksArray) for (let s = b.minStateId; s <= b.maxStateId; s++) states.push(s)
  assert.ok(states.length > 20000)
  const p = new Vec3(0, 0, 0)
  let n = 0
  // chunk (1,1): every state, layer after layer from y=-64 up; light, sky light, biome and a few block entities vary
  for (let base = 0; base < states.length; base += 256) {
    const y = -64 + base / 256
    for (let i = 0; i < 256 && base + i < states.length; i++) {
      p.x = i & 15; p.y = y; p.z = i >> 4
      col.setBlockStateId(p, states[base + i])
      col.setBlockLight(p, (i * 7) & 15)
      col.setSkyLight(p, (i * 3) & 15)
      if (i % 37 === 0) col.setBlockEntity(new Vec3(p.x, p.y, p.z), { type: 'compound', name: '', value: { id: { type: 'string', value: 'minecraft:chest' } } })
    }
  }
  col.setBiome(new Vec3(0, 0, 0), 3)
  for (let base = 0; base < states.length; base += 256) {
    const y = -64 + base / 256
    for (let i = 0; i < 256 && base + i < states.length; i++) {
      const pos = { x: 16 + (i & 15), y, z: 16 + (i >> 4) }
      const ref = Mv._origGetBlock.call(mv, pos, 0, 0, 0)
      const opt = FS.movementsGetBlock(mv, pos, 0, 0, 0, Mv._origGetBlock)
      if (opt === undefined) { assert.ok(/sign/.test(ref.name) || ref.missingStateShape, `unexpected fallback for ${ref.name}`); continue }
      assert.deepStrictEqual(opt, ref, `state ${states[base + i]} (${ref.name})`)
      assert.deepStrictEqual(Object.keys(opt), Object.keys(ref))
      n++
    }
  }
  assert.ok(n > states.length * 0.95, `fast path used for ${n} of ${states.length} states`)
  // offsets, non-integer positions, out-of-range y, an unloaded chunk (stock stub), the berry/roof wrapper
  for (const [pos, dx, dy, dz] of [[{ x: 3, y: 63, z: 3 }, 1, 1, -1], [{ x: 2.5, y: 64.2, z: -3.7 }, 0, 0, 0], [{ x: 4, y: 400, z: 4 }, 0, 0, 0], [{ x: 4, y: -70, z: 4 }, 0, -1, 0]]) {
    assertSameBlock(mv, pos, dx, dy, dz, JSON.stringify(pos))
  }
  assert.equal(FS.movementsGetBlock(mv, { x: 500, y: 64, z: 500 }, 0, 0, 0, Mv._origGetBlock), undefined)
  assert.deepStrictEqual(mv.getBlock({ x: 500, y: 64, z: 500 }, 0, 0, 0), Mv._origGetBlock.call(mv, { x: 500, y: 64, z: 500 }, 0, 0, 0))
  bot._roofBox = () => ({ x0: -2, x1: 2, z0: -2, z1: 2, y: 64 })
  for (const q of [{ x: 0, y: 64, z: 1 }, { x: 5, y: 64, z: 5 }, { x: 0, y: 63, z: 0 }]) {
    const opt = mv.getBlock(q, 0, 0, 0)
    bot._disableFastScan = true
    const ref = mv.getBlock(q, 0, 0, 0)
    bot._disableFastScan = false
    assert.deepStrictEqual(opt, ref)
  }
})

test('#771 fast Movements.getBlock never returns a stale cell: block, light, biome, block entity, column unload and replace', (t) => {
  const { bot, world, set } = makeRig(t)
  const mv = new Movements(bot)
  const at = { x: 5, y: 64, z: 5 }
  const local = new Vec3(5, 64, 5)
  const col = () => world.getColumn(0, 0)
  assertSameBlock(mv, at, 0, 0, 0, 'air')
  set(5, 64, 5, registry.blocksByName.oak_stairs.minStateId + 5)
  assert.equal(assertSameBlock(mv, at, 0, 0, 0, 'stairs').name, 'oak_stairs')
  set(5, 64, 5, registry.blocksByName.sweet_berry_bush.minStateId + 2)
  assert.equal(mv.getBlock(at, 0, 0, 0).safe, false)
  assert.equal(String(assertSameBlock(mv, at, 0, 0, 0, 'berry')._properties.age), '2')
  col().setBlockLight(local, 11); assert.equal(assertSameBlock(mv, at, 0, 0, 0, 'light').light, 11)
  col().setSkyLight(local, 4); assert.equal(assertSameBlock(mv, at, 0, 0, 0, 'sky').skyLight, 4)
  col().setBiome(local, 7); assert.equal(assertSameBlock(mv, at, 0, 0, 0, 'biome').biome.id, 7)
  const tag = { type: 'compound', name: '', value: {} }
  col().setBlockEntity(local, tag); assert.equal(assertSameBlock(mv, at, 0, 0, 0, 'entity').entity, tag)
  col().removeBlockEntity(local); assert.equal(assertSameBlock(mv, at, 0, 0, 0, 'entity gone').entity, undefined)
  // a block entity elsewhere in the column: the lookup is done, not skipped
  col().setBlockEntity(new Vec3(1, 1, 1), tag); assert.equal(assertSameBlock(mv, at, 0, 0, 0, 'other entity').entity, undefined)
  // column replaced by a fresh one (stone floor at 64), then unloaded: the stock answer each time
  const fresh = new Chunk({ minY: -64, worldHeight: 384 })
  fresh.setBlockStateId(new Vec3(5, 64, 5), registry.blocksByName.stone.defaultState)
  world.setColumn(0, 0, fresh, false)
  assert.equal(assertSameBlock(mv, at, 0, 0, 0, 'replaced').name, 'stone')
  world.unloadColumn(0, 0)
  assert.equal(FS.movementsGetBlock(mv, at, 0, 0, 0, Mv._origGetBlock), undefined)
  assert.deepStrictEqual(mv.getBlock(at, 0, 0, 0), Mv._origGetBlock.call(mv, at, 0, 0, 0))
})

test('#771 any non-stock piece falls back to the stock call: blockAt wrapper, world.getBlock, column getBlock, Block.fromStateId, Movements.getBlock', (t) => {
  const { bot, world, set } = makeRig(t)
  const mv = new Movements(bot)
  set(3, 64, 3, registry.blocksByName.oak_planks.defaultState)
  const at = { x: 3, y: 64, z: 3 }
  assertSameBlock(mv, at, 0, 0, 0, 'stock')
  // a reader with its own policy (a wrapper around blockAt) must be honoured
  const origBlockAt = bot.blockAt
  bot.blockAt = function (p, extra) { const b = origBlockAt(p, extra); if (b) b.tagged = true; return b }
  assert.equal(FS.movementsGetBlock(mv, at, 0, 0, 0, Mv._origGetBlock), undefined)
  assert.equal(mv.getBlock(at, 0, 0, 0).tagged, true)
  bot.blockAt = origBlockAt
  // a world whose getBlock is replaced
  const wg = world.getBlock
  world.getBlock = function (p) { const b = wg.call(this, p); if (b) b.viaWorld = true; return b }
  assert.equal(mv.getBlock(at, 0, 0, 0).viaWorld, true)
  delete world.getBlock
  // one column whose getBlock is replaced
  const c = world.getColumn(0, 0)
  const cg = c.getBlock
  c.getBlock = function (p) { const b = cg.call(this, p); b.viaColumn = true; return b }
  assert.equal(mv.getBlock(at, 0, 0, 0).viaColumn, true)
  delete c.getBlock
  // Block.fromStateId patched on the class
  const Ctor = bot.blockAt(new Vec3(3, 64, 3), false).constructor
  const from = Ctor.fromStateId
  Ctor.fromStateId = function (s, b) { const x = from.call(this, s, b); x.viaFrom = true; return x }
  try { assert.equal(mv.getBlock(at, 0, 0, 0).viaFrom, true) } finally { Ctor.fromStateId = from }
  // a non-stock Movements.getBlock underneath, and the reference switch
  assert.equal(FS.movementsGetBlock(mv, at, 0, 0, 0, function getBlock (pos) { return null }), undefined)
  bot._disableFastScan = true
  assert.equal(FS.movementsGetBlock(mv, at, 0, 0, 0, Mv._origGetBlock), undefined)
  bot._disableFastScan = false
  assertSameBlock(mv, at, 0, 0, 0, 'stock again')
})

test('#771 getNumEntitiesAt equals the stock lookup, empty, populated, replaced and disabled', (t) => {
  const { bot } = makeRig(t)
  const mv = new Movements(bot)
  const stock = (pos, dx, dy, dz) => Mv._origNumEntitiesAt.call(mv, pos, dx, dy, dz)
  const cells = [[{ x: 1, y: 64, z: 1 }, 0, 0, 0], [{ x: 1, y: 63, z: 1 }, 0, 1, 0], [{ x: 2, y: 64, z: 2 }, 0, 0, 0], [null, 0, 0, 0]]
  const check = (label) => { for (const [p, dx, dy, dz] of cells) assert.equal(mv.getNumEntitiesAt(p, dx, dy, dz), stock(p, dx, dy, dz), label) }
  check('empty')
  mv.entityIntersections['1,64,1'] = 2
  assert.equal(mv.getNumEntitiesAt({ x: 1, y: 64, z: 1 }, 0, 0, 0), 2)
  check('populated')
  mv.entityIntersections = { '2,64,2': 100 }
  assert.equal(mv.getNumEntitiesAt({ x: 2, y: 64, z: 2 }, 0, 0, 0), 100)
  check('replaced')
  mv.clearCollisionIndex()
  check('cleared')
  mv.allowEntityDetection = false
  mv.entityIntersections = { '1,64,1': 5 }
  check('disabled')
  mv.allowEntityDetection = true
  mv.entityIntersections = null
  assert.throws(() => stock({ x: 1, y: 64, z: 1 }, 0, 0, 0))
  assert.throws(() => mv.getNumEntitiesAt({ x: 1, y: 64, z: 1 }, 0, 0, 0))
})

// One A* search with a world/state change at the Nth step-cost query; run once with the stock readers (reference) and once
// fast, each on a fresh rig, and compare the whole result.
function searchWithMutation (t, { fast, dig = false, goal, setup, mutate, at = 150, stale = null }) {
  const rig = makeRig(t)
  const { bot } = rig
  bot._disableFastScan = !fast
  setup && setup(rig)
  const mv = new Movements(bot)
  mv.canDig = dig
  mv.allow1by1towers = dig
  mv.scafoldingBlocks = [registry.blocksByName.cobblestone.id]
  bot.inventory.items = () => [{ name: 'cobblestone', count: 64, type: registry.itemsByName.cobblestone.id }]
  let calls = 0
  mv.exclusionAreasStep.push(() => { if (++calls === at) mutate(rig, mv); return 0 })
  const restore = stale ? stale() : null
  try {
    const res = new AStar(new Move(0, 64, 2, 64, 0), mv, goal, 30000, 30000).compute()
    return { status: res.status, visited: res.visitedNodes, cost: +res.cost.toFixed(6), path: res.path.map(n => [n.x, n.y, n.z]), calls }
  } finally { restore && restore() }
}

const wall = (rig, x, z0, z1, y0 = 64, y1 = 65, id = registry.blocksByName.stone.defaultState) => {
  for (let z = z0; z <= z1; z++) for (let y = y0; y <= y1; y++) rig.set(x, y, z, id)
}
const MUTATIONS = {
  'wall appears mid-search (direct column write, no event)': { goal: new goals.GoalNear(12, 64, 2, 0), mutate: (rig) => wall(rig, 6, -8, 12) },
  'wall disappears mid-search': { goal: new goals.GoalNear(12, 64, 2, 0), setup: (rig) => wall(rig, 6, -8, 12), mutate: (rig) => wall(rig, 6, -8, 12, 64, 65, registry.blocksByName.air.defaultState) },
  'berry row appears mid-search': { goal: new goals.GoalNear(12, 64, 2, 0), mutate: (rig) => { for (let z = -3; z <= 8; z++) rig.set(6, 64, z, registry.blocksByName.sweet_berry_bush.minStateId + 1) } },
  'roof box moves mid-search': { goal: new goals.GoalNear(12, 64, 2, 0), setup: (rig) => { rig.bot._roofBox = () => null }, mutate: (rig) => { rig.bot._roofBox = () => ({ x0: 3, x1: 9, z0: -4, z1: 8, y: 64 }) } },
  'entity index filled mid-search': { goal: new goals.GoalNear(12, 64, 2, 0), mutate: (rig, mv) => { for (let x = 3; x <= 9; x++) for (let z = -2; z <= 6; z++) mv.entityIntersections[`${x},64,${z}`] = 1 } },
  'protection added mid-search (farm cells become built, dig search)': {
    dig: true,
    goal: new goals.GoalNear(12, 64, 2, 0),
    setup: (rig) => wall(rig, 6, -20, 20, 64, 70),
    mutate: (rig) => { rig.G.state.farm = []; for (let z = -20; z <= 20; z++) for (let y = 64; y <= 70; y++) rig.G.state.farm.push([6, y, z]) }
  },
  'light, biome and block entities change mid-search': {
    goal: new goals.GoalNear(12, 64, 2, 0),
    mutate: (rig) => { const c = rig.world.getColumn(0, 0); for (let x = 0; x < 16; x++) { c.setBlockLight(new Vec3(x, 64, 2), 15); c.setBiome(new Vec3(x, 64, 2), 5); c.setBlockEntity(new Vec3(x, 64, 3), { type: 'compound', name: '', value: {} }) } }
  }
}

for (const [name, sc] of Object.entries(MUTATIONS)) {
  test(`#771 mid-search change, fast search equals the stock one: ${name}`, (t) => {
    // early (the frontier has not reached the changed cells) and late (it has looked at them already)
    for (const at of [150, 450]) {
      const ref = searchWithMutation(t, { fast: false, ...sc, at })
      const opt = searchWithMutation(t, { fast: true, ...sc, at })
      assert.ok(ref.calls >= at, `the change happened during the search (${ref.calls} step queries)`)
      assert.deepStrictEqual(opt, ref, `change at step query ${at}`)
      // and the early change mattered: without it the search goes elsewhere or costs differently
      const still = searchWithMutation(t, { fast: true, ...sc, at, mutate: () => {} })
      if (name.startsWith('light')) assert.deepStrictEqual(still, opt)
      else if (at === 150) assert.notDeepStrictEqual({ path: still.path, cost: still.cost, visited: still.visited }, { path: opt.path, cost: opt.cost, visited: opt.visited }, `change at ${at} mattered`)
    }
  })
}

test('#771 mutation-break checks: a stale block or entity cache is caught by the mid-search comparisons', (t) => {
  // stale getBlock: remembers the first block it built for each cell (what a naive per-search memo does)
  const staleBlocks = () => {
    const orig = FS.movementsGetBlock
    const memo = new Map()
    FS.movementsGetBlock = function (mv, pos, dx, dy, dz, og) {
      if (!pos) return orig(mv, pos, dx, dy, dz, og)
      const k = `${pos.x + dx},${pos.y + dy},${pos.z + dz}`
      if (!memo.has(k)) memo.set(k, orig(mv, pos, dx, dy, dz, og))
      const b = memo.get(k)
      return b === undefined ? undefined : Object.assign(Object.create(Object.getPrototypeOf(b)), b)
    }
    return () => { FS.movementsGetBlock = orig }
  }
  // late enough that the frontier has already looked at the wall cells (a stale cache has something to be stale about)
  const sc = { ...MUTATIONS['wall appears mid-search (direct column write, no event)'], at: 450 }
  const ref = searchWithMutation(t, { fast: false, ...sc })
  const broken = searchWithMutation(t, { fast: true, ...sc, stale: staleBlocks })
  assert.notDeepStrictEqual(broken, ref, 'a stale block cache must change the search')
  // stale entity check: decides "no entities" once and keeps answering 0
  const staleEntities = () => {
    const orig = FS.movementsNumEntitiesAt
    let decided
    FS.movementsNumEntitiesAt = function (mv, pos, fn) { if (decided === undefined) decided = orig(mv, pos, fn); return decided === 0 ? 0 : orig(mv, pos, fn) }
    return () => { FS.movementsNumEntitiesAt = orig }
  }
  const se = { ...MUTATIONS['entity index filled mid-search'], at: 450 }
  const ref2 = searchWithMutation(t, { fast: false, ...se })
  const broken2 = searchWithMutation(t, { fast: true, ...se, stale: staleEntities })
  assert.notDeepStrictEqual(broken2, ref2, 'a stale entity answer must change the search')
  // and the real implementations pass the same comparisons
  assert.deepStrictEqual(searchWithMutation(t, { fast: true, ...sc }), ref)
  assert.deepStrictEqual(searchWithMutation(t, { fast: true, ...se }), ref2)
})

test('#771 protection and roof rules changed between searches apply to the next search at once', (t) => {
  const run = (fast) => {
    const rig = makeRig(t)
    rig.bot._disableFastScan = !fast
    wall(rig, 6, -20, 20, 64, 70)
    const mv = new Movements(rig.bot)
    mv.canDig = true
    const go = () => { const r = new AStar(new Move(0, 64, 2, 64, 0), mv, new goals.GoalNear(12, 64, 2, 0), 30000, 30000).compute(); return { status: r.status, visited: r.visitedNodes, cost: +r.cost.toFixed(6), path: r.path.map(n => [n.x, n.y, n.z]) } }
    const out = [go()]
    rig.G.state.farm = rig.G.state.farm || []
    for (let z = -20; z <= 20; z++) for (let y = 64; y <= 70; y++) rig.G.state.farm.push([6, y, z])
    out.push(go())
    rig.bot._roofBox = () => ({ x0: 7, x1: 12, z0: 5, z1: 13, y: 64 }) // over the way down from the wall's end to the goal
    out.push(go())
    rig.G.state.farm = []
    rig.bot._roofBox = () => null
    out.push(go())
    return out
  }
  const ref = run(false)
  const opt = run(true)
  // complete searches only: a timed-out one explores as far as its time allows, which differs with speed by design
  for (const r of ref) assert.equal(r.status, 'success')
  assert.deepStrictEqual(opt, ref)
  assert.notDeepStrictEqual(ref[2], ref[1], 'the roof box changed the search')
  assert.notDeepStrictEqual(ref[1], ref[0], 'protecting the wall changed the search')
  assert.deepStrictEqual(ref[3], ref[0], 'lifting it restored the first search')
})
