'use strict'
// Benchmark for brain/lightup/plan.js, brain/lightup/world.js, and brain/autopilot/lightup.js
// torch scanning & greedy planning. Serial, offline, deterministic, real 1.21.6 Prismarine chunks.
//
// Usage:
//   node tools/lightup-plan-bench.js
//   node tools/lightup-plan-bench.js --reference
const { EventEmitter } = require('events')
const { performance } = require('perf_hooks')
const { createHash } = require('node:crypto')
const { Vec3 } = require('vec3')

const VERSION = '1.21.6'
const registry = require('prismarine-registry')(VERSION)
const Chunk = require('prismarine-chunk')(registry)
const World = require('prismarine-world')(registry)
const mineflayerBlocks = require('mineflayer/lib/plugins/blocks')

const P = require('../brain/lightup/plan')
const makeWorld = require('../brain/lightup/world')
const makeLight = require('../brain/autopilot/light')
const FS = require('../brain/autopilot/fastscan')
const { DENY } = require('../brain/lighting/torches')
const { NOFLOOR } = require('../brain/autopilot/light')

const REFERENCE = process.argv.includes('--reference')

// Exact pre-optimization reference implementations (commit ef08a5f) for matched A/B comparison.
const DIRS = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
const LIQUID = /^(water|lava|bubble_column)$/
const noop = async () => {}

function makeRefWorld (bot, Vec3Ctor, L, lv) {
  const reg = bot.registry
  const scratch = new Vec3Ctor(0, 0, 0)
  const cache = new Map()
  const sidAt = (x, y, z) => { scratch.x = x; scratch.y = y; scratch.z = z; try { return bot.world.getBlockStateId(scratch) } catch { return null } }
  const info = (s) => {
    let c = cache.get(s)
    if (c) return c
    const b = reg.blocksByStateId[s]
    if (!b) c = { open: false, pass: false, floor: false, torchFloor: false }
    else {
      const liquid = LIQUID.test(b.name) || (b.name === 'water')
      c = { open: b.boundingBox === 'empty' && !liquid, pass: (b.boundingBox === 'empty' && b.name !== 'lava') || /^(ladder|scaffolding|.*_door|.*_trapdoor|.*_fence_gate)$/.test(b.name), floor: b.boundingBox === 'block' && !liquid && !NOFLOOR.test(b.name), torchFloor: b.boundingBox === 'block' && !liquid && !DENY.test(b.name) }
    }
    cache.set(s, c); return c
  }
  const loadedCols = new Map()
  const loaded = (x, z) => {
    const k = (x >> 4) * 65536 + (z >> 4)
    let v = loadedCols.get(k)
    if (v === undefined) { try { v = !!(bot.world.getColumn ? bot.world.getColumn(x >> 4, z >> 4) : true) } catch { v = false } loadedCols.set(k, v) }
    return v
  }
  const stat = (x, y, z) => { if (!loaded(x, z)) return null; const s = sidAt(x, y, z); return s == null ? null : info(s) }
  const top = (bot.game && bot.game.height ? bot.game.height + (bot.game.minY || 0) : 320)
  const skyCache = new Map()
  return {
    loaded,
    open: (x, y, z) => { const c = stat(x, y, z); return !!c && c.open },
    pass: (x, y, z) => { const c = stat(x, y, z); return !!c && c.pass },
    floor: (x, y, z) => { const c = stat(x, y, z); return !!c && c.floor },
    torchFloor: (x, y, z) => { const c = stat(x, y, z); return !!c && c.torchFloor },
    level: (x, y, z) => lv.level({ x, y, z }),
    cost: (x, y, z) => (loaded(x, z) ? L.cost(x, y, z) : 99),
    sky: (x, y, z) => {
      const k = x * 65536 + z, c = skyCache.get(k)
      if (c !== undefined && y >= c.y && c.open) return true
      if (c !== undefined && !c.open && y <= c.y) return false
      for (let yy = y + 2; yy < top; yy++) {
        const s = sidAt(x, yy, z); if (s == null) break
        const b = reg.blocksByStateId[s]
        if (b && (b.boundingBox === 'block' || LIQUID.test(b.name))) { skyCache.set(k, { y: yy, open: false }); return false }
      }
      skyCache.set(k, { y, open: true }); return true
    }
  }
}

