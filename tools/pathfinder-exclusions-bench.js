'use strict'
// Benchmark for brain/autopilot/plan.js pathfinder Movements.prototype exclusion hooks
// (exclusionStep, exclusionPlace, exclusionBreak / S.isEstablished) under real
// mineflayer-pathfinder AStar searches on 1.21.6 Prismarine chunks.
// Serial, offline, deterministic.
//
// Usage:
//   node tools/pathfinder-exclusions-bench.js
//   node tools/pathfinder-exclusions-bench.js --reference
const fs = require('fs')
const os = require('os')
const path = require('path')
const { EventEmitter } = require('events')
const { performance } = require('perf_hooks')
const { createHash } = require('node:crypto')
const { Vec3 } = require('vec3')

const VERSION = '1.21.6'
const registry = require('prismarine-registry')(VERSION)
const Chunk = require('prismarine-chunk')(registry)
const World = require('prismarine-world')(registry)
const mineflayerBlocks = require('mineflayer/lib/plugins/blocks')
const { Movements, goals } = require('mineflayer-pathfinder')
const AStar = require('mineflayer-pathfinder/lib/astar')
const Move = require('mineflayer-pathfinder/lib/move')

const makeSkills = require('../brain/autopilot/skills')
const makeGoals = require('../brain/autopilot/goals')
const makePlan = require('../brain/autopilot/plan')

const REFERENCE = process.argv.includes('--reference')

function makeTerrainBot (reference) {
  const bot = new EventEmitter()
  bot.version = VERSION
  bot.registry = registry
  bot.game = { minY: -64, height: 384 }
  bot._client = new EventEmitter()
  bot._disableFastScan = !!reference
  bot.entity = { position: new Vec3(0.5, 66, 0.5), onGround: true, yaw: 0, eyeHeight: 1.62 }
  bot.entities = { 1: bot.entity }
  bot.time = { day: 5, timeOfDay: 4000 }
  bot.health = 20
  bot.food = 20
  bot.username = 'OzoGo444'
  bot.isSleeping = false
  bot.inventory = {
    slots: new Array(46).fill(null),
    emptySlotCount: () => 20,
    items: () => [
      { name: 'iron_pickaxe', count: 1, type: registry.itemsByName.iron_pickaxe.id },
      { name: 'cobblestone', count: 64, type: registry.itemsByName.cobblestone.id }
    ]
  }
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
  const water = registry.blocksByName.water.defaultState
  const berry = registry.blocksByName.sweet_berry_bush.defaultState
  const bed = registry.blocksByName.red_bed.defaultState
  const tmp = new Vec3(0, 0, 0)

  for (let cx = -3; cx <= 3; cx++) {
    for (let cz = -3; cz <= 3; cz++) {
      const col = new Chunk({ minY: -64, worldHeight: 384 })
      for (let x = 0; x < 16; x++) {
        for (let z = 0; z < 16; z++) {
          const wx = cx * 16 + x, wz = cz * 16 + z
          const hill = Math.round(Math.sin(wx * 0.15) * 2 + Math.cos(wz * 0.15) * 2)
          const topY = 63 + hill
          for (let y = 55; y < topY; y++) { tmp.x = x; tmp.y = y; tmp.z = z; col.setBlockStateId(tmp, stone) }
          tmp.x = x; tmp.y = topY; tmp.z = z; col.setBlockStateId(tmp, grass)
        }
      }
      world.setColumn(cx, cz, col, false)
    }
  }
  const set = (x, y, z, id) => {
    const col = world.getColumn(x >> 4, z >> 4)
    if (col) col.setBlockStateId(new Vec3(x & 15, y, z & 15), id)
  }
  set(-2, 66, 0, bed)
  for (let z = -14; z <= 14; z++) {
    if (z === 14) continue
    for (let y = 62; y <= 69; y++) set(15, y, z, stone)
  }
  for (let z = -8; z <= 8; z++) set(8, 65, z, berry)
  for (let x = 22; x <= 25; x++) for (let z = -10; z <= 10; z++) set(x, 63, z, water)
  // Walled-off pocket for bounded-timeout / deep-exploration A* test
  for (let x = -18; x <= -12; x++) for (let z = -3; z <= 3; z++) {
    if (x === -18 || x === -12 || z === -3 || z === 3) {
      for (let y = 60; y <= 70; y++) set(x, y, z, stone)
    }
  }
  return bot
}

function stats (arr) {
  const s = arr.slice().sort((a, b) => a - b)
  const mean = s.reduce((a, b) => a + b, 0) / s.length
  const p95 = s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]
  const max = s[s.length - 1]
  return { mean: +mean.toFixed(2), p95: +p95.toFixed(2), max: +max.toFixed(2) }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-ex-bench-'))
const prevReg = process.env.BOT_REGISTRY
process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
const bot = makeTerrainBot(REFERENCE)
const api = {
  statePath: (f) => path.join(dir, f),
  profile: { get: () => ({ role: 'hillclimber', steps: null }) },
  say () {}, log () {}
}
const S = makeSkills({ bot, api, log () {} })
clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
const G = makeGoals(S, {}, api, () => {})
G.state.home = [-2, 66, 0]
G.state.farm = Array.from({ length: 80 }, (_, i) => [40 + (i % 10), 63, -20 + Math.floor(i / 10)])
makePlan(G, S, {}, api, () => {})

const SCENES = [
  { name: 'detour-walk-dig-false', dig: false, goal: new goals.GoalNear(32, 64, 0, 1), warmup: 1, samples: 5 },
  { name: 'detour-dig-and-place', dig: true, goal: new goals.GoalNear(32, 64, 0, 1), warmup: 1, samples: 5 },
  { name: 'long-berry-wall-detour', dig: false, goal: new goals.GoalNear(28, 64, -14, 1), warmup: 1, samples: 5 }
]

const out = []
for (const sc of SCENES) {
  const m = new Movements(bot)
  m.canDig = sc.dig
  m.allow1by1towers = sc.dig
  m.scafoldingBlocks = [registry.blocksByName.cobblestone.id]
  const times = []
  const hash = createHash('sha256')
  let lastMeta = null
  for (let i = 0; i < sc.warmup + sc.samples; i++) {
    const start = new Move(0, 66, 0, 64, 0)
    const t0 = performance.now()
    const astar = new AStar(start, m, sc.goal, 8000, 8000)
    const res = astar.compute()
    const dt = performance.now() - t0
    if (i === sc.warmup) {
      lastMeta = { status: res.status, visited: res.visitedNodes, len: res.path.length, cost: +res.cost.toFixed(3) }
      hash.update(JSON.stringify({
        ...lastMeta,
        path: res.path.map(n => [n.x, n.y, n.z])
      }))
    }
    if (i >= sc.warmup) times.push(dt)
  }
  out.push({
    scene: sc.name,
    mode: REFERENCE ? 'reference' : 'optimized',
    digest: hash.digest('hex').slice(0, 16),
    ...lastMeta,
    ms: stats(times)
  })
}

console.log(JSON.stringify(out, null, 2))
try { G.dispose && G.dispose() } catch {}
if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg
fs.rmSync(dir, { recursive: true, force: true })
