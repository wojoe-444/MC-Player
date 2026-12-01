// Work order step-wood-stock (third round, after PR #382): the wood-stock run walks home first when the bot is under cover (plan.js:
// `!S.skyVisible() && home()`: underground in the mine, or under a canopy). That walk passes no `escalate`, so S.goto defaults it to true.
// A walk home that the plain path cannot make then becomes nav's escalating go-to, which digs, bridges and pillars for up to eight minutes
// (S.goto: maxMs = max(120 s, 4 x ms), capped at 8 min). The step's five-minute time box is only checked between the step's own calls, so the
// run overruns it (the journal's timeouts at 309 s and 359 s) and idles under a stall alarm. #382 gave every walk to a tree escalate: false,
// but not this one. This drives the real wood-stock step (plan.js) with the real S.goto and S.chopTree on a made-up bot under cover and far
// from its home. Only the navigator is faked; it records the escalate flag of every go-to, and a plain go-to fails unless plainReach is set.
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const EE = require('events')
const { Vec3 } = require('vec3')
const makeSkills = require('../brain/autopilot/skills')
const makeGoals = require('../brain/autopilot/goals')
const makePlan = require('../brain/autopilot/plan')

const key = (p) => `${p.x},${p.y},${p.z}`
const TRUNK = [new Vec3(4, 64, 3), new Vec3(4, 65, 3), new Vec3(4, 66, 3)]     // oak logs; the bot stands at (0.5, 64, 0.5)
const HOME = [40, 64, 0]                                                       // the base, far away: the bot walks home first

function woodStockStep({ plainReach }) {
  const bot = new EE(); bot.version = '1.21.6'; bot.username = 'fixer-test'
  bot.entity = { position: new Vec3(0.5, 64, 0.5) }
  bot.inventory = { items: () => [], slots: [] }
  bot.pathfinder = { setMovements() {}, setGoal() {} }; bot.clickWindow = async () => {}; bot.equip = async () => {}; bot.unequip = async () => {}
  bot.registry = require('minecraft-data')('1.21.6')
  bot.time = { day: 3, timeOfDay: 6000 }; bot.health = 20; bot.food = 20
  const world = new Map(TRUNK.map(p => [key(p), 'oak_log']))
  const standing = () => TRUNK.filter(p => world.get(key(p)) === 'oak_log')
  const navCalls = []                                             // every go-to nav was asked for, and whether it was allowed to escalate
  const nav = {
    reach: {}, nav: {},
    goto: async (goal, opts) => {
      navCalls.push({ escalate: opts.escalate !== false })
      if (opts.escalate === false && !plainReach) return { ok: false, err: 'no path' }
      // a go-to that arrives: an escalating one digs its way to the goal; a goal with coordinates is reached there, others from the trunk's side
      bot.entity.position = goal.x != null ? new Vec3(goal.x, goal.y, goal.z) : new Vec3(3.5, 64, 2.5)
      return { ok: true }
    },
  }
  const api = { statePath: (f) => '/tmp/' + f, profile: { get: () => ({ role: 'hillclimber', steps: null }) }, log() {}, say() {}, treefarm: null, nav }
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  const blk = (p) => { const n = world.get(key(p)); return n ? { name: n, position: new Vec3(p.x, p.y, p.z), boundingBox: 'block' } : null }
  S.block = (p) => blk(p)
  S.isAir = (b) => !b
  S.check = () => {}; S.freeSlots = () => 20; S.pickup = async () => 0
  S.skyVisible = () => false                                      // under cover (a mine or a canopy): the step walks home first
  S.seen = () => standing().filter(p => !S.banned('b' + key(p))).map(blk)
  S.canSee = () => true                                           // line of sight is not what this test is about
  S.digBlock = async (b) => { world.delete(key(b.position)); return true }   // the cut itself
  bot.findBlocks = () => standing()                               // the trunks the wood-stock run looks for when the cut found nothing
  const G = makeGoals(S, {}, api, () => {})
  G.state.home = HOME.slice()
  makePlan(G, S, {}, api, () => {})
  const step = G.steps.find(s => s.id === 'wood-stock')
  return { step, G, navCalls, world }
}

test('the wood-stock step walks home from under cover without escalation: a walk home the plain path cannot make ends there instead of digging for minutes', async () => {
  const { step, G, navCalls, world } = woodStockStep({ plainReach: false })
  try {
    assert.ok(step, 'the wood-stock step exists')
    const ok = await step.run()
    assert.ok(navCalls.length > 0, 'the step made no walk at all')
    const escalating = navCalls.filter(c => c.escalate)
    assert.strictEqual(escalating.length, 0, `${escalating.length} of ${navCalls.length} go-tos in the wood-stock step were allowed to escalate (the walk home digs, bridges and pillars for up to eight minutes)`)
    assert.strictEqual(ok, false, 'no log was cut and the step says so')
    assert.strictEqual(world.size, 3, 'the trunk stands')
  } finally { G.dispose && G.dispose() }
})

test('control: when plain walks reach their goals, the wood-stock step walks home and fells the trunk', async () => {
  const { step, G, world } = woodStockStep({ plainReach: true })
  try {
    const ok = await step.run()
    assert.strictEqual(ok, true, 'the wood-stock step reports the logs it cut')
    assert.strictEqual(world.size, 0, 'the trunk is gone')
  } finally { G.dispose && G.dispose() }
})
