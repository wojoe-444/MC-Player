// brain/expansion/plan.js: the corridor and dig order, torch cover, refusals, the safety check before every dig and verification (pure, no bot).
const test = require('node:test')
const assert = require('node:assert/strict')
const P = require('../brain/expansion/plan')

const C = require('../brain/expansion/config.json')
const HOME = { box: P.normBox({ x1: 0, y1: 60, z1: 0, x2: 4, y2: 62, z2: 4 }) }
const plan = (room, home = HOME, c = C) => P.makePlan({ home, room }, c)

// a tiny world: solid stone everywhere, open where told
function W(open = [], blocks = {}) {
  const o = new Set(open)
  return (x, y, z) => {
    const k = `${x},${y},${z}`
    if (blocks[k] !== undefined) return blocks[k] === null ? null : { name: blocks[k], props: {} }
    if (o.has(k) || (x >= 0 && x <= 4 && y >= 60 && y <= 62 && z >= 0 && z <= 4)) return { name: 'air', props: {} }
    return { name: 'stone', props: {} }
  }
}

test('plan: a straight corridor from the home cell nearest the room, then the room breadth-first, each column dug from an open neighbour', () => {
  const r = plan({ x1: 8, y: 60, z1: 0, x2: 12, z2: 4, h: 3 })
  assert.ok(r.ok, r.why)
  const p = r.plan
  assert.deepEqual(p.home.door, { x: 4, z: 2 })
  assert.deepEqual(p.corridor, [{ x: 5, z: 2 }, { x: 6, z: 2 }, { x: 7, z: 2 }])
  assert.equal(p.columns.length, 3 + 25)
  assert.deepEqual(p.columns.slice(0, 3).map(c => c.h), [2, 2, 2], 'the corridor is 2 tall')
  assert.ok(p.columns.slice(3).every(c => c.h === 3 && c.part === 'room'))
  const seen = new Set(['4,2'])
  for (const c of p.columns) {
    assert.ok(seen.has(`${c.parent.x},${c.parent.z}`), `${c.k} is dug from an already open column`)
    assert.equal(Math.abs(c.parent.x - c.x) + Math.abs(c.parent.z - c.z), 1)
    seen.add(c.k)
  }
  assert.deepEqual(p.home.anchor, [2, 60, 2])
  assert.equal(p.id, 'room-8.60.0')
})

test('plan: a room off to the side gets an L corridor that stays outside both rooms', () => {
  const r = plan({ x1: 9, y: 60, z1: 8, x2: 11, z2: 10, h: 2 })
  assert.ok(r.ok, r.why)
  const p = r.plan
  assert.deepEqual(p.home.door, { x: 4, z: 4 })
  assert.equal(p.corridor.length, 5 + 3, 'east 5 to x 9, then south 3 to the room edge')
  for (const c of p.corridor) assert.ok(!(c.x >= 0 && c.x <= 4 && c.z >= 0 && c.z <= 4) && !(c.x >= 9 && c.x <= 11 && c.z >= 8 && c.z <= 10))
})

test('torches: every floor cell lit to minLight through the plan\'s own cells; a long corridor needs more than one', () => {
  const p = plan({ x1: 8, y: 60, z1: 0, x2: 12, z2: 4, h: 3 }).plan
  assert.equal(p.torches.length, 1)
  const long = plan({ x1: 22, y: 60, z1: 1, x2: 24, z2: 3, h: 2 }).plan
  assert.equal(long.corridor.length, 17)
  assert.ok(long.torches.length >= 2)
  const reach = P.TORCH_LIGHT - C.minLight
  // every column within `reach` steps (along the plan) of a torch
  const idx = new Map(long.columns.map(c => [c.k, c]))
  for (const c of long.columns) {
    const d = new Map([[c.k, 0]]), q = [c]
    let lit = false
    while (q.length && !lit) { const cur = q.shift(); if (long.torches.some(t => t.k === cur.k)) { lit = true; break } const n = d.get(cur.k); if (n >= reach) continue; for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const nb = idx.get(`${cur.x + dx},${cur.z + dz}`); if (nb && !d.has(nb.k)) { d.set(nb.k, n + 1); q.push(nb) } } }
    assert.ok(lit, `${c.k} is lit`)
  }
})

test('plan refusals: no home, wrong floor, overlap, too tall, too big, too far', () => {
  assert.match(P.makePlan({ home: null, room: { x1: 8, y: 60, z1: 0, x2: 9, z2: 1 } }, C).why, /home chamber/)
  assert.match(plan({ x1: 8, y: 61, z1: 0, x2: 9, z2: 1 }).why, /home floor/)
  assert.match(plan({ x1: 3, y: 60, z1: 0, x2: 9, z2: 1 }).why, /overlaps/)
  assert.match(plan({ x1: 8, y: 60, z1: 0, x2: 9, z2: 1, h: 5 }).why, /2 to 4 blocks tall/)
  assert.match(plan({ x1: 8, y: 60, z1: 0, x2: 20, z2: 1 }).why, /at most 9 by 9/)
  assert.match(plan({ x1: 40, y: 60, z1: 0, x2: 42, z2: 1 }).why, /corridor would be 35/)
  assert.equal(plan({ x1: 8, y: 60, z1: 0, x2: 9, z2: 1 }).plan.room.h, C.defaultHeight)
})

