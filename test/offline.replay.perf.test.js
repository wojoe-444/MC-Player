'use strict'
// Regression checks for offline replay-sim and retry-validation optimization invariants:
//   1. replay-sim in-memory state dir matches real-disk fallback bit-for-bit across restarts, retries and missions
//   2. replay-sim fast clone/cross preserves membrane isolation, canary detection, and global restoration (including on error)
//   3. retry-validation bounded worker pool matches serial execution bit-for-bit in exact order, clamps jobs, and isolates globals
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Sim = require('../tools/offline/lib/replay-sim')
const D = require('../tools/offline/lib/blindspot-demo')
const L = require('./retry-validation.lib')
const { HOUR, MIN } = L

test.after(() => L.cleanup())

test('replay-sim in-memory state dir matches real-disk fallback bit-for-bit (restarts, retries, missions)', async () => {
  const cases = [
    { name: 'wood/new-kinds rs45', make: () => ({ ...L.world({ churn: 'new-kinds' }).scenario, horizonMs: 6 * HOUR }), opts: { seed: L.SEEDS[0].seed, restartEveryMs: 45 * MIN, maxSteps: 14400 } },
    { name: 'wood/house rs45', make: () => ({ ...L.world({ churn: 'none', house: true }).scenario, horizonMs: 6 * HOUR }), opts: { seed: L.SEEDS[1].seed, restartEveryMs: 45 * MIN, maxSteps: 14400 } },
    { name: 'bag recovery rs7', make: () => ({ ...L.world({ churn: 'new-kinds', returnHow: 'bag', returnAt: 3 * HOUR, goneAt: 3 * HOUR + 30 * MIN }).scenario, horizonMs: 6 * HOUR }), opts: { seed: L.SEEDS[2].seed, restartEveryMs: 7 * MIN, maxSteps: 14400 } },
    { name: 'missions enabled', make: () => ({ ...D.scenario(), config: { retry: 'on', missions: true }, horizonMs: 2 * HOUR }), opts: { seed: L.SEEDS[0].seed, restartEveryMs: 45 * MIN, maxSteps: 8000 } },
  ]
  for (const c of cases) {
    // 1. Default fast path (in-memory state dir)
    const mem = await Sim.play(c.make(), c.opts)
    // 2. Force real-disk fallback via transparent pass-through wrapper on fs.existsSync
    const origExists = fs.existsSync
    let disk
    try {
      fs.existsSync = function (...args) { return origExists.apply(this, args) }
      disk = await Sim.play(c.make(), c.opts)
    } finally {
      fs.existsSync = origExists
    }
    assert.deepEqual(mem, disk, c.name + ' diverged between memfs and disk fallback')
  }
})

test('replay-sim restores all patched fs methods and leaves no temp dirs on success or failure', async () => {
  const methods = ['existsSync', 'readFileSync', 'writeFileSync', 'renameSync', 'unlinkSync']
  const before = Object.fromEntries(methods.map((m) => [m, fs[m]]))
  const leftovers = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('replay-sim-')).length
  const n0 = leftovers()
  await Sim.play({ ...D.scenario(), horizonMs: HOUR }, { seed: 1, maxSteps: 4000 })
  for (const m of methods) assert.strictEqual(fs[m], before[m], `fs.${m} restored after success`)
  assert.equal(leftovers(), n0)
  const broken = Sim.clone(D.scenario()); broken.world.pos = null
  await assert.rejects(() => Sim.play(broken, { seed: 1 }))
  for (const m of methods) assert.strictEqual(fs[m], before[m], `fs.${m} restored after throw`)
  assert.equal(leftovers(), n0)
})

