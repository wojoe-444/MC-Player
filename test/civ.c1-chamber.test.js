// CIV-02 (issue #729): the C1 chamber fixture, planned and simulated only. No server, no bot, no network.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const C1 = require('../tools/offline/lib/c1-chamber')
const Fx = require('../tools/offline/lib/fixture')
const Cu = require('../tools/offline/curriculum')
const SN = require('../tools/offline/scenarios')
const Wd = require('../tools/offline/worlds')

const sc = C1.byName('c1-chamber')
const FLAT = Wd.LEGACY_WORLD, MEADOW = { id: 'dev-02', seed: 1500, terrain: 'meadow', set: 'dev' }
const L = sc.c1.layout

test('plans through the existing fixture system, deterministically, and passes the plan-only checks on flat and meadow worlds', () => {
  for (const w of [FLAT, MEADOW]) {
    const a = Fx.plan(sc, w), b = Fx.plan(C1.scenario(), w)
    assert.equal(a.fixtureHash, b.fixtureHash, 'same options, same fixture')
    assert.deepEqual(Fx.preCheck(a), { ok: true, problems: [] })
    assert.deepEqual(C1.check(a, sc), { ok: true, problems: [] }, w.id)
    assert.equal(sc.fits(w), null)
  }
  assert.notEqual(Fx.plan(C1.scenario({ stock: { oak_log: 10 } }), FLAT).fixtureHash, Fx.plan(sc, FLAT).fixtureHash, 'the stock is part of the fixture')
  assert.notEqual(Fx.plan(C1.scenario({ starting: [] }), FLAT).fixtureHash, Fx.plan(sc, FLAT).fixtureHash, 'so is the starting bag')
  assert.match(sc.fits({ id: 'h', terrain: 'hills' }), /hills/)
  assert.match(sc.fits({ id: 'acc-01', terrain: 'flat', set: 'acceptance' }), /acceptance/)
})

test('the stage: ladders from the room to the surface with a wall behind each, two beds, table, furnace, chests, and the expected marker counts', () => {
  const sim = Cu.simulate(sc.build())
  for (let y = L.shaft.y0; y <= SN.SURF; y++) assert.equal(sim.get(L.shaft.x, y, L.shaft.z), 'ladder')
  assert.equal(sim.get(L.shaft.x, SN.FEET, L.shaft.z), 'air', 'the shaft top is open')
  const exp = sc.expect().blocks
  assert.deepEqual(exp, { 'minecraft:ladder': SN.SURF - L.shaft.y0 + 1, 'minecraft:red_bed': 4, 'minecraft:chest': 4, 'minecraft:crafting_table': 1, 'minecraft:furnace': 1, 'minecraft:torch': L.torches.length })
  // the verify step the bed runs on the saved world reads these counts
  assert.equal(Fx.verify(Fx.plan(sc, FLAT), exp).ok, true)
  assert.equal(Fx.verify(Fx.plan(sc, FLAT), { ...exp, 'minecraft:chest': 3 }).ok, false)
  // everything stays inside the bot's work zone and the arena
  const [x0, , z0, x1, , z1] = L.box
  for (const [x, z] of [[x0, z0], [x1, z1], [x0, z1], [x1, z0]]) assert.ok(Math.hypot(x, z) < Fx.ZONE_R, `${x},${z}`)
})

test('the starting bag and the chest stock are separate ledgers; stock goes into chest slots by real stack size; bad stock is refused before anything runs', () => {
  assert.deepEqual(sc.items, [['bread', 8]])
  assert.deepEqual(sc.c1.stock, C1.DEFAULT_STOCK)
  const { cmds, plan } = C1.stockCmds(L, { ladder: 100, red_bed: 2 })
  assert.deepEqual(plan[0], [{ slot: 0, name: 'ladder', n: 64 }, { slot: 1, name: 'ladder', n: 36 }, { slot: 2, name: 'red_bed', n: 1 }, { slot: 3, name: 'red_bed', n: 1 }])
  assert.match(cmds[0], /^item replace block -20 41 17 container\.0 with minecraft:ladder 64$/)
  assert.throws(() => C1.scenario({ stock: { not_an_item: 1 } }), /unknown item/)
  assert.throws(() => C1.scenario({ stock: { red_bed: 82 } }), /does not fit/)
  assert.throws(() => C1.scenario({ stock: { oak_log: -1 } }), /whole number/)
  // no stock command touches the bag or a player: the harness fills only blocks
  assert.ok(sc.build().every(c => !/\bgive\b|@p|@a|@s/.test(c)))
})

