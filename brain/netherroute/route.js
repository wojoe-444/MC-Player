// brain/netherroute/route: one protected Nether supply route between two declared portals (issue #741, CIV-31). Pure logic over an `io`
// (brain/netherroute/io.js in the game, a fake world in test/netherroute.test.js).
// A trip, from the overworld landing beside the declared portal:
//   out    read the overworld landing (no lava, fire or missing floor within 2 blocks, every cell loaded, no hostile mob within 8), health and
//          food, the portal lit -> step into the portal (a second try after stepping out) -> the dimension must be the Nether and the bot must
//          stand within 4 blocks of the declared Nether portal -> read the Nether landing the same way -> step out onto it.
//          An arrival somewhere else, or at an unsafe landing, is left at once through the same portal (after a step to a safe cell beside it).
//   load   from the Nether landing only (the source chest is in reach of it: the route walks nowhere else in the Nether): read the source
//          chest, take the requested cargo, read it again.
//   back   step into the Nether portal -> the overworld, within 4 blocks of the declared portal -> read the landing -> step out onto it.
//   store  units the bag no longer holds are lost; the rest goes into the store chest, which is read before and after.
// Accounting: a unit is earned only when every step of its way was observed: the source chest was seen to lose it while the bag gained it in
// the Nether, both crossings of its trip were verified (dimension and declared endpoint), and the store chest was seen to gain it. Units
// whose source read failed are carried and stored but never credited; partial stores settle them first. Units the store gained beyond what
// the bot put in are another hand's. The bot's own items (what it held of an item when the trip started) are never stored.
// The declared portals, landings and source stock are assumptions: a person built and filled them; nothing here proves they are produced.
'use strict'
const { tally } = require('../warehouse/restock')
const { assessLanding, portalLit, stepOutCells, chestInReach, isPos, sameCell, flatDistance, distance, label, PORTAL_REACH, ARRIVAL_REACH } = require('./endpoint')

const HOME = 'overworld'
const FAR = 'the_nether'
const DEFAULTS = { tripLoad: 64, maxTrips: 3, minHealth: 14, minFood: 10 }
const MAX_FAILS = 2
const KEEP_HISTORY = 10
const REPEATABLE_AFTER = 2
const HOSTILE_RADIUS = 8
const PORTAL_TRIES = 2
// a person must look at the route before it runs again
const BLOCKING = new Set(['unsafe-landing', 'portal-dead', 'portal-out', 'wrong-portal', 'stranded', 'wrong-dimension'])
const ASSUMPTIONS = [
  'the two portals, their landings, the Nether source chest and the store chest were declared by a person; the bot checks them by sight on every trip but did not choose or build them',
  'the source chest stock was supplied by a person: the route moves cargo, it does not show that the Nether produces it',
  'a Nether portal links back to the declared overworld portal; an arrival anywhere else stops the route'
]
const PHRASE = {
  home: { portal: 'supply portal home X Y Z', landing: 'supply landing home X Y Z', chest: 'supply store X Y Z' },
  far: { portal: 'supply portal nether X Y Z', landing: 'supply landing nether X Y Z', chest: 'supply source X Y Z' }
}
const sideName = (side) => side === 'home' ? 'overworld' : 'Nether'

function normalizeConfig(config = {}) {
  const side = (raw = {}) => ({ portal: isPos(raw.portal) ? [...raw.portal] : null, landing: isPos(raw.landing) ? [...raw.landing] : null, chest: isPos(raw.chest) ? [...raw.chest] : null })
  const whole = (value, fallback, min) => { const number = Math.floor(Number(value)); return number >= min ? number : fallback }
  const byItem = new Map()
  for (const line of config.wants || []) {
    const item = String((line && line.item) || '').toLowerCase(), count = Math.floor(Number(line && line.count))
    if (/^[a-z0-9_]+$/.test(item) && count > 0) byItem.set(item, { item, count })
  }
  return {
    home: side(config.home), far: side(config.far), wants: [...byItem.values()],
    tripLoad: whole(config.tripLoad, DEFAULTS.tripLoad, 1), maxTrips: whole(config.maxTrips, DEFAULTS.maxTrips, 1),
    minHealth: whole(config.minHealth, DEFAULTS.minHealth, 1), minFood: whole(config.minFood, DEFAULTS.minFood, 0)
  }
}