test('replay-sim clone matches JSON round-trip semantics and enforces membrane isolation + canary checks', async () => {
  const sample = { a: 1, b: 'x', c: [1, undefined, NaN, { d: true, f: () => {} }], u: undefined, d: new Date(0), inf: Infinity }
  assert.deepEqual(Sim.clone(sample), JSON.parse(JSON.stringify(sample)))
  assert.strictEqual(Sim.clone(undefined), undefined)
  const unusual = JSON.parse('{"__proto__":{"ghost":4},"zero":-0}')
  assert.deepEqual(Sim.clone(unusual), JSON.parse(JSON.stringify(unusual)))
  assert.equal(Sim.clone(unusual).ghost, undefined)
  const src = { nested: { v: 1 }, arr: [{ k: 2 }] }
  const copy = Sim.clone(src)
  copy.nested.v = 99; copy.arr[0].k = 88
  assert.equal(src.nested.v, 1); assert.equal(src.arr[0].k, 2)
  // Canary embedded in a cell block name must be detected as a boundary leak
  const canary = 'ORACLE-CELL-LEAK-TEST'
  const scn = Sim.clone(D.scenario())
  scn.horizonMs = 30 * MIN
  scn.world.nearby = { center: [0, 64, 0], radius: 10 }
  scn.world.cells = { '0,64,0': canary }
  const r = await Sim.play(scn, { seed: 1, canary, maxSteps: 2000 })
  assert.ok(r.boundary.crossings > 0)
  assert.ok(r.boundary.leaks.length > 0, 'canary in nearby cell must be flagged as a leak')
})

test('retry-validation bounded worker pool matches serial execution bit-for-bit and enforces job bounds', async () => {
  assert.ok(L.MAX_JOBS >= 1 && L.MAX_JOBS <= 8)
  assert.equal(L.resolveJobs(999), L.MAX_JOBS)
  assert.equal(L.resolveJobs(1), 1)
  for (const bad of [0, -1, 1.5, 'abc']) assert.throws(() => L.resolveJobs(bad), /positive integer/)

  const tasks = [
    { policy: 'repaired', opts: { churn: 'new-kinds' }, seed: L.SEEDS[0].seed, horizonMs: 6 * HOUR, restartEveryMs: 45 * MIN },
    { policy: 'repaired', opts: { churn: 'none', house: true }, seed: L.SEEDS[1].seed, horizonMs: 6 * HOUR, restartEveryMs: 45 * MIN },
    { policy: 'K1_parent', opts: { churn: 'new-kinds' }, seed: L.SEEDS[2].seed, horizonMs: 6 * HOUR, restartEveryMs: 45 * MIN },
    { policy: 'D1_drop_expired_escalated', opts: { churn: 'two-sources' }, seed: L.SEEDS[3].seed, horizonMs: 6 * HOUR, restartEveryMs: 46 * MIN },
  ]
  const p1 = L.createPool({ jobs: 1 })
  const p4 = L.createPool({ jobs: 4 })
  const origRandom = Math.random
  try {
    const serial = await p1.map(tasks)
    // Ambient Math.random on the main thread must not leak into isolated worker runs
    Math.random = () => 0.123456
    const parallel = await p4.map(tasks)
    assert.deepEqual(parallel, serial)
    assert.equal(p4.jobs, Math.min(4, L.MAX_JOBS))
    // Unknown policy rejects cleanly without hanging
    await assert.rejects(() => p4.map([{ policy: 'NO_SUCH_POLICY', opts: {}, seed: 1, horizonMs: HOUR }]), /unknown policy/)
  } finally {
    Math.random = origRandom
    await p1.close()
    await p4.close()
  }
})

test('retry-validation mutant copies resolve packages from this checkout, and a failed worker map leaves the pool usable', async () => {
  // The copy sits in the OS temp folder, where no ancestor has node_modules: every bare require must come from a shim to this checkout's module.
  const dir = L.policyDir('K2_clock_only')
  const shim = path.join(dir, 'node_modules', 'vec3.js')
  assert.ok(fs.lstatSync(shim).isFile(), 'shim is a plain file, never a link into the real node_modules')
  assert.strictEqual(require(shim), require('vec3'))
  assert.equal(typeof L.sim('K2_clock_only').play, 'function')
  // A worker that cannot load its policy fails that map only; the next map on the same pool runs on fresh workers.
  const broken = L.policyDir('K3_never')
  fs.rmSync(path.join(broken, 'tools/offline/lib/replay-sim.js'))
  const pool = L.createPool({ jobs: 2 })
  const task = (policy, seed) => ({ policy, opts: { churn: 'none' }, seed, horizonMs: HOUR })
  try {
    await assert.rejects(() => pool.map([task('K3_never', L.SEEDS[0].seed), task('K3_never', L.SEEDS[1].seed)]), /Cannot find module/)
    const again = await pool.map([task('repaired', L.SEEDS[0].seed), task('repaired', L.SEEDS[1].seed)])
    assert.equal(again.length, 2)
    assert.ok(again.every((r) => r.ledger.length > 0))
  } finally {
    await pool.close()
  }
})
