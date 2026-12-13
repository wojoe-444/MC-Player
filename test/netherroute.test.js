// brain/netherroute (issue #741, CIV-31): a protected Nether supply route between two declared portals. Serial, offline, deterministic.
// Part 1 drives the pure loop (brain/netherroute/route.js) in a two-dimension fixture world whose own ledgers (source stock, store stock,
// bag) the measured figures are compared with. Part 2 drives the module by chat over the real autopilot body skills (S.fetch, S.store and
// their skill contracts) in the mock bot's world, with the dimension switched by the test when the bot steps into a portal cell.
// Fixture assumptions: a portal sends the bot to its linked cell at once; the straight step and the pathfinder are teleports (in part 2 the
// nav SegmentWalker is replaced, so its live checks are not exercised here); a chest slot holds 64; every non-air block of the mock is a
// full cube; there is no fall damage, no mob attacks and no hunger.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Vec3 } = require('vec3')
const { runRoute, normalizeConfig, configGap, report, unblock, MAX_FAILS } = require('../brain/netherroute/route')
const { assessLanding, stepOutCells, chestInReach, distance, flatDistance } = require('../brain/netherroute/endpoint')

const OW = 'overworld', NE = 'the_nether'
const HOME_PORTAL = [0, 64, 0], HOME_LANDING = [2, 64, 0], STORE = [8, 64, 3]
const FAR_PORTAL = [100, 70, 100], FAR_LANDING = [102, 70, 100], SOURCE = [104, 70, 100]
const STRAY_PORTAL = [140, 70, 140]
const key = (pos) => pos.join(',')
const CONFIG = (wants = [{ item: 'quartz', count: 96 }], extra = {}) => ({
  home: { portal: HOME_PORTAL, landing: HOME_LANDING, chest: STORE },
  far: { portal: FAR_PORTAL, landing: FAR_LANDING, chest: SOURCE },
  wants, ...extra
})
const abortError = () => { const error = new Error('aborted: user-stop'); error.name = 'AbortError'; return error }

// ---- part 1: a fixture world with two dimensions ----
function makeWorld({ source = { quartz: 100, gold_nugget: 30 }, store = { quartz: 10 } } = {}) {
  const world = { blocks: { [OW]: new Map(), [NE]: new Map() }, chests: { [OW]: new Map(), [NE]: new Map() }, links: new Map(), dead: new Set(), mobs: [] }
  const floorY = { [OW]: 63, [NE]: 69 }
  world.set = (dim, pos, name) => world.blocks[dim].set(key(pos), name)
  world.look = (dim, pos) => {
    if (world.unloaded && world.unloaded(dim, pos)) return null
    const name = world.blocks[dim].get(key(pos)) || (pos[1] <= floorY[dim] ? (dim === OW ? 'stone' : 'netherrack') : 'air')
    return { name, fullCube: !/^(air|nether_portal|lava|fire)$/.test(name) }
  }
  world.portal = (dim, pos, toDim, arrive) => {
    world.set(dim, pos, 'nether_portal'); world.set(dim, [pos[0], pos[1] + 1, pos[2]], 'nether_portal')
    world.links.set(`${dim}|${key(pos)}`, { dim: toDim, arrive })
  }
  world.portal(OW, HOME_PORTAL, NE, FAR_PORTAL)
  world.portal(NE, FAR_PORTAL, OW, HOME_PORTAL)
  world.addChest = (dim, pos, contents) => { world.set(dim, pos, 'chest'); world.chests[dim].set(key(pos), { ...contents }) }
  world.addChest(OW, STORE, store)
  world.addChest(NE, SOURCE, source)
  world.count = (dim, pos, item) => world.chests[dim].get(key(pos))[item] || 0
  world.contents = (dim, pos) => Object.fromEntries(Object.entries(world.chests[dim].get(key(pos))).filter(([, count]) => count > 0))
  return world
}

