'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { capture, overlap } = require('../tools/offline/lib/client-lag')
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
  return { lag: capture(dir), t0, dir, proc, advance: ms => (now += ms) }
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

test('first sample spans only attach completion to callback, then gameplay uses consecutive callbacks', t => {
  const { proc, advance, dir } = simulate(t)
  const startup = proc._offlineBrainStartup
  const bot = { _ap: { G: { lastStep: 'previous' } } }
  const sandbox = { process: proc, module: {}, require: () => ({}), Date: class extends Date {
    static now() { return advance(0) }
  } }
  let tick
  sandbox.global = { setInterval(fn, ms) { assert.equal(ms, 500); tick = fn } }
  vm.runInNewContext(read('brain/lag/index.js'), sandbox)
  startup('require')
  startup('setup')
  startup('register')
  const handle = sandbox.module.exports({
    bot, scheduler: { status: () => ({ running: { name: 'autopilot' } }) },
    log(tag, msg) { fs.appendFileSync(path.join(dir, 'idle.log'), `${new Date(advance(0)).toISOString()} ${tag} ${msg}\n`) }
  })
  advance(79450)
  startup('start')
  handle.start()
  advance(1530)
  const end = advance(0)
  startup('done')
  assert.equal(capture(dir).rows.at(-1).phase, 'start')
  advance(18200)
  tick()
  assert.equal(handle.status().stalls, 0)
  bot._ap.G.lastStep = 'home'
  advance(2500)
  tick()
  const lag = capture(dir)
  assert.deepEqual(lag.rows.slice(-4).map(r => [r.phase || r.kind, r.ms, r.pid]), [
    ['register', 79450, 42], ['start', 1530, 42], ['first-callback', 18200, 42], ['stall', 2000, 42]
  ])
  assert.equal(handle.status().worst, 2000)
  assert.equal(lag.rows.at(-1).step, 'home')
  assert.ok(!JSON.stringify(lag).includes('previous'))
  assert.equal(overlap(lag, end + 5000, { pid: 42, start: end - 81000 }).rows.at(-1).phase, 'first-callback')
  assert.equal(overlap(lag, end + 21000, { pid: 43, start: end }).rows.length, 0)
  assert.equal(overlap(lag, end + 21000, { pid: 42, start: end + 21000 }).rows.length, 0)
})

test('registration details keep load and factory failures distinct and outside aggregate rows', t => {
  const { proc, advance, dir } = simulate(t)
  const startup = proc._offlineBrainStartup
  const load = brain.slice(brain.indexOf('  function loadModules()'), brain.indexOf('  const each ='))
  startup('require')
  startup('setup')
  startup('register')
  vm.runInNewContext(load + '\nloadModules()', {
    startup, api: {}, commandList: [], profile: { get: () => ({ disabledModules: ['chat'] }) },
    deps: { moduleEntries: ['nav', 'lag', 'pilot', 'chat'].map(name => ({ name, path: name })) },
    fs: { existsSync: () => true }, log() {}, console: { log() {} },
    require(name) {
      advance(1200)
      if (name === 'lag') throw Error('private load failure')
      return () => { advance(300); if (name === 'pilot') throw Error('private factory failure') }
    }
  })
  startup('start')
  startup('done')
  const lag = capture(dir)
  assert.equal(lag.rows.at(-2).ms, 4200)
  assert.equal(lag.truncated, false)
  assert.deepEqual(lag.modules.map(r => [r.module, r.phase, r.ms, r.status]), [
    ['nav', 'require', 1200, 'ok'], ['nav', 'setup', 300, 'ok'], ['lag', 'require', 1200, 'failed'],
    ['pilot', 'require', 1200, 'ok'], ['pilot', 'setup', 300, 'failed']
  ])
  assert.equal(overlap(lag, advance(0), { pid: 41, start: 0 }).modules.length, 0)
  const line = new Date(advance(0)).toISOString() + ' lag module 42 nav setup 12 ms ok\n'
  fs.appendFileSync(path.join(dir, 'idle.log'), line.repeat(1025) + line.replace('nav', 'private') + line.slice(0, -1))
  const partial = capture(dir)
  assert.equal(partial.modules.length, 1024)
  assert.equal(partial.modulesTruncated, true)
  assert.equal(partial.truncated, true)
  assert.ok(!JSON.stringify(partial).includes('private'))
})

test('writer cap marks incomplete details without dropping calls or aggregate timings', t => {
  const { proc, advance, dir } = simulate(t)
  const startup = proc._offlineBrainStartup
  startup('require')
  startup('setup')
  startup('register')
  for (let i = 0; i < 140; i++) startup.measure('lag', 'require', () => advance(1))
  startup('start')
  startup('done')
  const lag = capture(dir)
  assert.equal(lag.modules.length, 128)
  assert.equal(lag.modulesTruncated, true)
  assert.equal(lag.truncated, false)
  assert.equal(lag.rows.at(-2).ms, 140)
})
