// brain/autopilot/mission.js (issue #444): the model, predicates, nested prerequisites, revalidation of stale checkpoints and the store. Pure: no bot, no world,
// no live state; every file lives in a temp folder and every clock is a number the test passes in.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const Mi = require('../brain/autopilot/mission')

const T0 = Date.parse('2026-12-11T10:00:00Z')
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mission-'))
// a probe over a plain object: the facts the predicates read
const probeOf = (w) => ({
  count: (n) => w.bag[n] || 0, tier: () => w.tier || 0, foodUnits: () => w.food == null ? 10 : w.food, freeSlots: () => w.slots == null ? 20 : w.slots,
  homeDist: () => (w.home == null ? 0 : w.home),
})
const base = (o = {}) => ({ id: 'iron-expedition-x', now: T0, bot: 'OzoGo444', world: 'w1', home: [0, 64, 0], ...o })
const iron = (o) => Mi.TEMPLATES['iron-expedition'](base(o)).map(m => Mi.normalize(m, T0).mission)

test('predicates: count, tier, food, slots, home, all and any; an unknown predicate is invalid and a probe that throws is "not met"', () => {
  const p = probeOf({ bag: { raw_iron: 3, iron_ingot: 2 }, tier: 2, food: 6, slots: 7, home: 30 })
  const ev = (x) => Mi.evalPred(x, p)
  assert.deepEqual(ev({ k: 'count', items: ['raw_iron', 'iron_ingot'], gte: 5 }), { met: true, value: 5 })
  assert.equal(ev({ k: 'count', items: ['raw_iron'], gte: 5 }).met, false)
  assert.equal(ev({ k: 'tier', tool: 'pickaxe', gte: 2 }).met, true)
  assert.equal(ev({ k: 'food', gte: 7 }).met, false)
  assert.equal(ev({ k: 'slots', gte: 7 }).met, true)
  assert.equal(ev({ k: 'home', within: 24 }).met, false)
  assert.equal(ev({ k: 'all', of: [{ k: 'tier', tool: 'pickaxe', gte: 2 }, { k: 'home', within: 24 }] }).met, false)
  assert.equal(ev({ k: 'any', of: [{ k: 'tier', tool: 'pickaxe', gte: 2 }, { k: 'home', within: 24 }] }).met, true)
  assert.equal(Mi.validPred({ k: 'shell', cmd: 'rm' }), false)
  assert.equal(Mi.validPred({ k: 'count', items: ['x y'], gte: 1 }), false)
  assert.equal(Mi.validPred({ k: 'all', of: [] }), false)
  assert.equal(Mi.evalPred({ k: 'count', items: ['raw_iron'], gte: 1 }, { count() { throw new Error('boom') } }).met, false)
  assert.equal(Mi.evalPred({ k: 'home', within: 5 }, { homeDist: () => null }).met, false, 'no home known: not at home')
})

test('normalize keeps the whole record of the issue (motivation, predicate, phase, reserve, deadline, parent, resume point) and drops what it does not know', () => {
  const [root, tools] = iron()
  assert.equal(root.status, 'active'); assert.equal(root.phase, 'prepare')
  assert.ok(root.motivation.length > 10 && root.done.k === 'all' && root.reserve.torch === 12 && root.deadline === T0 + Mi.BUDGET_DEFAULT.wallMs)
  assert.equal(tools.parent, root.id)
  const n = Mi.normalize({ ...root, evil: 'x', title: 'T'.repeat(500), resume: { step: 'iron', phase: 'work', pos: [1, 2, 3], dim: 'overworld', at: T0 }, budget: { ms: 'lots', runs: 5 } }, T0).mission
  assert.equal('evil' in n, false); assert.ok(n.title.length <= Mi.LIMITS.title)
  assert.deepEqual(n.resume, { step: 'iron', phase: 'work', pos: [1, 2, 3], dim: 'overworld', at: T0 })
  assert.equal(n.budget.ms, Mi.BUDGET_DEFAULT.ms, 'a non-number falls back to the default'); assert.equal(n.budget.runs, 5)
  for (const bad of [null, 'x', [], { ...root, id: '../etc' }, { ...root, status: 'weird' }, { ...root, done: { k: 'eval', code: '1' } }, { ...root, parent: 'a b' }, { ...root, kind: '' }]) assert.ok(Mi.normalize(bad, T0).why, 'rejected: ' + JSON.stringify(bad).slice(0, 50))
})

