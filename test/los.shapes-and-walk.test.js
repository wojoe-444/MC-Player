'use strict'
// brain/los.js, Wave 8D: two real-world line-of-sight bugs.
//   1. Partial-shape targets (chest, hopper, slab, stairs, fence, bed, trapdoor, campfire...). The old rule aimed 7 rays at the voxel
//      centre and at points 0.45 off it, and counted a ray that reached its aim point WITHOUT hitting anything as a view. Above a chest
//      (top 0.875) the aim point y + 0.95 is air: a ray through that gap missed everything and "saw" a chest whose whole hitbox was
//      hidden behind another chest and a hopper (the Wave 7D iron farm floor). Now a partial shape counts only when a ray really hits
//      it, and gets aim points strictly inside its own boxes. Full cubes and shapeless targets keep the old rule exactly.
//   2. ensureLineOfSight called tryGoto without { escalate: false }; production nav.goto escalates by default (digs, bridges, pillars).
// Ground truth here is independent of brain/los.js: prismarine-world's own WorldSync.raycast aimed at a dense grid of points inside
// the target's collision boxes. Every scene is a real 1.21.6 world (registry, chunks, blocks) unless it says otherwise.
const test = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const los = require('../brain/los')

const R = require('prismarine-registry')('1.21.6')
const PChunk = require('prismarine-chunk')(R)
const PWorld = require('prismarine-world')(R)
const PBlock = require('prismarine-block')(R)
const stockRaycast = require('prismarine-world/src/worldsync').prototype.raycast

const sid = (name, props = {}) => PBlock.fromProperties(name, props, 0).stateId
const CHEST = (type = 'single', facing = 'north') => ['chest', { facing, type, waterlogged: false }]

function scene() {
  const world = new PWorld(null).sync
  for (let cx = -2; cx <= 1; cx++) for (let cz = -2; cz <= 1; cz++) world.setColumn(cx, cz, new PChunk({ minY: -64, worldHeight: 384 }))
  for (let x = -12; x <= 12; x++) for (let z = -12; z <= 12; z++) world.setBlockStateId(new Vec3(x, 63, z), sid('stone'))
  const bot = { version: '1.21.6', registry: R, world, blockAt: (p) => world.getBlock(p), entity: { position: new Vec3(0.5, 64, 0.5), height: 1.8 } }
  const set = (x, y, z, name, props) => world.setBlockStateId(new Vec3(x, y, z), sid(name, props))
  return { world, bot, set }
}

// Both brain/los.js paths: the column-cached fast stock raycast, and (an instance override of world.raycast) the plain path that
// calls world.raycast and reads the target's shapes from bot.blockAt. They must agree on every verdict.
function onBothPaths(bot, fn) {
  assert.notEqual(los.fastRayWorld(bot), bot.world, 'stock world gets the fast view')
  const fast = fn()
  const world = bot.world
  world.raycast = function (...a) { return stockRaycast.apply(world, a) }
  try {
    assert.equal(los.fastRayWorld(bot), world, 'the override takes the plain path')
    return { fast, slow: fn() }
  } finally { delete world.raycast }
}
function visible(bot, eye, pos) {
  const { fast, slow } = onBothPaths(bot, () => los.blockVisibleFrom(bot, eye, pos))
  assert.equal(fast, slow, `fast and plain paths disagree at eye ${eye} -> ${pos}`)
  return fast
}

