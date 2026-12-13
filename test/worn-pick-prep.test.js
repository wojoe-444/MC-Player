'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')
const version = '1.21.6'
const registry = require('minecraft-data')(version)
const Item = require('prismarine-item')(version)
const windows = require('prismarine-windows')(version)
const stone = 'stone_pickaxe'

function rig(t, { mission = false, reload, budget, picks = [2, 2], cobble = 12, sticks = 6, logs = 16 } = {}) {
  const dir = reload?.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pick-prep-'))
  if (!reload) {
    const registryPath = process.env.BOT_REGISTRY
    process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
    t.after(() => {
      if (registryPath === undefined) delete process.env.BOT_REGISTRY
      else process.env.BOT_REGISTRY = registryPath
    })
  }
  const bot = Object.assign(new EventEmitter(), {
    version, registry, clickWindow() {}, equip() {}, unequip() {}, username: 'Synthetic', _placed: { v: 1 },
    health: 20, food: 20, time: { day: 3, timeOfDay: 5000 }, game: { dimension: 'overworld' },
    entity: { position: new Vec3(0, 64, 0) }, pathfinder: { setMovements() {}, setGoal() {} },
    inventory: windows.createWindow(0, 'minecraft:inventory', 'Inventory'),
    findBlock: () => null, findBlocks: () => [], blockAt: position => ({ name: position.y === 64 ? 'red_bed' : 'air', position, boundingBox: 'empty' })
  })
  function add(name, count = 1, uses) {
    if (!count) return
    const it = new Item(registry.itemsByName[name].id, count)
    if (uses != null) it.durabilityUsed = it.maxDurability - uses
    const stack = bot.inventory.items().find(i => i.name === name && i.count + count <= it.stackSize)
    if (stack) { stack.count += count; return }
    const slot = bot.inventory.firstEmptyInventorySlot()
    assert.ok(slot >= 9 && slot < 45)
    bot.inventory.updateSlot(slot, it)
  }
  if (reload) {
    for (const [slot, type, count, wear] of reload.items) {
      const item = new Item(type, count)
      if (wear != null) item.durabilityUsed = wear
      bot.inventory.updateSlot(slot, item)
    }
    bot.entity.position = new Vec3(...reload.position)
    bot.food = reload.food
    bot.time = { ...reload.time }
  } else {
    for (const n of picks) add(stone, 1, n)
    add('crafting_table'); add('cobblestone', cobble); add('stick', sticks)
    add('stone_axe'); add('stone_sword'); add('stone_shovel'); add('oak_log', logs); add('bread', 16); add('torch', 48); add('ladder', 12); add('furnace'); add('coal', 20)
  }
  let now = reload?.now ?? Date.now()
  const api = { pid: reload ? 102 : 101, statePath: f => path.join(dir, f), now: () => now, profile: { get: () => ({ role: 'hillclimber', steps: null }) }, log() {} }
  const S = require('../brain/autopilot/skills')({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  const M = require('../brain/autopilot/mining')(S, api, () => {})
  const G = require('../brain/autopilot/goals')(S, M, api, (tag, msg) => { if (tag === 'GOAL_ERR') throw Error(msg) })
  t.after(() => { G.dispose(); if (!reload) fs.rmSync(dir, { recursive: true, force: true }) })
  G.cool.storage = G.cool.seeds = Infinity // unrelated base chores already attempted
  if (!reload) G.state.home = [0, 64, 0]
  if (!reload) G.state.mine = { ladder: true, entry: [0, 65, 0], bottom: [0, 40, 0] }
  // Keep the shared sleep marker in this rig's temporary state, including timer writes.
  const join = path.join
  const paths = t.mock.method(path, 'join', (...parts) =>
    parts.at(-1) === 'bots-sleep.json' ? join(dir, 'bots-sleep.json') : join(...parts))
  try { require('../brain/autopilot/plan')(G, S, M, api, () => {}) } finally { paths.mock.restore() }
  const kit = G.steps.find(s => s.id === 'tool-kit')
  if (reload) G.mission.init()
  else if (mission) {
    G.mission.optIn(true); now += 3000
    assert.ok(G.mission.enabled())
    assert.ok(G.mission.begin('iron-expedition', { budget }).ok)
  }
  return { S, G, M, kit, add, dir, clock: api.now, advance: ms => { now += ms } }
}

for (const mission of [false, true]) test('worn pair before iron, mission=' + mission, async t => {
  const { S, G, kit, add } = rig(t, { mission })
  const pick = S.toolFor({ harvestTools: { [registry.itemsByName[stone].id]: true } }).best
  assert.equal(pick.maxDurability - pick.durabilityUsed, 2)
  assert.equal(await S.craft(stone, 2), true)
  assert.equal(S.count(stone), 2)
  assert.equal(G.pick()?.id, 'tool-kit')
  const calls = []
  S.craft = async (name, target) => {
    calls.push([name, target])
    for (let i = S.count(name); i < target; i++) add(name)
    return true
  }
  assert.equal(await kit.run(), true)
  assert.deepEqual(calls, [[stone, 4]])
  assert.equal(G.pick()?.id, 'iron')
})

test('three uses qualifies and a healthy higher-tier spare fills the kit', t => {
  const { kit, add, G } = rig(t, { picks: [2, 3] })
  assert.equal(kit.need(), true)
  add('netherite_pickaxe')
  assert.equal(kit.need(), false)
  assert.equal(G.pick()?.id, 'iron')
})

for (const opts of [{ picks: [2, 3] }, { cobble: 5 }, { logs: 0, sticks: 2 }]) {
  test('request only one replacement with ' + JSON.stringify(opts), async t => {
    const { kit, S, add } = rig(t, opts)
    const calls = []
    S.craft = async (name, target) => { calls.push([name, target]); add(name); return true }
    assert.equal(kit.need(), true)
    assert.equal(await kit.run(), true)
    assert.deepEqual(calls, [[stone, 3]])
  })
}

test('insufficient sticks or incomplete recipes do not rearm preparation', t => {
  const { kit, add, G } = rig(t, { logs: 0, sticks: 1, cobble: 2 })
  add('cobbled_deepslate', 2)
  assert.equal(kit.need(), false)
  add('stick')
  assert.equal(kit.need(), false)
  assert.equal(G.steps.find(s => s.id === 'iron').need(), true)
})

test('a single stick cannot fund a replacement without wood', t => {
  const { kit } = rig(t, { logs: 0, sticks: 1 })
  assert.equal(kit.need(), false)
})

test('a partial inventory update cannot satisfy a two-pick request', async t => {
  const { kit, S, add } = rig(t)
  S.craft = async () => { add(stone); return true }
  assert.equal(await kit.run(), false)
})

for (const result of [false, true]) test('no inventory gain cools the step even when craft reports ' + result, async t => {
  const { S, G } = rig(t)
  let calls = 0
  S.craft = async () => { calls++; return result }
  const start = Date.now()
  await G.step()
  assert.equal(calls, 1)
  assert.equal(G.fails['tool-kit'], 1)
  assert.ok(G.cool['tool-kit'] >= start + 60000)
  assert.equal(G.pick()?.id, 'iron')
})

test('loaded mission returns from below with worn picks', t => {
  const { G, S, add, kit } = rig(t, { mission: true })
  add('raw_iron', 3)
  S.bot.entity.position.y = 40
  Object.assign(G.ironRoute.trip(), { cargo: 3, stage: 'return' })
  assert.equal(kit.need(), false)
  assert.equal(G.pick()?.id, 'iron')
})

test('one log can supply sticks for replacements with a table in the bag', t => {
  const { kit } = rig(t, { logs: 1, sticks: 0 })
  assert.equal(kit.need(), true)
})

// Run the picker, iron branch, tunnel and craft planner. Simulate the server's
// dig, movement and recipe inventory updates, including broken tool removal.
async function splitMine(t, source, { blocked = 0, collect = true, afterFirst, second } = {}) {
  const { S, G, M, add, clock, advance } = rig(t, { cobble: 2 })
  add('cobbled_deepslate', 2)
  const bot = S.bot
  t.mock.method(Date, 'now', clock)

  bot.world = { getBlockStateId: () => null }
  M.LD.clearPlug = async () => 0
  M.LD.down = async () => { bot.entity.position = new Vec3(0.5, 40, 0.5); return true }
  bot.entities = {}
  bot.entity.position = new Vec3(0.5, 64, 0.5)
  bot.setControlState = () => {}
  bot.lookAt = async p => { bot.entity.position = new Vec3(p.x, 40, p.z) }
  S.wait = async ms => advance(ms)
  S.skyVisible = () => bot.entity.position.y >= 64
  M.goSurface = async () => { bot.entity.position = new Vec3(0, 64, 0); return 'via ladder' }
  S.gather = async () => 0
  S.pickup = async () => {}
  const cut = new Set()
  const Block = require('prismarine-block')(version)
  S.block = p => {
    if (p.y >= 60) return bot.blockAt(p)
    const rock = source === 'mixed' ? (p.y === 41 ? 'deepslate' : 'stone') : source
    const name = cut.has(p.toString()) ? 'air' : rock
    const b = Block.fromStateId(registry.blocksByName[name].defaultState, 0)
    b.position = p
    return b
  }
  let cycle = 0 // restock at 0, iron starts at 1
  S.approach = async () => cycle > blocked
  S.digBlock = async b => {
    const pick = S.toolFor(b).best
    if (!pick) return false
    if (++pick.durabilityUsed >= pick.maxDurability) bot.inventory.updateSlot(pick.slot, null)
    cut.add(b.position.toString())
    if (collect) add(b.name === 'stone' ? 'cobblestone' : 'cobbled_deepslate')
    return true
  }
  const costs = simulateCrafts({ S, G, add, advance }, afterFirst, second)
  // Each row records the step, cumulative cuts, cobble, deepslate and usable stone picks.
  const trace = []
  for (; cycle < 5; cycle++) {
    await G.step()
    if (G.lastStep === 'tool-kit') {
      costs.kit++
      costs.cooldowns.push(G.cool['tool-kit'] - clock())
    }
    const usable = S.items().filter(it => it.name === stone && it.maxDurability - it.durabilityUsed >= 3).length
    trace.push([G.lastStep, cut.size, S.count('cobblestone'), S.count('cobbled_deepslate'), usable])
    if ((afterFirst || second) && costs.kit) break
    if (usable === 2 || S.count('wooden_pickaxe')) break
    advance(16000)
  }
  return { trace, G, S, costs }
}

function simulateCrafts({ S, G, add, advance }, afterFirst, second) {
  const bot = S.bot
  require('mineflayer/lib/plugins/craft')(bot)
  const costs = { kit: 0, crafts: 0, batches: 0, tables: 0, walks: 0, cooldowns: [] }
  S.tableNear = () => ({ position: bot.entity.position.offset(1, 0, 0) })
  S.ensureTable = () => { costs.tables++; return S.tableNear() }
  const craft = S.craft
  S.craft = async (...args) => {
    costs.crafts++
    const ok = await craft(...args)
    if (afterFirst && costs.crafts === 1) return afterFirst({ S, G, bot, add, advance, costs }) ?? ok
    return ok
  }
  S.goto = async () => { costs.walks++; return { ok: false } }
  S.resyncInventory = async () => {}
  bot.craft = async (recipe, times) => {
    costs.batches++
    if (costs.batches === 2 && second) return second({ S, add })
    for (const d of recipe.delta) {
      if (d.count > 0) {
        for (let i = 0; i < times * d.count; i++) add(registry.items[d.id].name)
        continue
      }
      let left = -d.count * times
      for (const item of S.items().filter(it => it.type === d.id)) {
        const n = Math.min(left, item.count)
        left -= n
        item.count -= n
        if (!item.count) bot.inventory.updateSlot(item.slot, null)
      }
      assert.equal(left, 0)
    }
  }
  return costs
}

const emptyRestock = ['restock', 0, 2, 2, 0]
for (const source of ['stone', 'deepslate', 'mixed']) test('split stock recovers from ' + source + ' tunnel drops', async t => {
  const { trace, S, G, costs } = await splitMine(t, source)
  const pickups = source === 'stone' ? [6, 2] : source === 'deepslate' ? [2, 6] : [4, 4]
  assert.deepEqual(trace, [emptyRestock, ['iron', 4, ...pickups, 0], ['tool-kit', 4, pickups[0] % 3, pickups[1] % 3, 2]])
  const batches = source === 'mixed' ? 2 : 1
  assert.deepEqual(costs, { kit: 1, crafts: batches, batches, tables: 1, walks: 0, cooldowns: [1000] })
  assert.equal(S.count('stick'), 2)
  assert.equal(S.logs(), 16)
  assert.equal(G.pick()?.id, 'iron')
})

test('a blocked first heading still allows the next iron attempt to supply the kit', async t => {
  const { trace } = await splitMine(t, 'stone', { blocked: 1 })
  assert.deepEqual(trace, [emptyRestock, ['iron', 0, 2, 2, 0], ['iron', 4, 6, 2, 0], ['tool-kit', 4, 0, 2, 2]])
})

test('lost drops leave a wooden pick and the gathering fallback', async t => {
  const { trace, S, G } = await splitMine(t, 'stone', { collect: false })
  assert.deepEqual(trace, [emptyRestock, ['iron', 4, 2, 2, 0], ['tool-kit', 4, 2, 2, 0]])
  assert.equal(S.toolTier('pickaxe'), 1)
  assert.equal(G.pick()?.id, 'stone')
})

test('blocked approaches leave the split stock and worn tools unchanged over four iron attempts', async t => {
  const { trace, S } = await splitMine(t, 'stone', { blocked: 4 })
  assert.deepEqual(trace, [emptyRestock, ...Array(4).fill(['iron', 0, 2, 2, 0])])
  assert.deepEqual(S.items().filter(it => it.name === stone).map(it => it.maxDurability - it.durabilityUsed), [2, 2])
})

for (const [reason, afterFirst] of Object.entries({
  hunger: ({ bot }) => { bot.food = 10 },
  combat: ({ bot }) => { bot._combat = { engaged: () => true } },
  breath: ({ bot }) => { bot._reflexes = { holder: () => 'breath' } },
  table: ({ S }) => { S.tableNear = () => null },
  sticks: ({ S, bot }) => { bot.inventory.updateSlot(S.items().find(i => i.name === 'stick').slot, null) },
  stone: ({ S, bot }) => { bot.inventory.updateSlot(S.items().find(i => i.name === 'cobblestone').slot, null) },
  reserve: ({ S }) => { S.inProjectField = () => true; S.projectBill = () => ({ cobblestone: 4 }) },
  deadline: ({ S, advance }) => { advance(S.stepDeadline - Date.now() + 1) },
  failed: () => false
})) test('mixed kit stops after one transfer on ' + reason, async t => {
  const { costs, S, G } = await splitMine(t, 'mixed', { afterFirst })
  assert.equal(costs.crafts, 1)
  assert.equal(costs.batches, 1)
  assert.equal(costs.walks, 0)
  assert.equal(S.count(stone), 1)
  if (reason === 'hunger') assert.equal(G.pick()?.id, 'eat')
  if (reason === 'reserve') assert.equal(S.count('cobblestone'), 4)
  if (reason === 'deadline' || reason === 'failed') assert.equal(G.fails['tool-kit'], 1)
})

for (const reason of ['owner', 'cancel']) test('mixed kit propagates ' + reason + ' interruption', async t => {
  let observed
  await assert.rejects(splitMine(t, 'mixed', { afterFirst({ S, costs }) {
    observed = costs
    if (reason === 'owner') S.ctx = { checkpoint() {} }
    else S.aborted = () => true
  } }), { name: 'AbortError' })
  assert.equal(observed.batches, 1)
})

for (const [reason, second] of Object.entries({
  missing() { throw Error('missing ingredient') },
  empty() {},
  worn({ add }) { add(stone, 1, 2) }
})) test('mixed kit cools without retry on ' + reason + ' second transfer', async t => {
  const { costs, G, trace } = await splitMine(t, 'mixed', { second })
  assert.equal(costs.batches, 2)
  assert.equal(costs.tables, 1)
  assert.equal(costs.walks, 0)
  assert.equal(trace.at(-1)[4], 1)
  assert.equal(G.fails['tool-kit'], 1)
  assert.deepEqual(costs.cooldowns, [60000])
})

test('mixed kit yields to loaded mission cargo', async t => {
  const { G, S, kit, add } = rig(t, { mission: true, cobble: 3 })
  add('cobbled_deepslate', 3)
  S.tableNear = () => ({ position: new Vec3(1, 64, 0) })
  let calls = 0
  S.craft = async () => {
    calls++
    add(stone)
    S.bot.inventory.updateSlot(S.items().find(i => i.name === 'cobblestone').slot, null)
    add('raw_iron', 3)
    S.bot.entity.position.y = 40
    Object.assign(G.ironRoute.trip(), { cargo: 3, stage: 'return' })
    return true
  }
  assert.equal(await kit.run(), true)
  assert.equal(calls, 1)
  assert.equal(G.pick()?.id, 'iron')
})

for (const reason of ['table', 'hidden table', 'sticks', 'hunger', 'deadline', 'owner']) {
  test('recheck ' + reason + ' during second inventory sync', async t => {
    let observed
    const run = splitMine(t, 'mixed', { afterFirst({ S, bot, costs, advance }) {
      observed = costs
      S.resyncInventory = async () => {
        if (reason === 'table') S.tableNear = () => null
        if (reason === 'hidden table') {
          S.tableNear = () => ({ position: bot.entity.position.floored().offset(3, 0, 0) })
          S.canSee = () => false
        }
        if (reason === 'sticks') bot.inventory.updateSlot(S.items().find(i => i.name === 'stick').slot, null)
        if (reason === 'hunger') bot.food = 10
        if (reason === 'deadline') advance(S.stepDeadline - Date.now() + 1)
        if (reason === 'owner') S.ctx = { checkpoint() {} }
      }
    } })
    if (reason === 'owner') await assert.rejects(run, { name: 'AbortError' })
    else await run
    assert.equal(observed.crafts, 2)
    assert.equal(observed.batches, 1)
    assert.equal(observed.walks, 0)
    assert.equal(observed.tables, 1)
  })
}

test('second recipe propagates cancellation without a retry', async t => {
  let calls = 0
  await assert.rejects(splitMine(t, 'mixed', { second() {
    calls++
    throw Object.assign(Error('cancelled'), { name: 'AbortError' })
  } }), { name: 'AbortError' })
  assert.equal(calls, 1)
})

test('mixed kit keeps the last two sticks for an iron pick', async t => {
  const { G, S, kit, add } = rig(t, { cobble: 3, logs: 0, sticks: 4 })
  add('cobbled_deepslate', 3)
  add('iron_ingot', 3)
  S.tableNear = () => ({ position: new Vec3(1, 64, 0) })
  const calls = []
  S.craft = async name => {
    calls.push(name)
    add(name)
    const sticks = S.items().find(i => i.name === 'stick')
    sticks.count -= 2
    if (name === stone) S.bot.inventory.updateSlot(S.items().find(i => i.name === 'cobblestone').slot, null)
    return true
  }
  assert.equal(await kit.run(), true)
  assert.deepEqual(calls, [stone, 'iron_pickaxe'])
  assert.equal(S.count('cobbled_deepslate'), 3)
  assert.equal(G.fails['tool-kit'], undefined)
})

async function delivery(t, { material, missingOutput = false, cycles, reload }) {
  const r = rig(t, { mission: true, reload, budget: cycles?.budget, picks: cycles ? [110, 90] : [], cobble: cycles ? 12 : 3, logs: cycles?.logs })
  const { S, M, G, add, clock } = r
  const { bot } = S
  const night = cycles?.night
  // Start shortly before dusk. Only successful sleep skips game time.
  let ticks = reload?.ticks ?? 3 * 24000 + 11300
  function advance(ms) {
    r.advance(ms)
    if (!night) return
    ticks += ms / 50
    bot.time = { day: Math.floor(ticks / 24000), timeOfDay: Math.floor(ticks % 24000) }
  }
  advance(0)
  if (material) add(material + '_pickaxe')
  if (cycles) {
    S.canSee = () => true
    if (!reload) {
      S.items().find(i => i.name === 'bread').count = 4
      S.items().find(i => i.name === 'coal').count = cycles.coal
      if (cycles.baseline) add('raw_iron', cycles.baseline)
      if (cycles.shield) bot.inventory.updateSlot(45, new Item(registry.itemsByName.shield.id, 1))
    }
    bot.consume = async () => {
      assert.equal(bot.heldItem.name, 'bread')
      consume(bot.heldItem.type, null, 1)
      bot.food += 5
      bot.heldItem = null
    }
    bot.getEquipmentDestSlot = name => ({ 'off-hand': 45, head: 5, torso: 6, legs: 7, feet: 8 })[name]
    bot.equip = async (item, dest) => {
      if (dest === 'hand') { bot.heldItem = item; return }
      const slot = bot.getEquipmentDestSlot(dest)
      assert.ok(slot)
      bot.inventory.updateSlot(item.slot, null)
      bot.inventory.updateSlot(slot, item)
    }
  }
  t.mock.method(Date, 'now', clock)
  S.wait = async ms => advance(ms)
  const travel = S.goto
  const costs = simulateCrafts({ ...r, advance })
  const home = new Vec3(0.5, 64, 0.5)
  if (!reload) bot.entity.position = home
  bot.entity.onGround = true
  bot.entities = {}
  bot.world = { getBlockStateId: () => null }
  if (night && !reload) G.state.mine.entry[0] = G.state.mine.bottom[0] = 9
  const shaft = { ...G.state.mine, id: 'fixture', wall: [1, 0] }
  const foot = new Vec3(...shaft.bottom)
  if (cycles?.chest) {
    const cp = new Vec3(['far', 'retry'].includes(cycles.chest) ? 5 : 2, 64, 0)
    const walk = S.goto
    costs.approaches = 0
    bot.world.raycast = () => ({ position: cp })
    bot.pathfinder.goto = async () => {
      costs.approaches++
      if (cycles.chest === 'retry' && costs.approaches >= 3) {
        bot.entity.position = home.offset(3, 0, 0)
        return
      }
      if (!['stocked', 'empty'].includes(cycles.chest)) throw Object.assign(Error('blocked'), { name: 'NoPath' })
    }
    S.goto = async (goal, opts) => {
      if (!goal.pos?.equals?.(cp) && !(goal.x === cp.x && goal.y === cp.y && goal.z === cp.z)) return walk(goal, opts)
      return travel(goal, opts)
    }
    const blockAt = bot.blockAt
    bot.blockAt = p => p.equals(cp) ? { name: 'chest', position: p } : blockAt(p)
    bot.findBlocks = ({ matching }) => matching.includes?.(registry.blocksByName.chest.id) ? [cp] : []
    costs.opens = costs.taken = 0
    // Any coal persists across opens. Only closing the window updates the bag.
    let stock = cycles.chest === 'empty' ? 0 : 1
    bot.openContainer = async b => {
      assert.equal(b.name, 'chest')
      costs.opens++
      if (cycles.chest === 'denied') throw Error('denied')
      const c = windows.createWindow(1, 'minecraft:generic_9x3', 'Chest')
      if (stock) c.updateSlot(0, new Item(registry.itemsByName.coal.id, stock))
      for (const i of S.items()) c.updateSlot(c.inventoryStart + i.slot - 9, new Item(i.type, i.count))
      c.withdraw = async (id, meta, n) => {
        assert.equal(id, registry.itemsByName.coal.id)
        assert.equal(n, stock)
        if (cycles.chest === 'failed' || (cycles.chest === 'late' && costs.opens === 1)) return
        c.updateSlot(0, null)
        const stack = c.items().find(i => i.type === id)
        if (stack) stack.count += n
        else c.updateSlot(c.firstEmptySlotRange(c.inventoryStart, c.inventoryEnd), new Item(id, n))
        stock -= n
      }
      c.close = () => {
        const delta = c.items().reduce((n, i) => n + (i.name === 'coal' ? i.count : 0), 0) - S.count('coal')
        if (delta) costs.receipt = [G.ironRoute.trip().delivered, S.count('raw_iron'), S.count('coal')]
        costs.taken += delta
        add('coal', delta)
      }
      return c
    }
  }
  Object.assign(M.LD, {
    nearestShaft: () => shaft, shafts: () => [shaft], clearPlug: async () => 0,
    rideTo: cycles?.physics ? M.LD.rideTo : async () => { if (cycles) advance(60000); bot.entity.position = foot.offset(0.5, 0, 0.5); return true }
  })
  if (!cycles?.shortage) M.LD.up = async () => { bot.entity.position = home; return true }
  const Block = require('prismarine-block')(version)
  // A fresh exposed pair per completed shipment. No mining or travel benchmark.
  const ores = [foot.offset(0, 0, 1)]
  if (cycles) ores.push(foot.offset(0, 1, 1))
  const seam = cycles?.seam && foot.offset(-1, 0, 0)
  if (seam) costs.coalTargets = 0
  let mined = reload?.mined ?? 0
  S.block = p => {
    if (p.y >= 60) return bot.blockAt(p)
    const name = seam && seam.equals(p) ? 'coal_ore' : p.equals(foot) ? 'ladder' : ores.slice(mined).some(q => p.equals(q)) ? 'iron_ore' : 'stone'
    const b = Block.fromStateId(registry.blocksByName[name].defaultState, 0)
    b.position = p
    return b
  }
  const surfaceSeen = S.seen
  S.seen = (re, opts) => {
    if (bot.entity.position.y !== 40) return cycles?.timber ? surfaceSeen(re, opts) : []
    const visible = ores.slice(mined)
    if (seam) {
      visible.push(seam)
      if (re.test('coal_ore')) costs.coalTargets++
    }
    return visible.map(S.block).filter(b => re.test(b.name))
  }
  S.approach = async () => true
  S.pickup = async () => {}
  S.digBlock = async b => {
    assert.equal(b.name, 'iron_ore')
    const pick = S.toolFor(b).best
    assert.equal(pick.name, stone)
    pick.durabilityUsed++
    mined++
    add('raw_iron')
    return true
  }
  S.ensureFurnace = async () => ({ position: home.offset(1, 0, 0) })
  function consume(id, _, n) {
    const item = S.items().find(i => i.type === id)
    assert.ok(item.count >= n)
    item.count -= n
    if (!item.count) bot.inventory.updateSlot(item.slot, null)
  }
  let output, fuel
  const inputs = []
  bot.openFurnace = async () => ({
    inputItem() {}, fuelItem: () => fuel, outputItem: () => output, close() {},
    putFuel(id, meta, n) {
      consume(id, meta, n)
      fuel = { name: registry.items[id].name, count: n }
    },
    takeFuel() { add(fuel.name, fuel.count); fuel = null },
    putInput(id, meta, n) {
      inputs.push(n)
      if (!cycles?.missingDebit) consume(id, meta, n)
      fuel.count -= Math.ceil(n / (fuel.name === 'coal' ? 8 : 1.5))
      assert.ok(fuel.count >= 0)
      if (!fuel.count) fuel = null
      if (cycles) advance(10000 * n)
      output = { count: n }
    },
    takeOutput() {
      if (!missingOutput) add('iron_ingot', output.count)
      output = null
    }
  })
  const trip = G.ironRoute.trip()
  const resumed = reload && G.mission.status()
  if (night) {
    if (!reload) G.state.shelterDoor = [3, 64, 0]
    if (!reload) G.state.lightAt = G.state.shelterPauseUntil = clock() + 3600000
    const walk = S.goto
    M.LD.up = async () => { bot.entity.position = home.offset(9, 0, 0); return true }
    costs.walksHome = []
    S.goto = async (goal, opts) => {
      if (G.lastStep === 'iron' && (goal.x === 9 || night === 'normal' || trip.delivered)) {
        bot.entity.position = home.offset(goal.x, 0, 0)
        return { ok: true }
      }
      if (G.lastStep !== 'night-home') return walk(goal, opts)
      costs.walksHome.push([goal.x, opts.dig, opts.escalate])
      bot.entity.position = home.offset(goal.x, 0, 0)
      return { ok: night !== 'failed walk' }
    }
    bot.findBlock = ({ matching }) => matching.includes?.(registry.blocksByName.red_bed.id) ? bot.blockAt(home.floored()) : null
    bot.sleep = async () => {
      if (night === 'denied') throw Error('monsters nearby')
      bot.isSleeping = true
    }
    S.wait = async ms => {
      if (bot.isSleeping) {
        if (night === 'cancel') throw Object.assign(Error('cancelled'), { name: 'AbortError' })
        if (night !== 'early') ticks = (bot.time.day + 1) * 24000
        bot.isSleeping = false
        if (night === 'owner') S.ctx = { checkpoint() {} }
        if (night === 'abort') G.mission.abort()
        if (night === 'deadline') r.advance(660000) // wall clock stall while game time is paused
        if (night === 'away') bot.entity.position = home.offset(9, 0, 0)
        if (night === 'airborne') bot.entity.onGround = false
        if (night === 'hungry') bot.food = 14
        if (night === 'lost') consume(registry.itemsByName.raw_iron.id, null, 1)
        if (night === 'changed') trip.cargo--
        if (night === 'baseline') { trip.baseline++; add('raw_iron', 1) }
      }
      advance(ms)
    }
    costs.trace = []
  }
  if (cycles?.sparse) sparseMine(r, costs, shaft, home, consume, cycles, reload)
  if (cycles?.timber) timberFixture(r, costs, home, cycles.timber)
  const steps = []
  for (let i = 0; i < (cycles?.turns ?? (cycles ? 32 : 4)) && trip.delivered < (cycles ? 16 : 1); i++) {
    const before = trip.delivered
    if ((cycles?.timber === 'cancel' && i === 21) || (night === 'cancel' && i === 2) || (cycles?.sparse === 'owner' && i === 1)) {
      await assert.rejects(G.step(), { name: 'AbortError' })
      steps.push(G.lastStep)
      break
    }
    await G.step()
    steps.push(G.lastStep)
    if (night) costs.trace.push([G.lastStep, bot.time.timeOfDay, trip.stage, trip.cargo, trip.delivered])
    if (cycles?.timber && !G.ironRoute.trip()) break
    if (cycles && trip.delivered > before) {
      assert.equal(G.lastStep, 'iron-smelt')
      assert.equal(trip.delivered - before, cycles.sparse ? inputs.at(-1) : 2)
      assert.equal(trip.cargo, 0)
      assert.equal(S.count('raw_iron'), cycles.baseline || 0)
      const prior = (G.state.dayStats || []).reduce((n, day) => n + (day.ingots || 0), 0)
      assert.equal(prior + G.state.dayStat.ingots, trip.delivered)
      mined = 0
      if ([4, 8].includes(trip.delivered)) bot.food = 14
    }
    advance(16000)
  }
  const snapshot = () => ({
    dir: r.dir, now: clock(), ticks, mined, food: bot.food, time: { ...bot.time },
    position: bot.entity.position.toArray(),
    items: bot.inventory.slots.flatMap((it, slot) => it ? [[slot, it.type, it.count, it.durabilityUsed]] : [])
  })
  return { steps, trip, S, costs, G, snapshot, resumed, inputs }
}

// Recreate the bot and all picker state from a new server inventory and the
// two real checkpoint files. Each case starts in its own temporary directory.
async function stopLoaded(t, night, turns, budget) {
  const cycles = { night, logs: 6, coal: 8, shield: true, baseline: 1, turns, budget }
  const first = await delivery(t, { cycles })
  const before = first.G.mission.status().active
  assert.deepEqual(first.steps, ['wood-stock', 'iron', 'night-home'].slice(0, turns))
  assert.deepEqual(first.inputs, [])
  assert.equal(first.S.count('raw_iron'), 3)
  assert.deepEqual([before.trip.baseline, before.trip.cargo, before.trip.delivered], [1, 2, 0])
  assert.equal(before.spent.runs, 1)
  const reload = first.snapshot()
  first.G.dispose()
  return { cycles, before, reload }
}

for (const [stage, night, turns] of [['return', 'blocked', 2], ['overnight', 'blocked', 3], ['pre-smelt', null, 2]]) {
  test('restart iron ' + stage, async t => {
    const { cycles, before, reload } = await stopLoaded(t, night, turns)
    const returning = stage === 'return'
    assert.equal(before.trip.stage, returning ? 'return' : 'deliver')
    const steps = returning ? ['night-home', 'iron-smelt'] : ['iron-smelt']
    const next = await delivery(t, { cycles: { ...cycles, turns: steps.length }, reload })
    const { resumed, G, S, costs, trip } = next
    assert.equal(resumed.revalidation.restart, true)
    assert.equal(resumed.counters.resumed, 1)
    assert.equal(resumed.counters.started, 0)
    assert.equal(resumed.active.id, before.id)
    assert.deepEqual(resumed.active.trip, before.trip)
    assert.deepEqual(resumed.active.spent, { ...before.spent, interrupts: before.spent.interrupts + 1 })
    assert.deepEqual(next.steps, steps)
    assert.equal(costs.walks, 0)
    assert.deepEqual(costs.walksHome || [], returning ? [[4, false, false], [0, false, false]] : [])
    assert.deepEqual(next.inputs, [2])
    assert.deepEqual([trip.stage, trip.cargo, trip.delivered], ['prepare', 0, 2])
    assert.deepEqual([S.count('raw_iron'), S.count('iron_ingot')], [1, 2])
    const saved = JSON.parse(fs.readFileSync(G.mission.status().file)).missions.find(m => m.id === before.id)
    assert.equal(saved.spent.runs, 2)
    assert.deepEqual(saved.trip, trip)
  })
}

test('restart iron cannot refund the final allowed run before smelting', async t => {
  const { reload, before } = await stopLoaded(t, null, 2, { runs: 1 })
  const { G } = rig(t, { reload })
  const status = G.mission.status()
  assert.equal(status.active, null)
  assert.ok(status.revalidation.discarded.some(d => d.id === before.id && d.why === 'run budget used up'))
})

test('restart iron leaves baseline alone when the new cargo is gone', async t => {
  const { cycles, reload } = await stopLoaded(t, null, 2)
  reload.items.find(([, type]) => type === registry.itemsByName.raw_iron.id)[2] = 1
  const next = await delivery(t, { cycles: { ...cycles, turns: 1 }, reload })
  assert.deepEqual(next.steps, ['iron-smelt'])
  assert.deepEqual(next.inputs, [])
  assert.deepEqual([next.trip.stage, next.trip.cargo, next.trip.delivered], ['prepare', 0, 0])
  assert.equal(next.S.count('raw_iron'), 1)
})

for (const missingDebit of [true, false]) test('restart iron requires ' + (missingDebit ? 'raw debit' : 'ingot receipt'), async t => {
  const { cycles, reload } = await stopLoaded(t, null, 2)
  const next = await delivery(t, { cycles: { ...cycles, turns: 1, missingDebit }, missingOutput: !missingDebit, reload })
  assert.deepEqual(next.steps, ['iron-smelt'])
  assert.deepEqual(next.inputs, [2])
  assert.deepEqual([next.S.count('raw_iron'), next.S.count('iron_ingot')], missingDebit ? [3, 2] : [1, 0])
  assert.equal(next.trip.delivered, 0)
  assert.equal(next.G.state.dayStat?.ingots || 0, 0)
})

function overnight(t, night, turns) {
  return delivery(t, { cycles: { night, logs: 6, coal: 8, shield: true, turns } })
}

for (const night of ['normal', 'blocked']) test('iron night delivery: ' + night, async t => {
  const { costs, S, G } = await overnight(t, night, 6)
  const blocked = night === 'blocked'
  assert.deepEqual(costs.walksHome, blocked ? [[4, false, false], [0, false, false]] : [[0, false, false]])
  assert.deepEqual(costs.trace, [
    ['wood-stock', 11300, 'prepare', 0, 0],
    ['iron', 12820, blocked ? 'return' : 'deliver', 2, 0],
    ['night-home', 20, 'deliver', 2, 0],
    ['iron-smelt', 760, 'prepare', 0, 2],
    ['home', 1160, 'prepare', 0, 2],
    ['home', 1560, 'prepare', 0, 2]
  ])
  assert.equal(G.fails.iron || 0, blocked ? 1 : 0)
  assert.equal(G.state.dayStat.day, 4)
  assert.equal(S.count('iron_ingot'), 2)
  assert.equal(S.count('coal'), 7)
})

test('iron night arrival yields to morning hunger', async t => {
  const { steps, trip } = await overnight(t, 'hungry', 5)
  assert.deepEqual(steps.slice(2), ['night-home', 'eat', 'iron-smelt'])
  assert.equal(trip.delivered, 2)
})

test('iron night cycles across two sleeps with only the first loaded walk blocked', async t => {
  const { steps, trip, G, S } = await overnight(t, 'blocked', 32)
  assert.equal(steps.length, 26)
  assert.equal(steps.filter(id => id === 'night-home').length, 2)
  assert.equal(steps.filter(id => id === 'iron').length, 8)
  assert.equal(G.state.dayStat.day, 5)
  assert.equal(trip.delivered, 16)
  assert.equal(trip.cargo, 0)
  assert.equal(S.count('raw_iron'), 0)
  assert.equal(S.count('iron_ingot'), 13)
  assert.equal(S.count('iron_pickaxe'), 1)
})

for (const night of ['denied', 'early', 'owner', 'cancel', 'abort', 'deadline', 'away', 'airborne', 'lost', 'changed', 'failed walk', 'baseline']) {
  test('iron night keeps return pending: ' + night, async t => {
    const { steps, trip, S, G } = await overnight(t, night, 3)
    assert.deepEqual(steps, ['wood-stock', 'iron', 'night-home'])
    assert.equal(trip.stage, 'return')
    assert.equal(trip.delivered, 0)
    assert.equal(S.count('raw_iron'), night === 'lost' ? 1 : night === 'baseline' ? 3 : 2)
    assert.equal(S.count('coal'), 8)
    if (night === 'abort') assert.ok(!G.ironRoute.trip())
  })
}

for (const material of ['diamond', 'netherite']) test('delivery with last cobble and ' + material, async t => {
  const { steps, trip, S, costs } = await delivery(t, { material })
  assert.deepEqual(steps, ['restock', 'tool-kit', 'iron', 'iron-smelt'])
  assert.equal(costs.batches, 1)
  assert.equal(S.count('cobblestone'), 0)
  assert.equal(S.count('raw_iron'), 0)
  assert.equal(S.count('coal'), 19)
  assert.equal(S.count('iron_ingot'), 1)
  assert.equal(trip.cargo, 0)
  assert.equal(trip.delivered, 1)
})

test('delivery requires the ingot in the bag even after the furnace reports output', async t => {
  const { steps, trip, S, G } = await delivery(t, { material: 'netherite', missingOutput: true })
  assert.deepEqual(steps, ['restock', 'tool-kit', 'iron', 'iron-smelt'])
  assert.equal(S.count('raw_iron'), 0)
  assert.equal(S.count('iron_ingot'), 0)
  assert.equal(trip.delivered, 0)
  assert.equal(G.fails['iron-smelt'], 1)
})

test('departure with no stone needs two usable picks to count netherite', t => {
  const { S, G, add } = rig(t, { mission: true, picks: [3], cobble: 0 })
  const iron = G.steps.find(s => s.id === 'iron')
  assert.equal(iron.need(), false)
  add('golden_pickaxe')
  add('netherite_pickaxe', 1, 2)
  assert.equal(iron.need(), false)
  const pick = S.items().find(i => i.name === 'netherite_pickaxe')
  pick.durabilityUsed--
  assert.equal(iron.need(), true)
  S.items().find(i => i.name === stone).durabilityUsed++
  assert.equal(iron.need(), false)
  S.items().find(i => i.name === stone).durabilityUsed--
  assert.equal(iron.need(), true)
  S.items().find(i => i.name === 'torch').count = 11
  assert.equal(iron.need(), false)
})

// Same bag, cooldowns and mission through eight returns or 32 picker turns.
for (const [logs, coal, shield, delivered, turns, remaining, planks] of [
  [6, 8, true, 16, 20, 6, 0],
  [2, 8, true, 16, 25, 2, 0],
  [6, 3, true, 16, 20, 3, 2],
  [2, 3, true, 14, 32, 0, 0],
  [6, 3, false, 12, 32, 0, 0]
]) test(`iron cycles with ${logs} logs, ${coal} coal, shield=${shield}`, async t => {
  const { steps, trip, S } = await delivery(t, { cycles: { logs, coal, shield } })
  assert.equal(steps.length, turns)
  assert.equal(steps.filter(id => id === 'eat').length, 2)
  assert.equal(S.count('bread'), 2)
  assert.equal(S.count('iron_pickaxe'), 1)
  assert.equal(S.count('iron_ingot'), delivered - 3)
  assert.equal(trip.delivered, delivered)
  assert.equal(trip.cargo, delivered === 16 ? 0 : 2)
  assert.equal(S.count('raw_iron'), trip.cargo)
  assert.equal(S.logs(), remaining)
  assert.equal(S.planks(), planks)
  assert.equal(S.count('coal'), 0)
})

function logDelivery(t) {
  const r = rig(t, { mission: true, picks: [80, 90], logs: 2 })
  const { S, G, add, clock } = r
  t.mock.method(Date, 'now', clock)
  const costs = simulateCrafts(r)
  S.bot.entity.onGround = true
  S.bot.entities = {}
  S.bot.inventory.updateSlot(S.items().find(i => i.name === 'coal').slot, null)
  S.canSee = () => true
  S.stepDeadline = clock() + 240000
  add('raw_iron', 8)
  const trip = G.ironRoute.trip()
  Object.assign(trip, { stage: 'deliver', baseline: 2, cargo: 6 })
  const loads = []
  S.smelt = async (_, n) => { loads.push(n); return n } // no inventory changes, never credit
  return { ...r, costs, trip, loads, run: () => G.ironRoute.deliver(trip) }
}

for (const reason of ['hidden', 'absent', 'project', 'budget', 'failed', 'single']) {
  test('leave ordinary log smelt alone: ' + reason, async t => {
    const { S, G, costs, run, loads, trip } = logDelivery(t)
    if (reason === 'hidden') S.canSee = () => false
    if (reason === 'absent') S.tableNear = () => null
    if (reason === 'project') { S.inProjectField = () => true; S.projectBill = () => ({ oak_log: 1 }) }
    if (reason === 'budget') S.stepDeadline = Date.now() + 233999
    if (reason === 'failed') G.fails['iron-smelt'] = 1
    if (reason === 'single') trip.cargo = 1
    assert.equal(await run(), false)
    assert.deepEqual(loads, [reason === 'single' || reason === 'project' ? 1 : 3])
    assert.equal(costs.crafts, 0)
    assert.equal(trip.delivered, 0)
  })
}

for (const reason of ['hunger', 'table', 'project', 'deadline', 'owner', 'cargo', 'away', 'full', 'combat', 'fuel']) {
  test('recheck log delivery during inventory sync: ' + reason, async t => {
    const { S, costs, advance, run, loads, trip, add } = logDelivery(t)
    S.resyncInventory = async () => {
      if (reason === 'hunger') S.bot.food = 10
      if (reason === 'table') S.canSee = () => false
      if (reason === 'project') S.inProjectField = () => true
      if (reason === 'deadline') advance(240001)
      if (reason === 'owner') S.ctx = { checkpoint() {} }
      if (reason === 'cargo') trip.cargo = 1
      if (reason === 'away') S.bot.entity.position.x += 20
      if (reason === 'full') S.freeSlots = () => 0
      if (reason === 'combat') S.bot._combat = { engaged: () => true }
      if (reason === 'fuel') add('coal')
    }
    if (reason === 'owner' || reason === 'deadline') await assert.rejects(run, { name: reason === 'owner' ? 'AbortError' : 'StepTimeout' })
    else assert.equal(await run(), false)
    assert.equal(costs.crafts, 1)
    assert.equal(costs.batches, 0)
    assert.deepEqual(loads, [])
    assert.equal(trip.delivered, 0)
  })
}

for (const reason of ['missing', 'cancel', 'late hunger', 'phantom output']) {
  test('one table batch, no unverified credit: ' + reason, async t => {
    const { S, G, trip, run, loads, costs } = logDelivery(t)
    const craft = S.bot.craft
    let calls = 0
    S.bot.craft = async (...args) => {
      calls++
      if (reason === 'missing') return
      if (reason === 'cancel') throw Object.assign(Error('cancelled'), { name: 'AbortError' })
      await craft(...args)
      if (reason === 'late hunger') S.bot.food = 10
    }
    if (reason === 'cancel') await assert.rejects(run, { name: 'AbortError' })
    else assert.equal(await run(), false)
    assert.equal(calls, 1)
    assert.equal(costs.tables + costs.walks, 0)
    assert.deepEqual(loads, reason === 'phantom output' ? [6] : [])
    assert.equal(trip.delivered, 0)
    assert.equal(trip.cargo, 6)
    assert.equal(S.count('raw_iron'), 8)
    assert.equal(G.state.dayStat?.ingots || 0, 0)
  })
}

for (const [chest, delivered, approaches, opens] of [
  ['stocked', 16, 2, 2],
  ['near', 16, 2, 2],
  ['failed', 14, 2, 2],
  ['late', 16, 2, 2],
  ['denied', 14, 2, 2],
  ['far', 14, 6, 0],
  [null, 14, 0, 0]
]) test('last iron shipment with ' + (chest || 'visible coal ore') + ' supply', async t => {
  const { steps, trip, costs, S } = await delivery(t, { cycles: { logs: 2, coal: 3, shield: true, chest, seam: !chest } })
  assert.equal(steps.length, chest === 'late' ? 24 : delivered === 16 ? 23 : 32)
  if (!chest) assert.equal(costs.coalTargets, 0)
  if (chest === 'late') assert.deepEqual(steps.slice(-4), ['iron', 'wood-stock', 'restock', 'iron-smelt'])
  assert.deepEqual(costs.receipt, chest === 'late' ? [14, 2, 0] : delivered === 16 ? [0, 0, 3] : undefined)
  assert.equal(steps.filter(id => id === 'restock').length, chest ? 2 : 5)
  assert.equal(costs.approaches || 0, approaches)
  assert.equal(costs.opens || 0, opens)
  assert.equal(costs.taken || 0, delivered === 16 ? 1 : 0)
  assert.equal(S.count('coal'), 0)
  assert.equal(S.count('iron_ingot'), delivered - 3)
  assert.equal(trip.delivered, delivered)
  assert.equal(trip.cargo, 16 - delivered)
  assert.equal(S.count('raw_iron'), trip.cargo)
})

test('the second near attempt can recover a distant chest on the first restock', async t => {
  const { steps, S, costs } = await delivery(t, { cycles: { logs: 2, coal: 3, shield: true, chest: 'retry', turns: 1 } })
  assert.deepEqual(steps, ['restock'])
  assert.equal(costs.approaches, 3)
  assert.equal(costs.opens, 1)
  assert.equal(S.count('coal'), 4)
})

function timberFixture({ S, G, add }, costs, home, mode) {
  const { bot } = S
  const Block = require('prismarine-block')(version)
  const base = new Vec3(22, 64, 0)
  const logs = Array.from({ length: 4 }, (_, i) => base.offset(0, i, 0))
  // Reveal the tree only for the final shipment, after the initial fuel has run out.
  const available = () => G.ironRoute.trip()?.delivered === 14 && S.count('raw_iron') === 2
  const { blockAt, findBlocks } = bot
  bot.blockAt = p => {
    if (p.x < 18) return blockAt(p)
    const name = available() && logs.some(q => q.equals(p)) ? 'oak_log' : p.y === 63 ? 'dirt' : 'air'
    const b = Block.fromStateId(registry.blocksByName[name].defaultState, 0)
    b.position = p
    return b
  }
  bot.findBlocks = opts => available() && opts.matching.includes?.(registry.blocksByName.oak_log.id)
    ? logs.slice() : findBlocks(opts)
  if (mode === 'refused') S.noDigAt = p => p.equals?.(base.offset(0, 2, 0))
  const { goto, digBlock, tableNear, ensureFurnace } = S
  S.ensureFurnace = async () => { assert.ok(G.ironRoute.atHome()); return ensureFurnace() }
  S.tableNear = () => G.ironRoute.atHome() ? tableNear() : null
  G.state.lightAt = Date.now() + 3600000
  costs.moves = []
  S.goto = async (goal, opts) => {
    if (goal.x === base.x) {
      assert.equal(opts.dig, false)
      assert.equal(opts.escalate, false)
      assert.equal(S.fuelPlan(1), null)
      costs.moves.push('tree')
      bot.entity.position = home.offset(21, 0, 0)
    } else if (goal.x === 0 && bot.entity.position.x > 18) {
      if (G.lastStep === 'iron-smelt') {
        assert.equal(opts.dig, false)
        assert.equal(opts.escalate, false)
        assert.ok(opts.ms <= 90000 && opts.ms === opts.maxMs)
      }
      costs.moves.push('home')
      if (mode === 'blocked' || (mode === 'retry' && costs.moves.length === 2)) return { ok: false }
      bot.entity.position = home
    } else return goto(goal, opts)
    return { ok: true }
  }
  let drops = 0
  costs.cuts = 0
  S.digBlock = async b => {
    if (b.name !== 'oak_log') return digBlock(b)
    assert.ok(S.inReach(b))
    const index = logs.findIndex(q => q.equals(b.position))
    assert.ok(index >= 0)
    logs.splice(index, 1)
    costs.cuts++
    drops++
    return true
  }
  S.pickup = async () => {
    if (!drops) return
    if (mode === 'cancel') throw Object.assign(Error('cancelled'), { name: 'AbortError' })
    if (mode !== 'missing') add('oak_log', drops)
    drops = 0
  }
}

for (const timber of ['legal', 'retry', 'refused', 'missing', 'blocked', 'cancel']) {
  test('last iron shipment with distant timber: ' + timber, async t => {
    const { steps, trip, S, costs, G } = await delivery(t, {
      cycles: { logs: 2, coal: 3, shield: true, chest: 'empty', timber }
    })
    assert.deepEqual(steps.slice(20, 22), ['iron', 'wood-stock'])
    assert.equal(costs.opens, 1)
    assert.equal(costs.taken, 0)
    assert.equal(costs.cuts, timber === 'refused' ? 0 : 4)
    const done = timber === 'legal' || timber === 'retry'
    assert.equal(trip.delivered, done ? 16 : 14)
    assert.equal(G.state.dayStat.ingots, trip.delivered)
    assert.equal(S.count('iron_ingot'), trip.delivered - 3)
    assert.equal(trip.cargo, done ? 0 : 2)
    assert.equal(S.count('raw_iron'), trip.cargo)
    if (done) {
      assert.deepEqual(steps.slice(22), timber === 'legal' ? ['iron-smelt'] : ['iron-smelt', 'mission-hold', 'iron-smelt'])
      assert.deepEqual(costs.moves, timber === 'legal' ? ['tree', 'home'] : ['tree', 'home', 'home'])
      assert.ok(G.ironRoute.atHome())
      assert.equal(S.logs(), 3)
      assert.equal(S.planks(), 2)
    } else if (timber === 'blocked') {
      assert.equal(steps.slice(22).filter(id => id === 'iron-smelt').length, 3)
      assert.equal(G.ironRoute.trip(), undefined)
      assert.equal(S.logs(), 4)
      assert.equal(G.ironRoute.atHome(), false)
    } else {
      assert.equal(G.ironRoute.trip(), trip)
      assert.equal(steps.slice(22).includes('iron-smelt'), false)
      assert.equal(S.logs(), 0)
      assert.deepEqual(costs.moves, timber === 'cancel' ? ['tree'] : ['tree', 'home'])
    }
  })
}

for (const delay of ['slow craft', 'return walk']) test('resize plank delivery after ' + delay, async context => {
  const { S, G, costs, trip, advance, add } = logDelivery(context)
  const smelt = G.steps.find(step => step.id === 'iron-smelt')
  if (delay === 'return walk') {
    S.bot.entity.position = new Vec3(21, 64, 0)
    assert.equal(await smelt.run(), false)
    G.fails['iron-smelt'] = 1
    S.stepDeadline = Date.now() + 240000
    S.goto = async () => { advance(20000); S.bot.entity.position = new Vec3(0, 64, 0); return { ok: true } }
  } else {
    const craft = S.bot.craft
    S.bot.craft = async (...args) => { advance(7000); return craft(...args) }
  }
  S.smelt = async (input, count) => {
    assert.equal(count, 5)
    assert.ok(S.stepDeadline - Date.now() >= 3 * (count * 10500 + 15000))
    S.items().find(item => item.name === input).count -= count
    S.bot.inventory.updateSlot(S.items().find(item => item.name.endsWith('_planks')).slot, null)
    add('iron_ingot', count)
    return count
  }
  assert.equal(await smelt.run(), true)
  assert.equal(costs.crafts, 1)
  assert.equal(S.logs(), 1)
  assert.equal(trip.delivered, 5)
  assert.equal(trip.cargo, 1)
  assert.equal(S.count('raw_iron'), 3)
})

test('keep cargo when the plank craft leaves too little time for one item', async context => {
  const { S, trip, advance, run, loads } = logDelivery(context)
  const craft = S.bot.craft
  S.bot.craft = async (...args) => { advance(164000); return craft(...args) }
  assert.equal(await run(), false)
  assert.equal(S.planks(), 4)
  assert.deepEqual(loads, [])
  assert.equal(trip.cargo, 6)
  assert.equal(trip.delivered, 0)
})

test('a missed walk allows only one plank attempt after returning', async t => {
  const { S, G, costs, trip, loads } = logDelivery(t)
  const smelt = G.steps.find(s => s.id === 'iron-smelt')
  S.bot.entity.position = new Vec3(21, 64, 0)
  assert.equal(await smelt.run(), false)
  assert.equal(costs.crafts, 0)
  S.bot.entity.position = new Vec3(0, 64, 0)
  S.bot.craft = async () => {} // no planks arrived
  G.fails['iron-smelt'] = 1
  assert.equal(await smelt.run(), false)
  assert.equal(costs.crafts, 1)
  assert.deepEqual(loads, [])
  G.fails['iron-smelt'] = 2
  assert.equal(await smelt.run(), false)
  assert.equal(costs.crafts, 1)
  assert.deepEqual(loads, [3])
  assert.equal(trip.cargo, 6)
  assert.equal(trip.delivered, 0)
})

// Observe the real atomic store. Keep goal saves and the empty init checkpoint
// separate from the first shipment and its immediate retry.
for (const failFirst of [false, true]) test('iron prepare checkpoint, rename failure=' + failFirst, async t => {
  const rename = fs.renameSync
  let attempts = 0
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(to) === 'autopilot-missions.json' && JSON.parse(fs.readFileSync(from)).missions.length) {
      attempts++
      if (failFirst && attempts === 1) throw Error('simulated rename failure')
    }
    return rename(from, to)
  })
  const cycles = { logs: 6, coal: 8, shield: true, turns: 0 }
  const first = await delivery(t, { cycles })
  mock.mock.restore()
  assert.equal(attempts, failFirst ? 2 : 1)
  const before = first.G.mission.status().active
  first.G.save() // persist the fixture's home and shaft before the first picker turn
  const reload = first.snapshot()
  first.G.dispose()
  const { resumed } = await delivery(t, { cycles, reload })
  assert.equal(resumed.revalidation.restart, true)
  assert.equal(resumed.active.id, before.id)
  assert.equal(resumed.active.trip.stage, 'prepare')
  assert.equal(resumed.active.spent.runs, 0)
})

