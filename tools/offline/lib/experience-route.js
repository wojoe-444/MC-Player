'use strict'
// A single development-only training checkpoint and its matched forks. The harness
// owns the bed lock for each arm. Only training acquires it here.
const fs = require('fs')
const path = require('path')
const cp = require('child_process')
const assert = require('node:assert/strict')
const S = require('../../bench/lib/server')
const { parseInventory, parseNums } = require('../../bench/lib/score')
const { generatorSettings } = require('../scenarios')
const { A, B } = require('./experience-walker')
const G = require('./guard')
const C = require('./code')
const F = require('./campaign-fs')
const I = require('./campaign-identity')
const K = require('./experience-fork')
const R = require('./experience-run')
const St = require('./store')
const M = require('./manifest')
const { SINGLE_NAME: name, offlineUuid } = require('./agents')
const seed = 453001, scenario = 'route-wall-v1', bag = { bread: 8 }
const uuid = offlineUuid(name)
const near = (pos, p) => pos?.length === 3 && Math.hypot(pos[0] - p.x - 0.5, pos[2] - p.z - 0.5) <= 2 && Math.abs(pos[1] - p.y) < 0.25
const checked = r => { if (!r.ok) throw new Error(r.reason || r.code); return r }

function own(child) {
  const closed = new Promise(resolve => child.once('close', resolve))
  child.on('error', e => { child.failure = e })
  const kill = () => { if (child.pid && child.exitCode == null && child.signalCode == null) child.kill('SIGKILL') }
  return { child, kill, closed, async dispose() { kill(); await closed } }
}

function install(dir, build, modules, spec) {
  fs.mkdirSync(dir)
  const bot = path.join(dir, 'bot'), state = path.join(bot, 'brain/state'), world = path.join(dir, 'server/world')
  try {
    C.prepareBot(bot, { codeDir: build.dir, commit: build.commit, modules })
    const digest = K.buildDigest(bot).digest
    assert.equal(digest, build.digest, 'installed bot differs from frozen build')
    let saved, worldKey
    if (spec) {
      assert.equal(spec.probe, 'route-revisit')
      assert.equal(spec.bot, 'ozo')
      assert.deepEqual(spec.build, build)
      F.removeInside(bot, state)
      fs.cpSync(spec.stateDir, state, { recursive: true })
      fs.cpSync(spec.worldDir, world, { recursive: true })
      worldKey = 'world:' + K.treeHash(world).hash
      assert.equal(worldKey, spec.expected.worldKey)
      const level = checked(I.readLevelDat(world))
      assert.equal(level.identity.seed, String(seed))
      assert.equal(level.identity.gameVersion, '1.21.6')
      assert.equal(level.identity.levelName, 'world')
      saved = checked(I.readPlayerData(world, uuid))
      assert.deepEqual(saved.inventory, spec.expected.inventory)
      assert.ok(near(saved.pos, A), 'checkpoint is not at A')
    }
    const stateTreeHash = K.treeHash(state).hash
    if (spec) assert.equal(stateTreeHash, spec.expected.stateTreeHash)
    return { bot, state, world, saved, start: { stateTreeHash, worldKey }, digest }
  } catch (e) {
    C.dropLink(path.join(bot, 'node_modules'))
    throw e
  }
}

async function position(cmd) {
  const raw = await cmd('data get entity ' + name + ' Pos')
  assert.match(raw, /\[.*\]/)
  const pos = parseNums(raw.slice(raw.indexOf('[')))
  assert.equal(pos.length, 3)
  return pos
}

async function stage(cmd, train) {
  if (train) {
    for (const c of ['gamerule doMobSpawning false', 'gamerule doDaylightCycle false', 'gamerule doWeatherCycle false', 'weather clear', 'time set 1000', 'worldborder center 0 0', 'worldborder set 160', 'gamerule spawnRadius 0', 'setworldspawn -28 64 0', 'forceload add -32 -16 32 16']) await cmd(c)
    for (const x of [-28, 0, 28]) {
      const until = performance.now() + 30000
      while (!/passed/i.test(await cmd('execute if loaded ' + x + ' 64 0'))) {
        if (performance.now() > until) throw new Error('route chunks did not load')
        await S.sleep(500)
      }
    }
    await cmd('fill 0 64 -6 0 67 6 minecraft:stone')
  }
  await cmd('tick freeze')
}

