'use strict'
// encodeWorld's chunk-section fast path must give exactly what the per-cell reference (bot._disableFastScan) gives:
// the same palette in the same order and the same runs, for every section layout, edge, malformed or custom reader.
const test = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const { shaft } = require('./snapshot-shaft.helpers')
const { encodeWorld } = require('../brain/snapshot')

const registry = shaft().registry
const Chunk = require('prismarine-chunk')(registry)
const MAX_STATE = registry.blocksArray.reduce((m, b) => Math.max(m, b.maxStateId), 0)
const id = name => registry.blocksByName[name].defaultState

function compare(bot, center, radius) {
  bot._disableFastScan = true
  const expected = encodeWorld(bot, center, radius)
  bot._disableFastScan = false
  const actual = encodeWorld(bot, center, radius)
  assert.deepEqual(actual, expected, `center ${center} radius ${radius}`)
  return actual
}

function rng(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// a section filled with `states` (an array of state ids) cycled over its cells
function setSection(col, sy, states, rand) {
  const y0 = col.minY + sy * 16
  for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
    const k = rand ? Math.floor(rand() * states.length) : (x + z * 16 + y * 256) % states.length
    col.setBlockStateId(new Vec3(x, y0 + y, z), states[k])
  }
}
const single = (col, sy, state) => { col.sections[sy] = new Chunk.section({ singleValue: state, maxBitsPerBlock: col.maxBitsPerBlock, noSizePrefix: true }) }
const kind = sec => sec.data.constructor.name
const bitsOf = sec => sec.data.data.bitsPerValue

// the shaft bot (stock Mineflayer reader) with extra columns
function world(cols) {
  const bot = shaft()
  for (const [cx, cz] of cols) if (!bot.world.getColumn(cx, cz)) bot.world.setColumn(cx, cz, new Chunk(), false)
  return bot
}

// the distinct state ids the fast path should format, one blockString each: every cell of a loaded column
function distinctStates(bot, center, radius) {
  const s = new Set()
  for (let y = center[1] - radius; y <= center[1] + radius; y++) for (let z = center[2] - radius; z <= center[2] + radius; z++) for (let x = center[0] - radius; x <= center[0] + radius; x++) {
    const p = new Vec3(x, y, z)
    if (bot.world.getColumnAt(p)) s.add(bot.world.getBlockStateId(p))
  }
  return s.size
}

test('single, indirect (4 to 8 bits) and direct sections give the stock palette and runs', t => {
  const bot = world([[0, 0], [1, 0], [0, 1], [1, 1]])
  const col = bot.world.getColumn(1, 0), col2 = bot.world.getColumn(1, 1)
  single(col, 7, id('stone'))                                                        // y 48..63
  single(col, 8, id('water'))                                                        // y 64..79
  const states = n => Array.from({ length: n }, (_, i) => 1 + i * 7)
  setSection(col2, 7, states(15)); setSection(col2, 8, states(30))                   // 4 and 5 bits (air stays in the palette)
  setSection(bot.world.getColumn(0, 1), 7, states(60)); setSection(bot.world.getColumn(0, 1), 8, states(120)) // 6 and 7 bits
  setSection(bot.world.getColumn(0, 0), 8, states(250))                              // 8 bits
  setSection(col, 6, states(400))                                                    // direct
  assert.equal(kind(col.sections[7]), 'SingleValueContainer')
  assert.equal(kind(col.sections[6]), 'DirectPaletteContainer')
  assert.deepEqual([7, 8].map(s => bitsOf(col2.sections[s])), [4, 5])
  assert.deepEqual([7, 8].map(s => bitsOf(bot.world.getColumn(0, 1).sections[s])), [6, 7])
  assert.equal(bitsOf(bot.world.getColumn(0, 0).sections[8]), 8)
  for (const [c, r] of [[[16, 63, 16], 12], [[15, 64, 15], 12], [[20, 50, 3], 9], [[24, 63, 24], 1], [[8, 64, 8], 0], [[16, 56, 17], 16]]) {
    const out = compare(bot, c, r)
    assert.equal(out.runs.filter((_, i) => i % 2).reduce((a, b) => a + b, 0), out.size ** 3)
  }
})

