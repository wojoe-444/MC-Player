'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { pathfinder: stock } = require('mineflayer-pathfinder')
const { pathfinder: candidate } = require('./fixtures/pathfinder-2.4.5')
const { goals, Movements, Vec3 } = require('./nav.helpers')
const { setup } = require('./reach.helpers')
const { installPlacement } = require('./placement.helpers')
const { createDoneTask, createTask } = require('mineflayer/lib/promise_utils')
const { fromNotchianPitch } = require('mineflayer/lib/conversions')

const previous = bot => candidate(bot, { waitForClearance: false })
const delta = (a, b) => Math.atan2(Math.sin(a - b), Math.cos(a - b))
function angles(bot, point) {
  const d = point.minus(bot.entity.position.offset(0, 1.62, 0))
  return [Math.atan2(-d.x, -d.z), Math.atan2(d.y, Math.hypot(d.x, d.z))]
}

// Model Mineflayer 4.39 physics.js without its socket or wall clock. A new
// look finishes its predecessor. Only yaw gates completion on a movement tick.
// This tracks the plugin's angle accumulators, not movement packets on a wire.
function modelLook(bot, sim) {
  const entity = bot.entity
  const sent = { yaw: entity.yaw, pitch: entity.pitch }
  const sensitivity = fromNotchianPitch(0.15)
  const quantize = d => Math.round(d / sensitivity) * sensitivity
  let task = createDoneTask()
  bot.look = async (yaw, pitch, force) => {
    if (!task.done) task.finish()
    task = createTask()
    const dy = quantize(yaw - entity.yaw)
    const dp = quantize(pitch - entity.pitch)
    if (!dy && !dp) return
    entity.yaw += dy
    entity.pitch += dp
    if (force) Object.assign(sent, { yaw, pitch })
    else await task.promise
  }
  bot.lookAt = async (point, force) => { await bot.look(...angles(bot, point), force) }
  const step = (d, speed) => Math.sign(d) * Math.min(Math.abs(d), speed * 0.05)
  const tick = sim.tick
  sim.tick = () => {
    tick()
    sent.yaw += step(delta(entity.yaw, sent.yaw), bot.physics.yawSpeed)
    sent.pitch += step(entity.pitch - sent.pitch, bot.physics.pitchSpeed)
    if (!task.done && Math.abs(delta(entity.yaw, sent.yaw)) < 0.001) task.finish()
  }
  return sent
}

async function course(installPathfinder, { tower, height = 3, yaw = 0, wrapped = true, delay = 2, equipDelay = 0, compete, interrupt }) {
  const r = await setup(s => {
    s.floor(-2, 0, 9, 0, 63)
    if (!tower) s.clear(2, 63, 0)
  }, { installPathfinder, items: { cobblestone: 16 } })
  const { bot, sim } = r
  r.nav.detach()
  const m = new Movements(bot)
  m.allowParkour = m.canDig = false
  m.allow1by1towers = !!tower
  bot.pathfinder.setMovements(m)
  bot.entity.yaw = yaw
  const sent = modelLook(bot, sim)
  const aims = [], writes = [], swings = [], replies = [], equips = [], overlaps = []
  const equip = bot.equip
  bot.equip = async (...args) => {
    equips.push(sim.ticks)
    if (equipDelay) await new Promise(resolve => {
      const at = sim.ticks + equipDelay
      function ready() {
        if (sim.ticks < at) return
        bot.removeListener('physicsTick', ready)
        resolve()
      }
      bot.on('physicsTick', ready)
    })
    return equip(...args)
  }
  bot.swingArm = arm => swings.push(arm)
  bot._client = { write(name, p) {
    const loc = p.location
    const dest = loc.plus({ 1: new Vec3(0, 1, 0), 5: new Vec3(1, 0, 0) }[p.direction])
    const click = loc.offset(p.cursorX, p.cursorY, p.cursorZ)
    const [y, pitch] = angles(bot, click)
    const pos = bot.entity.position
    const inside = Math.abs(pos.x - dest.x - 0.5) < 0.8 && Math.abs(pos.z - dest.z - 0.5) < 0.8 &&
      pos.y < dest.y + 1 && pos.y + 1.8 > dest.y
    writes.push({ name, p, tick: sim.ticks, inside, feet: pos.y,
      yawError: Math.abs(delta(sent.yaw, y)), pitchError: Math.abs(sent.pitch - pitch) })
    const at = sim.ticks + delay
    const item = bot.heldItem
    function reply() {
      if (sim.ticks < at) return
      bot.removeListener('physicsTick', reply)
      replies.push(sim.ticks)
      if (tower && bot.entity.position.y < dest.y + 1) overlaps.push(sim.ticks)
      const ref = bot.blockAt(loc)
      bot.emit('blockUpdate:' + loc, ref, ref)
      const old = bot.blockAt(dest)
      if (!inside && old.name === 'air') {
        sim.set(dest.x, dest.y, dest.z, 'cobblestone')
        item.count--
      }
      const block = bot.blockAt(dest)
      bot.emit('blockUpdate', old, block)
      bot.emit('blockUpdate:' + dest, old, block)
    }
    bot.on('physicsTick', reply)
  } }
  installPlacement(bot, wrapped)
  const look = bot.lookAt
  bot.lookAt = (point, force) => {
    const result = look(point, force)
    if (tower ? point.x === 0.5 && point.z === 0.5 && Number.isInteger(point.y) : point.equals(new Vec3(2, 63.5, 0.5))) {
      aims.push({ point, force, tick: sim.ticks })
      // Register before the caller awaits this promise, so cancellation
      // lands between completed aim and the caller's continuation.
      if (interrupt) result.then(() => interrupt(bot))
      if (compete && aims.length === 1) bot.once('physicsTick', () => look(new Vec3(-6, 65, 4), true))
    }
    return result
  }
  bot.pathfinder.setGoal(tower ? new goals.GoalBlock(0, 64 + height, 0) : new goals.GoalBlock(7, 64, 0))
  return { close: r.close, bot, sim, aims, writes, swings, replies, equips, overlaps }
}

