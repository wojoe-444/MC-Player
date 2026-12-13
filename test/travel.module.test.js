// The travel network as brain/nav loads it (issue #449): wiring, identity and isolation, the switches, the boat, and the rules the source must keep by construction.
// Real scheduler, real safehand and the real pathfinder over the fake world (like test/nav.module.test.js); the stub-navigator tests need no world at all.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const EventEmitter = require('events')
const { Vec3 } = require('vec3')
const { makeSim, legacyMovements, goals } = require('./nav.helpers')
const { Scheduler, PRIORITY } = require('../brain/scheduler')
const makeSafehand = require('../brain/safehand')
const losLib = require('../brain/los')
const register = require('../brain/nav')
const T = require('../brain/nav/travel')
const P = require('../brain/nav/travel/plan')
const { follow } = require('../brain/nav/travel/follow')
const { createUse } = require('../brain/nav/travel/use')
const H = require('./travel.helpers')

async function setup({ worldId = 'module-test-world', profile = 'ozogo444', build = () => {}, dir = H.tmp('travel-mod-') } = {}) {
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true }); fs.writeFileSync(path.join(dir, 'waypoints.json'), JSON.stringify({ farm: { x: 60, y: 64, z: 5 } }))
  const sim = makeSim({}); build(sim); legacyMovements(sim.bot); await sim.settle(10)
  const said = [], commands = []
  const scheduler = new Scheduler({ stateFile: path.join(dir, 'state', 'scheduler.json'), now: () => Date.now() })
  const api = {
    bot: sim.bot, PRIORITY, scheduler, goals, safehand: makeSafehand({ bot: sim.bot, pollMs: 50 }), ownerName: 'OGWO', dir, now: () => sim.now(),
    say: (t) => said.push(t), log: () => {}, statePath: (f) => path.join(dir, 'state', f), events: new EventEmitter(), stopNav: () => sim.bot.pathfinder.setGoal(null), tryGoto: async () => ({ ok: false }),
    canSee: (t) => losLib.canSee(sim.bot, t), ensureLineOfSight: (o) => losLib.ensureLineOfSight({ bot: sim.bot, goals, tryGoto: api.tryGoto, ...o }),
    xaero: { listWorlds: () => [], waypoints: () => [], openMap: () => null }, commands: { add(c) { commands.push(c); return true }, dispatch() {} },
    profile: { get: () => ({ name: profile }) }, ...(worldId ? { worldId } : {})
  }
  const handle = register(api)
  handle.start()
  return { dir, sim, said, scheduler, api, handle, close() { handle.stop(); sim.dispose() } }
}
const FLAT = (s) => s.floor(-10, -10, 120, 40, 63)
// nothing moves unless the simulated world is ticked
async function go(m, goal, opts = {}) { let res = null; m.handle.goto(goal, opts).then(x => { res = x }); await m.sim.run(() => res, 3000); return res || { ok: false, err: 'no result' } }

test('loaded with a named world and player: a go-to is learned, whatever the routes switch says; nothing leaves the travel folder', async () => {
  const m = await setup({ build: FLAT })
  try {
    assert.ok(m.handle.travel, 'the network is attached'); assert.equal(m.handle.travel.mode(), 'off')
    const r = await go(m, new goals.GoalNear(60, 64, 5, 1.5), { label: 'the farm', ms: 60000 })
    assert.equal(r.ok, true, JSON.stringify(r))
    const net = m.handle.travel.net
    assert.equal(net.segments().length, 1); assert.equal(net.node(net.segments()[0].b).name, 'the farm')
    const s = net.segments()[0]
    assert.ok(s.ticks > 200 && s.ticks < 700, 'about 60 blocks: ' + s.ticks + ' ticks')
    const status = m.handle.status().travel
    assert.equal(status.network.segments, 1); assert.equal(status.decision.mode, 'off'); assert.equal(status.recording, true)
    const files = []; (function walk(d) { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); fs.statSync(p).isDirectory() ? walk(p) : files.push(path.relative(m.dir, p).replace(/\\/g, '/')) } })(m.dir)
    const mine = files.filter(f => /travel-network\.json$/.test(f))
    assert.equal(mine.length, 1); assert.match(mine[0], /^state\/memory\/travel\/module-test-world-[0-9a-f]{10}\/ozogo444-[0-9a-f]{10}\/travel-network\.json$/)
  } finally { m.close() }
})

