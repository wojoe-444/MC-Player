// brain/nav/travel: the learned travel network of one player in one world, hooked into brain/nav (issue #449, roadmap #439 R2). Docs: docs/TRAVEL-NETWORK.md.
//
//   attach({ api, bot, nav, goals, dir, log, env }) -> { net, recorder, use, status, start, stop, ... }   or { reason } when there is no world / player identity
//
// Three independent switches (a rollback for each; deleting <memory>/travel/ resets the network):
//   recording   on whenever the world and the player are named (BOT_WORLD_ID or MC_WORLD_DIR, the profile name), off with BOT_TRAVELNET=0, a file brain/state/travelnet-off, or api.travelNetwork === false
//   decision    BOT_ROUTES=on|shadow|off, files brain/state/routes-on|routes-shadow|routes-off, api.travelRoutes (see use.js). Default off.
//   planning    route / planReturn / itinerary / startPlan / resumePlan are plain functions on the handle (api.nav.travel); calling them moves nothing.
// Isolation: <memory dir>/travel/<world>/<player>/travel-network.json, the same three locks as the world memory (store.js).
'use strict'
const fs = require('fs')
const path = require('path')
const { openStore } = require('./store')
const { createNetwork } = require('./model')
const { createRecorder } = require('./record')
const { createUse } = require('./use')
const { createEvidence } = require('./evidence')
const { follow } = require('./follow')
const P = require('./plan')
const D = require('./desire')
const C = require('./camp')
const identity = require('../../memory/world/identity')

