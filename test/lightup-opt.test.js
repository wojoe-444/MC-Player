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

// ------------------------------------------------------------------ 2026-12-17 speed pass: adversarial parity and #629 (never plan on stale terrain)
// Every check below runs the same scene twice: on a stock Prismarine world (cached fast paths, change events) and on its twin made non-stock by an
// own-property method (the old uncached path). Both must agree with each other and with the reference algorithms, under mid-yield terrain changes.
const WorldSyncProto = require('prismarine-world/src/worldsync').prototype
const AIR = registry.blocksByName.air.defaultState
const STONE = registry.blocksByName.stone.defaultState

function rigBot (stock = true) {
  const bot = new EventEmitter()
  bot.version = VERSION
  bot.registry = registry
  bot.game = { minY: -64, height: 384 }
  bot._client = new EventEmitter()
  const world = new World(null, null, 0).sync
  bot.world = world
  mineflayerBlocks(bot, { version: VERSION })
  bot.world = world
  if (!stock) world.getColumn = function (cx, cz) { return WorldSyncProto.getColumn.call(this, cx, cz) }   // same answers, but no longer stock
  return bot
}
// solid stone y 0..40 in chunks -2..2, then `carve(set)` writes the scene through the column (no events: it is the initial chunk data)
function buildScene (bot, carve) {
  for (let cx = -2; cx <= 2; cx++) for (let cz = -2; cz <= 2; cz++) {
    const col = new Chunk({ minY: -64, worldHeight: 384 })
    const p = new Vec3(0, 0, 0)
    for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) for (let y = 0; y <= 40; y++) { p.x = x; p.y = y; p.z = z; col.setBlockStateId(p, STONE) }
    bot.world.setColumn(cx, cz, col, false)
  }
  const set = (x, y, z, id) => bot.world.getColumn(x >> 4, z >> 4).setBlockStateId(new Vec3(x & 15, y, z & 15), id)
  carve(set)
  return set
}
const twins = (carve) => [true, false].map(stock => { const bot = rigBot(stock); buildScene(bot, carve); return bot })
const worldOf = (bot, lv = { level: () => 0 }) => makeWorld(bot, Vec3, makeLight(bot, Vec3), lv)
// a plain copy of w: no generation, no spawnMask -> plan and scan take their generic paths
const plainCopy = (w) => ({ loaded: w.loaded, open: w.open, pass: w.pass, floor: w.floor, torchFloor: w.torchFloor, level: w.level, cost: (x, y, z) => w.cost(x, y, z), sky: w.sky })

// corridor y 24..25, z -1..1, x 20..47 with a stone wall at x = 41 (two cells high); floor is the stone at y 23
const corridorScene = (set) => {
  for (let x = 20; x <= 47; x++) for (let z = -1; z <= 1; z++) for (let y = 24; y <= 25; y++) set(x, y, z, x === 41 ? STONE : AIR)
}
const corridorDark = () => { const d = []; for (let x = 40; x >= 28; x--) for (let z = -1; z <= 1; z++) d.push([x, 24, z]); return d }   // near the wall first
const corridorKeep = (x, y, z) => x >= 43 && x <= 47 && Math.abs(z) <= 1 && y >= 24 && y <= 25

test('speed pass: a block opened by a blockUpdate during a plan yield is seen at once (stock world keeps no stale light cost)', async () => {
  const results = []
  for (const bot of twins(corridorScene)) {
    const w = worldOf(bot)
    let ticks = 0
    const tick = async () => { if (++ticks === 1) { bot.world.setBlockStateId(new Vec3(41, 24, 0), AIR); bot.world.setBlockStateId(new Vec3(41, 25, 0), AIR) } }
    results.push(await P.plan(w, corridorDark(), { max: 10, keepDark: corridorKeep, tick }))
  }
  assert.ok(results[0].rejected.leak > 0, 'candidates after the yield see the opened wall and are rejected as leaks')
  assert.deepEqual(results[0], results[1], 'stock (cached) and non-stock (uncached) worlds plan the same')
  // control: without the change nothing leaks, so the leaks above come from the change alone
  const [bot] = twins(corridorScene)
  const calm = await P.plan(worldOf(bot), corridorDark(), { max: 10, keepDark: corridorKeep, tick: async () => {} })
  assert.equal(calm.rejected.leak, 0)
})

