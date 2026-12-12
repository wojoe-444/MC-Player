'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')
const { once } = require('node:events')
const St = require('../tools/offline/lib/store')
const { queue, capacity } = require('../tools/offline/lib/experiment-queue')

const probes = { list: () => [], free: async () => true, cpu: () => 8, memory: () => 12000 * 1048576, disk: () => 1000000 }
const spec = ['a'.repeat(40), 'pit-escape', 'dev-01']
const done = { outcome: 'bot-failure' }
function fixture(t, n = 1) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exp-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const q = queue(root)
  for (let i = 0; i < n; i++) q.add(...spec)
  return { root, q }
}

test('only pinned dev trials, bounded drains, serial FIFO and no shared cache', async t => {
  const { root, q } = fixture(t, 3)
  assert.throws(() => q.add('HEAD', ...spec.slice(1)))
  assert.throws(() => q.add(spec[0], spec[1], 'acceptance-01'))
  assert.throws(() => q.add(spec[0], '../bad', spec[2]))
  await assert.rejects(q.drain({}, 9))
  await assert.rejects(q.drain({ width: 3 }))
  let active = 0
  const result = await q.drain({ probes, run: async () => {
    assert.equal(++active, 1)
    await new Promise(resolve => setImmediate(resolve))
    active--
    return done
  } }, 2)
  assert.deepEqual(result, { count: 2 })
  assert.deepEqual(q.read().map(j => j.state), ['finished', 'finished', 'pending'])
  assert.deepEqual(fs.readdirSync(root), ['experiments'])
})

test('contention, guard, unknown capacity and port collision leave both jobs pending', async t => {
  const { root, q } = fixture(t, 2)
  const adapter = { width: 2, probes, run: assert.fail }
  for (const dir of [root, path.join(root, 'experiments/lane-1')]) {
    const release = St.lock(dir)
    assert.match((await q.drain(adapter, 2)).blocked, /busy/)
    release()
  }
  for (const overrides of [
    { free: async p => p !== 25633 }, { memory: () => 4000 * 1048576 }, { disk: () => null },
    { cpu: () => 4 }, { list: () => null }, { list: () => [{ name: 'java', cmd: '--gameDir foo' }] },
    { list: () => [{ name: 'node', cmd: path.join(root, 'experiments/lane-0/old/run.js') }] }
  ]) assert.ok((await q.drain({ ...adapter, probes: { ...probes, ...overrides } }, 2)).blocked)
  assert.ok(capacity(root, 1, { ...probes, memory: () => NaN }))
  assert.deepEqual(q.read().map(j => j.state), ['pending', 'pending'])
  assert.equal(fs.existsSync(path.join(root, 'bed.lock')), false)
  assert.equal(fs.existsSync(path.join(root, 'experiments/lane-0/bed.lock')), false)
})

test('two concurrent Node workers own separate files and port assignments under one scheduled lock', async t => {
  const { root, q } = fixture(t, 2)
  const children = []
  let ready
  const both = new Promise(resolve => { ready = resolve })
  const run = async ({ bedDir, ports }) => {
    const child = spawn(process.execPath, ['-e', `
      const fs = require('fs')
      fs.writeFileSync('owner', JSON.stringify([process.pid, process.argv[1]]), {flag:'wx'})
      process.send('ready')
      process.on('message', () => process.exit(0))
      setTimeout(() => process.exit(3), 10000)
    `, JSON.stringify(ports)], { cwd: bedDir, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
    const exit = once(child, 'exit')
    await Promise.race([once(child, 'message'), exit.then(() => { throw Error('worker exited early') })])
    children.push(child.pid)
    if (children.length === 2) ready()
    await both
    try {
      assert.equal(St.lock(root), null)
      assert.match((await queue(root).drain({ probes, run })).blocked, /active/)
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(bedDir, 'owner'))), [child.pid, JSON.stringify(ports)])
    } finally { child.send('finish') }
    assert.equal((await exit)[0], 0)
    return done
  }
  assert.deepEqual(await q.drain({ width: 2, run, probes }, 2), { count: 2 })
  const jobs = q.read()
  assert.equal(new Set(children).size, 2)
  assert.notEqual(jobs[0].bedDir, jobs[1].bedDir)
  assert.equal(new Set(jobs.flatMap(j => Object.values(j.ports))).size, 4)
  assert.ok(jobs.every(j => j.state === 'finished'))
  St.lock(root)()
})

