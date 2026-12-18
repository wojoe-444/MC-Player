// brain/shulkers/trip: one post-dragon shulker recovery trip (issue #743, CIV-33). Pure logic over an `io` (brain/shulkers/io.js in the game, a
// fixture End in test/shulkers.test.js):
//   io.now() io.checkpoint() io.count(item) io.health() io.food() io.dimension() io.position() io.blockName(pos) io.hasWeapon()
//   io.walkTo(pos, { label, near }) -> { ok, err }     plain walking: nothing dug, placed or broken on the way
//   io.enterPortal(pos, want) -> bool                 step into an existing, lit portal; true when the dimension became `want`
//   io.throwPearl(pos) -> { thrown, teleported, at }   throw one ender pearl at a gateway block in line of sight
//   io.scan(radius) -> { dragon, shulkers: [{ id, pos }], shells: [{ id, pos }], purpur: [pos], gateways: [pos] }   only what is in sight
//   io.fight(id) -> { outcome }   melee a shulker in reach and line of sight (never anything else)   io.pickup(id) -> bool
//   io.levitating() io.settle()   io.craft(item, count) -> bool   io.goto(chest) io.readChest(chest) io.store(chest, item, n)
// A trip: gate (the owner's word, the route declared, health, food, pearls, a weapon) -> walk to the stronghold portal and step in (the
// dimension must become the End) -> walk plainly to the declared throwing stance and see the main-island gateway (it appears only after the
// dragon died) -> throw a pearl into it (the bot must land 500+ blocks out) -> see the return gateway beside the arrival -> explore within a
// radius and a time limit, stopping at the first shulkers seen -> fight shulkers in reach and line of sight, pick up the shells -> back through
// the return gateway, out by the exit portal, home -> craft shulker boxes from the shells gained -> store them and read the chest back.
// A dragon seen anywhere withdraws the owner's word and ends the trip. Nothing here digs, places, bridges, lights a portal or fights the dragon.
'use strict'
const { tally } = require('../warehouse/restock')
const { normalizeConfig, configGap, confirmation, explorePoints, label, flat, SHELLS_PER_BOX, KEEP_TRIPS } = require('./plan')

const END = 'the_end'
const HOME = 'overworld'
const OUTER_MIN = 500
const MAIN_MAX = 250
const GATEWAY_TRIES = 2
const RETURN_SCAN = 12
const SHELL = 'shulker_shell'
const BOX = 'shulker_box'
const MAX_SETTLES = 6
// a person must look before the job runs again
const BLOCKING = new Set(['stranded', 'dragon-seen'])
const MAX_EMPTY_TRIPS = 2
const ORIGIN = [0, 0, 0]

const isOuter = (pos) => flat(pos, ORIGIN) >= OUTER_MIN
const isMain = (pos) => flat(pos, ORIGIN) <= MAIN_MAX
const delivered = (st) => (st.trips || []).reduce((sum, trip) => sum + (trip.delivered || 0), 0)

function openTrip(io, st, cfg) {
  st.n = (st.n || 0) + 1
  return {
    n: st.n, startedAt: io.now(), own: { [SHELL]: io.count(SHELL), [BOX]: io.count(BOX) }, pearlsAtStart: io.count('ender_pearl'),
    crossings: [], sightings: [], fights: [], walks: 0, walkFails: 0, earned: 0, picked: 0, left: 0, made: 0, delivered: 0, notes: [],
    want: Math.max(0, cfg.boxes - delivered(st)) * SHELLS_PER_BOX, phase: 'out'
  }
}

// one scan in the End: a dragon withdraws the owner's word; purpur and shulkers are written down as sightings
function observe(io, cfg, st, trip) {
  const view = io.scan(cfg.scanRadius)
  if (view.dragon) {
    trip.dragonSeen = true
    if (st.confirmed) st.confirmed.withdrawn = `a dragon was seen at ${label(io.position())}`
  }
  if (view.purpur.length || view.shulkers.length) {
    const at = view.purpur[0] || view.shulkers[0].pos
    trip.sightings.push({ at: io.position(), city: at, purpur: view.purpur.length, shulkers: view.shulkers.length })
    trip.city = { pos: at, shulkersLeft: view.shulkers.length }
  } else if (trip.city && flat(io.position(), trip.city.pos) <= cfg.scanRadius) {
    // standing at the city and seeing no shulker: the plan must not promise the ones already fought
    trip.city.shulkersLeft = 0
  }
  return view
}

