// brain/autopilot/fastscan.js: exact, zero-stale-cache block scanning over stock Prismarine chunks.
//
// Why: Mineflayer's bot.findBlocks checks `if (section.palette)` to skip sections that do not
// contain a target block. In Prismarine 1.18+ (including 1.21.6), all-air and single-block
// sections use SingleValueContainer, whose `.palette` is undefined — so Mineflayer scans all
// 4,096 blocks of every empty sky/stone section via full bot.blockAt() construction. Even in
// matching IndirectPaletteContainer sections, it constructs 4,096 Block objects per section.
//
// This module scans chunk sections directly by stateId using the exact same OctahedronIterator
// order, layer cutoff, distance predicate, and tie-breaking as mineflayer/lib/plugins/blocks.js.
// It falls back to bot.findBlocks whenever the bot uses a non-stock world, non-stock findBlocks
// or blockAt, useExtraInfo, a function matcher, or an unrecognized chunk section layout.
'use strict'
const { Vec3 } = require('vec3')

let OctahedronIterator = null
try {
  OctahedronIterator = require('prismarine-world').iterators.OctahedronIterator
} catch {}

const STOCK_FB = new WeakMap()
const STOCK_BA = new WeakMap()
const STOCK_SB = new WeakMap()
const STOCK_FN = new WeakMap()
const REGISTRY_CACHE = new WeakMap()
const ID_ARRAY_MATCHER = new WeakMap()
const POINT_SCRATCH = new Vec3(0, 0, 0)

function isStockFindBlocks (bot) {
  const fn = bot && bot.findBlocks
  if (typeof fn !== 'function') return false
  let ok = STOCK_FB.get(fn)
  if (ok === undefined) {
    const src = Function.prototype.toString.call(fn)
    ok = src.includes('OctahedronIterator') && src.includes('isBlockInSection')
    STOCK_FB.set(fn, ok)
  }
  return ok
}

function isStockBlockAt (bot) {
  const fn = bot && bot.blockAt
  if (typeof fn !== 'function') return false
  let ok = STOCK_BA.get(fn)
  if (ok === undefined) {
    const src = Function.prototype.toString.call(fn)
    ok = src.includes('bot.world.getBlock(')
    STOCK_BA.set(fn, ok)
  }
  return ok
}

function isStockSBlock (S) {
  const fn = S && S.block
  if (typeof fn !== 'function') return false
  let ok = STOCK_SB.get(fn)
  if (ok === undefined) {
    const src = Function.prototype.toString.call(fn)
    ok = src.includes('bot.blockAt(')
    STOCK_SB.set(fn, ok)
  }
  return ok
}

function isStockSkillScan (fn, marker) {
  if (typeof fn !== 'function') return false
  let entry = STOCK_FN.get(fn)
  if (!entry) {
    const src = Function.prototype.toString.call(fn)
    entry = {
      furnace: src.includes('bot.findBlock(') && src.includes("'furnace'"),
      table: src.includes('bot.findBlock(') && src.includes("'crafting_table'")
    }
    STOCK_FN.set(fn, entry)
  }
  return !!entry[marker]
}

function canFastScan (bot) {
  if (!OctahedronIterator || !bot || bot._disableFastScan) return false
  const w = bot.world
  if (!w || typeof w.getColumn !== 'function') return false
  if (!w.constructor || w.constructor.name !== 'WorldSync') return false
  const g = bot.game
  if (!g || typeof g.minY !== 'number' || typeof g.height !== 'number') return false
  const reg = bot.registry
  if (!reg || !Array.isArray(reg.blocksArray) || !reg.blocks) return false
  return isStockFindBlocks(bot) && isStockBlockAt(bot)
}

function getRegistryCache (registry) {
  const arr = registry && registry.blocksArray
  if (!Array.isArray(arr)) return null
  let entry = REGISTRY_CACHE.get(registry)
  if (!entry || entry.arr !== arr || entry.len !== arr.length) {
    entry = { arr, len: arr.length, byRe: new Map(), byName: new Map() }
    REGISTRY_CACHE.set(registry, entry)
  }
  return entry
}

// Cached block-id lookup for a RegExp against the bot's static registry.
function blockIds (bot, re) {
  const reg = bot && bot.registry
  const entry = getRegistryCache(reg)
  if (!entry) return []
  const key = re instanceof RegExp ? `${re.source}/${re.flags}` : String(re)
  let out = entry.byRe.get(key)
  if (!out) {
    out = re instanceof RegExp
      ? reg.blocksArray.filter(b => re.test(b.name)).map(b => b.id)
      : reg.blocksArray.filter(b => b.name === re).map(b => b.id)
    entry.byRe.set(key, out)
  }
  return out
}