async function play(rc, installed, ctx, spec, monitor) {
  const train = !spec, { bot, start, saved } = installed
  const cmd = async c => {
    monitor.check()
    const raw = await rc.cmd(c)
    if (/Unknown|Incorrect|Expected|Invalid|not loaded|Could not|No entity|Found no/i.test(raw)) throw new Error(c + ': ' + raw)
    return raw
  }
  await stage(cmd, train)
  const env = { BENCH_PORT: String(G.PORTS.game), BENCH_NAME: name, BOT_WORLD_ID: ctx.worldId, BOT_ROUTES: 'on', OFFLINE_BOT_RANDOM_SEED: String(spec?.botRandom ?? seed) }
  for (const [k, v] of Object.entries(process.env)) if (/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|LANG|TZ)$/i.test(k)) env[k] = v
  const out = fs.openSync(path.join(path.dirname(bot), 'walker.log'), 'w')
  let child
  try {
    child = cp.fork(path.join(bot, 'tools/offline/lib/experience-walker.js'), [], { cwd: bot, env, windowsHide: true, stdio: ['ignore', out, out, 'ipc'],
      execArgv: ['--require', path.join(bot, 'tools/bench/offline-preload.js'), '--require', path.join(bot, 'tools/offline/lib/seed-random.js')] })
    monitor.bot = own(child)
  } finally { fs.closeSync(out) }
  let zero, ready, done
  const events = [], trace = []
  const elapsed = () => zero == null ? 0 : (performance.now() - zero) / 1000
  const note = m => {
    const e = { ...m, t: elapsed() }
    trace.push(e)
    fs.appendFileSync(path.join(path.dirname(bot), 'trace.jsonl'), JSON.stringify(e) + '\n')
    if (!['decision', 'ready', 'done', 'sample'].includes(m.kind)) events.push(e)
  }
  child.on('message', m => {
    try {
      assert.ok(['decision', 'ready', 'done', 'obstacle', 'memory-used', 'memory-learned', 'traverse', 'died', 'rule-breach'].includes(m.kind), 'unexpected walker event')
      note(m)
      if (m.kind === 'ready') ready = m
      if (m.kind === 'done') done = m
    } catch (e) { monitor.abort(e) }
  })
  const wait = async (fn, ms) => {
    const until = performance.now() + ms
    while (!fn()) {
      monitor.check()
      if (child.failure || child.exitCode != null || child.signalCode != null) throw child.failure || new Error('walker exited before evidence, see walker.log')
      if (performance.now() > until) throw new Error('walker timed out')
      await S.sleep(50)
    }
  }
  await wait(() => ready, 60000)
  assert.equal(ready.world, ctx.worldId)
  assert.equal(ready.player, ctx.player)
  if (train || spec.arm !== 'retained') assert.deepEqual(ready.segments, [])
  else assert.ok(ctx.keys.every(k => ready.segments.includes(k)), 'trained route did not reload')
  if (train) {
    await cmd('tp ' + name + ' -27.5 64 0.5')
    await cmd('give ' + name + ' minecraft:bread 8')
  }
  for (const z of [-6, 0, 6]) assert.match(await cmd('execute if block 0 64 ' + z + ' minecraft:stone'), /passed/i)
  start.pos = await position(cmd)
  start.inventory = parseInventory(await cmd('data get entity ' + name + ' Inventory'))
  assert.ok(near(start.pos, A))
  assert.deepEqual(start.inventory, bag)
  if (saved) {
    assert.deepEqual(start.inventory, saved.inventory)
    assert.ok(start.pos.every((v, i) => Math.abs(v - saved.pos[i]) < 0.01), 'server position differs from save')
  }
  start.worldId = ready.world
  start.player = ready.player
  await cmd('tick unfreeze')
  zero = performance.now()
  for (const action of train ? ['train', 'return'] : ['probe']) {
    done = null
    child.send(action)
    await wait(() => done, (spec?.limitSeconds || 90) * 1000)
    assert.equal(done.action, action)
    const pos = await position(cmd)
    note({ kind: 'sample', action, pos })
    const arrived = near(pos, action === 'return' ? A : B)
    if (!train) assert.ok(trace.some(e => e.kind === 'decision'), 'missing travel decision')
    if (train) assert.ok(done.ok && arrived, 'training failed: ' + JSON.stringify(done))
    if (!train && arrived && elapsed() <= spec.limitSeconds) note({ kind: 'goal', pos, source: 'RCON Pos' })
    if (!train && !arrived) note({ kind: 'obstacle', edge: 'A-B', outcome: 'blocked', why: done.err || 'outside arrival radius' })
  }
  if (train) {
    assert.ok(done.verified.length && !events.some(e => ['rule-breach', 'died'].includes(e.kind)), 'no clean verified round trip')
    await cmd('save-all flush')
  }
  return { start, events, trace, seconds: elapsed(), verified: done.verified }
}

