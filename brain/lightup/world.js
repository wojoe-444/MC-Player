// brain/lightup/world.js: adapts a mineflayer bot to the `world` interface of plan.js (see there). Reads the block data the client already holds for the loaded
// chunks, plus block light from brain/autopilot/light.js (the server's own light data is scrambled on this build, so light is flooded from the visible sources).
//
// Speed (2026-12-17): every read used to rebuild a string key to find its chunk column. On a stock, unmodified Prismarine WorldSync the column lookups,
// per-state flags, light costs and sky tops are now cached, and every cache is dropped by the world's own events (blockUpdate, chunkColumnLoad,
// chunkColumnUnload) the moment a block or a column changes, so nothing goes stale across a yield (#629). Any custom or overridden world, or a light
// object `L` that is not the stock brain/autopilot/light.js one, takes the old uncached path.
'use strict'
const { DENY } = require('../lighting/torches')
const makeLight = require('../autopilot/light')
const { NOFLOOR } = makeLight

const LIQUID = /^(water|lava|bubble_column)$/
const PASS_EXTRA = /^(ladder|scaffolding|.*_door|.*_trapdoor|.*_fence_gate)$/
const LIGHT_SEE_THROUGH = /leaves|glass|ice|slab|stairs/            // brain/autopilot/light.js cost(): the same test, kept in step by test/lightup-opt.test.js

// per-state flag bits (bit 0 = computed)
const F_DONE = 1, F_OPEN = 2, F_PASS = 4, F_FLOOR = 8, F_TORCH = 16
const MAX_TAB = 1 << 20

// ------------------------------------------------------------------ stock world detection and change tracking
let WS_PROTO = null, W_PROTO = null, WS_FNS = null, W_FNS = null
// the methods every read or write goes through, as prismarine-world ships them (captured at load, so a patched prototype is caught too)
const WS_NAMES = ['getColumn', 'getColumnAt', 'getBlockStateId', 'setColumn', 'unloadColumn', 'setBlock', 'setBlockStateId', 'setBlockType', 'setBlockData', '_emitBlockUpdate']
const W_NAMES = ['getLoadedColumn', 'getLoadedColumnAt', 'setLoadedColumn', 'setColumn', 'unloadColumn', 'forceUnloadColumn', 'setBlock', 'setBlockStateId', 'setBlockType', 'setBlockData', '_emitBlockUpdate']
try {
  WS_PROTO = require('prismarine-world/src/worldsync').prototype
  W_PROTO = require('prismarine-world/src/world')().prototype       // the module exports loader(version) => World, one class for every version
  WS_FNS = WS_NAMES.map(n => WS_PROTO[n])
  W_FNS = W_NAMES.map(n => W_PROTO[n])
  if (WS_FNS.some(f => typeof f !== 'function') || W_FNS.some(f => typeof f !== 'function')) WS_PROTO = W_PROTO = null
} catch { WS_PROTO = W_PROTO = null /* no prismarine-world: always the uncached path */ }

const hasOwnFn = (o) => { for (const k of Object.keys(o)) if (typeof o[k] === 'function') return true; return false }
// A WorldSync straight from prismarine-world with no method replaced on the instance (or on its async world): every block or column write goes through
// its setters, and those emit the events the caches listen to.
function isStockWorld(world) {
  if (!(WS_PROTO && W_PROTO && world && typeof world === 'object' &&
    Object.getPrototypeOf(world) === WS_PROTO && !hasOwnFn(world) &&
    world.async && Object.getPrototypeOf(world.async) === W_PROTO && !hasOwnFn(world.async))) return false
  for (let i = 0; i < WS_NAMES.length; i++) if (world[WS_NAMES[i]] !== WS_FNS[i]) return false
  for (let i = 0; i < W_NAMES.length; i++) if (world.async[W_NAMES[i]] !== W_FNS[i]) return false
  return true
}

// Shared across hot reloads (brain/autopilot/plan.js drops this module from the require cache): one listener set per world, ever.
const SHARED = globalThis[Symbol.for('mc-player.lightup.worldTracker')] ||
  (globalThis[Symbol.for('mc-player.lightup.worldTracker')] = { gen: 0, tracked: new WeakMap() })   // gen: global, never repeats across worlds
