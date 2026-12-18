// brain/autopilot/plan.js (survival world): processes that came out of reviewing the bot's own failures (2026-11-02, reflect.js PATTERNS:
// 92% of deaths in darkness with no torches, 88% with no sword, 88% underground, 100% with no food or armor; the step list used to end at 'coal'
// and then "explore" forever, which is how it kept walking into the dark). Each step is a capability, kept up by a repeatable process:
//   home      : the bed it respawns at is home; nights are slept there (or worked underground in a lit tunnel, never wandered)
//   vision    : torches are a staple (coal, else charcoal from logs) and home is lit in a ring
//   renewables: saplings get planted in a grove around home, so wood never depends on luck
//   defense   : shield + iron armor + iron sword as soon as iron allows
//   iron      : lit strip mining under home (the conservative, mostly-underground way of working)
//   storage   : a chest at home takes the surplus so the bag never blocks work
// Loaded by autopilot/index.js (plan(G, S, M, api, log)); hot-reloads with ap.reload().
const fs = require('fs')
const { LOG_RE, burnsToCharcoal } = require('./timber')
const FS = require('./fastscan')
const { rankOf } = require('../motor/tooltier')

module.exports = function plan(G, S, M, api, log) {
  const bot = S.bot, { goals } = S, v = S.v
  const st = G.state
  const note = (m) => { try { G.note(m) } catch { log('PLAN', m) } }
  const tier = (k) => S.toolTier(k)
  const cnt = (re) => S.count(re)
  M.st = st                                                       // mining.js keeps seen spawners in the plan state
  const cobbleRe = /^(cobblestone|cobbled_deepslate)$/
  const usablePick = it => it.name.endsWith('_pickaxe') && rankOf(it.name) <= 4 &&
    (bot.registry?.items?.[it.type]?.maxDurability ?? it.maxDurability) - (it.durabilityUsed ?? 0) >= 3
  const usablePicks = () => S.items().filter(usablePick).length
  // A single craft batch uses one recipe, so two partial stacks of different materials cannot be pooled.
  const stoneBatches = (cobble = cnt('cobblestone'), slate = cnt('cobbled_deepslate')) => Math.floor(Math.max(cobble, slate) / 3)
  const IRONKIT = require('./ironkit')
  function spareMaterial(cobble, slate) {
    // A verified first transfer must leave the other batch intact.
    const usedCobble = cobble - cnt('cobblestone'), usedSlate = slate - cnt('cobbled_deepslate')
    const other = usedCobble === 3 && !usedSlate ? 'cobbled_deepslate'
      : usedSlate === 3 && !usedCobble ? 'cobblestone' : null
    if (!other || cnt('stick') < 2 || !S.freeSlots() || route.trip()?.cargo || IRONKIT.wants(S) || S.inProjectField?.()) return null
    if (bot._combat?.engaged?.() || bot._reflexes?.holder('hands') || bot._reflexes?.holder('body') ||
        bot._breathBusyUntil > Date.now() || G.survivalDue()) return null
    return other
  }
  const ids = (re) => FS.blockIds(bot, re)
  const findBlocks = (o) => FS.findBlocks(bot, o)
  const findBlock = (o) => FS.findBlock(bot, o)
  const furnaceNear = (r) => FS.furnaceNear(S, r)
  const knownTable = (r) => FS.knownTable(S, r)
  // a table a walk could not reach is banned for 10 minutes (S.tableBanned); tool-kit neither counts nor walks to a remembered one that is banned
  const tableBanned = (p) => typeof S.tableBanned === 'function' && S.tableBanned(p)
  const rememberedTable = () => (st.tables || []).some(q => !tableBanned(v(q[0], q[1], q[2])))

  // ---------- shared sleep status (both bots run this code; the file sits in the code folder they share) ----------
  const SLEEP_FILE = require('path').join(__dirname, '..', '..', 'bots-sleep.json')
  const readSleep = () => { try { return JSON.parse(fs.readFileSync(SLEEP_FILE, 'utf8')) } catch { return {} } }
  const sleepMark = (on) => { try { const m = readSleep(); m[bot.username] = { sleeping: !!on, at: Date.now() }; const tmp = SLEEP_FILE + '.' + bot.username + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(m)); fs.renameSync(tmp, SLEEP_FILE) } catch {} }     // atomic: a torn read made readSleep() return {}, which counts as "everyone else is asleep"
  // every other bot that reported in the last minute is in bed (a bot that is offline does not count)
  const othersAsleep = () => { const m = readSleep(); return Object.entries(m).filter(([n, r]) => n !== bot.username && Date.now() - r.at < 60000).every(([, r]) => r.sleeping) }
  { const t = setInterval(() => { try { if (bot.entity) sleepMark(bot.isSleeping) } catch {} }, 15000); const prev = G.dispose; G.dispose = () => { clearInterval(t); if (prev) prev() } }

  // ---------- home ----------
  function home() {
    const scope = G._pickScope
    if (scope && 'home' in scope) return scope.home ? scope.home.clone() : null
    const ret = (val) => { if (scope) scope.home = val; return val ? val.clone() : null }
    // home is stable: keep it while that bed still stands (or its chunk is not loaded). Re-picking 'the nearest bed' every minute moved home into a trial chamber at y-22.
    if (st.home) { const hb = S.block(v(st.home[0], st.home[1], st.home[2])); if (!hb || /_bed$/.test(hb.name)) return ret(v(st.home[0], st.home[1], st.home[2])) }
    // the bed is gone: the search costs half a second, and every step's need() asks for home, so it runs at most once a minute
    // (the rebed step puts a bed back at the old spot meanwhile)
    if (st.home && Date.now() - (home.searchedAt || 0) < 60000) return ret(v(st.home[0], st.home[1], st.home[2]))
    home.searchedAt = Date.now()
    const z = S.zone && S.zone(), c = z && z.workZone ? z.workZone : null
    const from = bot.entity.position
    const beds = findBlocks({ matching: ids(/_bed$/), maxDistance: 64, count: 8 })
      .filter(p => !c || Math.hypot(p.x - c.x, p.z - c.z) <= c.r)
      .sort((a, b) => a.distanceTo(from) - b.distanceTo(from))
    if (beds.length) { st.home = [beds[0].x, beds[0].y, beds[0].z]; st.homeAt = Date.now(); G.save() }
    return ret(st.home ? v(st.home[0], st.home[1], st.home[2]) : null)
  }
  const nearHome = (r = 24) => { const h = home(); return h && bot.entity.position.distanceTo(h) <= r }
  const outdoorCell = (p) => { const b = S.block(p), a = S.block(p.offset(0, 1, 0)), g = S.block(p.offset(0, -1, 0)); return b && a && g && S.isAir(b) && S.passable(a) && S.solid(g) && !S.isLiquid(g) }

  // surface cells in a ring around home
  function ring(rMin, rMax, step) {
    const h = home(); if (!h) return []
    const out = []
    for (let dx = -rMax; dx <= rMax; dx += step) for (let dz = -rMax; dz <= rMax; dz += step) {
      const d = Math.hypot(dx, dz); if (d < rMin || d > rMax) continue
      for (let dy = 10; dy >= -12; dy--) { const p = v(h.x + dx, h.y + dy, h.z + dz); if (outdoorCell(p)) { out.push(p); break } }
    }
    return out
  }

  // ---------- steps ----------
  const torchFuel = () => cnt(/^(coal|charcoal)$/)
  // A cancelled plank craft can leave 48 wood units (no refill due) but
  // only eleven logs. Resume from that bag without converting another log.
  const hasPreparedFuel = () => {
    if (S.logs() !== 11 || S.inProjectField?.()) return false
    const fuel = S.fuelPlan(3)
    // Cancellation after the stick craft leaves only the two fuel planks.
    const required = cnt('stick') >= 3 ? 2 : 4
    return fuel?.have >= required && /_planks$/.test(fuel.name) && !/^(crimson|warped)_/.test(fuel.name)
  }
  // the charcoal input: the most plentiful wood that smelts (wood blocks too: the Earth map's trees are oak_wood, acacia_wood..., and torches failed x5 with 19 of them in the bag, 2026-11-09).
  // burnsToCharcoal is the same list SMELT_OF reads, so the pick always passes the smelt contract; a nether stem (in LOG_RE) never smelts.
  const logName = () => { const t = {}; for (const i of S.items()) if (burnsToCharcoal(i.name)) t[i.name]
    = (t[i.name] || 0) + i.count; return Object.entries(t).sort((a, b) => b[1] - a[1]).map(x => x[0])[0] || null }
  // never go underground with a single pickaxe and no way to make another: that stranded the bot at y-22 with no tool and no wood (2026-11-03)
  const spareTools = () => S.count(/^(stone|iron|diamond)_pickaxe$/) >= 2 || (cnt(cobbleRe) >= 3 && (S.count('stick') >= 2 || S.logs() >= 1 || S.items().some(i => /_planks$/.test(i.name) && i.count >= 2)))
  // a trip away from home only starts with enough daylight to come back (died at dusk 80 blocks out with 2 hp, 23:24)
  // a mine far from home (the dry sites are ~100 blocks out): the trip home takes a couple of minutes and the bot must be back before dark.
  // It came up at the shaft at dusk and a zombie pack and a skeleton killed it on the walk home (13:44)
  // (and not straight after dawn either: the night's skeletons still stand in the forest shade on the way; two deaths at 226-229,87,-371,
  // 13:44 and 14:04, the second at time 0-1200)
  // the one laddered shaft per area, shared by both bots (brain/autopilot/ladder.js, Walter 2026-11-10)
  delete require.cache[require.resolve('./ladder')]
  const LD = require('./ladder')(bot, S, goals, v, log); M.LD = LD
  S.isShaftCell = (p) => { try { return LD.isShaftCell(p) } catch { return false } }
  // the mob farm's spawning platform (registered room type 'mobfarm'; the platform is its top layers): no torch there, in either bot's runtime
  S.noTorchAt = (p) => { try { return LD.rooms().some(r => r.type === 'mobfarm' && r.box && r.platformY != null && p.x >= r.box.x0 - 1 && p.x <= r.box.x1 + 1 && p.z >= r.box.z0 - 1 && p.z <= r.box.z1 + 1 && p.y >= r.platformY - 2 && p.y <= r.platformY + 3) } catch { return false } }
  // cells that stay open whatever else wants to fill them (nav's breach refill): shaft columns, storage rooms and the corridor to each
  bot._keepOpen = (p) => {
    try {
      if (LD.isShaftCell(p)) return true
      for (const r of LD.rooms()) {
        const b = r.box; if (!b) continue
        if (p.x >= b.x0 && p.x <= b.x1 && p.y >= b.y0 && p.y <= b.y1 && p.z >= b.z0 && p.z <= b.z1) return true
        const sh = LD.shafts().find(q => q.id === r.shaft); if (!sh) continue
        const e = sh.entry
        if (p.y < r.y || p.y > r.y + 1) continue
        const inX = p.x >= Math.min(e[0], b.x0) && p.x <= Math.max(e[0], b.x1), inZ = p.z >= Math.min(e[2], b.z0) && p.z <= Math.max(e[2], b.z1)
        if (inX && inZ && (p.x === e[0] || p.z === e[2])) return true
      }
    } catch {}
    return false
  }
  // Up from underground by the laddered shaft, never by digging: a go-to from the mine to a target well above (stash heading home, Smeo444
  // 04:29) made nav escalate and tunnel up through gravel into lava, and the bot died. When the goal is more than 6 blocks up, there is no
  // sky, and a recorded shaft within 48 blocks spans the bot's level, the bot walks to the shaft at its own level and climbs it first.
  if (!S._gotoNoShaft) {
    const innerGoto = S.goto
    let riding = false
    S.goto = async (goal, o = {}) => {
      // Down by the shaft too: a go-to from the surface to a goal deep below made nav escalate and tunnel down and across into lava
      // (OzoGo444 died 06:05 at -6018,46,-2346 heading for the shaft foot). When the goal is more than 6 blocks down and a recorded shaft
      // within 48 blocks of the goal reaches its level, the bot goes in at the top and rides the ladder down to that level first.
      try {
        const gy0 = goal ? (goal.y != null ? goal.y : (goal.pos && goal.pos.y)) : null, me0 = bot.entity.position, gx = goal && (goal.x != null ? goal.x : goal.pos && goal.pos.x), gz = goal && (goal.z != null ? goal.z : goal.pos && goal.pos.z)
        if (!riding && gy0 != null && gx != null && me0.y - gy0 > 6) {
          const sh = LD.nearestShaft({ x: gx, z: gz }, 48)
          const failedAt = (bot._shaftFail || {})[sh ? sh.id : ''] || 0
          if (sh && sh.bottom && sh.bottom[1] <= gy0 + 1 && sh.entry[1] - 3 <= me0.y && Date.now() - failedAt > 180000) {
            riding = true
            try {
              const ok = (await LD.enterTop(sh)) && (await LD.rideTo(sh, Math.max(sh.bottom[1], Math.floor(gy0))))
              log('PLAN', 'down the laddered shaft before a go-to ' + Math.round(me0.y - gy0) + ' blocks down: ' + ok)
              if (!ok) { bot._shaftFail = bot._shaftFail || {}; bot._shaftFail[sh.id] = Date.now() }
            } finally { riding = false }
          }
        }
      } catch (e) {
        if (e?.name === 'AbortError' || e?.name === 'StepTimeout' || e?.name === 'Interrupt' || S.isAbort?.(e)) throw e
        log('PLAN', 'shaft-first go-to (down): ' + e.message)
      }
      try {
        const gy = goal ? (goal.y != null ? goal.y : (goal.pos && goal.pos.y)) : null, me = bot.entity.position
        if (!riding && gy != null && gy - me.y > 6 && !S.skyVisible()) {
          const sh = LD.nearestShaft(me, 48)
          if (sh && sh.bottom && sh.bottom[1] <= me.y + 1 && sh.entry[1] > me.y + 4 && sh.entry[1] >= gy - 12) {
            riding = true
            try {
              // a shaft that failed recently is not tried again for 3 minutes (no fast loop of failed climbs)
              const failedAt = (bot._shaftFail || {})[sh.id] || 0
              if (Date.now() - failedAt > 180000 && S.dist(v(sh.entry[0], me.y, sh.entry[2])) < 24) {
                // a goal inside the shaft is reached by riding to its level, as the ride down does: climbing to the top and walking back down the same
                // ladder to a goal 12 blocks up was the shuttle (flag-custom-ladder-shuttle). Only a goal above the top is climbed out to the surface.
                const inShaft = Math.floor(gy) < sh.entry[1]
                const up = (await LD.enterColumn(sh)) && (inShaft ? await LD.rideTo(sh, Math.floor(gy)) : await LD.up(sh))
                log('PLAN', 'up the laddered shaft before a go-to ' + Math.round(gy - me.y) + ' blocks up: ' + up)
                if (!up) { bot._shaftFail = bot._shaftFail || {}; bot._shaftFail[sh.id] = Date.now() }
              }
            } finally { riding = false }
          }
        }
      } catch (e) {
        if (e?.name === 'AbortError' || e?.name === 'StepTimeout' || e?.name === 'Interrupt' || S.isAbort?.(e)) throw e
        log('PLAN', 'shaft-first go-to: ' + e.message)
      }
      return innerGoto(goal, o)
    }
    S._gotoNoShaft = innerGoto
  }
  const ladderShaft = () => st.mine && st.mine.ladder ? { expedition: !!G.ironRoute?.trip(), id: st.mine.shaft, entry: st.mine.entry, bottom: st.mine.bottom, wall: st.mine.wall || [1, 0] } : null
  const farMine = () => { try { const h = home(); return !!(st.mine && st.mine.entry && h && Math.hypot(st.mine.entry[0] - h.x, st.mine.entry[2] - h.z) > 48) } catch { return false } }
  const daylightLeft = () => { const t = bot.time && bot.time.timeOfDay; return typeof t === 'number' && t < 11500 ? 11500 - t : 0 }
  const route = G.ironRoute = require('./expedition').route(G, S, LD, home)
  // the lit tree farm has grown trees to harvest (natural trees are kept): wood-stock takes its wood from there
  const bagHasRoom = () => { try { const n = S.freeSlots(); return !(typeof n === 'number' && n < 1) } catch { return true } }
  const farmGivesWood = () => !!(api.treefarm && api.treefarm.farm.has() && !api.treefarm.naturalPolicy({ logs: S.logs() + Math.floor(S.planks() / 4) }).natural)
  // Give other work a turn after a stalled descent, including in shadow
  // retry mode. A changed checkpoint or actual descent reopens it early.
  let stalledEntry
  const entryHeld = (trip, sh) => stalledEntry && stalledEntry.trip === trip &&
    Date.now() < stalledEntry.until && sh?.id === stalledEntry.id &&
    sh.bottom[1] === stalledEntry.bottom && bot.entity.position.y >= stalledEntry.y
  const waitingForEntry = () => stalledEntry && Date.now() < stalledEntry.until && route.trip() && home() &&
    entryHeld(route.trip(), LD.nearestShaft(home(), 250))
  // Use full recipes, not fractional ladders. A short craft should let
  // wood-stock run, even with a registered shaft and a normal wood reserve.
  const ladderLogs = (n) => {
    const sticks = Math.ceil(Math.max(0, n - cnt('ladder')) / 3) * 7
    const planks = Math.ceil(Math.max(0, sticks - cnt('stick')) / 4) * 2
    return Math.max(0, Math.ceil((planks - S.planks()) / 4))
  }
  function shaftEntry(h0, trip) {
    // the entry: open flat ground 5-10 out from the bed, off the shelter, the farm and the grove, no water beside it
    let entry = null
    for (let r = 5; r <= 10 && !entry; r++) for (let a = 0; a < 16 && !entry; a++) {
      const x = Math.round(h0.x + r * Math.cos(a * Math.PI / 8)), z = Math.round(h0.z + r * Math.sin(a * Math.PI / 8))
      for (let yy = h0.y + 3; yy >= h0.y - 3; yy--) { const c = v(x, yy, z), g = S.block(c.offset(0, -1, 0)), a1 = S.block(c), a2 = S.block(c.offset(0, 1, 0))
        if (!g || !a1 || !a2 || g.boundingBox !== 'block' || /leaves|log|wood|water|chest|bed|planks|farmland|torch/.test(g.name) || !S.isAir(a1) || !S.isAir(a2)) continue
        if ((S.inShelter && S.inShelter(c)) || nearList(c, st.farm, 2) || nearList(c, st.grove, 2) || S.hazardNear(c.offset(0, -1, 0), 2).water) break
        if (trip && (S.zoneRefuses?.(c) || S.isEstablished(g) || S.noDigAt?.(g.position, g.name) || inPen(c) ||
          (st.avoidMines || []).some(q => Math.hypot(x - q[0], z - q[2]) < (q[3] || 48)))) break
        entry = c; break }
    }
    return entry
  }
  const shaftLadders = entry => Math.min(64, Math.max(1, entry.y - 14))
  // At home we can price the actual site before dispatching iron. Recheck
  // the registry and terrain at execution, never reserve a site here.
  function shortWood() {
    const trip = route.trip()
    if (trip?.stage !== 'prepare') return false
    if (st.ironLadders) return S.logs() < ladderLogs(st.ironLadders)
    if (st.mine?.ladder || injured() || !route.atHome()) return false
    const h = home()
    if (S.logs() >= ladderLogs(shaftLadders(h.offset(0, 3, 0)))) return false
    const scope = G._pickScope
    if (scope && 'shaftWood' in scope) return scope.shaftWood
    const entry = !LD.nearestShaft(h, 250) && shaftEntry(h, trip)
    const short = !!entry && S.logs() < ladderLogs(shaftLadders(entry))
    if (scope) scope.shaftWood = short
    return short
  }
  const needsFuel = () => route.trip()?.stage === 'deliver' && S.fuelPlan?.(1) === null
  route.needsWood = () => shortWood() || needsFuel()
  let missedDeliveryWalk = null
  async function stockLadders(trip, n) {
    if (cnt('ladder') < n) await LD.ensureLadders(n, { expedition: true })
    if (cnt('ladder') >= n) { delete st.ironLadders; return true }
    st.ironLadders = n
    route.mark(trip, 'prepare', 'ladder crafting short')
    G.save()
    return route.fail('short of ladders ' + cnt('ladder') + '/' + n)
  }
  const { cannotHeal } = require('./skills')
  const injured = () => cannotHeal(S)
  const ironUnits = () => cnt('iron_ingot') + cnt('raw_iron')
  const ARMOR = [['iron_chestplate', 8, 'torso'], ['iron_leggings', 7, 'legs'], ['iron_helmet', 5, 'head'], ['iron_boots', 4, 'feet']]
  const worn = (slot) => { try { return bot.inventory.slots[bot.getEquipmentDestSlot(slot)] } catch { return null } }
  // armor tiers: an item counts as an upgrade only over an empty slot or a lower tier
  const ARMOR_TIER = { leather: 1, golden: 2, chainmail: 3, iron: 4, diamond: 5, netherite: 6, turtle: 2 }
  const armorUp = (it) => { const m = /^([a-z]+)_(helmet|chestplate|leggings|boots)$/.exec(it.name); if (!m) return false
    const w = worn({ helmet: 'head', chestplate: 'torso', leggings: 'legs', boots: 'feet' }[m[2]]); if (!w) return true
    const wm = /^([a-z]+)_/.exec(w.name); return (ARMOR_TIER[m[1]] || 0) > (ARMOR_TIER[wm && wm[1]] || 0) }
  // armor first: the iron for the next piece of protection, banked as soon as it is in the bag (78 ingots smelted on 11-05 went with the
  // deaths before any armor was made). null when the shield and all four iron pieces are on.
  // Walter 2026-11-10: NO ARMOR (except free mob-farm drops). It warped the incentives: the bot mined iron for armor as its 'phase 2'
  // instead of building industry. Only the shield (1 iron, not armor) is still banked for.
  const NO_ARMOR = true
  const nextGearCost = () => { if (!hasShield()) return 1; if (NO_ARMOR) return null; const a = ARMOR.find(([n, c, sl]) => !S.has(n) && !(worn(sl) && worn(sl).name === n)); return a ? a[1] : null }
  const hasShield = () => S.has('shield') || (worn('off-hand') && worn('off-hand').name === 'shield')
  // the next gear is in hand when its own step can make it: the shield also needs its wood (the shield step's need: 6 planks, or the logs for them). With no
  // wood, iron alone sent the trip up after every tunnel to make a shield it could not make (finding-ozo-iron-goal-shaft-shuttle)
  const gearWithin = () => nextGearCost() != null && ironUnits() >= nextGearCost() && (hasShield() || S.logs() * 4 + S.planks() >= 6)

  const steps = [
    { id: 'night-home', budget: 660000, need: () => S.isNight() && !bot.isSleeping && !!home() && Date.now() > (st.noSleepUntil || 0) && Math.floor(bot.entity.position.y) > 50 && (!st.waitBedForOthers || othersAsleep()), cool: 30000, run: async () => {
      st.waitBedForOthers = false
      const h = home()
      const shipment = route.trip(), owner = S.ctx, deadline = S.stepDeadline
      const cargo = shipment?.stage === 'return' ? shipment.cargo : 0
      const baseline = shipment?.baseline
      // with a shelter round the bed: to the cell outside its door first, then in through the door to a floor cell beside the bed.
      // A plain go-to near the bed ended on the shelter roof twice (13:01, 14:48: 'cannot sleep: the bed is too far').
      let r
      if (st.shelterDoor && G.role !== 'assistant') r = await G.enterShelter()
      else r = await S.goto(new goals.GoalNear(h.x, h.y, h.z, 2), { dig: false, ms: 90000 })
      const bed = findBlock({ matching: ids(/_bed$/), maxDistance: 4 })
      if (!bed) { st.noSleepUntil = Date.now() + 120000; return !!r.ok }
      try { await bot.sleep(bed); note('sleeping at home') } catch (e) { note('cannot sleep: ' + e.message); st.noSleepUntil = Date.now() + 5 * 60000; return true }
      // the night does not skip while another player is up, so stay in bed until morning: getting up after 2 minutes sent it out among the mobs
      // the assistant (Walter 2026-11-05): a minute in bed, then up again if the other bot is not in bed too (the night cannot skip anyway);
      // when the other bot lies down later, back to bed (the need() above re-opens as soon as the shared file says so)
      const t0 = Date.now(), asleep = bot.isSleeping; let roseEarly = false
      while (bot.isSleeping && S.isNight() && Date.now() - t0 < 600000) {
        await S.wait(1000); sleepMark(true)
        if (G.role === 'assistant' && Date.now() - t0 > 60000 && !othersAsleep()) { roseEarly = true; break }
      }
      if (bot.isSleeping) { try { await bot.wake() } catch {} }
      sleepMark(false)
      if (roseEarly) { st.noSleepUntil = 0; st.waitBedForOthers = true; note('up after a minute: the other bot is not in bed') }
      else st.noSleepUntil = Date.now() + 5 * 60000
      // The shelter walk can finish a failed loaded return. Record arrival
      // only. The next picker still owns survival, fuel and the smelt receipt.
      if (cargo && r?.ok && asleep && !bot.isSleeping && !S.isNight() && shipment === route.trip() &&
          shipment.stage === 'return' && shipment.cargo === cargo && owner === S.ctx && !S.aborted() &&
          deadline === S.stepDeadline && Date.now() < deadline && home()?.equals(h) && route.atHome() &&
          shipment.baseline === baseline && cnt('raw_iron') >= baseline + cargo) {
        S.check()
        route.mark(shipment, 'deliver', 'home with loaded iron after sleep')
      }
      return true } },

    // logName() in need too: S.logs() counts nether stems, which run() can never smelt, so a bag of crimson_stem alone failed the step every minute
    { id: 'torches', need: () => cnt('torch') < 24 && (torchFuel() > 0 || ((S.logs() >= 12 || hasPreparedFuel()) && !!logName() && (S.has('furnace') || cnt(cobbleRe) >= 8 || furnaceNear(32)))), cool: 60000, run: async () => {
      if (!torchFuel()) {
        const ln = logName(); if (!ln) return false
        if (S.logs() < 12 && !hasPreparedFuel()) return false
        // At the wood-stock threshold, one log gives two planks for three
        // charcoal and two for sticks. Make sticks before the furnace can
        // take a spare plank. Leave project inventory to its normal budget.
        if (S.logs() === 12 && cnt('torch') < 20 && S.count(ln) >= 4 && /_(log|wood)$/.test(ln) && !S.inProjectField?.()) {
          const planks = ln.replace(/^stripped_/, '').replace(/_(log|wood)$/, '_planks')
          const fuel = S.fuelPlan(3)
          if (fuel && (LOG_RE.test(fuel.name) || (fuel.name === planks && fuel.have === 1))) {
            S.check()
            const target = cnt(planks) + 4
            await S.craft(planks, target, { noTable: true, onHandOnly: true })
            S.check()
          }
        }
        if (hasPreparedFuel() && cnt('stick') < 3) {
          S.check()
          await S.craft('stick', 3, { noTable: true, onHandOnly: true })
          S.check()
          if (cnt('stick') < 3) return false
        }
        // the wood reserve counts all logs: 8 oak + 4 birch gave count(oak) - 8 = 0 to smelt and the step failed every minute (torches failed x10)
        // Budget the whole bag. A log can be input or fuel, never both.
        // One extra log makes up to eight sticks for the six torch batches.
        let batch = Math.min(6, S.logs() - 8, S.count(ln))
        for (; batch > 0; batch--) {
          const fuel = S.fuelPlan(batch)
          if (!fuel || fuel.have * fuel.per < batch) continue
          const reserve = 8 + (cnt('stick') < batch ? 1 : 0)
          const burn = LOG_RE.test(fuel.name) ? Math.ceil(batch / fuel.per) : 0
          if (S.logs() >= reserve + batch + burn &&
              (fuel.name !== ln || S.count(ln) >= batch + burn)) break
        }
        if (batch <= 0) return false
        const got = await S.smelt(ln, batch, { minLogsAfterSmelt: 8 + (cnt('stick') < batch ? 1 : 0) })
        note('charcoal from ' + ln + ': ' + got)
      }
      const n = torchFuel(); if (!n) return false
      // one batch (1 fuel + 1 stick = 4 torches) at a time: asking for 24 at once fails when coal and charcoal are split across two recipe variants
      let ok = false
      for (let i = 0; i < 16 && torchFuel() > 0 && cnt('torch') < 64; i++) {
        const before = cnt('torch')
        // Once this step's stock threshold is met, keep the last coal or
        // charcoal for the expedition's next furnace load. Recheck after each craft.
        if (before >= 24 && torchFuel() === 1 && route.trip()?.stage === 'prepare') break
        await S.craft('torch', before + 4)
        if (cnt('torch') <= before) break
        ok = true
      }
      note('torches now ' + cnt('torch'))
      return ok } },

    // ---- restock: after a death the bag is empty but the home chest is not. Take back the basics before anything else. ----
    { id: 'restock', budget: 120000, need: () => !!home() && Date.now() > (st.restockAt || 0) && (tier('pickaxe') < 1 || cnt(cobbleRe) < 8 || cnt('torch') < 8 || S.foodPoints() < 8 || S.logs() + S.planks() < 4), cool: 60000, run: async () => {
      st.restockAt = Date.now() + 3 * 60000
      const h = home()
      // the home chests at floor level only: two chests in the hollow under the shelter floor (188/191,68,-292) cannot be reached from the
      // house, and the walk for them ended on the shelter roof, stuck, three times (06:58-07:06)
      const chests = findBlocks({ matching: ids(/^chest$/), maxDistance: 16, count: 10, point: h }).filter(p => Math.abs(p.y - h.y) <= 1).slice(0, 6)
      if (!chests.length) return false
      const tools = [/_pickaxe$|_sword$|_axe$|^shield$/, 9]
      const want = [[cobbleRe, 48], [/_log$/, 16], [/_planks$/, 8], [/^stick$/, 8], [/^torch$/, 64], [/^(coal|charcoal)$/, 32], [/^(bread|dried_kelp|cooked_[a-z_]+|baked_potato|apple|sweet_berries|carrot)$/, 32], tools, [/^crafting_table$/, 1], [/^furnace$/, 1], [/_sapling$/, 8], [/^(raw_iron|iron_ingot)$/, 64], [/^dirt$/, 16], [/^(string|fishing_rod)$/, 8]]
      let took = 0
      for (const cp of chests) {
        S.check()
        // plain walking only: the escalating go-to climbed onto the shelter roof over the home chests and stood there, stuck (06:58, 07:03)
        let r = await S.goto(new goals.GoalLookAtBlock(cp, bot.world, { reach: 3.5 }), { dig: false, ms: 25000, escalate: false })
        if (!r.ok) r = await S.goto(new goals.GoalNear(cp.x, cp.y, cp.z, 2), { dig: false, ms: 20000, escalate: false })
        if (!r.ok && S.eye().distanceTo(cp.offset(0.5, 0.5, 0.5)) > 4.4) continue
        S.check()
        let c; S.closeWindows(); try { c = await bot.openContainer(bot.blockAt(cp)) } catch (e) {
          if (S.isAbort(e) || e?.name === 'StepTimeout') throw e
          continue
        }
        try {
          // Mineflayer copies the window inventory back to the bag on close.
          const bag = () => c.items ? c.items() : S.items()
          const count = re => bag().reduce((n, i) => n + (re.test(i.name) ? i.count : 0), 0)
          const items = c.containerItems()
          const queue = items.filter(i => tools[0].test(i.name))
          async function take(it, w, priority = false) {
            S.check()
            const have = count(w[0]), n = Math.min(it.count, w[1] - have)
            if (n <= 0 || c.selectedItem) return
            try {
              // withdraw(type) would take a worn stack ahead of the chosen pick.
              const first = priority && c.containerItems().find(i => i.type === it.type)
              if (first && !usablePick(first)) {
                if (!c.emptySlotCount() || c.slots[it.slot] !== it) return
                await bot.transfer({ window: c, itemType: it.type, metadata: null, count: 1,
                  sourceStart: it.slot, sourceEnd: it.slot + 1, destStart: c.inventoryStart, destEnd: c.inventoryEnd })
              } else await c.withdraw(it.type, null, n)
            } catch (e) { if (S.isAbort(e) || e?.name === 'StepTimeout') throw e }
            took += Math.max(0, count(w[0]) - have)
            S.check()
          }
          // Promote one pick only at a tool position. Keep food and other supplies in place.
          async function takePick() {
            if (bag().some(usablePick) || count(tools[0]) >= tools[1]) return false
            const picks = queue.filter(usablePick).sort((a, b) => rankOf(a.name) - rankOf(b.name))
            for (const pick of picks) {
              queue.splice(queue.indexOf(pick), 1)
              await take(pick, tools, true)
              if (bag().some(usablePick)) return true
            }
            return false
          }
          let firstTool = true
          for (const it of items) {
            const w = want.find(([re]) => re.test(it.name)); if (!w) continue
            if (w !== tools) { await take(it, w); continue }
            if (firstTool) {
              firstTool = false
              if (await takePick()) continue
            }
            if (!queue.length) continue
            // Keep the ordinary tool order, but fill the kit's spare from a usable
            // stack of the same type before a worn one consumes the last slot.
            const next = queue.shift()
            if (next.name.endsWith('_pickaxe') && !usablePick(next) && bag().filter(usablePick).length === 1) {
              const spare = queue.findIndex(i => i.type === next.type && usablePick(i))
              if (spare >= 0) {
                const pick = queue[spare]
                queue[spare] = next
                await take(pick, w, true)
                continue
              }
            }
            await take(next, w)
          }
        } finally { try { c.close() } catch {} }
      }
      if (!took) st.restockAt = Date.now() + 15 * 60000   // nothing useful in the chests: don't keep walking back
      note(`restock: took ${took} items from the home chests`)
      return took > 0 } },

    // ---- tools never run out: both pickaxes wore out at y23 and inventory (2x2) crafting is unreliable on this server, so the bot was stranded.
    // Keep a spare pickaxe and a crafting table in the bag; with no tool and no table, walk back to a remembered table first. ----
    // due only when the bag holds the wood for the craft it would run (work order step-tool-kit, reopened): the table takes four planks unless one is in the bag,
    // a wooden pickaxe three planks and two sticks, a stone pickaxe three cobblestone and two sticks. With less wood each craft fails in about two seconds,
    // and the picker ran the step again and again (the same fault as wooden-tools and stone-tools in goals.js)
    { id: 'tool-kit', budget: 240000, need: () => {
      // the run crafts a table first when the bag has none (four planks), then the pickaxe; a stone pickaxe with no table in the bag is made at a remembered or known table
      const kitUnits = S.logs() * 4 + S.planks(), kitTable = S.has('crafting_table') ? 0 : 4, kitSticks = S.count('stick') >= 2 ? 0 : 2, kitCobble = stoneBatches() > 0
      const kitStone = () => kitUnits >= kitSticks + kitTable || (kitUnits >= kitSticks && (rememberedTable() || !!knownTable(48)))
      // the iron kit (ironkit.js) counts a log as eight sticks and a plank as two, but its craft needs a table (four planks when none is in the bag,
      // remembered or known) and the sticks as planks: two planks make four sticks. Due only when the planks cover the table and those sticks.
      const kitIron = () => {
        const kitTableWood = (S.has('crafting_table') || rememberedTable() || !!knownTable(48)) ? 0 : 4
        const kitStickWood = (n) => 2 * Math.ceil(Math.max(0, n - S.count('stick')) / 4)
        return (IRONKIT.wantsPick(S) && kitUnits >= kitTableWood + kitStickWood(2)) || (IRONKIT.wantsLadders(S) && kitUnits >= kitTableWood + kitStickWood(7))
      }
      return (tier('pickaxe') < 1 && (kitCobble ? kitStone() : S.logs() + S.planks() >= 3 && kitUnits >= kitTable + 3 + kitSticks)) || (!S.has('crafting_table') && S.logs() + S.planks() >= 2 && kitUnits >= 4) || (kitCobble && !route.trip()?.cargo && usablePicks() < 2 && kitStone()) || (IRONKIT.wants(S) && kitIron()) }, cool: 60000, run: async () => {
      // why a failed run failed (G.stepWhy, the journal's result line): the bag's wood, the table and the picks as they stand then. The journal had only "fail" (work order step-tool-kit)
      // a telemetry error must not break the step: a bag or world that cannot be read gives the plain line
      const kitWhy = () => { try { return `tool-kit not done: ${usablePicks()} usable picks, table in bag ${S.has('crafting_table')}, table remembered ${rememberedTable()}, table known within 48 ${!!knownTable(48)}; bag ${S.logs()} logs, ${S.planks()} planks, ${S.count('stick')} sticks, ${cnt(cobbleRe)} cobblestone` } catch { return 'tool-kit not done (the bag or the world could not be read for the reason)' } }
      const tbl = S.tableNear(4.5)
      if (tbl) { const p = tbl.position; st.tables = [[p.x, p.y, p.z]].concat((st.tables || []).filter(q => q[0] !== p.x || q[2] !== p.z)).slice(0, 6) }
      if (!tbl && !S.has('crafting_table')) {
        const known = (st.tables || []).map(q => v(q[0], q[1], q[2])).filter(q => { const b = S.block(q); return !tableBanned(q) && (!b || b.name === 'crafting_table') && (bot.entity.position.y < 56 || !home() || q.y >= home().y - 8) }).sort((a, b) => S.dist(a) - S.dist(b))[0]   // the nearest one; from the surface, not a table down in the caves
        let target = known
        if (!target && home()) {
          const matching = ids(/^crafting_table$/), first = findBlock({ matching, maxDistance: 48, point: home() })?.position
          target = first && tableBanned(first) ? findBlocks({ matching, maxDistance: 48, point: home(), count: 32 }).find(p => !tableBanned(p)) : first
        }
        // one plain walk: an escalating go-to digs, bridges and pillars for minutes past this step's time box (the idle stall; #376 and #382 did the same for the wood steps)
        if (target) {
          const r = await S.goto(new goals.GoalNear(target.x, target.y, target.z, 2), { dig: false, escalate: false, ms: 150000 }); note('tool-kit: walked to the table at ' + target + ' ' + r.ok)
          // Live LAN 62616 (Wave 13D): this walk went to the same walled-off table at (979, 52, 2624) three times in ten minutes. A walk that
          // fails, or ends with no table in reach and in view, bans that table for 10 minutes (the 't' key S.ensureTable bans with), so neither
          // this step nor S.knownTable / FS.knownTable picks it again until the ban ends
          const seen = S.tableNear(4.5), inView = !!seen && S.canSee(seen)
          if (!inView || (!r.ok && !seen.position.equals(target))) { S.ban('t' + S.key(target), S.TABLE_BAN_MS); note('tool-kit: the table at ' + target + ' is out of reach or sight: skipped for 10 min') }
        }
      }
      if (!S.has('crafting_table')) await S.craft('crafting_table', 1)
      // Craft takes an inventory total. Worn stone picks count toward that total but cannot fill a spare slot.
      const before = usablePicks()
      const sticks = S.count('stick') + 4 * Math.floor((S.logs() * 4 + S.planks()) / 2)
      const cobble = cnt('cobblestone'), slate = cnt('cobbled_deepslate')
      const batches = stoneBatches(cobble, slate)
      let make = Math.min(Math.max(0, 2 - before), batches, Math.floor(sticks / 2))
      if (make) {
        const owner = S.ctx, deadline = S.stepDeadline
        const ok = await S.craft('stone_pickaxe', cnt('stone_pickaxe') + make)
        if (!before && make === 1 && cobble >= 3 && slate >= 3) {
          // The craft wrapper resyncs the bag asynchronously. Recheck ownership
          // and affordability after that wait as well as before starting it.
          const checkpoint = () => {
            if (owner !== S.ctx || S.aborted()) throw Object.assign(new Error('kit interrupted'), { name: 'AbortError' })
            S.check()
            return deadline === S.stepDeadline && (!deadline || Date.now() < deadline)
          }
          if (!checkpoint() || !ok) { G.stepWhy = kitWhy(); return false }
          const material = () => usablePicks() === 1 && spareMaterial(cobble, slate)
          if (material() && S.tableNear(4)) {
            make++
            const made = await S.craft('stone_pickaxe', cnt('stone_pickaxe') + 1, { nearbyOnce: () => checkpoint() && material() })
            if (!checkpoint() || !made) { G.stepWhy = kitWhy(); return false }
          }
        }
      } else if (!batches && tier('pickaxe') < 1) await S.craft('wooden_pickaxe', 1)
      // Check the bag before any iron craft can hide a missing stone pick.
      const replaced = !make || usablePicks() >= before + make
      // the iron pickaxe and the ladders: the bag held the ingots and sticks for 14 h and no step made them (brain/autopilot/ironkit.js)
      if (IRONKIT.wants(S)) { if (!tbl && S.has('crafting_table') === false) await S.craft('crafting_table', 1); await IRONKIT.make(S, note) }
      note(`tool-kit: pickaxes ${S.count(/_pickaxe$/)}, table in bag ${S.has('crafting_table')}`)
      const done = replaced && tier('pickaxe') >= 1 && !IRONKIT.wants(S)
      if (!done) G.stepWhy = kitWhy()
      return done } },   // the kit still missing something it was asked for is a failed run, so the picker backs off instead of re-arming at once

    // ---- wood stock: logs feed charcoal -> torches -> the mine. With no logs the whole chain stopped and the bot wandered (and drowned exploring). ----
    // Not due with a full bag (no free slot) unless the grown tree farm is to be harvested, which unloads into storage itself: with a full bag
    // the step fired 3 times in 8 min and failed in 0 ms each time (live LAN 62616, Wave 11C: 'no free slot for a log (0 free)'). One free slot
    // is still too few for S.chopTree; that case stays with run()'s own check, the cooldown and the retry policy (autopilot.retry.wood.test.js
    // pins it). A bag that cannot be read holds nothing back.
    { id: 'wood-stock', budget: 300000, need: () => !S.isNight() && (route.needsWood() || S.logs() * 4 + S.planks() < Math.max(48, (st.mine && st.mine.ladder ? 0 : (st.wantLogs || 0)) * 4)) && (bagHasRoom() || (() => { try { return farmGivesWood() } catch { return false } })()), cool: 90000,   // (more only while the laddered shaft is still to be dug: the mine sets wantLogs for that, and nothing clears it after the dig)
      run: async () => {
      // G.stepWhy: why a failed run got no wood (the journal's result line carries it, so the next digest can name the branch)
      const why = []
      // trees are a surface job: from the mine, walk home first (it kept failing from underground and marking every trunk unreachable)
      // one plain walk home (escalate: false): an escalating go-to digs and pillars for up to eight minutes, past this step's five-minute box (the wood-stock stall)
      // a walk home that did not arrive leaves the trunks out of reach from here too, so this run walks to no tree (the walk home clears the bans
      // below, so each run repeated the same four walks to unreachable trunks: the wood-stock noPath flood behind repeated_failure, 2026-12-02)
      let homeNotReached = false
      if (!S.skyVisible() && home()) { const h0 = home(); const hw = await S.goto(new goals.GoalNear(h0.x, h0.y, h0.z, 3), { dig: false, ms: 120000, escalate: false }); st.badTrees = []; homeNotReached = !(hw && hw.ok); why.push('walked home from the mine: ' + (hw && hw.ok ? 'reached' : 'not reached')) }
      // the lit tree farm gives the wood once it has grown trees (natural trees are kept); S.chopTree refuses natural ones by itself
      if (farmGivesWood()) {
        let r = { logs: 0 }
        try { r = await api.treefarm.farm.harvest(S.ctx, { logs: 16, count: 6 }) } catch (e) { if (S.isAbort(e) || (e && e.why === undefined)) throw e; note('wood-stock: farm harvest stopped: ' + e.why); why.push('farm harvest stopped: ' + e.why) }
        await S.pickup(10, 4000)
        note(`wood-stock: tree farm gave ${r.logs} logs, now ${S.logs()}`)
        why.push(`tree farm gave ${r.logs} logs (${api.treefarm.naturalPolicy({ logs: S.logs() + Math.floor(S.planks() / 4) }).why})`)
        G.stepWhy = r.logs > 0 ? null : why.join('; '); return r.logs > 0
      }
      // no free slot: chopTree stops before it looks at any log, so the walks to the trees below would cut nothing and ban each tree they reach (30 min)
      if (S.freeSlots() <= 1) { why.push(`no free slot for a log (${S.freeSlots()} free)`); G.stepWhy = why.join('; '); return false }
      // plain walks to trees only: an escalating walk to a trunk no plain path reaches digs and bridges for up to two minutes and sits idle (the stall of this step; the wood step did the same in #376)
      const compareWood = process.env.AUTOPILOT_WOOD_CHOICE === 'on'
      // A fallback walk cannot make a protected group harvestable. Remember
      // only its exact cells for this job, without banning nearby trees.
      const protectedLogs = new Set()
      const onProtected = tree => { for (const b of tree) protectedLogs.add(S.key(b.position)) }
      let got = await S.chopTree(12, { compareWood, ms: 150000, escalate: false, onProtected })
      let tried = 0, reached = 0, candidates = 0, walkEnds = []
      if (!got) {
        // walk the grove / the trees seen before around home, staying on the surface
        const h = home()
        // grove trees first (planted for this), then other trunks; a trunk it could not reach is skipped for 30 min instead of retried forever
        st.badTrees = (st.badTrees || []).filter(b => Date.now() - b[3] < 30 * 60000)
        const bad = (p) => st.badTrees.some(b => Math.abs(b[0] - p.x) <= 2 && Math.abs(b[2] - p.z) <= 2)
        // LOG_RE, the chopper's own list: on Walter's Earth map the trunks are oak_wood, stripped_spruce_wood ... (99 of 206 live wood
        // pickups, LAN 62616), and a /_log$/ scan here found none of them, so the run walked to no tree the chopper would have cut
        const groveLogs = (st.grove || []).map(q => v(q[0], q[1], q[2])).filter(p => { const b = S.block(p); return b && LOG_RE.test(b.name) })
        const remembered = (st.treeSeen || []).map(q => v(q[0], q[1], q[2])).filter(p => { const blk = S.block(p); return !blk || LOG_RE.test(blk.name) })   // unloaded = maybe still there
        // One candidate per trunk, at its lowest log. The scan lists the logs nearest to home first, so from a hill the first log of a valley
        // tree was its top: a walk to within 3 of a log 5 up never arrives, and it ended beside the trunk as a partial walk or a timeout
        // (live 62616: 18 goto partial, mostly from 3 left 1, and 12 timeouts in one wood-stock spell).
        const baseOf = (p) => { let q = p; for (let i = 0; i < 40; i++) { const b = S.block(q.offset(0, -1, 0)); if (!b || !LOG_RE.test(b.name)) break; q = q.offset(0, -1, 0) } return q }
        const seenBase = new Set(), trunk = (p) => { const q = baseOf(p), k = `${q.x},${q.y},${q.z}`; if (seenBase.has(k)) return null; seenBase.add(k); return q }
        const trees = groveLogs.concat(findBlocks({ matching: ids(LOG_RE), maxDistance: 64, count: 60, point: h || bot.entity.position }).filter(p => S.inZone(p))).concat(remembered.sort((p, q) => S.dist(p) - S.dist(q))).map(trunk).filter(p => p && !bad(p))
        // up to four walks, and none to a trunk that an earlier walk in this run failed to reach: the logs of one trunk are the nearest to home
        // and sit next to each other in the list, so a plain slice walked to the same unreachable trunk three or four times (bad() was read before the loop)
        candidates = trees.length
        // When every candidate was refused, one approach can reveal new
        // timber beyond the first scan. The chopper checks rights again.
        const refused = p => protectedLogs.size && protectedLogs.has(S.key(p))
        const scout = trees.length && trees.every(refused)
          ? trees.reduce((a, b) => S.dist(a) <= S.dist(b) ? a : b)
          : null
        if (scout) why.push(`all ${trees.length} log candidates protected`)
        for (const t of scout ? [scout] : trees) {
          if (tried >= 4 || homeNotReached) break
          if (bad(t) || (!scout && refused(t))) continue
          const from = bot.entity.position.clone()
          const r = await S.goto(new goals.GoalNear(t.x, t.y, t.z, 3), { dig: false, ms: 45000, escalate: false })
          tried++; if (r.ok) reached++; else walkEnds.push(r.err || r.why || 'no path')
          const before = got
          // A walk that ended beside the trunk without meeting its goal (a trunk on a ledge, behind a hedge) still has the tree in reach: the
          // chopper finds its own sightline. The live 'from 3 left 1' walks were banned with the bot standing next to the wood.
          // (Only after the walk moved: from the same spot the first chop above already looked, and a second one only overwrote its why.)
          const moved = bot.entity.position.distanceTo(from) > 1
          if (r.ok || (moved && S.dist(t) <= 5)) got += await S.chopTree(12, { compareWood, ms: 90000, escalate: false, onProtected })
          if (got === before) st.badTrees.push([t.x, t.y, t.z, Date.now()])
          if (got) break
        }
        // saplings come from leaves: after felling, clear the canopy around the stump until there are enough for the tree farm
        if (got && S.count(/_sapling$/) < 8) { await S.gather(/_leaves$/, 20, { radius: 7, ms: 50000 }); await S.pickup(10, 5000) }
        // replant: every felled grove tree gets a sapling back
        for (const q of (st.grove || [])) { const p = v(q[0], q[1], q[2]), b = S.block(p), sap = S.items().find(i => /_sapling$/.test(i.name)); if (sap && b && S.isAir(b)) { const g = S.block(p.offset(0, -1, 0)); if (g && /grass_block|dirt/.test(g.name) && S.dist(p) < 5) await S.placeAgainst(g, v(0, 1, 0), sap.name) } }
      }
      if (!got) {
        // the journal had only the counts: why each walk ended, how many trees there were to choose from, and whether the bot stands where
        // it may dig out (a boxed-in bot and trees out of reach read the same without these)
        const ends = [...new Set(walkEnds)].map(e => `${e} x${walkEnds.filter(x => x === e).length}`).join(', ')
        why.push(`no log cut here: ${tried} tree(s) tried, ${reached} reached (${candidates} candidates${ends ? '; walks ended: ' + ends : ''})`)
        const at = S.flo(bot.entity.position), open = [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([dx, dz]) => S.passable(S.block(v(at.x + dx, at.y, at.z + dz)))).length
        why.push(`standing ${S.noDigAt && S.noDigAt(at) ? 'in a no-dig area' : 'where digging is allowed'}, ${open} of 4 side cells open at the feet`)
      }
      await S.pickup(10, 4000)
      note(`wood-stock: +${got} logs, now ${S.logs()}`); G.stepWhy = got > 0 ? null : why.join('; '); return got > 0 } },

    { id: 'shield', need:() => !hasShield() && cnt('iron_ingot') >= 1 && S.logs() * 4 + S.planks() >= 6, run: async () => {
      const ok = await S.craft('shield', 1); const it = S.items().find(i => i.name === 'shield'); if (it) { try { await bot.equip(it, 'off-hand') } catch {} }
      note('shield ' + (ok ? 'made and worn' : 'craft failed')); return ok } },
    { id: 'iron-smelt', need: () => route.trip()?.cargo ? route.trip().stage === 'deliver' && !needsFuel() : cnt('raw_iron') >= 3 || (cnt('raw_iron') >= 1 && nextGearCost() != null && ironUnits() >= nextGearCost()), cool: 60000,   // (fewer than 3 when that is what the next armor piece needs: the shield takes 1)
      run: async () => {
        const trip = route.trip()
        // A failed walk charges the ordinary cooldown before any fuel craft
        // was attempted. Consume that exception on the very next run.
        const walkOnly = trip === missedDeliveryWalk && G.fails['iron-smelt'] === 1
        missedDeliveryWalk = null
        if (trip?.cargo) {
          if (!route.atHome() && !(await route.walkHome())) {
            if (!G.fails['iron-smelt']) missedDeliveryWalk = trip
            return false
          }
          return route.deliver(trip, { walkOnly })
        }
        const got = await S.smelt('raw_iron', cnt('raw_iron')); note('smelted iron ' + got); G.dayCount('ingots', got); return got > 0 } },
    // Walter 2026-11-06: no iron tools, they waste iron (they went with every death). Stone tools are the default; iron goes into armor
    // (and the shield). The one iron pickaxe is made in the tunnel when an ore that needs it (diamond, gold, redstone, emerald) is in sight.
    { id: 'iron-gear', need: () => !NO_ARMOR && ARMOR.some(([n, c, s]) => !S.has(n) && !(worn(s) && worn(s).name === n) && cnt('iron_ingot') >= c), run: async () => {
      for (const [n, c, s] of ARMOR) {
        if (S.has(n) || (worn(s) && worn(s).name === n) || cnt('iron_ingot') < c) continue
        const ok = await S.craft(n, 1); const it = S.items().find(i => i.name === n); if (it) { try { await bot.equip(it, s) } catch {} }
        note(n + ' ' + (ok ? 'made and worn' : 'craft failed')); return ok
      }
      return false } },
    // only an upgrade over what is worn (Smeo kept 'wearing' spare golden leggings over chainmail ones and the loop detector parked the step)
    { id: 'wear', need: () => (!NO_ARMOR && S.items().some(i => armorUp(i))) || (S.has('shield') && !(worn('off-hand') && worn('off-hand').name === 'shield')), cool: 30000, run: async () => {
      for (const it of S.items()) { const m = /_(helmet|chestplate|leggings|boots)$/.exec(it.name); if (m && !NO_ARMOR && armorUp(it)) { try { await bot.equip(it, { helmet: 'head', chestplate: 'torso', leggings: 'legs', boots: 'feet' }[m[1]]) } catch {} } }
      const sh = S.items().find(i => i.name === 'shield'); if (sh) { try { await bot.equip(sh, 'off-hand') } catch {} }
      return true } },

    // tree farm (Walter: birch, saplings with 3 blocks between them, well lit): brain/treefarm/farm.js owns the lattice (layout.js: period 4, a torch
    // in the middle of every square, one species, room above every spot, kept off natural trees); this step only calls it and mirrors the sapling
    // cells into st.grove (the established-blocks list and wood-stock read that). The think-brain calls the same thing as tree_farm build / tend.
    { id: 'grove', budget: 180000, need: () => !!home() && !!api.treefarm && Date.now() > (st.groveRestUntil || 0) && !S.isNight() && (!api.treefarm.farm.has() || api.treefarm.farm.farms().some(f => { const s = api.treefarm.farm.status(f); return s.empty > 0 || s.unlit > 0 })), cool: 90000, run: async () => {
      const tf = api.treefarm.farm
      const r = await tf.build(S.ctx, { home: home(), quiet: true, ms: 150000, requestTorches: async () => { if (cnt('torch') < 8 && cnt(/^(coal|charcoal)$/) >= 1 && (cnt('stick') >= 1 || S.planks() >= 2 || S.logs() >= 1)) await S.craft('torch', cnt('torch') + 16).catch(() => false) } })
      st.grove = tf.farms().flatMap(f => require('../treefarm/layout').spots(f).map(q => [q.x, q.y, q.z]))
      // nothing to do for now (no saplings, no torches, no site): rest the step instead of retrying every few minutes
      if (!r.planted && !r.lit) st.groveRestUntil = Date.now() + (r.why ? 3600000 : 1800000)
      G.save(); note(`grove: ${r.why ? 'no site (' + r.why + ')' : `planted ${r.planted}, lit ${r.lit}`}${r.needs && r.needs.length ? '; needs ' + r.needs.join('; ') : ''}`)
      return (r.planted + r.lit) > 0 } },

    // ---- surface lighting (Walter 2026-11-04): a regular torch grid over the land around home looks good and keeps it safe, and it has to reach
    // far enough that mobs spawning on nearby land cannot notice the bot and walk in. Torch light 14 drops 1 per block and mobs spawn only at
    // block light 0 (1.18+), so on flat land a 10-block grid leaves at least light 4 between torches; hills and walls are covered by fill-in
    // torches where the computed light (light.js; the server's light data is scrambled) still shows spawnable cells. Torches off the grid that
    // the grid makes redundant are taken down by day (the island had 417, mostly bunched). ----
    { id: 'light-home', budget: 180000, need: () => !!home() && cnt('torch') >= 16 && nearHome(72) && Date.now() > (st.lightAt || 0), cool: 60000, run: async () => {
      // 32 by day (64 and then 40 still took 230 s on this machine with the server alongside and the watchdog reset the bot mid-step,
      // 01:02 and 05:59), 24 near dusk
      // (st._lightCenter: the light-mine step runs this same pass around the far mine's entry)
      // a pass that the budget or a walk cuts short rests five minutes (set now; the end of a full pass sets its own rest below): without one the step
      // was due again at once from the same spot and timed out the same way, 2026-11-11
      if (!st._lightCenter) st.lightAt = Date.now() + 5 * 60000
      const h = (st._lightCenter && v(...st._lightCenter)) || home(), GRID = 10, R = st._lightCenter ? 24 : (daylightLeft() > 2500 ? 32 : 24)
      const torchIds = ids(/^(torch|wall_torch)$/)
      // the walkable top of a column (not on leaves, not in water), or null
      const surface = (x, z) => { for (let y = h.y + 20; y >= h.y - 16; y--) { const g = S.block(v(x, y - 1, z)); if (!g) return null
          if (S.isLiquid(g)) return null; if (/leaves/.test(g.name)) continue
          if (outdoorCell(v(x, y, z))) return v(x, y, z) } return null }
      // an animal pen (brain/husbandry) and 2 blocks around it: fenced, lit by its own post torches, and a go-to onto its grass has no path
      // (Smeo444 paced 77 noPath a minute around his new pen at 08:10, the reviewer's HIGH finding)
      const avoid = (p) => nearList(p, st.grove, 1) || nearList(p, st.farm, 1) || inBox(p, homeBox()) || inPen(p)
      const torchNear = (p, r) => findBlocks({ matching: torchIds, point: p, maxDistance: r + 1, count: 6 }).some(t => Math.abs(t.x - p.x) <= r && Math.abs(t.z - p.z) <= r && Math.abs(t.y - p.y) <= 4)
      // 1. grid points: x and z on the home lattice; a point on water, a tree, the farm or the house shifts to the nearest usable cell within 2
      const grid = []
      // the torch grid reaches 48 by day (Walter 2026-11-10: 32 looked short; mobs spawn 24-128 out). Only the grid goes that far, a
      // surface lookup per 10-block point, so the pass stays cheap; the light computation and fill-in stay within R
      const RG = st._lightCenter ? R : (daylightLeft() > 2500 ? 48 : R)
      for (let dx = -RG; dx <= RG; dx += GRID) for (let dz = -RG; dz <= RG; dz += GRID) {
        if (Math.hypot(dx, dz) > RG || (Math.abs(dx) < 4 && Math.abs(dz) < 4)) continue
        let spot = null
        for (const [ox, oz] of [[0, 0], [1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1], [2, 0], [0, 2], [-2, 0], [0, -2]]) {
          const p = surface(h.x + dx + ox, h.z + dz + oz); if (p && !avoid(p)) { spot = p; break } }
        if (spot) grid.push(spot)
      }
      // a site is marked in st.lightStuck before its walk (so a walk that the budget cuts short is still known on the next pass) and unmarked when the
      // walk arrives; marked sites go after the others. Nearest-first sent every pass to the same unreachable site first, and the budget ran out before
      // the reachable sites got a turn (the same fix as tidyStuck, 2026-11-11)
      const stuck = st.lightStuck = st.lightStuck || {}, sk = (p) => p.x + ',' + p.y + ',' + p.z
      const missing = grid.filter(p => !torchNear(p, 2))
      // the next site is the one nearest to where the bot stands now, picked again on every walk (sites marked stuck go last). Sorting the list once, from
      // the spot the pass started at, sent the bot to the site nearest that spot, then to the nearest one on the far side of home, and back: walks across
      // the same 30-50 blocks with no digs or places (flag-custom-horizontal-shuttle, 2026-11-15)
      const nextSite = (list) => { const cmp = (a, b) => (!!stuck[sk(a)] - !!stuck[sk(b)]) || S.dist(a) - S.dist(b); let bi = 0; for (let i = 1; i < list.length; i++) if (cmp(list[i], list[bi]) < 0) bi = i; return list.splice(bi, 1)[0] }
      const todo = missing.slice()
      let placed = 0
      while (todo.length) {
        const p = nextSite(todo)
        if (placed >= 16 || cnt('torch') < 14 || (R > 24 && daylightLeft() < 1500)) break   // (12 stay for the mine: lighting at dawn used them all and the iron step, which needs 12, never ran, 2026-11-09)
        stuck[sk(p)] = 1
        const r = await S.goto(new goals.GoalNear(p.x, p.y, p.z, 2), { dig: false, ms: 20000, escalate: false }); if (!r.ok) continue
        delete stuck[sk(p)]
        const g = S.block(p.offset(0, -1, 0)), b = S.block(p)
        if (g && b && S.isAir(b) && await S.placeAgainst(g, v(0, 1, 0), 'torch')) placed++
      }
      // 2. fill-in: cells the grid still leaves at light 0 (hills, walls, pits) within R, nearest first, at most one per 8 blocks per pass
      delete require.cache[require.resolve('./light')]
      const L = require('./light')(bot, v(0, 0, 0).constructor)
      const lm = await L.compute(h, R, 20)
      const surfaceCells = []
      // in slices: scanning ~3000 columns in one go froze the event loop for 2-3 s, and nothing (combat included) runs meanwhile
      for (let dx = -R; dx <= R; dx += 2) { for (let dz = -R; dz <= R; dz += 2) { if (Math.hypot(dx, dz) > R) continue; const p = surface(h.x + dx, h.z + dz); if (p) surfaceCells.push(p) } await new Promise(r => setImmediate(r)) }
      // the farm sits in a hollow below home (y62) that the top-down scan never reaches; three skeletons stood there at 20:26.
      // Cells around the plots, at the plots' level, count as ground to light too.
      const seenCell = new Set(surfaceCells.map(p => p.x + ',' + p.y + ',' + p.z))
      for (const q of st.farm || []) for (let dx = -5; dx <= 5; dx++) for (let dz = -5; dz <= 5; dz++) for (let dy = 0; dy <= 2; dy++) {
        const p = v(q[0] + dx, q[1] + dy, q[2] + dz), k = p.x + ',' + p.y + ',' + p.z; if (seenCell.has(k)) continue; seenCell.add(k)
        if (outdoorCell(p)) surfaceCells.push(p) }
      // and the caves right under the house: the bot died again and again at y57-65 below home (23:10, 23:17), where it keeps passing
      for (let dx = -12; dx <= 12; dx++) for (let dz = -12; dz <= 12; dz++) for (let dy = -14; dy <= -2; dy++) {
        const p = v(h.x + dx, h.y + dy, h.z + dz), k = p.x + ',' + p.y + ',' + p.z; if (seenCell.has(k)) continue
        if (outdoorCell(p)) { seenCell.add(k); surfaceCells.push(p) } }
      const dark = surfaceCells.filter(p => lm.spawnable(p) && !avoid(p))
      let filled = 0; const lit = []
      const unlit = dark.slice()
      if (placed === missing.length) while (unlit.length) { const p = nextSite(unlit)
        if (filled >= 8 || cnt('torch') < 14) break
        if (lit.some(q => q.distanceTo(p) < 8)) continue
        stuck[sk(p)] = 1
        const r = await S.goto(new goals.GoalNear(p.x, p.y, p.z, 2), { dig: false, ms: 20000, escalate: false }); if (!r.ok) continue
        delete stuck[sk(p)]
        const g = S.block(p.offset(0, -1, 0))
        if (g && await S.placeAgainst(g, v(0, 1, 0), 'torch')) { filled++; lit.push(p) }
      }
      // 3. by day: surface torches off the grid that nothing needs come down (light recomputed
      // without them; a torch is kept if a cell would go dark within 12 blocks of it). The house, farm, grove and underground torches stay.
      let removed = 0
      if (R > 24) {      // safe before the grid is complete too: a torch is only taken if the light without it still leaves no spawnable cell
        const onGrid = (t) => grid.some(g => Math.abs(g.x - t.x) <= 2 && Math.abs(g.z - t.z) <= 2 && Math.abs(g.y - t.y) <= 4)
        const off = findBlocks({ matching: torchIds, point: h, maxDistance: R, count: 3000 }).filter(t => {
          if (onGrid(t) || inBox(t, homeBox()) || nearList(t, st.farm, 2) || nearList(t, st.grove, 2) || inPen(t)) return false
          // on the surface: open sky above the torch (the column scan skips the torch cell itself, so it cannot be used here)
          for (let y = t.y + 1; y <= t.y + 24; y++) { const a = S.block(v(t.x, y, t.z)); if (a && a.boundingBox === 'block' && !/leaves/.test(a.name)) return false }
          return true })
        if (off.length) {
          // one torch at a time, most crowded first: light recomputed around it without it (and without those already taken); it goes only
          // if no surface cell within 14 blocks turns spawnable without it. (Taking all off-grid torches out at once and keeping the nearest to each
          // dark cell kept every one of them while the grid was half built.)
          const gone = new Set(), k = (t) => t.x + ',' + t.y + ',' + t.z
          const crowd = (t) => off.filter(o => o !== t && Math.abs(o.x - t.x) + Math.abs(o.z - t.z) <= 6).length
          const order = off.map(t => [t, crowd(t)]).sort((a, b) => b[1] - a[1] || S.dist(a[0]) - S.dist(b[0])).map(x => x[0])
          let checked = 0
          for (const t of order) {
            if (removed >= 40 || checked >= 80 || daylightLeft() < 1500) break
            checked++
            const lm3 = await L.compute(t, 16, 10, { exclude: new Set([...gone, k(t)]) }), lmw = await L.compute(t, 16, 10, { exclude: gone })
            let darkNear = false
            for (let dx = -14; dx <= 14 && !darkNear; dx++) for (let dz = -14; dz <= 14 && !darkNear; dz++) {
              if (Math.abs(dx) + Math.abs(dz) > 14) continue
              const p = surface(t.x + dx, t.z + dz); if (p && lm3.spawnable(p) && !lmw.spawnable(p) && !avoid(p)) darkNear = true }
            if (darkNear) continue
            const b = S.block(t); if (!b || !/torch/.test(b.name)) continue
            // forced: torches count as built blocks, so the plain dig refused every one after the walk out to it (05:24-05:26, 90 s a torch)
            if (await S.mine(b, { dig: false, force: true, escalate: false })) { removed++; gone.add(k(t)) }
          }
          if (removed) await S.pickup(6, 3000)
        }
      }
      if (st._lightCenter) st.lightMineLeft = dark.length - filled + (missing.length - placed); else
      // (a full pass rests 30 minutes: lighting took 25-30% of both bots' time on the Earth map, more than half as much as mining, 2026-11-09)
      st.lightAt = Date.now() + (missing.length > placed || dark.length > filled ? 5 * 60000 : 30 * 60000)
      st.lightGrid = { grid: grid.length, missing: missing.length - placed, dark: dark.length - filled }
      note(`light-home: grid ${grid.length - missing.length + placed}/${grid.length} torches within ${R}, +${placed} grid, +${filled} fill-in, ${dark.length - filled} spawnable cells left, ${removed} redundant torches taken down`)
      return placed + filled + removed > 0 || !missing.length } },

    // storage grows with the work: every chest at home is used, and when they are all full a new one is crafted and set down (the single chest filled up and the bag jammed)
    // armor rides in the bag only while it is allowed (Act 2: none until diamond gear with Mending); otherwise it is stored for later, not junk
    { id: 'stash', budget: 240000, need: () => !!home() && (S.freeSlots() <= 6 || (!(bot._armorAllowed && bot._armorAllowed()) && S.items().some(i => /_(helmet|chestplate|leggings|boots)$/.test(i.name)))), cool: 60000, run: async () => {
      const h = home()
      const plan = () => { const kept = {}, out = []
        for (const it of S.items()) {
          let keep = 0
          const armorOk = !!(bot._armorAllowed && bot._armorAllowed())
          if (/_(pickaxe|axe|sword|shovel|hoe)$|^(shield|torch|bed|.*_bed|crafting_table|furnace|bucket|water_bucket|stick|fishing_rod)$/.test(it.name)) continue
          if (armorOk && /_(helmet|chestplate|leggings|boots)$/.test(it.name)) continue
          if (/^(bread|cooked_|baked_potato|apple|carrot|dried_kelp|sweet_berries)/.test(it.name)) continue
          if (/^(coal|charcoal|iron_ingot|raw_iron|string)$/.test(it.name)) continue
          if (cobbleRe.test(it.name)) keep = 64
          if (/_log$|_planks$/.test(it.name)) keep = 16
          if (/_sapling$/.test(it.name)) keep = 8
          if (it.name === 'dirt') keep = 16
          const left = kept[it.name] == null ? keep : kept[it.name], stay = Math.min(left, it.count); kept[it.name] = left - stay
          if (it.count - stay > 0) out.push({ it, n: it.count - stay })
        }
        return out }
      let moved = 0
      // telemetry (work order step-stash: 12 stalls in a day and the journal never said what the run was waiting on): a walk or a room call that
      // holds the bot for 15 s or more is noted with its result. The value and any error pass through unchanged.
      // (a function, not a promise: the clock must start before the walk does)
      const slow = async (what, fn) => {
        const t0 = Date.now(); let r = null, threw = false
        try { r = await fn(); return r } catch (e) { threw = true; throw e } finally {
          const s = Math.round((Date.now() - t0) / 1000)
          if (s >= 15) note(`stash: ${what} took ${s} s (${threw ? 'threw' : r && r.ok === false ? 'failed ' + (r.err || '') : r === false ? 'false' : 'done'})`)
        }
      }
      // the storage room when there is one (Walter 2026-11-10: overflow from every task goes to central storage), else the home chests
      const room = G.storageRoom && G.storageRoom()
      // a new room starts with its first double chest, before anything is stored at home
      if (room && !(room.chests || []).length && G.storageAddDouble) await slow('storage room: first double chest', () => G.storageAddDouble().catch(() => false))
      else if (room && G.storageGo) await slow('storage room: walk in', () => G.storageGo().catch(() => false))
      const chests = room && (room.chests || []).length ? room.chests.map(q => v(...q)).filter(q => { const b = S.block(q); return !b || b.name === 'chest' })
        : findBlocks({ matching: ids(/^chest$/), maxDistance: 12, count: 16, point: h }).filter(p => Math.abs(p.y - h.y) <= 1).slice(0, 12)   // (floor level only, as restock)
      if (room) note(`stash: to the storage room (${chests.length} chests)`)
      for (let round = 0; round < chests.length + 2 && plan().length; round++) {
        let pos = chests[round]
        if (!pos) {
          if (!S.has('chest')) await S.craft('chest', 1)
          // a few places around the house, not just one: by the shelter every cell is kept clear, and with no chest placed the bag's
          // rubble was dropped on the ground (179 items at 13:25, against Walter's no-item-piles rule)
          let placed = null
          // the storage room grows by a double chest in its row first
          if (room && G.storageAddDouble && await slow('storage room: grow by a double chest', () => G.storageAddDouble())) { const nr = G.storageRoom(), last = nr && nr.chests.slice(-2); if (last && last.length) { pos = v(...last[0]); note('stash: the storage room grew by a double chest at ' + pos) } }
          if (!pos) {
            for (const [ox, oz] of [[0, 0], [6, 0], [-6, 0], [0, 6], [0, -6]]) {
              if (!S.has('chest') || placed) break
              await slow(`walk to the house spot ${ox},${oz} from home`, () => S.goto(new goals.GoalNear(h.x + ox, h.y, h.z + oz, ox || oz ? 1 : 4), { dig: false, ms: 40000, escalate: false }))
              placed = await S.placeNear('chest')
            }
            if (!placed) { note('stash: chests full and no spot found for the new chest'); break }
            pos = placed.position; note('stash: new home chest at ' + pos)
          }
        }
        const r = await slow('walk to the chest at ' + pos, () => S.goto(new goals.GoalLookAtBlock(pos, bot.world, { reach: 3.5 }), { dig: false, ms: 60000 })); if (!r.ok) continue
        let c; S.closeWindows(); try { c = await slow('open the chest at ' + pos, () => bot.openContainer(bot.blockAt(pos))) } catch { continue }
        try { st.chestFree = st.chestFree || {}; st.chestFree[pos.toString()] = (c.inventoryStart || 27) - c.containerItems().length } catch {}
        try { for (const { it, n } of plan()) { try { await c.deposit(it.type, null, n); moved += n } catch { break } } } finally { try { st.chestFree[pos.toString()] = (c.inventoryStart || 27) - c.containerItems().length } catch {} try { if (room && G.storageObserve) G.storageObserve(pos, c.containerItems()) } catch {} try { c.close() } catch {} }
      }
      // safety valve: chests full and no wood for another chest, bag still jammed with stone rubble -> drop the rubble (it despawns) so tools, logs and food fit again
      if (S.freeSlots() <= 4) { let dropped = 0; for (const it of S.items()) { if (!/^(cobblestone|cobbled_deepslate|andesite|diorite|granite|tuff|gravel|dirt|deepslate|netherrack|leaf_litter)$/.test(it.name)) continue; const keepN = /cobble/.test(it.name) ? 64 : 0; const have = S.count(it.name); if (have - it.count < keepN) continue; try { await bot.toss(it.type, null, it.count); dropped += it.count } catch {} if (S.freeSlots() > 10) break } if (dropped) note('stash: chests full, dropped ' + dropped + ' rubble to free the bag') }
      note('stashed ' + moved + ' items at home'); return moved > 0 } },

    // ---- sustenance: 100% of deaths had no food. Hunting depends on luck; a wheat farm by water at home does not. ----
    { id: 'seeds', budget: 90000, need: () => !S.isNight() && !!home() && Date.now() > (st.seedsUntil || 0) && cnt('wheat_seeds') < 6 && (st.farm || []).length < 12, cool: 120000, run: async () => {
      st.seedsUntil = Date.now() + 20 * 60000   // pessimistic: cleared below on success
      // bot.findBlocks is cheap; S.seen with needSight:false over a big radius blocked the event loop long enough for the server to drop the connection
      let got = 0
      const grass = findBlocks({ matching: ids(/^(short_grass|tall_grass|fern)$/), maxDistance: 48, count: 24 }).filter(p => !home() || p.distanceTo(home()) < 90)
      for (const p of grass) { const b = S.block(p); if (!b || !/grass|fern/.test(b.name)) continue; if (await S.mine(b, { dig: false })) got++; if (got >= 24) break }
      await S.pickup(10, 4000)
      if (got) st.seedsUntil = 0
      note(`seeds: cut ${got} grass, have ${cnt('wheat_seeds')} seeds`); return cnt('wheat_seeds') > 0 } },
    { id: 'farm', need: () => !S.isNight() && !!home() && cnt('wheat_seeds') >= 1 && (st.farm || []).length < 16, cool: 120000, run: async () => {
      st.farm = st.farm || []
      if (!S.items().some(i => /_hoe$/.test(i.name))) { if (!(await S.craft(cnt(cobbleRe) >= 2 ? 'stone_hoe' : 'wooden_hoe', 1))) return false }
      const h = home()
      const water = findBlocks({ matching: ids(/^water$/), maxDistance: 40, count: 60, point: h }).filter(p => Math.abs(p.y - h.y) <= 14 && S.inZone(p))
        .filter(p => { const a = S.block(p.offset(0, 1, 0)); return a && S.isAir(a) })     // surface water only
        .sort((a, b) => a.distanceTo(h) - b.distanceTo(h))
      let made = 0
      // one level field around one water block (Walter: plots at mixed heights next to drops get trampled back to dirt): every cell within 4 of the
      // water at the water's own height becomes soil; stone/sand there is swapped for dirt, a missing block is filled, a block on top is cleared
      st.farmWater = st.farmWater && S.block(v(...st.farmWater)) && S.block(v(...st.farmWater)).name === 'water' ? st.farmWater : (water[0] ? [water[0].x, water[0].y, water[0].z] : null)
      if (cnt('dirt') < 8) await S.gather(/^(dirt|grass_block)$/, 12, { radius: 24, ms: 40000, filter: (b) => !S.isEstablished(b) && (!st.farmWater || b.position.distanceTo(v(...st.farmWater)) > 6) })
      for (const w of (st.farmWater ? [v(...st.farmWater)] : [])) {
        const cells = []
        const ring = []
        for (let dx = -4; dx <= 4; dx++) for (let dz = -4; dz <= 4; dz++) if (dx || dz) ring.push(w.offset(dx, 0, dz))
        ring.sort((p, q) => p.distanceTo(w) - q.distanceTo(w))
        for (const p of ring) {
          if (cells.length + st.farm.length >= 16) break
          if (st.farm.some(q => q[0] === p.x && q[1] === p.y && q[2] === p.z)) continue
          const g = S.block(p), a = S.block(p.offset(0, 1, 0)), under = S.block(p.offset(0, -1, 0))
          if (!g || !a || !under || S.isLiquid(g) || S.inZone && !S.inZone(p)) continue
          if (/^(grass_block|dirt|farmland)$/.test(g.name) && S.isAir(a)) { cells.push(p); continue }
          if (!cnt('dirt')) continue
          const r0 = await S.goto(new goals.GoalNear(p.x, p.y + 1, p.z, 3), { dig: false, ms: 25000 }); if (!r0.ok) continue
          if (!S.isAir(a) && a.boundingBox === 'block' && !(await S.digBlock(a))) continue          // keep the field level: nothing on top
          if (S.isAir(g)) { if (S.solid(under) && await S.placeAgainst(under, v(0, 1, 0), 'dirt')) cells.push(p); continue }
          if (/sand|gravel|stone|andesite|diorite|granite|clay|tuff|deepslate/.test(g.name) && S.solid(under) && await S.digBlock(g) && await S.placeAgainst(S.block(p.offset(0, -1, 0)), v(0, 1, 0), 'dirt')) cells.push(p)
        }
        for (const p of cells) {
          if (st.farm.length >= 16 || !cnt('wheat_seeds')) break
          const r = await S.goto(new goals.GoalNear(p.x, p.y + 1, p.z, 2), { dig: false, ms: 25000 }); if (!r.ok) continue
          let g = S.block(p)
          if (g.name !== 'farmland') {
            const hoe = S.items().find(i => /_hoe$/.test(i.name)); if (!hoe) break
            try { await bot.equip(hoe, 'hand'); await bot.lookAt(p.offset(0.5, 1, 0.5), true); await bot.activateBlock(g); await S.wait(250) } catch {}
            g = S.block(p); if (!g || g.name !== 'farmland') continue
          }
          if (await S.placeAgainst(g, v(0, 1, 0), 'wheat_seeds')) { st.farm.push([p.x, p.y, p.z]); made++ }
        }
        if (made) break
      }
      G.save(); note(`farm: planted ${made}, ${st.farm.length} plots by the water`)
      return made > 0 } },
    // kelp: the sea around the island is full of it, it regrows, and dried kelp is food. Cut it from the shore (reach, not diving), dry it in the furnace.
    { id: 'kelp', budget: 150000, need: () => !S.isNight() && !!home() && S.foodPoints() < 16 && cnt(/^(kelp|dried_kelp)$/) < 24, cool: 120000, run: async () => {
      const h = home()
      const ks = findBlocks({ matching: ids(/^(kelp|kelp_plant)$/), maxDistance: 40, count: 80, point: h }).filter(p => p.y >= 57 && S.inZone(p)).sort((a, b) => b.y - a.y || S.dist(a) - S.dist(b))
      let got = 0
      for (const p of ks.slice(0, 20)) { const b = S.block(p); if (!b || !/kelp/.test(b.name)) continue; if (await S.mine(b, { dig: false, pick: false })) got++; if (got >= 12) break }
      await S.pickup(8, 5000)
      if (cnt('kelp') >= 4) { const d = await S.smelt('kelp', Math.min(cnt('kelp'), 16)); note('kelp: dried ' + d) }
      note(`kelp: cut ${got}, have ${cnt('kelp')} kelp / ${cnt('dried_kelp')} dried`); return got > 0 || cnt('dried_kelp') > 0 } },

    { id: 'harvest', budget: 300000, need:() => { if (S.isNight()) return false; const h = home(); if (!h) return false; if (Date.now() - (st._ripeAt || 0) > 20000) { st._ripeAt = Date.now(); st._ripe = findBlocks({ matching: ids(/^wheat$/), point: h, maxDistance: 40, count: 120 }).filter(p => { const c = S.block(p); return c && c.metadata >= 7 }).length } return st._ripe >= 4 }, cool: 120000, run: async () => {
      // every ripe stalk near home, nearest first (walking the plot list in stored order sent it to the shore plots first, among the
      // drowned, and the 30 ripe stalks of the starter farm were never reached)
      let n = 0
      const ripe = findBlocks({ matching: ids(/^wheat$/), point: home(), maxDistance: 40, count: 120 }).filter(p => { const c = S.block(p); return c && c.metadata >= 7 })
      let at = bot.entity.position
      while (ripe.length) {
        ripe.sort((a, b) => a.distanceTo(at) - b.distanceTo(at)); const p = ripe.shift(), c = S.block(p)
        if (!c || c.name !== 'wheat' || c.metadata < 7) continue
        // plain walking only: crops on open farmland need no escalation, and its sidesteps spent ~50 s a stalk (05:27-05:29, 4 wheat in 2 min)
        if (await S.mine(c, { dig: false, escalate: false })) { n++; const f = S.block(p.offset(0, -1, 0)); if (f && f.name === 'farmland' && cnt('wheat_seeds')) await S.placeAgainst(f, v(0, 1, 0), 'wheat_seeds') }
        at = bot.entity.position
      }
      await S.pickup(8, 4000)
      if (cnt('wheat') >= 3) await S.craft('bread', Math.floor(cnt('wheat') / 3))
      note(`harvest: ${n} wheat cut and replanted, bread ${cnt('bread')}`); return n > 0 } },

    // A kit made with the last three stones can include a usable netherite pick.
    // Keep the ordinary worn-tool and material fallbacks for recovery.
    { id: 'iron', budget: 600000, need:() => route.trip()?.cargo ? route.trip().stage === 'return' : !injured() && !waitingForEntry() && !shortWood() && !(farMine() && (daylightLeft() < 4500 || ((bot.time && bot.time.timeOfDay) || 0) < 2000) && bot.entity.position.y > 56) && !(S.isNight() && bot.entity.position.y > 56) && tier('pickaxe') >= 2 && (spareTools() || usablePicks() >= 2) && cnt('torch') >= 12 && S.foodPoints() + S.rawFood() * 2 >= 6 && ironUnits() < 32 && S.freeSlots() > 6 && !!home(), cool: 15000, run: async () => {   // (15 s, not 60: in the minute between tunnels the idle fallback went lighting ground at home)
     
      // ONE established mine (Walter: a player builds one staircase and routes to it, instead of breaching the surface again and again).
      // st.mine = { entry: surface cell where the staircase starts, bottom: where it ends, path: cells walked on the way down }.
      // Going down = walk to the entry and down the existing stairs; only the very first trip (or a lost shaft) digs a new one.
      // Underground everything is free: tunnels branch from the bottom in turn.
      const h = home(), trip = route.trip()
      let y = Math.floor(bot.entity.position.y)
      // Keep loaded trips on the verified delivery path. An empty retreat
      // earns no receipt and must not deepen or retire the mine.
      const retreat = async () => {
        S.check()
        if (trip) {
          route.pickup(trip)
          if (trip.cargo) return route.exit(trip, ladderShaft())
          if (!await route.returnHome(ladderShaft())) return false
          route.mark(trip, 'prepare', 'back for food')
          G.stepWhy = 'injured without usable food'
          G.note('iron: back home for food')
          return 'retreated'
        } else await M.goSurface()
        return route.fail('injured without usable food')
      }
      const cachedY = st.mine?.bottom?.[1]
      const revisit = trip && process.env.AUTOPILOT_IRON_SEARCH === '1' && process.env.AUTOPILOT_IRON_REVISIT === '1'
      const D = [[1, 0], [0, 1], [-1, 0], [0, -1]]
      const badHeading = (d, here = S.flo(bot.entity.position), lateral = false) => {
        const wall = st.mine?.ladder && st.mine.wall
        return (!lateral && wall && D[d][0] === wall[0] && D[d][1] === wall[1]) ||
          (st.avoidMines || []).some(q => Math.hypot(here.x + D[d][0] * 40 - q[0], here.z + D[d][1] * 40 - q[2]) < (q[3] || 48))
      }
      if (trip) {
        const pending = revisit && st.ironRevisits?.at(-1)
        if (pending && pending.root === G.mission.status().active?.id && pending.y === y &&
            ['climb', 'landed', 'probe', 'return'].includes(pending.stage)) {
          const shaft = ladderShaft()
          if (!shaft || pending.id !== shaft.id || pending.bottom !== cachedY) return route.fail('revisit shaft changed')
          if (!LD.inColumn(shaft)) return require('./iron-revisit').run({ S, G, LD, shaft, route, trip, badHeading, pending, injured, retreat })
        }
        if (trip.cargo) return route.exit(trip, ladderShaft())
        if (injured()) return retreat()
        if (!h) return route.fail('missing home')
        // Stone/shelter work can leave us underground without any mine. Walk
        // back on existing ground before choosing a surface site or crafting.
        const known = LD.nearestShaft(h, 250)
        if (known) {
          if (known.digging && known.by !== bot.username) return route.fail('shaft in use by another player')
          if (entryHeld(trip, known)) return route.fail('waiting for shaft entry to change')
          if ((st.avoidMines || []).some(q => Math.hypot(known.bottom[0] - q[0], known.bottom[2] - q[2]) < (q[3] || 48))) return route.fail('unsafe shaft near a recorded danger')
          if (st.mine?.shaft !== known.id) st.mineEmpty = 0
          const required = known.digging ? Math.max(0, known.bottom[1] - (known.targetY ?? 14)) : st.mineEmpty >= 2 && known.bottom[1] >= 12 ? 8 : 0
          if (required && cnt('ladder') < required) {
            if (bot.entity.position.y < known.entry[1] && !(await LD.up({ ...known, expedition: true }))) return route.fail('blocked returning for ladders')
            if (!(await route.walkHome()) || !(await stockLadders(trip, required))) return false
          }
          st.mine = { entry: known.entry, bottom: known.bottom, wall: known.wall, ladder: true, shaft: known.id, path: [] }
          G.save()
        } else if (!st.mine?.ladder && !(await route.walkHome({ preparing: true }))) return false
        y = Math.floor(bot.entity.position.y)
        trip.baseline = cnt('raw_iron')
        route.mark(trip, 'descend', 'kit ready, ' + cnt('torch') + ' torches, ' + S.freeSlots() + ' slots')
      }
      if (injured()) return retreat()
      // water or lava on every side, three times running (17:05: a spot under home by an aquifer, 15 minutes of retries): this site is done.
      // Back to the surface; the shaft is given up and the next one starts at another spot around home.
      // first a level 8 further down the same shaft (twice at most): the aquifer at y20 under 150,-298 ended the only dry shaft in
      // reach at 03:37, and no other site was found for two hours after
      if ((st.mineBlocked || 0) >= 3 && st.mine && !st.mine.ladder && st.mine.bottom && st.mine.bottom[1] - 8 >= 4 && (st.mine.wetDrops || 0) < 2) {
        st.mine.wetDrops = (st.mine.wetDrops || 0) + 1; G.save()
        const bb = v(...st.mine.bottom); if (S.dist(bb) > 3) await S.goto(new goals.GoalNear(bb.x, bb.y, bb.z, 1), { dig: false, ms: 90000, escalate: false })
        if (S.dist(bb) <= 4) {
          const r = await M.descend(st.mine.bottom[1] - 8, { maxSteps: 40, stop: injured, dir0: st.mine.dir0 })
          const b = S.flo(bot.entity.position)
          if (injured()) return retreat()
          if (b.y < st.mine.bottom[1] - 3) { st.mine.bottom = [b.x, b.y, b.z]; st.mineBlocked = 0; st.mineEmpty = 0; G.save(); note(`mine: water all round at this level, new level at y${b.y} in the same shaft (${JSON.stringify(r)})`); return true }
        }
      }
      if ((st.mineBlocked || 0) >= 3) {
        // remembered as wet underground, so the land-site scan does not pick it again (it chose the same flooded site twice, 10:20 and 10:46)
        { const e = st.mine && st.mine.entry ? st.mine.entry : [Math.floor(bot.entity.position.x), 0, Math.floor(bot.entity.position.z)]; st.wetSites = (st.wetSites || []).concat([[e[0], e[2]]]).slice(-40) }
        const up = await M.goSurface(); st.mineBlocked = 0; st.mine = null; st.mineSite = null; st.mineSpot = (st.mineSpot || 0) + 1; G.save()
        note('mine: blocked by water three times here, giving this shaft up (surfaced ' + up + '); next shaft at spot ' + st.mineSpot); return false
      }
      // ---- Walter 2026-11-10 (taste): one laddered mineshaft per area, shared by both bots and reused within 250 blocks; a staircase
      // only when no shaft can be had. The registry is Downloads/bot-shared/registry.json. ----
      if ((trip || y > 56) && !(st.mine && st.mine.ladder)) {
        const h0 = home(), near = h0 && LD.nearestShaft(h0, 250)
        if (near) { st.mine = { entry: near.entry, bottom: near.bottom, wall: near.wall, ladder: true, shaft: near.id, dir0: st.mineDir || 0, path: [] }; st.mineEmpty = 0; G.save(); note(`mine: the laddered shaft ${near.id} (y${near.entry[1]} to y${near.bottom[1]}) is the way down`) }
        else if (h0) {
          const depth = Math.max(10, h0.y - 14), woodLadders = Math.floor(S.logs() * 3.4 + S.planks() * 0.85 + S.count('stick') * 0.43)
          if (!trip && S.count('ladder') + woodLadders < depth) {
            note(`mine: a laddered shaft needs ${depth} ladders; have ${S.count('ladder')} and wood for ${woodLadders}, getting wood first`); st.wantLogs = Math.ceil((depth - S.count('ladder')) / 3.4) + 4; G.cool.iron = Date.now() + 3 * 60000; return false }
          const entry = shaftEntry(h0, trip)
          if (!entry && trip) return route.fail('no safe shaft entry outside protected ground')
          if (!entry) { note('mine: no spot for a laddered shaft near home, a staircase this once'); }
          else {
            const required = trip ? shaftLadders(entry) : Math.min(64, depth)
            if (!trip) await LD.ensureLadders(required)
            else if (!(await stockLadders(trip, required))) return false
            note(`mine: digging the laddered shaft at ${entry} (${S.count('ladder')} ladders)`)
            // Sample a level after a single 16-block descent. A clear shaft
            // exposes very little rock compared with two short side branches.
            const firstLevel = trip ? Math.max(14, entry.y - 16) : 14
            const sh = await LD.dig(entry, firstLevel, { expedition: !!trip, stop: injured })
            if (trip && (!sh?.bottom || sh.digging || sh.bottom[1] > entry.y - 10)) {
              if (sh?.bottom && bot.entity.position.y < entry.y) await LD.up({ ...sh, expedition: true })
              return route.fail('shaft stopped: ' + (sh?.end || 'no path to entry'))
            }
            if (sh && sh.bottom && sh.bottom[1] <= entry.y - 10) { st.mine = { entry: sh.entry, bottom: sh.bottom, wall: sh.wall, ladder: true, shaft: sh.id, dir0: st.mineDir || 0, path: [] }; st.mineEmpty = 0; G.save(); note(`mine: laddered shaft dug from y${entry.y} to y${sh.bottom[1]} (${sh.end})`) }
            else { note('mine: the laddered shaft stopped at y' + (sh && sh.bottom ? sh.bottom[1] : '?') + ' (' + (sh && sh.end) + '), climbing out'); await LD.up(sh || { entry: [entry.x, entry.y, entry.z], bottom: [entry.x, Math.floor(bot.entity.position.y), entry.z], wall: [1, 0] }); G.cool.iron = Date.now() + 10 * 60000; return false }
          }
        }
      }
      if (injured()) return retreat()
      if (trip && st.mine?.ladder) {
        const sh = ladderShaft(), b = v(...sh.bottom)
        const pose = () => bot.entity.position.toArray().map(n => +n.toFixed(3))
        const access = { at: Date.now(), cachedY, target: b.y, start: pose() }
        const atFoot = () => LD.inColumn(sh) && Math.floor(bot.entity.position.y) === b.y
        if (!LD.inColumn(sh) && Math.floor(bot.entity.position.y) === b.y && b.y < sh.entry[1]) {
          await S.goto(new goals.GoalBlock(b.x, b.y, b.z), { dig: false, ms: 60000, escalate: false })
        } else if (!atFoot() && bot.entity.position.y >= b.y) {
          await LD.clearPlug(sh)
          if (LD.inColumn(sh) || (access.entered = await LD.enterTop(sh, { expedition: true }))) {
            access.entry = pose()
            access.ride = await LD.rideTo(sh, b.y)
          }
        }
        const saved = LD.shafts().find(s => s.id === sh.id)
        if (saved?.digging && saved.by !== bot.username) return route.fail('shaft in use by another player')
        if (saved?.bottom && !b.equals(v(...saved.bottom))) return route.fail('shaft bottom changed during entry')
        // Older pursue writers closed a failed hang as complete. Only the
        // owner's matching one-cell break can be reopened, from inside it.
        const below = LD.inColumn(sh) && Math.floor(bot.entity.position.y) === b.y - 1
        const legacy = below && saved?.by === bot.username && !saved.digging &&
          saved.end === 'ladder would not hang at y' + (b.y - 1) && S.block(b)?.name === 'ladder'
        if (legacy) { saved.digging = true; saved.targetY = b.y - 1 }
        Object.assign(access, { registered: saved?.bottom?.[1], end: pose(), foot: S.block(b)?.name,
          feet: S.block(S.flo(bot.entity.position))?.name, pending: !!saved?.digging, legacy: !!legacy })
        st.ironAccess = (st.ironAccess || []).slice(-15).concat(access)
        G.save()
        // A resumed break may already have dropped us one cell below the
        // checkpoint. Only digColumn can repair and commit that pending rung.
        const gap = saved?.digging && below && (b.y === sh.entry[1] || S.block(b)?.name === 'ladder')
        if (!gap && !(atFoot() && (S.block(b)?.name === 'ladder' || (saved?.digging && b.y === sh.entry[1])))) {
          if (LD.inColumn(sh) && bot.entity.position.y < sh.entry[1]) await LD.up(sh)
          if (bot.entity.position.y >= sh.entry[1]) {
            stalledEntry = { trip, id: sh.id, bottom: b.y, y: sh.entry[1], until: Date.now() + 120000 }
          }
          return route.fail('no path to registered shaft bottom')
        }
        stalledEntry = null
        if (injured() && !gap) return retreat()
        if (saved?.digging) {
          if (cnt('ladder') < b.y - (saved.targetY ?? 14)) {
            await LD.up(sh)
            route.mark(trip, 'prepare', 'interrupted shaft needs more ladders')
            return route.fail('short of ladders for interrupted shaft')
          }
          const resumed = await LD.dig(b, saved.targetY ?? 14, { into: saved, expedition: true, stop: injured })
          if (!resumed || resumed.digging) {
            await LD.up({ ...(resumed || sh), expedition: true })
            return route.fail('blocked resuming shaft: ' + (resumed?.end || 'missing rung'))
          }
          st.mine.bottom = resumed.bottom; G.save()
          if (!LD.inColumn(sh) || Math.floor(bot.entity.position.y) !== resumed.bottom[1] ||
              S.block(v(...resumed.bottom))?.name !== 'ladder') return route.fail('unverified resumed shaft bottom')
        }
        if (sh.entry[1] - st.mine.bottom[1] < 10) { await LD.up(ladderShaft()); return route.fail('blocked shallow shaft') }
      } else if (y > 56 && st.mine && st.mine.ladder) {
        const sh = ladderShaft()
        // a block that ended up in the shaft column (a dirt plug) stops the ride, so it is dug out first, as pursue does (bot-asks, 2026-11-11)
        await LD.clearPlug(sh).catch(() => 0)
        if (!(await LD.down(sh))) { st.mine.fails = (st.mine.fails || 0) + 1; G.save(); note('mine: could not ride the ladder down (' + st.mine.fails + ')'); await LD.up(sh); if (st.mine.fails >= 3) { st.mine = null; G.save() } return false }
        st.mine.fails = 0; note('mine: down the ladder to y' + Math.floor(bot.entity.position.y))
      }
      if ((trip || y > 56) && !(st.mine && st.mine.ladder)) {
        if (st.mine && st.mine.bottom) {
          const e = v(...st.mine.entry), b = v(...st.mine.bottom)
          await S.goto(new goals.GoalNear(e.x, e.y, e.z, 2), { dig: false, ms: 120000 })
          // down by the recorded stairs, cell by cell (the go-to to the bottom took a cave route instead and stopped at y48 31 blocks off
          // the stairs, 12:30); the go-to below finishes or stands in when there is no record
          { const path = (st.mine.path || []).map(q => v(...q))
            // to the first stair itself when the go-to the entry ended short (17:19-17:22 three trips stopped at y66 'no path' without
            // touching the stairs, and the shaft was dropped)
            if (path.length > 3 && S.dist(path[0].offset(0.5, 0, 0.5)) >= 5) { const q0 = path[0]; await S.goto(new goals.GoalNear(q0.x, q0.y, q0.z, 1), { dig: false, ms: 60000 }) }
            if (path.length > 3) log('PLAN', `mine: stairs down from ${S.flo(bot.entity.position)}, first stair ${path[0]} ${S.dist(path[0].offset(0.5, 0, 0.5)).toFixed(1)} away`)
            if (path.length > 3 && S.dist(path[0].offset(0.5, 0, 0.5)) < 5) {
              let fails = 0, i = 1
              for (; i < path.length && fails < 4; i++) {
                S.check()
                if (injured()) return retreat()
                const q = path[i]
                if (!(await M.stairStep(q))) fails++; else fails = 0
              }
              log('PLAN', `mine: stairs down to cell ${i - 1}/${path.length}, ${fails} fails, at ${S.flo(bot.entity.position)}`)
              // stuck on the stairs: no cave route to the bottom instead (12:30 and 13:10 it went off toward the sea at y48 that way)
              if (fails >= 4) { st.mine.fails = (st.mine.fails || 0) + 1; G.save(); const up = await M.goSurface(); note('mine: the stairs are blocked at y' + Math.floor(bot.entity.position.y) + ', back up (' + up + ')')
                // three blocked walks in a row: this record is no good, a fresh shaft is dug (Smeo444 went down and up the same broken stairs
                // every three minutes from 20:20, never counting it as lost)
                if (st.mine.fails >= 3) { const e = st.mine.entry; st.mine = null; st.mineSite = null; if (e) st.wetSites = (st.wetSites || []).concat([[e[0], e[2]]]).slice(-40); G.save(); note('mine: the shaft is lost, a new one will be dug') }
                return false }
            } }
          if (injured()) return retreat()
          const r = await S.goto(new goals.GoalNear(b.x, b.y, b.z, 2), { dig: false, ms: 150000 })
          if (injured()) return retreat()
          note(`mine: walked down the shaft to y${Math.floor(bot.entity.position.y)} (${r.ok ? 'ok' : r.err || r.why})`)
          if (!r.ok && Math.floor(bot.entity.position.y) > 56) { st.mine.fails = (st.mine.fails || 0) + 1; if (st.mine.fails >= 3) { note('mine: the shaft is lost, a new one will be dug'); st.mine = null } G.save(); return false }
          // stopped halfway down (the walk timed out at y39, 10:19): no tunnels from the middle of the shaft, they ran into the water around it;
          // the next trip carries on down from here
          if (!r.ok && S.dist(b) > 6) { st.mine.fails = (st.mine.fails || 0) + 1; if (st.mine.fails >= 4) { note('mine: the shaft is lost, a new one will be dug'); st.mine = null } G.save(); return false }
          if (r.ok) st.mine.fails = 0
        } else {
          // the first shaft: next to home (not inside the house), away from places where the bot died
          const OFF = [[6, 6], [-10, 6], [10, -10], [-10, -10], [0, 16], [16, 0], [-16, 0], [0, -16], [-30, 10], [-24, 24], [-40, -4], [-20, 30], [30, 24], [-36, -30], [50, 0], [0, 50], [-50, 0], [0, -50], [45, 45], [-45, 45], [45, -45], [-45, -45], [64, 20], [-64, -20], [20, -64], [-20, 64]], /* farther spots (up to ~45 out) so an avoided deadly shaft does not cover them all; a ring at 50-67 for the water and caves near home (07:48: the zombie pocket and water ruled out every closer spot) */ near = (x, z) => (st.avoid || []).some(q => Math.hypot(q[0] - x, q[2] - z) < 12) || (st.avoidMines || []).some(q => Math.hypot(q[0] - x, q[2] - z) < (q[3] || 48))   // and no new shaft within reach of a deadly old one
          let k = 0; while (k < OFF.length && near(h.x + OFF[(st.mineSpot || 0) % OFF.length][0], h.z + OFF[(st.mineSpot || 0) % OFF.length][1])) { st.mineSpot = (st.mineSpot || 0) + 1; k++ }
          // no chosen site, or the listed spots keep turning out wet: find the land farthest from water within 72 of home from the surface
          // the bot can see (the loaded terrain, a 6-block grid, yielding every row). Around OzoGo444's home nearly every listed spot was
          // water (10:19, iron failed x7).
          if (!st.mineSite && (st.mineSkips || 0) >= 3 && Date.now() - (st.landScanAt || 0) > 30 * 60000) {
            st.landScanAt = Date.now()
            const G6 = 8, R = 112, cols = new Map()     // (72 found nothing dry around OzoGo444's island for hours, 2026-11-07)
            for (let dx = -R; dx <= R; dx += G6) { for (let dz = -R; dz <= R; dz += G6) {
                const x = h.x + dx, z = h.z + dz; let top = null, wet = false
                for (let y = h.y + 30; y > h.y - 25; y--) { const b = S.block(v(x, y, z)); if (!b) { top = undefined; break } if (/water|kelp|seagrass/.test(b.name)) wet = true; if (b.boundingBox === 'block' && !/_leaves$|_log$/.test(b.name)) { top = y; break } }
                if (top !== undefined) cols.set(dx + ',' + dz, { x, z, top, wet })
              } await S.wait(0) }
            const wets = [...cols.values()].filter(c => c.wet || c.top == null)
            let best = null
            for (const c of cols.values()) {
              // (8 blocks clear of every avoided radius: a site right on the edge put the bot inside it when it got there, and the shaft was
              // refused every round, 01:39 and 01:47)
              if (c.wet || c.top == null || Math.hypot(c.x - h.x, c.z - h.z) < 14 || near(c.x, c.z) || (st.avoidMines || []).some(q => Math.hypot(q[0] - c.x, q[2] - c.z) < (q[3] || 48) + 8) || (st.wetSites || []).some(q => Math.hypot(q[0] - c.x, q[1] - c.z) < 20)) continue
              // never in or by the farm, the grove or anything built (it picked 177,71,-316, right by Walter's starter wheat farm, 11:29)
              if ((st.farm || []).concat(st.grove || []).some(q => Math.abs(q[0] - c.x) <= 6 && Math.abs(q[2] - c.z) <= 6)) continue
              { const tb = S.block(v(c.x, c.top, c.z)); if (!tb || /farmland|planks|cobblestone|_slab|_stairs|fence|glass|bricks|wool|chest|torch/.test(tb.name) || (S.isEstablished && S.isEstablished(tb))) continue }
              const dry = wets.reduce((m, w) => Math.min(m, Math.hypot(w.x - c.x, w.z - c.z)), 99)
              const score = dry - Math.hypot(c.x - h.x, c.z - h.z) / 12          // far from water first, then nearer home
              if (!best || score > best.score) best = { ...c, dry, score }
            }
            if (best && best.dry >= 8) { st.mineSite = [best.x, best.top + 1, best.z]; st.mineSkips = 0; G.save(); note(`mine: land site ${best.x},${best.top + 1},${best.z} picked, ${Math.round(best.dry)} blocks from the nearest water`) }
            else note('mine: no dry land site found within 112 of home')
          }
          // a chosen site (st.mineSite: the land spot farthest from open water, 2026-11-05; every shaft dug by the sea flooded) comes first
          const o = st.mineSite && !near(st.mineSite[0], st.mineSite[2]) ? [st.mineSite[0] - h.x, st.mineSite[2] - h.z] : OFF[(st.mineSpot || 0) % OFF.length]
          // by x/z only (spots up to 45 out sit on hills or in hollows), and only on dry land: a spot out at sea or on the shore is skipped
          // instead of being dug and given up after three floods
          // to the ground surface of the spot when that column is loaded (top solid block), else by x/z only. By x/z alone the path went
          // into a cave under the spot (17:44): the spot was skipped but the bot stayed down there and a creeper killed it (17:46)
          { const tx = h.x + o[0], tz = h.z + o[1]; let top = null
            let wetTop = false
            for (let y = Math.min(140, h.y + 50); y > h.y - 30; y--) { const b = S.block(v(tx, y, tz)); if (!b) { top = null; break } if (/water|kelp|seagrass/.test(b.name)) wetTop = true; if (b.boundingBox === 'block' && !/_leaves$|_log$/.test(b.name)) { top = y; break } }
            // water over the spot, or right beside its top: skipped from here, without walking out there (a drowned's trident from the
            // water killed the bot walking to such a spot, 08:05)
            if (!wetTop && top != null) wetTop = [[2, 0], [-2, 0], [0, 2], [0, -2]].some(([dx, dz]) => { const b = S.block(v(tx + dx, top + 1, tz + dz)); return b && /water/.test(b.name) })
            if (wetTop && (st.mineSkips || 0) < OFF.length) { st.mineSkips = (st.mineSkips || 0) + 1; st.mineSpot = (st.mineSpot || 0) + 1; if (st.mineSite && o[0] === st.mineSite[0] - h.x && o[1] === st.mineSite[2] - h.z) st.mineSite = null; G.save(); note(`mine: spot ${tx},${tz} is water (seen from here), trying the next one (${st.mineSkips} skipped)`); return false }
            await S.goto(top != null ? new goals.GoalNear(tx, top + 1, tz, 3) : new goals.GoalNearXZ(tx, tz, 3), { dig: false, ms: 90000 }) }
          { const f = S.flo(bot.entity.position), wet = [[0, 0], [2, 0], [-2, 0], [0, 2], [0, -2]].some(([dx, dz]) => [-1, 0].some(dy => { const b = S.block(f.offset(dx, dy, dz)); return b && /water/.test(b.name) }))
            // skipped: the next ring spot next time (a chosen site is dropped, or it would be picked again forever); after a full round of
            // skips in a row, dig right here as before rather than cycle
            // GoalNearXZ is met at any height: at 16:07 it walked into a cave under spot 82 and 'dug' a 0-step shaft from y20, so the
            // shaft's entry was underground and climbing 'out via the shaft' ended down there. A spot reached far below home is skipped.
            const deep = f.y < h.y - 10
            // a spawner the bot has seen within 24 (any depth from y-10 to y45, where the shafts go): not here
            const spawnerNear = (st.spawners || []).some(q => Math.hypot(f.x - q[0], f.z - q[2]) < 24 && q[1] > -10 && q[1] < 45)
            if ((wet || deep || spawnerNear || Math.hypot(f.x - h.x - o[0], f.z - h.z - o[1]) > 8) && (st.mineSkips || 0) < OFF.length) {
              st.mineSkips = (st.mineSkips || 0) + 1; st.mineSpot = (st.mineSpot || 0) + 1
              if (st.mineSite && o[0] === st.mineSite[0] - h.x && o[1] === st.mineSite[2] - h.z) st.mineSite = null
              G.save(); note(`mine: spot ${h.x + o[0]},${h.z + o[1]} is ${wet ? 'by water' : deep ? 'under ground (a cave)' : spawnerNear ? 'by a spawner' : 'out of reach'}, trying the next one (${st.mineSkips} skipped)`)
              if (deep && !S.skyVisible()) { const up = await M.goSurface(); note('mine: back out of the cave first (' + up + ')') }
              return false } }
          // (an avoidMines entry may carry its own radius as a 4th number; 48 otherwise)
          // never here when here is near a place the bot gave up (deaths, the zombie spawner pocket under home): the fallback after a
          // round of skipped spots dug a new shaft 6 blocks from it and a zombie killed the bot down there (06:29 shaft, 06:45 death)
          { const f2 = S.flo(bot.entity.position)
            if ((st.avoidMines || []).some(q => Math.hypot(f2.x - q[0], f2.z - q[2]) < (q[3] || 48))) { st.mineSkips = 3;   /* the land-site scan runs on the next pass */ st.mineSpot = (st.mineSpot || 0) + 1; G.cool.iron = Date.now() + 20 * 60000; G.save(); note('mine: no spot away from the avoided places this round, iron paused 20 min'); return false } }
          const entry = bot.entity.position.floored(), dir0 = st.mineDir == null ? 0 : st.mineDir
          st.stairEntries = (st.stairEntries || []).concat([{ e: [entry.x, entry.y, entry.z], closed: false }]).slice(-20)
          // a shaft cut short by the step's time budget is kept as far as it got (05:39: 35 blocks dug to y30, the budget ran out, nothing
          // was recorded, and the next trip started a fresh staircase); the next trip walks down it and carries on from there
          let r
          try { r = await M.descend(20, { maxSteps: 120, stop: injured, dir0 }) }
          finally { const b = bot.entity.position.floored(); if (!st.mine && b.y <= 56 && entry.y >= h.y - 10 && b.y < entry.y - 4) { st.mine = { entry: [entry.x, entry.y, entry.z], bottom: [b.x, b.y, b.z], dir0, since: Date.now(), partial: true, path: (M.descendPath || []).slice(-600) }; G.save() } }
          if (injured()) return retreat()
          const bottom = bot.entity.position.floored()
          note('mine: dug the shaft from ' + entry + ' down to y' + bottom.y + ' ' + JSON.stringify(r))
          // stopped near the top (a cave right under the site, 'no floor' on every side): this site is no good, the scan must not pick it again
          if (bottom.y > 56) { st.wetSites = (st.wetSites || []).concat([[entry.x, entry.z]]).slice(-40); st.mineSite = null; st.mineSkips = Math.max(3, st.mineSkips || 0); st.landScanAt = 0; G.save(); return false }
          // never record a shaft that starts deep under ground or was not dug at all (the fallback after a full round of skipped spots
          // could still start one in a cave; descend's 'blocked' exit has no steps count, so depth is measured by y): go home instead
          if (entry.y < h.y - 10 || bottom.y >= entry.y) { st.mineSpot = (st.mineSpot || 0) + 1; G.save(); note(`mine: no shaft recorded (entry y${entry.y}, ${entry.y - bottom.y} blocks down), heading home`); await M.goSurface(); await S.goto(new goals.GoalNear(h.x, h.y, h.z, 3), { dig: false, ms: 120000 }); return false }
          st.mine = { entry: [entry.x, entry.y, entry.z], bottom: [bottom.x, bottom.y, bottom.z], dir0, since: Date.now(), path: (M.descendPath || []).slice(-600) }; st.mineSkips = 0
          G.save()
        }
      }
      // underground but nowhere near the shaft bottom (a walk down that ended in a flooded cave at y40 over 211,-426, 10:20-10:26: three
      // tunnels started there, each 'water'): to the bottom first, and up and out if that fails; tunnels only start at the bottom
      if (st.mine && st.mine.bottom && !st.mine.partial && bot.entity.position.y < 57) {
        const bb = v(...st.mine.bottom)
        if (S.dist(bb) > 8 && Math.abs(bot.entity.position.y - bb.y) > 4) {
          const r = await S.goto(new goals.GoalNear(bb.x, bb.y, bb.z, 2), { dig: false, ms: 90000 })
          if (!r.ok && S.dist(bb) > 8) { st.mine.fails = (st.mine.fails || 0) + 1; G.save(); const up = await M.goSurface(); note('mine: could not get to the shaft bottom from y' + Math.floor(bot.entity.position.y) + ', back up (' + up + ')'); return false }
        }
      }
      // a shaft cut short by the time budget (#114) is dug on down to y20 from where it stopped, before any tunnel (06:25: it tunnelled at
      // y50 instead, under the new site at 213,-388)
      if (st.mine && !st.mine.ladder && st.mine.partial && st.mine.bottom && bot.entity.position.y < 57 && Math.floor(bot.entity.position.y) > 22 && S.dist(v(...st.mine.bottom)) < 4) {
        try { const r = await M.descend(20, { maxSteps: 120, stop: injured, dir0: st.mine.dir0 }); note('mine: carried the shaft on down to y' + Math.floor(bot.entity.position.y) + ' ' + JSON.stringify(r)) }
        finally { const b = S.flo(bot.entity.position); if (b.y < st.mine.bottom[1]) st.mine.bottom = [b.x, b.y, b.z]; if (b.y <= 22) delete st.mine.partial; G.save() }
      }
      if (trip) {
        if (!st.mine?.bottom || bot.entity.position.y > st.mine.entry[1] - 4) return route.fail('descent did not reach the mine')
        route.mark(trip, 'extract', 'reached ' + (st.mine.shaft || 'stairs') + ' at y' + Math.floor(bot.entity.position.y))
        route.pickup(trip)
        if (trip.cargo) { G.dayCount('iron', trip.cargo); return route.exit(trip, ladderShaft()) }
      }
      if (injured()) return retreat()
      // the shaft bottom is where the tunnels meet caves: light every spawnable cell around it before tunnelling (OzoGo444 died there to a
      // zombie, a skeleton and a spider in one minute, 06:59; light from light.js, the server's light data is scrambled)
      if (bot.entity.position.y < 56 && cnt('torch') >= 8) {
        try {
          delete require.cache[require.resolve('./light')]
          const here = S.flo(bot.entity.position), lm = await require('./light')(bot, v(0, 0, 0).constructor).compute(here, 12, 6)
          const cells = []
          for (let dx = -10; dx <= 10; dx++) for (let dz = -10; dz <= 10; dz++) for (let dy = -3; dy <= 3; dy++) { const p = here.offset(dx, dy, dz); if (lm.spawnable(p)) cells.push(p) }
          let lit = 0; const done = []
          for (const p of cells.sort((a, b) => S.dist(a) - S.dist(b))) {
            if (injured()) break
            if (lit >= 6 || done.some(q => q.distanceTo(p) < 7)) continue
            if (trip && S.dist(p) > 4) continue
            if (S.dist(p) > 4) { const r = await S.goto(new goals.GoalNear(p.x, p.y, p.z, 2), { dig: false, ms: 15000 }); if (!r.ok) continue }
            const g = S.block(p.offset(0, -1, 0)); if (g && await S.placeAgainst(g, v(0, 1, 0), 'torch')) { lit++; done.push(p) }
          }
          if (lit) note(`mine: lit ${lit} dark spots around the shaft bottom (${cells.length} spawnable)`)
        } catch (e) { if (S.isAbort(e) || e.name === 'StepTimeout') throw e; log('PLAN', 'mine lighting: ' + e.message) }
      }
      if (injured()) return retreat()
      st.mineDir = ((st.mineDir || 0) + 1) % 4
      const wall = st.mine?.ladder && st.mine.wall
      for (let k = 0; k < 4 && badHeading(st.mineDir); k++) st.mineDir = (st.mineDir + 1) % 4
      if ((trip || wall) && badHeading(st.mineDir)) return route.fail('no safe tunnel heading')
      const before = ironUnits()
      const shaft = ladderShaft()
      const safeOre = shaft ? b => {
        const p = b.position, [x, , z] = shaft.entry
        if (p.x === x + shaft.wall[0] && p.z === z + shaft.wall[1]) return false
        // The floor under the last rung is the landing, even when it is ore.
        return !trip || (!(p.x === x && p.z === z) && p.y >= shaft.bottom[1] && !S.hazardNear(p, 1).water)
      } : null
      const reserve = () => !!(trip && S.stepDeadline && S.stepDeadline - Date.now() < 120000)
      // ore the shaft itself has exposed (iron_ore on two sides of OzoGo444's shaft at y36-37 while the tunnels mined 0 for an hour): taken first,
      // only what the bot can see from where it stands (no x-ray), a short budget, never copper or coal on its own
      try {
        if (st.mine && st.mine.ladder && S.underground() && Math.floor(bot.entity.position.y) <= (st.mine.bottom ? st.mine.bottom[1] + 3 : 999)) {
          const got = await S.gather(trip ? /^(deepslate_)?iron_ore$/ : /^(deepslate_)?(iron|gold|diamond|redstone|lapis)_ore$/, 6, { radius: 7, ms: 45000, dig: !trip,
            filter: safeOre, ...(trip ? { escalate: false, stopWhen: () => { route.pickup(trip); return trip.cargo >= 4 || reserve() || S.freeSlots() <= 4 || bot.food <= 8 || bot.health < 12 } } : { stopWhen: injured }) })
          if (got) note(`mine: ${got} ore block(s) the shaft had exposed, iron now ${ironUnits()}`)
        }
      } catch (e) { if (e && /Abort|StepTimeout/.test(String(e.name))) throw e }
      if (trip) {
        route.pickup(trip)
        if (trip.cargo) {
          G.dayCount('iron', trip.cargo)
          st.mineEmpty = 0
          return route.exit(trip, ladderShaft())
        }
      }
      if (injured()) return retreat()
      // 20 blocks, not 40: the walk back to the shaft stays in its own tunnels. A bottom 45 blocks off its entry sent the pathfinder
      // through the deep caves, and zombies killed the bot at y-8 (00:17)
      // (no nextGearCost stop here: with no shield it is 1, so the stop was already true and the trip rode down and up with nothing dug, flag-custom-shaft-round-trip.
      // The climb after the tunnel still banks the iron and goes up.)
      let length = trip && shaft ? 12 : (st.mine?.path || []).length > 3 ? 32 : 20
      // Only the opt-in expedition keeps a bounded history. A completed
      // corridor is a last resort when there is no unworked safe heading.
      const history = trip && shaft ? (st.ironViews ||= []) : null
      const level = history && JSON.stringify([shaft.id, ...shaft.bottom])
      // A cut ends a short branch. Do not keep choosing it as the last
      // "unworked" heading, even if the local return went unverified.
      const terminal = d => history?.some(r => r.level === level && r.dir === d && r.floor?.some(e => e.cut))
      const worked = d => terminal(d) || history?.some(r => r.level === level && r.dir === d && r.len >= length)
      const adaptive = history && process.env.AUTOPILOT_IRON_SEARCH === '1'
      const verifiedFoot = () => {
        const foot = v(...shaft.bottom), current = LD.shafts().find(r => r.id === shaft.id)
        return current?.bottom && !current.digging && foot.equals(v(...current.bottom)) &&
          current.entry?.every((n, i) => n === shaft.entry[i]) && current.wall?.every((n, i) => n === shaft.wall[i]) &&
          LD.inColumn(shaft) && S.flo(bot.entity.position).equals(foot) && S.block(foot)?.name === 'ladder'
      }
      const propose = () => require('./iron-search').choose({
        shaft, history, ladders: cnt('ladder'), now: Date.now(),
        remaining: S.stepDeadline ? S.stepDeadline - Date.now() : Infinity,
        headings: [0, 1, 2, 3].map(k => (st.mineDir + k) % 4).filter(d => !badHeading(d, v(...shaft.bottom)))
      })
      if (adaptive && revisit && verifiedFoot()) {
        const ready = () => S.stepDeadline - Date.now() >= 180000 && !S.inProjectField?.() &&
          tier('pickaxe') >= 2 && spareTools() && S.freeSlots() > 6 && cnt('torch') >= 12 &&
          bot.food > 8 && bot.health >= 14 && !S.hostilesNear(8).length &&
          (!farMine() || daylightLeft() >= 2600)
        const result = await require('./iron-revisit').run({ S, G, LD, M, shaft, route, trip, ready, badHeading, injured, retreat })
        if (result !== undefined) return result
        if (injured()) return retreat()
      }
      const search = adaptive && propose()
      if (adaptive) {
        if (search.dir != null) st.mineDir = search.dir
        else if (shaft.bottom[1] - 8 < 4) return route.fail('no fresh safe heading at depth limit')
      } else if (worked(st.mineDir)) {
        const choices = [0, 1, 2, 3].map(k => (st.mineDir + k) % 4).filter(d => !badHeading(d) && !terminal(d))
        if (!choices.length) return route.fail('no safe tunnel heading')
        st.mineDir = choices.find(d => !worked(d)) ?? choices[0]
      }
      let fresh = 0
      const branch = async (decision) => {
        if (adaptive) {
          if (!verifiedFoot() || badHeading(st.mineDir) || terminal(st.mineDir)) {
            return { len: 0, mined: 0, reason: 'unverified-foot' }
          }
          length = decision.length
        }
        const views = new Set(), ores = new Set()
        const onView = history ? (b, scan) => {
          const { x, y, z } = b.position, key = [x, y, z].join(',')
          if (!scan) views.add(key)
          if (/^(deepslate_)?iron_ore$/.test(b.name)) ores.add(key)
        } : null
        const floor = history ? { shaft, events: [] } : null
        const result = await M.tunnel(st.mineDir, length, {
          floor, retreat: injured,
          onView,
          oreFilter: safeOre, onPickup: trip ? () => route.pickup(trip) : null,
          veinDone: trip ? () => trip.cargo >= 4 : null,
          targets: trip ? /^(deepslate_)?iron_ore$/ : /^(deepslate_)?(iron|coal|copper|gold|diamond|redstone|lapis)_ore$/, torchEvery: 6, stop: () => trip?.cargo || injured() || reserve() || S.freeSlots() <= 4 || cnt('torch') < 4 || bot.food <= 8 || (farMine() && daylightLeft() < 2600) })
        if (history) {
          for (const key of ores) {
            if (+key.split(',')[1] === shaft.bottom[1] - 1 && !floor.events.some(e => e.key === key)) {
              floor.events.push({ key, reason: 'no-side-approach' })
            }
          }
          const seen = new Set(history.filter(r => r.level === level).flatMap(r => r.views))
          const novel = [...views].filter(key => !seen.has(key)).length
          if (result.len >= length && !worked(st.mineDir) && novel) fresh++
          const evidence = adaptive ? { at: Date.now(), y: shaft.bottom[1], pickup: trip.cargo, novel, decision } : {}
          history.push({ level, dir: st.mineDir, len: result.len, reason: result.reason, views: [...views], ores: [...ores], floor: floor.events, ...evidence })
          if (history.length > 24) history.shift()
          G.save()
        }
        return result
      }
      // A pickup may have ended the last fresh heading. Do not pay for
      // another empty walk just to trigger the existing extension gate.
      const exhausted = adaptive && search.dir == null
      let t = exhausted ? { len: 0, mined: 0, reason: 'exhausted' } : await branch(search)
      let branches = exhausted ? 0 : 1
      if (t.reason === 'unverified-foot') return route.fail(t.reason)
      let empty = t.len >= length ? 1 : 0
      // One more heading before handing back to the picker. Only start from
      // the actual foot, never from wherever collecting drops left us.
      if (trip && shaft && !trip.cargo && !reserve() && ['length', 'water', 'lava', 'ladder-support', 'nofloor', 'stuck'].includes(t.reason) &&
          S.freeSlots() > 6 && cnt('torch') >= 12 && bot.food > 8 && bot.health >= 14 && !S.hostilesNear(8).length) {
        const foot = v(...shaft.bottom)
        if (!LD.inColumn(shaft)) await S.goto(new goals.GoalBlock(foot.x, foot.y, foot.z), { dig: false, escalate: false, ms: 20000, maxMs: 20000 })
        route.pickup(trip)
        if (!trip.cargo && !injured() && LD.inColumn(shaft) && Math.floor(bot.entity.position.y) === foot.y && S.block(foot)?.name === 'ladder') {
          const nextSearch = adaptive && propose()
          const next = adaptive ? nextSearch.dir : [1, 2, 3].map(k => (st.mineDir + k) % 4).find(d => !worked(d) && !badHeading(d, foot))
          if (next != null) {
            note(`mine: empty branch ${st.mineDir} (${t.reason}), back at foot, trying ${next}`)
            st.mineDir = next
            const other = await branch(nextSearch)
            if (other.reason === 'unverified-foot') return route.fail(other.reason)
            branches++
            if (other.len >= length) empty++
            t = { ...other, len: t.len + other.len, mined: t.mined + other.mined }
          }
        }
      }
      note(`mine: tunnel ${t.len} blocks, mined ${t.mined}, iron +${ironUnits() - before} (${t.reason})`)
      G.dayCount('iron', Math.max(0, ironUnits() - before)); G.dayCount('tunnels', branches)
      if (ironUnits() - before >= 3) st.mineDeaths = 0   // a good haul: the shaft is worth keeping
      if (trip && trip.cargo) { st.mineEmpty = 0; return route.exit(trip, ladderShaft()) }
      if (injured()) return retreat()
      if (reserve() && shaft) {
        await LD.up(shaft)
        return route.fail('return reserve reached before pickup')
      }
      // the four tunnels from this bottom are dug out: walking them again mines nothing (06:56, "tunnel 40 blocks, mined 0" in 11 s).
      // Two empty walks in a row: a new level 8 blocks further down the same shaft, which becomes the shaft bottom
      // by iron, not by any ore: at y20 on the Earth map the tunnels kept finding copper and coal (55 raw copper, 2 raw iron) and never
      // counted as empty, so the bot stayed on that level for days with no iron at all (2026-11-09)
      if (ironUnits() > before) st.mineEmpty = 0
      else if (trip && shaft) st.mineEmpty = (st.mineEmpty || 0) + empty
      else if (t.len >= 16) st.mineEmpty = (st.mineEmpty || 0) + 1
      if (adaptive) {
        const next = propose()
        if (next.dir == null) st.mineEmpty = Math.max(st.mineEmpty || 0, 2)
        else if (next.stay) st.mineEmpty = 0
        G.save()
      }
      // not below y4: the deepslate caves under that killed the bot at y-8 (two skeleton arrows, 23:26), and iron is best around y16
      if ((st.mineEmpty || 0) >= 2 && st.mine && st.mine.ladder && st.mine.bottom && st.mine.bottom[1] - 8 >= 4) {
        if (trip && cnt('ladder') < 8) {
          const owner = S.ctx, up = await LD.up(ladderShaft())
          if (owner !== S.ctx || S.aborted()) throw Object.assign(Error('ladder return interrupted'), { name: 'AbortError' })
          S.check()
          if (route.trip() !== trip) return route.fail('shipment changed returning for ladders')
          // LD.up walks back from the branch. A late drop here would
          // otherwise become part of the next descent's baseline.
          route.pickup(trip)
          if (trip.cargo) {
            st.mineEmpty = 0
            // Charge the failed climb. Leave retries and walks to the picker.
            if (!up) return route.fail('blocked ladder on return')
            return route.atHome() ? route.exit(trip, shaft) : true
          }
          if (adaptive && !up) return route.fail('blocked returning for ladders')
          route.mark(trip, 'prepare', 'need eight ladders before extending')
          return route.fail('short of ladders for extension')
        }
        const sh = LD.shafts().find(s => s.id === st.mine.shaft)
        if (sh) {
          const bb = v(...sh.bottom), owner = S.ctx
          if (adaptive) {
            if (!LD.inColumn(shaft)) await S.goto(new goals.GoalBlock(bb.x, bb.y, bb.z), { dig: false, ms: 20000, maxMs: 20000, escalate: false })
            route.pickup(trip)
            if (trip.cargo) return route.exit(trip, shaft)
            if (injured()) return retreat()
            if (!verifiedFoot() || !bb.equals(v(...shaft.bottom)) || reserve() ||
                S.freeSlots() <= 4 || cnt('torch') < 4 || bot.food <= 8 || bot.health < 14 || S.hostilesNear(8).length) {
              return route.fail('extension foot, supplies or return unsafe')
            }
          } else if (S.dist(bb) > 3) await S.goto(new goals.GoalNear(bb.x, bb.y, bb.z, 1), { dig: false, ms: trip ? 20000 : 90000, escalate: false })
          if (trip && !adaptive) {
            if (owner !== S.ctx) throw Object.assign(Error('extension interrupted'), { name: 'AbortError' })
            S.check()
            if (route.trip() !== trip) return route.fail('shipment changed before extension')
          }
          if (injured()) return retreat()
          if (S.dist(bb.offset(0.5, 0, 0.5)) < 2) {
            if (trip && sh.digging && sh.by !== bot.username) return route.fail('shaft in use by another player')
            // A branch drop can reach inventory during the walk back. The
            // adaptive path already checks this before verifying the foot.
            if (trip && !adaptive) {
              route.pickup(trip)
              if (trip.cargo) { st.mineEmpty = 0; return route.exit(trip, shaft) }
            }
            // Two fresh, full misses: sample the next disjoint section
            // (two high, plus its own floor and ceiling). Keep the eight
            // ladder supply gate, depth limit and normal extension fallback.
            const drop = (fresh === 2 || (adaptive && propose().support > 0)) && ironUnits() === before ? 4 : 8
            const r = await LD.dig(bb, sh.bottom[1] - drop, { into: sh, expedition: !!trip, stop: injured })
            if (r?.bottom) {
              st.mine.bottom = r.bottom; st.mineEmpty = 0; G.save()
              note(`mine: the laddered shaft goes on down to y${r.bottom[1]} (${r.end})`)
              if (trip) {
                route.pickup(trip)
                if (trip.cargo) return route.exit(trip, ladderShaft())
                if (r.digging) { await LD.up({ ...r, expedition: true }); return route.fail('extension interrupted: ' + r.end) }
              }
            }
          }
        }
      } else if ((st.mineEmpty || 0) >= 2 && st.mine && (!trip || !st.mine.ladder) && st.mine.bottom && st.mine.bottom[1] - 8 >= 4) {
        const target = st.mine.bottom[1] - 8
        // from the foot of the shaft, back along its own tunnel, so each new level stays under the shaft (it used to start at the tunnel's far end)
        { const bb = v(...st.mine.bottom); if (S.dist(bb) > 3) await S.goto(new goals.GoalNear(bb.x, bb.y, bb.z, 1), { dig: false, ms: 90000, escalate: false }) }
        const r = await M.descend(target, { maxSteps: 40, stop: injured, dir0: st.mine.dir0 })
        const b = S.flo(bot.entity.position)
        if (b.y < st.mine.bottom[1]) { st.mine.bottom = [b.x, b.y, b.z]; st.mineEmpty = 0; note(`mine: new level at y${b.y} below the worked-out one (${JSON.stringify(r)})`) }
        G.save()
      }
      if (injured()) return retreat()
      // blocked tunnels (water, lava): just branch another way next time, from the same shaft bottom; no new surface breach
      if (t.len === 0 && /water|lava|hazard|clear-fail|blocked/.test(String(t.reason))) { st.mineBlocked = (st.mineBlocked || 0) + 1; G.save() } else st.mineBlocked = 0
      if (S.freeSlots() <= 4 || cnt('torch') < 4 || bot.food <= 8 || (!trip && (ironUnits() >= 24 || gearWithin()))) { const up = await M.goSurface(); note('mine: back up ' + up + (gearWithin() ? ' (iron for the next armor piece: ' + ironUnits() + ')' : '')) }
      else if (farMine() && daylightLeft() < 2600) {
        const up = await M.goSurface(); const h = home()
        note('mine: dusk, heading home from the far mine (' + up + ')')
        if (h && S.skyVisible() !== null) await S.goto(new goals.GoalNear(h.x, h.y, h.z, 3), { dig: false, ms: 120000 })
      }
      if (trip && t.len === 0 && !(exhausted && st.mine.bottom[1] < shaft.bottom[1])) return route.fail('tunnel blocked: ' + t.reason)
      return true } }
  ]

  // ---- tend the field: plots that dried out or got trampled back to dirt are tilled and sown again (7 of 9 plots had reverted, 2026-11-04) ----
  // a plot that is no longer soil (water, air, a path: the farm was rebuilt) is dropped from the list; at 14:10 nine of them kept the step due
  const tendBare = () => {
    st.farm = (st.farm || []).filter(q => { const g = S.block(v(q[0], q[1], q[2])); return !g || /^(farmland|dirt|grass_block)$/.test(g.name) })
    return st.farm.filter(q => { const g = S.block(v(q[0], q[1], q[2])), c = S.block(v(q[0], q[1] + 1, q[2])); return g && c && S.isAir(c) && !((st.tendSkip || {})[q.join(',')] > Date.now()) }) }
  steps.push({ id: 'tend', budget: 150000, cool: 180000, need: () => {
      if (S.isNight() || cnt('wheat_seeds') < 1) return false
      // bare plots, minus the ones that would not take seed lately (unreachable, not farmland any more): those wait half an hour.
      // From down in the mine it takes three bare plots to make the climb worth it (at 14:06 it climbed the shaft to resow nothing).
      const bare = tendBare().length, h = home(), deep = h && bot.entity.position.y < h.y - 8
      return bare >= (deep ? 3 : 1) }, run: async () => {
    let n = 0
    for (const q of tendBare()) {
      if (!cnt('wheat_seeds')) break
      const p = v(q[0], q[1], q[2]), k = q.join(','), skip = () => { st.tendSkip = st.tendSkip || {}; st.tendSkip[k] = Date.now() + 1800000 }
      const r = await S.goto(new goals.GoalNear(p.x, p.y + 1, p.z, 2), { dig: false, ms: 25000 }); if (!r.ok) { skip(); continue }
      let g = S.block(p)
      if (g && /^(dirt|grass_block)$/.test(g.name)) { const hoe = S.items().find(i => /_hoe$/.test(i.name)) || (await S.craft('stone_hoe', 1), S.items().find(i => /_hoe$/.test(i.name))); if (!hoe) break; try { await bot.equip(hoe, 'hand'); await bot.lookAt(p.offset(0.5, 1, 0.5), true); await bot.activateBlock(g); await S.wait(250) } catch {} g = S.block(p) }
      if (g && g.name === 'farmland' && await S.placeAgainst(g, v(0, 1, 0), 'wheat_seeds')) n++
      else skip()
    }
    note('tend: resowed ' + n + ' plots'); return n > 0 } })

  // ---- Walter's starter farm and berry bushes (2026-11-04): adopt every farmland plot near home as ours to tend; pick ripe berries by
  // right-clicking the bush (breaking it would destroy the source), never by walking through it (it hurts). ----
  const adoptFarm = () => {
    const h = home(); if (!h) return
    const fl = findBlocks({ matching: ids(/^farmland$/), maxDistance: 32, count: 120, point: h })
    st.farm = st.farm || []
    for (const p of fl) if (!st.farm.some(q => q[0] === p.x && q[1] === p.y && q[2] === p.z) && !(bot._foodplot && bot._foodplot.owns(p))) st.farm.push([p.x, p.y, p.z])   // the food plot's beds are its own (brain/foodplot)
    if (st.farm.length > 120) st.farm = st.farm.slice(-120)
  }
  steps.push({ id: 'berries', budget: 120000, cool: 90000, need: () => { if (S.isNight() || cnt('sweet_berries') >= 24) return false; const h = home(); if (!h) return false; return findBlocks({ matching: ids(/^sweet_berry_bush$/), maxDistance: 32, count: 40, point: h }).some(p => { const b = S.block(p); return b && b.metadata >= 2 }) }, run: async () => {
    adoptFarm()
    const ripe = findBlocks({ matching: ids(/^sweet_berry_bush$/), maxDistance: 32, count: 40, point: home() }).filter(p => { const b = S.block(p); return b && b.metadata >= 2 }).sort((p, q) => S.dist(p) - S.dist(q))
    let picked = 0; const before = cnt('sweet_berries')
    for (const p of ripe.slice(0, 12)) {
      // GoalNear, not GoalLookAtBlock: the look-at goal's raycasts timed the path search out among the bushes and nothing was ever picked
      // (18 bushes stood ripe while the bot starved, 16:00). From 2 blocks away the bush is within reach.
      // a row of bushes cannot be walked through (the pathfinder avoids their thorns): stand within arm's reach, not next to it
      if (S.dist(p.offset(0.5, 0.5, 0.5)) > 4.2) { let r = await S.goto(new goals.GoalNear(p.x, p.y, p.z, 3), { dig: false, ms: 20000 }); if (!r.ok && S.dist(p.offset(0.5, 0.5, 0.5)) > 4.2) r = await S.goto(new goals.GoalNear(p.x, p.y, p.z, 4), { dig: false, ms: 15000 }); if (S.dist(p.offset(0.5, 0.5, 0.5)) > 4.4) continue }
      const b = S.block(p); if (!b || b.metadata < 2) continue
      // empty hand first: right-clicking a bush with berries in hand eats them instead of picking (Smeo444 sat eating by the bushes, 02:40)
      if (bot.heldItem) await bot.unequip('hand').catch(() => {})
      try { await bot.lookAt(p.offset(0.5, 0.5, 0.5), true); await bot.activateBlock(b); picked++; await S.wait(200) } catch {}
    }
    await S.pickup(6, 3000)
    note('berries: picked ' + picked + ' bushes, +' + (cnt('sweet_berries') - before) + ' berries'); return picked > 0 } })

  // ---- fishing: an island is surrounded by fish. Diving for kelp drowned the bot (13:33); casting from the shore is safe and renewable. ----
  // string comes from spiders (they spawn around the island at night and the combat reflex kills them anyway) or from cobwebs.
  // (the health rule is also in need(): a run that refuses at once is a failure, and the picker kept re-picking it across goals)
  steps.push({ id: 'string', budget: 90000, need: () => !S.has('fishing_rod') && cnt('string') < 2 && bot.health >= 12 && S.hostilesNear(20).some(e => e.name === 'spider' || e.name === 'cave_spider'), cool: 30000, run: async () => {
    const sp = S.hostilesNear(20).filter(e => e.name === 'spider' || e.name === 'cave_spider')[0]; if (!sp) return false
    if (bot.health < 12) return false
    await S.kill(sp); await S.pickup(8, 4000)
    note(`string: spider hunt, string now ${cnt('string')}`); return cnt('string') > 0 } })
  steps.push({ id: 'rod', need: () => !S.has('fishing_rod') && cnt('string') >= 2 && (S.count('stick') >= 3 || S.planks() >= 2 || S.logs() >= 1), run: async () => {
    const ok = await S.craft('fishing_rod', 1); note('rod: ' + (ok ? 'fishing rod made' : 'craft failed')); return ok } })
  steps.push({ id: 'fish', budget: 300000, need: () => S.has('fishing_rod') && !!home() && S.foodPoints() + S.rawFood() * 2 < 24, cool: 60000, run: async () => {
    const h = home()
    // a dry shore cell next to surface water near home
    const water = findBlocks({ matching: ids(/^water$/), maxDistance: 40, count: 120, point: h }).filter(p => { const a = S.block(p.offset(0, 1, 0)); return a && S.isAir(a) && Math.abs(p.y - h.y) <= 14 })
    let spot = null, wat = null
    for (const w of water) { for (const [dx, dz] of [[2, 0], [-2, 0], [0, 2], [0, -2], [3, 0], [-3, 0], [0, 3], [0, -3]]) { const p = w.offset(dx, 1, dz); if (outdoorCell(p)) { spot = p; wat = w; break } } if (spot) break }
    if (!spot) return false
    const r = await S.goto(new goals.GoalNear(spot.x, spot.y, spot.z, 0), { dig: false, ms: 60000 }); if (!r.ok && S.dist(spot) > 2) return false
    const rod = S.items().find(i => i.name === 'fishing_rod'); await bot.equip(rod, 'hand')
    let caught = 0
    for (let i = 0; i < 8; i++) {
      S.check()
      if (S.hostilesNear(8).length) break
      await bot.lookAt(wat.offset(0.5, 0.9, 0.5), true)
      try { await Promise.race([bot.fish(), new Promise((_, rej) => setTimeout(() => rej(new Error('no bite')), 45000))]); caught++ } catch (e) { try { bot.activateItem() } catch {} if (!S.has('fishing_rod')) break }
      await S.wait(400)
    }
    await S.pickup(6, 3000)
    if (S.rawFood() >= 3 && (S.has('furnace') || S.furnaceNear(32))) { for (const n of ['cod', 'salmon']) { const c = cnt(n); if (c) await S.smelt(n, c) } }
    note(`fish: caught ${caught}, food points now ${S.foodPoints()}`); return caught > 0 } })

  // ---- the established vs the incidental (Walter 2026-11-03): the house, its bed, chests, the farm, the grove are not "the world". ----
  // The bot dug through its own house wall to reach the bed, slept in a random bed underground, and laid cobble paths over the sea.
  // Built things: block kinds that the world does not generate on its own near home, plus everything inside the home box and the remembered places.
  const BUILT = /^sweet_berry_bush$|^(carrots|potatoes|beetroots)$|_planks$|_door$|_bed$|^(chest|barrel|trapped_chest|crafting_table|furnace|smoker|blast_furnace|torch|wall_torch|lantern|ladder|farmland|glass|glass_pane)$|_slab$|_stairs$|_fence|_wall$|_carpet$|_wool$|bricks?$|^smooth_|^polished_|_sign$|^wheat$/
  const builtCache = new Map()
  const isBuiltName = (name) => {
    let v = builtCache.get(name)
    if (v === undefined) { v = BUILT.test(name); if (builtCache.size < 2048) builtCache.set(name, v) }
    return v
  }
  const allowReCache = new Map()
  const allowRe = (pat) => {
    let re = allowReCache.get(pat)
    if (!re) { re = new RegExp(pat); if (allowReCache.size < 256) allowReCache.set(pat, re) }
    return re
  }
  // cached: the pathfinder asks for every node it expands, so this must be nearly free
  let hbCache = null, hbAt = 0
  const boxAround = h => h ? { x0: h.x - 6, x1: h.x + 6, y0: h.y - 2, y1: h.y + 6, z0: h.z - 8, z1: h.z + 6 } : null
  const homeBox = () => { if (Date.now() - hbAt < 5000) return hbCache; hbAt = Date.now(); hbCache = boxAround(home()); return hbCache }
  const inBox = (p, b) => b && p.x >= b.x0 && p.x <= b.x1 && p.y >= b.y0 && p.y <= b.y1 && p.z >= b.z0 && p.z <= b.z1
  const inPen = (p) => { try { const H = bot._husbandry; if (!H || !H.state) return false; const { boxOf } = require('../husbandry/blueprint'); return H.state.pens.some(pn => { const b = boxOf(pn); return p.x >= b.x0 - 2 && p.x <= b.x1 + 2 && p.z >= b.z0 - 2 && p.z <= b.z1 + 2 }) } catch { return false } }
  const nearList = (p, list, r) => {
    if (!list || !list.length) return false
    const px = p.x, py = p.y, pz = p.z
    for (let i = 0; i < list.length; i++) {
      const q = list[i]
      if (Math.abs(q[0] - px) <= r && Math.abs(q[1] - py) <= r && Math.abs(q[2] - pz) <= r) return true
    }
    return false
  }
  // the placed-block log (brain/placed.js): Walter's (any player's who is not a bot) blocks are always built; a bot's own blocks are built
  // unless they are plain filler (pillar and bridge scaffolding, cave seals: the bots take those down again as they go)
  const PL = (() => { try { return require('../placed').attach(bot, (m) => log('PLACED', m)) } catch (e) { log('PLAN', 'placed log not loaded: ' + e.message); return null } })()
  S.placedLog = PL
  const BOTS = /^(OzoGo444|Smeo444)$/
  const FILL = /^(cobblestone|cobbled_deepslate|dirt|coarse_dirt|stone|netherrack|gravel|sand|andesite|diorite|granite|tuff|deepslate)$/
  S.isEstablished = (block, knownHomeOnly = false) => {
    if (!block || !block.position) return false
    const p = block.position
    if (isBuiltName(block.name)) return true
    try { const r = PL && PL.at(p, block.name); if (r && (!BOTS.test(r.by) || !FILL.test(r.name))) return true } catch {}
    // a job site's own harvest (zone.json allow: Smeo444's birch logs and leaves) is work, even inside the box around the home bed
    try {
      const z = S.zone()
      if (z && z.allow && z.allow.length) {
        for (let i = 0; i < z.allow.length; i++) {
          const a = z.allow[i]
          if (p.x >= a.x0 && p.x <= a.x1 && p.y >= a.y0 && p.y <= a.y1 && p.z >= a.z0 && p.z <= a.z1 && allowRe(a.blocks).test(block.name)) return false
        }
      }
    } catch {}
    // Passive retry observations must never initiate home's broad bed search.
    const box = knownHomeOnly ? boxAround(st.home && v(...st.home)) : homeBox()
    if (inBox(p, box) && block.boundingBox === 'block') return true      // the house shell, whatever it is made of
    if (nearList(p, st.farm, 0) || nearList(p, st.tables, 0)) return true
    return false
  }
  // every pathfinder (the autopilot's and nav's) asks these before breaking or placing: built blocks are walls, the open sea is not a place to build paths
  try {
    const Mv = require('mineflayer-pathfinder').Movements.prototype
    const berryRange = FS.blockStateRange(bot, 'sweet_berry_bush')
    const waterRange = FS.blockStateRange(bot, 'water')
    const berryAdj = (p) => {
      // stock world column reads == the bot.blockAt fallback below for a stock blockAt (FS.canFastBlockRead), with no Block built
      if (berryRange && FS.canFastBlockRead(bot)) return FS.hasAdjacentStateInRange(bot, p.x, p.y, p.z, berryRange.min, berryRange.max)
      let n = bot.blockAt(p.offset(1, 0, 0), false); if (n && n.name === 'sweet_berry_bush') return true
      n = bot.blockAt(p.offset(-1, 0, 0), false); if (n && n.name === 'sweet_berry_bush') return true
      n = bot.blockAt(p.offset(0, 0, 1), false); if (n && n.name === 'sweet_berry_bush') return true
      n = bot.blockAt(p.offset(0, 0, -1), false); return !!(n && n.name === 'sweet_berry_bush')
    }
    const waterBelow = (p) => {
      if (waterRange && FS.canFastScan(bot) && FS.isStockSBlock(S)) return FS.isStateInRangeAt(bot, p.x, p.y - 1, p.z, waterRange.min, waterRange.max)
      const below = S.block(p.offset(0, -1, 0))
      return !!(below && below.name === 'water')
    }
    if (!Mv._origExBreak) { Mv._origExBreak = Mv.exclusionBreak; Mv._origExPlace = Mv.exclusionPlace }
    Mv.exclusionBreak = function (block) { let w = Mv._origExBreak.call(this, block); try { if (S.isEstablished(block)) w += 1000 } catch {} return w }
    Mv.exclusionPlace = function (block) {
      let w = Mv._origExPlace.call(this, block)
      try { if (block.name === 'water' || (block.position && waterBelow(block.position))) w += 1000 } catch {}
      return w
    }
    // berry bushes are prickly (Walter 2026-11-05): never a step on the way, whichever Movements object a layer built
    // and keep a margin: walking along the edge of a bush row the bot's body grazes the thorns (53 bush hits by the farm gate, 03:30)
    // the shelter roof is no place to walk: three times tonight a path home ended up standing on it and the bot stalled there
    // (13:01, 14:48, 15:20 'cannot sleep: the bed is too far'). A heavy cost on the cells on top of it; the box is cached for a minute.
    if (!Mv._origExStep) Mv._origExStep = Mv.exclusionStep
    Mv.exclusionStep = function (block) {
      let w = Mv._origExStep.call(this, block)
      try {
        const p = block.position
        if (p) {
          if (berryAdj(p)) w += 6
          const r = bot._roofBox && bot._roofBox()
          if (r && p.y >= r.y && p.y <= r.y + 1 && p.x >= r.x0 && p.x <= r.x1 && p.z >= r.z0 && p.z <= r.z1) w += 60
        }
      } catch {}
      return w
    }
    if (!Mv._origGetBlock) Mv._origGetBlock = Mv.getBlock
    // the cells on top of the shelter roof are not a place to stand at all (a step cost was not enough: a timed-out search returns the
    // partial path whose end is nearest the bed, and that end was the roof, 03:26). bot._roofBox: x0..x1, z0..z1 and the standing y.
    // FS.movementsGetBlock: the stock getBlock exactly (every world value read live), minus the full Block rebuild (#771)
    Mv.getBlock = function (pos, dx, dy, dz) { let b = FS.movementsGetBlock(this, pos, dx, dy, dz, Mv._origGetBlock); if (b === undefined) b = Mv._origGetBlock.call(this, pos, dx, dy, dz)
      if (b && b.name === 'sweet_berry_bush') { b.safe = false; b.physical = false }
      // the box is asked only for an empty cell with a position (the only cells it can mark): same verdicts, a fraction of the calls
      try { if (b && b.position && b.boundingBox === 'empty') { const r = bot._roofBox && bot._roofBox(); if (r && b.position.y >= r.y && b.position.y <= r.y + 1 && b.position.x >= r.x0 && b.position.x <= r.x1 && b.position.z >= r.z0 && b.position.z <= r.z1) b.safe = false } } catch {}
      return b }
    // no entity in the collision index: 0 without the 'x,y,z' key the stock lookup builds for every neighbour cell (#771)
    if (!Mv._origNumEntitiesAt) Mv._origNumEntitiesAt = Mv.getNumEntitiesAt
    Mv.getNumEntitiesAt = function (pos, dx, dy, dz) { const n = FS.movementsNumEntitiesAt(this, pos, Mv._origNumEntitiesAt); return n === undefined ? Mv._origNumEntitiesAt.call(this, pos, dx, dy, dz) : n }
  } catch (e) { log('PLAN', 'exclusions not installed: ' + e.message) }

  // ---- loop breaker (Walter 2026-11-03: the goal is hillclimbing, not a no-cheats run): three deaths in one spot within 30 min, or 25 min with no
  // step succeeding, or stuck far below home with no pickaxe -> teleport home and reset the respawn point to the home bed. Logged, never silent. ----
  st.deathLog = (st.deathLog || []).filter(d => Date.now() - d[3] < 30 * 60000)
  // progress per in-game day (Walter: judge it by what it gets done, not by deaths alone): iron mined, ingots smelted, tunnels, deaths, and
  // armor worn at the day's end. One line per day in the log and st.dayStats (the last 30 days).
  G.dayCount = (k, n) => { try { const d = (bot.time && bot.time.day) || 0; if (!st.dayStat || st.dayStat.day !== d) dayRoll(d); st.dayStat[k] = (st.dayStat[k] || 0) + n } catch {} }
  const dayRoll = (d) => {
    if (st.dayStat && st.dayStat.day != null) {
      const armor = ['head', 'torso', 'legs', 'feet'].filter(sl => worn(sl)).map(sl => worn(sl).name.replace(/_(helmet|chestplate|leggings|boots)$/, '')).join('/') + (hasShield() ? '+shield' : '')
      // the commit(s) the code was at during that day (brain/runlog): a change shows as before and after on the same bot
      let commits; try { commits = bot._runInfo ? bot._runInfo.dayCommits(st.dayStat.day) : undefined } catch {}
      const done = { ...st.dayStat, armor: armor || 'none', ...(commits && commits.length ? { commits } : {}) }
      st.dayStats = (st.dayStats || []).concat([done]).slice(-30)
      note(`day ${done.day}: iron mined ${done.iron || 0}, ingots ${done.ingots || 0}, tunnels ${done.tunnels || 0}, deaths ${done.deaths || 0}, armor ${done.armor}${done.commits ? ', commit ' + done.commits.join('>') : ''}`)
    }
    st.dayStat = { day: d }; G.save()
  }
  { const dayTimer = setInterval(() => { try { const d = (bot.time && bot.time.day) || 0; if (!st.dayStat || st.dayStat.day !== d) dayRoll(d) } catch {} }, 30000)
    const prev = G.dispose; G.dispose = () => { clearInterval(dayTimer); if (prev) prev() } }
  const onDeathLoop = () => { try { G.dayCount('deaths', 1) } catch {} try { const p = bot.entity.position; st.deathLog = (st.deathLog || []).concat([[Math.floor(p.x), Math.floor(p.y), Math.floor(p.z), Date.now()]]).slice(-10); G.save() } catch {} }
  bot.on('death', onDeathLoop)
  let lastDone = G.done || 0, lastDoneAt = Date.now()
  // the watchdog's last rung (its own fixes exhausted: thrashing between steps while mobs keep preempting, 17:20-17:37 under home at night)
  // ends in the same reset as the loop breaker: back home on the surface, respawn point at the bed
  G.forceReset = (why) => {
    const h = home(); if (!h || Date.now() - (st.resetAt || 0) < 10 * 60000) return false
    // the assistant waiting at home between shifts is not stuck (the watchdog read its idle time as a stall)
    if ((G.role === 'assistant' || S.isNight()) && /^watchdog/.test(why) && S.dist(h) < 24) return false
    st.resetAt = Date.now(); st.resetLog = (st.resetLog || []).filter(t => Date.now() - t < 60 * 60000).concat([Date.now()]); st.mineBlocked = 3; G.save()
    const cmds = [`/tp ${bot.username} ${h.x - 1} ${h.y} ${h.z - 8}`, `/spawnpoint ${bot.username} ${h.x} ${h.y} ${h.z}`]
    log('PLAN', `loop breaker: ${why}; reset level 1: ${cmds.join(' ; ')}`)
    cmds.forEach((c, i) => setTimeout(() => api.say(c), i * 1300))
    return true
  }
  const loopTimer = setInterval(() => {
    try {
      // a reflex task that never ends holds everything: safety ran 29 minutes at y20 (19:30-19:58) with the bot standing still and the log silent
      try { const run = api.scheduler.status().running; if (run && /^(safety|wd-retreat)$/.test(run.name) && ((run.runningS > 180 && !S.hostilesNear(8).length) || run.runningS > 360)) { log('PLAN', `loop breaker: ${run.name} ran ${run.runningS}s, cancelled`); api.scheduler.cancel(run.name, 'stuck') } } catch {}
      if (!bot.entity || !st.home) return
      // logged in or respawned at world spawn, hundreds of blocks from home (Smeo444 on its first days): back home by the reset
      if (bot.entity.position.distanceTo(home()) > 400 && G.forceReset) G.forceReset('far from home (' + Math.round(bot.entity.position.distanceTo(home())) + ' blocks)')
      if ((G.done || 0) !== lastDone) { lastDone = G.done || 0; lastDoneAt = Date.now() }
      const p = bot.entity.position, h = home()
      const recent = (st.deathLog || []).filter(d => Date.now() - d[3] < 30 * 60000)
      const cluster = recent.length >= 3 && recent.every(d => Math.hypot(d[0] - recent[recent.length - 1][0], d[2] - recent[recent.length - 1][2]) < 20)
      const stalled = Date.now() - lastDoneAt > 25 * 60000
      // stranded: underground with no pickaxe and no wood to make one (no way to dig out), for 3+ minutes
      const boxed = p.y < h.y - 8 && !S.skyVisible() && tier('pickaxe') < 1 && S.logs() + S.planks() < 2
      st.boxedSince = boxed ? (st.boxedSince || Date.now()) : 0
      const stranded = boxed && Date.now() - st.boxedSince > 3 * 60000
      // resource deadlock: no pickaxe and no wood for 10 minutes (nothing else can start from there)
      const broke = tier('pickaxe') < 1 && S.logs() + S.planks() < 2
      st.brokeSince = broke ? (st.brokeSince || Date.now()) : 0
      const deadlock = broke && Date.now() - st.brokeSince > 10 * 60000
      if ((cluster || stalled || stranded || deadlock) && Date.now() - (st.resetAt || 0) > 10 * 60000) {
        st.resetAt = Date.now(); st.deathLog = []; lastDoneAt = Date.now(); st.brokeSince = 0
        st.resetLog = (st.resetLog || []).filter(t => Date.now() - t < 60 * 60000).concat([Date.now()])
        G.save()
        const why = cluster ? 'three deaths in one spot' : stalled ? 'no step succeeded for 25 min' : stranded ? 'stranded underground without a pickaxe' : 'no pickaxe and no wood for 10 min'
        // escalation ladder (Walter 2026-11-04: loops get reset with commands, the day must not be lost to a stall):
        //   1. teleport home + respawn point at the home bed
        //   2. the bed is gone: give a bed, put it back at home, respawn point there
        //   3. a second reset within the hour, or a resource deadlock: a basic kit, so the bot plays again instead of looping
        const cmds = [`/tp ${bot.username} ${h.x - 1} ${h.y} ${h.z - 8}`]
        const hb = S.block(h)
        const bedGone = hb && !/_bed$/.test(hb.name)
        if (bedGone) cmds.push(`/give ${bot.username} white_bed 1`)
        const kit = deadlock || st.resetLog.length >= 2
        if (kit) cmds.push(...['stone_pickaxe 2', 'stone_axe 1', 'stone_sword 1', 'bread 16', 'torch 32', 'oak_log 16'].map(x => `/give ${bot.username} ${x}`))
        cmds.push(`/spawnpoint ${bot.username} ${h.x} ${h.y} ${h.z}`)
        log('PLAN', `loop breaker: ${why}; reset level ${kit ? 3 : bedGone ? 2 : 1}: ${cmds.join(' ; ')}`)
        cmds.forEach((c, i) => setTimeout(() => api.say(c), i * 1300))
        if (bedGone) setTimeout(async () => { try { const fl = S.block(h.offset(0, -1, 0)); if (fl && S.solid(fl) && await S.placeAgainst(fl, v(0, 1, 0), 'white_bed')) log('PLAN', 'loop breaker: bed put back at home') } catch {} }, cmds.length * 1300 + 1500)
      }
    } catch {}
  }, 20000)
  { const prev = G.dispose; G.dispose = () => { clearInterval(loopTimer); try { bot.removeListener('death', onDeathLoop) } catch {} if (prev) prev() } }

  // ---- a shelter around the home bed (2026-11-05: Walter's house there is gone, and the bot kept dying at its own spawn point at night:
  // skeleton arrows from the dark (11:28), a zombie camping the bed). Walls two high around the bed with one block of room on each side,
  // a roof, a doorway where the ground outside is walkable (chosen once and kept clear), and a torch inside. Built by day; missing blocks
  // are put back on later passes, up to three passes without progress. The hillclimber only: the assistant's bed belongs to Walter's base.
  // Blocks inside the box around the home bed already count as established (isEstablished, homeBox), so neither the bot nor the pathfinder
  // takes them down. Chests are never built over (a block on top seals a chest). ----
  const CONTAINER = /chest|barrel|shulker|furnace|smoker/
  // into the shelter the one way that works: to the cell outside the door, then through it to the floor beside the bed. The walk to the door
  // may escalate only from far away (a cave); near the shelter nothing digs or pillars: from 3-4 blocks out the escalating go-to stacked
  // blocks up the outside wall and left the bot on the roof (14:48, 15:20, 21:29 'cannot sleep: the bed is too far')
  G.enterShelter = async () => {
    const h = home(); if (!h || !st.shelterDoor) return { ok: false, err: 'no shelter' }
    // the doorway whose outside cell is nearest
    const ds = [st.shelterDoor, st.shelterDoor2].filter(Boolean).map(q => v(...q)), outs = ds.map(d => d.offset(Math.sign(d.x - h.x), 0, Math.sign(d.z - h.z)))
    const out = outs.sort((a, b) => S.dist(a) - S.dist(b))[0]
    if (S.dist(h) > 2.2) {
      const g = new goals.GoalNear(out.x, out.y, out.z, 1), far = S.dist(h) > 12
      const w = await S.goto(g, { dig: false, ms: 90000, escalate: far })
      // stuck in a hole or on a ledge more than 6 out: then dig or bridge after all (still never right at the walls)
      if (!w.ok && !far && S.dist(h) > 6) await S.goto(g, { dig: false, ms: 90000, escalate: true })
    }
    let r = await S.goto(new goals.GoalNear(h.x, h.y, h.z, 1.5), { dig: false, ms: 30000, escalate: false })
    if (!r.ok) r = await S.goto(new goals.GoalNear(h.x, h.y, h.z, 2), { dig: false, ms: 60000, escalate: false })
    return r
  }
  // the cells above the shelter roof (the roof is at floor + 2), cached: the pathfinder asks for every step it weighs
  var _roof = { at: 0, box: null }
  function roofBox() {
    if (G.role === 'assistant' || !st.shelterDoor) return null
    if (Date.now() - _roof.at > 60000) { _roof.at = Date.now(); const pl = shelterPlan(); _roof.box = pl ? { x0: pl.box.x0 - 1, x1: pl.box.x1 + 1, z0: pl.box.z0 - 1, z1: pl.box.z1 + 1, y: pl.box.y + 3 } : null }
    return _roof.box }
  bot._roofBox = roofBox        // the Movements patch (installed once per process) calls the current plan's version
  function shelterPlan() {
    const h = home(); if (!h) return null
    const cells = [h, ...[[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => h.offset(dx, 0, dz))].filter(p => { const b = S.block(p); return b && /_bed$/.test(b.name) })
    if (!cells.length) return null
    const x0 = Math.min(...cells.map(p => p.x)) - 1, x1 = Math.max(...cells.map(p => p.x)) + 1, z0 = Math.min(...cells.map(p => p.z)) - 1, z1 = Math.max(...cells.map(p => p.z)) + 1, y = h.y
    const midZ = Math.round((z0 + z1) / 2), midX = Math.round((x0 + x1) / 2)
    // the doorway: kept once chosen; else the middle of a side whose outside cell is walkable ground with room to stand. None: no shelter.
    const passable = (d) => { const out = d.offset(Math.sign(d.x - midX), 0, Math.sign(d.z - midZ)); const g = S.block(out.offset(0, -1, 0)), a = S.block(out), b = S.block(out.offset(0, 1, 0)); return g && g.boundingBox === 'block' && a && a.boundingBox === 'empty' && b && b.boundingBox === 'empty' }
    const kept = st.shelterDoor && v(...st.shelterDoor)
    const door = kept && (kept.x === x0 - 1 || kept.x === x1 + 1 || kept.z === z0 - 1 || kept.z === z1 + 1) ? kept
      : [v(x1 + 1, y, midZ), v(x0 - 1, y, midZ), v(midX, y, z1 + 1), v(midX, y, z0 - 1)].find(passable)
    if (!door) return null
    if (!kept || !kept.equals(door)) { st.shelterDoor = [door.x, door.y, door.z]; G.save() }
    // a second doorway on another walkable side: four times a walk home ended against the north wall (189,71,-289) with the only door on the
    // east side out of reach of a slow path search, and the bot slept outside or not at all (22:31, 00:42)
    const sides = [v(x1 + 1, y, midZ), v(x0 - 1, y, midZ), v(midX, y, z1 + 1), v(midX, y, z0 - 1)]
    const kept2 = st.shelterDoor2 && v(...st.shelterDoor2)
    const door2 = kept2 && sides.some(d => d.equals(kept2)) && !kept2.equals(door) ? kept2 : sides.filter(d => !d.equals(door) && d.x !== door.x && d.z !== door.z).find(passable) || sides.find(d => !d.equals(door) && passable(d))
    if (door2 && (!kept2 || !kept2.equals(door2))) { st.shelterDoor2 = [door2.x, door2.y, door2.z]; G.save() }
    const haveDoor = S.items().some(i => /_door$/.test(i.name)) || S.planks() + S.logs() * 4 >= 6
    const doors = [door].concat(door2 && (haveDoor || /door/.test((S.block(door2) || {}).name || '')) ? [door2] : [])
    const sealsChest = (p) => { const b = S.block(p), below = S.block(p.offset(0, -1, 0)); return (b && CONTAINER.test(b.name)) || (below && CONTAINER.test(below.name)) }
    const walls = [], roof = []
    for (let x = x0 - 1; x <= x1 + 1; x++) for (let z = z0 - 1; z <= z1 + 1; z++) {
      const edge = x === x0 - 1 || x === x1 + 1 || z === z0 - 1 || z === z1 + 1
      // corner columns close nothing (no mob gets through a diagonal between two wall blocks) and one at 187,71,-295 could not be
      // placed from inside (the only neighbour face points outward), so the step came back for it every ten minutes
      const corner = (x === x0 - 1 || x === x1 + 1) && (z === z0 - 1 || z === z1 + 1)
      // corners back in (arrows and line of sight pass a missing corner: OzoGo444 was shot at its bed through one, 23:34); a corner that
      // will not take a block is dropped from the plan after three tries (st.shelterSkip), so it cannot hold the step forever
      if (edge && !doors.some(d => x === d.x && z === d.z) && !(corner && (st.shelterSkip || []).includes(x + ',' + z))) { walls.push(v(x, y, z)); walls.push(v(x, y + 1, z)) }
      roof.push(v(x, y + 2, z))
    }
    // the floor too: inside, under the doorway, under the cell in front of it and the two cells beside that one. Holes there (taken out
    // as 'scaffold' by tidy) left the doorway reachable only by a jump and the bot stood outside the wall at night (22:31)
    const outOf = (d) => d.offset(Math.sign(d.x - midX), 0, Math.sign(d.z - midZ)), out = outOf(door)
    st._shelterBox = { x0, x1, z0, z1, y }
    const floor = []
    for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) if (!cells.some(c => c.x === x && c.z === z)) floor.push(v(x, y - 1, z))
    // and the ground under the walls: a hole under a wall cell left only a chest to place against (a click opens it), 188,71,-290 at 00:54
    // (only where the wall block itself is missing: a wall over a drop stands fine without it, and the cell below may be out of reach)
    for (const w of walls) if (w.y === y && !sealsChest(w)) { const wb = S.block(w); if (wb && (S.isAir(wb) || wb.boundingBox === 'empty')) floor.push(w.offset(0, -1, 0)) }
    for (const d of doors) { const o = outOf(d), across = o.x === d.x ? [[1, 0], [-1, 0]] : [[0, 1], [0, -1]]; floor.push(d.offset(0, -1, 0), o.offset(0, -1, 0), ...across.map(([a, b]) => o.offset(a, -1, b))) }
    return { walls: walls.filter(p => !sealsChest(p)), roof: roof.filter(p => !sealsChest(p)), floor, door, doors, outs: doors.map(outOf), out, inside: v(midX, y, midZ), box: { x0, x1, z0, z1, y } }
  }
  // inside the shelter (walls and roof included) and the way out: used by S.goto so nothing digs through the walls from inside
  S.inShelter = (p) => { const b = st._shelterBox; if (!b || G.role === 'assistant' || !st.shelterDoor) return false
    return p.x >= b.x0 - 1 && p.x < b.x1 + 2 && p.z >= b.z0 - 1 && p.z < b.z1 + 2 && p.y >= b.y - 1 && p.y < b.y + 3 }
  S.shelterOut = () => { const h = home(); if (!h) return null
    const outs = [st.shelterDoor, st.shelterDoor2].filter(Boolean).map(q => v(...q)).filter(d => /door/.test((S.block(d) || {}).name || '')).map(d => d.offset(Math.sign(d.x - h.x), 0, Math.sign(d.z - h.z)))
    return outs.sort((a, b) => S.dist(a) - S.dist(b))[0] || null }
  // the shelter's floor, its doorway and the cell in front of it stay free: nothing is set down there (tables, furnaces, chests)
  S.keepClear = (c) => { const pl = st.shelterDoor && home() && G.role !== 'assistant' ? shelterPlan() : null; if (!pl) return false
    const b = pl.box
    if (c.y < b.y - 1 || c.y > b.y + 1) return false
    return (c.x >= b.x0 && c.x <= b.x1 && c.z >= b.z0 && c.z <= b.z1) || pl.doors.concat(pl.outs).some(q => c.x === q.x && c.z === q.z) }
  const missingShelter = (pl) => pl.walls.concat(pl.roof, pl.floor || []).filter(p => { const b = S.block(p); return b && (S.isAir(b) || b.boundingBox === 'empty') && !/torch|_bed|door/.test(b.name) })
  bot._shelterMissing = () => { const pl = shelterPlan(); return pl ? missingShelter(pl).map(p => [p.x, p.y, p.z]) : null }   // for the live pilot
  const shelterTorch = (pl) => findBlocks({ matching: ids(/^(torch|wall_torch)$/), point: pl.inside, maxDistance: 3, count: 3 }).some(p => p.x >= pl.box.x0 && p.x <= pl.box.x1 && p.z >= pl.box.z0 && p.z <= pl.box.z1)
  const doorIn = (pl) => (pl.doors || [pl.door]).every(d => /door/.test((S.block(d) || {}).name || ''))
  // (the door counts when need() wants one: a door in the bag, or planks for one; a door that cannot be made must count for the stuck pause too)
  const shelterTodo = (pl) => missingShelter(pl).length + (!shelterTorch(pl) && cnt('torch') > 0 ? 1 : 0) + (!doorIn(pl) && (S.items().some(i => /_door$/.test(i.name)) || S.planks() + S.logs() * 4 >= 6) ? 1 : 0)
  steps.push({ id: 'shelter', budget: 240000, cool: 600000, need: () => {
      if (G.role === 'assistant' || S.isNight() || !home() || Date.now() < (st.shelterPauseUntil || 0)) return false
      if (Date.now() - (st._shelterAt || 0) < 120000) return !!st._shelterNeed
      st._shelterAt = Date.now(); const pl = shelterPlan()
      st._shelterNeed = !!pl && (missingShelter(pl).length > 0 || (!shelterTorch(pl) && cnt('torch') > 0) || (!doorIn(pl) && (S.items().some(i => /_door$/.test(i.name)) || S.planks() + S.logs() * 4 >= 6)))
      return st._shelterNeed }, run: async () => {
    const pl = shelterPlan(); if (!pl) { note('shelter: no walkable side for a doorway, not building'); st.shelterPauseUntil = Date.now() + 3600000; return false }
    const FILL = /^(cobblestone|cobbled_deepslate|stone|andesite|diorite|granite|dirt|tuff)$/
    const filler = () => (S.items().find(i => cobbleRe.test(i.name)) || S.items().find(i => FILL.test(i.name)) || {}).name
    const have = () => S.items().filter(i => FILL.test(i.name)).reduce((n, i) => n + i.count, 0)
    // building stone from the bot's own chests only: the ones it placed itself (the house rules allow only crop food from shared chests)
    if (!S.inProjectField?.() && have() < 48) {
      const own = (st.placed || []).filter(q => q[3] === 'chest').map(q => v(q[0], q[1], q[2])).filter(p => p.distanceTo(home()) < 16 && /chest/.test((S.block(p) || {}).name || ''))
      for (const cp of own) {
        if (S.eye().distanceTo(cp.offset(0.5, 0.5, 0.5)) > 4.2) await S.goto(new goals.GoalNear(cp.x, cp.y, cp.z, 2), { dig: false, ms: 30000 })
        let c; S.closeWindows(); try { c = await bot.openContainer(S.block(cp)) } catch { continue }
        try { for (const it of c.containerItems().filter(i => FILL.test(i.name))) { await c.withdraw(it.type, null, Math.min(it.count, 64)); if (have() >= 80) break } } catch {} finally { try { c.close() } catch {} }
        if (have() >= 80) break
      }
    }
    const before = shelterTodo(pl)
    let placed = 0
    // three standing spots inside, so every wall and roof block is within reach of one of them
    // (free interior cells only, never a bed cell, and never by the escalating go-to: at 11:49 it pillared inside the box and the breath
    // reflex then broke the roof out over the bot's head)
    const standable = (c) => { const a = S.block(c), b = S.block(c.offset(0, 1, 0)), g = S.block(c.offset(0, -1, 0)); return a && b && g && a.boundingBox === 'empty' && b.boundingBox === 'empty' && g.boundingBox === 'block' && !/_bed$/.test(g.name) }
    const free = []; for (let x = pl.box.x0; x <= pl.box.x1; x++) for (let z = pl.box.z0; z <= pl.box.z1; z++) { const c = v(x, pl.box.y, z); if (standable(c)) free.push(c) }
    const corner = (x, z) => free.slice().sort((a, b) => (Math.abs(a.x - x) + Math.abs(a.z - z)) - (Math.abs(b.x - x) + Math.abs(b.z - z)))[0]
    const spots = [corner(pl.inside.x, pl.inside.z), corner(pl.box.x1, pl.box.z0), corner(pl.box.x0, pl.box.z1)].filter((c, i, a) => c && a.findIndex(d => d && d.equals(c)) === i)
    if (filler()) for (const s of spots) {
      await S.goto(new goals.GoalNear(s.x, s.y, s.z, 0), { dig: false, ms: 30000, escalate: false })
      for (let pass = 0; pass < 2; pass++) for (const p of missingShelter(pl).sort((a, b) => a.y - b.y)) {
        const it = filler(); if (!it) break
        if (S.eye().distanceTo(p.offset(0.5, 0.5, 0.5)) > 4.4) continue
        // something solid to place against: below first, then the sides, then above
        const ref = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]].map(([dx, dy, dz]) => [S.block(p.offset(dx, dy, dz)), v(-dx, -dy, -dz)]).find(([b]) => b && b.boundingBox === 'block' && !CONTAINER.test(b.name) && !/door|_bed$|crafting_table/.test(b.name))
        if (ref && await S.placeAgainst(ref[0], ref[1], it)) placed++
        else if (pl.box && (p.x === pl.box.x0 - 1 || p.x === pl.box.x1 + 1) && (p.z === pl.box.z0 - 1 || p.z === pl.box.z1 + 1)) { const k = p.x + ',' + p.z; st.shelterTries = st.shelterTries || {}; st.shelterTries[k] = (st.shelterTries[k] || 0) + 1; if (st.shelterTries[k] >= 3) { st.shelterSkip = (st.shelterSkip || []).concat([k]) } }
      }
    }
    // a torch inside, so nothing spawns next to the bed
    if (!shelterTorch(pl) && cnt('torch')) {
      for (const c of [pl.inside, ...[[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => pl.inside.offset(dx, 0, dz))]) {
        const b = S.block(c), g = S.block(c.offset(0, -1, 0)); if (!b || !S.isAir(b) || !g || g.boundingBox !== 'block') continue
        if (S.dist(c) > 4) await S.goto(new goals.GoalNear(c.x, c.y, c.z, 2), { dig: false, ms: 15000, escalate: false })
        if (await S.placeAgainst(g, v(0, 1, 0), 'torch')) { placed++; break }
      }
    }
    // a door in every doorway (each stays open otherwise)
    for (const dr of pl.doors || [pl.door]) {
      let db = S.block(dr), da = S.block(dr.offset(0, 1, 0))
      if (!db || /door/.test(db.name)) continue
      if (!S.items().some(i => /_door$/.test(i.name)) && S.planks() + S.logs() * 4 >= 6) await S.craft('oak_door', 1).catch(() => false)
      const dItem = S.items().find(i => /_door$/.test(i.name))
      // a doorway that is still walled up (the second one, cut into its own wall): take the two wall blocks out first, with the door in the bag
      if (dItem && [db, da].some(b => b && b.boundingBox === 'block' && FILL.test(b.name))) {
        await S.goto(new goals.GoalNear(dr.x, dr.y, dr.z, 2), { dig: false, ms: 20000, escalate: false })
        for (const b of [da, db]) if (b && b.boundingBox === 'block' && FILL.test(b.name)) { try { await S.digBlock(b, { force: true }) } catch {} }
        db = S.block(dr); da = S.block(dr.offset(0, 1, 0))
      }
      const floor = S.block(dr.offset(0, -1, 0))
      if (dItem && floor && floor.boundingBox === 'block' && S.isAir(db) && da && S.isAir(da)) {
        await S.goto(new goals.GoalNear(dr.x, dr.y, dr.z, 2), { dig: false, ms: 20000, escalate: false })
        if (await S.placeAgainst(floor, v(0, 1, 0), dItem.name)) placed++
      }
    }
    const left = missingShelter(pl).length, todo = shelterTodo(pl)
    // what cannot be done (a cell with nothing to place against, a torch or door that will not go down) must not hold the step ahead of
    // iron for ever: three passes without progress pause it for an hour
    if (todo > 0 && todo >= before) { st.shelterStuck = (st.shelterStuck || 0) + 1; if (st.shelterStuck >= 3) { st.shelterPauseUntil = Date.now() + 3600000; st.shelterStuck = 0 } } else st.shelterStuck = 0
    note(`shelter: ${placed} placed, ${left} wall/roof blocks still missing, door ${doorIn(pl) ? 'in' : 'open'}, torch ${shelterTorch(pl) ? 'in' : 'missing'}`)
    st._shelterAt = 0
    // a finished shelter is a success even when this pass placed nothing: every wall, roof and floor cell is in and the torch is in (or none is
    // carried). A door that cannot go in does not fail it (work order step-shelter: the failure cooled the step down and the bot went off to
    // light-home and iron); the stuck rule above still pauses a step that finds the same thing three passes running
    const finished = left === 0 && (shelterTorch(pl) || !cnt('torch'))
    return placed > 0 || finished } })

  // ---- the home bed is a fixed point (Walter 2026-11-04: if the base blows up, use commands to put a bed back and reset the spawn). When the
  // bed block at home is gone, a bed is given if none is carried, set down at the same spot and the respawn point is set there again. ----
  steps.splice(Math.max(0, steps.findIndex(s => s.id === 'eat') + 1), 0, { id: 'rebed', budget: 90000, cool: 30000, need: () => {
    if (!st.home || Array.isArray(st.moveHome)) return false; const hb = S.block(v(...st.home)); return !!hb && !/_bed$/.test(hb.name) && bot.health > 6 }, run: async () => {   // (not while moving house: the bed is on its way)
    const h = v(...st.home)
    // In the field only replace a carried bed on clear ground, on foot.
    const field = S.inProjectField?.()
    if (field && !S.items().some(i => /_bed$/.test(i.name))) return false
    if (!S.items().some(i => /_bed$/.test(i.name)) && Date.now() - (st.bedGivenAt || 0) > 120000) { st.bedGivenAt = Date.now(); api.say(`/give ${bot.username} white_bed 1`); await new Promise(r => setTimeout(r, 2500)) }
    if (!S.items().some(i => /_bed$/.test(i.name))) return false
    // far away (respawned at world spawn without a bed): teleport, the walk would eat the whole step
    const r = S.dist(h) > 48 ? { ok: false } : await S.goto(new goals.GoalNear(h.x, h.y, h.z, 2), { dig: false, ms: 40000, maxMs: 60000 })
    if (field && (!r.ok || !S.block(h) || !S.isAir(S.block(h)))) return false
    if (!r.ok) { api.say(`/tp ${bot.username} ${h.x} ${h.y} ${h.z - 2}`); await new Promise(r => setTimeout(r, 2500)) }
    const hb = S.block(h); if (hb && !S.isAir(hb) && !/_bed$/.test(hb.name)) await S.mine(hb, { dig: false })
    let fl = S.block(h.offset(0, -1, 0))
    if (fl && !S.solid(fl)) { const below = S.block(h.offset(0, -2, 0)); if (below && S.solid(below)) await S.placeAgainst(below, v(0, 1, 0), (S.items().find(i => cobbleRe.test(i.name)) || {}).name); fl = S.block(h.offset(0, -1, 0)) }
    const bedItem = S.items().find(i => /_bed$/.test(i.name))
    const ok = !!(fl && S.solid(fl) && bedItem && await S.placeAgainst(fl, v(0, 1, 0), bedItem.name))
    if (ok) {
      // the bed may extend the other way: home is whichever bed cell is now at or next to the spot
      const cell = [h, ...[[1, 0], [-1, 0], [0, 1], [0, -1]].map(([x, z]) => h.offset(x, 0, z))].find(p => { const b = S.block(p); return b && /_bed$/.test(b.name) })
      if (cell) { st.home = [cell.x, cell.y, cell.z]; G.save() }
      if (!field) api.say(`/spawnpoint ${bot.username} ${st.home[0]} ${st.home[1]} ${st.home[2]}`)
      st.rebeds = (st.rebeds || 0) + 1
    }
    note(`rebed: home bed was gone, ${ok ? 'put a bed back at ' + st.home.join(',') + ' and reset the respawn point' : 'could not place the bed yet'}`)
    return ok } })

  // ---- cover from archers: pillager crossbows and skeleton arrows killed the bot twice by the house in one minute (02:18/02:19). Without a shield the answer
  // is walls: get inside home and stay out of their line of sight until they wander off, then carry on. ----
  // ---- moving house: st.moveHome = [x, y, z] (set by the driver or a plan) is where the bed goes next. By full daylight the bot takes
  // its own bed down (survival-legit: the bed item drops), carries it there, sets it down, and that cell is home from then on. The
  // shelter, the lit grid, the chests and the stash follow home on their own. (2026-11-07: home was on a wet island and every mining
  // trip was a 100-block walk through a skeleton forest; the move puts the bed by the dry upland shaft.) ----
  steps.splice(Math.max(0, steps.findIndex(s => s.id === 'eat') + 1), 0, { id: 'move-home', budget: 300000, cool: 60000, need: () => {
    if (!Array.isArray(st.moveHome) || !st.home || bot.isSleeping) return false
    const t = (bot.time && bot.time.timeOfDay) || 0
    return t >= 1500 && t < 9000 && bot.health > 12 }, run: async () => {
    const to = v(...st.moveHome), old = v(...st.home)
    if (!S.items().some(i => /_bed$/.test(i.name))) {
      // up out of a mine first, then to the old bed
      if (!S.skyVisible() && bot.entity.position.y < old.y - 6 && M.goSurface) await M.goSurface()
      await S.goto(new goals.GoalNear(old.x, old.y, old.z, 2), { dig: false, ms: 150000 })
      const ob = S.block(old)
      if (ob && /_bed$/.test(ob.name)) { await S.digBlock(ob, { force: true }).catch(() => false); await S.wait(500); await S.pickup(4, 4000) }
      if (!S.items().some(i => /_bed$/.test(i.name))) { note('move-home: could not take the bed at ' + old); return false }
    }
    await S.goto(new goals.GoalNear(to.x, to.y, to.z, 1), { dig: false, ms: 200000 })
    if (S.dist(to) > 4) { note('move-home: carrying the bed, not at ' + to + ' yet (' + S.flo(bot.entity.position) + ')'); return false }
    const fl = S.block(to.offset(0, -1, 0)), bedItem = S.items().find(i => /_bed$/.test(i.name))
    if (S.flo(bot.entity.position).equals(to)) { const side = [[2, 0], [-2, 0], [0, 2], [0, -2]].map(([x, z]) => to.offset(x, 0, z)).find(q => { const a = S.block(q), g = S.block(q.offset(0, -1, 0)); return a && S.isAir(a) && g && S.solid(g) }); if (side) await S.goto(new goals.GoalBlock(side.x, side.y, side.z), { dig: false, ms: 8000, escalate: false }) }
    const ok = !!(fl && S.solid(fl) && bedItem && await S.placeAgainst(fl, v(0, 1, 0), bedItem.name))
    const cell = ok ? [to, ...[[1, 0], [-1, 0], [0, 1], [0, -1]].map(([x, z]) => to.offset(x, 0, z))].find(q => { const b = S.block(q); return b && /_bed$/.test(b.name) }) : null
    if (!cell) { note('move-home: could not set the bed down at ' + to); return false }
    st.oldHomes = (st.oldHomes || []).concat([st.home]).slice(-5)
    st.home = [cell.x, cell.y, cell.z]; st.moveHome = null
    // what belonged to the old house is recomputed around the new one
    st.shelterDoor = null; st._shelterBox = null; st.shelterSkip = {}; st.lightAt = 0; st.restockAt = 0; st.tables = []
    G.save()
    api.say(`/spawnpoint ${bot.username} ${cell.x} ${cell.y} ${cell.z}`)
    note('move-home: home moved to ' + cell + ' (old bed ' + old + ')')
    return true } })

  steps.push({ id: 'take-cover', budget: 120000, need: () => { const h = home(); if (!h || S.dist(h) > 40) return false; const hasShield = worn('off-hand') && worn('off-hand').name === 'shield'; return !hasShield && S.hostilesNear(28).some(e => /^(pillager|skeleton|stray|vindicator|evoker|witch|phantom)$/.test(e.name) && S.canSee(e)) }, cool: 15000, run: async () => {
    const h = home()
    await S.goto(new goals.GoalNear(h.x, h.y, h.z, 1), { dig: false, ms: 30000 })
    const t0 = Date.now()
    while (Date.now() - t0 < 90000 && S.hostilesNear(28).some(e => /^(pillager|skeleton|stray|vindicator|evoker|witch|phantom)$/.test(e.name) && S.canSee(e))) await S.wait(2000)
    note('take-cover: sheltered at home ' + Math.round((Date.now() - t0) / 1000) + 's from archers and phantoms'); return true } })

  // ---- scaffolding is incidental, not established (Walter's screenshots: cobble pillars, holes and stray blocks around the house) ----
  // every block the bot places (its own placing, the pathfinder's scaffolding, nav pillars) is remembered; plain scaffold blocks that are
  // still there after 10 minutes, on the surface and outside the home/farm, are taken down again, top first.
  // filled from mineflayer's 'blockPlaced' event: a wrapper on bot.placeBlock missed every caller of _placeBlockWithOptions (the forced-look
  // placing, bug hunt 2026-11-10 #2). Recorded as the item name (wall_torch -> torch) as the readers expect.
  {
    if (bot._stPlacedListener) bot.removeListener('blockPlaced', bot._stPlacedListener)
    bot._stPlacedListener = (oldB, newB) => {
      try {
        if (!newB || !newB.position) return
        const p = newB.position, sx = bot._ap && bot._ap.G && bot._ap.G.state; if (!sx) return
        const name = newB.name.replace(/^wall_torch$/, 'torch').replace(/^(\w+)_wall_(sign|banner)$/, '$1_$2')
        sx.placed = (sx.placed || []).concat([[p.x, p.y, p.z, name, Date.now()]]).slice(-600)
      } catch {}
    }
    bot.on('blockPlaced', bot._stPlacedListener)
  }
  const SCAFFOLD = /^(cobblestone|cobbled_deepslate|dirt|andesite|diorite|granite|tuff|netherrack|stone)$/
  let _tidy = { at: 0, list: [] }
  const tidyList = () => { if (Date.now() - _tidy.at < 10000) return _tidy.list; _tidy = { at: Date.now(), list: tidyList0() }; return _tidy.list }
  // What brain/leftovers found standing (the provenance ledger says a bot of ours placed it as scaffolding): cells of clusters, whether the cluster is a pillar or tower
  const leftScaffold = () => { try { return (bot._leftovers && bot._leftovers.scaffold()) || [] } catch { return [] } }
  const leftTrees = () => { try { return (bot._leftovers && bot._leftovers.trees()) || [] } catch { return [] } }
  const tidyList0 = () => {
    const hb = homeBox(), now = Date.now(), placedKeys = new Set((st.placed || []).map(q => q[0] + ',' + q[1] + ',' + q[2]))
    const kk = (p) => p.x + ',' + p.y + ',' + p.z
    // pillars and towers the detector found: proven ours by the ledger, so the home-box rule (which protects the house shell) does not apply to them
    const ledgerKeys = new Set(), pillarKeys = new Set()
    for (const c of leftScaffold()) for (const q of c.cells || []) { const k = q.join(','); ledgerKeys.add(k); if (c.kind !== 'stray') pillarKeys.add(k) }
    const pool = new Map()
    for (const q of st.placed || []) if (now - q[4] > 10 * 60000 && SCAFFOLD.test(q[3])) pool.set(q[0] + ',' + q[1] + ',' + q[2], v(q[0], q[1], q[2]))
    for (const k of ledgerKeys) if (!pool.has(k)) { const [x, y, z] = k.split(',').map(Number); pool.set(k, v(x, y, z)) }
    const eligible = [...pool.values()].filter(p => {
      const b = S.block(p); if (!b || !(SCAFFOLD.test(b.name) || (ledgerKeys.has(kk(p)) && /^(grass_block|podzol|mycelium)$/.test(b.name)))) return false      // placed dirt grows grass under the sky
      if ((inBox(p, hb) && !ledgerKeys.has(kk(p))) || nearList(p, st.farm, 1) || nearList(p, st.grove, 1)) return false
      // near home only: scaffold left out on the routes to the far mine sent it 90 blocks out among the skeletons, and it died there
      // (186-204,66-69,-379..-390, 15:59 and 16:05)
      { const h1 = home(); if (h1 && Math.hypot(p.x - h1.x, p.z - h1.z) > (ledgerKeys.has(kk(p)) ? 64 : 40)) return false }
      // nothing in or around the shelter (walls, roof, floor, the ground at the door): it took the floor out by the door (22:31)
      // ...but only the shelter's own cells: pillars the escalating go-to left against its walls and on its roof are scaffold like any other
      // (a 4-high column at 192,-293 and blocks on the roof let the walk home end up on the roof, 03:26)
      { const sb = st._shelterBox; if (sb && p.x >= sb.x0 - 3 && p.x <= sb.x1 + 3 && p.z >= sb.z0 - 3 && p.z <= sb.z1 + 3 && p.y >= sb.y - 2 && p.y <= sb.y + 3) {
          const pl = shelterPlan(); if (!pl || pl.walls.concat(pl.roof, pl.floor || []).some(q => q.equals(p))) return false } }
      // surface scaffold only: blocks under ground are tunnel plugs, cave walls and pillars that keep the mine closed. Tidy walked down into
      // the cave under home to take them apart and the bot died there at 20:43 (fell in, two zombies)
      // (exposure, not height: valleys and the island shore sit below the bed and their pillars must still go; a block with solid
      // rock within 8 above it is under ground; its own placed blocks stacked above do not count as cover, natural stone does)
      { const h0 = home(); if (h0 && p.y < h0.y - 12) return false }       // deep backstop: a tall cavern's floor can have open air 8 up
      for (let dy = 1; dy <= 8; dy++) { const q = p.offset(0, dy, 0), a = S.block(q); if (!a) break; if (a.boundingBox === 'block' && !placedKeys.has(kk(q)) && !ledgerKeys.has(kk(q)) && !/_leaves$|_log$/.test(a.name)) return false }
      if (st.mine && st.mine.entry && Math.abs(p.x - st.mine.entry[0]) <= 3 && Math.abs(p.z - st.mine.entry[2]) <= 3) return false
      const below = S.block(p.offset(0, -1, 0))
      if (below && below.name === 'water') return false                         // sea paths: taking them apart from on top of them means swimming
      return true
    })
    // A column comes down top first, so a block qualifies when what sits on it is passable (air, a torch, a plant) or is itself on the list. The old rule (nothing at all on
    // top) took one block off each pillar per pass and the rest stayed for good (Walter's screenshot, 2026-11-11).
    // (leaves and logs above do not hold a block up, as the cover check above counts them: a block under a canopy was never listed and stood for good)
    const out = require('../leftovers/lib').topFirst(eligible, (x, y, z) => { const a = S.block(v(x, y, z)); return !a || a.boundingBox !== 'block' || /_leaves$|_log$/.test(a.name) })
    // a column whose top was walked to and not taken down goes to the back of the list: the walk to a block out of reach uses the step's budget, and
    // the reachable blocks behind it never got a turn (the same tops came first on every visit, 2026-11-11). Whole columns move, so top first still holds.
    const back = new Set(out.filter(p => st.tidyStuck && st.tidyStuck[kk(p)]).map(p => p.x + ',' + p.z))
    return out.filter(p => !back.has(p.x + ',' + p.z)).concat(out.filter(p => back.has(p.x + ',' + p.z)))
  }
  tidyList.force = (p) => { for (const c of leftScaffold()) if ((c.cells || []).some(q => q[0] === p.x && q[1] === p.y && q[2] === p.z)) return true; return false }      // ledger-proven: ours, filler, placed by a bot (never anything a player placed)
  // over-lighting: the top-down map showed 240 torches in a tight grid around home. A torch the bot placed with another one within 3 blocks goes.
  // replaced by the light-home grid pruning (it keeps grid torches and checks the light before taking one down)
  const extraTorches = () => []
  const crowdedTorches = () => (st.placed || []).filter(q => q[3] === 'torch').map(q => v(q[0], q[1], q[2])).filter(p => { const b = S.block(p); if (!b || !/torch/.test(b.name)) return false; return findBlocks({ matching: ids(/^(torch|wall_torch)$/), maxDistance: 3, count: 4, point: p }).some(o => !o.equals(p)) })
  // ---- its own danger map instead of hand-written rules: every time a mob hurts it (and every death) the place is written down
  // (st.hurtLog). A 12x12 cell with 3+ mob hits or a death in the last two days is a hotspot. By day the light-home pass runs centred on each
  // hotspot near home and on a far mine's entry, so the dark ground the mobs come from gets lit. (2026-11-07: 28 skeleton arrows and
  // five deaths in the forest on the way to the far mine, each answered with one more narrow rule.) ----
  const onHurtMap = (e) => { try { if (e !== bot.entity) return
    const p = bot.entity.position, mob = Object.values(bot.entities).some(m => m && m !== bot.entity && m.position && /^(zombie|husk|drowned|skeleton|stray|spider|cave_spider|creeper|witch|pillager|vindicator|zombie_villager|phantom|bogged|slime|enderman)$/.test(m.name || '') && m.position.distanceTo(p) < 20)
    if (!mob) return
    st.hurtLog = (st.hurtLog || []).filter(h => Date.now() - h[3] < 2 * 86400000).concat([[Math.floor(p.x), Math.floor(p.y), Math.floor(p.z), Date.now()]]).slice(-300) } catch {} }
  bot.on('entityHurt', onHurtMap)
  { const prev = G.dispose; G.dispose = () => { try { bot.removeListener('entityHurt', onHurtMap) } catch {} if (prev) prev() } }
  const hotspots = () => {
    const now = Date.now(), cells = new Map()
    const add = (x, y, z, w) => { const k = Math.floor(x / 12) + ',' + Math.floor(z / 12); const c = cells.get(k) || { x: 0, y: 0, z: 0, n: 0, w: 0 }; c.x += x; c.y += y; c.z += z; c.n++; c.w += w; cells.set(k, c) }
    for (const h of st.hurtLog || []) if (now - h[3] < 2 * 86400000) add(h[0], h[1], h[2], 1)
    for (const d of st.deathLog || []) if (now - d[3] < 2 * 86400000) add(d[0], d[1], d[2], 3)
    const h0 = home()
    return [...cells.values()].filter(c => c.w >= 3).map(c => [Math.round(c.x / c.n), Math.round(c.y / c.n), Math.round(c.z / c.n), c.w])
      .filter(c => !h0 || (Math.hypot(c[0] - h0.x, c[2] - h0.z) < 96 && Math.hypot(c[0] - h0.x, c[2] - h0.z) > 20 && c[1] > h0.y - 12))   // surface spots near home; home has its own pass
      .sort((a, b) => b[3] - a[3])
  }
  G.hotspots = hotspots
  { const lh = steps.find(x => x.id === 'light-home')
    const centers = () => { const out = hotspots().map(c => c.slice(0, 3)); if (farMine()) out.unshift(st.mine.entry.slice()); return out.filter(c => Date.now() > ((st.litSpots || {})[c[0] + ',' + c[2]] || 0)) }
    if (lh) steps.push({ id: 'light-mine', budget: 180000, cool: 60000, need: () => !S.isNight() && daylightLeft() > 3500 && ((bot.time && bot.time.timeOfDay) || 0) >= 2000 && cnt('torch') >= 16 && centers().length > 0, run: async () => {
      const c = centers()[0]
      st._lightCenter = c
      try { await lh.run() } finally { st._lightCenter = null }
      st.litSpots = st.litSpots || {}; st.litSpots[c[0] + ',' + c[2]] = Date.now() + ((st.lightMineLeft || 0) > 0 ? 20 : 120) * 60000; G.save()
      note(`light-mine: lit round ${c.join(',')} (a danger spot: ${hotspots().length} known), ${st.lightMineLeft || 0} dark cells left`)
      return true } }) }
  // ---- clean up after itself (Walter 2026-11-10): with a laddered shaft in use, the old staircase openings get closed with stone, top
  // stairs first-filled, so the surface shows only the shaft and what is new since the latest fix is easy to see ----
  steps.push({ id: 'close-stairs', budget: 150000, cool: 120000, need: () => !S.isNight() && !!(st.mine && st.mine.ladder) && !!home() && cnt(cobbleRe) >= 12 &&
      (st.stairEntries || []).some(x => !x.closed && Math.hypot(x.e[0] - home().x, x.e[2] - home().z) < 120), run: async () => {
    const x = st.stairEntries.find(q => !q.closed && Math.hypot(q.e[0] - home().x, q.e[2] - home().z) < 120)
    const e = v(...x.e)
    // the shaft's own ladder entry is never touched
    if (st.mine && st.mine.entry && Math.hypot(st.mine.entry[0] - e.x, st.mine.entry[2] - e.z) < 2) { x.closed = true; G.save(); return true }
    if (S.dist(e) > 4) await S.goto(new goals.GoalNear(e.x, e.y, e.z, 2), { dig: false, ms: 90000, escalate: false })
    if (S.dist(e) > 6) { x.tries = (x.tries || 0) + 1; if (x.tries >= 3) x.closed = 'unreachable'; G.save(); return false }
    // the first stairs: from the entry, the neighbour one lower with two air cells (the way the staircase was cut)
    const air = (c) => { const b = S.block(c); return b && S.isAir(b) }
    const cells = []; let c = e
    for (let k = 0; k < 4; k++) {
      const n = [[1, 0], [0, 1], [-1, 0], [0, -1]].map(([dx, dz]) => c.offset(dx, -1, dz)).find(q => air(q) && air(q.offset(0, 1, 0)) && !cells.some(o => o.equals(q)))
      if (!n) break
      cells.push(n); c = n
    }
    if (!cells.length) { x.closed = 'nothing open'; G.save(); return true }
    const fill = cobbleRe
    let placed = 0
    // from the deepest of these up, so each block has the one below to stand on; the bot stays outside, on the entry's rim
    for (const q of cells.slice().reverse()) {
      for (const cc of [q, q.offset(0, 1, 0)]) {
        if (!air(cc)) continue
        const under = S.block(cc.offset(0, -1, 0)); if (!under || under.boundingBox !== 'block') continue
        if (S.flo(bot.entity.position).equals(cc) || S.flo(bot.entity.position).equals(cc.offset(0, -1, 0))) await S.goto(new goals.GoalNear(e.x, e.y + 1, e.z, 2), { dig: false, ms: 8000, escalate: false })
        const it = S.items().find(i => fill.test(i.name)); if (!it) break
        if (await S.placeAgainst(under, v(0, 1, 0), it.name).catch(() => false)) placed++
      }
    }
    const left = cells.filter(q => air(q) || air(q.offset(0, 1, 0))).length
    x.closed = left === 0 ? true : false; x.tries = (x.tries || 0) + 1; if (x.tries >= 3 && left) x.closed = 'partly'
    G.save(); note(`close-stairs: old staircase at ${e} ${left === 0 ? 'closed' : 'partly closed'} (${placed} blocks)`)
    return placed > 0 } })
  // ---- torch spacing (Walter 2026-11-10): any two torches with fewer than two blocks between them are a violation. Of each such pair
  // one goes, the one with more neighbours, and only when the light recomputed without it leaves no cell within 8 that turns spawnable
  // (block light 0). Within 48 of home, ten a pass. ----
  const torchPairs = () => {
    const h = home(); if (!h) return []
    const ts = findBlocks({ matching: ids(/^(torch|wall_torch)$/), point: h, maxDistance: 48, count: 400 })
    return FS.findTorchPairs(ts)
  }
  const hasTorchPairs = () => {
    const h = home(); if (!h) return false
    return FS.hasTorchPair(findBlocks({ matching: ids(/^(torch|wall_torch)$/), point: h, maxDistance: 48, count: 400 }))
  }
  steps.push({ id: 'torch-spacing', budget: 360000, cool: 600000, need: () => !S.isNight() && Date.now() > (st.torchSpaceAt || 0) && hasTorchPairs(), run: async () => {
    delete require.cache[require.resolve('./light')]
    const L = require('./light')(bot, v(0, 0, 0).constructor)
    let removed = 0, kept = 0
    const gone = new Set(), k = (p) => p.x + ',' + p.y + ',' + p.z
    // a torch whose walk failed or was cut short by the budget is left alone for 20 minutes (torchStuck: the time it may be tried again). The most
    // crowded torches came first on every pass, so an unreachable one used the budget again and the reachable ones behind it never got a turn
    // (the same fault as the light-home sites and tidyStuck, 2026-11-11)
    const stuck = st.torchStuck = st.torchStuck || {}
    // a torch is walked to three times at most (torchTries). Left alone for 20 minutes between walks, a torch that stayed out of reach was walked to
    // again all day, each walk timing out on path searches (the repeated_failure flag, 2026-11-14); after the third try it is released
    const tries = st.torchTries = st.torchTries || {}
    for (const { t } of torchPairs()) {
      if (removed >= 10) break
      if (gone.has(k(t))) continue
      if ((stuck[k(t)] || 0) > Date.now()) continue
      if ((tries[k(t)] || 0) >= 3) continue
      // still crowded after what this pass took out?
      if (!findBlocks({ matching: ids(/^(torch|wall_torch)$/), point: t, maxDistance: 4, count: 12 }).some(o => !o.equals(t) && !gone.has(k(o)) && Math.abs(o.x - t.x) <= 2 && Math.abs(o.y - t.y) <= 2 && Math.abs(o.z - t.z) <= 2)) continue
      const without = await L.compute(t, 12, 8, { exclude: new Set([...gone, k(t)]) }), withIt = await L.compute(t, 12, 8, { exclude: gone })
      let dark = false
      for (let dx = -8; dx <= 8 && !dark; dx++) for (let dz = -8; dz <= 8 && !dark; dz++) for (let dy = -3; dy <= 3 && !dark; dy++) { const p = t.offset(dx, dy, dz); if (without.spawnable(p) && !withIt.spawnable(p)) dark = true }
      if (dark) { kept++; continue }
      const b = S.block(t); if (!b || !/torch/.test(b.name)) continue
      stuck[k(t)] = Date.now() + 20 * 60000                    // set before the walk, so a walk that the budget cuts short is still remembered
      tries[k(t)] = (tries[k(t)] || 0) + 1                     // counted there too
      if (await S.mine(b, { dig: false, force: true, escalate: false })) { removed++; gone.add(k(t)); delete stuck[k(t)]; delete tries[k(t)] }
    }
    if (removed) await S.pickup(6, 3000)
    st.torchSpaceAt = Date.now() + (removed ? 20 : 60) * 60000; G.save()
    note(`torch-spacing: took out ${removed} too-close torches (kept ${kept} that the light needs)`)
    return removed > 0 } })
  const treeJobs = () => { const h = home(); return leftTrees().filter(t => !h || Math.hypot(t.pos[0] - h.x, t.pos[2] - h.z) <= 70).filter(t => !(st.remnantFail || {})[t.id] || Date.now() > st.remnantFail[t.id]) }
  steps.push({ id: 'tidy', budget: 240000, cool: 300000, need: () => !S.isNight() && ((bot.time && bot.time.timeOfDay) || 0) >= 2000 && !!home() && (tidyList().length > 0 || extraTorches().length > 0 || (!!(api.treefarm && api.treefarm.engine) && treeJobs().length > 0)), run: async () => {
    let n = 0
    let tn = 0
    for (const p of extraTorches().slice(0, 30)) { if (findBlocks({ matching: ids(/^(torch|wall_torch)$/), maxDistance: 3, count: 4, point: p }).filter(o => !o.equals(p)).length === 0) continue; const tb = S.block(p); if (tb && await S.mine(tb, { dig: false })) tn++ }
    if (tn) note('tidy: removed ' + tn + ' crowded torches')
    // trees cut part of the way up: finish them (the engine climbs, cuts the limbs, clears the canopy and comes down again). Before the scaffold pass:
    // that pass walks to blocks it cannot reach and can use up the step's budget, and a StepTimeout ends the step there, so the trees were never reached.
    let finished = 0
    const tf = api.treefarm && api.treefarm.engine
    if (tf && typeof tf.finishRemnant === 'function') for (const t of treeJobs().slice(0, 2)) {
      if (S.isNight()) break
      const r = await tf.finishRemnant(S.ctx, v(t.pos[0], t.pos[1], t.pos[2]), { logs: t.logs }).catch(e => { if (S.isAbort(e)) throw e; return { status: 'error', why: e.message } })
      note(`tidy: half-felled ${t.species || ''} tree at ${t.pos.join(',')}: ${r.status}, cut ${r.logs || 0}, left ${r.left || 0}${r.noScaffold ? ', no dirt to climb with' : ''}`)
      if (r.status === 'done' && !r.left) finished++
      else { st.remnantFail = st.remnantFail || {}; st.remnantFail[t.id] = Date.now() + (r.status === 'danger' || r.status === 'busy' ? 10 : 90) * 60000 }       // not finished: leave it a while, the detector keeps it on the record
    }
    // scaffold: the list is recomputed between rounds, because taking the top block off a column makes the next one down eligible
    const tried = new Set(), stuck = [], stuckSet = new Set()
    for (let round = 0; round < 4; round++) {
      _tidy.at = 0
      const list = tidyList().filter(p => !tried.has(p.x + ',' + p.y + ',' + p.z))
      if (!list.length) break
      let did = 0
      for (const p of list.slice(0, 24)) {
        tried.add(p.x + ',' + p.y + ',' + p.z)
        const b = S.block(p); if (!b) continue
        if (S.flo(bot.entity.position).offset(0, -1, 0).equals(p)) continue       // never the block it stands on
        const k = p.x + ',' + p.y + ',' + p.z
        // a column whose top could not be reached stays whole: taking the lower blocks out from under it would only leave the top floating
        if (stuckSet.has(p.x + ',' + (p.y + 1) + ',' + p.z)) { stuckSet.add(k); continue }
        // remembered before the walk, so a walk that the budget cuts short is still known on the next visit; forgotten once the block is down
        st.tidyStuck = st.tidyStuck || {}; st.tidyStuck[k] = 1
        // plain walks only (escalate: false, as torch-spacing has since #343): an escalating walk to a cell out of reach digs and builds for up to
        // two minutes per go-to, so one such cell used the whole step budget and the reachable ones behind it never got a turn (work order step-tidy)
        if (await S.mine(b, { dig: false, escalate: false, force: tidyList.force(p) })) { n++; did++; delete st.tidyStuck[k] } else { stuck.push(k); stuckSet.add(k) }
      }
      if (!did) break
    }
    st.placed = (st.placed || []).filter(q => { const b = S.block(v(q[0], q[1], q[2])); return !b || !S.isAir(b) })
    G.save(); note('tidy: took down ' + n + ' scaffold blocks' + (stuck.length ? ` (${stuck.length} out of reach: ${stuck.slice(0, 3).join(' ')})` : '') + (finished ? `, finished ${finished} tree(s)` : '')); return n > 0 || finished > 0 } })

  // ---- supply trips (Walter: going 200-300 blocks by day for resources is normal): when nothing usable is remembered, walk out on land in a new
  // direction each time; trees and animals seen on the way are remembered by the sighting timers and the normal steps go and use them ----
  steps.push({ id: 'scout', budget: 240000, cool: 300000, need: () => daylightLeft() > 4000 && bot.health > 12 && S.foodPoints() >= 6 && !!home() &&
      ((S.logs() + S.planks() < 4 && !(st.treeSeen || []).some(q => { const b = S.block(v(q[0], q[1], q[2])); return !b || LOG_RE.test(b.name) })) ||
       (S.foodPoints() + S.rawFood() * 2 < 8 && !(st.animalSeen || []).length)), run: async () => {
    const h = home(); st.scoutHeading = ((st.scoutHeading == null ? -1 : st.scoutHeading) + 3) % 8
    const a = st.scoutHeading * Math.PI / 4, dist = 90 + 40 * (st.scoutHeading % 3)
    const tx = Math.round(h.x + Math.cos(a) * dist), tz = Math.round(h.z + Math.sin(a) * dist)
    const r = await S.goto(new goals.GoalNearXZ(tx, tz, 8), { dig: false, ms: 180000 })
    note('scout: heading ' + st.scoutHeading + ' toward ' + tx + ',' + tz + ' (' + (r.ok ? 'arrived' : (r.err || r.why || 'stopped')) + '), now ' + bot.entity.position.floored() + '; trees known ' + (st.treeSeen || []).length + ', animals ' + (st.animalSeen || []).length)
    G.save(); return true } })

  // ---- storage headroom (Walter: build chest capacity out before it turns into an inventory loop): keep at least one empty chest's worth of
  // free slots at home; whenever wood allows, add a chest next to the others. Free space is recorded every time a home chest is opened. ----
  const homeFree = () => { const h = home(); if (!h) return 99; const live = findBlocks({ matching: ids(/^chest$/), maxDistance: 12, count: 20, point: h }); if (!live.length) return 0; return live.reduce((s, p) => s + ((st.chestFree || {})[p.toString()] ?? 27), 0) }
  steps.push({ id: 'storage', budget: 120000, cool: 300000, need: () => (S.planks() >= 8 || S.logs() >= 3 || S.has('chest')) && !!home() && homeFree() < 27, run: async () => {
    const h = home(); let added = 0
    for (let i = 0; i < 2 && homeFree() < 54; i++) {
      if (!S.has('chest') && !(await S.craft('chest', 1))) break
      await S.goto(new goals.GoalNear(h.x, h.y, h.z, 3), { dig: false, ms: 60000 })
      const placed = await S.placeNear('chest'); if (!placed) break
      st.chestFree = st.chestFree || {}; st.chestFree[placed.position.toString()] = 27; added++
    }
    G.save(); note('storage: added ' + added + ' chests, about ' + homeFree() + ' free slots at home'); return added > 0 } })

  // resource memory: where food animals were last seen (they are scarce on the island; hunting only what is in range found nothing for an hour)
  const FOODMOB = /^(cow|pig|sheep|chicken|rabbit|mooshroom)$/
  const sightTimer = setInterval(() => {
    try {
      if (!bot.entity) return
      const me = bot.entity.position, seen = []
      for (const e of Object.values(bot.entities)) if (e && e.name && FOODMOB.test(e.name) && e.position.distanceTo(me) < 128 && (!S.inZone || S.inZone(e.position)) && (!st.home || e.position.y > st.home[1] - 15)) seen.push([Math.floor(e.position.x), Math.floor(e.position.y), Math.floor(e.position.z), e.name, Date.now()])
      if (seen.length) { st.animalSeen = seen.concat((st.animalSeen || []).filter(a => !st.home || a[1] > st.home[1] - 15).filter(a => !seen.some(s => Math.hypot(s[0] - a[0], s[2] - a[2]) < 8))).slice(0, 30) }
    } catch {}
  }, 10000)
  // trees seen anywhere it goes are remembered too (the trees around home got used up; the wooded hill where the sheep live is a walk away)
  const treeTimer = setInterval(() => {
    try {
      if (!bot.entity || !S.skyVisible()) return
      // LOG_RE: Earth-map trunks are *_wood blocks (a /_log$/ scan remembered none of them)
      const ps = findBlocks({ matching: ids(LOG_RE), maxDistance: 32, count: 40 }).filter(p => S.inZone(p) && (!st.home || p.y > st.home[1] - 15))
      const cols = []; for (const p of ps) if (!cols.some(c => Math.abs(c[0] - p.x) < 3 && Math.abs(c[2] - p.z) < 3)) cols.push([p.x, p.y, p.z, Date.now()])
      if (cols.length) st.treeSeen = cols.concat((st.treeSeen || []).filter(o => !cols.some(c => Math.abs(c[0] - o[0]) < 3 && Math.abs(c[2] - o[2]) < 3))).slice(0, 60)
    } catch {}
  }, 20000)
  { const prev = G.dispose; G.dispose = () => { clearInterval(sightTimer); clearInterval(treeTimer); if (prev) prev() } }
  // a swim is where drowned spear the bot (death 12:55, 'impaled by Drowned' on the way to a cow across the water): skip animals across open water
  // bounded: at most 16 samples, stop a column at the first loaded non-air block or an unloaded chunk (the old version froze the bot for 60 s)
  const wet = (x0, z0, x1, z1) => { let w = 0; const n = Math.min(16, Math.ceil(Math.hypot(x1 - x0, z1 - z0) / 4)); for (let i = 1; i < n; i++) { const x = Math.floor(x0 + (x1 - x0) * i / n), z = Math.floor(z0 + (z1 - z0) * i / n); for (let y = 80; y > 50; y -= 2) { const b = S.block(v(x, y, z)); if (!b) break; if (b.name === 'water') { w++; break } if (b.boundingBox === 'block') break } } return w }
  // the nearest remembered animal (seen in the last 30 min) on this side of the water. need() and run() both use it: a step that is due must have a
  // dry animal to walk to, or the picker keeps choosing it to fail (the journal: fails in 10-50 ms with no move, a goal switch each time)
  // Underground (no sky, well below home), a sighting more than a few blocks above the bot is a surface animal: no walk with dig off reaches
  // it, and the escalating go-to digs toward it through the rock. Smeo444 at 1096,34,2503: 17 noPath in 5 min, one remembered surface animal
  // after another (up to 30 of them), each walk failing and each run dropping only the one it tried. Those sightings wait in memory until
  // the bot is back up (other steps take it up: the surface steps, goSurface); a cave animal at the bot's own level is still hunted.
  const buried = (from) => !S.skyVisible() && from.y < (st.home ? st.home[1] - 8 : 56)
  // a spot whose walk found no path is left for 20 minutes: the sighting timer re-adds the animals still in view every 10 s, so forgetting
  // the sightings alone had the next run walk at the same herd as soon as the step cooled down
  const HUNT_NOPATH_MS = 20 * 60000
  const noPathAt = (x) => (st.huntNoPath || []).some(q => Date.now() - q[2] < HUNT_NOPATH_MS && Math.hypot(x[0] - q[0], x[2] - q[1]) <= 12)
  const reachable = (from, x) => (!buried(from) || x[1] - from.y <= 6) && !noPathAt(x)
  const dryAnimal = (from) => (st.animalSeen || []).filter(x => Date.now() - x[4] < 30 * 60000 && reachable(from, x)).sort((p, q) => S.dist(v(p[0], p[1], p[2])) - S.dist(v(q[0], q[1], q[2]))).find(x => wet(from.x, from.z, x[0], x[2]) <= 3)
  steps.push({ id: 'hunt-memory', budget: 240000, need: () => daylightLeft() > 3000 && bot.health > 8 && S.foodPoints() < 12 && !!bot.entity && !!dryAnimal(bot.entity.position), cool: 120000, run: async () => {
    const me0 = bot.entity.position
    const a = dryAnimal(me0)
    if (!a) return false
    const r = await S.goto(new goals.GoalNear(a[0], a[1], a[2], 4), { dig: false, ms: 150000 })
    // no path to the sighting: the herd around it (sightings within 12 blocks) is behind the same water, cliff or rock, so it is forgotten
    // together. Dropping one sighting per failed walk made the next run walk at its neighbour and fail the same way (14 noPath in 5 min,
    // OzoGo444 at 1085,80,2362, 2026-12-01)
    if (!(r && r.ok)) {
      const before = (st.animalSeen || []).length
      st.animalSeen = (st.animalSeen || []).filter(x => x !== a && Math.hypot(x[0] - a[0], x[2] - a[2]) > 12)
      st.huntNoPath = (st.huntNoPath || []).filter(q => Date.now() - q[2] < HUNT_NOPATH_MS).concat([[a[0], a[2], Date.now()]]).slice(-12)
      note(`hunt-memory: no path to the ${a[3]} seen at ${a[0]},${a[1]},${a[2]} (${r && (r.err || r.why) || 'stopped'}); forgot ${before - st.animalSeen.length} sighting(s) there`)
      G.save()
      return false
    }
    let n = 0
    // not only the ones in view: after a long walk they are usually behind a hill; S.kill walks up to them
    const me1 = bot.entity.position
    // (the ones across the open water are left alone too: S.kill would walk after one along the shore, or into the water, and stand there)
    // a walk that got nowhere (no path from underground, say) hunts nothing: the cows in view past the rock are not reached, S.kill stood still
    // 25 s at each, and each attempt counted as a kill, so the step came back ok after a second and the same cow was picked again (idle alarms)
    const near = !(r && r.ok) ? [] : Object.values(bot.entities).filter(e => e && e.name && FOODMOB.test(e.name) && e.position.distanceTo(me1) < 40 && wet(me1.x, me1.z, e.position.x, e.position.z) <= 3).sort((p, q) => p.position.distanceTo(me1) - q.position.distanceTo(me1))
    for (const e of near.slice(0, 3)) { await S.kill(e); n++ }
    await S.pickup(10, 4000)
    if (!near.length) st.animalSeen = (st.animalSeen || []).filter(x => x !== a)
    note(`hunt-memory: went to the ${a[3]} seen at ${a[0]},${a[2]} (${r.ok ? 'arrived' : 'no path'}), killed ${n}, raw food ${S.rawFood()}`)
    return n > 0 } })

  // deaths teach places: an underground death marks the spot, and the mine moves away from it (two deaths in the same gravel pocket at 200,58,-300)
  const onDeathPlace = () => {
    try {
      const p = bot.entity.position
      st.avoid = (st.avoid || []).concat([[Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)]]).slice(-20)
      if (p.y < 60) { st.mineSpot = (st.mineSpot || 0) + 1; st.mineBlocked = 0 }
      // a shaft whose tunnels open into a mob-filled cave: the bot died four times around (223-231, 22-27, -313..-338) in five hours. Two deaths
      // within 48 blocks of the shaft bottom and the shaft is given up; the next one is dug at another spot around home
      if (p.y < 60 && st.mine && st.mine.bottom && p.distanceTo(v(...st.mine.bottom)) < 48) {
        if (Date.now() - (st.mineDeathAt || 0) > 30 * 60000) st.mineDeaths = 0   // one death long ago does not count toward a deadly shaft
        st.mineDeaths = (st.mineDeaths || 0) + 1; st.mineDeathAt = Date.now()
        if (st.mineDeaths >= 2) { log('PLAN', `mine: ${st.mineDeaths} deaths around the shaft bottom ${st.mine.bottom}, giving the shaft up`); st.avoidMines = (st.avoidMines || []).concat([st.mine.bottom]).slice(-8); st.mine = null; st.mineSite = null; st.mineDeaths = 0 }
      }
      st.restockAt = 0   // the bag is empty now: the home chests are the first stop
      G.save(); log('PLAN', `death at ${p.floored()} remembered; mine spot now ${st.mineSpot || 0}`)
    } catch {}
  }
  bot.on('death', onDeathPlace)
  const prevDispose = G.dispose
  G.dispose = () => { try { bot.removeListener('death', onDeathPlace) } catch {} if (prevDispose) prevDispose() }

  // one recorded stair cell: walk onto it; if that fails, clear the solid cells on the straight way there (feet and head level, the
  // bot's own stairs: a 2-cell gap in the record and scaffold dirt/diorite set into the stairs stopped the walk down at y42, 13:09)
  M.stairStep = async (q) => {
    // a stair whose floor is gone (a cave opened under 220,41,-400; nothing can stand there, 13:26): a block under it first
    { const fl = S.block(q.offset(0, -1, 0)); if (fl && fl.boundingBox !== 'block' && !S.isLiquid(fl) && M.fill) { try { await M.fill(q.offset(0, -1, 0)) } catch {} } }
    // a long jump in the record (a new level dug from the tunnel's far end: cells 59->60 of Smeo444's stairs are 20 blocks apart along
    // its own tunnel, 20:19) is a walk, not a step: more time for it, and no line-clearing (the tunnel is the way)
    const far = Math.hypot(q.x + 0.5 - bot.entity.position.x, q.z + 0.5 - bot.entity.position.z)
    let rr = await S.goto(new goals.GoalBlock(q.x, q.y, q.z), { dig: false, ms: Math.max(8000, Math.min(60000, far * 1500)), escalate: false })
    if (rr.ok) return true
    if (far > 4) { rr = await S.goto(new goals.GoalNear(q.x, q.y, q.z, 1), { dig: false, ms: 30000, escalate: false }); return !!rr.ok }
    const f = S.flo(bot.entity.position), cells = []
    let x = f.x, z = f.z
    while (x !== q.x || z !== q.z) { if (x !== q.x) x += Math.sign(q.x - x); else z += Math.sign(q.z - z); const y = Math.max(q.y, Math.min(f.y, q.y + 1)); cells.push(v(x, y, z)) }
    cells.push(q)
    for (const c of cells) for (const cc of [c, c.offset(0, 1, 0)]) { const bl = S.block(cc); if (bl && bl.boundingBox === 'block' && !S.isLiquid(bl) && !S.hazardNear(cc, 1).lava && !S.hazardNear(cc, 1).water) await S.digBlock(bl, { force: true }).catch(() => false) }
    rr = await S.goto(new goals.GoalBlock(q.x, q.y, q.z), { dig: false, ms: 8000, escalate: false })
    // fallen below the stairs (the shaft bottom's floor gave way into a hole at y18, 13:15): up to the cell with the escalating go-to,
    // which pillars, but only for this short vertical gap
    if (!rr.ok && q.y >= S.flo(bot.entity.position).y + 2 && Math.hypot(q.x + 0.5 - bot.entity.position.x, q.z + 0.5 - bot.entity.position.z) < 3) rr = await S.goto(new goals.GoalBlock(q.x, q.y, q.z), { dig: false, ms: 25000 })
    return !!rr.ok
  }
  M.goSurface = async () => {
    if (S.skyVisible()) return 'already up'
    // Bounded (work order step-tool-kit-nopath; run iron-shaft-round-trip-20261212-032913): a ladder gap at y53 stopped the climb, then the escalating go-to to the
    // entry hopped in the shaft column for minutes (no digs, no places) and the step's 240 s box could not stop it (S.goto checks the box only before and after).
    // So each fallback below gets only what is left of the step's box, a climb that just failed at this height is not repeated at once, and an escalating go-to
    // from inside the ladder column (no path for the pathfinder, nothing to dig or pillar) gets 40 s. Every way up that was there before is still tried.
    const left = () => (S.stepDeadline ? S.stepDeadline - Date.now() : Infinity)
    const cap = (ms) => {
      const remaining = left() - 5000
      if (remaining <= 0) throw Object.assign(new Error('too little time for another climb'), { name: 'StepTimeout' })
      return Math.min(ms, remaining)
    }
    let failedClimb = false
    if (st.mine && st.mine.ladder) {
      const sh = ladderShaft(), uf = st.mine.upFail, y0 = bot.entity.position.y
      const recent = !!uf && Date.now() - uf.at < 180000 && Math.abs(uf.y - y0) <= 1.5
      if (sh && Math.hypot(bot.entity.position.x - sh.entry[0], bot.entity.position.z - sh.entry[2]) < 48) {
        if (recent) { failedClimb = true; log('PLAN', `goSurface: the ladder climb failed at y${uf.y} ${Math.round((Date.now() - uf.at) / 1000)} s ago; not repeated, trying the other ways up`) }
        else if (await LD.up(sh)) { delete st.mine.upFail; return 'via the ladder' }
        else { failedClimb = true; st.mine.upFail = { y: Math.floor(bot.entity.position.y), at: Date.now(), n: ((uf && uf.n) || 0) + 1 }; G.save(); log('PLAN', `goSurface: the ladder climb failed at y${st.mine.upFail.y} (x${st.mine.upFail.n}); trying the other ways up within the step time box`) }
      }
    }
    // at the shaft's own entry (or above it) is up, sky or not: the entry at 219,88,-402 is under a tree, and standing there read as 'no
    // way up from y88', a reset (11:48)
    const atTop = () => { try { if (!st.mine || !st.mine.entry) return false; const e = v(...st.mine.entry); return S.dist(e) < 4 || (bot.entity.position.y >= e.y - 1 && Math.hypot(bot.entity.position.x - e.x, bot.entity.position.z - e.z) < 12) } catch { return false } }
    if (atTop()) return 'already up (at the shaft entry)'
    if (st.mine && st.mine.bottom) {
      // straight for the entry (going to the bottom first sent it 30 blocks down from halfway up the shaft); digging allowed on a second try
      const e = v(...st.mine.entry), b = v(...st.mine.bottom)
      // out in the tunnels at the bottom's level: back along them to the foot of the stairs first. One search from a tunnel end 40 blocks
      // out to the top found no path, the escalation dug its own way up into an aquifer and the good shaft was given up (15:58, y47)
      if (Math.abs(bot.entity.position.y - b.y) <= 3 && S.dist(b) > 6) await S.goto(new goals.GoalNear(b.x, b.y, b.z, 2), { dig: false, ms: 90000, escalate: false })
      // the recorded stairs, walked backwards one cell at a time from the nearest one (short plain steps; a stair that will not take
      // the bot gets its two cells cleared, the shaft's own stone, and one more try)
      const path = (st.mine.path || []).map(q => v(...q))
      if (path.length > 3) {
        let i = path.reduce((bi, q, k) => (S.dist(q.offset(0.5, 0, 0.5)) < S.dist(path[bi].offset(0.5, 0, 0.5)) ? k : bi), 0)
        // out along a tunnel: to the nearest stair cell first (16 blocks off at 12:40, and the stairs were skipped)
        if (S.dist(path[i].offset(0.5, 0, 0.5)) >= 4 && S.dist(path[i]) < 48) { const q = path[i]; await S.goto(new goals.GoalNear(q.x, q.y, q.z, 1), { dig: false, ms: 60000, escalate: false }) }
        log('PLAN', `goSurface: stairs from cell ${i}/${path.length} (${path[i]}), ${S.dist(path[i].offset(0.5, 0, 0.5)).toFixed(1)} away`)
        if (S.dist(path[i].offset(0.5, 0, 0.5)) < 4) {
          let fails = 0
          for (; i >= 0 && fails < 4; i--) {
            S.check()
            const q = path[i]; if (S.dist(q.offset(0.5, 0, 0.5)) < 0.7) continue
            if (!(await M.stairStep(q))) fails++; else fails = 0
          }
          log('PLAN', `goSurface: stairs walk ended at cell ${Math.max(i, 0)} with ${fails} fails, at ${S.flo(bot.entity.position)}`)
          if (S.skyVisible() || atTop()) return 'via the stairs'
        }
      }
      let r = await S.goto(new goals.GoalNear(e.x, e.y, e.z, 2), { dig: false, ms: cap(120000), maxMs: cap(120000), escalate: !failedClimb })
      if (!r.ok && !S.skyVisible()) {
        const inCol = failedClimb && (() => { try { return LD.inColumn(ladderShaft()) } catch { return false } })()
        const uf = st.mine.upFail
        if (inCol && uf && uf.esc >= 1) log('PLAN', `goSurface: the escalating go-to from inside the shaft column already failed at y${uf.y}; not repeated, the staircase dig next`)
        else {
          const ms = cap(inCol ? 40000 : 120000)
          r = await S.goto(new goals.GoalNear(e.x, e.y, e.z, 2), { dig: true, ms, maxMs: ms })
          if (inCol && !r.ok && !S.skyVisible() && st.mine.upFail) { st.mine.upFail.esc = (st.mine.upFail.esc || 0) + 1; G.save() }
        }
      }
      if (r.ok || S.skyVisible() || atTop()) return 'via the shaft'
    }
    const d = await M.surface()
    if (S.skyVisible()) return 'dug: ' + JSON.stringify(d)
    // no way up at all: the reset (teleport home) rather than another half hour in the rock (21:37, stuck at y48 in the shaft)
    if (st.mine) { st.mine = null; st.mineSpot = (st.mineSpot || 0) + 1; G.save() }    // a shaft it cannot climb is not the established way down any more
    const reset = G.forceReset && G.forceReset('no way up from y' + Math.floor(bot.entity.position.y))
    return 'stuck: ' + JSON.stringify(d) + (reset ? ', reset home' : '')
  }

  // place the new processes into the step list by priority
  const at = (id) => G.steps.findIndex(s => s.id === id)
  const insertAfter = (id, list) => { const i = at(id); G.steps.splice(i >= 0 ? i + 1 : G.steps.length, 0, ...list) }
  const byId = Object.fromEntries(steps.map(s => [s.id, s]))
  insertAfter('eat', [steps.find(s => s.id === 'take-cover'), byId.rebed])
  insertAfter('cook', [byId['night-home'], byId.restock, byId['tool-kit'], byId.harvest])   // ripe wheat is a quick sure meal: before wood trips (34 ripe stalks waited all afternoon)
  insertAfter('furnace', [byId.torches, byId['wood-stock'], byId.wear, byId.shield, byId['iron-smelt'], byId['iron-gear']])
  insertAfter('food', ['berries', 'fish', 'rod', 'string', 'hunt-memory', 'tend'].map(id => steps.find(s => s.id === id)).concat([byId.seeds, byId.farm]))   // kelp diving dropped: it drowned the bot
  // iron before upkeep: grove, lighting and tidying kept winning every pick and the hillclimber never went mining (02:50)
  insertAfter('coal', [byId.stash, byId.shelter, byId.iron, byId.grove, byId['light-home'], steps.find(s => s.id === 'light-mine'), steps.find(s => s.id === 'close-stairs'), steps.find(s => s.id === 'torch-spacing'), steps.find(s => s.id === 'tidy')].filter(Boolean))
  insertAfter('wood-stock', [steps.find(s => s.id === 'scout'), steps.find(s => s.id === 'storage')])
  // routine work at a fixed site (site.json; Smeo444's birch farm), right after the survival basics
  try { delete require.cache[require.resolve('./site')]; insertAfter('tool-kit', [require('./site')(G, S, M, api, log)]) } catch (e) { log('PLAN', 'site not loaded: ' + e.message) }
  // the assistant's second routine: finishing the mobs in Walter's mob farm (mobfarm.json). Before the birch farm: a pass takes a minute
  // and mobs waiting in the shaft hold the farm's mob cap (four skeletons waited 30 min behind back-to-back birch rounds, 04:00)
  try { delete require.cache[require.resolve('./mobfarm')]; insertAfter('tool-kit', [require('./mobfarm')(G, S, M, api, log)]) } catch (e) { log('PLAN', 'mobfarm not loaded: ' + e.message) }
  // long goals from brain/state/goals.json, expanded through the recipe tree (pursue.js)
  try { delete require.cache[require.resolve('./discard')]; const dc = require('./discard')(G, S, M, api, log); const ii = G.steps.findIndex(x => x.id === 'stash'); G.steps.splice(ii >= 0 ? ii : G.steps.length, 0, dc) } catch (e) { log('PLAN', 'discard not loaded: ' + e.message) }
  // the reset-gear chest and the lean kit (resetgear.js): restock from it after a death, stock it from the bag's surplus
  try {
    delete require.cache[require.resolve('./resetgear')]; delete require.cache[require.resolve('../storage-model')]
    const rg = require('./resetgear')(G, S, M, api, log)
    const ri = G.steps.findIndex(x => x.id === 'restock'); G.steps.splice(ri >= 0 ? ri + 1 : G.steps.length, 0, rg.restockStep)
    const si = G.steps.findIndex(x => x.id === 'stash'); G.steps.splice(si >= 0 ? si : G.steps.length, 0, rg.resetChestStep)
  } catch (e) { log('PLAN', 'resetgear not loaded: ' + e.message) }
  try { delete require.cache[require.resolve('./storage')]; const sr = require('./storage')(G, S, M, api, log); const ii = G.steps.findIndex(x => x.id === 'iron'); G.steps.splice(ii >= 0 ? ii + 1 : G.steps.length, 0, sr) } catch (e) { log('PLAN', 'storage not loaded: ' + e.message) }
  // the underground mob farm (ROADMAP Phase 2 item 8): fallback routine only; the think-brain starts it with the `mob_farm` skill
  try { delete require.cache[require.resolve('./mobfarmbuild')]; delete require.cache[require.resolve('../mobfarm/geometry')]; const mb = require('./mobfarmbuild')(G, S, M, api, log); const si = G.steps.findIndex(x => x.id === 'storage-room'); G.steps.splice(si >= 0 ? si + 1 : G.steps.length, 0, mb); if (mb.repairStep) G.steps.splice(G.steps.indexOf(mb) + 1, 0, mb.repairStep) } catch (e) { log('PLAN', 'mobfarmbuild not loaded: ' + e.message) }
  // building from a schematic when the loop has decided on a big build (brain/schematic/loop.js says when that is appropriate; the mob farm is the one it decides on
  // its own). Ahead of the geometry builder above: when no schematic fits, its need() stays false and that builder carries on as before.
  try {
    for (const f of ['./schematicbuild', '../schematic/follow', '../schematic/loop']) delete require.cache[require.resolve(f)]
    const sb = require('./schematicbuild')(G, S, M, api, log); const bi = G.steps.findIndex(x => x.id === 'mob-farm-build'); G.steps.splice(bi >= 0 ? bi : G.steps.length, 0, sb)
  } catch (e) { log('PLAN', 'schematicbuild not loaded: ' + e.message) }
  // light up the dark spawn spots around that farm so they stop taking its mobs (brain/lightup, Walter 2026-11-10); the think-brain starts it with the `light_up` skill
  try {
    for (const f of ['./lightup', '../lightup/plan', '../lightup/world']) delete require.cache[require.resolve(f)]
    const lu = require('./lightup')(G, S, M, api, log); const li = G.steps.findIndex(x => x.id === 'mob-farm-build'); G.steps.splice(li >= 0 ? li + 1 : G.steps.length, 0, lu)
  } catch (e) { log('PLAN', 'lightup not loaded: ' + e.message) }
  try { for (const f of ['./pursue', './forward', './forwards', './forwardledger', './project', './projectverify', './projecttemplates', './projectjoint', './projectsolo', './projects']) delete require.cache[require.resolve(f)]; G.steps.push(require('./pursue')(G, S, M, api, log, { daylightOk: () => true })) } catch (e) { log('PLAN', 'pursue not loaded: ' + e.message) }
  // the bot's own time: what it does there is chosen in its dawn brief (brain/memory); last in the list, the picker gives it its slot once a day
  try { for (const f of ['./whimsy', './interests', './vista']) delete require.cache[require.resolve(f)]; G.steps.push(require('./whimsy')(G, S, M, api, log)) } catch (e) { log('PLAN', 'whimsy not loaded: ' + e.message) }
  // Keep survival and sleep ahead. The field step yields explicitly when whimsy's slot is open.
  if (G.projects?.soloStep) G.steps.splice(at('pursue'), 0, G.projects.soloStep)
  // Also protect direct calls and steps retained across a change of project.
  if (G.allowedStep) for (const step of G.steps) {
    const run = step.run
    step.run = async function (...args) {
      if (!G.allowedStep(step.id)) return false
      return run.apply(this, args)
    }
  }
  log('PLAN', 'survival processes loaded: ' + G.steps.map(s => s.id).join(' > '))
}
