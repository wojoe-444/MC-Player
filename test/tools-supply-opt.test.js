'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Vec3 } = require('vec3')
const mcData = require('minecraft-data')('1.21.6')
const Block = require('prismarine-block')(mcData)
const Chunk = require('prismarine-chunk')('1.21.6')
const World = require('prismarine-world')('1.21.6')
const { Recipe } = require('prismarine-recipe')(mcData)

const { minimumTool, rankOf } = require('../brain/motor/tooltier')
const makeMiningTools = require('../brain/mining/tools')
const miningCfg = require('../brain/mining/config.json')
const makeSkills = require('../brain/autopilot/skills')
const makeDiscard = require('../brain/autopilot/discard')
const makePursue = require('../brain/autopilot/pursue')

const idOf = (n) => mcData.itemsByName[n].id
const sid = (n) => mcData.blocksByName[n].defaultState
const blk = (n) => Block.fromStateId(sid(n), 0)
const mkItem = (name, extra = {}) => ({ name, type: idOf(name), count: 1, ...extra })

test('tooltier: exact tier ordering, worn-out exclusion, tie-breaking, and dynamic wear reactivity', () => {
  const stone = blk('stone')
  const diaOre = blk('deepslate_diamond_ore')
  const dirt = blk('dirt')
  const bamboo = blk('bamboo')

  const pStone1 = mkItem('stone_pickaxe', { durabilityUsed: 10 })
  const pStone2 = mkItem('stone_pickaxe', { durabilityUsed: 20 })
  const pIron = mkItem('iron_pickaxe', { durabilityUsed: 5 })
  const pDia = mkItem('diamond_pickaxe', { durabilityUsed: 5 })
  const sStone = mkItem('stone_sword', { durabilityUsed: 0 })
  const items = [pDia, pIron, pStone1, pStone2, sStone]

  // Rank pruning must still pick stone over diamond/iron, and preserve first-in-bag tie breaking
  const durLeft = (it) => (mcData.items[it.type].maxDurability || 999) - (it.durabilityUsed || 0)
  assert.equal(minimumTool(stone, items, { durLeft }), pStone1)
  assert.equal(minimumTool(diaOre, items, { durLeft }), pIron)
  assert.equal(minimumTool(bamboo, items, { allowSword: true, durLeft }), sStone)
  assert.equal(minimumTool(dirt, items, { fallback: true, durLeft }), pStone1)

  // Live durability wear: wearing out pStone1 immediately falls through to pStone2, then pIron
  pStone1.durabilityUsed = mcData.items[pStone1.type].maxDurability - 2
  assert.equal(minimumTool(stone, items, { durLeft }), pStone2)
  pStone2.durabilityUsed = mcData.items[pStone2.type].maxDurability - 2
  assert.equal(minimumTool(stone, items, { durLeft }), pIron)
  assert.ok(rankOf('stone_pickaxe') < rankOf('iron_pickaxe'))
})