// count the shells a single act added to the bag (the bag before and after, never a total)
async function gain(io, act) {
  const before = io.count(SHELL)
  const result = await act()
  return { result, gained: Math.max(0, io.count(SHELL) - before) }
}

// cross by a pearl into a gateway in sight; `accept` decides whether the landing is the expected side
async function throughGateway(io, trip, gateway, stance, accept, name) {
  const crossing = { through: name, gateway, tries: 0, verified: false }
  trip.crossings.push(crossing)
  for (let attempt = 1; attempt <= GATEWAY_TRIES; attempt++) {
    io.checkpoint()
    if (attempt > 1) await io.walkTo(stance, { label: 'the throwing stance', near: 1 })
    crossing.tries = attempt
    const thrown = await io.throwPearl(gateway)
    if (!thrown.thrown) { crossing.why = 'no pearl left the hand'; return crossing }
    if (thrown.teleported && io.dimension() === END && accept(io.position())) { crossing.verified = true; crossing.at = io.position(); return crossing }
    if (thrown.teleported) { crossing.why = `the gateway put me at ${label(io.position())}`; crossing.at = io.position(); return crossing }
  }
  crossing.why = `the gateway at ${label(gateway)} did not take me in ${GATEWAY_TRIES} throws`
  return crossing
}

// go home from wherever the trip is: outer island -> return gateway -> main island -> exit portal -> overworld -> the chest
async function goHome(io, cfg, st, trip) {
  const resumed = trip.phase === 'collect'
  trip.phase = 'home'
  io.checkpoint()
  // A stop lands inside an act: a shell picked up while gain() still waited was in the bag but never booked, so "shulker home" said "I
  // brought no shell home" and the shell stayed in the bag as the bot's own (physics lab, S4b). In the End a shell can only come from this
  // trip's drops: whatever the bag holds beyond what the bot owned at the start and what is booked is booked now.
  const unbooked = io.dimension() === END ? io.count(SHELL) - trip.own[SHELL] - trip.earned : 0
  if (unbooked > 0) {
    trip.earned += unbooked; trip.picked += unbooked
    trip.notes.push(`${unbooked} shells came into the bag while an act was stopped: booked on the way home`)
  }
  // a stop in the middle of the fights can leave a drop on the ground: pick up what is in sight before leaving
  if (resumed && io.dimension() === END && !trip.dragonSeen) {
    for (const shell of io.scan(cfg.scanRadius).shells) {
      const taken = await gain(io, () => io.pickup(shell.id))
      trip.earned += taken.gained; trip.picked += taken.gained
      if (!taken.result) trip.left++
    }
  }
  if (io.dimension() === END && isOuter(io.position())) {
    if (!trip.returnGateway) return { ok: false, status: 'stranded', why: `no return gateway seen beside ${label(trip.outerArrival || io.position())}` }
    const back = await io.walkTo(trip.outerArrival, { label: 'the return gateway', near: 1 })
    if (!back.ok) return { ok: false, status: 'stranded', why: `I cannot walk back to the return gateway (${back.err || 'no path'}), stopped at ${label(io.position())}` }
    const crossing = await throughGateway(io, trip, trip.returnGateway, trip.outerArrival, isMain, 'return gateway')
    if (!crossing.verified) return { ok: false, status: 'stranded', why: crossing.why }
  }
  if (io.dimension() === END) {
    if (trip.dragonSeen) observe(io, cfg, st, trip)
    const toExit = await io.walkTo(cfg.exit, { label: 'the exit portal', near: 2 })
    if (!toExit.ok) return { ok: false, status: 'stranded', why: `I cannot walk to the exit portal ${label(cfg.exit)} (${toExit.err || 'no path'}), stopped at ${label(io.position())}` }
    if (io.blockName(cfg.exit) !== 'end_portal') return { ok: false, status: 'stranded', why: `the exit portal at ${label(cfg.exit)} is not open (${io.blockName(cfg.exit) || 'not loaded'})` }
    const out = await io.enterPortal(cfg.exit, HOME)
    trip.crossings.push({ through: 'exit portal', verified: out, at: io.position() })
    if (!out) return { ok: false, status: 'stranded', why: `the exit portal did not take me home, I am at ${label(io.position())} in ${io.dimension()}` }
  }
  if (io.dimension() !== HOME) return { ok: false, status: 'stranded', why: `I am in ${io.dimension()}, not the overworld` }
  const walked = await io.walkTo(cfg.chest, { label: 'the shulker chest', near: 3 })
  if (!walked.ok) return { ok: false, status: 'unreachable', why: `back in the overworld but I cannot walk to the chest ${label(cfg.chest)} (${walked.err || 'no path'})` }
  return { ok: true }
}

