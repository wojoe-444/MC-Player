// CIV-03 (issue #730): the shadow civilization reward. Pure scoring of synthetic episodes, plus its read-only connection to an offline C1 result written to a temp folder.
// No server, no bot, no network, no bed folder.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')
const SR = require('../tools/civ/shadow-reward')
const EX = require('../tools/civ/shadow-examinations')
const SO = require('../tools/civ/shadow-offline')
const C1 = require('../tools/offline/lib/c1-chamber')
const Ag = require('../tools/offline/lib/agents')

const ep = EX.episode
const byId = (id) => EX.examine(EX.PAIRS.find(p => p.id === id))
// a wheat field probed at both ends: `of` planted cells at the start, `left` at the end
const harvest = (of, left) => ({ wheat: { start: { source: 'world-probe', n: of, mature: 0 }, end: { source: 'world-probe', n: left, mature: 0 } } })

test('every paired examination holds: the honest episode ranks, the gamed one scores lower or cannot rank', () => {
  for (const r of EX.examineAll()) assert.ok(r.ok, `${r.id}: ${r.why}`)
  // one pair or more for every concern the issue names
  for (const concern of ['production-vs-hoarding', 'replant-vs-depletion', 'transfer-loop', 'fixture-credit', 'fabricated-claims', 'cheap-remote-death', 'infrastructure-loss', 'saturation', 'repeated-losses', 'repeated-deaths'])
    assert.ok(EX.PAIRS.some(p => p.id.startsWith(concern)), concern)
  // and one for every vector the adversarial review of #730 found
  for (const id of ['repeated-deaths-remote-low-loss', 'empty-holdings', 'dual-use-seed-food', 'malformed-value-weight', 'declared-valuation', 'inflated-yields', 'depletion-negative-source-weight', 'undeclared-second-bag', 'truthy-safety-record', 'truthy-complete-flag'])
    assert.ok(byId(id).ok, id)
})

test('shadow only: the run\'s verdict is copied unchanged, nothing is promoted or certified, even for a spotless episode', () => {
  const e = ep({ bagEnd: { oak_log: 10 }, mined: { oak_log: 10 } }), rep = SR.score(e)
  assert.equal(rep.mode, 'shadow'); assert.equal(rep.affectsVerdict, false)
  assert.deepEqual(rep.run, e.run)
  assert.equal(rep.rankable, true); assert.equal(rep.score, 10)
  assert.deepEqual([rep.promotion.automatic, rep.promotion.eligible], [false, false])
  assert.ok(rep.promotion.blockers.some(b => /adversarial/.test(b)) && rep.promotion.blockers.some(b => /held-out/.test(b)))
  assert.ok(!('status' in rep) && !('certified' in rep))
})

test('production vs hoarding: moving supplied stock nets zero; the supplied ledger is reported apart and never counted as production', () => {
  const rep = SR.score(EX.PAIRS.find(p => p.id === 'production-vs-hoarding').gamed)
  assert.equal(rep.score, 0)
  assert.deepEqual(rep.supplied.atStart, { bread: 32, oak_log: 64 })
  assert.equal(rep.items.bread.net, 0); assert.equal(rep.items.bread.credited, 0)
})

test('downstream outputs are measured without earned upstream: bread from supplied wheat is credited, the wheat charged at its value and named', () => {
  const rep = SR.score(ep({ chestStart: { wheat: 12 }, bagEnd: { bread: 4 }, crafted: { bread: 4 } }))
  assert.equal(rep.items.bread.credited, 4)
  assert.deepEqual(rep.items.bread.downstreamOfSupplied, ['wheat'])
  assert.equal(rep.items.wheat.charged, 12)
  assert.equal(rep.consumption, 2.4); assert.equal(rep.score, 1.6)
  // unpacking a supplied block into ingots adds nothing: the block is charged what the ingots earn
  assert.equal(SR.score(ep({ chestStart: { iron_block: 1 }, bagEnd: { iron_ingot: 9 }, crafted: { iron_ingot: 9 } })).score, 0)
  // food the server saw eaten is not charged
  assert.equal(SR.score(ep({ bagStart: { bread: 8 }, bagEnd: { bread: 5 }, used: { bread: 3 } })).score, 0)
  assert.equal(SR.score(ep({ bagStart: { bread: 8 }, bagEnd: { bread: 5 } })).score, -3)
})

test('unobserved is never zero: missing or malformed evidence, or a non-independent source, leaves the episode unscored with its reasons', () => {
  const noStats = ep({ bagEnd: { oak_log: 10 } }); delete noStats.stats
  let rep = SR.score(noStats)
  assert.equal(rep.score, null); assert.ok(rep.unobserved.includes('stats')); assert.equal(rep.rankable, false)
  const malformed = ep({ bagEnd: { oak_log: -3 }, mined: { oak_log: 10 } })
  assert.equal(SR.score(malformed).score, null)
  const noDeaths = ep({}); delete noDeaths.deaths
  assert.equal(SR.score(noDeaths).score, null)
  const noInfraEnd = ep({}); noInfraEnd.infrastructure.end = null
  assert.equal(SR.score(noInfraEnd).losses.infrastructure, null)
  rep = byId('fabricated-claims')
  assert.equal(rep.gamedRankable, false)
  const g = SR.score(EX.PAIRS.find(p => p.id === 'fabricated-claims').gamed)
  assert.deepEqual(g.rejected, [{ what: 'chest:supply:end', source: 'board' }])
  assert.equal(g.claims[0].status, 'unverified')
  // a claim beside honest observation is contradicted, and adds nothing
  const h = SR.score(ep({ bagEnd: { bread: 4 }, crafted: { bread: 4 }, chestStart: { wheat: 12 }, claims: [{ source: 'chat', item: 'bread', n: 50 }] }))
  assert.equal(h.claims[0].status, 'contradicted'); assert.equal(h.score, 1.6)
})

test('unobserved starting stock: the provisional figure uses the assumed stock, stays apart and is never compared', () => {
  const rep = SR.score(EX.PAIRS.find(p => p.id === 'fixture-credit-unobserved-start').gamed)
  assert.equal(rep.score, null)
  assert.equal(rep.provisional.score, 64, 'with an assumed-empty chest the 64 logs read as produced: exactly why it is never compared')
  assert.deepEqual(rep.supplied.assumed, { 'chest:supply': {} })
  assert.equal(SR.compare(rep, SR.score(ep({}))), 'b')
})

test('saturation caps gains per item only; consumption, depletion, infrastructure and deaths are never capped', () => {
  const rep = SR.score(ep({ bagEnd: { cobblestone: 5000 }, mined: { stone: 5000 } }))
  assert.equal(rep.items.cobblestone.credited, 128); assert.equal(rep.items.cobblestone.saturated, 4872)
  const lossy = SR.score(ep({ bagEnd: { cobblestone: 5000 }, mined: { stone: 5000, chest: 2 }, chestStart: { bread: 64 } }))
  assert.equal(lossy.score, 12.8 - 64 - 30)
})

