// Work order step-hunt-memory: hunt-memory idles and thrashes between goals, moving 0 blocks. The step (brain/autopilot/plan.js) has
// two faults about animals across open water, which its own comments say it must not hunt (a cow across the water drowned the bot):
//  1. need() counts any remembered animal, but run() walks only to a dry one and only looks at the four nearest. When those four are
//     across the water run() gives up in about 10 ms without moving, the memory keeps them, and the picker picks the step again each time
//     its cooldown ends: the fast fails and the goal-switch thrash in the journal.
//  2. After the walk the kill loop takes every cow within 40 blocks, dry or across the water. S.kill chases each one for up to 25 s; a cow
//     with no dry path leaves the bot standing still (the idle alarm, the step timeout), and each attempt is counted as a kill.
// These tests drive the real step (need and run) on a made-up world: a lake from x=3 to x=40 (water at y 62-63), stone on the west shore
// where the bot stands at 0.5, 64, 0.5.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')

// animals: the cows the bot can see, as [x, z] (the entity stands at x+0.5, 64, z+0.5); remembered: the sightings in its memory, as [x, z]
function rig({ animals = [], remembered = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-hunt-memory-'))
  const lake = (x) => x >= 3 && x <= 40
  const block = (x, y, z) => {
    const name = y >= 64 ? 'air' : (y >= 62 && lake(x) ? 'water' : 'stone')
    return { name, boundingBox: name === 'stone' ? 'block' : 'empty', position: new Vec3(x, y, z) }
  }
  const bot = new EventEmitter()
  bot.entity = { position: new Vec3(0.5, 64, 0.5), onGround: true, yaw: 0 }
  bot.time = { day: 3, timeOfDay: 2000 }
  bot.health = 20; bot.food = 20; bot.username = 'fixer-test'
  bot.entities = {}
  animals.forEach(([x, z], i) => { bot.entities[i + 1] = { id: i + 1, name: 'cow', position: new Vec3(x + 0.5, 64, z + 0.5), height: 1.4, isValid: true } })
  bot.registry = { blocksArray: [], blocksByName: {}, blocksByStateId: {} }
  bot.world = { getBlockStateId: () => null }
  bot.blockAt = (p) => block(p.x, p.y, p.z)
  bot.findBlocks = () => []
  bot.controlState = {}; bot.setControlState = () => {}; bot.clearControlStates = () => {}; bot.lookAt = async () => {}
  const walks = [], kills = []
  const base = {
    bot, _gotoNoShaft: true,                                            // plan.js does not wrap the go-to in the shaft code
    goals: { GoalNear: class { constructor (x, y, z, r) { Object.assign(this, { x, y, z, r }) } }, GoalNearXZ: class { constructor (x, z, r) { Object.assign(this, { x, z, r }) } }, GoalFollow: class { constructor (e, r) { Object.assign(this, { e, r }) } } },
    v: (x, y, z) => new Vec3(x, y, z), dist: (p) => bot.entity.position.distanceTo(p),
    block: (p) => block(p.x, p.y, p.z), isAir: (b) => !!b && b.name === 'air', isLiquid: () => false, isWaterish: (b) => !!b && b.name === 'water',
    passable: (b) => !!b && b.boundingBox === 'empty', solid: (b) => !!b && b.boundingBox === 'block',
    foodPoints: () => 0, rawFood: () => 0, items: () => [], count: () => 0, freeSlots: () => 20, toolTier: () => 3,
    isNight: () => false, skyVisible: () => true,
    goto: async (goal) => { walks.push(goal); return { ok: true } },     // the walk arrives where it is asked to go (the bot is not moved in the test)
    kill: async (e) => { kills.push(e) },
    pickup: async () => {},
    check() {}, wait: async () => {}, say() {}, aborted: () => false, isAbort: () => false, stepDeadline: 0,
  }
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  const prevReg = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')            // no shared registry here
  const G = require('../brain/autopilot/goals')(S, {}, api, () => {})
  G.state.home = [0, 64, 0]
  require('../brain/autopilot/plan')(G, S, {}, api, () => {})
  const step = G.steps.find(s => s.id === 'hunt-memory')
  G.state.animalSeen = remembered.map(([x, z]) => [x, 64, z, 'cow', Date.now()])
  return {
    G, step, walks, kills,
    dispose: () => { try { G.dispose && G.dispose() } catch {} ; if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg }
  }
}

test('only cows across open water are remembered: the step is not due, so it is not picked to fail again and again', async () => {
  const across = [[20, 0], [21, 0], [22, 0], [23, 0]]
  const r = rig({ animals: across, remembered: across })
  try {
    assert.ok(r.step, 'the hunt-memory step exists')
    assert.equal(r.step.need(), false, 'every remembered cow is across the open water: the step is due, runs, gives up in 10 ms, and is picked again')
    assert.equal(await r.step.run(), false, 'a run with only wet targets should give up')
    assert.equal(r.walks.length, 0, 'the bot walked toward a cow across the water')
  } finally { r.dispose() }
})

test('a dry cow fifth in the list is still walked to: four cows across the water in front of it do not make the run give up', async () => {
  const cows = [[20, 0], [21, 0], [22, 0], [23, 0], [1, 25]]
  const r = rig({ animals: cows, remembered: cows })
  try {
    assert.equal(r.step.need(), true, 'a dry cow is remembered: the step is due')
    assert.equal(await r.step.run(), true, 'the run gave up: its four nearest are across the water, and the dry cow behind them is never tried')
    assert.equal(r.walks.length, 1, 'the bot did not walk to the dry cow')
    assert.equal(r.walks[0].z, 25, 'the walk went to the wrong cow: ' + JSON.stringify(r.walks[0]))
  } finally { r.dispose() }
})

test('the kill after the walk takes only the cows on this side of the water', async () => {
  // id 1 is the dry cow the walk goes to; id 2 is across the lake, 20 blocks away: within the 40-block kill radius but not a cow to hunt
  const r = rig({ animals: [[1, 25], [20, 0]], remembered: [[1, 25]] })
  try {
    assert.equal(await r.step.run(), true, 'the dry cow was hunted: the run should be ok')
    assert.deepEqual(r.kills.map(e => e.id), [1], 'the bot went after a cow across the open water (kill ids ' + r.kills.map(e => e.id).join(',') + ')')
  } finally { r.dispose() }
})