test('mining/tools: single-pass choose, canHarvest, needTier, and shortage react to live durability wear', () => {
  const stonePick = mkItem('stone_pickaxe', { durabilityUsed: 10 }) // 121 uses left
  const ironPick = mkItem('iron_pickaxe', { durabilityUsed: 10 })   // 240 uses left
  const shovel = mkItem('stone_shovel', { durabilityUsed: 5 })
  const items = [ironPick, stonePick, shovel]
  const tools = makeMiningTools({
    bot: { registry: mcData, inventory: { items: () => items } },
    limits: { minOreUses: 25, minPickUses: 120 }
  })

  assert.equal(tools.needTier(blk('coal_ore')), 0)
  assert.equal(tools.needTier(blk('iron_ore')), 1)
  assert.equal(tools.needTier(blk('deepslate_diamond_ore')), 2)
  assert.equal(tools.choose(blk('dirt')), shovel)
  assert.equal(tools.choose(blk('stone')), stonePick, 'cheap pickaxe above keep threshold chosen for filler')
  assert.equal(tools.choose(blk('iron_ore')), stonePick, 'lowest capable tier for iron ore')
  assert.equal(tools.choose(blk('deepslate_diamond_ore')), ironPick, 'iron pick for diamond ore')
  assert.equal(tools.shortage(miningCfg.ores.diamond), null)
  const oldTier = miningCfg.ores.iron.tier
  try {
    miningCfg.ores.iron.tier = 2
    assert.equal(tools.choose(blk('iron_ore')), ironPick)
  } finally { miningCfg.ores.iron.tier = oldTier }

  // Wear down iron pickaxe below minOreUses -> shortage triggers immediately
  ironPick.durabilityUsed = mcData.items[ironPick.type].maxDurability - 10
  const sh = tools.shortage(miningCfg.ores.diamond)
  assert.equal(sh.item, 'iron_pickaxe')
  assert.match(sh.why, /iron pickaxe is nearly worn out/)

  // Wear down stone pickaxe below keep=25 -> filler falls over to ironPick (left=10 vs stonePick left=15 -> max left wins)
  stonePick.durabilityUsed = mcData.items[stonePick.type].maxDurability - 15
  assert.equal(tools.choose(blk('stone')), stonePick)
  stonePick.durabilityUsed = mcData.items[stonePick.type].maxDurability - 5
  assert.equal(tools.choose(blk('stone')), ironPick)
})

