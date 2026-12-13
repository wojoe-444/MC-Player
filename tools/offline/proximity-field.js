'use strict'
const assert = require('node:assert/strict')
const { join } = require('node:path')
const fs = require('node:fs')
const { courses: [course] } = require('./lib/detour-courses')
const { B, A } = require('./lib/experience-walker')
const { stage, near } = require('./lib/experience-route')
const { measure } = require('./lib/detour-comparison')
const D = require('./lib/detour')
const R = require('./lib/route-field')
const design = require('./lib/experience-design')
const RE = require('./lib/route-evidence')
const { sha } = require('./lib/experience-fork')
const { createNetwork } = require('../../brain/nav/travel/model')
const { fingerprints } = require('../../brain/nav/travel/evidence')
const { run } = require('./route-field')

const arms = ['off', 'on', 'contrast-reset', 'placebo-a', 'placebo-b']
const env = key => ({
  OFFLINE_PROXIMITY_FIELD: '1', BOT_ROUTE_OBSTACLE_DIAGNOSTICS: '1',
  BOT_ROUTE_OBSTACLE_PROXIMITY: key === 'off' ? 'off' : 'on'
})
const target = [B.x, B.y, B.z]

async function dryRun() {
  assert.equal(course.id, 'north-narrow')
  const setup = [], resumed = []
  await stage(async c => { setup.push(c); return 'Test passed' }, true, true, course)
  await stage(async c => { resumed.push(c); return 'Test passed' }, false, true, course)
  assert.deepEqual(resumed, ['tick freeze'])
  return { course, seconds: 2400, limitSeconds: 480, setup, training: ['encounter', 'train', 'return'],
    probes: arms.map(key => ({ key, keepNetwork: key !== 'contrast-reset', routes: 'on', ...env(key),
      resumed, actions: ['probe'], commandsBeforeSamples: R.setupFor(course) })) }
}

function timing(dir, trace) {
  const text = fs.readFileSync(join(dir, 'timing.jsonl'), 'utf8')
  assert.ok(text.endsWith('\n'))
  const rows = text.slice(0, -1).split('\n').map(s => JSON.parse(s))
  const samples = trace.filter(r => r.kind === 'sample')
  assert.deepEqual(rows.pop(), { kind: 'end', rows: samples.length, dropped: 0, sleepMs: 450, maxRows: 1500 })
  assert.ok(rows.length && rows.length === samples.length)
  let last = 0
  for (const r of trace) {
    assert.ok(Number.isFinite(r.t) && r.t >= last, 'trace clock')
    last = r.t
  }
  let previous = 0, largest = 0
  const zero = rows[0].atMs - rows[0].t * 1000
  for (const [i, r] of rows.entries()) {
    const gap = r.t - previous
    assert.ok(r.n === i + 1 && r.t === samples[i].t && gap > 0 && gap <= 3, 'sample order or gap')
    assert.ok(Number.isSafeInteger(r.atMs) && r.atMs > 0 && (!i || r.atMs >= rows[i - 1].atMs))
    assert.ok(Math.abs(r.atMs - zero - r.t * 1000) <= 100, 'wall clock drift')
    assert.ok(Number.isFinite(r.intervalMs) && Math.abs(r.intervalMs - gap * 1000) < 0.001)
    const parts = [r.preMs, r.rttMs, r.postMs]
    if (r.sleepMs !== null) parts.push(r.afterMs, r.sleepMs)
    assert.ok(parts.every(x => Number.isFinite(x) && x >= 0))
    assert.ok(Math.abs(parts.reduce((a, b) => a + b) - r.intervalMs) < 0.004)
    previous = r.t
    largest = Math.max(largest, gap)
  }
  return { hash: sha(text), zero, largest, samples: rows.length }
}

function checkHeader(start, header, ready) {
  assert.equal(ready.routesMode, 'on')
  const obstacles = Object.values(ready.obstacles)
  assert.equal(obstacles.length, start.keep ? 1 : 0)
  for (const o of obstacles) {
    assert.ok(o.n === 1 && !o.tries && !o.coolUntil && Number.isSafeInteger(o.first) &&
      o.first > 0 && o.first <= o.last && o.last <= ready.beforeAttach)
    assert.deepEqual(o.to, target)
  }
  assert.deepEqual(header, { v: 1, kind: 'route-evidence-header', session: start.session,
    loaded: start.keep ? 'ok' : 'new', baseline: start.header,
    obstacleDiagnostics: { proximity: start.key !== 'off', cellSize: 12 } })
}

