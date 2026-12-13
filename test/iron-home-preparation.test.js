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
  const r = await rig({ pos: layout === 'shaft' ? [5.5, 64, 5.5] : [-2.5, 59, 5.5] }, s => {
    s.fill(-10, 52, -3, 10, 63, 10, 'stone')
    if (layout === 'shaft') return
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
  const M = {}
  require('../brain/autopilot/plan')(G, S, M, api, () => {})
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
  return { ...r, S, G, M, calls, run, iron, api }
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

test('grounded iron preparation near home needs no walk', async t => {
  const { run, calls, bot } = await setup(t, 'shaft')
  assert.ok(bot.entity.onGround)
  assert.equal(await run(), 'no safe shaft entry outside protected ground')
  assert.equal(calls.length, 0)
})

async function shaftApproach(t, x) {
  const r = await setup(t, 'shaft')
  const { bot, sim, M } = r
  const sh = { id: 'test', entry: [6, 64, 5], bottom: [6, 54, 5], wall: [1, 0] }
  M.LD.shafts = () => [sh]
  for (let y = 54; y < 64; y++) sim.set(6, y, 5, 'ladder', { facing: 'west', waterlogged: false })
  bot.entity.position.set(x, 64, 5.5)
  await sim.settle(5)
  assert.ok(bot.entity.onGround)
  return r
}

for (const [x, goalX, paths] of [[5.5, 5, 0], [7.5, 7, 0], [3.5, 7, 1]]) test('shaft approach from ' + x, async t => {
  const { sim, S, G, iron, calls } = await shaftApproach(t, x)
  const start = sim.ticks
  // Stop at the first gather after the production step verifies the foot.
  const stop = Object.assign(new Error('at gather'), { name: 'StepTimeout' })
  S.gather = async () => { throw stop }
  let done = false
  const result = iron.run().catch(e => e).finally(() => { done = true })
  assert.ok((await sim.run(() => done, 200)).ok)
  assert.equal(await result, stop)
  t.diagnostic((sim.ticks - start) + ' ticks to gather')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].goal.x, goalX)
  assert.equal(sim.events.filter(e => e.ev === 'path_update').length, paths)
  assert.deepEqual(sim.cell().toArray(), [6, 54, 5])
  assert.equal(G.state.ironAccess.at(-1).feet, 'ladder')
  assert.equal(G.mission.shipment().stage, 'extract')
  assert.equal(G.mission.shipment().delivered, 0)
})

for (const failure of ['zone', 'interrupted', 'hazard', 'changed lip']) test('shaft approach stops on ' + failure, async t => {
  const { bot, sim, S, G, run, calls } = await shaftApproach(t, 5.5)
  if (failure === 'zone') S.zone = () => ({ workZone: { x: 5, z: 5, r: 1 } })
  if (failure === 'interrupted') bot.lookAt = async () => { bot._combat = { engaged: () => true } }
  if (failure === 'changed lip') bot.lookAt = async () => { sim.set(5, 63, 5, 'magma_block') }
  if (failure === 'hazard') sim.set(7, 63, 5, 'magma_block')
  assert.equal(await run(), 'no path to registered shaft bottom')
  assert.equal(calls.length, ['interrupted', 'changed lip'].includes(failure) ? 1 : 0)
  assert.deepEqual(sim.cell().toArray(), [5, 64, 5])
  assert.ok(!bot.controlState.forward && !bot.controlState.sneak)
  assert.equal(G.mission.shipment().delivered, 0)
  assert.equal(await run(), 'waiting for shaft entry to change')
})

// Diagnostic controls for the proposed cooldown substitution. No scheduling
// patch here. Keep the real iron step and remove unrelated needs in this world.
async function blocked(t) {
  const r = await setup(t, 'sealed')
  const { bot, sim, G, iron } = r
  bot.time = { day: 3, timeOfDay: 6000 }
  bot.food = 20
  // Keep the simulated inventory fresh so a 350 ms wall-clock resync cannot consume thousands of virtual ticks.
  r.S.resyncLight()
  sim.give('stone_pickaxe', 2)
  sim.give('bread', 12)
  G.state.shelterDoor = [1, 64, 3]
  G.steps.splice(0, G.steps.length, iron)
  async function drive(fn) {
    let done = false
    const result = fn().catch(e => e).finally(() => { done = true })
    assert.ok((await sim.run(() => done, 5000)).ok, JSON.stringify([sim.cell(), r.calls.map(c => c.opts.escalate), r.logs.slice(-3)]))
    const value = await result
    if (value instanceof Error) throw value
    return value
  }
  return { ...r, drive }
}

