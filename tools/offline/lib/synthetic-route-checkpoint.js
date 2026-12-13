'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const { join, dirname } = require('node:path')
const A = require('./agents')
const K = require('./experience-fork')
const T = require('./learning-trial')
const S = require('../../../brain/nav/travel/store')
const { createNetwork } = require('../../../brain/nav/travel/model')

const world = { id: 'campaign:learning470:1' }, player = 'ozogo444'
const probe = { at: 1800000000000, from: { x: 0, y: 64, z: 0 }, to: { x: 80, y: 64, z: 0 },
  bag: { bread: 3 }, daytime: 1000 }
const inventory = 'playerdata/' + A.offlineUuid(A.SINGLE_NAME) + '.dat'
function write(file, value) {
  fs.mkdirSync(dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value))
}
function learn(net) {
  for (const reverse of [false, true]) {
    const samples = Array.from({ length: 41 }, (_, i) => ({
      x: reverse ? 80 - 2 * i : 2 * i, y: 64, z: 0, mode: 'walk', tk: 10 * i, t: 500 * i
    }))
    assert.ok(net.recordJourney({ dim: 'overworld', samples, startTod: 1000, supplies: { foodDrop: 1 } }).ok)
  }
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
  learn(net)
  const job = T.schedule()[1]
  const row = { dir: 'try-2', job, ticks: job.ticks, end: { state: T.tree(state).hash,
    world: T.tree(save).hash, trace: K.sha(fs.readFileSync(join(base, 'trace.json'))) } }
  return { root, base, row, state, store }
}

module.exports = { fixture, learn, world, player, probe, inventory, write }
