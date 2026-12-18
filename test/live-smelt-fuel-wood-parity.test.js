'use strict'
// Live LAN 62616 (f478528, Walter's Earth map, Wave 10C). The trees there are oak_wood, stripped_spruce_wood, acacia_wood ...
//   02:53:59.413 smelt {"input":"oak_wood","n":4} -> failure "precondition bad-args: oak_wood does not smelt"
//   02:53:59.416 autopilot GOAL torches failed x1   ->   underground-underequipped: torches=0 at y72
// The torch step picked a wood block for charcoal (plan.js logName, LOG_RE), the smelt contract checked it against SMELT_OF
// (eight plain *_log names only) and refused it. FUEL / S.fuelPlan had the same gap the other way: stripped wood never burnt,
// while crimson and warped planks and stems (which never burn in vanilla) did. These tests run the real skills, the real
// skill contract wrapper on S.smelt and the real torch step, and check every list against minecraft-data 1.21.6.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')
const version = '1.21.6'
const registry = require('minecraft-data')(version)
const Item = require('prismarine-item')(version)
const windows = require('prismarine-windows')(version)
const SC = require('../brain/skillcontract')
const { LOG_RE, CHARCOAL_LOGS, burnsToCharcoal } = require('../brain/autopilot/timber')
const { SMELT_OF, FUEL, RAW_MEAT } = require('../brain/autopilot/skills').consts
const { runCharcoal, LOGS } = require('../brain/charcoal/cycle')

const NETHER_WOOD = /^(?:stripped_)?(?:crimson|warped)_(?:stem|hyphae)$|^(?:crimson|warped)_planks$/
const OVERWORLD_WOOD = /^(?:stripped_)?(?!crimson_|warped_)[a-z_]+_(?:log|wood)$/

// The real skills (with the skill contract), goals and plan over a synthetic bag. Same rig as test/review-torch-wood-reserve.test.js,
// with the bag given as a name -> count map.
function rig(t, bag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smelt-fuel-parity-'))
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
    assert.ok(item, 'not a 1.21.6 item: ' + name)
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
  for (const [name, n] of Object.entries(bag)) add(name, n)
  const logs = []
  const api = { statePath: f => path.join(dir, f), now: () => Date.now(), profile: { get: () => ({ role: 'hillclimber', steps: null }) }, log() {} }
  const S = require('../brain/autopilot/skills')({ bot, api, log: (tag, m) => logs.push([tag, m]) })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  const notes = []
  const G = require('../brain/autopilot/goals')(S, {}, api, (tag, m) => { if (tag === 'GOAL') notes.push(String(m)) })
  t.after(() => { G.dispose(); fs.rmSync(dir, { recursive: true, force: true }) })
  G.state.home = [0, 64, 0]
  require('../brain/autopilot/plan')(G, S, {}, api, () => {})
  // A placed furnace in reach; the window applies loads to the bag and smelts at once (a log makes one charcoal).
  S.wait = async () => {}
  S.ensureFurnace = async () => ({ name: 'furnace', position: new Vec3(1, 64, 0) })
  const loads = []
  bot.openFurnace = async () => {
    let fuel = null, input = null, out = null
    return {
      outputItem: () => out, inputItem: () => input, fuelItem: () => fuel,
      async putFuel(id, m, n) { take(id, n); fuel = { name: registry.items[id].name, count: n }; loads.push(['fuel', registry.items[id].name, n]) },
      async putInput(id, m, n) {
        const name = registry.items[id].name
        take(id, n); input = { name, count: n }; fuel.count -= Math.ceil(n / 1.5)
        out = { name: SMELT_OF[name], count: n }; loads.push(['input', name, n])
      },
      async takeOutput() { add(out.name, out.count); out = null; input = null },
      async takeInput() {}, async takeFuel() { if (fuel.count > 0) add(fuel.name, fuel.count); fuel = null }, close() {}
    }
  }
  const table = { name: 'crafting_table', position: new Vec3(1, 64, 0) }
  S.tableNear = () => table
  S.ensureTable = async () => table
  S.resyncInventory = S.pickup = async () => {}
  S.skyVisible = () => true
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
  const specs = SC.makeSpecs(S.contract.env)       // the contract's own preflight over the same env the S.smelt wrapper uses
  const badArgs = () => logs.filter(([, m]) => /bad-args/.test(String(m)))
  return { S, G, bot, loads, notes, specs, badArgs, step: G.steps.find(s => s.id === 'torches') }
}
// the bag at the live failure: tools, cobble for a furnace, sticks, food, and the wood under test
const kit = (wood) => ({ stone_pickaxe: 2, stone_axe: 1, stone_sword: 1, crafting_table: 1, cobblestone: 20, stick: 8, bread: 16, ...wood })

