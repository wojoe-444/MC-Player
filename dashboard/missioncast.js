// Missions page, server side (issue #459, roadmap #439 R3): one read-only view per agent of what it is trying to do, where it knows how to go, what it decided and why,
// how sure it is, what it has promised and what is still broken. dashboard/server.js serves it as GET /api/missions. Nothing here writes, moves or asks a bot anything.
//
//   buildMissions({ bots, now, ... }) -> { v, at, bots: { <id>: view } }
//
// Every source is a file a bot already writes (brain/state/...): the heartbeat (views/latest.json), the mission checkpoint (#444), the retry checkpoint (#445), the decision trace (#441/#458),
// the world map (#448), the travel network (#449) and the experience memory (#450). Honesty rules (docs/MISSIONS-VIEW.md):
//   * a missing file is `unknown`, never "nothing happened"; an unreadable or newer-format file says so; an old file is `stale`, with its age
//   * when the bot's heartbeat is old, every "active" is reported as `lastKnown`: the page shows a record, not the present
//   * only fields named here leave this module (an allow-list, not a filter): chat, credentials, model reasoning, private promises and told facts, absolute paths and contact details never do
//   * a belief change is only linked to a decision by something checkable (same step, or a time window) and says which; no link is "none recorded", not "no change"
'use strict'
const fs = require('fs')
const path = require('path')
const replay = require('../brain/contracts/replay')
const sanitize = require('../brain/contracts/sanitize')

const VERSION = 1
const MIN = 60e3, HOUR = 3600e3, DAY = 24 * HOUR
const T = {
  live: 150e3,                // heartbeat: the same line the other pages use
  silent: 20 * MIN,           // past this the agent is `offline`, between is `stale`
  checkpointActive: 5 * MIN,  // an active mission is saved at least every 30 s while the bot plays; much older than this and the file is not describing now
  trace: 30 * MIN,
  readCap: 24 * 1024 * 1024,  // a bigger JSON file is reported, not parsed
  traceTail: 1024 * 1024,     // the newest part of trace.jsonl that is read
}
const LIMIT = { chains: 40, timeline: 60, nodes: 60, edges: 90, hazards: 24, resources: 14, beliefs: 8, failures: 20, promises: 20, history: 8, tree: 24, topBeliefs: 10 }
const BELIEF_WINDOW = 10 * MIN                         // a belief that changed this soon after a chain ended is shown with that chain (as `time`)
const STALE_CONF = 0.35, EXPIRE_CONF = 0.08            // the same lines the stores use
const FACT_HALF = 14 * DAY, STATUS_HALF = 30 * DAY, PROC_HALF = 30 * DAY, EP_HALF = 30 * DAY
const WORLD_HALF = { ore: 14 * DAY, wood: 3 * DAY, crop: 6 * HOUR, fluid: 30 * DAY, hazard: 7 * DAY, container: 3 * DAY, station: 14 * DAY, bed: 14 * DAY, place: 30 * DAY, death: 7 * DAY, mob: 3 * MIN, leg: 14 * DAY }

// ------------------------------------------------------------------ small helpers
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x)
const isNum = (x) => typeof x === 'number' && Number.isFinite(x)
const ms = (x) => (isNum(x) ? x : typeof x === 'string' && Number.isFinite(Date.parse(x)) ? Date.parse(x) : null)
const PATHISH = /(?:[A-Za-z]:[\\/][^\s"']*|\\\\[^\s"']+|\/(?:Users|home|var|tmp|mnt|opt|etc)\/[^\s"']*)/g
function txt(s, n = 120) {                              // any string that leaves this module: redacted (secrets, contact details, private lines), path-free, cut
  if (s == null) return null
  const r = sanitize.redact(typeof s === 'string' || isNum(s) ? String(s) : '', n, { dropped: 0 }).replace(PATHISH, '[path]')
  return r || null
}
const obj = (v, o) => (isObj(v) ? sanitize.clean(v, { dropped: 0 }, 0, o || { maxStr: 60, maxKeys: 12, maxArr: 6, maxDepth: 2 }) : null)
const age = (now, t) => (isNum(t) ? Math.max(0, now - t) : null)
const r1 = (x) => (isNum(x) ? Math.round(x * 10) / 10 : null)
const r2 = (x) => (isNum(x) ? Math.round(x * 100) / 100 : null)
const effConf = (cf, t, now, hl) => (isNum(cf) && isNum(t) ? cf * Math.pow(0.5, Math.max(0, now - t) / hl) : null)
const confState = (c) => (c == null ? 'unknown' : c < EXPIRE_CONF ? 'expired' : c < STALE_CONF ? 'stale' : 'fresh')
const pos3 = (p) => (Array.isArray(p) && p.length >= 3 && p.slice(0, 3).every(isNum) ? p.slice(0, 3).map(Math.round) : null)
const posObj = (p) => (isObj(p) && isNum(p.x) && isNum(p.z) ? { x: Math.round(p.x), y: isNum(p.y) ? Math.round(p.y) : null, z: Math.round(p.z) } : null)

