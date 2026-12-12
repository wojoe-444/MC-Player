// brain/nav/travel/record: learns routes from the journeys the bot really walks (issue #449). Navigator.goto() calls begin() when a go-to starts and end(result) when it ends;
// in between this samples the bot's OWN position every 10 physics ticks (half a second). Nothing here asks the world anything it could not see: no map, no block scan, no
// pathfinder query. A journey is kept only when:
//   * nav.goto said it arrived (the bot's real position satisfied the goal: navigator.satisfied) and it was not a "follow the player" goal,
//   * nothing was dug or placed on the way (the route would depend on edits), the bot did not die, and no two samples were more than 12 blocks apart (teleport, respawn),
//   * it stayed in the overworld (the Nether has its own logged network, nav/nether.js),
//   * it was a real trip (24+ blocks from start to end) and not itself a walk along a verified route (follow.js has already credited those legs).
// The mode of each sample (walk, stairs, ladder, boat) comes from what the bot stands on or sits in: the block under its feet and the vehicle it rides.
'use strict'
const { BOAT } = require('./model')

const SAMPLE_TICKS = 10
const DEFAULTS = { sampleTicks: SAMPLE_TICKS, maxSamples: 4000 }

function modeOf(bot) {
  try {
    const v = bot.vehicle || (bot.entity && bot.entity.vehicle)
    if (v && BOAT.test(String(v.name || v.displayName || v.entityType || '').toLowerCase().replace(/^minecraft:/, ''))) return 'boat'
    const p = bot.entity.position
    const feet = bot.blockAt(p.floored())
    if (feet && /^(ladder|vine|scaffolding|twisting_vines|weeping_vines|cave_vines)$/.test(feet.name)) return 'ladder'
    const under = bot.blockAt(p.offset(0, -0.1, 0).floored())
    if ((under && /_stairs$/.test(under.name)) || (feet && /_stairs$/.test(feet.name))) return 'stairs'
  } catch { /* chunk not loaded: a walk */ }
  return 'walk'
}

function createRecorder({ bot, net, now = Date.now, log = () => {}, cfg = {}, enabled = () => true, camp = null }) {
  const C = { ...DEFAULTS, ...cfg }
  const stats = { sessions: 0, kept: 0, discarded: 0, why: {}, samples: 0 }
  let ticks = 0, session = null, attached = false
  const toks = () => ticks
  const dimOf = () => String((bot.game && bot.game.dimension) || 'overworld').replace(/^minecraft:/, '')
  const pos = () => { const p = bot.entity.position; return { x: p.x, y: p.y, z: p.z } }
  const drop = (why) => { stats.discarded++; stats.why[why] = (stats.why[why] || 0) + 1; session = null }

  function sample(final = false) {
    const s = session; if (!s || !bot.entity || !bot.entity.position) return
    const p = pos()
    if (dimOf() !== s.dim) { s.bad = 'dimension'; return }
    if (s.samples.length >= C.maxSamples) { s.bad = 'too long'; return }
    const food = Number.isFinite(bot.food) ? bot.food : null
    if (food != null && s.food != null && food < s.food) s.foodDrop += s.food - food
    if (food != null) s.food = food
    const last = s.samples[s.samples.length - 1]
    if (last && Math.abs(last.x - p.x) < 0.01 && Math.abs(last.y - p.y) < 0.01 && Math.abs(last.z - p.z) < 0.01 && !final) { s.idle++; }
    s.samples.push({ ...p, t: now() - s.t0, tk: ticks - s.k0, mode: modeOf(bot) })
    stats.samples++
  }

  const onTick = () => { ticks++; if (session && ticks % C.sampleTicks === 0) sample() }
  const onEdit = () => { if (session) session.edited = true }
  const onDeath = () => {
    if (!session) return
    const p = session.samples.length ? session.samples[session.samples.length - 1] : pos()
    drop('death')
    try { net.incident(p, 'death') } catch { /* never let bookkeeping break a death */ }
  }

  function attach() {
    if (attached) return
    attached = true
    bot.on('physicsTick', onTick); bot.on('diggingCompleted', onEdit); bot.on('blockPlaced', onEdit); bot.on('death', onDeath)
  }
  function detach() {
    if (!attached) return
    attached = false
    bot.removeListener('physicsTick', onTick); bot.removeListener('diggingCompleted', onEdit); bot.removeListener('blockPlaced', onEdit); bot.removeListener('death', onDeath)
    session = null
  }

  // Called by Navigator.goto before it plans. Returns a handle with end(result), or null when this goal is not a journey worth recording.
  function begin(goal, opts = {}) {
    try {
      if (!attached || !enabled() || opts.dynamic || !bot.entity || !bot.entity.position) return null
      if (session) drop('replaced')
      stats.sessions++
      const p = pos()
      const s = session = { dim: dimOf(), t0: now(), k0: ticks, samples: [], idle: 0, food: Number.isFinite(bot.food) ? bot.food : null, foodDrop: 0, edited: false, bad: null, label: opts.label || null, startTod: bot.time && Number.isFinite(bot.time.timeOfDay) ? bot.time.timeOfDay : null, goal }
      s.samples.push({ ...p, t: 0, tk: 0, mode: modeOf(bot) })
      return { end: (res) => end(s, res) }
    } catch (e) { log('travel record begin failed: ' + e.message); session = null; return null }
  }

  function end(s, res) {
    try {
      if (session !== s) return null                     // replaced, or dropped (death, detach)
      if (!res || !res.ok) return drop('failed')
      if (res.via) return drop('via ' + res.via)         // dug, placed, or already walked along the network
      if (s.edited) return drop('edited')
      if (s.bad) return drop(s.bad)
      sample(true)
      const first = s.samples[0], last = s.samples[s.samples.length - 1]
      if (Math.hypot(first.x - last.x, first.z - last.z) + Math.abs(first.y - last.y) < net.cfg.minJourney) return drop('too short')
      const r = net.recordJourney({ dim: s.dim, samples: s.samples, from: null, to: s.label, startTod: s.startTod, supplies: { foodDrop: Math.round(s.foodDrop * 10) / 10 }, edited: s.edited })
      session = null
      if (!r.ok) { stats.discarded++; stats.why[r.why] = (stats.why[r.why] || 0) + 1; return r }
      stats.kept++
      if (camp) { try { camp(last) } catch (e) { log('travel camp check failed: ' + e.message) } }
      return r
    } catch (e) { log('travel record end failed: ' + e.message); session = null; return null }
  }

  return { attach, detach, begin, status: () => ({ attached, active: !!session, ...stats }), modeOf: () => modeOf(bot), ticks: toks, _sample: sample }
}

module.exports = { createRecorder, modeOf, SAMPLE_TICKS }
