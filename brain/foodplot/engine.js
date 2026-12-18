// brain/foodplot/engine.js: the bot work of the underground food plot (CIV-11, #727). One crop (carrots) in a chamber a human prepared:
// build the beds (dirt where there is none, hoe, plant), keep the water source, harvest ripe carrots and replant at once, put the surplus the
// plot made into the plot's chest while keeping the seeds for the next cycle, and grow the plot a ring at a time once it has paid for it.
// Only the plot's own cells (soil layer and the crop layer above it, inside the zone) are ever touched; see README.md.
'use strict'
const { Vec3 } = require('vec3')
const P = require('./plan')
const common = require('../routines/common')
const makeMover = require('../routines/move')
const makeLos = require('../routines/los')
const { within } = require('../ledger/scope')
const { blankLedger } = require('./state')

const CHESTS = new Set(['chest', 'trapped_chest', 'barrel'])
const UP = new Vec3(0, 1, 0)
const v = (x, y, z) => new Vec3(x, y, z)
const ORTHO = [[1, 0], [-1, 0], [0, 1], [0, -1]], DIAG = [[1, 1], [1, -1], [-1, 1], [-1, -1]]
const AIRISH = /^(air|cave_air|void_air)$/
const NO_COLLISION = /^(air|cave_air|void_air|water|lava|carrots|wheat|potatoes|beetroots|torch|wall_torch|soul_torch|soul_wall_torch|short_grass|tall_grass|fern|snow)$/
const UNUSABLE = new Set(['blocked', 'dark', 'foreign', 'nodig'])

class Danger extends Error { constructor(why) { super(why); this.why = why } }
class Capped extends Error { constructor(why) { super(why); this.why = why } }
class Full extends Error { constructor() { super('bag full') } }
const abortError = () => { const e = new Error('stopped'); e.name = 'AbortError'; return e }

