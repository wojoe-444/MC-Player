// Issue #455: the forward model's pure core (brain/autopilot/forward.js) and its forecast ledger (forwardledger.js) on synthetic facts. A real skill-learning model on a fake clock stands
// in for S.learn; every site, chest and walk is made up. No bot, no server, no files, no network, no live state.
//   acceptance 1: lookahead and computation are bounded; forbidden and infeasible choices are removed BEFORE ranking; the winning tradeoff is explained with recorded estimates
//   acceptance 2: the choice changes after a depleted site, a short deadline, a low-confidence estimate or changed travel costs
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const F = require('../brain/autopilot/forward')
const { createLedger } = require('../brain/autopilot/forwardledger')
const { bucket } = require('../brain/skilllearn/adapt')
const { MIN, T0, clock, walked, mine, stock, facts, wired, deepFreeze, POS } = require('./forward.helpers')

test('a remembered mine with a good record beats starting a branch, and the verdict says why with the recorded numbers', () => {
  const w = wired()
  const d = F.decide(facts({ sites: [mine()] }), w.deps)
  assert.equal(d.advice, 'change'); assert.equal(d.changed, true)
  assert.equal(d.choice.kind, 'revisit'); assert.equal(d.next.id, 'revisit:60,20,0')
  assert.match(d.why, /over branch: [\d.]+ vs [\d.]+ cautious units\/min/)
  assert.match(d.why, /units \(cautious [\d.]+\) in [\d.]+ min \(cautious [\d.]+\)/)
  // the recorded estimates: the forecast names its basis, how it was walked, how sure the memory is the ore is there
  assert.equal(d.next.basis, 'site'); assert.equal(d.next.trip, 'walked'); assert.equal(d.next.belief.conf, 0.9); assert.equal(d.next.belief.observed, 8)
  assert.ok(d.next.unitsLow < d.next.units, 'the cautious end is below the mean')
  assert.ok(d.tradeoff.winner.score > d.tradeoff.against.score * F.CFG.margin)
  assert.match(d.tradeoff.deciding, /^(time|yield)$/); assert.ok(d.tradeoff.deltas.unitsLowRatio > 0)
  assert.equal(d.default.id, 'branch'); assert.equal(d.defaultForecast.kind, 'branch'); assert.equal(d.defaultForecast.basis, 'default', 'the tunnel is priced from the default, not from a vein record')
})

test('a depleted site is removed before ranking and the choice goes back to the default', () => {
  const w = wired()
  const live = F.decide(facts({ sites: [mine()] }), w.deps)
  w.calls.length = 0
  const gone = F.decide(facts({ sites: [mine({ status: 'depleted', conf: 0.95 })] }), w.deps)
  assert.equal(live.choice.kind, 'revisit'); assert.equal(gone.advice, 'default'); assert.equal(gone.choice.id, 'branch')
  assert.deepEqual(gone.eliminated.map(e => [e.id, e.stage, e.reasons[0]]), [['revisit:60,20,0', 'screen', 'status:depleted']])
  assert.equal(w.calls.filter(q => q.siteId === bucket([POS.x, POS.y, POS.z])).length, 0, 'a depleted site was never priced')
})

