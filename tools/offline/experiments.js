'use strict'
const path = require('path')
const fs = require('fs')
const St = require('./lib/store')
const G = require('./lib/guard')
const { queue } = require('./lib/experiment-queue')
const repo = path.resolve(__dirname, '../..')
const root = St.defaultDir({})

// Deliberately private. The shared trial server registry permits one real server.
async function run({ sc, world, commit, bedDir, ports, guard }) {
  const C = require('./lib/code')
  const M = require('./lib/manifest')
  const Fx = require('./lib/fixture')
  const { runScenario } = require('./lib/runner')
  const java = require('./lib/setup').findJava()
  const jar = path.join(root, 'server.jar')
  const modules = process.env.MC_OFFLINE_MODULES || path.join(repo, 'node_modules')
  const vendor = process.env.MC_OFFLINE_VENDOR_MODULES || path.join(repo, 'vendor/node_modules')
  if (!java || !fs.existsSync(jar) || !fs.existsSync(modules)) throw Error('missing Java, installed jar or modules')
  const env = { java, jar, modules: fs.realpathSync(modules), vendorModules: fs.existsSync(vendor) ? fs.realpathSync(vendor) : null }
  const { dir: codeDir, sha } = C.fromCommit(bedDir, repo, commit)
  if (sha !== commit) throw Error('commit mismatch')
  const manifest = M.runManifest({
    cond: M.conditions({ sc, world, plan: Fx.plan(sc, world), timeLimitSec: sc.minutes * 60 }),
    code: { commit, label: commit }, profile: M.profileInfo(codeDir, 'ozo'), world, fresh: true,
    deps: M.depsInfo({ codeDir, ...env }),
    bedVersion: 'queue-' + M.hash(['../bench/offline-preload.js', 'scenarios.js', 'lib/runner.js', 'lib/score.js', 'lib/fixture.js', 'lib/stages.js', 'lib/manifest.js', 'experiments.js'].map(f => M.fileSha(path.join(__dirname, f))))
  })
  const pf = await G.preflight({ bedDir, ports })
  if (!pf.ok || guard().up) return { aborted: pf.reason || 'guard suspended dispatch' }
  return runScenario({ ...env, sc, world, commit, codeDir, bedDir, ports, manifest, bot: 'ozo',
    depsDiffer: C.depsDiffer(codeDir, repo), worldUp: guard, log: console.log })
}

async function main([cmd, ...args]) {
  if (St.defaultDir() !== root) throw Error('custom bed roots refused')
  const q = queue(root)
  if (cmd === 'add' && args.length === 3) return q.add(...args)
  if (cmd === 'list' && !args.length) return q.read()
  if (cmd === 'pause' && !args.length) { q.pause(); return 'paused' }
  if (cmd === 'resume' && !args.length) { q.resume(); return 'resumed' }
  if (cmd === 'ack' && args.length === 1) return q.acknowledge(args[0])
  if (cmd === 'drain' && args[0] === '--approved-dev' && args.length <= 2) {
    const controller = new AbortController()
    const stop = () => controller.abort()
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
    try {
      const result = await q.drain({ run }, Number(args[1] ?? 1), controller.signal)
      if (result.blocked) process.exitCode = 2
      return result
    } finally {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
    }
  }
  throw Error('usage: experiments.js add SHA SCENARIO DEV-ID | list | pause | resume | ack ID | drain --approved-dev [1..8]')
}

if (require.main === module) main(process.argv.slice(2)).then(result => console.log(JSON.stringify(result, null, 2)))
  .catch(e => { console.error(e.message); process.exitCode = 2 })
