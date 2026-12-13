'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { rig, goals } = require('./nav.helpers')
const makeSkills = require('../brain/autopilot/skills')

// Visit four isolated outcrops on foot. All uncollected items persist between
// gathers. The control omits only entitySpawn, as in iron-final-drop.test.js.
async function route(t, observe, kind) {
  const sites = [0, 9, 18, 27]
  const r = await rig({}, s => {
    s.floor(-6, -6, 34, 8, 63)
    for (const x of sites) s.set(x, 64, 3, 'coal_ore')
  })
  const { bot, sim, nav } = r
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  bot.on('physicsTick', () => t.mock.timers.tick(50))
  try {
    bot.clickWindow = async () => {}
    bot.inventory.emptySlotCount = () => 15
    bot.heldItem = sim.give('stone_pickaxe')
    const walks = [], bag = []
    const api = { nav: { nav, reach: nav.reach, goto(g, opts) {
      walks.push(opts)
      return nav.goto(g, opts)
    } }, say() {}, log() {} }
    const S = makeSkills({ bot, api, log() {} })
    clearInterval(bot._resyncTimer)
    clearInterval(bot._hotbarTimer)
    S.ctx = { checkpoint() {}, sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)) } }
    let dugAt, pos, id = 10
    bot.dig = async b => {
      assert.equal(b.name, 'coal_ore')
      await S.wait(b.digTime(bot.heldItem.type, false, false, false, [], {}))
      pos = b.position
      sim.clear(pos.x, pos.y, pos.z)
      dugAt = sim.now()
    }
    bot.on('physicsTick', () => {
      if (sim.now() - dugAt === 150) {
        const e = { id: ++id, name: 'item', position: pos.offset(0.5, 0, 0.5), born: sim.now(),
          getDroppedItem: () => ({ name: kind === 'wrong' ? 'charcoal' : 'coal' }) }
        bot.entities[id] = e
        if (observe) bot.emit('entitySpawn', e)
        bot.emit('itemDrop', e)
        if (kind === 'protected') S.zoneRefuses = p => p.z === 3
        if (kind === 'lava') sim.set(pos.x, 64, 4, 'lava')
      }
      for (const e of Object.values(bot.entities)) {
        const d = e.position.minus(sim.at())
        if (sim.now() - e.born < 500 || Math.max(Math.abs(d.x), Math.abs(d.z)) >= 1.425) continue
        bot.emit('playerCollect', bot.entity, e)
        sim.give(e.getDroppedItem().name)
        delete bot.entities[e.id]
      }
    })
    const listeners = () => ['entitySpawn', 'playerCollect', 'goal_updated'].map(name => bot.listenerCount(name))
    const initial = listeners(), start = sim.now()
    for (const x of sites) {
      if (x) assert.ok((await r.go(new goals.GoalNear(x, 64, 0, 0.6), { after: 0 })).ok)
      let done = false
      dugAt = undefined
      const work = S.gather(/^coal_ore$/, 6, {
        radius: 7, ms: kind === 'expired' ? 1500 : 100000, escalate: false,
        stopWhen: () => kind === 'stop' && sim.now() - dugAt >= 150
      })
      work.then(() => { done = true }, () => { done = true })
      await sim.run(() => done, 160)
      assert.ok(done)
      assert.equal(await work, 1)
      assert.deepEqual(listeners(), initial)
      bag.push(S.count('coal'))
      assert.equal(nav.current, null)
      assert.equal(bot.pathfinder.goal, null)
    }
    assert.equal(id, 14)
    assert.equal(Object.keys(bot.entities).length + S.count('coal'), 4)
    for (const w of walks) {
      assert.equal(w.escalate, false)
      assert.equal(w.noLadders, true)
      assert.ok(w.ms <= 1250)
    }
    return { bag, walks: walks.length, elapsed: sim.now() - start }
  } finally {
    t.mock.timers.reset()
    r.close()
  }
}

for (const kind of ['late', 'wrong', 'protected', 'lava', 'expired', 'stop']) {
  test('late coal across four gathers: ' + kind, async t => {
    const control = await route(t, false, kind)
    const observed = await route(t, true, kind)
    t.diagnostic(JSON.stringify({ control, observed }))
    assert.deepEqual(control.bag, [0, 0, 0, 0])
    assert.equal(control.walks, 0)
    if (kind === 'late') {
      assert.deepEqual(observed.bag, [1, 2, 3, 4])
      assert.equal(observed.walks, 4)
    } else assert.deepEqual(observed, control)
  })
}