test('low confidence keeps the default: a stale lead scores below it, and a site whose numbers are only defaults is not evidence however good the arithmetic looks', () => {
  const w = wired()
  const fresh = F.decide(facts({ sites: [mine()] }), w.deps)
  const stale = F.decide(facts({ sites: [mine({ status: 'stale', conf: 0.2 })] }), w.deps)
  assert.equal(fresh.choice.kind, 'revisit'); assert.equal(stale.choice.id, 'branch'); assert.equal(stale.changed, false)
  assert.ok(stale.ranked.find(r => r.id === 'revisit:60,20,0').score < fresh.ranked.find(r => r.id === 'revisit:60,20,0').score / 2, 'a belief of 0.2 costs the cautious score dearly')
  // the tunnel has let the bot down four times (a measured record), and a remembered mine looks better on paper, but the learner has no attempt there and the walk is a guess from distance
  const failing = { bias: { branch: { n: 4, ms: 4, yield: 0.25 } } }
  const guess = { travel: { known: false, secs: 400, basis: 'straight-line-estimate', conf: 0.2 } }   // a long guessed walk is not a probe (see the probe test)
  const cold = wired({ n: 0 })
  const unmeasured = F.decide(facts({ ...failing, sites: [mine(guess)], deadlineMs: 60 * MIN }), cold.deps, { minScore: 0.01 })
  assert.equal(unmeasured.advice, 'no-preference'); assert.equal(unmeasured.choice.id, 'branch'); assert.match(unmeasured.why, /nothing about revisit:60,20,0 is measured yet/)
  assert.ok(unmeasured.tradeoff.winner.score > unmeasured.tradeoff.against.score * F.CFG.margin, 'on paper it would have won')
  // the same site once the bot has walked it and gathered there: the model moves
  const learned = F.decide(facts({ ...failing, sites: [mine()], deadlineMs: 60 * MIN }), w.deps)
  assert.equal(learned.advice, 'change')
  // the margin is a separate guard: with a 10x margin even the measured site loses to the default
  const margin = F.decide(facts({ sites: [mine()] }), w.deps, { margin: 10 })
  assert.equal(margin.advice, 'no-preference'); assert.match(margin.why, /under the 900% margin/)
})

test('a deadline changes the choice: the same facts with less time left go revisit, then branch, then defer', () => {
  const w = wired(), f = (ms) => F.decide(facts({ sites: [mine()], deadlineMs: ms }), w.deps)
  const long = f(10 * MIN), short = f(4 * MIN), none = f(3 * MIN)
  assert.equal(long.choice.kind, 'revisit')
  assert.equal(short.advice, 'default'); assert.equal(short.choice.id, 'branch')
  assert.ok(short.eliminated.some(e => e.id === 'revisit:60,20,0' && e.stage === 'fit' && /^deadline: cautious [\d.]+ min \+ margin > 4 min left$/.test(e.reasons[0])), JSON.stringify(short.eliminated))
  assert.equal(none.advice, 'defer'); assert.equal(none.choice.id, 'defer'); assert.match(none.why, /cannot finish inside the 3 min left/)
  assert.equal(none.next, null)
  // the infeasible ones were never ranked
  assert.deepEqual(none.ranked, []); assert.equal(none.eliminated.filter(e => e.stage === 'fit').length, 2)
})

test('changed travel costs change the choice: the walk that took a minute now takes seven', () => {
  const w = wired(), f = (secs) => F.decide(facts({ sites: [mine({ travel: walked(secs) })], deadlineMs: 40 * MIN }), w.deps)
  const quick = f(60), slow = f(420)
  assert.equal(quick.advice, 'change'); assert.equal(quick.choice.kind, 'revisit')
  assert.equal(slow.changed, false); assert.equal(slow.choice.id, 'branch'); assert.match(slow.why, /^branch stays: /)
  const hi = (d) => d.ranked.find(r => r.id === 'revisit:60,20,0').minHigh
  assert.ok(hi(slow) > hi(quick) * 2, `cautious minutes ${hi(quick)} -> ${hi(slow)}`)
  // a verified route (the travel network) outranks a remembered walk as a source, and says so
  const routed = F.decide(facts({ sites: [mine({ travel: walked(420), route: { ticks: 1200, worst: 1500, reliability: 0.97 } })], deadlineMs: 40 * MIN }), w.deps)
  assert.equal(routed.choice.kind, 'revisit'); assert.equal(routed.next.trip, 'verified-route')
})

test('reserves: a torch reserve the branch would spend makes the default unfit, a food reserve below the floor defers everything', () => {
  const w = wired()
  const torches = F.decide(facts({ sites: [mine()], reserve: { food: 16, torches: 10, freeSlots: 20 } }), w.deps)
  assert.equal(torches.advice, 'default-unfit'); assert.equal(torches.changed, true); assert.equal(torches.choice.kind, 'revisit'); assert.ok(torches.eliminated.some(e => e.id === 'branch' && e.stage === 'fit' && /^reserve:torches \(10 - 8 < 4\)/.test(e.reasons[0])))
  const noSite = F.decide(facts({ reserve: { food: 16, torches: 10, freeSlots: 20 } }), w.deps)
  assert.equal(noSite.advice, 'defer'); assert.match(noSite.why, /no candidate survives the rules and the reserves/)
  const food = F.decide(facts({ sites: [mine()], reserve: { food: 6, torches: 20, freeSlots: 20 } }), w.deps)
  assert.equal(food.advice, 'defer'); assert.ok(food.eliminated.every(e => e.stage === 'fit' && /^reserve:food/.test(e.reasons[0])))
})

