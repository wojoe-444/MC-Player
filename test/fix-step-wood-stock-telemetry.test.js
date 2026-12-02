// Work order step-wood-stock (the fail line, again): 141 of 154 wood-stock runs failed with "no log cut here: 4 tree(s) tried, 0 reached" and
// nothing more. The journal did not say why the walks failed (nav's reason, or the work-zone refusal), how many trees there were to choose
// from, or whether the bot stands where it may dig out. A bot boxed in and trees out of reach read the same without those facts. The failed
// run now records each walk's reason, the candidate count, and the no-dig flag and open side cells at the feet (plan.js, the trees loop).
// These tests drive the real wood-stock run() in a made-up world: every walk ends with the reason the test gives it.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')

// two remembered trunks far apart (two walks, no shared column); `ends` = the reason each walk ends with, in order; `noDig` = the spot is a no-dig area
function rig ({ ends = [], noDig = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-wsw-tel-'))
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
    block: () => null, passable: () => false,                          // nothing loaded around the bot: no open side cell
    noDigAt: () => noDig,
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
    G, step, walks,
    dispose: () => { try { G.dispose && G.dispose() } catch {} ; if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg }
  }
}

test('a failed run says why each walk ended and how many trees it chose from', async () => {
  const r = rig({ ends: ['nopath', 'nopath'] })
  try {
    const ok = await r.step.run()
    assert.equal(ok, false, 'no tree is reached, so the run fails')
    assert.equal(r.walks.length, 2, 'two trunks were walked to')
    assert.match(r.G.stepWhy || '', /no log cut here: 2 tree\(s\) tried, 0 reached \(2 candidates; walks ended: nopath x2\)/,
      'the walks end reason and the candidate count are not recorded: ' + r.G.stepWhy)
  } finally { r.dispose() }
})

test('a walk refused by the work zone is told apart from a walk with no path', async () => {
  const r = rig({ ends: ['outside work zone', 'nopath'] })
  try {
    await r.step.run()
    assert.match(r.G.stepWhy || '', /walks ended: outside work zone x1, nopath x1/,
      'the two refusals read the same in the journal: ' + r.G.stepWhy)
  } finally { r.dispose() }
})

test('a failed run says whether the bot stands in a no-dig area (no digging out from there)', async () => {
  const r = rig({ ends: ['nopath', 'nopath'], noDig: true })
  try {
    await r.step.run()
    assert.match(r.G.stepWhy || '', /standing in a no-dig area, 0 of 4 side cells open at the feet/,
      'the spot is not recorded: ' + r.G.stepWhy)
  } finally { r.dispose() }
})
