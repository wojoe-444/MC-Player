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
const D = require('./detour')
const { original, sealExit } = require('./detour-courses')
const G = require('./guard')
const { scan } = require('./experience-guard')
const C = require('./code')
const F = require('./campaign-fs')
const I = require('./campaign-identity')
const K = require('./experience-fork')
const R = require('./experience-run')
const St = require('./store')
const M = require('./manifest')
const { createSampleTiming } = require('./sample-timing')
const { createDetourTrace } = require('./detour-trace')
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

function install(dir, build, modules, spec, course = original) {
  fs.mkdirSync(dir)
  const bot = path.join(dir, 'bot'), state = path.join(bot, 'brain/state'), world = path.join(dir, 'server/world')
  try {
    C.prepareBot(bot, { codeDir: build.dir, commit: build.commit, modules })
    const digest = K.buildDigest(bot).digest
    assert.equal(digest, build.digest, 'installed bot differs from frozen build')
    let saved, worldKey
    if (spec) {
      assert.equal(spec.probe, course.probe)
      assert.equal(spec.bot, 'ozo')
      assert.deepEqual(spec.build, build)
      F.removeInside(bot, state)
      fs.cpSync(spec.stateDir, state, { recursive: true })
      fs.cpSync(spec.worldDir, world, { recursive: true })
      worldKey = 'world:' + K.treeHash(world).hash
      assert.equal(worldKey, spec.expected.worldKey)
      const level = checked(I.readLevelDat(world))
      assert.equal(level.identity.seed, String(course.seed))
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

async function stage(cmd, train, detour = false, course = original) {
  if (train) {
    for (const c of ['gamerule doMobSpawning false', 'gamerule doDaylightCycle false', 'gamerule doWeatherCycle false', 'weather clear', 'time set 1000', 'worldborder center 0 0', 'worldborder set 160', 'gamerule spawnRadius 0', 'setworldspawn -28 64 0', 'forceload add -32 -16 32 16']) await cmd(c)
    for (const x of [-28, 0, 28]) {
      const until = performance.now() + 30000
      while (!/passed/i.test(await cmd('execute if loaded ' + x + ' 64 0'))) {
        if (performance.now() > until) throw new Error('route chunks did not load')
        await S.sleep(500)
      }
    }
    if (detour) {
      await cmd('worldborder set 480')
      await cmd('forceload add -192 -48 32 47')
      for (const [x, z, xx, zz] of course.walls) {
        const until = performance.now() + 30000
        for (let i = x; i <= xx; i += 16) for (let j = z; j <= zz; j += 16) {
          while (!/passed/i.test(await cmd('execute if loaded ' + i + ' 64 ' + j))) {
            if (performance.now() > until) throw new Error('pocket chunks did not load')
            await S.sleep(250)
          }
        }
        await cmd(['fill', x, 64, z, xx, 67, zz, 'minecraft:stone'].join(' '))
      }
    } else await cmd('fill 0 64 -6 0 67 6 minecraft:stone')
  }
  await cmd('tick freeze')
}

async function play(rc, installed, ctx, spec, monitor) {
  const train = !spec && !ctx.pilot, { bot, start, saved } = installed
  const { detour, course = original } = ctx
  if (detour) start.files = K.treeHash(installed.state).files
  // Diagnostic only: splits each detour sample interval (timing.jsonl), written once after play.
  const timing = detour ? createSampleTiming({ file: path.join(path.dirname(bot), 'timing.jsonl') }) : null
  monitor.timing = timing
  const cmd = async c => {
    monitor.check()
    ctx.field?.expect(c)
    timing?.mark('send')
    const raw = await rc.cmd(c)
    timing?.mark('reply')
    ctx.field?.command(c, raw)
    if (/Unknown|Incorrect|Expected|Invalid|not loaded|Could not|No entity|Found no/i.test(raw)) throw new Error(c + ': ' + raw)
    return raw
  }
  await stage(cmd, !spec, detour, course)
  const env = { BENCH_PORT: String(G.PORTS.game), BENCH_NAME: name, BOT_WORLD_ID: ctx.worldId, BOT_ROUTES: 'on', OFFLINE_BOT_RANDOM_SEED: String(spec?.botRandom ?? course.seed) }
  for (const [k, v] of Object.entries(process.env)) if (/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|LANG|TZ)$/i.test(k)) env[k] = v
  if (detour) env.OFFLINE_DETOUR = '1'
  if (detour && train) env.OFFLINE_SURVEY = JSON.stringify(course.survey)
  if (ctx.field) Object.assign(env, ctx.field.env)
  const out = fs.openSync(path.join(path.dirname(bot), 'walker.log'), 'w')
  let child
  try {
    child = cp.fork(path.join(bot, 'tools/offline/lib/experience-walker.js'), [], { cwd: bot, env, windowsHide: true, stdio: ['ignore', out, out, 'ipc'],
      execArgv: ['--require', path.join(bot, 'tools/bench/offline-preload.js'), '--require', path.join(bot, 'tools/offline/lib/seed-random.js')] })
    monitor.bot = own(child)
  } finally { fs.closeSync(out) }
  let zero, ready, done, survey
  const events = [], trace = []
  const traceFile = path.join(path.dirname(bot), 'trace.jsonl')
  if (detour) monitor.writer ||= createDetourTrace(traceFile, e => monitor.abort(e))
  const elapsed = () => zero == null ? 0 : (performance.now() - zero) / 1000
  const note = m => {
    const t = elapsed()
    const atMs = detour && m.kind === 'sample' ? Date.now() : null
    const e = { ...m, t }
    if (detour) monitor.writer.append(e)
    else fs.appendFileSync(traceFile, JSON.stringify(e) + '\n')
    trace.push(e)
    if (atMs !== null) timing.sample(t, atMs)
    if (!['decision', 'ready', 'done', 'sample', 'dispatch', 'settled', 'survey'].includes(m.kind)) events.push(e)
  }
  child.on('message', m => {
    try {
      assert.ok((detour && ['dispatch', 'settled', 'survey'].includes(m.kind)) || ['decision', 'ready', 'done', 'obstacle', 'memory-used', 'memory-learned', 'traverse', 'died', 'rule-breach'].includes(m.kind), 'unexpected walker event')
      note(m)
      if (start.closure && m.kind === 'memory-used' && !events.some(e => e.kind === 'belief-act')) {
        note({ kind: 'belief-act', belief: 'open-west-exit', falsified: true })
      }
      if (m.kind === 'survey' && m.ok) survey = m
      if (m.kind === 'ready') ready = m
      if (m.kind === 'done') {
        ctx.field?.finish(m)
        done = m
      }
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
  if (ctx.field) ctx.field.ready(ready, start)
  else if (detour) D.checkLaunch(ready, start.files, spec?.arm === 'retained' && ctx.trained)
  else if (train || spec.arm !== 'retained') assert.deepEqual(ready.segments, [])
  else assert.ok(ctx.keys.every(k => ready.segments.includes(k)), 'trained route did not reload')
  if (!spec) {
    await cmd('tp ' + name + ' -27.5 64 0.5')
    await cmd('give ' + name + ' minecraft:bread 8')
  }
  if (detour) {
    for (const [x, z, xx, zz] of course.walls) for (const [i, j] of [[x, z], [xx, zz], [(x + xx) / 2, (z + zz) / 2]]) {
      assert.match(await cmd('execute if block ' + i + ' 64 ' + j + ' minecraft:stone'), /passed/i)
    }
  } else for (const z of [-6, 0, 6]) assert.match(await cmd('execute if block 0 64 ' + z + ' minecraft:stone'), /passed/i)
  if (spec && course.seal) start.closure = await sealExit(cmd, course)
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
  timing?.start(zero)
  const actions = train ? (detour ? ['encounter', 'train', 'return'] : ['train', 'return']) : ['probe']
  for (const action of actions) {
    done = null
    ctx.field?.send(action)
    child.send(action)
    if (detour) {
      const until = spec?.limitSeconds || (train ? 380 : 90)
      while (!done) {
        monitor.check()
        if (child.failure || child.exitCode != null || child.signalCode != null) throw new Error('detour walker exited')
        if (elapsed() > until) throw new Error('detour deadline')
        const target = survey?.target
        const pos = await position(cmd)
        note({ kind: 'sample', action, pos, during: !done, target })
        if (target) {
          assert.ok(near(pos, target), 'survey endpoint missed')
          survey = null
          child.send('ack')
        }
        timing?.mark('sleep')
        await S.sleep(450)
        timing?.mark('wake')
      }
    } else await wait(() => done, (spec?.limitSeconds || 90) * 1000)
    assert.equal(done.action, action)
    const pos = await position(cmd)
    note({ kind: 'sample', action, pos })
    const arrived = near(pos, action === 'return' ? A : B)
    if (action === 'encounter') {
      assert.ok(!arrived && D.qualifies(trace), 'training needs a real first hit')
      continue
    }
    if (detour && train) assert.ok(D.passed(trace, action, course) && D.clean(trace), 'survey not observed')
    if (!train && !detour) assert.ok(trace.some(e => e.kind === 'decision'), 'missing travel decision')
    if (train) assert.ok(done.ok && arrived, 'training failed: ' + JSON.stringify(done))
    if (!train && arrived && elapsed() <= (spec?.limitSeconds || 90)) note({ kind: 'goal', pos, source: 'RCON Pos' })
    if (!train && !arrived) note({ kind: 'obstacle', edge: 'A-B', outcome: 'blocked', why: done.err || 'outside arrival radius' })
  }
  if (train) {
    assert.ok(done.verified.length && !events.some(e => ['rule-breach', 'died'].includes(e.kind)), 'no clean verified round trip')
    await cmd('save-all flush')
  }
  if (detour && train) ctx.trained = done
  if (detour && spec?.arm === 'reset') assert.ok(D.clean(trace) && !trace.some(e => e.kind === 'memory-used'))
  const reuse = detour && spec?.arm === 'retained' ? D.audit(trace, ctx.keys, course) : undefined
  return { start, events, trace, reuse, seconds: elapsed(), verified: done.verified }
}

function verifyStop(child, log) {
  if (child.failure) throw child.failure
  assert.ok(child.exitCode === 0 && child.signalCode == null && !child.killed,
    'server did not stop cleanly: exit=' + child.exitCode + ' signal=' + child.signalCode + ' killed=' + child.killed)
  assert.doesNotMatch(log, /\/(?:ERROR|FATAL)\]|failed to save|error saving|exception saving/i)
  const stop = log.lastIndexOf('[Server thread/INFO]: Stopping server')
  assert.ok(stop >= 0, 'missing server stop')
  assert.match(log.slice(stop), /Saving players[\s\S]*Saving worlds[\s\S]*ThreadedAnvilChunkStorage: All dimensions are saved\b/, 'incomplete shutdown save')
}

async function shutdown(srv, monitor) {
  const { child, closed } = monitor.server
  try {
    monitor.check()
    const flush = await srv.rcon.cmd('save-all flush')
    assert.doesNotMatch(flush, /error|failed|exception/i)
    assert.match(flush, /Saved the game\s*$/)
    monitor.check()
    assert.match(await srv.rcon.cmd('stop'), /^Stopping the server\s*$/)
  } catch (e) {
    monitor.check()
    throw e
  } finally { srv.rcon.close() }
  // The session and series timers, interrupts and live-game guard remain armed.
  await closed
  monitor.check()
  verifyStop(child, srv.log())
}

async function session(ctx, dir, spec, { preflight = G.preflight, worldUp = scan, launch = S.start, onConnect, run = play, guardMs = 30000, traceDrainMs,
  prepare = install, check = () => {}, verify = bot => K.buildDigest(bot).digest, difficulty = 'peaceful', worldSeed = ctx.course?.seed ?? seed } = {}) {
  const { bedDir, build, modules, java, jar } = ctx
  checked(await preflight({ bedDir }))
  const sessionMs = ((spec?.limitSeconds || 180) + 240) * 1000
  const expires = performance.now() + sessionMs
  const monitor = {
    abort(e) {
      ctx.failure ||= e
      this.bot?.kill()
      this.server?.kill()
    },
    check() {
      if (ctx.failure) throw ctx.failure
      // Promise continuations can run before an already-due Node timer.
      if (ctx.detour && performance.now() >= ctx.deadline) throw new Error('development budget exhausted')
      if (performance.now() >= expires) throw new Error('session deadline')
      check()
    }
  }
  const guard = async () => {
    try {
      const w = await worldUp({ bedDir })
      if (w.up) monitor.abort(new Error('game detected: ' + w.reasons.join('; ')))
      else assert.equal(w.up, false, 'invalid process guard result')
    } catch (e) { monitor.abort(e) }
  }
  const interrupt = () => monitor.abort(new Error('interrupted'))
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  let checking
  const poll = () => {
    try { monitor.check() } catch (e) { monitor.abort(e); return }
    if (!checking) checking = guard().finally(() => { checking = null })
    return checking
  }
  const timer = setInterval(poll, guardMs)
  const timeout = setTimeout(() => monitor.abort(new Error('session deadline')), sessionMs)
  let srv, installed, result, playError, combinedError
  try {
    monitor.check()
    if (ctx.detour) {
      const remaining = ctx.deadline - performance.now()
      assert.ok(remaining > 0, 'development budget exhausted')
      monitor.budget = setTimeout(() => monitor.abort(new Error('development budget exhausted')), remaining)
    }
    installed = prepare(dir, build, modules, spec, ctx.course)
    if (ctx.field) {
      // The command receipt starts before the walker. Share the trace queue's
      // ordering, size bounds and failure path through the final position read.
      const root = path.dirname(installed.bot)
      monitor.writer = createDetourTrace(path.join(root, 'trace.jsonl'), e => monitor.abort(e))
      const log = path.join(root, 'commands.jsonl')
      ctx.field.installed(installed, entry => monitor.writer.append(entry, log))
    }
    await poll()
    monitor.check()
    srv = await launch({ jar, java, dir: path.dirname(installed.world), port: G.PORTS.game, rconPort: G.PORTS.rcon, serverIp: '127.0.0.1',
      levelType: 'minecraft\\:flat', generatorSettings, structures: false, seed: worldSeed, difficulty, minutes: 0, jarInPlace: true,
      bundlerDir: path.join(bedDir, 'bundler'), onChild(child) { monitor.server = own(child) } })
    // A resumed study must freeze before synchronous workspace checks.
    // Keep this inside the session so a failed command still tears down the server.
    if (onConnect && !ctx.failure) await onConnect(srv.rcon, installed)
    monitor.check()
    result = await run(srv.rcon, installed, ctx, spec, monitor)
    monitor.check()
  } catch (e) {
    playError = e
    throw e
  } finally {
    try {
      // Keep accepting IPC until the walker closes, including on failed play.
      try {
        await monitor.bot?.dispose()
      } finally {
        monitor.timing?.flush()
        try { await monitor.writer?.close(traceDrainMs) } catch (e) {
          const prior = ctx.failure || playError
          if (prior && prior !== e) {
            combinedError = new AggregateError([prior, e], prior.message + ' / ' + e.message)
            ctx.failure = combinedError
          }
          monitor.abort(e)
        }
      }
      if (srv && result) await shutdown(srv, monitor)
      else if (srv) { srv.rcon.close(); await srv.stop() }
      if (combinedError) throw combinedError
    } finally {
      await monitor.server?.dispose()
      clearInterval(timer)
      await checking
      clearTimeout(monitor.budget)
      clearTimeout(timeout)
      process.removeListener('SIGINT', interrupt)
      process.removeListener('SIGTERM', interrupt)
      if (installed) assert.ok(C.dropLink(path.join(installed.bot, 'node_modules')))
      if (srv && result) await srv.stop() // unregister only after close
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
    name: 'minecraft-' + (ctx.detour ? (ctx.course || original).id : scenario), needsGuard: true,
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

async function smoke({ modules, log = console.log, detour = false, course = original,
  deadline = performance.now() + 1200000, ref = 'HEAD' } = {}) {
  const { seed, probe } = course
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
    const { dir, sha: commit } = C.fromCommit(base, repo, ref)
    assert.ok(fs.existsSync(path.join(dir, 'tools/offline/lib/experience-walker.js')), 'commit the walker before running')
    const build = { dir, commit, digest: K.buildDigest(dir).digest }
    store = require('./campaign').createStore({ bedDir, root: path.join(base, 'campaigns') })
    const config = { scenario: detour ? course.id : scenario, seed, A, B, bag, bot: 'ozo' }
    checked(store.create('route', { world: { seed, gameVersion: '1.21.6', levelName: 'world', terrain: 'flat' }, agents: [{ id: 'ozo', username: name }], config }))
    const camp = checked(store.info('route'))
    ctx = { detour, course, deadline, bedDir, build, java, jar, modules, codeDir: dir, worldId: 'campaign:' + camp.id + ':' + camp.epoch, player: F.readJson(path.join(dir, 'bots/ozo/profile.json')).name.toLowerCase() }
    ctx.deps = M.depsInfo(ctx)
    if (detour) {
      F.atomicWriteJson(path.join(base, 'course.json'), course)
      const gate = []
      for (const pilot of [1, 2]) {
        const dir = path.join(base, 'reset-' + pilot)
        const result = await session({ ...ctx, pilot }, dir)
        F.atomicWriteJson(path.join(dir, 'result.json'), result)
        gate.push(D.qualifies(result.trace))
        log('reset ' + pilot + ': ' + result.seconds + 's, qualifies=' + gate.at(-1))
      }
      if (!gate.every(Boolean)) return { base, skipped: 'course did not qualify', gate }
    }
    const train = path.join(base, 'training')
    const result = await session(ctx, train)
    F.atomicWriteJson(path.join(train, 'result.json'), result)
    const worldDir = path.join(train, 'server/world')
    const saved = checked(I.readPlayerData(worldDir, uuid))
    assert.deepEqual(saved.inventory, bag)
    assert.ok(near(saved.pos, A))
    ctx.keys = result.verified
    checked(store.save('route', { worldDir, agents: { ozo: path.join(train, 'bot/brain/state') }, identity: { agents: { ozo: { username: name } } },
      exclude: [/^(profile|zone)\.json$/], config, provenance: { scenario: config.scenario, segment: 1, code: { commit, dirty: false, digest: build.digest }, dependencies: ctx.deps,
        worldId: ctx.worldId, botRandom: seed, profile: M.profileInfo(dir), seconds: result.seconds, verified: ctx.keys, stop: { inventory: saved.inventory } } }))
  } finally { release() }
  const expDir = path.join(base, 'experiment')
  const plan = R.createPlan({ expDir, buildDir: ctx.build.dir, commit: ctx.build.commit, storeRoot: store.root, sources: [{ name: 'route' }], seed,
    requireTrainedOnFrozen: true, probes: [probe], repeats: 1, exposure: { [probe]: detour ? ctx.keys.map(k => Object.values(ctx.trained.routes).find(r => r.key === k).line) : ctx.keys } })
  const outcome = await R.run(expDir, { executor: executor(ctx), log, lock: () => ctx.failure ? null : St.lock(bedDir) })
  const report = R.analyze(expDir)
  F.atomicWriteJson(path.join(expDir, 'report.json'), report)
  fs.writeFileSync(path.join(expDir, 'report.md'), R.renderMarkdown(report))
  log('report ' + path.join(expDir, 'report.md'))
  if (ctx.failure) throw ctx.failure
  if (!outcome.integrity || report.probes[0].complete !== 1) throw new Error(outcome.suspended || outcome.reason || JSON.stringify(report.incomplete))
  if (detour && course !== original) {
    assert.equal(report.probes[0].exposure.verified, 1, 'missing verified training exposure')
    const dir = path.join(expDir, 'results', plan.pairs[0].pairId)
    const read = arm => F.readJson(path.join(dir, arm + '.json'))
    const comparison = require('./detour-comparison').compare(course, read('retained'), read('reset'), ctx.trained, plan.fresh.hash)
    F.atomicWriteJson(path.join(expDir, 'comparison.json'), comparison)
    return { base, comparison, commit: ctx.build.commit }
  }
  return report
}

module.exports = { install, near, session, executor, smoke, own, position, stage, verifyStop }
