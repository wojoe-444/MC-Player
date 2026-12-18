// Work order death-ozogo444-was-slain-by-zombie. The combat reflex raises its off-hand shield for a skeleton's arrows (approach branch: skelGuard).
// When the safety flight takes the `body` lease the reflex yields every tick and never lowers the shield it raised, and the flight does not lower
// it either (only a bow draw does). A raised shield cuts the walking speed to 20 % (the physics model in test/combat-reflex.physics.test.js), so a
// flight from a zombie with a skeleton in sight walks at a fifth of its speed. The reflex lowers the shield itself below its archer line (10 hp,
// yield-archer), so the window is between that line and the flight line the deaths tuned up (11 hp after three melee deaths).
// This test puts the bot in that window: a skeleton in sight at full health (the shield goes up), then 10.5 hp with a zombie six blocks off.
const test = require('node:test')
const assert = require('node:assert')
const { Vec3 } = require('vec3')
const { createReflexes } = require('../brain/reflexes')
const install = require('../brain/safety/runtime')
const { Scheduler, PRIORITY } = require('../brain/scheduler')
const safehand = require('../brain/safehand')
const reflex = require('../brain/combat/reflex')
const { mockBot } = require('./mock-bot')
const wait = (ms) => new Promise(r => setTimeout(r, ms))
const FAST = { calmMs: 150, scanMs: 25, eatGapMs: 0, holdMaxMs: 400, holdCooldownMs: 100000, pathFilter: false }
async function until(fn, ms = 3000) { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await wait(15) } return fn() }

function rig({ health, reflexes, config = {} }) {
  const bot = mockBot({ pos: [0, 64, 0], health, food: 20 })
  bot.give('stone_sword', 1)
  for (let x = -40; x <= 40; x++) for (let z = -40; z <= 40; z++) bot.setBlock(x, 63, z, 'stone')
  bot.dig = bot.placeBlock = () => { throw new Error('safety module must never dig or place') }
  bot.look = () => {}
  bot.activateItem = (offHand) => bot.actions.push(['activateItem', offHand === true])
  bot.deactivateItem = () => bot.actions.push(['deactivateItem'])
  bot._client = { on() {}, removeListener() {}, write() {} }
  bot.inventory.slots = []
  bot.inventory.slots[45] = { name: 'shield', count: 1 }        // the off-hand shield the reflex raises against arrows
  bot._reflexes = reflexes
  const sched = new Scheduler({ graceMs: 100 })
  const rt = install({ bot, say: () => {}, goals: bot.goals, scheduler: sched, PRIORITY, safehand: safehand({ bot }), slog: () => {}, config: { ...FAST, ...config }, reflexes })
  rt.setMode('fight')
  return { bot, sched, rt }
}

test('a flight from a zombie with a skeleton in sight takes the body and lowers the shield the reflex raised: the flight is not run at 20 % speed', async () => {
  const reflexes = createReflexes()
  const { bot, sched, rt } = rig({ health: 20, reflexes, config: { minFightHealth: 11 } })   // the flight line after three melee deaths (safety-tuning)
  bot.entities[9] = { id: 9, name: 'skeleton', type: 'hostile', position: new Vec3(10, 64, 0), height: 1.99, width: 0.6, metadata: [] }
  const combat = reflex.create(bot, { organize: false }, {})
  try {
    for (let i = 0; i < 5; i++) bot.emit('physicsTick')          // in sight of a skeleton at full health: the reflex raises the shield for its arrows
    assert.ok(bot.actions.some(a => a[0] === 'activateItem' && a[1] === true), 'precondition: the reflex raised the off-hand shield for the skeleton')
    bot.health = 10.5                                            // under the flight line (11), above the reflex's archer line (10) and its own retreat (6)
    bot.entities[7] = { id: 7, name: 'zombie', type: 'hostile', position: new Vec3(6, 64, 0), height: 1.95, width: 0.6, metadata: [] }
    rt.start()
    // ticks run while nobody holds the body yet; once the flight holds it, no further tick runs before the check
    assert.ok(await until(() => { if (reflexes.holder('body') === 'safety') return true; bot.emit('physicsTick'); return false }, 3000), 'the flight takes the body')
    assert.ok(!bot.actions.some(a => a[0] === 'deactivateItem'), 'precondition: the shield is still up when the flight takes the body')
    const lowered = await until(() => { bot.emit('physicsTick'); return bot.actions.some(a => a[0] === 'deactivateItem') }, 1000)
    assert.ok(lowered, `the shield stays up through the flight, so the bot walks at 20 % speed: ${JSON.stringify(bot.actions.slice(-5))}`)
  } finally {
    combat.stop(); rt.stop(); delete bot.entities[7]; delete bot.entities[9]; bot.health = 20
    await until(() => !sched.running, 3000)
  }
})
