#!/usr/bin/env node
// The offline test bed: the bots' real code, judged in scenario worlds on a private localhost server, so the loop keeps testing while Walter's world is closed.
// See tools/offline/README.md. Everything it keeps is in one folder outside the repo (~/.mc-player-offline, MC_OFFLINE_DIR to move it).
//
//   node tools/offline/bed.js setup                                    find Java, download the Mojang 1.21.6 server jar once (sha1-checked)
//   node tools/offline/bed.js status                                   is the bed usable now (Java, jar, Walter's world, memory, disk, ports), last runs and verdicts
//   node tools/offline/bed.js list                                     the scenarios and what each covers
//   node tools/offline/bed.js run [--commit REF | --dir PATH] [--scenarios a,b] [--repeat N]      one code through the scenarios, one suite
//   node tools/offline/bed.js compare --candidate REF|--candidate-dir PATH [--baseline REF] [--scenarios a,b | --for-order KEY] [--repeat N] [--json FILE]
//                                                                      candidate against baseline (default origin/main): runs what is not cached, writes a verdict
//   node tools/offline/bed.js scheduled                                what Task Scheduler runs: stays out of the way while Walter's world is up, else judges main
//   node tools/offline/bed.js install-task [--minutes 120] | uninstall-task | task-status       the "MC-Player Offline Tests" entry
// Common: --dir-bed PATH (the state folder), --ignore-world (a person by hand only: run although the game is open), --keep (keep worlds and bot folders), --scale X (minutes x X)
// Exit codes: 0 done (or skipped with a recorded reason), 1 the candidate is worse, 2 could not run.
'use strict'
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { execFileSync } = require('child_process')
const G = require('./lib/guard')
const SU = require('./lib/setup')
const St = require('./lib/store')
const Sc = require('./lib/score')
const C = require('./lib/code')
const { runScenario } = require('./lib/runner')
const { scenarios, forOrder } = require('./scenarios')

