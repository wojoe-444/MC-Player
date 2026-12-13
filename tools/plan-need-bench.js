'use strict'
// Benchmark for ordinary autopilot plan.js / goals.js need() and G.pick() block scans.
// Uses real prismarine-world / prismarine-chunk / prismarine-registry (1.21.6) and stock
// mineflayer blocks plugin on synthetic chunks. Serial, offline, deterministic.
//
// Usage:
//   node tools/plan-need-bench.js
//   node tools/plan-need-bench.js --reference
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

const makeSkills = require('../brain/autopilot/skills')
const makeGoals = require('../brain/autopilot/goals')
const makePlan = require('../brain/autopilot/plan')

const REFERENCE = process.argv.includes('--reference')

function makeWorldBot ({
  radiusChunks = 4,
  withBed = true,
  withChests = 6,
  wheatCount = 36,
  ripeWheat = 2,
  berryCount = 16,
  ripeBerries = 0,
  torchCount = 120,
  crowdedTorchPair = false,
  furnaceAt = [4, 64, 0],
  tableAt = [3, 64, 0],
  withLogs = true,
  reference = false
} = {}) {
  const bot = new EventEmitter()
  bot.version = VERSION
  bot.registry = registry
  bot.game = { minY: -64, height: 384 }
  bot._client = new EventEmitter()
  bot._disableFastScan = !!reference
  bot.entity = { position: new Vec3(0.5, 64, 2.5), onGround: true, yaw: 0, eyeHeight: 1.62 }
  bot.entities = { 1: bot.entity }
  bot.time = { day: 5, timeOfDay: 4000 }
  bot.health = 20
  bot.food = 20
  bot.username = 'BenchBot'
  bot.isSleeping = false
  bot.inventory = {
    slots: new Array(46).fill(null),
    emptySlotCount: () => 20,
    items: () => [
      { name: 'iron_pickaxe', count: 2, type: 1 },
      { name: 'stone_axe', count: 1, type: 2 },
      { name: 'stone_sword', count: 1, type: 3 },
      { name: 'torch', count: 32, type: 4 },
      { name: 'bread', count: 16, type: 5 },
      { name: 'oak_log', count: 16, type: 6 },
      { name: 'cobblestone', count: 32, type: 7 },
      { name: 'shield', count: 1, type: 8 },
      { name: 'crafting_table', count: 1, type: 9 },
      { name: 'iron_ingot', count: 36, type: 10 },
      { name: 'wheat_seeds', count: 8, type: 11 },
      { name: 'ladder', count: 32, type: 12 }
    ]
  }
  bot.getEquipmentDestSlot = (s) => ({ head: 5, torso: 6, legs: 7, feet: 8, 'off-hand': 45 }[s])
  bot.inventory.slots[45] = { name: 'shield', count: 1, type: 8 }
  bot.pathfinder = { setMovements () {}, setGoal () {} }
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

  const stoneId = registry.blocksByName.stone.defaultState
  const dirtId = registry.blocksByName.dirt.defaultState
  const grassId = registry.blocksByName.grass_block.defaultState
  const torchId = registry.blocksByName.torch.defaultState
  const wallTorchId = registry.blocksByName.wall_torch.defaultState
  const chestId = registry.blocksByName.chest.defaultState
  const bedId = registry.blocksByName.red_bed.defaultState
  const farmlandId = registry.blocksByName.farmland.defaultState
  const furnaceId = registry.blocksByName.furnace.defaultState
  const tableId = registry.blocksByName.crafting_table.defaultState
  const logId = registry.blocksByName.oak_log.defaultState
  const leavesId = registry.blocksByName.oak_leaves.defaultState
  const wheatMin = registry.blocksByName.wheat.minStateId
  const berryMin = registry.blocksByName.sweet_berry_bush.minStateId
  const waterId = registry.blocksByName.water.defaultState

  const tmp = new Vec3(0, 0, 0)
  for (let cx = -radiusChunks; cx <= radiusChunks; cx++) {
    for (let cz = -radiusChunks; cz <= radiusChunks; cz++) {
      const col = new Chunk({ minY: -64, worldHeight: 384 })
      for (let x = 0; x < 16; x++) {
        for (let z = 0; z < 16; z++) {
          for (let y = 40; y <= 60; y++) { tmp.x = x; tmp.y = y; tmp.z = z; col.setBlockStateId(tmp, stoneId) }
          tmp.x = x; tmp.z = z
          tmp.y = 61; col.setBlockStateId(tmp, dirtId)
          tmp.y = 62; col.setBlockStateId(tmp, dirtId)
          tmp.y = 63; col.setBlockStateId(tmp, grassId)
        }
      }
      world.setColumn(cx, cz, col, false)
    }
  }

  const set = (x, y, z, stateId) => {
    const col = world.getColumn(x >> 4, z >> 4)
    if (!col) return
    col.setBlockStateId(new Vec3(x & 15, y, z & 15), stateId)
  }

  if (withBed) { set(0, 64, 0, bedId); set(1, 64, 0, bedId) }
  if (tableAt) set(tableAt[0], tableAt[1], tableAt[2], tableId)
  if (furnaceAt) set(furnaceAt[0], furnaceAt[1], furnaceAt[2], furnaceId)
  for (let i = 0; i < withChests; i++) set(-4 + (i % 3), 64, -3 - Math.floor(i / 3), chestId)
  let placedWheat = 0
  for (let dx = 10; dx < 18 && placedWheat < wheatCount; dx++) {
    for (let dz = -4; dz <= 4 && placedWheat < wheatCount; dz++) {
      set(dx, 63, dz, farmlandId)
      set(dx, 64, dz, wheatMin + (placedWheat < ripeWheat ? 7 : 3))
      placedWheat++
    }
  }
  for (let i = 0; i < berryCount; i++) {
    set(-14 - (i % 8) * 2, 64, 10 + Math.floor(i / 8) * 3, berryMin + (i < ripeBerries ? 3 : 1))
  }
  let placedTorches = 0
  for (let dx = -44; dx <= 44 && placedTorches < torchCount; dx += 8) {
    for (let dz = -44; dz <= 44 && placedTorches < torchCount; dz += 8) {
      if (Math.hypot(dx, dz) > 46 || (Math.abs(dx) < 5 && Math.abs(dz) < 5)) continue
      set(dx, 64, dz, placedTorches % 5 === 0 ? wallTorchId : torchId)
      placedTorches++
    }
  }
  for (let dx = -36; dx <= 36; dx += 18) for (let dz = -36; dz <= 36; dz += 18) set(dx, 44, dz, torchId)
  if (crowdedTorchPair) { set(16, 64, 16, torchId); set(18, 64, 16, torchId) }
  if (withLogs) {
    for (const [tx, tz] of [[24, 24], [-24, -24], [30, -20], [-30, 20]]) {
      for (let dy = 0; dy < 5; dy++) set(tx, 64 + dy, tz, logId)
      for (let lx = -1; lx <= 1; lx++) for (let lz = -1; lz <= 1; lz++) set(tx + lx, 68, tz + lz, leavesId)
    }
  }
  for (let wx = 18; wx <= 22; wx++) for (let wz = -2; wz <= 2; wz++) set(wx, 63, wz, waterId)
  return { bot, world }
}

