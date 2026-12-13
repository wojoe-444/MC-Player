// brain/lightup/plan.js: the pure half of the light-up task (Walter 2026-11-10). No bot, no I/O: everything works on a `world` object, so it is tested offline.
//
// Why: monsters spawn only where block light is 0, on a solid floor with two free cells above. Every dark cave within spawn range competes with the mob
// farm for the same mob cap, so the farm needs the dark spots around it lit. Walter allows ONE scan through blocks for this purpose (an exception to the
// no-x-ray rule, 2026-11-10): the list of dark spawnable spots in the loaded chunks. Nothing else is learnt that way; placing a torch still needs a view of
// the floor, and the bot still walks there like any player.
//
// world = {
//   loaded(x, z)            is the chunk column there loaded
//   open(x, y, z)           a cell nothing collides with and that holds no liquid
//   pass(x, y, z)           optional: a cell the bot can be in or move through (open, or a ladder, vine, door, shallow water); defaults to open
//   floor(x, y, z)          a block monsters spawn on (full solid block, not slab/glass/leaves ...)
//   torchFloor(x, y, z)     a block a torch stands on (plain full block)
//   level(x, y, z)          block light from the sources the bot knows (0 = monsters may spawn)
//   cost(x, y, z)           how much light loses entering that cell (1 open, 99 opaque or unloaded)
//   sky(x, y, z)            open sky above the cell (surface: only dark at night)
// }
// Cells are [x, y, z]. A torch goes INTO a cell, on the floor block under it.
'use strict'

const DIRS = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
const TORCH_LIGHT = 14
const SPACING = 3        // Walter 2026-11-10: torch, air, air, torch is the closest allowed: some axis differs by 3 or more
const MAX_FLAT_VOL = 4000000

const keyer = (c) => { const [cx, cy, cz] = c; return (x, y, z) => ((x - cx + 1024) * 4096 + (y - cy + 2048)) * 2048 + (z - cz + 1024) }
const noop = async () => {}

// can a torch go at `t` when torches stand at `others`? (same rule as S.torchCrowded: crowded = within 2 on every axis)
const spaced = (t, others, spacing = SPACING) => {
  for (const o of others) if (Math.abs(o[0] - t[0]) < spacing && Math.abs(o[1] - t[1]) < spacing && Math.abs(o[2] - t[2]) < spacing) return false
  return true
}

// Spatial bucket hash for O(1) spacing checks when there are many existing torches.
function makeSpacingGrid (torches, spacing) {
  if (torches.length < 16 || !Number.isInteger(spacing) || spacing < 1) {
    return (t) => spaced(t, torches, spacing)
  }
  const buckets = new Map()
  for (let i = 0; i < torches.length; i++) {
    const o = torches[i]
    const k = `${Math.floor(o[0] / spacing)},${Math.floor(o[1] / spacing)},${Math.floor(o[2] / spacing)}`
    let arr = buckets.get(k)
    if (!arr) { arr = []; buckets.set(k, arr) }
    arr.push(o)
  }
  return (t) => {
    const bx = Math.floor(t[0] / spacing), by = Math.floor(t[1] / spacing), bz = Math.floor(t[2] / spacing)
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const arr = buckets.get(`${bx + dx},${by + dy},${bz + dz}`)
          if (!arr) continue
          for (let i = 0; i < arr.length; i++) {
            const o = arr[i]
            if (Math.abs(o[0] - t[0]) < spacing && Math.abs(o[1] - t[1]) < spacing && Math.abs(o[2] - t[2]) < spacing) return false
          }
        }
      }
    }
    return true
  }
}

