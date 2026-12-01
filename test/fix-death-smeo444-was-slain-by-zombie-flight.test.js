// Work order death-smeo444-was-slain-by-zombie: the flee step runs at 0-4 hp with a zombie close and sets a pathfinder goal for the flight, but the
// always-on combat reflex writes the movement keys on every physics tick, after the pathfinder. Below its own retreat window it walked the bot up
// to the zombie (approach) and strafed it, so the flight never got the body. A low-health flight from a melee mob now takes the `body` lease
// (taxonomy: walk controls and the pathfinder goal), and the reflex yields the body to it, as it already does for breath.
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

function rig({ health, reflexes }) {
  const bot = mockBot({ pos: [0, 64, 0], health, food: 20 })
  bot.give('stone_sword', 1)
  for (let x = -40; x <= 40; x++) for (let z = -40; z <= 40; z++) bot.setBlock(x, 63, z, 'stone')
  bot.dig = bot.placeBlock = () => { throw new Error('safety module must never dig or place') }
  bot.look = () => {}
  bot.activateItem = () => {}
  bot.deactivateItem = () => {}
  bot._client = { on() {}, removeListener() {}, write() {} }
  bot.inventory.slots = []
  bot._reflexes = reflexes
  const sched = new Scheduler({ graceMs: 100 })
  const rt = install({ bot, say: () => {}, goals: bot.goals, scheduler: sched, PRIORITY, safehand: safehand({ bot }), slog: () => {}, config: FAST, reflexes })
  rt.setMode('fight')
  return { bot, sched, rt }
}
const addZombie = (bot, x, z = 0) => { bot.entities[7] = { id: 7, name: 'zombie', type: 'hostile', position: new Vec3(x, 64, z), height: 1.95, width: 0.6, metadata: [] } }
// counts the forward keys the combat reflex writes while the physics ticks run
function countWalks(bot, ticks) {
  let walks = 0
  const set = bot.setControlState
  bot.setControlState = (k, v) => { if (k === 'forward' && v) walks++; set(k, v) }
  for (let i = 0; i < ticks; i++) bot.emit('physicsTick')
  bot.setControlState = set
  return walks
}

test('at 4/20 with a zombie 6 blocks off, the combat reflex does not walk the bot toward it while the flight runs', async () => {
  const reflexes = createReflexes()
  const { bot, sched, rt } = rig({ health: 4, reflexes })
  addZombie(bot, 6)
  const combat = reflex.create(bot, { organize: false }, {})
  rt.start()
  try {
    assert.ok(await until(() => rt.status().action === 'flee', 3000), 'the scan decides to flee')
    await wait(300)                                              // the flight task is running
    const walks = countWalks(bot, 60)
    assert.strictEqual(walks, 0, `the combat reflex wrote the forward key on ${walks} of 60 ticks during the flight (it moved the bot over the flight)`)
  } finally {
    combat.stop(); rt.stop(); delete bot.entities[7]
    await until(() => !sched.running, 3000)
  }
})

test('the flight from a melee mob at low health holds the body lease while it runs, and gives it back when it is over', async () => {
  const reflexes = createReflexes()
  const { bot, sched, rt } = rig({ health: 4, reflexes })
  addZombie(bot, 6)
  rt.start()
  try {
    assert.ok(await until(() => rt.status().action === 'flee', 3000), 'the scan decides to flee')
    assert.ok(await until(() => reflexes.holder('body') === 'safety', 1000), 'the flight takes the body lease')
    delete bot.entities[7]
    assert.ok(await until(() => reflexes.holder('body') === null, 3000), 'the body lease is released once the flight is over')
  } finally {
    rt.stop(); await until(() => !sched.running, 3000)
  }
})

test('at full health the combat reflex still closes on a zombie, and no flight takes the body', async () => {
  const reflexes = createReflexes()
  const { bot, sched, rt } = rig({ health: 20, reflexes })
  addZombie(bot, 6)
  const combat = reflex.create(bot, { organize: false }, {})
  rt.start()
  try {
    const walks = countWalks(bot, 60)
    assert.ok(walks > 0, 'a healthy bot closes on a zombie to fight it')
    assert.notStrictEqual(reflexes.holder('body'), 'safety', 'no flight at full health')
  } finally {
    combat.stop(); rt.stop(); delete bot.entities[7]
    await until(() => !sched.running, 3000)
  }
})

test('a flight from a zombie with a creeper close by does not take the body: the creeper fuse handling stays in the reflex', async () => {
  const reflexes = createReflexes()
  const { bot, sched, rt } = rig({ health: 4, reflexes })
  addZombie(bot, 3)
  bot.entities[8] = { id: 8, name: 'creeper', type: 'hostile', position: new Vec3(0, 64, 6), height: 1.7, width: 0.6, metadata: [] }
  rt.start()
  try {
    assert.ok(await until(() => rt.status().action === 'flee', 3000), 'the scan decides to flee')
    await wait(300)
    assert.notStrictEqual(reflexes.holder('body'), 'safety', 'the flight does not take the body while a creeper is close')
  } finally {
    rt.stop(); delete bot.entities[7]; delete bot.entities[8]
    await until(() => !sched.running, 3000)
  }
})

test('during the flight the melee-in-reach flag that entomb and placing read stays current: a zombie at arm\'s length is in reach', async () => {
  const reflexes = createReflexes()
  const { bot, sched, rt } = rig({ health: 4, reflexes })
  addZombie(bot, 2)
  const combat = reflex.create(bot, { organize: false }, {})
  rt.start()
  try {
    assert.ok(await until(() => rt.status().action === 'flee', 3000), 'the scan decides to flee')
    await wait(300)
    for (let i = 0; i < 5; i++) { bot.emit('physicsTick'); await wait(20) }
    assert.strictEqual(bot._meleeClose, true, 'the combat reflex keeps the melee-in-reach flag while the flight holds the body')
    assert.ok(Date.now() - bot._meleeCloseAt < 500, 'the flag is fresh')
  } finally {
    combat.stop(); rt.stop(); delete bot.entities[7]
    await until(() => !sched.running, 3000)
  }
})

test('cornered at low health with a sword, the last stand is not a flight: the flight does not take the body', async () => {
  const reflexes = createReflexes()
  const { bot, sched, rt } = rig({ health: 4, reflexes })
  addZombie(bot, 2)
  // three hits in the last few seconds with the zombie at arm's length: assess calls it cornered and the bot fights
  for (let i = 0; i < 3; i++) bot.emit('entityHurt', bot.entity)
  const combat = reflex.create(bot, { organize: false }, {})
  rt.start()
  try {
    assert.ok(await until(() => rt.status().reason === 'cornered, last stand', 3000), 'the scan calls it a last stand')
    assert.notStrictEqual(reflexes.holder('body'), 'safety', 'the last stand does not hold the body for a flight')
  } finally {
    combat.stop(); rt.stop(); delete bot.entities[7]
    await until(() => !sched.running, 3000)
  }
})
