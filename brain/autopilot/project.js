// brain/autopilot/project.js: the pure core of the project graph (issue #456, roadmap #439 R3). No bot, no clock of its own, no files, no module state.
// docs/PROJECTS.md is the long version. A project is a long-term ambition (an observatory, a mining base) turned into a DAG of prerequisites that other projects can share:
//
//   node    { id, title, kind: 'stock'|'work'|'build'|'facility', needs: [ids], done: predicate, consumes: {item: n}, via, approval, facility, assumes, plan }
//   graph   { nodes: {id: node}, projects: {id: { root, origin, status, ... }} }   one graph, projects are roots; a node shared by two roots exists once
//
//   normalizeGraph(raw)          stored or hand-written data -> a safe graph, or the reason it cannot be trusted (cycles, bad ids, unknown predicates, depth)
//   findCycle(nodes)             the cycle as a path of ids, or null
//   addProject(g, spec)          add nodes and one root; a cycle, a duplicate id with a different meaning or a missing prerequisite is refused, the graph is left as it was
//   evaluate(g, probe, opt)      LIVE state of every needed node (done / ready / waiting / awaiting-approval / blocked / warming / broken / building / ...), the reservations and the next leaf
//   replan(g, facts, planner)    re-plan ONLY the nodes whose assumptions changed, and the nodes that depend on them; every other node keeps its plan object
//   allocate(g, bag, opt)        reserve materials in priority order: what each node holds, what is short, what is free for everything else
//   approvals                    never granted here: read from the probe; an approval is for one scope (a plan hash) and lapses when a replan changes that scope
//
// Rules the code holds (CLAUDE.md, ROADMAP.md, #439): the graph never decides survival, sleep or free time (the runtime hands it the pick only when those are quiet); digging and
// placing nodes need an approval the HUMAN gave; a project the bot declines stays declined with its reason; a state is recomputed from live facts every time, never trusted from a file.
'use strict'
const V = require('./projectverify')

const SCHEMA = 1
const LIMITS = Object.freeze({ nodes: 48, projects: 8, needs: 6, depth: 8, items: 8, preds: 6, predDepth: 3, title: 60, why: 160, history: 20, qty: 4096 })
const KINDS = ['stock', 'work', 'build', 'facility']
const VIA = ['pursue', 'step', 'smelt', 'build', 'manual']
const ID_RE = /^[a-z0-9][a-z0-9.-]{0,47}$/
const ITEM_RE = /^[a-z0-9_]{1,40}$/
const KEY_RE = /^[a-z0-9][a-z0-9.-]{0,47}$/
const ORIGINS = ['walter', 'self', 'joint']
const TERMINAL = new Set(['done', 'cancelled', 'declined'])

const cut = (s, n) => { s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s }
const isNum = (x) => typeof x === 'number' && Number.isFinite(x)
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x)
const clone = (x) => JSON.parse(JSON.stringify(x))
const hash = (x) => { const s = JSON.stringify(x); let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) } return (h >>> 0).toString(36) }

// ------------------------------------------------------------------ predicates: what "done" means, as data, evaluated live
//   { k:'stock', item, gte }              the bag plus the bot's own storage hold at least gte (gte 'auto': the sum of what the live dependents consume of it)
//   { k:'roadmap', id }                   brain/roadmap says that item is done ('2.2.storage'); unmeasured is never done
//   { k:'structure', id }                 the build's structure is complete (blocks match the design; brain/schematic or brain/inspect said so)
//   { k:'facility', id }                  the facility is PRODUCING over its eligible time (projectverify.js): built is not enough
//   { k:'all'|'any', of:[...] }
function validPred(p, depth = 0) {
  if (!isObj(p) || depth > LIMITS.predDepth) return false
  switch (p.k) {
    case 'stock': return typeof p.item === 'string' && ITEM_RE.test(p.item) && ((isNum(p.gte) && p.gte >= 0 && p.gte <= LIMITS.qty) || p.gte === 'auto')
    case 'roadmap': return typeof p.id === 'string' && /^[0-9][0-9a-z.]{0,23}$/.test(p.id)
    case 'structure': case 'facility': return typeof p.id === 'string' && ID_RE.test(p.id)
    case 'all': case 'any': return Array.isArray(p.of) && p.of.length >= 1 && p.of.length <= LIMITS.preds && p.of.every(x => validPred(x, depth + 1))
    default: return false
  }
}
// the node's own target for a stock predicate: 'auto' = the sum of what its live dependents consume of the item (shared prerequisites add up, they are not maxed)
// Only dependents that are live and not finished count, and a build that is part way counts only what it has not placed (ctx.frac): finished work stops asking for material.
function targetOf(g, node, p, ctx) {
  if (p.gte !== 'auto') return p.gte
  let sum = 0
  for (const d of dependentsOf(g, node.id)) if (ctx.live.has(d.id) && !ctx.done.has(d.id)) sum += ctx.remaining?.[d.id]?.[p.item] ?? Math.ceil(((d.consumes && d.consumes[p.item]) || 0) * (ctx.frac[d.id] != null ? ctx.frac[d.id] : 1))
  return sum
}
// -> { met, have, want }. A probe that cannot answer makes the predicate unmet and never throws.
function evalPred(g, node, p, probe, ctx, env = {}) {
  try {
    switch (p.k) {
      case 'stock': { const want = targetOf(g, node, p, ctx), have = Number(probe.count(p.item)) || 0; return { met: have >= want, have, want } }     // a target of 0 (nothing unfinished consumes it) is met: finished work upstream is never asked for again
      case 'roadmap': return { met: probe.roadmap(p.id) === 'done' }
      case 'structure': { const s = probe.structure(p.id); return { met: !!s && s.state === 'complete', structure: s || null } }
      case 'facility': { const spec = node.facility, f = spec ? V.verdict(spec, probe.facility(p.id) || {}, env) : null; return { met: !!f && f.state === 'producing', facility: f } }
      case 'all': { const r = p.of.map(x => evalPred(g, node, x, probe, ctx, env)); return { met: r.every(x => x.met), parts: r } }
      case 'any': { const r = p.of.map(x => evalPred(g, node, x, probe, ctx, env)); return { met: r.some(x => x.met), parts: r } }
    }
  } catch { /* fall through */ }
  return { met: false }
}

