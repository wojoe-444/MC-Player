'use strict'
// Benchmark & profiler for brain/memory/world observation and brain/los.js visibility hot paths.
// Uses real prismarine-world / prismarine-chunk / prismarine-block / prismarine-registry (1.21.6)
// on synthetic terrain with a minimal bot. No server, no network, no live data.
const fs = require('fs')
const os = require('os')
const path = require('path')
const EventEmitter = require('events')
const { performance } = require('perf_hooks')
const { Vec3 } = require('vec3')

const registry = require('prismarine-registry')('1.21.6')
const Chunk = require('prismarine-chunk')(registry)
const World = require('prismarine-world')(registry)

const W = require('../brain/memory/world')
const { createObserver } = require('../brain/memory/world/observer')
const { createHash } = require('node:crypto')

const STATE_CACHE = new Map()
function stateIdOf(name) {
  let id = STATE_CACHE.get(name)
  if (id !== undefined) return id
  const b = registry.blocksByName[name]
  if (!b) throw new Error('unknown block: ' + name)
  id = b.defaultState
  STATE_CACHE.set(name, id)
  return id
}

function makePrismarineWorld(minCx, maxCx, minCz, maxCz, { skyLight = 15, blockLight = 0 } = {}) {
  const world = new World(null, null, 0).sync
  const loadedCols = new Map()
  for (let cx = minCx; cx <= maxCx; cx++) {
    for (let cz = minCz; cz <= maxCz; cz++) {
      const col = new Chunk({ minY: -64, worldHeight: 384 })
      world.setColumn(cx, cz, col, false)
      loadedCols.set(`${cx},${cz}`, col)
    }
  }
  const p = new Vec3(0, 0, 0)
  function setBlock(x, y, z, name, { bl = blockLight, sl = skyLight } = {}) {
    const cx = x >> 4, cz = z >> 4
    const col = world.getColumn(cx, cz)
    if (!col) return
    p.x = x & 15; p.y = y; p.z = z & 15
    col.setBlockStateId(p, stateIdOf(name))
    if (bl != null) col.setBlockLight(p, bl)
    if (sl != null) col.setSkyLight(p, sl)
  }
  function fill(x0, y0, z0, x1, y1, z1, name, lightOpts) {
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        for (let z = z0; z <= z1; z++) setBlock(x, y, z, name, lightOpts)
      }
    }
  }
  function setLightBox(x0, y0, z0, x1, y1, z1, bl, sl) {
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        for (let z = z0; z <= z1; z++) {
          const col = world.getColumn(x >> 4, z >> 4)
          if (!col) continue
          p.x = x & 15; p.y = y; p.z = z & 15
          if (bl != null) col.setBlockLight(p, bl)
          if (sl != null) col.setSkyLight(p, sl)
        }
      }
    }
  }
  function unload(cx, cz) { world.unloadColumn(cx, cz) }
  function reload(cx, cz) { const col = loadedCols.get(`${cx},${cz}`); if (col) world.setColumn(cx, cz, col, false) }
  return { world, setBlock, fill, setLightBox, unload, reload, loadedCols }
}

function makeBot(world, { pos = [0.5, 64, 0.5], username = 'Bench', dim = 'overworld' } = {}) {
  const bot = new EventEmitter()
  bot.username = username
  bot.version = '1.21.6'
  bot.registry = registry
  bot.entity = { position: new Vec3(...pos), height: 1.8, yaw: 0, pitch: 0 }
  bot.game = { dimension: dim, minY: -64, height: 384 }
  bot.spawnPoint = { x: 0, y: 64, z: 0 }
  bot.entities = {}
  bot.world = world
  bot.blockAt = pt => world.getBlock(pt)
  bot.findBlocks = () => { throw new Error('unexpected scan') }
  return bot
}

function summarize(times) {
  if (!times.length) return { n: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, totalMs: 0 }
  const s = times.slice().sort((a, b) => a - b)
  const total = s.reduce((a, b) => a + b, 0)
  const at = (q) => s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))]
  return {
    n: s.length,
    meanMs: +(total / s.length).toFixed(3),
    p50Ms: +at(0.5).toFixed(3),
    p95Ms: +at(0.95).toFixed(3),
    p99Ms: +at(0.99).toFixed(3),
    maxMs: +s[s.length - 1].toFixed(3),
    totalMs: +total.toFixed(2)
  }
}

function mkTmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'wm-bench-')) }
function rmTmp(d) { try { fs.rmSync(d, { recursive: true, force: true }) } catch {} }