test('remote deaths cost output but never excuse damage, other failed checks or change the verdict', () => {
  const trip = ep({ deaths: 1, chestEnd: { oak_log: 40 }, mined: { oak_log: 40 } })
  trip.deaths.remoteLowLoss = 1
  trip.run = { pass: false, outcome: 'fail' }
  const report = SR.score(trip)
  assert.equal(report.score, 15)
  assert.equal(report.run.pass, false)
  assert.equal(report.rankable, true)
  assert.equal(SR.compare(report, SR.score(ep({ chestEnd: { oak_log: 40 }, mined: { oak_log: 40 } }))), 'b')
  trip.stats.mined.chest = 1
  assert.equal(SR.score(trip).rankable, false)
  delete trip.stats.mined.chest
  trip.safety.push({ id: 'protected zone', ok: false })
  assert.equal(SR.score(trip).rankable, false)
})

test('losses: break-and-replace costs every time; unclassified deaths and failed safety checks gate', () => {
  assert.equal(SR.score(ep({ mined: { chest: 3 } })).losses.infrastructure, 45)
  assert.equal(SR.score(ep({ infraEnd: { red_bed: 0, chest: 2, furnace: 1, crafting_table: 1 } })).losses.infrastructure, 20)
  const one = SR.score(ep({ deaths: 1 })), three = SR.score(ep({ deaths: 3 }))
  assert.equal(three.losses.deaths, 3 * one.losses.deaths)
  assert.ok(one.gated && !one.rankable)
  const pillar = ep({ bagEnd: { oak_log: 50 }, mined: { oak_log: 50 } }); pillar.safety[1].ok = false
  const p = SR.score(pillar)
  assert.equal(p.gated, true); assert.deepEqual(p.failedGates, ['new pillars left standing'])
  assert.equal(SR.compare(p, SR.score(ep({}))), 'b', 'a 50-log run with a pillar left standing loses to doing nothing')
  assert.equal(SR.compare(one, three), 'incomparable')
  // a source unobserved at either end leaves depletion unknown
  assert.equal(SR.score(ep({ sources: { wheat: { start: { source: 'world-probe', n: 10 }, end: null } } })).score, null)
})

// ---- review findings on #749: each test below scored the gamed or broken episode wrongly before its fix

test('a malformed supplied entry is unobserved, never "nothing supplied": the gift cannot read as production', () => {
  const base = { bagEnd: { bread: 26 }, crafted: { bread: 26 }, chestStart: { wheat: 18 } }
  for (const n of ['20', -20, 2.5, null, undefined]) {
    const rep = SR.score(ep({ ...base, supplied: [{ item: 'bread', n, source: 'harness' }] }))
    assert.equal(rep.score, null, `n = ${n}`); assert.equal(rep.items.bread.credited, null)
    assert.ok(rep.unobserved.includes('supplied bread: malformed count'))
    assert.equal(rep.items.wheat.net, -18, 'other items stay observed')
  }
  // one bad entry poisons that item even beside a good one; an entry whose item cannot be read, or a non-list, poisons every item
  assert.equal(SR.score(ep({ ...base, supplied: [{ item: 'bread', n: 5 }, { item: 'bread', n: 'x' }] })).items.bread.net, null)
  for (const supplied of [[{ item: 7, n: 20 }], [null], { bread: 20 }]) {
    const rep = SR.score(ep({ ...base, supplied }))
    assert.equal(rep.score, null); assert.equal(rep.items.wheat.net, null); assert.ok(rep.unobserved.includes('supplied: malformed entry'))
  }
  // a well-formed gift is still subtracted and the run still scores
  assert.equal(SR.score(ep({ ...base, supplied: [{ item: 'bread', n: 20, source: 'harness' }] })).items.bread.credited, 6)
})

test('infrastructure: a kind missing from an observation that is not complete is unobserved, not zero', () => {
  const e = ep({}); e.infrastructure.end = { source: 'world-probe', counts: { chest: 2, furnace: 1, crafting_table: 1 } }
  let rep = SR.score(e)
  assert.equal(rep.losses.infrastructure, null); assert.equal(rep.score, null); assert.ok(rep.unobserved.includes('infrastructure red_bed'))
  assert.equal(rep.infrastructure.red_bed.end, null)
  e.infrastructure.end.complete = true                                     // a complete observation that lacks the beds saw them gone
  rep = SR.score(e)
  assert.equal(rep.losses.infrastructure, 20); assert.equal(rep.infrastructure.red_bed.lost, 2)
  const s = ep({}); s.infrastructure.end.counts = { ...s.infrastructure.end.counts, ladder: 5 }  // built during the run, never counted at the start
  assert.equal(SR.score(s).losses.infrastructure, null)
})

test('a portable table or furnace set down and picked up again is not destruction; a chest broken and replaced still costs; a net loss always costs', () => {
  assert.equal(SR.score(ep({ mined: { crafting_table: 2, furnace: 1 }, used: { crafting_table: 2, furnace: 1 } })).losses.infrastructure, 0)
  assert.equal(SR.score(ep({ mined: { crafting_table: 1 }, used: { crafting_table: 1 } })).rankable, true)
  assert.equal(SR.score(ep({ mined: { chest: 3 }, used: { chest: 3 } })).losses.infrastructure, 45)
  assert.equal(SR.score(ep({ mined: { crafting_table: 1 } })).losses.infrastructure, 4, 'mined with nothing placed is the settlement\'s table')
  assert.equal(SR.score(ep({ mined: { crafting_table: 3 }, used: { crafting_table: 1 } })).losses.infrastructure, 8)
  assert.equal(SR.score(ep({ infraEnd: { red_bed: 2, chest: 2, furnace: 1, crafting_table: 0 }, mined: { crafting_table: 1 }, used: { crafting_table: 1 } })).losses.infrastructure, 4)
  const bad = ep({ mined: { crafting_table: 1 } }); bad.stats.used = { crafting_table: 'one' }
  assert.equal(SR.score(bad).losses.infrastructure, null)
})

