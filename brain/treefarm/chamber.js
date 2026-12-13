// brain/treefarm/chamber.js: birch production in a human-built underground chamber (CIV-10, issue #726).
//
// Walter (or another player) digs a chamber, puts a chest in it with the starter supplies (birch saplings, dirt, torches) and says
// "birch chamber here". From then on the bot builds the lit lattice farm inside it (layout.js, farm.js: the same production code as the
// surface farm, in underground mode: a dirt block on the stone floor under every sapling), harvests the grown trees with the tree engine
// (pillar, canopy by hand, drops, replant with birch), puts the NET NEW logs into the chamber's own chest, and adds another lattice block
// when the farm is full and has produced (expansion), until the chamber has no room left or `maxBlocks` is reached.
//
//   mark(pos)        flood fill the chamber floor from where the bot stands (only cells with a roof: a surface opening is not the chamber),
//                    find its chests (storage) and the players' builds in it (protected, kept `protectPad` blocks away), save it
//   build(ctx)       the first lattice block (the biggest of `sizes` that fits), stocked from the chamber chest, planted and lit
//   cycle(ctx)       tend (replant, relight), harvest, expand, deposit; a ledger of what the farm produced
//   due()            the opt-in idle routine 'forestry' (off by default) asks this every minute
//   status()/line()  for the chat status and tests
//
// Isolation: chamber farms live in state.chamber, never in state.farms, so the surface farm, the think-brain's tree_farm skill and the
// keep-natural-trees policy see nothing new. All engine work runs inside engine.withScope (only the chamber chests, only the chamber
// trees; its pending replants and decay visits are tagged). Nothing here eats, cooks or touches the crop farm.
// Ownership: the farm only places dirt, saplings and torches on free cells of the chamber floor and only fells trees standing on its own
// lattice spots; it never digs a player's build, a chest or a wall. Every dirt block it lifted is recorded per farm (`lifted`).
'use strict'
const { Vec3 } = require('vec3')
const T = require('./trees')
const L = require('./layout')
const { Danger } = require('./engine')

const DEFAULTS = {
  species: 'birch',
  sizes: [[3, 2], [2, 2], [2, 1], [1, 1]],   // lattice blocks tried in this order (cols x rows); the first that fits is used
  maxBlocks: 4,                              // the first block plus up to three expansions
  markRadius: 24,                            // flood fill from where the bot stands, at most this far (x and z)
  roofMax: 24,                               // a floor cell is underground when something solid is at most this far above it
  maxFloorCells: 4096,
  reserveSaplings: 2,                        // never planted away: replanting the next felled trees comes first
  keepSaplings: 8,                           // saplings kept in the bag after a deposit (the rest go to the chamber chest)
  keepSticks: 16,
  maxTreesPerCycle: 6,
  cycleMinutes: 10,                          // the opt-in routine runs a cycle this often
  expandAfterTrees: 2,                       // a new block only after the farm has produced this many trees since the last expansion
  expandMinSaplings: 2,                      // and only with at least this many saplings above the reserve
  protectPad: 2                              // blocks kept free around every player build in the chamber
}
const CHEST = /^(chest|trapped_chest|barrel)$/
// furniture and things a player uses: kept `protectPad` blocks away. Building material (planks, bricks, glass ...) is not listed: a wall of planks
// is a wall, and the farm only ever uses free floor cells, so it cannot touch it anyway (a player-placed block from the placed-block log is kept, pad 0)
const FURNITURE = /(^|_)(bed|chest|barrel|crafting_table|furnace|smoker|anvil|enchanting_table|brewing_stand|cauldron|composter|lectern|loom|stonecutter|grindstone|smithing_table|cartography_table|fletching_table|door|trapdoor|ladder|sign|wall_sign|hanging_sign|lantern|carpet|bookshelf|chiseled_bookshelf|hopper|jukebox|note_block|flower_pot|bell|campfire|shulker_box|banner|respawn_anchor|beacon|bed)$/
const TORCH = /^(torch|wall_torch|soul_torch|soul_wall_torch|lantern|soul_lantern)$/
const NO_CHAMBER = 'no birch chamber yet: stand in it and say "birch chamber here"'

