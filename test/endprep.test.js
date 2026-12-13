// brain/endprep (issue #742, CIV-32): find the stronghold with eyes of ender, verify the walk to the End portal and back, and stage the human's
// End kit in the pickup chest from the shared warehouse. The human fights the dragon; nothing here fights, enters the portal or fills a frame.
// Serial, offline, deterministic. Part 1 drives the pure loops (locate.js, portal.js, prepare.js over brain/kits/kit.js) in fixture worlds with a
// fake clock. Part 2 drives the module by chat over the real autopilot body skills (S.fetch, S.store, S.canSee) in the mock bot's world, with
// a stand-in for nav that places the bot (pathfinding is nav's own tested job), and the live eye-throw io against simulated entity events.
// Provisional fixture assumptions: an eye flies straight at the stronghold for at most 12 blocks and its bearing is read to within the noise
// the test adds; walking either arrives or fails where a test says; a chest slot holds 64; a fetch moves items from chest to bag and a store
// the other way; frames are read only with a clear line of sight from where the bot stands.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const EventEmitter = require('events')
const { Vec3 } = require('vec3')
const { openBook } = require('../brain/warehouse/book')
const { runLocate, rayOf, intersect } = require('../brain/endprep/locate')
const { assessPortal, ringAround, FRAMES } = require('../brain/endprep/portal')
const { runRoute, stageKit, readiness, endLoadout, END_PRESET, HOLD_PREFIX } = require('../brain/endprep/prepare')
const { runKit, ownsKitHold, openRequest } = require('../brain/kits/kit')
const { runRestock } = require('../brain/warehouse/restock')

const keyOf = (pos) => pos.join(',')
const DEG = Math.PI / 180
const tmpBook = () => openBook(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'endprep-')), 'book.json'))

// ---- part 1: the pure loops ----

// a world with a stronghold at `target` (x, z): each throw flies at most 12 blocks toward it, off by noise[index] radians
function eyeWorld({ target, start = [0, 64, 0], eyes = 8, outcomes = [], noise = [], blocked = () => false }) {
  const sim = { pos: [...start], bag: eyes, walks: [], thrown: 0 }
  sim.io = {
    here: () => [...sim.pos],
    count: (name) => (name === 'ender_eye' ? sim.bag : 0),
    checkpoint() {},
    throwEye: async () => {
      const index = sim.thrown++
      sim.bag--
      const from = [sim.pos[0] + 0.5, sim.pos[1] + 1.6, sim.pos[2] + 0.5]
      const distance = Math.hypot(target[0] - from[0], target[1] - from[2])
      const angle = Math.atan2(target[1] - from[2], target[0] - from[0]) + (noise[index] || 0)
      const fly = Math.min(12, distance)
      const samples = []
      for (let step = 0; step <= 10; step++) samples.push([from[0] + Math.cos(angle) * fly * step / 10, from[1] + step * 0.3, from[2] + Math.sin(angle) * fly * step / 10])
      const outcome = outcomes[index] || 'picked'
      if (outcome === 'picked') sim.bag++
      return { samples, outcome }
    },
    walkTo: async (pos) => { sim.walks.push([...pos]); if (blocked(pos)) return { ok: false, err: 'no path' }; sim.pos = [...pos]; return { ok: true } }
  }
  return sim
}
const missBy = (estimate, target) => Math.hypot(estimate.x - target[0], estimate.z - target[1])

test('locate: bearings from stands a baseline apart cross at the stronghold; with noisy bearings the true spot stays inside the reported uncertainty', async () => {
  const target = [1200, -700]
  for (const noise of [[], [0.5 * DEG, -0.5 * DEG, 0.4 * DEG, -0.3 * DEG, 0.5 * DEG, -0.5 * DEG], [-0.6 * DEG, 0.6 * DEG, -0.6 * DEG, 0.6 * DEG, -0.6 * DEG, 0.6 * DEG]]) {
    const sim = eyeWorld({ target, noise, outcomes: ['picked', 'shattered', 'picked', 'left'] })
    const result = await runLocate(sim.io, {}, {})
    assert.strictEqual(result.status, 'located', `${result.why} (noise ${noise.length})`)
    assert.ok(result.estimate.uncertainty <= 48)
    assert.ok(missBy(result.estimate, target) <= result.estimate.uncertainty, `missed by ${missBy(result.estimate, target).toFixed(1)}, claimed ${result.estimate.uncertainty}`)
    assert.ok(result.throws >= 2 && result.throws <= 6)
    assert.strictEqual(result.eyes.thrown, result.throws)
    assert.strictEqual(sim.walks.length, result.throws - 1, 'one walk between throws, none after the last')
    const first = sim.walks[0]
    assert.ok(Math.abs(Math.hypot(first[0], first[2]) - 160) < 2, 'the first walk is one baseline to the side')
    assert.strictEqual(sim.bag, 8 - result.eyes.shattered - result.eyes.left, 'the bag lost exactly the eyes that broke or were left')
  }
})

