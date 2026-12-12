'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const { rig, goals } = require('./nav.helpers')
const makeSkills = require('../brain/autopilot/skills')

// Real skills, contract, navigator, pathfinder and player physics. Script the server's
// item packets, not the result of walking. One physics tick costs 50 ms of budget.
async function setup(t, build = () => {}) {
  const r = await rig({}, s => { s.floor(-8, -8, 24, 8, 63); build(s) })
  const { sim, bot, nav } = r
  t.after(() => r.close())
  const start = Date.now()
  t.mock.method(Date, 'now', () => start + sim.now())
  bot.clickWindow = async () => {}
  bot.inventory.emptySlotCount = () => 20
  const walks = []
  const handle = { nav, reach: nav.reach, goto(g, opts) {
    walks.push({ g, opts, tick: sim.ticks })
    return nav.goto(g, opts)
  } }
  const api = { nav: handle, say() {}, log() {} }
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
  S.ctx = { checkpoint() {}, sleep(ms) { return new Promise(resolve => {
    const end = Date.now() + ms
    function tick() { if (Date.now() >= end) { bot.off('physicsTick', tick); resolve() } }
    bot.on('physicsTick', tick)
  }) } }
  function drop(x, y, id = 2) {
    return (bot.entities[id] = { id, name: 'item', position: new Vec3(x + 0.5, y, 0.5), isValid: true })
  }
  function collect(e, name = 'raw_iron') {
    bot.emit('playerCollect', bot.entity, e)
    sim.give(name)
    delete bot.entities[e.id]
  }
  async function run(ms, update = () => {}) {
    let done = false, n, error
    const begin = sim.ticks
    S.pickup(18, ms).then(v => { n = v }, e => { error = e }).finally(() => { done = true })
    await sim.run(() => { update(sim.ticks - begin); return done }, 400)
    assert.ok(done, 'pickup still running')
    if (error) throw error
    assert.ok((sim.ticks - begin) * 50 <= ms + 100, 'exceeded budget plus two scheduling ticks')
    assert.equal(nav.current, null)
    return n
  }
  return { ...r, api, S, walks, drop, collect, run }
}

test('falling log lands and is collected without chasing the spawn height', async t => {
  const { drop, collect, run, walks, sim, S } = await setup(t)
  const e = drop(4, 68)
  await run(2500, tick => {
    e.position.y = Math.max(64, 68 - tick * tick * 0.04)
    if (e.isValid && sim.at().distanceTo(e.position) < 1.2) { collect(e, 'oak_log'); e.isValid = false }
  })
  assert.deepEqual(walks.map(w => w.g.y), [64])
  assert.equal(S.count('oak_log'), 1)
})

for (const reason of ['gone', 'collected', 'moved']) test('in flight target ' + reason, async t => {
  const { drop, run, walks, bot, S, collect, sim } = await setup(t)
  const e = drop(12, 64)
  const n = await run(3000, tick => {
    if (tick === 4) {
      if (reason === 'gone') delete bot.entities[e.id]
      if (reason === 'collected') bot.emit('playerCollect', bot.entity, e) // destroy packet delayed
      if (reason === 'moved') e.position.x = 3.5
    }
    if (reason === 'moved' && bot.entities[e.id] && sim.at().distanceTo(e.position) < 1) collect(e)
  })
  assert.deepEqual(walks.map(w => w.g.x), reason === 'moved' ? [12, 3] : [12])
  assert.equal(n, walks.length)
  assert.ok(sim.at().x < 4)
  assert.equal(S.banned('i2'), false)
  assert.equal(bot.listenerCount('playerCollect'), 0)
})

test('sealed floor does not consume the ore walk budget', async t => {
  const { drop, run, walks, collect, sim, S } = await setup(t, s => s.floor(-8, -8, 24, 8, 61))
  drop(1, 62)
  const ore = drop(5, 64, 3)
  await run(1500, () => { if (sim.at().distanceTo(ore.position) < 1 && !S.count('raw_iron')) collect(ore) })
  assert.deepEqual(walks.map(w => w.g.y), [64])
  assert.equal(S.count('raw_iron'), 1)
})

test('short budget bounds a long walk and leaves no goal', async t => {
  const { drop, run, walks, bot, S } = await setup(t)
  drop(15, 64)
  await run(350)
  assert.equal(walks.length, 1)
  assert.ok(walks[0].opts.ms <= 350)
  assert.equal(bot.pathfinder.goal, null)
  assert.equal(S.banned('i2'), false)
})

test('a new pathfinder owner keeps its goal', async t => {
  const { drop, run, walks, bot } = await setup(t)
  drop(12, 64)
  const other = new goals.GoalNear(-6, 64, 0, 1)
  await run(1500, tick => { if (tick === 4) bot.pathfinder.setGoal(other) })
  assert.equal(walks.length, 1)
  assert.equal(bot.pathfinder.goal, other)
})

