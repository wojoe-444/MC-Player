// brain/nav/travel/plan: planning over the travel network (issue #449). Pure functions of the network, a clock and what the bot carries; nothing here moves the bot.
//
//   route(net, from, to, opts)        the cheapest chain of usable segments, with the time it should take, how reliable it is and what it needs (a boat, food)
//   planReturn(net, opts)             "get back before night": home if the worst-case walk ends before dusk, else the nearest camp that does, else say so
//   itinerary(net, opts)              a trip of several days cut into walking days that each end at a camp (or the destination) before dusk
//   startPlan / resumePlan / advance  an itinerary that lives in the network file, so it survives a restart, a sleep and a day of the in-game clock
//
// Rules it keeps (ROADMAP.md "long-distance travel"): returns use VERIFIED segments only; walking is safe about ticks 0 to 11,500 of a day; a day ends at a shelter
// (a camp that was not marked lost); a segment that is blocked, dead or expired is never planned over; a boat segment needs a boat in the bag; a route whose worst case
// does not fit is refused, not hoped for. The planner proposes; the bot and its own safety modules decide.
'use strict'
const { BOAT, dh, P } = require('./model')

const FOOD = { bread: 5, baked_potato: 5, cooked_beef: 8, cooked_porkchop: 8, cooked_mutton: 6, cooked_chicken: 6, cooked_rabbit: 5, cooked_cod: 5, cooked_salmon: 6, apple: 4, carrot: 3, golden_carrot: 6, melon_slice: 2, sweet_berries: 2, beetroot: 1, beetroot_soup: 6, mushroom_stew: 6, rabbit_stew: 10, pumpkin_pie: 8, cookie: 2, dried_kelp: 1, potato: 1, beef: 3, porkchop: 3, mutton: 2, chicken: 2, cod: 2, salmon: 2 }
const SAFE_END = 11500        // ROADMAP: walking is safe about ticks 0 to 11,500
const DAY_START = 500         // first walking tick of a morning (waking, eating, packing)
const TICKS_PER_BLOCK = 5     // walking to a node that is not under the bot's feet (about 4 blocks a second)
const HAZARD_KIND = /lava|fire|magma|cactus|death|mob:|void|drop/

// ---------------------------------------------------------------- what the bot carries
// bag: { items: { name: count }, food?: points } or a plain { name: count } map. Food points come from the table unless given.
function normBag(bag) {
  if (!bag) return { items: {}, food: 0, boat: false }
  const items = bag.items && typeof bag.items === 'object' ? bag.items : (typeof bag === 'object' ? Object.fromEntries(Object.entries(bag).filter(([, v]) => typeof v === 'number')) : {})
  let food = typeof bag.food === 'number' ? bag.food : 0
  if (typeof bag.food !== 'number') for (const [n, c] of Object.entries(items)) food += (FOOD[n] || 0) * c
  return { items, food, boat: Object.keys(items).some(n => BOAT.test(n) && items[n] > 0) }
}
function needs(legs) {
  const n = { food: 0, items: {} }
  for (const l of legs) {
    n.food += l.seg.supplies.food || 0
    for (const [it, c] of Object.entries(l.seg.supplies.items || {})) n.items[it] = Math.max(n.items[it] || 0, c)
  }
  n.food = Math.ceil(n.food)
  return n
}
function missing(need, bag) {
  const b = normBag(bag), out = []
  if (need.items.boat && !b.boat) out.push({ item: 'boat', need: 1, have: 0 })
  if (need.food > b.food) out.push({ item: 'food', need: need.food, have: b.food })
  return out
}

// ---------------------------------------------------------------- edges
const baseTicks = (s) => (s.ticks > 0 ? s.ticks : Math.round((s.secs || 0) * 20))
// what a leg is allowed to cost: the mean, or half way to the worst walk seen, whichever is more (a late arrival is the dangerous kind of wrong)
const worstTicks = (s) => { const m = baseTicks(s); return Math.round(Math.max(m * 1.25, m + Math.max(0, (s.maxTicks || m) - m) / 2)) }

