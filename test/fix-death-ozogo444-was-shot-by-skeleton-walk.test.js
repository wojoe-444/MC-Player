// Work order death-ozogo444-was-shot-by-skeleton: the flight from an archer walks to a cover spot and keeps that goal until the walk ends. While it walks,
// the skeleton can move round and see that spot (and the bot): the flight kept walking to the stale spot, because the cover search only runs when no goal
// is set (the reveal fix covers the stand-still branch only). At 0-3 hp that walk is the death ("via cover, archer in sight", 10:11, 11:21, 11:54).
// This test: the bot walks to cover at 2 hp, the skeleton moves to a spot that sees that cover and the bot, and a new hidden spot must be chosen at once.
const test = require('node:test')
const assert = require('node:assert')
const { rig, addMob, until, wait, Vec3 } = require('./safety.combat.helpers')
const { seenBy } = require('../brain/safety/reach')

test('walking to cover at 2 hp: when the skeleton moves round to see that cover spot, the flight picks a new hidden spot at once', async () => {
  const { bot, sched, rt } = rig({ pos: [0.5, 64, 0.5], health: 2, config: { holdMaxMs: 60000 } })
  // while it walks the real pathfinder has a goal (runtime.js reads bot.pathfinder.goal); the mock keeps it in _goal
  Object.defineProperty(bot.pathfinder, 'goal', { get: () => bot.pathfinder._goal, configurable: true })
  for (let z = -3; z <= 3; z++) { bot.setBlock(-2, 64, z, 'stone'); bot.setBlock(-2, 65, z, 'stone') }   // a two-block wall between the bot and the east
  addMob(bot, 7, 'skeleton', 8.5, 0.5)                                                                     // 8 blocks east, in the open
  rt.start()
  try {
    assert.ok(await until(() => bot.goalLog.some(x => x.g.x !== undefined), 3000), 'premise: the flight walks to a cover spot')
    const first = bot.goalLog.find(x => x.g.x !== undefined).g
    assert.ok(!seenBy(bot, bot.entities[7], new Vec3(first.x + 0.5, first.y, first.z + 0.5)), 'premise: the first cover spot is hidden from the skeleton')
    const before = bot.goalLog.length
    bot.entities[7].position = new Vec3(-3.5, 64, 12.5)                                                    // the skeleton moves round: it sees the cover spot and the bot
    assert.ok(seenBy(bot, bot.entities[7], new Vec3(first.x + 0.5, first.y, first.z + 0.5)), 'premise: the skeleton now sees the cover spot')
    assert.ok(await until(() => bot.goalLog.length > before, 600),
      `the walk goes on to the cover spot (${first.x},${first.y},${first.z}) that the skeleton can see: no new cover chosen, goals ${bot.goalLog.map(x => x.g.constructor.name)}`)
    const g = bot.goalLog[bot.goalLog.length - 1].g
    assert.ok(g.x !== undefined, `the new flight is not a walk to cover: goal ${g.constructor.name}`)
    assert.ok(!seenBy(bot, bot.entities[7], new Vec3(g.x + 0.5, g.y, g.z + 0.5)), `the new cover (${g.x},${g.y},${g.z}) is in the skeleton's sight`)
  } finally {
    rt.stop(); delete bot.entities[7]; bot.health = 20
    await until(() => { rt.scan(); return !sched.running }, 3000)
  }
})