// ------------------------------------------------------------------ 1. the live repro
for (const wood of ['oak_wood', 'stripped_spruce_wood', 'pale_oak_wood', 'stripped_pale_oak_log']) {
  test(`live 62616: 8 ${wood} + 5 oak_log + 4 oak_planks -> the torch step smelts ${wood} into charcoal and makes torches`, async t => {
    const { S, step, loads, notes, specs, badArgs } = rig(t, kit({ [wood]: 8, oak_log: 5, oak_planks: 4 }))
    // the contract's preflight accepts the pick (it said "bad-args: oak_wood does not smelt" live)
    const pre = specs.smelt.check({ input: wood, n: 4 })
    assert.equal(pre.ok, true, JSON.stringify(pre))
    assert.equal(pre.ctx.out, 'charcoal')
    assert.equal(step.need(), true)
    assert.equal(await step.run(), true, notes.join(' | '))
    const inputs = loads.filter(l => l[0] === 'input')
    assert.equal(inputs.length, 1, JSON.stringify(loads))
    assert.equal(inputs[0][1], wood, 'logName picks the most plentiful smeltable wood')
    assert.ok(notes.some(n => n === `charcoal from ${wood}: ${inputs[0][2]}`), notes.join(' | '))
    assert.ok(S.count('torch') > 0, 'torches made')
    assert.deepEqual(badArgs(), [])
  })
}

test('live 62616: S.smelt("oak_wood", 4) through the real contract wrapper makes 4 charcoal', async t => {
  const { S, loads, badArgs } = rig(t, kit({ oak_wood: 8, oak_log: 5, oak_planks: 4 }))
  assert.equal(await S.smelt('oak_wood', 4), 4)
  assert.equal(S.count('charcoal'), 4)
  assert.equal(S.count('oak_wood'), 4)
  assert.deepEqual(loads.find(l => l[0] === 'input'), ['input', 'oak_wood', 4])
  assert.deepEqual(badArgs(), [])
})

test('kelp: the kelp step\'s S.smelt("kelp") passes the contract (it was bad-args too) and dries kelp', async t => {
  const { S, specs } = rig(t, kit({ kelp: 8, coal: 2 }))
  const pre = specs.smelt.check({ input: 'kelp', n: 8 })
  assert.equal(pre.ok, true, JSON.stringify(pre))
  assert.equal(await S.smelt('kelp', 8), 8)
  assert.equal(S.count('dried_kelp'), 8)
})

// ------------------------------------------------------------------ 2. fuel parity
for (const wood of ['oak_wood', 'stripped_spruce_wood', 'pale_oak_planks', 'pale_oak_log', 'stripped_oak_log', 'stripped_pale_oak_wood']) {
  test(`fuel: a bag of only ${wood} burns`, t => {
    const { S, specs } = rig(t, { [wood]: 4, raw_iron: 2 })
    const fuel = S.fuelPlan(1)
    assert.ok(fuel, `fuelPlan found nothing to burn in 4 ${wood}`)
    assert.equal(fuel.name, wood)
    assert.equal(fuel.per, 1.5)
    assert.ok(FUEL.includes(wood))
    // and the contract's no-fuel preflight agrees: 2 raw_iron with that bag is not refused for fuel
    assert.notEqual(specs.smelt.check({ input: 'raw_iron', n: 2 }).code, 'no-fuel')
  })
}

