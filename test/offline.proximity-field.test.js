'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join } = require('node:path')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { Reach } = require('../brain/nav/reach')
const { createUse } = require('../brain/nav/travel/use')
const { createEvidence } = require('../brain/nav/travel/evidence')
const H = require('./travel.helpers')
const D = require('../tools/offline/lib/detour')
const R = require('../tools/offline/lib/route-field')
const { protocol, main, dryRun } = require('../tools/offline/proximity-field')
const { B } = require('../tools/offline/lib/experience-walker')

test('fixed opt-in, no resume edits', async () => {
  for (const args of [[], ['--run'], ['--run-development', '--retry']]) await assert.rejects(main(args))
  const plan = await dryRun()
  assert.equal(plan.course.seed, 453011)
  assert.deepEqual(plan.probes.map(p => [p.keepNetwork, p.BOT_ROUTE_OBSTACLE_PROXIMITY]),
    [[true, 'off'], [true, 'on'], [false, 'on'], [true, 'on'], [true, 'on']])
  for (const p of plan.probes) {
    assert.deepEqual(p.resumed, ['tick freeze'])
    assert.equal(p.BOT_ROUTE_OBSTACLE_DIAGNOSTICS, '1')
    assert.ok(p.commandsBeforeSamples.includes('execute if block -172 64 -24 minecraft:stone'))
  }
})

// Real production Reach, resolver, follower and evidence. Synthetic positions and clock.
async function probe(t, key, scenario) {
  const dir = fs.mkdtempSync(join(__dirname, 'proximity-test-'))
  const file = join(dir, 'timing.jsonl')
  t.after(() => { fs.rmSync(file, { force: true }); fs.rmdirSync(dir) })
  const keep = key !== 'contrast-reset'
  const { net, store, c } = H.open({ cfg: { obstacleProximity: key !== 'off' } })
  const points = [[-28, 64, 0], [-178, 64, 0], [-178, 64, -31], [28, 64, 0]]
  if (keep) {
    net.recordJourney(H.journey(points))
    net.recordJourney(H.journey(points.slice().reverse()))
    net.noteObstacle({ from: new Vec3(-31, 64, 1), to: B })
  }
  store.status.loaded = keep ? 'ok' : 'new'
  const lines = [], trace = [], zero = c.now()
  const env = { ...protocol.env(key), BOT_ROUTE_EVIDENCE: '1', BOT_ROUTE_EVIDENCE_FILE: join(dir, 'unused'),
    BOT_ROUTE_EVIDENCE_SALT: 'fixture', BOT_WORLD_ID: 'offline:fixture', BENCH_PORT: '1' }
  const evidence = createEvidence({ env, net, now: c.now, statePath: n => join(dir, 'state', n), write: line => lines.push(JSON.parse(line)) })
  const ready = D.snapshot({ net })
  const keys = keep ? [Object.values(ready.routes)[0].key] : []
  const start = { keep, key, pos: points[0], salt: 'fixture', session: evidence.session, player: 'test', worldId: env.BOT_WORLD_ID,
    ...R.baseline(keep ? net.data : null, 'fixture', keys) }
  const emit = m => trace.push(structuredClone({ ...m, t: (c.adv(10) - zero) / 1000 }))
  const sample = (pos, during) => emit({ kind: 'sample', action: 'probe', pos, during })
  emit({ kind: 'ready', beforeAttach: zero, readyAt: zero, routesMode: 'on',
    world: start.worldId, player: start.player, segments: Object.keys(ready.routes), ...ready })
  const bot = new EventEmitter()
  bot.entity = { position: new Vec3(-31, 64, -3) }
  let first = true
  const nav = { bot, async gotoOnce(g) {
    if (first) {
      first = false
      sample(points[0], true)
      if (scenario === 'plain') return { ok: true }
      return { ok: false, err: 'no path' }
    }
    if (scenario === 'blocked' || (scenario === 'last' && g.rangeSq === 1)) return { ok: false, err: 'stuck' }
    bot.entity.position = new Vec3(g.x, g.y, g.z)
    sample([g.x, g.y, g.z], true)
    return { ok: true }
  } }
  const reach = new Reach({ nav, bot, goals })
  nav.goto = reach.goto.bind(reach)
  const use = createUse({ net, nav, bot, goals, evidence, mode: () => 'on', bag: () => ({}), tod: () => 1000 })
  nav.travel = { net, use, prefer: use.prefer, store, evidence, stop() {} }
  try { await D.walk('probe', nav, goals, emit) } finally { reach.detach() }
  const arrived = trace.at(-1).ok
  sample(arrived ? points.at(-1) : points[0])
  if (arrived) emit({ kind: 'goal', pos: points.at(-1), source: 'RCON Pos' })
  const samples = trace.filter(r => r.kind === 'sample')
  const commands = [...R.setupFor((await dryRun()).course), ...samples.map(() => R.position)]
  const rows = samples.map(({ t }, i) => {
    const intervalMs = Math.round((t - (samples[i - 1]?.t || 0)) * 1000)
    return { t, n: i + 1, atMs: zero + t * 1000, intervalMs, sleepMs: null, preMs: 0, rttMs: intervalMs, postMs: 0 }
  })
  rows.push({ kind: 'end', rows: samples.length, dropped: 0, sleepMs: 450, maxRows: 1500 })
  const jsonl = a => a.map(r => JSON.stringify(r) + '\n').join('')
  const audit = () => {
    fs.writeFileSync(file, jsonl(rows))
    return protocol.evaluate(start, trace, jsonl(lines), commands, dir)
  }
  return { audit, trace, lines, rows, commands }
}