// ------------------------------------------------------------------ reading files: bounded, tolerant, cached by (size, mtime); the state says what was found
const cache = new Map()
function readJson(file) {
  let st
  try { st = fs.statSync(file) } catch { return { state: 'missing', v: null, mtime: null, file } }
  if (!st.isFile()) return { state: 'missing', v: null, mtime: null, file }
  if (st.size > T.readCap) return { state: 'too-large', v: null, mtime: st.mtimeMs, file }
  const c = cache.get(file)
  if (c && c.m === st.mtimeMs && c.s === st.size) return c.r
  let r
  try { r = { state: 'ok', v: JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')), mtime: st.mtimeMs, file } } catch { r = { state: 'unreadable', v: null, mtime: st.mtimeMs, file } }
  if (cache.size > 64) cache.clear()
  cache.set(file, { m: st.mtimeMs, s: st.size, r })
  return r
}
function readTail(file, cap) {
  let st, fd
  try { st = fs.statSync(file) } catch { return { state: 'missing', text: '', mtime: null, truncated: false } }
  try {
    fd = fs.openSync(file, 'r')
    const len = Math.min(st.size, cap), buf = Buffer.alloc(len)
    fs.readSync(fd, buf, 0, len, st.size - len)
    let text = buf.toString('utf8'); const truncated = st.size > cap
    if (truncated) text = text.slice(text.indexOf('\n') + 1)         // the first line is cut in the middle
    return { state: 'ok', text, mtime: st.mtimeMs, truncated }
  } catch { return { state: 'unreadable', text: '', mtime: st.mtimeMs, truncated: false } } finally { if (fd !== undefined) try { fs.closeSync(fd) } catch {} }
}
const dirs = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => path.join(d, e.name)) } catch { return [] } }
const files = (d, re) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter(e => e.isFile() && re.test(e.name)).map(e => path.join(d, e.name)) } catch { return [] } }

// The stores keep one file per world and player: <root>/<world>/<player>.json. Pick the newest one whose header names THIS player; never another player's.
function pickStoreFile(candidates, { kind, player }) {
  const want = String(player || '').toLowerCase()
  const found = []
  for (const f of candidates) {
    const r = readJson(f)
    if (r.state !== 'ok' || !isObj(r.v) || r.v.kind !== kind) { if (r.state !== 'ok' && r.state !== 'missing') found.push({ r, ok: false }); continue }
    if (String(r.v.player || '').toLowerCase() !== want) continue
    found.push({ r, ok: true, updated: ms(r.v.updated) || r.mtime || 0 })
  }
  const good = found.filter(x => x.ok).sort((a, b) => b.updated - a.updated)
  if (good.length) return { r: good[0].r, others: good.length - 1, problem: null }
  const bad = found.find(x => !x.ok)
  return { r: bad ? bad.r : { state: 'missing', v: null, mtime: null }, others: 0, problem: bad ? bad.r.state : null }
}

// ------------------------------------------------------------------ the agent: heartbeat and what the page may say about "now"
function heartbeat(b, now) {
  const r = readJson(path.join(b.dir, 'brain', 'state', 'views', 'latest.json'))
  if (r.state !== 'ok' || !isObj(r.v)) return { state: r.state === 'missing' ? 'unknown' : 'unknown', at: null, ageMs: null, note: r.state === 'missing' ? 'no status file: nothing says whether this agent is running' : `status file ${r.state}`, status: null }
  const at = ms(r.v.at) || r.mtime
  const a = age(now, at)
  const state = a == null ? 'unknown' : a <= T.live ? 'live' : a <= T.silent ? 'stale' : 'offline'
  const note = state === 'live' ? null : state === 'stale' ? 'no fresh status; what follows may be behind' : 'no status for a long time; what follows is the last record, not the present'
  return { state, at, ageMs: a, note, status: r.v }
}

// ------------------------------------------------------------------ predicates as words (the mission's "done" is data)
function predText(p, depth = 0) {
  if (!isObj(p) || depth > 3) return 'unknown condition'
  switch (p.k) {
    case 'delivered': return `${p.gte} iron delivered home and smelted`
    case 'count': return `${(p.items || []).join(' + ')} at least ${p.gte}`
    case 'tier': return `${p.tool} tier at least ${p.gte}`
    case 'food': return `food units at least ${p.gte}`
    case 'slots': return `${p.gte} free slots`
    case 'home': return `within ${p.within} blocks of the bed`
    case 'all': return (p.of || []).map(x => predText(x, depth + 1)).join(' and ')
    case 'any': return (p.of || []).map(x => predText(x, depth + 1)).join(' or ')
    default: return 'unknown condition'
  }
}
const BUDGET_LABEL = { ms: 'active time', runs: 'step runs', interrupts: 'interruptions', fails: 'failures in a row', noProgress: 'runs without progress' }

