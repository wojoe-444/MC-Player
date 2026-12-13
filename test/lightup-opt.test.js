'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')

process.env.LIGHTUP_XRAY_OK = '1'

const VERSION = '1.21.6'
const registry = require('prismarine-registry')(VERSION)
const Chunk = require('prismarine-chunk')(registry)
const World = require('prismarine-world')(registry)
const mineflayerBlocks = require('mineflayer/lib/plugins/blocks')

const P = require('../brain/lightup/plan')
const makeWorld = require('../brain/lightup/world')
const makeLight = require('../brain/autopilot/light')
const makeLightUp = require('../brain/autopilot/lightup')

// Reference greedy planner (pre-optimization algorithm) for strict parity checks.
async function referencePlan (w, dark, opts = {}) {
  const torches = (opts.torches || []).map(t => [t[0], t[1], t[2]]), max = opts.max || 24, keepDark = opts.keepDark || null
  const prefer = opts.prefer || (() => 0), spacing = opts.spacing || P.SPACING
  if (!dark.length) return { torches: [], leftover: [], covered: 0, rejected: { leak: 0, floor: 0, spacing: 0 } }
  const center = dark[0], key = P.keyer(center), idx = new Map(dark.map((c, i) => [key(c[0], c[1], c[2]), i]))
  const cap = opts.maxCandidates || 700, step = Math.max(1, Math.ceil(dark.length / cap))
  const rejected = { leak: 0, floor: 0, spacing: 0 }
  const cands = []
  for (let i = 0; i < dark.length; i += (i % 7 === 0 ? 1 : step)) {
    const c = dark[i]
    if (!w.torchFloor(c[0], c[1] - 1, c[2])) { rejected.floor++; continue }
    if (!P.spaced(c, torches, spacing)) { rejected.spacing++; continue }
    const lit = P.flood(w, c, key)
    if (keepDark && lit.cells.some(q => keepDark(q[0], q[1], q[2]))) { rejected.leak++; continue }
    const cover = []
    for (const q of lit.cells) { const j = idx.get(key(q[0], q[1], q[2])); if (j !== undefined) cover.push(j) }
    cands.push({ c, cover })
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

test('P.plan matches reference greedy planner bit-for-bit with many torches, keepDark, floors, and tie-breaking', async () => {
  const dark = []
  const badFloor = new Set()
  for (let x = -20; x <= 20; x++) {
    for (let z = -20; z <= 20; z++) {
      if ((x + z) % 11 === 0) continue // pillar gap
      dark.push([x, 10, z])
      if ((x * 3 + z * 5) % 17 === 0) badFloor.add(`${x},9,${z}`)
    }
  }
  const openSet = new Set()
  for (let x = -25; x <= 25; x++) {
    for (let z = -25; z <= 25; z++) {
      if ((x + z) % 11 === 0 && x > -15 && x < 15) continue
      for (let y = 10; y <= 12; y++) openSet.add(`${x},${y},${z}`)
    }
  }
  const w = {
    loaded: () => true,
    open: (x, y, z) => openSet.has(`${x},${y},${z}`),
    floor: (x, y, z) => y === 9,
    torchFloor: (x, y, z) => y === 9 && !badFloor.has(`${x},${y},${z}`),
    level: () => 0,
    cost: (x, y, z) => openSet.has(`${x},${y},${z}`) ? 1 : 99,
    sky: () => false
  }
  // 40 existing torches (triggers spatial spacing grid >= 16)
  const torches = []
  for (let i = -20; i <= 20; i += 4) {
    torches.push([i, 10, -20], [i, 10, 20], [-20, 10, i], [20, 10, i])
  }
  const keepDark = (x, y, z) => x >= 12 && x <= 18 && z >= 12 && z <= 18 && y >= 10 && y <= 12
  const prefer = (c) => Math.hypot(c[0] + 5, c[2] - 3) / 400

  const ref = await referencePlan(w, dark, { torches, max: 20, keepDark, prefer })
  const opt = await P.plan(w, dark, { torches, max: 20, keepDark, prefer })

  assert.deepEqual(opt.torches, ref.torches)
  assert.deepEqual(opt.leftover, ref.leftover)
  assert.equal(opt.covered, ref.covered)
  assert.deepEqual(opt.rejected, ref.rejected)
})

test('P.plan handles fallback paths cleanly (sparse coords > MAX_FLAT_VOL, non-integer cost, keepDark on source)', async () => {
  // 1) Sparse dark points 500 blocks apart -> vol > 4,000,000 -> falls back to flood()
  const sparse = [[0, 10, 0], [500, 10, 500]]
  const w1 = {
    loaded: () => true,
    open: (x, y, z) => y === 10 || y === 11,
    floor: (x, y, z) => y === 9,
    torchFloor: (x, y, z) => y === 9,
    level: () => 0,
    cost: (x, y, z) => (y === 10 || y === 11) ? 1 : 99,
    sky: () => false
  }
  const r1 = await P.plan(w1, sparse, { max: 5 })
  assert.equal(r1.torches.length, 2)
  assert.equal(r1.covered, 2)
  assert.equal(r1.leftover.length, 0)

  // 2) keepDark includes candidate origin cell itself
  const r2 = await P.plan(w1, [[0, 10, 0], [1, 10, 0]], { max: 5, keepDark: (x) => x === 0 })
  assert.equal(r2.rejected.leak, 2)
  assert.equal(r2.torches.length, 0)

  // 3) Mixed costs (open=1, translucent/water=3, opaque=99) + non-integer spacing fallback
  const w3 = { ...w1, cost: (x, y, z) => (y === 10 || y === 11) ? (x % 3 === 0 ? 3 : 1) : 99 }
  const dark3 = Array.from({ length: 20 }, (_, i) => [i, 10, 0])
  const r3 = await P.plan(w3, dark3, { max: 5, spacing: 2.5, torches: [[2, 10, 0]] })
  const ref3 = await referencePlan(w3, dark3, { max: 5, spacing: 2.5, torches: [[2, 10, 0]] })
  assert.deepEqual(r3, ref3)
})

test('world.js sky() section-skipping matches exact voxel scan with high roofs and open sky', () => {
  const bot = new EventEmitter()
  bot.version = VERSION
  bot.registry = registry
  bot.game = { minY: -64, height: 384 }
  bot._client = new EventEmitter()
  const world = new World(null, null, 0).sync
  bot.world = world
  mineflayerBlocks(bot, { version: VERSION })
  bot.world = world

  const col = new Chunk({ minY: -64, worldHeight: 384 })
  const stone = registry.blocksByName.stone.defaultState
  const water = registry.blocksByName.water.defaultState
  for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) col.setBlockStateId(new Vec3(x, 63, z), stone)
  // Place a high stone roof at y=200 over (2, 2), and water at y=150 over (4, 4); leave (6, 6) open to sky!
  col.setBlockStateId(new Vec3(2, 200, 2), stone)
  col.setBlockStateId(new Vec3(4, 150, 4), water)
  world.setColumn(0, 0, col, false)

  const L = makeLight(bot, Vec3)
  const w = makeWorld(bot, Vec3, L, { level: () => 0 })

  assert.equal(w.sky(2, 64, 2), false, 'high stone roof at y=200 blocks sky')
  assert.equal(w.sky(2, 201, 2), true, 'above the y=200 roof is open sky')
  assert.equal(w.sky(4, 64, 4), false, 'high water at y=150 blocks sky')
  assert.equal(w.sky(6, 64, 6), true, 'open column has sky')
  assert.equal(w.sky(6, 70, 6), true, 'cached open sky above')
})

test('autopilot/lightup.js scan() finds existing torches via fastscan with exact parity to stock findBlocks', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lu-opt-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  const bot = new EventEmitter()
  bot.version = VERSION
  bot.registry = registry
  bot.game = { minY: -64, height: 384 }
  bot._client = new EventEmitter()
  bot.entity = { position: new Vec3(0.5, 24, 0.5), onGround: true, yaw: 0, eyeHeight: 1.62 }
  bot.entities = { 1: bot.entity }
  bot.health = 20
  bot.isSleeping = false
  bot.inventory = { items: () => [{ name: 'torch', count: 32 }] }
  const world = new World(null, null, 0).sync
  bot.world = world
  mineflayerBlocks(bot, { version: VERSION })
  bot.world = world

  const stone = registry.blocksByName.stone.defaultState
  const air = registry.blocksByName.air.defaultState
  const torch = registry.blocksByName.torch.defaultState
  const wallTorch = registry.blocksByName.wall_torch.defaultState
  const tmp = new Vec3(0, 0, 0)
  for (let cx = -1; cx <= 1; cx++) {
    for (let cz = -1; cz <= 1; cz++) {
      const col = new Chunk({ minY: -64, worldHeight: 384 })
      for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) for (let y = 20; y <= 30; y++) {
        tmp.x = x; tmp.y = y; tmp.z = z; col.setBlockStateId(tmp, stone)
      }
      world.setColumn(cx, cz, col, false)
    }
  }
  const set = (x, y, z, id) => world.getColumn(x >> 4, z >> 4).setBlockStateId(new Vec3(x & 15, y, z & 15), id)
  for (let x = -12; x <= 12; x++) for (let z = -6; z <= 6; z++) for (let y = 24; y <= 26; y++) set(x, y, z, air)
  set(0, 24, 0, torch)
  set(-8, 25, 0, wallTorch)

  const S = {
    bot, goals: {}, v: (x, y, z) => new Vec3(x, y, z), flo: (p) => new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)),
    count: () => 32, isNight: () => false, underground: () => true, hostilesNear: () => [], dist: () => 0
  }
  const G = { state: {}, note () {}, save () {} }
  makeLightUp(G, S, {}, { statePath: (f) => path.join(dir, f) }, () => {})

  bot._disableFastScan = true
  const ref = await G.lightUp.scan({ r: 16, dy: 6, maxTorches: 10 })
  bot._disableFastScan = false
  const opt = await G.lightUp.scan({ r: 16, dy: 6, maxTorches: 10 })

  assert.deepEqual(opt, ref)
  assert.equal(opt.torchesNearby, 2)
  assert.ok(opt.planned > 0)
})
