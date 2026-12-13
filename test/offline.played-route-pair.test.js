'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join } = require('node:path')
const K = require('../tools/offline/lib/experience-fork')
const T = require('../tools/offline/lib/learning-trial')
const { fork, audit } = require('../tools/offline/lib/played-route-pair')
const { fixture, probe, inventory, write } = require('../tools/offline/lib/synthetic-route-checkpoint')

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