// ------------------------------------------------------------------ mission checkpoint (brain/state/autopilot-missions.json)
function missionView(b, now, hb) {
  const src = readJson(path.join(b.dir, 'brain', 'state', 'autopilot-missions.json'))
  const base = { source: { name: 'missions', state: src.state, mtime: src.mtime, ageMs: age(now, src.mtime) } }
  if (src.state !== 'ok' || !isObj(src.v)) return { ...base, state: 'unknown', claim: 'unknown', history: [], note: src.state === 'missing' ? 'no mission checkpoint: missions are off, or this agent has never started one' : `mission checkpoint ${src.state}` }
  if (isNum(src.v.v) && src.v.v > 1 && !/^[01]$/.test(String(src.v.v))) base.source.note = `written by a newer format (v${src.v.v}); shown as far as it is understood`
  let normalize = null; try { normalize = require('../brain/autopilot/mission').normalize } catch {}
  const missions = [], dropped = []
  for (const raw of Array.isArray(src.v.missions) ? src.v.missions.slice(0, 40) : []) {
    const n = normalize ? normalize(raw, now) : { why: 'validator unavailable' }
    if (n.mission) missions.push(n.mission); else dropped.push(txt(n.why, 60))
  }
  const savedAt = ms(src.v.savedAt) || src.mtime
  const roots = missions.filter(m => !m.parent)
  const root = roots.find(m => m.status === 'active') || roots.find(m => m.status === 'paused') || null
  const history = (Array.isArray(src.v.history) ? src.v.history : []).filter(isObj).slice(-LIMIT.history).reverse()
    .map(h => ({ id: txt(h.id, 40), kind: txt(h.kind, 40), status: txt(h.status, 16), why: txt(h.why, 140), at: ms(h.at) }))
  const savedAge = age(now, savedAt)
  const live = hb.state === 'live'
  // what the page may claim: only a live agent with a recently saved checkpoint is `current`
  const claim = !root ? 'idle' : !live ? 'lastKnown' : savedAge != null && savedAge > T.checkpointActive && root.status === 'active' ? 'stale' : 'current'
  const out = { ...base, state: root ? 'present' : 'none', claim, savedAt, savedAgeMs: savedAge, dropped: dropped.length, droppedWhy: dropped.slice(0, 3), history, backoff: Object.keys(isObj(src.v.backoff) ? src.v.backoff : {}).slice(0, 8) }
  if (!root) return { ...out, note: 'no mission is active in the checkpoint' }
  const kids = missions.filter(m => m.parent === root.id || missions.some(p => p.id === m.parent && p.parent === root.id))
  const node = (m, depth) => ({ id: m.id, parent: m.parent, depth, kind: txt(m.kind, 40), title: txt(m.title, 80), status: m.status, phase: m.phase, done: predText(m.done), steps: m.steps.slice(0, 6), why: txt(m.why, 120), pausedBy: m.pausedBy ? txt(m.pausedBy, 24) : null })
  const tree = [node(root, 0)]
  const walk = (parentId, depth) => { for (const m of kids.filter(k => k.parent === parentId).slice(0, LIMIT.tree)) { if (tree.length >= LIMIT.tree) return; tree.push(node(m, depth)); walk(m.id, depth + 1) } }
  walk(root.id, 1)
  const budget = Object.entries(BUDGET_LABEL).map(([k, label]) => ({ key: k, label, used: root.spent[k] != null ? root.spent[k] : 0, limit: root.budget[k] })).filter(x => isNum(x.limit) && x.limit > 0)
  const trip = root.trip ? { stage: root.trip.stage, cargo: root.trip.cargo, delivered: root.trip.delivered, baseline: root.trip.baseline, at: root.trip.at } : null
  const target = root.done && root.done.k === 'delivered' ? root.done.gte : null
  return {
    ...out, id: root.id, kind: txt(root.kind, 40), title: txt(root.title, 100), motivation: txt(root.motivation, 200), status: root.status, phase: root.phase, pausedBy: root.pausedBy ? txt(root.pausedBy, 24) : null, why: txt(root.why, 160),
    done: predText(root.done), progress: target ? { done: trip ? trip.delivered : 0, of: target, unit: 'iron delivered' } : null, trip,
    created: root.created, updated: root.updated, deadline: root.deadline, deadlineMs: root.deadline != null ? root.deadline - now : null, deadlinePassed: root.deadline != null && now > root.deadline,
    budget, deaths: root.spent.deaths || 0, interruptions: root.spent.interrupts || 0, displaced: root.spent.displaced || 0, ep: root.ep, resume: root.resume ? { step: root.resume.step, phase: root.resume.phase, at: root.resume.at } : null, tree,
  }
}

// ------------------------------------------------------------------ the decision trace (brain/state/runlog/trace.jsonl): chains with their alternatives and results
function readTrace(b, now) {
  const tail = readTail(path.join(b.dir, 'brain', 'state', 'runlog', 'trace.jsonl'), T.traceTail)
  const base = { name: 'trace', state: tail.state, mtime: tail.mtime, ageMs: age(now, tail.mtime) }
  if (tail.state !== 'ok') return { source: base, records: [], skippedLines: 0 }
  const records = []; let bad = 0
  for (const line of tail.text.split('\n')) { if (!line.trim()) continue; try { const j = JSON.parse(line); if (isObj(j)) records.push(j); else bad++ } catch { bad++ } }
  if (!records.length) base.state = 'empty'
  return { source: { ...base, note: tail.truncated ? 'only the newest 1 MB was read' : null }, records, skippedLines: bad }
}

// ------------------------------------------------------------------ belief stores (experience memory, world map): read, aged, and turned into short checkable lines
function readExperience(b, player) {
  const root = path.join(b.dir, 'brain', 'state', 'memory', 'consolidate')
  return pickStoreFile(dirs(root).flatMap(d => files(d, /\.json$/)), { kind: 'experience-memory', player })
}
function readWorld(b, player) {
  const root = path.join(b.dir, 'brain', 'state', 'memory', 'world')
  return pickStoreFile(dirs(root).flatMap(d => files(d, /\.json$/)), { kind: 'world-memory', player })
}
function readTravel(b, player) {
  const root = path.join(b.dir, 'brain', 'state', 'memory', 'travel')
  return pickStoreFile(dirs(root).flatMap(d => dirs(d)).flatMap(d => files(d, /^travel-network\.json$/)), { kind: 'travel-network', player })
}
const storeSource = (name, pick, now) => {
  const s = { name, state: pick.r.state, mtime: pick.r.mtime, ageMs: age(now, pick.r.mtime) }
  if (pick.r.state === 'missing' && pick.problem) s.state = pick.problem
  if (pick.r.state === 'ok' && isNum(pick.r.v.v) && pick.r.v.v > 1) s.note = `newer format (v${pick.r.v.v}), read-only`
  else if (pick.others) s.note = `${pick.others} other world file${pick.others === 1 ? '' : 's'} for this player not shown`
  return s
}

const evText = (e) => (isObj(e) ? { at: ms(e.at), src: txt(e.src, 16), kind: txt(e.k, 24), text: txt(e.text, 140) } : null)

