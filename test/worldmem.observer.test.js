// brain/memory/world observer (issue #448): the real observation source, driven against a deterministic voxel room with a real ray caster.
// Fair observation is the point: what a ray reaches is recorded, what is behind rock is not, and nothing asks the world "where is the diamond".
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), path = require('path')
const W = require('../brain/memory/world')
const { createObserver } = require('../brain/memory/world/observer')
const los = require('../brain/los')
const register = require('../brain/memory')
const { tmp, clock, room, fakeBot, Vec3 } = require('./worldmem.helpers')

const DENSE = { rays: 3000, budgetMs: 1e9 }
function scene() {
  const w = room()
  for (const [x, y, z] of [[3, 65, 0], [3, 65, 1], [3, 66, 0]]) w.set(x, y, z, 'iron_ore')
  w.set(4, 65, 0, 'iron_ore')                      // the vein goes on behind the wall: nobody can see it
  w.set(6, 65, 2, 'diamond_ore')                   // buried
  w.set(-3, 64, 0, 'coal_ore'); w.set(1, 63, 1, 'lava'); w.set(-2, 64, -2, 'chest')
  const bot = fakeBot(w), c = clock(), dir = tmp()
  const api = { worldId: 'level:7:room', now: c.now, statePath: (f) => path.join(dir, f), profile: { get: () => ({ name: 'OzoGo444', role: 'hillclimber', planner: { enabled: false, brief: false } }) } }
  const att = W.attach({ bot, api, dir, observe: false, legacy: false })
  const obs = createObserver({ bot, mem: att.mem, now: c.now, cfg: DENSE })
  return { w, bot, c, dir, api, mem: att.mem, obs, att }
}
const eyeOf = (bot) => los.eyeOf(bot)

test('rays record what is in view and nothing else: the exposed vein, the coal, the lava and the chest, not the vein behind the wall and not the buried diamond', () => {
  const { w, bot, mem, obs } = scene()
  obs.sample()
  const iron = mem.recall({ resource: 'iron', from: bot.entity.position })
  assert.strictEqual(iron.verdict, 'available'); assert.strictEqual(iron.sites[0].cells, 3, 'the three exposed blocks')
  assert.strictEqual(mem.data.cells['overworld|4|65|0'], undefined, 'the block behind the wall was never in view, even though it is part of the same vein and the follower tried it')
  assert.strictEqual(mem.recall({ resource: 'diamond' }).verdict, 'unseen'); assert.ok(!JSON.stringify(mem.data).includes('diamond'))
  assert.strictEqual(mem.recall({ resource: 'coal' }).verdict, 'available'); assert.strictEqual(mem.hazardsNear(bot.entity.position, 6)[0].kind, 'lava')
  assert.ok(mem.data.containers['overworld|-2|64|-2'], 'a chest in view is a known chest (contents unknown until it is opened)'); assert.strictEqual(mem.data.containers['overworld|-2|64|-2'].items, null)
  assert.strictEqual(w.calls.findBlocks, 0, 'bot.findBlocks is never used')
  // property: every recorded cell really had a clear line from the eye
  for (const key of Object.keys(mem.data.cells)) { const [, x, y, z] = key.split('|').map(Number); assert.ok(los.blockVisibleFrom(bot, eyeOf(bot), new Vec3(x, y, z)), 'recorded without a view: ' + key) }
  assert.strictEqual(mem.digest().rejected.unfair, 0, 'the observer never offers anything the door refuses')
})

test('the door is a second lock: an observation that claims sight of a hidden block is refused by the line-of-sight check, whoever sends it', () => {
  const { bot, mem } = scene()
  const e = eyeOf(bot)
  const r = mem.observeBlock({ pos: { x: 4, y: 65, z: 0 }, name: 'iron_ore', via: 'sight', eye: { x: e.x, y: e.y, z: e.z } })
  assert.strictEqual(r.code, 'unfair'); assert.strictEqual(r.why, 'no clear line of sight'); assert.strictEqual(mem.data.cells['overworld|4|65|0'], undefined)
  assert.strictEqual(mem.observeBlock({ pos: { x: 3, y: 65, z: 0 }, name: 'iron_ore', via: 'sight', eye: { x: e.x, y: e.y, z: e.z } }).ok, true, 'the visible one is accepted')
})

