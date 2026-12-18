// behavior-view.js: writes a mineflayer-statemachine graph + active state to brain/state/behavior-tree.json for the dashboard.
// Read-only export. Atomic (tmp + rename). Never throws into the bot loop. (From the plugin-evaluation thread.)
// usage:  const bsm = new BotStateMachine(bot, root);  const view = attachBehaviorView(bsm, '<stateDir>/behavior-tree.json')
// Works with the stock library and with brain/behavior/statemachine.js alike: a nested machine is recognised by shape (states and
// transitions arrays), not by instanceof, so this file loads no state machine package (the stock barrel is 367 modules) and keeps
// working when brain/behavior reloads with a fresh class while this sibling stays cached.
const fs = require('fs')
const path = require('path')
const { randomUUID } = require('crypto')
const isNested = (s) => s != null && Array.isArray(s.states) && Array.isArray(s.transitions)

// This sibling of behavior/ stays cached across module reloads. Serialize even
// a rename already submitted by a stopped view before publishing its successor.
const writers = new Map()
async function drain(file, writer) {
  try {
    while (writer.pending) {
      const { owner, json } = writer.pending
      writer.pending = null
      let tmp
      try {
        await fs.promises.mkdir(path.dirname(file), { recursive: true })
        if (owner.stopped) continue
        tmp = file + '.' + randomUUID() + '.tmp'
        await fs.promises.writeFile(tmp, json)
        if (owner.stopped) continue
        await fs.promises.rename(tmp, file)
        tmp = null
      } catch {
        // Best effort. Keep the last good file and retry on the next snapshot.
      } finally {
        if (tmp) { try { await fs.promises.unlink(tmp) } catch {} }
      }
    }
  } finally {
    writers.delete(file)
  }
}

function attachBehaviorView(bsm, file, opts = {}) {
  file = path.resolve(file)
  const owner = { stopped: false }
  const maxHist = opts.history || 40
  const ids = new Map()      // state object -> unique id
  const used = new Set()
  const nodes = [], transitions = [], history = []
  const label = (s) => s.label || s.stateName || 'state'
  const idOf = (s, parentId) => {
    if (ids.has(s)) return ids.get(s)
    let base = (parentId ? parentId + '/' : '') + label(s), id = base, n = 2
    while (used.has(id)) id = base + '#' + n++
    used.add(id); ids.set(s, id); return id
  }
  function walk(machine, parentId) {
    for (const s of machine.states) {
      const id = idOf(s, parentId)
      if (nodes.some(n => n.id === id)) continue
      const node = { id, label: label(s) }
      if (parentId) node.parent = parentId
      if (s === machine.enter) node.entry = true
      nodes.push(node)
      if (isNested(s)) walk(s, id)
    }
    for (const t of machine.transitions) {
      const tr = { from: idOf(t.parentState, parentId), to: idOf(t.childState, parentId) }
      if (t.name) tr.label = t.name
      transitions.push(tr)
    }
  }
  walk(bsm.rootStateMachine, null)

  function activePath() {
    const out = []
    let m = bsm.rootStateMachine
    while (m && m.activeState) { out.push(ids.get(m.activeState)); m = isNested(m.activeState) ? m.activeState : null }
    return out
  }
  let prevLeaf = null
  function write(record) {
    if (owner.stopped) return
    try {
      const active = activePath()
      const leaf = active[active.length - 1] || null
      if (leaf && nodes.some(n => n.parent === leaf)) return // nested machine just entered, inner state not set yet
      if (record && leaf !== prevLeaf) { history.push({ at: new Date().toISOString(), from: prevLeaf, to: leaf }); if (history.length > maxHist) history.shift() }
      prevLeaf = leaf
      const doc = { updatedAt: new Date().toISOString(), machine: opts.machine || 'root', nodes, transitions, active, history }
      // Freeze the history at capture time. Coalesce snapshots, never events.
      const pending = { owner, json: JSON.stringify(doc) }
      const current = writers.get(file)
      if (current) current.pending = pending
      else {
        const writer = { pending }
        writers.set(file, writer)
        void drain(file, writer)
      }
    } catch (e) { /* export must never break the bot */ }
  }
  const changed = () => write(true)
  bsm.on('stateChanged', changed)
  const timer = setInterval(() => write(false), opts.everyMs || 5000)
  timer.unref && timer.unref()
  write(true)
  function stop() {
    owner.stopped = true
    clearInterval(timer)
    bsm.removeListener('stateChanged', changed)
    const writer = writers.get(file)
    if (writer && writer.pending && writer.pending.owner === owner) writer.pending = null
  }
  return { write, stop }
}
module.exports = { attachBehaviorView }
