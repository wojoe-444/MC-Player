// brain/autopilot/light.js: block light computed from the light sources the bot can see.
// The per-block light that mineflayer reports on this server (1.21.6) is scrambled (a torch block reads 0, buried stone reads 14),
// so it cannot tell where mobs spawn. Block light is deterministic: each source emits a level that drops by at least 1 per block
// and cannot pass opaque blocks. This floods it the way the game does (one pass, brightest first) around a center.
// Monsters (1.18+) spawn only where block light is 0, on a solid full floor with two free cells above.
//
// Speed without changing a single answer: what a state id MEANS for light (attenuation, "empty and not fluid", "solid floor") is
// computed once per registry into typed tables; the flood runs on a flat Uint8Array grid with integer buckets when the area
// fits (else on the original Map); spawnable() reads its three cells through one column lookup and no closures. World contents
// are never cached between calls (#629): each spawnable() looks its column up again, the flood refreshes columns after a yield.
const los = require('../los')
const EMIT = { torch: 14, wall_torch: 14, lantern: 15, soul_lantern: 10, soul_torch: 10, soul_wall_torch: 10, glowstone: 15, sea_lantern: 15,
  jack_o_lantern: 15, campfire: 15, lava: 15, shroomlight: 15, end_rod: 14, beacon: 15, redstone_torch: 7, redstone_wall_torch: 7 }
const NOFLOOR = /air|water|lava|leaves|glass|slab|stairs|farmland|dirt_path|carpet|fence|wall|torch|bed|chest|door|trapdoor|ice|bedrock|berry|_crop|wheat|snow$/
const FLUID_RE = /water|lava/
const SIX = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
const PASSABLE_NAME = /leaves|glass|ice|slab|stairs/
const MAX_GRID = 8 * 1024 * 1024           // cells; a bigger flood box uses the Map

// ---- per-registry state tables (never mixed across registries; a registry's states do not change) ----
const F_DONE = 1, F_EMPTY = 2, F_FLOOR = 4
const tables = new WeakMap()
function stateCount(reg) {
  let n = 0
  const arr = reg && reg.blocksArray
  if (Array.isArray(arr)) for (const b of arr) if (b && Number.isInteger(b.maxStateId) && b.maxStateId + 1 > n) n = b.maxStateId + 1
  return Math.min(n, 1 << 20)
}
function tablesOf(reg) {
  let t = tables.get(reg)
  if (!t) {
    const n = stateCount(reg)
    t = { n, cost: new Uint8Array(n), flags: new Uint8Array(n), costMap: new Map() }
    tables.set(reg, t)
  }
  return t
}
// light passes cells with no full collision box, plus leaves/glass/ice (filterLight from the data, at least 1 per step)
function costOfDef(b) {
  if (!b) return 99
  if (b.boundingBox === 'block' && !b.transparent && !PASSABLE_NAME.test(b.name)) return 99
  return Math.max(1, b.filterLight || 0)
}
function flagsOfDef(b) {
  let f = F_DONE
  if (b && b.boundingBox === 'empty' && !FLUID_RE.test(b.name)) f |= F_EMPTY
  if (b && b.boundingBox === 'block' && !NOFLOOR.test(b.name)) f |= F_FLOOR
  return f
}
const isIdx = (s, n) => typeof s === 'number' && s >= 0 && s < n && (s | 0) === s

