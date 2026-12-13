const test = require('node:test')
const assert = require('node:assert/strict')
const { compileFunction } = require('node:vm')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { setTimeout: delay } = require('node:timers/promises')

// Exercise the real exporter without loading Mineflayer or touching bot state.
function load(name, imports, timers) {
  const file = require.resolve('../brain/' + name)
  const mod = {}
  const local = id => id.endsWith('mineflayer-statemachine') ? { NestedStateMachine: class {} }
    : imports[id] || require(id)
  compileFunction(fs.readFileSync(file, 'utf8'), ['module', '__dirname', 'require', ...Object.keys(timers)])(
    mod, path.dirname(file), local, ...Object.values(timers))
  return mod.exports
}

async function until(done) {
  for (let i = 0; i < 400; i++) {
    if (done()) return
    await delay(5)
  }
  assert.fail('export timed out')
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'behavior-view-'))
  const file = path.join(dir, 'behavior-tree.json')
  const published = []
  const io = { ...fs.promises, async rename(tmp, dest) {
    assert.equal(path.dirname(tmp), dir)
    await fs.promises.rename(tmp, dest)
    published.push(JSON.parse(fs.readFileSync(dest, 'utf8')))
  } }
  const beats = new Set()
  const { attachBehaviorView } = load('behavior-view', { fs: { promises: io } }, {
    setInterval(fn, ms) { assert.equal(ms, 5000); beats.add(fn); return fn },
    clearInterval(fn) { beats.delete(fn) }
  })
  const views = []
  t.after(() => {
    views.forEach(v => v.stop())
    fs.rmSync(dir, { recursive: true, force: true })
  })
  function attach(machine) {
    const bsm = new EventEmitter()
    const states = ['A', 'B'].map(stateName => ({ stateName }))
    const root = bsm.rootStateMachine = { states, transitions: [], enter: states[0], activeState: states[0] }
    const view = attachBehaviorView(bsm, file, { machine })
    views.push(view)
    return { ...view, bsm, change(i) { root.activeState = states[i]; bsm.emit('stateChanged') } }
  }
  return { attach, beats, io, published, files: () => fs.readdirSync(dir) }
}

test('slow write allows loop progress, bounds backlog and keeps the last 40 transitions', async t => {
  const { attach, beats, io, published, files } = fixture(t)
  const gate = Promise.withResolvers()
  let calls = 0
  io.writeFile = async (...args) => {
    calls++
    await gate.promise
    await fs.promises.writeFile(...args)
  }
  const view = attach('one')
  await until(() => calls === 1)
  for (let i = 1; i <= 101; i++) view.change(i % 2)
  await delay(25)
  assert.equal(calls, 1)
  assert.deepEqual(files(), [])
  gate.resolve()
  await until(() => published.length === 2)
  assert.equal(published[0].history.length, 1)
  assert.deepEqual(published[1].active, ['B'])
  assert.equal(published[1].history.length, 40)
  assert.equal(published[1].history.at(-1).from, 'A')
  for (const beat of beats) beat()
  await until(() => published.length === 3)
  assert.deepEqual(published[2].history, published[1].history)
  assert.ok(Date.parse(published[2].updatedAt) > Date.parse(published[0].updatedAt))
  assert.equal(calls, 3)
})

test('stop drops staged and queued snapshots and detaches the observer', async t => {
  const { attach, io, published, beats, files } = fixture(t)
  const gate = Promise.withResolvers()
  io.writeFile = async (...args) => { await fs.promises.writeFile(...args); await gate.promise }
  const old = attach('old')
  await until(() => files().length)
  old.change(1)
  old.stop()
  old.write(true)
  assert.equal(old.bsm.listenerCount('stateChanged'), 0)
  assert.equal(beats.size, 0)
  attach('new')
  gate.resolve()
  await until(() => published.length)
  assert.deepEqual(published.map(p => p.machine), ['new'])
  assert.deepEqual(files(), ['behavior-tree.json'])
})

test('replacement waits behind an already submitted rename', async t => {
  const { attach, io, published } = fixture(t)
  const gate = Promise.withResolvers()
  const rename = io.rename
  let calls = 0
  io.rename = async (...args) => { if (++calls === 1) await gate.promise; await rename(...args) }
  const old = attach('old')
  await until(() => calls === 1)
  old.stop()
  attach('new')
  await delay(20)
  assert.equal(calls, 1)
  gate.resolve()
  await until(() => published.length === 2)
  assert.deepEqual(published.map(p => p.machine), ['old', 'new'])
})

test('failed partial write and rename clean up and preserve last good status until recovery', async t => {
  const { attach, io, published, files } = fixture(t)
  const view = attach('one')
  await until(() => published.length)
  let removed = 0
  io.unlink = async tmp => { await fs.promises.unlink(tmp); removed++ }
  for (const op of ['writeFile', 'rename']) {
    const original = io[op]
    io[op] = async tmp => {
      if (op === 'writeFile') await fs.promises.writeFile(tmp, '{')
      throw new Error('injected')
    }
    const count = removed
    view.change(1)
    await until(() => removed > count)
    assert.deepEqual(files(), ['behavior-tree.json'])
    assert.equal(published.length, 1)
    io[op] = original
  }
  view.write(false)
  await until(() => published.length === 2)
  assert.deepEqual(published[1].active, ['B'])
})

test('reload before initial build cancels both startup and rebuild timers', () => {
  const timers = new Set()
  function schedule(fn) { timers.add(fn); return fn }
  function cancel(fn) { timers.delete(fn) }
  const register = load('behavior/index', { '../behavior-view': {}, './meta.json': {} },
    { setTimeout: schedule, setInterval: schedule, clearTimeout: cancel, clearInterval: cancel })
  const handle = register({})
  handle.start()
  assert.equal(timers.size, 2)
  handle.stop()
  assert.equal(timers.size, 0)
})
