// Work order flag-oscillating (pocket): the bot paced 0.4 blocks wide for minutes inside the one-block cell it was walled into, with no goal, no digs,
// no places and no swing (eight snapshots, safety task). The 0.4 is a 1-block cell minus the 0.6-wide body. A creeper 2 blocks off behind the wall counts as
// able to hurt us (threat.js: d < 3.5 without a line), so the combat reflex took the keys. Its melee branch strafed left and right every second or so, but
// the swing it stood for was refused (doAttack: no line of sight through the wall), so the strafe moved the bot between the cell's walls and nothing else.
const test = require('node:test')
const assert = require('node:assert')
const { Vec3 } = require('vec3')
const reflex = require('../brain/combat/reflex')
const { mockBot } = require('./mock-bot')

// A stone floor. The bot stands in the cell (0,64,0): walled on four sides at feet and head height with a roof, or in the open. A creeper stands 2 blocks
// south of the bot on the same floor, not fusing. The combat reflex runs on the physics ticks (the test pumps them, as the game does).
function scene({ walled }) {
  const bot = mockBot({ pos: [0.5, 64, 0.5], health: 17.5, food: 17 })
  for (let x = -6; x <= 6; x++) for (let z = -6; z <= 6; z++) bot.setBlock(x, 63, z, 'stone')
  if (walled) {
    for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const y of [64, 65]) bot.setBlock(x, y, z, 'stone')
    bot.setBlock(0, 66, 0, 'stone')
  }
  bot.inventory.slots = []          // no shield, nothing in the off hand
  bot.look = () => {}
  bot.activateItem = () => {}
  bot.deactivateItem = () => {}
  bot._client = { on() {}, removeListener() {}, write() {} }
  bot.entities[9] = { id: 9, name: 'creeper', type: 'hostile', position: new Vec3(0.5, 64, 2.5), height: 1.7, width: 0.6, metadata: [] }
  return bot
}

// the keys the reflex had pressed after each of `ticks` physics ticks
function keysOver(bot, ticks) {
  const seen = []
  for (let i = 0; i < ticks; i++) { bot.emit('physicsTick'); seen.push({ ...bot.controlStates }) }
  return seen
}

test('a creeper behind the wall of a one-block cell: the reflex does not strafe left and right into the walls', () => {
  const bot = scene({ walled: true })
  const combat = reflex.create(bot, { organize: false, yieldIdle: true, idleSprint: false, rngSeed: 7 }, {})
  try {
    const seen = keysOver(bot, 120)
    assert.ok(combat.stats.losSkips > 0, `precondition: a swing at the creeper is refused through the wall (losSkips ${combat.stats.losSkips})`)
    // the strafe is the key that reverses: left and right, one after the other, while the walls hold the bot in its cell
    const pressed = seen.map((k, i) => [i, ['left', 'right'].filter(n => k[n])]).filter(([, ks]) => ks.length)
    assert.deepStrictEqual(pressed.slice(0, 3), [], `strafe keys pressed while no swing can land (first three ticks shown)`)
  } finally { combat.stop() }
})

test('the same creeper in the open, where the swing lands: the reflex still strafes against it', () => {
  const bot = scene({ walled: false })
  const combat = reflex.create(bot, { organize: false, yieldIdle: true, idleSprint: false, rngSeed: 7 }, {})
  try {
    const seen = keysOver(bot, 120)
    assert.ok(bot.actions.some(a => a[0] === 'attack'), 'the swing lands in the open')
    assert.ok(seen.some(k => k.left || k.right), 'strafing against a creeper it can hit is kept')
  } finally { combat.stop() }
})
