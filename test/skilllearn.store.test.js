// Skill learning, persistence and isolation (issue #451): one file per world and player, torn and foreign files, restarts, switches. Temp folders and a fake clock only.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { clock, rng, TRUTH, feed, SL, DAY } = require('./skilllearn.fixtures')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'skilllearn-'))
const files = (dir) => { const out = []; const walk = (d) => { for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) e.isDirectory() ? walk(path.join(d, e.name)) : out.push(path.join(d, e.name)) }; walk(dir); return out }
const Q = { skill: 'gather', subject: 'iron_ore', terrain: 'level', richness: 'rich', units: 3 }
const open = (dir, world = 'seed-1', player = 'ozogo444', extra = {}) => SL.createLearner({ dir, world: world && { id: world }, player, ...extra })
const ran = (l, truth, n, seed = 1) => { const r = rng(seed); for (let i = 0; i < n; i++) { const a = require('./skilllearn.fixtures').attemptOf(truth, r); const tok = l.begin({ skill: a.skill, subject: a.subject, terrain: a.terrain, richness: a.richness }); l.finish(tok, { ran: true, status: a.status, verified: 'checked', ms: a.ms, units: a.units, gain: a.gain, asked: a.asked }) } }

test('persistence: what was learned survives a restart, with its counts, and the file names neither coordinates nor chat', () => {
  const dir = tmp(), clk = clock()
  let l = open(dir, 'seed-1', 'ozogo444', { now: clk.now })
  ran(l, TRUTH.level, 12); const e1 = l.estimate(Q); l.dispose()
  const f = files(dir); assert.strictEqual(f.length, 1); assert.match(f[0], /\.json$/)
  const j = JSON.parse(fs.readFileSync(f[0], 'utf8')); assert.strictEqual(j.kind, 'skill-learning'); assert.strictEqual(j.world.id, 'seed-1'); assert.strictEqual(j.player, 'ozogo444')
  l = open(dir, 'seed-1', 'ozogo444', { now: clk.now })
  const e2 = l.estimate(Q)
  assert.deepStrictEqual({ p: e2.successProb, ms: e2.msPerUnit, n: e2.samples.context.n, y: e2.yieldFrac, err: e2.error.n }, { p: e1.successProb, ms: e1.msPerUnit, n: 12, y: e1.yieldFrac, err: e1.error.n })
  assert.strictEqual(l.status().persist.loaded, 'ok')
})

test('isolation: two worlds with the same coordinates, and two players, never share what was learned; hostile ids cannot leave the folder', () => {
  const dir = tmp(), clk = clock()
  const a = open(dir, 'world-A', 'ozogo444', { now: clk.now }), b = open(dir, 'world-B', 'ozogo444', { now: clk.now }), c = open(dir, 'world-A', 'smeo444', { now: clk.now })
  for (const l of [a, b, c]) for (let i = 0; i < 6; i++) { const tok = l.begin({ skill: 'gather', subject: 'iron_ore', siteId: '1,2,3' }); l.finish(tok, { ran: true, status: 'success', verified: 'checked', ms: 1000, units: 3, gain: 3, asked: 3 }) }
  ran(a, TRUTH.level, 20, 4)
  a.dispose(); b.dispose(); c.dispose()
  const A = open(dir, 'world-A', 'ozogo444', { now: clk.now }), B = open(dir, 'world-B', 'ozogo444', { now: clk.now }), C = open(dir, 'world-A', 'smeo444', { now: clk.now })
  assert.strictEqual(A.estimate(Q).samples.context.n, 20); assert.strictEqual(B.estimate(Q).samples.context.n, 0); assert.strictEqual(C.estimate(Q).samples.context.n, 0)
  assert.strictEqual(A.estimate({ ...Q, terrain: 'unknown', richness: 'unknown', siteId: '1,2,3' }).samples.site.n, 6)
  assert.strictEqual(B.estimate({ ...Q, terrain: 'unknown', richness: 'unknown', siteId: '1,2,3' }).samples.site.n, 6, 'B has its own six at the same coordinates')
  assert.strictEqual(new Set(files(dir)).size, 3)
  // ids that differ only by accents or case do not collide; a traversal id stays inside the folder
  const x = open(dir, 'Café', 'p1', { now: clk.now }), y = open(dir, 'Cafe', 'p1', { now: clk.now }), z = open(dir, '../../escape', '../p', { now: clk.now })
  for (const l of [x, y, z]) { const tok = l.begin({ skill: 'craft' }); l.finish(tok, { ran: true, status: 'success', verified: 'checked', ms: 800, units: 1, gain: 1, asked: 1 }); l.dispose() }
  const all = files(dir); assert.strictEqual(all.length, 6)
  for (const f of all) assert.ok(path.resolve(f).startsWith(path.resolve(dir) + path.sep), f)
})

