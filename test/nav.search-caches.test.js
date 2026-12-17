// Adversarial checks for the search-scoped caches in brain/nav/movements.js (landing scans, the attachment memo, hazard costs kept on
// Block objects, hazard reads through the block cache and the direct-mapped front of the block cache). Every cached answer is compared
// with a fresh one while terrain, tools, protection overrides, getBlock overrides and the world floor change between partial bursts
// and inside a burst (from an exclusion callback). Lesson #629: a cache key must cover every input, including overrides installed elsewhere.
const test = require('node:test')
const assert = require('node:assert/strict')
const Move = require('mineflayer-pathfinder/lib/move')
const { rig, Vec3, goals, Movements } = require('./nav.helpers')
const B = require('../brain/nav/blocks')
const { ScopeCache, NEIGHBOR_MEMO } = require('../brain/nav/movements')

const DIRS = [{ x: 1, z: 0 }, { x: -1, z: 0 }, { x: 0, z: 1 }, { x: 0, z: -1 }, { x: 0, z: 0 }]
const NEAR = [[1, 0, 'orth'], [-1, 0, 'orth'], [0, 1, 'orth'], [0, -1, 'orth'], [1, 1, 'diag'], [1, -1, 'diag'], [-1, 1, 'diag'], [-1, -1, 'diag']]

function prng(seed) {
  return () => {
    seed |= 0; seed = seed + 0x6D2B79F5 | 0
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed)
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
    return ((t ^ t >>> 14) >>> 0) / 4294967296
  }
}

// The landing scan written out again over mv.getBlock (the block cache has its own tests): what getLandingBlock must answer.
function refLanding(mv, bot, node, dir, maxFall) {
  let startY = node.y
  let b = mv.getBlock(node, dir.x, -2, dir.z)
  while (b.position && b.position.y > bot.game.minY) {
    if (b.climbable) startY = b.position.y
    if (b.liquid && b.safe) return (startY - b.position.y - 1 <= maxFall) ? b : null
    if (b.physical) return (startY - b.position.y - 1 <= maxFall) ? mv.getBlock(b.position, 0, 1, 0) : null
    if (!b.safe) return null
    b = mv.getBlock(b.position, 0, -1, 0)
  }
  return null
}
// Hazard cost from raw world reads, no cache of any kind.
function refNearCost(bot, x, y, z) {
  const nm = (x, y, z) => bot.blockAt(new Vec3(x, y, z))?.name ?? null
  let c = 0
  for (let dy = 0; dy <= 1; dy++) for (const [ox, oz, kind] of NEAR) { const w = B.NEAR_COST[nm(x + ox, y + dy, z + oz)]; if (w) c += w[kind] }
  const here = nm(x, y - 1, z), feet = nm(x, y, z)
  if (here && B.FLOOR_COST[here]) c += B.FLOOR_COST[here]
  if (feet && B.STEP_COST[feet]) c += B.STEP_COST[feet]
  if (here && B.STEP_COST[here]) c += Math.min(B.STEP_COST[here], 6)
  return Math.min(c, 40)
}
const where = b => (b && b.position ? `${b.position.x},${b.position.y},${b.position.z}` : null)

// A stone field with a deep pit (floor at y 49, too far to drop) that a ladder can reach, east of the start.
function pitWorld(s) {
  s.fill(-6, 60, -6, 16, 63, 6, 'stone')
  s.fill(2, 50, -1, 8, 63, 1, 'air')
  s.fill(2, 45, -1, 8, 49, 1, 'stone')
  s.ladder(5, 50, 61, -1, 'south')
  s.give('cobblestone', 32)
}

