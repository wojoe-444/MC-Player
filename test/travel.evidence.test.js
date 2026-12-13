// Route decision evidence (brain/nav/travel/evidence.js, read by tools/offline/lib/route-evidence.js): the REAL BOT_ROUTES decision (use.js prefer) over a real network
// (model.js + plan.js + follow.js), with a stub navigator that walks wherever it is sent. No server, no pathfinder, no live data, no file outside a temp folder.
// Each test is a control the evaluator needs: a stage that did not happen must not earn credit, and a route learned in the same arm must not pass as retained memory.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const H = require('./travel.helpers')
const { createUse } = require('../brain/nav/travel/use')
const EV = require('../brain/nav/travel/evidence')
const RE = require('../tools/offline/lib/route-evidence')

const DETOUR = [[0.5, 64, 0.5], [0.5, 64, 36.5], [30.5, 64, 36.5], [40.5, 64, 0.5]]
const OTHER = [[-80.5, 64, -80.5], [-80.5, 64, -40.5], [-40.5, 64, -40.5]]          // an unrelated route, far from the bot
const TARGET = { x: 40.5, y: 64, z: 0.5 }
const LABEL = "Walter's secret base"
const SALT = 'arm-salt-7d1e'
const ENV = (file = path.join(H.tmp('route-ev-'), 'evidence.jsonl')) => ({ BOT_ROUTE_EVIDENCE: '1', BOT_ROUTE_EVIDENCE_FILE: file, BENCH_PORT: '25599', BOT_WORLD_ID: 'campaign:evidence-test:1' })

class GoalNear { constructor(x, y, z, r) { Object.assign(this, { x, y, z, r }) } }
const goals = { GoalNear }

function learn(net, c, pts = DETOUR) { for (let k = 0; k < 2; k++) { net.recordJourney(H.journey(pts, { from: 'home', to: 'far side' })); c.adv(60000) } }

// one arm's decision maker: the production createUse, a stub navigator, and (optionally) evidence written to `lines`
function rig({ net, c, mode = 'on', lines = null, evidence, fail = () => false, write } = {}) {
  const bot = { entity: { position: { x: 0.5, y: 64, z: 0.5 } } }
  const calls = []
  const nav = {
    async gotoOnce(goal, opts = {}) {
      calls.push([goal.x, goal.y, goal.z])
      c.adv(500)
      if (fail(goal, calls.length)) return { ok: false, err: 'stuck', label: opts.label }
      bot.entity.position = { x: goal.x + 0.5, y: goal.y, z: goal.z + 0.5 }
      return { ok: true, label: opts.label }
    }
  }
  const ev = evidence !== undefined ? evidence : (lines ? EV.createEvidence({ env: ENV(), statePath: n => path.resolve('state', n), net, now: c.now, salt: SALT, write: write || ((l) => lines.push(l)) }) : null)
  const use = createUse({ net, nav, bot, goals, now: c.now, mode: () => mode, bag: () => ({ items: {} }), tod: () => 1000, ticks: () => 0, evidence: ev })
  const go = (o = {}) => use.prefer({ goal: { x: 40, y: 64, z: 0 }, target: TARGET, plain: { err: 'path search timed out' }, label: LABEL, ...o })
  const back = () => { bot.entity.position = { x: 0.5, y: 64, z: 0.5 } }
  return { use, go, back, calls, bot, ev }
}
const episodes = (lines) => lines.map(l => JSON.parse(l)).filter(r => r.kind === 'route-evidence')
const text = (lines) => lines.join('\n') + '\n'

