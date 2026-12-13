'use strict'
// Synthetic only. Hold the actual temporary file open across lifecycle boundaries.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), path = require('path')
const { setTimeout: delay } = require('timers/promises')
const W = require('../brain/memory/world')
const { tmp, clock } = require('./worldmem.helpers')

async function until(check) {
  const end = performance.now() + 3000
  while (!check()) {
    assert.ok(performance.now() < end, 'timed out waiting for save')
    await delay(5)
  }
}

function fixture(t) {
  const dir = tmp(), c = clock()
  const open = () => W.open({ dir, world: { id: 'fixture-world' }, player: 'fixture-player', now: c.now, saveDelayMs: 5 })
  const mem = open(), { file, status } = mem.store
  const disk = () => fs.readFileSync(file, 'utf8')
  const clean = () => !fs.readdirSync(path.dirname(file)).some(name => name.endsWith('.tmp'))
  t.after(() => { mem.dispose(); fs.rmSync(dir, { recursive: true, force: true }) })
  return { mem, c, file, status, open, disk, clean }
}

function holdFirstWrite(t) {
  const write = fs.promises.writeFile
  let release
  const gate = new Promise(resolve => { release = resolve })
  t.after(release)
  const calls = []
  t.mock.method(fs.promises, 'writeFile', async (file, json) => {
    await write(file, json)
    calls.push(file)
    if (calls.length === 1) await gate
  })
  return { calls, release }
}

test('slow routine write leaves the event loop responsive and preserves the full snapshot', async t => {
  const { mem, status, disk } = fixture(t)
  for (let i = 0; i < 20000; i++) mem.data.cells['overworld|' + i + '|64|0'] = { k: 'iron_ore', t: 100, n: 2, c: 'ore', r: 'iron', s: 'sight', st: 'p', cf: 1 }
  const sync = fs.writeFileSync, write = fs.promises.writeFile
  t.mock.method(fs, 'writeFileSync', (...args) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150)
    return sync(...args)
  })
  t.mock.method(fs.promises, 'writeFile', async (...args) => { await delay(150); return write(...args) })
  let last = performance.now(), max = 0, beats = 0
  mem.store.touch()
  await until(() => {
    const now = performance.now()
    max = Math.max(max, now - last); last = now; beats++
    return status.lastSavedAt
  })
  assert.equal(disk(), JSON.stringify(mem.data))
  t.diagnostic('5 ms heartbeat, 150 ms synthetic write delay, ' + beats + ' samples, max gap ' + max.toFixed(1) + ' ms')
  assert.ok(beats >= 5)
  assert.equal(fs.writeFileSync.mock.callCount(), 0)
})

test('new observations are immediately visible and supersede a held snapshot with one follow-up', async t => {
  const { mem, file, c, status, disk, open, clean } = fixture(t)
  const { calls, release } = holdFirstWrite(t)
  const see = x => mem.observeBlock({ pos: { x, y: 65, z: 0 }, name: 'iron_ore', via: 'sight', eye: { x: 0, y: 65, z: 0 } })
  see(1)
  await until(() => calls.length === 1)
  c.adv(100)
  see(2); see(3)
  assert.equal(mem.recall({ resource: 'iron' }).sites[0].cells, 3)
  await delay(30)
  assert.equal(calls.length, 1)
  assert.equal(fs.existsSync(file), false)
  const rename = t.mock.method(fs, 'renameSync')
  release()
  await until(() => status.lastSavedAt && clean())
  assert.equal(rename.mock.callCount(), 1)
  assert.equal(calls.length, 2)
  assert.equal(disk(), JSON.stringify(mem.data))
  assert.deepEqual(open().recall({ resource: 'iron' }), mem.recall({ resource: 'iron' }))
})

