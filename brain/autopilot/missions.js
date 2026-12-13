// brain/autopilot/missions.js: the runtime of persistent missions (issue #444, roadmap #439). docs/MISSIONS.md is the long version; this is the short one.
//
// A mission sits ABOVE the step picker in goals.js. G.pick first computes what the plain picker would do. Only when missions are switched on (opt-in), a
// mission is active, and that pick is neither a survival step nor the bot's free time, does steer() look at it:
//   * a step that serves the mission (or one of its prerequisites), or an ally of it (smelting, the kit), runs as picked;
//   * an incidental step (storage, lighting, tidying, ...) may take the bot off the expedition once per window and a few times an hour (commit.js createLedger),
//     or never while it would spend the mission's reserve; otherwise the mission's own step runs, or the bot holds a few seconds while it cools down;
//   * night, dawn and the agreed sleep pause the mission (no holding), survival steps preempt it at once (counted, bounded), and free time is never touched.
// Everything is bounded (budget, deadline, interruptions, no-progress runs, prerequisite failures); an exit hands the picker back, unchanged, and keeps the
// kind quiet for 30 minutes. Any error inside steer() returns the plain pick (fail open); three in a row switch missions off for the session.
// The checkpoint (brain/state/autopilot-missions.json, mission.js) survives restarts; it is revalidated against the live bot before anything is resumed.
'use strict'
const fs = require('fs')
const Mi = require('./mission')
const { createLedger } = require('./commit')
const { SURVIVAL } = require('../memory/brief')

const HOLD_MAX = 45000               // the longest the bot waits for the mission's own step to come off its cooldown
const SAVE_EVERY = 30000
const START_GAP = 10 * 60000         // after a mission ends well, the next one of the same kind waits this long
const TRACE_EVERY = 30000            // one alternatives record per held step per this long (the recorder has its own caps too)
const MAX_FAULTS = 3
const STALL_MS = 10 * 60000          // the retry policy (#445) holds every step of the current prerequisite for this long: the mission cannot go on and ends, naming it

