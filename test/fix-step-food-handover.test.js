// Work order step-food, reopened after #395 (which only added the journal's reason for a failed run). The food run hands over to explore when food is
// at 10 or less and no animal is in sight (brain/autopilot/goals.js, food run: return 'explore'). G.step then ran explore() and treated the hand-over
// as a pass: r = true, the fails were not counted and the step cooled for 2 s. A stuck explore (no heading walked, the bot does not move) was
// therefore picked again every 2 s, and its stall was labelled autopilot-stalled:food (smeo journal, 2026-12-01 16:00-16:22: result food explore,
// over and over, no step line between them; the 16:04 alarm says idle 120 s, autopilot-stalled:food). This drives the real G.step with a made-up bot on open
// ground; only the navigator (S.goto) is a stub.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')

// walk: what each go-to answers. The bot is hungry (food) with no animal in sight, and only the food step is due.
function rig({ food = 9, walk = { ok: false, err: 'nopath' } }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-food-handover-'))
  const bot = new EventEmitter()
  bot.time = { day: 3, timeOfDay: 6000 }; bot.health = 5; bot.food = food
  bot.entity = { position: { x: 900.5, y: 70, z: 2382.5 } }
  const walks = []
  const base = {
    bot, goals: { GoalXZ: function (x, z) { Object.assign(this, { x, z }) }, GoalNear: function () {} }, v: (x, y, z) => ({ x, y, z }),
    isNight: () => false, nightHold: false, skyVisible: () => true, dist: () => 99, check() {}, wait: async () => {}, count: () => 0,
    items: () => [], foodPoints: () => 0, rawFood: () => 0, animals: () => [], isAbort: () => false,
    goto: async (goal) => { walks.push({ x: goal.x, z: goal.z }); return { ...walk } },
  }
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  const G = require('../brain/autopilot/goals')(S, {}, api, () => {})
  const foodStep = G.steps.find(s => s.id === 'food')
  G.steps.length = 0; G.steps.push(foodStep)            // only the food step is due
  return { G, walks }
}

test('a hand-over to explore that walks nowhere is a failed food run: it counts and the step cools down', async () => {
  const r = rig({ food: 9, walk: { ok: false, err: 'nopath' } })
  await r.G.step()
  assert.equal(r.G.lastStep, 'food', 'the food step did not run')
  assert.equal(r.walks.length, 8, 'explore did not try all 8 headings')
  assert.equal(r.G.fails.food, 1, 'the stuck hand-over counted as a pass (fails ' + JSON.stringify(r.G.fails) + '): the food step is picked again at once')
  assert.ok(r.G.cool.food - Date.now() > 30000, 'the food step cools only ' + (r.G.cool.food - Date.now()) + ' ms after a stuck hand-over, so it is picked again at once')
})

test('control: a hand-over to explore whose walk arrives still passes, and the step is due again soon', async () => {
  const r = rig({ food: 9, walk: { ok: true } })
  await r.G.step()
  assert.equal(r.walks.length, 1, 'explore did not walk')
  assert.ok(!r.G.fails.food, 'a walk that arrived counted as a failed food run')
  assert.ok(r.G.cool.food - Date.now() <= 5000, 'the food step is not due again soon after a walk that arrived')
})
