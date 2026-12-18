// Work order flag-repeated-failure (reopened): the repeated_failure flag keeps firing on noPath from autopilot explore. On open ground under the sky,
// one explore pass tries eight headings, each a go-to that escalates (brain/autopilot/goals.js, explore()). When every heading walks nowhere from the
// same spot, explore remembers nothing: the next pass walks the same eight failing headings from the same spot again, so each pass adds a burst of
// noPath events and the flag fires again. This drives the real idle branch of G.step on a made-up bot; only the navigator (S.goto) is a stub that fails.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')

const SPOT = new Vec3(0.5, 70, 0.5)                 // open ground, sky overhead, no home: the idle branch runs explore

// walk: what each go-to answers (a failing walk here is a noPath from the pathfinder)
function rig({ walk = { ok: false, err: 'nopath' } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-flag-rf-explore-'))
  const bot = new EventEmitter()
  bot.time = { day: 3, timeOfDay: 6000 }; bot.health = 20; bot.food = 20
  bot.entity = { position: SPOT.clone() }
  const walks = []
  const base = {
    bot, goals: { GoalXZ: function (x, z) { Object.assign(this, { x, z }) }, GoalNear: function () {} }, v: (x, y, z) => new Vec3(x, y, z),
    isNight: () => false, nightHold: false, skyVisible: () => true, dist: (p) => bot.entity.position.distanceTo(p), check() {}, wait: async () => {}, count: () => 0,
    isAbort: () => false,
    goto: async (goal) => { walks.push({ x: goal.x, z: goal.z }); return { ...walk } },
  }
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  const G = require('../brain/autopilot/goals')(S, {}, api, () => {})
  G.steps.length = 0                                 // no routine step is due: the idle branch runs explore
  return { G, walks, bot }
}

test('a surface explore pass whose eight headings all walk nowhere is not walked again from the same spot on the next pass', async () => {
  const r = rig()
  await r.G.step()
  assert.equal(r.G.lastStep, 'explore', 'the idle branch did not run explore')
  assert.equal(r.walks.length, 8, 'the first pass did not try all 8 headings')
  await r.G.step()
  assert.equal(r.walks.length, 8, `the next pass walked the same failing headings again from the same spot (${r.walks.length - 8} more walks, each a noPath burst): the repeated_failure flood`)
})

test('control: once 20 minutes have passed, the same spot is explored again', async () => {
  const r = rig()
  const real = Date.now
  let clock = real()
  Date.now = () => clock
  try {
    await r.G.step()
    clock += 21 * 60000
    await r.G.step()
    assert.equal(r.walks.length, 16, 'the headings were not walked again after 20 minutes: the spot is held for good')
  } finally { Date.now = real }
})

test('control: from a spot 10 blocks away the headings are walked at once', async () => {
  const r = rig()
  await r.G.step()
  r.bot.entity.position = new Vec3(10.5, 70, 0.5)
  await r.G.step()
  assert.equal(r.walks.length, 16, 'the headings from a spot 10 blocks away were not walked: the hold must be bound to the spot')
})