test('nested prerequisites: the deepest unmet one is the current goal, and a prerequisite that lapses comes back', () => {
  const list = iron()
  const w = { bag: { torch: 0 }, tier: 0, food: 0, slots: 3, home: 0 }
  const leaf = () => Mi.resolve(list, probeOf(w)).leaf.kind
  assert.equal(Mi.TEMPLATES['iron-expedition'](base()).length, 7)
  assert.equal(leaf(), 'wood-pick', 'tools <- cobble <- a wooden pickaxe')
  w.tier = 1; assert.equal(leaf(), 'cobble')
  w.bag.cobblestone = 4; assert.equal(leaf(), 'tools')
  w.tier = 2; assert.equal(leaf(), 'torch-stock')
  w.bag.torch = 12; assert.equal(leaf(), 'food-stock')
  w.food = 6; assert.equal(leaf(), 'bag-room')
  w.slots = 20; assert.equal(leaf(), 'iron-expedition', 'every prerequisite holds: the root itself')
  w.bag.torch = 3; assert.equal(leaf(), 'torch-stock', 'the torches were used: the prerequisite is a goal again')
  assert.ok(Mi.depthOf(list, list.find(m => m.kind === 'wood-pick')) === 3 && Mi.depthOf(list, list[0]) === 0)
  // phases: prepare, work, return, done
  w.bag.torch = 12; const res = () => Mi.resolve(list, probeOf(w))
  assert.equal(Mi.phaseOf(res()), 'work'); list[0].latched = true; w.home = 90; assert.equal(Mi.phaseOf(res()), 'return')
  w.bag.raw_iron = 16; w.home = 10; assert.equal(Mi.phaseOf(res()), 'done'); assert.equal(res().rootEval.met, true)
  w.bag.torch = 0; assert.equal(Mi.phaseOf(res()), 'done', 'done wins: the finished work is not undone by the bag')
})

test('a failed prerequisite is reported, so the root can end (bounded exit)', () => {
  const list = iron()
  list.find(m => m.kind === 'torch-stock').status = 'failed'
  const r = Mi.resolve(list, probeOf({ bag: {}, tier: 2, food: 9, slots: 20 }))
  assert.equal(r.failed.kind, 'torch-stock'); assert.equal(r.leaf, null)
})

// ---------------------------------------------------------------- revalidation
const ctx = (o = {}) => ({ now: T0 + 60000, bot: 'OzoGo444', world: 'w1', home: [0, 64, 0], pos: [5, 64, 5], dim: 'overworld', stepIds: new Set(['iron', 'torches', 'stone-tools', 'wooden-tools', 'wood', 'stone', 'storage', 'food']), deathAt: 0, probe: probeOf({ bag: { torch: 20 }, tier: 2, food: 9, slots: 20, home: 50 }), ...o })
const fresh = () => iron().map(m => ({ ...m }))
const reasons = (r) => r.report.discarded.map(d => d.why)

test('revalidate keeps a fresh checkpoint and says what is true now', () => {
  const r = Mi.revalidate(fresh(), ctx())
  assert.equal(r.missions.length, 7); assert.deepEqual(r.report.discarded, []); assert.deepEqual(r.history, [])
})

test('revalidate discards a checkpoint that cannot be trusted, each with its reason, and keeps the history', () => {
  const t = T0 + 60000
  const one = (mut, c) => { const l = fresh(); mut(l); return Mi.revalidate(l, ctx(c)) }
  assert.deepEqual(reasons(one(l => { l[0].world = 'w2' })).slice(0, 1), ['another world'])
  assert.deepEqual(reasons(one(l => { l[0].bot = 'Smeo444' })).slice(0, 1), ['another bot'])
  assert.deepEqual(reasons(one(l => { l[0].deadline = t - 1 })).slice(0, 1), ['deadline passed'])
  assert.deepEqual(reasons(one(l => { l[0].updated = T0 - Mi.LIMITS.staleMs - 1 }, { now: T0 })).slice(0, 1), ['checkpoint stale'])
  assert.deepEqual(reasons(one(l => { l[0].spent.ms = l[0].budget.ms })).slice(0, 1), ['time budget used up'])
  assert.deepEqual(reasons(one(l => { l[0].spent.runs = l[0].budget.runs })).slice(0, 1), ['run budget used up'])
  assert.deepEqual(reasons(one(l => { l[0].spent.deaths = 2 })).slice(0, 1), ['died on this mission'])
  // no world id on either side: the bed decides (a different world has its bed somewhere else)
  assert.deepEqual(reasons(one(l => { l[0].world = null }, { world: null, home: [400, 70, -90] })).slice(0, 1), ['home moved: a different world'])
  const gone = one(l => { l[0].world = 'w2' })
  assert.equal(gone.missions.length, 0, 'the prerequisites of a discarded root go with it'); assert.ok(gone.history.every(h => h.status === 'abandoned'))
})

