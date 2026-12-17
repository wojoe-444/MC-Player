const test = require('node:test')
const assert = require('node:assert')
const { Vec3 } = require('vec3')
const { mockBot } = require('./mock-bot')
const los = require('../brain/los')
const safehand = require('../brain/safehand')
const furnaceMod = require('../brain/furnace')
const config = require('../brain/furnace-config.json')

// a corridor floor at y=63 from x=0..10, bot standing at (1,64,0), chest at (6,64,0)
function corridor() {
  const bot = mockBot({ pos: [1, 64, 0] })
  for (let x = -2; x <= 12; x++) for (let z = -3; z <= 3; z++) bot.setBlock(x, 63, z, 'stone')
  return bot
}

test('clear ray: a chest down the corridor is visible, a stone wall in front hides it, a glass-free gap lets it through', () => {
  const bot = corridor()
  bot.addChest(6, 64, 0, 27, {})
  assert.strictEqual(los.canSee(bot, bot.blockAt(new Vec3(6, 64, 0))), true)
  bot.setBlock(3, 64, 0, 'stone'); bot.setBlock(3, 65, 0, 'stone')
  assert.strictEqual(los.canSee(bot, bot.blockAt(new Vec3(6, 64, 0))), false, 'wall between the eye and the chest')
})

test('a mob behind a 1-block wall is not visible; in the open it is (acceptance test)', () => {
  const bot = corridor()
  const mob = { id: 5, name: 'zombie', type: 'hostile', position: new Vec3(5.5, 64, 0.5), height: 1.95 }
  assert.strictEqual(los.canSee(bot, mob), true)
  bot.setBlock(3, 64, 0, 'stone'); bot.setBlock(3, 65, 0, 'stone')
  assert.strictEqual(los.canSee(bot, mob), false)
  // taller wall not needed: a single block at head height is enough to hide the head, feet are still seen only if not blocked
  bot.setBlock(3, 66, 0, 'stone')
  assert.strictEqual(los.canSee(bot, mob), false)
})

test('ensureLineOfSight walks to a viewpoint when the first spot is blocked', async () => {
  const bot = corridor()
  bot.addChest(6, 64, 0, 27, {})
  for (const z of [-1, 0, 1]) { bot.setBlock(3, 64, z, 'stone'); bot.setBlock(3, 65, z, 'stone') }   // wall across the corridor
  // the chest is also open from the other side of the wall
  const ok = await los.ensureLineOfSight({ bot, goals: bot.goals, tryGoto: bot.tryGoto, target: bot.blockAt(new Vec3(6, 64, 0)) })
  assert.strictEqual(ok, true)
  assert.ok(los.canSee(bot, bot.blockAt(new Vec3(6, 64, 0))), 'can see the chest after repositioning')
  assert.ok(bot.entity.position.x !== 1.5 || bot.entity.position.z !== 0.5, 'actually moved')
})

test('furnace work refuses a chest it cannot get a clear view of (no open, no take)', async () => {
  const bot = mockBot({ pos: [-1045, 128, 2276] })
  bot.give('stone_sword')
  for (const u of config.stations.flatMap(s => s.units)) bot.setBlock(...u.furnace, 'furnace')
  const chests = [[-1043, 131, 2274, { lava_bucket: 1 }], [-1043, 132, 2273, {}], [-1043, 128, 2273, { bucket: 4 }], [-1051, 154, 2323, {}], [-1051, 155, 2324, {}], [-1051, 151, 2324, {}], [-1051, 154, 2326, {}], [-1051, 155, 2325, {}], [-1051, 151, 2325, { bucket: 2 }]]
  for (const [x, y, z, items] of chests) bot.addChest(x, y, z, 27, items)
  // seal the station 1 fuel chest inside solid stone on every side
  for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) { const p = [-1043 + dx, 131 + dy, 2274 + dz]; if (!bot.blockAt(new Vec3(...p)).name.includes('chest')) bot.setBlock(...p, 'stone') }
  const sh = safehand({ bot })
  const ensure = (o) => los.ensureLineOfSight({ bot, goals: bot.goals, tryGoto: bot.tryGoto, ...o })
  const f = furnaceMod({ bot, say: () => {}, goals: bot.goals, tryGoto: bot.tryGoto, safehand: sh, config, stateFile: null, ensureLos: ensure })
  await f.plan(null)
  const s1 = f.snapshot().units.find(u => u.name === 'S1')
  assert.ok(s1.errors.some(e => /line of sight/.test(e)), JSON.stringify(s1.errors))
  assert.ok(!bot.actions.some(a => a[0] === 'open' && a[1] === '-1043,131,2274'), 'must not open a chest it cannot see')
})

