// Work order death-ozogo444-was-shot-by-skeleton: at 1-2 hp the flight from a skeleton was "away" (a goal 16 blocks straight out), which keeps the
// bot in the archer's sight; it closes to its range and shoots, and one arrow is death. A flight from an archer must break its line of sight:
// walk to a standable spot it cannot see, and once there, stand still instead of walking back into its sight.
const test = require('node:test')
const assert = require('node:assert')
const { rig, addMob, until, wait, Vec3 } = require('./safety.combat.helpers')
const { visibleFrom } = require('../brain/safety/reach')

// The bot at x 0.5, a skeleton 8 blocks east in the open. A two-block wall across x=-2 (z -3..3) lies between them on the far side from the skeleton.
function scene(pos) {
  const { bot, sched, rt } = rig({ pos, health: 2, config: { holdMaxMs: 60000 } })
  for (let z = -3; z <= 3; z++) { bot.setBlock(-2, 64, z, 'stone'); bot.setBlock(-2, 65, z, 'stone') }
  addMob(bot, 7, 'skeleton', 8.5, 0.5)
  return { bot, sched, rt }
}
const skeletonEye = new Vec3(8.5, 64 + 1.95 * 0.9, 0.5)
const seesFeetAt = (bot, feet) => visibleFrom(bot, { x: skeletonEye.x, y: skeletonEye.y, z: skeletonEye.z }, { position: feet, height: 1.8, width: 0.6 })
async function finish(bot, sched, rt) {
  rt.stop(); delete bot.entities[7]; bot.health = 20
  await until(() => { rt.scan(); return !sched.running }, 3000)
}

test('2 hp, skeleton in sight: the flight walks to a spot behind cover, not straight away in its sight', async () => {
  const { bot, sched, rt } = scene([0.5, 64, 0.5])
  rt.start()
  try {
    assert.ok(await until(() => rt.status().action === 'flee', 3000), 'the scan decides to flee')
    assert.ok(await until(() => bot.goalLog.some(x => x.g.x !== undefined), 2000), `no walk to cover: goals ${bot.goalLog.map(x => x.g.constructor.name)}`)
    const g = bot.goalLog.find(x => x.g.x !== undefined).g
    assert.ok(!seesFeetAt(bot, new Vec3(g.x + 0.5, g.y, g.z + 0.5)), `the spot (${g.x},${g.y},${g.z}) is in the skeleton's sight`)
  } finally { await finish(bot, sched, rt) }
})

test('2 hp, already behind the cover: the bot stands still and is not walked back into the skeleton\'s sight', async () => {
  const { bot, sched, rt } = scene([-3.5, 64, 0.5])
  assert.ok(!seesFeetAt(bot, bot.entity.position), 'the skeleton cannot see the bot here')
  rt.start()
  try {
    assert.ok(await until(() => rt.status().action === 'flee', 3000), 'the scan decides to flee')
    await wait(1500)
    assert.deepStrictEqual(bot.goalLog.map(x => x.g.constructor.name), [], `walked out of cover: goals ${bot.goalLog.map(x => x.g.constructor.name)}`)
  } finally { await finish(bot, sched, rt) }
})
