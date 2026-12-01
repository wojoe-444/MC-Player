// Work order death-smeo444-was-shot-by-skeleton: the flee step runs at 0-4 hp with a skeleton in sight (cover or away), and the flight moves the
// bot through the pathfinder. The always-on combat reflex sets the movement keys on every physics tick, after the pathfinder, and at any health
// it closes on an archer (approach, forward and sprint) or draws on it, so the flight never got the body and the bot walked into the arrows.
// These tests put a skeleton 12 blocks off with line of sight and count what the reflex does with the movement keys.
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
  bot.entities[7] = { id: 7, name: 'skeleton', type: 'hostile', position: new Vec3(12, 64, 0), height: 1.99, width: 0.6, metadata: [] }
  return bot
}

test('at 4/20 with a skeleton 12 blocks off in sight, the reflex does not walk the bot toward it', () => {
  const bot = rig(4)
  const combat = reflex.create(bot, { organize: false }, {})
  try {
    let walked = 0
    for (let i = 0; i < 50; i++) { bot.emit('physicsTick'); if (bot.controlStates.forward) walked++ }
    assert.strictEqual(combat.behTicks.approach || 0, 0, `the reflex closed on the skeleton for ${combat.behTicks.approach || 0} of 50 ticks`)
    assert.strictEqual(walked, 0, `the reflex walked the bot toward the skeleton on ${walked} of 50 ticks`)
  } finally { combat.stop() }
})

test('at 4/20 with a flight goal set, the reflex writes no movement key: the flight moves the bot', () => {
  const bot = rig(4)
  bot.pathfinder.goal = { flee: true }                       // the safety flight: the pathfinder has a goal (runtime.js reads bot.pathfinder.goal)
  const writes = []
  const set = bot.setControlState
  bot.setControlState = (k, v) => { writes.push(k); set(k, v) }
  const combat = reflex.create(bot, { organize: false }, {})
  try {
    for (let i = 0; i < 50; i++) bot.emit('physicsTick')
    assert.strictEqual(writes.length, 0, `the reflex wrote ${writes.length} movement keys over the flight (${[...new Set(writes)].join(', ')})`)
  } finally { combat.stop() }
})

test('at 10/20 (the flee line) the reflex still closes on the skeleton', () => {
  const bot = rig(10)
  const combat = reflex.create(bot, { organize: false }, {})
  try {
    for (let i = 0; i < 50; i++) bot.emit('physicsTick')
    assert.ok((combat.behTicks.approach || 0) > 0, 'a bot at the flee line still closes on an archer to fight it')
  } finally { combat.stop() }
})

test('at full health the reflex still closes on a skeleton (unchanged)', () => {
  const bot = rig(20)
  const combat = reflex.create(bot, { organize: false }, {})
  try {
    for (let i = 0; i < 50; i++) bot.emit('physicsTick')
    assert.ok((combat.behTicks.approach || 0) > 0, 'a healthy bot closes on a skeleton')
  } finally { combat.stop() }
})
