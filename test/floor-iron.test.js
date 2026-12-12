const test = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const recover = require('../brain/autopilot/floor-iron')
const v = (...a) => new Vec3(...a)
function fixture (dx = 1, dz = 0) {
  const stance = v(3, 20, 0), q = stance.offset(dx, -1, dz), foot = stance.offset(-3 * dx, 0, -3 * dz)
  const shaft = { id: 'a', entry: [foot.x, 40, foot.z], bottom: [foot.x, 20, foot.z], wall: [-dx, -dz], expedition: true }
  const LD = { shafts: () => [shaft], rooms: () => [] }
  const ore = { position: q, name: 'iron_ore', harvestTools: { 1: true } }
  const blocks = new Map(), set = (p, name) => blocks.set(String(p), name)
  set(q, ore.name)
  for (let i = 0; i <= 4; i++) for (const y of [0, 1]) set(foot.offset(i * dx, y, i * dz), i ? 'air' : 'ladder')
  const event = {}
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
  }
  return { S, LD, q, stance, set, shaft, event, digs: () => digs,
    run: () => recover(S, LD, shaft, stance, ore, () => false, event) }
}

test('cut from beside a terminal step, collect and walk back', async () => {
  const f = moving(0)
  await f.run()
  assert.equal(f.digs(), 1)
  assert.equal(f.event.centerTicks, undefined)
  assert.equal(f.event.reason, 'recovered')
  assert.equal(f.event.raw, 1)
})

test('inventory alone cannot verify return', async () => {
  const f = moving(0)
  const control = f.S.bot.setControlState
  f.S.bot.setControlState = (k, value) => { if (!f.landed) control(k, value) }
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
  assert.equal(f.event.centerTicks, undefined)
})

// Full blocks, two-high roof, real collision and momentum. Pickup alone is synthetic.
function moving (offset, speed = 0, dx = 1, dz = 0, lateral = 0.14) {
  const f = fixture(dx, dz), { S, stance, q } = f, { bot } = S
  const data = require('minecraft-data')('1.21.6')
  const Block = require('prismarine-block')('1.21.6')
  const { Physics, PlayerState } = require('prismarine-physics')
  const world = { getBlock (p) {
    const name = S.block(p.floored()).name
    const b = Block.fromStateId(data.blocksByName[name].defaultState, 0)
    b.position = p.floored()
    return b
  } }
  const physics = Physics(data, world)
  bot.version = '1.21.6'
  bot.inventory = { slots: [] }
  Object.assign(bot.entity, { position: stance.offset(0.5 + dx * offset + dz * lateral, 0, 0.5 + dz * offset + dx * lateral), velocity: v(dx * speed, 0, dz * speed), yaw: 0, pitch: 0, effects: {} })
  bot.controlState = {}
  bot.lookAt = async p => {
    const d = p.minus(bot.entity.position)
    bot.entity.yaw = Math.atan2(-d.x, -d.z)
  }
  bot.setControlState = (k, value) => { bot.controlState[k] = value }
  S.stopMoving = () => { bot.controlState = {} }
  S.goto = () => assert.fail('no pathfinding')
  S.count = () => Number(!!f.landed)
  S.wait = ms => {
    for (let i = 0; i < ms; i += 50) {
      physics.simulatePlayer(new PlayerState(bot, { forward: false, back: false, left: false, right: false, ...bot.controlState }), world).apply(bot)
      const p = bot.entity.position
      if (!f.digs()) assert.ok(p.floored().equals(stance), p.toString())
      if (bot.entity.onGround && p.floored().equals(q)) f.landed = true
      f.tick?.()
    }
  }
  S.before = () => {
    const p = bot.entity.position
    assert.ok(bot.entity.onGround && Math.abs(p.x - 3.5) < 0.19 && Math.abs(p.z - 0.5) < 0.19)
  }
  return f
}

