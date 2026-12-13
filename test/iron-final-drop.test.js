'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { rig, Vec3 } = require('./nav.helpers')
const makeSkills = require('../brain/autopilot/skills')

const ore = new Vec3(3, 64, 0)

// Test-only, single-owner experiment. Keep the original pickup intact and
// narrow only the second scan to identified iron around the mined block.
async function mineLast(S, block, retry) {
  const before = S.count('raw_iron'), ctx = S.ctx
  const ok = await S.mine(block)
  const eligible = () => S.ctx === ctx && S.freeSlots() > 0 && S.count('raw_iron') === before
  if (!retry || !ok || block.name !== 'iron_ore' || S.block(block.position)?.name !== 'air' || !eligible()) return ok
  await S.wait(250)
  ctx.checkpoint()
  if (!eligible()) return ok
  const all = S.itemEntities
  S.itemEntities = radius => all(radius).filter(e =>
    e.getDroppedItem?.()?.name === 'raw_iron' && e.position.distanceTo(block.position.offset(0.5, 0, 0.5)) <= 1)
  try { await S.pickup(6, 1250) } finally { S.itemEntities = all }
  return ok
}

async function trial(t, kind, delay, retry) {
  const r = await rig({}, s => {
    s.floor(-6, -6, 10, 6, 63)
    s.set(3, 64, 0, 'iron_ore')
  })
  const { bot, sim, nav } = r
  const epoch = Date.now()
  const clock = t.mock.method(Date, 'now', () => epoch + sim.now())
  try {
    bot.clickWindow = async () => {}
    bot.inventory.emptySlotCount = () => kind === 'full' ? 0 : 15
    bot.heldItem = sim.give('stone_pickaxe')
    let walks = 0, distance = 0, last = sim.at().clone()
    const api = { nav: { nav, reach: nav.reach, goto(g, opts) {
      walks++
      return nav.goto(g, opts)
    } }, say() {}, log() {} }
    const S = makeSkills({ bot, api, log() {} })
    clearInterval(bot._resyncTimer)
    clearInterval(bot._hotbarTimer)
    let cancelled = false, dugAt, result, error, elapsed
    const abort = new Error('cancelled')
    S.ctx = {
      checkpoint() { if (cancelled) throw abort },
      sleep(ms) {
        const end = sim.now() + ms
        return new Promise(resolve => {
          function tick() {
            if (sim.now() < end) return
            bot.off('physicsTick', tick)
            resolve()
          }
          bot.on('physicsTick', tick)
        })
      }
    }
    const scans = [], items = S.itemEntities
    S.itemEntities = radius => {
      scans.push(sim.now() - dugAt)
      return items(radius)
    }
    function spawn(id, name, position) {
      const e = { id, name: 'item', position, isValid: true, getDroppedItem: () => ({ name }) }
      bot.entities[id] = e
      bot.emit('itemDrop', e)
    }
    function collect(e, player) {
      bot.emit('playerCollect', player, e)
      if (player === bot.entity) sim.give(e.getDroppedItem().name)
      e.isValid = false
      delete bot.entities[e.id]
    }
    function events(ms) {
      if (ms === delay) spawn(10, 'raw_iron', ore.offset(0.5, 0, 0.5))
      if (ms === 100 && ['unrelated', 'mixed'].includes(kind)) spawn(11, 'cobblestone', new Vec3(0.5, 64, 3.5))
      if (ms === 150) {
        if (kind === 'other') collect(bot.entities[10], { id: 2 })
        if (kind === 'hazard') sim.set(3, 64, 0, 'fire')
        if (kind === 'zone') S.zoneRefuses = p => p.x === ore.x && p.z === ore.z
        if (kind === 'cancel') cancelled = true
      }
      for (const e of Object.values(bot.entities)) {
        const d = e.position.minus(sim.at())
        if (ms >= 500 && S.freeSlots() && Math.max(Math.abs(d.x), Math.abs(d.z)) < 1.425) collect(e, bot.entity)
      }
    }
    bot.on('physicsTick', () => {
      distance += last.distanceTo(sim.at())
      last = sim.at().clone()
      if (dugAt != null) events(sim.now() - dugAt)
    })
    bot.dig = async b => {
      await S.wait(b.digTime(bot.heldItem.type, false, false, false, [], {}))
      dugAt = sim.now()
      if (kind !== 'unchanged') sim.clear(b.position.x, b.position.y, b.position.z)
      events(0)
    }
    const start = sim.now()
    mineLast(S, S.block(ore), retry).then(v => { result = v }, e => { error = e })
      .finally(() => { elapsed = sim.now() - dugAt })
    await new Promise(resolve => setImmediate(resolve))
    await sim.run(() => dugAt != null && sim.now() - dugAt >= 2000, 140)
    if (error && error !== abort) throw error
    assert.equal(dugAt - start, 4550)
    assert.ok(elapsed <= 1500)
    if (retry && kind === 'cancel') assert.equal(error, abort)
    else assert.equal(result, kind !== 'unchanged')
    assert.equal(S.count('cobblestone'), 0)
    return { elapsed, iron: S.count('raw_iron'), walks, distance: +distance.toFixed(2), scans }
  } finally {
    clock.mock.restore()
    r.close()
  }
}

for (const [kind, delay] of [
  ['visible', 0], ['late', 50], ['late', 150], ['boundary', 250], ['beyond', 300],
  ['none', null], ['unrelated', null], ['mixed', 150], ['other', 100], ['full', 100],
  ['hazard', 100], ['zone', 100], ['cancel', 100], ['unchanged', null]
]) {
  test('last iron dig: ' + kind + ' ' + delay, async t => {
    const base = await trial(t, kind, delay, false)
    const retry = await trial(t, kind, delay, true)
    t.diagnostic(JSON.stringify({ base, retry }))
    const immediate = kind === 'visible'
    const recovered = ['late', 'boundary', 'mixed'].includes(kind)
    assert.equal(base.iron, Number(immediate))
    assert.equal(retry.iron, Number(immediate || recovered))
    for (const row of [base, retry]) {
      assert.equal(row.walks, row.iron)
      assert.equal(row.distance > 0, !!row.walks)
    }
    if (immediate || ['full', 'unchanged'].includes(kind)) assert.deepEqual(retry, base)
    else {
      assert.deepEqual(base.scans, [0])
      assert.equal(base.elapsed, 0)
      assert.deepEqual(retry.scans.slice(0, 2), kind === 'cancel' ? [0] : [0, 250])
      // A refused goal still incurs pickup's 120 ms wait, rounded to three ticks.
      if (!recovered) assert.equal(retry.elapsed, kind === 'zone' ? 400 : 250)
    }
  })
}