// a retained arm: a previous life learned the route and met the obstacle once; this process loads that network, then meets the obstacle again
function retainedArm(o = {}) {
  const t = H.open(); learn(t.net, t.c)
  t.net.noteObstacle({ from: { x: 0.5, y: 64, z: 0.5 }, to: TARGET, err: 'path search timed out' }); t.c.adv(60000)
  const lines = []
  return { ...t, lines, r: rig({ net: t.net, c: t.c, lines, ...o }) }
}
// a reset arm that learns the same route inside the run, then meets the obstacle twice
function learnedArm(o = {}) {
  const t = H.open()
  const lines = []
  const r = rig({ net: t.net, c: t.c, lines, ...o })          // the baseline is taken here, on an empty network
  learn(t.net, t.c)
  return { ...t, lines, r }
}

test('cross-cell recurrence retains baseline identity through failure, invalidation, restart and success', async () => {
  const dir = H.tmp(), c = H.clock()
  const first = { x: -31, y: 64, z: 1 }, again = { x: -31, y: 64, z: -3 }, target = { x: 28, y: 64, z: 0 }
  const { net } = H.open({ dir, c })
  learn(net, c, [[-31, 64, 1], [-31, 64, 36], [28, 64, 36], [28, 64, 0]])
  net.noteObstacle({ from: first, to: target, err: 'timeout' })
  net.obstacleTried(first, target, false)
  const [fp] = EV.baselineOf(net.data, SALT).obstacleFps
  async function probe(fail) {
    const loaded = H.open({ dir, c, cfg: { obstacleProximity: true } }).net
    const lines = [], r = rig({ net: loaded, c, lines, fail: () => fail })
    r.bot.entity.position = again
    await r.go({ target, goal: target, plain: { err: 'stuck' } })
    const [e] = episodes(lines)
    assert.deepEqual(e.obstacle, { fp, atBaseline: true })
    assert.equal(Object.keys(loaded.data.obstacles).length, 1)
    return { loaded, e, r }
  }
  const failed = await probe(true)
  assert.equal(failed.e.hits, 2)
  assert.equal(failed.e.outcome, 'route-failed')
  assert.equal(failed.r.use.stats.invalidated, 1)
  assert.ok(failed.loaded.segments()[0].blocked)
  assert.ok(failed.loaded.obstacleCool(first, target) > 0)
  const cooled = await probe(false)
  assert.equal(cooled.e.outcome, 'cooling')
  assert.equal(cooled.r.calls.length, 0)
  c.adv(31 * 60000)
  const success = await probe(false)
  assert.equal(success.e.outcome, 'arrived')
  const o = success.loaded.data.obstacles['-3,0>2,0']
  assert.equal(o.solvedBy, 'verified-route')
  assert.equal(o.fails, 0)
  assert.equal(o.coolUntil, 0)
  assert.equal(o.tries, 3)
})

// ---------------------------------------------------------------- the switch
test('evidence is off unless explicitly requested in an offline run with an absolute file outside the bot state, and off writes nothing', () => {
  const { net } = H.open()
  const state = H.tmp('route-ev-state-')
  const statePath = (n) => path.join(state, n)
  const on = ENV()
  assert.equal(EV.offlineGate(on, statePath).on, true)
  assert.equal(EV.offlineGate(on).on, false)
  const offs = [
    { ...on, BOT_ROUTE_EVIDENCE_FILE: path.join(state, '..notes', 'ev.jsonl') },
    {}, { ...on, BOT_ROUTE_EVIDENCE: 'on' }, { ...on, BOT_ROUTE_EVIDENCE_FILE: 'evidence.jsonl' }, { ...on, BOT_ROUTE_EVIDENCE_FILE: '' },
    { ...on, BENCH_PORT: '' }, { ...on, BOT_WORLD_ID: 'local:walters-world' }, { ...on, BOT_WORLD_ID: '' },
    { ...on, BOT_ROUTE_EVIDENCE_FILE: path.join(state, 'evidence.jsonl') }, { ...on, BOT_ROUTE_EVIDENCE_FILE: path.join(state, 'sub', 'e.jsonl') }
  ]
  for (const env of offs) {
    const lines = []
    const ev = EV.createEvidence({ env, net, statePath, salt: SALT, write: (l) => lines.push(l) })
    assert.equal(ev.on, false, JSON.stringify(env))
    assert.equal(ev.open(), EV.NOOP)
    assert.deepEqual(lines, [], 'off writes nothing: ' + JSON.stringify(env))
  }
})

