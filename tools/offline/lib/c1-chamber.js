// CIV-02 (issue #729, roadmap #725): the reusable C1 chamber. A human-provided underground room with two beds, a laddered shaft to the surface, a table, a furnace,
// stocked chests and an empty delivery chest at the shaft top. It is a SCENARIO-SHAPED fixture: lib/fixture.js plans it (commands, probes, expected blocks, fixtureHash)
// like any scenario, the curriculum's stage simulator proves its blocks without a server, and bed.js runs it only when it is named (never in a default suite).
//
//   scenario(opts)      -> a scenario { name, items, build, probes, expect, stages, judge, fits, c1 }   opts: { name, stock, starting, minutes, at }
//   layout(at)          -> the chamber's cells (pure)
//   stockCmds(layout, stock) -> the chest-filling commands and the slot plan (throws when the stock does not fit or names an unknown item)
//   reset(layout)       -> commands that empty the chests, clear dropped items and air out the room; build() always starts with them, so a rebuild is a reset
//   evidence(sc, ctx)   -> what a finished run proves about retrieval and transport, with the starting bag and the stock kept apart
//   shadowEvidence(sc, ctx) -> the parsed end probes, the infrastructure still standing and the server's counters, kept in result.json for the shadow reward (#730)
//   observeStart(sc, rc) -> the runner's start-of-run reader: every end probe before the bot is started, then bag, probes, bag again just before release (raw, unjudged)
//   startEvidence(sc, obs) -> that observation parsed: per chest, delivery, infrastructure and bag counts, null where a read was missed, and whether the window held still
//
// The start of a run (issue #730): the runner calls beforeBot() after the fixture check and before any bot process starts, and atRelease() after the kit is given, with the
// world still frozen, just before the clock starts. atRelease reads every bag, every probe again, then every bag again, so anything moved between chests and a bag inside
// that window shows as a changed read and the whole start is refused (still: false). A read missed at either moment is null, never zero, and never filled in from the plan:
// the declared stock and kit stay declarations (assumedStart in the shadow reward), whatever the observation says.
//
// Doctrine (docs/civ/DOCTRINE.md): the STARTING BAG and the CHEST STOCK are two separate ledgers. An item the bot started with never counts as retrieved. Retrieval needs
// both a chest that lost the item (an end probe) and a bag that gained it; transport needs that retrieved item seen on the surface or in the delivery chest. A missing
// probe is "unobserved", never zero and never a pass. Nothing here injects resources into production play: these commands only ever run on the offline bed's own server.
'use strict'
const crypto = require('crypto')
const fs = require('fs')
const SN = require('../scenarios')
const BSc = require('../../bench/lib/score')
const Cu = require('../curriculum')
const { FEET, SURF } = SN
const items = require('minecraft-data')('1.21.6').itemsByName

const NAME = 'c1-chamber'
const AT = { x: -28, z: 16, floor: 40 }        // the room's north-west floor corner. 31 blocks from the spawn, clear of the home, the boulder and every grove (radius <= 15)
const SIZE = { dx: 9, dz: 9, h: 3 }
const DEFAULT_STOCK = { oak_log: 64, ladder: 32, bread: 32, torch: 32, coal: 16, cobblestone: 64 }
const DEFAULT_STARTING = [['bread', 8]]
const MARKERS = ['ladder', 'red_bed', 'chest', 'crafting_table', 'furnace', 'torch']   // every kind infraCells probes at the end: the start count comes from here
const SLOTS = 27