// what is missing or unsafe in the declared route itself (nothing walked yet), else null
function configGap(cfg) {
  for (const side of ['home', 'far']) for (const field of ['portal', 'landing', 'chest']) if (!cfg[side][field]) return `name it first: "${PHRASE[side][field]}"`
  for (const side of ['home', 'far']) {
    const { portal, landing } = cfg[side]
    if (sameCell(portal, landing)) return `the ${sideName(side)} landing must be beside its portal, not in it`
    if (flatDistance(portal, landing) > PORTAL_REACH || Math.abs(portal[1] - landing[1]) > 1) return `the ${sideName(side)} landing is more than ${PORTAL_REACH} blocks from its portal`
  }
  if (!chestInReach(cfg.far.landing, cfg.far.chest)) return 'the Nether source chest must be in reach of the Nether landing: the route walks nowhere else in the Nether'
  if (!cfg.wants.length) return 'nothing is requested: "supply want ITEM N"'
  return null
}

const add = (book, item, count) => { if (count > 0) book[item] = (book[item] || 0) + count }
const total = (book) => Object.values(book || {}).reduce((sum, count) => sum + count, 0)
const carried = (trip, item) => { const entry = trip.carry[item]; return entry ? entry.verified + entry.unverified : 0 }
const hasCarry = (trip) => Object.keys(trip.carry).some(item => carried(trip, item) > 0)
const listOf = (book) => Object.entries(book || {}).filter(([, count]) => count > 0).map(([item, count]) => `${count} ${item}`).join(', ')
const statusOf = (assessment) => assessment.kind === 'hazard' ? 'unsafe-landing' : assessment.kind

function remaining(cfg, st) {
  const out = {}
  for (const { item, count } of cfg.wants) { const left = count - ((st.earned || {})[item] || 0); if (left > 0) out[item] = left }
  return out
}
function loadPlan(cfg, st) {
  const plan = {}
  for (const [item, left] of Object.entries(remaining(cfg, st))) plan[item] = Math.min(left, cfg.tripLoad)
  return plan
}

function newTrip(io, st, mode, load) {
  st.n = (st.n || 0) + 1
  const own = {}
  for (const item of Object.keys(load)) own[item] = io.count(item)
  return {
    n: st.n, mode, startedAt: io.now(), load, own, carry: {}, legs: [], sourceBefore: null, fetched: {},
    taken: {}, lost: {}, stored: {}, earned: {}, uncredited: {}, gained: {}, old: {}, notes: [],
    crossedOut: false, loaded: false, crossedBack: false
  }
}
function openLeg(io, trip, from, to) {
  const leg = { from, to, startedAt: io.now(), attempts: 0, verified: false }
  trip.legs.push(leg)
  return leg
}

// step into a portal (a second try after stepping back out onto the landing)
async function enter(io, side, want, leg) {
  if (!portalLit(io.look, side.portal)) return { ok: false, status: 'portal-out', why: `the portal at ${label(side.portal)} is not lit` }
  for (let attempt = 1; attempt <= PORTAL_TRIES; attempt++) {
    io.checkpoint()
    if (attempt > 1 && !(await io.walkTo(side.landing))) break
    leg.attempts = attempt
    if (await io.enterPortal(side.portal, want)) return { ok: true }
    if (io.dimension() !== leg.from) return { ok: false, status: 'wrong-dimension', why: `the portal took me to ${io.dimension()}` }
  }
  if (io.dimension() === leg.from) await io.walkTo(side.landing)
  return { ok: false, status: 'portal-dead', why: `the portal at ${label(side.portal)} did not take me through in ${leg.attempts} tries` }
}

