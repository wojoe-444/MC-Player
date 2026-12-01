// Work order step-food: the food step failed 58 times in 84 runs for one bot and 20 in 23 for the other, and each failed run's journal
// line says only "fail". The run (brain/autopilot/goals.js) returns false when S.animals finds no passive animal it may hunt: none in the
// bot's view within 110 blocks, after the pen and work-zone filters. The journal cannot tell an absent herd from one out of sight, beyond
// range, penned or outside the work zone, and the digest cannot show whether food was missing. A failed run now records those counts and
// the bag's food in G.stepWhy, goals.js passes it to G.onStepEnd, and the journal's result line carries it. These tests drive the real
// food run() and G.step() in made-up flat worlds: the work zone is a 10-block circle round the origin, the bot stands at the origin.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')

// `entities` are the animals and mobs the bot knows of; `seen: false` = out of the bot's line of sight, `penned: true` = inside one of its pens
function rig({ food = 14, foodPoints = 0, rawFood = 0, entities = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-food-'))
  const bot = new EventEmitter()
  bot.entity = { position: new Vec3(0.5, 64, 0.5), onGround: true, yaw: 0 }
  bot.time = { day: 3, timeOfDay: 6000 }; bot.health = 20; bot.food = food; bot.username = 'fixer-test'
  bot.entities = {}
  entities.forEach((e, i) => { bot.entities[i + 1] = { id: i + 1, name: e.name, position: e.at, height: 1.4, seen: e.seen, penned: e.penned } })
  const kills = []
  const seen = (e) => e.seen !== false
  const penned = (e) => !!e.penned
  const base = {
    bot, goals: { GoalNear: class { constructor (x, y, z, r) { Object.assign(this, { x, y, z, r }) } }, GoalFollow: class { constructor (e, r) { Object.assign(this, { e, r }) } } },
    v: (x, y, z) => new Vec3(x, y, z), dist: (p) => bot.entity.position.distanceTo(p),
    foodPoints: () => foodPoints, rawFood: () => rawFood, items: () => [], count: () => 0, freeSlots: () => 20,
    isNight: () => false, skyVisible: () => true, toolTier: () => 3,
    // the real filter of S.animals (brain/autopilot/skills.js): passive kinds in range, not penned, in sight
    animals: (kinds = [], radius = 40) => Object.values(bot.entities).filter(e => kinds.includes(e.name) && e.position.distanceTo(bot.entity.position) <= radius && !penned(e) && seen(e)),
    canSee: (e) => seen(e), penned: (e) => penned(e),
    inZone: (p) => Math.hypot(p.x, p.z) <= 10,                           // the work zone: a 10-block circle round the origin
    kill: async (e) => { kills.push(e) },
    check() {}, wait: async () => {}, say() {}, progress() {}, aborted: () => false, isAbort: () => false, stepDeadline: 0,
  }
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  const prevReg = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')     // no shared registry here
  const G = require('../brain/autopilot/goals')(S, {}, api, () => {})
  G.state.home = [0, 64, 0]
  const step = G.steps.find(s => s.id === 'food')
  return {
    G, step, kills, bot, dir,
    dispose: () => { if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg }
  }
}

test('no passive animal it may hunt: the failed food run says what it saw (known, beyond range, penned, out of sight, outside the work zone) and the bag', async () => {
  const r = rig({ food: 14, entities: [
    { name: 'cow', at: new Vec3(5.5, 64, 0.5), seen: false },        // out of sight
    { name: 'cow', at: new Vec3(150.5, 64, 0.5) },                   // beyond 110 blocks
    { name: 'pig', at: new Vec3(3.5, 64, 0.5), penned: true },       // inside one of our pens
    { name: 'sheep', at: new Vec3(15.5, 64, 0.5) },                  // in view, but outside the work zone
    { name: 'zombie', at: new Vec3(4.5, 64, 0.5) },                  // not food
  ] })
  try {
    assert.ok(r.step, 'the food step exists')
    const ok = await r.step.run()
    assert.equal(ok, false, 'no animal to hunt at 14 food: the run is a failure')
    assert.equal(r.kills.length, 0, 'the bot went after an animal it may not hunt')
    assert.match(r.G.stepWhy || '', /no passive animal to hunt: 4 passive animals known, 1 beyond 110 blocks, 1 penned, 1 out of sight, 1 outside the work zone; bag 0 food points and 0 raw meat, food 14/,
      'the fail reason is not recorded: ' + r.G.stepWhy)
  } finally { r.dispose() }
})

test('no passive animal known at all: the failed run says so and gives the bag and the food level', async () => {
  const r = rig({ food: 12, foodPoints: 4, rawFood: 1, entities: [] })
  try {
    const ok = await r.step.run()
    assert.equal(ok, false, 'no animal known at 12 food: the run is a failure')
    assert.match(r.G.stepWhy || '', /no passive animal to hunt: 0 passive animals known, 0 beyond 110 blocks, 0 penned, 0 out of sight, 0 outside the work zone; bag 4 food points and 1 raw meat, food 12/,
      'the fail reason is not recorded: ' + r.G.stepWhy)
  } finally { r.dispose() }
})

test('hungry with no animal in sight the step hands over to explore, with no fail reason (unchanged)', async () => {
  const r = rig({ food: 8, entities: [] })
  try {
    const out = await r.step.run()
    assert.equal(out, 'explore', 'a hungry bot with no animal should explore')
    assert.ok(!r.G.stepWhy, 'an explore hand-over carries no fail reason: ' + r.G.stepWhy)
  } finally { r.dispose() }
})

test('a cow in view inside the work zone is hunted, and a run that hunts leaves no fail reason', async () => {
  const r = rig({ food: 14, entities: [{ name: 'cow', at: new Vec3(4.5, 64, 0.5) }] })
  try {
    const ok = await r.step.run()
    assert.equal(ok, true, 'a visible cow in the zone should make the run ok')
    assert.equal(r.kills.length, 1, 'the cow was not hunted')
    assert.ok(!r.G.stepWhy, 'an ok run carries no fail reason: ' + r.G.stepWhy)
  } finally { r.dispose() }
})

test('the journal result line for a failed food run carries the reason (the real step, the real journal hook)', async () => {
  const r = rig({ food: 14, entities: [] })
  const jdir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-food-journal-'))
  try {
    const clock = Date.parse('2026-12-01T09:00:00Z')
    const api = { bot: r.bot, statePath: (rel) => path.join(jdir, rel), now: () => clock, log() {}, botNames: new Set(), registryFile: path.join(jdir, 'registry.json') }
    r.bot._ap = { G: r.G }
    const m = require('../brain/journal')(api); m.start(); m._tick.hook()
    r.G.steps.length = 0; r.G.steps.push(r.step)
    await r.G.step()                                         // the food step fails; its reason goes to the journal's observer
    m._tick.collect()
    let lines = []
    try { lines = fs.readFileSync(path.join(jdir, 'journal', '2026-12-01.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) } catch {}
    m.stop()
    const res = lines.find(e => e.k === 'result' && e.step === 'food')
    assert.ok(res, 'the failed food step has no result line')
    assert.equal(res.out, 'fail')
    assert.match(res.why || '', /no passive animal to hunt: 0 passive animals known.*bag 0 food points and 0 raw meat, food 14/, 'the result line does not say why the food step failed')
  } finally { r.dispose() }
})

test('the food reason reaches the observer that records how the step ended (G.onStepEnd)', async () => {
  const r = rig({ food: 14, entities: [] })
  try {
    r.G.steps.length = 0; r.G.steps.push(r.step)             // the picker sees only the food step
    const ended = []
    r.G.onStepEnd = (x) => ended.push(x)
    await r.G.step()
    assert.equal(ended.length, 1, 'the step ended once')
    assert.equal(ended[0].step, 'food', 'the observer got the wrong step')
    assert.equal(ended[0].out, 'fail', 'and it failed')
    assert.match(ended[0].why || '', /no passive animal to hunt: 0 passive animals known/, 'the reason does not reach the observer: ' + ended[0].why)
  } finally { r.dispose() }
})
