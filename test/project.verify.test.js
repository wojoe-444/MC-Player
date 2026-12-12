// Issue #456 acceptance 2: verify intended function and output over ELIGIBLE time; tell blocked, warming and broken facilities apart.
// The two named cases: an interrupted build, and a structurally complete but unproductive farm. Pure functions, fake numbers, no bot, no files.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { P, T, world, probeOf, graphOf, HOUR, MIN } = require('./project.helpers')
const V = require('../brain/autopilot/projectverify')
const E = require('../brain/outcome/expect')

const obs = () => V.normSpec(T.make('observatory').nodes.find(n => n.id === 'observatory').facility)
const base = (o = {}) => ({ structure: { state: 'complete' }, liveMs: 0, got: 0, facts: { glassCells: 12, skyOpen: true }, ...o })

test('building is not judged on output, and an interrupted build says so; the clock has not started', () => {
  const s = obs()
  assert.equal(V.verdict(s, { structure: null }).state, 'not-built')
  const v = V.verdict(s, { structure: { state: 'partial', pct: 40, interrupted: true }, liveMs: 30 * HOUR, got: 0 })
  assert.equal(v.state, 'building'); assert.equal(v.interrupted, true); assert.match(v.why[0], /40% of observatory is built \(interrupted: resumes from its checkpoint, no cell is placed twice\)/)
  assert.equal(V.verdict(s, { structure: { state: 'partial', pct: 40 }, liveMs: 30 * HOUR }).interrupted, false)
})

test('warming, producing, broken (made nothing), broken (far too little): over eligible hours only', () => {
  const s = obs()   // grace 24 h, bar 0.1 sightings an hour
  const warm = V.verdict(s, base({ liveMs: 10 * HOUR })); assert.equal(warm.state, 'warming'); assert.match(warm.why[0], /10 of 24 eligible h of grace used/)
  const none = V.verdict(s, base({ liveMs: 30 * HOUR, got: 0 }))
  assert.equal(none.state, 'broken'); assert.equal(none.kind, 'output'); assert.match(none.why[0], /was eligible for 30 h and produced no night sky sightings \(expected at least 3\)/)
  const weak = V.verdict(s, base({ liveMs: 100 * HOUR, got: 1 })); assert.equal(weak.state, 'broken'); assert.match(weak.why[0], /a quarter of the 10 the bar asks for/)
  const ok = V.verdict(s, base({ liveMs: 100 * HOUR, got: 6 })); assert.equal(ok.state, 'producing'); assert.equal(ok.ratePerHour, 0.06)
  assert.equal(V.verdict(s, base({ liveMs: 100 * HOUR, got: null })).state, 'unmeasured', 'no counter: neither working nor broken')
  assert.equal(V.verdict(s, base({ liveMs: 1 * HOUR, got: null })).state, 'warming', 'and not judged before its grace either')
})

test('a structure that matches its design but cannot do its job is broken at once, not after a day of waiting', () => {
  const s = obs()
  const v = V.verdict(s, base({ liveMs: 0, facts: { glassCells: 12, skyOpen: false } }))
  assert.equal(v.state, 'broken'); assert.equal(v.kind, 'function'); assert.match(v.why[0], /nothing opaque stands above the glass \(skyOpen false, wants true\)/)
  assert.equal(V.verdict(s, base({ facts: { glassCells: 4, skyOpen: true } })).state, 'broken')
  const unread = V.verdict(s, base({ liveMs: 30 * HOUR, got: 5, facts: {} }))
  assert.equal(unread.state, 'unmeasured', 'a fact nobody reported is neither fine nor failed'); assert.match(unread.why[0], /nothing reports glassCells, skyOpen/)
  const insp = V.verdict(s, base({ inspection: { ok: false, faults: [1, 2] } })); assert.equal(insp.state, 'broken'); assert.match(insp.why.join(' '), /its own inspection found 2 fault/)
})

test('blocked is a precondition no code can change; it names who can, and wins over the clock', () => {
  const s = V.normSpec({ label: 'greenhouse', unit: 'crops', graceH: 2, perHour: 1, gates: [{ id: 'peaceful', key: 'difficulty', in: ['peaceful'], who: 'human', why: 'on Peaceful no hostile can spawn' }] })
  const v = V.verdict(s, base({ liveMs: 50 * HOUR, got: 0, facts: {} }), { difficulty: 'peaceful' })
  assert.equal(v.state, 'blocked'); assert.equal(v.who, 'human'); assert.match(v.why[0], /Peaceful/)
  assert.equal(V.verdict(s, base({ liveMs: 50 * HOUR, got: 0, facts: {} }), { difficulty: 'normal' }).state, 'broken', 'the same facility on another difficulty is judged')
})

