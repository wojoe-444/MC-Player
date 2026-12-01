// Work order death-smeo444-was-shot-by-skeleton: the flight from a skeleton at 1-4 hp decides cover from the NEAREST archer only (runtime.js retreat). When the
// nearest one cannot see the bot, the flight stands still "via cover", but a second skeleton a few blocks further off can still shoot it, and nothing
// moves the bot out of that second skeleton's sight. The death record's "archer in sight" already checks every archer.
// This test: skeleton A is the nearest and is hidden behind a wall, skeleton B is 9 blocks south and sees the bot past a block to the east. The flight
// must not stand still in B's sight: it must walk to a cover spot that B cannot see.
const test = require('node:test')
const assert = require('node:assert')
const { rig, addMob, until, wait, Vec3 } = require('./safety.combat.helpers')
const { seenBy } = require('../brain/safety/reach')

test('2 hp: the nearest skeleton cannot see the bot but a second one can: the flight does not stand still in its sight', async () => {
  const { bot, sched, rt } = rig({ pos: [0.5, 64, 0.5], health: 2, config: { holdMaxMs: 60000 } })
  // a two-block wall at x=-2 (z -3..3) hides the bot from the skeleton at x=-3.5 (the nearest, 4 blocks off)
  for (let z = -3; z <= 3; z++) { bot.setBlock(-2, 64, z, 'stone'); bot.setBlock(-2, 65, z, 'stone') }
  // a two-block pillar east of the bot: it does not block B's sight of the bot, but it hides the spot just north of it (1.5, -0.5) from B
  bot.setBlock(1, 64, 0, 'stone'); bot.setBlock(1, 65, 0, 'stone')
  addMob(bot, 7, 'skeleton', -3.5, 0.5)                    // A: nearest, behind the wall
  addMob(bot, 8, 'skeleton', 0.5, 9.5)                     // B: 9 blocks south, sees the bot
  assert.ok(!seenBy(bot, bot.entities[7], bot.entity.position), 'premise: the nearest skeleton cannot see the bot')
  assert.ok(seenBy(bot, bot.entities[8], bot.entity.position), 'premise: the second skeleton can see the bot')
  rt.start()
  try {
    assert.ok(await until(() => rt.status().action === 'flee', 3000), 'the scan decides to flee')
    await wait(1500)
    assert.ok(bot.goalLog.length > 0, 'the bot stood still in the second skeleton\'s sight: no flight goal was set')
    const cover = bot.goalLog.find(x => x.g.x !== undefined)
    assert.ok(cover, `no walk to cover: goals ${bot.goalLog.map(x => x.g.constructor.name)}`)
    assert.ok(!seenBy(bot, bot.entities[8], new Vec3(cover.g.x + 0.5, cover.g.y, cover.g.z + 0.5)), `the cover spot (${cover.g.x},${cover.g.y},${cover.g.z}) is in the second skeleton's sight`)
  } finally {
    rt.stop(); delete bot.entities[7]; delete bot.entities[8]; bot.health = 20
    await until(() => { rt.scan(); return !sched.running }, 3000)
  }
})