function traveller(world, { bag = {}, dim = OW, at = HOME_LANDING, health = 20, food = 20, hooks = {} } = {}) {
  const body = { dim, at: [...at], bag: { ...bag }, calls: [], clock: 1e6, health, food, hooks }
  const add = (item, count) => { body.bag[item] = (body.bag[item] || 0) + count; if (body.bag[item] <= 0) delete body.bag[item] }
  body.add = add
  const io = {
    now: () => body.clock,
    checkpoint() { if (body.hooks.abortAt && body.hooks.abortAt(body)) { body.hooks.abortAt = null; throw abortError() } },
    dimension: () => body.dim,
    position: () => [...body.at],
    health: () => body.health,
    food: () => body.food,
    look: (pos) => world.look(body.dim, pos),
    hostilesNear: (pos, radius) => world.mobs.filter(mob => mob.dim === body.dim && distance(mob.at, pos) <= radius).length,
    count: (item) => body.bag[item] || 0,
    walkTo: async (pos) => {
      body.clock += 1000; body.calls.push(['walk', body.dim, key(pos)])
      if (body.dim !== OW && flatDistance(body.at, pos) > 3.5) return false
      if (world.look(body.dim, pos)?.name !== 'air') return false
      body.at = [...pos]
      io.checkpoint()
      return true
    },
    enterPortal: async (portal, want) => {
      body.clock += 5000; body.calls.push(['portal', body.dim, key(portal)])
      if (world.look(body.dim, portal)?.name !== 'nether_portal') return false
      body.at = [...portal]
      const link = world.links.get(`${body.dim}|${key(portal)}`)
      if (!link || world.dead.has(`${body.dim}|${key(portal)}`)) return false
      body.dim = link.dim; body.at = [...link.arrive]
      if (body.hooks.afterCross) body.hooks.afterCross(body)
      return body.dim === want
    },
    goto: async (pos) => { body.clock += 1000; body.calls.push(['goto', body.dim, key(pos)]); return world.chests[body.dim].has(key(pos)) },
    readChest: async (pos) => {
      body.clock += 1000; body.calls.push(['read', body.dim, key(pos)])
      if (body.hooks.readFails && body.hooks.readFails(pos, body)) return { error: 'open timeout' }
      const box = world.chests[body.dim].get(key(pos))
      if (!box) return { error: 'not in reach or not in view' }
      return { stacks: Object.entries(box).filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) }
    },
    fetch: async (pos, item, count) => {
      body.clock += 1000; body.calls.push(['fetch', body.dim, key(pos), item, count])
      const box = world.chests[body.dim].get(key(pos)), got = Math.min(count, box[item] || 0)
      box[item] = (box[item] || 0) - got; add(item, got)
      if (body.hooks.afterFetch) body.hooks.afterFetch(pos, item, got, body)
      return got
    },
    store: async (pos, item, count) => {
      body.clock += 1000; body.calls.push(['store', body.dim, key(pos), item, count])
      const moved = Math.min(count, body.bag[item] || 0), box = world.chests[body.dim].get(key(pos))
      box[item] = (box[item] || 0) + moved; add(item, -moved)
      if (body.hooks.afterStore) body.hooks.afterStore(pos, item, moved, body)
      return moved
    }
  }
  body.io = io
  return body
}
const run = (body, config, st, opts = {}) => runRoute(body.io, config, st, { save() {}, ...opts })
const portalsUsed = (body) => body.calls.filter(call => call[0] === 'portal').map(call => `${call[1]}:${call[2]}`)

test('acceptance: two round trips through the declared portals fill a 96 quartz order; own quartz, old stock and unrequested cargo stay put', async () => {
  const world = makeWorld()
  const body = traveller(world, { bag: { quartz: 5, bread: 8 } })
  const st = {}
  const result = await run(body, CONFIG(), st)
  assert.strictEqual(result.status, 'filled', result.why)
  assert.strictEqual(result.trips, 2)
  assert.deepStrictEqual(world.contents(OW, STORE), { quartz: 10 + 96 }, 'the store gained exactly the order on top of its old stock')
  assert.deepStrictEqual(world.contents(NE, SOURCE), { quartz: 4, gold_nugget: 30 }, 'only requested cargo left the source chest')
  assert.deepStrictEqual(body.bag, { quartz: 5, bread: 8 }, 'own quartz never stored')
  assert.deepStrictEqual(st.earned, { quartz: 96 })
  assert.deepStrictEqual(st.history.map(record => [record.status, record.load.quartz, record.earned.quartz, record.old.quartz, record.roundTrip]), [['delivered', 64, 64, 10, true], ['delivered', 32, 32, 74, true]])
  for (const record of st.history) {
    assert.deepStrictEqual(record.legs.map(leg => [leg.from, leg.to, leg.verified, leg.attempts]), [[OW, NE, true, 1], [NE, OW, true, 1]])
    assert.deepStrictEqual(record.legs[0].arrival, FAR_PORTAL)
    assert.deepStrictEqual(record.legs[1].arrival, HOME_PORTAL)
    assert.deepStrictEqual([record.lost, record.uncredited, record.gained], [{}, {}, {}])
  }
  assert.deepStrictEqual(st.proof, { roundTrips: 2, earningTrips: 2 })
  assert.strictEqual(st.repeatable, true)
  assert.strictEqual(st.trip, null)
  assert.deepStrictEqual(portalsUsed(body), [`${OW}:0,64,0`, `${NE}:100,70,100`, `${OW}:0,64,0`, `${NE}:100,70,100`])
  const netherWalks = body.calls.filter(call => call[1] === NE && call[0] === 'walk').map(call => call[2])
  assert.ok(netherWalks.every(cell => cell === key(FAR_LANDING)), `the only Nether walk is onto the landing: ${netherWalks}`)
  assert.ok(!body.calls.some(call => call[1] === NE && call[0] === 'goto'), 'no pathfinding in the Nether')
  const book = report(CONFIG(), st)
  assert.deepStrictEqual([book.earned, book.remaining, book.repeatable, book.openTrip], [{ quartz: 96 }, {}, true, null])
  assert.ok(book.assumed.length >= 3 && book.assumed.every(line => typeof line === 'string'))
  assert.strictEqual((await run(body, CONFIG(), st)).status, 'filled', 'a filled order walks nowhere')
})

