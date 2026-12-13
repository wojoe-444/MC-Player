// Review of #629 (search-scoped dig planning). brain/autopilot/plan.js protects "established" blocks by overriding
// Movements.prototype.exclusionBreak with S.isEstablished. That covers the house shell around home, farm and table
// cells, the shared placed-block log and zone allow lists, and it reads bot state as well as the block.
// #629 caches safeToBreak per position for a whole A* search. A dig search can run up to thinkMax (15 s) of
// partial bursts. It also treats exclusionBreak as world-only whenever every exclusionAreasBreak entry is flagged
// _worldDependent, which is true for the navigator's dig movements. So a block that becomes established between
// partial bursts stays breakable for the rest of that search.
// Parent 94e2394 called the live exclusionBreak on every safeToBreak, so it answers false in the second burst.
// The first test pins the defective answer. Flip it to `false` when the cache respects overridden exclusionBreak.
// See docs/REVIEW-629-GAMEPLAY-PARITY.md.
const test = require('node:test')
const assert = require('node:assert/strict')
const { rig, Vec3, goals, Movements } = require('./nav.helpers')

async function setup(t) {
  const r = await rig({}, s => s.fill(-5, 62, -5, 20, 63, 5, 'stone'))
  t.after(() => r.close())
  r.sim.give('iron_pickaxe')
  r.sim.fill(1, 64, -2, 10, 66, 2, 'stone')
  // Same shape as plan.js: established is bot state (st.home box, st.farm, st.tables, placed log), not the world.
  const established = new Set()
  const proto = Movements.prototype
  const origExBreak = proto.exclusionBreak
  proto.exclusionBreak = function (block) {
    let w = origExBreak.call(this, block)
    if (block && block.position && established.has(block.position.toString())) w += 1000
    return w
  }
  t.after(() => { proto.exclusionBreak = origExBreak })
  r.nav.enterDigMode()
  return { ...r, established, mv: r.nav.mv }
}

function probeBursts(t, mv, wall) {
  const seen = { 1: null, 2: null }
  const state = { burst: 0 }
  const probe = () => {
    if (state.burst && seen[state.burst] === null) seen[state.burst] = mv.safeToBreak(mv.getBlock(wall, 0, 0, 0))
    return 0
  }
  mv.exclusionAreasStep.push(probe)
  t.after(() => { const i = mv.exclusionAreasStep.indexOf(probe); if (i >= 0) mv.exclusionAreasStep.splice(i, 1) })
  return { seen, state }
}

test('known defect (#629): a block established between partial dig bursts stays breakable', async t => {
  const { bot, mv, established } = await setup(t)
  const wall = new Vec3(3, 64, 1)
  const { seen, state } = probeBursts(t, mv, wall)
  const gen = bot.pathfinder.getPathFromTo(mv, bot.entity.position, new goals.GoalBlock(12, 64, 0), { timeout: 4000, tickTimeout: 0.05 })
  state.burst = 1
  const first = gen.next()
  assert.equal(first.value.result.status, 'partial')
  assert.equal(seen[1], true, 'plain stone is breakable before it is established')
  // Between bursts the bot learns this cell is part of a build: home moved, a table or farm cell recorded, or the
  // shared placed log reloaded. Nothing changes in the world, so no blockUpdate fires.
  established.add(wall.toString())
  assert.ok(mv.exclusionBreak(bot.blockAt(wall)) >= 100, 'the live exclusion now forbids the break')
  state.burst = 2
  first.value.astarContext.compute()
  // Parent 94e2394 answers false here. Flip to false when fixed.
  assert.equal(seen[2], true, 'known defect: the cached safeBreak entry ignores the new protection')
  gen.return()
})

test('control: a fresh dig search sees the same protection', async t => {
  const { bot, mv, established } = await setup(t)
  const wall = new Vec3(3, 64, 1)
  established.add(wall.toString())
  const { seen, state } = probeBursts(t, mv, wall)
  const gen = bot.pathfinder.getPathFromTo(mv, bot.entity.position, new goals.GoalBlock(12, 64, 0), { timeout: 4000, tickTimeout: 0.05 })
  state.burst = 1
  gen.next()
  assert.equal(seen[1], false)
  gen.return()
})