function attach({ api = {}, bot, nav, goals, dir, log = () => {}, env = process.env, cfg = {} }) {
  const profile = (() => { try { return api.profile && api.profile.get() } catch { return null } })()
  const world = identity.resolveWorld({ explicit: api.worldId, env, worldDir: api.worldDir, bot })
  const player = identity.resolvePlayer({ profileName: profile && profile.name, bot })
  if (!world || !player) return { net: null, reason: !world ? 'no-world-identity' : 'no-player-identity' }
  const now = () => (api.now ? api.now() : Date.now())
  const stateFile = (n) => { try { return api.statePath(n) } catch { return null } }
  const exists = (n) => { try { const f = stateFile(n); return !!f && fs.existsSync(f) } catch { return false } }
  const store = openStore({ dir, world, player, now, log })
  const recordingOn = () => api.travelNetwork !== false && env.BOT_TRAVELNET !== '0' && !exists('travelnet-off')
  const reviewing = () => env.BOT_PATH_REVIEW === 'on' && recordingOn() && !store.status.readOnly
  const net = createNetwork({ store, now, log, cfg: { obstacleProximity: env.BOT_ROUTE_OBSTACLE_PROXIMITY === 'on', ...cfg.network },
    pathObserver: () => reviewing() && require('./review').observe })
  // the decision mode: 'on' | 'shadow' | 'off'. Off always wins; a runtime override (setMode) beats the files and the environment.
  let override = null
  function routesMode() {
    if (override) return override
    const v = String(env.BOT_ROUTES == null ? '' : env.BOT_ROUTES).toLowerCase()
    if (v === '0' || v === 'off' || v === 'false' || api.travelRoutes === false || exists('routes-off')) return 'off'
    if (v === 'on' || v === '1' || v === 'true' || api.travelRoutes === 'on' || api.travelRoutes === true || exists('routes-on')) return 'on'
    if (v === 'shadow' || api.travelRoutes === 'shadow' || exists('routes-shadow')) return 'shadow'
    return 'off'
  }

  const worldMem = () => { try { return bot._memory && bot._memory.world ? bot._memory.world : null } catch { return null } }
  const hazards = () => { const w = worldMem(); return w && w.hazardsNear ? (p, r) => w.hazardsNear(p, r) : null }
  const bagNow = () => {
    try {
      const items = {}
      for (const i of bot.inventory.items()) items[i.name] = (items[i.name] || 0) + i.count
      return { items }
    } catch { return undefined }
  }
  const todNow = () => (bot.time && Number.isFinite(bot.time.timeOfDay) ? bot.time.timeOfDay : null)
  const boatDriver = () => (api.boat && typeof api.boat.cross === 'function' ? api.boat : (handle.boat || null))

  // arrival at a camp: the bot looks at what it stands next to; the network keeps the verdict (a repair is the camp builder's job)
  const campCheck = (at) => {
    const n = net.nearestNode(at, net.cfg.nodeMerge)
    if (!n || n.kind !== 'camp') return null
    const los = (() => { try { return require('../../los') } catch { return null } })()
    const obs = C.observe(bot, n, { los })
    if (obs.far) return null
    const bag = bagNow()
    const canRepair = !!(bag && bag.items && Object.keys(bag.items).some(k => /_(planks|door)$/.test(k) && bag.items[k] > 0))
    const v = C.verdict(n, obs, { canRepair })
    net.arriveCamp(n.id, v)
    if (!v.ok) log(`travel: camp ${n.name || n.id}: ${v.problems.join('; ')}${v.lost ? ' (marked lost)' : ''}`)
    return v
  }

  const recorder = createRecorder({ bot, net, now, log, cfg: cfg.record, enabled: recordingOn, camp: campCheck })
  // opt-in, offline-only, write-only record of what the decision did (evidence.js); off unless BOT_ROUTE_EVIDENCE=1 in an offline run, and never read back by the bot
  const evidence = createEvidence({ env, net, statePath: typeof api.statePath === 'function' ? (n) => api.statePath(n) : null, now })
  const use = createUse({ net, nav, bot, goals, now, log, cfg: cfg.use, mode: routesMode, bag: bagNow, hazards, boat: boatDriver, ticks: () => recorder.ticks(), tod: todNow, evidence })

  const ctx = (o = {}) => ({ bag: o.bag !== undefined ? o.bag : bagNow(), tod: o.tod != null ? o.tod : todNow(), hazards: o.hazards || hazards(), ...o })
  const here = () => { const p = bot.entity.position; return { x: p.x, y: p.y, z: p.z } }
  const permits = () => (typeof api.travelPermits === 'function' ? api.travelPermits : null)
  const noDigAt = (p) => { try { const S = bot._ap && bot._ap.S; return !!(S && S.noDigAt && S.noDigAt(p)) } catch { return true } }

  const handle = {
    net, recorder, use, evidence, store, world, player, boat: null,
    start() { recorder.attach() },
    stop() { recorder.detach(); try { net.commit() } catch { /* last save failed: the next run starts from the last good file */ } },
    mode: routesMode, setMode(m) { override = m === 'on' || m === 'shadow' || m === 'off' ? m : null; return routesMode() },
    // called by Navigator.goto / Reach.goto
    begin: (goal, opts) => recorder.begin(goal, opts),
    prefer: (o) => use.prefer(o),
    // planning (nothing here moves the bot)
    route: (to, o = {}) => P.route(net, o.from || here(), to, { ...ctx(o), supplies: o.bag !== undefined || o.supplies !== false }),
    planReturn: (home, o = {}) => P.planReturn(net, { from: o.from || here(), home, ...ctx(o) }),
    itinerary: (to, o = {}) => P.itinerary(net, { from: o.from || here(), to, ...ctx(o) }),
    startPlan: (to, o = {}) => P.startPlan(net, { from: o.from || here(), to, ...ctx(o) }),
    resumePlan: (id, o = {}) => P.resumePlan(net, id, { here: here(), ...ctx(o) }),
    advance: (id, o) => P.advance(net, id, o),
    // walking a planned route: the caller gets the same { ok, failed, ... } as follow.js and the network is told how it went
    follow: (legs, o = {}) => follow({ net, nav, goals, bot, legs, isAborted: o.isAborted, boat: boatDriver(), ticks: () => recorder.ticks(), log, label: o.label }),
    noteCamp: (o) => net.noteCamp(o),
    pathReviewEnabled: reviewing,
    optionalPaths: (segId, o = {}) => D.optionalPaths(net.data.segments[segId], { permits: o.permits || permits(), noDigAt: o.noDigAt || noDigAt, holds: o.holds, shovel: o.shovel !== undefined ? o.shovel : !!(bagNow() && Object.keys(bagNow().items).some(k => /_shovel$/.test(k))) }),
    status() { return { recording: recordingOn(), mode: routesMode(), network: net.summary(), recorder: recorder.status(), decision: use.status() } }
  }
  return handle
}

module.exports = { attach, P, D, C }
