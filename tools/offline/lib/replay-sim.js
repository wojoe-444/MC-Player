// Offline failure replay, part 2 of 4 (issue #466): the SIMULATOR. It plays a rebuilt scenario (a plain JSON object, see replay-scenario.js) on the bot's REAL step picker
// (brain/autopilot/goals.js, commit.js, retries.js, missions.js, unmodified) with a plain-object world and a fake clock. No Minecraft, no server, no network, no live state.
//
// The one rule this file exists to enforce: the player and the evaluator never share an object.
//   PLAYER side  : `S` (what the brain's code is given: counts, tool tier, food, "is it night", goto, the skill-contract history) and each step's `need()`, which reads only S.
//                  Everything that crosses to it goes through `cross()`, which hands over a fresh deep copy and records what crossed (the boundary log).
//   EVALUATOR side: `truth` (the real bag, the real position, hidden flags, the response of each step to being run: cost, effect, failure) and the ledger. The brain never gets a
//                  reference to them. The symptom is later read from the LEDGER, never from what the bot says about itself (its return values, G.stepWhy, retry status).
//
// Like the clock, Math.random is process-wide. Run plays serially, with fresh scenario state.
// Keep player draws independent of duration jitter and continuous across segment restarts.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

function mulberry(seed) { let a = seed >>> 0; return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 } }
function clone(o) {
  if (o === null || typeof o !== 'object') return typeof o === 'number' && !Number.isFinite(o) ? null : o
  if (Array.isArray(o)) {
    const out = new Array(o.length)
    for (let i = 0; i < o.length; i++) {
      const v = o[i]
      out[i] = (v === undefined || typeof v === 'function' || typeof v === 'symbol') ? null : clone(v)
    }
    return out
  }
  if (typeof o.toJSON === 'function') return clone(o.toJSON())
  const out = {}
  for (const k in o) {
    if (!Object.prototype.hasOwnProperty.call(o, k)) continue
    const v = o[k]
    if (v !== undefined && typeof v !== 'function' && typeof v !== 'symbol') out[k] = clone(v)
  }
  return out
}
function containsCanary(v, canary) {
  if (v === null || v === undefined) return false
  if (typeof v === 'string') return v.includes(canary)
  if (typeof v === 'number' || typeof v === 'boolean') return String(v).includes(canary)
  if (typeof v !== 'object') return false
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) if (containsCanary(v[i], canary)) return true
    return false
  }
  for (const k in v) {
    if (!Object.prototype.hasOwnProperty.call(v, k)) continue
    if (k.includes(canary) || containsCanary(v[k], canary)) return true
  }
  return false
}
const FS_METHODS = ['existsSync', 'readFileSync', 'writeFileSync', 'renameSync', 'unlinkSync']
const REAL_FS = Object.fromEntries(FS_METHODS.map((m) => [m, fs[m]]))
let memSeq = 0
function enoent(syscall, p) {
  const e = new Error(`ENOENT: no such file or directory, ${syscall} '${p}'`)
  e.errno = -4058; e.code = 'ENOENT'; e.syscall = syscall; e.path = p
  return e
}
// Ephemeral in-memory state dir for unmodified fs. If a caller monkey-patched fs (e.g. fault injection tests), play() falls back to a real temp dir on disk.
function mountMemDir(dir) {
  const prefix = dir + path.sep
  const files = new Map()
  const inDir = (p) => typeof p === 'string' && p.startsWith(prefix)
  const saved = {}
  for (const m of FS_METHODS) saved[m] = fs[m]
  fs.existsSync = function existsSync(p) { return p === dir ? true : inDir(p) ? files.has(p) : saved.existsSync.apply(this, arguments) }
  fs.readFileSync = function readFileSync(p, opts) {
    if (!inDir(p)) return saved.readFileSync.apply(this, arguments)
    if (!files.has(p)) throw enoent('open', p)
    const val = files.get(p)
    const enc = typeof opts === 'string' ? opts : (opts && opts.encoding)
    if (enc) {
      if (typeof val === 'string' && (enc === 'utf8' || enc === 'utf-8')) return val
      return Buffer.isBuffer(val) ? val.toString(enc) : Buffer.from(val, 'utf8').toString(enc)
    }
    return Buffer.isBuffer(val) ? Buffer.from(val) : Buffer.from(val, 'utf8')
  }
  fs.writeFileSync = function writeFileSync(p, data) {
    if (!inDir(p)) return saved.writeFileSync.apply(this, arguments)
    files.set(p, typeof data === 'string' ? data : Buffer.from(data))
  }
  fs.renameSync = function renameSync(src, dest) {
    if (inDir(src) && inDir(dest)) {
      if (!files.has(src)) throw enoent('rename', src)
      files.set(dest, files.get(src))
      files.delete(src)
      return
    }
    return saved.renameSync.apply(this, arguments)
  }
  fs.unlinkSync = function unlinkSync(p) {
    if (!inDir(p)) return saved.unlinkSync.apply(this, arguments)
    if (!files.has(p)) throw enoent('unlink', p)
    files.delete(p)
  }
  return () => { for (const m of FS_METHODS) fs[m] = saved[m]; files.clear() }
}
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