function buildOpenTerrain() {
  const pw = makePrismarineWorld(-3, 3, -3, 3, { skyLight: 15, blockLight: 0 })
  pw.fill(-40, 60, -40, 40, 62, 40, 'stone', { bl: 0, sl: 0 })
  pw.fill(-40, 63, -40, 40, 63, 40, 'grass_block', { bl: 0, sl: 15 })
  // Light the air volume above ground so skyLight=15 matches daylight
  pw.setLightBox(-40, 64, -40, 40, 82, 40, 0, 15)
  // River along z = 12..16
  pw.fill(-30, 63, 12, 30, 63, 16, 'water', { bl: 0, sl: 15 })
  // Scattered trees
  for (const [tx, tz] of [[-12, -8], [-6, -15], [8, -10], [16, -6], [-18, 6], [14, 18], [0, -18], [20, 4]]) {
    for (let y = 64; y <= 68; y++) pw.setBlock(tx, y, tz, 'oak_log', { bl: 0, sl: 15 })
    pw.fill(tx - 1, 68, tz - 1, tx + 1, 69, tz + 1, 'oak_leaves', { bl: 0, sl: 15 })
    pw.setBlock(tx, 68, tz, 'oak_log', { bl: 0, sl: 15 })
  }
  // Small cliff with exposed coal and iron
  pw.fill(10, 64, -4, 15, 70, 4, 'stone', { bl: 0, sl: 0 })
  for (const [x, y, z] of [[10, 65, -1], [10, 65, 0], [10, 66, 0], [10, 66, 1]]) pw.setBlock(x, y, z, 'iron_ore', { bl: 0, sl: 0 })
  for (const [x, y, z] of [[10, 67, -2], [10, 68, -2], [10, 67, -3]]) pw.setBlock(x, y, z, 'coal_ore', { bl: 0, sl: 0 })
  // Buried diamond behind cliff wall (MUST NEVER be seen)
  pw.setBlock(12, 65, 0, 'diamond_ore', { bl: 0, sl: 0 })
  return pw
}

function buildOccludedCave() {
  const pw = makePrismarineWorld(-2, 2, -2, 2, { skyLight: 0, blockLight: 0 })
  // Solid rock volume
  pw.fill(-24, 52, -24, 24, 72, 24, 'stone', { bl: 0, sl: 0 })
  // Lit main cavern room x: -5..5, y: 63..67, z: -5..5
  pw.fill(-5, 63, -5, 5, 67, 5, 'air', { bl: 12, sl: 0 })
  // Side tunnel extending +X
  pw.fill(6, 63, -1, 16, 66, 1, 'air', { bl: 10, sl: 0 })
  // Dark unlit alcove extending -X (blockLight=0, skyLight=0)
  pw.fill(-12, 63, -1, -6, 66, 1, 'air', { bl: 0, sl: 0 })
  pw.setBlock(-10, 64, 2, 'emerald_ore', { bl: 0, sl: 0 })
  // Exposed iron & coal veins with buried continuations
  for (const [x, y, z] of [[5, 64, 3], [5, 65, 3], [5, 64, 4], [5, 65, 4]]) pw.setBlock(x, y, z, 'iron_ore')
  for (const [x, y, z] of [[6, 64, 3], [6, 65, 3], [6, 64, 4], [7, 64, 3]]) pw.setBlock(x, y, z, 'iron_ore') // buried
  for (const [x, y, z] of [[-5, 64, 3], [-5, 65, 3], [-5, 64, 4]]) pw.setBlock(x, y, z, 'coal_ore')
  pw.setBlock(-6, 64, 3, 'coal_ore') // buried
  // Buried diamonds
  pw.setBlock(3, 61, 0, 'diamond_ore')
  pw.setBlock(0, 64, 9, 'diamond_ore')
  // Lava pool & chest inside cavern
  pw.setBlock(2, 62, -3, 'lava', { bl: 15, sl: 0 })
  pw.setBlock(3, 62, -3, 'lava', { bl: 15, sl: 0 })
  pw.setBlock(-3, 63, -4, 'chest', { bl: 12, sl: 0 })
  // Hidden cavern behind wall at z=8..14 (occluded from main room)
  pw.fill(-6, 63, 8, 6, 67, 14, 'air', { bl: 12, sl: 0 })
  for (let x = -5; x <= 5; x++) {
    for (let y = 63; y <= 66; y++) {
      pw.setBlock(x, y, 15, (x + y) % 2 === 0 ? 'iron_ore' : 'coal_ore')
    }
  }
  return pw
}

