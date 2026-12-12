// The gameplay decision (issue #449): a go-to that failed the plain way and would now dig walks a verified route instead, when the bot has met the obstacle before.
// Real mineflayer-pathfinder planner + real physics over a fake voxel world with stateful dig / place (test/reach.helpers.js), fixtures only.
//
// The plain planner's limit is simulated, honestly named: a search for a goal more than 25 blocks away "times out" (the live failure of brain/nav/README.md: "Took to long to decide path
// to goal"). Short searches (the vertices of a stored line, six blocks apart) are real and answer. The injected failure is in this file, not in the code under test.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const { Vec3 } = require('vec3')
const { goals } = require('./nav.helpers')
const { setup } = require('./reach.helpers')
const H = require('./travel.helpers')

const FAR = 25
async function rigWith(build, { mode = 'on', items, pos, tod = 1000, walkTwice = [], env = {} } = {}) {
  const r = await setup(build, { items: { cobblestone: 16, iron_pickaxe: 1, cooked_beef: 4, ...(items || {}) }, pos })
  const orig = r.nav.gotoOnce.bind(r.nav)
  r.injected = 0; r.follows = []
  r.nav.gotoOnce = async (goal, opts = {}) => {
    const p = r.bot.entity.position
    if (/verified route/.test(opts.label || '')) r.follows.push(opts.label)
    if (typeof goal.x === 'number' && Math.hypot(goal.x - p.x, goal.z - p.z) > FAR) { r.injected++; return { label: opts.label || 'there', ok: false, secs: 0, err: 'path search timed out' } }
    return orig(goal, opts)
  }
  r.dir = H.tmp('travel-use-')
  const api = { worldId: 'sim-travel-world', profile: { get: () => ({ name: 'ozogo444' }) }, statePath: (n) => path.join(r.dir, n), now: () => r.sim.now() }
  r.travel = require('../brain/nav/travel').attach({ api, bot: r.bot, nav: r.nav, goals, dir: path.join(r.dir, 'memory', 'travel'), log: (m) => r.logs.push(m), env })
  assert.ok(r.travel.net, 'identity: ' + r.travel.reason)
  r.nav.travel = r.travel; r.travel.start()
  if (mode) r.travel.setMode(mode)
  r.bot.time = { timeOfDay: tod }
  for (const j of walkTwice) { for (let k = 0; k < 2; k++) r.travel.net.recordJourney(H.journey(j.points, { mode: j.mode, from: j.from, to: j.to, foodDrop: 0, step: 2 })) }
  const baseClose = r.close
  r.close = () => { r.travel.stop(); baseClose() }
  return r
}

// A 3-high wall of stone bricks across x=20 from z=-30 to z=30; the way round is the open ground at z>30. The bot is at (0.5, 0.5), the target at (40.5, 0.5).
const wall = (sim) => {
  sim.floor(-30, -30, 60, 60, 63)
  for (let y = 64; y <= 66; y++) for (let z = -30; z <= 30; z++) sim.set(20, y, z, 'stone_bricks')
}
const DETOUR = { points: [[0.5, 64, 0.5], [0.5, 64, 36.5], [30.5, 64, 36.5], [40.5, 64, 0.5]], from: 'home', to: 'the far side' }
const GOAL = () => new goals.GoalBlock(40, 64, 0)
const back = (r) => { r.bot.entity.position = new Vec3(0.5, 64, 0.5); r.bot.entity.velocity = new Vec3(0, 0, 0) }

test('off by default: the go-to digs as it always did, the network learns nothing about obstacles and writes nothing', async () => {
  const r = await rigWith(wall, { mode: null, walkTwice: [DETOUR] })
  try {
    assert.equal(r.travel.mode(), 'off')
    const res = await r.run(GOAL(), { maxTicks: 4500 })
    assert.equal(res.ok, true, JSON.stringify(res) + '\n' + r.logs.slice(-8).join('\n'))
    assert.ok(r.log.dug.length >= 1, 'it dug through the wall: ' + r.log.dug.join(' '))
    assert.equal(res.via === 'verified-route', false)
    assert.equal(r.travel.use.status().considered, 0)
    assert.deepEqual(r.travel.net.data.obstacles, {})
  } finally { r.close() }
})

test('shadow: it works out what it would do, says so, and still digs', async () => {
  const r = await rigWith(wall, { mode: 'shadow', walkTwice: [DETOUR] })
  try {
    let res = await r.run(GOAL(), { maxTicks: 4500 })               // the first time: nothing is "recurring" yet
    assert.equal(res.ok, true, JSON.stringify(res)); assert.ok(r.log.dug.length >= 1)
    assert.equal(r.travel.use.status().notRecurring, 1)
    back(r); const dug = r.log.dug.length
    res = await r.run(GOAL(), { maxTicks: 4500 })
    assert.equal(res.ok, true, JSON.stringify(res))
    const st = r.travel.use.status()
    assert.equal(st.shadow, 1); assert.match(r.logs.join('\n'), /shadow: would prefer 1 verified leg/)
    assert.ok(r.log.dug.length > dug, 'shadow changes nothing: it dug again')
    assert.equal(r.follows.length, 0)
  } finally { r.close() }
})

