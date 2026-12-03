// Work order flag-oscillating: the oscillating flag says the bot walked 26 blocks in 30 s inside 4.7 blocks, but not what the walk was for. A walk whose goal
// is re-picked between steps and a walk that reverses toward one goal look the same to it. The sampler records the pathfinder's goal on every sample, and the
// flag counts the goals in its window and names the step and the task, so the next reading can tell them apart. Both tests fail on the code before this change.
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')
const D = require('../brain/telemetry/detectors')
const register = require('../brain/telemetry')
const { mockBot } = require('./mock-bot')

const T0 = 1_700_000_000_000
// seconds of samples at 4 Hz; f(i, tSec) -> partial sample (the same shape the telemetry ring keeps)
function ring(seconds, f) {
  const out = []
  for (let i = 0; i <= seconds * 4; i++) {
    const s = i / 4
    out.push({ t: T0 + s * 1000, x: 0, y: 64, z: 0, g: 1, vy: 0, yaw: 0, h: '', mv: 0, act: 0, dg: '', tk: '', hp: 20, ...f(i, s) })
  }
  return out
}
const now = (ss) => ss[ss.length - 1].t

test('oscillating: the flag counts the goals in its window and names the last one, the step and the task', () => {
  // the pacing walk of the work order, with the goal re-picked every 5 s between two trees on opposite sides of the pond
  const ss = ring(40, (i, s) => ({ x: Math.abs(((s * 1.2) % 4) - 2), mv: 1, tk: 'autopilot', st: 'wood', gl: Math.floor(s / 5) % 2 ? '1119,62,2547' : '1127,62,2547' }))
  const f = D.analyze(ss, [], now(ss)).find(x => x.kind === 'oscillating')
  assert.ok(f, 'oscillation expected')
  assert.deepStrictEqual([f.data.goals, f.data.goal, f.data.step, f.data.task], [2, '1127,62,2547', 'wood', 'autopilot'])
})

test('the sampler records the pathfinder goal on each sample, and the oscillating flag in the summary counts them', () => {
  const bot = mockBot({ pos: [0.5, 64, 0.5] })
  bot.inventory.items = () => []
  bot.blockAt = () => null
  bot.targetDigBlock = null
  bot._ap = { G: { lastStep: 'wood', log: [] } }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-flag-oscillating-goal-'))
  let clock = T0
  const api = { bot, events: new EventEmitter(), now: () => clock, log() {}, dir, statePath: (f) => path.join(dir, f) }
  const h = register(api)
  h.start()
  try {
    bot.pathfinder.goal = { x: 1119, y: 62, z: 2547 }
    clock += 250; h._tick.sample()
    assert.strictEqual(h._tick.samples()[h._tick.samples().length - 1].gl, '1119,62,2547')
    // 40 s of pacing that swaps the goal every 5 s (the walk of the work order)
    for (let i = 0; i < 160; i++) {
      clock += 250
      const s = i / 4
      bot.entity.position = new Vec3(0.5 + Math.abs(((s * 1.2) % 4) - 2), 64, 0.5)
      bot.pathfinder.goal = Math.floor(s / 5) % 2 ? { x: 1119, y: 62, z: 2547 } : { x: 1127, y: 62, z: 2547 }
      h._tick.sample()
    }
    h._tick.analyze()
    const f = h._tick.summary().flags.find(x => x.kind === 'oscillating')
    assert.ok(f, 'the oscillating flag is in the summary')
    assert.strictEqual(f.data.goals, 2)
  } finally { h.stop() }
})