// ---- the column-cached fast stock raycast (brain/los.js castCore) against prismarine-world's own WorldSync.raycast ----
// Real 1.21.6 registry, chunks and world; every result field compared: position, stateId, name, face and the exact intersect
// point (Object.is on every coordinate), on a field of partial-shape blocks, from inside blocks, along axes and diagonals.
const PRegistry = require('prismarine-registry')('1.21.6')
const PChunk = require('prismarine-chunk')(PRegistry)
const PWorld = require('prismarine-world')(PRegistry)
const PBlock = require('prismarine-block')(PRegistry)
const stockRaycast = require('prismarine-world/src/worldsync').prototype.raycast

function lcg(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296 } }
// Every state of the awkward shapes (slabs, stairs, fences, walls, panes, bars, chests, doors, trapdoors, beds, carpets, snow
// layers, ladders, torches, lanterns, pots, end rods, campfires, hoppers, cauldrons, anvils, scaffolding, glass, liquids...)
const PARTIAL = ['stone_slab', 'oak_slab', 'oak_stairs', 'stone_brick_stairs', 'oak_fence', 'nether_brick_fence', 'oak_fence_gate', 'cobblestone_wall',
  'glass_pane', 'iron_bars', 'chest', 'trapped_chest', 'ender_chest', 'oak_door', 'iron_door', 'oak_trapdoor', 'red_bed', 'white_carpet', 'snow',
  'ladder', 'torch', 'wall_torch', 'lantern', 'flower_pot', 'end_rod', 'campfire', 'hopper', 'cauldron', 'anvil', 'scaffolding', 'glass', 'water',
  'lava', 'oak_leaves', 'cactus', 'lectern', 'bell', 'brewing_stand', 'enchanting_table', 'daylight_detector', 'sculk_sensor', 'pointed_dripstone',
  'chain', 'lightning_rod', 'candle', 'sea_pickle', 'turtle_egg', 'composter', 'grindstone', 'stonecutter', 'short_grass', 'oak_sapling', 'rail',
  'redstone_wire', 'repeater', 'oak_sign', 'oak_wall_sign', 'skeleton_skull', 'conduit', 'piston_head', 'big_dripleaf', 'cocoa', 'mud', 'soul_sand',
  'honey_block', 'dirt_path', 'farmland', 'stone', 'deepslate', 'iron_ore', 'oak_log', 'tinted_glass', 'barrier', 'cobweb', 'powder_snow', 'bubble_column']
function partialStates() {
  const out = []
  for (const n of PARTIAL) {
    const b = PRegistry.blocksByName[n]; if (!b) continue
    const span = b.maxStateId - b.minStateId + 1, step = Math.max(1, Math.floor(span / 48))
    for (let s = b.minStateId; s <= b.maxStateId; s += step) out.push(s)
  }
  return out
}
function rayField(seed, { airShare = 0.6 } = {}) {
  const rand = lcg(seed)
  const world = new PWorld(null).sync
  for (let cx = -2; cx <= 1; cx++) for (let cz = -2; cz <= 1; cz++) world.setColumn(cx, cz, new PChunk({ minY: -64, worldHeight: 384 }))
  const states = partialStates()
  for (let x = -20; x < 20; x++) for (let z = -20; z < 20; z++) for (let y = 58; y < 72; y++) {
    if (rand() < airShare) continue
    world.setBlockStateId(new Vec3(x, y, z), states[(rand() * states.length) | 0])
  }
  const bot = { version: '1.21.6', registry: PRegistry, world, blockAt: (p) => world.getBlock(p), entity: { position: new Vec3(0.5, 64, 0.5), height: 1.8 } }
  return { bot, world, rand }
}
const view = (b) => b ? [b.position.x, b.position.y, b.position.z, b.stateId, b.name, b.face, b.intersect && b.intersect.x, b.intersect && b.intersect.y, b.intersect && b.intersect.z] : null
function sameHit(a, b, msg) { assert.deepStrictEqual(view(a), view(b), msg) }
function randomRay(rand) {
  const k = rand()
  const from = new Vec3(-18 + rand() * 36, 58 + rand() * 14, -18 + rand() * 36)
  if (k < 0.15) { from.x = Math.floor(from.x); from.y = Math.floor(from.y) }                // on voxel corners and faces
  else if (k < 0.2) { from.x = Math.floor(from.x) + 0.5; from.z = Math.floor(from.z) + 0.5 }
  let d
  const a = rand()
  if (a < 0.1) d = new Vec3([1, -1][(rand() * 2) | 0], 0, 0)                                  // along an axis
  else if (a < 0.2) d = new Vec3(0, [1, -1][(rand() * 2) | 0], 0)
  else if (a < 0.25) d = new Vec3(0, 0, -1)
  else if (a < 0.35) d = new Vec3(rand() - 0.5, 0, rand() - 0.5).normalize()                   // flat
  else if (a < 0.4) d = new Vec3(1, 1, 1).normalize()                                         // exact diagonal through edges and corners
  else d = new Vec3(rand() * 2 - 1, rand() * 2 - 1, rand() * 2 - 1).normalize()
  const range = [0, 0.5, 1, 4.2, 24, 40, rand() * 30][(rand() * 7) | 0]
  return { from, d, range }
}
const SOLIDISH = los.stateMatcher((b) => !!b && (b.boundingBox !== 'empty' || b.name === 'water' || b.name === 'lava'))