function layout(at = AT) {
  const x0 = at.x, x1 = at.x + SIZE.dx - 1, z0 = at.z, z1 = at.z + SIZE.dz - 1, y0 = at.floor + 1, y1 = at.floor + SIZE.h
  const shaft = { x: x0 + 4, z: z0 - 1, y0, y1: SURF }                      // a 1x1 shaft against the room's north wall; ladders face south (backed by the block to the north)
  return {
    room: { x0, x1, z0, z1, y0, y1 }, floor: at.floor, shaft,
    beds: [[x0 + 1, z1 - 1], [x0 + 3, z1 - 1]].map(([x, z]) => ({ foot: [x, y0, z - 1], head: [x, y0, z] })),
    table: [x0, y0, z0], furnace: [x0 + 1, y0, z0],
    chests: [z0 + 1, z0 + 3, z0 + 5].map(z => [x1, y0, z]),
    torches: [[x0 + 2, y0, z0 + 4], [x1 - 2, y0, z0 + 4], [x0 + 4, y0, z1]],
    delivery: [shaft.x + 2, FEET, shaft.z - 2],                             // an empty chest on the grass beside the shaft top: the transport target
    start: [x0 + 4.5, y0, z0 + 4.5, 0],
    box: [x0 - 1, at.floor, shaft.z - 3, x1 + 1, FEET + 1, z1 + 1]          // everything the stage touches (item clean-up, fits)
  }
}

const stackOf = (name) => { const it = items[name]; if (!it) throw new Error(`unknown item "${name}"`); return it.stackSize }
// the stock, stack by stack, into the chests' slots in order
function stockCmds(L, stock = DEFAULT_STOCK) {
  const plan = L.chests.map(() => []), cmds = []
  let c = 0, slot = 0
  for (const [name, total] of Object.entries(stock)) {
    if (!Number.isInteger(total) || total < 0) throw new Error(`stock of ${name} must be a whole number, got ${total}`)
    const size = stackOf(name)
    for (let left = total; left > 0;) {
      if (slot >= SLOTS) { c++; slot = 0 }
      if (c >= L.chests.length) throw new Error(`the stock does not fit in ${L.chests.length} chests of ${SLOTS} slots`)
      const n = Math.min(size, left), [x, y, z] = L.chests[c]
      cmds.push(`item replace block ${x} ${y} ${z} container.${slot} with minecraft:${name} ${n}`)
      plan[c].push({ slot, name, n }); slot++; left -= n
    }
  }
  return { cmds, plan }
}

const fill = (a, b, block) => `fill ${a[0]} ${a[1]} ${a[2]} ${b[0]} ${b[1]} ${b[2]} minecraft:${block}`
const setb = ([x, y, z], state) => `setblock ${x} ${y} ${z} minecraft:${state}`
// empty every container first (replacing a chest must not spill its old contents), then remove dropped items, then air out the room and the shaft
function reset(L) {
  const [x0, y0, z0, x1, y1, z1] = L.box, r = L.room
  return [...[...L.chests, L.delivery].map(([x, y, z]) => `data merge block ${x} ${y} ${z} {Items:[]}`),
    `kill @e[type=minecraft:item,x=${x0},y=${y0},z=${z0},dx=${x1 - x0},dy=${y1 - y0},dz=${z1 - z0}]`,
    fill([r.x0, r.y0, r.z0], [r.x1, r.y1, r.z1], 'air'), fill([L.shaft.x, L.shaft.y0, L.shaft.z], [L.shaft.x, L.shaft.y1, L.shaft.z], 'air')]
}
function stage(L) {
  const s = L.shaft
  return [
    fill([s.x, s.y0, s.z], [s.x, s.y1, s.z], 'ladder[facing=south]'),
    ...L.beds.flatMap(b => [setb(b.foot, 'red_bed[facing=south,part=foot]'), setb(b.head, 'red_bed[facing=south,part=head]')]),
    setb(L.table, 'crafting_table'), setb(L.furnace, 'furnace[facing=south]'),
    ...L.chests.map(p => setb(p, 'chest[facing=west]')), setb(L.delivery, 'chest[facing=north]'),
    ...L.torches.map(p => setb(p, 'torch'))]
}