test('stationary preparation failures reach an idle cooldown and the third failure closes iron', async t => {
  const { G, S, sim, calls, drive } = await blocked(t)
  let now = Date.now() + 3000
  t.mock.method(Date, 'now', () => now)
  S.wait = async ms => { now += ms }
  const walk = S.goto
  S.goto = async (...args) => { now += 100; return walk(...args) }
  const start = sim.cell()
  for (let n = 1; n <= 3; n++) {
    assert.equal(G.pick()?.id, 'iron')
    await drive(G.step)
    assert.equal(G.stepWhy, 'no path back to home level')
    assert.ok(start.equals(sim.cell()))
    assert.equal(sim.events.filter(e => e.ev === 'path_update' && e.status === 'noPath').length, n)
    assert.equal(calls.length, n)
    assert.equal(calls[n - 1].opts.escalate, false)
    if (n === 3) break
    if (n === 1) {
      G.steps.push({ id: 'light-home', need: () => true, run: async () => { now += 42000; return true } })
      await G.step()
      assert.equal(G.lastStep, 'light-home')
      G.steps.pop()
      continue
    }
    assert.equal(G.pickPlain(), null)
    assert.equal(G.pick().id, 'mission-hold')
    const { spent } = G.mission.status().active
    assert.equal(spent.fails, n)
    assert.equal(spent.displaced, 1)
    assert.equal(spent.ms, 200)
    assert.equal(G.mission.shipment().cargo, 0)
    assert.equal(G.cool.iron - now, n * 15000)
    await G.step()
    assert.equal(G.lastStep, 'mission-hold')
    assert.equal(G.pick().id, 'iron')
    // steer charges active elapsed time on the following pick, even though
    // stepEnded ignores holds for runs and failure accounting.
    assert.equal(G.mission.status().active.spent.ms, 200 + 30300)
  }
  assert.equal(G.mission.status().active, null)
  assert.match(G.mission.status().history.at(-1).why, /3 failures in a row/)
})

test('protected shelter approach suppresses even the ordinary exterior escalation', async t => {
  const { G, S, calls, drive } = await blocked(t)
  S.zone = () => ({ noDig: [{ x: -3, z: 5, r: 2 }] })
  assert.equal((await drive(G.enterShelter)).ok, false)
  assert.ok(calls.length >= 4 && calls.every(c => c.opts.escalate === false))
})

