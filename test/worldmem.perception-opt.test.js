'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Vec3 } = require('vec3')
const W = require('../brain/memory/world')
const { createObserver } = require('../brain/memory/world/observer')
const los = require('../brain/los')
const { run, makeBot, buildOccludedCave } = require('../tools/worldmem-perception-bench')

for (const name of ['open', 'cave', 'dense', 'churn']) {
  test(name + ' matches stock cells and counters after every moving sample', () => {
    const opts = { steps: 16, profile: true }
    const before = run(name, { ...opts, reference: true })
    const after = run(name, opts)
    assert.equal(after.digest, before.digest)
    assert.ok(after.reads < before.reads, 'exercise the optimized reader')
  })
}

function cave(t, username = 'Bench', worldId = 'opt-cave') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wm-opt-'))
  const pw = buildOccludedCave()
  const bot = makeBot(pw.world, { username, pos: [0.5, 63, 0.5] })
  let time = 1800000000000
  const now = () => time
  const api = { worldId, now }
  const { mem } = W.attach({ bot, api, dir, observe: false, legacy: false })
  t.after(() => {
    W.unregister(dir, mem)
    mem.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const obs = createObserver({ bot, mem, now, cfg: { rays: 1500, budgetMs: Infinity } })
  function sample() {
    time += 2000
    obs.sample()
    assert.equal(obs.stats.errors, 0, obs.stats.lastError)
  }
  return { bot, pw, mem, sample }
}

test('A wall hides mining until the vein is exposed again', t => {
  const { bot, pw, mem, sample } = cave(t)
  sample()
  assert.equal(mem.recall({ resource: 'iron' }).verdict, 'available')
  assert.equal(mem.recall({ resource: 'diamond' }).verdict, 'unseen', 'buried diamond must stay unseen')
  assert.equal(mem.recall({ resource: 'emerald' }).verdict, 'unseen', 'dark alcove emerald must stay unseen')
  assert.equal(mem.data.cells['overworld|6|64|3'], undefined, 'buried iron behind exposed vein must stay unseen')

  // The independent memory check still rejects a hidden sight report.
  const eye = los.eyeOf(bot)
  const rHidden = mem.observeBlock({ pos: { x: 6, y: 64, z: 3 }, name: 'iron_ore', via: 'sight', eye })
  assert.equal(rHidden.ok, false)
  assert.equal(rHidden.code, 'unfair')

  // Place a wall without moving the viewer.
  assert.equal(mem.observeBlock({ pos: { x: 5, y: 64, z: 3 }, name: 'iron_ore', via: 'sight', eye }).ok, true)
  pw.setBlock(4, 64, 3, 'stone', { bl: 0, sl: 0 })
  pw.setBlock(4, 65, 3, 'stone', { bl: 0, sl: 0 })
  pw.setBlock(4, 64, 4, 'stone', { bl: 0, sl: 0 })
  pw.setBlock(5, 64, 2, 'stone', { bl: 0, sl: 0 })
  pw.setBlock(5, 63, 3, 'stone', { bl: 0, sl: 0 })
  const rNowBlocked = mem.observeBlock({ pos: { x: 5, y: 64, z: 3 }, name: 'iron_ore', via: 'sight', eye })
  assert.equal(rNowBlocked.ok, false, 'newly occluded block must be refused immediately at same eye')
  assert.equal(rNowBlocked.code, 'unfair')

  // Mine (5, 64, 3) behind the stone screen -> must NOT be learned as depleted (no x-ray depletion!)
  pw.setBlock(5, 64, 3, 'air', { bl: 12, sl: 0 })
  sample()
  assert.equal(mem.data.cells['overworld|5|64|3'].st, 'p', 'mined behind screen must remain believed present')

  // Break the stone screen -> next sample immediately learns (5, 64, 3) is depleted AND discovers newly exposed (6, 64, 3)!
  pw.setBlock(4, 64, 3, 'air', { bl: 12, sl: 0 })
  pw.setBlock(4, 65, 3, 'air', { bl: 12, sl: 0 })
  pw.setBlock(4, 64, 4, 'air', { bl: 12, sl: 0 })
  pw.setBlock(5, 64, 2, 'air', { bl: 12, sl: 0 })
  pw.setBlock(5, 63, 3, 'air', { bl: 12, sl: 0 })
  sample()
  assert.equal(mem.data.cells['overworld|5|64|3'].st, 'd', 'depletion learned immediately once screen removed')
  assert.equal(mem.data.cells['overworld|6|64|3']?.st, 'p', 'newly exposed continuation discovered once screen removed')
})

test('Movement, lighting and custom block readers take effect immediately', t => {
  const { bot, pw, mem, sample } = cave(t)
  // Move near dark alcove; emerald at (-10, 64, 2) is in view geometry-wise if light were on, but alcove has light=0
  bot.entity.position = new Vec3(-7.5, 63, 0.5)
  sample()
  assert.equal(mem.recall({ resource: 'emerald' }).verdict, 'unseen', 'unlit emerald must stay unseen')

  // Light the air in front of emerald in ChunkColumn -> immediately discovered!
  pw.setLightBox(-10, 63, -1, -9, 65, 1, 12, 0)
  sample()
  assert.equal(mem.recall({ resource: 'emerald' }).verdict, 'available', 'lit emerald is discovered')

  // Override bot.blockAt after attach() to simulate global darkness -> verifySight detects override and refuses sight!
  const orig = bot.blockAt
  bot.blockAt = (p) => { const b = orig(p); return b && { ...b, light: 0, skyLight: 0 } }
  const eye = los.eyeOf(bot)
  const r = mem.observeBlock({ pos: { x: -10, y: 64, z: 2 }, name: 'emerald_ore', via: 'sight', eye })
  assert.equal(r.ok, false, 'custom bot.blockAt darkness override must still be respected')
  bot.blockAt = orig
})

test('Unloaded ore stays known until reloaded and visibly depleted', t => {
  const { pw, mem, sample } = cave(t)
  sample()
  // Unload chunk (0,0) containing (5,64,3): must report unloaded, NOT depleted
  pw.unload(0, 0)
  sample()
  assert.equal(mem.recall({ resource: 'iron' }).verdict, 'unloaded')
  assert.equal(mem.data.cells['overworld|5|64|3'].st, 'p')

  // Reload chunk with (5,64,3) now air: next sample must immediately see the change (no stale chunk cache!)
  pw.reload(0, 0)
  pw.setBlock(5, 64, 3, 'air', { bl: 12, sl: 0 })
  sample()
  assert.equal(mem.data.cells['overworld|5|64|3'].st, 'd')
})

test('custom block and raycast readers remain authoritative', t => {
  const { bot, mem, sample } = cave(t)
  const world = bot.world
  let rays = 0
  world.raycast = () => { rays++; return null }
  sample()
  assert.equal(rays, 1500)
  assert.deepEqual(Object.keys(mem.data.cells), [])
  delete world.raycast

  // A custom reader can mask the whole scene, including nominal air.
  const wall = world.getBlock(new Vec3(6, 66, 5))
  let reads = 0
  world.getBlock = () => { reads++; return wall }
  sample()
  assert.equal(reads, 1500)
  assert.deepEqual(Object.keys(mem.data.cells), [])
  delete world.getBlock
  sample()
  assert.equal(mem.recall({ resource: 'iron' }).verdict, 'available')
})

test('two observers at identical coordinates keep independent views', t => {
  const a = cave(t), b = cave(t, 'Other', 'other-cave')
  b.pw.unload(0, 0)
  a.sample()
  b.sample()
  assert.equal(a.mem.recall({ resource: 'iron' }).verdict, 'available')
  assert.equal(b.mem.recall({ resource: 'iron' }).verdict, 'unseen')
  a.pw.unload(0, 0)
  b.pw.reload(0, 0)
  b.sample()
  a.sample()
  assert.equal(a.mem.recall({ resource: 'iron' }).verdict, 'unloaded')
  assert.equal(b.mem.recall({ resource: 'iron' }).verdict, 'available')
})

// ---- exact parity of the fast observer path on partial shapes, live edits and overrides ----
const R = require('../brain/memory/world/rules')
const { makePrismarineWorld } = require('../tools/worldmem-perception-bench')
const PRegistry = require('prismarine-registry')('1.21.6')
const PBlock = require('prismarine-block')(PRegistry)
const stateOf = (name, props) => PBlock.fromProperties(name, props || {}, 0).stateId

// ores and logs behind and between every awkward shape: a player sees past a slab's empty half, a fence's gaps, glass...
function partialScene() {
  const pw = makePrismarineWorld(-2, 1, -2, 1, { skyLight: 15, blockLight: 0 })
  pw.fill(-24, 60, -24, 23, 62, 23, 'stone', { bl: 0, sl: 0 })
  pw.fill(-24, 63, -24, 23, 63, 23, 'grass_block', { bl: 0, sl: 15 })
  pw.setLightBox(-24, 64, -24, 23, 80, 23, 0, 15)
  const shapes = [['stone_slab', { type: 'bottom' }], ['stone_slab', { type: 'top' }], ['oak_stairs', { facing: 'north', half: 'bottom', shape: 'straight' }],
    ['oak_fence', { east: true, west: true }], ['cobblestone_wall', {}], ['glass', {}], ['glass_pane', { north: true, south: true }], ['iron_bars', {}],
    ['chest', { facing: 'south' }], ['oak_door', { half: 'lower', facing: 'east', open: false }], ['oak_door', { half: 'lower', facing: 'east', open: true }],
    ['oak_trapdoor', { half: 'top', open: false }], ['oak_trapdoor', { open: true, facing: 'west' }], ['red_bed', { part: 'foot' }], ['white_carpet', {}],
    ['snow', { layers: 4 }], ['ladder', { facing: 'north' }], ['torch', {}], ['lantern', {}], ['water', {}], ['lava', {}], ['oak_leaves', {}], ['hopper', {}],
    ['flower_pot', {}], ['cauldron', {}], ['anvil', {}], ['scaffolding', {}], ['end_rod', {}], ['campfire', { lit: true }], ['short_grass', {}], ['cobweb', {}]]
  const ores = ['iron_ore', 'coal_ore', 'copper_ore', 'diamond_ore', 'oak_log', 'gold_ore', 'chest', 'crafting_table', 'furnace', 'magma_block']
  let i = 0
  for (let a = -20; a <= 20; a += 3) for (let b = -20; b <= 20; b += 4) {
    if (Math.abs(a) < 3 && Math.abs(b) < 3) continue
    const [name, props] = shapes[i % shapes.length]
    const y = 64 + (i % 3)
    pw.world.setBlockStateId(new Vec3(a, y, b), stateOf(name, props))           // the screen
    pw.setBlock(a + Math.sign(a || 1), y, b, ores[i % ores.length], { bl: 0, sl: 15 })   // what may or may not be seen behind it
    pw.setBlock(a + Math.sign(a || 1), y + 1, b, ores[(i + 3) % ores.length], { bl: 0, sl: 15 })
    i++
  }
  return pw
}

function runObserver(pw, { reference, steps, edit, blockAt, rays = 400 }) {
  const bot = makeBot(pw.world)
  if (blockAt) bot.blockAt = blockAt(pw.world)
  if (reference) pw.world.raycast = pw.world.raycast.bind(pw.world)       // the public stock path, as the bench's --reference does
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wm-parity-'))
  let time = 1800000000000
  const now = () => time
  const { mem } = W.attach({ bot, api: { worldId: 'parity', now }, dir, observe: false, legacy: false })
  const trace = []
  try {
    const obs = createObserver({ bot, mem, now, cfg: { rays, budgetMs: Infinity } })
    for (let i = 0; i < steps; i++) {
      time += 2000
      bot.entity.position = new Vec3(Math.cos(i * 0.7) * 9, 64, Math.sin(i * 0.5) * 9)
      if (edit) edit(pw, i)
      obs.sample()
      assert.equal(obs.stats.errors, 0, obs.stats.lastError)
      trace.push(JSON.stringify([mem.data.cells, obs.stats]))
    }
    return trace
  } finally {
    if (reference) delete pw.world.raycast
    W.unregister(dir, mem); mem.dispose(); fs.rmSync(dir, { recursive: true, force: true })
  }
}

// live edits between samples: screens opened and closed, ores mined and placed, a column unloaded and reloaded
function edits(pw, i) {
  if (i % 4 === 1) pw.world.setBlockStateId(new Vec3(-17, 64, -20), stateOf('air'))
  if (i % 4 === 3) pw.world.setBlockStateId(new Vec3(-17, 64, -20), stateOf('oak_door', { half: 'lower', facing: 'east', open: i % 8 === 3 }))
  if (i % 5 === 2) pw.setBlock(-16, 64, -20, i % 10 === 2 ? 'air' : 'diamond_ore')
  if (i % 6 === 4) pw.world.setBlockStateId(new Vec3(4, 64, 0), stateOf(['stone_slab', 'glass', 'oak_fence', 'air'][(i / 6 | 0) % 4]))
  if (i === 7) pw.unload(-1, -1)
  if (i === 9) pw.reload(-1, -1)
}

test('observer: the fast path records exactly what the stock path records, through partial shapes and live edits', () => {
  const steps = 14
  const fast = runObserver(partialScene(), { steps, edit: edits })
  const ref = runObserver(partialScene(), { steps, edit: edits, reference: true })
  assert.equal(fast.length, ref.length)
  for (let i = 0; i < steps; i++) assert.equal(fast[i], ref[i], 'sample ' + i)
  const cells = JSON.parse(fast[steps - 1])[0]
  assert.ok(Object.keys(cells).length > 20, 'the scene shows plenty: ' + Object.keys(cells).length)
})

test('observer: a custom bot.blockAt is consulted and its answers are used (the fast readers step aside)', () => {
  let calls = 0
  const relabel = (world) => (p) => { calls++; const b = world.getBlock(p); if (b && b.name === 'iron_ore') b.name = 'gold_ore'; return b }
  const plain = runObserver(partialScene(), { steps: 4, rays: 200 })
  const custom = runObserver(partialScene(), { steps: 4, rays: 200, blockAt: relabel })
  assert.ok(calls > 0)
  const last = (t) => JSON.parse(t[t.length - 1])[0]
  const kinds = (c) => new Set(Object.values(c).map(r => r.k))
  assert.ok(kinds(last(plain)).has('iron_ore'))
  assert.notDeepEqual(last(custom), last(plain), 'the relabelled names are what is recorded')
})

test('classify: memoized answers equal the patterns, and a caller editing its answer changes nothing', () => {
  const names = [...Object.keys(PRegistry.blocksByName), ...Object.keys(PRegistry.itemsByName), '', 'iron_ore', 'deepslate_iron_ore', 'ancient_debris',
    'nether_gold_ore', 'pale_oak_log', 'water', 'lava', 'red_shulker_box', 'shulker_box', 'chipped_anvil', 'white_bed', 'beetroots', 'stone', 'IRON_ORE']
  const expect = (n) => {
    if (/^(deepslate_)?(coal|iron|copper|gold|redstone|lapis|diamond|emerald)_ore$|^nether_(gold|quartz)_ore$|^ancient_debris$/.test(n)) return 'resource'
    if (/_log$/.test(n) && /^(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|pale_oak)_log$/.test(n)) return 'resource'
    return null
  }
  for (let round = 0; round < 2; round++) {
    for (const n of names) {
      const a = R.classify(n), b = R.classify(n)
      assert.deepStrictEqual(a, b)
      if (a) {
        assert.notStrictEqual(a, b, 'a fresh object for every caller')
        a.cat = 'tampered'; a.r = 'tampered'
        assert.deepStrictEqual(R.classify(n), b, 'the cache is not changed by a caller')
        assert.ok(!Object.isFrozen(b), 'callers may still edit their own copy')
      }
      if (expect(n)) assert.equal(b && b.cat, expect(n), n)
    }
  }
  assert.deepStrictEqual(R.classify('deepslate_iron_ore'), { cat: 'resource', r: 'iron' })
  assert.deepStrictEqual(R.classify('ancient_debris'), { cat: 'resource', r: 'ancient_debris' })
  assert.deepStrictEqual(R.classify('lava'), { cat: 'hazard', r: 'lava', h: 'lava' })
  assert.deepStrictEqual(R.classify('red_bed'), { cat: 'bed', r: 'bed' })
  assert.equal(R.classify('stone'), null); assert.equal(R.classify(''), null); assert.equal(R.classify(null), null); assert.equal(R.classify(7), null)
  // bounded: thousands of odd names do not grow it without end, and answers stay right after it is cleared
  for (let i = 0; i < 10000; i++) R.classify('junk_' + i)
  assert.deepStrictEqual(R.classify('iron_ore'), { cat: 'resource', r: 'iron' })
  assert.equal(R.classify('junk_5'), null)
})
