'use strict'
// Live LAN 62616 (Wave 11A): wood on Walter's Earth map and the iron delivery's plank fuel.
//
// Part 1, wood-stock and the tree memory (brain/autopilot/plan.js) on the REAL mineflayer-pathfinder, prismarine-physics, the Navigator,
// the real autopilot body skills (S.goto, S.chopTree, S.mine, S.seen, brain/los.js sight) over test/reach.helpers.js (dig: reach + time,
// the block's drop goes to the bag). Every walk is plain (dig: false, escalate: false) and asserted so; nothing is dug but wood.
//   - Earth-map trunks are oak_wood / stripped_spruce_wood (99 of 206 live wood pickups). The step's scan, its grove and tree memory, the
//     tree timer and the scout's "trees known" check read /_log$/ and saw none of them.
//   - The scan lists logs nearest to home first: from a hill, a valley tree's first log is its top. GoalNear(top, 3) never arrives from the
//     ground; the walk ends beside the trunk (live: 18 goto partial, mostly from 3 left 1, and 12 timeouts) and the tree was banned uncut.
//   - A trunk whose base stands on a ledge: no plain walk gets within 3 of it, but the walk ends with the wood in reach.
// Part 2, brain/autopilot/expedition.js deliver(): a delivery whose fuel is a stripped log asked for stripped_oak_planks (no such item) and
// failed the whole turn. Driven over the real S.craft (nearbyOnce path) with mineflayer's craft plugin recipes. That path knows planks from
// the plain log only (minecraft-data 1.21.6 lists no tag recipes, and nearbyOnce does not add plankvariants.js), so the plank upgrade
// stays for plain logs; every other wood skips it and burns as it is in the same turn.
// NOT modelled: leaves and canopy (bare trunks), item entities (drops go straight to the bag), chunk loading, live latency.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')
const { setup } = require('./reach.helpers')
const { CHARCOAL_LOGS } = require('../brain/autopilot/timber')

function tmpRegistry(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const previous = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  t.after(() => {
    if (previous === undefined) delete process.env.BOT_REGISTRY
    else process.env.BOT_REGISTRY = previous
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

// mineflayer's findBlocks contract (lib/plugins/blocks.js): `point` honoured, nearest to that point first
function installFindBlocks(bot) {
  const scan = bot.findBlocks
  bot.findBlocks = (options = {}) => {
    const point = (options.point || bot.entity.position).floored(), max = options.maxDistance || 16
    const saved = bot.entity.position
    bot.entity.position = point.offset(0.5, 0, 0.5)
    let found
    try { found = scan({ ...options, maxDistance: max + 2, count: 100000 }) } finally { bot.entity.position = saved }
    return found.filter(p => p.distanceTo(point) <= max).sort((a, b) => a.distanceTo(point) - b.distanceTo(point)).slice(0, options.count || 1)
  }
  bot.findBlock = (options) => { const [p] = bot.findBlocks({ ...options, count: 1 }); return p ? bot.blockAt(p) : null }
}

// ================================================================ Part 1: wood-stock in the real-nav lab ================================================================

async function woodLab(t, build, { pos = [0.5, 64, 0.5], home = [0, 64, 0], state = {} } = {}) {
  const dir = tmpRegistry(t, 'wood-11a-')
  const r = await setup(build, { pos, items: { stone_axe: 1, bread: 16 }, digTicks: 4 })
  t.after(() => r.close())
  const { bot, nav, sim } = r
  bot.world.getBlockStateId = p => bot.blockAt(p)?.stateId
  bot.clickWindow = async () => {}
  bot._equipWrapped = 4
  bot.inventory.emptySlotCount = () => 30
  installFindBlocks(bot)
  const api = { statePath: f => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) }, nav: { nav, reach: nav.reach, goto: (g, o) => nav.goto(g, o) } }
  const S = require('../brain/autopilot/skills')({ bot, api, log() {} })
  t.after(() => { clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer) })
  const G = require('../brain/autopilot/goals')(S, {}, api, () => {})
  t.after(() => G.dispose?.())
  G.state.home = home
  Object.assign(G.state, state)
  // plan.js starts its sighting timers with setInterval: keep them, so a test runs the tree timer by hand (and nothing fires on its own)
  const intervals = [], realInterval = global.setInterval
  global.setInterval = (fn, ms) => { const h = { fn, ms, unref() { return h }, ref() { return h }, hasRef: () => false }; intervals.push(h); return h }
  try { require('../brain/autopilot/plan')(G, S, {}, api, () => {}) } finally { global.setInterval = realInterval }
  const step = G.steps.find(s => s.id === 'wood-stock')
  const walks = [], goto = S.goto
  S.goto = async (goal, opts = {}) => {
    const from = sim.cell().toArray(), result = await goto(goal, opts)
    walks.push({ goal: [goal.x, goal.y, goal.z], dig: !!opts.dig, escalate: opts.escalate, ok: result.ok, err: result.err, from, end: sim.cell().toArray() })
    return result
  }
  async function run(maxTicks = 12000) {
    S.stepDeadline = Date.now() + step.budget
    let done = false
    const pass = step.run().finally(() => { done = true })
    const ticks = sim.run(() => done, maxTicks)
    await Promise.race([pass, ticks])
    await ticks
    assert.ok(done, 'wood-stock did not finish in ' + maxTicks + ' ticks: ' + JSON.stringify({ walks, at: sim.cell().toArray() }))
    return pass
  }
  const plain = () => { for (const w of walks) assert.deepEqual([w.dig, w.escalate], [false, false], 'a plain walk: ' + JSON.stringify(w)) }
  const onlyWood = () => { for (const d of r.log.dug) assert.match(d, /^(stripped_)?[a-z_]+_(log|wood)@/, 'only wood is cut: ' + d) }
  return { ...r, S, G, state: G.state, step, walks, run, plain, onlyWood, intervals }
}

