// One scenario run: a fresh flat world on the bed's own localhost server, the stage built over RCON, the real bot (join.js + brain/ of the code under test, forced
// to offline auth and to this server by tools/bench/offline-preload.js) let loose for the scenario's minutes, then judged from the server's side.
// It stops at once, and calls the run aborted, if Walter's game or a live bot starts while it runs. It kills only the processes it started.
// Two agents (issue #461, a campaign only): each bot has its own offline account, its own folder (profile, state, logs, memory, shared files) and its own process; they play at the same
// time in one world, are sampled and scored one by one, and one can be restarted without touching the other (lib/supervisor.js). One agent is exactly what it always was.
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
const Ag = require('./agents')
const Bd = require('./board')
const Settlement = require('./settlement')
const { createSupervisor } = require('./supervisor')
const { relaunches } = require('./relaunches')
const { generatorSettings, SURF, R } = require('../scenarios')

const NAME = Ag.SINGLE_NAME             // an offline-mode name: never one of the bots' Microsoft accounts (the name of a single-bot run; two bots each have their own, lib/agents.js)
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const readJsonl = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) } catch { return [] } }
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return d } }
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-')
const SECRET_ENV = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|MC_EMAIL|^ANTHROPIC|^CLAUDE|^GH_|^GITHUB_|^OPENROUTER|^AWS_|^AZURE_|^GOOGLE_|^NODE_TEST_CONTEXT$|^NODE_OPTIONS$/i

// sharedDir (a campaign only): where the brain's shared files live. A disposable run keeps them in the run folder and drops them with it; a campaign puts them inside the bot's own state
// folder, so they are checkpointed and restored with the bot's memory (placed blocks, ledgers) instead of starting empty on every resume.
// board (issue #462, a campaign created with --board only): { dir, agent }: the bot gets the shared board's folder and its own writer id, and nothing else about it
// negotiate (issue #463): with a board only, BOT_NEGOTIATE=1 switches brain/negotiate on for this bot; an inherited BOT_NEGOTIATE is never passed on
function botEnv(runDir, port, { commit = null, botRandom = null, sharedDir = null, campaign = null, name = NAME, board = null, negotiate = false } = {}) {
  const env = {}
  for (const [k, v] of Object.entries(process.env)) if (!SECRET_ENV.test(k) && !/^BOT_(?:BOARD(?:_|$)|NEGOTIATE$|SETTLEMENT$)/i.test(k)) env[k] = v
  for (const k of Object.keys(env)) if (/^OFFLINE_(?:WOOD_PROBE|RUNLOG_COMMIT|LIGHTING_PROGRESS)$/i.test(k)) delete env[k]
  if (typeof commit === 'string' && /^[0-9a-f]{40}(?:\+changes)?$/.test(commit)) env.OFFLINE_RUNLOG_COMMIT = commit
  delete env.OFFLINE_PROJECT_TRIAL
  const pre = path.join(__dirname, '..', '..', 'bench', 'offline-preload.js').split(path.sep).join('/')
  const shared = sharedDir || path.join(runDir, 'bot-shared')
  fs.mkdirSync(shared, { recursive: true })
  return { ...env, BOT_WORLD_ID: campaign ? `campaign:${campaign.id}:${campaign.epoch}` : `offline:${path.basename(runDir)}`, MC_EMAIL: name, MC_PORT: String(port), BENCH_PORT: String(port), BENCH_NAME: name, NODE_OPTIONS: `--require "${pre}"` + (botRandom != null ? ` --require "${path.join(__dirname, 'seed-random.js').split(path.sep).join('/')}"` : ''), ...(botRandom != null ? { OFFLINE_BOT_RANDOM_SEED: String(botRandom) } : {}), BOT_DASHBOARD_PORT: '-1', VIEWER_PORT: '0', SKIP_HELLO: '1', SUPERVISOR_POLL_MS: '600000',
    // brain/survival's harness resets a night-start life to day with "/time set 1000" (Walter's exception, join.js). The bed's bot is not op, so the server refuses
    // it anyway; switching it off keeps a night scenario a night and the bot's log free of refused commands.
    SURVIVAL_TIME_RESET: '0',
    // every shared file the brain knows of, inside this run (they resolve there anyway, relative to the bot folder; this makes it explicit)
    BOT_REGISTRY: path.join(shared, 'registry.json'), BOT_PLACED: path.join(shared, 'placed-blocks.json'), BOT_SHARED: shared, BOT_BASES_DIR: shared, BOT_LEDGER_DIR: path.join(shared, 'ledger'),
    BOT_MOBFARM_CLAIM: path.join(shared, 'mobfarm-claim.json'), BOT_MOBFARM_REPAIR_CLAIM: path.join(shared, 'mobfarm-repair-claim.json'), BOT_SCHEMATIC_CLAIM: path.join(shared, 'schematic-claim.json'), ...(board ? Bd.envFor(board.agent, board.dir) : {}), ...(board && negotiate ? { BOT_NEGOTIATE: '1' } : {}) }
}
function startBot(botDir, env, offsets) {
  const out = fs.openSync(path.join(botDir, 'join.log'), 'a')
  try { offsets.push(fs.fstatSync(out).size) } catch { offsets.push(null) }
  try { return cp.spawn(process.execPath, [path.join(botDir, 'run.js')], { cwd: botDir, env, stdio: ['ignore', out, out], windowsHide: true }) }
  finally { fs.closeSync(out) }
}
function killTree(child) { try { if (child && child.pid && child.exitCode == null) { if (process.platform === 'win32') cp.execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); else process.kill(-child.pid) } } catch { /* gone */ } }