// out of the overworld, across the main island and through its gateway; -> null on success, else a stop
async function goOut(io, cfg, st, trip, owner) {
  const toPortal = await io.walkTo(cfg.portal, { label: 'the End portal', near: 2 })
  if (!toPortal.ok) return { status: 'unreachable', why: `I cannot walk to the End portal ${label(cfg.portal)} (${toPortal.err || 'no path'})`, home: false }
  if (io.blockName(cfg.portal) !== 'end_portal') return { status: 'portal-dead', why: `the End portal at ${label(cfg.portal)} is not lit (${io.blockName(cfg.portal) || 'not loaded'})`, home: false }
  io.checkpoint()
  const permission = confirmation(st, { owner, now: io.now(), maxAgeMs: cfg.confirmMaxAgeMs })
  if (!permission.ok) return { status: 'unconfirmed', why: permission.why, home: false }
  const entered = await io.enterPortal(cfg.portal, END)
  trip.crossings.push({ through: 'stronghold portal', verified: entered, at: io.position() })
  if (!entered) return { status: 'portal-dead', why: `the End portal at ${label(cfg.portal)} did not take me to the End`, home: io.dimension() !== HOME }
  observe(io, cfg, st, trip)
  if (trip.dragonSeen) return { status: 'dragon-seen', why: 'a dragon is in the End: the human has not won yet, I fight nothing and go no further' }
  const toStance = await io.walkTo(cfg.stance, { label: 'the gateway stance', near: 1 })
  if (!toStance.ok) return { status: 'no-access', why: `no walkable way across the main island to ${label(cfg.stance)}: stopped at ${label(io.position())} (${toStance.err || 'no path'}); it needs an agreed bridge`, home: true }
  const view = observe(io, cfg, st, trip)
  if (trip.dragonSeen) return { status: 'dragon-seen', why: 'a dragon is in the End: the human has not won yet, I fight nothing and stay where I stand', home: false }
  if (io.blockName(cfg.gateway) !== 'end_gateway' || !view.gateways.some(pos => pos.join() === cfg.gateway.join())) {
    return { status: 'no-gateway', why: `no gateway in sight at ${label(cfg.gateway)} (${io.blockName(cfg.gateway) || 'not loaded'}); a gateway appears only after the dragon died`, home: true }
  }
  const crossing = await throughGateway(io, trip, cfg.gateway, cfg.stance, isOuter, 'main gateway')
  if (!crossing.verified) return { status: crossing.at ? 'wrong-gateway' : 'gateway-dead', why: crossing.why, home: true }
  trip.outerArrival = crossing.at
  const around = io.scan(RETURN_SCAN)
  const back = around.gateways.slice().sort((one, other) => flat(one, crossing.at) - flat(other, crossing.at))[0]
  if (!back) return { status: 'stranded', why: `no return gateway in sight within ${RETURN_SCAN} blocks of ${label(crossing.at)}`, home: false }
  trip.returnGateway = back
  return null
}

