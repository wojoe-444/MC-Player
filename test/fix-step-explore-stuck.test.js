// Work order step-explore, reopened after #391 and #406: the explore run still idles underground. In the journal (y34, night, hp 5) explore
// ran 'ok' in about 47 ms again and again and the bot never moved. goSurface answered 'stuck: ...' (no way up from where it stood) without
// moving the bot, and explore() returned true at once (brain/autopilot/goals.js, explore(): the early return after goSurface). #391 only covered
// the 'already up (at the shaft entry)' answer. This drives the real G.step with a made-up bot, only the navigator and goSurface are stubs.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')

const UNDER = new Vec3(100.5, 34, 200.5)            // underground, 34 blocks down, no sky overhead, no shaft recorded

// goSurface as plan.js answers when it cannot get up: `surface` is what it returns; `moveTo` moves the bot without opening the sky;
// `climbTo` moves the bot and opens the sky (a real climb to the surface)
function rig({ surface, moveTo = null, climbTo = null }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-explore-stuck-'))
  const bot = new EventEmitter()
  bot.time = { day: 1, timeOfDay: 23978 }; bot.health = 5; bot.food = 13
  bot.entity = { position: UNDER.clone() }
  let sky = false
  const walks = []
  const base = {
    bot, goals: { GoalNear: function (x, y, z, r) { Object.assign(this, { x, y, z, r }) }, GoalXZ: function (x, z) { Object.assign(this, { x, z }) } },
    v: (x, y, z) => ({ x, y, z }), isNight: () => false, nightHold: false, skyVisible: () => sky, dist: (p) => bot.entity.position.distanceTo(p),
    check() {}, wait: async () => {}, count: () => 0,
    goto: async (goal, o) => { walks.push({ x: goal.x, z: goal.z, o }); return { ok: true } },
  }
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const M = { goSurface: async () => {
    if (moveTo) bot.entity.position = moveTo.clone()
    if (climbTo) { bot.entity.position = climbTo.clone(); sky = true }
    return surface
  } }
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  const G = require('../brain/autopilot/goals')(S, M, api, () => {})
  G.steps.length = 0                                  // no routine step is due: the idle branch runs
  return { G, walks }
}

test('idle explore underground walks on when goSurface cannot get the bot up and it does not move', async () => {
  const r = rig({ surface: 'stuck: false' })
  await r.G.step()
  assert.equal(r.G.lastStep, 'explore', 'the idle branch did not pick explore')
  assert.equal(r.walks.length, 1, 'explore made no walk: goSurface said "stuck" without moving the bot, explore returned at once, and the step idles (stall)')
})

test('control: a climb that moves the bot but does not reach the sky returns without a walk in the same pass', async () => {
  const r = rig({ surface: 'via the stairs', moveTo: new Vec3(100.5, 38, 200.5) })
  await r.G.step()
  assert.equal(r.walks.length, 0, 'explore walked in the same pass as a climb that moved the bot')
})

test('control: a climb to the sky does not also walk in the same pass', async () => {
  const r = rig({ surface: 'via the ladder', climbTo: new Vec3(100.5, 62, 200.5) })
  await r.G.step()
  assert.equal(r.walks.length, 0, 'explore walked in the same pass as the climb to the sky')
})
