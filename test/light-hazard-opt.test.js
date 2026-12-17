'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const mcData = require('minecraft-data')('1.21.6')
const Block = require('prismarine-block')(mcData)
const Chunk = require('prismarine-chunk')('1.21.6')
const World = require('prismarine-world')('1.21.6')
const makeLight = require('../brain/autopilot/light')
const { HazardGuard } = require('../brain/nav/hazards')

const sid = (name, props = {}) => Block.fromProperties(name, props, 0).stateId

function makeScene() {
  const world = new World(null).sync
  for (let cx = -1; cx <= 1; cx++) for (let cz = -1; cz <= 1; cz++) {
    world.setColumn(cx, cz, new Chunk({ minY: -64, worldHeight: 384 }))
  }
  const grass = sid('grass_block'), torch = sid('torch'), lava = sid('lava'), magma = sid('magma_block')
  const campLit = sid('campfire', { facing: 'north', lit: true, signal_fire: false, waterlogged: false })
  const campOut = sid('campfire', { facing: 'north', lit: false, signal_fire: false, waterlogged: false })
  for (let x = -16; x <= 16; x++) for (let z = -16; z <= 16; z++) world.setBlockStateId(new Vec3(x, 63, z), grass)
  world.setBlockStateId(new Vec3(0, 64, 0), torch)
  world.setBlockStateId(new Vec3(4, 64, 0), campLit)
  world.setBlockStateId(new Vec3(-4, 64, 0), campOut)
  world.setBlockStateId(new Vec3(10, 63, 10), magma)
  for (let x = 8; x <= 10; x++) for (let z = -1; z <= 1; z++) world.setBlockStateId(new Vec3(x, 63, z), lava)

  const bot = {
    version: '1.21.6',
    registry: mcData,
    world,
    blockAt: (p) => world.getBlock(p),
    entity: { position: new Vec3(0.5, 64, 0.5), isInLava: false },
    on() {},
    removeListener() {},
    findBlocks({ matching }) {
      const ids = new Set(Array.isArray(matching) ? matching : [matching])
      const pts = [[0, 64, 0], [4, 64, 0], [-4, 64, 0], [8, 63, 0], [9, 63, 0]]
      return pts.map(([x, y, z]) => new Vec3(x, y, z)).filter(p => {
        const d = mcData.blocksByStateId[world.getBlockStateId(p)]
        return d && ids.has(d.id)
      })
    }
  }
  return { bot, world }
}

function countChunkReads(world, fn) {
  let reads = 0
  const restores = []
  for (const col of world.getColumns()) {
    const c = col.column
    const orig = c.getBlock
    c.getBlock = function (p) { reads++; return orig.call(this, p) }
    restores.push(() => { c.getBlock = orig })
  }
  return Promise.resolve().then(fn).then(
    result => { for (const r of restores) r(); return { result, reads } },
    err => { for (const r of restores) r(); throw err }
  )
}

test('light.compute and spawnable match fallback with minimal chunk reads and respect unloaded chunks and custom blockAt', async () => {
  const { bot, world } = makeScene()
  const light = makeLight(bot, Vec3)
  const center = new Vec3(0, 64, 0)

  const runEval = async () => {
    const lm = await light.compute(center, 15, 10)
    const dark = []
    for (let x = -15; x <= 15; x++) for (let z = -15; z <= 15; z++) {
      if (lm.spawnable(new Vec3(x, 64, z))) dark.push(`${x},${z}`)
    }
    return {
      dark,
      litCamp: lm.level(new Vec3(4, 64, 0)),
      unlitCamp: lm.level(new Vec3(-4, 64, 0)),
      cells: lm.cells,
      lm
    }
  }

  const fast = await countChunkReads(world, runEval)
  world.getBlock = world.getBlock.bind(world)
  const ref = await countChunkReads(world, runEval)
  delete world.getBlock

  assert.deepEqual(fast.result.dark, ref.result.dark)
  assert.equal(fast.result.litCamp, 15)
  assert.ok(fast.result.unlitCamp < 15)
  assert.equal(fast.result.cells, ref.result.cells)
  assert.ok(fast.reads < 10 && fast.reads * 100 < ref.reads, `reads ${fast.reads} vs ${ref.reads}`)

  // Unloaded chunk is never spawnable
  world.unloadColumn(-1, -1)
  assert.equal(fast.result.lm.spawnable(new Vec3(-15, 64, -15)), false)

  // Custom bot.blockAt override remains authoritative for spawnable
  const origBlockAt = bot.blockAt
  bot.blockAt = () => null
  assert.equal(fast.result.lm.spawnable(new Vec3(14, 64, 14)), false)
  bot.blockAt = origBlockAt
})

