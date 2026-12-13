'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { relaunches } = require('../tools/offline/lib/relaunches')

const start = 'SUPERVISOR started join.js pid 123 at 2026-12-12T23:29:24.271Z\r\n'
const exit = 'SUPERVISOR join.js exited (code 1) after 434s; restarting in 3s\n'
const events = (...names) => names.map(event => ({ event }))

test('settlement shape counts each actual relaunch once across the full segment', () => {
  const old = start + '前\n'
  const first = start + (exit + start).repeat(5) + 'x'.repeat(210000) + '\n'
  const second = start + (exit + start).repeat(6)
  const ozo = relaunches(Buffer.from(old + first + second), [Buffer.byteLength(old), Buffer.byteLength(old + first)],
    events('start', 'restart-requested', 'stop'), 1)
  assert.deepEqual(ozo, { childStarts: 13, childExits: 11, automaticChildRestarts: 11,
    supervisorRestarts: 0, plannedRestarts: 1, otherRequestedRestarts: 0, unrequestedRestarts: 11 })
  const smeo = relaunches(Buffer.from(start + (exit + start).repeat(9)), [0], events('start', 'stop'), 0)
  assert.equal(smeo.unrequestedRestarts, 9)
  assert.equal(smeo.plannedRestarts, 0)
})

test('pending backoffs, manual requests and exhausted retry budgets are distinct', () => {
  const part = start + exit
  const r = relaunches(Buffer.from(part.repeat(3)), [0, part.length, 2 * part.length],
    events('start', 'exit', 'restart', 'restart-requested', 'gave-up', 'stop'), 0)
  assert.deepEqual(r, { childStarts: 3, childExits: 3, automaticChildRestarts: 0,
    supervisorRestarts: 1, plannedRestarts: 0, otherRequestedRestarts: 1, unrequestedRestarts: 1 })
})

test('absent, malformed or inconsistent evidence cannot establish zero', () => {
  for (const [log, offsets] of [[null, [0]], ['', [0]], [start, [null]], [start, []], [exit, [0]],
    [start + start, [0]], [start + 'SUPERVISOR started join', [0]], [start + exit + exit, [0]]]) {
    const r = relaunches(log === null ? null : Buffer.from(log), offsets, events('start'), 0)
    assert.equal(r.automaticChildRestarts, null)
    assert.equal(r.unrequestedRestarts, null)
  }
  const r = relaunches(Buffer.from(start), [0, start.length], events('start', 'restart'), 0)
  assert.equal(r.supervisorRestarts, 1)
  assert.equal(r.childStarts, null)
})