// beliefs of the experience store that a person may see (private ones are counted, never quoted)
function experienceBeliefs(exp, now) {
  const D = exp && exp.v
  const out = { facts: [], lessons: [], episodes: [], changes: [], hiddenPrivate: 0 }
  if (!isObj(D)) return out
  const vis = (r) => !!r && r.vis === 'public' && r.src !== 'told'
  for (const f of Object.values(isObj(D.facts) ? D.facts : {})) {
    if (!isObj(f)) continue
    if (!vis(f)) { out.hiddenPrivate++; continue }
    const c = effConf(f.cf, ms(f.t), now, f.attr === 'status' ? STATUS_HALF : FACT_HALF)
    out.facts.push({ id: txt(f.id, 24), subject: txt(f.subject, 60), attr: txt(f.attr, 24), value: txt(typeof f.value === 'string' ? f.value : JSON.stringify(f.value), 60), why: txt(f.why, 120), src: txt(f.src, 12), n: f.n | 0, at: ms(f.t), conf: r2(c), state: confState(c), disputed: !!f.disputed, evidence: (Array.isArray(f.ev) ? f.ev : []).slice(-3).map(evText).filter(Boolean) })
  }
  for (const p of Object.values(isObj(D.procedures) ? D.procedures : {})) {
    if (!isObj(p)) continue
    if (!vis(p)) { out.hiddenPrivate++; continue }
    const c = effConf(p.cf, ms(p.t), now, PROC_HALF)
    out.lessons.push({ id: txt(p.id, 24), subject: txt(p.subject, 60), near: txt(p.near, 40), advice: txt(p.advice || p.why, 140), status: txt(p.status, 12), n: p.n | 0, at: ms(p.t), conf: r2(c), state: confState(c), evidence: (Array.isArray(p.ev) ? p.ev : []).slice(-3).map(evText).filter(Boolean) })
  }
  for (const e of Object.values(isObj(D.episodes) ? D.episodes : {})) {
    if (!isObj(e)) continue
    if (!vis(e)) { out.hiddenPrivate++; continue }
    out.episodes.push({ id: txt(e.id, 24), subject: txt(e.subject, 60), near: txt(e.near, 40), outcome: txt(e.outcome, 16), why: txt(e.why, 120), n: e.n | 0, at: ms(e.t), t0: ms(e.t0), conf: r2(effConf(0.9, ms(e.t), now, EP_HALF)), evidence: (Array.isArray(e.ev) ? e.ev : []).slice(-3).map(evText).filter(Boolean) })
  }
  const factByKey = new Map(Object.values(isObj(D.facts) ? D.facts : {}).filter(isObj).map(f => [f.key, f]))
  for (const c of (Array.isArray(D.contradictions) ? D.contradictions : []).slice(0, 60)) {
    if (!isObj(c)) continue
    const f = factByKey.get(c.key)
    if (!vis(f) || c.by === 'told' || c.rule === 'late-refused') { out.hiddenPrivate++; continue }
    // Historical values carry no independent visibility marker.
    out.changes.push({ at: ms(c.t), key: txt(c.key, 80), by: txt(c.by, 12), rule: txt(c.rule, 24), rejected: c.rejected === true })
  }
  out.facts.sort((a, b) => (b.at || 0) - (a.at || 0)); out.lessons.sort((a, b) => (b.at || 0) - (a.at || 0)); out.episodes.sort((a, b) => (b.at || 0) - (a.at || 0))
  return out
}

function promisesOf(exp, now) {
  const D = exp && exp.v
  if (!isObj(D) || !isObj(D.promises)) return null
  const list = Object.values(D.promises).filter(isObj)
  const shared = list.filter(p => p.vis === 'shared'), priv = list.filter(p => p.vis !== 'shared')
  const view = (p) => ({ id: txt(p.id, 24), text: txt(p.text, 160), to: txt(p.to, 40), made: ms(p.made), due: ms(p.due), status: txt(p.status, 12), overdue: p.status === 'open' && ms(p.due) != null && now > ms(p.due), closed: ms(p.closed), why: txt(p.why, 140), evidence: (Array.isArray(p.ev) ? p.ev : []).slice(-2).map(evText).filter(Boolean) })
  const order = { open: 0, broken: 1, kept: 2, released: 3 }
  return { shared: shared.map(view).sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || (a.due || Infinity) - (b.due || Infinity)).slice(0, LIMIT.promises), privateOpen: priv.filter(p => p.status === 'open').length, privateTotal: priv.length }
}

function worldCorrections(world) {
  const D = world && world.v
  if (!isObj(D) || !Array.isArray(D.corrections)) return []
  return D.corrections.filter(isObj).filter(c => c.rejected !== true && c.by !== 'told' && c.beforeBy !== 'told').slice(-60).map(c => ({ at: ms(c.t), key: txt(String(c.key || '').replace(/^[a-z_]+\|/, ''), 40), was: txt(c.was, 30), now: txt(c.now, 30), by: txt(c.by, 12), kind: txt(c.kind, 16) }))
}