test('locate: an eye that comes down next to the bot locates at once; no eyes, parallel stands and a blocked stand stop honestly', async () => {
  const near = eyeWorld({ target: [4, 3] })
  const close = await runLocate(near.io, {}, {})
  assert.strictEqual(close.status, 'located')
  assert.ok(missBy(close.estimate, [4, 3]) <= close.estimate.uncertainty)
  assert.deepStrictEqual(near.walks, [], 'nothing walked')

  const none = eyeWorld({ target: [900, 0], eyes: 0 })
  const empty = await runLocate(none.io, {}, {})
  assert.strictEqual(empty.status, 'no-eyes')
  assert.strictEqual(empty.throws, 0)

  // both stands to the side are blocked: one throw, two tries, then a stop with no estimate
  const walled = eyeWorld({ target: [900, 0], blocked: () => true })
  const stuck = await runLocate(walled.io, {}, {})
  assert.strictEqual(stuck.status, 'unreachable')
  assert.strictEqual(walled.walks.length, 2, 'it tried the other side once')
  assert.strictEqual(stuck.estimate, null)

  // the left stand is blocked: the right one is used
  const half = eyeWorld({ target: [900, 0], blocked: (pos) => pos[2] > 0 })
  const rightSide = await runLocate(half.io, {}, {})
  assert.strictEqual(rightSide.status, 'located', rightSide.why)
  assert.ok(half.walks[1][2] < 0)

  // rays almost parallel, rays crossing behind a stand
  const ray = (from, to) => rayOf([from, to])
  assert.match(intersect([ray([0, 0, 0], [12, 0, 0]), ray([0, 0, 5], [12, 0, 5.1])]).error, /parallel/)
  assert.match(intersect([ray([0, 0, 0], [-12, 0, 0]), ray([100, 0, 50], [100, 0, 62])]).error, /behind/)
  assert.match(intersect([ray([0, 0, 0], [12, 0, 0])]).error, /two throws/)
})

const summary = (portal) => ({ center: portal.center, seen: portal.seen, eyes: portal.eyes, missing: portal.missing, complete: portal.complete, open: portal.open })

test('portal: frames seen with eyes, frames not seen count as empty, an open portal needs nothing', () => {
  const center = [100, 30, -40]
  const ring = ringAround(center)
  assert.strictEqual(ring.length, FRAMES)
  const withEyes = new Set([0, 3, 5, 8, 11].map(index => keyOf(ring[index])))
  const all = ring.map(pos => ({ pos, eye: withEyes.has(keyOf(pos)) }))
  assert.deepStrictEqual(summary(assessPortal(all)), { center, seen: 12, eyes: 5, missing: 7, complete: true, open: false })
  // one side and a corner of another seen (from the doorway): the centre is still found, the unseen frames count as empty
  const part = all.filter(frame => frame.pos[0] === center[0] - 2 || (frame.pos[2] === center[2] - 2 && frame.pos[0] === center[0] - 1))
    .concat(all.filter(frame => frame.pos[2] === center[2] - 2).slice(0, 2))
  const partial = assessPortal(part)
  assert.deepStrictEqual(partial.center, center)
  assert.strictEqual(partial.seen + partial.unseen.length, 12)
  assert.strictEqual(partial.eyes, new Set(part.filter(frame => frame.eye).map(frame => keyOf(frame.pos))).size)
  assert.strictEqual(partial.missing, 12 - partial.eyes)
  assert.strictEqual(assessPortal(all.map(frame => ({ ...frame, eye: true }))).missing, 0)
  assert.strictEqual(assessPortal(all.slice(0, 4), { portalSeen: true }).missing, 0)
  assert.deepStrictEqual(summary(assessPortal([])), { center: null, seen: 0, eyes: 0, missing: 12, complete: false, open: false })
})

// a route world: the pickup chest, the portal, a clock that moves 30 s per walk, and walks that fail where a test says
function routeWorld({ pickup = [6, 64, 0], portal = [400, 30, 300], out = true, back = true, frames = null, health = 20, food = 16 } = {}) {
  const sim = { pos: [0, 64, 0], walks: [], clock: 5e6, views: 0 }
  const center = [portal[0] + 2, portal[1], portal[2]]
  const seen = frames || ringAround(center).map((pos, index) => ({ pos, eye: index < 4 }))
  sim.now = () => sim.clock
  sim.io = {
    here: () => [...sim.pos], health: () => health, food: () => food, checkpoint() {}, count: () => 0,
    walkTo: async (pos, { label }) => {
      sim.clock += 30000; sim.walks.push(label)
      if (keyOf(pos) === keyOf(portal) && !out) { sim.pos = [200, 64, 150]; return { ok: false, err: 'no path' } }
      if (keyOf(pos) === keyOf(pickup) && sim.pos[0] > 100 && !back) { sim.pos = [300, 64, 250]; return { ok: false, err: 'stuck' } }
      sim.pos = [...pos]; return { ok: true }
    },
    viewFrames: async () => { sim.views++; return { frames: seen, portalSeen: false } }
  }
  return sim
}

