// Work order death-ozogo444-was-slain-by-spider: two spider deaths while fleeing at 1/20 hp. The flight is right by the rules in assess.js (a last stand
// needs ONE melee mob, a sword, and three hits taken), but the death record says only "flee zombie ... via cover" and not why no last stand was taken.
// The two causes that fit (the fighter count, or the three-hit threshold at 1 hp) cannot be told apart from the record. The record must say it:
// a "Last stand check" line with cornered (and hits), the fighters near, and whether a sword is held. Telemetry only: whether a low-health bot should
// stand and fight a melee mob it cannot outrun, with a second mob near, is Walter's choice (see the question in the summary).
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), os = require('os'), path = require('path')
const { Vec3 } = require('vec3')
const { createReflexes } = require('../brain/reflexes')
const install = require('../brain/safety/runtime')
const { Scheduler, PRIORITY } = require('../brain/scheduler')
const safehand = require('../brain/safehand')
const { mockBot } = require('./mock-bot')
const wait = (ms) => new Promise(r => setTimeout(r, ms))
const FAST = { calmMs: 150, scanMs: 25, eatGapMs: 0, holdMaxMs: 400, holdCooldownMs: 100000, pathFilter: false }
const tmp = (n) => path.join(os.tmpdir(), `fix-ozo-spider-${process.pid}-${Math.random().toString(36).slice(2)}-${n}`)
async function until(fn, ms = 3000) { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await wait(15) } return fn() }

// 1/20 hp, a spider 2 blocks off, optionally a zombie 6 blocks off, a stone sword or none. The bot has been hit `hits` times (cornered by hits).
function rig({ sword, zombie, lessonsFile }) {
  const reflexes = createReflexes()
  const bot = mockBot({ pos: [0, 64, 0], health: 1, food: 0 })
  if (sword) bot.give('stone_sword', 1)
  for (let x = -40; x <= 40; x++) for (let z = -40; z <= 40; z++) bot.setBlock(x, 63, z, 'stone')
  bot.dig = bot.placeBlock = () => { throw new Error('safety module must never dig or place') }
  bot.look = () => {}
  bot.activateItem = () => {}
  bot.deactivateItem = () => {}
  bot._client = { on() {}, removeListener() {}, write() {} }
  bot._reflexes = reflexes
  bot.entities[7] = { id: 7, name: 'spider', type: 'hostile', position: new Vec3(2, 64, 0), height: 0.9, width: 1.4, metadata: [] }
  if (zombie) bot.entities[8] = { id: 8, name: 'zombie', type: 'hostile', position: new Vec3(6, 64, 0), height: 1.95, width: 0.6, metadata: [] }
  const sched = new Scheduler({ graceMs: 100 })
  const slog = []
  const rt = install({ bot, say: () => {}, goals: bot.goals, scheduler: sched, PRIORITY, safehand: safehand({ bot }), slog: (m) => slog.push(m), lessonsFile, config: FAST, reflexes })
  rt.setMode('fight')
  return { bot, sched, rt, slog }
}

// Runs the flight, then the death event. Returns the lessons file text the death wrote.
async function deathText({ sword, zombie, hits }) {
  const lessons = tmp('lessons.md'); fs.writeFileSync(lessons, '')
  const { bot, sched, rt } = rig({ sword, zombie, lessonsFile: lessons })
  for (let i = 0; i < hits; i++) bot.emit('entityHurt', bot.entity)      // hits taken in the last few seconds
  const pump = setInterval(() => bot.emit('physicsTick'), 20)
  rt.start()
  try {
    assert.ok(await until(() => rt.status().action === 'flee', 3000), 'the scan decides to flee')
    await wait(1200)                                                    // samples are taken about once a second: one of them is during the flight
    bot.emit('death')
    return fs.readFileSync(lessons, 'utf8')
  } finally {
    clearInterval(pump); rt.stop()
    delete bot.entities[7]; delete bot.entities[8]
    await until(() => !sched.running, 3000)
    fs.unlinkSync(lessons)
  }
}

test('death record: at 1/20 cornered by three hits, a spider and a zombie near, the record says why there was no last stand', async () => {
  const text = await deathText({ sword: true, zombie: true, hits: 3 })
  assert.match(text, /Last stand check: cornered yes \(3 hits\), 2 fighters \((spider, zombie|zombie, spider)\), sword yes\./, text)
})

test('death record: at 1/20 with no sword and a lone spider, the record says the sword was missing and no hit had landed', async () => {
  const text = await deathText({ sword: false, zombie: false, hits: 0 })
  assert.match(text, /Last stand check: cornered no \(0 hits\), 1 fighter \(spider\), sword no\./, text)
})
