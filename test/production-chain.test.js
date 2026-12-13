// The CIV production chain end to end in one offline world (#725, #737; builds on #726, #732, #733): birch from the underground chamber ->
// warehouse transfer of logs -> charcoal -> warehouse transfer of charcoal -> a stone brick order. One mock world, one bag, one furnace.
// Real job code throughout: brain/treefarm/chamber.js on the real tree engine, and the charcoal, warehouse and bricks modules driven by their
// chat commands, their scheduler task and their own io over the real autopilot body skills (S.fetch, S.store, S.smelt, S.craft and the skill
// contract). Stand-ins: walking is a teleport to a free standing cell in reach and in view, the furnace and the 2x2 grid apply the game's
// rules at once, and S.wait does not sleep.
// Supplied by the fixture, once, before any job runs: the chamber and its starter chest (birch saplings, dirt, torches), the bot's axe, 5 of
// its own birch logs and 2 starter charcoal, 48 cobblestone in the brick input chest, birch growth on the planted lattice spots, and birch
// leaves dropping a sapling every third leaf. Nothing is added afterwards: a census of every chest, the bag, the furnace and the ground must
// change only by what the jobs report (logs felled, smelted, burnt, crafted).
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Vec3 } = require('vec3')
const { rig, growTree, blockName, fakeCtx, STORAGE } = require('./treefarm.helpers')
const { mcData } = require('./mock-bot')
const { Recipe } = require('prismarine-recipe')('1.21.6')
const los = require('../brain/los')
const L = require('../brain/treefarm/layout')
const createChamber = require('../brain/treefarm/chamber')
const makeSkills = require('../brain/autopilot/skills')
const { SMELT_OF } = makeSkills.consts

const IN = { x0: -32, x1: -12, z0: -32, z1: -18 }
const BED = [-30, 64, -30], TABLE = [-30, 64, -27], CHAMBER_CHEST = [-30, 64, -20]
const STARTER = { birch_sapling: 10, dirt: 24, torch: 48 }
const LOGS = [0, 64, 0], FURNACE = [2, 64, 0], CHARCOAL = [4, 64, 0], FUEL = [6, 64, 0], INPUT = [8, 64, 0], BRICKS = [10, 64, 0]
const CHESTS = [CHAMBER_CHEST, ...STORAGE, LOGS, CHARCOAL, FUEL, INPUT, BRICKS]
const TRACKED = ['birch_log', 'charcoal', 'coal', 'cobblestone', 'stone', 'stone_bricks']
const OWN_LOGS = 5, STARTER_FUEL = 2, FIXTURE_COBBLE = 48
const key = (p) => p.join(',')

function carve(bot) {
  for (let x = IN.x0 - 1; x <= IN.x1 + 1; x++) for (let z = IN.z0 - 1; z <= IN.z1 + 1; z++) {
    bot.setBlock(x, 63, z, 'stone'); bot.setBlock(x, 74, z, 'stone')
    const wall = x === IN.x0 - 1 || x === IN.x1 + 1 || z === IN.z0 - 1 || z === IN.z1 + 1
    for (let y = 64; y < 74; y++) bot.setBlock(x, y, z, wall ? 'stone' : 'air')
  }
  bot.setBlock(-22, 64, IN.z1 + 1, 'air'); bot.setBlock(-22, 65, IN.z1 + 1, 'air')
  bot.setBlock(...BED, 'red_bed'); bot.setBlock(...TABLE, 'crafting_table')
  bot.addChest(...CHAMBER_CHEST, 54, STARTER)
}

