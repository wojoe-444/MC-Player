'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { goals, Movements, Vec3 } = require('./nav.helpers')
const { setup } = require('./reach.helpers')
const { installPlacement } = require('./placement.helpers')

const candidate = require('./fixtures/pathfinder-2.4.5').pathfinder

// The physics rig has no placement plugin and its simulated edit never aims.
function simulatePlacement(bot) {
  bot._placeBlockWithOptions = (ref, face) => bot.placeBlock(ref, face)
}

async function navCourse(t, dig, installPathfinder) {
  const r = await setup(sim => {
    if (dig) {
      sim.floor(-5, -5, 12, 5, 63)
      sim.fill(2, 64, -5, 9, 69, 5, 'stone')
      sim.clear(7, 64, 0)
      sim.clear(7, 65, 0)
    } else {
      sim.floor(-5, -5, 1, 5, 63)
      sim.floor(6, -5, 12, 5, 63)
    }
  }, { installPathfinder, items: dig ? { iron_pickaxe: 1 } : { cobblestone: 16 } })
  simulatePlacement(r.bot)
  t.after(() => r.close())
  return r
}

// Pause the real planner at equipment selection. No server or player state.
for (const edit of ['dig', 'placeBlock']) {
  for (const variant of ['installed', 'candidate', 'replacement', 'uninterrupted']) test(variant + ' ' + edit + ' during equip', async t => {
    const dig = edit === 'dig'
    const r = await navCourse(t, dig, variant === 'installed' ? undefined : candidate)
    const { nav, bot, sim } = r
    const events = []
    const equip = bot.equip
    let release
    const gate = new Promise(resolve => { release = resolve })
    let resumeNext
    const nextGate = new Promise(resolve => { resumeNext = resolve })
    bot.equip = async (...args) => {
      events.push([nav.reach.phase, args[0].name])
      await (events.length === 1 ? gate : nextGate)
      return equip(...args)
    }
    bot[edit] = async () => { events.push(edit) }
    const walk = nav.goto(new goals.GoalBlock(7, 64, 0), { startAtDig: true })
    await sim.run(() => events.length, 120)
    const start = ['plan', dig ? 'iron_pickaxe' : 'cobblestone']
    assert.deepEqual(events, [start])
    if (variant !== 'uninterrupted') {
      nav.stop('cutoff')
      events.push('stop')
    }
    if (variant === 'replacement') {
      await sim.settle(4)
      // Re-stage the same approach after stopping on the lip of the gap.
      bot.entity.position.set(0.5, 64, 0.5)
      bot.entity.velocity.set(0, 0, 0)
      await sim.settle(5)
      const next = nav.goto(new goals.GoalBlock(7, 64, 0), { startAtDig: true })
      await sim.settle(12)
      assert.deepEqual(events, [start, 'stop'])
      release()
      await sim.run(() => events.length === 3, 120)
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(events, [start, 'stop', start])
      resumeNext()
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(events, [start, 'stop', start, edit])
      nav.stop('cleanup')
      await sim.settle(5)
      await Promise.all([walk, next])
      return
    }
    release()
    await new Promise(resolve => setImmediate(resolve))
    if (variant === 'uninterrupted') {
      assert.deepEqual(events, [start, edit])
      nav.stop('cleanup')
    } else {
      assert.deepEqual(events, variant === 'installed' ? [start, 'stop', edit] : [start, 'stop'])
    }
    await sim.settle(5)
    assert.equal((await walk).ok, false)
  })
}

const flush = () => new Promise(resolve => setImmediate(resolve))

async function course(t, edit, installPathfinder = candidate) {
  const r = await setup(s => {
    s.floor(-2, 0, 9, 0, 63)
    if (edit === 'dig') s.fill(2, 64, 0, 2, 67, 0, 'stone')
    if (edit === 'placeBlock') s.clear(2, 63, 0)
    if (edit === 'activateBlock') s.set(2, 64, 0, 'oak_fence_gate', { open: false, facing: 'east' })
  }, { installPathfinder, items: edit === 'placeBlock' ? { cobblestone: 16 } : { iron_pickaxe: 1 } })
  simulatePlacement(r.bot)
  t.after(() => r.close())
  r.nav.detach() // isolate the raw planner from Navigator's movement policy
  const m = new Movements(r.bot)
  m.allowParkour = false
  m.canDig = edit === 'dig'
  m.canOpenDoors = edit === 'activateBlock'
  r.bot.pathfinder.setMovements(m)
  return r
}

