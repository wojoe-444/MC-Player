// Work order step-coal: the coal step idles in autopilot (autopilot-stalled:coal, 115-125 s) and its runs end aborted at about 100-120 s or at the 240 s
// time box. The coal step gathers visible coal ore with S.gather, and S.gather passes no `escalate` to S.mine, so S.mine defaults it to true.
// A coal ore that no plain walk reaches then becomes an escalating go-to: S.approach calls S.goto, which calls nav's digging go-to
// (brain/nav/reach.js), and that digs, bridges and pillars for up to max(120 s, 4 x ms) with no step time box inside it. Each such ore costs
// minutes, and the watchdog kicks the step. The wood step (#376), the wood-stock step (#382) and the tool-kit table walk (#385) had the same
// mechanism and their walks now pass escalate: false.
// The fix: the coal step's gather walks are plain (escalate: false, passed through S.gather to S.mine). A coal ore no plain path reaches is then
// left, and the step goes on to its underground fallback as it does when no coal is in sight.
// This drives the real coal step (G.steps) with the real S.gather, S.mine, S.approach and S.goto on a made-up bot. Only the navigator and the
// underground descent are faked; the navigator records the escalate flag each go-to got.
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const EE = require('events')
const fs = require('fs'), os = require('os'), path = require('path')
const { Vec3 } = require('vec3')
const makeSkills = require('../brain/autopilot/skills')
const makeGoals = require('../brain/autopilot/goals')

const key = (p) => `${p.x},${p.y},${p.z}`
const COAL = new Vec3(4, 64, 3)       // one coal ore, in view of the bot at (0.5, 64, 0.5) and out of its reach; the bag holds no coal

// plainReach: a plain walk (escalate off) gets to the ore, because a path around the stone exists; otherwise only an escalating go-to digs its way there
function coalStep({ plainReach }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-step-coal-'))
  const bot = new EE(); bot.version = '1.21.6'; bot.entity = { position: new Vec3(0.5, 64, 0.5) }
  const bag = { coal: 0 }
  bot.inventory = { items: () => (bag.coal ? [{ name: 'coal', count: bag.coal }] : []), slots: [], emptySlotCount: () => 20 }
  bot.pathfinder = { setMovements() {}, setGoal() {} }; bot.clickWindow = async () => {}; bot.equip = async () => {}; bot.unequip = async () => {}
  bot.registry = require('minecraft-data')('1.21.6')
  const world = new Map([[key(COAL), 'coal_ore']])
  const navCalls = []                                             // every go-to nav was asked for, and whether it was allowed to escalate
  const nav = {
    reach: {}, nav: {},
    goto: async (goal, opts) => {
      navCalls.push({ escalate: opts.escalate !== false })
      if (opts.escalate === false && !plainReach) return { ok: false, err: 'no path' }
      // a plain walk that reaches the ore, or an escalating go-to that digs its way there through the stone
      bot.entity.position = new Vec3(3.5, 64, 2.5)
      return { ok: true }
    },
  }
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) }, log() {}, say() {}, treefarm: null, nav }
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  const blk = (p) => { const n = world.get(key(p)) || 'air'; return { name: n, position: new Vec3(p.x, p.y, p.z), boundingBox: n === 'air' ? 'empty' : 'block' } }
  S.block = blk; S.isAir = (b) => !b || b.name === 'air'
  S.check = () => {}; S.pickup = async () => 0
  S.seen = () => (world.get(key(COAL)) === 'coal_ore' && !S.banned('b' + key(COAL)) ? [blk(COAL)] : [])
  S.canSee = () => true                                           // line of sight is not what this test is about
  S.digBlock = async (b) => { world.set(key(b.position), 'air'); bag.coal++; return true }   // the cut itself: the ore becomes coal in the bag
  // the underground fallback: no staircase down from here, so it gives up at once (this test is about the walk to the ore)
  const M = { descend: async () => ({ ok: false, y: 64, reason: 'blocked' }) }
  const G = makeGoals(S, M, api, () => {})
  const coal = G.steps.find(s => s.id === 'coal')
  return { coal, navCalls, world, bag, G }
}

test('the coal step: an ore no plain walk reaches is not walked to with escalation, so nav does not dig and pillar its way there for minutes', async () => {
  const { coal, navCalls, world, bag, G } = coalStep({ plainReach: false })
  try {
    const ok = await coal.run()
    assert.ok(navCalls.length > 0, 'the coal step made no walk to the ore at all')
    const escalating = navCalls.filter(c => c.escalate)
    assert.strictEqual(escalating.length, 0, `${escalating.length} of ${navCalls.length} go-tos to the coal ore were allowed to escalate (nav digs, bridges and pillars for up to two minutes each, and the step idles)`)
    assert.strictEqual(ok, false, 'no coal was gathered and the step says so')
    assert.strictEqual(bag.coal, 0, 'coal came into the bag through an escalating walk')
    assert.strictEqual(world.get(key(COAL)), 'coal_ore', 'the ore stands')
  } finally { G.dispose && G.dispose() }
})

test('control: a coal ore a plain walk reaches is still mined by the coal step', async () => {
  const { coal, world, bag, G } = coalStep({ plainReach: true })
  try {
    await coal.run()
    assert.strictEqual(bag.coal, 1, 'the coal step did not mine the ore a plain walk reaches')
    assert.strictEqual(world.get(key(COAL)), 'air', 'the ore is gone')
  } finally { G.dispose && G.dispose() }
})