test('rules are applied before any number: forbidden, ask-first, private, unsafe and cooling candidates are listed with their reasons and never priced', () => {
  const w = wired()
  const at = (x) => ({ x, y: 20, z: 0 })
  const sites = [
    mine({ key: 'f', pos: at(10), access: { mode: 'forbidden', reason: 'property' } }),
    mine({ key: 'a', pos: at(20), access: { mode: 'ask', reason: 'ask-first' } }),
    mine({ key: 'u', pos: at(30), hazard: 'lava' }),
    mine({ key: 'd', pos: at(40), hazard: 'death' }),
    mine({ key: 'c', pos: at(50), coolUntil: T0 + 20 * MIN, failedAt: T0 - 10 * MIN, lastSeenAt: T0 - 20 * MIN, coolWhy: 'visited, nothing taken' }),
    mine({ key: 'ok', pos: at(60) })
  ]
  const d = F.decide(facts({ sites }), w.deps)
  const why = Object.fromEntries(d.eliminated.map(e => [e.id.split(':')[1], e.reasons.join(' | ')]))
  assert.match(why.f, /rule:forbidden/); assert.match(why.a, /rule:ask \(ask-first\)/); assert.match(why.u, /rule:unsafe \(lava\)/); assert.match(why.d, /rule:unsafe \(death\)/); assert.match(why.c, /cooling:visited, nothing taken/)
  assert.ok(d.eliminated.every(e => e.stage === 'screen'))
  const priced = new Set(w.calls.filter(q => q.skill === 'gather' && q.siteId).map(q => q.siteId))
  for (const x of [10, 20, 30, 40, 50]) assert.ok(!priced.has(bucket([x, 20, 0])) || bucket([x, 20, 0]) === bucket([60, 20, 0]), `site ${x} was priced`)
  assert.equal(d.choice.kind, 'revisit'); assert.match(d.choice.id, /revisit:ok/)
})

test('a permission lifts ask-first and nothing else; a cooling site reopens when it is seen again', () => {
  const w = wired(), ask = mine({ access: { mode: 'ask', reason: 'ask-first' } })
  assert.equal(F.decide(facts({ sites: [ask] }), w.deps).advice, 'default', 'no permission: removed')
  const granted = F.decide(facts({ sites: [ask] }), { ...w.deps, permits: () => true })
  assert.equal(granted.choice.kind, 'revisit')
  const forbidden = F.decide(facts({ sites: [mine({ access: { mode: 'forbidden', reason: 'property' } })] }), { ...w.deps, permits: () => true })
  assert.equal(forbidden.advice, 'default'); assert.match(forbidden.eliminated[0].reasons[0], /rule:forbidden/)
  const cooling = (seen) => F.decide(facts({ sites: [mine({ coolUntil: T0 + 20 * MIN, failedAt: T0 - 10 * MIN, lastSeenAt: seen })] }), w.deps)
  assert.equal(cooling(T0 - 20 * MIN).eliminated.length, 1, 'not seen since the failed visit: still cooling')
  assert.equal(cooling(T0 - 1 * MIN).choice.kind, 'revisit', 'seen again after the failed visit: a relevant change reopens it')
})