test('wired through attach(): the header goes to the given file only, nothing appears in the state folder, and the decision mode is untouched', () => {
  const dir = H.tmp('route-ev-attach-'), out = H.tmp('route-ev-out-')
  fs.mkdirSync(path.join(dir, 'state'))
  const file = path.join(out, 'evidence.jsonl')
  const api = { worldId: 'campaign:evidence-test:1', profile: { get: () => ({ name: 'ozogo444' }) }, statePath: (n) => path.join(dir, 'state', n), now: () => 1_800_000_000_000 }
  const bot = { entity: { position: { x: 0, y: 64, z: 0 } }, inventory: { items: () => [] }, on() {}, removeListener() {} }
  const T = require('../brain/nav/travel').attach({ api, bot, nav: {}, goals, dir: path.join(dir, 'memory', 'travel'), env: ENV(file) })
  assert.ok(T.net, T.reason)
  assert.equal(T.evidence.on, true)
  assert.equal(T.mode(), 'off', 'evidence does not switch BOT_ROUTES on')
  const recs = fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(recs.length, 1); assert.equal(recs[0].kind, 'route-evidence-header')
  assert.deepEqual(fs.readdirSync(path.join(dir, 'state')), [])
  const live = require('../brain/nav/travel').attach({ api: { ...api, worldId: 'walters-world' }, bot, nav: {}, goals, dir: path.join(dir, 'memory', 'travel2'), env: { ...ENV(file), BOT_WORLD_ID: '' } })
  assert.equal(live.evidence.on, false, 'a live world never records evidence')
})

// ---------------------------------------------------------------- the decision does not change
test('parity: the same encounters with evidence on and with none give the same choices, the same navigator calls and the same network', async () => {
  const run = async (withEvidence) => {
    const t = H.open(); learn(t.net, t.c)
    const r = rig({ net: t.net, c: t.c, lines: withEvidence ? [] : null })
    const out = []
    out.push(await r.go()); r.back()
    out.push(await r.go()); r.back()
    out.push(await r.go())
    return { out, calls: r.calls, data: JSON.stringify(t.net.data), stats: JSON.stringify(r.use.status()) }
  }
  const a = await run(false), b = await run(true)
  assert.deepEqual(b.out, a.out); assert.deepEqual(b.calls, a.calls)
  assert.equal(b.data, a.data); assert.equal(b.stats, a.stats)
  assert.equal(a.out[1].via, 'verified-route', 'the scenario does exercise a real route choice')
})

test('a failing evidence writer changes nothing: the decision still walks and arrives, and the failure is only counted', async () => {
  const t = H.open(); learn(t.net, t.c)
  const r = rig({ net: t.net, c: t.c, lines: [], write: () => { throw new Error('disk full') } })
  await r.go(); r.back()
  const res = await r.go()
  assert.equal(res.ok, true); assert.equal(res.via, 'verified-route')
  assert.ok(r.ev.status().errors >= 2)
})

// ---------------------------------------------------------------- stage controls: no read or no change earns nothing
test('no opportunity: a header and no episode is "no-opportunity", and no file at all is "unknown", never a zero', () => {
  const { net, c } = retainedArm()
  const lines = []
  rig({ net, c, lines })
  assert.equal(RE.assess(text(lines)).verdict, 'no-opportunity')
  assert.equal(RE.assess(null).verdict, 'unknown')
  assert.equal(RE.assess('').verdict, 'unknown')
})

