'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const { rig, goals } = require('./nav.helpers')
const makeSkills = require('../brain/autopilot/skills')

// Real production skills, navigator, pathfinder, prismarine-block and player physics.
// Measures actual walks, distances, reversals, timeouts, yield and protection invariants.
function buildOak(s, x, z, h = 5) {
  const top = 64 + h - 1
  s.fill(x, 64, z, x, top, z, 'oak_log')
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (let y = top - 1; y <= top; y++) {
    if (dx === 0 && dz === 0) continue
    s.set(x + dx, y, z + dz, 'oak_leaves')
  }
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
    if (s.blockName(x + dx, top + 1, z + dz) === 'air') s.set(x + dx, top + 1, z + dz, 'oak_leaves')
  }
}

async function setup(t, { pos = [0.5, 64, 0.5], build = () => {}, homeBox = null, noDig = null, wide = false } = {}) {
  const r = await rig({ pos, bounds: wide ? { x0: -110, x1: 24, y0: 36, y1: 80, z0: -24, z1: 24 } : { x0: -20, x1: 24, y0: 36, y1: 80, z0: -20, z1: 20 } }, s => {
    s.floor(wide ? -108 : -18, wide ? -22 : -18, 22, wide ? 22 : 18, 63, 'grass_block')
    build(s)
  })
  const { sim, bot, nav } = r
  t.after(() => r.close())
  const startWall = Date.now()
  t.mock.method(Date, 'now', () => startWall + sim.now())
  bot.clickWindow = async () => {}
  bot.inventory.emptySlotCount = () => 20

  let nextDropId = 100
  const drops = []
  const dug = []
  const placed = []

  function spawnDrop(x, y, z, itemName) {
    const id = nextDropId++
    const e = { id, name: 'item', position: new Vec3(x, y, z), vy: 0, isValid: true, itemName }
    bot.entities[id] = e
    drops.push(e)
    return e
  }

  bot.dig = async (block) => {
    await new Promise(resolve => {
      let left = 8
      const fn = () => { if (--left <= 0) { bot.off('physicsTick', fn); resolve() } }
      bot.on('physicsTick', fn)
    })
    const p = block.position
    dug.push({ tick: sim.ticks, name: block.name, pos: [p.x, p.y, p.z] })
    sim.clear(p.x, p.y, p.z)
    if (/_log$/.test(block.name)) spawnDrop(p.x + 0.5, p.y + 0.25, p.z + 0.5, block.name)
  }

  bot.placeBlock = async (ref, face) => {
    const p = ref.position.plus(face)
    const held = bot.heldItem ? bot.heldItem.name : 'air'
    bot.heldItem.count--
    sim.set(p.x, p.y, p.z, held)
    placed.push({ name: held, pos: [p.x, p.y, p.z] })
  }

  const walks = []
  const logs = []
  const handle = {
    nav, reach: nav.reach,
    async goto(g, opts) {
      const t0 = sim.ticks
      const res = await nav.goto(g, opts)
      walks.push({
        pickup: !!opts.pickupSignal,
        target: g.pos ? [g.pos.x, g.pos.y, g.pos.z] : [g.x, g.y, g.z],
        ok: res.ok,
        err: res.err,
        start: t0,
        escalate: opts.escalate
      })
      return res
    }
  }
  const api = { nav: handle, say() {}, log(tag, msg) { logs.push({ tag, msg, tick: sim.ticks }) } }
  const S = makeSkills({ bot, api, log: api.log })
  bot._lastResyncAt = Infinity // simulated inventory is always up to date
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
  S.ctx = {
    checkpoint() {},
    sleep(ms) {
      return new Promise(resolve => {
        const end = Date.now() + ms
        const tick = () => { if (Date.now() >= end) { bot.off('physicsTick', tick); resolve() } }
        bot.on('physicsTick', tick)
      })
    }
  }
  if (homeBox) {
    S.isEstablished = (block) => {
      if (!block || !block.position) return false
      const p = block.position
      return p.x >= homeBox.x0 && p.x <= homeBox.x1 && p.y >= homeBox.y0 && p.y <= homeBox.y1 && p.z >= homeBox.z0 && p.z <= homeBox.z1 && block.boundingBox === 'block'
    }
  }
  if (noDig) {
    S.noDigAt = (p) => noDig(p)
  }

  async function run(fn, maxTicks = 4000) {
    let done = false, val, err
    let distXZ = 0, reversals = 0
    let prevPos = sim.at().clone(), prevDir = null
    const path = new Map()
    fn().then(v => { val = v }, e => { err = e }).finally(() => { done = true })
    await sim.run(() => {
      for (const d of drops) {
        if (!d.isValid) continue
        const below = bot.blockAt(d.position.offset(0, -0.1, 0))
        if (!below || below.boundingBox === 'empty') {
          d.vy = Math.max(-0.8, d.vy - 0.04)
          d.position.y = Math.max(64, d.position.y + d.vy)
        } else {
          d.vy = 0
        }
        if (sim.at().distanceTo(d.position) < 1.6) {
          d.isValid = false
          bot.emit('playerCollect', bot.entity, d)
          sim.give(d.itemName, 1)
          delete bot.entities[d.id]
        }
      }
      const cur = sim.at()

      const dx = cur.x - prevPos.x, dz = cur.z - prevPos.z
      const step = Math.hypot(dx, dz)
      distXZ += step
      path.set(sim.ticks, distXZ)
      if (step > 0.05) {
        const ux = dx / step, uz = dz / step
        if (prevDir && ux * prevDir[0] + uz * prevDir[1] < -0.5) reversals++
        prevDir = [ux, uz]
      }
      prevPos = cur.clone()
      return done
    }, maxTicks)
    assert.ok(done, 'action did not finish within virtual tick budget')
    if (err) throw err
    return { val, distXZ, reversals, path }
  }

  return { ...r, api, S, walks, dug, placed, logs, drops, spawnDrop, run }
}