// leave the Nether at once through the portal the bot arrived by: step to a safe cell beside it (the game sends a player back only after the
// player left the portal), walk in again, and step out onto the overworld landing. Never fights and never walks further.
async function retreat(io, cfg, leg) {
  leg.retreat = true
  const here = io.position()
  const inPortal = portalLit(io.look, here)
  const portal = inPortal ? here : (distance(here, cfg.far.portal) <= ARRIVAL_REACH && portalLit(io.look, cfg.far.portal) ? cfg.far.portal : null)
  if (!portal) return { ok: false, why: 'there is no portal beside me to go back through, so I stay here' }
  if (inPortal) {
    let out = null
    for (const cell of stepOutCells(io.look, portal, (at) => io.hostilesNear(at, HOSTILE_RADIUS))) if (await io.walkTo(cell)) { out = cell; break }
    if (!out) return { ok: false, why: 'there is no safe cell beside the portal to step out to, so I stay in it' }
  }
  if (!(await io.enterPortal(portal, HOME))) return { ok: false, why: `the portal at ${label(portal)} did not take me back` }
  const back = io.position()
  if (distance(back, cfg.home.portal) > ARRIVAL_REACH) return { ok: true, why: `I went back through it and came out at ${label(back)} in the overworld` }
  await io.walkTo(cfg.home.landing)
  return { ok: true, why: 'I went straight back through it to the overworld landing' }
}

async function goOut(io, cfg, trip) {
  const { home, far } = cfg
  const leg = openLeg(io, trip, HOME, FAR)
  if (!(await io.walkTo(home.landing))) return { ok: false, status: 'unreachable', why: `I cannot reach the overworld landing ${label(home.landing)}` }
  const start = assessLanding(io.look, home.landing, { hostiles: io.hostilesNear(home.landing, HOSTILE_RADIUS) })
  leg.departure = start.ok ? 'safe' : start.why
  if (!start.ok) return { ok: false, status: statusOf(start), why: start.why }
  if (io.health() < cfg.minHealth || io.food() < cfg.minFood) return { ok: false, status: 'low-health', why: `health ${io.health()} and food ${io.food()}: I cross only with health ${cfg.minHealth}+ and food ${cfg.minFood}+` }
  const crossed = await enter(io, home, FAR, leg)
  if (!crossed.ok) return crossed
  const arrived = io.position()
  leg.arrival = arrived
  if (distance(arrived, far.portal) > ARRIVAL_REACH) {
    const back = await retreat(io, cfg, leg)
    return { ok: false, status: back.ok ? 'wrong-portal' : 'stranded', why: `the portal took me to ${label(arrived)} in the Nether, not to the declared portal ${label(far.portal)}; ${back.why}` }
  }
  const landing = assessLanding(io.look, far.landing, { hostiles: io.hostilesNear(far.landing, HOSTILE_RADIUS) })
  leg.landing = landing.ok ? 'safe' : landing.why
  if (!landing.ok) {
    const back = await retreat(io, cfg, leg)
    return { ok: false, status: back.ok ? statusOf(landing) : 'stranded', why: `${landing.why}; ${back.why}` }
  }
  if (!(await io.walkTo(far.landing))) {
    const back = await retreat(io, cfg, leg)
    return { ok: false, status: back.ok ? 'unreachable' : 'stranded', why: `I could not step out onto the Nether landing ${label(far.landing)}; ${back.why}` }
  }
  leg.verified = true
  leg.at = io.now()
  return { ok: true }
}

// the overworld end of a return: within reach of the declared portal, the landing safe, stepped onto
async function landHome(io, cfg, leg) {
  const arrived = io.position()
  leg.arrival = arrived
  if (distance(arrived, cfg.home.portal) > ARRIVAL_REACH) return { ok: false, status: 'wrong-portal', why: `the Nether portal took me to ${label(arrived)} in the overworld, not to the declared portal ${label(cfg.home.portal)}` }
  const landing = assessLanding(io.look, cfg.home.landing)
  leg.landing = landing.ok ? 'safe' : landing.why
  if (!landing.ok) return { ok: false, status: statusOf(landing), why: `${landing.why}; I stay by the portal` }
  if (!(await io.walkTo(cfg.home.landing))) return { ok: false, status: 'unreachable', why: `I could not step out onto the overworld landing ${label(cfg.home.landing)}` }
  leg.verified = true
  leg.at = io.now()
  return { ok: true }
}

async function comeBack(io, cfg, trip) {
  const leg = openLeg(io, trip, FAR, HOME)
  if (!(await io.walkTo(cfg.far.landing))) return { ok: false, status: 'stranded', why: `I am at ${label(io.position())} in the Nether and cannot step onto the Nether landing ${label(cfg.far.landing)}` }
  leg.departure = 'leaving'
  const crossed = await enter(io, cfg.far, HOME, leg)
  if (!crossed.ok) return crossed
  return landHome(io, cfg, leg)
}

