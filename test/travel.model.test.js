// The travel network model (issue #449): journeys become directed segments with time, reliability and supplies; status, invalidation and isolation.
// Fixtures only: a fake clock, polylines, temp folders.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const H = require('./travel.helpers')
const { openStore, fileFor } = require('../brain/nav/travel/store')

const A = [0, 64, 0], B = [100, 64, 0], C = [100, 64, 100]

test('a walked journey becomes a directed segment with time, reliability and the food it cost', () => {
  const { net } = H.open()
  const r = net.recordJourney(H.journey([A, B], { from: 'home', to: 'farm', foodDrop: 2 }))
  assert.equal(r.ok, true)
  const [s] = net.segments()
  assert.equal(s.mode, 'walk')
  assert.equal(net.node(s.a).name, 'home'); assert.equal(net.node(s.b).name, 'farm')
  assert.ok(s.ticks > 400 && s.ticks < 520, 'about 100 blocks at 4.65 ticks per block: ' + s.ticks)
  assert.ok(s.secs > 20 && s.secs < 26, 'seconds ' + s.secs)
  assert.equal(s.supplies.food, 2)
  assert.equal(net.status(s), 'scouted')
  assert.equal(net.reliability(s), 0.67)
  assert.ok(s.length >= 99 && s.length <= 101)
})

test('walking the same line again updates the segment; the other way is a different directed segment', () => {
  const { net } = H.open()
  net.recordJourney(H.journey([A, B])); net.recordJourney(H.journey([A, B]))
  assert.equal(net.segments().length, 1, 'no copy')
  const s = net.segments()[0]
  assert.equal(s.ok, 2); assert.equal(net.status(s), 'verified'); assert.equal(s.verifiedBy, 'repeat')
  net.recordJourney(H.journey([B, A]))
  assert.equal(net.segments().length, 2)
  const back = net.segments().find(x => x.a === s.b)
  assert.equal(back.b, s.a)
  assert.equal(back.verified, true, 'a clean walk back verifies the way back too (round trip)')
})

test('one walk and a walk back verify both directions; one walk alone does not', () => {
  const { net } = H.open()
  net.recordJourney(H.journey([A, B]))
  assert.equal(net.segments()[0].verified, false)
  net.recordJourney(H.journey([B, A]))
  assert.deepEqual(net.segments().map(s => s.verifiedBy), ['round-trip', 'round-trip'])
})

test('a faster clean walk becomes the line to follow once the route is known', () => {
  const { net } = H.open()
  net.recordJourney(H.journey([A, B], { tpb: 5 })); net.recordJourney(H.journey([A, B], { tpb: 5 })); net.recordJourney(H.journey([A, [50, 64, 2], B], { tpb: 4 }))
  const s = net.segments()[0]
  assert.equal(s.ok, 3)
  assert.ok(s.fast && s.fast.ticks < s.ticks, 'fastest ' + JSON.stringify(s.fast && s.fast.ticks) + ' vs mean ' + s.ticks)
})

test('what must not be learned: a teleport, a short hop, edited ground, another dimension', () => {
  const { net, store } = H.open()
  const jump = H.journey([A, [50, 64, 0]]); jump.samples.push({ x: 400, y: 64, z: 0, tk: jump.samples.at(-1).tk + 10, t: 0, mode: 'walk' })
  assert.equal(net.recordJourney(jump).why, 'jump')
  assert.equal(net.recordJourney(H.journey([A, [10, 64, 0]])).why, 'tooShort')
  assert.equal(net.recordJourney({ ...H.journey([A, B]), edited: true }).why, 'edited')
  assert.equal(net.recordJourney({ ...H.journey([A, B]), dim: 'the_nether' }).why, 'otherDim')
  assert.equal(net.recordJourney({ dim: 'overworld', samples: [] }).why, 'invalid')
  assert.equal(net.segments().length, 0); assert.equal(net.nodes().length, 0)
  assert.deepEqual([store.data.rejected.jump, store.data.rejected.tooShort, store.data.rejected.edited, store.data.rejected.otherDim], [1, 1, 1, 1])
})