test('chopTree skips established protected tree near home without walks, timeouts or leaf digs, and fells unprotected trees cleanly', async t => {
  const homeBox = { x0: -3, x1: 9, y0: 62, y1: 70, z0: -5, z1: 9 }
  const { S, sim, walks, dug, logs, nav, bot, run } = await setup(t, {
    pos: [6.5, 64, 4.5],
    homeBox,
    build: s => {
      buildOak(s, 9, 2, 5)    // inside homeBox: protected
      buildOak(s, 11, -6, 6)  // outside homeBox: harvestable
      buildOak(s, 5, -11, 5)  // outside homeBox: harvestable
    }
  })
  sim.give('stone_axe', 1)

  const { val: got, reversals } = await run(() => S.chopTree(10, { ms: 120000, escalate: false }))
  assert.equal(got, 11, 'should fell both unprotected trees (6 + 5 logs)')
  assert.equal(S.count('oak_log'), 11, 'all 11 felled logs collected')
  assert.equal(reversals, 0, 'no direction reversals')

  // Protected tree (9, 64..68, 2) must stand untouched with zero walks or refusal spam
  for (let y = 64; y <= 68; y++) assert.equal(sim.blockName(9, y, 2), 'oak_log', `protected log at 9,${y},2 stands`)
  assert.equal(walks.filter(w => w.target[0] === 9 && w.target[2] === 2).length, 0, 'no walk toward protected tree')
  assert.equal(logs.filter(l => l.tag === 'KNOWN').length, 0, 'no KNOWN refusal spam')
  assert.equal(dug.filter(d => d.pos[0] === 9 && d.pos[2] === 2).length, 0, 'no dig on protected tree')
  assert.equal(nav.current, null)
  assert.equal(bot.pathfinder.goal, null)
})

test('chopTree with only established trees in sight returns immediately with zero walks and no timeouts', async t => {
  const homeBox = { x0: -3, x1: 9, y0: 62, y1: 70, z0: -5, z1: 9 }
  const { S, walks, logs, sim, run } = await setup(t, {
    pos: [6.5, 64, 4.5],
    homeBox,
    build: s => buildOak(s, 9, 2, 5)
  })
  const { val: got } = await run(() => S.chopTree(6, { ms: 60000, escalate: false }))
  assert.equal(got, 0)
  assert.equal(S.chopWhy, 'no unprotected tree in sight')
  assert.deepEqual(walks, [])
  assert.equal(logs.filter(l => l.tag === 'KNOWN').length, 0)
  assert.equal(sim.events.filter(e => e.ev === 'path_update' && e.status === 'timeout').length, 0)
})

test('chopTree respects no-dig zones and skips trees whose trunk base is protected', async t => {
  const homeBox = { x0: 4, x1: 10, y0: 62, y1: 65, z0: -2, z1: 4 }
  const { S, sim, walks, dug, run } = await setup(t, {
    pos: [2.5, 64, 1.5],
    homeBox,
    noDig: p => Math.hypot(p.x - (-6), p.z - 0) <= 3,
    build: s => {
      buildOak(s, 7, 1, 5)  // trunk base (y=64..65) inside homeBox, top (y=66..68) outside
      buildOak(s, -6, 0, 5) // inside noDig circle
    }
  })
  const { val: got } = await run(() => S.chopTree(6, { ms: 60000, escalate: false }))
  assert.equal(got, 0)
  assert.deepEqual(walks, [])
  assert.deepEqual(dug, [])
  for (let y = 64; y <= 68; y++) {
    assert.equal(sim.blockName(7, y, 1), 'oak_log', 'straddling protected trunk intact')
    assert.equal(sim.blockName(-6, y, 0), 'oak_log', 'no-dig trunk intact')
  }
})

