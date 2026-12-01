// Work order step-wood-stock: the failed wood-stock runs of one bot say "no log cut here: 4 tree(s) tried, 4 reached" (journal, since #374). The bag of
// that bot was full at that time: its snapshot at 00:05:19 lists an item in all 36 bag slots. With no free slot, S.chopTree (autopilot/skills.js) stops
// before it looks at any log, so each remembered tree the step walked to was a walk for nothing, and the step banned every tree it reached for 30
// minutes (plan.js, the trees loop). The fix: wood-stock checks for a free slot after the tree farm branch and before the chop, and fails with that
// reason. These tests drive the real wood-stock run() in a made-up world: a full bag walks to no tree and bans none; a bag with room still walks to the
// remembered tree; the tree farm still harvests with a full bag (its engine unloads into storage when the bag is full).
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')

// a bot with a made-up bag of `freeSlots` empty slots and the trees it remembers (`treeSeen`); every walk it makes is recorded in `gotos`;
// `farm` = a tree farm whose policy refuses natural trees and whose harvest gives `logs`
function rig ({ logs = 2, freeSlots = 20, treeSeen = [], farm = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-wsfb-'))
  const bot = new EventEmitter()
  bot.entity = { position: new Vec3(0.5, 64, 0.5), onGround: true, yaw: 0 }
  bot.time = { day: 3, timeOfDay: 6000 }; bot.health = 20; bot.food = 20; bot.username = 'fixer-test'
  bot.registry = { blocksArray: [], blocksByName: {}, blocksByStateId: {} }
  bot.world = { getBlockStateId: () => null }; bot.blockAt = () => null; bot.findBlocks = () => []
  bot.controlState = {}; bot.setControlState = () => {}; bot.clearControlStates = () => {}; bot.lookAt = async () => {}
  const gotos = []
  const base = {
    bot, goals: { GoalNear: class { constructor (x, y, z, r) { Object.assign(this, { x, y, z, r }) } } },
    v: (x, y, z) => new Vec3(x, y, z), flo: (p) => new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)),
    dist: (p) => bot.entity.position.distanceTo(p),
    logs: () => logs, planks: () => 0, items: () => [], freeSlots: () => freeSlots, isNight: () => false, skyVisible: () => true,
    toolTier: () => 3, check() {}, wait: async () => {}, say() {}, aborted: () => false, isAbort: () => false, stepDeadline: 0,
    chopTree: async () => 0,                                // a cut that finds no log (the real one stops at once with no free slot)
    goto: async (goal) => { gotos.push(goal); return { ok: true } },   // every walk arrives
    block: () => null,                                      // unloaded: the remembered trees count as maybe still there
  }
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  if (farm) api.treefarm = { farm: { has: () => true, harvest: async () => ({ ok: true, logs: farm.logs }) }, naturalPolicy: () => farm.policy }
  const prevReg = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')     // no shared registry here
  const G = require('../brain/autopilot/goals')(S, {}, api, () => {})
  G.state.home = [0, 64, 0]
  G.state.treeSeen = treeSeen
  require('../brain/autopilot/plan')(G, S, {}, api, () => {})
  const step = G.steps.find(s => s.id === 'wood-stock')
  return {
    G, step, gotos,
    dispose: () => { try { G.dispose && G.dispose() } catch {} ; if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg }
  }
}

test('a full bag: the wood-stock run walks to no remembered tree and says it has no room for a log', async () => {
  const r = rig({ logs: 2, freeSlots: 0, treeSeen: [[10, 64, 10]] })
  try {
    assert.ok(r.step, 'the wood-stock step exists')
    const ok = await r.step.run()
    assert.equal(ok, false, 'a run with no free slot for a log is a failure')
    assert.equal(r.gotos.length, 0, `the run walked to ${r.gotos.length} tree(s) with no free slot for a log`)
    assert.match(r.G.stepWhy || '', /no free slot for a log/, 'the fail reason is not recorded: ' + r.G.stepWhy)
  } finally { r.dispose() }
})

test('a full bag: the trees the run did not cut are not banned for 30 minutes', async () => {
  const r = rig({ logs: 2, freeSlots: 0, treeSeen: [[10, 64, 10]] })
  try {
    await r.step.run()
    assert.deepEqual(r.G.state.badTrees || [], [], 'a tree was banned although the bag had no room to cut it: ' + JSON.stringify(r.G.state.badTrees))
  } finally { r.dispose() }
})

test('control: a bag with room still walks to the remembered tree', async () => {
  const r = rig({ logs: 2, freeSlots: 20, treeSeen: [[10, 64, 10]] })
  try {
    await r.step.run()
    assert.equal(r.gotos.length, 1, 'the run did not walk to the remembered tree with room in the bag')
  } finally { r.dispose() }
})

test('control: a full bag still lets the tree farm harvest (the farm unloads into storage when the bag is full)', async () => {
  const r = rig({ logs: 18, freeSlots: 0, farm: { logs: 4, policy: { natural: false, why: 'test: the farm has grown trees' } } })
  try {
    const ok = await r.step.run()
    assert.equal(ok, true, 'the farm gave 4 logs with a full bag, so the run is ok: ' + r.G.stepWhy)
  } finally { r.dispose() }
})