// Recompute both reads from the launch snapshot. The checkpoint has one first hit
// and no active cooldown. No arm's post-hit map is used as the other's baseline.
function encounter(start, ready, d, done, e, clock, plain) {
  assert.equal(RE.invalid(e), null)
  assert.ok(e.session === start.session && e.seq === 1 && e.mode === 'on' && e.read === true && !e.wouldAlter)
  assert.ok([e.at, e.ms].every(v => Number.isSafeInteger(v) && v >= 0))
  const earliest = ready.beforeAttach + e.at, latest = ready.readyAt + e.at
  assert.ok(latest >= clock.zero + plain.t * 1000 - 100 && earliest + e.ms <= clock.zero + d.t * 1000 + 100)
  assert.ok(d.plain && plain.err === d.plain && !plain.ok && d.stats.mode === 'on')
  assert.ok(d.from.length === 3 && d.from.every(Number.isFinite))
  const [x, y, z] = d.from
  const data = { obstacles: ready.obstacles }
  const net = createNetwork({ store: { data, status: { readOnly: true } }, now: () => earliest })
  const pair = net.obstaclePair({ x, y, z }, B)
  const redact = ({ key, hits, cooling }) => ({
    keyFp: sha(start.salt + '\0obstacle-key|' + key).slice(0, 16), hits, cooling
  })
  assert.deepEqual(e.obstaclePair, { relation: pair.relation, cell: redact(pair.cell), proximity: redact(pair.proximity) })
  const selected = start.key === 'off' ? pair.cell : pair.proximity
  assert.ok(d.prior === selected.hits && d.hits === d.prior + 1 && e.hits === d.hits)
  const record = done.obstacles[selected.key]
  assert.equal(record.n, d.hits)
  if (selected.hits) assert.equal(record.first, ready.obstacles[selected.key].first)
  else assert.ok(Number.isSafeInteger(record.first) && record.first >= earliest && record.first <= record.last)
  assert.deepEqual(record.to, target)
  assert.deepEqual(Object.keys(done.obstacles).sort(), [...new Set([...Object.keys(ready.obstacles), selected.key])].sort())
  for (const [key, original] of Object.entries(ready.obstacles)) {
    if (key !== selected.key) assert.deepEqual(done.obstacles[key], original)
  }
  assert.ok(Number.isSafeInteger(record.last) && record.last >= earliest && record.last <= latest + e.ms)
  const fp = fingerprints(data, start.salt).obs(selected.key, record)
  assert.deepEqual(e.obstacle, { fp, atBaseline: selected.hits > 0 })
  assert.equal(start.header.obstacleFps.includes(fp), selected.hits > 0)
  assert.equal(e.considered, d.prior > 0 && !selected.cooling)
  assert.equal(e.outcome === 'not-recurring', !d.prior)
  assert.equal(e.outcome === 'cooling', !!d.prior && selected.cooling)
  assert.equal(e.altered, e.routeFound)
  assert.equal(e.altered, d.stats.tried === 1)
  assert.equal(e.outcome === 'arrived', d.stats.arrived === 1)
  assert.equal(['route-failed', 'last-step-failed'].includes(e.outcome), d.stats.handedBack === 1)
  assert.ok(!e.altered || ['arrived', 'last-step-failed', 'route-failed', 'aborted', 'error'].includes(e.outcome))
  assert.equal(e.replans, d.stats.replans)
  assert.ok(e.replans >= 0 && e.replans <= 2)
  assert.equal(e.outcome === 'arrived', done.ok)
  if (done.ok) assert.equal(done.via, 'verified-route')
  return pair.relation !== 'agreement' || pair.cell.cooling !== pair.proximity.cooling
}

