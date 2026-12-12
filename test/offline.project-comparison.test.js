'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { Vec3 } = require('vec3')
const PC = require('../tools/offline/lib/project-comparison')
const PT = require('../tools/offline/lib/project-trial')
const M = require('../tools/offline/lib/manifest')
const { policy, limits } = require('../brain/autopilot/projectstrategy')
const commit = 'a'.repeat(40), codeDir = path.resolve(__dirname,'..')
const profile = { ...M.profileInfo(codeDir), effective: PT.profile(require('../bots/ozo/profile.json')) }
const design = PC.plan({ commit, profile, deps: { node: process.version }, bedVersion: 'test' })
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'project-compare-'))
  t.after(() => fs.rmSync(dir,{ recursive: true, force: true }))
  return path.join(dir,'experiment')
}
function result(slot, pass = true) {
  const { arm, mode, manifest } = slot
  const calls = Number(arm === 'model')
  const kind = { shortage:'source',restart:'roof',detour:'route' }[mode]
  return { id: manifest.runKey, scenario: manifest.conditions.scenario, manifest: structuredClone(manifest),
    fixture: { ok: true }, commit, flags: { count: 0 }, seconds: 10, pass, outcome: pass ? 'pass' : 'bot-failure',
    checks: PC.requiredChecks(slot.root, mode).map((id,i) => ({ id, ok: i !== 0 || pass })),
    project: { interrupt: { pid: 10 }, strategy: { arm, calls, reservations: calls, provider: calls ? 'fake-last-v1' : 'none',
      reservedMicros: calls*limits.reserveMicros, costUSD: 0,
      choices: [{ kind, pid: 11, index: calls, decisionMs: 1 }], providerEvents: calls ? [{ ms: 40 }] : [] } } }
}

test('three distinct keys share each condition, profile and seed, with frozen limits and independently checked manifests', () => {
  assert.equal(new Set(design.runs.map(s => s.manifest.runKey)).size,18)
  assert.equal(new Set(design.runs.map(s => s.manifest.conditionKey)).size,6)
  for (const slot of design.runs) {
    const { root, mode, manifest } = slot
    const sc = PT.scenario(root,mode)
    PC.validate({ sc, manifest, commit, codeDir })
    assert.equal(manifest.conditions.project.budgetUSD,0)
    const changed = structuredClone(manifest)
    changed.profile.effective.planner.enabled = true
    assert.throws(() => PC.validate({ sc, manifest: changed, commit, codeDir }),/unmatched/)
  }
})

test('null, negative, incomplete and even perfect fake wins cannot promote', () => {
  for (const pass of [() => true, s => s.arm !== 'model', s => s.arm === 'model']) {
    const rs = design.runs.map(s => result(s,pass(s)))
    const out = PC.report(design,rs.reverse())
    assert.equal(out.matched,6)
    assert.equal(out.promote,false)
    assert.ok(out.reasons.includes('fake provider'))
    const a = out.summaries.model
    assert.equal(a.vsDeterministic.delta,Number(pass({arm:'model'}))-Number(pass({arm:'deterministic'})))
    assert.equal(a.providerMs.p95,40)
    assert.equal(a.costPerSuccessUSD,a.successes ? 0 : null)
    assert.ok(a.vsDeterministic.bounds95[0] <= 0)
  }
  assert.ok(PC.contrast(Array(100).fill(1)).bounds95[0] > 0)
  const missing = PC.report(design,[])
  assert.equal(missing.summaries.model.vsDeterministic,null)
  assert.equal(missing.summaries.model.completion,null)
  assert.equal(missing.promote,false)
})

test('no cherry picking, mismatches and missing observations stay visible, failed calls count against the ceiling', () => {
  const rs = design.runs.map(s => result(s))
  rs[0].manifest.dependencies.node = 'different'
  rs[3].outcome = 'aborted'
  rs[6].checks = []
  rs[9].project.strategy = null
  rs[12].checks.find(c => c.id === 'no unapproved mining').ok = false
  rs[12].pass = false
  rs[12].outcome = 'bot-failure'
  rs[14].project.strategy.reservedMicros = 999999
  rs.push(rs[15])
  const out = PC.report(design,rs)
  assert.equal(out.matched,2)
  assert.equal(out.rows[0].missing,'mismatch')
  assert.equal(out.rows[15].missing,'duplicate')
  assert.ok(out.rows[9].instrumentationMissing)
  for (const reason of ['budget','rule breach','incomplete']) assert.ok(out.reasons.includes(reason))
  assert.equal(out.promote,false)
})