async function session(ctx, dir, spec, { preflight = G.preflight, worldUp = G.worldUp, launch = S.start, run = play, guardMs = 30000,
  prepare = install, check = () => {}, verify = bot => K.buildDigest(bot).digest, difficulty = 'peaceful', worldSeed = seed } = {}) {
  const { bedDir, build, modules, java, jar } = ctx
  checked(await preflight({ bedDir }))
  const monitor = {
    abort(e) {
      ctx.failure ||= e
      this.bot?.kill()
      this.server?.kill()
    },
    check() { if (ctx.failure) throw ctx.failure; check() }
  }
  const guard = () => {
    try {
      check()
      const w = worldUp({ bedDir })
      if (w.up) monitor.abort(new Error('game detected: ' + w.reasons.join('; ')))
    } catch (e) { monitor.abort(e) }
  }
  const interrupt = () => monitor.abort(new Error('interrupted'))
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  const timer = setInterval(guard, guardMs)
  const timeout = setTimeout(() => monitor.abort(new Error('session deadline')), ((spec?.limitSeconds || 180) + 240) * 1000)
  let srv, installed, result
  try {
    monitor.check()
    installed = prepare(dir, build, modules, spec)
    guard()
    monitor.check()
    srv = await launch({ jar, java, dir: path.dirname(installed.world), port: G.PORTS.game, rconPort: G.PORTS.rcon, serverIp: '127.0.0.1',
      levelType: 'minecraft\\:flat', generatorSettings, structures: false, seed: worldSeed, difficulty, minutes: 0, jarInPlace: true,
      bundlerDir: path.join(bedDir, 'bundler'), onChild(child) { monitor.server = own(child) } })
    monitor.check()
    result = await run(srv.rcon, installed, ctx, spec, monitor)
    monitor.check()
  } finally {
    try {
      await monitor.bot?.dispose()
      if (srv) { srv.rcon.close(); await srv.stop() }
    } finally {
      await monitor.server?.dispose()
      clearTimeout(timeout)
      clearInterval(timer)
      process.removeListener('SIGINT', interrupt)
      process.removeListener('SIGTERM', interrupt)
      if (installed) assert.ok(C.dropLink(path.join(installed.bot, 'node_modules')))
    }
  }
  monitor.check()
  assert.equal(monitor.server.child.exitCode, 0, 'server did not stop cleanly')
  const digestAfter = verify(installed.bot)
  assert.equal(digestAfter, build.digest)
  assert.equal(K.buildDigest(build.dir).digest, build.digest)
  return { status: 'completed', ...result, build: { commit: build.commit, digest: installed.digest, digestAfter } }
}

