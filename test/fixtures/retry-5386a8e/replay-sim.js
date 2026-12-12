// Offline failure replay, part 2 of 4 (issue #466): the SIMULATOR. It plays a rebuilt scenario (a plain JSON object, see replay-scenario.js) on the bot's REAL step picker
// (brain/autopilot/goals.js, commit.js, retries.js, missions.js, unmodified) with a plain-object world and a fake clock. No Minecraft, no server, no network, no live state.
//
// The one rule this file exists to enforce: the player and the evaluator never share an object.
//   PLAYER side  : `S` (what the brain's code is given: counts, tool tier, food, "is it night", goto, the skill-contract history) and each step's `need()`, which reads only S.
//                  Everything that crosses to it goes through `cross()`, which hands over a fresh deep copy and records what crossed (the boundary log).
//   EVALUATOR side: `truth` (the real bag, the real position, hidden flags, the response of each step to being run: cost, effect, failure) and the ledger. The brain never gets a
//                  reference to them. The symptom is later read from the LEDGER, never from what the bot says about itself (its return values, G.stepWhy, retry status).
//
// Everything is deterministic given (scenario, seed): a seeded generator jitters each step's cost by a few percent, so repeats are different clocks over the same world.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

function mulberry(seed) { let a = seed >>> 0; return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 } }
const clone = (o) => (o === undefined ? undefined : JSON.parse(JSON.stringify(o)))
const bagKey = (bag) => Object.entries(bag).filter(([, n]) => n > 0).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, n]) => `${k}:${n}`).join(',')

// the closed vocabulary of a step's "am I due" test. It is player-side: it may read only what the brain can read (S).
function dueTest(due, S, seen, since) {
  const conds = Array.isArray(due) ? due : [due]
  return () => conds.every((c) => {
    if (!c || typeof c !== 'object') return false
    if (c.always) return true
    if ('flag' in c) return !!seen(c.flag)
    if ('bagLt' in c) return S.count(c.bagLt[0]) < c.bagLt[1]
    if ('bagGte' in c) return S.count(c.bagGte[0]) >= c.bagGte[1]
    if ('bagMissing' in c) return S.count(c.bagMissing) === 0
    if ('everyMs' in c) return since() >= c.everyMs
    if ('tierGte' in c) return S.toolTier() >= c.tierGte
    if ('foodLte' in c) return S.foodPoints() <= c.foodLte
    return false
  })
}

// Plays the scenario. Returns { ledger, boundary, final, notes } and always restores everything it patched (Date.now, two environment variables, its temp folder).
//   scenario: { world, steps[], physics{}, horizonMs, config: { retry, missions }, jitter }      (replay-scenario.js builds and validates it)
//   opts.seed  the jitter's seed;   opts.canary  a string that must never appear in anything handed to the player (the evaluator's own marker)
//   opts.restartEveryMs  (issue #469) play the horizon as campaign segments: every so often the brain is disposed and built again from its own state folder, as a
//                        process restart between #452 campaign segments would; the world (truth), the clock and the ledger carry on. 0 (the default) = one segment.
async function play(scenario, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-sim-'))
  const realNow = Date.now
  const saved = { retry: process.env.AUTOPILOT_RETRY, registry: process.env.BOT_REGISTRY }
  try { return await playIn(scenario, opts, dir) } finally {
    Date.now = realNow
    for (const [k, val] of [['AUTOPILOT_RETRY', saved.retry], ['BOT_REGISTRY', saved.registry]]) { if (val === undefined) delete process.env[k]; else process.env[k] = val }
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* the OS temp folder is cleaned by the OS */ }
  }
}

