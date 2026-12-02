// Work order step-stone: the stone step idles in autopilot while it explores with nothing in sight (autopilot-stalled:stone, 45-120 s, 5 times in ozo
// and 7 in smeo). The stone run hands over to explore() (brain/autopilot/goals.js: the stone run returns 'explore'), and explore() counted a heading as
// walked when its go-to never left the spot: the leash target lies 15-55 blocks from the work zone, so it can be within 19 blocks of the bot, and the
// test `S.dist(target) < hop * 0.6` passed it. The hand-over then passed, the stone step cooled for 2 s and was picked again in place (ozo journal,
// 09:17-09:25: the bot stayed at 702,59,2392 through about ten stone runs, each ending 'explore'). This drives the real G.step with a made-up bot on
// open ground; only the navigator, the stair descent and the stone count are stubs.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')

// The bot stands at (0.5, 70, 0.5) with the sky overhead and no stone in sight. The work zone centre is 30 blocks west with a 20-block radius, so every
// 32-block heading lies outside the leash and explore picks a leash target. With Math.random at 0 that target is (-15, 0), 15.5 blocks from the bot.
// walk(goal, bot): what each go-to answers, and it may move the bot.
function rig({ walk = () => ({ ok: false, err: 'nopath' }) }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-stone-handover-'))
  const bot = new EventEmitter()
  bot.time = { day: 3, timeOfDay: 6000 }; bot.health = 20; bot.food = 20
  bot.entity = { position: { x: 0.5, y: 70, z: 0.5 } }
  const walks = []
  const base = {
    bot, goals: { GoalXZ: function (x, z) { Object.assign(this, { x, z }) }, GoalNear: function () {}, GoalBlock: function () {} }, v: (x, y, z) => ({ x, y, z }),
    isNight: () => false, nightHold: false, skyVisible: () => true, check() {}, wait: async () => {}, count: () => 0, items: () => [], isAbort: () => false,
    zone: () => ({ workZone: { x: -30, z: 0, r: 20 } }),
    dist: (p) => Math.hypot(p.x - bot.entity.position.x, p.y - bot.entity.position.y, p.z - bot.entity.position.z),
    gather: async () => 0,                                         // no stone in sight
    goto: async (goal) => { walks.push({ x: goal.x, z: goal.z }); return walk(goal, bot) },
  }
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const M = { descend: async () => ({ ok: false, y: 70, reason: 'blocked' }) }   // no stair down lands here
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  const G = require('../brain/autopilot/goals')(S, M, api, () => {})
  const stone = G.steps.find(s => s.id === 'stone')
  G.steps.length = 0; G.steps.push(stone)                          // only the stone step is due
  return { G, walks, bot }
}

async function stepWithRandom0(r) {
  const rnd = Math.random; Math.random = () => 0
  try { await r.G.step() } finally { Math.random = rnd }
}

test('a hand-over to explore whose walk never left the spot is a failed stone run: it counts and the step cools down', async () => {
  const r = rig({})
  await stepWithRandom0(r)
  assert.equal(r.G.lastStep, 'stone', 'the stone step did not run')
  assert.equal(r.bot.entity.position.x, 0.5, 'the bot moved, so this is not the stuck case')
  assert.equal(r.G.fails.stone, 1, 'the hand-over counted as a pass (fails ' + JSON.stringify(r.G.fails) + '): the stone step is picked again in place at once')
  assert.ok(r.G.cool.stone - Date.now() > 20000, 'the stone step cools only ' + (r.G.cool.stone - Date.now()) + ' ms after a hand-over that walked nowhere, so it is picked again in place')
})

test('control: a hand-over whose walk moved the bot close to its target still passes, and the step is due again soon', async () => {
  const r = rig({ walk: (goal, bot) => { bot.entity.position = { x: -9.5, y: 70, z: 0.5 }; return { ok: false, err: 'nopath' } } })
  await stepWithRandom0(r)
  assert.ok(!r.G.fails.stone, 'a walk that moved the bot close to its target counted as a failed stone run')
  assert.ok(r.G.cool.stone - Date.now() <= 5000, 'the stone step is not due again soon after a walk that moved')
})

test('control: a hand-over whose walk arrives still passes', async () => {
  const r = rig({ walk: () => ({ ok: true }) })
  await stepWithRandom0(r)
  assert.ok(!r.G.fails.stone, 'a walk that arrived counted as a failed stone run')
  assert.ok(r.G.cool.stone - Date.now() <= 5000, 'the stone step is not due again soon after a walk that arrived')
})
