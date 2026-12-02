// Work order death-smeo444-was-slain-by-spider: the 01:50 death at 1/20 hp, no sword, 19 filler blocks, a spider on the bot, "flee spider ... via away,
// combat reflex engaged". At low health the flight owns the body and the combat reflex yields it, so nothing fights the spider. A wall-in was wanted
// (filler, no shelter, hostile close) and held back by doEntomb's "melee mob in reach, fighting" skip. The death record did not say so, so the next
// post-mortem cannot tell a wall-in held back for a mob in reach from a wall-in that was never wanted. The record must say it.
// Telemetry only: whether a low-health bot should wall in next to a mob in reach, or keep running, is Walter's choice (see the question in the summary).
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), os = require('os'), path = require('path')
const { Vec3 } = require('vec3')
const { createReflexes } = require('../brain/reflexes')
const install = require('../brain/safety/runtime')
const { Scheduler, PRIORITY } = require('../brain/scheduler')
const safehand = require('../brain/safehand')
const reflex = require('../brain/combat/reflex')
const { mockBot } = require('./mock-bot')
const wait = (ms) => new Promise(r => setTimeout(r, ms))
const FAST = { calmMs: 150, scanMs: 25, eatGapMs: 0, holdMaxMs: 400, holdCooldownMs: 100000, pathFilter: false }
const tmp = (n) => path.join(os.tmpdir(), `fix-spider-${process.pid}-${Math.random().toString(36).slice(2)}-${n}`)
async function until(fn, ms = 3000) { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await wait(15) } return fn() }

// 1/20 hp, no sword, `filler` cobblestone, a spider 2 blocks off. The combat reflex runs on the physics ticks (the test pumps them, as the game does).
function rig({ filler, lessonsFile }) {
  const reflexes = createReflexes()
  const bot = mockBot({ pos: [0, 64, 0], health: 1, food: 0 })
  if (filler) bot.give('cobblestone', filler)
  for (let x = -40; x <= 40; x++) for (let z = -40; z <= 40; z++) bot.setBlock(x, 63, z, 'stone')
  bot.dig = bot.placeBlock = () => { throw new Error('safety module must never dig or place') }
  bot.look = () => {}
  bot.activateItem = () => {}
  bot.deactivateItem = () => {}
  bot._client = { on() {}, removeListener() {}, write() {} }
  bot._reflexes = reflexes
  bot.entities[7] = { id: 7, name: 'spider', type: 'hostile', position: new Vec3(2, 64, 0), height: 0.9, width: 1.4, metadata: [] }
  const sched = new Scheduler({ graceMs: 100 })
  const slog = []
  const rt = install({ bot, say: () => {}, goals: bot.goals, scheduler: sched, PRIORITY, safehand: safehand({ bot }), slog: (m) => slog.push(m), lessonsFile, config: FAST, reflexes })
  rt.setMode('fight')
  return { bot, sched, rt, slog }
}

// Runs the flight with the spider in reach, then the death event. Returns the post-mortem text the journal parses.
async function deathText(filler) {
  const lessons = tmp('lessons.md'); fs.writeFileSync(lessons, '')
  const { bot, sched, rt, slog } = rig({ filler, lessonsFile: lessons })
  const combat = reflex.create(bot, { organize: false }, {})
  bot._combat = combat
  const pump = setInterval(() => bot.emit('physicsTick'), 20)
  rt.start()
  try {
    assert.ok(await until(() => rt.status().action === 'flee', 3000), 'the scan decides to flee')
    await wait(1200)                                       // samples are taken about once a second: one of them is during the flight
    bot.emit('death')
    return { text: fs.readFileSync(lessons, 'utf8'), slog }
  } finally {
    clearInterval(pump); combat.stop(); rt.stop()
    delete bot.entities[7]
    await until(() => !sched.running, 3000)
    fs.unlinkSync(lessons)
  }
}

test('death record: a flight at 1/20 from a spider in reach says the wall-in was held back for it', async () => {
  const { text, slog } = await deathText(19)
  assert.ok(slog.some(m => /entomb skipped: melee mob in reach/.test(m)), `the wall-in was wanted and held back: ${slog.join(' | ')}`)
  assert.match(text, /Doing: flee spider \(health 1\/20\) via away, combat reflex engaged, wall-in held back for a melee mob in reach\./, text)
})

test('death record: with no filler no wall-in is wanted, and the record says nothing about one', async () => {
  const { text, slog } = await deathText(0)
  assert.ok(!slog.some(m => /entomb skipped/.test(m)), 'no wall-in was attempted')
  assert.match(text, /Doing: flee spider \(health 1\/20\) via away, combat reflex engaged\./, text)
  assert.doesNotMatch(text, /wall-in/)
})
