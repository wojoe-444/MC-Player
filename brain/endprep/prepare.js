// brain/endprep/prepare: verify the walk from the settlement to the stronghold's End portal, and stage the human's End kit (issue #742, CIV-32).
// Pure logic over an `io` (brain/endprep/index.js builds it from the body skills and nav):
//   io.here() io.health() io.food() io.count(item) io.checkpoint()
//   io.walkTo(pos, { label, near }) -> { ok, err }     plain walking only: nothing is dug, placed or broken on the way
//   io.viewFrames(pos) -> { frames: [{ pos, eye }], portalSeen }   only frames seen with a clear line of sight
//   plus the kit io of brain/kits (goto, readChest, fetch, store) for staging
// Route: from the pickup chest (where the human collects the kit) to the portal and back. Verified only when the bot walked both legs and saw
// at least one portal frame; a leg that fails is reported with where the bot stopped, and nothing is dug to get through (an agreed access
// is Walter's to make or approve). The human fights the dragon: nothing here enters the portal, fills a frame or fights.
// Kit: the agreed End loadout plus the eyes the portal still needs (frames not seen count as empty), packed into the pickup chest from the
// shared warehouse by the expedition kit loop (brain/kits/kit.js) under its own reservations (end:...). Only the chest read back decides.
'use strict'
const { runKit } = require('../kits/kit')
const { assessPortal, FRAMES } = require('./portal')

const HOLD_PREFIX = 'end:'
const DEFAULTS = { spareEyes: 2, minHealth: 14, minFood: 8, routeMaxAgeMs: 24 * 3600000 }
const KEEP_ROUTES = 10
// the agreed End kit (Walter can change any line): food, a weapon and shield, a bow and arrows for the crystals, water against falls,
// blocks and a pickaxe to climb and bridge, light, pearls; the eyes for the portal are added from what the route saw
const END_PRESET = [
  { item: 'bread', count: 32 }, { item: 'iron_sword', count: 1 }, { item: 'shield', count: 1 }, { item: 'bow', count: 1 }, { item: 'arrow', count: 64 },
  { item: 'water_bucket', count: 1 }, { item: 'iron_pickaxe', count: 1 }, { item: 'cobblestone', count: 64 }, { item: 'torch', count: 16 }, { item: 'ender_pearl', count: 8 }
]
const isPos = (pos) => Array.isArray(pos) && pos.length === 3 && pos.every(Number.isInteger)
const horizontal = (from, to) => Math.round(Math.hypot(to[0] - from[0], to[2] - from[2]))

function normalizeEnd(config = {}) {
  const num = (key, min) => Math.max(min, Number.isFinite(Number(config[key])) && config[key] !== null && config[key] !== '' ? Math.floor(Number(config[key])) : DEFAULTS[key])
  return {
    pickup: isPos(config.pickup) ? config.pickup : null, portal: isPos(config.portal) ? config.portal : null,
    loadout: Array.isArray(config.loadout) ? config.loadout : END_PRESET.map(line => ({ ...line })),
    spareEyes: num('spareEyes', 0), minHealth: num('minHealth', 1), minFood: num('minFood', 0), routeMaxAgeMs: num('routeMaxAgeMs', 60000)
  }
}

// the eyes the portal still needs: what the verified route saw missing (unseen frames count as empty), or all 12 before any route check
function eyesNeeded(route) {
  const known = !!(route && route.portal && route.portal.seen > 0)
  return { missing: known ? route.portal.missing : FRAMES, known }
}
// the agreed loadout with the eye line raised to what the portal needs plus the spares
function endLoadout(config, route) {
  const cfg = normalizeEnd(config)
  const eyes = eyesNeeded(route)
  const want = eyes.missing > 0 ? eyes.missing + cfg.spareEyes : 0
  const lines = cfg.loadout.filter(line => line && line.item !== 'ender_eye').map(line => ({ item: line.item, count: line.count }))
  const asked = cfg.loadout.find(line => line && line.item === 'ender_eye')
  const count = Math.max(want, asked ? Math.floor(Number(asked.count)) || 0 : 0)
  if (count > 0) lines.push({ item: 'ender_eye', count })
  return { loadout: lines, eyes: { ...eyes, packed: count } }
}

