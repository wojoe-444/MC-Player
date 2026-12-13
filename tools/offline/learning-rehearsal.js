'use strict'
// Stage 1 only. No study ID, ledger, stage adoption or retry path.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join } = require('node:path')
const T = require('./lib/learning-trial')
const K = require('./lib/experience-fork')
const F = require('./lib/campaign-fs')
const G = require('./lib/guard')
const St = require('./lib/store')
const B = require('./lib/learning-bed')
const { freeze } = require('./learning')

function jobs() {
  const [origin] = T.schedule()
  const list = [origin]
  for (let pair = 1; pair <= 4; pair++) {
    for (const arm of pair % 2 ? ['retained', 'reset'] : ['reset', 'retained']) {
      list.push({ id: pair + '-' + arm, kind: 'rehearsal', pair, arm, from: 'origin',
        seed: 471000 + pair, ticks: 600, limitSeconds: 180 })
    }
  }
  return list
}
const duration = n => Number.isFinite(n) && n >= 0
const tick = n => Number.isSafeInteger(n) && n >= 0
function point(p) {
  return Array.isArray(p?.pos) && p.pos.length === 3 && [...p.pos].every(Number.isFinite) &&
    duration(p.hp) && tick(p.food)
}
const kit = new Map(require('./scenarios').scenarios.find(s => s.name === 'settled-base').items)
function evidence(row, result, saved) {
  const { job, timing, issues } = row
  const { clock, live, ticks, status, trace } = result
  row.status = ['completed', 'suspended'].includes(status) ? status : 'failed'
  if (clock && [clock.zero, clock.day, clock.daytime, clock.frozen, clock.end].every(tick) &&
      clock.daytime < 24000 && (job.from ? tick(clock.saved) : clock.saved === null)) {
    const { saved, zero, day, daytime, frozen, end } = clock
    row.clock = { saved, zero, day, daytime, frozen, end }
  } else issues.push('missing clock')
  row.ticks = tick(ticks) ? ticks : null
  if (point(live) && live.inventory && typeof live.inventory === 'object' && !Array.isArray(live.inventory) &&
      Object.keys(live.inventory).length === kit.size &&
      Object.entries(live.inventory).every(([id, count]) => kit.has(id) && kit.get(id) === count)) {
    const { pos, hp, food, inventory } = live
    row.live = { pos, hp, food, inventory }
    if (job.from) row.liveHash = K.sha(JSON.stringify(row.live))
  } else issues.push('missing live record')
  if (job.from && (!Array.isArray(trace) || !trace.length || ![...trace].every((p, i) =>
    point(p) && tick(p.ticks) && p.ticks >= (trace[i - 1]?.ticks ?? 0) && p.ticks <= ticks) ||
    trace.at(-1).ticks < job.ticks)) issues.push('missing active sample')
  if (timing.diagnostic.failure) issues.push('recorded failure')
  if (status !== 'completed') issues.push('session did not complete')
  if (!duration(timing.preflightMs) || !timing.scansMs.length || ![...timing.scansMs].every(duration)) issues.push('missing guard timing')
  if (!Number.isSafeInteger(clock?.end) || clock.end < 0) issues.push('missing saved end')
  if (!job.from) {
    if (ticks !== 0 || clock?.zero !== clock?.frozen || clock?.end < clock?.frozen) issues.push('invalid origin')
    return
  }
  if (!duration(timing.doneObservedToFreezeMs)) issues.push('missing Done observation to freeze timing')
  row.drift = Number.isSafeInteger(clock?.zero) && Number.isSafeInteger(clock.saved) ? clock.zero - clock.saved : null
  row.overshoot = Number.isSafeInteger(ticks) ? ticks - job.ticks : null
  if (clock?.saved !== saved || row.drift == null || row.drift < 0 || row.drift > 10) issues.push('invalid start or drift exceeds 10')
  if (row.overshoot == null || row.overshoot < 0 || row.overshoot > 20 ||
      clock?.frozen !== clock?.zero + ticks || clock?.end < clock?.frozen) issues.push('invalid finish or overshoot exceeds 20')
}