for (const reason of ['cutoff', 'cancel', 'deadline', 'replacement', 'replacement then abort']) test(reason + ' during equip prevents a late shelter dig', async t => {
  const { G, bot, nav, calls, drive, S } = await blocked(t)
  const events = []
  const listeners = () => ['physicsTick', 'goal_updated', 'goal_reached', 'path_update', 'blockUpdate'].map(k => bot.listenerCount(k))
  // The cached dig Movements installs a persistent block index on first use.
  nav.enterDigMode()
  nav.leaveDigMode()
  const before = listeners()
  const replacement = new goals.GoalBlock(10, 64, 10)
  const equip = bot.equip
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  S.stepDeadline = now + 26000
  let cancel
  S.ctx = {
    aborted: false,
    checkpoint() { if (this.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError' }) },
    onAbort(fn) { cancel = fn; return () => { cancel = null } }
  }
  bot.equip = async (...args) => {
    await equip(...args)
    await new Promise(resolve => setImmediate(resolve))
    if (reason.startsWith('replacement')) {
      bot.pathfinder.setGoal(replacement)
      bot.setControlState('forward', true)
      // The stale context can still notify its listener before equip settles.
      if (reason === 'replacement then abort') {
        S.ctx.aborted = true
        cancel()
      }
    } else if (reason === 'deadline') {
      now = S.stepDeadline + 1
    } else if (reason === 'cutoff') {
      now = S.stepDeadline + 1
      nav.stop('cutoff')
    } else {
      S.ctx.aborted = true
      cancel()
    }
    events.push('stopped')
  }
  // Record the attempted edit without changing terrain.
  bot.dig = async block => { events.push('dig ' + block.name) }
  await assert.rejects(drive(G.enterShelter), { name: ['cutoff', 'deadline'].includes(reason) ? 'StepTimeout' : 'AbortError' })
  assert.deepEqual(events, ['stopped'])
  assert.equal(cancel, null)
  assert.equal(nav.current, null)
  assert.equal(nav.reach.run, null)
  assert.equal(nav.digDepth, 0)
  assert.deepEqual(listeners(), before)
  assert.equal(bot.getControlState('forward'), reason.startsWith('replacement'))
  if (reason.startsWith('replacement')) assert.equal(bot.pathfinder.goal, replacement)
  assert.deepEqual(calls.map(c => c.opts.escalate), [false, true])
})

test('ordinary shelter control reopens the stairs and grounded preparation can resume', async t => {
  const { G, bot, calls, drive, sim, run } = await blocked(t)
  bot.dig = async block => {
    const p = block.position
    await new Promise(resolve => bot.once('physicsTick', resolve))
    const old = sim.set(p.x, p.y, p.z, 'air')
    bot.emit('blockUpdate', old, bot.blockAt(p))
  }
  assert.ok((await drive(G.enterShelter)).ok)
  assert.deepEqual(calls.map(c => c.opts.escalate), [false, true, false])
  await sim.settle(10)
  assert.ok(bot.entity.onGround)
  assert.equal(G.mission.shipment().stage, 'prepare')
  assert.equal(await run(), 'no safe shaft entry outside protected ground')
  assert.equal(G.mission.shipment().stage, 'descend')
})

test('cooling cargo stays on the return leg without a shelter detour', async t => {
  const { G, S, sim, calls } = await blocked(t)
  let now = Date.now() + 3000
  t.mock.method(Date, 'now', () => now)
  S.wait = async ms => { now += ms }
  sim.give('raw_iron', 2)
  const trip = G.mission.shipment()
  trip.cargo = 2
  G.mission.recordShipment(trip, 'return', 'synthetic pickup')
  G.cool.iron = now + 30000
  await G.step()
  assert.equal(G.lastStep, 'mission-hold')
  assert.equal(calls.length, 0)
  assert.equal(G.pick().id, 'iron')
  assert.equal(G.mission.shipment().stage, 'return')
  assert.equal(G.mission.shipment().cargo, 2)
})

test('a cancelled walk cannot inherit a replacement context during the initial yield', async t => {
  const { S, calls, sim, api } = await setup(t)
  api.nav.goto = async () => { calls.push(1); return { ok: true } }
  const owner = { aborted: false, checkpoint() {
    if (this.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError' })
  } }
  S.ctx = owner
  const p = sim.cell()
  const walk = S.goto(new goals.GoalBlock(p.x, p.y, p.z))
  owner.aborted = true
  S.ctx = { checkpoint() {} }
  await assert.rejects(walk, { name: 'AbortError' })
  assert.equal(calls.length, 0)
})

for (const type of ['bottom', 'top', 'double']) test(type + ' slab on the last step of the home stair', async t => {
  const { sim, run, G, calls, bot, S } = await setup(t)
  sim.set(1, 62, 5, 'stone_slab', { type })
  sim.clear(2, 63, 5)
  const started = sim.ticks
  S.stepDeadline = Date.now() + 11000
  assert.equal(await run(), 'no safe shaft entry outside protected ground')
  assert.ok(sim.ticks - started < 200)
  assert.equal(calls.length, 1)
  const { goal, opts } = calls[0]
  assert.equal(opts.escalate, false)
  assert.equal(opts.startAtDig, false)
  assert.equal(opts.noLadders, true)
  assert.ok(opts.ms <= 10000 && opts.maxMs === opts.ms)
  assert.equal(goal.isEnd(S.v(1, 63, 5)), type !== 'bottom')
  assert.deepEqual(sim.cell().toArray(), [type === 'bottom' ? 2 : 1, 63, 5])
  assert.ok(bot.entity.onGround)
  assert.equal(G.mission.shipment().stage, 'descend')
  assert.equal(G.mission.shipment().delivered, 0)
})

test('preparation on a bottom slab advances only after a side landing opens', async t => {
  const { sim, run, G, calls, S } = await setup(t, 'offset')
  sim.set(0, 62, 6, 'stone_slab', { type: 'bottom' })
  for (let i = 0; i < 2; i++) {
    S.stepDeadline = Date.now() + 11000
    assert.equal(await run(), 'no path back to home level')
    assert.equal(G.mission.shipment().stage, 'prepare')
    assert.equal(G.mission.shipment().delivered, 0)
    assert.equal(sim.at().y, 62.5)
  }
  assert.equal(calls.length, 2)
  // A later terrain update exposes a full-height landing beside the slab.
  sim.clear(1, 63, 6)
  sim.clear(1, 64, 6)
  S.stepDeadline = Date.now() + 11000
  assert.equal(await run(), 'no safe shaft entry outside protected ground')
  assert.deepEqual(sim.cell().toArray(), [1, 63, 6])
  assert.equal(G.mission.shipment().stage, 'descend')
  assert.ok(sim.bot.entity.onGround)
  assert.equal(G.mission.shipment().delivered, 0)
  assert.equal(calls.length, 3)
})

// Keep the old loaded GoalNear as a control, independent of the iron endpoint filter.
test('blocked dirt path settles after Navigator releases the walk', async t => {
  const { sim, bot, S, nav, calls } = await setup(t)
  sim.set(1, 62, 5, 'dirt_path')
  sim.fill(0, 65, 4, 2, 65, 6, 'stone')
  // The skill contract uses a real timeout for inventory sync, outside S.wait.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  bot.on('physicsTick', () => t.mock.timers.tick(50))
  const goal = new goals.GoalNear(3, 64, 3, 3)
  S.stepDeadline = Date.now() + 11000
  let result
  const walk = S.goto(goal, { dig: false, escalate: false, ms: 10000, maxMs: 10000 })
    .then(r => { result = r })
  assert.ok((await sim.run(() => nav.lastGoto?.ok, 200)).ok)
  assert.equal(nav.current, null)
  assert.equal(nav.owner, null)
  assert.equal(sim.at().y, 62.9375)
  assert.ok(nav.satisfied(goal))
  assert.equal(goal.isEnd(sim.cell()), false)
  assert.equal(result, undefined)
  assert.equal((await sim.run(() => result, 12)).ticks, 10)
  await walk
  assert.ok(result.ok)
  assert.ok(S.contract.last('goto').falseSuccess)
  assert.equal(calls.length, 1)
})

for (const loaded of [false, true]) {
  const leg = loaded ? 'loaded return' : 'preparation'
  for (const floor of ['dirt_path', 'farmland', 'soul_sand', 'mud', 'bottom slab', 'blocked dirt_path', 'blocked mud']) {
    test(leg + ' across ' + floor, async t => {
      const { sim, bot, G, S, calls, iron } = await setup(t)
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
      bot.on('physicsTick', () => t.mock.timers.tick(50))
      const blocked = floor.startsWith('blocked ')
      if (floor === 'bottom slab') sim.set(1, 62, 5, 'stone_slab', { type: 'bottom' })
      else sim.set(1, 62, 5, floor.replace(/^blocked /, ''))
      if (blocked) sim.fill(0, 65, 4, 2, 65, 6, 'stone')
      else sim.clear(2, 63, 5)
      if (loaded) {
        sim.give('raw_iron', 5)
        const trip = G.mission.shipment()
        trip.baseline = 2
        trip.cargo = 3
        G.mission.recordShipment(trip, 'return', 'synthetic pickup')
      }
      let peak = sim.at().y, farmLandings = 0
      if (floor === 'farmland') bot.on('physicsTick', () => {
        const { x, y, z } = sim.at()
        peak = Math.max(peak, y)
        if (!bot.entity.onGround) return
        if (Math.floor(x) === 1 && Math.floor(z) === 5 && y === 62.9375) {
          farmLandings++
          assert.ok(peak - y <= 0.5, 'no hard landing on farmland')
        }
        peak = y
      })
      for (let i = 0; i < (blocked ? 3 : 1); i++) {
        S.stepDeadline = Date.now() + 11000
        let done = false
        const result = iron.run().finally(() => { done = true })
        assert.ok((await sim.run(() => done, 220)).ok)
        assert.equal(await result, loaded && !blocked)
        assert.equal(calls.length, i + 1)
        const { goal, opts } = calls[i]
        assert.equal(goal.isEnd(S.v(1, 63, 5)), false)
        assert.equal(opts.escalate, false)
        assert.equal(opts.startAtDig, false)
        if (!loaded) assert.equal(opts.noLadders, true)
        assert.ok(opts.ms <= 10000 && opts.maxMs === opts.ms)
        const trip = G.mission.shipment()
        const expected = loaded ? ['return', 'deliver'] : ['prepare', 'descend']
        assert.equal(trip.stage, expected[blocked ? 0 : 1])
        assert.equal(trip.cargo, loaded ? 3 : 0)
        assert.equal(trip.delivered, 0)
        assert.ok(bot.entity.onGround)
        if (blocked) assert.ok(sim.at().y < 63)
        else assert.ok(sim.at().y >= 63 && goal.isEnd(sim.cell()))
      }
      if (floor === 'farmland') assert.ok(farmLandings > 0)
      if (loaded) {
        // One level higher, the same support clears the home height threshold.
        sim.set(2, 63, 4, 'dirt_path')
        assert.ok(calls[0].goal.isEnd(S.v(2, 64, 4)))
        assert.equal(calls[0].goal.isEnd(S.v(0, 64, 6)), false)
      }
    })
  }
}

for (const facing of ['east', 'west', 'north', 'south']) test('preparation lands on ' + facing + ' stairs', async t => {
  const { sim, bot, G, calls, run } = await setup(t)
  sim.set(1, 62, 5, 'stone_stairs', { facing, half: 'bottom', shape: 'straight' })
  sim.clear(2, 63, 5)
  assert.equal(await run(), 'no safe shaft entry outside protected ground')
  assert.deepEqual(sim.cell().toArray(), [1, 63, 5])
  assert.ok(bot.entity.onGround)
  assert.equal(calls.length, 1)
  assert.equal(G.mission.shipment().stage, 'descend')
})
for (const floor of ['dirt_path', 'farmland']) test('loaded return starting on nearby ' + floor + ' walks to home level', async t => {
  const { sim, bot, G, S, calls, iron } = await setup(t)
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  bot.on('physicsTick', () => t.mock.timers.tick(50))
  G.state.home = [2, 64, 4]
  sim.set(2, 64, 4, 'red_bed')
  sim.set(1, 62, 5, floor)
  sim.clear(2, 63, 5)
  bot.entity.position.set(1.5, 62.9375, 5.5)
  bot.entity.onGround = true
  sim.give('raw_iron', 5)
  const trip = G.mission.shipment()
  trip.baseline = 2
  trip.cargo = 3
  G.mission.recordShipment(trip, 'return', 'synthetic pickup')
  S.stepDeadline = Date.now() + 11000
  let done = false
  const result = iron.run().finally(() => { done = true })
  assert.ok((await sim.run(() => done, 220)).ok)
  assert.equal(await result, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].goal.isEnd(S.v(1, 62, 5)), false)
  assert.equal(calls[0].opts.escalate, false)
  assert.ok(bot.entity.onGround && sim.at().y >= 63)
  assert.equal(G.mission.shipment().stage, 'deliver')
  assert.equal(G.mission.shipment().cargo, 3)
  assert.equal(G.mission.shipment().delivered, 0)
})
