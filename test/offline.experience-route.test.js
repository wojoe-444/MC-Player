'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const os = require('os')
const cp = require('child_process')
const { EventEmitter } = require('events')
const { gzipSync } = require('zlib')
const E = require('../tools/offline/lib/experience-route')
const { protocol } = require('../tools/offline/proximity-field')
const { createDetourTrace } = require('../tools/offline/lib/detour-trace')
const asyncFs = require('node:fs/promises')
const { setTimeout: sleep } = require('node:timers/promises')
const W = require('../tools/offline/lib/experience-walker')
const K = require('../tools/offline/lib/experience-fork')
const R = require('../tools/offline/lib/experience-run')
const Y = require('../tools/offline/lib/experience-synth')
const { N } = Y
const { offlineUuid } = require('../tools/offline/lib/agents')
const { attach } = require('../brain/nav/travel')

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'route-test-'))
  t.after(() => require('../tools/offline/lib/campaign-fs').removeInside(os.tmpdir(), root))
  const dir = Y.makeCode(path.join(root, 'code'))
  const modules = path.join(root, 'modules')
  fs.mkdirSync(modules)
  const build = { dir, commit: 'a'.repeat(40), digest: K.buildDigest(dir).digest }
  return { root, modules, build, bedDir: root, player: 'ozo', worldId: 'campaign:test:1' }
}

function network(dir) {
  const bot = Object.assign(new EventEmitter(), {
    username: 'OzoOffline', entity: { position: { ...W.A } }, time: { timeOfDay: 1000 }, inventory: { items: () => [{ name: 'bread', count: 8 }] }
  })
  const nav = { async gotoOnce(g) { bot.entity.position = g; return { ok: true } } }
  const goals = { GoalNear: class { constructor(x, y, z) { Object.assign(this, { x, y, z }) } } }
  nav.travel = attach({ bot, nav, goals, dir, env: { BOT_WORLD_ID: 'campaign:test:1' } })
  nav.travel.start()
  return { bot, nav }
}

test('real recorder verifies a simulated round trip, reloads by identity and reports dispatched waypoints only', async t => {
  const { root } = fixture(t)
  const dir = path.join(root, 'memory')
  const { bot, nav } = network(dir)
  for (const dest of [W.B, W.A]) {
    const rec = nav.travel.begin(dest)
    const from = bot.entity.position.x
    for (let i = 1; i <= 28; i++) {
      bot.entity.position = { x: from + (dest.x - from) * i / 28, y: 64, z: Math.min(i, 28 - i, 8) }
      for (let j = 0; j < 10; j++) bot.emit('physicsTick')
    }
    assert.ok(rec.end({ ok: true }).ok)
  }
  nav.travel.stop()
  const retained = network(dir).nav, reset = network(path.join(root, 'empty')).nav
  const events = []
  await W.revisit(reset, m => events.push(m))
  assert.deepEqual(events.map(e => e.kind), ['decision'])
  await W.revisit(retained, m => events.push(m))
  assert.deepEqual(events.map(e => e.kind), ['decision', 'decision', 'memory-used', 'traverse'])
  assert.equal(events[2].key, events[1].keys[0])
  assert.equal(events[3].edge, events[2].key)
  const noDispatch = network(dir).nav
  noDispatch.travel.follow = async () => ({ ok: false, why: 'no driver' })
  await W.revisit(noDispatch, m => events.push(m))
  assert.equal(events.filter(e => e.kind === 'memory-used').length, 1)
})

function savedWorld(root) {
  const world = path.join(root, 'world'), inv = { bread: 8 }
  fs.mkdirSync(path.join(world, 'playerdata'), { recursive: true })
  const nbt = (...fields) => gzipSync(Buffer.concat([Buffer.from([10]), N.str(''), N.compound(...fields)]))
  const compound = (k, ...fields) => N.named(10, k, N.compound(...fields))
  const str = (k, v) => N.named(8, k, N.str(v))
  fs.writeFileSync(path.join(world, 'level.dat'), nbt(compound('Data', str('LevelName', 'world'), N.named(4, 'Time', N.i64(1000)),
    compound('WorldGenSettings', N.named(4, 'seed', N.i64(453001))), compound('Version', str('Name', '1.21.6')))))
  const pos = [-27.5, 64, 0.5].map(v => { const b = Buffer.alloc(8); b.writeDoubleBE(v); return b })
  fs.writeFileSync(path.join(world, 'playerdata', offlineUuid('OzoOffline') + '.dat'), nbt(N.named(9, 'Pos', N.list(6, pos)),
    N.named(9, 'Inventory', N.list(10, [N.compound(str('id', 'minecraft:bread'), N.named(3, 'count', N.i32(inv.bread)))]))))
  return world
}