function executor(ctx) {
  return {
    name: 'minecraft-' + scenario, needsGuard: true,
    async run(spec) {
      try {
        assert.deepEqual(M.depsInfo(ctx), ctx.deps, 'runtime dependencies changed')
        return await session(ctx, spec.scratchDir, spec)
      } catch (e) {
        ctx.failure ||= e
        return { status: 'aborted', reason: ctx.failure.message }
      }
    }
  }
}

async function smoke({ modules, log = console.log } = {}) {
  const bedDir = St.defaultDir()
  assert.ok(!F.isLivePath(fs.realpathSync(bedDir)))
  const release = St.lock(bedDir)
  if (!release) throw new Error('bed busy, yielding without starting training')
  let ctx, base, store
  try {
    checked(await G.preflight({ bedDir }))
    const repo = path.resolve(__dirname, '../../..')
    modules = fs.realpathSync(modules || path.join(repo, 'node_modules'))
    const java = require('./setup').findJava(), jar = path.join(bedDir, 'server.jar')
    assert.ok(java && fs.existsSync(jar), 'bed setup required')
    base = fs.mkdtempSync(path.join(bedDir, 'route-dev-'))
    log('development workspace ' + base)
    const { dir, sha: commit } = C.fromCommit(base, repo, 'HEAD')
    assert.ok(fs.existsSync(path.join(dir, 'tools/offline/lib/experience-walker.js')), 'commit the walker before running')
    const build = { dir, commit, digest: K.buildDigest(dir).digest }
    store = require('./campaign').createStore({ bedDir, root: path.join(base, 'campaigns') })
    const config = { scenario, seed, A, B, bag, bot: 'ozo' }
    checked(store.create('route', { world: { seed, gameVersion: '1.21.6', levelName: 'world', terrain: 'flat' }, agents: [{ id: 'ozo', username: name }], config }))
    const camp = checked(store.info('route'))
    ctx = { bedDir, build, java, jar, modules, codeDir: dir, worldId: 'campaign:' + camp.id + ':' + camp.epoch, player: F.readJson(path.join(dir, 'bots/ozo/profile.json')).name.toLowerCase() }
    ctx.deps = M.depsInfo(ctx)
    const train = path.join(base, 'training')
    const result = await session(ctx, train)
    F.atomicWriteJson(path.join(train, 'result.json'), result)
    const worldDir = path.join(train, 'server/world')
    const saved = checked(I.readPlayerData(worldDir, uuid))
    assert.deepEqual(saved.inventory, bag)
    assert.ok(near(saved.pos, A))
    ctx.keys = result.verified
    checked(store.save('route', { worldDir, agents: { ozo: path.join(train, 'bot/brain/state') }, identity: { agents: { ozo: { username: name } } },
      exclude: [/^(profile|zone)\.json$/], config, provenance: { scenario, segment: 1, code: { commit, dirty: false, digest: build.digest }, dependencies: ctx.deps,
        worldId: ctx.worldId, botRandom: seed, profile: M.profileInfo(dir), seconds: result.seconds, verified: ctx.keys, stop: { inventory: saved.inventory } } }))
  } finally { release() }
  const expDir = path.join(base, 'experiment')
  R.createPlan({ expDir, buildDir: ctx.build.dir, commit: ctx.build.commit, storeRoot: store.root, sources: [{ name: 'route' }], seed,
    requireTrainedOnFrozen: true, probes: ['route-revisit'], repeats: 1, exposure: { 'route-revisit': ctx.keys } })
  const outcome = await R.run(expDir, { executor: executor(ctx), log, lock: () => ctx.failure ? null : St.lock(bedDir) })
  const report = R.analyze(expDir)
  F.atomicWriteJson(path.join(expDir, 'report.json'), report)
  fs.writeFileSync(path.join(expDir, 'report.md'), R.renderMarkdown(report))
  log('report ' + path.join(expDir, 'report.md'))
  if (ctx.failure) throw ctx.failure
  if (!outcome.integrity || report.probes[0].complete !== 1) throw new Error(outcome.suspended || outcome.reason || JSON.stringify(report.incomplete))
  return report
}

module.exports = { install, near, session, executor, smoke, own, position, stage }
