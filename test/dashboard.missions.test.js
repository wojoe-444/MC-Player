// Missions page (issue #459): dashboard/missioncast.js and GET /api/missions over SYNTHETIC fixtures only (test/dashboard.missions.fixtures.js).
// No Minecraft, no game server, no network, no live bot data. The HTTP test starts the dashboard on a free localhost port over a temp folder and stops that child by its handle.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const net = require('net')
const { spawn } = require('child_process')
const { buildMissions, THRESHOLDS } = require('../dashboard/missioncast')
const { writeFixtures, LEAKS, MIN, HOUR } = require('./dashboard.missions.fixtures')

const REPO = path.join(__dirname, '..')
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'missions-'))
const J = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof o === 'string' ? o : JSON.stringify(o)) }
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)) }) })
function setup() { const now = Date.now(), fx = writeFixtures(tmp(), now); return { now, fx, out: buildMissions({ bots: fx.bots, now }) } }

test('two fixtures: a live agent is current, a silent one is last known and its mission is never called active-now', () => {
  const { out } = setup()
  assert.strictEqual(out.readOnly, true)
  const o = out.bots.ozo, s = out.bots.smeo
  assert.strictEqual(o.connection.state, 'live')
  assert.strictEqual(o.mission.claim, 'current')
  assert.deepStrictEqual(o.summary.mission.progress, { done: 5, of: 16, unit: 'iron delivered' })
  assert.strictEqual(o.mission.phase, 'return')
  assert.strictEqual(o.mission.trip.stage, 'return')
  assert.ok(o.mission.tree.length === 4 && o.mission.tree[0].depth === 0 && o.mission.tree.slice(1).every(n => n.depth === 1))
  assert.ok(o.mission.budget.find(b => b.key === 'ms').used === 41 * MIN)
  assert.strictEqual(s.connection.state, 'offline')
  assert.strictEqual(s.mission.claim, 'lastKnown')
  assert.strictEqual(s.mission.status, 'active')               // the stored status is kept, but only as a last-known claim
  assert.strictEqual(s.mission.deadlinePassed, true)
  assert.ok(s.connection.note && /last record/.test(s.connection.note))
})

test('unknown is not zero: a missing source says so, in the state and in the sentence the page shows', () => {
  const { out } = setup()
  const s = out.bots.smeo
  const by = Object.fromEntries(s.sources.map(x => [x.name, x.state]))
  assert.deepStrictEqual([by.trace, by.experience, by.travel, by.world], ['missing', 'missing', 'missing', 'unreadable'])
  assert.strictEqual(s.confidence.state, 'unknown')
  assert.strictEqual(s.summary.confidenceShare, null)
  assert.strictEqual(s.summary.staleBeliefs, null)
  assert.strictEqual(s.commitments.state, 'ok')                // the mission is a commitment we can read ...
  assert.strictEqual(s.commitments.privateOpen, null)          // ... but promises are unknown, not "0"
  assert.match(s.commitments.note, /unknown, not absent/)
  assert.strictEqual(s.route.state, 'unknown')
  assert.strictEqual(s.timeline.filter(t => t.kind === 'decision').length, 0)
  assert.strictEqual(s.summary.lastDecision, null)
})

test('an agent with no files at all is unknown everywhere and nothing throws', () => {
  const dir = tmp()
  const out = buildMissions({ bots: [{ id: 'ozo', name: 'OzoGo444', dir }], now: Date.now() })
  const a = out.bots.ozo
  assert.strictEqual(a.connection.state, 'unknown')
  assert.strictEqual(a.mission.state, 'unknown')
  assert.strictEqual(a.mission.claim, 'unknown')
  assert.strictEqual(a.route.state, 'unknown')
  assert.strictEqual(a.confidence.state, 'unknown')
  assert.deepStrictEqual([a.chains.length, a.timeline.length, a.failures.length], [0, 0, 0])
  assert.ok(a.sources.every(x => x.state === 'missing'))
})

