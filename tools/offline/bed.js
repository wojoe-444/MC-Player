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
//   node tools/offline/bed.js baseline --commit REF [--scenarios a] [--set dev|legacy|acceptance] [--world id,id] [--limit N] [--repeat N] [--fresh] [--host-canary --fs-canary]
//                                                                      a baseline pinned to one immutable commit: stage timings, fixture problems apart from bot failures (never --dir, never --ignore-world)
//   node tools/offline/bed.js worlds [--set dev|legacy|acceptance]    the world sets (the frozen acceptance set shows only its pin unless --allow-acceptance)
//   node tools/offline/bed.js scheduled                                what Task Scheduler runs: stays out of the way while Walter's world is up, else judges main
//   node tools/offline/bed.js install-task [--minutes 120] | uninstall-task | task-status       the "MC-Player Offline Tests" entry
//   node tools/offline/bed.js campaign create NAME --scenario S [--set legacy|dev] [--world ID] [--bot ozo|smeo|ozo,smeo] [--board [--negotiate]]      an opt-in named world (--board: two bots share one board folder checkpointed with the world, issue #462, docs/SHARED-BOARD.md; --negotiate: and trade through it, issue #463, docs/NEGOTIATE.md) that can be stopped and resumed (docs/OFFLINE-CAMPAIGN.md); two bots play together (issue #461)
//   node tools/offline/bed.js campaign run NAME [--commit REF | --dir PATH] [--minutes N | --scale X] [--allow-config-change] [--host-canary [--fs-canary]]      one segment: resume the last checkpoint (or build the stage the first time), play, stop, checkpoint
//   node tools/offline/bed.js campaign stop NAME | restart NAME --agent ID | status [NAME] | verify NAME | cleanup NAME | reset NAME --confirm NAME | destroy NAME --confirm NAME
// Worlds and caching (run, compare, baseline): --set legacy|dev|acceptance (default legacy: the original world), --world ids, --limit N (the first N worlds), --allow-acceptance (needed for the
//   held-out set; each use is logged), --fresh (ignore every cached run, run it anew and store it), --bot-random-seed N (seed the bot's Math.random), --bot ozo|smeo (profile), --modules PATH / --vendor-modules PATH
//   (node_modules to borrow when this checkout has none, e.g. a worktree; or MC_OFFLINE_MODULES / MC_OFFLINE_VENDOR_MODULES)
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
const Fx = require('./lib/fixture')
const M = require('./lib/manifest')
const Pr = require('./lib/pairing')
const Bl = require('./lib/baseline')
const Canaries = require('./lib/baseline-canaries')
const Wd = require('./worlds')
const Cp = require('./lib/campaign')
const CR = require('./lib/campaign-run')
const Ag = require('./lib/agents')
const { runScenario } = require('./lib/runner')
const { scenarios, forOrder } = require('./scenarios')
const Cu = require('./curriculum')
const Settlement = require('./lib/settlement')
const C1 = require('./lib/c1-chamber')
const campaignScenarios = [...scenarios, Settlement.scenario]

