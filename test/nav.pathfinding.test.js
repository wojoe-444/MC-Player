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

test('distant blockUpdate keeps unrelated hazard costs warm while local updates and null updates invalidate', async t => {
  const { bot, sim, nav } = await flat(t)
  const cost = () => nav.mvHandle.nearCost(2, 64, 0)
  assert.equal(cost(), 0)
  let reads = 0
  const orig = bot.blockAt
  bot.blockAt = (...args) => { reads++; return orig(...args) }
  // Distant update (>1 block away): unrelated cost stays cached with zero extra reads
  bot.emit('blockUpdate', sim.set(18, 64, 0, 'wheat'), bot.blockAt(new Vec3(18, 64, 0)))
  reads = 0
  assert.equal(cost(), 0)
  assert.equal(reads, 0)
  // Adjacent hazard at (3, 65, 1) (diagonal, y+1): invalidates (2, 64, 0)
  bot.emit('blockUpdate', sim.set(3, 65, 1, 'lava'), bot.blockAt(new Vec3(3, 65, 1)))
  assert.equal(cost(), 3)
  // Floor update directly below (2, 63, 0): invalidates (2, 64, 0)
  bot.emit('blockUpdate', sim.set(2, 63, 0, 'farmland'), bot.blockAt(new Vec3(2, 63, 0)))
  assert.equal(cost(), 5)
  // Step-cost block at feet (2, 64, 0): invalidates (2, 64, 0)
  bot.emit('blockUpdate', sim.set(2, 64, 0, 'soul_sand'), bot.blockAt(new Vec3(2, 64, 0)))
  assert.equal(cost(), 8)
  // Null-position update falls back to full clear
  sim.set(3, 65, 1, 'air')
  sim.set(2, 63, 0, 'stone')
  sim.set(2, 64, 0, 'air')
  bot.emit('blockUpdate', null, null)
  assert.equal(cost(), 0)
})

test('mid-search updates between partial bursts invalidate dig safety, trapdoors and live tool costs', async t => {
  const { bot, sim, nav } = await flat(t)
  sim.give('cobblestone', 16)
  sim.fill(1, 64, -2, 10, 66, 2, 'stone')
  sim.clear(1, 64, 0)
  sim.clear(1, 65, 0)
  sim.set(0, 65, 0, 'oak_trapdoor', { facing: 'east', half: 'bottom', open: true, powered: false, waterlogged: false })
  nav.enterDigMode()
  const mv = nav.mv
  const observed = { safeBefore: null, safeAfter: null, costBefore: null, costAfter: null, trapBefore: null, trapAfter: null }
  let burst = 0
  const probe = () => {
    if (burst === 1 && observed.safeBefore === null) {
      observed.safeBefore = mv.safeToBreak(mv.getBlock(new Vec3(2, 64, 0), 0, 0, 0))
      observed.costBefore = mv.safeOrBreak(mv.getBlock(new Vec3(2, 64, 1), 0, 0, 0), [])
      observed.trapBefore = !!mv.getBlock(new Vec3(0, 65, 0), 0, 0, 0).climbable
    } else if (burst === 2 && observed.safeAfter === null) {
      observed.safeAfter = mv.safeToBreak(mv.getBlock(new Vec3(2, 64, 0), 0, 0, 0))
      observed.costAfter = mv.safeOrBreak(mv.getBlock(new Vec3(2, 64, 1), 0, 0, 0), [])
      observed.trapAfter = !!mv.getBlock(new Vec3(0, 65, 0), 0, 0, 0).climbable
    }
    return 0
  }
  mv.exclusionAreasStep.push(probe)
  t.after(() => { const i = mv.exclusionAreasStep.indexOf(probe); if (i >= 0) mv.exclusionAreasStep.splice(i, 1) })
  const gen = bot.pathfinder.getPathFromTo(mv, bot.entity.position, new goals.GoalBlock(12, 64, 0), { timeout: 4000, tickTimeout: 0.05 })
  burst = 1
  const first = gen.next()
  assert.equal(first.value.result.status, 'partial')
  assert.equal(observed.safeBefore, true)
  assert.equal(observed.trapBefore, false)
  // Between partial bursts: attach ladder to (2,64,0), place ladder under open trapdoor (0,65,0), and grant iron pickaxe
  const oldWall = bot.blockAt(new Vec3(3, 64, 0))
  sim.ladder(3, 64, 64, 0, 'east')
  bot.emit('blockUpdate', oldWall, bot.blockAt(new Vec3(3, 64, 0)))
  const oldUnder = bot.blockAt(new Vec3(0, 64, 0))
  sim.ladder(0, 64, 64, 0, 'east')
  bot.emit('blockUpdate', oldUnder, bot.blockAt(new Vec3(0, 64, 0)))
  sim.give('iron_pickaxe')
  burst = 2
  first.value.astarContext.compute()
  assert.equal(observed.safeAfter, false)
  assert.equal(observed.trapAfter, true)
  assert.ok(observed.costAfter < observed.costBefore, `expected pickaxe cost ${observed.costAfter} < bare-hand cost ${observed.costBefore}`)
  gen.return()
})