// explore within the radius and the time limit; stop at the first shulkers seen
async function explore(io, cfg, st, trip) {
  trip.phase = 'explore'
  const deadline = io.now() + cfg.exploreMs
  const known = st.plan && st.plan.outerArrival && st.plan.outerArrival.join() === trip.outerArrival.join() && st.plan.city ? st.plan.city.pos : null
  let fails = 0
  for (const point of [{ pos: trip.outerArrival, why: 'the arrival' }].concat(explorePoints(cfg, trip.outerArrival, known))) {
    io.checkpoint()
    if (point.why !== 'the arrival') {
      if (io.now() > deadline) return { why: `the ${Math.round(cfg.exploreMs / 60000)} minute search ended` }
      if (io.health() < cfg.fightHealth) return { why: `my health is ${io.health()}` }
      const walked = await io.walkTo(point.pos, { label: point.why, near: 4 })
      trip.walks++
      if (!walked.ok) {
        trip.walkFails++
        if (++fails >= cfg.maxWalkFails) return { why: `${fails} search points in a row had no walkable way (the islands need bridges)` }
        continue
      }
      fails = 0
    }
    const view = observe(io, cfg, st, trip)
    if (trip.dragonSeen) return { why: 'a dragon was seen' }
    if (view.shulkers.length || view.shells.length) return { found: true }
  }
  return { why: `no shulker seen within ${cfg.exploreRadius} blocks` }
}

// fight shulkers in reach and sight and pick up their shells, until the order's shells are in the bag or a bound is hit
async function collect(io, cfg, st, trip) {
  trip.phase = 'collect'
  const deadline = io.now() + cfg.exploreMs
  const tried = new Set()
  const skipped = new Set()
  let settles = 0
  for (;;) {
    io.checkpoint()
    if (io.levitating()) { if (++settles > MAX_SETTLES) return 'I kept floating'; await io.settle(); continue }
    const view = observe(io, cfg, st, trip)
    if (trip.dragonSeen) return 'a dragon was seen'
    // every drop in sight is picked up before any bound is checked: no shell is left lying because a limit was hit
    for (const shell of view.shells.filter(item => !tried.has(item.id))) {
      tried.add(shell.id)
      const taken = await gain(io, () => io.pickup(shell.id))
      trip.earned += taken.gained; trip.picked += taken.gained
      if (!taken.result) trip.left++
    }
    if (trip.earned >= trip.want) return null
    if (io.now() > deadline) return `the ${Math.round(cfg.exploreMs / 60000)} minute limit`
    if (io.health() < cfg.fightHealth) return `my health is ${io.health()}`
    if (trip.fights.length >= cfg.maxKills) return `${cfg.maxKills} fights`
    const me = io.position()
    const target = view.shulkers.filter(shulker => !skipped.has(shulker.id)).sort((one, other) => flat(one.pos, me) - flat(other.pos, me))[0]
    if (!target) return 'no shulker left in sight'
    const fought = await gain(io, () => io.fight(target.id))
    trip.fights.push({ at: target.pos, outcome: fought.result.outcome, shells: fought.gained })
    trip.earned += fought.gained
    if (fought.result.outcome === 'unreachable' || fought.result.outcome === 'no-sight') {
      skipped.add(target.id)
      if (trip.fights.filter(fight => fight.outcome === fought.result.outcome).length >= 3) return `shulkers out of ${fought.result.outcome === 'unreachable' ? 'reach' : 'sight'}`
    }
  }
}

