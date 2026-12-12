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
function scenario(t) {
  const w = H.createWorld()
  const blocks = ['air', 'air'], events = [], handles = {}, routines = {}
  const cfg = {}, skill = {}, stock = { wheat: 0 }
  const save = who => fs.writeFileSync(path.join(w.agents[who].folder, 'joint-bakery.json'), JSON.stringify(cfg[who]))
  function start(who) {
    handles[who]?.stop()
    const a = w.agents[who] ? H.restart(w, w.agents[who]) : H.createAgent(w, who, { bag: { wheat: 3, barrel: 1, crafting_table: 1, bread: 64 } })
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
    handles[who] = register({ bot, negotiateOn: true, statePath: f => path.join(a.folder, f),
      scheduler: { idle: () => true, routine(r) { routines[who] = r } } })
    handles[who].start()
    assert.equal(routines[who].idleOnly, true)
    assert.ok(routines[who].priority < 45)
    assert.equal(routines[who].make().outdoor, true)
  }
  for (const who of players) {
    cfg[who] = { ...base, willing: true, preferences: { supplier: +(who === 'ozo'), baker: +(who === 'smeo') }, approved: plan(base).id }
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
  return { w, start, tick, until, done, status, blocks, events, stock, cfg, skill, save }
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
