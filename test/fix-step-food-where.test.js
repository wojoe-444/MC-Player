// Work order step-food, third time round. A failed food run says what it saw (animals, bag, food) but not where the bot stood. The journal digest of ozo
// shows 16 failed food runs at height 31 with no animal known and food 13, and cannot tell whether the bot was under rock, where the food step never
// sees an animal and its surface climb (only 10 blocks below home) did not apply, or on open ground with no animal loaded. The reason now also says
// whether the sky is visible, the bot's height and home's height (brain/autopilot/goals.js foodWhy). These tests drive the real food run() and G.step()
// in made-up worlds; the navigator is a stub.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')

// y: the bot's height; sky: whether the sky is visible above it; home: the home position the step knows (null = none)
function rig({ y = 64, sky = true, home = [0, 64, 0] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-food-where-'))
  const bot = new EventEmitter()
  bot.entity = { position: new Vec3(0.5, y, 0.5), onGround: true, yaw: 0 }
  bot.time = { day: 3, timeOfDay: 6000 }; bot.health = 20; bot.food = 13; bot.username = 'fixer-test'
  bot.entities = {}
  const base = {
    bot, goals: { GoalNear: class { constructor (x, y, z, r) { Object.assign(this, { x, y, z, r }) } }, GoalFollow: class { constructor (e, r) { Object.assign(this, { e, r }) } } },
    v: (x, y, z) => new Vec3(x, y, z), dist: (p) => bot.entity.position.distanceTo(p),
    foodPoints: () => 0, rawFood: () => 0, items: () => [], count: () => 0, freeSlots: () => 20,
    isNight: () => false, skyVisible: () => sky, toolTier: () => 3,
    animals: () => [], canSee: () => true, penned: () => false, inZone: () => true,
    kill: async () => {}, check() {}, wait: async () => {}, say() {}, progress() {}, aborted: () => false, isAbort: () => false, stepDeadline: 0,
  }
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  const prevReg = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')     // no shared registry here
  const G = require('../brain/autopilot/goals')(S, {}, api, () => {})
  G.state.home = home || undefined
  const step = G.steps.find(s => s.id === 'food')
  return {
    G, step,
    dispose: () => { if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg }
  }
}

test('a failed food run under rock records that the sky is not visible, the bot height and home height', async () => {
  const r = rig({ y: 31, sky: false, home: [0, 64, 0] })
  try {
    const ok = await r.step.run()
    assert.equal(ok, false, 'no animal in sight at food 13: the run is a failure')
    assert.match(r.G.stepWhy || '', /food 13; under the sky no, y 31, home y 64$/,
      'the failed run does not say where the bot stood: ' + r.G.stepWhy)
  } finally { r.dispose() }
})

test('a failed food run on open ground records that the sky is visible and the bot is at home height', async () => {
  const r = rig({ y: 64, sky: true, home: [0, 64, 0] })
  try {
    const ok = await r.step.run()
    assert.equal(ok, false, 'no animal in sight at food 13: the run is a failure')
    assert.match(r.G.stepWhy || '', /food 13; under the sky yes, y 64, home y 64$/,
      'the failed run does not say where the bot stood: ' + r.G.stepWhy)
  } finally { r.dispose() }
})

test('with no home known the failed food run says so', async () => {
  const r = rig({ y: 40, sky: false, home: null })
  try {
    await r.step.run()
    assert.match(r.G.stepWhy || '', /under the sky no, y 40, home y none$/,
      'the failed run does not say that no home is known: ' + r.G.stepWhy)
  } finally { r.dispose() }
})
