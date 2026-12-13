'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { capture } = require('../tools/offline/lib/client-lag')
const { analyze } = require('../tools/offline/lib/client-loss')

const read = file => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8')
const join = read('join.js')
const loader = join.slice(join.lastIndexOf("bot.once('spawn'"), join.lastIndexOf("bot.on('kicked'"))
const brain = read('brain/index.js')
const start = brain.slice(brain.lastIndexOf('  function start()'), brain.lastIndexOf('  function stop()'))

// Execute the actual spawn callback and synchronous start body with inert
// dependencies. Advance both clocks instead of blocking the host for 23 s.
function simulate(t, { fail, offline = true, writeError = false } = {}) {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'startup-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const order = [], messages = []
  const t0 = Date.UTC(2026, 11, 12)
  let now = t0, timer, spawn
  const error = new Error('private failure')
  function work(phase, ms) {
    order.push(phase)
    now += ms
    if (fail === phase) throw error
  }
  const proc = { env: { HANDS: 'off' }, pid: 42, cwd: () => dir, hrtime: { bigint: () => BigInt(now) * 1000000n } }
  if (offline) vm.runInNewContext(read('tools/bench/offline-preload.js'), {
    process: proc, Date: class extends Date { constructor() { super(now) } },
    require: name => name === 'module' ? {} : { appendFileSync(file, data) {
      if (writeError) throw new Error('disk unavailable')
      fs.appendFileSync(path.join(dir, file), data)
    } }
  })
  const scheduler = { start: () => work('start', 500), status: () => ({ routines: [] }), on() { order.push('hook') } }
  const ctx = {
    process: proc, console: { log: (...args) => messages.push(args) },
    bot: { once(event, fn) { assert.equal(event, 'spawn'); spawn = fn } },
    setTimeout(fn, ms) { timer = { fn, ms }; return {} },
    require(name) {
      if (name === 'path') return path
      assert.equal(name, './brain')
      work('require', 2000)
      return (deps, startup) => {
        work('setup', 1000)
        vm.runInNewContext(start + '\nstart()', {
          startup, process: proc, scheduler, setTimeout: () => ({}), announceWhatsNew() {}, requeueFocused() {},
          safehand: { start() {} }, loadModules: () => work('register', 23000),
          handles: [{ start: () => work('module', 0) }], checkRequires() {}, log() {}
        })
        return { scheduler }
      }
    }
  }
  for (const key of 'BRAIN say goals tryGoto stopNav navigateRaw handleCommand farm excavation bedRoutine indexChests inspectStations craftToolSet runNavTest runDoorTest usePortal routines narrateSchedulerLog'.split(' ')) ctx[key] = null
  vm.runInNewContext(loader, ctx)
  spawn()
  assert.equal(timer.ms, 4000)
  assert.deepEqual(order, [])
  now += timer.ms
  timer.fn()
  if (fail) {
    assert.equal(ctx.BRAIN, null)
    assert.deepEqual(messages, [['BRAIN_LOAD_ERROR', error.stack]])
  } else {
    assert.equal(ctx.BRAIN.scheduler, scheduler)
    assert.deepEqual(order, ['require', 'setup', 'register', 'module', 'start', 'hook'])
  }
  return { lag: capture(dir), t0 }
}

test('delayed registration spans disconnect, excluding another life of the same player', t => {
  const { lag, t0 } = simulate(t)
  assert.deepEqual(lag.rows.map(r => [r.phase, r.ms, r.status]), [
    ['require', 2000, 'ok'], ['setup', 1000, 'ok'], ['register', 23000, 'ok'], ['start', 500, 'ok']
  ])
  assert.equal(lag.truncated, false)
  lag.rows.push({ ...lag.rows[2], pid: 41 })
  const players = [{ id: 'a', username: 'A', lag, lives: [{ pid: 41, start: t0 - 5000 }, { pid: 42, start: t0 }] }]
  const server = [{ k: 'timeout', who: 'A', at: t0 + 25000 }]
  const { rows } = analyze({ players, server, t0, seconds: 60, samples: [] })
  assert.deepEqual(rows[0].clientLag.rows, [{ at: t0 + 30000, kind: 'startup', pid: 42, phase: 'register', ms: 23000, status: 'ok' }])
})

test('startup throws reach the original catch and retain only completed or failed phases', t => {
  const phases = ['require', 'setup', 'register', 'start']
  for (const fail of phases) {
    const { lag } = simulate(t, { fail })
    assert.deepEqual(lag.rows.map(r => r.phase), phases.slice(0, phases.indexOf(fail) + 1))
    assert.equal(lag.rows.at(-1).status, 'failed')
    assert.ok(!JSON.stringify(lag).includes('private'))
  }
})

test('absent preload and failed writes leave success and failure intact', t => {
  for (const options of [{ offline: false }, { writeError: true }]) {
    assert.equal(simulate(t, options).lag, null)
    assert.equal(simulate(t, { ...options, fail: 'require' }).lag, null)
  }
})