test('heartbeat thresholds: live, stale, offline, and a checkpoint that is too old to describe now', () => {
  const now = Date.now(), fx = writeFixtures(tmp(), now)
  const beat = path.join(fx.ozo, 'brain', 'state', 'views', 'latest.json')
  const at = (ms) => { const b = JSON.parse(fs.readFileSync(beat, 'utf8')); b.at = new Date(now - ms).toISOString(); fs.writeFileSync(beat, JSON.stringify(b)); return buildMissions({ bots: fx.bots, now }).bots.ozo }
  assert.strictEqual(at(THRESHOLDS.live - 1000).connection.state, 'live')
  assert.strictEqual(at(THRESHOLDS.live + 1000).connection.state, 'stale')
  assert.strictEqual(at(THRESHOLDS.silent - 1000).connection.state, 'stale')
  const off = at(THRESHOLDS.silent + 1000)
  assert.strictEqual(off.connection.state, 'offline')
  assert.strictEqual(off.mission.claim, 'lastKnown')
  // live heartbeat, but the mission checkpoint was last written long ago: still not "now"
  const ck = path.join(fx.ozo, 'brain', 'state', 'autopilot-missions.json')
  const c = JSON.parse(fs.readFileSync(ck, 'utf8')); c.savedAt = now - 10 * MIN; fs.writeFileSync(ck, JSON.stringify(c))
  assert.strictEqual(at(1000).mission.claim, 'stale')
  // a heartbeat from the future (a clock off) never reads as negative age
  assert.ok(at(-5 * MIN).connection.ageMs >= 0)
})

test('evidence -> decision -> result -> belief: one failed chain is fully traceable, with its gaps named', () => {
  const { out } = setup()
  const c = out.bots.ozo.chains.find(x => x.cid === 'c-a1-1')
  assert.deepStrictEqual(c.evidence.facts, { pos: [102, 64, 98], hp: 20, held: 'stone_pickaxe' })          // chat and token keys are gone
  assert.strictEqual(c.evidence.observedBy, 'senses')
  assert.deepStrictEqual(c.alternatives.candidates.map(x => x.action), ['iron', 'torches', 'storage'])
  assert.deepStrictEqual(c.alternatives.exclusions, [{ cand: 'k3', rule: 'mission-reserve', why: 'storage would spend the torch reserve' }])
  assert.strictEqual(c.alternatives.selection.chosen, 'k1')
  assert.strictEqual(c.alternatives.forecasts.find(f => f.cand === 'k1').p, 0.7)
  assert.deepStrictEqual(c.skill.expect, { gain: { raw_iron: 3 } })
  assert.strictEqual(c.result.status, 'failure')
  assert.strictEqual(c.result.verified, 'checked')
  assert.match(c.result.why, /torch at y49/)
  assert.strictEqual(c.beliefState, 'recorded')
  const ep = c.beliefs.find(b => b.kind === 'episode')
  assert.ok(ep && ep.link === 'step' && /ladder collided/.test(ep.text), 'the failure episode of the same step is linked as `step`')
  assert.ok(c.beliefs.some(b => b.kind === 'lesson' && b.link === 'step'))
  assert.strictEqual(c.mission, true)
  // links by time alone say so
  const t = out.bots.ozo.chains.find(x => x.cid === 'c-a3-3').beliefs
  assert.ok(t.length && t.every(b => b.link === 'time'))
  assert.ok(t.some(b => b.kind === 'change' && b.rule === 'newer-first-hand') && t.some(b => b.kind === 'map'))
  // a refused (rejected) map correction is never presented as a belief change
  assert.ok(!out.bots.ozo.chains.some(ch => ch.beliefs.some(b => /overworld\|9|9\|9|9\|9\|9/.test(b.text) || /x -> y/.test(b.text))))
})

test('interrupted and unfinished chains: resumed is linked, the open one is pending, none-recorded is not "nothing changed"', () => {
  const { out } = setup()
  const by = Object.fromEntries(out.bots.ozo.chains.map(c => [c.cid, c]))
  assert.strictEqual(by['c-a4-4'].status, 'interrupted')
  assert.strictEqual(by['c-a4-4'].resumedBy, 'c-a5-5')
  assert.strictEqual(by['c-a4-4'].beliefState, 'none-recorded')
  assert.strictEqual(by['c-a5-5'].status, 'unfinished')
  assert.strictEqual(by['c-a5-5'].beliefState, 'pending')
  assert.strictEqual(by['c-a5-5'].resumes, 'c-a4-4')
  assert.ok(by['c-a5-5'].gaps.includes('no-outcome'))
  assert.strictEqual(by['c-a2-2'].alternatives, null)            // no alternatives recorded: null, not an empty "nothing was weighed"
  // with no belief store at all, belief is `unknown`
  const fx = writeFixtures(tmp(), Date.now())
  fs.rmSync(path.join(fx.ozo, 'brain', 'state', 'memory'), { recursive: true })
  const a = buildMissions({ bots: fx.bots }).bots.ozo
  assert.strictEqual(a.chains.find(c => c.cid === 'c-a3-3').beliefState, 'unknown')
})

