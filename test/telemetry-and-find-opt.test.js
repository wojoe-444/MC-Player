'use strict'
// Wave 18B: brain/crafting/find.js keeps resolved names per query and scans the exact and the widened block names in one pass.
// Every search here is compared field for field with a stock reference: a fresh finder (no kept names) on the same bot with
// bot._disableFastScan set, so it runs the plain two-scan search over mineflayer's own bot.findBlocks.
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')

const VERSION = '1.21.6'
const registry = require('prismarine-registry')(VERSION)
const Chunk = require('prismarine-chunk')(registry)
const World = require('prismarine-world')(registry)
const mineflayerBlocks = require('mineflayer/lib/plugins/blocks')

const createFinder = require('../brain/crafting/find')
const FS = require('../brain/autopilot/fastscan')

const S = (name) => registry.blocksByName[name].defaultState

function makeBot (r = 3) {
  const bot = new EventEmitter()
  bot.version = VERSION
  bot.registry = registry
  bot.game = { minY: -64, height: 384, dimension: 'overworld' }
  bot._client = new EventEmitter()
  bot.entity = { position: new Vec3(0.5, 64, 0.5), onGround: true, yaw: 0, eyeHeight: 1.62 }
  bot.entities = { 1: bot.entity }
  bot.username = 'Smeo444'
  bot.inventory = { slots: new Array(46).fill(null), items: () => [] }
  const world = new World(null, null, 0).sync
  bot.world = world
  mineflayerBlocks(bot, { version: VERSION })
  bot.world = world
  const tmp = new Vec3(0, 0, 0)
  for (let cx = -r; cx <= r; cx++) for (let cz = -r; cz <= r; cz++) {
    const col = new Chunk({ minY: -64, worldHeight: 384 })
    for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) {
      for (let y = 58; y <= 62; y++) { tmp.x = x; tmp.y = y; tmp.z = z; col.setBlockStateId(tmp, S('stone')) }
      tmp.x = x; tmp.y = 63; tmp.z = z; col.setBlockStateId(tmp, S('grass_block'))
    }
    world.setColumn(cx, cz, col, false)
  }
  const set = (x, y, z, id) => { const col = world.getColumn(x >> 4, z >> 4); if (col) col.setBlockStateId(new Vec3(x & 15, y, z & 15), id) }
  return { bot, world, set }
}

const CFG = { findRadius: 64, findBlockCount: 600 }
const NEAR = { findRadius: 32, findBlockCount: 600 }     // the edit and override tests: the stock reference is slow at radius 64
const finderFor = (bot, chestList = [], config = CFG) => createFinder({ api: { bot, now: () => 0, say () {} }, chests: { entries: () => chestList }, config, outFile: null })

// everything a caller can see in a search result, as plain data
function plain (r) {
  if (!r) return r
  const v = (p) => [p.x, p.y, p.z]
  return {
    what: r.what, nm: r.nm, widened: r.widened, blocksTotal: r.blocksTotal, capped: r.capped, bag: [...r.bag],
    hits: r.hits.map(h => h.kind === 'chest'
      ? { kind: h.kind, pos: v(h.pos), dist: h.dist, counts: h.counts, total: h.total }
      : { kind: h.kind, pos: v(h.pos), dist: h.dist, n: h.n, name: h.name, area: h.area }),
    chestHits: r.chestHits.length, blockHits: r.blockHits.length
  }
}

// the stock reference for the same bot, world and overrides
function reference (bot, what, chestList, config) {
  const was = bot._disableFastScan
  bot._disableFastScan = true
  try { return plain(finderFor(bot, chestList, config).search(what)) } finally { bot._disableFastScan = was }
}

function same (finder, bot, what, chestList, config) {
  const got = plain(finder.search(what))
  assert.deepEqual(got, reference(bot, what, chestList, config), `search(${JSON.stringify(what)})`)
  return got
}

// replace a section with a SingleValueContainer holding one state (what a server sends for a uniform section)
function singleValueSection (world, cx, cz, sectionY, stateId) {
  const col = world.getColumn(cx, cz)
  const old = col.sections[sectionY]
  col.sections[sectionY] = new old.constructor({ singleValue: stateId, noSizePrefix: old.noSizePrefix, hasFluidCount: old.hasFluidCount })
  return col.sections[sectionY]
}

const QUERIES = ['diamond_ore', 'deepslate_diamond_ore', 'birch_log', 'stone', 'air', 'glass', 'chest', 'planks', 'galss', 'zzzz', 'iron', '', 'oak log']

