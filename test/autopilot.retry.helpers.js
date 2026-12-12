// Shared fixtures for the retry-policy tests (issue #445): the REAL goals.js / commit.js / missions.js / retries.js on a plain-object world with a fake clock.
// No bot, no server, no network, no live state. A step list shaped like the live one (real ids, real order); `S.contract` is a stand-in that holds the skill results a step "produced".
'use strict'
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const makeGoals = require('../brain/autopilot/goals')
const { createTraceRecorder } = require('../brain/runlog/trace')

const T0 = Date.parse('2026-12-11T10:00:00Z')
const MIN = 60000

function rig(o = {}) {
  const dir = o.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'retry-pick-'))
  const clock = o.clock || { t: T0 }
  const realNow = Date.now
  Date.now = () => clock.t
  const w = o.world || { night: false, tod: 6000, tier: 2, food: 12, slots: 20, pos: { x: 0, y: 64, z: 0 }, blocks: {}, results: [], bag: { torch: 20, oak_planks: 0, cobblestone: 0, raw_iron: 0 } }
  const runs = [], gotos = []
  const bot = new EventEmitter()
  Object.assign(bot, { username: o.name || 'OzoGo444', health: 20, food: 20, game: { dimension: 'overworld', hashedSeed: o.seed || [1, 2] }, time: { day: 3, get timeOfDay() { return w.tod } } })
  Object.defineProperty(bot, 'entity', { get: () => ({ position: w.pos }) })
  bot.blockAt = (p) => ({ name: w.blocks[`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`] || 'stone' })
  const v = (x, y, z) => ({ x, y, z })
  const S = {
    bot, goals: { GoalNear: class { constructor(x, y, z, r) { Object.assign(this, { x, y, z, r }) } }, GoalXZ: class { constructor(x, z) { Object.assign(this, { x, z }) } } }, v, flo: (p) => p,
    canSee: b => b.name !== 'hidden_ore', isNight: () => w.night, skyVisible: () => true, count: (n) => (typeof n === 'string' ? w.bag[n] || 0 : 0), toolTier: () => w.tier,
    foodPoints: () => w.food, rawFood: () => 0, freeSlots: () => w.slots, items: () => Object.entries(w.bag).filter(([, c]) => c > 0).map(([name, count]) => ({ name, count })),
    wait: async (ms) => { clock.t += ms }, say() {}, progress() {}, check() {}, isAbort: (e) => !!e && e.name === 'AbortError', stepDeadline: 0,
    dist: (p) => Math.hypot(p.x - w.pos.x, p.z - w.pos.z),
    goto: async (g) => { gotos.push({ x: g.x, y: g.y, z: g.z }); clock.t += 30000; if (g.x != null && g.z != null) w.pos = { x: g.x, y: g.y != null ? g.y : w.pos.y, z: g.z }; return { ok: true } },
    hostilesNear: () => [], inZone: null,
    contract: { history: () => w.results },
  }
  const api = { statePath: (f) => path.join(dir, f), now: () => clock.t, pid: o.pid || 100 }
  const G = makeGoals(S, { goSurface: async () => 'up' }, api, () => {})
  let trace = null
  if (o.trace) { fs.mkdirSync(path.join(dir, 'runlog'), { recursive: true }); trace = createTraceRecorder({ dir: path.join(dir, 'runlog'), now: () => clock.t, botName: 'OzoGo444', pid: o.pid || 100 }); bot._runInfo = { trace } }
  G.state.home = [0, 64, 0]
  G.state.heading = 0
  // a step: need() the live condition, run() the effect on the world; `cost` in fake milliseconds. run may return false (a failed run).
  const step = (id, need, run, extra = {}) => ({ id, need, ...extra, run: async () => { runs.push(id); clock.t += extra.cost || 20000; const r = await run(); return r === undefined ? true : r } })
  // a contract result as skillcontract/run.js writes it (a rejection that never ran, or a run that fell short)
  const result = (r) => { w.results.push({ v: 1, skillV: 1, verified: r.ran === false ? 'none' : 'checked', ms: 0, at: clock.t, ...r }); if (w.results.length > 40) w.results.shift() }
  const reject = (skill, code, extra = {}) => result({ skill, stage: 'preflight', ok: false, ran: false, status: 'failure', code, why: extra.why || code, ...extra })
  const live = () => [
    step('eat', () => w.food <= 4, () => { w.food = 12 }, { cost: 4000 }),
    step('torches', () => w.bag.torch < 12, () => { w.bag.torch = 24 }),
    step('stash', () => !!w.stash, () => { w.bag.cobblestone++ }, { cost: 60000, cool: 60000 }),
    step('light-home', () => !!w.light, () => { w.bag.torch -= 1; w.bag.cobblestone++ }, { cool: 60000, cost: 30000 }),
    step('storage', () => !!w.store, () => { w.bag.cobblestone++ }, { cool: 60000, cost: 30000 }),
    step('whimsy', () => !!w.free, () => { w.freeRuns = (w.freeRuns || 0) + 1 }, { cool: 60000, cost: 30000 }),
  ]
  G.steps.length = 0; G.steps.push(...(o.steps ? o.steps({ step, w, S, reject, result, clock }) : live()))
  const count = (id) => runs.filter(r => r === id).length
  const close = () => { try { G.dispose() } catch {} Date.now = realNow }
  return {
    dir, clock, w, bot, S, G, runs, gotos, trace, count, step, live, close, api, reject, result, retry: G.retry, mission: G.mission,
    on: (m = 'on') => { G.retry.setMode(m); clock.t += 3000 },                        // the flag is cached two seconds
    missionsOn: () => { G.mission.optIn(true); clock.t += 3000 },
    async play(untilMs, { max = 600, stop = () => false } = {}) { let n = 0; while (clock.t < untilMs && n < max && !stop()) { await G.step(); n++ } return n },
    traceRows: () => { try { return fs.readFileSync(path.join(dir, 'runlog', 'trace.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) } catch { return [] } },
    file: () => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'autopilot-retry.json'), 'utf8')) } catch { return null } },
  }
}

module.exports = { rig, T0, MIN }