test('endpoint checks: lava, fire, a hole, a blocked landing, unloaded cells and hostiles each fail; step-out cells and chest reach', () => {
  const world = makeWorld()
  const look = (pos) => world.look(NE, pos)
  assert.deepStrictEqual(assessLanding(look, FAR_LANDING), { ok: true })
  world.set(NE, [FAR_LANDING[0], 69, FAR_LANDING[2] + 2], 'lava')
  assert.match(assessLanding(look, FAR_LANDING).why, /^lava at 102 69 102/)
  assert.strictEqual(assessLanding(look, FAR_LANDING).kind, 'hazard')
  world.set(NE, [FAR_LANDING[0], 69, FAR_LANDING[2] + 2], 'netherrack')
  world.set(NE, [FAR_LANDING[0], 69, FAR_LANDING[2]], 'air')
  assert.match(assessLanding(look, FAR_LANDING).why, /no safe floor/)
  world.set(NE, [FAR_LANDING[0], 69, FAR_LANDING[2]], 'magma_block')
  assert.match(assessLanding(look, FAR_LANDING).why, /no safe floor/)
  world.set(NE, [FAR_LANDING[0], 69, FAR_LANDING[2]], 'netherrack')
  world.set(NE, [FAR_LANDING[0], 71, FAR_LANDING[2]], 'netherrack')
  assert.match(assessLanding(look, FAR_LANDING).why, /blocked/)
  world.set(NE, [FAR_LANDING[0], 71, FAR_LANDING[2]], 'air')
  world.set(NE, [FAR_LANDING[0] - 1, 72, FAR_LANDING[2]], 'fire')
  assert.match(assessLanding(look, FAR_LANDING).why, /^fire at/)
  world.set(NE, [FAR_LANDING[0] - 1, 72, FAR_LANDING[2]], 'air')
  world.unloaded = (dim, pos) => pos[0] === 104
  assert.strictEqual(assessLanding(look, FAR_LANDING).kind, 'unseen')
  world.unloaded = null
  assert.deepStrictEqual(assessLanding(look, FAR_LANDING, { hostiles: 2 }), { ok: false, kind: 'hostile', why: '2 hostile mobs near the landing 102 70 100' })
  const cells = stepOutCells(look, FAR_PORTAL)
  assert.ok(cells.length >= 4 && cells.every(cell => world.look(NE, cell).name === 'air'), JSON.stringify(cells))
  assert.ok(chestInReach(FAR_LANDING, SOURCE) && !chestInReach(FAR_LANDING, [107, 70, 100]))
  assert.strictEqual(configGap(normalizeConfig(CONFIG())), null)
  assert.match(configGap(normalizeConfig({ ...CONFIG(), far: { portal: FAR_PORTAL, landing: FAR_LANDING, chest: [108, 70, 100] } })), /source chest must be in reach/)
  assert.match(configGap(normalizeConfig({ ...CONFIG(), home: { portal: HOME_PORTAL, landing: HOME_PORTAL, chest: STORE } })), /beside its portal, not in it/)
  assert.match(configGap(normalizeConfig({ ...CONFIG(), home: { portal: HOME_PORTAL, landing: [6, 64, 0], chest: STORE } })), /more than 3 blocks/)
  assert.match(configGap(normalizeConfig(CONFIG([]))), /nothing is requested/)
  assert.match(configGap(normalizeConfig({ wants: [{ item: 'quartz', count: 1 }] })), /supply portal home X Y Z/)
})

test('the overworld landing is checked before crossing: lava blocks the route, a hostile or low health only stops this trip', async () => {
  const world = makeWorld()
  world.set(OW, [3, 64, 2], 'lava')
  const body = traveller(world)
  const st = {}
  let result = await run(body, CONFIG(), st)
  assert.deepStrictEqual([result.status, portalsUsed(body)], ['unsafe-landing', []])
  assert.match(st.blocked, /^unsafe-landing: lava at 3 64 2/)
  assert.strictEqual((await run(body, CONFIG(), st)).status, 'blocked')
  world.set(OW, [3, 64, 2], 'air')
  unblock(st)
  world.mobs.push({ dim: OW, at: [6, 64, 0] })
  result = await run(body, CONFIG(), st)
  assert.deepStrictEqual([result.status, st.blocked, st.failures, portalsUsed(body)], ['hostile', null, 1, []])
  world.mobs.length = 0
  body.health = 9
  result = await run(body, CONFIG(), st)
  assert.strictEqual(result.status, 'low-health')
  assert.match(st.blocked, new RegExp(`^${MAX_FAILS} trips in a row earned nothing`), 'two stops in a row block the route')
  assert.deepStrictEqual(portalsUsed(body), [], 'it never stepped into the portal')
  assert.deepStrictEqual(world.contents(NE, SOURCE), { quartz: 100, gold_nugget: 30 })
})

