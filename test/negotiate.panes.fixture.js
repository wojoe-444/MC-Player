'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const H = require('./negotiate.helpers')
const registerBoard = require('../brain/board')
const register = require('../brain/negotiate')
const memory = require('../brain/memory/consolidate')
const { createDirector } = require('../brain/pilot/director')

function boot(world, id, profile, inventory, adapter) {
  const dir = path.join(world.dir, id)
  fs.mkdirSync(dir, { recursive: true })
  const statePath = f => path.join(dir, f)
  const now = () => world.wall
  const bot = {
    username: id, time: { get age() { return world.tick } },
    inventory: { items: () => [{ name: 'glass', count: inventory.glass }] },
    on() {}, once() {}, removeListener() {},
  }
  const board = registerBoard({ bot, boardDir: world.boardDir, boardWriter: id, worldId: H.WORLD })
  const experience = memory.open({ dir: statePath('memory'), world: { id: H.WORLD }, player: id, now })
  bot._memory = { experience }
  const st = { running: null, queue: [], quietForS: 999, idleAfterS: 15 }
  const api = {
    bot, statePath, now, negotiateOn: true, negotiateAdapter: adapter,
    profile: { get: () => ({ trade: { keep: { glass: profile.reserve }, devPaneBatches: profile.batches } }) },
    scheduler: { status: () => st },
  }
  const pilot = api.pilot = createDirector({
    api, cfg: { mode: 'live' }, now, snapshot: () => ({ health: 20 }), feed: { note() {} },
    files: { log: statePath('pilot.jsonl'), feedback: statePath('feedback.json') },
  })
  const mod = register(api)
  mod.start()
  return {
    id, pilot, st, experience, trade: bot._negotiate,
    view: () => bot._board.view({ includeDead: true }),
    stop() { mod.stop(); experience.dispose(); board?.stop?.() },
  }
}

async function trial(profiles) {
  assert.ok(!process.env.BOT_SETTLEMENT && process.env.BOT_NEGOTIATE !== '0')
  const world = H.createWorld()
  const ids = ['ozo', 'smeo']
  const bags = Object.fromEntries(ids.map(id => [id, { glass: profiles[id].glass }]))
  const bots = {}
  let transfers = 0
  // The fake world moves items only on a real handover. No remote inventory query.
  function start(id) {
    bots[id] = boot(world, id, profiles[id], bags[id], {
      canGive: () => ({ ok: true }),
      async give({ to, item, units }) {
        assert.equal(item, 'glass')
        assert.ok(to !== id && bags[id].glass >= units)
        bags[id].glass -= units
        bags[to].glass += units
        transfers++
        return { ok: true }
      },
    })
  }
  const view = () => {
    const v = bots.ozo.view()
    assert.ok(v.ok)
    return { clock: v.clock, records: v.records }
  }
  function listen() {
    for (let i = 0; i < 4; i++) {
      for (const id of ids) assert.ok(bots[id].trade.tick().ok)
      world.advance(40)
    }
  }
  const promises = id => bots[id].experience.promise.list({ to: ids.find(other => other !== id) })
  try {
    for (const id of ids) {
      start(id)
      const n = profiles[id].owed
      if (n) assert.ok(bots[id].experience.promise.make({
        text: 'glaze the greenhouse', to: 'walter', vis: 'private', need: { item: 'glass', n },
      }).ok)
    }
    const before = view()
    for (const a of Object.values(bots)) {
      a.st.running = { name: 'autopilot', priority: 45 }
      await a.pilot.tick()
      a.st.running = null
    }
    assert.deepEqual(view(), before)
    for (const id of ids) await bots[id].pilot.tick()
    const asked = view()
    listen()
    const agreed = view()
    for (const id of ids) assert.equal(bots[id].trade.permission().granted, false)
    if (agreed.records.some(r => r.kind === 'offer')) {
      const saved = {}
      for (const id of ids) {
        assert.deepEqual(promises(id).map(p => p.status), ['open'])
        saved[id] = promises(id)[0].id
        bots[id].st.running = { name: 'autopilot', priority: 45 }
        await bots[id].pilot.tick()
        bots[id].stop()
        delete bots[id]
      }
      assert.equal(transfers, 0)
      for (const id of ids) start(id)
      listen()
      for (const id of ids) {
        assert.deepEqual(promises(id).map(p => [p.id, p.status]), [[saved[id], 'open']])
        await bots[id].pilot.tick()
      }
      listen()
      for (const id of ids) assert.deepEqual(promises(id).map(p => [p.id, p.status]), [[saved[id], 'kept']])
    } else {
      for (const id of ids) assert.deepEqual(promises(id), [])
    }
    world.advance(8000)
    for (const id of ids) await bots[id].pilot.tick()
    listen()
    return { before, asked, agreed, after: view(), bags, transfers }
  } finally {
    for (const a of Object.values(bots)) a.stop()
    fs.rmSync(world.dir, { recursive: true, force: true })
  }
}
module.exports = { trial }