function pause(bot, method) {
  const calls = []
  bot[method] = (...args) => new Promise((resolve, reject) => {
    const finish = () => {
      if (method === 'equip') bot.heldItem = args[0]
      resolve()
    }
    calls.push({ args, resolve: finish, reject: () => reject(new Error('simulated failure')) })
  })
  return calls
}

const destination = () => new goals.GoalBlock(7, 64, 0)

async function start({ bot, sim }, calls) {
  const n = calls.length
  bot.pathfinder.setGoal(null)
  bot.entity.position.set(0.5, 64, 0.5)
  bot.entity.velocity.set(0, 0, 0)
  await sim.settle(5)
  bot.pathfinder.setGoal(destination())
  await sim.run(() => calls.length > n, 100)
  assert.equal(calls.length, n + 1)
}

for (const edit of ['dig', 'placeBlock', 'activateBlock']) {
  test(edit + ' late completion after replacement finishes', async t => {
    const r = await course(t, edit)
    const { bot, sim } = r
    const calls = pause(bot, edit)
    let interrupts = 0
    bot.stopDigging = () => { interrupts++ }
    await start(r, calls)
    if (edit === 'placeBlock') {
      assert.ok((await sim.goto(new goals.GoalBlock(-1, 64, 0), { maxTicks: 60 })).ok)
    } else {
      await start(r, calls)
      calls[1].resolve()
      await flush()
    }
    assert.equal(interrupts, edit === 'dig' ? 1 : 0)
    bot.setControlState('sneak', true)
    const before = sim.events.length
    calls[0].resolve()
    await flush()
    assert.equal(sim.events.length, before)
    assert.equal(bot.controlState.sneak, true)
    assert.equal(bot.pathfinder.isMining(), false)
    assert.equal(bot.pathfinder.isBuilding(), false)
  })

  // A pending placeBlock now excludes another edit until settlement.
  if (edit === 'placeBlock') continue
  test(edit + ' old success and rejection while third edit owns the path', async t => {
    const r = await course(t, edit)
    const { bot, sim } = r
    const calls = pause(bot, edit)
    const busy = edit === 'dig' ? bot.pathfinder.isMining : bot.pathfinder.isBuilding
    const unrelated = () => {}
    bot.on('diggingCompleted', unrelated)
    for (let i = 0; i < 3; i++) await start(r, calls)
    if (edit === 'activateBlock') assert.equal(calls[2].args[0].name, 'oak_fence_gate')
    bot.emit('diggingCompleted') // untagged late events cannot clear the current owner
    assert.equal(busy(), true)
    const resets = () => sim.events.filter(e => e.ev === 'path_reset').length
    const before = resets()
    bot.setControlState('sneak', true)
    calls[1].reject()
    await flush()
    assert.equal(busy(), true)
    assert.equal(resets(), before)
    await sim.settle(1)
    assert.equal(calls.length, 3)
    calls[0].resolve()
    await flush()
    assert.equal(busy(), true)
    assert.equal(bot.controlState.sneak, true)
    assert.equal(resets(), before)
    await sim.settle(2)
    assert.equal(calls.length, 3)
    calls[2].resolve()
    await flush()
    assert.equal(busy(), false)
    assert.ok(bot.listeners('diggingCompleted').includes(unrelated))
  })
}

