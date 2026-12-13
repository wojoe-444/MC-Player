'use strict'
// Review probe (2026-12-13): does the torches step keep its stated reserve of
// eight logs when it makes charcoal from logs with no other fuel in the bag?
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')
const version = '1.21.6'
const registry = require('minecraft-data')(version)
const Item = require('prismarine-item')(version)
const windows = require('prismarine-windows')(version)

function rig(t, { logs, birch = 0, planks = 0, sticks = 8, refill = 4, tools = true, ladders = 0 }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torch-reserve-'))
  const prior = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  t.after(() => {
    if (prior === undefined) delete process.env.BOT_REGISTRY
    else process.env.BOT_REGISTRY = prior
  })
  const bot = Object.assign(new EventEmitter(), {
    version, registry, clickWindow() {}, equip() {}, unequip() {}, username: 'Synthetic', _placed: { v: 1 },
    health: 20, food: 20, time: { day: 3, timeOfDay: 5000 }, game: { dimension: 'overworld' },
    entity: { position: new Vec3(0, 64, 0) }, pathfinder: { setMovements() {}, setGoal() {} },
    inventory: windows.createWindow(0, 'minecraft:inventory', 'Inventory'),
    findBlock: () => null, findBlocks: () => [], blockAt: position => ({ name: position.y === 64 ? 'red_bed' : 'air', position, boundingBox: 'empty' })
  })
  const add = (name, count = 1) => {
    if (!count) return
    const item = registry.itemsByName[name]
    const stack = bot.inventory.items().find(i => i.name === name && i.count + count <= item.stackSize)
    if (stack) stack.count += count
    else bot.inventory.updateSlot(bot.inventory.firstEmptyInventorySlot(), new Item(item.id, count))
  }
  const take = (id, n) => {
    for (const it of bot.inventory.items()) {
      if (n <= 0) break
      if (it.type !== id) continue
      const k = Math.min(n, it.count); n -= k; it.count -= k
      if (!it.count) bot.inventory.updateSlot(it.slot, null)
    }
    assert.equal(n, 0, 'took more than the bag held')
  }
  if (tools) { add('stone_pickaxe'); add('stone_pickaxe') }
  add('ladder', ladders); add('stone_axe'); add('stone_sword'); add('crafting_table')
  add('cobblestone', 20); add('stick', sticks); add('oak_log', logs); add('birch_log', birch); add('oak_planks', planks); add('bread', 16)
  const api = { statePath: f => path.join(dir, f), now: () => Date.now(), profile: { get: () => ({ role: 'hillclimber', steps: null }) }, log() {} }
  const S = require('../brain/autopilot/skills')({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  const G = require('../brain/autopilot/goals')(S, {}, api, () => {})
  t.after(() => { G.dispose(); fs.rmSync(dir, { recursive: true, force: true }) })
  G.state.home = [0, 64, 0]
  require('../brain/autopilot/plan')(G, S, {}, api, () => {})
  // A placed furnace in reach; the window applies loads to the bag and smelts at once.
  S.wait = async () => {}
  S.ensureFurnace = async () => ({ name: 'furnace', position: new Vec3(1, 64, 0) })
  const loads = []
  bot.openFurnace = async () => {
    let fuel = null, input = null, out = null
    return {
      outputItem: () => out, inputItem: () => input, fuelItem: () => fuel,
      async putFuel(id, m, n) { take(id, n); fuel = { name: registry.items[id].name, count: n }; loads.push(['fuel', registry.items[id].name, n]) },
      async putInput(id, m, n) { take(id, n); input = { name: registry.items[id].name, count: n }; fuel.count -= Math.ceil(n / 1.5); out = { count: n }; loads.push(['input', registry.items[id].name, n]) },
      async takeOutput() { add('charcoal', out.count); out = null; input = null },
      async takeInput() {}, async takeFuel() { add(fuel.name, fuel.count); fuel = null }, close() {}
    }
  }
  const table = { name: 'crafting_table', position: new Vec3(1, 64, 0) }
  S.tableNear = () => table
  S.ensureTable = async () => table
  S.resyncInventory = S.pickup = async () => {}
  S.skyVisible = () => true
  api.treefarm = {
    naturalPolicy: () => ({ natural: false }),
    farm: { has: () => true, harvest: async () => { add('oak_log', refill); return { logs: refill } } }
  }
  const { Recipe } = require('prismarine-recipe')(registry)
  bot.recipesAll = id => Recipe.find(id, null)
  bot.recipesFor = id => bot.recipesAll(id).filter(r => r.delta.every(d =>
    d.count >= 0 || bot.inventory.count(d.id, null) >= -d.count))
  bot.craft = async (recipe, times) => {
    for (const d of recipe.delta) if (d.count < 0 && bot.inventory.count(d.id, null) < -d.count * times) throw Error('missing ingredient')
    for (const d of recipe.delta) {
      if (d.count < 0) take(d.id, -d.count * times)
      else for (let i = 0; i < times; i++) add(registry.items[d.id].name, d.count)
    }
  }
  return { S, G, bot, loads, removeLog: () => take(registry.itemsByName.oak_log.id, 1), step: G.steps.find(s => s.id === 'torches') }
}

for (const logs of [12, 13, 14, 20]) test(`torches from ${logs} logs keeps the stated reserve of 8`, async t => {
  const { S, step, loads } = rig(t, { logs })
  assert.equal(step.need(), true)
  assert.equal(await step.run(), true)
  const left = S.logs()
  t.diagnostic(`logs ${logs} -> ${left}; furnace loads ${JSON.stringify(loads)}; torches ${S.count('torch')}`)
  assert.ok(left >= 8, `expected at least 8 logs kept, ${left} left`)
})

for (const stock of [{ logs: 8, birch: 4 }, { logs: 12, sticks: 0 }, { logs: 12, planks: 4 }]) {
  test('charcoal and sticks preserve eight logs with ' + JSON.stringify(stock), async t => {
    const { S, step } = rig(t, stock)
    assert.equal(await step.run(), true)
    assert.ok(S.logs() >= 8)
    assert.equal(S.count('torch'), stock.planks ? 16 : 12)
  })
}

test('wood lost while approaching the furnace cancels the load before either transfer', async t => {
  const { S, step, loads, removeLog } = rig(t, { logs: 12 })
  S.ensureFurnace = async () => { removeLog(); return { name: 'furnace' } }
  assert.equal(await step.run(), false)
  assert.deepEqual(loads, [])
  assert.equal(S.logs(), 10)
})

// Keep production priority, eligibility, failure cooldowns and skill contracts.
// Advance past the one-second success cooldown between productive jobs.
for (const [stock, harvests, batches] of [
  [{}, 2, 2], [{ logs: 8, birch: 4 }, 2, 2], [{ planks: 1 }, 2, 2],
  [{ ladders: 3 }, 2, 2], [{ ladders: 3, sticks: 0 }, 2, 2], [{ ladders: 3, tools: false }, 2, 2],
  [{ sticks: 0 }, 3, 2], [{ tools: false }, 3, 2], [{ tools: false, sticks: 0 }, 3, 2],
  [{ refill: 0 }, 1, 1], [{ refill: 16 }, 1, 2], [{ ladders: 3, refill: 16 }, 1, 2]
]) {
  test('low stock progression ' + JSON.stringify(stock), async t => {
    const { S, G } = rig(t, { logs: 12, ...stock })
    const steps = ['tool-kit', 'torches', 'wood-stock', 'iron']
    G.steps.splice(0, G.steps.length, ...G.steps.filter(s => steps.includes(s.id)))
    const iron = G.steps.find(s => s.id === 'iron')
    const jobs = []
    for (let i = 0; i < 12; i++) {
      const job = G.pick()
      assert.ok(job, JSON.stringify(jobs))
      if (job === iron) break
      await G.step()
      jobs.push(job.id)
      assert.ok(S.logs() >= 8)
      if (job.id === 'torches') assert.equal(iron.need(), true, 'ready after first smelt')
      if (!G.fails[job.id]) G.cool[job.id] = 0
      else assert.ok(job.id === 'wood-stock' && stock.refill === 0)
    }
    t.diagnostic(JSON.stringify({ jobs, logs: S.logs(), torches: S.count('torch') }))
    assert.equal(G.pick()?.id, 'iron')
    assert.equal(S.count('stone_pickaxe'), 2)
    assert.equal(S.count('ladder'), 3)
    assert.ok(S.count('torch') >= (stock.refill === 0 ? 12 : 24))
    assert.equal(jobs.filter(id => id === 'wood-stock').length, harvests)
    assert.equal(jobs.filter(id => id === 'torches').length, batches)
  })
}

test('failed plank craft uses the original log budget', async t => {
  const { bot, S, step, loads } = rig(t, { logs: 12 })
  const craft = bot.craft
  bot.craft = async (r, times) => {
    if (registry.items[r.result.id].name === 'oak_planks') throw Error('craft failed')
    await craft(r, times)
  }
  assert.equal(await step.run(), true)
  assert.deepEqual(loads, [['fuel', 'oak_log', 2], ['input', 'oak_log', 2]])
  assert.equal(S.logs(), 8)
  assert.equal(S.count('torch'), 8)
})

test('failed sticks do not convert alternate species or load the furnace', async t => {
  const { bot, S, step, loads } = rig(t, { logs: 7, birch: 5, sticks: 0 })
  const craft = bot.craft
  bot.craft = async (r, times) => {
    if (registry.items[r.result.id].name === 'stick') throw Error('craft failed')
    await craft(r, times)
  }
  assert.equal(await step.run(), false)
  assert.equal(S.logs(), 11)
  assert.equal(S.count('birch_log'), 5)
  assert.deepEqual(loads, [])
  bot.craft = craft
  assert.equal(step.need(), true)
  assert.equal(await step.run(), true)
  assert.equal(S.logs(), 8)
  assert.equal(S.count('torch'), 12)
})

test('project stock stays under the existing project bill', async t => {
  const { S, step, loads } = rig(t, { logs: 12, planks: 1 })
  S.inProjectField = () => true
  S.projectBill = () => ({ oak_log: 12, oak_planks: 1 })
  assert.equal(await step.run(), false)
  assert.equal(S.logs(), 12)
  assert.equal(S.planks(), 1)
  assert.deepEqual(loads, [])
})

test('cancellation after plank preparation prevents sticks and furnace work', async t => {
  const { S, step, loads } = rig(t, { logs: 12, sticks: 0 })
  const craft = S.craft
  const abort = Object.assign(Error('cancelled'), { name: 'AbortError' })
  S.craft = async (...args) => {
    const result = await craft(...args)
    S.ctx = { aborted: true, checkpoint() { throw abort } }
    return result
  }
  await assert.rejects(step.run(), abort)
  assert.equal(S.logs(), 11)
  assert.equal(S.planks(), 4)
  assert.equal(S.count('stick'), 0)
  assert.deepEqual(loads, [])
  S.ctx = null
  S.craft = craft
  assert.equal(step.need(), true)
  assert.equal(await step.run(), true)
  assert.equal(S.logs(), 8)
  assert.equal(S.count('torch'), 12)
})

test('one plank from another species keeps the existing one-item load', async t => {
  const { S, step, loads } = rig(t, { logs: 4, birch: 8, planks: 1 })
  assert.equal(await step.run(), true)
  assert.deepEqual(loads, [['fuel', 'oak_planks', 1], ['input', 'birch_log', 1]])
  assert.equal(S.logs(), 11)
})

test('resume after stick crafting with only the two fuel planks left', async t => {
  const { S, step, loads } = rig(t, { logs: 11, planks: 2, sticks: 4 })
  assert.equal(step.need(), true)
  assert.equal(await step.run(), true)
  assert.deepEqual(loads, [['fuel', 'oak_planks', 2], ['input', 'oak_log', 3]])
  assert.equal(S.logs(), 8)
  assert.equal(S.count('torch'), 12)
})

test('below the refill threshold no preparation runs', async t => {
  const { S, step, loads } = rig(t, { logs: 11, sticks: 0 })
  assert.equal(step.need(), false)
  assert.equal(await step.run(), false)
  assert.equal(S.logs(), 11)
  assert.equal(S.planks(), 0)
  assert.deepEqual(loads, [])
})