// probes: what each stock chest still holds of each stocked item, and what the delivery chest holds, at the end (1.21 `execute if items` answers "Test passed, count: N")
const probeCmd = ([x, y, z], name) => `execute if items block ${x} ${y} ${z} container.* minecraft:${name}`
// and (issue #730) whether every built block the room depends on still stands at the end: the shadow reward charges infrastructure lost
function infraCells(L) {
  const cells = []
  for (let y = L.shaft.y0; y <= L.shaft.y1; y++) cells.push(['ladder', [L.shaft.x, y, L.shaft.z]])
  for (const b of L.beds) cells.push(['red_bed', b.foot], ['red_bed', b.head])
  cells.push(['crafting_table', L.table], ['furnace', L.furnace], ...[...L.chests, L.delivery].map(p => ['chest', p]), ...L.torches.map(p => ['torch', p]))
  return cells
}
function probes(L, stock) {
  const names = Object.keys(stock)
  return [...L.chests.flatMap((p, i) => names.map(n => ({ id: `c1.stock.${i}.${n}`, cmd: probeCmd(p, n) }))), ...names.map(n => ({ id: `c1.delivered.${n}`, cmd: probeCmd(L.delivery, n) })),
    ...infraCells(L).map(([name, [x, y, z]], k) => ({ id: `c1.infra.${name}.${k}`, cmd: `execute if block ${x} ${y} ${z} minecraft:${name}` }))]
}
// a probe's answer: a count, 0 for "failed", null when the probe is missing or errored (unobserved is not zero)
function readProbe(out) {
  if (out == null) return null
  const s = String(out), m = /passed.*count:\s*(\d+)/i.exec(s)
  if (m) return +m[1]
  if (/test failed/i.test(s)) return 0
  if (/test passed/i.test(s)) return 1
  return null
}

const inRoom = (L, s) => s.pos && s.pos[0] >= L.room.x0 - 0.5 && s.pos[0] <= L.room.x1 + 1.5 && s.pos[2] >= L.room.z0 - 1.5 && s.pos[2] <= L.room.z1 + 1.5 && s.pos[1] < SURF
const onSurface = (s) => s.pos && s.pos[1] >= FEET - 0.5

function evidence(sc, ctx) {
  const { layout: L, stock, starting } = sc.c1, start = Object.fromEntries(starting), samples = (ctx && ctx.samples) || [], pr = (ctx && ctx.probes) || {}
  const out = { starting: { ...start }, stocked: { ...stock }, left: {}, taken: {}, bagGain: {}, retrieved: {}, surfaced: {}, delivered: {}, transported: {}, unobserved: [],
    assumptions: ['the chests held the declared stock when the bot started (no start-of-run content probe yet: only the end probes are read)'] }
  for (const name of Object.keys(stock)) {
    const per = L.chests.map((_, i) => readProbe(pr[`c1.stock.${i}.${name}`]))
    const left = per.some(v => v == null) ? null : per.reduce((a, v) => a + v, 0)
    out.left[name] = left
    if (left == null) out.unobserved.push(`stock:${name}`)
    const taken = left == null ? null : Math.max(0, stock[name] - left)
    out.taken[name] = taken
    const gain = (s) => Math.max(0, ((s.inv || {})[name] || 0) - (start[name] || 0))
    const bag = Math.max(0, ...samples.map(gain))
    out.bagGain[name] = bag
    const retrieved = taken == null ? 0 : Math.min(taken, bag)
    out.retrieved[name] = retrieved
    out.surfaced[name] = Math.min(retrieved, Math.max(0, ...samples.filter(onSurface).map(gain)))
    const dv = readProbe(pr[`c1.delivered.${name}`])
    if (dv == null) out.unobserved.push(`delivered:${name}`)
    out.delivered[name] = dv
    out.transported[name] = Math.max(out.surfaced[name], Math.min(retrieved, dv || 0))
  }
  const sum = (o) => Object.values(o).reduce((a, v) => a + (v || 0), 0)
  out.totals = { retrieved: sum(out.retrieved), transported: sum(out.transported) }
  return out
}