test('fuel: a plain log is burnt before a stripped one, so a bag the old rule found fuel in gets the same answer', t => {
  // stripped first in the bag; expedition.js turns a *_log fuel into *_planks by name, and stripped_oak_planks is no item
  const { S } = rig(t, { stripped_oak_log: 4, oak_log: 4, stripped_spruce_wood: 4, raw_iron: 2 })
  assert.equal(S.fuelPlan(1).name, 'oak_log')
  // keepLogs is per kind: with 4 of each kept nothing burns; with the plain log kept (1 of it) the stripped one does
  assert.equal(S.fuelPlan(1, { keepLogs: 4 }), null)
  const { S: S2 } = rig(t, { stripped_oak_log: 4, oak_log: 1 })
  assert.equal(S2.fuelPlan(1, { keepLogs: 1 }).name, 'stripped_oak_log', 'stripped wood still burns when the plain logs are kept')
})

for (const nether of ['crimson_stem', 'warped_stem', 'crimson_planks', 'warped_planks', 'stripped_crimson_hyphae', 'warped_hyphae']) {
  test(`fuel: a bag of only ${nether} does not burn or smelt`, t => {
    const { S, specs } = rig(t, { [nether]: 16, raw_iron: 2 })
    assert.equal(S.fuelPlan(1), null)
    assert.equal(SMELT_OF[nether], undefined)
    assert.ok(!FUEL.includes(nether))
    const pre = specs.smelt.check({ input: nether, n: 4 })
    assert.equal(pre.ok, false); assert.equal(pre.code, 'bad-args')
    const iron = specs.smelt.check({ input: 'raw_iron', n: 2 })
    assert.equal(iron.ok, false); assert.equal(iron.code, 'no-fuel')
  })
}

test('plan: with more crimson_stem than oak_log the torch step smelts the oak, never the stem', async t => {
  const { S, step, loads, badArgs } = rig(t, kit({ crimson_stem: 13, oak_log: 12 }))
  assert.equal(step.need(), true)
  assert.equal(await step.run(), true)
  assert.ok(loads.length > 0)
  assert.ok(loads.every(l => l[1] === 'oak_log'), JSON.stringify(loads))
  assert.equal(S.count('crimson_stem'), 13)
  assert.ok(S.count('torch') > 0)
  assert.deepEqual(badArgs(), [])
})

test('plan: a bag whose only wood is nether stems does not want or try the charcoal torch step', async t => {
  const { step, loads } = rig(t, kit({ crimson_stem: 20, warped_stem: 4 }))
  assert.equal(step.need(), false, 'need() agrees with run(): nothing in the bag smelts into charcoal')
  assert.equal(await step.run(), false)
  assert.deepEqual(loads, [])
})

// ------------------------------------------------------------------ 3. minecraft-data 1.21.6 invariants
test('every SMELT_OF key and value and every FUEL entry is a real 1.21.6 item', () => {
  for (const [input, out] of Object.entries(SMELT_OF)) {
    assert.ok(registry.itemsByName[input], 'SMELT_OF input ' + input)
    assert.ok(registry.itemsByName[out], 'SMELT_OF output ' + out)
  }
  for (const f of FUEL) assert.ok(registry.itemsByName[f], 'FUEL ' + f)
  assert.equal(new Set(FUEL).size, FUEL.length, 'no duplicates in FUEL')
})

test('every overworld log, wood, stripped log and stripped wood in 1.21.6 smelts to charcoal and burns; the list is exactly those 36', () => {
  const overworld = Object.keys(registry.itemsByName).filter(n => OVERWORLD_WOOD.test(n))
  assert.equal(overworld.length, 36, overworld.join(' '))
  for (const n of overworld) {
    assert.equal(SMELT_OF[n], 'charcoal', n)
    assert.ok(FUEL.includes(n), 'FUEL ' + n)
    assert.ok(LOG_RE.test(n), 'LOG_RE ' + n)
  }
  assert.deepEqual([...CHARCOAL_LOGS].sort(), overworld.sort())
  assert.deepEqual(Object.keys(SMELT_OF).filter(n => SMELT_OF[n] === 'charcoal').sort(), overworld.sort())
  assert.deepEqual([...LOGS].sort(), overworld.sort(), 'brain/charcoal reads the same list')
  // every overworld planks burns too
  for (const n of Object.keys(registry.itemsByName).filter(n => /_planks$/.test(n) && !NETHER_WOOD.test(n))) assert.ok(FUEL.includes(n), 'FUEL ' + n)
})

