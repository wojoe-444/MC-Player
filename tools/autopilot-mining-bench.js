#!/usr/bin/env node
// Offline benchmark & exact-parity checker for autopilot mining/gathering scans and DoorTender.upcoming().
'use strict'
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const { Vec3 } = require('vec3')
const mcData = require('minecraft-data')('1.21.6')
const Block = require('prismarine-block')(mcData)
const Chunk = require('prismarine-chunk')('1.21.6')
const World = require('prismarine-world')('1.21.6')
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder')
const EventEmitter = require('node:events')
const makeSkills = require('../brain/autopilot/skills')
const { DoorTender } = require('../brain/nav/doors')
const { configure } = require('../brain/nav/movements')
const los = require('../brain/los')

const sid = (name, props = {}) => Block.fromProperties(name, props, 0).stateId

function buildScene() {
  const world = new World(null).sync
  for (let cx = -2; cx <= 2; cx++) for (let cz = -2; cz <= 2; cz++) {
    world.setColumn(cx, cz, new Chunk({ minY: -64, worldHeight: 384 }))
  }
  const stone = sid('stone'), deep = sid('deepslate'), iron = sid('iron_ore'), coal = sid('coal_ore')
  const lava = sid('lava'), air = sid('air'), grass = sid('grass_block'), dirt = sid('dirt')
  const log = sid('oak_log'), leaves = sid('oak_leaves')
  const slabWater = sid('stone_slab', { type: 'bottom', waterlogged: true })
  const slabDry = sid('stone_slab', { type: 'bottom', waterlogged: false })

  // Underground mine (y=16..26) + surface forest (y=62..72)
  for (let x = -16; x <= 16; x++) for (let z = -16; z <= 16; z++) {
    for (let y = 16; y <= 26; y++) world.setBlockStateId(new Vec3(x, y, z), y < 18 ? deep : stone)
    world.setBlockStateId(new Vec3(x, 62, z), dirt)
    world.setBlockStateId(new Vec3(x, 63, z), grass)
  }
  // Mine corridor + small room
  for (let x = -10; x <= 10; x++) for (let y = 20; y <= 21; y++) world.setBlockStateId(new Vec3(x, y, 0), air)
  for (let x = 2; x <= 7; x++) for (let z = 1; z <= 5; z++) for (let y = 20; y <= 23; y++) world.setBlockStateId(new Vec3(x, y, z), air)
  // Exposed + buried ores
  for (const [x, y, z] of [[3, 20, -1], [4, 21, -1], [5, 20, -1], [6, 21, 6], [7, 22, 6]]) world.setBlockStateId(new Vec3(x, y, z), iron)
  for (const [x, y, z] of [[-2, 21, 1], [-3, 20, 1], [3, 20, -3], [4, 20, -3], [0, 18, 0]]) world.setBlockStateId(new Vec3(x, y, z), coal)
  // Waterlogged slab + dry slab + lava
  world.setBlockStateId(new Vec3(6, 19, 3), slabWater)
  world.setBlockStateId(new Vec3(2, 19, 2), slabDry)
  world.setBlockStateId(new Vec3(8, 19, 5), lava)

  // Surface trees for LOG_RE scan + GoalLookAtBlock approach
  for (const [tx, tz] of [[6, 0], [10, 4], [-5, 7], [14, -6], [-10, -8]]) {
    for (let y = 64; y <= 68; y++) world.setBlockStateId(new Vec3(tx, y, tz), log)
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (let y = 67; y <= 68; y++) {
      if (dx === 0 && dz === 0) continue
      world.setBlockStateId(new Vec3(tx + dx, y, tz + dz), leaves)
    }
  }

  const bot = new EventEmitter()
  bot.setMaxListeners(100)
  bot.version = '1.21.6'
  bot.registry = mcData
  bot.game = { dimension: 'minecraft:overworld', minY: -64, height: 384, gameMode: 'survival' }
  bot.world = world
  bot.blockAt = (p) => world.getBlock(p)
  bot.entities = {}
  bot.inventory = { items: () => [], emptySlotCount: () => 20 }
  bot.entity = { position: new Vec3(3.5, 20, 0.5), height: 1.8, width: 0.6, onGround: true, effects: {}, yaw: 0, pitch: 0 }
  bot.clearControlStates = () => {}
  bot.setControlState = () => {}
  bot.clickWindow = async () => {}
  bot.equip = async () => {}
  bot.unequip = async () => {}
  bot.stopDigging = () => {}
  // Simple findBlocks matching stock Mineflayer semantics on the loaded region
  bot.findBlocks = ({ matching, maxDistance = 16, count = 1, point = null }) => {
    const ids = new Set(Array.isArray(matching) ? matching : [matching])
    const c = (point || bot.entity.position).floored()
    const r = Math.min(Math.ceil(maxDistance), 24)
    const r2 = maxDistance * maxDistance
    const out = []
    for (let y = Math.max(16, c.y - r); y <= Math.min(72, c.y + r); y++) {
      for (let x = Math.max(-16, c.x - r); x <= Math.min(16, c.x + r); x++) {
        for (let z = Math.max(-16, c.z - r); z <= Math.min(16, c.z + r); z++) {
          const dx = x - c.x, dy = y - c.y, dz = z - c.z
          if (dx * dx + dy * dy + dz * dz > r2) continue
          const cur = new Vec3(x, y, z)
          const sidVal = world.getBlockStateId(cur)
          const def = mcData.blocksByStateId[sidVal]
          if (def && ids.has(def.id)) out.push(cur)
        }
      }
    }
    out.sort((a, b) => a.distanceSquared(c) - b.distanceSquared(c))
    return out.slice(0, count)
  }
  pathfinder(bot)
  const mv = new Movements(bot)
  const handle = configure(bot, mv)
  bot.pathfinder.setMovements(mv)
  const api = { log() {}, say() {}, statePath: () => 'nonexistent-zone-file.json' }
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
  const doors = new DoorTender({ bot, index: handle.index })
  return { bot, world, S, mv, handle, doors }
}

