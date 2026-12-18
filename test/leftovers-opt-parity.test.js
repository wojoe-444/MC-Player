'use strict'
// Adversarial parity for the leftovers fast path (brain/leftovers/fast.js) against the reference (lib.js over the stock bot.blockAt, which is what
// scan() runs with bot._disableFastScan). Every scan here is run twice on the same live world, once each way, by two module instances with the
// same clock, and the results (and the state files) must be identical field by field. Spies on fast.js say which path actually ran, so a test
// cannot pass by quietly running the reference both times.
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
const PC = require('prismarine-chunk/src/pc/common/PaletteContainer')
const F = require('../brain/leftovers/fast')
const L = require('../brain/leftovers/lib')
const registerLeftovers = require('../brain/leftovers')

const S = (name) => registry.blocksByName[name].defaultState
const T0 = 1794000000000, MIN = 60000

// ---- spies: which path ran ----
const spy = { readers: 0, fastScaffold: 0, fastTrees: 0, bails: 0 }
const resetSpy = () => { spy.readers = 0; spy.fastScaffold = 0; spy.fastTrees = 0; spy.bails = 0 }
for (const k of ['scaffold', 'trees']) {                                                 // lib.js's fallback reads through rd.nameAt, which can hand over too
  const orig = L[k]
  L[k] = function (...a) { try { return orig.apply(this, a) } catch (e) { if (e === F.BAIL) spy.bails++; throw e } }
}
for (const k of ['makeReader', 'scaffold', 'trees']) {
  const orig = F[k]
  F[k] = function (...a) {
    try {
      const r = orig.apply(this, a)
      if (k === 'makeReader' && r) spy.readers++
      if (k === 'scaffold' && r) spy.fastScaffold++
      if (k === 'trees' && r) spy.fastTrees++
      return r
    } catch (e) { if (e === F.BAIL) spy.bails++; throw e }
  }
}

// ---- a real Prismarine world with mineflayer's stock blockAt / findBlocks ----
function rig(t, { cx0 = -3, cx1 = 3, cz0 = -3, cz1 = 3, home = [30, 64, 0], pos = [0.5, 64, 0.5] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'left-par-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const bot = new EventEmitter()
  bot.version = VERSION
  bot.registry = registry
  bot.game = { minY: -64, height: 384 }
  bot._client = new EventEmitter()
  bot.entity = { position: new Vec3(...pos), onGround: true, yaw: 0, eyeHeight: 1.62 }
  bot.username = 'OzoGo444'
  const world = new World(null, null, 0).sync
  bot.world = world
  mineflayerBlocks(bot, { version: VERSION })
  bot.world = world
  const column = () => {
    const col = new Chunk({ minY: -64, worldHeight: 384 })
    const p = new Vec3(0, 0, 0)
    for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) {
      for (let y = 58; y <= 62; y++) { p.set(x, y, z); col.setBlockStateId(p, S('stone')) }
      p.set(x, 63, z); col.setBlockStateId(p, S('grass_block'))
    }
    return col
  }
  for (let cx = cx0; cx <= cx1; cx++) for (let cz = cz0; cz <= cz1; cz++) world.setColumn(cx, cz, column(), false)
  const set = (x, y, z, name) => { const col = world.getColumn(x >> 4, z >> 4); if (col) col.setBlockStateId(new Vec3(x & 15, y, z & 15), typeof name === 'number' ? name : S(name)) }
  const cells = [], byKey = new Map()
  const rec = (c) => { cells.push(c); byKey.set(`${c.x},${c.y},${c.z}`, c) }
  const place = (x, y, z, block, extra = {}) => { set(x, y, z, block); rec({ x, y, z, op: 'p', block, by: 'OzoGo444', t: T0 - 30 * MIN, space: null, via: null, ...extra }) }
  const dig = (x, y, z, block, extra = {}) => { set(x, y, z, 'air'); rec({ x, y, z, op: 'd', block, by: 'OzoGo444', t: T0 - 30 * MIN, space: null, via: 'chop', ...extra }) }
  bot._ledger = {
    near: (c, r) => cells.filter(x => Math.max(Math.abs(x.x - c.x), Math.abs(x.y - c.y), Math.abs(x.z - c.z)) <= r).map(x => ({ ...x })),
    at: (p) => { const c = byKey.get(`${p.x},${p.y},${p.z}`); return c ? { ...c } : null }
  }
  bot._ap = { G: { state: { home } } }
  // two module instances on one world: the reference (bot._disableFastScan) and the fast path, same clock
  let now = T0
  const mk = (name) => registerLeftovers({ bot, now: () => now, statePath: (f) => path.join(dir, name, f), log () {} })
  const ref = mk('ref'), opt = mk('opt')
  const file = (name) => { try { return JSON.parse(fs.readFileSync(path.join(dir, name, 'leftovers.json'), 'utf8')) } catch { return null } }
  // one scan each way; returns the fast result after checking it equals the reference in every field and in the state file
  const both = (msg = '') => {
    bot._disableFastScan = true
    const r = ref._tick.scan()
    bot._disableFastScan = false
    resetSpy()
    const o = opt._tick.scan()
    assert.deepEqual(o, r, `fast scan() differs from the reference ${msg}`)
    assert.deepEqual(file('opt'), file('ref'), `leftovers.json differs ${msg}`)
    return o
  }
  const at = (ms) => { now = ms }
  return { bot, world, set, place, dig, cells, both, at, column, dir }
}

