// One scenario run: a fresh flat world on the bed's own localhost server, the stage built over RCON, the real bot (join.js + brain/ of the code under test, forced
// to offline auth and to this server by tools/bench/offline-preload.js) let loose for the scenario's minutes, then judged from the server's side.
// It stops at once, and calls the run aborted, if Walter's game or a live bot starts while it runs. It kills only the processes it started.
'use strict'
const fs = require('fs')
const path = require('path')
const cp = require('child_process')
const S = require('../../bench/lib/server')
const T = require('../../bench/lib/terrain')
const BSc = require('../../bench/lib/score')
const W = require('./world')
const Sc = require('./score')
const G = require('./guard')
const C = require('./code')
const Fx = require('./fixture')
const Stg = require('./stages')
const CI = require('./campaign-identity')
const { generatorSettings, SURF, R } = require('../scenarios')

const NAME = 'OzoOffline'                // an offline-mode name: never one of the bots' Microsoft accounts
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const readJsonl = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) } catch { return [] } }
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return d } }
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-')
const SECRET_ENV = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|MC_EMAIL|^ANTHROPIC|^CLAUDE|^GH_|^GITHUB_|^OPENROUTER|^AWS_|^AZURE_|^GOOGLE_|^NODE_TEST_CONTEXT$|^NODE_OPTIONS$/i

// sharedDir (a campaign only): where the brain's shared files live. A disposable run keeps them in the run folder and drops them with it; a campaign puts them inside the bot's own state
// folder, so they are checkpointed and restored with the bot's memory (placed blocks, ledgers) instead of starting empty on every resume.
function botEnv(runDir, port, { botRandom = null, sharedDir = null, campaign = null } = {}) {
  const env = {}
  for (const [k, v] of Object.entries(process.env)) if (!SECRET_ENV.test(k)) env[k] = v
  const pre = path.join(__dirname, '..', '..', 'bench', 'offline-preload.js').split(path.sep).join('/')
  const shared = sharedDir || path.join(runDir, 'bot-shared')
  fs.mkdirSync(shared, { recursive: true })
  return { ...env, BOT_WORLD_ID: campaign ? `campaign:${campaign.id}:${campaign.epoch}` : `offline:${path.basename(runDir)}`, MC_EMAIL: NAME, MC_PORT: String(port), BENCH_PORT: String(port), BENCH_NAME: NAME, NODE_OPTIONS: `--require "${pre}"` + (botRandom != null ? ` --require "${path.join(__dirname, 'seed-random.js').split(path.sep).join('/')}"` : ''), ...(botRandom != null ? { OFFLINE_BOT_RANDOM_SEED: String(botRandom) } : {}), BOT_DASHBOARD_PORT: '-1', VIEWER_PORT: '0', SKIP_HELLO: '1', SUPERVISOR_POLL_MS: '600000',
    // brain/survival's harness resets a night-start life to day with "/time set 1000" (Walter's exception, join.js). The bed's bot is not op, so the server refuses
    // it anyway; switching it off keeps a night scenario a night and the bot's log free of refused commands.
    SURVIVAL_TIME_RESET: '0',
    // every shared file the brain knows of, inside this run (they resolve there anyway, relative to the bot folder; this makes it explicit)
    BOT_REGISTRY: path.join(shared, 'registry.json'), BOT_PLACED: path.join(shared, 'placed-blocks.json'), BOT_SHARED: shared, BOT_BASES_DIR: shared, BOT_LEDGER_DIR: path.join(shared, 'ledger'),
    BOT_MOBFARM_CLAIM: path.join(shared, 'mobfarm-claim.json'), BOT_MOBFARM_REPAIR_CLAIM: path.join(shared, 'mobfarm-repair-claim.json'), BOT_SCHEMATIC_CLAIM: path.join(shared, 'schematic-claim.json') }
}
function startBot(botDir, env) {
  const out = fs.openSync(path.join(botDir, 'join.log'), 'a')
  return cp.spawn(process.execPath, [path.join(botDir, 'run.js')], { cwd: botDir, env, stdio: ['ignore', out, out], windowsHide: true })
}
function killTree(child) { try { if (child && child.pid && child.exitCode == null) { if (process.platform === 'win32') cp.execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); else process.kill(-child.pid) } } catch { /* gone */ } }