// The rule before this fix, verbatim in behaviour (7 aim points, a clear segment counts as a view), over stock raycast.
const FACE = [[0, 0, 0], [0.45, 0, 0], [-0.45, 0, 0], [0, 0.45, 0], [0, -0.45, 0], [0, 0, 0.45], [0, 0, -0.45]]
function oldRule(world, eye, pos) {
  for (const o of FACE) {
    const t = new Vec3(pos.x + 0.5 + o[0], pos.y + 0.5 + o[1], pos.z + 0.5 + o[2]), d = t.minus(eye), dist = d.norm()
    if (dist < 1e-6) return true
    const h = stockRaycast.call(world, eye, d.scaled(1 / dist), dist)
    if (!h || h.position.equals(pos)) return true
  }
  return false
}
// Ground truth: does any stock ray from the eye to a point of an n*n*n grid inside each collision box (the part in the block's own
// voxel) hit the block first? Sampling, so it can only miss very thin slivers of a view, never invent one.
function truth(world, eye, pos, n = 8) {
  const b = world.getBlock(pos)
  if (!b || !b.shapes.length) throw new Error('truth() is for blocks with a collision shape')
  for (const s of b.shapes) {
    const lo = [s[0], s[1], s[2]].map(v => Math.max(0, v)), hi = [s[3], s[4], s[5]].map(v => Math.min(1, v))
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) for (let k = 0; k < n; k++) {
      const t = new Vec3(pos.x + lo[0] + (hi[0] - lo[0]) * (i + 0.5) / n, pos.y + lo[1] + (hi[1] - lo[1]) * (j + 0.5) / n, pos.z + lo[2] + (hi[2] - lo[2]) * (k + 0.5) / n)
      const d = t.minus(eye), dist = d.norm()
      const h = stockRaycast.call(world, eye, d.scaled(1 / dist), dist + 1e-9)
      if (h && h.position.equals(pos)) return true
    }
  }
  return false
}
// "seen" must be backed by a real hit: a verdict the 8^3 grid cannot confirm is re-checked on a 24^3 grid before it counts as false.
const reallySeen = (world, eye, pos) => truth(world, eye, pos, 8) || truth(world, eye, pos, 24)

// eyes on a grid around `pos` within `radius`, skipping eyes inside a block with a collision shape
function eyesAround(world, pos, { radius = 5, step = 0.5, y0 = pos.y + 0.3, y1 = pos.y + 3.7, ystep = 0.2 } = {}) {
  const out = [], c = pos.offset(0.5, 0.5, 0.5)
  for (let x = pos.x - radius + 0.5; x <= pos.x + radius + 0.5; x += step) {
    for (let z = pos.z - radius + 0.5; z <= pos.z + radius + 0.5; z += step) {
      for (let y = y0; y <= y1 + 1e-9; y += ystep) {
        const eye = new Vec3(x, +y.toFixed(4), z)
        if (eye.distanceTo(c) > radius) continue
        const b = world.getBlock(eye.floored())
        if (b && b.shapes.length) continue
        out.push(eye)
      }
    }
  }
  return out
}

// ---- the Wave 7D iron farm floor (brain/ironfarm/plan.js steps, F = [0, 66, 0]) ----
// y-2: double chest chest-w (0,64,0) + chest-e (1,64,0); y-1: hoppers on both (facing down) and south of them (facing north);
// y: four campfires on the hoppers.
function ironfarm() {
  const s = scene()
  s.set(0, 64, 0, ...CHEST('left')); s.set(1, 64, 0, ...CHEST('right'))
  s.set(0, 65, 0, 'hopper', { facing: 'down', enabled: true }); s.set(1, 65, 0, 'hopper', { facing: 'down', enabled: true })
  s.set(0, 65, 1, 'hopper', { facing: 'north', enabled: true }); s.set(1, 65, 1, 'hopper', { facing: 'north', enabled: true })
  for (const [dx, dz] of [[0, 0], [1, 0], [0, 1], [1, 1]]) s.set(dx, 66, dz, 'campfire', { lit: true, signal_fire: false, facing: 'north', waterlogged: false })
  return s
}

