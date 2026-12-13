'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')
const ladder = require('../brain/autopilot/ladder')
const v = (...args) => new Vec3(...args)
const shaft = { entry: [0, 64, 0], bottom: [0, 16, 0], expedition: true }

function fixture (t) {
  let now = 0
  const writes = [], walks = []
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: v(0.5, 16, 0.5), yaw: 0 }, controlState: {},
    async lookAt () {},
    clearControlStates () { writes.push('clear'); bot.controlState = {} },
    setControlState (k, value) { writes.push([k, value]); bot.controlState[k] = value }
  })
  t.mock.method(Date, 'now', () => now)
  t.mock.method(global, 'setTimeout', (done, ms) => {
    now += ms
    bot.tick?.(now)
    done()
  })
  const S = {
    ctx: {}, flo: p => p.floored(), dist: p => bot.entity.position.distanceTo(p), isLiquid: () => false,
    block: p => p.y === 15 ? { name: 'stone', boundingBox: 'block' } : { name: 'ladder', boundingBox: 'empty' },
    async goto (goal) { walks.push(goal); bot.entity.position = goal.offset(0.5, 0, 0.5) }
  }
  const L = ladder(bot, S, { GoalBlock: Vec3 }, v, () => {})
  function takeover () {
    bot.emit('goal_updated', {})
    bot.emit('goal_updated', null)
    bot.controlState = { forward: true, sneak: true }
    writes.length = 0
  }
  t.after(() => assert.equal(bot.listenerCount('goal_updated'), 0))
  return { bot, S, L, writes, walks, takeover, ride: opts => L.rideTo(shaft, 20, 15000, opts) }
}

for (const phase of ['centre', 'repair', 'aim', 'tick', 're-entry', 'settle']) {
  test('transient safety goal keeps controls during ' + phase, async t => {
    const { bot, L, writes, takeover, ride } = fixture(t)
    if (phase === 'centre') bot.entity.position.x = 0.25
    if (phase === 'repair') L.repair = async () => takeover()
    bot.lookAt = async () => {
      if (phase === 'aim' || phase === 'centre' || (phase === 're-entry' && !L.inColumn(shaft))) takeover()
    }
    bot.tick = now => {
      if (phase === 'tick' && now === 50) takeover()
      if (phase === 're-entry' && now === 50) bot.entity.position.x = -0.5
      if (phase === 'settle') {
        bot.entity.position.y = 20.1
        if (bot.controlState.sneak) takeover()
      }
    }
    await assert.rejects(ride(), { name: 'AbortError' })
    assert.deepEqual(writes, [])
    assert.deepEqual(bot.controlState, { forward: true, sneak: true })
  })
}

for (const name of ['AbortError', 'StepTimeout']) {
  test(name + ' during stalled re-entry stops after one walk', async t => {
    const { bot, S, walks, ride } = fixture(t)
    const error = Object.assign(new Error('stop'), { name })
    bot.tick = now => { if (now === 50) bot.entity.position.x = -2.5 }
    S.goto = async goal => { walks.push(goal); throw error }
    assert.equal(await ride().catch(e => e), error)
    assert.equal(walks.length, 1)
    assert.deepEqual(bot.controlState, {})
  })
}

test('step deadline releases owned keys on the first expired tick', async t => {
  const { S, bot, ride } = fixture(t)
  S.check = () => { if (Date.now() >= 100) throw Object.assign(new Error(), { name: 'StepTimeout' }) }
  await assert.rejects(ride(), { name: 'StepTimeout' })
  assert.equal(Date.now(), 100)
  assert.deepEqual(bot.controlState, {})
})

test('re-entry can walk to the shaft and resume the same climb', async t => {
  const { bot, S, walks, ride } = fixture(t)
  const walk = S.goto
  S.goto = async goal => {
    bot.emit('goal_updated', goal)
    await walk(goal)
    bot.emit('goal_updated', null)
  }
  bot.tick = now => {
    if (now === 50) bot.entity.position.x = -2.5
    if (!walks.length || !bot.controlState.forward) return
    if (!bot.controlState.jump) bot.entity.position.x = 0.5
    else bot.entity.position.y = 20.1
  }
  assert.equal(await ride(), true)
  assert.equal(walks.length, 1)
  assert.deepEqual(bot.controlState, {})
})

test('existing-only ascent losing contact skips repair and re-entry', async t => {
  const { bot, L, ride } = fixture(t)
  const attempts = []
  L.repair = async () => attempts.push('repair')
  L.enterColumn = async () => attempts.push('entry')
  bot.tick = () => { bot.entity.position.x = -0.5 }
  assert.equal(await ride({ existingOnly: true }), false)
  assert.deepEqual(attempts, [])
  assert.deepEqual(bot.controlState, {})
})

test('replacement context never runs its deadline check or loses its keys', async t => {
  const { S, bot, writes, ride } = fixture(t)
  let checks = 0
  bot.lookAt = async () => {
    S.ctx = {}
    S.check = () => { checks++ }
    bot.controlState = { back: true }
    writes.length = 0
  }
  await assert.rejects(ride(), { name: 'AbortError' })
  assert.equal(checks, 0)
  assert.deepEqual(writes, [])
})

test('a repair that uses the remaining ride budget leaves no climb to start', async t => {
  const { L, bot, writes, ride } = fixture(t)
  L.repair = () => new Promise(resolve => setTimeout(resolve, 15000))
  bot.lookAt = async () => writes.push('aim')
  assert.equal(await ride(), false)
  assert.deepEqual(writes, [['forward', false], ['sneak', false], 'clear'])
})