function hazardOn(seg, hazards, radius = 4) {
  if (!hazards) return null
  const pts = seg.points
  for (let i = 0; i < pts.length; i += (i === pts.length - 2 ? 1 : 2)) {
    const p = P(pts[i])
    let found = null
    try { found = (hazards(p, radius) || []).find(h => HAZARD_KIND.test(String(h.kind || ''))) } catch { found = null }
    if (found) return found.kind
  }
  return null
}

function edges(net, o) {
  const t = o.t != null ? o.t : net.now()
  const adj = new Map(), skipped = []
  for (const s of net.segments()) {
    if (o.dim && s.dim !== o.dim) continue
    if (o.modes && !o.modes.has(s.mode)) { skipped.push({ seg: s.id, why: 'mode' }); continue }
    if (o.exclude && o.exclude.has(s.id)) { skipped.push({ seg: s.id, why: 'excluded' }); continue }
    const u = net.usable(s, { allowScouted: !!o.allowScouted, t })
    if (!u.ok) { skipped.push({ seg: s.id, why: u.why }); continue }
    const hz = hazardOn(s, o.hazards)
    if (hz) { skipped.push({ seg: s.id, why: 'hazard:' + hz }); continue }
    const rel = net.reliability(s, t), w = worstTicks(s)
    const cost = w / Math.max(0.3, rel) + (u.retest ? 300 : 0) + (u.stale ? w * 0.15 : 0)
    const e = { seg: s, to: s.b, ticks: baseTicks(s), worst: w, rel, retest: u.retest, stale: u.stale, cost }
    if (!adj.has(s.a)) adj.set(s.a, [])
    adj.get(s.a).push(e)
  }
  return { adj, skipped }
}

function dijkstra(adj, from) {
  const dist = { [from]: 0 }, prev = {}, done = new Set()
  for (;;) {
    let u = null
    for (const k of Object.keys(dist)) if (!done.has(k) && (u === null || dist[k] < dist[u])) u = k
    if (u === null) break
    done.add(u)
    for (const e of adj.get(u) || []) {
      if (done.has(e.to)) continue
      const nd = dist[u] + e.cost
      if (dist[e.to] === undefined || nd < dist[e.to]) { dist[e.to] = nd; prev[e.to] = { u, e } }
    }
  }
  return { dist, prev }
}
function chain(prev, from, to) {
  const legs = []
  for (let v = to; v !== from; v = prev[v].u) legs.unshift(prev[v].e)
  return legs
}

// candidate nodes for a place: the nearest few within the snap radius (a node id, or a { x, y, z })
function candidates(net, at, snap) {
  if (at && at.node) { const n = net.node(at.node); return n ? [{ n, d: 0 }] : [] }
  if (!at || ![at.x, at.y, at.z].every(Number.isFinite)) return []
  return net.nodes().filter(n => (!at.dim || n.dim === at.dim)).map(n => ({ n, d: dh(n, at) + Math.abs(n.y - at.y) * 0.5 })).filter(c => c.d <= snap).sort((a, b) => a.d - b.d).slice(0, 3)
}