for (const [name, y, build] of [
  ['floor ore in an open one-block cut', 63, s => { s.clear(4, 63, 0); s.set(4, 62, 0, 'stone') }],
  ['lower terrace', 62, s => { s.floor(3, -4, 9, 4, 63, 'air'); s.floor(3, -4, 9, 4, 61) }],
  ['raised ledge', 65, s => s.set(4, 64, 0, 'stone')],
  ['up two stairs', 66, s => { s.set(3, 64, 0, 'stone'); s.fill(4, 64, 0, 4, 65, 0, 'stone') }],
  ['partial ceiling', 64, s => s.set(4, 65, 0, 'oak_trapdoor', { open: true })],
  ['unknown head cell', 64, () => {}]
]) test('reachable ' + name, async t => {
  const { drop, run, walks, collect, sim, bot, S } = await setup(t, build)
  const e = drop(4, y)
  if (name.startsWith('unknown')) {
    const block = S.block
    S.block = p => p.equals(new Vec3(4, 65, 0)) ? null : block(p)
  }
  await run(2500, () => {
    if (bot.entities[e.id] && sim.at().distanceTo(e.position) < 1.25) collect(e)
  })
  assert.equal(S.count('raw_iron'), 1)
  assert.equal(walks.length, 1)
  assert.equal(walks[0].opts.escalate, false)
  assert.equal(walks[0].opts.noLadders, true)
  assert.equal(bot.pathfinder.movements.canDig, false)
  assert.deepEqual(bot.pathfinder.movements.scafoldingBlocks, [])
})

test('hazardous drops yield to a safe one', async t => {
  const { drop, run, walks, collect, sim, bot, S } = await setup(t, s => {
    s.set(-1, 64, 0, 'sweet_berry_bush')
    s.set(-2, 64, 0, 'cactus')
    s.set(-3, 64, 0, 'lava')
    s.set(-4, 63, 0, 'magma_block')
  })
  for (let i = 1; i <= 4; i++) drop(-i, 64, 10 + i)
  const e = drop(5, 64)
  await run(2000, () => { if (bot.entities[e.id] && sim.at().distanceTo(e.position) < 1) collect(e) })
  assert.deepEqual(walks.map(w => w.g.x), [5])
  assert.equal(S.count('raw_iron'), 1)
})

test('task abort propagates after the walk has settled', async t => {
  const { drop, run, walks, bot, S, nav } = await setup(t)
  S.ctx.checkpoint = () => { if (S.ctx.aborted) throw Object.assign(new Error('abort'), { name: 'AbortError' }) }
  drop(10, 64)
  await assert.rejects(run(2000, tick => { if (tick === 4) S.ctx.aborted = true }), { name: 'AbortError' })
  assert.equal(walks.length, 1)
  assert.equal(nav.current, null)
  assert.equal(bot.pathfinder.goal, null)
  assert.equal(bot.listenerCount('playerCollect'), 0)
  assert.equal(S.banned('i2'), false)
})

test('combat interruption never retries the old walk', async t => {
  const { drop, run, walks, bot, S } = await setup(t)
  drop(12, 64)
  await run(1500, tick => { if (tick === 4) bot._combat = { engaged: () => true } })
  assert.equal(walks.length, 1)
  assert.equal(bot.pathfinder.goal, null)
  assert.equal(S.banned('i2'), false)
})

test('legacy pathfinder also releases a stale goal', async t => {
  const { drop, run, api, bot, S, sim } = await setup(t)
  delete api.nav
  drop(12, 64)
  const n = await run(1200, tick => { if (tick === 4) delete bot.entities[2] })
  assert.equal(n, 1)
  assert.equal(bot.pathfinder.goal, null)
  assert.ok(sim.at().x < 4)
  assert.equal(S.banned('i2'), false)
})

for (const recess of [false, true]) test(recess ? 'reachable recess beside a low ceiling' : 'stationary drop overhanging a ledge', async t => {
  const { drop, run, walks, collect, sim, bot, S } = await setup(t, s => {
    if (recess) s.set(5, 65, 0, 'stone')
    else s.clear(5, 63, 0)
  })
  const e = drop(5, 64)
  e.position.x = 5.05
  await run(2000, () => {
    if (bot.entities[e.id] && sim.at().distanceTo(e.position) < 1.2) collect(e)
  })
  assert.deepEqual(walks.map(w => w.g.x), [4])
  assert.equal(S.count('raw_iron'), 1)
})

