'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { rig, goals } = require('./nav.helpers')

async function setup(t, layout = 'open') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iron-home-'))
  const old = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  t.after(() => {
    if (old === undefined) delete process.env.BOT_REGISTRY
    else process.env.BOT_REGISTRY = old
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const r = await rig({ pos: [-2.5, 59, 5.5] }, s => {
    s.fill(-10, 52, -3, 10, 63, 10, 'stone')
    // Ledger cuts along Z5. Surrounding solids and remaining shelter are modeled.
    for (let x = -8; x <= 1; x++) s.fill(x, 62 + x, 5, x, Math.min(63, 64 + x), 5, 'air')
    s.set(-4, 58, 5, 'torch')
    s.set(3, 64, 3, 'red_bed')
    if (layout === 'sealed') s.set(-2, 61, 5, 'stone')
    if (layout === 'offset' || layout === 'unsafe') {
      // Hypothetical turn at the top into a dead end, outside GoalNear(3).
      s.fill(1, 63, 5, 1, 65, 5, 'stone')
      s.fill(0, 63, 6, 0, 64, 6, 'air')
      s.fill(-1, 65, 5, 1, 65, 7, 'stone')
      s.set(-1, 64, 6, 'stone')
      s.set(1, 64, 6, 'stone')
      s.set(0, 64, 7, 'stone')
      if (layout === 'unsafe') s.set(0, 62, 6, 'magma_block')
    }
  }, { config: { escalate: true } })
  t.after(() => r.close())
  const { bot, sim, nav } = r
  bot.clickWindow = async () => {}
  bot.inventory.emptySlotCount = () => 20
  sim.give('torch', 32)
  const calls = []
  const api = {
    statePath: f => path.join(dir, f),
    profile: { get: () => ({ role: 'hillclimber', steps: null }) },
    nav: { nav, reach: nav.reach, goto(goal, opts) {
      calls.push({ goal, opts })
      return nav.goto(goal, opts)
    } }
  }
  const S = require('../brain/autopilot/skills')({ bot, api, log() {} })
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
  S.wait = () => new Promise(resolve => bot.once('physicsTick', resolve))
  const G = require('../brain/autopilot/goals')(S, {}, api, () => {})
  t.after(() => G.dispose?.())
  G.state.home = [3, 64, 3]
  require('../brain/autopilot/plan')(G, S, {}, api, () => {})
  G.mission.optIn(true)
  assert.ok(G.mission.begin('iron-expedition', { target: 16 }).ok)
  // Stop at the next independent gate, before any shaft work.
  S.isEstablished = () => true
  const iron = G.steps.find(s => s.id === 'iron')
  async function run() {
    let done = false
    const result = iron.run().finally(() => { done = true })
    assert.ok((await sim.run(() => done, 2100)).ok)
    assert.equal(await result, false)
    return G.stepWhy
  }
  return { ...r, S, G, calls, run, iron }
}

test('preparation climbs the cut stairs and waits for a grounded landing', async t => {
  const { run, bot, G } = await setup(t)
  assert.equal(await run(), 'no safe shaft entry outside protected ground')
  assert.ok(bot.entity.onGround && bot.entity.position.y >= 63)
  assert.equal(G.mission.shipment().stage, 'descend')
})

test('reachable side landing outside the bed goal', async t => {
  const { run, bot, calls, sim } = await setup(t, 'offset')
  assert.equal(await run(), 'no safe shaft entry outside protected ground')
  assert.deepEqual(sim.cell().toArray(), [0, 63, 6])
  assert.ok(bot.entity.onGround)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].opts.escalate, false)
  assert.equal(calls[0].opts.noLadders, true)
  assert.equal(calls[0].goal.isEnd(sim.cell().offset(0, -1, 0)), false)
})

for (const layout of ['sealed', 'unsafe']) test(layout + ' stairs cannot advance preparation', async t => {
  const { run, G, calls, sim } = await setup(t, layout)
  for (let i = 0; i < 3; i++) {
    assert.equal(await run(), 'no path back to home level')
    assert.equal(G.mission.shipment().stage, 'prepare')
    assert.equal(G.mission.shipment().delivered, 0)
    assert.ok(sim.at().y < 63)
  }
  assert.equal(calls.length, 3)
})

test('the original bed goal has no path to the offset landing', async t => {
  const { bot, nav, sim } = await setup(t, 'offset')
  for (let i = 0; i < 3; i++) {
    let result
    for (const step of bot.pathfinder.getPathFromTo(nav.mv, sim.at(), new goals.GoalNear(3, 64, 3, 3))) result = step.result
    assert.equal(result.status, 'noPath')
  }
})

test('reported success without arrival earns nothing', async t => {
  const { run, S, G, bot, iron } = await setup(t)
  S.goto = async () => ({ ok: true })
  assert.equal(await run(), 'no path back to home level')
  bot.entity.onGround = false
  S.goto = async () => {
    bot.entity.position.set(1.5, 63, 5.5)
    return { ok: true }
  }
  let waits = 0
  S.wait = async () => { waits++ }
  assert.equal(await iron.run(), false)
  assert.equal(G.stepWhy, 'no path back to home level')
  assert.equal(waits, 10)
  assert.equal(G.mission.shipment().stage, 'prepare')
})

test('work zone and remaining step time still gate the walk', async t => {
  const { run, S, calls, G } = await setup(t)
  S.zone = () => ({ workZone: { x: -3, z: 5, r: 1 } })
  assert.equal(await run(), 'no path back to home level')
  S.zone = () => null
  S.stepDeadline = Date.now() + 1500
  assert.equal(await run(), 'no walking time left')
  assert.equal(calls.length, 0)
  assert.equal(G.mission.shipment().stage, 'prepare')
})

test('an interrupted walk or a changed landing cannot pass as ready', async t => {
  const { S, G, bot, sim, iron } = await setup(t)
  for (const obstruction of ['interrupted', 'ladder', 'lava', 'magma_block']) {
    bot.entity.position.set(-2.5, 59, 5.5)
    sim.set(1, 62, 5, 'stone')
    sim.clear(1, 63, 5)
    S.goto = async (goal, opts) => {
      assert.equal(opts.dig, false)
      assert.equal(opts.escalate, false)
      assert.ok(goal.isEnd(S.v(1, 63, 5)))
      bot.entity.position.set(1.5, 63, 5.5)
      if (obstruction === 'interrupted') return { ok: false, err: 'replaced' }
      sim.set(1, obstruction === 'magma_block' ? 62 : 63, 5, obstruction)
      return { ok: true }
    }
    assert.equal(await iron.run(), false)
    assert.equal(G.stepWhy, 'no path back to home level')
    assert.equal(G.mission.shipment().stage, 'prepare')
  }
})
