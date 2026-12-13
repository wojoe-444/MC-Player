'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')
const goals = require('mineflayer-pathfinder/lib/goals')
const { Scheduler } = require('../brain/scheduler')
const WM = require('../brain/memory/world')
const register = require('../brain/board')
const F = require('../tools/offline/lib/coal-field')
const { observe } = require('../tools/offline/lib/coal-observer')
const { judge } = require('../tools/offline/lib/coal-verdict')
const Ag = require('../tools/offline/lib/agents')
const Board = require('../tools/offline/lib/board')
const worldId = 'campaign:synthetic:1'

async function exercise(t, arm, onLead) {
  const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'coal-field-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dir = Board.dirOf(root), agents = Ag.roster(F.bots)
  assert.ok(Board.prepare({ dir, agents, worldId }).created)
  const envs = {}, desc = F.describe(arm)
  for (const a of agents) {
    a.stateDir = path.join(root, a.id)
    fs.mkdirSync(a.stateDir)
    fs.copyFileSync(path.resolve('bots', a.id, 'profile.json'), path.join(a.stateDir, 'profile.json'))
    envs[a.id] = { ...Board.envFor(a, dir), BOT_WORLD_ID: worldId, NODE_OPTIONS: '--require offline', BOT_TEACH_COAL: '1', BOT_TEACH_COAL_FEEDBACK: '1', BOT_TEACH_COAL_APPROACH: '1', GATE: 'off', LEASE: 'off', PENDING_CMD: 'stop', BRAIN_DISABLE: 'autopilot' }
  }
  F.prepare(arm, agents, envs, worldId)
  for (const env of Object.values(envs)) {
    assert.equal(env.BOT_TEACH_COAL_FEEDBACK, undefined)
    assert.equal(env.BOT_TEACH_COAL_APPROACH, undefined)
  }
  for (const env of Object.values(envs)) {
    assert.equal(env.GATE, undefined)
    assert.equal(env.LEASE, undefined)
    assert.equal(env.PENDING_CMD, undefined)
    assert.equal(env.BRAIN_DISABLE, 'pilot,router')
    assert.equal(env.BOT_MODE, 'autonomous')
    assert.match(env.NODE_OPTIONS, /^--require offline --require ".*coal-observer.js"$/)
  }
  const traces = { ozo: [], smeo: [] }, players = {}, since = F.now()
  for (const a of agents) {
    a.botDir = a.stateDir
    a.player = Ag.playerOf(a.stateDir)
  }
  const context = { agents, worldId, since, until: since + 180e6 }
  const monitor = F.monitor(arm, dir, context)
    let block = 'coal_ore'
  const cell = new Vec3(...F.target)
  const replace = async cmd => {
    if (cmd === 'execute if block 7 65 0 minecraft:copper_ore' && block === 'copper_ore') return 'Test passed'
    assert.match(cmd, /if block .*coal_ore run setblock .*copper_ore/)
    block = 'copper_ore'
    return 'Changed the block at 7, 65, 0'
  }
  await monitor.tick(replace)
  assert.equal(block, 'coal_ore')
  const turns = {}
  for (const a of agents) {
    const { id, username, stateDir } = a, statePath = f => path.join(stateDir, f)
    const profile = JSON.parse(fs.readFileSync(statePath('profile.json')))
    const policy = JSON.parse(fs.readFileSync(statePath('teaching.json')))
    assert.deepEqual(policy, { ...desc.policies.find(p => p.writer === id), world: worldId })
    const pos = desc.starts[id].slice(0, 3)
    await F.stage(a, async cmd => { assert.ok(cmd.includes(username)); return 'Test passed' }, async () => ({ inv: desc.bags[id], pos, day: 1000 }))
    const scheduler = new Scheduler()
    const bot = Object.assign(new EventEmitter(), {
      username, _client: { write() {} }, time: { age: 90, timeOfDay: 1000 },
      health: 20, food: 20, game: { dimension: 'overworld' }, entity: { position: new Vec3(...pos) },
      inventory: { items: () => Object.entries(desc.bags[id]).map(([name, count]) => ({ name, count })) },
      _ap: { active: () => true, S: { inZone: () => true, noDigAt: () => false } },
      world: { raycast: () => bot.entity.position.x < 0 ? { position: new Vec3(0, 65, 0) } : null },
      blockAt: p => ({ name: cell.equals(p) ? block : 'air', skyLight: 15 })
    })
    const api = { bot, scheduler, statePath, goals, profile: { get: () => profile }, worldId, boardDir: dir, boardWriter: id,
      nav: { async goto(goal) {
        bot.entity.position = new Vec3(-3, 64, 3)
        bot.emit('move')
        bot.entity.position = new Vec3(goal.x - 1, goal.y - 1, goal.z)
        return { ok: true }
      } } }
    const { mem, observer } = WM.attach({ bot, api, dir: statePath('memory'), legacy: false })
    t.after(() => { observer.stop(); mem.dispose() })
    bot._memory = { world: mem, brief: () => ({}), status: () => ({ world: { observer: observer.status() } }) }
    const previous = process.env.BOT_TEACH_COAL
    process.env.BOT_TEACH_COAL = envs[id].BOT_TEACH_COAL
    try { assert.ok(register(api)) } finally {
      if (previous === undefined) delete process.env.BOT_TEACH_COAL
      else process.env.BOT_TEACH_COAL = previous
    }
    observe(api, e => {
      traces[id].push(e)
      fs.appendFileSync(statePath('coal-events.jsonl'), JSON.stringify(e) + '\n')
    }, require('../brain/los'))(mem)
    turns[id] = { bot, mem, observer, scheduler, api, stateDir }
  }
  for (const id of F.bots) {
    const { bot, mem, observer, scheduler, api, stateDir } = turns[id]
    if (id === 'ozo') mem.observeBlock({ dim: 'overworld', pos: cell, name: block, eye: bot.entity.position.offset(0, 1.62, 0), via: 'sight' })
    scheduler.submit({ name: 'autopilot', priority: 45, run(ctx) {
      if (api.offerTeaching?.(ctx)) return ctx.idleRetry
      return new Promise(() => {})
    } })
    scheduler.pump()
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
    observer.stop()
    mem.save()
    const name = Ag.playerOf(stateDir), summary = Ag.memorySummary(stateDir, worldId, name)
    players[id] = { name, isolated: summary.worldOk && summary.playerOk, cell: mem.cellsNear('overworld', cell, 0)[0]?.rec }
    if (id === 'ozo' && onLead) await onLead(dir, context, traces)
    await monitor.tick(replace)
  }
  return { arm, traces, players, worldId, since, changes: monitor.changes, board: Board.summarize(dir),
    events: F.journal(dir), complete: true, finalBlock: block }
}

