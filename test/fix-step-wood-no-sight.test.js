// Work order step-wood (no log in sight): after #409 every wood run in the ozo journal ended "wood: no log in sight" in 11 to 17 milliseconds,
// from the same underground spot, and the bot never moved. S.chopTree cuts only the logs it can see from where the bot stands, and the wood step
// (goals.js ensureWoodForTools) never walks toward a tree it cannot see; wood-stock does walk to the trees it knows of. These tests drive the real
// wood step on a made-up world: the bot stands underground, a tree of three logs stands 20 blocks away on the surface, and only a walk brings
// the logs into sight. The chop is a stand-in that sees what is within six blocks, and the walk is a stand-in that moves the bot.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const EventEmitter = require('events')
const fs = require('fs'), os = require('os'), path = require('path')
const { Vec3 } = require('vec3')

// a tree on the surface, 20 blocks east of the bot; the bot is 30 blocks down in a cave with no sky above it
const TREE = () => [new Vec3(20, 64, 0), new Vec3(20, 65, 0), new Vec3(20, 66, 0)]

function rig({ logs = TREE(), walkOk = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-step-wood-no-sight-'))
  const bot = new EventEmitter()
  bot.entity = { position: new Vec3(0.5, 34, 0.5) }; bot.time = { day: 57, timeOfDay: 6000 }; bot.health = 5; bot.food = 20; bot.username = 'fixer-test'
  const world = { logs: logs.slice(), cut: 0 }
  // the logs loaded near the bot (mineflayer's findBlocks: nearest first within the distance, at most count)
  bot.findBlocks = ({ maxDistance = 16, count = 1 } = {}) => world.logs.filter(p => p.distanceTo(bot.entity.position) <= maxDistance).slice(0, count)
  const bans = new Map(), walked = []
  const base = {
    bot, goals: { GoalNear: class { constructor (x, y, z, r) { Object.assign(this, { x, y, z, r }) } } }, v: (x, y, z) => new Vec3(x, y, z),
    dist: () => 0, items: () => [], freeSlots: () => 20, isNight: () => false, skyVisible: () => false, toolTier: () => 0,
    check() {}, wait: async () => {}, say() {}, aborted: () => false, isAbort: () => false, count: () => 0,
    logs: () => world.cut, planks: () => 0, chopWhy: null, blockIds: () => [1],
    ban: (k, ms) => bans.set(k, ms), banned: (k) => bans.has(k),
    // a plain walk: it reaches a spot two blocks from the goal (where the logs are in sight), or it ends with no path
    goto: async (goal) => {
      walked.push({ x: goal.x, y: goal.y, z: goal.z })
      if (!walkOk) return { ok: false, err: 'no path' }
      bot.entity.position = new Vec3(goal.x - 2, goal.y, goal.z)
      return { ok: true }
    },
    // the chop cuts the logs it can see (within six blocks here); with none in sight it says so, as the real chop does
    chopTree: async () => {
      const seen = world.logs.filter(p => bot.entity.position.distanceTo(p) <= 6)
      if (!seen.length) { base.chopWhy = 'no log in sight'; return 0 }
      world.logs = world.logs.filter(p => !seen.includes(p)); world.cut += seen.length; base.chopWhy = null
      return seen.length
    },
  }
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  const prevReg = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')     // no shared registry here
  const G = require('../brain/autopilot/goals')(S, {}, api, () => {})
  G.state.home = [0, 64, 0]
  const wood = G.steps.find(s => s.id === 'wood')
  return {
    G, wood, world, walked, bans,
    dispose: () => { if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg },
  }
}

test('no log in sight underground: the wood step walks to the tree it cannot see and cuts its logs', async () => {
  const r = rig()
  try {
    const ok = await r.wood.run()
    assert.equal(r.walked.length, 1, 'the step never walked toward the tree it cannot see (the walks: ' + JSON.stringify(r.walked) + ')')
    assert.equal(r.walked[0].x, 20, 'the walk went to the wrong place: ' + JSON.stringify(r.walked[0]))
    assert.equal(ok, true, 'the walk brought the logs into sight, so the run gets wood: ' + r.G.stepWhy)
    assert.equal(r.world.cut, 3, 'the three logs were not cut')
  } finally { r.dispose() }
})

test('a walk that does not reach the tree says so, and later runs do not walk to that tree again', async () => {
  const r = rig({ walkOk: false })
  try {
    assert.equal(await r.wood.run(), false, 'a run with no wood is a failure')
    assert.match(r.G.stepWhy || '', /^wood: no log in sight; walk to the log at 20,64,0 ended: no path$/, 'the walk is not in the reason: ' + r.G.stepWhy)
    await r.wood.run()
    assert.equal(r.walked.length, 1, 'the second run walked to the same tree again: ' + JSON.stringify(r.walked))
  } finally { r.dispose() }
})

test('no log anywhere in the loaded world: the wood step fails at once and does not walk', async () => {
  const r = rig({ logs: [] })
  try {
    assert.equal(await r.wood.run(), false)
    assert.equal(r.walked.length, 0, 'it walked with no tree in reach')
    assert.equal(r.G.stepWhy, 'wood: no log in sight', 'the reason changed: ' + r.G.stepWhy)
  } finally { r.dispose() }
})
