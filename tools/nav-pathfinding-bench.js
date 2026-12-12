#!/usr/bin/env node
// Offline only. See docs/nav-pathfinding.md for the comparison procedure.
'use strict'
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { rig, Vec3, goals } = require('../test/nav.helpers')
const Chunk = require('prismarine-chunk')('1.21.6')
const World = require('prismarine-world')('1.21.6')
const snapshot = name => sim => sim.loadSnapshot(path.join(__dirname, '../test/fixtures', name + '.json'))
const goal = (x, z, y = 64) => new goals.GoalBlock(x, y, z)

function maze(s) {
  s.fill(-6, 62, -22, 52, 63, 22, 'stone')
  s.fill(14, 63, -6, 20, 63, 6, 'lava')
  s.wallX(-22, 22, 28, 64, 67)
  for (const z of [0, 12]) {
    s.fill(28, 64, z, 28, 66, z, 'air')
    s.door(28, 64, z, { facing: 'east' })
  }
  s.fill(33, 64, 6, 37, 64, 10, 'stone')
  s.fill(33, 63, 11, 37, 63, 15, 'farmland', { moisture: 7 })
  s.set(29, 64, -1, 'cactus')
}

function chunkMaze(s) {
  maze(s)
  const world = new World(null).sync
  for (let x = -1; x <= 3; x++) for (let z = -2; z <= 1; z++) {
    world.setColumn(x, z, new Chunk({ minY: -64, worldHeight: 384 }))
  }
  for (let x = -6; x <= 52; x++) for (let z = -22; z <= 22; z++) {
    for (let y = 62; y <= 67; y++) {
      const p = new Vec3(x, y, z)
      world.setBlockStateId(p, s.bot.blockAt(p).stateId)
    }
  }
  s.bot.world = world
  s.bot.blockAt = p => world.getBlock(p)
}

function tunnel(s) {
  s.fill(-6, 60, -12, 32, 63, 12, 'stone')
  s.fill(5, 64, -6, 22, 69, 6, 'stone')
  s.fill(11, 64, 0, 11, 65, 0, 'air')
  s.fill(8, 64, 0, 8, 65, 0, 'chest')
  s.ladder(9, 64, 65, 1, 'east')
  s.give('cobblestone', 32)
  s.give('iron_pickaxe')
}

function change({ bot, sim }, x, y, z, name) {
  const old = sim.set(x, y, z, name)
  bot.emit('blockUpdate', old, bot.blockAt(new Vec3(x, y, z)))
}

function search({ bot, nav }, target, expected = 'success') {
  let result
  for (const step of bot.pathfinder.getPathFromTo(nav.mv, bot.entity.position, target, { timeout: 4000, tickTimeout: 40 })) {
    result = step.result
  }
  const { status, cost, visitedNodes, generatedNodes, path } = result
  assert.equal(status, expected)
  const hash = createHash('sha256').update(JSON.stringify(path)).digest('hex')
  return { status, cost, visitedNodes, generatedNodes, length: path.length, hash }
}

const station = { pos: [-1047.5, 128, 2280.5], build: snapshot('furnace-station1') }
const shaft = { pos: [-1024.5, 26, 2273.5], build: snapshot('shaft-bottom') }
const cases = {
  blocked: { ...station, run: r => search(r, new goals.GoalNear(-1043, 132, 2273, 3), 'noPath') },
  shaft: { ...shaft, run: r => search(r, goal(-1042, 2281, 33)) },
  chunks: { build: chunkMaze, run: r => search(r, goal(42, 0)) },
  dynamic: { build: maze, run(r) {
    const first = search(r, goal(42, 0))
    change(r, 50, 64, 20, 'wheat')
    const distant = search(r, goal(42, 0))
    assert.deepEqual(distant, first)
    change(r, 27, 64, 0, 'stone')
    change(r, 27, 65, 0, 'stone')
    const blocked = search(r, goal(42, 0))
    assert.notEqual(blocked.hash, first.hash)
    change(r, 32, 63, 12, 'lava')
    return [first, distant, blocked, search(r, goal(42, 0))]
  } },
  dig: { build: tunnel, dig: true, run: r => search(r, goal(11, 0)) },
  approach: { ...station, async run(r) {
    let result
    r.nav.approachBlock(new Vec3(-1043, 132, 2273)).then(x => { result = x })
    const lava = r.track(() => r.bot.entity.isInLava)
    await r.sim.run(() => result, 600)
    assert.ok(result?.ok && !lava.some(Boolean) && r.sim.maxStep < 0.8)
    return { ticks: r.sim.ticks }
  } },
  climb: { ...shaft, async run(r) {
    const result = await r.go(goal(-1042, 2281, 33), { maxTicks: 1000, after: 0 })
    assert.ok(result.ok && r.sim.at().y >= 32 && r.nav.status().stuck.maxLevel === 0)
    return { ticks: r.sim.ticks }
  } }
}

async function sample({ pos, build, run, dig }, profile) {
  const r = await rig({ pos }, build, { config: { escalate: !!dig } })
  try {
    if (dig) r.nav.enterDigMode()
    let reads = 0
    if (profile) {
      const original = r.bot.blockAt
      r.bot.blockAt = (...args) => { reads++; return original(...args) }
    }
    const start = process.hrtime.bigint()
    const outcome = await run(r)
    return { ms: Number(process.hrtime.bigint() - start) / 1e6, reads, outcome }
  } finally { r.close() }
}

async function main() {
  const iterations = Number(process.argv[2] || 9)
  assert.ok(Number.isInteger(iterations) && iterations > 0)
  const baseline = process.argv[3] && fs.readFileSync(process.argv[3], 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
  if (baseline) assert.deepEqual(baseline.map(row => row.name), Object.keys(cases))
  for (const [name, scenario] of Object.entries(cases)) {
    const { outcome, reads } = await sample(scenario, true)
    if (baseline) assert.deepEqual(outcome, baseline.find(row => row.name === name).outcome, name)
    const times = []
    for (let i = -2; i < iterations; i++) {
      const result = await sample(scenario, false)
      assert.deepEqual(result.outcome, outcome)
      if (i >= 0) times.push(result.ms)
    }
    times.sort((a, b) => a - b)
    const percentile = p => +times[Math.ceil(times.length * p) - 1].toFixed(3)
    console.log(JSON.stringify({ name, median: percentile(0.5), p95: percentile(0.95), reads, outcome }))
  }
}
main().catch(err => { console.error(err); process.exitCode = 1 })