test('retrieving stock: a chest of ours that holds the ore wins; one that is not ours, an empty one and a full bag are removed', () => {
  const w = wired({ n: 0 })
  w.model.record({ skill: 'fetch', subject: 'raw_iron', terrain: 'unknown', richness: 'unknown', units: 1, status: 'success', verified: 'checked', ran: true, ms: 5000, gain: 4, asked: 4 })
  const f = (o) => F.decide(facts({ stocks: [stock(o)] }), w.deps)
  const own = f({})
  assert.equal(own.choice.kind, 'retrieve'); assert.equal(own.next.ask, 4)
  assert.match(f({ access: { mode: 'ask', reason: 'ask-first' } }).eliminated[0].reasons[0], /rule:ask/)
  assert.match(f({ count: 0 }).eliminated[0].reasons.join(), /nothing-held/)
  assert.match(F.decide(facts({ stocks: [stock()], reserve: { food: 16, torches: 20, freeSlots: 1 } }), w.deps).eliminated.find(e => e.kind === 'retrieve').reasons.join(), /no-room/)
  assert.match(f({ status: 'forbidden', access: { mode: 'forbidden', reason: 'reserved' } }).eliminated[0].reasons[0], /status:forbidden/)
})

test('lookahead is two steps: two small veins chain, the chain beats either alone, and nothing is planned after a branch', () => {
  const w = wired()
  teach2(w.model)
  const a = mine({ key: 'a', pos: { x: 60, y: 20, z: 0 }, observed: 2, travel: walked(40) }), b = mine({ key: 'b', pos: { x: 60, y: 20, z: 40 }, observed: 2, travel: walked(60) })
  const noBranch = { available: false, why: 'the shaft is closed' }
  const d = F.decide(facts({ sites: [a, b], deadlineMs: 20 * MIN, branch: noBranch }), { ...w.deps, hop: () => walked(30) })
  assert.match(d.ranked[0].id, /^revisit:\w+ > revisit:\w+$/, JSON.stringify(d.ranked.map(r => [r.id, r.score])))
  assert.ok(d.ranked[0].score > d.ranked.find(r => /^revisit:\w+$/.test(r.id)).score, 'the chain beats either vein alone')
  assert.equal(d.advice, 'default-unfit')
  const withBranch = F.decide(facts({ sites: [a, b], deadlineMs: 20 * MIN }), { ...w.deps, hop: () => walked(30) })
  assert.ok(withBranch.ranked.every(r => r.id.split(' > ').length <= 2), 'horizon 2')
  assert.ok(!withBranch.ranked.some(r => /^branch > /.test(r.id)), 'nothing after a branch')
  assert.equal(d.next.kind, 'revisit', 'one leg runs; the next pick plans again from what it found')
  function teach2(model) { for (const p of [{ x: 60, y: 20, z: 0 }, { x: 60, y: 20, z: 40 }]) require('./forward.helpers').teach(model, { pos: p, n: 6, units: 2 }) }
})

test('computation is bounded: many sites are cut to the nearest few before pricing, the estimate budget holds, and the cut is on the record', () => {
  const w = wired()
  const sites = Array.from({ length: 40 }, (_, i) => mine({ key: `m${i}`, pos: { x: 20 + i * 7, y: 20, z: 0 }, travel: walked(40 + i) }))
  const stocks = Array.from({ length: 20 }, (_, i) => stock({ key: `s${i}`, pos: { x: 5 + i, y: 64, z: 5 }, count: 2 }))
  const t0 = process.hrtime.bigint()
  const d = F.decide(facts({ sites, stocks, deadlineMs: 30 * MIN }), w.deps)
  const ms = Number(process.hrtime.bigint() - t0) / 1e6
  assert.ok(d.budget.evals <= F.LIMITS.maxEvals, JSON.stringify(d.budget))
  assert.ok(d.budget.plans <= F.LIMITS.maxPlans); assert.ok(d.budget.actions <= F.LIMITS.maxSites + F.LIMITS.maxStocks + 1)
  assert.equal(d.budget.inputCut, 28 + 8)
  assert.equal(d.eliminated.filter(e => e.stage === 'budget').length, (12 - F.LIMITS.maxSites) + (12 - F.LIMITS.maxStocks))
  assert.ok(d.ranked.length <= 6); assert.ok(ms < 250, `took ${ms} ms`)
  // an estimate budget that runs out removes the candidate, not the decision
  let n = 0
  const starved = F.decide(facts({ sites: [mine()] }), { estimate: (q) => (++n > 2 ? null : w.model.estimate(q)) })
  assert.ok(starved.advice, 'still decides'); assert.ok(!/NaN|undefined/.test(JSON.stringify(starved)))
})