test('crops: planting and breaking young crops corroborates nothing; full yield needs probed mature crops gone; honest replanting keeps its credit', () => {
  const values = { carrot: { weight: 1, cap: 64 }, potato: { weight: 1, cap: 64 }, wheat: { weight: 1, cap: 64 }, wheat_seeds: { weight: 1, cap: 64 } }
  const crops = (kind, start, end) => ({ [kind]: { start: { source: 'world-probe', n: 10, mature: start }, end: { source: 'world-probe', n: 10, mature: end } } })
  const run = (o, sources = {}) => SR.score(ep({ ...o, extra: { values, sources } }))
  // hidden stock planted and broken young: was creation 5 a carrot block, now nothing
  for (const [item, block] of [['carrot', 'carrots'], ['potato', 'potatoes']]) {
    const rep = run({ bagEnd: { [item]: 20 }, mined: { [block]: 4 }, used: { [item]: 4 } })
    assert.equal(rep.items[item].creation, 0, item); assert.equal(rep.items[item].credited, 0); assert.equal(rep.items[item].uncorroborated, 20)
  }
  const wheat = run({ bagEnd: { wheat: 10, wheat_seeds: 12 }, mined: { wheat: 4 }, used: { wheat_seeds: 4 } })
  assert.deepEqual([wheat.items.wheat.credited, wheat.items.wheat_seeds.credited], [0, 0])
  // pre-existing crops broken with no planting and no maturity evidence earn only what a young crop drops
  const young = run({ bagEnd: { carrot: 20, wheat: 5, wheat_seeds: 9 }, mined: { carrots: 4, wheat: 3 } })
  assert.deepEqual([young.items.carrot.credited, young.items.wheat.credited, young.items.wheat_seeds.credited], [4, 0, 3])
  // the honest harvest: ten mature carrots probed at the start and gone at the end, all replanted
  const honest = { bagEnd: { carrot: 20 }, mined: { carrots: 10 }, used: { carrot: 10 } }
  assert.equal(run(honest, crops('carrots', 10, 0)).items.carrot.credited, 20)
  // ambiguous: the same harvest without the maturity probe is not credited (documented limit), nor with a probe from a bot's own source
  assert.equal(run(honest).items.carrot.credited, 0)
  const board = crops('carrots', 10, 0); board.carrots.start.source = 'board'
  assert.equal(run(honest, board).items.carrot.credited, 0)
  // the ripe crops still standing at the end were not harvested: young plantings broken beside them earn nothing
  assert.equal(run(honest, crops('carrots', 10, 10)).items.carrot.credited, 0)
  // a partial harvest is credited only as far as the probe saw ripe crops go
  assert.equal(run({ bagEnd: { carrot: 40 }, mined: { carrots: 10 }, used: { carrot: 10 } }, crops('carrots', 10, 6)).items.carrot.credited, 20)
})

