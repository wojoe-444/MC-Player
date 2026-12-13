'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')
const ladder = require('../brain/autopilot/ladder')
const v = (...args) => new Vec3(...args)
const shaft = { entry: [0, 64, 0], bottom: [0, 16, 0] }

function fixture (x) {
  const walks = [], writes = []
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: v(x, 16, 0.5) }, pathfinder: {}, controlState: {},
    async lookAt () {},
    setControlState (key, value) {
      writes.push([key, value])
      bot.controlState[key] = value
      if (value && !bot.stalled) bot.entity.position = v(0.5, 16, 0.5)
    }
  })
  const S = {
    ctx: {}, dist: p => bot.entity.position.distanceTo(p), isLiquid: () => false,
    block: p => p.y === 15 ? { name: 'stone', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' },
    async goto (goal) { walks.push(goal); return { ok: false } }
  }
  const L = ladder(bot, S, { GoalNear: Vec3, GoalBlock: Vec3 }, v, () => {})
  return { bot, S, walks, writes, enter: () => L.enterColumn(shaft) }
}

for (const name of ['AbortError', 'StepTimeout']) {
  for (const x of [-9.5, -2.5]) test(name + ' stops the first ' + (x < -5 ? 'tunnel' : 'side') + ' walk', async () => {
    const { S, walks, writes, enter } = fixture(x)
    const error = Object.assign(new Error('cancelled'), { name })
    S.goto = async goal => { walks.push(goal); throw error }
    const result = await enter().catch(e => e)
    assert.equal(walks.length, 1)
    assert.equal(result, error)
    assert.deepEqual(writes, [])
  })
}

test('a safety goal taking forward during aim keeps its keys', async () => {
  const { bot, walks, writes, enter } = fixture(-0.5)
  bot.lookAt = async () => {
    bot.pathfinder.goal = {}
    bot.controlState.forward = true
  }
  const result = await enter().catch(e => e)
  assert.deepEqual(writes, [])
  assert.equal(bot.controlState.forward, true)
  assert.equal(walks.length, 0)
  assert.equal(result.name, 'AbortError')
})

for (const takeover of [true, false]) test('second aim with forward held during ' + (takeover ? 'transient takeover' : 'timeout'), async () => {
  const { bot, writes, enter } = fixture(-0.5)
  bot.stalled = true
  bot.lookAt = async () => {
    if (!bot.controlState.forward) return
    if (!takeover) throw Object.assign(new Error('expired'), { name: 'StepTimeout' })
    bot.emit('goal_updated', {})
    bot.emit('goal_updated', null)
    bot.controlState.forward = true
  }
  await assert.rejects(enter(), { name: takeover ? 'AbortError' : 'StepTimeout' })
  assert.equal(bot.listenerCount('goal_updated'), 0)
  assert.equal(bot.controlState.forward, takeover)
  assert.deepEqual(writes, takeover ? [['forward', true]] : [['forward', true], ['forward', false]])
})

test('a failed side still allows the next approach and releases forward', async () => {
  const { bot, S, walks, writes, enter } = fixture(-2.5)
  S.goto = async goal => {
    walks.push(goal)
    if (walks.length === 1) throw new Error('no path')
    bot.entity.position = goal.offset(0.5, 0, 0.5)
    return { ok: true }
  }
  assert.equal(await enter(), true)
  assert.equal(bot.listenerCount('goal_updated'), 0)
  assert.deepEqual(walks, [v(-1, 16, 0), v(0, 16, 1)])
  assert.deepEqual(writes, [['forward', true], ['forward', false]])
})
