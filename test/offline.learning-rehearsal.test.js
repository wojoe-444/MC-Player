'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { main, series, resourceGuard } = require('../tools/offline/learning-rehearsal')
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
  t.mock.method(G, 'freeDiskMb', () => 90000)
  t.mock.method(G, 'listProcesses', () => [])
  const guard = t.mock.method(G, 'preflight', async options => {
    options.list()
    return { ok: false, reason: 'synthetic refusal' }
  })
  t.mock.method(console, 'error', () => {})
  await assert.rejects(main(['--play-rehearsal']), /bed busy/)
  assert.equal(guard.mock.callCount(), 0)
  lock.mock.mockImplementation(() => release)
  const report = await main(['--play-rehearsal'])
  assert.equal(report.verdict, 'NO-GO')
  assert.equal(report.error, 'setup')
  assert.doesNotMatch(JSON.stringify(report), /synthetic refusal/)
  assert.equal(release.mock.callCount(), 1)
  const requiredMiB = Math.max(T.policy.reserveMB, G.MIN_DISK_MB)
  for (const freeMiB of [requiredMiB - 1, null, Infinity]) {
    G.freeDiskMb.mock.mockImplementation(() => freeMiB)
    const r = await main(['--play-rehearsal'])
    assert.equal(r.verdict, 'NO-GO')
    assert.equal(r.cleaned, true)
    assert.equal(r.resources.refusal, 'disk')
    assert.deepEqual(r.resources.disk, { requiredMiB, freeMiB: Number.isFinite(freeMiB) ? freeMiB : null })
  }
  assert.equal(release.mock.callCount(), 4)
  assert.deepEqual(fs.readdirSync(bed), [])
})

const kit = Object.fromEntries(require('../tools/offline/scenarios').scenarios.find(s => s.name === 'settled-base').items)
async function synthetic(change = () => {}, originChange = () => {}) {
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
        const r = { status: 'completed', ticks: 0, live: { pos: [0, 64, 0], hp: 20, food: 20, inventory: { ...kit } },
          clock: { saved: null, zero: 100, day: 0, daytime: 1500, frozen: 100, end: 100 } }
        originChange(r)
        return r
      }
      assert.equal(job.ticks, 600)
      assert.equal(input.world, join(root, 'origin', 'world'))
      assert.equal(input.state, job.arm === 'retained' ? join(root, 'origin', 'state') : fresh)
      timing.doneObservedToFreezeMs = 15
      const drift = job.arm === 'retained' ? 10 : 0
      const r = { status: 'completed', ticks: 620, live: { pos: [0, 64, 0], hp: 20, food: 20, inventory: { ...kit } },
        clock: { saved: 100, zero: 100 + drift, day: 0, daytime: 1500 + drift, frozen: 720 + drift, end: 720 + drift } }
      r.trace = [{ ticks: 600, pos: [0, 64, 1], hp: 20, food: 20 }]
      if (job.id === '1-retained') await change(r, timing, input, base, job)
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
    r => { delete r.trace },
    r => { delete r.trace[0].hp },
    r => { r.trace[0].ticks = 599 },
    r => { delete r.clock.end },
    r => { r.live.inventory = { SECRET: 1 } },
    r => { delete r.live.inventory.bread },
    (_, timing) => { timing.diagnostic.failure = 'guard' },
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

test('partial origin and thrown private details cannot produce comparable evidence', async () => {
  for (const change of [r => { delete r.live }, r => { delete r.clock.zero }, r => { delete r.ticks }]) {
    const report = await synthetic(undefined, change)
    assert.equal(report.verdict, 'NO-GO')
    assert.ok(report.rows.slice(1).every(r => r.status === 'missing'))
  }
  const report = await synthetic(() => { throw Error('SECRET ' + tmpdir()) })
  assert.doesNotMatch(JSON.stringify(report), /SECRET/)
})