test('unresolved failures: live holds, lessons in force and open chains are listed; resolved, expired and superseded ones are not', () => {
  const { out } = setup()
  const f = out.bots.ozo.failures
  const kinds = f.map(x => x.kind + ':' + x.id)
  assert.ok(f.some(x => x.kind === 'held-step' && /storage/.test(x.title) && x.reopensWhen.includes('free slots')))
  assert.ok(!kinds.some(k => /fish/.test(k)), 'a hold whose time ran out is not a failure now')
  assert.ok(f.some(x => x.kind === 'lesson'))
  assert.ok(!f.some(x => x.kind === 'chain'), 'c-a1-1 failed but c-a3-3 later succeeded at the same action; c-a4-4 was resumed')
  assert.ok(!f.some(x => x.kind === 'mission'), 'the abandoned iron expedition is superseded by the active one')
  assert.strictEqual(out.bots.ozo.summary.failures, f.length)
  // a failure with no later success stays, and links to its chain for the drilldown
  const fx = writeFixtures(tmp(), Date.now())
  const tf = path.join(fx.ozo, 'brain', 'state', 'runlog', 'trace.jsonl')
  const lines = fs.readFileSync(tf, 'utf8').split('\n').filter(l => l.startsWith('{"v"')).map(l => JSON.parse(l)).filter(r => !(r.cid === 'c-a3-3' || r.cid === 'c-a4-4' || r.cid === 'c-a5-5'))
  fs.writeFileSync(tf, lines.map(r => JSON.stringify(r)).join('\n') + '\n')
  const g = buildMissions({ bots: fx.bots }).bots.ozo.failures.find(x => x.kind === 'chain')
  assert.ok(g && g.cid === 'c-a1-1' && g.verified === 'checked')
})

test('promises: shared ones show in full with overdue computed; private ones are counted and never quoted', () => {
  const { out } = setup()
  const k = out.bots.ozo.commitments
  assert.deepStrictEqual(k.promises.map(p => p.id), ['p2', 'p1', 'p4'])   // open first (the overdue one before the one due later), then closed
  assert.ok(k.promises.find(p => p.id === 'p2').overdue)
  assert.ok(!k.promises.find(p => p.id === 'p1').overdue)
  assert.strictEqual(k.promises.find(p => p.id === 'p4').status, 'kept')
  assert.strictEqual(k.privateOpen, 1)
  assert.ok(!k.promises.some(p => p.text === 'PRIVATE-PROMISE-TEXT'))
  assert.strictEqual(k.mission.title, 'Iron expedition')
  assert.strictEqual(out.bots.ozo.summary.overdue, 1)
})