const column = (sim, x, z, y0, n, name) => { for (let y = y0; y < y0 + n; y++) sim.set(x, y, z, name) }
const standing = (sim, x, z, y0, n) => Array.from({ length: n }, (_, i) => sim.blockName(x, y0 + i, z)).filter(b => b !== 'air').length

// a flat stone field; a 6-high stone wall at x 6 (z -10..10) hides what stands behind it from the start at the origin; the walk goes round it
function field(sim, { wallX = 6 } = {}) {
  sim.floor(-38, -20, 40, 20, 63)
  sim.fill(wallX, 64, -10, wallX, 69, 10, 'stone')
}

test('wood-stock walks to an Earth-map oak_wood trunk the scan finds behind a wall, and cuts it', async t => {
  const r = await woodLab(t, sim => { field(sim); column(sim, 12, 0, 64, 5, 'oak_wood') })
  const ok = await r.run()
  t.diagnostic(JSON.stringify({ walks: r.walks, dug: r.log.dug, why: r.G.stepWhy }))
  assert.equal(ok, true, 'the run got wood: ' + r.G.stepWhy)
  assert.equal(standing(r.sim, 12, 0, 64, 5), 0, 'the oak_wood trunk is cut')
  assert.ok(r.S.count('oak_wood') >= 5, 'the wood is in the bag')
  r.plain(); r.onlyWood()
})

test('a grove trunk of oak_wood goes first, before a nearer natural one', async t => {
  const r = await woodLab(t, sim => {
    field(sim)
    column(sim, 10, -6, 64, 4, 'oak_wood')                       // natural, 11.7 from home
    column(sim, 14, 8, 64, 4, 'oak_wood')                        // the grove tree, 16.1 from home
  }, { state: { grove: [[14, 64, 8]] } })
  const ok = await r.run()
  t.diagnostic(JSON.stringify({ walks: r.walks, dug: r.log.dug }))
  assert.equal(ok, true, 'the run got wood: ' + r.G.stepWhy)
  assert.equal(standing(r.sim, 14, 8, 64, 4), 0, 'the grove tree was felled')
  assert.deepEqual(r.walks[0].goal, [14, 64, 8], 'the first walk went to the grove tree')
  assert.ok(r.log.dug[0].startsWith('oak_wood@14,64,8'), 'the grove tree was the first cut: ' + JSON.stringify(r.log.dug))
  r.plain(); r.onlyWood()
})

