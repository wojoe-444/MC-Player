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
