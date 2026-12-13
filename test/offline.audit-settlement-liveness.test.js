'use strict'
// Review regressions for settlement v1 liveness after the scheduled supplier
// restart (docs/AUDIT-SETTLEMENT-LIVENESS.md). Production bakery, field,
// station, plan, board, negotiation and memory code. The world, bags, drops,
// walking and process deaths are synthetic. No server, bed, run or live data.
//
// Late drops must not hide a measured debit or manufacture an unobserved one.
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
const field = require('./joint.field.helpers')

const players = ['ozo', 'smeo']
const WRITES = ['fact', 'hold', 'release', 'offer', 'retract', 'adjust', 'request', 'revoke', 'fulfil', 'hello']

// One two-batch canopy farm. `kill(who, kind)` decides whether the process
// dies right after a world action, before any board write. A dead process
// writes nothing more, not even the release of its hold, so its lease expires.
function scenario(t, { sparse = true } = {}) {
  const f = field(true)
  const spec = { world: H.WORLD, dimension: 'overworld', xyz: [0, 65, 0], run: 'audit', players, farm: f.farm }
  const w = H.createWorld()
  const blocks = ['air', 'air'], events = [], handles = {}, routines = {}, cfg = {}, stock = { wheat: 0 }
  const s = { w, f, events, stock, handles, routines, kills: [], kill: () => false, hooks: {} }
  function start(who) {
    const old = w.agents[who]
    handles[who]?.stop()
    const a = old ? H.restart(w, old) : H.createAgent(w, who, { bag: f.bag(who) })
    const { bot, bag } = a
    fs.writeFileSync(path.join(a.folder, 'joint-bakery.json'), JSON.stringify(cfg[who]))
    bot.time.timeOfDay = 1000
    Object.assign(bot, {
      _memory: { experience: a.memory }, registry, health: 20, food: 20, game: { dimension: 'overworld' },
      _skillLearn: { estimate: () => ({ successProb: .8 }) },
      entity: { position: new Vec3(.5, 65, 2), eyeHeight: 1.62 },
      blockAt: position => ({ position, name: position.y === 64 ? 'stone' : blocks[position.x] }),
      canSeeBlock: () => true,
      async equip(i) { bot.heldItem = i; s.hooks.equip?.(who, i, a) },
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
          async deposit(id, meta, n) { bag.wheat -= n; stock.wheat += n; event('deposit') },
          async withdraw(id, meta, n) { bag.wheat += n; stock.wheat -= n; event('take') },
          close() {}
        }
      },
      recipesFor: (id, meta) => Recipe.find(id, meta),
      async craft(r, n, table) {
        assert.equal(table.name, 'crafting_table')
        for (const d of r.delta) bag[registry.items[d.id].name] += d.count
        event('bake')
      }
    })
    function event(kind) {
      events.push(who + '/' + kind)
      // Vanilla mature wheat drops one wheat and one to four seeds. The field
      // double gives two. Sparse play keeps only the guaranteed one.
      if (kind === 'pickup' && sparse) bag.wheat_seeds--
      s.hooks.event?.(who, kind, a)
      if (s.kill(who, kind)) {
        a.dead = true
        s.kills.push(who + '/' + kind)
        throw Error('process killed')
      }
    }
    f.attach(bot, bag, event)
    // A rejoining client stands where it logged out and the item entity stays in
    // the world. The double keeps both on the bot object, so carry them over.
    if (old) {
      bot.entity.position = old.bot.entity.position
      bot.drop = old.bot.drop
    }
    const board = bot._board
    for (const m of WRITES) if (typeof board[m] === 'function') {
      const real = board[m].bind(board)
      board[m] = (...x) => a.dead ? { ok: false, code: 'dead', reason: 'process killed' } : real(...x)
    }
    handles[who] = register({ bot, negotiateOn: true, statePath: k => path.join(a.folder, k),
      scheduler: { idle: () => true, routine(r) { routines[who] = r } } })
    handles[who].start()
  }
  for (const who of players) {
    cfg[who] = { ...spec, willing: true, preferences: { supplier: +(who === 'ozo'), baker: +(who === 'smeo') }, approved: plan(spec).id }
    start(who)
  }
  t.after(() => {
    for (const who of players) { handles[who].stop(); w.agents[who].memory.dispose() }
    fs.rmSync(w.dir, { recursive: true, force: true })
  })
  s.start = start
  s.id = plan(spec).id
  s.status = who => handles[who].status().bakery
  s.bag = who => w.agents[who].bag
  s.count = e => events.filter(x => x === e).length
  s.tick = async who => {
    w.advance(5)
    if (routines[who].due()) await routines[who].make().run({ aborted: false })
    return s.status(who)
  }
  // Drive both players. Restart a killed process from its folders and let its
  // abandoned lease expire. Grow the crops whenever the supplier waits on them.
  s.drive = async (stop, max = 200) => {
    const seen = []
    for (let i = 0; i < max; i++) {
      for (const who of players) {
        const r = await s.tick(who)
        if (w.agents[who].dead) {
          s.start(who)
          w.advance(401)
          continue
        }
        if (r.state === 'blocked') seen.push(who + ': ' + r.why)
        if (who === 'ozo' && r.state === 'growing') {
          for (let k = 0; k < 7; k++) f.advanceGrowth()
          w.advance(3000)
        }
        if (stop()) return seen
      }
    }
    assert.fail(JSON.stringify({ states: players.map(s.status).map(r => [r.state, r.phase, r.why]), blocked: seen.slice(-6), kills: s.kills, events: events.slice(-8) }))
  }
  s.done = () => players.every(who => s.status(who).state === 'done')
  s.phase = (phase, state = 'verified') => () => players.some(who => s.status(who).phase === phase && s.status(who).state === state)
  return s
}