test('route: verified only after walking from the pickup chest to the portal and back and seeing its frames; every failure says where it stopped', async () => {
  const config = { pickup: [6, 64, 0], portal: [400, 30, 300] }
  const fine = routeWorld()
  const verified = await runRoute(fine.io, config, {}, { now: fine.now })
  assert.strictEqual(verified.status, 'verified', verified.why)
  assert.deepStrictEqual(fine.walks, ['the pickup chest', 'the End portal', 'the pickup chest'])
  assert.deepStrictEqual(fine.pos, [6, 64, 0], 'home again')
  assert.deepStrictEqual([verified.record.outMs, verified.record.backMs, verified.record.back, verified.record.distance], [30000, 30000, true, 495])
  assert.deepStrictEqual(verified.record.portal, { center: [402, 30, 300], seen: 12, eyes: 4, missing: 8, open: false, ambiguous: false })

  // no walkable way in: stops short, walks home, asks for an agreed way in (it has no dig or place to call)
  const shut = routeWorld({ out: false })
  const noAccess = await runRoute(shut.io, config, {}, { now: shut.now })
  assert.strictEqual(noAccess.status, 'no-access')
  assert.match(noAccess.why, /stopped 250 blocks short at 200 64 150 .*agreed way in/)
  assert.deepStrictEqual(shut.pos, [6, 64, 0])
  assert.strictEqual(shut.views, 0)
  assert.ok(!('dig' in shut.io) && !('place' in shut.io))

  const stranded = routeWorld({ back: false })
  const oneWay = await runRoute(stranded.io, config, {}, { now: stranded.now })
  assert.strictEqual(oneWay.status, 'one-way')
  assert.match(oneWay.why, /could not walk back .*300 64 250/)

  const blind = routeWorld({ frames: [] })
  assert.strictEqual((await runRoute(blind.io, config, {}, { now: blind.now })).status, 'no-portal')

  for (const [over, expected] of [[{ health: 9 }, /health is 9/], [{ food: 2 }, /carry 2 food/]]) {
    const weak = routeWorld(over)
    const refused = await runRoute(weak.io, config, {}, { now: weak.now })
    assert.strictEqual(refused.status, 'not-ready')
    assert.match(refused.why, expected)
    assert.deepStrictEqual(weak.walks, [], 'nothing walked before a long trip it is not fit for')
  }
  assert.strictEqual((await runRoute(fine.io, { pickup: [1, 64, 1] }, {}, { now: fine.now })).status, 'not-configured')
  assert.strictEqual((await runRoute(fine.io, { portal: [1, 64, 1] }, {}, { now: fine.now })).status, 'not-configured')
})

// the warehouse and pickup chest fixture of the kits tests
function chest(contents = {}, slots = 27) {
  const stacks = []
  for (const [name, total] of Object.entries(contents)) for (let left = total; left > 0; left -= 64) stacks.push({ name, count: Math.min(64, left) })
  return { slots, stacks }
}
function world(chests) {
  const sim = { chests: {} }
  for (const [pos, box] of chests) sim.chests[keyOf(pos)] = box
  sim.count = (pos, name) => sim.chests[keyOf(pos)].stacks.filter(stack => stack.name === name).reduce((sum, stack) => sum + stack.count, 0)
  sim.put = (pos, name, amount) => {
    const box = sim.chests[keyOf(pos)]; let left = amount
    for (const stack of box.stacks) if (stack.name === name && stack.count < 64 && left > 0) { const moved = Math.min(64 - stack.count, left); stack.count += moved; left -= moved }
    while (left > 0 && box.stacks.length < box.slots) { const moved = Math.min(64, left); box.stacks.push({ name, count: moved }); left -= moved }
    return amount - left
  }
  sim.take = (pos, name, amount) => {
    const box = sim.chests[keyOf(pos)]; let got = 0
    for (const stack of box.stacks) if (stack.name === name && got < amount) { const moved = Math.min(stack.count, amount - got); stack.count -= moved; got += moved }
    box.stacks = box.stacks.filter(stack => stack.count > 0); return got
  }
  return sim
}
function kitIo(sim, clockOf, bag = {}) {
  const courier = { bag: { ...bag }, calls: [] }
  const add = (name, amount) => { courier.bag[name] = (courier.bag[name] || 0) + amount; if (courier.bag[name] <= 0) delete courier.bag[name] }
  courier.io = {
    checkpoint() {}, count: (name) => courier.bag[name] || 0, freeSlots: () => 30,
    goto: async (pos) => { clockOf.clock += 1000; courier.calls.push(['goto', keyOf(pos)]); return !!sim.chests[keyOf(pos)] },
    readChest: async (pos) => {
      clockOf.clock += 1000; courier.calls.push(['read', keyOf(pos)])
      const box = sim.chests[keyOf(pos)]
      return { stacks: box.stacks.map(stack => ({ ...stack })), free: box.slots - box.stacks.length }
    },
    fetch: async (pos, name, amount) => { clockOf.clock += 1000; courier.calls.push(['fetch', keyOf(pos), name, amount]); const got = sim.take(pos, name, amount); add(name, got); return got },
    store: async (pos, name, amount) => {
      clockOf.clock += 1000; courier.calls.push(['store', keyOf(pos), name, amount])
      const moved = sim.put(pos, name, Math.min(amount, courier.bag[name] || 0)); add(name, -moved); return moved
    }
  }
  return courier
}
const WH = [0, 64, 0], WH2 = [1, 64, 0], PICKUP = [6, 64, 0], PORTAL = [400, 30, 300]
const stock = () => ({ bread: 80, iron_sword: 2, shield: 2, bow: 2, arrow: 128, water_bucket: 2, iron_pickaxe: 2, cobblestone: 128, torch: 64, ender_pearl: 16, ender_eye: 24, elytra: 1 })