// what the shadow reward (tools/civ/shadow-offline.js, issue #730) reads back from result.json: the end probes parsed (null = unobserved), the infrastructure still
// standing, and the server's own crafted, mined and used counters. Kept on the "stock observed" check as detail; it never changes a check's ok.
const bare = (k) => String(k).replace(/^minecraft:/, '')
function infraFrom(L, read) {
  const infra = {}
  infraCells(L).forEach(([n], k) => { const v = read(`c1.infra.${n}.${k}`); infra[n] = infra[n] === null || v == null ? null : (infra[n] || 0) + (v > 0 ? 1 : 0) })
  return infra
}
function shadowEvidence(sc, ctx) {
  const { layout: L, stock } = sc.c1, pr = (ctx && ctx.probes) || {}, names = Object.keys(stock)
  const infra = infraFrom(L, (id) => readProbe(pr[id]))
  const st = (ctx && ctx.stats) || {}, group = (g) => { const o = st['minecraft:' + g]; return o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).map(([k, v]) => [bare(k), v])) : undefined }
  return {
    chests: L.chests.map((_, i) => Object.fromEntries(names.map(n => [n, readProbe(pr[`c1.stock.${i}.${n}`])]))),
    delivered: Object.fromEntries(names.map(n => [n, readProbe(pr[`c1.delivered.${n}`])])),
    infra, stats: Object.keys(st).length ? { crafted: group('crafted'), mined: group('mined'), used: group('used') } : null
  }
}

const START_SCHEMA = 'c1-start-v1'
function parseBag(reply) {
  if (!/has the following entity data: \[.*\]\s*$/.test(reply)) return null
  const counts = BSc.parseInventory(reply)
  return Object.keys(counts).length || /\[\s*\]\s*$/.test(reply) ? counts : null
}
async function readBag(rc, who) {
  let r
  try { r = String(await rc.cmd(`data get entity ${who} Inventory`)) } catch { return null }
  return parseBag(r)
}
function observeStart(sc, rc) {
  const list = probes(sc.c1.layout, sc.c1.stock)
  const read = async () => {
    const out = {}
    for (const p of list) { try { out[p.id] = String(await rc.cmd(p.cmd)) } catch (e) { out[p.id] = 'error ' + e.message } }
    return out
  }
  let beforeBot = null
  return {
    beforeBot: async () => { beforeBot = await read() },
    atRelease: async (players) => {
      const bags = {}
      for (const [id, who] of players) bags[id] = [await readBag(rc, who)]
      const atRelease = await read()
      for (const [id, who] of players) bags[id].push(await readBag(rc, who))
      return { schema: START_SCHEMA, probes: { beforeBot, atRelease }, bags }
    }
  }
}

