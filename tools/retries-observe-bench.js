#!/usr/bin/env node
// Reproducible offline benchmark & exact-parity checker for autopilot retry observation
// (brain/autopilot/retries.js observe/terrain) on real 1.21.6 WorldSync surface & tunnel scenes.
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { performance } = require('node:perf_hooks')
const { Vec3 } = require('vec3')
const mcData = require('minecraft-data')('1.21.6')
const Block = require('prismarine-block')(mcData)
const Chunk = require('prismarine-chunk')('1.21.6')
const World = require('prismarine-world')('1.21.6')
const { Recipe } = require('prismarine-recipe')(mcData)

const makeSkills = require('../brain/autopilot/skills')
const makeRetries = require('../brain/autopilot/retries')

const idOf = (n) => mcData.itemsByName[n].id
const sid = (n, props = {}) => Block.fromProperties(n, props, 0).stateId

function sha(obj) {
  return createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 16)
}

function timeMedian(fn, warmup = 3, rounds = 9, inner = 1) {
  for (let i = 0; i < warmup; i++) fn()
  const samples = []
  let last
  for (let r = 0; r < rounds; r++) {
    const t0 = performance.now()
    for (let k = 0; k < inner; k++) last = fn()
    samples.push((performance.now() - t0) / inner)
  }
  samples.sort((a, b) => a - b)
  return { ms: samples[samples.length >> 1], last }
}

function countChunkReads(fn) {
  const proto = Chunk.prototype
  const orig = proto.getBlock
  let reads = 0
  proto.getBlock = function (...a) { reads++; return orig.apply(this, a) }
  try { fn() } finally { proto.getBlock = orig }
  return reads
}

function buildWorld() {
  const world = new World(null).sync
  const stone = sid('stone'), deep = sid('deepslate'), dirt = sid('dirt'), grass = sid('grass_block')
  const air = sid('air'), log = sid('oak_log'), slab = sid('stone_slab', { type: 'bottom', waterlogged: false })
  const iron = sid('iron_ore'), torch = sid('torch')
  for (let cx = -1; cx <= 1; cx++) for (let cz = -1; cz <= 1; cz++) {
    const ch = new Chunk({ minY: -64, worldHeight: 384 })
    for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) {
      for (let y = 10; y < 16; y++) ch.setBlockStateId(new Vec3(x, y, z), deep)
      for (let y = 16; y < 60; y++) ch.setBlockStateId(new Vec3(x, y, z), stone)
      for (let y = 60; y < 63; y++) ch.setBlockStateId(new Vec3(x, y, z), dirt)
      ch.setBlockStateId(new Vec3(x, 63, z), grass)
    }
    world.setColumn(cx, cz, ch)
  }
  // Surface tree + slab + buried log behind wall
  world.setBlockStateId(new Vec3(3, 64, 1), log)
  world.setBlockStateId(new Vec3(3, 65, 1), log)
  world.setBlockStateId(new Vec3(2, 64, 2), slab)
  world.setBlockStateId(new Vec3(2, 64, 0), stone)
  world.setBlockStateId(new Vec3(2, 65, 0), stone)
  world.setBlockStateId(new Vec3(3, 64, -1), log)
  // Underground 1x2 mining tunnel along x at y=20, z=0 with exposed iron ore and torch
  for (let x = -6; x <= 6; x++) {
    world.setBlockStateId(new Vec3(x, 20, 0), air)
    world.setBlockStateId(new Vec3(x, 21, 0), air)
  }
  world.setBlockStateId(new Vec3(2, 20, 1), iron)
  world.setBlockStateId(new Vec3(1, 20, 0), torch)
  return world
}