function tree(set, x, y0, y1, z, log = 'oak_log', leaves = 'oak_leaves') {
  for (let y = y0; y <= y1; y++) set(x, y, z, log)
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (let y = y1 - 1; y <= y1 + 1; y++) if (dx || dz || y > y1) set(x + dx, y, z + dz, leaves)
}

// The world most of the tests below share: every rule in lib.js has a case that passes it and one that fails it.
function mixedWorld(r) {
  const { set, place, dig } = r
  // trees
  tree(set, 8, 64, 69, 8)                                                                // grounded
  tree(set, -10, 66, 69, 5)                                                              // ungrounded remnant
  for (let y = 67; y <= 68; y++) set(-9, y, 6, 'birch_log')                              // another species touching it diagonally
  for (let y = 66; y <= 68; y++) set(20, y, -20, 'oak_log'); set(20, 65, -20, 'water')   // on water: fluid is not ground
  for (let y = 67; y <= 69; y++) set(-20, y, -20, 'spruce_log'); set(-20, 66, -20, 'oak_leaves')   // on leaves
  for (let y = 66; y <= 70; y++) set(-5, y, -30, 'jungle_log'); for (let x = -4; x <= -1; x++) set(x, 70, -30, 'jungle_log')   // an L-shaped limb
  for (let x = 44; x <= 50; x++) set(x, 68, 20, 'oak_log')                               // runs into column cx=3 (unloaded below): partial
  for (let x = -26; x <= -14; x++) for (let z = 14; z <= 26; z++) set(x, 72, z, 'birch_log')   // 169 logs > treeMaxLogs: bigger than followed
  for (let x = -20; x <= 19; x++) set(x, 76, -40, 'spruce_log')                          // 40 logs in a line: longer than the flood's box (treeBox 14 each way)
  place(-30, 67, -10, 'oak_log'); place(-30, 68, -10, 'oak_log')                         // a bot placed these logs: a build
  for (let y = 64; y <= 70; y++) set(30, y, 30, 'oak_log'); dig(30, 66, 30, 'oak_log')   // cut in the middle: the top half stands on nothing
  for (let y = 64; y <= 70; y++) set(34, y, 34, 'oak_log'); dig(35, 66, 34, 'oak_log')   // a cut limb beside a standing trunk: rule 2
  for (let y = 64; y <= 69; y++) set(40, y, -30, 'oak_log'); dig(41, 65, -30, 'oak_log'); set(40, 65, -31, 'oak_log')   // cut beside, a log grew where... (rule 2)
  for (let y = 64; y <= 69; y++) set(-36, y, 36, 'birch_log'); dig(-36, 64, 36, 'birch_log'); set(-36, 64, 36, 'birch_log')   // regrown where dug
  for (let y = 64; y <= 69; y++) set(-40, y, -36, 'acacia_log'); dig(-39, 66, -36, 'acacia_log', { by: 'Walter' })    // a player's cut: not ours
  for (let y = 64; y <= 69; y++) set(-44, y, 10, 'cherry_log'); dig(-43, 66, 10, 'cherry_log', { t: T0 - 1 * MIN })   // a cut a minute old
  // scaffold
  for (let y = 64; y <= 66; y++) place(12, y, -4, 'cobblestone')                          // pillar
  for (let x = 0; x < 3; x++) for (let z = 0; z < 3; z++) for (let y = 64; y <= 66; y++) place(-30 + x, y, 20 + z, 'dirt')   // tower (dirt under the sky)
  place(16, 64, 16, 'andesite')                                                          // stray
  for (let y = 64; y <= 67; y++) place(24, y, 10, 'cobblestone'); set(25, 65, 10, 'oak_planks')   // a cell against a wall
  for (let y = 64; y <= 66; y++) place(-24, y, -4, 'cobblestone'); set(-24, 70, -4, 'stone')     // under rock: covered
  for (let y = 64; y <= 70; y++) place(-28, y, -4, 'cobblestone')                        // our own stack is not cover
  place(4, 64, -12, 'cobblestone', { t: T0 - 2 * MIN })                                   // young
  place(6, 64, -12, 'cobblestone', { by: 'Walter' })                                     // not ours
  place(8, 64, -12, 'oak_planks')                                                        // not filler
  place(10, 64, -12, 'cobblestone', { space: 'room1', via: 'build' })                    // a build job's own block
  place(42, 64, 42, 'cobblestone')                                                       // the shelter's
  place(14, 64, -12, 'cobblestone'); set(14, 64, -12, 'air')                             // gone
  place(18, 64, -12, 'dirt'); set(18, 64, -12, 'grass_block')                            // dirt that grew grass: still ours
  r.cells.push({ x: 52, y: 64, z: 20, op: 'p', block: 'cobblestone', by: 'OzoGo444', t: T0 - 30 * MIN })   // in an unloaded column
  r.bot._ap.G.state._shelterBox = { x0: 41, x1: 43, z0: 41, z1: 43, y: 64 }
  r.world.unloadColumn(3, 1)                                                             // x 48..63, z 16..31
}