test('stairs and a boat are their own segments; the boat needs a boat, the walk does not', () => {
  const { net } = H.open()
  // walk 40 blocks, climb 6 blocks of stairs (+6 y), walk 30, row 60 blocks across water
  const pts = [[0, 64, 0], [40, 64, 0], [48, 70, 0], [80, 70, 0], [140, 70, 0]]
  const mode = (i, p) => (p[0] > 40 && p[0] < 48 ? 'stairs' : p[0] > 80 ? 'boat' : 'walk')
  net.recordJourney(H.journey(pts, { mode, from: 'home', to: 'island', foodDrop: 3 }))
  const modes = net.segments().map(s => s.mode)
  assert.deepEqual(modes, ['walk', 'stairs', 'walk', 'boat'])
  const stairs = net.segments().find(s => s.mode === 'stairs')
  assert.ok(Math.abs(P(stairs.points.at(-1)).y - P(stairs.points[0]).y) >= 4, "it climbed")
  const boat = net.segments().find(s => s.mode === 'boat')
  assert.deepEqual(boat.supplies.items, { boat: 1 })
  assert.deepEqual(net.segments().filter(s => s.mode !== 'boat').map(s => s.supplies.items), [{}, {}, {}])
  assert.equal(net.node(boat.a).kind, 'dock'); assert.equal(net.node(boat.b).kind, 'dock')
  assert.ok(net.segments().reduce((n, s) => n + s.supplies.food, 0) <= 3.01 && net.segments().reduce((n, s) => n + s.supplies.food, 0) >= 2.9, 'the food is shared out over the legs')
})
const P = (a) => ({ x: a[0], y: a[1], z: a[2] })

test('a stairs run that climbs nothing, or a puddle crossed in a boat, is just part of the walk', () => {
  const { net } = H.open()
  net.recordJourney(H.journey([A, [30, 64, 0], [34, 64, 0], B], { mode: (i, p) => (p[0] > 30 && p[0] < 34 ? 'stairs' : p[0] > 60 && p[0] < 66 ? 'boat' : 'walk') }))
  assert.deepEqual(net.segments().map(s => s.mode), ['walk'])
})

test('a failed leg is invalidated at once, with a cool-down that doubles, and dies after three strikes', () => {
  const { net, c } = H.open()
  net.recordJourney(H.journey([A, B])); net.recordJourney(H.journey([A, B]))
  const s = net.segments()[0]
  assert.equal(net.usable(s).ok, true)
  net.noteWalk(s.id, { ok: false, reason: 'no path', cell: { x: 50, y: 64, z: 0 } })
  assert.equal(net.status(s), 'blocked'); assert.equal(net.usable(s).why, 'blocked')
  assert.equal(s.fail, 1); assert.ok(net.reliability(s) < 0.75)
  c.adv(11 * 60000)
  assert.deepEqual([net.usable(s).ok, net.usable(s).retest], [true, true], 'after the cool-down it may be tried once')
  net.noteWalk(s.id, { ok: false, reason: 'stuck', cell: { x: 50, y: 64, z: 0 } })
  assert.equal(s.blocked.until - s.blocked.at, 20 * 60000, 'the second strike doubles it')
  c.adv(21 * 60000)
  net.noteWalk(s.id, { ok: false, reason: 'stuck', cell: { x: 50, y: 64, z: 0 } })
  assert.equal(net.status(s), 'dead'); c.adv(10 * 3600000)
  assert.equal(net.usable(s).why, 'dead', 'time does not revive a dead segment')
  // walking the line again by itself, to the end, does
  net.recordJourney(H.journey([A, B]))
  assert.equal(net.status(s), 'verified'); assert.equal(s.strikes, 0)
})

test('a success after a retest clears the block', () => {
  const { net, c } = H.open()
  net.recordJourney(H.journey([A, B])); net.recordJourney(H.journey([A, B]))
  const s = net.segments()[0]
  net.noteWalk(s.id, { ok: false, reason: 'timeout' }); c.adv(11 * 60000)
  net.noteWalk(s.id, { ok: true, ticks: 480, ms: 24000 })
  assert.equal(net.status(s), 'verified'); assert.equal(s.blocked, null)
})

