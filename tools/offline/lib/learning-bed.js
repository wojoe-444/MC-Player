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
async function play(rc, { bot, saved }, ctx, job, monitor, launch = start) {
  const cmd = async c => {
    monitor.check()
    const child = monitor.bot?.child
    if (child) assert.ok(!child.failure && child.exitCode == null && child.signalCode == null, 'offline player exited')
    const r = await rc.cmd(c)
    assert.doesNotMatch(r, /Unknown|Incorrect|Expected|Invalid|not loaded|Could not|No entity|Found no/i, c)
    return r
  }
  const number = async c => {
    const m = /(-?\d+(?:\.\d+)?)[fbds]?\s*$/.exec(await cmd(c))
    assert.ok(m, 'unreadable ' + c)
    return Number(m[1])
  }
  const time = () => number('time query gametime')
  const entity = 'data get entity ' + name + ' '
  const sample = async () => ({ pos: await R.position(cmd), hp: await number(entity + 'Health'), food: await number(entity + 'foodLevel') })
  if (!saved) await stage(cmd)
  await cmd('tick freeze')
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
  const bag = await cmd(entity + 'Inventory')
  assert.match(bag, /\[.*\]/)
  const live = { ...await sample(), inventory: parseInventory(bag) }
  const alive = async () => {
    const raw = await cmd('scoreboard players get ' + name + ' deaths')
    assert.match(raw, /has \d+\b/, 'missing death observation')
    if (!/has 0\b/.test(raw)) throw Object.assign(Error('death observed'), { terminal: true })
  }
  await alive()
  assert.deepEqual(live.inventory, saved ? saved.inventory : Object.fromEntries(sc.items))
  assert.ok(live.pos.every((v, i) => Math.abs(v - (saved?.pos || sc.start)[i]) < 0.01), 'position drift')
  const zero = await time(), wall = Date.now(), trace = []
  const day = await number('time query day'), daytime = await number('time query daytime')
  let ticks = 0
  if (saved) {
    assert.ok(zero >= saved.time && zero - saved.time <= 600, 'clock drift')
    await cmd('tick unfreeze')
    while (ticks < job.ticks) {
      await sleep(job.ticks - ticks < 80 ? 200 : 3000)
      assert.ok(Date.now() - wall <= job.limitSeconds * 1000, 'active time limit')
      ticks = (await time()) - zero
      await alive()
      trace.push({ ticks, ...await sample() })
    }
    await cmd('tick freeze')
    await alive()
    ticks = (await time()) - zero
  }
  await cmd('save-all flush')
  return { trace, ticks, live, zero, clock: { saved: saved?.time ?? null, zero, day, daytime, frozen: zero + ticks }, seconds: (Date.now() - wall) / 1000 }
}
async function freezeResume(rc, installed) {
  if (!installed.saved) return
  const reply = await rc.cmd('tick freeze')
  assert.match(reply, /frozen/i, 'could not freeze resumed world')
}
// Observe the normal session without replacing any of its safety checks.
function timedPreflight(options, timing) {
  return G.preflight({ ...options, list() {
    const start = performance.now()
    try { return G.listProcesses() } finally { timing.preflightMs = performance.now() - start }
  } })
}
function timedSession(timing) {
  const { scan } = require('./experience-guard')
  const S = require('../../bench/lib/server')
  let done
  return {
    preflight: options => timedPreflight(options, timing),
    async worldUp(options) {
      const start = performance.now()
      try { return await scan(options) } finally { timing.scansMs.push(performance.now() - start) }
    },
    launch: options => S.start({ ...options, onDone() { done = performance.now() } }),
    async onConnect(rc, installed) {
      await freezeResume(rc, installed)
      if (installed.saved && done != null) timing.doneObservedToFreezeMs = performance.now() - done
    }
  }
}
async function run(ctx, base, job, input, check, timing) {
  const dir = file(base, 'scratch'), bot = file(dir, 'bot'), state = A.stateDirOf(bot)
  const before = input.world && crafted(input.world), prior = input.start.memoryFiles.length ? done(input.state) : []
  const result = await R.session(ctx, dir, job, {
    prepare: (d, b, m) => install(d, b, m, input), onConnect: freezeResume,
    ...(timing && timedSession(timing)), run: play, check, difficulty: 'normal', worldSeed: T.policy.seed,
    // Runtime logs are allowed outside state. Verify every original code file.
    verify(installed) {
      const files = K.treeHash(ctx.build.dir, { exclude: [{ test: C.skipRel }] }).files
      for (const [rel, sha] of Object.entries(files)) assert.equal(F.hashFile(file(installed, rel)), sha, rel)
      return ctx.build.digest
    }
  })
  const world = file(base, 'world')
  F.renameRetry(file(dir, 'server/world'), world)
  F.renameRetry(state, file(base, 'state'))
  const p = player(world)
  result.clock.end = p.time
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
