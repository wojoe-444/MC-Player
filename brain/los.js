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

// Stock Prismarine 1.21.6 WorldSync view that skips full Block construction for air voxels
// during raycast. Stores zero world state and falls back immediately on any override.
function fastRayWorld(bot) {
  if (!isStockWorld(bot)) return bot && bot.world
  const world = bot.world
  let view = fastRayViews.get(world)
  if (!view) {
    view = {
      raycast: stock.raycast,
      getBlock(p) { return world.getBlockStateId(p) === 0 ? null : world.getBlock(p) }
    }
    fastRayViews.set(world, view)
  }
  return view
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

const isBlockLike = (t) => t instanceof Vec3 || (t && 'boundingBox' in t)   // blocks carry a boundingBox, entities do not
const eyeOf = (bot, at) => { const p = at || bot.entity.position; return new Vec3(p.x, p.y + EYE, p.z) }

// First block on the segment from -> to, or null when the way is clear.
function firstBlock(bot, from, to) {
  const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z
  const dist = Math.hypot(dx, dy, dz)
  if (dist < 1e-6) return null
  const inv = 1 / dist
  return fastRayWorld(bot).raycast(from, new Vec3(dx * inv, dy * inv, dz * inv), dist) || null
}

// Can an eye at `eye` see (part of) the block at `pos`? True when a ray to the block centre or to a point just inside any face
// reaches that block first (a hopper or wall in front of a chest blocks it, like it blocks a real click).
function blockVisibleFrom(bot, eye, pos) {
  const world = fastRayWorld(bot)
  const cx = pos.x + 0.5, cy = pos.y + 0.5, cz = pos.z + 0.5
  for (let i = 0; i < FACE_OFFSETS.length; i++) {
    const off = FACE_OFFSETS[i]
    const dx = cx + off[0] - eye.x, dy = cy + off[1] - eye.y, dz = cz + off[2] - eye.z
    const dist = Math.hypot(dx, dy, dz)
    if (dist < 1e-6) return true
    const inv = 1 / dist
    const hit = world.raycast(eye, new Vec3(dx * inv, dy * inv, dz * inv), dist) || null
    if (!hit || (hit.position && hit.position.x === pos.x && hit.position.y === pos.y && hit.position.z === pos.z)) return true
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
    const res = await tryGoto(new goals.GoalBlock(f.x, f.y, f.z), label, 20000)
    if (ctx) ctx.checkpoint()
    if ((res && res.ok) || bot.entity.position.distanceTo(new Vec3(f.x + 0.5, f.y, f.z + 0.5)) < 1.2) { if (canSee(bot, target)) return true }
  }
  return canSee(bot, target)
}

module.exports = { canSee, ensureLineOfSight, viewpoints, blockVisibleFrom, eyeOf, EYE, fastRayWorld, fastDefReader }
