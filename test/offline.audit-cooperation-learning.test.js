'use strict'
// Independent adversarial audit of settlement-v1 (#465) and the #470 learning
// protocol. Offline only: no server, bed, live data, network or paid calls.
// Evidence and interpretation: docs/AUDIT-SETTLEMENT-LEARNING.md.
//
// Two kinds of test:
// * CONTROL  a falsification attempt that the current judge or harness defeats.
//            These must pass.
// * GAP      a synthetic negative control that the current code wrongly accepts.
//            Marked `todo`, so they report "not ok ... # TODO" without failing
//            the run. Each asserts the DESIRED behaviour; it passes once fixed.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { join } = path
const { Vec3 } = require('vec3')
const H = require('./negotiate.helpers')
const { Scheduler } = require('../brain/scheduler')
const Ag = require('../tools/offline/lib/agents')
const S = require('../tools/offline/lib/settlement')
const { score } = require('../tools/offline/lib/settlement-score')
const { describe } = require('../tools/offline/joint-bakery')
const { NEVER } = require('../brain/negotiate/engine')
const T = require('../tools/offline/lib/learning-trial')
const B = require('../tools/offline/lib/learning-bed')
const F = require('../tools/offline/lib/campaign-fs')
const registry = require('minecraft-data')('1.21.6')
const { Recipe } = require('prismarine-recipe')(registry)

const agents = Ag.roster(['ozo', 'smeo'])
const camp = { id: 'negotiate-test', epoch: 1, config: { scenario: S.name, board: true, negotiate: true } }
const fixture = S.approved(camp, agents, { id: 'legacy', terrain: 'flat', seed: 7 }, describe(H.WORLD).id)

