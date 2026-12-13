// brain/expansion/plan.js: geometry, safety checks and verification for the underground expansion (CIV-14, #734). Pure: works on a
// get(x, y, z) -> { name, props? } | null reader, never on the bot. See README.md.
//
//   home      the chamber a human made: an interior box { x0..x1, y0..y1, z0..z1 } (y0 = the floor the feet stand on) and an anchor cell in it
//   room      the new room's interior { x0..x1, z0..z1, y (feet level), h (height) }, on the same floor level as home
//   corridor  1 wide, 2 tall, the shortest L from the home cell nearest the room to the room cell nearest home
//   columns   every x,z to open, in dig order (corridor outward from home, then the room breadth-first from its entry); each has the parent it is dug from
//   torches   floor cells that get a torch, chosen so every floor cell of the plan is lit to minLight through the plan's own open cells
'use strict'

const LIQUID = /^(water|lava|bubble_column|flowing_water|flowing_lava)$/
const AIRISH = /^(air|cave_air|void_air)$/
const TORCH = /^(torch|wall_torch)$/
const GRAVITY = /(^|_)(sand|gravel|concrete_powder)$|^(anvil|chipped_anvil|damaged_anvil|pointed_dripstone|suspicious_sand|suspicious_gravel|scaffolding)$/
// Only natural rock and soil is ever dug. Anything else (builds, containers, bricks, planks, beds, rails, bedrock) is a structure: the plan stops before it.
const NATURAL = /^(stone|dirt|coarse_dirt|rooted_dirt|clay|andesite|diorite|granite|deepslate|tuff|calcite|smooth_basalt|basalt|blackstone|dripstone_block|moss_block|mud|grass_block|podzol|netherrack|infested_stone|infested_deepslate)$|_ore$/
const SIX = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
const ORTHO = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const TORCH_LIGHT = 14

const k2 = (x, z) => `${x},${z}`
const k3 = (x, y, z) => `${x},${y},${z}`
const int = (n) => (Number.isFinite(Number(n)) ? Math.floor(Number(n)) : null)
const waterlogged = (b) => { const p = b && b.props; return !!p && (p.waterlogged === true || p.waterlogged === 'true') }
const isLiquid = (b) => !!b && (LIQUID.test(b.name) || waterlogged(b))
const isOpen = (b) => !!b && (AIRISH.test(b.name) || TORCH.test(b.name))
const isGravity = (b) => !!b && GRAVITY.test(b.name)
const isNatural = (b, extra = []) => !!b && (NATURAL.test(b.name) || extra.includes(b.name))
const isSolidFloor = (b) => !!b && !isOpen(b) && !isLiquid(b) && !/^(ladder|vine|scaffolding|snow|.*_carpet|.*_slab|.*_trapdoor)$/.test(b.name)

function normBox(o) {
  const n = ['x1', 'y1', 'z1', 'x2', 'y2', 'z2'].map(k => int(o && o[k]))
  if (n.some(v => v === null)) return null
  const [x1, y1, z1, x2, y2, z2] = n
  return { x0: Math.min(x1, x2), x1: Math.max(x1, x2), y0: Math.min(y1, y2), y1: Math.max(y1, y2), z0: Math.min(z1, z2), z1: Math.max(z1, z2) }
}
// a box given either as corners { x1, y1, z1, x2, y2, z2 } or already normalised { x0..x1, y0..y1, z0..z1 }
const toBox = (b) => (!b ? null : b.x0 !== undefined ? normBox({ x1: b.x0, y1: b.y0, z1: b.z0, x2: b.x1, y2: b.y1, z2: b.z1 }) : normBox(b))
function normRoom(o, { defaultHeight = 3 } = {}) {
  const n = ['x1', 'z1', 'x2', 'z2', 'y'].map(k => int(o && o[k]))
  if (n.some(v => v === null)) return null
  const h = int(o.h ?? o.height ?? defaultHeight)
  if (h === null) return null
  return { x0: Math.min(n[0], n[2]), x1: Math.max(n[0], n[2]), z0: Math.min(n[1], n[3]), z1: Math.max(n[1], n[3]), y: n[4], h }
}
const inRect = (r, x, z) => x >= r.x0 && x <= r.x1 && z >= r.z0 && z <= r.z1
const inBox = (b, x, y, z) => inRect(b, x, z) && y >= b.y0 && y <= b.y1
const grow = (b, n) => ({ x0: b.x0 - n, x1: b.x1 + n, y0: b.y0 - n, y1: b.y1 + n, z0: b.z0 - n, z1: b.z1 + n })

