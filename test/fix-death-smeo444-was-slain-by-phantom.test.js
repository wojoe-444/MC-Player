// Work order death-smeo444-was-slain-by-phantom: two deaths while "flee phantom" ran (2/20 and 1/20 hp), both recorded as "via none". A phantom flies
// over the walls a walking flight runs along, so the flight does not get clear of it. The death record has to say how high the phantom hovers and
// whether the flight's walk was still live at the last sample: "via none" alone does not tell a run that was caught from a bot that stood still.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), os = require('os'), path = require('path')
const { rig, addMob, until, wait } = require('./safety.combat.helpers')

const tmp = (n) => path.join(os.tmpdir(), `fix-phantom-${process.pid}-${Math.random().toString(36).slice(2)}-${n}`)

// Hurt (2/20) with a mob close, run the live loop until the flee is decided and a sample is taken, then the death event.
// Returns the post-mortem text the journal parses (its "Doing:" part is the flee record).
async function deathText({ mob = 'phantom', y = 69, walk = true } = {}) {
  const lessons = tmp('lessons.md'); fs.writeFileSync(lessons, '')
  const { bot, sched, rt } = rig({ health: 2, lessonsFile: lessons })
  // the real pathfinder exposes its goal as `goal`; the mock keeps it in `_goal`
  Object.defineProperty(bot.pathfinder, 'goal', { get() { return this._goal }, configurable: true })
  if (!walk) bot.pathfinder.setGoal = () => {}           // the flight never gets a walk: the goal stays empty
  addMob(bot, 7, mob, 4, 0, y)
  rt.start()
  try {
    assert.ok(await until(() => rt.status().action === 'flee', 3000), 'the scan decides to flee')
    await wait(1200)                                     // samples are taken about once a second: one of them is during the flight
    bot.emit('death')
    return fs.readFileSync(lessons, 'utf8')
  } finally {
    rt.stop()
    for (const id of Object.keys(bot.entities)) delete bot.entities[id]
    await until(() => !sched.running, 3000)
    fs.unlinkSync(lessons)
  }
}

test('death record: a low-health flight from a phantom 5 blocks above says how high it hovers and that its walk is live', async () => {
  const text = await deathText({ mob: 'phantom', y: 69, walk: true })
  assert.match(text, /Doing: flee phantom \(health 2\/20\) via \w+, flyer 5 blocks above, flight walk live\./, text)
})

test('death record: a flight from a phantom whose walk never started says the walk is idle, not live', async () => {
  const text = await deathText({ mob: 'phantom', y: 69, walk: false })
  assert.match(text, /Doing: flee phantom \(health 2\/20\) via \w+, flyer 5 blocks above, flight walk idle\./, text)
})

test('death record: a low-health flight from a zombie says nothing about a flyer', async () => {
  const text = await deathText({ mob: 'zombie', y: 64, walk: true })
  assert.match(text, /Doing: flee zombie \(health 2\/20\) via \w+\./, text)
  assert.doesNotMatch(text, /flyer|flight walk/, text)
})
