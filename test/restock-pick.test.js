'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')
const version = '1.21.6'
const registry = require('minecraft-data')(version)
const Item = require('prismarine-item')(version)
const windows = require('prismarine-windows')(version)
const makeSkills = require('../brain/autopilot/skills')
const makeGoals = require('../brain/autopilot/goals')
const makePlan = require('../brain/autopilot/plan')
const axe = 'stone_axe', stone = 'stone_pickaxe', iron = 'iron_pickaxe'
const axes = Array(8).fill(axe)
function item(name) {
  if (typeof name !== 'string') return name
  return new Item(registry.itemsByName[name].id, 1)
}

function fixture(contents, bag = axes, fail = () => {}, sync = true) {
  const bot = Object.assign(new EventEmitter(), {
    version, registry, clickWindow() {}, equip() {}, unequip() {}, username: 'Synthetic', _placed: { v: 1 },
    entity: { position: new Vec3(0, 64, 0) }, pathfinder: { setMovements() {}, setGoal() {} },
    inventory: windows.createWindow(0, 'minecraft:inventory', 'Inventory'),
    findBlocks: () => [new Vec3(1, 64, 0)], blockAt: p => ({ name: 'chest', position: p })
  })
  const chest = windows.createWindow(1, 'minecraft:generic_9x3', 'Chest')
  contents.forEach((name, i) => chest.updateSlot(i, item(name)))
  bag.forEach((name, i) => {
    bot.inventory.updateSlot(9 + i, item(name))
    chest.updateSlot(chest.inventoryStart + i, item(name))
  })
  const calls = []
  // Like Mineflayer, move the first matching stack and optionally defer bag updates until close.
  bot.transfer = async ({ itemType, sourceStart, sourceEnd, count }) => {
    const it = chest.findItemRange(sourceStart, sourceEnd, itemType, null, false)
    calls.push(it.name)
    if (fail(it, calls) || count !== 1 || !chest.emptySlotCount()) return
    chest.updateSlot(it.slot, null)
    chest.updateSlot(chest.firstEmptySlotRange(chest.inventoryStart, chest.inventoryEnd), it)
    if (sync) syncBag()
  }
  chest.withdraw = (itemType, metadata, count) => bot.transfer({ itemType, sourceStart: 0, sourceEnd: chest.inventoryStart, count })
  const syncBag = () => chest.items().forEach((it, i) => bot.inventory.updateSlot(9 + i, it))
  chest.close = syncBag
  bot.openContainer = async () => chest
  const api = { statePath: f => __filename + '/' + f, profile: { get: () => ({}) }, log() {} }
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  S.goto = async () => ({ ok: true })
  const G = makeGoals(S, {}, api, () => {})
  G._pickScope = { home: bot.entity.position }
  G.save = () => {}
  makePlan(G, S, {}, api, () => {})
  G.dispose()
  const step = G.steps.find(s => s.id === 'restock')
  return { S, G, calls, run: step.run, delta: () => S.items().slice(bag.length).map(i => i.name) }
}

for (const order of [[axe, stone], [stone, axe]]) {
  test('one tool slot left: ' + order.join(', '), async () => {
    const f = fixture(order)
    assert.equal(await f.run(), true)
    assert.deepEqual(f.delta(), [stone])
    assert.equal(f.S.toolTier('pickaxe'), 2)
  })
}

function withUses(n) {
  const pick = item(stone)
  pick.durabilityUsed = pick.maxDurability - n
  return pick
}

test('window-only updates respect the cap, food order and minimum tier', async () => {
  const f = fixture(['bread', axe, 'apple', 'diamond_pickaxe', iron, stone], axes.slice(1), undefined, false)
  await f.run()
  assert.deepEqual(f.delta(), ['bread', stone, 'apple', axe])
  assert.deepEqual(f.calls, f.delta())
})

test('a worn first stack cannot mask a three-use stone pick', async () => {
  const f = fixture([axe, withUses(2), iron, withUses(3)])
  await f.run()
  assert.deepEqual(f.delta(), [stone])
  const tools = require('../brain/mining/tools')({ bot: f.S.bot, limits: {} })
  assert.equal(tools.totalUses(), 3)
  assert.equal(tools.canHarvest({ name: 'iron_ore' }), true)
  assert.equal(tools.canHarvest({ name: 'diamond_ore' }), false)
})

test('failed stone withdrawal leaves room for iron before diamond or axe', async () => {
  const f = fixture([axe, 'diamond_pickaxe', iron, stone], axes, it => {
    if (it.name === stone) throw new Error('refused')
  })
  await f.run()
  assert.deepEqual(f.calls, [stone, iron])
  assert.deepEqual(f.delta(), [iron])
  assert.equal(f.S.toolTier('pickaxe'), 3)
})

test('at cap never withdraws, even with no pick', async () => {
  const f = fixture([axe, stone], [...axes, axe])
  assert.equal(await f.run(), false)
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.delta(), [])
})

test('existing usable pick or no eligible pick preserves ordinary order', async () => {
  for (const f of [fixture([axe, stone], [...axes.slice(1), iron]), fixture([axe, 'wooden_pickaxe', 'golden_pickaxe', withUses(2)])]) {
    await f.run()
    assert.deepEqual(f.delta(), [axe])
  }
})

test('a resolved no-op falls back to ordinary tools, or cools down if nothing moved', async () => {
  const f = fixture([axe, stone], axes, it => it.name === stone)
  assert.equal(await f.run(), true)
  assert.deepEqual(f.delta(), [axe])
  assert.ok(f.G.state.restockAt <= Date.now() + 180000)
  const empty = fixture([stone], axes, () => true)
  assert.equal(await empty.run(), false)
  assert.deepEqual(empty.delta(), [])
  assert.ok(empty.G.state.restockAt > Date.now() + 840000)
})

test('cancellation stops fallback', async () => {
  const f = fixture([axe, stone], axes, () => { throw Object.assign(new Error('cancel'), { name: 'AbortError' }) })
  await assert.rejects(f.run(), { name: 'AbortError' })
  assert.deepEqual(f.calls, [stone])
  assert.deepEqual(f.delta(), [])
})

test('food gets the last free slot before any tool', async () => {
  const f = fixture(['bread', axe, stone], [...axes, ...Array(27).fill('sand')])
  await f.run()
  assert.deepEqual(f.delta(), ['bread'])
})

test('a worn bag pick does not satisfy the mining requirement', async () => {
  const f = fixture([axe, iron], [...axes.slice(1), withUses(2)])
  await f.run()
  assert.deepEqual(f.delta(), [iron])
})

test('plain travel and open order survive a denied chest, without looking ahead for picks', async () => {
  const f = fixture([axe])
  const bot = f.S.bot, open = bot.openContainer, visits = []
  bot.findBlocks = () => [1, 2, 3].map(x => new Vec3(x, 64, 0))
  f.S.goto = async (_, opts) => {
    assert.equal(opts.dig, false)
    assert.equal(opts.escalate, false)
    return { ok: true }
  }
  bot.openContainer = async block => {
    visits.push(block.position.x)
    if (block.position.x === 1) throw new Error('denied')
    if (block.position.x === 3) {
      const chest = await open()
      chest.updateSlot(0, item(stone))
      return chest
    }
    return open()
  }
  await f.run()
  assert.deepEqual(visits, [1, 2, 3])
  assert.deepEqual(f.delta(), [axe])
  assert.deepEqual(f.calls, [axe])
})