test('aborted and failed iron steps checkpoint immediately at the same clock tick', t => {
  const { G } = rig(t, { mission: true })
  const saved = () => JSON.parse(fs.readFileSync(G.mission.status().file)).missions[0]
  G.mission.stepEnded('iron', 'aborted')
  const interrupted = saved()
  assert.equal(interrupted.resume.step, 'iron')
  assert.equal(interrupted.spent.runs, 0)
  G.mission.stepEnded('iron', 'fail')
  const failed = saved()
  assert.equal(failed.spent.runs, 1)
  assert.equal(failed.spent.fails, 1)
})

test('iron checkpoints preserve both pickups and charged steps across eight deliveries', async t => {
  const write = fs.writeFileSync, writes = []
  t.mock.method(fs, 'writeFileSync', (file, data, ...args) => {
    if (path.basename(file) === 'autopilot-missions.json.tmp') writes.push(data)
    return write(file, data, ...args)
  })
  const { trip } = await delivery(t, { cycles: { logs: 6, coal: 8, shield: true } })
  assert.equal(trip.delivered, 16)
  assert.equal(writes.length, 88)
  assert.equal(writes.some((s, i) => s === writes[i - 1]), false)
  const roots = writes.map(s => JSON.parse(s).missions[0]).filter(Boolean)
  assert.deepEqual(roots.filter(m => m.trip.stage === 'return').map(m => m.trip.cargo), Array(8).fill([1, 2]).flat())
  for (let i = 1; i <= 8; i++) {
    assert.ok(roots.some(m => m.trip.stage === 'deliver' && m.spent.runs === 2 * i - 1))
    assert.ok(roots.some(m => m.trip.delivered === 2 * i && m.spent.runs === 2 * i))
  }
})

