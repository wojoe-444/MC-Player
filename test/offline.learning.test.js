'use strict'
// No bed, server, network or existing campaign. The executor writes toy files.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const { join } = require('path')
const os = require('os')
const T = require('../tools/offline/lib/learning-trial')
const B = require('../tools/offline/lib/learning-bed')
const { main } = require('../tools/offline/learning')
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
    crafted: job.arm === 'reset' ? 1 : 0, ideas: null }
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
  assert.deepEqual([r.efficiency, r.independence, r.navigation, r.recovery, r.ambitions], [2, 1 / 3, 0.5, 0.5, 0.2])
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
    if (cmd.endsWith('gametime')) return String(clock++)
    return '20'
  } }
  const saved = { ...live, time: 40, inventory: { bread: 1 } }
  const run = () => B.play(rc, { saved }, {}, { from: 'origin', ticks: 1, limitSeconds: 10 }, { check() {} }, () => {})
  await assert.rejects(run())
  assert.ok(!calls.includes('tick unfreeze'))
  saved.inventory = {}
  const result = await run()
  assert.equal(result.ticks, 2)
  assert.equal(result.trace.length, 1)
  assert.ok(!calls.some(c => /^(give|tp|fill|time set)/.test(c)))
})