test('on: the first time it digs; the second time it walks the verified route around the wall and digs nothing', async () => {
  const r = await rigWith(wall, { mode: 'on', walkTwice: [DETOUR] })
  try {
    let res = await r.run(GOAL(), { maxTicks: 4500 })
    assert.equal(res.ok, true, JSON.stringify(res)); assert.ok(r.log.dug.length >= 1, 'first meeting with the obstacle: the old way')
    assert.equal(r.travel.use.status().arrived, 0)
    await r.sim.run(null, 300)                                       // the wall is put back
    back(r); const dug = r.log.dug.length, placed = r.log.placed.length
    res = await r.run(GOAL(), { maxTicks: 4500 })
    assert.equal(res.ok, true, JSON.stringify(res) + '\n' + r.logs.slice(-10).join('\n'))
    assert.equal(res.via, 'verified-route')
    assert.equal(r.log.dug.length, dug, 'no block was dug the second time')
    assert.equal(r.log.placed.length, placed, 'none was placed')
    const p = r.bot.entity.position
    assert.ok(Math.hypot(p.x - 40.5, p.z - 0.5) < 1.5, 'ended at ' + p)
    assert.ok(Math.max(...[0].map(() => p.z)) < 5, 'and is back on the ground by the target')
    const st = r.travel.use.status()
    assert.equal(st.arrived, 1); assert.equal(st.invalidated, 0)
    assert.ok(r.follows.length >= 10, 'it walked the vertices: ' + r.follows.length)
    assert.ok(r.injected >= 1, 'the plain attempt really did fail first')
    for (const s of r.travel.net.segments()) assert.ok(s.ok >= 3, `${s.id} was walked again and the network knows: ${s.ok}`)
    assert.equal(r.travel.net.data.obstacles[Object.keys(r.travel.net.data.obstacles)[0]].solvedBy, 'verified-route')
    assert.equal(r.travel.net.segments().length, 1, 'and did not file the same trip twice')
  } finally { r.close() }
})

test('a blocked edge is invalidated at once, the way is not tried again in a loop, and the go-to still gets there (by the old way)', async () => {
  const r = await rigWith((sim) => {
    wall(sim)
    for (let y = 64; y <= 66; y++) for (let x = 21; x <= 60; x++) sim.set(x, y, 20, 'stone_bricks')        // the last stretch of the detour has been walled off since it was walked
  }, { mode: 'on', walkTwice: [DETOUR] })
  try {
    // two earlier failures to count as recurring
    r.travel.net.noteObstacle({ from: { x: 0.5, y: 64, z: 0.5 }, to: { x: 40.5, y: 64, z: 0.5 }, err: 'no path' })
    let res = await r.run(GOAL(), { maxTicks: 9000 })
    assert.equal(res.ok, true, JSON.stringify(res) + '\n' + r.logs.slice(-12).join('\n'))
    const st = r.travel.use.status()
    assert.equal(st.tried, 1, JSON.stringify(st))
    assert.equal(st.invalidated, 1); assert.equal(st.handedBack, 1)
    assert.ok(r.log.dug.length >= 1, 'with the route closed it dug, as it always did')
    const blocked = r.travel.net.segments().filter(s => s.blocked)
    assert.ok(blocked.length >= 1 && blocked.every(s => s.strikes === 1), 'invalidated once: ' + JSON.stringify(blocked.map(s => [s.id, s.strikes, s.blocked.reason])))
    const failedLegs = r.follows.length
    await r.sim.run(null, 300); back(r)
    res = await r.run(GOAL(), { maxTicks: 9000 })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(r.follows.length, failedLegs, 'the invalidated edge was not walked towards again')
    assert.equal(r.travel.use.status().tried, 1, 'and no second attempt was started: no verified route is left')
    assert.ok(r.travel.use.status().noRoute >= 1)
    for (const s of blocked) assert.equal(s.strikes, 1, 'nothing struck it a second time')
  } finally { r.close() }
})

test('too late in the day for the route: the bot keeps its old behaviour', async () => {
  const r = await rigWith(wall, { mode: 'on', walkTwice: [DETOUR], tod: 11300 })
  try {
    r.travel.net.noteObstacle({ from: { x: 0.5, y: 64, z: 0.5 }, to: { x: 40.5, y: 64, z: 0.5 } })
    const res = await r.run(GOAL(), { maxTicks: 4500 })
    assert.equal(res.ok, true, JSON.stringify(res)); assert.ok(r.log.dug.length >= 1)
    assert.equal(r.travel.use.status().late, 1); assert.equal(r.travel.use.status().tried, 0)
  } finally { r.close() }
})