// route(net, from, to, { bag, t, snap, allowScouted, modes, exclude, hazards, dim, supplies: true })
// -> { ok, legs: [{ seg, ticks, worst, rel, retest, stale }], start, end, totals, approach, needs, missing, skipped } or { ok: false, err }
function route(net, from, to, o = {}) {
  const snap = o.snap != null ? o.snap : net.cfg.snap
  const e = edges(net, { ...o, dim: o.dim || 'overworld' })
  const A = candidates(net, from, snap), B = candidates(net, to, snap)
  if (!A.length) return { ok: false, err: 'not near the network', where: 'start', skipped: e.skipped }
  if (!B.length) return { ok: false, err: 'destination not near the network', where: 'end', skipped: e.skipped }
  let best = null
  for (const a of A) {
    const { dist, prev } = dijkstra(e.adj, a.n.id)
    for (const b of B) {
      if (dist[b.n.id] === undefined) continue
      const total = dist[b.n.id] + (a.d + b.d) * TICKS_PER_BLOCK
      if (!best || total < best.total) best = { total, a, b, legs: a.n.id === b.n.id ? [] : chain(prev, a.n.id, b.n.id) }
    }
  }
  if (!best) return { ok: false, err: 'no verified route', skipped: e.skipped }
  const legs = best.legs
  const need = needs(legs)
  const approach = { fromBlocks: Math.round(best.a.d), toBlocks: Math.round(best.b.d) }
  const worst = legs.reduce((n, l) => n + l.worst, 0) + (approach.fromBlocks + approach.toBlocks) * TICKS_PER_BLOCK
  const totals = {
    ticks: legs.reduce((n, l) => n + l.ticks, 0) + (approach.fromBlocks + approach.toBlocks) * TICKS_PER_BLOCK, worst,
    length: Math.round(legs.reduce((n, l) => n + l.seg.length, 0)), reliability: Math.round(legs.reduce((r, l) => r * l.rel, 1) * 100) / 100,
    modes: [...new Set(legs.map(l => l.seg.mode))], retests: legs.filter(l => l.retest).length, stale: legs.filter(l => l.stale).length
  }
  const res = { ok: true, legs, start: best.a.n.id, end: best.b.n.id, totals, approach, needs: need, missing: [], skipped: e.skipped }
  if (o.supplies) {
    res.missing = missing(need, o.bag)
    if (res.missing.length) {
      // a route that needs what the bag lacks is not the route: try again without the modes that need it (no boat in the bag: no boat leg)
      if (res.missing.some(m => m.item === 'boat')) {
        const modes = new Set(['walk', 'stairs', 'ladder'].filter(m => !o.modes || o.modes.has(m)))
        const alt = route(net, from, to, { ...o, modes })
        if (alt.ok && !alt.missing.length) return { ...alt, alternative: 'without-boat', first: { totals: res.totals, missing: res.missing } }
      }
      return { ...res, ok: false, err: 'missing supplies' }
    }
  }
  return res
}

// ---------------------------------------------------------------- back before night
const isShelter = (n) => !!n && !n.lost && (n.shelter || n.kind === 'camp')
function hereNode(net, here, snap) { const c = candidates(net, here, snap); return c.length ? c[0] : null }

// planReturn(net, { from, home, tod, bag, deadline, margin, ... })
// -> { ok, kind: 'home' | 'camp' | 'stay' | 'hold', route?, node?, etaTicks, arriveTod, slackTicks, deadline, why }
function planReturn(net, o) {
  const deadline = o.deadline != null ? o.deadline : SAFE_END, margin = o.margin != null ? o.margin : 300
  const tod = Number.isFinite(o.tod) ? o.tod : 0
  const base = { deadline, tod }
  const at = hereNode(net, o.from, o.snap != null ? o.snap : net.cfg.snap)
  const sheltered = !!(at && isShelter(at.n) && at.d <= 12)
  const homeNode = o.home && o.home.node ? net.node(o.home.node) : null
  const homeIsHere = !!(at && ((homeNode && homeNode.id === at.n.id) || (!homeNode && o.home && dh(at.n, o.home) <= net.cfg.nodeMerge)))
  if (homeIsHere && at.d <= 12) return { ok: true, kind: 'stay', ...base, etaTicks: 0, arriveTod: tod, slackTicks: deadline - tod, why: 'already home' }
  const fits = (r) => r.ok && tod + r.totals.worst + margin <= deadline
  const sup = o.bag !== undefined
  const r0 = route(net, o.from, o.home, { ...o, supplies: sup })
  if (fits(r0)) return { ok: true, kind: 'home', route: r0, ...base, etaTicks: r0.totals.worst, arriveTod: tod + r0.totals.worst, slackTicks: deadline - margin - tod - r0.totals.worst }
  // home does not fit (or has no verified way): the soonest shelter that does
  const camps = net.nodes().filter(isShelter).filter(n => !(at && n.id === at.n.id))
  let best = null
  for (const c of camps) {
    const r = route(net, o.from, { node: c.id }, { ...o, supplies: sup })
    if (!fits(r)) continue
    if (!best || r.totals.worst < best.route.totals.worst) best = { node: c, route: r }
  }
  if (best) return { ok: true, kind: 'camp', node: best.node.id, route: best.route, ...base, etaTicks: best.route.totals.worst, arriveTod: tod + best.route.totals.worst, slackTicks: deadline - margin - tod - best.route.totals.worst, why: r0.ok ? 'home would arrive after dusk' : `no verified way home (${r0.err})` }
  if (sheltered) return { ok: true, kind: 'stay', node: at.n.id, ...base, etaTicks: 0, arriveTod: tod, slackTicks: 0, why: 'at a camp; nothing else arrives before dusk' }
  return { ok: false, kind: 'hold', ...base, why: r0.ok ? `home needs ${r0.totals.worst} ticks and dusk is ${Math.max(0, deadline - tod)} away; no camp in time` : `no verified way home (${r0.err}); no camp in time`, advice: 'dig in (brain/safety/entomb.js)' }
}

