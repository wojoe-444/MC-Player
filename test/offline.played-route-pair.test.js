'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const { join, dirname } = require('node:path')
const A = require('../tools/offline/lib/agents')
const K = require('../tools/offline/lib/experience-fork')
const T = require('../tools/offline/lib/learning-trial')
const { fork, audit } = require('../tools/offline/lib/played-route-pair')
const S = require('../brain/nav/travel/store')
const { createNetwork } = require('../brain/nav/travel/model')

const world = { id: 'campaign:learning470:1' }, player = 'ozogo444'
const probe = { at: 1800000000000, from: { x: 0, y: 64, z: 0 }, to: { x: 80, y: 64, z: 0 },
  bag: { bread: 3 }, daytime: 1000 }
const inventory = 'playerdata/' + A.offlineUuid(A.SINGLE_NAME) + '.dat'
function write(file, value) {
  fs.mkdirSync(dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value))
}
function fixture(t) {
  const root = fs.mkdtempSync(join(fs.realpathSync(os.tmpdir()), 'played-route-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const base = join(root, 'try-2'), state = join(base, 'state'), save = join(base, 'world')
  write(join(save, 'level.dat'), { time: 120000 })
  write(join(save, inventory), { pos: probe.from, inventory: probe.bag })
  write(join(save, 'region/r.0.0.mca'), [7, 8])
  write(join(base, 'trace.json'), [probe.from, probe.to, probe.from])
  write(join(state, 'profile.json'), { name: 'OzoGo444' })
  write(join(state, 'zone.json'), { home: probe.from })
  write(join(state, 'goals.json'), ['farm'])
  write(join(state, 'placed.json'), { '3,64,3': 'stone' })
  write(join(state, 'safety.json'), { retreat: true })
  write(A.memoryFile(state, world.id, player), { world, player, hazards: { lava: [10, 60, 4] } })
  const now = () => probe.at
  const store = S.openStore({ dir: join(state, 'memory/travel'), world, player, now })
  const net = createNetwork({ store, now })
  for (const reverse of [false, true]) {
    const samples = Array.from({ length: 41 }, (_, i) => ({
      x: reverse ? 80 - 2 * i : 2 * i, y: 64, z: 0, mode: 'walk', tk: 10 * i, t: 500 * i
    }))
    assert.ok(net.recordJourney({ dim: 'overworld', samples, startTod: 1000, supplies: { foodDrop: 1 } }).ok)
  }
  const job = T.schedule()[1]
  const row = { dir: 'try-2', job, ticks: job.ticks, end: { state: T.tree(state).hash,
    world: T.tree(save).hash, trace: K.sha(fs.readFileSync(join(base, 'trace.json'))) } }
  return { root, base, row, state, store }
}

test('only the learned network changes the recurring obstacle decision, placebo agrees', async t => {
  const { root, row, base, store } = fixture(t)
  const before = T.tree(base), times = K.fingerprint(base)
  const result = await fork(root, row, probe)
  assert.deepEqual(result, await audit(root, row, probe))
  assert.equal(result.network, K.sha(fs.readFileSync(store.file)))
  assert.deepEqual(result.retained.legs, ['s3'])
  assert.deepEqual(result.reset.legs, [])
  assert.equal(result.reset.start.world, row.end.world)
  const files = T.tree(join(base, 'state')).files
  delete files[result.channel]
  assert.deepEqual(T.tree(join(root, 'contrast/reset/state')).files, files)
  const placebo = await fork(root, row, probe, true)
  assert.deepEqual(placebo.retained, placebo.reset)
  assert.deepEqual(placebo.retained, result.retained)
  await assert.rejects(fork(root, row, probe), /EEXIST/)
  assert.deepEqual(T.tree(base), before)
  assert.deepEqual(K.fingerprint(base), times)
})

test('invalid source identity, unplayed origin and unusable routes fail even with matching hashes', async t => {
  const { root, row, state, store } = fixture(t)
  await assert.rejects(fork(root, { ...row, job: T.schedule()[0] }, probe), /played retained/)
  write(join(state, 'profile.json'), { name: 'another' })
  row.end.state = T.tree(state).hash
  await assert.rejects(fork(root, row, probe), /wrong study profile/)
  write(join(state, 'profile.json'), { name: 'OzoGo444' })
  for (const patch of [{ player: 'other' }, { world: { id: 'other' } }, { v: 999 }]) {
    write(store.file, { ...store.data, ...patch })
    row.end.state = T.tree(state).hash
    await assert.rejects(fork(root, row, probe), /travel identity/)
    assert.ok(fs.existsSync(store.file))
  }
  write(store.file, store.data)
  write(store.file + '.bak', store.data)
  row.end.state = T.tree(state).hash
  await assert.rejects(fork(root, row, probe))
  fs.unlinkSync(store.file + '.bak')
  for (const segments of [{}, Object.fromEntries(Object.entries(store.data.segments).map(([id, s]) => [id, { ...s, dead: true }]))]) {
    write(store.file, { ...store.data, segments })
    row.end.state = T.tree(state).hash
    await assert.rejects(fork(root, row, probe, !!Object.keys(segments).length), /usable verified/)
  }
})

test('audit rejects injection, ordinary state drift, changed inventory, empty directories and source drift', async t => {
  const { root, row, base, store } = fixture(t)
  const { channel } = await fork(root, row, probe)
  const pair = join(root, 'contrast')
  for (const file of ['reset/state/' + channel, 'retained/state/' + channel, 'reset/state/goals.json',
    'reset/world/' + inventory, 'retained/state/extra']) {
    const path = join(pair, file), original = fs.existsSync(path) && fs.readFileSync(path)
    fs.writeFileSync(path, file.startsWith('reset/state/memory') ? fs.readFileSync(store.file) : 'changed')
    await assert.rejects(audit(root, row, probe), /drift/)
    if (original) fs.writeFileSync(path, original)
    else fs.unlinkSync(path)
  }
  const extra = join(pair, 'reset/state/extra')
  fs.mkdirSync(extra)
  await assert.rejects(audit(root, row, probe), /state drift/)
  fs.rmdirSync(extra)
  fs.appendFileSync(join(base, 'trace.json'), ' ')
  await assert.rejects(audit(root, row, probe), /checkpoint damaged/)
})

test('refuse junctions and hard links, including byte-identical cross-arm aliases', async t => {
  const { root, row, state } = fixture(t)
  const alias = join(root, 'linked-root')
  fs.symlinkSync(join(root, 'try-2'), alias, 'junction')
  await assert.rejects(fork(alias, row, probe), /linked checkpoint path/)
  fs.unlinkSync(alias)
  const link = join(state, 'alias')
  fs.symlinkSync(join(root, 'try-2/world'), link, 'junction')
  await assert.rejects(fork(root, row, probe), /unsafe tree/)
  fs.unlinkSync(link)
  await fork(root, row, probe)
  const file = join(root, 'contrast/reset/state/goals.json')
  fs.unlinkSync(file)
  fs.linkSync(join(root, 'contrast/retained/state/goals.json'), file)
  await assert.rejects(audit(root, row, probe), /hard link/)
})