test('a rebuild is a reset: containers emptied and dropped items removed before the room is aired and restocked', () => {
  const b = sc.build(), firstStage = b.findIndex(c => /ladder/.test(c))
  const resetIdx = b.map((c, i) => /^data merge block .* \{Items:\[\]\}$/.test(c) || /^kill @e\[type=minecraft:item/.test(c) ? i : -1).filter(i => i >= 0)
  assert.equal(resetIdx.length, 5, 'four chests emptied and one item sweep')
  assert.ok(resetIdx.every(i => i < firstStage))
  assert.deepEqual(Cu.simulate([...b, ...b]).delta, Cu.simulate(b).delta, 'building twice leaves the same blocks')
})

// ---- evidence from a finished run (synthetic ctx)
const probesWith = (left, delivered = {}) => {
  const out = {}
  for (const p of sc.probes()) {
    const m = /^c1\.(stock)\.(\d)\.(.+)$/.exec(p.id) || /^c1\.(delivered)\.(.+)$/.exec(p.id)
    if (!m) { out[p.id] = 'Test passed'; continue }                     // c1.infra.* (#730): the built blocks still stand
    if (m[1] === 'stock') { const name = m[3], n = +m[2] === 0 ? (left[name] ?? C1.DEFAULT_STOCK[name]) : 0; out[p.id] = n ? `Test passed, count: ${n}` : 'Test failed' }
    else out[p.id] = delivered[m[2]] ? `Test passed, count: ${delivered[m[2]]}` : 'Test failed'
  }
  return out
}
const room = [L.start[0], L.room.y0, L.start[2]], top = [L.shaft.x + 0.5, SN.FEET, L.shaft.z - 1.5]
const ctxOf = (samples, probes) => ({ samples, probes, deaths: 0, newPillars: [] })

test('retrieval needs both a chest that lost the item and a bag that gained it; starting items never count', () => {
  // the bot only ate and carried its own bread up: the chests are full, nothing was retrieved
  let ev = C1.evidence(sc, ctxOf([{ t: 1, pos: room, inv: { bread: 8 } }, { t: 60, pos: top, inv: { bread: 8 } }], probesWith({})))
  assert.equal(ev.totals.retrieved, 0); assert.equal(ev.totals.transported, 0)
  // bread taken from the chest shows as a bag gain above the starting 8
  ev = C1.evidence(sc, ctxOf([{ t: 1, pos: room, inv: { bread: 8 } }, { t: 30, pos: room, inv: { bread: 20, oak_log: 16 } }, { t: 60, pos: top, inv: { bread: 20, oak_log: 16 } }], probesWith({ bread: 20, oak_log: 48 })))
  assert.deepEqual([ev.retrieved.bread, ev.retrieved.oak_log, ev.transported.bread, ev.transported.oak_log], [12, 16, 12, 16])
  // the bag gained logs but the chest lost none: chopped, not retrieved
  ev = C1.evidence(sc, ctxOf([{ t: 30, pos: top, inv: { bread: 8, oak_log: 10 } }], probesWith({})))
  assert.equal(ev.retrieved.oak_log, 0)
  // the chest lost logs but the bag never held more: not proven retrieved by this bot
  ev = C1.evidence(sc, ctxOf([{ t: 30, pos: room, inv: { bread: 8 } }], probesWith({ oak_log: 0 })))
  assert.equal(ev.taken.oak_log, 64); assert.equal(ev.retrieved.oak_log, 0)
})

test('transport: retrieved stock seen on the surface or in the delivery chest; staying in the room is retrieval only', () => {
  let ev = C1.evidence(sc, ctxOf([{ t: 30, pos: room, inv: { bread: 8, torch: 16 } }], probesWith({ torch: 16 })))
  assert.equal(ev.retrieved.torch, 16); assert.equal(ev.transported.torch, 0)
  ev = C1.evidence(sc, ctxOf([{ t: 30, pos: room, inv: { bread: 8, torch: 16 } }, { t: 90, pos: room, inv: { bread: 8 } }], probesWith({ torch: 16 }, { torch: 16 })))
  assert.equal(ev.transported.torch, 16, 'delivered to the chest at the shaft top')
  const j = sc.judge(ctxOf([{ t: 30, pos: room, inv: { bread: 8, torch: 16 } }, { t: 90, pos: top, inv: { bread: 8, torch: 16 } }], probesWith({ torch: 16 })))
  assert.ok(j.every(c => c.ok), JSON.stringify(j))
})

test('unobserved is not zero: a missing or errored probe never counts as taken and fails the judge', () => {
  const probes = probesWith({ oak_log: 0 }); delete probes['c1.stock.0.oak_log']; probes['c1.stock.1.oak_log'] = 'error timeout'
  const ev = C1.evidence(sc, ctxOf([{ t: 30, pos: top, inv: { bread: 8, oak_log: 64 } }], probes))
  assert.equal(ev.left.oak_log, null); assert.equal(ev.taken.oak_log, null); assert.equal(ev.retrieved.oak_log, 0)
  assert.ok(ev.unobserved.includes('stock:oak_log'))
  const j = sc.judge(ctxOf([{ t: 30, pos: top, inv: { bread: 8, oak_log: 64 } }], probes))
  assert.equal(j.find(c => /observed/.test(c.id)).ok, false)
  assert.equal(C1.evidence(sc, ctxOf([], {})).totals.retrieved, 0, 'no probes and no samples prove nothing')
})

test('the bed selects C1 only by name, keeps the default suites and their version, and refuses unfit worlds', () => {
  const rest = (names) => Cu.select({ names })
  assert.equal(C1.select([], rest), SN.scenarios, 'no names: the very same default list')
  assert.deepEqual(C1.select(['c1-chamber'], rest).map(s => s.name), ['c1-chamber'])
  assert.deepEqual(C1.select(['pit-escape', 'c1-chamber'], rest).map(s => s.name), ['pit-escape', 'c1-chamber'])
  assert.ok(!SN.scenarios.some(C1.isC1) && !Cu.challenges.some(C1.isC1))
  assert.ok(SN.forOrder('chest-stock-restock').every(s => !C1.isC1(s)), 'the fixer never gets a stocked fixture')
  assert.equal(C1.versionFor(SN.scenarios, 'v0'), 'v0')
  assert.notEqual(C1.versionFor([sc], 'v0'), 'v0')
  assert.throws(() => C1.checkWorlds([sc], [{ id: 'h', terrain: 'hills' }]), /do not fit/)
  assert.doesNotThrow(() => C1.checkWorlds(SN.scenarios, [{ id: 'h', terrain: 'hills' }]))
})
