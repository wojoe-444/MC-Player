// brain/autopilot/vista.js: how good a view is from where the bot stands (issue #457). Fair play only: a column counts when a straight line from the bot's eye to its
// surface passes through no solid block (the same idea as brain/los.js, so nothing is "seen" through a hill or a wall). It reads only blocks the bot's client has loaded.
// Pure given S.block / S.v: no bot, no writes, no clock.
//
//   scan(S, pos, { skyOpen })  ->  { score 0..1, seen, lower, water, rise, tags[], known } | null (nothing loaded, or not enough known columns to say)
//   tags:  height (a real drop below me on a good part of the compass)  water (several columns of water in view)  wide (an open, far view from somewhat above)
'use strict'

const RADII = [10, 20, 32]
const DIRS = 8
const EYE = 1.62
const solid = (b) => !!b && b.boundingBox === 'block'

// first solid or liquid block going down from y0 to y1 in one column; null when the column is not loaded
function surface(S, x, z, y0, y1) {
  for (let y = y0; y >= y1; y--) {
    const b = S.block(S.v(x, y, z))
    if (!b) return y === y0 ? null : { y: y + 1, name: 'unknown' }
    if (solid(b) || /water|lava/.test(b.name)) return { y, name: b.name }
  }
  return { y: y1, name: 'void' }
}

// is the straight line from the eye to (tx, ty, tz) free of solid blocks? Stepped every half block; the start and end cells are not tested.
function clearLine(S, eye, tx, ty, tz) {
  const dx = tx - eye.x, dy = ty - eye.y, dz = tz - eye.z, len = Math.hypot(dx, dy, dz)
  const n = Math.ceil(len * 2)
  const start = [Math.floor(eye.x), Math.floor(eye.y), Math.floor(eye.z)], end = [Math.floor(tx), Math.floor(ty), Math.floor(tz)]
  for (let k = 1; k < n; k++) {
    const t = k / n, x = Math.floor(eye.x + dx * t), y = Math.floor(eye.y + dy * t), z = Math.floor(eye.z + dz * t)
    if ((x === start[0] && y === start[1] && z === start[2]) || (x === end[0] && y === end[1] && z === end[2])) continue
    const b = S.block(S.v(x, y, z))
    if (b && solid(b)) return false
  }
  return true
}

function scan(S, pos, { skyOpen = true } = {}) {
  const px = Math.floor(pos.x), py = Math.floor(pos.y), pz = Math.floor(pos.z)
  const eye = { x: pos.x, y: py + EYE, z: pos.z }
  let known = 0, seen = 0, lower = 0, water = 0
  const vis = []
  for (const r of RADII) for (let d = 0; d < DIRS; d++) {
    const a = (d / DIRS) * Math.PI * 2, x = px + Math.round(Math.cos(a) * r), z = pz + Math.round(Math.sin(a) * r)
    const s = surface(S, x, z, py + 12, py - 40)
    if (!s) continue
    known++
    if (!clearLine(S, eye, x + 0.5, s.y + 1, z + 0.5)) continue
    seen++; vis.push(s.y)
    if (/water/.test(s.name)) water++
    if (s.y + 1 <= py - 3) lower++
  }
  if (known < 12) return null                                  // too little loaded to say anything honest
  const seenF = seen / known, lowerF = lower / known
  // "how far below me is the low ground I can see": the lower quartile of what is in view (a cliff edge looks down over a quarter to a half of the compass, and that is a full outlook)
  vis.sort((a, b) => a - b)
  const rise = vis.length ? py - vis[Math.floor(vis.length * 0.25)] : 0
  const score = Math.round(Math.min(1, 0.6 * Math.min(1, lowerF / 0.35) + 0.4 * seenF) * 100) / 100
  const tags = []
  if (skyOpen && lowerF >= 0.2 && rise >= 8) tags.push('height')
  if (water >= 3 && seenF >= 0.4) tags.push('water')
  if (skyOpen && seenF >= 0.8 && known >= 20 && rise >= 3) tags.push('wide')
  return { score, seen: Math.round(seenF * 100) / 100, lower: Math.round(lowerF * 100) / 100, water, rise, tags, known }
}

module.exports = { scan, clearLine, surface, RADII }