test('HazardGuard.inDanger and pickExit detect hazards with zero chunk reads and respect overrides', async () => {
  const { bot, world } = makeScene()
  const guard = new HazardGuard({ bot, penalties: null })

  const check = () => {
    bot.entity.position = new Vec3(0.5, 64, 0.5)
    const safe = guard.inDanger()
    bot.entity.position = new Vec3(10.5, 64, 10.5)
    const magma = guard.inDanger()
    bot.entity.position = new Vec3(9.5, 63.1, 0.5)
    const lava = guard.inDanger()
    const exit = guard.pickExit()
    return { safe, magma, lava, exit }
  }

  const fast = await countChunkReads(world, check)
  world.getBlock = world.getBlock.bind(world)
  const ref = await countChunkReads(world, check)
  delete world.getBlock

  assert.deepEqual(fast.result, ref.result)
  assert.equal(fast.result.safe, null)
  assert.equal(fast.result.magma, 'magma_block')
  assert.equal(fast.result.lava, 'lava')
  assert.ok(fast.result.exit)
  assert.equal(fast.reads, 0)
  assert.ok(ref.reads > 10)

  // Custom bot.blockAt override injecting fire at feet is immediately detected
  const origBlockAt = bot.blockAt
  bot.entity.position = new Vec3(0.5, 64, 0.5)
  bot.blockAt = () => ({ name: 'fire', boundingBox: 'empty' })
  assert.equal(guard.inDanger(), 'fire')
  bot.blockAt = origBlockAt
})