test('a remembered stripped_spruce_wood trunk beyond the scan from home is walked to and cut', async t => {
  // home far to the west: the scan (64 from home) misses the trunk at x 30; the tree memory (st.treeSeen) has it, at a middle log
  const r = await woodLab(t, sim => { field(sim, { wallX: 27 }); column(sim, 32, 0, 64, 5, 'stripped_spruce_wood') },
    { pos: [22.5, 64, 0.5], home: [-38, 64, 0], state: { treeSeen: [[32, 66, 0, Date.now()]] } })
  const ok = await r.run()
  t.diagnostic(JSON.stringify({ walks: r.walks, dug: r.log.dug, why: r.G.stepWhy }))
  assert.equal(ok, true, 'the run got wood: ' + r.G.stepWhy)
  assert.equal(standing(r.sim, 32, 0, 64, 5), 0, 'the remembered trunk is cut')
  r.plain(); r.onlyWood()
})

test('from a hill, a valley tree is walked to at its base: every walk arrives (no partial walk, no timeout) and the tree is cut', async t => {
  // home on a 6-high hill (x <= 5, feet y 70), a staircase down to the valley floor (feet y 64) at x 11; the tree at x 16 (logs y 64..69),
  // hidden from the hill by an 8-high wall at x 13 with a way round at z 7. The scan's first log of that tree from home is its top (y 69).
  const r = await woodLab(t, sim => {
    sim.floor(-20, -20, 40, 20, 63)
    sim.fill(-20, 64, -20, 5, 69, 20, 'stone')
    for (let x = 6; x <= 10; x++) sim.fill(x, 64, -20, x, 74 - x - 1, 20, 'stone')       // steps: x 6 top y 68 ... x 10 top y 64
    sim.fill(13, 64, -6, 13, 71, 6, 'stone')
    column(sim, 16, 0, 64, 6, 'oak_wood')
  }, { pos: [0.5, 70, 0.5], home: [0, 70, 0] })
  assert.ok(r.bot.findBlocks({ matching: [r.bot.registry.blocksByName.oak_wood.id], point: new Vec3(0, 70, 0), maxDistance: 64, count: 1 })[0].y === 69,
    'the scan lists the top log first (the live case)')
  const ok = await r.run()
  t.diagnostic(JSON.stringify({ walks: r.walks, dug: r.log.dug, why: r.G.stepWhy }))
  assert.equal(ok, true, 'the run got wood: ' + r.G.stepWhy)
  assert.deepEqual(r.walks.filter(w => !w.ok), [], 'no walk ended short of its goal')
  assert.equal(standing(r.sim, 16, 0, 64, 6), 0, 'the valley tree is cut')
  r.plain(); r.onlyWood()
})

test('a trunk on a 4-high ledge: the walk cannot get within 3, ends beside it, and the wood in reach is still cut', async t => {
  // a 1x1 dirt pillar (y 64..67) under the trunk (oak_wood y 68..72), behind the wall at x 6. The navigator counts a walk as arrived
  // when the goal holds at the feet or one block up or down, so a 3-high ledge is reached; at 4 no standing cell is within 3 of the base log.
  const r = await woodLab(t, sim => {
    field(sim)
    sim.fill(16, 64, 0, 16, 67, 0, 'dirt')
    column(sim, 16, 0, 68, 5, 'oak_wood')
  })
  const ok = await r.run()
  t.diagnostic(JSON.stringify({ walks: r.walks, dug: r.log.dug, why: r.G.stepWhy }))
  assert.equal(ok, true, 'the run got wood: ' + r.G.stepWhy)
  assert.deepEqual([r.walks[0].goal, r.walks[0].ok], [[16, 68, 0], false], 'the walk to the trunk base did not arrive (the live partial walk)')
  assert.ok(Math.hypot(r.walks[0].end[0] - 16, r.walks[0].end[2] - 0) <= 2, 'it ended beside the trunk: ' + JSON.stringify(r.walks[0]))
  assert.ok(r.log.dug.some(d => d.startsWith('oak_wood@16,68,0')), 'the lowest log was cut from beside the ledge: ' + JSON.stringify(r.log.dug))
  r.plain(); r.onlyWood()
  assert.ok(!r.log.dug.some(d => d.startsWith('dirt')), 'the ledge is not dug')
})