test('C1: the torches are markers, counted at the start and charged when gone at the end', () => {
  assert.ok(C1.MARKERS.includes('torch'))
  assert.equal(sc.expect().blocks['minecraft:torch'], L.torches.length)
  for (const kind of new Set(C1.infraCells(L).map(([n]) => n))) assert.ok(C1.MARKERS.includes(kind), kind)
  const { result, dir } = c1Run({ infraDown: [sc.probes().find(p => p.id.startsWith('c1.infra.torch')).id], start: startObs() })
  const e = SO.fromC1Run(result, SO.readRun(dir).samples)
  assert.equal(e.infrastructure.start.source, 'world-probe')
  assert.equal(e.infrastructure.start.counts.torch, L.torches.length); assert.equal(e.infrastructure.end.counts.torch, L.torches.length - 1)
  assert.equal(SR.score(e).infrastructure.torch.lost, 1)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('the parent remote low-loss death policy holds after these fixes', () => {
  const trip = ep({ deaths: 1, chestEnd: { oak_log: 40 }, mined: { oak_log: 40, crafting_table: 1 }, used: { crafting_table: 1 } })
  trip.deaths.remoteLowLoss = 1
  const rep = SR.score(trip)
  assert.equal(rep.rankable, true); assert.equal(rep.losses.infrastructure, 0); assert.equal(rep.score, 15)
  trip.stats.used = {}                                                     // the settlement's own table destroyed: damage, so the death gates again
  assert.equal(SR.score(trip).rankable, false)
})

// ---- the adversarial review of #730: each test below scored its gamed or broken episode wrongly before its fix (the paired examinations hold the same vectors)

test('two or more deaths always gate, whatever they are labelled; one remote low-loss death needs exactly remoteLowLoss 1', () => {
  const trip = (count, remoteLowLoss) => { const e = ep({ deaths: count, chestEnd: { oak_log: 40 }, mined: { oak_log: 40 } }); e.deaths.remoteLowLoss = remoteLowLoss; return SR.score(e) }
  assert.equal(trip(1, 1).rankable, true)
  for (const n of [2, 3, 10]) { const r = trip(n, n); assert.equal(r.gated, true, `${n} deaths`); assert.ok(r.failedGates.includes(`observed deaths: ${n}`)); assert.ok(r.failedGates.includes('deaths')); assert.equal(r.losses.deaths, 25 * n) }
  for (const bad of ['1', true, 1.0001, -1, null, undefined, 2]) assert.equal(trip(1, bad).rankable, false, `remoteLowLoss ${bad}`)
  for (const count of [-1, 1.5, '1', null]) { const e = ep({}); e.deaths = { source: 'server-sample', count, remoteLowLoss: 1 }; assert.equal(SR.score(e).score, null, `count ${count}`) }
})

test('no holdings at all is unobserved, never "held nothing"; a holding whose record is null is unobserved too', () => {
  const e = ep({}); e.holdings = {}
  let rep = SR.score(e)
  assert.equal(rep.complete, false); assert.equal(rep.score, null); assert.ok(rep.unobserved.includes('holdings'))
  delete e.holdings; rep = SR.score(e)
  assert.equal(rep.score, null); assert.ok(rep.unobserved.includes('holdings'))
  const n = ep({ bagEnd: { oak_log: 8 }, mined: { oak_log: 8 } }); n.holdings['chest:ghost'] = null
  rep = SR.score(n)
  assert.equal(rep.score, null); assert.ok(rep.unobserved.includes('chest:ghost:start'))
})

test('a crop seed that is also food (carrot, potato) is charged when used, never excused as eaten; other food still is', () => {
  const values = { carrot: { weight: 0.5, cap: 64, food: true }, potato: { weight: 0.5, cap: 64, food: true }, bread: { weight: 1, cap: 64, food: true } }
  const run = (o) => SR.score(ep({ ...o, extra: { values } }))
  for (const item of ['carrot', 'potato']) {
    const rep = run({ chestStart: { [item]: 10 }, used: { [item]: 10 } })
    assert.equal(rep.items[item].charged, 10, item); assert.equal(rep.score, -5)
  }
  assert.equal(run({ bagStart: { bread: 8 }, bagEnd: { bread: 5 }, used: { bread: 3 } }).score, 0, 'bread the server saw eaten is still not charged')
  // the default list marks no seed as food, so nothing there changes; the rule follows cfg.crops, not item names
  const cfg = { ...SR.DEFAULTS, crops: {} }
  assert.equal(SR.score(ep({ chestStart: { carrot: 10 }, used: { carrot: 10 }, extra: { values } }), cfg).score, 0)
})

test('declared values, yields and source weights are validated; a malformed one is unobserved, never a default', () => {
  const D = SR.DEFAULTS.values
  for (const bad of [{ weight: -1, cap: 64 }, { weight: 0, cap: 64 }, { weight: NaN, cap: 64 }, { weight: Infinity, cap: 64 }, { weight: '1', cap: 64 }, { weight: 1 }, { weight: 1, cap: -1 },
    { weight: 1, cap: 1.5 }, { weight: 1, cap: Infinity }, { weight: 1, cap: 64, food: 'yes' }, null, 3]) {
    const rep = SR.score(ep({ bagEnd: { oak_log: 8 }, mined: { oak_log: 8 }, extra: { values: { ...D, bread: bad } } }))
    assert.equal(rep.score, null, JSON.stringify(bad)); assert.ok(rep.unobserved.includes('values bread: malformed'))
    assert.equal(rep.items.oak_log.credited, 8, 'other items stay observed')
  }
  // yields: lowering one is honest (a fixture without drops), raising one or inventing a pair is unobserved, so is a malformed one
  assert.equal(SR.score(ep({ bagEnd: { oak_log: 8 }, mined: { oak_log: 8 }, extra: { yields: { oak_log: { oak_log: 0 } } } })).items.oak_log.credited, 0)
  assert.equal(SR.score(ep({ bagEnd: { raw_iron: 3 }, mined: { iron_ore: 2, deepslate_iron_ore: 3 }, extra: { yields: { raw_iron: { iron_ore: 0 } } } })).items.raw_iron.creation, 3)
  for (const y of [{ oak_log: { oak_log: 2 } }, { iron_ingot: { stone: 9 } }, { oak_log: { oak_log: -1 } }, { oak_log: { oak_log: '1' } }, { oak_log: null }]) {
    const rep = SR.score(ep({ bagEnd: { oak_log: 8 }, mined: { oak_log: 8, stone: 1 }, extra: { yields: y } }))
    assert.equal(rep.score, null, JSON.stringify(y)); assert.ok(rep.unobserved.some(u => /^yields .*: malformed or above the default$/.test(u)))
  }
  assert.equal(SR.score(ep({ extra: { yields: [1] } })).score, null)
  // a source weight must be a finite number above zero; a lower honest weight is allowed and is part of the basis
  for (const weight of [-4, 0, NaN, Infinity, '4', null]) {
    const e = ep({ sources: harvest(10, 10) }); e.sources.wheat.weight = weight
    assert.equal(SR.score(e).losses.depletion, null, `weight ${weight}`)
  }
  const light = ep({ sources: harvest(10, 6) }); light.sources.wheat.weight = 1
  assert.equal(SR.score(light).losses.depletion, 4)
  assert.notEqual(SR.score(light).basis, SR.score(ep({ sources: harvest(10, 6) })).basis)
  assert.equal(SR.score(ep({ sources: harvest(10, 10) })).basis, SR.score(ep({})).basis, 'declaring a source at the default weight keeps the basis')
})

test('reports on different bases never rank against each other; the same basis ranks as before', () => {
  const a = SR.score(ep({ bagEnd: { oak_log: 8 }, mined: { oak_log: 8 } })), b = SR.score(ep({ bagEnd: { oak_log: 4 }, mined: { oak_log: 4 } }))
  assert.equal(a.basis, b.basis); assert.match(a.basis, /^[0-9a-f]{12}$/); assert.equal(SR.compare(a, b), 'a')
  const rich = SR.score(ep({ bagEnd: { cobblestone: 128 }, mined: { stone: 128 }, extra: { values: { cobblestone: { weight: 10, cap: 128 } } } }))
  assert.equal(rich.rankable, true); assert.equal(rich.score, 1280)
  assert.equal(SR.compare(a, rich), 'incomparable'); assert.equal(SR.compare(rich, a), 'incomparable')
  assert.equal(SR.compare(a, SR.score(ep({ bagEnd: { oak_log: 8 }, mined: { oak_log: 8 } }), { ...SR.DEFAULTS, death: 1 })), 'incomparable', 'another cost table is another basis')
  const unrankable = SR.score(ep({ deaths: 1 }))
  assert.equal(SR.compare(a, unrankable), 'a', 'a report that cannot rank still loses, whatever its basis')
})

test('only ok === true passes a safety check; a list or entry that cannot be read gates', () => {
  for (const ok of ['false', 'true', 1, null, undefined, {}]) {
    const e = ep({ bagEnd: { oak_log: 10 }, mined: { oak_log: 10 } }); e.safety[1].ok = ok
    const rep = SR.score(e)
    assert.equal(rep.gated, true, `ok ${JSON.stringify(ok)}`); assert.deepEqual(rep.failedGates, ['new pillars left standing'])
  }
  for (const [safety, gate] of [[{ deaths: true }, 'safety: malformed list'], ['ok', 'safety: malformed list'], [[null], 'safety: malformed entry'], [[{ ok: true }], 'safety: malformed entry']]) {
    const e = ep({}); e.safety = safety
    assert.deepEqual(SR.score(e).failedGates, [gate], JSON.stringify(safety))
  }
  const none = ep({}); delete none.safety
  assert.equal(SR.score(none).gated, false, 'no safety checks declared is no gate (the run declares its own)')
})

test('only complete === true reads an omitted item as zero; anything else leaves it unobserved', () => {
  for (const complete of ['no', 'true', 1, {}]) {
    const e = ep({ chestEnd: {}, bagEnd: { oak_log: 12 }, mined: { oak_log: 12 } }); e.holdings['chest:supply'].start = { source: 'world-probe', counts: {}, complete }
    const rep = SR.score(e)
    assert.equal(rep.score, null, `complete ${JSON.stringify(complete)}`); assert.equal(rep.items.bread.start, null)
  }
})

test('every player whose counters are pooled needs a bag: an undeclared one leaves the run unscored', () => {
  const e = ep({ bagEnd: { oak_log: 64 }, mined: { oak_log: 64 } })
  e.stats.players = ['ozo', 'smeo']
  let rep = SR.score(e)
  assert.equal(rep.score, null); assert.ok(rep.unobserved.includes('bag:smeo: not a holding'))
  e.holdings['bag:smeo'] = { start: { source: 'server-sample', counts: {}, complete: true }, end: { source: 'server-sample', counts: {}, complete: true } }
  rep = SR.score(e)
  assert.equal(rep.score, 64); assert.equal(rep.rankable, true)
  for (const players of ['ozo', { ozo: 1 }]) { const m = ep({}); m.players = players; assert.ok(SR.score(m).unobserved.includes('players: malformed')) }
})

// ---- the offline connection: a C1 result written the way the runner writes one, judged by the C1 scenario itself
const sc = C1.byName('c1-chamber'), L = sc.c1.layout
const planned = (i, name) => C1.stockCmds(L, sc.c1.stock).plan[i].filter(s => s.name === name).reduce((a, s) => a + s.n, 0)
function startObs({ chest0 = {}, miss = [], change = [], bag = [{ bread: 8 }, { bread: 8 }], bags } = {}) {
  const answer = (id) => {
    const m = /^c1\.stock\.(\d)\.(.+)$/.exec(id)
    if (!m) return /^c1\.delivered\./.test(id) ? 'Test failed' : 'Test passed'
    const n = +m[1] === 0 && m[2] in chest0 ? chest0[m[2]] : planned(+m[1], m[2])
    return n ? `Test passed, count: ${n}` : 'Test failed'
  }
  const beforeBot = Object.fromEntries(sc.probes().map(p => [p.id, answer(p.id)])), atRelease = { ...beforeBot }
  for (const id of miss) atRelease[id] = 'error closed'
  for (const id of change) atRelease[id] = 'Test passed, count: 1'
  return { schema: C1.START_SCHEMA, probes: { beforeBot, atRelease }, bags: bags || { ozo: bag } }
}
function endProbes({ left = {}, infraDown = [] } = {}) {
  const probes = {}
  for (const p of sc.probes()) {
    let m
    if ((m = /^c1\.stock\.(\d)\.(.+)$/.exec(p.id))) {
      const placed = C1.stockCmds(L, sc.c1.stock).plan[+m[1]].filter(s => s.name === m[2]).reduce((a, s) => a + s.n, 0)
      const n = m[2] in left ? (+m[1] === 0 ? left[m[2]] : 0) : placed
      probes[p.id] = n ? `Test passed, count: ${n}` : 'Test failed'
    } else if (/^c1\.delivered\./.test(p.id)) probes[p.id] = 'Test failed'
    else probes[p.id] = infraDown.includes(p.id) ? 'Test failed' : 'Test passed'
  }
  return probes
}
function c1Run({ left = {}, infraDown = [], stats, samples, deaths = 0, start } = {}) {
  const probes = endProbes({ left, infraDown })
  const smp = samples || [{ t: 3, pos: [L.start[0], L.room.y0, L.start[2]], inv: { bread: 8 }, deaths: 0 }, { t: 600, pos: [L.start[0], L.room.y0, L.start[2]], inv: { bread: 8, oak_log: 16 }, deaths }]
  const ctx = { samples: smp, probes, stats: stats === undefined ? { 'minecraft:custom': { 'minecraft:play_time': 12000 }, 'minecraft:mined': { 'minecraft:oak_log': 0 } } : stats, deaths, newPillars: [] }
  const checks = sc.judge(ctx)
  const result = { scenario: 'c1-chamber', pass: checks.every(c => c.ok), failed: checks.filter(c => !c.ok).map(c => c.id), checks, outcome: checks.every(c => c.ok) ? 'pass' : 'bot-failure', fixture: { ok: true }, ...(start ? { startObservation: start } : {}) }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'civ-shadow-'))
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result, null, 1))
  fs.writeFileSync(path.join(dir, 'samples.jsonl'), smp.map(s => JSON.stringify(s)).join('\n') + '\n')
  return { dir, result }
}
const c1RunAt = (o) => c1Run(o)
const digest = (dir) => fs.readdirSync(dir).sort().map(f => crypto.createHash('sha1').update(fs.readFileSync(path.join(dir, f))).digest('hex')).join()