test('guard suspension latches across lanes, pause and abort stop dispatch, exceptions release locks', async t => {
  const { root, q } = fixture(t, 4)
  let live = false
  const adapter = { width: 2, probes: { ...probes, list: () => live ? [{ name: 'node', cmd: '/live/join.js', conn: 1 }] : [] },
    run: async ({ guard }) => {
      await new Promise(resolve => setImmediate(resolve))
      live = true
      const w = guard()
      live = false
      assert.equal(guard().up, true)
      return { aborted: w.reasons[0] }
    } }
  assert.match((await q.drain(adapter, 4)).blocked, /live bot/)
  q.pause()
  assert.ok((await q.drain(adapter)).blocked)
  q.resume()
  assert.ok((await q.drain(adapter, 1, AbortSignal.abort())).blocked)
  assert.match((await q.drain({ probes, run: async () => { throw Error('synthetic failure') } })).blocked, /failure/)
  assert.deepEqual(q.read().map(j => j.state), ['aborted', 'aborted', 'failed', 'pending'])
  St.lock(root)()
})

test('owner dies after claim, stale locks recovered, no automatic replay', async t => {
  const { root, q } = fixture(t, 2)
  const worker = spawnSync(process.execPath, ['-e', `
    const { queue } = require('./tools/offline/lib/experiment-queue')
    queue(process.argv[1]).drain({ probes: { list: () => [], free: () => true, cpu: () => 8,
      memory: () => 1e11, disk: () => 1e7 }, run: async () => process.exit(73) })
  `, root], { cwd: path.resolve(__dirname, '..'), windowsHide: true, timeout: 30000 })
  assert.equal(worker.status, 73, String(worker.stderr))
  assert.equal(q.read()[0].state, 'running')
  const adapter = { probes, run: async () => done }
  assert.match((await q.drain(adapter)).blocked, /interrupted/)
  assert.throws(() => q.acknowledge(q.read()[1].id))
  q.acknowledge(q.read()[0].id)
  assert.deepEqual(await q.drain(adapter), { count: 1 })
  assert.deepEqual(q.read().map(j => j.state), ['abandoned', 'finished'])
  St.lock(root)()
})

test('a concurrent submission stays pending and a process outside the queue sees the real bed lock', async t => {
  const { root, q } = fixture(t)
  const result = await q.drain({ probes, run: async () => {
    const scheduled = spawnSync(process.execPath, ['-e', `
      const root = process.argv[1]
      const release = require('./tools/offline/lib/store').lock(root)
      if (release) { release(); process.exit(1) }
      require('./tools/offline/lib/experiment-queue').queue(root).add(...process.argv.slice(2))
    `, root, ...spec], { cwd: path.resolve(__dirname, '..'), windowsHide: true, timeout: 30000 })
    assert.equal(scheduled.status, 0, String(scheduled.stderr))
    return done
  } }, 8)
  assert.deepEqual(result, { count: 1 })
  assert.deepEqual(q.read().map(j => j.state), ['finished', 'pending'])
})

test('mid-run resource pressure and pause stop the active job cooperatively', async t => {
  const { q } = fixture(t, 3)
  for (const action of ['pressure', 'pause']) {
    let disk = 1e7
    const result = await q.drain({ probes: { ...probes, disk: () => disk }, run: async ({ guard }) => {
      if (action === 'pressure') disk = 0
      else q.pause()
      return { aborted: guard().reasons[0] }
    } }, 3)
    assert.match(result.blocked, action === 'pressure' ? /disk/ : /stopped/)
  }
  assert.deepEqual(q.read().map(j => j.state), ['aborted', 'aborted', 'pending'])
})