for (const edit of ['dig', 'placeBlock']) {
  for (const reject of [false, true]) test(edit + ' serializes equips through two replacements, rejection=' + reject, async t => {
    const r = await course(t, edit)
    const equips = pause(r.bot, 'equip')
    const calls = pause(r.bot, edit)
    await start(r, equips)
    // Re-stage behind the gap. From the lip, replanning can simply walk over it.
    r.bot.entity.position.set(0.5, 64, 0.5)
    r.bot.entity.velocity.set(0, 0, 0)
    for (let i = 0; i < 2; i++) {
      r.bot.pathfinder.setGoal(destination())
      await r.sim.settle(4)
    }
    assert.equal(equips.length, 1)
    if (reject) equips[0].reject()
    else equips[0].resolve()
    await flush()
    await r.sim.run(() => equips.length > 1, 50)
    assert.equal(equips.length, 2)
    assert.equal(equips[0].args[0], equips[1].args[0])
    assert.equal(calls.length, 0)
    equips[1].resolve()
    await flush()
    assert.equal(calls.length, 1)
    calls[0].resolve()
    await flush()
  })

  test(edit + ' bounds pending equips under nearby updates', async t => {
    const r = await course(t, edit)
    const equips = pause(r.bot, 'equip')
    const calls = pause(r.bot, edit)
    await start(r, equips)
    // Re-stage behind the gap. From the lip, replanning can simply walk over it.
    r.bot.entity.position.set(0.5, 64, 0.5)
    r.bot.entity.velocity.set(0, 0, 0)
    for (let i = 0; i < 10; i++) {
      const old = r.sim.set(4, 63, 0, i % 2 ? 'stone' : 'dirt')
      r.bot.emit('blockUpdate', old, r.bot.blockAt(old.position))
      await r.sim.settle(2)
    }
    assert.equal(equips.length, 1)
    equips[0].resolve()
    await flush()
    assert.equal(calls.length, 0)
    await r.sim.run(() => equips.length > 1, 50)
    assert.equal(equips.length, 2)
    equips[1].resolve()
    await flush()
    assert.equal(calls.length, 1)
    calls[0].resolve()
    await flush()
  })

  test(edit + ' current equip rejection', async t => {
    const r = await course(t, edit)
    const equips = pause(r.bot, 'equip')
    const calls = pause(r.bot, edit)
    await start(r, equips)
    equips[0].reject()
    await flush()
    if (edit === 'dig') {
      assert.equal(calls.length, 1) // upstream bare-hand fallback
      calls[0].resolve()
    } else {
      assert.equal(calls.length, 0)
      assert.equal(r.bot.pathfinder.isBuilding(), false)
      await start(r, equips)
      equips[1].resolve()
      await flush()
      assert.equal(calls.length, 1)
      calls[0].resolve()
    }
    await flush()
  })
}

test('replacement chooses its own tool after a stale equip settles', async t => {
  const r = await course(t, 'dig')
  const { bot, sim } = r
  const equips = pause(bot, 'equip')
  let tool = { name: 'stone_pickaxe' }
  bot.pathfinder.bestHarvestTool = () => tool
  const held = []
  bot.dig = async () => { held.push(bot.heldItem.name) }
  await start(r, equips)
  tool = { name: 'iron_pickaxe' }
  bot.pathfinder.setGoal(destination())
  await sim.settle(5)
  assert.equal(equips.length, 1)
  bot.heldItem = equips[0].args[0]
  equips[0].resolve()
  await flush()
  await sim.run(() => equips.length === 2, 50)
  assert.deepEqual(held, [])
  assert.equal(equips[1].args[0], tool)
  bot.heldItem = tool
  equips[1].resolve()
  await flush()
  assert.deepEqual(held, ['iron_pickaxe'])
})

for (const edit of ['walk', 'dig', 'placeBlock', 'table']) {
  test('ordinary ' + edit + ' matches installed', async t => {
    const results = []
    for (const plugin of [require('mineflayer-pathfinder').pathfinder, candidate]) {
      const { sim, log, bot } = await course(t, edit === 'table' ? 'placeBlock' : edit, plugin)
      if (edit === 'table') sim.set(1, 63, 0, 'crafting_table')
      let sneakTicks = 0
      bot.on('physicsTick', () => { if (bot.controlState.sneak) sneakTicks++ })
      const result = await sim.goto(destination(), { maxTicks: 300 })
      assert.ok(result.ok)
      if (edit === 'dig') assert.ok(log.dug.length)
      if (edit === 'placeBlock') assert.ok(log.placed.length)
      results.push({ cell: sim.cell(), log, ticks: result.ticks, sneakTicks })
    }
    assert.deepEqual(results[1], results[0])
  })
}