test('speed pass: a column unloaded or replaced during a plan yield, or a change through the async world, is never planned on stale', async () => {
  const mutations = {
    unload: (bot) => bot.world.unloadColumn(2, 0),                       // x 32..47: the wall and the keepDark cells read as unloaded (opaque)
    replace: (bot) => {                                                  // the server re-sends chunk 2,0 without the wall
      const col = new Chunk({ minY: -64, worldHeight: 384 })
      const p = new Vec3(0, 0, 0)
      for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) for (let y = 0; y <= 40; y++) { p.x = x; p.y = y; p.z = z; col.setBlockStateId(p, STONE) }
      for (let x = 0; x <= 15; x++) for (let z = -1; z <= 1; z++) for (let y = 24; y <= 25; y++) col.setBlockStateId(new Vec3(x, y, z & 15), AIR)
      bot.world.setColumn(2, 0, col)
    },
    async: async (bot) => { await bot.world.async.setBlockStateId(new Vec3(41, 24, 0), AIR) },
  }
  for (const [name, mutate] of Object.entries(mutations)) {
    const out = []
    for (const bot of twins(corridorScene)) {
      let ticks = 0
      out.push(await P.plan(worldOf(bot), corridorDark(), { max: 10, keepDark: corridorKeep, tick: async () => { if (++ticks === 1) await mutate(bot) } }))
    }
    assert.deepEqual(out[0], out[1], name + ': stock and non-stock worlds agree')
    if (name !== 'unload') assert.ok(out[0].rejected.leak > 0, name + ': the opened way is seen')
  }
})

test('speed pass: generation() moves on every block or column change and on a world swap, stays put otherwise, and is NaN when it cannot know', async () => {
  const [bot, twin] = twins(corridorScene)
  const w = worldOf(bot)
  const g0 = w.generation()
  assert.ok(Number.isFinite(g0))
  w.cost(30, 24, 0); w.open(30, 24, 0); w.sky(30, 24, 0)
  assert.equal(w.generation(), g0, 'reads change nothing')
  bot.world.setBlockStateId(new Vec3(30, 26, 0), AIR)
  const g1 = w.generation(); assert.notEqual(g1, g0, 'blockUpdate')
  bot.world.unloadColumn(-2, -2)
  const g2 = w.generation(); assert.notEqual(g2, g1, 'chunkColumnUnload')
  bot.world.setColumn(-2, -2, new Chunk({ minY: -64, worldHeight: 384 }))
  const g3 = w.generation(); assert.notEqual(g3, g2, 'chunkColumnLoad')
  await bot.world.async.setBlockStateId(new Vec3(30, 27, 0), AIR)
  const g4 = w.generation(); assert.notEqual(g4, g3, 'async world change')
  bot.world = new World(null, null, 0).sync
  assert.notEqual(w.generation(), g4, 'a new world (dimension change)')
  assert.equal(w.loaded(30, 0), false, 'and the new world is read, not the old cached column')
  // cannot know: a non-stock world, a non-stock light object, a copy of w with its own cost
  assert.ok(Number.isNaN(worldOf(twin).generation()))
  assert.ok(Number.isNaN(makeWorld(bot, Vec3, { cost: () => 1 }, { level: () => 0 }).generation()))
  const copy = { ...worldOf(rigBot()), cost: () => 1 }
  assert.notEqual(copy.generation.cost, copy.cost, 'plan.js ignores a generation() that does not watch this cost')
})

