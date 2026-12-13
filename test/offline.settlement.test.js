'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { Vec3 } = require('vec3')
const H = require('./negotiate.helpers')
const { Scheduler } = require('../brain/scheduler')
const Ag = require('../tools/offline/lib/agents')
const S = require('../tools/offline/lib/settlement')
const { score, rescoreHandoff } = require('../tools/offline/lib/settlement-score')
const { describe } = require('../tools/offline/joint-bakery')
const { botEnv } = require('../tools/offline/lib/runner')
const agents = Ag.roster(['ozo', 'smeo'])
const world = { id: 'legacy', terrain: 'flat', seed: 7 }
const camp = { id: 'negotiate-test', epoch: 1, config: { scenario: S.name, board: true, negotiate: true } }
const fixture = S.approved(camp, agents, world, describe(H.WORLD).id)
const registry = require('minecraft-data')('1.21.6')
const { Recipe } = require('prismarine-recipe')(registry)

test('settlement neither serves nor queries the fallback viewer, ordinary viewer ports unchanged', () => {
  // Exercise the spawn callback without starting a client or opening sockets.
  const src = fs.readFileSync(path.join(__dirname, '../join.js'), 'utf8').replace(/\r\n/g, '\n')
  const spawn = src.slice(src.indexOf("bot.once('spawn', () => {\n  setupMovement()"), src.indexOf('// Outgoing chat is queued'))
  const senses = fs.readFileSync(path.join(__dirname, '../brain/senses/index.js'), 'utf8')
  const due = senses.match(/const povDue = (.*)/)[1]
  for (const [env, expected] of [[{ BOT_SETTLEMENT: fixture.world, VIEWER_PORT: '0' }, []], [{ BOT_SETTLEMENT: fixture.world }, []], [{ VIEWER_PORT: '0' }, []], [{}, [3007]], [{ VIEWER_PORT: '3012' }, [3012]]]) {
    const ports = []
    const context = { process: { env }, bot: { once: (_, fn) => fn() }, setupMovement() {}, runs: 0,
      mineflayerViewer: (_, opts) => ports.push(opts.port) }
    const query = require('node:vm').runInNewContext(spawn + '\n' + due, context)
    assert.deepEqual(ports, expected)
    assert.equal(query, !!expected.length)
  }
})

test('the offline preload prevents archived bots from opening a fallback viewer', () => {
  const preload = path.resolve(__dirname, '../tools/bench/offline-preload.js')
  const code = "if (require('prismarine-viewer').mineflayer) process.exit(1)"
  require('node:child_process').execFileSync(process.execPath, ['--require', preload, '-e', code],
    { env: { ...process.env, VIEWER_PORT: '0' } })
})

