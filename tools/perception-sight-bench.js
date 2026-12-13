#!/usr/bin/env node
// Offline benchmark & exact-parity checker for mining sight.look, los.viewpoints/canSee, and nav.standCells.
'use strict'
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const { Vec3 } = require('vec3')
const mcData = require('minecraft-data')('1.21.6')
const Block = require('prismarine-block')(mcData)
const Chunk = require('prismarine-chunk')('1.21.6')
const World = require('prismarine-world')('1.21.6')
const makeSight = require('../brain/mining/sight')
const los = require('../brain/los')
const { Navigator } = require('../brain/nav/navigator')
const { goals } = require('mineflayer-pathfinder')

const sid = (name, props = {}) => Block.fromProperties(name, props, 0).stateId

function buildMineScene() {
  const world = new World(null).sync
  for (let cx = -2; cx <= 2; cx++) for (let cz = -2; cz <= 2; cz++) {
    world.setColumn(cx, cz, new Chunk({ minY: -64, worldHeight: 384 }))
  }
  const stone = sid('stone'), deep = sid('deepslate'), iron = sid('iron_ore'), coal = sid('coal_ore')
  const lava = sid('lava'), water = sid('water'), air = sid('air'), torch = sid('torch'), chest = sid('chest')
  const slab = sid('stone_slab', { type: 'bottom', waterlogged: false })
  for (let x = -16; x <= 16; x++) for (let z = -16; z <= 16; z++) for (let y = 10; y <= 34; y++) {
    world.setBlockStateId(new Vec3(x, y, z), y < 16 ? deep : stone)
  }
  // 1x2 mining hallway + cave alcove
  for (let x = -12; x <= 12; x++) {
    world.setBlockStateId(new Vec3(x, 20, 0), air)
    world.setBlockStateId(new Vec3(x, 21, 0), air)
  }
  for (let x = 2; x <= 9; x++) for (let z = 1; z <= 6; z++) for (let y = 20; y <= 24; y++) {
    world.setBlockStateId(new Vec3(x, y, z), air)
  }
  // Slab floor variation + chest on wall for standCells
  world.setBlockStateId(new Vec3(4, 19, 3), slab)
  world.setBlockStateId(new Vec3(5, 22, 6), chest)
  // Exposed ores
  for (const [x, y, z] of [[3, 20, -1], [4, 21, -1], [5, 20, -1], [6, 21, 7], [7, 22, 7], [2, 25, 2]]) {
    world.setBlockStateId(new Vec3(x, y, z), iron)
  }
  for (const [x, y, z] of [[-2, 21, 1], [-3, 20, 1], [8, 20, 7]]) {
    world.setBlockStateId(new Vec3(x, y, z), coal)
  }
  // Buried ores behind solid rock (must NEVER be seen)
  for (const [x, y, z] of [[3, 20, -3], [4, 20, -3], [0, 18, 0], [5, 27, 2]]) {
    world.setBlockStateId(new Vec3(x, y, z), iron)
  }
  // Liquids: exposed lava + exposed water + buried lava (must stay unseen)
  world.setBlockStateId(new Vec3(8, 19, 5), lava)
  world.setBlockStateId(new Vec3(7, 19, 5), lava)
  world.setBlockStateId(new Vec3(3, 19, 5), water)
  world.setBlockStateId(new Vec3(0, 17, 3), lava)
  world.setBlockStateId(new Vec3(0, 20, 0), torch)

  const bot = {
    version: '1.21.6',
    registry: mcData,
    world,
    blockAt: (p) => world.getBlock(p),
    entity: { position: new Vec3(4.5, 20, 1.5), height: 1.8 },
    on() {},
    removeListener() {}
  }
  return { bot, world }
}

const ORES = new Set(['iron_ore', 'deepslate_iron_ore', 'coal_ore', 'deepslate_coal_ore'])

function runCases(profile) {
  const { bot, world } = buildMineScene()
  const sight = makeSight({ bot })
  const nav = new Navigator({ bot, goals })

  let chunkReads = 0
  if (profile) {
    for (const col of world.getColumns()) {
      const c = col.column
      const origGetBlock = c.getBlock.bind(c)
      c.getBlock = (pos) => { chunkReads++; return origGetBlock(pos) }
    }
  }

  const measure = (name, reps, fn) => {
    chunkReads = 0
    const first = fn()
    const reads = chunkReads
    // Warmup
    for (let i = 0; i < 3; i++) fn()
    const times = []
    for (let i = 0; i < 9; i++) {
      const t0 = process.hrtime.bigint()
      for (let r = 0; r < reps; r++) {
        const res = fn()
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
  out.push(measure('sight.look(ores)', 25, () => {
    const r = sight.look({ ores: ORES })
    // Adverse control: buried ores & buried lava must never appear
    assert.ok(!r.ores.some(o => o.block.position.z === -3 || o.block.position.y === 18 || o.block.position.y === 27))
    assert.ok(!r.liquids.some(l => l.pos.y === 17))
    const ores = r.ores.map(o => [o.block.position.x, o.block.position.y, o.block.position.z, o.block.name, +o.d.toFixed(6)])
    const liquids = r.liquids.map(l => [l.pos.x, l.pos.y, l.pos.z, l.lava, +l.d.toFixed(6)])
    return { ores, liquids, summary: { ores: ores.length, liquids: liquids.length } }
  }))

  out.push(measure('sight.look(liquids)', 25, () => {
    const r = sight.look()
    assert.ok(!r.liquids.some(l => l.pos.y === 17))
    const liquids = r.liquids.map(l => [l.pos.x, l.pos.y, l.pos.z, l.lava, +l.d.toFixed(6)])
    return { liquids, summary: { liquids: liquids.length } }
  }))

  out.push(measure('los.viewpoints', 25, () => {
    const vps = los.viewpoints(bot, new Vec3(6, 21, 7), { reach: 4.2, max: 8 })
    const cells = vps.map(p => [p.x, p.y, p.z])
    return { cells, summary: { count: cells.length } }
  }))

  out.push(measure('nav.standCells', 25, () => {
    const cs = nav.standCells(new Vec3(5, 22, 6), { reach: 4.2, max: 24 })
    const cells = cs.map(c => [c.x, c.y, c.z, +c.top.toFixed(4), +c.d.toFixed(6)])
    return { cells, summary: { count: cells.length } }
  }))

  out.push(measure('los.canSee(batch)', 25, () => {
    const targets = [
      new Vec3(3, 20, -1), new Vec3(6, 21, 7), new Vec3(7, 22, 7), new Vec3(5, 22, 6),
      new Vec3(3, 20, -3), new Vec3(0, 18, 0), new Vec3(5, 27, 2), new Vec3(8, 19, 5)
    ]
    const seen = targets.map(t => los.canSee(bot, t))
    assert.deepEqual(seen.slice(4, 7), [false, false, false], 'buried targets stay unseen')
    return { seen, summary: { visible: seen.filter(Boolean).length } }
  }))

  return out
}

function main() {
  const baselinePath = process.argv[2]
  const baseline = baselinePath && fs.readFileSync(baselinePath, 'utf8').trim().split(/\r?\n/).map(l => JSON.parse(l))
  const timed = runCases(false)
  const profiled = runCases(true)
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
main()