test('confidence: old beliefs are marked stale or expired and listed first as what to doubt; private beliefs are counted only', () => {
  const { out } = setup()
  const c = out.bots.ozo.confidence
  assert.strictEqual(c.state, 'ok')
  assert.ok(c.stale >= 1 && c.share < 1)
  assert.strictEqual(c.weakest[0].state, 'expired')
  assert.match(c.weakest[0].text, /resource:iron#where/)
  assert.strictEqual(c.hiddenPrivate, 2)                          // the told fact, and its entry in the replacement log
})

test('route: places, verified and blocked routes, a lava hazard (a mob sighting is not one) and resource sites; the position is the last heartbeat', () => {
  const { out } = setup()
  const r = out.bots.ozo.route
  assert.strictEqual(r.state, 'ok')
  assert.deepStrictEqual(r.nodes.filter(n => n.name).map(n => n.name).sort(), ['coal-hill', 'home', 'iron-east'])
  assert.ok(r.edges.some(e => e.status === 'verified' && e.source === 'travel' && e.ok === 6))
  assert.ok(r.edges.some(e => e.status === 'blocked'))
  assert.ok(r.edges.some(e => e.source === 'map' && e.status === 'stale'), 'the old walked leg to coal-hill is shown as old')
  assert.deepStrictEqual(r.hazards.map(h => h.kind), ['lava'])
  assert.ok(r.resources.some(x => x.res === 'iron' && x.n === 4) && r.resources.some(x => x.res === 'coal'))
  assert.deepStrictEqual([r.pos.x, r.pos.z], [182, 92])
  assert.ok(r.bounds.x0 <= 60 && r.bounds.x1 >= 182)
  assert.strictEqual(r.sources.world.state, 'ok')
  assert.strictEqual(out.bots.smeo.route.pos, null)
})

test('isolation: another player\'s memory file in this folder is never read, and a newer-format file is read-only but says so', () => {
  const now = Date.now(), fx = writeFixtures(tmp(), now)
  const wdir = path.join(fx.ozo, 'brain', 'state', 'memory', 'world', 'w-fixture-aaaaaaaaaa')
  J(path.join(wdir, 'smeo444-cccccccccc.json'), { v: 1, kind: 'world-memory', world: { id: 'w-fixture' }, player: 'Smeo444', updated: now, places: { 'SMEO-ONLY-PLACE': { x: 1, y: 1, z: 1, dim: 'overworld', kind: 'x', s: 'told', t: now, cf: 0.9 } }, legs: [], hazards: {}, cells: {} })
  assert.ok(!JSON.stringify(buildMissions({ bots: fx.bots, now })).includes('SMEO-ONLY-PLACE'))
  const f = path.join(wdir, 'ozogo444-bbbbbbbbbb.json'); const w = JSON.parse(fs.readFileSync(f, 'utf8')); w.v = 7; fs.writeFileSync(f, JSON.stringify(w))
  const src = buildMissions({ bots: fx.bots, now }).bots.ozo.sources.find(x => x.name === 'world')
  assert.strictEqual(src.state, 'ok')
  assert.match(src.note, /newer format/)
})

test('privacy: nothing the fixtures hide (chat, tokens, a private promise, a told fact, reasoning, paths, e-mail) is anywhere in the output', () => {
  const { out } = setup()
  const json = JSON.stringify(out)
  for (const leak of LEAKS) assert.ok(!json.includes(leak), `leaked: ${leak}`)
  assert.ok(!/[A-Za-z]:\\\\/.test(json) && !/runtime|AppData/.test(json), 'no absolute path')
  assert.match(json, /\[path\]/)                                // the path in a decision's `why` was replaced, not dropped silently
  // only an allow-list of top-level fields per agent
  assert.deepStrictEqual(Object.keys(out.bots.ozo).sort(), ['chains', 'commitments', 'confidence', 'connection', 'failures', 'id', 'mission', 'name', 'route', 'sources', 'summary', 'timeline', 'trace'])
  for (const c of out.bots.ozo.chains) assert.ok(!('thinking' in c) && !('chat' in (c.evidence.facts || {})))
})

test('hostile data: torn lines, huge arrays and non-objects in every file do not break the page and stay bounded', () => {
  const now = Date.now(), fx = writeFixtures(tmp(), now)
  const st = path.join(fx.ozo, 'brain', 'state')
  const lines = []
  for (let i = 0; i < 400; i++) lines.push(JSON.stringify({ v: 1, ev: 'decision', cid: `c-x-${i}`, at: new Date(now - (400 - i) * 1000).toISOString(), by: 'autopilot', action: 'stone' }), JSON.stringify({ v: 1, ev: 'outcome', cid: `c-x-${i}`, at: new Date(now - (400 - i) * 1000 + 500).toISOString(), status: 'success' }))
  lines.push('not json', '[1,2]', 'null', '{"v":99,"ev":"decision","cid":"c-future"}')
  fs.writeFileSync(path.join(st, 'runlog', 'trace.jsonl'), lines.join('\n'))
  J(path.join(st, 'autopilot-retry.json'), { v: 1, keys: ['x', null, 5, { step: 'x' }] })
  const m = JSON.parse(fs.readFileSync(path.join(st, 'autopilot-missions.json'), 'utf8')); m.missions.push(null, 'x', { id: 'BAD ID', kind: 'x', status: 'active' }); fs.writeFileSync(path.join(st, 'autopilot-missions.json'), JSON.stringify(m))
  const out = buildMissions({ bots: fx.bots, now }), a = out.bots.ozo
  assert.ok(!a.error)
  assert.ok(a.chains.length <= 40 && a.timeline.length <= 60)
  assert.ok(a.trace.skippedLines >= 3)
  assert.strictEqual(a.mission.dropped, 3)
  assert.ok(JSON.stringify(out).length < 400 * 1024, 'the answer stays small enough for a phone')
})

test('GET /api/missions over HTTP: read-only JSON, every other method refused, nothing writable appears in the page code', async () => {
  const now = Date.now(), fx = writeFixtures(tmp(), now)
  const port = await freePort()
  const child = spawn(process.execPath, [path.join(REPO, 'dashboard', 'server.js')], { env: { ...process.env, PORT: String(port), BOT_OZO_DIR: fx.ozo, BOT_SMEO_DIR: fx.smeo, BOT_CODE_DIR: REPO, BOT_REGISTRY: '' }, stdio: 'ignore' })
  try {
    let r
    for (let i = 0; i < 60 && !r; i++) { try { r = await fetch(`http://127.0.0.1:${port}/api/missions`) } catch { await new Promise(x => setTimeout(x, 100)) } }
    assert.ok(r, 'server did not start')
    assert.strictEqual(r.status, 200)
    assert.match(r.headers.get('content-type'), /application\/json/)
    const d = await r.json()
    assert.strictEqual(d.readOnly, true)
    assert.ok(d.bots.ozo && d.bots.smeo)
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const x = await fetch(`http://127.0.0.1:${port}/api/missions`, { method, headers: { 'content-type': 'application/json' }, body: '{}' })
      assert.strictEqual(x.status, 405, method)
    }
    assert.ok(!JSON.stringify(d).includes(REPO) && !JSON.stringify(d).includes(fx.root))
  } finally { child.kill() }
})

