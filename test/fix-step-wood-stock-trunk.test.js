// Work order step-wood-stock: a wood-stock run that cuts no tree walks to up to four trunks (plan.js, the trees loop). The logs it gets from
// bot.findBlocks come nearest to home first, and the logs of one trunk are next to each other in that list. The loop took the first four
// entries of the list, so one unreachable trunk was walked to three or four times in the same run: a walk that failed marks the trunk in
// st.badTrees, but bad() was read only once, before the loop. Each of those walks stands in a path search until its budget ends (the stall
// the alarms show). The fix: the loop checks bad() as it goes, so every try in a run goes to a trunk that no earlier walk in that run failed to reach.
// These tests drive the real wood-stock run() on a made-up bot. Only the navigator is faked: a walk fails unless the test says it arrives.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')

// one trunk of three logs at x=10, z=10 (the nearest logs to home), and one log of another trunk at x=-30, z=-30; findBlocks lists them nearest to home first
const A = [new Vec3(10, 64, 10), new Vec3(10, 65, 10), new Vec3(10, 66, 10)]
const B = [new Vec3(-30, 64, -30)]

// a bot with the logs `found` in its findBlocks; `reachable(goal)` says whether a walk arrives; `chop` = the logs a cut gives once a walk arrived
function rig ({ found, reachable = () => false, chop = 0 }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-wsk-trunk-'))
  const bot = new EventEmitter()
  bot.entity = { position: new Vec3(0.5, 64, 0.5), onGround: true, yaw: 0 }
  bot.time = { day: 3, timeOfDay: 6000 }; bot.health = 20; bot.food = 20; bot.username = 'fixer-test'
  bot.registry = { blocksArray: [], blocksByName: {}, blocksByStateId: {} }
  bot.world = { getBlockStateId: () => null }; bot.blockAt = () => null
  bot.findBlocks = () => found.slice()
  bot.controlState = {}; bot.setControlState = () => {}; bot.clearControlStates = () => {}; bot.lookAt = async () => {}
  const walks = []                                                   // every goal the run walked to, in order
  const base = {
    bot, goals: { GoalNear: class { constructor (x, y, z, r) { Object.assign(this, { x, y, z, r }) } } },
    v: (x, y, z) => new Vec3(x, y, z), flo: (p) => new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)),
    dist: (p) => bot.entity.position.distanceTo(p),
    logs: () => 2, planks: () => 0, items: () => [], freeSlots: () => 20, isNight: () => false, skyVisible: () => true,
    toolTier: () => 3, check() {}, wait: async () => {}, say() {}, aborted: () => false, isAbort: () => false, stepDeadline: 0,
    inZone: () => true, block: () => null,
    chopTree: async () => (walks.length ? chop : 0),                 // no log in sight before the trees loop; after a walk arrived, `chop`
    goto: async (goal) => { walks.push({ x: goal.x, y: goal.y, z: goal.z }); return reachable(goal) ? { ok: true } : { ok: false, err: 'no path' } },
  }
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  const prevReg = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')           // no shared registry here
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

// the walks whose goal stands within the column of trunk A (x 10, z 10, the same +-2 the bad-tree check uses)
const toTrunkA = (walks) => walks.filter(g => Math.abs(g.x - 10) <= 2 && Math.abs(g.z - 10) <= 2)

test('a run whose walk to a trunk failed does not walk to that trunk again: its other logs stand in the same column', async () => {
  const r = rig({ found: [A[0], A[1], A[2], B[0]] })
  try {
    const ok = await r.step.run()
    assert.equal(ok, false, 'no tree is reached, so the run fails')
    assert.equal(toTrunkA(r.walks).length, 1, `the run walked to the same unreachable trunk ${toTrunkA(r.walks).length} times: ${JSON.stringify(r.walks)}`)
  } finally { r.dispose() }
})

test('the run still tries the next trunk after the one it could not reach', async () => {
  const r = rig({ found: [A[0], A[1], A[2], B[0]] })
  try {
    await r.step.run()
    assert.equal(r.walks.length, 2, 'the run should walk to the trunk at -30,-30 after the trunk at 10,10 failed: ' + JSON.stringify(r.walks))
  } finally { r.dispose() }
})

test('control: a trunk a walk reaches is cut, and the run is ok', async () => {
  const r = rig({ found: [A[0], A[1], A[2], B[0]], reachable: (g) => g.x === 10 && g.z === 10, chop: 1 })
  try {
    const ok = await r.step.run()
    assert.equal(ok, true, 'the walk to the reachable trunk cut a log, so the run is ok')
    assert.equal(r.walks.length, 1, 'the reachable trunk is the only one walked to')
  } finally { r.dispose() }
})

test('control: a run tries at most four trunks, one walk each', async () => {
  const far = [0, 1, 2, 3, 4, 5].map(i => new Vec3(8 + 6 * i, 64, 0))    // six trunks, six blocks apart: none shares a column
  const r = rig({ found: far })
  try {
    const ok = await r.step.run()
    assert.equal(ok, false, 'no tree is reached')
    assert.equal(r.walks.length, 4, 'the run walked ' + r.walks.length + ' times, not four')
  } finally { r.dispose() }
})
