// brain/autopilot/goals.js: what the bot wants next. A list of steps in priority order; the first unmet one that is not cooling down runs.
// Steps return true (progress), false (failed, cools down) or 'explore' (nothing in sight: walk somewhere new first).
const fs = require('fs')
const { LOG_RE, PLANK_RE, FOOD_VALUE, RAW_MEAT, PASSIVE_FOOD, ORE_RE } = require('./skills').consts
const FS = require('./fastscan')
const { isSoil } = require('../treefarm/trees')

module.exports = function makeGoals(S, M, api, log) {
  const bot = S.bot, { goals } = S, v = S.v
  const furnaceNear = (r) => FS.furnaceNear(S, r)
  const knownTable = (r) => FS.knownTable(S, r)
  let probe
  if (process.env.OFFLINE_WOOD_PROBE === '1' && process.env.BENCH_PORT && /^campaign:/.test(process.env.BOT_WORLD_ID)) {
    try { probe = require('./wood-probe')(S, api) } catch {}
  }
  const file = api.statePath('autopilot-state.json')
  const load = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return {} } }
  const G = { state: load(), fails: {}, cool: {}, lastStep: null, log: [] }
  // survival steps are never held back and never start a commitment
  const URGENT = new Set(['eat', 'recover', 'take-cover', 'night-home', 'rebed', 'shelter', 'wear', 'shield'])
  G.commit = require('./commit').createCommit({ urgent: URGENT })
  const st = G.state
  st.said = st.said || {}
  st.heading = st.heading == null ? Math.floor(Math.random() * 8) : st.heading
  G.save = () => { try { fs.writeFileSync(file + '.tmp', JSON.stringify(st, null, 1)); fs.renameSync(file + '.tmp', file) } catch {} }
  const note = (m) => { G.log.push(`${new Date().toISOString().slice(11, 19)} ${m}`); if (G.log.length > 80) G.log.shift(); log('GOAL', m) }
  // how a routine step ended, for observers (brain/journal sets G.onStepEnd). out: ok | explore | fail | timeout | error | aborted | parked. Never affects the step.
  // missions (#444) are told how a step ended, to charge its budget and checkpoint; an error there never reaches the step
  // the retry policy (#445) learns how every step ended; it never affects the step and fails open (retries.js guards itself)
  const stepEnd = (id, out, t0) => { try { if (G.retry) G.retry.stepEnded(id, out, t0) } catch { /* fail open */ } try { if (G.mission && G.mission.ready) G.mission.stepEnded(id, out, t0 ? Date.now() - t0 : 0) } catch (e) { try { G.mission.fault(e) } catch {} } try { if (typeof G.onStepEnd === 'function') G.onStepEnd({ step: id, out, ms: t0 ? Date.now() - t0 : 0, why: G.stepWhy || undefined }) } catch { /* an observer must not break play */ } }
  G.note = note
  const solo = require('./projectsolo')
  const inField = S.inProjectField = () => !!(solo.trial() || G.projects?.inField?.())
  const bill = S.projectBill = () => G.projects?.fieldBill?.() || solo.supplies(S, [])
  const allowed = G.allowedStep = id => {
    if (!inField()) return true
    if (solo.separateJobs.has(id)) return false
    // Scouting for food remains useful. A timber shortage belongs to the
    // approved source list, even when the bag is temporarily empty.
    if (id === 'scout') return S.foodPoints() + S.rawFood() * 2 < 8
    if (id === 'furnace') return S.count('cobblestone') >= (bill().cobblestone || 0) + 8
    if (['wooden-tools', 'stone-tools', 'shield', 'rod', 'torches'].includes(id)) {
      const keep = bill()
      const sticks = S.count('stick')
      if (id === 'rod' && sticks >= 3) return true
      if (id === 'torches' && sticks && (S.count('charcoal') || S.count('coal') > keep.coal)) return true
      if (id === 'stone-tools' && S.count('cobblestone') < (keep.cobblestone || 0) + 3) return false
      if (id === 'stone-tools' && sticks >= 2) return true
      return S.planks() - Math.min(S.count('oak_planks'), keep.oak_planks) +
        4 * (S.logs() - Math.min(S.count('oak_log'), keep.oak_log)) >= (id === 'shield' ? 6 : 2)
    }
    return true
  }
  const milestone = (id, text) => { if (st.said[id]) return; st.said[id] = Date.now(); G.save(); S.say(text) }
  G.milestone = milestone

  const cobbleRe = /^(cobblestone|cobbled_deepslate|blackstone)$/
  // The crafting skill's recipes use one stone type per item. Count across
  // stacks, keeping the existing total threshold even for the cheaper sword.
  function largestStoneSupply(minTotal) {
    let cobble = 0, slate = 0, black = 0
    for (const i of S.items()) {
      if (i.name === 'cobblestone') cobble += i.count
      else if (i.name === 'cobbled_deepslate') slate += i.count
      else if (i.name === 'blackstone') black += i.count
    }
    return cobble + slate + black >= minTotal ? Math.max(cobble, slate, black) : 0
  }
  const needsSword = () => !S.items().some(i => /^(stone|iron|diamond)_sword$/.test(i.name))
  const stoneSrc = /^(stone|cobblestone|deepslate)$/
  const tier = (k) => S.toolTier(k)
  // why the food step found no animal to hunt (G.stepWhy, so the journal's result line says which filter took the passive animals it knows of)
  const foodWhy = () => {
    const kinds = Object.keys(PASSIVE_FOOD), me = bot.entity.position
    const known = Object.values(bot.entities || {}).filter(e => e && e.position && e !== bot.entity && kinds.includes(e.name))
    const near = known.filter(e => e.position.distanceTo(me) <= 110)
    const penned = near.filter(e => S.penned(e)).length
    const unseen = near.filter(e => !S.penned(e) && !S.canSee(e)).length
    const zone = near.filter(e => !S.penned(e) && S.canSee(e) && S.inZone && !S.inZone(e.position)).length
    return `no passive animal to hunt: ${known.length} passive animals known, ${known.length - near.length} beyond 110 blocks, ${penned} penned, ${unseen} out of sight, ${zone} outside the work zone; bag ${S.foodPoints()} food points and ${S.rawFood()} raw meat, food ${bot.food}`
  }
  // ---------- no home, no food, night coming (live LAN 62616, Wave 17B, 05:53-05:58) ----------
  // At y 23 with no home and almost no food, the food step ran 4 times with no reason logged and no change in the bag, the loop detector parked
  // it for 15 min, the bot climbed out with 0 food and food stayed parked; with no home the picker's night and dawn rules were off, so the idle
  // fallback explored about 230 blocks into the dusk and a zombie killed it. The same no-food, no-home chain was behind the 04:33 and 04:49 deaths.
  const bagFood = () => S.foodPoints() + S.rawFood()
  // a deep spot with a roof (a cave, a mine): no passive animal lives down here. S.underground's own line is y 55; a leaf canopy at the surface stays out
  const FOOD_BELOW_Y = 56
  const deepBelow = () => { try { return bot.entity.position.y < FOOD_BELOW_Y && !S.skyVisible() } catch { return false } }
  // dark now, or dusk (sunset starts at 12000, the night clock at 12700): a walk started at dusk runs on into the dark. A missing clock
  // (minimal mocks) or a broken isNight reads as day, so day play is never held back by a read that failed
  const DUSK = 12000
  const darkOrDusk = () => {
    let dark = false
    try { dark = !!S.isNight() } catch { dark = false }
    const tod = bot.time && typeof bot.time.timeOfDay === 'number' ? bot.time.timeOfDay : null
    return dark || (tod != null && tod >= DUSK && tod < 12700)
  }
  // no home to go to (no bed, no shelter): the picker's night and dawn rules need st.home and so are off; this is their stand-in for wandering
  const darkWithNoHome = () => !st.home && darkOrDusk()
  // the kills the body skill counts (S.stats.killed: the hunted entity is gone). null when the skills layer keeps no count
  const killCount = () => { try { const n = S.stats && S.stats.killed; return typeof n === 'number' ? n : null } catch { return null } }
  const here = () => { const p = bot.entity.position; return `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}` }
  const upText = (up) => typeof up === 'string' ? up.slice(0, 60) : JSON.stringify(up)
  // A loop-detector park of the food step is about the place it was parked in. With an empty bag and the bot now somewhere else (40 blocks on,
  // or out under the sky from a spot that had none), the park is lifted: starving on the surface while food sits parked for 15 min from a cave
  // is the Wave 17B chain. Same spot, or food still in the bag: the park holds (the loop detector's job: no thrash in place).
  const PARK_WAKE = new Set(['food'])
  const PARK_MOVED = 40
  const parkSpot = () => { const p = bot.entity.position; let sky = false; try { sky = !!S.skyVisible() } catch {} return { x: p.x, y: p.y, z: p.z, sky } }
  const wakeParked = (id) => {
    const pk = G.parked && G.parked[id]
    if (!pk || !PARK_WAKE.has(id) || G.cool[id] !== pk.until) return false
    try {
      if (bagFood() > 0) return false
      const p = bot.entity.position, moved = Math.hypot(p.x - pk.x, p.y - pk.y, p.z - pk.z)
      const surfaced = !pk.sky && !!S.skyVisible()
      if (moved <= PARK_MOVED && !surfaced) return false
      delete G.parked[id]; G.cool[id] = 0
      note(`${id}: parked at ${Math.floor(pk.x)},${Math.floor(pk.y)},${Math.floor(pk.z)}${pk.sky ? '' : ' (no sky)'}; now ${surfaced ? 'under the sky' : moved.toFixed(0) + ' blocks away'} with no food in the bag: the park is lifted`)
      return true
    } catch { return false }
  }

  // ---------- helpers ----------
  // the spot where the way up failed and one plain walk from there went nowhere: explore leaves it alone for a while (see explore())
  const STUCK_BELOW_MS = 3 * 60000
  const stuckBelow = () => {
    const s = G.exploreStuck, p = bot.entity && bot.entity.position
    return !!(s && p && Date.now() - s.at < STUCK_BELOW_MS && Math.hypot(p.x - s.x, p.y - s.y, p.z - s.z) < 3 && !S.skyVisible())
  }
  G.exploreStuckBelow = stuckBelow
  // what is overhead, for the journal: skyVisible() counts any full block, so a leaf canopy and a cave roof both read as 'no sky' and the result line must tell them apart
  const roofAbove = () => {
    const p = bot.entity.position, x = Math.floor(p.x), z = Math.floor(p.z), y0 = Math.floor(p.y)
    for (let dy = 2; dy <= 48; dy++) {
      let b = null; try { b = S.block(v(x, y0 + dy, z)) } catch { return 'unknown' }
      if (b && b.boundingBox === 'block') return `${b.name} at y${y0 + dy}`
    }
    return 'no full block within 48 blocks'
  }
  async function explore(hop = 32, { walkOnly = false } = {}) {
    walkOnly ||= inField()
    let below = false                                   // still underground after the way up failed: one plain local walk, not eight
    // never explore from underground: caves are where it drowned and suffocated; get to the sky first
    if (!S.skyVisible() && bot.entity.position.y < 64) {
      if (walkOnly) return false
      // the way up and the walk from here both failed moments ago at this very spot: neither is repeated yet (a short wait, a clean fail,
      // so the picker turns to a step that can work down here: eat, recover, the mine)
      if (stuckBelow()) { G.stepWhy = `still underground at ${S.flo ? S.flo(bot.entity.position) : bot.entity.position} with no way up and no walk from here; not retried for ${Math.round(STUCK_BELOW_MS / 60000)} min`; await S.wait(3000); return false }
      const from = { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z }
      const up = await (M.goSurface ? M.goSurface() : M.surface()); note('explore: surfaced first ' + JSON.stringify(up))
      // a climb that reached the sky, or moved the bot, returns as before. One that left the bot underground where it stood walks on from here:
      // at its shaft entry goSurface says 'already up' and moves nothing, and 'stuck' (no way up) moves nothing either. Returning at once made
      // every pass a no-op (the idle stall: 7 times in the journals in #391, and 'stuck' at y34 in the 04:00 journal, about 47 ms per pass)
      const now = bot.entity.position
      if (S.skyVisible() || Math.hypot(now.x - from.x, now.y - from.y, now.z - from.z) >= 0.8) return true
      // ...but only one walk, a plain one. The eight surface headings, each an escalating go-to of up to 160 s, from a cave with a roof
      // overhead made 'explore idle 1322s' (OzoGo444 at 985,34,2557 with 5 HP, 7 'standing still for 120s' flags), and the escalation
      // digs through the rock toward a surface point (no digging unless it is an agreed job)
      below = true
    }
    if (S.nightHold) { await S.wait(1500); return false }      // watchdog night guard: no outdoor wandering in the dark (4 deaths)
    if (S.isNight() && st.home) { note('explore: not at night'); await S.wait(1500); return false }   // 'stone: nothing in sight, exploring' walked it into the sea at night (18:42)
    if (!inField() && bot.entity.position.y > 55 && !S.skyVisible()) { const a = await M.ascend(40); note('boxed in: ascend ' + a.ok) }
    // walk to a new area along a rotating heading, avoiding oceans by trying other headings when the path fails
    let why = 'no path'
    const tries = below ? 1 : 8
    for (let i = 0; i < tries; i++) {
      S.check()
      const ang = (st.heading % 8) * Math.PI / 4
      const p = bot.entity.position
      let tx = Math.floor(p.x + Math.cos(ang) * hop), tz = Math.floor(p.z + Math.sin(ang) * hop)
      // leash (watchdog, deaths 4 and 5 were 100+ blocks from base with no armor): wander only within LEASH of the base, else walk back toward it
      // leash centre: home (the bed) if known, else the work zone centre (brain/state/zone.json); never the old base-world coordinates
      const zc = (S.zone && S.zone() && S.zone().workZone) || { x: p.x, z: p.z, r: 120 }
      const hm = st.home ? { x: st.home[0], z: st.home[2] } : zc
      const BX = hm.x, BZ = hm.z, LEASH = Math.min(90, zc.r || 90)
      if (Math.hypot(tx - BX, tz - BZ) > LEASH) {      // outside the leash: pick a random spot inside it instead (always a real walk, never an instant no-op)
        const a2 = Math.random() * Math.PI * 2, r2 = 15 + Math.random() * 40
        tx = Math.floor(BX + Math.cos(a2) * r2); tz = Math.floor(BZ + Math.sin(a2) * r2)
      }
      const x0 = bot.entity.position.x, z0 = bot.entity.position.z
      const r = await S.goto(new goals.GoalXZ(tx, tz), { dig: false, escalate: !walkOnly && !below, ms: 40000 })
      // near the target counts only when the walk moved the bot: a leash target lies 15-55 blocks from the zone centre, so it can be within 19 blocks
      // of a bot that never left its spot, and that walk passed as explored, so the stone hand-over was picked again in place (work order step-stone)
      const moved = Math.hypot(bot.entity.position.x - x0, bot.entity.position.z - z0)
      if (r.ok || (S.dist(v(tx, p.y, tz)) < hop * 0.6 && moved >= 0.8)) { note(`explored heading ${st.heading % 8}`); G.save(); return true }
      why = r.err || r.why || why
      st.heading = (st.heading + 1 + Math.floor(Math.random() * 3)) % 8
    }
    G.save()
    if (below && !S.skyVisible()) {
      const p = bot.entity.position
      G.exploreStuck = { at: Date.now(), x: p.x, y: p.y, z: p.z }
      G.stepWhy = `still underground after the way up failed; one plain walk from here went nowhere (${why}), the surface headings are not tried from under the rock; overhead: ${roofAbove()}`
      return false
    }
    G.stepWhy = `no heading walked in ${tries} tries, last: ${why}`      // the journal's result line says why the run walked nowhere
    return false
  }
  G.explore = explore

  // the loaded logs within 64 blocks, nearest first, that no walk has just failed to reach (S.ban on a failed walk, below)
  function logsToWalkTo() {
    let ps = []
    try { ps = FS.findBlocks(bot, { matching: S.blockIds(LOG_RE), maxDistance: 64, count: 60 }) } catch { return [] }
    const me = bot.entity.position
    return ps.filter(p => !S.banned(`b${p.x},${p.y},${p.z}`)).sort((a, b) => a.distanceTo(me) - b.distanceTo(me))
  }

  async function ensureWoodForTools() {
    const units = S.logs() * 4 + S.planks()
    if (units >= 24) return true
    // no pickaxe yet (this step runs only without one): an escalating walk digs the stone in the way by hand, which drops nothing (cannot_harvest) and runs two minutes a log
    const compareWood = process.env.AUTOPILOT_WOOD_CHOICE === 'on'
    const refused = new Set()
    const onProtected = tree => { for (const b of tree) refused.add(S.key(b.position)) }
    const chop = ms => S.chopTree(Math.ceil((24 - units) / 4) + 1, { compareWood, ms, escalate: false, digTerrain: false, onProtected })
    let got = await chop(150000)
    // S.chopTree cuts only the logs it can see from where the bot stands. With none in sight (underground, or the trees behind rock) this step walked nowhere
    // and failed in about 15 ms on every try (work order step-wood, after #409: "no log in sight"). So walk to the nearest loaded log, twice at most, and chop
    // there. A walk that does not reach the tree, or reaches it and cuts nothing, bans the logs within four blocks of it for 30 minutes, so no run repeats it.
    const walks = []
    // One candidate per trunk, at its lowest log (the wood-stock fix of #806 in plan.js, here for the wood step). The scan lists the logs
    // nearest to the bot first, so from a hillside the first log of a valley tree was its top: GoalNear(top, 3) never arrives from the
    // ground and ended as a partial walk or a timeout (live LAN 62616, Wave 11C). A trunk whose base a failed walk banned is not walked to
    // again through one of its higher logs: the ban covers the logs within four of the base, and the top of a tall trunk is further up.
    const baseOf = (p) => { let q = p; for (let i = 0; i < 40; i++) { const b = S.block(q.offset(0, -1, 0)); if (!b || !LOG_RE.test(b.name)) break; q = q.offset(0, -1, 0) } return q }
    const trunksOf = (cands) => {
      const seenBase = new Set(), out = []
      for (const p of cands) {
        const q = baseOf(p), k = `${q.x},${q.y},${q.z}`
        if (seenBase.has(k) || S.banned(`b${k}`)) continue
        seenBase.add(k); out.push(q)
      }
      return out
    }
    for (let w = 0; !got && w < 2; w++) {
      // A remembered protected tree can also suppress scouting. While short
      // of tool wood, try another loaded log within the same walk budget.
      if (S.chopWhy !== 'no log in sight' && !(refused.size && S.chopWhy === 'no unprotected tree in sight')) break
      if (refused.size && (!S.chopNatural || inField() || woodForTools(5))) break
      const cands = logsToWalkTo()
      const trunks = trunksOf(cands)
      const t = refused.size ? trunks.find(p => {
        // Aim only at a trunk base, never a higher log over a refused or banned base.
        if (refused.has(S.key(p)) || !S.inZone(p) || !isSoil(S.block(p.offset(0, -1, 0)))) return false
        const b = S.block(p)
        return b && LOG_RE.test(b.name) && !S.noDigAt(p, b.name) && !S.isEstablished?.(b) &&
          (!compareWood || require('./wood-choice').permitted(S, b))
      }) : trunks[0]
      if (!t) break
      const from = bot.entity.position.clone()
      const r = await S.goto(new goals.GoalNear(t.x, t.y, t.z, 3), { dig: false, ms: 45000, escalate: false })
      // A walk that moved and ended beside the trunk without meeting its goal (a trunk on a ledge) still has the wood in reach: the chopper
      // finds its own sightline. Not after a walk that did not move: the first chop above already looked from there.
      const moved = bot.entity.position.distanceTo(from) > 1
      if ((r && r.ok) || (moved && bot.entity.position.distanceTo(t) <= 5)) got = await chop(90000)
      if (!got) {
        for (const p of cands) if (p.distanceTo(t) <= 4) S.ban(`b${p.x},${p.y},${p.z}`, 30 * 60000)
        walks.push(`walk to the log at ${t.x},${t.y},${t.z} ${r && r.ok ? 'reached it and cut none' : 'ended: ' + ((r && (r.err || r.why)) || 'no path')}`)
      }
    }
    const ok = got > 0 || S.logs() * 4 + S.planks() >= 12
    // why a run got no wood: the journal's result line carries it (the fail line said only "fail", work order step-wood)
    G.stepWhy = ok ? null : `wood: ${S.chopWhy || 'no log cut'}${walks.length ? '; ' + walks.join('; ') : ''}`
    return ok
  }

  // the planks the wooden tools take, in the bag now (cost: 5 for a pickaxe or axe, 4 for a sword): a table, when none is in the bag or known, takes 4 more.
  // With no wood the crafts fail in about a second and the picker ran the step again and again (work order step-wooden-tools).
  function woodForTools(cost) {
    const units = S.logs() * 4 + S.planks()
    if (units < cost) return false
    return units >= cost + 4 || S.has('crafting_table') || !!knownTable(48)
  }

  // the stone tools take sticks (2 for a pickaxe or axe, 1 for the sword; two planks make four) and a table, in the bag or known within 48 blocks,
  // or four planks more for a new one. With neither the crafts fail in about a second and the picker ran the step again and again (work order step-stone-tools).
  function stoneForTools() {
    const units = S.logs() * 4 + S.planks()
    const sticks = S.count('stick') >= 2 ? 0 : 2
    if (units < sticks) return false
    return units >= sticks + 4 || S.has('crafting_table') || !!knownTable(48)
  }

  // ---------- bag room (live LAN 62616, Wave 11C: 0 of 36 slots free) ----------
  // With a full bag, stone-tools put its portable table down (one slot free), crafted the stone pickaxe into that very slot, and S.reclaim
  // broke the table and could not pick it up: the table was left on the ground, the next run asked for a new one with no log to make it, and
  // the step ping-ponged with coal, which failed at once ('the bag is full'). So a craft step is due only when the bag has room for what
  // one craft leaves in it, and a gather step only when what it gathers has a slot to go to.
  // The slots one craft of a tool (or a furnace) can fill: the item itself (tools and furnaces do not stack); a new stack of sticks when they
  // are made and the bag has none (two planks make four, the tool takes one or two); a new table when none is in the bag or known within
  // 48 (S.reclaim takes it back into the bag after this craft or a later one); a new stack of planks when they are cut from a log and the bag has none (a log makes four).
  // A portable table already in the bag needs no slot of its own: putting it down frees its slot, and that slot is free again to take it back
  // as long as nothing else filled it. A craft that uses up a whole stack frees a slot; that is not counted, so this errs toward room.
  function craftSlots({ sticks = 0, planks = 0 } = {}) {
    const newTable = !S.has('crafting_table') && !knownTable(48)
    const makeSticks = S.count('stick') < sticks
    const plankUse = planks + (makeSticks ? 2 : 0) + (newTable ? 4 : 0)
    let n = 1
    if (makeSticks && !S.has('stick')) n++
    if (newTable) n++
    if (plankUse > S.planks() && !S.planks()) n++
    return n
  }
  // the free bag slots; a bag that cannot be read holds no step back (fails open: the steps ran as before these guards)
  const bagFree = () => { try { const n = S.freeSlots(); return typeof n === 'number' && n >= 0 ? n : Infinity } catch { return Infinity } }
  // four free slots cover any one craft, so the table scan in craftSlots runs only for a nearly full bag
  const roomToCraft = (o) => { const free = bagFree(); return free >= 4 || free >= craftSlots(o) }
  // A full bag (no free slot) takes no log: the wood steps failed in 0 ms there (wood-stock 3 times in 8 min). S.chopTree also keeps one slot
  // spare (skills.js: it stops at freeSlots() <= 1), but a bag with exactly one free slot is left to the step's cooldown and the retry policy:
  // the tests autopilot-movement-waste ('early timber ... full') and autopilot.retry.wood ('full', 'storage freeing the second slot') pin it.
  const roomForLogs = () => bagFree() >= 1
  // coal stacks: a partial stack of coal in the bag takes more even with no free slot
  const roomForCoal = () => bagFree() >= 1 || S.items().some(i => i.name === 'coal' && i.count < 64)
  // the tool recipes (planks and sticks each craft takes)
  const TOOL_COST = { pickaxe: { planks: 3, sticks: 2 }, axe: { planks: 3, sticks: 2 }, sword: { planks: 2, sticks: 1 } }

  async function goDownMine(targetY, ores, len = 40, stopFn = null) {
    // staircase to targetY, then a tunnel mining visible ores; returns true if anything was mined or length done
    if (Math.floor(bot.entity.position.y) > targetY) {
      const d = await M.descend(targetY)
      note(`descend -> y=${d.y} ${d.ok ? 'ok' : d.reason}`)
      if (!d.ok && d.y > targetY + 6) return false
    }
    let total = 0
    for (let leg = 0; leg < 4; leg++) {
      const dirIdx = Math.floor(Math.random() * 4)
      const r = await M.tunnel(dirIdx, len, { targets: ores, stop: stopFn })
      note(`tunnel dir ${dirIdx}: ${r.len} blocks, mined ${r.mined}, ${r.reason}`)
      total += r.mined
      if (stopFn && stopFn()) return true
      if (r.reason === 'full') return true
    }
    return total > 0
  }

  async function hideForNight() {
    // 1x2 hole with a roof: dig down 2, stand there, place a block over the head
    note('hiding for the night')
    const p = S.flo(bot.entity.position)
    for (let i = 0; i < 2; i++) { const b = S.block(S.flo(bot.entity.position).offset(0, -1, 0)); if (!b || !(await S.digBlock(b))) break; await S.wait(500) }
    const mat = ['dirt', 'cobblestone', 'stone', 'netherrack'].find(n => S.has(n))
    if (mat) {
      const above = S.flo(bot.entity.position).offset(0, 2, 0)
      const ref = S.block(above.offset(1, 0, 0)) // place against a side block if solid else skip
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const r = S.block(above.offset(dx, 0, dz)); if (r && S.solid(r)) { await S.placeAgainst(r, v(-dx, 0, -dz), mat); break }
      }
    }
    const t0 = Date.now()
    while (S.isNight() && Date.now() - t0 < 240000) { S.check(); await S.wait(2000) }
    return true
  }

  // ---------- the steps ----------
  const steps = [
    // hurt with a hunger bar under 18 does not heal at all: eat then too, and bake bread from carried wheat when there is no food
    // (17:25-17:40 OzoGo444 sat at 2 hp, food 15-16, 11 wheat in the bag and nothing to eat)
    { id: 'eat', need: () => (bot.food <= 14 || (bot.health < 14 && bot.food < 18)) && (S.foodPoints() > 0 || S.count('wheat') >= 3) && !S.hostilesNear(5).length, run: async () => {
      if (S.foodPoints() <= 0 && S.count('wheat') >= 3) await S.craft('bread', Math.min(4, Math.floor(S.count('wheat') / 3))).catch(() => false)
      let ate = 0; for (let i = 0; i < 3 && bot.food < 19 && S.foodPoints() > 0; i++) { if (!(await S.eat())) break; ate++; await S.wait(300) } return ate > 0 } },

    { id: 'recover', need: () => process.env.AUTO_RECOVER === '1' && st.death && Date.now() - st.death.t < 8 * 60000 && !st.death.done, run: async () => {
      const d = st.death; note(`recovering items at ${d.x},${d.y},${d.z}`)
      const r = await S.goto(new goals.GoalNear(d.x, d.y, d.z, 3), { dig: true, ms: 90000 })
      await S.pickup(12, 15000)
      d.done = true; G.save(); return true } },

    { id: 'cook', need: () => S.rawFood() >= 2 && S.fuelPlan() && (S.has('furnace') || furnaceNear(32)), cool: 120000, run: async () => {
      for (const n of RAW_MEAT) { const c = S.count(n); if (c >= 1) { const got = await S.smelt(n, c); note(`cooked ${n} x${got}`) } }
      return true } },

    // --- wood & wooden tools ---
    { id: 'wood', need: () => tier('pickaxe') < 1 && S.logs() * 4 + S.planks() < 24 && roomForLogs(), cool: 20000, run: async () => { const ok = await ensureWoodForTools(); return ok } },   // no random exploring for wood: wood-stock walks to remembered trees },
    { id: 'wooden-tools', need: () => { const first = tier('pickaxe') < 1 || tier('axe') < 1; return (first || !S.items().some(i => /_sword$/.test(i.name))) && woodForTools(first ? 5 : 4) &&
      roomToCraft(TOOL_COST[tier('pickaxe') < 1 ? 'pickaxe' : tier('axe') < 1 ? 'axe' : 'sword']) }, run: async () => {
      let ok = true
      // why a run failed (G.stepWhy, the journal's result line): the tool that was not made and the wood the bag held. The journal had only "fail" (work order step-wooden-tools)
      const short = []
      // each craft checks the bag room again: the tool made before it took a slot (Wave 11C: the table left on the ground)
      const make = async (kind) => {
        if (!roomToCraft(TOOL_COST[kind])) { short.push(`wooden ${kind} (no bag room: ${S.freeSlots()} free, ${craftSlots(TOOL_COST[kind])} needed)`); return false }
        const c = await S.craft('wooden_' + kind, 1); if (!c) short.push('wooden ' + kind); return c
      }
      if (tier('pickaxe') < 1) { const c = await make('pickaxe'); ok = c && ok }
      if (tier('axe') < 1) { const c = await make('axe'); ok = c && ok }
      if (!S.items().some(i => /_sword$/.test(i.name))) { const c = await make('sword'); ok = c && ok }
      if (!ok) G.stepWhy = `wooden tools not made: ${short.join(', ')}; bag ${S.logs()} logs, ${S.planks()} planks, ${S.count('stick')} sticks, table in bag ${S.has('crafting_table')}, table known within 48 ${!!S.knownTable(48)}`
      if (tier('pickaxe') >= 1) milestone('wood-pick', 'Got my first pickaxe.')
      return ok } },

    // --- stone & stone tools ---
    { id: 'stone', need: () => (tier('pickaxe') < 2 || tier('axe') < 2 || !S.has('furnace')) && S.count(cobbleRe) < 14 + (S.has('furnace') ? 0 : 8), cool: 30000, run: async () => {
      const want = 24 - S.count(cobbleRe)
      let got = await S.gather(stoneSrc, want, { radius: 40, ms: 120000 })
      if (got < 4) {
        // nothing in sight: dig a staircase down; the cells themselves give cobble
        const y0 = Math.floor(bot.entity.position.y)
        await M.descend(y0 - 10, { maxSteps: 14 })
        got += 1
      }
      return S.count(cobbleRe) >= 8 ? true : 'explore' } },
    { id: 'stone-tools', need: () => {
      const stock = largestStoneSupply(3)
      return ((stock >= 3 && (tier('pickaxe') < 2 || tier('axe') < 2)) || (stock >= 2 && needsSword())) && stoneForTools() &&
        roomToCraft({ sticks: tier('pickaxe') < 2 || tier('axe') < 2 ? 2 : 1 })
    }, run: async () => {
      let ok = true
      // each craft checks the bag room again: the tool made before it took a slot, and the next craft put the portable table down into
      // a bag with no slot left to pick it up (Wave 11C: the stone pickaxe filled the table's slot and the table stayed on the ground)
      const noRoom = []
      const make = async (kind) => {
        if (!roomToCraft({ sticks: TOOL_COST[kind].sticks })) { noRoom.push(`stone ${kind}`); return false }
        return S.craft('stone_' + kind, 1)
      }
      if (tier('pickaxe') < 2) ok = (await make('pickaxe')) && ok
      if (tier('axe') < 2) ok = (await make('axe')) && ok
      if (needsSword()) ok = (await make('sword')) && ok
      if (noRoom.length) G.stepWhy = `not made for want of bag room: ${noRoom.join(', ')} (${S.freeSlots()} free)`
      if (tier('pickaxe') >= 2) milestone('stone-pick', 'Stone tools done.')
      return ok } },
    { id: 'furnace', need: () => !S.has('furnace') && largestStoneSupply(8) >= 8 && !furnaceNear(48) && roomToCraft(), run: async () => (await S.craft('furnace', 1)) } ,

    // --- food ---
    { id: 'food', need: () => S.foodPoints() + S.rawFood() * 3 < 14 && bot.food < 17, cool: 45000, run: async () => {
      // deep underground with no home (Wave 17B: y 23, no sky): no passive animal lives down here, and with no home G.step's own climb for
      // SURFACE steps (it needs st.home) never ran. Up first; still below after that, the run fails with the reason instead of hunting the dark.
      // Not at dusk or night: out of a cave into the dark with no home and no food is how it died (05:58)
      if (!st.home && !inField() && deepBelow()) {
        const y = Math.floor(bot.entity.position.y)
        if (darkOrDusk()) { G.stepWhy = `food: underground (y ${y}, no sky) with no home and no animal down here; dark outside, not climbing out into the night`; return false }
        let up = null
        try { up = M.goSurface ? await M.goSurface() : M.surface ? await M.surface() : 'no way up known' } catch (e) { if (S.isAbort(e) || (e && e.name === 'StepTimeout')) throw e; up = 'error: ' + (e && e.message) }
        note(`food: underground at y ${y} with no home, up first (${upText(up)})`)
        if (deepBelow()) { G.stepWhy = `food: underground (y ${y}, no sky) with no home and no animal down here; the way up (${upText(up)}) left it at ${here()}`; return false }
      }
      const a = S.animals(Object.keys(PASSIVE_FOOD), 110).filter(e => !S.inZone || S.inZone(e.position))
      if (!a.length) {
        if (bot.food <= 10) return 'explore'
        // not hungry yet: let the other processes (farm, mine) run instead of wandering. The reason is for the journal only: it never changes the step
        try { G.stepWhy = foodWhy() } catch { /* a telemetry error must not break the step */ }
        return false
      }
      // a run passes only when the bag gained food. S.kill answers nothing: it chases for up to 25 s and gives up quietly, and counting each
      // chase as a hunt made an unreachable cow a pass, four passes in a row with an unchanged bag and the 15-min park (Wave 17B, no reason logged)
      const bag0 = bagFood(), kills0 = killCount(), hunted = []
      for (let i = 0; i < 4 && a[i]; i++) { await S.kill(a[i]); hunted.push(a[i].name); if (S.rawFood() + S.foodPoints() / 3 >= 8) break }
      if (bagFood() > bag0) return true
      // no kill count (a skills layer that keeps none): the bag alone cannot tell a kill from a miss, so the hunt passes as it always did
      if (kills0 == null) return hunted.length > 0
      const killed = killCount() - kills0
      G.stepWhy = `food: hunted ${hunted.length} (${hunted.join(', ')}), ${killed} killed, no food gained${killed ? ' (the drop not picked up)' : ' (out of reach or got away)'}; bag ${S.foodPoints()} food points and ${S.rawFood()} raw meat, food ${bot.food} at ${here()}`
      return false } },

    // --- coal ---
    // with a home, fuel is charcoal and the coal the iron tunnels pass; this step dug its own holes down next to home into the flooded caves
    { id: 'coal', need: () => !st.home && tier('pickaxe') >= 1 && S.count(/^(coal|charcoal)$/) < 6 && !S.skipCoal && roomForCoal(), cool: 120000, run: async () => {
      // plain walks only: a visible ore no plain path reaches was walked to by nav's escalation, which digs and pillars for up to two minutes
      // per go-to and idled the step (work order step-coal). Such ore is left to the underground fallback below
      let got = await S.gather(/^coal_ore$/, 6, { radius: 40, ms: 100000, escalate: false })
      if (S.count(/^(coal|charcoal)$/) >= 4) return true
      // none in sight: go underground for it (coal is common between y 30 and 60)
      const y = Math.floor(bot.entity.position.y)
      const ok = await goDownMine(Math.min(y, 52) - 2 > 30 ? Math.min(y - 12, 48) : y, /^(coal_ore|deepslate_coal_ore)$/, 30, () => S.count(/^coal$/) >= 8)
      return ok } },
  ]

  G.steps = steps

  // ---------- decide & run ----------
  // (restock too: walking out to the chests by night got OzoGo444 shot by a skeleton, 23:34)
  const DAWN_SKIP = new Set(['iron', 'light-mine', 'wood', 'stone', 'explore', 'whimsy'])
  const NIGHT_SKIP = new Set(['restock', 'reset-restock', 'wood-stock', 'scout', 'hunt-memory', 'food', 'grove', 'seeds', 'farm', 'tend', 'fish', 'string', 'berries', 'harvest', 'tidy', 'pursue'])
  // tool-kit, iron-smelt, furnace and cook walk to a table or furnace at home: from the mine that walk is up the shaft first. At 03:15
  // tool-kit went for the table 49 blocks straight above the tunnel, the escalating go-to pillared up through an aquifer and the bot drowned
  const SURFACE = new Set(['tool-kit', 'iron-smelt', 'furnace', 'cook', 'harvest', 'berries', 'tend', 'seeds', 'farm', 'grove', 'light-home', 'tidy', 'wood-stock', 'scout', 'hunt-memory', 'food', 'fish', 'storage', 'stash', 'restock', 'night-home', 'rebed', 'take-cover', 'wood'])
  // the assistant's routine: keep itself alive and equipped, keep the base fed, lit, stocked and tidy; no mining trips, no exploring, no long goals
  const ASSISTANT_STEPS = new Set(['eat', 'take-cover', 'rebed', 'recover', 'cook', 'night-home', 'restock', 'reset-restock', 'tool-kit', 'site-work', 'mob-farm', 'harvest', 'berries', 'tend', 'seeds', 'wooden-tools', 'stone-tools', 'furnace', 'torches', 'wood-stock', 'storage', 'stash', 'grove', 'light-home', 'tidy', 'wear', 'shield'])
  const BRIEF = require('../memory/brief')
  // The plain picker, as it always was: the first unmet step that is not cooling down, with the brief's one step brought forward. G.pick below is this, and only
  // when missions are switched on (brain/autopilot/missions.js) and one is active does it look at the result. opts.exclude: step ids to treat as not wanted (the mission layer's re-pick).
  G.briefJump = null
  const pickCtx = (opts = {}) => {
    const exclude = opts.exclude || null
    const t = Date.now()
    const slowNeed = []
    // trips away from home are day work: woken in the night, the bot went for wood 30 blocks out and died to the mobs there (16:19).
    // At night it stays with what can be done at home (crafting, smelting, storage, the shaft, lighting close by).
    const night = S.isNight() && !!st.home
    // dawn too (time 22000-1800): the night's skeletons still stand in the forest shade. OzoGo444 went for wood 70 blocks out and to its
    // far mine at sunrise and died to arrows three times (14:04, 15:21, 15:33); trips away wait until the sun is well up
    const tod = (bot.time && bot.time.timeOfDay) || 6000, dawn = !!st.home && (tod >= 22000 || tod < 1800)
    // role (bot profile, falling back to brain/state/role.json, per bot): Walter 2026-11-04: Smeo444 is a personal assistant on a fixed routine (base upkeep and his
    // chat requests); OzoGo444 is the hillclimber with the full step list. Missing file = hillclimber.
    if (Date.now() - (G.roleAt || 0) > 10000) { G.roleAt = Date.now(); try { const pr = api.profile ? api.profile.get() : JSON.parse(require('fs').readFileSync(api.statePath('role.json'), 'utf8')); G.role = pr.role || 'hillclimber'; G.roleSteps = Array.isArray(pr.steps) ? new Set(pr.steps) : null } catch { G.role = 'hillclimber'; G.roleSteps = null } }
    const assistant = G.role === 'assistant'
    // the dawn brief (brain/memory): null without a fresh one, and then nothing below differs from the plain list
    const brief = BRIEF.active(G.brief, { now: t, day: bot.time && bot.time.day })
    const held = []                                                      // steps that wanted to run and were held by the retry policy, in list order (#445)
    const eligible = (s) => {
      if (exclude && exclude.has(s.id)) return false
      if (solo.separateJobs.has(s.id) && inField()) return false
      if ((night || dawn) && G.role !== 'assistant' && (NIGHT_SKIP.has(s.id) || DAWN_SKIP.has(s.id))) return false
      if (night && NIGHT_SKIP.has(s.id)) return false
      if (assistant && !(G.roleSteps || ASSISTANT_STEPS).has(s.id)) return false
      if (brief && brief.held.has(s.id) && !BRIEF.UNHOLDABLE.has(s.id)) return false       // on hold in today's brief (never a survival step, never free time)
      let need = false
      const nt = Date.now()
      try { need = !!s.need() } catch (e) { log('GOAL_NEED_ERR', `${s.id}: ${e.message}`) }
      if (Date.now() - nt > 500) log('SLOW', `need() of ${s.id} took ${Date.now() - nt} ms`)
      if (!need || !allowed(s.id)) return false
      // the retry policy (#445): the last attempt failed and nothing it depended on has changed since (a held step is never a survival step or free time; see retries.js).
      // Asked before the cooldown, so the distinct approach for a held step can start at once instead of after its cooldown.
      if (G.retry && !URGENT.has(s.id)) { let b = null; try { b = G.retry.blocks(s.id) } catch { b = null } if (b) { if (!held.includes(s)) held.push(s); return false } }
      if ((G.cool[s.id] || 0) > t && !wakeParked(s.id)) return false
      // committed to a step that the picker keeps leaving for this one (A,B,A,B): let it finish before this one comes back
      // (a committed step that the retry policy holds does not want to run: the other one is not kept waiting for it)
      if (G.commit.skips(s.id, (id) => { const b = steps.find(x => x.id === id); return b && allowed(id) && (G.cool[id] || 0) <= t && !((night || dawn) && G.role !== 'assistant' && (NIGHT_SKIP.has(id) || DAWN_SKIP.has(id))) && !(G.retry && G.retry.holds(id)) && b.need() })) return false
      return true
    }
    return { t, night, dawn, assistant, brief, eligible, held }
  }
  // The retry policy's two distinct approaches (#445), for a step it holds that would otherwise have been picked: first the step that supplies what the failure named
  // (a pickaxe, planks, room in the bag), else one walk somewhere new for failures that depend on place. Never over a survival step or the bot's free time; null = no change.
  const retryAdjust = (first, held, eligible) => {
    if (!G.retry || !held.length) return first
    try {
      const keep = (x) => x && (URGENT.has(x.id) || BRIEF.SURVIVAL.has(x.id) || x.id === 'whimsy')
      if (keep(first)) return first
      for (const id of G.retry.promoted()) { const s = steps.find(x => x.id === id); if (s && s !== first && !keep(s) && eligible(s)) return s }
      const ap = G.retry.approachFor(held[0].id)
      if (ap && allowed(ap.id)) return ap
    } catch (e) { try { G.retry.fault(e) } catch {} }
    return first
  }
  const withPickScope = (fn) => {
    if (G._pickScope) return fn()
    G._pickScope = {}
    try { return fn() } finally { G._pickScope = null }
  }
  const plainPick = (opts = {}) => withPickScope(() => {
    const { brief, eligible, held } = pickCtx(opts)
    G.briefJump = null
    let first = null
    for (const s of steps) if (eligible(s)) { first = s; break }
    first = retryAdjust(first, held, eligible)
    // An isolated development trial can supply a focus without a model brief.
    // The same eligibility, survival and free-time checks still decide the pick.
    const trial = solo.trial() && G.role === 'hillclimber'
    if ((!brief && !trial) || !first || BRIEF.SURVIVAL.has(first.id) || (trial && URGENT.has(first.id))) return first
    // The brief may bring one step forward: the bot's free time (once a day, its own slot) or a focus step. Only a step that wants to run anyway
    // (its own need() is true), and never while a survival step is waiting anywhere in the list.
    const focus = brief ? brief.focus : ['project-solo']
    const forward = [steps.find(x => x.id === 'whimsy'), ...focus.map(id => steps.find(x => x.id === id))].filter(Boolean)
    const jump = forward.find(s => s === first || eligible(s))
    if (!jump || jump === first) return first
    if (steps.some(s => (BRIEF.SURVIVAL.has(s.id) || (trial && URGENT.has(s.id))) && eligible(s))) return first
    if (G.briefPick !== jump.id) { G.briefPick = jump.id; note(`brief: ${jump.id} first (${jump.id === 'whimsy' ? 'free time' : 'focus'}), ahead of ${first.id}`) }
    G.briefJump = jump.id
    return jump
  })
  G.pickPlain = plainPick
  G.survivalDue = () => withPickScope(() => {
    const { eligible } = pickCtx()
    return steps.some(s => (URGENT.has(s.id) || BRIEF.SURVIVAL.has(s.id)) && eligible(s))
  })
  G.pick = () => withPickScope(() => {
    const first = plainPick()
    const mi = G.mission
    if (!mi) return first
    let on = false; try { on = mi.enabled() } catch { on = false }
    if (!on) return first
    // fail open: whatever goes wrong in the mission layer, the picker's own answer runs (three errors in a row switch the layer off for the session)
    try {
      const out = mi.steer(first, { pick: plainPick, eligible: (s) => pickCtx().eligible(s), info: () => { const c = pickCtx(); return { night: c.night, dawn: c.dawn } } })
      mi.faults = 0
      return out && !allowed(out.id) ? first : out
    } catch (e) { try { mi.fault(e) } catch {} return first }
  })
  // the step ids this bot's role may run: what a brief is allowed to name
  G.stepIds = () => steps.filter(s => G.role !== 'assistant' || (G.roleSteps || ASSISTANT_STEPS).has(s.id)).map(s => s.id)

  G.step = async () => {
    G.stepWhy = null                                    // a step that fails may say why (plan.js wood-stock): none carries over to the next step
    const s = G.pick()
    if (!s) {
      // No idle lighting, escalating trip home or exploratory dig between
      // placements. Sleep and free time still go through the picker above.
      if (inField() && !(S.isNight() && st.home)) { G.lastStep = 'project-wait'; await S.wait(1000); return }
      // idle: in the dark, wandering is how it drowned and got shot (PATTERNS). At night stay at home; by day explore on the surface only.
      if (S.isNight() && st.home) {
        G.lastStep = 'home'
        const h = v(st.home[0], st.home[1], st.home[2])
        // out of the mine by its own stairs first: straight for home from y38 the escalating walk went under the sea at y48 (11:23-11:39,
        // 16 minutes, the same place it drowned at 06:55)
        if (!inField() && S.dist(h) > 4 && G.role !== 'assistant' && bot.entity.position.y < h.y - 6 && !S.skyVisible() && M.goSurface) { const up = await M.goSurface(); note('nothing to do at night: up from the mine first (' + up + ')') }
        if (S.dist(h) > 4) { note('nothing to do at night: going home'); const t0 = Date.now(); const w = await S.goto(new goals.GoalNear(h.x, h.y, h.z, 2), { dig: false, ms: 60000 }); stepEnd('home', w && w.ok ? 'ok' : 'fail', t0) }
        await S.wait(5000)
        return
      }
      // down in its own mine with the iron step only cooling down: wait there, not walk the 100 blocks home to light ground and back
      // (09:11, after a tunnel at y21 under 213,-388)
      { const ir = steps.find(x => x.id === 'iron')
        if (ir && G.role !== 'assistant' && st.mine && bot.entity.position.y < 56) { let ok = false; try { ok = !!ir.need() && !(G.retry && G.retry.holds('iron')) } catch {} if (ok) { G.lastStep = 'iron'; await S.wait(5000); return } } }
      // idle by day: extend the lit area around home (dark ground is where the creepers and skeletons come from) before wandering off
      const lh = steps.find(x => x.id === 'light-home')
      // (only when the step's own need() holds: 16 torches, near home, rest over. At 8-13 torches its routine places nothing and only computed,
      // and clearing its rest timer made that pass repeat every minute while idle)
      let lhReady = false; if (lh && G.role !== 'assistant' && st.home) { try { lhReady = !!lh.need() } catch {} }
      if (lhReady && Date.now() - (G.idleLightAt || 0) > 60000) { G.idleLightAt = Date.now(); G.lastStep = 'light-home'; note('nothing to do: lighting more ground around home'); S.stepDeadline = Date.now() + 150000; try { await lh.run() } catch (e) { if (S.isAbort(e)) throw e } finally { S.stepDeadline = 0 } return }
      // dark (or dusk) with no home: no bed to sleep in, no shelter to go to, and the picker's night rules are off (they need a home). Wandering now
      // walked it about 230 blocks into the dusk with 0 food and no bed, and a zombie killed it (Wave 17B, 05:58). It waits out the dark where it is;
      // the steps that still want to run (eat, food in sight, crafting) are picked as before, this is only the idle fallback
      if (darkWithNoHome() && G.role !== 'assistant') {
        if (G.lastStep !== 'night-wait') note(`nothing to do at night (no home): waiting out the dark at ${here()}, not exploring`)
        G.lastStep = 'night-wait'
        await S.wait(5000)
        return
      }
      // Only the daytime fallback can offer a gap to the optional board client.
      if (api.offerTeaching?.(S.ctx)) return
      // random exploring kept walking it into the sea (drowned, 06:34) and caves: with a home, idle time is spent there, not wandering
      if (st.home) { G.lastStep = 'home'; const h = v(st.home[0], st.home[1], st.home[2]); if (S.dist(h) > 6) { note('nothing to do: back home'); const t0 = Date.now(); let w; if (G.enterShelter && st.shelterDoor && G.role !== 'assistant') w = await G.enterShelter(); else w = await S.goto(new goals.GoalNear(h.x, h.y, h.z, 3), { dig: false, ms: 60000 }); stepEnd('home', w && w.ok ? 'ok' : 'fail', t0) } await S.wait(4000); return }
      if (G.role === 'assistant') { G.lastStep = 'home'; await S.wait(5000); return }
      note('nothing to do: exploring')
      G.lastStep = 'explore'
      // the run reports its outcome as the routine steps do (the journal's result line): ok when a walk arrived, fail (with its reason) when none did
      const t0 = Date.now(); let out = 'error'
      try { out = (await explore()) ? 'ok' : 'fail' } catch (e) { out = S.isAbort(e) ? 'aborted' : 'error'; throw e } finally { stepEnd('explore', out, t0) }
      // (not when explore has just found no way up and no walk from this spot: the same climb again right away is the same failure)
      if (!S.skyVisible() && !stuckBelow()) { const up = await (M.goSurface ? M.goSurface() : M.surface()); note('explore ended underground: surfaced ' + up) }
      return
    }
    G.lastStep = s.id
    if (!s.synthetic) { const cm = G.commit.note(s.id); if (cm) note(`commitment: ${cm.over} and ${s.id} keep re-arming each other; staying with ${s.id} until it is done (at most ${Math.round((cm.until - cm.since) / 60000)} min)`) }
    S.progress(s.id)
    note(`step ${s.id}`)
    let r
    // loop detector (general, any step): the same step picked 4 times in a row while the bag did not change = no progress; park that step for 15 min
    // for the food step the place counts too (PARK_WAKE): a run down a cave and a run up under the sky are not the same attempt, and runs 40
    // blocks apart are not one stuck spot (Wave 17B: 4 runs underground parked food for the surface too)
    const placeBound = PARK_WAKE.has(s.id)
    const sig = S.items().map(i => i.name + i.count).sort().join(',') + (placeBound ? (deepBelow() ? '|below' : '|up') : '')
    const at = placeBound ? parkSpot() : null
    G.picks = (G.picks || []).concat([{ id: s.id, sig, at }]).slice(-4)
    // (steps whose work does not show in the bag are exempt: the mob farm's kills go into the farm's own chest; it was parked 15 min
    // with mobs dropping, 08:09)
    const NOBAG = new Set(['mob-farm', 'shelter', 'light-home', 'night-home', 'take-cover'])
    const samePlace = (p) => !at || !p.at || Math.hypot(p.at.x - at.x, p.at.y - at.y, p.at.z - at.z) <= PARK_MOVED
    if (!s.synthetic && !NOBAG.has(s.id) && G.picks.length === 4 && G.picks.every(p => p.id === s.id && p.sig === sig && samePlace(p))) {
      G.cool[s.id] = Date.now() + 15 * 60000; G.picks = []
      // where it was parked: wakeParked lifts the park once the bot is elsewhere with nothing to eat
      if (placeBound) { G.parked = G.parked || {}; G.parked[s.id] = { ...at, until: G.cool[s.id] } }
      note(`loop: ${s.id} ran 4 times with no change in the bag, parked for 15 min`)
      stepEnd(s.id, 'parked')
      return
    }
    // provisional cooldown: a step that gets aborted halfway (preempted, watchdog kick, restart) must not be re-picked at once, or it loops forever
    if (s.cool) G.cool[s.id] = Date.now() + Math.min(180000, s.cool)
    S.stepDeadline = Date.now() + (s.budget || 240000)
    // surface work picked while the bot is down the mine: walk up the shaft first (a harvest picked at y20 tried to dig straight up to the
    // field and was aborted every time; 34 ripe wheat went uncut)
    if (!inField() && SURFACE.has(s.id) && st.home && bot.entity.position.y < st.home[1] - 10 && !S.skyVisible()) {
      let up = null
      const failStep = (out, why) => { note(why); G.failedCount = (G.failedCount || 0) + 1; G.fails[s.id] = (G.fails[s.id] || 0) + 1; G.cool[s.id] = Date.now() + Math.min(300000, (s.cool || 15000) * G.fails[s.id]); note(`${s.id} failed x${G.fails[s.id]}`); S.stepDeadline = 0; stepEnd(s.id, out, tUp); G.save() }
      const tUp = Date.now()
      // the time box ends the way up like it ends the step itself: moving on, the step cooled (it used to leave through the picker's error path with no result line)
      try { up = await (M.goSurface ? M.goSurface() : M.surface()) } catch (e) { if (e && e.name === 'StepTimeout') { failStep('timeout', `${s.id}: time budget used up on the way up, moving on`); return } throw e }
      note(`${s.id}: up from the mine first (${typeof up === 'string' ? up : JSON.stringify(up)})`)
      // Still underground after the way up failed (goSurface answers 'stuck' or the surface walk returns false): this step's own work is at home (a table, a furnace, the
      // fields), and run() from here is a walk with no path (the tool-kit noPath loop, 2026-12-12). The picker gets the bot back with the step cooled; never for a survival step.
      const climbed = up === true || (typeof up === 'string' && /^(already up|via |dug:)/.test(up))
      if (!climbed && !S.skyVisible() && !URGENT.has(s.id) && !BRIEF.SURVIVAL.has(s.id) && bot.entity.position.y < st.home[1] - 10) {
        failStep('fail', `${s.id}: still in the mine after the way up (${typeof up === 'string' ? up.slice(0, 60) : JSON.stringify(up)}), not starting its work from here`); return
      }
    }
    if (!s.synthetic) { try { if (G.retry) G.retry.begin(s.id) } catch { /* fail open */ } }
    const t0 = Date.now(); let out = null
    if (probe && (s.id === 'wood' || s.id === 'wood-stock')) {
      try { S.woodProbe = probe(s.id) } catch {}
    }
    try { r = await s.run() } catch (e) {
      if (e && e.name === 'StepTimeout') { note(`${s.id}: time budget used up, moving on`); r = false; out = 'timeout' }
      else if (S.isAbort(e)) { out = 'aborted'; stepEnd(s.id, out, t0); throw e }
      else { log('GOAL_ERR', `${s.id}: ${e.stack || e.message}`); r = false; out = 'error' }
    } finally {
      S.stepDeadline = 0
      if (S.woodProbe) {
        try { S.woodProbe.finish(out || (r ? 'ok' : 'fail')) } catch {}
        delete S.woodProbe
      }
    }
    // A verified empty return for food interrupts extraction. Keep the
    // provisional cooldown and prior failures without charging a new one.
    if (s.id === 'iron' && r === 'retreated') {
      stepEnd(s.id, 'aborted', t0)
      G.save()
      return
    }
    stepEnd(s.id, out || (r === 'explore' ? 'explore' : r ? 'ok' : 'fail'), t0)
    // a hand-over to explore is judged by its walk: one that got somewhere passes (picked again in 2 s); one that walked nowhere fails like any
    // failed run, so its cooldown grows. Counted as a pass, a stuck explore re-picked the food step every 2 s (autopilot-stalled:food, smeo 16:04)
    let handover = r === 'explore'
    // ...but not into the dark with no home: the hand-over is the same wander as the idle fallback's (Wave 17B). A failed run, with the reason
    if (handover && darkWithNoHome()) { handover = false; r = false; G.stepWhy = `${s.id}: nothing in sight, and dark outside with no home: not exploring into the night (at ${here()})`; note(G.stepWhy) }
    if (handover) { note(`${s.id}: nothing in sight, exploring`); r = !!(await explore()) }
    if (handover && r) G.cool[s.id] = Date.now() + 2000
    else if (!r) { G.failedCount = (G.failedCount || 0) + 1; G.fails[s.id] = (G.fails[s.id] || 0) + 1; G.cool[s.id] = Date.now() + Math.min(300000, (s.cool || 15000) * G.fails[s.id]); note(`${s.id} failed x${G.fails[s.id]}`) }
    else { G.done = (G.done || 0) + 1; G.fails[s.id] = 0; if (s.cool) G.cool[s.id] = Date.now() + 1000 }
    G.save()
  }

  const onDeath = () => { const p = bot.entity.position; st.death = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z), t: Date.now(), done: false }; G.save(); note('DIED') }
  bot.on('death', onDeath)
  G.dispose = () => { bot.removeListener('death', onDeath); try { G.mission && G.mission.dispose() } catch {} try { G.retry && G.retry.dispose() } catch {} }

  // Persistent missions (#444, docs/MISSIONS.md): opt-in and bounded; with the flag off this changes nothing. Own modules are re-read on a hot reload here
  // (index.js re-reads only its own FILES list).
  try { for (const f of ['./mission', './missions']) delete require.cache[require.resolve(f)]; G.mission = require('./missions')(G, S, api, log, { urgent: URGENT, M }) } catch (e) { G.mission = null; log('MISSION_LOAD_ERR', e.message) }
  // The retry policy (#445, docs/RETRY.md): off unless AUTOPILOT_RETRY=on|shadow (or brain/state/retry-on|retry-shadow); with it off nothing is read, held or written.
  try { for (const f of ['./retry', './retries']) delete require.cache[require.resolve(f)]; G.retry = require('./retries')(G, S, api, log, { urgent: URGENT, M }) } catch (e) { G.retry = null; log('RETRY_LOAD_ERR', e.message) }

  return G
}
