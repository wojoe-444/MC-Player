// The matched experience experiment (issue #453): plan it, fork it, run the arms through an executor, and read the pairs. No server and no Minecraft in this file: an EXECUTOR plays one arm.
//
//   createPlan(opts)              declare everything before any arm runs (the frozen build, the source checkpoints, the probes, the pairs, the arm order, the seeds) -> experiment.json + its hash
//   loadPlan(expDir)              reads it back and refuses a plan whose hash no longer matches (a plan changed after data exists is not the plan that was declared)
//   run(expDir, { executor })     forks each pair, audits the fork, runs both arms, saves one result file per arm; checks the build, the plan and the sources before and after
//   analyze(expDir)               pairs, clusters, paired differences with uncertainty, the validity checks, every missing or excluded pair with its reason -> report
//   renderMarkdown(report)
//
// An executor is { name, needsGuard, run(spec, ctx) -> Promise<armResult> }. needsGuard: true for anything that starts Minecraft (the bed's guard and lock are then taken around every arm; a world
// that is up, or a bed run in progress, SUSPENDS the experiment instead of competing for the machine). The synthetic executor (lib/experience-synth.js) needs none.
//
// Layout (all inside the experiment folder, which is refused when it sits in a live game folder or in / around a source campaign):
//   experiment.json  the plan        .mc-experience.json  marker        fresh-state/  the first-life state of the frozen build
//   forks/<pair>/{fork.json, audit.json, <arm>/{state, world?, arm.json}}      results/<pair>/<arm>.json      integrity.jsonl  the checks before and after each run
'use strict'
const fs = require('fs')
const path = require('path')
const cp = require('child_process')
const F = require('./campaign-fs')
const L = require('./campaign-lock')
const Fk = require('./experience-fork')
const D = require('./experience-design')
const S = require('./experience-stats')

const PLAN_FILE = 'experiment.json', MARK = '.mc-experience.json'
const sha = Fk.sha
const iso = (now) => new Date(now()).toISOString()
const readJson = F.readJson
const pairSeed = (seed, id) => parseInt(sha(`${seed}|${id}`).slice(0, 8), 16) & 0x7fffffff
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
const armsOf = (kind) => kind === 'placebo' ? ['reset', D.PLACEBO_ARM] : ['reset', 'retained']
const forkDirOf = (expDir, pairId) => path.join(expDir, 'forks', pairId)
const resultFile = (expDir, pairId, arm) => path.join(expDir, 'results', pairId, arm + '.json')
const overlaps = (a, b) => { const x = path.resolve(a), y = path.resolve(b); return x === y || F.isInside(x, y) || F.isInside(y, x) }

// a recorded commit may be short, or carry the bed's "+changes" mark for a working copy; two commits are the same when one is a prefix of the other (at least 7 characters)
const sameCommit = (a, b) => { const x = String(a).toLowerCase().replace(/\+changes$/, ''), y = String(b).toLowerCase(); return Math.min(x.length, y.length) >= 7 && (x.startsWith(y) || y.startsWith(x)) }