test('parity: the mixed world (both centres, every rule), twice, with the fast path really used', (t) => {
  const r = rig(t)
  mixedWorld(r)
  r.at(T0); r.both('first scan')
  assert.ok(spy.readers === 1 && spy.fastTrees === 2 && spy.fastScaffold === 2 && spy.bails === 0, JSON.stringify(spy))
  r.at(T0 + 6 * MIN)
  const o = r.both('second scan')
  assert.ok(spy.fastTrees === 2 && spy.bails === 0, JSON.stringify(spy))
  // the world above really exercises the rules (a vacuous world would also be "equal")
  const kinds = o.trees.map(c => c.kind + ':' + c.species).sort()
  assert.ok(o.trees.some(c => c.species === 'spruce' && c.n === 29), 'the long line is cut by the flood box: ' + JSON.stringify(o.trees.map(c => c.id + ' ' + c.n)))
  assert.ok(kinds.includes('ungrounded:oak') && kinds.includes('ungrounded:birch') && kinds.includes('ungrounded:spruce') && kinds.includes('ungrounded:jungle') && kinds.includes('cut:oak'), kinds.join(' '))
  assert.ok(o.scaffold.some(c => c.kind === 'pillar') && o.scaffold.some(c => c.kind === 'tower') && o.scaffold.some(c => c.kind === 'stray'), JSON.stringify(o.scaffold.map(c => c.kind)))
  for (const k of ['notFiller', 'notOurs', 'young', 'buildJob', 'shelter', 'unloaded', 'changed', 'houseWall', 'covered']) assert.ok(o.diag.reasons[k] > 0, `reason ${k} never hit: ${JSON.stringify(o.diag.reasons)}`)
})