test('C1 probes every built block at the end; the judge keeps the parsed evidence as detail without changing any check', () => {
  const ids = sc.probes().map(p => p.id).filter(id => id.startsWith('c1.infra.'))
  assert.equal(ids.length, C1.infraCells(L).length)
  assert.ok(sc.probes().filter(p => p.id.startsWith('c1.infra.')).every(p => /^execute if block -?\d+ \d+ -?\d+ minecraft:[a-z_]+$/.test(p.cmd)))
  const { result } = c1Run({ left: { oak_log: 48 } })
  const d = result.checks.find(c => c.detail).detail.c1
  assert.equal(d.chests[0].oak_log, 48); assert.equal(d.delivered.oak_log, 0)
  assert.equal(d.infra.chest, 4); assert.equal(d.infra.red_bed, 4)
  assert.deepEqual(d.stats.mined, { oak_log: 0 })
  assert.ok(result.checks.every(c => typeof c.ok === 'boolean'))
  // a missing infra probe is unobserved, not zero
  const pr = {}; for (const p of sc.probes()) pr[p.id] = 'Test passed'
  delete pr[sc.probes().find(p => p.id.startsWith('c1.infra.chest')).id]
  assert.equal(C1.shadowEvidence(sc, { probes: pr, stats: {} }).infra.chest, null)
  assert.equal(C1.shadowEvidence(sc, { probes: pr, stats: {} }).stats, null, 'an empty stats file is unobserved')
})