async function refPlan (w, dark, opts = {}) {
  const torches = (opts.torches || []).map(t => [t[0], t[1], t[2]]), max = opts.max || 24, tick = opts.tick || noop, keepDark = opts.keepDark || null
  const prefer = opts.prefer || (() => 0), spacing = opts.spacing || P.SPACING
  if (!dark.length) return { torches: [], leftover: [], covered: 0, rejected: { leak: 0, floor: 0, spacing: 0 } }
  const center = dark[0], key = P.keyer(center), idx = new Map(dark.map((c, i) => [key(c[0], c[1], c[2]), i]))
  const cap = opts.maxCandidates || 700, step = Math.max(1, Math.ceil(dark.length / cap))
  const rejected = { leak: 0, floor: 0, spacing: 0 }
  const cands = []; let n = 0
  for (let i = 0; i < dark.length; i += (i % 7 === 0 ? 1 : step)) {
    const c = dark[i]
    if (!w.torchFloor(c[0], c[1] - 1, c[2])) { rejected.floor++; continue }
    if (!P.spaced(c, torches, spacing)) { rejected.spacing++; continue }
    const lit = P.flood(w, c, key)
    if (keepDark && lit.cells.some(q => keepDark(q[0], q[1], q[2]))) { rejected.leak++; continue }
    const cover = []
    for (const q of lit.cells) { const j = idx.get(key(q[0], q[1], q[2])); if (j !== undefined) cover.push(j) }
    cands.push({ c, cover })
    if (++n % 40 === 0) await tick()
  }
  const chosen = [], covered = new Set(), stand = torches.slice()
  while (chosen.length < max) {
    let best = null
    for (const cd of cands) {
      if (!P.spaced(cd.c, stand, spacing)) continue
      let gain = 0
      for (const j of cd.cover) if (!covered.has(j)) gain++
      if (gain <= 0) continue
      const score = gain - Math.min(0.99, prefer(cd.c))
      if (!best || score > best.score) best = { cd, gain, score }
    }
    if (!best) break
    chosen.push({ at: best.cd.c, gain: best.gain }); stand.push(best.cd.c)
    for (const j of best.cd.cover) covered.add(j)
    if (covered.size === dark.length) break
  }
  const leftover = []; for (let i = 0; i < dark.length; i++) if (!covered.has(i)) leftover.push(dark[i])
  return { torches: chosen, leftover, covered: covered.size, rejected }
}

async function refConnected (w, start, center, opts = {}) {
  const r = opts.r || 48, dy = opts.dy || 40, tick = opts.tick || noop
  const cx = Math.floor(center[0]), cy = Math.floor(center[1]), cz = Math.floor(center[2])
  const pass = w.pass || w.open
  const key = P.keyer(center), seen = new Set(), stack = [[Math.floor(start[0]), Math.floor(start[1]), Math.floor(start[2])]]
  if (!pass(stack[0][0], stack[0][1], stack[0][2])) return seen
  seen.add(key(...stack[0])); let n = 0
  while (stack.length) {
    const [x, y, z] = stack.pop()
    for (const [ax, ay, az] of DIRS) {
      const nx = x + ax, ny = y + ay, nz = z + az
      if (Math.abs(ny - cy) > dy) continue
      const ddx = nx - cx, ddz = nz - cz
      if (ddx * ddx + ddz * ddz > r * r) continue
      const k = key(nx, ny, nz)
      if (seen.has(k) || !w.loaded(nx, nz) || !pass(nx, ny, nz)) continue
      seen.add(k); stack.push([nx, ny, nz])
    }
    if (++n % 4000 === 0) await tick()
  }
  return seen
}