// ------------------------------------------------------------------ chains: evidence -> decision -> result -> belief
function chainsOf(records, mission, belief, worldChanges, beliefStoresReadable, now) {
  const ep = new Map(); const epMeta = new Map()
  for (const r of records) { if (r && typeof r.cid === 'string' && typeof r.ep === 'string' && r.ev !== 'episode') ep.set(r.cid, r.ep); if (r && r.ev === 'episode' && typeof r.cid === 'string') { const m = epMeta.get(r.cid) || {}; if (r.phase === 'start') { m.name = r.name; m.goal = r.goal } if (r.phase === 'end') { m.status = r.status; m.why = r.why } epMeta.set(r.cid, m) } }
  const rec = replay.reconstruct(records)
  const chains = rec.chains.slice(-LIMIT.chains)
  const resumedBy = new Map(rec.chains.filter(c => c.resumes).map(c => [c.resumes, c.cid]))
  return chains.map(c => {
    const start = ms(c.at), end = ms(c.end) || start
    const beliefs = []
    const act = c.action ? `step:${String(c.action).toLowerCase()}` : null
    const inWin = (t) => t != null && start != null && t >= start - 1000 && t <= (end || start) + BELIEF_WINDOW
    if (c.outcome || c.interruptions.length) {
      for (const e of belief.episodes) if (act && String(e.subject).toLowerCase() === act && inWin(e.at)) beliefs.push({ kind: 'episode', link: 'step', at: e.at, text: `${e.outcome || 'event'} on ${e.subject}${e.near ? ' near ' + e.near : ''}: ${e.why || 'no reason recorded'}`, count: e.n, conf: e.conf, evidence: e.evidence })
      for (const l of belief.lessons) if (act && String(l.subject).toLowerCase() === act && inWin(l.at)) beliefs.push({ kind: 'lesson', link: 'step', at: l.at, text: `${l.status === 'revoked' ? 'lesson revoked' : 'lesson'}: ${l.advice || l.subject}`, count: l.n, conf: l.conf, state: l.state, evidence: l.evidence })
      for (const x of belief.changes) {
        if (x.rejected || !inWin(x.at)) continue
        const byStep = act && x.key && String(x.key).toLowerCase().includes(act)
        beliefs.push({ kind: 'change', link: byStep ? 'step' : 'time', at: x.at, text: `${x.key} changed`, rule: x.rule, by: x.by })
      }
      for (const x of worldChanges) if (inWin(x.at)) beliefs.push({ kind: 'map', link: 'time', at: x.at, text: `map ${x.key || 'cell'}: ${x.was} -> ${x.now}`, by: x.by })
    }
    beliefs.sort((a, b) => (a.link === b.link ? 0 : a.link === 'step' ? -1 : 1) || (a.at || 0) - (b.at || 0))
    const beliefState = !c.outcome && !c.interruptions.length ? 'pending' : !beliefStoresReadable ? 'unknown' : beliefs.length ? 'recorded' : 'none-recorded'
    const alt = c.alternatives
    return {
      cid: txt(c.cid, 32), ep: ep.get(c.cid) || null, at: start, end, ageMs: age(now, end),
      action: txt(c.action, 60), by: txt(c.by, 40), goal: txt(c.goal, 80), planner: txt(c.planner, 16), why: txt(c.why, 160), resumes: txt(c.resumes, 32), resumedBy: resumedBy.get(c.cid) || null,
      status: c.status, mission: !!(mission && mission.ep && ep.get(c.cid) === mission.ep),
      evidence: { observedBy: txt(c.observedBy, 40), facts: obj(c.facts), complete: !!c.facts },
      alternatives: alt ? {
        candidates: alt.candidates.slice(0, 8).map(x => ({ id: txt(x.id, 24), action: txt(x.action, 60) })),
        exclusions: alt.exclusions.slice(0, 8).map(x => ({ cand: txt(x.cand, 24), rule: txt(x.rule, 40), why: txt(x.why, 120) })),
        forecasts: alt.forecasts.slice(0, 8).map(x => ({ cand: txt(x.cand, 24), p: isNum(x.p) ? r2(x.p) : null, basis: txt(x.basis, 12), cost: obj(x.cost), gain: obj(x.gain) })),
        selection: alt.selection ? { chosen: txt(alt.selection.chosen, 24), basis: txt(alt.selection.basis, 40), margin: isNum(alt.selection.margin) ? r2(alt.selection.margin) : null, of: alt.selection.of } : null,
      } : null,
      skill: c.skill ? { skill: txt(c.skill.skill, 60), version: c.skill.skillV, expect: obj(c.skill.expect) } : null,
      result: c.outcome ? { status: c.outcome.status, verified: c.outcome.verified, why: txt(c.outcome.why, 160), ms: c.outcome.ms, evidence: obj(c.outcome.evidence) } : null,
      interruptions: c.interruptions.slice(0, 4).map(i => ({ at: ms(i.at), reason: txt(i.reason, 16), by: txt(i.by, 40), resumable: i.resumable, why: txt(i.why, 140) })),
      beliefs: beliefs.slice(0, LIMIT.beliefs), beliefState, gaps: c.gaps.slice(0, 8),
    }
  })
}

// ------------------------------------------------------------------ unresolved failures: held steps, abandoned missions, failed chains nobody has fixed, active lessons
function failuresOf({ retry, mission, chains, belief, now }) {
  const out = []
  const R = retry && retry.v
  if (isObj(R) && Array.isArray(R.keys)) {
    for (const k of R.keys.filter(isObj)) {
      if (k.blocked !== true) continue
      const until = ms(k.until)
      if (until != null && until <= now) continue
      out.push({ kind: 'held-step', id: `hold:${txt(k.step, 30)}`, title: `${txt(k.step, 30)} is on hold`, why: txt(k.reason || k.why, 160), code: txt(k.code, 30), cls: txt(k.cls, 16), fails: k.fails | 0, since: ms(k.since), last: ms(k.at), until, reopensWhen: (Array.isArray(k.watch) ? k.watch : []).slice(0, 4).map(x => txt(x, 40)), reopens: k.reopens | 0 })
    }
  }
  // an ended mission is no longer open once a later mission of the same kind has started
  for (const h of (mission.history || [])) if ((h.status === 'failed' || h.status === 'abandoned') && !(mission.kind === h.kind && mission.created != null && h.at != null && mission.created > h.at)) out.push({ kind: 'mission', id: `mission:${h.id}`, title: `${h.kind || 'mission'} ${h.status}`, why: h.why, last: h.at })
  const successAfter = (action, at) => chains.some(c => c.action === action && c.status === 'success' && (c.at || 0) > (at || 0))
  for (const c of chains) {
    if (!['failure', 'aborted', 'interrupted'].includes(c.status)) continue
    if (c.status === 'interrupted' && c.resumedBy) continue
    if (successAfter(c.action, c.end)) continue
    out.push({ kind: 'chain', id: `chain:${c.cid}`, title: `${c.action || 'decision'} ${c.status}`, why: (c.result && c.result.why) || (c.interruptions[0] && c.interruptions[0].why) || null, last: c.end, cid: c.cid, verified: c.result ? c.result.verified : null })
  }
  for (const l of belief.lessons) if (l.status === 'active') out.push({ kind: 'lesson', id: `lesson:${l.id}`, title: `lesson: ${l.subject}${l.near ? ' near ' + l.near : ''}`, why: l.advice, last: l.at, count: l.n, conf: l.conf, state: l.state })
  // newest first, then cut: a long list must not bury the newest failure
  out.sort((a, b) => (b.last || 0) - (a.last || 0))
  return out.slice(0, LIMIT.failures)
}

