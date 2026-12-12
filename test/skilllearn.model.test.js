// Skill learning, the model (issue #451): contextual estimates, uncertainty, prediction error, interruption, decay, changed sites, reset. Fixtures only: a fake clock and a seeded random source.
const test = require('node:test')
const assert = require('node:assert')
const { clock, rng, TRUTH, attemptOf, feed, mean, evidence, SL, DAY } = require('./skilllearn.fixtures')

const Q = { skill: 'gather', subject: 'iron_ore', terrain: 'level', richness: 'rich', units: 3 }
const rec = (m, o) => m.record({ skill: 'gather', subject: 'iron_ore', terrain: 'level', richness: 'rich', units: 3, status: 'success', verified: 'checked', ran: true, ms: 54000, gain: 3, asked: 3, ...o })

test('no evidence: conservative defaults, labelled as such, with a cautious end that is lower (or slower) than the point', () => {
  const m = SL.createModel({ now: clock().now })
  const e = m.estimate(Q)
  assert.strictEqual(e.advisory, true); assert.strictEqual(e.basis, 'default'); assert.strictEqual(e.confidence, 'none')
  assert.strictEqual(e.successProb, SL.DEFAULTS.gather.p); assert.strictEqual(e.msPerUnit, SL.DEFAULTS.gather.ms)
  assert.ok(e.successLow < e.successProb); assert.ok(e.msHigh > e.msPerUnit); assert.ok(e.yieldFracLow < e.yieldFrac)
  assert.deepStrictEqual(e.samples.context, { n: 0, nEff: 0, interrupted: 0, blocked: 0 })
  assert.strictEqual(e.error.n, 0); assert.strictEqual(e.error.brier, null)
  assert.strictEqual(m.estimate({ skill: 'no-such-skill' }).successProb, SL.DEFAULTS.gather.p === 0.5 ? 0.5 : 0.5, 'an unknown skill gets the fallback default')
})

test('sparse evidence cannot make anything look certain: one lucky attempt moves the estimate a little and the cautious end stays low', () => {
  const m = SL.createModel({ now: clock().now })
  rec(m)
  const e = m.estimate(Q)
  assert.strictEqual(e.samples.context.n, 1); assert.strictEqual(e.basis, 'context'); assert.strictEqual(e.confidence, 'low')
  assert.ok(e.successProb > 0.5 && e.successProb < 0.75, `one success should not read as a sure thing: ${e.successProb}`)
  assert.ok(e.successLow < 0.5)
  for (let i = 0; i < 9; i++) rec(m)
  const e10 = m.estimate(Q)
  assert.ok(e10.successProb > e.successProb && e10.successLow > e.successLow, 'more evidence raises the point and the cautious end')
  assert.ok(e10.confidence === 'high')
})

test('level terrain, sloped terrain and a depleted mine get different estimates, with sample counts and prediction error', () => {
  const ev = evidence({ seed: 451, n: 30 })
  const by = Object.fromEntries(ev.rows.map(r => [r.place, r]))
  // reliability: level > sloped > depleted, each by a clear margin
  assert.ok(by.level.p - by.sloped.p > 0.12, `${by.level.p} vs ${by.sloped.p}`)
  assert.ok(by.sloped.p - by.depleted.p > 0.2, `${by.sloped.p} vs ${by.depleted.p}`)
  // time: the slope costs more than level ground
  assert.ok(by.sloped.ms > by.level.ms * 1.3, `${by.sloped.ms} vs ${by.level.ms}`)
  // yield: the depleted mine gives the least
  assert.ok(by.depleted.yieldFrac < by.level.yieldFrac - 0.3 && by.depleted.yieldFrac < by.sloped.yieldFrac - 0.3)
  // close to the truth the fixtures were built from (shrinkage toward the parent keeps it a little closer together)
  for (const r of ev.rows) assert.ok(Math.abs(r.p - r.truthP) < 0.15, `${r.place}: estimated ${r.p}, truth ${r.truthP}`)
  // every context carries its sample count and a measured prediction error
  for (const r of ev.rows) { assert.strictEqual(r.n, 30); assert.ok(r.brierAll != null && r.timeErr != null && r.yieldErr != null, `${r.place} has errors`) }
  const e = ev.model.estimate({ ...Q, terrain: 'level', richness: 'depleted' })
  assert.ok(Math.abs(e.error.n - 30) < 0.5, `the decayed count of measured predictions: ${e.error.n}`); assert.strictEqual(e.error.level, 'context'); assert.strictEqual(e.samples.skill.n, 90, 'the skill level saw all three places')
  // prediction error falls as evidence arrives, and beats the conservative default where the truth is far from it
  assert.ok(by.level.brierLast10 < by.level.brierFirst5); assert.ok(by.depleted.brierLast10 < by.depleted.brierFirst5)
  assert.ok(by.level.brierAll < by.level.brierDefault); assert.ok(by.depleted.brierAll < by.depleted.brierDefault)
  // a different seed teaches the same ordering (the result is not one lucky draw)
  const ev2 = evidence({ seed: 7, n: 30 }), p2 = Object.fromEntries(ev2.rows.map(r => [r.place, r.p]))
  assert.ok(p2.level > p2.sloped && p2.sloped > p2.depleted)
})