function run(verifyOnly = false) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'retries-bench-'))
  try {
    const world = buildWorld()
    const invItems = [
      { name: 'stone_pickaxe', type: idOf('stone_pickaxe'), count: 1, slot: 37 },
      { name: 'stone_axe', type: idOf('stone_axe'), count: 1, slot: 38 },
      { name: 'cobblestone', type: idOf('cobblestone'), count: 64, slot: 40 },
      { name: 'torch', type: idOf('torch'), count: 32, slot: 41 },
      { name: 'bread', type: idOf('bread'), count: 16, slot: 42 }
    ]
    const bot = {
      version: '1.21.6', registry: mcData, world, username: 'OzoGo444',
      entity: { position: new Vec3(1.5, 64, 1.5), height: 1.62 },
      game: { dimension: 'minecraft:overworld', height: 384, minY: -64 },
      inventory: { items: () => invItems, emptySlotCount: () => 20, slots: [] },
      blockAt: (p) => world.getBlock(p),
      recipesAll: (id, m) => Recipe.find(id, m),
      clickWindow: async () => {}, equip: async () => {}, on: () => {}, off: () => {},
      entities: {}, health: 20, food: 20
    }
    const api = { statePath: (f) => path.join(tmp, f), say: () => {}, log: () => {} }
    const S = makeSkills({ bot, api, log: () => {} })
    clearInterval(bot._resyncTimer)
    clearInterval(bot._hotbarTimer)
    const G = { state: {}, steps: [{ id: 'iron' }, { id: 'wood' }], note: () => {} }
    const retries = makeRetries(G, S, api, () => {}, { mode: () => 'on' })

    const sampleAt = (pos, stepId) => {
      bot.entity.position = pos
      retries.begin(stepId)
      retries.stepEnded(stepId, 'fail', Date.now())
      const h = retries._policy().keys[stepId]
      return h ? { terrain: h.fp.terrain, visibleLog: h.fp.visibleLog, logSites: h.fp.logSites } : null
    }

    const surface = new Vec3(1.5, 64, 1.5)
    const tunnel = new Vec3(0.5, 20, 0.5)
    const stock = S.canSee
    function compare(pos, step) {
      const actual = sampleAt(pos, step)
      S.canSee = b => stock(b) // force full Block fallback with identical sight rays
      try { assert.deepEqual(actual, sampleAt(pos, step)) } finally { S.canSee = stock }
      assert.ok(actual && !retries.tripped && !retries.faults)
      return actual
    }
    for (const [scene, pos, step] of [['surface', surface, 'wood'], ['tunnel', tunnel, 'iron']]) {
      const result = compare(pos, step)
      if (verifyOnly) continue
      const reads = countChunkReads(() => retries.begin(step))
      const timed = timeMedian(() => sampleAt(pos, step), 3, 9, 5)
      assert.deepEqual(timed.last, result)
      console.log(scene, timed.ms.toFixed(3), 'ms sha=' + sha(result), 'beginReads=' + reads)
    }
    // Change permissions without changing terrain, then change the world and sight reader.
    S.inReach = S.canHarvest = S.inZone = () => true
    S.noDigAt = S.isEstablished = S.banned = () => false
    const open = compare(surface, 'wood')
    assert.ok(open.visibleLog && open.logSites.length)
    S.isEstablished = () => true
    const protectedSite = compare(surface, 'wood')
    assert.equal(protectedSite.terrain, open.terrain)
    assert.equal(protectedSite.visibleLog, false)
    S.isEstablished = () => false
    S.noDigAt = () => true
    assert.deepEqual(compare(surface, 'wood'), protectedSite)
    S.noDigAt = () => false
    world.setBlockStateId(new Vec3(3, 65, 1), sid('stone'))
    assert.notEqual(compare(surface, 'wood').terrain, open.terrain)
    compare(new Vec3(-0.1, 64, -0.1), 'wood')
    assert.equal(compare(new Vec3(100, 64, 100), 'wood').terrain, null)
    let calls = 0
    S.canSee = b => { if (b.position) calls++; return false }
    assert.equal(sampleAt(surface, 'wood').visibleLog, false)
    assert.equal(calls, 150)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

if (require.main === module) run()
module.exports = { run }
