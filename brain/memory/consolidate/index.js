// brain/memory/consolidate: bounded, evidence-linked experience that survives restarts and checkpoints (issue #450, roadmap #439 R2). Docs: docs/EXPERIENCE-MEMORY.md.
//
//   open({ dir, world, player, now, places })    -> a handle bound to exactly that world and that player (model.js lists its methods)
//   attach({ bot, api, dir, identity? })          -> { mem, pass, tick, status, stop } for a running bot: resolves identity, opens the store, claims the journal for this world
//   lookup(dir)                                   -> the handle attached for a memory folder (how brain/autopilot/reflect.js finds it without a bot)
// Library code, not a module: brain/memory/index.js starts it, so it runs whether or not a planner, a brief or the autopilot is on (planner-off profiles included).
// The consolidation pass reads the journal a bounded amount at a time (sources.js), once per in-game dawn (at most every 10 minutes), on start, and at stop.
'use strict'
const path = require('path')
const { openStore, fileFor } = require('./store')
const { openLedger } = require('./ledger')
const { createExperience } = require('./model')
const { readJournal } = require('./sources')
const identity = require('../world/identity')
const I = require('../world/ids')

const registry = new Map()
const norm = (dir) => path.resolve(dir)
const MIN_GAP_MS = 10 * 60000, FALLBACK_MS = 20 * 60000

function open({ dir, world, player, now, log, places, cfg, saveDelayMs }) {
  if (!dir) throw new Error('experience memory needs a folder')
  if (!world || !I.validId(world.id)) throw new Error('experience memory needs a real world id (never "unknown")')
  if (!I.validId(player)) throw new Error('experience memory needs a real player id')
  const store = openStore({ dir, world, player, now, log, saveDelayMs })
  return createExperience({ store, world, player, now, log, places, cfg })
}
const register = (dir, handle) => { registry.set(norm(dir), handle); return handle }
const unregister = (dir, handle) => { const k = norm(dir); if (!handle || registry.get(k) === handle) registry.delete(k) }
const lookup = (dir) => registry.get(norm(dir)) || null

function attach({ bot, api = {}, dir, env = process.env, cfg = {}, log = () => {}, identity: given = null, worldMap = null }) {
  const world = given ? given.world : identity.resolveWorld({ explicit: api.worldId, env, worldDir: api.worldDir, bot })
  const player = given ? given.player : identity.resolvePlayer({ profileName: (() => { try { const p = api.profile && api.profile.get(); return p && p.name } catch { return null } })(), bot })
  if (!world || !player) return { mem: null, reason: !world ? 'no-world-identity' : 'no-player-identity' }
  const now = () => (api.now ? api.now() : Date.now())
  const wmap = () => (typeof worldMap === 'function' ? worldMap() : worldMap)
  const places = () => { try { const w = wmap(); return w && w.data ? Object.entries(w.data.places || {}).map(([name, p]) => ({ name, ...p })) : [] } catch { return [] } }
  const ledger = openLedger(dir, now)
  ledger.enter(world.id, player)                                    // from this moment the journal's new events are this world's (see ledger.js)
  const mem = open({ dir, world, player, now, log, places, cfg: cfg.model, saveDelayMs: cfg.saveDelayMs })
  register(dir, mem)
  const jdir = () => (bot && bot._journal && bot._journal.dir) || path.dirname(api.statePath ? api.statePath('journal/x') : path.join(dir, '..', 'journal', 'x'))
  let pending = false, running = false

  // One bounded pass: read new journal events (own world and player only), fold them in, derive lessons, age and cap. Never throws.
  function pass(reason = 'manual') {
    if (running) return null
    running = true
    try {
      if (mem.store.status.readOnly) return { reason, skipped: 'read-only (written by a newer format)' }
      const c = mem.data.cursor
      const r = readJournal({ dir: jdir(), cursor: c, admits: (t) => ledger.admits(world.id, player, t), limits: cfg.limits, nowMs: now() })
      const taken = { events: 0, duplicate: 0, rejected: 0, ignored: 0 }
      for (const x of r.events) { const o = mem.ingest(x.e, { src: 'journal', legacy: x.legacy, raw: x.raw }); if (!o.ok) taken.rejected++; else if (o.duplicate) taken.duplicate++; else if (o.ignored) taken.ignored++; else taken.events++ }
      const rep = mem.consolidate()
      c.lastPassAt = now(); c.passes = (c.passes || 0) + 1
      const d = bot && bot.time && Number.isFinite(bot.time.day) ? bot.time.day : null; if (d != null) c.lastDay = d
      pending = r.more
      Object.assign(mem.data.reports[0] || {}, { reason, read: r.read, taken, skipped: r.skipped, more: r.more })
      mem.store.touch()
      if (taken.events || rep.lessons.new || rep.lessons.revoked) log(`experience pass (${reason}): ${taken.events} events taken, ${rep.lessons.new} lessons, ${rep.lessons.revoked} revoked`)
      return { reason, read: r.read, skipped: r.skipped, taken, more: r.more, lessons: rep.lessons, dropped: rep.dropped }
    } catch (e) { log('experience pass failed: ' + e.message); return { reason, error: e.message } } finally { running = false }
  }
  // is a pass due? first, one more bounded slice of a backlog, an in-game dawn, or (no day known) a long gap
  function due() {
    const t = now(), c = mem.data.cursor
    if (pending && t - c.lastPassAt >= 1000) return 'more'
    if (!c.lastPassAt) return 'first'
    if (t - c.lastPassAt < MIN_GAP_MS) return null
    const d = bot && bot.time && Number.isFinite(bot.time.day) ? bot.time.day : null
    if (d != null && c.lastDay != null && d !== c.lastDay) return 'dawn'
    if (d == null && t - c.lastPassAt >= FALLBACK_MS) return 'interval'
    return null
  }
  const tick = () => { const why = due(); return why ? pass(why) : null }
  const status = () => ({ ...mem.digest(), pending, ledger: { sessions: ledger.data.sessions.length, claimed: !!ledger.data.claim } })
  function stop() { try { pass('stop') } catch { /* shutting down */ } unregister(dir, mem); try { mem.dispose() } catch { /* last save failed: the next run starts from the last good file */ } }
  return { mem, pass, tick, due, status, stop, identity: { world, player }, ledger }
}

module.exports = { open, attach, lookup, register, unregister, fileFor, openLedger, readJournal }