function dispatch(start, trace, e) {
  const moves = trace.filter(r => r.kind === 'dispatch')
  const settled = trace.filter(r => r.kind === 'settled')
  const vertices = moves.filter(m => m.stage === 'vertex')
  const final = moves.at(-1)?.stage === 'final'
  assert.deepEqual(trace.filter(r => ['ready', 'dispatch', 'settled', 'memory-used', 'decision', 'done'].includes(r.kind))
    .map(r => r.kind), ['ready', ...moves.flatMap(m => [...(m.stage === 'vertex' ? ['memory-used'] : []), 'dispatch', 'settled']), 'decision', 'done'])
  assert.equal(moves[0].stage, 'plain')
  assert.deepEqual(moves[0].waypoint, target)
  assert.equal(moves.length, 1 + vertices.length + Number(final))
  assert.equal(moves.length - 1, e?.dispatches ?? 0)
  if (final) assert.deepEqual(moves.at(-1).waypoint, target)
  for (const [i, m] of moves.entries()) {
    assert.ok(m.n === i + 1 && settled[i].n === m.n && typeof settled[i].ok === 'boolean')
  }
  assert.deepEqual(trace.filter(r => r.kind === 'memory-used').map(r => [r.n, r.key, r.waypoint]),
    vertices.map(m => [m.n, m.key, m.waypoint]))
  const counts = new Map()
  for (const v of vertices) {
    const leg = start.route.find(l => l.id === v.id)
    assert.ok(leg && v.key === leg.key && v.total === leg.vertices.length)
    const index = (counts.get(leg.fp) || 0) + 1
    assert.equal(v.index, index)
    assert.deepEqual(v.waypoint, leg.vertices[index - 1])
    counts.set(leg.fp, index)
  }
  const legs = e?.legs || []
  assert.deepEqual(legs.filter(l => l.dispatches).map(l => l.fp), [...counts.keys()])
  for (const l of legs) {
    const leg = start.route.find(v => v.fp === l.fp)
    assert.ok(leg && l.mode === leg.mode && l.atBaseline && l.verifiedAtBaseline && l.idAtBaseline)
    assert.equal(l.dispatches, counts.get(l.fp) || 0)
  }
  assert.equal(!!e?.altered, legs.length > 0)
  assert.equal(final, ['arrived', 'last-step-failed'].includes(e?.outcome))
  if (final) {
    assert.ok(vertices.length)
    assert.equal(settled.at(-1).ok, e.outcome === 'arrived')
    if (!e.replans) {
      assert.ok(settled.slice(1, -1).every(s => s.ok))
      assert.deepEqual(vertices.map(v => [v.id, v.index]), legs.flatMap(l => {
        const leg = start.route.find(v => v.fp === l.fp)
        return leg.vertices.map((_, i) => [leg.id, i + 1])
      }))
    }
  }
  if (!start.keep) assert.ok(!vertices.length && !legs.length && !final)
  return { plain: settled[0], retainedVertices: vertices.length }
}

