// brain/autopilot/mission.js: the pure core of persistent missions (issue #444, roadmap #439). No bot, no clock of its own, no module state.
// A mission is a bounded, opt-in commitment above the step picker: why it exists (motivation), when it is done (a serializable predicate), where it
// is (phase), what it keeps in the bag (reserve), how long it may take (budget, deadline), what it needs first (children = prerequisites, nested) and
// where to pick it up (resume point). docs/MISSIONS.md says how the runtime (missions.js) and the picker (goals.js) use it.
//
//   normalize(raw, ctx)        one stored record -> a safe mission, or the reason it cannot be trusted
//   evalPred / validPred       the completion predicates (count, tier, food, slots, home, all, any), evaluated against a probe the runtime builds from S
//   resolve(list, probe)       the current goal: the deepest unmet prerequisite of the active root (or the root itself, or a failed prerequisite)
//   revalidate(data, ctx)      a stored checkpoint -> what is still true: kept, completed, discarded (with a reason each); never throws
//   createStore({ file, ... }) load / save one checkpoint file per bot and world: atomic, corruption quarantined, a newer schema is never overwritten
//   TEMPLATES                  the missions the runtime knows how to start (iron-expedition, with its prerequisite chain)
'use strict'
const nodeFs = require('fs')

const SCHEMA = 1
const HOUR = 3600000
const LIMITS = Object.freeze({
  title: 60, motivation: 160, why: 160, depth: 4, children: 6, missions: 14, history: 20, steps: 8, reserve: 6, preds: 6, predDepth: 3,
  staleMs: 12 * HOUR,          // a checkpoint not touched for this long is not resumed: the world moved on
  resumeDist: 400,             // a resume point farther than this from the bot is dropped (the mission stays; the steps walk back themselves)
  maxDeaths: 2,                // deaths on one mission before it is given up: survival first
  backoffMs: 30 * 60000,       // an abandoned or failed kind is not started again for this long
})
const STATUS = ['active', 'paused', 'done', 'failed', 'abandoned']
const TERMINAL = new Set(['done', 'failed', 'abandoned'])
const PHASES = ['prepare', 'work', 'return', 'done']
const ID_RE = /^[a-z0-9][a-z0-9.-]{0,63}$/
const STEP_RE = /^[a-z0-9][a-z0-9-]{0,39}$/
const ITEM_RE = /^[a-z0-9_]{1,40}$/
const TOOLS = ['pickaxe', 'axe', 'sword', 'shovel', 'hoe']

const cut = (s, n) => { s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s }
const isNum = (x) => typeof x === 'number' && Number.isFinite(x)
const int = (x, lo, hi, d) => (isNum(x) ? Math.max(lo, Math.min(hi, Math.round(x))) : d)
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x)

// ------------------------------------------------------------------ predicates (what "done" means, as data)
// { k:'count', items:['raw_iron','iron_ingot'], gte:16 }   the bag holds at least that many of the items together
// { k:'tier', tool:'pickaxe', gte:2 }                      the best tool of that kind is at least that tier
// { k:'food', gte:6 }                                      food units in the bag (the iron step's own measure)
// { k:'slots', gte:7 }                                     free bag slots
// { k:'home', within:24 }                                  the bot is within that many blocks of its bed
// { k:'all'|'any', of:[...] }
function validPred(p, depth = 0) {
  if (!isObj(p) || depth > LIMITS.predDepth) return false
  switch (p.k) {
    case 'delivered': return Number.isInteger(p.gte) && p.gte >= 1 && p.gte <= 32
    case 'count': return Array.isArray(p.items) && p.items.length >= 1 && p.items.length <= LIMITS.preds && p.items.every(i => typeof i === 'string' && ITEM_RE.test(i)) && isNum(p.gte) && p.gte >= 0 && p.gte <= 4096
    case 'tier': return TOOLS.includes(p.tool) && isNum(p.gte) && p.gte >= 0 && p.gte <= 6
    case 'food': case 'slots': return isNum(p.gte) && p.gte >= 0 && p.gte <= 4096
    case 'home': return isNum(p.within) && p.within >= 1 && p.within <= 2000
    case 'all': case 'any': return Array.isArray(p.of) && p.of.length >= 1 && p.of.length <= LIMITS.preds && p.of.every(x => validPred(x, depth + 1))
    default: return false
  }
}
// -> { met, value }   value: larger is closer to done (for "no progress" detection); a probe that cannot answer makes the predicate unmet, never throws
function evalPred(p, probe) {
  try {
    switch (p.k) {
      case 'delivered': { const value = probe.delivered(); return { value, met: value >= p.gte } }
      case 'count': { const v = p.items.reduce((a, i) => a + (Number(probe.count(i)) || 0), 0); return { met: v >= p.gte, value: v } }
      case 'tier': { const v = Number(probe.tier(p.tool)) || 0; return { met: v >= p.gte, value: v } }
      case 'food': { const v = Number(probe.foodUnits()) || 0; return { met: v >= p.gte, value: v } }
      case 'slots': { const v = Number(probe.freeSlots()) || 0; return { met: v >= p.gte, value: v } }
      case 'home': { const d = probe.homeDist(); return d == null || !isNum(d) ? { met: false, value: 0 } : { met: d <= p.within, value: Math.max(0, 2000 - d) } }
      case 'all': { const r = p.of.map(x => evalPred(x, probe)); return { met: r.every(x => x.met), value: r.filter(x => x.met).length + r.reduce((a, x) => a + (x.met ? 0 : x.value / 1e6), 0) } }
      case 'any': { const r = p.of.map(x => evalPred(x, probe)); return { met: r.some(x => x.met), value: Math.max(...r.map(x => x.value)) } }
    }
  } catch { /* fall through */ }
  return { met: false, value: 0 }
}

