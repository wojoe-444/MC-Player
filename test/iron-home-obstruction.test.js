'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { Vec3, goals } = require('./nav.helpers')
const { setup } = require('./reach.helpers')
const { route } = require('../brain/autopilot/expedition')

test('iron preparation cannot walk a blocked stair that Reach can reopen', async t => {
  // Synthetic one-block obstruction. Keep the start, landing predicate and
  // budget fixed to isolate the permission difference from doorway selection.
  const r = await setup(sim => {
    sim.fill(-6, 52, -10, 10, 63, 12, 'stone')
    for (let z = -3; z <= 4; z++) sim.fill(2, 59 + z, z, 2, Math.min(63, 61 + z), z, 'air')
    sim.set(2, 58, -3, 'stone')
  }, { pos: [2.5, 56, -2.5], items: { stone_pickaxe: 1 } })
  t.after(() => r.close())
  const { bot, sim, log } = r
  const G = { note() {} }
  let walk
  const S = {
    bot, goals, check() {}, zoneRefuses: () => false,
    v: (x, y, z) => new Vec3(x, y, z), flo: p => p.floored(),
    block: p => bot.blockAt(p), isAir: b => b.name === 'air', solid: b => b.boundingBox === 'block',
    async goto(goal, options) {
      const result = await r.run(goal, options)
      walk = { goal, options, result }
      return result
    }
  }
  const trip = route(G, S, null, () => new Vec3(3, 64, 3))
  assert.equal(await trip.walkHome({ preparing: true }), false)
  assert.equal(G.stepWhy, 'no path back to home level')
  assert.equal(walk.result.err, 'no path')
  assert.equal(walk.options.escalate, false)
  assert.equal(walk.options.noLadders, true)
  assert.equal(walk.options.maxMs, 90000)
  const noPaths = () => sim.events.filter(e => e.ev === 'path_update' && e.status === 'noPath').length
  assert.equal(noPaths(), 1)
  assert.equal(await trip.walkHome({ preparing: true }), false)
  assert.equal(noPaths(), 2)
  assert.deepEqual(sim.cell().toArray(), [2, 56, -3])
  assert.deepEqual(log.dug, [])
  assert.deepEqual(log.placed, [])

  // Diagnostic control only. Production preparation must remain walk-only.
  const result = await r.run(walk.goal, { ...walk.options, escalate: true })
  assert.ok(result.ok)
  assert.equal(result.via, 'plan')
  assert.deepEqual(log.dug, ['stone@2,58,-3'])
  await sim.settle(10)
  assert.ok(walk.goal.isEnd(sim.cell()))
  assert.ok(trip.atHome())
})