// ------------------------------------------------------------------ route knowledge: places, walked legs, verified segments, resource sites, hazards (all as last observed)
function routeView({ world, travel, hb, now }) {
  const W = world.r.v, TV = travel.r.v
  const haveW = isObj(W) && world.r.state === 'ok', haveT = isObj(TV) && travel.r.state === 'ok'
  const base = { sources: { world: storeSource('world', world, now), travel: storeSource('travel', travel, now) } }
  if (!haveW && !haveT) return { ...base, state: 'unknown', note: 'no world map or travel network is readable for this agent', nodes: [], edges: [], hazards: [], resources: [], counts: {}, bounds: null, pos: null }
  const nodes = new Map(), edges = []
  const addNode = (id, n) => { if (!nodes.has(id)) nodes.set(id, n); return nodes.get(id) }
  const key = (x, z) => `p:${Math.round(x)}:${Math.round(z)}`
  const places = []
  if (haveW) for (const [name, p] of Object.entries(isObj(W.places) ? W.places : {})) {
    if (!isObj(p) || p.vis === 'private' || p.kind === 'private' || p.s === 'told' || !isNum(p.x) || !isNum(p.z) || (p.dim && p.dim !== 'overworld')) continue
    const c = effConf(p.cf, ms(p.t), now, WORLD_HALF.place)
    places.push({ id: 'place:' + txt(name, 40), name: txt(name, 40), kind: txt(p.kind, 16), x: Math.round(p.x), y: isNum(p.y) ? Math.round(p.y) : null, z: Math.round(p.z), conf: r2(c), state: confState(c), ageMs: age(now, ms(p.t)), src: txt(p.s, 10) })
  }
  places.sort((a, b) => (b.ageMs == null ? 0 : -b.ageMs) - (a.ageMs == null ? 0 : -a.ageMs))
  for (const p of places.slice(0, LIMIT.nodes)) addNode(p.id, { ...p, source: 'map' })
  const near = (x, z, r = 12) => { let best = null, bd = r; for (const n of nodes.values()) { const d = Math.hypot(n.x - x, n.z - z); if (d <= bd) { bd = d; best = n } } return best }
  const ensure = (x, z, label) => near(x, z) || addNode(key(x, z), { id: key(x, z), name: label || null, kind: 'point', x: Math.round(x), z: Math.round(z), conf: null, state: 'unknown', source: 'leg' })
  if (haveT) {
    const tn = new Map()
    for (const n of Object.values(isObj(TV.nodes) ? TV.nodes : {}).filter(n => isObj(n) && isNum(n.x) && isNum(n.z) && (!n.dim || n.dim === 'overworld')).slice(0, LIMIT.nodes)) {
      const m = n.name ? near(n.x, n.z, 8) : null
      const id = m ? m.id : 'tn:' + txt(n.id, 24)
      tn.set(n.id, addNode(id, { id, name: txt(n.name, 40), kind: txt(n.kind, 12), x: Math.round(n.x), y: isNum(n.y) ? Math.round(n.y) : null, z: Math.round(n.z), conf: null, state: 'unknown', ageMs: age(now, ms(n.t)), source: 'travel', lost: n.lost === true }))
    }
    for (const s of Object.values(isObj(TV.segments) ? TV.segments : {}).filter(isObj).slice(0, LIMIT.edges)) {
      const a = tn.get(s.a), b = tn.get(s.b); if (!a || !b) continue
      const status = s.dead ? 'dead' : s.blocked ? 'blocked' : s.verified ? 'verified' : 'scouted'
      const trips = (s.ok | 0) + (s.fail | 0)
      edges.push({ a: a.id, b: b.id, mode: txt(s.mode, 10), status, trips, ok: s.ok | 0, fail: s.fail | 0, secs: s.ok > 0 && isNum(s.secs) ? r1(s.secs / s.ok) : null, length: isNum(s.length) ? Math.round(s.length) : null, ageMs: age(now, ms(s.last)), source: 'travel' })
    }
  }
  if (haveW) for (const l of (Array.isArray(W.legs) ? W.legs : []).filter(isObj).slice(-LIMIT.edges)) {
    if ((l.dim && l.dim !== 'overworld') || !Array.isArray(l.a) || !Array.isArray(l.b) || !isNum(l.a[0]) || !isNum(l.b[0])) continue
    const a = ensure(l.a[0], l.a[2]), b = ensure(l.b[0], l.b[2])
    if (a.id === b.id || edges.some(e => (e.a === a.id && e.b === b.id) || (e.a === b.id && e.b === a.id))) continue
    const c = effConf(0.75, ms(l.t), now, WORLD_HALF.leg)
    edges.push({ a: a.id, b: b.id, mode: 'walk', status: confState(c) === 'fresh' ? 'walked' : 'stale', trips: l.n | 0, ok: l.ok | 0, fail: Math.max(0, (l.n | 0) - (l.ok | 0)), secs: isNum(l.secs) && l.n ? r1(l.secs / l.n) : null, length: isNum(l.dist) ? Math.round(l.dist) : null, ageMs: age(now, ms(l.t)), source: 'map' })
  }
  const hazards = []
  if (haveW) for (const h of Object.values(isObj(W.hazards) ? W.hazards : {})) {
    if (!isObj(h) || !isNum(h.x) || !isNum(h.z) || (h.dim && h.dim !== 'overworld') || h.ttl != null) continue     // a mob sighting (it has a ttl) lapses in minutes: not a map feature
    const c = effConf(h.cf, ms(h.t), now, WORLD_HALF.hazard)
    hazards.push({ kind: txt(h.h || 'hazard', 24), x: Math.round(h.x), z: Math.round(h.z), n: h.n | 0, conf: r2(c), state: confState(c), note: txt(h.note, 60) })
  }
  hazards.sort((a, b) => (b.n - a.n)); hazards.length = Math.min(hazards.length, LIMIT.hazards)
  const resources = []
  if (haveW) {
    const by = new Map()
    for (const [k, c] of Object.entries(isObj(W.cells) ? W.cells : {})) {
      if (!isObj(c) || c.st === 'd') continue
      const [dim, x, , z] = String(k).split('|'); if (dim && dim !== 'overworld') continue
      const fam = txt(c.r || c.k, 24); if (!fam || !['iron', 'coal', 'diamond', 'gold', 'copper', 'redstone', 'lapis', 'wood', 'water', 'lava'].includes(fam)) continue
      const gx = Math.floor(Number(x) / 16), gz = Math.floor(Number(z) / 16), id = `${fam}|${gx}|${gz}`
      const g = by.get(id) || { res: fam, sx: 0, sz: 0, n: 0, t: 0, cf: 0 }
      g.sx += Number(x); g.sz += Number(z); g.n++; g.t = Math.max(g.t, ms(c.t) || 0); g.cf = Math.max(g.cf, effConf(c.cf, ms(c.t), now, WORLD_HALF[fam === 'wood' ? 'wood' : fam === 'water' || fam === 'lava' ? 'fluid' : 'ore']) || 0)
      by.set(id, g)
    }
    for (const g of by.values()) resources.push({ res: g.res, x: Math.round(g.sx / g.n), z: Math.round(g.sz / g.n), n: g.n, conf: r2(g.cf), state: confState(g.cf), ageMs: age(now, g.t) })
    resources.sort((a, b) => (b.conf || 0) - (a.conf || 0) || b.n - a.n); resources.length = Math.min(resources.length, LIMIT.resources)
  }
  const nl = [...nodes.values()].slice(0, LIMIT.nodes + 30)
  const xs = [...nl.map(n => n.x), ...hazards.map(h => h.x), ...resources.map(r => r.x)], zs = [...nl.map(n => n.z), ...hazards.map(h => h.z), ...resources.map(r => r.z)]
  const st = hb.status, me = st && Array.isArray(st.me) && st.me.length >= 3 && st.me.every(isNum) ? { x: Math.round(st.me[0]), z: Math.round(st.me[2]), ageMs: hb.ageMs } : null
  if (me) { xs.push(me.x); zs.push(me.z) }
  const bounds = xs.length ? { x0: Math.min(...xs), x1: Math.max(...xs), z0: Math.min(...zs), z1: Math.max(...zs) } : null
  const staleEdges = edges.filter(e => e.status === 'stale').length
  return {
    ...base, state: nl.length || resources.length || hazards.length ? 'ok' : 'empty', note: nl.length ? null : 'the maps are readable but hold no places or routes yet',
    nodes: nl, edges: edges.slice(0, LIMIT.edges), hazards, resources, pos: me, bounds,
    counts: { places: places.length, routes: edges.length, verified: edges.filter(e => e.status === 'verified').length, blocked: edges.filter(e => e.status === 'blocked' || e.status === 'dead').length, staleRoutes: staleEdges, hazards: hazards.length, resourceSites: resources.length },
  }
}