test('S.mine refuses protected targets before walking or clearing leaves, while control digs unprotected targets', async t => {
  const homeBox = { x0: 7, x1: 12, y0: 62, y1: 70, z0: -2, z1: 2 }
  const { S, sim, walks, dug, run } = await setup(t, {
    pos: [0.5, 64, 0.5],
    homeBox,
    build: s => {
      s.set(10, 64, 0, 'oak_log')
      s.set(9, 64, 0, 'oak_leaves')
      s.set(-4, 64, 0, 'oak_log')
    }
  })
  const prot = S.block(new Vec3(10, 64, 0))
  const { val: okProt } = await run(() => S.mine(prot, { dig: false, escalate: false }))
  assert.equal(okProt, false)
  assert.deepEqual(walks, [], 'no walk to protected block')
  assert.deepEqual(dug, [], 'no dig near protected block')

  const free = S.block(new Vec3(-4, 64, 0))
  const { val: okFree } = await run(() => S.mine(free, { dig: false, pick: false, escalate: false }))
  assert.equal(okFree, true)
  assert.equal(sim.blockName(-4, 64, 0), 'air')
})

test('force does not bypass project or no-dig rules and a site allowance still works', async t => {
  const { S, walks, dug, run } = await setup(t, { build: s => s.set(8, 64, 0, 'oak_log') })
  const b = S.block(new Vec3(8, 64, 0))
  const zone = { noDig: [{ x: 8, z: 0, r: 2 }] }
  S.zone = () => zone
  const mine = () => S.mine(b, { dig: false, escalate: false, force: true, pick: false })
  assert.equal((await run(mine)).val, false)
  zone.allow = [{ x0: 8, x1: 8, y0: 64, y1: 64, z0: 0, z1: 0, blocks: '^oak_log$' }]
  S.inProjectField = () => true
  assert.equal((await run(mine)).val, false)
  assert.deepEqual(walks, [])
  assert.deepEqual(dug, [])
  S.inProjectField = () => false
  assert.equal((await run(mine)).val, true)
  assert.equal(dug.length, 1)
})

test('a new protection after walking still prevents the cut', async t => {
  const { S, walks, dug, run } = await setup(t, { build: s => s.set(8, 64, 0, 'oak_log') })
  S.isEstablished = () => walks.length > 0
  const b = S.block(new Vec3(8, 64, 0))
  assert.equal((await run(() => S.mine(b, { dig: false, escalate: false }))).val, false)
  assert.ok(walks.length > 0)
  assert.deepEqual(dug, [])
})

test('S.approach does not spam digs on established blocking leaves or repeat stationary failed walks, and finds open sightlines when available', async t => {
  // Case 1: completely boxed target behind established leaves (no clear sightline anywhere)
  const r1 = await setup(t, {
    pos: [0.5, 64, 0.5],
    build: s => {
      s.fill(3, 64, -1, 5, 66, 1, 'oak_leaves')
      s.set(4, 65, 0, 'oak_log')
    }
  })
  r1.S.isEstablished = b => b && b.name === 'oak_leaves'
  const target1 = r1.S.block(new Vec3(4, 65, 0))
  const out1 = await r1.run(() => r1.S.approach(target1, { dig: false, escalate: false }))
  assert.equal(out1.val, false)
  assert.equal(r1.logs.filter(l => l.tag === 'KNOWN').length, 0)
  assert.equal(r1.dug.length, 0, 'established blocking leaves are never dug')
  assert.ok(r1.walks.length <= 2, `expected at most two walks including the initial reposition, got ${r1.walks.length}`)
  assert.equal(r1.S.banned('b4,65,0'), true)

  // Case 2 (control): one established leaf blocks the direct ray, but stepping aside gives a clear view
  const r2 = await setup(t, {
    pos: [0.5, 64, 0.5],
    build: s => {
      s.set(4, 65, 0, 'oak_log')
      s.set(2, 65, 0, 'oak_leaves')
    }
  })
  r2.S.isEstablished = b => b && b.name === 'oak_leaves'
  const target2 = r2.S.block(new Vec3(4, 65, 0))
  const out2 = await r2.run(() => r2.S.approach(target2, { dig: false, escalate: false }))
  assert.equal(out2.val, true, 'walks around established leaf to a clear sightline')
  assert.equal(r2.dug.length, 0, 'established leaf remains untouched')
})

