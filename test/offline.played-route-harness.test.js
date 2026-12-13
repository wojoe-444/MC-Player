'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join, dirname } = require('node:path')
const { prepare } = require('../tools/offline/lib/played-route-harness')
const { sha, canonical } = require('../tools/offline/lib/experience-fork')
const { baselineOf, assess } = require('../tools/offline/lib/route-evidence')

const retained = 'contrast-retained', reset = 'contrast-reset'
const file = (h, key) => h.environment(key).BOT_ROUTE_EVIDENCE_FILE
const records = (h, key) => fs.readFileSync(file(h, key), 'utf8').trim().split('\n').map(line => JSON.parse(line))
const encode = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n'
const stages = r => [r.altered, r.dispatched, r.retainedUsed, r.arrived, r.retainedArrived]

test('reproducible starts, isolated hooks and the same real decision on both placebo copies', async t => {
  const salt = 'fixture-7'
  const h = await prepare(t, { salt })
  const { starts, channel } = h.manifest
  assert.equal(h.manifestHash, sha(canonical(h.manifest)))
  assert.equal(h.manifestHash, (await prepare(t, { salt })).manifestHash)
  assert.deepEqual(starts[retained], starts['placebo-reset'])
  assert.deepEqual(starts[retained], starts['placebo-retained'])
  assert.equal(starts[reset].network, null)
  assert.deepEqual(starts[reset].baseline, baselineOf(null, salt))
  const network = JSON.parse(fs.readFileSync(join(h.root, 'contrast/retained/state', channel)))
  assert.deepEqual(starts[retained].baseline, baselineOf(network, salt))
  assert.throws(() => starts[retained].baseline.segmentFps.pop(), TypeError)
  const files = new Set()
  for (const key of Object.keys(starts)) {
    const env = h.environment(key)
    assert.deepEqual(env, { BOT_ROUTES: 'on', BOT_ROUTE_EVIDENCE: '1', BOT_ROUTE_EVIDENCE_SALT: salt,
      BOT_ROUTE_EVIDENCE_FILE: join(h.root, 'evidence', key + '.jsonl') })
    files.add(file(h, key))
  }
  assert.equal(files.size, 4)
  const { reports } = await h.run()
  for (const [key, report] of Object.entries(reports)) {
    assert.equal(report.status, 'complete')
    assert.equal(report.traceHash, sha(fs.readFileSync(file(h, key))))
    const r = report.result
    assert.equal(r.baselineSource, 'harness')
    assert.deepEqual([r.opportunities, r.read, r.considered], [2, 2, 1])
    assert.deepEqual(stages(r), key === reset ? [0, 0, 0, 0, 0] : [1, 1, 1, 1, 1])
  }
  assert.deepEqual(reports['placebo-retained'].result, reports['placebo-reset'].result)
  await assert.rejects(h.run(), /single use/)
})

test('choice can abort before movement and a dispatched retained leg can fail', async t => {
  for (const [scenario, expected] of [['abort', [1, 0, 0, 0, 0]], ['stuck', [1, 1, 1, 0, 0]]]) {
    const h = await prepare(t, { scenario })
    const { reports } = await h.run()
    assert.deepEqual(stages(reports[retained].result), expected)
  }
})

test('restart cannot promote a route learned in reset, even after losing the empty first header', async t => {
  const h = await prepare(t, { scenario: 'restart' })
  const { reports } = await h.run()
  const r = reports[reset].result
  assert.equal(r.sessions, 2)
  assert.equal(r.learnedInArmUsed, 1)
  assert.deepEqual(stages(r), [1, 1, 0, 1, 0])
  const suffix = encode(records(h, reset).slice(1))
  assert.equal(assess(suffix).retainedUsed, 1)
  assert.equal(assess(suffix, { baseline: h.manifest.starts[reset].baseline }).retainedUsed, 0)
  fs.writeFileSync(file(h, reset), suffix)
  assert.deepEqual((await h.collect()).reports[reset], { status: 'incomplete', why: 'missing session' })
})

test('wrong salt, substituted baseline, torn or missing trace give no counts', async t => {
  const h = await prepare(t)
  await h.run()
  const rows = records(h, retained)
  const network = JSON.parse(fs.readFileSync(join(h.root, 'contrast/retained/state', h.manifest.channel)))
  Object.assign(rows[0].baseline, baselineOf(network, 'wrong'))
  fs.writeFileSync(file(h, retained), encode(rows))
  fs.writeFileSync(file(h, reset), encode(records(h, 'placebo-reset')))
  fs.appendFileSync(file(h, 'placebo-reset'), '{"v":')
  fs.unlinkSync(file(h, 'placebo-retained'))
  const { reports } = await h.collect()
  assert.equal(reports[retained].why, 'starting baseline mismatch')
  assert.equal(reports[reset].why, 'starting baseline mismatch')
  assert.equal(reports['placebo-reset'].why, 'malformed trace')
  assert.equal(reports['placebo-retained'].status, 'unavailable')
  for (const report of Object.values(reports)) assert.equal(report.result, undefined)
})

test('no partial credit for a missing episode, duplicate, impossible stage or empty file', async t => {
  const h = await prepare(t)
  await h.run()
  const rows = records(h, retained)
  fs.writeFileSync(file(h, retained), encode(rows.slice(0, -1)))
  fs.writeFileSync(file(h, reset), '')
  fs.appendFileSync(file(h, 'placebo-retained'), encode(records(h, 'placebo-retained').slice(-1)))
  const bad = records(h, 'placebo-reset')
  bad.at(-1).read = false
  fs.writeFileSync(file(h, 'placebo-reset'), encode(bad))
  for (const [key, report] of Object.entries((await h.collect()).reports)) {
    assert.equal(report.status, key === reset ? 'unavailable' : 'incomplete')
    assert.equal(report.result, undefined)
  }
})

test('reject path injection, aliased sinks, contamination and copied-state leaks', async t => {
  const h = await prepare(t)
  for (const key of ['../try-2', '__proto__', join(h.root, 'contrast/reset/state')]) {
    assert.throws(() => h.environment(key), /unknown arm/)
  }
  const path = file(h, retained), dir = dirname(path)
  const state = join(h.root, 'contrast/reset/state')
  fs.renameSync(dir, dir + '-saved')
  fs.symlinkSync(state, dir, 'junction')
  assert.throws(() => h.environment(retained), /unsafe output directory/)
  fs.unlinkSync(dir)
  fs.renameSync(dir + '-saved', dir)
  const alias = join(h.root, 'alias')
  fs.linkSync(path, alias)
  assert.throws(() => h.environment(retained), /unsafe output file/)
  fs.unlinkSync(alias)
  fs.writeFileSync(path, 'stale')
  await assert.rejects(h.run(), /contaminated output/)
  fs.writeFileSync(join(state, 'evidence.jsonl'), 'leak')
  await assert.rejects(h.collect(), /state drift/)
})
