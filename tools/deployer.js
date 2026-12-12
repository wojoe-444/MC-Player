#!/usr/bin/env node
// The deployer (docs/HILLCLIMB-INSIGHTS.md item 9): get `main` onto the live bots without Walter copying files, and take a deploy back when the bots get worse.
// It touches only the code folder it is given (a git clone that exists to be deployed to) and writes records next to the bots; it never edits the world,
// never installs the app, and never runs two bots differently (no A/B between bots: each bot is compared with ITS OWN previous hours).
//
//   node tools/deployer.js deploy --code <clone> [--runtime <dir>]... [--test-cmd "npm test"] [--no-tests] [--no-install] [--restart-cmd "<cmd>"] [--dry-run]
//   node tools/deployer.js judge  --code <clone> [--runtime <dir>]... [--min-minutes 40]
//   node tools/deployer.js status --code <clone>
//
// deploy: fetch origin/main; stop if the clone has local changes (drift is reported, never overwritten); run the tests on the candidate commit in a scratch
//         worktree (merge on green); fast-forward the clone; then tell the bots: only brain/autopilot/*.js (the files ap.reload() re-reads) hot-reloads through
//         brain/state/ap-cmd.js in every --runtime folder, anything else asks for a restart (--restart-cmd, else a restart-needed.json in each runtime folder,
//         which the bot's supervisor, run.js, acts on within 15 seconds). When package.json changed, `npm install` runs in the clone first.
// judge:  for the latest deploy, once --min-minutes (default 40, about two in-game days) have passed, compare the weighted flags per hour since the deploy with the
//         same-length window before it, per runtime folder. Clearly worse (at least 1.5x and 6 more weighted flags; high = 3, med = 1) puts the clone back on the
//         previous commit, marks the commit bad (it is not redeployed until main moves on) and reloads or restarts the same way.
//         --offline-dir <dir> (the offline test bed's folder, tools/offline): when NO bot played for most of the window (offline all along), the live numbers say
//         nothing, so the bed's verdict on the deployed commit is used instead (it is asked for one through <dir>/requests.jsonl, and the deploy waits up to 6 h
//         for it). A live verdict always wins when any bot played. Without --offline-dir, or without the folder, judge works exactly as before.
// Records: <code>/deploys.jsonl (one line per deploy / revert / judge verdict), <code>/deploy-bad.json.  All plain git and files; no network except `git fetch`.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync, spawnSync } = require('child_process')

const RELOADABLE = new Set(['hallway.js', 'skills.js', 'mining.js', 'goals.js', 'plan.js', 'memory.js', 'think.js', 'watchdog.js', 'commit.js', 'daylight.js', 'advise.js'].map(f => 'brain/autopilot/' + f))
const WEIGHT = { high: 3, med: 1, low: 0 }

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 }).toString().trim()

// Pure: what a set of changed files needs from a running bot.
function classify(files) {
  const f = files.filter(Boolean)
  const reloadOnly = f.length > 0 && f.every(x => RELOADABLE.has(x) || /\.(md|txt)$/.test(x) || x.startsWith('docs/') || x.startsWith('test/') || x.startsWith('tools/') || x.startsWith('.claude/'))
  const touchesBot = f.some(x => RELOADABLE.has(x))
  const installNeeded = f.includes('package.json') || f.includes('package-lock.json')
  const inert = f.length > 0 && f.every(x => /\.(md|txt)$/.test(x) || x.startsWith('docs/') || x.startsWith('test/') || x.startsWith('tools/') || x.startsWith('.claude/'))
  return { action: f.length === 0 || inert ? 'none' : reloadOnly && touchesBot ? 'reload' : 'restart', installNeeded }
}

// Pure: weighted flags in [from, to) from flags.jsonl lines ({ at: ISO, sev })
function weigh(lines, from, to) {
  let w = 0, n = 0
  for (const l of lines) { const t = Date.parse(l.at); if (t >= from && t < to) { w += WEIGHT[l.sev] ?? 1; n++ } }
  return { weight: w, count: n }
}