// read the source chest again and move carried units to verified as far as the chest is seen to have lost them since the trip's first read
// (also after a stop in the middle of a fetch: the units already in the bag were booked, unverified, when the fetch ended)
async function verifySource(io, cfg, trip) {
  const after = await io.readChest(cfg.far.chest)
  if (!after || after.error) { trip.notes.push(`the source chest was not read back (${after ? after.error : 'no read'}): its cargo is carried but not credited`); return }
  for (const [item, fetched] of Object.entries(trip.fetched)) {
    const loss = Math.max(0, (trip.sourceBefore[item] || 0) - tally(after, item))
    const entry = trip.carry[item]
    const move = Math.min(entry.unverified, Math.min(fetched, loss) - (trip.taken[item] || 0))
    if (move <= 0) continue
    add(trip.taken, item, move)
    entry.unverified -= move
    entry.verified += move
  }
}

// take the trip's load from the source chest, read from the Nether landing; the bag gain is carried at once (unverified), and moves to
// verified only as far as the source chest is seen to have lost it
async function load(io, cfg, trip, save) {
  const source = cfg.far.chest
  const before = await io.readChest(source)
  if (!before || before.error) { trip.notes.push(`source chest: ${before ? before.error : 'no read'}`); return }
  if (!trip.sourceBefore) trip.sourceBefore = Object.fromEntries(Object.keys(trip.load).map(item => [item, tally(before, item)]))
  for (const [item, want] of Object.entries(trip.load)) {
    io.checkpoint()
    const count = Math.min(want - (trip.fetched[item] || 0), tally(before, item))
    if (count <= 0) continue
    const bagBefore = io.count(item)
    try { await io.fetch(source, item, count) } finally {
      const gain = Math.max(0, Math.min(count, io.count(item) - bagBefore))
      add(trip.fetched, item, gain)
      if (!trip.carry[item]) trip.carry[item] = { verified: 0, unverified: 0 }
      trip.carry[item].unverified += gain
      save()
    }
  }
  await verifySource(io, cfg, trip)
  const short = Object.entries(trip.load).filter(([item, want]) => (trip.fetched[item] || 0) < want).map(([item, want]) => `${item} ${trip.fetched[item] || 0}/${want}`)
  if (short.length) trip.notes.push(`the source chest was short: ${short.join(', ')}`)
  save()
}

// one-directional: what the bag no longer holds (above the bot's own) is lost, verified units first, so credit can only shrink
function reconcile(io, trip) {
  for (const item of Object.keys(trip.carry)) {
    const entry = trip.carry[item]
    const inBag = Math.max(0, io.count(item) - (trip.own[item] || 0))
    const missing = entry.verified + entry.unverified - inBag
    if (missing <= 0) continue
    add(trip.lost, item, missing)
    const fromVerified = Math.min(entry.verified, missing)
    entry.verified -= fromVerified
    entry.unverified -= missing - fromVerified
  }
}

async function unload(io, cfg, trip, save) {
  const box = cfg.home.chest
  if (!(await io.goto(box))) return { ok: false, status: 'unreachable', why: `I cannot reach the store chest ${label(box)}` }
  const before = await io.readChest(box)
  if (!before || before.error) return { ok: false, status: 'unreachable', why: `store chest: ${before ? before.error : 'no read'}` }
  const moved = {}
  for (const item of Object.keys(trip.carry)) {
    io.checkpoint()
    const entry = trip.carry[item], count = entry.verified + entry.unverified
    if (!count) continue
    if (trip.old[item] == null) trip.old[item] = tally(before, item)
    const bagBefore = io.count(item)
    try { await io.store(box, item, count) } finally {
      const out = Math.max(0, Math.min(count, bagBefore - io.count(item)))
      const fromUnverified = Math.min(entry.unverified, out)
      entry.unverified -= fromUnverified
      entry.verified -= out - fromUnverified
      moved[item] = { out, verified: out - fromUnverified }
      add(trip.stored, item, out)
      add(trip.uncredited, item, out)
      save()
    }
  }
  const after = await io.readChest(box)
  const readBack = after && !after.error
  if (!readBack) trip.notes.push(`the store chest was not read back (${after ? after.error : 'no read'}): nothing stored on this visit is credited`)
  if (!trip.crossedBack) trip.notes.push('the return crossing was not verified: nothing stored on this trip is credited')
  for (const [item, { out, verified }] of Object.entries(moved)) {
    const gain = readBack ? tally(after, item) - tally(before, item) : 0
    if (gain > out) add(trip.gained, item, gain - out)
    const seen = Math.max(0, Math.min(out, gain))
    const settledUnverified = Math.min(out - verified, seen)
    const earned = trip.crossedBack ? Math.max(0, Math.min(verified, seen - settledUnverified)) : 0
    add(trip.earned, item, earned)
    if (earned) {
      trip.uncredited[item] -= earned
      if (!trip.uncredited[item]) delete trip.uncredited[item]
    }
  }
  save()
  if (hasCarry(trip)) return { ok: false, status: 'store-full', why: `the store chest took only part of the cargo; I still carry ${Object.keys(trip.carry).filter(item => carried(trip, item) > 0).map(item => `${carried(trip, item)} ${item}`).join(', ')}` }
  return { ok: true }
}

