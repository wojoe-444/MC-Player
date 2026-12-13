'use strict'
// Audit of #569 (docs/WOOD-PROBE-AUDIT.md). Unmodified production code only:
// the real observer samples a walking bot every two seconds on a fake clock, the real world
// store saves and reopens, and the real picker (choose, then G.step for wood and wood-stock)
// reads what was stored. Nothing here writes a leg or a cost directly.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')
const memory = require('../brain/memory/world')
const { createObserver } = require('../brain/memory/world/observer')
const { choose } = require('../brain/autopilot/wood-choice')

const ORIGIN = new Vec3(0, 64, 0), NEAR = new Vec3(16, 64, 0), FAR = new Vec3(-20, 64, 0)
// The #569 fixture: the nearer trunk takes a 12 s walk (a detour), the farther one 6 s.
const WALK = { near: 12, far: 6 }
const stand = p => p.offset(0, 0, 1)
const T0 = Date.UTC(2026, 11, 12, 12)
const trunks = () => [NEAR, FAR].map(position => ({ position, name: 'oak_log' }))

// One observer for a whole journey, sampled on a fixed two-second grid like its setInterval.
// Each trip ends on a grid sample, so its recorded time depends only on its own dwell.
function journey(bot, mem, clock, walks = WALK, cfg) {
  const observer = createObserver({ bot, mem, now: () => clock.t, Vec3, cfg: { rays: 0, ...cfg } })
  let next = clock.t, at = () => bot.entity.position
  const until = end => {
    while (next <= end) { clock.t = next; bot.entity.position = at(next); observer.sample(); next += 2000 }
    clock.t = end
    bot.entity.position = at(end)
  }
  const stay = ms => { const p = bot.entity.position; at = () => p; until(clock.t + ms) }
  const walk = (to, secs) => {
    const a = bot.entity.position, s = clock.t, ms = secs * 1000
    at = t => t >= s + ms ? to : a.plus(to.minus(a).scaled((t - s) / ms))
    until(s + ms)
  }
  // An ordinary round trip: dwell where it stands, walk out, work at the tree, walk back.
  const trip = (tree, dwell, work = 10) => {
    stay(dwell * 1000)
    const home = bot.entity.position
    walk(stand(tree === 'near' ? NEAR : FAR), walks[tree])
    stay(work * 1000)
    walk(home, walks[tree])
    if (next - 2000 < clock.t) stay(next - clock.t)
  }
  return { observer, stay, walk, trip }
}

function makeBot(bag = []) {
  return Object.assign(new EventEmitter(), {
    version: '1.21.6', username: 'WoodReviewer', game: { dimension: 'overworld' },
    time: { day: 2, timeOfDay: 6000 }, health: 20, food: 20, entities: {}, clickWindow() {}, equip() {},
    entity: { position: ORIGIN, yaw: 0, pitch: 0 }, registry: { blocksArray: [] },
    inventory: Object.assign(new EventEmitter(), { emptySlotCount: () => 12, items: () => bag }), blockAt: () => null
  })
}

// Real memory, observer and picker gate without the skill stack, for enumeration.
function light(t, walks, cfg) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wood-review-'))
  const bot = makeBot(), clock = { t: T0 }
  const open = () => memory.open({ dir, world: { id: 'wood-review' }, player: bot.username, now: () => clock.t })
  bot._memory = { world: open() }
  t.after(() => { bot._memory.world.dispose(); fs.rmSync(dir, { recursive: true, force: true }) })
  const S = { bot, dist: p => bot.entity.position.distanceTo(p), inZone: () => true, hazardNear: () => ({}) }
  return { bot, clock, ...journey(bot, bot._memory.world, clock, walks, cfg),
    restart: () => { bot._memory.world.save(); bot._memory.world.dispose(); bot._memory.world = open() },
    decide: () => { bot.entity.position = ORIGIN; return choose(S, trunks(), 6, 150000, () => false) },
    cost: tree => bot._memory.world.travelCost(ORIGIN, tree === 'near' ? NEAR : FAR) }
}

