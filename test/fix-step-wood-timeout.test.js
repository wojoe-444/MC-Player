// Work order step-wood: a wood run ends a tree half-felled. S.chopTree (brain/autopilot/skills.js) cuts a tree log by log, and only after that loop
// does it hand the logs still standing to the treefarm finisher (engine.finishRemnant, #318). The wood step has no budget of its own, so goals.js
// gives it the 240 s default. When that runs out in the middle of a tree, S.check throws StepTimeout inside the next S.mine; the exception leaves the
// loop, the finisher is never asked, and the logs above the cut stand on nothing (the reviewer's "hanging in the air"). The next wood run starts from
// them again. The fix: the StepTimeout is caught around the felling loop, the tree is still handed over, and the timeout is raised afterwards.
// This drives the real wood step (G.steps) with the real S.chopTree, S.mine, S.approach and S.goto on a made-up bot. Only the navigator and the
// finisher are faked; the time box is the one goals.js sets (S.stepDeadline), enforced by the real S.check.
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const EE = require('events')
const { Vec3 } = require('vec3')
const makeSkills = require('../brain/autopilot/skills')
const makeGoals = require('../brain/autopilot/goals')

const key = (p) => `${p.x},${p.y},${p.z}`
const TRUNK = [new Vec3(4, 64, 3), new Vec3(4, 65, 3), new Vec3(4, 66, 3), new Vec3(4, 67, 3)]   // oak logs in a column; the bot stands at (0.5, 64, 0.5)

function woodStep() {
  const bot = new EE(); bot.version = '1.21.6'; bot.entity = { position: new Vec3(0.5, 64, 0.5) }
  bot.inventory = { items: () => [], slots: [] }
  bot.pathfinder = { setMovements() {}, setGoal() {} }; bot.clickWindow = async () => {}; bot.equip = async () => {}; bot.unequip = async () => {}
  bot.registry = require('minecraft-data')('1.21.6')
  const world = new Map(TRUNK.map(p => [key(p), 'oak_log']))
  const finished = []                                             // the positions the finisher was asked about
  const nav = {
    reach: {}, nav: {},
    goto: async () => { bot.entity.position = new Vec3(3.5, 64, 2.5); return { ok: true } },     // a plain walk that reaches every log of the trunk
  }
  const api = {
    statePath: (f) => '/tmp/' + f, profile: { get: () => ({ role: 'hillclimber', steps: null }) }, log() {}, say() {}, nav,
    treefarm: {
      naturalPolicy: () => ({ natural: true, why: '' }),
      engine: { finishRemnant: async (ctx, pos) => {              // the finisher takes down what stands above the cut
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
  S.ctx = { checkpoint() {}, sleep: async () => {}, aborted: false }       // the autopilot's task context: S.check calls its checkpoint
  S.freeSlots = () => 20; S.pickup = async () => 0
  S.seen = () => TRUNK.filter(p => world.get(key(p)) === 'oak_log' && !S.banned('b' + key(p))).map(blk)
  S.canSee = () => true                                           // line of sight is not what this test is about
  let firstCut = true
  S.digBlock = async (b) => {                                     // the cut itself; the step's budget runs out during the first one
    world.set(key(b.position), 'air')
    if (firstCut) { firstCut = false; S.stepDeadline = 1 }
    return true
  }
  const G = makeGoals(S, {}, api, () => {})
  const wood = G.steps.find(s => s.id === 'wood')
  return { wood, world, finished, S }
}

test('the wood step runs out of time in the middle of a tree: the logs already cut are handed to the finisher, not left hanging, and the timeout still ends the step', async () => {
  const { wood, world, finished, S } = woodStep()
  S.stepDeadline = Date.now() + 60000                             // the time box goals.js sets before a step runs
  const err = await wood.run().then(() => null, e => e)
  assert.ok(err && err.name === 'StepTimeout', 'the step ends on its time budget: ' + (err ? err.name : 'no error'))
  assert.deepStrictEqual(finished, [[4, 65, 3]], 'the finisher was not asked about the half-felled tree: the logs above the first cut stand on nothing')
  assert.strictEqual([...world.values()].filter(n => n === 'oak_log').length, 0, 'the logs of the tree are not left standing')
})

test('control: a time box that runs out before any log of the tree is cut leaves the tree alone and does not ban its first log', async () => {
  const { wood, world, finished, S } = woodStep()
  S.stepDeadline = 1                                              // already over when the step starts
  const err = await wood.run().then(() => null, e => e)
  assert.ok(err && err.name === 'StepTimeout', 'the step ends on its time budget: ' + (err ? err.name : 'no error'))
  assert.deepStrictEqual(finished, [], 'nothing was cut, so there is nothing to finish')
  assert.strictEqual([...world.values()].filter(n => n === 'oak_log').length, 4, 'the tree stands whole')
  assert.strictEqual(S.banned('b' + key(TRUNK[0])), false, 'the first log is not banned for a time box that ran out')
})