test('mode off: an opportunity with no read and no network write; no credit', async () => {
  const a = retainedArm({ mode: 'off' })
  const before = JSON.stringify(a.net.data)
  assert.equal(await a.r.go(), null)
  assert.equal(JSON.stringify(a.net.data), before, 'off reads and writes nothing')
  const [e] = episodes(a.lines)
  assert.equal(e.opportunity, true); assert.equal(e.mode, 'off'); assert.equal(e.read, false); assert.equal(e.outcome, 'mode-off')
  const s = RE.assess(text(a.lines))
  assert.equal(s.verdict, 'not-used'); assert.equal(s.retainedUsed, 0); assert.deepEqual(s.noCredit, { 'no read': 1 })
})

test('shadow: memory read and a retained route found, but nothing changed and nothing dispatched; no credit', async () => {
  const a = retainedArm({ mode: 'shadow' })
  assert.equal(await a.r.go(), null)
  const [e] = episodes(a.lines)
  assert.deepEqual([e.read, e.considered, e.routeFound, e.wouldAlter, e.altered, e.dispatches, e.outcome], [true, true, true, true, false, 0, 'shadow'])
  assert.equal(e.legs.length > 0 && e.legs.every(l => l.atBaseline), true)
  assert.equal(a.r.calls.length, 0)
  const s = RE.assess(text(a.lines))
  assert.equal(s.retainedRead, 1); assert.equal(s.retainedUsed, 0); assert.deepEqual(s.noCredit, { 'no change': 1 })
})

test('first meeting: the obstacle memory is read but the route is not even considered; no credit', async () => {
  const t = H.open(); learn(t.net, t.c)
  const lines = [], r = rig({ net: t.net, c: t.c, lines })
  assert.equal(await r.go(), null)
  const [e] = episodes(lines)
  assert.deepEqual([e.read, e.hits, e.considered, e.outcome], [true, 1, false, 'not-recurring'])
  assert.equal(e.obstacle.atBaseline, false, 'the obstacle was first met in this process')
  assert.deepEqual(RE.assess(text(lines)).noCredit, { 'no change': 1 })
})

test('altered but never dispatched (aborted before the first step): no credit', async () => {
  const a = retainedArm()
  assert.equal(await a.r.go({ isAborted: () => true }), null)
  const [e] = episodes(a.lines)
  assert.deepEqual([e.altered, e.dispatches, e.outcome], [true, 0, 'aborted'])
  assert.deepEqual(RE.assess(text(a.lines)).noCredit, { 'not dispatched': 1 })
})

// ---------------------------------------------------------------- the positive case, and failure after dispatch
test('retained route: read, considered, altered, dispatched and arrived over legs that were in the network at the baseline', async () => {
  const a = retainedArm()
  const res = await a.r.go()
  assert.equal(res.via, 'verified-route')
  const [e] = episodes(a.lines)
  assert.deepEqual([e.read, e.hits, e.considered, e.routeFound, e.altered, e.outcome], [true, 2, true, true, true, 'arrived'])
  assert.equal(e.dispatches, a.r.calls.length); assert.ok(e.dispatches > 1)
  assert.equal(e.obstacle.atBaseline, true)
  const s = RE.assess(text(a.lines))
  assert.deepEqual([s.verdict, s.retainedUsed, s.retainedArrived, s.learnedInArmUsed], ['retained-route-used', 1, 1, 0])
})

test('dispatched and failed: the retained route was used but did not arrive; arrival is not credited', async () => {
  const a = retainedArm({ fail: (g, n) => n >= 2 })
  assert.equal(await a.r.go(), null)
  const [e] = episodes(a.lines)
  assert.equal(e.outcome, 'route-failed'); assert.ok(e.dispatches >= 2)
  const s = RE.assess(text(a.lines))
  assert.deepEqual([s.retainedUsed, s.retainedArrived, s.arrived], [1, 0, 0])
})

