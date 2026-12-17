// Configures a mineflayer-pathfinder `Movements` instance for Walter's rules and for the things the stock planner gets wrong:
//   - never digs/places (canDig/placeholders off, re-asserted here in case someone replaces the Movements later)
//   - hazards: lava, fire, cactus, magma, campfires, ... are never walked through or stood on; being NEXT to them costs extra
//   - falls: at most `maxFall` blocks (3 = no fall damage), also into water; long ladder descents are fine (grabbing a ladder resets the fall)
//   - closed hand-operable doors/gates are planned as passable (the DoorTender opens them) but only along their axis
//   - a closed trapdoor right above the top of a ladder climb is planned as a hatch (descending through one is NOT planned:
//     in the physics engine a bot dropping into a hatch shaft bobs against the trapdoor panel instead of sliding down)
//   - farmland is not landed on: a drop or a parkour jump that ends on farmland costs `farmlandDropCost` extra, because in vanilla any landing with a fall
//     of more than half a block can turn it back into dirt (Walter 2026-11-11: "a bot lands on farmland and turns it back into regular dirt")
// configure() patches the instance in place and returns { restore(), index, ... } so tests (and stop()) can undo it.
const { Vec3 } = require('vec3')
const nbt = require('prismarine-nbt')
const B = require('./blocks')

const KEY = (x, y, z) => `${x},${y},${z}`
// Pack integer coordinates relative to an anchor into a 29-bit non-negative V8 SMI
// (dx,dz in [-512, 511], dy in [-256, 255]) to avoid HeapNumber and string allocations.
function packRel(x, y, z, ax, ay, az) {
  const rx = x - ax + 512
  const rz = z - az + 512
  const ry = y - ay + 256
  if ((rx | 0) === rx && (rx >>> 0) < 1024 &&
      (rz | 0) === rz && (rz >>> 0) < 1024 &&
      (ry | 0) === ry && (ry >>> 0) < 512) {
    return (rx << 19) | (rz << 9) | ry
  }
  return `${x},${y},${z}`
}

// A Map keyed like packRel() with a small direct-mapped front: 16,384 slots indexed by the low bits of x, z (5 each) and y (4),
// so the cells one expansion asks about sit next to each other instead of all over a 100k-entry hash table (the planner's
// hottest line was that Map lookup). The front is an exact mirror: every set/delete/clear goes through here, a slot holds
// a key only while the Map holds the same key with the same value, and string keys (outside the packed range) skip it.
// Small searches never build the front (it costs more to allocate than they would save): it appears once the Map holds
// FRONT_AFTER entries and starts empty, which is a valid mirror.
const FRONT_SLOTS = 1 << 14
const FRONT_AFTER = 2048
const frontSlot = k => (((k >>> 19) & 31) << 9) | (((k >>> 9) & 31) << 4) | (k & 15)
class ScopeCache {
  constructor(front = true, frontAfter = FRONT_AFTER) {
    this.map = new Map()
    this.frontAllowed = front
    this.frontAfter = frontAfter
    this.tags = null
    this.vals = null
    this.used = false
  }
  get size() { return this.map.size }
  get(k) {
    const tags = this.tags
    if (tags === null || typeof k !== 'number') return this.map.get(k)
    const s = frontSlot(k)
    if (tags[s] === k) return this.vals[s]
    const v = this.map.get(k)
    if (v !== undefined) { tags[s] = k; this.vals[s] = v; this.used = true }
    return v
  }
  set(k, v) {
    this.map.set(k, v)
    if (this.tags === null && this.frontAllowed && this.map.size >= this.frontAfter) {
      this.tags = new Int32Array(FRONT_SLOTS).fill(-1)
      this.vals = new Array(FRONT_SLOTS).fill(undefined)
    }
    if (this.tags !== null && typeof k === 'number') {
      const s = frontSlot(k)
      this.tags[s] = k; this.vals[s] = v; this.used = true
    }
    return this
  }
  delete(k) {
    if (this.tags !== null && typeof k === 'number') {
      const s = frontSlot(k)
      if (this.tags[s] === k) { this.tags[s] = -1; this.vals[s] = undefined }
    }
    return this.map.delete(k)
  }
  clear() {
    this.map.clear()
    if (this.used) { this.tags.fill(-1); this.vals.fill(undefined); this.used = false }
  }
}

