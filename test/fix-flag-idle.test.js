// Work order flag-idle: the idle flag (brain/telemetry/detectors.js, idleFlag) reports "standing still ... gives no visible output" with the task and step,
// but nothing about the bot's health, its food or what the autopilot decided last. Two things read the same in the journal: a recovery hold (safety
// holds the body still while hurt, brain/safety/runtime.js) and an explore that walks nowhere (the idle branch of brain/autopilot/goals.js G.step).
// The idle flag has to carry those facts, so the next reading can tell them apart. Both tests fail on the code before this change.
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const D = require('../brain/telemetry/detectors')
const register = require('../brain/telemetry')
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

test('the idle flag records the health, the food and the autopilot\'s last note of the window it judged', () => {
  const ss = ring(125, () => ({ tk: 'safety', st: 'explore', hp: 6, fd: 0, nt: '12:00:01 nothing to do: exploring' }))
  const f = D.analyze(ss, [], now(ss)).find(x => x.kind === 'idle')
  assert.ok(f, 'standing still for two minutes is idle')
  assert.deepStrictEqual([f.data.hp, f.data.food, f.data.note], [6, 0, '12:00:01 nothing to do: exploring'])
})

test('the module samples food and the last autopilot note, and the idle flag in the summary carries them', () => {
  const bot = mockBot({ pos: [0, 64, 0], health: 6, food: 0 })
  bot.inventory.items = () => [{ name: 'stone_sword' }]
  bot.blockAt = () => null
  bot.targetDigBlock = null
  bot._ap = { G: { lastStep: 'explore', log: ['12:00:00 explored heading 3', '12:00:01 nothing to do: exploring'] } }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-flag-idle-'))
  let clock = T0
  const api = { bot, events: new EventEmitter(), now: () => clock, log() {}, dir, statePath: (f) => path.join(dir, f) }
  const h = register(api)
  h.start()
  try {
    for (let i = 0; i < 500; i++) { clock += 250; h._tick.sample() }          // 125 s standing still
    const s = h._tick.samples()[h._tick.samples().length - 1]
    assert.deepStrictEqual([s.fd, s.nt], [0, '12:00:01 nothing to do: exploring'])
    h._tick.analyze()
    const f = h._tick.summary().flags.find(x => x.kind === 'idle')
    assert.ok(f, 'the idle flag is in the summary')
    assert.deepStrictEqual([f.data.hp, f.data.food, f.data.note], [6, 0, '12:00:01 nothing to do: exploring'])
  } finally { h.stop() }
})