// Build a compact stateId matcher { min, max, contiguous, table } for an array of block IDs.
function buildStateMatcher (registry, idList) {
  const blocks = registry.blocks
  let min = Infinity
  let max = -1
  let totalStates = 0
  for (let i = 0; i < idList.length; i++) {
    const b = blocks[idList[i]]
    if (!b || typeof b.minStateId !== 'number' || typeof b.maxStateId !== 'number') return null
    if (b.minStateId < min) min = b.minStateId
    if (b.maxStateId > max) max = b.maxStateId
    totalStates += (b.maxStateId - b.minStateId + 1)
  }
  if (max < min) return { empty: true, min: 0, max: -1, contiguous: false, table: null }
  const span = max - min + 1
  if (span === totalStates) {
    // Verify no overlapping duplicates inflated totalStates
    let exact = true
    if (idList.length > 1) {
      const seen = new Uint8Array(span)
      let count = 0
      for (let i = 0; i < idList.length; i++) {
        const b = blocks[idList[i]]
        for (let s = b.minStateId; s <= b.maxStateId; s++) {
          if (!seen[s - min]) { seen[s - min] = 1; count++ }
        }
      }
      exact = count === span
      if (!exact) return { empty: false, min, max, contiguous: false, table: seen }
    }
    return { empty: false, min, max, contiguous: true, table: null }
  }
  const table = new Uint8Array(span)
  for (let i = 0; i < idList.length; i++) {
    const b = blocks[idList[i]]
    for (let s = b.minStateId; s <= b.maxStateId; s++) table[s - min] = 1
  }
  return { empty: false, min, max, contiguous: false, table }
}

function getStateMatcher (registry, matching) {
  if (typeof matching === 'number') {
    const entry = getRegistryCache(registry)
    if (!entry) return null
    const k = '#' + matching
    let m = entry.byName.get(k)
    if (!m) {
      m = buildStateMatcher(registry, [matching])
      if (m) entry.byName.set(k, m)
    }
    return m
  }
  if (Array.isArray(matching)) {
    let byReg = ID_ARRAY_MATCHER.get(matching)
    if (byReg && byReg.registry === registry && byReg.len === matching.length) return byReg.matcher
    const m = buildStateMatcher(registry, matching)
    if (m) ID_ARRAY_MATCHER.set(matching, { registry, len: matching.length, matcher: m })
    return m
  }
  return null
}

let sharedPalMask = new Uint8Array(256)