function furnaceRules(bot) {
  const boxes = new Map()
  const sim = { burnt: {}, smelted: {}, boxes }
  const PER_FUEL = { coal: 8, charcoal: 8 }
  const nameOf = (type) => mcData.items[type].name
  const view = (s) => (s ? { name: s.name, count: s.count, type: mcData.itemsByName[s.name].id } : null)
  bot.openFurnace = async (block) => {
    const k = key([block.position.x, block.position.y, block.position.z])
    if (bot.blockAt(block.position).name !== 'furnace') throw new Error(`no furnace at ${k}`)
    if (bot.entity.position.distanceTo(block.position.offset(0.5, 0.5, 0.5)) > 5) throw new Error(`too far to open ${k}`)
    bot.assertLos(block, 'open furnace')
    if (!boxes.has(k)) boxes.set(k, { input: null, fuel: null, output: null })
    const f = boxes.get(k)
    let burn = 0
    const run = () => {
      while (f.input && (burn > 0 || f.fuel)) {
        const out = SMELT_OF[f.input.name]
        if (!out || (f.output && (f.output.name !== out || f.output.count >= 64))) break
        if (!burn) {
          if (!PER_FUEL[f.fuel.name]) throw new Error(`fixture furnace burns coal or charcoal, not ${f.fuel.name}`)
          burn = PER_FUEL[f.fuel.name]; sim.burnt[f.fuel.name] = (sim.burnt[f.fuel.name] || 0) + 1
          if (!--f.fuel.count) f.fuel = null
        }
        sim.smelted[f.input.name] = (sim.smelted[f.input.name] || 0) + 1
        if (!--f.input.count) f.input = null
        f.output = { name: out, count: (f.output ? f.output.count : 0) + 1 }
        burn--
      }
    }
    const put = (slot) => async (type, meta, count) => {
      const name = nameOf(type)
      if (bot.count(name) < count) throw new Error(`not enough ${name}`)
      if (f[slot] && f[slot].name !== name) throw new Error(`the ${slot} slot holds ${f[slot].name}`)
      bot.take(name, count)
      f[slot] = { name, count: (f[slot] ? f[slot].count : 0) + count }
      bot.actions.push(['furnace-put', slot, name, count, k])
      run()
    }
    const takeBack = (slot) => async () => {
      const s = f[slot]
      if (!s) return null
      bot.give(s.name, s.count); f[slot] = null
      bot.actions.push(['furnace-take', slot, s.name, s.count, k])
      return view(s)
    }
    return {
      inputItem: () => view(f.input), fuelItem: () => view(f.fuel), outputItem: () => view(f.output),
      putInput: put('input'), putFuel: put('fuel'),
      takeInput: takeBack('input'), takeFuel: takeBack('fuel'), takeOutput: takeBack('output'),
      close() { burn = 0; bot.actions.push(['close', k]) }
    }
  }
  return sim
}

function craftingRules(bot) {
  bot.inventory.count = (id) => bot.count(mcData.items[id].name)
  bot.inventory.slots = []
  bot.recipesAll = (id, meta, table) => Recipe.find(id, meta).filter(r => !r.requiresTable || table)
  bot.recipesFor = (id, meta, min, table) => bot.recipesAll(id, meta, !!table).filter(r => r.delta.every(d => d.count >= 0 || bot.inventory.count(d.id) >= -d.count * (min || 1)))
  bot.craft = async (recipe, times = 1, table) => {
    if (recipe.requiresTable && !table) throw new Error('this recipe needs a crafting table')
    for (const d of recipe.delta) if (d.count < 0 && bot.inventory.count(d.id) < -d.count * times) throw new Error('missing ingredient')
    for (const d of recipe.delta) if (d.count < 0) bot.take(mcData.items[d.id].name, -d.count * times)
    for (const d of recipe.delta) if (d.count > 0) bot.give(mcData.items[d.id].name, d.count * times)
    bot.actions.push(['craft', mcData.items[recipe.result.id].name, recipe.result.count * times])
  }
}

