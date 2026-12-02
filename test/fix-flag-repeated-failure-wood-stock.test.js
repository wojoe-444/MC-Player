// Work order flag-repeated-failure: 307 of the 539 repeated_failure flags in the two journals name wood-stock as the last step, and 35 name tool-kit.
// The bursts were noPath events, not timeouts. The bots in the snapshots were under cover (y 22 and y 34) with a walk home that found no path.
// plan.js wood-stock then walks to up to four remembered trunks from under the roof. Each walk fails and bans its trunk for 30 minutes, but the
// walk home that starts the next run clears every ban (`st.badTrees = []`), so the same four trunks are walked to again run after run: 10 to 17
// noPath events in five minutes. The fix: a walk home that does not arrive means the trunks are no nearer from here, so the run walks to no trunk.
// These tests drive the real wood-stock run() (plan.js) on a made-up bot under cover, with its home on the surface. Every walk is a stand-in:
// the walk home and the walks to the trunk fail unless the test says they arrive.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')

// one trunk of three logs at x=10, z=10 on the surface; the bot stands 30 blocks down under a roof; its home is at 0,64,0 on the surface
const A = [new Vec3(10, 64, 10), new Vec3(10, 65, 10), new Vec3(10, 66, 10)]
const inTrunkA = (g) => Math.abs(g.x - 10) <= 2 && Math.abs(g.z - 10) <= 2

// `homeOk`: the walk home arrives; `trunkOk`: a walk to the trunk arrives
function rig ({ homeOk = false, trunkOk = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-flag-wsk-'))
  const bot = new EventEmitter()
  bot.entity = { position: new Vec3(0.5, 34, 0.5), onGround: true, yaw: 0 }
  bot.time = { day: 3, timeOfDay: 6000 }; bot.health = 5; bot.food = 20; bot.username = 'fixer-test'
  bot.registry = { blocksArray: [], blocksByName: {}, blocksByStateId: {} }
  bot.world = { getBlockStateId: () => null }; bot.blockAt = () => null
  bot.findBlocks = () => A.slice()                                // the logs loaded near the bot, the trunk's three
  bot.controlState = {}; bot.setControlState = () => {}; bot.clearControlStates = () => {}; bot.lookAt = async () => {}
  const walks = []                                                // every goal the run walked to, in order
  const base = {
    bot, goals: { GoalNear: class { constructor (x, y, z, r) { Object.assign(this, { x, y, z, r }) } } },
    v: (x, y, z) => new Vec3(x, y, z), flo: (p) => new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)),
    dist: (p) => bot.entity.position.distanceTo(p),
    logs: () => 2, planks: () => 0, items: () => [], freeSlots: () => 20, isNight: () => false, skyVisible: () => false,
    toolTier: () => 3, check() {}, wait: async () => {}, say() {}, aborted: () => false, isAbort: () => false, stepDeadline: 0,
    inZone: () => true, block: () => null,
    chopTree: async () => 0,                                      // no log in sight from under the roof: nothing cut here
    goto: async (goal) => {
      walks.push({ x: goal.x, y: goal.y, z: goal.z })
      const home = goal.x === 0 && goal.z === 0
      return (home ? homeOk : trunkOk && inTrunkA(goal)) ? { ok: true } : { ok: false, err: 'no path' }
    },
  }
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  const prevReg = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')     // no shared registry here
  const G = require('../brain/autopilot/goals')(S, {}, api, () => {})
  G.state.home = [0, 64, 0]
  G.state.treeSeen = []
  require('../brain/autopilot/plan')(G, S, {}, api, () => {})
  const step = G.steps.find(s => s.id === 'wood-stock')
  return {
    G, step, walks,
    dispose: () => { try { G.dispose && G.dispose() } catch {} ; if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg }
  }
}

test('under cover, a walk home that finds no path: the next run does not walk to the same unreachable trunk again', async () => {
  const r = rig({ homeOk: false, trunkOk: false })
  try {
    assert.ok(r.step, 'the wood-stock step exists')
    await r.step.run()
    await r.step.run()
    const toA = r.walks.filter(inTrunkA)
    assert.ok(toA.length <= 1, `two runs under cover walked to the same unreachable trunk ${toA.length} times (every walk home clears the 30-minute bans): ${JSON.stringify(r.walks)}`)
  } finally { r.dispose() }
})

test('control: under cover with a walk home that arrives, the run still walks to the trunk', async () => {
  const r = rig({ homeOk: true, trunkOk: false })
  try {
    await r.step.run()
    assert.ok(r.walks.filter(inTrunkA).length >= 1, 'the run did not walk to the trunk after reaching home: ' + JSON.stringify(r.walks))
  } finally { r.dispose() }
})