const REPO = path.resolve(__dirname, '..', '..')
const TASK = { id: 'offline', name: 'MC-Player Offline Tests', vbs: 'launch-offline-tests.vbs', args: ['scheduled'], minutes: 120, maxMinutes: 1440 }
const argv = process.argv.slice(2), cmd = argv[0]
const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] != null ? argv[i + 1] : d }
const flag = (k) => argv.includes('--' + k)
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)
const git = (...a) => execFileSync('git', a, { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'], timeout: 180000 }).toString().trim()

const bedDir = path.resolve(opt('dir-bed', St.defaultDir()))
// a scenario-file change makes old cached suites incomparable: they carry this version
const VERSION = crypto.createHash('sha1').update(['../bench/offline-preload.js', 'scenarios.js', 'lib/runner.js', 'lib/score.js', 'lib/fixture.js', 'lib/stages.js', 'lib/manifest.js'].map(f => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n')).digest('hex').slice(0, 10)

// Without --suite or --scenarios the answer is the original five (the very same array). Challenges (tools/offline/curriculum.js, issue #447) come only by --suite curriculum[:N] or by name.
// A list with a challenge carries its own version (Cu.versionFor); the bed's VERSION above is untouched, so every cached default suite and run key stays valid.
// The stocked C1 fixtures (lib/c1-chamber.js, issue #729) come only by name, and a list with one carries that file in its version too (C1.versionFor).
function pickScenarios() {
  if (opt('for-order')) return forOrder(opt('for-order'))
  const names = opt('scenarios', '').split(',').filter(Boolean), sel = (n) => Cu.select({ suite: opt('suite', ''), names: n, level: Number(opt('level', 0)) })
  return C1.select(names, sel)
}
const versionOf = (list) => C1.versionFor(list, Cu.versionFor(list, VERSION))

// the list is checked against the worlds first, so a refusal (a challenge on the held-out set or on hills) happens before anything is logged or run
function pickWorlds(list = []) {
  const set = opt('set', 'legacy')
  if (set === 'acceptance' && list.some(Cu.isChallenge)) throw new Error('curriculum challenges never run on the held-out acceptance set')
  const worlds = Wd.select({ set, ids: opt('world', '').split(',').filter(Boolean), limit: Number(opt('limit', 0)), allowAcceptance: flag('allow-acceptance') })
  Cu.checkWorlds(list, worlds)
  C1.checkWorlds(list, worlds)
  if (set === 'acceptance') St.noteAcceptanceUse(bedDir, { cmd, args: argv.slice(1).join(' ').slice(0, 300), worlds: worlds.length })
  return worlds
}

async function env({ needServer = true } = {}) {
  const java = SU.findJava()
  const jar = fs.existsSync(path.join(bedDir, 'server.jar')) ? path.join(bedDir, 'server.jar') : null
  const real = (p) => p && fs.existsSync(p) ? fs.realpathSync(p) : null
  const modules = real(opt('modules', process.env.MC_OFFLINE_MODULES)) || real(path.join(REPO, 'node_modules'))
  const vendorModules = real(opt('vendor-modules', process.env.MC_OFFLINE_VENDOR_MODULES)) || real(path.join(REPO, 'vendor', 'node_modules'))
  const missing = [!java && 'Java 21 (the Minecraft launcher\'s runtime, JAVA_HOME or MC_OFFLINE_JAVA)', !jar && `the server jar (run: node tools/offline/bed.js setup)`, !modules && `node_modules in ${REPO} (or --modules PATH / MC_OFFLINE_MODULES)`].filter(Boolean)
  return { java, jar, modules, vendorModules, missing, ok: !needServer || !missing.length }
}

// one code (a commit or a folder) through the scenarios x worlds x repeats -> suite. Every run gets a manifest (lib/manifest.js); a commit's finished runs are cached by
// their runKey (a --fresh run ignores the cache, and its result replaces the entry). A folder (the fixer's working copy) is never cached.
async function runSuite(spec, list, e, { repeat = 1, worlds = [Wd.LEGACY_WORLD], fresh = false, abortOn, diagnostic } = {}) {
  let codeDir, commit = null, label
  if (spec.dir) { codeDir = path.resolve(spec.dir); label = 'dir:' + path.basename(codeDir); try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: codeDir, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() + '+changes' } catch { /* not a checkout */ } }
  else { const m = C.fromCommit(bedDir, REPO, spec.commit); codeDir = m.dir; commit = m.sha; label = spec.commit }
  const scale = Number(opt('scale', 1)), bot = opt('bot', 'ozo'), botRandom = opt('bot-random-seed') != null ? Number(opt('bot-random-seed')) : null
  if (/,/.test(bot)) throw new Error('two bots play together only in a campaign: bed.js campaign create NAME --bot ozo,smeo')
  if (!['ozo', 'smeo'].includes(bot) || !fs.existsSync(path.join(codeDir, 'bots', bot, 'profile.json'))) throw new Error('unknown or missing bot profile')
  if (!Number.isSafeInteger(repeat) || repeat < 1 || !Number.isFinite(scale) || scale <= 0 || (botRandom !== null && !Number.isSafeInteger(botRandom))) throw new Error('invalid repeat, scale or bot seed')
  const code = { commit, label, dirty: !!spec.dir }, profile = M.profileInfo(codeDir, bot), deps = M.depsInfo({ codeDir, modules: e.modules, jar: e.jar, java: e.java })
  log(`${label}${commit ? ` (${commit.slice(0, 9)})` : ''}: ${list.length} scenario(s) x ${worlds.length} world(s) x ${repeat}${fresh ? ', fresh' : ''}`)
  const runs = []
  for (let k = 0; k < repeat; k++) for (const world of worlds) for (const sc of list) {
    const plan = Fx.plan(sc, world)
    const manifest = M.runManifest({ cond: M.conditions({ sc, world, plan, timeLimitSec: sc.minutes * scale * 60 }), code, profile, deps, repeatIndex: k, botRandom, bedVersion: Canaries.version(versionOf([sc]), diagnostic), world, fresh })
    const run = () => runScenario({ ...diagnostic, sc, codeDir, commit, codeLabel: label, bedDir, jar: e.jar, java: e.java, modules: e.modules, vendorModules: e.vendorModules, ignoreWorld: flag('ignore-world'), keep: flag('keep'), minutesScale: scale, log, depsDiffer: C.depsDiffer(codeDir, REPO), world, manifest, botRandom, bot })
    const got = diagnostic ? { result: await run() } : await St.cachedOrRun(bedDir, { manifest, fresh, dirty: !!spec.dir, run })
    const r = got.result
    if (got.cached) log(`  ${sc.name} [${world.id}] #${k}: cached run from ${got.at}`)
    runs.push(r)
    log(`  ${r.scenario} [${world.id}] #${k}: ${r.aborted ? 'aborted' : r.error ? (r.outcome || 'ERROR') + ' ' + r.error : r.pass ? 'pass' : 'FAIL (' + r.failed.join('; ') + ')'}, weighted flags ${r.flags.weight}`)
    if (r.aborted) { if (abortOn) abortOn(r.aborted); return { aborted: r.aborted, runs } }
  }
  const slim = (r) => ({ id: r.id, scenario: r.scenario, pass: r.pass, failed: r.failed, checks: r.checks, flags: r.flags, seconds: r.seconds, error: r.error, outcome: r.outcome || Fx.outcome(r), world: r.world, cached: r.cached || undefined,
    manifest: r.manifest && { conditionKey: r.manifest.conditionKey, runKey: r.manifest.runKey, world: r.manifest.world, repeatIndex: r.manifest.repeatIndex, profile: r.manifest.profile, dependencies: { resolved: r.manifest.dependencies && r.manifest.dependencies.resolved } },
    stages: r.stages, furthestStage: r.furthestStage, stalledBefore: r.stalledBefore, stepSeconds: r.stepSeconds, fixture: r.fixtureInvalid ? r.fixture : undefined })
  const s = { ...Sc.suite(runs, { code: label, commit, label }), version: Canaries.version(versionOf(list), diagnostic), repeat, worlds: worlds.map(w => w.id), set: worlds[0] && worlds[0].set, fresh, runs: runs.map(slim) }
  if (!diagnostic && !spec.dir && s.complete) St.saveSuite(bedDir, s)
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
async function compareRun({ candidate, baseline, list, repeat, why = 'by hand', worlds = [Wd.LEGACY_WORLD], fresh = false }) {
  const e = await env()
  if (!e.ok) return { status: 'unavailable', reason: 'missing ' + e.missing.join(', ') }
  const pf = await G.preflight({ bedDir, ignoreWorld: flag('ignore-world') })
  if (!pf.ok) return { status: 'unavailable', reason: pf.reason }
  const base = await runSuite({ commit: baseline }, list, e, { repeat, worlds, fresh })
  if (base.aborted) return { status: 'unavailable', reason: base.aborted }
  const cand = await runSuite(candidate, list, e, { repeat, worlds, fresh })
  if (cand.aborted) return { status: 'unavailable', reason: cand.aborted }
  const v = Sc.compare(cand, base)
  const pairing = Pr.pair(base.runs, cand.runs)         // which runs have a twin on the other side, and why the rest do not (lib/pairing.js)
  const rec = { at: new Date().toISOString(), candidate: cand.commit, baseline: base.commit, candidateLabel: cand.label, verdict: v.verdict, why: v.why, regressions: v.regressions, improvements: v.improvements, weight: v.weight,
    scenarios: list.map(s => s.name), version: versionOf(list), repeat, worlds: worlds.map(w => w.id), set: worlds[0] && worlds[0].set, reason: why, pairing: { planned: pairing.planned, complete: pairing.complete, incomplete: pairing.incomplete, cells: pairing.cells },
    table: Sc.compareTable(cand, base, v) + '\n\nPairing: ' + Pr.summary(pairing) }
  // Only standard complete comparisons may influence the automatic deployer.
  const standard = !Object.keys(M.experimentFlags()).length && worlds.length === 1 && worlds[0].set === 'legacy' && opt('bot', 'ozo') === 'ozo' &&
    Number(opt('scale', 1)) === 1 && !flag('bot-random-seed') && !flag('ignore-world') && !list.some(Cu.isChallenge)      // challenges never enter the deployer's verdict history
  if (standard && pairing.complete > 0 && !pairing.incomplete.length && cand.commit && !/\+changes$/.test(cand.commit)) St.saveVerdict(bedDir, rec)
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

// a baseline: one commit (resolved to its sha and pinned: never a folder, never a moving ref), the chosen scenarios x worlds x repeats, with the client closed (the guard stays on,
// and --ignore-world is refused). The report says, for the runs that count, the stage timings, and keeps unreachable fixtures and infrastructure errors apart from bot failures.
// Dedicated, uncached development command. No world selector, overrides, campaigns
// or comparison/scheduled entry point. Borrow dependencies via MC_OFFLINE_MODULES.
async function projectRun(compare = false) {
  const PT = require('./lib/project-trial')
  if (compare && argv.length !== 1) throw Error('project-compare accepts no overrides')
  if (argv.length > 3) throw Error('project accepts only a project and optional control')
  const sc = !compare && PT.scenario(argv[1], argv[2])
  if (git('status', '--porcelain', '--untracked-files=normal')) throw Error('project requires a clean, committed checkout')
  const release = St.lock(bedDir)
  if (!release) throw Error('another offline bed run holds the lock')
  try {
    const e = await env()
    if (!e.ok) throw Error('missing ' + e.missing.join(', '))
    const pf = await G.preflight({ bedDir })
    if (!pf.ok) throw Error(pf.reason)
    const { dir: codeDir, sha: commit } = C.fromCommit(bedDir, REPO, 'HEAD')
    const world = Wd.LEGACY_WORLD, bot = 'ozo', botRandom = 7
    const profile = { ...M.profileInfo(codeDir, bot), flags: PT.FLAGS,
      effective: PT.profile(JSON.parse(fs.readFileSync(path.join(codeDir,'bots',bot,'profile.json')))) }
    if (compare) {
      const PC = require('./lib/project-comparison')
      const dir = path.join(bedDir,'project-compare-' + crypto.randomUUID())
      const design = PC.plan({ commit, profile, deps: M.depsInfo({ codeDir, ...e }),
        bedVersion: VERSION + '-' + ['project-trial','project-comparison','runner'].map(f => M.fileSha(require.resolve('./lib/' + f))).join('-') })
      console.log('Development comparison ' + dir)
      const out = await PC.run(design, dir, async ({ root, mode, manifest }) => {
        const guard = await G.preflight({ bedDir })
        if (!guard.ok) return { manifest, id: manifest.runKey, commit, scenario: manifest.conditions.scenario, aborted: guard.reason, outcome: 'aborted' }
        return runScenario({ sc: PT.scenario(root,mode), codeDir, commit, bedDir, ...e, log, world, manifest, botRandom, bot })
      })
      console.log(JSON.stringify({ report: path.join(dir,'report.json'), summaries: out.summaries, reasons: out.reasons }))
      return Object.values(out.summaries).every(a => a.complete) ? 0 : 2
    }
    const cond = M.conditions({ sc, world, plan: Fx.plan(sc,world), timeLimitSec: sc.minutes * 60 })
    cond.project = { version: 1, mode: sc.projectTrial.mode, budgetUSD: 0, permit: sc.projectTrial.permit }
    const manifest = M.runManifest({ cond, code: { commit, label: 'HEAD' }, profile, world, botRandom, fresh: true,
      deps: M.depsInfo({ codeDir, ...e }), bedVersion: VERSION + '-' + M.fileSha(require.resolve('./lib/project-trial')) })
    const r = await runScenario({ sc, codeDir, commit, bedDir, ...e, log, world, manifest, botRandom, bot })
    console.log(JSON.stringify({ result: path.join(bedDir,'runs',r.id,'result.json'), outcome: r.outcome, failed: r.failed, error: r.error, aborted: r.aborted }))
    return r.pass ? 0 : r.outcome === 'bot-failure' ? 1 : 2
  } finally { release() }
}

async function manualRun() {
  const release = St.lock(bedDir)
  if (!release) { console.log('not now: another offline bed run holds the lock'); return 2 }
  try {
    const e = await env(); if (!e.ok) throw new Error('missing ' + e.missing.join(', '))
    const pf = await G.preflight({ bedDir, ignoreWorld: flag('ignore-world') }); if (!pf.ok) { console.log('not now: ' + pf.reason); return 2 }
    const list = pickScenarios()
    const s = await runSuite(opt('dir') ? { dir: opt('dir') } : { commit: opt('commit', 'HEAD') }, list, e, { repeat: Number(opt('repeat', 1)), worlds: pickWorlds(list), fresh: flag('fresh') })
    if (s.aborted) { console.log('aborted: ' + s.aborted); return 2 }
    console.log(`\n${s.passCount}/${s.total} pass, weighted flags ${s.weight} (${s.weightPerHour}/h)\n\n` + Sc.table(s.runs.map(r => ({ ...r, weightPerHour: r.seconds ? +(r.flags.weight * 3600 / r.seconds).toFixed(1) : 0 }))))
    if (opt('json')) fs.writeFileSync(opt('json'), JSON.stringify(s, null, 1))
    return 0
  } finally { release() }
}

async function baseline() {
  if (opt('dir')) throw new Error('a baseline is pinned to an immutable commit: use --commit REF, not --dir')
  if (flag('ignore-world')) throw new Error('a baseline is run with the game closed: --ignore-world is refused')
  if (!opt('commit')) throw new Error('baseline needs --commit REF')
  const sha = C.resolveCommit(REPO, opt('commit')), want = opt('scenarios', 'iron-shaft-round-trip').split(',').filter(Boolean)
  const list = Cu.select({ names: want })        // the originals and, by name, the challenges
  const diagnostic = Canaries.request({ hostCanary: flag('host-canary'), fsCanary: flag('fs-canary'), set: opt('set'), list, allowAcceptance: flag('allow-acceptance') })
  const worlds = pickWorlds(list), repeat = Number(opt('repeat', 1)), fresh = !!diagnostic || flag('fresh')
  const e = await env(); if (!e.ok) { console.log('could not run: missing ' + e.missing.join(', ')); return 2 }
  const release = St.lock(bedDir); if (!release) { console.log('not now: another offline bed run holds the lock'); return 2 }
  try {
    const pf = await G.preflight({ bedDir }); if (!pf.ok) { console.log('not now: ' + pf.reason); return 2 }
    const startedAt = new Date().toISOString()
    const s = await runSuite({ commit: sha }, list, e, { repeat, worlds, fresh, diagnostic })
    if (s.aborted) { console.log('aborted: ' + s.aborted); return 2 }
    const rep = Bl.report({ sha, ref: opt('commit'), scenarios: list, worlds, repeat, fresh, runs: s.runs, startedAt, finishedAt: new Date().toISOString(), bedVersion: Canaries.version(versionOf(list), diagnostic), guard: { clientClosedAtStart: true, checkedEvery: '30 s while a run goes', preflight: pf.reason || 'ok' }, scale: Number(opt('scale', 1)) })
    const out = path.join(bedDir, 'baselines'); fs.mkdirSync(out, { recursive: true })
    const stem = path.join(out, `${sha.slice(0, 9)}-${want.join('+')}-${startedAt.replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-')}`)
    fs.writeFileSync(stem + '.json', JSON.stringify(rep, null, 1)); fs.writeFileSync(stem + '.md', Bl.markdown(rep))
    if (opt('json')) fs.writeFileSync(opt('json'), JSON.stringify(rep, null, 1))
    console.log('\n' + Bl.markdown(rep) + `\nreport: ${stem}.json / .md`)
    return 0
  } finally { release() }
}

// the curriculum ladder (levels, prerequisites, what a clean decline is), or, from a suite saved with --json, success and partial progress as two columns (never read without the control)
function curriculumCmd() {
  if (argv[1] === 'assess') {
    if (!argv[2]) throw new Error('curriculum assess needs a suite file saved with --json')
    const j = JSON.parse(fs.readFileSync(argv[2], 'utf8')), runs = j.runs || (j.candidateSuite && j.candidateSuite.runs) || []
    console.log(Cu.markdown(Cu.assess(runs))); return
  }
  const level = Number(opt('level', 0)); for (const l of Cu.describe(Cu.challenges.filter(c => !level || c.level === level))) console.log(l)
  console.log('\nrun: bed.js run --suite curriculum[:1|:2|:3] [--commit REF] [--json out.json]; then: bed.js curriculum assess out.json (docs/CURRICULUM.md)')
}

function worldsCmd() {
  const set = opt('set', ''), show = (list) => { for (const w of list) console.log(`${w.set.padEnd(10)} ${w.id.padEnd(7)} seed ${String(w.seed).padEnd(5)} ${w.terrain.padEnd(7)} ${w.ores ? `iron ${w.ores.iron} at y ${w.ores.ironY.join('-')}` : ''}`) }
  if (!set || set === 'legacy') show([Wd.LEGACY_WORLD])
  if (!set || set === 'dev') show(Wd.DEV)
  if (!set || set === 'acceptance') { if (flag('allow-acceptance')) show(Wd.select({ set: 'acceptance', allowAcceptance: true })); else console.log(`acceptance  20 frozen held-out worlds (pin ${Wd.ACCEPTANCE_V1_SHA.slice(0, 12)}); --allow-acceptance lists them and logs the look`) }
  console.log('terrains: ' + Object.entries(Fx.TERRAINS).map(([k, v]) => `${k} (${v.about})`).join('; '))
}

// ---- campaigns (issue #452): optional, named, long-running worlds. Nothing above this line knows about them; without `campaign` on the command line the bed is exactly what it was.
// A campaign run is a SEGMENT: resume the last checkpoint (the first time: build the scenario's stage), play, stop the server, save a checkpoint. It never reads or writes the run cache,
// the suites or the verdicts, and it never runs while the game is open (the preflight, the guard every 30 s, and the store's own checks at the save).
const needName = (n) => { if (!n || n.startsWith('--')) throw new Error('campaign commands need the campaign\'s name: bed.js campaign <create|run|stop|restart|status|verify|cleanup|reset|destroy> NAME'); return n }
const show = (o) => console.log(JSON.stringify(o, null, 1))
const refused = (r) => { console.log(`not done: ${r.code}: ${r.reason}`); return 2 }

// One fresh development segment only. No generic campaign flags or resume.
async function coalField() {
  const field = require('./lib/coal-field')
  if (argv.length === 2 && argv[1] === '--dry-run') { show(field.arms.map(field.describe)); return 0 }
  if (argv.length !== 3 || argv[1] !== '--run' || !field.arms.includes(argv[2])) throw Error('coal-field --dry-run | --run enabled|disabled|decline|changed')
  const arm = argv[2]
  return campaignRun(Cp.createStore({ bedDir }), 'coal-' + crypto.randomUUID(), { ...field, arm, sc: field.scenario(arm) })
}

async function campaignRun(store, name, field, woodProbe) {
  if (flag('ignore-world')) throw new Error('a campaign never runs with the game open: --ignore-world is refused')
  const release = St.lock(bedDir)
  if (!release) { console.log('not now: another offline bed run holds the lock'); return 2 }
  try {
    const e = await env(); if (!e.ok) throw new Error('missing ' + e.missing.join(', '))
    const pf = await G.preflight({ bedDir }); if (!pf.ok) { console.log('not now: ' + pf.reason); return 2 }
    if (field) {
      const { sc, world, bots } = field
      const created = CR.create(store, name, { sc, world, plan: Fx.plan(sc, world), agents: Ag.roster(bots), bots, board: true })
      if (!created.ok) return refused(created)
    }
    const info = store.info(name); if (!info.ok) return refused(info)
    const cfg = info.config || {}, sc = field?.sc || campaignScenarios.find(s => s.name === cfg.scenario), bots = CR.botsOf(cfg), world = cfg.world
    if (!sc || !world || !bots.length || !bots.every(b => Ag.KNOWN.includes(b))) throw new Error(`campaign ${name} does not name a scenario, world and bot(s) this bed knows (${JSON.stringify(cfg).slice(0, 200)})`)
    const agents = Ag.roster(bots), many = bots.length > 1
    if (woodProbe && (many || sc.settlement || bots[0] !== 'ozo' || !Wd.DEV.some(w => w.id === world.id))) throw Error('wood probe needs a solo Ozo development campaign')
    if (sc.settlement) {
      if (flag('allow-config-change')) throw Error('settlement requires a pinned configuration')
      Settlement.approved(info, agents, world, opt('approve-bakery'))
    }
    let codeDir, commit, label, dirty = false
    if (opt('dir')) { codeDir = path.resolve(opt('dir')); label = 'dir:' + path.basename(codeDir); dirty = true; try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: codeDir, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() + '+changes' } catch { commit = null } }
    else { const m = C.fromCommit(bedDir, REPO, opt('commit', 'HEAD')); codeDir = m.dir; commit = m.sha; label = opt('commit', 'HEAD') }
    for (const b of bots) if (!fs.existsSync(path.join(codeDir, 'bots', b, 'profile.json'))) throw new Error('missing bot profile ' + b)
    const scale = woodProbe ? 6 / sc.minutes : opt('minutes') != null ? Number(opt('minutes')) / sc.minutes : Number(opt('scale', 1)), botRandom = woodProbe ? 741 : opt('bot-random-seed') != null ? Number(opt('bot-random-seed')) : null
    if (!Number.isFinite(scale) || scale <= 0 || scale > 24 * 60 / sc.minutes || (botRandom !== null && !Number.isSafeInteger(botRandom))) throw new Error('invalid --minutes, --scale or --bot-random-seed')
    const plan = Fx.plan(sc, world), config = CR.configOf({ sc, world, plan, bot: bots[0], bots, board: !!cfg.board, negotiate: !!cfg.negotiate })
    const opened = CR.openSegment(store, name, { agents, config, allowConfigChange: flag('allow-config-change') })
    if (!opened.ok) return refused(opened)
    const seg = opened.seg
    if (seg.interrupted) log(`campaign ${name}: the previous segment (pid ${seg.interrupted.pid}, started ${seg.interrupted.startedAt}) did not finish; its progress after the last checkpoint is gone`)
    const onSignal = (s) => () => { log(`${s}: stopping in an orderly way (the checkpoint is next)`); seg.requestStop(s) }
    const sigs = ['SIGINT', 'SIGTERM'].map(s => [s, onSignal(s)]); for (const [s, h] of sigs) process.on(s, h)
    let r = null
    try {
      log(`campaign ${name}: segment ${seg.index}, ${seg.fresh ? 'a new world (the scenario\'s stage)' : `resuming checkpoint ${seg.from.seq}`}, ${(sc.minutes * scale).toFixed(1)} min, ${label}`)
      const code = { commit, label, dirty }, profile = many ? { bots: bots.map(b => M.profileInfo(codeDir, b)) } : M.profileInfo(codeDir, bots[0]), deps = M.depsInfo({ codeDir, modules: e.modules, jar: e.jar, java: e.java })
      if (woodProbe) Object.assign(profile.flags, require('./lib/wood-probe').flags(woodProbe.arm))
      if (field) for (const player of profile.bots) {
        for (const key of Object.keys(player.flags)) if (/^(BRAIN_|AUTOPILOT_)/.test(key)) delete player.flags[key]
        Object.assign(player.flags, field.flags(field.arm))
      }
      if (sc.settlement) for (const player of profile.bots) Object.assign(player.flags, Settlement.flags)
      const manifest = M.runManifest({ cond: M.conditions({ sc, world, plan, timeLimitSec: sc.minutes * scale * 60, campaign: { id: seg.id, epoch: seg.epoch, from: seg.from ? seg.from.seq : null, ...(many ? { bots } : {}) } }), code, profile, deps, repeatIndex: 0, botRandom, bedVersion: VERSION, world })
      r = await runScenario({ sc, codeDir, commit, codeLabel: label, bedDir, jar: e.jar, java: e.java, modules: e.modules, vendorModules: e.vendorModules, ignoreWorld: false, keep: flag('keep'), minutesScale: scale, log, depsDiffer: C.depsDiffer(codeDir, REPO), world, manifest, botRandom, bot: bots[0], ...(many ? { bots } : {}), campaign: seg, field, woodProbe, hostCanary: flag('host-canary'), fsCanary: flag('fs-canary'), approval: opt('approve-bakery') })
    } finally {
      for (const [s, h] of sigs) process.removeListener(s, h)
      const c = r && r.campaign || {}
      seg.close({ run: r && r.id, outcome: !r ? 'error' : r.aborted ? 'aborted' : r.error ? 'error' : c.saved && c.saved.seq ? 'saved' : 'unsaved', seq: c.saved && c.saved.seq || null, seconds: r && r.seconds, stop: c.stop || null, resumeOk: c.resume ? c.resume.ok : null, reason: r && (r.aborted || r.error) || (c.saved && c.saved.reason) || null })
    }
    const c = r.campaign || {}
    show({ campaign: name, woodProbe: r.woodProbe?.status, field: r.field?.verdict, run: r.id, outcome: r.outcome, aborted: r.aborted, error: r.error, segment: c.segment, resumedFromCheckpoint: c.resumedFromCheckpoint, resume: c.resume, stop: c.stop, saved: c.saved, unsavedWorld: c.unsavedWorld, seconds: r.seconds, relaunches: r.relaunches, ...(many ? { agents: c.agents, board: c.board && { atResume: c.board.atResume && { seq: c.board.atResume.seq, head: c.board.atResume.head }, atStop: c.board.atStop && { ok: c.board.atStop.ok, seq: c.board.atStop.seq, head: c.board.atStop.head, writers: c.board.atStop.writers } }, restartEvidence: c.restartEvidence, players: r.players && Object.fromEntries(Object.entries(r.players).map(([k, v]) => [k, { pass: v.pass, failed: v.failed, flags: v.flags && v.flags.weight, deaths: v.deaths, restarts: v.restarts, requestedRestarts: v.requestedRestarts }])) } : {}), result: path.join(bedDir, 'runs', r.id, 'result.json') })
    if (field && r.field?.verdict.status !== 'pass') return r.field?.verdict.status === 'fail' ? 1 : 2
    if (c.resume && !c.resume.ok) return 1
    if (r.aborted || r.error) return 2
    if (woodProbe) return c.resume?.ok && r.woodProbe?.status && r.woodProbe.status !== 'incomplete' ? 0 : 2
    return c.saved && c.saved.seq && (!c.resume || c.resume.ok) ? 0 : 1
  } finally { release() }
}

async function campaignCmd() {
  const sub = argv[1], store = Cp.createStore({ bedDir })
  if (sub === 'status' && !(argv[2] && !argv[2].startsWith('--'))) { show(store.usage()); return 0 }
  const name = needName(argv[2])
  if (sub === 'create') {
    const sc = campaignScenarios.find(s => s.name === opt('scenario')); if (!sc) throw new Error('campaign create needs --scenario ' + campaignScenarios.map(s => s.name).join('|'))
    const set = opt('set', 'legacy'); if (set === 'acceptance') throw new Error('the held-out acceptance worlds are never used for a campaign')
    const worlds = Wd.select({ set, ids: opt('world', '').split(',').filter(Boolean), limit: 0, allowAcceptance: false })
    if (worlds.length !== 1) throw new Error(`pick exactly one world (--set legacy, or --set dev --world dev-01); ${worlds.length} matched`)
    const bots = Ag.parseBots(opt('bot', 'ozo')), agents = Ag.roster(bots)       // one bot: the bed's historic account name; two: OzoOffline and SmeoOffline
    const board = flag('board'); if (board && bots.length < 2) throw new Error('--board is for two bots playing together: --bot ozo,smeo')
    const negotiate = flag('negotiate'); if (negotiate && !board) throw new Error('--negotiate needs --board: bots trade through the shared board (issue #463, docs/NEGOTIATE.md)')
    if (sc.settlement) Settlement.validate({ bots, world: worlds[0], board, negotiate })
    const { set: _s, ...world } = worlds[0], r = CR.create(store, name, { sc, world, plan: Fx.plan(sc, world), agents, bots, board, negotiate })
    if (!r.ok) return refused(r)
    if (sc.settlement) {
      const proposal = require('./joint-bakery').describe('campaign:' + r.id + ':' + r.epoch)
      show({ created: name, proposal, build: sc.build(), next: 'After review, node tools/offline/bed.js campaign run ' + name + ' --approve-bakery ' + proposal.id })
      return 0
    }
    show({ created: name, id: r.id, scenario: sc.name, world, bot: bots.length === 1 ? bots[0] : undefined, bots: bots.length > 1 ? bots : undefined, board: board || undefined, negotiate: negotiate || undefined, agents: agents.map(a => ({ id: a.id, username: a.username })), folder: r.dir, next: `node tools/offline/bed.js campaign run ${name} --minutes 2` }); return 0
  }
  if (sub === 'wood-probe') {
    if (argv.length !== 5 || !/^[1-9]\d*$/.test(argv[3]) || !['on', 'off'].includes(argv[4])) throw Error('campaign wood-probe NAME CHECKPOINT off|on')
    return campaignRun(store, name, null, { seq: Number(argv[3]), arm: argv[4] })
  }
  if (sub === 'run') return campaignRun(store, name)
  if (sub === 'stop') { const r = CR.requestStop(store, name); if (!r.ok) return refused(r); console.log(r.running ? `stop requested: the segment (pid ${r.holder.pid}) checkpoints and ends within a few seconds` : r.reason); return 0 }
  if (sub === 'restart') { const r = CR.requestRestart(store, name, opt('agent', '').split(',').map(s => s.trim()).filter(Boolean)); if (!r.ok) return refused(r); console.log(r.running ? `restart requested for ${r.agents.join(', ')}: the segment (pid ${r.holder.pid}) restarts only those bots within a few seconds; the others keep playing` : r.reason); return 0 }
  if (sub === 'status') { const r = CR.describe(store, name); if (!r.ok) return refused(r); show(r); return 0 }
  if (sub === 'verify') { const r = store.verify(name, { deep: true }); show(r); return r.ok ? 0 : 1 }
  const guarded = (fn) => { const r = CR.exclusive(store, name, fn); if (!r.ok) return refused(r); show(r); return 0 }
  if (sub === 'cleanup') return guarded(() => store.cleanup(name))
  if (sub === 'reset') return guarded(() => store.reset(name, { confirm: opt('confirm') }))
  if (sub === 'destroy') return guarded(() => store.destroy(name, { confirm: opt('confirm') }))
  throw new Error('usage: bed.js campaign create|run|stop|restart|status|verify|cleanup|reset|destroy NAME   (see the top of this file)')
}

async function status() {
  const e = await env({ needServer: false }), pf = await G.preflight({ bedDir })
  const st = St.readJson(path.join(bedDir, 'status.json'), {})
  console.log(JSON.stringify({ bedDir, java: e.java, jar: e.jar, missing: e.missing, usableNow: pf.ok && !e.missing.length, notNow: pf.ok ? undefined : pf.reason, scenarioVersion: VERSION, ports: G.PORTS, cachedRuns: St.readJsonl(path.join(bedDir, 'run-cache.jsonl')).length, acceptanceUses: St.readJsonl(path.join(bedDir, 'acceptance-use.jsonl')).length,
    campaigns: (() => { try { return Cp.createStore({ bedDir }).usage().campaigns } catch { return null } })(), lastRun: st.lastRun || null, skipStreak: st.skip || null, verdicts: St.readJsonl(path.join(bedDir, 'verdicts.jsonl')).slice(-5).map(v => ({ at: v.at, candidate: (v.candidate || '').slice(0, 9), baseline: (v.baseline || '').slice(0, 9), verdict: v.verdict, why: v.why })) }, null, 1))
}

;(async () => {
  try {
    // campaigns are their own command: the disposable commands refuse the flag instead of ignoring it (a "--campaign" that did nothing would look like a resumed world)
    if (argv.includes('--campaign') && cmd !== 'campaign') throw new Error('--campaign is not an option of ' + cmd + ': use "bed.js campaign run NAME" (see the top of this file)')
    if (cmd === 'setup') { const j = SU.findJava(); console.log('java: ' + (j || 'NOT FOUND (needs Java 21)')); const jar = await SU.ensureJar(bedDir, { log }); console.log('jar: ' + jar + '\nRunning a scenario accepts the Minecraft EULA (https://aka.ms/MinecraftEULA) for this private localhost test server.'); process.exit(j ? 0 : 2) }
    if (cmd === 'status') { await status(); process.exit(0) }
    if (cmd === 'list') { for (const s of opt('suite') ? pickScenarios() : scenarios) console.log(`${s.name.padEnd(24)} ${String(s.minutes).padStart(2)} min  ${s.about}`); process.exit(0) }
    if (cmd === 'curriculum') { curriculumCmd(); process.exit(0) }
    if (cmd === 'run') process.exit(await manualRun())
    if (cmd === 'project-compare') process.exit(await projectRun(true))
    if (cmd === 'project') process.exit(await projectRun())
    if (cmd === 'compare') {
      const candidate = opt('candidate-dir') ? { dir: opt('candidate-dir') } : opt('candidate') ? { commit: opt('candidate') } : null
      if (!candidate) throw new Error('compare needs --candidate REF or --candidate-dir PATH')
      const list = pickScenarios()
      const r = await compare({ candidate, baseline: opt('baseline', 'origin/main'), list, repeat: Number(opt('repeat', 1)), why: opt('why', 'by hand'), worlds: pickWorlds(list), fresh: flag('fresh') })
      const out = { status: r.status, reason: r.reason, verdict: r.verdict, why: r.why, regressions: r.regressions, improvements: r.improvements, candidate: r.candidate, baseline: r.baseline, scenarios: r.scenarios, worlds: r.worlds, pairing: r.pairing, table: r.table }
      if (opt('json')) fs.writeFileSync(opt('json'), JSON.stringify(out, null, 1))
      console.log(r.table ? '\n' + r.table : `offline bed unavailable: ${r.reason}`)
      process.exit(r.status === 'worse' ? 1 : r.status === 'unavailable' ? 2 : 0)
    }
    if (cmd === 'baseline') process.exit(await baseline())
    if (cmd === 'worlds') { worldsCmd(); process.exit(0) }
    if (cmd === 'coal-field') process.exit(await coalField())
    if (cmd === 'campaign') process.exit(await campaignCmd())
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
    console.log('usage: bed.js setup | status | list | worlds | run | compare | baseline | campaign | scheduled | install-task | uninstall-task | task-status   (see the top of this file)'); process.exit(2)
  } catch (e) { console.error('offline bed: ' + (e && e.stack || e)); process.exit(2) }
})()

module.exports = { VERSION }
