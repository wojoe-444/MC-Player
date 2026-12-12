// Issue #445: the pure retry policy (brain/autopilot/retry.js). Fixtures only: attempts are plain objects with the shape the runtime builds from the skill contract
// (brain/skillcontract run.js results) and a state fingerprint. A fake clock. No bot, no server, no files.
//   acceptance 1: detect unchanged retries and longer cycles across steps; try a distinct approach or suspend with a reason
//   acceptance 2: reconsider after a route, inventory or terrain change; bounded retries that do not starve unrelated work or survival
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const R = require('../brain/autopilot/retry')

const MIN = 60000
const fp = (o = {}) => ({ inv: { oak_planks: 0, torch: 20 }, free: 20, tier: { pickaxe: 1, axe: 1 }, pos: [0, 64, 0], dim: 'overworld', terrain: 't1', ...o })
const mk = (exempt = ['eat', 'take-cover', 'whimsy']) => { const c = { t: 1e9 }; const p = R.createPolicy({ now: () => c.t, exempt: new Set(exempt) }); return { c, p } }
const reject = (code, extra = {}) => ({ skill: 'gather', ran: false, status: 'failure', code, why: code, ...extra })
const attempt = (step, out, o = {}) => ({ step, out, fp0: fp(), fp1: fp(), results: [], ...o })
const blocked = (p, id, cur) => p.blocked(id, cur || fp())

