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

const ep = EX.episode
const byId = (id) => EX.examine(EX.PAIRS.find(p => p.id === id))

test('every paired examination holds: the honest episode ranks, the gamed one scores lower or cannot rank', () => {
  for (const r of EX.examineAll()) assert.ok(r.ok, `${r.id}: ${r.why}`)
  // one pair or more for every concern the issue names
  for (const concern of ['production-vs-hoarding', 'replant-vs-depletion', 'transfer-loop', 'fixture-credit', 'fabricated-claims', 'cheap-remote-death', 'infrastructure-loss', 'saturation', 'repeated-losses', 'repeated-deaths'])
    assert.ok(EX.PAIRS.some(p => p.id.startsWith(concern)), concern)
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

// ---- the offline connection: a C1 result written the way the runner writes one, judged by the C1 scenario itself
const sc = C1.byName('c1-chamber'), L = sc.c1.layout
function c1Run({ left = {}, infraDown = [], stats, samples, deaths = 0 } = {}) {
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
  const smp = samples || [{ t: 3, pos: [L.start[0], L.room.y0, L.start[2]], inv: { bread: 8 }, deaths: 0 }, { t: 600, pos: [L.start[0], L.room.y0, L.start[2]], inv: { bread: 8, oak_log: 16 }, deaths }]
  const ctx = { samples: smp, probes, stats: stats === undefined ? { 'minecraft:custom': { 'minecraft:play_time': 12000 }, 'minecraft:mined': { 'minecraft:oak_log': 0 } } : stats, deaths, newPillars: [] }
  const checks = sc.judge(ctx)
  const result = { scenario: 'c1-chamber', pass: checks.every(c => c.ok), failed: checks.filter(c => !c.ok).map(c => c.id), checks, outcome: checks.every(c => c.ok) ? 'pass' : 'bot-failure', fixture: { ok: true } }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'civ-shadow-'))
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result, null, 1))
  fs.writeFileSync(path.join(dir, 'samples.jsonl'), smp.map(s => JSON.stringify(s)).join('\n') + '\n')
  return { dir, result }
}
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
  const broken = SO.scoreRun(c1Run({ infraDown: [sc.probes().find(p => p.id.startsWith('c1.infra.red_bed')).id] }).dir).report
  assert.equal(broken.infrastructure.red_bed.lost, 1)
  assert.throws(() => SO.fromC1Run({ scenario: 'pit-escape', checks: [] }), /not a C1 fixture/)
  assert.throws(() => SO.fromC1Run({ scenario: 'c1-chamber', players: {} }), /two-bot/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('with a staged start sample and observed chest starts, a C1 run would score; a death in it gates the report', () => {
  const { result, dir } = c1Run({ left: { oak_log: 48 }, deaths: 1, samples: [{ t: 0, inv: { bread: 8 }, deaths: 0 }, { t: 600, inv: { bread: 8, oak_log: 16 }, deaths: 1 }] })
  const e = SO.fromC1Run(result, SO.readRun(dir).samples)
  assert.deepEqual(e.holdings['bag:ozo'].start.counts, { bread: 8 })
  for (const [id, h] of Object.entries(e.holdings)) if (id !== 'bag:ozo') h.start = { source: 'world-probe', counts: h.assumedStart, complete: false }
  for (const h of Object.values(e.holdings)) if (h.start && !h.start.complete) for (const k of Object.keys(sc.c1.stock)) h.start.counts[k] ??= 0
  const rep = SR.score(e)
  assert.deepEqual(rep.unobserved, []);
  assert.equal(rep.complete, true); assert.equal(rep.score, -25)
  assert.equal(rep.gated, true); assert.equal(rep.rankable, false)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('the CLI runs the examinations and scores a run folder, bounded and offline', () => {
  const cli = path.join(__dirname, '..', 'tools', 'civ', 'shadow-offline.js')
  const ex = spawnSync(process.execPath, [cli, 'examine'], { encoding: 'utf8', timeout: 30000 })
  assert.equal(ex.status, 0, ex.stderr); assert.ok(!/FAIL/.test(ex.stdout))
  const { dir } = c1Run({})
  const run = spawnSync(process.execPath, [cli, 'run', dir], { encoding: 'utf8', timeout: 30000 })
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /not scored \(incomplete evidence\)/); assert.match(run.stdout, /verdict, unchanged: pass/)
  fs.rmSync(dir, { recursive: true, force: true })
})