// ---- exact parity of the typed-grid flood and the per-registry tables (brain/autopilot/light.js) ----
// The reference below is the flood as it was before the optimization, verbatim (Map + [x,y,z] buckets, a fresh
// los.fastDefReader per spawnable call). Every answer of the optimized module must equal it, scene after scene.
const los = require('../brain/los')
function referenceLight(bot, Vec3) {
  const { EMIT, NOFLOOR } = { EMIT: makeLight(bot, Vec3).EMIT, NOFLOOR: makeLight.NOFLOOR }
  const FLUID_RE = /water|lava/
  const SIX = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
  const reg = bot.registry
  const byState = (s) => reg.blocksByStateId[s]
  const opaque = new Map()
  const cost = (s) => { if (opaque.has(s)) return opaque.get(s); const b = byState(s); let c = 1
    if (!b) c = 99; else if (b.boundingBox === 'block' && !b.transparent && !/leaves|glass|ice|slab|stairs/.test(b.name)) c = 99; else c = Math.max(1, b.filterLight || 0)
    opaque.set(s, c); return c }
  const canFastSid = () => !!(bot.world && typeof bot.world.getColumnAt === 'function' && typeof bot.world.getBlockStateId === 'function' && los.fastRayWorld(bot) !== bot.world)
  const sid = (x, y, z) => { try { return bot.world.getBlockStateId(new Vec3(x, y, z)) } catch { return null } }
  async function compute(center, r = 40, dy = 24, opts = {}) {
    const R = r + 15, key = (x, y, z) => ((x - center.x + 128) * 512 + (y - center.y + 256)) * 512 + (z - center.z + 128)
    const lvl = new Map(), buckets = Array.from({ length: 16 }, () => [])
    const ids = Object.keys(EMIT).filter(n => reg.blocksByName[n]).map(n => reg.blocksByName[n].id)
    const src = bot.findBlocks({ matching: ids, point: center, maxDistance: R, count: 4000 })
    const srcDefAt = los.fastDefReader(bot)
    for (const p of src) {
      let name
      if (srcDefAt) { const d = srcDefAt(p.x, p.y, p.z); name = d && d.name }
      else { const b = bot.blockAt(p); name = b && b.name }
      const e = name && EMIT[name]; if (!e) continue
      if (opts.exclude && opts.exclude.has(p.x + ',' + p.y + ',' + p.z)) continue
      if (name === 'campfire') {
        const b = bot.blockAt(p)
        if (b && b.getProperties && b.getProperties().lit === false) continue
      }
      const k = key(p.x, p.y, p.z); if ((lvl.get(k) || 0) < e) { lvl.set(k, e); buckets[e].push([p.x, p.y, p.z]) }
    }
    const fastSid = canFastSid()
    const cur = new Vec3(0, 0, 0)
    let lastCx = NaN, lastCz = NaN, lastCol = null
    const readSid = (x, y, z) => {
      if (!fastSid) return sid(x, y, z)
      const cx = x >> 4, cz = z >> 4
      if (cx !== lastCx || cz !== lastCz) { lastCx = cx; lastCz = cz; cur.x = x; cur.y = y; cur.z = z; lastCol = bot.world.getColumnAt(cur) }
      if (!lastCol) return 0
      cur.x = x & 15; cur.y = y; cur.z = z & 15
      return lastCol.getBlockStateId(cur)
    }
    let n = 0
    for (let L = 15; L >= 2; L--) for (const [x, y, z] of buckets[L]) {
      if (lvl.get(key(x, y, z)) !== L) continue
      for (let i = 0; i < 6; i++) {
        const off = SIX[i]
        const nx = x + off[0], ny = y + off[1], nz = z + off[2]
        if (Math.abs(ny - center.y) > dy + 15) continue
        const s = readSid(nx, ny, nz); if (s == null) continue
        const nl = L - cost(s); if (nl <= 0) continue
        const k = key(nx, ny, nz); if ((lvl.get(k) || 0) >= nl) continue
        lvl.set(k, nl); buckets[nl].push([nx, ny, nz])
      }
      if (++n % 800 === 0) { await new Promise(r => setImmediate(r)); lastCx = NaN; lastCz = NaN; lastCol = null }
    }
    const level = (p) => lvl.get(key(p.x, p.y, p.z)) || 0
    const spawnable = (p) => {
      if (level(p) !== 0) return false
      const defAt = los.fastDefReader(bot)
      let b, up, g
      if (defAt) {
        b = defAt(p.x, p.y, p.z)
        if (!b || b.boundingBox !== 'empty' || FLUID_RE.test(b.name)) return false
        up = defAt(p.x, p.y + 1, p.z)
        if (!up || up.boundingBox !== 'empty' || FLUID_RE.test(up.name)) return false
        g = defAt(p.x, p.y - 1, p.z)
        return !!(g && g.boundingBox === 'block' && !NOFLOOR.test(g.name))
      }
      b = bot.blockAt(p)
      if (!b || b.boundingBox !== 'empty' || FLUID_RE.test(b.name)) return false
      up = bot.blockAt(p.offset(0, 1, 0))
      if (!up || up.boundingBox !== 'empty' || FLUID_RE.test(up.name)) return false
      g = bot.blockAt(p.offset(0, -1, 0))
      return !!(g && g.boundingBox === 'block' && !NOFLOOR.test(g.name))
    }
    return { level, spawnable, sources: src.length, cells: lvl.size }
  }
  const passCost = (x, y, z) => { const s = sid(x, y, z); return s == null ? 99 : cost(s) }
  return { compute, cost: passCost }
}