test('iron farm floor: chest-w behind chest-e and the hoppers is not "seen" through the air gap above the chests', () => {
  const { world, bot } = ironfarm()
  const W = new Vec3(0, 64, 0)
  assert.deepEqual(world.getBlock(W).shapes, [[0.0625, 0, 0.0625, 1, 0.875, 0.9375]], 'a real chest: its top is 0.875, below the old aim point 0.95')
  // looking west along the row from behind chest-e, at the height of the gap between the chest tops and the hoppers
  for (const eye of [new Vec3(2.5, 64.9, 0.5), new Vec3(3.5, 64.9, 0.5), new Vec3(4.5, 64.7, 0), new Vec3(5, 64.9, 1)]) {
    assert.equal(oldRule(world, eye, W), true, `the bug: the old rule "saw" chest-w from ${eye}`)
    assert.equal(reallySeen(world, eye, W), false, `but no ray from ${eye} reaches its hitbox`)
    assert.equal(visible(bot, eye, W), false, `fixed: not visible from ${eye}`)
    bot.entity.position = eye.offset(0, -los.EYE, 0)
    assert.equal(los.canSee(bot, world.getBlock(W)), false)
    assert.equal(los.canSee(bot, W), false, 'a Vec3 target too')
  }
  // the open front (north) and the open west side still see it, through a real hit
  for (const eye of [new Vec3(0.5, 65.62, -2.5), new Vec3(-2.5, 65.62, 0.5), new Vec3(0.5, 64.9, -1.5)]) {
    assert.equal(visible(bot, eye, W), true, `in view from ${eye}`)
    assert.equal(reallySeen(world, eye, W), true)
  }
})

test('iron farm floor sweep: fast = plain path everywhere, no "seen" without a real hit, and every old false view is gone', () => {
  const { world, bot } = ironfarm()
  // "seen" must be a real hit (checked on every eye the new rule says yes to); an old "seen" that the 8^3 grid cannot confirm and
  // the new rule drops is counted as an old false view
  let n = 0, oldFalse = 0, oldTrue = 0, newTrue = 0
  for (const W of [new Vec3(0, 64, 0), new Vec3(1, 64, 0)]) {
    for (const eye of eyesAround(world, W, { step: 0.5, ystep: 0.2 })) {
      const now = visible(bot, eye, W), old = oldRule(world, eye, W)
      n++; oldTrue += old; newTrue += now
      if (now) assert.ok(reallySeen(world, eye, W), `"seen" with no ray reaching the hitbox: eye ${eye} -> ${W}`)
      else if (old && !truth(world, eye, W)) oldFalse++
    }
  }
  assert.ok(n > 4000, `${n} eyes`)
  assert.ok(oldFalse >= 30, `the geometry really shows the bug (${oldFalse} false views under the old rule)`)
  // and the fix is not just "say no": it keeps at least as many real views as the old rule had
  assert.ok(newTrue >= oldTrue - oldFalse, `views kept: new ${newTrue}, old ${oldTrue} of which ${oldFalse} false`)
  assert.ok(newTrue > n / 2)
})

// viewpoints() against ground truth: every offered cell has a real ray to the target; every standing cell it considers (in reach,
// solid below, two clear above) that the old rule would have offered without a real ray is left out. Returns those old false cells.
function checkViewpoints(world, bot, W) {
  const { fast, slow } = onBothPaths(bot, () => los.viewpoints(bot, W, { max: 50 }).map(String))
  assert.deepEqual(fast, slow)
  assert.ok(fast.length > 0, 'there are real viewpoints')
  for (const f of fast) {
    const c = f.slice(1, -1).split(',').map(Number)
    assert.ok(reallySeen(world, new Vec3(c[0] + 0.5, c[1] + los.EYE, c[2] + 0.5), W), `viewpoint ${f}: no real ray to ${W}`)
  }
  const solid = (x, y, z) => { const b = world.getBlock(new Vec3(x, y, z)); return !!b && b.boundingBox !== 'empty' }
  const wrong = []
  for (let x = W.x - 4; x <= W.x + 4; x++) for (let z = W.z - 4; z <= W.z + 4; z++) for (let y = W.y - 4; y <= W.y + 2; y++) {
    if (solid(x, y, z) || solid(x, y + 1, z) || !solid(x, y - 1, z)) continue
    const eye = new Vec3(x + 0.5, y + los.EYE, z + 0.5)
    if (eye.distanceTo(W.offset(0.5, 0.5, 0.5)) > 4.2) continue
    if (oldRule(world, eye, W) && !reallySeen(world, eye, W)) wrong.push(`(${x}, ${y}, ${z})`)
  }
  for (const w of wrong) assert.ok(!fast.includes(w), `false viewpoint ${w} still offered`)
  return { fast, wrong }
}

