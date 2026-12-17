'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')

const VERSION = '1.21.6'
const registry = require('prismarine-registry')(VERSION)
const Chunk = require('prismarine-chunk')(registry)
const World = require('prismarine-world')(registry)
const mineflayerBlocks = require('mineflayer/lib/plugins/blocks')

const FS = require('../brain/autopilot/fastscan')
const makeSkills = require('../brain/autopilot/skills')
const makeGoals = require('../brain/autopilot/goals')
const makePlan = require('../brain/autopilot/plan')

function makeRealBot (radiusChunks = 3) {
  const bot = new EventEmitter()
  bot.version = VERSION
  bot.registry = registry
  bot.game = { minY: -64, height: 384 }
  bot._client = new EventEmitter()
  bot.entity = { position: new Vec3(0.5, 64, 2.5), onGround: true, yaw: 0, eyeHeight: 1.62 }
  bot.entities = { 1: bot.entity }
  bot.time = { day: 5, timeOfDay: 4000 }
  bot.health = 20
  bot.food = 20
  bot.username = 'TestBot'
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
  const grassId = registry.blocksByName.grass_block.defaultState
  const tmp = new Vec3(0, 0, 0)
  for (let cx = -radiusChunks; cx <= radiusChunks; cx++) {
    for (let cz = -radiusChunks; cz <= radiusChunks; cz++) {
      const col = new Chunk({ minY: -64, worldHeight: 384 })
      for (let x = 0; x < 16; x++) {
        for (let z = 0; z < 16; z++) {
          for (let y = 48; y <= 62; y++) { tmp.x = x; tmp.y = y; tmp.z = z; col.setBlockStateId(tmp, stoneId) }
          tmp.x = x; tmp.y = 63; tmp.z = z; col.setBlockStateId(tmp, grassId)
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
  return { bot, world, set }
}

const vecKeys = (arr) => arr.map(p => `${p.x},${p.y},${p.z}`)

test('FS.findBlocks matches stock bot.findBlocks across SingleValue, IndirectPalette, DirectPalette, floats, and unloads', () => {
  const { bot, world, set } = makeRealBot(3)
  assert.equal(FS.canFastScan(bot), true)

  const torchId = registry.blocksByName.torch.defaultState
  const wallTorchId = registry.blocksByName.wall_torch.defaultState
  const chestId = registry.blocksByName.chest.defaultState
  const wheatMin = registry.blocksByName.wheat.minStateId
  const berryMin = registry.blocksByName.sweet_berry_bush.minStateId
  const redBedId = registry.blocksByName.red_bed.defaultState
  const blueBedId = registry.blocksByName.blue_bed.defaultState

  // Place varied blocks across multiple chunk sections
  set(2, 64, 3, torchId)
  set(-14, 64, 18, wallTorchId)
  set(20, 64, -12, torchId)
  set(22, 64, -12, wallTorchId)
  set(0, 80, 0, torchId)
  set(-4, 64, -4, chestId)
  set(5, 64, 1, chestId)
  set(10, 64, 2, wheatMin + 7)
  set(11, 64, 2, wheatMin + 3)
  set(-12, 64, 8, berryMin + 2)
  set(-13, 64, 8, berryMin + 1)
  set(0, 64, 0, redBedId)
  set(-25, 64, 25, blueBedId)

  // Force a DirectPaletteContainer in section (1, 4, 1) (y=64..79) by writing >256 distinct stateIds
  let s = 1
  for (let lx = 0; lx < 16 && s < 400; lx++) {
    for (let lz = 0; lz < 16 && s < 400; lz++) {
      for (let ly = 0; ly < 2 && s < 400; ly++) {
        set(16 + lx, 64 + ly, 16 + lz, s++)
      }
    }
  }
  set(17, 66, 17, torchId)
  const directSec = world.getColumn(1, 1).sections[8]
  assert.equal(directSec.palette, undefined, 'DirectPaletteContainer expected for >256 distinct states')
  assert.ok(directSec.data && directSec.data.data, 'DirectPaletteContainer should hold BitArray')

  // Also test a SingleValueContainer that MATCHES (all-air section in sky!)
  const queries = [
    { matching: FS.blockIds(bot, /^(torch|wall_torch)$/), point: new Vec3(0, 64, 0), maxDistance: 48, count: 400 },
    { matching: FS.blockIds(bot, /^(torch|wall_torch)$/), point: new Vec3(0, 64, 0), maxDistance: 25, count: 3 },
    { matching: FS.blockIds(bot, /^chest$/), point: new Vec3(0, 64, 0), maxDistance: 12, count: 20 },
    { matching: FS.blockIds(bot, /^wheat$/), point: new Vec3(0, 64, 0), maxDistance: 40, count: 120 },
    { matching: FS.blockIds(bot, /^sweet_berry_bush$/), point: new Vec3(0, 64, 0), maxDistance: 32, count: 40 },
    { matching: FS.blockIds(bot, /_bed$/), maxDistance: 64, count: 8 },
    { matching: registry.blocksByName.torch.id, point: new Vec3(2, 64, 3), maxDistance: 4.5, count: 5 },
    { matching: FS.blockIds(bot, /^air$/), point: new Vec3(0, 120, 0), maxDistance: 6, count: 50 },
    { matching: FS.blockIds(bot, /^furnace$/), maxDistance: 48, count: 1 }
  ]

  for (const q of queries) {
    const ref = bot.findBlocks(q)
    const fast = FS.findBlocks(bot, q)
    assert.deepEqual(vecKeys(fast), vecKeys(ref), `parity mismatch for query maxDistance=${q.maxDistance} count=${q.count}`)
  }

  // Dynamic update + unload/reload: no stale cache across calls
  const fId = registry.blocksByName.furnace.defaultState
  assert.equal(FS.findBlock(bot, { matching: FS.blockIds(bot, 'furnace'), maxDistance: 48 }), null)
  set(18, 64, 0, fId)
  const found = FS.findBlock(bot, { matching: FS.blockIds(bot, 'furnace'), maxDistance: 48 })
  assert.ok(found && found.position.equals(new Vec3(18, 64, 0)))

  // Unload chunk (1, 0): furnace disappears immediately
  const col10 = world.getColumn(1, 0)
  world.unloadColumn(1, 0)
  assert.equal(FS.findBlock(bot, { matching: FS.blockIds(bot, 'furnace'), maxDistance: 48 }), null)
  // Reload chunk (1, 0): furnace reappears immediately
  world.setColumn(1, 0, col10, false)
  const foundAgain = FS.findBlock(bot, { matching: FS.blockIds(bot, 'furnace'), maxDistance: 48 })
  assert.ok(foundAgain && foundAgain.position.equals(new Vec3(18, 64, 0)))
})

test('FS.hasTorchPair and FS.findTorchPairs match naive O(N^2) torch-spacing logic', () => {
  const naive = (ts) => {
    const near = (a, b) => !a.equals(b) && Math.abs(a.x - b.x) <= 2 && Math.abs(a.y - b.y) <= 2 && Math.abs(a.z - b.z) <= 2
    const out = []
    for (const t of ts) { const n = ts.filter(o => near(t, o)).length; if (n) out.push({ t, n }) }
    return out.sort((a, b) => b.n - a.n)
  }

  // Spaced at distance 3 (allowed)
  const spaced = [new Vec3(0, 64, 0), new Vec3(3, 64, 0), new Vec3(0, 64, 3), new Vec3(0, 67, 0)]
  assert.equal(FS.hasTorchPair(spaced), false)
  assert.deepEqual(FS.findTorchPairs(spaced), [])

  // Crowded cluster + boundary dy=2 + negative coords
  const mixed = [
    new Vec3(-10, 64, -10),
    new Vec3(-8, 66, -12), // dx=2, dy=2, dz=2 -> pair!
    new Vec3(0, 64, 0),
    new Vec3(1, 64, 0),
    new Vec3(2, 64, 0),
    new Vec3(10, 64, 10),
    new Vec3(13, 64, 10)   // dx=3 -> NOT pair
  ]
  const ref = naive(mixed)
  const opt = FS.findTorchPairs(mixed)
  assert.equal(FS.hasTorchPair(mixed), true)
  assert.deepEqual(
    opt.map(x => [x.t.x, x.t.y, x.t.z, x.n]),
    ref.map(x => [x.t.x, x.t.y, x.t.z, x.n])
  )
})

test('pick-local home() memoization scans once per G.pick() when st.home is null and sees a new bed on the next pick', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-need-opt-'))
  const prevReg = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  t.after(() => {
    if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const { bot, set } = makeRealBot(2)
  // Wrap findBlocks to count bed-search calls (also forces stock fallback cleanly)
  const origFB = bot.findBlocks
  let bedScans = 0
  const bedIds = new Set(FS.blockIds(bot, /_bed$/))
  bot.findBlocks = (o) => {
    if (Array.isArray(o.matching) && o.matching.some(id => bedIds.has(id))) bedScans++
    return origFB(o)
  }
  const api = {
    statePath: (f) => path.join(dir, f),
    profile: { get: () => ({ role: 'hillclimber', steps: null }) },
    say () {}, log () {}
  }
  const S = makeSkills({ bot, api, log () {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  const G = makeGoals(S, {}, api, () => {})
  makePlan(G, S, {}, api, () => {})
  t.after(() => { try { G.dispose && G.dispose() } catch {} })

  // Place a furnace so furnace step does not stop early; picker scans all steps!
  set(3, 64, 0, registry.blocksByName.furnace.defaultState)
  bedScans = 0
  G.pick()
  assert.equal(bedScans, 1, 'home() must scan for beds at most once per G.pick() when st.home is null')
  assert.equal(G._pickScope, null, 'pick scope must be cleared before G.pick() returns')
  assert.equal(G.state.home, undefined)

  // Now place a bed before the very next G.pick(): zero cross-tick staleness!
  set(2, 64, 2, registry.blocksByName.red_bed.defaultState)
  bedScans = 0
  G.pick()
  assert.equal(bedScans, 1)
  assert.deepEqual(G.state.home, [2, 64, 2], 'newly placed bed must be discovered on the very next G.pick()')
})

test('plan.js and goals.js need() decisions stay identical under dynamic world edits (wheat, berries, chests, torches, furnace)', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-need-dyn-'))
  const prevReg = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  t.after(() => {
    if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const { bot, set } = makeRealBot(3)
  set(0, 64, 0, registry.blocksByName.red_bed.defaultState)
  const api = {
    statePath: (f) => path.join(dir, f),
    profile: { get: () => ({ role: 'hillclimber', steps: null }) },
    say () {}, log () {}
  }
  const S = makeSkills({ bot, api, log () {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  const G = makeGoals(S, {}, api, () => {})
  G.state.home = [0, 64, 0]
  G.state.lightAt = Date.now() + 9999999
  G.state.shelterPauseUntil = Date.now() + 9999999
  makePlan(G, S, {}, api, () => {})
  t.after(() => { try { G.dispose && G.dispose() } catch {} })

  const step = (id) => G.steps.find(s => s.id === id)
  const checkParity = (label) => {
    for (const id of ['furnace', 'harvest', 'storage', 'berries', 'torch-spacing', 'torches', 'tool-kit']) {
      delete G.state._ripeAt
      bot._disableFastScan = true
      const ref = !!step(id).need()
      delete G.state._ripeAt
      bot._disableFastScan = false
      const opt = !!step(id).need()
      assert.equal(opt, ref, `${label}: step ${id} mismatch (opt=${opt}, ref=${ref})`)
    }
  }

  checkParity('initial empty base')

  // Add furnace, chest, ripe berries, 4 ripe wheat, crowded torches
  set(3, 64, 0, registry.blocksByName.furnace.defaultState)
  set(-2, 64, 0, registry.blocksByName.chest.defaultState)
  set(-10, 64, 5, registry.blocksByName.sweet_berry_bush.minStateId + 2)
  for (let i = 0; i < 4; i++) set(6 + i, 64, 0, registry.blocksByName.wheat.minStateId + 7)
  set(12, 64, 12, registry.blocksByName.torch.defaultState)
  set(14, 64, 12, registry.blocksByName.torch.defaultState)

  checkParity('populated base')
  assert.equal(!!step('furnace').need(), false)
  assert.equal(!!step('storage').need(), false)
  assert.equal(!!step('berries').need(), true)
  delete G.state._ripeAt
  assert.equal(!!step('harvest').need(), true)
  assert.equal(!!step('torch-spacing').need(), true)
})

test('custom overrides on bot.findBlocks, bot.blockAt, S.furnaceNear, and S.knownTable bypass fastscan safely', () => {
  const { bot } = makeRealBot(1)
  assert.equal(FS.canFastScan(bot), true)

  let customCalls = 0
  const savedFB = bot.findBlocks
  bot.findBlocks = () => { customCalls++; return [new Vec3(1, 64, 1)] }
  assert.equal(FS.canFastScan(bot), false)
  const r = FS.findBlocks(bot, { matching: [1], maxDistance: 16, count: 1 })
  assert.equal(customCalls, 1)
  assert.equal(r.length, 1)
  bot.findBlocks = savedFB
  assert.equal(FS.canFastScan(bot), true)

  const savedBA = bot.blockAt
  bot.blockAt = () => null
  assert.equal(FS.canFastScan(bot), false)
  bot.blockAt = savedBA
  assert.equal(FS.canFastScan(bot), true)

  let fnCalls = 0
  const fakeS = { bot, furnaceNear: () => { fnCalls++; return { name: 'furnace' } }, knownTable: () => { fnCalls++; return { name: 'crafting_table' } } }
  assert.ok(FS.furnaceNear(fakeS, 32))
  assert.ok(FS.knownTable(fakeS, 48))
  assert.equal(fnCalls, 2)
})

test('reusing a mutable matching list respects replacements at the same length', () => {
  const { bot, set } = makeRealBot(0)
  set(2, 64, 2, registry.blocksByName.furnace.defaultState)
  const matching = [registry.blocksByName.furnace.id]
  const query = { matching, maxDistance: 4 }
  assert.equal(FS.findBlocks(bot, query).length, 1)
  matching[0] = registry.blocksByName.chest.id
  assert.deepEqual(FS.findBlocks(bot, query), [])
})

test('custom single-block lookup is respected even when bulk lookup is stock', () => {
  const { bot, set } = makeRealBot(0)
  set(2, 64, 2, registry.blocksByName.furnace.defaultState)
  bot.findBlock = () => null
  assert.equal(FS.findBlock(bot, { matching: registry.blocksByName.furnace.id, maxDistance: 4 }), null)
})

test('a custom reader can filter a stock world without losing its policy', () => {
  const { bot } = makeRealBot(0)
  bot.blockAt = p => p.y < 64 ? null : bot.world.getBlock(p)
  assert.equal(FS.canFastScan(bot), false)
})

// ---------------------------------------------------------------------------------------------------------------------
// #771: findBlocks tests 4 or 8 cells per 32-bit word of a palette section. Compared, cell list and order, with the stock
// bot.findBlocks and with fastscan's own per-cell loops, over random worlds that change between calls.
// ---------------------------------------------------------------------------------------------------------------------
function mulberry32 (a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 } }

function threeWays (bot, q, label) {
  FS._setSwarScan(false)
  let loops
  try { loops = FS.findBlocks(bot, q) } finally { FS._setSwarScan(true) }
  const swar = FS.findBlocks(bot, q)
  bot._disableFastScan = true
  let stock
  try { stock = FS.findBlocks(bot, q) } finally { bot._disableFastScan = false }
  assert.deepEqual(vecKeys(swar), vecKeys(loops), `word scan vs per-cell loops: ${label}`)
  assert.deepEqual(vecKeys(swar), vecKeys(stock), `word scan vs stock bot.findBlocks: ${label}`)
  return swar
}

test('#771 findBlocks word scan equals the per-cell loops and stock findBlocks over random palettes (4, 5, 8 bits, direct) and edits', () => {
  const { bot, world, set } = makeRealBot(2)
  const rnd = mulberry32(771)
  const pick = (a) => a[Math.floor(rnd() * a.length)]
  const torch = registry.blocksByName.torch.defaultState
  const wallTorch = registry.blocksByName.wall_torch.defaultState
  const filler = registry.blocksArray.filter(b => b.boundingBox === 'block' && !/torch/.test(b.name)).map(b => b.defaultState)
  const queries = () => [
    { matching: FS.blockIds(bot, /^(torch|wall_torch)$/), point: new Vec3(Math.floor(rnd() * 20 - 10), 64, Math.floor(rnd() * 20 - 10)), maxDistance: 40, count: 400 },
    { matching: FS.blockIds(bot, /^(torch|wall_torch)$/), point: new Vec3(rnd() * 10, 64.5, rnd() * 10), maxDistance: 17.5, count: 3 },
    { matching: registry.blocksByName.torch.id, point: new Vec3(0, 70, 0), maxDistance: 30, count: 12 },
    { matching: FS.blockIds(bot, /^stone$/), point: new Vec3(3, 55, 3), maxDistance: 9, count: 5000 }, // thousands of matches per section
    { matching: FS.blockIds(bot, /^(stone|grass_block|torch)$/), point: new Vec3(-5, 62, 7), maxDistance: 12, count: 300 }
  ]
  let checked = 0
  const seenBits = new Set()
  for (let round = 0; round < 6; round++) {
    // palette sizes per section: small (4 bits), 17..32 (5 bits: per-cell loops), 33..256 (8 bits), >256 (direct)
    const distinct = [6, 12, 24, 60, 200, 300][round]
    for (let i = 0; i < 400; i++) {
      const x = Math.floor(rnd() * 64) - 32, z = Math.floor(rnd() * 64) - 32, y = 64 + Math.floor(rnd() * 16)
      set(x, y, z, i % distinct < 3 ? pick([torch, wallTorch]) : filler[(i * 7 + round * 31) % Math.min(filler.length, distinct)])
    }
    // one dense section per round (chunk (round % 3 - 1, 0), y 64..79) with `distinct` states: 8-bit and direct palettes
    const dx0 = (round % 3 - 1) * 16
    for (let i = 0; i < distinct + 40; i++) {
      const c = i % 4096
      set(dx0 + (c & 15), 64 + (c >> 8), (c >> 4) & 15, i % 17 === 0 ? pick([torch, wallTorch]) : filler[(i + round * 13) % Math.min(filler.length, distinct)])
    }
    // edits between calls: torches removed and added, a column dropped and restored
    for (let i = 0; i < 20; i++) set(Math.floor(rnd() * 64) - 32, 64 + Math.floor(rnd() * 16), Math.floor(rnd() * 64) - 32, rnd() < 0.5 ? torch : registry.blocksByName.air.defaultState)
    const bits = new Set()
    for (let cx = -2; cx <= 2; cx++) for (let cz = -2; cz <= 2; cz++) { const sec = world.getColumn(cx, cz).sections[8]; if (sec && sec.data && sec.data.data) bits.add(sec.palette ? sec.data.data.bitsPerValue : 'direct') }
    for (const b of bits) seenBits.add(b)
    for (const q of queries()) { threeWays(bot, q, `round ${round} bits ${[...bits].join('/')} md ${q.maxDistance}`); checked++ }
    if (round === 2) {
      const c = world.getColumn(1, 1)
      world.unloadColumn(1, 1)
      for (const q of queries()) threeWays(bot, q, 'column unloaded')
      world.setColumn(1, 1, c, false)
    }
  }
  assert.ok(checked >= 30)
  for (const b of [4, 5, 8, 'direct']) assert.ok(seenBits.has(b), `a ${b}-bit section was scanned (${[...seenBits]})`)
})

test('#771 findBlocks word scan keeps the per-cell loops\' answer on a malformed section (palette index past the palette, stale mask slots)', () => {
  const run = (swar) => {
    const { bot, world, set } = makeRealBot(1)
    // a 4-bit section whose palette puts torch/wall torch at indices 9 and 11: the shared mask is marked there
    const fill = registry.blocksArray.filter(b => b.boundingBox === 'block').slice(0, 9).map(b => b.defaultState)
    for (let i = 0; i < fill.length; i++) set(i, 70, 0, fill[i])
    set(10, 70, 0, registry.blocksByName.torch.defaultState)
    set(11, 70, 0, registry.blocksByName.oak_planks.defaultState)
    set(12, 70, 0, registry.blocksByName.wall_torch.defaultState)
    const ids = FS.blockIds(bot, /^(torch|wall_torch|oak_planks)$/)
    // the other column: palette [air, torch, wall_torch] but raw cells holding index 11 and 13 (no such palette entry)
    set(-10, 66, -10, registry.blocksByName.torch.defaultState)
    set(-11, 66, -10, registry.blocksByName.wall_torch.defaultState)
    const sec = world.getColumn(-1, -1).sections[8]
    assert.equal(sec.palette.length, 3)
    // straight into the BitArray (the container's own set would add a palette entry)
    sec.data.data.set(((66 & 15) << 8) | (5 << 4) | 5, 11)
    sec.data.data.set(((67 & 15) << 8) | (6 << 4) | 4, 13)
    assert.equal(sec.palette.length, 3)
    FS._setSwarScan(swar)
    try {
      const a = FS.findBlocks(bot, { matching: ids, point: new Vec3(0, 70, 0), maxDistance: 20, count: 100 })
      const b = FS.findBlocks(bot, { matching: ids, point: new Vec3(-8, 66, -8), maxDistance: 12, count: 100 })
      return [vecKeys(a), vecKeys(b)]
    } finally { FS._setSwarScan(true) }
  }
  const loops = run(false)
  const swar = run(true)
  assert.deepEqual(swar, loops)
  // the cell holding index 11 counts (its mask slot is still marked from the first section), the one holding 13 does not
  assert.ok(loops[1].includes('-11,66,-11'), loops[1].join(' '))
  assert.ok(!loops[1].includes('-12,67,-10'), loops[1].join(' '))
})

test('#771 FS.hasTorchPair (packed bucket keys) equals a brute-force pair search, near home and far apart', () => {
  const rnd = mulberry32(4242)
  const brute = (ts) => { for (let i = 0; i < ts.length; i++) for (let j = 0; j < i; j++) { const a = ts[i], b = ts[j]; if (!(a.x === b.x && a.y === b.y && a.z === b.z) && Math.abs(a.x - b.x) <= 2 && Math.abs(a.y - b.y) <= 2 && Math.abs(a.z - b.z) <= 2) return true } return false }
  let yes = 0, no = 0
  for (let k = 0; k < 400; k++) {
    const spread = [6, 40, 200, 5000, 3e7][k % 5] // the last two leave the packed range: the string-key path
    const n = 2 + Math.floor(rnd() * 60)
    const ts = []
    for (let i = 0; i < n; i++) ts.push(new Vec3(Math.floor((rnd() - 0.5) * spread), Math.floor(rnd() * 40) - 20, Math.floor((rnd() - 0.5) * spread)))
    if (k % 7 === 0) ts.push(ts[0].clone()) // duplicates are not pairs
    const want = brute(ts)
    assert.equal(FS.hasTorchPair(ts), want, `case ${k}`)
    if (want) yes++; else no++
  }
  assert.ok(yes > 50 && no > 50, `both answers exercised (${yes}/${no})`)
})