test('a portal that sends the bot somewhere else: it goes straight back through it, takes nothing and blocks the route', async () => {
  const world = makeWorld()
  world.portal(OW, HOME_PORTAL, NE, STRAY_PORTAL)
  world.portal(NE, STRAY_PORTAL, OW, HOME_PORTAL)
  const body = traveller(world)
  const st = {}
  const result = await run(body, CONFIG(), st)
  assert.strictEqual(result.status, 'wrong-portal')
  assert.match(result.why, /took me to 140 70 140 in the Nether, not to the declared portal 100 70 100; I went straight back through it/)
  assert.deepStrictEqual([body.dim, body.at], [OW, HOME_LANDING])
  assert.match(st.blocked, /^wrong-portal/)
  assert.deepStrictEqual(world.contents(NE, SOURCE), { quartz: 100, gold_nugget: 30 })
  assert.strictEqual(st.trip, null)
  assert.deepStrictEqual(st.history[0].legs[0].retreat, true)
  const walks = body.calls.filter(call => call[0] === 'walk' && call[1] === NE).map(call => call[2].split(',').map(Number))
  assert.ok(walks.length === 1 && flatDistance(walks[0], STRAY_PORTAL) <= 2, 'one step out beside the stray portal, nothing further')
})

test('an unsafe Nether landing: back through the portal at once; with no safe cell beside the portal it stays put and reports stranded', async () => {
  const world = makeWorld()
  world.set(NE, [102, 69, 102], 'lava')
  const body = traveller(world)
  const st = {}
  let result = await run(body, CONFIG(), st)
  assert.strictEqual(result.status, 'unsafe-landing')
  assert.match(result.why, /lava at 102 69 102.*went straight back/)
  assert.deepStrictEqual([body.dim, body.at, world.contents(NE, SOURCE)], [OW, HOME_LANDING, { quartz: 100, gold_nugget: 30 }])
  assert.match(st.blocked, /^unsafe-landing/)
  // every cell beside the Nether portal is walled in: nowhere safe to step out to
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const reach of [1, 2]) world.set(NE, [100 + dx * reach, 70, 100 + dz * reach], 'netherrack')
  unblock(st)
  result = await run(body, CONFIG(), st)
  assert.strictEqual(result.status, 'stranded')
  assert.deepStrictEqual([body.dim, body.at], [NE, FAR_PORTAL])
  assert.ok(st.trip, 'the trip stays open while the bot is in the Nether')
  assert.match(st.blocked, /^stranded/)
  assert.strictEqual(report(CONFIG(), st).openTrip.lastStop.status, 'stranded')
})

test('a dead portal: two tries, back on the landing, blocked; on the way home the cargo waits in the Nether until "supply home" after a fix', async () => {
  const world = makeWorld()
  world.dead.add(`${OW}|${key(HOME_PORTAL)}`)
  const body = traveller(world)
  const st = {}
  let result = await run(body, CONFIG(), st)
  assert.deepStrictEqual([result.status, portalsUsed(body).length, body.dim, body.at], ['portal-dead', 2, OW, HOME_LANDING])
  assert.match(st.blocked, /^portal-dead: the portal at 0 64 0 did not take me through in 2 tries/)
  world.dead.clear()
  unblock(st)
  // the Nether side dies after the bot crossed out
  body.hooks.afterCross = (traveller) => { if (traveller.dim === NE) world.dead.add(`${NE}|${key(FAR_PORTAL)}`) }
  result = await run(body, CONFIG(), st)
  assert.deepStrictEqual([result.status, body.dim, body.at, body.bag], ['portal-dead', NE, FAR_LANDING, { quartz: 64 }])
  assert.ok(st.trip && st.trip.loaded && !st.trip.crossedBack)
  assert.strictEqual((await run(body, CONFIG(), st)).status, 'blocked', '"supply start" refuses while blocked')
  world.dead.clear(); body.hooks.afterCross = null
  result = await run(body, CONFIG(), st, { mode: 'home' })
  assert.strictEqual(result.status, 'delivered', 'the recovery runs while blocked and credits a verified return')
  assert.deepStrictEqual([body.dim, world.count(OW, STORE, 'quartz'), world.count(NE, SOURCE, 'quartz'), st.earned.quartz], [OW, 74, 36, 64])
  assert.strictEqual(st.trip, null)
  assert.ok(st.blocked, 'the block stays until a person looks at the route')
})

test('cancelled in the Nether with cargo: "supply home" brings it back without fetching more; a pause by the overworld portal is finished and credited', async () => {
  const world = makeWorld()
  const body = traveller(world, { bag: { quartz: 2 } })
  body.hooks.abortAt = (traveller) => traveller.dim === NE && (traveller.bag.quartz || 0) > 2
  const st = {}
  await assert.rejects(run(body, CONFIG([{ item: 'quartz', count: 40 }]), st), { name: 'AbortError' })
  assert.deepStrictEqual([body.dim, st.trip.crossedOut, carriedOf(st.trip)], [NE, true, 40])
  let result = await run(body, CONFIG([{ item: 'quartz', count: 40 }]), st, { mode: 'home' })
  assert.strictEqual(result.status, 'delivered')
  assert.deepStrictEqual([world.count(OW, STORE, 'quartz'), world.count(NE, SOURCE, 'quartz'), body.bag.quartz, st.earned.quartz], [50, 60, 2, 40])
  assert.strictEqual(body.calls.filter(call => call[0] === 'fetch').length, 1, 'no second fetch on the way home')
  // the next order: stopped right after the return crossing, standing in the overworld portal
  body.hooks.abortAt = (traveller) => traveller.dim === OW && (traveller.bag.gold_nugget || 0) > 0
  const order = CONFIG([{ item: 'quartz', count: 40 }, { item: 'gold_nugget', count: 10 }])
  st.earned.gold_nugget = 0
  await assert.rejects(run(body, order, st), { name: 'AbortError' })
  assert.deepStrictEqual([body.dim, st.trip.crossedBack], [OW, false])
  result = await run(body, order, st)
  assert.strictEqual(result.status, 'filled', result.why)
  assert.deepStrictEqual(st.earned, { quartz: 40, gold_nugget: 10 })
  assert.match(st.history.at(-1).notes.join(' '), /finished after a pause by the overworld portal/)
  assert.strictEqual(st.history.at(-1).roundTrip, true)
})
const carriedOf = (trip) => Object.values(trip.carry).reduce((sum, entry) => sum + entry.verified + entry.unverified, 0)

