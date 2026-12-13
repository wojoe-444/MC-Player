'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { goals, Vec3 } = require('./nav.helpers')
const { setup } = require('./reach.helpers')

async function lighting(t, build, pos) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lighting-nav-'))
  const previous = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  t.after(() => {
    if (previous === undefined) delete process.env.BOT_REGISTRY
    else process.env.BOT_REGISTRY = previous
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const r = await setup(build, { pos, items: { torch: 40 } })
  t.after(() => r.close())
  const { bot, nav, sim } = r
  bot.world.getBlockStateId = p => bot.blockAt(p)?.stateId
  bot.clickWindow = async () => {}
  bot._equipWrapped = 4 // use the simulator's equip without inventory resync
  t.after(() => { clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer) })
  const calls = []
  const api = {
    statePath: f => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber' }) },
    nav: { nav, reach: nav.reach, goto(goal, opts) {
      calls.push([goal.x, goal.y, goal.z, goal.rangeSq])
      return nav.goto(goal, opts)
    } }
  }
  const S = require('../brain/autopilot/skills')({ bot, api, log() {} })
  const G = require('../brain/autopilot/goals')(S, {}, api, () => {})
  t.after(() => G.dispose?.())
  G.state.home = [0, 64, 0]
  require('../brain/autopilot/plan')(G, S, {}, api, () => {})
  const step = G.steps.find(s => s.id === 'light-home')
  const walks = [], goto = S.goto
  S.goto = async (goal, opts) => {
    assert.equal(opts.dig, false)
    assert.equal(opts.escalate, false)
    const result = await goto(goal, opts)
    walks.push({ goal, result, end: sim.cell().toArray() })
    return result
  }
  async function run() {
    S.stepDeadline = Date.now() + step.budget
    let done = false
    const pass = step.run().finally(() => { done = true })
    const ticks = sim.run(() => done, 6000)
    await Promise.race([pass, ticks])
    await ticks
    assert.ok(done, 'lighting did not finish in 6000 ticks')
    return pass
  }
  return { ...r, S, state: G.state, walks, calls, run }
}

test('one sealed cell below an unlit daytime grid', async t => {
  const r = await lighting(t, sim => {
    sim.floor(-40, -40, 48, 48, 63)
    sim.fill(-1, 55, -1, 1, 57, 1, 'stone')
    sim.fill(0, 56, 0, 0, 57, 0, 'air')
  }, [0.5, 56, 0.5])
  // A fresh getNeighbors probe can replace a search without saving an expansion.
  const pf = r.bot.pathfinder, mv = pf.movements
  const search = pf.getPathFromTo, neighbors = mv.getNeighbors
  let searches = 0, expansions = 0
  pf.getPathFromTo = function (...args) { searches++; return search.apply(this, args) }
  mv.getNeighbors = function (...args) { expansions++; return neighbors.apply(this, args) }
  const start = process.hrtime.bigint()
  assert.equal(await r.run(), false)
  const wallMs = Math.round(Number(process.hrtime.bigint() - start) / 1e6)
  const sites = new Set(r.walks.map(({ goal: g }) => [g.x, g.y, g.z].join(',')))
  const failures = r.sim.events.filter(e => e.ev === 'path_update' && e.status === 'noPath')
  t.diagnostic(JSON.stringify({ sites: sites.size, calls: r.calls.length, searches, expansions, wallMs, noPath: failures.length, ...r.state.lightGrid }))
  assert.ok(sites.size >= 60)
  assert.equal(sites.size, r.walks.length)
  assert.equal(sites.size, r.state.lightGrid.missing)
  assert.deepEqual(new Set(Object.keys(r.state.lightStuck)), sites)
  assert.ok(failures.length >= sites.size)
  assert.ok(failures.every(e => e.len === 0))
  for (const walk of r.walks) assert.deepEqual(walk.end, [0, 56, 0])
  assert.deepEqual(r.log, { dug: [], placed: [] })
})

test('a sealed start can open before the next light-home site', async t => {
  const r = await lighting(t, sim => {
    for (const x of [-8, 32]) sim.set(x, 63, 2, 'stone')
    sim.fill(-1, 55, 5, 1, 58, 7, 'stone')
    sim.fill(0, 56, 6, 0, 57, 6, 'air')
  }, [0.5, 56, 6.5])
  const { sim, bot, S, walks } = r
  const goto = S.goto
  S.goto = async (goal, opts) => {
    if (walks.length === 1) {
      assert.equal(walks[0].result.err, 'no path')
      assert.deepEqual(walks[0].end, [0, 56, 6])
      sim.fill(1, 56, 6, 1, 57, 6, 'air')
      sim.floor(2, 6, 9, 6, 55)
      for (let x = 10; x <= 17; x++) sim.set(x, 46 + x, 6, 'stone')
      sim.floor(18, 2, 32, 6, 63)
      bot.emit('chunkColumnLoad', new Vec3(16, 0, 0))
    }
    return goto(goal, opts)
  }
  assert.equal(await r.run(), true)
  assert.deepEqual(walks.map(w => w.goal.x), [-8, 32])
  assert.deepEqual(Object.keys(r.state.lightStuck), ['-8,64,2'])
  assert.deepEqual(r.log, { dug: [], placed: ['torch@32,64,2'] })
})

test('an empty noPath for all remaining sites hides useful partial movement', async t => {
  const r = await lighting(t, sim => {
    for (const x of [-8, -18, 32]) sim.set(x, 63, 2, 'stone')
    sim.floor(0, 6, 9, 6, 55)
  }, [0.5, 56, 6.5])
  const { sim, bot, S, walks } = r
  const goto = S.goto
  S.goto = async (goal, opts) => {
    if (walks.length === 1) {
      assert.equal(walks[0].result.err, 'no path')
      assert.deepEqual(walks[0].end, [0, 56, 6])
      const remaining = [goal, new goals.GoalNear(32, 64, 2, 2)]
      // Include the same-height fallback goals from skills.goto in a second probe.
      const hops = [new goals.GoalNear(-14, 56, 3, 3), new goals.GoalNear(28, 56, 3, 3)]
      const pf = bot.pathfinder
      for (const targets of [remaining, remaining.concat(hops)]) {
        const union = new goals.GoalCompositeAny(targets)
        const search = pf.getPathFromTo(pf.movements, bot.entity.position, union, { timeout: 1000 })
        let probe
        do { probe = search.next().value.result } while (probe.status === 'partial')
        assert.equal(probe.status, 'noPath')
        assert.equal(probe.path.length, 0)
      }
    }
    return goto(goal, opts)
  }
  // The world changes only once the actor has actually started east.
  let opened = false
  bot.on('physicsTick', () => {
    if (opened || sim.cell().x < 3) return
    opened = true
    for (let x = 10; x <= 17; x++) sim.set(x, 46 + x, 6, 'stone')
    sim.floor(18, 2, 32, 6, 63)
    bot.emit('chunkColumnLoad', new Vec3(16, 0, 0))
  })
  const result = await r.run()
  t.diagnostic(JSON.stringify({ calls: r.calls, opened, log: r.log }))
  assert.deepEqual(walks.map(w => w.goal.x), [-8, -18, 32])
  assert.ok(r.calls.some(([x, y, z, range]) => x === -14 && y === 56 && z === 3 && range === 9))
  assert.ok(sim.events.some(e => e.ev === 'path_update' && e.status === 'noPath' && e.len > 0))
  assert.ok(opened && result)
  assert.deepEqual(r.log, { dug: [], placed: ['torch@32,64,2'] })
})
