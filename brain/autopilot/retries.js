// brain/autopilot/retries.js: the runtime of the retry policy (issue #445, roadmap #439). retry.js is the pure core, docs/RETRY.md the long version.
//
// What it does for the step picker in goals.js:
//   * begin(id) / stepEnded(id, out, t0): read the state before and after a routine step (bag, tools, position, dimension, a terrain sample), collect the skill contract's
//     results for that step (S.contract.history(), brain/skillcontract), and let the policy classify the attempt: unavailable / no-effect / soft / partial / ok / transient;
//   * blocks(id): called by the picker's eligibility test. A step whose last failure is unchanged since (nothing it depends on has changed) is passed over, with a reason;
//   * approachFor(id) / promoted(): the one distinct thing tried before a hold just waits: walk somewhere new (only where the failure depends on place), or run the step that
//     supplies what the held step lacks;
//   * a checkpoint (brain/state/autopilot-retry.json) so a restart does not make the bot try everything once more; revalidated against the bot, the world and the clock.
// Modes: off (default: nothing is read, written or changed), shadow (records and traces what it WOULD hold; the picker is untouched), on (holds). AUTOPILOT_RETRY=off|shadow|on, or the
// files brain/state/retry-on / retry-shadow; `off` always wins (AUTOPILOT_RETRY=0, file retry-off). Survival steps, the bot's free time and synthetic steps are never held.
// Any error in here returns the plain answer (fail open); three in a row switch the layer off for the session.
'use strict'
const fs = require('fs')
const R = require('./retry')
const { LOG_RE } = require('./timber')
const { SURVIVAL, UNHOLDABLE } = require('../memory/brief')

const SAVE_EVERY = 20000
const OBS_CACHE_MS = 1500
const TRACE_EVERY = 60000
const MAX_FAULTS = 3

