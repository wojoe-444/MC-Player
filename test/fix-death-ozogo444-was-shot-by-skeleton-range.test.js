// Work order death-ozogo444-was-shot-by-skeleton: the bot is shot dead at 1-2 hp by a skeleton it is fleeing from, with no flight in place.
// assess.js counts an archer as a threat only within rangedRange (14 blocks). A skeleton shoots from 15 blocks and stands at that range
// (vanilla RangedBowAttackGoal). At 15 blocks the scan at low health therefore says "recover", not "flee": no flight goal is set, and the
// combat reflex (below 10 hp) yields the body to a flight that is not there, so the bot stands in the archer's fire until it dies.
// This test: the bot at 2 hp, a skeleton 15 blocks east in the open with a clear line. The scan must decide to flee.
const test = require('node:test')
const assert = require('node:assert')
const { rig, addMob, until } = require('./safety.combat.helpers')

test('2 hp, skeleton 15 blocks off in sight: the scan decides to flee (its arrows reach 15 blocks), it does not say recover', async () => {
  const { bot, sched, rt } = rig({ pos: [0.5, 64, 0.5], health: 2, config: { holdMaxMs: 60000 } })
  addMob(bot, 7, 'skeleton', 15.5, 0.5)
  rt.start()
  try {
    const ok = await until(() => rt.status().action === 'flee', 3000)
    assert.ok(ok, `at 15 blocks the scan does not flee: action '${rt.status().action}' (${rt.status().reason})`)
  } finally {
    rt.stop(); delete bot.entities[7]; bot.health = 20
    await until(() => { rt.scan(); return !sched.running }, 3000)
  }
})
