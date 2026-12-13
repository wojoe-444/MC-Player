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
const { Movements } = require('mineflayer-pathfinder')

const makeSkills = require('../brain/autopilot/skills')
const makeGoals = require('../brain/autopilot/goals')
const makePlan = require('../brain/autopilot/plan')

function makeRig (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-ex-opt-'))
  const prevReg = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  t.after(() => {
    if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const bot = new EventEmitter()
  bot.version = VERSION
  bot.registry = registry
  bot.game = { minY: -64, height: 384 }
  bot._client = new EventEmitter()
  bot.entity = { position: new Vec3(0.5, 64, 0.5), onGround: true, yaw: 0, eyeHeight: 1.62 }
  bot.entities = { 1: bot.entity }
  bot.time = { day: 5, timeOfDay: 4000 }
  bot.health = 20
  bot.food = 20
  bot.username = 'OzoGo444'
  bot.isSleeping = false
  bot.inventory = { slots: new Array(46).fill(null), emptySlotCount: () => 20, items: () => [] }
  bot.getEquipmentDestSlot = (s) => ({ head: 5, torso: 6, legs: 7, feet: 8, 'off-hand': 45 }[s])
  bot.pathfinder = { setMovements () {}, setGoal () {}, bestHarvestTool: () => null }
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
  for (let cx = -1; cx <= 1; cx++) {
    for (let cz = -1; cz <= 1; cz++) {
      const col = new Chunk({ minY: -64, worldHeight: 384 })
      for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) {
        for (let y = 60; y <= 62; y++) { tmp.x = x; tmp.y = y; tmp.z = z; col.setBlockStateId(tmp, stone) }
        tmp.x = x; tmp.y = 63; tmp.z = z; col.setBlockStateId(tmp, grass)
      }
      world.setColumn(cx, cz, col, false)
    }
  }
  const set = (x, y, z, id) => {
    const col = world.getColumn(x >> 4, z >> 4)
    if (col) col.setBlockStateId(new Vec3(x & 15, y, z & 15), id)
  }

  const api = {
    statePath: (f) => path.join(dir, f),
    profile: { get: () => ({ role: 'hillclimber', steps: null }) },
    say () {}, log () {}
  }
  const S = makeSkills({ bot, api, log () {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  const G = makeGoals(S, {}, api, () => {})
  G.state.home = [0, 64, 0]
  set(0, 64, 0, registry.blocksByName.red_bed.defaultState)
  makePlan(G, S, {}, api, () => {})
  t.after(() => { try { G.dispose && G.dispose() } catch {} })
  return { bot, world, set, S, G }
}

test('Movements exclusionStep matches reference on interior cells, chunk borders, berry ages, dynamic edits, and roofBox', (t) => {
  const { bot, set } = makeRig(t)
  const mv = new Movements(bot)
  const berryMin = registry.blocksByName.sweet_berry_bush.minStateId
  const air = registry.blocksByName.air.defaultState

  // Interior bush at (5, 64, 5) with age 3; chunk-border bush at (15, 64, 8) and (16, 64, 15)
  set(5, 64, 5, berryMin + 3)
  set(15, 64, 8, berryMin + 1)
  set(16, 64, 15, berryMin + 2)

  const checkStep = (x, y, z, expectBerry) => {
    const blk = bot.blockAt(new Vec3(x, y, z), false)
    bot._disableFastScan = true
    const ref = mv.exclusionStep(blk)
    bot._disableFastScan = false
    const opt = mv.exclusionStep(blk)
    assert.equal(opt, ref, `exclusionStep mismatch at (${x},${y},${z}): opt=${opt} ref=${ref}`)
    if (expectBerry) assert.ok(opt >= 6, `expected berry margin penalty at (${x},${y},${z})`)
    else assert.equal(opt, 0, `expected 0 penalty at (${x},${y},${z})`)
  }

  // Interior neighbors of (5,64,5)
  checkStep(6, 64, 5, true)
  checkStep(4, 64, 5, true)
  checkStep(5, 64, 6, true)
  checkStep(5, 64, 4, true)
  checkStep(7, 64, 5, false)
  // Chunk-border cross-chunk neighbors
  checkStep(16, 64, 8, true) // adjacent to (15,64,8) across X chunk border
  checkStep(14, 64, 8, true)
  checkStep(15, 64, 15, true) // adjacent to (16,64,15) across X border at Z border
  checkStep(16, 64, 16, true) // adjacent to (16,64,15) across Z chunk border
  checkStep(12, 64, 12, false) // empty chunk interior (SingleValue / no-berry palette skip)

  // Dynamic removal: removing bush clears penalty immediately (no stale cache)
  set(5, 64, 5, air)
  checkStep(6, 64, 5, false)

  // RoofBox penalty still applies identically
  bot._roofBox = () => ({ x0: -2, x1: 2, z0: -2, z1: 2, y: 67 })
  const roofBlk = bot.blockAt(new Vec3(0, 67, 0), false)
  bot._disableFastScan = true
  const refRoof = mv.exclusionStep(roofBlk)
  bot._disableFastScan = false
  const optRoof = mv.exclusionStep(roofBlk)
  assert.equal(optRoof, refRoof)
  assert.ok(optRoof >= 60)
})

test('Movements exclusionPlace and exclusionBreak / S.isEstablished match reference and handle dynamic edits', (t) => {
  const { bot, set, S, G } = makeRig(t)
  const mv = new Movements(bot)
  const water = registry.blocksByName.water.defaultState
  const stone = registry.blocksByName.stone.defaultState

  set(10, 63, 10, water)
  const aboveWater = bot.blockAt(new Vec3(10, 64, 10), false)
  const inWater = bot.blockAt(new Vec3(10, 63, 10), false)
  const dryAir = bot.blockAt(new Vec3(12, 64, 12), false)

  for (const b of [aboveWater, inWater, dryAir]) {
    bot._disableFastScan = true
    const ref = mv.exclusionPlace(b)
    bot._disableFastScan = false
    const opt = mv.exclusionPlace(b)
    assert.equal(opt, ref)
  }
  assert.ok(mv.exclusionPlace(aboveWater) >= 1000)
  assert.ok(mv.exclusionPlace(inWater) >= 1000)
  assert.equal(mv.exclusionPlace(dryAir), 0)

  // Dynamic replacement of water with stone clears exclusionPlace immediately
  set(10, 63, 10, stone)
  assert.equal(mv.exclusionPlace(bot.blockAt(new Vec3(10, 64, 10), false)), 0)

  // S.isEstablished: built block, homeBox block, farm plot, non-built outside home
  G.state.farm = [[14, 63, 14]]
  assert.equal(S.isEstablished({ name: 'oak_planks', position: new Vec3(20, 64, 20), boundingBox: 'block' }), true)
  assert.equal(S.isEstablished({ name: 'stone', position: new Vec3(2, 64, 2), boundingBox: 'block' }), true) // inside homeBox
  assert.equal(S.isEstablished({ name: 'dirt', position: new Vec3(14, 63, 14), boundingBox: 'block' }), true) // in st.farm
  assert.equal(S.isEstablished({ name: 'stone', position: new Vec3(20, 64, 20), boundingBox: 'block' }), false)
})
