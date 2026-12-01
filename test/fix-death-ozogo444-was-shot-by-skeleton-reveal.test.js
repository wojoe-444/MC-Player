// Work order death-ozogo444-was-shot-by-skeleton: a bot that stopped behind cover (the stand-still branch of retreat() in runtime.js) stays put when the
// skeleton walks round and sees it again. That branch stamps L.fleeSetAt on every scan, and the next cover search waits 1000 ms after the last stamp,
// so the bot stood in the archer's sight for up to a second before it went for cover. At 1-3 hp one arrow is death.
// This test: the bot stands behind a wall at 2 hp, the skeleton walks to a spot with a clear line to it, and a flight goal (cover) must follow promptly.
const test = require('node:test')
const assert = require('node:assert')
const { rig, addMob, until, wait, Vec3 } = require('./safety.combat.helpers')
const { seenBy } = require('../brain/safety/reach')

test('behind cover at 2 hp: when the skeleton walks round to see the bot again, the flight goes for cover at once, not a second later', async () => {
  const { bot, sched, rt } = rig({ pos: [-3.5, 64, 0.5], health: 2, config: { holdMaxMs: 60000 } })
  for (let z = -3; z <= 3; z++) { bot.setBlock(-2, 64, z, 'stone'); bot.setBlock(-2, 65, z, 'stone') }   // a two-block wall between the bot and the east
  addMob(bot, 7, 'skeleton', 8.5, 0.5)                                                                     // 12 blocks east, behind the wall
  assert.ok(!seenBy(bot, bot.entities[7], bot.entity.position), 'premise: the wall hides the bot from the skeleton')
  rt.start()
  try {
    assert.ok(await until(() => rt.status().action === 'flee', 3000), 'the scan decides to flee')
    await wait(600)                                                                                         // several scans behind the wall: no walk
    assert.deepStrictEqual(bot.goalLog.map(x => x.g.constructor.name), [], 'premise: it stands still behind the wall')
    bot.entities[7].position = new Vec3(-10.5, 64, 10.5)                                                    // the skeleton walks round: a clear line now
    assert.ok(seenBy(bot, bot.entities[7], bot.entity.position), 'premise: the skeleton sees the bot again')
    assert.ok(await until(() => rt.status().action === 'flee' && bot.goalLog.length > 0, 500),
      `no flight goal within 500 ms of the skeleton seeing the bot again (it stood in its sight): goals ${bot.goalLog.map(x => x.g.constructor.name)}`)
    const g = bot.goalLog[0].g
    assert.ok(g.x !== undefined, `the flight is not a walk to cover: goal ${g.constructor.name}`)
    assert.ok(!seenBy(bot, bot.entities[7], new Vec3(g.x + 0.5, g.y, g.z + 0.5)), `the cover (${g.x},${g.y},${g.z}) is in the skeleton's sight`)
  } finally {
    rt.stop(); delete bot.entities[7]; bot.health = 20
    await until(() => { rt.scan(); return !sched.running }, 3000)
  }
})