// runs (or resumes) st.trip from wherever the bot is; fetching is off for "supply home" and for a trip whose outbound crossing was not verified
async function runTrip(io, cfg, st, mode, save) {
  const trip = st.trip
  if (trip.mode === 'supply' && mode === 'supply' && !trip.crossedOut && io.dimension() === HOME) {
    const out = await goOut(io, cfg, trip)
    save()
    if (!out.ok) return out
    trip.crossedOut = true
    save()
  }
  if (io.dimension() === FAR) {
    if (trip.mode === 'supply' && mode === 'supply' && trip.crossedOut && !trip.loaded) {
      await load(io, cfg, trip, save)
      trip.loaded = true
      save()
    } else if (!trip.loaded && trip.mode === 'supply') {
      trip.notes.push(trip.crossedOut ? 'stopped before loading was done: came home with what I had taken' : 'found in the Nether before the outbound crossing was verified: came home without loading')
      if (trip.sourceBefore && hasCarry(trip)) await verifySource(io, cfg, trip)
      save()
    }
    const back = await comeBack(io, cfg, trip)
    save()
    if (!back.ok) return back
    trip.crossedBack = true
    save()
  } else if (io.dimension() === HOME && trip.crossedOut && !trip.crossedBack && hasCarry(trip) && distance(io.position(), cfg.home.portal) <= ARRIVAL_REACH) {
    const leg = trip.legs.at(-1) && trip.legs.at(-1).from === FAR ? trip.legs.at(-1) : openLeg(io, trip, FAR, HOME)
    const landed = await landHome(io, cfg, leg)
    save()
    if (!landed.ok) return landed
    trip.crossedBack = true
    trip.notes.push('the return crossing was finished after a pause by the overworld portal')
    save()
  }
  if (io.dimension() !== HOME) return { ok: false, status: 'wrong-dimension', why: `I am in ${io.dimension()}, not in the overworld or the Nether` }
  reconcile(io, trip)
  save()
  if (hasCarry(trip)) return unload(io, cfg, trip, save)
  return { ok: true }
}

function closeTrip(io, st, trip, result) {
  const earned = total(trip.earned)
  for (const [item, count] of Object.entries(trip.earned)) add(st.earned, item, count)
  const roundTrip = trip.legs.some(leg => leg.from === HOME && leg.verified) && trip.legs.some(leg => leg.from === FAR && leg.verified)
  const status = !result.ok ? result.status : earned > 0 ? 'delivered' : trip.crossedOut ? 'empty' : 'home'
  const record = {
    n: trip.n, mode: trip.mode, status, why: result.why || trip.notes.join('; '), startedAt: trip.startedAt, finishedAt: io.now(), roundTrip,
    legs: trip.legs, load: trip.load, taken: trip.taken, lost: trip.lost, stored: trip.stored, earned: trip.earned, uncredited: trip.uncredited,
    gained: trip.gained, old: trip.old, notes: trip.notes
  }
  st.history.push(record)
  while (st.history.length > KEEP_HISTORY) st.history.shift()
  if (roundTrip) st.proof.roundTrips++
  if (roundTrip && earned > 0) st.proof.earningTrips++
  if (!st.repeatable && st.proof.earningTrips >= REPEATABLE_AFTER) st.repeatable = true
  st.trip = null
  return record
}