// ---- the plan
function createPlan(o) {
  const now = o.now || Date.now, expDir = path.resolve(o.expDir)
  if (F.isLivePath(expDir)) throw new Error(`${expDir} is inside a live game folder`)
  if (overlaps(expDir, o.storeRoot)) throw new Error('the experiment folder may not be inside or around the campaign store it reads')
  if (fs.existsSync(expDir) && fs.readdirSync(expDir).length) throw new Error(`${expDir} is not empty; an experiment folder is created once and never reused`)
  if (!/^[0-9a-f]{40}$/i.test(o.commit || '')) throw new Error('--commit must be the full 40-character sha of the frozen build')
  const base = path.basename(path.resolve(o.buildDir))
  if (/^[0-9a-f]{40}$/i.test(base) && base.toLowerCase() !== o.commit.toLowerCase()) throw new Error(`the build folder is named ${base} but --commit is ${o.commit}`)
  const probes = (o.probes && o.probes.length ? o.probes : D.PROBES.map(p => p.id)).map(id => { const p = D.probe(id); if (!p) throw new Error(`unknown probe ${id} (have ${D.PROBES.map(x => x.id).join(', ')})`); return p })
  const repeats = o.repeats == null ? 3 : o.repeats, placebo = o.placebo || 0, seed = o.seed == null ? 1 : o.seed, bot = o.bot || 'ozo'
  for (const [k, v, min] of [['repeats', repeats, 1], ['placebo', placebo, 0], ['seed', seed, 0]]) if (!Number.isSafeInteger(v) || v < min) throw new Error(`${k} must be an integer >= ${min}`)
  if (!o.sources || !o.sources.length) throw new Error('name at least one source campaign (--source NAME[:SEQ])')
  if (new Set(o.sources.map(s => s.name)).size !== o.sources.length) throw new Error('a source campaign is listed twice: one campaign is one cluster, repeats come from --repeats')
  const build = Fk.buildDigest(o.buildDir)
  const sources = [], srcRead = []
  for (const s of o.sources) {
    const r = Fk.readSource(o.storeRoot, s.name, s.seq == null ? null : s.seq, { alive: o.alive })
    if (!r.ok) throw new Error(`${s.name}: ${r.reason}`)
    if (overlaps(expDir, r.dir)) throw new Error(`the experiment folder overlaps source campaign ${s.name}`)
    const code = r.manifest.provenance && r.manifest.provenance.code || null, fp = Fk.fingerprint(r.dir)
    sources.push({ name: s.name, seq: r.seq, dir: r.dir, manifestDigest: r.manifest.digest, clock: r.manifest.clock, world: r.manifest.world, fingerprintDigest: Fk.fingerprintDigest(fp), fingerprint: fp,
      training: { code, scenario: r.manifest.provenance && r.manifest.provenance.scenario || null, segment: r.manifest.provenance && r.manifest.provenance.segment || null },
      trainedOnFrozenBuild: code && code.commit ? sameCommit(code.commit, o.commit) && !code.dirty && !/\+changes$/.test(String(code.commit)) : null })
    srcRead.push(r)
  }
  fs.mkdirSync(expDir, { recursive: true })
  const fresh = Fk.freshState({ codeDir: o.buildDir, bot, dir: path.join(expDir, 'fresh-state'), freshStateDir: o.freshStateDir || null, workDir: path.join(expDir, '.work'), now })
  try { F.removeInside(expDir, path.join(expDir, '.work')) } catch { /* nothing was made */ }
  const transfer = o.transfer || { world: { id: 'transfer-meadow', seed: 4242, terrain: 'meadow' }, bag: {} }
  const pairs = []
  const orderOf = (id) => S.rng(pairSeed(seed, 'order|' + id))() < 0.5 ? ['reset', 'retained'] : ['retained', 'reset']
  for (const s of sources) for (const pr of probes) {
    for (let r = 1; r <= repeats; r++) { const id = `${pr.id}.${slug(s.name)}-${s.seq}.r${r}`; pairs.push({ pairId: id, kind: 'pair', probe: pr.id, source: s.name, repeat: r, cluster: `${pr.id}|${s.name}#${s.seq}`, botRandom: pairSeed(seed, id), order: orderOf(id) }) }
    for (let r = 1; r <= placebo; r++) { const id = `${pr.id}.${slug(s.name)}-${s.seq}.p${r}`; pairs.push({ pairId: id, kind: 'placebo', probe: pr.id, source: s.name, repeat: r, cluster: `placebo|${pr.id}|${s.name}#${s.seq}`, botRandom: pairSeed(seed, id), order: S.rng(pairSeed(seed, 'order|' + id))() < 0.5 ? ['reset', D.PLACEBO_ARM] : [D.PLACEBO_ARM, 'reset'] }) }
  }
  const plan = { schema: D.SCHEMA, design: D.DESIGN_VERSION, name: o.name || path.basename(expDir), createdAt: iso(now), issue: 453, seed, bot, alpha: o.alpha || S.ALPHA, minClusters: o.minClusters || 6, repeats, placebo,
    requireTrainedOnFrozen: !!o.requireTrainedOnFrozen, build: { commit: o.commit.toLowerCase(), digest: build.digest, files: build.files, dir: path.resolve(o.buildDir) },
    storeRoot: path.resolve(o.storeRoot), sources, probes: probes.map(p => ({ id: p.id, primary: p.primary, secondary: p.secondary, limitSeconds: p.limitSeconds, expected: p.expected, stage: p.stage, exposureKeys: (o.exposure && o.exposure[p.id]) || [] })),
    transfer, fresh: { hash: fresh.hash, files: Object.keys(fresh.files).length }, limits: { maxBytes: o.maxBytes || 2 * 1024 ** 3, minFreeBytes: o.minFreeBytes == null ? 5000 * 1048576 : o.minFreeBytes }, pairs }
  plan.planHash = sha(Fk.canonical({ ...plan, planHash: undefined, createdAt: undefined }))
  F.atomicWriteJson(path.join(expDir, PLAN_FILE), plan)
  F.atomicWriteJson(path.join(expDir, MARK), { marker: 'mc-experience', schema: D.SCHEMA, planHash: plan.planHash })
  return plan
}

function loadPlan(expDir) {
  const plan = readJson(path.join(expDir, PLAN_FILE)), mk = readJson(path.join(expDir, MARK))
  if (!plan || !mk || mk.marker !== 'mc-experience') throw new Error(`${expDir} is not an experiment folder (no ${PLAN_FILE})`)
  const h = sha(Fk.canonical({ ...plan, planHash: undefined, createdAt: undefined }))
  plan.planIntact = h === plan.planHash && mk.planHash === plan.planHash
  return plan
}