// ------------------------------------------------------------------ the record
function normItems(m) {
  if (m == null) return { ok: true, items: {} }
  if (!isObj(m)) return { ok: false }
  const out = {}, ks = Object.keys(m)
  if (ks.length > LIMITS.items) return { ok: false }
  for (const k of ks) { if (!ITEM_RE.test(k) || !isNum(m[k]) || m[k] < 0 || m[k] > LIMITS.qty) return { ok: false }; if (m[k] > 0) out[k] = Math.round(m[k]) }
  return { ok: true, items: out }
}
function normNode(r) {
  if (!isObj(r) || typeof r.id !== 'string' || !ID_RE.test(r.id)) return { why: 'bad node id' }
  const id = r.id
  if (!KINDS.includes(r.kind)) return { id, why: 'unknown kind ' + cut(r.kind, 20) }
  if (!validPred(r.done)) return { id, why: 'unknown or malformed predicate' }
  const needs = Array.isArray(r.needs) ? r.needs : []
  if (needs.length > LIMITS.needs || !needs.every(x => typeof x === 'string' && ID_RE.test(x)) || new Set(needs).size !== needs.length) return { id, why: 'bad needs' }
  const c = normItems(r.consumes)
  if (!c.ok) return { id, why: 'bad consumes' }
  if (r.via != null && !VIA.includes(r.via)) return { id, why: 'unknown via ' + cut(r.via, 20) }
  let approval = null
  if (r.approval != null) {
    if (!isObj(r.approval) || typeof r.approval.key !== 'string' || !KEY_RE.test(r.approval.key)) return { id, why: 'bad approval key' }
    approval = { key: r.approval.key, why: cut(r.approval.why || 'digging or placing', LIMITS.why) }
  }
  let facility = null
  if (r.kind === 'facility') { facility = V.normSpec(r.facility); if (!facility) return { id, why: 'facility needs a verification spec' } }
  const node = {
    id, kind: r.kind, title: cut(r.title || id, LIMITS.title), needs: needs.slice(), done: clone(r.done), consumes: c.items, via: r.via || null, approval, facility,
    step: typeof r.step === 'string' && /^[a-z0-9-]{1,40}$/.test(r.step) ? r.step : null,
    site: isObj(r.site) && r.site.pos && Array.isArray(r.site.pos) && r.site.pos.length === 3 && r.site.pos.every(isNum) ? { pos: r.site.pos.map(x => Math.round(x)), label: cut(r.site.label || '', 40) } : null,
    assumes: isObj(r.assumes) ? clone(r.assumes) : {}, plan: isObj(r.plan) ? clone(r.plan) : null, planVersion: Number.isInteger(r.planVersion) ? r.planVersion : 0,
  }
  return { node }
}
// -> the cycle as ['a','b','a'], or null. Iterative-safe: depth is bounded by LIMITS.nodes.
function findCycle(nodes) {
  const color = {}, stack = []
  const visit = (id) => {
    color[id] = 1; stack.push(id)
    for (const n of (nodes[id] && nodes[id].needs) || []) {
      if (!nodes[n]) continue
      if (color[n] === 1) return stack.slice(stack.indexOf(n)).concat([n])
      if (!color[n]) { const c = visit(n); if (c) return c }
    }
    stack.pop(); color[id] = 2; return null
  }
  for (const id of Object.keys(nodes)) if (!color[id]) { const c = visit(id); if (c) return c }
  return null
}
function depthOf(nodes, id, memo = {}) {
  if (memo[id] != null) return memo[id]
  memo[id] = 0
  let d = 1
  for (const n of (nodes[id] && nodes[id].needs) || []) if (nodes[n]) d = Math.max(d, 1 + depthOf(nodes, n, memo))
  return (memo[id] = d)
}
function blankGraph() { return { v: SCHEMA, nodes: {}, projects: {}, claims: {}, history: [] } }
function normProject(id, r, nodes) {
  if (!ID_RE.test(id) || !isObj(r)) return null
  if (typeof r.root !== 'string' || !nodes[r.root]) return null
  const status = ['active', 'paused', 'done', 'cancelled', 'declined'].includes(r.status) ? r.status : 'active'
  const approved = isObj(r.approved) ? Object.fromEntries(Object.entries(r.approved).filter(([k, v]) => KEY_RE.test(k) && isObj(v)).slice(0, 12).map(([k, v]) => [k, { by: cut(v.by, 30), scope: typeof v.scope === 'string' ? cut(v.scope, 16) : null, at: isNum(v.at) ? v.at : 0 }])) : {}
  return {
    id, root: r.root, title: cut(r.title || id, LIMITS.title), origin: ORIGINS.includes(r.origin) ? r.origin : 'self', status,
    why: cut(r.why || '', LIMITS.why), priority: isNum(r.priority) ? Math.max(0, Math.min(9, Math.round(r.priority))) : 5,
    createdAt: isNum(r.createdAt) ? r.createdAt : 0, finishedAt: isNum(r.finishedAt) ? r.finishedAt : null, approved,
    owner: typeof r.owner === 'string' ? cut(r.owner, 30) : null, agents: Array.isArray(r.agents) ? r.agents.filter(x => typeof x === 'string').map(x => cut(x, 30)).slice(0, 4) : [],
    handoffs: Array.isArray(r.handoffs) ? r.handoffs.filter(isObj).slice(-LIMITS.history).map(h => ({ node: cut(h.node, 48), from: cut(h.from, 30), to: cut(h.to, 30), items: normItems(h.items).items || {}, at: isNum(h.at) ? h.at : 0 })) : [],
    attestations: Array.isArray(r.attestations) ? r.attestations.filter(isObj).slice(-LIMITS.history).map(a => ({ node: cut(a.node, 48), by: cut(a.by, 30), ok: a.ok === true, note: cut(a.note, 120), at: isNum(a.at) ? a.at : 0, scope: typeof a.scope === 'string' ? cut(a.scope, 16) : null })) : [],
  }
}
// -> { graph, dropped: [{id, why}] }  Unsafe parts are dropped with a reason, the rest stays. A cycle drops every project whose root reaches it, never the whole file.
function normalizeGraph(raw) {
  const g = blankGraph(), dropped = []
  if (!isObj(raw)) return { graph: g, dropped: [{ id: '?', why: 'not an object' }] }
  const nodes = {}
  for (const r of (isObj(raw.nodes) ? Object.values(raw.nodes) : []).slice(0, LIMITS.nodes * 2)) {
    const n = normNode(r)
    if (n.node && !nodes[n.node.id]) nodes[n.node.id] = n.node
    else dropped.push({ id: n.id || '?', why: n.why || 'duplicate node' })
  }
  // a node that needs something missing cannot be trusted: drop it, then whatever needed it, until stable
  for (let changed = true; changed;) {
    changed = false
    for (const n of Object.values(nodes)) if (n.needs.some(x => !nodes[x])) { dropped.push({ id: n.id, why: 'prerequisite missing: ' + n.needs.find(x => !nodes[x]) }); delete nodes[n.id]; changed = true }
  }
  const cyc = findCycle(nodes)
  const bad = new Set()
  if (cyc) for (const id of cyc) { bad.add(id); dropped.push({ id, why: 'cycle: ' + cyc.join(' > ') }) }
  if (bad.size) for (let changed = true; changed;) { changed = false; for (const n of Object.values(nodes)) if (!bad.has(n.id) && n.needs.some(x => bad.has(x))) { bad.add(n.id); changed = true; dropped.push({ id: n.id, why: 'depends on a cycle' }) } }
  for (const id of bad) delete nodes[id]
  const memo = {}
  for (const id of Object.keys(nodes)) if (depthOf(nodes, id, memo) > LIMITS.depth) { dropped.push({ id, why: 'deeper than ' + LIMITS.depth }); delete nodes[id] }
  g.nodes = nodes
  for (const [id, r] of Object.entries(isObj(raw.projects) ? raw.projects : {}).slice(0, LIMITS.projects * 2)) {
    const p = normProject(id, r, nodes)
    if (p) g.projects[id] = p; else dropped.push({ id, why: 'root missing or invalid' })
  }
  // claims (who works on which node, issue #464) belong to the graph, not to a project: a node shared by two projects can be claimed once
  if (isObj(raw.claims)) for (const [k, v] of Object.entries(raw.claims).slice(0, LIMITS.nodes)) if (nodes[k] && isObj(v) && typeof v.agent === 'string') g.claims[k] = { agent: cut(v.agent, 30), project: typeof v.project === 'string' ? cut(v.project, 48) : null, at: isNum(v.at) ? v.at : 0 }
  g.history = Array.isArray(raw.history) ? raw.history.filter(isObj).slice(-LIMITS.history) : []
  return { graph: g, dropped }
}