test('negative chunks, world floor and ceiling, and cubes partly or wholly outside the world', () => {
  const bot = world([[-2, -2], [-1, -2], [-2, -1], [-3, -3]])
  const rand = rng(7)
  for (const [cx, cz] of [[-2, -2], [-1, -2], [-2, -1], [-3, -3], [-1, -1]]) {
    const col = bot.world.getColumn(cx, cz)
    setSection(col, 0, [id('bedrock'), id('deepslate'), id('lava'), id('cave_air')], rand) // y -64..-49
    setSection(col, 3, [id('stone'), id('diamond_ore'), id('air')], rand)                  // y -16..-1
    setSection(col, 23, [id('air'), id('glass'), id('oak_slab')], rand)                    // y 304..319
  }
  for (const [c, r] of [[[-17, -5, -30], 12], [[-1, -1, -1], 12], [[-33, -64, -33], 3], [[-20, -64, -20], 12], [[-20, 319, -20], 12],
    [[-5, 319, -5], 3], [[-5, -70, -5], 4], [[-5, 330, -5], 4], [[-5, -100, -5], 5], [[-16, -49, -16], 12], [[-17, 304, -17], 15]]) compare(bot, c, r)
  const below = compare(bot, [-20, -90, -20], 3)
  assert.deepEqual(below, { radius: 3, origin: [-23, -93, -23], size: 7, palette: ['air'], runs: [0, 343] }) // stock reads state 0 below the world
})

test('columns with their own floor and height (the nether and end start at y 0) read by their own minY', () => {
  const bot = world([])
  for (const [cx, cz] of [[1, 0], [1, -1], [-2, 0]]) {
    const col = new Chunk({ minY: 0, worldHeight: 256 })
    for (const sy of [0, 3, 4, 15]) setSection(col, sy, [id('netherrack'), id('soul_sand'), id('nether_quartz_ore'), id('lava')], rng(sy))
    bot.world.setColumn(cx, cz, col, false)
  }
  for (const [c, r] of [[[8, 57, 0], 12], [[15, 0, -1], 6], [[15, 255, -1], 6], [[0, 64, 0], 12], [[-17, 2, 3], 8], [[16, -10, 0], 12]]) compare(bot, c, r)
  assert.ok(compare(bot, [16, 3, -1], 4).palette.includes('soul_sand'))
})

test('unloaded columns mixed with loaded ones read as ?', () => {
  const bot = world([[1, 0], [1, -1], [-2, 0]])
  bot.world.unloadColumn(0, -1)
  bot.world.unloadColumn(-1, 0)
  for (const [c, r] of [[[0, 57, 0], 12], [[-1, 57, 0], 20], [[15, 60, -1], 12], [[-17, 57, -17], 6]]) compare(bot, c, r)
  const out = compare(bot, [-1, 57, 0], 12)
  assert.ok(out.palette.includes('?') && out.palette.includes('stone'))
  bot.world.unloadColumn(0, 0); bot.world.unloadColumn(-1, -1)
  assert.deepEqual(compare(bot, [-1, 57, 0], 12), { radius: 12, origin: [-13, 45, -12], size: 25, palette: ['?'], runs: [0, 25 ** 3] })
})

test('block changes between captures always show: nothing is cached across captures', () => {
  const bot = world([[1, 0]])
  const center = [-1, 57, 0], r = 12
  const first = compare(bot, center, r)
  const col = bot.world.getColumn(0, 0)
  bot.world.setBlockStateId(new Vec3(3, 69, 3), id('gold_block'))                  // single air -> indirect
  const second = compare(bot, center, r)
  assert.notDeepEqual(second, first)
  assert.ok(second.palette.includes('gold_block'))
  for (let i = 0; i < 30; i++) bot.world.setBlockStateId(new Vec3(i % 16, 50, (i * 5) % 16), 100 + i * 31) // palette grows to 5 bits
  assert.ok(bitsOf(col.sections[(50 + 64) >> 4]) > 4)
  compare(bot, center, r)
  bot.world.setBlockStateId(new Vec3(3, 69, 3), id('air'))
  const back = compare(bot, center, r)
  assert.ok(!back.palette.includes('gold_block'))
  single(col, (57 + 64) >> 4, id('obsidian'))                                       // the section object itself replaced
  const swapped = compare(bot, center, r)
  assert.ok(swapped.palette.includes('obsidian'))
  bot.world.unloadColumn(-1, 0)
  assert.ok(compare(bot, center, r).palette.includes('?'))
  const fresh = new Chunk(); single(fresh, 7, id('sand'))
  bot.world.setColumn(-1, 0, fresh, false)
  assert.ok(compare(bot, center, r).palette.includes('sand'))
})