// The dark spawn spots: open cell with an open cell above it, on a spawn floor, block light 0.
//   opts.r / opts.dy   horizontal radius and vertical half-range around `center`
//   opts.exclude(x,y,z) cells that are meant to be dark (the farm's own platform and kill chamber) or must not be touched
//   opts.sky           include cells under open sky (default false: by day they never spawn anything)
//   opts.tick          awaited every few columns so a big scan does not freeze combat
async function scan(w, center, opts = {}) {
  const r = opts.r || 48, dy = opts.dy || 40, exclude = opts.exclude || null, tick = opts.tick || noop
  const cx = Math.floor(center[0]), cy = Math.floor(center[1]), cz = Math.floor(center[2])
  const r2 = r * r
  const yMin = cy - dy, yMax = cy + dy
  const out = []; let sky = 0, excluded = 0, columns = 0
  for (let x = cx - r; x <= cx + r; x++) {
    const ddx = x - cx, ddx2 = ddx * ddx
    for (let z = cz - r; z <= cz + r; z++) {
      const ddz = z - cz
      if (ddx2 + ddz * ddz > r2 || !w.loaded(x, z)) continue
      for (let y = yMin; y <= yMax; y++) {
        if (!w.floor(x, y - 1, z) || !w.open(x, y, z) || !w.open(x, y + 1, z)) continue
        if (w.level(x, y, z) > 0) continue
        if (exclude && exclude(x, y, z)) { excluded++; continue }
        if (w.sky(x, y, z)) { sky++; if (!opts.sky) continue }
        out.push([x, y, z])
      }
    }
    if (++columns % 8 === 0) await tick()
  }
  return { cells: out, sky, excluded }
}

// Light from one torch placed at `src`, the way the game spreads it (loses at least 1 per cell, stops at opaque ones).
// Returns { lvl: Map key -> level, cells: every lit cell as [x, y, z] }.
function flood(w, src, key, maxLevel = TORCH_LIGHT) {
  const lvl = new Map(), buckets = Array.from({ length: maxLevel + 1 }, () => []), cells = [src]
  lvl.set(key(src[0], src[1], src[2]), maxLevel); buckets[maxLevel].push(src)
  for (let L = maxLevel; L >= 2; L--) {
    for (const [x, y, z] of buckets[L]) {
      if (lvl.get(key(x, y, z)) !== L) continue
      for (const [ax, ay, az] of DIRS) {
        const nx = x + ax, ny = y + ay, nz = z + az
        const nl = L - w.cost(nx, ny, nz)
        if (nl <= 0) continue
        const k = key(nx, ny, nz)
        if ((lvl.get(k) || 0) >= nl) continue
        if (!lvl.has(k)) cells.push([nx, ny, nz])
        lvl.set(k, nl)
        if (nl >= 2) buckets[nl].push([nx, ny, nz])
      }
    }
  }
  return { lvl, cells }
}

// Open cells connected to `start` through 6-neighbour moves inside the scan box. An over-estimate of what the bot can walk (it counts a long drop as a
// way), but it drops sealed pockets, which the bot cannot reach without digging and may not dig for this job.
async function connected(w, start, center, opts = {}) {
  const r = opts.r || 48, dy = opts.dy || 40, tick = opts.tick || noop
  const cx = Math.floor(center[0]), cy = Math.floor(center[1]), cz = Math.floor(center[2])
  const r2 = r * r
  const pass = w.pass || w.open
  const key = keyer(center), seen = new Set()
  const sx = Math.floor(start[0]), sy = Math.floor(start[1]), sz = Math.floor(start[2])
  if (!pass(sx, sy, sz)) return seen
  seen.add(key(sx, sy, sz))
  // Flat typed stack avoids allocating a 3-element array per visited cell.
  let cap = 4096
  let stack = new Int32Array(cap * 3)
  let sp = 0
  const push = (x, y, z) => {
    if (sp + 3 > stack.length) {
      const next = new Int32Array(stack.length * 2)
      next.set(stack)
      stack = next
    }
    stack[sp++] = x; stack[sp++] = y; stack[sp++] = z
  }
  push(sx, sy, sz)
  let n = 0
  while (sp > 0) {
    const z = stack[--sp], y = stack[--sp], x = stack[--sp]
    for (let d = 0; d < 6; d++) {
      const dir = DIRS[d]
      const nx = x + dir[0], ny = y + dir[1], nz = z + dir[2]
      if (Math.abs(ny - cy) > dy) continue
      const ddx = nx - cx, ddz = nz - cz
      if (ddx * ddx + ddz * ddz > r2) continue
      const k = key(nx, ny, nz)
      if (seen.has(k) || !w.loaded(nx, nz) || !pass(nx, ny, nz)) continue
      seen.add(k)
      push(nx, ny, nz)
    }
    if (++n % 4000 === 0) await tick()
  }
  return seen
}

