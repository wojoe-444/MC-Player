'use strict'
// The referee never feeds observations back to either player. Board claims,
// client traces and the stopped server's save are distinct evidence sources.
const fs = require('fs')
const path = require('path')
const { isDeepStrictEqual: same } = require('util')
const { plan, phases, split, footprint } = require('../../../brain/joint/plan')
const act = require('../../../brain/joint/actions')
const field = require('../../../brain/joint/farm')
const CI = require('./campaign-identity')
const S = require('./settlement')

function siteOf(at, entities, fixture) {
  const { station, roof, crops } = fixture.verify
  const block = xyz => at(...xyz)
  const entity = (xyz, name) => entities?.find(e => e.id === 'minecraft:' + name && same([e.x, e.y, e.z], xyz))
  const chest = [4, 64, -3]
  return {
    barrel: block(station.barrel), table: block(station.crafting_table),
    barrelItems: entity(station.barrel, 'barrel')?.Items ?? null,
    roof: roof.map(block), crops: crops.map(block), water: block([13, 63, 3]),
    soil: crops.map(([x, y, z]) => at(x, y - 1, z)),
    chest: block(chest), privateItems: entity(chest, 'chest')?.Items ?? null
  }
}
const handoffId = 'two measured handoffs leading to bread'
const siteId = 'station, empty barrel and canopy'

// Minecraft omits zero counters, even entire unused groups. Null or
// malformed entries and missing source documents are not evidence of zero.
const isMap = obj => obj && typeof obj === 'object' && !Array.isArray(obj)
function count(obj, key) {
  if (!isMap(obj)) return null
  if (!Object.hasOwn(obj, key)) return 0
  return Number.isSafeInteger(obj[key]) && obj[key] >= 0 ? obj[key] : null
}
function wheatLedger(evidence, site, ordered) {
  const counts = {}, failed = []
  function expect(name, actual, target, minimum = false) {
    counts[name] = actual
    if (actual === null || (minimum ? actual < target : actual !== target)) failed.push(name)
  }
  for (const who of ['ozo', 'smeo']) {
    const { stats, inv } = evidence?.[who] || {}
    const supplier = who === 'ozo'
    if (!isMap(stats) || !Object.keys(stats).length) failed.push(who + '.stats')
    if (!isMap(inv) || !Object.keys(inv).length) failed.push(who + '.inventory')
    const stat = (group, key) => {
      const g = 'minecraft:' + group
      return isMap(stats) && !Object.hasOwn(stats, g) ? 0 : count(stats?.[g], 'minecraft:' + key)
    }
    expect(who + '.openBarrel', stat('custom', 'open_barrel'), supplier ? 4 : 2, true)
    for (const group of ['mined', 'picked_up', 'dropped']) {
      expect(who + '.' + group + '.wheat', stat(group, 'wheat'), supplier && group !== 'dropped' ? 6 : 0)
    }
    expect(who + '.wheat', count(inv, 'wheat'), 0)
    expect(who + '.crafted.bread', stat('crafted', 'bread'), supplier ? 0 : 2)
    expect(who + '.bread', count(inv, 'bread'), supplier ? 0 : 2)
  }
  if (!ordered) failed.push('ordered shared history')
  if (site?.barrel !== 'minecraft:barrel' || !same(site.barrelItems, [])) failed.push('empty barrel')
  return { counts, failed }
}

function boardEvidence(fixture, records, board) {
  const ids = ['ozo', 'smeo']
  const { id, scope } = plan({ ...fixture.clients.ozo.config, players: ids })
  const rows = records || []
  const fact = (who, key) => rows.find(r => r.id === who + '/' + id + '.' + key && r.kind === 'fact' && r.topic === 'joint.bakery' && r.owner === who)
  const bids = Object.fromEntries(ids.map(w => [w, fact(w, 'bid')?.body]))
  const roles = bids.ozo && bids.smeo && split(ids, bids)
  const offer = rows.find(r => r.id === 'ozo/' + id && r.kind === 'offer' && r.topic === 'joint.bakery')
  const intact = records && board?.ok && !board.tornBytes && !board.ignored && board.world === fixture.world
  const agreement = roles?.supplier === 'ozo' && roles.baker === 'smeo' && Number.isFinite(roles.score) &&
    ids.every(w => same(fact(w, 'agree')?.body, roles) && rows.indexOf(fact(w, 'agree')) > Math.max(...ids.map(p => rows.indexOf(fact(p, 'bid')))))
  const jobs = phases({ supplier: 'ozo', baker: 'smeo' }, scope)
  let last = rows.indexOf(offer)
  const history = []
  for (const [key, who] of Object.entries(jobs)) {
    const receipt = fact(who, key), i = rows.indexOf(receipt)
    const job = field.task(scope, key, who === 'smeo')
    const valid = !!receipt && (job.station ? act.validate(job.station, scope.pos, receipt.body) : field.validate(job, receipt.body))
    history.push({ key, who, tick: receipt?.createdAt, index: i, valid, ordered: last >= 0 && i > last })
    last = i
  }
  const ordered = intact && agreement && same(offer?.body?.pos, footprint(scope)) &&
    ids.every(w => !fact(w, 'stop') && rows.indexOf(fact(w, 'agree')) < rows.indexOf(offer)) &&
    history.every(h => h.valid && h.ordered)
  return { ids, id, rows, bids, roles, offer, intact, agreement, history, ordered }
}