test('chopTree fells multi-tree grove without mid-tree pickup reversals, collects all drops, leaves no floating logs, and replants', async t => {
  const { S, sim, walks, dug, placed, spawnDrop, run } = await setup(t, {
    pos: [0.5, 64, 0.5],
    build: s => {
      buildOak(s, 9, 2, 5)
      buildOak(s, 11, -6, 6)
    }
  })
  sim.give('oak_sapling', 2)
  // A stray sapling at the canopy edge can pull a pickup away from the trunk.
  spawnDrop(10.5, 64.25, -0.5, 'oak_sapling')

  const { val: got, distXZ, path } = await run(() => S.chopTree(7, { ms: 150000, escalate: false, digTerrain: false }))
  assert.equal(got, 11, 'both whole trees felled (5 + 6 logs)')
  assert.equal(S.count('oak_log'), 11, 'all 11 logs collected into inventory')
  // Count every physics tick between the first and last cuts, including slow turns.
  const trunks = [9, 11].map(x => dug.filter(d => d.name === 'oak_log' && d.pos[0] === x))
  const midTree = trunks.map(cuts => path.get(cuts.at(-1).tick) - path.get(cuts[0].tick))
  t.diagnostic(JSON.stringify({ distXZ, midTree, walks: walks.length, logs: S.count('oak_log') }))
  for (const cuts of trunks) {
    assert.ok(!walks.some(w => w.pickup && w.start >= cuts[0].tick && w.start < cuts.at(-1).tick), 'no pickup during a cut')
  }
  assert.ok(midTree.every(d => d < 0.1), 'stood still during both cuts')
  assert.ok(distXZ < 20, 'kept the whole route under 20 blocks including pickup')
  assert.ok(walks.every(w => w.escalate === false))
  assert.equal(S.count('oak_sapling'), 1, 'collected the stray drop too')
  // Verify zero leftover or floating logs on both trees
  for (let y = 64; y <= 68; y++) assert.notEqual(sim.blockName(9, y, 2), 'oak_log')
  for (let y = 64; y <= 69; y++) assert.notEqual(sim.blockName(11, y, -6), 'oak_log')
  // Verify no failed noPath walks on upper trunk logs (y=68/69)
  assert.equal(walks.filter(w => !w.ok && w.err === 'no path').length, 0, 'no noPath on upper logs: ' + JSON.stringify(walks))
  // Verify replanting worked
  assert.deepEqual(placed.map(p => p.pos), [[9, 64, 2], [11, 64, -6]])
  assert.ok(placed.every(p => p.name === 'oak_sapling'))
})

test('a failed close walk still permits a normal approach and full pickup', async t => {
  const { S, run, walks } = await setup(t, { build: s => buildOak(s, 9, 2) })
  let attempts = 0
  S.gotoNear = async (base, radius, opts) => {
    attempts++
    assert.equal(radius, 1)
    assert.equal(opts.escalate, false)
    assert.equal(opts.dig, false)
    return { ok: false, err: 'no path' }
  }
  const { val } = await run(() => S.chopTree(4, { escalate: false }))
  assert.equal(attempts, 1)
  assert.equal(val, 5)
  assert.equal(S.count('oak_log'), 5)
  assert.ok(walks.length && walks.every(w => w.escalate === false))
})

test('plain S.goto still climbs a staircase to a higher surface goal', async t => {
  const r2 = await setup(t, {
    pos: [0.5, 58, 0.5],
    build: s => {
      s.fill(-2, 57, -2, 16, 62, 2, 'stone')
      // clear a walkable 1-wide staircase rising from (0,58,0) to (6,64,0)
      for (let step = 0; step <= 6; step++) {
        for (let y = 58 + step; y <= 63 + step; y++) s.clear(step, y, 0)
        s.set(step, 57 + step, 0, 'stone')
      }
      s.clear(6, 63, 0); s.set(6, 63, 0, 'grass_block')
    }
  })
  const out2 = await r2.run(() => r2.S.goto(new goals.GoalNear(10, 64, 0, 2), { dig: false, ms: 30000, escalate: false }))
  assert.equal(out2.val.ok, true, 'reachable staircase still succeeds on plain S.goto')
  assert.ok(r2.sim.at().y >= 63.9 && r2.sim.at().x >= 8, 'reached surface goal via staircase')
})

test('expired stepDeadline throws StepTimeout before walking in chopTree', async t => {
  const { S, walks, run } = await setup(t, {
    pos: [0.5, 64, 0.5],
    build: s => buildOak(s, 9, 2, 5)
  })
  S.stepDeadline = Date.now() - 1
  await assert.rejects(() => run(() => S.chopTree(6, { ms: 60000, escalate: false })), { name: 'StepTimeout' })
  assert.deepEqual(walks, [])
})