test('acceptance: the route is walked, the End kit is sized to the eyes the portal lacks, staged from the warehouse above its reserve and read back; the human takes it and a fresh kit replaces only the gap', async () => {
  const sim = world([[WH, chest(stock(), 54)], [WH2, chest({ cobblestone: 64 })], [PICKUP, chest({ torch: 6 })]])
  const book = tmpBook()
  const source = { warehouse: [WH, WH2], keep: { bread: 16, ender_eye: 4 } }
  const config = { pickup: PICKUP, portal: PORTAL, loadout: END_PRESET, spareEyes: 2 }
  const route = routeWorld()
  const courier = kitIo(sim, route, { bread: 10 })
  const io = { ...courier.io, ...route.io, count: courier.io.count }
  const st = {}
  const deps = () => ({ book, by: 'A', source, now: route.now })

  assert.deepStrictEqual(readiness(config, st, route.now).reasons, ['the route has not been walked', 'the kit has not been packed'])
  assert.strictEqual(endLoadout(config, null).eyes.packed, 14, 'before any route check the kit carries all 12 eyes and the spares')

  assert.strictEqual((await runRoute(io, config, st, { now: route.now })).status, 'verified')
  st.kit = {}
  openRequest(st.kit, 'start', route.now)
  const requestedAt = route.clock
  const first = await stageKit(io, config, st, deps())
  assert.strictEqual(first.status, 'ready', first.why)
  assert.deepStrictEqual(first.eyes, { missing: 8, known: true, packed: 10 }, '8 empty frames plus 2 spares')
  const inChest = () => Object.fromEntries(first.loadout.map(line => [line.item, sim.count(PICKUP, line.item)]))
  assert.deepStrictEqual(inChest(), { bread: 32, iron_sword: 1, shield: 1, bow: 1, arrow: 64, water_bucket: 1, iron_pickaxe: 1, cobblestone: 64, torch: 16, ender_pearl: 8, ender_eye: 10 })
  assert.strictEqual(first.record.readinessMs, route.clock - requestedAt)
  assert.deepStrictEqual(courier.calls.at(-1), ['read', keyOf(PICKUP)], 'the last act is the read of the pickup chest')
  assert.ok(book.holds().length > 0 && book.holds().every(hold => hold.request.startsWith(HOLD_PREFIX) && hold.state === 'closed'))
  assert.strictEqual(sim.count(WH, 'elytra'), 1, 'irreplaceable cargo stays in the warehouse')
  assert.ok(sim.count(WH, 'bread') >= 16 && sim.count(WH, 'ender_eye') >= 4, 'the reserve holds')
  assert.deepStrictEqual(courier.bag, { bread: 10 }, 'the bot\'s own food stays in its bag')
  let verdict = readiness(config, st, route.now)
  assert.deepStrictEqual([verdict.ready, verdict.reasons], [true, []])

  // the human picks the kit up (the chest is emptied) and dies in the End; a fresh kit is asked for: only what is missing is fetched
  for (const line of first.loadout) sim.take(PICKUP, line.item, 64)
  sim.put(PICKUP, 'arrow', 20)
  openRequest(st.kit, 'replacement', route.now)
  const mark = courier.calls.length
  const second = await stageKit(io, config, st, deps())
  assert.strictEqual(second.status, 'ready', second.why)
  assert.strictEqual(second.record.reason, 'replacement')
  const arrows = courier.calls.slice(mark).filter(call => call[0] === 'fetch' && call[2] === 'arrow').reduce((sum, call) => sum + call[3], 0)
  assert.strictEqual(arrows, 44, 'the 20 arrows that came back count')

  // a stale route, or a portal that now lacks more eyes than were packed, is not ready
  route.clock += 25 * 3600000
  verdict = readiness(config, st, route.now)
  assert.deepStrictEqual(verdict.reasons, ['the route check is 25 h old'])
  const emptied = await runRoute({ ...io, viewFrames: async () => ({ frames: ringAround([402, 30, 300]).map(pos => ({ pos, eye: false })), portalSeen: false }) }, config, st, { now: route.now })
  assert.strictEqual(emptied.record.portal.missing, 12)
  verdict = readiness(config, st, route.now)
  assert.deepStrictEqual(verdict.reasons, ['the packed kit lacks 4 ender_eye'])
})

