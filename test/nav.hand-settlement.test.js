'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')
const registry = require('minecraft-data')('1.21.6')
const Item = require('prismarine-item')(registry)
const turn = () => new Promise(resolve => setImmediate(resolve))

function rig () {
  const writes = []
  const bot = Object.assign(new EventEmitter(), {
    version: '1.21.6', registry, supportFeature: f => registry.supportFeature(f),
    _client: new EventEmitter()
  })
  bot._client.write = (name, data) => writes.push([name, data.slot ?? data.slotId])
  require('mineflayer/lib/plugins/simple_inventory')(bot, { hideErrors: true })
  require('mineflayer/lib/plugins/inventory')(bot, { hideErrors: true })
  bot.quickBarSlot = 0
  bot.inventory.updateSlot(9, new Item(registry.itemsByName.iron_pickaxe.id, 1))
  for (let i = 36; i < 45; i++) bot.inventory.updateSlot(i, new Item(registry.itemsByName.dirt.id, 1))
  return { bot, writes }
}

test('stock full hotbar hand swap sends all clicks before settlement without a server reply', async () => {
  const { bot, writes } = rig()
  bot.lastDigTime = performance.now()
  const swap = bot.equip(bot.inventory.slots[9], 'hand').then(() => writes.push(['settled']))
  await turn()
  assert.deepEqual(writes, [['window_click', 9], ['window_click', 36], ['window_click', 9], ['settled']])
  assert.equal(bot.heldItem.name, 'iron_pickaxe')
  await swap
  await turn()
  assert.equal(writes.length, 4)
})

test('stock placement can still send its first packet after the caller stops waiting during aim', async () => {
  const { bot, writes } = rig()
  require('mineflayer/lib/plugins/generic_place')(bot)
  require('mineflayer/lib/plugins/place_block')(bot)
  const ref = { position: new Vec3(1, 63, 0) }
  const face = new Vec3(1, 0, 0)
  bot.blockAt = () => ({ type: 0, name: 'air' })
  bot.swingArm = () => {}
  let finishAim
  bot.lookAt = () => new Promise(resolve => { finishAim = resolve })
  const placement = bot.placeBlock(ref, face)
  const outcome = await Promise.race([placement.then(() => 'placed'), turn().then(() => 'cutoff')])
  assert.equal(outcome, 'cutoff')
  assert.equal(typeof finishAim, 'function')
  assert.equal(writes.length, 0)
  // Abandoning a promise cannot cancel work inside Mineflayer.
  finishAim()
  await turn()
  assert.deepEqual(writes.map(([name]) => name), ['block_place'])
  bot.emit('blockUpdate:' + ref.position, ref, ref)
  bot.emit('blockUpdate:' + ref.position.plus(face), bot.blockAt(), { type: registry.blocksByName.dirt.id })
  await placement
  assert.equal(bot.listenerCount('blockUpdate:' + ref.position), 0)
})
