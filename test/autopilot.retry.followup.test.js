'use strict'
// Independent tests of the retry follow-up e67b08c (docs/experiments/retry-445-follow-up-validation.md): the pure policy at exact restart/expiry boundaries,
// false log sightings followed by real timber, and isolation of other steps. Pure: an injected clock, snapshot()/restore() as the restart. About a second.
// Findings that the follow-up does not meet are written as `todo` tests: they print, they do not fail the suite.
const test = require('node:test')
const assert = require('node:assert')
const { createPolicy } = require('../brain/autopilot/retry')

const MIN = 60000, T0 = Date.UTC(2026, 11, 1)
const clock = { t: T0 }
const now = () => clock.t
const pol = () => createPolicy({ now })
const fp = (o = {}) => ({ pos: o.pos || [0, 64, 0], dim: 'overworld', terrain: o.terrain || 'air', visibleLog: !!o.log, free: 20, inv: { torch: 10, ...(o.inv || {}) }, tier: {} })
const noTarget = [{ skill: 'gather', status: 'failure', ran: false, code: 'no-target', why: 'none of the matching blocks is in view' }]
// "ran, gathered nothing": what the gather contract reports when a log is in view (its preflight passes) but cannot be cut
const ranNothing = [{ skill: 'gather', status: 'failure', ran: true, cause: 'no-effect', why: 'it changed nothing' }]
function fail(p, step, f0, f1 = f0, results = noTarget) { clock.t += 25000; return p.record({ step, out: 'fail', results, fp0: f0, fp1: f1 }) }
// drive `wood` to an escalated hold: fail, walk 20 blocks (a route change reopens), fail again ... until the hold is escalated. -> the record
function escalate(p, step = 'wood') {
  let x = 0
  for (let i = 0; i < 12; i++) {
    fail(p, step, fp({ pos: [x, 64, 0] }))
    const r = p.keys[step]
    if (r.blocked && r.escalated) return r
    x += 20; clock.t += 60000
    assert.strictEqual(p.blocked(step, fp({ pos: [x, 64, 0] })), null, 'a route change reopens before escalation')
  }
  throw new Error('never escalated')
}
const restart = (p, downMs = 0) => { const s = JSON.parse(JSON.stringify(p.snapshot())); clock.t += downMs; const q = pol(); q.restore(s); return q }

test('B1 escalation survives a restart at every boundary around expiry (E1)', () => {
  for (const [label, at, down] of [['until-1ms', -1, 0], ['until', 0, 0], ['until+1ms', 1, 0], ['until-1ms, down 2 ms', -1, 2], ['until+30min', 30 * MIN, 0], ['until-5min, down 40 min', -5 * MIN, 40 * MIN]]) {
    clock.t = T0
    const p = pol(); const r0 = escalate(p)
    const ep = r0.episodes, re = r0.reopens
    clock.t = r0.until + at
    const q = restart(p, down)
    const r1 = q.keys.wood
    assert.ok(r1 && r1.escalated, `${label}: escalated record restored`)
    q.blocked('wood', fp({ pos: [999, 64, 0] }))                     // the picker's look: reopens only if expired, never on the walk (escalated deps = inv)
    const res = fail(q, 'wood', fp({ pos: [999, 64, 0] }))
    const r2 = q.keys.wood
    assert.ok(res.held && r2.blocked && r2.escalated, `${label}: the overdue probe failed and the 45-min hold resumed`)
    assert.ok(r2.episodes >= ep && r2.reopens >= re, `${label}: counters kept (${r2.episodes}/${r2.reopens} vs ${ep}/${re})`)
    assert.ok(r2.until - clock.t >= 44 * MIN, `${label}: escalated time limit`)
  }
})

test('B1b the escalation is forgotten only once the record is stale (3 h after the last failure)', () => {
  clock.t = T0
  const p = pol(); const r0 = escalate(p)
  const last = r0.at
  clock.t = last + 3 * 60 * MIN - MIN; assert.ok(restart(p).keys.wood, 'kept 2 h 59 after the last failure')
  clock.t = last + 3 * 60 * MIN + MIN; assert.strictEqual(restart(p).keys.wood, undefined, 'dropped 3 h 01 after the last failure (documented staleness, not a leak)')
})