// ------------------------------------------------------------------ the graph: adding, reaching, walking
function dependentsOf(g, id) { return Object.values(g.nodes).filter(n => n.needs.includes(id)) }
// every node id reachable from a root through needs, root included, in dependency order (prerequisites first, siblings in declared order)
function closure(g, root) {
  const out = [], seen = new Set()
  const visit = (id) => { if (seen.has(id) || !g.nodes[id]) return; seen.add(id); for (const n of g.nodes[id].needs) visit(n); out.push(id) }
  visit(root)
  return out
}
// the nodes still needed by the live (unfinished) projects: a prerequisite whose every dependent is done is not needed
function liveProjects(g) { return Object.values(g.projects).filter(p => !TERMINAL.has(p.status)) }

// spec: { id, title, origin, why, priority, approved?: [keys] (granted by the human request that created it), nodes: [raw nodes], root: id }
// Nodes whose id already exists are SHARED: the new project must describe them the same way (done, via, consumes, needs), or it is refused. Returns { ok, graph?, why }.
function addProject(g, spec, now) {
  const next = clone(g)
  if (!isObj(spec) || typeof spec.id !== 'string' || !ID_RE.test(spec.id)) return { ok: false, why: 'bad project id' }
  if (next.projects[spec.id] && !TERMINAL.has(next.projects[spec.id].status)) return { ok: false, why: 'a project with that id is already running' }
  if (liveProjects(next).length >= LIMITS.projects) return { ok: false, why: 'too many projects' }
  const added = []
  for (const r of Array.isArray(spec.nodes) ? spec.nodes : []) {
    const n = normNode(r)
    if (!n.node) return { ok: false, why: `node ${n.id || '?'}: ${n.why}` }
    const old = next.nodes[n.node.id]
    if (old) {
      // sharing: the same id must mean the same thing, otherwise two projects would silently disagree about one prerequisite
      const same = (a) => hash({ kind: a.kind, done: a.done, via: a.via, consumes: a.consumes, needs: a.needs, approval: a.approval && a.approval.key, facility: a.facility })
      if (same(old) !== same(n.node)) return { ok: false, why: `node ${n.node.id} already exists and means something else` }
    } else { next.nodes[n.node.id] = n.node; added.push(n.node.id) }
  }
  if (!next.nodes[spec.root]) return { ok: false, why: 'root is not one of the nodes' }
  for (const n of Object.values(next.nodes)) for (const x of n.needs) if (!next.nodes[x]) return { ok: false, why: `node ${n.id} needs ${x}, which is not defined` }
  if (Object.keys(next.nodes).length > LIMITS.nodes) return { ok: false, why: 'too many nodes' }
  const cyc = findCycle(next.nodes)
  if (cyc) return { ok: false, why: 'cycle: ' + cyc.join(' > ') }
  if (depthOf(next.nodes, spec.root) > LIMITS.depth) return { ok: false, why: 'deeper than ' + LIMITS.depth }
  const t = now || 0
  const approved = {}
  const keys = new Set(Array.isArray(spec.approved) ? spec.approved : [])
  for (const id of closure(next, spec.root)) {
    const node = next.nodes[id]
    if (node.approval && keys.has(node.approval.key)) approved[node.approval.key] = { by: cut(spec.approvedBy || 'walter', 30), scope: scopeOf(node), at: t }
  }
  const p = normProject(spec.id, { root: spec.root, title: spec.title, origin: spec.origin, why: spec.why, priority: spec.priority, createdAt: t, status: 'active', approved, owner: spec.owner, agents: spec.agents }, next.nodes)
  if (!p) return { ok: false, why: 'bad project' }
  next.projects[spec.id] = p
  return { ok: true, graph: next, added }
}