// The closest pair of cells between two rectangles (Manhattan), and an L path between them that leaves both rectangles at once.
const clampTo = (v, lo, hi) => Math.max(lo, Math.min(hi, v))
function closestPair(a, b) {
  const ax = b.x0 > a.x1 ? a.x1 : b.x1 < a.x0 ? a.x0 : clampTo(Math.round((Math.max(a.x0, b.x0) + Math.min(a.x1, b.x1)) / 2), a.x0, a.x1)
  const az = b.z0 > a.z1 ? a.z1 : b.z1 < a.z0 ? a.z0 : clampTo(Math.round((Math.max(a.z0, b.z0) + Math.min(a.z1, b.z1)) / 2), a.z0, a.z1)
  return { a: { x: ax, z: az }, b: { x: clampTo(ax, b.x0, b.x1), z: clampTo(az, b.z0, b.z1) } }
}
function lPath(from, to, xFirst) {
  const out = []
  let x = from.x, z = from.z
  const step = (t, c) => Math.sign(t - c)
  if (xFirst) { while (x !== to.x) { x += step(to.x, x); out.push({ x, z }) } while (z !== to.z) { z += step(to.z, z); out.push({ x, z }) } }
  else { while (z !== to.z) { z += step(to.z, z); out.push({ x, z }) } while (x !== to.x) { x += step(to.x, x); out.push({ x, z }) } }
  return out                                          // excludes `from`, ends with `to`
}

// Greedy torch cover: every floor cell within (TORCH_LIGHT - minLight) steps of a torch, steps counted through the plan's own cells (light does not pass walls).
function torchCover(cols, minLight) {
  const reach = TORCH_LIGHT - minLight
  const idx = new Map(cols.map(c => [c.k, c]))
  const dist = (src) => {
    const d = new Map([[src.k, 0]]), q = [src]
    while (q.length) {
      const c = q.shift(), n = d.get(c.k)
      if (n >= reach) continue
      for (const [dx, dz] of ORTHO) { const nb = idx.get(k2(c.x + dx, c.z + dz)); if (nb && !d.has(nb.k)) { d.set(nb.k, n + 1); q.push(nb) } }
    }
    return new Set(d.keys())
  }
  const covers = new Map(cols.map(c => [c.k, dist(c)]))
  const left = new Set(cols.map(c => c.k)), out = []
  while (left.size) {
    let best = null, bestN = -1
    for (const c of cols) { let n = 0; for (const t of covers.get(c.k)) if (left.has(t)) n++; if (n > bestN) { best = c; bestN = n } }
    out.push({ x: best.x, z: best.z, k: best.k })
    for (const t of covers.get(best.k)) left.delete(t)
  }
  return out
}

