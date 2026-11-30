// Work order step-wood-stock (the fail line): wood-stock failed 7 times in 13 runs, and the journal's result line says only "fail". The run
// gives no reason, so nobody can tell which branch failed: the tree farm harvest that gave 0 because natural trees are kept (the bootstrap
// rule, farm.naturalPolicy), or the walk to a remembered tree that was not reached (plan.js). The run now records its reason in G.stepWhy,
// goals.js passes it to G.onStepEnd, and the journal's result line carries it. These tests drive the real wood-stock run() in made-up
// worlds and check that a failed run says which branch failed and why, and that the journal records it.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')
const register = require('../brain/journal')

// a bot with a made-up bag of logs; `farm` = a tree farm that has a policy and a harvest that gives `logs`; `chop` = what the chopTree
// call gives; `reach` = whether a walk to a remembered tree arrives; `treeSeen` = the trees the bot remembers
function rig ({ logs = 0, planks = 0, farm = null, chop = 0, reach = false, treeSeen = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-wsw-'))
  const bot = new EventEmitter()
  bot.entity = { position: new Vec3(0.5, 64, 0.5), onGround: true, yaw: 0 }
  bot.time = { day: 3, timeOfDay: 6000 }; bot.health = 20; bot.food = 20; bot.username = 'fixer-test'
  bot.registry = { blocksArray: [], blocksByName: {}, blocksByStateId: {} }
  bot.world = { getBlockStateId: () => null }; bot.blockAt = () => null; bot.findBlocks = () => []
  bot.controlState = {}; bot.setControlState = () => {}; bot.clearControlStates = () => {}; bot.lookAt = async () => {}
  const base = {
    bot, goals: { GoalNear: class { constructor (x, y, z, r) { Object.assign(this, { x, y, z, r }) } } },
    v: (x, y, z) => new Vec3(x, y, z), flo: (p) => new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)),
    dist: (p) => bot.entity.position.distanceTo(p),
    logs: () => logs, planks: () => planks, items: () => [], freeSlots: () => 20, isNight: () => false, skyVisible: () => true,
    toolTier: () => 3, check() {}, wait: async () => {}, say() {}, aborted: () => false, isAbort: () => false, stepDeadline: 0,
    chopTree: async () => chop,
    goto: async () => ({ ok: reach }),
    block: () => null,                                   // unloaded: the remembered trees count as maybe still there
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
    G, step,
    dispose: () => { try { G.dispose && G.dispose() } catch {} ; if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg }
  }
}

const KEPT = { natural: false, farm: true, grown: 0, why: 'already 18 logs on me and the farm is still growing: natural trees are kept' }

test('the farm has nothing grown and natural trees are kept: the failed run says the farm gave 0 logs and why', async () => {
  const r = rig({ logs: 18, farm: { logs: 0, policy: KEPT } })
  try {
    assert.ok(r.step, 'the wood-stock step exists')
    const ok = await r.step.run()
    assert.equal(ok, false, 'the run with no wood from the farm is a failure')
    assert.match(r.G.stepWhy || '', /tree farm gave 0 logs \(already 18 logs on me/, 'the fail reason is not recorded: ' + r.G.stepWhy)
  } finally { r.dispose() }
})

test('no tree cut here and the one remembered tree not reached: the failed run says how many trees it tried', async () => {
  const r = rig({ logs: 2, chop: 0, reach: false, treeSeen: [[10, 64, 10]] })
  try {
    const ok = await r.step.run()
    assert.equal(ok, false, 'the run that reached no tree is a failure')
    assert.match(r.G.stepWhy || '', /no log cut here: 1 tree\(s\) tried, 0 reached/, 'the fail reason is not recorded: ' + r.G.stepWhy)
  } finally { r.dispose() }
})

test('a run that gets wood leaves no reason behind', async () => {
  const r = rig({ logs: 18, farm: { logs: 4, policy: KEPT } })
  try {
    const ok = await r.step.run()
    assert.equal(ok, true, 'the farm gave 4 logs, so the run is ok')
    assert.ok(!r.G.stepWhy, 'an ok run carries no fail reason: ' + r.G.stepWhy)
  } finally { r.dispose() }
})

test('the step reason reaches the observer that records how the step ended (G.onStepEnd)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-wsw-goal-'))
  const bot = new EventEmitter()
  bot.entity = { position: new Vec3(0.5, 64, 0.5) }; bot.time = { day: 57, timeOfDay: 6000 }; bot.health = 20; bot.food = 20; bot.username = 'fixer-test'
  const base = {
    bot, goals: { GoalNear: class { constructor (x, y, z, r) { Object.assign(this, { x, y, z, r }) } } }, v: (x, y, z) => new Vec3(x, y, z),
    dist: () => 0, items: () => [], freeSlots: () => 20, isNight: () => false, skyVisible: () => true, toolTier: () => 3,
    check() {}, wait: async () => {}, say() {}, aborted: () => false, isAbort: () => false, count: () => 0,
  }
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  const prevReg = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  try {
    const G = require('../brain/autopilot/goals')(S, {}, api, () => {})
    G.state.home = [0, 64, 0]
    G.steps.length = 0
    G.steps.push({ id: 'wood-stock', need: () => true, cool: 90000, run: async () => { G.stepWhy = 'tree farm gave 0 logs (test reason)'; return false } })
    const ended = []
    G.onStepEnd = (r) => ended.push(r)
    await G.step()
    assert.equal(ended.length, 1, 'the step ended once')
    assert.equal(ended[0].out, 'fail', 'and it failed')
    assert.equal(ended[0].why, 'tree farm gave 0 logs (test reason)', 'the reason the step gave does not reach the observer')
  } finally { if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg }
})

test('the journal result line carries the reason a failed step gave', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-wsw-journal-'))
  const bot = new EventEmitter(); bot.username = 'fixer-test'; bot.time = { day: 57 }
  const clock = Date.parse('2026-11-10T22:30:00Z')
  const api = { bot, statePath: (rel) => path.join(dir, rel), now: () => clock, log() {}, botNames: new Set(), registryFile: path.join(dir, 'registry.json') }
  bot._ap = { G: {} }
  const m = register(api); m.start()
  bot._ap.G.onStepEnd({ step: 'wood-stock', out: 'fail', ms: 45000, why: 'tree farm gave 0 logs (already 18 logs on me)' })
  m._tick.collect()
  let lines = []
  try { lines = fs.readFileSync(path.join(dir, 'journal', '2026-11-10.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) } catch {}
  m.stop()
  const res = lines.find(e => e.k === 'result' && e.step === 'wood-stock')
  assert.ok(res, 'the failed step has a result line')
  assert.equal(res.out, 'fail')
  assert.match(res.why || '', /tree farm gave 0 logs \(already 18 logs on me\)/, 'the result line does not say why the step failed')
})