// ------------------------------------------------------------------ planning: only the invalidated branches are re-planned
// A node's plan is what it will do and which facts that choice rests on (assumes). A fact is a key/value the planner read: { 'src:glass': 'smelt', 'site:observatory': '10,64,20', ... }.
// replan(g, facts, planner): planner(node, facts) -> { via, step?, site?, assumes: {key: value} } (pure). A node is stale when it has no plan, or when any assumed fact differs now.
// A stale node's DEPENDENTS are stale too (their plan may rest on what it provides). Everything else keeps its plan object: same identity, same planVersion.
function replan(g, facts, planner, opt = {}) {
  const need = new Set()
  for (const p of liveProjects(g)) for (const id of closure(g, p.root)) need.add(id)
  const stale = new Set()
  for (const id of need) {
    const n = g.nodes[id]
    if (!n.plan) { stale.add(id); continue }
    for (const [k, v] of Object.entries(n.assumes || {})) if (JSON.stringify(facts[k]) !== JSON.stringify(v)) { stale.add(id); break }
  }
  for (let changed = true; changed;) { changed = false; for (const id of need) if (!stale.has(id) && g.nodes[id].needs.some(x => stale.has(x))) { stale.add(id); changed = true } }
  if (!stale.size) return { graph: g, replanned: [], kept: [...need], stale: [] }       // nothing changed: the same graph object comes back untouched
  const next = clone(g)
  const replanned = [], kept = []
  for (const id of need) {
    const n = next.nodes[id]
    if (!stale.has(id)) { kept.push(id); continue }
    const r = planner(n, facts) || {}
    const old = n.plan ? hash(n.plan) : null
    n.plan = { via: VIA.includes(r.via) || r.via === 'none' ? r.via : n.via || 'manual', step: r.step || n.step || null, site: r.site || n.site || null }
    n.assumes = isObj(r.assumes) ? clone(r.assumes) : {}
    n.planVersion = (n.planVersion || 0) + 1
    replanned.push(id)
    // an approval is for one scope: a plan that moved the build elsewhere is a different ask
    if (old && old !== hash(n.plan) && n.approval) for (const p of liveProjects(next)) if (p.approved[n.approval.key] && p.approved[n.approval.key].scope && p.approved[n.approval.key].scope !== scopeOf(n)) delete p.approved[n.approval.key]
  }
  return { graph: next, replanned, kept, stale: [...stale] }
}
const scopeOf = (n) => hash({ id: n.id, site: (n.plan && n.plan.site) || n.site || null, via: (n.plan && n.plan.via) || n.via })