test('write the whole plan before play, stop on guard failure and retain skipped slots', async t => {
  const dir = temp(t)
  let count = 0
  const out = await PC.run(design,dir,async slot => {
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'plan.json'))).runs.length,18)
    count++
    return count === 1 ? result(slot,false) : { ...result(slot), aborted:'guard',outcome:'aborted' }
  })
  assert.equal(count,2)
  assert.equal(out.rows.filter(r => r.missing).length,17)
  assert.equal(out.rows[1].error,'guard')
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'report.json'))).promote,false)
})

const bot = { entity: { position: new Vec3(0,64,0) }, game: { dimension: 'overworld' }, health: 20 }
const choose = (p,i = 0) => p.choose('roof',[new Vec3(i+1,64,0),new Vec3(i+2,64,0)],bot.entity.position)
const tick = () => new Promise(resolve => setImmediate(resolve))
test('injected proposal changes an equal-state choice, stale, arbitrary and slow answers fall back without waiting', async t => {
  for (const mode of ['valid','stale','unknown','late','failure']) {
    const file = temp(t)
    let release
    const provider = { async propose({ id, user }) {
      if (mode === 'failure') throw Error('simulated outage')
      if (mode === 'late') await new Promise(resolve => { release = resolve })
      const place = mode === 'unknown' ? 'outside' : JSON.parse(user).options[1].place
      return { ok: true, content: { id, actions: [{ action:'goto',args:{ place } }] }, costUsd: 0 }
    } }
    const p = policy({ arm:'model', bot, provider, file })
    assert.equal(choose(p),null)
    await tick()
    assert.equal(choose(p,mode === 'stale' ? 1 : 0),Number(mode === 'valid'))
    release?.()
    await tick()
    const e = PC.evidence(file,'model')
    assert.equal(e.calls,1)
    assert.equal(!!e.choices[0].fallback,mode !== 'valid')
  }
})

test('restart cannot refund a failed reservation, corrupt logs fail closed', async t => {
  const file = temp(t)
  let attempts = 0
  const provider = { propose() { attempts++; throw Error('offline') } }
  const restart = () => policy({ arm:'model', bot, provider, file })
  for (let i = 0; i < limits.maxCalls; i++) {
    const p = restart()
    assert.equal(choose(p),null)
    await tick()
    assert.equal(choose(p),0)
  }
  assert.equal(choose(restart()),0)
  const e = PC.evidence(file,'model')
  assert.equal(e.reservedMicros,limits.maxCalls*limits.reserveMicros)
  assert.equal(e.choices.at(-1).fallback,'cap')
  fs.appendFileSync(file,'{bad')
  assert.equal(choose(restart()),0)
  assert.equal(PC.evidence(file,'model'),null)
  assert.equal(attempts,limits.maxCalls)
})

test('a pre-interruption choice cannot prove that the replacement chose', () => {
  const rs = design.runs.map(s => result(s))
  const i = design.runs.findIndex(s => s.mode === 'restart')
  rs[i].project.strategy.choices[0].pid = rs[i].project.interrupt.pid
  const out = PC.report(design,rs)
  assert.ok(out.rows[i].instrumentationMissing)
  assert.ok(out.reasons.includes('incomplete'))
  assert.equal(out.promote,false)
})

test('an unresponsive provider times out, keeps its reservation and never blocks control', async t => {
  const file = temp(t)
  const provider = { propose: () => new Promise(() => {}) }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const p = policy({ arm:'model',bot,provider,file })
  assert.equal(choose(p),null)
  await tick()
  t.mock.timers.tick(limits.timeoutMs)
  await tick()
  assert.equal(choose(p),0)
  const e = PC.evidence(file,'model')
  assert.equal(e.reservedMicros,limits.reserveMicros)
  assert.equal(e.providerEvents[0].status,'timeout')
})

test('incomplete, duplicated and wrong-project evidence cannot count as a scored outcome', () => {
  const rs = design.runs.map(s => result(s))
  rs[0].checks = rs[0].checks.slice(0,1)
  rs[3].checks[1] = rs[3].checks[0]
  rs[6].checks = rs[15].checks
  const out = PC.report(design, rs)
  for (const i of [0,3,6]) assert.equal(out.rows[i].missing, 'unscored')
  assert.equal(out.matched,3)
  assert.ok(out.reasons.includes('incomplete'))
  for (const { root, mode } of design.runs) {
    const trial = PT.scenario(root,mode).projectTrial
    const checks = PT.score(trial, {}, { stats: {}, steps: [], flags: [], samples: [] }, () => null, [], null, [])
    assert.deepEqual(checks.map(c => c.id).sort(), PC.requiredChecks(root,mode).sort())
  }
})