// spec: { home: { box, anchor? }, room, rules? } -> { ok:false, why } | { ok:true, plan }
function makePlan({ home, room }, C = {}) {
  const hb = home && toBox(home.box)
  if (!hb) return { ok: false, why: 'I have no home chamber yet: "underground home from x1 y1 z1 to x2 y2 z2" (the inside of the room, y1 = the floor you stand on).' }
  const r = room && (room.x0 !== undefined ? { ...room } : normRoom(room, { defaultHeight: C.defaultHeight ?? 3 }))
  if (!r || ![r.x0, r.x1, r.z0, r.z1, r.y, r.h].every(Number.isFinite)) return { ok: false, why: 'I could not read that room: "underground room from x1 y z1 to x2 z2" (y = the floor you stand on).' }
  const minH = C.minHeight ?? 2, maxH = C.maxHeight ?? 4
  if (r.h < minH || r.h > maxH) return { ok: false, why: `rooms are ${minH} to ${maxH} blocks tall (I dig from the floor, no pillars).` }
  const w = r.x1 - r.x0 + 1, l = r.z1 - r.z0 + 1
  if (w > (C.maxSide ?? 9) || l > (C.maxSide ?? 9)) return { ok: false, why: `rooms are at most ${C.maxSide ?? 9} by ${C.maxSide ?? 9}; that one is ${w} by ${l}.` }
  if (w < 1 || l < 1) return { ok: false, why: 'that room has no cells.' }
  if (r.y !== hb.y0) return { ok: false, why: `the room floor has to be the home floor (y ${hb.y0}); stairs are not part of this yet.` }
  if (r.y + r.h - 1 > (C.hardMaxY ?? 150)) return { ok: false, why: 'that room reaches above the hard height limit.' }
  if (inRectOverlap(hb, r)) return { ok: false, why: 'the room overlaps the home chamber.' }
  const anchorIn = home.anchor && home.anchor.length === 3 && inBox(hb, home.anchor[0], home.anchor[1], home.anchor[2])
  const anchor = anchorIn ? home.anchor.map(Math.floor) : [Math.round((hb.x0 + hb.x1) / 2), hb.y0, Math.round((hb.z0 + hb.z1) / 2)]
  const { a, b } = closestPair(hb, r)
  let path = null
  for (const xFirst of [true, false]) {
    const p = lPath(a, b, xFirst)
    if (p.slice(0, -1).every(c => !inRect(hb, c.x, c.z) && !inRect(r, c.x, c.z))) { path = p; break }
  }
  if (!path) return { ok: false, why: 'I could not find a straight or L-shaped corridor between home and that room.' }
  const corridor = path.slice(0, -1)
  if (corridor.length > (C.maxCorridor ?? 24)) return { ok: false, why: `the corridor would be ${corridor.length} blocks; I dig at most ${C.maxCorridor ?? 24}.` }
  const y = r.y, cols = []
  let prev = a
  for (const c of corridor) { cols.push({ x: c.x, z: c.z, k: k2(c.x, c.z), part: 'corridor', h: 2, parent: { x: prev.x, z: prev.z } }); prev = c }
  // the room, breadth-first from its entry cell (each cell dug from a neighbour that is already open)
  const seen = new Set([k2(b.x, b.z)]), q = [{ x: b.x, z: b.z, parent: { x: prev.x, z: prev.z } }]
  while (q.length) {
    const c = q.shift()
    cols.push({ x: c.x, z: c.z, k: k2(c.x, c.z), part: 'room', h: r.h, parent: c.parent })
    for (const [dx, dz] of ORTHO) {
      const nx = c.x + dx, nz = c.z + dz, nk = k2(nx, nz)
      if (inRect(r, nx, nz) && !seen.has(nk)) { seen.add(nk); q.push({ x: nx, z: nz, parent: { x: c.x, z: c.z } }) }
    }
  }
  const torches = torchCover(cols, C.minLight ?? 8)
  const id = `room-${r.x0}.${r.y}.${r.z0}`
  return { ok: true, plan: { id, y, home: { box: hb, anchor, door: { x: a.x, z: a.z } }, room: r, corridor: corridor.map(c => ({ x: c.x, z: c.z })), columns: cols, torches } }
}
function inRectOverlap(a, b) { return a.x0 <= b.x1 && b.x0 <= a.x1 && a.z0 <= b.z1 && b.z0 <= a.z1 }

