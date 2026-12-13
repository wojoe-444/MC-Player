// brain/treefarm/chamber.js on the mock bench (CIV-10, #726): a human-built underground chamber with a starter chest, then the whole
// production loop with the real tree engine: mark, construct (dirt on the stone floor, birch saplings, torches), harvest, replant,
// deposit only the net new logs into the chamber chest, expand into the free floor, stop safely on cancel, and stay out of the base
// chests, the surface farm state, the players' builds and the sapling reserve.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { Vec3 } = require('vec3')
const { rig, growTree, blockName, fakeCtx, Scheduler, PRIORITY, STORAGE } = require('./treefarm.helpers')
const L = require('../brain/treefarm/layout')
const stateStore = require('../brain/treefarm/state')
const createChamber = require('../brain/treefarm/chamber')

// interior x -32..-12, z -32..-18, floor (stone) at y63, air y64..73, ceiling y74; a doorway in the south wall opens to the sky
const IN = { x0: -32, x1: -12, z0: -32, z1: -18 }
const BED = [-30, 64, -30], TABLE = [-30, 64, -27], CHEST = [-30, 64, -20]
const START = { birch_sapling: 10, dirt: 24, torch: 48 }
function carve(bot, { ceiling = 74, door = true } = {}) {
  for (let x = IN.x0 - 1; x <= IN.x1 + 1; x++) for (let z = IN.z0 - 1; z <= IN.z1 + 1; z++) {
    bot.setBlock(x, 63, z, 'stone'); bot.setBlock(x, ceiling, z, 'stone')
    const wall = x === IN.x0 - 1 || x === IN.x1 + 1 || z === IN.z0 - 1 || z === IN.z1 + 1
    for (let y = 64; y < ceiling; y++) bot.setBlock(x, y, z, wall ? 'stone' : 'air')
  }
  if (door) { bot.setBlock(-22, 64, IN.z1 + 1, 'air'); bot.setBlock(-22, 65, IN.z1 + 1, 'air') }
  bot.setBlock(...BED, 'red_bed'); bot.setBlock(...TABLE, 'crafting_table')
  bot.addChest(...CHEST, 54, START)
}
function mk({ inv = { iron_axe: 1, birch_log: 5 }, config = {}, carveOpts = {}, sapEvery = 3 } = {}) {
  const r = rig({ pos: [-21.5, 64, -25.5], inv, config })
  carve(r.bot, carveOpts)
  // breaking a birch leaf by hand drops a sapling now and then (every `sapEvery`th leaf here; about 1 in 20 in the game)
  const baseDig = r.bot.dig; let leaves = 0
  r.bot.dig = async (b, f) => { const leaf = b.name === 'birch_leaves'; await baseDig(b, f); if (leaf && ++leaves % sapEvery === 0) r.bot.addItemEntity(b.position.x + 0.5, b.position.y + 0.5, b.position.z + 0.5, 'birch_sapling', 1) }
  const chamber = createChamber({ bot: r.bot, goals: r.bot.goals, say: (t) => r.said.push(t), config: r.cfg, state: r.state, save: r.save, now: Date.now, log: process.env.TF_LOG ? (m) => console.log('  [chamber]', m) : undefined, engine: r.engine })
  return { ...r, chamber }
}
const ctx = () => fakeCtx()