const NEAR_OFFSETS = [
  [1, 0, 'orth'], [-1, 0, 'orth'], [0, 1, 'orth'], [0, -1, 'orth'],
  [1, 1, 'diag'], [1, -1, 'diag'], [-1, 1, 'diag'], [-1, -1, 'diag']
]
const CARDINAL_6 = [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
const COMPUTE_SCOPE = Symbol('navComputeScope')
// mv[NEIGHBOR_MEMO](scan, block, ...args): run scan(block, mv, ...args) once per block position for the rest of the A* search, for a
// scan that reads only the raw state (type, name, properties) of the block's six face neighbours through mv.getBlock. Invalidated
// with the flow checks (any update at the cell or a face neighbour). Used for reach.js's "does something hang on this block" test.
const NEIGHBOR_MEMO = Symbol('navNeighborMemo')
const pathfinderWrappers = new WeakMap()

function attachComputeHook(bot) {
  const pf = bot && bot.pathfinder
  if (!pf || typeof pf.getPathFromTo !== 'function') return () => {}
  let entry = pathfinderWrappers.get(pf)
  if (!entry) {
    const orig = pf.getPathFromTo
    const wrappedCompute = new WeakSet()
    const wrapped = function (movements, startPos, goal, options) {
      const scope = movements && movements[COMPUTE_SCOPE]
      if (!scope) return orig.call(this, movements, startPos, goal, options)
      const gen = orig.call(this, movements, startPos, goal, options)
      const search = scope.createSearch(startPos)
      return (function* () {
        let keepForPartial = false
        try {
          while (true) {
            keepForPartial = false
            const step = scope.runCompute(search, () => gen.next())
            if (step.done) return step.value
            const val = step.value
            const isPartial = val && val.result && val.result.status === 'partial'
            const ctx = val && val.astarContext
            if (isPartial && ctx && typeof ctx.compute === 'function' && !wrappedCompute.has(ctx)) {
              wrappedCompute.add(ctx)
              const origCompute = ctx.compute
              ctx.compute = function () {
                const s = this.movements && this.movements[COMPUTE_SCOPE]
                if (!s) return origCompute.call(this)
                const res = s.runCompute(search, () => origCompute.call(this))
                if (!res || res.status !== 'partial') s.releaseSearch(search)
                return res
              }
            }
            if (isPartial) keepForPartial = true
            else scope.releaseSearch(search)
            yield val
          }
        } finally {
          if (!keepForPartial) scope.releaseSearch(search)
          if (typeof gen.return === 'function') { try { gen.return() } catch { /* ignore */ } }
        }
      })()
    }
    entry = { orig, wrapped, count: 0 }
    pf.getPathFromTo = wrapped
    pathfinderWrappers.set(pf, entry)
  }
  entry.count++
  let released = false
  return () => {
    if (released) return
    released = true
    entry.count--
    if (entry.count === 0) {
      if (pf.getPathFromTo === entry.wrapped) pf.getPathFromTo = entry.orig
      pathfinderWrappers.delete(pf)
    }
  }
}

function configure(bot, mv, opts = {}) {
  const reg = bot.registry
  const maxFall = opts.maxFall ?? 3
  const farmlandDropCost = opts.farmlandDropCost ?? B.FARMLAND_LANDING_COST
  const idsOf = (names) => names.map(n => reg.blocksByName[n] && reg.blocksByName[n].id).filter(id => id !== undefined)
  const restore = []
  // patch(obj, 'name', (orig) => replacement): `orig` is whatever the instance had (the stock method, or an earlier override such as join.js's)
  const patch = (obj, name, make) => { const orig = obj[name]; obj[name] = make(orig); restore.push(() => { obj[name] = orig }) }
  const setProp = (obj, name, val) => { const orig = obj[name]; obj[name] = val; restore.push(() => { obj[name] = orig }) }

  // ---- rules that must hold whatever join.js did ----
  setProp(mv, 'canDig', false)
  setProp(mv, 'allow1by1towers', false)
  setProp(mv, 'allowParkour', opts.allowParkour ?? false)
  setProp(mv, 'scafoldingBlocks', [])
  setProp(mv, 'canOpenDoors', false)                 // doors are opened by the DoorTender, not by the library
  setProp(mv, 'maxDropDown', maxFall + 1)            // library counts floor-to-floor: 4 means a 3 block fall
  setProp(mv, 'infiniteLiquidDropdownDistance', false)
  setProp(mv, 'liquidCost', 25)                    // survival world: drowning is the top killer, wade only when there is no other way
  setProp(mv, 'blocksToAvoid', new Set([...mv.blocksToAvoid, ...idsOf(B.HARD_AVOID)]))
  for (const id of idsOf(B.CLIMBABLE)) if (!mv.climbables.has(id)) { mv.climbables.add(id); restore.push(() => mv.climbables.delete(id)) }

  const hardAvoid = new Set(idsOf(B.HARD_AVOID))
  const climbableIds = new Set(idsOf(B.CLIMBABLE))
  const ladderId = reg.blocksByName.ladder.id
  const doorLike = new Set(reg.blocksArray.filter(b => B.isHandOpenable(b.name)).map(b => b.id))
  const trapdoorIds = new Set(reg.blocksArray.filter(b => B.isTrapdoor(b.name)).map(b => b.id))
  const idName = (id) => reg.blocks[id] && reg.blocks[id].name

  // ---- doors index: where doors/gates are (refreshed by the nav core), used to keep door moves on the door's axis ----
  const doorCells = new Map()        // "x,y,z" -> axis ('x'|'z') for every hand-openable door/gate cell (both halves of doors)
  const doorCellsFast = new Map()    // SMI-keyed mirror for allocation-free doorOk checks
  let dax = 0, day = 0, daz = 0, doorAnchored = false
  const doorKey = (x, y, z) => {
    if (!doorAnchored) {
      if (Number.isInteger(x) && Number.isInteger(y) && Number.isInteger(z)) { dax = x; day = y; daz = z; doorAnchored = true }
      else return `${x},${y},${z}`
    }
    return packRel(x, y, z, dax, day, daz)
  }
  const index = {
    cells: doorCells,
    add(block) {
      if (!block || !B.isHandOpenable(block.name) || B.isTrapdoor(block.name)) return
      const axis = B.passAxis(block.getProperties ? block.getProperties() : {})
      const p = block.position
      doorCells.set(KEY(p.x, p.y, p.z), axis)
      doorCellsFast.set(doorKey(p.x, p.y, p.z), axis)
    },
    remove(pos) {
      doorCells.delete(KEY(pos.x, pos.y, pos.z))
      if (doorAnchored) doorCellsFast.delete(packRel(pos.x, pos.y, pos.z, dax, day, daz))
      if (!doorCellsFast.size) doorAnchored = false
    },
    rescan(radius = 32) {   // was 96: a 96-block findBlocks on every goal change froze the event loop ~1.2 s (lag module)
      doorCells.clear()
      doorCellsFast.clear()
      doorAnchored = false
      const ids = [...doorLike].filter(id => !trapdoorIds.has(id))
      let found = []
      try { found = bot.findBlocks({ matching: ids, maxDistance: radius, count: 600 }) } catch { /* not ready */ }
      for (const p of found) index.add(bot.blockAt(p))
      return doorCells.size
    }
  }

  const stats = { farmlandDropsPriced: 0 }

  // ---- hazard proximity costs (cached; invalidated locally on blockUpdate, cleared on chunk/respawn) ----
  let costCache = new Map()
  // Adjacent hazard checks overlap. Retain only names, never mutable Blocks,
  // entity costs, break permissions or penalties across searches.
  const names = new Map()
  let hax = 0, hay = 0, haz = 0, hazardAnchored = false
  const hazardKey = (x, y, z) => {
    if (!hazardAnchored) {
      if (Number.isInteger(x) && Number.isInteger(y) && Number.isInteger(z)) { hax = x; hay = y; haz = z; hazardAnchored = true }
      else return `${x},${y},${z}`
    }
    return packRel(x, y, z, hax, hay, haz)
  }
  let activeSearch = null
  let computeScope = null
  let expansion = null
  const activeBlockScope = () => (computeScope ? computeScope.search : expansion)

  function nameAt(x, y, z) {
    const k = hazardKey(x, y, z)
    const cached = names.get(k)
    if (cached !== undefined) return cached
    const bs = activeBlockScope()
    let b = bs && bs.blocks.get(packRel(x, y, z, bs.ax, bs.ay, bs.az))
    // Inside a search, read a missing cell through this instance's own block cache: the planner asks for most cells around a
    // node right after their hazard check, and a raw read here meant reading every such cell twice. Classification leaves the
    // name alone, and a cell that is not loaded gives null either way. Not when someone replaced getBlock after configure().
    if (!b && bs && mv.getBlock === cachedGetBlock) b = cachedGetBlock.call(mv, new Vec3(x, y, z), 0, 0, 0)
    const name = b ? (b.name ?? null) : (bot.blockAt(new Vec3(x, y, z))?.name ?? null)
    if (names.size >= 60000) names.clear()
    names.set(k, name)
    return name
  }
  // Everything a search scope derives from terrain: classified blocks, flow/falling-block break checks and landing scans.
  // They share one lifetime, so a landing result can never outlive the block reads it was computed from.
  function resetScope(s) {
    s.blocks.clear()
    if (s.safeBreak) s.safeBreak.clear()
    if (s.neighbors) s.neighbors.clear()
    s.landing.clear()
  }
  // weight() keeps a block's hazard cost on the Block object itself, tagged with this token. Every terrain change this instance
  // hears about (blockUpdate, chunk load/unload, respawn, clearCaches) replaces the token, so a tag is valid only while nothing
  // has changed since it was written; it is an object, not a counter, so two configured instances can never mistake each other's.
  let costToken = {}
  function clearCaches() {
    costToken = {}
    names.clear()
    costCache.clear()
    hazardAnchored = false
    if (expansion) resetScope(expansion)
    if (activeSearch) resetScope(activeSearch)
    if (computeScope && computeScope.search !== activeSearch) resetScope(computeScope.search)
  }
  function invalidateSearchAt(s, bx, by, bz) {
    s.blocks.delete(packRel(bx, by, bz, s.ax, s.ay, s.az))
    s.blocks.delete(packRel(bx, by + 1, bz, s.ax, s.ay, s.az))
    // A landing scan from start height y reads its column from y - 2 down to the floor, the cell above the floor, and (for an
    // open trapdoor) the cell below a cell it reads. Drop every scan in this column that starts at by - 2 or higher.
    if (s.landing.size) invalidateLandingColumn(s, bx, by, bz)
    if (s.safeBreak && s.safeBreak.size) {
      for (let i = 0; i < CARDINAL_6.length; i++) {
        const off = CARDINAL_6[i]
        s.safeBreak.delete(packRel(bx + off[0], by + off[1], bz + off[2], s.ax, s.ay, s.az))
      }
    }
    if (s.neighbors && s.neighbors.size) {
      for (let i = 0; i < CARDINAL_6.length; i++) {
        const off = CARDINAL_6[i]
        s.neighbors.delete(packRel(bx + off[0], by + off[1], bz + off[2], s.ax, s.ay, s.az))
      }
    }
  }
  function invalidateLandingColumn(s, bx, by, bz) {
    const rx = bx - s.ax + 512, rz = bz - s.az + 512
    if ((rx | 0) !== rx || (rx >>> 0) >= 1024 || (rz | 0) !== rz || (rz >>> 0) >= 1024) return   // never cached (out of range)
    const base = (rx << 19) | (rz << 9)
    const fromY = by - 2 - s.ay + 256
    if (fromY !== fromY) { s.landing.clear(); return }       // NaN: be conservative
    for (let ry = Math.max(0, Math.floor(fromY)); ry < 512; ry++) s.landing.delete(base | ry)
  }
  function invalidateAt(pos) {
    costToken = {}
    const bx = pos.x, by = pos.y, bz = pos.z
    if (hazardAnchored) {
      names.delete(packRel(bx, by, bz, hax, hay, haz))
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
          costCache.delete(packRel(bx + dx, by, bz + dz, hax, hay, haz))
          costCache.delete(packRel(bx + dx, by - 1, bz + dz, hax, hay, haz))
        }
      }
      costCache.delete(packRel(bx, by + 1, bz, hax, hay, haz))
    }
    if (expansion) invalidateSearchAt(expansion, bx, by, bz)
    if (activeSearch) invalidateSearchAt(activeSearch, bx, by, bz)
    if (computeScope && computeScope.search !== activeSearch) invalidateSearchAt(computeScope.search, bx, by, bz)
  }
  function nearCost(x, y, z) {
    const k = hazardKey(x, y, z)
    let c = costCache.get(k)
    if (c !== undefined) return c
    c = 0
    for (let dy = 0; dy <= 1; dy++) {
      for (let i = 0; i < NEAR_OFFSETS.length; i++) {
        const off = NEAR_OFFSETS[i]
        const n = nameAt(x + off[0], y + dy, z + off[1])
        const w = n && B.NEAR_COST[n]
        if (w) c += w[off[2]]
      }
    }
    const here = nameAt(x, y - 1, z)                // what we would stand on
    if (here && B.FLOOR_COST[here]) c += B.FLOOR_COST[here]
    const feet = nameAt(x, y, z)
    if (feet && B.STEP_COST[feet]) c += B.STEP_COST[feet]
    if (here && B.STEP_COST[here]) c += Math.min(B.STEP_COST[here], 6)
    c = Math.min(c, 40)
    if (costCache.size > 60000) costCache = new Map()
    costCache.set(k, c)
    return c
  }
  const onBlockUpdate = (oldB, newB) => {
    const p1 = oldB && oldB.position
    const p2 = newB && newB.position
    if (!p1 && !p2) clearCaches()
    else {
      if (p1) invalidateAt(p1)
      if (p2 && (!p1 || p1.x !== p2.x || p1.y !== p2.y || p1.z !== p2.z)) invalidateAt(p2)
    }
    try {
      if (oldB && B.isHandOpenable(oldB.name)) index.remove(oldB.position)
      if (newB && B.isHandOpenable(newB.name)) index.add(newB)
    } catch { /* ignore */ }
  }
  bot.on('blockUpdate', onBlockUpdate)
  restore.push(() => bot.removeListener('blockUpdate', onBlockUpdate))
  for (const event of ['chunkColumnLoad', 'chunkColumnUnload', 'respawn']) {
    bot.on(event, clearCaches)
    restore.push(() => bot.removeListener(event, clearCaches))
  }
  // Called for nearly every block a move touches (the planner's most frequent exclusion), most of them blocks it has priced before.
  const weight = (block) => {
    const p = block && block.position
    if (!p) return 0
    if (block._navCostToken === costToken) return block._navCost
    const c = nearCost(p.x, p.y, p.z)
    block._navCost = c
    block._navCostToken = costToken
    return c
  }
  for (const fn of [weight, opts.penalty].filter(Boolean)) {
    mv.exclusionAreasStep.push(fn)
    restore.push(() => { const i = mv.exclusionAreasStep.lastIndexOf(fn); if (i >= 0) mv.exclusionAreasStep.splice(i, 1) })
  }

  // ---- entity intersection fast path ----
  let hasEntities = Object.keys(mv.entityIntersections || {}).length > 0
  let lastEntityMap = mv.entityIntersections
  patch(mv, 'clearCollisionIndex', (orig) => function () {
    const r = orig.call(mv)
    hasEntities = false
    lastEntityMap = mv.entityIntersections
    return r
  })
  patch(mv, 'updateCollisionIndex', (orig) => function () {
    const r = orig.call(mv)
    lastEntityMap = mv.entityIntersections
    hasEntities = false
    for (const _ in lastEntityMap) { hasEntities = true; break }
    return r
  })
  patch(mv, 'getNumEntitiesAt', (orig) => function (pos, dx, dy, dz) {
    if (mv.allowEntityDetection === false || !pos) return 0
    if (mv.entityIntersections !== lastEntityMap) {
      lastEntityMap = mv.entityIntersections
      hasEntities = false
      for (const _ in lastEntityMap) { hasEntities = true; break }
    }
    if (!hasEntities) return 0
    return orig.call(mv, pos, dx, dy, dz)
  })

  // ---- search-scoped classified block cache & per-burst tool digTime cache ----
  mv[COMPUTE_SCOPE] = {
    createSearch(startPos) {
      const p = startPos || (bot.entity && bot.entity.position) || { x: 0, y: 0, z: 0 }
      const search = {
        blocks: new ScopeCache(),
        safeBreak: new Map(),
        neighbors: new Map(),
        landing: new Map(),
        ax: Math.floor(p.x) || 0,
        ay: Math.floor(p.y) || 0,
        az: Math.floor(p.z) || 0
      }
      if (activeSearch && activeSearch !== search) resetScope(activeSearch)
      activeSearch = search
      return search
    },
    runCompute(search, fn) {
      const prev = computeScope
      if (activeSearch !== search) {
        // Only the active search receives every terrain update. A paused
        // generator may have missed changes while a different one ran.
        resetScope(search)
        activeSearch = search
      }
      computeScope = {
        search,
        labor: new Map(),
        digCost: mv.digCost
      }
      try { return fn() } finally { computeScope = prev }
    },
    releaseSearch(search) {
      if (search) resetScope(search)
      if (activeSearch === search) activeSearch = null
    }
  }
  restore.push(() => {
    if (activeSearch) { resetScope(activeSearch); activeSearch = null }
    delete mv[COMPUTE_SCOPE]
  })
  restore.push(attachComputeHook(bot))

  // ---- block classification ----
  let hatchUp = false
  patch(mv, 'getBlock', (orig) => function (pos, dx, dy, dz) {
    // Share classified blocks within an active A* search (or a standalone
    // getNeighbors() call). Only a trapdoor at (0,+2,0) during getMoveUp
    // changes meaning under hatchUp.
    const bs = activeBlockScope()
    if (!bs || !pos) return classify(orig, pos, dx, dy, dz)
    const x = pos.x + dx, y = pos.y + dy, z = pos.z + dz
    const rx = x - bs.ax + 512
    const rz = z - bs.az + 512
    const ry = y - bs.ay + 256
    let k
    if ((rx | 0) === rx && (rx >>> 0) < 1024 &&
        (rz | 0) === rz && (rz >>> 0) < 1024 &&
        (ry | 0) === ry && (ry >>> 0) < 512) {
      k = (rx << 19) | (rz << 9) | ry
    } else if (Number.isInteger(x) && Number.isInteger(y) && Number.isInteger(z)) {
      k = `${x},${y},${z}`
    } else {
      return classify(orig, pos, dx, dy, dz)
    }
    const isHatchCheck = hatchUp && dx === 0 && dz === 0 && dy === 2
    const blocks = bs.blocks
    const cached = blocks.get(k)
    if (cached !== undefined) {                 // only Blocks are stored; no need to touch the object here
      if (!isHatchCheck || !trapdoorIds.has(cached.type)) return cached
      return classify(orig, pos, dx, dy, dz)
    }
    const b = classify(orig, pos, dx, dy, dz)
    if (b?.position) {
      b._baseHeight = b.height
      if (!isHatchCheck || !trapdoorIds.has(b.type)) {
        if (blocks.size >= 120000) { blocks.clear(); bs.landing.clear() }
        blocks.set(k, b)
      }
    }
    return b
  })
  const cachedGetBlock = mv.getBlock
  // Stock getMoveJumpUp mutates blockC.height += 1 when placing a scaffold block;
  // restore the cached height immediately so later moves/nodes never see a shifted height.
  patch(mv, 'getMoveJumpUp', (orig) => function (node, dir, neighbors) {
    try { return orig.call(mv, node, dir, neighbors) } finally {
      const bs = activeBlockScope()
      if (bs) {
        const c = bs.blocks.get(packRel(node.x + dir.x, node.y, node.z + dir.z, bs.ax, bs.ay, bs.az))
        if (c && c._baseHeight !== undefined) c.height = c._baseHeight
      }
    }
  })

  // ---- per-search memo for neighbour scans (see NEIGHBOR_MEMO) ----
  let memoScan = null
  mv[NEIGHBOR_MEMO] = function (scan, block, ...args) {
    const p = block && block.position
    // Only inside an A* burst, only with this instance's own block cache underneath, and only for the first scan function
    // registered (one memo table, one meaning). Anything else computes fresh.
    if (!computeScope || !p || hatchUp || mv.getBlock !== cachedGetBlock) return scan(block, mv, ...args)
    if (memoScan === null) memoScan = scan
    else if (memoScan !== scan) return scan(block, mv, ...args)
    const s = computeScope.search
    const k = packRel(p.x, p.y, p.z, s.ax, s.ay, s.az)
    let v = s.neighbors.get(k)
    if (v === undefined) {
      v = scan(block, mv, ...args)
      if (s.neighbors.size >= 120000) s.neighbors.clear()
      s.neighbors.set(k, v)
    }
    return v
  }
  restore.push(() => { delete mv[NEIGHBOR_MEMO] })

  // ---- dig planning fast paths (safeToBreak & safeOrBreak) ----
  patch(mv, 'safeToBreak', (orig) => function (block) {
    if (!mv.canDig) return false
    if (!block || !block.type || mv.blocksCantBreak.has(block.type)) return false
    if (!computeScope || !block.position) return orig.call(mv, block)
    if (mv.dontMineUnderFallingBlock && mv.getNumEntitiesAt(block.position, 0, 1, 0) > 0) return false
    const p = block.position
    const s = computeScope.search
    const k = packRel(p.x, p.y, p.z, s.ax, s.ay, s.az)
    let staticOk = s.safeBreak.get(k)
    if (staticOk === undefined) {
      let ok = true
      if (mv.dontCreateFlow) {
        if (mv.getBlock(p, 0, 1, 0).liquid ||
            mv.getBlock(p, -1, 0, 0).liquid ||
            mv.getBlock(p, 1, 0, 0).liquid ||
            mv.getBlock(p, 0, 0, -1).liquid ||
            mv.getBlock(p, 0, 0, 1).liquid) ok = false
      }
      if (ok && mv.dontMineUnderFallingBlock && mv.getBlock(p, 0, 1, 0).canFall) ok = false
      if (s.safeBreak.size >= 120000) s.safeBreak.clear()
      staticOk = ok
      s.safeBreak.set(k, staticOk)
    }
    // Only flow and falling-block checks are terrain facts. The autopilot
    // can change protection without emitting a block update.
    return staticOk && mv.exclusionBreak(block) < 100
  })
  patch(mv, 'safeOrBreak', (orig) => function (block, toBreak) {
    if (!computeScope) return orig.call(mv, block, toBreak)
    let cost = 0
    cost += mv.exclusionStep(block)
    cost += mv.getNumEntitiesAt(block.position, 0, 0, 0) * mv.entityCost
    if (block.safe) return cost
    if (!mv.safeToBreak(block)) return 100
    toBreak.push(block.position)
    if (block.physical) cost += mv.getNumEntitiesAt(block.position, 0, 1, 0) * mv.entityCost
    if (computeScope.digCost !== mv.digCost) {
      computeScope.labor.clear()
      computeScope.digCost = mv.digCost
    }
    let laborCost = computeScope.labor.get(block.type)
    if (laborCost === undefined) {
      const tool = mv.bot.pathfinder.bestHarvestTool(block)
      const enchants = (tool && tool.nbt) ? nbt.simplify(tool.nbt).Enchantments : []
      const effects = mv.bot.entity.effects
      const digTime = block.digTime(tool ? tool.type : null, false, false, false, enchants, effects)
      laborCost = (1 + 3 * digTime / 1000) * mv.digCost
      computeScope.labor.set(block.type, laborCost)
    }
    cost += laborCost
    return cost
  })

  function classify(orig, pos, dx, dy, dz) {
    const b = orig.call(mv, pos, dx, dy, dz)
    if (!b || b.type === undefined) return b
    if (hardAvoid.has(b.type)) { b.physical = false; b.safe = false; return b }
    if (doorLike.has(b.type)) {
      if (trapdoorIds.has(b.type)) {
        const pr = b.getProperties ? b.getProperties() : {}
        const open = pr.open === true
        const below = hatchUp && dx === 0 && dz === 0 && dy === 2      // closed hatch right above a ladder climb
        if (open) {
          // an open trapdoor is a hole (or a ladder extension), never a floor; ladder-aligned ones are climbable like the physics says
          b.physical = false; b.safe = true
          const under = bot.blockAt(new Vec3(b.position.x, b.position.y - 1, b.position.z))
          if (under && under.type === ladderId && under.getProperties().facing === pr.facing) b.climbable = true
        } else if (below) { b.physical = false; b.safe = true }
      } else { b.physical = false; b.safe = true }                       // door or gate: opened on arrival, closed behind
      return b
    }
    return b
  }

  // Moves through a door/gate cell only along the door's axis (a leaf swings across the other one); never diagonally past one.
  function doorCellBlocked(x, y, z, dx, dz, diag) {
    const a0 = doorCellsFast.get(packRel(x, y, z, dax, day, daz))
    if (a0 && (diag || (dx === 0 && dz === 0) || (a0 === 'x' && dz !== 0) || (a0 === 'z' && dx !== 0))) return true
    const a1 = doorCellsFast.get(packRel(x, y + 1, z, dax, day, daz))
    if (a1 && (diag || (dx === 0 && dz === 0) || (a1 === 'x' && dz !== 0) || (a1 === 'z' && dx !== 0))) return true
    return false
  }
  function doorOk(node, n) {
    const dx = n.x - node.x, dz = n.z - node.z
    const diag = dx !== 0 && dz !== 0
    if (doorCellBlocked(node.x, node.y, node.z, dx, dz, diag)) return false
    if (doorCellBlocked(n.x, n.y, n.z, dx, dz, diag)) return false
    if (diag) {
      if (doorCellBlocked(n.x, node.y, node.z, dx, dz, true)) return false
      if (doorCellBlocked(node.x, node.y, n.z, dx, dz, true)) return false
    }
    return true
  }
  // No climbing out of the top of a ladder into thin air: the library lets a path rise from a climbable cell into the empty cell above it and carry on from
  // there, but in the physics nothing holds the bot in that cell (the rung ends below it, and the 0.4 block of momentum does not reach a ledge). That
  // phantom move is what sent the bot up a ladder that stopped one short of the ledge, off its end, down, and up again ("ladder bobbing").
  const blockAtCached = (x, y, z) => {
    const bs = activeBlockScope()
    const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z)
    if (bs) {
      const cached = bs.blocks.get(packRel(fx, fy, fz, bs.ax, bs.ay, bs.az))
      if (cached) return cached
    }
    return bot.blockAt(new Vec3(fx, fy, fz))
  }
  const climbAt = (x, y, z) => {
    const bs = activeBlockScope()
    const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z)
    if (bs) {
      const cached = bs.blocks.get(packRel(fx, fy, fz, bs.ax, bs.ay, bs.az))
      if (cached) return climbableIds.has(cached.type)
    }
    const b = bot.blockAt(new Vec3(fx, fy, fz))
    return !!b && (climbableIds.has(b.type) || !!b.climbable)
  }
  const noAirRise = (node, n) => {
    if (n.x !== node.x || n.z !== node.z || n.y !== node.y + 1) return true
    if (!climbAt(node.x, node.y, node.z) || climbAt(n.x, n.y, n.z)) return true
    const b = blockAtCached(n.x, n.y, n.z)
    return !b || b.liquid || (b.name || '').includes('water') || trapdoorIds.has(b.type)   // swimming up out of water, or up through a hatch above the ladder, is not this
  }
  // A move that ends on farmland through the air (a drop, or a parkour jump over a gap) lands with a fall of 1 or more blocks. That is not forbidden, since a
  // farm with only one way in must still be enterable, but it costs more than a long detour, so the planner walks onto farmland from level ground instead.
  const farmlandId = reg.blocksByName.farmland && reg.blocksByName.farmland.id
  const landsHardOnFarmland = (node, n) => {
    if (farmlandId === undefined) return false
    if (!(n.y < node.y || Math.max(Math.abs(n.x - node.x), Math.abs(n.z - node.z)) >= 2)) return false
    const f = blockAtCached(n.x, n.y - 1, n.z)
    return !!f && f.type === farmlandId
  }
  patch(mv, 'getNeighbors', (orig) => function (node) {
    const previous = expansion
    if (!computeScope) expansion = { blocks: new ScopeCache(false), landing: new Map(), ax: Math.floor(node.x) || 0, ay: Math.floor(node.y) || 0, az: Math.floor(node.z) || 0 }
    try {
      const all = orig.call(mv, node)
      const out = all.filter(n => noAirRise(node, n) && (!doorCellsFast.size || doorOk(node, n)))
      if (farmlandDropCost > 0) for (const n of out) if (landsHardOnFarmland(node, n)) { n.cost += farmlandDropCost; stats.farmlandDropsPriced++ }
      return out
    } finally {
      expansion = previous
    }
  })

  // Hatch contexts for the two vertical moves.
  patch(mv, 'getMoveUp', (orig) => function (node, neighbors) { hatchUp = true; try { return orig.call(mv, node, neighbors) } finally { hatchUp = false } })

  // Falls: count only the free-fall part, a ladder/vine you pass through resets it; the limit also applies to water.
  function scanLanding(node, dir) {
    let startY = node.y
    let blockLand = mv.getBlock(node, dir.x, -2, dir.z)
    while (blockLand.position && blockLand.position.y > bot.game.minY) {
      if (blockLand.climbable) startY = blockLand.position.y
      if (blockLand.liquid && blockLand.safe) return (startY - blockLand.position.y - 1 <= maxFall) ? blockLand : null
      if (blockLand.physical) return (startY - blockLand.position.y - 1 <= maxFall) ? mv.getBlock(blockLand.position, 0, 1, 0) : null
      if (!blockLand.safe) return null
      blockLand = mv.getBlock(blockLand.position, 0, -1, 0)
    }
    return null
  }
  // A drop scans its column block by block (over a void, down to the bottom of the world), and four drop moves plus the move down
  // of every node scan columns its neighbours scan again. Within a search scope the scan is a function of the same classified
  // blocks the scope already caches, so it is cached with them: same lifetime, same invalidation (column-wise on blockUpdate,
  // fully on chunk load/unload, respawn, clearCaches, a scope switch or a block-cache overflow). Bypassed when anything else could
  // change the answer: the hatch context, a getBlock replaced on the instance after configure(), a new world floor (minY), or
  // coordinates the packed key cannot hold.
  let landingMinY = bot.game && bot.game.minY
  patch(mv, 'getLandingBlock', () => function (node, dir) {
    const bs = activeBlockScope()
    if (!bs || hatchUp || mv.getBlock !== cachedGetBlock || !node || !dir) return scanLanding(node, dir)
    const minY = bot.game.minY
    if (minY !== landingMinY) { landingMinY = minY; bs.landing.clear() }
    const x = node.x + dir.x, y = node.y, z = node.z + dir.z
    const rx = x - bs.ax + 512, rz = z - bs.az + 512, ry = y - bs.ay + 256
    if (!((rx | 0) === rx && (rx >>> 0) < 1024 && (rz | 0) === rz && (rz >>> 0) < 1024 && (ry | 0) === ry && (ry >>> 0) < 512)) return scanLanding(node, dir)
    const k = (rx << 19) | (rz << 9) | ry
    let land = bs.landing.get(k)
    if (land !== undefined) return land
    land = scanLanding(node, dir)
    if (bs.landing.size >= 60000) bs.landing.clear()
    bs.landing.set(k, land)
    return land
  })

  return {
    index, nearCost, doorCells, stats,
    clearCaches,
    restore() { while (restore.length) { try { restore.pop()() } catch { /* ignore */ } } }
  }
}

module.exports = { configure, NEIGHBOR_MEMO, ScopeCache }
