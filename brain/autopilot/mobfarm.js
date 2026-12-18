// brain/autopilot/mobfarm.js: Smeo444's second routine (Walter 2026-11-06): his mob farm north of the birch farm. Mobs drop from the
// spawning platform (about y88) into a 2x2 shaft and land on slabs over hoppers; the hoppers feed a double chest. From the kill spot
// (south of the chest) the bot hits them through the one-block gap over the chest with a stone sword, and only that: it never breaks,
// opens or places a block of the farm. When the double chest fills, its loot goes into overflow chests a few blocks south, so the
// hoppers keep running. Between passes it waits away from the farm (its bed is 24+ blocks from the platform): a player within 24 blocks
// of the platform stops mobs spawning there.
// Config: brain/state/mobfarm.json
//   { "killSpot": [x,y,z], "killBox": {x0,x1,y0,y1,z0,z1} (the cells the mobs stand in), "chests": [[x,y,z],...] (the farm's chest),
//     "overflow": [[x,y,z],...] (chests the loot is moved to), "overflowSpots": [[x,y,z],...] (where new overflow chests may go) }
const fs = require('fs')
const los = require('../los')

module.exports = function mobfarm(G, S, M, api, log) {
  const bot = S.bot, { goals } = S, v = S.v
  const st = G.state
  const note = (m) => { try { G.note(m) } catch { log('MOBFARM', m) } }
  const read = () => { try { return JSON.parse(fs.readFileSync(api.statePath('mobfarm.json'), 'utf8')) } catch { return null } }
  const HOSTILE = /^(zombie|husk|drowned|skeleton|stray|spider|cave_spider|creeper|witch|enderman|zombie_villager|slime|phantom|bogged|silverfish)$/
  const inKill = (p, b) => p.x >= b.x0 && p.x < b.x1 + 1 && p.z >= b.z0 && p.z < b.z1 + 1 && p.y >= b.y0 - 0.5 && p.y < b.y1 + 2
  const victims = (c) => Object.values(bot.entities).filter(e => e && e !== bot.entity && e.position && HOSTILE.test(e.name || '') && inKill(e.position, c.killBox))
  // a stone sword (Walter); a wooden one only until there is cobblestone for the stone one (its chests and stores had none, 02:55)
  const sword = () => S.items().find(i => i.name === 'stone_sword') || S.items().find(i => i.name === 'wooden_sword')
  const chestFull = () => !!st.mobChestFull
  // telemetry (work order finding-ozo-mobfarm-overdue): the outcome check reports "no kills", but nothing said whether a mob ever reached the kill pocket,
  // so "none fell in" and "they fell in and were not killed" read the same. need() looks at the pocket each time the scheduler asks: keep when mobs were there.
  const sawMobs = (n) => { const s = st.mobSeen = st.mobSeen || { first: 0, last: 0, max: 0 }; const t = Date.now(); if (!s.first) s.first = t; s.last = t; s.max = Math.max(s.max || 0, n) }
  // a chest is opened only from where a player could: within 4.5 of the eye and in view. After a walk that failed (Walter's wall across the corridor) the
  // open went out anyway, and an open out of reach never answers (mineflayer waits for windowOpen with no timeout): the step hung (lab MF2a)
  const canOpen = (b) => !!b && S.eye().distanceTo(b.position.offset(0.5, 0.5, 0.5)) <= 4.5 && S.canSee(b)
  // where to aim a swing: a point on the mob that a ray from the eye reaches, entering its hit box within 3 blocks (survival reach) with no block's
  // collision shape before it. Through the one-block slit only the upper part of a mob on the hopper is in view. The old filter measured 3.2 to a point
  // 0.4 up the mob and aimed 0.6 up: a mob in the pocket of mobfarmbuild's farm (feet in the hopper's bowl) was 3.21 away by that measure and never
  // hit, and the aim point lay behind the rock under the slit (lab MF1: 0 hits)
  function aimAt(e) {
    const eye = S.eye(), p = e.position, h = e.height || 1.8, r = (e.width || 0.6) / 2
    const box = [p.x - r, p.y, p.z - r, p.x + r, p.y + h, p.z + r]
    const W = los.fastRayWorld(bot) || bot.world
    for (const f of [0.75, 0.6, 0.9, 0.45, 0.3]) {
      const pt = p.offset(0, h * f, 0), d = pt.minus(eye), len = d.norm(); if (len < 1e-6) continue
      const u = d.scaled(1 / len)
      let t0 = 0, t1 = Infinity, ok = true
      for (const [o, du, lo, hi] of [[eye.x, u.x, box[0], box[3]], [eye.y, u.y, box[1], box[4]], [eye.z, u.z, box[2], box[5]]]) {
        if (Math.abs(du) < 1e-9) { if (o < lo || o > hi) ok = false; continue }
        let a = (lo - o) / du, b = (hi - o) / du; if (a > b) [a, b] = [b, a]
        t0 = Math.max(t0, a); t1 = Math.min(t1, b)
      }
      if (!ok || t0 > t1 || t0 > 3.0) continue
      let hit = null; try { hit = W.raycast(eye, u, t0) } catch { continue }
      if (!hit) return pt
    }
    return null
  }
  // the farm's loot the bot carries (name -> count), taken out of the farm chest and not stored yet: the only things the overflow chests get. The bag
  // used to be emptied by name (arrows, bows, swords, iron ingots, shovels: farm loot, but the bot's own bow and arrows, iron sword and shovel too)
  const carried = () => (st.mobLoot = st.mobLoot || {})

  // cobblestone from its own smooth stone: set a stone block down at stoneSpot and mine it back (used for the sword here and the birch
  // farm's stone axe: G.makeCobble)
  async function makeCobble(c, n) {
    // still none: it carries smooth stone (42 of it). A stone block set down at stoneSpot (by the farm gate, where the zone allows its
    // own stone block) and mined again with the pickaxe drops cobblestone. Survival-legit, no digging of Walter's builds or the land.
    for (let i = 0; i < 3 * n && S.count('cobblestone') < n && S.count('stone') > 0 && S.toolTier('pickaxe') >= 1; i++) {
      try {
        // mobfarm.json stoneSpot: one cell outside the fence where the zone allows its own stone block (by the gate)
        const cell = c.stoneSpot ? v(...c.stoneSpot) : null
        if (!cell) break
        await S.goto(new goals.GoalNear(cell.x, cell.y, cell.z, 2), { dig: false, ms: 40000, escalate: false })
        if (!(await S.placeAgainst(S.block(cell.offset(0, -1, 0)), v(0, 1, 0), 'stone'))) break
        await S.wait(300)
        const sb = S.block(cell); if (!sb || sb.name !== 'stone') break
        await S.digBlock(sb, { force: true }); await S.pickup(4, 3000)
      } catch { break }
    }
    return S.count('cobblestone') >= n
  }
  G.makeCobble = async (n) => { const c = read(); return c ? makeCobble(c, n) : false }

  async function getSword(c) {
    if (S.items().some(i => i.name === 'stone_sword')) return true
    // with the wooden stand-in already in hand, try for cobblestone at most every 20 minutes
    if (sword() && Date.now() - (st.mobSwordTry || 0) < 20 * 60000) return true
    st.mobSwordTry = Date.now()
    if (S.count('cobblestone') < 2 || !S.has('stick')) {
      // cobblestone from the birch farm's stores (the same chests Walter said to take it from for axes)
      try {
        const site = JSON.parse(fs.readFileSync(api.statePath('site.json'), 'utf8'))
        for (const q of site.stores || site.chests || []) {
          if (S.count('cobblestone') >= 2) break
          const cb = S.block(v(...q)); if (!cb || !/chest|barrel/.test(cb.name)) continue
          await S.goto(new goals.GoalNear(q[0], q[1], q[2], 2), { dig: false, ms: 40000, escalate: false })
          if (!canOpen(S.block(v(...q)))) continue
          let box; S.closeWindows(); try { box = await bot.openContainer(cb) } catch { continue }
          try { const cob = box.containerItems().find(i => i.name === 'cobblestone'); if (cob) await box.withdraw(cob.type, null, Math.min(cob.count, 8)) } catch {} finally { try { box.close() } catch {} }
        }
      } catch {}
    }
    await makeCobble(c, 2)
    if (!S.has('stick') && S.planks() + S.logs() * 4 >= 2) await S.craft('stick', 4).catch(() => false)
    if (S.count('cobblestone') >= 2) await S.craft('stone_sword', 1).catch(() => false)
    if (!sword() && S.planks() + S.logs() * 4 >= 2) await S.craft('wooden_sword', 1).catch(() => false)
    return !!sword()
  }

  // hit every mob in the shaft from the kill spot, through the gap; never move off the spot meanwhile
  async function killPass(c) {
    // hurt: not to the slit at all (skeletons shoot through it; the pass below stops under 8, but only once the bot stood there: lab MF2c)
    if (bot.health < 8) { note('mob farm: health ' + Math.round(bot.health) + ', not going to the slit'); return { hits: 0, kills: 0 } }
    const k = v(...c.killSpot)
    if (S.dist(k.offset(0.5, 0, 0.5)) > 0.8) {
      const r = await S.goto(new goals.GoalBlock(k.x, k.y, k.z), { dig: false, ms: 60000, escalate: false })
      if (!r.ok && S.dist(k.offset(0.5, 0, 0.5)) > 1.2) { note('mob farm: could not reach the kill spot'); return { hits: 0, kills: 0 } }
    }
    const sw = sword(); if (sw) { try { await bot.equip(sw, 'hand') } catch {} }
    let hits = 0, kills = 0, idle = 0
    const t0 = Date.now()
    // every mob of the pass, those that landed during it too: the count used to look only at the ones there at the start (lab MF1: '2 mobs finished
    // (3 hits)' with three dead), and the telemetry reads it
    const before = new Set(victims(c).map(e => e.id))
    while (Date.now() - t0 < 60000) {
      S.check()
      const vs = victims(c).map(e => ({ e, aim: aimAt(e) })).filter(x => x.aim)
      if (!vs.length) { if (++idle > 6) break; await S.wait(500); continue }
      idle = 0
      if (bot.health < 8) { note('mob farm: health ' + Math.round(bot.health) + ', stopping the pass'); break }     // skeletons shoot through the slit
      const { e, aim } = vs.sort((a, b) => (a.e.health || 20) - (b.e.health || 20))[0]
      try { await bot.lookAt(aim, true); bot.attack(e); hits++; before.add(e.id) } catch {}
      await S.wait(700)                                            // a full-strength stone sword swing every 0.65 s
    }
    kills = [...before].filter(id => !bot.entities[id]).length
    return { hits, kills }
  }

  // the farm's chest: is it (nearly) full? Then move its loot into the overflow chests
  async function emptyFarmChest(c) {
    const cp = v(...c.chests[0]); const cb = S.block(cp); if (!cb || !/chest/.test(cb.name)) return 0
    // a farm from mobfarmbuild.js keeps its chest out of reach of the kill spot (behind rock): stand where it can be seen
    if (c.chestSpot) { const cs = v(...c.chestSpot); if (S.dist(cs.offset(0.5, 0, 0.5)) > 1.2) await S.goto(new goals.GoalBlock(cs.x, cs.y, cs.z), { dig: false, ms: 40000, escalate: false }) }
    if (!canOpen(S.block(cp))) { note('mob farm: the farm chest is out of reach from here'); return 0 }
    let box; S.closeWindows(); try { box = await bot.openContainer(cb) } catch { return 0 }
    let moved = 0, free = 0
    try {
      const slots = box.inventoryStart != null ? box.inventoryStart : 54
      free = slots - box.containerItems().length
      st.mobChestFull = free <= 4
      if (st.mobChestFull) {
        let errs = 0
        // one stack that will not come out (items with data: enchanted bows, damaged armor) must not stop the rest (17:00: 'farm chest full'
        // three passes running with 25 free slots in the bag and nothing moved)
        for (const it of box.containerItems()) { if (S.freeSlots() <= 2 || errs >= 6) break; try { await box.withdraw(it.type, it.metadata == null ? null : it.metadata, it.count, it.nbt || null); moved += it.count; carried()[it.name] = (carried()[it.name] || 0) + it.count } catch (e) { errs++; if (errs === 1) log('MOBFARM', 'withdraw ' + it.name + ': ' + e.message) } }
      }
    } catch {} finally { try { box.close() } catch {} }
    // loot already in the bag goes too: with the bag full (05:43, 0 free slots, the overflow chests full) nothing could be withdrawn,
    // so it returned here and never got to the new overflow chest, and the farm chest stayed full. Only what carried() lists is loot now, so it goes
    // whether or not the farm chest is full again (lab MF2e: loot kept from a run whose overflow chest was out of reach stayed in the bag)
    const loot = () => Object.entries(carried()).some(([n, k]) => k > 0 && S.count(n) > 0)
    if (!moved && !loot()) return 0
    let stored = 0
    const dump = async (q) => {
      const ob = S.block(v(...q)); if (!ob || !/chest|barrel/.test(ob.name)) return false
      await S.goto(new goals.GoalNear(q[0], q[1], q[2], 2), { dig: false, ms: 40000, escalate: false })
      if (!canOpen(S.block(v(...q)))) return false
      let b2; S.closeWindows(); try { b2 = await bot.openContainer(ob) } catch { return false }
      try {
        for (const [name, owed] of Object.entries(carried())) {
          const it = S.items().find(i => i.name === name), n = Math.min(owed, S.count(name))
          if (!it || n <= 0) { delete carried()[name]; continue }
          const had = S.count(name)
          try { await b2.deposit(it.type, null, n) } catch { /* that chest is full */ }
          const put = had - S.count(name); stored += put
          if (owed - put > 0 && S.count(name) > 0) { carried()[name] = Math.min(owed - put, S.count(name)); break } else delete carried()[name]
        }
      } catch {} finally { try { b2.close() } catch {} }
      return true
    }
    for (const q of c.overflow || []) await dump(q)
    // still holding loot: a new overflow chest at the next listed spot (never anywhere else, never by the farm itself)
    if (loot()) {
      if (!S.has('chest') && S.planks() + S.logs() * 4 >= 8) { if (S.planks() < 8) await S.craft((S.items().find(i => /_log$/.test(i.name)) || { name: 'birch_log' }).name.replace(/_log$/, '_planks'), 2).catch(() => false); await S.craft('chest', 1).catch(() => false) }
      if (S.has('chest')) for (const q of c.overflowSpots || []) {
        if ((c.overflow || []).some(o => o[0] === q[0] && o[1] === q[1] && o[2] === q[2])) continue
        const p = v(...q), b = S.block(p), g = S.block(p.offset(0, -1, 0))
        if (!b || !S.isAir(b) || !g || g.boundingBox !== 'block') continue
        await S.goto(new goals.GoalNear(p.x, p.y, p.z, 2), { dig: false, ms: 30000, escalate: false })
        if (await S.placeAgainst(g, v(0, 1, 0), 'chest')) { c.overflow = (c.overflow || []).concat([q]); fs.writeFileSync(api.statePath('mobfarm.json'), JSON.stringify(c, null, 1)); note(`mob farm: new overflow chest at ${p}`); await dump(q); break }
      }
    }
    return stored
  }

  return { id: 'mob-farm', budget: 150000, cool: 15000, need: () => {
      const c = read(); if (!c || bot.isSleeping) return false
      // after a pass that hit nothing (mobs still falling, or out of reach above the slabs) wait a minute before the next one, unless a
      // new mob has dropped in: back-to-back empty passes thrashed between the farm and home (05:01, 8 switches in 2 min)
      const vs = victims(c)
      if (vs.length) sawMobs(vs.length)
      if (Date.now() < (st.mobIdleUntil || 0) && vs.every(e => (st.mobIdleIds || []).includes(e.id))) return chestFull() && Date.now() - (st.mobChestAt || 0) > 120000
      return vs.length > 0 || (chestFull() && Date.now() - (st.mobChestAt || 0) > 120000)
    }, run: async () => {
      const c = read(); if (!c) return false
      await getSword(c)
      bot._mobFarmWork = true                                      // the reflexes leave the shaft's mobs to this step meanwhile
      let r = { hits: 0, kills: 0 }
      try { if (victims(c).length) r = await killPass(c) } finally { bot._mobFarmWork = false }
      st.mobChestAt = Date.now()
      if (!r.hits) { st.mobIdleUntil = Date.now() + 60000; st.mobIdleIds = victims(c).map(e => e.id) } else st.mobIdleUntil = 0
      const moved = await emptyFarmChest(c)
      st.mobFarm = { at: Date.now(), hits: (st.mobFarm && st.mobFarm.hits || 0) + r.hits, kills: (st.mobFarm && st.mobFarm.kills || 0) + r.kills }
      note(`mob farm: ${r.kills} mobs finished (${r.hits} hits)${moved ? ', moved ' + moved + ' items to the overflow chests' : ''}${st.mobChestFull ? ', farm chest full' : ''}`)
      G.save()
      return r.hits > 0 || moved > 0 } }
}