test('chamber checks the whole footprint and rechecks permissions before working', async () => {
  const bench = mk()
  let rules = { workZone: { x: -22, z: -26, r: 2 } }
  const chamber = createChamber({ bot: bench.bot, goals: bench.bot.goals, config: bench.cfg, state: bench.state, save: bench.save, engine: bench.engine, readRules: () => rules })
  assert.match(chamber.mark().why, /work zone/)
  rules = {}
  assert.ok(chamber.mark().ok)
  rules = { noDig: [{ x: -22, z: -26, r: 1 }] }
  assert.match((await chamber.build(ctx())).why, /protected zone/)
  assert.match((await chamber.cycle(ctx())).why, /protected zone/)
  assert.equal(bench.state.chamber.cycle, null)
  rules = null
  assert.match((await chamber.build(ctx())).why, /cannot verify/)
})
const inside = (x, z) => x >= IN.x0 && x <= IN.x1 && z >= IN.z0 && z <= IN.z1
const growAll = (r) => { for (const f of r.state.chamber.farms) for (const s of L.spots(f)) if (/sapling/.test(blockName(r.bot, s.x, f.spotY[`${s.x},${s.z}`], s.z))) growTree(r.bot, { x: s.x, z: s.z, h: 6, species: 'birch', y0: f.spotY[`${s.x},${s.z}`] }) }
const near2 = (a, x, z) => Math.abs(a[0] - x) <= 2 && Math.abs(a[2] - z) <= 2
function assertClean(r) {
  const { bot } = r
  assert.strictEqual(blockName(bot, ...BED), 'red_bed', 'the bed stands'); assert.strictEqual(blockName(bot, ...TABLE), 'crafting_table', 'the table stands'); assert.strictEqual(blockName(bot, ...CHEST), 'chest')
  for (const a of bot.actions) {
    if (a[0] === 'place') {
      assert.ok(inside(a[2], a[4]), `placed ${a[1]} at ${a[2]},${a[3]},${a[4]} outside the chamber`)
      assert.ok(!near2(BED, a[2], a[4]) && !near2(TABLE, a[2], a[4]) && !near2(CHEST, a[2], a[4]), `placed ${a[1]} next to a build at ${a[2]},${a[4]}`)
    }
    if (a[0] === 'dig') assert.ok(/^(birch_log|birch_leaves|short_grass|dirt)$/.test(a[1]), `dug ${a[1]}`)
    if (a[0] === 'withdraw' || a[0] === 'deposit') assert.strictEqual(a[3], CHEST.join(','), `${a[0]} ${a[1]} at a base chest`)
  }
  assert.strictEqual(bot.losViolations.length, 0, 'every action had a clear ray')
  assert.strictEqual(Object.values(bot.entities).filter(e => e.name === 'item').length, 0, 'no item piles')
}

test('mark: finds the roofed floor, the chest and the builds; the sky opening is not the chamber; refusals are honest', () => {
  const r = mk()
  const m = r.chamber.mark()
  assert.ok(m.ok, JSON.stringify(m.why))
  const ch = r.state.chamber
  assert.deepStrictEqual({ x0: ch.box.x0, x1: ch.box.x1, z0: ch.box.z0, z1: ch.box.z1 }, { x0: IN.x0, x1: IN.x1, z0: IN.z0, z1: IN.z1 + 1 }, 'the doorway cell is under the roof; the meadow outside is not')
  assert.deepStrictEqual(ch.storage, [CHEST])
  assert.deepStrictEqual(ch.protect.map(p => p.name).sort(), ['chest', 'crafting_table', 'red_bed'])
  assert.ok(m.fit.ok && m.fit.rect.cols === 3 && m.fit.rect.rows === 2, JSON.stringify(m.fit))
  assert.strictEqual(r.state.farms.length, 0); assert.strictEqual(r.state.sites.length, 0)
  r.bot.entity.position = new Vec3(5.5, 64, 5.5)
  assert.ok(/not standing on a chamber floor under a roof/.test(r.chamber.mark().why), 'the open meadow is refused')
  r.stop()
  const low = mk({ carveOpts: { ceiling: 71 } }); low.chamber.mark()
  assert.ok(/ceiling is too low/.test(low.chamber.pickBlock(low.state.chamber).why))
  low.stop()
  const bare = mk(); bare.bot.setBlock(...CHEST, 'air')
  assert.ok(/no chest in the chamber/.test(bare.chamber.mark().why)); assert.strictEqual(bare.state.chamber, null)
  bare.stop()
})

