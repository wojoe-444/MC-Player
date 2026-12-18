// brain/breath: drowning reflex (automatic layer). Drowning is the bot's second most common death; every one happened while another
// layer (safety "recover", a walk, a tunnel) kept it under water. A player who runs out of air swims to the nearest place where the head is in air.
// Trigger: head under water for 5 s, or the air reading low (the server's air value is unreliable here: it jumps between ticks and bubbles).
// Then: jump, and every second steer toward the nearest breathable cell within 12 blocks (under a ceiling, up is not always out).
//
// Wave 20C (test/breath.physics.test.js, real prismarine-physics):
//   - water is also any waterlogged block (a flooded ladder shaft, a sign or coral fan at head height): the old name check called those dry and the
//     reflex never fired while the server drowned the bot. The eye is checked at the crouching height too, and a falling air reading counts as
//     "under" by itself: the server knows poses mineflayer does not track (sprint-swimming puts the eye 0.4 above the feet), live 17B sat at air -1
//     for 7 s with the block check saying "dry".
//   - the breathable search is a flood fill through the water the bot is in (Dijkstra, same weights as before, a 2-tall bot), so it never picks
//     a sealed air pocket on the far side of a ceiling; the hand swim follows that route (jump only when the route goes up) and, when no route is
//     known, hands over to the pathfinder after 3 s instead of 8. The land search walks rings of growing distance and stops at the first hit (the
//     old full box's answer, ties included). Both read each cell once, through the chunk column's state ids when the world has them. The old
//     scans called blockAt 11,250 and 19,602 times in one physicsTick (6 and 11 ms on a stock prismarine-world here; now 2 and 0.7 ms). That is
//     not the 2-5 s stalls of live 17B: those are not explained by these scans alone.
//   - every pathfinder goal it sets runs on its own Movements with digging, towers, scaffolding and sprinting off (the Movements a mining task or a
//     reach escalation leaves pillared scaffolding into the lake, test BR3A), and the task's Movements come back when breath is done.
//   - ashore counts as "on land" only standing on it; the break-out dig cancels a bite first (#820/#821 hand lock); no sprint in water (the
//     swimming pose puts the eye under); stop() clears its timers, goal, Movements, keys, lease and flags.
module.exports = function register(api) {
  const { bot } = api
  const Vec3 = require('vec3').Vec3
  // the movement controls belong to this reflex while it works: it leases `body` (brain/reflexes.js) so combat and the autopilot's goto stand aside.
  // The old flags on the bot are still written for code that has not moved to the registry.
  const reflex = api.reflexes ? api.reflexes.register({ name: 'breath', priority: 90, claims: ['body'], desc: 'drowning and suffocation: swim to air, break out of a buried head, get ashore' }) : null
  const holdBody = (ms, why) => { if (reflex) reflex.claim('body', ms, why) }
  let active = false, since = 0, wetSince = 0, saves = 0, target = null, route = [], routed = false, lastScan = 0, lastAir = null, lastAirAt = 0
  let stopped = false
  const timers = new Set()
  const later = (fn, ms) => { const t = setTimeout(() => { timers.delete(t); if (!stopped) fn() }, ms); timers.add(t); return t }
  const blk = (p) => { try { return bot.blockAt(p) } catch { return null } }
  const WATER_NAMES = new Set(['water', 'flowing_water', 'bubble_column', 'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass'])
  const waterlogged = (b) => { if (b.isWaterlogged === true || b.isWaterlogged === 'true') return true; try { const p = b.getProperties && b.getProperties(); return !!p && (p.waterlogged === true || p.waterlogged === 'true') } catch { return false } }
  const isWater = (b) => !!b && (WATER_NAMES.has(b.name) || waterlogged(b))
  // eye heights: standing 1.62, crouching 1.27 (vanilla 1.21). The swimming/crawling pose (0.4) is not tracked by mineflayer: the air reading covers it
  const eyeWet = () => {
    const p = bot.entity.position
    if (isWater(blk(p.offset(0, 1.62, 0)))) return true
    return !!(bot.controlState && bot.controlState.sneak) && isWater(blk(p.offset(0, 1.27, 0)))
  }
  const passable = (b) => !!b && (b.boundingBox === 'empty') && b.name !== 'lava'

  // ---- cell classes: each cell read once per scan; through the chunk state id when the world has one (stock mineflayer: bot.world is prismarine-world) ----
  const LOADED = 1, PASS = 2, WET = 4, LAVA = 8, CLIMB = 16, SOLIDDRY = 32
  const CLIMB_RE = /^(ladder|scaffolding)$/
  const classify = (b) => {
    if (!b) return 0
    let c = LOADED
    if (b.name === 'lava') c |= LAVA
    else if (b.boundingBox === 'empty') c |= PASS
    else if (CLIMB_RE.test(b.name)) c |= CLIMB
    if (isWater(b)) c |= WET
    if (b.boundingBox === 'block' && !(c & WET)) c |= SOLIDDRY
    return c
  }
  const classBySid = []                 // state id -> class bits + 1 (0: not seen yet)
  const scratch = new Vec3(0, 0, 0), local = new Vec3(0, 0, 0)
  const stats = { scans: 0, reads: 0, blockAt: 0, lastScanMs: 0, maxScanMs: 0 }
  // a reader for one scan: cls(x, y, z) -> class bits (0: not loaded). The chunk column is looked up once per scan and read with an in-chunk
  // vector (prismarine-world's getBlockStateId builds a string key and a new Vec3 on every call); an unloaded column is 0, never "air"
  function reader() {
    const w = bot.world
    const fast = !!(w && typeof w.getColumnAt === 'function')
    const cols = new Map()
    return (x, y, z) => {
      stats.reads++
      scratch.x = x; scratch.y = y; scratch.z = z
      if (fast) {
        const ck = (x >> 4) * 65536 + (z >> 4)
        let col = cols.get(ck)
        if (col === undefined) { try { col = w.getColumnAt(scratch) || null } catch { col = null } if (col && typeof col.getBlockStateId !== 'function') col = false; cols.set(ck, col) }
        if (col === null) return 0
        if (col) {
          local.x = x & 15; local.y = y; local.z = z & 15
          let sid
          try { sid = col.getBlockStateId(local) } catch { sid = undefined }
          if (typeof sid === 'number') {
            const c = classBySid[sid]
            if (c !== undefined) return c - 1
            stats.blockAt++
            const k = classify(blk(scratch))
            if (k) classBySid[sid] = k + 1
            return k
          }
        }
      }
      stats.blockAt++
      return classify(blk(scratch))
    }
  }
  const timed = (fn) => { const t0 = process.hrtime.bigint(); try { return fn() } finally { const ms = Number(process.hrtime.bigint() - t0) / 1e6; stats.scans++; stats.lastScanMs = ms; if (ms > stats.maxScanMs) stats.maxScanMs = ms } }

  // breathable: the nearest cell (feet passable, head in dry air) the bot can swim to through passable cells, within 12 blocks sideways, 2 down,
  // 6 up. Dijkstra in half-block units with the old weights (sideways 1, up 0.5, down 3), so in open water it is the same cell as before; under a
  // ceiling it is the reachable one, not a sealed pocket above the rock. Returns { cell, path } (path: the cells to swim through, start excluded).
  const BR = 12, BY0 = -2, BY1 = 6
  function breathableRoute() {
    if (!bot.entity) return null
    return timed(() => {
      const me = bot.entity.position.floored()
      const SX = 2 * BR + 1, SY = BY1 - BY0 + 2, N = SX * SX * SY    // dy BY0..BY1+1 (the head of the top row)
      const SXX = SX * SX
      const cls = new Int16Array(N).fill(-1), open = new Int8Array(N), cost = new Int32Array(N).fill(0x7fffffff), parent = new Int32Array(N).fill(-1)
      const read = reader()
      // cells by index (dz fastest, then dx, then dy): neighbours are i +- 1, i +- SX, i +- SXX
      const clsAt = (i) => {
        let c = cls[i]
        if (c < 0) { const dz = i % SX - BR, r = (i / SX) | 0, dx = r % SX - BR, dy = ((r / SX) | 0) + BY0; c = cls[i] = read(me.x + dx, me.y + dy, me.z + dz) }
        return c
      }
      const canBe = (c) => (c & LOADED) !== 0 && (c & (PASS | CLIMB)) !== 0
      // the bot is 1.8 tall: a cell it swims through needs the cell above it open too (mineflayer has no crawl/swim pose)
      const opens = (j) => { let o = open[j]; if (o === 0) o = open[j] = canBe(clsAt(j)) && canBe(clsAt(j + SXX)) ? 1 : 2; return o === 1 }
      const buckets = []
      const push = (i, c) => { const q = buckets[c]; if (q) q.push(i); else buckets[c] = [i] }
      const start = ((0 - BY0) * SX + BR) * SX + BR
      cost[start] = 0; push(start, 0)
      for (let c = 0; c < buckets.length; c++) {
        const q = buckets[c]; if (!q) continue
        for (let k = 0; k < q.length; k++) {
          const i = q[k]; if (cost[i] !== c) continue
          // breathable: feet passable (water is fine: swimming at the surface), head passable, loaded and not water (waterlogged counts as water)
          const feet = clsAt(i), head = clsAt(i + SXX)
          if (canBe(feet) && (head & LOADED) && (head & PASS) && !(head & WET)) {
            const at = (j) => { const r = (j / SX) | 0; return me.offset(r % SX - BR, ((r / SX) | 0) + BY0, j % SX - BR) }
            const path = []
            for (let j = i; j !== start && j >= 0; j = parent[j]) path.push(at(j))
            path.reverse()
            return { cell: at(i), path }
          }
          const dz = i % SX - BR, r = (i / SX) | 0, dx = r % SX - BR, dy = ((r / SX) | 0) + BY0
          let j
          if (dx < BR) { j = i + SX; if (c + 2 < cost[j] && opens(j)) { cost[j] = c + 2; parent[j] = i; push(j, c + 2) } }
          if (dx > -BR) { j = i - SX; if (c + 2 < cost[j] && opens(j)) { cost[j] = c + 2; parent[j] = i; push(j, c + 2) } }
          if (dz < BR) { j = i + 1; if (c + 2 < cost[j] && opens(j)) { cost[j] = c + 2; parent[j] = i; push(j, c + 2) } }
          if (dz > -BR) { j = i - 1; if (c + 2 < cost[j] && opens(j)) { cost[j] = c + 2; parent[j] = i; push(j, c + 2) } }
          if (dy < BY1) { j = i + SXX; if (c + 1 < cost[j] && opens(j)) { cost[j] = c + 1; parent[j] = i; push(j, c + 1) } }
          if (dy > BY0) { j = i - SXX; if (c + 6 < cost[j] && opens(j)) { cost[j] = c + 6; parent[j] = i; push(j, c + 6) } }
        }
      }
      return null
    })
  }
  function breathable() { const r = breathableRoute(); return r ? r.cell : null }

  let recovering = 0, recovered = 0, cutShort = 0
  function release() { try { bot.setControlState('jump', false); bot.setControlState('forward', false); bot.setControlState('sprint', false) } catch {} }

  // ---- the pathfinder, when breath drives it: its own Movements (no digging, no towers, no scaffolding), the task's Movements back afterwards ----
  let safeMv = null, prevMv = null, ourGoal = null, pfGoals = 0
  function safeMovements() {
    if (!safeMv) { const { Movements } = require('mineflayer-pathfinder'); safeMv = new Movements(bot) }
    const cur = bot.pathfinder.movements
    if (cur && cur !== safeMv && cur.blocksToAvoid) for (const id of cur.blocksToAvoid) safeMv.blocksToAvoid.add(id)
    // re-asserted every time: nothing else may turn them on in breath's object
    safeMv.canDig = false; safeMv.allow1by1towers = false; safeMv.scafoldingBlocks = []; safeMv.allowParkour = false; safeMv.canOpenDoors = false
    // no sprinting either: a sprint in water is the swimming pose, the eye goes under
    safeMv.allowSprinting = false; safeMv.maxDropDown = 3
    return safeMv
  }
  function goSafe(cell) {
    if (!bot.pathfinder) return
    const { goals } = require('mineflayer-pathfinder')
    const mv = safeMovements(), cur = bot.pathfinder.movements
    if (cur !== mv) { prevMv = cur || null; bot.pathfinder.setMovements(mv) }
    ourGoal = new goals.GoalBlock(cell.x, cell.y, cell.z); pfGoals++
    bot.pathfinder.setGoal(ourGoal)
  }
  // breath is done with the pathfinder (or someone else set a goal): drop breath's goal, give the task its Movements back
  function giveBack() {
    if (!bot.pathfinder) { ourGoal = null; prevMv = null; return }
    try {
      if (ourGoal && bot.pathfinder.goal === ourGoal) bot.pathfinder.setGoal(null)
      ourGoal = null
      if (prevMv && bot.pathfinder.movements === safeMv) bot.pathfinder.setMovements(prevMv)
    } catch {}
    prevMv = null
  }

  // suffocation: falling gravel/sand (or a bad step) puts the head inside a block; a player breaks it at once
  let digging = false, digStarted = 0, digGen = 0, unburied = 0, lastErrAt = 0, eatCancels = 0
  function headClear() {
    // a dig that never settles (a lost packet) must not lock the reflex out for good
    if (digging) { if (Date.now() - digStarted < 8000) return; digging = false }
    const b = blk(bot.entity.position.offset(0, 1.62, 0))
    // only natural blocks that really bury a head (falling gravel/sand, a bad step into stone); never ladders, doors, glass or anything built:
    // climbing Walter's ladder shaft, this broke five of his ladders (00:10, Smeo444)
    if (!b || b.boundingBox !== 'block' || !/^(gravel|sand|red_sand|suspicious_(sand|gravel)|dirt|coarse_dirt|grass_block|stone|cobblestone|deepslate|cobbled_deepslate|andesite|diorite|granite|tuff|clay|netherrack|.*concrete_powder)$/.test(b.name)) return
    try { const z = bot._ap && bot._ap.S && bot._ap.S.noDigAt && bot._ap.S.noDigAt(b.position, b.name); if (z && !/gravel|sand/.test(b.name)) return } catch {}
    digging = true; digStarted = Date.now()
    const gen = ++digGen
    api.log('breath', `head inside ${b.name} at ${b.position}: breaking out`)
    const tools = bot.inventory.items().filter(i => /_(shovel|pickaxe|axe)$/.test(i.name))
    const tool = tools.find(i => (/gravel|sand|dirt|grass|clay|snow|soul/.test(b.name) ? /_shovel$/ : /_pickaxe$/).test(i.name)) || tools[0]
    // the pathfinder (and whatever task drives it) aborts digs it did not start ('Digging aborted' while gravel kept the head buried): stop it first
    try { bot.pathfinder && bot.pathfinder.setGoal(null) } catch {}
    try { bot.stopDigging() } catch {}
    // a bite in progress holds the hand (#820/#821): cancel it before the tool comes out
    try { if (typeof bot._eatCancel === 'function') { bot._eatCancel('breath headClear'); eatCancels++ } } catch {}
    bot._breathBusyUntil = Date.now() + 3000; holdBody(3000, 'breaking out of a block')
    const where = b.position, name = b.name
    Promise.resolve(tool && bot.heldItem !== tool ? bot.equip(tool, 'hand').catch(() => {}) : null)
      .then(() => {
        if (stopped || gen !== digGen) throw Object.assign(new Error('breath stopped'), { quiet: true })
        if (!bot.entity) throw Object.assign(new Error('no entity'), { quiet: true })
        const now = blk(where)
        if (!now || now.name !== name) return false     // it fell or was broken meanwhile
        return bot.dig(now, 'ignore').then(() => true)
      })
      .then((dug) => { if (dug) unburied++ })
      .catch((e) => {
        if (e && e.quiet) return
        if (Date.now() - (lastErrAt || 0) > 3000) { lastErrAt = Date.now(); api.log('breath', 'break-out dig failed: ' + (e && e.message)) }
        if (stopped) return
        try { bot.setControlState('back', true); later(() => { try { bot.setControlState('back', false) } catch {} }, 400) } catch {}
      })
      .finally(() => { if (gen === digGen) digging = false })
  }
  // ashore: in the water with mobs close or health low, the way out is land, not a fight (drowned pulled it down at night: 18:37 death).
  // The pathfinder walks to the nearest dry standing cell; the combat reflex and S.goto stand aside meanwhile.
  let wetFeetSince = 0, ashoreAt = 0, ashoreTarget = null, ashores = 0
  const HOSTILE_RE = /^(drowned|zombie|husk|skeleton|stray|spider|cave_spider|creeper|witch|guardian|pillager|vindicator|phantom)$/
  // landCell: the nearest dry standing cell (solid dry ground, feet and head passable and dry) by |dx|+|dz|+|dy| within 16 sideways, -2..+3 up.
  // Rings of growing distance in the old loop order (dy 3..-2, dx and dz ascending), so the first hit is the old full-box answer, ties included.
  const LR = 16, LY0 = -2, LY1 = 3
  function landCell() {
    if (!bot.entity) return null
    return timed(() => {
      const me = bot.entity.position.floored()
      const SX = 2 * LR + 1, SY = LY1 - LY0 + 3, N = SX * SX * SY  // dy LY0-1 .. LY1+1
      const cls = new Int8Array(N), seen = new Uint8Array(N)
      const read = reader()
      const at = (dx, dy, dz) => { const i = ((dy - LY0 + 1) * SX + (dx + LR)) * SX + (dz + LR); if (!seen[i]) { seen[i] = 1; cls[i] = read(me.x + dx, me.y + dy, me.z + dz) } return cls[i] }
      const dryAir = (c) => !!(c & LOADED) && !!(c & PASS) && !(c & WET)
      const ok = (dx, dy, dz) => (at(dx, dy - 1, dz) & SOLIDDRY) && dryAir(at(dx, dy, dz)) && dryAir(at(dx, dy + 1, dz))
      const maxD = 2 * LR + Math.max(LY1, -LY0)
      for (let d = 0; d <= maxD; d++) {
        for (let dy = LY1; dy >= LY0; dy--) {
          const rem = d - Math.abs(dy); if (rem < 0) continue
          const xr = Math.min(LR, rem)
          for (let dx = -xr; dx <= xr; dx++) {
            const r2 = rem - Math.abs(dx); if (r2 > LR) continue
            if (ok(dx, dy, -r2)) return me.offset(dx, dy, -r2)
            if (r2 > 0 && ok(dx, dy, r2)) return me.offset(dx, dy, r2)
          }
        }
      }
      return null
    })
  }
  function ashore(now) {
    const inWater = !!bot.entity.isInWater || isWater(blk(bot.entity.position))
    // on land means standing on it: the one airborne tick of the jump up the shore step is not (the goal was dropped there and the bot fell
    // back into the lake, test BR3A)
    if (!inWater && ashoreTarget && !bot.entity.onGround) return
    if (!inWater) { wetFeetSince = 0; if (ashoreTarget) { ashoreTarget = null; bot._ashoreUntil = 0; giveBack(); if (reflex) reflex.release('body'); api.log('breath', 'ashore: on land') } return }
    if (!wetFeetSince) wetFeetSince = now
    const me = bot.entity.position
    const threat = Object.values(bot.entities).some(e => e && e !== bot.entity && HOSTILE_RE.test(e.name || '') && e.position && e.position.distanceTo(me) < 10)
    if (now - wetFeetSince < 4000 || !(threat || bot.health < 12)) return
    bot._ashoreUntil = now + 2000; bot._breathBusyUntil = Math.max(bot._breathBusyUntil || 0, now + 2000); holdBody(2000, 'getting ashore')
    if (now - ashoreAt < 2500) return
    ashoreAt = now
    const t = landCell(); if (!t) return
    if (!ashoreTarget || !ashoreTarget.equals(t)) { ashores++; api.log('breath', `ashore: in the water with ${threat ? 'mobs close' : 'low health'} (hp ${Math.round(bot.health)}): heading for land at ${t}`) }
    ashoreTarget = t
    const same = ourGoal && bot.pathfinder && bot.pathfinder.goal === ourGoal && ourGoal.x === t.x && ourGoal.y === t.y && ourGoal.z === t.z
    if (!same) { try { goSafe(t) } catch {} }
  }
  // thorns: standing in a berry bush hurts and slows (Walter 2026-11-05: Smeo444 stopped to eat on top of one). Whatever put it there (a
  // reflex's steering, a fight, a path end), step out to the nearest free cell at once
  let thornAt = 0, thornOuts = 0
  function thorns(now) {
    const me = bot.entity.position, feet = blk(me.floored())
    if (!feet || feet.name !== 'sweet_berry_bush' || now - thornAt < 600) return
    thornAt = now
    let best = null, bd = 9
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (let dy = -1; dy <= 1; dy++) {
      const p = me.floored().offset(dx, dy, dz), f = blk(p), h = blk(p.offset(0, 1, 0)), g = blk(p.offset(0, -1, 0))
      if (!f || !h || !g || f.boundingBox !== 'empty' || h.boundingBox !== 'empty' || g.boundingBox !== 'block' || /sweet_berry_bush|water|lava|fire/.test(f.name + h.name)) continue
      const d = Math.abs(dx) + Math.abs(dz) + Math.abs(dy); if (d < bd) { bd = d; best = p }
    }
    if (!best) return
    thornOuts++
    try { bot.pathfinder && bot.pathfinder.setGoal(null) } catch {}
    bot.lookAt(best.offset(0.5, 1.6, 0.5), true).catch(() => {}); bot.setControlState('forward', true); if (best.y > me.y) bot.setControlState('jump', true)
    later(() => { try { bot.setControlState('forward', false); bot.setControlState('jump', false) } catch {} }, 350)
  }
  // the air reading's trend: falling means the server has the eye under water, whatever the block check says
  let lastReading = null, lastDropAt = 0, lastRiseAt = 0
  function steer(now) {
    // the next cell of the route: drop the cells already reached (the column is under the bot and the bot is not below it)
    const p = bot.entity.position
    while (route.length > 1) {
      const c = route[0]
      if (Math.hypot(c.x + 0.5 - p.x, c.z + 0.5 - p.z) < 0.75 && p.y > c.y - 0.6) route.shift()
      else break
    }
    const aim = route[0] || target
    if (!aim) { if (now - since > 3000) bot.setControlState('forward', true); bot.setControlState('jump', true); return }
    bot.lookAt(aim.offset(0.5, 1.5, 0.5), true).catch(() => {})
    const flat = Math.hypot(aim.x + 0.5 - p.x, aim.z + 0.5 - p.z)
    bot.setControlState('forward', flat > 0.6)
    // sprinting in water is the swimming pose (the eye 0.4 above the feet): never while out of air
    bot.setControlState('sprint', flat > 2 && !bot.entity.isInWater)
    // jump (swim up) only while the next cell is above the feet: held all the time it floated the bot up into any opening over the route, a
    // dead-end niche included, and kept it there (test BR2B); without it the bot sinks slowly and swims along the route
    bot.setControlState('jump', aim.y > p.y + 0.05)
  }
  function tick() {
    if (!bot.entity || stopped) return
    try { headClear() } catch {}
    try { thorns(Date.now()) } catch {}
    try { if (!active) ashore(Date.now()) } catch {}
    const raw = typeof bot.oxygenLevel === 'number' ? bot.oxygenLevel : 300
    const air = raw > 20 ? Math.round(raw / 15) : raw
    const now = Date.now()
    if (lastReading !== null && air !== lastReading) { if (air < lastReading) lastDropAt = now; else lastRiseAt = now }
    lastReading = air
    // under: the eye is in water (block check), or the air is going down (the last change was a drop, under 2 s ago), or the bar is empty and
    // has not been refilling
    const airFalling = lastDropAt > lastRiseAt && now - lastDropAt < 2000
    const wet = eyeWet() || airFalling || (air <= 0 && now - lastRiseAt > 2000 && lastReading !== null && typeof bot.oxygenLevel === 'number')
    if (wet) { if (!wetSince) wetSince = now } else { wetSince = 0; if (now - lastAirAt > 500) { lastAir = bot.entity.position.floored(); lastAirAt = now } }
    // someone else set a pathfinder goal: breath's goal is gone, the task gets its Movements back
    if (ourGoal && bot.pathfinder && bot.pathfinder.goal !== ourGoal) giveBack()
    if (wet && (now - wetSince > 5000 || air <= 10)) {
      if (!active) { active = true; since = now; target = null; route = []; routed = true; api.log('breath', `head under water ${Math.round((now - wetSince) / 1000)}s (air ${air}) at ${bot.entity.position.floored()}: heading for air`) }
      // the pathfinder rewrites the movement keys every tick and kept digging stone under water (drowned 14:50): stop it while out of air
      bot._breathBusyUntil = now + 1500; holdBody(1500, 'out of air')
      // first seconds: swim by hand toward air; still under after 8 s (219 s stuck in the farm's water at 00:18): let the pathfinder route there.
      // With no swim route known (the target is only where the head was last in air, straight through whatever is in between) the hand swim
      // pushed into a wall for the whole 8 s (test BR3B): the pathfinder gets it after 3 s
      const handSwim = now - since < (routed ? 8000 : 3000)
      if (now - lastScan > 1000 && handSwim) { try { bot.pathfinder && bot.pathfinder.setGoal(null) } catch {} try { bot.stopDigging() } catch {} }
      if (now - lastScan > 1000) {
        lastScan = now
        // the nearest air the bot can swim to (the search follows the water, so the pocket behind a wall that the old straight-line scan chose
        // is never it); when none is within reach of the search, the way back: where the head was last in air
        const r = breathableRoute()
        if (r) { target = r.cell; route = r.path.length ? r.path : [r.cell]; routed = true }
        else { target = lastAir; route = lastAir ? [lastAir] : []; routed = false }
        // the same goal again would throw the path away every second: set it only when it changed
        const same = ourGoal && bot.pathfinder && bot.pathfinder.goal === ourGoal && target && ourGoal.x === target.x && ourGoal.y === target.y && ourGoal.z === target.z
        if (!handSwim && target && !same) { try { goSafe(target) } catch {} }
      }
      // the pathfinder drives the keys while it has a path (it swims up by itself); with none, swim up
      if (!handSwim) { try { bot.setControlState('sprint', false); if (!(bot.pathfinder && bot.pathfinder.isMoving && bot.pathfinder.isMoving())) bot.setControlState('jump', true) } catch {} return }
      try { bot.setControlState('sneak', false); steer(now) } catch {}
    } else if (active && !wet) {
      active = false; saves++; release(); giveBack(); if (reflex) reflex.release('body')
      api.log('breath', `head in air again after ${Math.round((now - since) / 1000)}s`)
      // low on air: stay with the head in air until the bar is nearly full again. The tasks walked it straight back under each time it
      // came up for a second, with less air every time (air 15, 14, 14, 11), until it drowned in a flooded cave at y40 (10:27)
      if (air < 17) { recovering = now; api.log('breath', `catching breath (air ${air})`) }
    } else if (recovering && !wet) {
      if (air >= 18 || now - recovering > 20000) { recovering = 0; recovered++; release(); if (reflex) reflex.release('body'); api.log('breath', `breath caught (air ${air})`) }
      else { bot._breathBusyUntil = now + 800; holdBody(800, 'catching breath'); try { if (bot.pathfinder && bot.pathfinder.goal) bot.pathfinder.setGoal(null) } catch {} release() }
    } else if (recovering && wet) { recovering = 0; cutShort++; if (reflex) reflex.release('body'); api.log('breath', `under again while catching breath (air ${air})`) }
  }
  return {
    name: 'breath',
    start() { stopped = false; bot.on('physicsTick', tick) },
    stop() {
      stopped = true
      bot.removeListener('physicsTick', tick)
      for (const t of timers) clearTimeout(t)
      timers.clear()
      digGen++; digging = false
      if (active || recovering || ashoreTarget) release()
      try { bot.setControlState('back', false) } catch {}
      giveBack()
      active = false; recovering = 0; ashoreTarget = null; route = []
      if (reflex) reflex.release('body')
      bot._breathBusyUntil = 0; bot._ashoreUntil = 0
    },
    status: () => ({ active, saves, recovered, cutShort, unburied, ashores, thornOuts, eatCancels, pfGoals, target: target && target.toString(), scan: { ...stats } }),
    // for tests and the dashboard: the scans themselves
    _scan: { breathable, breathableRoute, landCell, stats }
  }
}
module.exports.meta = require('./meta.json')
