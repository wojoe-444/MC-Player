'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { rig, goals } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const { tower, X } = require('../tools/ladderlab/scenarios')

// Force only the initial no-path event. Both nested walks, climbing, inventory
// and placement use the offline ladder lab and real navigator.
async function start(t, { backing = false, noLadders = false } = {}) {
  const r = await rig({
    make: makeLab, pos: [X + 0.5, 64, 3.5], inv: { ladder: 1, cobblestone: 1 }
  }, s => {
    tower(s, 72, { skip: [68] })
    if (backing) s.clear(X, 68, -1)
  })
  t.after(() => r.close())
  const { bot, sim, nav } = r
  const listeners = bot.listenerCount('goal_updated')
  const state = { aborted: false, deadline: Infinity, equips: [], attempts: [] }
  const gate = Promise.withResolvers()
  const equip = bot.equip
  bot.equip = async item => {
    state.equips.push(item.name)
    await gate.promise
    return equip(item)
  }
  const place = bot.placeBlock
  bot.placeBlock = async (...args) => {
    state.attempts.push(bot.heldItem.name)
    return place(...args)
  }
  const goal = new goals.GoalBlock(X, 72, -1)
  nav.goto(goal, {
    noLadders, isAborted: () => state.aborted || sim.now() > state.deadline
  }).then(res => { state.result = res })
  assert.equal(nav.current?.goal, goal)
  bot.emit('path_update', { status: 'noPath', path: [] })

  async function until(pred, ticks = 200) {
    const run = await sim.run(() => pred() || state.result, ticks)
    assert.ok(run.ok && pred(), JSON.stringify({ result: state.result, logs: r.logs }))
  }
  async function finish() {
    gate.resolve()
    await until(() => state.result)
    assert.equal(nav.current, null)
    assert.equal(bot.pathfinder.goal, null)
    assert.equal(bot.listenerCount('goal_updated'), listeners)
    return state.result
  }
  return { ...r, state, goal, until, finish, release: gate.resolve }
}

for (const item of ['ladder', 'cobblestone']) {
  for (const reason of ['abort', 'deadline', 'stop']) {
    test(`${reason} during ${item} equip prevents any placement`, async t => {
      const { state, nav, sim, until, finish } = await start(t, { backing: item === 'cobblestone' })
      await until(() => state.equips.length)
      assert.deepEqual(state.equips, [item])
      assert.equal(nav.current, null)
      if (reason === 'abort') state.aborted = true
      if (reason === 'deadline') {
        state.deadline = sim.now() + 50
        await sim.settle(2)
      }
      if (reason === 'stop') nav.stop()
      const res = await finish()
      assert.deepEqual(state.attempts, [])
      assert.equal(res.ok, false)
      assert.equal(res.err, 'aborted')
    })
  }
}

for (const transient of [false, true]) {
  test(`replacement controls survive pending equip (transient goal: ${transient})`, async t => {
    const { bot, state, until, release } = await start(t)
    await until(() => state.equips.length)
    const other = new goals.GoalBlock(X, 64, 5)
    bot.pathfinder.setGoal(other)
    if (transient) bot.pathfinder.setGoal(null)
    bot.setControlState('left', true)
    const looks = t.mock.method(bot, 'lookAt')
    // Drain the equip continuation before physics can change the new owner's keys.
    release()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(looks.mock.callCount(), 0)
    assert.equal(state.result?.err, 'replaced')
    assert.equal(bot.pathfinder.goal, transient ? null : other)
    assert.equal(bot.controlState.left, true)
    assert.deepEqual(state.attempts, [])
  })
}

for (const y of [64, 72]) {
  test(`outer abort cancels the nested ladder walk at y${y}`, async t => {
    const { nav, sim, state, release, until, finish } = await start(t)
    release()
    await until(() => nav.current?.goal.y === y)
    state.aborted = true
    sim.tick()
    assert.equal(nav.current, null)
    assert.equal(nav.bot.pathfinder.goal, null)
    const res = await finish()
    assert.equal(res.err, 'aborted')
    assert.deepEqual(state.attempts, y === 64 ? [] : ['ladder'])
  })
}

test('a replacement keeps its goal and keys during the nested approach', async t => {
  const { nav, bot, state, until } = await start(t)
  await until(() => nav.current?.goal.y === 64)
  const other = new goals.GoalBlock(X, 64, 5)
  bot.pathfinder.setGoal(other)
  bot.setControlState('right', true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(state.result?.err, 'replaced')
  assert.equal(bot.pathfinder.goal, other)
  assert.equal(bot.controlState.right, true)
  assert.deepEqual(state.equips, [])
})

test('uninterrupted fallback repairs the wall and rung and steps off', async t => {
  const { nav, state, goal, finish, sim } = await start(t, { backing: true })
  const res = await finish()
  assert.equal(res.ok, true)
  assert.equal(res.via, 'ladder-work')
  assert.ok(nav.satisfied(goal))
  assert.deepEqual(state.attempts, ['cobblestone', 'ladder'])
  assert.deepEqual(sim.placed.map(p => p.at), [[X, 68, -1], [X, 68, 0]])
})

test('noLadders preserves the plain failure without starting repairs', async t => {
  const { nav, state, finish } = await start(t, { noLadders: true })
  assert.equal((await finish()).err, 'no path')
  assert.equal(nav.ladders.stats.runs, 0)
  assert.deepEqual(state.equips, [])
})