test('wood-stock returns to work without revisiting a protected trunk on each refill', async t => {
  const fs = require('node:fs'), path = require('node:path')
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'wood-cycle-'))
  const prior = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  t.after(() => {
    if (prior === undefined) delete process.env.BOT_REGISTRY
    else process.env.BOT_REGISTRY = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const { S, sim, bot, api, walks, dug, run } = await setup(t, {
    build(s) {
      s.fill(-11, 64, 0, -11, 67, 0, 'oak_log')
      s.fill(6, 64, -2, 6, 69, 2, 'stone')
    }
  })
  api.statePath = f => path.join(dir, f)
  api.profile = { get: () => ({ role: 'assistant', steps: ['wood-stock', 'torches', 'tool-kit', 'eat'] }) }
  bot.time.timeOfDay = 6000
  for (const name of ['furnace', 'stone_sword', 'torch', 'bread', 'cobblestone', 'crafting_table', 'stick', 'ladder', 'oak_sapling']) sim.give(name, 32)
  for (let i = 0; i < 2; i++) Object.assign(sim.give('stone_pickaxe'), { maxDurability: 131, durabilityUsed: 0 })
  sim.give('stone_axe')
  sim.give('oak_log', 11)
  const G = require('../brain/autopilot/goals')(S, {}, api, api.log)
  t.after(() => G.dispose())
  G.state.home = [-6, 64, 0]
  G.state.grove = [[-11, 64, 0]]
  require('../brain/autopilot/plan')(G, S, {}, api, api.log)
  const { Recipe } = require('prismarine-recipe')(bot.registry)
  S.resyncInventory = async () => {}
  S.tableNear = () => ({ position: new Vec3(1, 64, 0) })
  bot.inventory.count = id => S.count(bot.registry.items[id].name)
  bot.recipesAll = id => Recipe.find(id, null)
  bot.recipesFor = id => bot.recipesAll(id).filter(r => r.delta.every(d => d.count >= 0 || bot.inventory.count(d.id) >= -d.count))
  bot.craft = async (recipe, times) => {
    assert.equal(recipe.result.id, bot.registry.itemsByName.oak_planks.id)
    assert.equal(recipe.result.count, 4)
    const logs = S.items().find(item => item.name === 'oak_log' && item.count >= times)
    logs.count -= times
    sim.give('oak_planks', times * 4)
  }
  const dig = bot.dig
  bot.dig = async b => {
    await dig(b)
    if (dug.length === 5) {
      const drop = Object.values(bot.entities).find(e => e.itemName === 'oak_log')
      drop.isValid = false
      delete bot.entities[drop.id]
    }
  }
  let total = 0
  for (let i = 0; i < 3; i++) {
    if (i === 2) sim.ticks += 31 * 60 * 20 // after the failed-tree cache expires
    sim.fill(15, 64, 0, 15, 67, 0, 'oak_log')
    const result = await run(async () => {
      const job = G.pick()
      assert.equal(job?.id, 'wood-stock')
      assert.ok(await job.run(), G.stepWhy)
      assert.ok((await S.goto(new goals.GoalNear(0, 64, 0, 0.6), { dig: false, escalate: false, ms: 15000 })).ok)
    })
    total += result.distXZ
    const received = i === 1 ? 3 : 4
    assert.equal(S.logs(), 11 + received)
    assert.ok(await S.craft('oak_planks', received * 4))
    assert.equal(S.planks(), received * 4)
    for (const item of S.items()) if (item.name === 'oak_planks') item.count = 0 // delivered
    assert.equal(S.logs(), 11)
  }
  t.diagnostic(total.toFixed(1) + ' blocks across ' + walks.length + ' walks')
  assert.ok(total < 110)
  const before = walks.length
  const empty = await run(async () => {
    const job = G.pick()
    assert.equal(job?.id, 'wood-stock')
    return job.run()
  })
  assert.equal(empty.val, false)
  assert.equal(walks.length, before + 1)
  assert.equal(G.state.badTrees.length, 1)
  assert.equal(G.state.badTrees[0][0], -11)
  assert.match(G.stepWhy, /protected/)
  sim.ticks += 100 * 20
  const again = await run(() => G.steps.find(s => s.id === 'wood-stock').run())
  assert.equal(again.val, false)
  assert.equal(walks.length, before + 1)
  assert.equal(S.logs(), 11)
  assert.equal(dug.length, 12)
  assert.ok(walks.slice(0, before).every(w => w.target[0] !== -11))
})

// Review counterexample for #699 (skip fallback walks to refused tree groups).
// Layout: the bot works 20 blocks west of home. A tree inside a no-dig circle
// stands 35 blocks further west. It is the only fallback candidate: loaded,
// within 64 of home, and visible. The only harvestable trunk is 35 blocks past
// it, 85 from home, and 65 from the bot. S.seen caps sight at 40 blocks, so
// the first scan cannot see it. Nothing has remembered it yet.
// Before #699 the fallback walk to the protected tree revealed that trunk
// and wood-stock cut it. With #699 the run fails without a walk.
// See docs/experiments/2026-12-13-wood-stock-protection-review.md.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')