module.exports = function createChamber({ bot, goals, say = () => {}, config: C, state: S, save, now = Date.now, log = () => {}, engine: eng, privateZones = () => [], readRules = () => ({}) }) {
  function zoneError(chamber) {
    try {
      const { workZone, noDig = [] } = readRules()
      const protectedAreas = [...noDig, ...(privateZones() || []).map(area => ({ ...area, r: area.r ?? 16 }))]
      const boxes = [chamber.box, ...chamber.farms.map(farm => L.bounds(farm)), ...chamber.storage.map(([x,,z]) => ({ x0: x, x1: x, z0: z, z1: z }))]
      for (const { x0, x1, z0, z1 } of boxes) {
        if (workZone) {
          const dx = Math.max(Math.abs(x0 - workZone.x), Math.abs(x1 - workZone.x))
          const dz = Math.max(Math.abs(z0 - workZone.z), Math.abs(z1 - workZone.z))
          if (!(Math.hypot(dx, dz) <= workZone.r)) return 'the chamber or storage extends outside the work zone'
        }
        for (const area of protectedAreas) {
          const dx = Math.max(0, x0 - area.x, area.x - x1)
          const dz = Math.max(0, z0 - area.z, area.z - z1)
          if (!(Math.hypot(dx, dz) > area.r)) return 'the chamber or storage overlaps a protected zone'
        }
      }
    } catch { return 'cannot verify chamber zones' }
  }
  const F = () => ({ ...DEFAULTS, ...(C.chamber || {}) })
  const farm = eng.farm
  const get = (x, y, z) => { try { return bot.blockAt(new Vec3(x, y, z)) } catch { return null } }
  const have = (n) => eng.countWhere(x => x === n)
  const overworld = () => !bot.game || bot.game.dimension === undefined || /overworld/.test(String(bot.game.dimension))
  const sapName = (ch) => T.SAPLING[ch.species]
  const logName = (ch) => `${ch.species}_log`
  const leafName = (ch) => `${ch.species}_leaves`
  const blankLedger = () => ({ cycles: 0, trees: 0, logsHarvested: 0, logsDeposited: 0, saplingsPlanted: 0, saplingsDeposited: 0, sticksDeposited: 0, expansions: 0, lifted: 0, torches: 0 })

  // ---------- the chamber ----------
  const open = (b) => !!b && (L.isFree(b) || TORCH.test(b.name)) && !T.isLeaves(b)
  function roofed(x, y, z, max) {
    for (let h = 2; h <= max; h++) { const b = get(x, y + h, z); if (!b) return false; if (L.isSolid(b)) return true }
    return false
  }
  // Flood fill the floor at the bot's feet level: a cell is floor when it and the cell above are open, the block under it is solid and it has a roof.
  // `within` (the box of a chamber marked before): when the origin cell is in use now (the farm put a dirt block or a tree there), start from the nearest free floor cell in it.
  function scan(origin, within = null) {
    const o = F()
    const ox = Math.floor(origin.x), y = Math.floor(origin.y), oz = Math.floor(origin.z)
    const isFloor = (x, z) => {
      if (Math.abs(x - ox) > o.markRadius || Math.abs(z - oz) > o.markRadius) return false
      const c = get(x, y, z), h = get(x, y + 1, z), f = get(x, y - 1, z)
      return open(c) && !!h && !L.isSolid(h) && L.isSolid(f) && roofed(x, y, z, o.roofMax)
    }
    const cells = new Set(), q = []
    let seed = isFloor(ox, oz) ? [ox, oz] : null
    if (!seed && within) {
      let best = Infinity
      for (let x = within.x0; x <= within.x1; x++) for (let z = within.z0; z <= within.z1; z++) {
        const d = Math.abs(x - ox) + Math.abs(z - oz)
        if (d < best && isFloor(x, z)) { best = d; seed = [x, z] }
      }
    }
    if (seed) { cells.add(`${seed[0]},${seed[1]}`); q.push(seed) }
    let sky = 0
    while (q.length && cells.size < o.maxFloorCells) {
      const [x, z] = q.pop()
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const k = `${x + dx},${z + dz}`
        if (cells.has(k)) continue
        if (isFloor(x + dx, z + dz)) { cells.add(k); q.push([x + dx, z + dz]) } else {
          const c = get(x + dx, y, z + dz), f = get(x + dx, y - 1, z + dz)
          if (open(c) && L.isSolid(f) && !roofed(x + dx, y, z + dz, o.roofMax)) sky++          // an opening to the sky next to the floor: the way out, not the chamber
        }
      }
    }
    if (!cells.size) return { ok: false, why: 'I am not standing on a chamber floor under a roof' }
    const xs = [...cells].map(k => +k.split(',')[0]), zs = [...cells].map(k => +k.split(',')[1])
    const box = { x0: Math.min(...xs), x1: Math.max(...xs), z0: Math.min(...zs), z1: Math.max(...zs), y }
    const storage = [], protect = []
    const me = bot.username
    for (let x = box.x0 - 1; x <= box.x1 + 1; x++) for (let z = box.z0 - 1; z <= box.z1 + 1; z++) for (let yy = y - 1; yy <= y + 3; yy++) {
      const b = get(x, yy, z)
      if (!b || L.isAir(b)) continue
      if (CHEST.test(b.name) && yy >= y && yy <= y + 1) storage.push([x, yy, z])
      let theirs = false
      try { const r = bot._placed && bot._placed.at ? bot._placed.at(new Vec3(x, yy, z), b.name) : null; theirs = !!r && r.by !== me } catch { /* no log: names only */ }
      const furniture = FURNITURE.test(b.name) || CHEST.test(b.name)
      if (furniture || theirs) protect.push({ x, y: yy, z, name: b.name, furniture })
    }
    return { ok: true, cells, box, storage, protect, sky }
  }
  // The rectangle picker's view of the chamber: one column per floor cell (nothing outside the floor, so no block can overlap a wall or a build).
  function grid(ch, cells) {
    const g = new Map()
    for (const k of cells) {
      const [x, z] = k.split(',').map(Number)
      g.set(k, L.column(get, x, z, { yHint: ch.y, mode: 'underground', up: 0, down: 1 }))
    }
    return g
  }
  function avoidBoxes(ch, fresh = []) {
    const pad = F().protectPad
    const out = [...ch.protect, ...fresh].map(p => { const d = p.furniture === false ? 0 : pad; return { x0: p.x - d, x1: p.x + d, z0: p.z - d, z1: p.z + d } })
    for (const z of (() => { try { return privateZones() || [] } catch { return [] } })()) {
      if (z && Number.isFinite(z.x) && Number.isFinite(z.z)) { const r = Number.isFinite(z.r) ? z.r : 16; out.push({ x0: z.x - r, x1: z.x + r, z0: z.z - r, z1: z.z + r }) }
    }
    for (const f of ch.farms) out.push(L.bounds(f))
    return out
  }
  // The biggest lattice block that still fits. -> { ok, rect } | { ok:false, why }
  function pickBlock(ch) {
    const o = F()
    const sc = scan(ch.origin, ch.box)
    if (!sc.ok) return { ok: false, why: sc.why }
    const g = grid(ch, sc.cells), avoid = avoidBoxes(ch, sc.protect)                  // builds added since the chamber was marked count too
    const centre = { x: (ch.box.x0 + ch.box.x1) / 2, z: (ch.box.z0 + ch.box.z1) / 2 }
    for (const [cols, rows] of o.sizes) {
      const rect = L.pickRect(g, centre, { cols, rows, minFrac: 1, minRing: 0, maxRing: 1e9, avoid, pad: 0, flat: 1 })
      if (rect) return { ok: true, rect }
    }
    const low = [...g.values()].filter(c => c.reason === 'blocked-above').length
    if (low && low >= g.size / 2) return { ok: false, why: `the ceiling is too low: a birch needs ${L.CLEAR + 2} free blocks above a stone floor (${L.CLEAR + 1} above dirt)` }
    return { ok: false, full: ch.farms.length > 0, why: ch.farms.length ? 'no room left in the chamber for another lattice block' : 'no free square of floor big enough for a lattice block (5 x 5 at least, kept 2 blocks off chests, beds and other builds)' }
  }

  function mark(pos = bot.entity.position) {
    const sc = scan(pos)
    if (!sc.ok) return { ok: false, why: sc.why }
    if (sc.cells.size < 25) return { ok: false, why: `only ${sc.cells.size} floor cells under a roof here: that is not a chamber I can farm in` }
    if (!sc.storage.length) return { ok: false, why: 'there is no chest in the chamber: put one in with the starter saplings, dirt and torches (the wood goes in it too)' }
    const old = S.chamber
    const ch = {
      id: 'chamber', species: F().species, origin: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) }, y: sc.box.y, box: sc.box,
      storage: sc.storage, protect: sc.protect, floor: sc.cells.size, farms: old ? old.farms : [], ledger: old ? old.ledger : blankLedger(),
      cycle: old ? old.cycle : null, treesSinceExpand: old ? old.treesSinceExpand || 0 : 0, lastCycle: old ? old.lastCycle || 0 : 0, at: now(), by: bot.username
    }
    const why = zoneError(ch)
    if (why) return { ok: false, why }
    S.chamber = ch; save()
    const fit = pickBlock(ch)
    log(`CHAMBER marked ${sc.box.x0}..${sc.box.x1},${sc.box.y},${sc.box.z0}..${sc.box.z1}: ${sc.cells.size} floor cells, ${sc.storage.length} chest(s), ${sc.protect.length} protected block(s)${fit.ok ? `, fits ${fit.rect.cols}x${fit.rect.rows}` : `; ${fit.why}`}`)
    return { ok: true, chamber: ch, fit }
  }
  function forget() { const had = !!S.chamber; S.chamber = null; save(); return had }

  // ---------- scope: only the chamber's chests and trees ----------
  const centreVec = (f) => { const c = L.centre(f); return new Vec3(Math.floor(c.x) + 0.5, f.y, Math.floor(c.z) + 0.5) }
  function scopeOf(ch) {
    const o = F()
    return {
      id: ch.id, storage: ch.storage,
      areas: ch.farms.map(f => { const b = L.bounds(f); return { name: `birch chamber ${f.id}`, pos: centreVec(f), radius: Math.ceil(Math.hypot(b.x1 - b.x0, b.z1 - b.z0) / 2) + 9, site: true, species: f.species, farm: f } }),
      // what is surplus: the logs gained since the cycle began (net new), saplings above what the bag keeps, sticks above keepSticks, leaf blocks
      plan: (inv) => {
        const base = ch.cycle ? ch.cycle.base : (inv[logName(ch)] || 0)
        const logs = {}, saplings = {}, leaves = {}
        const nl = (inv[logName(ch)] || 0) - base; if (nl > 0) logs[logName(ch)] = nl
        const ns = (inv[sapName(ch)] || 0) - Math.max(o.keepSaplings, o.reserveSaplings); if (ns > 0) saplings[sapName(ch)] = ns
        if (inv[leafName(ch)]) leaves[leafName(ch)] = inv[leafName(ch)]
        return { logs, saplings, leaves, sticks: Math.max(0, (inv.stick || 0) - o.keepSticks), logCount: nl > 0 ? nl : 0 }
      },
      onMoved: (moved) => {
        const lg = ch.ledger
        lg.logsDeposited += moved[logName(ch)] || 0
        lg.saplingsDeposited += moved[sapName(ch)] || 0
        lg.sticksDeposited += moved.stick || 0
        if (ch.cycle && moved[logName(ch)]) ch.cycle.deposited = (ch.cycle.deposited || 0) + moved[logName(ch)]
        save()
      }
    }
  }
  const inScope = (ch, fn) => eng.withScope(scopeOf(ch), fn)
  // What the farm has produced in the open cycle: logs in the bag above the baseline plus what went into the chest. The ledger takes
  // the difference to what it counted before, so a cycle that was stopped half way is counted once, when it is picked up again.
  function tally(ch) {
    const c = ch.cycle
    if (!c) return 0
    const produced = Math.max(0, have(logName(ch)) - c.base) + (c.deposited || 0)
    const d = produced - (c.counted || 0)
    if (d > 0) { ch.ledger.logsHarvested += d; c.counted = produced }
    return Math.max(0, d)
  }

  async function walkIn(ctx, ch) {
    const c = new Vec3(ch.origin.x + 0.5, ch.origin.y, ch.origin.z + 0.5)
    if (bot.entity.position.distanceTo(c) <= 20) return true
    const r = await eng.goto(ctx, new goals.GoalNear(c.x, c.y, c.z, 3), 'the birch chamber', 120000)
    return !!(r && r.ok)
  }

  // ---------- construct ----------
  function addFarm(ch, rect) {
    const f = L.makeFarm({ id: `${ch.id}${ch.farms.length + 1}`, x: rect.x, y: rect.y, z: rect.z, cols: rect.cols, rows: rect.rows, species: ch.species, mode: 'underground', at: now() })
    L.surveyFarm(f, get)
    f.owner = bot.username; f.lifted = []
    ch.farms.push(f); save()
    log(`CHAMBER block ${f.id} at ${f.x},${f.y},${f.z} ${f.cols}x${f.rows}`)
    return f
  }
  // Supplies from the chamber chest, then plant (never below `keep` saplings in the bag) and light. -> { planted, lit, needs }
  async function stockAndPlant(ctx, ch, f, { keep }) {
    const sp = L.surveyFarm(f, get)
    const empty = sp.filter(s => s.ok && s.state === 'empty'), lifts = empty.filter(s => s.lift)
    const dark = L.torchState(f, get).filter(t => !t.has && t.floorOk).length
    const out = { planted: 0, lit: 0, needs: [] }
    if (empty.length && have(sapName(ch)) < empty.length + keep) await eng.fetch(ctx, n => n === sapName(ch), empty.length + keep - have(sapName(ch)), `sapling:${ch.species}`)
    if (lifts.length && have('dirt') < lifts.length) await eng.fetch(ctx, n => n === 'dirt', lifts.length - have('dirt'), 'dirt')
    if (dark && have('torch') < dark) await eng.fetch(ctx, n => n === 'torch', dark - have('torch'), 'torch')
    const p = await farm.plant(ctx, f, { keep })
    out.planted = p.planted
    for (const s of lifts) {
      const b = get(s.x, s.y - 1, s.z), k = `${s.x},${s.y - 1},${s.z}`
      if (b && b.name === 'dirt' && !f.lifted.includes(k)) { f.lifted.push(k); ch.ledger.lifted++ }
    }
    const l = await farm.light(ctx, f)
    out.lit = l.placed
    ch.ledger.saplingsPlanted += p.planted; ch.ledger.torches += l.placed
    const left = L.summarize(f, get)
    if (left.empty) {
      if (have(sapName(ch)) <= keep) out.needs.push(`${left.empty} empty spot(s): ${ch.species} saplings (${keep} kept for replanting)`)
      else if (lifts.length && !have('dirt')) out.needs.push('dirt for the stone floor')
    }
    if (left.unlit && !have('torch')) out.needs.push(`${left.unlit} torches`)
    f.tendedAt = now(); save()
    return out
  }
  async function buildIn(ctx, ch) {
    const out = { ok: false, created: false, planted: 0, lit: 0, needs: [] }
    if (!ch.farms.length) {
      const pick = pickBlock(ch)
      if (!pick.ok) return { ...out, why: pick.why }
      addFarm(ch, pick.rect); out.created = true
    }
    for (const f of ch.farms) {
      ctx.checkpoint()
      const r = await stockAndPlant(ctx, ch, f, { keep: F().reserveSaplings })
      out.planted += r.planted; out.lit += r.lit; out.needs.push(...r.needs)
    }
    out.ok = true
    return out
  }
  async function build(ctx, { quiet = false } = {}) {
    const ch = S.chamber
    if (!ch) return { ok: false, why: NO_CHAMBER }
    const why = zoneError(ch)
    if (why) return { ok: false, why }
    if (!overworld()) return { ok: false, why: 'only in the overworld' }
    if (eng.isRunning()) return { ok: false, busy: true, why: 'the tree engine is busy' }
    return inScope(ch, async () => {
      if (!(await walkIn(ctx, ch))) return { ok: false, why: 'cannot walk to the chamber' }
      const r = await buildIn(ctx, ch)
      if (!quiet) {
        if (!r.ok) say(`I cannot build the birch farm in the chamber: ${r.why}`.slice(0, 230))
        else say(`Birch chamber: ${r.created ? 'laid out the farm, ' : ''}planted ${r.planted}, lit ${r.lit}.${r.needs.length ? ' Needs: ' + r.needs.join('; ') + '.' : ''}`.slice(0, 230))
      }
      return r
    })
  }

  // ---------- expand ----------
  async function expand(ctx, ch) {
    const o = F()
    if (ch.farms.length >= o.maxBlocks) return { expanded: false, why: `already ${ch.farms.length} blocks (max ${o.maxBlocks})` }
    const sums = ch.farms.map(f => L.summarize(f, get))
    if (sums.some(n => n.empty > 0)) return { expanded: false, why: 'empty spots in the farm first' }
    if ((ch.treesSinceExpand || 0) < o.expandAfterTrees) return { expanded: false, why: `${ch.treesSinceExpand || 0} of ${o.expandAfterTrees} trees harvested since the last block` }
    const pick = pickBlock(ch)
    if (!pick.ok) { ch.full = !!pick.full; save(); return { expanded: false, why: pick.why } }
    const probe = L.makeFarm({ x: pick.rect.x, y: pick.rect.y, z: pick.rect.z, cols: pick.rect.cols, rows: pick.rect.rows, species: ch.species, mode: 'underground' })
    const sp = L.surveyFarm(probe, get), lifts = sp.filter(s => s.ok && s.lift).length
    const dark = L.torchState(probe, get).filter(t => !t.has && t.floorOk).length
    const keep = o.reserveSaplings + sums.reduce((n, s) => n + s.trees, 0)
    if (have(sapName(ch)) < keep + sp.length) await eng.fetch(ctx, n => n === sapName(ch), keep + sp.length - have(sapName(ch)), `sapling:${ch.species}`)
    if (have('torch') < dark) await eng.fetch(ctx, n => n === 'torch', dark - have('torch'), 'torch')
    if (have('dirt') < lifts) await eng.fetch(ctx, n => n === 'dirt', lifts - have('dirt'), 'dirt')
    const spare = have(sapName(ch)) - o.reserveSaplings
    if (spare < Math.min(o.expandMinSaplings, sp.length)) return { expanded: false, why: `${Math.max(0, spare)} ${ch.species} sapling(s) above the reserve of ${o.reserveSaplings}` }
    if (have('torch') < dark) return { expanded: false, why: `${dark} torches for the new block (have ${have('torch')})` }
    if (have('dirt') < lifts) return { expanded: false, why: `${lifts} dirt for the new block (have ${have('dirt')})` }
    const f = addFarm(ch, pick.rect)
    const r = await stockAndPlant(ctx, ch, f, { keep: o.reserveSaplings })
    ch.treesSinceExpand = 0; ch.ledger.expansions++; save()
    return { expanded: true, farm: f.id, planted: r.planted, lit: r.lit }
  }

  // ---------- one production cycle ----------
  async function cycle(ctx, { manual = false } = {}) {
    const ch = S.chamber
    if (!ch) { if (manual) say(`I cannot work the chamber: ${NO_CHAMBER}.`); return { status: 'done' } }
    if (!overworld()) return { status: 'retry', afterMs: 600000 }
    const why = zoneError(ch)
    if (why) {
      if (manual) say(`I cannot work the chamber: ${why}.`)
      return { status: 'retry', afterMs: 600000, why }
    }
    if (eng.isRunning()) return { status: 'retry', afterMs: 30000 }
    const o = F()
    ch.lastCycle = now()
    if (!ch.cycle) ch.cycle = { at: now(), base: have(logName(ch)) }          // the logs I carried in are not production: only what the farm adds is deposited
    save()
    const res = { trees: 0, logs: 0, expanded: false, needs: [] }
    try {
      return await inScope(ch, async () => {
        if (!(await walkIn(ctx, ch))) { if (manual) say('I cannot get to the birch chamber.'); return { status: 'done' } }
        if (!ch.farms.length) {
          const b = await buildIn(ctx, ch)
          if (!b.ok) { say(`I cannot build the birch farm in the chamber: ${b.why}`.slice(0, 230)); return { status: 'done' } }
          res.needs.push(...b.needs)
        }
        // tend: replant and relight first, one sapling stays in the bag for every tree that is about to be felled
        for (const f of ch.farms) {
          ctx.checkpoint()
          await eng.collectDrops(ctx, centreVec(f), 14, 12)
          const r = await stockAndPlant(ctx, ch, f, { keep: o.reserveSaplings + L.summarize(f, get).trees })
          res.needs.push(...r.needs)
        }
        // harvest with the production engine (only trees on lattice spots of these blocks)
        const t0 = S.stats.trees
        let run
        try { run = await eng.run(ctx, { manual: false, count: o.maxTreesPerCycle }) } finally {
          res.trees = S.stats.trees - t0; res.logs += tally(ch)                       // also when the run was stopped: nothing it cut is lost from the count
          ch.ledger.trees += res.trees; ch.treesSinceExpand = (ch.treesSinceExpand || 0) + res.trees
          save()
        }
        if (run && run.status === 'retry') return run                                // danger: the engine paused; the next try goes on from here
        const ex = await expand(ctx, ch)
        res.expanded = ex.expanded
        if (!ex.expanded) ch.waiting = ex.why
        else { ch.waiting = null; say(`Birch chamber grew: a new lattice block (${ex.farm}), planted ${ex.planted}, lit ${ex.lit}.`.slice(0, 230)) }
        await eng.unload(ctx, { toFurnace: 0, toChest: 0, saplingsStored: 0, storageFull: false, furnaceFull: false })
        res.logs += tally(ch)
        if (have(logName(ch)) <= ch.cycle.base) ch.cycle = null                    // every net new log is in the chest: the next cycle starts a fresh count
        ch.ledger.cycles++
        ch.last = { at: now(), trees: res.trees, logs: res.logs, expanded: res.expanded, needs: [...new Set(res.needs)] }
        save()
        log(`CHAMBER cycle ${JSON.stringify(ch.last)} ledger ${JSON.stringify(ch.ledger)}`)
        if (manual && !res.trees && !res.expanded) say(line().slice(0, 230))
        return { status: 'done', ...res }
      })
    } catch (e) {
      if (e && e.name === 'AbortError') throw e
      if (e instanceof Danger) { log(`CHAMBER paused: ${e.why}`); return { status: 'retry', afterMs: 30000 } }
      log(`CHAMBER_ERROR ${e && e.stack || e}`)
      say(`Birch chamber stopped: ${e && (e.why || e.message)}`.slice(0, 200))
      return { status: 'done' }
    }
  }

  function due() {
    const ch = S.chamber
    return !!ch && overworld() && !eng.isRunning() && now() - (ch.lastCycle || 0) >= F().cycleMinutes * 60000
  }
  function status() {
    const ch = S.chamber
    if (!ch) return null
    const blocks = ch.farms.map(f => ({ id: f.id, ...L.summarize(f, get) }))
    const sum = (k) => blocks.reduce((n, b) => n + (b[k] || 0), 0)
    return { box: ch.box, storage: ch.storage, protect: ch.protect.length, blocks: blocks.length, spots: sum('spots'), saplings: sum('saplings'), trees: sum('trees'), empty: sum('empty'), torches: sum('torches'), torchSpots: sum('torchSpots'), ledger: ch.ledger, waiting: ch.waiting || null, full: !!ch.full, last: ch.last || null }
  }
  function line() {
    const s = status()
    if (!s) return `Birch chamber: ${NO_CHAMBER}.`
    const lg = s.ledger
    return `Birch chamber: ${s.blocks} block(s), ${s.saplings} saplings, ${s.trees} grown, ${s.empty} empty, ${s.torches}/${s.torchSpots} torches. Made ${lg.logsHarvested} logs (${lg.logsDeposited} in the chest) in ${lg.cycles} cycle(s), ${lg.expansions} expansion(s).${s.waiting ? ' Next block: ' + s.waiting + '.' : ''}`
  }

  return { mark, forget, scan, pickBlock, build, cycle, expand, due, status, line, defaults: F }
}
module.exports.DEFAULTS = DEFAULTS