// ------------------------------------------------------------------ the record
function normPred(p) { return validPred(p) ? JSON.parse(JSON.stringify(p)) : null }
function normResume(r) {
  if (!isObj(r)) return null
  const pos = Array.isArray(r.pos) && r.pos.length === 3 && r.pos.every(isNum) ? r.pos.map(x => Math.round(x * 10) / 10) : null
  if (typeof r.step !== 'string' || !STEP_RE.test(r.step) || !isNum(r.at)) return null
  return { step: r.step, phase: PHASES.includes(r.phase) ? r.phase : 'prepare', pos, dim: typeof r.dim === 'string' ? cut(r.dim, 24) : null, at: r.at }
}
const BUDGET_DEFAULT = Object.freeze({ ms: 3 * HOUR, runs: 60, fails: 3, noProgress: 6, interrupts: 12, wallMs: 6 * HOUR })
const SPENT_DEFAULT = Object.freeze({ ms: 0, runs: 0, fails: 0, failsTotal: 0, noProgress: 0, interrupts: 0, displaced: 0, held: 0, deaths: 0 })

// -> { mission } | { why }   Unknown fields are dropped, strings cut, numbers clamped; an unknown predicate or a bad id makes the record untrusted.
function normalize(raw, nowMs = 0) {
  if (!isObj(raw)) return { why: 'not an object' }
  if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) return { why: 'bad id' }
  if (typeof raw.kind !== 'string' || !STEP_RE.test(raw.kind)) return { why: 'bad kind' }
  if (!STATUS.includes(raw.status)) return { why: 'bad status' }
  const done = normPred(raw.done); if (!done) return { why: 'unknown completion predicate' }
  let workDone = null; if (raw.workDone != null) { workDone = normPred(raw.workDone); if (!workDone) return { why: 'unknown work predicate' } }
  if (raw.parent != null && (typeof raw.parent !== 'string' || !ID_RE.test(raw.parent))) return { why: 'bad parent' }
  const steps = Array.isArray(raw.steps) ? raw.steps.filter(s => typeof s === 'string' && STEP_RE.test(s)).slice(0, LIMITS.steps) : []
  const allies = Array.isArray(raw.allies) ? raw.allies.filter(s => typeof s === 'string' && STEP_RE.test(s)).slice(0, LIMITS.steps * 2) : []
  const reserve = {}
  if (isObj(raw.reserve)) for (const [k, v] of Object.entries(raw.reserve).slice(0, LIMITS.reserve)) if (ITEM_RE.test(k) && isNum(v) && v >= 0) reserve[k] = int(v, 0, 4096, 0)
  const b = isObj(raw.budget) ? raw.budget : {}, s = isObj(raw.spent) ? raw.spent : {}
  const budget = {}, spent = {}
  for (const k of Object.keys(BUDGET_DEFAULT)) budget[k] = int(b[k], 0, 1e9, BUDGET_DEFAULT[k])
  for (const k of Object.keys(SPENT_DEFAULT)) spent[k] = int(s[k], 0, 1e9, 0)
  const created = isNum(raw.created) ? raw.created : nowMs
  const m = {
    v: SCHEMA, id: raw.id, kind: raw.kind, title: cut(raw.title || raw.kind, LIMITS.title), motivation: cut(raw.motivation, LIMITS.motivation),
    bot: raw.bot == null ? null : cut(raw.bot, 40), world: raw.world == null ? null : String(raw.world).slice(0, 120),
    home: Array.isArray(raw.home) && raw.home.length === 3 && raw.home.every(isNum) ? raw.home.map(Math.round) : null,
    parent: raw.parent || null, status: raw.status, phase: PHASES.includes(raw.phase) ? raw.phase : 'prepare',
    done, workDone, latched: raw.latched === true, steps, allies, reserve, budget, spent,
    deadline: isNum(raw.deadline) ? raw.deadline : null, created, updated: isNum(raw.updated) ? raw.updated : created,
    progress: isObj(raw.progress) && isNum(raw.progress.best) && isNum(raw.progress.at) ? { best: raw.progress.best, at: raw.progress.at } : null,
    resume: normResume(raw.resume), ep: typeof raw.ep === 'string' && ID_RE.test(raw.ep) ? raw.ep : null,
    why: cut(raw.why, LIMITS.why), pausedBy: typeof raw.pausedBy === 'string' ? cut(raw.pausedBy, 24) : null,
  }
  if (done.k === 'delivered') {
    m.trip = require('./expedition').normalize(raw.trip)
    if (!m.trip || m.kind !== 'iron-expedition' || m.parent) return { why: 'bad iron shipment' }
  }
  return { mission: m }
}

