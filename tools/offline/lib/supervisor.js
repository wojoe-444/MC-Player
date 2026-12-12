// The lifecycle of the bots of one run (issue #461): start each, notice one that exited and start it again (a few times), restart ONE on request, and stop all.
// Each agent has its own process, its own restart count and its own event log; nothing here touches another agent's process or folder, which is the point: restarting
// Smeo must not reset Ozo. Pure logic around two injected functions (spawn, kill), so it is tested without Minecraft.
//
//   createSupervisor({ agents: [{ id }], spawn(id) -> child, kill(child), requests() -> [{ id, agents: [id], why }], ack(request, outcome), maxRestarts, now, log })
//   sup.startAll()   sup.tick() -> events of this tick   sup.stopAll()   sup.allGone()   sup.exited(id)   sup.report() -> { id: { pid, restarts, requested, gone, events } }
'use strict'

function createSupervisor({ agents, spawn, kill, requests = () => [], ack = () => {}, maxRestarts = 5, now = Date.now, log = () => {} }) {
  const by = new Map(agents.map(a => [a.id, { id: a.id, child: null, pid: null, restarts: 0, requested: 0, gone: false, stopped: false, events: [] }]))
  const note = (a, event, extra = {}) => { const e = { at: now(), event, pid: a.pid, ...extra }; a.events.push(e); return { id: a.id, ...e } }
  const launch = (a) => { a.child = spawn(a.id); a.pid = a.child && a.child.pid || null }

  function startAll() { for (const a of by.values()) { launch(a); note(a, 'start') } }

  // one pass: requested restarts first (only the named agents), then crashed ones. Returns what happened, for the log.
  function tick() {
    const out = []
    let reqs = []; try { reqs = requests() || [] } catch { reqs = [] }
    for (const r of reqs) {
      const ids = Array.isArray(r.agents) && r.agents.length ? r.agents : r.id ? [r.id] : []
      const done = [], refused = []
      for (const id of ids) {
        const a = by.get(id)
        if (!a || a.gone || a.stopped) { refused.push({ id, why: !a ? 'not an agent of this run' : 'not running' }); continue }
        const before = a.pid
        try { kill(a.child) } catch { /* already gone */ }
        a.requested++
        launch(a)
        out.push(note(a, 'restart-requested', { from: before, why: r.why || null }))
        done.push(id)
      }
      for (const x of refused) out.push({ id: x.id, at: now(), event: 'restart-refused', why: x.why })
      try { ack(r, { restarted: done, refused }) } catch { /* the request file is cleaned up next tick */ }
    }
    for (const a of by.values()) {
      if (a.gone || a.stopped || !a.child || a.child.exitCode == null) continue
      const code = a.child.exitCode
      if (++a.restarts > maxRestarts) { a.gone = true; out.push(note(a, 'gave-up', { code, restarts: a.restarts - 1 })); log(`${a.id}: exited (${code}) and used up its ${maxRestarts} restarts`); continue }
      out.push(note(a, 'exit', { code }))
      launch(a); out.push(note(a, 'restart', { n: a.restarts }))
      log(`${a.id}: the bot's supervisor exited (${code}); restart ${a.restarts}`)
    }
    return out
  }

  function stopAll() { for (const a of by.values()) { if (a.child) { try { kill(a.child) } catch { /* gone */ } } if (!a.stopped) { a.stopped = true; note(a, 'stop') } a.child = null } }
  const allGone = () => [...by.values()].every(a => a.gone)
  const report = () => Object.fromEntries([...by.values()].map(a => [a.id, { pid: a.pid, restarts: a.restarts, requested: a.requested, gone: a.gone, events: a.events.map(e => ({ ...e })) }]))
  const exited = (id) => { const a = by.get(id); return !!(a && a.child && a.child.exitCode != null) }
  const pids = () => Object.fromEntries([...by.values()].map(a => [a.id, a.pid]))
  return { startAll, tick, stopAll, allGone, exited, report, pids }
}

module.exports = { createSupervisor }