// Run one rig at a time: nav.helpers owns the process performance clock.
async function trace(plugin, options) {
  const { close, bot, sim, aims, writes, swings, replies, equips } = await course(plugin, options)
  try {
    const result = await sim.run(() => options.interrupt ? aims.length : sim.reached, options.height === 3 ? 600 : 100)
    // Drain even stock's duplicate if the goal was reached before its reply.
    bot.pathfinder.setGoal(null)
    await sim.settle(options.delay || 2)
    assert.deepEqual(replies, writes.map(w => w.tick + (options.delay || 2)))
    assert.deepEqual(swings, writes.map(() => 'right'))
    if (!options.interrupt) assert.equal(aims.length, writes.length)
    if (plugin === candidate) assert.equal(equips.length, aims.length)
    for (const [i, w] of writes.entries()) {
      assert.equal(w.name, 'block_place')
      assert.equal(w.p.hand, 0)
      assert.equal(w.p.direction, options.tower ? 1 : 5)
      assert.deepEqual(w.p.location.offset(w.p.cursorX, w.p.cursorY, w.p.cursorZ), aims[i].point)
      if (options.wrapped !== false) {
        assert.equal(aims[i].force, true)
        assert.equal(w.tick, aims[i].tick)
        assert.ok(w.yawError < 1e-9 && w.pitchError < 1e-9)
      }
    }
    return { result, aims, writes }
  } finally {
    close()
  }
}

for (const [label, options, stockTicks, candidateTicks, duplicate] of [
  ['bridge', {}, 43, 42, 32],
  ['bridge with competing look next tick', { compete: true }, 43, 42, 32],
  ['bridge with delayed confirmation', { delay: 12 }, 53, 52, 42],
  // Two equip ticks put the feet just above the destination at dispatch.
  ['one-block tower', { tower: true, height: 1, equipDelay: 2 }, 7, 7, 17]
]) test('forcePlaceLook ' + label, async () => {
  const baseline = await trace(stock, options)
  const guarded = await trace(candidate, options)
  const first = options.tower ? 14 : 30
  assert.deepEqual(baseline.result, { ok: true, ticks: stockTicks })
  assert.deepEqual(guarded.result, { ok: true, ticks: candidateTicks })
  assert.deepEqual(baseline.writes.map(w => w.tick), [first, duplicate])
  assert.deepEqual(guarded.writes, [baseline.writes[0]])
  assert.deepEqual(guarded.aims, [baseline.aims[0]])
  assert.equal(guarded.writes[0].inside, false)
})

for (const yaw of [0, Math.PI / 2]) test('forcePlaceLook three-block tower refusal at yaw ' + yaw, async () => {
  // Stock starts equipping before the feet clear the destination. Preserve
  // this negative control, including retries after explicit refusal.
  const options = { tower: true, height: 3, yaw }
  const baseline = await trace(stock, options)
  const guarded = await trace(previous, options)
  for (const run of [baseline, guarded]) {
    assert.deepEqual(run.result, { ok: false, ticks: 600 })
    assert.equal(run.writes.length, 185)
    assert.ok(run.writes.every(w => w.inside))
    assert.deepEqual(run.writes.slice(0, 4).map(w => w.tick), [12, 15, 18, 21])
  }
  assert.deepEqual(guarded.writes, baseline.writes)
  assert.deepEqual(guarded.aims, baseline.aims)
  const cleared = await trace(candidate, options)
  assert.deepEqual(cleared.result, { ok: true, ticks: 25 })
  assert.deepEqual(cleared.writes.map(w => w.tick), [14, 23, 32])
  assert.ok(cleared.writes.every(w => !w.inside))
})

