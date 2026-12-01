// Work order death-ozogo444-was-blown-up-by-creeper (second fix): a creeper that is already swelling 5-6 blocks off is left out of the
// reflex's retreat (nearMelee skips fusing creepers) and the creeper-flee branch only starts inside 5 blocks, so the reflex had no
// target and held still. At 1 hp the blast at 5 blocks kills (04:11Z, 0/20, combat reflex engaged). These tests put a swelling creeper
// with line of sight and count the ticks the reflex presses forward (the bot moving away).
const test = require('node:test')
const assert = require('node:assert')
const { Vec3 } = require('vec3')
const { mockBot } = require('./mock-bot')
const reflex = require('../brain/combat/reflex')

function rig(health, distance) {
  const bot = mockBot({ pos: [0, 64, 0], health })
  bot.give('stone_sword', 1)
  bot.inventory.slots = []
  bot._client = { on() {}, removeListener() {}, write() {} }
  bot.look = () => {}
  bot.activateItem = () => {}
  bot.deactivateItem = () => {}
  const metadata = []
  metadata[16] = 1   // swell_dir 1: the creeper is swelling
  bot.entities[7] = { id: 7, name: 'creeper', type: 'hostile', position: new Vec3(distance, 64, 0), height: 1.7, width: 0.6, metadata }
  return bot
}

function countForward(bot) {
  const counted = { n: 0 }
  const set = bot.setControlState
  bot.setControlState = (k, v) => { if (k === 'forward' && v) counted.n++; set(k, v) }
  return counted
}

test('at 1/20 hp a creeper swelling 5.5 blocks off is run from, not waited for', () => {
  const bot = rig(1, 5.5)
  const forward = countForward(bot)
  const combat = reflex.create(bot, { organize: false }, {})
  try {
    for (let i = 0; i < 100; i++) bot.emit('physicsTick')
    assert.ok(forward.n > 80, `the bot pressed forward on only ${forward.n} of 100 ticks with a swelling creeper 5.5 blocks off: it held still inside the blast`)
  } finally { combat.stop() }
})

test('at 1/20 hp a creeper swelling 3 blocks off is still run from (unchanged)', () => {
  const bot = rig(1, 3)
  const forward = countForward(bot)
  const combat = reflex.create(bot, { organize: false }, {})
  try {
    for (let i = 0; i < 100; i++) bot.emit('physicsTick')
    assert.ok(forward.n > 80, `the bot pressed forward on only ${forward.n} of 100 ticks with a swelling creeper 3 blocks off`)
  } finally { combat.stop() }
})
