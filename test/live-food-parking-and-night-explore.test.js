'use strict'
// Live LAN 62616 (Europe22k), Wave 17B on f48a1f8, 05:53-05:58Z. OzoGo444 was at y 23 with no home (st.home null) and almost no food:
//   1. the food step ran 4 times underground, where no passive animal lives, logged no reason, left the bag as it was, and the loop detector
//      in brain/autopilot/goals.js parked it: "loop: food ran 4 times with no change in the bag, parked for 15 min";
//   2. the bot later reached the surface with 0 food, and food stayed parked for the full 15 minutes;
//   3. with no home the picker's night and dawn rules were off (both need st.home), so the idle fallback explored about 230 blocks into the dusk
//      with 0 food, no bed and no pickaxe, and a zombie killed it at 05:58:48 (the same no-food, no-home chain was behind the 04:33 and 04:49 deaths).
// Two kinds of test here, both on the REAL goals.js (its food step, its picker, G.step and explore):
//   - unit scenarios on a made-up body (S), where the clock, the sky and the bag are set by hand;
//   - real-physics labs: the REAL body skills (brain/autopilot/skills.js: S.goto, S.kill, S.animals, S.skyVisible, S.pickup), the REAL mining
//     module (M.surface), the real Navigator, mineflayer-pathfinder and prismarine-physics (tools/ladderlab/world over test/nav.helpers),
//     offline, in virtual time. NOT modelled there: mobs that move or fight, hunger, damage, chunk loading, a server.
// Every fix has an in-file mutation check: goals.js is compiled with that one fix reverted, and the test that pins it must fail for its reason.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const Module = require('node:module')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')

const GOALS = '../brain/autopilot/goals'

// ---------------------------------------------------------------- mutants ----------------------------------------------------------------

// goals.js with text replaced (each [from, to] must be found), compiled from the changed source; the require cache is restored afterwards
function loadMutated(changes) {
  const file = require.resolve(GOALS)
  let source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  for (const [a, b] of changes) {
    assert.ok(source.includes(a), 'the mutation target is still in goals.js: ' + a)
    source = source.split(a).join(b)
  }
  const saved = require.cache[file]
  try {
    const copy = new Module(file, module)
    copy.filename = file
    copy.paths = Module._nodeModulePaths(path.dirname(file))
    copy._compile(source, file)
    copy.loaded = true
    return copy.exports
  } finally { if (saved) require.cache[file] = saved; else delete require.cache[file] }
}
const real = () => require(GOALS)

// each fix, reverted alone
const MUT = {
  // fix 1a: a hunt passes only when the bag gained food (reverted: any hunt passes, as before)
  huntGain: [['if (bagFood() > bag0) return true', 'if (hunted.length) return true']],
  // fix 1b: deep underground with no home, up first, else a clean fail with the reason (reverted: the old run underground)
  belowClimb: [['if (!st.home && !inField() && deepBelow()) {', 'if (false) {']],
  // fix 1c: underground at dusk or night with no home, no climb out into the dark
  belowNight: [['if (darkOrDusk()) { G.stepWhy = `food: underground', 'if (false) { G.stepWhy = `food: underground']],
  // fix 2a: a parked food step wakes once the bot is elsewhere with an empty bag
  wake: [['if ((G.cool[s.id] || 0) > t && !wakeParked(s.id)) return false', 'if ((G.cool[s.id] || 0) > t) return false']],
  // fix 2b: the loop signature of the food step carries underground / up
  sigPlace: [["(placeBound ? (deepBelow() ? '|below' : '|up') : '')", "''"]],
  // fix 2c: food picks 40 blocks apart are not one stuck spot
  samePlace: [['Math.hypot(p.at.x - at.x, p.at.y - at.y, p.at.z - at.z) <= PARK_MOVED', 'true']],
  // fix 3a: the idle fallback holds in the dark with no home
  nightHold: [["if (darkWithNoHome() && G.role !== 'assistant') {", 'if (false) {']],
  // fix 3b: the explore hand-over holds in the dark with no home
  handover: [['if (handover && darkWithNoHome()) {', 'if (false) {']],
  // fix 3c: dusk counts as dark for a bot with no home
  dusk: [['return dark || (tod != null && tod >= DUSK && tod < 12700)', 'return dark']],
}

// ---------------------------------------------------------------- unit rig ----------------------------------------------------------------

