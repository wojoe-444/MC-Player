#!/usr/bin/env node
// Offline benchmark & exact-parity checker for autopilot/light.js and nav/hazards.js.
'use strict'
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const { Vec3 } = require('vec3')
const mcData = require('minecraft-data')('1.21.6')
const Block = require('prismarine-block')(mcData)
const Chunk = require('prismarine-chunk')('1.21.6')
const World = require('prismarine-world')('1.21.6')
const makeLight = require('../brain/autopilot/light')
const { HazardGuard } = require('../brain/nav/hazards')

const sid = (name, props = {}) => Block.fromProperties(name, props, 0).stateId

function buildBaseScene() {
  const world = new World(null).sync
  for (let cx = -3; cx <= 3; cx++) for (let cz = -3; cz <= 3; cz++) {
    world.setColumn(cx, cz, new Chunk({ minY: -64, worldHeight: 384 }))
  }
  const stone = sid('stone'), grass = sid('grass_block'), torch = sid('torch'), air = sid('air')
  const campfireLit = sid('campfire', { facing: 'north', lit: true, signal_fire: false, waterlogged: false })
  const campfireOut = sid('campfire', { facing: 'north', lit: false, signal_fire: false, waterlogged: false })
  const lava = sid('lava')
  for (let x = -40; x <= 40; x++) for (let z = -40; z <= 40; z++) {
    world.setBlockStateId(new Vec3(x, 63, z), grass)
    world.setBlockStateId(new Vec3(x, 62, z), stone)
  }
  // Low stone wall + torches + lit/unlit campfires + lava pocket
  for (let x = -10; x <= 10; x++) for (let y = 64; y <= 66; y++) world.setBlockStateId(new Vec3(x, y, 8), stone)
  const torches = [
    [0, 64, 0], [10, 64, 0], [-10, 64, 0], [0, 64, -10], [12, 64, -12],
    [-14, 64, 12], [18, 64, 14], [-18, 64, -14], [4, 64, 12], [-6, 64, 14]
  ]
  for (const [x, y, z] of torches) world.setBlockStateId(new Vec3(x, y, z), torch)
  world.setBlockStateId(new Vec3(5, 64, 5), campfireLit)
  world.setBlockStateId(new Vec3(-5, 64, 5), campfireOut)
  world.setBlockStateId(new Vec3(20, 63, 20), lava)
  // Keep (0,64,0) safe for HazardGuard, plus a lava pool at (30,63,0) for pickExit
  for (let x = 29; x <= 31; x++) for (let z = -1; z <= 1; z++) world.setBlockStateId(new Vec3(x, 63, z), lava)
  world.setBlockStateId(new Vec3(30, 64, 0), air)

  const bot = {
    version: '1.21.6',
    registry: mcData,
    world,
    blockAt: (p) => world.getBlock(p),
    entity: { position: new Vec3(0.5, 64, 0.5), isInLava: false },
    on() {},
    removeListener() {},
    findBlocks({ matching, point, maxDistance, count }) {
      const ids = new Set(Array.isArray(matching) ? matching : [matching])
      const c = (point || bot.entity.position).floored()
      const out = []
      for (const [x, y, z] of [...torches, [5, 64, 5], [-5, 64, 5], [20, 63, 20], [29, 63, -1], [30, 63, 0]]) {
        const p = new Vec3(x, y, z)
        if (p.distanceTo(c) > maxDistance) continue
        const def = mcData.blocksByStateId[world.getBlockStateId(p)]
        if (def && ids.has(def.id)) out.push(p)
      }
      return out.slice(0, count)
    }
  }
  return { bot, world }
}

async function runCases(profile) {
  const { bot, world } = buildBaseScene()
  let chunkReads = 0
  if (profile) {
    for (const col of world.getColumns()) {
      const c = col.column
      const orig = c.getBlock.bind(c)
      c.getBlock = (p) => { chunkReads++; return orig(p) }
    }
  }

  const measure = async (name, reps, fn) => {
    chunkReads = 0
    const first = await fn()
    const reads = chunkReads
    for (let i = 0; i < 2; i++) await fn()
    const times = []
    for (let i = 0; i < 7; i++) {
      const t0 = process.hrtime.bigint()
      for (let r = 0; r < reps; r++) {
        const res = await fn()
        if (r === 0) assert.deepEqual(res, first)
      }
      times.push(Number(process.hrtime.bigint() - t0) / 1e6 / reps)
    }
    times.sort((a, b) => a - b)
    const pct = p => +times[Math.ceil(times.length * p) - 1].toFixed(4)
    const hash = createHash('sha256').update(JSON.stringify(first)).digest('hex')
    return { name, medianMs: pct(0.5), p95Ms: pct(0.95), reads, hash, summary: first.summary }
  }

  const out = []
  const light = makeLight(bot, Vec3)
  const center = new Vec3(0, 64, 0)

  out.push(await measure('light.compute+spawnable(65x65)', 2, async () => {
    const lm = await light.compute(center, 32, 16)
    const dark = [], levels = []
    for (let x = -32; x <= 32; x++) for (let z = -32; z <= 32; z++) {
      const q = new Vec3(x, 64, z)
      if (lm.spawnable(q)) dark.push([x, z])
      if ((x & 3) === 0 && (z & 3) === 0) levels.push(lm.level(q))
    }
    // Unlit campfire at (-5,64,5) must not light, lit campfire at (5,64,5) must light
    assert.equal(lm.level(new Vec3(5, 64, 5)), 15)
    assert.ok(lm.level(new Vec3(-5, 64, 5)) < 15)
    return { darkCount: dark.length, darkSample: dark.slice(0, 30), levels, cells: lm.cells, summary: { dark: dark.length, cells: lm.cells } }
  }))

  const guard = new HazardGuard({ bot, penalties: null })
  out.push(await measure('HazardGuard.inDanger(x200)+pickExit', 25, () => {
    bot.entity.position = new Vec3(0.5, 64, 0.5)
    let hits = 0
    for (let i = 0; i < 200; i++) if (guard.inDanger()) hits++
    assert.equal(hits, 0)
    bot.entity.position = new Vec3(30.5, 63.1, 0.5)
    assert.equal(guard.inDanger(), 'lava')
    const exit = guard.pickExit()
    assert.ok(exit)
    return { hits, exit: [exit.x, exit.y, exit.z], summary: { exitY: exit.y } }
  }))

  return out
}

async function main() {
  const baselinePath = process.argv[2]
  const baseline = baselinePath && fs.readFileSync(baselinePath, 'utf8').trim().split(/\r?\n/).map(l => JSON.parse(l))
  const timed = await runCases(false)
  const profiled = await runCases(true)
  for (let i = 0; i < timed.length; i++) {
    const row = { ...timed[i], reads: profiled[i].reads }
    assert.equal(profiled[i].hash, timed[i].hash, 'profiled parity ' + row.name)
    if (baseline) {
      const b = baseline.find(x => x.name === row.name)
      assert.equal(row.hash, b.hash, 'baseline hash mismatch on ' + row.name)
    }
    console.log(JSON.stringify(row))
  }
}
main().catch(e => { console.error(e); process.exitCode = 1 })
