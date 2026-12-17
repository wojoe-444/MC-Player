'use strict'
// One private server + one direct child. No supervisor, scheduler injection,
// borrowed save, network planner or external command channel.
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const { sleep } = require('../../bench/lib/server')
const { parseInventory } = require('../../bench/lib/score')
const { scenarios, ores } = require('../scenarios')
const { botEnv } = require('./runner')
const G = require('./guard')
const R = require('./experience-route')
const I = require('./campaign-identity')
const A = require('./agents')
const F = require('./campaign-fs')
const C = require('./code')
const K = require('./experience-fork')
const T = require('./learning-trial')
const name = A.SINGLE_NAME, uuid = A.offlineUuid(name)
const sc = scenarios.find(x => x.name === 'settled-base')
const flags = { ...require('./settlement').flags, BOT_ROUTES: 'on', BRAIN_SKILLLEARN: '1' }
const campaign = { id: 'learning470', epoch: 1 }
const worldId = 'campaign:learning470:1'
const file = path.join

function environment(bot, seed) {
  const raw = botEnv(bot, G.PORTS.game, { campaign, botRandom: seed, sharedDir: A.sharedDirOf(bot), name })
  const env = { ...flags }
  for (const key of ['MC_EMAIL', 'MC_PORT', 'BENCH_PORT', 'BENCH_NAME', 'BOT_WORLD_ID', 'OFFLINE_BOT_RANDOM_SEED',
    'BOT_DASHBOARD_PORT', 'VIEWER_PORT', 'SKIP_HELLO', 'SURVIVAL_TIME_RESET', 'BOT_REGISTRY', 'BOT_PLACED',
    'BOT_SHARED', 'BOT_BASES_DIR', 'BOT_LEDGER_DIR', 'BOT_MOBFARM_CLAIM', 'BOT_MOBFARM_REPAIR_CLAIM', 'BOT_SCHEMATIC_CLAIM']) env[key] = raw[key]
  for (const [k, v] of Object.entries(process.env)) if (/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|LANG|TZ)$/i.test(k)) env[k] = v
  return env
}
function install(dir, build, modules, input) {
  fs.mkdirSync(dir)
  const bot = file(dir, 'bot'), state = A.stateDirOf(bot), world = file(dir, 'server/world')
  try {
    C.prepareBot(bot, { codeDir: build.dir, commit: build.commit, modules })
    assert.equal(K.buildDigest(bot).digest, build.digest)
    F.removeInside(bot, state)
    fs.cpSync(input.state, state, { recursive: true })
    assert.equal(T.tree(state).hash, input.start.state)
    assert.deepEqual(A.findSecrets(bot), [])
    const mem = A.memorySummary(state, worldId, A.playerOf(state))
    if (input.start.memoryFiles.length) assert.ok(mem.present && mem.worldOk && mem.playerOk && mem.files === 1, 'invalid retained map')
    else assert.equal(mem.files, 0)
    let saved
    if (input.world) {
      fs.cpSync(input.world, world, { recursive: true })
      assert.equal(T.tree(world).hash, input.start.world)
      saved = player(world)
    }
    return { bot, world, state, saved, digest: build.digest }
  } catch (e) {
    C.dropLink(file(bot, 'node_modules'))
    throw e
  }
}
function player(world) {
  const lv = I.readLevelDat(world), p = I.readPlayerData(world, uuid)
  assert.equal(lv.identity?.seed, String(T.policy.seed))
  assert.equal(lv.identity?.gameVersion, '1.21.6')
  assert.equal(lv.identity?.levelName, 'world')
  assert.ok(p.ok && p.pos?.length === 3)
  assert.ok(Number.isSafeInteger(lv.clock?.gameTime) && lv.clock.gameTime >= 0, 'missing saved clock')
  return { ...p, time: lv.clock.gameTime }
}
function crafted(world) {
  const stats = F.readJson(file(world, 'stats', uuid + '.json'))?.stats
  if (!stats) return null
  return Object.values(stats['minecraft:crafted'] || {}).reduce((a, b) => a + b, 0)
}
function done(state) {
  const files = Object.keys(T.tree(state).files).filter(f => /^memory\/interests\/.*\.json$/.test(f))
  if (files.length !== 1) return null
  const record = F.readJson(file(state, files[0]))
  if (record?.kind !== 'whimsy-interests' || record.world?.id !== worldId || !record.ideas ||
      typeof record.ideas !== 'object' || Array.isArray(record.ideas) ||
      Object.entries(record.ideas).some(([id, i]) => !id || i?.id !== id || typeof i.state !== 'string')) return null
  return Object.values(record.ideas).filter(i => i.state === 'done').map(i => i.id)
}
async function stage(cmd) {
  for (const c of ['gamerule doMobSpawning false', 'gamerule doDaylightCycle true', 'gamerule doWeatherCycle false',
    'gamerule spawnRadius 0', 'gamerule doInsomnia false', 'weather clear', 'time set 1500',
    'worldborder center 0 0', 'worldborder set 160', 'setworldspawn 0 64 0', 'scoreboard objectives add deaths deathCount',
    'forceload add -48 -48 47 47']) await cmd(c)
  for (const x of [-48, 47]) for (const z of [-48, 47]) {
    const until = Date.now() + 30000
    while (!/passed/i.test(await cmd('execute if loaded ' + x + ' 64 ' + z))) {
      assert.ok(Date.now() < until, 'arena failed to load')
      await sleep(500)
    }
  }
  for (const c of [...ores(T.policy.seed), ...sc.build()]) await cmd(c)
  for (const block of ['3 64 3 red_bed', '5 64 3 crafting_table', '6 64 3 furnace', '7 64 3 chest']) {
    assert.match(await cmd('execute if block ' + block), /passed/i)
  }
}
function start(bot, job, monitor) {
  const preload = ['--require', file(bot, 'tools/bench/offline-preload.js'), '--require', file(bot, 'tools/offline/lib/seed-random.js')]
  // Inert offline account only for staging the common playerdata.
  const args = job.from ? [file(bot, 'join.js')] : ['-e', "require('mineflayer').createBot({version:'1.21.6'})"]
  const out = fs.openSync(file(path.dirname(bot), 'ozo.log'), 'wx')
  try {
    monitor.bot = R.own(spawn(process.execPath, [...preload, ...args], {
      cwd: bot, env: environment(bot, job.seed), windowsHide: true, stdio: ['ignore', out, out] }))
  } finally { fs.closeSync(out) }
}
// Only fixed labels and numbers cross the disposable workspace boundary.
function tail(path) {
  let fd
  try {
    fd = fs.openSync(path, 'r')
    const buf = Buffer.alloc(32768)
    const n = fs.readSync(fd, buf, 0, buf.length, Math.max(0, fs.fstatSync(fd).size - buf.length))
    return buf.toString('utf8', 0, n)
  } catch { return null } finally { if (fd != null) fs.closeSync(fd) }
}
function snapshot(bot, child, d) {
  // Capture before session.dispose can manufacture a disconnect or SIGKILL.
  if (child) d.client = { exitCode: Number.isInteger(child.exitCode) ? child.exitCode : null,
    signaled: child.signalCode != null, error: !!child.failure, killed: !!child.killed }
  if (!bot) return
  const dir = path.dirname(bot)
  const client = tail(file(dir, 'ozo.log'))
  const server = tail(file(dir, 'server/logs/latest.log'))
  d.clientEnded = client == null ? null : /^(?:END|KICKED)\b/m.test(client)
  d.serverDisconnect = server == null ? null : /OzoOffline (?:lost connection|left the game)/.test(server)
  d.lag = null
  for (const m of (server || '').matchAll(/Can't keep up!.*?Running (\d{1,12})ms or (\d{1,12}) ticks behind/g)) {
    d.lag = { ms: Number(m[1]), ticks: Number(m[2]) }
  }
}
async function request(rc, c, d) {
  let r
  try { r = await rc.cmd(c) } catch (e) {
    d.failure = /timeout/i.test(e.message) ? 'timeout' : 'transport'
    throw e
  }
  if (typeof r !== 'string' || !r.trim()) d.failure = 'empty'
  else if (/No entity|Found no|No player/i.test(r)) d.failure = 'entity-unavailable'
  else if (/Unknown|Incorrect|Expected|Invalid|not loaded|Could not/i.test(r)) d.failure = 'rejected'
  if (d.failure) throw Error(d.failure)
  return r
}
async function play(rc, installed, ctx, job, monitor, launch = start, d = {}) {
  try {
    const result = await observe(rc, installed, job, monitor, launch, d)
    d.phase = 'shutdown'
    d.command = null
    return result
  } catch (e) {
    d.failure ||= e.terminal ? 'death' : 'validation'
    try { snapshot(installed.bot, monitor.bot?.child, d) } catch { d.snapshotUnavailable = true }
    throw e
  }
}
async function observe(rc, { bot, saved }, job, monitor, launch, d) {
  d.phase = saved ? 'login' : 'stage'
  d.clock = { saved: saved?.time ?? null }
  d.samples = 0
  const entity = 'data get entity ' + name + ' '
  const labels = new Map(['Health', 'foodLevel', 'Inventory', 'Pos'].map(k => [entity + k, k]))
  for (const c of ['list', 'tick freeze', 'tick unfreeze', 'time query gametime', 'time query day',
    'time query daytime', 'save-all flush']) labels.set(c, c)
  labels.set('scoreboard players get ' + name + ' deaths', 'deaths')
  function check() {
    try { monitor.check() } catch (e) { d.failure = 'guard'; throw e }
    checkClient()
  }
  function checkClient() {
    const child = monitor.bot?.child
    if (child && (child.failure || child.exitCode != null || child.signalCode != null)) {
      d.failure = 'client-exit'
      throw Error('offline player exited')
    }
  }
  const cmd = async c => {
    d.command = labels.get(c) || 'setup'
    check()
    const r = await request(rc, c, d)
    checkClient()
    return r
  }
  const number = async c => {
    const raw = await cmd(c)
    const m = c.startsWith(entity)
      ? /^(?:OzoOffline has the following entity data: )?(-?\d+(?:\.\d+)?)[fbds]?\s*$/.exec(raw)
      : /^(?:The time is )?(\d+)\s*$/.exec(raw)
    const n = m && Number(m[1])
    if (!Number.isFinite(n) || n < 0 || (c !== entity + 'Health' && !Number.isSafeInteger(n))) {
      d.failure = 'malformed'
      throw Error('invalid numeric observation')
    }
    return n
  }
  const time = async () => {
    const n = await number('time query gametime')
    assert.ok(n >= (d.clock.last ?? 0), 'clock reversed')
    d.clock.last = n
    if (d.clock.zero != null) d.clock.activeTicks = n - d.clock.zero
    return n
  }
  const sample = async ticks => {
    const pos = await R.position(cmd)
    assert.ok(pos.every(Number.isFinite))
    const point = { pos, hp: await number(entity + 'Health'), food: await number(entity + 'foodLevel') }
    d.lastSample = { ticks, ...point }
    d.samples++
    return point
  }
  if (!saved) await stage(cmd)
  await cmd('tick freeze')
  d.phase = 'login'
  launch(bot, job, monitor)
  const until = Date.now() + 60000
  while (!(await cmd('list')).includes(name)) {
    assert.ok(Date.now() < until, 'login timeout')
    await sleep(250)
  }
  if (!saved) {
    await cmd('scoreboard players set ' + name + ' deaths 0')
    await cmd('tp ' + name + ' 0.5 64 0.5 0 0')
    for (const [item, count] of sc.items) await cmd('give ' + name + ' minecraft:' + item + ' ' + count)
  }
  assert.match(await cmd('execute if entity @a[name=' + name + ',gamemode=survival]'), /passed/i)
  d.phase = 'startup'
  const bag = await cmd(entity + 'Inventory')
  assert.match(bag, /\[.*\]/)
  const live = { ...await sample(0), inventory: parseInventory(bag) }
  const alive = async () => {
    const raw = await cmd('scoreboard players get ' + name + ' deaths')
    assert.match(raw, /has \d+\b/, 'missing death observation')
    if (!/has 0\b/.test(raw)) throw Object.assign(Error('death observed'), { terminal: true })
  }
  await alive()
  assert.deepEqual(live.inventory, saved ? saved.inventory : Object.fromEntries(sc.items))
  assert.ok(live.pos.every((v, i) => Math.abs(v - (saved?.pos || sc.start)[i]) < 0.01), 'position drift')
  const zero = await time(), wall = Date.now(), trace = []
  d.clock.zero = zero
  d.clock.activeTicks = 0
  d.clock.day = await number('time query day')
  d.clock.daytime = await number('time query daytime')
  const { day, daytime } = d.clock
  let ticks = 0
  if (saved) {
    assert.ok(zero >= saved.time && zero - saved.time <= 600, 'clock drift')
    d.phase = 'play'
    await cmd('tick unfreeze')
    while (ticks < job.ticks) {
      d.command = null
      await sleep(job.ticks - ticks < 80 ? 200 : 3000)
      assert.ok(Date.now() - wall <= job.limitSeconds * 1000, 'active time limit')
      ticks = (await time()) - zero
      await alive()
      trace.push({ ticks, ...await sample(ticks) })
    }
    d.phase = 'endpoint'
    await cmd('tick freeze')
    await alive()
    ticks = (await time()) - zero
  }
  d.clock.frozen = zero + ticks
  d.phase = 'save'
  await cmd('save-all flush')
  return { trace, ticks, live, zero, clock: { saved: saved?.time ?? null, zero, day, daytime, frozen: zero + ticks }, seconds: (Date.now() - wall) / 1000 }
}
async function freezeResume(rc, installed, d = {}) {
  if (!installed.saved) return
  delete d.failure
  Object.assign(d, { phase: 'resume', command: 'tick freeze', clock: { saved: installed.saved.time } })
  try {
    const reply = await request(rc, 'tick freeze', d)
    if (!/\bfrozen\b/i.test(reply)) throw Error('malformed')
  } catch {
    d.failure ||= 'malformed'
    throw Error('could not freeze resumed world')
  }
}
// Observe the normal session without replacing any of its safety checks.
function timedPreflight(options, timing) {
  return G.preflight({ ...options, list() {
    const start = performance.now()
    try { return G.listProcesses() } finally { timing.preflightMs = performance.now() - start }
  } })
}
function timedSession(timing, disk) {
  const { scan } = require('./experience-guard')
  const S = require('../../bench/lib/server')
  const d = timing.diagnostic ||= {}
  let done
  return {
    preflight: options => timedPreflight({ ...options, disk }, timing),
    async worldUp(options) {
      const start = performance.now()
      try { return await scan(options) } finally { timing.scansMs.push(performance.now() - start) }
    },
    launch(options) {
      d.phase = 'server'
      return S.start({ ...options, onDone() { done = performance.now() } })
    },
    async onConnect(rc, installed) {
      try { await freezeResume(rc, installed, d) } catch (e) {
        try { snapshot(installed.bot, null, d) } catch { d.snapshotUnavailable = true }
        throw e
      }
      if (installed.saved && done != null) timing.doneObservedToFreezeMs = performance.now() - done
    }
  }
}
async function run(ctx, base, job, input, check, timing, disk) {
  const dir = file(base, 'scratch'), bot = file(dir, 'bot'), state = A.stateDirOf(bot)
  const before = input.world && crafted(input.world), prior = input.start.memoryFiles.length ? done(input.state) : []
  const d = timing ? (timing.diagnostic ||= {}) : {}
  d.phase = 'preflight'
  const result = await R.session(ctx, dir, job, {
    prepare(dir, build, modules) {
      d.phase = 'install'
      return install(dir, build, modules, input)
    },
    onConnect: freezeResume,
    ...(timing && timedSession(timing, disk)),
    run: (rc, installed, context, spec, monitor) => play(rc, installed, context, spec, monitor, start, d),
    check, difficulty: 'normal', worldSeed: T.policy.seed,
    // Runtime logs are allowed outside state. Verify every original code file.
    verify(installed) {
      const files = K.treeHash(ctx.build.dir, { exclude: [{ test: C.skipRel }] }).files
      for (const [rel, sha] of Object.entries(files)) assert.equal(F.hashFile(file(installed, rel)), sha, rel)
      return ctx.build.digest
    }
  })
  d.phase = 'verify'
  const world = file(base, 'world')
  F.renameRetry(file(dir, 'server/world'), world)
  F.renameRetry(state, file(base, 'state'))
  const p = player(world)
  result.clock.end = p.time
  // d is the timing diagnostic only in a timed run (learning-rehearsal), where observe() has filled d.clock. An untimed run (learning.js)
  // passes no timing, so d is a throwaway {} and its clock exists only as a side effect of play(): nothing to extend, and not a crash.
  if (timing) d.clock.end = p.time
  assert.ok(p.time >= result.zero + result.ticks && p.time <= result.zero + result.ticks + 100, 'save clock drift')
  if (job.from) {
    const dir = file(base, 'state')
    const mem = A.memorySummary(dir, worldId, A.playerOf(dir))
    assert.ok(mem.present && mem.worldOk && mem.playerOk && mem.files === 1 && mem.cells > 0, 'no retained map evidence')
  }
  if (!job.from) assert.deepEqual(p.inventory, result.live.inventory)
  const after = crafted(world), ideas = done(file(base, 'state'))
  assert.ok(C.removeTree(bot))
  return { ...result, crafted: before == null || after == null || after < before ? null : after - before,
    ideas: ideas && prior ? ideas.filter(id => !prior.includes(id)).length : null }
}
module.exports = { flags, environment, install, run, play, done, freezeResume, timedPreflight }
