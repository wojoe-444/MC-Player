'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const mcData = require('minecraft-data')('1.21.6')
const Block = require('prismarine-block')(mcData)
const Chunk = require('prismarine-chunk')('1.21.6')
const World = require('prismarine-world')('1.21.6')
const { goals } = require('mineflayer-pathfinder')
const makeSight = require('../brain/mining/sight')
const los = require('../brain/los')
const { Navigator } = require('../brain/nav/navigator')

const sid = (name, props = {}) => Block.fromProperties(name, props, 0).stateId
const ORES = new Set(['iron_ore', 'deepslate_iron_ore', 'coal_ore', 'deepslate_coal_ore'])

function makeScene() {
  const world = new World(null).sync
  for (let cx = -2; cx <= 2; cx++) for (let cz = -2; cz <= 2; cz++) {
    world.setColumn(cx, cz, new Chunk({ minY: -64, worldHeight: 384 }))
  }
  const stone = sid('stone'), iron = sid('iron_ore'), lava = sid('lava'), air = sid('air'), chest = sid('chest')
  const slab = sid('stone_slab', { type: 'bottom', waterlogged: false })
  const fence = sid('oak_fence', { north: false, south: false, east: false, west: false, waterlogged: false })
  for (let x = -12; x <= 12; x++) for (let z = -12; z <= 12; z++) for (let y = 16; y <= 28; y++) {
    world.setBlockStateId(new Vec3(x, y, z), stone)
  }
  for (let x = -4; x <= 8; x++) for (let z = -2; z <= 5; z++) for (let y = 20; y <= 23; y++) {
    world.setBlockStateId(new Vec3(x, y, z), air)
  }
  world.setBlockStateId(new Vec3(4, 19, 3), slab)
  world.setBlockStateId(new Vec3(3, 19, 3), fence)
  world.setBlockStateId(new Vec3(5, 22, 6), chest)
  world.setBlockStateId(new Vec3(6, 21, 6), iron)  // exposed
  world.setBlockStateId(new Vec3(6, 21, 7), iron)  // buried behind stone & ore
  world.setBlockStateId(new Vec3(8, 19, 4), lava)  // exposed lava
  world.setBlockStateId(new Vec3(8, 17, 4), lava)  // buried lava

  const bot = {
    version: '1.21.6',
    registry: mcData,
    world,
    blockAt: (p) => world.getBlock(p),
    entity: { position: new Vec3(4.5, 20, 2.5), height: 1.8 },
    on() {},
    removeListener() {}
  }
  return { bot, world }
}

function countChunkReads(world, fn) {
  let reads = 0
  const restores = []
  for (const col of world.getColumns()) {
    const c = col.column
    const orig = c.getBlock
    c.getBlock = function (p) { reads++; return orig.call(this, p) }
    restores.push(() => { c.getBlock = orig })
  }
  try { return { result: fn(), reads } } finally { for (const r of restores) r() }
}

test('sight.look, los.viewpoints and nav.standCells match reference output with far fewer full chunk reads', () => {
  const { bot, world } = makeScene()
  const sight = makeSight({ bot })
  const nav = new Navigator({ bot, goals })

  const fastLook = countChunkReads(world, () => sight.look({ ores: ORES }))
  const fastVp = countChunkReads(world, () => los.viewpoints(bot, new Vec3(6, 21, 6), { reach: 4.2, max: 8 }))
  const fastStand = countChunkReads(world, () => nav.standCells(new Vec3(5, 22, 6), { reach: 4.2, max: 24 }))

  // Force reference fallback by binding world.raycast and world.getBlock on the instance
  world.raycast = world.raycast.bind(world)
  world.getBlock = world.getBlock.bind(world)
  const refLook = countChunkReads(world, () => sight.look({ ores: ORES }))
  const refVp = countChunkReads(world, () => los.viewpoints(bot, new Vec3(6, 21, 6), { reach: 4.2, max: 8 }))
  const refStand = countChunkReads(world, () => nav.standCells(new Vec3(5, 22, 6), { reach: 4.2, max: 24 }))

  const normLook = r => ({
    ores: r.ores.map(o => [o.block.position.x, o.block.position.y, o.block.position.z, o.block.name, o.d]),
    liquids: r.liquids.map(l => [l.pos.x, l.pos.y, l.pos.z, l.lava, l.d])
  })
  assert.deepEqual(normLook(fastLook.result), normLook(refLook.result))
  assert.deepEqual(fastVp.result, refVp.result)
  assert.deepEqual(fastStand.result, refStand.result)
  // Adverse controls: buried ore (6,21,7), buried lava (8,17,4), and fence floor (3,20,3) excluded
  assert.ok(!fastLook.result.ores.some(o => o.block.position.z === 7))
  assert.ok(!fastLook.result.liquids.some(l => l.pos.y === 17))
  assert.ok(!fastStand.result.some(c => c.x === 3 && c.y === 20 && c.z === 3))
  assert.ok(fastStand.result.some(c => c.x === 4 && c.y === 20 && c.z === 3 && c.top === 19.5))

  assert.ok(fastLook.reads * 10 < refLook.reads, `look reads ${fastLook.reads} vs ${refLook.reads}`)
  assert.ok(fastVp.reads * 5 < refVp.reads, `viewpoints reads ${fastVp.reads} vs ${refVp.reads}`)
  assert.ok(fastStand.reads * 5 < refStand.reads, `standCells reads ${fastStand.reads} vs ${refStand.reads}`)
})

