// brain/autopilot/projectjoint.js: the stable interface a joint project (issue #464) builds on. Pure functions over the graph of project.js; nothing here talks to a second agent.
// docs/PROJECTS.md ("The interface for joint projects") is the long version. VERSION changes only when a field below changes meaning; additions do not bump it.
//
//   view(g, ev, agent)                       a read model that never changes shape: projects, nodes with state / claim / holds / needs, the reservations by agent, attestations
//   claim(g, pid, node, agent, now)          exclusive: a node has one worker. A claim on a done, unreachable or already claimed node is refused (no duplicate placement)
//   release(g, node, agent)                  the claimant lets go; releaseAgent(g, agent) is the recovery when an agent leaves: every claim of it is freed, its holds go with it
//   handoff(g, pid, rec, now)                records that materials changed hands ({ node, from, to, items }); the graph does not move items, the agents do, and the next evaluate reads the bags
//   attest(g, pid, node, by, ok, note, now)  an inspection by an agent. `inspected` is true only when someone OTHER than the claimant attested ok for the node's CURRENT scope
//   participants(g, pid)                     the agents named by the project, its claims and its handoffs
// Agreement stays outside: scope, roles and who is willing are decided by the agents (brain/negotiate, brain/board). This module only stores the result and refuses collisions.
'use strict'
const P = require('./project')

const VERSION = 1
const cut = P.cut

function claim(g, pid, node, agent, now) {
  const p = g.projects[pid]
  if (!p || P.TERMINAL.has(p.status)) return { ok: false, why: 'no live project ' + pid }
  if (!agent || typeof agent !== 'string') return { ok: false, why: 'no agent named' }
  if (!P.closure(g, p.root).includes(node)) return { ok: false, why: `${node} is not part of ${pid}` }
  const cur = g.claims[node]
  if (cur && cur.agent !== agent) return { ok: false, why: `${node} is already claimed by ${cur.agent}`, by: cur.agent }
  const next = P.clone(g)
  next.claims[node] = { agent: cut(agent, 30), project: pid, at: now || 0 }
  if (!(p.agents || []).includes(agent)) next.projects[pid].agents = (p.agents || []).concat([cut(agent, 30)]).slice(0, 4)
  return { ok: true, graph: next }
}
function release(g, node, agent) {
  const cur = g.claims[node]
  if (!cur) return { ok: false, why: 'not claimed' }
  if (agent && cur.agent !== agent) return { ok: false, why: `claimed by ${cur.agent}` }
  const next = P.clone(g); delete next.claims[node]
  return { ok: true, graph: next }
}
// recovery when an agent leaves: its claims are freed (another agent may take them), nothing it already built is undone, and the node's structure is whatever the world shows
function releaseAgent(g, agent) {
  const next = P.clone(g), freed = []
  for (const [id, c] of Object.entries(next.claims)) if (c.agent === agent) { delete next.claims[id]; freed.push(id) }
  for (const p of Object.values(next.projects)) p.agents = (p.agents || []).filter(a => a !== agent)
  return { ok: true, graph: next, freed }
}
function handoff(g, pid, rec, now) {
  const p = g.projects[pid]
  if (!p || P.TERMINAL.has(p.status)) return { ok: false, why: 'no live project ' + pid }
  if (!rec || !rec.from || !rec.to || rec.from === rec.to) return { ok: false, why: 'a handoff needs two different agents' }
  if (!P.closure(g, p.root).includes(rec.node)) return { ok: false, why: `${rec.node} is not part of ${pid}` }
  const items = {}
  for (const [k, v] of Object.entries(rec.items || {})) if (/^[a-z0-9_]{1,40}$/.test(k) && Number.isFinite(v) && v > 0 && v <= 4096) items[k] = Math.round(v)
  if (!Object.keys(items).length) return { ok: false, why: 'no items' }
  const next = P.clone(g)
  next.projects[pid].handoffs = (p.handoffs || []).concat([{ node: rec.node, from: cut(rec.from, 30), to: cut(rec.to, 30), items, at: now || 0 }]).slice(-20)
  return { ok: true, graph: next }
}
function attest(g, pid, node, by, ok, note, now) {
  const p = g.projects[pid]
  if (!p || P.TERMINAL.has(p.status)) return { ok: false, why: 'no live project ' + pid }
  if (!P.closure(g, p.root).includes(node)) return { ok: false, why: `${node} is not part of ${pid}` }
  if (!by) return { ok: false, why: 'no inspector named' }
  const next = P.clone(g)
  next.projects[pid].attestations = (p.attestations || []).concat([{ node, by: cut(by, 30), ok: ok === true, note: cut(note, 120), at: now || 0, scope: P.scopeOf(g.nodes[node]) }]).slice(-20)
  return { ok: true, graph: next }
}
function inspected(g, pid, node) {
  const p = g.projects[pid], n = g.nodes[node], c = g.claims[node]
  if (!p || !n) return false
  const scope = P.scopeOf(n)
  return (p.attestations || []).some(a => a.node === node && a.ok && a.scope === scope && (!c || a.by !== c.agent))
}
const participants = (g, pid) => { const p = g.projects[pid]; if (!p) return []; return [...new Set([...(p.agents || []), p.owner, ...Object.values(g.claims).filter(c => c.project === pid).map(c => c.agent), ...(p.handoffs || []).flatMap(h => [h.from, h.to])].filter(Boolean))] }

// the read model: stable keys, plain data, no functions. `ev` is the result of project.evaluate.
function view(g, ev, agent) {
  const projects = Object.values(g.projects).map(p => {
    const ids = P.closure(g, p.root)
    return {
      id: p.id, title: p.title, origin: p.origin, status: p.status, state: (ev.projects[p.id] || {}).state || p.status, priority: p.priority, why: p.why, owner: p.owner || null, agents: participants(g, p.id),
      awaiting: ((ev.projects[p.id] || {}).awaiting || []).map(a => ({ node: a.node, key: a.key, scope: a.scope })),
      nodes: ids.map(id => {
        const n = g.nodes[id], s = ev.states[id] || {}, c = g.claims[id] || null, h = ev.alloc.holds[id] || null
        return { id, title: n.title, kind: n.kind, state: s.state || 'idle', why: s.why || '', needs: n.needs.slice(), consumes: { ...n.consumes }, holds: h ? { ...h } : {}, claimedBy: c ? c.agent : null, mine: !!(agent && c && c.agent === agent), scope: P.scopeOf(n), inspected: inspected(g, p.id, id) }
      }),
      attestations: (p.attestations || []).slice(), handoffs: (p.handoffs || []).slice(),
    }
  })
  const reservations = {}
  for (const [id, h] of Object.entries(ev.alloc.holds)) { const c = g.claims[id], who = c ? c.agent : (ev.alloc.owners[id] || 'unclaimed'); reservations[who] = reservations[who] || {}; for (const [k, v] of Object.entries(h)) reservations[who][k] = (reservations[who][k] || 0) + v }
  return { version: VERSION, projects, reservations, short: { ...ev.alloc.short }, free: { ...ev.alloc.free } }
}

module.exports = { VERSION, claim, release, releaseAgent, handoff, attest, inspected, participants, view }