test('campaign through both scratch installs preserves the source, bag and first-life boundary', async t => {
  const ctx = fixture(t), { root, build } = ctx
  const { store } = Y.makeStore(root)
  const agents = { ozo: { username: 'OzoOffline' } }
  assert.ok(store.create('route', { world: { seed: 453001, gameVersion: '1.21.6', levelName: 'world' }, agents: [{ id: 'ozo', ...agents.ozo }] }).ok)
  const train = E.install(path.join(root, 'training'), build, ctx.modules)
  fs.writeFileSync(path.join(train.state, 'learned'), 'route-key')
  const saved = store.save('route', { worldDir: savedWorld(root), agents: { ozo: train.state }, identity: { agents }, exclude: [/^(profile|zone)\.json$/], provenance: { code: { commit: build.commit } } })
  assert.ok(saved.ok, saved.reason)
  const before = K.treeHash(store.root).hash
  const expDir = path.join(root, 'experiment')
  R.createPlan({ expDir, storeRoot: store.root, sources: [{ name: 'route' }], buildDir: build.dir, commit: build.commit, repeats: 1, probes: ['route-revisit'], minFreeBytes: 0 })
  let locks = 0, held = false
  const result = await R.run(expDir, { worldUp: () => ({ up: false }), lock() { assert.ok(!held); held = true; locks++; return () => { held = false } },
    executor: { ...E.executor(ctx), name: 'synthetic-install', async run(spec) {
      assert.ok(held)
      const i = E.install(spec.scratchDir, build, ctx.modules, spec)
      assert.equal(fs.existsSync(path.join(i.state, 'learned')), spec.arm === 'retained')
      fs.writeFileSync(path.join(i.world, 'change'), 'scratch')
      assert.deepEqual(i.saved.inventory, { bread: 8 })
      return { status: 'completed', seconds: 1, events: [], start: { ...i.start, inventory: i.saved.inventory }, build: { ...build, digestAfter: i.digest } }
    } } })
  assert.equal(locks, 2)
  assert.ok(!held && result.integrity)
  const rep = R.analyze(expDir)
  assert.equal(rep.probes[0].complete, 1, JSON.stringify(rep.incomplete))
  assert.equal(K.treeHash(store.root).hash, before)
})

test('guard abort waits for both owned child handles to close and removes the modules junction', async t => {
  const ctx = fixture(t), dir = path.join(ctx.root, 'training')
  const children = []
  function spawn() {
    const child = cp.spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { windowsHide: true })
    children.push(child)
    return child
  }
  await assert.rejects(E.session(ctx, dir, null, {
    preflight: async () => ({ ok: true }), guardMs: 20, worldUp: () => ({ up: children.length === 2, reasons: ['fixture'] }),
    async launch(o) { assert.equal(o.serverIp, '127.0.0.1'); o.onChild(spawn()); return { rcon: { close() {} }, async stop() {} } },
    async run(rc, installed, ctx, spec, m) { m.bot = E.own(spawn()); await m.bot.closed }
  }), /game detected/)
  assert.equal(children.length, 2)
  assert.ok(children.every(c => c.exitCode != null || c.signalCode != null))
  assert.ok(!fs.existsSync(path.join(dir, 'bot/node_modules')))
})

test('preflight refusal creates nothing and a resumed stage never rebuilds or gives items', async t => {
  const ctx = fixture(t), dir = path.join(ctx.root, 'training')
  await assert.rejects(E.session(ctx, dir, null, { preflight: async () => ({ ok: false, reason: 'busy' }) }), /busy/)
  assert.ok(!fs.existsSync(dir))
  const commands = []
  await E.stage(async c => commands.push(c), false)
  assert.deepEqual(commands, ['tick freeze'])
  assert.ok(E.near(await E.position(async () => 'Pos: [28.5d, 64.0d, 0.5d]'), W.B))
  assert.ok(!E.near([28.5, 72, 0.5], W.B))
  await assert.rejects(E.position(async () => 'no player'))
})