// Fixed side seams. Only expose a face from the adjacent open tunnel cell.
function sparseMine({ S, G, M, add, advance }, costs, shaft, home, consume, { sparse: mode, shortage, blockedClimbs = 0, physics }, reload) {
  const { bot } = S
  const Block = require('prismarine-block')(version)
  const cells = new Map(), drops = []
  const ores = mode !== 'normal' ? [new Vec3(-12, 40, 1)] : [new Vec3(-8, 40, 1), new Vec3(-8, 41, 1), new Vec3(1, 41, -10), new Vec3(1, 40, 11)]
  const put = (p, name) => cells.set(p.toString(), name)
  for (const p of ores) put(p, 'iron_ore')
  const surface = S.block
  S.block = p => {
    if (p.y >= 60) return surface(p)
    const name = !p.x && !p.z && p.y >= shaft.bottom[1] ? 'ladder' : cells.get(p.toString()) || 'stone'
    const b = Block.fromStateId(registry.blocksByName[name].defaultState, 0)
    b.position = p
    if (name === 'ladder') b.getProperties = () => ({ facing: 'west' })
    return b
  }
  const here = () => bot.entity.position.floored()
  const visible = p => Math.abs(p.x - here().x) + Math.abs(p.z - here().z) === 1 && [0, 1].includes(p.y - here().y)
  S.canSee = b => here().y === 64 || visible(b.position)
  S.seen = re => ores.filter(visible).map(S.block).filter(b => re.test(b.name))
  S.approach = async b => visible(b.position)
  Object.assign(costs, { down: 0, up: 0, blocks: 0, cuts: 0, ore: 0, pickups: 0, deeper: [] })
  S.digBlock = async b => {
    const rung = b.position.equals(here().offset(0, -1, 0))
    assert.ok(rung || visible(b.position))
    const pick = S.toolFor(b).best
    if (!pick) return false
    advance(b.digTime(pick.type, false, false, false))
    if (++pick.durabilityUsed >= pick.maxDurability) bot.inventory.updateSlot(pick.slot, null)
    if (rung) bot.entity.position = b.position.offset(0.22, 0, 0.5)
    costs.cuts++
    put(b.position, 'air')
    if (b.name === 'iron_ore') { costs.ore++; drops.push(b.position) }
    else add('cobblestone')
    return true
  }
  let pending = false
  S.pickup = async () => {
    if (!drops.length) return
    costs.pickups++
    advance(750)
    // No entity left to chase. Inventory sync follows on the first step back.
    if ((shortage && mode !== 'lost') || ['late', 'abort', 'owner', 'foreign', 'phantom'].includes(mode)) {
      pending = true
      drops.length = 0
      return
    }
    for (const p of drops.splice(0)) if (mode !== 'lost' && p.distanceTo(here()) < 2) add('raw_iron')
  }
  S.placeAgainst = async (ref, face, name) => {
    consume(registry.itemsByName[name].id, null, 1)
    put(ref.position.plus(face), name)
    advance(250)
    return true
  }
  const walk = p => {
    const n = here().distanceTo(p)
    costs.blocks += n
    advance(n * 300)
    bot.entity.position = p.offset(0.5, 0, 0.5)
  }
  let aim
  bot.lookAt = async p => { aim = new Vec3(Math.floor(p.x), here().y, Math.floor(p.z)) }
  bot.setControlState = (key, on) => { if (key === 'forward' && on) walk(aim) }
  const back = () => walk(new Vec3(...shaft.bottom))
  S.goto = async (goal, opts) => {
    if (shortage) (costs.goals ??= []).push([goal.x, goal.y, goal.z, opts.dig, opts.escalate, opts.ms, opts.maxMs])
    if (physics && goal.y === shaft.entry[1]) return { ok: false }
    if (shortage && goal.y === shaft.entry[1]) {
      walk(new Vec3(...shaft.entry))
      return { ok: true }
    }
    if (goal.x || goal.z || goal.y !== shaft.bottom[1]) return { ok: false }
    if (pending) {
      add('raw_iron')
      pending = false
      if (mode === 'abort') G.mission.abort()
      if (mode === 'owner' && !shortage) S.ctx = { checkpoint() {} }
      if (mode === 'foreign') Object.assign(shaft, { digging: true, by: 'Other' })
    }
    back()
    return { ok: true }
  }
  if (!physics) M.LD.rideTo = async () => { costs.down++; advance(15000); bot.entity.position = new Vec3(...shaft.bottom).offset(0.5, 0, 0.5); return true }
  if (!shortage) M.LD.up = async () => {
    back()
    costs.up++
    costs.climbed = (costs.climbed || 0) + home.y - shaft.bottom[1]
    advance(750 * (home.y - shaft.bottom[1]))
    bot.entity.position = home
    return true
  }
  if (shortage && !reload) consume(registry.itemsByName.ladder.id, null, 5)
  if (physics) physicalShaft(S, M.LD, costs, advance, physics, cells)
  else if (shortage) {
    const down = M.LD.rideTo
    M.LD.rideTo = async (sh, y) => {
      if (y < sh.entry[1]) return down()
      costs.up++
      advance(750 * (sh.entry[1] - sh.bottom[1]))
      if (mode === 'owner') S.ctx = { checkpoint() {} }
      if (mode === 'injured') {
        bot.health = 8
        bot.food = 10
      }
      if (mode === 'deadline') advance(700000)
      if (mode === 'denied') G.allowedStep = id => id !== 'iron-smelt'
      if (mode === 'replacement') { G.mission.abort(); assert.ok(G.mission.begin('iron-expedition').ok) }
      if (costs.up <= blockedClimbs) return false
      if (mode === 'away') G.state.home = [12, 64, 0]
      bot.entity.position = home.offset(1, 1, 0)
      return true
    }
  }
  if (mode === 'normal') put(new Vec3(0, 38, 0), 'magma_block')
  const dig = M.LD.dig
  M.LD.putShaft = () => {}
  M.LD.dig = async (p, y, opts) => {
    costs.deeper.push(y)
    const result = await dig(p, y, opts)
    costs.end = result.end
    return result
  }
}