// The campaign restarts the supplier once, after it sees the first deposit
// receipt. This control is harsher: after that restart every later supplier
// and baker world action is followed by a hard process death before the
// receipt reaches the board.
test('CONTROL a death after every world action after the scheduled restart still finishes with sparse drops and a closed wheat ledger', async t => {
  const s = scenario(t)
  await s.drive(s.phase('deposit'))
  assert.equal(s.stock.wheat, 3)
  s.start('ozo')
  const targets = new Set(['ozo/cut', 'ozo/pickup', 'ozo/wheat_seeds', 'ozo/deposit', 'smeo/take', 'smeo/bake'])
  s.kill = (who, kind) => targets.has(who + '/' + kind)
  const blocked = await s.drive(s.done, 400)
  // Batch one's take and bake and every batch-two action, each killed once.
  assert.deepEqual(s.kills.reduce((m, k) => ({ ...m, [k]: (m[k] || 0) + 1 }), {}),
    { 'smeo/take': 2, 'smeo/bake': 2, 'ozo/cut': 3, 'ozo/pickup': 3, 'ozo/wheat_seeds': 3, 'ozo/deposit': 1 })
  // No world action was repeated after recovery.
  for (const [e, n] of Object.entries({ 'ozo/cut': 6, 'ozo/pickup': 6, 'ozo/wheat_seeds': 9, 'ozo/deposit': 2, 'smeo/take': 2, 'smeo/bake': 2, 'ozo/glass': 6, 'ozo/till': 3 })) {
    assert.equal(s.count(e), n, e)
  }
  const ozo = s.bag('ozo'), smeo = s.bag('smeo')
  assert.equal(ozo.wheat + smeo.wheat + s.stock.wheat, 0)
  assert.equal(smeo.bread, 2)
  assert.equal(ozo.wheat_seeds, 2, 'five seeds, nine plantings, six sparse cuts')
  assert.equal(s.w.agents.ozo.bot._board.summary().activeHolds, 0)
  assert.ok(H.board(s.w).ok)
  // Recovery is visible as transient lease waits only, never a stuck reason.
  assert.deepEqual(blocked.filter(b => !/work interrupted/.test(b)), [])
})

// A campaign segment ends by stopping both clients wherever they are. Kill
// after every setup and batch-one world action, before its receipt.
test('CONTROL a death after every setup and batch-one world action resumes without repeating it', async t => {
  const s = scenario(t)
  s.kill = () => true
  await s.drive(s.phase('deposit'), 400)
  s.kill = () => false
  assert.deepEqual(s.kills.reduce((m, k) => ({ ...m, [k]: (m[k] || 0) + 1 }), {}),
    { 'ozo/barrel': 1, 'smeo/crafting_table': 1, 'ozo/glass': 6, 'ozo/till': 3, 'ozo/wheat_seeds': 6, 'ozo/cut': 3, 'ozo/pickup': 3, 'ozo/deposit': 1 })
  assert.equal(s.stock.wheat, 3)
  await s.drive(s.done)
  for (const [e, n] of Object.entries({ 'ozo/barrel': 1, 'smeo/crafting_table': 1, 'ozo/glass': 6, 'ozo/till': 3, 'ozo/wheat_seeds': 9, 'ozo/cut': 6, 'ozo/deposit': 2, 'smeo/bake': 2 })) {
    assert.equal(s.count(e), n, e)
  }
  assert.equal(s.bag('ozo').wheat + s.bag('smeo').wheat + s.stock.wheat, 0)
  assert.equal(s.bag('smeo').bread, 2)
  assert.equal(s.bag('ozo').glass, 0)
})

