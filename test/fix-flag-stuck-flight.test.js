// Work order flag-stuck (flight, reopened after #434): "pathfinder/controls active 100% of 20 s but did not leave a 0.4-block spot", task safety.
// A low-health flight from a zombie walks into a wall. The stuck monitor (brain/nav/stuck.js) escalates for about 15 s and then gives up: it clears the
// walk's goal. Nothing told the flight, so retreat (brain/safety/runtime.js) set the same goal from the same spot again about a second later (no goal and
// the last set over 1 s ago). Each cycle is a stall at the same spot with the pathfinder active, so the stall flag fires again and again.
// Expected: a flight the monitor gave up on from a spot is not set again from that spot until the bot has moved 2 blocks away.
// The test runs the real StuckMonitor and the real safety runtime. The bot does not move: its pathfinder keeps the goal, the forward key is down, as
// against a wall. The clock the runtime reads moves 50 ms with each physics tick, so the monitor's 15 s takes a fraction of a second of real time.
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const { Vec3 } = require('vec3')
const { StuckMonitor, Penalties } = require('../brain/nav/stuck')
const install = require('../brain/safety/runtime')
const { createReflexes } = require('../brain/reflexes')
const { Scheduler, PRIORITY } = require('../brain/scheduler')
const safehand = require('../brain/safehand')
const { mockBot } = require('./mock-bot')

const T0 = 1_700_000_000_000
const wait = (ms) => new Promise(r => setTimeout(r, ms))
async function until(fn, ms = 4000) { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await wait(10) } return fn() }

function rig({ health = 4 }) {
  const reflexes = createReflexes()
  const bot = mockBot({ pos: [0, 64, 0], health, food: 20 })
  let goal = null
  bot.pathfinder = {
    get goal() { return goal },
    setGoal(g) { goal = g || null },
    isMoving() { return !!goal },
    setMovements() {}, movements: { maxDropDown: 4 }
  }
  Object.defineProperty(bot, 'controlState', { get: () => bot.controlStates })
  bot.give('stone_sword', 1)
  for (let x = -40; x <= 40; x++) for (let z = -40; z <= 40; z++) bot.setBlock(x, 63, z, 'stone')
  bot.dig = bot.placeBlock = () => { throw new Error('safety module must never dig or place') }
  bot.look = () => {}
  bot.activateItem = () => {}
  bot.deactivateItem = () => {}
  bot._client = { on() {}, removeListener() {}, write() {} }
  bot.inventory.slots = []
  bot._reflexes = reflexes
  let clock = T0
  const now = () => clock
  const monitor = new StuckMonitor({ bot, penalties: new Penalties() }).attach()
  // one physics tick: 50 ms of game time; the walk presses forward while the pathfinder has a goal, as it does
  const tick = () => { clock += 50; if (goal) bot.setControlState('forward', true); bot.emit('physicsTick') }
  const sched = new Scheduler({ graceMs: 100 })
  const FAST = { calmMs: 150, scanMs: 25, eatGapMs: 0, holdMaxMs: 400, holdCooldownMs: 100000, pathFilter: false }
  const rt = install({ bot, say: () => {}, goals: bot.goals, scheduler: sched, PRIORITY, safehand: safehand({ bot }), slog: () => {}, config: FAST, reflexes, now })
  rt.setMode('fight')
  // the pathfinder reaches a goal: it emits goal_reached and drops the goal itself
  const reachGoal = () => { const g = goal; goal = null; bot.emit('goal_reached', g) }
  const addZombie = () => { bot.entities[7] = { id: 7, name: 'zombie', type: 'hostile', position: new Vec3(6, 64, 0), height: 1.95, width: 0.6, metadata: [] } }
  // the flight task ends once the clock says the flight has been quiet for a while: the fake clock must move on when the test is over
  return { bot, sched, rt, monitor, tick, reachGoal, addZombie, advance: (ms) => { clock += ms }, stop: () => { clock += 60000; rt.stop(); delete bot.entities[7]; monitor.detach() } }
}

// walk into the wall until the stuck monitor gives up on the flight walk
async function walkUntilGiveUp(r) {
  for (let i = 0; i < 1000 && r.monitor.stats.failed === 0; i++) { r.tick(); await wait(2) }
  return r.monitor.stats.failed
}

test('a flight walk the stuck monitor gave up on is not set again from the same spot', async () => {
  const r = rig({ health: 4 })
  const { bot, sched, rt } = r
  r.addZombie()
  rt.start()
  try {
    assert.ok(await until(() => rt.status().action === 'flee' && !!bot.pathfinder.goal), 'the scan decides to flee and the flight walk is set')
    assert.ok(await walkUntilGiveUp(r) >= 1, 'the stuck monitor gives up on the walk into the wall')
    assert.strictEqual(bot.pathfinder.goal, null, 'the give-up drops the walk')
    await wait(800)                                                    // the safety task looks at the flight every 250 ms
    assert.strictEqual(bot.pathfinder.goal, null, 'the flight set the same walk again from the same spot after the give-up: the bot is pushed into the same wall again')
  } finally { r.stop(); await until(() => !sched.running, 3000) }
})

test('after the monitor gave up, a flight is set again once the bot has moved 2 blocks away from that spot', async () => {
  const r = rig({ health: 4 })
  const { bot, sched, rt } = r
  r.addZombie()
  rt.start()
  try {
    assert.ok(await until(() => rt.status().action === 'flee' && !!bot.pathfinder.goal), 'the scan decides to flee and the flight walk is set')
    assert.ok(await walkUntilGiveUp(r) >= 1, 'the stuck monitor gives up on the walk into the wall')
    bot.entity.position = new Vec3(-3, 64, 0)                          // the bot gets clear of the spot (another module moved it, or the wall gave way), away from the zombie
    assert.ok(await until(() => rt.status().action === 'flee', 2000), 'the scan still decides to flee')
    assert.ok(await until(() => !!bot.pathfinder.goal, 3000), 'the flight is set again from the new spot')
  } finally { r.stop(); await until(() => !sched.running, 3000) }
})

test('a flight walk that reached its goal is set again from the same spot as before: only a give-up holds it', async () => {
  const r = rig({ health: 4 })
  const { bot, sched, rt } = r
  r.addZombie()
  rt.start()
  try {
    assert.ok(await until(() => rt.status().action === 'flee' && !!bot.pathfinder.goal), 'the scan decides to flee and the flight walk is set')
    r.advance(10000)                                                   // the walk has run for 10 s, the bot stays where it started
    r.reachGoal()                                                      // ... and the pathfinder reports it reached its goal
    assert.ok(await until(() => !!bot.pathfinder.goal, 3000), 'a walk that was reached is not held: the flight is set again')
  } finally { r.stop(); await until(() => !sched.running, 3000) }
})
