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

async function trial(t, kind, delay, retry, gather = false) {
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
    let walks = 0, walkBudget, distance = 0, last = sim.at().clone()
    const api = { nav: { nav, reach: nav.reach, goto(g, opts) {
      walks++
      walkBudget = opts.ms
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
    // Bridge the existing real-time inventory sync to the rig's clock.
    if (gather) S.resyncInventory = () => S.wait(500)
    if (kind === 'noSync') S.contract.off = true
    if (kind === 'nextFailed') {
      const mine = S.mine
      S.mine = async (b, opts) => b.position.equals(ore) ? mine(b, opts) : false
    }
    S.itemEntities = radius => {
      scans.push(sim.now() - dugAt)
      return items(radius)
    }
    function spawn(id, name, position) {
      const e = { id, name: 'item', position, isValid: true, getDroppedItem: () => ({ name }) }
      bot.entities[id] = e
      if (gather && retry) bot.emit('entitySpawn', e)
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
      if (ms === (gather ? 50 : 100) && ['unrelated', 'mixed'].includes(kind)) spawn(11, 'cobblestone', new Vec3(0.5, 64, 3.5))
      if (gather && ms === 50) {
        const e = bot.entities[10]
        if (kind === 'remote') e.position.z += 2
        if (kind === 'unknown') e.getDroppedItem = () => null
        if (kind === 'other') bot.emit('playerCollect', { id: 2 }, e)
        if (kind === 'gain') sim.give('raw_iron')
        if (kind === 'space') bot.inventory.emptySlotCount = () => 1
        if (kind === 'owner') S.ctx = { ...S.ctx }
        if (kind === 'goal') bot.emit('goal_updated', new S.goals.GoalNear(-5, 64, 0, 1))
        if (kind === 'combat') bot._combat = { engaged: () => true }
        if (kind === 'nextFailed') sim.set(0, 64, 3, 'iron_ore')
        if (kind === 'lava') sim.set(3, 64, 1, 'lava')
        if (kind === 'field') S.inProjectField = () => true
        if (kind === 'fullAfter') bot.inventory.emptySlotCount = () => 0
        if (kind === 'banned') S.ban('i10', 60000)
        if (kind === 'protected') S.noDigAt = () => true
        if (kind === 'established') S.isEstablished = () => true
        if (kind === 'step') S.stepDeadline = Date.now()
        if (kind === 'shortStep') S.stepDeadline = Date.now() + 650
      }
      if (gather && ms === 600 && kind === 'handoff') S.ctx = { ...S.ctx }
      if (gather && ms === 600 && kind === 'lateLava') sim.set(3, 64, 1, 'lava')
      if (gather && ms === 600 && kind === 'changed') bot.entities[10].getDroppedItem = () => ({ name: 'coal' })
      if (gather && ms === 300 && kind === 'cancelSync') cancelled = true
      if (gather && ms === 300 && kind === 'missing') delete bot.entities[10]
      if (ms === (gather ? 50 : 150)) {
        if (!gather && kind === 'other') collect(bot.entities[10], { id: 2 })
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
    const listeners = () => ['entitySpawn', 'playerCollect', 'goal_updated'].map(name => bot.listenerCount(name))
    const before = listeners()
    const work = gather ? S.gather(/^(deepslate_)?(iron|gold|diamond|redstone|lapis)_ore$/, kind === 'quota' ? 1 : 6, {
      radius: 7, ms: kind === 'expired' ? 5100 : kind === 'short' ? 5250 : 45000,
      stopWhen: () => (kind === 'lateStop' && dugAt != null && sim.now() - dugAt >= 600) || (kind === 'stop' && dugAt != null) || (kind === 'stopSync' && sim.now() - dugAt >= 300)
    }) : mineLast(S, S.block(ore), retry)
    work.then(v => { result = v }, e => { error = e })
      .finally(() => { elapsed = sim.now() - dugAt })
    await new Promise(resolve => setImmediate(resolve))
    await sim.run(() => dugAt != null && sim.now() - dugAt >= 2000, 140)
    if (error && error !== abort) throw error
    assert.equal(dugAt - start, 4550)
    assert.ok(elapsed <= 1500)
    if (gather) {
      assert.deepEqual(listeners(), before)
      if (kind === 'cancel' || (retry && kind === 'cancelSync')) assert.equal(error, abort)
      else assert.equal(result, kind === 'unchanged' ? 0 : 1)
      assert.equal(bot.pathfinder.goal, null)
      assert.equal(nav.current, null)
      assert.equal(S.count('cobblestone'), 0)
      return { elapsed, iron: S.count('raw_iron'), walks, distance: +distance.toFixed(2), walkBudget }
    }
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

// Withhold only entitySpawn in the control. Both arms see the same entity map,
// metadata, itemDrop, physics and gather's existing setImmediate.
for (const kind of ['late', 'quota', 'mixed', 'visible', 'later', 'none', 'unrelated',
  'sync150', 'sync250', 'sync300', 'sync550', 'cancelSync', 'changed', 'missing', 'lateStop', 'lateLava',
  'lava', 'field', 'fullAfter', 'banned', 'combat', 'established', 'shortStep', 'stopSync', 'noSync', 'nextFailed',
  'remote', 'unknown', 'other', 'gain', 'space', 'cancel', 'owner', 'goal', 'handoff',
  'hazard', 'zone', 'protected', 'step', 'expired', 'short', 'stop', 'unchanged']) {
  test('gather final iron: ' + kind, async t => {
    const delay = kind === 'noSync' ? 150 : kind.startsWith('sync') ? Number(kind.slice(4)) :
      ['none', 'unrelated', 'unchanged'].includes(kind) ? null : kind === 'visible' ? 0 : kind === 'later' ? 600 : 50
    const base = await trial(t, kind, delay, false, true)
    const observed = await trial(t, kind, delay, true, true)
    t.diagnostic(JSON.stringify({ base, observed }))
    assert.equal(base.walks, Number(kind === 'visible'))
    assert.equal(base.iron, Number(['visible', 'gain'].includes(kind)))
    if (kind.startsWith('sync') || ['late', 'quota', 'mixed'].includes(kind)) {
      assert.equal(observed.iron, 1)
      assert.equal(observed.walks, 1)
      assert.equal(base.elapsed, 550)
      assert.equal(observed.elapsed, 1050)
    } else if (['handoff', 'changed', 'lateStop', 'lateLava'].includes(kind)) {
      assert.deepEqual(observed, { ...base, elapsed: 600 })
    } else if (kind === 'short' || kind === 'shortStep') {
      assert.equal(observed.walks, 1)
      assert.ok(observed.walkBudget <= 100)
      assert.ok(observed.elapsed <= 750)
      assert.equal(observed.iron, 0)
    } else assert.deepEqual(observed, base)
  })
}