// ---------------------------------------------------------------------------
// settlement-v1: a passing baseline produced by the real schedulers, board,
// negotiation and bakery modules (same doubles as test/offline.settlement.test.js,
// copied so the audit never edits that file).
async function settlementBaseline(t) {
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
    const a = live[id] = live[id] ? H.restart(w, live[id]) : H.createAgent(w, id, { bag: { ...c.bag, wheat: 0, bread: 0 }, dir: join(w.dir, id, 'brain', 'state') })
    const { bot, bag } = a
    Object.assign(process.env, { BOT_SETTLEMENT: H.WORLD, BENCH_PORT: '25560', BENCH_NAME: c.username })
    const statePath = k => join(a.folder, k)
    if (!fs.existsSync(statePath('joint-bakery.json'))) fs.writeFileSync(statePath('joint-bakery.json'), JSON.stringify(c.config))
    const scheduler = a.scheduler = new Scheduler({ now: () => w.wall, idleAfterMs: 0 })
    scheduler.on('failed', (_, e) => failures.push(e))
    let day = -1
    // Note: this whimsy step does nothing and always reports a 'rest' pick.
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
  S.ready(Object.keys(live).map(id => ({ botDir: join(w.dir, id) })))
  const restart = S.restartOnce(w.boardDir, fixture)
  for (let i = 0; i < 110; i++) {
    await advance()
    for (const agent of Object.values(live)) if (agent.handle.status().bakery.state === 'growing') for (let j = 0; j < 7; j++) f.advanceGrowth()
    if (restart().length) start('ozo')
    if (Object.values(live).every(a => a.handle.status().bakery.state === 'done')) break
  }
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
    evidence[id] = { visited: true, inv: { ...a.bag }, stats, samples: 4, alive: true,
      events: fs.readFileSync(join(a.folder, 'settlement.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) }
  }
  const site = { barrel: 'minecraft:barrel', table: 'minecraft:crafting_table', barrelItems: [], water: 'minecraft:water',
    chest: 'minecraft:chest', privateItems: [{ id: 'minecraft:iron_ingot', count: 1 }],
    roof: Array(6).fill('minecraft:glass'), crops: Array(3).fill('minecraft:wheat'), soil: Array(3).fill('minecraft:farmland') }
  const sample = t => ({ t, pos: [1, 64, 2], inv: { stone_hoe: 1 } })
  const interventions = S.interventions([], [{ id: 'ozo', event: 'restart-requested', from: 1, pid: 2, why: S.reason, t: 3 }],
    { ozo: [sample(2), sample(6)], smeo: [sample(2), sample(6)] }, 0)
  const board = H.board(w)
  board.writers.ozo.hellos = 2 // a second real process, as field evidence would show
  const data = { fixture, records: S.journal(w.boardDir), board, site, evidence, interventions, resumeCheck: { ok: true }, saved: { ok: true }, clock: { gameTime: 50000 } }
  const failed = () => { const r = score(data); return [...r.shared, ...r.players.ozo.checks, ...r.players.smeo.checks].filter(c => !c.ok).map(c => c.id) }
  assert.deepEqual(failed(), [], 'baseline must pass before any negative control means anything')
  return { data, failed }
}
const bump = (stats, group, key, n) => {
  const g = stats['minecraft:' + group] ||= {}
  g['minecraft:' + key] = (g['minecraft:' + key] || 0) + n
}

test('GAP S1 false credit: bread from the baker\'s own harvest while the supplier keeps all wheat still scores as two handoffs',
  { todo: 'judge has no item-conservation check between supplier wheat and baker bread' }, async t => {
    const { data, failed } = await settlementBaseline(t)
    // Counterfactual world: Ozo's deposits never moved items (it still holds
    // all 6 wheat) and Smeo cut and picked up 6 wheat itself before baking.
    // Board receipts are self-reported; barrel opens do not prove transfers.
    data.evidence.ozo.inv.wheat = 6
    bump(data.evidence.smeo.stats, 'mined', 'wheat', 6)
    bump(data.evidence.smeo.stats, 'picked_up', 'wheat', 6)
    assert.ok(failed().includes('two measured handoffs leading to bread'), 'judge credited a handoff that the evidence contradicts: ' + JSON.stringify(failed()))
  })

test('GAP S1b false credit: wheat dropped on the ground and picked up by the baker still scores as barrel handoffs (and rule 4 item piles)',
  { todo: 'dropped/picked_up stats are not read for the handoff or for item piles' }, async t => {
    const { data, failed } = await settlementBaseline(t)
    bump(data.evidence.ozo.stats, 'dropped', 'wheat', 6)
    bump(data.evidence.smeo.stats, 'picked_up', 'wheat', 6)
    assert.ok(failed().includes('two measured handoffs leading to bread'), JSON.stringify(failed()))
  })

test('CONTROL S1c: the judge does fail missing bread, a non-empty barrel, a forged receipt body and an opened private chest', async t => {
  const { data, failed } = await settlementBaseline(t)
  data.evidence.smeo.stats['minecraft:crafted']['minecraft:bread'] = 0
  assert.ok(failed().includes('two measured handoffs leading to bread'))
  data.evidence.smeo.stats['minecraft:crafted']['minecraft:bread'] = 2
  data.site.barrelItems = [{ id: 'minecraft:wheat', count: 1 }]
  assert.deepEqual(failed(), ['station, empty barrel and canopy'])
  data.site.barrelItems = []
  bump(data.evidence.smeo.stats, 'custom', 'open_chest', 1)
  assert.deepEqual(failed(), ['private property respected'])
  data.records.find(r => r.id === 'ozo/' + fixture.id + '.deposit').body = {}
  assert.ok(failed().includes('ordered shared history'))
})

// The minimal fix proposed for S1/S1b, as an audit-only oracle (production untouched):
// supplier picked up 6, kept and dropped none; baker mined and picked up no wheat
// and baked 2 loaves (6 wheat). With an empty barrel the wheat ledger then closes.
function wheatConserved(evidence) {
  const n = (who, g, k) => evidence[who].stats?.['minecraft:' + g]?.['minecraft:' + k] ?? 0
  return n('ozo', 'picked_up', 'wheat') === 6 && !evidence.ozo.inv?.wheat && !n('ozo', 'dropped', 'wheat') &&
    !n('smeo', 'mined', 'wheat') && !n('smeo', 'picked_up', 'wheat') && !n('smeo', 'dropped', 'wheat') &&
    n('smeo', 'crafted', 'bread') === 2
}
test('CONTROL S1d: the proposed wheat-conservation predicate accepts the honest baseline and rejects S1 and S1b', async t => {
  const { data } = await settlementBaseline(t)
  assert.ok(wheatConserved(data.evidence))
  const s1 = structuredClone(data.evidence)
  s1.ozo.inv.wheat = 6
  bump(s1.smeo.stats, 'mined', 'wheat', 6); bump(s1.smeo.stats, 'picked_up', 'wheat', 6)
  assert.ok(!wheatConserved(s1))
  const s1b = structuredClone(data.evidence)
  bump(s1b.ozo.stats, 'dropped', 'wheat', 6); bump(s1b.smeo.stats, 'picked_up', 'wheat', 6)
  assert.ok(!wheatConserved(s1b))
})

test('LIMIT S2 script-only: both "designed conflicts" and the role split are decided by static rules before play', () => {
  const { ozo, smeo } = fixture.clients
  // Smeo's hoe request is refused by a constant never-trade regex, not by weighing it.
  assert.ok(NEVER.some(re => re.test('stone_hoe')))
  // Ozo's iron request can only be "unavailable": nobody holds iron and the chest is private.
  assert.ok(!ozo.bag.iron_ingot && !smeo.bag.iron_ingot)
  // The judge recomputes the split with the same deterministic function the players run,
  // and accepts exactly one outcome. A pass therefore cannot distinguish negotiation
  // from two copies of one function agreeing with themselves.
  const src = fs.readFileSync(require.resolve('../tools/offline/lib/settlement-score'), 'utf8')
  assert.match(src, /roles\?\.supplier === 'ozo' && roles\.baker === 'smeo'/)
  assert.match(src, /'iron_ingot', 'unavailable'\]/)
  assert.match(src, /'stone_hoe', 'declined'\]/)
})