function evaluate(start, trace, text, commands, dir) {
  const { session, keep, key } = start
  assert.ok(arms.includes(key) && keep === (key !== 'contrast-reset') && near(start.pos, A))
  assert.match(session, /^[a-f0-9]{12}$/)
  const events = kind => trace.filter(r => r.kind === kind)
  assert.ok(D.clean(trace) && !events('survey').length && !events('memory-learned').length)
  assert.ok(trace.every(r => ['ready', 'dispatch', 'settled', 'sample', 'decision', 'memory-used', 'traverse', 'done', 'goal', 'obstacle'].includes(r.kind)))
  const ready = trace[0], [done] = events('done'), [d] = events('decision')
  assert.ok(ready.kind === 'ready' && ready.world === start.worldId && ready.player === start.player)
  assert.deepEqual(ready.segments, Object.keys(ready.routes))
  assert.equal(done.action, 'probe')
  if (!keep) assert.deepEqual([ready.segments, ready.routes, ready.obstacles, start.route], [[], {}, {}, []])
  else assert.ok(start.route.length && start.route.every(l => l.vertices.length && ready.routes[l.id]?.key === l.key))
  const samples = events('sample')
  assert.ok(samples.every(s => !s.target))
  assert.ok(samples.slice(0, -1).every(s => typeof s.during === 'boolean'))
  assert.deepEqual(commands, [...R.setupFor(course), ...samples.map(() => R.position)])
  assert.ok(trace.indexOf(samples.at(-1)) > trace.indexOf(done))
  const clock = timing(dir, trace)
  assert.ok(Number.isSafeInteger(ready.beforeAttach) && ready.beforeAttach > 0 &&
    Number.isSafeInteger(ready.readyAt) && ready.beforeAttach <= ready.readyAt && ready.readyAt <= clock.zero + 100)
  const observation = measure({ trace, start })
  assert.ok(observation.seconds <= 480)
  assert.deepEqual(events('goal').map(g => [g.source, g.pos]), observation.reached ? [['RCON Pos', observation.end]] : [])
  if (observation.reached) assert.equal(trace.at(-1).kind, 'goal')
  const { measures, problems } = design.extractMeasures(design.probe(course.probe), {
    events: trace.filter(r => Object.hasOwn(design.EVENT_KINDS, r.kind)), limitSeconds: 480
  })
  assert.deepEqual(problems, [])
  const count = d.bypass === true ? 0 : 1
  assert.deepEqual(done.receipt, { session, writer: { on: true, why: null, episodes: count, dropped: 0, errors: 0 }, saveErrors: 0 })
  const lines = text.split('\n')
  assert.equal(lines.length, count + 2)
  assert.equal(lines.at(-1), '')
  checkHeader(start, JSON.parse(lines[0]), ready)
  const parsed = RE.parse(text)
  assert.equal(parsed.episodes.length, count)
  const [e] = parsed.episodes
  const { plain, retainedVertices } = dispatch(start, trace, e)
  let differs = null
  if (e) differs = encounter(start, ready, d, done, e, clock, plain)
  else assert.ok(d.ok === plain.ok && done.ok === plain.ok)
  const success = e?.outcome === 'arrived'
  if (success) assert.equal(d.via, 'verified-route')
  const keys = start.route.map(l => l.key)
  if (!success) assert.equal(events('traverse').length, 0)
  const verifiedArrival = !!(success && observation.reached && retainedVertices && D.audit(trace, keys, course))
  if (verifiedArrival) assert.deepEqual(events('traverse').map(r => r.edge), keys)
  return { session, timing: clock, observation, outcome: e?.outcome ?? 'no-opportunity',
    pair: e?.obstaclePair ?? null, differs, from: d.from ?? null, prior: d.prior ?? null,
    retainedVertices, verifiedArrival, plainArrival: !e && plain.ok && observation.reached,
    walkerOk: done.ok, disagreement: observation.reached !== done.ok,
    score: measures.secondsToGoalCapped }
}

function counts(reports) {
  const arms = Object.keys(reports)
  const count = fn => arms.filter(k => fn(reports[k])).length
  return {
    probes: arms.length, plainArrivals: count(r => r.plainArrival), misses: count(r => !r.observation.reached),
    walkerFailures: count(r => !r.walkerOk), disagreements: count(r => r.disagreement),
    noOpportunity: count(r => !r.pair), noPrior: count(r => r.prior === 0),
    neitherPrior: count(r => r.pair && !r.pair.cell.hits && !r.pair.proximity.hits),
    proximityOnlyPrior: count(r => r.pair && !r.pair.cell.hits && r.pair.proximity.hits),
    cellOnlyPrior: count(r => r.pair && r.pair.cell.hits && !r.pair.proximity.hits),
    failedDispatches: count(r => r.retainedVertices && !r.walkerOk),
    differingLookups: count(r => r.differs), dispatched: count(r => r.retainedVertices > 0),
    verifiedArrivals: count(r => r.verifiedArrival)
  }
}

function summarize(reports) {
  const { off, on } = reports
  const signature = r => [r.outcome, r.prior, r.pair?.relation, r.pair?.cell.hits, r.pair?.proximity.hits,
    r.retainedVertices, r.observation.reached, r.verifiedArrival]
  return {
    ...counts(reports),
    placeboAgreement: JSON.stringify(signature(reports['placebo-a'])) === JSON.stringify(signature(reports['placebo-b'])),
    arrivalContrast: on.observation.reached === off.observation.reached ? (on.observation.reached ? 'both' : 'neither')
      : on.observation.reached ? 'on-only' : 'off-only',
    onMinusOff: { score: on.score - off.score, seconds: on.observation.seconds - off.observation.seconds,
      blocks: on.observation.blocks - off.observation.blocks }
  }
}

const protocol = { arms, env, checkHeader, timing, evaluate, counts, summarize }
async function main(args) {
  assert.ok(args.length === 1 && ['--dry-run', '--run-development'].includes(args[0]), 'use --dry-run or --run-development')
  const plan = await dryRun()
  if (args[0] === '--dry-run') return console.log(JSON.stringify(plan, null, 2))
  await run(plan, protocol)
}

if (require.main === module) main(process.argv.slice(2)).catch(e => { console.error(e); process.exitCode = 1 })
module.exports = { dryRun, main, protocol }
