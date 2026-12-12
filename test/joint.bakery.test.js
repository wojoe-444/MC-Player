'use strict'
// Bakery v1. Two separately registered players. Only the Mineflayer world boundary is doubled.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { Vec3 } = require('vec3')
const registry = require('minecraft-data')('1.21.6')
const { Recipe } = require('prismarine-recipe')(registry)
const H = require('./negotiate.helpers')
const register = require('../brain/negotiate')
const { plan } = require('../brain/joint/plan')
const players = ['ozo', 'smeo']
const base = { world: H.WORLD, dimension: 'overworld', xyz: [0, 65, 0], run: 'v1', players }
function scenario(t, field) {
  const spec = field ? { ...base, farm: field.farm } : base
  const w = H.createWorld()
  const blocks = ['air', 'air'], events = [], handles = {}, routines = {}
  const cfg = {}, skill = {}, stock = { wheat: 0 }
  const save = who => fs.writeFileSync(path.join(w.agents[who].folder, 'joint-bakery.json'), JSON.stringify(cfg[who]))
  function start(who) {
    handles[who]?.stop()
    const a = w.agents[who] ? H.restart(w, w.agents[who]) : H.createAgent(w, who, { bag: field ? field.bag(who) : { wheat: 3, barrel: 1, crafting_table: 1, bread: 64 } })
    const { bot, bag } = a
    save(who)
    bot.time.timeOfDay = 1000
    Object.assign(bot, {
      _memory: { experience: a.memory }, registry, health: 20, food: 20, game: { dimension: base.dimension },
      _skillLearn: { estimate: ({ skill: key }) => ({ successProb: skill[who]?.[key] ?? .8 }) },
      entity: { position: new Vec3(.5, 65, 2), eyeHeight: 1.62 },
      blockAt: position => ({ position, name: position.y === 64 ? 'stone' : blocks[position.x] }),
      canSeeBlock: () => true,
      async equip(i) { bot.heldItem = i },
      async placeBlock(b, face) {
        const p = b.position.plus(face)
        assert.equal(blocks[p.x], 'air')
        blocks[p.x] = bot.heldItem.name
        bag[bot.heldItem.name]--
        event(bot.heldItem.name)
      },
      async openContainer(b) {
        assert.equal(b.name, 'barrel')
        return {
          containerItems: () => stock.wheat ? [{ name: 'wheat', count: stock.wheat }] : [],
          async deposit(id, meta, n) { assert.equal(id, registry.itemsByName.wheat.id); bag.wheat -= n; stock.wheat += n; event('deposit') },
          async withdraw(id, meta, n) { assert.equal(id, registry.itemsByName.wheat.id); bag.wheat += n; stock.wheat -= n; event('take') },
          close() {}
        }
      },
      recipesFor: (id, meta) => Recipe.find(id, meta),
      async craft(r, n, table) {
        assert.equal(table.name, 'crafting_table')
        assert.equal(n, 1)
        for (const d of r.delta) bag[registry.items[d.id].name] += d.count
        event('bake')
      }
    })
    function event(kind) {
      events.push(who + '/' + kind)
      if (w.fault === kind) { w.fault = null; throw Error('lost acknowledgement') }
    }
    field?.attach(bot, bag, event)
    handles[who] = register({ bot, negotiateCfg: field?.trade, negotiateOn: true, statePath: f => path.join(a.folder, f),
      scheduler: { idle: () => true, routine(r) { routines[who] = r } } })
    handles[who].start()
    assert.equal(routines[who].idleOnly, true)
    assert.ok(routines[who].priority < 45)
    assert.equal(routines[who].make().outdoor, true)
  }
  for (const who of players) {
    cfg[who] = { ...spec, willing: true, preferences: { supplier: +(who === 'ozo'), baker: +(who === 'smeo') }, approved: plan(spec).id }
    start(who)
  }
  t.after(() => { for (const who of players) { handles[who].stop(); w.agents[who].memory.dispose() } })
  const status = who => handles[who].status().bakery
  async function tick(who) {
    w.advance(5)
    if (routines[who].due()) await routines[who].make().run({ aborted: false })
    return status(who)
  }
  async function until(f, max = 18) {
    for (let i = 0; i < max; i++) for (const who of players) if (f(await tick(who))) return
    assert.fail(JSON.stringify([events, ...players.map(status)]))
  }
  const done = async () => {
    await until(() => players.every(who => status(who).state === 'done'))
    assert.equal(w.agents.ozo.bot._board.summary().activeHolds, 0)
    assert.equal(w.agents.ozo.bot._board.summary().open.offer, 0)
    assert.equal(stock.wheat, 0)
    assert.equal(events.length, 5)
    assert.ok(H.board(w).ok)
    const g = status('ozo').graph
    assert.deepEqual(g.claims, {})
    return g.projects[plan(base).id]
  }
  return { w, start, tick, until, done, status, blocks, events, stock, cfg, skill, save, routines }
}

