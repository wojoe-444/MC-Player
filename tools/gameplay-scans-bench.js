'use strict'
// Benchmark for core gameplay world scans across crafting/find.js, autopilot/site.js,
// treefarm/engine.js, and routines/farm.js on real 1.21.6 Prismarine chunks.
// Serial, offline, deterministic.
//
// Usage:
//   node tools/gameplay-scans-bench.js
//   node tools/gameplay-scans-bench.js --reference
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

const createFinder = require('../brain/crafting/find')
const makeSite = require('../brain/autopilot/site')
const makeSkills = require('../brain/autopilot/skills')

const REFERENCE = process.argv.includes('--reference')

function makeWorldBot (reference) {
  const bot = new EventEmitter()
  bot.version = VERSION
  bot.registry = registry
  bot.game = { minY: -64, height: 384, dimension: 'overworld' }
  bot._client = new EventEmitter()
  bot._disableFastScan = !!reference
  bot.entity = { position: new Vec3(0.5, 64, 0.5), onGround: true, yaw: 0, eyeHeight: 1.62 }
  bot.entities = { 1: bot.entity }
  bot.time = { day: 5, timeOfDay: 4000 }
  bot.health = 20
  bot.food = 20
  bot.username = 'Smeo444'
  bot.isSleeping = false
  bot.inventory = { slots: new Array(46).fill(null), emptySlotCount: () => 20, items: () => [] }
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

  const stone = registry.blocksByName.stone.defaultState
  const grass = registry.blocksByName.grass_block.defaultState
  const birchLog = registry.blocksByName.birch_log.defaultState
  const birchLeaves = registry.blocksByName.birch_leaves.defaultState
  const craftingTable = registry.blocksByName.crafting_table.defaultState
  const chest = registry.blocksByName.chest.defaultState
  const tmp = new Vec3(0, 0, 0)

  // 11x11 chunks ([-80..95]) to exercise radius-64 and radius-96/128 scans realistically
  for (let cx = -5; cx <= 5; cx++) {
    for (let cz = -5; cz <= 5; cz++) {
      const col = new Chunk({ minY: -64, worldHeight: 384 })
      for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) {
        for (let y = 58; y <= 62; y++) { tmp.x = x; tmp.y = y; tmp.z = z; col.setBlockStateId(tmp, stone) }
        tmp.x = x; tmp.y = 63; tmp.z = z; col.setBlockStateId(tmp, grass)
      }
      world.setColumn(cx, cz, col, false)
    }
  }
  const set = (x, y, z, id) => {
    const col = world.getColumn(x >> 4, z >> 4)
    if (col) col.setBlockStateId(new Vec3(x & 15, y, z & 15), id)
  }

  // Birch farm site box [-12..12, 64..74, -12..12] with 12 birch trees
  for (let tx = -10; tx <= 10; tx += 5) {
    for (let tz = -10; tz <= 10; tz += 10) {
      for (let y = 64; y <= 69; y++) set(tx, y, tz, birchLog)
      for (let lx = -1; lx <= 1; lx++) for (let lz = -1; lz <= 1; lz++) set(tx + lx, 69, tz + lz, birchLeaves)
    }
  }
  set(55, 64, 55, craftingTable)
  set(-40, 64, 40, chest)
  return bot
}

function stats (arr) {
  const s = arr.slice().sort((a, b) => a - b)
  const mean = s.reduce((a, b) => a + b, 0) / s.length
  const max = s[s.length - 1]
  return { mean: +mean.toFixed(2), max: +max.toFixed(2) }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-scan-bench-'))
const bot = makeWorldBot(REFERENCE)

// 1) crafting/find.js search('diamond_ore') (radius 128, 0 hits -> full loaded volume!)
//    and search('birch_log') (radius 128, multiple hits)
const finder = createFinder({
  api: { bot, now: Date.now, say () {} },
  chests: { entries: () => [] },
  config: { findRadius: 128, findBlockCount: 600 },
  outFile: null
})

// 2) autopilot/site.js site-work.need() (radius 48, count 1000)
const siteCfg = {
  name: 'birch-farm',
  box: { x0: -12, x1: 12, y0: 64, y1: 74, z0: -12, z1: 12 },
  gate: [0, 64, 14],
  log: 'birch_log',
  leaves: 'birch_leaves',
  sapling: 'birch_sapling',
  spots: []
}
fs.writeFileSync(path.join(dir, 'site.json'), JSON.stringify(siteCfg))
const api = { statePath: (f) => path.join(dir, f), say () {}, log () {} }
const S = makeSkills({ bot, api, log () {} })
clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
const G = { state: {}, note () {}, save () {} }
const siteStep = makeSite(G, S, {}, api, () => {})

const benches = [
  {
    name: 'crafting-find-r128-miss',
    run: () => {
      const r = finder.search('diamond_ore')
      return { total: r.blocksTotal, hits: r.blockHits.length }
    }
  },
  {
    name: 'crafting-find-r128-birch',
    run: () => {
      const r = finder.search('birch_log')
      return { total: r.blocksTotal, hits: r.blockHits.length, first: r.blockHits[0] && [r.blockHits[0].pos.x, r.blockHits[0].pos.y, r.blockHits[0].pos.z] }
    }
  },
  {
    name: 'site-work-need-r48',
    run: () => {
      delete G.state._siteAt
      const due = !!siteStep.need()
      return { due, trees: G.state._siteTrees }
    }
  }
]

const out = []
for (const b of benches) {
  const times = []
  const hash = createHash('sha256')
  const warmup = 1, samples = 4
  for (let i = 0; i < warmup + samples; i++) {
    const t0 = performance.now()
    const res = b.run()
    const dt = performance.now() - t0
    if (i === warmup) hash.update(JSON.stringify(res))
    if (i >= warmup) times.push(dt)
  }
  out.push({
    scene: b.name,
    mode: REFERENCE ? 'reference' : 'optimized',
    digest: hash.digest('hex').slice(0, 16),
    ms: stats(times)
  })
}

console.log(JSON.stringify(out, null, 2))
fs.rmSync(dir, { recursive: true, force: true })