test('speed pass: a mock world whose cost changes during a yield with no signal at all is re-read (plain w, and a copy of w with its own cost)', async () => {
  // two rows (z 1, then z 0) along x 20..1, a wall at x 21 that opens at the first yield, keepDark just behind it: the first 20 candidates read
  // the wall into the cost cache, the next 20 must see it open
  const dark = []; for (const z of [1, 0]) for (let x = 20; x >= 1; x--) dark.push([x, 64, z])
  const make = () => {
    const st = { closed: true }
    const w = { torchFloor: () => true, cost: (x, y, z) => (y !== 64 || z < 0 || z > 1 || x > 22 || (st.closed && x === 21)) ? 99 : 1 }
    return { st, w }
  }
  const keepDark = (x, y, z) => x === 22 && y === 64 && z === 0
  // what the candidates after the first yield (index >= 20) must see: the wall gone
  const expectLeaks = (() => {
    const open = { cost: (x, y, z) => (y !== 64 || z < 0 || z > 1 || x > 22) ? 99 : 1 }
    let n = 0
    dark.forEach((c, i) => { if (i >= 20) { const lit = P.flood(open, c, P.keyer(c)); if (lit.cells.some(q => keepDark(...q))) n++ } })
    return n
  })()
  assert.ok(expectLeaks > 0)
  const a = make()
  const r1 = await P.plan(a.w, dark, { keepDark, tick: async () => { a.st.closed = false } })
  assert.equal(r1.rejected.leak, expectLeaks)
  // a copy that keeps a generation() from another object: plan must not trust it for this cost
  const b = make()
  const gen = () => 7; gen.cost = () => 99
  const r2 = await P.plan({ ...b.w, generation: gen }, dark, { keepDark, tick: async () => { b.st.closed = false } })
  assert.equal(r2.rejected.leak, expectLeaks)
  // a generation() that watches this cost but says NaN (cannot know): re-read too
  const c = make()
  const gen2 = () => NaN; gen2.cost = c.w.cost
  const r3 = await P.plan({ ...c.w, generation: gen2 }, dark, { keepDark, tick: async () => { c.st.closed = false } })
  assert.equal(r3.rejected.leak, expectLeaks)
  // a generation() that throws: treated as unknown
  const d = make()
  const gen3 = () => { throw new Error('x') }; gen3.cost = d.w.cost
  const r4 = await P.plan({ ...d.w, generation: gen3 }, dark, { keepDark, tick: async () => { d.st.closed = false } })
  assert.equal(r4.rejected.leak, expectLeaks)
})

test('speed pass: the light-cost cache is kept across calm yields on a stock world (fewer block reads) with the same plan', async () => {
  const counted = (stock) => {
    const bot = rigBot(stock)
    buildScene(bot, corridorScene)
    let reads = 0
    for (let cx = -2; cx <= 2; cx++) for (let cz = -2; cz <= 2; cz++) {
      const col = bot.world.getColumn(cx, cz), orig = col.getBlockStateId
      col.getBlockStateId = function (p) { reads++; return orig.call(this, p) }
    }
    return { bot, reads: () => reads }
  }
  const tick = async () => {}
  const a = counted(true), b = counted(false)
  const wa = worldOf(a.bot), wb = worldOf(b.bot)
  const ra = await P.plan(wa, corridorDark(), { max: 10, keepDark: corridorKeep, tick })
  const rb = await P.plan(wb, corridorDark(), { max: 10, keepDark: corridorKeep, tick })
  assert.deepEqual(ra, rb)
  assert.ok(a.reads() < b.reads(), `cached ${a.reads()} < uncached ${b.reads()}`)
})

