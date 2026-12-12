// brain/autopilot/commit.js, the parts added for missions (issue #444): the displacement ledger and the saved commitment. The A,B,A,B rule itself stays in autopilot.commit.test.js.
const test = require('node:test')
const assert = require('node:assert')
const { createCommit, createLedger } = require('../brain/autopilot/commit')

const rig = (opts = {}) => { let t = 1e9; const l = createLedger({ now: () => t, ...opts }); return { l, at: (ms) => { t = 1e9 + ms } } }

test('ledger: one turn per step per window, a few an hour in all; a refused step names the rule', () => {
  const { l, at } = rig()
  assert.deepStrictEqual(l.consider('storage'), { ok: true, rule: null }); l.record('storage')
  assert.deepStrictEqual(l.consider('storage'), { ok: false, rule: 'step-window' })
  assert.strictEqual(l.consider('light-home').ok, true); l.record('light-home')
  at(10 * 60000); assert.strictEqual(l.consider('storage').ok, false, 'ten minutes later it is still inside its window')
  l.record('tidy'); l.record('grove')
  assert.deepStrictEqual(l.consider('stash'), { ok: false, rule: 'hourly-cap' }, 'four turns this hour, whatever the step')
  at(21 * 60000); assert.strictEqual(l.consider('storage').ok, false, 'the hourly cap still holds at 21 minutes')
  at(61 * 60000); assert.strictEqual(l.consider('storage').ok, true, 'an hour on, everything is forgotten')
  assert.ok(l.stats.refused >= 4 && l.stats.allowed === 4)
})

test('ledger: it can be saved and restored, and a restore never trusts what it is given', () => {
  const { l, at } = rig()
  l.record('storage'); at(5 * 60000); l.record('light-home')
  const snap = JSON.parse(JSON.stringify(l.snapshot()))
  const r = rig(); r.at(6 * 60000)
  assert.strictEqual(r.l.restore(snap), 2); assert.strictEqual(r.l.consider('storage').ok, false); assert.strictEqual(r.l.consider('light-home').ok, false)
  const old = rig(); old.at(2 * 3600000); assert.strictEqual(old.l.restore(snap), 0, 'turns older than an hour are dropped')
  const junk = rig()
  for (const bad of [null, undefined, 5, 'x', {}, { turns: 'no' }, { turns: [null, 5, { id: 1, t: 2 }, { id: 'x', t: 'later' }, { id: 'future', t: 9e12 }] }]) assert.strictEqual(junk.l.restore(bad), 0)
  assert.strictEqual(junk.l.consider('anything').ok, true)
})

test('commitment: snapshot and restore keep a live A,B,A,B commitment across a restart, and refuse an expired, odd or absurdly long one', () => {
  let t = 0
  const mk = () => createCommit({ now: () => t, urgent: new Set(['eat']), holdMs: 600000 })
  const a = mk()
  for (const [s, id] of [[0, 'a'], [1, 'b'], [2, 'a'], [3, 'b']]) { t = s * 1000; a.note(id) }
  const snap = JSON.parse(JSON.stringify(a.snapshot())); assert.deepStrictEqual([snap.id, snap.over], ['b', 'a'])
  t = 60000
  const b = mk(); assert.strictEqual(b.restore(snap), true); assert.strictEqual(b.skips('a', () => true), true)
  t = 10 * 60000 + 9000; assert.strictEqual(mk().restore(snap), false, 'expired')
  t = 60000
  for (const bad of [null, {}, { id: 'b', over: 'a' }, { id: 5, over: 'a', until: t + 1, since: 0 }, { id: 'b', over: 'a', until: t + 9e9, since: 0 }]) assert.strictEqual(mk().restore(bad), false)
  assert.strictEqual(mk().snapshot(), null, 'nothing to save without a commitment')
})