test('IPC worker success needs RCON arrival, and an inventory mismatch refuses play', async t => {
  const ctx = fixture(t), { root, build } = ctx
  const write = (rel, content) => {
    const f = path.join(build.dir, rel)
    fs.mkdirSync(path.dirname(f), { recursive: true })
    fs.writeFileSync(f, content)
  }
  write('tools/bench/offline-preload.js', '')
  write('tools/offline/lib/seed-random.js', '')
  write('tools/offline/lib/experience-walker.js', `
    process.send({ kind: 'ready', world: process.env.BOT_WORLD_ID, player: 'ozo', segments: [] })
    process.on('message', action => {
      process.send({ kind: 'decision', keys: [] })
      process.send({ kind: 'done', action, ok: true })
    })
  `)
  build.digest = K.buildDigest(build.dir).digest
  const train = E.install(path.join(root, 'training'), build, ctx.modules)
  const worldDir = savedWorld(root)
  const spec = { bot: 'ozo', probe: 'route-revisit', arm: 'reset', build, stateDir: train.state, worldDir, limitSeconds: 5,
    expected: { inventory: { bread: 8 }, stateTreeHash: K.treeHash(train.state).hash, worldKey: 'world:' + K.treeHash(worldDir).hash } }
  async function play(label, count, x) {
    let samples = 0
    return E.session(ctx, path.join(root, label), spec, {
      preflight: async () => ({ ok: true }), worldUp: () => ({ up: false }),
      async launch(o) {
        const server = cp.spawn(process.execPath, ['-e', 'process.stdin.resume()'], { windowsHide: true })
        o.onChild(server)
        const rcon = { close() {}, async cmd(c) {
          if (c === 'save-all flush') return 'Saved the game'
          if (c === 'stop') { server.stdin.end(); return 'Stopping the server' }
          if (c.endsWith(' Inventory')) return '[{id: "minecraft:bread", count: ' + count + '}]'
          if (c.endsWith(' Pos')) return '[' + (samples++ ? x : -27.5) + 'd, 64.0d, 0.5d]'
          return 'Test passed'
        } }
        return { rcon, log: () => '[Server thread/INFO]: Stopping server\nSaving players\nSaving worlds\nThreadedAnvilChunkStorage: All dimensions are saved',
          async stop() { if (server.exitCode == null) { server.stdin.end(); await new Promise(resolve => server.once('exit', resolve)) } } }
      }
    })
  }
  const missed = await play('miss', 8, -27.5)
  assert.deepEqual(missed.events.map(e => e.kind), ['obstacle'])
  const goal = await play('hit', 8, 28.5)
  assert.deepEqual(goal.events.map(e => e.kind), ['goal'])
  assert.equal(goal.events[0].source, 'RCON Pos')
  await assert.rejects(play('wrong-bag', 7, 28.5), /bread/)
})

function detourProbe(t, onPosition, verify) {
  const ctx = fixture(t), { root, build } = ctx
  const write = (rel, content) => {
    const f = path.join(build.dir, rel)
    fs.mkdirSync(path.dirname(f), { recursive: true })
    fs.writeFileSync(f, content)
  }
  write('tools/bench/offline-preload.js', '')
  write('tools/offline/lib/seed-random.js', '')
  write('tools/offline/lib/experience-walker.js', `
    process.send({ kind: 'ready', world: process.env.BOT_WORLD_ID, player: 'ozo', segments: [], routes: {}, obstacles: {} })
    process.on('message', action => setTimeout(() => process.send({ kind: 'done', action, ok: false, err: 'aborted' }), 1500))
  `)
  build.digest = K.buildDigest(build.dir).digest
  const train = E.install(path.join(root, 'training'), build, ctx.modules)
  const worldDir = savedWorld(root)
  const spec = { bot: 'ozo', probe: 'route-revisit', arm: 'reset', build, stateDir: train.state, worldDir, limitSeconds: 10,
    expected: { inventory: { bread: 8 }, stateTreeHash: K.treeHash(train.state).hash, worldKey: 'world:' + K.treeHash(worldDir).hash } }
  const field = { env: {}, installed() {}, ready() {}, expect() {}, command() {}, send() {}, finish() {} }
  let positions = 0
  const dir = path.join(root, 'probe')
  const run = () => E.session({ ...ctx, detour: true, deadline: performance.now() + 60000, field }, dir, spec, {
    verify,
    preflight: async () => ({ ok: true }), worldUp: () => ({ up: false }),
    async launch(o) {
      const server = cp.spawn(process.execPath, ['-e', 'process.stdin.resume()'], { windowsHide: true })
      o.onChild(server)
      const rcon = { close() {}, async cmd(c) {
        if (c === 'save-all flush') return 'Saved the game'
        if (c === 'stop') { server.stdin.end(); return 'Stopping the server' }
        if (c.endsWith(' Inventory')) return '[{id: "minecraft:bread", count: 8}]'
        if (c.endsWith(' Pos')) {
          await onPosition(++positions)
          return '[-27.5d, 64.0d, 0.5d]'
        }
        return 'Test passed'
      } }
      return { rcon, log: () => '[Server thread/INFO]: Stopping server\nSaving players\nSaving worlds\nThreadedAnvilChunkStorage: All dimensions are saved',
        async stop() {
          if (server.exitCode == null && server.signalCode == null) {
            server.stdin.end()
            await new Promise(resolve => server.once('exit', resolve))
          }
        } }
    }
  })
  return { run, dir, build, field }
}

