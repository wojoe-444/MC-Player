// brain/nav/travel/model: the travel network, one world and one player (issue #449, roadmap #439 R2; design: ROADMAP.md "long-distance travel", docs/TRAVEL-NETWORK.md).
//
// What it learns. Every journey the bot WALKED to a verified arrival (nav.goto said ok and the position satisfied the goal) is cut into directed SEGMENTS between
// NODES: a segment is "from A to B in this mode" (walk, stairs, ladder, boat) with the line that was walked, how long it took (game ticks and seconds, mean and
// worst), how reliable it has been (ok walks / all attempts, smoothed), and the supplies it needed (a boat, food points). Walking it back is a different, directed segment.
// Re-walking a stored line updates the same segment instead of adding a copy.
//
// Status of a segment (ROADMAP: "scouted after one walk, verified after a walk back or a second clean walk, blocked after an incident. Returns use verified segments only"):
//   scouted   walked once
//   verified  walked cleanly twice in this direction, or walked cleanly both ways (a round trip)
//   blocked   an attempt to follow it failed, or an incident (a death) happened on it: unusable until a cool-down passes (10 min, doubling each strike, at most 2 h), then ONE retest
//   dead      three strikes in a row: never tried again until the bot walks that line by itself and arrives (a journey recorded through nav.goto revives it as scouted)
//
// What it never does: read the map (only positions the bot itself reached), cross dimensions (the Nether has its own logged network, nav/nether.js), keep a journey that
// teleported or that dug or placed blocks (the route would depend on edits), or merge two worlds or two players (store.js).
'use strict'
const I = require('../../memory/world/ids')

const MIN = 60000, HOUR = 3600000, DAY = 24 * HOUR
const DEFAULTS = {
  nodeMerge: 8, nodeMergeY: 2,           // a journey end within this many blocks (horizontally / vertically) of a node is that node (a staircase's two ends are two nodes)
  step: 3, maxPoints: 160,               // vertex spacing of a stored line, and the most vertices one segment keeps
  minJourney: 24, maxJump: 12,           // a journey shorter than this is not a route; a step longer than this between samples is a teleport or a respawn
  minRunBlocks: 4, minBoat: 12, minStairsDy: 3, // a stairs / boat / ladder run shorter than this is part of the walk
  lineTol: 4,                            // a re-walk stays within this many blocks of the stored line to be the same segment
  staleMs: 14 * DAY, expireMs: 60 * DAY, staleFactor: 0.85,
  blockBaseMs: 10 * MIN, blockMaxMs: 2 * HOUR, deadStrikes: 3,
  snap: 24,                              // how far from a node the bot may be and still use the network from there
  obstacleCell: 12,                      // a "recurring obstacle" is the same place pair, quantised to this many blocks
  obstacleProximity: false,
  caps: { nodes: 300, segments: 600, obstacles: 120, plans: 6, incidents: 50 }
}
const BOAT = /(^|_)(boat|raft)$/
const GENERIC_LABEL = /^(there|here|test|the (block|chest|spot)|to the .*|\?+|)$/i

const d3 = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
const dh = (a, b) => Math.hypot(a.x - b.x, a.z - b.z)
const r1 = (v) => Math.round(v * 10) / 10
const P = (a) => ({ x: a[0], y: a[1], z: a[2] })
const pt = (p) => [r1(p.x), r1(p.y), r1(p.z)]
const lenOf = (pts) => { let l = 0; for (let i = 1; i < pts.length; i++) l += d3(P(pts[i - 1]), P(pts[i])); return l }
const bagHasBoat = (bag) => Object.keys((bag && bag.items) || {}).some(n => BOAT.test(n) && bag.items[n] > 0)

