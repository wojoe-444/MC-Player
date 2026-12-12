// Fixtures for the travel network tests (issue #449): a fake clock, temp folders, journeys built from polylines, a small map of named places. No server, no network, no live data.
const { tmp, clock } = require('./worldmem.helpers')
const { openStore } = require('../brain/nav/travel/store')
const { createNetwork } = require('../brain/nav/travel/model')

const WORLD = { id: 'travel-test-world-a' }

function open({ dir = null, world = WORLD, player = 'ozogo444', c = clock(), cfg = {} } = {}) {
  const store = openStore({ dir, world, player, now: c.now })
  const net = createNetwork({ store, now: c.now, cfg })
  return { net, store, c }
}

// a walk along a polyline as the recorder would sample it: one sample every `step` blocks, `tpb` game ticks per block. mode: a name, or fn(index, point) -> name
function samples(points, { step = 2, tpb = 4.65, mode = 'walk', tk0 = 0 } = {}) {
  const out = []
  let tk = tk0, idx = 0
  const push = (p) => { out.push({ x: p[0], y: p[1], z: p[2], tk: Math.round(tk), t: Math.round(tk * 50), mode: typeof mode === 'function' ? mode(idx, p) : mode }); idx++ }
  push(points[0])
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i]
    const len = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]), n = Math.max(1, Math.round(len / step))
    for (let k = 1; k <= n; k++) { const f = k / n; tk += (len / n) * tpb; push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f]) }
  }
  return out
}
const journey = (points, o = {}) => ({ dim: 'overworld', samples: samples(points, o), from: o.from || null, to: o.to || null, startTod: o.startTod != null ? o.startTod : 1000, supplies: { foodDrop: o.foodDrop || 0 } })

// Home - Camp 1 - Camp 2 - Mine on the x axis, 120 / 130 / 100 blocks apart, each walked there and back (a round trip verifies both directions)
const PLACES = { home: [0, 64, 0], camp1: [120, 64, 0], camp2: [250, 64, 10], mine: [350, 64, 10] }
function chainWorld(o = {}) {
  const t = open(o)
  const { net, c } = t
  const names = ['home', 'camp1', 'camp2', 'mine']
  for (let i = 0; i + 1 < names.length; i++) {
    const a = PLACES[names[i]], b = PLACES[names[i + 1]]
    const mid = [(a[0] + b[0]) / 2, 64, (a[2] + b[2]) / 2 + 6]
    net.recordJourney(journey([a, mid, b], { from: names[i], to: names[i + 1], foodDrop: 1 })); c.adv(60000)
    net.recordJourney(journey([b, mid, a], { from: names[i + 1], to: names[i], foodDrop: 1 })); c.adv(60000)
  }
  net.noteCamp({ name: 'camp1', pos: { x: PLACES.camp1[0], y: 64, z: PLACES.camp1[2] }, bed: true, door: true, sig: { solids: 90 } })
  net.noteCamp({ name: 'camp2', pos: { x: PLACES.camp2[0], y: 64, z: PLACES.camp2[2] }, bed: true, door: true, sig: { solids: 90 } })
  return { ...t, ids: Object.fromEntries(names.map(n => [n, net.nearestNode({ x: PLACES[n][0], y: 64, z: PLACES[n][2] }).id])) }
}

module.exports = { open, samples, journey, chainWorld, PLACES, WORLD, tmp, clock }