test('build: stocks from the chamber chest only, lifts dirt onto the stone, plants birch keeping the reserve, lights every square, keeps off the builds', async () => {
  const r = mk(); const { bot, state } = r
  r.chamber.mark()
  const out = await r.chamber.build(ctx(), { quiet: true })
  assert.ok(out.ok && out.created, JSON.stringify(out))
  const f = state.chamber.farms[0]
  assert.strictEqual(f.mode, 'underground'); assert.strictEqual(f.species, 'birch')
  const sp = L.spots(f)
  assert.strictEqual(out.planted, sp.length, 'all 6 spots planted (8 fetched, 2 kept)')
  for (const s of sp) { assert.strictEqual(blockName(bot, s.x, 65, s.z), 'birch_sapling'); assert.strictEqual(blockName(bot, s.x, 64, s.z), 'dirt', 'dirt lifted onto the stone floor') }
  assert.strictEqual(f.lifted.length, sp.length, 'every lifted block is recorded as ours')
  assert.strictEqual(bot.count('birch_sapling'), r.cfg.chamber.reserveSaplings, 'the reserve stays in the bag')
  for (const t of L.torchCells(f)) assert.strictEqual(blockName(bot, t.x, 64, t.z), 'torch', `torch at ${t.x},${t.z}`)
  assert.strictEqual(out.lit, L.torchCells(f).length)
  const left = bot.chestItems(...CHEST)
  assert.strictEqual(left.birch_sapling, START.birch_sapling - sp.length - r.cfg.chamber.reserveSaplings)
  assert.strictEqual(left.dirt, START.dirt - sp.length); assert.strictEqual(left.torch, START.torch - L.torchCells(f).length)
  for (const s of STORAGE) assert.deepStrictEqual(bot.chestItems(...s), {}, 'the base chests were not touched')
  assertClean(r)
  const reloaded = stateStore.load({ file: r.file })
  assert.strictEqual(reloaded.chamber.farms.length, 1, 'saved'); assert.strictEqual(reloaded.farms.length, 0, 'the surface farm list stays empty')
  r.stop()
})

test('cycle: harvests the grown lattice trees, replants birch, deposits only the net new logs, then expands into the free floor', async () => {
  const r = mk(); const { bot, state } = r
  r.chamber.mark()
  await r.chamber.build(ctx(), { quiet: true })
  const decoy = [[-31, 64, -24], [-31, 65, -24], [-31, 66, -24], [-31, 67, -24]]                         // a player's log pillar on stone: not a tree, never cut
  for (const p of decoy) bot.setBlock(...p, 'birch_log', { axis: 'y' })
  growAll(r)
  const f = state.chamber.farms[0], spots = L.spots(f)
  const res = await r.chamber.cycle(ctx())
  assert.strictEqual(res.status, 'done', JSON.stringify(res))
  assert.strictEqual(res.trees, spots.length, 'every grown lattice tree felled')
  assert.strictEqual(res.logs, spots.length * 6)
  for (const s of spots) assert.strictEqual(blockName(bot, s.x, 65, s.z), 'birch_sapling', `replanted ${s.x},${s.z}`)
  for (const p of decoy) assert.strictEqual(blockName(bot, ...p), 'birch_log', 'the log pillar on stone stands')
  const lg = state.chamber.ledger
  assert.strictEqual(lg.logsHarvested, res.logs); assert.strictEqual(lg.logsDeposited, res.logs)
  assert.strictEqual(bot.chestItems(...CHEST).birch_log, res.logs, 'net new logs in the chamber chest')
  assert.strictEqual(bot.count('birch_log'), 5, 'the 5 logs I carried in stay mine')
  assert.strictEqual(state.chamber.cycle, null, 'the cycle is settled')
  assert.ok(bot.count('birch_sapling') >= r.cfg.chamber.reserveSaplings, 'the sapling reserve survives the cycle')
  assert.ok(res.expanded, `expanded (${state.chamber.waiting})`)
  assert.strictEqual(state.chamber.farms.length, 2)
  const g = state.chamber.farms[1], a = L.bounds(f), b = L.bounds(g)
  assert.ok(b.x1 < a.x0 || b.x0 > a.x1 || b.z1 < a.z0 || b.z0 > a.z1, 'the new block does not overlap the first')
  assert.ok(L.spots(g).every(s => blockName(bot, s.x, 65, s.z) === 'birch_sapling'), 'the new block is planted')
  const lit = (x, z) => { for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) if (blockName(bot, x + dx, 64, z + dz) === 'torch') return true; return false }
  assert.ok(L.torchCells(g).every(t => lit(t.x, t.z)), 'and lit (a torch of the first block within 2 blocks counts: torch, air, air, torch)')
  assert.strictEqual(blockName(bot, -12, 64, -18), 'torch', 'the corner torch against two walls went in too')
  assert.strictEqual(lg.expansions, 1); assert.strictEqual(state.chamber.treesSinceExpand, 0)
  // isolation: nothing of the surface tree farm changed, the chamber's replants and decay visits are tagged
  assert.strictEqual(state.farms.length, 0); assert.strictEqual(state.sites.length, 0); assert.strictEqual(state.lastRun, 0, 'the base routine clock is untouched')
  assert.ok(state.decay.length > 0 && state.decay.every(e => e.scope === 'chamber'))
  assert.ok(state.pending.every(e => e.scope === 'chamber'))
  assert.ok(!r.engine.dueKind() || r.engine.dueKind() !== 'followup' || !state.decay.some(e => !e.scope), 'chamber decay never makes the base routine due')
  for (const s of STORAGE) assert.deepStrictEqual(bot.chestItems(...s), {})
  assertClean(r)
  assert.ok(/Birch chamber: 2 block\(s\)/.test(r.chamber.line()), r.chamber.line())
  r.stop()
})