const PALETTE = [
  ['air', {}], ['air', {}], ['stone', {}], ['stone', {}], ['sand', {}], ['lava', { level: 0 }], ['water', { level: 0 }], ['chest', { facing: 'north', type: 'single', waterlogged: false }],
  ['ladder', { facing: 'east', waterlogged: false }], ['ladder', { facing: 'south', waterlogged: false }], ['wall_torch', { facing: 'west' }],
  ['oak_trapdoor', { facing: 'east', half: 'bottom', open: true, powered: false, waterlogged: false }], ['cactus', { age: 0 }], ['farmland', { moisture: 7 }]
]

test('search caches match fresh answers while terrain, tools, protection and overrides change between and inside bursts', async t => {
  const r = await rig({}, pitWorld, { config: { escalate: true } })
  t.after(() => r.close())
  const { bot, sim, nav } = r
  nav.enterDigMode()
  const mv = nav.mv
  const maxFall = nav.cfg.maxFall
  assert.equal(mv.exclusionAreasStep[1], nav.pen.weight)
  const weight = mv.exclusionAreasStep[0]
  const rnd = prng(629)
  const ri = (a, b) => a + Math.floor(rnd() * (b - a + 1))
  // the pickaxe comes and goes between bursts (dig times, and so move costs, change with it)
  sim.give('iron_pickaxe')
  const allItems = bot.inventory.items
  let hasPick = false
  bot.inventory.items = () => allItems().filter(i => hasPick || i.name !== 'iron_pickaxe')

  // overrides that read state no block update reports
  let protect = null                                         // "x,y,z" protected by an external break rule
  const external = b => (protect && b && b.position && where(b) === protect ? 1000 : 0)
  mv.exclusionAreasBreak.push(external)
  let protoProtect = null                                    // the same, installed on the prototype like brain/autopilot/plan.js does
  const protoBreak = Movements.prototype.exclusionBreak
  Movements.prototype.exclusionBreak = function (b) { return protoBreak.call(this, b) + (protoProtect && where(b) === protoProtect ? 1000 : 0) }
  t.after(() => { Movements.prototype.exclusionBreak = protoBreak })

  const landPts = Array.from({ length: 50 }, () => ({ node: new Move(ri(-1, 10), ri(62, 67), ri(-2, 2), 8, 0), dir: DIRS[ri(0, 4)] }))
  const cellPts = Array.from({ length: 50 }, () => new Vec3(ri(-1, 10), ri(55, 66), ri(-2, 2)))

  function mutate() {
    const p = new Vec3(ri(-1, 10), ri(48, 66), ri(-2, 2))
    if (p.x === 0 && p.z === 0 && p.y >= 63 && p.y <= 65) return       // keep the start cell standing
    const [name, props] = PALETTE[ri(0, PALETTE.length - 1)]
    bot.emit('blockUpdate', sim.set(p.x, p.y, p.z, name, props), bot.blockAt(p))
  }
  // answers that must not depend on caching; `fresh` means: outside any search scope (no cache at all)
  function answers(fresh) {
    const out = { land: [], attached: [], cost: [], safe: [], price: [] }
    for (const { node, dir } of landPts) out.land.push(where(fresh ? mv.getLandingBlock(node, dir) : mv.getLandingBlock(node, dir)))
    for (const p of cellPts) {
      const b = mv.getBlock(p, 0, 0, 0)
      out.attached.push(fresh ? nav.reach.attachedTo(bot.blockAt(p)) : nav.reach.attachedTo(b, mv))
      out.cost.push(weight(b))
      out.safe.push(!!mv.safeToBreak(b))
      out.price.push(mv.safeOrBreak(b, []))
    }
    return out
  }
  // inside a burst: the cached answers against references that use no cache this change could have left stale
  function checkInsideBurst(label) {
    for (const { node, dir } of landPts) assert.equal(where(mv.getLandingBlock(node, dir)), where(refLanding(mv, bot, node, dir, maxFall)), `${label} landing ${node.x},${node.y},${node.z} ${dir.x},${dir.z}`)
    for (const p of cellPts) {
      const b = mv.getBlock(p, 0, 0, 0)
      assert.equal(nav.reach.attachedTo(b, mv), nav.reach.attachedTo(bot.blockAt(p)), `${label} attached ${p}`)
      assert.equal(weight(b), refNearCost(bot, p.x, p.y, p.z), `${label} hazard cost ${p}`)
      if (protect === where(b) || protoProtect === where(b)) assert.equal(mv.safeToBreak(b), false, `${label} protected ${p}`)
    }
  }

  let busy = false, expected = null, bursts = 0, insideChecks = 0
  const probe = () => {
    if (busy || !expected) return 0
    busy = true
    try {
      const want = expected
      expected = null
      assert.deepEqual(answers(false), want, `burst ${bursts}: cached answers differ from fresh ones`)
      checkInsideBurst(`burst ${bursts} start`)
      // change things in the middle of the burst, then ask again at once
      for (let i = 0; i < 3; i++) mutate()
      const cell = cellPts[ri(0, cellPts.length - 1)]
      protect = rnd() < 0.5 ? where(cell) : null
      protoProtect = rnd() < 0.3 ? where(cellPts[ri(0, cellPts.length - 1)]) : null
      checkInsideBurst(`burst ${bursts} after mid-burst changes`)
      mv.canDig = false
      for (const p of cellPts) assert.equal(mv.safeToBreak(mv.getBlock(p, 0, 0, 0)), false, 'canDig off mid-burst')
      mv.canDig = true
      insideChecks++
    } finally { busy = false }
    return 0
  }
  mv.exclusionAreasStep.push(probe)
  t.after(() => { const i = mv.exclusionAreasStep.indexOf(probe); if (i >= 0) mv.exclusionAreasStep.splice(i, 1) })

  // a goal off the stone field, out of reach: the search keeps expanding (and yielding partial results) until we stop it
  const gen = bot.pathfinder.getPathFromTo(mv, bot.entity.position, new goals.GoalBlock(30, 64, 30), { timeout: 4000, tickTimeout: 0.5 })
  let step = gen.next()
  while (!step.done && step.value.result.status === 'partial' && bursts < 40) {
    bursts++
    // between bursts: terrain, tools and protection change, then the fresh (uncached) answers are what the next burst must see
    for (let i = 0; i < 4; i++) mutate()
    if (bursts % 3 === 0) hasPick = !hasPick
    protect = rnd() < 0.5 ? where(cellPts[ri(0, cellPts.length - 1)]) : null
    protoProtect = rnd() < 0.3 ? where(cellPts[ri(0, cellPts.length - 1)]) : null
    busy = true
    try { expected = answers(true) } finally { busy = false }
    step = gen.next()
  }
  gen.return()
  assert.ok(bursts >= 10, `only ${bursts} bursts, ended ${step.done ? 'done' : step.value.result.status} ${step.done ? '' : step.value.result.visitedNodes}`)
  assert.ok(insideChecks >= 10, `only ${insideChecks} bursts were checked from inside`)
})