test('accounting: cargo lost on the way, units another hand puts in the store, and an unread source chest are never credited', async () => {
  const world = makeWorld()
  const body = traveller(world, { bag: { quartz: 5 } })
  body.hooks.afterCross = (traveller) => { if (traveller.dim === OW && traveller.bag.quartz) traveller.add('quartz', -10) }
  body.hooks.afterStore = (pos, item, moved) => { if (moved) world.chests[OW].get(key(STORE)).quartz += 7 }
  const st = {}
  const result = await run(body, CONFIG([{ item: 'quartz', count: 64 }], { maxTrips: 1 }), st)
  assert.strictEqual(result.status, 'paused')
  const record = st.history[0]
  assert.deepStrictEqual([record.taken, record.lost, record.stored, record.earned, record.gained, record.uncredited], [{ quartz: 64 }, { quartz: 10 }, { quartz: 54 }, { quartz: 54 }, { quartz: 7 }, {}])
  assert.deepStrictEqual([world.count(OW, STORE, 'quartz'), body.bag.quartz], [10 + 54 + 7, 5], 'the 10 lost units came out of the carried cargo, not the own quartz')
  // the source chest cannot be read back after the fetch: carried, stored, not credited, and the trip counts as earning nothing
  const sourceReads = () => body.calls.filter(call => call[0] === 'read' && call[2] === key(SOURCE)).length
  const readsBefore = sourceReads()
  body.hooks = { readFails: (pos) => key(pos) === key(SOURCE) && sourceReads() === readsBefore + 2 }
  const second = await run(body, CONFIG([{ item: 'quartz', count: 64 }], { maxTrips: 1 }), st)
  assert.strictEqual(second.status, 'short')
  assert.deepStrictEqual([st.history[1].stored, st.history[1].earned, st.history[1].uncredited], [{ quartz: 10 }, {}, { quartz: 10 }])
  assert.match(st.history[1].notes.join(' '), /not read back/)
  assert.deepStrictEqual([st.earned.quartz, st.failures], [54, 1])
  assert.deepStrictEqual(st.proof, { roundTrips: 2, earningTrips: 1 }, 'a second traversal without earned cargo is not a repeat delivery')
  assert.ok(!st.repeatable)
})

test('more in the bag than own plus cargo never grows the claim; a source chest that loses fewer units than the bag gained credits only its loss', async () => {
  const world = makeWorld()
  const body = traveller(world, { bag: { quartz: 5 } })
  // a person hands back 5 quartz into the source chest while the bot takes 64, and the bot picks up 3 quartz of its own on the way home
  body.hooks.afterFetch = (pos, item, got) => { if (got) world.chests[NE].get(key(SOURCE)).quartz += 5 }
  body.hooks.afterCross = (traveller) => { if (traveller.dim === OW) traveller.add('quartz', 3) }
  const st = {}
  const result = await run(body, CONFIG([{ item: 'quartz', count: 64 }], { maxTrips: 1 }), st)
  assert.strictEqual(result.status, 'paused')
  const record = st.history[0]
  assert.deepStrictEqual([record.taken, record.stored, record.earned, record.uncredited, record.lost], [{ quartz: 59 }, { quartz: 64 }, { quartz: 59 }, { quartz: 5 }, {}])
  assert.deepStrictEqual([body.bag.quartz, world.count(OW, STORE, 'quartz'), world.count(NE, SOURCE, 'quartz')], [8, 74, 41], 'own and picked-up quartz stay in the bag')
})

test('a return through the wrong portal: the cargo is stored by "supply home" but never credited, and the route is blocked', async () => {
  const world = makeWorld()
  world.portal(NE, FAR_PORTAL, OW, [40, 64, 40])
  const body = traveller(world)
  const st = {}
  let result = await run(body, CONFIG([{ item: 'quartz', count: 20 }]), st)
  assert.strictEqual(result.status, 'wrong-portal')
  assert.match(result.why, /took me to 40 64 40 in the overworld, not to the declared portal 0 64 0/)
  assert.deepStrictEqual([body.dim, body.bag, st.trip.crossedBack], [OW, { quartz: 20 }, false])
  assert.match(st.blocked, /^wrong-portal/)
  result = await run(body, CONFIG([{ item: 'quartz', count: 20 }]), st, { mode: 'home' })
  assert.strictEqual(result.status, 'empty')
  const record = st.history.at(-1)
  assert.deepStrictEqual([record.stored, record.earned, record.uncredited, record.roundTrip], [{ quartz: 20 }, {}, { quartz: 20 }, false])
  assert.match(record.notes.join(' '), /return crossing was not verified/)
  assert.deepStrictEqual([world.count(OW, STORE, 'quartz'), st.earned.quartz || 0, st.proof.roundTrips], [30, 0, 0])
})

