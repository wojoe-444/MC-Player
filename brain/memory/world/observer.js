// brain/memory/world/observer: the actual observation source for the world memory (issue #448). It needs no planner, no autopilot and no goals:
// only the bot and its world, so it runs the same under a planner-off profile, a hand-driven bot and the autopilot.
//
// FAIR OBSERVATION (Walter's rule 1: play like a regular player, nothing through walls):
//   * blocks: a fan of rays from the eye (a head that turns), range-limited; a ray records ONLY the first block it hits. A vein is followed block by block, each
//     neighbour only if it is itself in line of sight (los.blockVisibleFrom). bot.findBlocks and any whole-chunk scan are never used to learn anything.
//   * things already known are re-checked only when they are in line of sight now; a clear view of an empty cell where ore was is how a depletion is learned.
//     The world is asked "is this chunk loaded?" (blockAt returns null) and nothing else about cells nobody can see.
//   * containers: read from the window the bot itself opened; mobs: only those with a clear line to them; digs, placements, deaths: the bot's own events.
//   * every record goes through model.observeBlock etc., which refuses what is out of range or not in view (the second lock).
// Nothing here moves the bot, digs, places or talks.
'use strict'
const los = require('../../los')
const R = require('./rules')
const I = require('./ids')

const DEFAULTS = { everyMs: 2000, rays: 160, range: 24, followMax: 24, probeMax: 40, budgetMs: 25, legMinDist: 16, legIdleMs: 6000, legMaxMs: 180000, entityRange: 24 }
const GOLDEN = 2.399963229728653
const HOSTILE = /^(zombie|zombie_villager|husk|drowned|skeleton|stray|bogged|creeper|spider|cave_spider|enderman|witch|slime|phantom|pillager|vindicator|evoker|ravager|blaze|ghast|hoglin|piglin_brute|warden|silverfish|endermite|guardian|wither_skeleton|magma_cube)$/
// what a ray stops at: anything solid, and liquids (prismarine's default skips them, but a player sees a lava lake)
// It reads only the block's state (boundingBox, name), so the fast stock raycast may cache its verdict per state id (los.stateMatcher).
const SEEN = los.stateMatcher((b) => !!b && (b.boundingBox !== 'empty' || b.name === 'water' || b.name === 'lava'))
const CONTAINER_WINDOW = /generic_9x|chest|barrel|shulker/i
const UNLOADED = Symbol('unloaded')

function fib(n) {                                          // n roughly even directions on the sphere, fixed: the observer is deterministic
  const out = []
  for (let i = 0; i < n; i++) { const y = 1 - (2 * (i + 0.5)) / n, r = Math.sqrt(Math.max(0, 1 - y * y)), th = GOLDEN * i; out.push([Math.cos(th) * r, y, Math.sin(th) * r]) }
  return out
}

// Air never matches SEEN or intersects a collision ray. Let WorldSync do the
// traversal, but avoid building full Blocks (biome, light, entity) for air.
// Keep custom worlds and overrides on their own raycast and block readers.
let stock
try {
  const proto = require('prismarine-world/src/worldsync').prototype
  stock = { proto, raycast: proto.raycast, getBlock: proto.getBlock, getBlockStateId: proto.getBlockStateId }
} catch {} // Optional optimization if Mineflayer's dependency is hoisted.
function sampleView(bot) {
  // Unmodified stock 1.21.6 world: the column-cached exact raycast in brain/los.js serves look (SEEN rays) and, through
  // los.blockVisibleFrom(view, ...), follow and recheck. Any override drops to the paths below, as before.
  const fast = los.fastRayWorld(bot)
  if (fast && fast !== bot.world) return { world: fast }
  const world = bot.world
  if (!stock || !world || bot.version !== '1.21.6' || Object.getPrototypeOf(world) !== stock.proto ||
      world.raycast !== stock.raycast || world.getBlock !== stock.getBlock ||
      !stock.getBlockStateId || world.getBlockStateId !== stock.getBlockStateId ||
      bot.registry?.blocksByStateId?.[0]?.name !== 'air') return bot
  return { world: {
    raycast: stock.raycast,
    getBlock(p) { return world.getBlockStateId(p) === 0 ? null : world.getBlock(p) }
  } }
}