function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296 } }
const st = (name, props) => props ? sid(name, props) : mcData.blocksByName[name].defaultState
// A random lit landscape with every kind of light filter: full blocks, glass, leaves, ice, slabs, stairs, carpets, fences,
// water, lava, snow layers, plus every light source, some of them next to the unloaded edge of the loaded area.
function randomLightScene(seed) {
  const rand = rng(seed)
  const world = new World(null).sync
  for (let cx = -3; cx <= 2; cx++) for (let cz = -3; cz <= 2; cz++) world.setColumn(cx, cz, new Chunk({ minY: -64, worldHeight: 384 }))
  const fillers = [st('stone'), st('stone'), st('glass'), st('oak_leaves'), st('ice'), st('stone_slab', { type: 'bottom', waterlogged: false }),
    st('stone_slab', { type: 'top', waterlogged: false }), st('oak_stairs', { facing: 'east', half: 'bottom', shape: 'straight', waterlogged: false }),
    st('white_carpet'), st('oak_fence'), st('water'), st('snow', { layers: 3 }), st('farmland'), st('dirt_path'), st('bedrock'), st('cobblestone_wall'),
    st('oak_trapdoor', { facing: 'north', half: 'bottom', open: false, powered: false, waterlogged: false }), st('chest')]
  const sources = [st('torch'), st('lantern', { hanging: false, waterlogged: false }), st('glowstone'), st('soul_torch'), st('redstone_torch', { lit: true }),
    sid('campfire', { facing: 'north', lit: true, signal_fire: false, waterlogged: false }), sid('campfire', { facing: 'north', lit: false, signal_fire: false, waterlogged: false }),
    st('sea_lantern'), st('end_rod'), st('jack_o_lantern'), st('shroomlight')]
  for (let x = -48; x < 48; x++) for (let z = -48; z < 48; z++) {
    world.setBlockStateId(new Vec3(x, 62, z), st('stone'))
    world.setBlockStateId(new Vec3(x, 63, z), rand() < 0.9 ? st('grass_block') : fillers[(rand() * fillers.length) | 0])
    if (rand() < 0.002) world.setBlockStateId(new Vec3(x, 63, z), st('lava'))
    for (let y = 64; y <= 70; y++) { const r = rand(); if (r < 0.07) world.setBlockStateId(new Vec3(x, y, z), fillers[(rand() * fillers.length) | 0]) }
    if (rand() < 0.0015) world.setBlockStateId(new Vec3(x, 64 + ((rand() * 5) | 0), z), sources[(rand() * sources.length) | 0])
  }
  const emitIds = new Set(Object.keys(makeLight({ registry: mcData }, Vec3).EMIT).filter(n => mcData.blocksByName[n]).map(n => mcData.blocksByName[n].id))
  const bot = {
    version: '1.21.6', registry: mcData, world,
    blockAt: (p) => world.getBlock(p),
    entity: { position: new Vec3(0.5, 64, 0.5) },
    findBlocks({ matching, point, maxDistance, count }) {
      const ids = new Set(Array.isArray(matching) ? matching : [matching])
      const c = point.floored(), out = []
      for (let x = -48; x < 48; x++) for (let z = -48; z < 48; z++) for (let y = 60; y <= 72; y++) {
        const def = mcData.blocksByStateId[world.getBlockStateId(new Vec3(x, y, z))]
        if (!def || !ids.has(def.id) || !emitIds.has(def.id)) continue
        const p = new Vec3(x, y, z); if (p.distanceTo(c) <= maxDistance) out.push(p)
      }
      return out.sort((a, b) => a.distanceTo(c) - b.distanceTo(c)).slice(0, count)
    }
  }
  return { bot, world }
}

