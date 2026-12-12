// Planning over the travel network (issue #449): verified routes only, time and reliability, supplies (food, a boat), hazards, a return before night, a camp when home is too far,
// a trip of several days and its resume after a restart. Fixtures only: a fake clock and polylines.
const test = require('node:test')
const assert = require('node:assert/strict')
const H = require('./travel.helpers')
const P = require('../brain/nav/travel/plan')

const at = (p) => ({ x: p[0], y: p[1], z: p[2] })
const near = (w, name) => at(H.PLACES[name])

test('a route is a chain of verified segments with a time, a reliability and what it needs', () => {
  const w = H.chainWorld()
  const r = P.route(w.net, near(w, 'home'), near(w, 'mine'), { bag: { items: { bread: 4 } }, supplies: true })
  assert.equal(r.ok, true)
  assert.equal(r.legs.length, 3)
  assert.deepEqual(r.legs.map(l => w.net.node(l.seg.b).name), ['camp1', 'camp2', 'mine'])
  assert.ok(r.totals.ticks > 1400 && r.totals.ticks < 1800, 'ticks ' + r.totals.ticks)
  assert.ok(r.totals.worst >= r.totals.ticks, 'the worst case is never better than the mean')
  assert.ok(r.totals.reliability > 0.25 && r.totals.reliability < 0.9, 'reliability ' + r.totals.reliability + ' (three legs walked once each way)')
  assert.equal(r.needs.food, 3)
  assert.deepEqual(r.totals.modes, ['walk'])
})

test('scouted, blocked and dead segments are never planned over (returns use verified segments only)', () => {
  const w = H.chainWorld()
  // a shortcut walked once: scouted
  w.net.recordJourney(H.journey([H.PLACES.home, H.PLACES.camp2]))
  assert.equal(w.net.segments().filter(s => !s.verified).length, 1)
  const r = P.route(w.net, near(w, 'home'), near(w, 'camp2'), {})
  assert.deepEqual(r.legs.map(l => w.net.node(l.seg.b).name), ['camp1', 'camp2'], 'the long verified way, not the scouted shortcut')
  assert.equal(P.route(w.net, near(w, 'home'), near(w, 'camp2'), { allowScouted: true }).legs.length, 1, 'only when asked')
  const seg = w.net.segments().find(s => w.net.node(s.a).name === 'camp1' && w.net.node(s.b).name === 'camp2')
  w.net.noteWalk(seg.id, { ok: false, reason: 'no path', cell: { x: 185, y: 64, z: 6 } })
  const r2 = P.route(w.net, near(w, 'home'), near(w, 'mine'), {})
  assert.equal(r2.ok, false); assert.match(r2.err, /no verified route/)
  assert.ok(r2.skipped.some(s => s.seg === seg.id && s.why === 'blocked'))
})

test('a place far from the network gets no route; one near an end snaps to it', () => {
  const w = H.chainWorld()
  assert.equal(P.route(w.net, { x: 5000, y: 64, z: 5000 }, near(w, 'mine'), {}).where, 'start')
  const r = P.route(w.net, { x: 10, y: 64, z: 12 }, { x: 345, y: 64, z: 5 }, {})
  assert.equal(r.ok, true); assert.ok(r.approach.fromBlocks > 0)
})

test('hazards the world memory knows beside a segment take it out of this plan, not out of the network', () => {
  const w = H.chainWorld()
  const lava = (p, rad) => (Math.hypot(p.x - 60, p.z - 3) < 6 + rad ? [{ kind: 'lava', pos: { x: 60, y: 64, z: 3 } }] : [])
  const r = P.route(w.net, near(w, 'home'), near(w, 'camp1'), { hazards: lava })
  assert.equal(r.ok, false); assert.ok(r.skipped.some(s => /hazard:lava/.test(s.why)))
  assert.equal(w.net.segments().every(s => !s.blocked), true, 'nothing was invalidated')
  assert.equal(P.route(w.net, near(w, 'home'), near(w, 'camp1'), {}).ok, true, 'the hazard is forgotten, the route is back')
})

// ---------------------------------------------------------------- supplies and a boat
function islandWorld() {
  const w = H.open()
  const home = [0, 64, 0], dock1 = [100, 64, 0], dock2 = [160, 64, 0], island = [260, 64, 0]
  const pts = [home, dock1, dock2, island]
  const mode = (i, p) => (p[0] > 100 && p[0] < 160 ? 'boat' : 'walk')
  for (let k = 0; k < 2; k++) w.net.recordJourney(H.journey(pts, { mode, from: 'home', to: 'island', foodDrop: 4 }))
  // the long way round on foot: 340 blocks
  for (let k = 0; k < 2; k++) w.net.recordJourney(H.journey([home, [60, 64, 150], [200, 64, 150], [260, 64, 20], island], { from: 'home', to: 'island', foodDrop: 8 }))
  return w
}