// ------------------------------------------------------------------ reserving materials
// Holds are by NODE, never by project: a prerequisite shared by two projects is held once (its consumers add up through the 'auto' target, not through two holds of the same thing).
// Projects take their turn by priority (higher first, then older); each unfinished node holds up to what it consumes from what the bag has beyond the holds taken before it.
// -> { holds: { nodeId: {item: n} }, short: { item: n }, free: { item: n }, byItem: { item: n }, owners: { nodeId: projectId } }
function allocate(g, bag, opt = {}) {
  const left = { ...bag }, holds = {}, short = {}, byItem = {}, owners = {}
  const projects = liveProjects(g).sort((a, b) => b.priority - a.priority || a.createdAt - b.createdAt)
  const done = opt.done || new Set()
  for (const p of projects) {
    for (const id of closure(g, p.root)) {
      const n = g.nodes[id]
      if (done.has(id) || holds[id]) continue
      const own = {}
      for (const [item, q] of Object.entries(n.consumes || {})) {
        if (!q) continue
        const want = opt.remaining?.[id]?.[item] ?? Math.ceil(q * (opt.frac && opt.frac[id] != null ? opt.frac[id] : 1))     // a build that is part way holds only what it has not placed yet
        if (!want) continue
        const give = Math.min(want, Math.max(0, left[item] || 0))
        left[item] = (left[item] || 0) - give
        if (give > 0) { own[item] = give; byItem[item] = (byItem[item] || 0) + give }
        if (give < want) short[item] = (short[item] || 0) + (want - give)
      }
      if (Object.keys(own).length) { holds[id] = own; owners[id] = p.id }
    }
  }
  for (const k of Object.keys(left)) left[k] = Math.max(0, left[k])
  return { holds, short, free: left, byItem, owners }
}