const tracked = SHARED.tracked                                // world -> { gen, colGen } | null
function trackWorld(world) {
  if (!world || typeof world !== 'object') return null
  let st = tracked.get(world)
  if (st !== undefined) return st && isStockWorld(world) ? st : null
  st = null
  if (isStockWorld(world)) {
    const s = { gen: ++SHARED.gen, colGen: SHARED.gen }
    const bump = () => { s.gen = ++SHARED.gen }
    const bumpCol = () => { s.gen = ++SHARED.gen; s.colGen = SHARED.gen }
    // The sync world emits for its own setters, the async world for setLoadedColumn / unload and its async setters: listen to both.
    for (const em of [world, world.async]) {
      em.on('blockUpdate', bump)
      em.on('chunkColumnLoad', bumpCol)
      em.on('chunkColumnUnload', bumpCol)
    }
    st = s
  }
  tracked.set(world, st)
  return st
}

// ------------------------------------------------------------------ stock light object detection
// The light cost of a state, exactly as brain/autopilot/light.js computes it (cost(s)). Used only when L.cost is that file's own passCost.
const lightCostOf = (b) => {
  if (!b) return 99
  if (b.boundingBox === 'block' && !b.transparent && !LIGHT_SEE_THROUGH.test(b.name)) return 99
  return Math.max(1, b.filterLight || 0)
}
let STOCK_L = null
try {
  const probe = makeLight({ registry: { blocksByStateId: [], blocksByName: {} } }, function () {})
  STOCK_L = { EMIT: probe.EMIT, costSrc: Function.prototype.toString.call(probe.cost) }
} catch { /* light.js changed shape: always call L.cost */ }
const stockLCache = new WeakMap()
function isStockLight(L) {
  if (!STOCK_L || !L || typeof L.cost !== 'function' || L.EMIT !== STOCK_L.EMIT) return false
  let ok = stockLCache.get(L.cost)
  if (ok === undefined) {
    try { ok = Function.prototype.toString.call(L.cost) === STOCK_L.costSrc } catch { ok = false }
    stockLCache.set(L.cost, ok)
  }
  return ok
}

const isInt = (v) => (v | 0) === v