module.exports = function createEngine({ bot, say, goals, tryGoto, safehand, stopNav = () => {}, canSee = null, config, state, save, rulesFn = () => null, now = Date.now, log = () => {} }) {
  const C = config
  // Every walk of this job is a plain one: api.tryGoto is nav.goto, which ESCALATES a go-to the plain planner cannot solve (digs, bridges,
  // pillars: brain/nav/reach.js) unless told not to. The plot touches only its own cells; a walled-off chest or bed must fail, not be tunnelled to.
  const plainGoto = (goal, label, ms, opts = {}) => tryGoto(goal, label, ms, { ...opts, escalate: false })
  const mover = makeMover({ bot, goals, tryGoto: plainGoto, safehand, stopNav })
  const los = makeLos({ bot, goals, mover, canSee, log })
  let running = false, stopFlag = false, last = null, waterStatus = null
  const L = () => state.ledger
  const note = (m) => { last = { at: now(), msg: m }; log(m) }
  const have = (n) => bot.inventory.items().filter(i => i.name === n).reduce((s, i) => s + i.count, 0)
  const find = (pred) => bot.inventory.items().find(pred)
  const zone = () => state.plot && state.plot.zone
  const Y = () => state.plot.zone.y
  const at = (x, y, z) => { try { return bot.blockAt(v(x, y, z)) } catch { return null } }
  const ageOf = (b) => { try { const p = b.getProperties(); return p && p.age !== undefined ? Number(p.age) : null } catch { return null } }
  const lightOf = (b) => { if (!b) return null; const l = [b.light, b.skyLight].filter(Number.isFinite); return l.length ? Math.max(...l) : null }
  const solid = (b) => !!b && !NO_COLLISION.test(b.name) && b.boundingBox !== 'empty'
  const passable = (b) => !!b && NO_COLLISION.test(b.name) && !/^(water|lava)$/.test(b.name)
  const sayOnce = (k, text, everyMs = (C.warnEveryHours ?? 6) * 3600000) => {
    if (now() - (state.warned[k] || 0) < everyMs) return
    state.warned[k] = now(); say(text.slice(0, 230))
  }
  const cellOf = (k) => { const [x, z] = k.split(',').map(Number); return { x, z, k } }
  const isActive = (k) => state.active.includes(k)
  const addActive = (k) => { if (!isActive(k)) state.active.push(k) }
  const dropActive = (k) => { state.active = state.active.filter(e => e !== k); state.pending = state.pending.filter(e => e !== k) }
  const addPending = (k) => { if (!state.pending.includes(k)) state.pending.push(k) }
  const clearPending = (k) => { state.pending = state.pending.filter(e => e !== k) }

  // ---------- reading the plot ----------
  function layout() {
    if (!state.plot) return []
    const [wx, , wz] = state.plot.water
    return P.layout(zone(), { x: wx, z: wz }, C).slice(0, C.maxCells)
  }
  let rulesCache = null
  function cellStatus(c) {
    const y = Y(), g = at(c.x, y, c.z), a = at(c.x, y + 1, c.z), b = at(c.x, y - 1, c.z)
    if (!g || !a || !b) return 'unloaded'
    if (P.noDigAt(rulesCache || rulesFn(), c.x, y + 1, c.z)) return 'nodig'
    return P.classify({ ground: g.name, above: a.name, below: b.name, age: ageOf(a), light: lightOf(a), belowSolid: solid(b) }, C)
  }
  function survey() {
    const lay = layout(), counts = {}
    for (const c of lay) { c.status = cellStatus(c); counts[c.status] = (counts[c.status] || 0) + 1 }
    const capacity = lay.filter(c => !UNUSABLE.has(c.status)).length
    return { lay, counts, capacity }
  }

  // ---------- small steps ----------
  function guard(ctx, sum) {
    ctx.checkpoint()
    if (stopFlag) throw abortError()
    const d = common.danger(bot, { minHealth: C.minHealth, radius: C.dangerRadius })
    if (d) throw new Danger(d)
    if (sum.actions >= C.maxActionsPerRun) throw new Capped(`${sum.actions} actions`)
    if (now() - sum.t0 > C.maxRunMs) throw new Capped('the time budget')
  }
  // Next to a cell (within 2). The goal is at the SOIL layer: a bot standing on farmland (15/16 high) has its feet floored into the soil cell while
  // the planner puts it a node higher, so a goal at the crop layer was "reached" for the planner (an empty path) and never for the arrival check:
  // the walk stood still for its 20 s and the cell was skipped as unreachable (test/foodplot-and-charcoal-physics.test.js F1). At the soil layer
  // the planner is the stricter of the two, so the walk ends where both agree.
  async function reach(ctx, c) {
    const r = await mover.goto(ctx, new goals.GoalNear(c.x, Y(), c.z, 2), 'the food plot', 20000)
    return !!(r && r.ok)
  }
  const standingIn = (c) => Math.floor(bot.entity.position.x) === c.x && Math.floor(bot.entity.position.z) === c.z
  // Places to stand next to a cell without standing in it (needed when a block goes INTO the cell): on top of a built neighbour, or down on the
  // floor of an unbuilt one. Never the water cell.
  function standsBeside(c) {
    const y = Y(), [wx, , wz] = state.plot.water, me = bot.entity.position, out = []
    for (const [dx, dz] of [...ORTHO, ...DIAG]) {
      const x = c.x + dx, z = c.z + dz
      if (x === wx && z === wz) continue
      const g = at(x, y, z), a1 = at(x, y + 1, z), a2 = at(x, y + 2, z), f = at(x, y - 1, z)
      if (solid(g) && passable(a1) && passable(a2)) out.push({ x, y: y + 1, z })
      else if (passable(g) && passable(a1) && solid(f)) out.push({ x, y, z })
    }
    return out.sort((p, q) => Math.hypot(p.x + 0.5 - me.x, p.z + 0.5 - me.z) - Math.hypot(q.x + 0.5 - me.x, q.z + 0.5 - me.z))
  }
  async function stepBeside(ctx, c) {
    for (const s of standsBeside(c).slice(0, 3)) {
      const r = await mover.goto(ctx, new goals.GoalBlock(s.x, s.y, s.z), 'beside the food plot', 20000)
      if (r && r.ok && !standingIn(c)) return true
    }
    return false
  }
  async function collectNear(ctx, p) {
    for (let i = 0; i < 6; i++) {
      ctx.checkpoint()
      if (bot.inventory.emptySlotCount() < 1 && !bot.inventory.items().some(it => it.name === P.CROP.item && it.count < 64)) return
      const it = bot.nearestEntity && bot.nearestEntity(e => common.isItem(e) && e.position.distanceTo(p) < 4)
      if (!it) return
      await mover.goto(ctx, new goals.GoalNear(it.position.x, it.position.y, it.position.z, 0.7), 'a carrot drop', 4000)
    }
  }

  // ---------- the chest (the plot's own: given, or the nearest chest next to the zone) ----------
  function findChest() {
    const pl = state.plot
    if (pl.chest) { const b = at(...pl.chest); if (b && CHESTS.has(b.name)) return b }
    const z = zone(), m = C.chestSearch, c = P.centre(z)
    const ids = [...CHESTS].map(n => bot.registry.blocksByName[n] && bot.registry.blocksByName[n].id).filter(Boolean)
    const pts = (bot.findBlocks({ point: v(c.x, z.y, c.z), matching: ids, maxDistance: Math.max(z.x1 - z.x0, z.z1 - z.z0) + m * 2, count: 50 }) || [])
      .filter(p => p.x >= z.x0 - m && p.x <= z.x1 + m && p.z >= z.z0 - m && p.z <= z.z1 + m && p.y >= z.y - 1 && p.y <= z.y + 3)
      .sort((a, b) => Math.hypot(a.x - c.x, a.z - c.z) - Math.hypot(b.x - c.x, b.z - c.z))
    if (!pts[0]) return null
    pl.chest = [pts[0].x, pts[0].y, pts[0].z]; save()
    return at(pts[0].x, pts[0].y, pts[0].z)
  }
  async function openChest(ctx) {
    const chest = findChest()
    if (!chest) return { why: 'The food plot has no chest: put one next to it (or say "food plot chest at x y z").' }
    if (!(await mover.near(ctx, chest.position, 3, 'the food plot chest', 60000))) return { why: 'I could not reach the food plot chest.' }
    if (!(await los.ensure(ctx, chest, 'the food plot chest'))) return { why: 'I cannot get a clear line to the food plot chest.' }
    try { return { chest, win: await bot.openContainer(chest) } } catch (e) { return { why: `Could not open the food plot chest: ${e.message}` } }
  }
  const inChest = (win) => win.containerItems().filter(i => i.name === P.CROP.item).reduce((s, i) => s + i.count, 0)
  function observe(n) { const l = L(); if (l.chestBaseline === null || l.chestBaseline === undefined) l.chestBaseline = n; l.chestLast = n }

  // Carrots for planting: the bag first, then the plot's chest (carrots only; nothing else is taken). Once per run.
  async function ensureSeeds(ctx, n, sum) {
    if (have(P.CROP.item) >= n || sum.fetched) return
    sum.fetched = true
    const o = await openChest(ctx)
    if (!o.win) { log(o.why); return }
    try {
      const before = inChest(o.win); observe(before)
      const take = Math.min(n - have(P.CROP.item), before)
      if (take > 0) {
        const bag = have(P.CROP.item)
        try { await o.win.withdraw(bot.registry.itemsByName[P.CROP.item].id, null, take) } catch (e) { log(`carrot withdraw: ${e.message}`) }
        const got = have(P.CROP.item) - bag
        if (got > 0) { L().withdrawn += got; sum.withdrawn += got }
      }
      observe(inChest(o.win))
    } finally { try { o.win.close() } catch {} save() }
  }

  // The surplus the plot made goes into its chest; the seeds for the replant spots, the cells still to build and the next ring stay in the bag.
  function reserveNow(capacity) {
    return P.reserve({ pending: state.pending.length, unplanted: Math.max(0, state.target - state.active.length), nextStep: state.target < capacity ? C.expandStep : 0, keep: C.keepSeeds })
  }
  async function deposit(ctx, sum, capacity) {
    const n = P.depositable({ bag: have(P.CROP.item), reserveN: reserveNow(capacity), ledger: L() })
    if (n <= 0) return 0
    const o = await openChest(ctx)
    if (!o.win) { sayOnce('chest', o.why); return 0 }
    let moved = 0
    try {
      observe(inChest(o.win))
      const it = find(i => i.name === P.CROP.item), bag = have(P.CROP.item)
      try { await o.win.deposit(it.type, null, n) } catch (e) { sum.chestFull = true; log(`food plot chest refused carrots: ${e.message}`) }
      moved = Math.max(0, bag - have(P.CROP.item))
      L().deposited += moved; sum.deposited += moved
      observe(inChest(o.win))
    } finally { try { o.win.close() } catch {} save() }
    if (sum.chestFull) sayOnce('chestFull', 'The food plot chest is full, so the carrots stay with me. Another chest next to the plot would help.')
    return moved
  }

  // ---------- water: one source in the middle of the plot ----------
  async function ensureWater(ctx, sum) {
    const [wx, wy, wz] = state.plot.water, b = at(wx, wy, wz)
    if (!b) return (waterStatus = 'unloaded')
    if (b.name === 'water') return (waterStatus = 'ok')
    const bucket = find(i => i.name === 'water_bucket')
    if (!bucket) return (waterStatus = 'missing')
    const soft = P.TILLABLE.has(b.name) || b.name === 'farmland'          // the plot's own soil in the water cell (a dirt floor): dug out for the source
    if (!AIRISH.test(b.name) && !soft) return (waterStatus = 'blocked')
    // contained only: the floor under it and its four sides must be solid, or the source would run out over the beds
    const below = at(wx, wy - 1, wz)
    if (!solid(below) || ORTHO.some(([dx, dz]) => !solid(at(wx + dx, wy, wz + dz)))) return (waterStatus = 'open')
    guard(ctx, sum)
    if (!(await stepBeside(ctx, { x: wx, z: wz }))) return (waterStatus = 'unreachable')
    if (soft) {
      await safehand.stow()
      guard(ctx, sum)
      const cell = at(wx, wy, wz)
      if (!cell || cell.name !== b.name || P.noDigAt(rulesFn(), wx, wy, wz, cell.name)) return (waterStatus = 'blocked')
      if (!los.canSee(cell)) return (waterStatus = 'nosight')
      try { await bot.dig(cell, true) } catch (error) { log(`water hole: ${error.message}`) }
      sum.actions++
      await ctx.sleep(C.dropWaitMs)
      const hole = at(wx, wy, wz)
      if (!hole || !AIRISH.test(hole.name)) return (waterStatus = 'failed')
      await collectNear(ctx, v(wx + 0.5, wy, wz + 0.5))                  // the dirt is picked up (no item piles) and kept for beds
      if (!(await stepBeside(ctx, { x: wx, z: wz }))) return (waterStatus = 'unreachable')
    }
    if (!los.canSee(below)) return (waterStatus = 'nosight')
    try {
      await bot.equip(bucket, 'hand')
      await bot.lookAt(v(wx + 0.5, wy, wz + 0.5), true)            // the top face of the block under the water cell: the bucket empties into the cell
      bot.activateItem()
    } catch (e) { log(`water: ${e.message}`) }
    sum.actions++
    await ctx.sleep(C.waterWaitMs)
    try { await safehand.stow() } catch {}
    const after = at(wx, wy, wz)
    if (after && after.name === 'water') { sum.water = true; return (waterStatus = 'ok') }
    return (waterStatus = 'failed')
  }

  // ---------- building a cell: dirt, hoe, carrot ----------
  async function fill(ctx, c, sum) {
    const y = Y()
    for (let i = 0; i < C.tries; i++) {
      guard(ctx, sum)
      const g = at(c.x, y, c.z)
      if (g && !AIRISH.test(g.name)) return P.TILLABLE.has(g.name) || g.name === 'farmland'
      const dirt = find(it => it.name === 'dirt')
      if (!dirt) { sum.needs.add('dirt'); return false }
      const floor = at(c.x, y - 1, c.z)
      if (!solid(floor)) return false
      if (!(await stepBeside(ctx, c))) { sum.unreachable++; return false }
      if (!los.canSee(floor)) { sum.noSight++; return false }
      try { await bot.equip(dirt, 'hand'); await bot.placeBlock(floor, UP) } catch (e) { log(`dirt at ${c.k}: ${e.message}`) }
      sum.actions++
      await ctx.sleep(C.plantWaitMs)
      const after = at(c.x, y, c.z)
      if (after && P.TILLABLE.has(after.name)) { sum.filled++; return true }
    }
    return false
  }
  async function till(ctx, c, sum) {
    const y = Y()
    for (let i = 0; i < C.tries; i++) {
      guard(ctx, sum)
      const g = at(c.x, y, c.z)
      if (g && g.name === 'farmland') return true
      if (!g || !P.TILLABLE.has(g.name)) return false
      const hoe = find(it => /_hoe$/.test(it.name))
      if (!hoe) { sum.needs.add('a hoe'); return false }
      if (!(await reach(ctx, c))) { sum.unreachable++; return false }
      if (!(await los.ensure(ctx, g, 'the food plot'))) { sum.noSight++; return false }
      try { await bot.equip(hoe, 'hand'); await bot.lookAt(v(c.x + 0.5, y + 1, c.z + 0.5), true); await bot.activateBlock(at(c.x, y, c.z), UP) } catch (e) { log(`till ${c.k}: ${e.message}`) }
      sum.actions++
      await ctx.sleep(C.tillWaitMs)
      const after = at(c.x, y, c.z)
      if (after && after.name === 'farmland') { sum.tilled++; return true }
    }
    return false
  }
  async function plant(ctx, c, sum) {
    const y = Y()
    for (let i = 0; i < C.tries; i++) {
      guard(ctx, sum)
      const a = at(c.x, y + 1, c.z), g = at(c.x, y, c.z)
      if (a && a.name === P.CROP.block) return true
      if (!g || g.name !== 'farmland' || !a || !AIRISH.test(a.name)) return false
      const seed = find(it => it.name === P.CROP.item)
      if (!seed) { sum.needs.add('carrots'); return false }
      if (!(await reach(ctx, c))) { sum.unreachable++; return false }
      if (!(await los.ensure(ctx, g, 'the food plot'))) { sum.noSight++; return false }
      try { await bot.equip(seed, 'hand'); await bot.placeBlock(g, UP) } catch (e) { log(`plant ${c.k}: ${e.message}`) }   // a timeout often means it worked: the world decides
      sum.actions++
      await ctx.sleep(C.plantWaitMs)
      const after = at(c.x, y + 1, c.z)
      if (after && after.name === P.CROP.block) { L().planted++; sum.planted++; return true }
    }
    return false
  }
  // status -> planted (true) / not (false), building what the cell lacks
  async function make(ctx, c, status, sum) {
    if (status === 'growing' || status === 'ripe') return true
    if (status === 'fill' && !(await fill(ctx, c, sum))) return false
    if ((status === 'fill' || status === 'till') && !(await till(ctx, c, sum))) return false
    return plant(ctx, c, sum)
  }

  // ---------- harvest ----------
  async function harvest(ctx, c, sum, capacity) {
    const y = Y()
    guard(ctx, sum)
    const b = at(c.x, y + 1, c.z)
    if (!(b && b.name === P.CROP.block && ageOf(b) >= P.CROP.maxAge)) return
    if (bot.inventory.emptySlotCount() < C.minFreeSlots) {
      await deposit(ctx, sum, capacity)
      if (bot.inventory.emptySlotCount() < C.minFreeSlots) throw new Full()
    }
    if (!(await reach(ctx, c))) { sum.unreachable++; sum.ripeMissed++; return }
    const crop = at(c.x, y + 1, c.z)
    if (!(await los.ensure(ctx, crop, 'a carrot'))) { sum.noSight++; sum.ripeMissed++; return }
    const before = have(P.CROP.item)
    try { await bot.dig(at(c.x, y + 1, c.z), true) } catch (e) { ctx.checkpoint(); log(`harvest ${c.k}: ${e.message}`); return }
    sum.actions++
    addPending(c.k)                               // needs a carrot until it is really replanted: a stop or restart cannot lose the spot
    state.harvesting = { k: c.k, bag: before }    // until its drop is counted: a stop before then is settled by the next run (settleHarvest)
    save()
    await ctx.sleep(C.dropWaitMs)
    await collectNear(ctx, v(c.x + 0.5, y + 1, c.z + 0.5))
    const gained = Math.max(0, have(P.CROP.item) - before)
    L().harvested += gained; L().harvests++; state.harvestsAtSize++
    state.harvesting = null
    sum.harvested++; sum.gained += gained
    save()
    if (await plant(ctx, c, sum)) clearPending(c.k)
    save()
  }

  // A run stopped between a harvest's dig and the count of its drop: the bot picks up whatever lies in its reach while it does something else
  // (as any player does), and that pickup was never counted as harvested, so the plot's net food read low and the carrots counted as supplied
  // stock that is never banked (test/foodplot-and-charcoal-physics.test.js F3: 33 of 36). The next run counts what the bag gained since the
  // dig, at most one plant's drop, before it walks anywhere else. A drop still lying by the cell is picked up first: any other walk that passes
  // it takes it into the bag uncounted (test/foodplot.test.js: the restarted engine walked past it on its way to the seed chest).
  async function settleHarvest(ctx, sum) {
    const h = state.harvesting
    if (!h) return
    const [x, z] = String(h.k).split(',').map(Number)
    const spot = v(x + 0.5, Y() + 1, z + 0.5)
    if (Number.isFinite(x) && Number.isFinite(z) && bot.nearestEntity && bot.nearestEntity(e => common.isItem(e) && e.position.distanceTo(spot) < 4)) {
      guard(ctx, sum)
      if (await reach(ctx, { x, z })) await collectNear(ctx, spot)
    }
    state.harvesting = null
    const got = Math.max(0, Math.min(P.CROP.maxDrop, have(P.CROP.item) - (Number(h.bag) || 0)))
    L().harvested += got; L().harvests++; state.harvestsAtSize++; sum.gained += got
    log(`counted the interrupted harvest at ${h.k}: +${got} carrots`)
    save()
  }

  // ---------- the job ----------
  async function run(ctx, { manual = false, expand = false } = {}) {
    if (running) return { status: 'done' }
    if (!state.plot) { if (manual) say('I have no food plot yet. Say "food plot from x1 y z1 to x2 z2" (y = the soil layer) or "food plot here".'); return { status: 'done' } }
    if (common.dimOf(bot) !== 'overworld') return { status: 'retry', afterMs: 120000 }
    running = true; stopFlag = false
    const sum = { t0: now(), harvested: 0, gained: 0, planted: 0, filled: 0, tilled: 0, built: 0, lost: 0, deposited: 0, withdrawn: 0, water: false, unreachable: 0, noSight: 0, ripeMissed: 0,
      actions: 0, needs: new Set(), capped: null, expandedTo: null, expandWhy: null, chestFull: false, fetched: false, capacity: 0, counts: {} }
    rulesCache = rulesFn()
    const offWater = keepOffWater()
    try {
      if (P.outsideWorkZone(rulesCache, zone())) return { status: 'done' }
      await safehand.stow()
      state.lastRun = now(); save()
      await within({ id: state.plot.id, kind: 'farm', label: 'Food plot' }, async () => { await settleHarvest(ctx, sum); return cycle(ctx, sum, { expand }) })
      ctx.state && (ctx.state.dangerRetries = 0)
      return finish(sum, manual)
    } catch (e) {
      if (e && e.name === 'AbortError') throw e
      if (e instanceof Capped) { sum.capped = e.why; return finish(sum, manual) }
      if (e instanceof Danger) {
        const st = ctx.state || {}
        st.dangerRetries = (st.dangerRetries || 0) + 1
        if (st.dangerRetries > C.dangerRetries) { say(`Stopping the food plot run: ${e.why}.`); finish(sum, false); return { status: 'done' } }
        if (st.dangerRetries === 1) say(`Pausing the food plot: ${e.why}. I will pick it up again shortly.`)
        return { status: 'retry', afterMs: C.dangerRetryMs }
      }
      if (e instanceof Full) {
        finish(sum, false)
        say('Stopping the food plot run: my bag is full and the carrots could not go into the plot chest. I will not leave carrots on the ground.')
        return { status: 'done' }
      }
      log(`FOODPLOT_ERROR ${e && e.stack || e}`)
      say(`Food plot stopped: ${e && e.message}`.slice(0, 200))
      return { status: 'done' }
    } finally {
      offWater()
      running = false; rulesCache = null
      save()
      try { await safehand.stow() } catch {}
    }
  }

  // The plot's water source is a 1-deep hole between the beds. A walk across it drops into the water and climbs out onto farmland with a fall of
  // about 0.6 blocks, and in vanilla a landing on farmland after a fall of more than half a block tramples it (chance fall - 0.5): two such landings a
  // cycle in test/foodplot-and-charcoal-physics.test.js F1. While a run goes on, the planner treats the water cell as a wall (the pathfinder's own
  // step-exclusion hook, as brain/nav/movements.js uses it); the hook is taken out again when the run ends.
  function keepOffWater() {
    const mv = bot.pathfinder && bot.pathfinder.movements
    if (!mv || !Array.isArray(mv.exclusionAreasStep) || !state.plot || !Array.isArray(state.plot.water)) return () => {}
    const [wx, wy, wz] = state.plot.water
    const wall = (b) => (b && b.position && b.position.x === wx && b.position.z === wz && b.position.y >= wy - 1 && b.position.y <= wy + 2 ? 100 : 0)
    mv.exclusionAreasStep.push(wall)
    return () => { const i = mv.exclusionAreasStep.lastIndexOf(wall); if (i >= 0) mv.exclusionAreasStep.splice(i, 1) }
  }

  async function cycle(ctx, sum, { expand }) {
    let s = survey()
    sum.capacity = s.capacity
    if (s.capacity === 0) {
      sum.counts = s.counts
      return
    }
    await ensureWater(ctx, sum)
    // 1. harvest every ripe carrot of the plot, replanting each spot at once
    for (const c of s.lay) if (isActive(c.k) && c.status === 'ripe') await harvest(ctx, c, sum, s.capacity)
    // 2. the cells in production that are not growing (an earlier replant failed, a spot dried out to dirt): back into production
    s = survey()
    const toFix = s.lay.filter(c => isActive(c.k) && !['growing', 'ripe', 'unloaded'].includes(c.status))
    if (toFix.some(c => !UNUSABLE.has(c.status))) await ensureSeeds(ctx, toFix.length + Math.max(0, state.target - state.active.length), sum)
    for (const c of toFix) {
      if (UNUSABLE.has(c.status)) { dropActive(c.k); sum.lost++; save(); continue }    // somebody built, lit or planted over it: theirs now, never touched
      if (state.pending.includes(c.k) && c.status !== 'unloaded') {
        // a run stopped between the harvest and the pickup: the carrots may still lie there (no item piles), and they are harvested food
        guard(ctx, sum)
        if (await reach(ctx, c)) {
          const before = have(P.CROP.item)
          await collectNear(ctx, v(c.x + 0.5, Y() + 1, c.z + 0.5))
          const got = Math.max(0, have(P.CROP.item) - before)
          if (got) { L().harvested += got; sum.gained += got; save() }
        }
      }
      if (await make(ctx, c, c.status, sum)) clearPending(c.k)
      else addPending(c.k)
      save()
    }
    for (const c of s.lay) if (isActive(c.k) && (c.status === 'growing' || c.status === 'ripe')) clearPending(c.k)
    // 3. grow the plot when it has paid for it (or Walter asked), then build up to the target
    const d = P.expansion({ target: state.target, active: state.active.length, capacity: s.capacity, step: C.expandStep, harvestsAtSize: state.harvestsAtSize,
      minCycles: C.minCyclesBeforeExpand, ledger: L(), seeds: have(P.CROP.item), pending: state.pending.length, force: expand })
    sum.expandWhy = d.why || null
    if (d.expand) {
      state.target = d.to; state.harvestsAtSize = 0; state.expansions++; sum.expandedTo = d.to; save()
      say(`The food plot has made ${P.produced(L())} carrots net, so I am growing it to ${d.to} cells.`)
    }
    await build(ctx, s, sum)
    if (!d.expand) sum.expandWhy = P.expansion({ target: state.target, active: state.active.length, capacity: s.capacity, step: C.expandStep, harvestsAtSize: state.harvestsAtSize,
      minCycles: C.minCyclesBeforeExpand, ledger: L(), seeds: have(P.CROP.item), pending: state.pending.length }).why || null      // why it is not growing, as of the end of the run
    await ensureWater(ctx, sum)                    // the first ring walls the water cell in; the source goes in once it is contained
    // 4. bank the surplus the plot made, keeping the seeds for the next cycle
    await deposit(ctx, sum, s.capacity)
    sum.counts = survey().counts
  }

  async function build(ctx, s, sum) {
    if (state.active.length >= state.target) return
    await ensureSeeds(ctx, state.target - state.active.length + state.pending.length, sum)
    for (const c of s.lay) {
      if (state.active.length >= state.target) break
      if (isActive(c.k)) continue
      const status = cellStatus(c)
      if (status === 'growing' || status === 'ripe') { addActive(c.k); save(); continue }   // carrots already in the plot's zone: adopted
      if (!['bare', 'till', 'fill'].includes(status)) continue
      if (!have(P.CROP.item)) { sum.needs.add('carrots'); break }
      if (await make(ctx, c, status, sum)) { addActive(c.k); sum.built++; save() }
    }
  }

  function finish(sum, manual) {
    const l = L(), made = P.produced(l), chestGain = l.chestBaseline === null || l.chestLast === null ? null : l.chestLast - l.chestBaseline
    const needs = [...sum.needs]
    state.lastResult = { at: now(), harvested: sum.harvested, gained: sum.gained, planted: sum.planted, built: sum.built, lost: sum.lost, deposited: sum.deposited,
      withdrawn: sum.withdrawn, water: waterStatus, active: state.active.length, target: state.target, capacity: sum.capacity, pending: state.pending.length,
      capped: sum.capped, expandedTo: sum.expandedTo, expandWhy: sum.expandWhy, needs, produced: made, chestGain, counts: sum.counts,
      unreachable: sum.unreachable, noSight: sum.noSight, ripeMissed: sum.ripeMissed }
    note(`FOODPLOT ${JSON.stringify(state.lastResult)}`)
    save()
    if (needs.length) sayOnce('needs:' + needs.join(','), `The food plot needs ${needs.join(' and ')} to go on (${state.active.length}/${state.target} cells growing).`)
    if (sum.ripeMissed && !manual) sayOnce('unreachable', `I could not get to ${sum.ripeMissed} ripe carrot plant(s) of the food plot: no plain way there or no clear line. I do not dig my way in.`)
    if (waterStatus === 'missing' || waterStatus === 'blocked') sayOnce('water', `The food plot has no water${waterStatus === 'blocked' ? ` (something solid stands in its middle cell ${state.plot.water.join(' ')})` : ''}: carrots still grow, slowly. ${waterStatus === 'blocked' ? 'Clearing that cell' : 'A water bucket in my bag'} fixes it.`)
    if (sum.capacity === 0) { if (manual) say('No cell of the food plot zone can be farmed: it needs soil (or air over a floor and dirt), room above, light and no other crops.'); return { status: 'done' } }
    if (manual) {
      const parts = []
      if (sum.harvested) parts.push(`picked ${sum.harvested} carrot plant(s) (+${sum.gained} carrots)`)
      if (sum.built) parts.push(`built ${sum.built} new cell(s)`)
      if (sum.planted) parts.push(`planted ${sum.planted}`)
      if (sum.deposited) parts.push(`stored ${sum.deposited} in the chest`)
      // ripe carrots it could not get to are not "nothing ripe": a walled-off plot said "nothing ripe yet" (test/foodplot-and-charcoal-physics.test.js F2a)
      const missed = sum.ripeMissed ? `I could not get to ${sum.ripeMissed} ripe carrot plant(s) (no plain way there or no clear line)` : ''
      const head = parts.length ? `Food plot: ${parts.join(', ')}.${missed ? ` ${missed}.` : ''}` : missed ? `Food plot: ${missed}.` : 'Food plot: nothing ripe yet.'
      say(`${head} ${state.active.length}/${state.target} cells growing; net food made: ${made}${chestGain !== null ? `, chest ${chestGain >= 0 ? '+' : ''}${chestGain}` : ''}.${sum.capped ? ' More next run.' : ''}`.slice(0, 230))
    }
    return { status: 'done' }
  }

  function abort() { stopFlag = true; try { stopNav() } catch {} }

  // Routine due check: a plot exists, the interval has passed, and there is something to do (ripe carrots, a replant spot, cells still to build).
  // When the plot is out of sight (unloaded) it is visited every farIntervalMinutes.
  function due() {
    if (!state.plot || running || common.dimOf(bot) !== 'overworld') return false
    const since = now() - (state.lastRun || 0)
    if (since < C.intervalMinutes * 60000) return false
    if (state.pending.length) return true
    if (state.active.length < state.target && !(state.lastResult && state.lastResult.needs && state.lastResult.needs.length && since < C.farIntervalMinutes * 60000)) return true
    let ripe = 0, unloaded = 0
    for (const k of state.active) {
      const st = cellStatus(cellOf(k))
      if (st === 'ripe') ripe++
      else if (st === 'unloaded') unloaded++
    }
    if (ripe >= C.minRipe) return true
    return unloaded > 0 && since >= C.farIntervalMinutes * 60000
  }

  // ---------- defining the plot ----------
  function findWater(z) {
    const c = P.centre(z), found = []
    for (let x = z.x0; x <= z.x1; x++) for (let zz = z.z0; zz <= z.z1; zz++) { const b = at(x, z.y, zz); if (b && b.name === 'water') found.push({ x, z: zz }) }
    found.sort((a, b) => Math.hypot(a.x - c.x, a.z - c.z) - Math.hypot(b.x - c.x, b.z - c.z))
    return found[0] || c
  }
  function define(spec, { water = null, chest = null } = {}) {
    const z = P.normZone(spec)
    if (!z) return { ok: false, why: 'I could not read that zone: "food plot from x1 y z1 to x2 z2" (y = the soil layer).' }
    if (P.zoneCells(z) > C.maxZoneCells) return { ok: false, why: `that zone has ${P.zoneCells(z)} cells; I take at most ${C.maxZoneCells} (a 9x9 round one water source is the usual plot).` }
    if (P.outsideWorkZone(rulesFn(), z)) return { ok: false, why: 'that zone is outside my agreed work zone.' }
    const w = water ? { x: Math.floor(water.x), z: Math.floor(water.z) } : findWater(z)
    if (!P.inZone(z, w.x, w.z)) return { ok: false, why: 'the water cell has to be inside the zone.' }
    const id = `food-${z.x0}.${z.y}.${z.z0}`
    const same = !!state.plot && state.plot.id === id
    state.plot = { id, zone: z, water: [w.x, z.y, w.z], chest: chest ? [Math.floor(chest.x), Math.floor(chest.y), Math.floor(chest.z)] : (same ? state.plot.chest : null), createdAt: same ? state.plot.createdAt : now() }
    if (!same) {
      state.active = []; state.pending = []; state.target = C.startCells; state.harvestsAtSize = 0; state.expansions = 0; state.lastResult = null
      state.ledger = blankLedger(); state.ledger.suppliedBag = have(P.CROP.item)
    }
    save()
    try { if (bot._ledger && typeof bot._ledger.claim === 'function') bot._ledger.claim({ id, kind: 'farm', label: 'Food plot', box: { x0: z.x0, x1: z.x1, y0: z.y, y1: z.y + 1, z0: z.z0, z1: z.z1 } }) } catch (e) { log(`ledger claim: ${e.message}`) }
    const cap = layout().length
    return { ok: true, plot: state.plot, capacity: cap, kept: same }
  }
  function setChest(x, y, z) { if (!state.plot) return false; state.plot.chest = [x, y, z]; save(); return true }
  function forget() { const had = !!state.plot; state.plot = null; state.active = []; state.pending = []; state.target = 0; save(); return had }

  const owns = (p) => !!state.plot && P.owns(zone(), p)

  function snapshot() {
    const l = L()
    return {
      enabled: !!state.enabled, running, plot: state.plot, active: state.active.length, target: state.target, pending: state.pending.length, expansions: state.expansions,
      ledger: { ...l }, produced: P.produced(l), banked: P.banked(l), chestGain: l.chestBaseline === null || l.chestLast === null ? null : l.chestLast - l.chestBaseline,
      water: waterStatus, carrotsInBag: have(P.CROP.item), lastRunAgoS: state.lastRun ? Math.round((now() - state.lastRun) / 1000) : null,
      lastResult: state.lastResult, last: last && { agoS: Math.round((now() - last.at) / 1000), msg: last.msg }
    }
  }

  return { run, abort, due, define, setChest, forget, owns, snapshot, survey, layout, isRunning: () => running }
}
module.exports.Danger = Danger
