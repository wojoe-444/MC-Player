'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const mcData = require('minecraft-data')('1.21.6')
const Block = require('prismarine-block')(mcData)
const Chunk = require('prismarine-chunk')('1.21.6')
const World = require('prismarine-world')('1.21.6')
const makeLight = require('../brain/autopilot/light')
const { HazardGuard } = require('../brain/nav/hazards')

const sid = (name, props = {}) => Block.fromProperties(name, props, 0).stateId

function makeScene() {
  const world = new World(null).sync
  for (let cx = -1; cx <= 1; cx++) for (let cz = -1; cz <= 1; cz++) {
    world.setColumn(cx, cz, new Chunk({ minY: -64, worldHeight: 384 }))
  }
  const grass = sid('grass_block'), torch = sid('torch'), lava = sid('lava'), magma = sid('magma_block')
  const campLit = sid('campfire', { facing: 'north', lit: true, signal_fire: false, waterlogged: false })
  const campOut = sid('campfire', { facing: 'north', lit: false, signal_fire: false, waterlogged: false })
  for (let x = -16; x <= 16; x++) for (let z = -16; z <= 16; z++) world.setBlockStateId(new Vec3(x, 63, z), grass)
  world.setBlockStateId(new Vec3(0, 64, 0), torch)
  world.setBlockStateId(new Vec3(4, 64, 0), campLit)
  world.setBlockStateId(new Vec3(-4, 64, 0), campOut)
  world.setBlockStateId(new Vec3(10, 63, 10), magma)
  for (let x = 8; x <= 10; x++) for (let z = -1; z <= 1; z++) world.setBlockStateId(new Vec3(x, 63, z), lava)

  const bot = {
    version: '1.21.6',
    registry: mcData,
    world,
    blockAt: (p) => world.getBlock(p),
    entity: { position: new Vec3(0.5, 64, 0.5), isInLava: false },
    on() {},
    removeListener() {},
    findBlocks({ matching }) {
      const ids = new Set(Array.isArray(matching) ? matching : [matching])
      const pts = [[0, 64, 0], [4, 64, 0], [-4, 64, 0], [8, 63, 0], [9, 63, 0]]
      return pts.map(([x, y, z]) => new Vec3(x, y, z)).filter(p => {
        const d = mcData.blocksByStateId[world.getBlockStateId(p)]
        return d && ids.has(d.id)
      })
    }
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
  return Promise.resolve().then(fn).then(
    result => { for (const r of restores) r(); return { result, reads } },
    err => { for (const r of restores) r(); throw err }
  )
}

test('light.compute and spawnable match fallback with minimal chunk reads and respect unloaded chunks and custom blockAt', async () => {
  const { bot, world } = makeScene()
  const light = makeLight(bot, Vec3)
  const center = new Vec3(0, 64, 0)

  const runEval = async () => {
    const lm = await light.compute(center, 15, 10)
    const dark = []
    for (let x = -15; x <= 15; x++) for (let z = -15; z <= 15; z++) {
      if (lm.spawnable(new Vec3(x, 64, z))) dark.push(`${x},${z}`)
    }
    return {
      dark,
      litCamp: lm.level(new Vec3(4, 64, 0)),
      unlitCamp: lm.level(new Vec3(-4, 64, 0)),
      cells: lm.cells,
      lm
    }
  }

  const fast = await countChunkReads(world, runEval)
  world.getBlock = world.getBlock.bind(world)
  const ref = await countChunkReads(world, runEval)
  delete world.getBlock

  assert.deepEqual(fast.result.dark, ref.result.dark)
  assert.equal(fast.result.litCamp, 15)
  assert.ok(fast.result.unlitCamp < 15)
  assert.equal(fast.result.cells, ref.result.cells)
  assert.ok(fast.reads < 10 && fast.reads * 100 < ref.reads, `reads ${fast.reads} vs ${ref.reads}`)

  // Unloaded chunk is never spawnable
  world.unloadColumn(-1, -1)
  assert.equal(fast.result.lm.spawnable(new Vec3(-15, 64, -15)), false)

  // Custom bot.blockAt override remains authoritative for spawnable
  const origBlockAt = bot.blockAt
  bot.blockAt = () => null
  assert.equal(fast.result.lm.spawnable(new Vec3(14, 64, 14)), false)
  bot.blockAt = origBlockAt
})

test('HazardGuard.inDanger and pickExit detect hazards with zero chunk reads and respect overrides', async () => {
  const { bot, world } = makeScene()
  const guard = new HazardGuard({ bot, penalties: null })

  const check = () => {
    bot.entity.position = new Vec3(0.5, 64, 0.5)
    const safe = guard.inDanger()
    bot.entity.position = new Vec3(10.5, 64, 10.5)
    const magma = guard.inDanger()
    bot.entity.position = new Vec3(9.5, 63.1, 0.5)
    const lava = guard.inDanger()
    const exit = guard.pickExit()
    return { safe, magma, lava, exit }
  }

  const fast = await countChunkReads(world, check)
  world.getBlock = world.getBlock.bind(world)
  const ref = await countChunkReads(world, check)
  delete world.getBlock

  assert.deepEqual(fast.result, ref.result)
  assert.equal(fast.result.safe, null)
  assert.equal(fast.result.magma, 'magma_block')
  assert.equal(fast.result.lava, 'lava')
  assert.ok(fast.result.exit)
  assert.equal(fast.reads, 0)
  assert.ok(ref.reads > 10)

  // Custom bot.blockAt override injecting fire at feet is immediately detected
  const origBlockAt = bot.blockAt
  bot.entity.position = new Vec3(0.5, 64, 0.5)
  bot.blockAt = () => ({ name: 'fire', boundingBox: 'empty' })
  assert.equal(guard.inDanger(), 'fire')
  bot.blockAt = origBlockAt
})
