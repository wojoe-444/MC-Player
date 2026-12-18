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

const STOCK = new WeakMap()
const SKILLS = new WeakMap()
let pluginSource, worldProto
try {
  pluginSource = Function.prototype.toString.call(require('mineflayer/lib/plugins/blocks'))
  worldProto = require('prismarine-world/src/worldsync').prototype
} catch {}
const REGISTRY_CACHE = new WeakMap()
const ID_ARRAY_MATCHER = new WeakMap()
const POINT_SCRATCH = new Vec3(0, 0, 0)

// Check the entire installed function, not a substring a wrapper could share.
// The verdict depends only on the function's own source text, which never changes, so it is kept on the function under a
// non-enumerable symbol (one property load: the pathfinder asks ~100k times a search), or in STOCK if the function is frozen.
const STOCK_TAG = Symbol('fastscan.stockReader')
// verdicts are these literal (interned) strings, so the per-call comparison is a pointer compare
const STOCK_WANT = { findBlocks: '=>findBlocks', blockAt: 'function blockAt', findBlock: 'function findBlock' }
function stockVerdict (fn) {
  const src = Function.prototype.toString.call(fn)
  if (src.startsWith('(options) =>')) return pluginSource.includes('bot.findBlocks = ' + src) ? STOCK_WANT.findBlocks : ''
  const m = /^function (\w+) \(/.exec(src)
  return m && m[1] !== 'findBlocks' && Object.prototype.hasOwnProperty.call(STOCK_WANT, m[1]) && pluginSource.includes(src) ? STOCK_WANT[m[1]] : ''
}
function stockReader (fn, name) {
  if (typeof fn !== 'function' || !pluginSource) return false
  let v = fn[STOCK_TAG]
  if (v === undefined) {
    v = STOCK.get(fn)
    if (v === undefined) {
      v = stockVerdict(fn)
      try { Object.defineProperty(fn, STOCK_TAG, { value: v }) } catch { STOCK.set(fn, v) }
    }
  }
  return v !== '' && v === STOCK_WANT[name]
}

function registerSkills (S) {
  SKILLS.set(S, { block: S.block, furnace: S.furnaceNear, table: S.knownTable, ids: S.blockIds })
}

function isStockSBlock (S) {
  return SKILLS.has(S) && SKILLS.get(S).block === S.block
}

function canFastScan (bot) {
  if (!OctahedronIterator || !bot || bot._disableFastScan) return false
  const w = bot.world
  if (!w || typeof w.getColumn !== 'function') return false
  if (!worldProto || Object.getPrototypeOf(w) !== worldProto || w.getBlock !== worldProto.getBlock ||
      w.getColumn !== worldProto.getColumn || w.getColumnAt !== worldProto.getColumnAt) return false
  const g = bot.game
  if (!g || typeof g.minY !== 'number' || typeof g.height !== 'number') return false
  const reg = bot.registry
  if (!reg || !Array.isArray(reg.blocksArray) || !reg.blocks) return false
  return stockReader(bot.findBlocks, 'findBlocks') && stockReader(bot.blockAt, 'blockAt')
}

// The subset of canFastScan a single-cell read depends on (stock world reads and a stock bot.blockAt, not disabled): the
// pathfinder hooks ask it for every cell they look at, so it skips the findBlocks/registry/game checks only a scan needs.
function canFastBlockRead (bot) {
  if (!bot || !worldProto || bot._disableFastScan) return false
  const w = bot.world
  if (!w || Object.getPrototypeOf(w) !== worldProto || w.getBlock !== worldProto.getBlock ||
      w.getColumn !== worldProto.getColumn || w.getColumnAt !== worldProto.getColumnAt) return false
  const fn = bot.blockAt
  if (typeof fn !== 'function') return false
  return fn[STOCK_TAG] === STOCK_WANT.blockAt || stockReader(fn, 'blockAt')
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
  return out.slice()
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
    if (byReg && byReg.registry === registry && byReg.ids.length === matching.length && byReg.ids.every((id, i) => id === matching[i])) return byReg.matcher
    const m = buildStateMatcher(registry, matching)
    if (m) ID_ARRAY_MATCHER.set(matching, { registry, ids: matching.slice(), matcher: m })
    return m
  }
  return null
}