function defaultSearch(t) {
  const prior = process.env.AUTOPILOT_IRON_SEARCH
  process.env.AUTOPILOT_IRON_SEARCH = '0'
  t.after(() => {
    if (prior == null) delete process.env.AUTOPILOT_IRON_SEARCH
    else process.env.AUTOPILOT_IRON_SEARCH = prior
  })
}

for (const sparse of ['normal', 'late', 'lost', 'prompt', 'abort', 'owner', 'foreign', 'phantom']) test('sparse iron: ' + sparse, async t => {
  defaultSearch(t)
  const interrupted = ['abort', 'owner', 'foreign'].includes(sparse)
  const turns = sparse === 'normal' ? 12 : interrupted || sparse === 'lost' ? 2 : 3
  const cycles = { logs: 6, coal: 8, shield: true, turns, sparse, baseline: sparse === 'normal' ? 0 : 1 }
  const { costs, G, trip, S, inputs } = await delivery(t, { cycles, missingOutput: sparse === 'phantom' })
  const branches = G.state.ironViews.map(r => [r.dir, r.len])
  assert.equal(costs.ore, costs.pickups)
  if (sparse === 'normal') {
    assert.deepEqual(branches, [[1, 11], [2, 8], [3, 10], [1, 12], [2, 12], [3, 12], [1, 12]])
    assert.deepEqual(inputs, [1, 2, 1])
    assert.deepEqual([trip.delivered, costs.down, costs.up, costs.blocks, costs.cuts], [4, 4, 3, 154, 76])
    assert.deepEqual(costs.deeper, [36, 32])
    assert.equal(costs.end, 'unsafe landing')
    return
  }
  assert.deepEqual(branches, [[1, 12], [2, 12]])
  assert.equal(costs.blocks, 48)
  assert.equal(costs.ore, 1)
  const lost = sparse === 'lost'
  assert.deepEqual(costs.deeper, lost ? [36] : [])
  assert.equal(costs.cuts, lost ? 53 : 49)
  assert.equal(S.count('ladder'), lost ? 8 : 12)
  if (lost || interrupted) {
    assert.equal(costs.up, 0)
    assert.equal(trip.delivered, 0)
    assert.deepEqual(inputs, [])
    assert.equal(S.count('raw_iron'), lost ? 1 : 2)
    return
  }
  assert.equal(costs.climbed, 24)
  assert.equal(G.state.mineEmpty, 0)
  assert.deepEqual(inputs, [1])
  assert.equal(trip.delivered, sparse === 'phantom' ? 0 : 1)
})

