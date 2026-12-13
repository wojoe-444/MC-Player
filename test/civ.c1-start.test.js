// Issue #730 follow-up: the C1 start-of-run observation. The reader runs against a mock rcon; the runner's two calls are checked in its source. No server, no bot, no network.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const C1 = require('../tools/offline/lib/c1-chamber')

const sc = C1.byName('c1-chamber'), L = sc.c1.layout
const BAG = 'OzoGo444 has the following entity data: [{count: 8, Slot: 0b, id: "minecraft:bread"}]'

function mockRc(answer) {
  const calls = []
  return { calls, cmd: async (cmd) => { calls.push(cmd); return answer(cmd, calls.length) } }
}

test('beforeBot reads every end probe; atRelease reads bag, every probe, bag, and records raw answers only', async () => {
  const rc = mockRc((cmd) => /^data get entity/.test(cmd) ? BAG : /^execute if items/.test(cmd) ? 'Test passed, count: 3' : 'Test passed')
  const obs = sc.observeStart(rc)
  await obs.beforeBot()
  const n = sc.probes().length
  assert.equal(rc.calls.length, n)
  assert.deepEqual(rc.calls, sc.probes().map(p => p.cmd))
  const rec = await obs.atRelease([['ozo', 'OzoGo444']])
  assert.equal(rc.calls.length, 2 * n + 2)
  assert.equal(rc.calls[n], 'data get entity OzoGo444 Inventory'); assert.equal(rc.calls.at(-1), 'data get entity OzoGo444 Inventory')
  assert.deepEqual(rc.calls.slice(n + 1, 2 * n + 1), sc.probes().map(p => p.cmd))
  assert.equal(rec.schema, C1.START_SCHEMA)
  assert.deepEqual(Object.keys(rec.probes.beforeBot), sc.probes().map(p => p.id))
  assert.deepEqual(rec.bags.ozo, [{ bread: 8 }, { bread: 8 }])
  const ev = C1.startEvidence(sc, JSON.parse(JSON.stringify(rec)))
  assert.equal(ev.still, true); assert.deepEqual(ev.problems, [])
  assert.equal(ev.chests[0].oak_log, 3); assert.equal(ev.delivered.bread, 3)
  assert.equal(ev.infra.chest, 4); assert.equal(ev.infra.red_bed, 4)
  assert.deepEqual(ev.bags, { ozo: { bread: 8 } })
})

test('a probe that throws or answers nonsense is a missed read, never zero, and an unreadable bag is null', async () => {
  const bad = sc.probes()[0].cmd
  const rc = mockRc((cmd, k) => {
    if (/^data get entity/.test(cmd)) return k > sc.probes().length + 1 ? 'No entity was found' : BAG
    if (cmd === bad) throw new Error('closed')
    return 'Test failed'
  })
  const obs = sc.observeStart(rc)
  await obs.beforeBot()
  const rec = await obs.atRelease([['ozo', 'OzoGo444']])
  assert.match(rec.probes.beforeBot[sc.probes()[0].id], /^error closed/)
  assert.deepEqual(rec.bags.ozo, [{ bread: 8 }, null])
  const ev = C1.startEvidence(sc, rec)
  assert.equal(ev.chests[0][sc.probes()[0].id.split('.').at(-1)], null)
  assert.equal(ev.chests[0].bread, 0)
  assert.equal(ev.bags.ozo, null)
  assert.ok(ev.problems.includes(`missed read: ${sc.probes()[0].id}`)); assert.ok(ev.problems.includes('missed read: bag ozo'))
  assert.equal(ev.still, true)
  const thrown = mockRc(() => { throw new Error('gone') })
  assert.equal(await C1.readBag(thrown, 'OzoGo444'), null)
  assert.equal(await C1.readBag(mockRc(() => 'OzoGo444 has the following entity data: [{'), 'OzoGo444'), null)
  assert.deepEqual(await C1.readBag(mockRc(() => 'OzoGo444 has the following entity data: []'), 'OzoGo444'), {})
})

test('no observation, or one with a moved read, is not a start', () => {
  for (const obs of [undefined, null, {}, { schema: C1.START_SCHEMA }, { schema: 'other', probes: { beforeBot: {}, atRelease: {} }, bags: {} }]) {
    const ev = C1.startEvidence(sc, obs)
    assert.equal(ev.still, false); assert.ok(ev.chests.every(c => Object.values(c).every(v => v === null)))
    assert.ok(Object.values(ev.infra).every(v => v === null)); assert.deepEqual(ev.bags, {})
  }
  const same = Object.fromEntries(sc.probes().map(p => [p.id, 'Test passed, count: 2']))
  const moved = { ...same, 'c1.stock.1.coal': 'Test passed, count: 1' }
  const ev = C1.startEvidence(sc, { schema: C1.START_SCHEMA, probes: { beforeBot: same, atRelease: moved }, bags: { ozo: [{ bread: 8 }, { bread: 8, coal: 0 }] } })
  assert.equal(ev.still, false); assert.equal(ev.chests[1].coal, null); assert.deepEqual(ev.bags.ozo, { bread: 8, coal: 0 })
})