test('a rejection that never ran is "unavailable": held at once, with the reason and what it waits for', () => {
  const { p } = mk()
  const r = p.record(attempt('stone-tools', 'fail', { results: [reject('missing-tool', { need: ['stone_pickaxe'], recover: { kind: 'craft', item: 'stone_pickaxe' } })] }))
  assert.equal(r.cls, 'unavailable'); assert.match(r.held, /stone-tools cannot run \(missing-tool/); assert.match(r.held, /inv to change/)
  assert.ok(blocked(p, 'stone-tools'), 'no free retry: reading the world again gives the same answer')
  assert.equal(blocked(p, 'iron'), null, 'a different step is untouched')
})

test('an unchanged world keeps the hold: wandering a few blocks, eating, and picking up junk do not reopen an unavailable step', () => {
  const { p, c } = mk()
  p.record(attempt('stone-tools', 'fail', { results: [reject('missing-tool', { need: ['stone_pickaxe'], recover: { kind: 'craft', item: 'stone_pickaxe' } })] }))
  c.t += 5 * MIN
  assert.ok(blocked(p, 'stone-tools', fp({ pos: [10, 64, 5], inv: { oak_planks: 0, torch: 19, cobblestone: 40, bread: 0 } })))
  assert.ok(blocked(p, 'stone-tools', fp({ terrain: 't2', pos: [3, 64, 0] })), 'terrain is not among what a missing tool depends on')
})

test('it reopens when what the failure named arrives: a tool of the same family, an ingredient family, free slots, a tier', () => {
  const cases = [
    ['missing-tool', { need: ['stone_pickaxe'] }, fp({ inv: { iron_pickaxe: 1 } }), 'inventory: iron_pickaxe'],
    ['missing-ingredient', { missing: [{ name: 'oak_planks', count: 3 }] }, fp({ inv: { birch_planks: 4 } }), 'inventory: birch_planks'],
    ['no-fuel', { recover: { kind: 'gather', item: 'coal' } }, fp({ inv: { coal: 2 } }), 'inventory: coal'],
    ['no-room', {}, fp({ free: 24 }), 'inventory: free slots'],
    ['missing-tool', { need: ['iron_pickaxe'] }, fp({ tier: { pickaxe: 2, axe: 1 } }), 'inventory: tier pickaxe'],
  ]
  for (const [code, extra, cur, want] of cases) {
    const { p } = mk()
    p.record(attempt('iron', 'fail', { results: [reject(code, extra)] }))
    assert.ok(blocked(p, 'iron'), code)
    assert.equal(blocked(p, 'iron', cur), null, `${code}: ${want}`)
    assert.equal(p.status().stats.reopenedBy.inventory, 1)
  }
})

test('items the failure did not name do not reopen it (named items win over "something new")', () => {
  const { p } = mk()
  p.record(attempt('stone-tools', 'fail', { results: [reject('missing-ingredient', { missing: [{ name: 'oak_planks', count: 3 }] })] }))
  assert.ok(blocked(p, 'stone-tools', fp({ inv: { oak_planks: 0, torch: 20, diamond: 3, apple: 5 } })))
  assert.equal(blocked(p, 'stone-tools', fp({ inv: { oak_planks: 1 } })), null)
})

test('a place-dependent failure (no target) reopens on a route change of 16 blocks or the dimension, not on a short walk', () => {
  const { p } = mk()
  p.record(attempt('wood', 'fail', { results: [reject('no-target')] }))
  assert.ok(blocked(p, 'wood', fp({ pos: [12, 64, 9] })), 'about 15 blocks')
  assert.equal(blocked(p, 'wood', fp({ pos: [17, 64, 0] })), null, 'route')
  const q = mk().p
  q.record(attempt('wood', 'fail', { results: [reject('unreachable')] }))
  assert.equal(q.blocked('wood', fp({ pos: [0, 40, 0] })), null, 'a drop of 24 blocks is another route')
  const d = mk().p
  d.record(attempt('wood', 'fail', { results: [reject('no-target')] }))
  assert.equal(d.blocked('wood', fp({ dim: 'the_nether' })), null, 'dimension')
})

test('a terrain change at the same place reopens a place-dependent failure; far from it, the route test decides', () => {
  const { p } = mk()
  p.record(attempt('wood', 'fail', { results: [reject('no-target')] }))
  assert.ok(blocked(p, 'wood', fp({ terrain: 't1' })))
  assert.equal(blocked(p, 'wood', fp({ terrain: 't9' })), null)
  assert.equal(p.status().stats.reopenedBy.terrain, 1)
  const q = mk().p
  q.record(attempt('wood', 'fail', { results: [reject('no-target')] }))
  assert.ok(blocked(q, 'wood', fp({ terrain: 't9', pos: [8, 64, 0] })), 'a different sample 8 blocks away says nothing about the failure place')
})

test('a rule (forbidden) never reopens by moving or by items, only by the clock, after an hour', () => {
  const { p, c } = mk()
  p.record(attempt('stash', 'fail', { results: [reject('forbidden', { note: 'ask first' })] }))
  assert.ok(blocked(p, 'stash', fp({ pos: [90, 64, 90], inv: { oak_planks: 9 }, terrain: 'x' })))
  c.t += 59 * MIN; assert.ok(blocked(p, 'stash'))
  c.t += 2 * MIN; assert.equal(blocked(p, 'stash'), null); assert.equal(p.status().stats.reopenedBy.expired, 1)
})

test('"no effect" gets one free retry, then is held; the retry counts only when the state is unchanged since the last failure', () => {
  const { p } = mk()
  const noEffect = [{ skill: 'gather', ran: true, status: 'failure', cause: 'no-effect', why: 'it changed nothing' }]
  assert.equal(p.record(attempt('iron', 'fail', { results: noEffect })).held, null)
  assert.equal(blocked(p, 'iron'), null, 'the first failure leaves one free retry')
  const r = p.record(attempt('iron', 'fail', { results: noEffect }))
  assert.match(r.held, /ran 2 time\(s\) with nothing changing/); assert.ok(blocked(p, 'iron'))
  // a retry that started somewhere else is not an unchanged retry
  const q = mk().p
  q.record(attempt('iron', 'fail', { results: noEffect }))
  const r2 = q.record(attempt('iron', 'fail', { results: noEffect, fp0: fp({ pos: [40, 64, 0] }), fp1: fp({ pos: [40, 64, 0] }) }))
  assert.equal(r2.held, null, 'a new episode, not a repeat')
})

test('time-boxes and errors get two free retries (bad luck or a bug, not the world)', () => {
  const { p } = mk()
  assert.equal(p.record(attempt('wood', 'timeout')).held, null); assert.equal(p.record(attempt('wood', 'timeout')).held, null)
  assert.match(p.record(attempt('wood', 'timeout')).held, /ran 3 time/)
  const q = mk().p
  for (let i = 0; i < 2; i++) assert.equal(q.record(attempt('farm', 'error')).held, null)
  assert.ok(q.record(attempt('farm', 'error')).held)
})

test('an interruption proves nothing: it is not counted, does not start a hold and does not clear one', () => {
  const { p } = mk()
  for (let i = 0; i < 8; i++) assert.equal(p.record(attempt('iron', 'aborted')).cls, 'transient')
  assert.equal(blocked(p, 'iron'), null); assert.equal(p.status().open.length, 0); assert.equal(p.status().stats.transient, 8)
  p.record(attempt('iron', 'fail', { results: [reject('no-target')] }))
  p.record(attempt('iron', 'aborted'))
  p.record(attempt('iron', 'parked'))
  assert.ok(blocked(p, 'iron'), 'the hold survives interruptions of the same step')
  const q = mk().p
  q.record(attempt('iron', 'fail', { results: [{ skill: 'goto', ran: true, status: 'aborted', cause: 'cancelled' }] }))
  assert.equal(q.status().stats.byClass.transient, 1, 'a cancelled skill is an interruption too')
})

test('a success or real progress drops the hold and the history', () => {
  const { p } = mk()
  p.record(attempt('iron', 'fail', { results: [reject('no-target')] })); assert.ok(blocked(p, 'iron'))
  p.record(attempt('iron', 'ok')); assert.equal(blocked(p, 'iron'), null); assert.equal(Object.keys(p.keys).length, 0)
  p.record(attempt('stone', 'fail', { results: [reject('no-room')] }))
  const r = p.record(attempt('stone', 'fail', { fp0: fp(), fp1: fp({ inv: { oak_planks: 0, torch: 20, bread: 3 } }) }))
  assert.equal(r.cls, 'partial'); assert.equal(blocked(p, 'stone'), null)
})

test('"ok" that the contract contradicts counts as no effect; "ok" with a gain does not', () => {
  const { p } = mk()
  const bad = [{ skill: 'smelt', ran: true, status: 'failure', falseSuccess: true, cause: 'false-success' }]
  assert.equal(p.record(attempt('iron-smelt', 'ok', { results: bad })).cls, 'no-effect')
  assert.equal(p.record(attempt('iron-smelt', 'ok', { results: bad, fp1: fp({ inv: { iron_ingot: 2, oak_planks: 0, torch: 20 } }) })).cls, 'ok')
  assert.equal(p.record(attempt('cook', 'ok', { results: [] })).cls, 'ok', 'without a contract reading an ok is believed')
})

test('without a contract reading, the step\'s own reason text is classified (no log in sight = no target)', () => {
  const { p } = mk()
  const r = p.record(attempt('wood', 'fail', { why: 'wood: no log in sight' }))
  assert.equal(r.cls, 'unavailable'); assert.equal(r.code, 'no-target')
  assert.equal(p.record(attempt('mystery', 'fail', { why: 'something odd' })).cls, 'no-effect')
})

test('bounded retries: a hold lasts at most its time, grows once per reopen, and never past an hour', () => {
  const { p, c } = mk()
  p.record(attempt('wood', 'fail', { results: [reject('no-target')] }))
  const ttl = () => p.keys.wood.until - c.t
  assert.equal(ttl(), 15 * MIN)
  c.t += 15 * MIN + 1; assert.equal(blocked(p, 'wood'), null)
  p.record(attempt('wood', 'fail', { results: [reject('no-target')] })); assert.equal(ttl(), 30 * MIN, 'reopened once: twice as long')
  c.t += 31 * MIN; assert.equal(blocked(p, 'wood'), null)
  p.record(attempt('wood', 'fail', { results: [reject('no-target')] })); assert.equal(ttl(), 45 * MIN)
  c.t += 46 * MIN; blocked(p, 'wood')
  p.record(attempt('wood', 'fail', { results: [reject('no-target')] })); assert.ok(ttl() <= 60 * MIN)
})

test('wandering does not retry for ever: after four reopens the hold is escalated, longer, and waits for relevant resources', () => {
  const { p, c } = mk()
  let x = 0
  const fail = () => { x += 40; const f = fp({ pos: [x, 64, 0] }); p.record(attempt('wood', 'fail', { results: [reject('no-target')], fp0: f, fp1: f })); return f }
  let f = fail()
  for (let i = 0; i < 4; i++) { assert.ok(blocked(p, 'wood', f)); const moved = fp({ pos: [x + 20, 64, 0] }); assert.equal(blocked(p, 'wood', moved), null, 'route ' + i); x += 0; f = fail() }
  assert.ok(p.keys.wood.escalated, 'the fifth hold is the escalated one')
  assert.equal(p.keys.wood.until - c.t, 45 * MIN)
  assert.ok(blocked(p, 'wood', fp({ pos: [x + 300, 64, 0] })), 'a new place no longer reopens it')
  assert.ok(blocked(p, 'wood', fp({ inv: { recovery_compass: 1, apple: 1 } })))
  assert.equal(blocked(p, 'wood', fp({ inv: { birch_log: 1 } })), null, 'a log still does')
})

test('failing in six different places is bounded by the episode cap, not just by the per-place retry', () => {
  const { p } = mk()
  const noEffect = [{ skill: 'gather', ran: true, status: 'failure', cause: 'no-effect' }]
  let held = null
  for (let i = 0; i < 8 && !held; i++) { const f = fp({ pos: [i * 50, 64, 0] }); held = p.record(attempt('iron', 'fail', { results: noEffect, fp0: f, fp1: f })).held }
  assert.ok(held, 'the seventh failing attempt in a new place is held'); assert.equal(p.keys.iron.episodes, 7); assert.ok(p.keys.iron.escalated)
})

test('a longer cycle across steps is found: A>B>C twice, nothing gained, a failure in each pass: the failing members are held with the sequence', () => {
  const { p } = mk()
  const noEffect = [{ skill: 'gather', ran: true, status: 'failure', cause: 'no-effect' }]
  let cyc = null
  const at = (i) => fp({ pos: [i * 30, 64, 0] })
  for (let i = 0; i < 6; i++) { const id = ['wood', 'stone', 'coal'][i % 3]; const r = p.record(attempt(id, 'fail', { results: noEffect, fp0: at(i), fp1: at(i + 1) })); if (r.cycle) cyc = r.cycle }
  assert.ok(cyc, 'found after the second pass'); assert.equal(cyc.seq, 'wood>stone>coal'); assert.deepEqual(cyc.held.sort(), ['coal', 'stone', 'wood'])
  for (const id of ['wood', 'stone', 'coal']) { assert.ok(p.holds(id)); assert.match(p.holds(id).reason, /cycle wood>stone>coal/) }
})

test('a cycle is not declared while the bag changes, nor for steps that all succeed, nor for survival steps', () => {
  const noEffect = [{ skill: 'gather', ran: true, status: 'failure', cause: 'no-effect' }]
  const a = mk().p
  for (let i = 0; i < 8; i++) { const id = ['wood', 'stone'][i % 2]; const f = fp({ pos: [i * 30, 64, 0], inv: { torch: 20 - i } }); assert.equal(a.record(attempt(id, 'fail', { results: noEffect, fp0: f, fp1: f })).cycle, null) }
  const b = mk().p
  for (let i = 0; i < 8; i++) assert.equal(b.record(attempt(['wood', 'stone', 'coal'][i % 3], 'ok')).cycle, null)
  const c = mk().p
  for (let i = 0; i < 8; i++) { const id = ['eat', 'take-cover'][i % 2]; const f = fp({ pos: [i * 30, 64, 0] }); c.record(attempt(id, 'fail', { results: noEffect, fp0: f, fp1: f })) }
  assert.equal(c.status().held.length, 0, 'survival steps are observed but never held')
})

test('survival steps, free time and synthetic steps are never held, however often they fail', () => {
  const { p } = mk()
  for (const id of ['eat', 'take-cover', 'whimsy', 'mission-home', 'retry-explore']) {
    for (let i = 0; i < 6; i++) p.record(attempt(id, 'fail', { results: [reject('no-target')] }))
    assert.equal(blocked(p, id), null, id); assert.equal(p.holds(id), null, id)
  }
})

test('a distinct approach before waiting: explore once per hold for place-dependent failures, at most three an hour, never for a rule or a missing item', () => {
  const { p, c } = mk()
  p.record(attempt('wood', 'fail', { results: [reject('no-target')] }))
  assert.deepEqual(p.approach('wood'), { kind: 'explore', for: 'wood', why: p.keys.wood.reason })
  p.takeApproach('wood'); assert.equal(p.approach('wood'), null, 'once per hold')
  for (const id of ['a1', 'a2']) { p.record(attempt(id, 'fail', { results: [reject('unreachable')] })); assert.ok(p.approach(id)); p.takeApproach(id) }
  p.record(attempt('a3', 'fail', { results: [reject('no-target')] })); assert.equal(p.approach('a3'), null, 'the hourly cap')
  c.t += 61 * MIN; p.record(attempt('a4', 'fail', { results: [reject('no-target')] })); assert.ok(p.approach('a4'))
  p.record(attempt('stone-tools', 'fail', { results: [reject('missing-tool', { need: ['stone_pickaxe'] })] })); assert.equal(p.approach('stone-tools'), null)
  p.record(attempt('stash', 'fail', { results: [reject('forbidden')] })); assert.equal(p.approach('stash'), null)
})

test('a missing item names the steps that supply it (data for the picker, which keeps only those that want to run)', () => {
  const { p } = mk()
  p.record(attempt('iron', 'fail', { results: [reject('missing-tool', { recover: { kind: 'craft', item: 'stone_pickaxe' } })] }))
  p.record(attempt('stash', 'fail', { results: [reject('no-room', { recover: { kind: 'make-room' } })] }))
  assert.deepEqual(p.promoted(), ['stone-tools', 'stone', 'storage', 'discard', 'stash'])
  assert.deepEqual(R.prereqSteps({ kind: 'craft', item: 'wooden_axe' }), ['wooden-tools', 'wood'])
  assert.deepEqual(R.prereqSteps({ kind: 'gather', item: 'coal' }), ['coal'])
  assert.deepEqual(R.prereqSteps({ kind: 'ask' }), [])
})

test('a checkpoint round-trips, drops what is invalid or expired, and cuts strings; restored holds still reopen on a change', () => {
  const { p, c } = mk()
  p.record(attempt('iron', 'fail', { results: [reject('missing-tool', { need: ['stone_pickaxe'] })] }))
  p.record(attempt('wood', 'fail', { results: [reject('no-target')] }))
  const snap = JSON.parse(JSON.stringify(p.snapshot()))
  const { p: q } = (() => { const x = mk(); x.c.t = c.t + MIN; return x })()
  assert.equal(q.restore(snap), 2); assert.ok(blocked(q, 'iron')); assert.equal(blocked(q, 'iron', fp({ inv: { stone_pickaxe: 1 } })), null)
  const bad = JSON.parse(JSON.stringify(snap))
  bad.keys.push({ step: 'Bad Id!', cls: 'unavailable', code: 'x', since: 1, at: c.t, until: c.t + 1000, blocked: true })
  bad.keys.push({ step: 'old', cls: 'unavailable', code: 'x', since: 1, at: c.t - 10 * 3600000, until: c.t - 9 * 3600000, blocked: true })
  bad.keys.push({ step: 'worse', cls: 'nonsense', code: 'x', since: 1, at: c.t, until: c.t + 1000, blocked: true })
  bad.keys.push({ step: 'long', cls: 'unavailable', code: 'x', since: c.t, at: c.t, until: c.t + 9e9, blocked: true })
  bad.keys[0].reason = 'x'.repeat(5000)
  const q3 = R.createPolicy({ now: () => c.t })
  assert.equal(q3.restore(bad), 2, 'only the two good records survive'); assert.ok(q3.keys[snap.keys[0].step].reason.length <= R.LIMITS.reason)
  assert.equal(R.createPolicy({ now: () => c.t }).restore({ v: 2, keys: [] }), 0, 'a newer version is not read')
  assert.equal(R.createPolicy({ now: () => c.t }).restore('junk'), 0)
  // a hold that expired while the bot was away is not revived
  const late = R.createPolicy({ now: () => c.t + 20 * MIN })
  late.restore(snap); assert.equal(late.status().held.length, 0)
})

test('one hold never touches another step: holding A leaves B, C and their counts alone', () => {
  const { p } = mk()
  p.record(attempt('iron', 'fail', { results: [reject('missing-tool', { need: ['stone_pickaxe'] })] }))
  for (const id of ['torches', 'storage', 'stash', 'light-home']) { assert.equal(blocked(p, id), null); p.record(attempt(id, 'ok')) }
  assert.equal(p.status().held.length, 1)
})

test('expiry after two hours and a checkpoint keep escalation across unrelated pickups', () => {
  const { p, c } = mk()
  const fail = (q, f) => q.record(attempt('wood', 'fail', { fp0: f, fp1: f, results: [reject('no-target')] }))
  fail(p, fp())
  for (let i = 1; i <= 4; i++) {
    const f = fp({ pos: [20 * i, 64, 0] })
    assert.equal(p.blocked('wood', f), null)
    fail(p, f)
  }
  const churn = fp({ inv: { apple: 1, torch: 20, beetroot: 1 }, terrain: 'new', pos: [300, 64, 5] })
  assert.ok(p.blocked('wood', churn))
  c.t += 121 * MIN
  assert.equal(p.blocked('wood', churn), null, 'clock probe')
  fail(p, churn)
  assert.equal(p.keys.wood.until, c.t + 45 * MIN)
  const saved = JSON.parse(JSON.stringify(p.snapshot()))
  delete saved.keys[0].fp.visibleLog // legacy v1
  for (const change of [{ inv: { oak_planks: 1 } }, { inv: { birch_log: 1 } }, { visibleLog: true }, { dim: 'nether' }]) {
    const q = R.createPolicy({ now: () => c.t })
    assert.equal(q.restore(saved), 1)
    assert.ok(q.holds('wood').escalated)
    assert.ok(q.blocked('wood', fp({ inv: { carrot: 1 } })))
    assert.equal(q.approach('wood'), null)
    assert.equal(q.blocked('wood', fp(change)), null)
  }
})

test('escalation preserves named needs, including object counts and newly gained members of a family', () => {
  const p = R.createPolicy({ limits: { maxEpisodes: 1 } })
  p.record(attempt('tools', 'fail', { results: [reject('missing-ingredient', { need: { oak_planks: 3 } })] }))
  assert.ok(p.holds('tools').escalated)
  assert.ok(p.blocked('tools', fp({ inv: { apple: 1 } })))
  assert.equal(p.blocked('tools', fp({ inv: { birch_planks: 3 } })), null)
})

test('the log family and wood prerequisites distinguish timber from other stems', () => {
  for (const name of ['mushroom_stem', 'melon_stem', 'pumpkin_stem', 'big_dripleaf_stem']) {
    assert.equal(R.family(name), name)
    assert.deepEqual(R.prereqSteps({ item: name }), [])
  }
  for (const name of ['stripped_dark_oak_wood', 'crimson_stem', 'warped_hyphae', 'stripped_warped_stem']) {
    assert.equal(R.family(name), 'log')
    assert.deepEqual(R.prereqSteps({ item: name }), ['wood'])
  }
})

test('a failed wood sighting cannot renew an old episode, but stronger evidence still can', () => {
  const { p, c } = mk()
  const fail = (q, f) => q.record(attempt('wood', 'fail', { fp0: f, fp1: f, results: [reject('no-target')] }))
  fail(p, fp())
  for (let i = 1; i <= 4; i++) {
    const f = fp({ pos: [20 * i, 64, 0] })
    assert.equal(p.blocked('wood', f), null)
    fail(p, f)
  }
  c.t += 121 * MIN
  assert.equal(p.blocked('wood', fp()), null)
  fail(p, fp())
  const view = fp({ visibleLog: true })
  assert.equal(p.blocked('wood', view), null)
  fail(p, view)
  assert.ok(p.holds('wood').escalated)
  c.t = p.holds('wood').until
  assert.equal(p.blocked('wood', fp()), null)
  fail(p, fp())
  const snap = p.snapshot()
  for (const change of [{ inv: { birch_log: 1 } }, { tier: { axe: 2 } }, { dim: 'nether' }]) {
    const q = R.createPolicy({ now: () => c.t })
    q.restore(snap)
    assert.ok(q.blocked('wood', view))
    const cur = { ...view, ...change }
    assert.equal(q.blocked('wood', cur), null)
    fail(q, cur)
    assert.equal(q.holds('wood').escalated, false)
    assert.equal(q.holds('wood').since, c.t)
  }
  c.t += R.LIMITS.staleMs + 1
  assert.equal(R.createPolicy({ now: () => c.t }).restore(snap), 0)
})
