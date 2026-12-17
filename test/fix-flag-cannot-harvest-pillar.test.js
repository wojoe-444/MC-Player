// flag-cannot-harvest (work order): the navigator's pillar digs whatever non-solid block is in its feet cell (snow, grass, a torch) with bot.dig and never
// equips the tool that block needs. Snow only drops with a shovel, and the scaffold block is in hand during a pillar, so the snow was dug with cobblestone
// and dropped nothing: the cannot_harvest flag. digCell, the navigator's other dig, equips the tool first; the feet cell must do the same.
const test = require('node:test')
const assert = require('node:assert')
const { Reach } = require('../brain/nav/reach')
const { minimumTool } = require('../brain/motor/tooltier')
const { mcData } = require('./mock-bot')

// a Reach-shaped stub with what pillar() touches: a snow layer in the feet cell, dirt under the feet, air above
function pillarStub({ bag, held }) {
  const items = bag.map(([name, count]) => ({ name, count, type: mcData.itemsByName[name].id }))
  const digs = []
  const snowData = mcData.blocksByName.snow
  const snow = { name: 'snow', boundingBox: 'empty', harvestTools: snowData.harvestTools, digTime: (t) => (t != null && snowData.harvestTools[t] ? 50 : 500) }
  const cells = { '4,64,3': snow, '4,63,3': { name: 'dirt', boundingBox: 'block' } }
  const bot = {
    inventory: { items: () => items },
    heldItem: items.find(i => i.name === held) || null,
    entity: { position: { x: 4.5, y: 64, z: 3.5 }, onGround: true, yaw: 0, velocity: { y: 0 } },
    equip: async (it) => { bot.heldItem = it },
    dig: async (b) => { digs.push([b.name, bot.heldItem ? bot.heldItem.name : null]) },
    pathfinder: { bestHarvestTool: (b) => minimumTool(b, items) },
    setControlState: () => {}, clearControlStates: () => {}, look: async () => {},
  }
  const self = {
    bot, digs,
    feet: () => ({ x: 4, y: 64, z: 3 }),
    blk: (x, y, z) => cells[`${x},${y},${z}`] || { name: 'air', boundingBox: 'empty' },
    isHazard: () => false,
    ensureBlocks: async () => true,
    scaffoldItem: () => items.find(i => i.name === 'cobblestone') || null,
    // the run is owned until the feet-cell dig, then stopped: pillar() checks stopped before every terrain edit (#666), and stopping right
    // after the dig keeps the jump-and-place (brain/motor) out of this test
    ticks: async () => {}, stopped: () => digs.length > 0, log: () => {},
    equipFor: Reach.prototype.equipFor,
  }
  return self
}

test('the pillar digs the snow in its feet cell with the shovel that makes snow drop, not with the scaffold block in hand', async () => {
  const s = pillarStub({ bag: [['iron_shovel', 1], ['cobblestone', 4]], held: 'cobblestone' })
  await Reach.prototype.pillar.call(s, {})
  assert.deepStrictEqual(s.digs, [['snow', 'iron_shovel']], 'dug with a tool that makes snow drop')
})