for (const [offset, speed] of [[-0.23, 0], [-0.4, 0.067], [0.25, 0.03]]) {
  test('settle, cut and jump back under a low roof from ' + offset, async () => {
    const f = moving(offset, speed)
    await f.run()
    assert.equal(f.event.reason, 'recovered', JSON.stringify(f.event))
    assert.ok(Math.abs(f.event.arrival.x) > 0.19 && f.event.centerTicks <= 8)
    assert.ok(f.landed && f.event.back)
    assert.deepEqual(f.S.bot.controlState, {})
  })
}

test('loss of sight during adjustment stops controls and prevents the cut', async () => {
  const f = moving(-0.3)
  f.tick = () => { if (f.S.bot.controlState.forward) f.S.canSee = () => false }
  await f.run()
  assert.equal(f.event.reason, 'sight')
  assert.equal(f.event.centerTicks, 1)
  assert.equal(f.digs(), 0)
  assert.deepEqual(f.S.bot.controlState, {})
})

test('no correction outside arrival radius or with unsafe scope', async () => {
  for (const offset of [-0.46, -0.23]) {
    const f = moving(offset)
    f.S.inZone = () => false
    await f.run()
    assert.equal(f.event.reason, offset === -0.46 ? 'outside-arrival' : 'protected')
    assert.equal(f.event.centerTicks, undefined)
    assert.equal(f.digs(), 0)
  }
})

test('re-entering a cut branch stops before clearing, filling or chasing drops', async () => {
  const f = moving(0)
  await f.run()
  const M = require('../brain/autopilot/mining')(f.S, {}, () => {})
  f.S.solid = b => b.name !== 'air'
  for (const p of [f.stance, f.q]) {
    f.S.bot.entity.position = p.offset(0.5, 0, 0.5)
    const result = await M.tunnel(0, 12, { floor: { shaft: f.shaft } })
    assert.equal(result.reason, 'floor-discontinuity')
  }
})

test('aborting a correction releases both controls', async () => {
  const f = moving(-0.3)
  f.tick = () => { if (f.S.bot.controlState.forward) throw Error('Abort') }
  await assert.rejects(f.run(), /Abort/)
  assert.deepEqual(f.S.bot.controlState, {})
  assert.equal(f.digs(), 0)
})

test('a blocked route during collection cancels movement immediately', async () => {
  const f = moving(-0.23)
  f.tick = () => { if (f.digs() && f.S.bot.controlState.forward) f.set(v(1, 21, 0), 'stone') }
  await f.run()
  assert.equal(f.event.reason, 'return-path')
  assert.equal(f.event.back, false)
  assert.deepEqual(f.S.bot.controlState, {})
})

test('a stalled correction cannot relax the final stance test', async () => {
  const f = moving(-0.23)
  f.S.bot.setControlState = () => {}
  await f.run()
  assert.equal(f.event.centerTicks, 8)
  assert.equal(f.event.reason, 'offset')
  assert.equal(f.digs(), 0)
})

for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
  test('return from the far wall toward the ledge on branch ' + [dx, dz], async () => {
    const f = moving(-0.013, 0, dx, dz, 0)
    await f.run()
    assert.equal(f.event.reason, 'recovered', JSON.stringify(f.event))
    assert.ok(f.event.back && f.landed)
  })
}

for (const why of ['minY', 'protected', 'sight']) {
  test('tunnel deferral ends the branch without stepping on the ore: ' + why, async () => {
    const f = moving(-0.23), { S, shaft } = f
    const M = require('../brain/autopilot/mining')(S, {}, () => {})
    M.LD = f.LD
    S.clearCell = () => 'ok'
    S.key = p => [p.x, p.y, p.z].join(',')
    S.noDigAt = () => why === 'protected'
    if (why === 'sight') S.firstHit = () => null
    const floor = { shaft, events: [] }
    const result = await M.tunnel(0, 12, { floor, minY: why === 'minY' ? 20 : 0, onPickup () {}, onView () {} })
    assert.equal(result.reason, 'floor-' + why)
    assert.equal(f.digs(), 0)
    assert.equal(floor.events[0].centerTicks, undefined)
    assert.deepEqual(S.bot.controlState, {})
  })
}