// ---------------------------------------------------------------- provenance: learned in the arm is not retained memory
test('a route learned in the same arm is used and arrives but earns no retained credit', async () => {
  const a = learnedArm()
  await a.r.go(); a.r.back()
  const res = await a.r.go()
  assert.equal(res.via, 'verified-route')
  const e = episodes(a.lines)[1]
  assert.equal(e.outcome, 'arrived'); assert.ok(e.legs.every(l => !l.atBaseline))
  const s = RE.assess(text(a.lines))
  assert.deepEqual([s.verdict, s.arrived, s.retainedUsed, s.learnedInArmUsed], ['not-used', 1, 0, 1])
})

test('local segment ids collide across arms: both arms walk the same ids, only the fingerprint tells retained from learned', async () => {
  const R = retainedArm(), L = learnedArm()
  await R.r.go()
  await L.r.go(); L.r.back(); await L.r.go()
  const idsR = R.r.use.status().last.legs, idsL = L.r.use.status().last.legs
  assert.deepEqual(idsR, idsL, 'the same local ids (' + idsR.join(',') + ') in both arms')
  assert.equal(RE.assess(text(R.lines)).retainedUsed, 1)
  assert.equal(RE.assess(text(L.lines)).retainedUsed, 0)
})

test('an id reused inside one arm (network rebuilt after a quarantine) is not mistaken for the baseline segment', async () => {
  const t = H.open(); learn(t.net, t.c, OTHER)
  const lines = [], r = rig({ net: t.net, c: t.c, lines })
  const baselineIds = Object.keys(t.net.data.segments)
  for (const k of ['segments', 'nodes', 'obstacles']) for (const id of Object.keys(t.net.data[k])) delete t.net.data[k][id]
  t.net.data.seq = 0
  learn(t.net, t.c)
  await r.go(); r.back()
  assert.equal((await r.go()).via, 'verified-route')
  const used = r.use.status().last.legs
  assert.ok(used.some(id => baselineIds.includes(id)), `a chosen id (${used}) is one the baseline had (${baselineIds})`)
  const e = episodes(lines)[1]
  assert.ok(e.legs.some(l => l.idAtBaseline) && e.legs.every(l => !l.atBaseline))
  const s = RE.assess(text(lines))
  assert.equal(s.retainedUsed, 0); assert.ok(s.idWouldMislead >= 1)
})

test('the same route lost and re-learned inside the arm (same cells, same mode, new ids) is learned, not retained', async () => {
  const t = H.open(); learn(t.net, t.c)
  const lines = [], r = rig({ net: t.net, c: t.c, lines })               // the baseline holds this very route
  for (const k of ['segments', 'nodes', 'obstacles']) for (const id of Object.keys(t.net.data[k])) delete t.net.data[k][id]
  t.net.data.seq = 0
  learn(t.net, t.c)
  await r.go(); r.back()
  assert.equal((await r.go()).via, 'verified-route')
  const s = RE.assess(text(lines))
  assert.deepEqual([s.retainedUsed, s.learnedInArmUsed], [0, 1])
})

test('a restart mid-arm: the second header already holds what the arm learned; the arm baseline (first header or the harness checkpoint) still says learned', async () => {
  const t = H.open()
  const lines = []
  EV.createEvidence({ env: ENV(), statePath: n => path.resolve('state', n), net: t.net, now: t.c.now, salt: SALT, write: (l) => lines.push(l) })      // arm start, empty network
  const checkpoint = EV.baselineOf(JSON.parse(JSON.stringify(t.net.data)), SALT)
  learn(t.net, t.c)
  const r = rig({ net: t.net, c: t.c, lines })                                                              // the restarted process: a new session and header
  await r.go(); r.back()
  assert.equal((await r.go()).via, 'verified-route')
  const e = episodes(lines)[1]
  assert.ok(e.legs.every(l => l.atBaseline), 'the session flag alone would say "retained"')
  const s = RE.assess(text(lines))
  assert.deepEqual([s.sessions, s.retainedUsed, s.learnedInArmUsed], [2, 0, 1]); assert.ok(s.sessionFlagWouldMislead >= 1)
  // the first header lost: trusting what is left would leak credit; the harness's own baseline does not
  const tail = lines.slice(1)
  assert.equal(RE.assess(text(tail)).retainedUsed, 1, 'documented hazard: the first header is load-bearing')
  const h = RE.assess(text(tail), { baseline: checkpoint })
  assert.deepEqual([h.baselineSource, h.retainedUsed], ['harness', 0])
})

