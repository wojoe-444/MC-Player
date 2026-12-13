'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { rig, goals } = require('./nav.helpers')
const makeSkills = require('../brain/autopilot/skills')
const turn = () => new Promise(resolve => setImmediate(resolve))
const target = x => new goals.GoalBlock(x, 64, 0)

async function setup(t) {
  const r = await rig({}, s => s.floor(-12, -5, 20, 5, 63), { config: { escalate: true } })
  t.after(() => r.close())
  const { bot, nav } = r
  bot.clickWindow = async () => {}
  const calls = []
  const api = { nav: { nav, reach: nav.reach, goto(g, opts) { calls.push(g); return nav.goto(g, opts) } }, log() {}, say() {} }
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
  let abort
  S.ctx = { checkpoint() {}, onAbort(fn) { abort = fn; return () => {} } }
  const other = target(-8)
  function replace() {
    bot.pathfinder.setGoal(other)
    bot.setControlState('left', true)
  }
  function survives() {
    assert.equal(bot.pathfinder.goal, other)
    assert.equal(bot.controlState.left, true)
    assert.equal(bot.pathfinder.movements.canDig, false)
  }
  return { ...r, api, S, calls, abort: () => abort(), other, replace, survives }
}

for (const [stage, opts] of [['plain', { escalate: false }], ['first', {}], ['plan', { dig: true }]]) {
  test(stage + ' skill yields to a direct safety goal without fallback or stale abort', async t => {
    const { S, calls, bot, abort, replace, survives } = await setup(t)
    const goal = target(12)
    const old = assert.rejects(S.goto(goal, opts), { name: 'AbortError' })
    await turn()
    assert.equal(bot.pathfinder.goal, goal)
    replace()
    survives()
    abort()
    await old
    survives()
    assert.deepEqual(calls, [goal])
  })
}

test('plain successor takes normal movements before the old plan unwinds', async t => {
  const { nav, bot, other, survives } = await setup(t)
  const old = nav.goto(target(12), { startAtDig: true })
  await turn()
  assert.equal(bot.pathfinder.movements.canDig, true)
  const next = nav.goto(other, { escalate: false })
  bot.setControlState('left', true)
  survives()
  assert.equal((await old).err, 'replaced')
  survives()
  nav.stop()
  await next
})

for (const wait of ['safehand', 'hazard']) for (const action of ['stop', 'replace', 'new walk', 'abort']) {
  test(action + ' during ' + wait + ' prevents a late walk', async t => {
    const { nav, bot, other, replace, survives } = await setup(t)
    let release, aborted = false
    if (wait === 'safehand') nav.safehand = { ensureSafeForMove: () => new Promise(resolve => { release = resolve }) }
    else nav.guard.escape = { left: 20 }
    const old = nav.goto(target(12), { isAborted: () => aborted })
    nav.safehand = null
    nav.guard.escape = null
    let next
    if (action === 'stop') nav.stop()
    if (action === 'abort') aborted = true
    if (action === 'replace') replace()
    if (action === 'new walk') {
      next = nav.goto(other, { escalate: false })
      bot.setControlState('left', true)
    }
    if (release) release()
    else bot.emit('physicsTick')
    await turn()
    if (next || action === 'replace') survives()
    else assert.equal(bot.pathfinder.goal, null)
    assert.equal((await old).ok, false)
    nav.stop()
    await next
  })
}

test('stuck pause and resume stay internal, a new goal retires the maneuver', async t => {
  const { nav, bot, replace, survives } = await setup(t)
  const goal = target(12)
  const old = nav.goto(goal)
  nav.stuck.begin('test', 1, { forward: true })
  nav.stuck.runAction()
  assert.equal(bot.pathfinder.goal, goal)
  assert.equal(nav.reach.run.cancelled, false)
  nav.stuck.begin('test', 3, { forward: true })
  replace()
  assert.equal(nav.stuck.maneuvering, false)
  assert.equal((await old).ok, false)
  survives()
})

test('direct handoff during the skill safehand wait prevents dispatch', async t => {
  const { api, S, replace, survives, calls } = await setup(t)
  let release
  api.safehand = { ensureSafeForMove: () => new Promise(resolve => { release = resolve }) }
  const old = assert.rejects(S.goto(target(12)), { name: 'AbortError' })
  await turn()
  replace()
  release()
  await old
  assert.deepEqual(calls, [])
  survives()
})

test('stale plain abort cannot stop another walk preparing the same goal', async t => {
  const { nav, S, abort, other, bot } = await setup(t)
  const old = assert.rejects(S.goto(other, { escalate: false }), { name: 'AbortError' })
  await turn()
  let release
  nav.safehand = { ensureSafeForMove: () => new Promise(resolve => { release = resolve }) }
  const next = nav.goto(other, { escalate: false })
  abort()
  release()
  await old
  assert.equal(bot.pathfinder.goal, other)
  nav.stop()
  await next
})

