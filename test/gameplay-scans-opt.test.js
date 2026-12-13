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

const createFinder = require('../brain/crafting/find')
const makeSite = require('../brain/autopilot/site')
const makeSkills = require('../brain/autopilot/skills')

function makeRig (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-scan-opt-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const bot = new EventEmitter()
  bot.version = VERSION
  bot.registry = registry
  bot.game = { minY: -64, height: 384, dimension: 'overworld' }
  bot._client = new EventEmitter()
  bot.entity = { position: new Vec3(0.5, 64, 0.5), onGround: true, yaw: 0, eyeHeight: 1.62 }
  bot.entities = { 1: bot.entity }
  bot.time = { day: 5, timeOfDay: 4000 }
  bot.health = 20
  bot.food = 20
  bot.username = 'Smeo444'
  bot.isSleeping = false
  bot.inventory = { slots: new Array(46).fill(null), emptySlotCount: () => 20, items: () => [] }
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

test('crafting/find.js search() matches stock reference and reflects live block edits', (t) => {
  const { bot, set } = makeRig(t)
  const birchLog = registry.blocksByName.birch_log.defaultState
  const chest = registry.blocksByName.chest.defaultState
  const air = registry.blocksByName.air.defaultState

  for (let y = 64; y <= 67; y++) set(12, y, 8, birchLog)
  set(-20, 64, 15, chest)

  const finder = createFinder({
    api: { bot, now: Date.now, say () {} },
    chests: { entries: () => [] },
    config: { findRadius: 64, findBlockCount: 600 },
    outFile: null
  })

  for (const q of ['birch_log', 'chest', 'diamond_ore']) {
    bot._disableFastScan = true
    const ref = finder.search(q)
    bot._disableFastScan = false
    const opt = finder.search(q)
    assert.equal(opt.blocksTotal, ref.blocksTotal, `${q} blocksTotal mismatch`)
    assert.deepEqual(opt.blockHits, ref.blockHits, `${q} blockHits mismatch`)
  }

  // Dynamic update: removing chest immediately updates search('chest')
  set(-20, 64, 15, air)
  assert.equal(finder.search('chest').blocksTotal, 0)
})

test('autopilot/site.js site-work.need() matches stock reference and reflects felled trees immediately', (t) => {
  const { bot, set, dir } = makeRig(t)
  const birchLog = registry.blocksByName.birch_log.defaultState
  const air = registry.blocksByName.air.defaultState

  const siteCfg = {
    name: 'birch-farm',
    box: { x0: -10, x1: 10, y0: 64, y1: 72, z0: -10, z1: 10 },
    gate: [0, 64, 12],
    log: 'birch_log',
    leaves: 'birch_leaves',
    sapling: 'birch_sapling',
    spots: []
  }
  fs.writeFileSync(path.join(dir, 'site.json'), JSON.stringify(siteCfg))
  const api = { statePath: (f) => path.join(dir, f), say () {}, log () {} }
  const S = makeSkills({ bot, api, log () {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  const G = { state: {}, note () {}, save () {} }
  const step = makeSite(G, S, {}, api, () => {})

  // Place 3 birch trees inside the site box
  for (const [tx, tz] of [[-4, 0], [0, 0], [4, 0]]) {
    for (let y = 64; y <= 67; y++) set(tx, y, tz, birchLog)
  }

  delete G.state._siteAt
  bot._disableFastScan = true
  const refDue = !!step.need()
  const refTrees = G.state._siteTrees

  delete G.state._siteAt
  bot._disableFastScan = false
  const optDue = !!step.need()
  const optTrees = G.state._siteTrees

  assert.equal(optDue, refDue)
  assert.equal(optTrees, refTrees)
  assert.equal(optDue, true)
  assert.equal(optTrees, 3)

  // Fell one tree -> trees drops to 2 -> need() becomes false
  for (let y = 64; y <= 67; y++) set(4, y, 0, air)
  delete G.state._siteAt
  assert.equal(!!step.need(), false)
  assert.equal(G.state._siteTrees, 2)
})
