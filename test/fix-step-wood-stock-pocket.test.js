// Work order step-wood-stock (round 6; #408 and #409 only recorded why a run failed): the ozo journal shows the bot standing in one spot for
// hours, every wood-stock run there ending "no path x4" in under a second (the walks found no path to any tree from there), 298 fails in a day.
// The step still wants logs, so the picker re-arms it every 90 s to 5 min and it fails the same way again. The step should hand off once:
// after a run whose walks all end with no path and reach no tree, it is not due again from that spot until the bot walks away from it
// (or an hour passes). These tests drive the real wood-stock run and need() in a made-up world; the walks end with the reason each test gives.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')

// two remembered trunks far apart (two walks, no shared column); `ends` = the reason each walk ends with, in order
function rig ({ ends = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-wsw-pocket-'))
  const bot = new EventEmitter()
  bot.entity = { position: new Vec3(0.5, 64, 0.5), onGround: true, yaw: 0 }
  bot.time = { day: 3, timeOfDay: 6000 }; bot.health = 20; bot.food = 20; bot.username = 'fixer-test'
  bot.registry = { blocksArray: [], blocksByName: {}, blocksByStateId: {} }
  bot.world = { getBlockStateId: () => null }; bot.blockAt = () => null; bot.findBlocks = () => []
  bot.controlState = {}; bot.setControlState = () => {}; bot.clearControlStates = () => {}; bot.lookAt = async () => {}
  const walks = []
  const base = {
    bot, goals: { GoalNear: class { constructor (x, y, z, r) { Object.assign(this, { x, y, z, r }) } } },
    v: (x, y, z) => new Vec3(x, y, z), flo: (p) => new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)),
    dist: (p) => bot.entity.position.distanceTo(p),
    logs: () => 2, planks: () => 0, items: () => [], freeSlots: () => 20, isNight: () => false, skyVisible: () => true,
    toolTier: () => 3, check() {}, wait: async () => {}, say() {}, aborted: () => false, isAbort: () => false, stepDeadline: 0,
    chopTree: async () => 0,                                           // no log is cut in these worlds
    goto: async (goal) => { const err = ends[walks.length] || 'nopath'; walks.push(goal); return { ok: false, err } },
    block: () => null, passable: () => false, noDigAt: () => false,
  }
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  const prevReg = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')           // no shared registry here
  const G = require('../brain/autopilot/goals')(S, {}, api, () => {})
  G.state.home = [0, 64, 0]
  G.state.treeSeen = [[10, 64, 10, Date.now()], [-40, 64, -40, Date.now()]]
  require('../brain/autopilot/plan')(G, S, {}, api, () => {})
  const step = G.steps.find(s => s.id === 'wood-stock')
  return {
    G, step, walks, bot, Vec3,
    dispose: () => { try { G.dispose && G.dispose() } catch {} ; if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg }
  }
}

test('a run whose walks all end with no path is not due again from that same spot', async () => {
  const r = rig({ ends: ['nopath', 'nopath'] })
  try {
    const ok = await r.step.run()
    assert.equal(ok, false, 'no tree is reached, so the run fails')
    assert.equal(r.walks.length, 2, 'two trunks were walked to')
    assert.equal(r.step.need(), false, 'the step is due again at once from the spot where every walk ended with no path: the picker re-runs it every few minutes and it fails the same way (298 times in a day)')
  } finally { r.dispose() }
})

test('control: once the bot walks away from that spot, the step is due again', async () => {
  const r = rig({ ends: ['nopath', 'nopath'] })
  try {
    await r.step.run()
    r.bot.entity.position = new r.Vec3(40.5, 64, 40.5)                 // well outside the 8-block radius of the failed spot
    assert.equal(r.step.need(), true, 'the step is still held after the bot moved away from the spot it failed at')
  } finally { r.dispose() }
})

test('control: walks refused by the work zone are not a pocket: the step stays due', async () => {
  const r = rig({ ends: ['outside work zone', 'outside work zone'] })
  try {
    const ok = await r.step.run()
    assert.equal(ok, false, 'no tree is reached, so the run fails')
    assert.equal(r.step.need(), true, 'a refusal by the work zone is not a spot the trees cannot be walked to from')
  } finally { r.dispose() }
})