test('a context never tried answers from its parent, says so, and is less sure than a context with its own history', () => {
  const ev = evidence({ seed: 451, n: 30 })
  const known = ev.model.estimate({ ...Q, terrain: 'sloped' })
  const unseen = ev.unseen
  assert.strictEqual(unseen.samples.context.n, 0); assert.strictEqual(unseen.basis, 'subject'); assert.strictEqual(unseen.confidence, 'low')
  assert.ok(unseen.successLow < unseen.successProb - 0.2, 'wide cautious band')
  assert.ok(unseen.successProb - unseen.successLow > known.successProb - known.successLow, 'less sure than the sloped context, which has 30 attempts')
})

test('rejections, unmeasured outcomes, unknown outcomes and blocked calls are counted but never move reliability', () => {
  const m = SL.createModel({ now: clock().now })
  rec(m); rec(m, { status: 'failure', gain: 0 })
  const before = m.estimate(Q)
  m.record({ skill: 'gather', subject: 'iron_ore', ran: false, status: 'failure', verified: 'none', cause: 'missing-tool' })          // rejected before any work
  m.record({ ...attempt(), verified: 'self', status: 'failure' })                                                                      // the actor's word
  m.record({ ...attempt(), status: 'unknown' })
  m.record({ ...attempt(), status: 'failure', cause: 'no-room', gain: 0 })                                                               // the bag filled mid-run: not the skill's fault
  const after = m.estimate(Q), c = m.toJSON().counters
  assert.strictEqual(after.successProb, before.successProb); assert.strictEqual(after.samples.context.n, 2)
  assert.deepStrictEqual({ rej: c.rejected, un: c.unverified, ign: c.ignored, blk: c.blocked, rec: c.recorded }, { rej: 1, un: 1, ign: 1, blk: 1, rec: 2 })
  assert.strictEqual(after.samples.context.blocked, 1)
})
const attempt = () => ({ skill: 'gather', subject: 'iron_ore', terrain: 'level', richness: 'rich', units: 3, status: 'success', verified: 'checked', ran: true, ms: 54000, gain: 3, asked: 3 })

test('interrupted attempts are never a success or a failure and their time is not a duration; their measured gain still counts toward the rate', () => {
  const r = rng(3), m = SL.createModel({ now: clock().now })
  feed(m, TRUTH.level, 12, r)
  const before = m.estimate(Q), ctxBefore = JSON.parse(JSON.stringify(m.toJSON().nodes['c|gather|iron_ore|level|rich']))
  for (let i = 0; i < 6; i++) m.record({ ...attempt(), status: 'aborted', cause: 'cancelled', ms: 4000, gain: 1 })       // cut short by the scheduler after 4 s with 1 ore
  m.record({ ...attempt(), status: 'aborted', cause: 'timeout', ms: 1000, gain: null, verified: 'self' })                    // cut short and unmeasured
  const after = m.estimate(Q), n = m.toJSON().nodes['c|gather|iron_ore|level|rich']
  assert.strictEqual(after.successProb, before.successProb); assert.strictEqual(after.msPerUnit, before.msPerUnit); assert.strictEqual(after.yieldFrac, before.yieldFrac)
  assert.strictEqual(n.interrupted, 7); assert.strictEqual(after.samples.context.interrupted, 7); assert.strictEqual(n.n, ctxBefore.n, 'attempt count unchanged')
  assert.ok(n.gain > ctxBefore.gain && n.min > ctxBefore.min, 'a measured part of an interrupted run feeds the rate')
  assert.ok(after.yieldPerMin > before.yieldPerMin, 'a fast interrupted run (1 ore in 4 s) raises the rate, honestly')
  assert.strictEqual(m.toJSON().counters.interrupted, 7)
})