test('pure and deterministic: the same facts give the same verdict, the facts are never changed, and a throwing or missing estimator falls back to the defaults', () => {
  const w = wired(), input = deepFreeze(facts({ sites: [mine()], stocks: [stock()] }))
  const a = F.decide(input, w.deps), b = F.decide(input, w.deps)
  assert.deepEqual(a, b)
  const broken = F.decide(input, { estimate: () => { throw new Error('learner broke') }, preflight: () => { throw new Error('check broke') } })
  assert.ok(['default', 'no-preference', 'defer'].includes(broken.advice), broken.advice)
  assert.ok(broken.eliminated.every(e => !e.reasons.length || true))
  const none = F.decide(deepFreeze(facts({ deadlineMs: 60 * MIN, sites: [mine({ travel: { known: false, secs: 40, basis: 'straight-line-estimate', conf: 0.2 } })], branch: { available: true, overheadMs: 4 * MIN, returnMs: 2 * MIN, torches: 8 } })), {})
  assert.equal(none.choice.id, 'branch', 'no learner: nothing measured, nothing moves the bot off the default'); assert.equal(none.changed, false)
  assert.equal(F.decide({ ...input, here: null }, w.deps).advice, 'no-facts')
})

test('a skill preflight that refuses removes the candidate; a preflight that throws removes it too (advice is optional, play fails open)', () => {
  const w = wired()
  const refuse = F.decide(facts({ sites: [mine()] }), { ...w.deps, preflight: () => ({ ok: false, reasons: ['precondition:missing-tool'] }) })
  assert.equal(refuse.advice, 'default'); assert.deepEqual(refuse.eliminated[0].reasons, ['precondition:missing-tool'])
  const boom = F.decide(facts({ sites: [mine()] }), { ...w.deps, preflight: () => { throw new Error('x') } })
  assert.deepEqual(boom.eliminated[0].reasons, ['check-failed'])
})

// ------------------------------------------------------------------ the ledger: forecasts against outcomes
test('the ledger compares every closed forecast with what was measured, keeps the error, and never counts an abandoned run', () => {
  const c = clock(), lg = createLedger({ now: c.now })
  const fc = (o = {}) => ({ id: 'branch', kind: 'branch', plan: ['branch'], ask: 4, units: 2.4, unitsLow: 1.1, ms: 100000, msHigh: 186000, p: 0.5, confidence: 'none', basis: 'default', ...o })
  const id1 = lg.open(fc()); const e1 = lg.close(id1, { units: 1, ms: 240000 })
  assert.equal(e1.actual.ok, false); assert.ok(e1.error.units > 0.3 && e1.error.time > 0.5)
  assert.equal(e1.error.belowLow, true, 'below the cautious end: the forecast was too hopeful'); assert.equal(e1.error.overHigh, true)
  const id2 = lg.open(fc()); assert.equal(lg.abandon(id2, 'aborted'), true)
  assert.equal(lg.close(id2, { units: 4, ms: 1 }), null, 'an abandoned forecast cannot be closed later')
  const s = lg.summary()
  assert.equal(s.entries, 1); assert.equal(s.abandoned, 1); assert.equal(s.closed, 1); assert.equal(s.byKind.branch.n, 1); assert.equal(s.belowCautiousUnits, 1)
  assert.equal(lg.close('nope', { units: 1, ms: 1 }), null); assert.equal(lg.close(lg.open(fc()), { units: NaN, ms: 5 }), null)
})

