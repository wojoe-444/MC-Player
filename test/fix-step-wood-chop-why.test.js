// Work order step-wood (the fail line): the wood step failed in about fifteen milliseconds on nearly every run, and the journal's result line
// says only "fail". The run gives no reason, so nobody can tell which branch got no wood: the tree farm that keeps natural trees (S.chopTree returns
// before it looks at a log), no free slot, no log in sight, or logs in sight that the felling loop cannot cut (above six blocks, banned, or no walk).
// The chop now records its reason in S.chopWhy, and the wood step passes it to G.stepWhy, which goes to the journal's result line (as the wood-stock
// step does). These tests drive the real S.chopTree on a made-up bot (only sight and the navigator are faked) and the real wood step in goals.js.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const EE = require('events')
const fs = require('fs'), os = require('os'), path = require('path')
const { Vec3 } = require('vec3')
const makeSkills = require('../brain/autopilot/skills')

const key = (p) => `${p.x},${p.y},${p.z}`
// a half-felled tree: its lower logs were cut, the three logs left stand seven to nine blocks above the bot and are the only logs in sight
const LEFTOVER = [71, 72, 73].map(y => new Vec3(2, y, 1))

function chopper({ logs = LEFTOVER, farm = null, freeSlots = 20 } = {}) {
  const bot = new EE(); bot.version = '1.21.6'; bot.entity = { position: new Vec3(0.5, 64, 0.5) }
  bot.inventory = { items: () => [], slots: [] }
  bot.pathfinder = { setMovements() {}, setGoal() {} }; bot.clickWindow = async () => {}; bot.equip = async () => {}; bot.unequip = async () => {}
  bot.registry = require('minecraft-data')('1.21.6')
  const world = new Map(logs.map(p => [key(p), 'oak_log']))
  const api = {
    statePath: (f) => '/tmp/' + f, profile: { get: () => ({ role: 'hillclimber', steps: null }) }, log() {}, say() {}, nav: { reach: {}, nav: {} },
    treefarm: farm ? { naturalPolicy: () => farm } : undefined,
  }
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  const blk = (p) => { const n = world.get(key(p)) || 'air'; return { name: n, position: new Vec3(p.x, p.y, p.z), boundingBox: n === 'air' ? 'empty' : 'block' } }
  S.block = blk; S.isAir = (b) => !b || b.name === 'air'
  S.ctx = { checkpoint() {}, sleep: async () => {}, aborted: false }
  S.freeSlots = () => freeSlots; S.pickup = async () => 0
  // what is in sight and not banned, nearest first (the real S.seen also needs a clear view; every log here has one)
  S.seen = () => logs.filter(p => world.get(key(p)) === 'oak_log' && !S.banned('b' + key(p)))
    .sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position)).map(blk)
  S.canSee = () => true
  S.goto = async () => ({ ok: false, err: 'no path' })          // no walk reaches a log here
  return { S }
}

test('a tree farm that keeps natural trees: the chop gives no log and says the farm kept them', async () => {
  const { S } = chopper({ farm: { natural: false, farm: true, grown: 5, why: 'the tree farm has 5 grown tree(s): harvest those; natural trees are kept' } })
  const got = await S.chopTree(4, { ms: 60000, escalate: false })
  assert.equal(got, 0, 'natural trees are kept, so no log is cut')
  assert.match(S.chopWhy || '', /^tree farm keeps natural trees: the tree farm has 5 grown tree/, 'the chop reason is not recorded: ' + S.chopWhy)
})

test('no free slot: the chop gives no log and says the bag has no free slot', async () => {
  const { S } = chopper({ freeSlots: 1 })
  const got = await S.chopTree(4, { ms: 60000, escalate: false })
  assert.equal(got, 0)
  assert.match(S.chopWhy || '', /no free slot/, 'the chop reason is not recorded: ' + S.chopWhy)
})

test('no log in sight: the chop gives no log and says so', async () => {
  const { S } = chopper({ logs: [] })
  const got = await S.chopTree(4, { ms: 60000, escalate: false })
  assert.equal(got, 0)
  assert.match(S.chopWhy || '', /no log in sight/, 'the chop reason is not recorded: ' + S.chopWhy)
})

