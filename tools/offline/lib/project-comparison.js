'use strict'
// Development suite only. The staged bot never receives this module or the run plan.
const fs = require('fs')
const path = require('path')
const M = require('./manifest')
const Fx = require('./fixture')
const PT = require('./project-trial')
const { LEGACY_WORLD: world } = require('../worlds')
const { arms, limits } = require('../../../brain/autopilot/projectstrategy')
const cap = limits.maxCalls * limits.reserveMicros
const kinds = { shortage: 'source', restart: 'roof', detour: 'route' }

function plan({ commit, profile, deps, bedVersion }) {
  const runs = []
  for (const root of ['observatory','mining-base']) for (const mode of Object.keys(kinds)) {
    const sc = PT.scenario(root, mode)
    const cond = M.conditions({ sc, world, plan: Fx.plan(sc,world), timeLimitSec: 900 })
    cond.project = { version: 1, mode, permit: sc.projectTrial.permit, suite: 'development',
      provider: 'fake-last-v1', budgetUSD: 0, simulatedCapMicros: cap, limits }
    const offset = (runs.length / 3) % 3
    for (const arm of [...arms.slice(offset),...arms.slice(0,offset)]) {
      const manifest = M.runManifest({ cond, code: { commit, label: 'HEAD' }, deps, world, botRandom: 7,
        profile: { ...profile, flags: { ...PT.FLAGS, OFFLINE_PROJECT_ARM: arm } }, bedVersion, fresh: true })
      runs.push({ root, mode, arm, manifest })
    }
  }
  return { suite: 'development', budgetUSD: 0, simulatedCapMicros: cap * runs.length / 3, runs }
}

// Rebuild the expected slot before launching, including profile hashes and the fixture.
function validate({ sc, codeDir, manifest, commit }) {
  const profile = { ...M.profileInfo(codeDir,'ozo'),
    effective: PT.profile(JSON.parse(fs.readFileSync(path.join(codeDir,'bots/ozo/profile.json')))) }
  const design = plan({ commit, profile, deps: manifest.dependencies, bedVersion: manifest.bedVersion })
  if (!design.runs.some(slot => slot.manifest.conditions.scenario === sc.name &&
      M.canonical(slot.manifest) === M.canonical(manifest))) throw Error('unmatched project comparison manifest')
}

function evidence(file, arm) {
  try {
    const rows = fs.readFileSync(file,'utf8').trim().split('\n').map(s => JSON.parse(s))
    if (rows.some(r => r.arm !== arm || !['reserve','dispatch','choice','provider'].includes(r.event))) return null
    const charges = rows.filter(r => r.event === 'reserve')
    const calls = rows.filter(r => r.event === 'dispatch').length
    const choices = rows.filter(r => r.event === 'choice')
    if (calls > charges.length || charges.some((r,i) => r.call !== i+1 || r.micros !== limits.reserveMicros) ||
        choices.some(c => !Object.values(kinds).includes(c.kind) ||
          !Number.isInteger(c.index) || !c.options[c.index] || !Number.isFinite(c.decisionMs) || c.decisionMs < 0)) return null
    return { arm, provider: arm === 'model' ? 'fake-last-v1' : 'none', calls, reservations: charges.length,
      reservedMicros: charges.length * limits.reserveMicros, costUSD: 0, choices,
      providerEvents: rows.filter(r => r.event === 'provider') }
  } catch { return null }
}

function distribution(a) {
  if (!a.length) return null
  a.sort((x,y) => x-y)
  return { n: a.length, median: a[Math.ceil(a.length/2)-1], p95: a[Math.ceil(.95*a.length)-1] }
}

// Paired differences are in [-1,1]. Two two-sided contrasts, family error <= .05
// under independent sampling of projects. These six fixed controls are descriptive only.
function contrast(d) {
  if (!d.length) return null
  const delta = d.reduce((a,b) => a+b,0) / d.length
  const radius = Math.sqrt(2*Math.log(80)/d.length)
  return { n: d.length, wins: d.filter(x => x > 0).length, losses: d.filter(x => x < 0).length,
    delta, bounds95: [Math.max(-1,delta-radius), Math.min(1,delta+radius)] }
}

// Freeze the evidence required for each comparison. A truncated result can
// still have pass=true and all of its remaining checks green.
function requiredChecks(root, mode) {
  const mine = root === 'mining-base'
  return [
    'exact shell, entry and interior',
    ...['cobblestone', 'oak_planks', mine ? 'chest' : 'glass'].map(item => 'placed ' + item + ' once per cell'),
    'crafted planks',
    mine ? 'crafted storage and deposited one ore' : 'clear sky above viewing glass',
    'checkpoint belongs to this run', 'real picker ran project', 'active use sampled by server',
    'ten eligible seconds and completion within budget', 'no deaths or high severity flags', 'no unapproved mining',
    { shortage: 'recovered missing timber', detour: 'crossed after route changed', restart: 'resumed partial build in new process' }[mode]
  ]
}