let sharedPalMask = new Uint8Array(256)

// ---- word-at-a-time palette section scan (#771) ----
// An IndirectPaletteContainer section stores 4096 palette indices in a BitArrayNoSpan. With 4 or 8 bits per value a 32-bit
// word holds 8 or 4 whole values, so one exact SWAR zero-lane test per word ((x - lo) & ~x & hi is nonzero iff some lane of
// x is zero) on x = word ^ (target repeated in every lane) says whether that word holds the target index at all. Most words
// of a section with a torch in it hold no torch: 8 cells are ruled out per test instead of one BitArray.get per cell.
// Matching cells are emitted in the stock loop order (lx, then ly, then lz), so findBlocks' result is unchanged.
let BIT_ARRAY_NO_SPAN_GET = null
try { BIT_ARRAY_NO_SPAN_GET = require('prismarine-chunk/src/pc/common/BitArrayNoSpan').prototype.get } catch {}
const SWAR_PATTERNS = new Int32Array(8)
let swarKeys = new Int32Array(256)
const swarMarks = new Int32Array(4096)
let swarStamp = 0
let swarEnabled = true // tests compare against the per-cell loops with it off
function swarSectionScan (raw, matchCount, plen, lx0, lx1, ly0, ly1, lz0, lz1, bx, by, bz, px, py, pz, maxDistSq, intDist, maxDistance, blocks) {
  if (!swarEnabled || !BIT_ARRAY_NO_SPAN_GET || !raw || raw.get !== BIT_ARRAY_NO_SPAN_GET) return false
  const bpv = raw.bitsPerValue
  if (bpv !== 4 && bpv !== 8) return false
  const data = raw.data
  const lanes = 32 / bpv
  const words = 4096 / lanes
  if (!(data instanceof Uint32Array) || data.length < words || raw.valuesPerLong !== 64 / bpv || raw.valueMask !== (1 << bpv) - 1) return false
  const mask = (1 << bpv) - 1
  const lo = bpv === 4 ? 0x11111111 : 0x01010101
  const hi = bpv === 4 ? 0x88888888 : 0x80808080
  // The values a cell is kept for, exactly as the stock loops test them: one match compares to onlyIdx; several look up
  // sharedPalMask[value], which past the palette end still holds older sections' marks (only a malformed section stores
  // such a value): those marked slots are targets too, so the word test misses no cell the stock loop would keep.
  let nt = 0
  let t0 = -1
  if (matchCount === 1) {
    for (let p = 0; p < plen; p++) if (sharedPalMask[p] === 1) { t0 = p; break }
    if (t0 < 0) return false
    SWAR_PATTERNS[nt++] = Math.imul(t0, lo)
  } else {
    const end = Math.min(mask + 1, sharedPalMask.length)
    for (let p = 0; p < end; p++) {
      if (sharedPalMask[p] !== 1) continue
      if (nt === 8) return false
      SWAR_PATTERNS[nt++] = Math.imul(p, lo)
    }
    if (nt === 0) return false
  }
  let nk = 0
  for (let wi = 0; wi < words; wi++) {
    const w = data[wi] | 0
    let hit = 0
    for (let q = 0; q < nt; q++) {
      const x = w ^ SWAR_PATTERNS[q]
      if (((x - lo) & ~x & hi) !== 0) { hit = 1; break }
    }
    if (hit === 0) continue
    const base = wi * lanes
    for (let j = 0; j < lanes; j++) {
      const val = (w >>> (j * bpv)) & mask
      if (matchCount === 1 ? val !== t0 : sharedPalMask[val] !== 1) continue
      const idx = base + j
      const lx = idx & 15
      const lz = (idx >> 4) & 15
      const ly = idx >> 8
      if (lx < lx0 || lx > lx1 || ly < ly0 || ly > ly1 || lz < lz0 || lz > lz1) continue
      const dx = bx + lx - px, dy = by + ly - py, dz = bz + lz - pz
      const d2 = dx * dx + dy * dy + dz * dz
      if (d2 <= maxDistSq && (intDist || Math.sqrt(d2) <= maxDistance)) {
        if (nk === swarKeys.length) { const k2 = new Int32Array(nk * 2); k2.set(swarKeys); swarKeys = k2 }
        swarKeys[nk++] = (lx << 8) | (ly << 4) | lz
      }
    }
  }
  if (nk > 32) {
    // many matches (a stone search): order the unique keys by one sweep over the 4096 cells
    if (++swarStamp === 0x7fffffff) { swarMarks.fill(0); swarStamp = 1 }
    for (let i = 0; i < nk; i++) swarMarks[swarKeys[i]] = swarStamp
    let n = 0
    for (let k = 0; k < 4096; k++) if (swarMarks[k] === swarStamp) swarKeys[n++] = k
  } else if (nk > 1) {
    // insertion sort: few matches per section, and keys are unique
    for (let i = 1; i < nk; i++) {
      const k = swarKeys[i]
      let j = i - 1
      while (j >= 0 && swarKeys[j] > k) { swarKeys[j + 1] = swarKeys[j]; j-- }
      swarKeys[j + 1] = k
    }
  }
  for (let i = 0; i < nk; i++) {
    const k = swarKeys[i]
    blocks.push(new Vec3(bx + (k >> 8), by + ((k >> 4) & 15), bz + (k & 15)))
  }
  return true
}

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
                  if (swarSectionScan(raw, matchCount, plen, lx0, lx1, ly0, ly1, lz0, lz1, bx, by, bz, px, py, pz, maxDistSq, intDist, maxDistance, blocks)) {
                    // done: same cells, same order as the loops below
                  } else if (matchCount === 1) {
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
  if (!options || options.useExtraInfo || !canFastScan(bot) || !stockReader(bot.findBlock, 'findBlock')) return bot.findBlock(options)
  const blocks = findBlocks(bot, options)
  if (!blocks.length) return null
  return bot.blockAt(blocks[0])
}

