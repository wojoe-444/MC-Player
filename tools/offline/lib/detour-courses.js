'use strict'
const assert = require('node:assert/strict')

// Fixed development set. The private walker receives only the training itinerary,
// never a probe arm or a changed-world flag.
function course(id, seed, west, width, side, seal = null) {
  const z = side * (width + 7)
  const survey = [[-100, 0], [west - 6, 0], [west - 6, z], [-100, z], [-10, z], [28, 0]]
    .map(([x, z]) => ({ x, y: 64, z }))
  const walls = [[west, -width, -22, -width], [west, width, -22, width], [-22, -width, -22, width]]
  return { id, seed, west, width, side, walls, survey, seal, probe: seal ? 'false-belief' : 'route-revisit' }
}

const original = course('route-pocket-v1', 453001, -180, 32, -1)
const courses = [
  course('north-narrow', 453011, -172, 24, -1),
  course('south-wide', 453012, -184, 38, 1),
  course('sealed-west', 453013, -178, 30, 1, -140)
]

async function sealExit(cmd, { seal, width }) {
  // Only the open interior, between the two existing stone walls.
  const low = 1 - width, high = width - 1
  const count = 4 * (high - low + 1)
  const reply = await cmd(['fill', seal, 64, low, seal, 67, high, 'minecraft:stone', 'replace', 'minecraft:air'].join(' '))
  const assert = require('node:assert/strict')
  assert.match(reply, new RegExp('\\b' + count + '\\b'), 'incomplete closure')
  for (const z of [low, 0, high]) for (const y of [64, 67]) {
    assert.match(await cmd(['execute if block', seal, y, z, 'minecraft:stone'].join(' ')), /passed/i)
  }
  return { seal, low, high, count }
}

module.exports = { courses, original, sealExit }