test('a blocked route is never ready; a short warehouse blocks the End kit after two empty tries', async () => {
  const sim = world([[WH, chest({ bread: 20 })], [PICKUP, chest()]])
  const book = tmpBook()
  const route = routeWorld({ out: false })
  const courier = kitIo(sim, route)
  const io = { ...courier.io, ...route.io, count: courier.io.count }
  const config = { pickup: PICKUP, portal: PORTAL, loadout: [{ item: 'bread', count: 32 }], spareEyes: 0 }
  const st = {}
  await runRoute(io, config, st, { now: route.now })
  assert.match(readiness(config, st, route.now).reasons[0], /the last route check was no-access/)
  st.kit = {}
  const stage = () => stageKit(io, config, st, { book, by: 'A', source: { warehouse: [WH], keep: { bread: 8 } }, now: route.now })
  assert.strictEqual((await stage()).status, 'short')
  assert.strictEqual((await stage()).status, 'short')
  assert.strictEqual((await stage()).status, 'blocked')
  assert.strictEqual(sim.count(WH, 'bread'), 8, 'the reserve held')
  assert.strictEqual((await stage()).status, 'blocked')
})

test('reservations: a kit restart and a warehouse restart leave the End kit\'s holds; the End kit releases only its own', async () => {
  const FARM = [9, 64, 0]
  const sim = world([[WH, chest({ bread: 64, ender_eye: 16 })], [PICKUP, chest()], [FARM, chest()]])
  const book = tmpBook()
  // the End job holds 10 eyes for the same bot, then is interrupted before taking them
  book.reserve({ by: 'A', request: HOLD_PREFIX + 'ender_eye', item: 'ender_eye', want: 10, reads: [{ chest: WH, count: 16, seq: book.seq() }] })
  const held = () => book.active('A').filter(hold => hold.request === HOLD_PREFIX + 'ender_eye' && hold.state === 'held').length
  assert.strictEqual(held(), 1)
  const clock = { clock: 1 }
  const courier = kitIo(sim, clock)
  await runKit(courier.io, { kitChest: FARM, loadout: [{ item: 'bread', count: 4 }] }, {}, { book, by: 'A', source: { warehouse: [WH] }, now: () => clock.clock })
  assert.strictEqual(held(), 1, 'the expedition kit job left the End kit hold alone')
  const warehouseOwns = require('../brain/warehouse').ownsWarehouseHold
  await runRestock(courier.io, { warehouse: [WH], requests: [{ chest: FARM, item: 'bread', level: 8 }] }, {}, { book, by: 'A', ownsHold: warehouseOwns })
  assert.strictEqual(held(), 1, 'the warehouse job left it too')
  assert.ok(!ownsKitHold({ request: HOLD_PREFIX + 'ender_eye' }))
  for (const prefix of ['end:', 'kit:', 'coord:', 'trade:']) assert.strictEqual(warehouseOwns({ request: prefix + 'ender_eye' }), false)
  await runKit(courier.io, { kitChest: PICKUP, loadout: [{ item: 'ender_eye', count: 2 }] }, {}, { book, by: 'A', source: { warehouse: [WH] }, now: () => clock.clock, holdPrefix: HOLD_PREFIX })
  assert.strictEqual(held(), 0, 'the End kit\'s restart released its own stale hold and settled its new one')
  assert.deepStrictEqual(book.holds().filter(hold => hold.why === 'restart').map(hold => hold.request), [HOLD_PREFIX + 'ender_eye'])
  assert.strictEqual(sim.count(PICKUP, 'ender_eye'), 2)
})

