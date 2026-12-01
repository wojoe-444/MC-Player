// Work order step-wood: the wood step (no pickaxe in the bag) walks to a trunk with S.chopTree -> S.mine(cur, { dig: false }) -> S.approach. When the log is
// within reach but not in view, S.approach's "close but blocked" branch digs whatever block is on the ray to the log: leaves, but also dirt, stone,
// gravel. That branch ignores the `dig` flag, so the bot digs the hillside by hand to reach a trunk the step should walk around, and with no pickaxe
// a stone dig drops nothing (the cannot_harvest flag). The earlier fixes stopped nav's escalating go-to from digging; this branch was not covered.
// The fix: chopTree takes digTerrain (default on, as before); the wood step passes false, and S.approach then leaves terrain alone in that branch.
// Canopy (leaves) in the way is still cleared. This drives the real wood step (G.steps) with the real S.chopTree, S.mine and S.approach on a made-up
// bot. Only the navigator is faked: every walk fails (no path), so the only way to the log is to dig.
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const EE = require('events')
const { Vec3 } = require('vec3')
const makeSkills = require('../brain/autopilot/skills')
const makeGoals = require('../brain/autopilot/goals')

const key = (p) => `${p.x},${p.y},${p.z}`
const LOG = new Vec3(2, 64, 0)        // an oak log two blocks from the bot, which stands at (0.5, 64, 0.5): within reach, not in view
const WALL = new Vec3(1, 64, 0)       // the block between the bot's eye and the log

// wall: what stands between the bot and the log ('stone' or 'oak_leaves')
function woodStep(wall) {
  const bot = new EE(); bot.version = '1.21.6'; bot.entity = { position: new Vec3(0.5, 64, 0.5) }
  bot.inventory = { items: () => [], slots: [] }
  bot.pathfinder = { setMovements() {}, setGoal() {} }; bot.clickWindow = async () => {}; bot.equip = async () => {}; bot.unequip = async () => {}
  bot.registry = require('minecraft-data')('1.21.6')
  const world = new Map([[key(LOG), 'oak_log'], [key(WALL), wall]])
  const dug = []                                                  // the blocks the bot dug, in order
  const nav = {
    reach: {}, nav: {},
    goto: async () => ({ ok: false, err: 'no path' }),            // no walk finds a view of the log
  }
  const api = { statePath: (f) => '/tmp/' + f, profile: { get: () => ({ role: 'hillclimber', steps: null }) }, log() {}, say() {}, treefarm: null, nav }
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  const blk = (p) => { const n = world.get(key(p)) || 'air'; return { name: n, position: new Vec3(p.x, p.y, p.z), boundingBox: n === 'air' ? 'empty' : 'block' } }
  S.block = blk; S.isAir = (b) => !b || b.name === 'air'
  S.check = () => {}; S.freeSlots = () => 20; S.pickup = async () => 0
  S.seen = () => [LOG].filter(p => world.get(key(p)) === 'oak_log' && !S.banned('b' + key(p))).map(blk)
  // the wall is the first thing on the ray to the log, and the log is in view only once the wall is gone
  S.firstHit = () => world.get(key(WALL)) === 'air' ? null : blk(WALL)
  S.canSee = () => world.get(key(WALL)) === 'air'
  S.digBlock = async (b) => { dug.push(world.get(key(b.position))); world.set(key(b.position), 'air'); return true }
  const G = makeGoals(S, {}, api, () => {})
  return { wood: G.steps.find(s => s.id === 'wood'), dug, world }
}

test('the wood step does not dig the stone in the way of a trunk: with no pickaxe that dig drops nothing, and the trunk is not reached by it', async () => {
  const { wood, dug, world } = woodStep('stone')
  const ok = await wood.run()
  assert.deepStrictEqual(dug.filter(n => n === 'stone'), [], `the bot dug ${dug.filter(n => n === 'stone').length} stone block(s) by hand to see the trunk (dig: false was asked for)`)
  assert.strictEqual(world.get(key(WALL)), 'stone', 'the stone stands')
  assert.strictEqual(ok, false, 'no log was cut and the step says so')
})

test('control: leaves in the way of a trunk are still cleared by the wood step, and the trunk is felled', async () => {
  const { wood, dug, world } = woodStep('oak_leaves')
  const ok = await wood.run()
  assert.deepStrictEqual(dug, ['oak_leaves', 'oak_log'], 'the canopy in the way is cleared, then the trunk is cut')
  assert.strictEqual(world.get(key(LOG)), 'air', 'the trunk is gone')
  assert.strictEqual(ok, true, 'the wood step reports the logs it cut')
})