test('a depletion is learned only from a clear view: mined out in sight is corrected, mined out behind a screen is not known', () => {
  const { w, bot, mem, obs, c } = scene()
  obs.sample(); c.adv(5000)
  w.set(3, 65, 1, 'air')                           // somebody mines it while we look
  w.set(2, 65, 0, 'stone'); w.set(2, 66, 0, 'stone'); w.set(3, 66, 0, 'air') // another is mined, but a screen now hides it from the eye
  obs.sample()
  const r = mem.recall({ resource: 'iron', from: bot.entity.position })
  assert.strictEqual(mem.data.cells['overworld|3|65|1'].st, 'd'); assert.strictEqual(mem.data.cells['overworld|3|66|0'].st, 'p', 'still believed present: nobody saw it go')
  assert.strictEqual(r.quantity.depleted, 1); assert.strictEqual(r.sites[0].status, 'available'); assert.ok(mem.corrections().some(x => x.kind === 'gone' && x.by === 'sight'))
})

test('a chunk that is not loaded is "unloaded", not "gone": the belief is kept, the status says it cannot be confirmed from here', () => {
  const { w, bot, mem, obs, c } = scene()
  obs.sample(); c.adv(1000)
  w.unloaded.add('0,0'); obs.sample()
  const r = mem.recall({ resource: 'iron' })
  assert.strictEqual(r.verdict, 'unloaded'); assert.strictEqual(mem.data.cells['overworld|3|65|0'].st, 'p', 'unloaded is not evidence of absence')
  w.unloaded.clear(); obs.sample(); assert.strictEqual(mem.recall({ resource: 'iron' }).verdict, 'available')
})

test('hostile mobs are recorded only with a clear line to them; the one behind the wall is not', () => {
  const { w, bot, mem, obs } = scene()
  bot.entities = { 1: { name: 'zombie', position: new Vec3(1.5, 64, -1.5), height: 1.95 }, 2: { name: 'zombie', position: new Vec3(6.5, 65, 0.5), height: 1.95 }, 3: { name: 'cow', position: new Vec3(-1.5, 64, 1.5), height: 1.4 } }
  obs.sample()
  const hz = mem.hazardsNear(bot.entity.position, 20).filter(h => /^mob:/.test(h.kind))
  assert.deepStrictEqual(hz.map(h => [h.kind, h.pos.x]), [['mob:zombie', 1]])
})

test("the bot's own events: a container it opened, a block it dug, where it died", () => {
  const { w, bot, mem, obs, c } = scene()
  obs.sample(); obs.start(); c.adv(1000)
  const chest = bot.blockAt(new Vec3(-2, 64, -2)); bot.blockAtCursor = () => chest
  const win = { type: 'minecraft:generic_9x3', inventoryStart: 27, containerItems: () => [{ name: 'iron_ingot', count: 3 }, { name: 'iron_ingot', count: 2 }, { name: 'bread', count: 9 }] }
  bot.emit('windowOpen', win); bot.emit('windowClose', win)
  const s = mem.stock({ item: 'iron_ingot', from: bot.entity.position })
  assert.strictEqual(s.sites[0].count, 5); assert.strictEqual(s.sites[0].src, 'opened'); assert.strictEqual(s.sites[0].status, 'forbidden', 'a chest nobody said was ours: ask first')
  bot.emit('windowOpen', { type: 'minecraft:crafting' }); bot.emit('windowClose', {})                    // not a container: ignored
  w.set(3, 65, 1, 'air'); bot.emit('diggingCompleted', { position: new Vec3(3, 65, 1), name: 'iron_ore' })
  assert.strictEqual(mem.data.cells['overworld|3|65|1'].st, 'd'); assert.strictEqual(mem.data.cells['overworld|3|65|1'].s, 'mined')
  bot.emit('death'); const hz = mem.hazardsNear(bot.entity.position, 5).find(h => h.kind === 'death'); assert.ok(hz); assert.strictEqual(hz.src, 'self')
  obs.stop(); assert.strictEqual(bot.listenerCount('death'), 0, 'stop() removes every listener it added')
})