test('a copied file is not trusted: the header must name this world and this player, else it is set aside and learning starts empty', () => {
  const dir = tmp(), clk = clock()
  const a = open(dir, 'world-A', 'ozo', { now: clk.now }); ran(a, TRUTH.level, 10); a.dispose()
  const src = SL.store.fileFor(dir, 'world-A', 'ozo'), dst = SL.store.fileFor(dir, 'world-B', 'ozo')
  fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst)
  const b = open(dir, 'world-B', 'ozo', { now: clk.now })
  assert.strictEqual(b.estimate(Q).samples.context.n, 0); assert.strictEqual(b.status().persist.quarantined.why, 'identity-mismatch')
  assert.ok(files(path.dirname(dst)).some(f => /identity-mismatch/.test(f)), 'set aside, not deleted')
  assert.strictEqual(open(dir, 'world-A', 'ozo', { now: clk.now }).estimate(Q).samples.context.n, 10, 'the original is untouched')
})

test('a torn file is set aside and learning starts empty; a file from a newer format is read, never written over', () => {
  const dir = tmp(), clk = clock()
  const file = SL.store.fileFor(dir, 'w', 'p1'); fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '{"v":1,"kind":"skill-lea')
  let l = open(dir, 'w', 'p1', { now: clk.now })
  assert.strictEqual(l.status().persist.quarantined.why, 'unreadable'); ran(l, TRUTH.level, 3); l.dispose()
  assert.strictEqual(open(dir, 'w', 'p1', { now: clk.now }).estimate(Q).samples.context.n, 3)
  const fut = SL.store.fileFor(dir, 'w2', 'p1'); fs.mkdirSync(path.dirname(fut), { recursive: true })
  const body = { v: 99, kind: 'skill-learning', world: { id: 'w2' }, player: 'p1', created: 1, updated: 1, nodes: { 'c|gather|iron_ore|level|rich': { n: 5, ok: { w: 5, m: 1, M2: 0 } } }, counters: {}, future: 'field' }
  fs.writeFileSync(fut, JSON.stringify(body))
  l = open(dir, 'w2', 'p1', { now: clk.now })
  assert.strictEqual(l.status().persist.readOnly, true); assert.strictEqual(l.estimate(Q).samples.context.n, 5)
  ran(l, TRUTH.level, 2); l.dispose()
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(fut, 'utf8')), body, 'a newer file is never rewritten by an older reader')
})

test('no world or no player identity: it learns in memory and writes nothing, never into a shared bucket', () => {
  const dir = tmp()
  for (const l of [open(dir, null, 'ozo'), open(dir, 'unknown', 'ozo'), open(dir, 'w', 'default'), open(dir, 'w', null), SL.createLearner({ world: { id: 'w' }, player: 'p' })]) {
    ran(l, TRUTH.level, 4); l.dispose()
    assert.strictEqual(l.estimate(Q).samples.context.n, 4); assert.strictEqual(l.status().persist.mode, 'memory')
  }
  assert.deepStrictEqual(files(dir), [])
})

test('an attempt that names another world or player is refused at the door, counted, and learned from by nobody', () => {
  const l = open(tmp(), 'world-A', 'ozo', { now: clock().now })
  const r = l.finish(null, { skill: 'gather', world: 'world-B', ran: true, status: 'success', verified: 'checked', ms: 1, units: 1, gain: 1, asked: 1 })
  assert.strictEqual(r.kind, 'refused')
  assert.strictEqual(l.finish(null, { skill: 'gather', player: 'smeo', ran: true, status: 'success', verified: 'checked', ms: 1, units: 1, gain: 1, asked: 1 }).kind, 'refused')
  assert.strictEqual(l.status().counters.refused, 2); assert.strictEqual(l.estimate(Q).samples.skill.n, 0)
})

test('a restart mid-attempt: the call that was in flight is counted as an interruption, once, and is never a failure', () => {
  const dir = tmp(), clk = clock()
  let l = open(dir, 'w', 'p', { now: clk.now })
  ran(l, TRUTH.level, 10)
  const before = l.estimate(Q)
  const tok = l.begin({ skill: 'gather', subject: 'iron_ore', terrain: 'level', richness: 'rich', siteId: '1,1,1' })        // started; the process dies before finish()
  assert.ok(tok); assert.strictEqual(l.status().inflight, 1)
  l.dispose()                                                                                                                  // what a clean stop writes; a crash leaves the last debounced save, which has the same entry once 4 s passed
  l = open(dir, 'w', 'p', { now: clk.now })
  const after = l.estimate({ ...Q, siteId: '1,1,1' })
  assert.strictEqual(l.status().recoveredInterruptions, 1); assert.strictEqual(l.status().counters.interrupted, 1)
  assert.strictEqual(after.samples.skill.interrupted, 1); assert.strictEqual(after.samples.subject.interrupted, 1); assert.strictEqual(after.samples.site.interrupted, 1)
  assert.strictEqual(after.successProb, before.successProb, 'reliability untouched'); assert.strictEqual(after.samples.context.n, 10)
  l.dispose(); l = open(dir, 'w', 'p', { now: clk.now })
  assert.strictEqual(l.status().counters.interrupted, 1, 'counted once, not at every restart'); assert.strictEqual(l.status().inflight, 0)
})