test('with no food in the bag for the legs the route cost, it does not go', async () => {
  const r = await rigWith(wall, { mode: 'on', items: { cooked_beef: 0 }, walkTwice: [] })
  try {
    for (let k = 0; k < 2; k++) r.travel.net.recordJourney(H.journey(DETOUR.points, { from: 'home', to: 'the far side', foodDrop: 6, step: 2 }))
    r.travel.net.noteObstacle({ from: { x: 0.5, y: 64, z: 0.5 }, to: { x: 40.5, y: 64, z: 0.5 } })
    const res = await r.run(GOAL(), { maxTicks: 4500 })
    assert.equal(res.ok, true, JSON.stringify(res)); assert.ok(r.log.dug.length >= 1)
    assert.equal(r.travel.use.status().missing, 1); assert.equal(r.travel.use.status().tried, 0)
  } finally { r.close() }
})

test('a stop in the middle of the verified route ends it at once and leaves the network alone', async () => {
  const r = await rigWith(wall, { mode: 'on', walkTwice: [DETOUR] })
  try {
    r.travel.net.noteObstacle({ from: { x: 0.5, y: 64, z: 0.5 }, to: { x: 40.5, y: 64, z: 0.5 } })
    let res = null
    r.nav.goto(GOAL(), { label: 'far', ms: 3000 }).then(x => { res = x })
    await r.sim.run(() => res, 200)
    assert.equal(res, null, 'still walking')
    r.nav.stop('aborted')
    const t = await r.sim.run(() => res, 200)
    assert.ok(res && res.ok === false, JSON.stringify(res)); assert.ok(t.ticks < 120, 'ticks to stop ' + t.ticks)
    assert.equal(r.travel.net.segments().filter(s => s.blocked).length, 0, 'an abort is not an invalidation')
    assert.equal(r.log.dug.length, 0)
  } finally { r.close() }
})

// ---------------------------------------------------------------- stairs, with the real physics
const ridge = (sim) => {
  sim.floor(-30, -30, 60, 60, 63)
  sim.fill(15, 64, -30, 25, 68, 60, 'stone')                          // a 5-high ridge, all the way across
  for (let k = 0; k <= 4; k++) {                                       // stairs up on the west side (z 0..1) ...
    for (let z = 0; z <= 1; z++) {
      if (k) sim.fill(10 + k, 64, z, 10 + k, 64 + k - 1, z, 'stone')
      sim.set(10 + k, 64 + k, z, 'oak_stairs', { facing: 'east', half: 'bottom', shape: 'straight', waterlogged: false })
      sim.set(26 + k, 68 - k, z, 'oak_stairs', { facing: 'west', half: 'bottom', shape: 'straight', waterlogged: false })   // ... and down on the east side
      if (k) sim.fill(26 + k, 64, z, 26 + k, 68 - k - 1, z, 'stone')
    }
  }
}
const STAIRS = {
  points: [[0.5, 64, 0.5], [9.5, 64, 0.5], [10.5, 65, 0.5], [11.5, 66, 0.5], [12.5, 67, 0.5], [13.5, 68, 0.5], [14.5, 69, 0.5], [25.5, 69, 0.5], [26.5, 69, 0.5], [27.5, 68, 0.5], [28.5, 67, 0.5], [29.5, 66, 0.5], [30.5, 65, 0.5], [31.5, 64, 0.5], [40.5, 64, 0.5]],
  mode: (i, p) => ((p[0] > 10 && p[0] < 15) || (p[0] > 26 && p[0] < 31) ? 'stairs' : 'walk'), from: 'home', to: 'the far side'
}

test('stairs: the verified route climbs a ridge and comes down the other side, with no digging', async () => {
  const r = await rigWith(ridge, { mode: 'on', walkTwice: [STAIRS] })
  try {
    const modes = r.travel.net.segments().map(s => s.mode)
    assert.ok(modes.filter(m => m === 'stairs').length === 2, 'two stairs segments: ' + modes.join())
    r.travel.net.noteObstacle({ from: { x: 0.5, y: 64, z: 0.5 }, to: { x: 40.5, y: 64, z: 0.5 } })
    let maxY = 0
    r.bot.on('physicsTick', () => { maxY = Math.max(maxY, r.bot.entity.position.y) })
    const res = await r.run(GOAL(), { maxTicks: 4500 })
    assert.equal(res.ok, true, JSON.stringify(res) + '\n' + r.logs.slice(-12).join('\n'))
    assert.equal(res.via, 'verified-route'); assert.equal(r.log.dug.length, 0); assert.equal(r.log.placed.length, 0); assert.ok(r.injected >= 1)
    assert.ok(maxY >= 68.9, 'it went over the ridge: max y ' + maxY)
    assert.ok(Math.hypot(r.bot.entity.position.x - 40.5, r.bot.entity.position.z - 0.5) < 1.5)
  } finally { r.close() }
})

test('without a daylight reading a recurring obstacle cannot trigger a detour', async () => {
  const r = await rigWith(wall, { mode: 'on', walkTwice: [DETOUR], tod: null })
  try {
    r.travel.net.noteObstacle({ from: { x: 0.5, y: 64, z: 0.5 }, to: { x: 40.5, y: 64, z: 0.5 } })
    const res = await r.run(GOAL(), { maxTicks: 4500 })
    assert.equal(res.ok, true)
    assert.equal(r.travel.use.status().missing, 1)
    assert.equal(r.follows.length, 0)
  } finally { r.close() }
})