test('a boat segment needs a boat in the bag: with one it is the shortest way, without one the walk is planned instead', () => {
  const w = islandWorld()
  assert.ok(w.net.segments().some(s => s.mode === 'boat'))
  const withBoat = P.route(w.net, at([0, 64, 0]), at([260, 64, 0]), { bag: { items: { oak_boat: 1, bread: 5 } }, supplies: true })
  assert.equal(withBoat.ok, true); assert.ok(withBoat.totals.modes.includes('boat'))
  const without = P.route(w.net, at([0, 64, 0]), at([260, 64, 0]), { bag: { items: { bread: 5 } }, supplies: true })
  assert.equal(without.ok, true); assert.equal(without.alternative, 'without-boat'); assert.deepEqual(without.totals.modes, ['walk'])
  assert.ok(without.totals.ticks > withBoat.totals.ticks, 'the walk is slower')
})

test('with no way round, a missing boat is reported, never guessed', () => {
  const w = H.open()
  const mode = (i, p) => (p[0] > 100 && p[0] < 160 ? 'boat' : 'walk')
  for (let k = 0; k < 2; k++) w.net.recordJourney(H.journey([[0, 64, 0], [100, 64, 0], [160, 64, 0], [260, 64, 0]], { mode }))
  const r = P.route(w.net, at([0, 64, 0]), at([260, 64, 0]), { bag: { items: { bread: 5 } }, supplies: true })
  assert.equal(r.ok, false); assert.equal(r.err, 'missing supplies'); assert.deepEqual(r.missing.map(m => m.item), ['boat'])
})

test('food: what the legs cost is checked against what the bag holds', () => {
  const w = H.chainWorld()
  const r = P.route(w.net, near(w, 'home'), near(w, 'mine'), { bag: { items: { stick: 3 } }, supplies: true })
  assert.equal(r.ok, false); assert.deepEqual(r.missing, [{ item: 'food', need: 3, have: 0 }])
  assert.equal(P.route(w.net, near(w, 'home'), near(w, 'mine'), { bag: { items: { cooked_beef: 1 } }, supplies: true }).ok, true)
})

// ---------------------------------------------------------------- back before night
test('a camp return before night: home when it fits, the nearest camp when it does not, and a plain "no" when nothing does', () => {
  const w = H.chainWorld()
  const mine = near(w, 'mine'), home = { node: w.ids.home }
  const early = P.planReturn(w.net, { from: mine, home, tod: 3000 })
  assert.equal(early.kind, 'home'); assert.ok(early.arriveTod < 11500)
  const late = P.planReturn(w.net, { from: mine, home, tod: 10200 })
  assert.equal(late.kind, 'camp', 'home would arrive after dusk'); assert.equal(w.net.node(late.node).name, 'camp2')
  assert.ok(late.arriveTod + 300 <= 11500); assert.match(late.why, /after dusk/)
  const dusk = P.planReturn(w.net, { from: mine, home, tod: 11300 })
  assert.equal(dusk.ok, false); assert.equal(dusk.kind, 'hold'); assert.match(dusk.advice, /entomb/)
  const inCamp = P.planReturn(w.net, { from: near(w, 'camp2'), home, tod: 11400 })
  assert.equal(inCamp.kind, 'stay', 'already in a camp at dusk: stay')
  assert.equal(P.planReturn(w.net, { from: near(w, 'home'), home, tod: 12000 }).kind, 'stay', 'at home')
})

test('a lost camp is not a shelter; a blocked way home leaves the camp', () => {
  const w = H.chainWorld()
  const mine = near(w, 'mine'), home = { node: w.ids.home }
  w.net.arriveCamp(w.ids.camp2, { ok: false, lost: true, problems: ['a crater'] })
  const r = P.planReturn(w.net, { from: mine, home, tod: 10200 })
  assert.notEqual(r.kind, 'camp', 'camp2 is lost'); assert.equal(r.ok, false)
  w.net.arriveCamp(w.ids.camp2, { ok: true, lost: false })
  const seg = w.net.segments().find(s => w.net.node(s.a).name === 'camp1' && w.net.node(s.b).name === 'camp2')
  w.net.noteWalk(seg.id, { ok: false, reason: 'no path', cell: { x: 185, y: 64, z: 11 } })
  const r2 = P.planReturn(w.net, { from: mine, home, tod: 3000 })
  assert.equal(r2.kind, 'camp'); assert.match(r2.why, /no verified way home/)
})