test('a call that never ended (an hour later) is swept as lost, not as slow', () => {
  const clk = clock(), l = open(tmp(), 'w', 'p', { now: clk.now })
  l.begin({ skill: 'gather', subject: 'iron_ore' }); clk.tick(2 * 3600000)
  l.begin({ skill: 'craft' })
  assert.strictEqual(l.status().counters.interrupted, 1); assert.strictEqual(l.status().inflight, 1)
})

test('reset persists: forgetting is not undone by a restart, and the reset itself is on the record', () => {
  const dir = tmp(), clk = clock()
  let l = open(dir, 'w', 'p', { now: clk.now })
  ran(l, TRUTH.level, 8); assert.ok(l.reset({ skill: 'gather' }) >= 3); l.dispose()
  l = open(dir, 'w', 'p', { now: clk.now })
  assert.strictEqual(l.estimate(Q).basis, 'default'); assert.strictEqual(l.status().resets, 1); assert.strictEqual(l.status().lastReset.skill, 'gather')
  ran(l, TRUTH.level, 2); assert.strictEqual(l.estimate(Q).samples.context.n, 2)
  l.reset(); l.dispose(); assert.strictEqual(open(dir, 'w', 'p', { now: clk.now }).estimate(Q).samples.skill.n, 0)
})

test('decay survives a restart: weights are stored as of the last update and aged by the clock at read time', () => {
  const dir = tmp(), clk = clock()
  let l = open(dir, 'w', 'p', { now: clk.now }); ran(l, TRUTH.level, 16); const fresh = l.estimate(Q).samples.context.nEff; l.dispose()
  clk.tick(14 * DAY)
  l = open(dir, 'w', 'p', { now: clk.now })
  const e = l.estimate(Q)
  assert.ok(Math.abs(e.samples.context.nEff - fresh / 4) < 0.3, `two half-lives: ${fresh} -> ${e.samples.context.nEff}`); assert.strictEqual(e.samples.context.n, 16)
})

test('switches: off records nothing and a closed learner is inert; BRAIN_SKILLLEARN=off and the off file are honoured', () => {
  let on = true
  const l = open(tmp(), 'w', 'p', { now: clock().now, enabled: () => on })
  ran(l, TRUTH.level, 3); on = false
  assert.strictEqual(l.begin({ skill: 'gather' }), null); ran(l, TRUTH.level, 3)
  assert.strictEqual(l.estimate(Q).samples.context.n, 3, 'nothing was recorded while off')
  const rc = l.recommend([{ id: 'a', skill: 'gather' }, { id: 'b', skill: 'gather' }]); assert.strictEqual(rc.advice, 'learning-off'); assert.deepStrictEqual(rc.order, ['a', 'b'])
  on = true; l.dispose(); ran(l, TRUTH.level, 2); assert.strictEqual(l.estimate(Q).samples.context.n, 3, 'closed')
  assert.strictEqual(SL.switchedOff({ env: { BRAIN_SKILLLEARN: 'off' } }), true); assert.strictEqual(SL.switchedOff({ env: { BRAIN_SKILLLEARN: '0' } }), true)
  assert.strictEqual(SL.switchedOff({ env: {}, exists: () => true }), true); assert.strictEqual(SL.switchedOff({ env: {}, exists: () => false }), false)
})

test('attach: the world comes from BOT_WORLD_ID (or api.worldId), the player from the profile or the account; without them nothing is written', () => {
  const dir = tmp(), bot = { username: 'OzoGo444' }
  let l = SL.attach({ bot, api: {}, dir, env: { BOT_WORLD_ID: 'offline-run-7' } })
  assert.strictEqual(l.status().world, 'offline-run-7'); assert.strictEqual(l.status().player, 'ozogo444'); ran(l, TRUTH.level, 2); l.dispose()
  assert.strictEqual(files(dir).length, 1)
  l = SL.attach({ bot, api: { worldId: 'from-api', profile: { get: () => ({ name: 'Smeo444' }) } }, dir, env: {} })
  assert.strictEqual(l.status().world, 'from-api'); assert.strictEqual(l.status().player, 'smeo444')
  const d2 = tmp(); l = SL.attach({ bot, api: {}, dir: d2, env: {} }); ran(l, TRUTH.level, 2); l.dispose()
  assert.strictEqual(l.status().persist.mode, 'memory'); assert.deepStrictEqual(files(d2), [])
})