// craft boxes from the shells this trip earned and store them; the chest read back is the only proof
async function deliver(io, cfg, st, trip) {
  trip.phase = 'deliver'
  const shellsHere = io.count(SHELL) - trip.own[SHELL]
  if (shellsHere < trip.earned) trip.lost = trip.earned - Math.max(0, shellsHere)
  const usable = Math.max(0, Math.min(shellsHere, trip.earned))
  const boxes = Math.min(Math.floor(usable / SHELLS_PER_BOX), Math.max(0, cfg.boxes - delivered(st)))
  if (!(await io.goto(cfg.chest))) return { status: 'unreachable', why: `the chest ${label(cfg.chest)} is not in reach or in sight` }
  const before = await io.readChest(cfg.chest)
  if (!before || before.error) return { status: 'store-failed', why: `chest read: ${before ? before.error : 'no read'}` }
  if (boxes > 0) {
    const bagBefore = io.count(BOX)
    const crafted = await io.craft(BOX, bagBefore + boxes)
    trip.made = Math.max(0, io.count(BOX) - bagBefore)
    if (!crafted && !trip.made) trip.notes.push('the craft did not come through (a chest or the table is missing)')
    // the table can stand out of the chest's reach (7 blocks away at home): io.store and io.readChest only act in reach and never walk, so
    // the boxes stayed in the bag and the read after storing failed (physics lab, S2c). Back to the chest after crafting.
    await io.goto(cfg.chest)
  }
  const carriedBoxes = Math.max(0, Math.min(trip.made, io.count(BOX) - trip.own[BOX]))
  const spareShells = Math.max(0, Math.min(trip.earned - trip.made * SHELLS_PER_BOX, io.count(SHELL) - trip.own[SHELL]))
  async function deposit(item, amount) {
    if (!amount) return 0
    const held = io.count(item)
    await io.store(cfg.chest, item, amount)
    return Math.max(0, Math.min(amount, held - io.count(item)))
  }
  const boxesOut = await deposit(BOX, carriedBoxes)
  const shellsOut = await deposit(SHELL, spareShells)
  const after = await io.readChest(cfg.chest)
  if (!after || after.error) return { status: 'store-failed', why: `chest read after storing: ${after ? after.error : 'no read'}` }
  trip.chest = { boxesBefore: tally(before, BOX), boxesAfter: tally(after, BOX), shellsBefore: tally(before, SHELL), shellsAfter: tally(after, SHELL) }
  const gainedBoxes = trip.chest.boxesAfter - trip.chest.boxesBefore
  trip.delivered = Math.max(0, Math.min(gainedBoxes, boxesOut))
  trip.shellsStored = Math.max(0, Math.min(trip.chest.shellsAfter - trip.chest.shellsBefore, shellsOut))
  if (gainedBoxes > boxesOut) trip.notes.push(`the chest gained ${gainedBoxes - boxesOut} more boxes than I put in: another hand's`)
  if (!boxes && !spareShells) return { status: trip.earned ? 'store-failed' : 'no-shells', why: trip.earned ? 'the shells I gained are no longer in my bag' : 'I brought no shell home' }
  if (trip.shellsStored < spareShells) trip.notes.push(`${spareShells - trip.shellsStored} spare shells not seen arriving in the chest`)
  if (!boxes) return { status: 'short', why: `${trip.shellsStored} shells stored in the chest, not enough for a box` }
  if (boxes && trip.delivered < boxes) return { status: trip.made < boxes ? 'craft-failed' : 'store-failed', why: `${trip.made} of ${boxes} boxes made, ${trip.delivered} seen arriving in the chest` }
  return { status: delivered(st) + trip.delivered >= cfg.boxes ? 'filled' : 'delivered', why: `${trip.delivered} shulker boxes checked in the chest at ${label(cfg.chest)}${trip.shellsStored ? `, ${trip.shellsStored} spare shells with them` : ''}` }
}

