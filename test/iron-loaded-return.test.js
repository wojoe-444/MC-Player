'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const ladder = require('../brain/autopilot/ladder')
const { route } = require('../brain/autopilot/expedition')
const v = (...args) => new Vec3(...args)
const shaft = { entry: [0, 64, 0], bottom: [0, 16, 0], expedition: true }
class GoalNear { constructor (x, y, z, range) { Object.assign(this, { x, y, z, range }) } }

// Script the approach and key responses, counting world reads, not travel time.
for (const junction of [false, true]) test('loaded return through ' + (junction ? 'junction' : 'straight tunnel'), async t => {
  const walks = [], marks = [], controls = {}
  let reads = 0, sideReads = 0, climbs = 0
  const entity = { position: v(-9.5, 16, 0.5), onGround: true }
  const bot = {
    entity, controlState: controls, async lookAt () {},
    clearControlStates () { for (const k in controls) controls[k] = false },
    setControlState (key, value) {
      controls[key] = value
      if (key !== 'forward' || !value) return
      if (entity.position.y > 64) { entity.position = v(1.5, 64, 0.5); entity.onGround = true }
      else if (!controls.jump) entity.position = v(0.5, 16, 0.5)
      else { climbs++; entity.onGround = false; entity.position = v(0.5, 64.5, 0.5) }
    }
  }
  const S = {
    bot, flo: p => p.floored(), dist: p => entity.position.distanceTo(p),
    count: item => item === 'raw_iron' ? 7 : 0, isLiquid: () => false,
    block ({ x, y, z }) {
      reads++
      if (y >= 15 && y <= 17 && ((x === -1 && !z) || (!x && Math.abs(z) === 1))) sideReads++
      const column = !x && !z && y >= 16 && y < 64
      const tunnel = (x < 0 && !z || junction && !x && Math.abs(z) === 1) && (y === 16 || y === 17)
      const name = column ? 'ladder' : tunnel || y >= 64 ? 'air' : 'stone'
      return { name, boundingBox: name === 'stone' ? 'block' : 'empty' }
    },
    async goto (goal, opts) {
      walks.push([goal, opts])
      entity.position = v(-0.5, 16, 0.5)
      return { ok: true }
    }
  }
  const G = { mission: { recordShipment (trip, stage) { marks.push([stage, trip.cargo]) } } }
  const trip = { stage: 'return', baseline: 3, cargo: 5 }
  const L = ladder(bot, S, { GoalNear }, v, () => {})
  assert.equal(await route(G, S, L, () => v(4, 64, 0)).exit(trip, shaft), true)
  t.diagnostic(JSON.stringify({ reads, sideReads, climbs, walks: walks.length, marks }))
  assert.deepEqual(walks, [[new GoalNear(0, 16, 0, 1), { dig: false, ms: 20000, maxMs: 20000, escalate: false }]])
  assert.equal(climbs, 1)
  assert.deepEqual(marks, [['deliver', 4]])
  assert.equal(Object.values(controls).some(Boolean), false)
  assert.equal(sideReads, junction ? 9 : 5)
})

test('a failed walk invalidates the next side’s floor check', async () => {
  const entity = { position: v(-2.5, 16, 0.5) }
  const walks = []
  const S = {
    dist: p => entity.position.distanceTo(p), isLiquid: () => false,
    block ({ y }) { return { name: 'stone', boundingBox: y === 15 && !walks.length ? 'block' : 'empty' } },
    async goto (goal) { walks.push(goal); return { ok: false } }
  }
  const L = ladder({ entity }, S, { GoalBlock: Vec3 }, v, () => {})
  assert.equal(await L.enterColumn(shaft), false)
  assert.deepEqual(walks, [v(-1, 16, 0)])
})

test('open sides precede closer rock and a newly open fallback needs no clearing', async () => {
  const entity = { position: v(-2.5, 16, 0.5) }
  const walks = []
  const S = {
    dist: p => entity.position.distanceTo(p), isLiquid: () => false,
    block ({ x, y }) {
      const solid = y === 15 || (x === -1 && !walks.length)
      return { name: solid ? 'stone' : 'air', boundingBox: solid ? 'block' : 'empty' }
    },
    async goto (goal) { walks.push(goal); return { ok: false } },
    async clearCell () { assert.fail('side is already clear') }
  }
  const L = ladder({ entity }, S, { GoalBlock: Vec3 }, v, () => {})
  assert.equal(await L.enterColumn(shaft), false)
  assert.deepEqual(walks, [v(0, 16, 1), v(0, 16, -1), v(-1, 16, 0)])
})

test('a failed loaded ascent preserves the return checkpoint and cargo', async () => {
  const trip = { stage: 'return', baseline: 3, cargo: 4, delivered: 2 }
  const before = { ...trip }
  const G = { note () {}, mission: { recordShipment () { assert.fail('premature checkpoint') } } }
  const S = {
    bot: { entity: { position: v(0.5, 16, 0.5), onGround: true } },
    flo: p => p.floored(), block: () => ({ name: 'ladder' }), check () {}
  }
  const L = { up: async () => false, inColumn: () => true, repair: async () => false }
  assert.equal(await route(G, S, L, () => v(4, 64, 0)).exit(trip, shaft), false)
  assert.equal(G.stepWhy, 'blocked ladder on return')
  assert.deepEqual(trip, before)
})