test('campaign only, epoch approval, isolated starts, no grant on resume', async t => {
  assert.ok(!require('../tools/offline/scenarios').scenarios.some(s => s.name === S.name))
  const fx = { ok: true, checks: [], problems: [] }
  await S.verifyStage(fixture, async line => line.includes('chest') ? 'Test failed' : 'Test passed', fx)
  assert.equal(fx.ok, false)
  assert.equal(fx.problems.length, 1)
  assert.throws(() => S.approved(null, agents, world, fixture.id))
  assert.throws(() => S.approved(camp, agents.slice(1), world, fixture.id))
  assert.throws(() => S.approved(camp, agents, { ...world, seed: 8 }, fixture.id))
  assert.throws(() => S.approved({ ...camp, epoch: 2 }, agents, world, fixture.id))
  for (const k of ['board', 'negotiate']) assert.throws(() => S.approved({ ...camp, config: { ...camp.config, [k]: false } }, agents, world, fixture.id))
  const w = H.createWorld()
  t.after(() => fs.rmSync(w.dir, { recursive: true, force: true }))
  const folders = Ag.botFolders(w.dir, agents), envs = {}
  const roster = agents.map(a => ({ ...a, botDir: folders[a.id], stateDir: Ag.stateDirOf(folders[a.id]) }))
  for (const a of roster) {
    fs.mkdirSync(a.stateDir, { recursive: true })
    fs.copyFileSync(path.join(__dirname, '../bots', a.id, 'profile.json'), path.join(a.stateDir, 'profile.json'))
    fs.mkdirSync(path.join(a.botDir, 'brain/joint'))
    fs.writeFileSync(path.join(a.botDir, 'brain/joint/settlement.js'), '')
    envs[a.id] = botEnv(w.dir, 25560, { campaign: camp, name: a.username, sharedDir: Ag.sharedDirOf(a.botDir), board: { dir: w.boardDir, agent: a }, negotiate: true })
  }
  S.prepare(fixture, roster, envs, false)
  Ag.assertIsolated(envs, folders)
  require('../tools/offline/lib/board').assertBoardIsolated(envs, folders, w.boardDir)
  for (const a of roster) {
    const c = fixture.clients[a.id], commands = []
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(a.stateDir, 'joint-bakery.json'))), c.config)
    await S.stage(c, async line => { commands.push(line); return 'Test passed' }, async () => ({ inv: c.bag, pos: c.start }))
    assert.ok(commands.every(line => line.includes(a.username)))
    await assert.rejects(S.stage(c, async () => '', async () => ({ inv: {}, pos: c.start })))
  }
  S.prepare(fixture, roster, envs, true)
  fs.writeFileSync(path.join(roster[1].stateDir, 'joint-bakery.json'), '{}')
  assert.throws(() => S.prepare(fixture, roster, envs, true))
})