test('the runner reads the start before any bot process starts and again just before the clock starts, only for a scenario that asks', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'tools', 'offline', 'lib', 'runner.js'), 'utf8')
  const at = (s) => { const i = src.indexOf(s); assert.ok(i >= 0, s); assert.equal(src.indexOf(s, i + 1), -1, s); return i }
  const make = at('const startObs = !resumed && sc.observeStart ? sc.observeStart(rc) : null')
  const before = at('if (startObs) await startObs.beforeBot()'), start = at('sup.startAll()')
  const release = at('if (startObs) base.startObservation = await startObs.atRelease(')
  const unfreeze = src.indexOf("await c('tick unfreeze')", release)
  assert.ok(make < before && before < start && start < release && unfreeze > release)
  assert.ok(src.lastIndexOf("for (const [item, n] of sc.items || []) await c(`give", release) > start)
  const others = require('../tools/offline/scenarios').scenarios
  assert.ok(others.length > 0)
  for (const s of others) assert.equal(s.observeStart, undefined, s.name)
})

test('a mock C1 run writes the start observation: probes before the bot is spawned, bags and probes after the kit, before the clock starts', async t => {
  const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'c1-start-runner-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const runner = require('../tools/offline/lib/runner')
  const server = require('../tools/bench/lib/server')
  const code = require('../tools/offline/lib/code')
  const W = require('../tools/offline/lib/world')
  const SO = require('../tools/civ/shadow-offline')
  const calls = [], who = require('../tools/offline/lib/agents').roster(['ozo'])[0].username
  let spawnedAt = null
  t.mock.method(global, 'setTimeout', fn => setImmediate(fn))
  t.mock.method(server, 'start', async ({ dir }) => ({
    stop: async () => { fs.mkdirSync(dir, { recursive: true }) },
    rcon: { async cmd(line) {
      calls.push(line)
      if (line.startsWith('execute if items')) return 'Test passed, count: 5'
      if (line.startsWith('execute if block') || line.startsWith('execute if loaded')) return 'Test passed'
      if (line.startsWith('data get entity')) {
        if (spawnedAt == null) return 'No entity was found'
        if (line.endsWith('Pos')) return `${who} has the following entity data: [` + L.start.slice(0, 3).map(n => n + 'd').join(', ') + ']'
        if (line.endsWith('Inventory') && calls.slice(spawnedAt).includes('tick unfreeze')) throw Error('inventory unavailable')
        if (line.endsWith('Inventory')) return `${who} has the following entity data: [{count: 8, Slot: 0b, id: "minecraft:bread"}]`
      }
      return '20'
    } }
  }))
  t.mock.method(require('child_process'), 'spawn', () => { spawnedAt ??= calls.length; return { exitCode: 0 } })
  t.mock.method(code, 'prepareBot', (dir) => { fs.mkdirSync(require('../tools/offline/lib/agents').stateDirOf(dir), { recursive: true }) })
  t.mock.method(require('../tools/bench/lib/terrain'), 'blockCounts', () => sc.expect().blocks)
  t.mock.method(W, 'blocks', () => ({ at: () => 'air', close() {} }))
  t.mock.method(W, 'pillars', () => [])
  const r = await runner.runScenario({ bedDir: root, sc, minutesScale: .001, worldUp: () => ({ up: false }), ignoreWorld: true })
  assert.equal(r.error, undefined, r.error)
  const obs = r.startObservation
  assert.equal(obs.schema, C1.START_SCHEMA)
  const n = sc.probes().length, probeCmds = new Set(sc.probes().map(p => p.cmd))
  const firstProbe = calls.findIndex(l => probeCmds.has(l))
  assert.ok(firstProbe >= 0 && firstProbe + n <= spawnedAt, 'every start probe is read before the bot process is spawned')
  const give = calls.findIndex(l => l.startsWith(`give ${who}`))
  const bagRead = calls.indexOf(`data get entity ${who} Inventory`, give)
  const unfreeze = calls.indexOf('tick unfreeze', give)
  assert.ok(spawnedAt < give && give < bagRead && bagRead < unfreeze)
  assert.deepEqual(calls.slice(bagRead + 1, bagRead + 1 + n), sc.probes().map(p => p.cmd))
  assert.equal(calls[bagRead + 1 + n], `data get entity ${who} Inventory`)
  assert.deepEqual(obs.bags, { ozo: [{ bread: 8 }, { bread: 8 }] })
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'runs', r.id, 'result.json'), 'utf8'))
  assert.deepEqual(saved.startObservation, obs)
  const e = SO.fromC1Run(saved, SO.readRun(path.join(root, 'runs', r.id)).samples)
  assert.equal(e.start.observed, true); assert.deepEqual(e.start.problems, [])
  assert.equal(e.holdings['chest:0'].start.counts.oak_log, 5); assert.deepEqual(e.holdings['bag:ozo'].start.counts, { bread: 8 })
  assert.equal(e.infrastructure.start.counts.chest, 4)
  const tail = SO.readRun(path.join(root, 'runs', r.id)).samples.at(-1)
  assert.equal(tail.pos.length, 3)
  assert.equal(tail.inventoryObserved, false)
  assert.equal(e.holdings['bag:ozo'].end, null)
})