// ---------- what belongs to the plan ----------
function indexOf(plan) {
  if (plan._idx) return plan._idx
  const cols = new Map(plan.columns.map(c => [c.k, c]))
  Object.defineProperty(plan, '_idx', { value: { cols, torches: new Set(plan.torches.map(t => t.k)) }, enumerable: false })
  return plan._idx
}
const columnAt = (plan, x, z) => indexOf(plan).cols.get(k2(x, z)) || null
function inVolume(plan, x, y, z) { const c = columnAt(plan, x, z); return !!c && y >= plan.y && y <= plan.y + c.h - 1 }
const inHome = (plan, x, y, z) => inBox(plan.home.box, x, y, z)
const nearHome = (plan, x, y, z) => inBox(grow(plan.home.box, 1), x, y, z)
const cellsOf = (plan, c) => Array.from({ length: c.h }, (_, i) => ({ x: c.x, y: plan.y + i, z: c.z, k: k3(c.x, plan.y + i, c.z) }))
const allCells = (plan) => plan.columns.flatMap(c => cellsOf(plan, c))
const isTorchCell = (plan, x, z) => indexOf(plan).torches.has(k2(x, z))
// owns: the cells the plan opens (its rooms' and corridor's air), nothing else (not the walls, floor or ceiling round them)
const owns = (plan, p) => !!plan && inVolume(plan, Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))

// ---------- the agreed zones (brain/state/zone.json, the file the autopilot obeys) ----------
const safeRe = (s) => { try { return new RegExp(s) } catch { return /$^/ } }
function noDigAt(rules, x, y, z, name) {
  if (!rules || !Array.isArray(rules.noDig)) return false
  if (!rules.noDig.some(c => Math.hypot(x - c.x, z - c.z) <= c.r)) return false
  return !(rules.allow || []).some(a => x >= a.x0 && x <= a.x1 && y >= a.y0 && y <= a.y1 && z >= a.z0 && z <= a.z1 && safeRe(a.blocks).test(name))
}
function outsideWorkZone(rules, plan) {
  const w = rules && rules.workZone
  if (!w || !Number.isFinite(w.r)) return false
  return plan.columns.some(c => Math.hypot(c.x - w.x, c.z - w.z) > w.r)
}
const inProtected = (boxes, x, y, z) => (boxes || []).some(b => x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1 && z >= b.z0 && z <= b.z1)