const REPO = path.resolve(__dirname, '..', '..')
const TASK = { id: 'offline', name: 'MC-Player Offline Tests', vbs: 'launch-offline-tests.vbs', args: ['scheduled'], minutes: 120, maxMinutes: 1440 }
const argv = process.argv.slice(2), cmd = argv[0]
const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] != null ? argv[i + 1] : d }
const flag = (k) => argv.includes('--' + k)
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)
const git = (...a) => execFileSync('git', a, { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'], timeout: 180000 }).toString().trim()

const bedDir = path.resolve(opt('dir-bed', St.defaultDir()))
// a scenario-file change makes old cached suites incomparable: they carry this version
const VERSION = crypto.createHash('sha1').update(['scenarios.js', 'lib/runner.js', 'lib/score.js'].map(f => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n')).digest('hex').slice(0, 10)

function pickScenarios() {
  if (opt('for-order')) return forOrder(opt('for-order'))
  const want = opt('scenarios', '').split(',').filter(Boolean)
  const list = want.length ? scenarios.filter(s => want.includes(s.name)) : scenarios
  if (want.length && list.length !== want.length) throw new Error('unknown scenario in ' + want.join(',') + ' (have ' + scenarios.map(s => s.name).join(', ') + ')')
  return list
}

async function env({ needServer = true } = {}) {
  const java = SU.findJava()
  const jar = fs.existsSync(path.join(bedDir, 'server.jar')) ? path.join(bedDir, 'server.jar') : null
  const modules = fs.existsSync(path.join(REPO, 'node_modules')) ? fs.realpathSync(path.join(REPO, 'node_modules')) : null
  const vendorModules = fs.existsSync(path.join(REPO, 'vendor', 'node_modules')) ? fs.realpathSync(path.join(REPO, 'vendor', 'node_modules')) : null
  const missing = [!java && 'Java 21 (the Minecraft launcher\'s runtime, JAVA_HOME or MC_OFFLINE_JAVA)', !jar && `the server jar (run: node tools/offline/bed.js setup)`, !modules && `node_modules in ${REPO}`].filter(Boolean)
  return { java, jar, modules, vendorModules, missing, ok: !needServer || !missing.length }
}

// one code (a commit or a folder) through the scenarios -> suite (cached for commits)
async function runSuite(spec, list, e, { repeat = 1, abortOn } = {}) {
  let codeDir, commit = null, label
  if (spec.dir) { codeDir = path.resolve(spec.dir); label = 'dir:' + path.basename(codeDir); try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: codeDir, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() + '+changes' } catch { /* not a checkout */ } }
  else {
    const m = C.fromCommit(bedDir, REPO, spec.commit); codeDir = m.dir; commit = m.sha; label = spec.commit
    const hit = St.cachedSuite(bedDir, { commit, scenarios: list.map(s => s.name), version: VERSION })
    if (hit && (hit.repeat || 1) >= repeat) { log(`${label} (${commit.slice(0, 9)}): cached suite from ${hit.at}`); return hit }
  }
  log(`${label}${commit ? ` (${commit.slice(0, 9)})` : ''}: ${list.length} scenario(s) x ${repeat}`)
  const runs = []
  for (let k = 0; k < repeat; k++) for (const sc of list) {
    const r = await runScenario({ sc, codeDir, commit, codeLabel: label, bedDir, jar: e.jar, java: e.java, modules: e.modules, vendorModules: e.vendorModules, ignoreWorld: flag('ignore-world'), keep: flag('keep'), minutesScale: Number(opt('scale', 1)), log, depsDiffer: C.depsDiffer(codeDir, REPO) })
    runs.push(r)
    log(`  ${r.scenario}: ${r.aborted ? 'aborted' : r.error ? 'ERROR ' + r.error : r.pass ? 'pass' : 'FAIL (' + r.failed.join('; ') + ')'}, weighted flags ${r.flags.weight}`)
    if (r.aborted) { if (abortOn) abortOn(r.aborted); return { aborted: r.aborted, runs } }
  }
  const s = { ...Sc.suite(runs, { code: label, commit, label }), version: VERSION, repeat, runs: runs.map(r => ({ id: r.id, scenario: r.scenario, pass: r.pass, failed: r.failed, checks: r.checks, flags: r.flags, seconds: r.seconds, error: r.error })) }
  if (!spec.dir && s.complete) St.saveSuite(bedDir, s)
  return s
}

async function compare(args) {
  if (args.locked) return compareLocked(args)
  const release = St.lock(bedDir)
  if (!release) return { status: 'unavailable', reason: 'another offline bed run is going' }
  try { return await compareLocked(args) } finally { release() }
}
// (a failure to set up, such as a commit that will not unpack, is "could not run, here is why", never a crash that leaves no record)
async function compareLocked(args) {
  try { return await compareRun(args) } catch (e) { return { status: 'unavailable', reason: 'error: ' + String(e && e.message || e).split('\n')[0].slice(0, 200) } }
}
async function compareRun({ candidate, baseline, list, repeat, why = 'by hand' }) {
  const e = await env()
  if (!e.ok) return { status: 'unavailable', reason: 'missing ' + e.missing.join(', ') }
  const pf = await G.preflight({ bedDir, ignoreWorld: flag('ignore-world') })
  if (!pf.ok) return { status: 'unavailable', reason: pf.reason }
  const base = await runSuite({ commit: baseline }, list, e, { repeat })
  if (base.aborted) return { status: 'unavailable', reason: base.aborted }
  const cand = await runSuite(candidate, list, e, { repeat })
  if (cand.aborted) return { status: 'unavailable', reason: cand.aborted }
  const v = Sc.compare(cand, base)
  const rec = { at: new Date().toISOString(), candidate: cand.commit, baseline: base.commit, candidateLabel: cand.label, verdict: v.verdict, why: v.why, regressions: v.regressions, improvements: v.improvements, weight: v.weight,
    scenarios: list.map(s => s.name), version: VERSION, repeat, reason: why, table: Sc.compareTable(cand, base, v) }
  if (cand.commit && !/\+changes$/.test(cand.commit)) St.saveVerdict(bedDir, rec)
  return { status: v.verdict === 'worse' ? 'worse' : 'ok', verdict: v.verdict, ...rec, candidateSuite: cand, baselineSuite: base }
}

async function scheduled() {
  const release = St.lock(bedDir)
  if (!release) { log('another bed run holds the lock'); return 0 }
  try {
    const pf = await G.preflight({ bedDir })
    if (!pf.ok) { const s = St.noteSkip(bedDir, pf.worldUp ? 'world up' : pf.reason); log(`skipped (${s.count} in a row): ${pf.reason}`); return 0 }
    const e = await env()
    if (!e.ok) { St.noteSkip(bedDir, 'missing ' + e.missing.join(', ')); log('skipped: missing ' + e.missing.join(', ')); return 0 }
    try { git('fetch', '--quiet', 'origin', 'main') } catch (err) { log('git fetch failed, using the origin/main this checkout has: ' + err.message.split('\n')[0]) }
    // 1. the deployer asked: the live bots were offline when it had to judge a deploy
    const req = St.requests(bedDir).reverse().find(r => !St.verdictFor(bedDir, r.to, r.from))
    let candidate, baseline, why
    if (req) { candidate = req.to; baseline = req.from; why = `deployer request: ${req.why || 'live bots offline'}` }
    else {
      // 2. main's head, against the last commit judged before it (or its parent)
      candidate = git('rev-parse', 'origin/main')
      if (St.verdictFor(bedDir, candidate)) { St.noteRun(bedDir, { note: `nothing new: ${candidate.slice(0, 9)} already judged` }); log(`nothing new: ${candidate.slice(0, 9)} already has a verdict`); return 0 }
      const prev = St.readJsonl(path.join(bedDir, 'verdicts.jsonl')).reverse().map(v => v.candidate).find(c => { try { git('merge-base', '--is-ancestor', c, candidate); return c !== candidate } catch { return false } })
      baseline = prev || git('rev-parse', candidate + '~1'); why = 'main moved'
    }
    try { git('cat-file', '-e', candidate + '^{commit}'); git('cat-file', '-e', baseline + '^{commit}') } catch { St.noteSkip(bedDir, `commit not in this checkout: ${candidate} / ${baseline}`); return 0 }
    log(`judging ${candidate.slice(0, 9)} against ${baseline.slice(0, 9)} (${why})`)
    const r = await compare({ candidate: { commit: candidate }, baseline, list: scenarios, repeat: 1, why, locked: true })
    if (r.status === 'unavailable') { St.noteSkip(bedDir, r.reason); log('stopped: ' + r.reason); return 0 }
    St.noteRun(bedDir, { candidate: candidate.slice(0, 9), baseline: baseline.slice(0, 9), verdict: r.verdict, why: r.why })
    console.log('\n' + r.table)
    return 0
  } finally { release() }
}

async function status() {
  const e = await env({ needServer: false }), pf = await G.preflight({ bedDir })
  const st = St.readJson(path.join(bedDir, 'status.json'), {})
  console.log(JSON.stringify({ bedDir, java: e.java, jar: e.jar, missing: e.missing, usableNow: pf.ok && !e.missing.length, notNow: pf.ok ? undefined : pf.reason, scenarioVersion: VERSION, ports: G.PORTS,
    lastRun: st.lastRun || null, skipStreak: st.skip || null, verdicts: St.readJsonl(path.join(bedDir, 'verdicts.jsonl')).slice(-5).map(v => ({ at: v.at, candidate: (v.candidate || '').slice(0, 9), baseline: (v.baseline || '').slice(0, 9), verdict: v.verdict, why: v.why })) }, null, 1))
}

;(async () => {
  try {
    if (cmd === 'setup') { const j = SU.findJava(); console.log('java: ' + (j || 'NOT FOUND (needs Java 21)')); const jar = await SU.ensureJar(bedDir, { log }); console.log('jar: ' + jar + '\nRunning a scenario accepts the Minecraft EULA (https://aka.ms/MinecraftEULA) for this private localhost test server.'); process.exit(j ? 0 : 2) }
    if (cmd === 'status') { await status(); process.exit(0) }
    if (cmd === 'list') { for (const s of scenarios) console.log(`${s.name.padEnd(24)} ${String(s.minutes).padStart(2)} min  ${s.about}`); process.exit(0) }
    if (cmd === 'run') {
      const e = await env(); if (!e.ok) throw new Error('missing ' + e.missing.join(', '))
      const pf = await G.preflight({ bedDir, ignoreWorld: flag('ignore-world') }); if (!pf.ok) { console.log('not now: ' + pf.reason); process.exit(2) }
      const s = await runSuite(opt('dir') ? { dir: opt('dir') } : { commit: opt('commit', 'HEAD') }, pickScenarios(), e, { repeat: Number(opt('repeat', 1)) })
      if (s.aborted) { console.log('aborted: ' + s.aborted); process.exit(2) }
      console.log(`\n${s.passCount}/${s.total} pass, weighted flags ${s.weight} (${s.weightPerHour}/h)\n\n` + Sc.table(s.runs.map(r => ({ ...r, weightPerHour: r.seconds ? +(r.flags.weight * 3600 / r.seconds).toFixed(1) : 0 }))))
      if (opt('json')) fs.writeFileSync(opt('json'), JSON.stringify(s, null, 1))
      process.exit(0)
    }
    if (cmd === 'compare') {
      const candidate = opt('candidate-dir') ? { dir: opt('candidate-dir') } : opt('candidate') ? { commit: opt('candidate') } : null
      if (!candidate) throw new Error('compare needs --candidate REF or --candidate-dir PATH')
      const r = await compare({ candidate, baseline: opt('baseline', 'origin/main'), list: pickScenarios(), repeat: Number(opt('repeat', 1)), why: opt('why', 'by hand') })
      const out = { status: r.status, reason: r.reason, verdict: r.verdict, why: r.why, regressions: r.regressions, improvements: r.improvements, candidate: r.candidate, baseline: r.baseline, scenarios: r.scenarios, table: r.table }
      if (opt('json')) fs.writeFileSync(opt('json'), JSON.stringify(out, null, 1))
      console.log(r.table ? '\n' + r.table : `offline bed unavailable: ${r.reason}`)
      process.exit(r.status === 'worse' ? 1 : r.status === 'unavailable' ? 2 : 0)
    }
    if (cmd === 'scheduled') process.exit(await scheduled())
    if (['install-task', 'uninstall-task', 'task-status'].includes(cmd)) {
      const schedule = require('../../reviewer/lib/schedule')
      const job = { ...TASK, minutes: Number(opt('minutes', TASK.minutes)) }
      if (cmd === 'task-status') { console.log(JSON.stringify(await schedule.status(undefined, job), null, 1)); process.exit(0) }
      if (cmd === 'uninstall-task') { const r = await schedule.uninstall(undefined, job); console.log(r.ok ? `removed "${job.name}"` : 'could not remove: ' + r.error); process.exit(r.ok ? 0 : 2) }
      const r = await schedule.install({ scriptPath: path.resolve(__filename), outDir: bedDir, minutes: job.minutes, job, node: { nodeExe: process.execPath, electronAsNode: false } })
      console.log(r.ok ? `installed "${job.name}": every ${r.minutes} min while you are logged in, hidden; it runs ${r.nodeExe} ${path.resolve(__filename)} scheduled (launcher ${r.vbsPath})` : 'could not install: ' + r.error)
      process.exit(r.ok ? 0 : 2)
    }
    console.log('usage: bed.js setup | status | list | run | compare | scheduled | install-task | uninstall-task | task-status   (see the top of this file)'); process.exit(2)
  } catch (e) { console.error('offline bed: ' + (e && e.stack || e)); process.exit(2) }
})()

module.exports = { VERSION }