test('a block on a cell blocks every segment through it, both directions, and nothing else', () => {
  const { net } = H.open()
  net.recordJourney(H.journey([A, B])); net.recordJourney(H.journey([B, A]))
  net.recordJourney(H.journey([[100, 64, 0], C]))
  const ab = net.segments().find(s => s.a !== s.b && net.node(s.a).x === 0 && net.node(s.b).x === 100)
  net.noteWalk(ab.id, { ok: false, reason: 'blocked by a wall', cell: { x: 50, y: 64, z: 0 } })
  const st = net.segments().map(s => [net.node(s.a).x + ',' + net.node(s.a).z + '>' + net.node(s.b).x + ',' + net.node(s.b).z, net.status(s)])
  assert.deepEqual(st.filter(([, s]) => s === 'blocked').map(([k]) => k).sort(), ['0,0>100,0', '100,0>0,0'])
  assert.equal(net.segments().find(s => s.mode === 'walk' && net.node(s.b).z === 100).blocked, null)
  assert.equal(ab.strikes, 1, 'the failing leg is struck once, not once for itself and once for the shared cause')
})

test('a death on a route blocks what passes within 6 blocks of it', () => {
  const { net } = H.open()
  net.recordJourney(H.journey([A, B])); net.recordJourney(H.journey([A, B]))
  const hit = net.incident({ x: 40, y: 64, z: 5 }, 'death')
  assert.equal(hit.length, 1); assert.equal(net.status(net.segments()[0]), 'blocked'); assert.equal(net.segments()[0].blocked.reason, 'death')
})

test('old lines are discounted, then expire', () => {
  const { net, c } = H.open()
  net.recordJourney(H.journey([A, B])); net.recordJourney(H.journey([A, B]))
  const s = net.segments()[0], fresh = net.reliability(s)
  c.adv(15 * 86400000)
  assert.ok(net.reliability(s) < fresh); assert.equal(net.usable(s).stale, true)
  c.adv(50 * 86400000)
  assert.equal(net.usable(s).why, 'expired')
})

test('obstacles are counted per place pair; two failed routes in a row cool the pair for 30 minutes', () => {
  const { net, c } = H.open()
  const from = { x: 0, y: 64, z: 0 }, to = { x: 100, y: 64, z: 0 }
  assert.equal(net.noteObstacle({ from, to, err: 'no path' }), 1)
  assert.equal(net.noteObstacle({ from: { x: 3, y: 64, z: 2 }, to: { x: 104, y: 64, z: 1 }, err: 'no path' }), 2, 'nearby ends are the same obstacle')
  assert.equal(net.noteObstacle({ from, to: { x: 300, y: 64, z: 0 } }), 1, 'another destination is another obstacle')
  net.obstacleTried(from, to, false); assert.equal(net.obstacleCool(from, to), 0)
  net.obstacleTried(from, to, false); assert.ok(net.obstacleCool(from, to) > 29 * 60000)
  c.adv(31 * 60000); assert.equal(net.obstacleCool(from, to), 0)
  net.obstacleTried(from, to, true); assert.equal(net.data.obstacles[Object.keys(net.data.obstacles)[0]].fails, 0)
})

test('the caps hold: the weakest segments go first, a verified well-walked one stays', () => {
  const { net } = H.open({ cfg: { caps: { segments: 5, nodes: 300 } } })
  const strong = [[0, 64, 0], [100, 64, 0]]
  for (let i = 0; i < 4; i++) net.recordJourney(H.journey(strong))
  for (let i = 1; i <= 8; i++) { net.recordJourney(H.journey([[0, 64, i * 40], [100, 64, i * 40]])) }
  assert.ok(net.segments().length <= 5, 'segments ' + net.segments().length)
  assert.ok(net.segments().some(s => s.ok === 4 && s.verified), 'the walked-four-times segment survived')
  assert.ok(net.segments().every(s => net.node(s.a) && net.node(s.b)), 'no dangling nodes')
})

