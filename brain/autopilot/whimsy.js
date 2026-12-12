// brain/autopilot/whimsy.js: the bot's own time (CLAUDE.md: "Part of its time is its own ... do not remove or schedule over that slot").
// Until now `whimsy` was a name in a skip list and nothing else: every "free time" decision was a rule-picked chore. This is the real step.
//
// What it does is the bot's choice, made in its dawn brief (brain/memory): one of
//   vantage   walk to the highest ground it can reach near home, look around, and save the spot (brain/state/vantage.json)
//   wander    one short walk somewhere new inside the home leash
//   home      stay at home and look around
// Once per in-game day, in full daylight, when it is healthy and fed, for at most two and a half minutes. It digs nothing and places nothing.
// No brief, or a brief that chose "none": the step never asks to run, and the list plays as before. A brief cannot put this step on hold.
//
// PERSONAL INTERESTS (issue #457, docs/WHIMSY-INTERESTS.md). Opt in with AUTOPILOT_INTERESTS=on (or 1) or the file brain/state/interests-on; `off` (AUTOPILOT_INTERESTS=0|off or the file
// interests-off) always wins, and with it off every line below this paragraph is dead code and the step is exactly the one above. With it on, and a world and player identity:
//   * on a trip (40+ blocks from home) the bot notes, with its own eyes (a line of sight, no peeking through hills), a view worth remembering; two a day at most, none near anything private
//   * in the slot it is offered a menu: an idea it has had about a ripe memory (a viewpoint noticed days ago), the old outings, REST, DECLINE, and DROP an idea it had chosen
//     It picks for itself: G.whimsyChoose(menu, ctx) if something with a mind of its own supplies one, else its taste (brain/autopilot/interests.js: distinct per player, kept per world).
//     No brief is needed (the slot is the bot's), but a brief that chose "none" is still respected: that is the bot's own plan for the day.
//   * a chosen idea means one thing: walk there and look. The walk is dig:false; this step has no way to place, break, take or open anything, and an idea that would need to is
//     only ever stored as a question for Walter (needs-permission), never chosen.
module.exports = function whimsy(G, S, M, api, log) {
  const bot = S.bot, { goals } = S, v = S.v, st = G.state
  const fs = require('fs'), path = require('path')
  const { active } = require('../memory/brief')
  const note = (m) => { try { G.note(m) } catch { log('WHIMSY', m) } }
  const file = () => api.statePath('vantage.json')
  const briefNow = () => active(G.brief, { now: Date.now(), day: bot.time && bot.time.day })
  const choice = () => { const b = briefNow(); return b && b.freeTime.choice !== 'none' ? b.freeTime : null }
  const tod = () => (bot.time && bot.time.timeOfDay) || 0
  const R = 32

  // the highest walkable ground within R of home: the top solid block of each column on a 4-block grid, with two clear blocks above it
  function highGround(h) {
    let best = null
    for (let dx = -R; dx <= R; dx += 4) for (let dz = -R; dz <= R; dz += 4) {
      if (dx * dx + dz * dz > R * R) continue
      const x = Math.floor(h.x) + dx, z = Math.floor(h.z) + dz
      for (let y = Math.floor(h.y) + 40; y >= Math.floor(h.y) - 6; y--) {
        const b = S.block(v(x, y, z)); if (!b) break                                   // not loaded
        if (b.boundingBox !== 'block') continue
        if (/leaves|water|lava|fire|cactus|magma|berry/.test(b.name)) break            // a treetop or a pond is not a place to stand
        const a1 = S.block(v(x, y + 1, z)), a2 = S.block(v(x, y + 2, z))
        if (a1 && a2 && a1.boundingBox === 'empty' && a2.boundingBox === 'empty' && !/water|lava/.test(a1.name) && (!best || y > best.y)) best = { x, y: y + 1, z }
        break
      }
    }
    return best
  }
  async function lookAround(ms) {
    const until = Date.now() + ms
    for (let i = 0; Date.now() < until; i++) { S.check(); try { await bot.look(bot.entity.yaw + Math.PI / 2, i % 2 ? -0.15 : 0.1, false) } catch { /* turning is a nicety */ } await S.wait(2500) }
  }
  const saved = () => { try { return JSON.parse(fs.readFileSync(file(), 'utf8')) } catch { return [] } }
  const dayNow = () => (bot.time && bot.time.day)
  const floored = () => { const p = bot.entity.position.floored(); return { x: p.x, y: p.y, z: p.z } }
  const slotOpen = () => !!st.home && st.whimsyDay !== dayNow() && !S.isNight() && tod() >= 2000 && tod() <= 9000 &&
    bot.health >= 16 && bot.food >= 14 && (S.skyVisible() || bot.entity.position.y >= st.home[1] - 8)

  // ---------------------------------------------------------------- the opt-in switch (same shape as AUTOPILOT_FORWARD: off always wins)
  let flagAt = -1e12, flagVal = false, override = null
  function interestsOn() {
    if (override != null) return override
    const t = Date.now(); if (t - flagAt < 2000) return flagVal
    flagAt = t
    const env = String(process.env.AUTOPILOT_INTERESTS || '').toLowerCase()
    const has = (f) => { try { return fs.existsSync(api.statePath(f)) } catch { return false } }
    flagVal = (['1', 'on', 'true'].includes(env) || has('interests-on')) && !(['0', 'off', 'false'].includes(env) || has('interests-off'))
    return flagVal
  }

  // ---------------------------------------------------------------- the per-world, per-player store (lazy; null when off or when there is no identity)
  let X = null, ident
  function identity() {
    if (ident !== undefined) return ident
    try {
      const I = require('../memory/world/identity')
      const explicit = typeof api.worldId === 'function' ? api.worldId() : api.worldId
      const world = I.resolveWorld({ explicit, worldDir: api.worldDir, bot })
      const profile = (() => { try { return api.profile && api.profile.get() } catch { return null } })()
      const player = I.resolvePlayer({ profileName: profile && profile.name, bot })
      ident = world && player ? { world, player } : null
    } catch { ident = null }
    return ident
  }
  // places the bot must not describe, from the world memory when it is running: its own and Walter's containers and anything told to be private. A caller may supply api.privateZones.
  function privateZones() {
    const zones = []
    // Let the store decline the visit if privacy information is unavailable.
    if (typeof api.privateZones === 'function') zones.push(...api.privateZones())
    {
      const w = bot._memory && bot._memory.world && bot._memory.world.data, I = require('../memory/world/ids')
      const PRIV = new Set(['self', 'walter', 'reserved'])
      if (w) {
        for (const [k, c] of Object.entries(w.containers || {})) if (c && PRIV.has(c.o)) { const p = I.parseCell(k); if (I.isPos(p)) zones.push({ x: p.x, y: p.y, z: p.z, r: 16 }) }
        for (const p of Object.values(w.places || {})) if (p && (PRIV.has(p.o) || /private|room|vault/.test(p.kind || '')) && I.isPos(p)) zones.push({ x: p.x, y: p.y, z: p.z, r: 16 })
      }
    }
    return zones
  }
  function interests() {
    if (!interestsOn()) return null
    if (X) return X
    const id = identity(); if (!id) return null
    try {
      X = require('./interests').open({ dir: path.dirname(api.statePath('memory/x')), world: id.world, player: id.player, now: () => (api.now ? api.now() : Date.now()), log: (m) => log('WHIMSY', m), privateZones, dimension: () => bot.game && bot.game.dimension })
    } catch (e) { log('WHIMSY', 'interests not opened: ' + e.message); X = null }
    return X
  }

  // ---------------------------------------------------------------- noticing a view on a trip (only with the switch on)
  const TRIP_MIN = 40, TRIP_FAR = 80, GLIMPSE_MS = 8000
  let lastGlimpse = 0
  function glimpse() {
    const x = interests(); if (!x || !st.home || !bot.entity) return null
    const day = dayNow(); if (!Number.isFinite(day)) return null
    if (S.isNight() || bot.health < 14 || bot.food < 10 || !S.skyVisible()) return null          // a calm daylight moment, in the open
    const p = bot.entity.position, away = Math.hypot(p.x - st.home[0], p.z - st.home[2])
    if (away < TRIP_MIN) return null                                                               // a view "on a trip", not the garden
    const view = require('./vista').scan(S, p, { skyOpen: true })
    if (!view || !(view.tags.includes('height') || view.tags.includes('water'))) return null    // a height or a shore is worth remembering; a flat field is not
    const tags = away >= TRIP_FAR ? view.tags.concat('far') : view.tags
    return x.observe({ pos: { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }, dim: bot.game && bot.game.dimension, day, via: 'sight', tags, score: view.score, rise: view.rise, away, during: G.lastStep || null })
  }
  const onMove = () => {
    const t = Date.now(); if (t - lastGlimpse < GLIMPSE_MS) return
    lastGlimpse = t
    try { glimpse() } catch (e) { log('WHIMSY', 'glimpse failed: ' + e.message) }
  }
  const stop = () => { try { bot.removeListener('move', onMove) } catch { /* gone already */ } }
  try { if (typeof bot._whimsyStop === 'function') bot._whimsyStop() } catch { /* an older copy is gone */ }   // a hot reload must not leave two copies noticing and writing one file
  if (typeof bot.on === 'function') { bot.on('move', onMove); bot._whimsyStop = stop }

  // ---------------------------------------------------------------- the old outings (also what a "vantage", "wander" or "home" pick from the menu does)
  async function outing(kind, c, walkOnly = false) {
    let what = kind, where = null
    if (kind === 'vantage') {
      const h = v(st.home[0], st.home[1], st.home[2])
      const p = highGround(h)
      if (!p) { note('free time: no high ground in sight, staying home instead'); what = 'home' }
      else {
        const r = await S.goto(new goals.GoalNear(p.x, p.y, p.z, 2), { dig: false, escalate: false, ms: 70000 })
        const me = bot.entity.position.floored()
        if (r.ok || (Math.abs(me.y - p.y) <= 3 && Math.hypot(me.x - p.x, me.z - p.z) <= 6)) {
          await lookAround(12000)
          where = [me.x, me.y, me.z]
          const list = saved().filter(q => Math.hypot(q.x - me.x, q.z - me.z) > 8).concat([{ x: me.x, y: me.y, z: me.z, day: bot.time && bot.time.day, at: new Date().toISOString(), note: c.note || '' }]).slice(-30)
          try { fs.writeFileSync(file(), JSON.stringify(list, null, 1)) } catch { /* the walk still happened */ }
          note(`free time: vantage point saved at ${me.x},${me.y},${me.z}`)
        } else note('free time: could not reach the high ground (' + (r.err || r.why || 'stopped') + ')')
      }
    }
    if (what === 'wander') { await G.explore(24, { walkOnly }); const me = bot.entity.position.floored(); where = [me.x, me.y, me.z] }
    if (what === 'home') {
      const h = v(st.home[0], st.home[1], st.home[2])
      if (S.dist(h) > 6) await S.goto(new goals.GoalNear(h.x, h.y, h.z, 3), { dig: false, escalate: !walkOnly, ms: 60000 })
      await lookAround(20000)
    }
    return { what, where }
  }
  const journal = (f) => { try { if (bot._journal) bot._journal.add('whimsy', f) } catch { /* the journal is a nicety */ } }

  // ---------------------------------------------------------------- the slot with interests: offer, let the bot choose, record the choice, then do the one thing a choice allows
  async function slotWithInterests(x, c) {
    const day = dayNow()
    st.whimsyDay = day; G.save()                                                                   // the slot is used once it starts, whatever comes of it
    x.propose({ day })
    for (const q of x.asks()) note('free time: I would like to ask Walter: ' + q.text)             // a question, relayed as a note; this step grants itself nothing
    const m = x.menu({ day, briefChoice: c && c.choice })
    const feel = { day, health: bot.health, food: bot.food, tod: tod() }
    let pick = null, why = '', own = false
    if (typeof G.whimsyChoose === 'function') {
      try { const r = await G.whimsyChoose(JSON.parse(JSON.stringify(m)), feel); if (r && typeof r.pick === 'string' && m.options.some(o => o.id === r.pick)) { pick = r.pick; why = String(r.why || ''); own = true } } catch { /* fall back to taste */ }
    }
    if (!pick) { const r = x.choose(m, feel); pick = r.pick; why = r.why }
    if (S.isNight() || tod() > 9000 || dayNow() !== day || bot.health < 16 || bot.food < 14 || !interestsOn()) {
      pick = 'rest'; why = 'conditions changed'
    }
    let done = x.commit({ pick, why, day, menu: m })
    if (!done.ok) { pick = 'rest'; why = 'what I picked could not be kept'; done = x.commit({ pick, why, day, menu: m }) }
    const opt = m.options.find(o => o.id === pick) || { kind: 'rest', id: 'rest' }
    note(`free time: ${opt.kind === 'revisit' ? 'revisit' : pick} (${why || 'my own call'}${own ? '; my own choice' : ''})`)
    let did = opt.kind, where = null, ideaId = null
    if (opt.kind === 'revisit') {
      ideaId = pick.slice(5)
      const o = x.data.obs[x.data.ideas[ideaId].obs]
      const r = await S.goto(new goals.GoalNear(o.pos.x, o.pos.y, o.pos.z, 2), { dig: false, escalate: false, ms: 90000 })
      const me = bot.entity.position.floored()
      if (r.ok || (Math.abs(me.y - o.pos.y) <= 3 && Math.hypot(me.x - o.pos.x, me.z - o.pos.z) <= 6)) {
        await lookAround(12000)
        const view = require('./vista').scan(S, bot.entity.position, { skyOpen: S.skyVisible() })
        const res = x.visited(o.id, { day, view })
        where = [me.x, me.y, me.z]; did = 'revisit'
        note(`free time: back at the place I noticed on day ${o.day}; ${res.enjoyed ? 'it was as good as I remembered' : 'it was not what I remembered'}`)
      } else {
        x.failed(o.id, r.err || r.why || 'stopped', { day }); did = 'revisit-failed'
        note('free time: could not get to the place I remembered (' + (r.err || r.why || 'stopped') + ')')
      }
    } else if (opt.kind === 'outing') {
      const r = await outing(pick, { note: (c && c.note) || '' }, true); did = r.what; where = r.where
    } else if (opt.kind === 'rest') {
      for (let i = 0; i < 4; i++) { S.check(); await S.wait(2500) }                                // staying put is the act
    } else if (opt.kind === 'decline') note('free time: nothing on offer appeals today, and that is fine')
    else if (opt.kind === 'abandon') note('free time: I let go of an idea I had chosen')
    journal({ choice: opt.kind, did, note: (c && c.note) || '', pos: where, ...(ideaId ? { idea: ideaId } : {}), why: String(why).slice(0, 120) })
    return true
  }

  return {
    id: 'whimsy', budget: 150000, cool: 60000,
    // a brief that chose "none" is the bot's own plan for the day and stays respected; with interests on, no brief at all still leaves the slot to the bot
    need: () => {
      const on = !!interests()
      const b = briefNow()
      if (!on && !choice()) return false
      if (on && b && b.freeTime.choice === 'none') return false
      return slotOpen()
    },
    run: async () => {
      const c = choice(), x = interests()
      if (x) return slotWithInterests(x, c)
      if (!c) return true
      st.whimsyDay = bot.time && bot.time.day; G.save()                                 // the slot is used once it starts, whatever comes of it
      note(`free time: ${c.choice}${c.note ? ` (${c.note})` : ''}`)
      const r = await outing(c.choice, c, !!S.inProjectField?.())
      journal({ choice: c.choice, did: r.what, note: c.note || '', pos: r.where })
      return true
    },
    // for tests and for a driver: the same switch, the store, the noticing, and a way to take the listener off
    interests, glimpse, setInterests: (on) => { override = on == null ? null : !!on; X = null },
    stop,
  }
}
