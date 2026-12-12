'use strict'
// Read only the archived observations. No server, libraries or original workspace required.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const hash = data => require('node:crypto').createHash('sha256').update(data).digest('hex')
const read = f => fs.readFileSync(path.join(__dirname, f))
const json = f => JSON.parse(read(f + '.json'))
const runs = json('runs')
const fork = json('fork')
assert.ok(json('audit').ok)
assert.equal(fork.freshTreeHash, fork.arms.reset.stateTreeHash)
assert.equal(fork.learned.count, 1)
assert.equal(fork.arms.reset.worldTreeHash, fork.arms.retained.worldTreeHash)
assert.equal(fork.source.provenance.scenario, 'route-pocket-v1')
const net = json('travel-network')
const trace = name => read(name + '.jsonl').toString().trim().split('\n').map(s => JSON.parse(s))
const near = ([x, y, z], X, Z) => Math.hypot(x - X - 0.5, z - Z - 0.5) <= 2 && Math.abs(y - 64) < 0.25
const west = e => e.kind === 'sample' && e.during && e.pos[0] < -180 && e.pos[2] < -32
for (const name of ['reset-1', 'reset-2', 'training', 'retained', 'reset']) {
  const r = runs[name], t = trace(name), ready = t[0]
  assert.equal(r.status, 'completed')
  assert.equal(r.build.commit, '37f76e95de432e8bd27cb2824168b090ff8b9c1f')
  assert.equal(r.build.digest, runs.training.build.digest)
  assert.equal(r.build.digestAfter, r.build.digest)
  assert.deepEqual(r.start.inventory, { bread: 8 })
  assert.ok(near(r.start.pos, -28, 0))
  assert.equal(ready.world, runs.training.start.worldId)
  assert.equal(ready.player, runs.training.start.player)
  assert.ok(!t.some(e => ['died', 'rule-breach'].includes(e.kind)))
  const decisions = t.filter(e => e.kind === 'decision')
  assert.equal(decisions.length, 1)
  const d = decisions[0]
  assert.equal(t.find(e => e.kind === 'settled' && e.n === 1).err, d.plain)
  assert.equal(d.plain, 'no path')
  assert.ok(t.some(e => e.kind === 'sample' && e.during && e.t < d.t))
  if (name !== 'retained') {
    assert.deepEqual(ready.routes, {})
    assert.deepEqual(ready.obstacles, {})
    assert.deepEqual(Object.keys(r.start.files).sort(), ['goals.json', 'profile.json', 'strategy.md', 'zone.json'])
    assert.deepEqual(r.start.files, runs['reset-1'].start.files)
    assert.equal(r.start.stateTreeHash, runs['reset-1'].start.stateTreeHash)
    assert.equal(d.prior, 0)
    assert.equal(d.hits, 1)
    assert.equal(d.stats.notRecurring, 1)
    assert.ok(!t.some(e => e.kind === 'goal' || e.kind === 'memory-used' || e.stage === 'vertex'))
    assert.ok(!near(t.find(e => e.kind === 'sample' && !e.during).pos, 28, 0))
  }
  if (name === 'training') {
    const targets = t.filter(e => e.target && e.kind === 'sample')
    const survey = [[-100, 0], [-186, 0], [-186, -39], [-100, -39], [-10, -39], [28, 0]]
    assert.deepEqual(targets.map(e => [e.target.x, e.target.z]), [...survey, ...survey.slice(0, -1).reverse(), [-28, 0]])
    for (const e of targets) assert.ok(near(e.pos, e.target.x, e.target.z))
    for (const action of ['train', 'return']) assert.ok(t.some(e => e.action === action && west(e)))
  }
  if (name === 'retained' || name === 'reset') {
    assert.equal(r.start.stateTreeHash, fork.arms[name].stateTreeHash)
    assert.equal(r.start.stateTreeHash, r.harness.stateTreeHashBeforeRun)
    assert.equal(r.start.worldKey, fork.expected.worldKey)
    assert.equal(r.start.worldKey, 'world:' + r.harness.worldTreeHashBeforeRun)
    assert.deepEqual(r.start.pos, runs.reset.start.pos)
    assert.equal(r.limitSeconds, 480)
  }
  console.log(name, r.seconds.toFixed(2), 's,', t.filter(e => e.kind === 'sample').length, 'positions, hits', d.hits)
}

const t = trace('retained')
assert.deepEqual(t[0].obstacles, net.obstacles)
const trainedHash = hash(JSON.stringify(net))
assert.deepEqual(fork.learned.shas, [trainedHash])
assert.ok(Object.values(runs.retained.start.files).includes(trainedHash))
assert.ok(!Object.values(runs.reset.start.files).includes(trainedHash))
const after = json('retained-after')
assert.deepEqual(json('reset-after').segments, {})
const keys = runs.training.verified
assert.equal(keys.length, 6)
const expected = []
let prev
for (const key of keys) {
  const s = Object.values(net.segments).find(s => hash(JSON.stringify([s.mode, s.points])) === key)
  assert.ok(s.verified && s.verifiedBy === 'round-trip' && s.ok === 1)
  assert.equal(after.segments[s.id].ok, s.ok + 1)
  if (prev) assert.equal(prev.b, s.a)
  prev = s
  assert.equal(t[0].routes[s.id].line, JSON.stringify(s.points))
  const vertices = []
  for (const p of s.points) {
    if (!vertices.length || Math.hypot(...p.map((x, i) => x - vertices.at(-1)[i])) >= 6) vertices.push(p)
  }
  if (vertices.at(-1) !== s.points.at(-1)) vertices.push(s.points.at(-1))
  vertices.forEach((p, i) => expected.push([key, i + 1, vertices.length, p.map(Math.floor)]))
}
const v = t.filter(e => e.stage === 'vertex')
assert.deepEqual(v.map(e => [e.key, e.index, e.total, e.waypoint]), expected)
assert.deepEqual(t.filter(e => e.kind === 'memory-used').map(e => [e.n, e.key, e.waypoint]), v.map(e => [e.n, e.key, e.waypoint]))
for (const e of v) assert.ok(t.some(s => s.kind === 'settled' && s.n === e.n && s.ok && s.t >= e.t))
const d = t.find(e => e.kind === 'decision')
assert.equal(d.prior, 1)
assert.equal(d.hits, 2)
assert.equal(d.via, 'verified-route')
assert.ok(t.some(e => west(e) && e.t > v[0].t && e.t < d.t))
assert.ok(t.some(e => e.kind === 'done' && e.ok && e.via === d.via))
assert.ok(t.some(e => e.kind === 'goal' && e.source === 'RCON Pos' && e.t < 480 && near(e.pos, 28, 0)))
console.log('Verified', v.length, 'vertex dispatches and server arrival')
