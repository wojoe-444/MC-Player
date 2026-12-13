// brain/nav/travel/follow: walk a planned route, leg by leg (issue #449). It uses the plain pathfinder only (nav.gotoOnce: doors, hazards, stuck recovery; no digging, no
// placing), toward the vertices of the stored line, about 6 blocks apart, so every step is a short search the planner can always answer.
//
//   const r = await follow({ net, nav, goals, bot, legs, isAborted, boat, ticks, log })
//   // r = { ok: true, walked: [segId] } | { ok: false, failed: segId, cell, why, walked, aborted? }
//
// What it reports to the network: a leg walked to its end is a walk (time, reliability, verification); a leg that could not be walked is INVALIDATED on the spot
// (model.noteWalk: blocked with a cool-down, every other segment through the same cell too) and the caller replans, so the same edge is never asked twice in a row.
// A leg that cannot be tried because the bot lacks the means (a boat leg and no boat driver) is not the segment's fault: it is reported, never blocked.
'use strict'
const { P, d3, dh } = require('./model')

const GAP = 6              // blocks between the vertices walked to
const STEP_MS = 25000      // one vertex may take this long
const TOL = 3.5            // arriving at the end of a leg means being within this many blocks of its last vertex (horizontally)

// the vertices to walk to: the stored (or, after three walks, the fastest) line thinned to GAP blocks, always ending on its last point
function waypointsOf(seg) {
  const line = seg.fast && seg.ok >= 3 ? seg.fast.points : seg.points
  const out = []
  for (const p of line) if (!out.length || d3(P(out[out.length - 1]), P(p)) >= GAP) out.push(p)
  const last = line[line.length - 1]
  if (out[out.length - 1] !== last) out.push(last)
  return out
}

async function follow({ net, nav, goals, bot, legs, onDispatch, isAborted = () => false, boat = null, ticks = () => 0, log = () => {}, label = 'the verified route' }) {
  const walked = []
  for (const leg of legs) {
    const seg = leg.seg || leg
    if (isAborted()) return { ok: false, aborted: true, why: 'aborted', walked }
    const t0 = net.now(), k0 = ticks()
    if (seg.mode === 'boat') {
      if (!boat || typeof boat.cross !== 'function') return { ok: false, failed: seg.id, why: 'no boat driver', nofault: true, walked }
      let r
      try { r = await boat.cross(seg, { isAborted }) } catch (e) { r = { ok: false, err: e.message } }
      if (!r || !r.ok) { net.noteWalk(seg.id, { ok: false, reason: 'boat: ' + ((r && r.err) || 'failed'), cell: P(seg.points[seg.points.length - 1]) }); return { ok: false, failed: seg.id, why: (r && r.err) || 'boat failed', cell: P(seg.points[0]), walked } }
    } else {
      const wps = waypointsOf(seg)
      for (let i = 0; i < wps.length; i++) {
        if (isAborted()) return { ok: false, aborted: true, why: 'aborted', walked }
        const w = P(wps[i])
        const goal = new goals.GoalNear(Math.floor(w.x), Math.floor(w.y), Math.floor(w.z), 1.5)
        onDispatch?.(seg)
        const r = await nav.gotoOnce(goal, { label: `${label} (${seg.id} ${i + 1}/${wps.length})`, ms: STEP_MS, isAborted, noLadders: seg.mode !== 'ladder' })
        if (r.ok) continue
        if (isAborted() || r.err === 'aborted' || r.err === 'replaced' || r.err === 'goal changed') return { ok: false, aborted: true, why: r.err || 'aborted', walked }
        log(`travel: ${seg.id} stopped at vertex ${i + 1}/${wps.length} (${w.x.toFixed(0)},${w.y.toFixed(0)},${w.z.toFixed(0)}): ${r.err}`)
        net.noteWalk(seg.id, { ok: false, reason: r.err || 'failed', cell: w })
        return { ok: false, failed: seg.id, cell: w, why: r.err || 'failed', walked }
      }
    }
    const end = P(seg.points[seg.points.length - 1]), me = bot.entity.position
    if (dh(me, end) > TOL) { net.noteWalk(seg.id, { ok: false, reason: 'ended short of the segment', cell: end }); return { ok: false, failed: seg.id, cell: end, why: 'ended short', walked } }
    net.noteWalk(seg.id, { ok: true, ticks: Math.max(1, ticks() - k0) || seg.ticks, ms: net.now() - t0 })
    walked.push(seg.id)
  }
  return { ok: true, walked }
}

module.exports = { follow, waypointsOf, GAP, TOL }