test('no dragon combat, no portal entry, no digging: the module\'s code has no attack, dig, place or portal-use call', () => {
  const dir = path.join(__dirname, '..', 'brain', 'endprep')
  for (const name of fs.readdirSync(dir).filter(entry => entry.endsWith('.js'))) {
    const source = fs.readFileSync(path.join(dir, name), 'utf8')
    assert.ok(!/\.attack\(|\.dig\(|placeBlock|activateBlock|usePortal|pvp|escalate:\s*true/.test(source), `${name} must not fight, dig, place, use a block or a portal`)
  }
})

// ---- part 2: the module by chat, over the real body skills ----
const { rig, fakeCtx } = require('./treefarm.helpers')
const makeSkills = require('../brain/autopilot/skills')
const los = require('../brain/los')
const { goals } = require('mineflayer-pathfinder')

// a stand-in for nav: a walk puts the bot on the nearest open cell near the goal (or in reach and in view of a block); `blocked` cells refuse
function standIn(bot, { blocked = () => false } = {}) {
  const air = (cell) => bot.blockAt(cell).name === 'air'
  const standable = (cell) => air(cell) && air(cell.offset(0, 1, 0)) && bot.blockAt(cell.offset(0, -1, 0)).boundingBox === 'block'
  const place = (target, radius, needView) => {
    const cells = []
    for (let dx = -radius; dx <= radius; dx++) for (let dz = -radius; dz <= radius; dz++) for (let dy = -2; dy <= 2; dy++) {
      const cell = target.offset(dx, dy, dz)
      if (standable(cell)) cells.push({ feet: cell.offset(0.5, 0, 0.5), distance: cell.distanceTo(target) })
    }
    cells.sort((one, other) => one.distance - other.distance)
    const block = bot.blockAt(target)
    const spot = cells.find(cell => !needView || (los.eyeOf(bot, cell.feet).distanceTo(target.offset(0.5, 0.5, 0.5)) <= 4.2 && bot.losFrom(los.eyeOf(bot, cell.feet), block)))
    if (!spot) return false
    bot.entity.position = spot.feet
    bot.actions.push(['walk', keyOf([target.x, target.y, target.z])])
    return true
  }
  const nav = {
    walks: [],
    goto: async (goal, opts = {}) => {
      assert.strictEqual(opts.escalate, false, 'every walk of the End prep is plain: no digging escalation')
      const target = new Vec3(Math.floor(goal.x), Math.floor(goal.y), Math.floor(goal.z))
      nav.walks.push(opts.label)
      if (blocked(target)) return { ok: false, err: 'no path' }
      return place(target, Math.max(1, Math.ceil(Math.sqrt(goal.rangeSq || 4))), false) ? { ok: true } : { ok: false, err: 'no path' }
    },
    gotoNear: async ({ pos, escalate }) => { assert.strictEqual(escalate, false); nav.walks.push('frame'); return place(new Vec3(pos.x, pos.y, pos.z), 3, true) }
  }
  return nav
}
function bodySkills(bot, dir) {
  bot.clickWindow = async () => {}
  bot.closeWindow = () => {}
  const api = { statePath: (name) => path.join(dir, name), log() {}, say() {}, safehand: { ensureSafeForMove: async () => {} } }
  const skills = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  skills.wait = async () => {}
  skills.resyncInventory = async () => {}
  const walker = standIn(bot)
  skills.goto = async (goal) => {
    const target = goal.pos || goal
    const reached = await walker.gotoNear({ pos: new Vec3(Math.floor(target.x), Math.floor(target.y), Math.floor(target.z)), escalate: false })
    return reached ? { ok: true } : { ok: false, why: 'no standing cell' }
  }
  return skills
}
function moduleHost(bot, dir, nav) {
  const said = [], submitted = [], cmds = []
  let clock = 1e9
  const api = {
    bot, ownerName: 'Player', PRIORITY: { FURNACE: 30, FURNACE_IDLE: 9 }, goals, nav, safehand: { ensureSafeForMove: async () => {} },
    scheduler: { submit: (task) => { submitted.push(task); return task }, cancel: () => {}, routine: () => {} },
    say: (text) => said.push(text), log: () => {}, statePath: (name) => path.join(dir, name), now: () => clock,
    warehouseBook: path.join(dir, 'shared', 'warehouse-book.json'),
    commands: { add: (command) => cmds.push(command) }
  }
  const chat = (text, user = 'Player') => {
    const command = cmds.find(entry => entry.match(user, text))
    assert.ok(command, `no module answers "${text}"`)
    command.run(user, text, text)
    return said.at(-1)
  }
  const runQueued = async () => {
    const task = submitted.shift()
    assert.ok(task, 'a task was queued')
    clock += 90000
    const mark = said.length
    await task.run(fakeCtx())
    assert.strictEqual(submitted.length, 0)
    return said.slice(mark)
  }
  return { api, said, chat, runQueued, submitted, cmds }
}

test('module: "end prepare" walks to a real ring of frames and back, sizes the eyes from what it saw and stages the kit in the pickup chest', async () => {
  const WHM = [4, 64, 4], BOX = [8, 64, 4], CENTER = [25, 64, -25]
  const testRig = rig({ pos: [6.5, 64, 6.5], inv: { bread: 12 }, storage: false, depositStub: false })
  const { bot } = testRig
  const prevRegistry = process.env.BOT_REGISTRY
  try {
    bot.addChest(...WHM, 54, { bread: 64, iron_sword: 1, shield: 1, bow: 1, arrow: 64, water_bucket: 1, iron_pickaxe: 1, cobblestone: 64, torch: 32, ender_pearl: 8, ender_eye: 16 })
    bot.addChest(...BOX, 27, {})
    const ring = ringAround(CENTER)
    ring.forEach((pos, index) => bot.setBlock(...pos, 'end_portal_frame', { eye: index % 3 === 0, facing: 'north' }))
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'endprep-mod-'))
    process.env.BOT_REGISTRY = path.join(dir, 'no-registry.json')
    bot._ap = { S: bodySkills(bot, dir) }
    const host = moduleHost(bot, dir, standIn(bot))
    const mods = { warehouse: require('../brain/warehouse')(host.api), endprep: require('../brain/endprep')(host.api) }
    host.chat(`warehouse chest ${WHM.join(' ')}`)
    host.chat('warehouse keep ender_eye 2')
    assert.match(host.chat('end prepare'), /pickup chest first/)
    assert.match(host.chat(`end chest ${BOX.join(' ')}`), /pickup chest set to 8 64 4/)
    assert.match(host.chat('end prepare'), /portal room first/)
    assert.match(host.chat(`end portal ${ring[0].join(' ')}`), /End portal set to/)
    assert.match(host.chat('end kit'), /14 ender_eye/, 'before the route is walked: all 12 eyes and 2 spares')
    assert.match(host.chat('end kit add elytra 1'), /cannot be replaced/)
    assert.match(host.chat('kill the ender dragon'), /The dragon is yours/)
    assert.strictEqual(host.submitted.length, 0, 'refusing the fight queues nothing')
    assert.match(host.chat('end prepare'), /Walking the route to the portal, then packing the End kit/)
    const lines = await host.runQueued()
    const route = mods.endprep.status().route
    assert.strictEqual(route.status, 'verified', lines.join(' | '))
    assert.match(lines[0], /^End route verified/)
    assert.ok(route.portal.seen >= 1 && route.portal.missing >= 8, JSON.stringify(route.portal))
    assert.deepStrictEqual(route.portal.center, CENTER)
    const eyes = route.portal.missing + 2
    assert.match(lines[1], new RegExp(`^End kit staged in .* ${eyes} ender_eye\\.$`))
    assert.match(lines[2], /^Ready for pickup at 8 64 4/)
    assert.strictEqual(bot.chestItems(...BOX).ender_eye, eyes)
    assert.strictEqual(bot.count('bread'), 12, 'own food stays in the bag')
    assert.ok(ring.every((pos) => bot.blockAt(new Vec3(...pos)).name === 'end_portal_frame'), 'no frame touched')
    assert.ok(!bot.actions.some(action => /dig|place|attack/.test(action[0])), JSON.stringify(bot.actions.filter(action => /dig|place|attack/.test(action[0]))))
    assert.match(host.chat('end status'), /route verified, \d+ eyes needed; ready for pickup/)
    const records = bot._ap.S.contract.history().filter(record => record.skill === 'fetch' || record.skill === 'store')
    assert.ok(records.length > 0 && records.every(record => record.status === 'success' && record.verified === 'checked'))
    assert.deepStrictEqual(mods.endprep.book.active(), [], 'every reservation settled')
    assert.match(host.chat('end prepare', 'Visitor'), /Only Player/)
    assert.match(host.chat('end chest 2 64 4', 'Visitor'), /Only Player/)
    host.chat('end chest 2 64 4')
    assert.match(host.chat('end status'), /not ready: the route endpoints changed; the pickup chest has not been checked/)
  } finally {
    if (prevRegistry === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevRegistry
    testRig.stop(); try { bot.emit('end') } catch {}
  }
})

test('module: a frame behind a wall is not read (line of sight), and a walled-off portal is reported as no access, not dug to', async () => {
  const BOX = [8, 64, 4], CENTER = [25, 64, -25]
  const testRig = rig({ pos: [6.5, 64, 6.5], inv: { bread: 12 }, storage: false, depositStub: false })
  const { bot } = testRig
  try {
    bot.addChest(...BOX, 27, {})
    const ring = ringAround(CENTER)
    ring.forEach((pos) => bot.setBlock(...pos, 'end_portal_frame', { eye: true, facing: 'north' }))
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'endprep-wall-'))
    bot._ap = { S: bodySkills(bot, dir) }
    const { makeEndIo } = require('../brain/endprep')
    const io = makeEndIo({ api: { nav: null, goals, safehand: { ensureSafeForMove: async () => {} } }, bot, S: bot._ap.S, ctx: fakeCtx(), log() {} })
    bot.entity.position = new Vec3(CENTER[0] + 0.5, 64, CENTER[2] - 4 + 0.5)
    const open = await io.viewFrames(ring[0])
    assert.ok(open.frames.length > 0)
    assert.strictEqual(assessPortal(open.frames).eyes, open.frames.length)
    // a stone wall between the bot and the ring: nothing is read through it
    for (let wallX = CENTER[0] - 4; wallX <= CENTER[0] + 4; wallX++) for (let wallY = 64; wallY <= 67; wallY++) bot.setBlock(wallX, wallY, CENTER[2] - 3, 'stone')
    const walled = await io.viewFrames(ring[0])
    assert.deepStrictEqual(walled.frames, [], 'no x-ray: frames behind the wall are unknown')

    const host = moduleHost(bot, dir, standIn(bot, { blocked: (target) => target.z < -10 }))
    bot.entity.position = new Vec3(6.5, 64, 6.5)
    const mod = require('../brain/endprep')(host.api)
    host.chat(`end chest ${BOX.join(' ')}`); host.chat(`end portal ${ring[0].join(' ')}`)
    host.chat('end route')
    const lines = await host.runQueued()
    assert.match(lines[0], /^End route no-access: no walkable way to the portal: stopped \d+ blocks short .*agreed way in/)
    assert.strictEqual(mod.status().route.status, 'no-access')
    assert.ok(!bot.actions.some(action => /dig|place/.test(action[0])))
    assert.match(host.chat('end status'), /not ready: the last route check was no-access/)
  } finally { testRig.stop(); try { bot.emit('end') } catch {} }
})

