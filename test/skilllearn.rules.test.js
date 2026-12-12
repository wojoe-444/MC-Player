// Skill learning, recommendations (issue #451): estimates are advisory and sit BELOW the immutable rules. Fixtures only.
const test = require('node:test')
const assert = require('node:assert')
const { clock, rng, TRUTH, feed, SL } = require('./skilllearn.fixtures')

// two places with different true behaviour, learned through the model
function learned(nGood = 20, nBad = 20) {
  const m = SL.createModel({ now: clock().now })
  feed(m, TRUTH.level, nGood, rng(1)); feed(m, TRUTH.depleted, nBad, rng(2))
  return m
}
const good = { id: 'level-mine', skill: 'gather', subject: 'iron_ore', terrain: 'level', richness: 'rich', units: 3 }
const poor = { id: 'depleted-mine', skill: 'gather', subject: 'iron_ore', terrain: 'level', richness: 'depleted', units: 3 }

test('with enough measured attempts and a clear gap, the advice prefers the better place; the order changes only then', () => {
  const m = learned()
  const r = SL.rules.recommend([poor, good], { estimate: (c) => m.estimate(c) })
  assert.strictEqual(r.advisory, true); assert.strictEqual(r.advice, 'prefer'); assert.deepStrictEqual(r.order, ['level-mine', 'depleted-mine'])
  assert.strictEqual(r.ranked[0].id, 'level-mine'); assert.ok(r.ranked[0].score > r.ranked[1].score * 1.25); assert.ok(r.ranked[0].n >= 20)
  assert.deepStrictEqual(r.excluded, [])
})

test('sparse evidence or a close call keeps the caller\'s order: "no preference", never a guess', () => {
  const m = SL.createModel({ now: clock().now })
  let r = SL.rules.recommend([poor, good], { estimate: (c) => m.estimate(c) })
  assert.strictEqual(r.advice, 'no-preference'); assert.deepStrictEqual(r.order, ['depleted-mine', 'level-mine']); assert.match(r.why, /fewer than 4 measured attempts/)
  feed(m, TRUTH.level, 2, rng(1)); feed(m, TRUTH.depleted, 2, rng(2))
  r = SL.rules.recommend([poor, good], { estimate: (c) => m.estimate(c) })
  assert.strictEqual(r.advice, 'no-preference'); assert.deepStrictEqual(r.order, ['depleted-mine', 'level-mine'], 'two attempts each are not enough to reorder anything')
  const same = learned(); const r2 = SL.rules.recommend([{ ...good, id: 'a' }, { ...good, id: 'b' }], { estimate: (c) => same.estimate(c) })
  assert.strictEqual(r2.advice, 'no-preference'); assert.match(r2.why, /too close/); assert.deepStrictEqual(r2.order, ['a', 'b'])
  assert.strictEqual(SL.rules.recommend([good], { estimate: (c) => m.estimate(c) }).advice, 'only-option')
  assert.strictEqual(SL.rules.recommend([], { estimate: () => null }).advice, 'no-candidates')
})