for (const sparse of ['late', 'lost', 'injured', 'deadline', 'denied', 'away', 'abort', 'owner', 'foreign', 'phantom', 'debit']) test('sparse shortage: ' + sparse, async t => {
  defaultSearch(t)
  const turns = ['late', 'injured', 'denied', 'phantom', 'debit'].includes(sparse) ? 3 : 2
  const cycles = { logs: 6, coal: 8, shield: true, turns, sparse, baseline: 1, shortage: true, missingDebit: sparse === 'debit' }
  const { steps, costs, trip, G, S, inputs } = await delivery(t, { cycles, missingOutput: sparse === 'phantom' })
  assert.deepEqual(steps.slice(0, 2), ['wood-stock', 'iron'])
  assert.deepEqual(G.state.ironViews.map(r => [r.dir, r.len]), [[1, 12], [2, 12]])
  assert.deepEqual([costs.down, costs.up, costs.blocks, costs.cuts, costs.ore, costs.pickups], [1, 1, 48, 49, 1, 1])
  const foot = [0, 40, 0, false, false, 20000, 20000]
  assert.deepEqual(costs.goals, [foot, foot])
  assert.deepEqual(costs.deeper, [])
  assert.equal(S.count('ladder'), 7)
  assert.equal(trip.baseline, 1)
  const smelt = ['late', 'phantom', 'debit'].includes(sparse)
  assert.deepEqual(inputs, smelt ? [1] : [])
  assert.equal(trip.delivered, sparse === 'late' ? 1 : 0)
  assert.equal(S.count('raw_iron'), ['lost', 'late', 'phantom'].includes(sparse) ? 1 : 2)
  const spent = G.mission.status().active?.spent
  if (sparse === 'abort') assert.ok(!G.ironRoute.trip())
  else {
    assert.equal(spent.runs, sparse === 'owner' ? 0 : steps.filter(id => id.startsWith('iron')).length)
    assert.equal(spent.failsTotal, ['lost', 'deadline', 'denied', 'phantom', 'debit'].includes(sparse) ? 1 : 0)
  }
  if (sparse === 'lost') {
    assert.equal(G.stepWhy, 'short of ladders for extension')
    assert.deepEqual([trip.stage, trip.cargo, G.state.mineEmpty], ['prepare', 0, 2])
  } else if (['abort', 'owner', 'deadline'].includes(sparse)) {
    assert.deepEqual([trip.stage, trip.cargo, G.state.mineEmpty], ['extract', 0, 2])
  } else {
    assert.equal(G.state.mineEmpty, 0)
    if (sparse === 'injured') assert.equal(steps[2], 'eat')
    if (sparse === 'late') assert.equal(steps[2], 'iron-smelt')
    else assert.deepEqual([trip.stage, trip.cargo], [sparse === 'away' ? 'return' : 'deliver', 1])
  }
})