test('gate activation resumes walking without consuming a scaffold', async t => {
  const { sim, bot, log } = await course(t, 'activateBlock')
  const gates = []
  bot.activateBlock = async block => {
    gates.push(block.name)
    sim.set(2, 64, 0, 'oak_fence_gate', { open: true, facing: 'east' })
  }
  const result = await sim.goto(destination(), { maxTicks: 100 })
  assert.ok(result.ok, JSON.stringify({ result, gates, events: sim.events.slice(-3) }))
  assert.deepEqual(gates, ['oak_fence_gate'])
  assert.deepEqual(log.placed, [])
})

function invalidateBridge({ bot, sim }, reason, x = 5) {
  if (reason === 'chunk_loaded') {
    bot.emit('chunkColumnLoad', new Vec3(16, 0, 0))
  } else {
    const old = sim.set(x, 63, 0, 'dirt')
    bot.emit('blockUpdate', old, bot.blockAt(old.position))
  }
}

for (const reason of ['block_updated', 'chunk_loaded']) {
  for (const delay of [0, 6]) test('bridge survives ' + reason + ' before confirmation, delay=' + delay, async t => {
    const r = await course(t, 'placeBlock')
    const { bot, sim, log } = r
    sim.floor(10, 0, 14, 0, 63)
    const tick = () => new Promise(resolve => bot.once('physicsTick', resolve))
    const place = bot.placeBlock
    const equip = bot.equip
    let equips = 0
    let sneak = 0
    let walkingSneak = 0
    bot.equip = (...args) => { equips++; return equip(...args) }
    bot.on('physicsTick', () => {
      if (bot.controlState.sneak) {
        sneak++
        if (bot.controlState.forward) walkingSneak++
      }
    })
    bot.placeBlock = async (...args) => {
      await tick()
      invalidateBridge(r, reason, 12)
      await place(...args)
      for (let i = 0; i < delay; i++) await tick()
    }
    const result = await sim.goto(new goals.GoalBlock(13, 64, 0), { maxTicks: 160 })
    assert.ok(result.ok)
    assert.deepEqual(sim.events.filter(e => e.ev === 'path_reset').map(e => e.reason), [reason])
    assert.deepEqual(log.placed, ['cobblestone@2,63,0'])
    assert.equal(equips, 1)
    assert.equal(walkingSneak, 0)
    assert.equal(sneak, 18 + delay)
    assert.ok(result.ticks <= 66 + delay)
  })

  test(reason + ' cannot preserve a placement across replacement', async t => {
    const r = await course(t, 'placeBlock')
    const calls = pause(r.bot, 'placeBlock')
    await start(r, calls)
    invalidateBridge(r, reason)
    assert.equal(r.bot.pathfinder.isBuilding(), true)
    r.bot.entity.position.set(0.5, 64, 0.5)
    r.bot.entity.velocity.set(0, 0, 0)
    r.bot.pathfinder.setGoal(destination())
    await r.sim.settle(10)
    assert.equal(calls.length, 1)
    r.bot.setControlState('sneak', true)
    calls[0].resolve()
    await flush()
    assert.equal(r.bot.controlState.sneak, true)
    r.bot.setControlState('sneak', false)
    await r.sim.run(() => calls.length === 2, 60)
    assert.equal(calls.length, 2)
    assert.equal(r.bot.controlState.sneak, true)
    assert.equal(r.bot.pathfinder.isBuilding(), true)
    calls[1].resolve()
    await flush()
    assert.equal(r.bot.controlState.sneak, false)
  })
}