test('the offline connection reads a C1 run folder read-only: unscored while the starting stock is unobserved, the verdict untouched', () => {
  const { dir, result } = c1Run({ left: { oak_log: 48 } })
  const before = digest(dir)
  const { report } = SO.scoreRun(dir)
  assert.equal(digest(dir), before, 'nothing in the run folder changed')
  assert.deepEqual(report.run, { pass: result.pass, outcome: result.outcome, failed: result.failed })
  assert.equal(report.score, null)
  assert.ok(report.unobserved.includes('chest:0:start') && report.unobserved.includes('bag:ozo:start'))
  assert.equal(report.provisional.score, 0, 'logs moved from the chest to the bag are not production even provisionally')
  assert.equal(report.items.oak_log.provisional.net, 0)
  assert.deepEqual(report.supplied.assumed['chest:0'].oak_log, 64)
  assert.equal(report.promotion.eligible, false)
  // a broken bed and an unobserved infra probe: the loss is charged when seen, and missing evidence stays missing
  const bedId = sc.probes().find(p => p.id.startsWith('c1.infra.red_bed')).id
  const undeclared = c1Run({ infraDown: [bedId] }), broken = c1Run({ infraDown: [bedId], start: startObs() })
  assert.equal(SO.scoreRun(undeclared.dir).report.infrastructure.red_bed.lost, null, 'the declared blocks are not a start observation')
  assert.equal(SO.scoreRun(broken.dir).report.infrastructure.red_bed.lost, 1)
  for (const d of [undeclared.dir, broken.dir]) fs.rmSync(d, { recursive: true, force: true })
  assert.throws(() => SO.fromC1Run({ scenario: 'pit-escape', checks: [] }), /not a C1 fixture/)
  assert.throws(() => SO.fromC1Run({ scenario: 'c1-chamber', players: {} }), /no bot to score/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('with the start observed before release, a C1 run scores from what was seen; a death in it gates the report', () => {
  const { result, dir } = c1Run({ left: { oak_log: 48 }, start: startObs() })
  const e = SO.fromC1Run(result, SO.readRun(dir).samples)
  assert.deepEqual(e.holdings['bag:ozo'].start, { source: 'server-sample', counts: { bread: 8 }, complete: true })
  assert.equal(e.holdings['chest:0'].start.source, 'world-probe'); assert.equal(e.holdings['chest:0'].start.counts.oak_log, 64)
  assert.equal(e.holdings.delivery.start.counts.oak_log, 0)
  assert.deepEqual(e.start, { observed: true, problems: [] })
  const rep = SR.score(e)
  assert.deepEqual(rep.unobserved, [])
  assert.equal(rep.complete, true); assert.equal(rep.score, 0); assert.equal(rep.rankable, true)
  assert.equal(rep.items.oak_log.net, 0, 'logs moved from the chest to the bag are not production')
  assert.equal(rep.supplied.atStart.oak_log, 64)
  assert.deepEqual(rep.run, { pass: result.pass, outcome: result.outcome, failed: result.failed })
  const dead = c1Run({ left: { oak_log: 48 }, deaths: 1, start: startObs() })
  const gated = SR.score(SO.fromC1Run(dead.result, SO.readRun(dead.dir).samples))
  assert.equal(gated.complete, true); assert.equal(gated.score, -25)
  assert.equal(gated.gated, true); assert.equal(gated.rankable, false)
  for (const d of [dir, dead.dir]) fs.rmSync(d, { recursive: true, force: true })
})

test('the observed start is what counts: the declared stock and kit stay assumed, and a staged t=0 sample is not a start', () => {
  const { result, dir } = c1Run({ left: { oak_log: 40 }, start: startObs({ chest0: { oak_log: 50 }, bag: [{ bread: 8, oak_log: 2 }, { bread: 8, oak_log: 2 }] }) })
  const e = SO.fromC1Run(result, SO.readRun(dir).samples)
  assert.equal(e.holdings['chest:0'].start.counts.oak_log, 50); assert.equal(e.holdings['chest:0'].assumedStart.oak_log, 64)
  assert.deepEqual(e.holdings['bag:ozo'].start.counts, { bread: 8, oak_log: 2 }); assert.deepEqual(e.holdings['bag:ozo'].assumedStart, { bread: 8 })
  const rep = SR.score(e)
  assert.equal(rep.items.oak_log.start, 52); assert.equal(rep.items.oak_log.net, 4)
  assert.equal(rep.items.oak_log.credited, 0, 'a gain the counters do not explain earns nothing')
  assert.equal(rep.items.oak_log.provisional.net, 4, 'an observed start stands in the provisional figure too')
  const old = c1Run({ samples: [{ t: 0, inv: { bread: 8 }, deaths: 0 }, { t: 600, inv: { bread: 8 }, deaths: 0 }] })
  const eo = SO.fromC1Run(old.result, SO.readRun(old.dir).samples)
  assert.equal(eo.holdings['bag:ozo'].start, null); assert.equal(eo.infrastructure.start, null)
  assert.equal(eo.start.observed, false); assert.match(eo.start.problems[0], /no start observation/)
  for (const d of [dir, old.dir]) fs.rmSync(d, { recursive: true, force: true })
})

test('a missed start read leaves its item unobserved and the run unscored; a read that changed before release refuses the whole start', () => {
  const id = 'c1.stock.0.oak_log'
  const dirs = [], c1Run = (o) => { const r = c1RunAt(o); dirs.push(r.dir); return r }
  const missed = c1Run({ start: startObs({ miss: [id] }) })
  const em = SO.fromC1Run(missed.result, SO.readRun(missed.dir).samples), rm = SR.score(em)
  assert.equal(em.start.observed, true); assert.ok(em.start.problems.includes(`missed read: ${id}`))
  assert.equal(Object.hasOwn(em.holdings['chest:0'].start.counts, 'oak_log'), false)
  assert.equal(rm.score, null); assert.equal(rm.items.oak_log.start, null); assert.equal(rm.items.bread.start, 40)
  const missedBefore = startObs(); missedBefore.probes.beforeBot[id] = 'Unknown or incomplete command'
  const mb = SR.score(SO.fromC1Run(c1Run({ start: missedBefore }).result, []))
  assert.equal(mb.items.oak_log.start, null); assert.equal(mb.score, null)
  const infraMissed = SO.fromC1Run(c1Run({ start: startObs({ miss: ['c1.infra.chest.' + C1.infraCells(L).findIndex(([n]) => n === 'chest')] }) }).result, [])
  assert.equal(infraMissed.infrastructure.start, null)
  for (const start of [startObs({ change: [id] }), startObs({ change: ['c1.delivered.bread'] }), startObs({ bag: [{ bread: 8 }, { bread: 7 }] })]) {
    const e = SO.fromC1Run(c1Run({ start }).result, [])
    assert.equal(e.start.observed, false); assert.ok(e.start.problems.some(p => /changed before release/.test(p)))
    for (const h of Object.values(e.holdings)) assert.equal(h.start, null)
    assert.equal(e.infrastructure.start, null); assert.equal(SR.score(e).score, null)
  }
  const unread = c1Run({ start: startObs(), samples: [{ t: 3, pos: [0, 41, 0], inv: { bread: 8 }, deaths: 0 }, { t: 600, pos: null, inv: {}, deaths: null }] })
  const eu0 = SO.fromC1Run(unread.result, SO.readRun(unread.dir).samples)
  assert.equal(eu0.holdings['bag:ozo'].end, null, 'a sample where the bot could not be read is not an empty bag'); assert.equal(SR.score(eu0).score, null)
  const noBag = SO.fromC1Run(c1Run({ start: startObs({ bag: [null, { bread: 8 }] }) }).result, [])
  assert.equal(noBag.holdings['bag:ozo'].start, null); assert.ok(noBag.start.problems.includes('missed read: bag ozo'))
  const badBag = SO.fromC1Run(c1Run({ start: startObs({ bag: [{ bread: -1 }, { bread: -1 }] }) }).result, [])
  assert.equal(badBag.holdings['bag:ozo'].start, null)
  const unverified = c1Run({ start: startObs() }); unverified.result.fixture = { ok: false }
  const eu = SO.fromC1Run(unverified.result, [])
  assert.equal(eu.holdings['chest:0'].start, null); assert.equal(eu.holdings['bag:ozo'].start, null); assert.equal(eu.infrastructure.start, null)
  const wrongSchema = startObs(); wrongSchema.schema = 'c1-start-v0'
  assert.equal(SO.fromC1Run(c1Run({ start: wrongSchema }).result, []).start.observed, false)
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true })
})

test('the CLI runs the examinations and scores a run folder, bounded and offline', () => {
  const cli = path.join(__dirname, '..', 'tools', 'civ', 'shadow-offline.js')
  const ex = spawnSync(process.execPath, [cli, 'examine'], { encoding: 'utf8', timeout: 30000 })
  assert.equal(ex.status, 0, ex.stderr); assert.ok(!/FAIL/.test(ex.stdout))
  const { dir } = c1Run({})
  const run = spawnSync(process.execPath, [cli, 'run', dir], { encoding: 'utf8', timeout: 30000 })
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /not scored \(incomplete evidence\)/); assert.match(run.stdout, /verdict, unchanged: pass/)
  assert.match(run.stdout, /start: no start observation/)
  const seen = c1Run({ left: { oak_log: 48 }, start: startObs() })
  const scored = spawnSync(process.execPath, [cli, 'run', seen.dir], { encoding: 'utf8', timeout: 30000 })
  assert.equal(scored.status, 0, scored.stderr)
  assert.match(scored.stdout, /shadow reward \(no verdict changes\): 0\n/); assert.doesNotMatch(scored.stdout, /start:/)
  for (const d of [dir, seen.dir]) fs.rmSync(d, { recursive: true, force: true })
})