test('a getBlock replaced on the instance mid-search is read live by landing scans', async t => {
  const r = await rig({}, pitWorld, { config: { escalate: true } })
  t.after(() => r.close())
  const { bot, nav } = r
  nav.enterDigMode()
  const mv = nav.mv
  const node = new Move(1, 64, 0, 8, 0), east = { x: 1, z: 0 }
  let floor = false                                          // the override invents a floor 2 below the start height, no block update
  let seen = null
  const probe = () => {
    if (seen) return 0
    seen = {}
    seen.before = where(mv.getLandingBlock(node, east))
    const inner = mv.getBlock
    mv.getBlock = function (pos, dx, dy, dz) {
      const b = inner.call(this, pos, dx, dy, dz)
      if (floor && b.position && b.position.x === 2 && b.position.y === 61 && b.position.z === 0) return Object.assign(Object.create(Object.getPrototypeOf(b)), b, { physical: true, safe: false })
      return b
    }
    seen.plain = where(mv.getLandingBlock(node, east))
    floor = true
    seen.floor = where(mv.getLandingBlock(node, east))
    floor = false
    seen.gone = where(mv.getLandingBlock(node, east))
    mv.getBlock = inner
    seen.restored = where(mv.getLandingBlock(node, east))
    return 0
  }
  mv.exclusionAreasStep.push(probe)
  t.after(() => { const i = mv.exclusionAreasStep.indexOf(probe); if (i >= 0) mv.exclusionAreasStep.splice(i, 1) })
  const gen = bot.pathfinder.getPathFromTo(mv, bot.entity.position, new goals.GoalBlock(12, 64, 0), { timeout: 400, tickTimeout: 0.5 })
  gen.next()
  gen.return()
  // the ladder at x 5 does not reach column x 2: a drop there falls 14 blocks
  assert.deepEqual(seen, { before: null, plain: null, floor: '2,62,0', gone: null, restored: null })
})

