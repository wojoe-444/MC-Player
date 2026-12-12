// brain/negotiate/handover: the one world act of a trade, kept apart from the rules (issue #463). Opt-in with the rest of brain/negotiate; NOT exercised against a Minecraft server yet (docs/NEGOTIATE.md, limits).
// It never walks, digs, places or opens anything. A hand-over happens only when the teammate is already standing within reach and in clear sight (CLAUDE.md rule 1: line of sight, no acting through
// walls), the bot is awake and holds no lava, and the items are in its own bag. It tosses exactly the agreed number at the teammate's feet, which the teammate picks up like any dropped item.
// The engine does not believe the toss: it counts what left the giver's bag, and the taker counts what arrived in its own.
'use strict'

const sleepMs = (ms) => new Promise(r => setTimeout(r, ms))

function createTossAdapter({ bot, api = {}, names = null, reach = 4, waitMs = 700, sleep = sleepMs }) {
  const players = () => (bot.players && typeof bot.players === 'object' ? bot.players : {})
  function mateEntity(writer) {
    const want = (typeof names === 'function' ? names(writer) : names && names[writer]) || null
    for (const [user, p] of Object.entries(players())) {
      if (user === bot.username || !p || !p.entity) continue
      const low = user.toLowerCase()
      if (want && low === String(want).toLowerCase()) return p.entity
    }
    return null
  }
  const have = (item) => { let n = 0; try { for (const i of bot.inventory.items()) if (i.name === item) n += i.count } catch { /* no inventory */ } return n }
  function canGive({ to, item, units }) {
    if (bot.isSleeping) return { ok: false, reason: 'asleep' }
    try { if (api.safehand && api.safehand.holdingLava && api.safehand.holdingLava()) return { ok: false, reason: 'holding lava' } } catch { return { ok: false, reason: 'cannot check hands' } }
    const ent = mateEntity(to); if (!ent) return { ok: false, reason: 'teammate is not in view' }
    const me = bot.entity && bot.entity.position; if (!me || !ent.position) return { ok: false, reason: 'no position' }
    const d = typeof me.distanceTo === 'function' ? me.distanceTo(ent.position) : Infinity
    if (!(d <= reach)) return { ok: false, reason: 'teammate is out of reach' }
    if (typeof api.canSee !== 'function' || !api.canSee(ent)) return { ok: false, reason: 'no clear line of sight' }
    if (have(item) < units) return { ok: false, reason: 'not enough in the bag' }
    return { ok: true }
  }
  async function give({ to, item, units }) {
    const c = canGive({ to, item, units }); if (!c.ok) return c
    const ent = mateEntity(to), def = bot.registry && bot.registry.itemsByName && bot.registry.itemsByName[item]
    if (!def) return { ok: false, reason: 'unknown item' }
    try { await bot.lookAt(ent.position.offset ? ent.position.offset(0, (ent.height || 1.6) * 0.8, 0) : ent.position) } catch { return { ok: false, reason: 'cannot face teammate' } }
    if (mateEntity(to) !== ent || !canGive({ to, item, units }).ok) return { ok: false, reason: 'handover conditions changed' }
    await bot.toss(def.id, null, units)
    await sleep(waitMs)
    return { ok: true }
  }
  return { canGive, give, mateEntity }
}

module.exports = { createTossAdapter }