test('the worst case counts, not the mean: a route that usually fits but sometimes does not is refused', () => {
  const w = H.chainWorld()
  const mine = near(w, 'mine'), home = { node: w.ids.home }
  const ok = P.planReturn(w.net, { from: mine, home, tod: 9000 })
  assert.equal(ok.kind, 'home')
  const meanFits = w.net.segments().reduce((n, s) => n + s.ticks, 0)
  assert.ok(meanFits > 0)
  for (const s of w.net.segments()) s.maxTicks = s.ticks * 2                           // one walk took twice as long
  const slow = P.planReturn(w.net, { from: mine, home, tod: 9000 })
  assert.notEqual(slow.kind, 'home')
})

// ---------------------------------------------------------------- several days and resume
// home - camp1 - camp2 - far, 1200 / 1200 / 1000 blocks: one leg per walking day
function longWorld(o = {}) {
  const t = H.open(o)
  const P1 = [0, 64, 0], P2 = [1200, 64, 0], P3 = [2400, 64, 0], P4 = [3400, 64, 0]
  const walkBoth = (a, b, n) => { for (let k = 0; k < 2; k++) { t.net.recordJourney(H.journey([a, b], { from: n[0], to: n[1], foodDrop: 6, step: 8 })); t.net.recordJourney(H.journey([b, a], { from: n[1], to: n[0], foodDrop: 6, step: 8 })) } }
  walkBoth(P1, P2, ['home', 'camp1']); walkBoth(P2, P3, ['camp1', 'camp2']); walkBoth(P3, P4, ['camp2', 'far'])
  t.net.noteCamp({ name: 'camp1', pos: at(P2), sig: { solids: 90 } }); t.net.noteCamp({ name: 'camp2', pos: at(P3), sig: { solids: 90 } })
  t.p = { home: at(P1), camp1: at(P2), camp2: at(P3), far: at(P4) }
  return t
}

test('a multi-day trip is cut into days that each end at a camp before dusk', () => {
  const w = longWorld()
  const it = P.itinerary(w.net, { from: w.p.home, to: w.p.far, tod: 500, bag: { items: { cooked_beef: 3 } } })
  assert.equal(it.ok, true)
  assert.equal(it.days.length, 3)
  assert.deepEqual(it.days.map(d => d.legs.length), [1, 1, 1])
  assert.deepEqual(it.days.map(d => w.net.node(d.endNode).name), ['camp1', 'camp2', 'far'])
  assert.ok(it.days.every(d => d.endTod + 300 <= 11500), 'every day ends before dusk: ' + JSON.stringify(it.days.map(d => d.endTod)))
  assert.deepEqual(it.days.map(d => !!d.camp), [true, true, false])
})

test('a trip with no camp between two long legs is refused, not hoped for', () => {
  const w = longWorld()
  w.net.arriveCamp(w.net.nearestNode(w.p.camp1).id, { ok: false, lost: true, problems: ['crater'] })
  const it = P.itinerary(w.net, { from: w.p.home, to: w.p.far, tod: 500 })
  assert.equal(it.ok, false); assert.match(it.err, /no camp to sleep in/)
})

test('starting late in the day at a camp rests until the morning first', () => {
  const w = longWorld()
  const it = P.itinerary(w.net, { from: w.p.camp1, to: w.p.far, tod: 9000, bag: { items: { cooked_beef: 3 } } })
  assert.equal(it.ok, true)
  assert.equal(it.days[0].rest, true, 'the first day is a night at the camp'); assert.equal(it.days[0].legs.length, 0)
})

test('the plan lives in the file: after a restart and a night the trip goes on from the camp', () => {
  const dir = H.tmp('travel-')
  const w = longWorld({ dir })
  const bag = { items: { cooked_beef: 4 } }
  const s = P.startPlan(w.net, { from: w.p.home, to: w.p.far, tod: 500, bag })
  assert.equal(s.ok, true); const id = s.plan.id
  // day 1: walk the first leg
  let step = P.resumePlan(w.net, id, { here: w.p.home, tod: 500, bag })
  assert.equal(step.action, 'walk'); assert.equal(w.net.node(step.seg.b).name, 'camp1')
  P.advance(w.net, id, { ok: true, segId: step.seg.id })
  assert.equal(w.net.getPlan(id).day, 2, 'a night at camp1')
  // the process ends; a day later (clock and world time) a new one opens the same file
  w.c.adv(25 * 60000)
  const w2 = H.open({ dir, c: w.c })
  assert.equal(w2.net.getPlan(id).state, 'active'); assert.equal(w2.net.getPlan(id).idx, 1)
  const late = P.resumePlan(w2.net, id, { here: w.p.camp1, tod: 11000, bag })
  assert.equal(late.action, 'rest', 'dusk: the next leg does not fit; sleep, then go')
  step = P.resumePlan(w2.net, id, { here: w.p.camp1, tod: 600, bag })
  assert.equal(step.action, 'walk'); assert.equal(w2.net.node(step.seg.b).name, 'camp2')
  P.advance(w2.net, id, { ok: true, segId: step.seg.id })
  step = P.resumePlan(w2.net, id, { here: w.p.camp2, tod: 600, bag })
  assert.equal(w2.net.node(step.seg.b).name, 'far')
  P.advance(w2.net, id, { ok: true, segId: step.seg.id })
  assert.equal(w2.net.getPlan(id).state, 'done')
  assert.equal(P.resumePlan(w2.net, id, {}).action, 'done')
})