test('B2 escalated wood: one false sighting, then held through further sightings, then a real log gain reopens at the next look', () => {
  clock.t = T0
  const p = pol(); escalate(p)
  clock.t += 5 * MIN
  assert.strictEqual(p.blocked('wood', fp({ log: true })), null, 'the first sighting allows a probe')
  assert.ok(fail(p, 'wood', fp({ log: true })).held, 'the probe fails with the log in view: held again')
  // the hold expires; the clock probe fails with no log in view (the record's own fingerprint no longer shows one), then logs come back into view
  let woke = 0
  for (let i = 0; i < 4; i++) {
    clock.t = p.keys.wood.until + MIN
    assert.strictEqual(p.blocked('wood', fp({})), null, 'expiry allows the clock probe')
    assert.ok(fail(p, 'wood', fp({})).held, 'the clock probe fails out of view: held')
    assert.strictEqual(p.keys.wood.fp.visibleLog, false)
    clock.t += 3 * MIN; if (!p.blocked('wood', fp({ log: true }))) woke++
    clock.t += 3 * MIN; if (!p.blocked('wood', fp({}))) woke++
  }
  assert.strictEqual(woke, 0, 'a spent sighting does not reopen later holds')
  clock.t += MIN
  assert.strictEqual(p.blocked('wood', fp({ inv: { spruce_log: 3 } })), null, 'a log of another species in the bag reopens at once')
  assert.match(p.keys.wood.reopenedBy, /inventory: spruce_log/)
  clock.t += 25000; p.record({ step: 'wood', out: 'ok', results: [], fp0: fp({ inv: { spruce_log: 3 } }), fp1: fp({ inv: { spruce_log: 3, oak_log: 4 } }) })
  assert.strictEqual(p.keys.wood, undefined, 'success clears the record and its spent sighting')
})

test('B2b after a spent sighting, a real tree that only shows up in view waits for the clock (documented tradeoff, measured here)', () => {
  clock.t = T0
  const p = pol(); escalate(p)
  clock.t += MIN; p.blocked('wood', fp({ log: true })); fail(p, 'wood', fp({ log: true }))      // the sighting is spent on a house
  clock.t = p.keys.wood.until + MIN; p.blocked('wood', fp({})); fail(p, 'wood', fp({}))         // a clock probe out of view
  const until = p.keys.wood.until
  const seen = clock.t + MIN                                                                      // a real tree grows into view one minute later
  let firstOpen = null
  for (let t = seen; t <= until + MIN; t += MIN) { clock.t = t; if (!p.blocked('wood', fp({ log: true, terrain: 'tree' }))) { firstOpen = t; break } }
  assert.ok(firstOpen != null && firstOpen >= until, 'opens only when the 45-min hold expires')
  console.log(`  B2b: a real tree in view waited ${Math.round((firstOpen - seen) / MIN)} min for the clock probe`)
})

test('B3 the spent sighting is kept across a restart (and across one at expiry)', () => {
  clock.t = T0
  const p = pol(); escalate(p)
  clock.t += MIN; p.blocked('wood', fp({ log: true })); fail(p, 'wood', fp({ log: true }))
  let q = restart(p, 2 * MIN)
  assert.strictEqual(q.keys.wood.logTried, true, 'logTried restored')
  q.blocked('wood', fp({}))
  assert.ok(q.blocked('wood', fp({ log: true })), 'a sighting after the restart does not reopen')
  clock.t = q.keys.wood.until + MIN
  q = restart(q, 0)
  q.blocked('wood', fp({ log: true }))                                // expired: the overdue probe
  assert.ok(fail(q, 'wood', fp({ log: true })).held, 'the probe fails: held')
  clock.t = q.keys.wood.until + MIN; q.blocked('wood', fp({})); fail(q, 'wood', fp({}))    // a clock probe out of view
  q = restart(q, MIN)
  clock.t += 3 * MIN
  assert.ok(q.blocked('wood', fp({ log: true })), 'still spent after the expiry restart and a probe out of view')
})

