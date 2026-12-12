// Work order step-wood-stock (second round, PR #377 did not fix it): the wood-stock step idles for minutes under a stall alarm and leaves trees
// half-felled. Its tree walks (plan.js, the wood-stock run: S.chopTree and the walks to the trees it remembers) pass no `escalate`, so S.mine and
// S.goto default it to true. An escalating go-to is nav's digging, bridging and pillaring go-to: S.goto gives it up to two minutes for a 30 s walk
// (maxMs = max(120 s, 4 x ms)) and three minutes for a 45 s walk, and it digs the stone in the way whatever `dig` says. A trunk no plain path
// reaches therefore keeps the bot busy without moving, the watchdog kicks the step mid-felling, and the tree is left half felled (the journal's
// wood-stock aborts sit at about 120 s). The wood step had the same mechanism and fixed it in #376 (goals.js ensureWoodForTools passes escalate:
// false). The fix: the wood-stock run's walks to trees pass escalate: false, so a trunk no plain walk reaches fails at once and the step stops
// cleanly. This drives the real wood-stock step (plan.js) with the real S.chopTree, S.mine, S.approach and S.goto on a made-up bot. Only the
// navigator is faked; it records the escalate flag each go-to got.
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const EE = require('events')
const { Vec3 } = require('vec3')
const makeSkills = require('../brain/autopilot/skills')
const makeGoals = require('../brain/autopilot/goals')
const makePlan = require('../brain/autopilot/plan')

const key = (p) => `${p.x},${p.y},${p.z}`
const TRUNK = [new Vec3(4, 64, 3), new Vec3(4, 65, 3), new Vec3(4, 66, 3)]     // oak logs; the bot stands at (0.5, 64, 0.5), out of reach of them

// plainReach: a plain walk (escalate off) gets to the trunk; otherwise only an escalating go-to digs its way there
function woodStockStep({ plainReach, home = [20, 64, 0] }) {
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
      // a plain walk that reaches the trunk, or an escalating go-to that digs its way there through the stone
      bot.entity.position = new Vec3(3.5, 64, 2.5)
      return { ok: true }
    },
  }
  const api = { statePath: (f) => '/tmp/' + f, profile: { get: () => ({ role: 'hillclimber', steps: null }) }, log() {}, say() {}, treefarm: null, nav }
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  const blk = (p) => { const n = world.get(key(p)); return n ? { name: n, position: new Vec3(p.x, p.y, p.z), boundingBox: 'block' } : null }
  S.block = (p) => blk(p)
  S.isAir = (b) => !b
  S.check = () => {}; S.freeSlots = () => 20; S.pickup = async () => 0; S.skyVisible = () => true
  S.seen = () => standing().filter(p => !S.banned('b' + key(p))).map(blk)
  S.canSee = () => true                                           // line of sight is not what this test is about
  S.digBlock = async (b) => { world.delete(key(b.position)); return true }   // the cut itself
  bot.findBlocks = () => standing()                               // the trunks the wood-stock run looks for when the cut found nothing
  const G = makeGoals(S, {}, api, () => {})
  G.state.home = home // keep the walk controls outside the protected home box
  makePlan(G, S, {}, api, () => {})
  const step = G.steps.find(s => s.id === 'wood-stock')
  return { step, G, navCalls, world }
}

test('the wood-stock step: no walk to a tree is allowed to escalate, so a trunk no plain path reaches fails at once instead of nav digging for minutes', async () => {
  const { step, G, navCalls, world } = woodStockStep({ plainReach: false })
  try {
    assert.ok(step, 'the wood-stock step exists')
    const ok = await step.run()
    assert.ok(navCalls.length > 0, 'the step made no walk to the trunk at all')
    const escalating = navCalls.filter(c => c.escalate)
    assert.strictEqual(escalating.length, 0, `${escalating.length} of ${navCalls.length} go-tos to the trees were allowed to escalate (nav digs, bridges and pillars for up to two minutes each)`)
    assert.strictEqual(ok, false, 'no log was cut and the step says so')
    assert.strictEqual(world.size, 3, 'the trunk stands')
  } finally { G.dispose && G.dispose() }
})

test('control: a trunk a plain walk reaches is still felled by the wood-stock step', async () => {
  const { step, G, world, navCalls } = woodStockStep({ plainReach: true })
  try {
    const ok = await step.run()
    assert.ok(navCalls.length && navCalls.every(c => !c.escalate))
    assert.strictEqual(ok, true, 'the wood-stock step reports the logs it cut')
    assert.strictEqual(world.size, 0, 'the trunk is gone')
  } finally { G.dispose && G.dispose() }
})

test('the same reachable trunk inside the original home box stays intact', async () => {
  const { step, G, world, navCalls } = woodStockStep({ plainReach: true, home: [0, 64, 0] })
  try {
    assert.strictEqual(await step.run(), false)
    assert.strictEqual(world.size, 3)
    assert.ok(navCalls.every(c => !c.escalate))
  } finally { G.dispose && G.dispose() }
})