test('the structurally complete but unproductive farm: brain/outcome is the judge, the graph and the outcome module never disagree', () => {
  const s = V.normSpec({ outcomeKind: 'mobfarm', outcomeBuild: 'mobfarm-1' })
  assert.equal(s.graceH, 3); assert.equal(s.perHour, 0.5)
  const cases = [
    { name: 'peaceful', ev: base({ liveMs: 5 * HOUR, got: 0, facts: {} }), env: { difficulty: 'peaceful' }, want: 'blocked' },
    { name: 'inside its grace', ev: base({ liveMs: 2 * HOUR, got: 0, facts: {} }), env: { difficulty: 'normal' }, want: 'warming' },
    { name: 'made nothing', ev: base({ liveMs: 5 * HOUR, got: 0, facts: {} }), env: { difficulty: 'normal' }, want: 'broken' },
    { name: 'working', ev: base({ liveMs: 5 * HOUR, got: 9, facts: {} }), env: { difficulty: 'normal' }, want: 'producing' },
  ]
  for (const c of cases) {
    const v = V.verdict(s, c.ev, c.env)
    assert.equal(v.state, c.want, c.name)
    const o = E.evaluate({ id: 'x', kind: 'mobfarm', liveMs: c.ev.liveMs, got: c.ev.got }, c.env)
    assert.equal(o.state === 'overdue' ? 'broken' : o.state, v.state, c.name + ': same verdict as brain/outcome')
  }
  const peaceful = V.verdict(s, cases[0].ev, cases[0].env); assert.equal(peaceful.who, 'human'); assert.match(peaceful.why[0], /Peaceful/)
  assert.match(V.verdict(s, cases[2].ev, cases[2].env).why[0], /could have worked for 5 h and produced no kills/)
})

test('eligible time: only while the facility is complete, in range, open and the bot is watching; a gap earns nothing', () => {
  const e = { liveMs: 0, lastAt: null, eligible: false }
  const at = (now, o = {}) => V.accrue(e, { now, online: true, near: true, complete: true, open: true, ...o })
  at(0); assert.equal(e.liveMs, 0, 'the first sight earns nothing')
  at(5 * MIN); assert.equal(e.liveMs, 5 * MIN)
  at(8 * MIN, { near: false }); assert.equal(e.liveMs, 5 * MIN, 'the bot walked away: this step is not credited')
  at(13 * MIN, { near: true }); assert.equal(e.liveMs, 5 * MIN, 'it was away at the start of the step: still not credited')
  at(16 * MIN); assert.equal(e.liveMs, 8 * MIN)
  at(4 * HOUR); assert.equal(e.liveMs, 8 * MIN + 10 * MIN, 'a long silence is credited at most one capped step, the bot was not watching')
  at(4 * HOUR + MIN, { complete: false }); assert.equal(e.liveMs, 18 * MIN, 'unfinished: no clock')
  at(4 * HOUR + 2 * MIN, { open: false }); assert.equal(e.liveMs, 18 * MIN, 'a gate is shut: no clock')
  const f = { liveMs: 0, lastAt: null }
  for (let t = 0; t <= 60 * MIN; t += 5 * MIN) V.accrue(f, { now: t, online: true, near: true, complete: false, open: true })
  assert.equal(f.liveMs, 0, 'a build that is not finished accrues nothing, however long the bot stands beside it')
})

test('on the graph: blocked, warming and broken are different node and project states, and only producing finishes the project', () => {
  const g = graphOf(['mining-base'], { approved: ['build-mining-base', 'build-storage-room'] }), w = world({ bag: { oak_planks: 16, cobblestone: 20, coal: 2, torch: 16 } })
  const run = (live, got, facts) => { w.structures['mining-base'] = { state: 'complete' }; w.roadmap['2.2.storage'] = 'done'; w.live = { 'mining-base': live }; w.outputs['mining-base'] = got; w.facts['mining-base'] = facts || { storageChests: 1 }; return P.evaluate(g, probeOf(w), { bag: w.bag, env: { difficulty: 'normal' } }) }
  const warm = run(4 * HOUR, 0); assert.equal(warm.states['mining-base'].state, 'warming'); assert.equal(warm.projects['mining-base'].state, 'warming')
  const bad = run(20 * HOUR, 0); assert.equal(bad.states['mining-base'].state, 'broken'); assert.equal(bad.projects['mining-base'].state, 'broken'); assert.deepEqual(bad.projects['mining-base'].broken, ['mining-base'])
  assert.match(bad.states['mining-base'].why, /eligible for 20 h and produced no ore items stored/)
  const nochest = run(0, 0, { storageChests: 0 }); assert.equal(nochest.states['mining-base'].state, 'broken'); assert.match(nochest.states['mining-base'].why, /ore needs a chest to land in/)
  const good = run(20 * HOUR, 400); assert.equal(good.states['mining-base'].state, 'done'); assert.equal(good.projects['mining-base'].state, 'done')
  assert.equal(P.next(g, bad, {}).leaf, null, 'a broken facility offers no leaf to build again: someone has to look at it')
  const un = (() => { w.outputs['mining-base'] = null; return P.evaluate(g, { ...probeOf(w), facility: () => ({ structure: { state: 'complete' }, liveMs: 20 * HOUR, got: null, facts: { storageChests: 1 } }) }, { bag: w.bag }) })()
  assert.equal(un.states['mining-base'].state, 'unmeasured'); assert.equal(un.projects['mining-base'].state, 'unmeasured')
})
