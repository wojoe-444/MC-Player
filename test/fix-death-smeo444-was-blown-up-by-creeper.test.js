// Work order death-smeo444-was-blown-up-by-creeper: the combat reflex's fuse flight (creeper-flee) runs straight away from a fusing creeper
// and never looks at the ground in front. A wall or a one-block ledge in the way stops the sprint, the bot stands in the blast and the
// fuse (1.5 s) ends (17:55Z, underground, and 00:51Z). These tests put a fusing creeper 4 blocks off with the way out blocked and count
// the ticks the bot presses forward into the obstacle, or forward without a jump over the ledge.
const test = require('node:test')
const assert = require('node:assert')
const { Vec3 } = require('vec3')
const { mockBot } = require('./mock-bot')
const reflex = require('../brain/combat/reflex')

function rig(health) {
  const bot = mockBot({ pos: [0.5, 64, 0.5], health })   // block centre, as a real bot stands (on a whole number cos(pi/2) floors one cell off)
  bot.give('stone_sword', 1)
  bot.inventory.slots = []          // no shield: the flight branch, not the shield hold
  bot._client = { on() {}, removeListener() {}, write() {} }
  bot.lookAt = async () => {}
  bot.activateItem = () => {}
  bot.deactivateItem = () => {}
  const metadata = []
  metadata[16] = 1                  // swell_dir 1: the creeper is swelling (fusing)
  bot.entities[7] = { id: 7, name: 'creeper', type: 'hostile', position: new Vec3(4.5, 64, 0.5), height: 1.7, width: 0.6, metadata }
  return bot
}

// the cell one step ahead along the yaw the bot looked at (mineflayer: forward = (-sin yaw, -cos yaw))
function cellAhead(bot, yaw) {
  const p = bot.entity.position
  return { x: Math.floor(p.x - Math.sin(yaw) * 0.9), z: Math.floor(p.z - Math.cos(yaw) * 0.9), y: Math.floor(p.y) }
}

test('a fusing creeper 4 blocks off: the flight does not press forward into a wall behind the bot', () => {
  const bot = rig(2)
  bot.setBlock(-1, 64, 0, 'stone')  // a wall straight behind the bot, two blocks high
  bot.setBlock(-1, 65, 0, 'stone')
  let yaw = null
  bot.look = (y) => { yaw = y }
  const combat = reflex.create(bot, { organize: false }, {})
  try {
    let forward = 0, into = 0
    for (let i = 0; i < 20; i++) {
      bot.emit('physicsTick')
      if (!bot.controlStates.forward || yaw === null) continue
      forward++
      const c = cellAhead(bot, yaw)
      if (bot.blockAt(new Vec3(c.x, c.y, c.z)).boundingBox === 'block' && bot.blockAt(new Vec3(c.x, c.y + 1, c.z)).boundingBox === 'block') into++
    }
    assert.ok(forward > 0, 'the bot never ran from the fusing creeper')
    assert.strictEqual(into, 0, `it pressed forward into the wall on ${into} of ${forward} flight ticks: the run stopped at the wall and the bot stayed in the blast`)
  } finally { combat.stop() }
})

test('a fusing creeper 4 blocks off with a one-block ledge in the way: the flight jumps the ledge', () => {
  const bot = rig(2)
  bot.setBlock(-1, 64, 0, 'stone')  // a one-block step: solid at foot level, open above
  let yaw = null
  bot.look = (y) => { yaw = y }
  const combat = reflex.create(bot, { organize: false }, {})
  try {
    let onLedge = 0, noJump = 0
    for (let i = 0; i < 20; i++) {
      bot.emit('physicsTick')
      if (!bot.controlStates.forward || yaw === null) continue
      const c = cellAhead(bot, yaw)
      if (bot.blockAt(new Vec3(c.x, c.y, c.z)).boundingBox === 'block' && bot.blockAt(new Vec3(c.x, c.y + 1, c.z)).boundingBox !== 'block') {
        onLedge++
        if (!bot.controlStates.jump) noJump++
      }
    }
    assert.ok(onLedge > 0, 'the flight never met the ledge in its way')
    assert.strictEqual(noJump, 0, `it walked into the ledge without a jump on ${noJump} of ${onLedge} ticks and stood still in the blast`)
  } finally { combat.stop() }
})
