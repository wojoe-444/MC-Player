// Work order death-ozogo444-was-blown-up-by-creeper: the flee-creeper step leaves a creeper to the combat reflex (bot._combat is always
// on), and at 1/20 hp the reflex walked up to it and it blew up (00:35Z, 0/20). The reflex's low-health retreat has a 100-tick cooldown
// that also applies from the start (retreatUntil begins at 0), so for the first ~5 s it closed on the creeper. These tests put a creeper
// 6 blocks off with line of sight and count the ticks the reflex spends approaching it.
const test = require('node:test')
const assert = require('node:assert')
const { Vec3 } = require('vec3')
const { mockBot } = require('./mock-bot')
const reflex = require('../brain/combat/reflex')

function rig(health) {
  const bot = mockBot({ pos: [0, 64, 0], health })
  bot.give('stone_sword', 1)
  bot.inventory.slots = []
  bot._client = { on() {}, removeListener() {}, write() {} }
  bot.look = () => {}
  bot.activateItem = () => {}
  bot.deactivateItem = () => {}
  bot.entities[7] = { id: 7, name: 'creeper', type: 'hostile', position: new Vec3(6, 64, 0), height: 1.7, width: 0.6, metadata: [] }
  return bot
}

test('at 1/20 hp a creeper 6 blocks off is backed away from, never walked up to', () => {
  const bot = rig(1)
  const combat = reflex.create(bot, { organize: false }, {})
  try {
    for (let i = 0; i < 200; i++) bot.emit('physicsTick')
    assert.strictEqual(combat.behTicks.approach || 0, 0, `the reflex closed on the creeper for ${combat.behTicks.approach || 0} of 200 ticks`)
    assert.ok((combat.behTicks.retreat || 0) > 150, `it backed away for only ${combat.behTicks.retreat || 0} of 200 ticks`)
  } finally { combat.stop() }
})

test('at full health the reflex still closes on a creeper (unchanged)', () => {
  const bot = rig(20)
  const combat = reflex.create(bot, { organize: false }, {})
  try {
    for (let i = 0; i < 60; i++) bot.emit('physicsTick')
    assert.ok((combat.behTicks.approach || 0) > 0, 'a healthy bot approaches a creeper to hit it')
    assert.strictEqual(combat.behTicks.retreat || 0, 0, 'no low-health retreat at 20 hp')
  } finally { combat.stop() }
})