// st: persisted, updated in place: { route (the last record), routes (history), n }
async function runRoute(io, config, st, { now = Date.now, save = () => {}, log = () => {} } = {}) {
  const cfg = normalizeEnd(config)
  if (!cfg.pickup) return { status: 'not-configured', why: 'name the pickup chest first: "end chest X Y Z"' }
  if (!cfg.portal) return { status: 'not-configured', why: 'name a block of the portal room first: "end portal X Y Z"' }
  if (io.health() < cfg.minHealth) return { status: 'not-ready', why: `my health is ${io.health()}, I want at least ${cfg.minHealth} before a long walk` }
  if (io.food() < cfg.minFood) return { status: 'not-ready', why: `I carry ${io.food()} food, I want at least ${cfg.minFood} before a long walk` }
  st.routes = st.routes || []
  const rec = { n: (st.n = (st.n || 0) + 1), from: cfg.pickup, to: cfg.portal, distance: horizontal(cfg.pickup, cfg.portal), startedAt: now() }
  const finish = (status, why) => {
    rec.status = status; rec.why = why; rec.finishedAt = now()
    st.route = rec; st.routes.push(rec); while (st.routes.length > KEEP_ROUTES) st.routes.shift()
    save()
    return { status, why, record: rec }
  }
  const homeward = async () => {
    io.checkpoint()
    const leftAt = now()
    const back = await io.walkTo(cfg.pickup, { label: 'the pickup chest', near: 3 })
    rec.backMs = now() - leftAt; rec.back = !!back.ok
    if (!back.ok) rec.stoppedAt = io.here()
    return back
  }

  io.checkpoint()
  const start = await io.walkTo(cfg.pickup, { label: 'the pickup chest', near: 3 })
  if (!start.ok) return finish('unreachable', `could not walk to the pickup chest (${start.err || 'no path'})`)
  io.checkpoint()
  const outAt = now()
  const out = await io.walkTo(cfg.portal, { label: 'the End portal', near: 4 })
  rec.outMs = now() - outAt
  if (!out.ok) {
    const stopped = io.here()
    rec.stoppedAt = stopped; rec.remaining = horizontal(stopped, cfg.portal)
    await homeward()
    return finish('no-access', `no walkable way to the portal: stopped ${rec.remaining} blocks short at ${stopped.join(' ')} (${out.err || 'no path'}); it needs an agreed way in`)
  }
  io.checkpoint()
  const view = await io.viewFrames(cfg.portal)
  const portal = assessPortal(view.frames, { portalSeen: view.portalSeen })
  rec.portal = { center: portal.center, seen: portal.seen, eyes: portal.eyes, missing: portal.missing, open: portal.open, ambiguous: portal.ambiguous }
  log(`portal at ${cfg.portal.join(' ')}: ${portal.seen} frames seen, ${portal.eyes} eyes in, ${portal.missing} missing${portal.open ? ', open' : ''}`)
  const back = await homeward()
  if (!portal.seen) return finish('no-portal', `I reached ${cfg.portal.join(' ')} but saw no portal frame from there`)
  if (!back.ok) return finish('one-way', `I reached the portal but could not walk back (${back.err || 'no path'}), stopped at ${rec.stoppedAt.join(' ')}`)
  return finish('verified', `walked to the portal in ${Math.round(rec.outMs / 1000)}s and back in ${Math.round(rec.backMs / 1000)}s; ${portal.seen} of ${FRAMES} frames seen, ${portal.missing} eyes needed`)
}

// pack the End kit into the pickup chest from the shared warehouse; kitState is the kit loop's own run state (request, failures, history)
async function stageKit(io, config, st, { book, by, source, now = Date.now, save = () => {}, log = () => {} } = {}) {
  const cfg = normalizeEnd(config)
  const sized = endLoadout(cfg, st.route)
  st.kit = st.kit || {}
  const result = await runKit(io, { kitChest: cfg.pickup, loadout: sized.loadout }, st.kit, { book, by, source, now, save, log, holdPrefix: HOLD_PREFIX })
  return { ...result, eyes: sized.eyes, loadout: sized.loadout }
}

// is the expedition ready for the human to pick up? -> { ready, reasons: [why not], route, kit }
function readiness(config, st, now = Date.now) {
  const cfg = normalizeEnd(config)
  const reasons = []
  if (!cfg.pickup) reasons.push('no pickup chest')
  if (!cfg.portal) reasons.push('no portal named')
  const route = st.route || null
  if (!route) reasons.push('the route has not been walked')
  else if (route.status !== 'verified') reasons.push(`the last route check was ${route.status}`)
  else if (route.from?.join() !== cfg.pickup?.join() || route.to?.join() !== cfg.portal?.join()) reasons.push('the route endpoints changed')
  else if (now() - route.finishedAt > cfg.routeMaxAgeMs) reasons.push(`the route check is ${Math.round((now() - route.finishedAt) / 3600000)} h old`)
  const kit = ((st.kit && st.kit.history) || []).at(-1) || null
  const sized = endLoadout(cfg, route && route.status === 'verified' ? route : null)
  if (!kit) reasons.push('the kit has not been packed')
  else if (kit.status !== 'ready') reasons.push(`the last packing was ${kit.status}`)
  else if (kit.kitChest?.join() !== cfg.pickup?.join()) reasons.push('the pickup chest has not been checked')
  else {
    const read = new Map(kit.lines.map(line => [line.item, line.after]))
    const short = sized.loadout.filter(line => (read.get(line.item) || 0) < line.count)
    if (short.length) reasons.push(`the packed kit lacks ${short.map(line => `${line.count - (read.get(line.item) || 0)} ${line.item}`).join(', ')}`)
  }
  return { ready: reasons.length === 0, reasons, route, kit, eyes: sized.eyes }
}

module.exports = { runRoute, stageKit, readiness, endLoadout, eyesNeeded, normalizeEnd, END_PRESET, DEFAULTS, HOLD_PREFIX }