// Fast drop-in wrappers for S.furnaceNear(r) and S.knownTable(r) that preserve any mock/override on S.
// Same answer as S.furnaceNear: the nearest furnace that S.furnaceBanned does not name (one a walk could not reach, banned for 10 minutes
// by S.ensureFurnace). Only a banned nearest furnace costs the wider scan.
function furnaceNear (S, r = 4.5) {
  const bot = S && S.bot
  if (bot && canFastScan(bot) && SKILLS.get(S)?.furnace === S.furnaceNear && SKILLS.get(S)?.ids === S.blockIds) {
    const matching = blockIds(bot, 'furnace')
    const first = findBlock(bot, { matching, maxDistance: r })
    const banned = typeof S.furnaceBanned === 'function' ? S.furnaceBanned : null
    if (!first || !banned || !banned(first.position)) return first || null
    for (const p of findBlocks(bot, { matching, maxDistance: r, count: 32 })) if (!banned(p)) return bot.blockAt(p) || null
    return null
  }
  return S.furnaceNear(r)
}

// Same answer as S.knownTable: the nearest crafting table that S.tableBanned does not name (a table a walk could not reach, banned for
// 10 minutes by S.ensureTable). Only a banned nearest table costs the wider scan.
function knownTable (S, r = 40) {
  const bot = S && S.bot
  if (bot && canFastScan(bot) && SKILLS.get(S)?.table === S.knownTable && SKILLS.get(S)?.ids === S.blockIds) {
    const matching = blockIds(bot, 'crafting_table')
    const first = findBlock(bot, { matching, maxDistance: r })
    const banned = typeof S.tableBanned === 'function' ? S.tableBanned : null
    if (!first || !banned || !banned(first.position)) return first || null
    for (const p of findBlocks(bot, { matching, maxDistance: r, count: 32 })) if (!banned(p)) return bot.blockAt(p) || null
    return null
  }
  return S.knownTable(r)
}