test('parity: live edits between scans are seen at once (world and column setBlockStateId, palette growth to direct, single-value sections)', (t) => {
  const r = rig(t)
  mixedWorld(r)
  r.at(T0); r.both(); r.at(T0 + 6 * MIN); const a = r.both()
  const has = (o, id) => o.trees.some(c => c.id === id) || o.scaffold.some(c => c.id === id)
  assert.ok(has(a, 'tree@-10,66,5'))
  // take the remnant down through the world API, put a log under the water one (now grounded on... a log on water: still floating), grow a pillar
  for (let y = 66; y <= 69; y++) r.world.setBlockStateId(new Vec3(-10, y, 5), S('air'))
  r.world.setBlockStateId(new Vec3(20, 64, -20), S('stone')); r.world.setBlockStateId(new Vec3(20, 65, -20), S('oak_log'))   // now it reaches the ground
  r.place(12, 67, -4, 'cobblestone')
  r.world.setBlockStateId(new Vec3(8, 63, 8), S('air'))                                  // the same seeds, the same logs, but the ground under them is gone: it floats now
  r.at(T0 + 8 * MIN); const b = r.both('after edits')
  assert.ok(!has(b, 'tree@-10,66,5') && !b.trees.some(c => c.pos[0] === 20 && c.pos[2] === -20), JSON.stringify(b.trees.map(c => c.id)))
  assert.equal(b.scaffold.find(c => c.id === 'scaffold@12,64,-4').h, 4)
  assert.ok(b.seen.trees > a.seen.trees - 2, 'the cut-off tree is seen at once')
  r.at(T0 + 14 * MIN); const b2 = r.both('after edits, later')
  assert.ok(b2.trees.some(c => c.id === 'tree@8,64,8'), JSON.stringify(b2.trees.map(c => c.id)))
  // a section that turns into a DirectPaletteContainer (hundreds of states) with a floating log in it, and a section that is one single value
  const col = r.world.getColumn(-2, 2)                                                  // x -32..-17, z 32..47
  const fillers = ['stone', 'andesite', 'granite', 'diorite', 'tuff', 'dirt', 'sand', 'gravel'].map(S)
  for (let i = 0; i < 1024; i++) col.setBlockStateId(new Vec3(i & 15, 96 + ((i >> 4) & 15), 8 + (i >> 8)), i < 300 ? 1 + i : fillers[i & 7])   // 300+ distinct ids: past what an indirect palette holds
  for (let y = 104; y <= 106; y++) col.setBlockStateId(new Vec3(4, y, 2), S('oak_log'))   // a floating log inside that section
  assert.equal(col.sections[(100 + 64) >> 4].data.constructor, PC.DirectPaletteContainer)
  r.world.getColumn(1, -2).sections[(80 + 64) >> 4] = new Chunk.section({ singleValue: S('dark_oak_log') })   // a whole section that is one value
  r.bot.entity.position = new Vec3(-24.5, 100, 40.5)
  r.at(T0 + 10 * MIN); r.both('direct palette + single value'); r.at(T0 + 16 * MIN); const c = r.both('direct palette + single value, later')
  assert.ok(c.trees.some(x => x.id === 'tree@-28,104,34'), JSON.stringify(c.trees.map(x => x.id)))
  assert.equal(spy.bails, 0)
})

test('parity: chunk unload and reload between scans (no column outlives a scan)', (t) => {
  const r = rig(t)
  mixedWorld(r)
  r.at(T0); r.both(); r.at(T0 + 6 * MIN)
  const a = r.both()
  assert.ok(a.trees.some(c => c.id === 'tree@-10,66,5'))
  r.world.unloadColumn(-1, 0)                                                            // the remnant's column (x -16..-1, z 0..15)
  r.at(T0 + 8 * MIN); const b = r.both('unloaded')
  assert.ok(!b.trees.some(c => c.id === 'tree@-10,66,5'))
  assert.ok(b.diag.logSeeds < a.diag.logSeeds)
  // reload a different column there: a fresh remnant at another spot
  const col = r.column(); for (let y = 70; y <= 72; y++) col.setBlockStateId(new Vec3(3, y, 3), S('birch_log'))
  r.world.setColumn(-1, 0, col, false)
  r.at(T0 + 10 * MIN); r.both('reloaded'); r.at(T0 + 16 * MIN); const c = r.both('reloaded, later')
  assert.ok(c.trees.some(x => x.id === 'tree@-13,70,3') && !c.trees.some(x => x.id === 'tree@-10,66,5'), JSON.stringify(c.trees.map(x => x.id)))
})

