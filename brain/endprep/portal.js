// brain/endprep/portal: what the bot saw of an End portal (issue #742, CIV-32). Pure.
// An End portal is a ring of 12 end_portal_frame blocks around a 3 by 3 hole: three on each side, none on the corners. The bot reports only
// the frames it saw with a clear line of sight, so a frame it did not see is unknown: it counts as still needing an eye, never as filled.
'use strict'

const RING = []
for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) if ((Math.abs(dx) === 2 && Math.abs(dz) <= 1) || (Math.abs(dz) === 2 && Math.abs(dx) <= 1)) RING.push([dx, dz])
const FRAMES = RING.length
const keyOf = (pos) => pos.join(',')

const ringAround = (center) => RING.map(([dx, dz]) => [center[0] + dx, center[1], center[2] + dz])

// the centre of the ring that holds the most of the seen frames (all on one level); null when none, ambiguous when two centres tie
function centerOf(frames) {
  const score = new Map()
  for (const frame of frames) for (const [dx, dz] of RING) {
    const key = keyOf([frame.pos[0] - dx, frame.pos[1], frame.pos[2] - dz])
    score.set(key, (score.get(key) || 0) + 1)
  }
  let best = null, bestScore = 0, tie = false
  for (const [key, n] of score) {
    if (n > bestScore) { best = key; bestScore = n; tie = false } else if (n === bestScore) tie = true
  }
  if (!best) return null
  return { center: best.split(',').map(Number), matched: bestScore, ambiguous: tie }
}

// frames: [{ pos: [x, y, z], eye: bool }] seen from any stance; portalSeen: an end_portal block was seen inside the ring (already open)
// -> { center, seen, eyes, missing, complete, open, ambiguous, unseen: [pos] }
function assessPortal(frames = [], { portalSeen = false } = {}) {
  const unique = new Map()
  for (const frame of frames) if (frame && Array.isArray(frame.pos)) unique.set(keyOf(frame.pos), { pos: frame.pos, eye: !!frame.eye })
  const list = [...unique.values()]
  const found = centerOf(list)
  if (!found) return { center: null, seen: 0, eyes: 0, missing: FRAMES, complete: false, open: !!portalSeen, ambiguous: false, unseen: [] }
  const ring = ringAround(found.center)
  const inRing = ring.map(pos => unique.get(keyOf(pos))).filter(Boolean)
  const eyes = inRing.filter(frame => frame.eye).length
  const open = !!portalSeen || eyes === FRAMES
  return {
    center: found.center, seen: inRing.length, eyes, missing: open ? 0 : FRAMES - eyes, complete: inRing.length === FRAMES, open,
    ambiguous: found.ambiguous, unseen: ring.filter(pos => !unique.has(keyOf(pos)))
  }
}

module.exports = { assessPortal, ringAround, centerOf, RING, FRAMES }