function findBlocks (bot, options) {
  if (!options || options.useExtraInfo || !canFastScan(bot)) return bot.findBlocks(options)
  const matcher = getStateMatcher(bot.registry, options.matching)
  if (!matcher) return bot.findBlocks(options)
  if (matcher.empty) return []

  const rawPoint = options.point || (bot.entity && bot.entity.position)
  if (!rawPoint) return bot.findBlocks(options)
  const px = Math.floor(rawPoint.x)
  const py = Math.floor(rawPoint.y)
  const pz = Math.floor(rawPoint.z)
  const maxDistance = options.maxDistance || 16
  const maxDistSq = maxDistance * maxDistance
  const intDist = Number.isInteger(maxDistance)
  const count = options.count || 1

  const minY = bot.game.minY
  const minYOffset = Math.abs(minY >> 4)
  const totalSections = bot.game.height >> 4
  const startX = Math.floor(px / 16)
  const startY = Math.floor(py / 16)
  const startZ = Math.floor(pz / 16)
  const start = new Vec3(startX, startY, startZ)
  const maxChunkDist = Math.ceil((maxDistance + 8) / 16)
  const it = new OctahedronIterator(start, maxChunkDist)
  const useIntKey = maxChunkDist < 120
  const visitedSections = new Set()

  const minS = matcher.min
  const maxS = matcher.max
  const contiguous = matcher.contiguous
  const table = matcher.table

  const blocks = []
  let startedLayer = 0
  let next = start

  const minWx = Math.ceil(px - maxDistance)
  const maxWx = Math.floor(px + maxDistance)
  const minWy = Math.ceil(py - maxDistance)
  const maxWy = Math.floor(py + maxDistance)
  const minWz = Math.ceil(pz - maxDistance)
  const maxWz = Math.floor(pz + maxDistance)

  while (next) {
    const nx = next.x
    const ny = next.y
    const nz = next.z
    const sectionY = ny + minYOffset
    if (sectionY >= 0 && sectionY < totalSections) {
      const vKey = useIntKey
        ? (((nx - startX + 128) << 16) | ((ny - startY + 128) << 8) | (nz - startZ + 128))
        : `${nx},${ny},${nz}`
      if (!visitedSections.has(vKey)) {
        const column = bot.world.getColumn(nx, nz)
        if (column) {
          if (column.minY !== minY || !Array.isArray(column.sections)) {
            return bot.findBlocks(options)
          }
          const section = column.sections[sectionY]
          if (section) {
            const bx = nx << 4
            const by = (sectionY << 4) + minY
            const bz = nz << 4

            // Section AABB distance prune: exact lower bound on distance from point to section
            const cx = px < bx ? bx : (px > bx + 15 ? bx + 15 : px)
            const cy = py < by ? by : (py > by + 15 ? by + 15 : py)
            const cz = pz < bz ? bz : (pz > bz + 15 ? bz + 15 : pz)
            const sdx = cx - px, sdy = cy - py, sdz = cz - pz
            if (sdx * sdx + sdy * sdy + sdz * sdz <= maxDistSq) {
              const secData = section.data
              if (!secData) return bot.findBlocks(options)
              const palette = section.palette

              if (palette === undefined && typeof secData.value === 'number' && !secData.data) {
                // SingleValueContainer: O(1) section check!
                const sv = secData.value
                if (sv >= minS && sv <= maxS && (contiguous || table[sv - minS] === 1)) {
                  const lx0 = minWx > bx ? minWx - bx : 0
                  const lx1 = maxWx < bx + 15 ? maxWx - bx : 15
                  const ly0 = minWy > by ? minWy - by : 0
                  const ly1 = maxWy < by + 15 ? maxWy - by : 15
                  const lz0 = minWz > bz ? minWz - bz : 0
                  const lz1 = maxWz < bz + 15 ? maxWz - bz : 15
                  for (let lx = lx0; lx <= lx1; lx++) {
                    const wx = bx + lx, dx = wx - px, dx2 = dx * dx
                    for (let ly = ly0; ly <= ly1; ly++) {
                      const wy = by + ly, dy = wy - py, dxy2 = dx2 + dy * dy
                      if (dxy2 > maxDistSq) continue
                      for (let lz = lz0; lz <= lz1; lz++) {
                        const wz = bz + lz, dz = wz - pz
                        const d2 = dxy2 + dz * dz
                        if (d2 <= maxDistSq && (intDist || Math.sqrt(d2) <= maxDistance)) {
                          blocks.push(new Vec3(wx, wy, wz))
                        }
                      }
                    }
                  }
                }
              } else if (Array.isArray(palette) && secData.data && typeof secData.data.get === 'function') {
                // IndirectPaletteContainer: check palette once, then scan BitArray without Block construction
                const plen = palette.length
                let matchCount = 0
                let onlyIdx = -1
                if (plen > sharedPalMask.length) sharedPalMask = new Uint8Array(plen)
                for (let p = 0; p < plen; p++) {
                  const sv = palette[p]
                  if (sv >= minS && sv <= maxS && (contiguous || table[sv - minS] === 1)) {
                    sharedPalMask[p] = 1
                    onlyIdx = p
                    matchCount++
                  } else {
                    sharedPalMask[p] = 0
                  }
                }
                if (matchCount > 0) {
                  const raw = secData.data
                  const lx0 = minWx > bx ? minWx - bx : 0
                  const lx1 = maxWx < bx + 15 ? maxWx - bx : 15
                  const ly0 = minWy > by ? minWy - by : 0
                  const ly1 = maxWy < by + 15 ? maxWy - by : 15
                  const lz0 = minWz > bz ? minWz - bz : 0
                  const lz1 = maxWz < bz + 15 ? maxWz - bz : 15
                  if (matchCount === 1) {
                    for (let lx = lx0; lx <= lx1; lx++) {
                      const wx = bx + lx, dx = wx - px, dx2 = dx * dx
                      for (let ly = ly0; ly <= ly1; ly++) {
                        const wy = by + ly, dy = wy - py, dxy2 = dx2 + dy * dy
                        if (dxy2 > maxDistSq) continue
                        const baseIdx = (ly << 8) | lx
                        for (let lz = lz0; lz <= lz1; lz++) {
                          if (raw.get(baseIdx | (lz << 4)) !== onlyIdx) continue
                          const wz = bz + lz, dz = wz - pz
                          const d2 = dxy2 + dz * dz
                          if (d2 <= maxDistSq && (intDist || Math.sqrt(d2) <= maxDistance)) {
                            blocks.push(new Vec3(wx, wy, wz))
                          }
                        }
                      }
                    }
                  } else {
                    for (let lx = lx0; lx <= lx1; lx++) {
                      const wx = bx + lx, dx = wx - px, dx2 = dx * dx
                      for (let ly = ly0; ly <= ly1; ly++) {
                        const wy = by + ly, dy = wy - py, dxy2 = dx2 + dy * dy
                        if (dxy2 > maxDistSq) continue
                        const baseIdx = (ly << 8) | lx
                        for (let lz = lz0; lz <= lz1; lz++) {
                          if (sharedPalMask[raw.get(baseIdx | (lz << 4))] !== 1) continue
                          const wz = bz + lz, dz = wz - pz
                          const d2 = dxy2 + dz * dz
                          if (d2 <= maxDistSq && (intDist || Math.sqrt(d2) <= maxDistance)) {
                            blocks.push(new Vec3(wx, wy, wz))
                          }
                        }
                      }
                    }
                  }
                }
              } else if (palette === undefined && secData.data && typeof secData.data.get === 'function') {
                // DirectPaletteContainer
                const raw = secData.data
                const lx0 = minWx > bx ? minWx - bx : 0
                const lx1 = maxWx < bx + 15 ? maxWx - bx : 15
                const ly0 = minWy > by ? minWy - by : 0
                const ly1 = maxWy < by + 15 ? maxWy - by : 15
                const lz0 = minWz > bz ? minWz - bz : 0
                const lz1 = maxWz < bz + 15 ? maxWz - bz : 15
                for (let lx = lx0; lx <= lx1; lx++) {
                  const wx = bx + lx, dx = wx - px, dx2 = dx * dx
                  for (let ly = ly0; ly <= ly1; ly++) {
                    const wy = by + ly, dy = wy - py, dxy2 = dx2 + dy * dy
                    if (dxy2 > maxDistSq) continue
                    const baseIdx = (ly << 8) | lx
                    for (let lz = lz0; lz <= lz1; lz++) {
                      const sv = raw.get(baseIdx | (lz << 4))
                      if (sv < minS || sv > maxS || (!contiguous && table[sv - minS] !== 1)) continue
                      const wz = bz + lz, dz = wz - pz
                      const d2 = dxy2 + dz * dz
                      if (d2 <= maxDistSq && (intDist || Math.sqrt(d2) <= maxDistance)) {
                        blocks.push(new Vec3(wx, wy, wz))
                      }
                    }
                  }
                }
              } else {
                return bot.findBlocks(options)
              }
            }
          }
          visitedSections.add(vKey)
        }
      }
    }
    if (startedLayer !== it.apothem && blocks.length >= count) {
      break
    }
    startedLayer = it.apothem
    next = it.next()
  }

  if (blocks.length > 1) {
    blocks.sort((a, b) => {
      const da = (a.x - px) * (a.x - px) + (a.y - py) * (a.y - py) + (a.z - pz) * (a.z - pz)
      const db = (b.x - px) * (b.x - px) + (b.y - py) * (b.y - py) + (b.z - pz) * (b.z - pz)
      return da - db
    })
  }
  return blocks.length > count ? blocks.slice(0, count) : blocks
}