test('landing scans follow vines below a long drop, a raised world floor and updates anywhere in the column', async t => {
  // vines are climbable but not solid (a ladder is solid to the planner: a drop lands on it), so a fall through them is reset by each one
  const r = await rig({}, s => { pitWorld(s); for (let y = 50; y <= 61; y++) s.set(6, y, -1, 'vine', { north: true, east: false, south: false, west: false, up: false }) }, { config: { escalate: true } })
  t.after(() => r.close())
  const { bot, sim, nav } = r
  nav.enterDigMode()
  const mv = nav.mv
  const node = new Move(5, 64, -1, 8, 0), east = { x: 1, z: 0 }     // drops into the vine column x 6, z -1
  const log = []
  let step = 0
  const set = (y, name, props) => bot.emit('blockUpdate', sim.set(6, y, -1, name, props), bot.blockAt(new Vec3(6, y, -1)))
  const probe = () => {
    if (step >= 6) return 0
    const got = where(mv.getLandingBlock(node, east))
    assert.equal(got, where(refLanding(mv, bot, node, east, nav.cfg.maxFall)), `step ${step}`)
    log.push(got)
    step++
    if (step === 1) for (let y = 50; y <= 53; y++) set(y, 'air')       // the vines now end 5 blocks above the pit floor
    else if (step === 2) set(52, 'vine', { north: true, east: false, south: false, west: false, up: false })
    else if (step === 3) bot.game.minY = 52                            // the world now ends above the pit floor
    else if (step === 4) bot.game.minY = -64
    else if (step === 5) set(62, 'stone')                              // a floor 2 below the start
    return 0
  }
  mv.exclusionAreasStep.push(probe)
  t.after(() => { bot.game.minY = -64; const i = mv.exclusionAreasStep.indexOf(probe); if (i >= 0) mv.exclusionAreasStep.splice(i, 1) })
  const gen = bot.pathfinder.getPathFromTo(mv, bot.entity.position, new goals.GoalBlock(12, 64, 0), { timeout: 400, tickTimeout: 0.5 })
  gen.next()
  gen.return()
  assert.deepEqual(log, ['6,50,-1', null, '6,50,-1', null, '6,50,-1', '6,63,-1'])
})