test('unloaded chunks never expose buried ores or fake standable air cells, and wall edits take effect immediately', () => {
  const { bot, world } = makeScene()
  const sight = makeSight({ bot })
  const nav = new Navigator({ bot, goals })

  // Fill solid stone around x=13..15 so (15,20,1) is buried on every loaded face and only borders chunk (1,0) at x=16
  for (let x = 11; x <= 15; x++) for (let z = -2; z <= 3; z++) for (let y = 18; y <= 23; y++) {
    world.setBlockStateId(new Vec3(x, y, z), sid('stone'))
  }
  bot.entity.position = new Vec3(12.5, 20, 0.5)
  for (let x = 11; x <= 14; x++) for (let y = 20; y <= 21; y++) world.setBlockStateId(new Vec3(x, y, 0), sid('air'))
  world.setBlockStateId(new Vec3(15, 20, 0), sid('stone'))
  world.setBlockStateId(new Vec3(15, 20, 1), sid('iron_ore'))
  // Unload chunk (1, 0): x=16 is now unloaded, NOT air!
  world.unloadColumn(1, 0)
  const lkUnloaded = sight.look({ ores: ORES })
  assert.ok(!lkUnloaded.ores.some(o => o.block.position.x === 15 && o.block.position.z === 1))
  const scUnloaded = nav.standCells(new Vec3(15, 20, 0), { reach: 4.2 })
  assert.ok(!scUnloaded.some(c => c.x >= 16))
  const vpUnloaded = los.viewpoints(bot, new Vec3(15, 20, 0), { reach: 4.2 })
  assert.ok(!vpUnloaded.some(p => p.x >= 16))

  // Place a wall hiding (6,21,6) -> immediately invisible; remove wall -> immediately visible again
  bot.entity.position = new Vec3(4.5, 20, 2.5)
  assert.equal(los.canSee(bot, new Vec3(6, 21, 6)), true)
  for (let x = 5; x <= 7; x++) for (let y = 20; y <= 22; y++) world.setBlockStateId(new Vec3(x, y, 5), sid('stone'))
  assert.equal(los.canSee(bot, new Vec3(6, 21, 6)), false)
  assert.ok(!sight.look({ ores: ORES }).ores.some(o => o.block.position.x === 6 && o.block.position.z === 6))
  for (let x = 5; x <= 7; x++) for (let y = 20; y <= 22; y++) world.setBlockStateId(new Vec3(x, y, 5), sid('air'))
  assert.equal(los.canSee(bot, new Vec3(6, 21, 6)), true)
})

test('custom bot.blockAt and world overrides remain authoritative over fast readers', () => {
  const { bot, world } = makeScene()
  const sight = makeSight({ bot })
  const stone = world.getBlock(new Vec3(6, 21, 7))
  // Custom bot.blockAt masks everything as stone -> sight.look must respect it and find 0 ores
  const origBlockAt = bot.blockAt
  bot.blockAt = (p) => { const b = origBlockAt(p); return b ? { ...b, name: 'stone', boundingBox: 'block' } : null }
  assert.equal(sight.look({ ores: ORES }).ores.length, 0)
  assert.equal(los.viewpoints(bot, new Vec3(6, 21, 6), { reach: 4.2 }).length, 0)
  bot.blockAt = origBlockAt

  // Custom world.raycast blocks all sight -> canSee and sight.look see nothing
  world.raycast = () => stone
  assert.equal(los.canSee(bot, new Vec3(6, 21, 6)), false)
  assert.equal(sight.look({ ores: ORES }).ores.length, 0)
  delete world.raycast
  assert.equal(los.canSee(bot, new Vec3(6, 21, 6)), true)
})
