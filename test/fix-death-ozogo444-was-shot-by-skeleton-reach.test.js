// Work order death-ozogo444-was-shot-by-skeleton: the cover choice tests that a spot is out of the archer's sight, but not that the bot can walk to it.
// The nearest hidden spot can be one the pathfinder has no walk to. It then drops its goal (noPath), and the flight waits out its 1 s re-search
// throttle standing in the sight and picks the same spot again. At 0-3 hp that is the death "flee skeleton via cover, archer in sight".
// This test: a pocket beside the bot is hidden from the skeleton and is the nearest hidden spot, and the pathfinder has no walk to it. The cover
// the flight walks to must be one it can reach.
const test = require('node:test')
const assert = require('node:assert')
const { rig, addMob, until, Vec3 } = require('./safety.combat.helpers')
const { visibleFrom } = require('../brain/safety/reach')

const POCKET = { x: 0, y: 64, z: -1 }
const skeletonEye = new Vec3(8.5, 64 + 1.95 * 0.9, 0.5)
const seesFeetAt = (bot, feet) => visibleFrom(bot, { x: skeletonEye.x, y: skeletonEye.y, z: skeletonEye.z }, { position: feet, height: 1.8, width: 0.6 })

test('2 hp, skeleton in sight: the flight walks to the nearest hidden spot the pathfinder can reach, not to one it cannot', async () => {
  const { bot, sched, rt } = rig({ pos: [0.5, 64, 0.5], health: 2, config: { holdMaxMs: 60000 } })
  for (let z = -3; z <= 3; z++) { bot.setBlock(-2, 64, z, 'stone'); bot.setBlock(-2, 65, z, 'stone') }   // a wall to the west, as in the other flight tests
  bot.setBlock(1, 64, -1, 'stone'); bot.setBlock(1, 65, -1, 'stone')                                    // a pocket at (0,64,-1): hidden from the skeleton
  addMob(bot, 7, 'skeleton', 8.5, 0.5)                                                                  // 8 blocks east, in the open
  // the pathfinder: no walk to the pocket (noPath), every other spot walks. reach.pathTo reads movements and getPathFromTo.
  bot.pathfinder.movements = {}
  bot.pathfinder.getPathFromTo = function* (mv, from, goal) {
    const noWalk = goal.x === POCKET.x && goal.y === POCKET.y && goal.z === POCKET.z
    yield { result: { status: noWalk ? 'noPath' : 'success', path: [] } }
  }
  rt.start()
  try {
    assert.ok(!seesFeetAt(bot, new Vec3(POCKET.x + 0.5, POCKET.y, POCKET.z + 0.5)), 'premise: the pocket is hidden from the skeleton')
    assert.ok(await until(() => bot.goalLog.some(x => x.g.x !== undefined), 3000), 'premise: the flight walks to a cover spot')
    const g = bot.goalLog.find(x => x.g.x !== undefined).g
    assert.ok(!(g.x === POCKET.x && g.y === POCKET.y && g.z === POCKET.z),
      `the flight walks to the pocket (${g.x},${g.y},${g.z}) that the pathfinder cannot reach: it stands in the sight until the goal is dropped and picks it again`)
    assert.ok(!seesFeetAt(bot, new Vec3(g.x + 0.5, g.y, g.z + 0.5)), `the cover (${g.x},${g.y},${g.z}) is in the skeleton's sight`)
  } finally {
    rt.stop(); delete bot.entities[7]; bot.health = 20
    await until(() => { rt.scan(); return !sched.running }, 3000)
  }
})