// ------------------------------------------------------------------ the tree
const childrenOf = (list, id) => list.filter(m => m.parent === id)
const rootOf = (list) => list.find(m => !m.parent && !TERMINAL.has(m.status)) || null
function depthOf(list, m) { let d = 0; const seen = new Set(); for (let c = m; c && c.parent; d++) { if (seen.has(c.id)) return 99; seen.add(c.id); c = list.find(x => x.id === c.parent) } return d }

// The current goal. -> null (no active root) | { root, leaf, failed } where leaf is the deepest unmet prerequisite (depth first, in order), or the
// root itself when every prerequisite holds, and failed is a prerequisite that gave up (the root cannot go on: the runtime ends it, bounded).
function resolve(list, probe) {
  const root = rootOf(list); if (!root) return null
  const evalCache = new Map()
  const ev = (m) => { let r = evalCache.get(m.id); if (!r) { r = evalPred(m.done, probe); evalCache.set(m.id, r) } return r }
  const walk = (m, depth) => {
    if (depth > LIMITS.depth) return { leaf: m }
    for (const c of childrenOf(list, m.id)) {
      if (c.status === 'failed' || c.status === 'abandoned') return { failed: c }
      if (ev(c).met) continue                                    // a prerequisite is live: it can lapse (the torches were used) and come back
      const r = walk(c, depth + 1); if (r) return r
    }
    return { leaf: m }
  }
  const r = walk(root, 0)
  const leaf = r.leaf || null
  return { root, leaf, failed: r.failed || null, value: leaf ? ev(leaf).value : 0, rootEval: ev(root), pred: ev }
}
// the phase the live facts give: prepare while a prerequisite is unmet, work at the root, return once the work is latched and the rest is not done
function phaseOf(res) {
  if (!res) return 'done'
  if (res.rootEval.met) return 'done'
  if (res.leaf && res.leaf !== res.root) return 'prepare'
  return res.root.latched ? 'return' : 'work'
}