// Pure: is the window after a deploy clearly worse than the same-length window before it?
function verdict({ deployedAt, now, before, after, minMs = 40 * 60000 }) {
  const waited = now - deployedAt
  if (waited < minMs) return { verdict: 'wait', waitedMin: Math.round(waited / 60000), needMin: Math.round(minMs / 60000) }
  const worse = after.weight >= 1.5 * before.weight && after.weight - before.weight >= 6
  return { verdict: worse ? 'worse' : 'ok', before: before.weight, after: after.weight, windowMin: Math.round(waited / 60000) }
}

// Pure: how many minutes of [from, to) a bot was actually playing, read from its own records: brain/runlog's steps.jsonl (a line per autopilot step change, `t` in ms)
// and its flags. Counted in 10-minute buckets that have any line. A bot that was offline has none, and its flags-per-hour of zero would otherwise read as "ok".
function liveMinutes(stepLines, flagLines, from, to, bucketMs = 10 * 60000) {
  const b = new Set()
  const add = (t) => { if (t >= from && t < to) b.add(Math.floor((t - from) / bucketMs)) }
  for (const l of stepLines || []) add(Number(l.t))
  for (const l of flagLines || []) add(Date.parse(l.at))
  return Math.round(b.size * bucketMs / 60000)
}
const LIVE_SHARE = 0.5                 // under half the window with any sign of play: no live verdict
const OFFLINE_WAIT_MS = 6 * 3600000    // how long a deploy waits for an offline verdict before it is judged the old way

function readJsonl(file) { try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) } catch { return [] } }
function readJson(file, d) { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return d } }
const record = (code, rec) => fs.appendFileSync(path.join(code, 'deploys.jsonl'), JSON.stringify({ t: Date.now(), ...rec }) + '\n')
const flagsOf = (runtime) => readJsonl(path.join(runtime, 'brain', 'state', 'telemetry', 'flags.jsonl'))
// null when the bot's code is older than brain/runlog (no step log at all): then nothing can be said about live time, and the judge works as it always did
const stepsOf = (runtime) => { const f = path.join(runtime, 'brain', 'state', 'runlog', 'steps.jsonl'); return fs.existsSync(f) ? readJsonl(f) : null }
// the offline bed's records (tools/offline/lib/store.js), when its folder exists; null otherwise, and then the judge is exactly what it was before the bed
function offlineStore(dir) {
  if (!dir || !fs.existsSync(dir)) return null
  try { const s = require(path.join(__dirname, 'offline', 'lib', 'store.js')); return { verdictFor: (to, from) => s.verdictFor(dir, to, from), request: (rec) => s.request(dir, rec) } } catch { return null }
}

// Tell the running bots: reload through the eval channel, or restart (command, else a note for the supervisor)
function notify(code, runtimes, action, why, { restartCmd, dryRun } = {}) {
  const done = []
  if (action === 'none' || dryRun) return done
  if (action === 'reload') {
    for (const rt of runtimes) {
      try { const f = path.join(rt, 'brain', 'state', 'ap-cmd.js'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, "return bot._ap && bot._ap.reload ? bot._ap.reload() : 'no autopilot'\n"); done.push('reload ' + rt) } catch (e) { done.push('reload failed ' + rt + ': ' + e.message) }
    }
    return done
  }
  if (restartCmd) { const r = spawnSync(restartCmd, { shell: true, cwd: code, timeout: 120000 }); done.push(`restart-cmd exit ${r.status}`) }
  else for (const rt of runtimes.length ? runtimes : [code]) {
    try { fs.mkdirSync(rt, { recursive: true }); fs.writeFileSync(path.join(rt, 'restart-needed.json'), JSON.stringify({ at: new Date().toISOString(), why, commit: git(code, 'rev-parse', '--short=9', 'HEAD') }, null, 1)); done.push('restart-needed.json in ' + rt) } catch (e) { done.push('could not write restart note: ' + e.message) }
  }
  return done
}

