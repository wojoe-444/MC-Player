'use strict'
// No bed, server, network or existing campaign. The executor writes toy files.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const { join } = require('path')
const os = require('os')
const T = require('../tools/offline/lib/learning-trial')
const B = require('../tools/offline/lib/learning-bed')
const { main, frozenReport } = require('../tools/offline/learning')
const F = require('../tools/offline/lib/campaign-fs')

function setup(t) {
  const root = fs.mkdtempSync(join(os.tmpdir(), 'learning-test-'))
  t.after(() => F.removeInside(os.tmpdir(), root))
  const fresh = join(root, 'fresh')
  fs.mkdirSync(fresh)
  for (const f of ['profile.json', 'zone.json']) fs.writeFileSync(join(fresh, f), '{}')
  const plan = { policy: T.policy, fresh: T.tree(fresh).hash }
  T.save(root, { plan, attempts: [], rows: [] })
  return { root, plan, step: (fn = fake, resume) => T.advance(root, plan, fn, resume) }
}
test('report requires a clean frozen evaluator and leaves the ledger untouched', t => {
  const { root, plan } = setup(t)
  plan.head = 'a'.repeat(40)
  T.save(root, { plan, attempts: [], rows: [] })
  const before = fs.readFileSync(join(root, 'ledger.json'))
  assert.throws(() => frozenReport(root, () => 'b'.repeat(40)), /original frozen checkout/)
  assert.throws(() => frozenReport(root, () => { throw Error('dirty') }), /dirty/)
  const probe = frozenReport(root, () => plan.head).curves.find(c => c.kind === 'probe')
  assert.deepEqual(probe.opportunity, { retained: null, reset: null })
  assert.equal(probe.idle, null)
  assert.deepEqual(fs.readFileSync(join(root, 'ledger.json')), before)
})
test('shared clock gate includes 20 ticks but excludes phase crossings', () => {
  const clock = (t, drift) => ({ saved: 100, zero: 100 + drift, day: 25, daytime: t + drift })
  assert.ok(T.clocksMatch(clock(3100, 0), clock(3100, 20)))
  assert.equal(T.clocksMatch(clock(3100, 0), clock(3100, 21)), false)
  assert.equal(T.clocksMatch(clock(1799, 0), clock(1799, 1)), false)
  assert.equal(T.clocksMatch(clock(5499, 0), clock(5499, 1)), false)
})
const live = { pos: [3, 64, 3], hp: 20, food: 18, inventory: {} }
async function fake(base, job, input) {
  const world = join(base, 'world'), state = join(base, 'state')
  fs.mkdirSync(world)
  if (job.from) assert.equal(fs.readFileSync(join(input.world, 'bag'), 'utf8'), job.from)
  fs.writeFileSync(join(world, 'bag'), job.id)
  fs.cpSync(input.state, state, { recursive: true })
  const memory = join(state, 'memory', 'obs')
  if (job.arm === 'reset' || !job.from || job.from === 'origin') assert.ok(!fs.existsSync(memory))
  else assert.equal(fs.readFileSync(memory, 'utf8'), job.from)
  if (job.from) {
    fs.mkdirSync(join(state, 'memory'), { recursive: true })
    fs.writeFileSync(memory, job.id)
  }
  return { trace: job.from ? [live] : [], ticks: job.ticks + (job.from ? 3 : 0), live, seconds: 5,
    crafted: job.arm === 'reset' ? 1 : 0, ideas: null, clock: { saved: 40, zero: 40, day: 2, daytime: 1500 } }
}
test('full synthetic ledger preserves both histories, probes never train, overshoot is charged once', async t => {
  const { step, root } = setup(t)
  let r
  for (const j of T.schedule()) r = await step()
  assert.ok(r.complete)
  assert.deepEqual(r.activeTicks, { retained: 2400003, reset: 2400003 })
  assert.equal(r.attempts.length, 49)
  assert.equal(r.curves.length, 24)
  assert.deepEqual(r.curves.filter(c => c.status === 'matched').map(c => c.day), [25, 50, 75, 100])
  for (const c of r.curves) {
    if (c.kind === 'campaign') assert.equal(c.status, 'confounded')
    assert.ok(c.delta.efficiency < 0)
    assert.equal(c.delta.independence, 0)
    for (const k of ['recovery', 'navigation', 'ambitions']) assert.equal(c.delta[k], null)
  }
  const s = T.load(root)
  s.rows.find(r => r.job.id === 'probe-reset-25').live.food--
  assert.equal(T.report(s).curves.find(c => c.kind === 'probe').status, 'confounded')
  assert.ok((await step(assert.fail)).complete)
})
test('probe matching tolerates small jitter only within the same daylight phases', () => {
  const jobs = T.schedule().filter(j => j.kind === 'probe' && j.day === 25)
  function check(daytime, jitter, expected, overrides = {}) {
    const rows = jobs.map((job, i) => ({
      job, live, ticks: job.ticks, scores: T.score([live], job.ticks, i, null),
      start: { world: 'same', state: job.arm, memoryFiles: i ? [] : ['memory/map'] },
      clock: { saved: 40000, zero: 40000 + i * jitter, day: 25, daytime: daytime + i * jitter, ...(i ? overrides : {}) }
    }))
    const r = T.report({ plan: { policy: T.policy }, attempts: [], rows })
    const c = r.curves.find(c => c.kind === 'probe')
    assert.equal(c.status, expected ? 'matched' : 'confounded', JSON.stringify(rows.map(row => row.clock)))
    assert.equal(c.delta.efficiency, expected ? -4 : null)
    assert.equal(r.probeSummary.efficiency.observed, expected ? 1 : 0)
    assert.equal(r.probeSummary.efficiency.meanDelta, expected ? -4 : null)
  }
  check(3200, 20, true)
  check(3200, 21, false)
  for (const boundary of [2000, 9001, 11500, 12000, 12542, 12700, 13000, 22000, 23000, 23301, 23460]) {
    check(boundary - 1, 1, false)
  }
  check(6541, 1, false) // nominal endpoint straddles sleep onset
  check(17999, 1, false) // nominal endpoint straddles the day rollover
  check(23999, 1, false, { day: 26, daytime: 0 })
  for (const overrides of [{ zero: undefined }, { zero: null }, { zero: 40001.5 }, { saved: 39999 },
    { day: 26 }, { daytime: undefined }, { daytime: 3202 }, { daytime: 24000 }]) check(3200, 1, false, overrides)
})
test('v1 evidence cannot be resumed under v2', async t => {
  const { root, plan, step } = setup(t)
  const policy = { ...plan.policy, scenario: 'settled-base-learning-v1' }
  delete policy.probeJitter
  T.save(root, { plan: { ...plan, policy }, attempts: [], rows: [] })
  const ledger = join(root, 'ledger.json'), original = fs.readFileSync(ledger)
  await assert.rejects(step(assert.fail), /settled-base-learning-v1/)
  assert.deepEqual(fs.readFileSync(ledger), original)
})
test('guard suspension and hard interruption replay from the last sealed world only', async t => {
  const { root, step } = setup(t)
  await step()
  await assert.rejects(step(async (...args) => { await fake(...args); throw Error('guard trip') }), /guard trip/)
  await assert.rejects(step(), /suspended/)
  const s = T.load(root)
  assert.equal(s.rows.length, 1)
  assert.equal(s.attempts[1].status, 'suspended')
  const script = `
    const T = require(process.argv[1]), root = process.argv[2]
    T.advance(root, T.load(root).plan, base => {
      require('fs').mkdirSync(require('path').join(base, 'world'))
      process.exit(73)
    }, true)
  `
  const child = require('child_process').spawnSync(process.execPath, ['-e', script,
    require.resolve('../tools/offline/lib/learning-trial'), root], { windowsHide: true, timeout: 10000 })
  assert.equal(child.status, 73)
  assert.equal(T.load(root).attempts[2].status, 'running')
  await assert.rejects(step(), /suspended/)
  const r = await step(fake, true)
  assert.equal(r.attempts[2].status, 'interrupted')
  assert.equal(r.evidence[1].dir, 'try-4')
  assert.equal(r.next.id, 'reset-5')
  assert.equal(r.curves[0].status, 'missing')
  assert.equal(r.curves[0].delta.efficiency, null)
})
test('tampered world, reset seed, ledger and freeze are refused before execution', async t => {
  const { root, plan, step } = setup(t)
  await step()
  await assert.rejects(T.advance(root, { ...plan, commit: 'changed' }, assert.fail), /freeze drift/)
  fs.writeFileSync(join(root, 'try-1/world/bag'), 'forged')
  await assert.rejects(step(assert.fail), /checkpoint damaged/)
  fs.writeFileSync(join(root, 'fresh', 'leak'), 'trained')
  await assert.rejects(step(assert.fail), /first-life drift/)
  fs.appendFileSync(join(root, 'ledger.json'), '!')
  assert.throws(() => T.load(root), /ledger damaged/)
})
test('invalid duration, profile writes, death and retries cannot count as progress', async t => {
  const { step, root } = setup(t)
  await assert.rejects(step(async (...args) => ({ ...await fake(...args), ticks: -1 })), /invalid active ticks/)
  await assert.rejects(step(async (...args) => {
    const result = await fake(...args)
    fs.writeFileSync(join(args[0], 'state/profile.json'), 'edited')
    return result
  }, true), /configuration drift/)
  await assert.rejects(step(() => { throw Object.assign(Error('death'), { terminal: true }) }, true), /death/)
  await assert.rejects(step(fake, true), /terminal/)
  assert.equal(T.load(root).rows.length, 0)
})
test('metrics use opportunities and observed increments', () => {
  const away = { pos: [30, 64, 3], hp: 9, food: 10 }
  const r = T.score([away, live, away], 120000, 10, 1)
  assert.deepEqual([r.efficiency, r.independence, r.navigation, r.recovery, r.ambitions], [2, 1 / 3, 0.5, 0.5, null])
  assert.equal(r.counts.ideas, 1)
})
test('operator gates and child environment fail closed', async t => {
  const { root } = setup(t)
  await assert.rejects(main(['step', 'learning-123456']))
  await assert.rejects(main(['resume', '../live', '--play-one']))
  await assert.rejects(main(['init', 'HEAD']))
  const env = B.environment(root, 470005)
  assert.equal(env.BENCH_NAME, 'OzoOffline')
  assert.equal(env.BOT_WORLD_ID, 'campaign:learning470:1')
  assert.equal(env.OFFLINE_BOT_RANDOM_SEED, '470005')
  assert.equal(env.BOT_BRIEF, '0')
  assert.ok(!env.NODE_OPTIONS && !env.NODE_PATH && !env.PENDING_CMD)
})
test('fake RCON exercises actual tick sampling and refuses divergent playerdata before unfreeze', async () => {
  const calls = []
  let clock = 40
  const rc = { cmd: async cmd => {
    calls.push(cmd)
    if (cmd === 'list') return 'OzoOffline'
    if (cmd.includes('execute if')) return 'Test passed'
    if (cmd.endsWith(' Inventory')) return '[]'
    if (cmd.endsWith(' Pos')) return '[3.0d, 64.0d, 3.0d]'
    if (cmd.endsWith(' deaths')) return 'OzoOffline has 0 [deaths]'
    if (cmd === 'time query day') return '2'
    if (cmd === 'time query daytime') return '1500'
    if (cmd.endsWith('gametime')) return String(clock++)
    return '20'
  } }
  const saved = { ...live, time: 40, inventory: { bread: 1 } }
  const run = () => B.play(rc, { saved }, {}, { from: 'origin', ticks: 1, limitSeconds: 10 }, { check() {} }, () => {})
  await assert.rejects(run())
  assert.ok(!calls.includes('tick unfreeze'))
  saved.inventory = {}
  const result = await run()
  assert.deepEqual(result.clock, { saved: 40, zero: 40, day: 2, daytime: 1500, frozen: 42 })
  assert.equal(result.ticks, 2)
  assert.equal(result.trace.length, 1)
  assert.ok(!calls.some(c => /^(give|tp|fill|time set)/.test(c)))
})