async function compareLight(bot, center, r, dy, opts, extraPoints = []) {
  const fast = await makeLight(bot, Vec3).compute(center, r, dy, opts)
  const ref = await referenceLight(bot, Vec3).compute(center, r, dy, opts)
  assert.equal(fast.cells, ref.cells, 'cells'); assert.equal(fast.sources, ref.sources, 'sources')
  const cx = Math.floor(center.x), cy = Math.floor(center.y), cz = Math.floor(center.z)
  let lit = 0, dark = 0
  for (let x = cx - r - 16; x <= cx + r + 16; x++) for (let z = cz - r - 16; z <= cz + r + 16; z++) for (let y = cy - 3; y <= cy + 8; y++) {
    const p = new Vec3(x, y, z)
    const a = fast.level(p), b = ref.level(p)
    if (a !== b) assert.fail(`level at ${p}: ${a} vs ${b}`)
    if (a) lit++
    if (Math.abs(x - cx) <= r && Math.abs(z - cz) <= r) { const s = fast.spawnable(p); if (s !== ref.spawnable(p)) assert.fail(`spawnable at ${p}`); if (s) dark++ }
  }
  for (const p of extraPoints) assert.equal(fast.level(p), ref.level(p), 'level at odd point ' + JSON.stringify(p))
  return { fast, ref, lit, dark }
}

test('light flood: typed grid equals the Map flood on random scenes, centers, radii and exclusions', async () => {
  let dark = 0
  for (const seed of [1, 2, 3]) {
    const { bot } = randomLightScene(seed)
    for (const [center, r, dy] of [[new Vec3(0, 64, 0), 32, 16], [new Vec3(7, 64, -5), 20, 8], [new Vec3(15, 66, 15), 40, 24], [new Vec3(-31, 64, -31), 12, 4]]) {
      const src = bot.findBlocks({ matching: [...new Set(Object.values(mcData.blocksByName).map(b => b.id))], point: center, maxDistance: r + 15, count: 4000 })
      const exclude = new Set(src.filter((_, i) => i % 3 === 0).map(p => p.x + ',' + p.y + ',' + p.z))
      const a = await compareLight(bot, center, r, dy, {})
      assert.ok(a.lit > 100, `a lit scene (lit ${a.lit})`)
      dark += a.dark + (await compareLight(bot, center, r, dy, { exclude })).dark
    }
  }
  assert.ok(dark > 50, 'scenes with spawnable cells: ' + dark)
})

test('light flood: odd centers and odd queries fall back to the original keys exactly', async () => {
  const { bot } = randomLightScene(4)
  const odd = [new Vec3(0.5, 64, 0.5), new Vec3(3, 64.25, -2), new Vec3(1e6, 64, 0), new Vec3(0, 64, 600), new Vec3(0, 64, 88), new Vec3(-0.5, 63.5, 0),
    { x: '3', y: '64', z: '1' }, new Vec3(0, 64 + 512, 0), new Vec3(0, 64 - 300, -1), new Vec3(NaN, 64, 0)]
  await compareLight(bot, new Vec3(0.5, 64.5, -0.5), 24, 12, {}, odd)   // fractional center: the Map flood
  await compareLight(bot, new Vec3(0, 64, 0), 24, 12, {}, odd)          // integer center: the grid
  // a findBlocks that returns a source far beyond the Map's distinct-key range: the Map flood, aliasing and all
  const far = new Vec3(0, 64, 0)
  const orig = bot.findBlocks
  bot.findBlocks = (o) => [...orig(o), new Vec3(5, 64 + 300, 5)]
  bot.world.setBlockStateId(new Vec3(5, 64 + 300, 5), st('glowstone'))
  await compareLight(bot, far, 16, 8, {}, odd)
  bot.findBlocks = orig
})

