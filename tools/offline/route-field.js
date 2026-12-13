'use strict'
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const { join, resolve } = require('node:path')
const { randomUUID } = require('node:crypto')
const { original: course } = require('./lib/detour-courses')
const { session, stage } = require('./lib/experience-route')
const { arms, checkpoint, resetCopy, recorder } = require('./lib/route-field')
const F = require('./lib/campaign-fs')
const C = require('./lib/code')
const K = require('./lib/experience-fork')
const G = require('./lib/guard')
const St = require('./lib/store')
const { depsInfo } = require('./lib/manifest')

const seconds = 2400
const limitSeconds = 480
const repo = resolve(__dirname, '../..')

async function dryRun() {
  const setup = [], resumed = []
  await stage(async c => { setup.push(c); return 'Test passed' }, true, true, course)
  await stage(async c => { resumed.push(c); return 'Test passed' }, false, true, course)
  assert.deepEqual(resumed, ['tick freeze'])
  return { course, seconds, limitSeconds, setup, training: ['encounter', 'train', 'return'],
    probes: arms.map(key => ({ key, keepNetwork: key !== 'contrast-reset', resumed, actions: ['probe'], routes: 'on' })) }
}

async function run(plan, protocol) {
  const course = plan.course, arms = plan.probes.map(p => p.key)
  const reports = {}
  let current = 'training', started = 0, auditing = false
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim(), '', 'clean commit required')
  const ref = C.resolveCommit(repo, 'HEAD')
  const deadline = performance.now() + seconds * 1000
  const bedDir = fs.realpathSync(St.defaultDir())
  assert.ok(!F.isLivePath(bedDir))
  const release = St.lock(bedDir)
  assert.ok(release, 'bed busy')
  let base
  try {
    const guard = await G.preflight({ bedDir })
    assert.equal(guard.ok, true, guard.reason)
    const modules = fs.realpathSync(process.env.NODE_PATH || join(repo, 'node_modules'))
    const java = require('./lib/setup').findJava(), jar = join(bedDir, 'server.jar')
    assert.ok(java && fs.existsSync(jar), 'offline setup required')
    base = fs.mkdtempSync(join(bedDir, protocol ? 'proximity-field-' : 'route-field-'))
    console.log('Disposable field workspace ' + base)
    const { dir, sha: commit } = C.fromCommit(base, repo, ref)
    const build = { dir, commit, digest: K.buildDigest(dir).digest }
    const ctx = { course, detour: true, deadline, bedDir, modules, java, jar, build, codeDir: dir,
      worldId: 'offline:route-field-' + randomUUID(), player: 'ozogo444' }
    const deps = depsInfo(ctx)
    F.atomicWriteJson(join(base, 'plan.json'), { plan, build, deps, worldId: ctx.worldId, player: ctx.player })
    const train = join(base, 'training')
    const training = await session(ctx, train)
    auditing = true
    F.atomicWriteJson(join(train, 'result.json'), training)
    const trainingTrace = training.trace.map(e => JSON.stringify(e) + '\n').join('')
    assert.equal(fs.readFileSync(join(train, 'trace.jsonl'), 'utf8'), trainingTrace)
    assert.deepEqual(training.trace.filter(e => e.kind === 'done').map(e => e.action), plan.training)
    ctx.keys = training.verified
    const trainingTiming = protocol?.timing(train, training.trace)
    const cp = checkpoint(train, ctx, course)
    F.atomicWriteJson(join(base, 'checkpoint.json'), cp)
    const reset = resetCopy(cp, join(base, 'reset-state'))
    let first
    for (const key of arms) {
      current = key
      assert.deepEqual(checkpoint(train, ctx, course), cp, 'checkpoint changed')
      assert.deepEqual(depsInfo(ctx), deps)
      const keep = key !== 'contrast-reset'
      const target = join(base, key)
      const spec = { bot: 'ozo', build, probe: course.probe, arm: keep ? 'retained' : 'reset',
        botRandom: course.seed, limitSeconds, worldDir: cp.worldDir, stateDir: keep ? cp.stateDir : reset,
        expected: { inventory: cp.saved.inventory, worldKey: cp.worldKey, stateTreeHash: keep ? cp.state : cp.reset } }
      const field = recorder(target, key, cp, ctx, protocol)
      started++
      auditing = false
      const result = await session({ ...ctx, field }, target, spec)
      auditing = true
      F.atomicWriteJson(join(target, 'result.json'), result)
      const report = field.collect(result)
      first ||= result.start.pos
      assert.deepEqual(result.start.pos, first, 'unequal server starts')
      reports[key] = report
      F.atomicWriteJson(join(target, 'receipt.json'), report)
    }
    current = 'final audit'
    assert.deepEqual(checkpoint(train, ctx, course), cp)
    if (protocol) {
      assert.deepEqual(protocol.timing(train, training.trace), trainingTiming)
      assert.equal(K.treeHash(reset).hash, cp.reset)
    }
    assert.deepEqual(F.readJson(join(base, 'checkpoint.json')), cp)
    assert.equal(F.hashFile(join(train, 'trace.jsonl')), K.sha(trainingTrace))
    assert.deepEqual(depsInfo(ctx), deps)
    assert.equal(new Set(Object.values(reports).map(r => r.session)).size, arms.length)
    for (const key of arms) {
      const r = reports[key]
      assert.deepEqual(F.readJson(join(base, key, 'receipt.json')), r)
      if (protocol) assert.equal(F.hashFile(join(base, key, 'timing.jsonl')), r.timing.hash)
      const { session, pos, ...baseline } = r.start
      assert.deepEqual(F.readJson(join(base, key, 'baseline.json')), baseline)
      for (const [file, hash] of [['route', r.evidenceHash], ['commands', r.commandsHash], ['trace', r.traceHash]]) {
        assert.equal(F.hashFile(join(base, key, file + '.jsonl')), hash)
      }
    }
    assert.ok(performance.now() < deadline)
    const summary = protocol?.summarize(reports)
    F.atomicWriteJson(join(base, 'complete.json'), { commit, reports, ...(protocol && { trainingTiming, summary }) })
    if (protocol) return console.log(JSON.stringify(summary))
    console.log('All four probes met the preregistered development checks')
  } catch (error) {
    if (base) F.atomicWriteJson(join(base, 'incomplete.json'), {
      reason: error.message, ...(protocol && { current, completed: Object.keys(reports),
        unstarted: arms.slice(started), incomplete: true,
        failure: auditing || error.code === 'ERR_ASSERTION' ? 'integrity or observation failure' : 'interruption or session failure',
        provisionalCounts: protocol.counts(reports) })
    })
    throw error
  } finally { release() }
}

async function main(args) {
  assert.ok(args.length === 1 && ['--dry-run', '--run-development'].includes(args[0]), 'use --dry-run or --run-development')
  const plan = await dryRun()
  if (args[0] === '--dry-run') return console.log(JSON.stringify(plan, null, 2))
  await run(plan)
}

if (require.main === module) main(process.argv.slice(2)).catch(e => { console.error(e); process.exitCode = 1 })
module.exports = { dryRun, main, run }