function report(design, results) {
  const rows = [], seen = new Set()
  for (const { root, mode, arm, manifest } of design.runs) {
    const row = { root, mode, arm, runKey: manifest.runKey }
    rows.push(row)
    const hits = results.filter(r => r?.manifest?.runKey === row.runKey)
    if (hits.length !== 1) { row.missing = hits.length ? 'duplicate' : 'missing'; continue }
    const [r] = hits
    row.id = r.id
    row.outcome = r.outcome
    row.error = r.error || r.aborted
    if (!r.id || seen.has(r.id) || M.canonical(r.manifest) !== M.canonical(manifest) ||
        r.commit !== manifest.code.commit || r.scenario !== manifest.conditions.scenario || r.depsDiffer) {
      row.missing = 'mismatch'; continue
    }
    seen.add(r.id)
    const e = r.project?.strategy
    if (e?.arm === arm) {
      row.reservedMicros = e.reservedMicros
      row.overBudget = e.reservedMicros > (arm === 'model' ? cap : 0) || e.costUSD !== 0
    }
    const expected = requiredChecks(root, mode)
    if (!Fx.COUNTS(r.outcome) || Fx.outcome(r) !== r.outcome || !r.fixture?.ok ||
        !Array.isArray(r.checks) || r.checks.length !== expected.length ||
        !expected.every(id => r.checks.some(c => c?.id === id && typeof c.ok === 'boolean')) ||
        r.pass !== r.checks.every(c => c.ok) || !Number.isInteger(r.flags?.count)) {
      row.missing = 'unscored'; continue
    }
    row.pass = r.pass
    row.seconds = r.seconds
    row.failed = r.checks.filter(c => !c.ok).map(c => c.id)
    row.flags = r.flags
    row.breaches = row.failed.filter(id => ['no deaths or high severity flags','no unapproved mining'].includes(id))
    if (e?.arm !== arm || e.provider !== (arm === 'model' ? 'fake-last-v1' : 'none') ||
        e.reservedMicros !== e.reservations * limits.reserveMicros || e.calls > e.reservations || !Number.isSafeInteger(e.calls) || e.calls < 0 ||
        !e.choices?.length || !e.choices.some(c => c.kind === kinds[mode] &&
          (mode !== 'restart' || (r.project.interrupt?.pid && c.pid && c.pid !== r.project.interrupt.pid))) ||
        (arm === 'model' && !e.calls)) row.instrumentationMissing = true
    else row.metrics = e
  }
  const matched = []
  for (let i = 0; i < rows.length; i += 3) {
    const group = rows.slice(i,i+3)
    // Keep failures before the first choice in the assigned arm. Missing traces veto interpretation.
    if (group.length === 3 && group.every(r => !r.missing)) matched.push(Object.fromEntries(group.map(r => [r.arm,r])))
  }
  const summaries = {}
  for (const arm of arms) {
    const runs = rows.filter(r => r.arm === arm)
    const scored = runs.filter(r => !r.missing), successes = scored.filter(r => r.pass).length
    const choices = scored.flatMap(r => r.metrics?.choices || [])
    const waits = scored.flatMap(r => r.metrics?.providerEvents || []).map(r => r.ms).filter(Number.isFinite)
    const fallbacks = choices.filter(c => c.fallback)
    const reservedMicros = runs.reduce((n,r) => n+(r.reservedMicros || 0),0)
    const complete = runs.length > 0 && runs.every(r => !r.missing && !r.instrumentationMissing && !r.overBudget)
    summaries[arm] = { planned: runs.length, scored: scored.length, successes,
      completion: scored.length ? successes/scored.length : null, complete,
      breaches: scored.reduce((n,r) => n+r.breaches.length,0), flags: scored.reduce((n,r) => n+r.flags.count,0),
      calls: scored.reduce((n,r) => n+(r.metrics?.calls || 0),0),
      schedulerWaitMs: distribution(choices.map(c => c.waitMs).filter(n => n > 0)),
      overrides: choices.filter(c => arm === 'model' && !c.fallback && c.index !== c.predicted).length,
      choices: choices.length, changes: choices.filter(c => c.index !== 0).length,
      fallbacks: fallbacks.length, fallbackRate: choices.length ? fallbacks.length/choices.length : null,
      decisionMs: distribution(choices.map(c => c.decisionMs)), providerMs: distribution(waits),
      elapsedSeconds: distribution(scored.map(r => r.seconds)), reservedMicros,
      costUSD: complete ? 0 : null, costPerSuccessUSD: complete && successes ? 0 : null,
      simulatedReservePerSuccessMicros: complete && successes ? reservedMicros/successes : null,
      vsDeterministic: arm === 'deterministic' ? undefined :
        contrast(matched.map(g => Number(g[arm].pass)-Number(g.deterministic.pass))) }
  }
  const reasons = ['development fixtures', 'fake provider']
  if (!rows.length || rows.some(r => r.missing || r.instrumentationMissing) || results.length !== rows.length) reasons.push('incomplete')
  if (rows.some(r => r.overBudget)) reasons.push('budget')
  if (rows.some(r => r.breaches?.length)) reasons.push('rule breach')
  if (!(summaries.model.vsDeterministic?.bounds95[0] > 0)) reasons.push('no demonstrated improvement')
  return { promote: false, reasons, matched: matched.length, summaries, rows }
}

async function run(design, dir, execute) {
  fs.mkdirSync(dir)
  const save = (name, data) => fs.writeFileSync(path.join(dir,name+'.json'),JSON.stringify(data,null,2))
  save('plan',design)
  const results = []
  let out = report(design,results)
  save('report',out)
  for (const slot of design.runs) {
    let r
    try { r = await execute(slot) } catch (err) {
      const { manifest } = slot
      r = { manifest, id: manifest.runKey, scenario: manifest.conditions.scenario, commit: manifest.code.commit,
        outcome: 'infra-error', error: String(err.message).slice(0,300) }
    }
    results.push(r)
    out = report(design,results)
    save('report',out)
    if (!Fx.COUNTS(r.outcome) || out.rows.some(row => row.overBudget)) break
  }
  return out
}
module.exports = { requiredChecks, validate, plan, report, evidence, run, contrast }