for (const [sparse, turns] of [
  ['late', 4], ['lost', 2], ['blocked', 5], ['injured', 3], ['owner', 2], ['replacement', 2],
  ['abort', 2], ['deadline', 2], ['denied', 4], ['phantom', 4], ['debit', 4], ['restart', 2]
]) test('sparse shortage retry: ' + sparse, async t => {
  defaultSearch(t)
  const cycles = { logs: 6, coal: 8, shield: true, turns, sparse, baseline: 1, shortage: true,
    blockedClimbs: sparse === 'blocked' ? Infinity : 1, missingDebit: sparse === 'debit' }
  const first = await delivery(t, { cycles, missingOutput: sparse === 'phantom' })
  const { steps, trip, G, costs, S, inputs } = first
  const { active, history } = G.mission.status()
  assert.deepEqual(steps.slice(0, 2), ['wood-stock', 'iron'])
  assert.deepEqual([costs.down, costs.cuts, costs.blocks, costs.deeper], [1, 49, 48, []])
  assert.equal(costs.up, steps.filter(id => id === 'iron').length)
  assert.equal(S.count('ladder'), 7)
  assert.equal(trip.baseline, 1)
  assert.equal(trip.delivered, sparse === 'late' ? 1 : 0)
  assert.deepEqual(inputs, ['late', 'phantom', 'debit'].includes(sparse) ? [1] : [])
  assert.equal(S.count('raw_iron'), ['lost', 'late', 'phantom'].includes(sparse) ? 1 : 2)
  if (['owner', 'abort', 'replacement', 'deadline', 'lost'].includes(sparse)) {
    assert.deepEqual([trip.stage, trip.cargo, G.state.mineEmpty], [sparse === 'lost' ? 'prepare' : 'extract', 0, 2])
    if (sparse === 'abort') assert.ok(!active)
    else if (sparse === 'replacement') {
      assert.notEqual(G.ironRoute.trip(), trip)
      assert.deepEqual([active.trip.stage, active.trip.cargo], ['prepare', 0])
    } else assert.equal(active.spent.failsTotal, sparse === 'owner' ? 0 : 1)
    return
  }
  assert.equal(G.state.mineEmpty, 0)
  if (sparse === 'blocked') {
    assert.deepEqual(steps.slice(2), ['iron', 'mission-hold', 'iron'])
    assert.ok(!active)
    const end = history.at(-1)
    assert.deepEqual([end.status, end.runs, end.value], ['failed', 3, 0])
    assert.match(end.why, /3 failures in a row/)
    return
  }
  if (['late', 'denied', 'debit', 'phantom'].includes(sparse)) {
    assert.deepEqual(steps.slice(2), ['iron', 'iron-smelt'])
    assert.equal(active.spent.runs, 3)
    assert.equal(active.spent.failsTotal, sparse === 'late' ? 1 : 2)
    assert.deepEqual([trip.stage, trip.cargo], sparse === 'late' ? ['prepare', 0] : ['deliver', 1])
    return
  }
  assert.deepEqual([trip.stage, trip.cargo, active.spent.runs, active.spent.failsTotal], ['return', 1, 1, 1])
  if (sparse === 'injured') { assert.equal(steps[2], 'eat'); return }

  assert.equal(G.stepWhy, 'blocked ladder on return')
  const foot = [0, 40, 0, false, false, 20000, 20000]
  assert.deepEqual(costs.goals, [foot, foot])
  const reload = first.snapshot()
  G.dispose()
  const next = await delivery(t, { cycles: { ...cycles, blockedClimbs: 0 }, reload })
  assert.equal(next.resumed.revalidation.restart, true)
  assert.equal(next.resumed.active.id, active.id)
  assert.deepEqual(next.resumed.active.trip, active.trip)
  assert.deepEqual(next.steps, ['iron', 'iron-smelt'])
  assert.deepEqual([next.costs.down, next.costs.up, next.costs.cuts], [0, 1, 0])
  assert.deepEqual(next.inputs, [1])
  assert.deepEqual([next.trip.delivered, next.S.count('raw_iron'), next.S.count('iron_ingot')], [1, 1, 1])
  const { spent } = next.G.mission.status().active
  assert.deepEqual([spent.runs, spent.failsTotal], [3, 1])
})

