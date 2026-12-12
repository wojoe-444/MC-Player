// The contract as installed in autopilot/skills.js (issue #443): the real makeSkills over a fake bot, so S.goto / S.gather / S.craft / S.smelt / S.store / S.fetch keep their
// signatures and legacy return values while rejecting early and verifying afterwards. The slow, world-touching parts (mining, furnace window, chest window) are fixtures;
// no server, no live data. The library itself is covered by skillcontract.test.js.
const test = require('node:test')
const assert = require('node:assert')
const EE = require('events')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Vec3 } = require('vec3')
const makeSkills = require('../brain/autopilot/skills')
const mcData = require('minecraft-data')('1.21.6')
const { Recipe } = require('prismarine-recipe')('1.21.6')

function rig({ inv = {}, state = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skillc-'))
  for (const [k, val] of Object.entries(state)) fs.writeFileSync(path.join(dir, k), JSON.stringify(val))
  const bag = { ...inv }
  const bot = new EE(); bot.version = '1.21.6'; bot.registry = mcData
  bot.entity = { position: new Vec3(0, 64, 0), height: 1.8 }
  const slot = (name, count) => ({ name, count, type: mcData.itemsByName[name].id, slot: 9 })
  bot.inventory = { items: () => Object.entries(bag).filter(([, c]) => c > 0).map(([n, c]) => slot(n, c)), slots: [], emptySlotCount: () => rig.free, count: (id) => { const n = mcData.items[id] && mcData.items[id].name; return bag[n] || 0 } }
  bot.pathfinder = { setMovements() {}, setGoal() {}, goto: async () => {} }
  bot.clickWindow = async () => {}; bot.equip = async () => {}; bot.unequip = async () => {}
  bot.recipesAll = (id, meta, table) => Recipe.find(id, meta).filter(r => !r.requiresTable || table)
  const calls = { craft: 0, openContainer: 0 }
  bot.craft = async () => { calls.craft++ }
  bot.findBlock = () => null
  const api = { statePath: (f) => path.join(dir, f), log() {}, say() {}, safehand: { ensureSafeForMove: async () => {} } }
  rig.free = 30
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  S.wait = async () => {}; S.resyncInventory = async () => {}
  const give = (n, c) => { bag[n] = (bag[n] || 0) + c; if (bag[n] <= 0) delete bag[n] }
  return { S, bot, bag, give, dir, calls, api }
}

test('S.craft: a missing ingredient is refused before any crafting, with the structured reason on S.contract', async () => {
  const { S, calls } = rig({ inv: { oak_log: 4, iron_ingot: 1 } })
  const r = await S.craft('iron_pickaxe', 1)
  assert.strictEqual(r, false)                                   // legacy value
  assert.strictEqual(calls.craft, 0)
  const last = S.contract.last('craft')
  assert.strictEqual(last.code, 'missing-ingredient'); assert.deepStrictEqual(last.need, { iron_ingot: 2 }); assert.strictEqual(last.ran, false)
  assert.strictEqual(last.recover.item, 'iron_ingot')
})
test('S.craft: an ingredient of an outer craft (depth > 0) is never planned a second time; already holding the count is untouched', async () => {
  const { S } = rig({ inv: { crafting_table: 1 } })
  assert.strictEqual(await S.craft('crafting_table', 1), true)
  assert.strictEqual(S.contract.history().length, 0)
})
test('S.gather: iron ore in view and no pickaxe returns 0 after one look: nothing is mined or walked to', async () => {
  const { S } = rig({ inv: { oak_log: 2 } })
  let seen = 0, mined = 0
  const iron = mcData.blocksByName.iron_ore
  S.seen = () => { seen++; return [{ name: 'iron_ore', harvestTools: iron.harvestTools, position: new Vec3(1, 40, 0) }] }; S.mine = async () => { mined++; return true }
  assert.strictEqual(await S.gather(/^iron_ore$/, 3), 0)
  assert.strictEqual(seen, 1, 'the one look the loop would have made first'); assert.strictEqual(mined, 0)
  assert.strictEqual(S.contract.last('gather').code, 'missing-tool'); assert.strictEqual(S.contract.last('gather').recover.item, 'stone_pickaxe')
})
test('S.gather: with a pickaxe and a block in view it mines, and the result is verified from the bag', async () => {
  const { S, give } = rig({ inv: { stone_pickaxe: 1 } })
  const blk = (x) => ({ name: 'iron_ore', position: new Vec3(x, 40, 0) })
  let left = [blk(1), blk(2)]
  S.seen = () => left.slice(); S.mine = async (b) => { left = left.filter(x => x !== b); give('raw_iron', 1); return true }
  const n = await S.gather(/^iron_ore$/, 2)
  assert.strictEqual(n, 2)
  const last = S.contract.last('gather')
  assert.strictEqual(last.status, 'success'); assert.strictEqual(last.verified, 'checked'); assert.strictEqual(last.evidence.gain, 2)
})
test('S.gather: blocks "mined" but never picked up is a false success on the record while the legacy count is unchanged', async () => {
  const { S } = rig({ inv: { stone_pickaxe: 1 } })
  let left = [{ name: 'iron_ore', position: new Vec3(1, 40, 0) }]
  S.seen = () => left.slice(); S.mine = async (b) => { left = []; return true }
  assert.strictEqual(await S.gather(/^iron_ore$/, 1), 1)
  assert.strictEqual(S.contract.last('gather').falseSuccess, true); assert.strictEqual(S.contract.last('gather').status, 'failure')
})
test('S.gather: cancelled mid-way, the abort still reaches the scheduler and the partial gain is on the record', async () => {
  const { S, give } = rig({ inv: { stone_pickaxe: 1 } })
  let left = [1, 2, 3].map(x => ({ name: 'iron_ore', position: new Vec3(x, 40, 0) })), done = 0
  S.seen = () => left.slice(); S.mine = async (b) => { if (done++ === 1) { const e = new Error('aborted'); e.name = 'AbortError'; throw e } left = left.filter(x => x !== b); give('raw_iron', 1); return true }
  await assert.rejects(S.gather(/^iron_ore$/, 3), (e) => e.name === 'AbortError')
  const last = S.contract.last('gather'); assert.strictEqual(last.status, 'aborted'); assert.strictEqual(last.evidence.gain, 1)
})
test('S.smelt: no fuel, no furnace and the false success of a furnace whose output never reached the bag', async () => {
  let t = rig({ inv: { raw_iron: 3 } })
  assert.strictEqual(await t.S.smelt('raw_iron', 3), 0); assert.strictEqual(t.S.contract.last('smelt').code, 'no-fuel')
  t = rig({ inv: { raw_iron: 3, coal: 1 } })
  assert.strictEqual(await t.S.smelt('raw_iron', 3), 0); assert.strictEqual(t.S.contract.last('smelt').code, 'no-station')
  // a furnace the bot knows: the output window says 3, takeOutput fails: legacy returns 3, the contract says 0
  t = rig({ inv: { raw_iron: 3, coal: 1, furnace: 1 } })
  const { S, bot, give } = t
  const fblock = { name: 'furnace', position: new Vec3(1, 64, 1) }
  S.ensureFurnace = async () => fblock
  bot.openFurnace = async () => ({ outputItem: () => ({ count: 3 }), inputItem: () => null, fuelItem: () => null, putFuel: async () => { give('coal', -1) }, putInput: async () => { give('raw_iron', -3) }, takeOutput: async () => { throw new Error('window closed') }, takeInput: async () => {}, takeFuel: async () => {}, close() {} })
  assert.strictEqual(await S.smelt('raw_iron', 3), 0, 'the caller gets what the bag holds')
  const last = S.contract.last('smelt'); assert.strictEqual(last.falseSuccess, true); assert.strictEqual(last.verified, 'checked'); assert.match(last.why, /reported 3, the world shows 0/)
})
test('S.smelt: a furnace that delivers is verified success and the legacy count passes through', async () => {
  const { S, bot, give } = rig({ inv: { raw_iron: 2, coal: 1, furnace: 1 } })
  S.ensureFurnace = async () => ({ name: 'furnace', position: new Vec3(1, 64, 1) })
  bot.openFurnace = async () => ({ outputItem: () => ({ count: 2 }), inputItem: () => null, fuelItem: () => null, putFuel: async () => { give('coal', -1) }, putInput: async () => { give('raw_iron', -2) }, takeOutput: async () => { give('iron_ingot', 2) }, takeInput: async () => {}, takeFuel: async () => {}, close() {} })
  assert.strictEqual(await S.smelt('raw_iron', 2), 2)
  assert.strictEqual(S.contract.last('smelt').status, 'success')
})
test('S.goto: the work zone is a structured refusal; a walk that arrives is verified from the position afterwards', async () => {
  const { S, bot } = rig({ state: { 'zone.json': { workZone: { x: 0, z: 0, r: 20 } } } })
  const far = await S.goto(new S.goals.GoalNear(500, 64, 500, 1))
  assert.strictEqual(far.ok, false); assert.deepStrictEqual(far, { ok: false, why: 'outside work zone' }); assert.strictEqual(far.contract.code, 'forbidden'); assert.strictEqual(S.contract.last('goto').code, 'forbidden')
  bot.pathfinder.goto = async (g) => { bot.entity.position = new Vec3(g.x, g.y, g.z) }
  const r = await S.goto(new S.goals.GoalNear(10, 64, 10, 1))
  assert.strictEqual(r.ok, true)
  const last = S.contract.last('goto'); assert.strictEqual(last.status, 'success'); assert.strictEqual(last.verified, 'checked'); assert.ok(last.evidence.walked > 10)
})
test('S.goto: a walk that goes nowhere is a failure from the position; one that stops halfway is partial; both keep the walk\'s own {ok:false}', async () => {
  const { S, bot } = rig()
  let r = await S.goto(new S.goals.GoalNear(10, 64, 10, 1))
  assert.strictEqual(r.ok, false); assert.strictEqual(S.contract.last('goto').status, 'failure'); assert.strictEqual(S.contract.last('goto').evidence.arrived, false)
  bot.pathfinder.goto = async () => { bot.entity.position = new Vec3(6, 64, 6) }
  r = await S.goto(new S.goals.GoalNear(20, 64, 20, 1))
  assert.strictEqual(r.ok, false)
  const last = S.contract.last('goto'); assert.strictEqual(last.status, 'partial'); assert.strictEqual(last.verified, 'checked')
})

function chest(items, { cap = Infinity, lie = false } = {}) {
  const contents = { ...items }
  const slot = (n) => ({ name: n, count: contents[n], type: mcData.itemsByName[n].id })
  return {
    contents,
    containerItems: () => Object.keys(contents).filter(n => contents[n] > 0).map(slot),
    deposit: async (type, meta, n) => { const name = mcData.items[type].name; if (!lie) { if (Object.values(contents).reduce((s, x) => s + x, 0) + n > cap) throw new Error('chest full'); contents[name] = (contents[name] || 0) + n } },
    withdraw: async (type, meta, n) => { const name = mcData.items[type].name; contents[name] -= n },
    close() {}
  }
}
function storeRig(inv, boxOpts, items = {}) {
  const t = rig({ inv })
  const box = chest(items, boxOpts)
  t.S.block = (p) => ({ name: 'chest', position: new Vec3(p.x != null ? p.x : p[0], p.y != null ? p.y : p[1], p.z != null ? p.z : p[2]) })
  t.S.canSee = () => true; t.S.eye = () => new Vec3(0, 65.6, 0)
  t.bot.openContainer = async () => box
  const origDeposit = box.deposit, origWithdraw = box.withdraw
  box.deposit = async (type, meta, n) => { await origDeposit(type, meta, n); if (!boxOpts || !boxOpts.lie) t.give(mcData.items[type].name, -n) }
  box.withdraw = async (type, meta, n) => { await origWithdraw(type, meta, n); t.give(mcData.items[type].name, n) }
  return { ...t, box }
}
test('S.store: items moved are verified against the chest, not against the loop\'s count', async () => {
  const t = storeRig({ cobblestone: 20, dirt: 5 }, {})
  assert.strictEqual(await t.S.store([2, 64, 0], [{ name: 'cobblestone' }, { name: 'dirt' }]), 25)
  const last = t.S.contract.last('store'); assert.strictEqual(last.status, 'success'); assert.strictEqual(last.verified, 'checked'); assert.deepStrictEqual(last.evidence.box, { cobblestone: 20, dirt: 5 })
  assert.strictEqual(t.box.contents.cobblestone, 20)
})
test('S.store: a chest that fills up is partial (and says how much); one that accepts and keeps nothing is a false success', async () => {
  let t = storeRig({ cobblestone: 20, dirt: 20 }, { cap: 25 })
  await t.S.store([2, 64, 0], [{ name: 'cobblestone' }, { name: 'dirt' }])
  const part = t.S.contract.last('store'); assert.strictEqual(part.status, 'partial'); assert.strictEqual(part.evidence.moved, 20); assert.ok(!part.falseSuccess)
  t = storeRig({ cobblestone: 10 }, { lie: true })
  await t.S.store([2, 64, 0], [{ name: 'cobblestone' }])
  const last = t.S.contract.last('store'); assert.strictEqual(last.falseSuccess, true); assert.strictEqual(last.status, 'failure')
})
test('S.store / S.fetch: unreachable chest, ask-first items, crop food, private chests', async () => {
  const t = storeRig({ cobblestone: 5 }, {}, { diamond: 3, bread: 4 })
  t.S.canSee = () => false
  assert.strictEqual(await t.S.store([2, 64, 0], [{ name: 'cobblestone' }]), 0); assert.strictEqual(t.S.contract.last('store').code, 'unreachable')
  t.S.canSee = () => true
  assert.strictEqual(await t.S.fetch([2, 64, 0], [{ name: 'diamond', count: 3 }]), 0); assert.strictEqual(t.S.contract.last('fetch').code, 'forbidden')
  assert.strictEqual(t.bag.diamond, undefined)
  assert.strictEqual(await t.S.fetch([2, 64, 0], [{ name: 'bread', count: 4 }], { shared: true }), 4); assert.strictEqual(t.bag.bread, 4)
  assert.strictEqual(t.S.contract.last('fetch').status, 'success'); assert.deepStrictEqual(t.S.contract.last('fetch').evidence.box, { bread: -4 })
  const p = storeRig({}, {}, { bread: 4 })
  fs.writeFileSync(path.join(p.dir, 'private-chests.json'), JSON.stringify([[2, 64, 0]]))
  assert.strictEqual(await p.S.fetch([2, 64, 0], [{ name: 'bread', count: 4 }], { allowed: true }), 0)
  assert.strictEqual(p.S.contract.last('fetch').code, 'forbidden'); assert.strictEqual(p.box.contents.bread, 4)
})
test('rollback: S.contract.off, BRAIN_SKILLCONTRACT=off and brain/state/skillcontract-off each hand every call straight to the original', async () => {
  const a = rig({ inv: { oak_log: 4, iron_ingot: 1 } }); a.S.contract.off = true
  assert.strictEqual(await a.S.craft('iron_pickaxe', 1), false); assert.strictEqual(a.S.contract.history().length, 0)
  const b = rig({ inv: { oak_log: 4, iron_ingot: 1 }, state: { 'skillcontract-off': 1 } })
  await b.S.craft('iron_pickaxe', 1); assert.strictEqual(b.S.contract.history().length, 0)
  process.env.BRAIN_SKILLCONTRACT = 'off'
  try { const c = rig({ inv: { oak_log: 4, iron_ingot: 1 } }); await c.S.craft('iron_pickaxe', 1); assert.strictEqual(c.S.contract.history().length, 0) } finally { delete process.env.BRAIN_SKILLCONTRACT }
})
test('the menu: S.contract.describe() lists the six skills as SkillSpecs', () => {
  const { S } = rig()
  const d = S.contract.describe()
  assert.deepStrictEqual(d.map(x => x.id), ['goto', 'gather', 'craft', 'smelt', 'store', 'fetch'])
  assert.ok(d.every(x => x.v === 1 && x.requires.length && x.verifies.length))
})

test('fetch fails closed on unknown ownership, bad policy data and rollback', async () => {
  const t = storeRig({}, {}, { bread: 5 })
  const take = opts => t.S.fetch([2, 64, 0], [{ name: 'bread', count: 1 }], opts)
  assert.strictEqual(await take({}), 0)
  assert.strictEqual(await take({ allowed: 'false' }), 0)
  fs.writeFileSync(path.join(t.dir, 'private-chests.json'), '{')
  assert.strictEqual(await take({ allowed: true }), 0)
  t.S.contract.off = true
  assert.strictEqual(await take({ allowed: true }), 0)
  assert.strictEqual(t.box.contents.bread, 5)
})

test('S.logs and S.chopTree exclude non-timber stems from inventory, search and connected cuts', async () => {
  const { S, bot, give } = rig({ inv: { mushroom_stem: 8 } })
  assert.strictEqual(S.logs(), 0)
  give('stripped_pale_oak_wood', 2)
  give('warped_hyphae', 3)
  assert.strictEqual(S.logs(), 5)
  const names = ['pumpkin_stem', 'melon_stem', 'mushroom_stem', 'crimson_stem']
  const blocks = names.map((name, i) => ({ name, position: new Vec3(i % 2, 64, 1 + Math.floor(i / 2)) }))
  const cuts = []
  bot.findBlocks = ({ matching }) => blocks.filter(b => matching.includes(mcData.blocksByName[b.name].id)).map(b => b.position)
  S.block = p => blocks.find(b => b.position.equals(p))
  S.exposed = S.canSee = () => true
  S.pickup = async () => {}
  S.mine = async b => { cuts.push(b.name); b.name = 'air'; return true }
  assert.strictEqual(await S.chopTree(1), 1)
  assert.deepStrictEqual(cuts, ['crimson_stem'])
  assert.strictEqual(await S.chopTree(1), 0)
  assert.strictEqual(S.chopWhy, 'no log in sight')
})

test('the timber matcher covers all 44 log variants in both 1.21.6 registries', () => {
  const { LOG_RE } = makeSkills.consts
  const otherStems = new Set(['pumpkin_stem', 'attached_pumpkin_stem', 'melon_stem', 'attached_melon_stem', 'mushroom_stem', 'big_dripleaf_stem'])
  for (const registry of [mcData.blocksArray, mcData.itemsArray]) {
    const names = registry.map(entry => entry.name)
    const expected = names.filter(n => /_(log|wood|stem|hyphae)$/.test(n) && !otherStems.has(n))
    assert.strictEqual(expected.length, 44)
    assert.deepStrictEqual(names.filter(n => LOG_RE.test(n)), expected)
  }
})