test('getMoveJumpUp never leaks mutated blockC.height and external break exclusions stay live', async t => {
  const { bot, sim, nav } = await flat(t)
  sim.give('cobblestone', 16)
  nav.enterDigMode()
  const mv = nav.mv
  let dynamicBlock = false
  const externalBreak = () => (dynamicBlock ? 500 : 0)
  mv.exclusionAreasBreak.push(externalBreak)
  t.after(() => { const i = mv.exclusionAreasBreak.indexOf(externalBreak); if (i >= 0) mv.exclusionAreasBreak.splice(i, 1) })
  sim.fill(1, 64, 1, 1, 65, 1, 'stone')
  let checked = false
  const probe = () => {
    if (checked) return 0
    checked = true
    const node = new Move(0, 64, 0, 16, 0)
    const n1 = []
    mv.getMoveJumpUp(node, { x: 1, z: 0 }, n1)
    const n2 = []
    mv.getMoveJumpUp(node, { x: 1, z: 0 }, n2)
    assert.equal(n1.length, 1)
    assert.equal(n2.length, 1)
    assert.equal(mv.getBlock(new Vec3(1, 64, 0), 0, 0, 0).height, 64)
    const stone = mv.getBlock(new Vec3(1, 64, 1), 0, 0, 0)
    assert.equal(mv.safeToBreak(stone), true)
    dynamicBlock = true
    assert.equal(mv.safeToBreak(stone), false)
    return 0
  }
  mv.exclusionAreasStep.push(probe)
  t.after(() => { const i = mv.exclusionAreasStep.indexOf(probe); if (i >= 0) mv.exclusionAreasStep.splice(i, 1) })
  const gen = bot.pathfinder.getPathFromTo(mv, bot.entity.position, new goals.GoalBlock(5, 64, 0), { timeout: 4000, tickTimeout: 0.05 })
  gen.next()
  assert.equal(checked, true)
  gen.return()
})

test('detach restores bot.pathfinder.getPathFromTo once all configured movements detach', async t => {
  const { Navigator } = require('../brain/nav/navigator')
  const sim = require('./nav.helpers').makeSim()
  t.after(() => sim.dispose())
  const origGetPathFromTo = sim.bot.pathfinder.getPathFromTo
  const nav = new Navigator({ bot: sim.bot, goals, config: { escalate: true } })
  nav.attach()
  assert.notEqual(sim.bot.pathfinder.getPathFromTo, origGetPathFromTo)
  nav.enterDigMode()
  nav.leaveDigMode()
  // Still attached (normal mv + idle _dig mv), so wrapper remains active
  assert.notEqual(sim.bot.pathfinder.getPathFromTo, origGetPathFromTo)
  nav.detach()
  assert.equal(sim.bot.pathfinder.getPathFromTo, origGetPathFromTo)
})

test('resuming interleaved searches sees lava added while the search was inactive', t => {
  const { Navigator } = require('../brain/nav/navigator')
  const sim = require('./nav.helpers').makeSim()
  t.after(() => sim.dispose())
  const { bot } = sim
  const p = new Vec3(1, 64, 0)
  sim.set(1, 64, 0, 'stone')
  bot.pathfinder.getPathFromTo = function* (mv) {
    for (let i = 0; i < 2; i++) {
      const block = mv.getBlock(p, 0, 0, 0)
      yield { result: { status: 'partial' }, name: block.name, allowed: mv.safeToBreak(block) }
    }
  }
  const nav = new Navigator({ bot, goals, config: { escalate: true } })
  nav.attach()
  t.after(() => nav.detach())
  nav.enterDigMode()
  const start = () => bot.pathfinder.getPathFromTo(nav.mv, bot.entity.position)
  const a = start(), b = start()
  assert.equal(b.next().value.allowed, true)
  a.next()
  const lava = new Vec3(1, 65, 0)
  bot.emit('blockUpdate', sim.set(1, 65, 0, 'lava'), bot.blockAt(lava))
  assert.equal(b.next().value.allowed, false)
})