test('skills & discard: skyVisible, torchCrowded, toolTier, foodPoints, junk react live and respect overrides', () => {
  const world = new World(null).sync
  const ch = new Chunk({ minY: -64, worldHeight: 384 })
  for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) ch.setBlockStateId(new Vec3(x, 63, z), sid('stone'))
  world.setColumn(0, 0, ch)

  let inv = [
    mkItem('wooden_pickaxe'),
    mkItem('wooden_axe'),
    mkItem('stone_axe'),
    mkItem('golden_carrot', { count: 2 }),
    mkItem('bread', { count: 3 }),
    mkItem('beef', { count: 2 }),
    mkItem('poisonous_potato', { count: 1 })
  ]
  const bot = {
    version: '1.21.6', registry: mcData, world,
    entity: { position: new Vec3(4.5, 64, 4.5), height: 1.62 },
    game: { dimension: 'minecraft:overworld', height: 384, minY: -64 },
    inventory: { items: () => inv, emptySlotCount: () => 20, slots: [] },
    blockAt: (p) => world.getBlock(p),
    recipesAll: (id, m) => Recipe.find(id, m),
    clickWindow: async () => {}, equip: async () => {}, on: () => {}, off: () => {},
    entities: {}, health: 20, food: 20
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-opt-'))
  try {
    const api = { statePath: (f) => path.join(tmp, f), say: () => {}, log: () => {} }
    const S = makeSkills({ bot, api, log: () => {} })
    clearInterval(bot._resyncTimer)
    clearInterval(bot._hotbarTimer)
    makeDiscard({ state: {}, note: () => {} }, S, {}, api, () => {})

    // Live skyVisible mutation: open sky -> place ceiling -> break ceiling
    assert.equal(S.skyVisible(), true)
    world.setBlockStateId(new Vec3(4, 70, 4), sid('stone'))
    assert.equal(S.skyVisible(), false)
    world.setBlockStateId(new Vec3(4, 70, 4), sid('air'))
    assert.equal(S.skyVisible(), true)

    // Live torchCrowded mutation: clear -> place wall_torch 2 blocks away -> remove
    assert.equal(S.torchCrowded(new Vec3(4, 64, 4)), false)
    world.setBlockStateId(new Vec3(6, 65, 4), sid('wall_torch'))
    assert.equal(S.torchCrowded(new Vec3(4, 64, 4)), true)
    world.setBlockStateId(new Vec3(6, 65, 4), sid('air'))
    assert.equal(S.torchCrowded(new Vec3(4, 64, 4)), false)

    // Custom S.block override must be respected by S.skyVisible (never bypassed by fastDefReader)
    const origSBlock = S.block
    S.block = (p) => (p.y === 68 ? { name: 'stone', boundingBox: 'block' } : null)
    assert.equal(S.skyVisible(), false, 'custom S.block override honored')
    S.block = origSBlock
    assert.equal(S.skyVisible(), true)

    // Custom bot.blockAt override must be respected by S.torchCrowded
    const origBlockAt = bot.blockAt
    bot.blockAt = (p) => (p.x === 5 && p.y === 64 && p.z === 4 ? { name: 'torch' } : null)
    assert.equal(S.torchCrowded(new Vec3(4, 64, 4)), true, 'custom bot.blockAt override honored')
    bot.blockAt = origBlockAt

    // Inventory helpers: toolTier must NOT confuse pickaxe with axe; foodPoints usable excludes golden_carrot; junk updates live
    assert.equal(S.toolTier('pickaxe'), 1)
    assert.equal(S.toolTier('axe'), 2)
    assert.equal(S.foodPoints(), 3 * 5 + 2 * 6)
    assert.equal(S.foodPoints({ usable: true }), 3 * 5)
    assert.equal(S.rawFood(), 2)
    assert.deepEqual(S.junk().map(x => x.name), ['wooden_axe', 'poisonous_potato'], 'wooden_pickaxe kept while it is best pickaxe')

    // Adding a stone_pickaxe immediately marks wooden_pickaxe as junk, preserving pickaxe-before-axe order
    inv = inv.concat([mkItem('stone_pickaxe')])
    assert.equal(S.toolTier('pickaxe'), 2)
    assert.deepEqual(S.junk().map(x => x.name), ['wooden_pickaxe', 'wooden_axe', 'poisonous_potato'])
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('pursue: need() short-circuits before reading goals.json and observes live goals.json edits', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pursue-opt-'))
  try {
    const goalsFile = path.join(tmp, 'goals.json')
    fs.writeFileSync(goalsFile, JSON.stringify(['diamond_pickaxe']))
    let day = false
    const bag = { stone_pickaxe: 1, torch: 16, bread: 5 }
    const S = {
      bot: { version: '1.21.6', entity: { position: new Vec3(0, 64, 0) }, entities: {}, inventory: { items: () => [] } },
      goals: {}, v: (x, y, z) => new Vec3(x, y, z),
      count: (n) => bag[n] || 0,
      toolTier: (k) => k === 'pickaxe' && bag.stone_pickaxe ? 2 : 0,
      foodPoints: () => (bag.bread || 0) * 5
    }
    let supports = null, polls = 0
    const step = makePursue({ state: {}, cool: {}, note: () => {}, save: () => {} }, S, {}, { statePath: (f) => path.join(tmp, f) }, () => {}, {
      forward: null,
      projects: { pursueGoal: () => { polls++; return null }, bind: (o) => { supports = o.supports } },
      daylightOk: () => day
    })
    assert.equal(step.need(), false, 'night short-circuits false')
    assert.equal(polls, 1, 'project refresh still runs at night')
    day = true
    assert.equal(step.need(), true, 'daytime with goal in goals.json returns true')

    assert.equal(polls, 2, 'one project refresh per poll')
    // Live edit of goals.json on disk takes effect immediately (no stale cache)
    fs.writeFileSync(goalsFile, JSON.stringify([]))
    assert.equal(step.need(), false, 'emptied goals.json observed immediately')
    fs.writeFileSync(goalsFile, JSON.stringify(['enchanting_table']))
    assert.equal(step.need(), true, 'restored goals.json observed immediately')

    assert.equal(supports('enchanting_table'), true)
    assert.equal(supports('bedrock'), false)
    const id = mcData.itemsByName.bedrock.id
    const old = mcData.recipes[id]
    try {
      mcData.recipes[id] = [{ ingredients: [mcData.itemsByName.diamond.id] }]
      assert.equal(supports('bedrock'), true)
      mcData.recipes[id][0].ingredients[0] = id
      assert.equal(supports('bedrock'), false)
    } finally {
      if (old === undefined) delete mcData.recipes[id]
      else mcData.recipes[id] = old
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