// st: persisted, updated in place: { confirmed, trip (the open trip), trips (history), plan, blocked, empty, n }
// mode 'trip' starts a new trip (or resumes an open one); mode 'home' only brings the bot and its cargo home and delivers
async function runTrip(io, config, st, { mode = 'trip', owner, save = () => {}, log = () => {} } = {}) {
  const cfg = normalizeConfig(config)
  st.trips = st.trips || []
  const gap = configGap(cfg)
  if (gap) return { status: 'not-configured', why: gap }
  if (st.blocked && mode !== 'home') return { status: 'blocked', why: `${st.blocked}; say "shulker ok" once you have checked` }
  let trip = st.trip
  if (!trip) {
    if (mode === 'home') return { status: 'idle', why: 'no trip is open' }
    const word = confirmation(st, { owner, now: io.now(), maxAgeMs: cfg.confirmMaxAgeMs })
    if (!word.ok) return { status: 'unconfirmed', why: word.why }
    if (cfg.boxes - delivered(st) <= 0) return { status: 'filled', why: `${delivered(st)} boxes already delivered` }
    if (io.dimension() !== HOME) return { status: 'not-ready', why: `I start only from the overworld, I am in ${io.dimension()}` }
    if (io.health() < cfg.minHealth) return { status: 'not-ready', why: `health ${io.health()}: I go to the End only with ${cfg.minHealth}+` }
    if (io.food() < cfg.minFood) return { status: 'not-ready', why: `I carry ${io.food()} food, I want ${cfg.minFood}+` }
    if (io.count('ender_pearl') < cfg.minPearls) return { status: 'not-ready', why: `I carry ${io.count('ender_pearl')} ender pearls, I want ${cfg.minPearls} (two throws a trip and spares)` }
    if (!io.hasWeapon()) return { status: 'not-ready', why: 'I carry no sword or axe' }
    trip = st.trip = openTrip(io, st, cfg)
    save()
  }
  const finish = (status, why) => {
    trip.status = status; trip.why = why; trip.finishedAt = io.now(); trip.pearlsUsed = Math.max(0, trip.pearlsAtStart - io.count('ender_pearl'))
    st.trip = null
    st.trips.push(trip); while (st.trips.length > KEEP_TRIPS) st.trips.shift()
    if (BLOCKING.has(status)) st.blocked = `${status}: ${why}`
    st.empty = trip.delivered > 0 ? 0 : (st.empty || 0) + 1
    if (!st.blocked && st.empty >= MAX_EMPTY_TRIPS) st.blocked = `${st.empty} trips in a row delivered no box`
    if (trip.outerArrival) {
      const both = trip.crossings.filter(crossing => /gateway/.test(crossing.through) && crossing.verified).length === 2
      const earlier = st.plan || {}
      st.plan = {
        outerArrival: trip.outerArrival, returnGateway: trip.returnGateway || null, city: trip.city || earlier.city || null,
        pearlsPerTrip: trip.pearlsUsed || earlier.pearlsPerTrip || 2, updatedAt: trip.finishedAt,
        verifiedTrips: (earlier.verifiedTrips || 0) + (both && trip.delivered > 0 ? 1 : 0)
      }
      st.repeatable = st.plan.verifiedTrips >= 2
    }
    save()
    log(`trip ${trip.n} ${status}: ${why}`)
    return { status, why, record: trip }
  }

  if (trip.phase === 'out' && io.dimension() === HOME) {
    if (mode === 'home') return finish('home', 'already home; cancelled the outbound trip')
    const permission = confirmation(st, { owner, now: io.now(), maxAgeMs: cfg.confirmMaxAgeMs })
    if (!permission.ok) return finish('unconfirmed', permission.why)
    const stop = await goOut(io, cfg, st, trip, owner)
    save()
    if (stop) {
      if (!stop.home) return finish(stop.status, stop.why)
      const home = await goHome(io, cfg, st, trip)
      if (!home.ok) return finish(home.status, `${stop.why}; then ${home.why}`)
      return finish(stop.status, stop.why)
    }
    const searched = await explore(io, cfg, st, trip)
    save()
    let ended = searched.found ? null : searched.why
    if (searched.found && !trip.dragonSeen) ended = await collect(io, cfg, st, trip)
    trip.ended = ended
    save()
  }
  // Back in the overworld with earned shells and the chest out of reach (a wall, a door shut): closing the trip left the shells in the bag
  // with no record, and the next trip counted them as the bot's own (physics lab, S2c). The trip stays open in phase 'home' instead, so
  // "shulker home" delivers them once the way is open.
  const holdOpen = (status, why) => {
    trip.phase = 'home'
    trip.held = { status, why, at: io.now() }
    save()
    log(`trip ${trip.n} ${status} with ${trip.earned} shells in the bag: kept open for "shulker home"`)
    return { status, why, record: trip, open: true }
  }
  const home = await goHome(io, cfg, st, trip)
  save()
  if (!home.ok) return home.status === 'unreachable' && trip.earned > 0 ? holdOpen(home.status, home.why) : finish(home.status, home.why)
  if (trip.dragonSeen) {
    const result = trip.earned ? await deliver(io, cfg, st, trip) : null
    if (result && result.status === 'unreachable') return holdOpen(result.status, result.why)
    return finish('dragon-seen', `a dragon was seen in the End and the confirmation is withdrawn${result ? `; ${result.why}` : ''}`)
  }
  const result = await deliver(io, cfg, st, trip)
  if (result.status === 'unreachable' && trip.earned > 0) return holdOpen(result.status, result.why)
  if (result.status === 'no-shells' && trip.ended) return finish(trip.city ? 'no-shulkers' : 'no-city', trip.ended)
  return finish(result.status, trip.ended && result.status !== 'filled' ? `${result.why} (the search ended: ${trip.ended})` : result.why)
}

function unblock(st) { st.blocked = null; st.empty = 0 }

module.exports = { runTrip, unblock, delivered, isOuter, isMain, BLOCKING, OUTER_MIN, MAIN_MAX, SHELL, BOX }