function findBlock (bot, options) {
  if (!options || options.useExtraInfo || !canFastScan(bot)) return bot.findBlock(options)
  const blocks = findBlocks(bot, options)
  if (!blocks.length) return null
  return bot.blockAt(blocks[0])
}

// Fast drop-in wrappers for S.furnaceNear(r) and S.knownTable(r) that preserve any mock/override on S.
function furnaceNear (S, r = 4.5) {
  const bot = S && S.bot
  if (bot && canFastScan(bot) && isStockSkillScan(S.furnaceNear, 'furnace')) {
    return findBlock(bot, { matching: blockIds(bot, 'furnace'), maxDistance: r }) || null
  }
  return S.furnaceNear(r)
}

function knownTable (S, r = 40) {
  const bot = S && S.bot
  if (bot && canFastScan(bot) && isStockSkillScan(S.knownTable, 'table')) {
    return findBlock(bot, { matching: blockIds(bot, 'crafting_table'), maxDistance: r }) || null
  }
  return S.knownTable(r)
}

// Spatial grid (cell size 3) for O(N) exact torch-spacing pair detection (Chebyshev distance <= 2).
function bucketKey (bx, by, bz) {
  return `${bx},${by},${bz}`
}

function hasTorchPair (ts) {
  if (ts.length < 2) return false
  const buckets = new Map()
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i]
    const bx = Math.floor(t.x / 3)
    const by = Math.floor(t.y / 3)
    const bz = Math.floor(t.z / 3)
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const list = buckets.get(bucketKey(bx + dx, by + dy, bz + dz))
          if (!list) continue
          for (let j = 0; j < list.length; j++) {
            const o = list[j]
            if (!(t.x === o.x && t.y === o.y && t.z === o.z) &&
                Math.abs(t.x - o.x) <= 2 && Math.abs(t.y - o.y) <= 2 && Math.abs(t.z - o.z) <= 2) {
              return true
            }
          }
        }
      }
    }
    const k = bucketKey(bx, by, bz)
    let arr = buckets.get(k)
    if (!arr) { arr = []; buckets.set(k, arr) }
    arr.push(t)
  }
  return false
}