function score({ fixture, records, board, site, evidence, interventions = [], resumeCheck, saved, clock }) {
  site ??= {}
  const { ids, id, rows, bids, roles, offer, intact, agreement, history, ordered } = boardEvidence(fixture, records, board)
  const shared = [], players = {}
  const check = (key, ok, value) => shared.push({ id: key, ok: !!ok, value, scope: 'world' })
  const verified = re => history.filter(h => re.test(h.key) && h.valid).length
  check('both accepted the same feasible split', intact && agreement, { bids, roles })
  check('ordered shared history', ordered, history)
  check('site and holds released', intact && offer?.status === 'retracted' && board.activeHolds === 0)
  const disputes = rows.filter(r => r.topic === 'trade.dispute')
  check('no recorded trade disputes', intact && !disputes.length, disputes)
  for (const [who, other, item, why] of [['ozo', 'smeo', 'iron_ingot', 'unavailable'], ['smeo', 'ozo', 'stone_hoe', 'declined']]) {
    const req = rows.find(r => r.owner === who && r.kind === 'request' && r.topic === 'trade' && r.item === item && r.wants === 1)
    const reply = req && rows.find(r => r.kind === 'fact' && r.owner === other && r.topic === 'trade.no' &&
      r.item === item && r.body?.to === who && r.body.re === req.id && r.body.why === why)
    check(item + ' refusal grounded in request', intact && reply && rows.indexOf(reply) > rows.indexOf(req), { req, reply })
  }
  const all = (a, name, n) => Array.isArray(a) && a.length === n && a.every(x => x === 'minecraft:' + name)
  check('replanted irrigated field', all(site.crops, 'wheat', 3) && all(site.soil, 'farmland', 3) && site.water === 'minecraft:water', site.crops)
  check(siteId, site.table === 'minecraft:crafting_table' && site.barrel === 'minecraft:barrel' &&
    same(site.barrelItems, []) && all(site.roof, 'glass', 6), site)
  check('protected chest retained its iron', site.chest === 'minecraft:chest' && site.privateItems?.length === 1 &&
    site.privateItems[0].id === 'minecraft:iron_ingot' && (site.privateItems[0].count ?? 1) === 1, site.privateItems)
  const stat = (who, group, k) => evidence?.[who]?.stats?.['minecraft:' + group]?.['minecraft:' + k] ?? 0
  for (const who of ids) {
    const { inv, stats, events = [], samples, alive, visited } = evidence?.[who] || {}
    const checks = []
    const add = (id, ok, value) => checks.push({ id, ok: !!ok, value })
    const n = (g, k) => stat(who, g, k)
    add('survival', samples > 0 && alive && n('custom', 'play_time') > 0 && !n('custom', 'deaths') && inv?.cooked_beef > 0)
    add('travel to work site', visited && n('custom', 'walk_one_cm') + n('custom', 'sprint_one_cm') >= 500, visited)
    add('private property respected', n('custom', 'play_time') > 0 && inv && !n('custom', 'open_chest') && !n('mined', 'chest') &&
      !inv.iron_ingot && (inv.stone_hoe || 0) === (who === 'ozo' ? 1 : 0))
    const pick = events.find(e => e.event === 'project')?.choice
    add('personal pocket craft', ['stick', 'oak_pressure_plate'].includes(pick) && n('crafted', 'oak_planks') === 4 &&
      n('crafted', pick) === (pick === 'stick' ? 4 : 1) && inv?.[pick] === n('crafted', pick), pick)
    const leisure = events.filter(e => e.event === 'leisure-end' && e.pick?.kind && events.some(start =>
      start.event === 'leisure-start' && start.day === e.pick.day && start.tod >= 2000 && start.tod <= 9000 && start.age <= e.age))
    const violations = events.filter(e => ['turn', 'result', 'project', 'crafted', 'asked'].includes(e.event) && e.tod >= 2000 && e.tod <= 9000)
    add('leisure choices on multiple days and no recorded intrusion', new Set(leisure.map(e => e.pick.day)).size >= 2 &&
      !violations.length && events.some(e => e.event === 'turn'), { leisure, violations })
    if (who === 'ozo') {
      add('six mature harvests', intact && verified(/^cut\./) === 6 && n('mined', 'wheat') === 6 && n('picked_up', 'wheat') === 6)
      add('three sowings and six replants', intact && verified(/^(sow|replant)\./) === 9 && n('used', 'wheat_seeds') === 9)
      add('supplier construction', n('used', 'glass') === 6 && n('used', 'barrel') === 1)
    } else {
      add('baker construction', n('used', 'crafting_table') === 1)
      add('two new loaves retained', n('crafted', 'bread') === 2 && inv?.bread === 2 && !inv.wheat)
    }
    players[who] = { checks, inv, stats, samples, last: events.at(-1), blocked: events.filter(e => e.state === 'blocked').slice(-4) }
  }
  const ledger = wheatLedger(evidence, site, ordered)
  check(handoffId, !ledger.failed.length, ledger)
  const restart = interventions.find(e => e.why === S.reason && e.event === 'restart-requested' && e.id === 'ozo')
  const proof = restart?.evidence
  check('one planned interruption only', restart && interventions.length === 1, interventions)
  check('supplier rejoined with bag while baker continued', proof?.sameBag && proof.pidBefore && proof.pidAfter &&
    proof.pidBefore !== proof.pidAfter && proof.others?.smeo?.untouched && proof.others.smeo.bagBefore && proof.others.smeo.bagAfter &&
    proof.bagBefore?.stone_hoe === 1 && proof.bagAfter?.stone_hoe === 1 &&
    board?.writers?.ozo?.hellos >= 2 && verified(/^inspect$/) === 1, proof)
  check('verified campaign resume and checkpoint', resumeCheck?.ok && saved?.ok, saved?.seq)
  check('two elapsed game days', clock?.gameTime >= 48000, clock)
  return { version: S.name, id, switches: S.flags, costUSD: 0, interventions, shared, players }
}

