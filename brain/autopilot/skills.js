// brain/autopilot/skills.js: the body skills of the self-playing bot (walk, dig, craft, smelt, hunt, tunnel).
// Survival-legit: blocks are only chosen when a player standing here could see them (clear ray from the eye); nothing is found "through" stone.
// Digging/placing is allowed here (Walter started a fresh world and asked the bot to play on its own).
const { Vec3 } = require('vec3')
const { Movements, goals } = require('mineflayer-pathfinder')
const los = require('../los')
const { holderOf, markPlacing } = require('../reflexes')
const { isSoil } = require('../treefarm/trees')

const AIR = /^(air|cave_air|void_air)$/
const WATERISH_RE = /^(water|bubble_column|kelp|kelp_plant|seagrass|tall_seagrass)$/
const SCULK_RE = /^sculk|^reinforced_deepslate/
const { LOG_RE, WOOD_SPECIES, CHARCOAL_LOGS } = require('./timber')
const { toolFor } = require('../motor/tooltier')
const PLANK_RE = /_planks$/
const ORE_RE = /_ore$/
const CANT_BREAK = /planks|brick|glass|_door|fence|slab|stairs|chest|barrel|furnace|_bed$|crafting_table|_wall$|lantern|banner|sign|bookshelf|rail|obsidian|bedrock|spawner|torch|ladder|scaffolding|sea_lantern|beacon|shulker|anvil|enchanting|brewing|cauldron|campfire|hopper|piston|lever|button|pressure_plate|trapdoor|concrete|terracotta|carpet|wool/
// blocks a right-click uses (opens, toggles, sleeps in) instead of placing against them, unless the player sneaks (vanilla useItemOn)
const USES_CLICK = /^(chest|trapped_chest|ender_chest|barrel|furnace|blast_furnace|smoker|crafting_table|crafter|hopper|dispenser|dropper|anvil|chipped_anvil|damaged_anvil|enchanting_table|brewing_stand|beacon|lectern|loom|cartography_table|grindstone|stonecutter|smithing_table|bell|note_block|jukebox|lever|repeater|comparator|daylight_detector|cake|respawn_anchor|decorated_pot|chiseled_bookshelf|flower_pot|vault|.*_bed|.*shulker_box|.*_button|.*_fence_gate|.*candle_cake|potted_.*|.*_sign|(?!iron_).*_door|(?!iron_).*_trapdoor)$/
// entities that never stop a block being placed (vanilla Entity.blocksBuilding is false for them); every other entity does, the player included
const NO_BLOCKS_BUILDING = /^(item|experience_orb|arrow|spectral_arrow|trident|snowball|egg|ender_pearl|fishing_bobber|potion|splash_potion|lingering_potion|experience_bottle|eye_of_ender|firework_rocket|fireball|small_fireball|dragon_fireball|wither_skull|wind_charge|breeze_wind_charge|shulker_bullet|llama_spit|evoker_fangs|area_effect_cloud|marker|lightning_bolt|item_frame|glow_item_frame|painting|leash_knot|interaction|block_display|item_display|text_display|ominous_item_spawner)$/
const SIX = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
const HORIZ = [[1, 0], [0, 1], [-1, 0], [0, -1]]
const FOOD_VALUE = { dried_kelp: 1, cooked_beef: 8, cooked_porkchop: 8, cooked_mutton: 6, cooked_chicken: 6, cooked_rabbit: 5, cooked_cod: 5, cooked_salmon: 6, bread: 5, baked_potato: 5, apple: 4, carrot: 3, golden_carrot: 6, melon_slice: 2, sweet_berries: 2, beetroot: 1, cookie: 2, pumpkin_pie: 8, mushroom_stew: 6, rabbit_stew: 10, beef: 3, porkchop: 3, mutton: 2, chicken: 2, rabbit: 3, cod: 2, salmon: 2, potato: 1 }
const RAW_MEAT = ['beef', 'porkchop', 'mutton', 'chicken', 'rabbit', 'cod', 'salmon', 'potato']
const RAW_MEAT_SET = new Set(RAW_MEAT)
const TOOL_TIER_ORDER = { wooden: 1, golden: 1, stone: 2, iron: 3, diamond: 4, netherite: 5 }
const SMELT_OF = { beef: 'cooked_beef', porkchop: 'cooked_porkchop', mutton: 'cooked_mutton', chicken: 'cooked_chicken', rabbit: 'cooked_rabbit', cod: 'cooked_cod', salmon: 'cooked_salmon', potato: 'baked_potato', raw_iron: 'iron_ingot', raw_gold: 'gold_ingot', raw_copper: 'copper_ingot', cobblestone: 'stone', sand: 'glass', kelp: 'dried_kelp' }
for (const n of CHARCOAL_LOGS) SMELT_OF[n] = 'charcoal'   // every overworld log and wood block, stripped or not (timber.js); never a nether stem
// what burns, best first: coal, planks, logs and wood, sticks. The nether's crimson and warped planks, stems and hyphae never burn.
const FUEL = ['coal', 'charcoal', ...WOOD_SPECIES.map(s => s + '_planks'), 'bamboo_planks', ...CHARCOAL_LOGS, 'stick']
const FUEL_SET = new Set(FUEL)
const FUEL_ITEMS = { coal: 8, charcoal: 8, stick: 0.5 }  // items smelted per fuel item (planks/logs 1.5/1.5)
const HOSTILE = /^(zombie|zombie_villager|husk|drowned|skeleton|stray|creeper|spider|cave_spider|enderman|witch|pillager|vindicator|slime|phantom|silverfish|blaze|ghast|piglin_brute|hoglin|zoglin|wither_skeleton|magma_cube|evoker|ravager|vex|warden|bogged|breeze)$/
const PASSIVE_FOOD = { cow: 'beef', pig: 'porkchop', sheep: 'mutton', chicken: 'chicken', rabbit: 'rabbit' }