test('runner stages only the fresh world, saves and scores missing evidence on both segments', async t => {
  const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'settlement-runner-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const runner = require('../tools/offline/lib/runner')
  const server = require('../tools/bench/lib/server')
  const code = require('../tools/offline/lib/code')
  const calls = [], launches = []
  let stops = 0, saves = 0
  t.mock.method(global, 'setTimeout', fn => setImmediate(fn))
  t.mock.method(server, 'start', async ({ dir }) => ({
    stop: async () => {
      stops++
      fs.mkdirSync(path.join(dir, 'logs'), { recursive: true })
      const prefix = '[' + new Date().toISOString().slice(11, 19) + '] [Server thread/INFO]: '
      const lines = ['Done (1s)!', ...agents.map(a => a.username + '[/localhost] logged in with entity id 1'),
        ...agents.map(a => a.username + ' lost connection: Disconnected'), 'Stopping server']
      fs.writeFileSync(path.join(dir, 'server.log'), lines.map(msg => prefix + msg + '\n').join(''))
      fs.writeFileSync(path.join(dir, 'logs', 'latest.log'), prefix + 'Stopping server\n')
    },
    rcon: { async cmd(line) {
      calls.push(line)
      if (line.startsWith('execute')) return 'Test passed'
      if (line.startsWith('data get entity')) {
        const c = Object.values(fixture.clients).find(x => line.includes(x.username))
        if (line.endsWith('Pos')) return '[' + c.start.map(n => n + 'd').join(', ') + ']'
        if (line.endsWith('Inventory')) return '[' + Object.entries(c.bag).map(([k, n]) => '{id: "minecraft:' + k + '", count: ' + n + '}').join(', ') + ']'
      }
      return '20'
    } }
  }))
  // No process or signal. Fake handles are already exited, with no PID.
  t.mock.method(require('child_process'), 'spawn', (node, args, { env, cwd }) => {
    launches.push({ env, cwd, cfg: JSON.parse(fs.readFileSync(path.join(cwd, 'brain/state/joint-bakery.json'))) })
    return { exitCode: 0 }
  })
  t.mock.method(code, 'prepareBot', (dir, { bot }) => {
    const st = Ag.stateDirOf(dir)
    fs.mkdirSync(st, { recursive: true })
    fs.mkdirSync(path.join(dir, 'brain/joint'))
    fs.writeFileSync(path.join(dir, 'brain/joint/settlement.js'), '')
    fs.copyFileSync(path.join(__dirname, '../bots', bot, 'profile.json'), path.join(st, 'profile.json'))
  })
  t.mock.method(require('../tools/bench/lib/terrain'), 'blockCounts', () => S.scenario.expect().blocks)
  t.mock.method(require('../tools/offline/lib/world'), 'pillars', () => [])
  const campaign = { ...camp, restore: () => ({ ok: true, resumed: saves > 0, seq: saves }),
    save({ run }) { saves++; assert.ok(run.settlement); return { ok: true, seq: saves, bytes: 1 } },
    applyState(st, id) {
      fs.writeFileSync(path.join(st, 'joint-bakery.json'), JSON.stringify(fixture.clients[id].config))
      fs.writeFileSync(path.join(st, 'watchdog-pause'), '')
      return { files: 2 }
    },
    verifyResume: () => ({ ok: true }), stopRequested: () => 'simulation', restartRequests: () => [] }
  for (const index of [1, 2]) {
    calls.length = 0
    const bedDir = path.join(root, String(index))
    const r = await runner.runScenario({ bedDir, campaign, approval: fixture.id, sc: S.scenario, world, bots: ['ozo', 'smeo'],
      minutesScale: .001, worldUp: () => ({ up: false }) })
    assert.equal(r.error, undefined, r.error)
    const runDir = path.join(bedDir, 'runs', r.id)
    assert.match(fs.readFileSync(path.join(runDir, 'server.log'), 'utf8'), /Stopping server/)
    const evidence = require('../tools/offline/client-loss').load(runDir)
    assert.equal(evidence.coverage.complete, true)
    assert.equal(evidence.server.length, 4)
    assert.equal(r.campaign.saved.seq, index)
    assert.equal(r.pass, false)
    assert.equal(r.campaign.resumed, index === 2)
    assert.equal(calls.some(l => l.startsWith('give ')), index === 1)
    assert.equal(calls.some(l => l.startsWith('setblock ')), index === 1)
    for (const a of agents) {
      assert.equal(r.players[a.id].pass, false)
      assert.ok(fs.existsSync(path.join(bedDir, 'runs', r.id, 'players', a.id, 'samples.jsonl')))
    }
  }
  assert.equal(stops, 2)
  assert.equal(launches.length, 4)
  for (const { env, cfg } of launches) assert.deepEqual(cfg, fixture.clients[env.BOT_BOARD_WRITER].config)

  let stopped = false
  t.mock.method(require('../tools/offline/lib/host-canary'), 'start', () => async () => {
    await new Promise(resolve => setImmediate(resolve))
    stopped = true
  })
  const aborted = await runner.runScenario({ bedDir: path.join(root, 'abort'), campaign, approval: fixture.id,
    sc: S.scenario, world, bots: ['ozo', 'smeo'], hostCanary: true, guardEveryMs: -1,
    worldUp: () => ({ up: true, reasons: ['simulation'] }) })
  assert.equal(aborted.outcome, 'aborted')
  assert.equal(require('../tools/offline/client-loss').load(path.join(root, 'abort', 'runs', aborted.id)).server.length, 4)
  assert.equal(stopped, true)
  assert.equal(saves, 2)

  stopped = false
  server.start.mock.mockImplementation(async () => { throw Error('simulated startup failure') })
  const failed = await runner.runScenario({ bedDir: path.join(root, 'failure'), campaign, approval: fixture.id,
    sc: S.scenario, world, bots: ['ozo', 'smeo'], hostCanary: true })
  assert.equal(failed.error, 'simulated startup failure')
  assert.equal(stopped, true)
})

