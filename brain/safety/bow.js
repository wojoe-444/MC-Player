// Bow aiming. Pure maths + inventory helpers, no bot. Arrow physics (Java): launch speed 3.0 blocks/tick at full draw,
// each tick: position += velocity; velocity *= 0.99; velocity.y -= 0.05.
const V0 = 3.0, G = 0.05, DRAG = 0.99
const FULL_DRAW_MS = 1050          // 20 ticks plus a little slack

// Height of the arrow when it has travelled `dist` blocks horizontally, and the ticks that took. null if it never gets there.
function simulate(pitch, dist, v0 = V0) {
  let x = 0, y = 0, vx = v0 * Math.cos(pitch), vy = v0 * Math.sin(pitch), t = 0
  while (t < 400) {
    const nx = x + vx, ny = y + vy
    if (nx >= dist) { const f = (dist - x) / (nx - x); return { y: y + (ny - y) * f, ticks: t + f } }
    x = nx; y = ny; vx *= DRAG; vy = vy * DRAG - G; t++
    if (vx < 0.01) return null
  }
  return null
}

// Pitch (radians, + = up) that makes the arrow pass through (dist, dy). Low arc only. null when out of reach.
// The search spans almost straight down to almost straight up: the height at `dist` rises with the pitch up to the pitch that throws
// highest there (the low arc lies below it). The old window (-0.5 .. 0.8) could not aim more than 29 degrees down, so a skeleton in a
// pit 10 below and 6 out got an arrow 7 blocks over its head, and no more than 46 up, so one on a ledge 8 up and 7 out got none at all
// (the bow then shot along the plain line of sight, into the ledge): test/combat-reflex.physics.test.js C4b2 and C4c.
function solvePitch(dist, dy) {
  let top = null, hi = 0
  for (let p = -1.5; p <= 1.5001; p += 0.05) { const s = simulate(p, dist); if (s && (!top || s.y > top.y)) { top = s; hi = p } }
  if (!top || top.y < dy) return null
  let lo = -1.5
  for (let k = 0; k < 40; k++) {
    const mid = (lo + hi) / 2, s = simulate(mid, dist)
    if (!s || s.y < dy) lo = mid; else hi = mid
  }
  const pitch = (lo + hi) / 2
  const s = simulate(pitch, dist)
  return { pitch, ticks: s ? s.ticks : 0 }
}

// from: eye position; target: aim point; vel: target velocity in blocks/second (zero for standing mobs).
// Returns { yaw, pitch, ticks } in mineflayer convention (yaw 0 = looking +z... computed with atan2(-dx, -dz)), or null if out of range.
function solveAim(from, target, vel = { x: 0, y: 0, z: 0 }) {
  let tx = target.x, ty = target.y, tz = target.z, res = null
  for (let k = 0; k < 3; k++) {
    const dx = tx - from.x, dz = tz - from.z, dy = ty - from.y
    const dist = Math.hypot(dx, dz)
    const s = solvePitch(dist, dy)
    if (!s) return null
    res = { yaw: Math.atan2(-dx, -dz), pitch: s.pitch, ticks: s.ticks }
    const sec = s.ticks / 20                          // lead the target by the flight time
    tx = target.x + vel.x * sec; ty = target.y + (vel.y || 0) * sec * 0; tz = target.z + vel.z * sec
  }
  return res
}

// Does an arrow loosed from `from` (the eye, less 0.1: vanilla) at (yaw, pitch) and full power reach `box` ([x0,y0,z0,x1,y1,z1], the
// target's hitbox grown by 0.3 as vanilla grows it for arrows) before a block cell where solid(x, y, z) is true? Same flight as simulate:
// each tick the segment pos -> pos + v, then v *= DRAG, v.y -= G. A plain line of sight is not enough: the arc rises above it, so a
// skeleton deep in a two-high tunnel took every arrow in the tunnel roof, and one stepping back from a ledge's edge put the ledge's lip
// in the way (C4b, C4e in test/combat-reflex.physics.test.js). -> { clear, ticks, at? }
function clearShot(from, yaw, pitch, box, solid, { v0 = V0, maxTicks = 100 } = {}) {
  let x = from.x, y = from.y, z = from.z
  let vx = -Math.sin(yaw) * Math.cos(pitch) * v0, vy = Math.sin(pitch) * v0, vz = -Math.cos(yaw) * Math.cos(pitch) * v0
  for (let t = 0; t < maxTicks; t++) {
    const p = { x, y, z }, q = { x: x + vx, y: y + vy, z: z + vz }
    const tb = segmentBox(p, q, box), ts = firstSolid(p, q, solid)
    if (tb !== null && (ts === null || tb <= ts.t)) return { clear: true, ticks: t + tb }
    if (ts !== null) return { clear: false, ticks: t + ts.t, at: ts.at }
    x = q.x; y = q.y; z = q.z; vx *= DRAG; vy = vy * DRAG - G; vz *= DRAG
    if (y < from.y - 64) break
  }
  return { clear: false, ticks: maxTicks }
}
// entry fraction (0..1) of the segment p -> q into box [x0,y0,z0,x1,y1,z1], or null
function segmentBox(p, q, b) {
  let t0 = 0, t1 = 1
  const o = [p.x, p.y, p.z], d = [q.x - p.x, q.y - p.y, q.z - p.z]
  for (let k = 0; k < 3; k++) {
    if (Math.abs(d[k]) < 1e-12) { if (o[k] < b[k] || o[k] > b[k + 3]) return null; continue }
    let a = (b[k] - o[k]) / d[k], c = (b[k + 3] - o[k]) / d[k]
    if (a > c) { const s = a; a = c; c = s }
    if (a > t0) t0 = a
    if (c < t1) t1 = c
    if (t0 > t1) return null
  }
  return t0
}
// the first block cell the segment p -> q enters where solid(x, y, z) (an exact voxel walk: a sampled one stepped over a ledge's corner
// that the arrow then clipped): { t (0..1), at } or null
function firstSolid(p, q, solid) {
  let x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z)
  if (solid(x, y, z)) return { t: 0, at: [x, y, z] }
  const dx = q.x - p.x, dy = q.y - p.y, dz = q.z - p.z
  const sx = Math.sign(dx), sy = Math.sign(dy), sz = Math.sign(dz)
  const tdx = dx ? Math.abs(1 / dx) : Infinity, tdy = dy ? Math.abs(1 / dy) : Infinity, tdz = dz ? Math.abs(1 / dz) : Infinity
  let tx = dx ? (sx > 0 ? x + 1 - p.x : p.x - x) * tdx : Infinity
  let ty = dy ? (sy > 0 ? y + 1 - p.y : p.y - y) * tdy : Infinity
  let tz = dz ? (sz > 0 ? z + 1 - p.z : p.z - z) * tdz : Infinity
  for (let i = 0; i < 64; i++) {
    let t
    if (tx <= ty && tx <= tz) { t = tx; x += sx; tx += tdx } else if (ty <= tz) { t = ty; y += sy; ty += tdy } else { t = tz; z += sz; tz += tdz }
    if (t > 1) return null
    if (solid(x, y, z)) return { t, at: [x, y, z] }
  }
  return null
}

const bowItem = (items) => items.find(i => i.name === 'bow') || null
const arrowCount = (items) => items.filter(i => /(^|_)arrow$/.test(i.name)).reduce((s, i) => s + i.count, 0)

module.exports = { V0, G, DRAG, FULL_DRAW_MS, simulate, solvePitch, solveAim, clearShot, bowItem, arrowCount }