test('iron farm floor: viewpoints() offers only cells from which a real ray hits chest-w, the same on both paths', () => {
  const { world, bot, set } = ironfarm()
  // fence the north and west sides so the nearby standing cells look at chest-w past chest-e, past the hoppers or from above
  for (let x = -5; x <= 6; x++) for (const y of [64, 65]) { set(x, y, -1, 'stone'); set(x, y, -2, 'stone') }
  for (let z = -1; z <= 6; z++) for (const y of [64, 65]) set(-1, y, z, 'stone')
  bot.entity.position = new Vec3(4.5, 64, 2.5)
  checkViewpoints(world, bot, new Vec3(0, 64, 0))
})

test('viewpoints(): a standing cell whose eye only clears the wall into the air above a slab is no longer offered', () => {
  const { world, bot } = walled('stone_slab', { type: 'bottom', waterlogged: false })
  bot.entity.position = new Vec3(2.5, 64, 0.5)
  const { fast, wrong } = checkViewpoints(world, bot, T)
  assert.ok(wrong.includes('(2, 64, 0)'), 'the old rule offered (2, 64, 0): eye (2.5, 65.62, 0.5) over the wall into the air above the slab: ' + wrong)
  assert.ok(!fast.includes('(2, 64, 0)'))
})

// ---- one partial-shape target at T = (5,64,0) behind a one-high full stone wall at x = 4 (z -1..1), eyes on the far side ----
const TARGETS = [
  ['bottom slab', 'stone_slab', { type: 'bottom', waterlogged: false }],
  ['chest', ...CHEST()],
  ['hopper', 'hopper', { facing: 'down', enabled: true }],
  ['oak fence', 'oak_fence', {}],
  ['trapdoor (bottom)', 'oak_trapdoor', { half: 'bottom', open: false, facing: 'north', powered: false, waterlogged: false }],
  ['bed foot', 'red_bed', { part: 'foot', facing: 'north', occupied: false }],
  ['stairs', 'oak_stairs', { facing: 'west', half: 'bottom', shape: 'straight', waterlogged: false }],
  ['campfire', 'campfire', { lit: true, signal_fire: false, facing: 'north', waterlogged: false }],
  ['cobblestone wall post', 'cobblestone_wall', {}],
  ['carpet', 'white_carpet', {}]
]
const T = new Vec3(5, 64, 0)
function walled(name, props) {
  const s = scene()
  s.set(T.x, T.y, T.z, name, props)
  for (const z of [-1, 0, 1]) s.set(4, 64, z, 'stone')
  return s
}

test('a bottom slab behind a one-high wall is hidden even though the ray to its old aim point y + 0.95 passes over the wall', () => {
  const { world, bot } = walled('stone_slab', { type: 'bottom', waterlogged: false })
  const eye = new Vec3(2.5, 66, 0.5)
  assert.equal(oldRule(world, eye, T), true, 'the bug: the ray to (5.5, 64.95) clears the wall top and ends in the air above the slab')
  assert.equal(reallySeen(world, eye, T), false, 'no ray over the wall comes down to y 64.5 before x 6')
  assert.equal(visible(bot, eye, T), false)
  bot.entity.position = eye.offset(0, -los.EYE, 0)
  assert.equal(los.canSee(bot, world.getBlock(T)), false)
  // the wall gone: seen; seen from above-behind as well
  world.setBlockStateId(new Vec3(4, 64, 0), 0)
  assert.equal(visible(bot, eye, T), true)
  assert.equal(visible(bot, new Vec3(7.5, 66.2, 0.5), T), true)
})