test('v1 two volunteers build, cross-inspect, transfer and use the bakery', async t => {
  const s = scenario(t)
  const p = await s.done()
  assert.deepEqual(s.events, ['ozo/barrel', 'smeo/crafting_table', 'ozo/deposit', 'smeo/take', 'smeo/bake'])
  assert.equal(s.w.agents.smeo.bag.bread, 65)
  assert.deepEqual(p.attestations.map(a => [a.by, a.node]), [['ozo', 'crafting-table'], ['smeo', 'barrel'], ['ozo', 'bread']])
  assert.deepEqual(p.handoffs.map(h => [h.from, h.to, h.items]), [['ozo', 'smeo', { wheat: 3 }]])
  assert.equal(p.status, 'done')
})

for (const phase of ['barrel', 'crafting_table', 'deposit', 'take', 'bake']) test('restart after lost ' + phase + ' acknowledgement', async t => {
  const s = scenario(t)
  s.w.fault = phase
  await s.until(r => r.why === 'lost acknowledgement')
  const who = s.events.at(-1).split('/')[0]
  const n = s.events.length
  for (let i = 0; i < 3; i++) await s.tick(players.find(w => w !== who))
  assert.equal(s.events.length, n)
  s.start(who)
  await s.done()
})

test('skill evidence breaks a preference tie', async t => {
  const s = scenario(t)
  for (const who of players) { s.cfg[who].preferences = { supplier: 1, baker: 1 }; s.save(who) }
  s.skill.ozo = { craft: .95 }
  await s.done()
  assert.equal(s.events[0], 'smeo/barrel')
})

test('busier volunteer leaves baking to the teammate', async t => {
  const s = scenario(t)
  for (const who of players) {
    s.cfg[who].preferences = { supplier: 1, baker: 1 }
    s.cfg[who].workload = who === 'smeo' ? 2 : 0
    s.save(who)
  }
  await s.done()
  assert.equal(s.events[0], 'smeo/barrel')
})

test('approval binds world, exact cells and run, and whimsy excludes even bidding', async t => {
  const s = scenario(t)
  const bot = s.w.agents.ozo.bot
  bot.time.timeOfDay = 5000
  assert.equal((await s.tick('ozo')).state, 'waiting')
  assert.equal(H.records(s.w.agents.ozo).length, 0)
  bot.time.timeOfDay = 9500
  for (const change of [{ xyz: [1, 65, 0] }, { world: 'campaign:other' }, { run: 'other' }]) {
    s.cfg.ozo.approved = plan({ ...base, ...change }).id
    s.save('ozo')
    assert.equal((await s.tick('ozo')).state, 'awaiting approval')
  }
  assert.deepEqual(s.events, [])
})

test('either can refuse, no one signs for the other', async t => {
  const s = scenario(t)
  s.cfg.smeo.willing = false
  s.save('smeo')
  await s.tick('ozo')
  assert.equal((await s.tick('smeo')).state, 'declined')
  assert.equal((await s.tick('ozo')).state, 'cancelled')
  assert.deepEqual(s.events, [])
})

