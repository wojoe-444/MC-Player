'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const data = require('minecraft-data')('1.21.6')
const Block = require('prismarine-block')('1.21.6')
const { minimumTool } = require('../brain/motor/tooltier')

const block = name => Block.fromStateId(data.blocksByName[name].defaultState, 0)
const pick = name => ({ name, type: data.itemsByName[name].id, enchants: [] })
const stone = pick('stone_pickaxe')
const iron = pick('iron_pickaxe')

test('1.21.6 ore material differential through Mineflayer digTime only', () => {
  const bot = Object.assign(new EventEmitter(), {
    game: { gameMode: 'survival' }, entity: { onGround: true, effects: {} },
    inventory: { slots: [] }, getEquipmentDestSlot: () => 5
  })
  require('mineflayer/lib/plugins/digging')(bot)
  const material = block('coal_ore').material
  assert.equal(material, 'mineable/pickaxe')
  for (const prefix of ['', 'deepslate_']) {
    const coal = block(prefix + 'coal_ore')
    bot.heldItem = stone
    assert.equal(bot.digTime(coal), prefix ? 1700 : 1150)
    for (const ore of ['iron', 'copper', 'lapis', 'gold', 'diamond', 'emerald', 'redstone']) {
      const name = prefix + ore + '_ore'
      const original = block(name)
      const candidate = block(name)
      assert.equal(original.material, 'incorrect_for_wooden_tool', name)
      candidate.material = material // Only this fresh instance changes.
      const tool = ['iron', 'copper', 'lapis'].includes(ore) ? stone : iron
      bot.heldItem = tool
      assert.equal(bot.digTime(original), prefix ? 6750 : 4550, name)
      const expected = tool === stone ? (prefix ? 1700 : 1150) : (prefix ? 1150 : 750)
      assert.equal(bot.digTime(candidate), expected, name)
      assert.equal(bot.digTime(candidate), bot.digTime(coal), name)
      assert.deepEqual(candidate.harvestTools, original.harvestTools, name)
      for (const b of [original, candidate]) {
        assert.equal(minimumTool(b, [iron, stone]), tool, name)
        assert.equal(!!b.canHarvest(stone.type), tool === stone, name)
        assert.equal(minimumTool(b, [pick('wooden_pickaxe')]), null, name)
      }
      assert.equal(block(name).material, original.material, name)
    }
  }
})
