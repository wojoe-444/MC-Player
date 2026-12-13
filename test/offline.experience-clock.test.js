'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const { setTimeout: sleep } = require('node:timers/promises')
const { scan } = require('../tools/offline/lib/experience-guard')
const E = require('../tools/offline/lib/experience-route')
const { measure } = require('../tools/offline/lib/detour-comparison')
const K = require('../tools/offline/lib/experience-fork')
const Y = require('../tools/offline/lib/experience-synth')

const save = 'ThreadedAnvilChunkStorage: All dimensions are saved'
const log = '[Server thread/INFO]: Stopping server\nSaving players\nSaving worlds\n' + save

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'route-clock-'))
  t.after(() => require('../tools/offline/lib/campaign-fs').removeInside(os.tmpdir(), root))
  const dir = Y.makeCode(path.join(root, 'code'))
  const build = { dir, digest: K.buildDigest(dir).digest }
  const ctx = { bedDir: root, build, detour: true, deadline: performance.now() + 35000 }
  const child = Object.assign(new EventEmitter(), { pid: 1, exitCode: null, signalCode: null,
    kill(signal) { this.killed = true; this.signalCode = signal; this.emit('close', null, signal) },
    finish() { this.exitCode = 0; this.emit('close', 0) } })
  const commands = []
  const srv = { log: () => log, rcon: {
    async cmd(c) {
      commands.push(c)
      if (c === 'save-all flush') return 'Saved the game'
      if (c === 'stop') { setImmediate(() => child.finish()); return 'Stopping the server' }
      throw Error(c)
    },
    close() { commands.push('close') }
  }, async stop() { commands.push('unregister') } }
  const options = {
    preflight: async () => ({ ok: true }), worldUp: () => ({ up: false }),
    prepare: () => ({ bot: dir, world: path.join(root, 'world'), digest: build.digest }),
    async launch(o) { o.onChild(child); return srv }, run: async () => ({ seconds: 1 })
  }
  return { root, child, ctx, srv, commands, options, run: () => E.session(ctx, root, null, options) }
}

test('owned shutdown outlasts the old 20s cutoff and waits for close after exit', async t => {
  const f = fixture(t)
  const cmd = f.srv.rcon.cmd
  f.srv.rcon.cmd = async c => {
    if (c !== 'stop') return cmd(c)
    f.commands.push(c)
    setTimeout(() => {
      f.child.exitCode = 0
      f.child.emit('exit', 0)
      setTimeout(() => { f.commands.push('closed'); f.child.finish() }, 50)
    }, 20500)
    return 'Stopping the server'
  }
  assert.equal((await f.run()).status, 'completed')
  assert.ok(!f.child.killed)
  assert.deepEqual(f.commands, ['save-all flush', 'stop', 'close', 'closed', 'unregister'])
})

test('a blocking process scan runs off the sampling thread with real Node timers', async t => {
  const f = fixture(t)
  const file = path.join(f.root, 'scan.cjs')
  fs.writeFileSync(file, `exports.worldUp = ({ bedDir }) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3300)
    return { up: false, bedDir }
  }`)
  let calls = 0
  const trace = []
  f.options.guardMs = 60
  f.options.worldUp = async opts => {
    if (++calls === 1) return { up: false }
    const result = await scan(opts, file)
    assert.equal(result.bedDir, f.root)
    return result
  }
  f.options.run = async () => {
    const zero = performance.now()
    const sample = async during => {
      const pos = await E.position(async () => '[1d, 64d, 2d]')
      trace.push({ kind: 'sample', action: 'probe', pos, during, t: (performance.now() - zero) / 1000 })
    }
    while (performance.now() - zero < 3000) {
      await sample(true)
      await sleep(450)
    }
    await sample()
    return {}
  }
  await f.run()
  const start = { pos: [1, 64, 2] }
  assert.ok(measure({ trace, start }).samples >= 5)
  trace.at(-1).t = trace.at(-2).t + 3.001
  assert.throws(() => measure({ trace, start }), /observation gap/)
  assert.equal(calls, 2)
})

test('worker failure, no answer and malformed replies refuse launch', async t => {
  for (const body of ["throw Error('scan crashed')", 'process.exit(0)', 'return {}']) {
    const f = fixture(t)
    const file = path.join(f.root, 'bad.cjs')
    fs.writeFileSync(file, 'exports.worldUp = () => { ' + body + ' }')
    f.options.worldUp = opts => scan(opts, file)
    f.options.launch = () => assert.fail('launched without guard')
    await assert.rejects(f.run(), /scan crashed|process guard failed/)
  }
})

test('shutdown rejects missing, pre-stop only, partial, errored and signalled saves', () => {
  for (const bad of ['', save, save + '\n' + log.replace(save, ''), log + '\n[Server thread/ERROR]: I/O', log + '\nFailed to save chunk']) {
    assert.throws(() => E.verifyStop({ exitCode: 0 }, bad))
  }
  for (const child of [{ exitCode: null }, { exitCode: 1 }, { exitCode: 0, signalCode: 'SIGKILL' }, { exitCode: 0, killed: true }, { exitCode: 0, failure: Error('child error') }]) {
    assert.throws(() => E.verifyStop(child, log))
  }
})

test('flush and stop errors cannot certify success', async t => {
  for (const fail of ['save-all flush', 'stop']) {
    const f = fixture(t), cmd = f.srv.rcon.cmd
    f.srv.rcon.cmd = c => c === fail ? 'command failed' : cmd(c)
    await assert.rejects(f.run(), /command failed/)
    assert.ok(f.child.killed)
    assert.ok(f.commands.includes('close'))
  }
})

test('late guard error after close still invalidates the session', async t => {
  const f = fixture(t)
  let calls = 0, started
  const pending = new Promise(resolve => { started = resolve })
  f.options.guardMs = 10
  f.options.worldUp = async () => {
    if (++calls === 1) return { up: false }
    started()
    await new Promise(resolve => f.child.once('close', resolve))
    await sleep(20)
    throw Error('scan failed')
  }
  f.options.run = async () => { await pending; return {} }
  await assert.rejects(f.run(), /scan failed/)
  assert.equal(calls, 2)
})

test('interrupt, live game and budget abort a pending stop and reap the owned child', async t => {
  for (const reason of ['interrupted', 'game detected', 'development budget exhausted']) {
    const f = fixture(t)
    f.options.guardMs = 15
    f.options.worldUp = () => ({ up: reason === 'game detected' && f.commands.includes('stop'), reasons: ['fixture'] })
    if (reason === 'development budget exhausted') f.ctx.deadline = performance.now() + 150
    f.srv.rcon.cmd = async c => {
      if (c !== 'stop') return 'Saved the game'
      f.commands.push(c)
      if (reason === 'interrupted') setImmediate(() => process.emit('SIGINT'))
      return 'Stopping the server'
    }
    await assert.rejects(f.run(), new RegExp(reason))
    assert.equal(f.child.signalCode, 'SIGKILL')
    assert.equal(f.commands.at(-1), 'unregister')
  }
})