test('with no world identity the module simply has no network: the go-to is unchanged and nothing is written', async () => {
  const m = await setup({ build: FLAT, worldId: null })
  try {
    assert.equal(m.handle.travel, null); assert.equal(m.handle.status().travel, null)
    const r = await go(m, new goals.GoalNear(60, 64, 5, 1.5), { label: 'the farm', ms: 60000 })
    assert.equal(r.ok, true)
    assert.equal(fs.existsSync(path.join(m.dir, 'state', 'memory', 'travel')), false)
  } finally { m.close() }
})

test('two worlds and two players in one state folder keep separate networks', async () => {
  const dir = H.tmp('travel-mod-')
  const a = await setup({ build: FLAT, dir, worldId: 'world-one-xyz' })
  await go(a, new goals.GoalNear(60, 64, 5, 1.5), { label: 'the farm', ms: 60000 })
  const file = a.handle.travel.store.file; a.close()
  const b = await setup({ build: FLAT, dir, worldId: 'world-two-xyz' })
  const c = await setup({ build: FLAT, dir, worldId: 'world-one-xyz', profile: 'smeo444' })
  try {
    assert.equal(b.handle.travel.net.segments().length, 0); assert.equal(c.handle.travel.net.segments().length, 0)
    assert.notEqual(b.handle.travel.store.file, file); assert.notEqual(c.handle.travel.store.file, file)
  } finally { b.close(); c.close() }
  const again = await setup({ build: FLAT, dir, worldId: 'world-one-xyz' })
  try { assert.equal(again.handle.travel.net.segments().length, 1, 'the same world and player find it again') } finally { again.close() }
})

test('stop() removes every listener it added and a later go-to is no longer sampled', async () => {
  const m = await setup({ build: FLAT })
  const bot = m.sim.bot
  const before = bot.listenerCount('physicsTick')
  m.handle.stop()
  assert.ok(bot.listenerCount('physicsTick') < before, 'listeners removed')
  assert.equal(m.handle.travel.recorder.status().attached, false)
  m.sim.dispose()
})

// ---------------------------------------------------------------- the switches
function attachAlone({ env = {}, api = {}, files = [] } = {}) {
  const dir = H.tmp('travel-sw-')
  for (const f of files) fs.writeFileSync(path.join(dir, f), '')
  const bot = new EventEmitter(); bot.username = 'ozogo444'; bot.entity = { position: new Vec3(0, 64, 0) }
  const t = T.attach({ api: { worldId: 'switch-test-world', statePath: (n) => path.join(dir, n), ...api }, bot, nav: {}, goals, dir: path.join(dir, 'travel'), env })
  return t
}
test('BOT_ROUTES, the marker files and api.travelRoutes: default off, shadow and on, and off always wins', () => {
  assert.equal(attachAlone().mode(), 'off')
  for (const v of ['on', '1', 'true', 'ON']) assert.equal(attachAlone({ env: { BOT_ROUTES: v } }).mode(), 'on', v)
  assert.equal(attachAlone({ env: { BOT_ROUTES: 'shadow' } }).mode(), 'shadow')
  assert.equal(attachAlone({ files: ['routes-on'] }).mode(), 'on')
  assert.equal(attachAlone({ files: ['routes-shadow'] }).mode(), 'shadow')
  assert.equal(attachAlone({ api: { travelRoutes: 'on' } }).mode(), 'on')
  assert.equal(attachAlone({ api: { travelRoutes: true } }).mode(), 'on')
  for (const x of [{ env: { BOT_ROUTES: '0' } }, { env: { BOT_ROUTES: 'off' } }, { files: ['routes-on', 'routes-off'] }, { env: { BOT_ROUTES: 'on' }, files: ['routes-off'] }, { api: { travelRoutes: false }, files: ['routes-on'] }]) assert.equal(attachAlone(x).mode(), 'off', JSON.stringify(x))
  const h = attachAlone(); assert.equal(h.setMode('on'), 'on'); assert.equal(h.setMode(null), 'off')
})
test('recording has its own switch', () => {
  assert.equal(attachAlone().status().recording, true)
  assert.equal(attachAlone({ env: { BOT_TRAVELNET: '0' } }).status().recording, false)
  assert.equal(attachAlone({ files: ['travelnet-off'] }).status().recording, false)
  assert.equal(attachAlone({ api: { travelNetwork: false } }).status().recording, false)
})

