'use strict'
// Synthetic 1.21.6 shaft, using the installed Mineflayer reader without a connection.
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')
const version = '1.21.6'
const registry = require('prismarine-registry')(version)
const Chunk = require('prismarine-chunk')(registry)
const World = require('prismarine-world')(registry)
const blocks = require('mineflayer/lib/plugins/blocks')

function shaft() {
  const bot = Object.assign(new EventEmitter(), {
    version, registry, game: { minY: -64, height: 384 }, _client: new EventEmitter(),
    username: 'fixture', entity: { position: new Vec3(-0.5, 57, 0.5), onGround: true },
    inventory: { items: () => [], slots: [] }, health: 20, food: 20
  })
  blocks(bot, { version })
  bot.world = new World(null, null, 0).sync
  for (const cx of [-1, 0]) for (const cz of [-1, 0]) {
    const col = new Chunk()
    bot.world.setColumn(cx, cz, col, false)
    for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) for (let y = 45; y <= 63; y++) {
      const name = cx === -1 && x === 15 && !cz && !z ? 'ladder'
        : y === 63 ? 'grass_block' : y >= 60 ? 'dirt' : (x + z + y) % 37 ? 'stone' : 'iron_ore'
      col.setBlockStateId(new Vec3(x, y, z), registry.blocksByName[name].defaultState)
    }
  }
  return bot
}

module.exports = { shaft }