async function stockRun(t, { pre699 }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hidden-timber-'))
  const prior = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  t.after(() => {
    if (prior === undefined) delete process.env.BOT_REGISTRY
    else process.env.BOT_REGISTRY = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  fs.writeFileSync(path.join(dir, 'zone.json'), JSON.stringify({ noDig: [{ x: -55, z: 0, r: 4 }] }))
  const { S, sim, bot, api, walks, run } = await setup(t, {
    wide: true,
    pos: [-20.5, 64, 0.5],
    build(s) { buildOak(s, -55, 0, 5); buildOak(s, -85, 10, 5) }
  })
  api.statePath = f => path.join(dir, f)
  api.profile = { get: () => ({ role: 'assistant', steps: ['wood-stock'] }) }
  bot.time.timeOfDay = 6000
  for (const name of ['bread', 'torch', 'cobblestone']) sim.give(name, 32)
  sim.give('stone_axe')
  // The parent (286f004) differs only by not passing onProtected
  // (checked against an extracted copy of 286f004: same walks and yield).
  if (pre699) { const chop = S.chopTree; S.chopTree = (w, o = {}) => chop(w, { ...o, onProtected: undefined }) }
  const G = require('../brain/autopilot/goals')(S, {}, api, api.log)
  t.after(() => G.dispose())
  G.state.home = [0, 64, 0]
  require('../brain/autopilot/plan')(G, S, {}, api, api.log)
  const res = await run(async () => {
    const job = G.pick()
    assert.equal(job?.id, 'wood-stock')
    return job.run()
  }, 20000)
  for (let y = 64; y <= 68; y++) assert.equal(sim.blockName(-55, y, 0), 'oak_log', 'protected tree stands')
  t.diagnostic(JSON.stringify({ ok: res.val, logs: S.logs(), walks: walks.length, distXZ: +res.distXZ.toFixed(1), why: G.stepWhy }))
  return { ok: res.val, logs: S.logs(), walks }
}

test('before #699 a walk to a protected waypoint reveals timber outside the candidate list', async t => {
  const r = await stockRun(t, { pre699: true })
  assert.equal(r.ok, true)
  assert.equal(r.logs, 5)
  assert.deepEqual(r.walks.map(w => w.target.map(Math.round)), [[-55, 64, 0], [-85, 64, 10]])
})

test('wood-stock uses the only refused waypoint to discover hidden timber', async t => {
  const r = await stockRun(t, { pre699: false })
  assert.equal(r.ok, true)
  assert.equal(r.logs, 5)
  assert.deepEqual(r.walks.map(w => w.target.map(Math.round)), [[-55, 64, 0], [-85, 64, 10]])
})

test('tool and furnace cycles search for a station only when needed', async t => {
  const fs = require('node:fs'), path = require('node:path')
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'workbench-cycle-'))
  const prior = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  t.after(() => {
    if (prior === undefined) delete process.env.BOT_REGISTRY
    else process.env.BOT_REGISTRY = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const { S, sim, bot, api, walks, dug, placed, run } = await setup(t, {
    build(s) { s.set(12, 64, 0, 'crafting_table') },
    noDig: p => p.x === 12
  })
  api.statePath = f => path.join(dir, f)
  api.profile = { get: () => ({ role: 'assistant', steps: ['stone-tools', 'furnace'] }) }
  bot.time.timeOfDay = 6000
  const G = require('../brain/autopilot/goals')(S, {}, api, api.log)
  t.after(() => G.dispose())
  const { Recipe } = require('prismarine-recipe')(bot.registry)
  const stock = {}
  function add(name, amount) {
    const stack = stock[name] ||= sim.give(name, 0)
    stack.count += amount
    if (stack.count < 0) throw Error('overdraft ' + name)
  }
  let reads = 0
  bot.inventory.items = () => { reads++; return Object.values(stock).filter(i => i.count) }
  bot.inventory.count = id => S.count(bot.registry.items[id].name)
  bot.recipesAll = id => Recipe.find(id, null)
  bot.recipesFor = (id, meta, n, table) => bot.recipesAll(id).filter(r =>
    (!r.requiresTable || table) && r.delta.every(d => d.count >= 0 || bot.inventory.count(d.id) >= -d.count))
  const scans = [], attempts = []
  bot.findBlock = opts => {
    if ([].concat(opts.matching).includes(bot.registry.blocksByName.crafting_table.id)) scans.push(opts.maxDistance)
    const p = bot.findBlocks(opts)[0]
    return p && bot.blockAt(p)
  }
  let syncs = 0, reject = false, incoming = false
  S.resyncInventory = async () => {
    syncs++
    if (incoming) { add('crafting_table', 1); incoming = false }
  }
  bot.craft = async (recipe, times, table) => {
    if (table?.name !== 'crafting_table' || !S.inReach(table)) throw Error('invalid station')
    attempts.push(bot.registry.items[recipe.result.id].name)
    if (reject) throw Error('recipe refused')
    for (const d of recipe.delta) add(bot.registry.items[d.id].name, d.count * times)
  }
  const products = ['stone_pickaxe', 'stone_axe', 'stone_sword', 'furnace']
  add('cobblestone', 50)
  add('stick', 16)
  let distance = 0
  for (let cycle = 0; cycle < 3; cycle++) {
    const result = await run(async () => {
      async function job(id, ok) {
        const step = G.pick()
        assert.equal(step?.id, id)
        assert.equal(await step.run(), ok)
      }
      async function back() {
        assert.ok((await S.goto(new goals.GoalNear(0, 64, 0, 0.6), { dig: false, escalate: false, ms: 15000 })).ok)
      }
      await job('stone-tools', true)
      if (cycle === 0) {
        // End the shift between jobs. Resume from the origin with the same bag.
        S.stepDeadline = Date.now() - 1
        assert.throws(S.check, { name: 'StepTimeout' })
        await back()
      }
      if (cycle === 1) {
        reject = true
        await job('furnace', false)
        reject = false
        await back()
      }
      incoming = cycle === 2 // carried table appears during sync beside the fixed one
      await job('furnace', true)
      await back()
    })
    distance += result.distXZ
    for (const name of products) {
      assert.equal(S.count(name), 1)
      if (cycle < 2) add(name, -1) // deliver the set at the origin
    }
  }
  t.diagnostic(JSON.stringify({ scans: scans.length, reads, attempts, syncs, walks: walks.length, distance }))
  assert.ok(scans.length <= 47, 'placement probes returned on crafts without a carried table')
  assert.equal(syncs, 14)
  assert.deepEqual(attempts, [...products, ...products, 'furnace', 'furnace', ...products])
  assert.equal(walks.length, 10)
  assert.ok(walks.every(w => w.ok))
  assert.ok(distance < 92)
  assert.deepEqual(Object.keys(stock).sort(), [...products, 'cobblestone', 'stick', 'crafting_table'].sort())
  assert.equal(S.count('crafting_table'), 1)
  assert.deepEqual(dug, [])
  assert.deepEqual(placed, [])
  assert.equal(sim.blockName(12, 64, 0), 'crafting_table')
  assert.equal(S.count('cobblestone'), 2)
  assert.equal(S.count('stick'), 1)
})

async function earlyTimber(t, mode) {
  const fs = require('node:fs'), path = require('node:path')
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'early-timber-'))
  const prior = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  t.after(() => {
    if (prior === undefined) delete process.env.BOT_REGISTRY
    else process.env.BOT_REGISTRY = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const zone = { noDig: [{ x: -10, z: 0, r: 2 }] }
  if (mode === 'zone') zone.workZone = { x: 0, z: 0, r: 12 }
  fs.writeFileSync(path.join(dir, 'zone.json'), JSON.stringify(zone))
  const r = await setup(t, {
    build(s) {
      buildOak(s, -10, 0)
      s.fill(6, 64, -2, 6, 70, 2, 'stone')
      if (mode !== 'alone') buildOak(s, 16, 0)
      if (mode === 'limit') for (const z of [-5, 5]) buildOak(s, 18, z)
      s.set(16, 64, 2, 'crafting_table')
    }
  })
  const { S, bot, api, sim } = r
  bot.findBlock = opts => {
    const p = bot.findBlocks(opts)[0]
    return p ? bot.blockAt(p) : null
  }
  api.statePath = f => path.join(dir, f)
  api.profile = { get: () => ({ role: 'assistant', steps: ['wood', 'wooden-tools', 'scout'] }) }
  bot.time.timeOfDay = 6000
  bot.health = 20
  sim.give('bread', 16)
  if (mode === 'farm') api.treefarm = { naturalPolicy: () => ({ natural: false, why: 'reserve' }) }
  const G = require('../brain/autopilot/goals')(S, {}, api, api.log)
  t.after(() => G.dispose())
  G.state.home = [0, 64, 0]
  G.state.treeSeen = [[-10, 64, 0]]
  require('../brain/autopilot/plan')(G, S, {}, api, api.log)
  const scout = G.steps.find(s => s.id === 'scout')
  assert.equal(scout.need(), false)
  G.state.treeSeen = []
  assert.equal(scout.need(), true)
  G.state.treeSeen = [[-10, 64, 0]]
  assert.equal(G.pick()?.id, 'wood')
  return { ...r, G }
}

test('early timber behind stone with only a protected oak remembered', async t => {
  const { S, G, bot, run, walks, dug, sim, logs } = await earlyTimber(t)
  const { Recipe } = require('prismarine-recipe')(bot.registry)
  S.resyncInventory = async () => {}
  bot.inventory.count = id => S.count(bot.registry.items[id].name)
  bot.recipesAll = id => Recipe.find(id, null)
  bot.recipesFor = id => bot.recipesAll(id).filter(r => r.delta.every(d => d.count >= 0 || bot.inventory.count(d.id) >= -d.count))
  bot.craft = async (recipe, times, table) => {
    if (recipe.requiresTable) assert.equal(table?.name, 'crafting_table')
    for (const d of recipe.delta) {
      if (d.count > 0) sim.give(bot.registry.items[d.id].name, times * d.count)
      else {
        let left = -times * d.count
        for (const i of S.items().filter(i => i.type === d.id)) {
          const n = Math.min(i.count, left)
          i.count -= n
          left -= n
        }
        assert.equal(left, 0)
      }
    }
  }
  const result = await run(async () => {
    await G.step()
    assert.equal(S.logs(), 5)
    assert.equal(G.pick()?.id, 'wooden-tools')
    await G.step()
  })
  assert.deepEqual(logs.filter(l => /ERR/.test(l.tag)), [])
  t.diagnostic(JSON.stringify({ walks: walks.length, distance: result.distXZ, remainingLogs: S.logs() }))
  for (const tool of ['wooden_pickaxe', 'wooden_axe', 'wooden_sword']) assert.equal(S.count(tool), 1, tool)
  assert.equal(G.pick(), null)
  assert.deepEqual(walks.filter(w => !w.pickup).map(w => w.target), [[16, 64, 0]])
  assert.ok(walks.every(w => w.escalate === false))
  assert.ok(result.distXZ < 22)
  assert.ok(dug.every(b => b.pos[0] >= 14 && /^oak_(log|leaves)$/.test(b.name)))
})

for (const mode of ['alone', 'zone', 'farm', 'banned', 'full', 'established', 'unreachable']) {
  test('early timber respects cooldowns and stays put: ' + mode, async t => {
    const { S, G, run, walks, dug, bot } = await earlyTimber(t, mode)
    const targets = []
    if (mode === 'established') G.state.farm = [[16, 64, 0]]
    if (mode === 'unreachable') S.goto = async (goal, opts) => {
      targets.push([goal.x, goal.y, goal.z, opts])
      return { ok: false, err: 'no path' }
    }
    if (mode === 'full') bot.inventory.emptySlotCount = () => 1
    if (mode === 'banned') S.ban('b16,64,0', 1800000)
    const result = await run(async () => {
      for (let i = 1; i <= 3; i++) {
        assert.equal(G.pick()?.id, 'wood')
        await G.step()
        assert.equal(G.fails.wood, i)
        assert.equal(G.pick(), null)
        const wait = G.cool.wood - Date.now()
        assert.ok(Math.abs(wait - i * 20000) < 200)
        if (i < 3) await S.wait(wait + 50)
      }
    })
    assert.equal(result.distXZ, 0)
    assert.equal(walks.length + dug.length + S.logs(), 0)
    if (mode === 'unreachable') assert.deepEqual(targets, [[16, 64, 0, { dig: false, ms: 45000, escalate: false }]])
  })
}

test('early timber spends at most two fallback attempts across three hidden trunks', async t => {
  const { S, G, run } = await earlyTimber(t, 'limit')
  const targets = []
  S.goto = async goal => {
    targets.push([goal.x, goal.y, goal.z])
    return { ok: false, err: 'no path' }
  }
  await run(() => G.step())
  assert.equal(targets.length, 2)
  await run(async () => {
    await S.wait(G.cool.wood - Date.now() + 50)
    await G.step()
  })
  assert.deepEqual(targets.sort(), [[16, 64, 0], [18, 64, -5], [18, 64, 5]])
})

test('early timber leaves field work and an already affordable pickaxe alone', async t => {
  const { G, run, sim, walks, dug } = await earlyTimber(t)
  G.projects = { inField: () => true }
  assert.equal(G.pick(), null)
  G.projects = null
  sim.give('oak_log', 2)
  await run(() => G.step())
  assert.equal(G.pick()?.id, 'wooden-tools')
  assert.equal(walks.length + dug.length, 0)
})
test('early timber avoids an approach to another owner’s remembered trunk', async t => {
  const { G, bot, run, walks, dug } = await earlyTimber(t)
  const prior = process.env.AUTOPILOT_WOOD_CHOICE
  process.env.AUTOPILOT_WOOD_CHOICE = 'on'
  t.after(() => {
    if (prior === undefined) delete process.env.AUTOPILOT_WOOD_CHOICE
    else process.env.AUTOPILOT_WOOD_CHOICE = prior
  })
  const { cellKey } = require('../brain/memory/world/ids')
  const key = cellKey(bot.game?.dimension, new Vec3(16, 64, 0))
  bot._memory = { world: { data: { cells: { [key]: { o: 'other' } } } } }
  assert.equal(G.pick()?.id, 'wood')
  await run(() => G.step())
  assert.equal(walks.length, 0)
  assert.equal(dug.length, 0)
})