test('stock world: SingleValue, Indirect and Direct sections and unloads match the stock two-scan search', (t) => {
  const { bot, world, set } = makeBot(3)
  assert.equal(FS.canFastScan(bot), true)
  // widened-only hits in an Indirect section (exact miss -> the single union scan feeds the widened list)
  set(9, 40, -7, S('deepslate_diamond_ore')); set(10, 40, -7, S('deepslate_diamond_ore')); set(-30, 20, 30, S('deepslate_diamond_ore'))
  set(5, 64, 5, S('birch_log')); set(5, 65, 5, S('stripped_birch_log')); set(20, 64, -20, S('stripped_birch_log'))
  set(12, 64, 2, S('glass_pane')); set(-3, 64, 9, S('tinted_glass'))
  set(-8, 64, -8, S('chest'))
  // a SingleValue section made entirely of a widened block, and one made entirely of an exact block
  const sv = singleValueSection(world, 2, -2, 5, S('deepslate_diamond_ore'))   // y = 16..31
  assert.equal(sv.palette, undefined); assert.equal(typeof sv.data.value, 'number')
  singleValueSection(world, -2, 1, 6, S('oak_log'))                            // y = 32..47
  // a DirectPalette section (> 256 distinct states) holding one diamond_ore
  let s = 1
  for (let lx = 0; lx < 16 && s < 400; lx++) for (let lz = 0; lz < 16 && s < 400; lz++) for (let ly = 0; ly < 2 && s < 400; ly++) set(16 + lx, 80 + ly, 16 + lz, s++)
  set(17, 82, 17, S('diamond_ore'))
  const direct = world.getColumn(1, 1).sections[9]
  assert.equal(direct.palette, undefined, 'DirectPaletteContainer expected')

  const finder = finderFor(bot)
  for (let round = 0; round < 2; round++) for (const q of QUERIES) same(finder, bot, q)   // round 2 answers from the kept names

  // unload the Direct section's column and the SingleValue column: both vanish at once
  world.unloadColumn(1, 1); world.unloadColumn(2, -2)
  for (const q of QUERIES) same(finder, bot, q)
  // and a smaller cap and radius (capped unions)
  const small = { findRadius: 40, findBlockCount: 5 }
  const f2 = finderFor(bot, [], small)
  for (const q of QUERIES) same(f2, bot, q, [], small)
})

test('a miss scans once; a capped union holding widened blocks falls back to the two plain scans', (t) => {
  const { bot, set } = makeBot(2)
  const finder = finderFor(bot)
  const calls = t.mock.method(FS, 'findBlocks')
  // the optimized search alone (counted), then the stock reference for the same world
  const scans = (what) => {
    calls.mock.resetCalls()
    const got = plain(finder.search(what))
    const n = calls.mock.callCount()
    assert.deepEqual(got, reference(bot, what), `search(${what})`)
    return { got, n }
  }
  assert.equal(scans('diamond_ore').n, 1)              // exact miss, widened miss: one union scan
  set(3, 64, 3, S('deepslate_diamond_ore'))
  const hit = scans('diamond_ore')                     // widened hit from the same single scan
  assert.equal(hit.n, 1)
  assert.equal(hit.got.widened, true)
  assert.deepEqual(hit.got.hits[0].pos, [3, 64, 3])
  assert.equal(scans('deepslate_diamond_ore').n, 1)    // exact hit, nothing wider: the plain exact scan only

  // stone everywhere, nothing widened near: the capped union is all exact -> one scan
  const stone = scans('stone')
  assert.equal(stone.got.capped, true)
  assert.equal(stone.n, 1)
  // stone_bricks all around the bot: the capped union holds widened blocks -> union, then the plain exact scan
  for (let x = -12; x <= 12; x++) for (let z = -12; z <= 12; z++) set(x, 64, z, S('stone_bricks'))
  const bricks = scans('stone')
  assert.equal(bricks.got.capped, true)
  assert.equal(bricks.n, 2)
})

test('live block edits between calls are seen at once (kept names never keep world state)', () => {
  const { bot, set, world } = makeBot(2)
  const finder = finderFor(bot, [], NEAR)
  const chests = [{ pos: new Vec3(4, 64, 4), items: { diamond: 3 } }]
  const fc = finderFor(bot, chests, NEAR)
  for (const step of [
    () => {},
    () => set(6, 50, 6, S('diamond_ore')),
    () => set(6, 50, 6, S('air')),
    () => set(-6, 30, 6, S('deepslate_diamond_ore')),
    () => set(-5, 30, 6, S('diamond_ore')),
    () => { set(-6, 30, 6, S('air')); set(-5, 30, 6, S('air')) },
    () => world.unloadColumn(0, 0),
    () => set(20, 64, 20, S('oak_log'))
  ]) {
    step()
    for (const q of ['diamond_ore', 'diamond', 'oak_log', 'log']) { same(finder, bot, q, [], NEAR); same(fc, bot, q, chests, NEAR) }
  }
})