// Plays the scenario. Returns { ledger, boundary, final, notes } and restores its process globals.
//   scenario: { world, steps[], physics{}, horizonMs, config: { retry, missions }, jitter }      (replay-scenario.js builds and validates it)
//   opts.seed  the jitter's seed;   opts.canary  a string that must never appear in anything handed to the player (the evaluator's own marker)
//   opts.playerRandom  optional deterministic draw function for sensitivity tests
//   opts.restartEveryMs  (issue #469) play the horizon as campaign segments: every so often the brain is disposed and built again from its own state folder, as a
//                        process restart between #452 campaign segments would; the world (truth), the clock and the ledger carry on. 0 (the default) = one segment.
async function play(scenario, opts = {}) {
  const useMem = FS_METHODS.every((m) => fs[m] === REAL_FS[m])
  const dir = useMem
    ? path.join(os.tmpdir(), `replay-sim-mem-${process.pid}-${++memSeq}`)
    : fs.mkdtempSync(path.join(os.tmpdir(), 'replay-sim-'))
  const unmount = useMem ? mountMemDir(dir) : null
  const realNow = Date.now
  const realRandom = Math.random
  const saved = { retry: process.env.AUTOPILOT_RETRY, registry: process.env.BOT_REGISTRY }
  try { return await playIn(scenario, opts, dir) } finally {
    if (unmount) unmount()
    Date.now = realNow
    Math.random = realRandom
    for (const [k, val] of [['AUTOPILOT_RETRY', saved.retry], ['BOT_REGISTRY', saved.registry]]) { if (val === undefined) delete process.env[k]; else process.env[k] = val }
    if (!useMem) { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* the OS temp folder is cleaned by the OS */ } }
  }
}