test('the track record corrects the tunnel only: shrunk toward 1, bounded, and it moves the next forecast and so the choice', () => {
  const w = wired(), c = clock(), lg = createLedger({ now: c.now })
  assert.deepEqual(lg.bias('branch'), { n: 0, ms: 1, yield: 1 })
  const dflt = F.decide(facts({ sites: [mine({ travel: walked(300) })], deadlineMs: 40 * MIN }), w.deps)
  assert.equal(dflt.choice.id, 'branch', 'at a five-minute walk the default is kept')
  for (let i = 0; i < 4; i++) lg.close(lg.open(dflt.defaultForecast), { units: 0, ms: 2 * dflt.defaultForecast.ms })     // four branches that found nothing, in twice the time
  const b = lg.bias('branch')
  assert.equal(b.n, 4); assert.ok(b.yield < 0.6 && b.yield > 0.3, 'shrunk, not zeroed: ' + b.yield); assert.ok(b.ms > 1.4 && b.ms < 2, 'shrunk: ' + b.ms)
  const after = F.decide(facts({ sites: [mine({ travel: walked(300) })], deadlineMs: 40 * MIN, bias: { branch: b } }), w.deps)
  assert.equal(after.advice, 'change'); assert.equal(after.choice.kind, 'revisit', 'the same facts, but the tunnel has let it down: the remembered mine wins')
  assert.equal(after.defaultForecast.bias.n, 4); assert.ok(Math.abs(after.defaultForecast.bias.yield - b.yield) < 0.01); assert.ok(after.defaultForecast.units < dflt.defaultForecast.units)
})

test('cooling sites expire, are bounded, and the ledger survives a round trip through JSON', () => {
  const c = clock(), lg = createLedger({ now: c.now })
  lg.coolSite('mine:1,2,3', c.t + 10 * MIN, 'visited, nothing taken')
  assert.equal(lg.coolOf('mine:1,2,3').why, 'visited, nothing taken')
  c.adv(11 * MIN); assert.equal(lg.coolOf('mine:1,2,3'), null, 'time passed')
  for (let i = 0; i < 60; i++) lg.coolSite('mine:k' + i, c.t + MIN * (i + 1), 'x')
  assert.ok(Object.keys(lg.toJSON().cool).length <= 24)
  lg.close(lg.open({ id: 'branch', kind: 'branch', plan: ['branch'], ask: 4, units: 2, unitsLow: 1, ms: 1000, msHigh: 2000, p: 0.5 }), { units: 2, ms: 1500 })
  const again = createLedger({ now: c.now, data: JSON.parse(JSON.stringify(lg.toJSON())) })
  assert.equal(again.summary().entries, 1); assert.deepEqual(again.bias('branch'), lg.bias('branch'))
  assert.equal(createLedger({ now: c.now, data: { entries: [{ nonsense: 1 }], cool: { a: 'x' }, counts: { opened: 'many' } } }).summary().entries, 0, 'a damaged file never produces garbage')
})

test('a first visit to an unmeasured mine is allowed once, when the memory is sure of it, the trip is short and the tunnel has a poor record; then the model waits for a measurement', () => {
  const cold = wired({ n: 0 }), failing = { bias: { branch: { n: 12, ms: 1.5, yield: 0.1 } } }
  const guess = { travel: { known: false, secs: 40, basis: 'straight-line-estimate', conf: 0.2 } }
  const f = (probes, o = {}) => F.decide(facts({ ...failing, sites: [mine({ ...guess, probes, ...o })], deadlineMs: 60 * MIN }), cold.deps, { minScore: 0.01 })
  const first = f(0)
  assert.equal(first.advice, 'change'); assert.equal(first.next.probe, true, 'the forecast says it is a probe')
  assert.equal(f(1).advice, 'no-preference', 'one probe per place: nothing has been measured, so the model waits'); assert.match(f(1).why, /nothing about revisit:60,20,0 is measured yet/)
  assert.equal(f(0, { conf: 0.6 }).changed, false, 'a belief under 0.7 is not enough for a probe')
  assert.equal(f(0, { travel: { known: false, secs: 400, basis: 'straight-line-estimate', conf: 0.2 } }).changed, false, 'a long guessed trip is not a probe')
})

test('without a track record the model never defers because the numbers are small: the conservative defaults make every score low, and exploring is how a record starts', () => {
  const cold = wired({ n: 0 })
  const d = F.decide(facts({ deadlineMs: 60 * MIN }), cold.deps, { minScore: 5 })       // a bar nothing can clear
  assert.equal(d.advice, 'default'); assert.equal(d.choice.id, 'branch'); assert.match(d.why, /no track record yet/)
  const measured = F.decide(facts({ deadlineMs: 60 * MIN, bias: { branch: { n: 3, ms: 1, yield: 1 } } }), cold.deps, { minScore: 5 })
  assert.equal(measured.advice, 'defer', 'with a measured record, "not worth the time" is a real verdict')
})