module.exports = function makeSkills({ bot, api, log }) {
  // brain/skillcontract is a plain library, not a module folder: drop it from the require cache with each rebuild so `ap.reload()` also picks up edits there
  { const sep = require('path').sep; for (const name of ['skillcontract', 'skilllearn']) { const tag = `${sep}brain${sep}${name}${sep}`; for (const k of Object.keys(require.cache)) if (k.includes(tag)) delete require.cache[k] } }     // skilllearn (#451) is a library too
  const mcData = require('minecraft-data')(bot.version)
  const { Recipe } = require('prismarine-recipe')(bot.version)
  const { withPlankVariants, recipesForWithPlankVariants } = require('./plankvariants')
  const recipesFor = (item, min, table) => recipesForWithPlankVariants(bot, item, min, table, mcData, Recipe)   // bot.recipesFor + stripped logs and woods
  const S = { bot, ctx: null, mcData, consts: { LOG_RE, PLANK_RE, ORE_RE, FOOD_VALUE, HOSTILE, PASSIVE_FOOD, RAW_MEAT, SMELT_OF }, blacklist: new Map(), stats: { dug: 0, crafted: 0, killed: 0, goto: 0, gotoFail: 0 } }
  const sleepRaw = (ms) => new Promise(r => setTimeout(r, ms))
  const now = () => Date.now()
  const v = (x, y, z) => new Vec3(x, y, z)
  const flo = (p) => v(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
  const key = (p) => `${p.x},${p.y},${p.z}`
  S.v = v; S.flo = flo; S.key = key; S.goals = goals; S.sleepRaw = sleepRaw

  // ---------- abort plumbing ----------
  // time box: G.step sets S.stepDeadline; any skill that calls S.check() past it throws StepTimeout, so no single step can hold the bot for long
  S.check = () => { if (S.ctx) S.ctx.checkpoint(); if (S.stepDeadline && Date.now() > S.stepDeadline) { S.stepDeadline = 0; try { S.stopMoving() } catch {} const e = new Error('step time budget used up'); e.name = 'StepTimeout'; throw e } }
  // S.ctx is the task context of the autopilot's run loop. A skill called from ANOTHER scheduler task (the husbandry pens crafting fences) used to check the autopilot's
  // context, which that task had preempted: checkpoint() threw AbortError on the first S.check(), craft swallowed it and returned false, so the craft never ran.
  // S.withCtx(ctx, fn) runs fn under the caller's own context (null = no task context: plain timers, no checkpoints) and puts the previous one back after.
  S.withCtx = async (ctx, fn) => { const prev = S.ctx; S.ctx = ctx || null; try { return await fn() } finally { S.ctx = prev } }
  S.aborted = () => !!(S.ctx && S.ctx.aborted)
  S.wait = async (ms) => { if (S.ctx) await S.ctx.sleep(ms); else await sleepRaw(ms) }
  S.isAbort = (e) => !!e && (e.name === 'AbortError' || (S.ctx && S.ctx.aborted))
  S.progress = (t) => { try { S.ctx && S.ctx.progress && S.ctx.progress(t) } catch {} }
  S.say = (t) => { try { api.say(t) } catch {} }

  // ---------- blacklist (positions or ids that failed recently) ----------
  S.ban = (k, ms = 5 * 60000) => S.blacklist.set(String(k), now() + ms)
  S.banned = (k) => { const t = S.blacklist.get(String(k)); if (!t) return false; if (t < now()) { S.blacklist.delete(String(k)); return false } return true }

  // ---------- inventory ----------
  S.items = () => bot.inventory.items()
  S.count = (what) => {
    let n = 0
    for (const it of bot.inventory.items()) {
      if (what instanceof RegExp ? what.test(it.name) : it.name === what) n += it.count
    }
    return n
  }
  S.has = (name, n = 1) => S.count(name) >= n
  S.logs = () => S.count(LOG_RE)
  S.planks = () => S.count(PLANK_RE)
  S.freeSlots = () => bot.inventory.emptySlotCount()
  const mealValue = name => RAW_MEAT_SET.has(name) || name === 'golden_carrot' ? 0 : FOOD_VALUE[name] || 0
  S.foodPoints = ({ usable = false } = {}) => {
    let n = 0
    const items = bot.inventory.items()
    for (let i = 0; i < items.length; i++) {
      const it = items[i], name = it.name
      const value = !usable && name === 'golden_carrot' ? FOOD_VALUE[name] : mealValue(name)
      if (value) n += value * it.count
    }
    return n
  }
  S.rawFood = () => {
    let n = 0
    const items = bot.inventory.items()
    for (let i = 0; i < items.length; i++) if (RAW_MEAT_SET.has(items[i].name)) n += items[i].count
    return n
  }
  S.toolTier = (kind) => { // best tier of a tool kind: 0 none, 1 wooden/golden, 2 stone, 3 iron, 4 diamond, 5 netherite
    const suffix = '_' + kind, slen = suffix.length
    let best = 0
    const items = bot.inventory.items()
    for (let i = 0; i < items.length; i++) {
      const name = items[i].name
      if (name.length <= slen || !name.endsWith(suffix)) continue
      const tier = TOOL_TIER_ORDER[name.slice(0, name.length - slen)]
      if (tier > best) best = tier
    }
    return best
  }

  const waterloggableIds = new Set(mcData.blocksArray.filter(b => Array.isArray(b.states) && b.states.some(s => s.name === 'waterlogged')).map(b => b.id))
  const blockIdCache = new Map()

  // ---------- world queries ----------
  const defaultBlock = (p) => { try { return bot.blockAt(p instanceof Vec3 ? p : v(p.x, p.y, p.z)) } catch { return null } }
  S.block = defaultBlock
  S.name = (p) => { const b = S.block(p); return b ? b.name : null }
  S.isAir = (b) => !b || AIR.test(b.name)
  S.isLiquid = (b) => !!b && (b.name === 'water' || b.name === 'lava' || b.name === 'bubble_column')
  S.passable = (b) => !!b && b.boundingBox === 'empty' && !S.isLiquid(b)
  S.solid = (b) => !!b && b.boundingBox === 'block' && !S.isLiquid(b)
  S.eye = () => los.eyeOf(bot)
  const defaultCanSee = (target) => { try { return los.canSee(bot, target) } catch { return false } }
  S.canSee = defaultCanSee
  // Only the stock sight check treats a voxel position exactly like its Block.
  S.sightDefReader = () => S.canSee === defaultCanSee ? los.fastDefReader(bot) : null
  const exposedWith = (p, defAt) => {
    for (let i = 0; i < SIX.length; i++) {
      const off = SIX[i]
      const b = defAt ? defAt(p.x + off[0], p.y + off[1], p.z + off[2]) : S.block(v(p.x + off[0], p.y + off[1], p.z + off[2]))
      if (b && b.boundingBox === 'empty' && !S.isLiquid(b)) return true
    }
    return false
  }
  const defaultExposed = (p) => exposedWith(p, S.block === defaultBlock ? los.fastDefReader(bot) : null)
  S.exposed = defaultExposed
  // water a tunnel must not open into: the liquid, bubble columns, underwater plants (always water-filled) and any waterlogged block
  S.isWaterish = (b) => !!b && (WATERISH_RE.test(b.name) || ((b.type === undefined || waterloggableIds.has(b.type)) && typeof b.getProperties === 'function' && b.getProperties().waterlogged === true))
  S.hazardNear = (p, r = 1) => { // lava (or water for tunnels) next to a cell
    let lava = false, water = false, sculk = false
    const defAt = los.fastDefReader(bot)
    const px = p.x, py = p.y, pz = p.z
    for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) for (let dz = -r; dz <= r; dz++) {
      if (defAt) {
        const def = defAt(px + dx, py + dy, pz + dz)
        if (!def) continue
        const name = def.name
        if (name === 'lava') lava = true
        else if (!water && (WATERISH_RE.test(name) || (waterloggableIds.has(def.id) && S.isWaterish(S.block(v(px + dx, py + dy, pz + dz)))))) water = true
        else if (!sculk && SCULK_RE.test(name)) sculk = true
      } else {
        const b = S.block(v(px + dx, py + dy, pz + dz)); if (!b) continue
        if (b.name === 'lava') lava = true
        else if (!water && S.isWaterish(b)) water = true
        else if (!sculk && SCULK_RE.test(b.name)) sculk = true
      }
      if (lava && water && sculk) return { lava, water, sculk }
    }
    return { lava, water, sculk }
  }
  S.blockIds = (re) => {
    if (re instanceof RegExp) {
      const k = re.source + '\0' + re.flags
      let ids = blockIdCache.get(k)
      if (!ids) {
        ids = mcData.blocksArray.filter(b => re.test(b.name)).map(b => b.id)
        if (blockIdCache.size >= 128) blockIdCache.clear()
        blockIdCache.set(k, ids)
      }
      return ids.slice()
    }
    return mcData.blocksArray.filter(b => re.includes(b.name)).map(b => b.id)
  }

  // Blocks of a kind that the bot can actually SEE from where it stands (exposed face + clear ray). Never an x-ray list.
  // spawners the bot has actually seen (an exposed face in line of sight, the same rule as ores: never through rock). Kept for good in
  // G.state.spawners as [x, y, z, firstSeenAt]; mine planning and tunnels keep away from them. Walter 2026-11-06: knowing a spawner is
  // there is survival-critical (a zombie spawner under home, 184,28,-283, was guessed from 24 zombies behind the rock).
  S.noteSpawners = (st) => { try {
    const seen = S.seen(/^spawner$/, { radius: 24, max: 6, needSight: true }); if (!seen.length) return 0
    st.spawners = st.spawners || []; let n = 0
    for (const b of seen) { const p = b.position; if (st.spawners.some(q => q[0] === p.x && q[1] === p.y && q[2] === p.z)) continue
      st.spawners.push([p.x, p.y, p.z, Date.now()]); n++; log('SPAWNER', `spawner seen at ${p}: kept as a hazard`) }
    return n } catch { return 0 } }
  S.nearSpawner = (st, p, r = 12) => (st.spawners || []).some(q => Math.hypot(p.x - q[0], p.y - q[1], p.z - q[2]) <= r)
  S.seen = (what, { radius = 40, max = 60, needSight = true } = {}) => {
    const ids = S.blockIds(what)
    if (!ids.length) return []
    let ps = []
    // bounded work: big radii and 200 line-of-sight raycasts stalled the event loop for 2-3 s (lag module, wood-stock)
    try { ps = bot.findBlocks({ matching: ids, maxDistance: Math.min(radius, 40), count: Math.min(120, max * 4) }) } catch { return [] }
    const me = bot.entity.position
    const out = []; let losChecks = 0
    const defAt = S.block === defaultBlock ? los.fastDefReader(bot) : null
    const checkExposed = S.exposed === defaultExposed ? (p) => exposedWith(p, defAt) : S.exposed
    ps.sort((a, b) => a.distanceSquared(me) - b.distanceSquared(me))
    for (const p of ps) {
      if (out.length >= max) break
      if (S.banned('b' + key(p))) continue
      if (!checkExposed(p)) continue
      const b = S.block(p); if (!b) continue
      if (needSight && ++losChecks > 40) break
      if (needSight && !S.canSee(b)) continue
      out.push(b)
    }
    return out
  }

  // ---------- movement ----------
  function makeMoves(dig) {
    const mv = new Movements(bot)
    mv.canDig = !!dig
    mv.allow1by1towers = !!dig
    mv.allowParkour = true
    mv.allowSprinting = true
    mv.canOpenDoors = true
    mv.maxDropDown = 4
    mv.infiniteLiquidDropdownDistance = false
    mv.liquidCost = 25                      // drowning is the top killer in this world: wade only when there is no other way
    for (const b of mcData.blocksArray) if (CANT_BREAK.test(b.name)) mv.blocksCantBreak.add(b.id)
    for (const n of ['cactus', 'sweet_berry_bush', 'magma_block', 'campfire', 'soul_campfire', 'soul_fire', 'powder_snow', 'wither_rose', 'pointed_dripstone', 'fire', 'lava']) {
      const b = mcData.blocksByName[n]; if (b) mv.blocksToAvoid.add(b.id)
    }
    return mv
  }
  const moveCache = {}
  S.setMoves = (dig) => { const k = dig ? 'dig' : 'walk'; if (!moveCache[k]) moveCache[k] = makeMoves(dig); bot.pathfinder.setMovements(moveCache[k]) }
  S.dropMoveCache = () => { for (const k of Object.keys(moveCache)) delete moveCache[k] }

  S.stopMoving = () => { try { bot.pathfinder.setGoal(null) } catch {} try { bot.clearControlStates() } catch {} }

  // goto: resolves {ok, err}. Never throws except on task abort.
  // With the nav module loaded this is nav's escalating go-to (brain/nav/reach.js): when the plain path fails it digs, bridges, pillars and
  // tears walls down (and rebuilds base walls behind it) until it arrives. `ms` is the plain attempt; `maxMs` caps the whole thing;
  // `escalate: false` keeps it to one plain attempt (item pickup, chasing); `dig: true` skips the plain attempt.
  S.goto = async (goal, { dig = false, ms = 45000, escalate = true, maxMs = null, noLadders, _pickup } = {}) => {
    S.check()
    const ctx = S.ctx, deadline = S.stepDeadline
    const generation = api.nav?.nav?.generation
    const checkWalk = () => {
      if (ctx !== S.ctx || generation !== api.nav?.nav?.generation) throw Object.assign(new Error('movement owner changed'), { name: 'AbortError' })
      S.check()
    }
    // always give timers a turn: a caller looping on goals that are already satisfied (nav returns without awaiting a tick) starved the
    // event loop for two minutes at 14:23 and again at 14:51 (no evals, no reflex timers)
    await new Promise(r => setImmediate(r))
    if (_pickup) return pickupWalk(goal, _pickup)
    checkWalk()
    // the breath reflex owns the movement keys while the bot is out of air (a dig under water drowned it at 14:50): wait for it
    for (let i = 0; i < 40 && (bot._reflexes ? holderOf(bot, 'body') === 'breath' : (bot._breathBusyUntil || 0) > Date.now()); i++) await new Promise(r => setTimeout(r, 500))
    checkWalk()
    try { await api.safehand.ensureSafeForMove() } catch {}
    checkWalk()
    S.stats.goto++
    const nav = api.nav && api.nav.goto && api.nav.reach ? api.nav : null        // old nav (no reach.js loaded yet): the legacy path below
    let r
    if (nav) {
      let offAbort = null
      const isAborted = () => !!(ctx?.aborted || (deadline && Date.now() > deadline))
      try {
        const request = { label: 'autopilot', ms, escalate, noLadders, startAtDig: !!dig && escalate, maxMs: maxMs || Math.min(8 * 60000, Math.max(120000, ms * 4)), isAborted }
        const walk = nav.goto(goal, request)
        // A synchronous goal_updated listener can already have started another walk.
        const owner = nav.nav?.owner?.request === request ? nav.nav.owner : null
        if (ctx?.onAbort) offAbort = ctx.onAbort(() => {
          if (!owner || nav.nav.owner !== owner) return
          try { nav.nav.stop('aborted') } catch {}
        })
        const res = await walk
        // A displaced walk must bypass stopMoving and the caller's fallback walks.
        // The walk has already been stopped. Preserve timeout accounting without
        // calling stopMoving again on a possible successor.
        if (owner?.err && ctx === S.ctx && deadline && deadline === S.stepDeadline && Date.now() > deadline && !ctx?.aborted) {
          S.stepDeadline = 0
          throw Object.assign(new Error('step time budget used up'), { name: 'StepTimeout' })
        }
        if (owner?.err || res.err === 'replaced' || res.err === 'goal changed') throw Object.assign(new Error('navigation interrupted'), { name: 'AbortError' })
        r = res.ok ? { ok: true } : { ok: false, err: res.err || 'nopath' }
      } finally { if (offAbort) try { offAbort() } catch {} }
    } else {
      S.setMoves(dig)
      let timer, offAbort = null, displaced = false
      const changed = g => { if (g !== goal) displaced = true }
      bot.on('goal_updated', changed)
      try {
        const run = bot.pathfinder.goto(goal).then(() => ({ ok: true }), (e) => ({ ok: false, err: e && e.name || String(e) }))
        const guard = new Promise(resolve => {
          const interrupt = err => resolve({ ok: false, err })
          timer = setTimeout(() => interrupt('timeout'), ms)
          if (ctx?.onAbort) offAbort = ctx.onAbort(() => interrupt('aborted'))
        })
        r = await Promise.race([run, guard])
        if (displaced || r.err === 'GoalChanged') throw Object.assign(new Error('navigation interrupted'), { name: 'AbortError' })
      } finally {
        bot.off('goal_updated', changed)
        clearTimeout(timer)
        if (offAbort) try { offAbort() } catch {}
      }
    }
    if (r.ok) { // the library resolves on an empty path (noPath/timeout) too: check that we really arrived
      let end = true
      try { end = !goal.isEnd ? true : nav && nav.nav && nav.nav.satisfied ? nav.nav.satisfied(goal) : !!goal.isEnd(S.flo(bot.entity.position)) } catch {}     // one definition of "arrived": the navigator's
      if (!end) { r.ok = false; r.err = 'nopath' }
    }
    if (!r.ok) { S.stats.gotoFail++; if (!nav && bot.pathfinder.goal === goal) S.stopMoving() }
    S.check()
    return r
  }
  // The combat reflex (brain/combat) takes the controls when something can hurt us: a walk it interrupted is retried once the fight is over.
  // Work zone (Walter 2026-11-02, brain/state/zone.json): goals outside the zone are refused unless they bring us closer to it; no digging inside noDig circles.
  let zoneCache = null, zoneAt = 0
  S.zone = () => { if (Date.now() - zoneAt > 10000) { zoneAt = Date.now(); try { zoneCache = JSON.parse(require('fs').readFileSync(api.statePath('zone.json'), 'utf8')) } catch { zoneCache = null } } return zoneCache }
  const goalXZ = (g) => { if (!g) return null; if (g.pos && g.pos.x != null) return { x: g.pos.x, z: g.pos.z }; if (g.x != null && g.z != null) return { x: g.x, z: g.z }; return null }
  S.inZone = (p) => { const z = S.zone(); if (!z || !z.workZone) return true; const w = z.workZone; return Math.hypot(p.x - w.x, p.z - w.z) <= w.r }
  // the zone refuses a goal outside it that is not closer to its centre than we are (S.goto below); callers that pick a goal ask here first
  S.zoneRefuses = (tg) => { const z = S.zone(); if (!z || !z.workZone || S.inZone(tg)) return false; const w = z.workZone, me = bot.entity.position; return Math.hypot(tg.x - w.x, tg.z - w.z) >= Math.hypot(me.x - w.x, me.z - w.z) }
  // zone.json allow: [{ x0, x1, y0, y1, z0, z1, blocks: 'regex' }]: a job site inside a no-dig area where only those blocks may be broken
  // (Walter 2026-11-04: Smeo444 harvests his birch farm, logs and leaves only)
  // mobs inside one of Walter's mob farms (zone.json ignoreMobs boxes) are contained: not a threat for the reflexes unless one is
  // right next to the bot. Walter 2026-11-06 built a mob farm beside the birch farm; Smeo444 must not panic about the mobs in it.
  bot._mobIgnored = (e) => { try { const z = S.zone(); if (!z || !z.ignoreMobs || !e || !e.position) return false
    // while the mob-farm routine works the kill spot, the shaft's mobs are its job alone (it stands within 2.5 of them on purpose)
    if (!bot._mobFarmWork && bot.entity && e.position.distanceTo(bot.entity.position) < 2.5) return false
    const p = e.position; return z.ignoreMobs.some(b => p.x >= b.x0 && p.x <= b.x1 + 1 && p.y >= b.y0 && p.y <= b.y1 + 1 && p.z >= b.z0 && p.z <= b.z1 + 1) } catch { return false } }
  // the bot is at or next to one of Walter's mob farms: no walling in, no torches, no blocks set down there at all
  bot._nearMobFarm = (m = 6) => { try { const z = S.zone(); if (!z || !z.ignoreMobs || !bot.entity) return false; const p = bot.entity.position
    return z.ignoreMobs.some(b => p.x >= b.x0 - m && p.x <= b.x1 + 1 + m && p.z >= b.z0 - m && p.z <= b.z1 + 1 + m && p.y >= b.y0 - m && p.y <= b.y1 + 1 + m) } catch { return false } }
  S.noDigAt = (p, name) => { const z = S.zone(); if (!z || !z.noDig) return false
    if (name && (z.allow || []).some(a => p.x >= a.x0 && p.x <= a.x1 && p.y >= a.y0 && p.y <= a.y1 && p.z >= a.z0 && p.z <= a.z1 && new RegExp(a.blocks).test(name))) return false
    return z.noDig.some(c => Math.hypot(p.x - c.x, p.z - c.z) <= c.r) }
  const gotoBase = S.goto
  S.goto = async (goal, o = {}) => {
    if (S.inProjectField?.()) o = { ...o, dig: false, escalate: false }
    const tg = goalXZ(goal)
    if (tg && S.zoneRefuses(tg)) { log('ZONE', 'refused goto outside the work zone ' + Math.round(tg.x) + ',' + Math.round(tg.z)); return { ok: false, why: 'outside work zone' } }
    // out of the hillclimber's shelter through a doorway first, and never an escalating go-to from inside it: at 00:45 a no-path to the mine
    // escalated and dug through the north wall (plan.js defines S.inShelter / S.shelterOut)
    if (S.inShelter && !o._leaving && S.inShelter(bot.entity.position)) {
      if (tg && !S.inShelter({ x: tg.x, y: bot.entity.position.y, z: tg.z })) {
        const out = S.shelterOut && S.shelterOut()
        if (out) {
          const exit = await S.goto(new goals.GoalNear(out.x, out.y, out.z, 1), { dig: false, ms: o._pickup ? o.ms : 30000, escalate: false, _leaving: true, _pickup: o._pickup })
          if (o._pickup && (!exit.ok || o._pickup.isAborted())) return { ok: false, err: 'exit interrupted' }
        }
      }
      if (S.inShelter(bot.entity.position)) o = { ...o, escalate: false, dig: false }
    }
    if (o.dig && S.noDigAt(bot.entity.position)) o = { ...o, dig: false }
    // the navigator's escalation digs, pillars and towers whatever dig says: never inside a no-dig area (Walter's bases)
    if (S.noDigAt(bot.entity.position) || (tg && S.noDigAt({ x: tg.x, y: 64, z: tg.z }))) o = { ...o, escalate: false }
    let r = await gotoBase(goal, o)
    if (o._pickup) return r // rescan entities instead of retrying a snapshot after a hop or fight
    // like a player: when the exact path fails, get roughly close first (the new view often shows the way: a door, a gap), then try the exact goal once more
    // the hop keeps the bot's own height: GoalNearXZ is met at any height, so it rode a shaft down to a tunnel under the goal, and the retry climbed back (finding-smeo-light-walk-nopath)
    // not after a walk the stuck monitor gave up on ('stuck'): that is a stall at this very spot, and a hop along the same line pushes at the same wall again.
    // A bot 5 to 7 blocks from the goal is already within reach of the hop point, so the hop reports ok without moving and the exact goal is walked again
    // from there (flag-stuck: two stalls of about 18 s, 36 s with no movement)
    if (!r.ok && tg && !o._closer && r.err !== 'stuck') {
      const d = Math.hypot(tg.x - bot.entity.position.x, tg.z - bot.entity.position.z)
      if (d > 5 && d < 200) {
        const me = bot.entity.position, f = Math.max(0, (d - 4) / d)
        const mid = { x: Math.round(me.x + (tg.x - me.x) * f), z: Math.round(me.z + (tg.z - me.z) * f) }
        const r1 = await gotoBase(new goals.GoalNear(mid.x, Math.floor(me.y), mid.z, 3), { ...o, ms: Math.min(o.ms || 45000, 45000) })
        if (r1.ok || Math.hypot(tg.x - bot.entity.position.x, tg.z - bot.entity.position.z) < d - 2) r = await gotoBase(goal, { ...o, _closer: true })
      }
    }
    // a look-at goal raycasts every candidate cell and timed out among bushes and clutter (the berries starved the bot): standing within
    // 2 blocks is within reach, so fall back to that
    if (!r.ok && goal && goal.constructor && goal.constructor.name === 'GoalLookAtBlock' && goal.pos && !o._near) {
      const gp = goal.pos
      if (bot.entity.position.distanceTo(gp.offset(0.5, 0.5, 0.5)) > 4.2) { const r2 = await gotoBase(new goals.GoalNear(gp.x, gp.y, gp.z, 2), { ...o, _near: true }); if (r2.ok) r = r2 }
      else r = { ok: true }
    }
    for (let i = 0; i < 3 && !r.ok; i++) {
      const c = bot._combat
      if (!(c && c.engaged())) break
      const t0 = Date.now()
      while (c.engaged() && Date.now() - t0 < 20000) { S.check(); await sleepRaw(300) }
      r = await gotoBase(goal, o)
    }
    return r
  }
  S.gotoNear = (p, r = 2, o = {}) => S.goto(new goals.GoalNear(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z), r), o)

  // ---------- tools & digging ----------
  S.canHarvest = (block) => {
    if (!block.harvestTools) return true
    for (const it of bot.inventory.items()) if (block.harvestTools[it.type]) return true
    return false
  }
  // The minimum tool that does the job (Walter 2026-11-10, Act 2): of the tools that can harvest the block and beat the bare hand, the lowest
  // tier wins, stone first; wood and gold only when nothing else will do; never a sword on blocks. Until diamond gear with Mending is in hand
  // this keeps iron and diamond for the ores that need them (S.equipFor picked the fastest tool: 23 tool_tier flags in 5 minutes).
  S.toolFor = (block) => toolFor(block, bot.inventory.items())
  // the pathfinder's own digging picks its tool here too
  try { if (bot.pathfinder && !bot.pathfinder._minTier) { bot.pathfinder._minTier = true; bot.pathfinder.bestHarvestTool = (b) => { try { return S.toolFor(b).best } catch { return null } } } } catch {}
  const needsOreTool = b => b.harvestTools && ORE_RE.test(b.name)
  // the held item drops this block (a block with no harvest list drops for anything, the bare hand included)
  const handHarvests = (b) => !b.harvestTools || (bot.heldItem?.type != null && !!b.harvestTools[bot.heldItem.type])
  S.handHarvests = handHarvests
  S.equipFor = async (block) => {
    const { best, bt, hand } = S.toolFor(block)
    if (block.harvestTools && !best) return false
    if (best && bt < hand) {
      // An equip can fail silently, or another routine (a torch or ladder placement, the scaffold block of a climb) can take the hand
      // while it is in flight. The pickaxe was in the bag and stone, sandstone and coal ore were dug with a torch, planks or a ladder in
      // hand (cannot_harvest, live flags 2026-12-01/02). One more equip; a block that needs a tool is refused if the hand still lacks it.
      // The retry is for a hand taken back by a placement (a torch, ladder or block: no tool in hand), never for a cancelled task or a refused
      // equip: #783's `.catch(() => {})` swallowed the cancel and the second equip ran through the replacement task (PR #789, offline-ore-hand
      // and offline-dig-light). A different tool in hand (the server's own slot mix-up) is not chased either: the wrapper already retried it once.
      const scope = S.ctx, owner = needsOreTool(block) ? scope : null
      for (let i = 0; i < 2 && bot.heldItem?.type !== best.type; i++) {
        try { await bot.equip(best, 'hand', owner) } catch (e) {
          if (S.isAbort(e) || scope?.aborted) throw e
          break
        }
        if (scope?.aborted) { scope.checkpoint?.(); throw Object.assign(new Error('cancelled'), { name: 'AbortError' }) }
        if (bot.heldItem && /_(pickaxe|axe|shovel|hoe|sword)$/.test(bot.heldItem.name)) break
      }
      if (!handHarvests(block)) return false
    } else if (bot.heldItem && /_(pickaxe|axe|shovel|hoe|sword)$/.test(bot.heldItem.name)) await bot.unequip('hand').catch(() => {})
    return true
  }
  // Every dig, whoever starts it (the pathfinder's dig mode, nav's escalation, the mining and build engines, the safety reflexes), first
  // holds a tool that drops the block when the bag has one. The pathfinder equips with .catch(() => {}) and digs whatever is in hand,
  // and nav equips only when its tool choice differs from the hand. This never refuses a dig (an escape dig by hand still runs: the
  // refusal for harvesting is S.equipFor's and the mining engine's); it only puts the right tool in hand. Installed once per bot, so
  // a hot reload replaces the guard and keeps the original dig.
  try {
    if (typeof bot.dig === 'function') {
      // (a dig set after the last guard, by a test or another plugin, is the one wrapped now)
      if (!bot.dig._harvestGuard) bot._digUnguarded = bot.dig
      const rawDig = bot._digUnguarded
      const guardedDig = async function (block, ...rest) {
        try {
          if (block && block.harvestTools && !handHarvests(block)) {
            const best = S.toolFor(block).best
            // a refused equip is not repeated; a cancel is passed on (never swallowed and retried, PR #789)
            for (let i = 0; i < 2 && best && !handHarvests(block); i++) {
              try { await bot.equip(best, 'hand') } catch (e) { if (e && e.name === 'AbortError') throw e; break }
            }
          }
        } catch (e) { if (e && e.name === 'AbortError') throw e /* else the dig goes ahead as it would have */ }
        return rawDig.call(bot, block, ...rest)
      }
      guardedDig._harvestGuard = true
      bot.dig = guardedDig
    }
  } catch {}
  const reachOk = (b) => S.eye().distanceTo(v(b.position.x + 0.5, b.position.y + 0.5, b.position.z + 0.5)) <= 4.6

  S.inReach = reachOk

  // First solid block on the ray from the eye to the centre of target (what the crosshair would hit).
  S.firstHit = (target) => {
    const eye = S.eye(), c = v(target.x + 0.5, target.y + 0.5, target.z + 0.5)
    const d = c.minus(eye), dist = d.norm()
    if (dist < 1e-6) return null
    try { return los.fastRayWorld(bot).raycast(eye, d.scaled(1 / dist), dist + 0.5) || null } catch { return null }
  }
  S.lookAtGoal = (pos, reach = 4.2) => new goals.GoalLookAtBlock(pos, los.fastRayWorld(bot), { reach })

  // Use the same policy when selecting a target and again when about to dig.
  function digRefusal(b, force = false) {
    if (S.noDigAt && S.noDigAt(b.position, b.name)) return 'ZONE'
    if (!force && b.name !== 'wheat' && S.isEstablished && S.isEstablished(b)) return 'KNOWN'
    if (!force && CANT_BREAK.test(b.name) && b.name !== 'crafting_table') return 'protected'
    return null
  }

  // Dig a block that is in reach and in view. Returns true when it is gone.
  S.digBlock = async (b, { force = false, beforeDig = null } = {}) => {
    // Only projectsolo's checked, visible source harvest may dig in the field.
    if (S.inProjectField?.()) return false
    S.check()
    if (!b || S.isAir(b)) return true
    const refusal = digRefusal(b, force)
    if (refusal === 'ZONE') { log('ZONE', 'refused dig in a no-dig area at ' + b.position); return false }
    if (refusal === 'KNOWN') { log('KNOWN', `refused to dig established ${b.name} at ${b.position}`); return false }
    if (refusal) return false
    // Mineflayer sets targetDigBlock only after equip and aim. Count overlapping
    // attempts so an unwinding owner cannot reopen automatic lighting too early.
    bot._skillDigs = (bot._skillDigs || 0) + 1
    try { return await digWithTool(b, beforeDig) } finally { bot._skillDigs-- }
  }

  async function digWithTool(b, beforeDig) {
    // S.withCtx can replace S.ctx while the original ore task is suspended.
    const checkHand = needsOreTool(b)
    const owner = checkHand ? S.ctx : null
    if (!(await S.equipFor(b))) return false
    owner?.checkpoint()
    try { await bot.lookAt(v(b.position.x + 0.5, b.position.y + 0.5, b.position.z + 0.5), true) } catch {}
    owner?.checkpoint()
    if (!S.canSee(b) || S.inProjectField?.()) return false
    if (beforeDig && !beforeDig()) return false
    owner?.checkpoint()
    // Equip can fail silently or the hand can change during lookAt. Any harvesting alternative is safe. Not only ores: stone, sandstone
    // and cobblestone were dug with a torch, planks or a ladder in hand while a pickaxe was in the bag (cannot_harvest, no drop). The
    // tool goes back in hand once; still wrong, the dig is refused rather than spent for nothing.
    if (b.harvestTools && !handHarvests(b)) {
      if (checkHand) return false
      if (!(await S.equipFor(b)) || !handHarvests(b)) return false
    }
    let timer = setTimeout(() => { try { bot.stopDigging() } catch {} }, 25000)
    try { await bot.dig(b, true); S.stats.dug++ } catch (e) { return false } finally { clearTimeout(timer) }
    owner?.checkpoint()
    S.check()
    const after = S.block(b.position)
    return S.isAir(after) || (after && after.type !== b.type)
  }

  // Get within reach with a clear view of a block. If leaves/dirt are in the way, dig the thing the crosshair hits (a player would).
  S.approach = async (b, { dig = true, tries = 3, escalate = true, digTerrain = true } = {}) => {
    for (let i = 0; i < tries; i++) {
      S.check()
      if (reachOk(b) && S.canSee(b)) return true
      let blocked
      if (reachOk(b)) { // close but blocked: clear what is in the way if it is natural/soft
        const hit = S.firstHit(b.position)
        // digTerrain false (the wood step, with no pickaxe): ground in the way is not dug by hand (it drops nothing); the walk goes round it
        if (hit && hit.position && !hit.position.equals(b.position) && /leaves|dirt|grass|stone|sand|gravel|snow|vine|bush|fern|flower|tuff|andesite|diorite|granite|deepslate/.test(hit.name) && (digTerrain || !/dirt|grass|stone|sand|gravel|tuff|andesite|diorite|granite|deepslate/.test(hit.name)) && !S.hazardNear(hit.position).lava) {
          if (!dig && !escalate && digRefusal(hit)) blocked = hit.position
          else {
            await S.digBlock(hit)
            continue
          }
        }
      }
      const before = blocked && bot.entity.position.clone()
      const r = await S.goto(S.lookAtGoal(b.position, 4.2), { dig, ms: escalate ? 30000 : 12000, escalate })
      // A protected obstruction needs a different sightline. Don't replay
      // the same stationary walk if the ray still hits that block.
      if (blocked && before.distanceTo(bot.entity.position) < 0.1 && !S.canSee(b) &&
          S.firstHit(b.position)?.position.equals(blocked)) {
        S.ban('b' + key(b.position), 3 * 60000)
        return false
      }
      if (!r.ok && !reachOk(b)) {
        const r2 = await S.goto(new goals.GoalNear(b.position.x, b.position.y, b.position.z, 3), { dig, ms: escalate ? 25000 : 12000, escalate })
        if (!r2.ok) { S.ban('b' + key(b.position), 3 * 60000); return false }
      }
    }
    return reachOk(b) && S.canSee(b)
  }

  // Pick up item drops nearby.
  S.itemEntities = (radius = 12) => {
    const me = bot.entity.position, out = []
    for (const e of Object.values(bot.entities)) {
      if (!e || e === bot.entity || !e.position) continue
      if (e.name !== 'item' && e.displayName !== 'Item') continue
      const d = e.position.distanceTo(me); if (d <= radius) out.push({ e, d })
    }
    return out.sort((a, b) => a.d - b.d).map(o => o.e)
  }
  // A pickup owns one plain goal at a time. Always join the walk, including on
  // cancellation. Neither the generic stopMoving nor nav.stop is owner-scoped.
  async function pickupWalk(goal, pickup) {
    const { isAborted, deadline } = pickup
    if (isAborted()) return { ok: false, err: 'aborted' }
    try { await api.safehand?.ensureSafeForMove() } catch { return { ok: false, err: 'unsafe hand' } }
    const ms = deadline - now()
    if (ms <= 0 || isAborted()) return { ok: false, err: 'aborted' }
    pickup.goal = goal
    S.stats.goto++
    const nav = api.nav?.reach && api.nav.goto ? api.nav : null
    let r
    if (nav) {
      // Physics may pause. Signal the exact attempt, then wait for nav to
      // release it before returning control to the caller.
      const controller = new AbortController()
      const cancel = () => controller.abort()
      const timer = setTimeout(cancel, ms)
      const off = pickup.onAbort?.(cancel)
      try {
        r = await nav.goto(goal, { label: 'autopilot', ms, maxMs: ms, escalate: false, noLadders: true, isAborted, pickupSignal: controller.signal })
      } finally {
        clearTimeout(timer)
        off?.()
      }
    } else {
      const pf = bot.pathfinder
      const walk = makeMoves(false)
      walk.scafoldingBlocks = []
      pf.setMovements(walk)
      const stop = () => { if (pf.goal === goal) pf.setGoal(null) }
      const tick = () => { if (isAborted()) stop() }
      const timer = setTimeout(stop, ms)
      const off = pickup.onAbort?.(stop)
      bot.on('physicsTick', tick)
      try {
        await pf.goto(goal)
        r = goal.isEnd(flo(bot.entity.position)) ? { ok: true } : { ok: false, err: 'nopath' }
      } catch (e) { r = { ok: false, err: e.name } } finally {
        clearTimeout(timer)
        off?.()
        bot.off('physicsTick', tick)
        stop()
      }
    }
    if (!r.ok) S.stats.gotoFail++
    return r
  }

  const pickupHazard = /^(sweet_berry_bush|cactus|lava|fire|soul_fire|campfire|soul_campfire|magma_block|powder_snow|wither_rose|pointed_dripstone)$/
  const fullCube = b => b?.shapes?.some(s => s[0] === 0 && s[1] === 0 && s[2] === 0 && s[3] === 1 && s[4] === 1 && s[5] === 1)
  function pickupCell(p) {
    const feet = S.block(p), head = S.block(p.offset(0, 1, 0)), below = S.block(p.offset(0, -1, 0))
    // GoalNear(0.6) needs the exact feet cell. A solid ceiling makes that
    // impossible. Partial shapes and unknown terrain are not proof of a seal.
    if ([feet, head, below].some(b => pickupHazard.test(b?.name))) return null
    return { blocked: !!fullCube(head), airborne: AIR.test(below?.name) && AIR.test(feet?.name), known: !!(feet && head && below) }
  }
  // A drop can rest just over an edge, or in a one-high recess. Only
  // substitute a known clear, supported stand within horizontal pickup reach.
  function pickupFootSpace(b) {
    // A floor torch can mark the only entrance to a low ore pocket.
    return AIR.test(b?.name) || (b?.name === 'torch' && b.boundingBox === 'empty' && b.shapes?.length === 0)
  }
  function pickupStand(p, pos, cell) {
    if (!cell.blocked && !cell.airborne) return p
    const sides = HORIZ.map(([x, z]) => p.offset(x, 0, z)).filter(q =>
      Math.hypot(q.x + 0.5 - pos.x, q.z + 0.5 - pos.z) <= 1.25 &&
      pickupFootSpace(S.block(q)) && AIR.test(S.block(q.offset(0, 1, 0))?.name) &&
      fullCube(S.block(q.offset(0, -1, 0))) && pickupCell(q) && !S.zoneRefuses(q))
    const dist = q => bot.entity.position.distanceTo(q.offset(0.5, 0, 0.5))
    return sides.sort((a, b) => dist(a) - dist(b))[0] || (cell.blocked ? null : p)
  }

  S.pickup = async (radius = 10, ms = 9000, focus = null) => {
    const end = Math.min(now() + ms, S.stepDeadline || Infinity), ctx = S.ctx
    const gone = new Set(), tried = new Map(), falling = new Map()
    let n = 0, interrupted = false, active
    const collect = (_, e) => gone.add(e)
    const changed = g => { if (g && g !== active?.goal) interrupted = true }
    const busy = () => interrupted || ctx !== S.ctx || (focus && !focus.allowed()) || bot._combat?.engaged?.() ||
      (bot._reflexes ? holderOf(bot, 'body') === 'breath' : bot._breathBusyUntil > now())
    const live = e => !gone.has(e) && e.isValid !== false && bot.entities[e.id] === e && e.position
    if (bot.pathfinder?.goal || api.nav?.nav?.current || api.nav?.nav?.digDepth) return 0
    if (ms > 0 && end <= now()) S.check()
    bot.on('playerCollect', collect)
    bot.on('goal_updated', changed)
    try {
      while (now() < end && !busy()) {
        S.check()
        if (!S.freeSlots()) break
        let pending = false, target
        for (const e of S.itemEntities(radius)) {
          if (focus && e !== focus.entity) continue
          if (!live(e) || S.banned('i' + e.id)) continue
          const p = flo(e.position), cell = pickupCell(p)
          if (!cell || tried.get(e) === key(p)) continue
          // Re-sample unsupported drops while their cell changes. A stationary
          // item on the lip of a block can also have air directly underneath.
          if (cell.airborne) {
            if (falling.get(e)?.cell !== key(p)) falling.set(e, { cell: key(p), since: now() })
            if (now() - falling.get(e).since < 250) { pending = true; continue }
          }
          const stand = pickupStand(p, e.position, cell)
          if (!stand || (!stand.equals(p) && S.zoneRefuses(p))) continue
          target = { e, p, stand, cell }
          break
        }
        if (!target && !pending) break
        if (target) {
          const { e, p, stand, cell } = target
          const deadline = Math.min(end, now() + 6000)
          const stale = () => {
            if (!live(e) || !flo(e.position).equals(p)) return true
            const current = pickupCell(p)
            if (!current || current.airborne !== cell.airborne) return true
            const destination = stand.equals(p) ? current : pickupCell(stand)
            return !destination || destination.blocked || (focus && S.zoneRefuses(stand))
          }
          const isAborted = () => busy() || S.aborted() || now() >= deadline || stale()
          if (deadline <= now()) break
          active = { deadline, isAborted, onAbort: ctx?.onAbort?.bind(ctx) }
          const r = await S.goto(new goals.GoalNear(stand.x, stand.y, stand.z, 0.6), { dig: false, ms: deadline - now(), escalate: false, _pickup: active })
          n++
          ctx?.checkpoint()
          if (busy() || /^(replaced|goal changed|stopped|PathStopped|GoalChanged|exit interrupted)$/.test(r.err)) break
          S.check()
          if (!stale()) {
            tried.set(e, key(p))
            if (now() < deadline && cell.known && !cell.airborne && stand.equals(p) && /^(no path|nopath|NoPath)$/.test(r.err)) S.ban('i' + e.id, 60000)
          }
        }
        const remaining = end - now()
        if (remaining > 0) await S.wait(Math.min(target ? 120 : 50, remaining))
        if (focus && target) break
      }
      return n
    } finally {
      bot.off('playerCollect', collect)
      bot.off('goal_updated', changed)
    }
  }

  // Dig a block as a player would: get a view, dig, collect the drop.
  S.mine = async (b, { dig = true, pick = true, force = false, escalate = true, digTerrain = true, beforeDig = null } = {}) => {
    if (S.inProjectField?.() || !b || S.isAir(b) || digRefusal(b, force)) return false
    // no tool in the bag drops this block (S.equipFor refuses it below): no walk to it either. An approach with dig on runs the navigator's dig mode,
    // which breaks the stone and snow on the route by hand before that refusal (flag-no-tool: stone and snow dug bare-handed with no pickaxe in the bag)
    if (b.harvestTools && !S.toolFor(b).best) return false
    const owner = needsOreTool(b) ? S.ctx : null
    if (!(await S.approach(b, { dig, escalate, digTerrain }))) return false
    owner?.checkpoint()
    const h = S.hazardNear(b.position, 1)
    if (h.lava) { S.ban('b' + key(b.position), 30 * 60000); return false }
    const ok = await S.digBlock(b, { force, beforeDig })
    owner?.checkpoint()
    if (!ok) { S.ban('b' + key(b.position), 2 * 60000); return false }
    if (pick) await S.pickup(6, 4000)
    return true
  }

  // Mine up to `count` of the visible blocks matching `what` (regex or name list). Returns how many were mined.
  // escalate (default on, as before): a visible block no plain walk reaches may be walked to by nav's digging go-to. The coal step passes false (goals.js coal)
  S.gather = async (what, count, { radius = 40, dig = true, filter = null, needSight = true, ms = 240000, stopWhen = null, escalate = true } = {}, recovery) => {
    let got = 0, fails = 0
    const t0 = now(), re = what, skip = new Set()
    while (got < count && now() - t0 < ms) {
      S.check()
      if (stopWhen && stopWhen()) break
      if (S.freeSlots() <= 1) { S.progress('inventory full'); break }
      // established blocks (home, paths) and blocks that already failed are not candidates: picking the same refused stone again and again
      // was a tight loop that starved the event loop for two minutes
      let cands = S.seen(re, { radius, needSight }).filter(b => !skip.has(key(b.position)) && !(S.isEstablished && S.isEstablished(b)))
      if (filter) cands = cands.filter(filter)
      if (!cands.length) break
      if (recovery?.watch) {
        recovery.watch.close()
        recovery.watch = null
      }
      const b = cands[0]
      const drop = b.name === 'coal_ore' ? 'coal' : /^(deepslate_)?iron_ore$/.test(b.name) ? 'raw_iron' : null
      const before = recovery && drop ? S.count(drop) : null
      const ok = await S.mine(b, { dig, escalate })
      if (ok && before != null && S.count(drop) === before && recovery.ctx === S.ctx) {
        recovery.watch = watchOreDrop(b, drop, before, t0 + ms, stopWhen)
      }
      if (ok) { got++; fails = 0 } else { skip.add(key(cands[0].position)); if (++fails >= 8) break }
      await new Promise(r => setImmediate(r))
    }
    return got
  }

  // Observe only new entities between the last mine's pickup and gather's return
  // (including any inventory resync). Never initiate movement from an event.
  function watchOreDrop(b, drop, before, end, stopWhen) {
    const p = b.position, ctx = S.ctx, generation = api.nav?.nav?.generation
    const spawned = new Set()
    const spawn = e => { if (e.name === 'item' && e.position && flo(e.position).equals(p)) spawned.add(e) }
    const collect = (_, e) => spawned.delete(e)
    const close = () => {
      bot.off('entitySpawn', spawn)
      bot.off('playerCollect', collect)
      bot.off('goal_updated', changed)
    }
    const changed = goal => { if (goal) { spawned.clear(); close() } }
    bot.on('entitySpawn', spawn)
    bot.on('playerCollect', collect)
    bot.on('goal_updated', changed)
    function matchesDrop(e) {
      try { return e.getDroppedItem?.()?.name === drop } catch { return false }
    }
    async function finish() {
      if (!spawned.size || ctx !== S.ctx || generation !== api.nav?.nav?.generation) return
      ctx?.checkpoint()
      const entity = [...spawned].find(matchesDrop)
      if (!entity) return
      const ms = Math.min(1250, Math.min(end, S.stepDeadline || Infinity) - now())
      if (ms <= 0) return
      const allowed = () => entity.position && flo(entity.position).equals(p) && matchesDrop(entity) &&
        S.count(drop) === before && S.freeSlots() > 1 && !S.inProjectField?.() &&
        AIR.test(S.block(p)?.name) && !S.noDigAt(p, b.name) && !S.isEstablished?.(b, true) && !S.zoneRefuses(p) &&
        !stopWhen?.() && !S.hazardNear(p, 1).lava
      await S.pickup(6, ms, { entity, allowed })
    }
    return { close, finish }
  }

  // Chop whole trees: nearest visible log, then every log connected to it (bottom first).
  // escalate (default on, as before): a trunk no plain walk reaches may be walked to by nav's digging go-to. The wood step passes false (goals.js ensureWoodForTools)
  S.chopTree = async (want = 6, { compareWood = false, ms = 180000, escalate = true, digTerrain = true, onProtected } = {}) => {
    // Walter 2026-11-10: natural trees above ground are kept. Once the lit tree farm has grown trees (or the bag has a bootstrap supply) this
    // refuses, and the wood comes from api.treefarm.farm.harvest (tree_farm harvest) instead.
    // S.chopWhy: why a run cut no log (the wood step passes it on as its stepWhy, goals.js ensureWoodForTools; work order step-wood)
    S.chopWhy = null
    S.chopNatural = false
    try {
      const pol = api.treefarm && api.treefarm.naturalPolicy ? api.treefarm.naturalPolicy({ logs: S.logs() + Math.floor(S.planks() / 4) }) : null
      S.chopNatural = !pol || !!pol.natural
      if (pol && !pol.natural) { S.treeRefusal = pol.why; S.chopWhy = `tree farm keeps natural trees: ${pol.why}`; return 0 }
    } catch {}
    const t0 = now(); let got = 0, late = null
    const tally = { starts: 0, high: 0, banned: 0, walks: 0, left: 0, finish: null }
    const choice = compareWood && S.chopNatural ? require('./wood-choice') : null
    const restricted = b => digRefusal(b) || (choice && !choice.permitted(S, b))
    const protectedLogs = new Set()
    let stalledColumn = null
    // Beyond the ground pass's six-block reach (a base seven or more above the
    // bot), an open vertical remnant needs scaffold. Only recognize an immediate
    // repeat from the same spot, with the same supplies and no drops to walk to.
    function highColumn(tree) {
      const me = bot.entity.position, y = Math.floor(me.y), base = tree[0].position
      if (tree.length < 2 || tree.length >= 40 || base.y - y <= 6 || base.y - y > 40 ||
          !tree.every((b, i) => b.name === tree[0].name && b.position.equals(base.offset(0, i, 0)))) return null
      const feet = v(base.x, y, base.z)
      if (me.distanceTo(feet.offset(0.5, 0.5, 0.5)) > 4.6 || !isSoil(S.block(feet.offset(0, -1, 0)))) return null
      for (let h = y; h < base.y; h++) if (!AIR.test(S.block(v(base.x, h, base.z))?.name)) return null
      if (S.itemEntities(16).length) return null
      return JSON.stringify([key(me), key(base), tree[0].name, tree.length, S.items().map(i => [i.name, i.count])])
    }
    while (got < want && now() - t0 < ms) {
      S.check()
      const previousColumn = stalledColumn
      stalledColumn = null
      if (S.freeSlots() <= 1) { S.chopWhy = 'no free slot for a log'; break }
      if (S.inProjectField?.()) { S.chopWhy = 'project field'; return got }
      const logs = S.seen(LOG_RE, { radius: 48, needSight: true }).filter(b => !protectedLogs.has(key(b.position)))
      if (!logs.length) break
      tally.starts++
      // pick the log closest to the ground within the nearest few
      let start = logs[0], decision
      if (choice && tally.starts === 1) {
        const remaining = Math.min(ms, S.stepDeadline ? S.stepDeadline - now() : ms)
        try { decision = choice.choose(S, logs, want, remaining, digRefusal) } catch { /* no reliable comparison */ }
        if (decision) start = decision.best.start
      }
      // The ground pass takes 40 logs, but the remnant engine can follow
      // the whole group. Bound protection discovery at its 400-log limit.
      const group = []
      const seen = new Set([key(start.position)]), q = [start.position]
      const defAt = los.fastDefReader(bot)
      for (let i = 0; i < q.length && i < 400; i++) {
        const p = q[i], b = S.block(p)
        if (!b || !LOG_RE.test(b.name)) continue
        group.push(b)
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
          const nx = p.x + dx, ny = p.y + dy, nz = p.z + dz, k = `${nx},${ny},${nz}`
          if (seen.has(k)) continue
          seen.add(k)
          const nb = defAt ? defAt(nx, ny, nz) : S.block(v(nx, ny, nz))
          if (nb && LOG_RE.test(nb.name)) q.push(v(nx, ny, nz))
        }
      }
      // Refuse incomplete groups too (overflow or a stale block read).
      if (group.length !== q.length || group.some(restricted)) {
        protectedLogs.add(key(start.position))
        for (const b of group) protectedLogs.add(key(b.position))
        onProtected?.(group)
        continue
      }
      const tree = group.slice(0, 40).sort((a, b) => a.position.y - b.position.y)
      const probe = tally.starts === 1 && S.woodProbe?.selection(logs, start, decision)
      const before = decision && { logs: S.logs(), at: now() }
      // Only batch drops for short straight trunks on level, open ground.
      // Keep the ordinary reach and pickup sequence on slopes and in clutter.
      const base = tree[0]?.position
      const compact = !escalate && tree.length >= 4 && tree.length <= 6 &&
        base.y === Math.floor(bot.entity.position.y) && !S.banned('b' + key(base)) &&
        tree.every((b, i) => b.position.x === base.x && b.position.z === base.z && b.position.y === base.y + i) &&
        !S.hazardNear(base).lava && HORIZ.every(([x, z]) => {
          const p = base.offset(x, 0, z)
          return AIR.test(S.block(p)?.name) && AIR.test(S.block(p.offset(0, 1, 0))?.name) &&
            isSoil(S.block(p.offset(0, -1, 0)))
        })
      let cut = 0
      try {
        // Beside the stump the upper logs stay in eye reach. A failed
        // approach still gets the normal sightline and pickup fallbacks.
        const batch = compact && (reachOk(tree[tree.length - 1]) ||
          (await S.gotoNear(base, 1, { dig: false, escalate: false, ms: 12000 })).ok)
        for (const lg of tree) {
          if (S.freeSlots() <= 1) break                                       // a tree is felled whole (a count of `want` used to stop it mid-trunk); only a full bag stops it
          const cur = S.block(lg.position); if (!cur || !LOG_RE.test(cur.name)) continue
          if (lg.position.y - Math.floor(bot.entity.position.y) > 6) { tally.high++; continue }   // too high without a tower
          if (S.banned('b' + key(lg.position))) { tally.banned++; continue }                     // a walk just found it unreachable (S.approach bans it): no new walk to it in this run
          // walk to it, do not dig through the hillside to reach a trunk (Walter: the bot tears up terrain)
          tally.walks++
          const beforeDig = choice ? () => !restricted(cur) && S.block(cur.position)?.name === cur.name : null
          if (probe && tally.walks === 1) probe(cur)
          if (await S.mine(cur, { dig: false, pick: !batch, escalate, digTerrain, beforeDig })) { got++; cut++ }
        }
        if (batch && cut) await S.pickup(6, 4000)
      } catch (e) {
        // the step's time box ran out in the middle of this tree (S.check throws StepTimeout inside S.mine): the logs already cut are finished below, then the timeout ends the step
        if (!e || e.name !== 'StepTimeout') throw e
        late = e
      }
      if (!cut && !late) S.ban('b' + key(start.position), 5 * 60000)
      // Finish what was started (Walter 2026-11-11: half-cut trees, their remaining logs keeping whole canopies alive). Logs more than 6 above the bot, or hidden, are
      // skipped above; once the trunk is cut they stand on nothing, and the treefarm engine takes them the rest of the way down (pillar, leaves, canopy, descent) before
      // anything is replanted in the trunk column. A tree an earlier run left half-felled is finished too: its logs stand on nothing and a later run
      // starts on them (before this, their upper logs hung in the air for good: the run banned them and failed). The finisher refuses a living tree.
      // After a time box that ran out before any log was cut, the step ends as it is (the finisher is not started on the way out).
      if (cut || !late) {
        const left = tree.filter(lg => { const c = S.block(lg.position); return c && LOG_RE.test(c.name) })
        const tf = api.treefarm && api.treefarm.engine
        if (left.length && tf && typeof tf.finishRemnant === 'function' && S.ctx &&
            !S.inProjectField?.() && !left.some(restricted)) {
          // the finisher refuses a group with a log on soil (a living trunk's stump, which the ground pass may have skipped): it is handed the lowest log
          // that does not stand on soil, so the logs above a cut are taken down rather than left hanging (work order flag-leftover-trees)
          const onSoil = (lg) => isSoil(S.block(lg.position.offset(0, -1, 0)))
          const low = left.slice().sort((a, b) => (onSoil(a) - onSoil(b)) || (a.position.y - b.position.y))[0]
          const column = !cut && left.length === tree.length ? highColumn(left) : null
          // The ordinary failed-start ban above advances the scan. Keep
          // the result only for consecutive starts on this same column.
          if (column && column === previousColumn) { stalledColumn = column; continue }
          let r = null
          try { r = await tf.finishRemnant(S.ctx, low.position) } catch (e) { if (S.isAbort && S.isAbort(e)) throw e; log('CHOP', 'finishing the tree failed: ' + e.message) }
          if (r?.status === 'done' && r.noScaffold && !r.logs && r.left === left.length) stalledColumn = column
          if (r) { got += r.logs || 0; log('CHOP', `tree at ${key(low.position)}: ${left.length} log(s) stood after the ground pass, finishing: ${r.status}, cut ${r.logs || 0}, left ${r.left || 0}`) }
          tally.left = left.length; tally.finish = r ? r.status : 'error'
        }
      }
      // a felled tree is replanted where it stood (with a sapling of the same wood if we carry one)
      if (cut && tree.length) {
        const base = tree[0].position, g = S.block(base.offset(0, -1, 0)), c = S.block(base)
        const kind = tree[0].name.replace(/_log$/, '')
        const sap = S.items().find(i => i.name === kind + '_sapling') || S.items().find(i => /_sapling$/.test(i.name))
        if (sap && g && /^(grass_block|dirt|podzol|coarse_dirt)$/.test(g.name) && c && S.isAir(c)) { try { await S.placeAgainst(g, v(0, 1, 0), sap.name) } catch {} }
      }
      if (decision) {
        const { base, best } = decision
        log('WOOD_CHOICE', JSON.stringify({ nearest: base.start.position, chosen: best.start.position,
          nearestSeconds: [base.low, base.high], chosenSeconds: [best.low, best.high],
          savedSecondsLowerEstimate: base.low - best.high, visible: best.units, cut,
          bagDelta: S.logs() - before.logs, ms: now() - before.at }))
      }
      if (late) break                                                       // the time box is spent: no further tree is started
    }
    if (!got && !S.chopWhy) {
      const parts = [`${tally.high} log(s) above six blocks`, `${tally.banned} banned`, `${tally.walks} walk(s) to a log`]
      if (tally.left) parts.push(`${tally.left} left standing (finisher ${tally.finish})`)
      S.chopWhy = protectedLogs.size && !tally.walks ? 'no unprotected tree in sight' :
        tally.starts ? `no log cut: ${tally.starts} tree(s) tried, ${parts.join(', ')}` : 'no log in sight'
    }
    await S.pickup(10, 5000)
    if (late) throw late                                                    // the step still ends on its time budget, after the tree was finished
    return got
  }

  // ---------- placing ----------
  // torches: at least two blocks between any two (Walter 2026-11-10: torch-air-air-torch is the closest allowed spacing). Read cell by cell: findBlocks
  // returns the first `count` matches in its own search order, not the nearest, so a count cut can leave out the torch two blocks away.
  S.torchCrowded = (p) => { try {
    const defAt = los.fastDefReader(bot)
    const px = p.x, py = p.y, pz = p.z
    for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) for (let dz = -2; dz <= 2; dz++) {
      if (!dx && !dy && !dz) continue
      const b = defAt ? defAt(px + dx, py + dy, pz + dz) : bot.blockAt(v(px + dx, py + dy, pz + dz))
      if (b && (b.name === 'torch' || b.name === 'wall_torch')) return true
    }
    return false
  } catch { return false } }
  S.placeAgainst = async (ref, face, itemName, opts = {}) => {
    if (S.inProjectField?.() && (itemName === 'chest' || !canSpend(itemName, 1))) return false
    if (/^torch$/.test(itemName || '') && ref && ref.position && face && S.torchCrowded(ref.position.plus(face))) return false
    if (/^torch$/.test(itemName || '') && ref && ref.position && face && S.isShaftCell && S.isShaftCell(ref.position.plus(face))) return false
    // never a torch on the mob farm's spawning platform: one torch lights the whole 17-wide room and nothing spawns there (see S.noTorchAt)
    if (/^torch$/.test(itemName || '') && ref && ref.position && face && S.noTorchAt && S.noTorchAt(ref.position.plus(face))) return false
    const it = bot.inventory.items().find(i => i.name === itemName)
    if (!it) return false
    if (bot._meleeClose && Date.now() - (bot._meleeCloseAt || 0) < 500) return false   // a mob in reach: no placing while combat holds the sword
    // a click on a chest, furnace, table, bed or door uses it (opens its window, toggles it) and places nothing: the window left open
    // then breaks the next craft or chest ("Non-container window used as a container")
    if (ref && USES_CLICK.test(ref.name || '') && !bot.controlState?.sneak) { log('PLACE_SKIP', `${itemName}: a click on the ${ref.name} at ${ref.position} would use it, not place`); return false }
    markPlacing(bot, 2500)
    await bot.equip(it, 'hand').catch(() => {})
    // only ever place what was asked for: an equip that failed under lag (or a food swap by another layer) left sweet berries in the hand
    // and Smeo planted a berry bush on a birch spot (Walter, 03:05)
    if (!bot.heldItem || bot.heldItem.name !== itemName) { await S.wait(200); const it2 = bot.inventory.items().find(i => i.name === itemName); if (it2) await bot.equip(it2, 'hand').catch(() => {}) }
    if (!bot.heldItem || bot.heldItem.name !== itemName) { log('PLACE_FAIL', `${itemName}: not in hand (holding ${bot.heldItem ? bot.heldItem.name : 'nothing'})`); return false }
    try { await bot.lookAt(v(ref.position.x + 0.5 + face.x * 0.5, ref.position.y + 0.5 + face.y * 0.5, ref.position.z + 0.5 + face.z * 0.5), true) } catch {}
    if (!bot.heldItem || bot.heldItem.name !== itemName) return false
    if (S.inProjectField?.() && (itemName === 'chest' || !canSpend(itemName, 1))) return false
    // forced look (placeBlock's default turns the head over several ticks)
    try { if (typeof bot._placeBlockWithOptions === 'function') await bot._placeBlockWithOptions(ref, face, { forceLook: true, swingArm: 'right', ...(opts.half ? { half: opts.half } : {}) }); else await bot.placeBlock(ref, face); return true } catch (e) { log('PLACE_FAIL', `${itemName}: ${e.message}`); return false }
  }
  // The vanilla rules a placement must meet, checked before the click (live LAN 62616: three PLACE_FAIL "the block is still air" for a
  // furnace and a crafting table set down next to the bot).
  // S.bodyIn(cell): the entity whose box overlaps the cell, or null. A solid block is refused into any box that blocks building: the bot's
  // own 0.6 x 1.8 (standing at x = 5.85 its box reaches 6.15, into the next cell), a villager's, a cow's, another player's.
  S.bodyIn = (cell, pad = 0.01) => {
    const bodies = [bot.entity, ...Object.values(bot.entities || {}).filter(e => e && e !== bot.entity && e.isValid !== false && !NO_BLOCKS_BUILDING.test(e.name || ''))]
    for (const e of bodies) {
      const p = e && e.position
      if (!p) continue
      const w = (e.width || 0.6) / 2, h = e.height || 1.8
      if (p.x - w < cell.x + 1 + pad && p.x + w > cell.x - pad && p.y < cell.y + 1 + pad && p.y + h > cell.y - pad && p.z - w < cell.z + 1 + pad && p.z + w > cell.z - pad) return e
    }
    return null
  }
  // S.canClickFace(ref, face): the centre of that face is within 4.5 blocks of the eye and the ray to it meets `ref` first: never a click
  // through a wall, a pillar or the corner of a corridor (Walter's rule 1).
  S.canClickFace = (ref, face) => {
    const eye = S.eye(), c = v(ref.position.x + 0.5 + face.x * 0.5, ref.position.y + 0.5 + face.y * 0.5, ref.position.z + 0.5 + face.z * 0.5)
    const d = c.minus(eye), dist = d.norm()
    if (dist > 4.5) return false
    if (dist < 1e-6) return true
    try { const hit = los.fastRayWorld(bot).raycast(eye, d.scaled(1 / dist), dist + 0.15); return !!hit && !!hit.position && hit.position.equals(ref.position) } catch { return false }
  }
  // a cell of a 1-wide passage (open on two opposite sides, shut on the other two): a block there plugs the corridor, or walls the bot
  // into a dead end
  const openCell = (p) => S.passable(S.block(p)) && S.passable(S.block(p.offset(0, 1, 0)))
  const shutCell = (p) => S.solid(S.block(p)) || S.solid(S.block(p.offset(0, 1, 0)))
  const inPassage = (c) => HORIZ.slice(0, 2).some(([x, z]) => openCell(c.offset(x, 0, z)) && openCell(c.offset(-x, 0, -z)) && shutCell(c.offset(z, 0, x)) && shutCell(c.offset(-z, 0, -x)))
  // Find an open floor cell next to the bot and place `itemName` there. Returns the placed block or null.
  S.placeNear = async (itemName) => {
    const me = flo(bot.entity.position)
    const spots = []
    for (let dy = 0; dy >= -1; dy--) for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
      if (!dx && !dz) continue
      const cell = v(me.x + dx, me.y + dy, me.z + dz), floor = S.block(cell.offset(0, -1, 0)), here = S.block(cell), above = S.block(cell.offset(0, 1, 0))
      if (!floor || !here || !above) continue
      if (!S.solid(floor) || !S.isAir(here) || !S.passable(above)) continue
      // cells a plan keeps walkable (the shelter's floor and doorway: a table set down inside the door locked the bot out at night, 2026-11-05)
      if (typeof S.keepClear === 'function' && S.keepClear(cell)) continue
      if (USES_CLICK.test(floor.name) || inPassage(cell)) continue
      spots.push({ cell, floor, d: Math.abs(dx) + Math.abs(dz) + Math.abs(dy) })
    }
    spots.sort((a, b) => a.d - b.d)
    let tries = 0
    for (const s of spots) {
      if (tries >= 6) break
      // checked at the click: a mob may have walked in meanwhile
      if (S.bodyIn(s.cell) || !S.canClickFace(s.floor, v(0, 1, 0))) continue
      tries++
      if (!(await S.placeAgainst(s.floor, v(0, 1, 0), itemName))) continue
      await S.wait(250)
      const placed = S.block(s.cell)
      if (placed && placed.name === itemName) return placed
    }
    return null
  }

  // Underground (tunnels): never plug the corridor. Dig a niche into a side wall and put the block in there.
  S.placeInNiche = async (itemName) => {
    const me = flo(bot.entity.position)
    for (const [dx, dz] of HORIZ) {
      const cell = v(me.x + dx, me.y, me.z + dz), b = S.block(cell)
      if (!b || !S.solid(b) || CANT_BREAK.test(b.name)) continue
      if (S.hazardNear(cell, 1).lava || S.hazardNear(cell, 1).water) continue
      const head = S.block(cell.offset(0, 1, 0)); if (!head || !S.solid(head)) continue
      const floor = S.block(cell.offset(0, -1, 0)); if (!floor || !S.solid(floor)) continue
      if (USES_CLICK.test(floor.name)) continue     // a click on a chest or barrel under the niche would open it: no niche dug for nothing
      if (!(await S.digBlock(b))) continue
      await S.pickup(3, 1500)
      if (await S.placeAgainst(floor, v(0, 1, 0), itemName)) { await S.wait(250); const pl = S.block(cell); if (pl && pl.name === itemName) return pl }
    }
    return null
  }
  S.placed = []
  S.placeWork = async (itemName) => {
    if (S.inProjectField?.()) return null
    const b = (S.skyVisible() ? await S.placeNear(itemName) : await S.placeInNiche(itemName)) || (await S.placeNear(itemName))
    if (b) S.placed.push({ name: itemName, pos: b.position.clone() })
    return b
  }
  // Pick our portable table/furnace up again (they are reusable and must not wall in a corridor).
  S.reclaim = async () => {
    const keep = []
    for (const pl of S.placed) {
      const b = S.block(pl.pos)
      if (!b || b.name !== pl.name) continue
      if (S.dist(pl.pos) > 6) { keep.push(pl); continue }
      // a block still standing (no pickaxe for a furnace: the dig is refused) stays on the list for the next reclaim
      if (await S.approach(b, { dig: false, tries: 2 }) && await S.digBlock(b, { force: true })) await S.pickup(4, 2500); else keep.push(pl)
    }
    S.placed = keep
  }

  // ---------- crafting ----------
  S.tableNear = (r = 4.5) => { const ids = S.blockIds(['crafting_table']); const b = bot.findBlock({ matching: ids, maxDistance: r }); return b || null }
  // A remembered table a walk could not reach (walled off behind Walter's cobblestone) is banned for 10 minutes: live LAN 62616 (Wave 13D)
  // walked to the same unreachable table at (979, 52, 2624) three times in ten minutes. knownTable (and FS.knownTable, which goals.js and
  // plan.js ask when they count wood for a table) skips a banned table, so nothing plans with or walks to it until the ban ends.
  S.TABLE_BAN_MS = 10 * 60000
  S.tableBanned = (p) => S.banned('t' + key(p))
  S.knownTable = (r = 40) => {
    const ids = S.blockIds(['crafting_table'])
    const first = bot.findBlock({ matching: ids, maxDistance: r })
    if (!first || !S.tableBanned(first.position)) return first || null
    for (const p of bot.findBlocks({ matching: ids, maxDistance: r, count: 32 })) if (!S.tableBanned(p)) return bot.blockAt(p) || null
    return null
  }
  const tableReady = t => t && (S.canSee(t) || S.eye().distanceTo(t.position.offset(.5,.5,.5)) < 3)
  // a table to craft at must be in view: one in reach behind a wall (even within 3 blocks) is crafted at through the wall (rule 1)
  const tableInView = t => !!t && S.canSee(t)
  S.ensureTable = async (tableWalk = S.goto) => {
    let t = S.tableNear(4)
    if (tableInView(t)) return t
    t = S.knownTable(48)
    // a walk that failed can leave the table in reach behind its wall
    // one plain walk (`escalate: false`: a table walled off behind Walter's cobblestone is never dug out); a walk that does not end with a
    // table in view bans this one for 10 minutes, and the bag's own table is set down instead
    if (t) {
      const r = await tableWalk(S.lookAtGoal(t.position, 3.5), { dig: false, ms: 30000, escalate: false })
      if (r.ok || S.tableNear(4.4)) { const tt = S.tableNear(4.5); if (tableInView(tt)) return tt }
      S.ban('t' + key(t.position), S.TABLE_BAN_MS)
      log('TABLE_BAN', `walked to the table at (${t.position.x}, ${t.position.y}, ${t.position.z}) ${!!(r && r.ok)}, not in view: skipped for 10 min`)
    }
    if (!S.has('crafting_table')) { if (!(await S.craft('crafting_table', 1, { noTable: true }))) return null }
    const placed = await S.placeWork('crafting_table')
    return placed
  }

  // craft(name, count): make sure the bag has at least `count` of the item, crafting intermediates (planks, sticks, ...) as needed.
  // Check the actual recipe at every dispatch, including retries and recursive
  // ingredients. A different wood variant can be selected after the walk.
  function canSpend(name, qty) {
    const held = S.projectBill()[name] || 0
    return !held || S.count(name) >= held + qty
  }
  function craftBatch(recipe, times, table) {
    if (S.inProjectField?.() && recipe.delta.some(d => d.count < 0 &&
      !canSpend(mcData.items[d.id].name, -d.count * times))) throw Error('reserved project ingredients')
    return bot.craft(recipe, times, table)
  }
  S.craft = async (name, count = 1, { noTable = false, onHandOnly = false, depth = 0, tableWalk = S.goto } = {}) => {
    const item = mcData.itemsByName[name]
    if (!item) return false
    if (S.count(name) >= count) return true
    if (depth > 4) return false
    const need = count - S.count(name)
    const recipes = withPlankVariants(bot.recipesAll(item.id, null, !noTable), item, mcData, Recipe)   // stripped logs and woods make planks too (plankvariants.js)
    if (!recipes.length) return false
    const have = (id) => bot.inventory.count(id, null)
    const scored = recipes.map(r => {
      const times = Math.ceil(need / r.result.count)
      let missing = 0
      for (const d of r.delta) if (d.count < 0) missing += Math.max(0, -d.count * times - have(d.id))
      return { r, times, missing }
    }).sort((a, b) => a.missing - b.missing)
    for (let { r, times } of scored.slice(0, 24)) {
      // satisfy ingredients
      let okAll = true
      for (const d of r.delta) {
        if (d.count >= 0) continue
        const want = -d.count * times
        const ing = mcData.items[d.id]
        if (have(d.id) >= want) continue
        // A bounded fuel craft must not convert more logs trying alternate
        // stick recipes after the first recipe failed.
        if (onHandOnly) { okAll = false; break }
        if (!(await S.craft(ing.name, want, { noTable, depth: depth + 1, tableWalk }))) { okAll = false; break }
      }
      if (!okAll) continue
      let table = null
      if (r.requiresTable) {
        if (noTable) continue
        table = await S.ensureTable(tableWalk)
        if (!table) continue
        // a table in view but out of reach (at the bottom of a cellar): one plain walk (`escalate: false`; the default go-to escalates and digs
        // Walter's walls to get there). Still out of reach or sight after it, that table is banned for 10 minutes and the bag's own table is
        // set down instead of crafting at a table the server will not open
        if (!reachOk(table)) {
          await tableWalk(S.lookAtGoal(table.position, 3.5), { dig: false, ms: 20000, escalate: false })
          if (!reachOk(table) || !S.canSee(table)) {
            S.ban('t' + key(table.position), S.TABLE_BAN_MS)
            log('TABLE_BAN', `the table at (${table.position.x}, ${table.position.y}, ${table.position.z}) is out of reach after a plain walk: skipped for 10 min`)
            table = (S.has('crafting_table') || (await S.craft('crafting_table', 1, { noTable: true }))) ? await S.placeWork('crafting_table') : null
            if (!table || !reachOk(table)) continue
          }
        }
      }
      try {
        const near = table ? null : S.tableNear(4.5)
        const useTable = table || (tableInView(near) ? near : undefined)     // a 2x2 craft uses a table only in view
        // the planned recipe may name a different plank/log variant than the bag now holds ("missing ingredient"): re-resolve against the real
        // inventory, a recipe the bag covers for the whole count first (one plain log must not win over a stack of stripped wood)
        const left = count - S.count(name)
        let live = recipesFor(item, left, useTable || null)
        if (!live.length) live = recipesFor(item, 1, useTable || null)
        if (live.length) { const lr = live[0]; const per = lr.result.count || 1; r = lr; times = Math.ceil(left / per) }
        try { await craftBatch(r, times, useTable) } catch (e0) {
          // the inventory view lags a moment after the previous craft ("missing ingredient" with the items in the bag): wait, re-resolve, craft one batch at a time
          let e = e0
          if (/missing ingredient/i.test(String(e0.message))) {
            let made = 0
            for (let k = 0; k < times; k++) {
              await S.wait(600)
              const lv = recipesFor(item, 1, useTable || null)
              if (!lv.length) break
              try { await craftBatch(lv[0], 1, useTable); made++ } catch (e2) { e = e2; break }
            }
            if (made) e = null
          }
          if (e) {
          // inventory (2x2) crafts can time out on this server: retry at a crafting table
          if (!useTable && /updateSlot/.test(String(e.message)) && !noTable) {
            const tb = await S.ensureTable(tableWalk)
            if (!tb) throw e
            if (!reachOk(tb)) await tableWalk(S.lookAtGoal(tb.position, 3.5), { dig: false, ms: 20000, escalate: false })   // plain, as above
            if (!reachOk(tb)) throw e
            await craftBatch(r, times, tb)
          } else throw e
          }
        }
        S.stats.crafted++
        S.check()
        if (S.count(name) >= count) return true
      } catch (e) { log('CRAFT_FAIL', `${name}: ${e.message}`) }
    }
    return S.count(name) >= count
  }
  // Inventory (2x2) crafting is unreliable on this server (updateSlot:0 timeouts, then "missing ingredient"), crafting at a table is not.
  // So with a table in the bag every craft happens at a table: put it down, craft, pick it back up.
  // An interrupted craft can leave the crafting-table window open; every later craft or chest then fails ("Non-container window used as a container").
  S.closeWindows = () => { try { if (bot.currentWindow) bot.closeWindow(bot.currentWindow) } catch {} }
  const craftInner = S.craft
  // the client's view of the bag drifts from the server's on Walter's 1.21.6 worlds (2026-11-09, Earth map: logs the server had put in the
  // 2x2 grid were invisible to the bot, every craft timed out on 'updateSlot:0', and both bots made no planks in 20 minutes). A click
  // with a stale state id makes the server resend the whole inventory; whatever sits in the 2x2 grid then goes back into the bag.
  S.resyncInventory = async () => {
    try {
      (typeof bot._syncWindow === 'function' ? bot._syncWindow(bot.inventory).catch(() => {}) : null)
      await new Promise(r => setTimeout(r, 500))
      for (const sl of [1, 2, 3, 4]) { if (bot.inventory.slots[sl]) { try { await bot.clickWindow(sl, 0, 1) } catch {} await new Promise(r => setTimeout(r, 150)) } }
      if (bot.inventory.selectedItem) { const free = bot.inventory.firstEmptyInventorySlot(); if (free != null) { try { await bot.clickWindow(free, 0, 0) } catch {} } }
    } catch {}
  }
  S.craft = async (name, count = 1, o = {}) => {
    if (!(o.depth > 0)) S.closeWindows()
    if (!(o.depth > 0)) await S.resyncInventory()
    if (S.count(name) >= count) return true
    // Optional follow-up at the current table. No ingredient recursion, walk,
    // placement, alternate recipe or retry, even on a missing-ingredient error.
    if (o.nearbyOnce) {
      const item = mcData.itemsByName[name]
      const planks = PLANK_RE.test(name)
      const material = o.nearbyOnce()
      if (!item || !material || count - S.count(name) !== (planks ? 4 : 1)) return false
      const table = S.tableNear(4)
      if (!tableReady(table) || !reachOk(table) || (planks && !S.canSee(table))) return false
      const recipe = recipesFor(item, 1, table).find(r =>
        (!planks || r.result.count === 4) &&
        r.delta.some(d => d.count === (planks ? -1 : -3) && mcData.items[d.id].name === material))
      if (!recipe) return false
      S.check()
      try { await craftBatch(recipe, 1, table) } catch (e) {
        if (S.isAbort(e) || e.name === 'StepTimeout') throw e
        log('CRAFT_FAIL', `${name}: ${e.message}`)
        return false
      }
      S.stats.crafted++
      S.check()
      return S.count(name) >= count
    }
    let placed = null
    // This search only guards placement. Recipe dispatch still finds its own live station.
    if (!o.noTable && !(o.depth > 0) && name !== 'crafting_table' && S.has('crafting_table') && !S.tableNear(4.5)) { try { placed = await S.placeWork('crafting_table') } catch {} }
    try {
      let ok = await craftInner(name, count, o).catch(() => false)
      // a craft at the table that did not come through (the table window drifts like the bag: 'updateSlot:0 did not fire' crafting
      // ladders, 03:18): close it, resync, and try once more
      if (!ok && !(o.depth > 0) && S.count(name) < count) { S.closeWindows(); await S.resyncInventory(); ok = await craftInner(name, count, o).catch(() => false) }
      return ok
    } finally { if (placed) { try { await S.reclaim() } catch {} } }
  }

  // ---------- furnace ----------
  // A furnace a walk could not reach (sealed in Walter's cobblestone smithy) is banned for 10 minutes, as a table is (S.tableBanned): the
  // escalating walk S.ensureFurnace used to make dug two blocks out of the smithy wall (Waves 15C and 17A). S.furnaceNear (and
  // FS.furnaceNear, which goals.js and plan.js ask) skips a banned furnace; with no ban it is the one findBlock it always was.
  S.FURNACE_BAN_MS = 10 * 60000
  S.furnaceBanned = (p) => S.banned('f' + key(p))
  S.furnaceNear = (r = 4.5) => {
    const ids = S.blockIds(['furnace'])
    const first = bot.findBlock({ matching: ids, maxDistance: r })
    if (!first || !S.furnaceBanned(first.position)) return first || null
    for (const p of bot.findBlocks({ matching: ids, maxDistance: r, count: 32 })) if (!S.furnaceBanned(p)) return bot.blockAt(p) || null
    return null
  }
  S.ensureFurnace = async () => {
    let f = S.furnaceNear(4)
    if (f && S.canSee(f)) return f
    f = S.furnaceNear(40)
    // one plain walk (`escalate: false`: a furnace walled in is never dug out); a walk that does not end with a furnace in view bans this one
    // for 10 minutes, and the bag's own furnace is set down instead
    if (f) {
      const r = await S.goto(S.lookAtGoal(f.position, 3.5), { ms: 30000, dig: false, escalate: false })
      const ff = S.furnaceNear(4.5); if (ff && S.canSee(ff)) return ff
      S.ban('f' + key(f.position), S.FURNACE_BAN_MS)
      log('FURNACE_BAN', `walked to the furnace at (${f.position.x}, ${f.position.y}, ${f.position.z}) ${!!(r && r.ok)}, not in view: skipped for 10 min`)
    }
    if (!S.has('furnace')) { if (!(await S.craft('furnace', 1))) return null }
    return await S.placeWork('furnace')
  }
  S.fuelPlan = (n = 1, { keepLogs = 0, emptyFuelSlot = false } = {}) => { // what to burn: junk wooden tools when they cover the job (that uses them up), then coal/charcoal, planks, logs
    const inv = {}; for (const it of bot.inventory.items()) inv[it.name] = (inv[it.name] || 0) + it.count
    if (S.inProjectField?.()) for (const [name, qty] of Object.entries(S.projectBill())) inv[name] = Math.max(0, (inv[name] || 0) - qty)
    try { const j = (S.junk ? S.junk() : []).filter(i => /^wooden_/.test(i.name)); if (j.length && j.length >= n) return { name: j[0].name, per: 1, have: j.filter(i => i.name === j[0].name).length } } catch {}
    // A furnace takes one fuel type at a time. Avoid running dry and reopening
    // it when charcoal alone covers the load. Keep the existing choice for
    // loads reaching the watchdog's 150 s furnace wait at 10 s per item.
    if (emptyFuelSlot && n > 8 && n < 15 && inv.coal === 1 && inv.charcoal >= 2) {
      return { name: 'charcoal', per: 8, have: inv.charcoal }
    }
    for (const n of ['coal', 'charcoal']) if (inv[n]) return { name: n, per: 8, have: inv[n] }
    // FUEL_SET: crimson and warped planks, stems and hyphae never burn; stripped logs and wood blocks do (stripped_spruce_wood alone gave no fuel).
    // Stripped wood last: any bag the old rule found fuel in gets the same answer (expedition.js turns a *_log fuel into *_planks by name).
    for (const n of Object.keys(inv)) if (inv[n] && PLANK_RE.test(n) && FUEL_SET.has(n)) return { name: n, per: 1.5, have: inv[n] }
    const logsFirst = Object.keys(inv).sort((a, b) => a.startsWith('stripped_') - b.startsWith('stripped_'))
    for (const n of logsFirst) if (LOG_RE.test(n) && FUEL_SET.has(n) && inv[n] - keepLogs > 0) return { name: n, per: 1.5, have: inv[n] - keepLogs }     // keepLogs: logs the caller wants left in the bag
    return null
  }
  // Smelt `n` of `input` (item name). Blocks until done (abortable). Returns number produced.
  S.smelt = async (input, n, { keepFuelLogs = 0, minLogsAfterSmelt = 0, keepCharcoal = 0 } = {}, receipt = {}) => {
    const have = S.count(input); n = Math.min(n, have)
    if (n <= 0) return 0
    let fuel = S.fuelPlan(n, { keepLogs: keepFuelLogs }); if (!fuel) return 0
    const furnaceBlock = await S.ensureFurnace(); if (!furnaceBlock) return 0
    if (S.inProjectField?.() && (!canSpend(input, n) || S.projectBill().glass)) return 0
    S.closeWindows()
    let f
    try { f = await bot.openFurnace(furnaceBlock) } catch (e) { log('FURNACE_OPEN_FAIL', e.message); return 0 }
    const inItem = mcData.itemsByName[input]
    let produced = 0
    try {
      // a furnace left with output or another input in it refused the new load ('destination full', torches failed x5): empty it first
      try { if (f.outputItem()) await f.takeOutput() } catch {}
      try { const li = f.inputItem(); if (li && li.name !== input) await f.takeInput() } catch {}
      try {
        const fi = f.fuelItem()
        // Never displace existing coal to apply the mixed-fuel optimization.
        if (!fi && fuel.name === 'coal' && fuel.have === 1 && n > 8 && n < 15) {
          const full = S.fuelPlan(n, { keepLogs: keepFuelLogs, emptyFuelSlot: true })
          if (full?.name === 'charcoal' && full.have >= 2 + keepCharcoal) fuel = full
        }
        if (fi && fi.name !== fuel.name) await f.takeFuel()
      } catch {}
      const need = Math.ceil(n / fuel.per)
      const fuelItem = mcData.itemsByName[fuel.name]
      let qty = Math.min(need + (fuel.per < 2 ? 1 : 0), fuel.have)
      // Recheck after opening the furnace. Cap even the spare fuel item,
      // and leave enough of the selected species for the input transfer.
      if (minLogsAfterSmelt && LOG_RE.test(input)) {
        const spare = S.logs() - minLogsAfterSmelt - n
        if (spare < 0 || S.count(input) < n) return 0
        if (LOG_RE.test(fuel.name)) {
          qty = Math.min(qty, spare, S.count(fuel.name) - (fuel.name === input ? n : 0))
          if (qty < need) return 0
        }
      }
      if (S.inProjectField?.() && !canSpend(fuel.name, qty)) return 0
      if (fuel.name === 'charcoal' && keepCharcoal && S.count('charcoal') - qty < keepCharcoal) return 0
      await f.putFuel(fuelItem.id, null, qty)
      if (S.inProjectField?.() && !canSpend(input, n)) return 0
      await f.putInput(inItem.id, null, n)
      // the nominal time (10 s an item) and on while the output keeps growing: on a lagging server 8 raw iron gave 1 ingot in the
      // nominal 99 s and the rest went back to the bag (17:04); give up only after 30 s with no new item, or three times the nominal time
      const t0 = now(), limit = n * 10500 + 15000
      let lastCount = 0, lastGain = now()
      while (now() - t0 < limit * 3) {
        await S.wait(1000)
        const out = f.outputItem(), c = out ? out.count : 0
        if (c >= n) break
        if (c > lastCount) { lastCount = c; lastGain = now() }
        if (now() - t0 > limit && now() - lastGain > 30000) break
        S.progress(`smelting ${input} ${c}/${n}`)
      }
      const out = f.outputItem()
      if (out) {
        const selfFuel = fuel.name === SMELT_OF[input] && out.name === fuel.name
        const beforePickup = selfFuel ? S.count(fuel.name) : 0
        produced = out.count
        await f.takeOutput()
        if (selfFuel) receipt.collected = Math.min(produced, S.count(fuel.name) - beforePickup)
      }
      try { const left = f.inputItem(); if (left) await f.takeInput() } catch {}
      try { const fl = f.fuelItem(); if (fl) await f.takeFuel() } catch {}
    } catch (e) { if (S.isAbort(e)) { try { f.close() } catch {} ; throw e } log('SMELT_ERR', e.message) }
    try { f.close() } catch {}
    return produced
  }

  // ---------- eating ----------
  S.eat = async () => {
    if (bot.food >= 18) return false
    // never bread in the hand with a mob in reach: fight first (today's cave deaths had food out while mobs hit point-blank)
    if (S.hostilesNear(5).length || (bot._meleeClose && Date.now() - (bot._meleeCloseAt || 0) < 500)) return false
    let best = null
    for (const it of bot.inventory.items()) {
      const f = mealValue(it.name); if (!f) continue
      if (!best || f > FOOD_VALUE[best.name]) best = it
    }
    if (!best) return false
    try { await bot.equip(best, 'hand'); await bot.consume(); return true } catch (e) { return false }
  }

  // ---------- hunting ----------
  // animals standing inside one of our built pens are livestock (brain/husbandry decides which of them are culled): the hunting skills leave them alone
  S.penned = (e) => {
    try {
      const H = bot._husbandry; if (!H || !H.state || !H.state.pens.length) return false
      const { inBox } = require('../husbandry/herd'), { boxOf } = require('../husbandry/blueprint')
      return H.state.pens.some(p => p.built && inBox(e.position, boxOf(p)))
    } catch { return false }
  }
  S.animals = (kinds = Object.keys(PASSIVE_FOOD), radius = 40) => {
    const me = bot.entity.position, out = []
    for (const e of Object.values(bot.entities)) {
      if (!e || !e.position || e === bot.entity) continue
      if (!kinds.includes(e.name)) continue
      const d = e.position.distanceTo(me); if (d > radius) continue
      if (S.penned(e)) continue
      if (!S.canSee(e)) continue
      out.push({ e, d })
    }
    return out.sort((a, b) => a.d - b.d).map(o => o.e)
  }
  S.bestWeapon = async () => {
    const order = ['netherite_sword', 'diamond_sword', 'iron_sword', 'stone_sword', 'golden_sword', 'wooden_sword', 'netherite_axe', 'diamond_axe', 'iron_axe', 'stone_axe', 'wooden_axe']
    for (const n of order) { const it = bot.inventory.items().find(i => i.name === n); if (it) { await bot.equip(it, 'hand').catch(() => {}); return it } }
    return null
  }
  S.kill = async (e, { ms = 25000 } = {}) => {
    const t0 = now()
    await S.bestWeapon()
    try { await api.safehand.ensureSafeForMove() } catch {}
    S.setMoves(false)
    while (now() - t0 < ms) {
      S.check()
      if (!bot.entities[e.id] || e.isValid === false) { S.stats.killed++; break }
      const d = e.position.distanceTo(bot.entity.position)
      if (d > 3.2) {
        bot.pathfinder.setGoal(new goals.GoalFollow(e, 2), true)
        await S.wait(300)
      } else {
        bot.pathfinder.setGoal(null)
        if (S.canSee(e)) { try { await bot.lookAt(e.position.offset(0, e.height * 0.6, 0), true); bot.attack(e) } catch {} }
        await S.wait(550)
      }
    }
    S.stopMoving()
    await S.wait(400)
    await S.pickup(10, 6000)
  }

  // ---------- safe tunnelling ----------
  // Clear one cell of a tunnel safely. Returns 'ok' | 'lava' | 'water' | 'fail'.
  S.clearCell = async (p) => {
    const b = S.block(p)
    if (!b) return 'fail'
    if (S.passable(b)) return 'ok'
    // a ladder is a way through, not an obstacle: tunnels started at the shaft bottom cleared its two bottom rungs again and again (05:04)
    if (b.name === 'ladder') return 'ok'
    if (b.name === 'lava') return 'lava'
    if (S.isWaterish(b)) return 'water'
    const h = S.hazardNear(p, 1)
    if (h.lava) return 'lava'
    // water comes in through faces only: a diagonal neighbour stays put when this cell opens
    if (h.water && SIX.some(([dx, dy, dz]) => S.isWaterish(S.block(v(p.x + dx, p.y + dy, p.z + dz))))) return 'water'
    if (!(await S.approach(b, { dig: false, tries: 2 }))) return 'fail'
    if (!(await S.digBlock(b, { force: !CANT_BREAK.test(b.name) }))) return 'fail'
    // a gravel/sand column above refills the cell as it falls: keep digging until the cell stays open (walking into falling gravel suffocated the bot 4 times)
    for (let i = 0; i < 12; i++) {
      await S.wait(350)
      const nb = S.block(p)
      if (!nb || S.passable(nb)) return 'ok'
      if (!/gravel|sand|concrete_powder|suspicious/.test(nb.name)) return 'ok'
      if (!(await S.digBlock(nb, { force: true }))) return 'fail'
    }
    return S.passable(S.block(p)) ? 'ok' : 'fail'
  }

  // Nearby dangerous things
  S.hostilesNear = (r = 16) => {
    const me = bot.entity.position, out = []
    for (const e of Object.values(bot.entities)) {
      if (!e || !e.position || e === bot.entity) continue
      if (!HOSTILE.test(e.name || '')) continue
      if (bot._mobIgnored && bot._mobIgnored(e)) continue
      // a calm enderman is no threat (metadata 17/18: angry/staring); counting it held the cave reflex on for 14 minutes (03:49)
      if (e.name === 'enderman') { const md = e.metadata || []; if (md[17] !== true && md[18] !== true) continue }
      if (e.position.distanceTo(me) <= r) out.push(e)
    }
    return out
  }
  S.isNight = () => require('./daylight').darkOutside(bot)       // the night clock or a thunderstorm (daylight.js)
  S.underground = () => { const p = bot.entity.position; const top = bot.world.getColumn ? null : null; return p.y < 55 || !S.skyVisible() }
  S.skyVisible = () => {
    const p = flo(bot.entity.position)
    // the whole column up to the build limit: 38 blocks made a tall cavern look like the surface and goSurface answered "already up"
    const top = bot.game && bot.game.height ? bot.game.height + (bot.game.minY || 0) : 320
    const defAt = S.block === defaultBlock ? los.fastDefReader(bot) : null
    const px = p.x, pz = p.z
    for (let y = p.y + 2; y < top; y++) {
      const b = defAt ? defAt(px, y, pz) : S.block(v(px, y, pz))
      if (b && b.boundingBox === 'block') return false
    }
    return true
  }
  S.dist = (p) => bot.entity.position.distanceTo(p)

  // the held item drifts the same way as the bag (Walter 2026-11-09 watched OzoGo444 chop a tree with a sword and its fist and then jump in
  // place: the nav pillar's 'Server refused to place dirt' - the bot thought it held dirt). A light resync every 12 s while nothing is being
  // clicked, dug or opened keeps the bot's view of its bag and hand close to the server's; equip asks for one first when the last is old.
  // Only routine maintenance yields to the survey. Explicit equip and recovery still need light().
  const surveying = () => api.scheduler?.running?.name === 'board.teaching'
  const light = () => { try { (typeof bot._syncWindow === 'function' ? bot._syncWindow(bot.inventory).catch(() => {}) : null); bot._lastResyncAt = Date.now() } catch {} }
  S.resyncLight = light
  if (!bot._resyncTimer || bot._equipWrapped !== 4) {
    bot._lastClickAt = 0
    if (!bot._clickStamped) { const oc = bot.clickWindow.bind(bot); bot.clickWindow = (...a) => { bot._lastClickAt = Date.now(); return oc(...a) }; bot._clickStamped = true }
    if (bot._equipWrapped !== 4) {
      const oe = (bot._equipOrig = bot._equipOrig || bot.equip.bind(bot))
      bot.equip = async (item, dest, oreOwner = null) => {
        if (Date.now() - (bot._lastResyncAt || 0) > 4000 && !bot.currentWindow) {
          light(); await new Promise(r => setTimeout(r, 350))
          oreOwner?.checkpoint()
          if (item && item.type != null) {
            const fresh = bot.inventory.items().find(i => i.type === item.type)
            // gone once the server's view is in: the bot was about to pillar with dirt it no longer had and jumped in place holding a
            // sword (Smeo444, 03:14). Say so instead of going on with a phantom item
            if (!fresh) throw new Error('no ' + (item.name || 'item') + ' in the bag')
            item = fresh
          }
        }
        if ((dest === 'hand' || dest == null) && item && typeof item.slot === 'number' && (item.slot < 36 || item.slot > 44) && typeof bot.clickWindow === 'function' && !bot.currentWindow) {
          try {
            await bot.clickWindow(item.slot, 8, 2)
            oreOwner?.checkpoint()
            if (bot.quickBarSlot !== 8) bot.setQuickBarSlot(8)
            await new Promise(r => setTimeout(r, 60))
          } catch {}
          oreOwner?.checkpoint()
          if (!bot.heldItem || bot.heldItem.type !== item.type) await oe(bot.inventory.items().find(i => i.type === item.type) || item, dest)
        } else await oe(item, dest)
        // the hand: check it took (one more resync and one retry when it did not)
        if (dest === 'hand' || dest == null) {
          if (!bot.heldItem || bot.heldItem.type !== item.type) {
            oreOwner?.checkpoint()
            light(); await new Promise(r => setTimeout(r, 350))
            oreOwner?.checkpoint()
            const f2 = bot.inventory.items().find(i => i.type === item.type)
            if (!f2) throw new Error('no ' + (item.name || 'item') + ' in the bag')
            if (!bot.heldItem || bot.heldItem.type !== item.type) await oe(f2, dest)
          }
        }
      }
      bot._equipWrapped = 4
    }
  }
  if (bot._resyncTimer) clearInterval(bot._resyncTimer)
  bot._resyncTimer = setInterval(() => { try { if (surveying() || !bot.entity || bot.currentWindow || bot.targetDigBlock || Date.now() - (bot._lastClickAt || 0) < 3000) return; S.resyncLight() } catch {} }, 12000)
  // ---- a fixed hotbar (Walter 2026-11-10: "if I have a sword, it's always in slot 1"): 1 sword, 2 pickaxe, 3 axe, 4 shovel, 5 building
  // block, 6 torches, 7 food, 8 ladders (else a bow), 9 free. Sorted every 30 s while nothing else is going on, one hotbar-swap click per
  // slot that is wrong, then a resync. It also makes a wrong tool in hand easy to spot. ----
  const TIER = (n) => /netherite/.test(n) ? 6 : /diamond/.test(n) ? 5 : /iron/.test(n) ? 4 : /stone/.test(n) ? 3 : /golden/.test(n) ? 2 : /wooden/.test(n) ? 1 : 0
  const bestOf = (re) => bot.inventory.items().filter(i => re.test(i.name)).sort((a, b) => TIER(b.name) - TIER(a.name) || b.count - a.count)[0]
  const FOOD = /^(bread|cooked_[a-z_]+|baked_potato|apple|golden_carrot|carrot|sweet_berries|pumpkin_pie|cookie|melon_slice|dried_kelp)$/
  const LAYOUT = [
    () => bestOf(/_sword$/), () => bestOf(/_pickaxe$/), () => bestOf(/_axe$/), () => bestOf(/_shovel$/),
    () => bestOf(/^(cobblestone|cobbled_deepslate|dirt|stone|andesite|diorite|granite|tuff)$/), () => bestOf(/^torch$/),
    () => bestOf(FOOD), () => bestOf(/^ladder$/) || bestOf(/^bow$/), () => null]
  S.sortHotbar = async () => {
    // never while a job holds the hands (a pillar or a placement in progress: a slot swap mid-jump changes the held block)
    if (!bot.entity || bot.currentWindow || bot.targetDigBlock || bot.usingHeldItem || Date.now() < (bot._placingUntil || 0) || (bot._reflexes && bot._reflexes.heldByOther && bot._reflexes.heldByOther('hands', 'hotbar'))) return 0
    if (bot._combat && bot._combat.engaged && bot._combat.engaged()) return 0
    let moved = 0
    for (let k = 0; k < 8; k++) {
      // Dispatch can happen during a swap or its pause. Defer sorting for 500 ms
      // after digging, using the digging plugin's clock (older clients used Date).
      if (surveying()) return moved
      const dug = bot.lastDigTime
      if (dug != null && (dug instanceof Date ? Date.now() : performance.now()) - dug < 500) return moved
      if (k === bot.quickBarSlot) continue
      const want = LAYOUT[k](); if (!want) continue
      if (want.slot === 36 + bot.quickBarSlot) continue
      const target = 36 + k, cur = bot.inventory.slots[target]
      if (cur && cur.type === want.type && cur.name === want.name) continue
      // already elsewhere in the hotbar at a slot the layout fills with something else: still swap it in
      if (want.slot === target) continue
      try { await bot.clickWindow(want.slot, k, 2); moved++ } catch {}
      await new Promise(r => setTimeout(r, 120))
    }
    if (moved && !surveying()) { try { S.resyncLight && S.resyncLight() } catch {} }
    return moved
  }
  if (bot._hotbarTimer) clearInterval(bot._hotbarTimer)
  bot._hotbarTimer = setInterval(() => { if (Date.now() - (bot._lastClickAt || 0) < 5000) return; S.sortHotbar().catch(() => {}) }, 30000)
  // ---------- skill contract (issue #443, roadmap #439): prerequisites, predictions and verified outcomes for the iron-trip skills ----------
  // goto, gather, craft and smelt keep their signatures and return values; each call is now checked BEFORE the expensive work (a missing tool, ingredient, fuel, station, target or
  // permission is a structured rejection with a recovery option and the legacy "no": 0 / false / { ok: false }) and read from the world AFTER (bag, position, chest), so a false
  // success, a partial result or a cancellation is told apart and recorded (bot._runInfo.trace, `verified: 'checked'` only when measured). S.store and S.fetch are the storage skills.
  // Library: brain/skillcontract (pure, tested with fixtures). Interface, rollback and limits: brain/INTERFACE.md section 16.
  // Rollback with no restart: BRAIN_SKILLCONTRACT=off, an empty brain/state/skillcontract-off, or S.contract.off = true: every wrapper then just calls the original.
  {
    const SC = require('../skillcontract')
    const fs = require('fs')
    const invCounts = () => { const o = {}; for (const it of bot.inventory.items()) o[it.name] = (o[it.name] || 0) + it.count; return o }
    const recipeMemo = new Map()
    // every recipe for an item, in the shape the plan wants: the SAME list S.craft searches (bot.recipesAll with a table, plus the stripped-log planks variants); null = cannot read recipes
    const recipesOf = (name) => {
      if (recipeMemo.has(name)) return recipeMemo.get(name)
      let out = null
      try {
        const item = mcData.itemsByName[name]
        if (!item) out = []
        else if (typeof bot.recipesAll === 'function') out = withPlankVariants(bot.recipesAll(item.id, null, true), item, mcData, Recipe).map(r => ({ result: { count: r.result.count }, requiresTable: !!r.requiresTable, ingredients: r.delta.filter(d => d.count < 0).map(d => ({ name: mcData.items[d.id].name, count: -d.count })) }))
      } catch { out = null }
      recipeMemo.set(name, out); return out
    }
    const blockMemo = new Map()
    const blocksMatching = (what) => { const k = String(what); if (!blockMemo.has(k)) blockMemo.set(k, mcData.blocksArray.filter(b => (what instanceof RegExp ? what.test(b.name) : Array.isArray(what) ? what.includes(b.name) : false))); return blockMemo.get(k) }
    const asVec = (p) => !p ? null : Array.isArray(p) ? v(p[0], p[1], p[2]) : (p.position ? p.position : p.x != null ? v(p.x, p.y, p.z) : null)
    const registryFile = process.env.BOT_REGISTRY || require('path').join(__dirname, '..', '..', '..', 'bot-shared', 'registry.json')
    S.privateChests = () => {
      const file = api.statePath('private-chests.json')
      if (!fs.existsSync(file)) return []
      const list = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!Array.isArray(list) || !list.every(p => Array.isArray(p) && p.length === 3 && p.every(Number.isInteger))) throw new Error('invalid private chest list')
      return list
    }
    const env = {
      mc: mcData, inv: invCounts, freeSlots: () => bot.inventory.emptySlotCount(),
      pos: () => { const p = bot.entity && bot.entity.position; return p ? [p.x, p.y, p.z] : null },
      recipesOf,
      tableOk: () => !!(S.has('crafting_table') || S.tableNear(4.5) || S.knownTable(40)),
      furnaceOk: () => !!(S.has('furnace') || S.furnaceNear(4.5) || bot.findBlock({ matching: S.blockIds(['furnace']), maxDistance: 40 })),
      fuelPlan: (n, o) => S.fuelPlan(n, { keepLogs: (o && o.keepFuelLogs) || 0 }), smeltOf: SMELT_OF,
      blocksMatching,
      // the first thing the gather loop would do: the matching blocks in view (same radius, same line-of-sight rule, established blocks and the caller's filter left out)
      visibleTargets: (what, o = {}) => { let c = S.seen(what, { radius: o.radius || 40, needSight: o.needSight !== false }).filter(b => !(S.isEstablished && S.isEstablished(b))); if (typeof o.filter === 'function') c = c.filter(o.filter); return c },
      goalTarget: (g) => { if (!g) return null; if (g.pos && g.pos.x != null) return { x: g.pos.x, y: g.pos.y, z: g.pos.z }; if (g.x != null && g.z != null) return { x: g.x, y: g.y != null ? g.y : undefined, z: g.z }; return null },
      canMine: (b) => !(b.harvestTools && !S.toolFor(b).best),          // S.mine's own rule: a block with a harvest list and no tool in the bag for it is not walked to
      zoneRefuses: (tg) => S.zoneRefuses(tg),
      arrived: (g) => { try { if (g && g.constructor && g.constructor.name === 'GoalLookAtBlock' && g.pos) return bot.entity.position.distanceTo(v(g.pos.x + 0.5, g.pos.y + 0.5, g.pos.z + 0.5)) <= 4.6; if (g && typeof g.isEnd === 'function') return !!g.isEnd(S.flo(bot.entity.position)) } catch {} return null },
      container: (p) => { const pv = asVec(p); if (!pv) return null; const b = S.block(pv); if (!b) return null; return { name: b.name, inReach: reachOk(b), canSee: S.canSee(b), dist: S.eye().distanceTo(v(b.position.x + 0.5, b.position.y + 0.5, b.position.z + 0.5)) } },
      isPrivate: (p) => {
        const pv = asVec(p)
        if (!pv) return true
        const reserved = require('../storage-model').reservedFromFile(registryFile, { strict: true })
        const privateKeys = new Set(S.privateChests().map(q => q.join(',')))
        const blocked = q => reserved.has([q.x, q.y, q.z].join(',')) || privateKeys.has([q.x, q.y, q.z].join(','))
        if (blocked(pv)) return true
        const b = S.block(pv)
        // A double chest exposes both halves in one window.
        if (b && /^(trapped_)?chest$/.test(b.name) && b.getProperties?.().type !== 'single') {
          return [[1,0],[-1,0],[0,1],[0,-1]].some(([x,z]) => blocked(v(pv.x+x,pv.y,pv.z+z)))
        }
        return false
      }
    }
    const specs = SC.makeSpecs(env)
    specs.smelt.fuelNames = () => FUEL
    let offAt = 0, offVal = false
    const enabled = () => {
      if (S.contract && S.contract.off) return false
      if (Date.now() - offAt > 5000) { offAt = Date.now(); offVal = SC.switchedOff({ env: process.env, exists: () => fs.existsSync(api.statePath('skillcontract-off')) }) }
      return !offVal
    }
    // ---- skill learning (issue #451, roadmap #439): cost, reliability and yield learned from the measured attempts above. ADVISORY: nothing in play reads it; it only observes the contract. ----
    // Library: brain/skilllearn. One file per world and player (api.worldId / BOT_WORLD_ID, and the profile or account name) under brain/state/skilllearn/; with no identity it learns in memory and writes nothing.
    // Rollback with no restart: BRAIN_SKILLLEARN=off, an empty brain/state/skilllearn-off, or S.learn.off = true (recording stops; skills and the contract run exactly as before). Interface and limits: brain/INTERFACE.md section 17.
    const SL = require('../skilllearn')
    let learnOffAt = 0, learnOffVal = false
    const learnOn = () => {
      if (S.learn && S.learn.off) return false
      if (Date.now() - learnOffAt > 5000) { learnOffAt = Date.now(); learnOffVal = SL.switchedOff({ env: process.env, exists: () => fs.existsSync(api.statePath('skilllearn-off')) }) }
      return !learnOffVal
    }
    // the ground around the bot: the height range of the standable floors in a 5 x 5 patch (null when too little of it is loaded)
    const relief = () => {
      const p = bot.entity && bot.entity.position; if (!p || typeof bot.blockAt !== 'function') return null
      const solid = (b) => !!b && b.boundingBox === 'block'
      const x0 = Math.floor(p.x), y0 = Math.floor(p.y), z0 = Math.floor(p.z)
      const defAt = los.fastDefReader(bot)
      const at = defAt || ((x, y, z) => bot.blockAt(v(x, y, z)))
      let lo = Infinity, hi = -Infinity, cols = 0
      for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
        const x = x0 + dx, z = z0 + dz
        for (let y = y0 + 2; y >= y0 - 5; y--) {
          const b = at(x, y, z); if (!b) break
          if (solid(b) && !solid(at(x, y + 1, z)) && !solid(at(x, y + 2, z))) { lo = Math.min(lo, y); hi = Math.max(hi, y); cols++; break }
        }
      }
      return cols >= 12 ? hi - lo : null
    }
    if (bot._skillLearn) { try { bot._skillLearn.dispose() } catch {} }
    // a host with no statePath (a bare test api) or an identity that fails to resolve gets a memory-only learner: skills must build either way
    const learner = (() => { try { return SL.attach({ bot, api, dir: typeof api.statePath === 'function' ? api.statePath('skilllearn') : null, enabled: learnOn, log: (m) => log('SKILLLEARN', m) }) } catch { return SL.createLearner({ enabled: learnOn }) } })()
    bot._skillLearn = learner
    if (!bot._skillLearnHooked && typeof bot.on === 'function') { bot._skillLearnHooked = true; bot.on('end', () => { try { bot._skillLearn && bot._skillLearn.dispose() } catch {} }) }
    const traceOf = () => (bot._runInfo && bot._runInfo.trace) || null
    const contract = SC.createContract({
      observe: learner.observer({ relief, dim: () => require('../memory/world/ids').normDim(bot.game && bot.game.dimension) }),
      specs, enabled, scope: () => S.ctx, log: (t, m) => log(t, m), isCancel: (e) => !!e && (S.isAbort(e) || e.name === 'StepTimeout'),
      view: { inv: invCounts, pos: env.pos, free: env.freeSlots },
      trace: traceOf, parent: () => { const tr = traceOf(); return tr && tr.findOpen ? tr.findOpen({ by: 'runlog' }) : null },
      settle: () => S.resyncInventory()
    })
    S.contract = Object.assign(contract, { env, off: false, VERSION: SC.VERSION, describe: () => Object.values(specs).map(s => SC.toSkillSpec(s)) })
    // estimate({ skill, subject?, terrain?, richness?, siteId?, units? }) and recommend(candidates) are advisory data; recommend runs every candidate through the immutable rules and the skill's own preflight
    // (work zone, private chest, "ask first", tool, room ...) BEFORE scoring, so a good estimate can never admit what a rule refused.
    S.learn = { off: false, VERSION: SL.VERSION, handle: learner, estimate: (q) => learner.estimate(q), status: () => learner.status(), reset: (o) => learner.reset(o), siteChanged: (id, o) => learner.siteChanged(id, o),
      recommend: (candidates) => learner.recommend(candidates, { check: (c) => (c.args && Object.hasOwn(specs, c.skill) ? specs[c.skill].check(c.args) : { ok: false, code: 'missing-preflight' }) }) }
    const caller = () => { try { return (bot._ap && bot._ap.G && bot._ap.G.lastStep) || undefined } catch { return undefined } }
    const via = async (id, args, exec) => (await contract.run(id, args, exec, { caller: caller() })).value

    const orig = { goto: S.goto, gather: S.gather, craft: S.craft, smelt: S.smelt }
    S.goto = (goal, o = {}) => via('goto', { goal, opts: o }, () => orig.goto(goal, o))
    S.gather = async (what, count, o = {}) => {
      const recovery = { ctx: S.ctx }
      let got
      try {
        got = await via('gather', { what, count, opts: o }, () => orig.gather(what, count, o, recovery))
      } finally { recovery.watch?.close() }
      // The contract has already recorded its own inventory evidence. Keep
      // recovery outside verification and retain gather's mined-block count.
      if (recovery.watch) await recovery.watch.finish()
      return got
    }
    S.craft = (name, count = 1, o = {}) => (o.depth > 0 ? orig.craft(name, count, o) : via('craft', { name, count, opts: o }, () => orig.craft(name, count, o)))     // depth > 0: an ingredient of an outer craft, already planned
    S.smelt = (input, n, options = {}) => {
      const receipt = {}
      return via('smelt', { input, n, opts: options, receipt }, () => orig.smelt(input, n, options, receipt))
    }

    // ---- storage: new skills (nothing called them before). where = the chest's position (Vec3, {x,y,z} or [x,y,z]); items = [{ name, count? }] (no count = all of it) ----
    const openBox = async (b) => { let t; try { return await Promise.race([bot.openContainer(b), new Promise((_, rej) => { t = setTimeout(() => rej(new Error('open timeout')), 8000) })]) } finally { clearTimeout(t) } }
    const boxCounts = (box) => { const o = {}; for (const it of box.containerItems()) o[it.name] = (o[it.name] || 0) + it.count; return o }
    // put the listed items into a chest in reach and in view. -> how many items the chest took. Verified against the chest's own contents before and after.
    S.store = (where, items) => via('store', { pos: where, items }, async (ctl) => {
      const b = S.block(asVec(where)); if (!b) return 0
      S.closeWindows()
      let box; try { box = await openBox(b) } catch (e) { log('STORE_OPEN_FAIL', e.message); return 0 }
      let moved = 0
      try {
        const before = boxCounts(box)
        for (const want of items || []) {
          const have = bot.inventory.items().filter(i => i.name === want.name)
          let left = want.count > 0 ? want.count : Infinity
          if (S.inProjectField?.()) left = Math.min(left, S.count(want.name) - (S.projectBill()[want.name] || 0))
          for (const it of have) { if (left <= 0) break; const n = Math.min(it.count, left); try { await box.deposit(it.type, null, n); moved += n; left -= n } catch { break } S.check() }
        }
        await S.wait(250)
        ctl.note('box', { before, after: boxCounts(box) })
      } finally { try { box.close() } catch {} }
      return moved
    })
    // take the listed items out of a chest in reach and in view. Refused before the walk unless it is common crop food from a shared chest, or the caller holds a permission
    // ({ allowed: true }); never from a private chest (brain/state/private-chests.json). -> how many items came out.
    S.fetch = (where, items, { allowed = false, shared = false } = {}) => via('fetch', { pos: where, items, allowed, shared }, async (ctl) => {
      const b = S.block(asVec(where)); if (!b) return 0
      S.closeWindows()
      let box; try { box = await openBox(b) } catch (e) { log('FETCH_OPEN_FAIL', e.message); return 0 }
      let moved = 0
      try {
        const before = boxCounts(box)
        for (const want of items || []) {
          let left = want.count > 0 ? want.count : 1
          for (const it of box.containerItems().filter(i => i.name === want.name)) { if (left <= 0) break; const n = Math.min(it.count, left); try { await box.withdraw(it.type, null, n); moved += n; left -= n } catch { break } S.check() }
        }
        await S.wait(250)
        ctl.note('box', { before, after: boxCounts(box) })
      } finally { try { box.close() } catch {} }
      return moved
    })
  }

  require('./fastscan').registerSkills(S)
  return S
}

module.exports.consts = { AIR, LOG_RE, PLANK_RE, ORE_RE, CANT_BREAK, SIX, HORIZ, FOOD_VALUE, RAW_MEAT, HOSTILE, PASSIVE_FOOD, SMELT_OF, FUEL }

// Natural regeneration starts at 18. Count only food S.eat can use now.
module.exports.cannotHeal = S => S.bot.health < 12 && S.bot.food < 18 && S.foodPoints({ usable: true }) === 0
