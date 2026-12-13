// brain/nav/travel/use: the one real gameplay decision the travel network takes part in (issue #449): when a go-to has failed the plain way and the next step would be to
// DIG, BRIDGE or TOWER its way there (brain/nav/reach.js), and the bot has met this very obstacle before, walk the verified route around it instead.
//
// It is opt-in, bounded and reversible, in the manner of AUTOPILOT_RETRY (docs/RETRY.md):
//   BOT_ROUTES=on | shadow | off   (env), or an empty file brain/state/routes-on / routes-shadow, or api.travelRoutes = 'on' | 'shadow' | false. Off always wins (BOT_ROUTES=0|off, file
//   brain/state/routes-off). Default: off, which reads nothing, writes nothing and leaves reach.js exactly as it was (tested). shadow: works out and logs what it WOULD do, changes nothing.
//
// The decision (prefer()), every condition must hold or reach.js carries on with its own escalation:
//   1. the mode is on (shadow only counts and logs);
//   2. the obstacle is RECURRING: this place pair has failed the plain way at least twice (cfg.minHits), the second failure being this one;
//   3. the obstacle is not cooling down (two verified-route attempts in a row failed in the last 30 minutes: no loop, no hammering);
//   4. a route over VERIFIED segments exists from here to there (the bot starts within 24 blocks of the network), with no segment blocked, dead, expired or beside a fresh hazard;
//   5. the bot carries what the route needs (a boat, the food it ate on those legs) and every leg is one it can walk: a boat leg needs a boat driver (api.nav.travel.boat), else no;
//   6. it is not too late: now + the worst-case walk + a margin must end before dusk (tick 11,500); at night the bot keeps its existing behaviour.
// Then it walks the route with the plain pathfinder (follow.js), leg by leg. A leg that fails is invalidated at once (blocked with a cool-down, never retried in the same go-to) and
// the route is planned again without it, at most twice; when no route is left it hands back to reach.js, which digs as it always did. After the last leg it tries the real goal plainly.
// Nothing here digs, places, flies or teleports, never touches chests, never talks, and never takes the bot's free time or a survival step: it is a different way to the same place.
'use strict'
const P = require('./plan')
const { follow } = require('./follow')
const { NOOP: NOOP_EVIDENCE } = require('./evidence')

const DEFAULTS = { minHits: 2, maxReplans: 2, margin: 600, minGain: 0, enabledByDefault: false }