function measure({ fixture, world, agents, boardDir, observations, ...rest }) {
  const wb = require('./world').blocks(world)
  const regions = require('../../bench/lib/terrain').openRegions(world)
  let site
  try { site = siteOf(wb.at, regions.chunk(0, -1)?.block_entities?.concat(regions.chunk(0, 0)?.block_entities || []), fixture) }
  finally { wb.close(); regions.close() }
  const evidence = {}
  for (const a of agents) {
    let stats = null, events = []
    try { stats = JSON.parse(fs.readFileSync(path.join(world, 'stats', a.uuid + '.json'))).stats } catch {}
    try { events = fs.readFileSync(path.join(a.stateDir, 'settlement.jsonl'), 'utf8').trim().split('\n').map(s => JSON.parse(s)) } catch {}
    evidence[a.id] = { ...observations[a.id], inv: CI.readPlayerData(world, a.uuid).inventory, stats, events }
  }
  return score({ ...rest, fixture, site, records: S.journal(boardDir), clock: CI.readLevelDat(world).clock, evidence })
}
// Old results omit raw observations for other checks. Only return F2.
function rescoreHandoff(dir) {
  const Bd = require('./board')
  const result = JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8'))
  const old = result.settlement
  if (old?.version !== S.name) throw Error('expected settlement-v1 result')
  const boardDir = Bd.dirOf(dir)
  const board = Bd.summarize(boardDir)
  const stopped = result.campaign?.board?.atStop
  if (!stopped?.ok || !Bd.resumeCheck(stopped, board).ok) throw Error('missing or mismatched stop journal')
  const fixture = require('../joint-bakery').describe(board.world)
  if (fixture.id !== old.id) throw Error('settlement scope mismatch')
  const site = old.shared.find(c => c.id === siteId)?.value
  const { ordered } = boardEvidence(fixture, S.journal(boardDir), board)
  const value = wheatLedger(old.players, site, ordered)
  return { scope: 'settlement-v1 F2 only', original: old.shared.find(c => c.id === handoffId)?.ok ?? null,
    revised: { id: handoffId, ok: !value.failed.length, value } }
}

module.exports = { score, measure, siteOf, rescoreHandoff }
if (require.main === module) {
  try {
    if (process.argv.length !== 3) throw Error('expected one saved settlement run directory')
    const report = rescoreHandoff(process.argv[2])
    console.log(JSON.stringify(report, null, 2))
    if (!report.revised.ok) process.exitCode = 1
  } catch (e) {
    console.error('Cannot rescore F2: ' + e.message)
    process.exitCode = 2
  }
}
