const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')
const { Physics, PlayerState } = require('prismarine-physics')
const data = require('minecraft-data')('1.21.6')
const Block = require('prismarine-block')('1.21.6')
const ladder = require('../brain/autopilot/ladder')
const v = (...args) => new Vec3(...args)
const walls = [[1, 0, 'west'], [0, 1, 'north'], [-1, 0, 'east'], [0, -1, 'south']]

// Positions and velocities are relative to the centre, along and across the backing.
async function trial ({ wall = walls[0], along, across = 0, speed = 0, lateral = 0,
  ticks = 1, pause = 0, approach = false, setup, budget = 40000 }) {
  const [dx, dz, facing] = wall
  const sh = { entry: [10, 64, 3], bottom: [10, 32, 3], wall: [dx, dz], expedition: true }
  const cache = new Map()
  const world = { getBlock (p) {
    const q = p.floored(), key = String(q)
    if (!cache.has(key)) {
      const rung = q.x === 10 && q.z === 3 && q.y >= 32 && q.y < 64
      const b = rung ? Block.fromProperties(data.blocksByName.ladder.id, { facing, waterlogged: false }, 0)
        : Block.fromStateId(data.blocksByName[q.y >= 64 ? 'air' : 'stone'].defaultState, 0)
      b.position = q
      cache.set(key, b)
    }
    return cache.get(key)
  } }
  const physics = Physics(data, world)
  const bot = new EventEmitter(); bot.version = '1.21.6'
  const rotate = (a, b) => v(a * dx - b * dz, 0, a * dz + b * dx)
  bot.entity = { position: v(10.5, 64, 3.5).plus(rotate(along, across)), velocity: rotate(speed, lateral),
    onGround: true, effects: {}, pitch: 0, yaw: 0 }
  bot.inventory = { slots: [] }
  bot.controlState = {}
  bot.lookAt = async p => { const d = p.minus(bot.entity.position); bot.entity.yaw = Math.atan2(-d.x, -d.z) }
  bot.clearControlStates = () => { bot.controlState = {} }
  bot.setControlState = (k, value) => { bot.controlState[k] = value }
  let now = 0, powered = 0, pulses = 0
  function tick (ms) {
    const moving = bot.controlState.forward
    if (moving) pulses++
    const count = moving ? ticks : Math.ceil(ms / 50)
    now += count * 50
    if (pause > 0) { pause--; return }
    for (let i = 0; i < count; i++) {
      if (bot.controlState.forward) powered++
      const state = new PlayerState(bot, { forward: false, back: false, left: false, right: false, ...bot.controlState })
      physics.simulatePlayer(state, world).apply(bot)
      bot.emit('physicsTick')
    }
  }
  const S = { block: world.getBlock, isLiquid: b => /water|lava/.test(b.name),
    isWaterish: b => b.getProperties?.().waterlogged, check () {}, wait: async ms => tick(ms), goto: async () => ({ ok: true }) }
  const L = ladder(bot, S, { GoalBlock: class {} }, v, () => {})
  const saved = [Date.now, global.setTimeout]
  Date.now = () => now
  global.setTimeout = (fn, ms) => { tick(ms); fn() }
  try {
    setup?.(bot, S)
    const entered = !approach || await L.enterTop(sh, { expedition: true })
    const ride = entered && await L.rideTo(sh, 32, budget)
    const p = bot.entity.position
    const foot = p.floored().equals(v(...sh.bottom)) && S.block(p.floored())?.name === 'ladder'
    assert.ok(!ride || foot)
    return { ok: ride && foot, end: p.toArray().map(n => +n.toFixed(3)), now, pulses, powered, bot }
  } finally {
    ;[Date.now, global.setTimeout] = saved
    assert.equal(bot.listenerCount('physicsTick'), 0)
  }
}

test('446 surface drift at five retained entry poses and an intervening success', async () => {
  const results = []
  for (const [x, z, speed, ticks] of [[10.873, 3.492, -0.07, 5], [10.878, 3.451, -0.07, 5],
    [10.197, 3.495, -0.115, 1], [10.877, 3.54, -0.07, 5], [10.873, 3.5, -0.07, 5], [10.732, 3.541, -0.11, 1]]) {
    const { ok, end, powered } = await trial({ along: x - 10.5, across: z - 3.5, speed, ticks })
    results.push({ ok, end, powered })
  }
  console.log(results)
  assert.ok(results.every(r => r.ok))
})

