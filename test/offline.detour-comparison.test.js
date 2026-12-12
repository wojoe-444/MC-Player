'use strict'
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const test = require('node:test')
const { compare } = require('../tools/offline/lib/detour-comparison')
const { original, courses, sealExit } = require('../tools/offline/lib/detour-courses')
const { stage } = require('../tools/offline/lib/experience-route')

function fixture() {
  const dir = path.resolve(__dirname, '../docs/experiments/2026-12-12-detour-37f76e9')
  const read = f => fs.readFileSync(path.join(dir, f), 'utf8').trim()
  const { retained, reset } = JSON.parse(read('runs.json'))
  const trace = name => read(name + '.jsonl').split('\n').map(JSON.parse)
  retained.trace = trace('retained')
  reset.trace = trace('reset')
  const trained = trace('training').find(e => e.kind === 'done' && e.action === 'return')
  const hash = reset.start.stateTreeHash
  return { retained, reset, run: (c = original) => compare(c, retained, reset, trained, hash) }
}

test('independent replay of the archived guided development pair', () => {
  const result = fixture().run()
  assert.equal(result.finding, 'verified-arrival')
  assert.ok(result.retained.blocks > 400 && result.reset.blocks < 10)
  assert.ok(result.excessSeconds > 75)
})

test('bad controls fail closed', () => {
  for (const corrupt of [
    f => f.reset.start.pos[0]++,
    f => f.reset.start.worldKey += 'x',
    f => f.reset.start.stateTreeHash += 'x',
    f => f.reset.trace[0].segments.push('s1'),
    f => f.reset.trace.push({ kind: 'memory-used' }),
    f => f.retained.start.files['goals.json'] = 'changed',
    f => f.retained.trace.push({ kind: 'died' }),
    f => f.retained.trace = f.retained.trace.filter(e => e.kind !== 'goal'),
    f => f.retained.trace = f.retained.trace.filter(e => e.t < 1 || e.t > 8)
  ]) {
    const f = fixture()
    corrupt(f)
    assert.throws(() => f.run())
  }
})

test('changed world can charge stale travel on a tied miss, requires server movement and matching closure', async () => {
  const course = courses[2]
  const f = fixture()
  const t = f.retained.trace
  // Synthetic failed follow using a prefix of the archived route.
  f.retained.trace = t.filter(e => e.t < 17 || ['decision', 'done'].includes(e.kind))
  const end = f.retained.trace.filter(e => e.kind === 'sample').at(-1)
  Object.assign(f.retained.trace.at(-2), { t: 17, via: undefined })
  Object.assign(f.retained.trace.at(-1), { t: 17, ok: false, via: undefined })
  f.retained.trace.push({ ...end, during: undefined, t: 17.1 })
  const closure = await sealExit(async c => c.startsWith('fill') ? 'Successfully filled 236 block(s)' : 'Test passed', course)
  f.retained.start.closure = closure
  assert.throws(() => f.run(course))
  f.reset.start.closure = closure
  assert.equal(f.run(course).finding, 'stale-travel-cost')
  for (const e of f.retained.trace) if (e.kind === 'sample') e.pos = f.retained.start.pos
  assert.equal(f.run(course).finding, 'inconclusive')
  await assert.rejects(sealExit(async () => 'Successfully filled 235 block(s)', course))
})

test('distinct worlds, frozen staging and no arm rebuild', async () => {
  assert.equal(new Set(courses.map(c => c.seed)).size, 3)
  for (const c of courses) {
    const cmds = []
    const cmd = async s => { cmds.push(s); return 'Test passed' }
    await stage(cmd, true, true, c)
    assert.equal(cmds.filter(s => s.startsWith('fill ')).length, 3)
    assert.ok(cmds.includes('fill ' + c.west + ' 64 ' + c.width + ' -22 67 ' + c.width + ' minecraft:stone'))
    cmds.length = 0
    await stage(cmd, false, true, c)
    assert.deepEqual(cmds, ['tick freeze'])
  }
})

test('dry runs exercise every staging recipe and reject an unconfirmed wall', async () => {
  const { dryRun } = require('../tools/offline/detour-series')
  for (const c of courses) {
    const plan = await dryRun(c)
    assert.equal(plan.training.length, 3)
    assert.equal(plan.bothForks.length, c.seal ? 8 : 1)
  }
  await assert.rejects(sealExit(async s => s.startsWith('fill') ? 'Successfully filled 236 block(s)' : 'Test failed', courses[2]))
})

test('expired series budget refuses even a simulated installation', async () => {
  const { session } = require('../tools/offline/lib/experience-route')
  await assert.rejects(session({ detour: true, deadline: 0 }, 'unused', null, {
    preflight: async () => ({ ok: true }),
    prepare: () => assert.fail('unexpected install'),
    launch: () => assert.fail('unexpected launch')
  }), /development budget exhausted/)
})