function bodySkills(bot, dir) {
  bot.clickWindow = async () => {}
  bot.closeWindow = () => {}
  bot.findBlock = ({ matching, maxDistance = 16 }) => {
    const me = bot.entity.position
    const found = bot.findBlocks({ matching, maxDistance, count: 1e6 }).sort((a, b) => a.distanceTo(me) - b.distanceTo(me))
    return found.length ? bot.blockAt(found[0]) : null
  }
  const api = { statePath: (f) => path.join(dir, f), log() {}, say() {}, safehand: { ensureSafeForMove: async () => {} } }
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  S.wait = async () => {}
  S.resyncInventory = async () => {}
  const air = (c) => bot.blockAt(c).name === 'air'
  const standable = (c) => air(c) && air(c.offset(0, 1, 0)) && bot.blockAt(c.offset(0, -1, 0)).boundingBox === 'block'
  S.goto = async (goal) => {
    const t = goal.pos || goal
    const target = new Vec3(Math.floor(t.x), Math.floor(t.y), Math.floor(t.z))
    const block = bot.blockAt(target)
    const cells = []
    for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) for (let dy = -1; dy <= 1; dy++) {
      const c = target.offset(dx, dy, dz)
      if (!standable(c)) continue
      const feet = c.offset(0.5, 0, 0.5)
      if (los.eyeOf(bot, feet).distanceTo(target.offset(0.5, 0.5, 0.5)) > 4.2) continue
      cells.push({ feet, d: feet.distanceTo(target) })
    }
    cells.sort((a, b) => a.d - b.d)
    const spot = cells.find(c => bot.losFrom(los.eyeOf(bot, c.feet), block))
    if (!spot) return { ok: false, why: 'no standing cell in reach and in view' }
    bot.entity.position = spot.feet
    bot.actions.push(['walk', key([target.x, target.y, target.z])])
    return { ok: true }
  }
  return S
}

function moduleHost(bot, dir) {
  const said = [], submitted = [], cmds = [], routines = []
  let clock = 1e9
  const api = {
    bot, PRIORITY: { FURNACE: 30, FURNACE_IDLE: 9 },
    scheduler: { submit: (t) => { submitted.push(t); return t }, cancel: () => {}, routine: (r) => routines.push(r) },
    say: (t) => said.push(t), log: () => {}, statePath: (f) => path.join(dir, f), now: () => clock,
    warehouseBook: path.join(dir, 'shared', 'warehouse-book.json'),
    commands: { add: (c) => cmds.push(c) }
  }
  const chat = (text) => {
    const c = cmds.find(x => x.match('Player', text))
    assert.ok(c, `no module answers "${text}"`)
    c.run('Player', text, text)
    return said.at(-1)
  }
  const runQueued = async () => {
    const t = submitted.shift()
    assert.ok(t, 'a task was queued')
    await t.run(fakeCtx())
    assert.strictEqual(submitted.length, 0)
    return said.at(-1)
  }
  return { api, said, routines, chat, runQueued, advance: (ms) => { clock += ms } }
}

