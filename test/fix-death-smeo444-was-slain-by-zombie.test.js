// Work order death-smeo444-was-slain-by-zombie: two zombie deaths while "flee zombie" was running (3/20 and 0/20 hp). The journal says
// "flee zombie" and nothing about who moved the bot. With the always-on combat reflex in reach the reflex keeps the movement keys and swings,
// while the safety flee only sets a pathfinder goal, so a fight and a flight read the same. The death record must say whether the combat
// reflex was engaged during a low-health flight; the next post-mortem cannot tell them apart otherwise.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), os = require('os'), path = require('path')
const { rig, addMob, until, wait } = require('./safety.combat.helpers')

const tmp = (n) => path.join(os.tmpdir(), `fix-zombie-${process.pid}-${Math.random().toString(36).slice(2)}-${n}`)

// Hurt (4/20) with a zombie close, run the live loop until the flee is decided and a sample is taken, then the death event.
// Returns the post-mortem text the journal parses (its "Doing:" part is the flee record).
async function deathText(setup) {
  const lessons = tmp('lessons.md'); fs.writeFileSync(lessons, '')
  const { bot, sched, rt } = rig({ health: 4, lessonsFile: lessons })
  setup(bot)
  rt.start()
  try {
    assert.ok(await until(() => rt.status().action === 'flee', 3000), 'the scan decides to flee')
    await wait(1200)                                      // samples are taken about once a second: one of them is during the flight
    bot.emit('death')
    return fs.readFileSync(lessons, 'utf8')
  } finally {
    rt.stop()
    for (const id of Object.keys(bot.entities)) delete bot.entities[id]
    await until(() => !sched.running, 3000)
    fs.unlinkSync(lessons)
  }
}

test('death record: a low-health flight from a zombie while the combat reflex is engaged says so', async () => {
  const text = await deathText((bot) => { addMob(bot, 7, 'zombie', 4, 0); bot._combat = { engaged: () => true } })
  assert.match(text, /Doing: flee zombie \(health 4\/20\) via away, combat reflex engaged\./)
})

test('death record: a low-health flight with the combat reflex quiet does not claim a fight', async () => {
  const text = await deathText((bot) => { addMob(bot, 7, 'zombie', 4, 0); bot._combat = { engaged: () => false } })
  assert.match(text, /Doing: flee zombie \(health 4\/20\) via away\./)
  assert.doesNotMatch(text, /combat reflex/)
})