function createObserver({ bot, mem, now = () => Date.now(), cfg: cfgIn = {}, log = () => {}, Vec3 = null }) {
  const V = Vec3 || require('vec3').Vec3
  const C = Object.assign({}, DEFAULTS, cfgIn)
  const slideStart = C.slideIdleStart === true
  const dirs = fib(C.rays)
  const stats = { samples: 0, rays: 0, hits: 0, recorded: 0, followed: 0, probed: 0, corrected: 0, refused: 0, mobs: 0, containers: 0, budgetCuts: 0, errors: 0, lastSampleAt: null, lastError: null }
  let timer = null, first = null, spin = 0, leg = null, lastPos = null, lastWin = null
  const listeners = []
  const dimNow = () => I.normDim(bot.game && bot.game.dimension)
  const arr = (p) => [Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)]

  function put(res) {
    if (!res) return res
    if (res.ok === false) stats.refused++
    else if (res.created || res.corrected) { stats.recorded++; if (res.corrected) stats.corrected++ }
    return res
  }

  // ---- blocks ----
  function seeBlock(pos, name, eye, dim, extra) {
    return put(mem.observeBlock({ pos, dim, name, via: 'sight', eye: { x: eye.x, y: eye.y, z: eye.z }, ...extra }))
  }
  // The name of the block at p, or UNLOADED. On a stock world with stock blockAt it reads the state id (one column lookup per
  // chunk) instead of building a Block; the name is the one bot.blockAt would give. Make one per synchronous pass.
  function namer() {
    const read = los.fastNameReader(bot)
    if (read) return (p) => { const n = read(p.x, p.y, p.z); return n === null ? UNLOADED : n }
    return (p) => { const b = bot.blockAt(p); return b ? b.name : UNLOADED }
  }
  function follow(view, startPos, startName, eye, dim, seen, memo) {
    const cls0 = R.classify(startName); if (!cls0 || cls0.cat === 'fluid') return
    const nameAt = namer()
    const q = [startPos], tried = new Set([`${startPos.x},${startPos.y},${startPos.z}`]); let n = 0
    while (q.length && n < C.followMax) {
      const p = q.shift()
      for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
        const np = new V(p.x + dx, p.y + dy, p.z + dz), k = `${np.x},${np.y},${np.z}`
        if (tried.has(k) || seen.has(k)) continue
        tried.add(k)
        const name = nameAt(np); if (name === UNLOADED) continue     // unloaded: nothing to see
        const c = R.classify(name); if (!c || c.r !== cls0.r) continue
        if (!los.blockVisibleFrom(view, eye, np, memo)) continue           // a neighbour behind the rock stays unknown
        if (!seeBlock(np, name, eye, dim)?.ok) continue
        seen.add(k); stats.followed++; n++
        q.push(np); if (n >= C.followMax) break
      }
    }
  }
  function look(view, eye, dim, t0, memo) {
    const rot = (spin++ * GOLDEN) % (2 * Math.PI), cr = Math.cos(rot), sr = Math.sin(rot), seen = new Set()
    for (let i = 0; i < dirs.length; i++) {
      if ((i & 15) === 15 && Date.now() - t0 > C.budgetMs) { stats.budgetCuts++; break }
      const d = dirs[i], dx = d[0] * cr - d[2] * sr, dz = d[0] * sr + d[2] * cr
      let hit = null
      try {
        const dir = new V(dx, d[1], dz)
        hit = los.fastRayHit(view.world, eye, dir, C.range, SEEN, bot.registry, memo)   // { position, name } without building a Block
        if (hit === undefined) hit = view.world.raycast(eye, dir, C.range, SEEN)
      } catch { hit = null }
      stats.rays++
      if (!hit || !hit.position) continue
      stats.hits++
      const key = `${hit.position.x},${hit.position.y},${hit.position.z}`
      if (seen.has(key)) continue
      seen.add(key)
      const name = hit.name || (bot.blockAt(hit.position) || {}).name
      if (!R.classify(name)) continue
      if (!seeBlock(hit.position, name, eye, dim)?.ok) continue
      follow(view, hit.position, name, eye, dim, seen, memo)
    }
  }
  // known cells in view again: a confirmation, or the news that they are gone
  function recheck(view, eye, dim, memo) {
    const known = mem.cellsNear(dim, eye, C.range, C.probeMax, (rec) => rec.st === 'p' || now() - rec.t > 60000)
    const nameAt = namer()
    for (const c of known) {
      const p = new V(c.pos.x, c.pos.y, c.pos.z)
      const name = nameAt(p); if (name === UNLOADED) continue      // chunk not loaded: leave the belief as it is
      if (!los.blockVisibleFrom(view, eye, p, memo)) continue
      stats.probed++
      seeBlock(p, name, eye, dim)
    }
  }
  function mobs(eye, dim) {
    for (const e of Object.values(bot.entities || {})) {
      if (!e || !e.position || e === bot.entity || !HOSTILE.test(String(e.name || ''))) continue
      if (e.position.distanceTo(eye) > C.entityRange) continue
      if (!los.canSee(bot, e)) continue
      stats.mobs++
      put(mem.observeHazard({ h: 'mob:' + e.name, pos: e.position, dim, via: 'sight', eye: { x: eye.x, y: eye.y, z: eye.z } }))
    }
  }

  // ---- travel: the time it really took to get somewhere ----
  function track(pos, t, dim) {
    const here = { x: pos.x, y: pos.y, z: pos.z }
    if (leg && leg.dim !== dim) { leg = null; lastPos = null }
    if (lastPos && I.dist(lastPos, here) > 80) leg = null          // a respawn or a long jump is not a walk
    const moved = lastPos ? I.dist(lastPos, here) > 0.4 : false
    // Keep the last stationary sample until departure. Once moving, count short
    // stops as part of the trip, even if the route doubles back to its origin.
    if (!leg || (slideStart && !leg.started && !moved)) leg = { from: here, t0: t, lastMove: t, dim }
    else if (moved) { leg.lastMove = t; leg.started = true }
    lastPos = here
    const idle = t - leg.lastMove >= C.legIdleMs, long = t - leg.t0 >= C.legMaxMs
    if (idle || long) {
      const net = I.dist(leg.from, here)
      if (net >= C.legMinDist) mem.observeTravel({ dim: leg.dim, from: leg.from, to: here, ms: Math.max(1000, (idle ? leg.lastMove : t) - leg.t0), ok: true, via: 'walked', slideIdleStart: slideStart })
      leg = idle && !slideStart ? null : { from: here, t0: t, lastMove: t, dim }
    }
  }

  // ---- one pass ----
  function sample() {
    const e = bot.entity; if (!e || !e.position) return null
    const t0 = Date.now(), t = now(), dim = dimNow(), eye = los.eyeOf(bot)
    stats.samples++; stats.lastSampleAt = t
    try {
      mem.breadcrumb(dim, e.position, t)
      track(e.position, t, dim)
      const view = sampleView(bot)
      // one column memo for this synchronous pass: nothing in look/recheck loads or unloads chunk columns
      const memo = los.columnMemo(view.world)
      look(view, eye, dim, t0, memo)
      recheck(view, eye, dim, memo)
      mobs(eye, dim)
    } catch (err) { stats.errors++; stats.lastError = String(err && err.message || err).slice(0, 120); log('world memory sample failed: ' + stats.lastError) }
    return { ms: Date.now() - t0 }
  }

  // ---- the bot's own events ----
  function on(ev, fn) { bot.on(ev, fn); listeners.push([ev, fn]) }
  function noteContainer(block, items, slots) {
    if (!block || !block.position) return null
    stats.containers++
    return put(mem.observeContainer({ pos: block.position, dim: dimNow(), items, slots, via: 'opened', block: block.name, eye: { x: bot.entity.position.x, y: bot.entity.position.y + 1.62, z: bot.entity.position.z } }))
  }
  const itemsOf = (win) => { const o = {}; try { for (const it of (typeof win.containerItems === 'function' ? win.containerItems() : [])) o[it.name] = (o[it.name] || 0) + it.count } catch { /* window shape differs */ } return o }
  function start() {
    if (timer) return
    on('death', () => { if (lastPos) put(mem.observeHazard({ h: 'death', pos: lastPos, dim: dimNow(), via: 'self' })); leg = null })
    on('diggingCompleted', (block) => { if (block && block.position) put(mem.observeBlock({ pos: block.position, dim: dimNow(), name: 'air', via: 'mined' })) })
    on('blockPlaced', (old, nw) => { if (nw && nw.position && R.classify(nw.name)) put(mem.observeBlock({ pos: nw.position, dim: dimNow(), name: nw.name, via: 'placed' })) })
    on('windowOpen', (win) => {
      if (!win || !CONTAINER_WINDOW.test(String(win.type || win.title || ''))) { lastWin = null; return }
      let b = null; try { b = typeof bot.blockAtCursor === 'function' ? bot.blockAtCursor(6) : null } catch { /* no cursor */ }
      lastWin = b && R.classify(b.name) && R.classify(b.name).cat === 'container' ? { win, block: b } : null
    })
    on('windowClose', (win) => {
      const w = lastWin; lastWin = null
      if (w && (win === w.win || !win)) noteContainer(w.block, itemsOf(w.win), w.win.inventoryStart)
    })
    timer = setInterval(sample, C.everyMs); if (timer.unref) timer.unref()
    first = setTimeout(sample, 500); if (first.unref) first.unref()
  }
  function stop() {
    if (slideStart) { leg = null; lastPos = null }
    if (timer) clearInterval(timer); timer = null
    if (first) clearTimeout(first); first = null
    for (const [ev, fn] of listeners.splice(0)) bot.removeListener(ev, fn)
  }
  return { start, stop, sample, noteContainer, stats, status: () => ({ running: !!timer, ...stats, cfg: C }) }
}

module.exports = { createObserver, DEFAULTS, HOSTILE }
