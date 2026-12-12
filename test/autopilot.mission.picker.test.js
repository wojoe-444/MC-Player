// Issue #444: missions on the REAL picker (brain/autopilot/goals.js G.pick / G.step, the real commit.js and missions.js). The world is a plain object and a fake clock;
// the step list is a small stand-in with the real ids and the real order problem (stash and storage stand before iron in the live list). No bot, no server, no live state.
//   acceptance 1: resume after restart, agreed sleep or survival interruption; stale checkpoints are revalidated and discarded safely
//   acceptance 2: incidental storage and lighting cannot repeatedly displace an expedition; urgent preemption and free time are preserved
//   acceptance 3: nested prerequisites, a bounded exit for impossible goals, and the way back to the current picker
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const makeGoals = require('../brain/autopilot/goals')
const BRIEF = require('../brain/memory/brief')
const { createTraceRecorder } = require('../brain/runlog/trace')
const C = require('../brain/contracts')

const T0 = Date.parse('2026-12-11T10:00:00Z')
const MIN = 60000

// a made-up world and a step list shaped like the live one. opts.dir: reuse a state folder (a restart); opts.pid: the process id the checkpoint records
function rig(o = {}) {
  const dir = o.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'mission-pick-'))
  const clock = o.clock || { t: T0 }
  const realNow = Date.now
  Date.now = () => clock.t
  const w = o.world || { night: false, tod: 6000, tier: 2, food: 10, slots: 20, hp: 20, pos: { x: 0, y: 64, z: 0 }, bag: { torch: 20, raw_iron: 0, iron_ingot: 0, cobblestone: 0, junk: 0 } }
  const runs = [], gotos = []                                           // every step that ran, in order; every walk the mission or the idle path made
  const bot = new EventEmitter()
  Object.assign(bot, { username: 'OzoGo444', health: 20, food: 20, game: { dimension: 'overworld', hashedSeed: o.seed || [1, 2] }, time: { day: 3, get timeOfDay() { return w.tod } } })
  Object.defineProperty(bot, 'entity', { get: () => ({ position: w.pos }) })
  const v = (x, y, z) => ({ x, y, z })
  const S = {
    bot, goals: { GoalNear: class { constructor(x, y, z, r) { Object.assign(this, { x, y, z, r }) } } }, v, flo: (p) => p,
    isNight: () => w.night, skyVisible: () => true, count: (n) => (typeof n === 'string' ? w.bag[n] || 0 : 0), toolTier: () => w.tier,
    foodPoints: () => w.food, rawFood: () => 0, freeSlots: () => w.slots, items: () => Object.entries(w.bag).filter(([, c]) => c > 0).map(([name, count]) => ({ name, count })),
    wait: async (ms) => { clock.t += ms }, say() {}, progress() {}, check() {}, isAbort: () => false, stepDeadline: 0,
    dist: (p) => Math.hypot(p.x - w.pos.x, p.z - w.pos.z), goto: async (g) => { gotos.push({ x: g.x, y: g.y, z: g.z, iron: (w.bag.raw_iron || 0) + (w.bag.iron_ingot || 0) }); clock.t += 30000; w.pos = { x: g.x, y: g.y, z: g.z }; return { ok: true } },
    hostilesNear: () => [], inZone: null,
  }
  const api = { statePath: (f) => path.join(dir, f), now: () => clock.t, pid: o.pid || 100 }
  const surfaces = []
  const G = makeGoals(S, { goSurface: async () => { surfaces.push(clock.t); return 'up' } }, api, () => {})
  G.state.home = [0, 64, 0]
  let trace = null
  if (o.trace) { trace = createTraceRecorder({ dir: path.join(dir, 'runlog'), now: () => clock.t, botName: 'OzoGo444', pid: o.pid || 100 }); fs.mkdirSync(path.join(dir, 'runlog'), { recursive: true }); bot._runInfo = { trace } }
  // a step: need() is the live condition, run() the effect on the world; cost in fake milliseconds
  const step = (id, need, run, extra = {}) => ({ id, need, ...extra, run: async () => { const t = Date.now(); runs.push(id); clock.t += extra.cost || 20000; const r = await run(); return r === undefined ? true : r } })
  const ironUnits = () => (w.bag.raw_iron || 0) + (w.bag.iron_ingot || 0)
  const junkRun = () => { w.bag.junk++ }                                  // the incidental steps change the bag (the loop detector in G.step exempts steps whose bag moves)
  const live = () => [
    step('eat', () => w.food <= 4, () => { w.food = 12 }, { cost: 4000 }),
    step('wood', () => w.tier < 1 && (w.bag.log || 0) < 4, () => { w.bag.log = 6 }, { cool: 20000, cost: 60000 }),
    step('wooden-tools', () => w.tier < 1 && (w.bag.log || 0) >= 2, () => { w.bag.log -= 2; w.tier = 1 }),
    step('stone', () => w.tier >= 1 && w.tier < 2 && (w.bag.cobblestone || 0) < 3, () => { w.bag.cobblestone = 6 }, { cool: 30000, cost: 60000 }),
    step('stone-tools', () => w.tier < 2 && (w.bag.cobblestone || 0) >= 3, () => { w.bag.cobblestone -= 3; w.tier = 2 }),
    step('torches', () => w.bag.torch < 12, () => { w.bag.torch = 24 }),
    step('food', () => w.food < 6, () => { w.food = 16 }, { cool: 45000, cost: 50000 }),
    step('stash', () => !!w.stash, junkRun, { cost: 60000 }),
    step('iron', () => w.tier >= 2 && w.bag.torch >= 12 && w.food >= 6 && ironUnits() < 32 && w.slots > 6, () => { w.pos = { x: 80, y: 30, z: 0 }; w.bag.raw_iron += 2 }, { cool: 15000, cost: 120000 }),
    step('light-home', () => !!w.light, () => { w.bag.torch -= 4; junkRun() }, { cool: 60000, cost: 90000 }),
    step('storage', () => !!w.store || w.slots <= 6, () => { w.slots = 20; junkRun() }, { cool: 60000, cost: 70000 }),
    step('whimsy', () => !!w.free, () => {}, { cool: 60000, cost: 30000 }),
  ]
  G.steps.length = 0; G.steps.push(...live())
  const ids = (list) => list.map(s => s.id)
  const count = (id) => runs.filter(r => r === id).length
  const close = () => { try { G.dispose() } catch {} Date.now = realNow }
  return { dir, clock, w, bot, S, G, runs, gotos, surfaces, count, step, live, trace, close, api, ids, ironUnits, mission: G.mission,
    on: () => { G.mission.optIn(true); clock.t += 3000 },                         // the opt-in flag is cached two seconds
    // advance until the clock passes `until` or the mission ends; returns the number of steps taken
    async play(untilMs, { max = 400, stop = () => false } = {}) { let n = 0; while (clock.t < untilMs && n < max && !stop()) { await G.step(); n++ } return n },
    file: () => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'autopilot-missions.json'), 'utf8')) } catch { return null } } }
}
const traceRows = (r) => { try { return fs.readFileSync(path.join(r.dir, 'runlog', 'trace.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) } catch { return [] } }

// ---------------------------------------------------------------- acceptance 2: displacement, reserve, survival, free time
test('without the opt-in nothing changes: the picker, the files and the steps are exactly the plain ones', async () => {
  const r = rig()
  try {
    r.w.stash = true; r.w.light = true
    for (let i = 0; i < 6; i++) { const plain = r.G.pickPlain(); assert.equal(r.G.pick(), plain); await r.G.step() }
    assert.equal(r.file(), null, 'no checkpoint is written'); assert.equal(r.mission.status().ready, false)
    assert.equal(r.count('iron'), 0, 'the plain list lets stash stand before iron every time: that is the displacement the missions cap')
  } finally { r.close() }
})

test('incidental storage and lighting cannot repeatedly displace an expedition: the plain list starves it, the mission gives each a bounded turn', async () => {
  const plainRig = rig()
  try { plainRig.w.stash = true; plainRig.w.light = true; plainRig.w.store = true; await plainRig.play(T0 + 40 * MIN); } finally { plainRig.close() }
  const r = rig()
  try {
    r.on(); r.w.stash = true; r.w.light = true; r.w.store = true
    assert.equal(r.mission.begin('iron-expedition').ok, true)
    await r.play(T0 + 40 * MIN, { stop: () => !r.mission.status().active })
    const st = r.mission.status()
    assert.ok(plainRig.count('iron') === 0 && plainRig.count('stash') >= 10, `plain: iron ${plainRig.count('iron')}, stash ${plainRig.count('stash')}`)
    assert.ok(r.count('iron') >= 5, `with the mission the expedition works: iron ran ${r.count('iron')} times`)
    for (const id of ['stash', 'light-home', 'storage']) assert.ok(r.count(id) <= 2, `${id} ran ${r.count(id)} times in 40 minutes, at most one turn per 20`)
    assert.ok(st.counters.denied >= 5 && st.ledger.refused >= 1, JSON.stringify(st.counters))
  } finally { r.close() }
})

test('the displacement turns survive in the checkpoint, so a restart does not hand every incidental step a fresh turn', async () => {
  const a = rig()
  let dir
  try {
    a.on(); a.w.stash = true; a.mission.begin('iron-expedition'); await a.play(T0 + 8 * MIN)
    assert.equal(a.count('stash'), 1); dir = a.dir
    assert.equal(a.file().ledger.turns.length, 1)
  } finally { a.close() }
  const b = rig({ dir, clock: a.clock, pid: 200 })
  try {
    b.on(); b.w.stash = true; b.w.bag.raw_iron = 4
    await b.play(b.clock.t + 6 * MIN)
    assert.equal(b.count('stash'), 0, 'its turn was spent before the restart')
    assert.ok(b.count('iron') >= 1)
  } finally { b.close() }
})

test('a step that would spend the reserved torches is held even on its first turn; with torches to spare it gets its turn', async () => {
  const r = rig()
  try {
    r.on(); r.w.light = true; r.w.bag.torch = 12
    r.mission.begin('iron-expedition')
    for (let i = 0; i < 6; i++) await r.G.step()
    assert.equal(r.count('light-home'), 0, 'the bag holds exactly the reserve'); assert.ok(r.mission.status().counters.reserve >= 1)
    assert.ok(r.count('iron') >= 3)
    r.w.bag.torch = 30
    await r.play(r.clock.t + 6 * MIN)
    assert.equal(r.count('light-home'), 1, 'torches to spare: its one turn')
  } finally { r.close() }
})

test('the iron step cooling for a few seconds holds the bot at the mine instead of handing the pick to lighting (the shuttle)', async () => {
  const r = rig()
  try {
    r.on(); r.mission.begin('iron-expedition'); r.w.light = true; r.w.bag.torch = 12     // reserve blocks the lights: the pick has to come from the hold
    await r.G.step()                                                                     // iron runs, then cools 15 s
    const p = r.G.pick()
    assert.equal(p.id, 'mission-hold', 'iron is cooling and nothing else is the mission\'s: wait for it'); assert.equal(p.synthetic, true)
    const t0 = r.clock.t; await r.G.step(); assert.ok(r.clock.t - t0 >= 500 && r.clock.t - t0 <= 46000, 'the hold waits out the cooldown (1 s after a good run, 15 s and more after a failure)')
    assert.equal(r.G.pick().id, 'iron')
    assert.equal(r.G.lastStep, 'mission-hold')
  } finally { r.close() }
})

test('a successful empty branch keeps its short cooldown before a first storage-room turn', async () => {
  const r = rig()
  try {
    r.on()
    r.G.ironRoute = {}
    r.mission.begin('iron-expedition')
    const iron = r.G.steps.find(s => s.id === 'iron')
    iron.run = async () => {
      r.w.pos.y = 40
      r.mission.recordShipment(r.mission.shipment(), 'extract', 'empty branch')
      return true
    }
    r.G.steps.push(r.step('storage-room', () => true, () => {}))
    await r.G.step()
    r.clock.t += 275
    assert.equal(r.G.pickPlain().id, 'storage-room')
    const t = r.clock.t
    await r.G.step()
    assert.equal(r.G.lastStep, 'mission-hold')
    assert.ok(r.clock.t - t <= 1300)
    assert.equal(r.G.pick().id, 'iron')
    assert.equal(r.mission.status().counters.allowed, 0)
    iron.run = async () => false
    await r.G.step()
    assert.equal(r.G.pick().id, 'storage-room', 'a failed step yields the unspent turn')
  } finally { r.close() }
})

test('survival is never held back: eating preempts the expedition at once, the interruption is counted, and the expedition goes on afterwards', async () => {
  const r = rig()
  try {
    r.on(); r.mission.begin('iron-expedition'); await r.G.step()
    r.w.food = 3                                                                          // the bar drops while the iron cools
    assert.equal(r.G.pick().id, 'eat')
    await r.G.step()
    let st = r.mission.status(); assert.equal(st.active.status, 'paused'); assert.equal(st.active.pausedBy, 'survival'); assert.equal(st.active.spent.interrupts, 1)
    assert.ok(st.active.resume && st.active.resume.step === 'eat' || st.active.resume.step === 'iron')
    await r.play(r.clock.t + 3 * MIN)
    st = r.mission.status(); assert.equal(st.active.status, 'active'); assert.ok(r.count('iron') >= 2)
  } finally { r.close() }
})

test('too many survival interruptions end the mission (bounded), and the survival steps still ran every time', async () => {
  const r = rig()
  try {
    r.on(); r.mission.begin('iron-expedition', { budget: { interrupts: 2 } })
    for (let i = 0; i < 4; i++) { await r.G.step(); r.w.food = 3; r.clock.t += 2 * MIN; assert.equal(r.G.pick().id, 'eat'); await r.G.step() }
    assert.equal(r.count('eat'), 4)
    await r.G.step()
    const st = r.mission.status(); assert.equal(st.active, null); assert.match(st.history.slice(-1)[0].why, /too many interruptions/); assert.ok(st.backoff['iron-expedition'] > r.clock.t)
  } finally { r.close() }
})

test('free time is protected: the brief\'s whimsy slot runs as picked, is not counted against the mission, and the mission waits', async () => {
  const r = rig()
  try {
    r.on(); r.mission.begin('iron-expedition'); await r.G.step()
    r.G.brief = BRIEF.validate({ freeTime: { choice: 'vantage' } }, { steps: r.ids(r.G.steps), day: 3, now: r.clock.t, id: 'b' }).brief
    r.w.free = true; r.clock.t += 2000                                                       // iron is eligible again: whimsy is the brief's jump over it
    assert.equal(r.G.pickPlain().id, 'whimsy'); const p = r.G.pick(); assert.equal(p.id, 'whimsy'); assert.equal(r.G.briefJump, 'whimsy')
    await r.G.step()
    assert.equal(r.count('whimsy'), 1)
    const st = r.mission.status(); assert.equal(st.active.pausedBy, 'free-time'); assert.equal(st.active.spent.interrupts, 0); assert.equal(st.active.spent.displaced, 0)
    r.w.free = false; await r.play(r.clock.t + 2 * MIN); assert.equal(r.mission.status().active.status, 'active')
  } finally { r.close() }
})

test('the agreed sleep: night pauses the expedition (no holding, home chores run as the plain picker has them) and day resumes it', async () => {
  const r = rig()
  try {
    r.on(); r.mission.begin('iron-expedition'); await r.G.step(); const ironBefore = r.count('iron')
    r.w.night = true; r.w.tod = 14000; r.w.store = true; r.w.pos = { x: 0, y: 64, z: 0 }
    const p = r.G.pick(); assert.equal(p.id, 'storage', 'the plain night pick, untouched')
    await r.G.step()
    assert.equal(r.mission.status().active.pausedBy, 'sleep'); assert.equal(r.mission.status().active.spent.interrupts, 0, 'sleep is agreed, not an interruption')
    assert.equal(r.count('iron'), ironBefore)
    r.w.night = false; r.w.tod = 4000; r.w.store = false; r.clock.t += 20000
    await r.play(r.clock.t + 3 * MIN)
    assert.equal(r.mission.status().active.status, 'active'); assert.ok(r.count('iron') > ironBefore)
  } finally { r.close() }
})

// ---------------------------------------------------------------- acceptance 3: nested prerequisites, bounded exits, the way back
test('nested prerequisites run in order, the expedition completes with the iron home, and the history says so', async () => {
  const r = rig({ trace: true })
  try {
    Object.assign(r.w, { tier: 0, food: 3, bag: { torch: 2, raw_iron: 0, iron_ingot: 0, cobblestone: 0, junk: 0 }, slots: 5 })
    r.w.light = true
    r.on(); r.mission.begin('iron-expedition', { target: 8 })
    await r.play(T0 + 120 * MIN, { stop: () => !r.mission.status().active })
    const first = (id) => r.runs.indexOf(id)
    const order = ['wood', 'wooden-tools', 'stone', 'stone-tools', 'torches', 'iron'].map(first)
    assert.ok(order.every(i => i >= 0) && order.every((x, i) => i === 0 || x > order[i - 1]), 'prerequisites in dependency order: ' + r.runs.join(' > '))
    assert.ok(first('eat') === 0 && first('storage') >= 0 && first('storage') < first('iron'), 'the bag room was made before the iron')
    const st = r.mission.status(); assert.equal(st.active, null)
    const h = st.history.slice(-1)[0]; assert.equal(h.status, 'done'); assert.ok(r.gotos.length >= 1 && r.gotos[0].x === 0 && r.gotos[0].z === 0 && r.gotos[0].iron >= 8, 'the way home was walked once the iron was in the bag: ' + JSON.stringify(r.gotos))
    assert.equal(h.value >= 8, true, 'the history keeps the evidence (iron units) the mission ended on')
    assert.ok(r.count('light-home') <= 1, 'upkeep ran, but only its turn')
    // the trace: one episode for the whole expedition, a mission chain, and a checked success at the end
    const rows = traceRows(r), ep = rows.filter(x => x.ev === 'episode')
    assert.deepEqual(ep.map(x => x.phase), ['start', 'end']); assert.equal(ep[0].name, 'iron-expedition'); assert.equal(ep[1].status, 'success')
    const oc = rows.filter(x => x.ev === 'outcome' && x.action === 'mission:iron-expedition'); assert.equal(oc.length, 1); assert.deepEqual([oc[0].status, oc[0].verified], ['success', 'checked'])
    assert.ok(rows.every(x => C.validate(x).ok), 'every record is a valid contract record')
  } finally { r.close() }
})

test('an impossible goal ends the mission after three failures in a row; the plain picker is back and the kind rests for 30 minutes', async () => {
  const r = rig({ trace: true })
  try {
    const iron = r.G.steps.find(s => s.id === 'iron'); iron.run = async () => { r.runs.push('iron'); r.clock.t += 40000; return false }     // no ore anywhere
    r.on(); r.mission.begin('iron-expedition')
    await r.play(T0 + 60 * MIN, { stop: () => !r.mission.status().active })
    let st = r.mission.status()
    assert.equal(st.active, null); assert.equal(r.count('iron'), 3, 'bounded: three tries, then out')
    assert.match(st.history.slice(-1)[0].why, /3 failures in a row/); assert.equal(st.history.slice(-1)[0].status, 'failed')
    assert.equal(r.mission.begin('iron-expedition').ok, false); assert.match(r.mission.begin('iron-expedition').why, /rests/)
    // back on the plain picker: the same answer as pickPlain, and no mission is started on the way
    r.clock.t += 20 * MIN; r.G.cool = {}
    for (let i = 0; i < 3; i++) assert.equal(r.G.pick(), r.G.pickPlain())
    assert.equal(r.mission.status().active, null, 'no restart inside the rest period, even though the iron step still wants to run')
    r.clock.t += 15 * MIN; assert.equal(r.G.pick().id, 'iron'); assert.ok(r.mission.status().active, 'after 30 minutes a new expedition may begin')
    const rows = traceRows(r); assert.equal(rows.filter(x => x.ev === 'episode' && x.phase === 'end')[0].status, 'failure')
  } finally { r.close() }
})

test('runs that find nothing end the mission too: six runs without progress is "impossible for now"', async () => {
  const r = rig()
  try {
    r.G.steps.find(s => s.id === 'iron').run = async () => { r.runs.push('iron'); r.clock.t += 60000; return true }            // walks, finds no ore
    r.on(); r.mission.begin('iron-expedition')
    await r.play(T0 + 90 * MIN, { stop: () => !r.mission.status().active })
    const h = r.mission.status().history.slice(-1)[0]
    assert.equal(r.count('iron'), 6); assert.equal(h.status, 'failed'); assert.match(h.why, /6 runs without progress/)
  } finally { r.close() }
})

test('a prerequisite that cannot be met ends the whole expedition, naming it', async () => {
  const r = rig()
  try {
    r.w.bag.cobblestone = 0; r.w.tier = 1
    r.G.steps.find(s => s.id === 'stone').run = async () => { r.runs.push('stone'); r.clock.t += 30000; return false }
    r.on(); r.mission.begin('iron-expedition')
    await r.play(T0 + 60 * MIN, { stop: () => !r.mission.status().active })
    const h = r.mission.status().history.slice(-1)[0]
    assert.equal(h.status, 'abandoned'); assert.match(h.why, /prerequisite "cobblestone for the tools" is impossible: 3 failures in a row/); assert.equal(r.count('iron'), 0)
  } finally { r.close() }
})

test('time, run and wall-clock budgets all end a mission', async () => {
  for (const [opt, re] of [[{ budget: { ms: 4 * MIN } }, /time budget/], [{ budget: { runs: 2 } }, /run budget/], [{ wallMs: 5 * MIN }, /deadline/]]) {
    const r = rig()
    try {
      r.on(); r.mission.begin('iron-expedition', opt)
      await r.play(T0 + 60 * MIN, { stop: () => !r.mission.status().active })
      assert.match(r.mission.status().history.slice(-1)[0].why, re, JSON.stringify(opt))
    } finally { r.close() }
  }
})

test('reverting to the current picker: abort, the off flag (file or env, off wins), and an error inside the mission layer all give the plain answer', async () => {
  const r = rig()
  try {
    r.on(); r.w.stash = true; r.mission.begin('iron-expedition')
    assert.equal(r.G.pick().id, 'stash', 'the one turn'); r.G.pick(); await r.G.step(); r.clock.t += 1000
    assert.equal(r.G.pick().id, 'iron')
    // 1. the off file wins over the on file
    fs.writeFileSync(r.api.statePath('missions-off'), ''); r.clock.t += 3000
    assert.equal(r.G.pick(), r.G.pickPlain()); fs.unlinkSync(r.api.statePath('missions-off')); r.clock.t += 3000; assert.equal(r.G.pick().id, 'iron')
    // 2. the environment
    process.env.AUTOPILOT_MISSIONS = '0'; r.clock.t += 3000
    try { assert.equal(r.G.pick(), r.G.pickPlain()) } finally { delete process.env.AUTOPILOT_MISSIONS }
    r.clock.t += 3000
    // 3. an error inside steer: fail open, three in a row switch the layer off, the checkpoint stays as it was
    const keep = JSON.stringify(r.file().missions.map(m => m.id))
    r.mission.steer = () => { throw new Error('boom') }
    for (let i = 0; i < 3; i++) assert.equal(r.G.pick(), r.G.pickPlain())
    assert.equal(r.mission.tripped, true); assert.equal(r.mission.enabled(), false); assert.equal(JSON.stringify(r.file().missions.map(m => m.id)), keep)
  } finally { r.close() }
  const q = rig()
  try {
    q.on(); q.mission.begin('iron-expedition'); await q.G.step()
    assert.equal(q.mission.abort('Walter asked to stop'), true)
    assert.equal(q.mission.status().active, null); assert.equal(q.mission.status().backoff['iron-expedition'], undefined, 'a hand revert does not make the kind rest')
    for (let i = 0; i < 3; i++) assert.equal(q.G.pick(), q.G.pickPlain())
    assert.equal(q.mission.begin('iron-expedition').ok, true)
  } finally { q.close() }
})

// ---------------------------------------------------------------- acceptance 1: restarts, stale and invalid checkpoints
test('a restart resumes the mission: it is read back, revalidated, counted as one interruption, and the trace links the new leg to the lost one', async () => {
  const a = rig({ trace: true, pid: 100 })
  let dir, cid
  try {
    a.on(); a.w.stash = true; a.mission.begin('iron-expedition'); await a.play(T0 + 10 * MIN)
    dir = a.dir; assert.ok(a.count('iron') >= 2)
    const mid = a.file(); assert.equal(mid.missions.length, 7); assert.ok(mid.missions[0].resume && mid.missions[0].resume.step)
    cid = a.trace.open().find(c => c.action === 'mission:iron-expedition').cid
  } finally { a.close() }
  const b = rig({ dir, clock: a.clock, pid: 200, trace: true, world: a.w })       // another process: the world is what the bot carries back in
  try {
    b.on(); await b.G.step()
    const st = b.mission.status()
    assert.equal(st.active.id, JSON.parse(fs.readFileSync(path.join(dir, 'autopilot-missions.json'), 'utf8')).missions[0].id)
    assert.equal(st.active.spent.interrupts, 1); assert.equal(st.revalidation.restart, true); assert.deepEqual(st.revalidation.discarded, [])
    assert.ok(b.count('iron') >= 1 && b.count('stash') === 0, 'back on the expedition, incidentals still held')
    const rows = traceRows(b)
    assert.ok(rows.some(x => x.ev === 'interruption' && x.cid === cid && x.reason === 'restart' && x.resumable === true), 'the lost leg is written as interrupted by the restart')
    const dec = rows.filter(x => x.ev === 'decision' && x.by === 'mission').pop(); assert.equal(dec.resumes, cid, 'the new leg says which chain it resumes')
    assert.equal(rows.filter(x => x.ev === 'episode').length, 1, 'one episode spans both runs: no second start')
  } finally { b.close() }
})

test('revalidation on restart: a death since the checkpoint drops the resume point, a second death ends the mission, and missing supplies re-open the prerequisites', async () => {
  const a = rig({ pid: 1 }); let dir
  try { a.on(); a.mission.begin('iron-expedition'); await a.play(T0 + 6 * MIN); dir = a.dir; assert.ok(a.file().missions[0].resume) } finally { a.close() }
  // the bot died while the checkpoint was resting: bag lost, torches gone
  const b = rig({ dir, clock: a.clock, pid: 2 })
  try {
    b.clock.t += 5 * MIN; b.G.state.death = { x: 1, y: 64, z: 1, t: b.clock.t - 1000, done: false }       // it died while the checkpoint was resting
    Object.assign(b.w, { tier: 0, food: 3, bag: { torch: 0, raw_iron: 0, iron_ingot: 0, cobblestone: 0, junk: 0 } })
    b.on(); await b.G.step()
    const rv = b.mission.status().revalidation
    assert.ok(rv.rewound.some(x => /died/.test(x.why)) && rv.rewound.some(x => /reserve short: torch 0\/12/.test(x.why)), JSON.stringify(rv.rewound))
    assert.ok(b.mission.status().active && ['wood', 'wooden-tools', 'eat'].includes(b.runs[0]), 'the prerequisites came back: ' + b.runs.join())
    b.bot.emit('death'); b.bot.emit('death')
    assert.equal(b.mission.status().active, null); assert.match(b.mission.status().history.slice(-1)[0].why, /died on this mission/)
  } finally { b.close() }
})

test('stale, foreign and corrupt checkpoints are discarded safely and the plain picker plays on', async () => {
  const mk = async (mutate) => {
    const a = rig({ pid: 1 })
    try { a.on(); a.mission.begin('iron-expedition'); await a.play(T0 + 4 * MIN) } finally { a.close() }
    const f = path.join(a.dir, 'autopilot-missions.json'); mutate(f, a)
    return a
  }
  // stale: untouched for longer than the limit
  let a = await mk((f) => { const j = JSON.parse(fs.readFileSync(f, 'utf8')); for (const m of j.missions) { m.updated = T0 - 40 * 3600000 } fs.writeFileSync(f, JSON.stringify(j)) })
  a.clock.t = T0 + 4 * MIN
  const oldId = () => JSON.parse(fs.readFileSync(path.join(a.dir, 'autopilot-missions.json'), 'utf8')).missions[0].id
  const gone = (b, id) => { const s = b.mission.status(); assert.ok(!s.active || s.active.id !== id, 'the old mission is not resumed'); return s }
  let id0 = oldId()
  let b = rig({ dir: a.dir, clock: a.clock, pid: 2 })
  try { b.on(); assert.equal(b.G.pick(), b.G.pickPlain()); const s = gone(b, id0); assert.deepEqual(s.revalidation.discarded.map(d => d.why).slice(0, 1), ['checkpoint stale']) } finally { b.close() }
  // another world (a different seed): never resumed
  a = await mk(() => {}); id0 = oldId()
  b = rig({ dir: a.dir, clock: a.clock, pid: 2, seed: [9, 9] })
  try { b.on(); b.G.pick(); gone(b, id0); assert.equal(b.mission.status().revalidation.discarded[0].why, 'another world') } finally { b.close() }
  // corrupt
  a = await mk((f) => fs.writeFileSync(f, '{"v":1,"missions":[{"id":"iron'))
  b = rig({ dir: a.dir, clock: a.clock, pid: 2 })
  try {
    b.on(); assert.equal(b.G.pick(), b.G.pickPlain()); assert.equal(b.mission.status().revalidation.corrupt, true)
    assert.equal(fs.existsSync(path.join(a.dir, 'autopilot-missions.json.corrupt')), true)
    assert.ok(b.mission.status().active, 'the clean store takes a new mission (the iron pick started one)'); assert.equal(JSON.parse(fs.readFileSync(path.join(a.dir, 'autopilot-missions.json'), 'utf8')).missions.length, 7)
  } finally { b.close() }
  // a checkpoint from newer code is read-only: no mission is started over it and the file is not touched
  a = await mk((f) => fs.writeFileSync(f, JSON.stringify({ v: 9, missions: [] })))
  b = rig({ dir: a.dir, clock: a.clock, pid: 2 })
  try { b.on(); b.G.pick(); assert.equal(b.mission.begin('iron-expedition').ok, false); assert.equal(JSON.parse(fs.readFileSync(path.join(a.dir, 'autopilot-missions.json'), 'utf8')).v, 9) } finally { b.close() }
})

test('a predicate that already holds when the bot comes back completes the mission instead of resuming it', async () => {
  const a = rig({ pid: 1 }); let dir
  try { a.on(); a.mission.begin('iron-expedition'); await a.play(T0 + 4 * MIN); dir = a.dir } finally { a.close() }
  const b = rig({ dir, clock: a.clock, pid: 2 })
  try {
    b.w.bag.raw_iron = 20; b.w.pos = { x: 3, y: 64, z: 3 }
    b.on(); b.G.pick()
    assert.equal(b.mission.status().active, null); assert.deepEqual(b.mission.status().revalidation.completed.length, 1)
    assert.equal(b.mission.status().history.slice(-1)[0].status, 'done')
  } finally { b.close() }
})

test('the auto-start: with the opt-in on, the iron step winning the pick starts one expedition (once, then it rests); with it off, never', async () => {
  const off = rig()
  try { off.G.pick(); assert.equal(off.mission.status().ready, false) } finally { off.close() }
  const r = rig()
  try {
    r.on(); const p = r.G.pick(); assert.equal(p.id, 'iron'); const st = r.mission.status()
    assert.ok(st.active && st.active.kind === 'iron-expedition' && st.active.phase === 'work', JSON.stringify(st.active))
    assert.equal(st.counters.started, 1)
  } finally { r.close() }
})

// ---------------------------------------------------------------- the trace (#441 contracts, #458 replay)
test('the trace tells the story: one episode, the alternatives that were refused and why, each interruption, and the expedition can be rebuilt from the records', async () => {
  const r = rig({ trace: true })
  try {
    r.on(); r.w.stash = true; r.w.light = true; r.w.bag.torch = 12
    r.mission.begin('iron-expedition')
    await r.play(T0 + 3 * MIN)                                              // the bag holds exactly the reserve: stash and light-home are refused for it
    r.w.bag.torch = 30; await r.play(T0 + 7 * MIN)                          // torches to spare: stash takes its turn, then is refused for its window
    r.w.food = 3; await r.G.step()                                          // eat preempts: a counted, resumable interruption
    r.clock.t += 2 * MIN; await r.play(r.clock.t + 3 * MIN)
    r.bot.emit('death')                                                      // and a death
    const rows = traceRows(r)
    assert.ok(rows.every(x => C.validate(x).ok), 'only valid contract records')
    const ex = rows.filter(x => x.ev === 'exclusion'), sel = rows.filter(x => x.ev === 'selection')
    assert.ok(ex.some(x => x.rule === 'reserve') && ex.some(x => x.rule === 'step-window'), 'the refused picks and the rule that refused them: ' + JSON.stringify(ex.map(x => x.rule)))
    assert.ok(sel.length >= 2 && sel.every(x => /^mission-/.test(x.basis)), 'the selection says it was the mission that chose')
    const ints = rows.filter(x => x.ev === 'interruption' && x.by === 'mission')
    assert.ok(ints.some(x => x.reason === 'preempt' && x.resumable === true && /survival/.test(x.why)), 'survival preemption'); assert.ok(ints.some(x => x.reason === 'death'), 'death')
    const ep = rows.find(x => x.ev === 'episode' && x.phase === 'start'); assert.equal(rows.filter(x => x.ev === 'episode').length, 1, 'the episode is still open: the mission has not ended')
    assert.ok(rows.filter(x => x.ev === 'decision' && x.by === 'mission').every(x => x.ep === ep.cid), 'every leg of the expedition carries the episode id')
    const x = C.reconstruct(rows, { ep: ep.cid }), mine = x.chains.filter(c => c.by === 'mission')
    assert.ok(mine.length >= 2 && mine.some(c => c.alternatives && c.alternatives.exclusions.length) && mine.some(c => c.interruptions.length), 'rebuilt: legs, alternatives and interruptions')
    assert.doesNotThrow(() => C.render(x))
    // ending it closes the episode and the open leg
    r.mission.abort('test over'); const end = traceRows(r).filter(y => y.ev === 'episode' && y.phase === 'end'); assert.equal(end.length, 1); assert.equal(end[0].status, 'aborted')
  } finally { r.close() }
})

test('with no trace recorder loaded the missions run the same (the recorder is an observer), and a recorder that throws changes nothing', async () => {
  const r = rig()
  try {
    r.on(); r.w.stash = true; r.mission.begin('iron-expedition')
    r.bot._runInfo = { trace: new Proxy({}, { get: () => () => { throw new Error('recorder broke') } }) }
    await r.play(T0 + 6 * MIN)
    assert.ok(r.count('iron') >= 3 && r.count('stash') === 1); assert.equal(r.mission.status().tripped, false)
  } finally { r.close() }
})

test('dawn counts as the agreed sleep too: no hold, the plain picker decides, and the mission is not charged', async () => {
  const r = rig()
  try {
    r.on(); r.mission.begin('iron-expedition'); await r.G.step()
    r.w.tod = 23000; r.w.store = true
    assert.equal(r.G.pick(), r.G.pickPlain()); assert.equal(r.mission.status().active.pausedBy, 'sleep')
    const before = r.mission.status().active.spent.ms
    r.clock.t += 90 * MIN; r.G.pick(); assert.equal(r.mission.status().active.spent.ms, before, 'the hours asleep are not charged against the budget')
  } finally { r.close() }
})

test('the way home from the mine goes up the shaft first, then to the bed, and the iron step stays out of it', async () => {
  const r = rig()
  try {
    r.on(); r.mission.begin('iron-expedition', { target: 4 })
    r.S.skyVisible = () => r.w.pos.y >= 60                                                  // underground until the walk home
    await r.play(T0 + 30 * MIN, { stop: () => !r.mission.status().active })
    assert.equal(r.gotos[0].iron, 4, 'the walk home began with exactly two runs done (four units): the iron step did not run again first')
    assert.equal(r.surfaces.length, 1, 'up the shaft once'); assert.ok(r.gotos.length === 1 && r.gotos[0].x === 0 && r.gotos[0].z === 0)
    assert.ok(r.surfaces[0] <= r.clock.t, 'in order')
    assert.equal(r.mission.status().history.slice(-1)[0].status, 'done')
  } finally { r.close() }
})

test('campaign epoch overrides identical seeds and home coordinates on restart', async () => {
  const a = rig({ pid: 1 })
  a.api.worldId = 'campaign:abc:1'
  try {
    a.on()
    a.mission.begin('iron-expedition')
    await a.play(T0 + 4 * MIN)
    assert.equal(a.file().missions[0].world, 'campaign:abc:1')
  } finally { a.close() }
  const b = rig({ dir: a.dir, clock: a.clock, pid: 2 })
  b.api.worldId = () => 'campaign:abc:2'
  try {
    b.on()
    b.G.pick()
    assert.equal(b.mission.status().revalidation.discarded[0].why, 'another world')
  } finally { b.close() }
})