test('no expansion before production, without spare saplings, or past maxBlocks; the reason is kept for the status line', async () => {
  const r = mk({ config: { chamber: { ...require('../brain/treefarm/config.json').chamber, maxBlocks: 1 } } }); const { state } = r
  r.chamber.mark(); await r.chamber.build(ctx(), { quiet: true })
  const a = await r.chamber.expand(ctx(), state.chamber)
  assert.strictEqual(a.expanded, false); assert.ok(/max 1/.test(a.why))
  r.stop()
  const s = mk(); s.chamber.mark(); await s.chamber.build(ctx(), { quiet: true })
  let e = await s.chamber.expand(ctx(), s.state.chamber)
  assert.ok(!e.expanded && /0 of 2 trees/.test(e.why), e.why)
  s.state.chamber.treesSinceExpand = 3
  s.bot.take('birch_sapling', s.bot.count('birch_sapling'))
  const box = s.bot.chestItems(...CHEST); s.bot.addChest(...CHEST, 54, { dirt: box.dirt, torch: box.torch })      // the chest has no saplings left
  e = await s.chamber.expand(ctx(), s.state.chamber)
  assert.ok(!e.expanded && /above the reserve/.test(e.why), e.why)
  assert.strictEqual(s.state.chamber.farms.length, 1)
  s.stop()
})

test('cancel mid-harvest: the abort goes through, nothing is lost, the next cycle deposits the logs cut before the stop', async () => {
  const r = mk(); const { bot, state } = r
  r.chamber.mark(); await r.chamber.build(ctx(), { quiet: true })
  growAll(r)
  let n = 0, armed = false
  const c = fakeCtx({ checkpoint() { if (armed && ++n > 40) { const e = new Error('cancelled'); e.name = 'AbortError'; throw e } } })
  const baseDig = bot.dig
  bot.dig = async (b, f) => { if (b.name === 'birch_log') armed = true; return baseDig(b, f) }
  await assert.rejects(r.chamber.cycle(c), (e) => e.name === 'AbortError')
  bot.dig = baseDig
  assert.ok(state.chamber.cycle && state.chamber.cycle.base === 5, 'the net-new baseline is kept across the stop')
  assert.strictEqual(state.pillar, null, 'not left up on a pillar')
  const cut = bot.count('birch_log') - 5
  assert.ok(cut > 0, 'some logs were cut before the stop')
  growAll(r)
  const res = await r.chamber.cycle(ctx())
  assert.strictEqual(res.status, 'done')
  assert.strictEqual(bot.count('birch_log'), 5)
  assert.strictEqual(bot.chestItems(...CHEST).birch_log, state.chamber.ledger.logsHarvested, 'every log the farm made is in the chest, the ones from the stopped cycle too')
  assertClean(r)
  r.stop()
})