test('fast raycast: identical to WorldSync.raycast (hit, state, face, intersect) over 6000 rays through partial shapes', () => {
  for (const seed of [11, 12, 13]) {
    const { bot, world, rand } = rayField(seed)
    const fast = los.fastRayWorld(bot)
    assert.notStrictEqual(fast, world, 'the stock world gets the fast view')
    let hits = 0, partialHits = 0
    for (let i = 0; i < 2000; i++) {
      const { from, d, range } = randomRay(rand)
      const want = stockRaycast.call(world, from, d, range)
      const got = fast.raycast(from, d, range)
      sameHit(got, want, `seed ${seed} ray ${i} from ${from} dir ${d} range ${range}`)
      const wantM = stockRaycast.call(world, from, d, range, SOLIDISH)
      sameHit(fast.raycast(from, d, range, SOLIDISH), wantM, `matcher: seed ${seed} ray ${i}`)
      if (want) { hits++; if (!(want.shapes.length === 1 && want.shapes[0].join() === '0,0,0,1,1,1')) partialHits++ }
    }
    assert.ok(hits > 500 && partialHits > 200, `rays hit things (${hits}, partial ${partialHits})`)
  }
})

test('fast raycast: blockVisibleFrom, canSee and firstBlock equal the stock path for every target', () => {
  const { bot, world, rand } = rayField(21, { airShare: 0.8 })
  const answers = () => {
    const out = []
    const r = lcg(5)
    for (let i = 0; i < 400; i++) {
      const eye = new Vec3(-10 + r() * 20, 60 + r() * 10, -10 + r() * 20)
      const pos = new Vec3(Math.floor(-12 + r() * 24), Math.floor(58 + r() * 14), Math.floor(-12 + r() * 24))
      out.push(los.blockVisibleFrom(bot, eye, pos))
      bot.entity.position = eye.offset(0, -1.62, 0)
      out.push(los.canSee(bot, { position: pos.offset(0.5, 0, 0.5), height: 1.8 }))
      out.push(los.canSee(bot, world.getBlock(pos) || pos))
      out.push(los.viewpoints(bot, pos).map(String).join(';'))
    }
    return out
  }
  const fast = answers()
  world.raycast = function (...a) { return stockRaycast.apply(world, a) }     // an instance override: los takes the stock path
  assert.strictEqual(los.fastRayWorld(bot), world)
  const ref = answers()
  delete world.raycast
  assert.deepStrictEqual(fast, ref)
  assert.ok(fast.some(v => v === true) && fast.some(v => v === false))
  void rand
})