// ------------------------------------------------------------------ revalidation
// ctx: { now, bot, world, home, pos [x,y,z]|null, dim, stepIds:Set|null, deathAt (ms|0), probe, pid }
// -> { missions (what to keep, in order), history (entries to add), report: { kept, completed, discarded: [{id, why}], rewound: [{id, why}], reasons } }
// Never throws. A mission is discarded, not repaired, when its facts cannot be trusted; its prerequisites live and are re-derived, so shortages only rewind the phase.
function revalidate(list, ctx = {}) {
  const now = ctx.now || 0
  const report = { kept: [], completed: [], discarded: [], rewound: [] }
  const history = []
  const drop = (m, status, why, evidence) => { report.discarded.push({ id: m.id, why }); history.push({ id: m.id, kind: m.kind, status, why: cut(why, 80), at: now, ...(evidence || {}) }) }
  let kept = []
  try {
    const seen = new Set()
    for (const m of Array.isArray(list) ? list : []) {
      if (!m || !m.id || seen.has(m.id)) continue
      seen.add(m.id)
      if (TERMINAL.has(m.status)) { history.push({ id: m.id, kind: m.kind, status: m.status, why: cut(m.why, 80), at: m.updated || now }); continue }
      if (ctx.bot != null && m.bot != null && m.bot !== ctx.bot) { drop(m, 'abandoned', 'another bot'); continue }
      if ((ctx.world != null || m.world != null) && m.world !== ctx.world) { drop(m, 'abandoned', 'another world'); continue }
      if (ctx.world == null && m.world == null && m.home && ctx.home && Math.hypot(m.home[0] - ctx.home[0], m.home[2] - ctx.home[2]) > 6) { drop(m, 'abandoned', 'home moved: a different world'); continue }
      if (m.deadline != null && m.deadline <= now) { drop(m, 'abandoned', 'deadline passed'); continue }
      if (now - m.updated > LIMITS.staleMs) { drop(m, 'abandoned', 'checkpoint stale'); continue }
      if (m.spent.ms >= m.budget.ms && m.budget.ms > 0) { drop(m, 'abandoned', 'time budget used up'); continue }
      if (m.budget.runs > 0 && m.spent.runs >= m.budget.runs) { drop(m, 'abandoned', 'run budget used up'); continue }
      if (m.spent.deaths >= LIMITS.maxDeaths) { drop(m, 'abandoned', 'died on this mission'); continue }
      kept.push(m)
    }
    // the tree: a child needs a live parent, and no cycle or runaway depth
    let changed = true
    while (changed) {
      changed = false
      const ids = new Set(kept.map(m => m.id))
      const next = []
      for (const m of kept) {
        if (m.parent && !ids.has(m.parent)) { drop(m, 'abandoned', 'orphaned prerequisite'); changed = true; continue }
        if (depthOf(kept, m) > LIMITS.depth) { drop(m, 'abandoned', 'tree too deep or cyclic'); changed = true; continue }
        next.push(m)
      }
      kept = next
    }
    if (kept.filter(m => !m.parent).length > 1) {                // one active root at a time: the newest wins, older ones are released
      const roots = kept.filter(m => !m.parent).sort((a, b) => b.updated - a.updated)
      for (const r of roots.slice(1)) { drop(r, 'abandoned', 'another mission is newer') }
      const gone = new Set(roots.slice(1).map(r => r.id)), all = kept
      kept = all.filter(m => { let c = m; for (let i = 0; c && i < 8; i++) { if (gone.has(c.id)) return false; c = c.parent ? all.find(x => x.id === c.parent) : null } return true })
    }
    // live facts
    const root = rootOf(kept)
    for (const m of kept) {
      if (m.resume) {
        let why = null
        if (ctx.stepIds && !ctx.stepIds.has(m.resume.step)) why = 'resume step no longer exists'
        else if (ctx.deathAt && ctx.deathAt >= m.resume.at) why = 'the bot died since the checkpoint'
        else if (m.resume.dim && ctx.dim && m.resume.dim !== ctx.dim) why = 'different dimension'
        else if (m.resume.pos && ctx.pos && Math.hypot(m.resume.pos[0] - ctx.pos[0], m.resume.pos[2] - ctx.pos[2]) > LIMITS.resumeDist) why = 'resume point too far away'
        if (why) { m.resume = null; report.rewound.push({ id: m.id, why }) }
      }
    }
    if (root && ctx.probe) {
      for (const [item, n] of Object.entries(root.reserve || {})) { const have = Number(ctx.probe.count(item)) || 0; if (have < n) report.rewound.push({ id: root.id, why: `reserve short: ${item} ${have}/${n}` }) }
      if (evalPred(root.done, ctx.probe).met) { report.completed.push(root.id); history.push({ id: root.id, kind: root.kind, status: 'done', why: 'already true when resumed', at: now }); kept = kept.filter(m => m !== root && !isUnder(kept, m, root.id)) }
    }
  } catch (e) {
    // a bug in here must not strand the bot with a half-checked tree: drop everything we were asked to check
    for (const m of kept) drop(m, 'abandoned', 'revalidation error: ' + cut(e && e.message, 60))
    kept = []
  }
  report.kept = kept.map(m => m.id)
  return { missions: kept, history, report }
}
function isUnder(list, m, ancestorId) { const seen = new Set(); for (let c = m; c && c.parent; ) { if (c.parent === ancestorId) return true; if (seen.has(c.id)) return false; seen.add(c.id); c = list.find(x => x.id === c.parent) } return false }

