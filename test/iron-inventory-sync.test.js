'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { rig, Vec3 } = require('./nav.helpers')
const makeSkills = require('../brain/autopilot/skills')

async function fixture(t) {
  const { bot, sim, close } = await rig({}, s => s.floor(-4, -4, 5, 5, 63))
  t.after(close)
  const pos = new Vec3(2, 64, 0)
  const pick = sim.give('stone_pickaxe')
  const axe = sim.give('stone_axe')
  bot.heldItem = axe
  bot.inventory.emptySlotCount = () => 20
  bot.clickWindow = async () => {}
  const sync = t.mock.fn(async () => {})
  bot._syncWindow = sync
  const S = makeSkills({ bot, api: { log() {}, say() {} }, log() {} })
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const waits = [], timeout = global.setTimeout
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) => {
    if (ms !== 350 && ms !== 500) return timeout(fn, ms, ...args)
    waits.push(ms)
    now += ms
    fn(...args)
  })
  S.seen = () => [S.block(pos)].filter(b => b.name === 'iron_ore')
  async function gather(gain) {
    sim.set(2, 64, 0, 'iron_ore')
    bot.dig = async () => {
      sim.clear(2, 64, 0)
      if (gain) sim.give('raw_iron')
    }
    assert.equal(await S.gather(/^iron_ore$/, 1), 1)
    return S.contract.last('gather')
  }
  return { S, bot, sim, pos, pick, axe, sync, waits, gather, advance(ms) { now += ms } }
}

test('iron gather syncs on stale equip and missing gain, never per successful block', async t => {
  const { bot, axe, pick, sync, waits, gather, advance } = await fixture(t)
  for (let i = 0; i < 3; i++) {
    if (i === 1) await bot.equip(axe, 'hand')
    if (i === 2) advance(5000)
    const result = await gather(true)
    assert.equal(result.evidence.gain, 1)
    assert.equal(result.status, 'success')
    assert.equal(bot.heldItem, pick)
    assert.deepEqual(waits, [350])
  }
  const missed = await gather(false)
  assert.equal(missed.falseSuccess, true)
  assert.equal(missed.evidence.gain, 0)
  assert.deepEqual(waits, [350, 500])
  await bot.equip(axe, 'hand')
  assert.deepEqual(waits, [350, 500, 350])
  assert.equal(sync.mock.callCount(), 3)
})

test('iron tool choice measures hand and each eligible pick once per fresh bag', async t => {
  const { S, sim, pos, pick } = await fixture(t)
  sim.set(2, 64, 0, 'iron_ore')
  const ore = S.block(pos)
  const hand = ore.digTime(null, false, false, false, [], [])
  const bt = ore.digTime(pick.type, false, false, false, [], [])
  const times = t.mock.method(ore, 'digTime')
  assert.deepEqual(S.toolFor(ore), { hand, bt, best: pick })
  const iron = sim.give('iron_pickaxe')
  assert.deepEqual(S.toolFor(ore), { hand, bt, best: pick })
  assert.deepEqual(times.mock.calls.map(c => c.arguments[0]), [null, pick.type, null, pick.type, iron.type])
})
