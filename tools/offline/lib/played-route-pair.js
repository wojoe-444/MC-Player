'use strict'
// Development fixture only. No study discovery, ledger writes, launch or scoring.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { join } = path
const A = require('./agents')
const F = require('./campaign-fs')
const K = require('./experience-fork')
const T = require('./learning-trial')
const S = require('../../../brain/nav/travel/store')
const { createNetwork } = require('../../../brain/nav/travel/model')
const { createUse } = require('../../../brain/nav/travel/use')

const world = { id: 'campaign:learning470:1' }, player = 'ozogo444'
const channel = S.fileFor('memory/travel', world.id, player).split(path.sep).join('/')
const playerFile = 'playerdata/' + A.offlineUuid(A.SINGLE_NAME) + '.dat'
const arms = ['retained', 'reset']

function privateTree(dir) {
  assert.ok(fs.lstatSync(dir).isDirectory(), 'expected private directory')
  const walk = F.walk(dir)
  assert.deepEqual(walk.problems, [], 'unsafe tree')
  for (const f of walk.files) assert.equal(fs.lstatSync(join(dir, f.rel)).nlink, 1, 'hard link')
  return walk
}

function source(root, row) {
  assert.match(row.dir, /^try-\d+$/)
  const job = T.schedule().find(j => j.id === row.job.id && j.kind === 'campaign' && j.arm === 'retained')
  assert.ok(job && Number.isSafeInteger(row.ticks) && row.ticks >= job.ticks, 'expected played retained checkpoint')
  assert.deepEqual(row.job, job)
  for (let dir = path.resolve(root); ; dir = path.dirname(dir)) {
    assert.ok(fs.lstatSync(dir).isDirectory(), 'linked checkpoint path')
    if (dir === path.dirname(dir)) break
  }
  const base = join(root, row.dir)
  privateTree(base)
  const cp = T.checkpoint(root, row)
  const state = T.tree(cp.state), save = T.tree(cp.world)
  assert.equal(A.playerOf(cp.state), player, 'wrong study profile')
  const map = A.memorySummary(cp.state, world.id, player)
  assert.ok(map.present && map.worldOk && map.playerOk && map.files === 1, 'wrong world memory')
  assert.ok(save.files['level.dat'] && save.files[playerFile], 'missing solo save')
  assert.deepEqual(Object.keys(save.files).filter(f => /^playerdata\/.*\.dat$/i.test(f)), [playerFile])
  assert.deepEqual(Object.keys(state.files).filter(f => /^memory\/travel\/|(^|\/)travel-network\.json/i.test(f)), [channel])
  const data = JSON.parse(fs.readFileSync(join(cp.state, channel), 'utf8'))
  assert.ok(data.kind === S.KIND && data.v === S.VERSION && data.world?.id === world.id && data.player === player,
    'wrong travel identity or version')
  return { ...cp, fingerprint: K.fingerprint(base), hash: T.tree(base).hash, network: state.files[channel] }
}

// prefer records failures even in shadow mode. Give it a detached store with no disk writer.
async function decision(state, { from, to, at, bag, daytime }, keep) {
  const now = () => at
  const disk = S.openStore({ dir: join(state, 'memory/travel'), world, player, now })
  assert.equal(disk.status.loaded, keep ? 'ok' : 'new')
  const store = S.openStore({ world, player, now })
  store.data = disk.data
  const net = createNetwork({ store, now })
  const use = createUse({ net, now, mode: () => 'shadow', bot: { entity: { position: from } },
    bag: () => bag, tod: () => daytime })
  for (let i = 0; i < 2; i++) await use.prefer({ target: to, plain: { err: 'no path' } })
  const { last, noRoute, shadow } = use.stats
  if (!keep) {
    assert.ok(!shadow && noRoute === 1 && net.segments().length === 0, 'reset leaked routes')
    return []
  }
  assert.ok(shadow && last.legs?.length, 'no usable verified route')
  for (const id of last.legs) {
    const s = store.data.segments[id]
    assert.ok(s.id === id && s.verified === true && s.points.length >= 2 &&
      s.points.every(p => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite)), 'invalid route geometry')
  }
  return last.legs
}

async function audit(root, row, probe, placebo = false) {
  root = path.resolve(root)
  assert.equal(typeof placebo, 'boolean')
  assert.ok(Number.isSafeInteger(probe.at) && probe.at > 0)
  const cp = source(root, row)
  const pair = join(root, placebo ? 'placebo' : 'contrast')
  privateTree(pair)
  assert.deepEqual(fs.readdirSync(pair).sort(), arms.slice().sort())
  const evidence = { placebo, channel, network: cp.network, source: cp.hash, probe: structuredClone(probe) }
  // Use the study digest including empty directories. Exclude exactly one file.
  const without = K.treeHash(cp.state, { exclude: [new RegExp('^' + channel.replaceAll('.', '\\.') + '$')] })
  for (const arm of arms) {
    const dir = join(pair, arm), state = join(dir, 'state')
    assert.deepEqual(fs.readdirSync(dir).sort(), ['state', 'world'])
    const keep = placebo || arm === 'retained'
    const start = { world: T.tree(join(dir, 'world')).hash, state: T.tree(state).hash }
    assert.equal(start.world, row.end.world, 'world drift')
    assert.equal(start.state, keep ? row.end.state : without.hash, 'state drift')
    const legs = await decision(state, probe, keep)
    assert.equal(T.tree(state).hash, start.state)
    evidence[arm] = { start, legs }
  }
  assert.deepEqual(source(root, row), cp, 'source drift')
  return evidence
}

async function fork(root, row, probe, placebo = false) {
  root = path.resolve(root)
  assert.equal(typeof placebo, 'boolean')
  const cp = source(root, row)
  const pair = join(root, placebo ? 'placebo' : 'contrast')
  fs.mkdirSync(pair)
  for (const arm of arms) {
    const dir = join(pair, arm)
    fs.mkdirSync(dir)
    fs.cpSync(cp.world, join(dir, 'world'), { recursive: true })
    const omit = !placebo && arm === 'reset' ? join(cp.state, channel) : null
    fs.cpSync(cp.state, join(dir, 'state'), { recursive: true, filter: file => file !== omit })
  }
  const result = await audit(root, row, probe, placebo)
  assert.deepEqual(source(root, row), cp, 'source drift')
  return result
}

module.exports = { fork, audit }