test('same Health command at startup and during play preserves only pre-cleanup evidence', async () => {
  for (const attempt of [1, 3]) {
    let basePath
    const report = await synthetic(async (_, timing, input, base, job) => {
      basePath = base
      fs.mkdirSync(join(base, 'server/logs'), { recursive: true })
      fs.writeFileSync(join(base, 'ozo.log'), 'SECRET'.repeat(10000) + '\nKICKED SECRET')
      fs.writeFileSync(join(base, 'server/logs/latest.log'),
        "OzoOffline lost connection: SECRET\nCan't keep up! Is the server overloaded? Running 4000ms or 80 ticks behind")
      const child = { exitCode: null }
      let health = 0, time = 100
      const rc = { async cmd(c) {
        if (c === 'list') return 'OzoOffline'
        if (c.includes('execute if')) return 'Test passed'
        if (c.endsWith(' Inventory')) return '[]'
        if (c.endsWith(' Pos')) return '[3d,64d,3d]'
        if (c.endsWith(' deaths')) return 'OzoOffline has 0 [deaths]'
        if (c.endsWith('gametime')) { time += 250; return 'The time is ' + time }
        if (c.endsWith(' Health') && ++health === attempt) {
          child.exitCode = 1
          return 'No entity was found SECRET ' + base
        }
        return c.endsWith(' Health') ? 'OzoOffline has the following entity data: 20.0f' : '20'
      } }
      const saved = { time: 100, inventory: {}, pos: [3, 64, 3] }
      try {
        await B.play(rc, { bot: join(base, 'bot'), saved }, {}, job, { check() {}, bot: { child } },
          () => {}, timing.diagnostic)
      } finally { child.exitCode = 99 }
    })
    assert.equal(fs.existsSync(basePath), false)
    const row = report.rows[1], d = row.timing.diagnostic
    assert.equal(report.verdict, 'NO-GO')
    assert.equal(row.status, 'failed')
    assert.equal(row.liveHash, null)
    assert.ok(report.rows.slice(2).every(r => r.status === 'missing'))
    assert.ok(report.pairs.every(p => !p.clocksMatch && !p.liveMatch))
    assert.equal(d.phase, attempt === 1 ? 'startup' : 'play')
    assert.equal(d.command, 'Health')
    assert.equal(d.failure, 'entity-unavailable')
    assert.equal(d.clock.saved, 100)
    assert.equal(d.clock.last, attempt === 1 ? undefined : 850)
    assert.equal(d.clock.activeTicks, attempt === 1 ? undefined : 500)
    assert.equal(d.samples, attempt - 1)
    assert.equal(d.lastSample?.ticks, attempt === 1 ? undefined : 250)
    assert.equal(d.client.exitCode, 1)
    assert.ok(d.clientEnded && d.serverDisconnect)
    assert.deepEqual(d.lag, { ms: 4000, ticks: 80 })
    assert.doesNotMatch(JSON.stringify(report), /SECRET|OzoOffline|rehearsal-test-|KICKED/)
    assert.ok(JSON.stringify(d).length < 600)
  }
})

test('a later disk refusal survives cleanup and cannot be replaced by a recovery reading', async t => {
  const requiredMiB = Math.max(T.policy.reserveMB, G.MIN_DISK_MB)
  const record = {}
  let free = requiredMiB
  t.mock.method(G, 'freeDiskMb', () => free)
  const report = await synthetic(async (_, timing, input, base) => {
    const guard = resourceGuard(base, record)
    guard.check(true)
    free--
    assert.throws(() => guard.disk(base), /disk reserve/)
    free += 100
    guard.check(true)
  })
  assert.equal(report.verdict, 'NO-GO')
  assert.equal(report.rows[1].status, 'failed')
  assert.equal(record.refusal, 'disk')
  assert.deepEqual(record.disk, { freeMiB: requiredMiB - 1, requiredMiB })
})

test('command faults stay categorical even when the exception contains private data', async () => {
  for (const [reply, category] of [['', 'empty'], ['Invalid SECRET', 'rejected'],
    ['SECRET 20', 'malformed'], [Error('rcon timeout: SECRET'), 'timeout'], [Error('SECRET'), 'transport']]) {
    const report = await synthetic(async (_, timing, input, base, job) => {
      const rc = { async cmd(c) {
        if (c === 'list') return 'OzoOffline'
        if (c.includes('execute if')) return 'Test passed'
        if (c.endsWith(' Inventory')) return '[]'
        if (c.endsWith(' Pos')) return '[0d,64d,0d]'
        if (c.endsWith(' Health')) {
          if (reply instanceof Error) throw reply
          return reply
        }
        return 'frozen'
      } }
      await B.play(rc, { saved: { time: 100 } }, {}, job, { check() {} }, () => {}, timing.diagnostic)
    })
    assert.equal(report.verdict, 'NO-GO')
    assert.equal(report.rows[1].timing.diagnostic.failure, category)
    assert.doesNotMatch(JSON.stringify(report), /SECRET/)
  }
})
