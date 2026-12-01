// Work order step-wood: the wood step runs only while the bot has no pickaxe (its need is tier('pickaxe') < 1), and it fells trees with S.chopTree.
// chopTree walks to each log with S.mine(cur, { dig: false }). S.mine defaults escalate to true, so a log that no plain path reaches becomes an
// escalating go-to (S.approach, S.goto, then nav.goto). nav's escalation digs, bridges and pillars whatever `dig` says (brain/nav/reach.js;
// skills.js S.goto says so). With no pickaxe in the bag it digs the stone in the way by hand: a dig that drops nothing (the cannot_harvest flag,
// held a stripped log), and each such log runs up to two minutes. That is how the step runs into its 240 s budget and sits idle.
// The fix: the wood step's ensureWoodForTools (brain/autopilot/goals.js) passes escalate: false, and chopTree passes it to S.mine. Other callers of
// chopTree (clearbox, the chat chop, wood-stock) keep the default.
// This drives the real wood step (G.steps) with the real S.chopTree, S.mine, S.approach and S.goto on a made-up bot. Only the navigator is faked;
// it records the escalate flag each go-to got.
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const EE = require('events')
const { Vec3 } = require('vec3')
const makeSkills = require('../brain/autopilot/skills')
const makeGoals = require('../brain/autopilot/goals')

const key = (p) => `${p.x},${p.y},${p.z}`
const TRUNK = [new Vec3(4, 64, 3), new Vec3(4, 65, 3), new Vec3(4, 66, 3)]      // oak logs; the bot stands at (0.5, 64, 0.5), out of reach of them

// plainReach: a plain walk (escalate off) gets to the trunk, because a path around the stone exists
function woodStep({ plainReach }) {
  const bot = new EE(); bot.version = '1.21.6'; bot.entity = { position: new Vec3(0.5, 64, 0.5) }
  bot.inventory = { items: () => [], slots: [] }
  bot.pathfinder = { setMovements() {}, setGoal() {} }; bot.clickWindow = async () => {}; bot.equip = async () => {}; bot.unequip = async () => {}
  bot.registry = require('minecraft-data')('1.21.6')
  const world = new Map(TRUNK.map(p => [key(p), 'oak_log']))
  const navCalls = []                                             // every go-to nav was asked for, and whether it was allowed to escalate
  const nav = {
    reach: {}, nav: {},
    goto: async (goal, opts) => {
      navCalls.push({ escalate: opts.escalate !== false })
      if (opts.escalate === false && !plainReach) return { ok: false, err: 'no path' }
      // a plain walk that reaches the trunk, or an escalating go-to that digs its way there through the stone
      bot.entity.position = new Vec3(3.5, 64, 2.5)
      return { ok: true }
    },
  }
  const api = { statePath: (f) => '/tmp/' + f, profile: { get: () => ({ role: 'hillclimber', steps: null }) }, log() {}, say() {}, treefarm: null, nav }
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  const blk = (p) => { const n = world.get(key(p)) || 'air'; return { name: n, position: new Vec3(p.x, p.y, p.z), boundingBox: n === 'air' ? 'empty' : 'block' } }
  S.block = blk; S.isAir = (b) => !b || b.name === 'air'
  S.check = () => {}; S.freeSlots = () => 20; S.pickup = async () => 0
  S.seen = () => TRUNK.filter(p => world.get(key(p)) === 'oak_log' && !S.banned('b' + key(p))).map(blk)
  S.canSee = () => true                                           // line of sight is not what this test is about
  S.digBlock = async (b) => { world.set(key(b.position), 'air'); return true }   // the cut itself
  const G = makeGoals(S, {}, api, () => {})
  const wood = G.steps.find(s => s.id === 'wood')
  return { wood, navCalls, world }
}

test('the wood step: a trunk no plain walk reaches is not walked to with escalation, so nav does not dig the stone in the way with no pickaxe', async () => {
  const { wood, navCalls, world } = woodStep({ plainReach: false })
  const ok = await wood.run()
  assert.ok(navCalls.length > 0, 'the wood step made no walk to the trunk at all')
  const escalating = navCalls.filter(c => c.escalate)
  assert.strictEqual(escalating.length, 0, `${escalating.length} of ${navCalls.length} go-tos to the trunk were allowed to escalate (nav digs, bridges and pillars for up to two minutes each)`)
  assert.strictEqual(ok, false, 'no log was cut and the step says so')
  assert.strictEqual([...world.values()].filter(n => n === 'oak_log').length, 3, 'the trunk stands')
})

test('control: a trunk a plain walk reaches is still felled by the wood step', async () => {
  const { wood, world } = woodStep({ plainReach: true })
  const ok = await wood.run()
  assert.strictEqual(ok, true, 'the wood step reports the logs it cut')
  assert.strictEqual([...world.values()].filter(n => n === 'oak_log').length, 0, 'the trunk is gone')
})
