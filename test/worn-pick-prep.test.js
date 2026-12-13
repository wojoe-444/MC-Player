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
  const G = require('../brain/autopilot/goals')(S, {}, api, () => {})
  t.after(() => { G.dispose(); fs.rmSync(dir, { recursive: true, force: true }) })
  G.cool.storage = G.cool.seeds = Infinity // unrelated base chores already attempted
  G.state.home = [0, 64, 0]
  G.state.mine = { ladder: true, entry: [0, 65, 0], bottom: [0, 40, 0] }
  require('../brain/autopilot/plan')(G, S, {}, api, () => {})
  const kit = G.steps.find(s => s.id === 'tool-kit')
  if (mission) {
    G.mission.optIn(true); now += 3000
    assert.ok(G.mission.enabled())
    assert.ok(G.mission.begin('iron-expedition').ok)
  }
  return { S, G, kit, add }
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