test('two scheduled volunteers negotiate, play, restart and leave independently falsifiable evidence', async t => {
  const w = H.createWorld(), f = require('./joint.field.helpers')(true, 10, 64)
  const live = {}, blocks = ['air', 'air'], failures = []
  f.stopX = .78; f.stopZ = .25
  let wheat = 0
  const old = { ...process.env }
  t.after(() => {
    for (const k of ['BOT_SETTLEMENT', 'BENCH_PORT', 'BENCH_NAME']) {
      if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]
    }
    for (const a of Object.values(live)) { a.handle.stop(); a.memory.dispose() }
    fs.rmSync(w.dir, { recursive: true, force: true })
  })
  function start(id) {
    const c = fixture.clients[id]
    live[id]?.handle.stop()
    const a = live[id] = live[id] ? H.restart(w, live[id]) : H.createAgent(w, id, { bag: { ...c.bag, wheat: 0, bread: 0 }, dir: path.join(w.dir, id, 'brain', 'state') })
    const { bot, bag } = a
    Object.assign(process.env, { BOT_SETTLEMENT: H.WORLD, BENCH_PORT: '25560', BENCH_NAME: c.username })
    const statePath = k => path.join(a.folder, k)
    if (!fs.existsSync(statePath('joint-bakery.json'))) fs.writeFileSync(statePath('joint-bakery.json'), JSON.stringify(c.config))
    const scheduler = a.scheduler = new Scheduler({ now: () => w.wall, idleAfterMs: 0 })
    scheduler.on('failed', (_, e) => failures.push(e))
    let day = -1
    const free = { id: 'whimsy', need: () => bot.time.timeOfDay === 3000 && bot.time.day !== day,
      run: async () => { day = bot.time.day }, interests: () => ({ taste: () => ({ axes: { roam: id === 'ozo' ? .9 : .2, tidy: .7 } }), digest: () => ({ lastPick: { kind: 'rest', day } }) }) }
    Object.assign(bot, { username: c.username, registry, health: 20, food: 20, game: { dimension: 'overworld' },
      _memory: { experience: a.memory }, entity: { position: new Vec3(...c.start), eyeHeight: 1.62 },
      _ap: { active: () => true, G: { steps: [free, { id: 'eat', need: () => false }] }, S: { withCtx: (ctx, fn) => fn(), stopMoving() {} } },
      blockAt: position => ({ position, name: position.y === 63 ? 'grass_block' : blocks[position.x - 10] || 'air' }),
      async equip(i) { bot.heldItem = i },
      async placeBlock(b) { blocks[b.position.x - 10] = bot.heldItem.name; bag[bot.heldItem.name]-- },
      async openContainer() { return { containerItems: () => wheat ? [{ name: 'wheat', count: wheat }] : [],
        deposit(i, m, n) { bag.wheat -= n; wheat += n }, withdraw(i, m, n) { bag.wheat += n; wheat -= n }, close() {} } },
      recipesFor: i => Recipe.find(i, null),
      async craft(r) { for (const d of r.delta) { const k = registry.items[d.id].name; bag[k] = (bag[k] || 0) + d.count } }
    })
    f.attach(bot, bag, () => {})
    bot.pathfinder.setMovements = m => { bot.pathfinder.movements = m }
    a.handle = require('../brain/negotiate')({ bot, scheduler, statePath, negotiateOn: true })
    a.handle.start()
    assert.equal(bot._ap.settlement, true)
  }
  start('ozo'); start('smeo')
  const advance = async (tod = 100, day = 0) => {
    w.advance(110)
    for (const a of Object.values(live)) {
      Object.assign(a.bot.time, { timeOfDay: tod, day })
      a.handle._engine.tick()
      a.scheduler.tick()
      await new Promise(resolve => setImmediate(resolve))
    }
    assert.deepEqual(failures, [])
  }
  await advance()
  assert.equal(S.journal(w.boardDir).length, 0)
  S.ready(Object.keys(live).map(id => ({ botDir: path.join(w.dir, id) })))
  const restart = S.restartOnce(w.boardDir, fixture)
  let restarted = 0
  for (let i = 0; i < 110; i++) {
    await advance()
    for (const agent of Object.values(live)) {
      const status = agent.handle.status().bakery
      assert.notEqual(status.state, 'blocked', JSON.stringify([status, blocks, f.walks.slice(-2)]))
      if (status.state === 'growing') for (let j = 0; j < 7; j++) f.advanceGrowth()
    }
    if (restart().length) { start('ozo'); restarted++ }
    if (Object.values(live).every(a => a.handle.status().bakery.state === 'done')) break
  }
  assert.equal(restarted, 1, JSON.stringify(Object.values(live).map(a => [a.bag, a.handle.status().bakery?.state, a.scheduler.history.slice(-4)])))
  assert.equal(live.smeo.bag.bread, 2)
  assert.equal(wheat, 0)
  await advance(3000, 1); await advance(3000, 2)
  const evidence = {}
  for (const [id, a] of Object.entries(live)) {
    const supplier = id === 'ozo'
    const stats = { 'minecraft:custom': { 'minecraft:play_time': 50000, 'minecraft:walk_one_cm': 1000, 'minecraft:open_barrel': supplier ? 4 : 2 },
      'minecraft:used': supplier ? { 'minecraft:wheat_seeds': 9, 'minecraft:glass': 6, 'minecraft:barrel': 1 } : { 'minecraft:crafting_table': 1 },
      'minecraft:crafted': { 'minecraft:oak_planks': 4, ...(supplier ? { 'minecraft:stick': 4 } : { 'minecraft:bread': 2, 'minecraft:oak_pressure_plate': 1 }) } }
    if (supplier) stats['minecraft:mined'] = stats['minecraft:picked_up'] = { 'minecraft:wheat': 6 }
    evidence[id] = { visited: true, inv: a.bag, stats, samples: 4, alive: true, events: fs.readFileSync(path.join(a.folder, 'settlement.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) }
  }
  const site = { barrel: 'minecraft:barrel', table: 'minecraft:crafting_table', barrelItems: [], water: 'minecraft:water',
    chest: 'minecraft:chest', privateItems: [{ id: 'minecraft:iron_ingot', count: 1 }],
    roof: Array(6).fill('minecraft:glass'), crops: Array(3).fill('minecraft:wheat'), soil: Array(3).fill('minecraft:farmland') }
  const sample = t => ({ t, pos: [1, 64, 2], inv: { stone_hoe: 1 } })
  const interventions = S.interventions([], [{ id: 'ozo', event: 'restart-requested', from: 1, pid: 2, why: S.reason, t: 3 }],
    { ozo: [sample(2), sample(6)], smeo: [sample(2), sample(6)] }, 0)
  assert.deepEqual(S.restartOnce(w.boardDir, fixture, interventions)(), [])
  const before = S.observations({ ozo: [{ ...sample(1), pos: [11, 64, 2], hp: 20, deaths: 0 }] })
  const after = S.observations({ ozo: [{ ...sample(2), hp: 20, deaths: 0 }] }, before)
  assert.deepEqual(after.ozo, { visited: [11, 64, 2], alive: true, samples: 2 })
  const data = { fixture, records: S.journal(w.boardDir), board: H.board(w), site, evidence, interventions, resumeCheck: { ok: true }, saved: { ok: true }, clock: { gameTime: 50000 } }
  const failed = () => { const r = score(data); return [...r.shared, ...r.players.ozo.checks, ...r.players.smeo.checks].filter(c => !c.ok).map(c => c.id) }
  // In-process re-registration reuses the same PID. The idempotent board
  // hello cannot stand in for a second client process in field evidence.
  assert.deepEqual(failed(), ['supplier rejoined with bag while baker continued'])
  data.board.writers.ozo.hellos = 2
  assert.deepEqual(failed(), [])
  // The baseline omits unused stat groups. Explicit zeros and unrelated
  // pickups must have the same meaning as the sparse save.
  const transfer = input => score(input).shared.find(c => c.id === 'two measured handoffs leading to bread')
  const zero = structuredClone(data)
  zero.evidence.smeo.stats['minecraft:picked_up'] = { 'minecraft:wheat_seeds': 1 }
  zero.evidence.ozo.stats['minecraft:dropped'] = { 'minecraft:wheat': 0 }
  assert.equal(transfer(zero).ok, true)
  for (const [who, change, reason] of [
    ['ozo', e => { delete e.inv }, 'inventory'],
    ['smeo', e => { e.stats = null }, 'stats'],
    ['ozo', e => { e.inv.wheat = 1 }, 'wheat'],
    ['smeo', e => { e.inv.wheat = null }, 'wheat'],
    ['smeo', e => { delete e.inv.bread }, 'bread'],
    ['ozo', e => { e.stats['minecraft:dropped'] = null }, 'dropped.wheat'],
    ['smeo', e => { e.stats['minecraft:dropped'] = { 'minecraft:wheat': 1 } }, 'dropped.wheat'],
    ['smeo', e => { e.stats['minecraft:mined'] = { 'minecraft:wheat': 1 } }, 'mined.wheat'],
    ['smeo', e => { e.stats['minecraft:picked_up'] = { 'minecraft:wheat': 1 } }, 'picked_up.wheat'],
    ['ozo', e => { e.stats['minecraft:custom']['minecraft:open_barrel'] = '4' }, 'openBarrel']
  ]) {
    const input = structuredClone(data)
    change(input.evidence[who])
    const check = transfer(input)
    assert.equal(check.ok, false, reason)
    assert.ok(check.value.failed.includes(who + '.' + reason), reason)
  }
  assert.equal(transfer({ ...data, records: null }).ok, false)
  assert.equal(transfer({ ...data, site: {} }).ok, false)

  const atStop = require('../tools/offline/lib/board').summarize(w.boardDir)
  const savedResult = { settlement: score(data), campaign: { board: { atStop } } }
  const file = path.join(w.dir, 'result.json')
  const journal = path.join(w.boardDir, 'board.jsonl')
  const originalBoard = fs.readFileSync(journal)
  fs.writeFileSync(file, JSON.stringify(savedResult))
  assert.equal(rescoreHandoff(w.dir).revised.ok, true)
  // Simulate an old pass where the supplier actually retained wheat.
  savedResult.settlement.players.ozo.inv = { ...evidence.ozo.inv, wheat: 6 }
  const bytes = JSON.stringify(savedResult)
  fs.writeFileSync(file, bytes)
  const report = rescoreHandoff(w.dir)
  assert.equal(report.original, true)
  assert.equal(report.revised.ok, false)
  assert.equal(fs.readFileSync(file, 'utf8'), bytes)
  assert.deepEqual(fs.readFileSync(journal), originalBoard)
  savedResult.campaign.board.atStop = { ...atStop, head: 'different' }
  fs.writeFileSync(file, JSON.stringify(savedResult))
  assert.throws(() => rescoreHandoff(w.dir), /mismatched stop journal/)
  data.records.find(r => r.id === 'smeo/' + fixture.id + '.take').body = {}
  site.crops.pop()
  site.barrelItems = [{ id: 'minecraft:wheat' }]
  evidence.smeo.stats['minecraft:crafted']['minecraft:bread'] = 0
  evidence.ozo.stats['minecraft:custom']['minecraft:open_chest'] = 1
  evidence.ozo.events.push({ event: 'turn', tod: 3000 })
  interventions.push({ event: 'restart' })
  assert.deepEqual(failed(), ['ordered shared history', 'replanted irrigated field', 'station, empty barrel and canopy',
    'two measured handoffs leading to bread', 'one planned interruption only', 'private property respected',
    'leisure choices on multiple days and no recorded intrusion', 'two new loaves retained'])
})