// ---------- the check before every dig (and the read-only preview) ----------
// opts: { opened: Set("x,y,z") the plan opened or adopted, rules, foreign(x,y,z) -> owner|null, protectedBoxes, extra: [names] }
// -> { ok:true, done:true }   the cell is open already (ours, or a closed-in pocket we adopt: adopt:true)
//    { ok:true }              natural block, safe to dig now
//    { ok:false, why, at }    a hazard or protected thing: stop before it
function checkCell(plan, get, x, y, z, opts = {}) {
  const at = [x, y, z], extra = opts.extra || [], no = (why, p = at) => ({ ok: false, why, at: p })
  if (!inVolume(plan, x, y, z)) return no('outside the plan')
  if (inProtected(opts.protectedBoxes, x, y, z)) return no('a protected box')
  const b = get(x, y, z)
  if (!b) return no('unloaded')
  if (isLiquid(b)) return no(/lava/.test(b.name) ? 'lava' : 'water')
  const open = isOpen(b)
  if (!open) {
    if (isGravity(b)) return no(`falling ${b.name}`)
    if (!isNatural(b, extra)) return no(`a structure (${b.name})`)
    if (noDigAt(opts.rules, x, y, z, b.name)) return no('a no-dig zone')
    const owner = opts.foreign && opts.foreign(x, y, z)
    if (owner) return no(`space claimed by ${owner}`)
  } else if (opts.opened && opts.opened.has(k3(x, y, z))) return { ok: true, done: true }
  // an open cell of the plan we did not open: a pocket in the rock. Ours only when it is closed in (nothing beyond it is open, wet or falling).
  if (open) { const p = pocket(plan, get, x, y, z, opts); return p.ok ? { ok: true, done: true, adopt: true, cells: p.cells } : p }
  const r = shell(plan, get, x, y, z, opts)
  if (!r.ok) return r
  // breaking this block joins any pocket next to it: that pocket has to be closed in too
  for (const [dx, dy, dz] of SIX) {
    const nx = x + dx, ny = y + dy, nz = z + dz
    if (!inVolume(plan, nx, ny, nz) || (opts.opened && opts.opened.has(k3(nx, ny, nz))) || !isOpen(get(nx, ny, nz))) continue
    const p = pocket(plan, get, nx, ny, nz, opts)
    if (!p.ok) return p
  }
  return { ok: true }
}
// The six neighbours of a cell about to be opened: no liquid, no unknown open space, nothing that falls, no structure beyond the home chamber's own shell.
// Neighbours inside the plan or the home chamber are the plan's business (checked when their turn comes, or as a pocket).
function shell(plan, get, x, y, z, opts = {}) {
  const extra = opts.extra || []
  for (const [dx, dy, dz] of SIX) {
    const nx = x + dx, ny = y + dy, nz = z + dz, n = get(nx, ny, nz), p = [nx, ny, nz], no = (why) => ({ ok: false, why, at: p })
    if (!n) return no('an unloaded neighbour')
    if (isLiquid(n)) return no(/lava/.test(n.name) ? 'lava next to it' : 'water next to it')
    if (dy === 1 && isGravity(n)) return no(`falling ${n.name} above it`)
    if (inVolume(plan, nx, ny, nz) || inHome(plan, nx, ny, nz)) continue
    if (isOpen(n)) return no(dy === -1 ? 'a hole under the floor' : 'open space beyond the wall (a cave)')
    if (!isNatural(n, extra) && !nearHome(plan, nx, ny, nz) && !isGravity(n)) return no(`a structure next to it (${n.name})`)
  }
  return { ok: true }
}
// All the open, not-yet-ours cells of the plan connected to x,y,z, each with a safe shell. { ok, cells: ["x,y,z"] } or the first hazard.
function pocket(plan, get, x, y, z, opts = {}) {
  const seen = new Set([k3(x, y, z)]), q = [[x, y, z]]
  while (q.length) {
    const [cx, cy, cz] = q.shift()
    const r = shell(plan, get, cx, cy, cz, opts)
    if (!r.ok) return r
    for (const [dx, dy, dz] of SIX) {
      const nx = cx + dx, ny = cy + dy, nz = cz + dz, k = k3(nx, ny, nz)
      if (seen.has(k) || !inVolume(plan, nx, ny, nz) || (opts.opened && opts.opened.has(k))) continue
      const n = get(nx, ny, nz)
      if (n && isOpen(n)) { seen.add(k); q.push([nx, ny, nz]) }
    }
  }
  return { ok: true, cells: [...seen] }
}

// Read-only survey of every planned cell: what is to dig, already open, the first hazard, unloaded cells, blocks to dig by name.
function preview(plan, get, opts = {}) {
  const out = { toDig: 0, open: 0, unloaded: 0, hazard: null, tally: {}, torches: plan.torches.length }
  for (const c of allCells(plan)) {
    const r = checkCell(plan, get, c.x, c.y, c.z, opts)
    if (r.ok && r.done) { out.open++; continue }
    if (r.ok) { out.toDig++; const n = get(c.x, c.y, c.z).name; out.tally[n] = (out.tally[n] || 0) + 1; continue }
    if (r.why === 'unloaded' || r.why === 'an unloaded neighbour') { out.unloaded++; continue }
    if (!out.hazard) out.hazard = r
  }
  return out
}