function runCases(profile) {
  const { bot, world, S, mv, handle, doors } = buildScene()
  let chunkReads = 0
  if (profile) {
    for (const col of world.getColumns()) {
      const c = col.column
      const orig = c.getBlock.bind(c)
      c.getBlock = (p) => { chunkReads++; return orig(p) }
    }
  }

  const measure = (name, reps, fn) => {
    chunkReads = 0
    const first = fn()
    const reads = chunkReads
    for (let i = 0; i < 3; i++) fn()
    const times = []
    for (let i = 0; i < 9; i++) {
      const t0 = process.hrtime.bigint()
      for (let r = 0; r < reps; r++) {
        const res = fn()
        if (r === 0) assert.deepEqual(res, first)
      }
      times.push(Number(process.hrtime.bigint() - t0) / 1e6 / reps)
    }
    times.sort((a, b) => a - b)
    const pct = p => +times[Math.ceil(times.length * p) - 1].toFixed(4)
    const hash = createHash('sha256').update(JSON.stringify(first)).digest('hex')
    return { name, medianMs: pct(0.5), p95Ms: pct(0.95), reads, hash, summary: first.summary }
  }

  const out = []
  try {
    // 1. S.hazardNear(r=2) x2 (tunnel step: dry + near waterlogged slab + near lava)
    out.push(measure('S.hazardNear(r=2)x3', 50, () => {
      const a = S.hazardNear(new Vec3(1, 20, 0), 2)
      const b = S.hazardNear(new Vec3(5, 20, 2), 2) // detects waterlogged slab at (6,19,3)!
      const c = S.hazardNear(new Vec3(7, 20, 4), 2) // detects lava at (8,19,5) and waterlogged slab!
      assert.deepEqual(a, { lava: false, water: false, sculk: false })
      assert.deepEqual(b, { lava: false, water: true, sculk: false })
      assert.deepEqual(c, { lava: true, water: true, sculk: false })
      return { a, b, c, summary: { waterloggedDetected: b.water, lavaDetected: c.lava } }
    }))

    // 2. S.seen(ORE_RE) underground
    bot.entity.position = new Vec3(3.5, 20, 0.5)
    out.push(measure('S.seen(ORE_RE)', 25, () => {
      const ores = S.seen(S.consts.ORE_RE, { radius: 8, needSight: true })
      assert.ok(!ores.some(b => b.position.z === -3 || b.position.y === 18), 'buried ores stay unseen')
      const coords = ores.map(b => [b.position.x, b.position.y, b.position.z, b.name])
      return { coords, summary: { count: coords.length } }
    }))

    // 3. S.seen(LOG_RE) surface forest
    bot.entity.position = new Vec3(0.5, 64, 0.5)
    out.push(measure('S.seen(LOG_RE)', 25, () => {
      const logs = S.seen(S.consts.LOG_RE, { radius: 24, needSight: true })
      const coords = logs.map(b => [b.position.x, b.position.y, b.position.z, b.name])
      return { coords, summary: { count: coords.length } }
    }))

    // 4. GoalLookAtBlock search to a tree log (using S.lookGoal if present, else stock GoalLookAtBlock)
    bot.entity.position = new Vec3(0.5, 64, 0.5)
    out.push(measure('GoalLookAtBlock(log)', 15, () => {
      const target = new Vec3(10, 65, 4)
      const g = S.lookAtGoal ? S.lookAtGoal(target, 4.2) : new goals.GoalLookAtBlock(target, bot.world, { reach: 4.2 })
      let result
      for (const step of bot.pathfinder.getPathFromTo(mv, bot.entity.position, g, { timeout: 4000, tickTimeout: 40 })) {
        result = step.result
      }
      assert.equal(result.status, 'success')
      const pathCoords = result.path.map(n => [n.x, n.y, n.z])
      return { status: result.status, len: pathCoords.length, cost: +result.cost.toFixed(6), pathCoords, summary: { len: pathCoords.length, visited: result.visitedNodes } }
    }))

    // 5. DoorTender.upcoming() across 20 walking ticks along corridor
    bot.entity.position = new Vec3(-8.5, 20, 0.5)
    doors.livePath = Array.from({ length: 16 }, (_, i) => new Vec3(-8 + i + 0.5, 20, 0.5))
    out.push(measure('DoorTender.upcoming(x20)', 25, () => {
      let total = 0
      for (let t = 0; t < 20; t++) total += doors.upcoming().size
      return { total, summary: { doors: total } }
    }))
  } finally {
    handle.restore()
  }
  return out
}

function main() {
  const baselinePath = process.argv[2]
  const baseline = baselinePath && fs.readFileSync(baselinePath, 'utf8').trim().split(/\r?\n/).map(l => JSON.parse(l))
  const timed = runCases(false)
  const profiled = runCases(true)
  for (let i = 0; i < timed.length; i++) {
    const row = { ...timed[i], reads: profiled[i].reads }
    assert.equal(profiled[i].hash, timed[i].hash, 'profiled parity ' + row.name)
    if (baseline) {
      const b = baseline.find(x => x.name === row.name)
      assert.equal(row.hash, b.hash, 'baseline hash mismatch on ' + row.name)
    }
    console.log(JSON.stringify(row))
  }
}
main()