test('revoking after placement cancels without digging, holds or an open site', async t => {
  const s = scenario(t)
  await s.until(r => r.phase === 'barrel' && r.state === 'verified')
  s.cfg.smeo.approved = null
  s.save('smeo')
  assert.equal((await s.tick('smeo')).state, 'cancelled')
  assert.equal((await s.tick('ozo')).state, 'cancelled')
  const sum = s.w.agents.ozo.bot._board.summary()
  assert.equal(sum.activeHolds + sum.open.offer, 0)
  assert.deepEqual(s.blocks, ['barrel', 'air'])
})

test('stale spatial claim excludes both until expiry, then re-observe and resume', async t => {
  const s = scenario(t)
  await s.until(r => r.state === 'reserving' && H.records(s.w.agents.ozo, { kind: 'offer' }).length)
  const a = s.w.agents.smeo
  const hold = a.bot._board.hold({ target: H.records(a, { kind: 'offer' })[0].id, lid: 'stale', op: 'stale', ttl: 200 })
  assert.ok(hold.ok)
  await s.tick('ozo')
  await s.tick('smeo')
  assert.deepEqual(s.events, [])
  s.w.advance(201)
  await s.done()
})

test('neighbouring run sharing just one cell loses the site race', async t => {
  const s = scenario(t)
  const board = s.w.agents.ozo.bot._board
  const other = plan({ ...base, xyz: [1, 65, 0] })
  assert.ok(board.offer({ lid: other.id, topic: 'joint.bakery', item: 'bakery_site', quantity: 1, common: true,
    body: { id: other.id, pos: other.scope.pos }, op: other.id }).ok)
  await s.until(r => r.why === 'overlapping site')
  assert.deepEqual(s.events, [])
})

test('conflicting placement, invisibility and later edits block without replacement', async t => {
  const s = scenario(t)
  s.blocks[0] = 'barrel'
  await s.until(r => r.why === 'occupied site')
  assert.deepEqual(s.events, [])
  s.blocks[0] = 'air'
  s.w.agents.ozo.bot.canSeeBlock = () => false
  await s.until(r => r.why === 'out of sight or reach')
  assert.deepEqual(s.events, [])
  s.w.agents.ozo.bot.canSeeBlock = () => true
  await s.until(r => r.phase === 'bake' && r.state === 'verified')
  s.blocks[1] = 'stone'
  assert.match((await s.tick('ozo')).why, /site conflict/)
  assert.equal(s.events.length, 5)
  assert.equal(s.w.agents.ozo.bot._board.summary().activeHolds, 0)
})

test('partial withdrawal and a pre-existing stack of bread prove neither delivery nor output', async t => {
  const s = scenario(t)
  await s.until(r => r.phase === 'deposit' && r.state === 'verified')
  s.stock.wheat = 2
  assert.equal((await s.tick('smeo')).why, 'barrel mismatch')
  s.stock.wheat = 3
  await s.tick('smeo')
  s.w.agents.smeo.bot.craft = async () => {}
  assert.equal((await s.tick('smeo')).why, 'inventory delta unconfirmed')
  assert.equal((await s.tick('ozo')).state, 'waiting')
  assert.equal(s.events.length, 4)
})

test('a dead owner cannot publish after its lease expires in equip', async t => {
  const s = scenario(t)
  const bot = s.w.agents.ozo.bot
  bot.equip = async i => { bot.heldItem = i; s.w.advance(401) }
  await s.until(r => r.why === 'work interrupted')
  assert.deepEqual(s.events, [])
  s.start('ozo')
  await s.done()
})

test('wrong receiver delta cannot turn an empty barrel into a handoff', async t => {
  const s = scenario(t)
  await s.until(r => r.phase === 'deposit' && r.state === 'verified')
  const bot = s.w.agents.smeo.bot
  bot.openContainer = async () => ({
    containerItems: () => s.stock.wheat ? [{ name: 'wheat', count: 3 }] : [],
    async withdraw() { s.stock.wheat = 0 }, close() {}
  })
  assert.equal((await s.tick('smeo')).why, 'inventory delta unconfirmed')
  const waiting = await s.tick('ozo')
  assert.deepEqual(waiting.graph.projects[plan(base).id].handoffs, [])
  assert.equal(s.events.length, 3)
})