// Use the mined branch for collisions. Damage occurs after descent, before the loaded return.
function physicalShaft(S, L, costs, advance, damage, cells) {
  const { Physics, PlayerState } = require('prismarine-physics')
  const Block = require('prismarine-block')(version)
  const { bot } = S
  const cache = new Map()
  const world = { getBlock(p) {
    const q = p.floored(), key = String(q)
    if (!cache.has(key)) {
      const rung = !q.x && !q.z && q.y >= 40 && q.y < 65
      const b = rung ? Block.fromProperties(registry.blocksByName.ladder.id, { facing: 'west', waterlogged: false }, 0)
        : Block.fromStateId(registry.blocksByName[q.y >= 65 ? 'air' : cells.get(key) || 'stone'].defaultState, 0)
      b.position = q
      cache.set(key, b)
    }
    return cache.get(key)
  } }
  const physics = Physics(registry, world)
  costs.rides = []
  const { up, rideTo: ride } = L
  L.rideTo = async (sh, y, ...args) => {
    if (y > sh.bottom[1]) return ride(sh, y, ...args)
    costs.down++
    return simulate(() => ride(sh, y, ...args))
  }
  L.up = async sh => {
    if (++costs.up === 1) cache.clear()
    if (costs.up === 1 && damage !== 'intact') {
      const p = new Vec3(0, 42, 0)
      const b = Block.fromStateId(registry.blocksByName[damage].defaultState, 0)
      b.position = p
      cache.set(String(p), b)
    }
    return simulate(() => up(sh))
  }
  async function simulate(run) {
    const { block, wait, placeAgainst, canSee } = S
    const { lookAt, clearControlStates, setControlState } = bot
    const timeout = global.setTimeout
    Object.assign(bot.entity, { effects: {}, velocity: new Vec3(0, 0, 0), yaw: 0, pitch: 0 })
    bot.controlState = {}
    bot.lookAt = async p => { const d = p.minus(bot.entity.position); bot.entity.yaw = Math.atan2(-d.x, -d.z) }
    bot.clearControlStates = () => { bot.controlState = {} }
    bot.setControlState = (k, value) => { bot.controlState[k] = value }
    S.block = world.getBlock
    S.canSee = b => b.position.equals(new Vec3(1, 42, 0)) && S.dist(b.position) < 4
    S.placeAgainst = async (ref, face, name) => {
      const p = ref.position.plus(face)
      if (name !== 'ladder' || !p.equals(new Vec3(0, 42, 0)) || world.getBlock(p).name !== 'air') return false
      await placeAgainst(ref, face, name)
      cache.delete(String(p))
      return true
    }
    let ticks = 0, powered = 0
    function tick(ms) {
      for (let i = 0; i < ms; i += 50) {
        advance(50)
        ticks++
        if (bot.controlState.forward) powered++
        const state = new PlayerState(bot, { forward: false, back: false, left: false, right: false, ...bot.controlState })
        physics.simulatePlayer(state, world).apply(bot)
        bot.emit('physicsTick')
      }
    }
    S.wait = async ms => tick(ms)
    global.setTimeout = (fn, ms) => { tick(ms); fn() }
    try {
      return await run()
    } finally {
      costs.rides.push({ ticks, powered, end: bot.entity.position.floored() })
      global.setTimeout = timeout
      Object.assign(S, { block, wait, placeAgainst, canSee })
      Object.assign(bot, { lookAt, clearControlStates, setControlState })
    }
  }
}