test('decay: old evidence loses weight by half-life, the defaults return, and recent evidence outvotes an old mine', () => {
  const clk = clock(), r = rng(11), m = SL.createModel({ now: clk.now, halfLifeMs: 7 * DAY })
  feed(m, TRUTH.level, 20, r)
  const fresh = m.estimate(Q)
  clk.tick(7 * DAY)
  const week = m.estimate(Q)
  assert.ok(Math.abs(week.samples.context.nEff - fresh.samples.context.nEff / 2) < 0.1, `a half-life halves the weight: ${fresh.samples.context.nEff} -> ${week.samples.context.nEff}`)
  assert.strictEqual(week.samples.context.n, 20, 'the raw count is history, not weight')
  assert.ok(Math.abs(week.successProb - fresh.successProb) < 0.1 && week.successLow < fresh.successLow, 'same belief, less sure of it')
  clk.tick(70 * DAY)
  const old = m.estimate(Q)
  assert.strictEqual(old.basis, 'default'); assert.strictEqual(old.confidence, 'none'); assert.ok(Math.abs(old.successProb - SL.DEFAULTS.gather.p) < 0.03, 'ten half-lives later it is back to the defaults')
  // the old mine was good; the mine is worn out now: five fresh failures beat twenty stale successes
  const m2 = SL.createModel({ now: clk.now, halfLifeMs: 7 * DAY })
  feed(m2, TRUTH.level, 20, rng(5)); clk.tick(28 * DAY)
  for (let i = 0; i < 5; i++) rec(m2, { status: 'failure', gain: 0 })
  assert.ok(m2.estimate(Q).successProb < 0.5, `recent failures dominate: ${m2.estimate(Q).successProb}`)
})

test('a changed site: a place never visited answers from its context; the same place on different ground starts clean; siteChanged() cuts a place to a quarter on request', () => {
  const clk = clock(), r = rng(21), m = SL.createModel({ now: clk.now })
  feed(m, TRUTH.level, 16, r, { siteId: '4,5,6' })
  const here = m.estimate({ ...Q, siteId: '4,5,6' }), elsewhere = m.estimate({ ...Q, siteId: '40,5,60' })
  assert.strictEqual(here.samples.site.n, 16); assert.strictEqual(elsewhere.samples.site.n, 0)
  assert.strictEqual(elsewhere.basis, 'context', 'no history here: the context\'s numbers, not the old site\'s')
  assert.ok(Math.abs(elsewhere.successProb - here.successProb) < 0.05, 'the place adds little beyond its own context here: the context already holds those 16')
  // the same place after it was terraformed: sloped now. What it taught on level ground is not applied to it.
  const sloped = m.estimate({ ...Q, terrain: 'sloped', siteId: '4,5,6' })
  assert.strictEqual(sloped.samples.site.n, 0); assert.strictEqual(sloped.samples.context.n, 0); assert.strictEqual(sloped.basis, 'subject')
  // a place that behaves differently from its context learns that about itself: 10 failures at one rich level site, while the context stays good
  const m3 = SL.createModel({ now: clk.now }); feed(m3, TRUTH.level, 30, rng(2), { siteId: 'good' })
  for (let i = 0; i < 10; i++) rec(m3, { siteId: 'bad', status: 'failure', gain: 0 })
  const bad = m3.estimate({ ...Q, siteId: 'bad' }), good = m3.estimate({ ...Q, siteId: 'good' }), ctx = m3.estimate(Q)
  assert.ok(bad.successProb < good.successProb - 0.15, `the bad site is told apart from the good one: ${bad.successProb} vs ${good.successProb}`)
  assert.strictEqual(bad.basis, 'site'); assert.ok(ctx.samples.context.n === 40)
  // an explicit change (a vein mined out, a base built over it) cuts that place's own evidence, only that place, only that dimension
  const m2 = SL.createModel({ now: clk.now }); feed(m2, TRUTH.level, 16, rng(21), { siteId: 'A' }); feed(m2, TRUTH.level, 16, rng(22), { siteId: 'B' })
  const a0 = m2.estimate({ ...Q, siteId: 'A' }).samples.site.nEff
  assert.strictEqual(m2.siteChanged('A'), 1)
  const a1 = m2.estimate({ ...Q, siteId: 'A' }).samples.site.nEff, b1 = m2.estimate({ ...Q, siteId: 'B' }).samples.site.nEff
  assert.ok(Math.abs(a1 - a0 / 4) < 0.2, `${a0} -> ${a1}`); assert.ok(b1 > 15)
  assert.strictEqual(m2.siteChanged('A', { dim: 'the_nether' }), 0)
})

