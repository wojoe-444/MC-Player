// brain/autopilot/discard.js: getting rid of junk (Walter 2026-11-10: "they should be discarding wooden tools ... typically you'd put the thing in
// a place you won't pick back up so that it just despawns ... maybe for a bot the best thing is like a closet exclusively for this purpose").
//
// Junk policy (S.junk): a wooden tool once a stone-or-better tool of the same kind is in the bag; poisonous potatoes. Never a tool that is
// the best of its kind, never anything else.
// Where it goes, in order:
//   1. furnace fuel: S.fuelPlan burns a junk wooden tool first when it covers the job (one item smelted each); that uses it up.
//   2. the junk chest, a single chest by the entrance of the storage room, recorded in the room (room.junk) and never taken from. Items on
//      the ground are against rule 4 (no item piles) and the bots would pick them back up; a lava pit can take over the burning once the
//      Act 2 lava farm exists.
module.exports = function discard(G, S, M, api, log) {
  const bot = S.bot, { goals } = S, v = S.v, st = G.state
  const note = (m) => { try { G.note(m) } catch { log('DISCARD', m) } }
  const SM = require('../storage-model')
  const toolKind = (n) => {
    if (n.endsWith('_pickaxe')) return 0
    if (n.endsWith('_axe')) return 1
    if (n.endsWith('_shovel')) return 2
    if (n.endsWith('_sword')) return 3
    if (n.endsWith('_hoe')) return 4
    return -1
  }
  const isStonePlus = (n) => n.includes('stone') || n.includes('iron') || n.includes('diamond') || n.includes('netherite')
  S.junk = () => {
    const items = bot.inventory.items()
    const hasBetter = [false, false, false, false, false]
    const woods = [null, null, null, null, null]
    let poison = null
    for (let i = 0; i < items.length; i++) {
      const it = items[i], n = it.name
      if (n === 'poisonous_potato') { (poison || (poison = [])).push(it); continue }
      const k = toolKind(n)
      if (k < 0) continue
      if (n.startsWith('wooden_')) (woods[k] || (woods[k] = [])).push(it)
      else if (isStonePlus(n)) hasBetter[k] = true
    }
    const out = []
    for (let k = 0; k < 5; k++) {
      if (hasBetter[k] && woods[k]) for (let j = 0; j < woods[k].length; j++) out.push(woods[k][j])
    }
    if (poison) for (let j = 0; j < poison.length; j++) out.push(poison[j])
    return out
  }
  const LD = () => M.LD
  // walk to within reach of a cell first: the server refuses a place or an open farther off than about 4.5 blocks. The room is walked into at its
  // first slice, but the junk spot can be any open cell of the room (singleSpot), and a room the bot is already in is not walked again
  // (addDouble in storage.js walks the same way)
  async function nearCell(c) { if (S.dist(c) > 3.5) await S.goto(new goals.GoalNear(c.x, c.y, c.z, 2), { dig: false, ms: 15000, escalate: false }) }
  // an open that gets no answer is an error after 8 s: the step's time budget is only checked between awaits, so a bare open could wait forever
  function openBounded(blk) { let t; return Promise.race([bot.openContainer(blk), new Promise((_, rej) => { t = setTimeout(() => rej(new Error('no window in 8 s')), 8000) })]).finally(() => clearTimeout(t)) }
  // the junk chest's spot: a single-chest spot of the room (brain/storage-model.js singleSpot), spots where opening failed are skipped (room.junkBad)
  async function junkChest(room, P) {
    if (room.junk) { const b = S.block(v(...room.junk)); if (b && b.name === 'chest') return b }
    const c = SM.singleSpot(P, (q) => S.block(q), (room.junkBad || []).concat(room.reset ? [room.reset] : [])); if (!c) return null
    if (!S.has('chest')) await S.craft('chest', 1).catch(() => false)
    if (!S.has('chest')) return null
    await nearCell(c)
    const g = S.block(c.offset(0, -1, 0))
    if (!(await S.placeAgainst(g, v(0, 1, 0), 'chest').catch(() => false))) return null
    SM.setJunk(room, c); LD().putRoom(room)
    note('discard: junk chest set up at ' + c + ' by the storage room entrance (never taken from)')
    return S.block(c)
  }
  return {
    id: 'discard', budget: 180000, cool: 600000,
    need: () => !S.isNight() && S.junk().length > 0 && !!(G.storageRoom && G.storageRoom()) && !!G.storagePlan,
    run: async () => {
      const room = G.storageRoom(), P = G.storagePlan(); if (!room || !P) return false
      if (!(await G.storageGo())) { note('discard: could not get into the storage room'); return false }
      const ch = await junkChest(room, P); if (!ch) { note('discard: no junk chest (no chest to place, or no spot)'); return false }
      let n = 0
      await nearCell(ch.position)
      if (G.storageClearAbove) await G.storageClearAbove(ch.position).catch(() => false)
      try {
        const w = await openBounded(S.block(ch.position) || ch)
        for (const it of S.junk()) { try { await w.deposit(it.type, null, it.count); n += it.count } catch {} }
        w.close()
      } catch (e) {
        // it would not open (covered, or a ghost block): this spot is dropped and the next try sets up a junk chest elsewhere in the room
        note('discard: the junk chest at ' + ch.position + ' would not open (' + e.message.slice(0, 60) + '), a new spot next time')
        room.junkBad = (room.junkBad || []).concat([[ch.position.x, ch.position.y, ch.position.z]]); SM.forget(room, ch.position); LD().putRoom(room)
        return false
      }
      note('discard: ' + n + ' junk item(s) put away in the junk chest')
      return n > 0
    }
  }
}