function initState(st) {
  st.history = st.history || []
  st.earned = st.earned || {}
  st.failures = st.failures || 0
  st.proof = st.proof || { roundTrips: 0, earningTrips: 0 }
  return st
}

// mode 'supply' runs trips until the order is filled, a trip earns nothing, maxTrips, or a stop; mode 'home' only brings the bot and what it
// carries home (allowed while the route is blocked: it is the recovery). st is updated in place and saved through save().
async function runRoute(io, config, st, { mode = 'supply', save = () => {}, log = () => {} } = {}) {
  const cfg = normalizeConfig(config)
  initState(st)
  const gap = configGap(cfg)
  if (gap) return { status: 'not-configured', why: gap, trips: 0 }
  if (st.blocked && mode === 'supply') return { status: 'blocked', why: st.blocked, trips: 0 }
  let trips = 0
  const records = []
  const finish = (status, why) => { save(); return { status, why, trips, records } }
  for (;;) {
    io.checkpoint()
    if (!st.trip) {
      if (mode === 'home') {
        if (io.dimension() === HOME) return finish(records.length ? records.at(-1).status : 'home', 'I am in the overworld with no route cargo')
        st.trip = newTrip(io, st, 'home', {})
      } else if (io.dimension() !== HOME) st.trip = newTrip(io, st, 'home', {})
      else {
        const plan = loadPlan(cfg, st)
        if (!Object.keys(plan).length) return finish('filled', `the order is filled: ${listOf(st.earned)} earned`)
        if (trips >= cfg.maxTrips) return finish('paused', `${trips} trips this run; "supply start" for more (${listOf(remaining(cfg, st))} still wanted)`)
        st.trip = newTrip(io, st, 'supply', plan)
      }
      save()
    }
    const trip = st.trip
    const result = await runTrip(io, cfg, st, mode, save)
    if (trip.mode === 'supply') trips++
    if (!result.ok && BLOCKING.has(result.status)) st.blocked = `${result.status}: ${result.why}`
    if (!result.ok && (io.dimension() !== HOME || hasCarry(trip))) {
      trip.lastStop = { status: result.status, why: result.why, at: io.now() }
      log(`trip ${trip.n} stopped open: ${result.status} (${result.why})`)
      return finish(result.status, result.why)
    }
    const record = closeTrip(io, st, trip, result)
    records.push(record)
    log(`trip ${record.n} ${record.status}: earned ${listOf(record.earned) || 'nothing'}`)
    if (record.mode === 'supply' && mode === 'supply') {
      if (total(record.earned) > 0) st.failures = 0
      else if (!st.blocked && ++st.failures >= MAX_FAILS) st.blocked = `${st.failures} trips in a row earned nothing: ${record.why}`
    }
    if (!result.ok) return finish(result.status, result.why)
    if (mode === 'home') return finish(record.status, record.why)
    if (st.blocked) return finish('blocked', st.blocked)
    if (record.mode === 'supply' && total(record.earned) === 0) return finish('short', record.why || 'the trip earned nothing')
  }
}

// a person checked the route: lift a block (a new trip starts from scratch; an open trip stays open)
function unblock(st) { st.blocked = null; st.failures = 0 }

// what is assumed, what was earned, what is not credited
function report(config, st) {
  const cfg = normalizeConfig(config)
  initState(st)
  const books = { lost: {}, uncredited: {}, gained: {} }
  for (const record of st.history) for (const key of Object.keys(books)) for (const [item, count] of Object.entries(record[key] || {})) add(books[key], item, count)
  return {
    assumed: ASSUMPTIONS, earned: { ...st.earned }, remaining: remaining(cfg, st), ...books,
    roundTrips: st.proof.roundTrips, earningTrips: st.proof.earningTrips, repeatable: !!st.repeatable,
    openTrip: st.trip ? { n: st.trip.n, carry: Object.fromEntries(Object.keys(st.trip.carry).map(item => [item, carried(st.trip, item)]).filter(([, count]) => count > 0)), lastStop: st.trip.lastStop || null } : null
  }
}

module.exports = { runRoute, normalizeConfig, configGap, report, unblock, remaining, loadPlan, listOf, HOME, FAR, DEFAULTS, MAX_FAILS, REPEATABLE_AFTER, BLOCKING, ASSUMPTIONS }