async function series(root, freshHash, execute) {
  const rows = jobs().map(job => ({ job, status: 'missing', issues: [], liveHash: null,
    timing: { diagnostic: { phase: 'source' }, preflightMs: null, scansMs: [], doneObservedToFreezeMs: null } }))
  const fresh = join(root, 'fresh'), origin = join(root, 'origin')
  let world, retained
  function source(job) {
    const baseline = T.tree(fresh)
    assert.equal(baseline.hash, freshHash, 'fresh state drift')
    const state = job.arm === 'retained' ? join(origin, 'state') : fresh
    const t = state === fresh ? baseline : T.tree(state)
    if (job.from) {
      assert.equal(T.tree(world).hash, rows[0].worldHash, 'origin world drift')
      assert.equal(T.tree(join(origin, 'state')).hash, retained, 'origin state drift')
    }
    return { world, state, start: { world: rows[0].worldHash ?? null, state: t.hash,
      memoryFiles: K.learned(t, baseline).files.filter(f => f.startsWith('memory/')) } }
  }
  for (const row of rows) {
    const { job } = row
    try {
      const base = join(root, job.id)
      fs.mkdirSync(base)
      const input = source(job)
      row.start = { world: input.start.world, state: input.start.state, memoryFileCount: input.start.memoryFiles.length }
      const result = await execute(base, job, input, row.timing)
      row.timing.diagnostic.phase = 'evidence'
      evidence(row, result, rows[0].clock?.end)
      assert.deepEqual(source(job).start, input.start)
      if (row.status !== 'completed') break
      if (!job.from) {
        if (row.issues.length) break
        world = join(origin, 'world')
        row.worldHash = T.tree(world).hash
        retained = T.tree(join(origin, 'state')).hash
      }
    } catch {
      row.status = 'failed'
      const d = row.timing.diagnostic
      d.failure ||= 'session'
      row.issues.push('session failed')
      break
    }
  }
  const pairs = []
  for (let pair = 1; pair <= 4; pair++) {
    const [a, b] = rows.filter(r => r.job.pair === pair)
    const complete = [a, b].every(r => r.status === 'completed' && !r.issues.length)
    const clocksMatch = complete && T.clocksMatch(a.clock, b.clock)
    const liveMatch = complete && !!a.liveHash && a.liveHash === b.liveHash
    pairs.push({ pair, clocksMatch, liveMatch })
  }
  const pass = rows.every(r => r.status === 'completed' && !r.issues.length) && pairs.every(p => p.clocksMatch && p.liveMatch)
  return { verdict: pass ? 'GO' : 'NO-GO', rows, pairs }
}

function resourceGuard(root, record) {
  const stop = join(root, 'STOP')
  let last = 0
  function disk(dir) {
    if (record.refusal) throw Error('guard refused')
    const requiredMiB = Math.max(T.policy.reserveMB, G.MIN_DISK_MB)
    let free
    try { free = G.freeDiskMb(dir) } catch { free = null }
    record.disk = { freeMiB: tick(free) ? free : null, requiredMiB }
    if (!duration(requiredMiB) || !tick(free) || free < requiredMiB) {
      record.refusal = 'disk'
      throw Error('disk reserve')
    }
    return free
  }
  function check(force = false) {
    assert.ok(!fs.existsSync(stop), 'operator stop')
    if (force || Date.now() - last > 30000) {
      disk(root)
      const bytes = F.dirBytes(root)
      record.workspace = { bytes: tick(bytes) ? bytes : null, maxBytes: T.policy.maxBytes }
      if (!tick(bytes) || bytes >= T.policy.maxBytes) {
        record.refusal = 'workspace'
        throw Error('workspace cap')
      }
      last = Date.now()
    }
  }
  return { check, disk }
}

async function main(args) {
  if (!args.length || (args.length === 1 && args[0] === '--dry-run')) return { verdict: 'DRY-RUN', jobs: jobs() }
  assert.deepEqual(args, ['--play-rehearsal'], 'expected --dry-run or --play-rehearsal')
  assert.equal(typeof T.clocksMatch, 'function', 'learning-trial must export clocksMatch')
  const bedDir = fs.realpathSync(St.defaultDir({}))
  assert.ok(!F.isLivePath(bedDir))
  const release = St.lock(bedDir)
  assert.ok(release, 'bed busy')
  const resources = {}
  const report = { verdict: 'NO-GO', resources }
  try {
    const root = fs.mkdtempSync(join(bedDir, 'rehearsal-'))
    assert.ok(fs.lstatSync(root).isDirectory() && F.isInside(bedDir, fs.realpathSync(root)))
    try {
      const stop = join(root, 'STOP')
      console.error('To stop, create ' + stop)
      const { check, disk } = resourceGuard(root, resources)
      check(true)
      const setup = {}
      const guard = await B.timedPreflight({ bedDir, disk }, setup)
      const setupScanMs = report.setupScanMs = setup.preflightMs
      assert.ok(guard.ok && duration(setupScanMs), guard.reason || 'missing setup scan')
      const ctx = { bedDir, modules: fs.realpathSync(process.env.NODE_PATH), jar: join(bedDir, 'server.jar'),
        java: require('./lib/setup').findJava() }
      assert.ok(ctx.java && fs.existsSync(ctx.jar) && !F.isLivePath(ctx.modules), 'offline setup required')
      const plan = freeze(root, ctx, undefined, true)
      ctx.build = plan.versions[0]
      const result = await series(root, plan.fresh, async (base, job, input, timing) => {
        timing.diagnostic.phase = 'resources'
        check(true)
        const r = await B.run(ctx, base, job, input, check, timing, disk)
        check(true)
        assert.deepEqual(freeze(root, ctx, undefined, false), plan, 'frozen inputs changed')
        return r
      })
      Object.assign(report, { head: plan.head, ...result })
    } finally {
      report.cleaned = F.removeInside(bedDir, root)
      if (!report.cleaned) report.verdict = 'NO-GO'
    }
  } catch {
    report.verdict = 'NO-GO'
    report.error = resources.refusal || (report.rows ? 'cleanup' : 'setup')
  } finally {
    try { release() } catch { report.verdict = 'NO-GO'; report.error = 'unlock' }
  }
  return report
}
if (require.main === module) main(process.argv.slice(2)).then(result => {
  console.log(JSON.stringify(result, null, 2))
  if (result.verdict === 'NO-GO') process.exitCode = 1
}, () => {
  console.error(JSON.stringify({ verdict: 'NO-GO', error: 'startup' }))
  process.exitCode = 1
})
module.exports = { main, series, resourceGuard }