// ---------------------------------------------------------------- a boat segment: planned, recorded and followed only with a driver
function boatNetwork() {
  const t = H.open()
  const mode = (i, p) => (p[0] > 100 && p[0] < 160 ? 'boat' : 'walk')
  for (let k = 0; k < 2; k++) t.net.recordJourney(H.journey([[0, 64, 0], [100, 64, 0], [160, 64, 0], [260, 64, 0]], { mode, from: 'home', to: 'island', foodDrop: 0 }))
  return t
}
function stubNav(bot) {
  const calls = []
  return { calls, gotoOnce: async (goal, opts) => { calls.push(opts.label); bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5); return { ok: true, label: opts.label, secs: 0 } } }
}
const fakeBot = (x = 0.5, y = 64, z = 0.5) => ({ entity: { position: new Vec3(x, y, z) }, time: { timeOfDay: 1000 }, inventory: { items: () => [] } })

test('a boat leg is followed with a boat driver, and walked legs around it with the plain pathfinder', async () => {
  const { net } = boatNetwork()
  const bot = fakeBot(), nav = stubNav(bot)
  const route = P.route(net, { x: 0, y: 64, z: 0 }, { x: 260, y: 64, z: 0 }, { bag: { items: { oak_boat: 1 } }, supplies: true })
  assert.equal(route.ok, true); assert.deepEqual(route.totals.modes.sort(), ['boat', 'walk'])
  const crossed = []
  const boat = { cross: async (seg) => { crossed.push(seg.id); bot.entity.position = new Vec3(160.5, 64, 0.5); return { ok: true } } }
  const res = await follow({ net, nav, goals, bot, legs: route.legs, boat, ticks: () => 0 })
  assert.equal(res.ok, true, JSON.stringify(res)); assert.equal(crossed.length, 1); assert.equal(res.walked.length, route.legs.length)
  for (const s of net.segments()) assert.ok(s.ok >= 3, 'every leg was walked again: ' + s.ok)
})

test('no boat driver: the leg is not tried, the segment is not blamed, and the decision keeps to the old way', async () => {
  const t = boatNetwork(); const { net } = t
  const bot = fakeBot(), nav = stubNav(bot)
  const route = P.route(net, { x: 0, y: 64, z: 0 }, { x: 260, y: 64, z: 0 }, { bag: { items: { oak_boat: 1 } }, supplies: true })
  const res = await follow({ net, nav, goals, bot, legs: route.legs, boat: null })
  assert.equal(res.ok, false); assert.equal(res.nofault, true); assert.equal(res.why, 'no boat driver')
  assert.equal(net.segments().filter(s => s.blocked).length, 0)
  bot.entity.position = new Vec3(0.5, 64, 0.5)                      // the first walk moved the stub bot; put it back at the start
  const use = createUse({ net, nav, bot, goals, now: t.c.now, mode: () => 'on', bag: () => ({ items: { oak_boat: 1 } }), boat: () => null, tod: () => 1000, ticks: () => 0 })
  net.noteObstacle({ from: { x: 0.5, y: 64, z: 0.5 }, to: { x: 260.5, y: 64, z: 0.5 } })
  assert.equal(await use.prefer({ goal: new goals.GoalBlock(260, 64, 0), target: { x: 260, y: 64, z: 0 }, plain: { err: 'no path' } }), null)
  assert.equal(use.stats.noRoute, 1, JSON.stringify(use.stats)); assert.match(use.stats.last.why, /needs a boat and there is no boat driver/)
})