test('same anchor, divergence, reset, failed dispatch and plain bypass', async t => {
  const off = (await probe(t, 'off')).audit()
  const on = (await probe(t, 'on')).audit()
  const reset = (await probe(t, 'contrast-reset')).audit()
  assert.deepEqual(on.pair, off.pair)
  assert.deepEqual([off.prior, on.prior, reset.prior], [0, 1, 0])
  assert.ok(on.differs && on.verifiedArrival && on.retainedVertices > 0)
  const failed = (await probe(t, 'on', 'blocked')).audit()
  assert.equal(failed.outcome, 'route-failed')
  assert.equal(failed.retainedVertices, 1)
  const last = (await probe(t, 'on', 'last')).audit()
  assert.equal(last.outcome, 'last-step-failed')
  assert.ok(!last.verifiedArrival && last.retainedVertices > 0)
  const plain = (await probe(t, 'on', 'plain')).audit()
  assert.ok(plain.plainArrival && plain.prior === null)
  const s = protocol.summarize({ off: on, on: off, 'contrast-reset': reset, 'placebo-a': failed, 'placebo-b': plain })
  assert.equal(s.arrivalContrast, 'off-only')
  assert.ok(!s.placeboAgreement && s.noOpportunity === 1 && s.misses === 3 && s.onMinusOff.score > 0)
})

test('contamination cannot earn credit', async t => {
  const f = await probe(t, 'on')
  f.audit()
  for (const mutate of [
    f => { f.lines[0].obstacleDiagnostics.proximity = false },
    f => { f.lines[1].obstaclePair.cell.hits++ },
    f => { f.lines[1].at += 90000 },
    f => { f.lines[1].legs[0].dispatches-- },
    f => { f.trace.find(r => r.stage === 'vertex').id = 'other' },
    f => { f.trace.at(-1).pos[0]++ },
    f => { f.trace[1].t = -1 },
    f => { f.trace.find(r => r.kind === 'sample').t = f.rows[0].t = 3.001 },
    f => { f.rows[0].atMs += 10000 },
    f => { f.rows.at(-1).dropped++ },
    f => { f.commands.push('tp') },
    f => { f.trace.push({ kind: 'died', t: 9 }) }
  ]) {
    const bad = await probe(t, 'on')
    mutate(bad)
    assert.throws(bad.audit)
  }
})

test('sample timing accepts exactly three seconds and rejects one millisecond more', t => {
  const dir = fs.mkdtempSync(join(__dirname, 'proximity-gap-'))
  const file = join(dir, 'timing.jsonl')
  t.after(() => { fs.rmSync(file, { force: true }); fs.rmdirSync(dir) })
  function check(ms) {
    const t = ms / 1000
    const rows = [
      { n: 1, t, intervalMs: ms, atMs: 1800000000000 + ms, sleepMs: null, preMs: 1, rttMs: ms - 2, postMs: 1 },
      { kind: 'end', rows: 1, dropped: 0, sleepMs: 450, maxRows: 1500 }
    ]
    fs.writeFileSync(file, rows.map(r => JSON.stringify(r) + '\n').join(''))
    return protocol.timing(dir, [{ kind: 'sample', t }])
  }
  assert.equal(check(3000).largest, 3)
  assert.throws(() => check(3001), /sample order or gap/)
})