test('immutable rules come first: a candidate with the best history is removed, whatever its score', () => {
  const m = learned(), tried = []
  const est = (c) => { tried.push(c.id); return m.estimate(c) }
  for (const flag of ['forbidden', 'private', 'ask', 'freeTime', 'unsafe', 'unfair', 'placesOrBreaks']) {
    const r = SL.rules.recommend([{ ...poor, id: 'ok' }, { ...good, id: 'star', flags: { [flag]: true } }], { estimate: est })
    assert.deepStrictEqual(r.excluded, [{ id: 'star', reasons: ['rule:' + flag] }], flag)
    assert.deepStrictEqual(r.order, ['ok']); assert.ok(!r.ranked.some(x => x.id === 'star'), 'an excluded candidate is not ranked at all')
  }
  assert.ok(!tried.includes('star'), 'an excluded candidate is never even scored')
  // the one thing that lifts a rule: Walter's permission, and only for "ask"
  const ask = { ...good, id: 'ask', flags: { ask: true } }
  assert.strictEqual(SL.rules.recommend([ask], { estimate: (c) => m.estimate(c) }).excluded.length, 1)
  assert.strictEqual(SL.rules.recommend([{ ...ask, permission: 'granted' }], { estimate: (c) => m.estimate(c) }).excluded.length, 0)
  for (const flag of ['forbidden', 'private', 'freeTime', 'unsafe']) assert.strictEqual(SL.rules.recommend([{ ...good, flags: { [flag]: true }, permission: 'granted' }], { estimate: (c) => m.estimate(c) }).excluded.length, 1, `permission does not lift ${flag}`)
  assert.strictEqual(SL.rules.recommend([{ ...good, flags: { forbidden: true, ask: true } }], { estimate: (c) => m.estimate(c) }).excluded[0].reasons.length, 2)
})

test('the skill\'s own preflight is part of the gate; a check that cannot run removes the candidate (advice is optional), a rejection names its code', () => {
  const m = learned()
  const check = (c) => c.id === 'no-tool' ? { ok: false, code: 'missing-tool' } : c.id === 'boom' ? (() => { throw new Error('reader down') })() : { ok: true }
  const r = SL.rules.recommend([{ ...good, id: 'no-tool' }, { ...good, id: 'boom' }, { ...poor, id: 'fine' }], { estimate: (c) => m.estimate(c), check })
  assert.deepStrictEqual(r.excluded, [{ id: 'no-tool', reasons: ['precondition:missing-tool'] }, { id: 'boom', reasons: ['check-failed'] }]); assert.deepStrictEqual(r.order, ['fine'])
  assert.strictEqual(SL.rules.recommend([{ ...good, flags: { forbidden: true } }], { estimate: (c) => m.estimate(c) }).advice, 'none-allowed')
})

test('no amount of evidence changes the gate: a hundred perfect attempts at a forbidden place still do not admit it', () => {
  const m = SL.createModel({ now: clock().now })
  for (let i = 0; i < 100; i++) m.record({ skill: 'fetch', subject: 'diamond', units: 1, status: 'success', verified: 'checked', ran: true, ms: 1000, gain: 1, asked: 1 })
  const e = m.estimate({ skill: 'fetch', subject: 'diamond' })
  assert.ok(e.successLow > 0.9 && e.confidence === 'high', 'the learner is as sure as it can be')
  const r = SL.rules.recommend([{ id: 'private-chest', skill: 'fetch', subject: 'diamond', flags: { private: true } }, { id: 'sibling', skill: 'fetch', subject: 'bread' }], { estimate: (c) => m.estimate(c) })
  assert.deepStrictEqual(r.order, ['sibling']); assert.strictEqual(r.excluded[0].id, 'private-chest')
  // and the estimate object carries no field a caller could mistake for permission
  assert.ok(!('allowed' in e) && !('permission' in e) && e.advisory === true)
})

test('learning off: the order is the caller\'s, nothing is scored, the gate still applies', () => {
  const m = learned()
  const r = SL.rules.recommend([poor, good, { ...good, id: 'x', flags: { forbidden: true } }], { estimate: (c) => m.estimate(c), enabled: false })
  assert.strictEqual(r.advice, 'learning-off'); assert.deepStrictEqual(r.order, ['depleted-mine', 'level-mine']); assert.strictEqual(r.excluded[0].id, 'x')
})

test('a broken estimator cannot rank a candidate or crash the caller', () => {
  const result = require('../brain/skilllearn/rules').recommend([{ id: 'broken', skill: 'goto' }], { estimate() { throw Error('offline') } })
  assert.deepStrictEqual(result.order, [])
  assert.deepStrictEqual(result.excluded[0].reasons, ['estimate-failed'])
})
