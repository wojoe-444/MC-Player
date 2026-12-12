'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')
const Store = require('../brain/board/store')

function pair(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'teaching-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const world = 'campaign:teaching:1', board = path.join(root, 'board')
  assert.ok(Store.init({ dir: board, world, writers: ['ozo', 'smeo'] }).ok)
  const agent = writer => (opts = {}) => JSON.parse(execFileSync(process.execPath,
    [path.join(__dirname, 'board.teaching.worker.js'), JSON.stringify({ writer, world, board, dir: path.join(root, writer), ...opts })],
    { windowsHide: true, encoding: 'utf8', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      NODE_PATH: process.env.NODE_PATH, BOT_TEACH_COAL: opts.off ? '0' : '1' } }))
  return { ozo: agent('ozo'), smeo: agent('smeo'), writer: Store.open({ dir: board, world, writer: 'ozo', now: () => 100 }).board }
}
const seen = { seen: 'coal_ore' }
const lead = { dim: 'overworld', block: 'coal_ore', x: 10, y: 65, z: 0 }
function stayed(r) {
  assert.deepEqual(r.walks, [])
  assert.equal(r.permission, false)
  assert.ok(!r.records.some(f => f.owner === 'smeo'))
}

test('independent agents, production scheduler, first-hand confirmation and both restarts', t => {
  const { ozo, smeo } = pair(t)
  stayed(smeo())
  const a = ozo(seen)
  assert.deepEqual(a.records.map(r => r.body), [lead])
  const b = smeo()
  assert.notEqual(b.pid, a.pid)
  assert.deepEqual(b.walks, [{ x: 10, y: 65, z: 0, escalate: false, noLadders: true, before: 0 }])
  assert.deepEqual(b.reads, [8])
  assert.equal(b.cell.s, 'sight')
  assert.equal(b.cell.k, 'coal_ore')
  assert.equal(b.permission, false)
  assert.deepEqual(ozo().records.map(r => r.body), [lead, { lead: 'ozo/coal-sighting', result: 'confirmed' }])
  const again = smeo()
  assert.deepEqual(again.walks, [])
  assert.equal(again.cell.s, 'sight')
  assert.equal(again.records.length, 2)
})

test('stale terrain, busy board, private correction survives restart without another walk', t => {
  const { ozo, smeo } = pair(t)
  ozo(seen)
  const b = smeo({ actual: 'air', busy: true })
  assert.equal(b.records.length, 1)
  assert.equal(b.cell, undefined)
  assert.deepEqual(b.reads, [8])
  const retry = smeo()
  assert.deepEqual(retry.walks, [])
  assert.deepEqual(retry.reads, [])
  assert.deepEqual(retry.records[1].body, { lead: 'ozo/coal-sighting', result: 'corrected' })
  assert.equal(ozo().cell.k, 'coal_ore')
})

test('saved confirmation waits for renewed consent, then reports once without walking', t => {
  const { ozo, smeo } = pair(t)
  ozo(seen)
  const first = smeo({ busy: true })
  assert.equal(first.cell.s, 'sight')
  assert.equal(first.records.length, 1)
  stayed(smeo({ decline: true }))
  const retry = smeo({ fuel: true })
  assert.equal(retry.records[1].body.result, 'confirmed')
  assert.deepEqual(retry.walks, [])
  assert.equal(smeo().records.length, 2)
})

test('no disclosure without opt-in, spare fuel, consent, public ownership and fresh sight', t => {
  const { ozo } = pair(t)
  assert.equal(ozo({ off: true }).enabled, false)
  assert.equal(ozo().records.length, 0)
  for (const x of [{ decline: true }, { fuel: false }, { protected: true }, { radius: 9 },
    { wall: true }, { actual: 'air' }, { owner: 'self' }, { owner: 'other' }]) {
    assert.equal(ozo({ ...seen, ...x }).records.length, 0, JSON.stringify(x))
  }
})

test('declines, no need, survival, free time, jobs, property and expiry win', t => {
  const { ozo, smeo } = pair(t)
  ozo(seen)
  for (const x of [{ decline: true }, { fuel: true }, { paused: true }, { health: 5 }, { tod: 5000 },
    { hold: true }, { protected: true }, { radius: 9 }, { job: true }, { age: 6100 }, { digMode: true }]) {
    const b = smeo(x)
    stayed(b)
    if (x.job) assert.equal(b.running, 'existing')
    assert.deepEqual(b.reads, [])
    assert.equal(b.cell, undefined)
  }
})