test('446 rotated approaches and plate corrections under batched physics', async () => {
  const totals = []
  for (const ticks of [1, 2, 4, 6]) {
    let reached = 0, total = 0
    for (const wall of walls) for (const across of [-0.24, 0, 0.24]) for (const speed of [0, -0.11]) {
      for (const along of [0.014, 0.375, 1.1]) {
        const r = await trial({ wall, along, across, speed, lateral: -0.2 * across, ticks, approach: along > 1, pause: ticks === 6 ? 2 : 0 })
        if (r.ok) reached++
        total++
      }
    }
    totals.push([ticks, reached, total])
  }
  console.log(totals)
  assert.ok(totals.every(([, reached, total]) => reached === total))
})

test('446 paused physics and short budgets leave no latched keys', async () => {
  for (const budget of [150, 40000]) {
    const r = await trial({ along: 0.375, budget, pause: 100 })
    assert.equal(r.ok, false)
    assert.ok(r.now <= Math.min(2500, budget))
    assert.ok(r.pulses > 0 && r.pulses <= 16)
    assert.equal(r.powered, 0)
    assert.ok(!Object.values(r.bot.controlState).some(Boolean))
  }
})

test('446 safety and ownership changes during aim veto the pulse', async () => {
  for (const change of [
    bot => { bot.pathfinder = { goal: {} } },
    bot => { bot._ap = { api: { nav: { nav: { current: {} } } } } },
    bot => { bot._ap = { api: { safety: { status: () => ({ action: 'flee' }) } } } },
    bot => { bot._combat = { engaged: () => true } },
    bot => { bot._reflexes = { holder: () => 'breath' } },
    bot => { bot.heldItem = { name: 'lava_bucket' } },
    bot => { bot.health = 8 },
    (bot, S) => { S.hostilesNear = () => [{}] },
    (bot, S) => { S.ctx = {} },
    bot => { bot.entity.position.x = 9.99 }
  ]) {
    const r = await trial({ along: 0.375, setup (bot, S) { bot.lookAt = async () => change(bot, S) } })
    assert.equal(r.ok, false)
    assert.equal(r.pulses, 0)
  }
})

test('446 no corrections over missing, obstructed or hazardous entry cells', async () => {
  for (const [x, y, name] of [[10, 63, 'air'], [10, 63, null], [10, 65, 'stone'], [11, 63, 'air'],
    [9, 63, 'magma_block'], [10, 64, 'fire'], [10, 62, 'lava'], [11, 64, 'water']]) {
    const r = await trial({ along: 0.375, setup (bot, S) {
      const block = S.block
      bot.lookAt = async () => {
        S.block = p => p.equals(v(x, y, 3)) ? name && { name, boundingBox: name === 'stone' ? 'block' : 'empty' } : block(p)
      }
    } })
    assert.equal(r.ok, false)
    assert.equal(r.pulses, 0)
  }
})

test('446 interrupted entry and slide propagate errors and release only their controls', async () => {
  for (const approach of [true, false]) {
    let owner
    await assert.rejects(trial({ along: approach ? 1.1 : 0.014, approach, setup (bot, S) {
      owner = bot
      S.wait = async () => {
        assert.ok(bot.controlState.forward)
        bot.controlState.left = true
        throw Error('interrupted')
      }
    } }), /interrupted/)
    assert.ok(owner.controlState.left)
    assert.ok(!owner.controlState.forward && !owner.controlState.sneak)
  }
  const r = await trial({ along: 0.375, setup (bot) { bot.controlState.sneak = true } })
  assert.equal(r.pulses, 0)
  assert.ok(r.bot.controlState.sneak)
  const handoff = await trial({ along: 0.375, setup (bot) {
    bot.once('physicsTick', () => { bot.controlState.forward = true; bot.pathfinder = { goal: {} } })
  } })
  assert.equal(handoff.pulses, 1)
  assert.ok(handoff.bot.controlState.forward)
})

test('446 avoid a dangerous approach before walking and reject a false arrival', async () => {
  for (const dangerous of [true, false]) {
    let walks = 0
    const r = await trial({ along: 1.1, approach: true, setup (bot, S) {
      const block = S.block
      if (dangerous) S.block = p => p.equals(v(11, 63, 3)) ? { name: 'magma_block', boundingBox: 'block' } : block(p)
      S.goto = async () => { walks++; bot.entity.position.x = 14; return { ok: true } }
    } })
    assert.equal(walks, dangerous ? 0 : 1)
    assert.equal(r.ok, false)
    assert.equal(r.pulses, 0)
  }
})

test('opposite lip reaches the foot across shaft orientations and batched ticks', async () => {
  for (const wall of walls) for (const ticks of [1, 4, 6]) for (const across of [-0.35, 0, 0.35]) {
    const r = await trial({ wall, ticks, along: -1, across, approach: true })
    assert.ok(r.ok, JSON.stringify({ wall, ticks, across, end: r.end }))
  }
})