test('same fixture and budget, strict development arms', () => {
  assert.equal(new Set(F.arms.map(a => F.describe(a).fixture)).size, 1)
  assert.equal(F.world.id, 'dev-01')
  assert.throws(() => F.scenario('acceptance'))
  const at = (x, y, z) => {
    if (y === 63) return 'minecraft:grass_block'
    if (x === 0 && Math.abs(z) <= 2) return 'minecraft:stone'
    if (x === 7 && z === 0 && y <= 65) return y === 65 ? 'minecraft:coal_ore' : 'minecraft:stone'
    return 'minecraft:air'
  }
  F.verifyStage(at)
  assert.throws(() => F.verifyStage((x, y, z) => x === 0 && y === 65 ? 'minecraft:air' : at(x, y, z)))
  assert.throws(() => F.verifyStage(() => 'minecraft:air'))
})
for (const arm of F.arms) test('synthetic field with real board, scheduler and memory: ' + arm, async t => {
  const data = await exercise(t, arm)
  assert.equal(judge(data).status, 'pass', JSON.stringify(judge(data)))
  const edit = (mutate, expected = 'fail') => {
    const d = structuredClone(data)
    mutate(d)
    assert.equal(judge(d).status, expected, String(mutate))
  }
  edit(d => { d.complete = false }, 'inconclusive')
  edit(d => d.traces.smeo.push({ type: 'interaction' }))
  if (arm === 'disabled' || arm === 'decline') {
    edit(d => { d.traces.smeo = [] }, 'inconclusive')
    edit(d => d.traces.smeo.push({ type: 'goal' }))
    return
  }
  edit(d => { d.traces.smeo[0].known = true }, 'inconclusive')
  edit(d => { d.traces.smeo.find(e => e.type === 'goal').prior = true })
  edit(d => { d.events.at(-1).body.x = 7 })
  edit(d => { d.events.at(-1).at += 6000 })
  edit(d => { d.events.at(-1).t = 'hold' })
  edit(d => { d.traces.ozo.find(e => e.type === 'dispatch').granted = true })
  edit(d => { d.traces.smeo.find(e => e.type === 'submit').tick += 6000 })
  edit(d => { d.traces.smeo = d.traces.smeo.filter(e => e.type !== 'sight') })
  edit(d => { d.traces.smeo.push(d.traces.smeo.find(e => e.type === 'goal')) })
  edit(d => { d.traces.smeo.find(e => e.type === 'goal').seq = 0 })
  edit(d => { d.traces.smeo.find(e => e.type === 'dispatch').priority = 45 })
  edit(d => { d.traces.smeo = d.traces.smeo.filter(e => e.type !== 'move') })
  edit(d => { d.traces.smeo.find(e => e.type === 'sight').ray = false })
  edit(d => { d.players.smeo.cell.o = 'self' })
  if (arm === 'changed') {
    edit(d => { d.changes = [] }, 'inconclusive')
    edit(d => { d.changes[0].before = d.traces.ozo.find(e => e.type === 'published').us - 84000 }, 'inconclusive')
    edit(d => { d.changes[0].after = d.traces.smeo.find(e => e.type === 'sight' && e.cell[0] === 7).us }, 'inconclusive')
    edit(d => { d.changes[0].after = d.traces.smeo.at(-1).us }, 'inconclusive')
    edit(d => { d.events.at(-1).body.result = 'confirmed' })
  }
})