module.exports = function makeMissions(G, S, api, log, deps = {}) {
  const bot = S.bot, st = G.state
  const now = () => (deps.now ? deps.now() : api.now ? api.now() : Date.now())
  const note = (m) => { try { G.note(m) } catch { log('MISSION', m) } }
  const URGENT = new Set([...(deps.urgent || []), ...SURVIVAL, 'recover', 'move-home'])
  const file = api.statePath('autopilot-missions.json')
  const X = { ready: false, lastRevalidation: null, tripped: false, faults: 0, counters: { steered: 0, held: 0, denied: 0, allowed: 0, reserve: 0, interrupts: 0, paused: 0, resumed: 0, started: 0 } }
  let store = null, ledger = null, leg = null, lastTick = 0, lastSave = 0, lastIntCount = 0, flagAt = 0, flagVal = false
  const traceAt = {}

  // ---------------------------------------------------------------- opt-in
  // on: AUTOPILOT_MISSIONS=1|on, or the file brain/state/missions-on. off always wins: AUTOPILOT_MISSIONS=0|off, or the file brain/state/missions-off.
  X.enabled = () => {
    if (deps.enabled) return !!deps.enabled() && !X.tripped
    const t = now(); if (t - flagAt < 2000) return flagVal && !X.tripped
    flagAt = t
    const env = String(process.env.AUTOPILOT_MISSIONS || '').toLowerCase(), has = (f) => { try { return fs.existsSync(api.statePath(f)) } catch { return false } }
    let v = ['1', 'on', 'true'].includes(env) || has('missions-on')
    if (['0', 'off', 'false'].includes(env) || has('missions-off')) v = false
    flagVal = v
    return v && !X.tripped
  }
  X.optIn = (on) => {
    const f = api.statePath('missions-on'); flagAt = 0
    try { if (on) fs.writeFileSync(f, new Date(now()).toISOString()); else if (fs.existsSync(f)) fs.unlinkSync(f) } catch (e) { return false }
    return true
  }

  // ---------------------------------------------------------------- facts
  const worldId = () => {
    try {
      const explicit = typeof api.worldId === 'function' ? api.worldId() : api.worldId
      const world = require('../memory/world/identity').resolveWorld({ explicit, worldDir: api.worldDir })
      if (world) return world.id
      const h = bot.game && bot.game.hashedSeed
      return h == null ? null : Array.isArray(h) ? h.join(':') : String(h)
    } catch { return null }
  }
  X.worldId = worldId                                                 // the retry policy's checkpoint is tagged with the same world identity
  const homePos = () => (Array.isArray(st.home) ? st.home.map(Number) : null)
  const botName = () => bot.username || null
  const posArr = () => { const p = bot.entity && bot.entity.position; return p ? [Math.round(p.x * 10) / 10, Math.round(p.y * 10) / 10, Math.round(p.z * 10) / 10] : null }
  const dim = () => (bot.game && bot.game.dimension) || null
  const probe = {
    delivered: () => Mi.rootOf(list())?.trip?.delivered || 0,
    count: (n) => S.count(n),
    tier: (t) => S.toolTier(t),
    foodUnits: () => S.foodPoints() + S.rawFood() * 2,
    freeSlots: () => S.freeSlots(),
    homeDist: () => { const h = homePos(), p = bot.entity && bot.entity.position; return h && p ? Math.hypot(p.x - h[0], p.z - h[2]) : null },
  }
  const list = () => store.data.missions
  const tr = () => (bot._runInfo && bot._runInfo.trace) || null

  // ---------------------------------------------------------------- the checkpoint
  function save(force) {
    if (!store) return false
    const t = now(); if (!force && t - lastSave < 1000) return false
    lastSave = t
    let complete = true
    try { store.data.ledger = ledger.snapshot(); store.data.commit = G.commit && G.commit.snapshot ? G.commit.snapshot() : null } catch { complete = false }
    return store.save() && complete
  }
  const touch = (m) => { m.updated = now() }

  function init() {
    if (X.ready) return
    X.ready = true
    store = Mi.createStore({ file, now, bot: botName(), world: worldId(), home: homePos(), pid: deps.pid != null ? deps.pid : api.pid != null ? api.pid : process.pid, log: (t, m) => log(t, m) })
    ledger = createLedger({ now, ...(deps.ledger || {}) })
    const l = store.load()
    const before = store.data.missions
    if (!l.foreign) { ledger.restore(store.data.ledger); try { G.commit.restore && G.commit.restore(store.data.commit) } catch {} } else { store.data.ledger = null; store.data.commit = null; store.data.backoff = {}; store.data.history = [] }
    const res = Mi.revalidate(before, { now: now(), bot: botName(), world: worldId(), home: homePos(), pos: posArr(), dim: dim(), stepIds: new Set(G.steps.map(s => s.id)), deathAt: (st.death && st.death.t) || 0, probe })
    for (const d of res.report.discarded) { const m = before.find(x => x.id === d.id); if (m && m.ep) endEpisodeIf(m.ep, 'aborted', d.why) }
    for (const id of res.report.completed) { const m = before.find(x => x.id === id); if (m && m.ep) endEpisodeIf(m.ep, 'success', 'already true when resumed') }
    store.data.missions = res.missions
    store.data.history = store.data.history.concat(res.history).slice(-Mi.LIMITS.history)
    X.lastRevalidation = { at: now(), restart: !!l.restart, foreign: !!l.foreign, corrupt: !!l.corrupt, newer: !!l.newer, ...res.report }
    const root = Mi.rootOf(list())
    if (root) {
      if (l.restart) { root.spent.interrupts++; root.pausedBy = 'restart' }
      root.status = 'paused'; if (!root.pausedBy) root.pausedBy = 'reload'
      ensureEpisode(root); X.counters.resumed++
      note(`mission ${root.id} (${root.phase}) found in the checkpoint: ${l.restart ? 'restart' : 'reload'}; ${res.report.rewound.length ? res.report.rewound.map(r => r.why).join('; ') + '; ' : ''}it resumes when the picker next serves it`)
    }
    if (res.report.discarded.length || res.report.completed.length || l.corrupt || l.foreign) note(`mission checkpoint: discarded ${res.report.discarded.map(d => d.id + ' (' + d.why + ')').join(', ') || 'none'}${l.corrupt ? '; the file was unreadable and was set aside' : ''}`)
    if (store.dropped && store.dropped.length) note(`mission checkpoint: ${store.dropped.length} invalid record(s) dropped`)
    save(true)
  }
  X.init = init

  // ---------------------------------------------------------------- trace (brain/runlog, contracts #441/#458): an episode per mission, a chain per leg
  function endEpisodeIf(ep, status, why) { const t = tr(); try { if (t && t.currentEpisode() === ep) t.endEpisode({ status, why: Mi.cut(why, 150) }) } catch {} }
  function ensureEpisode(root) {
    const t = tr(); if (!t) return
    try {
      const cur = t.currentEpisode()
      if (root.ep && cur === root.ep) return
      if (cur) { root.ep = null; return }                                    // someone else's episode: not ours to replace
      root.ep = t.episode({ name: root.kind, goal: root.motivation }) || null
    } catch { root.ep = null }
  }
  function openLeg(root, leaf) {
    const t = tr(); if (!t || leg) return
    try {
      const cid = t.observe({ source: 'mission', facts: { mission: root.id, phase: root.phase, leaf: leaf ? leaf.kind : null, pos: posArr(), hp: bot.health } })
      if (cid && t.decide(cid, { by: 'mission', action: 'mission:' + root.kind, goal: root.title, planner: 'deterministic', why: Mi.cut(root.motivation, 120) })) leg = cid
    } catch { leg = null }
  }
  function closeLeg(root, reason, why) {
    const t = tr(); if (!t || !leg) { leg = null; return }
    try { t.interrupt(leg, { reason, by: 'mission', action: 'mission:' + root.kind, resumable: true, why: Mi.cut(why, 150) }) } catch {}
    leg = null
  }
  function traceHold(root, leaf, first, chosen, rule, why) {
    const t = tr(); if (!t) return
    const k = first.id + '|' + rule, at = now(); if (at - (traceAt[k] || 0) < TRACE_EVERY) return
    traceAt[k] = at
    try {
      if (!leg) openLeg(root, leaf)
      if (!leg) return
      t.alternatives(leg, { goal: { goal: Mi.cut(root.title, 70), kind: root.phase, by: 'mission', budget: { ms: root.budget.ms, runs: root.budget.runs } },
        candidates: [{ id: 'c1', action: first.id, src: 'picker' }, { id: 'c2', action: chosen.id, src: 'mission' }],
        exclusions: [{ cand: 'c1', rule, why: Mi.cut(why, 150) }], selection: { chosen: 'c2', basis: 'mission-' + rule } })
    } catch { /* an observer */ }
  }

  // ---------------------------------------------------------------- lifecycle
  const descendants = (root) => { const out = [], q = [root.id]; while (q.length) { const id = q.shift(); for (const c of Mi.childrenOf(list(), id)) { out.push(c); q.push(c.id) } } return out }
  const treeOf = (root) => [root, ...descendants(root)]
  // what "closer" means for a mission: the root measures its work (the iron in the bag) until that is latched, then the whole predicate (home included).
  // The whole predicate during the work would read as going backwards every time the bot walks away from the bed.
  const progressPred = (m, root) => (m === root && m.workDone && !m.latched ? m.workDone : m.done)

  // the mission ends: its tree leaves the list for the history, the episode closes, the picker is the plain one again
  function finish(root, status, why, o = {}) {
    if (!root || !store) return
    const t = now(), tree = treeOf(root), done = status === 'done'
    const evidence = { ms: root.spent.ms, runs: root.spent.runs, interrupts: root.spent.interrupts, displaced: root.spent.displaced, held: root.spent.held }
    try { const e = Mi.evalPred(root.workDone || root.done, probe).value; if (Number.isFinite(e)) evidence.value = Math.round(e) } catch {}
    for (const m of tree) { m.status = m === root ? status : (done ? 'done' : 'abandoned'); m.why = Mi.cut(why, 150); m.updated = t }
    store.data.history.push({ id: root.id, kind: root.kind, status, why: Mi.cut(why, 80), at: t, ...evidence })
    store.data.history = store.data.history.slice(-Mi.LIMITS.history)
    const ids = new Set(tree.map(m => m.id)); store.data.missions = list().filter(m => !ids.has(m.id))
    if (!done && o.backoff !== false) store.data.backoff[root.kind] = t + Mi.LIMITS.backoffMs
    const tt = tr()
    if (tt) {
      try {
        if (leg) tt.outcome(leg, { status: done ? 'success' : 'failure', verified: done ? 'checked' : 'self', ms: root.spent.ms, evidence: done ? { runs: evidence.runs, value: evidence.value } : undefined, why: Mi.cut(why, 150), action: 'mission:' + root.kind })
        if (root.ep) endEpisodeIf(root.ep, done ? 'success' : status === 'failed' ? 'failure' : 'aborted', why)
      } catch {}
    }
    leg = null
    note(`mission ${root.id} ${status}: ${why}${done ? '' : '; the plain picker is back and the kind rests ' + (o.backoff === false ? '0' : '30') + ' min'}`)
    save(true)
  }

  X.begin = (kind, opts = {}) => {
    init()
    const tp = Mi.TEMPLATES[kind]
    if (!tp) return { ok: false, why: 'unknown mission kind' }
    if (store.readonly) return { ok: false, why: 'the checkpoint is from newer code (read-only)' }
    if (Mi.rootOf(list())) return { ok: false, why: 'a mission is already active' }
    const until = store.data.backoff[kind]; if (until && until > now() && !opts.force) return { ok: false, why: `${kind} rests for ${Math.ceil((until - now()) / 60000)} more min` }
    const t = now(), id = `${kind}-${t.toString(36)}`.slice(0, 40)
    const made = tp({ id, now: t, bot: botName(), world: worldId(), home: homePos() }, opts)
    // the caller may tighten (or loosen, within normalize's clamps) the root's budget and wall-clock deadline
    if (opts.budget && typeof opts.budget === 'object') made[0].budget = { ...made[0].budget, ...opts.budget }
    if (Number.isFinite(opts.wallMs)) made[0].deadline = t + opts.wallMs
    if (G.ironRoute && kind === 'iron-expedition') {
      const root = made[0]
      root.done = { k: 'delivered', gte: root.workDone.gte }
      root.workDone = null
      root.steps.push('iron-smelt')
      root.trip = require('./expedition').create(t)
      if (!opts.motivation) root.motivation = 'bring home and smelt ' + root.done.gte + ' newly mined iron'
    }
    const ok = []
    for (const m of made) { const n = Mi.normalize(m, t); if (!n.mission) return { ok: false, why: 'template produced an invalid record: ' + n.why }; ok.push(n.mission) }
    store.data.missions = list().concat(ok)
    const root = ok[0]; ensureEpisode(root)
    const prepared = root.trip && X.recordShipment(root.trip, 'prepare', 'checking mining supplies')
    X.counters.started++
    note(`mission ${root.id} begins: ${root.motivation}`)
    // Only the runtime counter and log changed since prepare. Retry a failed
    // or incomplete checkpoint immediately, and save non-shipment starts once.
    if (!prepared) save(true)
    return { ok: true, id: root.id }
  }
  // the way back to the plain picker by hand (or by a chat command): ends the mission without a rest period
  X.abort = (why = 'reverted by hand') => { init(); const root = Mi.rootOf(list()); if (!root) return false; finish(root, 'abandoned', why, { backoff: false }); return true }
  X.dispose = () => { try { bot.removeListener('death', onDeath) } catch {} }
  X.fault = (e) => { X.faults++; log('MISSION_ERR', (e && (e.stack || e.message)) || String(e)); if (X.faults >= MAX_FAULTS && !X.tripped) { X.tripped = true; note(`missions switched off for this session after ${X.faults} errors; the plain picker runs and the checkpoint is left as it is`) } }

  X.shipment = () => X.ready && store && X.enabled() ? Mi.rootOf(list())?.trip : null
  X.recordShipment = (trip, stage, why) => {
    const root = Mi.rootOf(list())
    if (!root || root.trip !== trip) return
    const at = now()
    note(`iron ${root.id} at ${at} ${trip.stage} -> ${stage} (+${at - trip.at}ms) ${why} at ${posArr()}`)
    trip.at = at; trip.stage = stage
    touch(root); return save(true)
  }

  function autoStart(first) {
    const kinds = deps.autoStart || ['iron-expedition']
    if (!first || first.id !== 'iron' || !kinds.includes('iron-expedition') || store.readonly) return null
    const last = store.data.history.filter(h => h.kind === 'iron-expedition' && h.status === 'done').pop()
    if (last && now() - last.at < START_GAP) return null
    const r = X.begin('iron-expedition'); return r.ok ? Mi.rootOf(list()) : null
  }

  function budgetExceeded(root, t) {
    if (root.deadline != null && t >= root.deadline) return 'deadline passed'
    if (root.budget.ms && root.spent.ms >= root.budget.ms) return 'time budget used up'
    if (root.budget.runs && root.spent.runs >= root.budget.runs) return 'run budget used up'
    if (root.budget.interrupts && root.spent.interrupts > root.budget.interrupts) return 'too many interruptions'
    return null
  }

  // ---------------------------------------------------------------- pausing and resuming
  function pause(root, reason, by, count, traceReason) {
    if (root.status !== 'active') return
    root.status = 'paused'; root.pausedBy = reason; touch(root); X.counters.paused++
    const t = now()
    if (count && t - lastIntCount > 60000) { lastIntCount = t; root.spent.interrupts++; X.counters.interrupts++ }
    root.resume = { step: (G.steps.some(s => s.id === G.lastStep) ? G.lastStep : root.steps[0]), phase: root.phase, pos: posArr(), dim: dim(), at: t }
    closeLeg(root, traceReason || 'preempt', `${reason}${by ? ': ' + by : ''}`)
    save(true)
  }
  function activate(root, leaf) {
    if (root.status === 'active') return
    root.status = 'active'; root.pausedBy = null; touch(root)
    openLeg(root, leaf); save(true)
  }

  // ---------------------------------------------------------------- the picker hook
  // first: what the plain picker chose (a step, or null). h: { pick(opts), eligible(step), info() }.  -> the step to run, or null
  X.steer = (first, h) => {
    init()
    const t = now(), dt = lastTick ? Math.min(t - lastTick, 120000) : 0; lastTick = t
    let root = Mi.rootOf(list())
    if (!root) { root = autoStart(first); if (!root) return first }
    if (root.status === 'active') root.spent.ms += dt
    X.counters.steered++
    const bad = budgetExceeded(root, t); if (bad) { finish(root, 'abandoned', bad); return first }
    let res = Mi.resolve(list(), probe)
    if (res.failed) { finish(root, 'abandoned', `prerequisite "${res.failed.title}" is impossible: ${res.failed.why || 'gave up'}`); return first }
    if (res.rootEval.met) { finish(root, 'done', 'completion predicate holds: ' + (root.motivation || root.title)); return first }
    if (root.workDone && !root.latched && Mi.evalPred(root.workDone, probe).met) { root.latched = true; res = Mi.resolve(list(), probe) }
    const cargo = root.trip && root.trip.cargo > 0
    const phase = cargo ? 'return' : Mi.phaseOf(res)
    if (phase !== root.phase) { note(`mission ${root.id}: ${root.phase} -> ${phase}`); root.phase = phase; touch(root); save(true) }
    const leaf = cargo ? root : res.leaf || root
    if (!leaf.progress) leaf.progress = { best: Mi.evalPred(progressPred(leaf, root), probe).value, at: t }            // the baseline: the first run that finds nothing already counts as one
    // what counts as the mission's own: the root's step, its allies, and the steps of prerequisites that are unmet right now. A prerequisite that holds
    // (the bag has room, the torches are made) has no claim on its steps any more: storage and lighting are then incidental like any other upkeep.
    const restockWood = root.trip && leaf === root && G.ironRoute?.needsWood?.()
    const shipmentStep = restockWood ? 'wood-stock' : cargo && (root.trip.stage === 'deliver' ? 'iron-smelt' : 'iron')
    const retEx = cargo ? new Set(root.steps.filter(s => s !== shipmentStep)) : phase === 'return' ? new Set(root.steps) : null           // on the way home with the iron the iron step stays out of every pick below
    const treeSteps = new Set([...root.allies, ...(retEx ? [] : root.steps)]); for (const m of treeOf(root)) if (m !== root && !res.pred(m).met) for (const s of m.steps) treeSteps.add(s)
    const leafSteps = restockWood || cargo ? [shipmentStep] : phase === 'return' ? [] : root.trip && leaf === root ? ['iron'] : leaf.steps
    const id = (s) => (s ? s.id : null)

    // on the way home with the iron the iron step is excluded; the plain picker (with the shaft climb and the idle walk home) does the rest
    let pick = first
    if (retEx && first && retEx.has(first.id)) pick = h.pick({ exclude: retEx })
    const jumped = pick && G.briefJump === pick.id
    const info = h.info()
    const serving = G.steps.find(s => leafSteps.includes(s.id) && h.eligible(s)) || null
    // the retry policy (#445) holds every step of the current goal because nothing it depends on has changed: nothing here is worth a run. The mission is not charged for
    // the wait as failed runs (none happens); it ends, naming the held step and why, once the hold has lasted STALL_MS, and the plain picker plays on.
    if (stalled(root, leaf, leafSteps, serving, t)) return first

    // 1. survival and free time are never held, bent or counted against the mission (except as an interruption it will resume from)
    if (pick && URGENT.has(pick.id)) { pause(root, 'survival', pick.id, true); return pick }
    if (pick && (pick.id === 'whimsy' || jumped)) { pause(root, 'free-time', pick.id, false); return pick }
    // 2. the agreed sleep: night and dawn belong to home, and nothing of the expedition's own is allowed to run then anyway
    if ((info.night || info.dawn) && !serving) { pause(root, 'sleep', pick && pick.id, false); return pick }
    if (root.trip && serving && (cargo || (leaf === root && (restockWood || ['descend', 'extract'].includes(root.trip.stage)) && !info.dawn && !info.night))) {
      activate(root, leaf)
      return serving
    }
    // 3. the mission's own work, or its allies, as picked
    if (pick && (leafSteps.includes(pick.id) || treeSteps.has(pick.id))) { activate(root, leaf); return pick }
    // the retry policy's distinct approach for one of the mission's own held steps (a walk somewhere new) is the mission's work too; for any other held step it is incidental
    if (pick && pick.id === 'retry-explore' && pick.for && (leafSteps.includes(pick.for) || treeSteps.has(pick.for))) { activate(root, leaf); return pick }
    if (!pick && serving) { activate(root, leaf); return serving }
    if (!pick) { const home = retEx && !cargo && homeStep(); if (home) { activate(root, leaf); return home } return maybeHold(root, leaf, leafSteps, t) || null }
    // A successful branch cools for one second. Recheck after that gap
    // before spending an incidental turn that can take minutes away from the shaft.
    if (root.trip?.stage === 'extract' && leaf === root && G.lastStep === 'iron' &&
        G.fails.iron === 0 && G.cool.iron - t <= 1000) {
      const hold = maybeHold(root, leaf, leafSteps, t)
      if (hold) return hold
    }
    // 4. an incidental step has won the pick: it gets its turn, or the mission goes on
    const reserve = reserveHit(root, leaf, pick.id)
    const verdict = reserve ? { ok: false, rule: 'reserve', why: reserve } : ledger.consider(pick.id)
    if (verdict.ok) {
      ledger.record(pick.id); root.spent.displaced++; X.counters.allowed++
      pause(root, 'displaced', pick.id, false)
      note(`mission ${root.id}: ${pick.id} takes a turn off the ${root.phase} (${ledger.turns.length} this hour)`)
      return pick
    }
    X.counters.denied++; if (verdict.rule === 'reserve') X.counters.reserve++; root.spent.held++
    if (serving) { activate(root, leaf); traceHold(root, leaf, pick, serving, verdict.rule, verdict.why || `${pick.id} already had its turn`); return serving }
    const home = retEx && !cargo && homeStep()
    if (home) { activate(root, leaf); traceHold(root, leaf, pick, home, verdict.rule, verdict.why || `${pick.id} already had its turn`); return home }
    const hold = maybeHold(root, leaf, leafSteps, t)
    if (hold) { traceHold(root, leaf, pick, hold, verdict.rule, verdict.why || `${pick.id} already had its turn`); return hold }
    // the mission's step is not ready and not about to be: let the rest of the list go, without the steps that were refused
    const excl = new Set([pick.id, ...(retEx || [])])
    for (let i = 0; i < 6; i++) {
      const p = h.pick({ exclude: excl }), j = p && G.briefJump === p.id
      if (!p) return null                                              // (a home walk, when it applies, was already offered above)
      if (URGENT.has(p.id) || p.id === 'whimsy' || j || leafSteps.includes(p.id) || treeSteps.has(p.id)) return p
      const rs = reserveHit(root, leaf, p.id), v = rs ? { ok: false } : ledger.consider(p.id)
      if (v.ok) { ledger.record(p.id); root.spent.displaced++; X.counters.allowed++; pause(root, 'displaced', p.id, false); return p }
      excl.add(p.id)
    }
    return null
  }

  let stall = null
  function stalled(root, leaf, leafSteps, serving, t) {
    const R = G.retry
    if (!R || !R.holds || !leafSteps.length || serving) { stall = null; return false }
    const hold = leafSteps.map(id => R.holds(id))
    if (!hold.every(Boolean)) { stall = null; return false }
    if (!stall || stall.leaf !== leaf.id) stall = { leaf: leaf.id, since: t }
    if (t - stall.since < STALL_MS) return false
    const why = `its step ${leafSteps[0]} is held: ${Mi.cut(hold[0].reason, 100)}`
    stall = null
    if (leaf === root) finish(root, 'failed', `impossible for now: ${why}`)
    else { leaf.status = 'failed'; leaf.why = Mi.cut(why, 150); finish(root, 'abandoned', `prerequisite "${leaf.title}" is impossible: ${why}`) }
    return true
  }

  // the way home with the iron: when nothing else is the mission's and the incidental steps have had their turns, walk home (up the shaft first) instead of
  // leaving it to the idle fallback, which lights ground wherever the bot stands. Not charged to a prerequisite; charged to the root (fails, no progress).
  function homeStep() {
    const h = homePos(), d = probe.homeDist()
    if (!h || d == null || d <= 20) return null
    return { id: 'mission-home', synthetic: true, need: () => true, budget: 130000, run: async () => {
      try { if (deps.M && deps.M.goSurface && !S.skyVisible() && bot.entity && bot.entity.position.y < h[1] - 10) await deps.M.goSurface() } catch (e) { if (S.isAbort(e)) throw e }
      const r = await S.goto(new S.goals.GoalNear(h[0], h[1], h[2], 3), { dig: false, ms: 90000 })
      return !!(r && r.ok)
    } }
  }

  // a step that would take the bag below the reserve while the mission works (only at the root, in the work phase)
  function reserveHit(root, leaf, stepId) {
    if (leaf !== root || root.phase !== 'work') return null
    const c = Mi.CONSUMES[stepId]; if (!c) return null
    const items = c.includes('*') ? Object.keys(root.reserve) : c.filter(i => root.reserve[i] != null)
    for (const it of items) { const have = Number(S.count(it)) || 0; if (have <= root.reserve[it]) return `${stepId} would spend the reserved ${it} (${have} in the bag, ${root.reserve[it]} kept)` }
    return null
  }
  // the mission's own step is cooling down for a few seconds: wait here (it is how the iron round trips stopped shuttling to the lights)
  function maybeHold(root, leaf, leafSteps, t) {
    let rem = Infinity
    for (const sid of leafSteps) { const r = (G.cool[sid] || 0) - t; if (r > 0 && r < rem) rem = r }
    if (!Number.isFinite(rem) || rem > HOLD_MAX) return null
    const ms = Math.min(HOLD_MAX, rem + 300)
    X.counters.held++
    activate(root, leaf)
    return { id: 'mission-hold', synthetic: true, need: () => true, budget: ms + 15000, run: async () => { await S.wait(ms); return true } }
  }

  // ---------------------------------------------------------------- the step ended (goals.js stepEnd): charge it, check progress, checkpoint
  X.stepEnded = (stepId, out) => {
    if (!X.ready || !store || stepId === 'mission-hold') return
    const root = Mi.rootOf(list()); if (!root) return
    const t = now()
    const res = Mi.resolve(list(), probe)
    const tree = treeOf(root)
    const c = stepId === 'mission-home' ? root : (res && res.leaf && res.leaf.steps.includes(stepId) && res.leaf) || tree.find(m => m.steps.includes(stepId)) || null
    if (!c) return
    root.resume = { step: stepId, phase: root.phase, pos: posArr(), dim: dim(), at: t }
    if (out === 'aborted') { touch(root); save(true); return }               // preempted or kicked: an interruption, not a failure
    root.spent.runs++
    const ok = out === 'ok' || out === 'explore'
    if (ok) c.spent.fails = 0; else if (out !== 'parked') { c.spent.fails++; c.spent.failsTotal++ }
    // progress: the predicate holds now, or it is closer than it has been. A prerequisite that was met by this very run is not a run "without progress"
    const e = Mi.evalPred(progressPred(c, root), probe)
    // Pickup and return are measurable progress toward the next ingot. A
    // repeatedly failed climb cannot increase this high-water mark.
    const v = e.value + (c.trip?.stage === 'deliver' ? 0.75 : c.trip?.stage === 'return' ? 0.5 : c.trip?.stage === 'extract' ? 0.25 : 0)
    if (e.met || !c.progress || v > c.progress.best) { c.progress = { best: Math.max(v, c.progress ? c.progress.best : v), at: t }; c.spent.noProgress = 0 } else c.spent.noProgress++
    touch(c); touch(root)
    let why = null
    if (c.spent.fails >= c.budget.fails) why = `${c.spent.fails} failures in a row`
    else if (c.spent.noProgress >= c.budget.noProgress) why = `${c.spent.noProgress} runs without progress`
    if (why) {
      c.status = 'failed'; c.why = Mi.cut(why, 150)
      if (c === root) finish(root, 'failed', `impossible for now: ${why}`)
      else finish(root, 'abandoned', `prerequisite "${c.title}" is impossible: ${why}`)
      return
    }
    // recordShipment saves the stage before this step is charged. Persist the
    // matching run and progress too, so a restart cannot refund the work.
    const shipmentRun = c.trip && (stepId === 'iron' || stepId === 'iron-smelt')
    if (shipmentRun || t - lastSave > SAVE_EVERY || !ok) save(true)
  }

  // death: the items are gone and the resume point is stale; survival comes first, so a second death on one mission ends it
  const onDeath = () => {
    try {
      if (!X.ready || !store) return
      const root = Mi.rootOf(list()); if (!root) return
      if (root.trip) {
        root.trip.cargo = 0
        X.recordShipment(root.trip, 'prepare', 'death invalidated the shipment')
      }
      root.spent.deaths++; root.resume = null; touch(root)
      if (root.status === 'active') { root.status = 'paused'; root.pausedBy = 'death'; closeLeg(root, 'death', 'the bot died') } else root.pausedBy = 'death'
      if (root.spent.deaths >= Mi.LIMITS.maxDeaths) finish(root, 'abandoned', 'died on this mission'); else save(true)
    } catch (e) { X.fault(e) }
  }
  bot.on('death', onDeath)

  X.status = () => {
    const root = X.ready && store ? Mi.rootOf(list()) : null
    return {
      enabled: X.enabled(), ready: X.ready, tripped: X.tripped, readonly: !!(store && store.readonly), file,
      active: root ? { ...(root.trip ? { trip: { ...root.trip } } : {}), id: root.id, kind: root.kind, status: root.status, phase: root.phase, pausedBy: root.pausedBy, motivation: root.motivation, deadline: root.deadline, spent: { ...root.spent }, budget: { ...root.budget }, resume: root.resume, ep: root.ep, children: Mi.childrenOf(list(), root.id).map(c => ({ id: c.id, status: c.status, steps: c.steps })) } : null,
      history: store ? store.data.history.slice(-5) : [], backoff: store ? { ...store.data.backoff } : {}, ledger: ledger ? { ...ledger.stats } : null,
      counters: { ...X.counters }, revalidation: X.lastRevalidation,
    }
  }
  X._store = () => store
  return X
}
