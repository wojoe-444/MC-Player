// brain/autopilot/projects.js: the runtime of the project graph (issue #456, roadmap #439 R3). project.js is the pure core, docs/PROJECTS.md the long version.
//
// What it sits above, and how it reads each:
//   brain/roadmap   predicates.js `evaluate(loadFacts())`: a roadmap item the bot's own records prove (`2.2.storage`) satisfies a node. An unmeasured item is never done.
//   brain/outcome   outcome.json: for a facility judged by brain/outcome (mob farm, tree farm, pens) its eligible hours and output ARE the evidence; brain/outcome/expect.js is the judge.
//   pursue.js       the default consumer: `pursueGoal()` hands the step the next ready stock leaf that pursue can source, `[item, qty]`.
// Modes: off (default: nothing is read, written or changed), shadow (evaluates, plans, keeps its checkpoint and says what it WOULD offer; pursue.js is not steered), on (pursue.js follows it).
// AUTOPILOT_PROJECTS=off|shadow|on (or 1), the files brain/state/projects-on / projects-shadow; `off` always wins (AUTOPILOT_PROJECTS=0|off, file projects-off). Takes effect within two seconds.
// projectsolo.js is a separate opt-in scheduler step for physical templates. Only it can act on the dedicated field permit.
// Approvals are read, never made: `brain/state/project-approvals.json` (a human writes it) or G.projects.grant() on a human's word. Nothing this layer, a model or a score says counts as one.
'use strict'
const fs = require('fs')
const path = require('path')
const Solo = require('./projectsolo')
const P = require('./project')
const V = require('./projectverify')
const J = require('./projectjoint')
const T = require('./projecttemplates')

const MAX_FAULTS = 3
const EVERY_MS = 1000, ROADMAP_MS = 60000, INTERRUPT_MS = 10 * 60000
const STEP_FOR = { oak_log: 'wood', oak_planks: 'wood', cobblestone: 'stone', torch: 'torches', stick: 'wood' }
const readJson = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, '')) } catch { return d } }

