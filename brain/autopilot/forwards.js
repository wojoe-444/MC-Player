// brain/autopilot/forwards.js: the runtime of the forward model (issue #455, roadmap #439 R3). forward.js is the pure core, docs/FORWARD-MODEL.md the long version.
//
// What it does for pursue.js (the step that pursues long goals by recipe tree), when pursue is about to get an ore for a goal:
//   consider(...)   reads what the other modules KNOW (S.learn estimates, the travel network's verified routes, the world memory's remembered mines, chests and hazards, the bag and the
//                   clock), asks forward.js to compare retrieving / revisiting / starting a branch / deferring, and returns the decision plus a handle to settle it afterwards;
//   settle(...)     the caller measured what really came in (a bag count before and after) and how long it took: the forecast is compared with it and kept (forwardledger.js);
//   the trace       one alternatives record per decision (candidates, exclusions with their rules, forecasts, the selection), brain/runlog (#441, #458).
// Modes: off (default: nothing is read, written or changed), shadow (decides and records what it WOULD do; pursue.js still runs its own path), on (pursue.js follows a decision that
// differs from the default). AUTOPILOT_FORWARD=off|shadow|on (or 1), the files brain/state/forward-on / forward-shadow; `off` always wins (AUTOPILOT_FORWARD=0|off, file forward-off).
// Takes effect within two seconds, no restart. Fail open: an error returns null (pursue runs its own path); three in a row switch the layer off for the session.
// It never moves the bot, never grants a permission, never touches a chest and never digs: pursue.js does the work, with the same skills and the same preflights as before.
'use strict'
const fs = require('fs')
const path = require('path')
const F = require('./forward')
const { createLedger } = require('./forwardledger')
const { subjectOf, bucket } = require('../skilllearn/adapt')

const MAX_FAULTS = 3
const SAFE_END = 11500                 // the travel network's rule: walking is safe about ticks 0 to 11,500 (brain/nav/travel/plan.js)
const STEP_BUDGET_MS = 600000          // pursue's own step budget
const COOL_EMPTY_MS = 30 * 60000       // a site that gave nothing is not offered again for this long unless it is seen again
const COOL_WALK_MS = 15 * 60000
const MAX_ROUTES = 5                   // verified-route lookups per decision
const ROUTE_STATUS = new Set(['available', 'stale', 'unloaded'])