test('a board statement alone cannot substitute for the recipe delta', async t => {
  const s = scenario(t)
  await s.until(r => r.phase === 'take' && r.state === 'verified')
  const board = s.w.agents.smeo.bot._board
  assert.ok(board.fact({ topic: 'joint.bakery', lid: plan(base).id + '.bake', body: { output: 'bread' } }).ok)
  assert.match((await s.tick('ozo')).why, /invalid receipt/)
  assert.equal(s.events.length, 4)
})

test('guard rechecks whimsy after equipping before it places', async t => {
  const s = scenario(t)
  const bot = s.w.agents.ozo.bot
  bot.equip = async i => { bot.heldItem = i; bot.time.timeOfDay = 2000 }
  await s.until(r => r.why === 'work interrupted')
  assert.deepEqual(s.events, [])
  assert.equal(bot._board.summary().activeHolds, 0)
})

test('no bakery configuration leaves the existing negotiator alone', t => {
  const w = H.createWorld()
  const a = H.createAgent(w, 'ozo')
  let installed = false
  const h = register({ bot: a.bot, negotiateOn: true, statePath: f => path.join(a.folder, f),
    scheduler: { routine() { installed = true } } })
  t.after(() => { h.stop(); a.memory.dispose() })
  h.start()
  assert.equal(installed, false)
  assert.equal(h.status().bakery, undefined)
})

test('the supplier pauses before handing over wheat when hungry or missing its ledger', async t => {
  const s = scenario(t)
  await s.until(() => s.events.length === 2)
  const bot = s.w.agents.ozo.bot
  const memory = bot._memory
  bot.food = 14
  await s.tick('ozo')
  assert.equal(s.events.length, 2)
  bot.food = 20
  delete bot._memory
  await s.tick('ozo')
  assert.equal(s.events.length, 2)
  bot._memory = memory
  await s.done()
})

const fieldFixture = require('./joint.field.helpers')
async function grow(s, f) {
  await s.until(r => r.state === 'growing', 30)
  assert.equal(s.w.agents.ozo.bot._board.summary().activeHolds, 0)
  assert.equal(s.routines.ozo.due(), false)
  for (let i = 0; i < 7; i++) {
    f.advanceGrowth()
    s.w.advance(3000)
  }
}
test('v2 walk from outside reach, shelter, farm two full batches and leave live seedlings', async t => {
  const f = fieldFixture(true), s = scenario(t, f)
  for (const a of Object.values(s.w.agents)) assert.equal(a.bag.wheat + a.bag.bread, 0)
  await grow(s, f)
  assert.equal(s.events.filter(e => e.endsWith('/glass')).length, 6)
  assert.ok(players.every(w => f.walks.some(([id]) => id === w + '-offline')))
  await s.until(r => r.phase === 'deposit' && r.state === 'verified')
  for (let i = 0; i < 5; i++) await s.tick('ozo')
  assert.equal(s.stock.wheat, 3)
  s.start('smeo')
  await grow(s, f)
  s.w.fault = 'bake'
  await s.until(r => r.why === 'lost acknowledgement')
  s.start('smeo')
  await s.until(() => players.every(w => s.status(w).state === 'done'))
  const { ozo, smeo } = s.w.agents
  assert.equal(smeo.bag.bread, 2)
  assert.equal(ozo.bag.wheat + smeo.bag.wheat + s.stock.wheat, 0)
  assert.equal(ozo.bag.wheat_seeds, 8)
  assert.equal(ozo.bag.cooked_beef + smeo.bag.cooked_beef, 128)
  for (let i = 0; i < 3; i++) assert.equal(ozo.bot.blockAt(f.crop(i)).getProperties().age, 0)
  for (const [kind, n] of Object.entries({ till: 3, wheat_seeds: 9, cut: 6, pickup: 6, deposit: 2, take: 2, bake: 2 })) {
    assert.equal(s.events.filter(e => e.endsWith('/' + kind)).length, n, kind)
  }
  assert.equal(s.status('ozo').graph.projects[s.cfg.ozo.approved].handoffs.length, 2)
  assert.equal(ozo.bot._board.summary().open.offer, 0)
  assert.equal(ozo.bot._board.summary().activeHolds, 0)
})
for (const kind of ['till', 'wheat_seeds', 'pickup', 'glass']) test('field restart after lost ' + kind, async t => {
  const f = fieldFixture(kind === 'glass'), s = scenario(t, f)
  if (kind === 'pickup') await grow(s, f)
  s.w.fault = kind
  await s.until(r => r.why === 'lost acknowledgement')
  s.start('ozo')
  const n = s.events.length
  assert.equal((await s.tick('ozo')).state, 'verified')
  assert.equal(s.events.length, n)
})