// A scratch checkout borrows the clone's node_modules through a link (a junction on Windows). `git worktree remove --force` and a recursive delete can follow that
// link and empty the real folder: on 2026-11-11 the first two deploy runs deleted 20 packages out of the live bots' node_modules. Take the link off first, and only
// delete the tree when no link is left. -> true when it is safe to delete what is around it.
function dropLink(p) {
  try { if (!fs.lstatSync(p).isSymbolicLink()) return true } catch { return true }
  try { fs.unlinkSync(p) } catch { try { fs.rmdirSync(p) } catch { /* checked below */ } }
  try { fs.lstatSync(p); return false } catch { return true }
}

function runTests(code, commit, testCmd) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-'))
  try {
    git(code, 'worktree', 'add', '--detach', dir + '/wt', commit)
    // (a junction on Windows: a plain directory symlink needs admin rights there)
    try { if (fs.existsSync(path.join(code, 'node_modules'))) fs.symlinkSync(path.join(code, 'node_modules'), path.join(dir, 'wt', 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir') } catch { /* tests will say */ }
    const r = spawnSync(testCmd, { shell: true, cwd: path.join(dir, 'wt'), timeout: 30 * 60000, encoding: 'utf8' })
    return { ok: r.status === 0, status: r.status, tail: String(r.stdout || '').split('\n').filter(Boolean).slice(-6).join('\n') + String(r.stderr || '').slice(-300) }
  } finally {
    if (dropLink(path.join(dir, 'wt', 'node_modules'))) { try { git(code, 'worktree', 'remove', '--force', dir + '/wt') } catch { /* leave it */ } try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
  }
}

function deploy(o) {
  const code = o.code, remote = o.remote || 'origin', branch = o.branch || 'main', runtimes = o.runtimes || []
  const out = { steps: [] }
  const step = (s) => { out.steps.push(s); if (o.log) o.log(s) }
  const dirty = git(code, 'status', '--porcelain', '--untracked-files=no')
  if (dirty) { step('drift: the clone has local changes, nothing deployed:\n' + dirty); out.result = 'drift'; record(code, { event: 'refused', why: 'drift', files: dirty.split('\n').length }); return out }
  git(code, 'fetch', '-q', remote, branch)
  const from = git(code, 'rev-parse', 'HEAD'), to = git(code, 'rev-parse', `${remote}/${branch}`)
  if (from === to) { step('already at ' + to.slice(0, 9)); out.result = 'current'; return out }
  try { git(code, 'merge-base', '--is-ancestor', from, to) } catch { step('the clone is not an ancestor of ' + remote + '/' + branch + ' (local commits?): nothing deployed'); out.result = 'diverged'; record(code, { event: 'refused', why: 'diverged' }); return out }
  const bad = readJson(path.join(code, 'deploy-bad.json'), { commits: [] })
  if (bad.commits.includes(to)) { step(to.slice(0, 9) + ' was taken back earlier; waiting for main to move on'); out.result = 'bad'; return out }
  const files = git(code, 'diff', '--name-only', from, to).split('\n').filter(Boolean)
  const kind = classify(files)
  step(`candidate ${to.slice(0, 9)}: ${files.length} file(s) changed, needs: ${kind.action}${kind.installNeeded ? ' + npm install' : ''}`)
  if (o.tests !== false) {
    const t = runTests(code, to, o.testCmd || 'npm test')
    step(t.ok ? 'tests green' : 'tests FAILED, not deploying:\n' + t.tail)
    if (!t.ok) { out.result = 'red'; record(code, { event: 'refused', why: 'tests', to: to.slice(0, 9), tail: t.tail.slice(-300) }); return out }
  }
  if (o.dryRun) { step('dry run: would fast-forward and ' + kind.action); out.result = 'dry-run'; return out }
  git(code, 'merge', '--ff-only', `${remote}/${branch}`)
  // new dependencies go in before any bot is told to restart, or it restarts into a missing module (--no-install leaves it to a person)
  if (kind.installNeeded && o.install !== false) {
    const r = spawnSync(o.installCmd || 'npm install --no-audit --no-fund', { shell: true, cwd: code, timeout: 15 * 60000, encoding: 'utf8' })
    step(r.status === 0 ? 'npm install done' : 'npm install FAILED (the bots are still told to restart; a missing module will show in join.log): ' + String(r.stderr || r.stdout || '').slice(-300))
    out.install = r.status === 0
  }
  const actions = notify(code, runtimes, kind.action, `${files.length} files changed: ${files.slice(0, 5).join(', ')}`, o)
  record(code, { event: 'deploy', from: from.slice(0, 9), to: to.slice(0, 9), files: files.length, action: kind.action, installNeeded: kind.installNeeded, runtimes, actions })
  step(`deployed ${from.slice(0, 9)} -> ${to.slice(0, 9)}${kind.installNeeded && o.install === false ? ' (package files changed: run npm install, then restart)' : ''}; ${actions.join('; ') || 'no bot action needed'}`)
  if (kind.installNeeded && o.install === false) notify(code, runtimes, 'restart', 'package files changed: npm install first', { ...o, restartCmd: null })
  out.result = 'deployed'; out.from = from; out.to = to; out.action = kind.action
  return out
}

function judge(o) {
  const code = o.code, runtimes = o.runtimes || [], now = o.now || Date.now()
  const recs = readJsonl(path.join(code, 'deploys.jsonl'))
  const dep = [...recs].reverse().find(r => r.event === 'deploy')
  if (!dep) return { result: 'no deploy yet' }
  if (recs.some(r => (r.event === 'verdict' || r.event === 'revert') && r.deployT === dep.t)) return { result: 'already judged' }
  const deployedAt = dep.t, win = now - deployedAt
  const per = runtimes.map(rt => {
    const fl = flagsOf(rt), st = stepsOf(rt); const after = weigh(fl, deployedAt, now), before = weigh(fl, deployedAt - win, deployedAt)
    return { runtime: rt, ...verdict({ deployedAt, now, before, after, minMs: (o.minMinutes ?? 40) * 60000 }), liveMin: st ? liveMinutes(st, fl, deployedAt, now) : null }
  })
  if (!per.length) return { result: 'no runtime folders given', deploy: dep }
  if (per.some(p => p.verdict === 'wait')) return { result: 'wait', per }
  // No bot was playing for most of the window (all offline): the live numbers say nothing. A verdict from the offline bed stands in when there is one; while
  // there is none the deploy waits for it (up to OFFLINE_WAIT_MS, then it is judged the old way). A live verdict always wins: this only applies when NO bot played.
  // Without the bed's folder (--offline-dir) none of this runs.
  const off = offlineStore(o.offlineDir)
  const noLive = per.every(p => p.liveMin != null && p.liveMin < LIVE_SHARE * win / 60000)
  let source = 'live', offline = null
  if (off && noLive) {
    offline = off.verdictFor(dep.to, dep.from)
    if (!offline) {
      try { off.request({ to: dep.to, from: dep.from, why: 'the live bots were offline for the judging window' }) } catch { /* the bed picks up main anyway */ }
      if (now - deployedAt < OFFLINE_WAIT_MS) return { result: 'wait', reason: 'the live bots were offline: waiting for the offline test bed\'s verdict', per }
    } else source = 'offline'
  }
  const worse = source === 'offline' ? (offline.verdict === 'worse' ? per : []) : per.filter(p => p.verdict === 'worse')
  const offRec = offline ? { source, offline: { verdict: offline.verdict, why: offline.why, baseline: String(offline.baseline || '').slice(0, 9), at: offline.at } } : (off && noLive ? { source, noLiveEvidence: true } : {})
  if (!worse.length) { record(code, { event: 'verdict', deployT: dep.t, to: dep.to, verdict: 'ok', per, ...offRec }); return { result: 'ok', per, ...offRec } }
  // the same bot, clearly worse than its own previous hours: put the clone back (no local work lives in it: deploy refuses a dirty clone)
  const bad = readJson(path.join(code, 'deploy-bad.json'), { commits: [] })
  const full = git(code, 'rev-parse', dep.to), prev = git(code, 'rev-parse', dep.from)
  if (!bad.commits.includes(full)) bad.commits.push(full)
  fs.writeFileSync(path.join(code, 'deploy-bad.json'), JSON.stringify(bad, null, 1))
  if (!o.dryRun) git(code, 'reset', '--hard', prev)
  const files = git(code, 'diff', '--name-only', prev, full).split('\n').filter(Boolean)
  const actions = notify(code, runtimes, classify(files).action === 'none' ? 'none' : classify(files).action, 'reverted ' + dep.to, o)
  record(code, { event: 'revert', deployT: dep.t, from: dep.to, to: dep.from, per, actions, ...offRec })
  return { result: 'reverted', per, actions, ...offRec }
}

function status(o) {
  const recs = readJsonl(path.join(o.code, 'deploys.jsonl'))
  let head = null; try { head = git(o.code, 'rev-parse', '--short=9', 'HEAD') } catch { /* not a clone */ }
  return { head, bad: readJson(path.join(o.code, 'deploy-bad.json'), { commits: [] }).commits.map(c => c.slice(0, 9)), last: recs.slice(-5) }
}

function parseArgs(argv) {
  const o = { runtimes: [], cmd: argv[0] }
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i], v = () => argv[++i]
    if (a === '--code') o.code = path.resolve(v()); else if (a === '--runtime') o.runtimes.push(path.resolve(v()))
    else if (a === '--test-cmd') o.testCmd = v(); else if (a === '--no-tests') o.tests = false; else if (a === '--no-install') o.install = false
    else if (a === '--restart-cmd') o.restartCmd = v(); else if (a === '--dry-run') o.dryRun = true
    else if (a === '--min-minutes') o.minMinutes = +v(); else if (a === '--offline-dir') o.offlineDir = path.resolve(v()); else if (a === '--branch') o.branch = v(); else if (a === '--remote') o.remote = v()
  }
  return o
}

if (require.main === module) {
  const o = parseArgs(process.argv.slice(2)); o.log = (s) => console.log(s)
  if (!o.code || !['deploy', 'judge', 'status'].includes(o.cmd)) { console.error('usage: node tools/deployer.js deploy|judge|status --code <clone> [--runtime <dir>]... (see the header of this file)'); process.exit(2) }
  try { const r = o.cmd === 'deploy' ? deploy(o) : o.cmd === 'judge' ? judge(o) : status(o); if (o.cmd !== 'deploy') console.log(JSON.stringify(r, null, 1)); process.exit(o.cmd === 'deploy' && ['red', 'drift', 'diverged'].includes(r.result) ? 1 : 0) } catch (e) { console.error('deployer: ' + e.message); process.exit(1) }
}

// Explicit sandbox adapter only. Never call deploy/judge or the offline cache.
// Stage provisionally, verify the actual checkout, and restore on every hold
// or exception. Failed restoration is a hard error, never a successful revert.
function sandboxVerdict(box, pins, evidence) {
  const { decide } = require('./offline/lib/repair-gate')
  const baseline = box.current()
  if (baseline !== evidence?.binding?.baseline) return { verdict: 'incomplete', promote: false, why: 'sandbox baseline drift' }
  let keep = false
  try {
    box.stage()
    const staged = box.current()
    const decision = decide(pins, evidence, staged)
    keep = decision.promote && box.current() === evidence.binding.candidate
    if (decision.promote && !keep) throw Error('sandbox candidate drift')
    return { ...decision, staged, rolledBack: !keep }
  } finally {
    if (!keep) {
      box.restore()
      if (box.current() !== baseline) throw Error('sandbox rollback failed')
    }
  }
}

module.exports = { sandboxVerdict, dropLink, classify, weigh, verdict, liveMinutes, deploy, judge, status, RELOADABLE, LIVE_SHARE, OFFLINE_WAIT_MS }