// Spatial grid (cell size 3) for O(N) exact torch-spacing pair detection (Chebyshev distance <= 2).
function bucketKey (bx, by, bz) {
  return `${bx},${by},${bz}`
}

// Bucket keys as one integer when every bucket (and its neighbours) lies within 500 buckets of the first one on each axis
// (always, for the torches within 48 of home): no string per lookup. Same buckets, same pair test, same answer.
function packedBucketBase (ts) {
  const t0 = ts[0]
  const b0x = Math.floor(t0.x / 3), b0y = Math.floor(t0.y / 3), b0z = Math.floor(t0.z / 3)
  if (!Number.isInteger(b0x) || !Number.isInteger(b0y) || !Number.isInteger(b0z)) return null
  for (let i = 1; i < ts.length; i++) {
    const t = ts[i]
    const ox = Math.floor(t.x / 3) - b0x, oy = Math.floor(t.y / 3) - b0y, oz = Math.floor(t.z / 3) - b0z
    if (!(ox >= -500 && ox <= 500 && oy >= -500 && oy <= 500 && oz >= -500 && oz <= 500)) return null
  }
  return { b0x, b0y, b0z }
}

function hasTorchPair (ts) {
  if (ts.length < 2) return false
  const base = packedBucketBase(ts)
  if (base) {
    const { b0x, b0y, b0z } = base
    const buckets = new Map()
    for (let i = 0; i < ts.length; i++) {
      const t = ts[i]
      const bx = Math.floor(t.x / 3) - b0x + 512
      const by = Math.floor(t.y / 3) - b0y + 512
      const bz = Math.floor(t.z / 3) - b0z + 512
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dz = -1; dz <= 1; dz++) {
            const list = buckets.get((bx + dx) * 1048576 + (by + dy) * 1024 + (bz + dz))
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
      const k = bx * 1048576 + by * 1024 + bz
      let arr = buckets.get(k)
      if (!arr) { arr = []; buckets.set(k, arr) }
      arr.push(t)
    }
    return false
  }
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

// ---- exact pathfinder Movements.getBlock without full Block construction (#771) ----
// Movements.getBlock is called ~100k times per A* search (each node asks for its whole neighbourhood),
// and stock Movements.getBlock -> bot.blockAt -> WorldSync.getBlock -> ChunkColumn.getBlock ->
// Block.fromStateId rebuilds the same registry-derived fields each time. This path reads every
// world input live on every call (column, stateId, biome, block light, sky light, block entity,
// position): nothing about the world is cached. It only reuses what the Block constructor derives
// from the registry for one stateId (name, shapes, hardness, ...), verified field by field against
// two real constructions, and builds a fresh object with the same prototype and key order.
// Any non-stock piece (world, column, Block class, blockAt, Movements.getBlock) falls back to the
// stock call.
const BLOCK_KEYS = ['type', 'metadata', 'light', 'skyLight', 'biome', 'position', 'stateId', 'computedStates', 'name', 'hardness',
  'displayName', 'shapes', 'boundingBox', 'transparent', 'diggable', 'material', 'harvestTools', 'drops', '_properties', 'isWaterlogged']
const PER_INSTANCE = new Set(['light', 'skyLight', 'biome', 'position', 'computedStates', '_properties'])
const SHARED_KEYS = BLOCK_KEYS.filter(k => !PER_INSTANCE.has(k))
const norm = (s) => String(s).replace(/\s+/g, ' ').trim()
const fnSource = (fn) => { try { return Function.prototype.toString.call(fn) } catch { return '' } }
const readSource = (mod) => { try { return require('fs').readFileSync(require.resolve(mod), 'utf8') } catch { return null } }
const SRC_CHUNK_118 = readSource('prismarine-chunk/src/pc/1.18/ChunkColumn')
const SRC_CHUNK_COMMON = readSource('prismarine-chunk/src/pc/common/CommonChunkColumn')
const SRC_BLOCK = readSource('prismarine-block')
const SRC_PF_MOVEMENTS = readSource('mineflayer-pathfinder/lib/movements')
const EXPECT_COL_GET_BLOCK = norm(`getBlock (pos) {
      const stateId = this.getBlockStateId(pos)
      const biome = this.getBiome(pos)
      const block = Block.fromStateId(stateId, biome)
      block.light = this.getBlockLight(pos)
      block.skyLight = this.getSkyLight(pos)
      block.entity = this.getBlockEntity(pos)
      return block
    }`)
const EXPECT_COL_GET_BLOCK_ENTITY = norm(`getBlockEntity (pos) {
    return this.blockEntities[posKey(pos)]
  }`)
const EXPECT_FROM_STATE_ID = norm(`fromStateId (stateId, biomeId) {
      // 1.13+: metadata is completely removed and only block state IDs are used
      if (usesBlockStates) {
        return new Block(undefined, biomeId, 0, stateId)
      } else {
        return new Block(stateId >> 4, biomeId, stateId & 15, stateId)
      }
    }`)
const EXPECT_PF_GET_BLOCK = norm(`getBlock (pos, dx, dy, dz) {
    const b = pos ? this.bot.blockAt(new Vec3(pos.x + dx, pos.y + dy, pos.z + dz), false) : null
    if (!b) {
      return {
        replaceable: false,
        canFall: false,
        safe: false,
        physical: false,
        liquid: false,
        climbable: false,
        height: dy,
        openable: false
      }
    }
    b.climbable = this.climbables.has(b.type)
    b.safe = (b.boundingBox === 'empty' || b.climbable || this.carpets.has(b.type)) && !this.blocksToAvoid.has(b.type)
    b.physical = b.boundingBox === 'block' && !this.fences.has(b.type)
    b.replaceable = this.replaceables.has(b.type) && !b.physical
    b.liquid = this.liquids.has(b.type)
    b.height = pos.y + dy
    b.canFall = this.gravityBlocks.has(b.type)
    b.openable = this.openable.has(b.type)

    for (const shape of b.shapes) {
      b.height = Math.max(b.height, pos.y + dy + shape[4])
    }
    return b
  }`)
const EXPECT_PF_NUM_ENTITIES = norm([
  'getNumEntitiesAt (pos, dx, dy, dz) {',
  '  if (this.allowEntityDetection === false) return 0',
  '  if (!pos) return 0',
  '  const y = pos.y + dy',
  '  const x = pos.x + dx',
  '  const z = pos.z + dz',
  '  return this.entityIntersections[`${x},${y},${z}`] ?? 0',
  '}'
].join(' '))
const isStockSource = (fn, fileSrc, expect) => {
  if (typeof fn !== 'function' || !fileSrc) return false
  const s = fnSource(fn)
  return norm(s) === expect && fileSrc.includes(s)
}
// The Vec3 class the stock pathfinder allocates (block.position = that Vec3's floored()).
let PFVec3 = Vec3
try { PFVec3 = require(require.resolve('vec3', { paths: [require('path').dirname(require.resolve('mineflayer-pathfinder/lib/movements'))] })).Vec3 } catch {}

const PF_STOCK = new WeakMap()
function isStockPathfinderGetBlock (fn) {
  if (typeof fn !== 'function') return false
  let ok = PF_STOCK.get(fn)
  if (ok === undefined) { ok = isStockSource(fn, SRC_PF_MOVEMENTS, EXPECT_PF_GET_BLOCK); PF_STOCK.set(fn, ok) }
  return ok
}

// Stock Movements.getNumEntitiesAt(pos, dx, dy, dz), exactly. The pathfinder asks it for nearly every neighbour cell and
// builds a 'x,y,z' string key each time; with no entity in the collision index (no enumerable key, own or inherited) the
// lookup is undefined and the answer 0 without building the key. undefined: the caller must run origFn itself.
const PF_NUM_STOCK = new WeakMap()
function movementsNumEntitiesAt (mv, pos, origFn) {
  let ok = PF_NUM_STOCK.get(origFn)
  if (ok === undefined) { ok = isStockSource(origFn, SRC_PF_MOVEMENTS, EXPECT_PF_NUM_ENTITIES); if (typeof origFn === 'function') PF_NUM_STOCK.set(origFn, ok) }
  if (!ok) return undefined
  if (mv.allowEntityDetection === false) return 0
  if (!pos) return 0
  const m = mv.entityIntersections
  if (m === null || typeof m !== 'object') return undefined
  for (const _ in m) return undefined // eslint-disable-line no-unreachable-loop
  return 0
}

const COL_INFO = new WeakMap() // ChunkColumn prototype -> { getBlock, getBlockEntity, Ctor, from, Fast, templates, biomes } | null
let lastColProto = null, lastColInfo = null
function columnInfo (col) {
  const P = Object.getPrototypeOf(col)
  if (!P) return null
  if (P === lastColProto) return lastColInfo
  let info = COL_INFO.get(P)
  if (info === undefined) {
    info = null
    try {
      const gb = P.getBlock
      if (isStockSource(gb, SRC_CHUNK_118, EXPECT_COL_GET_BLOCK)) {
        const gbe = P.getBlockEntity
        // learn this column class's Block class from one real block (the class is closure-private)
        const b0 = gb.call(col, new Vec3(0, typeof col.minY === 'number' ? col.minY : 0, 0))
        const Ctor = b0 && b0.constructor
        if (typeof Ctor === 'function' && Object.getPrototypeOf(b0) === Ctor.prototype &&
            isStockSource(Ctor.fromStateId, SRC_BLOCK, EXPECT_FROM_STATE_ID)) {
          const Fast = function () {}
          Fast.prototype = Ctor.prototype
          info = {
            getBlock: gb,
            getBlockEntity: isStockSource(gbe, SRC_CHUNK_COMMON, EXPECT_COL_GET_BLOCK_ENTITY) ? gbe : null,
            Ctor,
            from: Ctor.fromStateId,
            Fast,
            templates: new Map(),
            biomes: new Map()
          }
        }
      }
    } catch { info = null }
    COL_INFO.set(P, info)
  }
  lastColProto = P; lastColInfo = info
  return info
}

const isPlainEmpty = (o) => !!o && typeof o === 'object' && Object.getPrototypeOf(o) === Object.prototype && Reflect.ownKeys(o).length === 0
function plainDataKeys (o) {
  if (!o || typeof o !== 'object') return null
  const P = Object.getPrototypeOf(o)
  if (P !== Object.prototype && P !== null) return null
  const keys = Reflect.ownKeys(o)
  for (const k of keys) {
    if (typeof k !== 'string') return null
    const d = Object.getOwnPropertyDescriptor(o, k)
    if (!d || !('value' in d) || !d.enumerable || !d.writable || !d.configurable) return null
  }
  return keys
}

// Registry-derived fields of one stateId (static data: never world state). null: build it the stock way.
function blockTemplate (info, stateId) {
  let t = info.templates.get(stateId)
  if (t !== undefined) return t
  t = null
  try {
    const a = info.from.call(info.Ctor, stateId, 0)
    const b = info.from.call(info.Ctor, stateId, 1)
    const ka = plainDataKeys(Object.assign(Object.create(null), a)) && Reflect.ownKeys(a)
    const kb = Reflect.ownKeys(b)
    let ok = !!ka && ka.length === BLOCK_KEYS.length && kb.length === BLOCK_KEYS.length &&
      Object.getPrototypeOf(a) === info.Ctor.prototype && Object.getPrototypeOf(b) === info.Ctor.prototype &&
      a.stateId === stateId && a.light === 0 && a.skyLight === 0 && a.position === null &&
      isPlainEmpty(a.computedStates) && isPlainEmpty(b.computedStates) && a.computedStates !== b.computedStates &&
      a._properties !== b._properties
    for (let i = 0; ok && i < BLOCK_KEYS.length; i++) {
      const k = BLOCK_KEYS[i]
      const da = Object.getOwnPropertyDescriptor(a, k)
      if (ka[i] !== k || kb[i] !== k || !da || !('value' in da) || !da.enumerable || !da.writable || !da.configurable) ok = false
      else if (!PER_INSTANCE.has(k) && (!Object.is(a[k], b[k]) || typeof a[k] === 'function')) ok = false
    }
    let propKeys = null
    if (ok) {
      propKeys = plainDataKeys(a._properties)
      const pb = plainDataKeys(b._properties)
      ok = !!propKeys && !!pb && pb.length === propKeys.length && Object.getPrototypeOf(a._properties) === Object.prototype &&
        propKeys.every((k, i) => pb[i] === k && Object.is(a._properties[k], b._properties[k]) && (a._properties[k] === null || typeof a._properties[k] !== 'object') && typeof a._properties[k] !== 'function')
    }
    if (ok) {
      t = {
        type: a.type,
        metadata: a.metadata,
        stateId: a.stateId,
        name: a.name,
        hardness: a.hardness,
        displayName: a.displayName,
        shapes: a.shapes,
        boundingBox: a.boundingBox,
        transparent: a.transparent,
        diggable: a.diggable,
        material: a.material,
        harvestTools: a.harvestTools,
        drops: a.drops,
        isWaterlogged: a.isWaterlogged,
        propKeys,
        propVals: propKeys.map(k => a._properties[k])
      }
    }
  } catch { t = null }
  if (info.templates.size < 65536) info.templates.set(stateId, t)
  return t
}

// The Biome a real Block gets for a biome id (static registry data, never world state). prismarine-biome returns either
// the registry's shared object for the id, or a fresh { ...emptyBiome, id } per Block (1.21.6 through prismarine-block):
// { shared } reuses the one object, { keys, vals } builds a fresh plain copy per Block, null builds the stock way.
function biomeFor (info, id) {
  let o = info.biomes.get(id)
  if (o === undefined) {
    o = null
    try {
      const x = info.from.call(info.Ctor, 0, id).biome
      const y = info.from.call(info.Ctor, 0, id).biome
      if (x && typeof x === 'object' && x === y) o = { shared: x, keys: null, vals: null, literal: false }
      else if (x && y && x !== y) {
        const kx = plainDataKeys(x), ky = plainDataKeys(y)
        if (kx && ky && Object.getPrototypeOf(x) === Object.prototype && Object.getPrototypeOf(y) === Object.prototype &&
            kx.length === ky.length && kx.every((k, i) => ky[i] === k && Object.is(x[k], y[k]) && (x[k] === null || typeof x[k] !== 'object') && typeof x[k] !== 'function')) {
          o = { shared: null, keys: kx, vals: kx.map(k => x[k]), literal: kx.join(',') === EMPTY_BIOME_KEYS }
        }
      }
    } catch { o = null }
    if (info.biomes.size < 4096) info.biomes.set(id, o)
  }
  return o
}
const EMPTY_BIOME_KEYS = 'color,height,name,rainfall,temperature,id'
const makeBiome = (bi) => {
  if (bi.shared !== null) return bi.shared
  const v = bi.vals
  // prismarine-biome's { ...emptyBiome, id }: an object literal with the same keys in the same order
  if (bi.literal) return { color: v[0], height: v[1], name: v[2], rainfall: v[3], temperature: v[4], id: v[5] }
  const o = {}
  const k = bi.keys
  for (let i = 0; i < k.length; i++) o[k[i]] = v[i]
  return o
}

const COL_POINT = new Vec3(0, 0, 0)
const LOCAL_POINT = new Vec3(0, 0, 0)
// bot.blockAt(new Vec3(x, y, z), false) for a stock world; undefined: use the stock call.
function blockAtNoExtra (bot, x, y, z) {
  const w = bot.world
  COL_POINT.x = x; COL_POINT.y = y; COL_POINT.z = z
  const col = w.getColumnAt(COL_POINT)
  if (!col) return undefined
  const info = columnInfo(col)
  if (!info || col.getBlock !== info.getBlock || info.Ctor.fromStateId !== info.from) return undefined
  const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z)
  LOCAL_POINT.x = fx & 15; LOCAL_POINT.y = fy; LOCAL_POINT.z = fz & 15
  const stateId = col.getBlockStateId(LOCAL_POINT)
  const t = blockTemplate(info, stateId)
  if (!t) return undefined
  const bi = biomeFor(info, col.getBiome(LOCAL_POINT))
  if (!bi) return undefined
  const light = col.getBlockLight(LOCAL_POINT)
  const skyLight = col.getSkyLight(LOCAL_POINT)
  let entity
  const be = col.blockEntities
  if (info.getBlockEntity !== null && col.getBlockEntity === info.getBlockEntity && be && typeof be === 'object') {
    // stock getBlockEntity is this.blockEntities[`${x},${y},${z}`]: with no key in the object (own or inherited) it is undefined
    let any = false
    for (const _ in be) { any = true; break } // eslint-disable-line no-unreachable-loop
    entity = any ? col.getBlockEntity(LOCAL_POINT) : undefined
  } else {
    entity = col.getBlockEntity(LOCAL_POINT)
  }
  const b = new info.Fast()
  b.type = t.type
  b.metadata = t.metadata
  b.light = light
  b.skyLight = skyLight
  b.biome = makeBiome(bi)
  b.position = new PFVec3(fx, fy, fz)
  b.stateId = t.stateId
  b.computedStates = {}
  b.name = t.name
  b.hardness = t.hardness
  b.displayName = t.displayName
  b.shapes = t.shapes
  b.boundingBox = t.boundingBox
  b.transparent = t.transparent
  b.diggable = t.diggable
  b.material = t.material
  b.harvestTools = t.harvestTools
  b.drops = t.drops
  const pk = t.propKeys
  const props = {}
  if (pk.length) { const pv = t.propVals; for (let i = 0; i < pk.length; i++) props[pk[i]] = pv[i] }
  b._properties = props
  b.isWaterlogged = t.isWaterlogged
  b.entity = entity
  return b
}