test('B3b a checkpoint written before e67b08c (no logTried) grants at most one more sighting', () => {
  clock.t = T0
  const p = pol(); escalate(p)
  clock.t += MIN; p.blocked('wood', fp({ log: true })); fail(p, 'wood', fp({ log: true }))
  const s = JSON.parse(JSON.stringify(p.snapshot())); for (const k of s.keys) delete k.logTried
  const q = pol(); q.restore(s)
  let woke = 0
  for (let i = 0; i < 4; i++) {
    clock.t = q.keys.wood.until + MIN; q.blocked('wood', fp({})); fail(q, 'wood', fp({}))
    clock.t += 3 * MIN; if (!q.blocked('wood', fp({ log: true }))) { woke++; fail(q, 'wood', fp({ log: true })) }
  }
  assert.ok(woke <= 1, `${woke} sighting wakes after the upgrade`)
})

test('B4 other steps are never held or delayed by the wood record; exempt steps are never held', () => {
  clock.t = T0
  const p = pol(); escalate(p)
  for (const id of ['coal', 'storage', 'farm', 'whimsy', 'mission-iron', 'retry-explore']) assert.strictEqual(p.blocked(id, fp({ log: true })), null, id)
  for (let i = 0; i < 5; i++) fail(p, 'whimsy', fp({}))
  assert.strictEqual(p.blocked('whimsy', fp({})), null, 'free time is never held')
  assert.deepStrictEqual(p.status().held.map((h) => h.step), ['wood'])
})

// Added after reading the fix (not prespecified): the real gather contract passes its preflight when a log is in view, so a false sighting most likely fails as
// "ran, nothing gained" (no-effect), not as no-target. A code switch starts a new record; past the 2-hour episode window, a fresh, unescalated one.
function alternation(p, hours) {
  escalate(p)
  const start = clock.t
  let runs = 0
  const end = start + hours * 60 * MIN
  let x = 0
  while (clock.t < end) {
    clock.t += MIN
    const inView = Math.floor((clock.t - T0) / MIN) % 17 < 6
    x = (x + 7) % 200                                                // the bot keeps doing other chores and wanders a little
    const cur = fp({ log: inView, pos: [x, 64, 0] })
    if (p.blocked('wood', cur)) continue
    runs++
    fail(p, 'wood', cur, cur, inView ? ranNothing : noTarget)
    clock.t += 5 * MIN                                               // other work between picks
  }
  return runs / hours
}
test('B5 false sightings that fail as "ran, nothing gained": wood runs per hour stay <= 2 over 8 h', { todo: 'objection O1 if this prints a failure' }, () => {
  clock.t = T0
  const p = pol()
  const perHour = alternation(p, 8)
  console.log(`  B5: wood runs per hour with alternating no-target / no-effect failures: ${perHour.toFixed(2)}; record ${JSON.stringify({ code: p.keys.wood && p.keys.wood.code, escalated: p.keys.wood && p.keys.wood.escalated, reopens: p.keys.wood && p.keys.wood.reopens })}`)
  assert.ok(perHour <= 2, `${perHour.toFixed(2)} wood runs per hour`)
})

// Added after reading the fix: the log-gain wake is keyed to codes no-target / unreachable. A wood record whose last failure was "ran, nothing gained" ignores a log in the bag.
test('B6 escalated wood whose last failure was "ran, nothing gained" reopens on a log gain', { todo: 'objection O2 if this prints a failure' }, () => {
  clock.t = T0
  const p = pol(); escalate(p)
  clock.t = p.keys.wood.until + MIN
  p.blocked('wood', fp({ log: true }))
  fail(p, 'wood', fp({ log: true }), fp({ log: true }), ranNothing)
  fail(p, 'wood', fp({ log: true }), fp({ log: true }), ranNothing)
  const r = p.keys.wood
  assert.ok(r.blocked && r.escalated && r.code === 'no-effect', `setup: held, escalated, no-effect (${r.code} ${r.escalated})`)
  clock.t += MIN
  assert.strictEqual(p.blocked('wood', fp({ inv: { spruce_log: 2 } })), null, 'a log of another species in the bag reopens wood')
})