// ------------------------------------------------------------------ confidence: how much of what the agent believes is still fresh
function confidenceOf({ world, belief, now }) {
  const W = world.v
  const rows = []
  const bump = (kind, state) => { let r = rows.find(x => x.kind === kind); if (!r) rows.push(r = { kind, fresh: 0, stale: 0, expired: 0, unknown: 0 }); r[state]++ }
  if (isObj(W) && world.state === 'ok') {
    for (const c of Object.values(isObj(W.cells) ? W.cells : {})) { if (isObj(c) && c.st !== 'd') bump('map cells', confState(effConf(c.cf, ms(c.t), now, WORLD_HALF.ore))) }
    for (const c of Object.values(isObj(W.containers) ? W.containers : {})) if (isObj(c)) bump('containers', confState(effConf(c.cf, ms(c.t), now, WORLD_HALF.container)))
    for (const c of Object.values(isObj(W.places) ? W.places : {})) if (isObj(c)) bump('places', confState(effConf(c.cf, ms(c.t), now, WORLD_HALF.place)))
    for (const c of (Array.isArray(W.legs) ? W.legs : [])) if (isObj(c)) bump('walked legs', confState(effConf(0.75, ms(c.t), now, WORLD_HALF.leg)))
  }
  for (const f of belief.facts) bump('facts', f.state)
  for (const l of belief.lessons) bump('lessons', l.state)
  const top = [...belief.facts.map(f => ({ kind: 'fact', text: `${f.subject}#${f.attr} = ${f.value}`, conf: f.conf, state: f.state, src: f.src, at: f.at, disputed: f.disputed })),
    ...belief.lessons.filter(l => l.status === 'active').map(l => ({ kind: 'lesson', text: l.advice || l.subject, conf: l.conf, state: l.state, at: l.at }))]
    .sort((a, b) => (a.state === 'fresh' ? 1 : 0) - (b.state === 'fresh' ? 1 : 0) || (a.conf || 0) - (b.conf || 0)).slice(0, LIMIT.topBeliefs)       // weakest first: what to doubt
  const total = rows.reduce((n, r) => n + r.fresh + r.stale + r.expired + r.unknown, 0)
  const fresh = rows.reduce((n, r) => n + r.fresh, 0)
  return { state: total ? 'ok' : 'unknown', total, fresh, stale: rows.reduce((n, r) => n + r.stale + r.expired, 0), share: total ? r2(fresh / total) : null, rows, weakest: top, hiddenPrivate: belief.hiddenPrivate, note: total ? null : 'no belief store is readable: confidence is unknown, not high or low' }
}