test('placement leaves independently held sneak alone', async t => {
  const r = await course(t, 'placeBlock')
  const { bot } = r
  bot.pathfinder.LOSWhenPlacingBlocks = false
  const equips = pause(bot, 'equip')
  const calls = pause(bot, 'placeBlock')
  await start(r, equips)
  bot.setControlState('sneak', true)
  equips[0].resolve()
  await flush()
  invalidateBridge(r, 'chunk_loaded')
  calls[0].resolve()
  await flush()
  assert.equal(bot.controlState.sneak, true)
  assert.equal(bot.pathfinder.isBuilding(), false)
})

test('movement replacement retires a terrain-retained placement before rejection', async t => {
  const r = await course(t, 'placeBlock')
  const { bot, sim } = r
  const calls = pause(bot, 'placeBlock')
  await start(r, calls)
  invalidateBridge(r, 'chunk_loaded')
  bot.pathfinder.setMovements(new Movements(bot))
  assert.equal(bot.pathfinder.isBuilding(), false)
  bot.setControlState('sneak', true)
  const before = sim.events.length
  calls[0].reject()
  await flush()
  assert.equal(sim.events.length, before)
  assert.equal(bot.controlState.sneak, true)
})

test('terrain reset during edge approach releases back and sneak only', async t => {
  const r = await course(t, 'placeBlock')
  const { bot, sim } = r
  bot.pathfinder.setGoal(destination())
  await sim.run(() => bot.controlState.back, 100)
  assert.ok(bot.controlState.back && bot.controlState.sneak)
  bot.setControlState('left', true)
  invalidateBridge(r, 'block_updated')
  assert.equal(bot.controlState.back, false)
  assert.equal(bot.controlState.sneak, false)
  assert.equal(bot.controlState.left, true)
})

for (const [edit, method] of [['dig', 'equip'], ['placeBlock', 'equip'], ['placeBlock', 'placeBlock']]) {
  const reason = method === 'equip' ? 'equip_timeout' : 'place_timeout'
  const label = edit + ' waiting for ' + method
  test(label + ' ends Navigator without manual escalation', async t => {
    const { bot, sim, nav, log } = await navCourse(t, edit === 'dig', candidate)
    const calls = pause(bot, method)
    const stops = []
    bot.on('path_stop', why => stops.push(why))
    const walk = nav.goto(destination(), { startAtDig: true })
    assert.ok((await sim.run(() => calls.length, 100)).ok)
    await sim.settle(119)
    assert.deepEqual(stops, [])
    await sim.settle(1)
    assert.deepEqual(stops, [reason])
    const result = await walk
    assert.equal(result.ok, false)
    assert.equal(result.err, 'goal changed')
    assert.equal(nav.reach.stats.byLevel.manual, 0)
    assert.equal(bot.pathfinder.goal, null)
    assert.equal(calls.length, 1)
    assert.deepEqual(log, { dug: [], placed: [] })
  })

  test(label + ' does not expire a replacement walk', async t => {
    const r = await course(t, edit)
    const { bot, sim } = r
    const calls = pause(bot, method)
    const stops = []
    bot.on('path_stop', reason => stops.push(reason))
    await start(r, calls)
    await sim.settle(115)
    const walk = new goals.GoalBlock(-2, 64, 0)
    assert.ok((await sim.goto(walk, { maxTicks: 60 })).ok)
    assert.ok(walk.isEnd(sim.cell()))
    assert.deepEqual(stops, [])
    assert.equal(calls.length, 1)
  })

  for (const outcome of ['resolve', 'reject']) test(label + ' fails raw goto and protects a walk across late ' + outcome, async t => {
    const r = await course(t, edit)
    const { bot, sim } = r
    const pf = bot.pathfinder
    const equip = bot.equip
    let selections = 0
    bot.equip = (...args) => { selections++; return equip(...args) }
    const calls = pause(bot, method)
    const edits = method === 'equip' ? pause(bot, edit) : calls
    const stops = []
    bot.on('path_stop', (why, goal) => stops.push([why, goal]))
    const goal = destination()
    const failed = assert.rejects(pf.goto(goal), { name: 'PathStopped' })
    assert.ok((await sim.run(() => calls.length, 100)).ok)
    if (method === 'placeBlock') invalidateBridge(r, 'block_updated')
    await sim.settle(119)
    assert.deepEqual(stops, [])
    await sim.settle(1)
    assert.deepEqual(stops, [[reason, goal]])
    await failed
    assert.equal(pf.goal, null)
    assert.ok(!pf.isMoving() && !pf.isBuilding() && !pf.isMining())
    assert.ok(!bot.controlState.sneak && !bot.controlState.back)
    assert.equal(sim.reached, false)

    // A new edit cannot bypass the expired but still outstanding operation.
    bot.entity.position.set(0.5, 64, 0.5)
    bot.entity.velocity.set(0, 0, 0)
    const blocked = destination()
    pf.setGoal(blocked)
    assert.ok((await sim.run(() => stops.length === 2, 40)).ok)
    assert.deepEqual(stops[1], [reason, blocked])
    assert.equal(calls.length, 1)
    assert.equal(selections, method === 'equip' ? 0 : 1)
    const walk = new goals.GoalBlock(-2, 64, 0)
    pf.setGoal(walk)
    await sim.settle(2)
    assert.equal(pf.goal, walk)
    bot.setControlState('sneak', true)
    calls[0][outcome]()
    await flush()
    assert.equal(bot.controlState.sneak, true)
    assert.equal(pf.goal, walk)
    assert.equal(edits.length, method === 'equip' ? 0 : 1)
    bot.setControlState('sneak', false)
    assert.ok((await sim.run(() => sim.reached, 60)).ok)
    assert.ok(walk.isEnd(sim.cell()))
    await start(r, calls)
    assert.equal(calls.length, 2)
    calls[1].resolve()
    await flush()
    if (method === 'equip') {
      assert.equal(edits.length, 1)
      edits[0].resolve()
    }
  })
}