test('speed pass: scan, sky and connected agree between stock and non-stock worlds under mid-scan changes, in the same order', async () => {
  const carve = (set) => {
    for (let x = -30; x <= 30; x++) for (let z = -30; z <= 30; z++) {
      const d = Math.hypot(x, z)
      if (d <= 28 && (x * x + z * z) % 13 > 1) for (let y = 24; y <= 27; y++) set(x, y, z, AIR)
      if (d <= 12) for (let y = 28; y <= 40; y++) set(x, y, z, AIR)          // a shaft to the sky over the middle
    }
    const id = (n) => registry.blocksByName[n].defaultState
    set(3, 24, 3, id('water')); set(4, 23, 4, id('glass')); set(5, 23, 5, id('oak_leaves')); set(6, 23, 6, id('stone_slab'))
    set(7, 24, 7, id('ladder')); set(8, 24, 8, id('oak_door')); set(9, 24, 9, id('lava')); set(10, 23, 10, id('farmland'))
    set(-5, 25, -5, id('cobweb')); set(-6, 24, -6, id('short_grass')); set(-7, 23, -7, id('ice')); set(2, 35, 2, id('glass'))
    set(1, 39, 1, id('water')); set(-3, 36, -3, id('oak_leaves'))
  }
  const outs = []
  for (const bot of twins(carve)) {
    const w = worldOf(bot)
    let ticks = 0
    const tick = async () => {
      ticks++
      if (ticks === 2) bot.world.setBlockStateId(new Vec3(20, 26, 0), STONE)        // ahead of the scan
      if (ticks === 3) bot.world.unloadColumn(1, 1)
      if (ticks === 4) bot.world.setBlockStateId(new Vec3(0, 38, 0), STONE)         // closes the sky over (0, 24, 0)
    }
    const sc = await P.scan(w, [0, 24, 0], { r: 30, dy: 14, sky: true, tick })
    const sc2 = await P.scan(w, [0, 24, 0], { r: 30, dy: 14, sky: false, tick: async () => {} })
    const reach = await P.connected(w, [0, 24, 0], [0, 24, 0], { r: 30, dy: 14, tick: async () => { bot.world.setBlockStateId(new Vec3(-20, 25, 0), STONE) } })
    const skies = []
    for (let x = -12; x <= 12; x += 3) for (let z = -12; z <= 12; z += 3) for (const y of [24, 30, 37, 39, 41]) skies.push(w.sky(x, y, z))
    bot.world.setBlockStateId(new Vec3(3, 45, 3), STONE)
    for (let x = -12; x <= 12; x += 3) for (let z = -12; z <= 12; z += 3) skies.push(w.sky(x, 24, z))
    outs.push({ sc, sc2, reach: [...reach], skies })
  }
  assert.ok(outs[0].sc.cells.length > 100 && outs[0].sc.sky > 0)
  assert.deepEqual(outs[0], outs[1])
})

test('speed pass: every block state has the same light cost, open / pass / floor / torchFloor and spawn mask on the fast path as on the old path', () => {
  const states = Object.keys(registry.blocksByStateId).map(Number)
  const results = []
  for (const stock of [true, false]) {
    const bot = rigBot(stock)
    const cols = new Map()
    const put = (i, s) => {
      const cx = Math.floor(i / (16 * 16 * 120)), r = i % (16 * 16 * 120)
      if (!cols.has(cx)) { const c = new Chunk({ minY: -64, worldHeight: 384 }); cols.set(cx, c); bot.world.setColumn(cx, 0, c, false) }
      const y = -60 + 3 * Math.floor(r / 256), x = r % 16, z = Math.floor(r / 16) % 16       // every 3rd y: one air gap above and below
      cols.get(cx).setBlockStateId(new Vec3(x, y, z), s)
      return [cx * 16 + x, y, z]
    }
    const at = states.map((s, i) => put(i, s))
    const L = makeLight(bot, Vec3), w = makeWorld(bot, Vec3, L, { level: () => 0 })
    const out = at.map(([x, y, z]) => [w.cost(x, y, z), L.cost(x, y, z), w.open(x, y, z), w.pass(x, y, z), w.floor(x, y, z), w.torchFloor(x, y, z)])
    for (const o of out) assert.equal(o[0], o[1], 'w.cost === L.cost')
    const masks = []
    for (let cx = 0; cx < cols.size; cx++) for (const [x, z] of [[cx * 16 + 3, 5], [cx * 16 + 9, 12]]) {
      const m = new Uint8Array(400)
      masks.push(w.spawnMask(x, z, -64, 320, m) ? [...m.subarray(0, 385)] : null)
    }
    results.push({ out, masks })
  }
  assert.deepEqual(results[0].out, results[1].out)
  assert.ok(results[0].masks.every(m => m !== null), 'stock world answers spawnMask')
  assert.ok(results[1].masks.every(m => m === null), 'non-stock world declines it')
  // and the mask equals floor/open asked cell by cell
  const bot = rigBot(true)
  buildScene(bot, (set) => { for (let y = 24; y <= 30; y += 2) set(0, y, 0, AIR); set(0, 27, 0, registry.blocksByName.water.defaultState) })
  const w = worldOf(bot), m = new Uint8Array(60)
  assert.ok(w.spawnMask(0, 0, 0, 50, m))
  for (let y = 0; y <= 50; y++) assert.equal(m[y], (w.floor(0, y - 1, 0) && w.open(0, y, 0) && w.open(0, y + 1, 0)) ? 1 : 0, 'y ' + y)
})