// ------------------------------------------------------------------ evaluating: live state of every needed node
// probe: { count(item), roadmap(id) -> 'done'|'open'|'unmeasured', structure(id) -> { state, pct?, interrupted? }|null, facility(id) -> evidence for projectverify (structure, liveMs, got, facts...),
//          approval(key, scope) -> 'granted'|'denied'|'pending'|'unknown' }
// node states:
//   done               its predicate holds now (a facility: it is PRODUCING over its eligible time)
//   idle               nothing unfinished needs it
//   waiting            a prerequisite is not done (`behind` names the one that is stuck)
//   ready              every prerequisite is done and nothing else holds it: this is where the bot can work
//   awaiting-approval  it digs or places and no human approval for this scope exists: the project is paused here
//   blocked            nothing the code can do: no skill can get it, a denied approval, a facility gate that is false (who: 'human'|'code')
//   building           a build whose structure is not complete (interrupted: true when it stopped); actionable when its prerequisites and approval hold, so it is RESUMED
//   warming            a facility, complete and sound, inside its grace of eligible hours: not judged yet
//   unmeasured         a facility, complete and sound, past its grace, and nothing counts its output: it is neither producing nor broken, and never reported as either
//   broken             a facility, complete, that cannot do its job (a function check fails) or made nothing / far too little over its eligible time
// project states: active | awaiting-approval | blocked | broken | unmeasured | warming | done | paused
function evaluate(g, probe, opt = {}) {
  const projects = liveProjects(g), env = opt.env || {}
  const live = new Set(), done = new Set(), states = {}, detail = {}, order = [], seen = new Set()
  for (const p of projects) for (const id of closure(g, p.root)) live.add(id)
  const visit = (id) => { if (seen.has(id) || !g.nodes[id]) return; seen.add(id); for (const n of g.nodes[id].needs) visit(n); order.push(id) }
  for (const p of projects) visit(p.root)
  // what a part-built node has not placed yet (its share of the material still to come), before any predicate is read
  const frac = {}, remaining = {}
  for (const id of order) {
    const n = g.nodes[id]
    if (n.kind !== 'build' && n.kind !== 'facility') continue
    const st = n.kind === 'facility' ? (probe.facility(id) || {}).structure : probe.structure(id)
    if (st?.remaining) remaining[id] = st.remaining
    if (st && st.state === 'complete') frac[id] = 0
    else if (st && isNum(st.pct)) frac[id] = Math.max(0, 1 - st.pct / 100)
  }
  // dependents first: a shared stock's 'auto' target depends on which of its dependents are already done
  const ctx = { live, done, frac, remaining }
  for (const id of [...order].reverse()) { const n = g.nodes[id], r = evalPred(g, n, n.done, probe, ctx, env); detail[id] = r; if (r.met) done.add(id) }
  // a prerequisite is NEEDED only while something unfinished above it needs it: finished work upstream never asks to run again
  const needed = new Set()
  for (const p of projects) if (!done.has(p.root)) needed.add(p.root)
  for (const id of [...order].reverse()) if (needed.has(id)) for (const x of g.nodes[id].needs) if (!done.has(x)) needed.add(x)
  const alloc = allocate(g, opt.bag || {}, { done, frac, remaining })
  const stuckStates = new Set(['blocked', 'awaiting-approval', 'broken', 'warming', 'unmeasured'])
  const approvalOf = (n) => {
    const owner = projects.find(p => p.approved[n.approval.key] && closure(g, p.root).includes(n.id))
    const rec = owner && owner.approved[n.approval.key]
    const a = probe.approval ? probe.approval(n.approval.key, scopeOf(n)) : 'unknown'
    if (a === 'denied') return 'denied'
    if (rec && rec.scope === scopeOf(n)) return 'granted'
    return a === 'granted' || a === 'pending' ? a : 'unknown'
  }
  for (const id of order) {
    const n = g.nodes[id], d = detail[id]
    const s = states[id] = { id, kind: n.kind, state: 'waiting', why: '', who: null, actionable: false, have: d.have, want: d.want, planVersion: n.planVersion }
    if (d.facility) s.facility = d.facility
    if (done.has(id)) { s.state = 'done'; if (d.facility) s.why = d.facility.why.join(' '); continue }
    if (!needed.has(id)) { s.state = 'idle'; s.why = 'nothing unfinished needs it'; continue }
    const unmet = n.needs.filter(x => !done.has(x))
    const behind = unmet.map(x => states[x]).find(x => x && stuckStates.has(x.state))
    const isBuild = n.kind === 'build' || n.kind === 'facility'
    const st = !isBuild ? null : n.kind === 'facility' ? ((probe.facility(id) || {}).structure || null) : probe.structure(id)
    // a facility that is built and complete is judged, whatever the stock upstream says now: its job is to work
    if (n.kind === 'facility' && d.facility && st && st.state === 'complete') {
      const v = d.facility
      s.state = v.state === 'blocked' || v.state === 'broken' || v.state === 'unmeasured' ? v.state : 'warming'; s.who = v.who || null; s.why = v.why.join(' ')
      continue
    }
    if (unmet.length && !st) { s.state = 'waiting'; s.why = behind ? `${behind.id} is ${behind.state}` : `needs ${unmet.join(', ')}`; s.behind = behind ? behind.id : null; continue }
    // every prerequisite holds, or the build already started and needs more of them: digging and placing need the human's approval for THIS plan
    if (n.approval) {
      const a = approvalOf(n)
      if (a === 'denied') { s.state = 'blocked'; s.who = 'human'; s.why = `${n.approval.key}: the approval was denied`; continue }
      if (a !== 'granted') { s.state = 'awaiting-approval'; s.approval = { key: n.approval.key, scope: scopeOf(n), status: a, why: n.approval.why }; s.why = `needs approval (${n.approval.key}): ${n.approval.why}`; continue }
    }
    if (st && st.state !== 'complete') {
      s.state = 'building'; s.structure = st; s.interrupted = !!st.interrupted; s.actionable = !unmet.length
      s.why = `${st.pct != null ? st.pct + '% ' : ''}${st.interrupted ? 'interrupted, resumes from its checkpoint' : 'in progress'}${unmet.length ? `; waiting for ${unmet.join(', ')}` : ''}`
      continue
    }
    s.state = 'ready'; s.actionable = true
    // the planner found no way to get it with the skills and memory there are now: this branch is blocked, the others are not. A new fact (a source seen) replans exactly this branch.
    if (!isBuild && n.plan && n.plan.via === 'none') { s.state = 'blocked'; s.actionable = false; s.who = 'code'; s.why = `no known way to get ${n.done.item || n.id} yet (no skill, source or stock)`; continue }
    const miss = Object.keys(n.consumes || {}).filter(i => alloc.short[i])
    if (miss.length && n.kind !== 'stock') s.why = `short of ${miss.map(i => `${i} by ${alloc.short[i]}`).join(', ')}`
  }
  const projectState = {}
  for (const p of projects) {
    const ids = closure(g, p.root), st = ids.map(i => states[i]).filter(Boolean), root = states[p.root]
    const ps = projectState[p.id] = { status: p.status, state: 'active' }
    // a project that still needs an approval it does not have is PAUSED as a whole, from its first leaf (not only when the build is reached): gathering for something nobody agreed to is the same
    // kind of presumption as building it. A denial blocks it, naming the human who can change that.
    const pend = ids.filter(i => needed.has(i) && g.nodes[i].approval && !done.has(i)).map(i => ({ id: i, key: g.nodes[i].approval.key, scope: scopeOf(g.nodes[i]), why: g.nodes[i].approval.why, status: approvalOf(g.nodes[i]) })).filter(x => x.status !== 'granted')
    ps.awaiting = pend.filter(x => x.status !== 'denied').map(x => ({ node: x.id, key: x.key, scope: x.scope, status: x.status, why: x.why }))
    ps.blocked = st.filter(x => x.state === 'blocked').map(x => ({ node: x.id, why: x.why, who: x.who }))
    for (const x of pend) if (x.status === 'denied' && !ps.blocked.some(b => b.node === x.id)) ps.blocked.push({ node: x.id, why: `${x.key}: the approval was denied`, who: 'human' })
    ps.broken = st.filter(x => x.state === 'broken').map(x => x.id)
    ps.warming = st.filter(x => x.state === 'warming').map(x => x.id)
    ps.unmeasured = st.filter(x => x.state === 'unmeasured').map(x => x.id)
    ps.building = st.filter(x => x.state === 'building').map(x => ({ node: x.id, interrupted: !!x.interrupted, why: x.why }))
    ps.state = p.status === 'paused' ? 'paused' : root && root.state === 'done' ? 'done' : ps.awaiting.length ? 'awaiting-approval' : ps.blocked.length ? 'blocked' : ps.broken.length ? 'broken' : ps.unmeasured.length ? 'unmeasured' : ps.warming.length ? 'warming' : 'active'
  }
  return { states, projects: projectState, alloc, done, needed, live }
}

