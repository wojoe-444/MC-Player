'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { trial } = require('./negotiate.panes.fixture')

// Independent predictions, in glass blocks. No engine imports or policy calls.
// Base supplier holds 12, budgets six for panes and two for repairs.
const base = { glass: 12, batches: 1, reserve: 2 }
const short = { glass: 2, batches: 1, reserve: 2 }
const matched = [
  [base, 4],
  [{ ...base, glass: 10 }, 2],
  [{ ...base, reserve: 5 }, 1],
  [{ ...base, owed: 4 }, 0],
  [{ ...base, batches: 2 }, 0],
]

function judge(run, profiles, buyer, need, units) {
  const seller = buyer === 'ozo' ? 'smeo' : 'ozo'
  const [request] = run.asked.records
  assert.equal(run.asked.records.length, 1)
  assert.deepEqual([request.kind, request.owner, request.item, request.wants], ['request', buyer, 'glass', need])
  assert.deepEqual(request.body, { v: 1, min: 1 })
  const replies = run.agreed.records.filter(r => r.body.re === request.id)
  assert.equal(replies.length, 1)
  const [reply] = replies
  assert.deepEqual([reply.owner, reply.body.to, reply.item], [seller, buyer, 'glass'])
  assert.equal(reply.quantity || 0, units, 'wrong supply under matched request')
  const final = run.after.records
  assert.equal(final.filter(r => r.kind === 'request').length, 1)
  assert.equal(run.transfers, units ? 1 : 0)
  assert.equal(run.bags[seller].glass, profiles[seller].glass - units)
  assert.equal(run.bags[buyer].glass, profiles[buyer].glass + units)
  if (!units) {
    assert.deepEqual([reply.kind, reply.topic, reply.body.why], ['fact', 'trade.no', 'unavailable'])
    assert.equal(final.length, 2)
    return
  }
  assert.equal(reply.kind, 'offer')
  assert.equal(reply.body.partial, units < need)
  assert.deepEqual(reply.holders.map(h => [h.owner, h.units]), [[buyer, units]])
  assert.equal(final.find(r => r.id === reply.id).consumed, units)
  for (const [topic, by] of [['trade.gave', seller], ['trade.got', buyer]]) {
    const facts = final.filter(r => r.topic === topic)
    assert.deepEqual(facts.map(r => [r.owner, r.body.hold, r.body.units]), [[by, reply.holders[0].id, units]])
  }
}

test('same public request, different private stock, reserve, prior obligation or competing pane project', async () => {
  let fixed
  for (const [ozo, units] of matched) {
    const profiles = { ozo, smeo: short }
    const run = await trial(profiles)
    fixed ||= run
    assert.deepEqual(run.before, fixed.before)
    assert.deepEqual(run.asked, fixed.asked)
    judge(run, profiles, 'smeo', 4, units)
    // Replay the entire successful transcript, including receipts. It cannot
    // explain even the same-inventory pairs with a different private budget.
    if (units !== 4) assert.throws(() => judge(fixed, profiles, 'smeo', 4, units), /wrong supply/)
  }
})

test('private shortage selects the requester and quantity from an identical empty board', async () => {
  const forward = { ozo: base, smeo: short }
  const reverse = { ozo: short, smeo: base }
  const smaller = { ozo: { ...short, glass: 5 }, smeo: base }
  const first = await trial(forward)
  judge(first, forward, 'smeo', 4, 4)
  for (const [profiles, need] of [[reverse, 4], [smaller, 1]]) {
    const run = await trial(profiles)
    assert.deepEqual(run.before, first.before)
    judge(run, profiles, 'ozo', need, need)
  }
  for (const ozo of [base, { ...short, batches: undefined }]) {
    const run = await trial({ ozo, smeo: base })
    assert.deepEqual(run.before, first.before)
    assert.deepEqual(run.after.records, [])
    assert.equal(run.transfers, 0)
  }
})