test('light: spawnable reads the live world after compute (mutations, unloads, reloads, overrides) exactly like before', async () => {
  const { bot, world } = randomLightScene(5)
  const center = new Vec3(0, 64, 0)
  const fast = await makeLight(bot, Vec3).compute(center, 30, 10)
  const ref = await referenceLight(bot, Vec3).compute(center, 30, 10)
  const sweep = () => {
    let n = 0
    for (let x = -30; x <= 30; x++) for (let z = -30; z <= 30; z++) {
      const p = new Vec3(x, 64, z), a = fast.spawnable(p)
      if (a !== ref.spawnable(p)) assert.fail('spawnable at ' + p)
      if (a) n++
    }
    return n
  }
  const n0 = sweep()
  assert.ok(n0 > 0)
  const darkCell = (() => { for (let x = -30; x <= 30; x++) for (let z = -30; z <= 30; z++) if (fast.spawnable(new Vec3(x, 64, z))) return new Vec3(x, 64, z) })()
  world.setBlockStateId(darkCell.offset(0, -1, 0), st('glass'))          // floor turns to glass: no longer spawnable, at once
  assert.equal(fast.spawnable(darkCell), false)
  world.setBlockStateId(darkCell.offset(0, -1, 0), st('stone'))
  assert.equal(fast.spawnable(darkCell), true)
  world.setBlockStateId(darkCell, st('water'))
  assert.equal(fast.spawnable(darkCell), false)
  world.setBlockStateId(darkCell, st('air'))
  sweep()
  const col = world.getColumn(darkCell.x >> 4, darkCell.z >> 4)
  world.unloadColumn(darkCell.x >> 4, darkCell.z >> 4)
  assert.equal(fast.spawnable(darkCell), false, 'unloaded is never spawnable')
  sweep()
  const fresh = new Chunk({ minY: -64, worldHeight: 384 })              // reloaded as a different column object
  fresh.setBlockStateId(new Vec3(darkCell.x & 15, 63, darkCell.z & 15), st('stone'))
  world.setColumn(darkCell.x >> 4, darkCell.z >> 4, fresh)
  assert.equal(fast.spawnable(darkCell), true, 'the new column is read, not the old one')
  sweep()
  world.setColumn(darkCell.x >> 4, darkCell.z >> 4, col)
  // a custom blockAt and a custom state reader stay authoritative
  let calls = 0
  const origAt = bot.blockAt
  bot.blockAt = (p) => { calls++; return origAt(p) }
  assert.equal(sweep(), n0)
  assert.ok(calls > 0, 'custom blockAt consulted')
  bot.blockAt = () => null
  assert.equal(sweep(), 0)
  bot.blockAt = origAt
})

test('light: per-state tables never leak between registries', async () => {
  const { bot, world } = randomLightScene(6)
  // a second registry in which stone lets light through and grass is no floor
  const stone = mcData.blocksByName.stone, grass = mcData.blocksByName.grass_block
  const byState = Object.assign({}, mcData.blocksByStateId)
  for (let s = stone.minStateId; s <= stone.maxStateId; s++) byState[s] = { ...byState[s], transparent: true, boundingBox: 'empty', filterLight: 0 }
  for (let s = grass.minStateId; s <= grass.maxStateId; s++) byState[s] = { ...byState[s], name: 'grass_slab_like' }
  const reg2 = Object.assign(Object.create(Object.getPrototypeOf(mcData)), mcData, { blocksByStateId: byState })
  const bot2 = { ...bot, registry: reg2 }
  const center = new Vec3(0, 64, 0)
  const before = await compareLight(bot, center, 24, 8, {})
  const other = await compareLight(bot2, center, 24, 8, {})
  assert.notEqual(other.lit, before.lit, 'the other registry changes the flood')
  assert.notEqual(other.dark, before.dark, 'and what counts as a floor')
  const after = await compareLight(bot, center, 24, 8, {})
  assert.equal(after.lit, before.lit); assert.equal(after.dark, before.dark)
  // passCost (used by brain/lightup) agrees too
  const a = makeLight(bot, Vec3), b = referenceLight(bot, Vec3)
  for (let x = -5; x <= 5; x++) for (let y = 62; y <= 66; y++) assert.equal(a.cost(x, y, 0), b.cost(x, y, 0))
  world.unloadColumn(0, 0)
  assert.equal(a.cost(1, 64, 1), b.cost(1, 64, 1))
})