// The next leaf to work on, or null. Honest about why not. Projects awaiting approval, blocked, paused or declined offer nothing; the highest priority project that can work does.
// opt.quiet: false means survival, sleep or free time holds the pick: nothing is offered (the runtime sets it; the graph never competes with them).
function next(g, ev, opt = {}) {
  if (opt.quiet === false) return { leaf: null, why: 'survival, sleep or free time holds the pick' }
  const ps = liveProjects(g).sort((a, b) => b.priority - a.priority || a.createdAt - b.createdAt)
  const why = []
  for (const p of ps) {
    const pr = ev.projects[p.id]
    if (p.status === 'paused') { why.push(`${p.id}: paused`); continue }
    if (pr.state === 'awaiting-approval') { why.push(`${p.id}: waiting for approval of ${pr.awaiting.map(a => a.key).join(', ')}`); continue }
    if (pr.state === 'blocked' && pr.blocked.some(b => b.who === 'human')) { why.push(`${p.id}: blocked (${pr.blocked.map(b => b.node).join(', ')})`); continue }
    if (pr.state === 'done') continue
    const claims = g.claims || {}
    for (const id of closure(g, p.root)) {
      const s = ev.states[id]
      if (!s || !s.actionable) continue
      if (opt.agent && claims[id] && claims[id].agent !== opt.agent) continue      // a node another agent claimed is not offered (no duplicate work, issue #464)
      const n = g.nodes[id]
      if (opt.via && ((n.plan && n.plan.via) || n.via) !== opt.via) continue
      return { leaf: { project: p.id, node: id, kind: n.kind, via: (n.plan && n.plan.via) || n.via, step: (n.plan && n.plan.step) || n.step, item: n.done.k === 'stock' ? n.done.item : null, qty: n.done.k === 'stock' ? s.want : null, title: n.title }, why: '' }
    }
    // nothing ready: everything unfinished is building, warming or waiting on something we do not own
    why.push(`${p.id}: nothing ready (${pr.state})`)
  }
  return { leaf: null, why: why.join('; ') || 'no active project' }
}