test('module: opt-in routine "forestry" is off by default (the tree routine too), chat phrases reach the chamber commands', async () => {
  const register = require('../brain/treefarm')
  const r = mk()
  const scheduler = new Scheduler({ graceMs: 300, idleAfterMs: 0 })
  const cmds = [], said = []
  const los = require('../brain/los'), util = require('../brain/util')
  const api = {
    bot: r.bot, PRIORITY, scheduler, say: (t) => said.push(t), goals: r.bot.goals, tryGoto: r.bot.tryGoto, stopNav: () => {}, safehand: r.sh,
    canSee: (t) => los.canSee(r.bot, t), ensureLineOfSight: (o) => los.ensureLineOfSight({ bot: r.bot, goals: r.bot.goals, tryGoto: r.bot.tryGoto, stop: () => {}, ...o }),
    gotoNear: (o) => util.gotoNear({ bot: r.bot, goals: r.bot.goals, tryGoto: r.bot.tryGoto, stop: () => {}, ...o }), depositSmeltables: undefined,
    statePath: (f) => path.join(r.dir, 'm-' + f), log: () => {}, now: Date.now, dir: r.dir, ownerName: 'OGWO',
    commands: { add: (c) => { cmds.push(c); return true }, list: () => cmds, dispatch: () => false }
  }
  const h = register(api)
  assert.strictEqual(scheduler.isEnabled('forestry'), false, 'opt-in')
  assert.strictEqual(scheduler.isEnabled('treefarm'), false, 'the existing default is kept')
  assert.strictEqual(scheduler.routines.get('forestry').priority, PRIORITY.FARM)
  assert.ok(h.onChat('OGWO', 'birch chamber status')); assert.ok(/no birch chamber yet/.test(said.pop()), 'status before marking')
  assert.ok(h.onChat('OGWO', 'birch chamber here')); assert.ok(/Birch chamber marked/.test(said.pop()))
  assert.ok(h.chamber.due(), 'a marked chamber is due for a cycle')
  assert.ok(h.onChat('OGWO', 'chamber routine on')); assert.strictEqual(scheduler.isEnabled('forestry'), true)
  assert.ok(h.onChat('OGWO', 'turn off the chamber routine')); assert.strictEqual(scheduler.isEnabled('forestry'), false)
  const P = register.phrases
  assert.ok(P.CH_BUILD.test('build the birch chamber') && P.CH_WORK.test('work the birch chamber') && P.CH_HERE.test('this is the birch chamber'))
  assert.ok(!P.CH_BUILD.test('build a tree farm') && !P.FARM.test('build the birch chamber') && !P.CHOP.test('work the birch chamber'))
  assert.ok(fs.existsSync(path.join(r.dir, 'm-treefarm-state.json')))
  r.stop()
})

test('the scope belongs to the chamber task only: an engine call made meanwhile from elsewhere still uses the base chests', async () => {
  const r = mk({ inv: { iron_axe: 1 } }); const { bot, engine } = r
  bot.addChest(...STORAGE[0], 54, { dirt: 5 })
  let release
  const gate = new Promise(res => { release = res })
  const scoped = engine.withScope({ id: 'chamber', storage: [CHEST] }, async () => { await gate; return engine.fetch(ctx(), n => n === 'dirt', 2, 'dirt') })
  const outside = await engine.fetch(ctx(), n => n === 'dirt', 3, 'dirt')                 // runs while the chamber task waits inside its scope
  release()
  const inside = await scoped
  assert.strictEqual(outside, 3); assert.strictEqual(inside, 2)
  assert.strictEqual(bot.chestItems(...STORAGE[0]).dirt, 2, 'the unscoped call took from the base chest')
  assert.strictEqual(bot.chestItems(...CHEST).dirt, START.dirt - 2, 'the scoped call took from the chamber chest')
  r.stop()
})