test('hazard costs kept on blocks are dropped by any update and never shared between two configured movements', async t => {
  const r = await rig({}, s => s.fill(-5, 62, -5, 20, 63, 5, 'stone'), { config: { escalate: true } })
  t.after(() => r.close())
  const { bot, sim, nav } = r
  const walk = nav.mv.exclusionAreasStep[0]
  nav.enterDigMode()
  const dig = nav.mv.exclusionAreasStep[0]
  assert.notEqual(walk, dig)
  const b = bot.blockAt(new Vec3(3, 64, 0))
  assert.equal(walk(b), 0)
  assert.equal(dig(b), 0)
  bot.emit('blockUpdate', sim.set(4, 64, 0, 'lava'), bot.blockAt(new Vec3(4, 64, 0)))
  assert.equal(walk(b), 7)
  assert.equal(dig(b), 7)
  // a distant update still retires every tag (the per-cell cost map stays warm, so this is cheap)
  bot.emit('blockUpdate', sim.set(19, 64, 4, 'stone'), bot.blockAt(new Vec3(19, 64, 4)))
  sim.set(4, 64, 0, 'air')                                           // silent change: only the cost map's own invalidation applies
  assert.equal(walk(b), 7)
  nav.leaveDigMode(true)                                             // the dig movements stop listening
  bot.emit('blockUpdate', sim.set(4, 64, 0, 'cactus'), bot.blockAt(new Vec3(4, 64, 0)))
  assert.equal(walk(b), 10)
  b._navCostToken = undefined; b._navCost = 99                       // a tag that is not this instance's is ignored
  assert.equal(walk(b), 10)
  bot.emit('respawn')
  sim.set(4, 64, 0, 'air')
  assert.equal(walk(b), 0)
})

test('ScopeCache front mirrors its Map through colliding sets, deletes and clears', () => {
  const rnd = prng(7)
  // keys packed like packRel, many sharing a front slot (same low bits of x, z, y), plus string keys outside the packed range
  const keys = []
  for (let i = 0; i < 6000; i++) keys.push(((Math.floor(rnd() * 1024)) << 19) | ((Math.floor(rnd() * 64) * 16 + 3) << 9) | (Math.floor(rnd() * 32) * 16 + 5) % 512)
  for (let i = 0; i < 200; i++) keys.push(`${i},9999,${i}`)
  for (const [front, after] of [[true, 0], [true, 2048], [false, 0]]) {
    const c = new ScopeCache(front, after), ref = new Map()
    for (let round = 0; round < 4; round++) {
      for (let i = 0; i < 3000; i++) { const k = keys[Math.floor(rnd() * keys.length)], v = { round, i }; c.set(k, v); ref.set(k, v) }
      if (front) assert.notEqual(c.tags, null, 'the front is built once the map is large')
      for (let op = 0; op < 20000; op++) {
        const k = keys[Math.floor(rnd() * keys.length)], x = rnd()
        if (x < 0.4) { const v = { op }; c.set(k, v); ref.set(k, v) }
        else if (x < 0.9) assert.equal(c.get(k), ref.get(k))
        else assert.equal(c.delete(k), ref.delete(k))
      }
      assert.equal(c.size, ref.size)
      for (const k of keys) assert.equal(c.get(k), ref.get(k))
      c.clear(); ref.clear()
      for (const k of keys) assert.equal(c.get(k), undefined)
    }
  }
})

test('the neighbour memo keeps one meaning per search: a second scan function is never answered from the first one\'s table', async t => {
  const r = await rig({}, pitWorld, { config: { escalate: true } })
  t.after(() => r.close())
  const { bot, nav } = r
  nav.enterDigMode()
  const mv = nav.mv
  const memo = mv[NEIGHBOR_MEMO]
  let seen = null
  const probe = () => {
    if (seen) return 0
    const b = mv.getBlock(new Vec3(3, 63, 0), 0, 0, 0)
    const first = nav.reach.attachedTo(b, mv)              // registers reach's scan for this movements object
    let calls = 0
    const other = () => { calls++; return 'other' }
    seen = { first, a: memo(other, b), b: memo(other, b), calls: 0, again: nav.reach.attachedTo(b, mv) }
    seen.calls = calls
    return 0
  }
  mv.exclusionAreasStep.push(probe)
  t.after(() => { const i = mv.exclusionAreasStep.indexOf(probe); if (i >= 0) mv.exclusionAreasStep.splice(i, 1) })
  const gen = bot.pathfinder.getPathFromTo(mv, bot.entity.position, new goals.GoalBlock(30, 64, 30), { timeout: 400, tickTimeout: 0.5 })
  gen.next()
  gen.return()
  assert.deepEqual(seen, { first: false, a: 'other', b: 'other', calls: 2, again: false })
})