test('parity: partial and malformed columns (a missing section, a short section list, an id the registry does not know, a palette index past its palette)', (t) => {
  const r = rig(t)
  mixedWorld(r)
  // a missing section where a remnant stands: reads as air both ways
  r.world.getColumn(-1, 0).sections[(64 + 64) >> 4] = null
  // a short section list: everything above reads as air
  const short = r.world.getColumn(1, 1); short.sections.length = 8
  r.at(T0); r.both('missing/short sections'); r.at(T0 + 6 * MIN); r.both('missing/short sections, later')
  assert.equal(spy.bails, 0)
  // an id the registry does not know, in a log's place: the reference sees a nameless Block; the fast path must hand over, not guess
  r.world.getColumn(0, 0).setBlockStateId(new Vec3(8, 66, 8), 27999)
  r.at(T0 + 8 * MIN); r.both('unknown state id')
  assert.ok(spy.bails >= 1, JSON.stringify(spy))
  r.world.getColumn(0, 0).setBlockStateId(new Vec3(8, 66, 8), S('oak_log'))
  // a palette entry that is not a whole number: handed over (a typed-array lookup would quietly read it as "nothing")
  r.place(3, 64, 3, 'cobblestone')
  const pal = r.world.getColumn(0, 0).sections[(64 + 64) >> 4].data.palette, i137 = pal.indexOf(S('cobblestone'))
  pal[i137] = S('cobblestone') + 0.5
  r.at(T0 + 9 * MIN); r.both('a fractional id')
  assert.ok(spy.bails >= 1, JSON.stringify(spy))
  pal[i137] = S('cobblestone')
  // a palette index past the palette (a broken section): handed over too (a ledger cell in that section makes sure it is read)
  const sec = r.world.getColumn(0, 0).sections[(64 + 64) >> 4]
  sec.data.palette.length = 1
  r.at(T0 + 10 * MIN); r.both('index past palette')
  assert.ok(spy.bails >= 1, JSON.stringify(spy))
})

test('overrides: a wrapped bot.blockAt, bot.findBlocks, world.getBlockStateId or world.getColumnAt turns the fast path off', (t) => {
  const r = rig(t)
  mixedWorld(r)
  r.at(T0); r.both(); r.at(T0 + 6 * MIN); const base = r.both()
  assert.ok(base.trees.some(c => c.id === 'tree@-10,66,5'))
  // blockAt that hides oak logs: the remnant must vanish (the fast path would read the columns and still see it)
  const stockBlockAt = r.bot.blockAt
  r.bot.blockAt = function (p, extra) { const b = stockBlockAt(p, extra); if (b && b.name === 'oak_log') { const a = stockBlockAt(new Vec3(0, 200, 0), extra); a.position = p; return a } return b }
  r.at(T0 + 7 * MIN); const o = r.both('blockAt override')
  assert.equal(spy.readers, 0); assert.ok(!o.trees.some(c => c.species === 'oak'), JSON.stringify(o.trees.map(c => c.id)))
  r.bot.blockAt = stockBlockAt
  const stockFind = r.bot.findBlocks
  r.bot.findBlocks = (opts) => stockFind(opts)
  r.at(T0 + 8 * MIN); r.both('findBlocks override'); assert.equal(spy.readers, 0)
  r.bot.findBlocks = stockFind
  r.world.getBlockStateId = function (p) { return Object.getPrototypeOf(this).getBlockStateId.call(this, p) }
  r.at(T0 + 9 * MIN); r.both('world.getBlockStateId override'); assert.equal(spy.readers, 0)
  delete r.world.getBlockStateId
  r.world.getColumnAt = function (p) { return Object.getPrototypeOf(this).getColumnAt.call(this, p) }
  r.at(T0 + 10 * MIN); r.both('world.getColumnAt override'); assert.equal(spy.readers, 0)
  delete r.world.getColumnAt
  r.at(T0 + 11 * MIN); r.both('all stock again'); assert.equal(spy.readers, 1)
})