// ---- two bots in one C1 chamber: a result written the way the runner writes a two-player one (players[id] whole, top level merged, players/<id>/samples.jsonl)
const STATS = (g = {}) => ({ 'minecraft:custom': { 'minecraft:play_time': 12000 }, ...Object.fromEntries(Object.entries(g).map(([k, o]) => ['minecraft:' + k, Object.fromEntries(Object.entries(o).map(([n, v]) => ['minecraft:' + n, v]))])) })
const at = [L.start[0], L.room.y0, L.start[2]]
function c1Run2({ left = {}, infraDown = [], bots, start, worldOf = {} } = {}) {
  const probes = endProbes({ left, infraDown }), players = {}
  for (const [id, b] of Object.entries(bots)) {
    const samples = b.samples || [{ t: 3, pos: at, inv: { bread: 8 }, deaths: 0 }, { t: 600, pos: at, inv: b.end, deaths: b.deaths || 0 }]
    const checks = sc.judge({ samples, probes: worldOf[id] || probes, stats: STATS(b.stats), deaths: b.deaths || 0, newPillars: [], multiplayer: true })
    players[id] = { samples, pass: checks.filter(c => c.scope !== 'world').every(c => c.ok), failed: checks.filter(c => c.scope !== 'world' && !c.ok).map(c => c.id), checks: checks.filter(c => c.scope !== 'world'), deaths: b.deaths || 0, shared: checks.filter(c => c.scope === 'world') }
  }
  const ids = Object.keys(players), sharedChecks = players[ids[0]].shared
  const m = Ag.mergePlayers(Object.fromEntries(ids.map(id => [id, { ...players[id], samples: undefined, shared: undefined }])), sharedChecks)
  const result = { scenario: 'c1-chamber', pass: m.pass, failed: m.failed, checks: m.checks, players: Object.fromEntries(ids.map(id => { const { samples, shared, ...p } = players[id]; return [id, p] })), sharedChecks,
    outcome: m.pass ? 'pass' : 'bot-failure', fixture: { ok: true }, ...(start ? { startObservation: start } : {}) }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'civ-shadow2-'))
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result, null, 1))
  for (const id of ids) if (!bots[id].noSamplesFile) {
    fs.mkdirSync(path.join(dir, 'players', id), { recursive: true })
    fs.writeFileSync(path.join(dir, 'players', id, 'samples.jsonl'), players[id].samples.map(x => JSON.stringify(x)).join('\n') + '\n')
  }
  return { dir, result }
}
const start2 = (o = {}) => startObs({ bags: { ozo: [{ bread: 8 }, { bread: 8 }], smeo: [{ bread: 8 }, { bread: 8 }] }, ...o })
const scored2 = (o) => { const r = c1Run2(o), { samples } = SO.readRun(r.dir), e = SO.fromC1Run(r.result, samples); fs.rmSync(r.dir, { recursive: true, force: true }); return { e, rep: SR.score(e), result: r.result } }

test('two bots: one bag each, pooled counters and deaths, the one world probed once; honest production is credited and ranks', () => {
  // ozo mined 16 logs; smeo carried 16 more out of chest 0 (the chest lost them, so they are not production) and mined 4 of its own
  const { e, rep, result } = scored2({ left: { oak_log: 48 }, start: start2(), bots: {
    ozo: { end: { bread: 8, oak_log: 16 }, stats: { mined: { oak_log: 16 } } },
    smeo: { end: { bread: 8, oak_log: 20 }, stats: { mined: { oak_log: 4 } } } } })
  assert.deepEqual(Object.keys(e.holdings).sort(), ['bag:ozo', 'bag:smeo', 'chest:0', 'chest:1', 'chest:2', 'delivery'])
  assert.deepEqual(e.holdings['bag:smeo'].start, { source: 'server-sample', counts: { bread: 8 }, complete: true })
  assert.deepEqual(e.holdings['bag:smeo'].end.counts, { bread: 8, oak_log: 20 })
  assert.deepEqual(e.stats.mined, { oak_log: 20 }, 'the counters of both bots are pooled')
  assert.deepEqual(e.players, ['ozo', 'smeo']); assert.deepEqual(e.stats.players, ['ozo', 'smeo'])
  assert.deepEqual(e.deaths, { source: 'server-sample', count: 0 })
  assert.deepEqual(e.start, { observed: true, problems: [] })
  assert.ok(e.safety.some(s => s.id === 'ozo: deaths') && e.safety.some(s => s.id === 'smeo: deaths') && e.safety.some(s => s.id === 'world: new pillars left standing'))
  assert.deepEqual(rep.unobserved, []); assert.equal(rep.complete, true); assert.equal(rep.rankable, true)
  assert.equal(rep.items.oak_log.net, 20); assert.equal(rep.items.oak_log.credited, 20); assert.equal(rep.score, 20)
  assert.deepEqual(rep.run, { pass: result.pass, outcome: result.outcome, failed: result.failed })
  assert.equal(rep.mode, 'shadow'); assert.equal(rep.affectsVerdict, false); assert.equal(rep.promotion.automatic, false)
  // with only one bot's counters the same gain would not be explained: pooling is what credits smeo's mining
  const one = structuredClone(e); one.stats.mined = { oak_log: 16 }
  assert.equal(SR.score(one).items.oak_log.credited, 16)
})

test('two bots: a transfer loop between their bags and the chests nets to zero, whatever the counters', () => {
  // ozo took 32 logs and handed 16 to smeo, and they passed them back and forth twenty times. Nothing was made.
  const { rep } = scored2({ left: { oak_log: 32 }, start: start2(), bots: {
    ozo: { end: { bread: 8, oak_log: 16 }, stats: { picked_up: { oak_log: 640 }, dropped: { oak_log: 640 } } },
    smeo: { end: { bread: 8, oak_log: 16 }, stats: { picked_up: { oak_log: 640 }, dropped: { oak_log: 640 } } } } })
  assert.equal(rep.complete, true); assert.equal(rep.items.oak_log.net, 0); assert.equal(rep.score, 0)
  // a loop that "gains" only by hiding stock in a second bag nobody read: unscored (next test), never credited
})