for (const [name, sabotage, why] of [
  ['false walk success', f => { f.stuck = true }, /did not reach/],
  ['preempted walk', f => { f.onWalk = bot => { bot.time.timeOfDay = 3000 } }, /interrupted/],
  ['dry ground', f => f.set(f.water, 'stone'), /water source/],
  ['obscured source', f => { f.hidden = f.water }, /obscured/],
  ['private storage', f => f.set(f.crop(0), 'chest'), /occupied plot/],
  ['pre-grown wheat', f => f.set(f.crop(0), 'wheat', 7), /occupied plot/],
  ['unconfirmed till', f => { f.noTill = true }, /unconfirmed/],
  ['seed never spent', f => { f.noCost = true }, /unconfirmed/],
  ['hidden soil', f => { f.hidden = f.crop(0).offset(0, -1, 0) }, /out of sight/]
]) test('field refuses ' + name, async t => {
  const f = fieldFixture()
  sabotage(f)
  const s = scenario(t, f)
  await s.until(r => r.state === 'blocked' && why.test(r.why))
  assert.ok(!s.events.includes('ozo/cut'))
  assert.equal(s.w.agents.ozo.bot._board.summary().activeHolds, 0)
  if (name.includes('walk')) assert.deepEqual(s.events, [])
})
test('field scope binds batch count, roof, rows and both private work zones', async t => {
  const f = fieldFixture(), s = scenario(t, f)
  for (const farm of [{ batches: 3, canopy: false }, { batches: 2, canopy: true }]) {
    assert.notEqual(plan({ ...base, farm }).id, s.cfg.ozo.approved)
  }
  for (const batches of [1, 7, 2.1]) assert.throws(() => plan({ ...base, farm: { batches, canopy: false } }))
  const zone = path.join(s.w.agents.ozo.folder, 'zone.json')
  fs.writeFileSync(zone, JSON.stringify({ noDig: [{ x: 2, z: 4, r: 1 }] }))
  assert.equal((await s.tick('ozo')).state, 'awaiting approval')
  fs.writeFileSync(zone, JSON.stringify({ workZone: { x: 0, z: 0, r: 2 } }))
  assert.equal((await s.tick('ozo')).state, 'awaiting approval')
  assert.deepEqual(f.walks, [])
})
for (const item of ['wheat_seeds', 'stone_hoe', 'glass']) test('reserve blocks farm bid for ' + item, async t => {
  const f = fieldFixture(true)
  f.trade.keep = { [item]: 2 }
  const s = scenario(t, f)
  s.cfg.ozo.preferences.baker = -1
  s.save('ozo')
  assert.equal((await s.tick('ozo')).state, 'declined')
})
test('age six waits without holding or polling, a reserved seed blocks a mature cut', async t => {
  const f = fieldFixture()
  f.trade.keep = { wheat_seeds: 1 }
  const s = scenario(t, f)
  await s.until(r => r.state === 'growing')
  for (let i = 0; i < 6; i++) f.advanceGrowth()
  s.w.advance(601)
  assert.equal((await s.tick('ozo')).state, 'growing')
  assert.equal(s.routines.ozo.due(), false)
  f.advanceGrowth()
  s.w.advance(601)
  s.w.agents.ozo.bag.wheat_seeds = 1
  assert.match((await s.tick('ozo')).why, /replant seed/)
  assert.equal(s.w.agents.ozo.bot._board.summary().activeHolds, 0)
  assert.ok(!s.events.includes('ozo/cut'))
})
test('lost drop cannot be credited, later pickup resumes without digging twice', async t => {
  const f = fieldFixture(), s = scenario(t, f)
  await grow(s, f)
  f.noPickup = true
  assert.match((await s.tick('ozo')).why, /unconfirmed/)
  assert.equal(s.stock.wheat, 0)
  f.noPickup = false
  assert.equal((await s.tick('ozo')).state, 'verified')
  assert.equal(s.events.filter(e => e === 'ozo/cut').length, 1)
  assert.equal(s.w.agents.ozo.bot.forward, false)
})
test('a missing seedling fails the independent field survey before final withdrawal', async t => {
  const f = fieldFixture(), s = scenario(t, f)
  await grow(s, f)
  await grow(s, f)
  await s.until(r => r.phase === 'deposit.1' && r.state === 'verified')
  f.set(f.crop(2), 'air')
  assert.match((await s.tick('smeo')).why, /missing replanted/)
  assert.equal(s.stock.wheat, 3)
  assert.equal(s.w.agents.smeo.bag.bread, 1)
})

