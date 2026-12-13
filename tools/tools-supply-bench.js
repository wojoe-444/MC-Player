#!/usr/bin/env node
// Reproducible offline benchmark & exact-parity checker for tool selection,
// mining/autopilot supply checks, skyVisible/torchCrowded/relief scans, and pursue recipe helpers.
'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { performance } = require('node:perf_hooks')
const { Vec3 } = require('vec3')
const mcData = require('minecraft-data')('1.21.6')
const Block = require('prismarine-block')(mcData)
const Chunk = require('prismarine-chunk')('1.21.6')
const World = require('prismarine-world')('1.21.6')
const { Recipe } = require('prismarine-recipe')(mcData)

const { minimumTool } = require('../brain/motor/tooltier')
const makeMiningTools = require('../brain/mining/tools')
const miningCfg = require('../brain/mining/config.json')
const makeSkills = require('../brain/autopilot/skills')
const makeDiscard = require('../brain/autopilot/discard')
const makePursue = require('../brain/autopilot/pursue')

const idOf = (n) => mcData.itemsByName[n].id
const sid = (name) => mcData.blocksByName[name].defaultState

function sha(obj) {
  return createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 16)
}

function timeMedian(fn, warmup = 3, rounds = 9, inner = 1) {
  for (let i = 0; i < warmup; i++) fn()
  const samples = []
  let last
  for (let r = 0; r < rounds; r++) {
    const t0 = performance.now()
    for (let k = 0; k < inner; k++) last = fn()
    samples.push((performance.now() - t0) / inner)
  }
  samples.sort((a, b) => a - b)
  return { ms: samples[samples.length >> 1], last }
}

function buildWorld() {
  const world = new World(null).sync
  const stone = sid('stone'), dirt = sid('dirt'), grass = sid('grass_block')
  for (let cx = -1; cx <= 1; cx++) for (let cz = -1; cz <= 1; cz++) {
    const ch = new Chunk({ minY: -64, worldHeight: 384 })
    for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) {
      for (let y = 0; y < 60; y++) ch.setBlockStateId(new Vec3(x, y, z), stone)
      for (let y = 60; y < 63; y++) ch.setBlockStateId(new Vec3(x, y, z), dirt)
      ch.setBlockStateId(new Vec3(x, 63, z), grass)
    }
    world.setColumn(cx, cz, ch)
  }
  return world
}

function countChunkReads(world, fn) {
  const proto = Chunk.prototype
  const orig = proto.getBlock
  let reads = 0
  proto.getBlock = function (...a) { reads++; return orig.apply(this, a) }
  try { fn() } finally { proto.getBlock = orig }
  return reads
}