test('overrides below the world: a column, section or container with its own reader is read the stock way', (t) => {
  const r = rig(t)
  mixedWorld(r)
  r.at(T0); r.both()
  const air = S('air'), oak = S('oak_log'), birch = S('birch_log')
  // a column whose getBlockStateId hides oak logs (bot.blockAt goes through it): the fast path hands the scan over
  const col = r.world.getColumn(-1, 0)
  col.getBlockStateId = function (p) { const s = Object.getPrototypeOf(this).getBlockStateId.call(this, p); return s === oak ? air : s }
  r.at(T0 + 6 * MIN); const a = r.both('column override')
  assert.ok(spy.bails >= 1 && !a.trees.some(c => c.id === 'tree@-10,66,5'), JSON.stringify(spy))
  delete col.getBlockStateId
  // a section whose get hides oak logs: handed over (findBlocks' fast path would still seed the hidden logs), the remnant is gone both ways
  const sec = col.sections[(66 + 64) >> 4]
  sec.get = function (p) { const s = Object.getPrototypeOf(this).get.call(this, p); return s === oak ? air : s }
  r.at(T0 + 7 * MIN); const b = r.both('section override')
  assert.ok(spy.bails >= 1 && !b.trees.some(c => c.id === 'tree@-10,66,5'), JSON.stringify(spy))
  delete sec.get
  // a container whose get hides oak logs
  sec.data.get = function (i) { const s = Object.getPrototypeOf(this).get.call(this, i); return s === oak ? air : s }
  r.at(T0 + 8 * MIN); const c = r.both('container override')
  assert.ok(spy.bails >= 1 && !c.trees.some(x => x.id === 'tree@-10,66,5'), JSON.stringify(spy))
  delete sec.data.get
  // the stock container class itself patched (every indirect section hides birch logs): no section is read around it
  const proto = PC.IndirectPaletteContainer.prototype, orig = proto.get
  proto.get = function (i) { const s = orig.call(this, i); return s === birch ? air : s }
  try {
    r.at(T0 + 9 * MIN); const d = r.both('container class patched')
    assert.ok(spy.bails >= 1 && !d.trees.some(x => x.species === 'birch'), JSON.stringify(spy))
  } finally { proto.get = orig }
  r.at(T0 + 10 * MIN); r.both('all stock again')
  r.at(T0 + 16 * MIN); const e = r.both('all stock again, later')                     // back in view, and standing for 5 minutes again
  assert.ok(spy.bails === 0 && spy.fastTrees === 2 && e.trees.some(x => x.id === 'tree@-10,66,5'), JSON.stringify(spy))
})

test('parity: home far from the bot (keys past +-512 fall back to strings) and centres that do not overlap', (t) => {
  const r = rig(t, { cx0: -3, cx1: 3, cz0: -3, cz1: 3, home: [0, 64, 0], pos: [800.5, 64, 0.5] })
  for (let cx = 47; cx <= 53; cx++) for (let cz = -3; cz <= 3; cz++) r.world.setColumn(cx, cz, r.column(), false)
  mixedWorld(r)
  tree(r.set, 810, 67, 70, 6); for (let y = 64; y <= 66; y++) r.place(790, y, -6, 'cobblestone')
  r.at(T0); r.both(); r.at(T0 + 6 * MIN); const o = r.both('far home')
  assert.ok(o.trees.some(c => c.id === 'tree@810,67,6') && o.trees.some(c => c.id === 'tree@-10,66,5') && o.scaffold.some(c => c.id === 'scaffold@790,64,-6'))
  assert.equal(spy.fastTrees, 2)
  // fast.js called directly with seeds 600 blocks apart in one call (string keys inside one flood set) gives lib.js's answer
  const rd = F.makeReader(r.bot.world, r.bot.registry)
  const seeds = [{ x: -10, y: 66, z: 5 }, { x: 810, y: 67, z: 6 }, { x: 8, y: 64, z: 8 }, { x: 30, y: 67, z: 30 }]
  const dug = r.cells.filter(c => c.op === 'd')
  const args = { seeds, dug, isOurs: (n) => n === 'OzoGo444', now: T0 + 6 * MIN }
  assert.deepEqual(F.trees({ ...args, rd }), L.trees({ ...args, read: rd.nameAt }))
  const pc = r.cells.filter(c => c.op === 'p')
  assert.deepEqual(F.scaffold({ cells: pc, rd, isOurs: (n) => n === 'OzoGo444', now: T0 + 6 * MIN }), L.scaffold({ cells: pc, read: rd.nameAt, isOurs: (n) => n === 'OzoGo444', now: T0 + 6 * MIN }))
})

test('fast.js hands odd inputs back to lib.js instead of guessing (non-integer cells or seeds, an odd tree box)', (t) => {
  const r = rig(t)
  mixedWorld(r)
  const rd = F.makeReader(r.bot.world, r.bot.registry)
  assert.equal(F.trees({ seeds: [{ x: 1.5, y: 64, z: 0 }], rd, now: T0 }), null)
  assert.equal(F.trees({ seeds: [], rd, now: T0, opt: { treeBox: 2.5 } }), null)
  assert.equal(F.scaffold({ cells: [{ x: '12', y: 64, z: -4, op: 'p', block: 'cobblestone', by: 'OzoGo444', t: 0 }], rd, isOurs: () => true, now: T0 }), null)
  assert.throws(() => rd.nameAt(-10.5, 66, 5), (e) => e === F.BAIL)                     // the reference floors; a shift would not
  // a scan's memo is only used with the limits it was made with
  const memo = F.newMemo({ x: 0, y: 64, z: 0 }), seeds = [{ x: -10, y: 66, z: 5 }, { x: 0, y: 76, z: -40 }, { x: -20, y: 72, z: 20 }]
  for (const opt of [{}, { treeBox: 2 }, { treeMaxLogs: 3 }, {}]) assert.deepEqual(F.trees({ seeds, rd, now: T0, opt, memo }), L.trees({ seeds, read: rd.nameAt, now: T0, opt }), JSON.stringify(opt))
  // and through scan(): a ledger cell off the grid gives the reference's answer
  r.cells.push({ x: -10.5, y: 64, z: 5.5, op: 'p', block: 'cobblestone', by: 'OzoGo444', t: T0 - 30 * MIN })
  r.at(T0); r.both('a cell off the grid')
  assert.ok(spy.bails >= 1)
})