test('travel is learned from real walks: the time a trip took between two places, and nothing for a bot that stood still', () => {
  const { w, bot, mem, c } = scene()
  const obs = createObserver({ bot, mem, now: c.now, cfg: { rays: 8, budgetMs: 1e9 } })
  const A = new Vec3(0.5, 64, 0.5)
  obs.sample()
  for (let i = 1; i <= 10; i++) { c.adv(2000); bot.entity.position = new Vec3(0.5 + 4 * i, 64, 0.5); obs.sample() }
  for (let i = 0; i < 4; i++) { c.adv(2000); obs.sample() }                       // arrived, standing
  const t = mem.travelCost({ x: 0.5, y: 64, z: 0.5 }, { x: 40.5, y: 64, z: 0.5 })
  assert.strictEqual(t.known, true); assert.strictEqual(t.secs, 20); assert.strictEqual(t.basis, 'walked')
  assert.ok(mem.explored('overworld', bot.entity.position).visitedCells >= 1)
  const before = mem.data.legs.length; for (let i = 0; i < 8; i++) { c.adv(2000); obs.sample() }; assert.strictEqual(mem.data.legs.length, before, 'standing still is not a trip')
  bot.entity.position = new Vec3(400.5, 64, 0.5); obs.sample(); assert.strictEqual(mem.data.legs.length, before, 'a respawn or jump is not a walk')
})

test('planner-off profile: the module starts the observation source with no planner, no brief and no autopilot, and both bots keep separate maps', () => {
  const { w, bot, c, dir, api } = scene()
  assert.strictEqual(bot._ap, undefined)
  const mod = register({ bot, now: c.now, memoryGit: false, worldId: 'level:7:room', worldMemoryCfg: { observer: DENSE }, statePath: (f) => path.join(dir, 'state', f), profile: api.profile, log: () => {} })
  mod.start()
  try {
    assert.ok(bot._memory.world, 'the world map is up'); assert.strictEqual(mod.status().enabled, false, 'the dawn brief is off for this profile')
    bot._memory.look()
    assert.strictEqual(bot._memory.world.recall({ resource: 'iron' }).sites[0].cells, 3)
    const st = mod.status().world; assert.strictEqual(st.running, true); assert.strictEqual(st.player, 'ozogo444'); assert.strictEqual(st.world.id, 'level:7:room'); assert.ok(st.observer.rays > 0)
    assert.strictEqual(W.lookup(path.join(dir, 'state', 'memory')), bot._memory.world, 'the autopilot memory finds the same handle by folder')
  } finally { mod.stop() }
  assert.strictEqual(W.lookup(path.join(dir, 'state', 'memory')), null)
  const file = W.fileFor(path.join(dir, 'state', 'memory'), 'level:7:room', 'ozogo444'); assert.ok(fs.existsSync(file), 'stop() saved the map')
  // the same bot folder, another world: a fresh map, the first one untouched
  const bot2 = fakeBot(room()); const mod2 = register({ bot: bot2, now: c.now, memoryGit: false, worldId: 'level:8:other', worldMemoryCfg: { observer: DENSE }, statePath: (f) => path.join(dir, 'state', f), profile: api.profile, log: () => {} })
  mod2.start(); try { bot2._memory.look(); assert.strictEqual(bot2._memory.world.recall({ resource: 'iron' }).verdict, 'unseen') } finally { mod2.stop() }
})

