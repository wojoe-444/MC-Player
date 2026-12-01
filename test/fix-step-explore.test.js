// Work order step-explore: the explore step idles on the spot (autopilot-stalled:explore, 45-50 s, 7 times in the two journals), with no goal
// switch and no walk. The idle branch of G.step (brain/autopilot/goals.js) runs explore(); explore() first climbs toward the sky when the bot
// is underground (y < 64, no sky). goSurface answers 'already up (at the shaft entry)' when the bot stands at its shaft entry, sky or not
// (brain/autopilot/plan.js atTop), and moves nothing. explore() then returned true at once, so every pass was a no-op: no walk, no wait, no
// fail. The stall watchdog's kick cannot change that (explore is not a step in the list, so its cooldown is never read), and the next pass
// repeats it. This drives the real G.step with a made-up bot at its shaft entry; only the navigator and goSurface are stubs.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')

const ENTRY = new Vec3(914.5, 34, 2457.5)           // the bot stands at its shaft entry, 34 blocks down, no sky overhead

// goSurface as plan.js answers at a shaft entry: `surface` is what it returns; `climbTo` moves the bot and opens the sky (a real climb)
function rig({ surface = 'already up (at the shaft entry)', climbTo = null }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-explore-'))
  const bot = new EventEmitter()
  bot.time = { day: 1, timeOfDay: 6000 }; bot.health = 20; bot.food = 20
  bot.entity = { position: ENTRY.clone() }
  let sky = false
  const walks = []
  const base = {
    bot, goals: { GoalNear: function (x, y, z, r) { Object.assign(this, { x, y, z, r }) }, GoalXZ: function (x, z) { Object.assign(this, { x, z }) } },
    v: (x, y, z) => ({ x, y, z }), isNight: () => false, nightHold: false, skyVisible: () => sky, dist: (p) => bot.entity.position.distanceTo(p),
    check() {}, wait: async () => {}, count: () => 0,
    goto: async (goal, o) => { walks.push({ x: goal.x, z: goal.z, o }); return { ok: true } },
  }
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const M = { goSurface: async () => { if (climbTo) { bot.entity.position = climbTo.clone(); sky = true } return surface } }
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  const G = require('../brain/autopilot/goals')(S, M, api, () => {})
  G.steps.length = 0                                  // no routine step is due: the idle branch runs
  return { G, walks }
}

test('idle explore at the shaft entry walks on when goSurface says the bot is already up there', async () => {
  const r = rig({})
  await r.G.step()
  assert.equal(r.G.lastStep, 'explore', 'the idle branch did not pick explore')
  assert.equal(r.walks.length, 1, 'explore made no walk: goSurface said "already up (at the shaft entry)" with no sky, explore returned at once, and the step idles (stall)')
})

test('control: a surfacing that climbs to the sky does not also walk in the same pass', async () => {
  const r = rig({ surface: 'via the ladder', climbTo: new Vec3(914.5, 62, 2457.5) })
  await r.G.step()
  assert.equal(r.walks.length, 0, 'explore walked in the same pass as the climb')
})