test('unwrapped bridge reproduces the competing look during slow aim', async () => {
  for (const plugin of [stock, candidate]) {
    const run = await trace(plugin, { wrapped: false, compete: true })
    assert.equal(run.aims[0].force, undefined)
    assert.equal(run.aims[0].tick, 30)
    const first = run.writes[0]
    assert.equal(first.tick, 31)
    assert.ok(first.yawError > 0.4 && first.pitchError > 1.4)
    assert.ok(run.result.ok)
  }
})

for (const [label, interrupt] of [
  ['cancellation', bot => bot.pathfinder.setGoal(null)],
  ['hand replacement', bot => { bot.heldItem = { ...bot.heldItem } }]
]) test('forcePlaceLook ' + label + ' in microtask after aim', async () => {
  const baseline = await trace(stock, { interrupt })
  const guarded = await trace(candidate, { interrupt })
  assert.deepEqual(baseline.writes.map(w => w.tick), [30])
  assert.deepEqual(guarded.aims, baseline.aims)
  assert.deepEqual(guarded.writes, [])
})

// Count only writes up to arrival or the cutoff. Stock can still issue a
// duplicate while a pending equip drains after the goal has been retired.
// Delay, stock travel/writes, previous fixture travel/writes, clearance travel.
for (const [equipDelay, st, sw, pt, pw, ticks] of [
  [1, null, 138, null, 138, 25],
  [2, null, 199, 29, 5, 25],
  [3, 30, 5, null, 100, 25],
  [4, 37, 6, 38, 5, 25],
  [5, null, 196, 30, 3, 37],
  [6, null, 9, 81, 6, 37],
  [7, null, 5, 72, 4, 39],
  [8, 35, 5, null, 50, 49],
  [9, 134, 12, null, 46, 61],
  [10, null, 50, 354, 23, 61],
  [11, null, 49, 200, 12, 61],
  [12, 280, 24, null, 39, 61]
]) {
  test('three-block tower timing control, equip delay ' + equipDelay, async () => {
    for (const [plugin, travel, packets] of [[stock, st, sw], [previous, pt, pw], [candidate, ticks, 3]]) {
      const r = await course(plugin, { tower: true, equipDelay })
      try {
        const result = await r.sim.run(() => r.sim.reached, 600)
        assert.deepEqual(result, { ok: travel !== null, ticks: travel ?? 600 })
        assert.equal(r.writes.length, packets)
        if (travel === null && [1, 2, 3, 8].includes(equipDelay)) {
          assert.ok(r.writes.filter(w => w.inside).length >= packets - 1)
        }
        r.bot.pathfinder.setGoal(null)
        await r.sim.settle(equipDelay + 20)
        if (plugin !== stock) assert.equal(r.writes.length, packets)
        assert.equal(r.replies.length, r.writes.length)
        if (plugin === candidate) assertTower(r)
      } finally { r.close() }
    }
  })
}

function assertTower({ bot, sim, writes, equips, aims, overlaps }) {
  assert.deepEqual(writes.map(w => w.p.location.y), [63, 64, 65])
  assert.ok(writes.every(w => !w.inside && w.feet >= w.p.location.y + 2))
  assert.deepEqual(overlaps, [])
  assert.equal(equips.length, 3)
  assert.equal(aims.length, 3)
  assert.equal(bot.heldItem.count, 13)
  for (const y of [64, 65, 66]) assert.equal(bot.blockAt(new Vec3(0, y, 0)).name, 'cobblestone')
  assert.ok(bot.entity.onGround)
  assert.deepEqual(sim.cell(), new Vec3(0, 67, 0))
}

for (const [equipDelay, delay, ticks] of [[0, 2, 25], [0, 5, 28], [8, 12, 71]]) {
  test('tower remains supported after equip ' + equipDelay + ' and reply ' + delay, async t => {
    const r = await course(candidate, { tower: true, equipDelay, delay })
    t.after(r.close)
    assert.deepEqual(await r.sim.run(() => r.sim.reached), { ok: true, ticks })
    await r.sim.settle(20)
    assertTower(r)
    assert.deepEqual(r.replies, r.writes.map(w => w.tick + delay))
  })
}

test('clear at dispatch can still overlap at a five-tick reply', async t => {
  const r = await course(candidate, { tower: true, equipDelay: 4, delay: 5 })
  t.after(r.close)
  await r.sim.settle(11)
  assert.deepEqual(r.writes.map(w => [w.tick, w.inside]), [[16, false]])
  assert.deepEqual(r.overlaps, [21])
})