// Fast plan-local flat-grid flooder: caches w.cost() once per voxel between yields,
// aborts immediately on keepDark leak, and collects covered dark indices with zero per-cell allocations.
function makeFlatFlooder (w, dark, keepDark) {
  const pad = TORCH_LIGHT - 1
  let minX = Infinity, maxX = -Infinity
  let minY = Infinity, maxY = -Infinity
  let minZ = Infinity, maxZ = -Infinity
  for (let i = 0; i < dark.length; i++) {
    const c = dark[i]
    if (!Number.isInteger(c[0]) || !Number.isInteger(c[1]) || !Number.isInteger(c[2])) return null
    if (c[0] < minX) minX = c[0]; if (c[0] > maxX) maxX = c[0]
    if (c[1] < minY) minY = c[1]; if (c[1] > maxY) maxY = c[1]
    if (c[2] < minZ) minZ = c[2]; if (c[2] > maxZ) maxZ = c[2]
  }
  minX -= pad; maxX += pad
  minY -= pad; maxY += pad
  minZ -= pad; maxZ += pad
  const sx = maxX - minX + 1, sy = maxY - minY + 1, sz = maxZ - minZ + 1
  const vol = sx * sy * sz
  if (vol <= 0 || vol > MAX_FLAT_VOL) return null

  const strideY = sz
  const strideX = sy * sz
  const costGrid = new Uint8Array(vol)        // 0 = unread, else Math.min(100, cost + 1)
  const darkIdx = new Int32Array(vol).fill(-1)
  for (let i = 0; i < dark.length; i++) {
    const c = dark[i]
    darkIdx[((c[0] - minX) * sy + (c[1] - minY)) * sz + (c[2] - minZ)] = i
  }
  const stampArr = new Uint32Array(vol)
  const lvlArr = new Uint8Array(vol)
  let stamp = 0

  const buckets = new Array(TORCH_LIGHT + 1)
  const bucketLen = new Int32Array(TORCH_LIGHT + 1)
  for (let L = 2; L <= TORCH_LIGHT; L++) buckets[L] = new Int32Array(2048)

  const pushBucket = (L, u) => {
    let arr = buckets[L]
    const len = bucketLen[L]
    if (len >= arr.length) {
      const next = new Int32Array(arr.length * 2)
      next.set(arr)
      buckets[L] = arr = next
    }
    arr[len] = u
    bucketLen[L] = len + 1
  }

  const dU = [strideX, -strideX, strideY, -strideY, 1, -1]
  const dX = [1, -1, 0, 0, 0, 0]
  const dY = [0, 0, 1, -1, 0, 0]
  const dZ = [0, 0, 0, 0, 1, -1]

  function floodCover (c) {
    const cx = c[0], cy = c[1], cz = c[2]
    if (keepDark && keepDark(cx, cy, cz)) return null
    stamp++
    if (stamp === 0xffffffff) { stampArr.fill(0); stamp = 1 }
    for (let L = 2; L <= TORCH_LIGHT; L++) bucketLen[L] = 0

    const u0 = ((cx - minX) * sy + (cy - minY)) * sz + (cz - minZ)
    stampArr[u0] = stamp
    lvlArr[u0] = TORCH_LIGHT
    const cover = []
    const j0 = darkIdx[u0]
    if (j0 !== -1) cover.push(j0)
    buckets[TORCH_LIGHT][0] = u0
    bucketLen[TORCH_LIGHT] = 1

    for (let L = TORCH_LIGHT; L >= 2; L--) {
      let arr = buckets[L]
      for (let bi = 0; bi < bucketLen[L]; bi++) {
        const u = arr[bi]
        if (lvlArr[u] !== L) continue
        let decoded = false, x = 0, y = 0, z = 0
        for (let d = 0; d < 6; d++) {
          const nu = u + dU[d]
          let cc = costGrid[nu]
          if (cc === 0) {
            if (!decoded) {
              const rx = (u / strideX) | 0
              const rem = u - rx * strideX
              const ry = (rem / sz) | 0
              x = minX + rx; y = minY + ry; z = minZ + (rem - ry * sz)
              decoded = true
            }
            const raw = w.cost(x + dX[d], y + dY[d], z + dZ[d])
            if (raw <= 0 || !Number.isInteger(raw)) return undefined // signal fallback for exotic cost functions
            cc = raw >= TORCH_LIGHT ? 100 : (raw + 1)
            costGrid[nu] = cc
          }
          const nl = L - (cc - 1)
          if (nl <= 0) continue
          const seenNow = stampArr[nu] === stamp
          if (seenNow && lvlArr[nu] >= nl) continue
          if (!seenNow) {
            if (keepDark) {
              if (!decoded) {
                const rx = (u / strideX) | 0
                const rem = u - rx * strideX
                const ry = (rem / sz) | 0
                x = minX + rx; y = minY + ry; z = minZ + (rem - ry * sz)
                decoded = true
              }
              if (keepDark(x + dX[d], y + dY[d], z + dZ[d])) return null
            }
            const dj = darkIdx[nu]
            if (dj !== -1) cover.push(dj)
            stampArr[nu] = stamp
          }
          lvlArr[nu] = nl
          if (nl >= 2) {
            pushBucket(nl, nu)
            if (nl === L) arr = buckets[L]
          }
        }
      }
    }
    return cover
  }
  floodCover.invalidate = () => costGrid.fill(0)
  return floodCover
}