module.exports = function makeProjects(G, S, M, api, log, deps = {}) {
  const bot = S && S.bot
  const now = () => (deps.now ? deps.now() : api && api.now ? api.now() : Date.now())
  const note = (m) => { try { G.note(m) } catch { log && log('PROJECTS', m) } }
  const X = { tripped: false, faults: 0, ready: false, report: null, stats: { ticks: 0, replans: 0, offered: 0, faults: 0, saves: 0 }, last: null, events: [] }
  let graph = P.blankGraph(), elig = {}, progress = {}, lastStates = {}, loaded = false, readonly = false, flagAt = -1e12, flagVal = 'off', override = null, ident = null
  let lastSave = 0, lastTick = -1e12, ev = null, evAt = -1e12, rmAt = -1e12, rm = {}, apprAt = -1e12, appr = {}, dirty = false

  let views = {}, receipt = null
  // ---------------------------------------------------------------- the switch
  X.mode = () => {
    if (X.tripped) return 'off'
    if (override) return override
    if (deps.mode) return deps.mode()
    const t = now(); if (t - flagAt < 2000) return flagVal
    flagAt = t
    const env = String(process.env.AUTOPILOT_PROJECTS || '').toLowerCase()
    const has = (f) => { try { return fs.existsSync(api.statePath(f)) } catch { return false } }
    let v = ['1', 'on', 'true'].includes(env) || has('projects-on') ? 'on' : (env === 'shadow' || has('projects-shadow')) ? 'shadow' : 'off'
    if (['0', 'off', 'false'].includes(env) || has('projects-off')) v = 'off'
    flagVal = v
    return v
  }
  X.setMode = (m) => { override = m === 'on' || m === 'shadow' || m === 'off' ? m : null; flagAt = -1e12; return X.mode() }
  X.fault = (e) => { X.stats.faults++; if (++X.faults >= MAX_FAULTS) { X.tripped = true; note('projects: three errors in a row, switched off for this session (' + (e && e.message) + ')') } else if (log) log('PROJECTS', 'error: ' + (e && e.message)) }

  // ---------------------------------------------------------------- identity and the checkpoint (one world, one player; no identity means memory only)
  function identity() {
    if (ident) return ident
    if (deps.identity) return (ident = deps.identity())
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
  const file = () => { try { return api.statePath('autopilot-projects.json') } catch { return null } }
  function load() {
    if (loaded) return
    loaded = true
    const id = identity(), f = file()
    const rep = { loaded: false, dropped: [], foreign: false, corrupt: false, newer: false, resumed: [] }
    X.report = rep
    if (!f || !id.world || !id.player) { rep.note = 'no world and player identity: nothing is read or filed (memory only)'; return }
    let text
    try { text = fs.readFileSync(f, 'utf8') } catch { return }
    let raw
    try { raw = JSON.parse(text); if (!P.isObj(raw)) throw new Error('not an object') } catch (e) {
      rep.corrupt = true
      try { fs.renameSync(f, f + '.corrupt') } catch { /* keep going */ }
      note('projects: checkpoint unreadable (' + e.message + '); moved to .corrupt, starting clean')
      return
    }
    if (P.isNum(raw.v) && raw.v > P.SCHEMA) { readonly = true; rep.newer = true; note(`projects: checkpoint is schema ${raw.v}, newer than ${P.SCHEMA}; read-only, never overwritten`); return }
    if (raw.world !== id.world || raw.player !== id.player) {
      rep.foreign = true
      try { fs.renameSync(f, f + '.foreign') } catch { /* keep going */ }
      note('projects: checkpoint belongs to another world or player; kept as .foreign, starting clean')
      return
    }
    const n = P.normalizeGraph(raw.graph)
    graph = n.graph; rep.dropped = n.dropped; rep.loaded = true
    // restart bookkeeping: eligible time is kept, but the gap while the bot was not running earns nothing (lastAt and `eligible` are reset); a build that was part way is marked interrupted
    for (const [k, e] of Object.entries(P.isObj(raw.eligible) ? raw.eligible : {})) if (graph.nodes[k] && graph.nodes[k].kind === 'facility' && P.isNum(e.liveMs)) elig[k] = { liveMs: Math.max(0, e.liveMs), base: P.isNum(e.base) ? e.base : null, lastAt: null, eligible: false }
    for (const [k, e] of Object.entries(P.isObj(raw.progress) ? raw.progress : {})) if (graph.nodes[k] && P.isNum(e.pct)) { progress[k] = { pct: e.pct, at: P.isNum(e.at) ? e.at : 0, restarted: e.pct < 100 }; rep.resumed.push(k) }
    receipt = raw.receipt || null
    lastStates = P.isObj(raw.lastStates) ? raw.lastStates : {}
    if (rep.dropped.length) note('projects: dropped on load: ' + rep.dropped.slice(0, 4).map(d => `${d.id} (${d.why})`).join('; '))
  }
  function save(force) {
    const id = identity(), f = file()
    if (readonly || !f || !id.world || !id.player) return false
    if (!force && now() - lastSave < 5000) return false
    lastSave = now()
    const data = { v: P.SCHEMA, world: id.world, player: id.player, pid: process.pid, savedAt: now(), graph, eligible: elig, progress, lastStates, receipt }
    try { fs.writeFileSync(f + '.tmp', JSON.stringify(data, null, 1)); fs.renameSync(f + '.tmp', f); X.stats.saves++; dirty = false; return true } catch { return false }
  }

  // ---------------------------------------------------------------- what it reads
  const stored = (item) => { try { return deps.stored ? deps.stored(item) : 0 } catch { return 0 } }
  const count = (item) => { let n = 0; try { n = Number(S.count(item)) || 0 } catch { n = 0 } return n + (Number(stored(item)) || 0) }
  function roadmap(id) {
    const t = now()
    if (t - rmAt > ROADMAP_MS) {
      rmAt = t
      try {
        if (deps.roadmap) rm = deps.roadmap()
        else { const R = require('../roadmap/predicates'), dir = (api && api.dir) || process.cwd(); rm = Object.fromEntries(R.evaluate(R.loadFacts(path.dirname(api.statePath('x')), dir)).items.map(i => [i.id, i.status])) }
      } catch { rm = {} }
    }
    return rm[id] || 'unmeasured'
  }
  const env = () => { try { if (deps.env) return deps.env(); const d = bot && bot.game && typeof bot.game.difficulty === 'string' ? bot.game.difficulty : (bot && bot._difficulty && bot._difficulty.value) || null; return { difficulty: d } } catch { return {} } }
  function approvalFile(key, scope) {
    const t = now()
    if (t - apprAt > 2000) { apprAt = t; try { appr = deps.approvals ? deps.approvals() : (readJson(api.statePath('project-approvals.json'), {}) || {}) } catch { appr = {} } }
    return approvalStatus(appr[key], scope)
  }
  function approvalStatus(e, scope) {
    if (e === 'denied') return e
    if (P.isObj(e) && (e.status === 'granted' || e.status === 'denied')) return e.status === 'granted' && e.scope !== scope ? 'pending' : e.status
    return e === 'pending' ? 'pending' : 'unknown'
  }
  // the structure of a build (is it complete, how far along), with interruption tracked by this layer: a build that was part way when the checkpoint was written, or that has not moved for
  // INTERRUPT_MS, is `interrupted`. Resuming never counts cells itself: the builder compares the world with the design every time (docs/SCHEMATICS.md), so no cell is placed twice.
  function structure(id) {
    let st = null
    try {
      if (Solo.physical(graph.nodes[id])) st = views[graph.nodes[id].site.label]?.structures[id]
      else if (deps.structure) st = deps.structure(id)
      else { const j = bot && bot._schematic && bot._schematic.job && bot._schematic.job(); if (j && (j.room === id || j.id === id)) st = { state: j.state === 'complete' ? 'complete' : 'partial', pct: j.pct } }
    } catch { st = null }
    if (!st) return null
    const t = now(), pr = progress[id]
    if (st.state === 'complete') { if (pr) { delete progress[id]; dirty = true } return { ...st, interrupted: false } }
    if (!pr || (P.isNum(st.pct) && st.pct > pr.pct)) { progress[id] = { pct: P.isNum(st.pct) ? st.pct : (pr ? pr.pct : 0), at: t, restarted: false }; dirty = true; return { ...st, interrupted: false } }
    return { ...st, interrupted: !!pr.restarted || t - pr.at > INTERRUPT_MS }
  }
  function evidence(id) {
    const n = graph.nodes[id]; if (!n || !n.facility) return {}
    const spec = n.facility, st = structure(id)
    const out = { structure: st, facts: deps.facts ? deps.facts(id) : {}, inspection: deps.inspection ? deps.inspection(id) : undefined }
    if (Solo.physical(n)) {
      const e = elig[id], proof = e?.proof
      return { structure: st, liveMs: e?.liveMs || 0, got: proof?.got ?? null,
        facts: id === 'observatory' ? { glassCells: st ? 12 - st.remaining.glass : undefined, skyOpen: proof?.skyOpen }
          : { storageChests: proof ? 1 : undefined } }
    }
    if (spec.outcomeKind && spec.outcomeBuild) {
      const o = ((deps.outcome ? deps.outcome() : readJson(api.statePath('outcome.json'), {})) || {}).builds || {}, b = o[spec.outcomeBuild]
      out.liveMs = b ? (b.liveH || 0) * V.HOUR : 0; out.got = b ? b.got || 0 : 0; out.seen = undefined
    } else {
      const e = elig[id]; out.liveMs = e ? e.liveMs : 0
      out.got = deps.output ? (e && e.base != null ? Math.max(0, deps.output(id) - e.base) : 0) : null     // no counter: unmeasured, never zero
    }
    return out
  }
  const probe = () => ({ count, roadmap, structure, facility: evidence, approval: approvalFile })

  // ---------------------------------------------------------------- planning: what each node will do, and the facts it rests on
  function supports(item) { try { return deps.supports ? !!deps.supports(item) : false } catch { return false } }
  function sourceOf(item, node) {
    if (Object.values(graph.nodes).some(n => Solo.physical(n) && P.closure(graph, n.id).includes(node.id))) return node.via === 'smelt' ? 'smelt' : 'step:project-solo'
    if (deps.sources) return deps.sources(item, node)
    if (node.via === 'smelt') return deps.canSmelt === false ? 'none' : 'smelt'
    if (supports(item)) return 'pursue'
    return STEP_FOR[item] ? 'step:' + STEP_FOR[item] : 'none'
  }
  function factsFor() {
    const f = {}
    for (const n of Object.values(graph.nodes)) {
      if (n.done.k === 'stock') f['src:' + n.done.item] = sourceOf(n.done.item, n)
      if (n.kind === 'build' || n.kind === 'facility') f['site:' + n.id] = n.site ? n.site.pos.join(',') : null
    }
    return f
  }
  function planner(n, facts) {
    if (n.kind === 'build' || n.kind === 'facility') return { via: 'build', site: n.site, assumes: { ['site:' + n.id]: facts['site:' + n.id] } }
    const key = 'src:' + n.done.item, v = facts[key]
    const via = v === 'pursue' ? 'pursue' : v === 'smelt' ? 'smelt' : typeof v === 'string' && v.startsWith('step:') ? 'step' : 'none'
    return { via, step: via === 'step' ? v.slice(5) : null, assumes: { [key]: v } }
  }

  // ---------------------------------------------------------------- the loop
  function bag() { const b = {}; for (const n of Object.values(graph.nodes)) { for (const k of Object.keys(n.consumes || {})) b[k] = count(k); if (n.done.k === 'stock') b[n.done.item] = count(n.done.item) } return b }
  function accrueTime() {
    const t = now(), e = env(), pos = bot && bot.entity && bot.entity.position
    for (const p of P.liveProjects(graph)) for (const id of P.closure(graph, p.root)) {
      const n = graph.nodes[id]; if (n.kind !== 'facility' || !n.facility || (n.facility.outcomeKind && n.facility.outcomeBuild)) continue
      const st = structure(id)
      if (!elig[id]) { elig[id] = { liveMs: 0, base: null, lastAt: null, eligible: false }; dirty = true }
      const entry = elig[id]
      if (Solo.physical(n)) {
        if (st?.state !== 'complete') { entry.liveMs = 0; entry.eligible = false; delete entry.proof }
        continue
      }
      const complete = !!st && st.state === 'complete'
      if (complete && entry.base == null && deps.output) { entry.base = deps.output(id); dirty = true }
      const near = !n.site || !pos || Math.hypot(pos.x - n.site.pos[0], pos.z - n.site.pos[2]) <= n.facility.range
      const open = n.facility.gates.every(g => !g.in.includes(e[g.key]))
      const before = entry.liveMs
      V.accrue(entry, { now: t, online: !!pos, near, complete, open })
      if (entry.liveMs !== before) dirty = true
    }
  }
  function refresh(force) {
    const t = now()
    if (!force && ev && t - evAt < EVERY_MS) return ev
    evAt = t
    const r = P.replan(graph, factsFor(), planner)
    if (r.replanned.length) { graph = r.graph; X.stats.replans++; dirty = true; X.events.push({ at: t, kind: 'replan', nodes: r.replanned.slice(0, 8) }) }
    views = {}
    if (process.env.AUTOPILOT_PROJECT_EXECUTE === 'on' && X.mode() === 'on' && bot?.game?.dimension === 'overworld') {
      for (const p of P.liveProjects(graph)) {
        const n = graph.nodes[p.root]
        if (Solo.physical(n) && ['observatory', 'mining-base'].includes(n.id)) views[n.site.label] = Solo.inspect(S, n.id, S.v(...n.site.pos))
      }
    }
    accrueTime()
    ev = P.evaluate(graph, probe(), { bag: bag(), env: env() })
    // a project whose root is verified done (a facility PRODUCING over its eligible time, never merely built) is finished: its reservations and claims are released with it
    const finished = P.liveProjects(graph).filter(p => ev.projects[p.id] && ev.projects[p.id].state === 'done')
    if (finished.length) {
      for (const p of finished) {
        const why = 'verified: ' + ((ev.states[p.root] && ev.states[p.root].why) || 'its predicate holds')
        const r = P.finish(graph, p.id, 'done', why, t)
        if (r.ok) { graph = r.graph; X.events.push({ at: t, kind: 'project-done', project: p.id, why: why.slice(0, 160) }); note(`projects: ${p.id} done (${why.slice(0, 120)})`) }
      }
      for (const id of Object.keys(lastStates)) if (!graph.nodes[id]) delete lastStates[id]
      for (const id of Object.keys(elig)) if (!graph.nodes[id]) delete elig[id]
      for (const id of Object.keys(progress)) if (!graph.nodes[id]) delete progress[id]
      dirty = true; ev = P.evaluate(graph, probe(), { bag: bag(), env: env() })
    }
    // say what changed, once: a state change of a node worth knowing about is a note and an event; the checkpoint follows
    for (const [id, s] of Object.entries(ev.states)) {
      if (lastStates[id] === s.state) continue
      const prev = lastStates[id]; lastStates[id] = s.state; dirty = true
      if (['awaiting-approval', 'blocked', 'building', 'warming', 'unmeasured', 'broken', 'done'].includes(s.state) || prev === 'broken') {
        X.events.push({ at: t, kind: 'state', node: id, from: prev || null, to: s.state, why: (s.why || '').slice(0, 160) })
        note(`projects: ${id} ${prev ? prev + ' -> ' : ''}${s.state}${s.why ? ' (' + s.why.slice(0, 120) + ')' : ''}`)
      }
    }
    while (X.events.length > 40) X.events.shift()
    if (dirty) save(force)
    return ev
  }
  // pursue.js asks this before its own goal list: the next ready stock leaf that pursue can source (and only that), as [item, qty]. The picker has already put survival, sleep and free time
  // first, and an approval, a block or a quiet world offers nothing.
  X.pursueGoal = () => {
    const m = X.mode()
    if (m === 'off') return null
    try {
      load()
      if (!P.liveProjects(graph).length) return null
      const e = refresh(), nx = P.next(graph, e, { via: 'pursue' })
      X.last = { at: now(), mode: m, leaf: nx.leaf, why: nx.why }
      X.faults = 0
      if (m !== 'on' || !nx.leaf || !nx.leaf.item || !(nx.leaf.qty > 0)) return null
      X.stats.offered++
      return [nx.leaf.item, nx.leaf.qty]
    } catch (e) { X.fault(e); return null }
  }
  // Reservations survive a temporarily ineligible step, a missing permit and
  // a restart. Only the executor below can turn a reservation into authority.
  function soloRoots() {
    if (process.env.AUTOPILOT_PROJECT_EXECUTE !== 'on' || X.mode() !== 'on') return []
    load()
    return P.liveProjects(graph).filter(p => !p.agents.length && (!p.owner || p.owner === identity().player))
      .map(p => graph.nodes[p.root]).filter(Solo.physical)
  }
  X.inField = () => soloRoots().length > 0
  X.fieldBill = () => Solo.supplies(S, soloRoots())

  // A solo permit cannot assign joint work, move a site or replace the graph's approvals.
  X.soloStep = Solo.make(G, S, () => {
    if (X.mode() !== 'on' || bot.game.dimension !== 'overworld') return null
    load()
    const id = identity(), permit = readJson(api.statePath('project-solo.json'))
    if (readonly || !id.world || !id.player || permit?.world !== id.world || permit.player !== id.player ||
        permit.dimension !== 'overworld' || permit.status !== 'granted') return null
    apprAt = flagAt = -1e12
    if (X.mode() !== 'on') return null
    const e = refresh(true), p = graph.projects[permit.project], root = p?.root, n = graph.nodes[root]
    if (!p || p.status !== 'active' || p.agents.length || (p.owner && p.owner !== id.player) ||
        !Solo.physical(n) || n.site.label !== root + ' solo v1' || !['observatory', 'mining-base'].includes(root) ||
        JSON.stringify(n.site.pos) !== JSON.stringify(permit.site)) return null
    if (root === 'mining-base') {
      const [x,y,z] = permit.site
      if (JSON.stringify(permit.storage) !== JSON.stringify([x + 1, y, z + 2])) return null
    }
    const template = T.make(root, { physical: true, site: permit.site })
    for (const raw of template.nodes) {
      const a = graph.nodes[raw.id], expected = P.normNode(raw).node
      if (!a || graph.claims[a.id]) return null
      for (const k of ['site', 'approval', 'consumes', 'needs', 'done', 'facility', 'via']) {
        if (JSON.stringify(a[k]) !== JSON.stringify(expected[k])) return null
      }
      if (!a.approval) continue
      const k = a.approval.key, scope = P.scopeOf(a), status = approvalFile(k, scope)
      if (status === 'denied' || (status !== 'granted' && p.approved[k]?.scope !== scope)) return null
    }
    const key = JSON.stringify([permit, p.createdAt])
    const deposit = root === 'mining-base' && receipt?.project === p.id && receipt.createdAt === p.createdAt &&
      (receipt.got === 1 || receipt.pending === true) && JSON.stringify(receipt.site) === JSON.stringify(permit.site) ? receipt : null
    return { root, permit, key, now, deposit, origin: S.v(...permit.site), alloc: e.alloc, view: views[n.site.label],
      prepareDeposit(before, bagBefore) {
        const previous = receipt
        receipt = { project: p.id, createdAt: p.createdAt, site: permit.site, pending: true, before, bagBefore }
        if (save(true)) return true
        receipt = previous
        return false
      },
      start() { elig[root].eligible = false },
      record(proof) {
        const entry = elig[root]
        if (now() - entry.lastAt > 2000) entry.eligible = false
        entry.proof = { ...proof }
        V.accrue(entry, { now: now(), online: true, near: true, complete: true, open: proof.skyOpen !== false })
        receipt = { project: p.id, createdAt: p.createdAt, site: permit.site, ...proof, liveMs: entry.liveMs }
        dirty = true
        refresh(true)
        return graph.projects[p.id]?.status === 'done'
      } }
  }, api)
  X.tick = () => { if (X.mode() === 'off') return null; try { load(); if (P.liveProjects(graph).length) refresh() } catch (e) { X.fault(e) } return null }
  X.bind = (b) => { Object.assign(deps, b); return X }

  // ---------------------------------------------------------------- hand control (the eval channel, a test, a human's word) and the stable interface
  function apply(r) { if (!r || !r.ok) return r || { ok: false, why: 'failed' }; if (readonly) return { ok: false, why: 'the checkpoint was written by newer code: read-only' }; graph = r.graph; ev = null; dirty = true; save(true); return r }
  const guard = (fn) => (...a) => { if (X.mode() === 'off') return { ok: false, why: 'projects are off' }; load(); return fn(...a) }
  X.begin = guard((name, opt = {}) => {
    const spec = T.make(name, opt); if (!spec) return { ok: false, why: 'unknown project ' + name }
    return apply(P.addProject(graph, spec, now()))
  })
  X.addSpec = guard((spec) => apply(P.addProject(graph, spec, now())))
  X.grant = guard((pid, key, by) => { const p = graph.projects[pid], n = p && P.closure(graph, p.root).map(i => graph.nodes[i]).find(x => x.approval && x.approval.key === key); return apply(P.grant(graph, pid, key, by, n ? P.scopeOf(n) : null, now())) })
  X.revoke = guard((pid, key) => apply(P.revoke(graph, pid, key)))
  X.decline = guard((pid, why) => apply(P.decline(graph, pid, why, now())))
  X.cancel = guard((pid, why) => apply(P.finish(graph, pid, 'cancelled', why || 'cancelled', now())))
  X.pause = guard((pid, why) => apply(P.finish(graph, pid, 'paused', why || 'paused', now())))
  X.resume = guard((pid) => apply(P.finish(graph, pid, 'active', '', now())))
  X.complete = guard((pid) => apply(P.finish(graph, pid, 'done', 'verified', now())))
  // the joint-project interface (#464): the same pure operations, applied to this graph and checkpointed
  X.joint = {
    VERSION: J.VERSION,
    view: (agent) => { if (X.mode() === 'off') return null; load(); return J.view(graph, refresh(true), agent) },
    claim: guard((pid, node, agent) => apply(J.claim(graph, pid, node, agent, now()))),
    release: guard((node, agent) => apply(J.release(graph, node, agent))),
    releaseAgent: guard((agent) => apply(J.releaseAgent(graph, agent))),
    handoff: guard((pid, rec) => apply(J.handoff(graph, pid, rec, now()))),
    attest: guard((pid, node, by, ok, text) => apply(J.attest(graph, pid, node, by, ok, text, now()))),
    inspected: (pid, node) => J.inspected(graph, pid, node),
    next: (agent) => { if (X.mode() === 'off') return null; load(); return P.next(graph, refresh(), { agent }) },
  }
  X.reserved = () => { if (X.mode() === 'off') return {}; try { load(); return { ...refresh().alloc.byItem } } catch { return {} } }
  // Explicit local inspection only. Never load, refresh or advance a project for a review.
  X.pathReview = () => {
    try {
      const travel = api.nav?.travel
      if (!loaded || readonly || !travel?.pathReviewEnabled?.() || X.mode() !== 'on' ||
          identity().world !== travel.world.id || identity().player !== travel.player) return null
      let votes
      try {
        votes = deps.approvals ? deps.approvals() : JSON.parse(fs.readFileSync(api.statePath('project-approvals.json'), 'utf8'))
      } catch (e) { if (e.code !== 'ENOENT') return null; votes = {} }
      if (!P.isObj(votes) || approvalStatus(votes['path-review']) === 'denied') return null
      const sites = []
      for (const p of Object.values(graph.projects)) {
        if (p.status !== 'active' || p.agents.length || (p.owner && p.owner !== travel.player)) continue
        const n = graph.nodes[p.root], pos = (n.plan?.site || n.site)?.pos
        if (!n.approval || !Array.isArray(pos) || pos.length !== 3 || !pos.every(Number.isFinite)) continue
        const key = n.approval.key, scope = P.scopeOf(n)
        const vote = approvalStatus(votes[key], scope)
        if (vote !== 'denied' && (vote === 'granted' || p.approved[key]?.scope === scope)) sites.push(pos)
      }
      return sites.length ? require('../nav/travel/review').choose({ net: travel.net, sites, bot, now: now() }) : null
    } catch { return null }
  }
  X.status = () => {
    const m = X.mode()
    if (m === 'off') return { mode: 'off', tripped: X.tripped }
    try {
      load(); const e = refresh(true)
      return {
        mode: m, tripped: X.tripped, report: X.report, receipt, stats: { ...X.stats }, last: X.last, events: X.events.slice(-12), readonly,
        projects: Object.values(graph.projects).map(p => ({ id: p.id, title: p.title, origin: p.origin, status: p.status, state: (e.projects[p.id] || {}).state || p.status, why: p.why, awaiting: (e.projects[p.id] || {}).awaiting || [], blocked: (e.projects[p.id] || {}).blocked || [] })),
        nodes: Object.fromEntries(Object.entries(e.states).map(([id, s]) => [id, { state: s.state, why: s.why, who: s.who, planVersion: s.planVersion, have: s.have, want: s.want }])),
        reserved: e.alloc.byItem, short: e.alloc.short,
      }
    } catch (err) { X.fault(err); return { mode: m, error: String(err && err.message) } }
  }
  X._graph = () => graph
  return X
}
module.exports.STEP_FOR = STEP_FOR