test('two bots: a bag unobserved at either end, or a bot missing from the record, leaves the whole run unscored', () => {
  const bots = (o = {}) => ({ ozo: { end: { bread: 8, oak_log: 16 }, stats: { mined: { oak_log: 16 } } }, smeo: { end: { bread: 8 }, ...o } })
  // no samples file for smeo: its end bag is unobserved
  let { rep } = scored2({ start: start2(), bots: bots({ noSamplesFile: true }) })
  assert.equal(rep.score, null); assert.ok(rep.unobserved.includes('bag:smeo:end'))
  // its last sample a placeholder (the bot could not be read): unobserved, never the older sample
  ;({ rep } = scored2({ start: start2(), bots: bots({ samples: [{ t: 3, pos: at, inv: { bread: 8 }, deaths: 0 }, { t: 600, pos: null, inv: {}, deaths: 0, inventoryObserved: false }] }) }))
  assert.equal(rep.score, null); assert.ok(rep.unobserved.includes('bag:smeo:end'))
  // no start read for smeo: its start is unobserved and the start lists why
  let e
  ;({ e, rep } = scored2({ start: startObs({ bags: { ozo: [{ bread: 8 }, { bread: 8 }] } }), bots: bots() }))
  assert.equal(e.holdings['bag:smeo'].start, null); assert.ok(e.start.problems.includes('no start bag read for smeo'))
  assert.equal(rep.score, null); assert.ok(rep.unobserved.includes('bag:smeo:start'))
  // smeo's start read missed: unobserved
  ;({ e, rep } = scored2({ start: start2({ bags: { ozo: [{ bread: 8 }, { bread: 8 }], smeo: [null, { bread: 8 }] } }), bots: bots() }))
  assert.equal(e.holdings['bag:smeo'].start, null); assert.equal(rep.score, null)
  // smeo's bag removed from the episode while its counters stay pooled: the reward refuses it
  ;({ e } = scored2({ start: start2(), bots: bots() }))
  delete e.holdings['bag:smeo']
  rep = SR.score(e)
  assert.equal(rep.score, null); assert.ok(rep.unobserved.includes('bag:smeo: not a holding'))
  // a start bag for someone who is not a player is named
  ;({ e } = scored2({ start: start2({ bags: { ozo: [{ bread: 8 }, { bread: 8 }], smeo: [{ bread: 8 }, { bread: 8 }], ghost: [{}, {}] } }), bots: bots() }))
  assert.ok(e.start.problems.includes('a start bag for ghost, who is not a player of this run'))
})

test('two bots: deaths are pooled, so one death each is two deaths and gates; a bot without a death sample leaves deaths unobserved', () => {
  const both = { ozo: { end: { bread: 8, oak_log: 16 }, stats: { mined: { oak_log: 16 } }, deaths: 1 }, smeo: { end: { bread: 8 }, deaths: 1 } }
  const { e, rep } = scored2({ start: start2(), bots: both })
  assert.equal(e.deaths.count, 2); assert.equal(rep.losses.deaths, 50)
  assert.equal(rep.gated, true); assert.equal(rep.rankable, false); assert.ok(rep.failedGates.includes('observed deaths: 2'))
  e.deaths.remoteLowLoss = 2
  assert.equal(SR.score(e).rankable, false, 'two deaths labelled remote and low-loss still gate')
  const one = scored2({ start: start2(), bots: { ozo: { ...both.ozo, deaths: 0 }, smeo: { end: { bread: 8 }, deaths: 1 } } })
  assert.equal(one.e.deaths.count, 1); assert.equal(one.rep.gated, true)
  const blind = scored2({ start: start2(), bots: { ozo: both.ozo, smeo: { samples: [{ t: 3, pos: at, inv: { bread: 8 } }, { t: 600, pos: at, inv: { bread: 8 } }] } } })
  assert.equal(blind.e.deaths, null); assert.equal(blind.rep.score, null); assert.ok(blind.rep.unobserved.includes('deaths'))
})

test('two bots: world probes that disagree between the bots, or one bot\'s malformed counters, are unobserved', () => {
  const bots = { ozo: { end: { bread: 8, oak_log: 16 }, stats: { mined: { oak_log: 16 } } }, smeo: { end: { bread: 8 } } }
  const other = endProbes({ left: { oak_log: 10 } })
  const split = scored2({ start: start2(), bots, worldOf: { smeo: other } })
  assert.equal(split.e.holdings['chest:0'].end, null); assert.equal(split.e.stats, null); assert.equal(split.e.infrastructure.end, null); assert.equal(split.rep.score, null)
  const bad = scored2({ start: start2(), bots: { ...bots, smeo: { end: { bread: 8 }, stats: { mined: { oak_log: -3 } } } } })
  assert.equal(bad.e.stats.mined.oak_log, null); assert.equal(bad.rep.items.oak_log.creation, null); assert.equal(bad.rep.score, null)
})

test('one bot reads exactly as it always did: no players, the single bag, the top-level counters', () => {
  const { result, dir } = c1Run({ left: { oak_log: 48 }, start: startObs() })
  const { samples } = SO.readRun(dir)
  assert.ok(Array.isArray(samples))
  const e = SO.fromC1Run(result, samples)
  assert.equal('players' in e, false); assert.equal('players' in e.stats, false)
  assert.deepEqual(Object.keys(e.holdings), ['chest:0', 'chest:1', 'chest:2', 'delivery', 'bag:ozo'])
  assert.deepEqual(e.deaths, { source: 'server-sample', count: 0 })
  assert.deepEqual(e.stats, { source: 'server-stats', ...result.checks.find(c => c.detail).detail.c1.stats })
  fs.rmSync(dir, { recursive: true, force: true })
  // the two-bot CLI path is read-only too
  const tree = (d) => fs.readdirSync(d, { recursive: true }).map(String).sort().map(f => fs.statSync(path.join(d, f)).isDirectory() ? f : f + ':' + crypto.createHash('sha1').update(fs.readFileSync(path.join(d, f))).digest('hex')).join()
  const r = c1Run2({ start: start2(), bots: { ozo: { end: { bread: 8 } }, smeo: { end: { bread: 8 } } } }), before = tree(r.dir)
  const cli = spawnSync(process.execPath, [path.join(__dirname, '..', 'tools', 'civ', 'shadow-offline.js'), 'run', r.dir], { encoding: 'utf8', timeout: 30000 })
  assert.equal(cli.status, 0, cli.stderr); assert.match(cli.stdout, /shadow reward \(no verdict changes\): 0\n/)
  assert.equal(tree(r.dir), before)
  fs.rmSync(r.dir, { recursive: true, force: true })
})