test('conflicting board claims and local depletion are never overwritten', t => {
  const { ozo, smeo, writer } = pair(t)
  ozo(seen)
  assert.ok(writer.fact({ lid: 'other', topic: 'teaching.coal', body: { ...lead, x: 12 } }).ok)
  stayed(smeo())
  assert.ok(writer.retract({ id: 'ozo/other' }).ok)
  const b = smeo({ ...seen, depleted: true })
  stayed(b)
  assert.equal(b.cell.st, 'd')
})

test('private places veto both sides independently', t => {
  const a = pair(t)
  assert.equal(a.ozo({ ...seen, private: true }).records.length, 0)
  const b = pair(t)
  b.ozo(seen)
  stayed(b.smeo({ private: true }))
})

test('malformed or retracted leads never dispatch a walk', t => {
  const a = pair(t)
  assert.ok(a.writer.fact({ lid: 'coal-sighting', topic: 'teaching.coal', ttl: 6000,
    body: { ...lead, permission: true } }).ok)
  stayed(a.smeo())
  const b = pair(t)
  b.ozo(seen)
  assert.ok(b.writer.retract({ id: 'ozo/coal-sighting' }).ok)
  stayed(b.smeo())
})

for (const failure of ['unreachable', 'falseArrival', 'wall', 'unloaded', 'dark', 'danger', 'refuseDuring', 'preempt']) {
  test(failure + ' cannot produce knowledge or feedback', t => {
    const { ozo, smeo } = pair(t)
    ozo(seen)
    const b = smeo({ [failure]: true })
    assert.equal(b.walks.length, 1)
    assert.equal(b.cell, undefined)
    assert.equal(b.records.length, 1)
    if (failure === 'preempt') assert.equal(b.running, 'eat')
    if (failure === 'unreachable' || failure === 'wall') stayed(smeo())
  })
}

test('continuous autopilot yields its empty pick once at scheduler IDLE', t => {
  const { ozo, smeo } = pair(t)
  const autonomy = true
  const a = ozo({ ...seen, autonomy })
  assert.deepEqual(a.records.map(r => r.body), [lead], JSON.stringify(a))
  const b = smeo({ autonomy })
  for (const r of [a, b]) {
    assert.equal(r.error, null)
    assert.deepEqual(r.starts, [['autopilot', 45], ['board.teaching', 1], ['autopilot', 45]])
    assert.deepEqual(r.tasks, [['autopilot', 'running']])
    assert.equal(r.step, 'home')
  }
  assert.equal(b.walks.length, 1)
  assert.equal(b.records[1].body.result, 'confirmed')
})

test('a scheduler tick alone cannot dispatch under autopilot, and normal work wins', t => {
  const { ozo, smeo } = pair(t)
  ozo(seen)
  for (const option of ['original', 'off', 'disabled', 'chat', 'queued', 'sleeping', 'gate', 'stale', 'eat', 'whimsy']) {
    const need = ['eat', 'whimsy'].includes(option) ? option : undefined
    const r = smeo({ autonomy: true, [option]: true, need, tod: need === 'whimsy' ? 5000 : 600 })
    stayed(r)
    assert.equal(r.error, null, option)
    assert.equal(r.enabled, option !== 'off')
    assert.equal(r.step, need || 'home', option)
    assert.equal(r.running, 'autopilot', option)
    assert.equal(r.tasks.length, option === 'queued' ? 2 : 1, option)
    assert.equal(r.starts.length, option === 'stale' ? 3 : option === 'gate' ? 2 : 1, option)
  }
})

test('a cancelled or failed check does not requeue a second walk or strand autonomy', t => {
  const { ozo, smeo } = pair(t)
  ozo(seen)
  for (const option of ['chatDuring', 'preempt', 'stop', 'cancel', 'throwWalk']) {
    const r = smeo({ autonomy: true, [option]: true })
    assert.equal(r.walks.length, 1, option)
    assert.equal(r.error, null)
    assert.equal(r.records.length, 1)
    assert.equal(r.cell, undefined)
    assert.ok(!r.tasks.some(([key]) => key === 'board.teaching'), option)
    if (option === 'stop') assert.deepEqual(r.tasks, [['autopilot', 'parked']])
    else if (option === 'cancel') assert.deepEqual(r.tasks, [])
    else assert.equal(r.running, option === 'preempt' ? 'eat' : 'autopilot', option)
  }
  stayed(smeo({ autonomy: true }))
})