async function pluginBridge(t, plugin = candidate, wrapped = true) {
  const r = await course(t, 'placeBlock', plugin)
  const { bot, sim } = r
  const writes = []
  const swings = []
  const aims = []
  const equips = []
  const equip = bot.equip
  bot.equip = (...args) => { equips.push(args[0]); return equip(...args) }
  bot._client = { write: (name, packet) => writes.push([name, packet]) }
  bot.swingArm = (...args) => swings.push(args)
  installPlacement(bot, wrapped)
  const look = bot.lookAt
  bot.lookAt = (point, force) => {
    if (!point.equals(new Vec3(2, 63.5, 0.5))) return look(point, force)
    assert.equal(force, wrapped ? true : undefined)
    return new Promise((resolve, reject) => {
      aims.push({ point, force, resolve: () => resolve(look(point, force)), reject: () => reject(new Error('aim failed')) })
    })
  }
  function confirm() {
    const pos = new Vec3(2, 63, 0)
    const old = sim.set(2, 63, 0, 'cobblestone')
    const block = bot.blockAt(pos)
    bot.emit('blockUpdate', old, block)
    bot.emit('blockUpdate:' + pos, old, block)
  }
  return Object.assign(r, { aims, writes, swings, equips, confirm })
}

for (const plugin of [require('mineflayer-pathfinder').pathfinder, candidate]) {
  const guarded = plugin === candidate
  test((guarded ? 'candidate' : 'stock') + ' suspended forced aim at the 120-tick deadline', async t => {
    const r = await pluginBridge(t, plugin)
    const { bot, sim, aims, writes, swings, confirm } = r
    const stops = []
    bot.on('path_stop', reason => stops.push(reason))
    await start(r, aims)
    await sim.settle(120)
    assert.deepEqual(stops, guarded ? ['place_timeout'] : [])
    assert.equal(aims.length, 1)
    assert.deepEqual(writes, [])
    bot.pathfinder.setGoal(null)
    aims[0].resolve()
    await flush()
    assert.deepEqual(writes.map(([name]) => name), guarded ? [] : ['block_place'])
    assert.deepEqual(swings, guarded ? [] : [['right', undefined]])
    if (!guarded) {
      confirm()
      await flush()
    }
  })
}

