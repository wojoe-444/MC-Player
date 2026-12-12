const test = require('node:test')
const assert = require('node:assert/strict')
const Move = require('mineflayer-pathfinder/lib/move')
const { rig, Vec3, goals, Movements } = require('./nav.helpers')

async function flat(t) {
  const r = await rig({}, s => s.fill(-5, 62, -5, 20, 63, 5, 'stone'))
  t.after(() => r.close())
  return r
}

const east = mv => mv.getNeighbors(new Move(0, 64, 0, 0, 0)).find(n => n.x === 1 && n.y === 64 && n.z === 0)

test('hazard costs track updates above, below and across an unloaded chunk boundary', async t => {
  const { bot, sim, nav } = await flat(t)
  const cost = () => nav.mvHandle.nearCost(15, 64, 0)
  const p = new Vec3(16, 65, 0)
  assert.equal(cost(), 0)
  bot.emit('blockUpdate', sim.set(16, 65, 0, 'lava'), bot.blockAt(p))
  assert.equal(cost(), 7)
  sim.bounds.x1 = 15
  bot.emit('chunkColumnUnload', new Vec3(16, 0, 0))
  assert.equal(cost(), 0)
  sim.bounds.x1 = 20
  bot.emit('chunkColumnLoad', new Vec3(16, 0, 0))
  assert.equal(cost(), 7)
  sim.clear(16, 65, 0)
  sim.set(15, 63, 0, 'farmland')
  bot.emit('respawn')
  assert.equal(cost(), 2)
  sim.set(15, 63, 0, 'stone')
  nav.mvHandle.clearCaches()
  assert.equal(cost(), 0)
})

test('entity collisions, temporary exclusions and physical blocks are live on every expansion', async t => {
  const { bot, sim, nav } = await flat(t)
  const mv = nav.mv
  const cost = east(mv).cost
  bot.entities[2] = { name: 'cow', position: new Vec3(1.5, 64, 0.5), width: 0.8, height: 1.4 }
  mv.updateCollisionIndex()
  assert.ok(east(mv).cost > cost)
  mv.clearCollisionIndex()
  assert.equal(east(mv).cost, cost)
  nav.pen.add(1, 64, 0, 150, 1)
  assert.equal(east(mv), undefined)
  nav.pen.tick()
  assert.equal(east(mv).cost, cost)
  sim.set(1, 64, 0, 'stone')
  assert.equal(east(mv), undefined)
  sim.clear(1, 64, 0)
  assert.equal(east(mv).cost, cost)
})

test('an update inside an exclusion callback invalidates reads and a throw releases the expansion', async t => {
  const { nav, bot, sim } = await flat(t)
  const { mv } = nav
  const p = new Vec3(1, 64, 0)
  mv.exclusionAreasStep.push(() => {
    assert.equal(mv.getBlock(p, 0, 0, 0).name, 'air')
    bot.emit('blockUpdate', sim.set(1, 64, 0, 'stone'), bot.blockAt(p))
    assert.equal(mv.getBlock(p, 0, 0, 0).name, 'stone')
    throw new Error('interrupted')
  })
  assert.throws(() => east(mv), /interrupted/)
  mv.exclusionAreasStep.pop()
  sim.clear(1, 64, 0)
  assert.equal(mv.getBlock(p, 0, 0, 0).name, 'air')
})

test('dig plans recheck protected attachments and never grant walking permission to dig', async t => {
  const { nav, sim, bot } = await flat(t)
  sim.give('iron_pickaxe')
  sim.fill(1, 64, 0, 1, 65, 0, 'stone')
  assert.equal(east(nav.mv), undefined)
  nav.enterDigMode()
  assert.equal(east(nav.mv).toBreak.length, 2)
  const p = new Vec3(2, 64, 0)
  const old = bot.blockAt(p)
  sim.ladder(2, 64, 64, 0, 'east')
  bot.emit('blockUpdate', old, bot.blockAt(p))
  assert.equal(east(nav.mv), undefined)
  bot.emit('blockUpdate', sim.set(2, 64, 0, 'air'), bot.blockAt(p))
  assert.equal(east(nav.mv).toBreak.length, 2)
  bot.emit('blockUpdate', sim.set(1, 64, 0, 'chest'), bot.blockAt(new Vec3(1, 64, 0)))
  assert.equal(east(nav.mv), undefined)
  nav.leaveDigMode()
  assert.equal(nav.mv.canDig, false)
  assert.equal(east(nav.mv), undefined)
})

test('detach retires idle dig listeners and only its own movement exclusions', async t => {
  const { nav, bot } = await flat(t)
  const mv = nav.mv
  const external = () => 0
  mv.exclusionAreasStep.push(external)
  const events = ['blockUpdate', 'chunkColumnLoad', 'chunkColumnUnload', 'respawn']
  const counts = () => events.map(e => bot.listenerCount(e))
  const before = counts()
  nav.enterDigMode()
  nav.leaveDigMode()
  nav.detach()
  assert.deepEqual(mv.exclusionAreasStep, [external])
  counts().forEach((n, i) => assert.ok(n < before[i], events[i]))
})

test('a new movement owner survives dig teardown and gets fresh walking rules on rescan', async t => {
  const { nav, bot } = await flat(t)
  const original = nav.mv
  nav.enterDigMode()
  const replacement = new Movements(bot)
  bot.pathfinder.setMovements(replacement)
  nav.applyMovements()
  nav.leaveDigMode()
  assert.equal(bot.pathfinder.movements, replacement)
  assert.equal(nav.mv, replacement)
  assert.equal(replacement.canDig, false)
  assert.equal(original.exclusionAreasStep.length, 0)
})

test('cancelling a dynamic walk leaves no planner goal or escalation', async t => {
  const { nav, bot } = await flat(t)
  let abort = false
  const goal = new goals.GoalFollow({ position: new Vec3(16, 64, 0) }, 2)
  const result = nav.goto(goal, { dynamic: true, isAborted: () => abort })
  assert.equal(bot.pathfinder.goal, goal)
  abort = true
  nav.tick()
  assert.equal((await result).err, 'aborted')
  assert.equal(bot.pathfinder.goal, null)
  assert.equal(nav.digDepth, 0)
})