// the live throw: entity events as a server would send them for an eye that flies and drops, or shatters
function throwingBot({ drop = true, reachable = true, flight = [[1, 0.3, 0], [4, 1.2, 0.2], [8, 2, 0.4], [12, 2.4, 0.6]] } = {}) {
  const bot = new EventEmitter()
  let eyes = 3
  bot.entity = { position: new Vec3(0.5, 64, 0.5) }
  bot.entities = {}
  bot.inventory = { items: () => (eyes ? [{ name: 'ender_eye', count: eyes }] : []) }
  bot.equip = async () => {}
  bot.activateItem = () => {
    eyes--
    const eye = { id: 77, name: 'eye_of_ender', position: new Vec3(0.5, 65.6, 0.5) }
    setImmediate(() => {
      bot.emit('entitySpawn', eye)
      for (const [dx, dy, dz] of flight) { eye.position = new Vec3(0.5 + dx, 65.6 + dy, 0.5 + dz); bot.emit('entityMoved', eye) }
      if (drop) bot.entities[78] = { id: 78, name: 'item', position: new Vec3(eye.position.x, 64, eye.position.z), getDroppedItem: () => ({ name: 'ender_eye' }) }
      bot.emit('entityGone', eye)
    })
  }
  const skills = { count: (name) => (name === 'ender_eye' ? eyes : 0) }
  const nav = { walks: [], goto: async (goal, opts) => { nav.walks.push([goal.x, goal.z, opts.escalate]); if (reachable) { eyes++; delete bot.entities[78] } return { ok: reachable } } }
  return { bot, skills, nav, eyesLeft: () => eyes }
}