// ------------------------------------------------------------------ lifecycle (each returns a new graph and says what it did; reservations need no release step: they are derived from the live projects)
function finish(g, pid, status, why, now) {
  const next = clone(g), p = next.projects[pid]
  if (!p) return { ok: false, why: 'no such project' }
  if (!['active', 'paused', 'done', 'cancelled', 'declined'].includes(status)) return { ok: false, why: 'bad status' }
  if (TERMINAL.has(p.status) && TERMINAL.has(status)) return { ok: false, why: 'already ' + p.status }
  p.status = status; p.why = cut(why || p.why, LIMITS.why)
  if (TERMINAL.has(status)) {
    p.finishedAt = now || 0
    next.history = next.history.concat([{ project: pid, status, why: p.why, at: now || 0 }]).slice(-LIMITS.history)
    // nodes only this project reached are dropped with it (a node another live project reaches stays: it is shared); its claims go too
    const keep = new Set()
    for (const q of liveProjects(next)) for (const id of closure(next, q.root)) keep.add(id)
    for (const id of Object.keys(next.nodes)) if (!keep.has(id) && !Object.values(next.projects).some(x => x.id !== pid && !TERMINAL.has(x.status) && closure(next, x.root).includes(id))) { delete next.nodes[id]; delete next.claims[id] }
    for (const id of Object.keys(next.claims)) if (!next.nodes[id]) delete next.claims[id]
  }
  return { ok: true, graph: next }
}
// the bot may say no to a project that clashes with its goals or the agreed rules (CLAUDE.md: collaboration, not command), and must say why
function decline(g, pid, why, now) { if (!cut(why, 4)) return { ok: false, why: 'a declined project needs a reason' }; return finish(g, pid, 'declined', why, now) }
function grant(g, pid, key, by, scope, now) {
  const next = clone(g), p = next.projects[pid]
  if (!p || TERMINAL.has(p.status)) return { ok: false, why: 'no live project ' + pid }
  if (!KEY_RE.test(key || '')) return { ok: false, why: 'bad approval key' }
  if (!scope) return { ok: false, why: 'approval needs a project scope' }
  p.approved[key] = { by: cut(by || 'walter', 30), scope: scope || null, at: now || 0 }
  return { ok: true, graph: next }
}
function revoke(g, pid, key) { const next = clone(g), p = next.projects[pid]; if (!p || !p.approved[key]) return { ok: false, why: 'nothing to revoke' }; delete p.approved[key]; return { ok: true, graph: next } }

module.exports = {
  SCHEMA, LIMITS, KINDS, VIA, TERMINAL, ID_RE, validPred, evalPred, normalizeGraph, normNode, normProject, blankGraph, findCycle, depthOf, closure, dependentsOf, liveProjects,
  addProject, replan, allocate, evaluate, next, scopeOf, hash, cut, clone, isObj, isNum, finish, decline, grant, revoke, KEY_RE,
}