function makeCaveWorld (radiusChunks = 3) {
  const bot = new EventEmitter()
  bot.version = VERSION
  bot.registry = registry
  bot.game = { minY: -64, height: 384 }
  bot._client = new EventEmitter()
  bot.entity = { position: new Vec3(0.5, 24, 0.5), onGround: true, yaw: 0, eyeHeight: 1.62 }
  const world = new World(null, null, 0).sync
  bot.world = world
  mineflayerBlocks(bot, { version: VERSION })
  bot.world = world

  const stone = registry.blocksByName.stone.defaultState
  const air = registry.blocksByName.air.defaultState
  const torch = registry.blocksByName.torch.defaultState
  const grass = registry.blocksByName.grass_block.defaultState
  const tmp = new Vec3(0, 0, 0)

  for (let cx = -radiusChunks; cx <= radiusChunks; cx++) {
    for (let cz = -radiusChunks; cz <= radiusChunks; cz++) {
      const col = new Chunk({ minY: -64, worldHeight: 384 })
      for (let x = 0; x < 16; x++) {
        for (let z = 0; z < 16; z++) {
          for (let y = 0; y <= 62; y++) { tmp.x = x; tmp.y = y; tmp.z = z; col.setBlockStateId(tmp, stone) }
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
  for (let x = -36; x <= 36; x++) {
    for (let z = -36; z <= 36; z++) {
      const d = Math.hypot(x, z)
      if (d <= 34 && ((x * x + z * z) % 19 > 2)) {
        if (d < 18 || Math.abs(x) < 5 || Math.abs(z) < 5 || Math.abs(x - z) < 5 || Math.abs(x + z) < 5) {
          for (let y = 24; y <= 28; y++) set(x, y, z, air)
        }
      }
    }
  }
  for (let x = -26; x <= 26; x++) {
    for (let z = -26; z <= 26; z++) {
      if (Math.hypot(x, z) <= 24 && (Math.abs(x) < 6 || Math.abs(z) < 6)) {
        for (let y = 34; y <= 37; y++) set(x, y, z, air)
      }
    }
  }
  for (let y = 24; y <= 36; y++) { set(0, y, 0, air); set(1, y, 0, air) }
  for (let x = -40; x <= 40; x += 6) {
    for (let z = -40; z <= 40; z += 6) {
      if (Math.hypot(x, z) <= 42) set(x, 64, z, torch)
    }
  }
  for (const [tx, ty, tz] of [[0, 24, 0], [10, 24, 0], [-10, 24, 0]]) set(tx, ty, tz, torch)
  return bot
}

function makeTicker () {
  let maxGap = 0, last = performance.now(), yields = 0
  return {
    tick () {
      const g = performance.now() - last
      if (g > maxGap) maxGap = g
      yields++
      return new Promise(r => setImmediate(() => { last = performance.now(); r() }))
    },
    finish () {
      const g = performance.now() - last
      if (g > maxGap) maxGap = g
      return { maxGap, yields }
    },
    reset () { maxGap = 0; yields = 0; last = performance.now() }
  }
}

function summarize (arr) {
  const s = arr.slice().sort((a, b) => a - b)
  const mean = s.reduce((a, b) => a + b, 0) / s.length
  const max = s[s.length - 1]
  return { mean: +mean.toFixed(2), max: +max.toFixed(2) }
}

async function runCaveScene () {
  const bot = makeCaveWorld(3)
  const centre = [0, 24, 0]
  const Cv = new Vec3(0, 24, 0)
  const L = makeLight(bot, Vec3)
  const lv = await L.compute(Cv, 40, 24)
  const keepDark = (x, y, z) => Math.abs(x - 15) <= 4 && Math.abs(z - 15) <= 4 && y >= 24 && y <= 27
  const prefer = (c) => Math.hypot(c[0], c[1] - 24, c[2]) / 500
  const planFn = REFERENCE ? refPlan : P.plan
  const connFn = REFERENCE ? refConnected : P.connected
  const worldFn = REFERENCE ? makeRefWorld : makeWorld

  const scanMs = [], connMs = [], fbMs = [], planMs = [], planStalls = [], scanStalls = []
  const hash = createHash('sha256')
  const warmup = 1, samples = 4
  for (let i = 0; i < warmup + samples; i++) {
    const w = worldFn(bot, Vec3, L, lv)
    const tk = makeTicker()
    let t0 = performance.now()
    const sc = await P.scan(w, centre, { r: 40, dy: 24, tick: tk.tick })
    const sDt = performance.now() - t0
    const sGap = tk.finish().maxGap

    tk.reset(); t0 = performance.now()
    const reach = await connFn(w, [0, 24, 0], centre, { r: 40, dy: 24, tick: tk.tick })
    const cDt = performance.now() - t0
    tk.finish()

    const key = P.keyer(centre)
    const dark = sc.cells.filter(c => reach.has(key(c[0], c[1], c[2])))

    t0 = performance.now()
    const foundTorches = REFERENCE
      ? bot.findBlocks({ matching: (b) => b && /^(torch|wall_torch)$/.test(b.name), point: Cv, maxDistance: 55, count: 4000 })
      : FS.findBlocks(bot, { matching: FS.blockIds(bot, /^(torch|wall_torch)$/), point: Cv, maxDistance: 55, count: 4000 })
    const fDt = performance.now() - t0
    const torches = foundTorches.map(t => [t.x, t.y, t.z])

    tk.reset(); t0 = performance.now()
    const pl = await planFn(w, dark, { torches, max: 24, keepDark, prefer, tick: tk.tick })
    const pDt = performance.now() - t0
    const pGap = tk.finish().maxGap

    if (i === warmup) {
      hash.update(JSON.stringify({
        cells: sc.cells.length, sky: sc.sky, reach: reach.size, torches: torches.length,
        planned: pl.torches, covered: pl.covered, leftover: pl.leftover.length, rejected: pl.rejected
      }))
    }
    if (i >= warmup) {
      scanMs.push(sDt); scanStalls.push(sGap)
      connMs.push(cDt); fbMs.push(fDt)
      planMs.push(pDt); planStalls.push(pGap)
    }
  }
  return {
    scene: 'prismarine-multilevel-cave',
    mode: REFERENCE ? 'reference' : 'optimized',
    digest: hash.digest('hex').slice(0, 16),
    scan: summarize(scanMs),
    scanMaxStall: summarize(scanStalls),
    connected: summarize(connMs),
    torchFind: summarize(fbMs),
    plan: summarize(planMs),
    planMaxStall: summarize(planStalls)
  }
}

async function runOpenCavernScene () {
  const dark = []
  for (let x = -30; x < 30; x++) for (let z = -30; z < 30; z++) dark.push([x, 10, z])
  const w = {
    loaded: () => true,
    open: (x, y, z) => y >= 10 && y <= 15,
    floor: (x, y, z) => y === 9,
    torchFloor: (x, y, z) => y === 9,
    level: () => 0,
    cost: (x, y, z) => (y >= 10 && y <= 15) ? 1 : 99,
    sky: () => false
  }
  const torches = []
  for (let x = -60; x <= 60; x += 6) for (let z = -60; z <= 60; z += 6) {
    if (Math.abs(x) > 32 || Math.abs(z) > 32) torches.push([x, 10, z])
  }
  const prefer = (c) => Math.hypot(c[0], c[2]) / 500
  const planFn = REFERENCE ? refPlan : P.plan
  const planMs = [], planStalls = []
  const hash = createHash('sha256')
  const warmup = 1, samples = 4
  for (let i = 0; i < warmup + samples; i++) {
    const tk = makeTicker()
    const t0 = performance.now()
    const pl = await planFn(w, dark, { torches, max: 24, prefer, tick: tk.tick })
    const dt = performance.now() - t0
    const gap = tk.finish().maxGap
    if (i === warmup) hash.update(JSON.stringify(pl))
    if (i >= warmup) { planMs.push(dt); planStalls.push(gap) }
  }
  return {
    scene: 'open-cavern-3600',
    mode: REFERENCE ? 'reference' : 'optimized',
    digest: hash.digest('hex').slice(0, 16),
    plan: summarize(planMs),
    planMaxStall: summarize(planStalls)
  }
}

async function runSurfaceSkyScene () {
  const bot = makeCaveWorld(3)
  const centre = [0, 64, 0]
  const Cv = new Vec3(0, 64, 0)
  const L = makeLight(bot, Vec3)
  const lv = await L.compute(Cv, 36, 8)
  const worldFn = REFERENCE ? makeRefWorld : makeWorld
  const scanMs = [], scanStalls = []
  const hash = createHash('sha256')
  const warmup = 1, samples = 4
  for (let i = 0; i < warmup + samples; i++) {
    const w = worldFn(bot, Vec3, L, lv)
    const tk = makeTicker()
    const t0 = performance.now()
    const sc = await P.scan(w, centre, { r: 36, dy: 8, sky: false, tick: tk.tick })
    const dt = performance.now() - t0
    const gap = tk.finish().maxGap
    if (i === warmup) hash.update(JSON.stringify({ cells: sc.cells.length, sky: sc.sky }))
    if (i >= warmup) { scanMs.push(dt); scanStalls.push(gap) }
  }
  return {
    scene: 'surface-sky-scan',
    mode: REFERENCE ? 'reference' : 'optimized',
    digest: hash.digest('hex').slice(0, 16),
    scan: summarize(scanMs),
    scanMaxStall: summarize(scanStalls)
  }
}

;(async () => {
  const out = [
    await runCaveScene(),
    await runOpenCavernScene(),
    await runSurfaceSkyScene()
  ]
  console.log(JSON.stringify(out, null, 2))
})()