test('custom bot.findBlocks / bot.blockAt / world.getBlock: the stock fallback runs, unchanged', (t) => {
  const { bot, set } = makeBot(2)
  set(3, 40, 3, S('deepslate_diamond_ore')); set(4, 64, 4, S('birch_log'))
  const finder = finderFor(bot, [], NEAR)
  const stockFind = bot.findBlocks
  // a custom findBlocks that also mutates its matching array: each call must get a fresh copy, as before
  const seen = []
  bot.findBlocks = (o) => { seen.push(o.matching.slice()); const r = stockFind(o); o.matching.push(1); return r }
  const fsCalls = t.mock.method(FS, 'canFastScan')
  for (let i = 0; i < 3; i++) same(finder, bot, 'diamond_ore', [], NEAR)
  assert.ok(fsCalls.mock.calls.every(c => c.result === false), 'fast scan must be refused')
  // per search: the exact scan then the widened scan (no union), always with the plain id lists
  const exactIds = [registry.blocksByName.diamond_ore.id], wideIds = [registry.blocksByName.deepslate_diamond_ore.id]
  assert.deepEqual(seen.slice(0, 2), [exactIds, wideIds])
  assert.ok(seen.every(m => m.length === 1), 'a mutated matching array leaked into a later call')
  bot.findBlocks = stockFind

  // custom blockAt: renames what it reads (fallback, names come from the custom reader)
  const stockAt = bot.blockAt
  bot.blockAt = function (p, extra) { const b = stockAt(p, extra); if (b) b.name = 'custom_' + b.name; return b }
  same(finder, bot, 'diamond_ore', [], NEAR); same(finder, bot, 'birch_log', [], NEAR)
  bot.blockAt = stockAt

  // custom world.getBlock: refuses the fast path
  const wg = bot.world.getBlock
  bot.world.getBlock = function (p) { return wg.call(this, p) }
  assert.equal(FS.canFastScan(bot), false)
  same(finder, bot, 'diamond_ore', [], NEAR); same(finder, bot, 'birch_log', [], NEAR)
  delete bot.world.getBlock
  assert.equal(FS.canFastScan(bot), true)
  same(finder, bot, 'diamond_ore', [], NEAR)
})

test('malformed and empty chunks: no columns, a section without data, an unknown state id', () => {
  // no world at all
  const empty = makeBot(-1)
  const f0 = finderFor(empty.bot)
  for (const q of QUERIES) same(f0, empty.bot, q)

  const { bot, world, set } = makeBot(1)
  set(2, 40, 2, S('deepslate_diamond_ore'))
  // a state id past the registry next to a widened hit: matched by no list, read by nothing, changes nothing
  const past = Math.max(...registry.blocksArray.map(b => b.maxStateId)) + 5
  set(3, 40, 2, past)
  const finder = finderFor(bot)
  same(finder, bot, 'diamond_ore')
  // a section without data (fastscan hands the whole scan to the stock findBlocks)
  const col = world.getColumn(-1, -1)
  col.sections[7] = { data: null, palette: undefined, get () { return 0 } }
  try { same(finder, bot, 'diamond_ore') } catch (e) { assert.throws(() => reference(bot, 'diamond_ore')) }
  world.unloadColumn(-1, -1)
  same(finder, bot, 'diamond_ore')
  same(finder, bot, 'stone')
})

test('kept names are handed out fresh, bounded, and non-string queries resolve as before', () => {
  const { bot } = makeBot(0)
  const finder = finderFor(bot)
  const a = finder.names('planks')
  a.blocks.push('bogus'); a.items.length = 0; a.wideBlocks.push('x')
  const b = finder.names('planks')
  assert.deepEqual(b, finderFor(bot).names('planks'))
  const r = finder.search('planks'); r.nm.blocks.length = 0
  assert.deepEqual(finder.search('planks').nm, finderFor(bot).names('planks'))
  for (const q of [null, undefined, 42, ['glass'], { toString: () => 'glass' }]) assert.deepEqual(finder.names(q), finderFor(bot).names(q))
  // more distinct queries than the memo holds: every answer still matches a fresh finder
  const words = registry.blocksArray.slice(0, 150).map(b => b.name)
  for (const w of words) assert.deepEqual(finder.names(w), finderFor(bot).names(w))
  for (const w of words.slice(0, 10)) assert.deepEqual(finder.names(w), finderFor(bot).names(w))
  assert.equal(finder.knows('zzzz'), false); assert.equal(finder.knows('glass'), true)
})