for (const [label, name, props] of TARGETS) {
  test(`${label} behind a wall: both paths agree, every "seen" is a real hit, and it is seen in the open`, () => {
    const { world, bot } = walled(name, props)
    assert.ok(los.shapeAims(world.getBlock(T).shapes), `${label} is a partial shape`)
    let n = 0, seen = 0
    for (const eye of eyesAround(world, T, { radius: 4.5, step: 0.5, ystep: 0.35 })) {
      if (eye.x >= 4) continue   // the wall side only
      const now = visible(bot, eye, T)
      n++; seen += now
      if (now) assert.ok(reallySeen(world, eye, T), `${label}: "seen" from ${eye} with no ray reaching its hitbox`)
    }
    assert.ok(n > 150 && seen > 0, `${n} eyes, ${seen} seen`)
    // no wall: from a standing eye two blocks away (west, north, east), it is in view
    for (const z of [-1, 0, 1]) world.setBlockStateId(new Vec3(4, 64, z), 0)
    for (const eye of [new Vec3(2.5, 65.62, 0.5), new Vec3(5.5, 65.62, -2.5), new Vec3(7.5, 65.62, 0.5)]) {
      assert.equal(visible(bot, eye, T), true, `${label} in the open from ${eye}`)
    }
    void seen
  })
}

test('the old false views across all the partial shapes behind the wall: many, and none survives', () => {
  let oldFalse = 0
  for (const [label, name, props] of TARGETS) {
    const { world, bot } = walled(name, props)
    for (const eye of eyesAround(world, T, { radius: 4.5, step: 0.5, ystep: 0.35 })) {
      if (eye.x >= 4 || !oldRule(world, eye, T)) continue
      if (visible(bot, eye, T)) assert.ok(reallySeen(world, eye, T), `${label}: "seen" from ${eye} with no real hit`)
      else if (!truth(world, eye, T)) oldFalse++
    }
  }
  assert.ok(oldFalse >= 20, `${oldFalse} false views under the old rule`)
})

test('full cubes and shapeless targets (air, torch, sapling, wheat, water) keep the old rule exactly', () => {
  for (const [name, props] of [['stone', {}], ['oak_planks', {}], ['air', {}], ['torch', {}], ['oak_sapling', { stage: 0 }], ['wheat', { age: 3 }], ['water', { level: 0 }], ['short_grass', {}]]) {
    const { world, bot } = walled(name, props)
    if (name === 'oak_sapling' || name === 'wheat' || name === 'short_grass') world.setBlockStateId(new Vec3(5, 63, 0), sid(name === 'wheat' ? 'farmland' : 'dirt', name === 'wheat' ? { moisture: 7 } : {}))
    let n = 0, t = 0, f = 0
    for (const eye of eyesAround(world, T, { radius: 4.5, step: 0.5, ystep: 0.35 })) {
      const now = visible(bot, eye, T)
      assert.equal(now, oldRule(world, eye, T), `${name}: verdict changed at ${eye}`)
      n++; if (now) t++; else f++
    }
    assert.ok(n > 300 && t > 0 && f > 0, `${name}: ${n} eyes, ${t} seen, ${f} hidden`)
    // clear in front: seen; behind a two-high wall from a standing eye: not seen
    assert.equal(visible(bot, new Vec3(7.5, 65.62, 0.5), T), true, `${name} in the open`)
    for (const z of [-1, 0, 1]) world.setBlockStateId(new Vec3(4, 65, z), sid('stone'))
    assert.equal(visible(bot, new Vec3(2.5, 65.62, 0.5), T), false, `${name} behind a two-high wall`)
  }
})