test('setup emits isolated private configs and a tick board, with no starting food crop or growth shortcut', t => {
  const { setup } = require('../tools/offline/joint-bakery')
  const world = 'campaign:fieldtest:1'
  assert.throws(() => setup('live'))
  const draft = setup(world)
  assert.equal(draft.approved, false)
  assert.throws(() => setup('campaign:fieldtest:2', draft.id))
  const bundle = setup(world, draft.id)
  assert.notEqual(bundle.root, draft.root)
  const { ozo, smeo } = bundle.clients
  assert.notEqual(ozo.file, smeo.file)
  assert.equal(ozo.env.BOT_BOARD_DIR, smeo.env.BOT_BOARD_DIR)
  assert.equal(require('../brain/board/store').inspect(ozo.env.BOT_BOARD_DIR).ok, true)
  for (const client of [ozo, smeo]) {
    const config = JSON.parse(fs.readFileSync(client.file, 'utf8'))
    assert.equal(config.approved, plan({ ...config, players }).id)
    assert.equal(client.bag.wheat || client.bag.bread || client.bag.bone_meal, undefined)
    assert.ok(new Vec3(...client.start).distanceTo(new Vec3(...config.xyz)) > 4)
    assert.deepEqual(bundle.build, ['setblock 13 63 3 minecraft:water', 'fill 10 64 5 12 66 5 minecraft:stone'])
  }
})

test('field withdraws permission during equip and leaves the soil alone', async t => {
  const f = fieldFixture(), s = scenario(t, f)
  await s.until(r => r.state === 'verified' && r.phase === 'crafting_table')
  const { bot } = s.w.agents.ozo
  bot.equip = async i => {
    bot.heldItem = i
    s.cfg.ozo.approved = null
    s.save('ozo')
  }
  assert.match((await s.tick('ozo')).why, /interrupted/)
  assert.equal((await s.tick('ozo')).state, 'cancelled')
  assert.deepEqual(s.events, ['ozo/barrel', 'smeo/crafting_table'])
  assert.equal(bot._board.summary().open.offer, 0)
})
test('restart between harvest and replant refuses an occupied cell, then resumes', async t => {
  const f = fieldFixture(), s = scenario(t, f)
  await grow(s, f)
  assert.equal((await s.tick('ozo')).phase, 'cut.0.0')
  s.start('ozo')
  f.set(f.crop(0), 'chest')
  assert.match((await s.tick('ozo')).why, /occupied/)
  f.set(f.crop(0), 'air')
  s.w.fault = 'wheat_seeds'
  assert.match((await s.tick('ozo')).why, /lost acknowledgement/)
  s.start('ozo')
  const { bag } = s.w.agents.ozo
  const n = bag.wheat_seeds
  assert.equal((await s.tick('ozo')).phase, 'replant.0.0')
  assert.equal(bag.wheat_seeds, n)
  assert.equal(bag.wheat, 1)
})
test('unsafe movement policy blocks work before issuing any goals', async t => {
  const f = fieldFixture(), s = scenario(t, f)
  s.w.agents.ozo.bot.pathfinder.movements.canDig = true
  await s.until(r => r.why === 'safe walk unavailable')
  assert.deepEqual(f.walks, [])
})
