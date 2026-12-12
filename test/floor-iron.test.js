const test = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const recover = require('../brain/autopilot/floor-iron')
const v = (...a) => new Vec3(...a)
function fixture () {
  const stance = v(3, 20, 0), q = v(4, 19, 0)
  const shaft = { id: 'a', entry: [0, 40, 0], bottom: [0, 20, 0], wall: [-1, 0], expedition: true }
  const LD = { shafts: () => [shaft], rooms: () => [] }
  const ore = { position: q, name: 'iron_ore', harvestTools: { 1: true } }
  const blocks = new Map(), set = (p, name) => blocks.set(String(p), name)
  set(q, ore.name)
  for (let x = 0; x <= 4; x++) for (const y of [20, 21]) set(v(x, y, 0), x ? 'air' : 'ladder')
  const event = {}, walks = []
  let raw = 0, digs = 0
  const S = {
    bot: { entity: { onGround: true, position: stance.offset(0.5, 0, 0.5) }, food: 20, health: 20, heldItem: { type: 1 } },
    check () {}, wait () {}, stopMoving () {}, v, flo: p => p.floored(),
    block: p => blocks.get(String(p)) === null ? null : { name: blocks.get(String(p)) || 'stone', position: p },
    solid: b => !!b, hazardNear: () => ({}), stepDeadline: Date.now() + 300000,
    freeSlots: () => 10, hostilesNear: () => [], count: () => raw,
    inReach: () => true, canSee: () => true, firstHit: () => ore, noDigAt: () => false,
    zoneRefuses: () => false, isEstablished: () => false, canHarvest: () => true,
    digBlock (b, opts) {
      assert.equal(opts.force, undefined)
      S.before?.()
      if (!opts.beforeDig()) return false
      digs++
      set(q, 'air')
      return true
    },
    goals: { GoalBlock: Vec3 },
    goto (p, opts) {
      assert.equal(opts.dig, false)
      assert.equal(opts.escalate, false)
      walks.push(p)
      if (p.equals(q)) raw++
      if (!S.stuck || p.equals(q)) S.bot.entity.position = p.offset(0.5, 0, 0.5)
    }
  }
  return { S, LD, q, stance, set, walks, shaft, event, digs: () => digs,
    run: () => recover(S, LD, shaft, stance, ore, () => false, event) }
}

test('cut from beside a terminal step, collect and walk back', async () => {
  const f = fixture()
  await f.run()
  assert.equal(f.digs(), 1)
  assert.deepEqual(f.walks, [f.q, f.stance])
  assert.equal(f.event.reason, 'recovered')
  assert.equal(f.event.raw, 1)
})

test('inventory alone cannot verify return', async () => {
  const f = fixture()
  f.S.stuck = true
  await f.run()
  assert.equal(f.event.raw, 1)
  assert.equal(f.event.reason, 'return-unverified')
})

for (const [why, change] of Object.entries({
  disabled: f => { f.shaft.expedition = false },
  landing: f => { f.LD.shafts = () => [f.shaft, { entry: [4, 30, 0] }] },
  backing: f => { f.shaft.wall = [1, 0] },
  room: f => { f.LD.rooms = () => [{ box: { x0: 4, x1: 6, y0: 19, y1: 22, z0: 0, z1: 1 } }] },
  unsupported: f => f.set(v(4, 18, 0), 'air'),
  unknown: f => f.set(v(4, 18, 1), null),
  blocked: f => f.set(v(1, 21, 0), 'stone'),
  torch: f => f.set(v(4, 20, 0), 'torch'),
  unstable: f => f.set(v(4, 22, 0), 'gravel'),
  hazard: f => { f.S.hazardNear = () => ({ water: true }) },
  hidden: f => { f.S.canSee = () => false },
  reserve: f => { f.S.stepDeadline = Date.now() + 121000 },
  tool: f => { f.S.bot.heldItem.type = 2 },
  permission: f => { f.S.before = () => { f.S.noDigAt = () => true } },
  underneath: f => { f.S.before = () => { f.S.bot.entity.position = v(4.5, 20, 0.5) } }
})) test('defer without digging or walking for ' + why, async () => {
  const f = fixture()
  change(f)
  await f.run()
  assert.equal(f.digs(), 0)
  assert.ok(f.event.reason)
  assert.deepEqual(f.walks, [])
})
