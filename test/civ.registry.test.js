// CIV-01 (issue #728): the capability registry and its doctrine rules. Pure: reads docs/civ/capabilities.json only.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const R = require('../tools/civ/registry')

const reg = R.load()
const one = (cap, extra = {}) => ({ handoff: ['h'], nonGoals: ['n'], capabilities: [{ id: 'a', title: 'A', remaining: ['x'], ...cap }], ...extra })
const ev = (o) => ({ ref: 'r', at: '2026-12-13', result: 'pass', ...o })
const fails = (r, re) => { const v = R.validate(r); assert.equal(v.ok, false); assert.ok(v.problems.some(p => re.test(p)), v.problems.join('; ')) }

test('the committed registry validates, has a handoff and non-goals, and claims nothing its evidence does not support', () => {
  assert.deepEqual(R.validate(reg), { ok: true, problems: [] })
  for (const s of R.report(reg).statuses) assert.equal(s.status, s.supported, `${s.id} recorded ${s.status}, evidence supports ${s.supported}`)
  assert.ok(!reg.capabilities.some(c => c.status === 'certified' || c.status === 'demonstrated'), 'this foundation certifies and demonstrates nothing')
  for (const n of [728, 729]) assert.ok(reg.capabilities.some(c => c.issue === n && c.status === 'provisional'))
})

test('missing evidence certifies nothing: demonstrated and certified need played runs; unit and simulation stop at provisional', () => {
  fails(one({ status: 'demonstrated' }), /without a passing played run/)
  fails(one({ status: 'demonstrated', evidence: [ev({ kind: 'unit' }), ev({ kind: 'simulation' })] }), /without a passing played run/)
  fails(one({ status: 'demonstrated', evidence: [ev({ kind: 'offline-server', result: 'fail' })] }), /without a passing played run/)
  assert.equal(R.validate(one({ status: 'demonstrated', evidence: [ev({ kind: 'offline-server' })] })).ok, true)
  fails(one({ status: 'certified', remaining: [] }), /certified without/)
  fails(one({ status: 'certified', remaining: [], evidence: [ev({ kind: 'simulation', supplied: false, observedStock: true, bounded: { runs: 3, minutes: 30 } })] }), /certified without/)
  assert.equal(R.supported({ evidence: [ev({ kind: 'unit' })] }), 'provisional')
  assert.equal(R.supported({}), 'planned')
})

test('supplied inputs never certify; certification needs a bounded run on observed stock and nothing remaining', () => {
  const good = ev({ kind: 'live', supplied: false, observedStock: true, bounded: { runs: 2, minutes: 40 } })
  assert.equal(R.validate(one({ status: 'certified', remaining: [], evidence: [good] })).ok, true)
  fails(one({ status: 'certified', remaining: [], evidence: [{ ...good, supplied: true }] }), /certified without/)
  fails(one({ status: 'certified', remaining: [], evidence: [{ ...good, observedStock: undefined }] }), /certified without/)
  fails(one({ status: 'certified', remaining: [], evidence: [{ ...good, bounded: undefined }] }), /certified without/)
  fails(one({ status: 'certified', remaining: ['still to do'], evidence: [good] }), /still listed/)
  assert.equal(R.supported({ evidence: [{ ...good, supplied: true }] }), 'demonstrated')
})

test('a capability never records stock or inventory (real play reads the chests), and every link resolves', () => {
  for (const k of R.FORBIDDEN) fails(one({ status: 'provisional', [k]: 64 }), /never holds stock/)
  fails(one({ status: 'provisional', unlocks: ['ghost'] }), /unknown capability "ghost"/)
  fails(one({ status: 'regressed', evidence: [ev({ kind: 'live' })] }), /without a failing run/)
  assert.equal(R.supported({ evidence: [ev({ kind: 'live' }), ev({ kind: 'live', result: 'fail' })] }), 'regressed')
  fails(one({ status: 'provisional', remaining: [] }), /nothing remaining/)
  fails({ capabilities: [] }, /no handoff/)
})

test('the report keeps assumptions, executable evidence and remaining certification in three separate lists', () => {
  const r = R.report(reg), md = R.markdown(reg)
  assert.ok(r.assumptions.length && r.evidence.length && r.remaining.length)
  assert.ok(r.assumptions.every(a => typeof a.text === 'string') && r.evidence.every(e => R.KINDS.includes(e.kind)))
  const at = (h) => md.indexOf(h)
  assert.ok(at('## Fixture assumptions') > 0 && at('## Executable evidence') > at('## Fixture assumptions') && at('## Remaining before certification') > at('## Executable evidence'))
  const civ02 = r.statuses.find(s => s.id === 'civ-02')
  assert.ok(civ02.unlockedBy.includes('civ-01') && civ02.unlocks.includes('civ-13'))
})