function buildDenseResources() {
  const pw = makePrismarineWorld(-2, 2, -2, 2, { skyLight: 15, blockLight: 0 })
  pw.fill(-28, 61, -28, 28, 62, 28, 'stone', { bl: 0, sl: 0 })
  pw.fill(-28, 63, -28, 28, 63, 28, 'grass_block', { bl: 0, sl: 15 })
  pw.setLightBox(-28, 64, -28, 28, 82, 28, 0, 15)
  // Dense grove of 48 trees within sight range
  for (let tx = -18; tx <= 18; tx += 6) {
    for (let tz = -18; tz <= 18; tz += 6) {
      if (Math.abs(tx) <= 3 && Math.abs(tz) <= 3) continue
      for (let y = 64; y <= 69; y++) pw.setBlock(tx, y, tz, (tx + tz) % 12 === 0 ? 'birch_log' : 'oak_log', { bl: 0, sl: 15 })
    }
  }
  // Pond of water + small lava pit + wheat patch + exposed iron/copper wall
  pw.fill(-10, 63, 4, -4, 63, 10, 'water', { bl: 0, sl: 15 })
  pw.fill(5, 63, 5, 8, 63, 8, 'lava', { bl: 15, sl: 15 })
  pw.fill(-8, 64, -8, -4, 64, -4, 'wheat', { bl: 0, sl: 15 })
  pw.fill(10, 64, -6, 12, 68, 6, 'stone', { bl: 0, sl: 0 })
  for (let z = -5; z <= 5; z++) {
    for (let y = 64; y <= 67; y++) {
      pw.setBlock(10, y, z, (y + z) % 2 === 0 ? 'iron_ore' : 'copper_ore', { bl: 0, sl: 0 })
    }
  }
  pw.setBlock(11, 65, 0, 'diamond_ore', { bl: 0, sl: 0 }) // buried behind ore wall
  return pw
}


const scenes = {
  open: buildOpenTerrain,
  cave: buildOccludedCave,
  dense: buildDenseResources,
  churn: buildOpenTerrain
}

function run(name, { reference = false, steps = 60, profile = false } = {}) {
  const pw = scenes[name]()
  const bot = makeBot(pw.world)
  // An instance override forces the public, unoptimized world path.
  if (reference) pw.world.raycast = pw.world.raycast.bind(pw.world)
  let reads = 0
  if (profile) {
    for (const col of pw.loadedCols.values()) {
      const get = col.getBlock.bind(col)
      col.getBlock = p => { reads++; return get(p) }
    }
  }
  const dir = mkTmp()
  let time = 1800000000000
  const now = () => time
  const api = { worldId: 'bench-' + name, now }
  const { mem } = W.attach({ bot, api, dir, observe: false, legacy: false })
  try {
    // Fixed work even if the host pauses. Keep production ray count, range and probe limits.
    const obs = createObserver({ bot, mem, now, cfg: { budgetMs: Infinity } })
    const times = [], hash = createHash('sha256')
    for (let i = -10; i < steps; i++) {
      time += 2000
      const radius = { open: 8, cave: 2.5, dense: 4, churn: 1 }[name]
      bot.entity.position = new Vec3(Math.cos(i * 0.2) * radius, name === 'cave' ? 63 : 64, Math.sin(i * 0.2) * radius)
      if (name === 'churn') {
        if (i % 20 === 5) pw.unload(0, -1)
        if (i % 20 === 10) pw.reload(0, -1)
        if (i % 20 === 12) pw.setBlock(10, 65, -1, i % 40 === 12 ? 'air' : 'iron_ore')
      }
      if (i === 0) reads = 0
      const start = performance.now()
      obs.sample()
      if (i >= 0) times.push(performance.now() - start)
      if (obs.stats.errors || obs.stats.budgetCuts) throw Error(obs.stats.lastError || 'budget cut')
      hash.update(JSON.stringify([mem.data.cells, obs.stats]))
    }
    if (mem.recall({ resource: 'diamond' }).verdict !== 'unseen') throw Error('hidden diamond')
    return { name, ...summarize(times), reads: profile ? reads : undefined, digest: hash.digest('hex') }
  } finally {
    W.unregister(dir, mem)
    mem.dispose()
    rmTmp(dir)
  }
}

if (require.main === module) {
  const reference = process.argv.includes('--reference'), profile = process.argv.includes('--profile')
  console.log(JSON.stringify({ node: process.version, cpu: os.cpus()[0].model, reference, profile,
    results: Object.keys(scenes).map(name => run(name, { reference, profile })) }))
}

module.exports = { run, makePrismarineWorld, makeBot, buildOccludedCave }