test('shapeAims: every aim point is strictly inside a collision box clipped to the voxel; full cube, [] and junk give null', () => {
  assert.equal(los.shapeAims([[0, 0, 0, 1, 1, 1]]), null)
  assert.equal(los.shapeAims([]), null)
  assert.equal(los.shapeAims(undefined), null)
  assert.equal(los.shapeAims('block'), null)
  assert.equal(los.shapeAims([[0, 0, 0, 1, 0, 1]]), null, 'a zero-height box (nothing to aim into)')
  assert.equal(los.shapeAims([[0, 1, 0, 1, 1.5, 1]]), null, 'only above the voxel (fence top half): no aim point inside the voxel')
  const names = ['chest', 'hopper', 'stone_slab', 'oak_fence', 'oak_trapdoor', 'red_bed', 'oak_stairs', 'campfire', 'cobblestone_wall', 'white_carpet', 'lantern', 'lectern', 'cauldron', 'oak_door', 'iron_bars', 'glass_pane', 'snow', 'soul_sand', 'anvil', 'bell']
  let checked = 0
  for (const n of names) {
    const b = R.blocksByName[n]
    for (let s = b.minStateId; s <= b.maxStateId; s++) {
      const shapes = PBlock.fromStateId(s, 0).shapes
      const a = los.shapeAims(shapes)
      if (!shapes.length || (shapes.length === 1 && shapes[0].join() === '0,0,0,1,1,1')) { assert.equal(a, null); continue }
      assert.ok(a instanceof Float64Array && a.length % 3 === 0 && a.length <= 3 * 15 * 4, `${n} state ${s}: ${a && a.length}`)
      assert.equal(los.shapeAims(shapes), a, 'cached per shapes array')
      for (let i = 0; i < a.length; i += 3) {
        const [x, y, z] = [a[i], a[i + 1], a[i + 2]]
        assert.ok(x > 0 && x < 1 && y > 0 && y < 1 && z > 0 && z < 1, `${n}: aim ${x},${y},${z} outside the voxel`)
        assert.ok(shapes.some(sh => x > sh[0] && x < sh[3] && y > sh[1] && y < Math.min(1, sh[4]) && z > sh[2] && z < sh[5]), `${n}: aim ${x},${y},${z} not strictly inside a box`)
      }
      checked++
    }
  }
  assert.ok(checked > 500, `${checked} partial states checked`)
})

test('mock worlds: blocks with no shapes property, shapes: [], a throwing blockAt, a bare { world } view all keep the clear-segment rule', () => {
  // a world whose raycast never hits: the old rule says "seen" for every target; with no collision shape known, so does the new one
  const clear = { raycast: () => null }
  const eye = new Vec3(0.5, 65.62, 0.5), pos = new Vec3(4, 64, 0)
  for (const blockAt of [() => ({ name: 'chest', position: pos }), () => ({ name: 'chest', position: pos, shapes: [] }), () => null, () => { throw new TypeError('pos.floored is not a function') }, undefined]) {
    const bot = { world: clear, entity: { position: new Vec3(0.5, 64, 0.5) } }
    if (blockAt) bot.blockAt = blockAt
    assert.equal(los.blockVisibleFrom(bot, eye, pos), true)
    assert.equal(los.canSee(bot, pos), true)
  }
  // a bare { world } view (brain/memory/world/observer.js sampleView) with getBlock: shapes come from it. A real chest there, a
  // raycast that misses everything: that miss proves nothing, and the strict rays (which also miss) say "not seen"
  const chest = PBlock.fromStateId(sid(...CHEST()), 0)
  assert.equal(los.blockVisibleFrom({ world: { raycast: () => null, getBlock: () => chest } }, eye, pos), false)
  // and a raycast that does hit the chest voxel is a view
  assert.equal(los.blockVisibleFrom({ world: { raycast: () => ({ position: pos.clone() }), getBlock: () => chest } }, eye, pos), true)
  // the eye inside the target's own cell: nothing can stand between, seen as before
  assert.equal(los.blockVisibleFrom({ world: { raycast: () => null, getBlock: () => chest } }, new Vec3(4.5, 64.95, 0.5), pos), true)
})

