'use strict'
// Synthetic server replies, real automatic light gate, placer, skills equip wrapper,
// Mineflayer hotbar selection and client digging/placement timers. No connection.
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')
const data = require('minecraft-data')('1.21.6')
const Block = require('prismarine-block')('1.21.6')
const makeSkills = require('../brain/autopilot/skills')
const { makeLight } = require('../brain/safety/light')
const createTorches = require('../brain/lighting/torches')

function rig(t, name = 'iron_ore') {
  const start = 100000
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: start })
  const advance = async ms => {
    t.mock.timers.tick(ms)
    await new Promise(resolve => setImmediate(resolve))
  }
  const bot = new EventEmitter()
  const slots = []
  for (const [slot, name] of [[36, 'bread'], [37, 'stone_pickaxe'], [41, 'torch']]) {
    slots[slot] = { slot, name, type: data.itemsByName[name].id, count: 1, enchants: [] }
  }
  const feet = new Vec3(0, 64, 0), floor = feet.offset(0, -1, 0)
  const block = (name, position) => {
    const b = Block.fromStateId(data.blocksByName[name].defaultState, 0)
    b.position = position
    return b
  }
  const targets = [0, 1].map(z => block(name, new Vec3(1, 64, z)))
  const cells = new Map([...targets, block('stone', floor), block('stone', feet.offset(0, 2, 0))]
    .map(b => [String(b.position), b]))
  const starts = [], swaps = [], placements = []
  function update(p, name) {
    const old = bot.blockAt(p), next = block(name, p)
    cells.set(String(p), next)
    bot.emit('blockUpdate:' + p, old, next)
  }
  Object.assign(bot, {
    version: '1.21.6', registry: data, game: { gameMode: 'survival' },
    entity: { position: feet.offset(0.5, 0, 0.5), onGround: true, eyeHeight: 1.62, effects: {} },
    inventory: { slots, items: () => slots.filter(Boolean) }, quickBarSlot: 0, heldItem: slots[36],
    supportFeature: () => false, world: { raycast() {} },
    blockAt: p => cells.get(String(p.floored())) || block('air', p.floored()),
    _updateBlockState: p => update(p, 'air'),
    async clickWindow() {}, async lookAt() {}, swingArm() {},
    updateHeldItem() {
      bot.heldItem = slots[36 + bot.quickBarSlot]
      swaps.push([Date.now() - start, bot.heldItem.name])
    },
    _client: { write(packet, info) {
      if (packet === 'block_dig' && info.status === 0) starts.push([Date.now() - start, bot.heldItem.name])
    } },
    async _genericPlace() {
      placements.push(bot.heldItem.name)
      setTimeout(() => { update(floor, 'stone'); update(feet, 'torch') }, 100)
    }
  })
  for (const plugin of ['simple_inventory', 'digging', 'place_block']) require('mineflayer/lib/plugins/' + plugin)(bot)
  const S = makeSkills({ bot, api: {}, log() {} })
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
  S.canSee = () => true
  S.block = bot.blockAt
  const torches = createTorches({ bot, canSee: () => true })
  const light = makeLight({ bot, torches, now: Date.now })
  // Same synchronous gate and fire-and-forget call as safety/runtime.js on a calm scan.
  const scan = () => light.due() ? light.lightHere() : null
  return { bot, S, targets, light, starts, swaps, placements, scan, advance }
}

test('automatic scan during resync leaves both iron digs on the pick and costs no second resync', async t => {
  const { bot, S, targets, starts, swaps, placements, scan, advance, light } = rig(t)
  const first = S.digBlock(targets[0])
  await advance(300)
  const attempt = scan()
  await advance(0)
  await advance(50)
  assert.equal(bot.targetDigBlock, targets[0])
  assert.equal(scan(), null)
  await advance(50)
  await attempt
  await advance(4500)
  assert.equal(await first, true)
  const second = S.digBlock(targets[1])
  await advance(0)
  await advance(350)
  t.diagnostic(JSON.stringify({ starts, swaps, placements }))
  assert.deepEqual(starts, [[350, 'stone_pickaxe'], [4900, 'stone_pickaxe']])
  assert.deepEqual(swaps, [[350, 'stone_pickaxe']])
  assert.equal(attempt, null)
  await advance(4200)
  assert.equal(await second, true)
  assert.equal(S.stats.dug, 2)
  const retry = scan()
  await advance(350)
  await advance(100)
  assert.equal((await retry).ok, true)
  assert.deepEqual(placements, ['torch'])
  assert.equal(bot.heldItem.name, 'stone_pickaxe')
  assert.equal(light.due(), false)
})