test('the harness baseline from the checkpoint file matches the bot header for a retained arm', async () => {
  const a = retainedArm()
  await a.r.go()
  const header = JSON.parse(a.lines[0])
  const fromFile = EV.baselineOf(JSON.parse(JSON.stringify(a.net.data)), SALT)
  for (const fp of header.baseline.segmentFps) assert.ok(fromFile.segmentFps.includes(fp))
  assert.equal(RE.assess(text(a.lines), { baseline: fromFile }).retainedUsed, 1)
  assert.equal(RE.assess(text(a.lines), { baseline: EV.baselineOf(a.net.data, 'another-salt') }).retainedUsed, 0, 'a wrong salt matches nothing')
})

// ---------------------------------------------------------------- forged or broken records earn nothing
test('records that skip a stage are invalid and earn nothing', async () => {
  const a = retainedArm()
  await a.r.go()
  const [h] = a.lines, good = JSON.parse(a.lines[1])
  const forge = (o, seq) => JSON.stringify({ ...good, seq, ...o })
  const bad = [
    forge({ altered: false, outcome: 'route-failed' }, 11),                               // dispatched without a chosen route
    forge({ dispatches: 0 }, 12),                                                         // arrived without a dispatch
    forge({ mode: 'shadow', wouldAlter: true, altered: false, outcome: 'shadow' }, 13),   // a shadow that walked
    forge({ mode: 'off' }, 14),                                                           // mode off that read and acted
    forge({ read: false }, 15),                                                           // considered without a read
    forge({ outcome: 'teleported' }, 16),                                                 // outside the closed list
    forge({ legs: [{ fp: 'x' }] }, 17),
    JSON.stringify({ ...good, session: 'nosuchsession', seq: 18 }),                       // no header for it
    '{ not json'
  ]
  const s = RE.assess([h, ...bad].join('\n'))
  assert.equal(s.verdict, 'invalid'); assert.equal(s.retainedUsed, 0); assert.equal(s.opportunities, 0)
  assert.equal(Object.values(s.invalid).reduce((a, b) => a + b, 0), 8); assert.equal(s.malformed, 1)
  const dup = RE.assess([h, a.lines[1], a.lines[1]].join('\n'))
  assert.equal(dup.retainedUsed, 1, 'a duplicated line counts once'); assert.equal(dup.invalid['duplicate episode'], 1)
  const early = RE.assess([a.lines[1], h].join('\n'))
  assert.equal(early.retainedUsed, 0, 'an episode written before its header is not trusted')
})

// ---------------------------------------------------------------- privacy
test('nothing private leaves: no coordinates, labels, segment ids, salt or free text; fixed keys only', async () => {
  const a = retainedArm({ fail: (g, n) => n === 3 })
  await a.r.go(); a.r.back(); await a.r.go(); a.r.back(); await a.r.go({ isAborted: () => true })
  const all = a.lines.join('\n')
  for (const bad of [LABEL, 'secret', SALT, '40.5', '36.5', '"s1"', '"s3"', 'stuck', 'timed out', 'home', 'far side', 'overworld', 'evidence-test']) assert.ok(!all.includes(bad), 'leaked: ' + bad)
  const HEADER = ['v', 'kind', 'session', 'loaded', 'baseline'], EPISODE = ['v', 'kind', 'session', 'seq', 'at', 'mode', 'opportunity', 'read', 'hits', 'obstacle', 'considered', 'routeFound', 'altered', 'wouldAlter', 'legs', 'replans', 'dispatches', 'outcome', 'ms']
  for (const r of a.lines.map(l => JSON.parse(l))) {
    assert.deepEqual(Object.keys(r).sort(), (r.kind === 'route-evidence-header' ? HEADER : EPISODE).slice().sort())
    if (r.kind === 'route-evidence') {
      for (const l of r.legs) assert.deepEqual(Object.keys(l).sort(), ['atBaseline', 'dispatches', 'fp', 'idAtBaseline', 'mode', 'verifiedAtBaseline'])
      assert.ok(EV.OUTCOMES.has(r.outcome))
    }
  }
})

