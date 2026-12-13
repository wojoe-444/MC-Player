'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const goals = require('mineflayer-pathfinder/lib/goals')
const { Scheduler } = require('../brain/scheduler')
const memory = require('../brain/memory/world')
const { DEFAULTS, createObserver } = require('../brain/memory/world/observer')
const board = require('../brain/board')
const Store = require('../brain/board/store')
const { clock, fakeBot, fakeWorld, tmp, Vec3 } = require('./worldmem.helpers')

const target = new Vec3(10, 65, 0)
const coal = 'coal_ore', copper = 'copper_ore'
const world = 'campaign:passive:614'

async function campaign(t, start = 600, probeOnly = false) {
  const root = tmp('passive-614-')
  const boardDir = path.join(root, 'board')
  const terrain = fakeWorld().set(10, 65, 0, coal)
  const time = clock()
  const live = new Map()
  const flags = { BOT_BOARD: '1', BOT_TEACH_COAL: '1', BOT_TEACH_COAL_FEEDBACK: '1' }
  const prior = Object.fromEntries(Object.keys(flags).map(k => [k, process.env[k]]))
  t.after(() => {
    for (const [k, v] of Object.entries(prior)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    for (const m of live.keys()) m.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  })
  Object.assign(process.env, flags)
  assert.ok(Store.init({ dir: boardDir, world, writers: ['ozo', 'smeo'] }).ok)
  let age = start
  function advance(ticks) {
    age += ticks
    time.adv(ticks * 50)
    for (const bot of live.values()) Object.assign(bot.time, { age, timeOfDay: age % 24000 })
  }
  function attach(writer) {
    const dir = path.join(root, writer)
    const statePath = f => path.join(dir, f)
    fs.mkdirSync(dir, { recursive: true })
    const teacher = writer === 'ozo'
    fs.writeFileSync(statePath('teaching.json'), JSON.stringify({
      world, writer, choice: teacher ? 'share' : 'follow', radius: 20, publicCentre: { x: 0, y: 64, z: 0 }
    }))
    const here = [8.5, 64, 0.5]
    const bot = fakeBot(terrain, { username: writer + 'Offline', pos: teacher ? here : [0, 64, 0] })
    Object.assign(bot, {
      time: { age, timeOfDay: age % 24000 }, health: 20, food: 20,
      inventory: { items: () => [teacher ? { name: 'coal', count: 8 } : { name: 'stone_pickaxe', count: 1 }] },
      _ap: { active: () => true, S: { inZone: () => true, noDigAt: () => false } }
    })
    const scheduler = new Scheduler({ now: time.now })
    const api = { bot, scheduler, statePath, goals, boardDir, boardWriter: writer, worldId: world, now: time.now }
    if (!teacher) api.nav = { async goto() { bot.entity.position = new Vec3(...here); return { ok: true } } }
    const { mem, observer: initial } = memory.attach({ bot, api, dir: statePath('memory'), legacy: false,
      cfg: { observer: { budgetMs: Infinity } } })
    let observer = initial
    observer.stop() // Drive the real sample synchronously, without racing the timers.
    live.set(mem, bot)
    bot._memory = { world: mem, brief: () => ({ holds: [] }) }
    assert.ok(board(api))
    const starts = [], errors = [], passive = [], direct = []
    scheduler.on('start', task => starts.push(task.name))
    scheduler.on('failed', (_, e) => errors.push(e.message))
    const observe = mem.observeBlock.bind(mem)
    let sampling = false
    mem.observeBlock = input => {
      const result = observe(input)
      if (input.via === 'sight' && target.equals(input.pos) && result.ok && !result.rejected) {
        (sampling ? passive : direct).push(input.name)
      }
      return result
    }
    return {
      passive, direct, starts,
      probesOnly() { observer = createObserver({ bot, mem, now: time.now, cfg: { rays: 0 } }) },
      onStart(fn) { scheduler.once('start', fn) },
      receipts: () => fs.readdirSync(dir).filter(f => f.startsWith('coal-feedback-')).length,
      facts: () => bot._board.view({ kind: 'fact' }).records,
      cell: () => ({ ...mem.cellsNear('overworld', target, 0)[0]?.rec }),
      probes: () => observer.stats.probed,
      sample() {
        sampling = true
        try { observer.sample() } finally { sampling = false }
        assert.equal(observer.stats.errors, 0, observer.stats.lastError)
        assert.equal(observer.stats.rays, observer.stats.samples * observer.status().cfg.rays)
        return observer.stats
      },
      async idle() {
        scheduler.tick()
        await new Promise(resolve => setImmediate(resolve))
        scheduler.pump()
        assert.deepEqual(errors, [])
      },
      close() { mem.dispose(); live.delete(mem) }
    }
  }
  const publisher = attach('ozo')
  publisher.sample()
  await publisher.idle()
  assert.equal(publisher.facts()[0]?.id, 'ozo/coal-sighting')
  const original = publisher.cell()
  if (probeOnly) publisher.probesOnly()
  return {
    publisher, original, advance,
    restart: () => attach('ozo'),
    wall: on => terrain.fill(9, 64, -1, 9, 67, 1, on ? 'stone' : 'air'),
    async reply() {
      terrain.set(10, 65, 0, copper)
      advance(20)
      const peer = attach('smeo')
      await peer.idle()
      assert.deepEqual(peer.facts()[1]?.body, { lead: 'ozo/coal-sighting', result: 'corrected' })
      peer.close()
      advance(20)
    }
  }
}

function outcome(o) {
  return { starts: o.starts, receipts: o.receipts(), direct: o.direct, passive: o.passive }
}
const quiet = { starts: [], receipts: 0, direct: [], passive: [] }
const claimed = { ...quiet, starts: ['board.teaching'], receipts: 1 }

test('idle before the first sample after restart gives a direct copper sight', async t => {
  const c = await campaign(t)
  c.publisher.close()
  await c.reply()
  const o = c.restart()
  assert.deepEqual(o.cell(), c.original)
  await o.idle()
  assert.deepEqual(outcome(o), { ...claimed, direct: [copper] })
  assert.equal(o.cell().k, copper)
})

for (const rays of [DEFAULTS.rays, 0]) {
  test('visible unchanged coal sampled before the reply, rays=' + rays, async t => {
    const c = await campaign(t, 600, rays === 0)
    const watcher = c.publisher
    watcher.passive.length = 0
    c.advance(40)
    const probes = watcher.probes()
    assert.equal(watcher.sample().probed, probes + 1)
    assert.ok(watcher.passive.includes(coal))
    assert.equal(watcher.cell().k, coal)
    assert.ok(watcher.cell().n > c.original.n)
    assert.ok(watcher.cell().t > c.original.t)
    const refreshed = watcher.cell()
    watcher.close()
    await c.reply()
    const o = c.restart()
    assert.deepEqual(o.cell(), refreshed)
    await o.idle()
    // Report reachability without prescribing whether another coal sight should veto.
    t.diagnostic(JSON.stringify({ passiveBeforeReply: watcher.passive, ...outcome(o), final: o.cell().k }))
    if (o.cell().k === copper) assert.deepEqual(outcome(o), { ...claimed, direct: [copper] })
    else assert.deepEqual(o.cell(), refreshed)
  })
}

test('first sample 500 ms after restart learns copper before idle', async t => {
  const c = await campaign(t)
  c.publisher.close()
  await c.reply()
  const o = c.restart()
  assert.deepEqual(o.cell(), c.original)
  c.advance(10)
  o.sample()
  assert.equal(o.cell().k, copper)
  assert.ok(o.passive.includes(copper))
  await o.idle()
  assert.deepEqual(outcome(o), { ...quiet, passive: o.passive })
})

test('wall blocks both sights, later visibility permits passive learning', async t => {
  const c = await campaign(t)
  c.publisher.close()
  await c.reply()
  c.wall(true)
  const o = c.restart()
  c.advance(10)
  assert.equal(o.sample().probed, 0)
  await o.idle()
  assert.deepEqual(outcome(o), claimed)
  assert.deepEqual(o.cell(), c.original)
  c.wall(false)
  c.advance(80)
  await o.idle()
  assert.deepEqual(outcome(o), claimed)
  assert.deepEqual(o.cell(), c.original)
  o.sample()
  assert.ok(o.passive.includes(copper))
  assert.deepEqual(outcome(o), { ...claimed, passive: o.passive })
  assert.equal(o.cell().k, copper)
})

test('late reply before the window closes, lead expired by next morning', async t => {
  const c = await campaign(t, 10970)
  c.publisher.close()
  await c.reply()
  const o = c.restart()
  c.wall(true)
  assert.equal(o.sample().probed, 0)
  assert.equal(o.facts().length, 2)
  await o.idle()
  assert.deepEqual(outcome(o), quiet)
  c.advance(24000 - 11010)
  c.wall(false)
  assert.deepEqual(o.facts().map(f => f.id), ['smeo/coal-check'])
  await o.idle()
  assert.deepEqual(outcome(o), quiet)
  assert.deepEqual(o.cell(), c.original)
})

test('passive copper on the publishing bot before the next scheduler tick', async t => {
  const c = await campaign(t)
  const o = c.publisher
  await c.reply()
  c.advance(40)
  o.sample()
  assert.equal(o.cell().k, copper)
  assert.ok(o.passive.includes(copper))
  await o.idle()
  assert.deepEqual(o.starts, ['board.teaching']) // publication only
  assert.deepEqual(o.direct, [coal])
  assert.equal(o.receipts(), 0)
})

test('a sample at task start can preempt the claim after admission', async t => {
  const c = await campaign(t)
  c.publisher.close()
  await c.reply()
  const o = c.restart()
  o.onStart(() => o.sample())
  await o.idle()
  assert.deepEqual(o.starts, ['board.teaching'])
  assert.equal(o.receipts(), 0)
  assert.deepEqual(o.direct, [])
  assert.ok(o.passive.includes(copper))
  assert.equal(o.cell().k, copper)
})

test('hidden first sample preserves the opportunity if the wall clears before idle', async t => {
  const c = await campaign(t)
  c.publisher.close()
  await c.reply()
  const o = c.restart()
  c.wall(true)
  c.advance(10)
  assert.equal(o.sample().probed, 0)
  assert.deepEqual(o.cell(), c.original)
  c.wall(false)
  await o.idle()
  assert.deepEqual(outcome(o), { ...claimed, direct: [copper] })
  assert.equal(o.cell().k, copper)
})
