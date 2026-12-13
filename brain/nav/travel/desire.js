// brain/nav/travel/desire: optional improvements to a verified route ("desire paths", ROADMAP), kept behind the build permissions (issue #449).
//
// ROADMAP: "Desire paths (only on verified segments, in this order, always the bot's own project): record every walk; after 3 walks, smooth the stored line to the fastest track
// (model.js does that: seg.fast); clear brush (never fell a trunk); fill 1-block holes and cut 1-block bumps; from 4 walks make dirt path blocks with a stone shovel, at most 10% of
// leg time. No torches along the road." and "Camps, docks and path building count as an agreed job under rule 3 (no digging or placing unless part of an agreed job)."
//
// This file only PROPOSES and AUTHORISES; it digs and places nothing, and nothing in the travel network calls a builder. Every proposal needs, in this order:
//   1. a verified segment (never a scouted, blocked or dead one),
//   2. an agreed job: ctx.permits(kind, pos) must say yes for that exact spot; with no permits function the answer is no (Walter's rule 3),
//   3. a spot outside the no-dig zone / property (ctx.noDigAt(pos)), never a container, bed, ladder or a block something hangs on (the builder's own protections apply again),
//   4. for dirt paths: a shovel in the bag and the 10% time budget.
'use strict'
const { P, d3 } = require('./model')

const KINDS = ['fill-hole', 'cut-bump', 'dirt-path']
const PATH_BUDGET = 0.10        // dirt path blocks may cost at most this share of a leg's walking time

// proposals(seg) -> [{ kind, at: {x,y,z}, why }]   from the stored line only: a 1-block dip followed by a rise is a hole, a 1-block rise followed by a drop is a bump
function proposals(seg, { shovel = false } = {}) {
  if (!seg || !seg.verified || seg.dead || seg.blocked) return []
  const pts = (seg.fast && seg.ok >= 3 ? seg.fast.points : seg.points).map(P)
  const out = terrain(pts).map(({ index, ...proposal }) => proposal)
  if (seg.ok >= 4 && shovel && seg.mode === 'walk') {
    const budgetTicks = Math.floor(seg.ticks * PATH_BUDGET)
    const per = 20                        // a rough 1 s per dirt path block (stone shovel, one use each)
    const n = Math.max(0, Math.min(Math.floor(budgetTicks / per), pts.length))
    for (let i = 0; i < n; i++) out.push({ kind: 'dirt-path', at: { x: Math.floor(pts[i].x), y: Math.floor(pts[i].y) - 1, z: Math.floor(pts[i].z) }, why: `walked ${seg.ok} times` })
  }
  return out
}

function terrain(pts) {
  const out = []
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1], b = pts[i], c = pts[i + 1]
    const dyIn = b.y - a.y, dyOut = c.y - b.y
    if (dyIn <= -0.9 && dyIn >= -1.6 && dyOut >= 0.9 && dyOut <= 1.6) out.push({ index: i, kind: 'fill-hole', at: { x: Math.floor(b.x), y: Math.floor(b.y) - 1, z: Math.floor(b.z) }, why: 'a one-block dip the walk drops into and climbs out of' })
    else if (dyIn >= 0.9 && dyIn <= 1.6 && dyOut <= -0.9 && dyOut >= -1.6) out.push({ index: i, kind: 'cut-bump', at: { x: Math.floor(b.x), y: Math.floor(b.y) - 1, z: Math.floor(b.z) }, why: 'a one-block bump the walk climbs and drops from' })
  }
  return out
}

// authorize(proposal, { permits(kind, pos) -> bool, noDigAt(pos) -> bool, holds(pos) -> bool (a container, bed or ladder there) })
// -> { allowed, why }.   Default: not allowed.
function authorize(p, ctx = {}) {
  if (!p || !KINDS.includes(p.kind)) return { allowed: false, why: 'unknown kind of improvement' }
  if (typeof ctx.permits !== 'function') return { allowed: false, why: 'no agreed job for building here (rule 3: no digging or placing unless asked)' }
  let noDig = false
  try { noDig = !!(ctx.noDigAt && ctx.noDigAt(p.at)) } catch { noDig = true }
  if (noDig) return { allowed: false, why: 'inside the no-dig zone (the property)' }
  let holds = false
  try { holds = !!(ctx.holds && ctx.holds(p.at)) } catch { holds = true }
  if (holds) return { allowed: false, why: 'something that must not be touched is there' }
  let yes = false
  try { yes = !!ctx.permits(p.kind, p.at) } catch { yes = false }
  return yes ? { allowed: true, why: 'an agreed job covers it' } : { allowed: false, why: 'no agreed job covers this spot' }
}

// what could be done now: proposals filtered by authorize; the rest are listed with the reason, so the bot can ask Walter instead of guessing
function optionalPaths(seg, ctx = {}) {
  const all = proposals(seg, { shovel: !!ctx.shovel })
  const allowed = [], refused = []
  for (const p of all) { const a = authorize(p, ctx); (a.allowed ? allowed : refused).push({ ...p, ...a }) }
  return { segment: seg && seg.id, allowed, refused }
}

module.exports = { proposals, terrain, authorize, optionalPaths, KINDS, PATH_BUDGET }
