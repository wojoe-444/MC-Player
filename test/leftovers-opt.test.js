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
const registerLeftovers = require('../brain/leftovers')

function makeRig (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'left-opt-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const bot = new EventEmitter()
  bot.version = VERSION
  bot.registry = registry
  bot.game = { minY: -64, height: 384 }
  bot._client = new EventEmitter()
  bot.entity = { position: new Vec3(0.5, 64, 0.5), onGround: true, yaw: 0, eyeHeight: 1.62 }
  bot.username = 'OzoGo444'
  const world = new World(null, null, 0).sync
  bot.world = world
  mineflayerBlocks(bot, { version: VERSION })
  bot.world = world

  const stone = registry.blocksByName.stone.defaultState
  const grass = registry.blocksByName.grass_block.defaultState
  const tmp = new Vec3(0, 0, 0)
  for (let cx = -3; cx <= 3; cx++) {
    for (let cz = -3; cz <= 3; cz++) {
      const col = new Chunk({ minY: -64, worldHeight: 384 })
      for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) {
        for (let y = 58; y <= 62; y++) { tmp.x = x; tmp.y = y; tmp.z = z; col.setBlockStateId(tmp, stone) }
        tmp.x = x; tmp.y = 63; tmp.z = z; col.setBlockStateId(tmp, grass)
      }
      world.setColumn(cx, cz, col, false)
    }
  }
  const set = (x, y, z, id) => {
    const col = world.getColumn(x >> 4, z >> 4)
    if (col) col.setBlockStateId(new Vec3(x & 15, y, z & 15), id)
  }
  return { bot, world, set, dir }
}

test('leftovers scan() fast path matches stock reference on two centres, remnants, pillars, and unloaded chunks', (t) => {
  const { bot, world, set, dir } = makeRig(t)
  const oakLog = registry.blocksByName.oak_log.defaultState
  const oakLeaves = registry.blocksByName.oak_leaves.defaultState
  const cobble = registry.blocksByName.cobblestone.defaultState
  const air = registry.blocksByName.air.defaultState

  // Grounded tree at (8, 64..69, 8)
  for (let y = 64; y <= 69; y++) set(8, y, 8, oakLog)
  // Floating remnant at (-10, 66..69, 5) with leaves
  for (let y = 66; y <= 69; y++) set(-10, y, 5, oakLog)
  set(-11, 69, 5, oakLeaves); set(-9, 69, 5, oakLeaves)
  // Scaffold pillar at (12, 64..66, -4)
  const fixedNow = 1794000000000
  const oldT = fixedNow - 30 * 60000
  const cells = []
  for (let y = 64; y <= 66; y++) {
    set(12, y, -4, cobble)
    cells.push({ x: 12, y, z: -4, op: 'p', block: 'cobblestone', by: 'OzoGo444', t: oldT })
  }
  const byKey = new Map(cells.map(c => [`${c.x},${c.y},${c.z}`, c]))
  bot._ledger = {
    near: (c, r) => cells.filter(x => Math.hypot(x.x - c.x, x.z - c.z) <= r),
    at: (p) => byKey.get(`${p.x},${p.y},${p.z}`) || null
  }
  bot._ap = { G: { state: { home: [30, 64, 0] } } }

  // Unload one corner chunk to verify null-read parity
  world.unloadColumn(-3, -3)

  let nowVal = fixedNow
  const runScan = (disableFast) => {
    bot._disableFastScan = disableFast
    const subDir = path.join(dir, disableFast ? 'ref' : 'opt')
    registerLeftovers({ bot, now: () => nowVal, statePath: (f) => path.join(subDir, f), log () {} })
    nowVal = fixedNow
    bot._leftovers.scan()
    nowVal = fixedNow + 6 * 60000
    return bot._leftovers.scan()
  }

  const ref = runScan(true)
  const opt = runScan(false)

  assert.deepEqual(opt.seen, ref.seen)
  assert.deepEqual(opt.diag, ref.diag)
  assert.deepEqual(opt.scaffold, ref.scaffold)
  assert.deepEqual(opt.trees, ref.trees)
  assert.equal(opt.scaffold.length, 1)
  assert.equal(opt.trees.length, 1)

  // Dynamic removal: take down the floating remnant and verify next scan sees it gone (no cross-tick cache)
  for (let y = 66; y <= 69; y++) set(-10, y, 5, air)
  const after = bot._leftovers.scan()
  assert.equal(after.trees.length, 0)
  assert.equal(after.seen.trees, 0)
})