test('revalidate: orphans, cycles, two roots, finished records and garbage never throw and never leave a half tree', () => {
  const l = fresh(); l.splice(0, 1)                                               // the root is missing
  assert.equal(Mi.revalidate(l, ctx()).missions.length, 0)
  const c = fresh(); c.find(m => m.kind === 'tools').parent = c.find(m => m.kind === 'wood-pick').id
  assert.ok(Mi.revalidate(c, ctx()).report.discarded.some(d => /cyclic|orphan/.test(d.why)))
  const two = fresh().concat(iron({ id: 'iron-expedition-y' }).map(m => ({ ...m, updated: T0 + 5 })))
  const r2 = Mi.revalidate(two, ctx())
  assert.equal(r2.missions.filter(m => !m.parent).length, 1); assert.equal(r2.missions.find(m => !m.parent).id, 'iron-expedition-y'); assert.ok(r2.missions.every(m => m.id.startsWith('iron-expedition-y') ))
  const fin = fresh(); fin[0].status = 'done'
  assert.ok(Mi.revalidate(fin, ctx()).history.some(h => h.status === 'done'))
  for (const junk of [null, undefined, 5, [null, 7, {}], [{ id: 'a' }]]) assert.doesNotThrow(() => Mi.revalidate(junk, ctx()))
  assert.doesNotThrow(() => Mi.revalidate(fresh(), { now: T0, probe: { count() { throw new Error('probe broke') } } }))
  const broken = Mi.revalidate(fresh(), { now: T0 + 1, probe: { count() { throw new Error('x') } } })
  assert.ok(Array.isArray(broken.missions))
})

test('revalidate: a resume point is dropped (the mission stays) after a death, in another dimension, too far away, or for a step that no longer exists', () => {
  const withResume = (r) => { const l = fresh(); l[0].resume = { step: 'iron', phase: 'work', pos: [0, 30, 0], dim: 'overworld', at: T0 + 1000, ...r }; return l }
  const keep = Mi.revalidate(withResume({}), ctx()); assert.ok(keep.missions[0].resume); assert.deepEqual(keep.report.rewound, [])
  const cases = [[{}, { deathAt: T0 + 2000 }, /died/], [{ dim: 'the_nether' }, {}, /dimension/], [{ pos: [900, 30, 0] }, {}, /far/], [{ step: 'gone-step' }, {}, /no longer exists/]]
  for (const [r, c, re] of cases) {
    const x = Mi.revalidate(withResume(r), ctx(c))
    assert.equal(x.missions.length, 7, 'the mission itself stays'); assert.equal(x.missions[0].resume, null); assert.match(x.report.rewound[0].why, re)
  }
  const old = Mi.revalidate(withResume({}), ctx({ deathAt: T0 - 5000 })); assert.ok(old.missions[0].resume, 'a death before the checkpoint does not matter')
})

test('revalidate: a shortage of the reserve rewinds (reports) but keeps the mission; a predicate already true completes it', () => {
  const short = Mi.revalidate(fresh(), ctx({ probe: probeOf({ bag: { torch: 4 }, tier: 2, food: 9, slots: 20, home: 50 }) }))
  assert.equal(short.missions.length, 7); assert.match(short.report.rewound.map(r => r.why).join(), /reserve short: torch 4\/12/)
  const done = Mi.revalidate(fresh(), ctx({ probe: probeOf({ bag: { raw_iron: 20, torch: 12 }, tier: 2, home: 3 }) }))
  assert.deepEqual(done.report.completed, ['iron-expedition-x']); assert.equal(done.missions.length, 0); assert.equal(done.history[0].status, 'done')
})