test('parity: random worlds (seeded): trees, cuts, leaves, water, scaffolds, walls, cover, unloaded columns', (t) => {
  let seed = 12345
  const rnd = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296)
  const pick = (a) => a[Math.floor(rnd() * a.length)]
  const LOGS = ['oak_log', 'birch_log', 'spruce_log', 'dark_oak_log', 'oak_wood', 'stripped_oak_log', 'mangrove_log']
  const MISC = ['oak_leaves', 'birch_leaves', 'water', 'lava', 'stone', 'oak_planks', 'glass', 'short_grass', 'torch', 'cobblestone', 'dirt', 'air', 'snow', 'oak_fence', 'chest']
  for (let w = 0; w < 14; w++) {
    const r = rig(t, { cx0: -2, cx1: 2, cz0: -2, cz1: 2, home: rnd() < 0.5 ? [20, 64, 20] : [0, 64, 0] })
    for (let i = 0; i < 25; i++) {                                                      // trees, some cut, some floating, some joined
      const x = Math.floor(rnd() * 70) - 35, z = Math.floor(rnd() * 70) - 35, y0 = 64 + (rnd() < 0.4 ? Math.floor(rnd() * 4) : 0), h = 2 + Math.floor(rnd() * 6)
      const log = pick(LOGS)
      for (let y = y0; y < y0 + h; y++) r.set(x, y, z, log)
      if (rnd() < 0.5) for (let k = 0; k < 6; k++) r.set(x + Math.floor(rnd() * 5) - 2, y0 + h - 1 + Math.floor(rnd() * 3) - 1, z + Math.floor(rnd() * 5) - 2, rnd() < 0.8 ? 'oak_leaves' : log)
      if (rnd() < 0.35) r.dig(x + (rnd() < 0.5 ? 1 : 0), y0 + Math.floor(rnd() * h), z, log, { by: rnd() < 0.8 ? 'OzoGo444' : 'Walter', t: T0 - Math.floor(rnd() * 20) * MIN })
      if (rnd() < 0.1) r.place(x, y0 + h, z, log)
    }
    for (let i = 0; i < 40; i++) r.set(Math.floor(rnd() * 70) - 35, 63 + Math.floor(rnd() * 12), Math.floor(rnd() * 70) - 35, pick(MISC))
    for (let i = 0; i < 15; i++) {                                                      // scaffolds of every kind
      const x = Math.floor(rnd() * 70) - 35, z = Math.floor(rnd() * 70) - 35, h = 1 + Math.floor(rnd() * 5), b = pick(['cobblestone', 'dirt', 'andesite', 'oak_planks', 'netherrack'])
      for (let y = 64; y < 64 + h; y++) r.place(x, y, z, b, { by: rnd() < 0.85 ? 'OzoGo444' : 'Walter', t: T0 - Math.floor(rnd() * 30) * MIN, space: rnd() < 0.1 ? 'pen' : null, via: rnd() < 0.5 ? 'build' : 'reach' })
      if (rnd() < 0.3) r.set(x, 64 + h + 1 + Math.floor(rnd() * 8), z, 'stone')
      if (rnd() < 0.2) r.set(x + 1, 64, z, 'oak_door')
    }
    if (rnd() < 0.5) r.world.unloadColumn(Math.floor(rnd() * 5) - 2, Math.floor(rnd() * 5) - 2)
    r.at(T0); r.both(`world ${w}, scan 1`)
    assert.ok(spy.fastTrees >= 1 || spy.bails >= 1, JSON.stringify(spy))
    r.at(T0 + 6 * MIN); r.both(`world ${w}, scan 2`)
  }
})