test('the Missions page code has no control surface: one GET, no writes, no forms, no streams, and the built chunk agrees', () => {
  const src = path.join(REPO, 'dashboard', 'web', 'src')
  const own = ['components/MissionsPanel.tsx', 'components/RouteMap.tsx', 'components/DecisionTrace.tsx', 'pages/Missions.tsx', 'lib/mission.ts'].map(f => [f, fs.readFileSync(path.join(src, f), 'utf8')])
  for (const [f, text] of own) {
    assert.ok(!/\bmethod\s*:/.test(text), `${f}: no request method`)
    assert.ok(!/\b(POST|PUT|PATCH|DELETE)\b/.test(text), `${f}: no write verbs`)
    assert.ok(!/<form\b|<input\b|<textarea\b|<select\b|type="submit"/.test(text), `${f}: no form controls`)
    assert.ok(!/EventSource|WebSocket|sendBeacon|XMLHttpRequest/.test(text), `${f}: no other channel`)
    assert.ok(!/schematic-agent|\/api\/(file|clip|structure|findings|telemetry)\b/.test(text), `${f}: no other endpoint`)
  }
  const fetches = own.flatMap(([, t]) => [...t.matchAll(/fetch\(([^)]*)\)/g)].map(m => m[1]))
  assert.deepStrictEqual(fetches, ['"/api/missions"'])
  const assets = path.join(REPO, 'dashboard', 'web', 'dist', 'assets')
  const chunk = fs.readdirSync(assets).find(f => /^Missions-.*\.js$/.test(f))
  assert.ok(chunk, 'the built Missions chunk is checked in (rebuild with `npm run build` in dashboard/web)')
  const built = fs.readFileSync(path.join(assets, chunk), 'utf8')
  assert.ok(built.includes('/api/missions') && !built.includes('schematic-agent') && !/method:\s*[`"']?(POST|PUT|PATCH|DELETE)/i.test(built))
})

test('correction history cannot quote a prior private value or a missing fact', () => {
  const { fx, now } = setup()
  const file = path.join(fx.ozo, 'brain/state/memory/consolidate/w-fixture-aaaaaaaaaa/ozogo444-bbbbbbbbbb.json')
  const d = JSON.parse(fs.readFileSync(file, 'utf8'))
  const change = d.contradictions[0]
  change.was = 'SECRET-BEFORE'
  d.contradictions.push({ ...change, key: 'SECRET-REMOVED' })
  delete d.facts.f3.vis
  d.facts.f3.value = 'SECRET-UNLABELLED'
  d.facts.f2.vis = 'public'
  J(file, d)
  const out = buildMissions({ bots: fx.bots, now })
  assert.doesNotMatch(JSON.stringify(out), /SECRET-|PRIVATE-TOLD-FACT/)
  assert.ok(out.bots.ozo.chains.some(c => c.beliefs.some(b => b.kind === 'change')))
})