// ---- integrity: the frozen build, the plan and the source campaigns are what they were when declared
function integrity(expDir, plan) {
  const out = { at: new Date().toISOString(), planIntact: plan.planIntact, build: { ok: false }, sources: [] }
  try { const b = Fk.buildDigest(plan.build.dir); out.build = { ok: b.digest === plan.build.digest, digest: b.digest } } catch (e) { out.build = { ok: false, error: e.message } }
  for (const s of plan.sources) {
    let ok = false, changes = []
    try { const now = Fk.fingerprint(s.dir); changes = Fk.diffFingerprint(s.fingerprint, now); ok = !changes.length } catch (e) { changes = [{ error: e.message }] }
    out.sources.push({ name: s.name, ok, changes: changes.slice(0, 10), changeCount: changes.length })
  }
  out.ok = out.planIntact && out.build.ok && out.sources.every(s => s.ok)
  return out
}
const noteIntegrity = (expDir, rec) => fs.appendFileSync(path.join(expDir, 'integrity.jsonl'), JSON.stringify(rec) + '\n')
const readIntegrity = (expDir) => { try { return fs.readFileSync(path.join(expDir, 'integrity.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) } catch { return [] } }

// ---- running
function armSpec(plan, pair, arm, fork, forkDir) {
  const pr = plan.probes.find(p => p.id === pair.probe), dir = path.join(forkDir, arm)
  const withWorld = pr.stage.world === 'fork'
  return { schema: D.SCHEMA, pairId: pair.pairId, arm, kind: pair.kind, probe: pair.probe, stage: pr.stage, limitSeconds: pr.limitSeconds, botRandom: pair.botRandom, bot: plan.bot,
    build: { commit: plan.build.commit, digest: plan.build.digest, dir: plan.build.dir }, dir, stateDir: path.join(dir, 'state'), worldDir: withWorld ? path.join(dir, 'world') : null, newWorld: fork.newWorld || null,
    scratchDir: path.join(dir, 'scratch'), resultPath: path.join(dir, 'result.json'),
    expected: { inventory: fork.expected.inventory, worldKey: fork.expected.worldKey, stateTreeHash: fork.arms[arm].stateTreeHash, blocks: fork.expected.blocks, worldTreeHash: fork.arms[arm].worldTreeHash || null } }
}

// a fork's folders for one arm are the only place an arm may read or write; an executor receives these paths and no others
function armEnv(spec, base = process.env) {
  const env = {}
  for (const [k, v] of Object.entries(base)) if (/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|LANG|TZ|JAVA_HOME)$/i.test(k) && typeof v === 'string') env[k] = v
  Object.assign(env, { EXPERIENCE_ARM_SPEC: path.join(spec.dir, 'arm.json'), EXPERIENCE_ARM_RESULT: spec.resultPath, BOT_STATE_DIR: spec.stateDir, EXPERIENCE_ARM_DIR: spec.dir, EXPERIENCE_SCRATCH: spec.scratchDir })
  for (const k of ['EXPERIENCE_ARM_SPEC', 'EXPERIENCE_ARM_RESULT', 'BOT_STATE_DIR', 'EXPERIENCE_SCRATCH']) if (!F.isInside(spec.dir, env[k])) throw new Error(`${k} would point outside the arm's folder`)
  return env
}

function externalExecutor({ cmd, args = [], timeoutMs = 20 * 60 * 1000, spawn = cp.spawn, guardMs = 30000 }) {
  return {
    name: 'external', needsGuard: true,
    run(spec, { worldUp } = {}) {
      return new Promise((resolve) => {
        fs.mkdirSync(spec.scratchDir, { recursive: true })
        const out = fs.openSync(path.join(spec.dir, 'executor.log'), 'a')
        let child, done = false, timer, guard, force, aborted
        const finish = (r) => { if (done) return; done = true; clearTimeout(timer); clearInterval(guard); clearTimeout(force); try { fs.closeSync(out) } catch { /* closed */ } resolve(r) }
        try { const env = armEnv(spec); fs.rmSync(spec.resultPath, { force: true }); child = spawn(cmd, args, { cwd: spec.dir, env, stdio: ['ignore', out, out], windowsHide: true, shell: false }) } catch (e) { return finish({ status: 'error', reason: 'could not start the executor: ' + e.message }) }
        // Retain the bed lock until the child has actually closed.
        const stop = reason => {
          if (aborted || done || child.exitCode !== null || child.signalCode) return
          aborted = reason
          try { child.kill() } catch { /* wait for close */ }
          force = setTimeout(() => { if (!done && child.exitCode === null && !child.signalCode) try { child.kill('SIGKILL') } catch {} }, 5000)
        }
        timer = setTimeout(() => stop('executor timed out and was stopped'), timeoutMs)
        if (worldUp) guard = setInterval(() => {
          try { if (worldUp().up) stop('game detected during arm') } catch { stop('could not check game status') }
        }, guardMs)
        child.on('error', (e) => { if (!child.pid) finish({ status: 'error', reason: 'executor failed: ' + e.message }) })
        child.on('close', code => {
          if (aborted) return finish({ status: 'aborted', reason: aborted })
          const r = readJson(spec.resultPath)
          if (code !== 0 || !r) return finish({ status: 'error', reason: 'executor exited ' + code + (r ? ' with an untrusted result' : ' and wrote no result') })
          finish(r)
        })
      })
    }
  }
}

async function run(expDir, o = {}) {
  // one run at a time per experiment folder: two would audit and write the same forks
  const lk = L.acquire(path.join(path.resolve(expDir), 'experiment.lock'), { purpose: 'experiment run' })
  if (!lk.ok) return { status: 'refused', reason: `another run of this experiment is going${lk.holder ? ` (pid ${lk.holder.pid})` : ''}` }
  try { return await runLocked(expDir, o) } finally { lk.release() }
}

async function runLocked(expDir, { executor, log = () => {}, worldUp, lock, freeBytes, rerun = false, only = null, keepWorlds = false, forksOnly = false, now = Date.now, alive } = {}) {
  expDir = path.resolve(expDir)
  const plan = loadPlan(expDir)
  if (!plan.planIntact) return { status: 'refused', reason: 'the plan changed after it was declared' }
  const before = integrity(expDir, plan)
  noteIntegrity(expDir, { phase: 'before-run', ...before })
  if (!before.ok) return { status: 'refused', reason: 'integrity check failed before the run: ' + JSON.stringify({ plan: before.planIntact, build: before.build.ok, sources: before.sources.filter(s => !s.ok).map(s => s.name) }) }
  const fresh = { ...Fk.treeHash(path.join(expDir, 'fresh-state')), dir: path.join(expDir, 'fresh-state') }
  if (fresh.hash !== plan.fresh.hash) return { status: 'refused', reason: 'the fresh-state folder no longer matches the plan' }
  const rec = { ran: 0, skipped: 0, forkFailures: [], suspended: null }
  for (const pair of plan.pairs) {
    if (only && !only.includes(pair.pairId)) continue
    const arms = armsOf(pair.kind)
    // an arm with a result on file (completed, aborted or errored) is DONE: it is reported as it ended, and only --rerun plays the pair again from a fresh fork
    const have = (a) => !!readJson(resultFile(expDir, pair.pairId, a))
    if (!rerun && arms.every(have)) { rec.skipped++; continue }
    const fdir = forkDirOf(expDir, pair.pairId)
    if (rerun && fs.existsSync(fdir)) { F.removeInside(expDir, fdir); F.removeInside(expDir, path.join(expDir, 'results', pair.pairId)) }
    const sr = plan.sources.find(s => s.name === pair.source), src = Fk.readSource(plan.storeRoot, sr.name, sr.seq, { alive })
    if (!src.ok || src.manifest.digest !== sr.manifestDigest) { rec.forkFailures.push({ pairId: pair.pairId, reason: src.ok ? 'the source checkpoint is not the one planned' : src.reason }); continue }
    let fork = readJson(path.join(fdir, 'fork.json')), resumed = !!fork
    if (!fork) {
      const f = Fk.forkPair({ expDir, pair: { ...pair, probe: plan.probes.find(p => p.id === pair.probe), source: sr, exposureKeys: plan.probes.find(p => p.id === pair.probe).exposureKeys, transfer: plan.transfer }, source: src, fresh, agent: plan.bot, maxBytes: plan.limits.maxBytes, minFreeBytes: plan.limits.minFreeBytes, freeBytes, now })
      if (!f.ok) { rec.forkFailures.push({ pairId: pair.pairId, code: f.code, reason: f.reason }); log(`  ${pair.pairId}: fork failed: ${f.reason}`); continue }
      fork = f.fork
    }
    // the first audit (every arm, straight after the fork) is the one the report reads; a resumed pair audits only the arms that have not played, since a played arm's folder has changed by playing
    const pending = arms.filter(a => !have(a))
    const audit = Fk.auditFork(fdir, { fresh, arms: resumed ? pending : null })
    if (!resumed) F.atomicWriteJson(path.join(fdir, 'audit.json'), { at: iso(now), ...audit })
    else fs.appendFileSync(path.join(fdir, 'audit-resume.jsonl'), JSON.stringify({ at: iso(now), arms: pending, ok: audit.ok, failed: audit.checks.filter(c => !c.ok).map(c => c.id) }) + '\n')
    if (!audit.ok) { rec.forkFailures.push({ pairId: pair.pairId, code: 'audit', reason: audit.checks.filter(c => !c.ok).map(c => c.id).join('; ') }); log(`  ${pair.pairId}: fork audit FAILED, not run`); continue }
    if (forksOnly) { rec.forked = (rec.forked || 0) + 1; continue }
    for (const arm of pair.order) {
      if (!rerun && have(arm)) continue
      const spec = armSpec(plan, pair, arm, fork, fdir)
      F.atomicWriteJson(path.join(spec.dir, 'arm.json'), spec)
      let release = null
      if (executor.needsGuard) {
        const w = (worldUp || (() => require('./guard').worldUp({ bedDir: require('./store').defaultDir() })))()
        if (w && w.up) { rec.suspended = `Walter's world is up: ${(w.reasons || []).join('; ')}`; break }
        release = (lock || (() => require('./store').lock(require('./store').defaultDir())))()
        if (!release) { rec.suspended = 'another offline bed run is going (the bed lock is taken); the experiment yields to it'; break }
      }
      const t0 = now()
      let result, hashBefore, worldBefore
      try {
        hashBefore = Fk.treeHash(spec.stateDir).hash
        worldBefore = spec.worldDir ? Fk.treeHash(spec.worldDir).hash : null
        result = hashBefore === spec.expected.stateTreeHash && (!spec.worldDir || worldBefore === spec.expected.worldTreeHash) ? await executor.run(spec, { log, worldUp: worldUp || (() => require('./guard').worldUp({ bedDir: require('./store').defaultDir() })) }) : { status: 'error', reason: 'the arm folder changed between the fork and the launch' }
      } catch (e) { result = { status: 'error', reason: e && e.message || String(e) } } finally { if (release) release() }
      let buildAfter = null; try { buildAfter = Fk.buildDigest(plan.build.dir).digest } catch { /* recorded as null */ }
      const out = { schema: D.SCHEMA, pairId: pair.pairId, arm, probe: pair.probe, limitSeconds: spec.limitSeconds, ...result, harness: { startedAt: iso(() => t0), endedAt: iso(now), stateTreeHashBeforeRun: hashBefore, worldTreeHashBeforeRun: worldBefore, buildDigestAfterRun: buildAfter, executor: executor.name } }
      F.atomicWriteJson(resultFile(expDir, pair.pairId, arm), out)
      rec.ran++
      log(`  ${pair.pairId} ${arm}: ${out.status}${out.reason ? ' (' + out.reason + ')' : ''}`)
    }
    if (!keepWorlds && arms.every(have)) for (const a of arms) { const w = path.join(fdir, a, 'world'); if (fs.existsSync(w)) F.removeInside(expDir, w) }
    if (rec.suspended) break
  }
  const after = integrity(expDir, plan)
  noteIntegrity(expDir, { phase: 'after-run', ...after })
  return { status: rec.suspended ? 'suspended' : 'done', ...rec, integrity: after.ok, integrityDetail: after }
}

// re-audit every fork on disk from the files (the arms that have not played yet; a played arm is judged by its recorded start). -> [{ pairId, pending, ok, failed }]
function auditAll(expDir) {
  expDir = path.resolve(expDir)
  const plan = loadPlan(expDir), fresh = { ...Fk.treeHash(path.join(expDir, 'fresh-state')), dir: path.join(expDir, 'fresh-state') }, out = []
  for (const pair of plan.pairs) {
    const fdir = forkDirOf(expDir, pair.pairId)
    if (!fs.existsSync(path.join(fdir, 'fork.json'))) { out.push({ pairId: pair.pairId, forked: false }); continue }
    const pending = armsOf(pair.kind).filter(a => !readJson(resultFile(expDir, pair.pairId, a))), a = Fk.auditFork(fdir, { fresh, arms: pending })
    out.push({ pairId: pair.pairId, forked: true, pending, ok: a.ok, failed: a.checks.filter(c => !c.ok).map(c => c.id) })
  }
  return out
}

// ---- reading the pairs
const same = (a, b) => Fk.canonical(a) === Fk.canonical(b)

function evaluatePair(expDir, plan, pair) {
  const fdir = forkDirOf(expDir, pair.pairId), fork = readJson(path.join(fdir, 'fork.json')), audit = readJson(path.join(fdir, 'audit.json'))
  const arms = armsOf(pair.kind), row = { pairId: pair.pairId, probe: pair.probe, cluster: pair.cluster, kind: pair.kind, repeat: pair.repeat, excluded: null, invalidates: [], notes: [], measures: {}, memoryUses: {} }
  if (!fork) { row.excluded = 'not-run (no fork was made)'; return row }
  if (!audit || !audit.ok) { row.invalidates.push('fork-audit-failed' + (audit ? ': ' + audit.checks.filter(c => !c.ok).map(c => c.id).join('; ') : ' (no audit on file)')); return row }
  const res = {}, missing = []
  for (const a of arms) { const r = readJson(resultFile(expDir, pair.pairId, a)); if (!r) missing.push(a); else res[a] = r }
  if (missing.length) { row.excluded = `arm-missing: ${missing.join(', ')}`; return row }
  row.executors = arms.map(a => res[a].harness?.executor || 'unknown')
  const bad = arms.filter(a => res[a].status !== 'completed')
  if (bad.length) { row.excluded = 'arm-' + bad.map(a => `${a} ${res[a].status}${res[a].reason ? ' (' + res[a].reason + ')' : ''}`).join(', '); return row }
  const specs = {}
  for (const a of arms) {
    specs[a] = readJson(path.join(fdir, a, 'arm.json')) || armSpec(plan, pair, a, fork, fdir)
    const p = D.validateArmResult(res[a], specs[a])
    if (p.length) { row.excluded = `invalid-result (${a}): ${p.join('; ')}`; return row }
  }
  // the frozen build: one commit, one digest, unchanged during the arm, in every arm
  for (const a of arms) { const b = res[a].build, h = res[a].harness || {}; if (b.commit !== plan.build.commit || b.digest !== plan.build.digest || b.digestAfter !== plan.build.digest || (h.buildDigestAfterRun && h.buildDigestAfterRun !== plan.build.digest)) row.invalidates.push(`build-drift (${a})`) }
  // no learned state in a reset-side arm: the folder it started with, and what it claims to have known
  for (const a of arms) {
    const h = res[a].harness || {}
    if (res[a].start.stateTreeHash !== fork.arms[a].stateTreeHash || (h.stateTreeHashBeforeRun && h.stateTreeHashBeforeRun !== fork.arms[a].stateTreeHash)) row.invalidates.push(`state-mismatch (${a}): the arm did not start from the state it was given`)
    if (a !== 'retained') { const leaks = D.leakEvents(res[a]); if (leaks.length) row.invalidates.push(`memory-from-nowhere (${a}): used ${leaks.slice(0, 3).map(e => e.key).join(', ')} without having learned it in the run`) }
  }
  if (row.invalidates.length) return row
  // exposure: a retained arm that holds no record of the subject tests nothing
  if (pair.kind === 'pair' && fork.learned && !fork.learned.count) { row.excluded = 'no-exposure: the retained state is identical to a first life'; return row }
  if (pair.kind === 'pair' && fork.exposure) {
    if (fork.exposure.status === 'missing') { row.excluded = 'no-exposure: the retained state does not hold ' + fork.exposure.keys.filter(k => !k.found).map(k => k.key).join(', '); return row }
    if (fork.exposure.status === 'unverified') row.notes.push('exposure-unverified')
  }
  const src = plan.sources.find(s => s.name === pair.source)
  if (pair.kind === 'pair' && src.trainedOnFrozenBuild === false) { if (plan.requireTrainedOnFrozen) { row.excluded = 'trained-on-another-build'; return row } row.notes.push('trained-on-another-build') }
  if (src.trainedOnFrozenBuild === null && pair.kind === 'pair') row.notes.push('training-build-unknown')
  // matched equipment and terrain
  const [a0, a1] = arms
  const inv = (a) => res[a].start.inventory
  if (!same(inv(a0), inv(a1)) || (fork.expected.inventory && !same(inv(a0), fork.expected.inventory))) { row.excluded = 'inventory-differs'; return row }
  if (res[a0].start.worldKey !== res[a1].start.worldKey || res[a0].start.worldKey !== fork.expected.worldKey) { row.excluded = 'terrain-differs (world key)'; return row }
  const b0 = res[a0].start.blocks, b1 = res[a1].start.blocks
  if (b0 && b1 && !same(b0, b1)) { row.excluded = 'terrain-differs (block census)'; return row }
  if (fork.expected.blocks && ((b0 && !same(b0, fork.expected.blocks)) || (b1 && !same(b1, fork.expected.blocks)))) { row.excluded = 'terrain-differs (census differs from the checkpoint\'s)'; return row }
  if (!b0 || !b1) row.notes.push('terrain-by-world-hash-only')
  if (res[a0].limitSeconds !== res[a1].limitSeconds) { row.excluded = 'limit-differs'; return row }
  const pr = D.probe(pair.probe)
  for (const a of arms) {
    const x = D.extractMeasures(pr, res[a])
    if (x.problems.length) { row.excluded = `invalid-events (${a}): ${x.problems.slice(0, 2).join('; ')}`; return row }
    row.measures[a] = x.measures; row.memoryUses[a] = D.memoryUses(res[a])
  }
  return row
}

function analyze(expDir) {
  expDir = path.resolve(expDir)
  const plan = loadPlan(expDir), rows = plan.pairs.map(p => evaluatePair(expDir, plan, p))
  const log = readIntegrity(expDir), lastBefore = [...log].reverse().find(x => x.phase === 'before-run'), lastAfter = [...log].reverse().find(x => x.phase === 'after-run')
  const live = integrity(expDir, plan)
  const executors = [...new Set(rows.flatMap(row => row.executors || []))]
  const validity = {
    executors,
    planIntact: plan.planIntact,
    frozenBuild: { ok: live.build.ok && (!lastAfter || lastAfter.build.ok), digest: plan.build.digest.slice(0, 16), commit: plan.build.commit },
    sourcesUnmodified: { ok: live.sources.every(s => s.ok) && (!lastAfter || lastAfter.sources.every(s => s.ok)), per: live.sources.map(s => ({ name: s.name, ok: s.ok, changes: s.changes })) },
    runChecked: !!(lastBefore && lastAfter),
    forkAudits: { ok: rows.filter(r => r.kind).every(r => !r.invalidates.some(x => x.startsWith('fork-audit'))), failed: rows.filter(r => r.invalidates.some(x => x.startsWith('fork-audit'))).map(r => r.pairId) }
  }
  const probes = plan.probes.map(pr => {
    const d = D.probe(pr.id), mine = rows.filter(r => r.probe === pr.id), pairs = mine.filter(r => r.kind === 'pair'), pl = mine.filter(r => r.kind === 'placebo')
    const invalid = [...new Set(mine.flatMap(r => r.invalidates))]
    const ok = pairs.filter(r => !r.excluded && !r.invalidates.length)
    const clusters = [...new Set(pairs.map(r => r.cluster))]
    const names = [...new Set([pr.primary, ...pr.secondary, ...D.GUARDRAILS])]
    const measures = names.map((name, i) => {
      const dir = D.MEASURES[name].direction, byCluster = new Map()
      for (const r of ok) { const v = S.normalize(dir, r.measures.reset[name], r.measures.retained[name]); if (v !== null) (byCluster.get(r.cluster) || byCluster.set(r.cluster, []).get(r.cluster)).push(v) }
      const perCluster = [...byCluster.values()].map(S.mean)
      const sum = S.summarize(perCluster, { seed: pairSeed(plan.seed, pr.id + '|' + name) })
      const known = (a) => ok.map(r => r.measures[a][name]).filter(x => typeof x === 'number' || typeof x === 'boolean').map(Number)
      const avg = (xs) => xs.length ? S.mean(xs) : null
      const resetMean = avg(known('reset')), retainedMean = avg(known('retained'))
      return { name, role: name === pr.primary ? 'primary' : D.GUARDRAILS.includes(name) ? 'guardrail' : 'exploratory', direction: dir, what: D.MEASURES[name].what, clusters: sum.n, repeats: ok.length, summary: sum,
        retainedOnly: ok.length > 0 && resetMean === null && retainedMean !== null, resetMean, retainedMean }
    })
    // noise floor: two identical reset arms from the same start
    const plOk = pl.filter(r => !r.excluded && !r.invalidates.length), pm = D.MEASURES[pr.primary]
    const pd = plOk.map(r => S.normalize(pm.direction, r.measures.reset[pr.primary], r.measures['reset-b'][pr.primary])).filter(x => x !== null)
    const noise = { planned: pl.length, usable: plOk.length, meanAbsDiff: pd.length ? S.mean(pd.map(Math.abs)) : null, sd: S.sd(pd), nonzero: pd.filter(x => x !== 0).length }
    const uses = ok.map(r => r.memoryUses.retained), usesReset = ok.map(r => r.memoryUses.reset)
    const consult = { retainedUses: uses.reduce((a, b) => a + b, 0), resetUses: usesReset.reduce((a, b) => a + b, 0), retainedRunsWithUse: uses.filter(x => x > 0).length, runs: ok.length }
    const exposure = { verified: 0, missing: 0, unverified: 0 }
    for (const r of pairs) { const f = readJson(path.join(forkDirOf(expDir, r.pairId), 'fork.json')); if (f && f.exposure) exposure[f.exposure.status]++ }
    return { id: pr.id, title: d.title, question: d.question, expected: pr.expected, primary: pr.primary, planned: pairs.length, complete: ok.length, clusters: clusters.length, usableClusters: new Set(ok.map(r => r.cluster)).size, invalid, measures, noise, consult, exposure,
      excluded: pairs.filter(r => r.excluded).map(r => ({ pairId: r.pairId, reason: r.excluded })), notes: [...new Set(ok.flatMap(r => r.notes))] }
  })
  // Holm across the declared primary measures of the probes (one confirmatory test each)
  // The primary's verdict uses the Holm-adjusted p (four probes are four confirmatory tests); secondary measures use their raw p and are labelled exploratory.
  const prim = probes.map(p => p.measures.find(m => m.role === 'primary').summary.p), adj = S.holm(prim)
  probes.forEach((p, i) => { p.measures.find(m => m.role === 'primary').holmP = adj[i] })
  for (const p of probes) for (const m of p.measures) {
    const s = m.role === 'primary' && m.holmP != null ? { ...m.summary, p: m.holmP } : m.summary
    Object.assign(m, m.retainedOnly ? { verdict: 'descriptive', why: 'defined for the retained arm only (the reset arm has nothing to compare); read it as a description' } : S.classify(s, { alpha: plan.alpha, minClusters: plan.minClusters }))
    if (m.role === 'primary' && m.holmP != null && m.verdict !== 'inconclusive') m.why += ' (Holm-adjusted over ' + probes.length + ' primary tests)'
  }
  for (const p of probes) {                                   // an invalid probe has no verdict at all, whatever its numbers say
    if (executors.length > 1 || executors.includes('unknown') || p.invalid.length || !validity.planIntact || !validity.frozenBuild.ok || !validity.sourcesUnmodified.ok) for (const m of p.measures) { m.verdict = 'invalid'; m.why = executors.length > 1 || executors.includes('unknown') ? 'mixed or unknown executors' : p.invalid.length ? 'validity failure: ' + p.invalid[0] : 'a global integrity check failed (plan, frozen build or source campaign)' }
  }
  const incomplete = rows.filter(r => r.excluded || r.invalidates.length).map(r => ({ pairId: r.pairId, probe: r.probe, kind: r.kind, reason: r.excluded || r.invalidates.join('; '), invalidates: r.invalidates.length > 0 }))
  return { schema: D.SCHEMA, design: plan.design, name: plan.name, plan: { planHash: plan.planHash, seed: plan.seed, alpha: plan.alpha, minClusters: plan.minClusters, repeats: plan.repeats, placebo: plan.placebo, build: plan.build, pairs: plan.pairs.length,
    sources: plan.sources.map(s => ({ name: s.name, seq: s.seq, trainedOnFrozenBuild: s.trainedOnFrozenBuild, training: s.training })) }, validity, probes, incomplete, rows: rows.length }
}

// ---- the report
const f = (x) => x == null ? 'n/a' : S.fmt(x)
function renderMarkdown(rep) {
  const L = [], p = rep.plan
  L.push('Executors: ' + (rep.validity.executors.join(', ') || 'none'), '')
  if (rep.validity.executors.some(x => /synthetic/i.test(x))) L.push('**SYNTHETIC data. No gameplay conclusions.**', '')
  L.push(`# Matched experience experiment: ${rep.name}`, '', `Design ${rep.design}, issue #453. Plan ${p.planHash.slice(0, 12)}, seed ${p.seed}, ${p.sources.length} source campaign(s), ${p.pairs} planned pairs (${p.repeats} repeat(s) per cluster, ${p.placebo} placebo per probe and source).`,
    `Frozen build ${p.build.commit.slice(0, 12)}, digest ${p.build.digest.slice(0, 12)}. Positive differences mean **retained memory helped**; every difference is retained against reset on the same checkpoint, world and bag.`, '')
  const v = rep.validity, mark = (ok) => ok ? 'pass' : '**FAIL**'
  L.push('## Validity', '', '| check | result |', '| --- | --- |',
    `| plan unchanged since it was declared | ${mark(v.planIntact)} |`, `| frozen build unchanged (digest checked before and after every arm) | ${mark(v.frozenBuild.ok)} |`,
    `| source campaigns not modified (every file's size and mtime) | ${mark(v.sourcesUnmodified.ok)}${v.sourcesUnmodified.per.filter(s => !s.ok).map(s => ` ${s.name}: ${s.changes.length} change(s)`).join(';')} |`,
    `| fork audits (no learned state in the reset arm, same world bytes, same bag) | ${mark(v.forkAudits.ok)}${v.forkAudits.failed.length ? ' ' + v.forkAudits.failed.join(', ') : ''} |`,
    `| integrity checked around a run | ${v.runChecked ? 'yes' : '**no run has been checked**'} |`, '')
  L.push('## Results', '', `Unit of evidence: a cluster (one source checkpoint for one probe); repeats are averaged inside it. With ${rep.probes.length} primary test(s) under Holm, a finding needs at least ${S.clustersNeeded(rep.probes.length, rep.plan.alpha)} clusters, every one differing the same way; the plan's own minimum is ${rep.plan.minClusters}.`, '')
  for (const pr of rep.probes) {
    L.push(`### ${pr.title} (\`${pr.id}\`)`, '', `${pr.question} Expected before the data: **${pr.expected}**. Decided by \`${pr.primary}\` alone.`, '',
      `Pairs: ${pr.complete}/${pr.planned} complete in ${pr.usableClusters}/${pr.clusters} cluster(s). Exposure of the retained arm to the subject: ${pr.exposure.verified} verified, ${pr.exposure.missing} missing, ${pr.exposure.unverified} unverified.` +
      ` Memory consulted in ${pr.consult.retainedRunsWithUse}/${pr.consult.runs} retained runs (${pr.consult.retainedUses} uses); reset arms used ${pr.consult.resetUses} (must be 0 unless learned in the run).`)
    if (pr.invalid.length) L.push('', `**INVALID: ${pr.invalid.join(' | ')}**`)
    if (pr.consult.runs && !pr.consult.retainedUses) L.push('', '> The retained arm never consulted its memory in these runs: a difference (or none) cannot be attributed to memory.')
    if (pr.noise.usable) L.push('', `Noise floor (reset against an identical reset, ${pr.noise.usable} usable): mean absolute difference ${f(pr.noise.meanAbsDiff)}, sd ${f(pr.noise.sd)}, ${pr.noise.nonzero} nonzero. An effect inside this is not distinguishable from the bot's own run-to-run variation.`)
    else if (pr.noise.planned) L.push('', `Noise floor: ${pr.noise.planned} placebo pair(s) planned, none usable.`)
    else L.push('', 'Noise floor: not measured (no placebo pairs planned).')
    L.push('', '| measure | role | clusters | reset mean | retained mean | paired difference (mean, 95% CI) | wins/losses/ties | p | Holm p | reading |', '| --- | --- | ---: | ---: | ---: | --- | --- | ---: | ---: | --- |')
    for (const m of pr.measures) {
      const s = m.summary
      L.push(`| ${m.name} | ${m.role} | ${m.clusters} | ${f(m.resetMean)} | ${f(m.retainedMean)} | ${s.n ? f(s.mean) + (s.ci95 ? ` [${f(s.ci95[0])}, ${f(s.ci95[1])}]` : ' [no interval: < 3 clusters]') : 'n/a'} | ${s.wins}/${s.losses}/${s.ties} | ${s.p == null ? 'n/a' : s.p.toFixed(4)} | ${m.holmP == null ? '' : m.holmP.toFixed(4)} | **${m.verdict}**: ${m.why} |`)
    }
    if (pr.excluded.length) L.push('', `Excluded pairs: ${pr.excluded.map(e => `${e.pairId} (${e.reason})`).join('; ')}.`)
    if (pr.notes.length) L.push('', `Notes: ${pr.notes.join(', ')}.`)
    L.push('')
  }
  const neg = []
  for (const pr of rep.probes) for (const m of pr.measures) if (['hurt', 'leans-hurt', 'null', 'inconclusive'].includes(m.verdict) || (m.verdict === 'invalid')) neg.push(`- \`${pr.id}\` / ${m.name} (${m.role}): **${m.verdict}**, ${m.why}`)
  L.push('## Null, negative and inconclusive readings (all of them, whatever their direction)', '', ...(neg.length ? neg : ['- none. That is not evidence that none exist: it means every reading above was a confirmed help.']), '')
  L.push('## Missing, excluded or invalid pairs', '', ...(rep.incomplete.length ? rep.incomplete.map(i => `- ${i.pairId}${i.kind === 'placebo' ? ' (placebo)' : ''}: ${i.reason}${i.invalidates ? ' **(invalidates its probe)**' : ''}`) : ['- none']), '')
  L.push('## Reading this', '', '- Only a `helped` or `hurt` reading is a finding: the sign test is under alpha and the bootstrap interval excludes 0. `leans-*` is a direction the data cannot separate from noise; `inconclusive` means too few clusters; `null` means enough clusters and no difference.',
    '- Secondary measures are exploratory and uncorrected. Guardrails (deaths, rule breaches) are read beside the primary: a gain bought with either is not a gain.',
    '- One source campaign is one cluster. Repeats cut the bot\'s run-to-run noise, not the dependence on one world and one history; only more distinct campaigns raise the cluster count.', '')
  return L.join('\n')
}

module.exports = { PLAN_FILE, createPlan, loadPlan, integrity, auditAll, armSpec, armEnv, externalExecutor, run, evaluatePair, analyze, renderMarkdown, resultFile, forkDirOf, pairSeed, armsOf }