test('the tree timer remembers Earth-map wood trunks it sees (and still not wood deep below home)', async t => {
  const r = await woodLab(t, sim => {
    sim.floor(-20, -20, 40, 20, 63); column(sim, 8, 3, 64, 4, 'oak_wood'); column(sim, -9, -5, 64, 3, 'stripped_spruce_wood')
    column(sim, 3, -3, 44, 3, 'oak_wood')                       // a mineshaft's wood in a cave 20 below home: not a tree
  })
  const timers = r.intervals.filter(h => h.ms === 20000)
  assert.ok(timers.length >= 1, 'plan.js starts the 20 s tree timer')
  r.state.treeSeen = []
  for (const h of timers) h.fn()
  const cols = (r.state.treeSeen || []).map(q => q[0] + ',' + q[2]).sort()
  assert.deepEqual(cols, ['-9,-5', '8,3'], 'both wood trunks are remembered: ' + JSON.stringify(r.state.treeSeen))
})

test('the scout does not set out while a remembered Earth-map trunk still stands', async t => {
  const r = await woodLab(t, sim => { sim.floor(-20, -20, 40, 20, 63); column(sim, 8, 3, 64, 4, 'stripped_spruce_wood') })
  const scout = r.G.steps.find(s => s.id === 'scout')
  r.state.treeSeen = [[8, 65, 3, Date.now()]]
  assert.equal(scout.need(), false, 'a known trunk stands 9 blocks away: no supply trip')
  r.sim.fill(8, 64, 3, 8, 67, 3, 'air')
  assert.equal(scout.need(), true, 'control: once that trunk is gone (and the bag has no wood) the scout is due')
})

// ================================================================ Part 2: expedition deliver() plank fuel ================================================================

const version = '1.21.6'
const registry = require('minecraft-data')(version)
const Item = require('prismarine-item')(version)
const windows = require('prismarine-windows')(version)