test('switches: BOT_WORLDMEM=0, a worldmem-off file, api.worldMemory=false and "no identity" all leave the bot playing with no world map', () => {
  const { bot, c, dir, api } = scene()
  const mk = (extra) => register({ bot, now: c.now, memoryGit: false, statePath: (f) => path.join(dir, 'state', f), profile: api.profile, log: () => {}, ...extra })
  let mod = mk({ worldId: 'level:7:room', worldMemory: false }); mod.start(); assert.strictEqual(bot._memory.world, null); mod.stop()
  process.env.BOT_WORLDMEM = '0'; try { mod = mk({ worldId: 'level:7:room' }); mod.start(); assert.strictEqual(bot._memory.world, null); mod.stop() } finally { delete process.env.BOT_WORLDMEM }
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true }); fs.writeFileSync(path.join(dir, 'state', 'worldmem-off'), ''); mod = mk({ worldId: 'level:7:room' }); mod.start(); assert.strictEqual(bot._memory.world, null); mod.stop(); fs.unlinkSync(path.join(dir, 'state', 'worldmem-off'))
  const lone = fakeBot(room()); lone.spawnPoint = null; mod = register({ bot: lone, now: c.now, memoryGit: false, statePath: (f) => path.join(dir, 'state2', f), profile: api.profile, log: () => {} }); mod.start()
  try { assert.strictEqual(lone._memory.world, null); assert.strictEqual(mod.status().world.why, 'no-world-identity') } finally { mod.stop() }
})

test('dark faces stay unknown and the current dimension scopes recall', () => {
  const { bot, mem, obs } = scene()
  const read = bot.blockAt.bind(bot)
  bot.blockAt = p => { const b = read(p); return b && { ...b, light: 0, skyLight: 0 } }
  obs.sample()
  assert.strictEqual(mem.recall({ resource: 'iron' }).verdict, 'unseen')
  bot.blockAt = read
  obs.sample()
  assert.strictEqual(mem.recall({ resource: 'iron' }).verdict, 'available')
  bot.game.dimension = 'the_nether'
  assert.strictEqual(mem.recall({ resource: 'iron' }).verdict, 'unseen')
})

test('disposable offline trials use distinct map identities even at identical spawns', () => {
  const { botEnv } = require('../tools/offline/lib/runner')
  const dir = tmp()
  const a = botEnv(path.join(dir, 'trial-a'), 25630)
  const b = botEnv(path.join(dir, 'trial-b'), 25630)
  assert.strictEqual(a.BOT_WORLD_ID, 'offline:trial-a')
  assert.notStrictEqual(a.BOT_WORLD_ID, b.BOT_WORLD_ID)
})

test('offline walk timing is campaign-only and recorded in experiment flags', () => {
  const env = { OFFLINE_WALK_TIMING: '1', BOT_WORLD_ID: 'campaign:demo:1', BENCH_PORT: '25630' }
  const prior = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]))
  const { experimentFlags } = require('../tools/offline/lib/manifest')
  assert.deepEqual(experimentFlags(env), { OFFLINE_WALK_TIMING: '1' })
  try {
    for (const [worldId, port, enabled] of [['campaign:demo:1', '25630', true], ['offline:demo', '25630', false], ['campaign:demo:1', '', false]]) {
      Object.assign(process.env, env, { BOT_WORLD_ID: worldId, BENCH_PORT: port })
      const { bot, c, dir, api } = scene()
      const mod = register({ bot, now: c.now, memoryGit: false, worldId, worldMemoryCfg: { observer: { rays: 8 } },
        statePath: f => path.join(dir, 'state', f), profile: api.profile, log() {} })
      mod.start()
      try {
        const sample = () => { c.adv(2000); bot._memory.look() }
        sample(); sample(); sample()
        for (let i = 1; i <= 5; i++) { bot.entity.position = new Vec3(0.5 + 4 * i, 64, 0.5); sample() }
        sample(); sample(); sample()
        const [leg] = bot._memory.world.data.legs
        assert.equal(leg.slidingOk, enabled ? 1 : undefined)
        assert.equal(leg.secs, enabled ? 10 : 14)
      } finally { mod.stop() }
    }
  } finally {
    for (const [k, v] of Object.entries(prior)) if (v === undefined) delete process.env[k]; else process.env[k] = v
  }
})
