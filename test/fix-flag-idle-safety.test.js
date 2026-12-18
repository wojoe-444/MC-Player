// Work order flag-idle (second round): the idle flag names the task and the autopilot step, but not what the safety task was doing when it raised.
// "task safety, step explore ... gives no visible output" reads the same for a recovery hold (safety waits while hurt), a flight that stands on narrow
// ground, and a wall-in. The telemetry sample now records the safety task's current act, and the idle flag carries it, so the next reading can tell them apart.
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')
const D = require('../brain/telemetry/detectors')
const register = require('../brain/telemetry')
const install = require('../brain/safety/runtime')
const { createReflexes } = require('../brain/reflexes')
const { Scheduler, PRIORITY } = require('../brain/scheduler')
const safehand = require('../brain/safehand')
const { mockBot } = require('./mock-bot')

const T0 = 1_700_000_000_000
// seconds of samples at 4 Hz; f(i, tSec) -> partial sample (the same shape the telemetry ring keeps)
function ring(seconds, f) {
  const out = []
  for (let i = 0; i <= seconds * 4; i++) {
    const s = i / 4
    out.push({ t: T0 + s * 1000, x: 0.5, y: 64, z: 0.5, g: 1, vy: 0, yaw: 0, h: 'stone_sword', mv: 0, act: 0, dg: '', tk: '', hp: 20, ld: 0, ...f(i, s) })
  }
  return out
}
const now = (ss) => ss[ss.length - 1].t

test('the idle flag carries the safety task\'s act of its last sample: a flight on narrow ground is not a recovery hold', () => {
  const ss = ring(125, () => ({ tk: 'safety', st: 'explore', hp: 5, fd: 13, sf: 'flee on narrow ground' }))
  const f = D.analyze(ss, [], now(ss)).find(x => x.kind === 'idle')
  assert.ok(f, 'standing still for two minutes is idle')
  assert.strictEqual(f.data.safety, 'flee on narrow ground')
  assert.match(f.msg, /safety "flee on narrow ground"/)
})

test('the telemetry sample records what the safety task is doing, and the idle flag in the summary carries it', () => {
  const bot = mockBot({ pos: [0, 64, 0], health: 5, food: 13 })
  bot.inventory.items = () => [{ name: 'stone_sword' }]
  bot.blockAt = () => null
  bot.targetDigBlock = null
  bot._ap = { G: { lastStep: 'explore', log: ['12:00:01 nothing to do: exploring'] } }
  bot._safety = { doing: () => 'recovery hold' }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-flag-idle-safety-'))
  let clock = T0
  const api = { bot, events: new EventEmitter(), now: () => clock, log() {}, dir, statePath: (f) => path.join(dir, f) }
  const h = register(api)
  h.start()
  try {
    api.events.emit('task', { event: 'start', task: { name: 'safety' } })         // the scheduler names the task the sample carries
    for (let i = 0; i < 500; i++) { clock += 250; h._tick.sample() }              // 125 s standing still
    const s = h._tick.samples()[h._tick.samples().length - 1]
    assert.strictEqual(s.sf, 'recovery hold', 'the sample says what the safety task was doing')
    h._tick.analyze()
    const f = h._tick.summary().flags.find(x => x.kind === 'idle')
    assert.ok(f, 'the idle flag is in the summary')
    assert.strictEqual(f.data.safety, 'recovery hold')
  } finally { h.stop() }
})

// the safety task itself: while a flight from a zombie runs it says "flee", and it says nothing once it is over
function rig({ health }) {
  const reflexes = createReflexes()
  const bot = mockBot({ pos: [0, 64, 0], health, food: 20 })
  bot.give('stone_sword', 1)
  for (let x = -40; x <= 40; x++) for (let z = -40; z <= 40; z++) bot.setBlock(x, 63, z, 'stone')
  bot.dig = bot.placeBlock = () => { throw new Error('safety module must never dig or place') }
  bot.look = () => {}
  bot.activateItem = () => {}
  bot.deactivateItem = () => {}
  bot._client = { on() {}, removeListener() {}, write() {} }
  bot.inventory.slots = []
  bot._reflexes = reflexes
  const sched = new Scheduler({ graceMs: 100 })
  const FAST = { calmMs: 150, scanMs: 25, eatGapMs: 0, holdMaxMs: 400, holdCooldownMs: 100000, pathFilter: false }
  const rt = install({ bot, say: () => {}, goals: bot.goals, scheduler: sched, PRIORITY, safehand: safehand({ bot }), slog: () => {}, config: FAST, reflexes })
  rt.setMode('fight')
  return { bot, sched, rt, reflexes }
}
const wait = (ms) => new Promise(r => setTimeout(r, ms))
async function until(fn, ms = 3000) { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await wait(15) } return fn() }

test('while the safety task flees from a zombie it says so, and says nothing once the flight is over', async () => {
  const { bot, sched, rt } = rig({ health: 4 })
  bot.entities[7] = { id: 7, name: 'zombie', type: 'hostile', position: new Vec3(6, 64, 0), height: 1.95, width: 0.6, metadata: [] }
  rt.start()
  try {
    assert.ok(await until(() => rt.status().action === 'flee', 3000), 'the scan decides to flee')
    assert.strictEqual(typeof (bot._safety && bot._safety.doing), 'function', 'the safety task exposes what it is doing')
    assert.ok(await until(() => bot._safety.doing() === 'flee', 2000), `during the flight it says flee (it says "${bot._safety.doing()}")`)
    delete bot.entities[7]
    assert.ok(await until(() => bot._safety.doing() === '', 4000), `once the flight is over it says nothing (it says "${bot._safety.doing()}")`)
  } finally {
    rt.stop(); delete bot.entities[7]
    await until(() => !sched.running, 3000)
  }
})