test('the target shape never comes from bot.blockAt (the bot\'s perception: reading an unseen block there is x-ray), on either path', () => {
  const { world, bot } = walled('stone_slab', { type: 'bottom', waterlogged: false })
  let reads = 0
  const at = bot.blockAt
  bot.blockAt = (p) => { reads++; return at(p) }
  const eyes = [new Vec3(2.5, 66, 0.5), new Vec3(7.5, 65.62, 0.5), new Vec3(2.5, 65.62, 0.5)]
  const { fast, slow } = onBothPaths(bot, () => eyes.map(e => los.blockVisibleFrom(bot, e, T)))
  assert.deepEqual(fast, [false, true, false])
  assert.deepEqual(slow, fast)
  assert.equal(reads, 0)
})

test('stock fast path: a column memo shared over a pass, a live block change and a { world: view } caller all give the right verdict', () => {
  const { world, bot } = walled('stone_slab', { type: 'bottom', waterlogged: false })
  const eye = new Vec3(2.5, 66, 0.5), open = new Vec3(7.5, 65.62, 0.5)
  const view = los.fastRayWorld(bot), memo = los.columnMemo(view)
  for (let i = 0; i < 5; i++) { assert.equal(los.blockVisibleFrom(bot, eye, T, memo), false); assert.equal(los.blockVisibleFrom(bot, open, T, memo), true) }
  // the observer's form: blockVisibleFrom({ world: view }, ...) with its own memo
  assert.equal(los.blockVisibleFrom({ world: view }, eye, T, memo), false)
  assert.equal(los.blockVisibleFrom({ world: view }, open, T, memo), true)
  // the target changes state between calls (chest -> stone -> air -> slab): the per-state tables follow the live state id
  world.setBlockStateId(T, sid('stone'))
  assert.equal(los.blockVisibleFrom(bot, eye, T), oldRule(world, eye, T), 'full cube: old rule')
  world.setBlockStateId(T, 0)
  assert.equal(los.blockVisibleFrom(bot, eye, T), true, 'air: a clear segment is a view, as before')
  world.setBlockStateId(T, sid('stone_slab', { type: 'bottom', waterlogged: false }))
  assert.equal(los.blockVisibleFrom(bot, eye, T), false, 'slab hidden behind the wall')
  world.setBlockStateId(T, sid('stone_slab', { type: 'top', waterlogged: false }))
  assert.equal(los.blockVisibleFrom(bot, eye, T), true, 'a top slab sticks up past the wall top')
  assert.ok(reallySeen(world, eye, T))
  world.setBlockStateId(T, sid(...CHEST()))
  assert.equal(los.blockVisibleFrom(bot, eye, T), reallySeen(world, eye, T), 'chest: what the real rays say (its top is in view over the wall)')
})

// ---- bug 2: ensureLineOfSight never lets the walk escalate ----

test('ensureLineOfSight passes { escalate: false } to tryGoto (and a 3-argument tryGoto still works)', async () => {
  const { world, bot, set } = scene()
  set(5, 64, 0, ...CHEST())
  for (const z of [-1, 0, 1]) for (const y of [64, 65, 66]) set(3, y, z, 'stone')
  bot.entity.position = new Vec3(0.5, 64, 0.5)
  const calls = []
  const goals = { GoalBlock: class { constructor(x, y, z) { Object.assign(this, { x, y, z }) } } }
  const tryGoto = async (goal, ...rest) => { calls.push(rest); bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5); return { ok: true } }
  assert.equal(await los.ensureLineOfSight({ bot, goals, tryGoto, target: world.getBlock(new Vec3(5, 64, 0)) }), true)
  assert.ok(calls.length >= 1)
  for (const c of calls) assert.deepEqual(c[2], { escalate: false }, JSON.stringify(c))
  // a stub that only takes (goal, label, ms) is unaffected by the 4th argument
  bot.entity.position = new Vec3(0.5, 64, 0.5)
  const three = async (goal, label, ms) => { assert.equal(typeof ms, 'number'); bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5); return { ok: true } }
  assert.equal(three.length, 3)
  assert.equal(await los.ensureLineOfSight({ bot, goals, tryGoto: three, target: new Vec3(5, 64, 0) }), true)
})