test('changed runner waits for both streams and verifies exactly once', async t => {
  await exercise(t, 'changed', async (dir, context, traces) => {
    const file = id => path.join(context.agents.find(a => a.id === id).botDir, 'coal-events.jsonl')
    const board = path.join(dir, 'board.jsonl')
    const journal = fs.readFileSync(board, 'utf8')
    const lines = rows => rows.map(e => JSON.stringify(e) + '\n').join('')
    const submit = traces.ozo.find(e => e.type === 'submit')
    const prefix = lines(traces.ozo.slice(0, traces.ozo.indexOf(submit) + 1))
    const marker = { ...traces.ozo.find(e => e.type === 'published'), us: submit.us + 219000 }
    const publish = (patch = {}) => fs.writeFileSync(file('ozo'), prefix + lines([{ ...marker, ...patch }]))
    let us = marker.us - 84000
    const make = (opts = {}) => F.monitor('changed', dir, { ...context, clock: () => us, ...opts })
    const monitor = make()
    const unexpected = cmd => assert.fail(cmd)
    const wait = async (m = monitor) => {
      await m.tick(unexpected)
      assert.deepEqual(m.changes, [])
    }

    // Journal is already committed at the historical -84 ms poll.
    fs.writeFileSync(file('ozo'), prefix)
    await wait()
    us = marker.us
    publish()
    await wait(make()) // strict inequality
    us += 416000
    fs.writeFileSync(file('ozo'), prefix + JSON.stringify(marker))
    await wait() // parseable but unterminated
    fs.appendFileSync(file('ozo'), '\n')
    fs.writeFileSync(board, journal.slice(0, -1))
    await wait()
    fs.writeFileSync(board, journal)
    for (const patch of [{ seq: marker.seq - 1 }, { lid: 'coal-check' }, { granted: true },
      { us: context.since - 1 }, { us: null }]) {
      publish(patch)
      await wait()
    }
    publish()
    await wait(make({ until: us }))
    const expired = make({ until: us + 1 })
    fs.unlinkSync(file('ozo'))
    await wait(expired)
    us++
    publish()
    await wait(expired)
    await wait(make({ worldId: 'campaign:old:1' }))
    const learner = lines(traces.smeo)
    const sight = { type: 'sight', cell: F.target, us: us - 1 }
    fs.appendFileSync(file('smeo'), JSON.stringify(sight))
    await wait()
    fs.appendFileSync(file('smeo'), '\n')
    await wait()
    fs.writeFileSync(file('smeo'), learner)

    const changed = 'Changed the block at 7, 65, 0'
    for (const responses of [['Test failed', 'Test passed'], [changed, 'Test failed']]) {
      const failed = make()
      await failed.tick(async () => responses.shift())
      assert.equal(failed.changes[0].ok, false)
      await failed.tick(unexpected)
    }
    const calls = []
    const before = us
    await monitor.tick(async cmd => {
      calls.push(cmd)
      await monitor.tick(unexpected)
      us += 500
      return calls.length === 1 ? changed : 'Test passed'
    })
    await monitor.tick(unexpected)
    assert.deepEqual(calls, [
      'execute if block 7 65 0 minecraft:coal_ore run setblock 7 65 0 minecraft:copper_ore',
      'execute if block 7 65 0 minecraft:copper_ore'
    ])
    assert.deepEqual(monitor.changes, [{ before, after: before + 1000, seq: marker.seq, ok: true }])
    fs.writeFileSync(file('ozo'), lines(traces.ozo))
  })
})
