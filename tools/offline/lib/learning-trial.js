'use strict'
// #470. A committed ledger is the only pointer to playable checkpoints.
// Failed and interrupted attempts remain separate, charged and never adopted.
const assert = require('node:assert/strict')
const fs = require('fs')
const { join } = require('path')
const F = require('./campaign-fs')
const K = require('./experience-fork')

const day = 24000
const policy = { scenario: 'settled-base-learning-v2', probeJitter: 20, seed: 453001, days: 100, block: 5,
  probeDays: [25, 50, 75, 100], probeTicks: 6000, maxAttempts: 54,
  maxBytes: 30 * 1024 ** 3, reserveMB: 6000, maxHours: 120, paidCalls: 0 }
const arms = ['retained', 'reset']
const metrics = ['efficiency', 'independence', 'navigation', 'recovery', 'ambitions']
const hash = data => K.sha(JSON.stringify(data))
function schedule() {
  const jobs = [{ id: 'origin', kind: 'origin', day: 0, ticks: 0, seed: 470000, limitSeconds: 180 }]
  for (let d = policy.block; d <= policy.days; d += policy.block) {
    for (const kind of policy.probeDays.includes(d) ? ['campaign', 'probe'] : ['campaign']) {
      const probe = kind === 'probe'
      const order = (probe ? d / 25 : d / policy.block) % 2 ? arms : [...arms].reverse()
      for (const arm of order) {
        const from = probe ? 'retained-' + d : d === policy.block ? 'origin' : arm + '-' + (d - policy.block)
        jobs.push({ id: (probe ? 'probe-' : '') + arm + '-' + d, kind, arm, day: d, from,
          seed: (probe ? 471000 : 470000) + d, ticks: probe ? policy.probeTicks : day * policy.block,
          limitSeconds: probe ? 480 : 7500 })
      }
    }
  }
  return jobs
}
function score(samples, ticks, crafted, ideas) {
  let away = false, hurt = false, trips = 0, returns = 0, injuries = 0, recovered = 0, healthy = 0
  for (const { pos: [x, y, z], hp, food } of samples) {
    const distance = Math.hypot(x - 3, y - 64, z - 3)
    if (!away && distance >= 16) { trips++; away = true }
    if (away && distance <= 5) { returns++; away = false }
    if (!hurt && hp <= 10) { injuries++; hurt = true }
    if (hurt && hp >= 18) { recovered++; hurt = false }
    if (hp >= 16 && food >= 14) healthy++
  }
  const rate = (n, d) => d ? n / d : null
  return { efficiency: crafted == null ? null : crafted * day / ticks,
    independence: rate(healthy, samples.length), navigation: rate(returns, trips),
    recovery: rate(recovered, injuries), ambitions: null,
    counts: { samples: samples.length, healthy, trips, returns, injuries, recovered, crafted, ideas: ideas ?? null } }
}
// Daylight diverges from gametime after staging or sleep. Gate on starts
// and projected no-sleep endpoints, never on post-treatment sleep choices.
const phases = [1800, 2000, 9001, 11500, 12000, 12542, 12700, 13000, 22000, 23000, 23301, 23460, day]
const phase = t => phases.find(limit => t % day < limit)
function clocksMatch(a, b) {
  for (const c of [a, b]) {
    if (!c || ![c.zero, c.saved, c.day, c.daytime].every(v => Number.isSafeInteger(v) && v >= 0) ||
        c.daytime >= day || c.zero < c.saved || c.zero - c.saved > 600) return false
  }
  const drift = a.zero - b.zero
  return a.saved === b.saved && Math.abs(drift) <= policy.probeJitter &&
    a.day === b.day && a.daytime - b.daytime === drift &&
    [0, policy.probeTicks].every(dt => Math.floor((a.daytime + dt) / day) === Math.floor((b.daytime + dt) / day) &&
      phase(a.daytime + dt) === phase(b.daytime + dt))
}
// Project each natural start over the planned window, ignoring sleep and overshoot.
function opportunity(row) {
  if (!row) return null
  const t = row.clock?.daytime
  const valid = Number.isSafeInteger(t) && t >= 0 && t < day
  const overlap = offset => Math.max(0, Math.min(t + policy.probeTicks, offset + 11500) - Math.max(t, offset + 1800))
  const counts = row.scores?.counts
  return { daytime: valid ? t : null, daylightTicks: valid ? overlap(0) + overlap(day) : null,
    trips: counts?.trips ?? null, crafted: counts?.crafted ?? null, injuries: counts?.injuries ?? null }
}
function report(state) {
  const rows = state.rows
  const curves = schedule().filter(j => j.arm === 'retained').map(j => {
    const pair = arms.map(a => rows.find(r => r.job.kind === j.kind && r.job.day === j.day && r.job.arm === a))
    const [a, b] = pair
    const matched = j.kind === 'probe' && a && b && a.start.world === b.start.world &&
      a.start.state !== b.start.state && a.start.memoryFiles.length > 0 &&
      hash(a.live) === hash(b.live) && clocksMatch(a.clock, b.clock)
    const status = !a || !b ? 'missing' : matched ? 'matched' : 'confounded'
    const delta = Object.fromEntries(metrics.map(k => {
      if (j.kind === 'probe' && !matched) return [k, null]
      const x = a?.scores?.[k], y = b?.scores?.[k]
      return [k, x == null || y == null ? null : x - y]
    }))
    const retried = state.attempts.some(x => x.status !== 'committed' && pair.some(r => r?.job.id === x.job))
    const curve = { kind: j.kind, day: j.day, status, retried, retained: a?.scores ?? null, reset: b?.scores ?? null, delta }
    if (j.kind === 'probe') {
      const [retained, reset] = pair.map(opportunity)
      curve.opportunity = { retained, reset }
      const events = [retained, reset].flatMap(o => [o?.trips, o?.crafted, o?.injuries])
      curve.idle = !matched ? null : events.some(n => n > 0) ? false : events.every(n => n === 0) ? true : null
    }
    return curve
  })
  const activeTicks = Object.fromEntries(arms.map(a => [a, rows.filter(r => r.job.kind === 'campaign' && r.job.arm === a)
    .reduce((sum, r) => sum + r.ticks, 0)]))
  const probes = curves.filter(c => c.kind === 'probe' && c.status === 'matched')
  const probeSummary = Object.fromEntries(metrics.map(k => {
    // Keep nonzero differences even in quiet windows.
    const tied = probes.filter(p => p.delta[k] === 0)
    const idleTies = tied.filter(p => p.idle === true).length
    const unknownActivityTies = tied.filter(p => p.idle === null).length
    const values = probes.filter(p => p.delta[k] !== 0 || p.idle === false).map(p => p.delta[k]).filter(Number.isFinite)
    return [k, { observed: values.length, planned: policy.probeDays.length, ties: values.filter(v => v === 0).length,
      idleTies, unknownActivityTies,
      meanDelta: values.length ? values.reduce((a, b) => a + b, 0) / values.length : null, independentHistoryCI: null }]
  }))
  return { plan: state.plan, attempts: state.attempts, complete: rows.length === schedule().length, activeTicks, probeSummary,
    interruptedOrFailed: state.attempts.filter(a => a.status !== 'committed').length,
    next: schedule()[rows.length] ?? null, curves, evidence: rows.map(({ job, dir, ticks, start, live, end, seconds, clock, commit }) =>
      ({ id: job.id, dir, ticks, start, live, end, seconds, clock, commit })) }
}
function save(root, data) {
  F.atomicWriteJson(join(root, 'ledger.json'), { data, checksum: hash(data) })
}
function load(root) {
  const file = join(root, 'ledger.json')
  const ledger = F.readJson(file)
  assert.ok(ledger && ledger.checksum === hash(ledger.data), 'ledger damaged')
  const s = ledger.data
  assert.deepEqual(s.plan.policy, policy)
  const jobs = schedule()
  s.rows.forEach((r, i) => {
    assert.deepEqual(r.job, jobs[i])
    assert.match(r.dir, /^try-\d+$/)
  })
  return s
}
function tree(root) {
  assert.ok(fs.lstatSync(root).isDirectory(), 'not a private directory')
  return K.treeHash(root)
}
function checkpoint(root, row) {
  const base = join(root, row.dir)
  assert.ok(fs.lstatSync(base).isDirectory())
  const world = join(base, 'world'), state = join(base, 'state')
  const end = { world: tree(world).hash, state: tree(state).hash, trace: F.hashFile(join(base, 'trace.json')) }
  assert.deepEqual(end, row.end, 'checkpoint damaged')
  return { world, state }
}
function source(root, s, job) {
  const fresh = join(root, 'fresh')
  const baseline = tree(fresh)
  assert.equal(baseline.hash, s.plan.fresh, 'first-life drift')
  const parent = s.rows.find(r => r.job.id === job.from)
  const cp = job.from ? checkpoint(root, parent) : null
  const state = cp && job.arm === 'retained' ? cp.state : fresh
  const t = tree(state)
  const memoryFiles = K.learned(t, baseline).files.filter(f => f.startsWith('memory/'))
  return { world: cp?.world, state, start: { world: parent?.end.world ?? null, state: t.hash, memoryFiles } }
}
async function advance(root, plan, execute, resume = false) {
  const s = load(root)
  assert.deepEqual(s.plan, plan, 'freeze drift')
  const job = schedule()[s.rows.length]
  if (!job) return report(s)
  const last = s.attempts.at(-1)
  if (last && last.status !== 'committed') {
    assert.ok(resume, 'suspended, inspect before explicit resume')
    assert.notEqual(last.status, 'terminal', 'terminal stop')
    if (last.status === 'running') last.status = 'interrupted'
  }
  assert.ok(s.attempts.length < policy.maxAttempts, 'attempt budget exhausted')
  const limit = job.limitSeconds + 240
  assert.ok(s.attempts.reduce((sum, a) => sum + a.reservedSeconds, limit) <= policy.maxHours * 3600, 'time budget exhausted')
  const input = source(root, s, job)
  const dir = 'try-' + (s.attempts.length + 1), base = join(root, dir)
  const attempt = { job: job.id, dir, status: 'running', at: new Date().toISOString(), reservedSeconds: limit }
  s.attempts.push(attempt)
  save(root, s)
  try {
    fs.mkdirSync(base)
    const target = job.kind === 'campaign' ? job.day * day - report(s).activeTicks[job.arm] : job.ticks
    const { trace, ticks, live, seconds, crafted, ideas, clock, build } = await execute(base, { ...job, ticks: target }, input)
    assert.ok(Number.isSafeInteger(ticks) && ticks >= target && ticks <= target + 100, 'invalid active ticks')
    if (job.from) assert.ok(trace.length && live, 'missing observation')
    assert.deepEqual(source(root, s, job).start, input.start)
    F.atomicWriteJson(join(base, 'trace.json'), trace)
    const state = tree(join(base, 'state'))
    for (const file of ['profile.json', 'zone.json']) assert.equal(state.files[file], F.hashFile(join(root, 'fresh', file)), 'configuration drift')
    const end = { world: tree(join(base, 'world')).hash, state: state.hash, trace: F.hashFile(join(base, 'trace.json')) }
    const scores = job.from ? score(trace, ticks, crafted, ideas) : null
    s.rows.push({ job, dir, ticks, start: input.start, live, end, seconds, scores, clock, commit: build?.commit })
    attempt.status = 'committed'
    save(root, s)
  } catch (e) {
    const prior = load(root)
    Object.assign(prior.attempts.at(-1), { status: e.terminal ? 'terminal' : 'suspended', reason: e.message })
    save(root, prior)
    throw e
  }
  return report(s)
}
module.exports = { policy, schedule, score, report, save, load, checkpoint, advance, tree, clocksMatch }