const SCENES = [
  {
    name: 'stocked-day-base',
    botOpts: { withBed: true, withChests: 6, wheatCount: 36, ripeWheat: 2, berryCount: 16, ripeBerries: 0, torchCount: 120, crowdedTorchPair: false },
    stateInit: { home: [0, 64, 0], lightAt: Date.now() + 9999999, shelterPauseUntil: Date.now() + 9999999, farm: Array.from({ length: 16 }, (_, i) => [10 + (i % 4), 63, -2 + Math.floor(i / 4)]) },
    warmup: 2,
    samples: 8
  },
  {
    name: 'no-home-bed-yet',
    botOpts: { withBed: false, withChests: 0, wheatCount: 0, berryCount: 0, torchCount: 40, furnaceAt: null },
    stateInit: {},
    warmup: 1,
    samples: 5
  },
  {
    name: 'crowded-torches-ripe-crops',
    botOpts: { withBed: true, withChests: 4, wheatCount: 48, ripeWheat: 5, berryCount: 20, ripeBerries: 3, torchCount: 160, crowdedTorchPair: true, furnaceAt: null },
    stateInit: { home: [0, 64, 0], lightAt: Date.now() + 9999999, farm: Array.from({ length: 16 }, (_, i) => [10 + (i % 4), 63, -2 + Math.floor(i / 4)]) },
    warmup: 2,
    samples: 8
  }
]

function stats (arr) {
  const s = arr.slice().sort((a, b) => a - b)
  const mean = s.reduce((a, b) => a + b, 0) / s.length
  const p95 = s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]
  const max = s[s.length - 1]
  return { mean: +mean.toFixed(3), p95: +p95.toFixed(3), max: +max.toFixed(3) }
}

function runScene (scene) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-need-bench-'))
  const prevReg = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  const { bot } = makeWorldBot({ ...scene.botOpts, reference: REFERENCE })
  const api = {
    statePath: (f) => path.join(dir, f),
    profile: { get: () => ({ role: 'hillclimber', steps: null }) },
    say () {}, log () {}
  }
  const S = makeSkills({ bot, api, log () {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  const G = makeGoals(S, {}, api, () => {})
  Object.assign(G.state, JSON.parse(JSON.stringify(scene.stateInit)))
  makePlan(G, S, {}, api, () => {})

  const hash = createHash('sha256')
  const pickTimes = []
  const needAllTimes = []
  const hotNeed = {}

  for (let i = 0; i < scene.warmup + scene.samples; i++) {
    delete G.state._ripeAt
    delete G.state._shelterAt
    const t0 = performance.now()
    const picked = G.pick()
    const pickDt = performance.now() - t0

    const snap = {}
    let allDt = 0
    for (const s of G.steps) {
      delete G.state._ripeAt
      const st0 = performance.now()
      const val = !!s.need()
      const sdt = performance.now() - st0
      allDt += sdt
      snap[s.id] = val
      if (i >= scene.warmup) {
        if (!hotNeed[s.id]) hotNeed[s.id] = []
        hotNeed[s.id].push(sdt)
      }
    }
    hash.update(JSON.stringify({ picked: picked ? picked.id : null, snap }))
    if (i >= scene.warmup) {
      pickTimes.push(pickDt)
      needAllTimes.push(allDt)
    }
  }

  const topSteps = Object.entries(hotNeed)
    .map(([id, arr]) => ({ id, mean: stats(arr).mean, max: stats(arr).max }))
    .sort((a, b) => b.mean - a.mean)
    .slice(0, 6)

  try { G.dispose && G.dispose() } catch {}
  if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg
  fs.rmSync(dir, { recursive: true, force: true })

  return {
    scene: scene.name,
    mode: REFERENCE ? 'reference' : 'optimized',
    digest: hash.digest('hex').slice(0, 16),
    pick: stats(pickTimes),
    allNeeds: stats(needAllTimes),
    topSteps
  }
}

const out = SCENES.map(runScene)
console.log(JSON.stringify(out, null, 2))