for (const physics of ['intact', 'air', 'bedrock']) test('physical shaft ' + physics, async t => {
  defaultSearch(t)
  const cycles = { logs: 6, coal: 8, shield: true, turns: physics === 'bedrock' ? 5 : 3, sparse: 'late', baseline: 1, shortage: true, physics }
  const { steps, costs, trip, S, G, inputs } = await delivery(t, { cycles })
  const blocked = physics === 'bedrock'
  assert.deepEqual([costs.down, costs.cuts, costs.blocks, costs.deeper], [1, 49, 48, []])
  assert.equal(S.count('ladder'), physics === 'air' ? 6 : 7)
  assert.equal(S.count('raw_iron'), blocked ? 2 : 1)
  assert.equal(trip.delivered, blocked ? 0 : 1)
  assert.deepEqual(inputs, blocked ? [] : [1])
  const [down, ...returns] = costs.rides
  assert.deepEqual(down.end, new Vec3(0, 40, 0))
  assert.equal(returns.length, blocked ? 3 : 1)
  for (const r of returns) {
    assert.deepEqual(r.end, blocked ? new Vec3(0, 40, 0) : new Vec3(1, 65, 0))
    assert.ok(r.powered > 0 && r.powered <= (blocked ? 210 : 230))
  }
  if (blocked) {
    assert.deepEqual(steps, ['wood-stock', 'iron', 'iron', 'mission-hold', 'iron'])
    const end = G.mission.status().history.at(-1)
    assert.deepEqual([end.status, end.runs, end.value], ['failed', 3, 0])
    assert.deepEqual(costs.goals.slice(2), Array(3).fill([1, 65, 0, false, false, 20000, undefined]))
  } else assert.deepEqual(steps, ['wood-stock', 'iron', 'iron-smelt'])
})
