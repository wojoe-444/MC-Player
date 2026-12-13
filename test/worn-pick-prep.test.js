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

function rig(t, { mission = false, picks = [2, 2], cobble = 12, sticks = 6, logs = 16 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pick-prep-'))
  const registryPath = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  t.after(() => {
    if (registryPath === undefined) delete process.env.BOT_REGISTRY
    else process.env.BOT_REGISTRY = registryPath
  })
  const bot = Object.assign(new EventEmitter(), {
    version, registry, clickWindow() {}, equip() {}, unequip() {}, username: 'Synthetic', _placed: { v: 1 },
    health: 20, food: 20, time: { day: 3, timeOfDay: 5000 }, game: { dimension: 'overworld' },
    entity: { position: new Vec3(0, 64, 0) }, pathfinder: { setMovements() {}, setGoal() {} },
    inventory: windows.createWindow(0, 'minecraft:inventory', 'Inventory'),
    findBlock: () => null, findBlocks: () => [], blockAt: position => ({ name: position.y === 64 ? 'red_bed' : 'air', position, boundingBox: 'empty' })
  })
  let slot = 9
  function add(name, count = 1, uses) {
    if (!count) return
    const it = new Item(registry.itemsByName[name].id, count)
    if (uses != null) it.durabilityUsed = it.maxDurability - uses
    bot.inventory.updateSlot(slot++, it)
  }
  for (const n of picks) add(stone, 1, n)
  add('crafting_table'); add('cobblestone', cobble); add('stick', sticks)
  add('stone_axe'); add('stone_sword'); add('stone_shovel'); add('oak_log', logs); add('bread', 16); add('torch', 48); add('ladder', 12); add('furnace'); add('coal', 20)
  let now = Date.now()
  const api = { statePath: f => path.join(dir, f), now: () => now, profile: { get: () => ({ role: 'hillclimber', steps: null }) }, log() {} }
  const S = require('../brain/autopilot/skills')({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  const M = require('../brain/autopilot/mining')(S, api, () => {})
  const G = require('../brain/autopilot/goals')(S, M, api, (tag, msg) => { if (tag === 'GOAL_ERR') throw Error(msg) })
  t.after(() => { G.dispose(); fs.rmSync(dir, { recursive: true, force: true }) })
  G.cool.storage = G.cool.seeds = Infinity // unrelated base chores already attempted
  G.state.home = [0, 64, 0]
  G.state.mine = { ladder: true, entry: [0, 65, 0], bottom: [0, 40, 0] }
  require('../brain/autopilot/plan')(G, S, M, api, () => {})
  const kit = G.steps.find(s => s.id === 'tool-kit')
  if (mission) {
    G.mission.optIn(true); now += 3000
    assert.ok(G.mission.enabled())
    assert.ok(G.mission.begin('iron-expedition').ok)
  }
  return { S, G, M, kit, add, clock: api.now, advance: ms => { now += ms } }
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

async function delivery(t, material, missingOutput = false) {
  const r = rig(t, { mission: true, picks: [], cobble: 3 })
  const { S, M, G, add, clock, advance } = r
  const { bot } = S
  add(material + '_pickaxe')
  t.mock.method(Date, 'now', clock)
  S.wait = async ms => advance(ms)
  const costs = simulateCrafts(r)
  const home = new Vec3(0.5, 64, 0.5)
  bot.entity.position = home
  bot.entity.onGround = true
  bot.entities = {}
  bot.world = { getBlockStateId: () => null }
  const shaft = { ...G.state.mine, id: 'fixture', wall: [1, 0] }
  const foot = new Vec3(...shaft.bottom)
  Object.assign(M.LD, {
    nearestShaft: () => shaft, shafts: () => [shaft], clearPlug: async () => 0,
    rideTo: async () => { bot.entity.position = foot.offset(0.5, 0, 0.5); return true },
    up: async () => { bot.entity.position = home; return true }
  })
  const Block = require('prismarine-block')(version)
  const ore = foot.offset(0, 0, 1)
  let mined = false
  S.block = p => {
    if (p.y >= 60) return bot.blockAt(p)
    const name = p.equals(foot) ? 'ladder' : p.equals(ore) && !mined ? 'iron_ore' : 'stone'
    const b = Block.fromStateId(registry.blocksByName[name].defaultState, 0)
    b.position = p
    return b
  }
  S.seen = re => !mined && bot.entity.position.y === 40 && re.test('iron_ore') ? [S.block(ore)] : []
  S.approach = async () => true
  S.pickup = async () => {}
  S.digBlock = async b => {
    assert.equal(b.name, 'iron_ore')
    const pick = S.toolFor(b).best
    assert.equal(pick.name, stone)
    pick.durabilityUsed++
    mined = true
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
  let output
  bot.openFurnace = async () => ({
    inputItem() {}, fuelItem() {}, outputItem: () => output, close() {},
    putFuel: consume,
    putInput(id, meta, n) {
      consume(id, meta, n)
      output = { count: n }
    },
    takeOutput() {
      if (!missingOutput) add('iron_ingot', output.count)
      output = null
    }
  })
  const trip = G.ironRoute.trip()
  const steps = []
  for (let i = 0; i < 4 && !trip.delivered; i++) {
    await G.step()
    steps.push(G.lastStep)
    advance(16000)
  }
  return { steps, trip, S, costs, G }
}

for (const material of ['diamond', 'netherite']) test('delivery with last cobble and ' + material, async t => {
  const { steps, trip, S, costs } = await delivery(t, material)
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
  const { steps, trip, S, G } = await delivery(t, 'netherite', true)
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
