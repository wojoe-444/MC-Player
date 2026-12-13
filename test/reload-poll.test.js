const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { mockBot } = require('./mock-bot')
const attach = require('../brain')

function rig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-reload-'))
  const file = path.join(dir, 'reload.txt'), out = path.join(dir, 'reload-out.txt')
  const fixture = path.join(dir, 'fixture.js')
  fs.writeFileSync(fixture, 'module.exports = () => ({})')
  const pending = [], timers = new Set()
  const originalInterval = global.setInterval, originalClear = global.clearInterval
  t.mock.method(global, 'setInterval', (fn, ms, ...args) => {
    if (fn.name !== 'pollReload') return originalInterval(fn, ms, ...args)
    assert.equal(ms, 2000)
    timers.add(fn)
    return fn
  })
  t.mock.method(global, 'clearInterval', timer => {
    if (!timers.delete(timer)) originalClear(timer)
  })
  const stat = fs.stat
  t.mock.method(fs, 'stat', (p, ...args) => {
    if (p !== file) return stat(p, ...args)
    pending.push(args[0])
  })
  const brains = []
  t.after(() => {
    for (const b of brains) b.stop()
    delete require.cache[fixture]
    fs.rmSync(dir, { recursive: true, force: true })
  })
  function start() {
    const bot = mockBot()
    const brain = attach({ bot, dir, stateDir: dir, routines: {}, jobs: {}, farm: {}, excavation: {},
      moduleEntries: ['fixtureB', 'fixtureA'].map(name => ({ name, path: fixture })) })
    brains.push(brain)
    return brain
  }
  const tick = () => { for (const fn of timers) fn() }
  const finish = (size = 1, err = null) => pending.shift()(err, { size })
  return { file, out, pending, timers, start, tick, finish }
}

test('idle ticks coalesce behind one check and never synchronously read missing or empty files', t => {
  const { start, file, tick, finish, pending } = rig(t)
  start()
  const reads = t.mock.method(fs, 'readFileSync')
  for (let i = 0; i < 20; i++) tick()
  assert.equal(pending.length, 1)
  finish(0, Object.assign(new Error(), { code: 'ENOENT' }))
  assert.equal(pending.length, 1)
  finish(0)
  assert.equal(pending.length, 0)
  assert.equal(reads.mock.calls.some(c => c.arguments[0] === file), false)
  tick()
  finish(0, new Error('EIO'))
  tick()
  finish(0)
})

test('positive check reads latest replacement, preserves order and ignores deletion', t => {
  const { start, file, out, tick, finish } = rig(t)
  start()
  fs.writeFileSync(file, 'oldFixture')
  tick()
  fs.unlinkSync(file)
  finish()
  assert.equal(fs.existsSync(out), false)
  fs.writeFileSync(file, 'oldFixture')
  tick()
  fs.writeFileSync(file, 'fixtureA, fixtureB fixtureC')
  finish()
  assert.equal(fs.readFileSync(file, 'utf8'), '')
  const receipt = fs.readFileSync(out, 'utf8')
  assert.match(receipt, /^\d{4}-.*Z\nfixtureA: no such module\nfixtureB: no such module\nfixtureC: no such module\n$/)
  tick()
  finish()
  assert.equal(fs.readFileSync(out, 'utf8'), receipt)
})

test('failed claim retries without dispatch and all uses loaded handle order', t => {
  const { start, file, out, tick, finish } = rig(t)
  start()
  fs.writeFileSync(file, 'all')
  const write = fs.writeFileSync
  const spy = t.mock.method(fs, 'writeFileSync', (p, ...args) => {
    if (p === file) throw new Error('busy')
    return write(p, ...args)
  })
  tick()
  finish()
  assert.equal(fs.existsSync(out), false)
  spy.mock.restore()
  tick()
  finish()
  assert.match(fs.readFileSync(out, 'utf8'), /Z\nfixtureB: no such module\nfixtureA: no such module\n$/)
})

test('stop cancels the timer and delayed completion cannot consume the command after restart', t => {
  const { start, file, out, tick, finish, timers } = rig(t)
  const brain = start()
  tick()
  brain.stop()
  assert.equal(timers.size, 0)
  start()
  fs.writeFileSync(file, 'fixtureA')
  tick()
  finish()
  assert.equal(fs.existsSync(out), false)
  assert.equal(fs.readFileSync(file, 'utf8'), 'fixtureA')
  finish()
  assert.match(fs.readFileSync(out, 'utf8'), /fixtureA: no such module/)
})

test('a failed receipt does not replay a claimed command on a queued tick', t => {
  const { start, file, out, tick, finish } = rig(t)
  start()
  fs.writeFileSync(file, 'fixtureA')
  const write = fs.writeFileSync
  let attempts = 0
  t.mock.method(fs, 'writeFileSync', (p, ...args) => {
    if (p === out) { attempts++; throw new Error('receipt unavailable') }
    return write(p, ...args)
  })
  tick()
  tick()
  finish()
  finish()
  assert.equal(attempts, 1)
  assert.equal(fs.readFileSync(file, 'utf8'), '')
})