test('CONTROL a mature cut waits for bag space without digging, then resumes', async t => {
  const s = scenario(t)
  await s.drive(s.phase('replant.2.0'))
  const { bot } = s.w.agents.ozo
  bot.inventory.emptySlotCount = () => 1
  await s.drive(s.phase('check.0'))
  // The supplier now meets an immature batch-two crop. Make it mature.
  let r
  for (let i = 0; i < 40 && !/bag space/.test(r?.why || ''); i++) {
    r = await s.tick('ozo')
    if (r.state === 'growing') { for (let k = 0; k < 7; k++) s.f.advanceGrowth(); s.w.advance(3000) }
  }
  assert.match(r.why, /bag space/)
  assert.equal(s.count('ozo/cut'), 3)
  assert.equal(bot._board.summary().activeHolds, 0)
  bot.inventory.emptySlotCount = () => 12
  await s.drive(s.done)
  assert.equal(s.count('ozo/cut'), 6)
  assert.equal(s.bag('smeo').bread, 2)
})

// A seed item entity from the cut that reaches the bag only after the replant
// has saved its before-image can hide the seed consumed by placement.
function straggler(when, silent = false) {
  return async t => {
    const s = scenario(t)
    const bot = s.w.agents.ozo.bot
    bot.inventory = Object.assign(new (require('events').EventEmitter)(), bot.inventory)
    bot.QUICK_BAR_START = 36
    bot.quickBarSlot = 1
    let pending = 0, deliveredAfterBaseline = false
    const baseline = () => fs.existsSync(path.join(s.w.agents.ozo.folder, s.id + '.replant.0.0.json'))
    s.hooks.event = (who, kind, a) => {
      if (who !== 'ozo') return
      if (kind === 'pickup' && s.count('ozo/pickup') === 1) { a.bag.wheat_seeds -= 1; pending = 1 }
      if (when === 'after placing' && kind === 'wheat_seeds' && pending && baseline()) {
        const n = a.bag.wheat_seeds
        const seeds = count => ({ name: 'wheat_seeds', count })
        bot.inventory.emit('updateSlot', silent ? 38 : 37, seeds(n + 1), seeds(n))
        a.bag.wheat_seeds += pending; pending = 0; deliveredAfterBaseline = true
      }
    }
    s.hooks.equip = (who, item, a) => {
      if (when === 'while equipping' && who === 'ozo' && item.name === 'wheat_seeds' && pending && baseline()) {
        a.bag.wheat_seeds += pending; pending = 0; deliveredAfterBaseline = true
      }
    }
    await s.drive(s.phase('cut.0.0'))
    let last
    for (let i = 0; i < 30 && !deliveredAfterBaseline; i++) last = await s.tick('ozo')
    assert.ok(deliveredAfterBaseline, 'precondition: the late seed arrived after the replant before-image')
    const reasons = [last.why]
    const replanted = () => H.records(s.w.agents.ozo).some(r => r.id === 'ozo/' + s.id + '.replant.0.0')
    for (let i = 0; i < 12 && !replanted(); i++) {
      last = await s.tick('ozo')
      if (last.state === 'blocked') reasons.push(last.why)
    }
    assert.equal(bot.inventory.listenerCount('updateSlot'), 0)
    if (silent) {
      assert.equal(replanted(), false)
      assert.equal(s.count('ozo/wheat_seeds'), 4)
      return
    }
    assert.ok(replanted(), 'the supplier should recover from an unrelated seed pickup; after 12 turns it is stuck with ' + JSON.stringify([...new Set(reasons)]))
    await s.drive(s.done)
    assert.equal(s.bag('ozo').wheat + s.bag('smeo').wheat + s.stock.wheat, 0)
    assert.equal(s.bag('smeo').bread, 2)
  }
}
test('late seeds while equipping refresh the empty plot baseline', straggler('while equipping'))
test('late seeds after placement preserve a measured held-slot debit', straggler('after placing'))
test('a debit on another slot cannot confirm a replant', straggler('after placing', true))
