// Work order step-tool-kit-nopath, part 2. In run iron-shaft-round-trip-20261212-032913 the iron tunnel dug the wall block 9,53,3 of the ladder shaft (8,y,3) at 398 s and the ladder
// at 8,53,3 popped. L.repair (brain/autopilot/ladder.js) fills a missing wall cell with the FIRST block type the bag lists (dirt, cobblestone, ...). The bag held 107 dirt and 118
// cobblestone; the wall cell stayed open for 270 s, then a cobblestone went in at 767 s and the ladder hung at once. The artifacts do not say why the fill stayed open (no journal was
// kept), so this test pins only what the code can promise: when a fill with one block type does not take, the next type the bag holds is tried before the repair gives up on the cell.
// It drives the real ladder module on a made-up shaft; placeAgainst is faked so that a dirt fill does not make the wall solid and a cobblestone fill does.
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), os = require('os'), path = require('path')
const { Vec3 } = require('vec3')

function rig({ bag }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-ladder-fill-'))
  const prev = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  const cells = new Map()
  const k = (p) => `${p.x},${p.y},${p.z}`
  // the shaft 8,49..63,3 with its wall at x+1: stone everywhere but the column; the wall cell 9,53,3 is air and the ladder at 8,53,3 is gone
  for (let y = 40; y <= 63; y++) for (let x = 5; x <= 12; x++) for (let z = 0; z <= 6; z++) cells.set(`${x},${y},${z}`, 'stone')
  for (let y = 49; y <= 63; y++) cells.set(`8,${y},3`, y === 53 ? 'air' : 'ladder')
  cells.set('9,53,3', 'air')
  const bx = (n) => ({ name: n, boundingBox: n === 'air' ? 'empty' : n === 'ladder' ? 'empty' : 'block' })
  const S = {
    block: (p) => { const n = cells.get(k(p)); return n ? { ...bx(n), position: new Vec3(p.x, p.y, p.z) } : null },
    isLiquid: () => false, isWaterish: () => false, isAir: (b) => !!b && b.name === 'air',
    items: () => bag.map(([name, count]) => ({ name, count })), count: (n) => (n === 'ladder' ? 5 : 0),
    dist: () => 1, check() {}, wait: async () => {},
  }
  const fills = []
  S.placeAgainst = async (ref, face, name) => {
    const at = new Vec3(ref.position.x + face.x, ref.position.y + face.y, ref.position.z + face.z)
    if (name === 'ladder') { cells.set(k(at), 'ladder'); return true }
    fills.push(name)
    if (name !== 'dirt') cells.set(k(at), name)                  // a dirt fill does not take; any other block does
    return true
  }
  const bot = { entity: { position: new Vec3(8.5, 52.2, 3.5), onGround: true, yaw: 0 }, setControlState() {}, clearControlStates() {}, lookAt: async () => {} }
  const logs = []
  const L = require('../brain/autopilot/ladder')(bot, S, {}, (x, y, z) => new Vec3(x, y, z), (tag, msg) => logs.push(tag + ' ' + msg))
  const sh = { id: 't', entry: [8, 64, 3], bottom: [8, 49, 3], wall: [1, 0] }
  return { L, sh, cells, fills, logs, dispose: () => { if (prev === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prev } }
}

test('a wall fill with the first block type that does not take: the next type in the bag is tried and the ladder is hung', async () => {
  const r = rig({ bag: [['dirt', 107], ['cobblestone', 118], ['stone_pickaxe', 1]] })
  try {
    const n = await r.L.repair(r.sh)
    assert.deepStrictEqual(r.fills, ['dirt', 'cobblestone'], 'fills tried: ' + r.fills)
    assert.strictEqual(r.cells.get('9,53,3'), 'cobblestone')
    assert.strictEqual(r.cells.get('8,53,3'), 'ladder', 'the ladder is back (repaired ' + n + ')')
    assert.ok(r.logs.some(l => /still open after dirt/.test(l)), 'the failed fill is logged for the next run: ' + r.logs)
  } finally { r.dispose() }
})

test('control: a fill that takes the first time stops there (no extra blocks placed)', async () => {
  const r = rig({ bag: [['cobblestone', 118], ['dirt', 107]] })
  try {
    await r.L.repair(r.sh)
    assert.deepStrictEqual(r.fills, ['cobblestone'])
    assert.strictEqual(r.cells.get('8,53,3'), 'ladder')
  } finally { r.dispose() }
})

test('control: nothing in the bag to fill with: the cell is left alone and nothing is placed', async () => {
  const r = rig({ bag: [['stone_pickaxe', 1]] })
  try {
    await r.L.repair(r.sh)
    assert.deepStrictEqual(r.fills, [])
    assert.strictEqual(r.cells.get('9,53,3'), 'air')
  } finally { r.dispose() }
})