// ---------------------------------------------------------------- persistence and isolation
test('the network survives a restart: the same file, the same segments', () => {
  const dir = H.tmp('travel-')
  const one = H.open({ dir })
  one.net.recordJourney(H.journey([A, B], { from: 'home', to: 'farm' })); one.net.recordJourney(H.journey([A, B]))
  const two = H.open({ dir, c: one.c })
  assert.equal(two.store.status.loaded, 'ok')
  assert.deepEqual(two.net.segments().map(s => [s.ok, s.verified]), [[2, true]])
  assert.equal(two.net.byName('home').x, 0)
  assert.ok(fs.existsSync(path.join(dir, fileFor('', H.WORLD.id, 'ozogo444').replace(/^[\\/]+/, ''))), 'the file is named travel-network.json under world/player')
  assert.equal(path.basename(two.store.file), 'travel-network.json')
})

test('two worlds with the same coordinates, and two players in one world, never share a network', () => {
  const dir = H.tmp('travel-')
  const a = H.open({ dir, world: { id: 'world-a-1' } }), b = H.open({ dir, world: { id: 'world-b-2' } }), c2 = H.open({ dir, world: { id: 'world-a-1' }, player: 'smeo444' })
  a.net.recordJourney(H.journey([A, B], { from: 'home' }))
  assert.equal(b.net.segments().length, 0); assert.equal(c2.net.segments().length, 0)
  assert.equal(new Set([a.store.file, b.store.file, c2.store.file]).size, 3)
  const again = H.open({ dir, world: { id: 'world-a-1' } })
  assert.equal(again.net.segments().length, 1, 'the same world and player find it again')
})

test('a copied file with another header is set aside, never merged; a torn file starts empty; a newer file is read-only', () => {
  const dir = H.tmp('travel-')
  const a = H.open({ dir, world: { id: 'world-a-1' } })
  a.net.recordJourney(H.journey([A, B]))
  const bFile = fileFor(dir, 'world-b-2', 'ozogo444')
  fs.mkdirSync(path.dirname(bFile), { recursive: true }); fs.copyFileSync(a.store.file, bFile)       // one world's folder copied over another's
  const b = H.open({ dir, world: { id: 'world-b-2' } })
  assert.equal(b.net.segments().length, 0); assert.equal(b.store.status.quarantined.why, 'identity-mismatch')
  fs.writeFileSync(bFile, '{"kind":"travel-net'); const t = H.open({ dir, world: { id: 'world-b-2' } })
  assert.equal(t.net.segments().length, 0)
  const data = JSON.parse(fs.readFileSync(a.store.file, 'utf8')); data.v = 99; data.segments = { s1: { ...Object.values(data.segments)[0] } }
  fs.writeFileSync(a.store.file, JSON.stringify(data))
  const n = H.open({ dir, world: { id: 'world-a-1' } })
  assert.equal(n.store.status.readOnly, true)
  const before = fs.readFileSync(a.store.file, 'utf8')
  n.net.recordJourney(H.journey([A, C]))
  assert.equal(fs.readFileSync(a.store.file, 'utf8'), before, 'a newer file is never written over')
})

test('ids cannot leave the folder and "unknown" is not an identity', () => {
  const dir = H.tmp('travel-')
  const f = fileFor(dir, '../../etc', '../x')
  assert.ok(path.resolve(f).startsWith(path.resolve(dir)), f)
  const { attach } = require('../brain/nav/travel')
  const r = attach({ api: { profile: { get: () => ({ name: 'ozo' }) }, statePath: (n) => path.join(dir, n) }, bot: { username: 'x' }, nav: {}, goals: {}, dir, env: {} })
  assert.equal(r.net, null); assert.equal(r.reason, 'no-world-identity')
  const r2 = attach({ api: { worldId: 'unknown', profile: { get: () => ({ name: 'ozo' }) }, statePath: (n) => path.join(dir, n) }, bot: {}, nav: {}, goals: {}, dir, env: {} })
  assert.equal(r2.net, null)
})