test('on resume a lost camp or a blocked leg is replanned, a bounded number of times, and then given up honestly', () => {
  const w = longWorld()
  // a second way to camp2, walked twice both ways
  const via = [[1200, 64, 0], [1800, 64, 400], [2400, 64, 0]]
  for (let k = 0; k < 2; k++) { w.net.recordJourney(H.journey(via, { step: 8, foodDrop: 7 })); w.net.recordJourney(H.journey(via.slice().reverse(), { step: 8, foodDrop: 7 })) }
  const bag = { items: { cooked_beef: 6 } }
  const s = P.startPlan(w.net, { from: w.p.home, to: w.p.far, tod: 500, bag })
  const id = s.plan.id
  P.advance(w.net, id, { ok: true, segId: s.plan.legs[0] })
  // the direct leg camp1 -> camp2 is blocked while the bot sleeps at camp1
  const direct = w.net.getPlan(id).legs[1]
  w.net.noteWalk(direct, { ok: false, reason: 'a wall', cell: { x: 1800, y: 64, z: 0 } })
  const r = P.resumePlan(w.net, id, { here: w.p.camp1, tod: 600, bag })
  assert.equal(r.action, 'replanned'); assert.notEqual(r.plan.legs[0], direct); assert.equal(r.plan.replans, 1)
  assert.equal(w.net.getPlan(id).state, 'abandoned', 'the old plan is closed, not left to be picked up again')
  // lose the other camp too: no way, and the answer says why
  w.net.arriveCamp(w.net.nearestNode(w.p.camp2).id, { ok: false, lost: true, problems: ['a crater'] })
  const r2 = P.resumePlan(w.net, r.plan.id, { here: w.p.camp1, tod: 600, bag })
  assert.equal(r2.ok, false); assert.equal(r2.action, 'abandon'); assert.match(r2.why, /no camp|shelter|route/)
})

test('a plan that keeps breaking is abandoned after three replans; it never loops', () => {
  const w = longWorld()
  const bag = { items: { cooked_beef: 6 } }
  let plan = P.startPlan(w.net, { from: w.p.home, to: w.p.far, tod: 500, bag }).plan
  plan.replans = 3; w.net.savePlan(plan)
  w.net.noteWalk(plan.legs[0], { ok: false, reason: 'a wall', cell: { x: 600, y: 64, z: 0 } })
  const r = P.resumePlan(w.net, plan.id, { here: w.p.home, tod: 500, bag })
  assert.equal(r.action, 'abandon'); assert.match(r.why, /too many replans/); assert.equal(w.net.getPlan(plan.id).state, 'abandoned')
})

test('the bot is somewhere else (carried off, respawned): the plan starts again from where it is, once', () => {
  const w = longWorld()
  const bag = { items: { cooked_beef: 6 } }
  const p = P.startPlan(w.net, { from: w.p.home, to: w.p.far, tod: 500, bag }).plan
  P.advance(w.net, p.id, { ok: true, segId: p.legs[0] })
  const r = P.resumePlan(w.net, p.id, { here: w.p.home, tod: 600, bag })              // back at home, not at camp1
  assert.equal(r.action, 'replanned'); assert.equal(w.net.node(w.net.data.segments[r.plan.legs[0]].a).name, 'home')
})

test('resume wants the food a day will cost', () => {
  const w = longWorld()
  const p = P.startPlan(w.net, { from: w.p.home, to: w.p.far, tod: 500, bag: { items: { cooked_beef: 4 } } }).plan
  const r = P.resumePlan(w.net, p.id, { here: w.p.home, tod: 500, bag: { items: {} } })
  assert.equal(r.action, 'rest'); assert.match(r.why, /missing supplies: food/)
})