function interceptTrace(t, before) {
  const append = asyncFs.appendFile
  t.mock.method(asyncFs, 'appendFile', async (file, line, ...options) => {
    if (path.basename(file) === 'trace.jsonl') await before(JSON.parse(line))
    return append(file, line, ...options)
  })
}

test('detour samples continue through a slow write and all events drain before verification', async t => {
  let writing = false, overlapped = false, verified
  interceptTrace(t, async e => {
    if (e.kind === 'sample' && !overlapped) {
      writing = true
      await sleep(1100)
      writing = false
    }
    if (e.kind === 'obstacle') await sleep(150)
  })
  const { run, dir, build } = detourProbe(t, async n => {
    if (n === 3) {
      overlapped = writing
      await sleep(300)
    }
  }, () => {
    verified = fs.readFileSync(path.join(dir, 'trace.jsonl'), 'utf8')
    return build.digest
  })
  const result = await run()
  assert.ok(overlapped)
  assert.equal(verified, result.trace.map(e => JSON.stringify(e) + '\n').join(''))
  protocol.timing(dir, result.trace)
  const samples = result.trace.filter(e => e.kind === 'sample')
  assert.ok(samples.length >= 3)
  assert.equal(fs.readFileSync(path.join(dir, 'trace.jsonl'), 'utf8'), result.trace.map(e => JSON.stringify(e) + '\n').join(''))
  const rows = fs.readFileSync(path.join(dir, 'timing.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  const end = rows.pop()
  assert.deepEqual(end, { kind: 'end', rows: samples.length, dropped: 0, sleepMs: 450, maxRows: 1500 })
  rows.forEach((r, i) => {
    assert.equal(r.t, samples[i].t)
    const previous = i ? samples[i - 1].t : 0
    assert.ok(Math.abs(r.intervalMs - (samples[i].t - previous) * 1000) < 0.01)
    const sum = [r.afterMs, r.sleepMs, r.preMs, r.rttMs, r.postMs].reduce((s, v) => s + (v ?? 0), 0)
    assert.ok(Math.abs(sum - r.intervalMs) < 0.02, JSON.stringify(r))
    assert.equal(r.sleepMs == null, i === 0)
  })
  assert.ok(rows[1].rttMs >= 280 && rows[1].loopMaxMs < 250, JSON.stringify(rows[1]))
  // A wall-clock change still fails even with continuous elapsed coverage.
  rows[1].atMs += 200
  fs.writeFileSync(path.join(dir, 'timing.jsonl'), [...rows, end].map(r => JSON.stringify(r) + '\n').join(''))
  assert.throws(() => protocol.timing(dir, result.trace), /wall clock drift/)
})

test('failed play drains the accepted prefix and matching timing before rejection', async t => {
  interceptTrace(t, e => e.kind === 'sample' && sleep(800))
  const { run, dir } = detourProbe(t, n => {
    if (n === 3) throw new Error('synthetic position failure')
  })
  await assert.rejects(run(), /synthetic position failure/)
  const trace = fs.readFileSync(path.join(dir, 'trace.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.deepEqual(trace.map(e => e.kind), ['ready', 'sample'])
  assert.equal(protocol.timing(dir, trace).samples, 1)
  assert.ok(!fs.existsSync(path.join(dir, 'bot/node_modules')))
})

test('late append failure aborts before verification and leaves prior records', async t => {
  let verified = false
  interceptTrace(t, async e => {
    if (e.kind === 'obstacle') { await sleep(100); throw new Error('synthetic disk failure') }
  })
  const { run, dir } = detourProbe(t, () => {}, () => { verified = true })
  await assert.rejects(run(), /synthetic disk failure/)
  assert.equal(verified, false)
  const trace = fs.readFileSync(path.join(dir, 'trace.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(trace.at(-1).kind, 'sample')
  protocol.timing(dir, trace)
  assert.ok(!fs.existsSync(path.join(dir, 'bot/node_modules')))
})

test('a failed write aborts immediately and no later record crosses the hole', async t => {
  const { root } = fixture(t)
  const file = path.join(root, 'trace.jsonl')
  interceptTrace(t, e => { if (e.n === 2) throw new Error('disk error') })
  let abort
  const aborted = new Promise(resolve => { abort = resolve })
  const writer = createDetourTrace(file, abort)
  const event = { n: 1 }
  writer.append(event)
  event.n = 2
  writer.append(event)
  writer.append({ n: 3 })
  const error = await aborted
  assert.match(error.message, /disk error/)
  assert.throws(() => writer.append({ n: 4 }), error)
  await assert.rejects(writer.close(), error)
  assert.equal(fs.readFileSync(file, 'utf8'), '{"n":1}\n')
})

test('both queue limits reject further events but drain accepted UTF-8 lines', async t => {
  const { root } = fixture(t)
  for (const options of [{ maxLines: 1 }, { maxBytes: 6 }]) {
    const file = path.join(root, Object.keys(options)[0])
    const writer = createDetourTrace(file, assert.fail, options)
    writer.append('界')
    assert.throws(() => writer.append(1), /overflow/)
    await assert.rejects(writer.close(), /overflow/)
    assert.equal(fs.readFileSync(file, 'utf8'), '"界"\n')
    assert.throws(() => writer.append(2), /closed/)
  }
})

test('a real pause between samples still fails the proximity coverage audit', async t => {
  const { run, dir } = detourProbe(t, n => {
    if (n === 3) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3100)
  })
  const result = await run()
  const samples = result.trace.filter(e => e.kind === 'sample')
  assert.ok(samples[1].t - samples[0].t > 3)
  assert.throws(() => protocol.timing(dir, result.trace), /sample order or gap/)
})

for (const late of ['resolve', 'reject']) {
  test('trace timeout ignores late ' + late + ' and skips queued writes', async t => {
    const pending = Promise.withResolvers()
    const append = t.mock.method(asyncFs, 'appendFile', () => pending.promise)
    const abort = t.mock.fn()
    const writer = createDetourTrace('unused', abort)
    writer.append(1)
    writer.append(2)
    await assert.rejects(writer.close(15), /timed out.*incomplete evidence/)
    pending[late](new Error('late failure'))
    await new Promise(resolve => setImmediate(resolve))
    await assert.rejects(writer.close(), /timed out/)
    assert.equal(append.mock.callCount(), 1)
    assert.equal(abort.mock.callCount(), 0)
  })
}

// Drive production play and cleanup with in-process child handles and two clocks.
async function trainingSession(t, { gap = 2900, drift = 0, stuck = false, fail = false } = {}) {
  const ctx = fixture(t), dir = path.join(ctx.root, 'training')
  let now = 0, wallOffset = 0, pos = W.A, action, survey, remaining, positions = 0
  let verified, stopped = false, disconnected = false
  const sent = [], held = Promise.withResolvers()
  let writing = false
  interceptTrace(t, e => {
    if (e.kind === 'ready') {
      writing = true
      return held.promise
    }
  })
  t.mock.method(performance, 'now', () => now)
  t.mock.method(Date, 'now', () => 1700000000000 + now + wallOffset)
  function child() {
    const c = new EventEmitter()
    c.pid = 1
    c.kill = () => {
      if (c.signalCode || c.exitCode != null) return
      c.signalCode = 'SIGKILL'
      queueMicrotask(() => c.emit('close'))
    }
    return c
  }
  const walker = child(), server = child()
  const emit = event => walker.emit('message', event)
  t.mock.method(cp, 'fork', (_, args, options) => {
    survey = JSON.parse(options.env.OFFLINE_SURVEY)
    queueMicrotask(() => emit({ kind: 'ready', world: ctx.worldId, player: ctx.player, routes: {}, obstacles: {}, segments: [] }))
    return walker
  })
  walker.send = message => {
    sent.push(message)
    if (message !== 'ack') {
      action = message
      if (action === 'encounter') {
        emit({ kind: 'decision', prior: 0, hits: 1, plain: 'blocked', stats: { notRecurring: 1 } })
        return
      }
      remaining = action === 'train' ? [...survey] : [...survey.slice(0, -1).reverse(), W.A]
    }
    if (remaining.length) {
      pos = remaining.shift()
      emit({ kind: 'survey', ok: true, target: pos })
    } else emit({ kind: 'done', action, ok: true, verified: ['round-trip'] })
  }
  t.mock.method(require('../tools/bench/lib/server'), 'sleep', async ms => {
    now += ms
    if (action === 'encounter') emit({ kind: 'done', action, ok: false })
  })
  const run = E.session({ ...ctx, detour: true, deadline: 60000 }, dir, null, {
    traceDrainMs: stuck ? 20 : undefined,
    preflight: async () => ({ ok: true }), worldUp: () => ({ up: false }),
    verify() {
      verified = fs.readFileSync(path.join(dir, 'trace.jsonl'), 'utf8')
      return ctx.build.digest
    },
    async launch(o) {
      o.onChild(server)
      const rcon = { close() { disconnected = true }, async cmd(c) {
        if (c === 'save-all flush') return 'Saved the game'
        if (c === 'stop') {
          server.exitCode = 0
          server.emit('close')
          return 'Stopping the server'
        }
        if (c.endsWith(' Inventory')) return '[{id: "minecraft:bread", count: 8}]'
        if (c.endsWith(' Pos')) {
          positions++
          now += positions === 3 ? gap - 450 : 10
          if (positions === 3) wallOffset = drift
          if (positions === 5) {
            assert.ok(writing && sent.includes('ack'))
            if (fail) throw new Error('position failed')
            if (!stuck) held.resolve()
          }
          return '[' + (pos.x + 0.5) + 'd, 64.0d, ' + (pos.z + 0.5) + 'd]'
        }
        return 'Test passed'
      } }
      return { rcon, log: () => '[Server thread/INFO]: Stopping server\nSaving players\nSaving worlds\nThreadedAnvilChunkStorage: All dimensions are saved',
        async stop() { stopped = true } }
    }
  })
  if (stuck) {
    await assert.rejects(run, fail ? /position failed.*timed out.*incomplete evidence/ : /timed out.*incomplete evidence/)
    assert.equal(verified, undefined)
    assert.ok(stopped && disconnected && walker.signalCode && server.signalCode)
    assert.ok(!fs.existsSync(path.join(dir, 'bot/node_modules')))
    return
  }
  const { trace } = await run
  const acks = survey.map(() => 'ack')
  assert.deepEqual(sent, ['encounter', 'train', ...acks, 'return', ...acks])
  assert.equal(verified, trace.map(e => JSON.stringify(e) + '\n').join(''))
  return () => protocol.timing(dir, trace)
}

test('training drains through survey acknowledgements and accepts a 2.9 s gap', async t => {
  const audit = await trainingSession(t)
  assert.ok(Math.abs(audit().largest - 2.9) < 1e-9)
})
test('training rejects a 3.1 s sample gap', async t => {
  assert.throws(await trainingSession(t, { gap: 3100 }), /sample order or gap/)
})
test('training rejects an independent wall clock jump at capture', async t => {
  assert.throws(await trainingSession(t, { drift: 200 }), /wall clock drift/)
})
for (const fail of [false, true]) {
  test('unresolved append releases training cleanup after ' + (fail ? 'failed' : 'successful') + ' play',
    { timeout: 3000 }, t => trainingSession(t, { stuck: true, fail }))
}

test('late command log error invalidates the probe even after another sample arrives', async t => {
  let unblock, blocked = false, verified = false
  const pending = new Promise(resolve => { unblock = resolve })
  const append = asyncFs.appendFile
  t.mock.method(asyncFs, 'appendFile', async (file, line, ...options) => {
    if (path.basename(file) === 'commands.jsonl') {
      blocked = true
      await pending
      throw Error('command write refused')
    }
    return append(file, line, ...options)
  })
  const { run, field } = detourProbe(t, n => {
    if (n === 3) { assert.ok(blocked); unblock() }
  }, () => { verified = true })
  field.installed = (_, record) => { field.command = (c, raw) => record({ c, raw }) }
  await assert.rejects(run(), /command write refused/)
  assert.equal(verified, false)
})
