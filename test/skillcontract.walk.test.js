'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { rig, goals, Vec3 } = require('./nav.helpers')
const makeSkills = require('../brain/autopilot/skills')

for (const mode of ['steady', 'position', 'inventory', 'grid', 'cancel', 'handoff', 'interrupt', 'exact']) {
  test('walk-only contract settlement: ' + mode, async t => {
    const r = await rig({ pos: [-2.5, 59, 5.5] }, s => {
      s.fill(-10, 52, -3, 10, 63, 10, 'stone')
      for (let x = -8; x <= 1; x++) s.fill(x, 62 + x, 5, x, Math.min(63, 64 + x), 5, 'air')
      if (mode !== 'exact') s.set(1, 62, 5, 'dirt_path')
      s.fill(0, 65, 4, 2, 65, 6, 'stone')
    })
    t.after(() => r.close())
    const { bot, nav, sim } = r
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
    bot.on('physicsTick', () => t.mock.timers.tick(50))
    const clicks = [], syncs = []
    bot.inventory.emptySlotCount = () => 20
    bot.clickWindow = async (...args) => { clicks.push(args) }
    bot._syncWindow = async () => { syncs.push(Date.now()) }
    sim.give('raw_iron', 5)
    const api = { nav: { nav, reach: nav.reach, goto: nav.goto.bind(nav) } }
    const S = makeSkills({ bot, api, log() {} })
    clearInterval(bot._resyncTimer)
    clearInterval(bot._hotbarTimer)
    const ctx = S.ctx = { aborted: false, checkpoint() {
      if (this.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError' })
    } }
    const goal = new goals.GoalNear(3, 64, 3, 3)
    const options = { dig: false, escalate: false, noLadders: true, ms: 10000, maxMs: 10000 }
    const readings = []
    const verify = S.contract.specs.goto.verify
    S.contract.specs.goto.verify = input => {
      const verdict = verify(input)
      readings.push({ arrived: verdict.evidence.arrived, inv: input.delta.inv })
      return verdict
    }
    const start = Date.now()
    let result, error
    const walk = S.goto(goal, options).then(v => { result = v }, e => { error = e })
    if (mode === 'interrupt') {
      assert.ok((await sim.run(() => nav.current, 10)).ok)
      ctx.aborted = true
      nav.stop('aborted')
    }
    assert.ok((await sim.run(() => syncs.length || result || error, 200)).ok)
    if (mode === 'interrupt' || mode === 'exact') {
      await walk
      assert.deepEqual(syncs, [])
      if (mode === 'interrupt') assert.equal(error.name, 'AbortError')
      else assert.ok(result.ok && result.contract.ok)
      return
    }
    assert.equal(nav.owner, null)
    assert.ok(nav.satisfied(goal))
    assert.equal(goal.isEnd(sim.cell()), false)
    assert.equal(sim.at().y, 62.9375)
    assert.equal(syncs.length, 1)
    assert.equal(Date.now(), syncs[0])
    await sim.settle(9)
    assert.equal(Date.now() - syncs[0], 450)
    assert.equal(result, undefined)
    assert.equal(S.contract.last('goto'), null)
    assert.deepEqual(readings, [{ arrived: false, inv: {} }])
    // Synthetic corrections after the navigator released ownership.
    let successor, owner
    if (mode === 'position') bot.entity.position = new Vec3(3.5, 64, 4.5)
    if (mode === 'inventory') sim.give('torch', 2)
    if (mode === 'grid') bot.inventory.slots[2] = { name: 'oak_log', count: 1 }
    if (mode === 'cancel') ctx.aborted = true
    if (mode === 'handoff') {
      S.ctx = { ...ctx }
      successor = nav.goto(new goals.GoalNear(-3, 59, 5, 1), options)
      owner = nav.owner
      assert.ok(owner)
    }
    assert.ok((await sim.run(() => result || error, 5)).ok)
    await walk
    assert.ifError(error)
    assert.ok(result.ok)
    const record = result.contract
    assert.equal(record.ms, Date.now() - start)
    assert.equal(Date.now() - syncs[0], mode === 'grid' ? 650 : 500)
    assert.deepEqual(clicks, mode === 'grid' ? [[2, 0, 1]] : [])
    assert.equal(record.status, mode === 'position' ? 'success' : 'partial')
    assert.equal(!!record.falseSuccess, mode !== 'position')
    assert.equal(record.verified, 'checked')
    assert.deepEqual(record.evidence.inv, mode === 'inventory' ? { torch: 2 } : {})
    assert.equal(readings.length, 2)
    assert.deepEqual(readings[1], { arrived: mode === 'position', inv: record.evidence.inv })
    assert.equal(S.count('raw_iron'), 5)
    if (mode === 'cancel') assert.throws(() => S.check(), { name: 'AbortError' })
    if (owner) {
      assert.equal(nav.owner, owner)
      nav.stop('test cleanup')
      await successor
    }
  })
}