test('the live throw io: follows the eye entity, reads its bearing, walks to the dropped eye and picks it up; a broken or unreachable eye is reported', async () => {
  const { makeEndIo } = require('../brain/endprep')
  const throwWith = async (opts) => {
    const fixture = throwingBot(opts)
    const io = makeEndIo({ api: { nav: fixture.nav, goals, safehand: { ensureSafeForMove: async () => {} } }, bot: fixture.bot, S: fixture.skills, ctx: fakeCtx(), log() {} })
    return { result: await io.throwEye(), fixture }
  }
  const picked = await throwWith({})
  assert.strictEqual(picked.result.outcome, 'picked')
  assert.strictEqual(picked.result.samples.length, 5)
  const ray = rayOf(picked.result.samples)
  assert.ok(Math.abs(Math.atan2(ray.direction[1], ray.direction[0])) < 0.06, 'bearing east, read from the flight')
  assert.deepStrictEqual(picked.fixture.nav.walks, [[12, 1, false]], 'one plain walk to the dropped eye')
  assert.strictEqual(picked.fixture.eyesLeft(), 3)
  assert.strictEqual((await throwWith({ drop: false })).result.outcome, 'shattered')
  const left = await throwWith({ reachable: false })
  assert.strictEqual(left.result.outcome, 'left')
  assert.strictEqual(left.fixture.eyesLeft(), 2)
})

test('through brain/index.js: the module loads, answers "end" phrases, adds no routine and starts nothing by itself', async () => {
  const attachBrain = require('../brain')
  const testRig = rig({ storage: false, depositStub: false })
  const said = []
  const brain = attachBrain({
    bot: testRig.bot, say: (text) => said.push(text), goals: testRig.bot.goals, tryGoto: testRig.bot.tryGoto, stopNav() {}, navigateRaw() {}, navActive: () => false, handleCommand: () => false,
    farm: { isBusy: () => false, stop() {}, async harvest() {}, async storeCrops() {} }, excavation: { isRunning: () => false, stop() {} }, routines: { farm: false, lastFarmRun: 0 }, saveRoutines() {},
    jobs: { async bedRoutine() {} }, dir: testRig.dir, stateDir: path.join(testRig.dir, 'state'), idleAfterMs: 30,
    moduleEntries: ['charcoal', 'warehouse', 'kits', 'endprep'].map(name => ({ name, path: path.join(__dirname, '..', 'brain', name, 'index.js') }))
  })
  try {
    assert.ok(!brain.status().logTail.some(line => /BRAIN_MODULE_ERROR/.test(line)), brain.status().logTail.join(' / '))
    assert.ok(!brain.scheduler.status().routines.some(routine => /end/.test(routine.name)), 'no routine: the expedition is only prepared on request')
    const route = (text) => brain.route('OGWO', text, { handleCommand: () => false })
    route('end chest 1 64 1'); route('end portal 300 30 -200'); route('end status')
    assert.match(said.at(-1), /^End prep idle: pickup 1 64 1, portal 300 30 -200; not ready: the route has not been walked; the kit has not been packed\.$/, said.join(' | '))
    route('kit chest 2 64 2'); route('kit status')
    assert.match(said.at(-1), /^Kit idle: chest 2 64 2/, 'the expedition kit module still answers its own phrases')
    assert.ok(brain.scheduler.idle(), 'nothing queued')
  } finally { brain.stop(); testRig.stop(); try { testRig.bot.emit('end') } catch {} }
})
