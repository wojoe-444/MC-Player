// Work order death-smeo444-was-shot-by-skeleton: the cover a low-health flight walks to is checked only against the archers that see the bot's
// CURRENT spot (runtime.js retreat -> findHiddenSpot(bot, seers)). A second skeleton that cannot see the bot here but can see the cover spot
// shoots the bot once it is there, and the flight never checked that spot against it.
// This test: skeleton A (4 blocks west) sees the bot. Skeleton B (9 blocks north) does not: a pillar between them hides the bot. The nearest spot hidden
// from A is (1,-1), and B sees it. The flight must walk to a spot that neither A nor B can see: (1,1) here.
const test = require('node:test')
const assert = require('node:assert')
const { rig, addMob, until, Vec3 } = require('./safety.combat.helpers')
const { seenBy } = require('../brain/safety/reach')

test('2 hp: the flight walks to a spot no skeleton in range can see, not only one out of the sight of the skeleton that sees the bot now', async () => {
  const { bot, sched, rt } = rig({ pos: [0.5, 64, 0.5], health: 2, config: { holdMaxMs: 60000 } })
  bot.setBlock(0, 64, -1, 'stone'); bot.setBlock(0, 65, -1, 'stone')     // north of the bot: hides the bot from B, and (1,-1) from A
  bot.setBlock(1, 64, 0, 'stone'); bot.setBlock(1, 65, 0, 'stone')       // east of the bot: hides (1,1) from B
  bot.setBlock(0, 64, 1, 'stone'); bot.setBlock(0, 65, 1, 'stone')       // south of the bot: hides (1,1) from A
  addMob(bot, 7, 'skeleton', -3.5, 0.5)                                  // A: 4 blocks west, sees the bot
  addMob(bot, 8, 'skeleton', 0.5, -9.5)                                  // B: 9 blocks north, behind the pillar
  assert.ok(seenBy(bot, bot.entities[7], bot.entity.position), 'premise: A sees the bot')
  assert.ok(!seenBy(bot, bot.entities[8], bot.entity.position), 'premise: B does not see the bot')
  assert.ok(!seenBy(bot, bot.entities[7], new Vec3(1.5, 64, -0.5)), 'premise: (1,-1) is hidden from A')
  assert.ok(seenBy(bot, bot.entities[8], new Vec3(1.5, 64, -0.5)), 'premise: (1,-1) is in the sight of B')
  rt.start()
  try {
    assert.ok(await until(() => rt.status().action === 'flee', 3000), 'the scan decides to flee')
    assert.ok(await until(() => bot.goalLog.some(x => x.g.x !== undefined), 3000), `no walk to a cover spot: goals ${bot.goalLog.map(x => x.g.constructor.name)}`)
    const cover = bot.goalLog.find(x => x.g.x !== undefined).g
    const spot = new Vec3(cover.x + 0.5, cover.y, cover.z + 0.5)
    assert.ok(!seenBy(bot, bot.entities[8], spot), `the cover spot (${cover.x},${cover.y},${cover.z}) is in the sight of the skeleton that cannot see the bot here`)
    assert.ok(!seenBy(bot, bot.entities[7], spot), `the cover spot (${cover.x},${cover.y},${cover.z}) is in the sight of the skeleton that sees the bot here`)
  } finally {
    rt.stop(); delete bot.entities[7]; delete bot.entities[8]; bot.health = 20
    await until(() => { rt.scan(); return !sched.running }, 3000)
  }
})