// a bag with 6 raw iron of cargo and `logs` of one wood; a visible table beside the bot; the real S.craft over mineflayer's recipes
function deliveryRig(t, wood, logs = 3) {
  const dir = tmpRegistry(t, 'deliver-11a-')
  const bot = Object.assign(new EventEmitter(), {
    version, registry, clickWindow() {}, equip() {}, unequip() {}, username: 'Synthetic', _placed: { v: 1 },
    health: 20, food: 20, time: { day: 3, timeOfDay: 5000 }, game: { dimension: 'overworld' },
    entity: { position: new Vec3(0.5, 64, 0.5), onGround: true }, pathfinder: { setMovements() {}, setGoal() {} },
    inventory: windows.createWindow(0, 'minecraft:inventory', 'Inventory'),
    findBlock: () => null, findBlocks: () => [], blockAt: position => ({ name: 'air', position, boundingBox: 'empty' })
  })
  function add(name, count = 1) {
    if (!count) return
    const it = new Item(registry.itemsByName[name].id, count)
    const stack = bot.inventory.items().find(i => i.name === name && i.count + count <= it.stackSize)
    if (stack) { stack.count += count; return }
    bot.inventory.updateSlot(bot.inventory.firstEmptyInventorySlot(), it)
  }
  add('raw_iron', 6); add(wood, logs); add('bread', 8)
  const api = { statePath: f => path.join(dir, f), now: () => Date.now(), profile: { get: () => ({ role: 'hillclimber', steps: null }) }, log() {} }
  const S = require('../brain/autopilot/skills')({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  require('mineflayer/lib/plugins/craft')(bot)
  bot.craft = async (recipe, times) => {                     // the server's answer to a valid recipe: the delta lands in the bag
    for (const d of recipe.delta) {
      if (d.count > 0) { add(registry.items[d.id].name, d.count * times); continue }
      let left = -d.count * times
      for (const item of S.items().filter(it => it.type === d.id)) {
        const n = Math.min(left, item.count); left -= n; item.count -= n
        if (!item.count) bot.inventory.updateSlot(item.slot, null)
      }
      assert.equal(left, 0)
    }
  }
  const table = { name: 'crafting_table', position: new Vec3(1, 64, 0) }
  S.tableNear = () => table
  S.canSee = () => true
  S.resyncInventory = async () => {}
  const crafts = [], craft = S.craft
  S.craft = async (name, count, o) => { crafts.push(name); return craft(name, count, o) }
  const smelts = []
  S.smelt = async (input, n) => {                            // a furnace run: n items, on whatever fuel the plan picks for n
    const fuel = S.fuelPlan(n)
    smelts.push({ n, fuel: fuel && fuel.name })
    const done = Math.min(n, fuel ? Math.floor(fuel.per * fuel.have) : 0)
    for (const it of S.items().filter(i => i.name === input)) { const k = Math.min(done, it.count); it.count -= k; if (!it.count) bot.inventory.updateSlot(it.slot, null) }
    add('iron_ingot', done)
    return done
  }
  S.ctx = { aborted: false, checkpoint() {}, onAbort: () => () => {} }
  S.stepDeadline = Date.now() + 240000
  const trip = { stage: 'deliver', at: 0, baseline: 0, cargo: 6, delivered: 0 }
  const marks = []
  const G = {
    fails: {}, survivalDue: () => false, dayCount() {}, note() {}, stepWhy: null,
    mission: { shipment: () => trip, recordShipment(tr, stage, why) { tr.stage = stage; marks.push([stage, why]) } }
  }
  const home = () => new Vec3(0.5, 64, 0.5)
  const route = require('../brain/autopilot/expedition').route(G, S, null, home)
  return { S, bot, G, trip, route, crafts, smelts, marks }
}

test('control: a plain oak_log fuel becomes four oak_planks and the whole shipment of six smelts in one turn', async t => {
  const r = deliveryRig(t, 'oak_log')
  assert.equal(await r.route.deliver(r.trip), true)
  assert.deepEqual(r.crafts, ['oak_planks'])
  assert.deepEqual(r.smelts, [{ n: 6, fuel: 'oak_planks' }])
  assert.equal(r.trip.delivered, 6)
})

test('a stripped_oak_log fuel: no plank craft the nearby recipes cannot make, and the turn smelts on the log', async t => {
  const r = deliveryRig(t, 'stripped_oak_log')
  const ok = await r.route.deliver(r.trip)
  t.diagnostic(JSON.stringify({ crafts: r.crafts, smelts: r.smelts, marks: r.marks }))
  assert.deepEqual(r.crafts, [], 'no craft asked for (stripped_oak_planks is no 1.21.6 item, and no nearby recipe makes oak_planks from it)')
  assert.equal(ok, true, 'the delivery turn was not wasted: ' + r.G.stepWhy)
  assert.deepEqual(r.smelts, [{ n: 4, fuel: 'stripped_oak_log' }], 'three stripped logs burn 4.5 items: 4 of the 6 smelt now')
  assert.equal(r.trip.delivered, 4)
})

test('every one of the 36 overworld woods: a delivery turn on it smelts; only plain logs try the plank upgrade', async t => {
  assert.equal(CHARCOAL_LOGS.length, 36)
  const outcome = {}
  for (const wood of CHARCOAL_LOGS) {
    await t.test(wood, async tt => {
      const r = deliveryRig(tt, wood)
      const ok = await r.route.deliver(r.trip)
      assert.equal(ok, true, wood + ': ' + r.G.stepWhy)
      const plain = /_log$/.test(wood) && !wood.startsWith('stripped_')
      assert.deepEqual(r.crafts, plain ? [wood.replace(/_log$/, '_planks')] : [], wood)
      for (const name of r.crafts) assert.ok(registry.itemsByName[name], `${wood}: asked for ${name}, which is no 1.21.6 item`)
      outcome[wood] = r.trip.delivered
    })
  }
  for (const wood of CHARCOAL_LOGS) assert.equal(outcome[wood], /^[a-z_]+_log$/.test(wood) && !wood.startsWith('stripped_') ? 6 : 4, wood)
})