test('no nether stem, hyphae or nether planks smelts or burns', () => {
  const nether = Object.keys(registry.itemsByName).filter(n => NETHER_WOOD.test(n))
  assert.equal(nether.length, 10, nether.join(' '))
  for (const n of nether) {
    assert.equal(SMELT_OF[n], undefined, n)
    assert.ok(!FUEL.includes(n), n)
    assert.ok(!burnsToCharcoal(n), n)
  }
})

test('whatever the charcoal pick can return passes SMELT_OF: every LOG_RE item either smelts to charcoal or is nether wood', () => {
  for (const n of Object.keys(registry.itemsByName)) {
    if (burnsToCharcoal(n)) assert.equal(SMELT_OF[n], 'charcoal', n)
    if (LOG_RE.test(n) && !burnsToCharcoal(n)) assert.match(n, NETHER_WOOD)
  }
})

test('every literal S.smelt input in brain/ and RAW_MEAT is in SMELT_OF (no other chooser-vs-contract drift)', () => {
  const root = path.join(__dirname, '..', 'brain')
  const found = new Set(RAW_MEAT)
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) { if (e.name !== 'state' && e.name !== 'node_modules') walk(p) } else if (e.name.endsWith('.js')) {
        const src = fs.readFileSync(p, 'utf8')
        for (const m of src.matchAll(/\bS\.smelt\(\s*'([a-z_]+)'/g)) found.add(m[1])
        for (const m of src.matchAll(/for \(const n of \[([^\]]+)\]\)[^\n]*S\.smelt\(n/g)) for (const q of m[1].matchAll(/'([a-z_]+)'/g)) found.add(q[1])
        for (const m of src.matchAll(/io\.smelt\(\s*'([a-z_]+)'/g)) found.add(m[1])
      }
    }
  }
  walk(root)
  for (const n of ['kelp', 'raw_iron', 'cobblestone', 'cod', 'salmon']) assert.ok(found.has(n), 'the scan sees ' + n)
  for (const n of found) assert.ok(SMELT_OF[n], `S.smelt('${n}') would be refused as bad-args`)
})

// ------------------------------------------------------------------ brain/charcoal: a log chest of wood blocks
test('brain/charcoal: a log chest of oak_wood (Earth map) is smelted, not stopped as no-logs', async () => {
  const bag = { charcoal: 2 }, chests = { logs: [{ name: 'oak_wood', count: 64 }], out: [] }
  const add = (n, c) => { bag[n] = (bag[n] || 0) + c; if (bag[n] <= 0) delete bag[n] }
  const box = (pos) => (pos[0] === 0 ? chests.logs : chests.out)
  const io = {
    checkpoint() {}, count: (n) => bag[n] || 0, freeSlots: () => 30, goto: async () => true, atFurnace: async () => true,
    readChest: async (pos) => ({ stacks: box(pos).map(s => ({ ...s })), free: 27 - box(pos).length }),
    fetch: async (pos, name, n) => { const s = box(pos).find(x => x.name === name); const m = Math.min(n, s ? s.count : 0); if (s) s.count -= m; add(name, m); return m },
    store: async (pos, name, n) => { const m = Math.min(n, bag[name] || 0); box(pos).push({ name, count: m }); add(name, -m); return m },
    smelt: async (name, n) => { assert.equal(SMELT_OF[name], 'charcoal'); n = Math.min(n, bag[name] || 0); add('charcoal', -Math.ceil(n / 8)); add(name, -n); add('charcoal', n); return n }
  }
  const r = await runCharcoal(io, { logs: [0, 64, 0], output: [4, 64, 0], furnace: [2, 64, 0], target: 7, batch: 8, restartFuel: 2 }, {})
  assert.equal(r.status, 'target', JSON.stringify(r))
  assert.equal(chests.out.reduce((a, s) => a + s.count, 0), 7)
})
