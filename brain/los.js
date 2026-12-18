// Line of sight (Walter's "survival-legit" rule): before a container open, block interaction, attack or shot there must be a
// clear ray from the bot's eye to the target, as if the crosshair could point at it. Shared by every module through
// api.canSee / api.ensureLineOfSight (brain/index.js); join.js has its own guard around bot.attack.
const { Vec3 } = require('vec3')

const EYE = 1.62
const FACE_OFFSETS = [
  [0, 0, 0],
  [0.45, 0, 0], [-0.45, 0, 0],
  [0, 0.45, 0], [0, -0.45, 0],
  [0, 0, 0.45], [0, 0, -0.45]
]

let stock
try {
  const proto = require('prismarine-world/src/worldsync').prototype
  stock = { proto, raycast: proto.raycast, getBlock: proto.getBlock, getBlockStateId: proto.getBlockStateId, getColumnAt: proto.getColumnAt }
} catch {}

const fastRayViews = new WeakMap()
const stockBlockAtCache = new WeakMap()
const STOCK_BLOCK_AT = /^\s*(?:function\s+blockAt\s*\([^)]*\)\s*\{\s*const\s+block\s*=\s*bot\.world\.getBlock\s*\(|(?:\(\s*\w+\s*\)|\w+)\s*=>\s*(?:bot\.)?world\.getBlock\s*\(\s*\w+\s*\)\s*$)/

function isStockWorld(bot) {
  const world = bot && bot.world
  return !!(stock && world && bot.version === '1.21.6' &&
    Object.getPrototypeOf(world) === stock.proto &&
    world.raycast === stock.raycast &&
    world.getBlock === stock.getBlock &&
    stock.getBlockStateId && world.getBlockStateId === stock.getBlockStateId &&
    stock.getColumnAt && world.getColumnAt === stock.getColumnAt &&
    bot.registry?.blocksByStateId?.[0]?.name === 'air')
}

function isStockBlockAt(bot) {
  const fn = bot && bot.blockAt
  if (typeof fn !== 'function') return false
  let ok = stockBlockAtCache.get(fn)
  if (ok === undefined) {
    try { ok = STOCK_BLOCK_AT.test(Function.prototype.toString.call(fn)) } catch { ok = false }
    stockBlockAtCache.set(fn, ok)
  }
  return ok
}

// ---- fast stock raycast ----
// An exact copy of prismarine-world 3.x WorldSync.raycast + RaycastIterator (same floating point operations in the same order),
// stepping voxels with the chunk column cached for the length of ONE synchronous ray. It never keeps a column, a state id or a
// Block between calls (no stale world, #629). What it does keep, per world object, is what a state id MEANS: the collision
// shapes of that state (read once from a real world.getBlock) and, for matchers marked as state-pure, the matcher's verdict.
// Those never change for a given world. Air (state 0) and unloaded columns are skipped like the earlier air-skipping view did;
// every other voxel runs the stock AABB slab test on its real shapes, so slabs, stairs, fences, chests, doors, carpets... hit
// and miss exactly where stock does. Only the one winning block is built, with world.getBlock, as stock returns it.
const BLOCK_FACE_UNKNOWN = -999
const stateMatchers = new WeakSet()
const worldMeta = new WeakMap()   // world -> { shapes: [...], matchers: Map(matcher -> Int8Array) }: per-state facts only, never world contents
const scratch = new Vec3(0, 0, 0)
let hitT = 0, hitFace = BLOCK_FACE_UNKNOWN, hitX = 0, hitY = 0, hitZ = 0, hitFirst = false, hitSid = 0

// Mark a matcher whose answer depends only on the block's state (name, boundingBox, shapes...), never on position, light, biome,
// block entity or the iterator. The fast raycast may then cache its verdict per state id.
function stateMatcher(fn) { if (typeof fn === 'function') stateMatchers.add(fn); return fn }

function isStockWorldObject(world) {
  return !!(stock && world && Object.getPrototypeOf(world) === stock.proto &&
    world.raycast === stock.raycast && world.getBlock === stock.getBlock &&
    stock.getBlockStateId && world.getBlockStateId === stock.getBlockStateId &&
    stock.getColumnAt && world.getColumnAt === stock.getColumnAt)
}

// Per-state tables are dense (a sparse [] indexed by state id falls into slow dictionary mode): shapes in a packed array
// (undefined = not read yet), matcher verdicts in an Int8Array (-1 = not asked yet). They grow on demand up to MAX_STATES.
const MAX_STATES = 1 << 20
function metaOf(world) {
  let m = worldMeta.get(world)
  if (!m) { m = { shapes: new Array(32768).fill(undefined), matchers: new Map() }; worldMeta.set(world, m) }
  return m
}
const cacheable = (sid) => typeof sid === 'number' && sid >= 0 && sid < MAX_STATES && (sid | 0) === sid
function growShapes(meta, sid) {
  const a = meta.shapes
  if (sid < a.length) return a
  let n = a.length; while (n <= sid) n *= 2
  for (let i = a.length; i < n; i++) a.push(undefined)
  return a
}
function verdictTable(meta, matcher, sid) {
  let t = meta.matchers.get(matcher)
  if (!t || (sid >= 0 && sid >= t.length)) {
    let n = t ? t.length : 32768; while (sid >= n) n *= 2
    const nt = new Int8Array(n).fill(-1)
    if (t) nt.set(t)
    meta.matchers.set(matcher, nt)
    t = nt
  }
  return t
}

// RaycastIterator.intersect with the offset already subtracted (p = from - offset). Sets hitT/hitFace; false when no shape is hit.
function intersectShapes(shapes, px, py, pz, invX, invY, invZ, stepX, stepY, stepZ) {
  let t = Number.MAX_VALUE
  let f = BLOCK_FACE_UNKNOWN
  for (const shape of shapes) {
    let tmin = (shape[invX > 0 ? 0 : 3] - px) * invX
    let tmax = (shape[invX > 0 ? 3 : 0] - px) * invX
    const tymin = (shape[invY > 0 ? 1 : 4] - py) * invY
    const tymax = (shape[invY > 0 ? 4 : 1] - py) * invY
    let face = stepX > 0 ? 4 : 5                       // WEST : EAST
    if ((tmin > tymax) || (tymin > tmax)) continue
    if (tymin > tmin) { tmin = tymin; face = stepY > 0 ? 0 : 1 }   // BOTTOM : TOP
    if (tymax < tmax) tmax = tymax
    const tzmin = (shape[invZ > 0 ? 2 : 5] - pz) * invZ
    const tzmax = (shape[invZ > 0 ? 5 : 2] - pz) * invZ
    if ((tmin > tzmax) || (tzmin > tmax)) continue
    if (tzmin > tmin) { tmin = tzmin; face = stepZ > 0 ? 2 : 3 }   // NORTH : SOUTH
    if (tzmax < tmax) tmax = tzmax
    if (tmin < t) { t = tmin; f = face }
  }
  if (t === Number.MAX_VALUE) return false
  hitT = t; hitFace = f
  return true
}

// Chunk column lookups for ONE synchronous pass of several rays (the 7 rays of blockVisibleFrom, one observer sample). The
// world's column map is keyed by strings, which made the lookup the top cost once air was cheap. Only code that does not load,
// unload or replace columns between its rays may share one, and nobody keeps one past the pass: a reloaded column is a new object.
class ColumnMemo {
  constructor(world) { this.world = world; this.map = new Map() }
  at(cx, cz, x, y, z) {
    if (!(cz >= -2097152 && cz < 2097152)) { scratch.x = x; scratch.y = y; scratch.z = z; return this.world.getColumnAt(scratch) || null }
    const k = cx * 4194304 + cz
    let col = this.map.get(k)
    if (col === undefined) { scratch.x = x; scratch.y = y; scratch.z = z; col = this.world.getColumnAt(scratch) || null; this.map.set(k, col) }
    return col
  }
}
// A memo for one synchronous pass over a fast view, or null when the view is not the fast stock one.
function columnMemo(view) { return view instanceof FastRayView ? new ColumnMemo(view.world) : null }

// Walk the ray. Returns true on a hit (hitX/Y/Z = the voxel, hitFirst = it is the start voxel, hitT/hitFace when no matcher),
// false when the ray ends. `matcher` must be null or a state matcher. Throws exactly where stock would (e.g. a state with no shapes).
function castCore(world, from, direction, range, matcher, memo) {
  const fx = from.x, fy = from.y, fz = from.z, dx = direction.x, dy = direction.y, dz = direction.z
  const MAX = Number.MAX_VALUE
  let bx = Math.floor(fx), by = Math.floor(fy), bz = Math.floor(fz)
  const invX = (dx === 0) ? MAX : 1 / dx, invY = (dy === 0) ? MAX : 1 / dy, invZ = (dz === 0) ? MAX : 1 / dz
  const stepX = Math.sign(dx), stepY = Math.sign(dy), stepZ = Math.sign(dz)
  const tdX = (dx === 0) ? MAX : Math.abs(1 / dx), tdY = (dy === 0) ? MAX : Math.abs(1 / dy), tdZ = (dz === 0) ? MAX : Math.abs(1 / dz)
  let tmX = (dx === 0) ? MAX : Math.abs((bx + (dx > 0 ? 1 : 0) - fx) / dx)
  let tmY = (dy === 0) ? MAX : Math.abs((by + (dy > 0 ? 1 : 0) - fy) / dy)
  let tmZ = (dz === 0) ? MAX : Math.abs((bz + (dz > 0 ? 1 : 0) - fz) / dz)
  const meta = metaOf(world)
  let shapesBy = meta.shapes
  let verdicts = matcher ? verdictTable(meta, matcher, -1) : null
  let first = true, ccx = NaN, ccz = NaN, col = null
  if (memo && memo.world !== world) memo = null
  for (;;) {
    const cx = Math.floor(bx / 16), cz = Math.floor(bz / 16)
    if (cx !== ccx || cz !== ccz) {
      ccx = cx; ccz = cz
      if (memo) col = first ? memo.at(cx, cz, fx, fy, fz) : memo.at(cx, cz, bx, by, bz)
      else {
        if (first) { scratch.x = fx; scratch.y = fy; scratch.z = fz } else { scratch.x = bx; scratch.y = by; scratch.z = bz }
        col = world.getColumnAt(scratch) || null
      }
    }
    if (col) {
      scratch.x = bx & 15; scratch.y = by; scratch.z = bz & 15
      const sid = col.getBlockStateId(scratch)
      if (sid !== 0) {
        const ok = cacheable(sid)
        if (matcher) {
          let v = -1
          if (ok) { if (sid >= verdicts.length) verdicts = verdictTable(meta, matcher, sid); v = verdicts[sid] }
          if (v === -1) {
            const block = world.getBlock(first ? new Vec3(fx, fy, fz) : new Vec3(bx, by, bz))
            v = block && matcher(block, null) ? 1 : 0
            if (ok) verdicts[sid] = v
          }
          if (v === 1) { hitX = bx; hitY = by; hitZ = bz; hitFirst = first; hitSid = sid; return true }
        } else {
          let shapes
          if (ok) { if (sid >= shapesBy.length) shapesBy = growShapes(meta, sid); shapes = shapesBy[sid] }
          if (shapes === undefined) {
            const block = world.getBlock(first ? new Vec3(fx, fy, fz) : new Vec3(bx, by, bz))
            shapes = block ? block.shapes : null
            if (ok && Array.isArray(shapes)) shapesBy[sid] = shapes
          }
          if (shapes !== null) {
            // stock: iter.intersect(block.shapes, position), position = from on the start voxel, the voxel corner afterwards
            const hit = first ? intersectShapes(shapes, fx - fx, fy - fy, fz - fz, invX, invY, invZ, stepX, stepY, stepZ)
              : intersectShapes(shapes, fx - bx, fy - by, fz - bz, invX, invY, invZ, stepX, stepY, stepZ)
            if (hit) { hitX = bx; hitY = by; hitZ = bz; hitFirst = first; hitSid = sid; return true }
          }
        }
      }
    }
    first = false
    if (Math.min(Math.min(tmX, tmY), tmZ) > range) return false
    if (tmX < tmY) {
      if (tmX < tmZ) { bx += stepX; tmX += tdX } else { bz += stepZ; tmZ += tdZ }
    } else {
      if (tmY < tmZ) { by += stepY; tmY += tdY } else { bz += stepZ; tmZ += tdZ }
    }
  }
}

// Same inputs stock accepts without surprises: Vec3-like from/direction (stock calls minus/scaled on them) and finite numbers.
// Anything else goes to stock itself.
const finiteRay = (from, d, range) => !!(from && d && typeof from.minus === 'function' && typeof d.scaled === 'function' && Number.isFinite(from.x) && Number.isFinite(from.y) && Number.isFinite(from.z) &&
  Number.isFinite(d.x) && Number.isFinite(d.y) && Number.isFinite(d.z) && typeof range === 'number' && !Number.isNaN(range))

// The full stock result for a hit found by castCore: the Block world.getBlock builds, with face/intersect when there was no matcher.
function hitBlock(world, from, direction, matcher) {
  const block = world.getBlock(hitFirst ? new Vec3(from.x, from.y, from.z) : new Vec3(hitX, hitY, hitZ))
  if (!matcher && block) {
    block.face = hitFace
    block.intersect = new Vec3(from.x + direction.x * hitT, from.y + direction.y * hitT, from.z + direction.z * hitT)
  }
  return block
}

// Stock Prismarine 1.21.6 WorldSync view. raycast() runs the column-cached exact copy above while the world is still stock;
// a matcher that is not marked state-pure, or a world overridden after the view was handed out, takes the earlier path
// (stock raycast over an air-skipping getBlock that calls the world's live methods).
class FastRayView {
  constructor(world) { this.world = world }
  live() { return isStockWorldObject(this.world) }
  getBlock(p) { return this.world.getBlockStateId(p) === 0 ? null : this.world.getBlock(p) }
  raycast(from, direction, range, matcher = null) {
    const world = this.world
    if ((matcher === null || stateMatchers.has(matcher)) && this.live() && finiteRay(from, direction, range)) {
      return castCore(world, from, direction, range, matcher) ? hitBlock(world, from, direction, matcher) : null
    }
    return stock.raycast.call(this, from, direction, range, matcher)
  }
}

function fastRayWorld(bot) {
  if (!isStockWorld(bot)) return bot && bot.world
  const world = bot.world
  let view = fastRayViews.get(world)
  if (!view) { view = new FastRayView(world); fastRayViews.set(world, view) }
  return view
}

// For hot loops that need only where a ray stopped and what block that is: { position, name } like the stock hit Block's
// position and name (name from registry.blocksByStateId, '' for a state it does not know, as a stock Block), null for no hit,
// or undefined when the fast path does not apply (then call world.raycast). matcher: null or a state matcher.
function fastRayHit(world, from, direction, range, matcher, registry, memo = null) {
  if (!(world instanceof FastRayView) || !world.live() || !finiteRay(from, direction, range)) return undefined
  if (matcher !== null && !stateMatchers.has(matcher)) return undefined
  const byState = registry && registry.blocksByStateId
  if (!byState) return undefined
  if (!castCore(world.world, from, direction, range, matcher, memo)) return null
  const def = byState[hitSid]
  return { position: new Vec3(hitX, hitY, hitZ), name: def ? def.name : '' }
}

// First hit voxel of a collision ray as plain numbers (no Block), or null to say "ask world.raycast". Exact: the same walk.
function fastHitVoxel(world, from, direction, range, memo) {
  if (!(world instanceof FastRayView) || !world.live() || !finiteRay(from, direction, range)) return null
  return castCore(world.world, from, direction, range, null, memo) ? 1 : 0
}

// Per-call synchronous block-definition reader for unmodified stock 1.21.6 worlds.
// Returns (x, y, z) => blockDef | null (null when column is unloaded), or null if unavailable.
function fastDefReader(bot) {
  if (!isStockWorld(bot) || !isStockBlockAt(bot)) return null
  const world = bot.world
  const byState = bot.registry.blocksByStateId
  const cur = new Vec3(0, 0, 0)
  let lastCx = NaN, lastCz = NaN, lastCol = null
  return (x, y, z) => {
    const cx = x >> 4, cz = z >> 4
    if (cx !== lastCx || cz !== lastCz) {
      lastCx = cx; lastCz = cz
      cur.x = x; cur.y = y; cur.z = z
      lastCol = world.getColumnAt(cur)
    }
    if (!lastCol) return null
    cur.x = x & 15; cur.y = y; cur.z = z & 15
    return byState[lastCol.getBlockStateId(cur)] || null
  }
}

// Like fastDefReader, but tells an unloaded column (null) from a loaded cell whose state the registry does not know: there it
// returns '' (the name a stock Block gets). (x, y, z) => block name | '' | null. Null reader when the world or blockAt is not stock.
// Use it within one synchronous pass only: it keeps the last chunk column.
function fastNameReader(bot) {
  if (!isStockWorld(bot) || !isStockBlockAt(bot)) return null
  const world = bot.world
  const byState = bot.registry.blocksByStateId
  const cur = new Vec3(0, 0, 0)
  let lastCx = NaN, lastCz = NaN, lastCol = null
  return (x, y, z) => {
    const cx = Math.floor(x / 16), cz = Math.floor(z / 16)
    if (cx !== lastCx || cz !== lastCz) {
      lastCx = cx; lastCz = cz
      cur.x = x; cur.y = y; cur.z = z
      lastCol = world.getColumnAt(cur)
    }
    if (!lastCol) return null
    cur.x = Math.floor(x) & 15; cur.y = Math.floor(y); cur.z = Math.floor(z) & 15
    const def = byState[lastCol.getBlockStateId(cur)]
    return def ? def.name : ''
  }
}

const isBlockLike =(t) => t instanceof Vec3 || (t && 'boundingBox' in t)   // blocks carry a boundingBox, entities do not
const eyeOf = (bot, at) => { const p = at || bot.entity.position; return new Vec3(p.x, p.y + EYE, p.z) }

// First block on the segment from -> to, or null when the way is clear.
function firstBlock(bot, from, to) {
  const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z
  const dist = Math.hypot(dx, dy, dz)
  if (dist < 1e-6) return null
  const inv = 1 / dist
  return fastRayWorld(bot).raycast(from, new Vec3(dx * inv, dy * inv, dz * inv), dist) || null
}

// What to aim at on the target block, by its collision shapes. null: the old clear-segment rule (FACE_OFFSETS only, and a ray
// that reaches the aim point without hitting anything counts as seen). That is right for a full cube (an aim point just inside
// it cannot be reached without hitting it) and for a block with no collision shape (air, torch, crop, flower, water; mock
// blocks without shapes), which a ray can never hit. A partial shape (chest, hopper, slab, stairs, fence, bed, trapdoor...)
// gets aim points strictly inside the part of each box that lies in its own voxel (box centre, one point inset on each face,
// the 8 inset corners), and there a ray counts only when it really hits the block: an aim point in the air gap above a chest
// proves nothing.
// Cached per shapes array; on stock worlds that array is the per-state one castCore already keeps in worldMeta.
const aimCache = new WeakMap()
const MAX_AIM_BOXES = 4
function shapeAims(shapes) {
  if (!Array.isArray(shapes) || shapes.length === 0) return null
  let a = aimCache.get(shapes)
  if (a !== undefined) return a
  a = null
  const s0 = shapes[0]
  const full = shapes.length === 1 && Array.isArray(s0) && s0[0] === 0 && s0[1] === 0 && s0[2] === 0 && s0[3] === 1 && s0[4] === 1 && s0[5] === 1
  if (!full) {
    const boxes = []
    for (const b of shapes) {
      if (!Array.isArray(b) || b.length < 6 || !b.every(Number.isFinite)) continue
      const x0 = Math.max(0, b[0]), y0 = Math.max(0, b[1]), z0 = Math.max(0, b[2])
      const x1 = Math.min(1, b[3]), y1 = Math.min(1, b[4]), z1 = Math.min(1, b[5])   // a fence or wall reaches 1.5: aim in its own voxel
      if (!(x1 - x0 > 1e-6 && y1 - y0 > 1e-6 && z1 - z0 > 1e-6)) continue
      boxes.push([x0, y0, z0, x1, y1, z1, (x1 - x0) * (y1 - y0) * (z1 - z0)])
    }
    // A hopper has 13 boxes: aim at the MAX_AIM_BOXES largest only (stable order), so an occluded one costs at most 60 more rays.
    // Leaving boxes out can only make the answer "not seen" where a smaller box was in view: the safe side (walk to a better spot).
    boxes.sort((a, b) => b[6] - a[6])
    const pts = []
    for (const [x0, y0, z0, x1, y1, z1] of boxes.slice(0, MAX_AIM_BOXES)) {
      const ex = Math.min(0.05, (x1 - x0) * 0.25), ey = Math.min(0.05, (y1 - y0) * 0.25), ez = Math.min(0.05, (z1 - z0) * 0.25)
      const mx = (x0 + x1) / 2, my = (y0 + y1) / 2, mz = (z0 + z1) / 2
      pts.push(mx, my, mz, x0 + ex, my, mz, x1 - ex, my, mz, mx, y0 + ey, mz, mx, y1 - ey, mz, mx, my, z0 + ez, mx, my, z1 - ez)
      for (const X of [x0 + ex, x1 - ex]) for (const Y of [y0 + ey, y1 - ey]) for (const Z of [z0 + ez, z1 - ez]) pts.push(X, Y, Z)
    }
    if (pts.length) a = Float64Array.from(pts)
  }
  aimCache.set(shapes, a)
  return a
}

// Collision shapes of the block at integer (x, y, z), or null (air, unloaded, unknown). Stock fast view: one state id read
// through the pass's column memo and the per-state shapes table (world.getBlock only for a state not seen yet). Anything else:
// the getBlock of the same world whose raycast answers the rays (a real prismarine world always has one), never bot.blockAt:
// that is the bot's perception, and modules count a read of a block it cannot see yet as x-ray (test/board.feedback.test.js).
// A test world with a raycast but no getBlock keeps the old clear-segment rule for every target.
function targetShapes(world, memo, x, y, z) {
  if (world instanceof FastRayView && world.live()) {
    const w = world.world
    const col = memo && memo.world === w ? memo.at(Math.floor(x / 16), Math.floor(z / 16), x, y, z) : (w.getColumnAt(new Vec3(x, y, z)) || null)
    if (!col) return null
    scratch.x = x & 15; scratch.y = y; scratch.z = z & 15
    const sid = col.getBlockStateId(scratch)
    if (sid === 0) return null
    const meta = metaOf(w)
    const ok = cacheable(sid)
    if (ok) { const s = growShapes(meta, sid)[sid]; if (s !== undefined) return s }
    const b = w.getBlock(new Vec3(x, y, z))
    const s = b ? b.shapes : null
    if (ok && Array.isArray(s)) meta.shapes[sid] = s
    return s
  }
  if (!world || typeof world.getBlock !== 'function') return null
  let b = null
  try { b = world.getBlock(new Vec3(x, y, z)) } catch { b = null }
  return b ? b.shapes : null
}

// Can an eye at `eye` see (part of) the block at `pos`? True when a ray to the block centre or to a point just inside any face
// reaches that block first (a hopper or wall in front of a chest blocks it, like it blocks a real click). For a partial shape
// (see shapeAims) the ray must actually hit the block, and the aim points also include points inside its real boxes.
// memo: optional los.columnMemo(view) shared by a caller's synchronous pass (see ColumnMemo); one is made per call otherwise.
function blockVisibleFrom(bot, eye, pos, memo = null) {
  const world = fastRayWorld(bot)
  if (!memo || memo.world !== (world && world.world)) memo = columnMemo(world)
  const cx = pos.x + 0.5, cy = pos.y + 0.5, cz = pos.z + 0.5
  const px = Math.floor(pos.x), py = Math.floor(pos.y), pz = Math.floor(pos.z)
  // undefined: not looked up yet; null: clear-segment rule; Float64Array: partial shape, a ray must hit it
  let aims
  const lookup = () => (Math.floor(eye.x) === px && Math.floor(eye.y) === py && Math.floor(eye.z) === pz)
    ? null                                   // the eye is in that very cell: nothing can stand between
    : shapeAims(targetShapes(world, memo, px, py, pz))
  for (let i = 0; i < FACE_OFFSETS.length; i++) {
    const off = FACE_OFFSETS[i]
    const dx = cx + off[0] - eye.x, dy = cy + off[1] - eye.y, dz = cz + off[2] - eye.z
    const dist = Math.hypot(dx, dy, dz)
    if (dist < 1e-6) return true
    const inv = 1 / dist
    const dir = new Vec3(dx * inv, dy * inv, dz * inv)
    const fast = fastHitVoxel(world, eye, dir, dist, memo)   // same walk, no Block built: only the hit voxel matters here
    let miss
    if (fast !== null) {
      if (fast === 1 && hitX === pos.x && hitY === pos.y && hitZ === pos.z) return true
      miss = fast === 0
    } else {
      const hit = world.raycast(eye, dir, dist) || null
      if (hit && hit.position && hit.position.x === pos.x && hit.position.y === pos.y && hit.position.z === pos.z) return true
      miss = !hit
    }
    if (miss) {
      if (aims === undefined) aims = lookup()
      if (aims === null) return true          // full cube / no collision shape: a clear segment is a view
    }
  }
  if (aims === undefined) aims = lookup()
  if (aims === null) return false
  for (let i = 0; i < aims.length; i += 3) {
    const dx = px + aims[i] - eye.x, dy = py + aims[i + 1] - eye.y, dz = pz + aims[i + 2] - eye.z
    const dist = Math.hypot(dx, dy, dz)
    if (dist < 1e-6) return true
    const inv = 1 / dist
    const dir = new Vec3(dx * inv, dy * inv, dz * inv)
    // the aim point is strictly inside a box of this voxel, so an unblocked ray enters the voxel and hits that box before dist
    const fast = fastHitVoxel(world, eye, dir, dist, memo)
    if (fast !== null) { if (fast === 1 && hitX === px && hitY === py && hitZ === pz) return true; continue }
    const hit = world.raycast(eye, dir, dist) || null
    if (hit && hit.position && hit.position.x === px && hit.position.y === py && hit.position.z === pz) return true
  }
  return false
}

// target: an entity ({position, height}), a block ({position, name}) or a Vec3 block position.
function canSee(bot, target, at) {
  if (!target) return false
  const eye = eyeOf(bot, at)
  if (isBlockLike(target)) return blockVisibleFrom(bot, eye, target.position || target)
  const p = target.position, h = target.height || 1.8
  for (const y of [0.1, h * 0.5, h * 0.9]) {
    if (!firstBlock(bot, eye, new Vec3(p.x, p.y + y, p.z))) return true
  }
  return false
}

// Standable cells (solid below, two empty above) near a block from which it can be seen within arm's reach.
function viewpoints(bot, pos, { reach = 4.2, max = 6 } = {}) {
  const out = []
  const px = Math.floor(pos.x), py = Math.floor(pos.y), pz = Math.floor(pos.z)
  const cx = pos.x + 0.5, cy = pos.y + 0.5, cz = pos.z + 0.5
  const me = bot.entity.position
  const reachSq = reach * reach
  const defAt = fastDefReader(bot)
  for (let dx = -4; dx <= 4; dx++) {
    const x = px + dx, sx = x + 0.5, ex = sx - cx
    const ex2 = ex * ex
    if (ex2 > reachSq) continue
    for (let dz = -4; dz <= 4; dz++) {
      const z = pz + dz, sz = z + 0.5, ez = sz - cz
      const h2 = ex2 + ez * ez
      if (h2 > reachSq) continue
      // Per-column cache for dy in [-5..3]: 0 = unloaded, 1 = empty, 2 = non-empty
      const col = new Array(9)
      const cellState = (dy) => {
        const idx = dy + 5
        let v = col[idx]
        if (v !== undefined) return v
        const b = defAt ? defAt(x, py + dy, z) : bot.blockAt(new Vec3(x, py + dy, z))
        v = !b ? 0 : (b.boundingBox === 'empty' ? 1 : 2)
        col[idx] = v
        return v
      }
      for (let dy = -4; dy <= 2; dy++) {
        const y = py + dy, ey = y + EYE - cy
        if (h2 + ey * ey > reachSq) continue
        if (cellState(dy) !== 1 || cellState(dy + 1) !== 1 || cellState(dy - 1) !== 2) continue
        if (!blockVisibleFrom(bot, new Vec3(sx, y + EYE, sz), pos)) continue
        out.push({ f: new Vec3(x, y, z), d: Math.hypot(sx - me.x, y - me.y, sz - me.z) })
      }
    }
  }
  return out.sort((a, b) => a.d - b.d).slice(0, max).map(o => o.f)
}

// Make sure `target` can be seen. For blocks it walks to a viewpoint if needed; for entities it only reports (the caller
// repositions). Returns true/false; never throws except for task aborts coming from tryGoto/ctx.
async function ensureLineOfSight({ bot, goals, tryGoto, ctx, target, label = 'a spot with a clear view', stop }) {
  if (canSee(bot, target)) return true
  const pos = target.position || target
  if (!isBlockLike(target)) return false
  for (const f of viewpoints(bot, pos)) {
    if (ctx) ctx.checkpoint()
    const res = await tryGoto(new goals.GoalBlock(f.x, f.y, f.z), label, 20000, { escalate: false })   // a viewpoint is a plain walk: never dig, bridge or pillar
    if (ctx) ctx.checkpoint()
    if ((res && res.ok) || bot.entity.position.distanceTo(new Vec3(f.x + 0.5, f.y, f.z + 0.5)) < 1.2) { if (canSee(bot, target)) return true }
  }
  return canSee(bot, target)
}

module.exports = { shapeAims, canSee, ensureLineOfSight, viewpoints, blockVisibleFrom, eyeOf, EYE, fastRayWorld, fastDefReader, fastNameReader, fastRayHit, columnMemo, stateMatcher, isStockWorld, isStockBlockAt }