test('a boat crossing that fails invalidates that segment (a different one from the walked legs)', async () => {
  const { net } = boatNetwork()
  const bot = fakeBot(), nav = stubNav(bot)
  const route = P.route(net, { x: 0, y: 64, z: 0 }, { x: 260, y: 64, z: 0 }, { bag: { items: { oak_boat: 1 } }, supplies: true })
  const res = await follow({ net, nav, goals, bot, legs: route.legs, boat: { cross: async () => ({ ok: false, err: 'ice' }) } })
  assert.equal(res.ok, false); const seg = net.data.segments[res.failed]
  assert.equal(seg.mode, 'boat'); assert.match(seg.blocked.reason, /boat: ice/)
  assert.equal(net.segments().filter(s => s.blocked).length >= 1, true)
})

// ---------------------------------------------------------------- the rules, by construction
const dir = path.join(__dirname, '..', 'brain', 'nav', 'travel')
const src = (f) => fs.readFileSync(path.join(dir, f), 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
const files = fs.readdirSync(dir).filter(f => f.endsWith('.js'))

test('nothing under brain/nav/travel digs, places, teleports, writes a position, talks, scans the world or runs a timer', () => {
  const FORBIDDEN = [
    [/\.position\s*=[^=]/, 'assigns a position (teleport-like)'], [/position\.(set|update|add|subtract|translate)\(/, 'moves the bot by writing its position'], [/velocity\.(x|y|z)\s*=/, 'writes velocity'],
    [/teleport|\/tp\b/i, 'teleport'], [/\.chat\(|\.say\(/, 'talks'], [/\bsetInterval\s*\(|\bsetTimeout\s*\(/, 'a timer (the network is tick driven)'], [/process\.(exit|on)\(/, 'process handlers'],
    [/\.dig\(|\.placeBlock\(|\.stopDigging\(|canDig\s*=\s*true|\.activateBlock\(|\.setControlState\(/, 'digs, places or presses keys'],
    [/findBlocks|findBlock\(|world\.raycast|\.entities\b(?!\s*\|\|)/, 'looks around the world', ['camp.js']], [/createServer|\.listen\(/, 'opens a port'], [/setGoal\(/, 'sets a pathfinder goal itself (only nav.gotoOnce does)']
  ]
  for (const f of files) for (const [re, why, allowed = []] of FORBIDDEN) { if (allowed.includes(f)) continue; assert.ok(!re.test(src(f)), `${f}: ${why} (${re})`) }
})

test('only store.js writes files, and only the one network file; the record, camp and plan code read nothing from disk', () => {
  for (const f of files) {
    const s = src(f)
    const writes = /writeFileSync|appendFileSync|renameSync|mkdirSync|createWriteStream/.test(s)
    if (f === 'store.js') assert.ok(/travel-network\.json|FILE/.test(s) && !/appendFileSync|createWriteStream/.test(s))
    // the one exception: opt-in, offline-only route evidence appends to the single file it was given (test/travel.evidence.test.js) and creates nothing else
    else if (f === 'evidence.js') assert.ok(/appendFileSync\(gate\.file/.test(s) && /BENCH_PORT/.test(s) && !/writeFileSync|renameSync|mkdirSync|createWriteStream/.test(s))
    else assert.ok(!writes, `${f} must not write files`)
    if (!['store.js', 'index.js'].includes(f)) assert.ok(!/readFileSync|readdirSync|existsSync/.test(s), `${f} must not read files`)
  }
})

test('camp.js reads only the footprint of the camp and only hostiles it can see', () => {
  const s = src('camp.js')
  assert.ok(/dh\(me, node\) > 8/.test(s), 'it refuses to look when the bot is not at the camp')
  assert.ok(/los\.canSee\(bot, e\)/.test(s), 'hostiles need a line of sight')
  assert.ok(!/blockAt\([^)]*\)[^;]*findBlocks/.test(s))
})

test('travel code stays independent of the offline harness, mining and goal selection', () => {
  for (const f of files) {
    assert.doesNotMatch(src(f), /require\(['"][^'"]*(?:tools\/offline|\/mining|\/autopilot\/(?:skills|goals))\b/, f)
  }
})