test('reset: one skill, one subject, or everything; the act is logged and the counters restart', () => {
  const r = rng(9), m = SL.createModel({ now: clock().now })
  feed(m, TRUTH.level, 5, r); m.record({ skill: 'craft', subject: 'stick', units: 2, status: 'success', verified: 'checked', ran: true, ms: 800, gain: 2, asked: 2 })
  assert.strictEqual(m.reset({ skill: 'craft' }), 3, 'skill, subject and context nodes of craft')
  assert.strictEqual(m.estimate({ skill: 'craft', subject: 'stick' }).basis, 'default'); assert.strictEqual(m.estimate(Q).samples.context.n, 5)
  assert.strictEqual(m.reset({ skill: 'gather', subject: 'copper_ore' }), 0)
  const n = m.reset()
  assert.ok(n >= 3); assert.strictEqual(m.estimate(Q).basis, 'default'); assert.strictEqual(m.toJSON().counters.recorded, 0)
  assert.strictEqual(m.summary().resets, 3); assert.strictEqual(m.summary().lastReset.removed, n)
})

test('a file with damaged numbers never produces a NaN estimate', () => {
  const m = SL.createModel({ now: clock().now, data: { nodes: { 'c|gather|iron_ore|level|rich': { n: 'x', ok: { w: NaN, m: 1, M2: 0 }, ms: { w: -4, m: 'a', M2: 0 }, yf: null, gain: Infinity, min: 'z', err: 5 }, 'bad key': { n: 1 } }, counters: { recorded: 'many' } } })
  const e = m.estimate(Q)
  for (const k of ['successProb', 'successLow', 'msPerUnit', 'msHigh', 'yieldFrac', 'yieldPerMin', 'expectedMs']) assert.ok(Number.isFinite(e[k]), k)
  assert.strictEqual(e.basis, 'default'); assert.strictEqual(m.toJSON().counters.recorded, 0); assert.ok(!('bad key' in m.toJSON().nodes))
})

test('walks and other skills learn on their own units: ms per block for goto, one call for store', () => {
  const m = SL.createModel({ now: clock().now })
  for (let i = 0; i < 20; i++) m.record({ skill: 'goto', subject: 'any', terrain: 'level', units: 40, status: 'success', verified: 'checked', ran: true, ms: 11000, gain: 40, asked: 40 })
  for (let i = 0; i < 20; i++) m.record({ skill: 'goto', subject: 'any', terrain: 'steep', units: 40, status: i % 2 ? 'success' : 'partial', verified: 'checked', ran: true, ms: 26000, gain: i % 2 ? 40 : 20, asked: 40 })
  const flat = m.estimate({ skill: 'goto', terrain: 'level', units: 40 }), steep = m.estimate({ skill: 'goto', terrain: 'steep', units: 40 })
  assert.ok(flat.expectedMs < 16000 && steep.expectedMs > flat.expectedMs * 1.4, `${flat.expectedMs} vs ${steep.expectedMs}`); assert.ok(flat.successProb > steep.successProb)
  assert.ok(flat.yieldPerMin > steep.yieldPerMin, 'blocks gained per minute')
})
