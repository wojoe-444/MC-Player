// flag-cannot-harvest (work order): the tree farm's descent digs the pillar it placed with equipShovel(), which equips only a shovel and never a
// pickaxe. A stone-type pillar block (cobblestone, diorite, andesite) then breaks with whatever is in hand, usually the scaffold block just placed,
// and drops nothing: the cannot_harvest flag, 10 raises in 24 h. The descent must hold the tool the block needs to drop.
const test = require('node:test')
const assert = require('node:assert')
const { Vec3 } = require('vec3')
const { rig, blockName } = require('./treefarm.helpers')
const { mcData } = require('./mock-bot')

// the rig's blocks carry no harvest list: give them the one minecraft-data has, as the bot's own block objects do
function withHarvestData(bot, digTimeFor = () => 500) {
  const baseBlockAt = bot.blockAt
  bot.blockAt = (p) => {
    const b = baseBlockAt(p)
    if (b && mcData.blocksByName[b.name]) { b.harvestTools = mcData.blocksByName[b.name].harvestTools; b.digTime = (t) => digTimeFor(t, b.name) }
    return b
  }
}

test('the descent digs a cobblestone pillar block with a stone pickaxe in hand, not with the cobblestone it placed', async () => {
  const r = rig({ inv: { stone_pickaxe: 1, cobblestone: 4 } }); const { bot } = r
  withHarvestData(bot)
  const digs = []
  const baseDig = bot.dig
  bot.dig = async (b, force) => { digs.push([b.name, bot.heldItem ? bot.heldItem.name : null]); return baseDig(b, force) }
  bot.setBlock(4, 65, 3, 'cobblestone')
  await bot.equip(bot.inventory.items().find(i => i.name === 'cobblestone'), 'hand')         // the pillar was just placed: the cobblestone is still in hand
  bot.entity.position = new Vec3(4.5, 66, 3.5)                                                 // standing on our top block
  r.state.pillar = { x: 4, y: 64, z: 3, placed: ['4,65,3'] }
  await r.engine.descend(null)
  assert.strictEqual(blockName(bot, 4, 65, 3), 'air', 'the pillar block was dug')
  assert.deepStrictEqual(digs, [['cobblestone', 'stone_pickaxe']], 'dug with a tool that makes cobblestone drop, not with cobblestone in hand')
  r.stop()
})

test('a dirt pillar block is still dug with the shovel in hand', async () => {
  const r = rig({ inv: { iron_shovel: 1, dirt: 3 } }); const { bot } = r
  const shovelId = mcData.itemsByName.iron_shovel.id
  withHarvestData(bot, (t) => (t === shovelId ? 100 : 500))
  const digs = []
  const baseDig = bot.dig
  bot.dig = async (b, force) => { digs.push([b.name, bot.heldItem ? bot.heldItem.name : null]); return baseDig(b, force) }
  bot.setBlock(4, 65, 3, 'dirt')
  bot.entity.position = new Vec3(4.5, 66, 3.5)
  r.state.pillar = { x: 4, y: 64, z: 3, placed: ['4,65,3'] }
  await r.engine.descend(null)
  assert.strictEqual(blockName(bot, 4, 65, 3), 'air')
  assert.deepStrictEqual(digs, [['dirt', 'iron_shovel']])
  r.stop()
})