function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tools-supply-bench-'))
  try {
    const world = buildWorld()
    const invItems = [
      { name: 'diamond_pickaxe', type: idOf('diamond_pickaxe'), count: 1, durabilityUsed: 50, slot: 8 },
      { name: 'iron_pickaxe', type: idOf('iron_pickaxe'), count: 1, durabilityUsed: 10, slot: 9 },
      { name: 'stone_pickaxe', type: idOf('stone_pickaxe'), count: 1, durabilityUsed: 40, slot: 37 },
      { name: 'wooden_pickaxe', type: idOf('wooden_pickaxe'), count: 1, durabilityUsed: 5, slot: 10 },
      { name: 'wooden_axe', type: idOf('wooden_axe'), count: 1, durabilityUsed: 5, slot: 11 },
      { name: 'stone_sword', type: idOf('stone_sword'), count: 1, durabilityUsed: 12, slot: 36 },
      { name: 'stone_axe', type: idOf('stone_axe'), count: 1, durabilityUsed: 20, slot: 38 },
      { name: 'stone_shovel', type: idOf('stone_shovel'), count: 1, durabilityUsed: 15, slot: 39 },
      { name: 'cobblestone', type: idOf('cobblestone'), count: 64, slot: 40 },
      { name: 'torch', type: idOf('torch'), count: 48, slot: 41 },
      { name: 'bread', type: idOf('bread'), count: 24, slot: 42 },
      { name: 'cooked_beef', type: idOf('cooked_beef'), count: 16, slot: 13 },
      { name: 'beef', type: idOf('beef'), count: 4, slot: 14 },
      { name: 'oak_log', type: idOf('oak_log'), count: 12, slot: 15 },
      { name: 'birch_planks', type: idOf('birch_planks'), count: 8, slot: 16 },
      { name: 'stick', type: idOf('stick'), count: 6, slot: 17 },
      { name: 'coal', type: idOf('coal'), count: 22, slot: 18 },
      { name: 'raw_iron', type: idOf('raw_iron'), count: 14, slot: 19 },
      { name: 'iron_ingot', type: idOf('iron_ingot'), count: 5, slot: 20 },
      { name: 'dirt', type: idOf('dirt'), count: 64, slot: 21 },
      { name: 'gravel', type: idOf('gravel'), count: 32, slot: 22 },
      { name: 'andesite', type: idOf('andesite'), count: 45, slot: 23 },
      { name: 'ladder', type: idOf('ladder'), count: 12, slot: 43 },
      { name: 'crafting_table', type: idOf('crafting_table'), count: 1, slot: 25 },
      { name: 'furnace', type: idOf('furnace'), count: 1, slot: 26 },
      { name: 'poisonous_potato', type: idOf('poisonous_potato'), count: 2, slot: 27 }
    ]

    const bot = {
      version: '1.21.6', registry: mcData, world,
      entity: { position: new Vec3(1.5, 64, 1.5), height: 1.62 },
      game: { dimension: 'minecraft:overworld', height: 384, minY: -64 },
      inventory: { items: () => invItems, emptySlotCount: () => 10, slots: [] },
      blockAt: (p) => world.getBlock(p),
      recipesAll: (id, m) => Recipe.find(id, m),
      clickWindow: async () => {}, equip: async () => {}, on: () => {}, off: () => {},
      entities: {}, health: 20, food: 20
    }
    const api = { statePath: (f) => path.join(tmp, f), say: () => {}, log: () => {} }
    const S = makeSkills({ bot, api, log: () => {} })
    clearInterval(bot._resyncTimer)
    clearInterval(bot._hotbarTimer)
    const G = { state: {}, note: () => {} }
    makeDiscard(G, S, {}, api, () => {})

    const blocks = ['stone', 'deepslate', 'iron_ore', 'deepslate_diamond_ore', 'oak_log', 'dirt', 'gravel', 'obsidian', 'coal_ore']
      .map(n => Block.fromStateId(sid(n), 0))
    const mtools = makeMiningTools({ bot, limits: { minOreUses: 25, minPickUses: 120 } })

    const rMinTool = timeMedian(() => {
      const out = []
      for (let i = 0; i < 20; i++) {
        for (const b of blocks) {
          const it = minimumTool(b, invItems)
          out.push(it ? it.name : null)
        }
      }
      return out
    }, 3, 9, 5)

    const rToolFor = timeMedian(() => {
      const out = []
      for (let i = 0; i < 20; i++) {
        for (const b of blocks) {
          const r = S.toolFor(b)
          out.push([r.best ? r.best.name : null, r.bt, r.hand])
        }
      }
      return out
    }, 3, 9, 5)

    const oreDefs = [miningCfg.ores.coal, miningCfg.ores.iron, miningCfg.ores.diamond]
    const rMineTools = timeMedian(() => {
      const out = []
      for (let i = 0; i < 20; i++) {
        for (const b of blocks) {
          const c = mtools.choose(b)
          out.push([c ? c.name : null, mtools.canHarvest(b), mtools.needTier(b)])
        }
        for (const o of oreDefs) out.push(mtools.shortage(o))
      }
      return out
    }, 3, 9, 5)

    const rSupply = timeMedian(() => {
      const out = []
      for (let i = 0; i < 50; i++) {
        out.push([
          S.toolTier('pickaxe'), S.toolTier('axe'), S.toolTier('sword'), S.toolTier('shovel'),
          S.foodPoints(), S.foodPoints({ usable: true }), S.rawFood(),
          S.junk().map(x => x.name),
          S.fuelPlan(8)
        ])
      }
      return out
    }, 3, 9, 3)

    const rSky = timeMedian(() => {
      const out = []
      bot.entity.position = new Vec3(1.5, 64, 1.5); out.push(S.skyVisible())
      bot.entity.position = new Vec3(1.5, 30, 1.5); out.push(S.skyVisible())
      bot.entity.position = new Vec3(1.5, 64, 1.5)
      return out
    }, 3, 9, 10)
    const skyReads = countChunkReads(world, () => {
      bot.entity.position = new Vec3(1.5, 64, 1.5); S.skyVisible()
      bot.entity.position = new Vec3(1.5, 30, 1.5); S.skyVisible()
      bot.entity.position = new Vec3(1.5, 64, 1.5)
    })

    const rTorch = timeMedian(() => [
      S.torchCrowded(new Vec3(1, 64, 1)),
      S.torchCrowded(new Vec3(2, 64, 2))
    ], 3, 9, 10)
    const torchReads = countChunkReads(world, () => {
      S.torchCrowded(new Vec3(1, 64, 1))
      S.torchCrowded(new Vec3(2, 64, 2))
    })

    fs.writeFileSync(path.join(tmp, 'goals.json'), JSON.stringify(['enchanting_table', 'diamond_pickaxe', 'bookshelf', 'anvil']))
    let boundSupports = null
    let day = false
    const pStep = makePursue(G, S, {}, api, () => {}, {
      forward: null,
      projects: { pursueGoal: () => null, bind: (o) => { boundSupports = o.supports } },
      daylightOk: () => day
    })
    const rPursue = timeMedian(() => {
      const out = []
      day = false
      for (let i = 0; i < 20; i++) out.push(pStep.need())
      for (let i = 0; i < 20; i++) {
        out.push(boundSupports('enchanting_table'), boundSupports('bookshelf'), boundSupports('piston'), boundSupports('shield'), boundSupports('white_bed'))
      }
      return out
    }, 3, 9, 2)

    const rows = [
      ['minimumTool (9 blocks x20)', rMinTool.ms, sha(rMinTool.last), null],
      ['S.toolFor (9 blocks x20)', rToolFor.ms, sha(rToolFor.last), null],
      ['mining/tools (choose+harvest+shortage)', rMineTools.ms, sha(rMineTools.last), null],
      ['supply (toolTier+food+junk+fuel x50)', rSupply.ms, sha(rSupply.last), null],
      ['S.skyVisible (surface+underground)', rSky.ms, sha(rSky.last), skyReads],
      ['S.torchCrowded (2 spots, 5x5x5)', rTorch.ms, sha(rTorch.last), torchReads],
      ['pursue (night need x20 + canSource x20)', rPursue.ms, sha(rPursue.last), null]
    ]
    for (const [label, ms, digest, reads] of rows) {
      console.log(`${label.padEnd(42)} ${ms.toFixed(3).padStart(8)} ms   sha=${digest}${reads != null ? `   chunkReads=${reads}` : ''}`)
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

main()