function createNetwork({ store, now = Date.now, log = () => {}, cfg = {}, pathObserver }) {
  const C = { ...DEFAULTS, ...cfg, caps: { ...DEFAULTS.caps, ...(cfg.caps || {}) } }
  const D = store.data
  const dim0 = 'overworld'
  const stats = { journeys: 0, kept: 0, segmentsCreated: 0, segmentsUpdated: 0, refused: 0 }
  const id = (prefix) => `${prefix}${++D.seq}`
  const commit = () => { if (!store.status.readOnly) store.save() }
  const refuse = (why, extra = {}) => { D.rejected[why] = (D.rejected[why] || 0) + 1; D.rejected.last = { why, at: now(), ...extra }; stats.refused++; commit(); return { ok: false, why, ...extra } }

  // ---------------------------------------------------------------- nodes
  const nodes = () => Object.values(D.nodes)
  const segments = () => Object.values(D.segments)
  const node = (nid) => D.nodes[nid] || null
  const KIND_RANK = { camp: 3, dock: 2, place: 1, junction: 0 }

  function nearestNode(pos, r = C.nodeMerge, { dim = dim0, ry = C.nodeMergeY, kinds = null } = {}) {
    let best = null
    for (const n of nodes()) {
      if (n.dim !== dim || (kinds && !kinds.includes(n.kind))) continue
      const h = dh(n, pos), v = Math.abs(n.y - pos.y)
      if (h > r || v > ry) continue
      const d = h + v * 0.5
      if (!best || d < best.d) best = { n, d }
    }
    return best ? best.n : null
  }
  function addNode({ pos, name = null, kind = 'junction', source = 'walked', dim = dim0, shelter = false, camp = null }) {
    let n = nearestNode(pos, C.nodeMerge, { dim })
    const label = name && !GENERIC_LABEL.test(String(name).trim()) ? String(name).trim().slice(0, 40) : null
    if (n) {
      if (label && !n.name) n.name = label
      if ((KIND_RANK[kind] || 0) > (KIND_RANK[n.kind] || 0)) n.kind = kind
      if (shelter) n.shelter = true
      if (camp) n.camp = { ...(n.camp || {}), ...camp }
      return n
    }
    n = { id: id('n'), kind: label && kind === 'junction' ? 'place' : kind, name: label, dim, x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z), source, t: now(), shelter: !!shelter, lost: false }
    if (camp) n.camp = { ...camp }
    D.nodes[n.id] = n
    return n
  }
  const byName = (name) => { const q = String(name || '').trim().toLowerCase(); return nodes().find(n => n.name && n.name.toLowerCase() === q) || null }

  // A camp is a node with a bed and a door; it is a shelter until an arrival check says it is not (arriveCamp).
  function noteCamp({ name = null, pos, bed = true, door = true, sig = null, dim = dim0 }) {
    if (!I.isPos(pos)) return refuse('invalid', { what: 'camp position' })
    const n = addNode({ pos, name, kind: 'camp', source: 'camp', dim, shelter: true, camp: { bed: !!bed, door: !!door, sig: sig || null, built: now(), checked: null, repairs: 0 } })
    n.kind = 'camp'; n.shelter = true; n.lost = false
    commit()
    return n
  }
  // The result of the bot's own look at a camp it has reached (camp.js verdict): ok keeps it, repairable asks for a repair, lost removes the shelter promise.
  function arriveCamp(nid, verdict) {
    const n = node(nid); if (!n || n.kind !== 'camp') return null
    n.camp = { ...(n.camp || {}), checked: now(), last: { ok: !!verdict.ok, lost: !!verdict.lost, problems: (verdict.problems || []).slice(0, 6) } }
    if (verdict.lost) { n.lost = true; n.shelter = false }
    else if (verdict.ok) { n.lost = false; n.shelter = true }
    else n.camp.repairs = (n.camp.repairs || 0) + 1
    commit()
    return n
  }

  // ---------------------------------------------------------------- segments
  function thin(points, times) {
    const out = []
    let step = C.step
    const total = lenOf(points.map(pt))
    if (total / step > C.maxPoints) step = Math.ceil(total / C.maxPoints)
    for (const p of points) if (!out.length || d3(P(out[out.length - 1]), p) >= step) {
      out.push(pt(p))
      times?.push(p.tk)
    }
    const last = points[points.length - 1]
    if (out.length && d3(P(out[out.length - 1]), last) > 0.4) {
      out.push(pt(last))
      times?.push(last.tk)
    }
    return out
  }
  // every vertex of the new walk is close to the stored line (and the other way round for the ends): the same route
  function sameLine(pts, line) {
    const near = (p, l) => l.some(q => d3(P(p), P(q)) <= C.lineTol + C.step / 2)
    return pts.every(p => near(p, line))
  }
  const reverseOf = (s) => segments().find(o => o.a === s.b && o.b === s.a && o.mode === s.mode && sameLine(o.points, s.points)) || null

  const verifiedNow = (s) => !!s.verified
  function status(s) { return s.dead ? 'dead' : s.blocked ? 'blocked' : s.verified ? 'verified' : 'scouted' }
  // (ok + 1) / (all + 2): one clean walk is 0.67, two 0.75, five 0.86, ten 0.92; a failure counts against it. Old lines are discounted, never trusted for ever.
  function reliability(s, t = now()) {
    const base = (s.ok + 1) / (s.ok + s.fail + 2)
    return Math.round(base * (t - s.last > C.staleMs ? C.staleFactor : 1) * 100) / 100
  }
  const isStale = (s, t = now()) => t - s.last > C.staleMs
  // usable({ allowScouted }): the answer is { ok, why?, retest?, stale? }. A blocked segment is retried once its cool-down has passed (retest: true).
  function usable(s, { allowScouted = false, t = now() } = {}) {
    if (s.dead) return { ok: false, why: 'dead' }
    if (t - s.last > C.expireMs) return { ok: false, why: 'expired' }
    let retest = false
    if (s.blocked) { if (t < s.blocked.until) return { ok: false, why: 'blocked' }; retest = true }
    if (!s.verified && !allowScouted) return { ok: false, why: 'unverified' }
    return { ok: true, retest, stale: isStale(s, t) }
  }
  function maybeVerify(s) {
    if (s.verified) return
    if (s.ok >= 2) { s.verified = true; s.verifiedBy = 'repeat'; return }
    const rev = reverseOf(s)
    if (rev && rev.ok >= 1 && s.ok >= 1) { s.verified = true; s.verifiedBy = 'round-trip'; if (!rev.verified) { rev.verified = true; rev.verifiedBy = 'round-trip' } }
  }
  function creditWalk(s, { ticks, secs, supplies, night, points }) {
    s.ok++; s.last = now()
    const k = s.ok
    s.ticks = Math.round((s.ticks * (k - 1) + ticks) / k)
    s.secs = r1((s.secs * (k - 1) + secs) / k)
    s.minTicks = s.minTicks == null ? ticks : Math.min(s.minTicks, ticks)
    s.maxTicks = Math.max(s.maxTicks || 0, ticks)
    s.secsMax = Math.max(s.secsMax || 0, r1(secs))
    s.supplies.food = Math.max(s.supplies.food || 0, supplies.food || 0)
    for (const [it, c] of Object.entries(supplies.items || {})) s.supplies.items[it] = Math.max(s.supplies.items[it] || 0, c)
    if (night) s.night++
    // the fastest clean walk becomes the line to follow once the route has been walked three times ("after 3 walks, smooth the stored line to the fastest track")
    if (points && (!s.fast || ticks < s.fast.ticks)) s.fast = { ticks, points }
    if (s.blocked || s.dead) { s.blocked = null; s.dead = false; s.strikes = 0 }       // it was walked to the end by the bot itself: it works again
  }

  // ---------------------------------------------------------------- journeys
  // j = { dim, samples: [{ x, y, z, t (ms from the start), tk (ticks), mode }], from: label?, to: label?, startTod, supplies: { foodDrop, items0, items1 } }
  function splitRuns(samples) {
    const modes = samples.map(s => s.mode || 'walk')
    const starts = [0]
    for (let i = 1; i < samples.length; i++) if (modes[i] !== modes[i - 1]) starts.push(i)
    // runs as [from, to] sample indexes; a run ends on the sample where the next one starts
    const runs = starts.map((i0, k) => ({ mode: modes[i0], i0, i1: k + 1 < starts.length ? starts[k + 1] : samples.length - 1 }))
    const length = (r) => lenOf(samples.slice(r.i0, r.i1 + 1).map(s => pt(s)))
    const dy = (r) => Math.abs(samples[r.i1].y - samples[r.i0].y)
    const big = (r) => r.mode === 'walk' || (r.mode === 'boat' ? length(r) >= C.minBoat : (r.mode === 'stairs' || r.mode === 'ladder') ? dy(r) >= C.minStairsDy && length(r) >= C.minRunBlocks : false)
    for (const r of runs) if (!big(r)) r.mode = 'walk'
    const merged = []
    for (const r of runs) {
      const last = merged[merged.length - 1]
      if (last && last.mode === r.mode) last.i1 = r.i1
      else merged.push({ ...r })
    }
    return merged
  }

  function recordJourney(j) {
    stats.journeys++
    if (!j || !Array.isArray(j.samples) || j.samples.length < 2) return refuse('invalid', { what: 'no samples' })
    if (I.normDim(j.dim) !== dim0) return refuse('otherDim')
    const S = j.samples
    for (let i = 1; i < S.length; i++) if (d3(S[i - 1], S[i]) > C.maxJump) return refuse('jump', { at: [Math.round(S[i].x), Math.round(S[i].y), Math.round(S[i].z)] })
    if (j.edited) return refuse('edited')
    const net = d3(S[0], S[S.length - 1])
    if (net < C.minJourney) return refuse('tooShort')
    const totalTicks = Math.max(1, (S[S.length - 1].tk || 0) - (S[0].tk || 0)), totalMs = Math.max(1, (S[S.length - 1].t || 0) - (S[0].t || 0))
    const startTod = Number.isFinite(j.startTod) ? j.startTod : null
    const sup = j.supplies || {}
    const runs = splitRuns(S)
    const observePath = pathObserver?.()
    const made = [], touched = []
    let prevNode = null
    runs.forEach((r, idx) => {
      const sl = S.slice(r.i0, r.i1 + 1)
      const times = observePath ? [] : null
      const pts = thin(sl, times)
      if (pts.length < 2) return
      const first = idx === 0, lastRun = idx === runs.length - 1
      const nA = prevNode || addNode({ pos: sl[0], name: first ? j.from : null, kind: r.mode === 'boat' ? 'dock' : 'junction' })
      const nB = addNode({ pos: sl[sl.length - 1], name: lastRun ? j.to : null, kind: r.mode === 'boat' || (runs[idx + 1] && runs[idx + 1].mode === 'boat') ? 'dock' : 'junction' })
      prevNode = nB
      if (nA.id === nB.id) return
      const ticks = Math.max(1, (sl[sl.length - 1].tk || 0) - (sl[0].tk || 0) || Math.round(totalTicks * (r.i1 - r.i0) / (S.length - 1)))
      const ms = Math.max(1, (sl[sl.length - 1].t || 0) - (sl[0].t || 0) || Math.round(totalMs * (r.i1 - r.i0) / (S.length - 1)))
      const share = ticks / totalTicks
      const supplies = { food: Math.max(0, Math.round((sup.foodDrop || 0) * share * 10) / 10), items: r.mode === 'boat' ? { boat: 1 } : {} }
      const todEnd = startTod == null ? null : (startTod + Math.round(((sl[sl.length - 1].tk || 0) - (S[0].tk || 0)))) % 24000
      const night = todEnd != null && todEnd >= 12000 && todEnd < 23000
      let seg = segments().find(o => o.a === nA.id && o.b === nB.id && o.mode === r.mode && sameLine(pts, o.points))
      if (seg) { creditWalk(seg, { ticks, secs: ms / 1000, supplies, night, points: pts }); stats.segmentsUpdated++ }
      else {
        seg = { id: id('s'), a: nA.id, b: nB.id, mode: r.mode, dim: dim0, length: Math.round(lenOf(pts)), points: pts, fast: null, ok: 0, fail: 0, ticks: 0, secs: 0, minTicks: null, maxTicks: 0, secsMax: 0, night: 0,
          supplies: { food: 0, items: {} }, verified: false, verifiedBy: null, blocked: null, dead: false, strikes: 0, first: now(), last: now() }
        creditWalk(seg, { ticks, secs: ms / 1000, supplies, night, points: null })
        D.segments[seg.id] = seg; stats.segmentsCreated++
      }
      maybeVerify(seg)
      if (observePath && !made.includes(seg.id)) observePath(seg, pts, times, sl)
      else if (seg.crossings) delete seg.crossings
      for (const o of segments()) if (o.a === seg.b && o.b === seg.a && o.mode === seg.mode && !o.verified) maybeVerify(o)
      made.push(seg.id); touched.push(seg)
    })
    stats.kept++
    enforceCaps()
    commit()
    return { ok: true, segments: made, nodes: [...new Set(touched.flatMap(s => [s.a, s.b]))] }
  }

  // ---------------------------------------------------------------- following: outcomes, blocks, incidents
  function block(sid, { reason = 'blocked', cell = null } = {}) {
    const s = D.segments[sid]; if (!s) return null
    delete s.crossings
    s.strikes = (s.strikes || 0) + 1
    const span = Math.min(C.blockMaxMs, C.blockBaseMs * Math.pow(2, s.strikes - 1))
    s.blocked = { reason: String(reason).slice(0, 60), cell: cell ? [Math.round(cell.x), Math.round(cell.y), Math.round(cell.z)] : null, at: now(), until: now() + span, strikes: s.strikes }
    if (s.strikes >= C.deadStrikes) s.dead = true
    commit()
    return s
  }
  // Every segment (either direction) with a vertex within `radius` of a cell shares that cause: a block placed on a bridge stops the way back too.
  function blockCell(cell, { reason = 'obstructed', radius = 2.5, except = null } = {}) {
    const hit = []
    for (const s of segments()) {
      if (s.id === except) continue
      if (s.blocked && now() < s.blocked.until && s.blocked.reason === reason) continue
      if (s.points.some(p => d3(P(p), cell) <= radius)) { block(s.id, { reason, cell }); hit.push(s.id) }
    }
    return hit
  }
  // The result of following a stored segment. ok: it was walked to its end (cleanly: counts as a walk). Not ok: invalidated now, with the cell where it failed.
  function noteWalk(sid, { ok, ticks = 0, ms = 0, reason = 'failed', cell = null, supplies = null } = {}) {
    const s = D.segments[sid]; if (!s) return null
    if (ok) {
      delete s.crossings // a followed leg has no local timing evidence
      creditWalk(s, { ticks: ticks || s.ticks, secs: (ms || s.secs * 1000) / 1000, supplies: supplies || { food: 0, items: {} }, night: false, points: null })
      maybeVerify(s)
      commit()
      return s
    }
    s.fail++; s.lastFail = { reason: String(reason).slice(0, 60), cell: cell ? [Math.round(cell.x), Math.round(cell.y), Math.round(cell.z)] : null, at: now() }
    block(sid, { reason, cell })
    if (cell) blockCell(cell, { reason: `shared: ${reason}`, radius: 2.5, except: sid })
    commit()
    return s
  }
  function unblock(sid) { const s = D.segments[sid]; if (!s) return false; s.blocked = null; s.dead = false; s.strikes = 0; commit(); return true }
  // an incident on or beside a segment (the bot died there): block everything that passes within 6 blocks, remembered in the log
  function incident(pos, kind = 'death') {
    D.incidents.push({ kind, x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z), at: now() })
    if (D.incidents.length > C.caps.incidents) D.incidents.shift()
    const hit = blockCell(pos, { reason: kind, radius: 6 })
    commit()
    return hit
  }

  // ---------------------------------------------------------------- recurring obstacles (what the bot meets again and again on its way to the same place)
  const q = (v) => Math.floor(v / C.obstacleCell)
  const rounded = p => [Math.round(p.x), Math.round(p.y), Math.round(p.z)]
  const anchor = a => Array.isArray(a) && a.length === 3 && a.every(Number.isSafeInteger)
  function resolveObstacle(from, to, proximity = C.obstacleProximity) {
    const cell = `${q(from.x)},${q(from.z)}>${q(to.x)},${q(to.z)}`
    if (proximity !== true) return { key: cell }

    // Compare at persisted precision. Never move the first hit or pool counts across records.
    const [x, y, z] = rounded(from), goal = rounded(to)
    const horizontal = !Number.isFinite(to.y) || to.horizontal === true
    if (horizontal) goal[1] = y
    const dx = goal[0] - x, dz = goal[2] - z
    let best = null, rank = Infinity, distance = Infinity, nearbyUntil = 0
    for (const [key, o] of Object.entries(D.obstacles)) {
      if (!o || !anchor(o.from) || !anchor(o.to)) continue
      const [ax, ay, az] = o.from
      const dy = Math.abs(ay - y)
      if (dy > 1 || goal[0] !== o.to[0] || goal[2] !== o.to[2]) continue
      if (goal[1] !== o.to[1] && !(horizontal && o.to[1] === ay)) continue
      const d = Math.hypot(ax - x, az - z)
      if (d > 4) continue
      // A nearby goal can be approached from opposite sides. Require aligned horizontal bearings.
      const bx = goal[0] - ax, bz = goal[2] - az
      const scale = Math.hypot(dx, dz) * Math.hypot(bx, bz)
      if (d && (!scale || dx * bx + dz * bz < 0.95 * scale)) continue
      // A step can change both start Y and a horizontal goal's fallback Y.
      // Respect the deadline without copying it or crediting a hit to another floor.
      if (dy) {
        if (o.coolUntil > nearbyUntil) nearbyUntil = o.coolUntil
        continue
      }
      // An exact anchor may outlive eviction and recreation of its unsuffixed cell.
      const priority = (d === 0 ? 0 : 2) + (key === cell ? 0 : 1)
      if (priority < rank || (priority === rank && (d < distance || (d === distance && key < best)))) {
        best = key; rank = priority; distance = d
      }
    }
    // Distinct encounters can also share a cell. Keep both in the same capped, persisted map.
    const key = best || (D.obstacles[cell] ? `${cell}:${x},${y},${z}>${goal}` : cell)
    return { key, nearbyUntil }
  }
  const okey = (from, to) => resolveObstacle(from, to).key
  function noteObstacle({ from, to, err = null }) {
    if (!I.isPos(from) || !I.isPos(to)) return 0
    const k = okey(from, to)
    const o = D.obstacles[k] || (D.obstacles[k] = { n: 0, first: now(), from: rounded(from), to: rounded(to) })
    o.n++; o.last = now(); o.err = err ? String(err).slice(0, 40) : o.err
    const keys = Object.keys(D.obstacles)
    if (keys.length > C.caps.obstacles) { keys.sort((a, b) => D.obstacles[a].last - D.obstacles[b].last); for (const kk of keys.slice(0, keys.length - C.caps.obstacles)) delete D.obstacles[kk] }
    commit()
    return o.n
  }
  // the bot tried a verified route over this obstacle: ok resets, two failures in a row put the obstacle on a 30 minute cool-down (nothing is retried in a loop)
  function obstacleTried(from, to, ok) {
    const o = D.obstacles[okey(from, to)]; if (!o) return null
    o.tries = (o.tries || 0) + 1
    if (ok) { o.fails = 0; o.coolUntil = 0 } else { o.fails = (o.fails || 0) + 1; if (o.fails >= 2) o.coolUntil = now() + 30 * MIN }
    commit()
    return o
  }
  function cooldownUntil({ key, nearbyUntil = 0 }) {
    return Math.max(D.obstacles[key]?.coolUntil || 0, nearbyUntil)
  }
  function obstacleCool(from, to) {
    return Math.max(0, cooldownUntil(resolveObstacle(from, to)) - now())
  }
  // Two reads of the same pre-hit history. Neither lookup registers a new anchor.
  function obstaclePair(from, to) {
    const t = now()
    function prior(proximity) {
      const match = resolveObstacle(from, to, proximity)
      const n = D.obstacles[match.key]?.n
      return { key: match.key, hits: Number.isFinite(n) ? n : 0, cooling: cooldownUntil(match) > t }
    }
    const cell = prior(false), proximity = prior(true)
    const relation = cell.key === proximity.key ? 'agreement'
      : proximity.key.startsWith(cell.key + ':') ? 'in-cell-split' : 'cross-cell-merge'
    return { cell, proximity, relation }
  }
  const obstacleHits = (from, to) => { const o = D.obstacles[okey(from, to)]; return o ? o.n : 0 }
  function obstacleSolved(from, to, by) { const o = D.obstacles[okey(from, to)]; if (o) { o.solvedBy = by; o.solvedAt = now(); commit() } }

  // ---------------------------------------------------------------- plans that outlive a day (plan.js owns their shape)
  const plans = () => Object.values(D.plans)
  function savePlan(p) {
    D.plans[p.id] = p
    const ids = Object.keys(D.plans)
    if (ids.length > C.caps.plans) { ids.sort((a, b) => D.plans[a].updated - D.plans[b].updated); for (const k of ids.slice(0, ids.length - C.caps.plans)) if (D.plans[k].state !== 'active') delete D.plans[k] }
    commit()
    return p
  }
  const getPlan = (pid) => D.plans[pid] || null
  const newPlanId = () => id('p')

  // ---------------------------------------------------------------- bounds
  function enforceCaps() {
    const segs = segments()
    if (segs.length > C.caps.segments) {
      const t = now()
      const value = (s) => (s.verified ? 1000 : 0) + Math.min(s.ok, 20) * 20 + (s.dead ? -500 : 0) + (s.blocked ? -100 : 0) - (t - s.last) / DAY
      segs.sort((a, b) => value(a) - value(b))
      for (const s of segs.slice(0, segs.length - C.caps.segments)) delete D.segments[s.id]
    }
    if (nodes().length > C.caps.nodes) {
      const used = new Set(segments().flatMap(s => [s.a, s.b]))
      for (const n of nodes()) if (!used.has(n.id) && !n.name && n.kind === 'junction') delete D.nodes[n.id]
      const left = nodes()
      if (left.length > C.caps.nodes) { left.sort((a, b) => a.t - b.t); for (const n of left.slice(0, left.length - C.caps.nodes)) if (!used.has(n.id) && n.kind !== 'camp') delete D.nodes[n.id] }
    }
    // no segment may point at a node that is gone
    for (const s of segments()) if (!D.nodes[s.a] || !D.nodes[s.b]) delete D.segments[s.id]
  }

  function summary(t = now()) {
    const segs = segments()
    const by = { scouted: 0, verified: 0, blocked: 0, dead: 0 }
    for (const s of segs) by[status(s)]++
    return { world: D.world.id, player: D.player, nodes: nodes().length, camps: nodes().filter(n => n.kind === 'camp').length, segments: segs.length, ...by, stale: segs.filter(s => isStale(s, t)).length,
      blocks: Math.round(segs.filter(s => usable(s, { t }).ok).reduce((n, s) => n + s.length, 0)), obstacles: Object.keys(D.obstacles).length, plans: plans().length, rejected: D.rejected, ...stats, file: store.file, loaded: store.status.loaded, readOnly: store.status.readOnly, quarantined: store.status.quarantined }
  }

  return {
    cfg: C, data: D, store, stats, now,
    nodes, segments, node, nearestNode, addNode, byName, noteCamp, arriveCamp,
    recordJourney, noteWalk, block, blockCell, unblock, incident,
    usable, reliability, isStale, status, reverseOf, verified: verifiedNow,
    noteObstacle, obstacleHits, obstacleSolved, obstacleTried, obstacleCool, obstacleKey: okey, obstaclePair,
    plans, savePlan, getPlan, newPlanId, commit, summary, enforceCaps
  }
}

module.exports = { createNetwork, DEFAULTS, BOAT, bagHasBoat, d3, dh, P, lenOf }