for (const action of ['save', 'dispose']) {
  test(action + ' synchronously persists the latest data and fences late completion across reload', async t => {
    const { mem, c, disk, open, clean } = fixture(t)
    const { calls, release } = holdFirstWrite(t)
    mem.breadcrumb('overworld', { x: 1, y: 64, z: 0 })
    await until(() => calls.length === 1)
    c.adv(50)
    if (action === 'save') mem.breadcrumb('overworld', { x: 2, y: 64, z: 0 })
    assert.equal(mem[action](), action === 'save' ? true : undefined)
    assert.equal(disk(), JSON.stringify(mem.data))
    const next = open()
    next.breadcrumb('overworld', { x: 16, y: 64, z: 0 })
    next.dispose()
    release()
    await until(clean)
    assert.equal(disk(), JSON.stringify(next.data))
  })
}

test('failed staging keeps the previous file intact and dispose retries without another touch', async t => {
  const { mem, status, c, disk, clean } = fixture(t)
  assert.equal(mem.save(), true)
  const before = disk(), saved = status.lastSavedAt
  c.adv(100)
  t.mock.method(fs.promises, 'writeFile', async () => { throw new Error('synthetic failure') })
  mem.breadcrumb('overworld', { x: 1, y: 64, z: 0 })
  await until(() => status.saveErrors === 1 && clean())
  assert.equal(disk(), before)
  assert.equal(status.lastSavedAt, saved)
  mem.dispose()
  assert.equal(disk(), JSON.stringify(mem.data))
})

test('sustained changes cannot starve checkpoints or publish either superseded snapshot', async t => {
  const { mem, status, disk, clean } = fixture(t)
  const write = fs.promises.writeFile
  const step = () => mem.breadcrumb('overworld', { x: 1, y: 64, z: 0 })
  const rename = t.mock.method(fs, 'renameSync')
  const staged = t.mock.method(fs.promises, 'writeFile', async (...args) => {
    await write(...args)
    step()
  })
  step()
  await until(() => status.lastSavedAt && clean())
  assert.equal(staged.mock.callCount(), 2)
  assert.equal(rename.mock.callCount(), 1)
  assert.equal(Object.values(mem.data.trail)[0].n, 3)
  assert.equal(disk(), JSON.stringify(mem.data))
})

test('a second handle can publish while the first write is held, without a late overwrite', async t => {
  const { mem, open, disk, clean } = fixture(t)
  const { calls, release } = holdFirstWrite(t)
  mem.breadcrumb('overworld', { x: 1, y: 64, z: 0 })
  await until(() => calls.length === 1)
  const next = open()
  next.breadcrumb('overworld', { x: 20, y: 64, z: 0 })
  await until(() => next.store.status.lastSavedAt)
  assert.notEqual(calls[0], calls[1])
  release()
  await until(clean)
  mem.dispose()
  assert.equal(disk(), JSON.stringify(next.data))
})

test('opening a future version prevents an outstanding write from replacing it', async t => {
  const { mem, open, file, disk, clean } = fixture(t)
  const { calls, release } = holdFirstWrite(t)
  mem.breadcrumb('overworld', { x: 1, y: 64, z: 0 })
  await until(() => calls.length === 1)
  const future = JSON.stringify({ ...mem.data, v: 99, marker: 'future' })
  fs.writeFileSync(file, future)
  const ro = open()
  assert.equal(ro.save(), false)
  release()
  await until(clean)
  mem.dispose()
  assert.equal(disk(), future)
})

test('a failed explicit save retries on touch, and a later writer supersedes an outstanding retry', async t => {
  const { mem, status, open, disk } = fixture(t)
  const fail = () => { throw new Error('synthetic sync failure') }
  t.mock.method(fs, 'writeFileSync', fail, { times: 2 })
  assert.equal(mem.save(), false)
  assert.equal(status.saveErrors, 1)
  mem.breadcrumb('overworld', { x: 1, y: 64, z: 0 })
  await until(() => status.lastSavedAt)
  assert.equal(disk(), JSON.stringify(mem.data))
  assert.equal(mem.save(), false)
  const next = open()
  next.breadcrumb('overworld', { x: 16, y: 64, z: 0 })
  next.dispose()
  mem.dispose()
  assert.equal(disk(), JSON.stringify(next.data))
})