// L: the object brain/autopilot/light.js makes ({ cost }); lv: the result of L.compute(...) ({ level })
function makeWorld(bot, Vec3, L, lv) {
  const reg = bot.registry
  const scratch = new Vec3(0, 0, 0)
  const localScratch = new Vec3(0, 0, 0)
  const cache = new Map()                                  // stateId -> { open, floor, torchFloor }
  let flagArr = new Uint8Array(4096)                       // stateId -> F_* bits (grown on demand)
  let costArr = new Uint8Array(4096)                       // stateId -> light cost (0 = not computed)
  const hasGetCol = !!(bot.world && typeof bot.world.getColumn === 'function')
  const zeroBlk = reg && reg.blocksByStateId && reg.blocksByStateId[0]
  const airZero = !!(zeroBlk && zeroBlk.boundingBox === 'empty' && !LIQUID.test(zeroBlk.name))
  const fastCost = isStockLight(L) && !!(reg && reg.blocksByStateId)

  // ---- column lookup: memoised only on a tracked stock world, and dropped on any column load or unload
  let memoWorld, memoSt = null, memoColGen = -1, lastCx = NaN, lastCz = NaN, lastCol = null
  const colMap = new Map()
  const syncMemo = () => {
    const wd = bot.world
    if (wd !== memoWorld) {
      memoWorld = wd; memoSt = trackWorld(wd); memoColGen = memoSt ? memoSt.colGen : -1
      colMap.clear(); lastCx = NaN; lastCz = NaN; lastCol = null
    } else if (memoSt && memoSt.colGen !== memoColGen) {
      if (!isStockWorld(wd)) memoSt = null
      memoColGen = memoSt ? memoSt.colGen : -1
      colMap.clear(); lastCx = NaN; lastCz = NaN; lastCol = null
    }
    return memoSt
  }
  const getCol = (x, z) => {
    // A scan yields between cells. Reacquire the column after unload or replacement.
    if (!hasGetCol) return true
    const cx = x >> 4, cz = z >> 4
    if (syncMemo()) {
      if (cx === lastCx && cz === lastCz) return lastCol
      const small = cx > -1048576 && cx < 1048576 && cz > -1048576 && cz < 1048576
      const k = small ? cx * 2097152 + cz : 0
      let col = small ? colMap.get(k) : undefined
      if (col === undefined) {
        try { col = bot.world.getColumn(cx, cz) || null } catch { col = null }
        if (small) colMap.set(k, col)
      }
      lastCx = cx; lastCz = cz; lastCol = col
      return col
    }
    try { return bot.world.getColumn(cx, cz) || null } catch { return null }
  }
  const loaded = (x, z) => !!getCol(x, z)

  const sidAt = (x, y, z, col = getCol(x, z)) => {
    if (!col) return null
    if (col && col !== true && typeof col.getBlockStateId === 'function') {
      localScratch.x = x & 15; localScratch.y = y; localScratch.z = z & 15
      try { return col.getBlockStateId(localScratch) } catch { return null }
    }
    scratch.x = x; scratch.y = y; scratch.z = z
    try { return bot.world.getBlockStateId(scratch) } catch { return null }
  }

  const info = (s) => {
    let c = cache.get(s)
    if (c) return c
    const b = reg.blocksByStateId[s]
    if (!b) c = { open: false, pass: false, floor: false, torchFloor: false }
    else {
      const liquid = LIQUID.test(b.name) || (b.name === 'water')
      c = { open: b.boundingBox === 'empty' && !liquid, pass: (b.boundingBox === 'empty' && b.name !== 'lava') || PASS_EXTRA.test(b.name), floor: b.boundingBox === 'block' && !liquid && !NOFLOOR.test(b.name), torchFloor: b.boundingBox === 'block' && !liquid && !DENY.test(b.name) }
    }
    cache.set(s, c); return c
  }
  const bitsOf = (c) => F_DONE | (c.open ? F_OPEN : 0) | (c.pass ? F_PASS : 0) | (c.floor ? F_FLOOR : 0) | (c.torchFloor ? F_TORCH : 0)
  // F_* bits of state s (null: no block there, all false)
  const flags = (s) => {
    if (s == null) return 0
    if (isInt(s) && s >= 0 && s < MAX_TAB) {
      if (s >= flagArr.length) { let n = flagArr.length; while (n <= s) n *= 2; const next = new Uint8Array(n); next.set(flagArr); flagArr = next }
      let f = flagArr[s]
      if (f === 0) { f = bitsOf(info(s)); flagArr[s] = f }
      return f
    }
    return bitsOf(info(s))
  }
  const fl = (x, y, z) => flags(sidAt(x, y, z))

  const lightCost = (s) => {
    if (isInt(s) && s >= 0 && s < MAX_TAB) {
      if (s >= costArr.length) { let n = costArr.length; while (n <= s) n *= 2; const next = new Uint8Array(n); next.set(costArr); costArr = next }
      let c = costArr[s]
      if (c === 0) { c = lightCostOf(reg.blocksByStateId[s]); costArr[s] = c }
      return c
    }
    return lightCostOf(reg.blocksByStateId[s])
  }

  let fbuf = new Uint8Array(512)                           // spawnMask scratch: flags of one column
  const top = (bot.game && bot.game.height ? bot.game.height + (bot.game.minY || 0) : 320)
  const blocksSky = (s) => { const b = reg.blocksByStateId[s]; return !!(b && (b.boundingBox === 'block' || LIQUID.test(b.name))) }
  const airSection = (col, yy) => {
    const sec = col.sections[(yy - col.minY) >> 4]
    return !sec || (sec.palette === undefined && sec.data && sec.data.value === 0 && !sec.data.data)
  }
  // the uncached sky test: the first solid or liquid cell from y + 2 up to the build limit
  const skyScan = (x, y, z, col) => {
    const fastSecs = airZero && col && col !== true && Array.isArray(col.sections) && typeof col.minY === 'number'
    for (let yy = y + 2; yy < top; yy++) {
      if (fastSecs && airSection(col, yy)) {
        yy = (((yy - col.minY) >> 4) + 1 << 4) + col.minY - 1
        continue
      }
      const s = sidAt(x, yy, z, col); if (s == null) return false
      if (blocksSky(s)) return false
    }
    return true
  }
  // Cached sky (tracked stock worlds): per column, the highest cell that blocks the sky, scanned down from the build limit as far as a question needs.
  // Dropped whenever the world's generation moves (any block or column change).
  const skyMap = new Map()
  let skyGen = -1, skyWorld = null
  const skyCached = (x, y, z, col, st) => {
    if (st.gen !== skyGen || skyWorld !== memoWorld) { skyMap.clear(); skyGen = st.gen; skyWorld = memoWorld }
    const k = (x + 33554432) * 67108864 + (z + 33554432)
    let e = skyMap.get(k)
    if (!e) { e = { col, hi: -Infinity, down: top }; skyMap.set(k, e) }      // hi: highest blocking cell found; down: every cell >= down was read
    else if (e.col !== col) return skyScan(x, y, z, col)
    const need = y + 2
    if (e.hi !== -Infinity) return e.hi < need
    const fastSecs = airZero && Array.isArray(col.sections) && typeof col.minY === 'number'
    for (let yy = e.down - 1; yy >= need; yy--) {
      if (fastSecs && airSection(col, yy)) {
        const floorY = (((yy - col.minY) >> 4) << 4) + col.minY     // lowest cell of this all-air section
        e.down = Math.max(floorY, need)
        yy = e.down
        continue
      }
      localScratch.x = x & 15; localScratch.y = yy; localScratch.z = z & 15
      const s = col.getBlockStateId(localScratch)
      e.down = yy
      if (s == null) { skyMap.delete(k); return skyScan(x, y, z, col) }
      if (blocksSky(s)) { e.hi = yy; return false }
    }
    if (e.down > need) e.down = need
    return true
  }

  const w = {
    loaded,
    open: (x, y, z) => (fl(x, y, z) & F_OPEN) !== 0,
    pass: (x, y, z) => (fl(x, y, z) & F_PASS) !== 0,
    floor: (x, y, z) => (fl(x, y, z) & F_FLOOR) !== 0,
    torchFloor: (x, y, z) => (fl(x, y, z) & F_TORCH) !== 0,
    level: (x, y, z) => lv.level({ x, y, z }),
    cost: fastCost
      ? (x, y, z) => {
          if (!isInt(x) || !isInt(y) || !isInt(z)) return loaded(x, z) ? L.cost(x, y, z) : 99
          const col = getCol(x, z)
          if (!col) return 99
          if (col === true || !memoSt || typeof col.getBlockStateId !== 'function') return L.cost(x, y, z)
          localScratch.x = x & 15; localScratch.y = y; localScratch.z = z & 15
          let s
          try { s = col.getBlockStateId(localScratch) } catch { return L.cost(x, y, z) }
          return s == null ? 99 : lightCost(s)
        }
      : (x, y, z) => (loaded(x, z) ? L.cost(x, y, z) : 99),
    // open sky: nothing solid or liquid above, to the build limit
    sky: (x, y, z) => {
      const col = getCol(x, z)
      if (!col) return false
      if (memoSt && col !== true && isInt(x) && isInt(y) && isInt(z) && typeof col.getBlockStateId === 'function' &&
          x > -33554432 && x < 33554432 && z > -33554432 && z < 33554432) {
        try { return skyCached(x, y, z, col, memoSt) } catch { skyMap.clear(); return skyScan(x, y, z, col) }
      }
      return skyScan(x, y, z, col)
    },
    // Fast path for plan.scan: out[i] = 1 when (x, y0 + i, z) is a spawn cell shape (floor below, open cell and open cell above), for i = 0 .. y1 - y0.
    // Returns false (out untouched) when it cannot answer from one stable column; the caller then asks cell by cell.
    spawnMask: (x, z, y0, y1, out) => {
      if (!isInt(x) || !isInt(z) || !isInt(y0) || !isInt(y1) || y1 < y0) return false
      const col = getCol(x, z)
      if (!col || col === true || !memoSt || typeof col.getBlockStateId !== 'function') return false
      const n = y1 - y0 + 3                                  // flags for y0 - 1 .. y1 + 1
      if (fbuf.length < n) fbuf = new Uint8Array(n * 2)
      const lx = x & 15, lz = z & 15
      try {
        for (let i = 0; i < n; i++) {
          localScratch.x = lx; localScratch.y = y0 - 1 + i; localScratch.z = lz
          fbuf[i] = flags(col.getBlockStateId(localScratch))
        }
      } catch { return false }
      for (let i = 0, m = y1 - y0; i <= m; i++) out[i] = ((fbuf[i] & F_FLOOR) && (fbuf[i + 1] & F_OPEN) && (fbuf[i + 2] & F_OPEN)) ? 1 : 0
      return true
    },
    // A number that changes whenever a block or column of the world changes (NaN when that cannot be known: custom world or light object).
    // plan.js keeps its light-cost cache across a yield only while this stays equal.
    generation: () => {
      if (!fastCost) return NaN
      const st = trackWorld(bot.world)
      return st ? st.gen : NaN
    },
  }
  // plan.js trusts these fast paths only on the object they were made for: a copy of w with its own cost / open / floor does not inherit them
  w.generation.cost = w.cost
  w.spawnMask.open = w.open
  w.spawnMask.floor = w.floor
  return w
}
module.exports = makeWorld
module.exports._internal = { isStockWorld, isStockLight, lightCostOf }
