'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { main, series } = require('../tools/offline/learning-rehearsal')
const T = require('../tools/offline/lib/learning-trial')
const F = require('../tools/offline/lib/campaign-fs')
const St = require('../tools/offline/lib/store')
const B = require('../tools/offline/lib/learning-bed')
const G = require('../tools/offline/lib/guard')
const R = require('../tools/offline/lib/experience-route')
const worker = require('../tools/offline/lib/experience-guard')
const server = require('../tools/bench/lib/server')

test('dry by default, exact opt-in only, no bed lookup', async t => {
  const lookup = t.mock.method(St, 'defaultDir', () => { throw Error('bed lookup') })
  const plan = await main([])
  assert.deepEqual(plan, await main(['--dry-run']))
  assert.equal(plan.verdict, 'DRY-RUN')
  assert.equal(plan.jobs.length, 9)
  assert.deepEqual(plan.jobs.slice(1).map(j => j.arm), ['retained', 'reset', 'reset', 'retained', 'retained', 'reset', 'reset', 'retained'])
  for (const args of [['init'], ['--play-one'], ['--play-rehearsal', 'learning-abcdef']]) await assert.rejects(main(args), /expected --dry-run/)
  assert.equal(lookup.mock.callCount(), 0)
})

test('synthetic busy lock and refused setup guard leave no workspace', async t => {
  const bed = fs.mkdtempSync(join(tmpdir(), 'fake-bed-'))
  t.after(() => F.removeInside(tmpdir(), bed))
  t.mock.method(St, 'defaultDir', () => bed)
  const release = t.mock.fn()
  const lock = t.mock.method(St, 'lock', () => null)
  t.mock.method(G, 'freeDiskMb', () => Infinity)
  t.mock.method(G, 'listProcesses', () => [])
  const guard = t.mock.method(G, 'preflight', async options => {
    options.list()
    return { ok: false, reason: 'synthetic refusal' }
  })
  t.mock.method(console, 'error', () => {})
  await assert.rejects(main(['--play-rehearsal']), /bed busy/)
  assert.equal(guard.mock.callCount(), 0)
  lock.mock.mockImplementation(() => release)
  await assert.rejects(main(['--play-rehearsal']), /synthetic refusal/)
  assert.equal(release.mock.callCount(), 1)
  assert.deepEqual(fs.readdirSync(bed), [])
})

async function synthetic(change = () => {}) {
  const root = fs.mkdtempSync(join(tmpdir(), 'rehearsal-test-'))
  try {
    const fresh = join(root, 'fresh')
    fs.mkdirSync(fresh)
    const result = await series(root, T.tree(fresh).hash, async (base, job, input, timing) => {
      timing.preflightMs = 1
      timing.scansMs.push(10, 20)
      if (!job.from) {
        fs.mkdirSync(join(base, 'world'))
        fs.mkdirSync(join(base, 'state'))
        return { status: 'completed', clock: { end: 100 } }
      }
      assert.equal(job.ticks, 600)
      assert.equal(input.world, join(root, 'origin', 'world'))
      assert.equal(input.state, job.arm === 'retained' ? join(root, 'origin', 'state') : fresh)
      timing.doneObservedToFreezeMs = 15
      const drift = job.arm === 'retained' ? 10 : 0
      const r = { status: 'completed', ticks: 620, live: { pos: [0, 64, 0], hp: 20, food: 20, inventory: { bread: 1 } },
        clock: { saved: 100, zero: 100 + drift, day: 0, daytime: 1500 + drift, frozen: 720 + drift, end: 720 + drift } }
      if (job.id === '1-retained') change(r, timing, input)
      return r
    })
    assert.equal(fs.existsSync(join(root, 'ledger.json')), false)
    return result
  } finally { F.removeInside(tmpdir(), root) }
}
test('inclusive limits, same origin, real clock gate and live hashes', async () => {
  const report = await synthetic()
  assert.equal(report.verdict, 'GO')
  assert.equal(report.pairs.length, 4)
  assert.equal(report.rows[1].drift, 10)
  assert.equal(report.rows[1].overshoot, 20)
  assert.equal(new Set(report.rows.slice(1).map(r => r.start.world)).size, 1)
  assert.equal(new Set(report.rows.slice(1).map(r => r.liveHash)).size, 1)
})
test('fail closed on drift, overshoot, mismatches and missing observations', async () => {
  for (const change of [
    r => { r.clock.zero++; r.clock.daytime++; r.clock.frozen++; r.clock.end++ },
    r => { r.ticks++; r.clock.frozen++; r.clock.end++ },
    r => { r.clock.daytime++ },
    r => { r.live.hp-- },
    r => { delete r.live },
    r => { delete r.clock },
    r => { delete r.ticks },
    (_, timing) => { timing.scansMs.length = 0 },
    (_, timing) => { timing.doneObservedToFreezeMs = null },
    (_, timing) => { timing.preflightMs = NaN }
  ]) assert.equal((await synthetic(change)).verdict, 'NO-GO', change.toString())
})
test('interruption or damaged origin stops the series and leaves explicit missing rows', async () => {
  for (const change of [
    () => { throw Error('unverified shutdown') },
    r => { r.status = 'suspended' },
    (_, __, input) => fs.writeFileSync(join(input.world, 'changed'), 'x')
  ]) {
    const result = await synthetic(change)
    assert.equal(result.verdict, 'NO-GO')
    assert.ok(result.rows.slice(2).every(r => r.status === 'missing'))
  }
})

test('timing wraps the guard, launcher and verified freeze only on request', async t => {
  const timing = { scansMs: [] }
  t.mock.method(G, 'listProcesses', () => [])
  t.mock.method(G, 'preflight', async o => ({ ok: o.list().length === 0 }))
  t.mock.method(worker, 'scan', async () => ({ up: true }))
  t.mock.method(server, 'start', async o => { o.onDone() })
  t.mock.method(R, 'session', async (ctx, dir, job, options) => {
    if (!ctx.timed) {
      assert.equal(options.launch, undefined)
      assert.equal(options.worldUp, undefined)
      assert.equal(options.preflight, undefined)
      assert.equal(options.onConnect, B.freezeResume)
    } else {
      assert.ok((await options.preflight({})).ok)
      assert.ok((await options.worldUp({})).up)
      await options.launch({})
      await options.onConnect({}, {})
      await assert.rejects(options.onConnect({ cmd: async () => 'error' }, { saved: {} }), /could not freeze/)
      assert.equal(timing.doneObservedToFreezeMs, undefined)
      await options.onConnect({ cmd: async c => { assert.equal(c, 'tick freeze'); return 'frozen' } }, { saved: {} })
    }
    throw Error('synthetic stop')
  })
  for (const timed of [false, true]) {
    await assert.rejects(B.run({ timed }, 'unused', {}, { start: { memoryFiles: [] } }, () => {}, timed ? timing : undefined), /synthetic stop/)
  }
  assert.equal(timing.scansMs.length, 1)
  assert.ok([timing.preflightMs, timing.doneObservedToFreezeMs, ...timing.scansMs].every(Number.isFinite))
})