module.exports = function makeRetries(G, S, api, log, deps = {}) {
  const bot = S.bot
  const now = () => (deps.now ? deps.now() : api.now ? api.now() : Date.now())
  const note = (m) => { try { G.note(m) } catch { log('RETRY', m) } }
  const file = api.statePath('autopilot-retry.json')
  const X = { ready: false, tripped: false, faults: 0, lastLoad: null, counters: { held: 0, shadow: 0, promoted: 0, explored: 0, recorded: 0 } }
  const exempt = new Set([...(deps.urgent || []), ...SURVIVAL, ...UNHOLDABLE, 'recover', 'move-home', 'whimsy'])
  let policy = null, pending = null, cache = null, lastSave = 0, flagAt = 0, flagVal = 'off', dirty = false
  const traceAt = {}, traceTimes = [], shadowNoted = {}

  // ---------------------------------------------------------------- the switch
  X.mode = () => {
    if (X.tripped) return 'off'
    if (deps.mode) return deps.mode()
    const t = now(); if (t - flagAt < 2000) return flagVal
    flagAt = t
    const env = String(process.env.AUTOPILOT_RETRY || '').toLowerCase(), has = (f) => { try { return fs.existsSync(api.statePath(f)) } catch { return false } }
    let v = ['1', 'on', 'true'].includes(env) || has('retry-on') ? 'on' : (env === 'shadow' || has('retry-shadow')) ? 'shadow' : 'off'
    if (['0', 'off', 'false'].includes(env) || has('retry-off')) v = 'off'
    return (flagVal = v)
  }
  // by hand (eval channel): G.retry.setMode('shadow' | 'on' | 'off'). 'off' writes retry-off, which wins over everything but is removed by 'auto'.
  X.setMode = (m) => {
    flagAt = 0
    try {
      for (const f of ['retry-on', 'retry-shadow', 'retry-off']) { const p = api.statePath(f); if (fs.existsSync(p)) fs.unlinkSync(p) }
      if (m === 'on' || m === 'shadow' || m === 'off') fs.writeFileSync(api.statePath('retry-' + m), new Date(now()).toISOString())
    } catch { return false }
    return true
  }

  // ---------------------------------------------------------------- reading the world
  const botName = () => bot.username || null
  const worldId = () => { try { return G.mission && G.mission.worldId ? G.mission.worldId() : null } catch { return null } }
  function terrain(p, fp) {
    if (deps.terrain) return deps.terrain()
    if (typeof bot.blockAt !== 'function' || !p) return null
    const bx = Math.floor(p.x), by = Math.floor(p.y), bz = Math.floor(p.z)
    const defAt = S.sightDefReader?.()
    let h = 5381, miss = 0, n = 0
    for (let dy = -1; dy <= 1; dy++) for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
      const pos = S.v(bx + dx, by + dy, bz + dz)
      let b = null, target = null
      try {
        // Keep all sight rays. Only non-log cells can avoid constructing a full Block.
        const def = defAt && defAt(pos.x, pos.y, pos.z)
        if (def && !LOG_RE.test(def.name)) { b = def; target = pos }
        else target = b = bot.blockAt(pos)
      } catch { b = null }
      if (!b) miss++
      n++
      // Hidden cells must not influence the decision to retry.
      const name = b && S.canSee && S.canSee(target) ? b.name : '?'
      if (LOG_RE.test(name)) {
        // Reuse this sight check. A name-only observation has no site identity.
        const q = b.position
        if (!q) fp.visibleLog = true
        else if (fp.free > 1 && S.inReach(b) && S.canHarvest(b) && !S.banned('b' + S.key(q)) && S.inZone(q) &&
          !S.noDigAt(q, name) && !S.isEstablished?.(b, true)) {
          fp.visibleLog = true
          const site = q.x + ',' + q.z
          if (!fp.logSites.includes(site)) fp.logSites.push(site)
        }
      }
      for (let i = 0; i < name.length; i++) h = ((h << 5) + h + name.charCodeAt(i)) | 0
    }
    return miss * 3 > n ? null : (h >>> 0).toString(36)       // mostly unloaded: no honest sample
  }
  // the facts a hold depends on, in one object (cached for a moment: the picker asks for every step of the list)
  function observe(force) {
    const t = now()
    if (!force && cache && t - cache.t < OBS_CACHE_MS) return cache.fp
    const p = bot.entity && bot.entity.position
    let inv = null; try { inv = {}; for (const it of S.items()) inv[it.name] = (inv[it.name] || 0) + it.count } catch { inv = null }
    const num = (f) => { try { const n = f(); return Number.isFinite(n) ? n : null } catch { return null } }
    const fp = {
      inv, free: S.freeSlots ? num(() => S.freeSlots()) : null,
      tier: { pickaxe: num(() => S.toolTier('pickaxe')), axe: num(() => S.toolTier('axe')) },
      pos: p ? [p.x, p.y, p.z] : null, dim: (bot.game && bot.game.dimension) || null, terrain: null, visibleLog: false, logSites: [],
    }
    if (p) { try { fp.terrain = terrain(p, fp) } catch { /* no sample */ } }
    cache = { t, fp }
    return fp
  }
  // what the skill contract said while the step ran (brain/skillcontract run.js keeps the last 40 results, each stamped with its clock)
  const contractSince = (t0) => { try { const h = S.contract && S.contract.history ? S.contract.history() : []; return h.filter(r => r && Number.isFinite(r.at) && r.at >= t0 - 1) } catch { return [] } }

  // ---------------------------------------------------------------- the checkpoint
  // A sharing violation is not evidence of malformed JSON. Give a transient
  // failure one more try, without sleeping in the picker.
  function checkpointIO(run) {
    try { return run() } catch (e) {
      if (!['EBUSY', 'EACCES', 'EPERM', 'EINTR', 'ENOENT'].includes(e.code)) throw e
      return run()
    }
  }
  function init() {
    if (X.ready) return
    X.ready = true
    policy = R.createPolicy({ now, exempt })
    let l
    try { l = JSON.parse(checkpointIO(() => fs.readFileSync(file, 'utf8'))) } catch (e) {
      if (e.code === 'ENOENT') return
      if (e instanceof SyntaxError) {
        X.lastLoad = { corrupt: true }
        try { fs.renameSync(file, file + '.corrupt') } catch {}
      } else {
        X.lastLoad = { readError: e.code || 'unknown' }
        log('RETRY_IO', 'checkpoint read failed: ' + X.lastLoad.readError)
      }
      return
    }
    if (!l) return
    const w = worldId()
    if (l.v !== 1 || (l.bot && botName() && l.bot !== botName()) || ((l.world || w) && l.world !== w)) { X.lastLoad = { discarded: 'another bot, world or version' }; return }
    const n = policy.restore(l.policy); X.lastLoad = { restored: n }
    if (n) note(`retry policy: ${n} hold(s) restored from the checkpoint (they reopen on any relevant change)`)
  }
  function save(force) {
    if (!policy || X.lastLoad?.readError) return false
    const t = now(); if (!force && (!dirty || t - lastSave < SAVE_EVERY)) return false
    lastSave = t
    try {
      const data = JSON.stringify({ v: 1, bot: botName(), world: worldId(), saved: t, policy: policy.snapshot() })
      checkpointIO(() => fs.writeFileSync(file + '.tmp', data))
      checkpointIO(() => fs.renameSync(file + '.tmp', file))
      dirty = false
      return true
    } catch (e) {
      dirty = true
      log('RETRY_IO', 'checkpoint save failed: ' + (e.code || 'unknown'))
      return false
    }
  }

  // ---------------------------------------------------------------- trace (brain/runlog): one short chain per hold, at most a few a minute
  function traceHold(id, info, rule) {
    const tr = bot._runInfo && bot._runInfo.trace; if (!tr) return
    const t = now(); if (t - (traceAt[id] || 0) < TRACE_EVERY) return
    while (traceTimes.length && t - traceTimes[0] > 60000) traceTimes.shift()
    if (traceTimes.length >= 4) return
    traceAt[id] = t; traceTimes.push(t)
    try {
      const cid = tr.observe({ source: 'retry', facts: { step: id, cls: info.cls, code: info.code, fails: info.fails, reopens: info.reopens, pos: info.fp && info.fp.pos } })
      if (!cid) return
      tr.decide(cid, { by: 'retry', action: 'retry:' + id, planner: 'deterministic', why: String(info.reason || '').slice(0, 150) })
      tr.alternatives(cid, { goal: { goal: ('do not repeat ' + id + ' unchanged').slice(0, 70), kind: 'retry', by: 'retry' },
        candidates: [{ id: 'c1', action: id, src: 'picker' }, { id: 'c2', action: 'wait-for-change', src: 'retry' }],
        exclusions: [{ cand: 'c1', rule, why: String(info.reason || '').slice(0, 150) }], selection: { chosen: 'c2', basis: 'retry-' + rule } })
      tr.outcome(cid, { status: 'failure', verified: 'self', action: 'retry:' + id, why: String(info.reason || '').slice(0, 150), evidence: { cls: info.cls, code: info.code, fails: info.fails, reopens: info.reopens } })
    } catch { /* an observer */ }
  }

  // ---------------------------------------------------------------- the picker's hooks (goals.js)
  X.fault = (e) => { X.faults++; log('RETRY_ERR', (e && (e.stack || e.message)) || String(e)); if (X.faults >= MAX_FAULTS && !X.tripped) { X.tripped = true; note(`retry policy switched off for this session after ${X.faults} errors; the plain picker runs`) } }
  const guard = (f, dflt) => { try { const r = f(); X.faults = 0; return r } catch (e) { X.fault(e); return dflt } }

  X.begin = (id) => guard(() => {
    if (X.mode() === 'off') { pending = null; return }
    init()
    if (id === 'wood' || id === 'wood-stock') S.chopNatural = false
    pending = { id, t: now(), fp: observe(true) }
  })
  X.stepEnded = (id, out, t0) => guard(() => {
    if (X.mode() === 'off') return
    init()
    if (!G.steps.some(s => s.id === id)) { pending = null; return }
    const p = pending && pending.id === id ? pending : null; pending = null
    const fp1 = observe(true)
    // Reuse the permission read by the actual chop. Re-running naturalPolicy
    // in the picker would inspect the farm on every look.
    if (api.treefarm && (id === 'wood' || id === 'wood-stock')) fp1.natural = !!p && S.chopNatural === true
    const res = policy.record({ step: id, out, why: G.stepWhy || undefined, results: contractSince(p ? p.t : (t0 || now())), fp0: p ? p.fp : null, fp1 })
    X.counters.recorded++
    if (!res) return
    if (res.held) { dirty = true; note(`retry: ${res.held}`); const info = policy.holds(id); if (info) traceHold(id, info, info.cls === 'unavailable' ? 'unavailable' : 'unchanged-retry') }
    if (res.cycle) { dirty = true; note(`retry: a cycle ${res.cycle.seq} with the bag unchanged; holding ${res.cycle.held.join(', ')}`); for (const h of res.cycle.held) { const info = policy.holds(h); if (info) traceHold(h, info, 'cycle') } }
    save(!!(res.held || res.cycle))
  }, undefined)

  // is this step held right now? -> the hold (with its reason) or null. In shadow mode it is counted and noted once, and the step is NOT held.
  X.blocks = (id) => guard(() => {
    const m = X.mode(); if (m === 'off') return null
    init()
    const reopened = policy.stats.reopened
    const info = policy.blocked(id, observe())
    if (policy.stats.reopened !== reopened) dirty = true
    if (!info) return null
    if (m === 'shadow') { X.counters.shadow++; if (!shadowNoted[id] || now() - shadowNoted[id] > 600000) { shadowNoted[id] = now(); note(`retry (shadow): would hold ${id}: ${info.reason}`); traceHold(id, info, 'shadow') } return null }
    X.counters.held++
    return info
  }, null)
  // a pure look (no reopening, no counting): does the policy hold this step now? (commit.js and the mission layer ask)
  X.holds = (id) => guard(() => (X.mode() === 'on' && policy ? policy.holds(id) : null), null)

  // the distinct approach for a held step: a synthetic step that walks somewhere new, once per hold, a few times an hour in all (never at night: explore() itself refuses then too)
  X.approachFor = (id) => guard(() => {
    if (X.mode() !== 'on' || !policy || S.isNight() || G.role === 'assistant') return null
    const a = policy.approach(id); if (!a) return null
    return { id: 'retry-explore', synthetic: true, for: id, need: () => !S.isNight(), budget: 100000, run: async () => {
      if (S.isNight() || G.role === 'assistant') return false
      policy.takeApproach(id); X.counters.explored++; dirty = true
      note(`retry: ${id} is held (${a.why}); trying another place first`)
      const ok = await G.explore(32); cache = null; return !!ok
    } }
  }, null)
  // steps that supply what a held step lacks (the picker keeps the ones that want to run)
  X.promoted = () => guard(() => (X.mode() === 'on' && policy ? policy.promoted() : []), [])

  X.release = (id) => { if (!policy) return false; if (id) { const had = !!policy.keys[id]; delete policy.keys[id]; dirty = true; return had } policy.clear(); dirty = true; return true }
  X.status = () => {
    const m = X.mode()
    return { mode: m, tripped: X.tripped, ready: X.ready, file, lastLoad: X.lastLoad, counters: { ...X.counters }, ...(policy ? policy.status() : { held: [], open: [], recent: [], explores: 0, stats: null }) }
  }
  X.dispose = () => { try { if (policy && X.mode() !== 'off') save(true) } catch {} }
  X._policy = () => policy
  return X
}