test('a verified travel leg belongs to Reach and replacement prevents digging', async t => {
  const { nav, bot, replace, survives } = await setup(t)
  const { follow } = require('../brain/nav/travel/follow')
  const net = { now: Date.now, noteWalk() { assert.fail('handoff charged to route') } }
  const legs = [{ id: 'flat', mode: 'walk', points: [[6, 64, 0], [12, 64, 0]] }]
  let result
  nav.travel = { async prefer({ isAborted }) {
    result = await follow({ nav, bot, goals, net, legs, isAborted })
    return null
  } }
  const old = nav.goto(target(12))
  bot.emit('path_update', { status: 'noPath', path: [] })
  await turn()
  assert.equal(bot.pathfinder.goal.x, 6)
  assert.equal(nav.reach.run.cancelled, false)
  replace()
  assert.equal((await old).err, 'replaced')
  assert.equal(result.aborted, true)
  assert.equal(nav.reach.stats.escalations, 0)
  survives()
})

test('a replacement after noPath but before resolution preempts fallback', async t => {
  const { bot, S, calls, replace, survives } = await setup(t)
  const old = assert.rejects(S.goto(target(12)), { name: 'AbortError' })
  await turn()
  bot.emit('path_update', { status: 'noPath', path: [] })
  replace()
  await old
  survives()
  assert.equal(calls.length, 1)
})

test('pickup cannot displace a walk waiting for safehand', async t => {
  const { nav, other, bot } = await setup(t)
  let release
  nav.safehand = { ensureSafeForMove: () => new Promise(resolve => { release = resolve }) }
  const walk = nav.goto(other)
  nav.safehand = null
  const pickup = await nav.goto(target(6), { escalate: false, pickupSignal: new AbortController().signal, isAborted: () => false })
  assert.equal(pickup.err, 'aborted')
  release()
  await turn()
  assert.equal(bot.pathfinder.goal, other)
  nav.stop()
  await walk
})

test('hazard guard pause is internal, an external stop during escape still cancels', async t => {
  const { nav, bot } = await setup(t)
  bot.entity.isInLava = true
  const walk = nav.goto(target(12))
  nav.guard.tick()
  assert.ok(nav.guard.escaping)
  assert.equal(nav.reach.run.cancelled, false)
  bot.pathfinder.setGoal(null)
  bot.setControlState('jump', true)
  bot.entity.isInLava = false
  nav.guard.escape = null
  bot.emit('physicsTick')
  await turn()
  assert.equal(bot.pathfinder.goal, null)
  assert.equal(bot.controlState.jump, true)
  assert.equal((await walk).err, 'goal changed')
})

test('a cancelled request cannot displace an active owner', async t => {
  const { nav, other, bot, survives } = await setup(t)
  const walk = nav.goto(other, { escalate: false })
  bot.setControlState('left', true)
  assert.equal((await nav.goto(target(12), { isAborted: () => true })).err, 'aborted')
  survives()
  nav.stop()
  await walk
})

test('a successor installed by a stuck-fail listener keeps its controls', async t => {
  const { nav, replace, survives } = await setup(t)
  const walk = nav.goto(target(12), { escalate: false })
  nav.stuck.level = 4
  nav.stuck.lastTrouble = nav.stuck.t
  nav.stuck.once('stuck-fail', replace)
  nav.stuck.stuck('test')
  await walk
  survives()
})

test('legacy skill pathfinder fallback leaves a direct safety goal alone', async t => {
  const { api, S, bot, abort, replace, survives } = await setup(t)
  api.nav = null
  const goal = target(12)
  const old = assert.rejects(S.goto(goal, { escalate: false }), { name: 'AbortError' })
  await turn()
  assert.equal(bot.pathfinder.goal, goal)
  replace()
  abort()
  survives()
  await old
  survives()
})

test('synchronous takeover during goal installation cannot inherit the old abort callback', async t => {
  const { nav, bot, other, S, abort, survives } = await setup(t)
  let next
  bot.once('goal_updated', () => { next = nav.goto(other, { escalate: false }) })
  const old = assert.rejects(S.goto(target(12)), { name: 'AbortError' })
  await turn()
  bot.setControlState('left', true)
  abort()
  await old
  survives()
  nav.stop()
  await next
})

test('the old plan restores its search budget before the successor sets one', async t => {
  const { nav, bot, replace, survives } = await setup(t)
  bot.pathfinder.thinkTimeout = 1234
  const walk = nav.goto(target(12), { startAtDig: true })
  await turn()
  assert.notEqual(bot.pathfinder.thinkTimeout, 1234)
  replace()
  assert.equal(bot.pathfinder.thinkTimeout, 1234)
  bot.pathfinder.thinkTimeout = 2345
  await walk
  assert.equal(bot.pathfinder.thinkTimeout, 2345)
  survives()
})

test('door tidy stops before the next door on a handoff', async t => {
  const { nav, replace, survives } = await setup(t)
  nav.doors.pendingNear = () => [target(8), target(12)].map(pos => ({ pos }))
  const tidy = nav.tidy()
  replace()
  await turn()
  survives()
  await tidy
})

test('a replaced frontier leg ends the route without a retry', async t => {
  const { nav, bot, replace, survives } = await setup(t)
  const { travel } = require('../brain/nav/route')
  const route = travel({ nav, bot, goals }, target(100))
  for (let i = 0; i < 2; i++) {
    bot.emit('path_update', { status: 'noPath', path: [] })
    await turn()
  }
  assert.equal(nav.current.label, 'route frontier')
  replace()
  await turn()
  survives()
  assert.equal((await route).err, 'replaced')
})