test('an empty source: two trips in a row that earn nothing block the route; found in the Nether with no trip, it first comes home', async () => {
  const world = makeWorld({ source: { gold_nugget: 30 } })
  const body = traveller(world, { dim: NE, at: FAR_LANDING })
  const st = {}
  let result = await run(body, CONFIG(), st)
  assert.strictEqual(result.status, 'short')
  assert.deepStrictEqual(st.history.map(record => [record.mode, record.status]), [['home', 'home'], ['supply', 'empty']])
  assert.match(st.history[1].why, /source chest was short: quartz 0\/64/)
  result = await run(body, CONFIG(), st)
  assert.strictEqual(result.status, 'blocked')
  assert.match(st.blocked, /^2 trips in a row earned nothing/)
  const walked = body.calls.length
  assert.strictEqual((await run(body, CONFIG(), st)).status, 'blocked')
  assert.strictEqual(body.calls.length, walked, 'a blocked route walks nowhere')
  assert.deepStrictEqual(world.contents(NE, SOURCE), { gold_nugget: 30 })
})

test('not configured: missing positions, a far source chest or an empty order stop before walking, without counting as a failure', async () => {
  const world = makeWorld()
  const body = traveller(world)
  for (const config of [{}, CONFIG([]), { ...CONFIG(), far: { portal: FAR_PORTAL, landing: FAR_LANDING, chest: [110, 70, 100] } }]) {
    const st = {}
    const result = await run(body, config, st)
    assert.strictEqual(result.status, 'not-configured')
    assert.strictEqual(st.failures, 0)
  }
  assert.deepStrictEqual(body.calls, [])
})

// ---- part 2: the module by chat, over the real body skills ----
const { rig, fakeCtx } = require('./treefarm.helpers')
const makeSkills = require('../brain/autopilot/skills')
const los = require('../brain/los')
const { SegmentWalker } = require('../brain/nav/nether-walk')

const M_HOME_PORTAL = [3, 64, 0], M_HOME_LANDING = [5, 64, 0], M_STORE = [8, 64, 0]
const M_FAR_PORTAL = [100, 70, 100], M_FAR_LANDING = [102, 70, 100], M_SOURCE = [104, 70, 100]

function moduleWorld(bot) {
  for (let east = 95; east <= 110; east++) for (let south = 95; south <= 105; south++) bot.setBlock(east, 69, south, 'netherrack')
  for (const [east, up, south] of [M_HOME_PORTAL, M_FAR_PORTAL]) { bot.setBlock(east, up, south, 'nether_portal', { axis: 'z' }); bot.setBlock(east, up + 1, south, 'nether_portal', { axis: 'z' }) }
  const links = new Map([[`overworld|${key(M_HOME_PORTAL)}`, { dim: 'the_nether', arrive: M_FAR_PORTAL }], [`the_nether|${key(M_FAR_PORTAL)}`, { dim: 'overworld', arrive: M_HOME_PORTAL }]])
  const blockAt = bot.blockAt
  bot.blockAt = (pos) => { const block = blockAt(pos); block.shapes = /^(air|nether_portal)$/.test(block.name) ? [] : [[0, 0, 0, 1, 1, 1]]; return block }
  const place = (cell) => { bot.entity.position = new Vec3(cell[0] + 0.5, cell[1], cell[2] + 0.5) }
  const crossings = []
  // the straight step: arrives at its last point; a portal cell switches the dimension like the game does
  const walk = SegmentWalker.prototype.walk
  SegmentWalker.prototype.walk = async function (points) {
    const last = points.at(-1), cell = [Math.floor(last.x), Math.floor(last.y), Math.floor(last.z)]
    place(cell)
    bot.actions.push(['step', bot.game.dimension, key(cell)])
    const link = links.get(`${bot.game.dimension}|${key(cell)}`)
    if (link) { crossings.push(`${bot.game.dimension}>${link.dim}`); bot.game.dimension = link.dim; place(link.arrive) }
    return { ok: true, reached: true }
  }
  return { crossings, restore: () => { SegmentWalker.prototype.walk = walk } }
}
function bodySkills(bot, dir) {
  bot.clickWindow = async () => {}
  bot.closeWindow = () => {}
  const api = { statePath: (file) => path.join(dir, file), log() {}, say() {}, safehand: { ensureSafeForMove: async () => {} } }
  const skills = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  skills.wait = async () => {}
  skills.resyncInventory = async () => {}
  const air = (cell) => bot.blockAt(cell).name === 'air'
  const standable = (cell) => air(cell) && air(cell.offset(0, 1, 0)) && bot.blockAt(cell.offset(0, -1, 0)).boundingBox === 'block'
  skills.goto = async (goal) => {
    if (bot.game.dimension !== 'overworld') throw new Error('the pathfinder was asked to walk in the Nether')
    if (!goal.pos) {
      bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5)
      bot.actions.push(['walk', key([goal.x, goal.y, goal.z])])
      return { ok: true }
    }
    const target = new Vec3(Math.floor(goal.pos.x), Math.floor(goal.pos.y), Math.floor(goal.pos.z))
    const block = bot.blockAt(target)
    const spots = []
    for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) for (let dy = -1; dy <= 1; dy++) {
      const cell = target.offset(dx, dy, dz)
      if (!standable(cell)) continue
      const feet = cell.offset(0.5, 0, 0.5)
      if (los.eyeOf(bot, feet).distanceTo(target.offset(0.5, 0.5, 0.5)) > 4.2) continue
      spots.push({ feet, far: feet.distanceTo(target) })
    }
    spots.sort((first, second) => first.far - second.far)
    const spot = spots.find(candidate => bot.losFrom(los.eyeOf(bot, candidate.feet), block))
    if (!spot) return { ok: false, why: 'no standing cell in reach and in view' }
    bot.entity.position = spot.feet
    bot.actions.push(['walk', key([target.x, target.y, target.z])])
    return { ok: true }
  }
  return skills
}
test('interrupted deposit stays uncredited and cannot consume personal quartz on resume', async () => {
  const world = makeWorld()
  const body = traveller(world, { bag: { quartz: 2 } })
  const state = {}
  const order = CONFIG([{ item: 'quartz', count: 40 }])
  const store = body.io.store
  body.io.store = async (...args) => { await store(...args); throw abortError() }
  await assert.rejects(run(body, order, state), { name: 'AbortError' })
  assert.strictEqual(state.trip.uncredited.quartz, 40)
  assert.strictEqual(carriedOf(state.trip), 0)
  body.io.store = store
  await run(body, order, state, { mode: 'home' })
  assert.strictEqual(world.count(OW, STORE, 'quartz'), 50)
  assert.strictEqual(body.bag.quartz, 2)
  assert.strictEqual(state.earned.quartz || 0, 0)
})

