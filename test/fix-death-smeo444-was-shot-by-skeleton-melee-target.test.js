// Work order death-smeo444-was-shot-by-skeleton: a low-health flight from a MELEE mob (the nearest one: zombie, zombie_villager, spider) with a skeleton
// in sight went straight away: runtime.js retreat() decided "archer" from the flight target alone (PROFILES[e.name].kind === 'ranged'), so no cover was
// looked for and the run stayed in the skeleton's sight (journal 02:18: "flee zombie_villager (health 1/20) via away, archer in sight"; 02:54 and 00:53
// the same shape). The first test: a zombie_villager 3 blocks north (nearest), a skeleton 7 blocks west in the open, a wall east of the bot.
// The flight must walk to the cover behind the wall, out of the skeleton's sight. The other two guard what must not change: a zombie chase with no
// archer in sight keeps running away (no stand still), and a cover spot nearer to the zombie than the bot is now is not used.
const test = require('node:test')
const assert = require('node:assert')
const { rig, addMob, until, Vec3 } = require('./safety.combat.helpers')
const { seenBy } = require('../brain/safety/reach')

test('4 hp, a zombie_villager is the nearest mob and a skeleton in the open sees the bot: the flight walks to cover from the skeleton, not straight away in its sight', async () => {
  const { bot, sched, rt } = rig({ pos: [0.5, 64, 0.5], health: 4, config: { holdMaxMs: 60000 } })
  for (let z = -3; z <= 3; z++) { bot.setBlock(1, 64, z, 'stone'); bot.setBlock(1, 65, z, 'stone') }   // a wall east of the bot: the cells behind it are hidden from the skeleton
  addMob(bot, 7, 'skeleton', -6.5, 0.5)                    // 7 blocks west, in the open: it sees the bot
  addMob(bot, 8, 'zombie_villager', 0.5, -2.5)              // 3 blocks north: the nearest mob, so the flight target is a melee mob
  assert.ok(seenBy(bot, bot.entities[7], bot.entity.position), 'premise: the skeleton sees the bot')
  assert.ok(!seenBy(bot, bot.entities[7], new Vec3(2.5, 64, 0.5)), 'premise: (2,64,0) is hidden from the skeleton')
  rt.start()
  try {
    assert.ok(await until(() => rt.status().action === 'flee', 3000), 'the scan decides to flee')
    assert.ok(await until(() => bot.goalLog.some(x => x.g.x !== undefined), 3000), `no walk to a cover spot: goals ${bot.goalLog.map(x => x.kind)}`)
    const cover = bot.goalLog.find(x => x.g.x !== undefined).g
    const spot = new Vec3(cover.x + 0.5, cover.y, cover.z + 0.5)
    assert.ok(!seenBy(bot, bot.entities[7], spot), `the cover spot (${cover.x},${cover.y},${cover.z}) is in the sight of the skeleton`)
  } finally {
    rt.stop(); delete bot.entities[7]; delete bot.entities[8]; bot.health = 20
    await until(() => { rt.scan(); return !sched.running }, 3000)
  }
})

test('4 hp, a zombie_villager 3 blocks north and a skeleton hidden behind a wall: the flight still runs away from the zombie, it does not stand still', async () => {
  const { bot, sched, rt } = rig({ pos: [0.5, 64, 0.5], health: 4, config: { holdMaxMs: 60000 } })
  for (let z = -5; z <= 5; z++) { bot.setBlock(-2, 64, z, 'stone'); bot.setBlock(-2, 65, z, 'stone') }   // a wall west of the bot: the skeleton cannot see it
  addMob(bot, 7, 'skeleton', -6.5, 0.5)
  addMob(bot, 8, 'zombie_villager', 0.5, -2.5)
  assert.ok(!seenBy(bot, bot.entities[7], bot.entity.position), 'premise: the skeleton cannot see the bot')
  rt.start()
  try {
    assert.ok(await until(() => rt.status().action === 'flee', 3000), 'the scan decides to flee')
    assert.ok(await until(() => bot.goalLog.length > 0, 3000), 'no flight goal: the bot stood still beside a zombie')
    assert.strictEqual(bot.goalLog[0].kind, 'away', `first goal ${bot.goalLog[0].kind} is not a run away from the zombie`)
  } finally {
    rt.stop(); delete bot.entities[7]; delete bot.entities[8]; bot.health = 20
    await until(() => { rt.scan(); return !sched.running }, 3000)
  }
})

test('4 hp, a zombie_villager 3 blocks east, a skeleton in the open: the cover walk goes only to a spot no nearer to the zombie than the bot is now', async () => {
  const { bot, sched, rt } = rig({ pos: [0.5, 64, 0.5], health: 4, config: { holdMaxMs: 60000 } })
  for (let z = -3; z <= 3; z++) { bot.setBlock(1, 64, z, 'stone'); bot.setBlock(1, 65, z, 'stone') }   // the wall is between the bot and the zombie
  addMob(bot, 7, 'skeleton', -6.5, 0.5)
  addMob(bot, 8, 'zombie_villager', 3.5, 0.5)               // 3 blocks east, beyond the wall: the cells right behind the wall are 1-2 blocks from it
  assert.ok(seenBy(bot, bot.entities[7], bot.entity.position), 'premise: the skeleton sees the bot')
  rt.start()
  try {
    assert.ok(await until(() => rt.status().action === 'flee', 3000), 'the scan decides to flee')
    assert.ok(await until(() => bot.goalLog.some(x => x.g.x !== undefined), 3000), `no walk to a cover spot: goals ${bot.goalLog.map(x => x.kind)}`)
    const cover = bot.goalLog.find(x => x.g.x !== undefined).g
    const spot = new Vec3(cover.x + 0.5, cover.y, cover.z + 0.5)
    const nearer = Math.hypot(spot.x - 3.5, spot.z - 0.5) < 3 - 1e-6
    assert.ok(!nearer, `the cover spot (${cover.x},${cover.y},${cover.z}) is nearer to the zombie than the bot is now (3.0 blocks)`)
    assert.ok(!seenBy(bot, bot.entities[7], spot), `the cover spot (${cover.x},${cover.y},${cover.z}) is in the sight of the skeleton`)
  } finally {
    rt.stop(); delete bot.entities[7]; delete bot.entities[8]; bot.health = 20
    await until(() => { rt.scan(); return !sched.running }, 3000)
  }
})