for (const [label, cancel] of [
  ['goal cancellation', bot => bot.pathfinder.setGoal(null)],
  ['stop', bot => bot.pathfinder.stop()],
  ['movement replacement', bot => bot.pathfinder.setMovements(new Movements(bot))],
  ['terrain reset', bot => {
    const old = bot.blockAt(new Vec3(0, 64, 0))
    bot.emit('blockUpdate', old, { ...old, type: 1 })
  }]
]) test('tower clearance releases owned jump on ' + label, async t => {
  const r = await course(candidate, { tower: true })
  t.after(r.close)
  const { bot, sim } = r
  await sim.settle(2)
  assert.deepEqual(r.equips, [12])
  assert.ok(bot.controlState.jump)
  cancel(bot)
  assert.equal(bot.controlState.jump, false)
  bot.pathfinder.setGoal(null)
  bot.setControlState('jump', true)
  await sim.settle(15)
  assert.ok(bot.controlState.jump)
  assert.deepEqual(r.aims, [])
  assert.deepEqual(r.writes, [])
})

for (const [label, change] of [
  ['hand', ({ bot }) => { bot.heldItem = { ...bot.heldItem } }],
  ['support', ({ sim }) => sim.set(0, 63, 0, 'dirt')],
  ['destination', ({ sim }) => sim.set(0, 64, 0, 'stone')]
]) test('tower rejects a changed ' + label + ' at clearance', async t => {
  const r = await course(candidate, { tower: true })
  t.after(r.close)
  await r.sim.settle(2)
  r.bot.once('physicsTick', () => r.bot.once('physicsTick', () => change(r)))
  await r.sim.settle(2)
  assert.deepEqual(r.equips, [12])
  assert.deepEqual(r.aims, [])
  assert.deepEqual(r.writes, [])
  assert.equal(r.bot.pathfinder.isBuilding(), false)
})

test('tower clearance and confirmation share the 120 tick deadline', async t => {
  const r = await course(candidate, { tower: true, delay: 119 })
  t.after(r.close)
  const stops = []
  r.bot.on('path_stop', reason => stops.push([r.sim.ticks, reason]))
  await r.sim.settle(121)
  assert.deepEqual(stops, [])
  await r.sim.settle(1)
  assert.deepEqual(stops, [[132, 'place_timeout']])
  assert.deepEqual(r.writes.map(w => w.tick), [14])
  assert.deepEqual(r.replies, [])
  r.bot.setControlState('left', true)
  await r.sim.settle(1)
  assert.deepEqual(r.replies, [133])
  assert.ok(r.bot.controlState.left)
})

test('a low ceiling bounds the clearance wait and frees the hand for a successor', async t => {
  const r = await course(candidate, { tower: true })
  t.after(r.close)
  const { bot, sim } = r
  const stops = []
  bot.on('path_stop', reason => stops.push([sim.ticks, reason]))
  await sim.settle(1)
  // Insert the ceiling silently after planning, before the jump starts.
  sim.set(0, 66, 0, 'stone')
  await sim.settle(121)
  assert.deepEqual(r.equips, [12])
  assert.deepEqual(stops, [[132, 'place_timeout']])
  assert.deepEqual(r.aims, [])
  assert.equal(bot.controlState.jump, false)
  sim.clear(0, 66, 0)
  bot.pathfinder.setGoal(new goals.GoalBlock(0, 65, 0))
  assert.ok((await sim.run(() => sim.reached, 40)).ok)
  assert.equal(r.equips.length, 2)
  assert.equal(r.writes.length, 1)
})

test('a replacement tower owns the first write after cancellation during clearance', async t => {
  const r = await course(candidate, { tower: true })
  t.after(r.close)
  await r.sim.settle(2)
  r.bot.pathfinder.setGoal(new goals.GoalBlock(0, 65, 0))
  assert.ok((await r.sim.run(() => r.sim.reached, 40)).ok)
  await r.sim.settle(15)
  assert.equal(r.equips.length, 2)
  assert.equal(r.aims.length, 1)
  assert.equal(r.writes.length, 1)
  assert.equal(r.sim.at().y, 65)
})

test('tower rechecks feet after suspended aim on the descending side of the jump', async t => {
  const r = await course(candidate, { tower: true })
  t.after(r.close)
  const look = r.bot.lookAt
  let release
  r.bot.lookAt = async (...args) => {
    await look(...args)
    await new Promise(resolve => { release = resolve })
  }
  await r.sim.settle(10)
  assert.deepEqual(r.aims.map(a => a.tick), [14])
  assert.ok(r.sim.at().y < 65)
  release()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(r.writes, [])
  assert.equal(r.bot.pathfinder.isBuilding(), false)
})
