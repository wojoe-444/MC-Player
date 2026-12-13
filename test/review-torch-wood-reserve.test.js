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

function rig(t, { logs, birch = 0, planks = 0, sticks = 8 }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torch-reserve-'))
  const bot = Object.assign(new EventEmitter(), {
    version, registry, clickWindow() {}, equip() {}, unequip() {}, username: 'Synthetic', _placed: { v: 1 },
    health: 20, food: 20, time: { day: 3, timeOfDay: 5000 }, game: { dimension: 'overworld' },
    entity: { position: new Vec3(0, 64, 0) }, pathfinder: { setMovements() {}, setGoal() {} },
    inventory: windows.createWindow(0, 'minecraft:inventory', 'Inventory'),
    findBlock: () => null, findBlocks: () => [], blockAt: position => ({ name: position.y === 64 ? 'red_bed' : 'air', position, boundingBox: 'empty' })
  })
  let slot = 9
  const add = (name, count = 1) => { if (count) bot.inventory.updateSlot(slot++, new Item(registry.itemsByName[name].id, count)) }
  const take = (id, n) => {
    for (const it of bot.inventory.items()) {
      if (n <= 0) break
      if (it.type !== id) continue
      const k = Math.min(n, it.count); n -= k; it.count -= k
      if (!it.count) bot.inventory.updateSlot(it.slot, null)
    }
    assert.equal(n, 0, 'took more than the bag held')
  }
  add('stone_pickaxe'); add('stone_pickaxe'); add('stone_axe'); add('stone_sword'); add('crafting_table')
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
      async putInput(id, m, n) { take(id, n); input = { name: registry.items[id].name, count: n }; out = { count: n }; loads.push(['input', registry.items[id].name, n]) },
      async takeOutput() { add('charcoal', out.count); out = null; input = null },
      async takeInput() {}, async takeFuel() { fuel = null }, close() {}
    }
  }
  // Torch crafts: one charcoal and one stick make four.
  S.craft = async (name, target) => {
    if (name !== 'torch') return false
    if (!S.count('stick')) {
      if (S.count('oak_planks') < 2) {
        take(registry.itemsByName.oak_log.id, 1)
        add('oak_planks', 4)
      }
      take(registry.itemsByName.oak_planks.id, 2)
      add('stick', 4)
    }
    while (S.count('torch') < target && S.count('charcoal') && S.count('stick')) {
      take(registry.itemsByName.charcoal.id, 1); take(registry.itemsByName.stick.id, 1); add('torch', 4)
    }
    return S.count('torch') >= target
  }
  return { S, G, loads, removeLog: () => take(registry.itemsByName.oak_log.id, 1), step: G.steps.find(s => s.id === 'torches') }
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
    assert.equal(S.count('torch'), stock.planks ? 16 : stock.sticks === 0 ? 4 : 8)
  })
}

test('wood lost while approaching the furnace cancels the load before either transfer', async t => {
  const { S, step, loads, removeLog } = rig(t, { logs: 12 })
  S.ensureFurnace = async () => { removeLog(); return { name: 'furnace' } }
  assert.equal(await step.run(), false)
  assert.deepEqual(loads, [])
  assert.equal(S.logs(), 11)
})
