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
function evidence(row, result, saved) {
  const { job, timing, issues } = row
  const { clock, live, ticks, status } = result
  Object.assign(row, { status, clock: clock ?? null, live: live ?? null, ticks: ticks ?? null })
  if (status !== 'completed') issues.push('session did not complete')
  if (!duration(timing.preflightMs) || !timing.scansMs.length || !timing.scansMs.every(duration)) issues.push('missing guard timing')
  if (!Number.isSafeInteger(clock?.end) || clock.end < 0) issues.push('missing saved end')
  if (!job.from) return
  if (!duration(timing.doneObservedToFreezeMs)) issues.push('missing Done observation to freeze timing')
  if (live?.pos?.length === 3 && Array.isArray(live.pos) && live.pos.every(Number.isFinite) &&
      Number.isFinite(live.hp) && Number.isFinite(live.food) && live.inventory && typeof live.inventory === 'object' &&
      !Array.isArray(live.inventory)) row.liveHash = K.sha(JSON.stringify(live))
  else issues.push('missing live record')
  row.drift = Number.isSafeInteger(clock?.zero) && Number.isSafeInteger(clock.saved) ? clock.zero - clock.saved : null
  row.overshoot = Number.isSafeInteger(ticks) ? ticks - job.ticks : null
  if (clock?.saved !== saved || row.drift == null || row.drift < 0 || row.drift > 10) issues.push('invalid start or drift exceeds 10')
  if (row.overshoot == null || row.overshoot < 0 || row.overshoot > 20 ||
      clock?.frozen !== clock?.zero + ticks || clock?.end < clock?.frozen) issues.push('invalid finish or overshoot exceeds 20')
}

async function series(root, freshHash, execute) {
  const rows = jobs().map(job => ({ job, status: 'missing', issues: [], liveHash: null,
    timing: { preflightMs: null, scansMs: [], doneObservedToFreezeMs: null } }))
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
      row.start = input.start
      const result = await execute(base, job, input, row.timing)
      evidence(row, result, rows[0].clock?.end)
      assert.deepEqual(source(job).start, input.start)
      if (row.status !== 'completed') break
      if (!job.from) {
        if (row.issues.length) break
        world = join(origin, 'world')
        row.worldHash = T.tree(world).hash
        retained = T.tree(join(origin, 'state')).hash
      }
    } catch (e) {
      row.status = 'failed'
      row.issues.push(e.message)
      break
    }
  }
  const pairs = []
  for (let pair = 1; pair <= 4; pair++) {
    const [a, b] = rows.filter(r => r.job.pair === pair)
    const clocksMatch = T.clocksMatch(a.clock, b.clock)
    const liveMatch = !!a.liveHash && a.liveHash === b.liveHash
    pairs.push({ pair, clocksMatch, liveMatch })
  }
  const pass = rows.every(r => r.status === 'completed' && !r.issues.length) && pairs.every(p => p.clocksMatch && p.liveMatch)
  return { verdict: pass ? 'GO' : 'NO-GO', rows, pairs }
}

async function main(args) {
  if (!args.length || (args.length === 1 && args[0] === '--dry-run')) return { verdict: 'DRY-RUN', jobs: jobs() }
  assert.deepEqual(args, ['--play-rehearsal'], 'expected --dry-run or --play-rehearsal')
  assert.equal(typeof T.clocksMatch, 'function', 'learning-trial must export clocksMatch')
  const bedDir = fs.realpathSync(St.defaultDir({}))
  assert.ok(!F.isLivePath(bedDir))
  const release = St.lock(bedDir)
  assert.ok(release, 'bed busy')
  try {
    const root = fs.mkdtempSync(join(bedDir, 'rehearsal-'))
    assert.ok(fs.lstatSync(root).isDirectory() && F.isInside(bedDir, fs.realpathSync(root)))
    try {
      const stop = join(root, 'STOP')
      console.error('To stop, create ' + stop)
      let last = 0
      function check(force = false) {
        assert.ok(!fs.existsSync(stop), 'operator stop')
        if (force || Date.now() - last > 30000) {
          assert.ok(G.freeDiskMb(root) >= Math.max(T.policy.reserveMB, G.MIN_DISK_MB), 'disk reserve')
          assert.ok(F.dirBytes(root) < T.policy.maxBytes, 'workspace cap')
          last = Date.now()
        }
      }
      check(true)
      const setup = {}
      const guard = await B.timedPreflight({ bedDir }, setup)
      const setupScanMs = setup.preflightMs
      assert.ok(guard.ok && duration(setupScanMs), guard.reason || 'missing setup scan')
      const ctx = { bedDir, modules: fs.realpathSync(process.env.NODE_PATH), jar: join(bedDir, 'server.jar'),
        java: require('./lib/setup').findJava() }
      assert.ok(ctx.java && fs.existsSync(ctx.jar) && !F.isLivePath(ctx.modules), 'offline setup required')
      const plan = freeze(root, ctx, undefined, true)
      ctx.build = plan.versions[0]
      const result = await series(root, plan.fresh, async (base, job, input, timing) => {
        check(true)
        const r = await B.run(ctx, base, job, input, check, timing)
        check(true)
        assert.deepEqual(freeze(root, ctx, undefined, false), plan, 'frozen inputs changed')
        return r
      })
      return { head: plan.head, setupScanMs, ...result }
    } finally { assert.ok(F.removeInside(bedDir, root), 'rehearsal cleanup failed') }
  } finally { release() }
}
if (require.main === module) main(process.argv.slice(2)).then(result => {
  console.log(JSON.stringify(result, null, 2))
  if (result.verdict === 'NO-GO') process.exitCode = 1
}, e => {
  console.error(JSON.stringify({ verdict: 'NO-GO', error: e.message }))
  process.exitCode = 1
})
module.exports = { main, series }