// The #569 test rig with the full G.step, fed only by the journey.
function rig(t, { stock = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wood-review-'))
  const saved = {}
  for (const [k, v] of Object.entries({ BOT_REGISTRY: path.join(dir, 'registry.json'), AUTOPILOT_WOOD_CHOICE: 'on',
    OFFLINE_WOOD_PROBE: undefined })) {
    saved[k] = process.env[k]
    if (v === undefined) delete process.env[k]; else process.env[k] = v
  }
  const kit = ['furnace', 'stone_sword', 'torch', 'bread', 'cobblestone', 'oak_planks', 'crafting_table', 'stick', 'stone_pickaxe', 'ladder']
  // The real kit check counts separate serviceable tools, not a stack of two.
  const bag = stock ? kit.flatMap(name => name === 'stone_pickaxe'
    ? [0, 1].map(() => ({ name, count: 1, maxDurability: 131, durabilityUsed: 0 }))
    : [{ name, count: 16 }]) : []
  const bot = makeBot(bag), clock = { t: T0 }
  const api = { statePath: f => path.join(dir, f), now: () => clock.t, worldId: 'wood-review',
    profile: { get: () => ({ role: 'hillclimber', name: bot.username }) } }
  const open = () => memory.open({ dir, world: { id: api.worldId }, player: bot.username, now: api.now })
  bot._memory = { world: open() }
  t.mock.method(Date, 'now', api.now)
  const cuts = []
  t.after(() => { clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer) })
  const S = require('../brain/autopilot/skills')({ bot, api, log: () => {} })
  const G = require('../brain/autopilot/goals')(S, {}, api, () => {})
  t.after(() => {
    G.dispose()
    bot._memory.world?.dispose()
    bot._skillLearn?.dispose()
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const trees = trunks()
  bot.findBlocks = ({ matching }) => matching.includes(S.mcData.blocksByName.oak_log.id) ? trees.map(b => b.position) : []
  bot.dig = async b => { cuts.push(b.position.x); trees.splice(trees.indexOf(b), 1) }
  Object.assign(S, {
    exposed: () => true, canSee: () => true, block: p => trees.find(b => b.position.equals(p)),
    skyVisible: () => true, wait: async () => {}, equipFor: async () => true, toolTier: () => stock ? 2 : 0,
    pickup: async () => { const n = cuts.length - S.logs(); if (n > 0) { bag.push({ name: 'oak_log', count: n }); bot.inventory.emit('updateSlot') } },
    approach: async b => {
      clock.t += (b.position.x < 0 ? WALK.far : WALK.near) * 1000
      bot.entity.position = stand(b.position)
      bot.emit('move')
      return true
    }
  })
  G.state.home = [0, 64, 0]
  if (stock) require('../brain/autopilot/plan')(G, S, {}, api, () => {})
  const j = journey(bot, bot._memory.world, clock)
  return { bot, clock, ...j, cuts,
    restart: () => { j.observer.stop(); bot._memory.world.save(); bot._memory.world.dispose(); bot._memory.world = open() },
    step: async () => {
      bot.entity.position = ORIGIN
      assert.equal(G.pick().id, stock ? 'wood-stock' : 'wood')
      await G.step()
      return cuts[0]
    },
    cost: tree => bot._memory.world.travelCost(ORIGIN, tree === 'near' ? NEAR : FAR) }
}

// Dwell times that cover the observer's eight-second leg cycle (open, close after six idle
// seconds, reopen two seconds later) in half-second steps, all equally likely.
const DWELLS = Array.from({ length: 16 }, (_, i) => 8 + i / 2)
const tally = list => list.reduce((m, k) => ({ ...m, [k]: (m[k] || 0) + 1 }), {})

function oneTrip(t, tree, dwell, walks, cfg) {
  const r = light(t, walks, cfg)
  r.stay(16000)
  r.trip(tree, dwell)
  r.restart()
  const c = r.cost(tree)
  return { label: c.known ? `${c.basis}:${c.secs}` : 'none',
    legs: JSON.stringify(r.bot._memory.world.data.legs.map(l => [l.a.map(Math.round), l.b.map(Math.round), l.secs])) }
}

test('the recorded walk depends on when the bot leaves, not only on the route', async t => {
  const seen = {}
  for (const tree of ['near', 'far']) seen[tree] = tally(DWELLS.map(d => oneTrip(t, tree, d).label))
  // A true 6 s walk is stored as 6 to 12 s and a true 12 s walk as 12 to 18 s: the leg opens at
  // the observer's last idle sample, up to six seconds before departure, and ends on a sample.
  // When the bot leaves in the two seconds after an idle leg closes, the reopened leg starts
  // mid-walk with under 16 blocks to go and nothing is stored (a quarter of the slow 16-block walks, an eighth of the 20-block ones).
  assert.deepEqual(seen.far, { 'walked:6': 3, 'walked:8': 4, 'walked:10': 4, 'walked:12': 3, none: 2 })
  assert.deepEqual(seen.near, { 'walked:12': 1, 'walked:14': 4, 'walked:16': 4, 'walked:18': 3, none: 4 })
})

// Group the sixteen dwells by what one trip records, then run the full four-trip journey once
// per unordered pair of groups for each trunk, weighted by the dwells behind it.
function switchRate(t, walks, cfg) {
  const pairs = {}
  for (const tree of ['near', 'far']) {
    const by = new Map()
    for (const dwell of DWELLS) {
      const { legs } = oneTrip(t, tree, dwell, walks, cfg)
      if (!by.has(legs)) by.set(legs, { dwell, n: 0 })
      by.get(legs).n++
    }
    const c = [...by.values()]
    pairs[tree] = c.flatMap((x, i) => c.slice(i).map(y => ({ x, y, n: x.n * y.n * (x === y ? 1 : 2) })))
  }
  let switched = 0, total = 0
  for (const near of pairs.near) for (const far of pairs.far) {
    const r = light(t, walks, cfg)
    r.stay(16000)
    r.trip('near', near.x.dwell); r.trip('near', near.y.dwell); r.trip('far', far.x.dwell); r.trip('far', far.y.dwell)
    r.restart()
    total += near.n * far.n
    if (r.decide()) switched += near.n * far.n
  }
  assert.equal(total, 16 ** 4)
  return switched
}

test('with ordinary departure times the fixture saving is rarely accepted', async t => {
  // The #569 fixture opens each leg exactly at departure and switches every time. With the
  // departure uniform over the observer's cycle the same 6 s saving is taken in 13.7% of journeys.
  assert.equal(switchRate(t, WALK), 9001)
})

test('timing noise alone seldom switches to a slower trunk', async t => {
  // Flat ground: 16 blocks in 4 s to the nearer trunk, 20 blocks in 5 s to the farther one.
  // The 1.5 range ratio and the 5 s margin hold: 9 of 65536 journeys pick the slower trunk.
  assert.equal(switchRate(t, { near: 4, far: 5 }), 9)
})

for (const stock of [false, true]) {
  const id = stock ? 'wood-stock' : 'wood'
  const ideal = r => { r.trip('near', 8); r.trip('near', 8); r.trip('far', 8); r.trip('far', 8) }

  test(id + ': two clean forward walks per trunk switch the real step after a store restart', async t => {
    const r = rig(t, { stock })
    r.stay(16000)
    ideal(r)
    r.restart()
    assert.deepEqual([r.cost('near').range, r.cost('far').range], [[12, 12], [6, 6]])
    assert.equal(await r.step(), -20)
  })

  test(id + ': the picker uses outbound evidence even when the default estimate selects the reverse leg', async t => {
    const r = rig(t, { stock })
    // Treeless start reached from the grove: the first stored leg is grove -> start.
    r.bot.entity.position = stand(FAR)
    r.stay(16000)
    r.walk(ORIGIN, WALK.far)
    r.stay(2000)
    ideal(r)
    r.restart()
    const far = r.cost('far')
    assert.equal(far.basis, 'walked-reverse')
    const forward = r.bot._memory.world.data.legs.find(l => l.a[0] === 0 && l.b[0] === -20)
    assert.deepEqual([forward.ok, forward.min, forward.max], [2, 6, 6])
    const outbound = r.bot._memory.world.travelCost(ORIGIN, FAR, { forwardOnly: true })
    assert.equal(outbound.basis, 'walked')
    assert.equal(await r.step(), -20)
  })

  test(id + ': a replay launched an hour after the last walk cannot switch', async t => {
    const first = rig(t, { stock })
    first.stay(16000)
    ideal(first)
    first.restart()
    first.clock.t += 52 * 60000
    assert.equal(await first.step(), -20)
    // The other arm starts from the same checkpoint one six-minute arm plus startup later.
    const second = rig(t, { stock })
    second.stay(16000)
    ideal(second)
    second.restart()
    second.clock.t += 61 * 60000
    assert.equal(await second.step(), 16)
  })
}

const SLIDE = { slideIdleStart: true }

test('sliding departure retains every walk across phases and limits lead on the fixed grid', t => {
  for (const walks of [WALK, { near: 4, far: 5 }]) for (const tree of ['near', 'far']) {
    for (const dwell of DWELLS) {
      const { label } = oneTrip(t, tree, dwell, walks, SLIDE)
      const elapsed = walks[tree]
      const sampled = 2 * (Math.ceil((dwell + elapsed) / 2) - Math.floor(dwell / 2))
      assert.equal(label, 'walked:' + sampled, JSON.stringify({ tree, dwell, elapsed }))
    }
  }
  assert.equal(switchRate(t, WALK, SLIDE), 38656)
  assert.equal(switchRate(t, { near: 4, far: 5 }, SLIDE), 0)
})

test('sliding start includes a brief stop, splits at six idle seconds and ignores short legs', t => {
  for (const pause of [4, 6]) {
    const r = light(t, WALK, SLIDE)
    r.stay(14000)
    r.walk(NEAR, 4)
    r.stay(pause * 1000)
    const end = NEAR.offset(16, 0, 0)
    r.walk(end, 4)
    r.stay(6000)
    r.walk(end.offset(15, 0, 0), 4)
    r.stay(6000)
    r.restart()
    const legs = r.bot._memory.world.data.legs.map(l => [l.a[0], l.b[0], l.secs])
    assert.deepEqual(legs, pause === 4 ? [[0, 32, 12]] : [[0, 16, 4], [16, 32, 4]])
  }
})

test('irregular samples and sub-threshold position jitter use the last quiet sample', t => {
  const r = light(t, WALK, SLIDE)
  // Actual walk from 9.5 to 15.5 seconds. Last quiet sample at 8.1, arrival seen at 16.2.
  for (const [ms, x] of [[0, 0], [2100, 0.1], [3800, 0], [6050, 0.2], [8100, 0],
    [10100, 1.6], [11900, 6.4], [14150, 12.4], [16200, 16], [18100, 16.1], [22400, 16]]) {
    r.clock.t = T0 + ms
    r.bot.entity.position = ORIGIN.offset(x, 0, 0)
    r.observer.sample()
  }
  r.restart()
  assert.equal(r.bot._memory.world.data.legs[0].secs, 8.1)
})

test('a changed route keeps the full range and vetoes a switch after restart', t => {
  const walks = { ...WALK }
  const r = light(t, walks, SLIDE)
  r.trip('near', 14)
  r.stay(14000)
  r.walk(ORIGIN.offset(8, 0, 24), 10)
  r.walk(stand(NEAR), 10)
  r.stay(10000)
  r.walk(ORIGIN, 12)
  r.trip('far', 14)
  r.trip('far', 14)
  r.restart()
  assert.deepEqual(r.cost('near').range, [12, 20])
  assert.deepEqual(r.cost('far').range, [6, 6])
  assert.ok(!r.decide())
})

test('death and observer stop/start interrupt a walk before it can close', t => {
  for (const event of ['death', 'stop']) {
    const r = light(t, WALK, SLIDE)
    r.observer.start()
    try {
      r.stay(14000)
      r.walk(NEAR, 4)
      if (event === 'death') r.bot.emit('death')
      else { r.observer.stop(); r.observer.start() }
      r.stay(8000)
      assert.equal(r.observer.stats.errors, 0)
    } finally { r.observer.stop() }
    r.restart()
    assert.equal(r.cost('near').known, false)
  }
})

test('observer restart discards unfinished travel and pooled timings identify mixed history', t => {
  const r = light(t)
  r.trip('near', 12)
  r.stay(8000)
  r.walk(FAR, 6)
  r.restart()
  assert.equal(r.cost('far').known, false)
  assert.equal(r.bot._memory.world.data.legs[0].slidingOk, undefined)
  r.bot.entity.position = ORIGIN
  for (const cfg of [SLIDE, undefined]) {
    const j = journey(r.bot, r.bot._memory.world, r.clock, WALK, cfg)
    j.trip('near', 12)
    j.stay(8000)
    r.restart()
    const leg = r.bot._memory.world.data.legs.find(l => l.a[0] === 0)
    assert.deepEqual([leg.slidingOk, leg.ok, leg.min, leg.max], [1, cfg ? 2 : 3, 12, 16])
    assert.equal(r.cost('far').known, false)
  }
})