test('logs in sight that the felling loop cannot cut: the chop says how many trees it tried and why it cut none', async () => {
  const { S } = chopper()
  const got = await S.chopTree(4, { ms: 60000, escalate: false })
  assert.equal(got, 0, 'the leftover logs are six or more blocks above the bot, so none is cut')
  // three starts (one per visible log of the half-felled tree), nine log checks above six blocks, no walk
  assert.match(S.chopWhy || '', /^no log cut: 3 tree\(s\) tried, 9 log\(s\) above six blocks, 0 banned, 0 walk\(s\) to a log/, 'the chop reason is not recorded: ' + S.chopWhy)
})

// ---- the wood step (goals.js ensureWoodForTools) passes the chop reason on ----
const { EventEmitter } = require('events')

function woodRig({ logs = 0, planks = 0, chop = 0, chopWhy = 'no log in sight' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-wood-chop-why-'))
  const bot = new EventEmitter()
  bot.entity = { position: new Vec3(0.5, 64, 0.5) }; bot.time = { day: 57, timeOfDay: 6000 }; bot.health = 20; bot.food = 20; bot.username = 'fixer-test'
  const base = {
    bot, goals: { GoalNear: class { constructor (x, y, z, r) { Object.assign(this, { x, y, z, r }) } } }, v: (x, y, z) => new Vec3(x, y, z),
    dist: () => 0, items: () => [], freeSlots: () => 20, isNight: () => false, skyVisible: () => true, toolTier: () => 0,
    check() {}, wait: async () => {}, say() {}, aborted: () => false, isAbort: () => false, count: () => 0,
    logs: () => logs, planks: () => planks, chopWhy: null,
    chopTree: async () => { base.chopWhy = chopWhy; return chop },     // what the real chop leaves behind when it cuts nothing
  }
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  const prevReg = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')     // no shared registry here
  const G = require('../brain/autopilot/goals')(S, {}, api, () => {})
  G.state.home = [0, 64, 0]
  const wood = G.steps.find(s => s.id === 'wood')
  return {
    G, wood,
    dispose: () => { if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg },
  }
}

test('the wood step that gets no wood says why: the chop reason reaches G.stepWhy', async () => {
  const r = woodRig({ chop: 0, chopWhy: 'no log cut: 3 tree(s) tried, 9 log(s) above six blocks, 0 banned, 0 walk(s) to a log' })
  try {
    assert.ok(r.wood, 'the wood step exists')
    const ok = await r.wood.run()
    assert.equal(ok, false, 'a run with no wood is a failure')
    assert.match(r.G.stepWhy || '', /^wood: no log cut: 3 tree\(s\) tried, 9 log\(s\) above six blocks/, 'the fail reason is not recorded: ' + r.G.stepWhy)
  } finally { r.dispose() }
})

test('a wood run that gets wood leaves no reason behind', async () => {
  const r = woodRig({ logs: 4, chop: 4 })
  try {
    const ok = await r.wood.run()
    assert.equal(ok, true, 'the chop cut four logs, so the run is ok')
    assert.ok(!r.G.stepWhy, 'an ok run carries no fail reason: ' + r.G.stepWhy)
  } finally { r.dispose() }
})

test('the reason of a failed wood step reaches the observer that records how the step ended (G.onStepEnd)', async () => {
  const r = woodRig({ chop: 0, chopWhy: 'no log in sight' })
  try {
    r.G.steps.length = 0
    r.G.steps.push({ ...r.wood, need: () => true })
    const ended = []
    r.G.onStepEnd = (x) => ended.push(x)
    await r.G.step()
    assert.equal(ended.length, 1, 'the step ended once')
    assert.equal(ended[0].out, 'fail', 'and it failed')
    assert.equal(ended[0].why, 'wood: no log in sight', 'the reason does not reach the observer: ' + JSON.stringify(ended[0]))
  } finally { r.dispose() }
})