// ---------------------------------------------------------------- the store
test('store: a save is read back whole; the temp file never lingers; bad records are dropped with a note, good ones kept', () => {
  const file = path.join(tmp(), 'm.json')
  const a = Mi.createStore({ file, now: () => T0, bot: 'OzoGo444', world: 'w1', home: [0, 64, 0], pid: 1 })
  a.data.missions = iron(); a.data.backoff = { 'iron-expedition': T0 + 5 }; a.data.ledger = { turns: [] }
  assert.equal(a.save(), true); assert.equal(fs.existsSync(file + '.tmp'), false)
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')); raw.missions.push({ id: 'zz', kind: 'k', status: 'active', done: { k: 'nope' } }, 'junk')
  fs.writeFileSync(file, JSON.stringify(raw))
  const b = Mi.createStore({ file, now: () => T0, bot: 'OzoGo444', world: 'w1', home: [0, 64, 0], pid: 2 })
  const l = b.load()
  assert.equal(l.restart, true, 'another pid wrote it'); assert.equal(l.foreign, false)
  assert.equal(b.data.missions.length, 7); assert.equal(b.dropped.length, 2); assert.ok(b.data.history.some(h => /invalid record/.test(h.why)))
  assert.equal(b.data.backoff['iron-expedition'], T0 + 5)
  const same = Mi.createStore({ file, now: () => T0, bot: 'OzoGo444', world: 'w1', home: [0, 64, 0], pid: 1 }); assert.equal(same.load().restart, false, 'the same pid is a hot reload')
  assert.equal(Mi.createStore({ file, now: () => T0, bot: 'OzoGo444', world: 'other', pid: 1 }).load().foreign, true)
})

test('store: a corrupt file is set aside (one quarantine file) and the store starts clean; a missing file is simply fresh', () => {
  const dir = tmp(), file = path.join(dir, 'm.json')
  assert.equal(Mi.createStore({ file, pid: 1 }).load().fresh, true)
  fs.writeFileSync(file, '{"v":1,"missions":[{"id":')
  const s = Mi.createStore({ file, pid: 1, log: () => {} }); const r = s.load()
  assert.equal(r.corrupt, true); assert.equal(s.data.missions.length, 0); assert.equal(fs.existsSync(file), false)
  assert.equal(fs.readFileSync(file + '.corrupt', 'utf8'), '{"v":1,"missions":[{"id":')
  fs.writeFileSync(file, 'second garbage'); Mi.createStore({ file, pid: 1, log: () => {} }).load(); assert.equal(fs.readFileSync(file + '.corrupt', 'utf8'), 'second garbage')
})

test('store: a checkpoint from newer code is read-only (rollback must not eat it); a failing disk makes save return false, never throw', () => {
  const file = path.join(tmp(), 'm.json'); const newer = JSON.stringify({ v: 99, missions: [{ id: 'future' }] })
  fs.writeFileSync(file, newer)
  const s = Mi.createStore({ file, pid: 1 }); const r = s.load()
  assert.equal(r.newer, true); assert.equal(s.readonly, true); assert.equal(s.save(), false); assert.equal(fs.readFileSync(file, 'utf8'), newer)
  const bad = { readFileSync: () => { throw new Error('ENOENT') }, writeFileSync: () => { throw new Error('ENOSPC') }, renameSync() {} }
  const f = Mi.createStore({ file: 'x.json', fs: bad, pid: 1 }); f.load(); assert.equal(f.save(), false); assert.equal(f.failedSaves, 1); assert.match(f.lastSaveError, /ENOSPC/)
})

test('store: a crash between the temp write and the rename leaves the last good checkpoint readable', () => {
  const file = path.join(tmp(), 'm.json')
  const a = Mi.createStore({ file, now: () => T0, pid: 1 }); a.data.missions = iron(); a.save()
  const crash = { ...fs, renameSync() { throw new Error('power cut') } }
  const b = Mi.createStore({ file, fs: crash, now: () => T0 + 99, pid: 1 }); b.load(); b.data.missions = []; assert.equal(b.save(), false)
  assert.equal(fs.existsSync(file + '.tmp'), true, 'the half-written sibling is there, the real file is untouched')
  const c = Mi.createStore({ file, now: () => T0, pid: 1 }); c.load(); assert.equal(c.data.missions.length, 7)
})

test('store: the history and the mission list are bounded', () => {
  const file = path.join(tmp(), 'm.json'); const s = Mi.createStore({ file, pid: 1, now: () => T0 })
  s.data.history = Array.from({ length: 100 }, (_, i) => ({ id: 'h' + i, kind: 'k', status: 'done', at: T0 }))
  s.data.missions = Array.from({ length: 40 }, (_, i) => Mi.normalize({ ...iron()[0], id: 'm' + i }, T0).mission)
  s.save(); const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(raw.history.length, Mi.LIMITS.history); assert.equal(raw.missions.length, Mi.LIMITS.missions)
})