// ---------- verification from the world (never from flags) ----------
const passable = (b) => isOpen(b)
// Light at each floor cell from the torches actually standing in the plan, counted through open plan cells (an underestimate: it ignores light round corners above).
function lightMap(plan, get) {
  const open = new Map()
  for (const c of plan.columns) { const b = get(c.x, plan.y, c.z); if (b && isOpen(b)) open.set(c.k, c) }
  const light = new Map([...open.keys()].map(k => [k, 0]))
  for (const c of open.values()) {
    const b = get(c.x, plan.y, c.z)
    if (!TORCH.test(b.name)) continue
    const d = new Map([[c.k, 0]]), q = [c]
    while (q.length) {
      const cur = q.shift(), n = d.get(cur.k)
      light.set(cur.k, Math.max(light.get(cur.k), TORCH_LIGHT - n))
      if (n >= TORCH_LIGHT - 1) continue
      for (const [dx, dz] of ORTHO) { const nk = k2(cur.x + dx, cur.z + dz), nb = open.get(nk); if (nb && !d.has(nk)) { d.set(nk, n + 1); q.push(nb) } }
    }
  }
  return light
}
// Walkable route over the floor (feet and head open, solid floor) through the plan and the home chamber, from one cell to another: its length or null.
function route(plan, get, from, to) {
  const y = plan.y, hb = plan.home.box
  const ok = (x, z) => (inVolume(plan, x, y, z) || inRect(hb, x, z)) && passable(get(x, y, z)) && passable(get(x, y + 1, z)) && isSolidFloor(get(x, y - 1, z))
  if (!ok(from.x, from.z) || !ok(to.x, to.z)) return null
  const d = new Map([[k2(from.x, from.z), 0]]), q = [from]
  while (q.length) {
    const c = q.shift(), n = d.get(k2(c.x, c.z))
    if (c.x === to.x && c.z === to.z) return n
    for (const [dx, dz] of ORTHO) {
      const x = c.x + dx, z = c.z + dz, k = k2(x, z)
      if (!d.has(k) && ok(x, z)) { d.set(k, n + 1); q.push({ x, z }) }
    }
  }
  return null
}
function roomCentre(plan) {
  const r = plan.room, cx = (r.x0 + r.x1) / 2, cz = (r.z0 + r.z1) / 2
  return plan.columns.filter(c => c.part === 'room').sort((a, b) => Math.hypot(a.x - cx, a.z - cz) - Math.hypot(b.x - cx, b.z - cz))[0]
}
// { ok, dims, expected, cells, open, closed: [x,y,z], floorMissing, minLight, dark, torches, route }
function verify(plan, get, C = {}) {
  const r = plan.room, minLight = C.minLight ?? 8
  const cells = allCells(plan), closed = []
  for (const c of cells) { const b = get(c.x, c.y, c.z); if (!b || !isOpen(b)) closed.push([c.x, c.y, c.z]) }
  let floorMissing = 0
  for (const c of plan.columns) if (!isSolidFloor(get(c.x, plan.y - 1, c.z))) floorMissing++
  // the room's real size: the open extent of its cells at every layer
  const roomOpen = (x, z) => { for (let y = r.y; y < r.y + r.h; y++) { const b = get(x, y, z); if (!b || !isOpen(b)) return false } return true }
  let allRoom = true
  for (let x = r.x0; x <= r.x1; x++) for (let z = r.z0; z <= r.z1; z++) if (!roomOpen(x, z)) allRoom = false
  const light = lightMap(plan, get)
  const lights = [...light.values()]
  const minL = lights.length === plan.columns.length ? Math.min(...lights) : 0
  const dark = plan.columns.filter(c => (light.get(c.k) ?? 0) < minLight).length
  const torches = plan.columns.filter(c => { const b = get(c.x, plan.y, c.z); return b && TORCH.test(b.name) }).length
  const centre = roomCentre(plan), a = plan.home.anchor
  const len = centre ? route(plan, get, { x: centre.x, z: centre.z }, { x: a[0], z: a[2] }) : null
  const expected = { width: r.x1 - r.x0 + 1, length: r.z1 - r.z0 + 1, height: r.h, corridor: plan.corridor.length }
  const dims = allRoom ? { ...expected } : null
  const res = { dims, expected, cells: cells.length, open: cells.length - closed.length, closed: closed.slice(0, 5), floorMissing, minLight: minL, dark, torches, route: len === null ? null : { length: len } }
  res.ok = !closed.length && !floorMissing && !dark && len !== null && !!dims
  return res
}

module.exports = {
  NATURAL, GRAVITY, k2, k3, normBox, toBox, normRoom, makePlan, closestPair, lPath, torchCover, columnAt, inVolume, inHome, nearHome, cellsOf, allCells, isTorchCell, owns,
  noDigAt, outsideWorkZone, checkCell, shell, pocket, preview, lightMap, route, verify, isOpen, isLiquid, isGravity, isNatural, isSolidFloor, TORCH_LIGHT
}
