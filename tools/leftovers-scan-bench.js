'use strict'
// Benchmark for brain/leftovers background scan() on real 1.21.6 Prismarine chunks.
// Serial, offline, deterministic.
//
// Usage:
//   node tools/leftovers-scan-bench.js
//   node tools/leftovers-scan-bench.js --reference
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
const registerLeftovers = require('../brain/leftovers')

const REFERENCE = process.argv.includes('--reference')

function makeForestWorld ({ twoCentres = true, treeSpacing = 11, pillars = 40, reference = false } = {}) {
  const bot = new EventEmitter()
  bot.version = VERSION
  bot.registry = registry
  bot.game = { minY: -64, height: 384 }
  bot._client = new EventEmitter()
  bot._disableFastScan = !!reference
  bot.entity = { position: new Vec3(0.5, 64, 0.5), onGround: true, yaw: 0, eyeHeight: 1.62 }
  bot.username = 'OzoGo444'
  const world = new World(null, null, 0).sync
  bot.world = world
  mineflayerBlocks(bot, { version: VERSION })
  bot.world = world

  const stone = registry.blocksByName.stone.defaultState
  const grass = registry.blocksByName.grass_block.defaultState
  const oakLog = registry.blocksByName.oak_log.defaultState
  const birchLog = registry.blocksByName.birch_log.defaultState
  const oakLeaves = registry.blocksByName.oak_leaves.defaultState
  const cobble = registry.blocksByName.cobblestone.defaultState
  const tmp = new Vec3(0, 0, 0)

  const maxCx = twoCentres ? 5 : 4
  for (let cx = -4; cx <= maxCx; cx++) {
    for (let cz = -4; cz <= 4; cz++) {
      const col = new Chunk({ minY: -64, worldHeight: 384 })
      for (let x = 0; x < 16; x++) {
        for (let z = 0; z < 16; z++) {
          for (let y = 55; y <= 62; y++) { tmp.x = x; tmp.y = y; tmp.z = z; col.setBlockStateId(tmp, stone) }
          tmp.x = x; tmp.y = 63; tmp.z = z; col.setBlockStateId(tmp, grass)
        }
      }
      world.setColumn(cx, cz, col, false)
    }
  }
  const set = (x, y, z, id) => {
    const col = world.getColumn(x >> 4, z >> 4)
    if (!col) return
    col.setBlockStateId(new Vec3(x & 15, y, z & 15), id)
  }

  let treeN = 0
  const maxX = twoCentres ? 66 : 42
  for (let tx = -42; tx <= maxX; tx += treeSpacing) {
    for (let tz = -42; tz <= 42; tz += treeSpacing) {
      treeN++
      const log = treeN % 2 === 0 ? oakLog : birchLog
      const startY = treeN % 17 === 0 ? 66 : 64
      for (let y = startY; y < 70; y++) set(tx, y, tz, log)
      for (let lx = -2; lx <= 2; lx++) for (let lz = -2; lz <= 2; lz++) for (let ly = 68; ly <= 70; ly++) {
        if (lx || lz || ly > 69) set(tx + lx, ly, tz + lz, oakLeaves)
      }
    }
  }

  const fixedNow = 1794000000000
  const oldT = fixedNow - 30 * 60000
  const ledgerCells = []
  for (let i = 0; i < pillars; i++) {
    const px = -30 + (i % 10) * 6, pz = -30 + Math.floor(i / 10) * 15
    for (let dy = 0; dy < 3; dy++) {
      set(px, 64 + dy, pz, cobble)
      ledgerCells.push({ x: px, y: 64 + dy, z: pz, op: 'p', block: 'cobblestone', by: 'OzoGo444', t: oldT })
    }
  }
  const byKey = new Map(ledgerCells.map(c => [`${c.x},${c.y},${c.z}`, c]))
  bot._ledger = {
    near: (c, r) => ledgerCells.filter(x => Math.hypot(x.x - c.x, x.z - c.z) <= r),
    at: (p) => byKey.get(`${p.x},${p.y},${p.z}`) || null
  }
  bot._ap = { G: { state: { home: twoCentres ? [36, 64, 0] : [0, 64, 0] } } }
  return { bot, fixedNow }
}

function stats (arr) {
  const s = arr.slice().sort((a, b) => a - b)
  const mean = s.reduce((a, b) => a + b, 0) / s.length
  const p95 = s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]
  const max = s[s.length - 1]
  return { mean: +mean.toFixed(2), p95: +p95.toFixed(2), max: +max.toFixed(2) }
}

const SCENES = [
  { name: 'forest-two-centres', opts: { twoCentres: true, treeSpacing: 11, pillars: 40 }, warmup: 1, samples: 5 },
  { name: 'dense-grove-single-centre', opts: { twoCentres: false, treeSpacing: 8, pillars: 25 }, warmup: 1, samples: 5 }
]

const results = []
for (const sc of SCENES) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'left-bench-'))
  const { bot, fixedNow } = makeForestWorld({ ...sc.opts, reference: REFERENCE })
  let nowVal = fixedNow
  registerLeftovers({ bot, now: () => nowVal, statePath: (f) => path.join(dir, f), log () {} })

  const times = []
  const hash = createHash('sha256')
  for (let i = 0; i < sc.warmup + sc.samples; i++) {
    nowVal = fixedNow + (i >= 1 ? 6 * 60000 : 0)
    const t0 = performance.now()
    const r = bot._leftovers.scan()
    const dt = performance.now() - t0
    if (i === sc.warmup) {
      hash.update(JSON.stringify({
        seen: r.seen,
        diag: r.diag,
        scaffold: r.scaffold.map(c => ({ id: c.id, n: c.n, h: c.h, kind: c.kind })),
        trees: r.trees.map(c => ({ id: c.id, n: c.n, leaves: c.leaves, species: c.species }))
      }))
    }
    if (i >= sc.warmup) times.push(dt)
  }
  fs.rmSync(dir, { recursive: true, force: true })
  results.push({
    scene: sc.name,
    mode: REFERENCE ? 'reference' : 'optimized',
    digest: hash.digest('hex').slice(0, 16),
    scan: stats(times)
  })
}
console.log(JSON.stringify(results, null, 2))