const sameCounts = (a, b) => { const ka = Object.keys(a).filter(k => a[k]), kb = Object.keys(b).filter(k => b[k]); return ka.length === kb.length && ka.every(k => a[k] === b[k]) }
function startEvidence(sc, obs) {
  const { layout: L, stock } = sc.c1, names = Object.keys(stock), problems = []
  const ok = obs && obs.schema === START_SCHEMA && obs.probes && obs.probes.beforeBot && obs.probes.atRelease && obs.bags && typeof obs.bags === 'object'
  if (!ok) return { still: false, problems: ['no start observation (a run before it, a resumed run or a malformed record)'], chests: L.chests.map(() => Object.fromEntries(names.map(n => [n, null]))), delivered: Object.fromEntries(names.map(n => [n, null])), infra: infraFrom(L, () => null), bags: {} }
  let still = true
  const value = (id) => {
    const a = readProbe(obs.probes.beforeBot[id]), b = readProbe(obs.probes.atRelease[id])
    if (a == null || b == null) { problems.push(`missed read: ${id}`); return null }
    if (a !== b) { still = false; problems.push(`changed before release: ${id} ${a} -> ${b}`); return null }
    return b
  }
  const chests = L.chests.map((_, i) => Object.fromEntries(names.map(n => [n, value(`c1.stock.${i}.${n}`)])))
  const delivered = Object.fromEntries(names.map(n => [n, value(`c1.delivered.${n}`)]))
  const infra = infraFrom(L, value)
  const bags = {}
  for (const [id, pair] of Object.entries(obs.bags)) {
    const [a, b] = Array.isArray(pair) ? pair : []
    const good = (x) => x && typeof x === 'object' && Object.values(x).every(v => Number.isSafeInteger(v) && v >= 0)
    if (!good(a) || !good(b)) { problems.push(`missed read: bag ${id}`); bags[id] = null; continue }
    if (!sameCounts(a, b)) { still = false; problems.push(`changed before release: bag ${id}`); bags[id] = null; continue }
    bags[id] = { ...b }
  }
  if (!Object.keys(bags).length) problems.push('missed read: no bag')
  return { still, problems, chests, delivered, infra, bags }
}

function scenario({ name = NAME, stock = DEFAULT_STOCK, starting = DEFAULT_STARTING, minutes = 10, at = AT } = {}) {
  const L = layout(at)
  stockCmds(L, stock)                                                      // throws early on a stock that cannot be built
  const build = () => [...reset(L), ...stage(L), ...stockCmds(L, stock).cmds]
  const sc = {
    name, about: `C1: an underground room (y ${L.room.y0}) with two beds, a laddered shaft to the surface, a table, a furnace and ${L.chests.length} stocked chests; the bag holds only the starting items. Stock: ${Object.entries(stock).map(([n, c]) => `${c} ${n}`).join(', ')}`,
    covers: /chest|stock|storage|retriev|transport|chamber|warehouse|restock|c1/i,
    minutes, time: 1000, daylight: false, difficulty: 'normal', mobs: false,
    start: L.start, items: starting.map(([n, c]) => [n, c]),
    build: () => build(), probes: () => probes(L, stock),
    expect: () => ({ blocks: Cu.markerCounts(build(), MARKERS) }),
    stages: (ctx) => {
      const ev = evidence(sc, ctx), firstT = (p) => { const s = (ctx.samples || []).find(p); return s ? s.t : null }
      const gained = (s) => Object.keys(stock).some(n => ((s.inv || {})[n] || 0) > (Object.fromEntries(starting)[n] || 0))
      return [['left the room', firstT(s => s.pos && !inRoom(L, s))], ['bag above the starting items', ev.totals.retrieved ? firstT(gained) : null],
        ['on the surface with retrieved stock', ev.totals.transported ? firstT(s => onSurface(s) && gained(s)) : null]]
    },
    observeStart: (rc) => observeStart(sc, rc),
    parseBag,
    judge: (ctx) => {
      const ev = evidence(sc, ctx), check = (id, ok, value, want) => ({ id, ok: !!ok, value, want })
      return [
        { ...check('stock observed at the end (every chest probed)', ev.unobserved.filter(u => u.startsWith('stock:')).length === 0, ev.unobserved.join(', ') || 'all', 'all'), detail: { c1: shadowEvidence(sc, ctx) } },
        check('retrieved from the stock chests (chest lost it, bag gained it)', ev.totals.retrieved > 0, ev.totals.retrieved, '> 0'),
        check('carried retrieved stock out of the room', ev.totals.transported > 0, ev.totals.transported, '> 0'),
        { ...check('new pillars left standing', (ctx.newPillars || []).length === 0, (ctx.newPillars || []).length, 0), ...(ctx.multiplayer ? { scope: 'world' } : {}) },
        check('deaths', ctx.deaths === 0, ctx.deaths, 0)]
    },
    fits: (w) => fits(L, w),
    c1: { layout: L, stock: { ...stock }, starting: starting.map(([n, c]) => [n, c]) }
  }
  return sc
}