// ---------------------------------------------------------------- several days
// itinerary(net, { from, to, tod, bag, dayStart, deadline, margin, maxDays }) -> { ok, route, days: [{ day, legs: [segId], endNode, endTod, camp, rest? }] } or { ok: false, err }
function itinerary(net, o) {
  const deadline = o.deadline != null ? o.deadline : SAFE_END, margin = o.margin != null ? o.margin : 300, dayStart = o.dayStart != null ? o.dayStart : DAY_START, maxDays = o.maxDays || 8
  const r = route(net, o.from, o.to, { ...o, supplies: false })
  if (!r.ok) return { ok: false, err: r.err, skipped: r.skipped }
  if (!r.legs.length) return { ok: false, err: 'already there', route: r }
  const miss = missing({ ...r.needs, food: 0 }, o.bag)               // food is checked per day below (a camp has a bed and a chest, not a kitchen)
  if (miss.length) return { ok: false, err: 'missing supplies', missing: miss, route: r }
  let tod = Number.isFinite(o.tod) ? o.tod : dayStart
  const days = []
  let i = 0, day = 1
  const at0 = hereNode(net, o.from, net.cfg.snap)
  let sheltered = !!(at0 && isShelter(at0.n))
  tod += r.approach.fromBlocks * TICKS_PER_BLOCK
  while (i < r.legs.length) {
    if (days.length >= maxDays) return { ok: false, err: 'more days than allowed', days, route: r }
    let acc = 0, last = -1
    for (let k = i; k < r.legs.length; k++) {
      acc += r.legs[k].worst
      if (tod + acc + margin > deadline) break
      const end = net.node(r.legs[k].seg.b)
      if (k === r.legs.length - 1 || isShelter(end)) last = k
    }
    if (last < 0) {
      // nothing fits before dusk from here: a camp (or home) to wait in, or no plan
      if (tod > dayStart && sheltered) { days.push({ day, legs: [], endNode: r.legs[i].seg.a, endTod: tod, camp: r.legs[i].seg.a, rest: true }); day++; tod = dayStart; sheltered = true; continue }
      if (tod > dayStart) return { ok: false, err: tod >= deadline ? 'night and no shelter' : 'next camp not reachable before dusk', days, route: r }
      if (tod + r.legs[i].worst + margin <= deadline) return { ok: false, err: 'no camp to sleep in at the end of the day', days, route: r }
      return { ok: false, err: `leg ${r.legs[i].seg.id} (${r.legs[i].worst} ticks) does not fit in a day`, days, route: r }
    }
    let used = 0
    for (let k = i; k <= last; k++) used += r.legs[k].worst
    const endNode = net.node(r.legs[last].seg.b)
    days.push({ day, legs: r.legs.slice(i, last + 1).map(l => l.seg.id), endNode: endNode.id, endTod: tod + used, camp: isShelter(endNode) ? endNode.id : null })
    i = last + 1; day++; tod = dayStart; sheltered = isShelter(endNode)
  }
  // food: what one day eats, against what is in the bag now (camps hold a cache chest but nothing here promises food in it)
  const perDay = days.map(d => d.legs.reduce((n, sid) => n + (net.data.segments[sid].supplies.food || 0), 0))
  const foodMiss = missing({ items: {}, food: Math.ceil(Math.max(...perDay, 0)) }, o.bag)
  if (foodMiss.length) return { ok: false, err: 'missing supplies', missing: foodMiss, days, route: r }
  return { ok: true, route: r, days, nights: days.filter(d => d.camp && d !== days[days.length - 1]).length }
}