async function playIn(scenario, { seed = 1, playerRandom, canary = null, maxSteps = 4000, restartEveryMs = 0 }, dir) {
  const rnd = mulberry(seed)
  Math.random = playerRandom ?? mulberry(seed ^ 0x9e3779b9)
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
  const checkCanary = (copy) => {
    if (copy !== undefined && containsCanary(copy, canary)) boundary.leaks.push(String(JSON.stringify(copy)).slice(0, 80))
  }
  const cross = (v) => {
    boundary.crossings++
    const copy = clone(v)
    if (canary) checkCanary(copy)
    return copy
  }
  const visibleFlag = (name) => cross(!!(truth.flags[name]))

  const { EventEmitter } = require('events')
  const bot = new EventEmitter()
  Object.assign(bot, { username: 'ReplayBot', health: 20, food: 20, game: { dimension: 'overworld', hashedSeed: [1, 2] }, time: { day: 3, get timeOfDay() { return cross(truth.tod) } } })
  Object.defineProperty(bot, 'entity', { get: () => {
    boundary.crossings++
    const copy = { x: truth.pos.x, y: truth.pos.y, z: truth.pos.z }
    if (canary) checkCanary(copy)
    return { position: copy }
  } })
  // the captured nearby blocks: known cells by name, air inside the captured box, stone beyond it (the brain only samples a few blocks around itself)
  const near = W.nearby || null
  const cells = W.cells || null
  if (near) {
    const minX = near.center[0] - near.radius, maxX = near.center[0] + near.radius
    const minY = near.center[1] - near.radius, maxY = near.center[1] + near.radius
    const minZ = near.center[2] - near.radius, maxZ = near.center[2] + near.radius
    bot.blockAt = (p) => {
      const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z)
      if (x >= minX && x <= maxX && y >= minY && y <= maxY && z >= minZ && z <= maxZ) {
        const raw = (cells && cells[x + ',' + y + ',' + z]) || 'air'
        const copy = { name: typeof raw === 'string' ? raw : clone(raw) }
        boundary.crossings++
        if (canary) checkCanary(copy)
        return copy
      }
      return { name: 'stone' }
    }
  } else {
    bot.blockAt = () => ({ name: 'stone' })
  }
  const v = (x, y, z) => ({ x, y, z })
  const S = {
    bot, goals: { GoalNear: class { constructor(x, y, z, r) { Object.assign(this, { x, y, z, r }) } }, GoalXZ: class { constructor(x, z) { Object.assign(this, { x, z }) } } }, v, flo: (p) => p,
    canSee: () => true, isNight: () => cross(truth.night), skyVisible: () => true,
    count: (n) => (typeof n === 'string' ? cross(truth.bag[n] || 0) : 0), toolTier: () => cross(truth.tier),
    foodPoints: () => cross(truth.food), rawFood: () => 0, freeSlots: () => cross(truth.slots),
    items: () => {
      boundary.crossings++
      const out = []
      for (const k in truth.bag) {
        const c = truth.bag[k]
        if (c > 0) out.push({ name: k, count: c })
      }
      if (canary) checkCanary(out)
      return out
    },
    wait: async (ms) => { clock.t += ms }, say() {}, progress() {}, check() {}, isAbort: (e) => !!e && e.name === 'AbortError', stepDeadline: 0,
    dist: (p) => Math.hypot(p.x - truth.pos.x, p.z - truth.pos.z),
    goto: async (g) => { clock.t += 30000; if (g.x != null && g.z != null) truth.pos = { x: g.x, y: g.y != null ? g.y : truth.pos.y, z: g.z }; return { ok: true } },
    hostilesNear: () => [], inZone: null,
    contract: { history: () => cross(results) },
  }
  const statePaths = new Map()
  const statePath = (f) => {
    let p = statePaths.get(f)
    if (p === undefined) { p = path.join(dir, f); statePaths.set(f, p) }
    return p
  }
  const api = { statePath, now: () => clock.t, pid: 100, profile: { get: () => ({ role: 'hillclimber' }) } }
  let G = null, retryError = null, expectCheckpoint = false
  // The live picker fails open. A replay with a failed checkpoint cannot
  // establish what the policy would do across a successful restart.
  const log = (tag, message) => {
    if (['RETRY_IO', 'RETRY_LOAD_ERR', 'RETRY_ERR'].includes(tag) && !retryError) {
      retryError = new Error(`replay +${clock.t - T0}ms: ${tag} ${message}`)
    }
  }
  const boot = () => {
    G = require('../../../brain/autopilot/goals')(S, { goSurface: async () => 'up' }, api, log)
    if (retryError) throw retryError
    G.state.home = [0, 64, 0]
    G.state.heading = 0
  }
  const dispose = () => {
    const current = G
    G = null
    current.dispose()
    if (retryError) throw retryError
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
      if (clock.t >= nextRestart) {
        expectCheckpoint ||= G.retry?.ready
        dispose()
        boot(); G.steps.length = 0; G.steps.push(...steps)
        restarts++; while (nextRestart <= clock.t) nextRestart += every
      }
      await G.step(); n++
      if (retryError) throw retryError
      if (expectCheckpoint && G.retry?.ready) {
        // Zero restored holds is valid. Missing or unreadable state is not.
        if (G.retry.lastLoad?.restored == null) throw new Error(`replay +${clock.t - T0}ms: retry checkpoint lost at restart ${restarts}`)
        expectCheckpoint = false
      }
    }
    events.push({ stepsPlayed: n, endedAt: clock.t - T0, reachedHorizon: clock.t >= until, ...(every ? { restarts, restartEveryMs: every } : {}) })
    const result = {
      ledger, boundary, notes: events,
      final: { bag: clone(truth.bag), tier: truth.tier, food: truth.food, pos: [truth.pos.x, truth.pos.y, truth.pos.z], flags: clone(truth.flags), t: clock.t - T0 },
      // what the bot says about itself: kept ONLY so a report can show it next to the ledger. No verdict is ever read from it.
      selfReport: (() => { try { return { retry: G.retry && G.retry.status ? { mode: G.retry.status().mode, held: (G.retry.status().held || []).map((h) => h.step) } : null, fails: clone(G.fails) } } catch { return null } })(),
    }
    dispose()
    return result
  } finally {
    try { G && G.dispose && G.dispose() } catch { /* nothing to undo */ }
  }
}

module.exports = { play, bagKey, mulberry, clone }