// the stage sits in flat ground; hills may cover the shaft top and the acceptance set is for release claims only
function fits(L, world) {
  const w = world || { terrain: 'flat' }
  if (!['flat', 'meadow'].includes(w.terrain)) return `the ${w.terrain} terrain may draw a hill over the C1 shaft top (use flat or meadow)`
  if (w.set === 'acceptance') return 'the held-out acceptance set is for release claims, never for developing on a stocked fixture'
  return null
}
// the plan-only check (no server): every cell the stage needs is where it should be, the shaft reaches the surface, no grove tree stands on the stage
function check(plan, sc) {
  const L = sc.c1.layout, sim = Cu.simulate(plan.buildCmds), problems = []
  for (let y = L.shaft.y0; y <= L.shaft.y1; y++) if (sim.get(L.shaft.x, y, L.shaft.z) !== 'ladder') problems.push(`no ladder at y ${y}`)
  for (let y = L.shaft.y0; y <= L.shaft.y1; y++) if (/^(air|ladder)$/.test(sim.get(L.shaft.x, y, L.shaft.z - 1))) problems.push(`nothing behind the ladder at y ${y}`)
  if (sim.get(L.shaft.x, FEET, L.shaft.z) !== 'air') problems.push('the shaft top is covered')
  for (const p of [...L.chests, L.delivery]) if (sim.get(...p) !== 'chest') problems.push(`no chest at ${p.join(',')}`)
  const [bx0, , bz0, bx1, , bz1] = L.box
  for (const t of plan.grove || []) if (t.x >= bx0 - 2 && t.x <= bx1 + 2 && t.z >= bz0 - 2 && t.z <= bz1 + 2) problems.push(`a tree at ${t.x},${t.z} stands on the stage`)
  const known = /^(fill|setblock|item replace block|data merge block|kill @e\[type=minecraft:item)/
  for (const c of sim.unknown) if (!known.test(c)) problems.push(`unexpected command: ${c}`)
  return { ok: !problems.length, problems }
}

// fixtures bed.js can run by name. They never join a default suite or the fixer's forOrder.
const fixtures = [scenario()]
const byName = (n) => fixtures.find(f => f.name === n) || null
const isC1 = (sc) => !!(sc && sc.c1)
// a list with a C1 fixture carries this file in its version, so a changed judge never reuses an old cached verdict; other lists keep the version they had
const SOURCE = () => crypto.createHash('sha1').update(fs.readFileSync(__filename, 'utf8')).digest('hex')
const versionFor = (list, base) => (list || []).some(isC1) ? crypto.createHash('sha1').update(base + SOURCE()).digest('hex').slice(0, 10) : base
// resolve names: C1 fixtures here, everything else through the given selector (the curriculum's select)
function select(names, rest) {
  const mine = names.filter(n => byName(n)), other = names.filter(n => !byName(n))
  if (!mine.length) return rest(names)
  return [...(other.length ? rest(other) : []), ...mine.map(byName)]
}
function checkWorlds(list, worlds) {
  const bad = []
  for (const sc of list.filter(isC1)) for (const w of worlds) { const p = sc.fits(w); if (p) bad.push(`${sc.name} in ${w.id}: ${p}`) }
  if (bad.length) throw new Error('these C1 fixtures do not fit the chosen worlds: ' + [...new Set(bad)].slice(0, 6).join('; '))
}

module.exports = { NAME, AT, DEFAULT_STOCK, DEFAULT_STARTING, MARKERS, START_SCHEMA, layout, stockCmds, reset, stage, infraCells, probes, readProbe, readBag, observeStart, startEvidence, evidence, shadowEvidence, scenario, fits, check, fixtures, byName, isC1, versionFor, select, checkWorlds }