test('the bot side never reads evidence and never loads the evaluator', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'brain', 'nav', 'travel', 'evidence.js'), 'utf8').replace(/\/\/.*$/gm, '')
  assert.doesNotMatch(src, /readFileSync|readdirSync|existsSync|createReadStream|require\(['"][^'"]*tools\//)
  assert.doesNotMatch(src, /writeFileSync|renameSync|mkdirSync|createWriteStream|unlinkSync/, 'append to the one given file only')
  const use = fs.readFileSync(path.join(__dirname, '..', 'brain', 'nav', 'travel', 'use.js'), 'utf8').replace(/\/\/.*$/gm, '')
  assert.doesNotMatch(use, /E\.(status|records|legs\(\)|baseline)|if \(E\.|E\.[a-z]+\([^)]*\)\s*[?&|]/, 'the decision never branches on evidence')
})

test('a retained leg planned beyond a failed new leg earns no credit', async () => {
  const a = retainedArm({ fail: () => true })
  await a.r.go()
  const [header, line] = a.lines
  const e = JSON.parse(line)
  assert.ok(e.legs[0].dispatches > 0)
  const old = e.legs[0]
  e.legs = [{ ...old, fp: '0123456789abcdef' }, { ...old, dispatches: 0 }]
  const result = RE.assess(text([header, JSON.stringify(e)]))
  assert.equal(result.retainedRead, 1)
  assert.equal(result.retainedUsed, 0)
  assert.equal(result.learnedInArmUsed, 1)
})

test('diagnostics require offline evidence and attach reports the network override', () => {
  const dir = H.tmp(), file = path.join(dir, 'out.jsonl')
  const env = { ...ENV(file), BOT_ROUTE_OBSTACLE_DIAGNOSTICS: '1', BOT_ROUTE_OBSTACLE_PROXIMITY: 'on' }
  const api = { worldId: env.BOT_WORLD_ID, profile: { get: () => ({ name: 'ozo' }) }, statePath: n => path.join(dir, 'state', n) }
  const bot = { entity: { position: { x: 0, y: 64, z: 0 } }, inventory: { items: () => [] }, on() {}, removeListener() {} }
  const { net } = require('../brain/nav/travel').attach({ api, bot, nav: {}, goals, dir: path.join(dir, 'travel'), env,
    cfg: { network: { obstacleProximity: false, obstacleCell: 9 } } })
  const header = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(header.obstacleDiagnostics, { proximity: false, cellSize: 9 })
  for (const override of [{ BOT_WORLD_ID: 'live' }, { BENCH_PORT: '' }, { BOT_ROUTE_EVIDENCE: '0' }]) {
    const ev = EV.createEvidence({ env: { ...env, ...override }, net, statePath: api.statePath })
    assert.equal(ev.on, false)
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), header)
})
test('paired evidence observes the pre-hit map, preserves credit and follows effective config', async () => {
  async function run(enabled, active, salt = SALT) {
    const { net, c } = H.open({ cfg: { obstacleProximity: active } })
    learn(net, c)
    net.noteObstacle({ from: { x: 0.5, y: 64, z: -1 }, to: TARGET })
    const lines = []
    const env = { ...ENV(path.resolve('unused')), BOT_ROUTE_OBSTACLE_PROXIMITY: active ? 'off' : 'on',
      BOT_ROUTE_OBSTACLE_DIAGNOSTICS: enabled ? '1' : '0' }
    const evidence = EV.createEvidence({ env, net, now: c.now, salt, statePath: n => path.resolve('state', n), write: l => lines.push(l) })
    const r = rig({ net, c, evidence })
    await r.go()
    const [header, episode] = lines.map(l => JSON.parse(l))
    const { session, obstacleDiagnostics, ...legacy } = header
    const { session: episodeSession, obstaclePair, ...decision } = episode
    return { obstacleDiagnostics, obstaclePair, legacy, decision, calls: r.calls, obstacles: net.data.obstacles, assessment: RE.assess(text(lines)) }
  }
  for (const active of [false, true]) {
    const { obstacleDiagnostics, obstaclePair, ...observed } = await run(true, active)
    const { obstacleDiagnostics: off, obstaclePair: missing, ...control } = await run(false, active)
    assert.equal(off, undefined)
    assert.equal(missing, undefined)
    assert.deepEqual(observed, control)
    assert.deepEqual(obstacleDiagnostics, { proximity: active, cellSize: 12 })
    assert.equal(obstaclePair.relation, 'cross-cell-merge')
    assert.equal(obstaclePair.cell.hits, 0)
    assert.equal(obstaclePair.proximity.hits, 1)
    assert.equal(observed.decision.hits, active ? 2 : 1)
    assert.equal(observed.assessment.retainedUsed, active ? 1 : 0)
    assert.deepEqual(Object.keys(obstaclePair).sort(), ['cell', 'proximity', 'relation'])
    for (const side of [obstaclePair.cell, obstaclePair.proximity]) {
      assert.deepEqual(Object.keys(side).sort(), ['cooling', 'hits', 'keyFp'])
      assert.match(side.keyFp, /^[a-f0-9]{16}$/)
      assert.equal(side.cooling, false)
    }
    assert.notEqual(obstaclePair.cell.keyFp, obstaclePair.proximity.keyFp)
    const other = await run(true, active, 'different')
    assert.notEqual(obstaclePair.cell.keyFp, other.obstaclePair.cell.keyFp)
    assert.notEqual(obstaclePair.proximity.keyFp, other.obstaclePair.proximity.keyFp)
  }
})