// ---------------------------------------------------------------- plans that live in the file
// plan = { id, state: 'active' | 'done' | 'abandoned', to: { node, name }, legs: [segId], idx, days: [{ upto, camp }], day, replans, started, updated, log: [] }
const note = (p, t, what) => { p.log.push({ t, what: String(what).slice(0, 100) }); if (p.log.length > 30) p.log.shift() }

function startPlan(net, o) {
  const it = itinerary(net, o)
  if (!it.ok) return it
  const t = net.now()
  const legs = []; const days = []
  for (const d of it.days) { legs.push(...d.legs); days.push({ upto: legs.length, camp: d.camp, rest: !!d.rest }) }
  const endNode = net.node(it.route.end)
  const p = { id: net.newPlanId(), state: 'active', to: { node: it.route.end, name: endNode && endNode.name, x: endNode && endNode.x, y: endNode && endNode.y, z: endNode && endNode.z }, legs, idx: 0, days, day: 1, replans: 0, started: t, updated: t, log: [] }
  note(p, t, `planned ${legs.length} legs over ${it.days.length} day(s)`)
  net.savePlan(p)
  return { ok: true, plan: p, itinerary: it }
}

// What to do next: { ok, action: 'walk' | 'rest' | 'done' | 'replanned' | 'abandon', seg?, why }. Called after a restart, a sleep, a day change or a failed leg.
// ctx = { here: { x, y, z }, tod, bag, hazards }
function resumePlan(net, planId, ctx = {}) {
  const p = net.getPlan(planId)
  if (!p) return { ok: false, action: 'abandon', why: 'no such plan' }
  if (p.state === 'done') return { ok: true, action: 'done', plan: p }
  if (p.state !== 'active') return { ok: false, action: 'abandon', why: `plan is ${p.state}`, plan: p }
  const t = net.now()
  const tod = Number.isFinite(ctx.tod) ? ctx.tod : DAY_START
  if (p.idx >= p.legs.length) { p.state = 'done'; p.updated = t; note(p, t, 'arrived'); net.savePlan(p); return { ok: true, action: 'done', plan: p } }
  const bad = (sid) => { const s = net.data.segments[sid]; if (!s) return 'gone'; const u = net.usable(s, { t }); if (!u.ok) return u.why; const hz = hazardOn(s, ctx.hazards); return hz ? 'hazard:' + hz : null }
  const remaining = p.legs.slice(p.idx)
  const broken = remaining.map(bad).find(Boolean)
  // a camp a day ends at may have been lost since: the plan needs a bed to sleep in tonight
  const campLost = p.days.find(d => d.upto > p.idx && d.camp && !isShelter(net.node(d.camp)))
  if (broken || campLost) {
    if (p.replans >= 3) { p.state = 'abandoned'; p.updated = t; note(p, t, `abandoned after ${p.replans} replans (${broken || 'camp lost'})`); net.savePlan(p); return { ok: false, action: 'abandon', why: 'too many replans', plan: p } }
    const re = startPlan(net, { from: ctx.here || { node: net.data.segments[p.legs[p.idx]] && net.data.segments[p.legs[p.idx]].a }, to: { node: p.to.node }, tod, bag: ctx.bag, hazards: ctx.hazards, dayStart: ctx.dayStart })
    if (!re.ok) { p.state = 'abandoned'; p.updated = t; note(p, t, `abandoned: ${re.err}`); net.savePlan(p); return { ok: false, action: 'abandon', why: re.err, plan: p } }
    p.state = 'abandoned'; p.updated = t; note(p, t, `replaced by ${re.plan.id}: ${broken || 'a camp is lost'}`); net.savePlan(p)
    re.plan.replans = p.replans + 1; note(re.plan, t, `replan ${re.plan.replans} of ${p.id}`); net.savePlan(re.plan)
    return { ok: true, action: 'replanned', plan: re.plan, why: broken || 'a camp is lost' }
  }
  // the day's walking window: leave only when the first remaining leg of this day fits before dusk
  const day = p.days.find(d => d.upto > p.idx) || p.days[p.days.length - 1]
  const dayLegs = p.legs.slice(p.idx, day.upto)
  const worst = dayLegs.reduce((n, sid) => n + worstTicks(net.data.segments[sid]), 0)
  const here = ctx.here ? hereNode(net, ctx.here, net.cfg.snap) : null
  const first = net.data.segments[p.legs[p.idx]], expected = net.node(first.a)
  if (ctx.here && expected && dh(expected, ctx.here) > net.cfg.nodeMerge * 1.5) {
    // the bot is not where the plan left it (carried off, respawned, wandered): plan again from here, once
    const re = startPlan(net, { from: ctx.here, to: { node: p.to.node }, tod, bag: ctx.bag, hazards: ctx.hazards, dayStart: ctx.dayStart })
    if (!re.ok) return { ok: false, action: 'abandon', why: re.err, plan: p }
    p.state = 'abandoned'; note(p, t, `replaced by ${re.plan.id}: bot is elsewhere`); p.updated = t; net.savePlan(p)
    re.plan.replans = p.replans + 1; net.savePlan(re.plan)
    return { ok: true, action: 'replanned', plan: re.plan, why: 'the bot is not where the plan left it' }
  }
  const sheltered = !!(here && isShelter(here.n))
  if (tod + worst + 300 > SAFE_END && !(tod <= DAY_START + 200)) {
    if (sheltered) return { ok: true, action: 'rest', why: 'the next leg does not fit before dusk; sleep at the camp and go on in the morning', plan: p, until: DAY_START }
    return { ok: false, action: 'abandon', why: 'dusk with no shelter here', plan: p }
  }
  const miss = missing({ items: dayLegs.reduce((o, sid) => { for (const [k, c] of Object.entries(net.data.segments[sid].supplies.items || {})) o[k] = Math.max(o[k] || 0, c); return o }, {}), food: Math.ceil(dayLegs.reduce((n, sid) => n + (net.data.segments[sid].supplies.food || 0), 0)) }, ctx.bag)
  if (ctx.bag !== undefined && miss.length) return { ok: false, action: 'rest', why: 'missing supplies: ' + miss.map(m => `${m.item} ${m.have}/${m.need}`).join(', '), missing: miss, plan: p }
  return { ok: true, action: 'walk', seg: net.data.segments[p.legs[p.idx]], plan: p, day: p.days.indexOf(day) + 1 }
}

// a leg of a stored plan ended: ok moves the plan on (and into the next day at a camp); not ok leaves it where it is for resumePlan to repair
function advance(net, planId, { ok, segId = null }) {
  const p = net.getPlan(planId); if (!p || p.state !== 'active') return null
  const t = net.now()
  if (ok) { if (!segId || p.legs[p.idx] === segId) p.idx++; if (p.idx >= p.legs.length) { p.state = 'done'; note(p, t, 'arrived') } else if (p.days.some(d => d.upto === p.idx)) { p.day++; note(p, t, `night ${p.day - 1} at ${p.days.find(d => d.upto === p.idx).camp || 'a node'}`) } }
  else note(p, t, `leg ${segId || p.legs[p.idx]} failed`)
  p.updated = t
  net.savePlan(p)
  return p
}

module.exports = { route, planReturn, itinerary, startPlan, resumePlan, advance, normBag, needs, missing, edges, worstTicks, isShelter, SAFE_END, DAY_START, FOOD, TICKS_PER_BLOCK }
