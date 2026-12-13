'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const EventEmitter = require('node:events')
const { Vec3 } = require('vec3')
const mcData = require('minecraft-data')('1.21.6')
const Block = require('prismarine-block')(mcData)
const Chunk = require('prismarine-chunk')('1.21.6')
const World = require('prismarine-world')('1.21.6')
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder')
const makeSkills = require('../brain/autopilot/skills')
const { DoorTender } = require('../brain/nav/doors')
const { configure } = require('../brain/nav/movements')

const sid = (name, props = {}) => Block.fromProperties(name, props, 0).stateId

function makeWorldBot(t) {
  const world = new World(null).sync
  for (let cx = -1; cx <= 1; cx++) for (let cz = -1; cz <= 1; cz++) {
    world.setColumn(cx, cz, new Chunk({ minY: -64, worldHeight: 384 }))
  }
  const stone = sid('stone'), air = sid('air'), lava = sid('lava'), sculk = sid('sculk_sensor', { waterlogged: false })
  const iron = sid('iron_ore')
  const waterSlab = sid('stone_slab', { type: 'bottom', waterlogged: true })
  const drySlab = sid('stone_slab', { type: 'bottom', waterlogged: false })
  for (let x = -8; x <= 12; x++) for (let z = -8; z <= 8; z++) for (let y = 18; y <= 24; y++) {
    world.setBlockStateId(new Vec3(x, y, z), stone)
  }
  for (let x = -4; x <= 10; x++) for (let y = 20; y <= 21; y++) world.setBlockStateId(new Vec3(x, y, 0), air)
  world.setBlockStateId(new Vec3(3, 19, 1), waterSlab)
  world.setBlockStateId(new Vec3(0, 19, 1), drySlab)
  world.setBlockStateId(new Vec3(6, 19, 1), lava)
  world.setBlockStateId(new Vec3(-2, 19, 1), sculk)
  world.setBlockStateId(new Vec3(4, 20, -1), iron)  // exposed
  world.setBlockStateId(new Vec3(4, 20, -3), iron)  // buried

  const bot = new EventEmitter()
  bot.setMaxListeners(100)
  bot.version = '1.21.6'
  bot.registry = mcData
  bot.game = { dimension: 'minecraft:overworld', minY: -64, height: 384, gameMode: 'survival' }
  bot.world = world
  bot.blockAt = (p) => world.getBlock(p)
  bot.entities = {}
  bot.inventory = { items: () => [], emptySlotCount: () => 20 }
  bot.entity = { position: new Vec3(2.5, 20, 0.5), height: 1.8, width: 0.6, onGround: true, effects: {}, yaw: 0, pitch: 0 }
  bot.clearControlStates = () => {}
  bot.setControlState = () => {}
  bot.clickWindow = async () => {}
  bot.equip = async () => {}
  bot.unequip = async () => {}
  bot.stopDigging = () => {}
  bot.findBlocks = ({ matching, maxDistance = 16, count = 1, point = null }) => {
    const ids = new Set(Array.isArray(matching) ? matching : [matching])
    const c = (point || bot.entity.position).floored()
    const out = []
    for (let y = 18; y <= 24; y++) for (let x = -8; x <= 12; x++) for (let z = -8; z <= 8; z++) {
      const p = new Vec3(x, y, z)
      if (p.distanceTo(c) > maxDistance) continue
      const def = mcData.blocksByStateId[world.getBlockStateId(p)]
      if (def && ids.has(def.id)) out.push(p)
    }
    return out.slice(0, count)
  }
  pathfinder(bot)
  const mv = new Movements(bot)
  const handle = configure(bot, mv)
  bot.pathfinder.setMovements(mv)
  const S = makeSkills({ bot, api: { log() {}, say() {}, statePath: () => 'nonexistent.json' }, log() {} })
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
  t.after(() => handle.restore())
  return { bot, world, S, mv, handle }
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

test('S.hazardNear detects waterlogged slabs, lava and sculk with exact parity and far fewer chunk reads', t => {
  const { bot, world, S } = makeWorldBot(t)
  const check = () => [
    S.hazardNear(new Vec3(0, 20, 0), 1),   // dry slab only -> all false
    S.hazardNear(new Vec3(3, 20, 0), 1),   // waterlogged slab -> water: true
    S.hazardNear(new Vec3(6, 20, 0), 1),   // lava -> lava: true
    S.hazardNear(new Vec3(-2, 20, 0), 1)   // sculk_sensor -> sculk: true
  ]
  const fast = countChunkReads(world, check)
  world.getBlock = world.getBlock.bind(world) // force fallback path
  const ref = countChunkReads(world, check)
  assert.deepEqual(fast.result, ref.result)
  assert.deepEqual(fast.result, [
    { lava: false, water: false, sculk: false },
    { lava: false, water: true, sculk: false },
    { lava: true, water: false, sculk: false },
    { lava: false, water: false, sculk: true }
  ])
  assert.ok(fast.reads * 15 < ref.reads, `expected far fewer reads: ${fast.reads} vs ${ref.reads}`)
})

test('S.blockIds memoization returns independent copies and S.seen keeps buried ores hidden', t => {
  const { bot, world, S } = makeWorldBot(t)
  const ids1 = S.blockIds(S.consts.ORE_RE)
  const origLen = ids1.length
  ids1.push(999999)
  const ids2 = S.blockIds(S.consts.ORE_RE)
  assert.equal(ids2.length, origLen, 'mutating returned blockIds must not poison cache')

  const fast = countChunkReads(world, () => S.seen(S.consts.ORE_RE, { radius: 8, needSight: true }))
  assert.equal(fast.result.length, 1)
  assert.deepEqual([fast.result[0].position.x, fast.result[0].position.y, fast.result[0].position.z], [4, 20, -1])

  // Custom bot.blockAt override remains authoritative
  const origBlockAt = bot.blockAt
  bot.blockAt = () => null
  assert.equal(S.seen(S.consts.ORE_RE, { radius: 8, needSight: true }).length, 0)
  assert.deepEqual(S.hazardNear(new Vec3(6, 20, 0), 1), { lava: false, water: false, sculk: false })
  bot.blockAt = origBlockAt
})

test('DoorTender.upcoming skips air reads on clear corridors while still detecting unindexed doors and hatches', t => {
  const { bot, world, handle } = makeWorldBot(t)
  const doors = new DoorTender({ bot, index: handle.index })
  doors.livePath = Array.from({ length: 12 }, (_, i) => new Vec3(-2 + i + 0.5, 20, 0.5))

  const emptyCorridor = countChunkReads(world, () => doors.upcoming())
  assert.equal(emptyCorridor.result.size, 0)
  assert.equal(emptyCorridor.reads, 0)

  // Place a closed oak door (lower + upper) on the path WITHOUT updating handle.index
  world.setBlockStateId(new Vec3(4, 20, 0), sid('oak_door', { facing: 'east', half: 'lower', hinge: 'left', open: false, powered: false }))
  world.setBlockStateId(new Vec3(4, 21, 0), sid('oak_door', { facing: 'east', half: 'upper', hinge: 'left', open: false, powered: false }))
  const withDoor = countChunkReads(world, () => doors.upcoming())
  assert.equal(withDoor.result.size, 1)
  assert.ok(withDoor.result.has('4,20,0'))
  assert.ok(withDoor.reads <= 4, `expected minimal door reads, got ${withDoor.reads}`)

  // Trapdoor hatch above ascending ladder path
  world.setBlockStateId(new Vec3(5, 22, 0), sid('oak_trapdoor', { facing: 'east', half: 'bottom', open: false, powered: false, waterlogged: false }))
  doors.livePath = [new Vec3(5.5, 20, 0.5), new Vec3(5.5, 21, 0.5)]
  const withHatch = countChunkReads(world, () => doors.upcoming())
  assert.equal(withHatch.result.size, 1)
  assert.ok(withHatch.result.has('5,22,0'))
})

test('S.lookAtGoal matches stock GoalLookAtBlock on cluttered terrain with fewer raycast reads', t => {
  const { bot, world, S, mv, handle } = makeWorldBot(t)
  // Open surface with a partial screen blocking direct sight from the start, so A* tests multiple cells within reach
  for (let x = -4; x <= 10; x++) for (let z = -6; z <= 6; z++) {
    world.setBlockStateId(new Vec3(x, 63, z), sid('stone'))
    for (let y = 64; y <= 67; y++) world.setBlockStateId(new Vec3(x, y, z), sid('air'))
  }
  const target = new Vec3(5, 65, 0)
  world.setBlockStateId(target, sid('oak_log'))
  // Wall in front of the log (z=-1..1 at x=3) forcing A* to step around to see it
  for (let z = -1; z <= 1; z++) for (let y = 64; y <= 66; y++) world.setBlockStateId(new Vec3(3, y, z), sid('stone'))
  bot.entity.position = new Vec3(0.5, 64, 0.5)

  const search = (goal) => {
    handle.clearCaches()
    let res
    for (const step of bot.pathfinder.getPathFromTo(mv, bot.entity.position, goal, { timeout: 4000, tickTimeout: 40 })) res = step.result
    return res
  }
  const fast = countChunkReads(world, () => search(S.lookAtGoal(target, 4.2)))
  const ref = countChunkReads(world, () => search(new goals.GoalLookAtBlock(target, world, { reach: 4.2 })))
  assert.equal(fast.result.status, 'success')
  assert.equal(ref.result.status, 'success')
  assert.deepEqual(fast.result.path.map(n => [n.x, n.y, n.z]), ref.result.path.map(n => [n.x, n.y, n.z]))
  assert.equal(fast.result.cost, ref.result.cost)
  assert.ok(fast.reads < ref.reads, `expected fewer reads: ${fast.reads} vs ${ref.reads}`)
})