// Real mineflayer-pathfinder planner + prismarine-physics (test/nav.helpers.js via test/reach.helpers.js) with nav's production
// default escalate: true, a stateful bot.dig/placeBlock and a tryGoto shaped like join.js's (opts forwarded to nav.goto).
// A chest sits in a sealed cobblestone room; the only cells that see it are inside. The walk must give up, not dig in.
const { setup } = require('./reach.helpers')
const ROOM = (sim) => {
  sim.floor(-10, -10, 20, 10, 63)
  for (let y = 64; y <= 66; y++) for (let x = 7; x <= 13; x++) for (let z = -3; z <= 3; z++) {
    if (x === 7 || x === 13 || z === -3 || z === 3 || y === 66) sim.set(x, y, z, 'cobblestone')
  }
  sim.set(11, 64, 0, 'chest', { facing: 'west', type: 'single', waterlogged: false })
}
async function walkToSee(context, forwardOpts) {
  const r = await setup(ROOM, { items: { cobblestone: 16, iron_pickaxe: 1 }, pos: [0.5, 64, 0.5] })
  context.after(() => r.close())
  const { sim, bot, nav } = r
  const walks = []
  const tryGoto = async (goal, label, ms = 45000, opts = {}) => {
    const o = forwardOpts ? opts : {}   // forwardOpts false: the opts are dropped, as the 3-argument call did before the fix
    const walk = { label, goal: [goal.x, goal.y, goal.z], escalate: o.escalate, from: sim.ticks }
    walks.push(walk)
    const res = await nav.goto(goal, { label, ms: Math.min(ms, 8000), ...o })
    Object.assign(walk, { ok: res.ok, err: res.err, ticks: sim.ticks - walk.from })
    return res
  }
  const target = bot.blockAt(new Vec3(11, 64, 0))
  assert.equal(target.name, 'chest')
  assert.equal(los.canSee(bot, target), false, 'sealed in: not visible from outside')
  assert.ok(los.viewpoints(bot, target.position).length > 0, 'there are viewpoints, all inside the room')
  let res
  los.ensureLineOfSight({ bot, goals: require('./nav.helpers').goals, tryGoto, target }).then(v => { res = v }, e => { res = e })
  await sim.run(() => res !== undefined, 20000)
  return { res, r, walks, sim }
}

test('real physics: ensureLineOfSight on a chest inside a sealed cobblestone room digs 0 blocks (nav escalates by default)', async context => {
  const { res, r, walks } = await walkToSee(context, true)
  assert.equal(res, false, 'no plain walk reaches a viewpoint: it says so')
  assert.deepEqual(r.log.dug, [], 'dug nothing')
  assert.deepEqual(r.log.placed, [], 'placed nothing')
  assert.ok(walks.length >= 1 && walks.every(w => w.escalate === false), JSON.stringify(walks))
  assert.ok(walks.every(w => w.ok === false && w.err), 'each plain walk to a cell inside the room really failed: ' + JSON.stringify(walks))
  assert.ok(walks.every(w => w.goal[0] > 7 && w.goal[0] < 13 && Math.abs(w.goal[2]) < 3), 'and every viewpoint tried was inside the room')
})

test('real physics control: the same walk with the opts dropped (the pre-fix call) escalates and digs through the wall', async context => {
  const { res, r, walks } = await walkToSee(context, false)
  assert.ok(walks.every(w => w.escalate === undefined))
  assert.ok(r.log.dug.length > 0, 'the harness does dig when escalation is allowed: ' + JSON.stringify(r.log.dug))
  assert.ok(r.log.dug.some(s => s.startsWith('cobblestone@')), 'through the player wall')
  void res
})