module.exports = function makeLight(bot, Vec3) {
  const reg = bot.registry
  const T = tablesOf(reg)
  const byState = (s) => reg.blocksByStateId[s]
  const cost = (s) => {
    if (isIdx(s, T.n)) {
      let c = T.cost[s]
      if (c === 0) { c = costOfDef(byState(s)); if (c >= 1 && c <= 255 && (c | 0) === c) T.cost[s] = c }
      return c
    }
    if (T.costMap.has(s)) return T.costMap.get(s)
    const c = costOfDef(byState(s)); T.costMap.set(s, c); return c
  }
  // spawnable reads names from bot.registry as it is at call time (as los.fastDefReader does)
  const flagsOf = (r, s) => {
    const t = r === reg ? T : tablesOf(r)
    if (isIdx(s, t.n)) { let f = t.flags[s]; if (f === 0) { f = flagsOfDef(r.blocksByStateId[s] || null); t.flags[s] = f } return f }
    return flagsOfDef(r.blocksByStateId[s] || null)
  }
  const canFastSid = () => !!(bot.world && typeof bot.world.getColumnAt === 'function' && typeof bot.world.getBlockStateId === 'function' && los.fastRayWorld(bot) !== bot.world)
  const sid = (x, y, z) => { try { return bot.world.getBlockStateId(new Vec3(x, y, z)) } catch { return null } }
  const cur = new Vec3(0, 0, 0)

  // returns { level(p), spawnable(p) } for cells within r (horizontal) of center; sources up to r+15 away are included
  // opts.exclude: a Set of "x,y,z" sources to leave out (what the light would be without those torches)
  async function compute(center, r = 40, dy = 24, opts = {}) {
    const R = r + 15, key = (x, y, z) => ((x - center.x + 128) * 512 + (y - center.y + 256)) * 512 + (z - center.z + 128)
    const ids = Object.keys(EMIT).filter(n => reg.blocksByName[n]).map(n => reg.blocksByName[n].id)
    const src = bot.findBlocks({ matching: ids, point: center, maxDistance: R, count: 4000 })
    const srcDefAt = los.fastDefReader(bot)
    const seeds = []                                   // [x, y, z, level] in source order, exactly the sources the flood starts from
    for (const p of src) {
      let name
      if (srcDefAt) { const d = srcDefAt(p.x, p.y, p.z); name = d && d.name }
      else { const b = bot.blockAt(p); name = b && b.name }
      const e = name && EMIT[name]; if (!e) continue
      if (opts.exclude && opts.exclude.has(p.x + ',' + p.y + ',' + p.z)) continue
      if (name === 'campfire') {
        const b = bot.blockAt(p)
        if (b && b.getProperties && b.getProperties().lit === false) continue
      }
      seeds.push(p.x, p.y, p.z, e)
    }
    const fastSid = canFastSid()
    const ylim = dy + 15
    let lastCx = NaN, lastCz = NaN, lastCol = null
    const readSid = (x, y, z) => {
      if (!fastSid) return sid(x, y, z)
      const cx = x >> 4, cz = z >> 4
      if (cx !== lastCx || cz !== lastCz) {
        lastCx = cx; lastCz = cz
        cur.x = x; cur.y = y; cur.z = z
        lastCol = bot.world.getColumnAt(cur)
      }
      if (!lastCol) return 0
      cur.x = x & 15; cur.y = y; cur.z = z & 15
      return lastCol.getBlockStateId(cur)
    }
    const g = gridBox(center, seeds)
    const res = g ? await floodGrid(center, seeds, g, ylim, readSid, () => { lastCx = NaN; lastCz = NaN; lastCol = null }, key)
      : await floodMap(center, seeds, ylim, readSid, () => { lastCx = NaN; lastCz = NaN; lastCol = null }, key)
    const level = res.level
    const spawnable = (p) => {
      if (level(p) !== 0) return false
      if (los.isStockWorld(bot) && los.isStockBlockAt(bot)) {
        // what los.fastDefReader(bot) reads for these three cells, with its one column lookup, but no closure per call
        cur.x = p.x; cur.y = p.y; cur.z = p.z
        const col = bot.world.getColumnAt(cur)
        if (!col) return false
        const r = bot.registry
        cur.x = p.x & 15; cur.y = p.y; cur.z = p.z & 15
        if (!(flagsOf(r, col.getBlockStateId(cur)) & F_EMPTY)) return false
        cur.y = p.y + 1
        if (!(flagsOf(r, col.getBlockStateId(cur)) & F_EMPTY)) return false
        cur.y = p.y - 1
        return !!(flagsOf(r, col.getBlockStateId(cur)) & F_FLOOR)
      }
      let b, up, g
      b = bot.blockAt(p)
      if (!b || b.boundingBox !== 'empty' || FLUID_RE.test(b.name)) return false
      up = bot.blockAt(p.offset(0, 1, 0))
      if (!up || up.boundingBox !== 'empty' || FLUID_RE.test(up.name)) return false
      g = bot.blockAt(p.offset(0, -1, 0))
      return !!(g && g.boundingBox === 'block' && !NOFLOOR.test(g.name))
    }
    return { level, spawnable, sources: src.length, cells: res.cells }
  }

  // The flat grid holds every cell the flood can reach (sources +-15) when all of them are integer cells whose Map keys are
  // distinct (y within 256 and z within 128..383 of the center), so the grid and the Map hold the same numbers.
  function gridBox(center, seeds) {
    const cx = center.x, cy = center.y, cz = center.z
    if (!Number.isInteger(cx) || !Number.isInteger(cy) || !Number.isInteger(cz) || !seeds.length) return null
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity
    for (let i = 0; i < seeds.length; i += 4) {
      const x = seeds[i], y = seeds[i + 1], z = seeds[i + 2]
      if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(z)) return null
      if (x < x0) x0 = x; if (x > x1) x1 = x
      if (y < y0) y0 = y; if (y > y1) y1 = y
      if (z < z0) z0 = z; if (z > z1) z1 = z
    }
    x0 -= 15; x1 += 15; y0 -= 15; y1 += 15; z0 -= 15; z1 += 15
    if (y0 - cy < -256 || y1 - cy > 255 || z0 - cz < -128 || z1 - cz > 383) return null
    if (!Number.isSafeInteger(x0) || !Number.isSafeInteger(x1)) return null
    const NX = x1 - x0 + 1, NY = y1 - y0 + 1, NZ = z1 - z0 + 1
    if (NX * NY * NZ > MAX_GRID) return null
    return { x0, y0, z0, NX, NY, NZ }
  }

  async function floodGrid(center, seeds, g, ylim, readSid, refresh, key) {
    const { x0, y0, z0, NX, NY, NZ } = g
    const SX = NY * NZ, cy = center.y
    const grid = new Uint8Array(NX * SX)
    const buckets = Array.from({ length: 16 }, () => [])
    let cells = 0
    for (let i = 0; i < seeds.length; i += 4) {
      const e = seeds[i + 3], idx = (seeds[i] - x0) * SX + (seeds[i + 1] - y0) * NZ + (seeds[i + 2] - z0)
      if (grid[idx] < e) { if (grid[idx] === 0) cells++; grid[idx] = e; buckets[e].push(idx) }
    }
    let n = 0
    for (let L = 15; L >= 2; L--) {
      const b = buckets[L]
      for (let j = 0; j < b.length; j++) {
        const idx = b[j]
        if (grid[idx] !== L) continue
        const gz = idx % NZ, rest = (idx - gz) / NZ, gy = rest % NY, gx = (rest - gy) / NY
        const x = gx + x0, y = gy + y0, z = gz + z0
        for (let i = 0; i < 6; i++) {
          const off = SIX[i]
          const ny = y + off[1]
          if (Math.abs(ny - cy) > ylim) continue
          const s = readSid(x + off[0], ny, z + off[2]); if (s == null) continue
          const nl = L - cost(s); if (nl <= 0) continue
          const k = idx + off[0] * SX + off[1] * NZ + off[2]
          if (grid[k] >= nl) continue
          if (grid[k] === 0) cells++
          grid[k] = nl; buckets[nl].push(k)
        }
        if (++n % 800 === 0) {
          await new Promise(r => setImmediate(r))   // short slices: combat must keep ticking during a big light flood
          refresh()                                 // refresh column lookups after yielding
        }
      }
    }
    // any query the grid cannot answer directly goes through the original key, decoded back to its cell
    const byKey = (k) => {
      if (!Number.isInteger(k)) return 0
      const Z = ((k % 512) + 512) % 512, rest = (k - Z) / 512, Y = ((rest % 512) + 512) % 512, X = (rest - Y) / 512
      const gx = X - 128 + center.x - x0, gy = Y - 256 + center.y - y0, gz = Z - 128 + center.z - z0
      return gx >= 0 && gx < NX && gy >= 0 && gy < NY && gz >= 0 && gz < NZ ? grid[gx * SX + gy * NZ + gz] : 0
    }
    const level = (p) => {
      const gx = p.x - x0, gy = p.y - y0, gz = p.z - z0
      if (Number.isInteger(gx) && Number.isInteger(gy) && Number.isInteger(gz) && gx >= 0 && gx < NX && gy >= 0 && gy < NY && gz >= 0 && gz < NZ) {
        return grid[gx * SX + gy * NZ + gz]
      }
      return byKey(key(p.x, p.y, p.z))
    }
    return { level, cells }
  }

  // the original flood, for centers or areas the grid cannot hold
  async function floodMap(center, seeds, ylim, readSid, refresh, key) {
    const lvl = new Map(), buckets = Array.from({ length: 16 }, () => [])
    for (let i = 0; i < seeds.length; i += 4) {
      const x = seeds[i], y = seeds[i + 1], z = seeds[i + 2], e = seeds[i + 3]
      const k = key(x, y, z); if ((lvl.get(k) || 0) < e) { lvl.set(k, e); buckets[e].push([x, y, z]) }
    }
    let n = 0
    for (let L = 15; L >= 2; L--) for (const [x, y, z] of buckets[L]) {
      if (lvl.get(key(x, y, z)) !== L) continue
      for (let i = 0; i < 6; i++) {
        const off = SIX[i]
        const nx = x + off[0], ny = y + off[1], nz = z + off[2]
        if (Math.abs(ny - center.y) > ylim) continue
        const s = readSid(nx, ny, nz); if (s == null) continue
        const nl = L - cost(s); if (nl <= 0) continue
        const k = key(nx, ny, nz); if ((lvl.get(k) || 0) >= nl) continue
        lvl.set(k, nl); buckets[nl].push([nx, ny, nz])
      }
      if (++n % 800 === 0) {
        await new Promise(r => setImmediate(r))   // short slices: combat must keep ticking during a big light flood
        refresh()                                 // refresh column lookups after yielding
      }
    }
    return { level: (p) => lvl.get(key(p.x, p.y, p.z)) || 0, cells: lvl.size }
  }

  // light attenuation of the cell at x,y,z (1 for open cells, 99 for opaque or unloaded ones): brain/lightup floods single torches with it
  const passCost = (x, y, z) => { const s = sid(x, y, z); return s == null ? 99 : cost(s) }
  return { compute, EMIT, cost: passCost }
}
module.exports.NOFLOOR = NOFLOOR