// ------------------------------------------------------------------ the store: one checkpoint file per bot and world
// { v, bot, world, home, pid, savedAt, missions: [...], history: [...], backoff: { kind: until }, ledger, commit }
function createStore({ file, fs = nodeFs, now = Date.now, bot = null, world = null, home = null, pid = process.pid, log = () => {} } = {}) {
  const store = { file, readonly: false, quarantined: null, loadError: null, saves: 0, failedSaves: 0, data: blank() }
  function blank() { return { v: SCHEMA, bot, world, home, pid, savedAt: 0, missions: [], history: [], backoff: {}, ledger: null, commit: null } }
  // -> { restart: bool (another process wrote it), foreign: bool (another world or bot) }
  store.load = function load() {
    let text
    try { text = fs.readFileSync(file, 'utf8') } catch { return { restart: false, foreign: false, fresh: true } }
    let raw
    try { raw = JSON.parse(text); if (!isObj(raw)) throw new Error('not an object') } catch (e) {
      // corrupt: keep the bytes for a human, start clean. One quarantine file, replaced each time, so a bad disk cannot fill itself with them.
      store.loadError = cut(e.message, 80); store.quarantined = file + '.corrupt'
      try { fs.renameSync(file, store.quarantined) } catch { try { fs.writeFileSync(store.quarantined, text) } catch {} }
      log('MISSION', `checkpoint unreadable (${store.loadError}); moved to ${store.quarantined}, starting clean`)
      return { restart: false, foreign: false, corrupt: true }
    }
    if (isNum(raw.v) && raw.v > SCHEMA) {                                  // written by newer code: read-only, never overwrite (rollback must not eat a newer checkpoint)
      store.readonly = true; store.loadError = `schema ${raw.v} is newer than ${SCHEMA}`
      return { restart: false, foreign: false, newer: true }
    }
    const d = store.data = blank()
    d.history = Array.isArray(raw.history) ? raw.history.filter(isObj).slice(-LIMITS.history) : []
    d.backoff = isObj(raw.backoff) ? Object.fromEntries(Object.entries(raw.backoff).filter(([k, v]) => STEP_RE.test(k) && isNum(v)).slice(0, 16)) : {}
    d.ledger = isObj(raw.ledger) ? raw.ledger : null
    d.commit = isObj(raw.commit) ? raw.commit : null
    d.savedAt = isNum(raw.savedAt) ? raw.savedAt : 0
    const bad = []
    for (const r of Array.isArray(raw.missions) ? raw.missions.slice(0, LIMITS.missions * 2) : []) {
      const n = normalize(r, now()); if (n.mission) d.missions.push(n.mission); else bad.push({ id: isObj(r) ? cut(r.id, 40) : '?', why: n.why })
    }
    for (const b of bad) d.history.push({ id: b.id, kind: '?', status: 'abandoned', why: 'invalid record: ' + b.why, at: now() })
    store.dropped = bad
    const foreign = (raw.bot != null && bot != null && raw.bot !== bot) || ((raw.world != null || world != null) && raw.world !== world)
    return { restart: raw.pid != null && raw.pid !== pid, foreign, fresh: false }
  }
  // atomic: write a sibling, then rename. A crash leaves the old file or the new one, never half of one.
  store.save = function save() {
    if (store.readonly) return false
    const d = store.data
    d.v = SCHEMA; d.bot = bot; d.world = world; d.home = home; d.pid = pid; d.savedAt = now()
    d.history = d.history.slice(-LIMITS.history)
    d.missions = d.missions.slice(-LIMITS.missions)
    try { fs.writeFileSync(file + '.tmp', JSON.stringify(d, null, 1)); fs.renameSync(file + '.tmp', file); store.saves++; return true } catch (e) { store.failedSaves++; store.lastSaveError = cut(e && e.message, 80); return false }
  }
  return store
}