test('fast raycast: any override of the world or blockAt is obeyed at once, also through a view handed out earlier', () => {
  const { bot, world } = rayField(31)
  const eye = new Vec3(0.5, 66.62, 0.5), d = new Vec3(1, -0.4, 0.3).normalize()
  const held = los.fastRayWorld(bot)
  const want = stockRaycast.call(world, eye, d, 30)
  sameHit(held.raycast(eye, d, 30), want)
  // world.raycast replaced: fastRayWorld hands the world itself back, and canSee goes through the replacement
  let rays = 0
  world.raycast = () => { rays++; return null }
  assert.strictEqual(los.fastRayWorld(bot), world)
  assert.strictEqual(los.canSee(bot, { position: new Vec3(9, 60, 9), height: 1.8 }), true)
  assert.ok(rays > 0)
  delete world.raycast
  // world.getBlock replaced: a view held from before uses the replacement (stock raycast over the live getBlock)
  let reads = 0
  world.getBlock = (p) => { reads++; const b = new PBlock(PRegistry.blocksByName.stone.id, 0, 0); b.position = p.floored(); return b }
  const masked = held.raycast(eye, d, 30)
  assert.ok(reads > 0, 'the replaced getBlock is consulted')
  assert.ok(masked && masked.name === 'stone', 'and its answer is used')
  assert.strictEqual(los.fastRayWorld(bot), world)
  delete world.getBlock
  // getBlockStateId / getColumnAt replaced: no fast path either
  world.getBlockStateId = () => 1
  assert.strictEqual(los.fastRayWorld(bot), world)
  assert.strictEqual(los.fastNameReader(bot), null)
  delete world.getBlockStateId
  world.getColumnAt = function (p) { return Object.getPrototypeOf(world).getColumnAt.call(world, p) }
  assert.strictEqual(los.fastRayWorld(bot), world)
  delete world.getColumnAt
  // a custom bot.blockAt switches the state readers off (they would bypass it)
  const at = bot.blockAt
  bot.blockAt = (p) => { const b = world.getBlock(p); return b && { ...b, name: 'stone' } }
  assert.strictEqual(los.fastNameReader(bot), null)
  assert.strictEqual(los.fastDefReader(bot), null)
  bot.blockAt = at
  assert.notStrictEqual(los.fastNameReader(bot), null)
  sameHit(los.fastRayWorld(bot).raycast(eye, d, 30), want, 'back to the fast path once the overrides are gone')
  // an unmarked matcher is never cached per state: it runs on every block like before
  let asked = 0
  const posMatcher = (b) => { asked++; return b.position.x === 3 }
  const a = held.raycast(eye, new Vec3(1, 0, 0), 20, posMatcher)
  const before = asked
  const b2 = held.raycast(eye, new Vec3(1, 0, 0), 20, posMatcher)
  assert.ok(asked > before)
  sameHit(a, b2)
})

test('fast raycast: live setBlockStateId, unload and reload between calls are seen at once (#629: nothing stale)', () => {
  const { bot, world, rand } = rayField(41, { airShare: 0.85 })
  const fast = los.fastRayWorld(bot)
  const pick = () => {
    for (;;) {
      const { from, d } = randomRay(rand)
      const hit = stockRaycast.call(world, from, d, 30)
      if (hit) return { from, d, hit }
    }
  }
  const states = partialStates()
  for (let i = 0; i < 300; i++) {
    const { from, d, hit } = pick()
    sameHit(fast.raycast(from, d, 30), hit)
    // change the very block the ray stopped at: to air, to a random partial shape, to a liquid
    const next = [0, states[(rand() * states.length) | 0], PRegistry.blocksByName.water.defaultState][i % 3]
    world.setBlockStateId(hit.position, next)
    sameHit(fast.raycast(from, d, 30), stockRaycast.call(world, from, d, 30), 'after setBlockStateId')
    sameHit(fast.raycast(from, d, 30, SOLIDISH), stockRaycast.call(world, from, d, 30, SOLIDISH), 'matcher after setBlockStateId')
    assert.strictEqual(los.blockVisibleFrom(bot, from, hit.position), (() => {
      world.raycast = function (...a) { return stockRaycast.apply(world, a) }
      try { return los.blockVisibleFrom(bot, from, hit.position) } finally { delete world.raycast }
    })())
  }
  // a whole column unloaded and then reloaded as a different object
  const eye = new Vec3(-17.5, 64.62, -17.5), d = new Vec3(1, -0.05, 1).normalize()
  const before = stockRaycast.call(world, eye, d, 40)
  sameHit(fast.raycast(eye, d, 40), before)
  const col = world.getColumn(-1, -1)
  world.unloadColumn(-1, -1)
  sameHit(fast.raycast(eye, d, 40), stockRaycast.call(world, eye, d, 40), 'unloaded column: the ray passes it')
  const fresh = new PChunk({ minY: -64, worldHeight: 384 })
  for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) fresh.setBlockStateId(new Vec3(x, 64, z), PRegistry.blocksByName.oak_slab.defaultState)
  world.setColumn(-1, -1, fresh)
  const now = stockRaycast.call(world, eye, d, 40)
  sameHit(fast.raycast(eye, d, 40), now, 'reloaded column: the new object is read')
  world.setColumn(-1, -1, col)
  sameHit(fast.raycast(eye, d, 40), stockRaycast.call(world, eye, d, 40))
})
