'use strict'

// Synthetic fixture builder only. Never hand the scorer a sim or a block object.
const { makeSim, Vec3 } = require('../../test/nav.helpers')
const { eyeOf, blockVisibleFrom } = require('../../brain/los')
const { createNetwork } = require('../../brain/nav/travel/model')

const cases = [
  ['near', 'same', [3, 4], [3, 6]],
  ['wide', 'same', [3, 2], [3, 8]],
  ['boundary', 'same', [3, 11], [3, 12]],
  ['boundary-wide', 'same', [3, 9], [3, 14]],
  ['adjacent', 'different', [3, 4], [3, 8], { gap: 6 }, { gap: 6 }],
  ['replacement', 'different', [3, 6], [3, 6], {}, { wall: 7 }],
  ['opening', 'different', [3, 6], [3, 6], {}, { gap: 7 }],
  ['direct gap', 'different', [3, 6], [3, 6], {}, { gap: 6 }],
  ['floors', 'different', [3, 6], [3, 6], { stacked: true }, { stacked: true, y: 68 }],
  ['reverse', 'different', [4, 6], [8, 6], {}, { goal: -18 }],
  ['thin', 'unknown', [3, 6], [3, 6], { pillar: true }, { pillar: true }],
  ['distant', 'unknown', [-2, 6], [-2, 6]]
]

function observe(bot, to) {
  const from = bot.entity.position.clone()
  const eye = eyeOf(bot)
  const bearing = Math.atan2(to.z - from.z, to.x - from.x)
  const sights = []
  for (let degrees = -60; degrees <= 60; degrees += 5) {
    const angle = bearing + degrees * Math.PI / 180
    const hit = bot.world.raycast(eye, new Vec3(Math.cos(angle), 0, Math.sin(angle)), 6)
    sights.push(hit && hit.boundingBox === 'block' && blockVisibleFrom(bot, eye, hit.position)
      ? { ...hit.position, name: hit.name } : null)
  }
  return { from, to, sights }
}

function sample([x, z], { y = 64, wall = 6, gap, stacked, pillar, goal = 30 } = {}) {
  const sim = makeSim({ pos: [x + 0.5, y, z + 0.5] })
  try {
    for (const base of stacked ? [64, 68] : [64]) {
      sim.floor(-24, -12, 36, 28, base - 1)
      for (let i = -8; i <= 24; i++) {
        if (i !== gap && (!pillar || i === 6)) sim.fill(wall, base, i, wall, base + 2, i, 'stone')
      }
    }
    return observe(sim.bot, new Vec3(goal + 0.5, 64, 6.5))
  } finally {
    sim.dispose()
  }
}

const key = p => [p.x, p.y, p.z].join(',')
const adjacent = (p, q) => p.y === q.y && Math.abs(p.x - q.x) + Math.abs(p.z - q.z) === 1

function component(sights) {
  const center = sights[12]
  if (!center) return []
  const found = new Map([[key(center), center]])
  for (const p of found.values()) {
    for (const q of sights) if (q && adjacent(p, q)) found.set(key(q), q)
  }
  return [...found.values()]
}

function compare(a, b) {
  const left = component(a.sights), right = component(b.sights)
  const shared = left.filter(p => right.some(q => key(p) === key(q) && p.name === q.name))
  const counts = [left.length, right.length, shared.length]
  if (Math.min(left.length, right.length) < 2) return { counts, candidate: 'abstain' }
  const sameSide = shared.some(p => shared.some(q => {
    if (!adjacent(p, q)) return false
    const axis = p.x === q.x ? 'x' : 'z'
    const side = s => s.from[axis] - (p[axis] + 0.5)
    return side(a) * side(b) > 0
  }))
  const merge = sameSide && a.to.equals(b.to) && Math.floor(a.from.y) === Math.floor(b.from.y)
  return { counts, candidate: merge ? 'merge' : 'split' }
}

function run() {
  return cases.map(([name, truth, start, end, first, second]) => {
    const a = sample(start, first), b = sample(end, second)
    const store = { data: { obstacles: {} }, status: { readOnly: true } }
    const net = createNetwork({ store, now: () => 1000 })
    net.noteObstacle({ from: a.from, to: a.to })
    const { cell, proximity } = net.obstaclePair(b.from, b.to)
    const decision = prior => prior.hits ? 'merge' : 'split'
    return { name, truth, cell: decision(cell), proximity: decision(proximity), ...compare(a, b) }
  })
}

function score(rows, method) {
  const count = (truth, result) => rows.filter(r => r.truth === truth && r[method] === result).length
  return {
    matches: count('same', 'merge'), splits: count('same', 'split'),
    falseMerges: count('different', 'merge'), rejected: count('different', 'split'),
    unknownCalls: count('unknown', 'merge') + count('unknown', 'split'),
    abstentions: ['same', 'different', 'unknown'].map(t => count(t, 'abstain'))
  }
}

function advance(rows) {
  const c = score(rows, 'candidate')
  const is = (name, result) => rows.some(r => r.name === name && r.candidate === result)
  return c.matches >= 3 && is('wide', 'merge') && (is('boundary', 'merge') || is('boundary-wide', 'merge')) &&
    c.matches > Math.max(score(rows, 'cell').matches, score(rows, 'proximity').matches) &&
    !c.falseMerges && c.rejected >= 5 && is('adjacent', 'split') && is('opening', 'split') && c.abstentions[2] === 2
}

if (require.main === module) {
  const rows = run()
  console.table(rows)
  for (const method of ['cell', 'proximity', 'candidate']) console.log(method, score(rows, method))
  console.log('Advance:', advance(rows))
}
module.exports = { observe, sample, compare, run, score, advance }