// ------------------------------------------------------------------ templates
// What the runtime may start. Each returns the root first, then its prerequisites (parent links give the nesting).
const COBBLE = ['cobblestone', 'cobbled_deepslate', 'blackstone']
function tpl(base, o) {
  return { v: SCHEMA, bot: base.bot, world: base.world, home: base.home, status: 'active', phase: 'prepare', latched: false, steps: [], allies: [], reserve: {},
    budget: { ...BUDGET_DEFAULT }, spent: { ...SPENT_DEFAULT }, deadline: null, created: base.now, updated: base.now, progress: null, resume: null, ep: null, why: '', pausedBy: null, workDone: null, ...o }
}
const TEMPLATES = {
  // iron for the next kit: prepare (tools, torches, food, room), work (the iron step), return (home, with the iron). Prerequisites are the iron step's own conditions
  // (brain/autopilot/plan.js), as predicates, so the step list's refusal to run becomes a goal with its own steps instead of an unexplained idle.
  'iron-expedition'(base, opts = {}) {
    const id = base.id, target = int(opts.target, 4, 32, 16)
    const sub = (name, title, done, steps, extra) => tpl(base, { id: `${id}.${name}`, kind: name, parent: extra && extra.parent || id, title, motivation: `needed before the iron: ${title}`, done, steps, budget: { ...BUDGET_DEFAULT, runs: 20, ms: 40 * 60000 }, ...(extra && extra.o) })
    const root = tpl(base, {
      id, kind: 'iron-expedition', title: 'Iron expedition', motivation: cut(opts.motivation || `iron for the next tools and armor (${target} units), then back home`, LIMITS.motivation),
      done: { k: 'all', of: [{ k: 'count', items: ['raw_iron', 'iron_ingot'], gte: target }, { k: 'home', within: 24 }] },
      workDone: { k: 'count', items: ['raw_iron', 'iron_ingot'], gte: target },
      steps: ['iron'], reserve: { torch: 12 },
      allies: ['iron-smelt', 'iron-gear', 'tool-kit', 'torches', 'restock', 'reset-restock', 'furnace', 'cook', 'coal', 'wooden-tools', 'stone-tools', 'wood', 'stone', 'close-stairs'],
      deadline: base.now + BUDGET_DEFAULT.wallMs,
    })
    return [
      root,
      sub('tools', 'a stone pickaxe', { k: 'tier', tool: 'pickaxe', gte: 2 }, ['stone-tools']),
      sub('cobble', 'cobblestone for the tools', { k: 'count', items: COBBLE, gte: 3 }, ['stone'], { parent: `${id}.tools` }),
      sub('wood-pick', 'a wooden pickaxe', { k: 'tier', tool: 'pickaxe', gte: 1 }, ['wooden-tools', 'wood'], { parent: `${id}.cobble` }),
      sub('torch-stock', 'twelve torches', { k: 'count', items: ['torch'], gte: 12 }, ['torches']),
      sub('food-stock', 'food in the bag', { k: 'food', gte: 6 }, ['food', 'hunt-memory', 'fish']),
      sub('bag-room', 'room in the bag', { k: 'slots', gte: 7 }, ['storage', 'stash', 'discard']),
    ]
  },
}

// steps that move or spend a reserved item. While a mission holds a reserve, such a step may not take the bag below it ('*' = anything reserved).
const CONSUMES = Object.freeze({ 'light-home': ['torch'], 'light-mine': ['torch'], 'torch-spacing': ['torch'], 'lightup': ['torch'], 'tidy': ['torch'], 'storage': ['*'], 'stash': ['*'], 'discard': ['*'], 'storage-room': ['*'], 'mob-farm-build': ['*'] })

module.exports = { SCHEMA, LIMITS, STATUS, TERMINAL, PHASES, BUDGET_DEFAULT, SPENT_DEFAULT, TEMPLATES, CONSUMES, validPred, evalPred, normalize, resolve, phaseOf, revalidate, createStore, rootOf, childrenOf, depthOf, cut }
