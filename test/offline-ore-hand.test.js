'use strict'
// Synthetic hand changes at real skill boundaries. No hand history is inferred from the iron run.
const test = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const data = require('minecraft-data')('1.21.6')
const Block = require('prismarine-block')('1.21.6')
const makeSkills = require('../brain/autopilot/skills')
const item = name => ({ name, type: data.itemsByName[name].id, count: 1 })
const stone = item('stone_pickaxe'), iron = item('iron_pickaxe'), wood = item('wooden_pickaxe')

function rig({ name = 'iron_ore', bag = [iron, stone], equip, look } = {}) {
  const target = Block.fromStateId(data.blocksByName[name].defaultState, 0)
  target.position = new Vec3(1, 64, 0)
  const calls = []
  const bot = {
    version: '1.21.6', registry: data, entity: { position: new Vec3(0.5, 64, 0.5) },
    inventory: { items: () => bag }, heldItem: null, _lastResyncAt: Date.now(),
    async clickWindow() {},
    async equip(it) {
      calls.push('equip ' + it.name)
      if (equip) return equip(bot, it)
      bot.heldItem = it
    },
    async lookAt() { calls.push('look'); await look?.(bot) },
    async dig(b) { calls.push('dig ' + b.name + ' with ' + bot.heldItem?.name); gone = true }
  }
  let gone = false
  const S = makeSkills({ bot, api: {}, log() {} })
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
  S.block = p => !gone && p.equals(target.position) ? target : { name: 'air', type: 0 }
  S.canSee = () => true
  S.pickup = async () => { calls.push('pickup') }
  return { S, bot, target, calls, mine: opts => S.mine(target, opts) }
}

test('ordinary iron keeps stone preference and picks up after success', async () => {
  const { S, calls, mine } = rig()
  assert.equal(await mine(), true)
  assert.deepEqual(calls, ['equip stone_pickaxe', 'look', 'dig iron_ore with stone_pickaxe', 'pickup'])
  assert.equal(S.stats.dug, 1)
})

for (const [reason, equip] of [
  ['rejection', async () => { throw Error('equip failed') }],
  ['silent mismatch after retry', async bot => { bot.heldItem = wood }]
]) test('no ore dispatch on equip ' + reason, async () => {
  const { S, calls, mine } = rig({ equip })
  const ok = await mine()
  assert.deepEqual(calls.filter(c => /^(dig|pickup)/.test(c)), [])
  assert.equal(calls.filter(c => c.startsWith('equip')).length, reason === 'rejection' ? 1 : 2)
  assert.equal(ok, false)
  assert.equal(S.stats.dug, 0)
})

for (const hand of [null, wood, iron]) test('hand after delayed look is ' + hand?.name, async () => {
  const { calls, mine } = rig({ look: async bot => {
    await new Promise(resolve => setImmediate(resolve))
    bot.heldItem = hand
  } })
  const ok = await mine()
  const expected = ['equip stone_pickaxe', 'look']
  if (hand === iron) expected.push('dig iron_ore with iron_pickaxe', 'pickup')
  assert.deepEqual(calls, expected)
  assert.equal(ok, hand === iron)
})

test('direct deepslate diamond dig rechecks after the final callback', async () => {
  const { S, bot, target, calls } = rig({ name: 'deepslate_diamond_ore' })
  assert.equal(await S.digBlock(target, { beforeDig() { bot.heldItem = stone; return true } }), false)
  assert.deepEqual(calls, ['equip iron_pickaxe', 'look'])
})

for (const stage of ['equip', 'look']) test('cancelled owner during ' + stage + ' cannot act through a replacement context', async () => {
  const owner = { checkpoint() { if (this.aborted) throw Object.assign(Error('cancelled'), { name: 'AbortError' }) } }
  const cancel = () => { owner.aborted = true; S.ctx = { checkpoint() {} } }
  const { S, calls, mine } = rig({ [stage]: cancel })
  S.ctx = owner
  await assert.rejects(mine(), { name: 'AbortError' })
  assert.deepEqual(calls, stage === 'equip' ? ['equip stone_pickaxe'] : ['equip stone_pickaxe', 'look'])
})

test('missing or under-tier inventory and protected locations still refuse before equip', async () => {
  for (const bag of [[], [wood], [stone]]) {
    const { S, calls, mine } = rig({ bag })
    if (bag.includes(stone)) S.noDigAt = () => true
    assert.equal(await mine(), false)
    assert.deepEqual(calls, [])
  }
})

test('unknown harvest lists and non-ore blocks keep their existing behavior', async () => {
  for (const name of ['iron_ore', 'stone']) {
    const { target, mine, calls } = rig({ name, look: bot => { bot.heldItem = null } })
    if (name === 'iron_ore') target.harvestTools = null
    assert.equal(await mine(), true)
    assert.ok(calls.some(c => c.startsWith('dig ')))
  }
})

test('a valid hand cannot override final refusal or a project field entered during look', async () => {
  for (const field of [false, true]) {
    const { S, calls, mine } = rig({ look: () => { S.inProjectField = () => field } })
    assert.equal(await mine({ beforeDig: () => field }), false)
    assert.deepEqual(calls, ['equip stone_pickaxe', 'look'])
  }
})

test('cancellation during a slot click prevents hotbar selection and fallback equip', async () => {
  const { S, bot, calls, mine } = rig({ bag: [{ ...stone, slot: 12 }] })
  S.ctx = { checkpoint() { if (this.aborted) throw Object.assign(Error('cancelled'), { name: 'AbortError' }) } }
  bot.clickWindow = async () => { calls.push('click'); S.ctx.aborted = true }
  bot.setQuickBarSlot = () => calls.push('select')
  await assert.rejects(mine(), { name: 'AbortError' })
  assert.deepEqual(calls, ['click'])
})