// Choose torch cells for `dark`. Greedy set cover: the cell whose light reaches the most still-dark spots goes first, never closer than the spacing rule
// to a torch that stands or was already chosen, never where its light would reach a cell in `keepDark` (the farm's platform: it must stay dark).
//   opts.torches   existing torch cells; opts.max torches at most; opts.prefer(cell) a small penalty (< 1) to break ties, e.g. distance from the bot
async function plan(w, dark, opts = {}) {
  const torches = (opts.torches || []).map(t => [t[0], t[1], t[2]]), max = opts.max || 24, tick = opts.tick || noop, keepDark = opts.keepDark || null
  const prefer = opts.prefer || (() => 0), spacing = opts.spacing || SPACING
  if (!dark.length) return { torches: [], leftover: [], covered: 0, rejected: { leak: 0, floor: 0, spacing: 0 } }
  const center = dark[0], key = keyer(center)
  const checkTorchSpacing = makeSpacingGrid(torches, spacing)
  const flatFlood = makeFlatFlooder(w, dark, keepDark)
  let idx = null
  const fallbackCover = (c) => {
    if (!idx) idx = new Map(dark.map((d, i) => [key(d[0], d[1], d[2]), i]))
    const lit = flood(w, c, key)
    if (keepDark && lit.cells.some(q => keepDark(q[0], q[1], q[2]))) return null
    const cover = []
    for (const q of lit.cells) { const j = idx.get(key(q[0], q[1], q[2])); if (j !== undefined) cover.push(j) }
    return cover
  }

  // candidates: the dark cells themselves (a torch in a dark cell lights it), thinned out when there are very many
  const cap = opts.maxCandidates || 700, step = Math.max(1, Math.ceil(dark.length / cap))
  const rejected = { leak: 0, floor: 0, spacing: 0 }
  const cands = []; let n = 0
  for (let i = 0; i < dark.length; i += (i % 7 === 0 ? 1 : step)) {          // thinned, but every 7th cell is always a candidate (small pockets stay coverable)
    const c = dark[i]
    if (!w.torchFloor(c[0], c[1] - 1, c[2])) { rejected.floor++; continue }
    if (!checkTorchSpacing(c)) { rejected.spacing++; continue }
    let cover = flatFlood ? flatFlood(c) : undefined
    if (cover === undefined) cover = fallbackCover(c)
    if (cover === null) { rejected.leak++; continue }
    cands.push({ c, cover })
    if (++n % 20 === 0) {
      await tick()
      // Terrain may have changed while the event loop handled packets.
      if (flatFlood) flatFlood.invalidate()
    }
  }

  const nc = cands.length
  const chosen = []
  const covered = new Uint8Array(dark.length)
  let coveredCount = 0

  if (nc > 0) {
    if (n % 20 !== 0) await tick()
    // Inverted index dark cell -> candidate indices for O(total edges) exact incremental gain updates.
    let totalEdges = 0
    for (let ci = 0; ci < nc; ci++) totalEdges += cands[ci].cover.length
    const head = new Int32Array(dark.length).fill(-1)
    const edgeCand = new Int32Array(totalEdges)
    const edgeNext = new Int32Array(totalEdges)
    const gains = new Int32Array(nc)
    const prefs = new Float64Array(nc)
    const blocked = new Uint8Array(nc)
    let ei = 0
    for (let ci = 0; ci < nc; ci++) {
      const cov = cands[ci].cover
      gains[ci] = cov.length
      prefs[ci] = Math.min(0.99, prefer(cands[ci].c))
      for (let k = 0; k < cov.length; k++) {
        const j = cov[k]
        edgeCand[ei] = ci
        edgeNext[ei] = head[j]
        head[j] = ei++
      }
    }
    if (totalEdges > 50000) await tick()

    while (chosen.length < max) {
      let bestCi = -1, bestScore = -Infinity
      for (let ci = 0; ci < nc; ci++) {
        if (blocked[ci]) continue
        const g = gains[ci]
        if (g <= 0) continue
        const score = g - prefs[ci]
        if (score > bestScore) { bestScore = score; bestCi = ci }
      }
      if (bestCi === -1) break
      const bestCand = cands[bestCi]
      chosen.push({ at: bestCand.c, gain: gains[bestCi] })
      const cov = bestCand.cover
      for (let k = 0; k < cov.length; k++) {
        const j = cov[k]
        if (covered[j]) continue
        covered[j] = 1
        coveredCount++
        for (let e = head[j]; e !== -1; e = edgeNext[e]) gains[edgeCand[e]]--
      }
      if (coveredCount === dark.length) break
      const bx = bestCand.c[0], by = bestCand.c[1], bz = bestCand.c[2]
      for (let ci = 0; ci < nc; ci++) {
        if (blocked[ci]) continue
        const cc = cands[ci].c
        if (Math.abs(cc[0] - bx) < spacing && Math.abs(cc[1] - by) < spacing && Math.abs(cc[2] - bz) < spacing) {
          blocked[ci] = 1
        }
      }
      if (chosen.length % 8 === 0) await tick()
    }
  }

  const leftover = []; for (let i = 0; i < dark.length; i++) if (!covered[i]) leftover.push(dark[i])
  return { torches: chosen, leftover, covered: coveredCount, rejected }
}

// Order the chosen torches into a route that starts near `from` (nearest next), so the bot is in and out of a cave once.
function route(chosen, from) {
  const left = chosen.slice(), out = []; let cur = from
  while (left.length) {
    let bi = 0, bd = Infinity
    for (let i = 0; i < left.length; i++) { const a = left[i].at, d = Math.abs(a[0] - cur[0]) + Math.abs(a[1] - cur[1]) * 2 + Math.abs(a[2] - cur[2]); if (d < bd) { bd = d; bi = i } }
    const [p] = left.splice(bi, 1); out.push(p); cur = p.at
  }
  return out
}

module.exports = { scan, flood, connected, plan, route, spaced, keyer, SPACING, TORCH_LIGHT }