test('speed pass: makeWorld adds its change listeners once per world, however many scans run', () => {
  const bot = rigBot(true)
  buildScene(bot, () => {})
  const before = ['blockUpdate', 'chunkColumnLoad', 'chunkColumnUnload'].map(e => bot.world.listenerCount(e) + bot.world.async.listenerCount(e))
  for (let i = 0; i < 40; i++) { const w = worldOf(bot); w.open(0, 24, 0); w.generation() }
  const after = ['blockUpdate', 'chunkColumnLoad', 'chunkColumnUnload'].map(e => bot.world.listenerCount(e) + bot.world.async.listenerCount(e))
  after.forEach((n, i) => assert.ok(n - before[i] <= 2, `at most one listener on the sync and one on the async world (${before[i]} -> ${n})`))
})

test('speed pass: a copy of w with its own open/floor does not use the spawnMask of the original', async () => {
  const bot = rigBot(true)
  buildScene(bot, (set) => { for (let x = -3; x <= 3; x++) for (let y = 24; y <= 25; y++) set(x, y, 0, AIR) })
  const w = worldOf(bot)
  const blind = { ...w, open: () => false }                  // says nothing is open: no spawn cell at all
  assert.equal((await P.scan(blind, [0, 24, 0], { r: 5, dy: 3 })).cells.length, 0)
  assert.equal((await P.scan(w, [0, 24, 0], { r: 5, dy: 3 })).cells.length, 7)
})

// Set-based reference of P.connected (the pre-optimization algorithm)
async function referenceConnected (w, start, center, opts = {}) {
  const r = opts.r || 48, dy = opts.dy || 40
  const DIRS = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
  const cx = Math.floor(center[0]), cy = Math.floor(center[1]), cz = Math.floor(center[2])
  const pass = w.pass || w.open
  const key = P.keyer(center), seen = new Set(), stack = [[Math.floor(start[0]), Math.floor(start[1]), Math.floor(start[2])]]
  if (!pass(...stack[0])) return seen
  seen.add(key(...stack[0]))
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
  }
  return seen
}

test('speed pass: connected() returns the same Set in the same order as the Set-based reference (start outside the box, odd radii, mock worlds)', async () => {
  const open = (x, y, z) => ((x * 7 + y * 3 + z * 5) % 11 !== 0) && y >= 5 && y <= 14
  const w = { loaded: (x, z) => x !== 13, open }
  const cases = [
    [[0, 10, 0], [0, 10, 0], { r: 12, dy: 4 }],
    [[0, 10, 0], [3, 9, -2], { r: 7.5, dy: 2.5 }],
    [[20, 10, 0], [0, 10, 0], { r: 12, dy: 4 }],             // start outside the horizontal box
    [[0, 14, 0], [0, 8, 0], { r: 10, dy: 3 }],               // start above the vertical box
    [[1, 10, 1], [0, 10, 0], { r: 1, dy: 1 }],
  ]
  for (const [start, center, o] of cases) {
    const a = await P.connected(w, start, center, o), b = await referenceConnected(w, start, center, o)
    assert.deepEqual([...a], [...b], JSON.stringify([start, center, o]))
  }
})