test('control: an explicit torch request still runs and reproduces the late restoration', async t => {
  const { bot, S, targets, light, starts, swaps, advance } = rig(t)
  const first = S.digBlock(targets[0])
  await advance(300)
  const request = light.lightHere({ force: true })
  await advance(0)
  await advance(50)
  await advance(50)
  assert.equal((await request).ok, true)
  assert.equal(bot.targetDigBlock, targets[0])
  assert.deepEqual(swaps, [[300, 'torch'], [350, 'stone_pickaxe'], [400, 'bread']])
  await advance(4500)
  assert.equal(await first, true)
  const second = S.digBlock(targets[1])
  await advance(0)
  assert.equal(starts.length, 1)
  await advance(350)
  assert.deepEqual(starts, [[350, 'stone_pickaxe'], [5250, 'stone_pickaxe']])
  await advance(4550)
  assert.equal(await second, true)
})

test('control: an early confirmation restores bread before the pick, with no second delay', async t => {
  const { S, targets, starts, light, advance } = rig(t)
  const first = S.digBlock(targets[0])
  await advance(50)
  const request = light.lightHere()
  await advance(0)
  await advance(100)
  assert.equal((await request).ok, true)
  await advance(200)
  await advance(4550)
  assert.equal(await first, true)
  const second = S.digBlock(targets[1])
  await advance(0)
  assert.deepEqual(starts, [[350, 'stone_pickaxe'], [4900, 'stone_pickaxe']])
  await advance(4550)
  assert.equal(await second, true)
})

test('cancel during resync releases lighting without acting through the new owner', async t => {
  const { S, targets, scan, advance, starts, swaps, placements } = rig(t)
  const owner = { checkpoint() { if (this.aborted) throw Error('cancelled') } }
  S.ctx = owner
  const cancelled = assert.rejects(S.digBlock(targets[0]), /cancelled/)
  await advance(300)
  assert.equal(scan(), null)
  owner.aborted = true
  S.ctx = { checkpoint() {} }
  await advance(50)
  await cancelled
  assert.deepEqual(starts, [])
  assert.deepEqual(swaps, [])
  const retry = scan()
  await advance(0)
  await advance(100)
  assert.equal((await retry).ok, true)
  assert.deepEqual(placements, ['torch'])
})

test('a refused overlapping attempt cannot release the first dig or block an urgent equip', async t => {
  const { bot, S, targets, scan, advance, starts, light } = rig(t, 'stone')
  const first = S.digBlock(targets[0])
  await advance(100)
  assert.equal(await S.digBlock(targets[1], { beforeDig: () => false }), false)
  assert.equal(scan(), null)
  await advance(250)
  assert.deepEqual(starts, [[350, 'stone_pickaxe']])
  await bot.equip(bot.inventory.slots[36], 'hand')
  assert.equal(bot.heldItem.name, 'bread')
  bot.stopDigging()
  assert.equal(await first, false)
  assert.equal(light.due(), true)
  assert.equal(S.stats.dug, 0)
})

test('a deferred scan reevaluates the current light level before any equip', async t => {
  const { bot, S, targets, scan, advance, placements, swaps } = rig(t, 'stone')
  const refused = S.digBlock(targets[0], { beforeDig: () => false })
  await advance(300)
  assert.equal(scan(), null)
  await advance(50)
  assert.equal(await refused, false)
  const read = bot.blockAt
  bot.blockAt = p => Object.assign(read(p), { light: 12 })
  assert.equal((await scan()).why, 'bright-enough')
  assert.deepEqual(placements, [])
  assert.deepEqual(swaps, [[350, 'stone_pickaxe']])
})
