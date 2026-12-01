// Work order step-wood: a wood run leaves trees half-felled, and the logs that stand above the cut hang in the air. An earlier run cut the trunk
// and left these three logs on air. A later wood run starts on them (they are the nearest logs in sight), walks to each one, fails to reach any
// (its leaves hide them and no spot has a view), bans them, and returns failure. S.chopTree (brain/autopilot/skills.js) hands the logs still standing
// to the treefarm finisher (engine.finishRemnant) only when THIS pass cut a log (`if (cut)`), so a remnant left by an earlier run is never finished.
// The fix: the hand-off runs whenever logs of the tree still stand (the finisher refuses a living tree by itself), except after the time box ran out
// before any log was cut, which leaves the step to end as before.
// This drives the real wood step (G.steps) with the real S.chopTree, S.mine and S.approach on a made-up bot. Only the navigator and the finisher are
// faked: every walk fails, and the finisher takes down what stands in its world.
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const EE = require('events')
const { Vec3 } = require('vec3')
const makeSkills = require('../brain/autopilot/skills')
const makeGoals = require('../brain/autopilot/goals')

const key = (p) => `${p.x},${p.y},${p.z}`
const REMNANT = [new Vec3(4, 66, 3), new Vec3(4, 67, 3), new Vec3(4, 68, 3)]   // oak logs left standing on air by an earlier cut; the bot stands at (0.5, 64, 0.5)

function woodStep() {
  const bot = new EE(); bot.version = '1.21.6'; bot.entity = { position: new Vec3(0.5, 64, 0.5) }
  bot.inventory = { items: () => [], slots: [] }
  bot.pathfinder = { setMovements() {}, setGoal() {} }; bot.clickWindow = async () => {}; bot.equip = async () => {}; bot.unequip = async () => {}
  bot.registry = require('minecraft-data')('1.21.6')
  const world = new Map(REMNANT.map(p => [key(p), 'oak_log']))
  const finished = []                                             // the positions the finisher was asked about
  const nav = {
    reach: {}, nav: {},
    goto: async () => ({ ok: false, err: 'no path' }),             // no walk reaches a log of the remnant: its leaves hide them and no spot has a view
  }
  const api = {
    statePath: (f) => '/tmp/' + f, profile: { get: () => ({ role: 'hillclimber', steps: null }) }, log() {}, say() {}, nav,
    treefarm: {
      naturalPolicy: () => ({ natural: true, why: '' }),
      engine: { finishRemnant: async (ctx, pos) => {              // the finisher takes down what stands in the remnant
        finished.push([pos.x, pos.y, pos.z])
        let n = 0; for (const [k, nm] of [...world]) if (nm === 'oak_log') { world.set(k, 'air'); n++ }
        return { status: 'done', logs: n, left: 0 }
      } },
    },
  }
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  const blk = (p) => { const n = world.get(key(p)) || 'air'; return { name: n, position: new Vec3(p.x, p.y, p.z), boundingBox: n === 'air' ? 'empty' : 'block' } }
  S.block = blk; S.isAir = (b) => !b || b.name === 'air'
  S.check = () => {}                                              // no time box in this test: the remnant is the whole question
  S.ctx = { checkpoint() {}, sleep: async () => {}, aborted: false }   // the autopilot's task context: the finisher is only asked under one
  S.freeSlots = () => 20; S.pickup = async () => 0
  S.seen = () => REMNANT.filter(p => world.get(key(p)) === 'oak_log' && !S.banned('b' + key(p))).map(blk)
  S.canSee = () => true                                           // line of sight is not what this test is about
  S.digBlock = async (b) => { world.set(key(b.position), 'air'); return true }
  const G = makeGoals(S, {}, api, () => {})
  const wood = G.steps.find(s => s.id === 'wood')
  return { wood, world, finished }
}

test('a half-felled tree left by an earlier run is finished: the logs standing above the cut are handed to the finisher, not banned and left in the air', async () => {
  const { wood, world, finished } = woodStep()
  const ok = await wood.run()
  assert.deepStrictEqual(finished, [[4, 66, 3]], 'the finisher was never asked about the remnant: no log was cut in this run, so the hand-off was skipped')
  assert.strictEqual([...world.values()].filter(n => n === 'oak_log').length, 0, 'the logs of the remnant still stand in the air')
  assert.strictEqual(ok, true, 'the wood step reports the logs it got from the remnant')
})