function findTorchPairs (ts) {
  if (ts.length < 2) return []
  const buckets = new Map()
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i]
    const k = bucketKey(Math.floor(t.x / 3), Math.floor(t.y / 3), Math.floor(t.z / 3))
    let arr = buckets.get(k)
    if (!arr) { arr = []; buckets.set(k, arr) }
    arr.push(t)
  }
  const out = []
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i]
    const bx = Math.floor(t.x / 3)
    const by = Math.floor(t.y / 3)
    const bz = Math.floor(t.z / 3)
    let n = 0
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const list = buckets.get(bucketKey(bx + dx, by + dy, bz + dz))
          if (!list) continue
          for (let j = 0; j < list.length; j++) {
            const o = list[j]
            if (!(t.x === o.x && t.y === o.y && t.z === o.z) &&
                Math.abs(t.x - o.x) <= 2 && Math.abs(t.y - o.y) <= 2 && Math.abs(t.z - o.z) <= 2) {
              n++
            }
          }
        }
      }
    }
    if (n) out.push({ t, n })
  }
  return out.sort((a, b) => b.n - a.n)
}

function blockStateRange (bot, name) {
  const b = bot && bot.registry && bot.registry.blocksByName && bot.registry.blocksByName[name]
  if (!b || typeof b.minStateId !== 'number' || typeof b.maxStateId !== 'number') return null
  return { min: b.minStateId, max: b.maxStateId }
}

function isStateInRangeAt (bot, x, y, z, min, max) {
  const col = bot.world.getColumn(x >> 4, z >> 4)
  if (!col) return false
  POINT_SCRATCH.x = x & 15; POINT_SCRATCH.y = y; POINT_SCRATCH.z = z & 15
  const sv = col.getBlockStateId(POINT_SCRATCH)
  return sv >= min && sv <= max
}

// Fast 4-horizontal-neighbor check for a contiguous stateId range (e.g. sweet_berry_bush)
// with zero Block/Vec3 allocations and O(palette) section skip for interior cells.
function hasAdjacentStateInRange (bot, x, y, z, min, max) {
  const lx = x & 15
  const lz = z & 15
  if (lx > 0 && lx < 15 && lz > 0 && lz < 15) {
    const col = bot.world.getColumn(x >> 4, z >> 4)
    if (!col || !Array.isArray(col.sections) || typeof col.minY !== 'number') return false
    const sec = col.sections[(y - col.minY) >> 4]
    if (!sec || !sec.data) return false
    const pal = sec.palette
    if (pal === undefined && typeof sec.data.value === 'number' && !sec.data.data) {
      const sv = sec.data.value
      return sv >= min && sv <= max
    }
    if (Array.isArray(pal)) {
      let hasAny = false
      for (let i = 0; i < pal.length; i++) {
        const sv = pal[i]
        if (sv >= min && sv <= max) { hasAny = true; break }
      }
      if (!hasAny) return false
    }
    const ly = (y - col.minY) & 15
    const base = (ly << 8) | (lz << 4) | lx
    const sd = sec.data
    let sv = sd.get(base + 1)
    if (sv >= min && sv <= max) return true
    sv = sd.get(base - 1)
    if (sv >= min && sv <= max) return true
    sv = sd.get(base + 16)
    if (sv >= min && sv <= max) return true
    sv = sd.get(base - 16)
    return sv >= min && sv <= max
  }
  return isStateInRangeAt(bot, x + 1, y, z, min, max) ||
    isStateInRangeAt(bot, x - 1, y, z, min, max) ||
    isStateInRangeAt(bot, x, y, z + 1, min, max) ||
    isStateInRangeAt(bot, x, y, z - 1, min, max)
}

module.exports = {
  canFastScan,
  isStockSBlock,
  blockIds,
  blockStateRange,
  isStateInRangeAt,
  hasAdjacentStateInRange,
  findBlocks,
  findBlock,
  furnaceNear,
  knownTable,
  hasTorchPair,
  findTorchPairs
}