async function sampleOnce(rc) {
  const g = async (what) => { try { const r = await rc.cmd(`data get entity ${NAME} ${what}`); return /No entity|Found no/.test(r) ? null : r } catch { return null } }
  const pos = await g('Pos'); if (!pos) return null
  const [inv, hp, food, dm, dth] = [await g('Inventory'), await g('Health'), await g('foodLevel'), await rc.cmd('time query daytime').catch(() => ''), await rc.cmd(`scoreboard players get ${NAME} deaths`).catch(() => '')]
  const num = (s) => { const m = /(-?\d+(\.\d+)?)[fdb]?\s*$/.exec(String(s || '').trim()); return m ? +m[1] : null }
  const d = /has (\d+)/.exec(dth)
  return { pos: BSc.parseNums(pos.replace(/^[^\[]*/, '')).map(v => +v.toFixed(2)), hp: num(hp), food: num(food), inv: inv ? BSc.parseInventory(inv) : {}, deaths: d ? +d[1] : 0, day: num(dm) }
}

async function waitLoaded(rc, pts, ms = 60000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    let ok = true
    for (const [x, z] of pts) { const r = await rc.cmd(`execute if loaded ${x} ${SURF} ${z}`).catch(() => ''); if (!/passed/i.test(r)) { ok = false; break } }
    if (ok) return true
    await sleep(1000)
  }
  return false
}