test('new goal during safe-hand preparation prevents a late pickup start', async t => {
  const { drop, run, nav, bot, S } = await setup(t)
  const other = new goals.GoalNear(-5, 64, 0, 1)
  nav.safehand = { async ensureSafeForMove() { bot.pathfinder.setGoal(other) } }
  drop(12, 64)
  await run(1500)
  assert.equal(bot.pathfinder.goal, other)
  assert.equal(S.banned('i2'), false)
})

test('zone and full inventory prevent movement', async t => {
  const { drop, run, walks, bot, S } = await setup(t)
  drop(5, 64)
  S.zoneRefuses = () => true
  await run(1500)
  S.zoneRefuses = () => false
  bot.inventory.emptySlotCount = () => 0
  assert.equal(await run(1500), 0)
  assert.deepEqual(walks, [])
})

test('deadline during a stuck maneuver retires its controls and saved goal', async t => {
  const { drop, run, nav, bot, sim } = await setup(t)
  drop(12, 64)
  await run(400, tick => { if (tick === 4) nav.stuck.begin('test', 20, { forward: true }) })
  assert.equal(nav.stuck.maneuvering, false)
  assert.equal(bot.controlState.forward, false)
  await sim.settle(25)
  assert.equal(bot.pathfinder.goal, null)
})

test('wall deadline joins the navigator even with no physics ticks', { timeout: 2000 }, async t => {
  const { drop, bot, nav, S, walks } = await setup(t)
  // No virtual ticks here. Use the real wall clock and ordinary skill timers.
  t.mock.restoreAll()
  S.ctx = null
  drop(12, 64)
  assert.equal(await S.pickup(18, 150), 1)
  assert.equal(walks.length, 1)
  assert.equal(nav.current, null)
  assert.equal(bot.pathfinder.goal, null)
  assert.equal(S.banned('i2'), false)
})

test('a task abort with paused ticks cannot clear a successor', { timeout: 2000 }, async t => {
  const { drop, bot, nav, S } = await setup(t)
  let cancel
  S.ctx.onAbort = fn => { cancel = fn; return () => { cancel = null } }
  S.ctx.checkpoint = () => { if (S.ctx.aborted) throw Object.assign(new Error('abort'), { name: 'AbortError' }) }
  drop(12, 64)
  const other = new goals.GoalNear(-5, 64, 0, 1)
  bot.once('goal_updated', () => setImmediate(() => {
    S.ctx.aborted = true
    cancel()
    bot.pathfinder.setGoal(other)
  }))
  await assert.rejects(S.pickup(18, 1000), { name: 'AbortError' })
  assert.equal(cancel, null)
  assert.equal(nav.current, null)
  assert.equal(bot.pathfinder.goal, other)
})

test('a stale snapshot cannot blacklist a replacement with the same id', async t => {
  const { drop, run, walks, bot, collect, sim, S } = await setup(t)
  drop(12, 64)
  await run(2200, tick => {
    if (tick === 4) drop(4, 64)
    const e = bot.entities[2]
    if (e && sim.at().distanceTo(e.position) < 1) collect(e)
  })
  assert.deepEqual(walks.map(w => w.g.x), [12, 4])
  assert.equal(S.count('raw_iron'), 1)
  assert.equal(S.banned('i2'), false)
})

test('a stationary unreachable drop gets only one six-second attempt per sweep', async t => {
  const { drop, run, walks, S } = await setup(t, s => {
    for (let z = -8; z <= 8; z++) { s.hide(2, 64, z); s.hide(2, 65, z) }
  })
  drop(12, 64)
  assert.equal(await run(15000), 1)
  assert.equal(walks.length, 1)
  assert.ok(walks[0].opts.ms <= 6000)
  assert.equal(S.banned('i2'), false)
})

test('a shelter exit shares the budget and never starts a late second walk', async t => {
  const { drop, run, walks, S, bot } = await setup(t)
  drop(12, 64)
  S.inShelter = p => p.x < 8
  S.shelterOut = () => new Vec3(8, 64, 0)
  await run(400)
  assert.deepEqual(walks.map(w => w.g.x), [8])
  assert.ok(walks[0].opts.ms <= 400)
  assert.equal(bot.pathfinder.goal, null)
})

test('pickup does not inherit an active excavation movement profile', async t => {
  const { drop, run, walks, nav } = await setup(t)
  drop(5, 64)
  nav.enterDigMode()
  try {
    assert.equal(await run(1500), 0)
    assert.deepEqual(walks, [])
  } finally { nav.leaveDigMode() }
})

test('expired step still signals its timeout before walking', async t => {
  const { S, drop, walks } = await setup(t)
  drop(5, 64)
  S.stepDeadline = Date.now() - 1
  await assert.rejects(S.pickup(10, 4000), { name: 'StepTimeout' })
  assert.deepEqual(walks, [])
})