for (const reason of ['timeout', 'replacement', 'movements', 'block_updated', 'chunk_loaded']) {
  for (const outcome of ['resolve', 'reject']) test('Mineflayer suspended aim after ' + reason + ', late ' + outcome, async t => {
    const r = await pluginBridge(t)
    const { bot, sim, aims, writes, swings } = r
    const pf = bot.pathfinder
    await start(r, aims)
    const walk = new goals.GoalBlock(-2, 64, 0)
    if (reason === 'timeout') {
      bot.once('path_stop', why => {
        assert.equal(why, 'place_timeout')
        pf.setGoal(walk)
        bot.setControlState('sneak', true)
      })
      await sim.settle(119)
      assert.ok(pf.isBuilding())
      await sim.settle(1)
      assert.equal(pf.goal, walk)
      assert.ok(bot.controlState.sneak)
    } else {
      if (reason === 'replacement') pf.setGoal(walk)
      else if (reason === 'movements') pf.setMovements(pf.movements)
      else invalidateBridge(r, reason)
      assert.ok(!pf.isBuilding())
      assert.ok(!bot.controlState.back && !bot.controlState.sneak)
      bot.setControlState('sneak', true)
    }
    const goal = pf.goal
    aims[0][outcome]()
    await flush()
    assert.deepEqual(writes, [])
    assert.deepEqual(swings, [])
    assert.equal(pf.goal, goal)
    assert.ok(bot.controlState.sneak)
    bot.setControlState('sneak', false)
    if (goal === walk) assert.ok((await sim.run(() => sim.reached, 60)).ok)
  })
}

for (const change of ['reject', 'empty', 'different', 'replaced stack', 'depleted']) {
  test('Mineflayer cancels current aim on ' + change, async t => {
    const r = await pluginBridge(t)
    const { bot, aims, writes, swings } = r
    await start(r, aims)
    if (change === 'empty') bot.heldItem = null
    if (change === 'different') bot.heldItem.type++
    if (change === 'replaced stack') bot.heldItem = { ...bot.heldItem }
    if (change === 'depleted') bot.heldItem.count = 0
    if (change === 'reject') aims[0].reject()
    else aims[0].resolve()
    await flush()
    assert.deepEqual(writes, [])
    assert.deepEqual(swings, [])
    assert.ok(!bot.pathfinder.isBuilding())
    assert.ok(!bot.controlState.sneak && !bot.controlState.back)
    assert.equal(r.sim.events.filter(e => e.ev === 'path_reset').at(-1).reason, 'place_error')
  })
}

test('Mineflayer unwrapped bridge matches stock aim, packet, confirmation and timing', async t => {
  const results = []
  for (const plugin of [require('mineflayer-pathfinder').pathfinder, candidate]) {
    const r = await pluginBridge(t, plugin, false)
    const { bot, sim, aims, swings, writes, confirm } = r
    let sneak = 0
    bot.on('physicsTick', () => { if (bot.controlState.sneak) sneak++ })
    bot.pathfinder.setGoal(destination())
    assert.ok((await sim.run(() => aims.length, 100)).ok)
    assert.deepEqual(writes, [])
    aims[0].resolve()
    await flush()
    assert.equal(aims.length, 1)
    assert.equal(aims[0].force, undefined)
    assert.deepEqual(swings, [['right', undefined]])
    assert.deepEqual(writes.map(([name]) => name), ['block_place'])
    await sim.settle(2)
    assert.ok(bot.controlState.sneak)
    confirm()
    await flush()
    assert.ok((await sim.run(() => sim.reached, 80)).ok)
    assert.equal(aims.length, 1)
    assert.ok(!bot.controlState.sneak && !bot.controlState.back)
    results.push({ writes, sneak, ticks: sim.ticks, cell: sim.cell() })
  }
  assert.deepEqual(results[1], results[0])
})