function moduleHost(bot, dir) {
  const said = [], submitted = [], cmds = [], handChecks = { count: 0 }
  const api = {
    bot, ownerName: 'Player', goals: bot.goals, PRIORITY: { FURNACE: 30, FURNACE_IDLE: 9 },
    scheduler: { submit: (task) => { submitted.push(task); return task }, cancel: () => {}, routine: () => {} },
    say: (text) => said.push(text), log: () => {}, statePath: (file) => path.join(dir, file), now: () => 1e9,
    safehand: { ensureSafeForMove: async () => { handChecks.count++ } },
    commands: { add: (command) => cmds.push(command) }
  }
  const chat = (text, user = 'Player') => {
    const command = cmds.find(candidate => candidate.match(user, text))
    assert.ok(command, `no module answers "${text}"`)
    command.run(user, text, text)
    return said.at(-1)
  }
  const runQueued = async (ctx = fakeCtx()) => {
    const task = submitted.shift()
    assert.ok(task, 'a task was queued')
    await task.run(ctx)
    return said.at(-1)
  }
  return { api, said, chat, runQueued, submitted, handChecks }
}

test('module: declared by chat, two trips over the real fetch and store skills, a cancel in the Nether and "supply home"', async () => {
  const fixture = rig({ pos: [6.5, 64, 2.5], inv: { quartz: 3, bread: 6 }, storage: false, depositStub: false })
  const { bot } = fixture
  const prevRegistry = process.env.BOT_REGISTRY
  const route = moduleWorld(bot)
  try {
    bot.addChest(...M_STORE, 27, { quartz: 4 })
    bot.addChest(...M_SOURCE, 27, { quartz: 80, gold_nugget: 30 })
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netherroute-'))
    process.env.BOT_REGISTRY = path.join(dir, 'no-registry.json')
    bot._ap = { S: bodySkills(bot, dir) }
    const host = moduleHost(bot, dir)
    const mod = require('../brain/netherroute')(host.api)
    for (const command of ['supply ok', 'supply start', 'supply portal home 1 2 3']) assert.match(host.chat(command, 'Visitor'), /Only Player/)
    assert.strictEqual(host.submitted.length, 0)
    assert.match(host.chat('supply start'), /not ready: name it first: "supply portal home X Y Z"/)
    host.chat(`supply portal home ${M_HOME_PORTAL.join(' ')}`)
    host.chat(`supply landing home ${M_HOME_LANDING.join(' ')}`)
    host.chat(`supply portal nether ${M_FAR_PORTAL.join(' ')}`)
    host.chat(`supply landing nether ${M_FAR_LANDING.join(' ')}`)
    host.chat(`supply source ${M_SOURCE.join(' ')}`)
    host.chat(`supply store ${M_STORE.join(' ')}`)
    assert.match(host.chat('supply want quartz 70'), /^Supply order: 70 quartz/)
    assert.match(host.chat('supply start'), /fetching 70 quartz/)
    assert.match(await host.runQueued(), /^Supply order filled: 70 quartz earned this run/)
    assert.ok(host.said.some(line => /The supply route repeats: two round trips/.test(line)), host.said.join(' | '))
    assert.deepStrictEqual(route.crossings, ['overworld>the_nether', 'the_nether>overworld', 'overworld>the_nether', 'the_nether>overworld'])
    assert.deepStrictEqual([bot.chestItems(...M_STORE), bot.chestItems(...M_SOURCE)], [{ quartz: 74 }, { quartz: 10, gold_nugget: 30 }])
    assert.deepStrictEqual([bot.count('quartz'), bot.count('bread'), bot.game.dimension], [3, 6, 'overworld'])
    assert.ok(!bot.actions.some(action => action[0] === 'walk' && action[1] && Number(action[1].split(',')[0]) >= 95), 'no pathfinder walk in the Nether')
    const steps = bot.actions.filter(action => action[0] === 'step').length
    assert.ok(steps >= 8 && host.handChecks.count === steps, `the lava-in-hand guard ran before each of the ${steps} steps (${host.handChecks.count})`)
    // a new order, cancelled in the Nether after loading
    host.chat('supply want quartz 5')
    host.chat('supply start')
    const stopInNether = fakeCtx({ checkpoint() { if (bot.game.dimension === 'the_nether' && bot.count('quartz') > 3) { const error = new Error('aborted: cancelled'); error.name = 'AbortError'; throw error } } })
    await assert.rejects(host.runQueued(stopInNether), { name: 'AbortError' })
    assert.match(host.chat('supply stop'), /Supply route stopped\. A trip is open/)
    assert.match(host.chat('supply status'), /idle: wanted 5 quartz, earned nothing; 2 verified round trips, 2 with cargo, repeatable\. A trip is open/)
    assert.match(host.chat('supply home'), /no fetching/)
    assert.match(await host.runQueued(), /^Supply delivered: .*Earned this run: 5 quartz\./)
    assert.deepStrictEqual([bot.chestItems(...M_STORE).quartz, bot.chestItems(...M_SOURCE).quartz, bot.count('quartz'), bot.game.dimension], [79, 5, 3, 'overworld'])
    assert.match(host.chat('supply report'), /^Earned \(every step seen\): 5 quartz\. Not credited: nothing\. Lost: nothing\. Another hand's: nothing\. Assumed, not proven/)
    assert.strictEqual(mod.status().openTrip, null)
    const records = bot._ap.S.contract.history().filter(entry => entry.skill === 'fetch' || entry.skill === 'store')
    assert.ok(records.length >= 6 && records.every(entry => entry.status === 'success' && entry.verified === 'checked'), JSON.stringify(records.find(entry => entry.status !== 'success' || entry.verified !== 'checked')))
  } finally {
    route.restore()
    if (prevRegistry === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevRegistry
    fixture.stop(); try { bot.emit('end') } catch {}
  }
})

test('through brain/index.js: the module loads, answers "supply" phrases ahead of the portal commands, adds no routine and starts nothing', async () => {
  const attachBrain = require('../brain')
  const fixture = rig({ storage: false, depositStub: false })
  const said = [], portalCalls = []
  const brain = attachBrain({
    bot: fixture.bot, say: (text) => said.push(text), goals: fixture.bot.goals, tryGoto: fixture.bot.tryGoto, stopNav() {}, navigateRaw() {}, navActive: () => false, handleCommand: () => false,
    farm: { isBusy: () => false, stop() {}, async harvest() {}, async storeCrops() {} }, excavation: { isRunning: () => false, stop() {} }, routines: { farm: false, lastFarmRun: 0 }, saveRoutines() {},
    jobs: { async bedRoutine() {}, async usePortal(want) { portalCalls.push(want) } }, dir: fixture.dir, stateDir: path.join(fixture.dir, 'state'), idleAfterMs: 30,
    moduleEntries: ['netherroute'].map(name => ({ name, path: path.join(__dirname, '..', 'brain', name, 'index.js') }))
  })
  try {
    assert.ok(!brain.status().logTail.some(line => /BRAIN_MODULE_ERROR/.test(line)), brain.status().logTail.join(' / '))
    assert.ok(!brain.scheduler.status().routines.some(routine => /netherroute|supply/.test(routine.name)), 'no routine: the route runs only on request')
    const say = (text) => brain.route('OGWO', text, { handleCommand: () => false })
    say('supply portal nether 100 70 100'); say('supply landing overworld 2 64 0'); say('supply want quartz 32'); say('supply status')
    assert.match(said.at(-1), /^Supply route idle: wanted 32 quartz, earned nothing; 0 verified round trips/, said.join(' | '))
    say('supply start')
    assert.match(said.at(-1), /not ready: name it first: "supply portal home X Y Z"/)
    assert.deepStrictEqual(portalCalls, [], 'the legacy portal command never ran')
    assert.ok(brain.scheduler.idle(), 'nothing queued')
  } finally { brain.stop(); fixture.stop(); try { fixture.bot.emit('end') } catch {} }
})