// Stock mineflayer-pathfinder Movements.getBlock(pos, dx, dy, dz), exactly, for a stock bot/world/pathfinder.
// undefined: the caller must run origGetBlock itself.
function movementsGetBlock (mv, pos, dx, dy, dz, origGetBlock) {
  if (!pos || !isStockPathfinderGetBlock(origGetBlock)) return undefined
  const bot = mv.bot
  if (!canFastBlockRead(bot)) return undefined
  const b = blockAtNoExtra(bot, pos.x + dx, pos.y + dy, pos.z + dz)
  if (!b) return undefined
  b.climbable = mv.climbables.has(b.type)
  b.safe = (b.boundingBox === 'empty' || b.climbable || mv.carpets.has(b.type)) && !mv.blocksToAvoid.has(b.type)
  b.physical = b.boundingBox === 'block' && !mv.fences.has(b.type)
  b.replaceable = mv.replaceables.has(b.type) && !b.physical
  b.liquid = mv.liquids.has(b.type)
  b.height = pos.y + dy
  b.canFall = mv.gravityBlocks.has(b.type)
  b.openable = mv.openable.has(b.type)

  const shapes = b.shapes // a registry array (verified by blockTemplate): same order as for...of
  for (let i = 0; i < shapes.length; i++) {
    b.height = Math.max(b.height, pos.y + dy + shapes[i][4])
  }
  return b
}

module.exports = {
  canFastScan,
  canFastBlockRead,
  registerSkills,
  isStockSBlock,
  blockIds,
  blockStateRange,
  isStateInRangeAt,
  hasAdjacentStateInRange,
  blockAtNoExtra,
  movementsGetBlock,
  movementsNumEntitiesAt,
  isStockPathfinderGetBlock,
  findBlocks,
  findBlock,
  furnaceNear,
  knownTable,
  hasTorchPair,
  findTorchPairs,
  // tests only: run findBlocks' per-cell section loops instead of the word-at-a-time scan
  _setSwarScan (on) { swarEnabled = !!on }
}