test('check before every dig: natural rock only, and it stops before liquid, falling blocks, caves, holes, structures and claimed space', () => {
  const p = plan({ x1: 8, y: 60, z1: 0, x2: 12, z2: 4, h: 3 }).plan
  const opened = new Set()
  const ck = (get, x, y, z, o = {}) => P.checkCell(p, get, x, y, z, { opened, ...o })
  assert.deepEqual(ck(W(), 5, 60, 2), { ok: true }, 'the first corridor block, next to the home chamber')
  assert.equal(ck(W(), 5, 62, 2).why, 'outside the plan', 'the corridor is 2 tall')
  assert.equal(ck(W([], { '5,60,2': 'lava' }), 5, 60, 2).why, 'lava')
  assert.deepEqual(ck(W([], { '5,60,3': 'lava' }), 5, 60, 2), { ok: false, why: 'lava next to it', at: [5, 60, 3] })
  assert.equal(ck(W([], { '5,59,2': 'water' }), 5, 60, 2).why, 'water next to it')
  assert.equal(ck(W([], { '5,60,1': null }), 5, 60, 2).why, 'an unloaded neighbour')
  assert.equal(ck(W([], { '5,61,2': 'gravel' }), 5, 61, 2).why, 'falling gravel')
  assert.equal(ck(W([], { '5,62,2': 'sand' }), 5, 61, 2).why, 'falling sand above it')
  assert.equal(ck(W(['5,60,3']), 5, 60, 2).why, 'open space beyond the wall (a cave)')
  assert.equal(ck(W(['5,59,2']), 5, 60, 2).why, 'a hole under the floor')
  assert.equal(ck(W([], { '9,61,2': 'oak_planks' }), 9, 61, 2).why, 'a structure (oak_planks)')
  assert.equal(ck(W([], { '9,61,-1': 'chest' }), 9, 61, 0).why, 'a structure next to it (chest)')
  assert.deepEqual(ck(W([], { '5,60,1': 'stone_bricks', '5,61,1': 'stone_bricks' }), 5, 60, 2), { ok: true }, 'the home chamber\'s own built shell is not a stop')
  assert.equal(ck(W([], { '8,60,2': 'stone' }), 8, 60, 2, { rules: { noDig: [{ x: 8, z: 2, r: 1 }] } }).why, 'a no-dig zone')
  assert.equal(ck(W(), 8, 60, 2, { rules: { noDig: [{ x: 8, z: 2, r: 1 }], allow: [{ x0: 8, x1: 8, y0: 60, y1: 62, z0: 2, z1: 2, blocks: '^stone$' }] } }).ok, true)
  assert.equal(ck(W(), 8, 60, 2, { foreign: () => 'tree-3' }).why, 'space claimed by tree-3')
  assert.equal(ck(W(), 8, 60, 2, { protectedBoxes: [{ x0: 8, x1: 8, y0: 60, y1: 60, z0: 2, z1: 2 }] }).why, 'a protected box')
  opened.add('5,60,2')
  assert.deepEqual(ck(W(['5,60,2']), 5, 60, 2), { ok: true, done: true }, 'our own opened cell')
})

test('pockets: a closed-in air pocket inside the plan is adopted; one open to a cave stops the dig that would join it', () => {
  const p = plan({ x1: 8, y: 60, z1: 0, x2: 12, z2: 4, h: 3 }).plan
  const closed = W(['10,61,2', '10,62,2'])
  const r = P.checkCell(p, closed, 10, 61, 2, { opened: new Set() })
  assert.equal(r.adopt, true); assert.deepEqual(r.cells.sort(), ['10,61,2', '10,62,2'])
  assert.deepEqual(P.checkCell(p, closed, 9, 61, 2, { opened: new Set() }), { ok: true })
  const leaky = W(['10,61,2', '10,62,2', '10,63,2'])            // the pocket reaches out through the ceiling
  assert.equal(P.checkCell(p, leaky, 9, 61, 2, { opened: new Set() }).why, 'open space beyond the wall (a cave)')
  assert.deepEqual(P.checkCell(p, leaky, 9, 61, 2, { opened: new Set() }).at, [10, 63, 2])
})

test('verify reads the world: size, closed cells, floor, light from the torches standing there, and a walkable route home', () => {
  const p = plan({ x1: 8, y: 60, z1: 0, x2: 12, z2: 4, h: 3 }).plan
  const open = P.allCells(p).map(c => c.k)
  const t = p.torches[0]
  const good = W(open, { [`${t.x},60,${t.z}`]: 'torch' })
  const v = P.verify(p, good, C)
  assert.equal(v.ok, true, JSON.stringify(v))
  assert.deepEqual(v.dims, { width: 5, length: 5, height: 3, corridor: 3 })
  assert.equal(v.route.length, 8, 'room centre (10,2) to the anchor (2,2)')
  assert.equal(v.torches, 1); assert.ok(v.minLight >= C.minLight)
  const dark = P.verify(p, W(open), C)
  assert.equal(dark.ok, false); assert.equal(dark.dark, p.columns.length)
  const blocked = P.verify(p, W(open.filter(k => k !== '6,61,2' && k !== '6,60,2'), { [`${t.x},60,${t.z}`]: 'torch' }), C)
  assert.equal(blocked.ok, false); assert.equal(blocked.route, null); assert.equal(blocked.closed.length, 2)
  const holed = P.verify(p, W(open, { [`${t.x},60,${t.z}`]: 'torch', '11,59,4': 'air' }), C)
  assert.equal(holed.floorMissing, 1); assert.equal(holed.ok, false)
})