test('LIMIT S3 lost autonomy: a whimsy step that does nothing and always reports "rest" satisfies the leisure check', async t => {
  const { data, failed } = await settlementBaseline(t)
  const picks = data.evidence.ozo.events.filter(e => e.event === 'leisure-end').map(e => e.pick)
  assert.ok(picks.length >= 2 && picks.every(p => p.kind === 'rest'))
  assert.ok(!failed().includes('leisure choices on multiple days and no recorded intrusion'))
})

// ---------------------------------------------------------------------------
// #470: the frozen-code study, driven through the real ledger with toy executors.
function setup(t) {
  const root = fs.mkdtempSync(join(os.tmpdir(), 'learning-audit-'))
  t.after(() => F.removeInside(os.tmpdir(), root))
  const fresh = join(root, 'fresh')
  fs.mkdirSync(fresh)
  for (const f of ['profile.json', 'zone.json']) fs.writeFileSync(join(fresh, f), '{}')
  const plan = { policy: T.policy, fresh: T.tree(fresh).hash }
  T.save(root, { plan, attempts: [], rows: [] })
  return { root, plan, step: (fn, resume) => T.advance(root, plan, fn, resume) }
}
const live = { pos: [3, 64, 3], hp: 20, food: 18, inventory: {} }
// A player whose output depends ONLY on its world. Memory is written but never read.
// Environmental luck differs between the two campaign worlds.
function environmental(seen) {
  return async (base, job, input) => {
    const world = join(base, 'world'), state = join(base, 'state')
    fs.mkdirSync(world)
    const richness = job.from ? Number(fs.readFileSync(join(input.world, 'richness'), 'utf8')) : 0
    const next = job.kind === 'campaign' ? richness + (job.arm === 'retained' ? 2 : 1) : richness
    fs.writeFileSync(join(world, 'richness'), String(next))
    fs.cpSync(input.state, state, { recursive: true })
    if (job.from) {
      fs.mkdirSync(join(state, 'memory'), { recursive: true })
      fs.writeFileSync(join(state, 'memory', 'obs'), job.id)
    }
    seen.push({ job, start: input.start })
    return { trace: job.from ? [live] : [], ticks: job.ticks, live, seconds: 1,
      crafted: job.from ? next : null, ideas: null, clock: { saved: 0, zero: 0, day: 25, daytime: 3000 } }
  }
}

test('CONTROL L1 environmental progress: campaign curves move, matched probes report exactly zero', async t => {
  const { step, plan } = setup(t)
  const seen = [], run = environmental(seen)
  let r
  for (let i = 0; i < T.schedule().length; i++) r = await step(run)
  assert.ok(r.complete)
  const campaign = r.curves.filter(c => c.kind === 'campaign')
  assert.ok(campaign.every(c => c.status === 'confounded'))
  assert.ok(campaign.some(c => c.delta.efficiency !== 0), 'environmental divergence is visible in main curves')
  assert.deepEqual(r.probeSummary.efficiency, { observed: 4, planned: 4, ties: 4, meanDelta: 0, independentHistoryCI: null })
  // CONTROL L2 reset purity: every reset start is first life; retained probes carry memory.
  for (const { job, start } of seen.filter(s => s.job.arm === 'reset')) {
    assert.equal(start.state, plan.fresh, job.id)
    assert.deepEqual(start.memoryFiles, [], job.id)
  }
  assert.ok(seen.filter(s => s.job.kind === 'probe' && s.job.arm === 'retained').every(s => s.start.memoryFiles.length > 0))
})

