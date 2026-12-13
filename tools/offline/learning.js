'use strict'
// Explicit, single-session commands only. Never imported by the scheduled bed.
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')
const T = require('./lib/learning-trial')
const B = require('./lib/learning-bed')
const F = require('./lib/campaign-fs')
const K = require('./lib/experience-fork')
const C = require('./lib/code')
const G = require('./lib/guard')
const M = require('./lib/manifest')
const St = require('./lib/store')
const repo = path.resolve(__dirname, '../..')
const file = path.join
function cleanHead() {
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim(), '', 'commit changes first')
  return C.resolveCommit(repo, 'HEAD')
}
function frozenReport(root, head = cleanHead) {
  const s = T.load(root)
  assert.equal(head(), s.plan.head, 'report requires the original frozen checkout')
  for (const row of s.rows) T.checkpoint(root, row)
  return T.report(s)
}
function freeze(root, ctx, candidate, init) {
  const head = cleanHead()
  const builds = [head]
  if (candidate) {
    assert.match(candidate, /^[a-f0-9]{40}$/)
    assert.notEqual(candidate, head)
    builds.push(candidate)
  }
  const versions = builds.map(commit => {
    const dir = file(root, 'code', commit)
    if (init) C.fromCommit(root, repo, commit)
    const profile = F.readJson(file(dir, 'bots/ozo/profile.json'))
    assert.ok(profile?.planner?.enabled === false && profile.stance === 'autonomous')
    const deps = M.depsInfo({ ...ctx, codeDir: dir })
    assert.ok(deps.serverJarSha1 && deps.resolved.mineflayer)
    return { commit, dir, digest: K.buildDigest(dir).digest, profile: T.tree(file(dir, 'bots/ozo')).hash, deps }
  })
  if (candidate) {
    assert.equal(versions[0].profile, versions[1].profile, 'profile and seed must stay fixed')
    assert.deepEqual(versions[0].deps, versions[1].deps)
  }
  const dir = file(root, 'fresh')
  if (init) K.freshState({ codeDir: versions[0].dir, dir, workDir: root })
  return { study: candidate ? 'engineering-switch-after-day-50' : 'frozen', head, versions, flags: B.flags,
    fresh: T.tree(dir).hash, policy: T.policy, jobs: T.schedule(), modules: ctx.modules, java: ctx.java }
}
function checkResources(root) {
  const disk = G.freeDiskMb(root)
  assert.ok(disk != null && disk >= Math.max(T.policy.reserveMB, G.MIN_DISK_MB), 'low disk or unavailable')
  assert.ok(F.dirBytes(root) < T.policy.maxBytes, 'workspace cap')
}
async function main([cmd, id, confirm, ...rest]) {
  if (cmd === 'design' && !id) return { policy: T.policy, jobs: T.schedule() }
  assert.ok(['init', 'step', 'resume', 'stop', 'report'].includes(cmd) && !rest.length, 'see docs/LEARNING-TRIAL.md')
  const init = cmd === 'init'
  if (init) assert.ok(!confirm && (!id || /^[a-f0-9]{40}$/.test(id)), 'init [engineering SHA]')
  else {
    assert.match(id || '', /^learning-[a-zA-Z0-9]{6}$/)
    assert.equal(confirm, ['step', 'resume'].includes(cmd) ? '--play-one' : undefined)
  }
  const bedDir = fs.realpathSync(St.defaultDir({}))
  assert.ok(!F.isLivePath(bedDir))
  const root = init ? fs.mkdtempSync(file(bedDir, 'learning-')) : file(bedDir, id)
  assert.ok(fs.lstatSync(root).isDirectory() && F.isInside(bedDir, fs.realpathSync(root)))
  const stop = file(root, 'STOP')
  if (cmd === 'stop') {
    T.load(root)
    fs.writeFileSync(stop, 'operator stop', { flag: 'wx' })
    return { id, stop: true }
  }
  if (cmd === 'report') {
    return { id, stopped: fs.existsSync(stop), ...frozenReport(root) }
  }
  const release = St.lock(bedDir)
  assert.ok(release, 'bed busy')
  try {
    const guard = await G.preflight({ bedDir })
    assert.ok(guard.ok, guard.reason)
    checkResources(root)
    const ctx = { bedDir, modules: fs.realpathSync(process.env.NODE_PATH), jar: file(bedDir, 'server.jar'), java: require('./lib/setup').findJava() }
    assert.ok(ctx.java && fs.existsSync(ctx.jar) && !F.isLivePath(ctx.modules), 'offline setup required')
    if (init) {
      const plan = freeze(root, ctx, id, true)
      T.save(root, { plan, rows: [], attempts: [] })
      return { id: path.basename(root), plan }
    }
    const s = T.load(root)
    const plan = freeze(root, ctx, s.plan.versions[1]?.commit, false)
    assert.deepEqual(plan, s.plan, 'frozen inputs changed')
    if (cmd === 'resume' && fs.existsSync(stop)) fs.unlinkSync(stop)
    let last = 0
    function check() {
      assert.ok(!fs.existsSync(stop), 'operator stop')
      if (Date.now() - last > 30000) { checkResources(root); last = Date.now() }
    }
    check()
    const result = await T.advance(root, plan, async (base, job, input) => {
      ctx.build = (job.day > 50 && plan.versions[1]) || plan.versions[0]
      const result = await B.run(ctx, base, job, input, check)
      check()
      assert.deepEqual(freeze(root, ctx, plan.versions[1]?.commit, false), plan)
      return result
    }, cmd === 'resume')
    return { id, complete: result.complete, attempt: result.attempts.at(-1), next: result.next }
  } finally { release() }
}
if (require.main === module) main(process.argv.slice(2)).then(r => console.log(JSON.stringify(r, null, 2)), e => {
  console.error(e.message)
  process.exitCode = 1
})
module.exports = { main, freeze, frozenReport }
