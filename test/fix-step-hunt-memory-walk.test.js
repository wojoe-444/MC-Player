// Work order step-hunt-memory (the stalls that came back after #396): a hunt whose walk got nowhere still attacked the cows in view. Underground
// the walk to a surface sighting has no path (dig: false) while the cows above the rock are still in view. run() then called S.kill on each,
// S.kill stands still for up to 25 s at a cow it cannot path to (the idle alarm), and run() counted every attempt as a kill, so the step came
// back ok after about a second and was picked again for the same cow.
// These tests drive the real step (run) on a made-up world: a lake from x=3 to x=40 (water at y 62-63), stone on the west shore where the
// bot stands at 0.5, 64, 0.5. The go-to's result is set per test: { ok: true } arrives, { ok: false, err: 'nopath' } gets nowhere.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')

// animals: the cows the bot can see, as [x, z] (the entity stands at x+0.5, 64, z+0.5); remembered: the sightings in its memory, as [x, z]
function rig({ animals = [], remembered = [], walk = { ok: true } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-hunt-memory-walk-'))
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
    goto: async (goal) => { walks.push(goal); return walk },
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

test('a walk that gets nowhere hunts nothing: the cow in view is not attacked, and the run fails so the picker cools the step', async () => {
  // the cow stands 25 blocks north on this side of the lake: in view, remembered, and not reached (the walk to its sighting has no path)
  const r = rig({ animals: [[1, 25]], remembered: [[1, 25]], walk: { ok: false, err: 'nopath' } })
  try {
    assert.equal(r.step.need(), true, 'a dry cow is remembered: the step is due')
    assert.equal(await r.step.run(), false, 'the run said ok after walking nowhere: it attacked the cow it never reached (kill ids ' + r.kills.map(e => e.id).join(',') + '), and the picker re-picks an ok step after about a second')
    assert.equal(r.kills.length, 0, 'the bot went after a cow its walk never reached')
  } finally { r.dispose() }
})

test('a walk that gets nowhere with no cow in view forgets the sighting: the step is not due again', async () => {
  const r = rig({ animals: [], remembered: [[1, 25]], walk: { ok: false, err: 'nopath' } })
  try {
    assert.equal(r.step.need(), true, 'a dry cow is remembered: the step is due')
    assert.equal(await r.step.run(), false, 'a walk that got nowhere should give up')
    assert.equal(r.step.need(), false, 'the sighting that could not be reached is still remembered, so the step is due again')
  } finally { r.dispose() }
})

test('a walk that arrives still hunts the dry cow in view', async () => {
  const r = rig({ animals: [[1, 25]], remembered: [[1, 25]], walk: { ok: true } })
  try {
    assert.equal(await r.step.run(), true, 'the walk arrived and the cow was hunted: the run should be ok')
    assert.deepEqual(r.kills.map(e => e.id), [1], 'the cow in view was not hunted after the walk arrived')
  } finally { r.dispose() }
})