module.exports = function makeForward(G, S, M, api, log, deps = {}) {
  const bot = S.bot
  const now = () => (deps.now ? deps.now() : api.now ? api.now() : Date.now())
  const note = (m) => { try { G.note(m) } catch { log('FORWARD', m) } }
  const X = { tripped: false, faults: 0, ready: false, stats: { considered: 0, shadow: 0, kept: 0, changed: 0, deferred: 0, executed: 0, settled: 0, faults: 0 }, last: null }
  let override = null, flagAt = -1e12, flagVal = 'off', ledger = null, lastSave = 0, ident = null

  // ---------------------------------------------------------------- the switch
  X.mode = () => {
    if (X.tripped) return 'off'
    if (override) return override
    if (deps.mode) return deps.mode()
    const t = now(); if (t - flagAt < 2000) return flagVal
    flagAt = t
    const env = String(process.env.AUTOPILOT_FORWARD || '').toLowerCase()
    const has = (f) => { try { return fs.existsSync(api.statePath(f)) } catch { return false } }
    let v = ['1', 'on', 'true'].includes(env) || has('forward-on') ? 'on' : (env === 'shadow' || has('forward-shadow')) ? 'shadow' : 'off'
    if (['0', 'off', 'false'].includes(env) || has('forward-off')) v = 'off'
    flagVal = v
    return v
  }
  X.setMode = (m) => { override = m === 'on' || m === 'shadow' || m === 'off' ? m : null; flagAt = -1e12; return X.mode() }
  X.fault = (e) => { X.stats.faults++; if (++X.faults >= MAX_FAULTS) { X.tripped = true; note('forward model: three errors in a row, switched off for this session (' + (e && e.message) + ')') } else log('FORWARD', 'error: ' + (e && e.message)) }

  // ---------------------------------------------------------------- the ledger and its file (identity-locked: one world, one player)
  function identity() {
    if (ident) return ident
    try {
      const I = require('../memory/world/identity')
      const explicit = typeof api.worldId === 'function' ? api.worldId() : api.worldId
      const world = I.resolveWorld({ explicit, worldDir: api.worldDir })
      const profile = (() => { try { return api.profile && api.profile.get() } catch { return null } })()
      const player = I.resolvePlayer({ profileName: profile && profile.name, bot })
      ident = { world: world ? world.id : null, player: player || null }
    } catch { ident = { world: null, player: null } }
    return ident
  }
  const file = () => { try { return api.statePath('autopilot-forward.json') } catch { return null } }
  function open() {
    if (ledger) return ledger
    let data = null
    const id = identity(), f = file()
    if (f && id.world && id.player) {
      try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); if (j && j.world === id.world && j.player === id.player && j.v === 1) data = j.ledger } catch { /* none yet, or torn: start empty */ }
    }
    ledger = createLedger({ now, data })
    X.ready = true
    return ledger
  }
  function save(force) {
    const id = identity(), f = file()
    if (!ledger || !f || !id.world || !id.player) return false      // no identity: memory only, nothing is ever filed under a shared bucket
    if (!force && now() - lastSave < 5000) return false
    lastSave = now()
    try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f + '.tmp', JSON.stringify({ v: 1, world: id.world, player: id.player, savedAt: now(), ledger: ledger.toJSON() })); fs.renameSync(f + '.tmp', f); return true } catch (e) { log('FORWARD', 'save failed: ' + e.message); return false }
  }
  X.ledger = () => open()
  X.save = () => save(true)
  X.status = () => ({ mode: X.mode(), tripped: X.tripped, ...X.stats, ledger: ledger ? ledger.summary() : null, last: X.last })

  // ---------------------------------------------------------------- facts: what the other modules know (read only)
  const worldMem = () => deps.world !== undefined ? deps.world : (() => { try { return bot._memory && bot._memory.world ? bot._memory.world : null } catch { return null } })()
  const learn = () => (deps.learn !== undefined ? deps.learn : S.learn)
  const travelNet = () => (deps.travel !== undefined ? deps.travel : (api.nav && api.nav.travel) || null)
  const xyz = (p) => ({ x: p.x, y: p.y, z: p.z })
  const keyOf = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
  const isPrivate = (p) => { try { const e = S.contract && S.contract.env; return e && typeof e.isPrivate === 'function' ? !!e.isPrivate(p) : null } catch { return null } }
  const noDig = (p) => { try { return !!(S.noDigAt && S.noDigAt(p)) } catch { return true } }

  // A walk is asynchronous. Ownership, the private list and open stock may have changed.
  X.canFetch = (pos, item, count) => {
    try {
      if (X.mode() !== 'on' || isPrivate(pos) !== false) return false
      const sites = worldMem().stock({ item, from: xyz(bot.entity.position), max: 6 }).sites
      return sites.some(s => keyOf(s.pos) === keyOf(pos) && s.own === 'self' &&
        s.access?.mode === 'free' && s.status === 'available' && s.count >= count)
    } catch { return false }
  }

  function buildFacts({ goal, item, need, src }) {
    const here = xyz(bot.entity.position), t = now()
    const st = G.state || {}, home = Array.isArray(st.home) ? { x: st.home[0], y: st.home[1], z: st.home[2] } : null
    const w = worldMem(), L = learn(), tv = travelNet(), lg = open()
    const est = L && typeof L.estimate === 'function' ? (q) => L.estimate(q) : null
    const subject = subjectOf('gather', { what: src.ore })
    const tod = bot.time && Number.isFinite(bot.time.timeOfDay) ? bot.time.timeOfDay : null
    // time left: what is left of pursue's own step budget (G.step sets S.stepDeadline); on the surface also the daylight (the travel network's rule), underground the sun does not matter
    let deadlineMs = S.stepDeadline > 0 ? Math.max(0, Math.min(STEP_BUDGET_MS, S.stepDeadline - Date.now())) : STEP_BUDGET_MS
    if (tod != null && here.y > 56) deadlineMs = Math.min(deadlineMs, Math.max(0, (SAFE_END - tod) * 50))
    const route = (a, b) => {
      if (!tv || typeof tv.route !== 'function') return null
      try { const r = tv.route(b, { from: a }); return r && r.ok && r.legs && r.legs.length ? { ticks: r.totals.ticks, worst: r.totals.worst, reliability: r.totals.reliability } : null } catch { return null }
    }
    let routes = 0
    const hazardAt = (p) => { try { const hs = w && w.hazardsNear ? w.hazardsNear(p, 6) : []; const h = (hs || []).find(x => F.HAZARD_KIND.test(String(x.kind || ''))); return h ? String(h.kind) : null } catch { return null } }
    const common = (s, kind) => {
      const pos = xyz(s.pos), k = keyOf(pos), cool = lg.coolOf(`${kind}:${k}`)
      const out = { key: k, kind, probes: lg.visits(k), pos, status: s.status, conf: s.conf, ageMs: s.ageMs, lastSeenAt: s.lastSeenAt, access: s.access || null, travel: s.travel || null, hazard: hazardAt(pos), coolUntil: cool ? cool.until : undefined, coolWhy: cool ? cool.why : undefined, failedAt: cool ? cool.at : undefined }
      if (routes < MAX_ROUTES && ROUTE_STATUS.has(s.status)) { routes++; out.route = route(here, pos); if (home) { const b = route(pos, home); out.back = { route: b, travel: w && w.travelCost ? w.travelCost(pos, home) : null } } }
      else if (home && w && w.travelCost && ROUTE_STATUS.has(s.status)) out.back = { route: null, travel: w.travelCost(pos, home) }
      // the policy the skills enforce, applied before anything is priced: a private chest, a no-dig place
      if (kind === 'stock') { const pr = isPrivate(pos); if (pr === true) out.access = { mode: 'forbidden', reason: 'private-chest' }; else if ((s.own !== 'self' || pr === null || !out.access) && (!out.access || out.access.mode === 'free')) out.access = { mode: 'ask', reason: 'owner-unknown' } }
      if (kind === 'mine' && noDig(pos)) out.access = { mode: 'forbidden', reason: 'no-dig' }
      return out
    }
    let sites = [], stocks = []
    if (w) {
      try { sites = (w.recall({ resource: item, from: here, max: 8 }).sites || []).map(s => ({ ...common(s, 'mine'), observed: s.quantity ? s.quantity.observed : 1 })) } catch (e) { log('FORWARD', 'recall: ' + e.message) }
      try { stocks = (w.stock({ item, from: here, max: 6 }).sites || []).map(s => ({ ...common(s, 'stock'), count: s.count })) } catch (e) { log('FORWARD', 'stock: ' + e.message) }
    }
    // pursue's tunnel starts at the ore's depth: the way down and back up is the only overhead the default has (a shaft ride or stairs, priced by what the learner knows of walking)
    const depth = Math.max(0, Math.floor(here.y) - src.y)
    const ride = depth > 6 && est ? est({ skill: 'goto', subject: 'any', terrain: 'unknown', richness: 'unknown', units: depth }) : null
    const branch = { available: true, overheadMs: ride ? ride.expectedMs : 0, returnMs: ride ? ride.expectedMs : 0, torches: 8, y: src.y }
    // mark the facts by kind the way forward.js reads them: mines are `sites` (revisit), chests are `stocks` (retrieve)
    return {
      now: t, goal, item, need, subject, here, home, deadlineMs, branch, bias: { branch: lg.bias('branch') },
      reserve: { food: S.foodPoints ? S.foodPoints() : null, torches: S.count ? S.count('torch') : null, freeSlots: S.freeSlots ? S.freeSlots() : null },
      sites, stocks
    }
  }

  // ---------------------------------------------------------------- trace (brain/runlog, #441/#458): candidates, exclusions with their rules, forecasts, the selection
  const tr = () => (bot._runInfo && bot._runInfo.trace) || null
  const cand = (n) => `c${n}`
  function traceDecision(facts, d, mode) {
    const t = tr(); if (!t || !t.enabled || !t.enabled()) return null
    try {
      const cid = t.observe({ source: 'forward', facts: { goal: facts.goal, item: facts.item, need: facts.need, sites: facts.sites.length, stocks: facts.stocks.length, deadlineMin: Math.round(facts.deadlineMs / 6000) / 10, mode } })
      if (!cid || !t.decide(cid, { by: 'forward', action: 'forward:' + (d.choice ? d.choice.kind : 'defer'), goal: String(facts.goal).slice(0, 80), planner: 'deterministic', why: d.why.slice(0, 160) })) return null
      const ids = new Map(); let n = 0
      const idOf = (id) => { if (!ids.has(id)) ids.set(id, cand(++n)); return ids.get(id) }
      const candidates = [], exclusions = [], forecasts = []
      // the recorder keeps eight candidates per decision: the four best-ranked and four removed ones (with the rule that removed them)
      for (const r of d.ranked.slice(0, 4)) { candidates.push({ id: idOf(r.id), action: r.id.slice(0, 60), src: 'forward' }); forecasts.push({ cand: idOf(r.id), p: Math.max(0, Math.min(1, r.p)), cost: { min: r.min, minHigh: r.minHigh }, gain: { units: r.units, unitsLow: r.unitsLow, score: r.score }, basis: 'learned' }) }
      for (const e of d.eliminated.slice(0, 4)) { candidates.push({ id: idOf(e.id), action: e.id.slice(0, 60), src: 'forward' }); exclusions.push({ cand: idOf(e.id), rule: e.reasons[0].split(/[ :(]/)[0].slice(0, 40) || e.stage, why: `${e.stage}: ${e.reasons.join('; ')}`.slice(0, 160) }) }
      t.alternatives(cid, { goal: { goal: String(facts.goal).slice(0, 70), kind: 'raw-material', by: 'forward', budget: { ms: Math.round(facts.deadlineMs) } }, candidates, exclusions, forecasts, selection: { chosen: idOf(d.choice ? d.choice.id : (d.ranked[0] ? d.ranked[0].id : 'defer')), basis: `${mode}-${d.advice}`.slice(0, 40) } })
      return cid
    } catch { return null }
  }

  // ---------------------------------------------------------------- consider: the one call pursue.js makes
  /**
   * @param {{goal:string, item:string, need:number, src:Object}} a
   * @returns {null | { mode, decision, act:boolean, kind:string, site:Object|null, settle(o):Object|null, abandon(why):void }}
   */
  X.consider = (a) => {
    const mode = X.mode()
    if (mode === 'off') return null
    try {
      const lg = open(), t0 = now()
      const facts = buildFacts(a)
      const L = learn()
      const d = F.decide(facts, { estimate: L && L.estimate ? (q) => L.estimate(q) : null, permits: deps.permits || null, hop: deps.hop || ((p, q) => { const w = worldMem(); return w && w.travelCost ? w.travelCost(p, q) : null }) }, deps.cfg)
      X.stats.considered++
      const act = mode === 'on' && d.changed
      const trace = traceDecision(facts, d, mode)
      const step = d.advice === 'change' || d.advice === 'default-unfit' ? d.next : null
      // the forecast that will be compared with an outcome is the path that actually runs: the chosen first leg when the bot follows the model, else the default's own
      const running = act && step ? step : (d.advice === 'defer' && act ? null : d.defaultForecast)
      const fid = running ? lg.open(running, { mode, chosen: act ? d.choice.id : 'branch' }) : null
      if (mode === 'shadow') { X.stats.shadow++; lg.noteShadow() }
      if (d.advice === 'change' || d.advice === 'default-unfit') X.stats.changed++; else if (d.advice === 'defer') X.stats.deferred++; else X.stats.kept++
      X.faults = 0
      X.last = { at: t0, mode, advice: d.advice, choice: d.choice && d.choice.id, why: d.why, act, deadlineMin: Math.round(facts.deadlineMs / 6000) / 10, eliminated: d.eliminated.slice(0, 6).map(e => ({ id: e.id, stage: e.stage, reasons: e.reasons })), ranked: d.ranked.slice(0, 4).map(r => ({ id: r.id, score: r.score })), forecast: running ? { id: running.id, kind: running.kind, units: running.units, ms: running.ms } : null }
      note(`forward [${mode}]: ${d.advice}${d.choice ? ' ' + d.choice.id : ''}: ${d.why}${mode === 'shadow' && d.changed ? ' (shadow: not followed)' : ''}`)
      const site = step && step.site ? (facts.sites.concat(facts.stocks).find(s => s.key === step.site.key && s.kind === (step.kind === 'retrieve' ? 'stock' : 'mine')) || null) : null
      const handle = {
        done: false, mode, decision: d, act, kind: act && d.choice ? (step ? step.kind : d.choice.kind) : 'branch', site, facts, forecast: running, id: fid,
        settle(o) {
          try {
            handle.done = true; if (X.pending === handle) X.pending = null
            const e = fid ? lg.close(fid, o) : null
            if (e) X.stats.settled++
            if (trace && tr()) { const status = o.units >= (running ? running.ask : 1) ? 'success' : o.units > 0 ? 'partial' : 'failure'; tr().outcome(trace, { status, verified: 'checked', ms: Math.round(o.ms), evidence: { units: o.units, forecast: running ? running.units : null }, why: (mode === 'shadow' ? 'shadow: the default ran, not the model\'s pick. ' : '') + String(o.why || '').slice(0, 100) || undefined, action: 'forward:' + (act && d.choice ? d.choice.kind : 'branch') }) }
            save(true)
            return e
          } catch (err) { X.fault(err); return null }
        },
        abandon(why) { try { handle.done = true; if (X.pending === handle) X.pending = null; if (fid) lg.abandon(fid, why); if (trace && tr() && mode === 'on') tr().interrupt(trace, { reason: 'unknown', by: 'forward', action: 'forward:' + d.choice.kind, resumable: false, why: String(why || '').slice(0, 150) }) } catch { /* an observer */ } },
        // a visited place that gave nothing (or could not be reached) is not offered again until something changes (a new sighting, or the time passes)
        // empty: the ore was believed to be there and was not, so the learner's evidence for that place is cut to a quarter (brain/skilllearn siteChanged)
        cool(site2, why, ms, empty) {
          try {
            if (!site2) return
            lg.coolSite(`${site2.kind}:${site2.key}`, now() + (ms || COOL_EMPTY_MS), why)
            if (empty && L && typeof L.siteChanged === 'function') { const id = bucket([site2.pos.x, site2.pos.y, site2.pos.z]); if (id) L.siteChanged(id, { skill: 'gather' }) }
            save(true)
          } catch { /* a ledger */ }
        }
      }
      if (fid) X.pending = handle
      return handle
    } catch (e) { X.fault(e); return null }
  }
  // a run that ends without an outcome (an abort, a time-out, an early return): its forecast is kept as abandoned, never as a success or a failure
  X.sweep = () => { const p = X.pending; X.pending = null; if (p && !p.done) p.abandon('the step ended before an outcome') }
  X.COOL_EMPTY_MS = COOL_EMPTY_MS; X.COOL_WALK_MS = COOL_WALK_MS
  X.dispose = () => { try { save(true) } catch { /* last save */ } }
  return X
}