function world() {
  const r = rig({ pos: [-21.5, 64, -25.5], inv: { iron_axe: 1, birch_log: OWN_LOGS, charcoal: STARTER_FUEL }, depositStub: false })
  const { bot } = r
  carve(bot)
  bot.addChest(...LOGS, 27, {}); bot.addChest(...CHARCOAL, 27, {}); bot.addChest(...FUEL, 27, {})
  bot.addChest(...INPUT, 27, { cobblestone: FIXTURE_COBBLE }); bot.addChest(...BRICKS, 27, {})
  bot.setBlock(...FURNACE, 'furnace')
  const baseDig = bot.dig
  let leaves = 0
  bot.dig = async (b, f) => { const leaf = b.name === 'birch_leaves'; await baseDig(b, f); if (leaf && ++leaves % 3 === 0) bot.addItemEntity(b.position.x + 0.5, b.position.y + 0.5, b.position.z + 0.5, 'birch_sapling', 1) }
  const furnace = furnaceRules(bot)
  craftingRules(bot)
  const lateFixtures = []
  const baseAddChest = bot.addChest
  let sealed = false
  bot.addChest = (...a) => { if (sealed) lateFixtures.push(['addChest', ...a.slice(0, 3)]); return baseAddChest(...a) }
  const chamber = createChamber({ bot, goals: bot.goals, say: (t) => r.said.push(t), config: r.cfg, state: r.state, save: r.save, now: Date.now, engine: r.engine })
  const census = () => {
    const t = Object.fromEntries(TRACKED.map(n => [n, 0]))
    const add = (n, c) => { if (n in t) t[n] += c }
    for (const it of bot.inventory.items()) add(it.name, it.count)
    for (const p of CHESTS) for (const [n, c] of Object.entries(bot.chestItems(...p))) add(n, c)
    for (const f of furnace.boxes.values()) for (const s of [f.input, f.fuel, f.output]) if (s) add(s.name, s.count)
    for (const e of Object.values(bot.entities)) if (e.name === 'item') add(e.itemName, e.itemCount)
    return t
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chain-'))
  const host = moduleHost(bot, dir)
  const w = { r, bot, chamber, furnace, census, dir, host, lateFixtures, modules: null }
  w.seal = () => { sealed = true }
  w.chest = (p, name) => bot.chestItems(...p)[name] || 0
  w.since = (mark) => bot.actions.slice(mark)
  return w
}

const W = { prevRegistry: process.env.BOT_REGISTRY }
let w

test.before(() => {
  w = world()
  process.env.BOT_REGISTRY = path.join(w.dir, 'no-registry.json')
})
test.after(() => {
  if (W.prevRegistry === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = W.prevRegistry
  if (w) { w.r.stop(); try { w.bot.emit('end') } catch {} }
})

const growAll = () => {
  for (const f of w.r.state.chamber.farms) for (const s of L.spots(f)) {
    const y = f.spotY[`${s.x},${s.z}`]
    if (/sapling/.test(blockName(w.bot, s.x, y, s.z))) growTree(w.bot, { x: s.x, z: s.z, h: 6, species: 'birch', y0: y })
  }
}

test('1. chamber harvest: the farm is built from the starter chest, grown trees are felled and only the net new logs reach the chamber chest', async () => {
  const { bot, chamber, census } = w
  assert.ok(chamber.mark().ok)
  const built = await chamber.build(fakeCtx(), { quiet: true })
  assert.ok(built.ok && built.created, JSON.stringify(built))
  growAll()
  w.seal()
  W.start = census()
  assert.deepStrictEqual(W.start, { birch_log: OWN_LOGS, charcoal: STARTER_FUEL, coal: 0, cobblestone: FIXTURE_COBBLE, stone: 0, stone_bricks: 0 }, 'only fixture items before the first job')
  const res = await chamber.cycle(fakeCtx())
  assert.strictEqual(res.status, 'done', JSON.stringify(res))
  const spots = L.spots(w.r.state.chamber.farms[0]).length
  assert.strictEqual(res.trees, spots)
  assert.strictEqual(res.logs, spots * 6)
  const lg = w.r.state.chamber.ledger
  assert.strictEqual(lg.logsHarvested, res.logs); assert.strictEqual(lg.logsDeposited, res.logs)
  assert.strictEqual(w.chest(CHAMBER_CHEST, 'birch_log'), res.logs, 'earned: the felled logs, in the chamber chest')
  assert.strictEqual(bot.count('birch_log'), OWN_LOGS, 'the bot\'s own logs are not production and stay in its bag')
  assert.strictEqual(bot.count('charcoal'), STARTER_FUEL)
  const after = census()
  assert.deepStrictEqual(after, { ...W.start, birch_log: OWN_LOGS + res.logs }, 'the only change is the felled logs')
  for (const s of STORAGE) assert.deepStrictEqual(bot.chestItems(...s), {}, 'the base chests are not part of the chain')
  W.harvested = res.logs
  W.afterHarvest = after
})

test('2. warehouse transfer: the chamber chest restocks the charcoal log chest to its level by chat, then a second start does nothing', async () => {
  const { bot, host, census } = w
  bot._ap = { S: bodySkills(bot, w.dir) }
  w.modules = {
    warehouse: require('../brain/warehouse')(host.api),
    charcoal: require('../brain/charcoal')(host.api),
    bricks: require('../brain/bricks')(host.api)
  }
  host.chat(`warehouse chest ${CHAMBER_CHEST.join(' ')}`)
  host.chat(`restock ${LOGS.join(' ')} birch_log 16`)
  host.chat('warehouse start')
  const mark = bot.actions.length
  const said = await host.runQueued()
  assert.match(said, /Restock stocked: delivered 16/)
  assert.strictEqual(w.chest(LOGS, 'birch_log'), 16)
  assert.strictEqual(w.chest(CHAMBER_CHEST, 'birch_log'), W.harvested - 16)
  assert.strictEqual(bot.count('birch_log'), OWN_LOGS, 'nothing carried after the transfer; the bot\'s own logs were never delivered')
  const moves = w.since(mark).filter(a => a[0] === 'withdraw' || a[0] === 'deposit')
  assert.deepStrictEqual(moves.map(a => [a[0], a[1], a[2], a[3]]), [['withdraw', 'birch_log', 16, key(CHAMBER_CHEST)], ['deposit', 'birch_log', 16, key(LOGS)]])
  const st = w.modules.warehouse.status()
  assert.deepStrictEqual({ ...st.totals }, { taken: 16, delivered: 16, returned: 0, lost: 0, shortTaken: 0 })
  assert.deepStrictEqual(w.modules.warehouse.book.active(), [], 'every reservation settled')
  assert.deepStrictEqual(census(), W.afterHarvest, 'a transfer moves items, it makes none')
  host.chat('warehouse start')
  const again = bot.actions.length
  assert.match(await host.runQueued(), /Restock stocked: delivered 0/)
  assert.ok(!w.since(again).some(a => a[0] === 'withdraw' || a[0] === 'deposit'), 'satisfied: nothing is taken or stored')
})

test('3. charcoal: the transferred logs and the starter fuel become charcoal; only the net made is stored and a second start does nothing', async () => {
  const { bot, host, census, furnace } = w
  host.chat(`charcoal logs ${LOGS.join(' ')}`); host.chat(`charcoal output ${CHARCOAL.join(' ')}`); host.chat(`charcoal furnace ${FURNACE.join(' ')}`)
  host.chat('charcoal start 14')
  const said = await host.runQueued()
  assert.match(said, /Charcoal target/)
  const st = w.modules.charcoal.status()
  assert.deepStrictEqual({ ...st.totals }, { logs: 16, produced: 16, fuelUsed: 2, net: 14, deposited: 14, fetched: 16 })
  assert.strictEqual(w.chest(CHARCOAL, 'charcoal'), 14, 'earned: the net charcoal, in the output chest')
  assert.strictEqual(bot.count('charcoal'), STARTER_FUEL, 'the restart reserve is in the bag, not credited')
  assert.strictEqual(w.chest(LOGS, 'birch_log'), 0)
  assert.strictEqual(bot.count('birch_log'), OWN_LOGS, 'the bot\'s own logs were never smelted')
  assert.deepStrictEqual(furnace.smelted, { birch_log: 16 }); assert.deepStrictEqual(furnace.burnt, { charcoal: 2 })
  const f = furnace.boxes.get(key(FURNACE))
  assert.ok(!f.input && !f.fuel && !f.output, 'the furnace is left empty')
  const now = census()
  assert.deepStrictEqual(now, { ...W.afterHarvest, birch_log: W.afterHarvest.birch_log - 16, charcoal: STARTER_FUEL + 16 - 2 })
  host.chat('charcoal start 14')
  const again = bot.actions.length
  assert.match(await host.runQueued(), /Charcoal target: the output chest holds 14\/14/)
  assert.ok(!w.since(again).some(a => a[0] === 'withdraw' || a[0] === 'furnace-put'), 'satisfied: no logs taken, nothing smelted')
  W.afterCharcoal = now
})

test('4. warehouse transfer: earned charcoal moves from the charcoal output chest to the brick fuel chest', async () => {
  const { bot, host, census } = w
  host.chat(`restock drop ${LOGS.join(' ')} birch_log`)
  host.chat(`warehouse forget ${CHAMBER_CHEST.join(' ')}`)
  host.chat(`warehouse chest ${CHARCOAL.join(' ')}`)
  host.chat(`restock ${FUEL.join(' ')} charcoal 6`)
  host.chat('warehouse start')
  assert.match(await host.runQueued(), /Restock stocked: delivered 6/)
  assert.strictEqual(w.chest(FUEL, 'charcoal'), 6)
  assert.strictEqual(w.chest(CHARCOAL, 'charcoal'), 8)
  assert.strictEqual(bot.count('charcoal'), STARTER_FUEL, 'the bag reserve was not delivered as warehouse stock')
  assert.deepStrictEqual(census(), W.afterCharcoal)
  host.chat('warehouse start')
  const again = bot.actions.length
  assert.match(await host.runQueued(), /delivered 0/)
  assert.ok(!w.since(again).some(a => a[0] === 'withdraw' || a[0] === 'deposit'))
})

test('5. stone brick order uses transferred charcoal without spending restart fuel', async () => {
  const { bot, host, census, furnace } = w
  host.chat(`bricks input ${INPUT.join(' ')}`); host.chat(`bricks output ${BRICKS.join(' ')}`)
  host.chat(`bricks furnace ${FURNACE.join(' ')}`); host.chat(`bricks fuel ${FUEL.join(' ')}`)
  host.chat('bricks order 48')
  const mark = bot.actions.length
  const said = await host.runQueued()
  assert.match(said, /Bricks target/)
  const st = w.modules.bricks.status()
  assert.strictEqual(st.open, true, 'the order stays open for new demand')
  assert.deepStrictEqual({ ...st.totals }, { fetchedStone: 0, fetchedCobble: 48, fetchedFuel: 6, smelted: 48, fuelUsed: 6, crafted: 48, stoneUsed: 48, deposited: 48, returned: 0 })
  assert.strictEqual(w.chest(BRICKS, 'stone_bricks'), 48, 'earned: the order, in the output chest')
  assert.strictEqual(w.chest(INPUT, 'cobblestone'), 0)
  assert.strictEqual(w.chest(FUEL, 'charcoal'), 0, 'the transferred charcoal was burnt')
  assert.strictEqual(bot.count('charcoal'), STARTER_FUEL)
  assert.ok(!bot.count('stone') && !bot.count('cobblestone') && !bot.count('stone_bricks'), 'no job input or output left in the bag')
  assert.deepStrictEqual(furnace.smelted, { birch_log: 16, cobblestone: 48 }); assert.deepStrictEqual(furnace.burnt, { charcoal: 8 })
  assert.ok(w.since(mark).filter(a => a[0] === 'craft').every(a => a[1] === 'stone_bricks'))
  assert.ok(!w.since(mark).some(a => a[0] === 'place'), 'no crafting table or furnace was placed')
  const now = census()
  assert.deepStrictEqual(now, { ...W.afterCharcoal, charcoal: W.afterCharcoal.charcoal - 6, cobblestone: 0, stone_bricks: 48 })
  W.afterBricks = now
})

test('6. satisfied: no job does more work; the census balances against the supplied fixtures and the reported work', async () => {
  const { bot, host, census, chamber } = w
  const mark = bot.actions.length
  const routine = host.routines.find(r => r.name === 'bricks')
  assert.strictEqual(routine.due(), false, 'the new-demand check waits 20 minutes')
  host.advance(20 * 60000)
  assert.strictEqual(routine.due(), true)
  const before = host.said.length
  await routine.make().run(fakeCtx())
  assert.strictEqual(host.said.length, before, 'an idle check that found the order met says nothing')
  const res = await chamber.cycle(fakeCtx())
  assert.strictEqual(res.status, 'done'); assert.strictEqual(res.trees, 0); assert.strictEqual(res.logs, 0)
  const work = w.since(mark).filter(a => ['withdraw', 'deposit', 'furnace-put', 'craft', 'dig', 'place'].includes(a[0]))
  assert.deepStrictEqual(work, [], 'nothing taken, stored, smelted, crafted, dug or placed')
  assert.deepStrictEqual(census(), W.afterBricks)
  const end = census()
  const made = { birch_log: W.harvested - 16, charcoal: 16 - 8, cobblestone: -48, stone: 48 - 48, stone_bricks: 48 }
  for (const n of Object.keys(made)) assert.strictEqual(end[n] - W.start[n], made[n], `${n}: fixture + felled/smelted/crafted - used`)
  assert.deepStrictEqual(w.lateFixtures, [], 'no chest was added or restocked once the jobs started')
  assert.strictEqual(bot.losViolations.length, 0, 'every container was opened in view')
  assert.strictEqual(Object.values(bot.entities).filter(e => e.name === 'item').length, 0, 'no item piles')
  const ledger = {
    supplied: { birch_log: OWN_LOGS, charcoal: STARTER_FUEL, cobblestone: FIXTURE_COBBLE },
    earned: { logsInChamberChest: w.r.state.chamber.ledger.logsDeposited, charcoalStored: w.modules.charcoal.status().totals.deposited, bricksStored: w.modules.bricks.status().totals.deposited }
  }
  assert.deepStrictEqual(ledger.earned, { logsInChamberChest: W.harvested, charcoalStored: 14, bricksStored: 48 })
})

test('7. skills verify gross pickup separately from net gain', () => {
  const records = w.bot._ap.S.contract.history()
  const tally = {}
  for (const record of records) tally[record.skill] = (tally[record.skill] || 0) + 1
  assert.deepStrictEqual(tally, { fetch: 10, store: 7, craft: 3, smelt: 5 })
  assert.ok(records.every(record => record.status === 'success' && record.verified === 'checked'))
  const batches = records.filter(record => record.skill === 'smelt' && record.evidence.out === 'charcoal')
  assert.strictEqual(batches.length, 2)
  for (const batch of batches) {
    assert.strictEqual(batch.evidence.gain, 8)
    assert.deepStrictEqual(batch.evidence.inv, { birch_log: -8, charcoal: 7 })
  }
})

test('8. restart on the remaining harvest without new starter fuel', async () => {
  const { host, bot, census } = w
  host.chat(`restock drop ${FUEL.join(' ')} charcoal`)
  host.chat(`warehouse forget ${CHARCOAL.join(' ')}`)
  host.chat(`warehouse chest ${CHAMBER_CHEST.join(' ')}`)
  host.chat(`restock ${LOGS.join(' ')} birch_log 8`)
  host.chat('warehouse start')
  assert.match(await host.runQueued(), /delivered 8/)
  host.chat('charcoal start 15')
  assert.match(await host.runQueued(), /Charcoal target/)
  assert.strictEqual(w.chest(CHARCOAL, 'charcoal'), 15)
  assert.strictEqual(bot.count('charcoal'), STARTER_FUEL)
  assert.deepStrictEqual(census(), { ...W.afterBricks, birch_log: W.afterBricks.birch_log - 8, charcoal: W.afterBricks.charcoal + 7 })
  assert.deepStrictEqual(w.lateFixtures, [])
})