test('each capture formats every distinct state exactly once, and the reference formats every cell', t => {
  const bot = world([[1, 0], [1, -1]])
  setSection(bot.world.getColumn(1, 0), 7, Array.from({ length: 40 }, (_, i) => 2000 + i * 3), rng(3))
  single(bot.world.getColumn(1, -1), 7, id('granite'))
  // columns made by another prismarine-chunk factory call carry their own Block class: count them all
  const protos = new Set([new Vec3(0, 57, 0), new Vec3(16, 57, 0)].map(p => Object.getPrototypeOf(bot.blockAt(p))))
  assert.equal(protos.size, 2)
  const spies = [...protos].map(p => t.mock.method(p, 'getProperties'))
  const props = { mock: { resetCalls: () => spies.forEach(s => s.mock.resetCalls()), callCount: () => spies.reduce((a, s) => a + s.mock.callCount(), 0) } }
  for (const [c, r] of [[[-1, 57, 0], 12], [[10, 50, -2], 12], [[10, 50, -2], 12], [[3, -64, 3], 4]]) {
    props.mock.resetCalls()
    bot._disableFastScan = false
    encodeWorld(bot, c, r)
    assert.equal(props.mock.callCount(), distinctStates(bot, c, r), `fast ${c}`)
    props.mock.resetCalls()
    bot._disableFastScan = true
    encodeWorld(bot, c, r)
    let loaded = 0
    for (let y = c[1] - r; y <= c[1] + r; y++) for (let z = c[2] - r; z <= c[2] + r; z++) for (let x = c[0] - r; x <= c[0] + r; x++) if (bot.world.getColumnAt(new Vec3(x, y, z))) loaded++
    assert.equal(props.mock.callCount(), loaded, `stock ${c}`)
  }
  bot._disableFastScan = false
})

test('malformed sections and unknown states fall back to the stock read per cell', () => {
  const bot = world([[1, 0], [1, -1], [0, 1], [-1, 1], [1, 1]])
  const sy = (57 + 64) >> 4, center = [7, 57, 7], r = 12
  bot.world.getColumn(1, 0).sections[sy] = null                                     // missing section: state 0
  bot.world.getColumn(1, -1).sections[sy] = undefined
  bot.world.getColumn(0, 1).sections[sy].data = undefined                            // missing data: stock throws -> '?'
  single(bot.world.getColumn(-1, 1), sy, 99999999)                                  // unknown single state
  const col = bot.world.getColumn(1, 1)
  setSection(col, sy, [id('stone'), id('dirt'), id('clay')])
  col.sections[sy].data.palette[1] = 77777777                                       // unknown state in an indirect palette
  col.sections[sy].data.palette[2] = 1.5                                            // not a state id at all
  const out = compare(bot, center, r)
  assert.ok(out.palette.includes('?') && out.palette.includes('air') && out.palette.includes('stone'))
  // sections, containers and bit arrays that are not the stock ones
  const c0 = bot.world.getColumn(0, 0), c1 = bot.world.getColumn(-1, 0)
  c0.sections[sy] = { get: () => id('tnt'), data: c0.sections[sy].data }
  c1.sections[sy].data = Object.assign(Object.create({ get: () => id('sponge') }), c1.sections[sy].data)
  const sec = bot.world.getColumn(0, -1).sections[sy]
  sec.data.data.get = () => 1
  const odd = compare(bot, center, r)
  assert.ok(odd.palette.includes('tnt[unstable=false]') && odd.palette.includes('sponge'))
  bot.world.getColumn(-1, -1).sections[sy].get = () => { throw new Error('broken section') }
  compare(bot, center, r)
  const sub = bot.world.getColumn(1, 1).sections[sy]                                  // a section class with its own get
  Object.setPrototypeOf(sub, Object.assign(Object.create(Object.getPrototypeOf(sub)), { get (p) { return p.x % 3 ? id('melon') : id('stone') } }))
  const sub2 = compare(bot, center, r)
  assert.ok(sub2.palette.includes('melon') && sub2.palette.includes('stone'))
  // fields that throw when read: the reference catches per cell, so must the fast path
  Object.defineProperty(bot.world.getColumn(0, -1).sections[sy], 'data', { get () { throw new Error('data') } })
  Object.defineProperty(bot.world.getColumn(1, 0).sections, sy - 1, { get () { throw new Error('sections') } })
  Object.defineProperty(bot.world.getColumn(1, -1).sections[sy - 1].data, 'palette', { get () { throw new Error('palette') } })
  assert.ok(compare(bot, center, r).palette.includes('?'))
})