async function playIn(scenario, { seed = 1, canary = null, maxSteps = 4000, restartEveryMs = 0 }, dir) {
  const rnd = mulberry(seed)
  const T0 = scenario.world.t0
  const clock = { t: T0 }
  Date.now = () => clock.t
  process.env.AUTOPILOT_RETRY = scenario.config && scenario.config.retry === 'on' ? 'on' : scenario.config && scenario.config.retry === 'shadow' ? 'shadow' : 'off'
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')

  // ---- the evaluator's world: truth
  const W = scenario.world
  const truth = { bag: clone(W.bag || {}), tier: W.tier || 0, food: W.food == null ? 20 : W.food, slots: W.slots == null ? 20 : W.slots, night: !!W.night, tod: W.tod == null ? 6000 : W.tod, pos: { x: W.pos[0], y: W.pos[1], z: W.pos[2] }, flags: clone(W.flags || {}), hidden: clone(W.hidden || {}) }
  const results = []                                   // the skill contract's results: what the BOT is told about its own attempts (a player observation)
  const ledger = [], boundary = { crossings: 0, leaks: [], canary: !!canary }
  const events = []                                    // the harness's own notes (never read by the bot)

  // the membrane: the only door from truth to the player. A copy goes out; what went out is scanned for the evaluator's canary.
  const cross = (v) => {
    boundary.crossings++
    const copy = clone(v)
    if (canary && copy !== undefined && JSON.stringify(copy).includes(canary)) boundary.leaks.push(String(JSON.stringify(copy)).slice(0, 80))
    return copy
  }
  const visibleFlag = (name) => cross(!!(truth.flags[name]))

  const { EventEmitter } = require('events')
  const bot = new EventEmitter()
  Object.assign(bot, { username: 'ReplayBot', health: 20, food: 20, game: { dimension: 'overworld', hashedSeed: [1, 2] }, time: { day: 3, get timeOfDay() { return cross(truth.tod) } } })
  Object.defineProperty(bot, 'entity', { get: () => ({ position: cross(truth.pos) }) })
  // the captured nearby blocks: known cells by name, air inside the captured box, stone beyond it (the brain only samples a few blocks around itself)
  const near = W.nearby || null
  bot.blockAt = (p) => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z)
    if (near && Math.abs(x - near.center[0]) <= near.radius && Math.abs(y - near.center[1]) <= near.radius && Math.abs(z - near.center[2]) <= near.radius) return cross({ name: (W.cells || {})[x + ',' + y + ',' + z] || 'air' })
    return { name: 'stone' }
  }
  const v = (x, y, z) => ({ x, y, z })
  const S = {
    bot, goals: { GoalNear: class { constructor(x, y, z, r) { Object.assign(this, { x, y, z, r }) } }, GoalXZ: class { constructor(x, z) { Object.assign(this, { x, z }) } } }, v, flo: (p) => p,
    canSee: () => true, isNight: () => cross(truth.night), skyVisible: () => true,
    count: (n) => (typeof n === 'string' ? cross(truth.bag[n] || 0) : 0), toolTier: () => cross(truth.tier),
    foodPoints: () => cross(truth.food), rawFood: () => 0, freeSlots: () => cross(truth.slots),
    items: () => cross(Object.entries(truth.bag).filter(([, c]) => c > 0).map(([name, count]) => ({ name, count }))),
    wait: async (ms) => { clock.t += ms }, say() {}, progress() {}, check() {}, isAbort: (e) => !!e && e.name === 'AbortError', stepDeadline: 0,
    dist: (p) => Math.hypot(p.x - truth.pos.x, p.z - truth.pos.z),
    goto: async (g) => { clock.t += 30000; if (g.x != null && g.z != null) truth.pos = { x: g.x, y: g.y != null ? g.y : truth.pos.y, z: g.z }; return { ok: true } },
    hostilesNear: () => [], inZone: null,
    contract: { history: () => cross(results) },
  }
  const api = { statePath: (f) => path.join(dir, f), now: () => clock.t, pid: 100 }
  let G = null
  const boot = () => {
    G = require('../../../brain/autopilot/goals')(S, { goSurface: async () => 'up' }, api, () => {})
    G.state.home = [0, 64, 0]
    G.state.heading = 0
  }
  try {
    boot()
    if (scenario.config && scenario.config.missions) { G.mission.optIn(true); clock.t += 3000 }
    if (G.retry && G.retry.setMode && scenario.config) { G.retry.setMode(scenario.config.retry === 'on' ? 'on' : scenario.config.retry === 'shadow' ? 'shadow' : 'off'); clock.t += 3000 }

    // ---- the steps: player half (due, cool) from the scenario's step list, evaluator half (what running it does to the world) from its physics
    const reject = (skill, f) => { cross(f); results.push({ v: 1, skillV: 1, verified: 'none', ms: 0, at: clock.t, skill, stage: 'preflight', ok: false, ran: false, status: 'failure', code: f.code, why: f.why || f.code, need: f.need, recover: f.recover }); if (results.length > 40) results.shift() }
    const lastRun = {}                                   // the steps' own memory of when each last ran (player side: it is the bot's own history)
    const steps = scenario.steps.map((def) => {
      const phys = scenario.physics[def.id] || {}
      return {
        id: def.id, cool: def.cool, need: dueTest(def.due, S, visibleFlag, () => (lastRun[def.id] == null ? Infinity : clock.t - lastRun[def.id])),
        run: async () => {
          const before = clone(truth.bag), t0 = clock.t
          lastRun[def.id] = t0
          const cost = Math.max(1000, Math.round((phys.cost || 20000) * (1 + ((scenario.jitter == null ? 0.1 : scenario.jitter) * (rnd() * 2 - 1)))))
          clock.t += cost
          let failed = null
          const f = phys.fail
          if (f && (f.always || !Object.entries(f.unlessBag || {}).every(([k, n]) => (truth.bag[k] || 0) >= n))) { failed = f.code || 'failed'; reject(phys.skill || def.id, f) }
          if (!failed) {
            const e = phys.effect || {}
            for (const [k, n] of Object.entries(e.bagAdd || {})) truth.bag[k] = (truth.bag[k] || 0) + n
            for (const [k, n] of Object.entries(e.bagSet || {})) truth.bag[k] = n
            for (const [k, n] of Object.entries(e.bagSub || {})) truth.bag[k] = Math.max(0, (truth.bag[k] || 0) - n)
            if (e.foodSet != null) truth.food = e.foodSet
            if (e.tierSet != null) truth.tier = e.tierSet
            for (const [k, b] of Object.entries(e.flagSet || {})) truth.flags[k] = !!b
          }
          const gained = {}
          for (const k of new Set([...Object.keys(before), ...Object.keys(truth.bag)])) { const d = (truth.bag[k] || 0) - (before[k] || 0); if (d) gained[k] = d }
          const claimed = failed ? false : phys.claim === false ? false : true
          ledger.push({ i: ledger.length, step: def.id, t: t0 - T0, ms: cost, failed: failed || null, claimed, gained, bag: clone(truth.bag), flags: clone(truth.flags), tier: truth.tier, food: truth.food })
          return claimed
        },
      }
    })
    G.steps.length = 0; G.steps.push(...steps)

    const until = T0 + (scenario.horizonMs || 3 * 3600000)
    let n = 0, restarts = 0
    const every = Number.isFinite(restartEveryMs) && restartEveryMs >= 60000 ? restartEveryMs : 0
    let nextRestart = every ? T0 + every : Infinity
    while (clock.t < until && n < maxSteps) {
      // a restart between segments: whatever the brain keeps only in memory (cooldowns, fail counts, the commitment) is lost; its state files (the retry checkpoint,
      // the mission store, autopilot-state.json) are what the next segment starts from. Switches written as files (retry-on, missions-on) persist like on a real bot.
      if (clock.t >= nextRestart) { try { G.dispose() } catch { /* nothing to undo */ } boot(); G.steps.length = 0; G.steps.push(...steps); restarts++; while (nextRestart <= clock.t) nextRestart += every }
      await G.step(); n++
    }
    events.push({ stepsPlayed: n, endedAt: clock.t - T0, reachedHorizon: clock.t >= until, ...(every ? { restarts, restartEveryMs: every } : {}) })
    return {
      ledger, boundary, notes: events,
      final: { bag: clone(truth.bag), tier: truth.tier, food: truth.food, pos: [truth.pos.x, truth.pos.y, truth.pos.z], flags: clone(truth.flags), t: clock.t - T0 },
      // what the bot says about itself: kept ONLY so a report can show it next to the ledger. No verdict is ever read from it.
      selfReport: (() => { try { return { retry: G.retry && G.retry.status ? { mode: G.retry.status().mode, held: (G.retry.status().held || []).map((h) => h.step) } : null, fails: clone(G.fails) } } catch { return null } })(),
    }
  } finally {
    try { G && G.dispose && G.dispose() } catch { /* nothing to undo */ }
  }
}

module.exports = { play, bagKey, mulberry, clone }