test('speed pass: keepDark leaks through a one-cell gap and through costly cells, and equal-gain ties, match the reference planner exactly', async () => {
  // a 31 x 31 room at y 10..11 with pillars, a water strip (cost 2) and a glass-like strip (cost 3), keepDark behind a one-cell gap
  const solid = (x, y, z) => y < 10 || y > 11 || Math.abs(x) > 15 || Math.abs(z) > 15 || ((x % 5 === 0) && (z % 5 === 0)) || (x === 12 && z !== 4)
  const cost = (x, y, z) => solid(x, y, z) ? 99 : (z === -6 ? 2 : (x === -7 ? 3 : 1))
  const w = { loaded: () => true, open: (x, y, z) => !solid(x, y, z), floor: (x, y, z) => y === 9, torchFloor: (x, y, z) => y === 9 && (x + z) % 9 !== 0, level: () => 0, cost, sky: () => false }
  const dark = []
  for (let x = -15; x <= 11; x++) for (let z = -15; z <= 15; z++) if (!solid(x, 10, z)) dark.push([x, 10, z])
  const keepDark = (x, y, z) => x >= 13 && y >= 10 && y <= 11
  const torches = []
  for (let i = -15; i <= 15; i += 3) torches.push([i, 10, -16], [i, 10, 16])                // 22 torches: the bucket grid
  for (const prefer of [() => 0, (c) => (c[0] + 20) / 1000, (c) => Math.abs(c[2]) / 64]) {
    for (const spacing of [3, 4, 2.5]) {
      const o = { torches, max: 30, keepDark, prefer, spacing }
      const opt = await P.plan(w, dark, o), ref = await referencePlan(w, dark, o)
      assert.deepEqual(opt, ref, 'spacing ' + spacing)
      assert.ok(opt.rejected.leak > 0)
    }
  }
})

test('speed pass: spacing grid stays exact near and beyond its numeric key range (huge and negative coordinates)', async () => {
  const far = 524288 * 3                                                // bucket x beyond 2^19 at spacing 3: falls back to the plain list
  for (const ox of [0, -1000, far - 40, -far + 7]) {
    const dark = []
    for (let x = 0; x < 24; x++) for (let z = 0; z < 6; z++) dark.push([ox + x, 10, z])
    const torches = []
    for (let x = -3; x < 27; x += 2) torches.push([ox + x, 10, x % 3 === 0 ? -2 : 7])
    torches.push([ox + 40000, 10, 0], [ox - 40000, 10, 0])
    const w = { loaded: () => true, torchFloor: () => true, cost: (x, y, z) => (y === 10 && z >= -2 && z <= 7) ? 1 : 99 }
    const opt = await P.plan(w, dark, { torches, max: 12 }), ref = await referencePlan(w, dark, { torches, max: 12 })
    assert.deepEqual(opt, ref, 'offset ' + ox)
  }
})

test('speed pass: reloading brain/lightup/world.js (the autopilot hot reload) does not add a second set of world listeners', () => {
  const bot = rigBot(true)
  buildScene(bot, () => {})
  worldOf(bot).generation()
  const count = () => bot.world.listenerCount('blockUpdate') + bot.world.async.listenerCount('blockUpdate')
  const before = count()
  delete require.cache[require.resolve('../brain/lightup/world')]
  const fresh = require('../brain/lightup/world')
  const w = fresh(bot, Vec3, makeLight(bot, Vec3), { level: () => 0 })
  const g = w.generation()
  assert.equal(count(), before)
  bot.world.setBlockStateId(new Vec3(0, 50, 0), STONE)
  assert.notEqual(w.generation(), g, 'the reloaded module still sees changes')
})