test('paired reads leave state untouched and distinguish key agreement from jump cooldown', () => {
  const { net, c } = H.open()
  const from = { x: 1, y: 64, z: 1 }
  net.noteObstacle({ from, to: TARGET })
  net.obstacleTried(from, TARGET, false)
  net.obstacleTried(from, TARGET, false)
  const before = JSON.stringify(net.data)
  let saves = 0
  net.store.save = () => { saves++ }
  const same = net.obstaclePair(from, TARGET)
  assert.equal(same.relation, 'agreement')
  assert.deepEqual(same.cell, same.proximity)
  // Two nearby barriers with the same approach can look identical to both matchers.
  assert.deepEqual(net.obstaclePair({ ...from, z: 3 }, TARGET), same)
  const distinct = net.obstaclePair(from, { ...TARGET, z: 2 })
  assert.equal(distinct.relation, 'in-cell-split')
  assert.deepEqual(distinct.cell, same.cell)
  assert.equal(distinct.proximity.hits, 0)
  assert.equal(distinct.proximity.cooling, false)
  const jump = () => net.obstaclePair({ ...from, y: 65, z: -1 }, { ...TARGET, y: 65, horizontal: true })
  const pair = jump()
  assert.equal(pair.relation, 'agreement')
  assert.equal(pair.cell.hits, 0)
  assert.equal(pair.proximity.hits, 0)
  assert.equal(pair.cell.cooling, false)
  assert.equal(pair.proximity.cooling, true)
  c.adv(30 * 60000)
  assert.equal(jump().proximity.cooling, false)
  assert.equal(JSON.stringify(net.data), before)
  assert.equal(saves, 0)
})