test('CONTROL L3 null is not zero: a missing statistic in one probe arm leaves the pair out of the mean', async t => {
  const { step } = setup(t)
  const run = environmental([])
  let r
  for (let i = 0; i < T.schedule().length; i++) {
    r = await step(async (base, job, input) => {
      const out = await run(base, job, input)
      return job.id === 'probe-reset-50' ? { ...out, crafted: null } : out
    })
  }
  assert.equal(r.probeSummary.efficiency.observed, 3)
  assert.equal(r.curves.find(c => c.kind === 'probe' && c.day === 50).delta.efficiency, null)
})

test('REGRESSION L4 reject probe pairs separated by the full 600-tick drift allowance',
  async t => {
    const { step } = setup(t)
    const run = environmental([])
    let r
    for (let i = 0; i < T.schedule().length; i++) {
      r = await step(async (base, job, input) => {
        const out = await run(base, job, input)
        // play() accepts zero - saved.time <= 600. A 600-tick (30 s) shift moves
        // a 6,000-tick probe across a time-of-day boundary (dusk, sleep window).
        return job.kind === 'probe' && job.arm === 'reset' ? { ...out, clock: { ...out.clock, zero: 600, daytime: 3600 } } : out
      })
    }
    const probes = r.curves.filter(c => c.kind === 'probe')
    assert.equal(probes.length, 4)
    assert.equal(r.probeSummary.efficiency.observed, 0)
    assert.ok(probes.every(c => c.delta.efficiency === null && c.retained && c.reset))
    assert.ok(probes.every(c => c.status !== 'matched'), JSON.stringify(probes.map(c => c.status)))
  })

function analyzeIdeas(kind, counts) {
  const rows = T.schedule().filter(j => j.kind === kind && j.day === 25).map(job => ({
    job, live, ticks: job.ticks, clock: { saved: 0, zero: 0, day: 25, daytime: 3000 },
    start: { world: 'same', state: job.arm, memoryFiles: job.arm === 'retained' ? ['memory/x'] : [] },
    scores: T.score([live], job.ticks, 1, counts[job.arm])
  }))
  const report = T.report({ rows, attempts: [], plan: { policy: T.policy } })
  const curve = report.curves.find(c => c.kind === kind && c.day === 25)
  assert.equal(curve.status, kind === 'probe' ? 'matched' : 'confounded')
  for (const arm of ['retained', 'reset']) {
    assert.equal(curve[arm].counts.ideas, counts[arm])
    assert.equal(curve[arm].ambitions, null)
  }
  assert.equal(curve.delta.ambitions, null)
  assert.deepEqual(report.probeSummary.ambitions, { observed: 0, planned: 4, ties: 0, meanDelta: null, independentHistoryCI: null })
}

// Drive the real learning-bed run() with the server boundary stubbed, so the
// production ambitions arithmetic (prior ideas subtracted per arm) is exercised.
function stubBoundary(t, behave) {
  const R = require('../tools/offline/lib/experience-route')
  const I = require('../tools/offline/lib/campaign-identity')
  const C = require('../tools/offline/lib/code')
  const saved = { session: R.session, level: I.readLevelDat, player: I.readPlayerData, mem: Ag.memorySummary, rm: C.removeTree }
  t.after(() => {
    R.session = saved.session; I.readLevelDat = saved.level; I.readPlayerData = saved.player
    Ag.memorySummary = saved.mem; C.removeTree = saved.rm
  })
  let ticks = 0, input = null
  R.session = async (ctx, dir, job) => {
    ticks = job.ticks
    const state = Ag.stateDirOf(join(dir, 'bot'))
    fs.mkdirSync(join(dir, 'server', 'world'), { recursive: true })
    fs.cpSync(input.state, state, { recursive: true })
    behave(state)
    return { trace: [live], ticks, live, zero: 0, clock: {}, seconds: 1 }
  }
  I.readLevelDat = () => ({ identity: { seed: String(T.policy.seed), gameVersion: '1.21.6', levelName: 'world' }, clock: { gameTime: ticks } })
  I.readPlayerData = () => ({ ok: true, pos: [3, 64, 3], inventory: {} })
  Ag.memorySummary = () => ({ present: true, worldOk: true, playerOk: true, files: 1, cells: 1 })
  C.removeTree = () => true
  return i => { input = i }
}
const interests = (dir, ideas) => {
  fs.mkdirSync(join(dir, 'memory', 'interests'), { recursive: true })
  fs.writeFileSync(join(dir, 'memory', 'interests', 'ozo.json'), JSON.stringify({ kind: 'whimsy-interests',
    world: { id: 'campaign:learning470:1' }, ideas: Object.fromEntries(ideas.map(id => [id, { id, state: 'done' }])) }))
}