// ------------------------------------------------------------------ timeline: mission events, decisions with results, interruptions, newest first
function timelineOf({ mission, chains }) {
  const t = []
  for (const c of chains) {
    t.push({ at: c.end || c.at, kind: c.interruptions.length && !c.result ? 'interruption' : 'decision', cid: c.cid, title: c.action || 'decision', status: c.status, verified: c.result ? c.result.verified : null, detail: (c.result && c.result.why) || (c.interruptions[0] && c.interruptions[0].why) || c.why, mission: c.mission, beliefs: c.beliefs.length })
  }
  for (const h of (mission.history || [])) if (h.at) t.push({ at: h.at, kind: 'mission', title: `${h.kind || 'mission'} ${h.status}`, status: h.status === 'done' ? 'success' : 'failure', detail: h.why })
  if (mission.created) t.push({ at: mission.created, kind: 'mission', title: `${mission.kind} started`, status: 'start', detail: mission.motivation })
  t.sort((a, b) => (b.at || 0) - (a.at || 0))
  return t.slice(0, LIMIT.timeline)
}

// ------------------------------------------------------------------ the page
function buildAgent(b, opts) {
  const now = opts.now
  const hb = heartbeat(b, now)
  const player = b.name
  const mission = missionView(b, now, hb)
  const trace = readTrace(b, now)
  const exp = readExperience(b, player), world = readWorld(b, player), travel = readTravel(b, player)
  const retry = readJson(path.join(b.dir, 'brain', 'state', 'autopilot-retry.json'))
  const belief = experienceBeliefs(exp.r, now)
  const expOk = exp.r.state === 'ok', worldOk = world.r.state === 'ok'
  const chains = chainsOf(trace.records, mission, belief, worldCorrections(world.r), expOk || worldOk, now)
  const failures = failuresOf({ retry, mission, chains, belief, now })
  const promises = promisesOf(exp.r, now)
  const route = routeView({ world, travel, hb, now })
  const commitments = {
    state: promises || mission.state === 'present' ? 'ok' : 'unknown',
    mission: mission.state === 'present' ? { title: mission.title, deadline: mission.deadline, deadlineMs: mission.deadlineMs, status: mission.status, claim: mission.claim, budget: mission.budget.filter(x => x.key === 'ms' || x.key === 'interrupts') } : null,
    promises: promises ? promises.shared : [], privateOpen: promises ? promises.privateOpen : null, privateTotal: promises ? promises.privateTotal : null,
    note: promises ? null : 'no experience memory is readable: promises are unknown, not absent',
  }
  const sources = [
    { name: 'heartbeat', state: hb.state === 'unknown' ? 'missing' : 'ok', ageMs: hb.ageMs, note: hb.note },
    mission.source, trace.source, storeSource('experience', exp, now), route.sources.world, route.sources.travel,
    { name: 'retry', state: retry.state, mtime: retry.mtime, ageMs: age(now, retry.mtime) },
  ].map(s => ({ name: s.name, state: s.state, ageMs: s.ageMs == null ? null : s.ageMs, note: s.note || null }))
  const latest = chains[chains.length - 1] || null
  const traceAge = latest ? age(now, latest.end) : null
  const summary = {
    mission: mission.state === 'present' ? { title: mission.title, phase: mission.phase, status: mission.status, claim: mission.claim, progress: mission.progress } : { title: null, claim: mission.state === 'unknown' ? 'unknown' : 'idle' },
    failures: failures.length, overdue: (commitments.promises || []).filter(p => p.overdue).length, openPromises: (commitments.promises || []).filter(p => p.status === 'open').length,
    staleBeliefs: null, lastDecisionAgeMs: traceAge, lastDecision: latest ? { action: latest.action, status: latest.status } : null,
  }
  const conf = confidenceOf({ world: world.r, belief, now })
  summary.staleBeliefs = conf.state === 'ok' ? conf.stale : null
  summary.confidenceShare = conf.share
  return {
    id: b.id, name: b.name,
    connection: { state: hb.state, at: hb.at, ageMs: hb.ageMs, note: hb.note, step: hb.status && hb.status.step != null ? txt(hb.status.step, 40) : null, sleeping: hb.status ? hb.status.sleeping === true : null },
    summary, mission, route, timeline: timelineOf({ mission, chains }), chains: chains.slice().reverse(), confidence: conf, commitments, failures, sources,
    trace: { skippedLines: trace.skippedLines, traceAgeLimitMs: T.trace },
  }
}

function buildMissions({ bots, now = Date.now() } = {}) {
  const out = {}
  for (const b of Array.isArray(bots) ? bots : Object.values(bots || {})) {
    try { out[b.id] = buildAgent(b, { now }) } catch (e) { out[b.id] = { id: b.id, name: b.name, error: 'could not read this agent\'s records', connection: { state: 'unknown' } } }
  }
  return { v: VERSION, at: now, readOnly: true, bots: out }
}

module.exports = { buildMissions, VERSION, THRESHOLDS: T, predText }