async function sampleOnce(rc, who = NAME, parseBag) {
  const g = async (what) => { try { const r = await rc.cmd(`data get entity ${who} ${what}`); return /No entity|Found no/.test(r) ? null : r } catch { return null } }
  const pos = await g('Pos'); if (!pos) return null
  const [inv, hp, food, dm, dth] = [await g('Inventory'), await g('Health'), await g('foodLevel'), await rc.cmd('time query daytime').catch(() => ''), await rc.cmd(`scoreboard players get ${who} deaths`).catch(() => '')]
  const num = (s) => { const m = /(-?\d+(\.\d+)?)[fdb]?\s*$/.exec(String(s || '').trim()); return m ? +m[1] : null }
  const d = /has (\d+)/.exec(dth)
  const inventory = parseBag ? parseBag(inv) : (inv ? BSc.parseInventory(inv) : {})
  return { pos: BSc.parseNums(pos.replace(/^[^\[]*/, '')).map(v => +v.toFixed(2)), hp: num(hp), food: num(food), inv: inventory || {},
    ...(inventory === null ? { inventoryObserved: false } : {}), deaths: d ? +d[1] : 0, day: num(dm) }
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

// Keep the latest check (including the abort) even on unusually long runs.
function measuredWorldUp(bedDir, checks, atMs) {
  const sample = { atMs, startMs: null, processesMs: null, connectionsMs: null }
  const started = process.hrtime.bigint()
  try {
    const w = G.worldUp({ bedDir, sample })
    sample.outcome ??= w.up ? 'up' : 'clear'
    return w
  } catch {
    sample.outcome = 'exception'
    throw Error('periodic world check failed')
  } finally {
    sample.elapsedMs = Math.min(2147483647, Number((process.hrtime.bigint() - started) / 1000000n))
    if (checks.length >= 256) checks.shift()
    checks.push(sample)
  }
}

// -> a scenario result (score.scenarioResult) with aborted / error when it did not finish. o: { sc, codeDir, commit, bedDir, jar, java, modules, vendorModules, ports,
//    ignoreWorld, keep, log, minutesScale, world (a worlds.js world; default the legacy one), manifest (lib/manifest.js; bed.js builds it), botRandom, bot (profile id) or bots (two profile ids: a campaign only),
//    campaign (an open segment of lib/campaign-run.js: resume from its checkpoint, save a new one at the end; absent = a disposable run exactly as before),
//    worldUp / guardEveryMs (tests: the "is Walter's game up" probe and how often it runs; default guard.worldUp every 30 s) }
async function runScenario(o) {
  const { sc, bedDir, log = () => {} } = o, ports = o.ports || G.PORTS
  const wood = o.woodProbe && require('./wood-probe')
  if (wood) wood.validate(o)
  const field = o.field
  if (field && (o.ignoreWorld || o.worldUp || o.guardEveryMs || o.ports || sc !== field.sc ||
      !o.campaign?.fresh || !o.campaign.config.board || o.campaign.config.negotiate ||
      o.bots?.join(',') !== 'ozo,smeo' || o.minutesScale !== 1 || sc.minutes !== 3 ||
      !require('util').isDeepStrictEqual(o.world, field.world))) throw Error('invalid coal field run')
  const trial = sc.projectTrial, PT = trial && require('./project-trial')
  if (trial) PT.validate(o)
  if (trial && o.manifest.profile?.flags?.OFFLINE_PROJECT_ARM) require('./project-comparison').validate(o)
  const monitor = trial && PT.monitor(trial)
  const roster = Ag.roster(o.bots && o.bots.length ? o.bots : [o.bot || 'ozo']), many = roster.length > 1, camp = o.campaign || null
  if (many && !camp) throw new Error('two agents play only in a campaign (bed.js campaign create NAME --bot ozo,smeo)')
  const worldUp = o.worldUp || G.worldUp, guardMs = o.guardEveryMs || 30000
  const id = trial ? 'project-' + require('crypto').randomUUID() : `${sc.name}-${stamp()}`
  const runDir = path.join(bedDir, 'runs', id), serverDir = path.join(bedDir, 'server')
  const folders = Ag.botFolders(runDir, roster)
  const A = roster.map(a => ({ ...a, botDir: folders[a.id], stateDir: Ag.stateDirOf(folders[a.id]) }))     // the agents of this run, each with its own folder
  if (sc.settlement && (o.ignoreWorld || sc !== Settlement.scenario)) throw Error('invalid settlement run')
  const settlement = sc.settlement && Settlement.approved(camp, A, o.world, o.approval)
  const minutes = sc.minutes * (o.minutesScale || 1)
  const checkpoint = () => readJson(path.join(A[0].stateDir, 'autopilot-projects.json'), null)
  if ((trial || field || wood) && fs.existsSync(runDir)) throw Error('trial needs a fresh run directory')
  const freshProbe = o.fsCanary && o.hostCanary && !fs.existsSync(runDir)
  fs.mkdirSync(runDir, { recursive: true })
  fs.rmSync(path.join(serverDir, 'world'), { recursive: true, force: true })                 // a fresh flat world every run
  const wspec = o.world || { id: 'legacy', seed: 7, terrain: 'flat' }, plan = Fx.plan(sc, wspec), manifest = o.manifest || null
  const base = { scenario: sc.name, id, commit: o.commit || null, code: o.codeLabel || null, minutes, world: { id: wspec.id, seed: wspec.seed, terrain: wspec.terrain }, manifest,
    ...(many ? { agents: A.map(a => ({ id: a.id, username: a.username })) } : {}),
    ...(camp ? { campaign: { name: camp.name, id: camp.id, epoch: camp.epoch, segment: camp.index, resumesFrom: camp.from } } : {}) }
  if (freshProbe && require('./baseline-canaries').eligible(o)) base.guardChecks = []
  const recorder = base.guardChecks && require('./play-timing')
  if (manifest) fs.writeFileSync(path.join(runDir, 'manifest.json'), JSON.stringify(manifest, null, 1))
  let srv = null, sup = null, aborted = null
  const offsets = Object.fromEntries(A.map(a => [a.id, []]))
  const planned = Object.fromEntries(A.map(a => [a.id, 0]))
  const tails = {}
  function collectRelaunches() {
    if (!sup || base.relaunches) return
    const report = sup.report()
    base.relaunches = {}
    base.clientLag = {}
    for (const { id, botDir } of A) {
      let bytes = null
      try {
        bytes = fs.readFileSync(path.join(botDir, 'join.log'))
        tails[id] = bytes.toString('utf8').slice(-200000)
      } catch { /* unavailable */ }
      try { base.relaunches[id] = relaunches(bytes, offsets[id], report[id].events, planned[id]) }
      catch { base.relaunches[id] = relaunches(null, offsets[id], report[id].events, planned[id]) }
      base.clientLag[id] = require('./client-lag').capture(botDir, recorder ? base.relaunches[id].childStarts : undefined)
    }
  }
  const finishFail = (err) => { const r = { ...base, error: String(err && err.message || err).slice(0, 300), pass: false, checks: [], flags: Sc.weighFlags([]), seconds: 0 }; r.outcome = Fx.outcome(r); fs.writeFileSync(path.join(runDir, 'result.json'), JSON.stringify(r, null, 1)); return r }
  // a fixture that cannot measure the bot: recorded as such, and the bot is never started
  const fixtureFail = (why, fx) => { const r = { ...base, error: ('fixture-invalid: ' + why.join('; ')).slice(0, 300), fixtureInvalid: true, fixture: fx, pass: false, checks: [], flags: Sc.weighFlags([]), seconds: 0, outcome: 'fixture-invalid' }; fs.writeFileSync(path.join(runDir, 'result.json'), JSON.stringify(r, null, 1)); return r }
  // a campaign that has a checkpoint resumes it: the world and every bot's saved state come back (the stage is NOT built again), or the run is refused / aborted and nothing else happens
  const world = path.join(serverDir, 'world'), box = [-R, -R, R - 1, R - 1]
  const boardOn = !!(camp && camp.config && camp.config.board), boardDir = Bd.dirOf(runDir)       // a shared board only in a campaign created with --board
  let resumed = null, unsaved = false, boardAtResume = null, boardAtStop = null
  if (camp) {
    const r = camp.restore({ worldDir: world, runDir, ...(boardOn ? { boardDir } : {}) })
    if (!r.ok) {
      log(`  ${sc.name}: campaign ${camp.name}: ${r.code}: ${r.reason}`)
      if (r.code === 'suspended') { const x = { ...base, aborted: r.reason, pass: false, checks: [], flags: Sc.weighFlags([]), seconds: 0, outcome: 'aborted' }; fs.writeFileSync(path.join(runDir, 'result.json'), JSON.stringify(x, null, 1)); return x }
      return finishFail(new Error(`campaign ${r.code}: ${r.reason}`))
    }
    resumed = r.resumed ? r : null
    if (wood && (resumed?.seq !== o.woodProbe.seq || !Number.isSafeInteger(resumed.clock.dayTime))) return finishFail('wood checkpoint mismatch')
  }
  const pre = resumed ? { ok: true, problems: [] } : Fx.preCheck(plan)
  if (!pre.ok) { log(`  ${sc.name} [${wspec.id}]: fixture invalid before the server started: ${pre.problems.join('; ')}`); return fixtureFail(pre.problems, { stage: 'plan', ok: false, problems: pre.problems }) }
  const samplesBy = Object.fromEntries(A.map(a => [a.id, []])), lifecycle = []
  let launched = false, playStart = null
  const stopCanary = o.hostCanary && require('./host-canary').start(o, runDir)
  const stopProbe = freshProbe && stopCanary && require('./fs-canary').start(o, runDir)
  try {
    // a resumed world's terrain as the checkpoint left it, read from the files before any server touches them (the proof later that nothing was rebuilt)
    let startCounts = null, startPillars = null, resumeCheck = null, stopReason = null, saved = null
    if (resumed) { startCounts = T.blockCounts(world, ...box); const w0 = W.blocks(world); startPillars = W.pillars(w0.at, box, { ground: SURF }); w0.close() }
    srv = await S.start({ jar: o.jar, java: o.java, dir: serverDir, port: ports.game, rconPort: ports.rcon, serverIp: '127.0.0.1', levelType: 'minecraft\\:flat', generatorSettings, structures: false,
      difficulty: sc.difficulty || 'normal', motd: 'mc-player offline bed', minutes: minutes + 12, jarInPlace: true, bundlerDir: path.join(bedDir, 'bundler'), xmx: '1G', ...(camp || trial ? { seed: wspec.seed } : {}),
      ...(trial ? { onChild: child => { base.serverPid = child.pid } } : {}) })
    launched = true
    const rc = srv.rcon
    const c = async (cmd) => { const r = await rc.cmd(cmd); if (/Unknown|Incorrect|Expected|Invalid|not loaded|Could not/i.test(r)) log(`  ${sc.name}: "${cmd}" -> ${r.slice(0, 120)}`); return r }
    const [sx, sy, sz, syaw] = sc.start
    let before, fx = null, wb, pillarsBefore
    if (resumed) {
      // Freeze the restored world without rebuilding the stage, changing the bag or teleporting.
      await c('tick freeze')
      // Only disposable wood replays undo daylight drift during server startup.
      if (wood) await c('time set ' + resumed.clock.dayTime)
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
    if (field) {
      const stage = W.blocks(world)
      try { field.verifyStage(stage.at) } finally { stage.close() }
    }
    if (trial) {
      const stage = W.blocks(world)
      try { fx.problems.push(...PT.verifyStage(trial, stage.at)) } finally { stage.close() }
      fx.ok = !fx.problems.length
    }
    if (settlement) await Settlement.verifyStage(settlement, c, fx)
    if (!fx.ok) { log(`  ${sc.name} [${wspec.id}]: fixture invalid, the bot is not started: ${fx.problems.join('; ')}`); await srv.stop(); srv = null; cleanup(); return fixtureFail(fx.problems, { stage: 'world', ...fx }) }
    wb = W.blocks(world); pillarsBefore = W.pillars(wb.at, box, { ground: SURF }); wb.close()
    }

    for (const a of A) C.prepareBot(a.botDir, { codeDir: o.codeDir, commit: o.commit, modules: o.modules, vendorModules: o.vendorModules, bot: a.id, omitJudge: !!trial || !!field || !!wood })
    // no account, token or key file in any bot folder, whatever the checkout held (prepareBot leaves them out; this is the proof, before a bot starts)
    for (const a of A) { const s = Ag.findSecrets(a.botDir); if (s.length) throw new Error(`secret-looking file in the bot folder of ${a.id}: ${s.slice(0, 3).join(', ')}`) }
    // each bot's world memory (#448) is named by (world, player): the world is the campaign's, the player is the bot's profile name. What a resumed bot starts with is read here, before it runs.
    const worldId = camp ? `campaign:${camp.id}:${camp.epoch}` : null
    for (const a of A) a.player = Ag.playerOf(a.stateDir)
    if (resumed) for (const a of A) {
      const x = camp.applyState(a.stateDir, a.id)
      a.player = Ag.playerOf(a.stateDir)
      a.memoryAtResume = Ag.memorySummary(a.stateDir, worldId, a.player)
      log(`  ${sc.name}: campaign ${camp.name}: ${many ? `${a.id}'s` : 'the bot\'s'} saved state is back (${x.files} files, checkpoint ${resumed.seq})`)
    }
    // the shared board (#462): the checkpoint's board is back in its own folder (or there is none yet and a new one is made); it is bound to this campaign's world. Read BEFORE any bot starts, so the resume check sees the saved board, not hellos.
    if (boardOn) {
      const bp = Bd.prepare({ dir: boardDir, worldId, agents: A })
      if (!bp.ok) throw new Error(`shared board: ${bp.code}: ${bp.reason}`)
      boardAtResume = bp.summary
      log(`  ${sc.name}: campaign ${camp.name}: shared board ${bp.created ? 'created' : 'restored'} (seq ${bp.summary.seq}, world ${bp.summary.world})`)
    }
    const envs = Object.fromEntries(A.map(a => [a.id, botEnv(runDir, ports.game, { commit: o.commit, botRandom: o.botRandom != null ? o.botRandom : null, name: a.username, ...(camp ? { campaign: camp, sharedDir: Ag.sharedDirOf(a.botDir) } : {}), ...(boardOn ? { board: { dir: boardDir, agent: a }, negotiate: !!camp.config.negotiate } : {}) })]))
    if (recorder) for (const env of Object.values(envs)) env.OFFLINE_LIGHTING_PROGRESS = '1'
    if (wood) {
      const env = envs.ozo
      for (const k of Object.keys(env)) if (/^(AUTOPILOT_WOOD_CHOICE|BOT_WORLDMEM)$/i.test(k)) delete env[k]
      Object.assign(env, wood.flags(o.woodProbe.arm))
      if (!A[0].memoryAtResume.worldOk || !A[0].memoryAtResume.playerOk || fs.existsSync(path.join(A[0].stateDir, 'wood-probe.jsonl'))) throw Error('missing memory or old wood evidence')
    }
    if (field) field.prepare(field.arm, A, envs, worldId)
    if (settlement) Settlement.prepare(settlement, A, envs, resumed)
    const prior = camp?.restored?.provenance?.settlement
    const restart = settlement && Settlement.restartOnce(boardDir, settlement, prior?.interventions)
    Ag.assertIsolated(envs, folders)
    if (trial) {
      base.project = monitor.data
      base.project.setup = PT.prepare(trial, runDir, envs.ozo)
      base.project.lifecycle = lifecycle
      const arm = manifest.profile?.flags?.OFFLINE_PROJECT_ARM
      if (arm) {
        envs.ozo.OFFLINE_PROJECT_ARM = arm
        base.project.modelEnabled = arm === 'model'
        base.project.provider = arm === 'model' ? 'fake-last-v1' : 'none'
      }
    }
    if (boardOn) Bd.assertBoardIsolated(envs, folders, boardDir)
    const plans = new WeakSet()
    sup = createSupervisor({ agents: A, spawn: (aid) => startBot(folders[aid], envs[aid], offsets[aid]), kill: killTree, maxRestarts: 5, log: (m) => log(`  ${sc.name}: ${m}`),
      requests: () => {
        const manual = camp ? camp.restartRequests() : monitor ? monitor.requests() : []
        const requests = manual.length || !restart ? manual : restart()
        if (!camp || requests !== manual) for (const request of requests) plans.add(request)
        return requests
      }, ack: (r, out) => {
        if (plans.has(r)) for (const aid of out.restarted) planned[aid]++
        if (camp && (!settlement || r.why !== Settlement.reason)) camp.ackRestart(r, out)
      } })
    const startObs = !resumed && sc.observeStart ? sc.observeStart(rc) : null
    if (startObs) await startObs.beforeBot()
    const traceStart = Date.now()
    sup.startAll()
    const first = {}
    for (let i = 0; i < 90 && A.some(a => !first[a.id]); i++) {
      await sleep(2000)
      for (const a of A) if (!first[a.id]) first[a.id] = await sampleOnce(rc, a.username)
      for (const a of A) if (!first[a.id] && sup.exited(a.id)) throw new Error(`the bot${many ? ' ' + a.id : ''} exited before it joined (see join.log in ${runDir})`)
    }
    if (A.some(a => !first[a.id])) throw new Error(`the bot${many ? ' ' + A.filter(a => !first[a.id]).map(a => a.id).join(', ') : ''} never joined`)
    if (resumed) {
      // the first moment of the resumed life, the world still frozen: every bag, the clock, the terrain and each bot's world memory are the checkpoint's, or this run says they are not
      const gt = /(\d+)\s*$/.exec(await rc.cmd('time query gametime').catch(() => ''))
      await c('save-all flush')
      resumeCheck = camp.verifyResume({ inventory: first[A[0].id].inv, inventories: Object.fromEntries(A.map(a => [a.id, first[a.id].inv])), gameTime: gt ? +gt[1] : null, blocks: T.blockCounts(world, ...box), memory: Object.fromEntries(A.map(a => [a.id, a.memoryAtResume])), ...(boardOn ? { board: boardAtResume } : {}) })
      log(`  ${sc.name}: resume check from checkpoint ${resumed.seq}: ${resumeCheck.ok ? 'bag, clock, terrain and memory are the saved ones' : 'MISMATCH ' + JSON.stringify(resumeCheck.checks.filter(x => !x.ok))}`)
      if (!resumeCheck.ok) {
        base.campaign.resume = resumeCheck
        throw new Error('resume verification failed before unfreeze, previous checkpoint preserved')
      }
      if (wood) {
        base.woodStart = first.ozo
        if (first.ozo.day !== resumed.clock.dayTime % 24000 || !camp.expect.inventory) throw Error('unverified wood start')
      }
      await c('tick unfreeze')
    } else {
    for (const a of A) {
      await c(`clear ${a.username}`); await c(`effect clear ${a.username}`)
      if (field) {
        const initial = await field.stage(a, c, who => sampleOnce(rc, who))
        samplesBy[a.id].push({ t: 0, ...initial })
        continue
      }
      if (settlement) {
        const initial = await Settlement.stage(settlement.clients[a.id], c, who => sampleOnce(rc, who))
        samplesBy[a.id].push({ t: 0, ...initial })
        continue
      }
      for (const [item, n] of sc.items || []) await c(`give ${a.username} minecraft:${item} ${n}`)
      await c(`spawnpoint ${a.username} ${Math.floor(sx)} ${Math.floor(sy)} ${Math.floor(sz)}`)
      await c(`tp ${a.username} ${sx} ${sy} ${sz} ${syaw || 0} 0`)
    }
    await c(`time set ${sc.time}`)
    if (trial) {
      const start = await sampleOnce(rc)
      if (start?.pos?.length !== 3 || start.day !== sc.time || sc.items.some(([item,n]) => start.inv[item] !== n) ||
          Object.keys(start.inv).length !== sc.items.length || start.pos.some((p,i) => p !== sc.start[i])) {
        sup.stopAll(); await srv.stop(); srv = null; collectRelaunches(); cleanup()
        return fixtureFail(['player setup mismatch'], { stage: 'kit', ok: false, start })
      }
      base.project.start = start
    }
    if (startObs) base.startObservation = await startObs.atRelease(A.map(a => [a.id, a.username]))
    await c('tick unfreeze')
    }
    if (settlement) Settlement.ready(A)
    const t0 = Date.now(), end = t0 + minutes * 60000, after = resumed ? [] : [...(sc.after || [])]
    playStart = t0
    for (const [aid, rr] of Object.entries(sup.report())) for (const e of rr.events) lifecycle.push({ id: aid, ...e, t: +((e.at - t0) / 1000).toFixed(1) })      // how each bot began (its pid), so a restart of one can be read against the other's
    log(`  ${sc.name}: ${many ? A.length + ' bots' : 'bot'} in, clock started (${minutes} min)`)
    const since = field && field.now()
    const survey = field && field.monitor(field.arm, boardDir, { agents: A, worldId, since, until: since + minutes * 60e6 })
    let seconds
    let lastGuard = Date.now()
    const timing = recorder?.start(guardMs)
    try {
      while (Date.now() < end) {
        if (field?.arm === 'changed' && !survey.changes.length) {
          for (let i = 0; i < 6 && Date.now() < end; i++) {
            await sleep(500)
            if (Date.now() < end) await survey.tick(c)
          }
        } else {
          const delay = trial ? 750 : 3000
          const wake = timing?.sleep(delay)
          await sleep(delay)
          wake?.()
        }
        const t = (Date.now() - t0) / 1000
        for (const h of after.filter(a => a.atSec <= t)) { for (const cmd of h.cmds) await c(cmd); after.splice(after.indexOf(h), 1) }
        for (const a of A) {
          const sample = timing?.sample(rc)
          let row = null
          try { row = await sampleOnce(sample || rc, a.username, sc.parseBag) }
          catch (e) { if (/closed/.test(e.message)) throw e }
          finally { sample?.finish() }
          samplesBy[a.id].push({ t: +t.toFixed(1), ...(row || { pos: null, inv: {}, deaths: null }) })
        }
        if (!o.ignoreWorld && Date.now() - lastGuard > guardMs) {
          lastGuard = Date.now()
          const w = timing ? timing.guard(() => measuredWorldUp(bedDir, base.guardChecks, lastGuard)) : worldUp({ bedDir })
          if (w.up) {
            const reason = base.guardChecks?.at(-1).outcome === 'up' ? 'live activity detected' : w.reasons.join('; ')
            aborted = `Walter's world came up: ${reason}`
            break
          }
        }
        if (camp && !aborted) { const why = camp.stopRequested(); if (why) { stopReason = why; log(`  ${sc.name}: orderly stop (${why}); the checkpoint is next`); break } }
        if (trial) {
          if (Date.now() >= end) break
          await monitor.sample(c, samplesBy.ozo.at(-1), Date.now() - t0, checkpoint())
          if (monitor.data.completedMs) break
        }
        for (const ev of (timing ? timing.tick(sup) : sup.tick())) lifecycle.push({ ...ev, t: +((ev.at - t0) / 1000).toFixed(1) })        // a bot that exited starts again; a requested restart touches only the bot it names
        if (sup.allGone()) break
      }
      seconds = (Date.now() - t0) / 1000
    } finally {
      if (timing) base.playTiming = timing.stop()
    }
    const probes = {}
    if (!aborted) for (const p of (sc.probes ? sc.probes() : [])) probes[p.id] = await rc.cmd(p.cmd).catch(e => 'error ' + e.message)
    sup.stopAll()                                                                       // every bot this run started, and only those
    await sleep(500)
    if (boardOn) { Bd.settle(boardDir); boardAtStop = Bd.summarize(boardDir) }          // a bot killed while it held the board's lock leaves the lock behind: gone with its owner
    await srv.stop(); srv = null
    collectRelaunches()
    if (wood) {
      base.woodProbe = wood.collect(readJsonl(path.join(A[0].stateDir, 'wood-probe.jsonl')), o.woodProbe.arm)
      if (aborted || stopReason || seconds < minutes * 60 || sup.report().ozo.restarts) base.woodProbe.status = 'incomplete'
    }
    if (trial && envs.ozo.OFFLINE_PROJECT_ARM) {
      const file = path.join(A[0].stateDir,'project-decisions.jsonl')
      base.project.strategy = require('./project-comparison').evidence(file, envs.ozo.OFFLINE_PROJECT_ARM)
      if (fs.existsSync(file)) fs.copyFileSync(file,path.join(runDir,'project-decisions.jsonl'))
    }
    if (aborted) { log(`  ${sc.name}: ABORTED (${aborted})`); const r = { ...base, aborted, pass: false, checks: [], flags: Sc.weighFlags([]), seconds: Math.round(seconds), outcome: 'aborted', ...(many ? { lifecycle } : {}) }; fs.writeFileSync(path.join(runDir, 'result.json'), JSON.stringify(r, null, 1)); cleanup(); return r }

    // ---- judge, from the saved world, the server's stats and each bot's own records
    const settlementEvidence = settlement && {
      interventions: Settlement.interventions(prior?.interventions, lifecycle, samplesBy, t0, stopReason, boardAtResume, boardAtStop),
      observations: Settlement.observations(samplesBy, prior?.observations)
    }
    const afterCounts = T.blockCounts(world, ...box)
    // a campaign segment: the server is stopped (the world is flushed) and every bot is gone, so this is the moment of the checkpoint. It comes BEFORE the judging, so a bug in the judging cannot lose the segment.
    if (camp && !wood) {
      try {
        const pds = Object.fromEntries(A.map(a => [a.id, CI.readPlayerData(world, a.uuid)])), d0 = (a) => samplesBy[a.id].find(x => x.deaths != null)
        const deathsOf = (a) => ({ start: d0(a) ? d0(a).deaths : null, end: Math.max(0, ...samplesBy[a.id].map(x => x.deaths || 0)) })
        for (const a of A) a.memoryAtStop = Ag.memorySummary(a.stateDir, worldId, a.player)
        saved = camp.save({ worldDir: world, ...(many ? { stateDirs: Object.fromEntries(A.map(a => [a.id, a.stateDir])) } : { stateDir: A[0].stateDir }), ...(boardOn ? { boardDir } : {}),
          run: { id, seconds, ...(settlementEvidence ? { settlement: settlementEvidence } : {}), startedAtMs: t0, endedAtMs: t0 + seconds * 1000, minutes, scale: o.minutesScale || 1, botRandom: o.botRandom != null ? o.botRandom : null, scenario: sc.name, world: base.world,
          bedVersion: manifest && manifest.bedVersion, code: manifest && manifest.code, profile: manifest && manifest.profile, deps: manifest && manifest.dependencies && manifest.dependencies.resolved, stop: stopReason || 'time',
          deaths: many ? Object.fromEntries(A.map(a => [a.id, deathsOf(a)])) : deathsOf(A[0]), inventory: pds[A[0].id].ok ? pds[A[0].id].inventory : null,
          ...(many ? { inventories: Object.fromEntries(A.map(a => [a.id, pds[a.id].ok ? pds[a.id].inventory : null])) } : {}), memory: Object.fromEntries(A.map(a => [a.id, a.memoryAtStop])), ...(boardOn ? { board: { seq: boardAtStop.seq, head: boardAtStop.head, world: boardAtStop.world, events: boardAtStop.seq } } : {}), blocks: afterCounts, manifest } })
      } catch (e) { saved = { ok: false, code: 'error', reason: String(e && e.message || e) } }
      if (saved.ok) log(`  ${sc.name}: campaign ${camp.name}: checkpoint ${saved.seq} saved (${Math.round(saved.bytes / 1048576)} MB)`)
      else { unsaved = true; log(`  ${sc.name}: campaign ${camp.name}: NOT saved (${saved.code}: ${saved.reason}); the world and the bot folder are kept in ${runDir}`) }
    }
    const placed = {}; for (const [k, v] of Object.entries(afterCounts)) { const d = v - (before[k] || 0); if (d > 0) placed[k] = d }
    wb = W.blocks(world); const pillarsAfter = W.pillars(wb.at, box, { ground: SURF }); wb.close()
    const newPillars = pillarsAfter.filter(p => !pillarsBefore.some(q => q.x === p.x && q.z === p.z && q.h >= p.h))
    const rep = sup.report()
    // one bot's score: its own samples, its own server stats (by its account's uuid), its own telemetry, steps and loops (from its own folder). The world's probes and block deltas are the one world's, so they are the same for both.
    const judgeOne = (a) => {
      const samples = samplesBy[a.id]
      let stats = {}; try { stats = JSON.parse(fs.readFileSync(path.join(world, 'stats', a.uuid + '.json'), 'utf8')).stats || {} } catch { /* none */ }
      const st = a.stateDir
      const flags = readJsonl(path.join(st, 'telemetry', 'flags.jsonl')).filter(f => Date.parse(f.at) >= t0)
      const steps = readJsonl(path.join(st, 'runlog', 'steps.jsonl')).filter(x => x.t >= t0 - 60000)
      const loops = readJson(path.join(st, 'runlog', 'step-loops.json'), {})
      const deaths = Math.max(0, ...samples.map(x => x.deaths || 0))
      const stall = Sc.stall(samples, steps, t0)
      const ctx = { samples, stats, flags, steps, loops, probes, multiplayer: many, placed: many ? {} : placed, newPillars, deaths, stallPct: stall.pct, world: plan }
      const checks = resumed ? [] : trial ? PT.judge(trial, monitor.data, ctx, world, checkpoint(), lifecycle) : sc.judge(ctx)
      const stg = Stg.stageTimes(sc, ctx), stepSec = Stg.stepSeconds(steps, t0, t0 + seconds * 1000)
      const bench = BSc.analyze({ samples, seconds, stats, placedDelta: ctx.placed, deathLog: [] })
      const extra = { stall, restarts: rep[a.id].restarts, points: bench.points, milestones: Object.fromEntries(Object.entries(bench.milestones).filter(([, m]) => m.done).map(([k, m]) => [k, m.t])), steps: steps.length,
        stages: stg.stages, furthestStage: stg.furthest, stalledBefore: stg.stalledBefore, stepSeconds: stepSec }
      return { a, samples, flags, checks, extra, deaths, ctx }
    }
    const J = A.map(judgeOne)
    if (settlement) {
      base.settlement = require('./settlement-score').measure({ fixture: settlement, world, agents: A, boardDir, board: boardAtStop,
        ...settlementEvidence, resumeCheck, saved })
      for (const j of J) j.checks.push(...base.settlement.players[j.a.id].checks)
      J[0].checks.push(...base.settlement.shared)
    }
    const fxInfo = { ok: true, checks: fx ? fx.checks : null, ironCells: plan.ironCells, ironReachable: plan.ironReachable }
    let r
    if (!many) {
      const j = J[0]
      r = Sc.scenarioResult({ scenario: sc.name, checks: j.checks, flags: j.flags, seconds, extra: { ...base, ...j.extra, newPillars, depsDiffer: o.depsDiffer || undefined, fixture: fxInfo } })
    } else {
      // two bots: each one's own result is whole under players[id]; the top level is their sum (a check id carries the bot it belongs to)
      const players = {}, sharedChecks = J[0].checks.filter(c => c.scope === 'world')
      // the shared board (#462): both bots reached it (each said hello from its own process) and its journal still verifies. Evidence of the wiring, not of play: nothing here asks the bots to use it.
      if (boardOn) sharedChecks.push({ id: 'shared board is reached by every bot and intact', ok: !!boardAtStop.ok && A.every(a => boardAtStop.writers[a.id] && boardAtStop.writers[a.id].hellos > 0), scope: 'world', detail: { ok: boardAtStop.ok, broken: boardAtStop.broken, writers: boardAtStop.writers } })
      for (const j of J) {
        const own = Sc.scenarioResult({ scenario: sc.name, checks: j.checks.filter(c => c.scope !== 'world'), flags: j.flags, seconds, extra: {} })
        players[j.a.id] = { username: j.a.username, player: j.a.player, pass: own.pass, failed: own.failed, checks: own.checks, flags: own.flags, weightPerHour: own.weightPerHour, deaths: j.deaths, ...j.extra,
          requestedRestarts: rep[j.a.id].requested, pid: rep[j.a.id].pid, outcome: Fx.outcome({ pass: own.pass }) }
      }
      const m = Ag.mergePlayers(players, sharedChecks)
      r = Sc.scenarioResult({ scenario: sc.name, checks: m.checks, flags: J.flatMap(j => j.flags.map(f => ({ ...f, agent: j.a.id }))), seconds, extra: { ...base, players, sharedChecks, newPillars, restarts: J.reduce((n, j) => n + j.extra.restarts, 0), depsDiffer: o.depsDiffer || undefined, fixture: fxInfo } })
    }
    r.outcome = settlement && !resumed && saved?.ok ? 'settlement-awaiting-resume' : Fx.outcome(r)
    if (camp) {
      if (resumed && !settlement) { r.pass = null; r.failed = []; r.judged = false; r.outcome = 'campaign-segment'; if (many) for (const id of Object.keys(r.players)) { r.players[id].pass = null; r.players[id].failed = []; r.players[id].outcome = 'campaign-segment' } }
      const lifeOf = (id) => ({ pid: rep[id].pid, restarts: rep[id].restarts, requestedRestarts: rep[id].requested, gone: rep[id].gone })
      r.campaign = { ...base.campaign, resumed: !!resumed, resumedFromCheckpoint: resumed ? resumed.seq : null, fellBack: resumed ? resumed.fellBack : null, resume: resumeCheck, stop: stopReason || 'time',
        saved: saved && (saved.ok ? { seq: saved.seq, bytes: saved.bytes, files: saved.files, pruned: saved.pruned, clock: saved.clock } : { ok: false, code: saved.code, reason: saved.reason }), unsavedWorld: unsaved ? path.join(runDir, 'unsaved-world') : undefined,
        agents: Object.fromEntries(A.map(a => [a.id, { username: a.username, player: a.player, ...lifeOf(a.id), worldMemory: { atResume: a.memoryAtResume || null, atStop: a.memoryAtStop || null } }])),
        ...(boardOn ? { board: { folder: boardDir, atResume: boardAtResume, atStop: boardAtStop } } : {}),
        ...(many || lifecycle.some(e => e.event === 'restart-requested') ? { lifecycle: lifecycle.map(e => ({ ...e })), restartEvidence: Ag.restartEvidence(lifecycle, samplesBy, t0) } : {}) }
    }
    if (field) {
      r.field = require('./coal-verdict').collect({ arm: field.arm, boardDir, worldId, world, agents: A, since,
        changes: survey.changes, complete: !!saved?.ok && !stopReason && !r.restarts && seconds >= minutes * 60 })
      r.outcome = 'coal-field-' + r.field.verdict.status
      r.pass = r.field.verdict.status === 'inconclusive' ? null : r.field.verdict.status === 'pass'
      for (const p of Object.values(r.players)) { p.pass = null; p.outcome = 'field-observation' }
    }
    // a solo project trial (#456): keep bounded, redacted field diagnostics from the files cleanup is about to remove. They explain a failure; they never change a check or the outcome, and the bots are already gone.
    if (trial) {
      try {
        r.project.field = require('./project-field').collect({ trial, data: monitor.data, t0, expected: PT.cells(trial.root), stats: J[0].ctx.stats, samples: J[0].samples, steps: J[0].ctx.steps,
          lifecycle, checkpoint: checkpoint(), worldDir: world, stateDir: A[0].stateDir, botDir: A[0].botDir, sharedDir: path.join(runDir, 'bot-shared') })
      } catch { r.project.field = { version: 1, error: 'unavailable' } }
    }
    // keep the small records of the run; the world and the bot folders go (disk). One bot: where they always were. Two: one folder each.
    for (const a of A) {
      const st = a.stateDir, to = many ? path.join(runDir, 'players', a.id) : runDir, tag = (n) => path.join(to, n)
      fs.mkdirSync(to, { recursive: true })
      try {
        const evidence = require('./decision-evidence').decisionEvidence(path.join(st, 'runlog'), traceStart, Math.ceil(t0 + seconds * 1000))
        fs.writeFileSync(tag('decisions.json'), JSON.stringify(evidence))
      } catch { log('  decision evidence unavailable for ' + a.id) }
      if (settlement && fs.existsSync(path.join(st, 'settlement.jsonl'))) fs.copyFileSync(path.join(st, 'settlement.jsonl'), tag('settlement.jsonl'))
      for (const [f, name] of [[path.join(st, 'telemetry', 'flags.jsonl'), 'flags.jsonl'], [path.join(st, 'runlog', 'steps.jsonl'), 'steps.jsonl'], [path.join(st, 'runlog', 'step-loops.json'), 'step-loops.json']]) { try { fs.copyFileSync(f, tag(name)) } catch { /* none */ } }
      try { if (tails[a.id] != null) fs.writeFileSync(tag('join-tail.log'), tails[a.id]) } catch { /* none */ }
      fs.writeFileSync(many ? tag('samples.jsonl') : path.join(runDir, 'samples.jsonl'), samplesBy[a.id].map(x => JSON.stringify(x)).join('\n') + '\n')
    }
    try { fs.copyFileSync(path.join(serverDir, 'logs', 'latest.log'), path.join(runDir, 'server.log')) } catch { /* none */ }
    fs.writeFileSync(path.join(runDir, 'result.json'), JSON.stringify(r, null, 1))
    cleanup()
    return r
  } catch (e) {
    log(`  ${sc.name}: error: ${e.message}`)
    if (sup) sup.stopAll()
    if (srv) await srv.stop().catch(() => {})
    collectRelaunches()
    cleanup()
    return finishFail(e)
  } finally {
    if (many && launched) require('./server-lifecycle').save(serverDir, runDir, A.map(a => a.username), playStart)
    const stopped = stopProbe && stopProbe()
    if (stopCanary) await stopCanary()
    if (stopped) await stopped
  }
  function cleanup() {
    // a campaign segment that could not be checkpointed keeps its world (moved into the run folder, so the next run cannot clear it) and its bot folders: nothing is deleted that is not saved somewhere
    if (unsaved) { try { fs.renameSync(path.join(serverDir, 'world'), path.join(runDir, 'unsaved-world')) } catch { /* it stays where it is until the next run */ } return }
    if (!o.keep) { for (const a of A) C.removeTree(a.botDir); if (many) { try { fs.rmdirSync(path.join(runDir, 'bots')) } catch { /* not empty or gone */ } } try { fs.rmSync(path.join(serverDir, 'world'), { recursive: true, force: true }) } catch { /* next run clears it */ } }
  }
}

module.exports = { runScenario, NAME, botEnv }
