// Work order death-smeo444-was-shot-by-skeleton: flee steps at 1-5 hp end with the bot standing in skeleton fire. retreat() in runtime.js sets the
// flight goal (inverted follow, 16 blocks) once for a key and only sets it again for an urgent flight. A low-health flight is not urgent, so once
// the pathfinder has no goal left (the bot is 16 blocks out) nothing moves the bot again, and the skeleton that walks back into range finds it
// standing still. This test: the goal ends with the skeleton still out of reach, the skeleton comes back into flee range, the flight must be set again.
const test = require('node:test')
const assert = require('node:assert')
const { rig, addMob, until, wait, Vec3 } = require('./safety.combat.helpers')

test('low-health flight whose goal has ended is set again when the skeleton comes back into range', async () => {
  const { bot, sched, rt } = rig({ health: 4, config: { holdMaxMs: 60000 } })     // hold as long as the real bot (2 min), not the test's 400 ms
  addMob(bot, 7, 'skeleton', 10, 0)                                             // 10 blocks east: a flight from the archer
  const flights = () => bot.goalLog.filter(g => g.kind === 'away').length
  rt.start()
  try {
    assert.ok(await until(() => rt.status().action === 'flee', 3000), 'the scan decides to flee')
    assert.strictEqual(flights(), 1, 'one flight goal to start with')
    // the walk ends 16.5 blocks from the skeleton: the pathfinder has no goal left and the bot is standing there
    bot.entity.position = new Vec3(-6.5, 64, 0.5)
    bot.pathfinder._goal = null
    await wait(1500)
    // the skeleton walks back to 5.5 blocks: the bot is still in flee range while the flight is still on
    bot.entities[7].position = new Vec3(-1.5, 64, 0.5)
    assert.ok(await until(() => flights() >= 2, 2000), `the flight was not set again: goals ${bot.goalLog.map(g => g.kind)}`)
  } finally {
    rt.stop()
    delete bot.entities[7]
    bot.health = 20                                                              // recovered: the hold ends and the safety task stops
    await until(() => { rt.scan(); return !sched.running }, 3000)
  }
})