// A made-up body: `w` holds the world the test sets by hand (position, sky, night, bag, animals); S.goto moves the bot to the goal it is given
function rig({ load = real, pos = [0.5, 70.5, 0.5], sky = true, night = false, tod = 6000, food = 8, foodPoints = 0, rawFood = 0,
  animals = [], home = null, killCounts = true, kill = null, goSurface = null, realClock = false, onlyFood = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-food-night-'))
  const prevReg = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  const bot = new EventEmitter()
  bot.entity = { position: new Vec3(...pos), onGround: true, yaw: 0 }
  bot.time = tod == null ? undefined : { day: 3, timeOfDay: tod }
  bot.health = 20; bot.food = food; bot.username = 'OzoGo444'; bot.entities = {}
  const w = { sky, night, foodPoints, rawFood, animals: animals.map((a, i) => ({ id: 100 + i, name: a, position: bot.entity.position.offset(4, 0, 0), height: 1.4 })),
    stats: { killed: 0, dug: 0 }, kills: [], walks: [], climbs: 0, notes: [] }
  for (const e of w.animals) bot.entities[e.id] = e
  const base = {
    bot, v: (x, y, z) => new Vec3(x, y, z), flo: (p) => p.floored(), dist: (p) => bot.entity.position.distanceTo(p),
    goals: { GoalXZ: class { constructor (x, z) { Object.assign(this, { x, z }) } }, GoalNear: class { constructor (x, y, z, r) { Object.assign(this, { x, y, z, r }) } } },
    // realClock: the production reader (skills.js S.isNight is daylight.darkOutside(bot)), on whatever bot.time holds
    isNight: () => realClock ? require('../brain/autopilot/daylight').darkOutside(bot) : w.night,
    skyVisible: () => w.sky, foodPoints: () => w.foodPoints, rawFood: () => w.rawFood,
    items: () => [...(w.foodPoints ? [{ name: 'bread', count: w.foodPoints / 5 }] : []), ...(w.rawFood ? [{ name: 'beef', count: w.rawFood }] : [])],
    count: () => 0, freeSlots: () => 20, toolTier: () => 0, has: () => false,
    animals: () => w.animals.filter(e => bot.entities[e.id]), inZone: () => true, penned: () => false, canSee: () => true,
    kill: async (e) => { w.kills.push(e.name); if (kill) await kill(e, w, bot) },
    // the walk arrives: the bot stands at the goal
    goto: async (goal) => { w.walks.push([goal.x, goal.z]); bot.entity.position = new Vec3(goal.x + 0.5, bot.entity.position.y, goal.z + 0.5); return { ok: true } },
    check() {}, wait: async () => {}, say() {}, progress() {}, aborted: () => false, isAbort: () => false, stepDeadline: 0, nightHold: false,
  }
  if (killCounts) base.stats = w.stats
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const M = { goSurface: async () => { w.climbs++; return goSurface ? goSurface(w, bot) : 'stuck' } }
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  const G = load()(S, M, api, (tag, m) => { if (tag === 'GOAL') w.notes.push(m) })
  G.state.home = home
  const foodStep = G.steps.find(s => s.id === 'food')
  if (onlyFood) { G.steps.length = 0; G.steps.push(foodStep) }
  const ended = []
  G.onStepEnd = (x) => ended.push(x)
  // one pass of the picker after the step's cooldown has run out (the clock moved on): only the loop detector's park is left in force
  const again = async () => { if (!(G.parked && G.parked.food && G.cool.food === G.parked.food.until)) G.cool.food = 0; await G.step() }
  const move = (x, y, z, sky = w.sky) => { bot.entity.position = new Vec3(x, y, z); w.sky = sky }
  return { G, S, bot, w, ended, again, move, foodStep, dispose: () => { G.dispose(); if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg } }
}

// ---------------------------------------------------------------- unit: the Wave 17B chain ----------------------------------------------------------------

// y 23, no sky, no home, 0 food, hungry; no way up from here (the climb answers 'stuck'). Four picks, then the bot gets up 37 blocks (no further).
async function wave17b(load) {
  const r = rig({ load, pos: [100.5, 23, 100.5], sky: false, tod: 11000, food: 8 })
  try {
    for (let i = 0; i < 4; i++) await r.again()
    const below = r.ended.map(e => ({ out: e.out, why: e.why || null }))
    const walksBelow = r.w.walks.length
    const parkedBelow = !r.G.pick()
    r.move(100.5, 60, 100.5, true)                     // out under the sky, 37 blocks up, same x/z
    const picked = r.G.pick()
    const ranUp = picked ? (await r.G.step(), r.G.lastStep) : null
    return { below, walksBelow, parkedBelow, picked: picked && picked.id, ranUp, walksUp: r.w.walks.length - walksBelow, notes: r.w.notes }
  } finally { r.dispose() }
}

test('Wave 17B: food at y 23 with no home fails with the reason each time, and once out under the sky with 0 food it is due again at once', async () => {
  const o = await wave17b(real)
  assert.deepEqual(o.below.map(e => e.out), ['fail', 'fail', 'fail', 'parked'], 'three failed runs, then the loop detector parks it in place: ' + JSON.stringify(o.below))
  for (const e of o.below.slice(0, 3)) assert.match(e.why || '', /^food: underground \(y 23, no sky\) with no home and no animal down here; the way up \(stuck\) left it at 100,23,100/, 'a failed food run underground carries no reason: ' + e.why)
  assert.equal(o.walksBelow, 0, 'the food step wandered underground')
  assert.ok(o.parkedBelow, 'control: down where it was parked the park holds (no thrash in place)')
  assert.equal(o.picked, 'food', 'out under the sky with 0 food the food step stays parked for 15 min: ' + JSON.stringify(o.notes.slice(-3)))
  assert.ok(o.notes.some(n => /food: parked at 100,23,100 \(no sky\); now under the sky with no food in the bag: the park is lifted/.test(n)), 'no note says why the park was lifted')
  assert.equal(o.ranUp, 'food', 'the food step did not run once up')
  assert.ok(o.walksUp >= 1, 'up by day with no animal in sight, the hungry bot does not go looking')
})

test('mutation: without the park wake, food stays parked on the surface (Wave 17B step 2)', async () => {
  const o = await wave17b(() => loadMutated(MUT.wake))
  assert.equal(o.picked, null, 'the mutant should leave food parked')
})

test('mutation: without the underground check, food at y 23 runs as before and logs no underground reason (Wave 17B step 1)', async () => {
  const o = await wave17b(() => loadMutated(MUT.belowClimb))
  assert.ok(!o.below.slice(0, 3).some(e => /food: underground/.test(e.why || '')), 'the mutant still says underground: ' + JSON.stringify(o.below))
})

// the climb works: up first, then the cow in sight is hunted (the beef lands in the bag)
test('underground with no home by day: up first (one climb), then the animal in sight is hunted and the run passes', async () => {
  const r = rig({ pos: [5.5, 23, 5.5], sky: false, food: 8, animals: ['cow'],
    goSurface: (w, bot) => { bot.entity.position = new Vec3(5.5, 66, 5.5); w.sky = true; return true },
    kill: async (e, w, bot) => { delete bot.entities[e.id]; w.stats.killed++; w.rawFood += 2 } })
  try {
    assert.equal(await r.foodStep.run(), true)
    assert.equal(r.w.climbs, 1, 'no climb first')
    assert.deepEqual(r.w.kills, ['cow'])
    assert.ok(!r.G.stepWhy, 'a run that got food carries no fail reason: ' + r.G.stepWhy)
  } finally { r.dispose() }
})

// with a home G.step's own SURFACE climb does this (unchanged): the food run itself does not climb
test('control: with a home the food run itself does not climb (G.step climbs SURFACE steps for a bot with a home)', async () => {
  const r = rig({ pos: [5.5, 23, 5.5], sky: false, food: 12, home: [5, 64, 5] })
  try {
    assert.equal(await r.foodStep.run(), false)
    assert.equal(r.w.climbs, 0, 'the food run climbed with a home')
    assert.match(r.G.stepWhy || '', /^no passive animal to hunt/, 'the unchanged reason with a home')
  } finally { r.dispose() }
})

async function belowAtNight(load) {
  const r = rig({ load, pos: [5.5, 23, 5.5], sky: false, night: true, tod: 14000, food: 8 })
  try { const out = await r.foodStep.run(); return { out, climbs: r.w.climbs, why: r.G.stepWhy, walks: r.w.walks.length } } finally { r.dispose() }
}
test('underground at night with no home: no climb out into the dark; the run fails with the reason', async () => {
  const o = await belowAtNight(real)
  assert.equal(o.out, false)
  assert.equal(o.climbs, 0, 'it climbed out into the night')
  assert.equal(o.walks, 0)
  assert.match(o.why || '', /^food: underground \(y 23, no sky\) with no home and no animal down here; dark outside, not climbing out into the night/)
})
test('mutation: without the night check, the food run climbs out into the dark', async () => {
  const o = await belowAtNight(() => loadMutated(MUT.belowNight))
  assert.ok(o.climbs >= 1, 'the mutant should climb')
})

// ---------------------------------------------------------------- unit: a hunt that gets no food ----------------------------------------------------------------

async function huntNoFood(load, { killed = false } = {}) {
  const r = rig({ load, food: 12, animals: ['cow'], kill: async (e, w, bot) => { if (killed) { delete bot.entities[e.id]; w.stats.killed++ } } })
  try {
    const out = await r.foodStep.run()
    return { out, why: r.G.stepWhy, kills: r.w.kills }
  } finally { r.dispose() }
}
test('a cow in sight that S.kill never gets (out of reach): the run fails, with the reason, instead of passing', async () => {
  const o = await huntNoFood(real)
  assert.deepEqual(o.kills, ['cow'], 'the cow was not hunted')
  assert.equal(o.out, false, 'a hunt that got no food passed: the bag-unchanged parker sees four passes')
  assert.match(o.why || '', /^food: hunted 1 \(cow\), 0 killed, no food gained \(out of reach or got away\); bag 0 food points and 0 raw meat, food 12 at 0,70,0/)
})
test('a kill whose drop is not picked up: the run fails and says the drop was not picked up', async () => {
  const o = await huntNoFood(real, { killed: true })
  assert.equal(o.out, false)
  assert.match(o.why || '', /^food: hunted 1 \(cow\), 1 killed, no food gained \(the drop not picked up\)/)
})
test('control: a kill that puts beef in the bag passes with no fail reason', async () => {
  const r = rig({ food: 12, animals: ['cow'], kill: async (e, w, bot) => { delete bot.entities[e.id]; w.stats.killed++; w.rawFood += 1 } })
  try {
    assert.equal(await r.foodStep.run(), true)
    assert.ok(!r.G.stepWhy)
  } finally { r.dispose() }
})
test('control: a body that keeps no kill count passes a hunt as before (fails open: the bag alone cannot tell a miss)', async () => {
  const r = rig({ food: 12, animals: ['cow'], killCounts: false })
  try { assert.equal(await r.foodStep.run(), true) } finally { r.dispose() }
})
test('mutation: counting every chase as a hunt passes the run that got no food', async () => {
  const o = await huntNoFood(() => loadMutated(MUT.huntGain))
  assert.equal(o.out, true, 'the mutant should pass the empty hunt')
})

// ---------------------------------------------------------------- unit: the park and the place ----------------------------------------------------------------

// an empty clearing by day (food 12: not hungry enough to explore), the bag empty: three failed runs and the park; then the bot is elsewhere
async function clearingPark(load, { to = [50.5, 70.5, 0.5], bag = 0 } = {}) {
  const r = rig({ load, food: 12 })
  try {
    for (let i = 0; i < 4; i++) await r.again()
    const outs = r.ended.map(e => e.out)
    const stay = r.G.pick()
    r.w.foodPoints = bag
    r.move(...to)
    const after = r.G.pick()
    return { outs, stay: stay && stay.id, after: after && after.id }
  } finally { r.dispose() }
}
test('a park in an empty clearing holds there, and lifts once the bot is 50 blocks on with an empty bag', async () => {
  const o = await clearingPark(real)
  assert.deepEqual(o.outs, ['fail', 'fail', 'fail', 'parked'])
  assert.equal(o.stay, null, 'control: in the same clearing the park holds (no thrash)')
  assert.equal(o.after, 'food', '50 blocks on with nothing to eat, food stays parked for 15 min')
})
test('control: 30 blocks on (under the 40) the park holds', async () => {
  const o = await clearingPark(real, { to: [30.5, 70.5, 0.5] })
  assert.equal(o.after, null)
})
test('control: 50 blocks on with food in the bag the park holds (not starving)', async () => {
  const o = await clearingPark(real, { bag: 5 })
  assert.equal(o.after, null)
})
test('mutation: without the park wake, 50 blocks on food stays parked', async () => {
  const o = await clearingPark(() => loadMutated(MUT.wake))
  assert.equal(o.after, null)
})

// three runs down a cave, then out under the sky (the same x/z, 37 up): the fourth run is a new attempt, not the fourth of the same one
async function threeBelowOneUp(load) {
  const r = rig({ load, pos: [10.5, 23, 10.5], sky: false, tod: 9000, food: 8 })
  try {
    for (let i = 0; i < 3; i++) await r.again()
    r.move(10.5, 60, 10.5, true)
    await r.again()
    return r.ended.map(e => e.out)
  } finally { r.dispose() }
}
test('three underground food runs do not count toward parking the first run under the sky', async () => {
  const outs = await threeBelowOneUp(real)
  assert.deepEqual(outs.slice(0, 3), ['fail', 'fail', 'fail'])
  assert.notEqual(outs[3], 'parked', 'the first food run under the sky was parked by three runs in a cave: ' + JSON.stringify(outs))
})
test('mutation: without the underground/up mark in the loop signature, the first run under the sky is parked', async () => {
  const outs = await threeBelowOneUp(() => loadMutated(MUT.sigPlace))
  assert.equal(outs[3], 'parked')
})

// four failed food runs, each 50 blocks from the last (by day, not hungry enough to explore)
async function fourSpots(load) {
  const r = rig({ load, food: 12 })
  try {
    for (let i = 0; i < 4; i++) { r.move(0.5 + 50 * i, 70.5, 0.5); await r.again() }
    return r.ended.map(e => e.out)
  } finally { r.dispose() }
}
test('food runs 50 blocks apart are not one stuck spot: the fourth is not parked', async () => {
  const outs = await fourSpots(real)
  assert.deepEqual(outs, ['fail', 'fail', 'fail', 'fail'])
})
test('mutation: without the place check, the fourth run 150 blocks from the first is parked', async () => {
  const outs = await fourSpots(() => loadMutated(MUT.samePlace))
  assert.equal(outs[3], 'parked')
})
test('control: other steps keep the plain loop detector (the bag alone): a step run in four places is still parked', async () => {
  const r = rig({ food: 20, onlyFood: false })
  try {
    const step = { id: 'probe-step', need: () => true, run: async () => true }
    r.G.steps.length = 0; r.G.steps.push(step)
    for (let i = 0; i < 4; i++) { r.move(0.5 + 50 * i, 70.5, 0.5); r.G.cool['probe-step'] = 0; await r.G.step() }
    assert.equal(r.ended[3].out, 'parked')
  } finally { r.dispose() }
})

// ---------------------------------------------------------------- unit: nothing to do in the dark with no home ----------------------------------------------------------------

async function idle(load, opts) {
  const r = rig({ load, ...opts })
  try { r.G.steps.length = 0; await r.G.step(); return { last: r.G.lastStep, walks: r.w.walks.length, notes: r.w.notes } } finally { r.dispose() }
}
test('idle at night with no home: it waits out the dark where it is, no exploring', async () => {
  const o = await idle(real, { night: true, tod: 14000 })
  assert.equal(o.walks, 0, 'it explored into the night with no home')
  assert.equal(o.last, 'night-wait')
  assert.ok(o.notes.some(n => /^nothing to do at night \(no home\): waiting out the dark at 0,70,0, not exploring/.test(n)), JSON.stringify(o.notes))
})
test('idle at dusk (time 12300, before the night clock) with no home: it waits too', async () => {
  const o = await idle(real, { night: false, tod: 12300 })
  assert.equal(o.walks, 0)
  assert.equal(o.last, 'night-wait')
})
test('control: idle by day with no home it still explores', async () => {
  const o = await idle(real, { night: false, tod: 6000 })
  assert.ok(o.walks >= 1)
  assert.equal(o.last, 'explore')
})
test('control: no clock (bot.time missing, as in minimal mocks) reads as day through the real isNight: it explores', async () => {
  const o = await idle(real, { tod: null, realClock: true })
  assert.equal(o.last, 'explore')
  assert.ok(o.walks >= 1)
})
test('control: the real isNight at time 14000 holds the idle bot with no home', async () => {
  const o = await idle(real, { tod: 14000, realClock: true })
  assert.equal(o.last, 'night-wait')
  assert.equal(o.walks, 0)
})
test('mutation: without the hold, idle at night with no home explores', async () => {
  const o = await idle(() => loadMutated(MUT.nightHold), { night: true, tod: 14000 })
  assert.ok(o.walks >= 1)
})
test('mutation: without dusk, idle at time 12300 with no home explores', async () => {
  const o = await idle(() => loadMutated(MUT.dusk), { night: false, tod: 12300 })
  assert.ok(o.walks >= 1)
})

async function handover(load, opts) {
  const r = rig({ load, food: 8, ...opts })
  try { await r.again(); return { walks: r.w.walks.length, end: r.ended[0], fails: r.G.fails.food || 0 } } finally { r.dispose() }
}
test('hungry at night with no home and no animal in sight: no explore hand-over, a failed run with the reason', async () => {
  const o = await handover(real, { night: true, tod: 14000 })
  assert.equal(o.walks, 0, 'the food hand-over explored into the night')
  assert.equal(o.end.out, 'explore', 'the run itself still answers explore')
  assert.equal(o.fails, 1, 'the held hand-over must count as a failed run')
})
test('control: hungry by day with no home, the hand-over explores as before', async () => {
  const o = await handover(real, { night: false, tod: 6000 })
  assert.ok(o.walks >= 1)
  assert.equal(o.fails, 0)
})
test('mutation: without the hand-over check, the food hand-over explores at night', async () => {
  const o = await handover(() => loadMutated(MUT.handover), { night: true, tod: 14000 })
  assert.ok(o.walks >= 1)
})

// ---------------------------------------------------------------- real-physics labs ----------------------------------------------------------------

const { rig: navRig, mcData } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSafehand = require('../brain/safehand')
const losLib = require('../brain/los')
const { goals } = require('mineflayer-pathfinder')

// timers and Date.now on the lab's tick clock (50 ms a tick)
function virtualTime(context, sim, bot) {
  const began = Date.now()
  context.mock.method(Date, 'now', () => began + sim.now())
  const timers = new Set(), intervals = new Set()
  const realClearTimeout = global.clearTimeout, realClearInterval = global.clearInterval
  context.mock.method(global, 'setTimeout', (fn, ms = 0, ...args) => { const h = { at: sim.now() + Math.max(0, ms), fn, args, unref: () => h, ref: () => h, hasRef: () => false }; timers.add(h); return h })
  context.mock.method(global, 'clearTimeout', h => { if (!timers.delete(h)) realClearTimeout(h) })
  context.mock.method(global, 'setInterval', (fn, ms = 0, ...args) => { const h = { every: Math.max(1, ms), at: sim.now() + Math.max(1, ms), fn, args, unref: () => h, ref: () => h, hasRef: () => false }; intervals.add(h); return h })
  context.mock.method(global, 'clearInterval', h => { if (!intervals.delete(h)) realClearInterval(h) })
  bot.on('physicsTick', () => {
    for (const h of [...timers]) if (h.at <= sim.now() && timers.delete(h)) h.fn(...h.args)
    for (const h of [...intervals]) while (intervals.has(h) && h.at <= sim.now()) { h.at += h.every; h.fn(...h.args) }
  })
}

// one bot in a lab world with the real body skills, the real mining module and the given goals.js
async function world(context, { load = real, pos, build, food = 12, tod = 6000 }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-food-night-lab-'))
  const prevReg = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  context.after(() => { if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg; try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })
  const lab = await navRig({ make: makeLab, pos, bounds: { x0: -12, x1: 72, y0: 0, y1: 120, z0: -40, z1: 70 } }, sim => build(sim), { config: { escalate: true } })
  context.after(() => lab.close())
  const { sim, bot, nav } = lab
  sim.now = sim.now || (() => sim.ticks * 50)
  virtualTime(context, sim, bot)
  bot.time = { day: 3, timeOfDay: tod }
  bot.food = food
  bot.inventory.emptySlotCount = () => 30
  bot.clickWindow = async () => {}
  bot.closeWindow = () => {}
  bot.findBlock = (o) => { const p = bot.findBlocks({ ...o, count: 1 })[0]; return p ? bot.blockAt(p) : null }
  const walks = [], logs = []
  const navGoto = nav.goto.bind(nav)
  nav.goto = async (goal, opts = {}) => { const from = sim.cell().toArray(); const res = await navGoto(goal, opts); walks.push({ ok: res.ok, from, at: sim.cell().toArray(), label: opts.label }); return res }
  const tryGoto = (goal, label, ms, o = {}) => nav.goto(goal, { ...o, label, ms })
  const log = (tag, msg) => logs.push(`${sim.ticks} ${tag} ${msg}`)
  const api = {
    bot, ownerName: 'OGWO', goals, nav: { nav, reach: nav.reach, goto: (g, o) => nav.goto(g, o), gotoNear: (o) => nav.gotoNear(o), tryGoto }, safehand: makeSafehand({ bot }), tryGoto,
    gotoNear: (o) => nav.gotoNear(o), stopNav: () => { try { nav.stop('stopped') } catch {} }, canSee: (t) => losLib.canSee(bot, t),
    say: () => {}, log, statePath: (name) => path.join(dir, name), now: () => Date.now(), dir, profile: { get: () => ({ role: 'hillclimber', steps: null }) }
  }
  const S = require('../brain/autopilot/skills')({ bot, api, log })
  bot._lastResyncAt = Infinity; clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  S.resyncInventory = async () => {}
  const M = require('../brain/autopilot/mining')(S, api, log)
  const G = load()(S, M, api, log)
  G.state.home = null
  context.after(() => G.dispose())
  const ended = []
  G.onStepEnd = (x) => ended.push(x)
  // the bot's own moves, tick by tick (no teleport: every ground tick under 0.35 blocks, an airborne one under 0.52; the pathfinder's recentring
  // on an idle tick, onto a block centre, under 0.85, as the other autopilot labs allow; never more than a jump up in one tick)
  const ticks = []
  let last = bot.entity.position.clone()
  const snapped = (value, before) => value !== before && Math.abs(value - Math.floor(value) - 0.5) < 1e-9
  bot.on('physicsTick', () => {
    const p = bot.entity.position, idle = Object.values(bot.controlState).every(held => !held)
    ticks.push({ d: Math.hypot(p.x - last.x, p.z - last.z), dy: p.y - last.y, air: !!bot.controlState.jump || !bot.entity.onGround, recentred: idle && (snapped(p.x, last.x) || snapped(p.z, last.z)) })
    last = p.clone()
  })
  const walked = () => ticks.reduce((n, t) => n + t.d, 0)
  const unfair = () => ticks.filter(t => !(t.d < (t.recentred ? 0.85 : t.air ? 0.52 : 0.35) && t.dy < 0.65))
  const fair = () => unfair().length === 0
  async function drive(fn, maxTicks = 6000) {
    let done = false, value, error
    Promise.resolve().then(fn).then(x => { value = x }, e => { error = e }).finally(() => { done = true })
    await sim.run(() => done, maxTicks)
    assert.ok(done, 'the call did not finish within ' + maxTicks + ' ticks: ' + JSON.stringify(logs.slice(-12)))
    if (error) throw error
    return value
  }
  // one pass of the picker after the step's cooldown has run out; only the loop detector's park stays in force
  const again = () => drive(async () => { if (!(G.parked && G.parked.food && G.cool.food === G.parked.food.until)) G.cool.food = 0; await G.step() })
  return { sim, bot, nav, S, M, G, api, walks, logs, ended, walked, fair, unfair, drive, again }
}
const flat = (sim) => { sim.floor(-12, -40, 72, 70, 63, 'stone') }

// idle in an open stone field, no home: by night the real G.step holds the bot where it is; by day the real explore walks it away on the real pathfinder
async function idleLab(context, load, tod, passes = tod >= 12000 ? 3 : 1) {
  const L = await world(context, { load, pos: [30.5, 64, 14.5], build: flat, tod })
  L.G.steps.length = 0
  const from = L.bot.entity.position.clone()
  // three passes by night (a 5 s wait each); one by day (one explore: up to 8 headings of up to 40 s)
  for (let i = 0; i < passes; i++) await L.drive(() => L.G.step(), 8000)
  return { last: L.G.lastStep, walks: L.walks.length, walked: L.walked(), away: L.bot.entity.position.distanceTo(from), fair: L.fair(), unfair: L.unfair().slice(0, 5), logs: L.logs }
}
test('physics: idle at night (time 14000) with no home, three picker passes on the real body leave the bot where it stood', async (t) => {
  const o = await idleLab(t, real, 14000)
  assert.equal(o.last, 'night-wait')
  assert.equal(o.walks, 0, 'a go-to was started at night with no home')
  assert.ok(o.away < 0.5, 'the bot moved ' + o.away.toFixed(2) + ' blocks at night')
})
test('physics control: idle by day (time 6000) with no home, the real explore walks the bot away on the real pathfinder, fairly', async (t) => {
  const o = await idleLab(t, real, 6000)
  assert.equal(o.last, 'explore')
  assert.ok(o.walks >= 1)
  assert.ok(o.away > 10, 'explore by day walked only ' + o.away.toFixed(1) + ' blocks: ' + JSON.stringify(o.logs.slice(-6)))
  assert.ok(o.fair, 'a tick moved further than a walk can (teleport or flight): ' + JSON.stringify(o.unfair))
})
test('physics mutation: without the hold, the real explore walks the bot away at night', async (t) => {
  const o = await idleLab(t, () => loadMutated(MUT.nightHold), 14000, 1)
  assert.ok(o.away > 10, 'the mutant should walk at night')
})

// a cow standing on a 4-high stone pillar, in plain view and out of reach: the real S.kill chases it for 25 s (virtual) and gives up quietly.
// The ground is a 3-wide stone corridor 70 blocks long over open air (the pathfinder's search for the unreachable cow stays small; on an open
// field each replan searched thousands of cells and the lab took minutes of real time), the pillar in its middle lane.
const pillarCorridor = (sim) => { sim.floor(-2, 3, 68, 5, 63, 'stone'); sim.fill(9, 64, 4, 9, 67, 4, 'stone') }
async function cowOnPillar(context, load) {
  const L = await world(context, { load, pos: [4.5, 64, 4.5], food: 12, build: pillarCorridor })
  const cow = { id: 77, name: 'cow', type: 'mob', position: new Vec3(9.5, 68, 4.5), height: 1.4, width: 0.9, isValid: true }
  L.bot.entities[cow.id] = cow
  const first = await L.drive(() => L.G.steps.find(s => s.id === 'food').run(), 3000)
  const why = L.G.stepWhy
  L.G.steps.splice(0, L.G.steps.length, L.G.steps.find(s => s.id === 'food'))
  for (let i = 0; i < 4; i++) await L.again()
  const outs = L.ended.map(e => e.out)
  const stay = L.G.pick()
  // a real walk 50 blocks east on the real pathfinder: the bot is now elsewhere, its bag still empty
  const w = await L.drive(() => L.S.goto(new goals.GoalNear(56, 64, 4, 1), { dig: false, escalate: false, ms: 60000 }), 4000)
  const after = L.G.pick()
  return { first, why, outs, stay: stay && stay.id, walkOk: !!(w && w.ok), at: L.bot.entity.position.clone(), after: after && after.id, fair: L.fair(), unfair: L.unfair().slice(0, 5), logs: L.logs }
}
test('physics: a cow out of reach on a pillar: the real S.kill gets nothing, the food run fails with the reason; parked in place it holds, 50 blocks on it wakes', async (t) => {
  const o = await cowOnPillar(t, real)
  assert.equal(o.first, false, 'a hunt that got no food passed')
  assert.match(o.why || '', /^food: hunted 1 \(cow\), 0 killed, no food gained \(out of reach or got away\)/)
  assert.deepEqual(o.outs, ['fail', 'fail', 'fail', 'parked'])
  assert.equal(o.stay, null, 'control: in place the park holds')
  assert.ok(o.walkOk && o.at.x > 50, 'the real walk east did not arrive: ' + o.at)
  assert.equal(o.after, 'food', '50 blocks on with 0 food the food step stays parked')
  assert.ok(o.fair, 'a tick moved further than a walk can: ' + JSON.stringify(o.unfair))
})
test('physics mutation: counting the chase as a hunt passes the pillar-cow run', async (t) => {
  const L = await world(t, { load: () => loadMutated(MUT.huntGain), pos: [4.5, 64, 4.5], food: 12, build: pillarCorridor })
  L.bot.entities[77] = { id: 77, name: 'cow', type: 'mob', position: new Vec3(9.5, 68, 4.5), height: 1.4, width: 0.9, isValid: true }
  assert.equal(await L.drive(() => L.G.steps.find(s => s.id === 'food').run(), 3000), true)
})
test('physics mutation: without the park wake, 50 blocks on the pillar-cow park holds', async (t) => {
  const o = await cowOnPillar(t, () => loadMutated(MUT.wake))
  assert.equal(o.after, null)
})

// a sealed bedrock cave at y 23 (Wave 17B): no home, hungry, by day. The real M.surface finds no stair it may cut; the food run fails with the reason.
// Then the roof column over the bot is opened to the sky (the bot does not move): the real S.skyVisible flips and the parked food step wakes.
async function sealedCave(context, load) {
  // a 3x3x3 room in a bedrock box (y 22-26) under the stone field (y 63)
  const build = (sim) => { flat(sim); sim.fill(2, 22, 2, 6, 26, 6, 'bedrock'); for (let x = 3; x <= 5; x++) for (let y = 23; y <= 25; y++) for (let z = 3; z <= 5; z++) sim.clear(x, y, z) }
  const L = await world(context, { load, pos: [4.5, 23, 4.5], food: 8, build })
  L.G.steps.splice(0, L.G.steps.length, L.G.steps.find(s => s.id === 'food'))
  const sky0 = L.S.skyVisible()
  for (let i = 0; i < 4; i++) await L.again()
  const outs = L.ended.map(e => ({ out: e.out, why: e.why || null }))
  const stay = L.G.pick()
  for (let y = 26; y <= 63; y++) L.sim.clear(4, y, 4)
  const sky1 = L.S.skyVisible()
  const after = L.G.pick()
  return { sky0, sky1, outs, stay: stay && stay.id, after: after && after.id, at: L.bot.entity.position.clone(), dug: L.sim.dug.length, logs: L.logs }
}
test('physics: in a sealed cave at y 23 with no home the food run tries the real way up, fails with the reason, digs nothing; the sky opening overhead wakes the park', async (t) => {
  const o = await sealedCave(t, real)
  assert.equal(o.sky0, false, 'the lab cave is not sealed')
  assert.deepEqual(o.outs.map(e => e.out), ['fail', 'fail', 'fail', 'parked'], JSON.stringify(o.outs))
  for (const e of o.outs.slice(0, 3)) assert.match(e.why || '', /^food: underground \(y 23, no sky\) with no home and no animal down here; the way up \(false\) left it at 4,23,4/, 'the reason: ' + e.why)
  assert.equal(o.dug, 0, 'a block was dug')
  assert.equal(Math.floor(o.at.y), 23, 'the bot left the cave')
  assert.equal(o.stay, null, 'control: still sealed, the park holds')
  assert.equal(o.sky1, true, 'the opened column does not show the sky')
  assert.equal(o.after, 'food', 'under the open sky with 0 food the park holds')
})
test('physics mutation: without the underground check the sealed-cave food runs give no underground reason', async (t) => {
  const o = await sealedCave(t, () => loadMutated(MUT.belowClimb))
  assert.ok(!o.outs.some(e => /food: underground/.test(e.why || '')), JSON.stringify(o.outs))
})
