// Work order death-smeo444-was-shot-by-skeleton: three low-health flights from skeletons ended in arrow deaths. The journal says
// "flee skeleton (health 4/20)" and nothing more, so the next post-mortem cannot tell which flight was running (shelter, owner,
// straight away, or left to the combat reflex) nor whether an archer had the bot in sight. The death record must say so.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), os = require('os'), path = require('path')
const { rig, addMob, until, wait } = require('./safety.combat.helpers')

const tmp = (n) => path.join(os.tmpdir(), `fix-smeo-${process.pid}-${Math.random().toString(36).slice(2)}-${n}`)

// Hurt (4/20) with the given mob close, run the live loop until the flee is decided and a sample is taken, then the death event.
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

test('death record: a flight from a skeleton in sight says which goal drove it and that an archer had the bot in sight', async () => {
  const text = await deathText((bot) => addMob(bot, 7, 'skeleton', 6, 0))
  assert.match(text, /Doing: flee skeleton \(health 4\/20\) via away, archer in sight\./)
})

test('death record: a flight from a zombie says the goal and no archer', async () => {
  const text = await deathText((bot) => addMob(bot, 7, 'zombie', 4, 0))
  assert.match(text, /Doing: flee zombie \(health 4\/20\) via away\./)
  assert.doesNotMatch(text, /archer in sight/)
})

test('death record: a creeper flight left to the combat reflex says so', async () => {
  const text = await deathText((bot) => { addMob(bot, 7, 'creeper', 4, 0); bot._combat = {} })
  assert.match(text, /Doing: flee creeper \(health 4\/20\) via left to combat\./)
})