function createUse({ net, nav, bot, goals, now = Date.now, log = () => {}, cfg = {}, mode = () => 'off', bag = () => undefined, hazards = () => null, boat = () => null, ticks = () => 0, tod = () => null, evidence = null }) {
  const C = { ...DEFAULTS, ...cfg }
  const stats = { considered: 0, notRecurring: 0, cooling: 0, noRoute: 0, missing: 0, late: 0, shadow: 0, tried: 0, arrived: 0, replans: 0, invalidated: 0, handedBack: 0, last: null }
  const set = (why, extra = {}) => { stats.last = { why, at: now(), ...extra }; return stats.last }

  // Evidence (evidence.js) only watches: it is opened per opportunity, told each stage, and closed with the outcome code. It never feeds anything back into the decision,
  // and when it is off (the default, and always outside the offline bed) it is a frozen no-op and follow.js gets the real navigator.
  async function prefer(o) {
    const t = o && o.target
    if (!t || !Number.isFinite(t.x) || !Number.isFinite(t.z) || !evidence) return decide(o, NOOP_EVIDENCE)
    let E = NOOP_EVIDENCE
    try { E = evidence.open() || NOOP_EVIDENCE } catch { E = NOOP_EVIDENCE }
    const out = { code: 'error' }
    try { return await decide(o, E, out) } finally { E.close(out.code) }
  }

  async function decide({ goal, target, plain, label = 'there', isAborted = () => false }, E, out = {}) {
    const m = mode()
    if (m !== 'on' && m !== 'shadow') { E.stage('opportunity', { mode: 'off' }); out.code = 'mode-off'; return null }
    if (!target || !Number.isFinite(target.x) || !Number.isFinite(target.z)) return null
    E.stage('opportunity', { mode: m })
    const here = bot.entity.position
    const from = { x: here.x, y: here.y, z: here.z }
    const to = { x: target.x, y: Number.isFinite(target.y) ? target.y : here.y, z: target.z }
    if (!Number.isFinite(target.y)) to.horizontal = true // distinguish fallback Y from an explicit destination floor
    E.stage('before-obstacle', { from, to })
    stats.considered++
    const hits = net.noteObstacle({ from, to, err: plain && plain.err })
    E.stage('read', { hits, from, to })
    if (hits < C.minHits) { stats.notRecurring++; set('first time: the normal way', { hits }); out.code = 'not-recurring'; return null }
    if (net.obstacleCool(from, to) > 0) { stats.cooling++; set('cooling down after two failed routes'); out.code = 'cooling'; return null }
    // A failed walk may consume supplies or leave too little daylight for a longer detour.
    function planFrom(position, exclude) {
      E.stage('considered')
      const clock = tod(), inventory = bag()
      if (!Number.isFinite(clock) || !inventory) { stats.missing++; set('unknown daylight or inventory'); out.code = 'missing'; return null }
      const route = P.route(net, position, to, { bag: inventory, supplies: true, hazards: hazards(), exclude })
      if (!route.ok) {
        if (route.err === 'missing supplies') { stats.missing++; set('missing supplies', { missing: route.missing }); out.code = 'missing' }
        else { stats.noRoute++; set('no verified route: ' + route.err); out.code = 'no-route' }
        return null
      }
      if (!route.legs.length) { stats.noRoute++; set('the network has nothing between here and there'); out.code = 'no-route'; return null }
      if (route.legs.some(l => l.seg.mode === 'boat') && !boat()) { stats.noRoute++; set('the route needs a boat and there is no boat driver'); out.code = 'no-route'; return null }
      if (clock + route.totals.worst + C.margin > P.SAFE_END) { stats.late++; set('too late in the day for that route', { clock, worst: route.totals.worst }); out.code = 'late'; return null }
      return route
    }
    let r = planFrom(from)
    if (!r) return null
    E.legs(r.legs)
    if (m === 'shadow') { E.stage('route', { shadow: true }); out.code = 'shadow'; stats.shadow++; set('shadow: would walk the verified route', { legs: r.legs.map(l => l.seg.id), ticks: r.totals.ticks, reliability: r.totals.reliability }); log(`travel: shadow: would prefer ${r.legs.length} verified leg(s) to "${label}" (${r.totals.ticks} ticks, reliability ${r.totals.reliability}) over digging`); return null }

    E.stage('route')
    stats.tried++
    log(`travel: "${label}" is a recurring obstacle (${hits} times); walking ${r.legs.length} verified leg(s) instead of digging (${r.totals.ticks} ticks, reliability ${r.totals.reliability})`)
    const t0 = ticks(), tried = new Set()
    let walked = [], failure = null
    for (let attempt = 0; attempt <= C.maxReplans && r && r.ok; attempt++) {
      const res = await follow({ net, nav, onDispatch: E.on ? E.dispatch : undefined, goals, bot, legs: r.legs, isAborted, boat: boat(), ticks, log, label: `the verified route to ${label}` })
      walked = walked.concat(res.walked || [])
      if (res.ok) { failure = null; break }
      if (res.aborted) { out.code = 'aborted'; return null }
      failure = res
      if (res.nofault) break
      stats.invalidated++
      tried.add(res.failed)
      if (attempt >= C.maxReplans) break
      stats.replans++
      E.stage('replan')
      r = planFrom(bot.entity.position, tried)
      if (!r) break
      E.legs(r.legs)
      log(`travel: ${res.failed} failed (${res.why}); replanned over ${r.legs.length} other leg(s)`)
    }
    if (failure) {
      net.obstacleTried(from, to, false)
      stats.handedBack++
      set('route failed: ' + failure.why, { failed: failure.failed })
      out.code = 'route-failed'
      return null                                                    // reach.js digs, from wherever the walk got to
    }
    // on the far side: the real goal, the plain way (it is short now, or the obstacle is gone)
    E.dispatch()
    const fin = await nav.gotoOnce(goal, { label, ms: 30000, isAborted, noLadders: false })
    if (!fin.ok) { net.obstacleTried(from, to, false); stats.handedBack++; set('arrived near, the last step failed: ' + fin.err); out.code = 'last-step-failed'; return null }
    net.obstacleTried(from, to, true)
    net.obstacleSolved(from, to, 'verified-route')
    stats.arrived++
    set('walked the verified route', { legs: walked })
    out.code = 'arrived'
    return { ok: true, via: 'verified-route', legs: walked, ticks: ticks() - t0 }
  }

  return { prefer, status: () => ({ mode: mode(), ...stats }), stats, cfg: C }
}

module.exports = { createUse, DEFAULTS }