test('custom readers anywhere in the chain are honoured per cell', () => {
  const center = [-1, 57, 0], r = 6
  const cases = {
    'column getBlockStateId throws': bot => { bot.world.getColumn(0, 0).getBlockStateId = () => { throw new Error('x') } },
    'column getBlock rewrites names': bot => {
      const col = bot.world.getColumn(-1, 0), stock = col.getBlock.bind(col)
      col.getBlock = p => Object.assign(stock(p), { name: 'custom_' + p.y })
    },
    'column getBiome throws': bot => { bot.world.getColumn(0, -1).getBiome = () => { throw new Error('x') } },
    'column from another registry': bot => { bot.world.getColumn(0, 0).registry = { ...registry } },
    'column with a custom class': bot => {
      const col = bot.world.getColumn(0, 0)
      Object.setPrototypeOf(col, Object.assign(Object.create(Object.getPrototypeOf(col)), { getBlockStateId: () => id('glowstone') }))
    },
    'world.getColumnAt': bot => { const g = bot.world.getColumnAt.bind(bot.world); bot.world.getColumnAt = p => p.y > 60 ? null : g(p) },
    'world.getColumn': bot => { bot.world.getColumn = () => null },
    'world.getBlock': bot => { const g = bot.world.getBlock.bind(bot.world); bot.world.getBlock = p => p.x === 0 ? null : g(p) },
    'world async getLoadedColumnAt': bot => {
      const a = bot.world.async, g = a.getLoadedColumnAt.bind(a), other = new Chunk()
      single(other, 7, id('ice'))
      a.getLoadedColumnAt = p => p.z > 2 ? other : g(p)
    },
    'bot.blockAt': bot => { bot.blockAt = p => (p.x + p.y + p.z) % 3 ? { name: 'wrapped_' + (p.x & 3) } : null },
    'bot.blockAt throws': bot => { const g = bot.blockAt; bot.blockAt = p => { if (p.z === 1) throw new Error('x'); return g(p) } }
  }
  for (const [name, patch] of Object.entries(cases)) {
    const bot = world([])
    patch(bot)
    let out
    assert.doesNotThrow(() => { out = compare(bot, center, r) }, name)
    assert.equal(out.runs.filter((_, i) => i % 2).reduce((a, b) => a + b, 0), out.size ** 3, name)
  }
})

test('fractional, zero and negative radii and fractional centers match the reference', () => {
  const bot = world([])
  for (const [c, r] of [[[-1, 57, 0], 0], [[-1, 57, 0], -2], [[-0.5, 57.5, 0.25], 3], [[-1, 57, 0], 2.5], [[2 ** 40, 57, 0], 2]]) compare(bot, c, r)
})

test('random worlds: every layout, edge and coordinate sign, 60 cases', () => {
  const rand = rng(20261218)
  const pick = a => a[Math.floor(rand() * a.length)]
  for (let n = 0; n < 60; n++) {
    const bot = world([])
    for (let cx = -3; cx <= 2; cx++) for (let cz = -3; cz <= 2; cz++) {
      if (rand() < 0.15) { bot.world.unloadColumn(cx, cz); continue }
      let col = bot.world.getColumn(cx, cz)
      if (!col) { col = new Chunk(); bot.world.setColumn(cx, cz, col, false) }
      for (const sy of [0, 1, 2, 3, 4, 7, 8, 22, 23]) {
        const roll = rand()
        if (roll < 0.25) single(col, sy, Math.floor(rand() * MAX_STATE))
        else if (roll < 0.6) setSection(col, sy, Array.from({ length: pick([2, 3, 9, 17, 40, 90, 200, 300]) }, () => Math.floor(rand() * MAX_STATE)), rand() < 0.5 ? rand : null)
        else if (roll < 0.65) col.sections[sy] = null
      }
    }
    const center = [Math.floor(rand() * 80) - 48, pick([-64, -60, -40, -10, 0, 57, 64, 300, 319, -70, 330]), Math.floor(rand() * 80) - 48]
    compare(bot, center, pick([0, 1, 3, 8, 12, 12, 16]))
    // and a few edits between captures
    for (let k = 0; k < 20; k++) bot.world.setBlockStateId(new Vec3(center[0] + Math.floor(rand() * 9) - 4, center[1] + Math.floor(rand() * 9) - 4, center[2] + Math.floor(rand() * 9) - 4), Math.floor(rand() * MAX_STATE))
    compare(bot, center, 12)
  }
})