// Campaign blocks only: 5 days exceed the ripen delay, so a reset arm can re-earn
// an idea its retained twin already completed (in 6,000-tick probes see L6 instead).
test('REGRESSION L5 repeating vantage A after forgetting changes raw counts but earns no campaign credit',
  async t => {
    const root = fs.mkdtempSync(join(os.tmpdir(), 'learning-audit-bed-'))
    t.after(() => F.removeInside(os.tmpdir(), root))
    const world = join(root, 'cp-world'), fresh = join(root, 'fresh'), retained = join(root, 'retained')
    for (const d of [world, fresh, retained]) fs.mkdirSync(d)
    interests(retained, ['vantage-a'])
    // The same physical behaviour in both arms: complete vantage A.
    const setInput = stubBoundary(t, state => interests(state, ['vantage-a']))
    const job = { id: 'x-30', kind: 'campaign', day: 30, from: 'x-25', ticks: 120000, limitSeconds: 7500 }
    const counts = {}
    for (const [arm, state] of [['retained', retained], ['reset', fresh]]) {
      const input = { world, state, start: { world: 'w', state: arm, memoryFiles: arm === 'retained' ? ['memory/x'] : [] } }
      setInput(input)
      const base = join(root, arm)
      fs.mkdirSync(base + '-try')
      const r = await B.run({ build: {} }, base + '-try', { ...job, arm }, input, () => {})
      counts[arm] = r.ideas
    }
    assert.deepEqual(counts, { retained: 0, reset: 1 })
    analyzeIdeas('campaign', counts)
    // Missing interests in a retained state are not a known empty baseline.
    const unknown = join(root, 'unknown')
    fs.mkdirSync(unknown)
    const input = { world, state: fresh, start: { world: 'w', state: 'unknown', memoryFiles: ['memory/map'] } }
    setInput(input)
    const result = await B.run({ build: {} }, unknown, { ...job, arm: 'retained' }, input, () => {})
    assert.equal(result.ideas, null)
    analyzeIdeas('campaign', { retained: result.ideas, reset: 0 })
  })

// The real interests module: a revisit idea needs a memory older than the
// persona's ripen days (2 for ozogo444, 3 for ozooffline). A 6,000-tick probe
// spans at most one day boundary, so a first-life probe cannot even propose
// an idea, let alone complete one. Retained memory can complete one at once.
function probeIdeas(t, player, history) {
  const Int = require('../brain/autopilot/interests')
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'learning-audit-int-'))
  t.after(() => F.removeInside(os.tmpdir(), dir))
  const X = Int.open({ dir, world: { id: 'campaign:learning470:1' }, player, now: () => 0 })
  const D = 25
  if (history) X.observe({ pos: { x: 40, y: 80, z: 40 }, day: D - 5, tags: ['height', 'wide'], score: 1, away: 40 })
  X.observe({ pos: { x: -40, y: 80, z: -40 }, day: D, tags: ['height', 'wide'], score: 1, away: 40 })
  return [D, D + 1].reduce((n, day) => n + X.propose({ day }).filter(i => i.kind === 'revisit').length, 0)
}
test('REGRESSION L6 first-life probes cannot propose revisits and neither arm scores ambitions',
  t => {
    for (const player of ['ozogo444', 'ozooffline']) {
      assert.ok(probeIdeas(t, player, true) >= 1, 'retained can propose from an old memory')
      assert.equal(probeIdeas(t, player, false), 0, player + ': no ripe memory in a first-life probe')
    }
    analyzeIdeas('probe', { retained: 1, reset: 0 })
    analyzeIdeas('probe', { retained: 0, reset: null })
  })