// -> a scenario result (score.scenarioResult) with aborted / error when it did not finish. o: { sc, codeDir, commit, bedDir, jar, java, modules, vendorModules, ports,
//    ignoreWorld, keep, log, minutesScale, world (a worlds.js world; default the legacy one), manifest (lib/manifest.js; bed.js builds it), botRandom,
//    campaign (an open segment of lib/campaign-run.js: resume from its checkpoint, save a new one at the end; absent = a disposable run exactly as before) }
async function runScenario(o) {
  const { sc, bedDir, log = () => {} } = o, ports = o.ports || G.PORTS
  const id = `${sc.name}-${stamp()}`, runDir = path.join(bedDir, 'runs', id), serverDir = path.join(bedDir, 'server'), botDir = path.join(runDir, 'bot')
  const minutes = sc.minutes * (o.minutesScale || 1)
  fs.mkdirSync(runDir, { recursive: true })
  fs.rmSync(path.join(serverDir, 'world'), { recursive: true, force: true })                 // a fresh flat world every run
  const wspec = o.world || { id: 'legacy', seed: 7, terrain: 'flat' }, plan = Fx.plan(sc, wspec), manifest = o.manifest || null
  const camp = o.campaign || null
  const base = { scenario: sc.name, id, commit: o.commit || null, code: o.codeLabel || null, minutes, world: { id: wspec.id, seed: wspec.seed, terrain: wspec.terrain }, manifest,
    ...(camp ? { campaign: { name: camp.name, id: camp.id, epoch: camp.epoch, segment: camp.index, resumesFrom: camp.from } } : {}) }
  if (manifest) fs.writeFileSync(path.join(runDir, 'manifest.json'), JSON.stringify(manifest, null, 1))
  let srv = null, bot = null, aborted = null
  const finishFail = (err) => { const r = { ...base, error: String(err && err.message || err).slice(0, 300), pass: false, checks: [], flags: Sc.weighFlags([]), seconds: 0 }; r.outcome = Fx.outcome(r); fs.writeFileSync(path.join(runDir, 'result.json'), JSON.stringify(r, null, 1)); return r }
  // a fixture that cannot measure the bot: recorded as such, and the bot is never started
  const fixtureFail = (why, fx) => { const r = { ...base, error: ('fixture-invalid: ' + why.join('; ')).slice(0, 300), fixtureInvalid: true, fixture: fx, pass: false, checks: [], flags: Sc.weighFlags([]), seconds: 0, outcome: 'fixture-invalid' }; fs.writeFileSync(path.join(runDir, 'result.json'), JSON.stringify(r, null, 1)); return r }
  // a campaign that has a checkpoint resumes it: the world and the bot's saved state come back (the stage is NOT built again), or the run is refused / aborted and nothing else happens
  const world = path.join(serverDir, 'world'), box = [-R, -R, R - 1, R - 1]
  let resumed = null, unsaved = false
  if (camp) {
    const r = camp.restore({ worldDir: world, runDir })
    if (!r.ok) {
      log(`  ${sc.name}: campaign ${camp.name}: ${r.code}: ${r.reason}`)
      if (r.code === 'suspended') { const x = { ...base, aborted: r.reason, pass: false, checks: [], flags: Sc.weighFlags([]), seconds: 0, outcome: 'aborted' }; fs.writeFileSync(path.join(runDir, 'result.json'), JSON.stringify(x, null, 1)); return x }
      return finishFail(new Error(`campaign ${r.code}: ${r.reason}`))
    }
    resumed = r.resumed ? r : null
  }
  const pre = resumed ? { ok: true, problems: [] } : Fx.preCheck(plan)
  if (!pre.ok) { log(`  ${sc.name} [${wspec.id}]: fixture invalid before the server started: ${pre.problems.join('; ')}`); return fixtureFail(pre.problems, { stage: 'plan', ok: false, problems: pre.problems }) }
  try {
    // a resumed world's terrain as the checkpoint left it, read from the files before any server touches them (the proof later that nothing was rebuilt)
    let startCounts = null, startPillars = null, resumeCheck = null, stopReason = null, saved = null
    if (resumed) { startCounts = T.blockCounts(world, ...box); const w0 = W.blocks(world); startPillars = W.pillars(w0.at, box, { ground: SURF }); w0.close() }
    srv = await S.start({ jar: o.jar, java: o.java, dir: serverDir, port: ports.game, rconPort: ports.rcon, serverIp: '127.0.0.1', levelType: 'minecraft\\:flat', generatorSettings, structures: false,
      difficulty: sc.difficulty || 'normal', motd: 'mc-player offline bed', minutes: minutes + 12, jarInPlace: true, bundlerDir: path.join(bedDir, 'bundler'), xmx: '1G', ...(camp ? { seed: wspec.seed } : {}) })
    const rc = srv.rcon
    const c = async (cmd) => { const r = await rc.cmd(cmd); if (/Unknown|Incorrect|Expected|Invalid|not loaded|Could not/i.test(r)) log(`  ${sc.name}: "${cmd}" -> ${r.slice(0, 120)}`); return r }
    const [sx, sy, sz, syaw] = sc.start
    let before, fx = null, wb, pillarsBefore
    if (resumed) {
      // the world is the checkpoint's: frozen at once, and nothing of the stage is built again (no commands, no mob kill, no bag, no teleport, no clock); its rules, border and forced chunks are saved in it
      await c('tick freeze')
      await c('scoreboard objectives add deaths deathCount')               // already in the saved world: the server says so and nothing changes
      before = startCounts; pillarsBefore = startPillars
    } else {
    for (const g of [`doDaylightCycle ${!!sc.daylight}`, 'doWeatherCycle false', `doMobSpawning ${!!sc.mobs}`, 'keepInventory false', 'spawnRadius 0', 'announceAdvancements false', 'logAdminCommands false', 'doInsomnia false']) await c('gamerule ' + g)
    await c('weather clear'); await c(`time set ${sc.time}`); await c(`difficulty ${sc.difficulty || 'normal'}`)
    await c('worldborder center 0 0'); await c('worldborder set 160')
    await c(`setworldspawn ${Math.floor(sx)} ${Math.floor(sy)} ${Math.floor(sz)}`)
    await c(`forceload add ${-R} ${-R} ${R - 1} ${R - 1}`)
    if (!await waitLoaded(rc, [[-R, -R], [R - 1, R - 1], [-R, R - 1], [R - 1, -R], [0, 0]])) throw new Error('the arena chunks did not load')
    for (const cmd of plan.cmds) await c(cmd)
    await c('kill @e[type=!minecraft:player]')
    await c('scoreboard objectives add deaths deathCount')
    await c('tick freeze')
    await c('save-all flush')
    before = T.blockCounts(world, ...box)
    fx = Fx.verify(plan, before)
    if (!fx.ok) { log(`  ${sc.name} [${wspec.id}]: fixture invalid, the bot is not started: ${fx.problems.join('; ')}`); await srv.stop(); srv = null; cleanup(); return fixtureFail(fx.problems, { stage: 'world', ...fx }) }
    wb = W.blocks(world); pillarsBefore = W.pillars(wb.at, box, { ground: SURF }); wb.close()
    }

    C.prepareBot(botDir, { codeDir: o.codeDir, commit: o.commit, modules: o.modules, vendorModules: o.vendorModules, bot: o.bot || undefined })
    if (resumed) { const a = camp.applyState(path.join(botDir, 'brain', 'state')); log(`  ${sc.name}: campaign ${camp.name}: the bot's saved state is back (${a.files} files, checkpoint ${resumed.seq})`) }
    const env = botEnv(runDir, ports.game, { botRandom: o.botRandom != null ? o.botRandom : null, ...(camp ? { campaign: camp, sharedDir: path.join(botDir, 'brain', 'state', 'campaign-shared') } : {}) })
    bot = startBot(botDir, env)
    let s = null
    for (let i = 0; i < 90 && !s; i++) { await sleep(2000); s = await sampleOnce(rc); if (bot.exitCode != null) throw new Error('the bot exited before it joined (see join.log in ' + runDir + ')') }
    if (!s) throw new Error('the bot never joined')
    if (resumed) {
      // the first moment of the resumed life, the world still frozen: the bag, the clock and the terrain are the checkpoint's, or this run says they are not
      const gt = /(\d+)\s*$/.exec(await rc.cmd('time query gametime').catch(() => ''))
      await c('save-all flush')
      resumeCheck = camp.verifyResume({ inventory: s.inv, gameTime: gt ? +gt[1] : null, blocks: T.blockCounts(world, ...box) })
      log(`  ${sc.name}: resume check from checkpoint ${resumed.seq}: ${resumeCheck.ok ? 'bag, clock and terrain are the saved ones' : 'MISMATCH ' + JSON.stringify(resumeCheck.checks.filter(x => !x.ok))}`)
      if (!resumeCheck.ok) {
        base.campaign.resume = resumeCheck
        throw new Error('resume verification failed before unfreeze, previous checkpoint preserved')
      }
      await c('tick unfreeze')
    } else {
    await c(`clear ${NAME}`); await c(`effect clear ${NAME}`)
    for (const [item, n] of sc.items || []) await c(`give ${NAME} minecraft:${item} ${n}`)
    await c(`spawnpoint ${NAME} ${Math.floor(sx)} ${Math.floor(sy)} ${Math.floor(sz)}`)
    await c(`tp ${NAME} ${sx} ${sy} ${sz} ${syaw || 0} 0`)
    await c(`time set ${sc.time}`)
    await c('tick unfreeze')
    }
    const t0 = Date.now(), end = t0 + minutes * 60000, samples = [], after = resumed ? [] : [...(sc.after || [])]
    log(`  ${sc.name}: bot in, clock started (${minutes} min)`)
    let lastGuard = Date.now(), restarts = 0
    while (Date.now() < end) {
      await sleep(3000)
      const t = (Date.now() - t0) / 1000
      for (const h of after.filter(a => a.atSec <= t)) { for (const cmd of h.cmds) await c(cmd); after.splice(after.indexOf(h), 1) }
      let row = null; try { row = await sampleOnce(rc) } catch (e) { if (/closed/.test(e.message)) throw e }
      samples.push({ t: +t.toFixed(1), ...(row || { pos: null, inv: {}, deaths: null }) })
      if (!o.ignoreWorld && Date.now() - lastGuard > 30000) { lastGuard = Date.now(); const w = G.worldUp({ bedDir }); if (w.up) { aborted = `Walter's world came up: ${w.reasons.join('; ')}`; break } }
      if (camp && !aborted) { const why = camp.stopRequested(); if (why) { stopReason = why; log(`  ${sc.name}: orderly stop (${why}); the checkpoint is next`); break } }
      if (bot.exitCode != null) { if (++restarts > 5) break; log(`  ${sc.name}: the bot's supervisor exited (${bot.exitCode}); restart ${restarts}`); bot = startBot(botDir, env) }
    }
    const seconds = (Date.now() - t0) / 1000
    const probes = {}
    if (!aborted) for (const p of (sc.probes ? sc.probes() : [])) probes[p.id] = await rc.cmd(p.cmd).catch(e => 'error ' + e.message)
    killTree(bot); bot = null
    await sleep(500)
    await srv.stop(); srv = null
    if (aborted) { log(`  ${sc.name}: ABORTED (${aborted})`); const r = { ...base, aborted, pass: false, checks: [], flags: Sc.weighFlags([]), seconds: Math.round(seconds), outcome: 'aborted' }; fs.writeFileSync(path.join(runDir, 'result.json'), JSON.stringify(r, null, 1)); cleanup(); return r }

    // ---- judge, from the saved world, the server's stats and the bot's own records
    const afterCounts = T.blockCounts(world, ...box)
    // a campaign segment: the server is stopped (the world is flushed) and the bot is gone, so this is the moment of the checkpoint. It comes BEFORE the judging, so a bug in the judging cannot lose the segment.
    if (camp) {
      try {
        const pd = CI.readPlayerData(world, S.offlineUuid(NAME)), d0 = samples.find(x => x.deaths != null)
        saved = camp.save({ worldDir: world, stateDir: path.join(botDir, 'brain', 'state'), run: { id, seconds, startedAtMs: t0, endedAtMs: t0 + seconds * 1000, minutes, scale: o.minutesScale || 1, botRandom: o.botRandom != null ? o.botRandom : null, scenario: sc.name, world: base.world,
          bedVersion: manifest && manifest.bedVersion, code: manifest && manifest.code, profile: manifest && manifest.profile, deps: manifest && manifest.dependencies && manifest.dependencies.resolved, stop: stopReason || 'time',
          deaths: { start: d0 ? d0.deaths : null, end: Math.max(0, ...samples.map(x => x.deaths || 0)) }, inventory: pd.ok ? pd.inventory : null, blocks: afterCounts, manifest } })
      } catch (e) { saved = { ok: false, code: 'error', reason: String(e && e.message || e) } }
      if (saved.ok) log(`  ${sc.name}: campaign ${camp.name}: checkpoint ${saved.seq} saved (${Math.round(saved.bytes / 1048576)} MB)`)
      else { unsaved = true; log(`  ${sc.name}: campaign ${camp.name}: NOT saved (${saved.code}: ${saved.reason}); the world and the bot folder are kept in ${runDir}`) }
    }
    const placed = {}; for (const [k, v] of Object.entries(afterCounts)) { const d = v - (before[k] || 0); if (d > 0) placed[k] = d }
    wb = W.blocks(world); const pillarsAfter = W.pillars(wb.at, box, { ground: SURF }); wb.close()
    const newPillars = pillarsAfter.filter(p => !pillarsBefore.some(q => q.x === p.x && q.z === p.z && q.h >= p.h))
    let stats = {}; try { stats = JSON.parse(fs.readFileSync(path.join(world, 'stats', S.offlineUuid(NAME) + '.json'), 'utf8')).stats || {} } catch { /* none */ }
    const st = path.join(botDir, 'brain', 'state')
    const flags = readJsonl(path.join(st, 'telemetry', 'flags.jsonl')).filter(f => Date.parse(f.at) >= t0)
    const steps = readJsonl(path.join(st, 'runlog', 'steps.jsonl')).filter(x => x.t >= t0 - 60000)
    const loops = readJson(path.join(st, 'runlog', 'step-loops.json'), {})
    const deaths = Math.max(0, ...samples.map(x => x.deaths || 0))
    const stall = Sc.stall(samples, steps, t0)
    const ctx = { samples, stats, flags, steps, loops, probes, placed, newPillars, deaths, stallPct: stall.pct, world: plan }
    const checks = resumed ? [] : sc.judge(ctx)                       // the scenario's checks are about its own start: a resumed life is recorded, not judged by them
    const stg = Stg.stageTimes(sc, ctx), stepSec = Stg.stepSeconds(steps, t0, t0 + seconds * 1000)
    const bench = BSc.analyze({ samples, seconds, stats, placedDelta: placed, deathLog: [] })
    const r = Sc.scenarioResult({ scenario: sc.name, checks, flags, seconds, extra: { ...base, stall, restarts, newPillars, points: bench.points, milestones: Object.fromEntries(Object.entries(bench.milestones).filter(([, m]) => m.done).map(([k, m]) => [k, m.t])), steps: steps.length,
      depsDiffer: o.depsDiffer || undefined, stages: stg.stages, furthestStage: stg.furthest, stalledBefore: stg.stalledBefore, stepSeconds: stepSec, fixture: { ok: true, checks: fx ? fx.checks : null, ironCells: plan.ironCells, ironReachable: plan.ironReachable } } })
    r.outcome = Fx.outcome(r)
    if (camp) {
      if (resumed) { r.pass = null; r.failed = []; r.judged = false; r.outcome = 'campaign-segment' }
      r.campaign = { ...base.campaign, resumed: !!resumed, resumedFromCheckpoint: resumed ? resumed.seq : null, fellBack: resumed ? resumed.fellBack : null, resume: resumeCheck, stop: stopReason || 'time',
        saved: saved && (saved.ok ? { seq: saved.seq, bytes: saved.bytes, files: saved.files, pruned: saved.pruned, clock: saved.clock } : { ok: false, code: saved.code, reason: saved.reason }), unsavedWorld: unsaved ? path.join(runDir, 'unsaved-world') : undefined }
    }
    // keep the small records of the run; the world and the bot folder go (disk)
    for (const [f, to] of [[path.join(st, 'telemetry', 'flags.jsonl'), 'flags.jsonl'], [path.join(st, 'runlog', 'steps.jsonl'), 'steps.jsonl'], [path.join(st, 'runlog', 'step-loops.json'), 'step-loops.json']]) { try { fs.copyFileSync(f, path.join(runDir, to)) } catch { /* none */ } }
    try { const j = fs.readFileSync(path.join(botDir, 'join.log'), 'utf8'); fs.writeFileSync(path.join(runDir, 'join-tail.log'), j.slice(-200000)) } catch { /* none */ }
    try { fs.copyFileSync(path.join(serverDir, 'logs', 'latest.log'), path.join(runDir, 'server.log')) } catch { /* none */ }
    fs.writeFileSync(path.join(runDir, 'samples.jsonl'), samples.map(x => JSON.stringify(x)).join('\n') + '\n')
    fs.writeFileSync(path.join(runDir, 'result.json'), JSON.stringify(r, null, 1))
    cleanup()
    return r
  } catch (e) {
    log(`  ${sc.name}: error: ${e.message}`)
    killTree(bot); if (srv) await srv.stop().catch(() => {})
    cleanup()
    return finishFail(e)
  }
  function cleanup() {
    // a campaign segment that could not be checkpointed keeps its world (moved into the run folder, so the next run cannot clear it) and its bot folder: nothing is deleted that is not saved somewhere
    if (unsaved) { try { fs.renameSync(path.join(serverDir, 'world'), path.join(runDir, 'unsaved-world')) } catch { /* it stays where it is until the next run */ } return }
    if (!o.keep) { C.removeTree(botDir); try { fs.rmSync(path.join(serverDir, 'world'), { recursive: true, force: true }) } catch { /* next run clears it */ } }
  }
}

module.exports = { runScenario, NAME, botEnv }