test('expired Mineflayer aim blocks another scaffold until settlement', async t => {
  const r = await pluginBridge(t)
  const { bot, sim, aims, equips, writes } = r
  const stops = []
  bot.on('path_stop', reason => stops.push(reason))
  await start(r, aims)
  await sim.settle(120)
  assert.deepEqual(stops, ['place_timeout'])
  bot.entity.position.set(0.5, 64, 0.5)
  bot.entity.velocity.set(0, 0, 0)
  bot.pathfinder.setGoal(destination())
  assert.ok((await sim.run(() => stops.length === 2, 60)).ok)
  assert.deepEqual(stops, ['place_timeout', 'place_timeout'])
  assert.equal(equips.length, 1)
  aims[0].resolve()
  await flush()
  assert.deepEqual(writes, [])
  await start(r, aims)
  assert.equal(equips.length, 2)
  aims[1].reject()
  await flush()
})

test('Mineflayer refusal after dispatch resets the current bridge and releases controls', async t => {
  const r = await pluginBridge(t)
  const { bot, sim, aims, writes } = r
  await start(r, aims)
  aims[0].resolve()
  await flush()
  assert.equal(writes.length, 1)
  const ref = bot.blockAt(new Vec3(1, 63, 0))
  const air = bot.blockAt(new Vec3(2, 63, 0))
  bot.emit('blockUpdate:' + ref.position, ref, ref)
  bot.emit('blockUpdate:' + air.position, air, air)
  await flush()
  assert.equal(sim.events.filter(e => e.ev === 'path_reset').at(-1).reason, 'place_error')
  assert.ok(!bot.pathfinder.isBuilding() && !bot.controlState.sneak && !bot.controlState.back)
  assert.equal(bot.listenerCount('blockUpdate:' + ref.position), 0)
  assert.equal(bot.listenerCount('blockUpdate:' + air.position), 0)
})

test('Mineflayer aim and confirmation share one deadline and reserve the hand through reply', async t => {
  const r = await pluginBridge(t)
  const { bot, sim, aims, equips, writes, confirm } = r
  const stops = []
  bot.on('path_stop', reason => stops.push(reason))
  await start(r, aims)
  await sim.settle(115)
  aims[0].resolve()
  await flush()
  assert.equal(writes.length, 1)
  invalidateBridge(r, 'chunk_loaded')
  await sim.settle(4)
  assert.deepEqual(stops, [])
  await sim.settle(1)
  assert.deepEqual(stops, ['place_timeout'])
  bot.entity.position.set(0.5, 64, 0.5)
  bot.entity.velocity.set(0, 0, 0)
  bot.pathfinder.setGoal(destination())
  assert.ok((await sim.run(() => stops.length === 2, 60)).ok)
  assert.deepEqual(stops, ['place_timeout', 'place_timeout'])
  assert.equal(equips.length, 1)
  assert.equal(writes.length, 1)
  confirm()
  await flush()
  sim.clear(2, 63, 0)
  await start(r, aims)
  assert.equal(equips.length, 2)
  aims[1].reject()
  await flush()
})

test('visible scaffold does not settle the placement or release the hand', async t => {
  const r = await course(t, 'placeBlock')
  const { bot, sim, log } = r
  const place = bot.placeBlock
  const stops = []
  bot.on('path_stop', reason => stops.push(reason))
  let equips = 0
  const equip = bot.equip
  bot.equip = (...args) => { equips++; return equip(...args) }
  let started
  bot.placeBlock = async (...args) => {
    started = sim.ticks
    await place(...args)
    await new Promise(() => {})
  }
  bot.pathfinder.setGoal(destination())
  assert.ok((await sim.run(() => log.placed.length, 100)).ok)
  assert.deepEqual(log.placed, ['cobblestone@2,63,0'])
  assert.ok(bot.pathfinder.isBuilding())
  await sim.settle(started + 120 - sim.ticks)
  assert.deepEqual(stops, ['place_timeout'])
  assert.equal(sim.reached, false)
  assert.ok((await sim.goto(destination(), { maxTicks: 80 })).ok)
  sim.clear(5, 63, 0)
  bot.pathfinder.setGoal(new goals.GoalBlock(0, 64, 0))
  assert.ok((await sim.run(() => stops.length === 2, 60)).ok)
  assert.deepEqual(stops, ['place_timeout', 'place_timeout'])
  assert.equal(equips, 1)
  assert.equal(log.placed.length, 1)
})
