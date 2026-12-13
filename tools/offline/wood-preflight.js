'use strict'

const { checkpoint } = require('./lib/wood-checkpoint')
const { createWorldMemory } = require('../../brain/memory/world/model')
const { CAPS } = require('../../brain/memory/world/store')
const { parseCell, cellKey, dist } = require('../../brain/memory/world/ids')
const { classify } = require('../../brain/memory/world/rules')

const point = ([x, y, z]) => ({ x, y, z })
const vector = a => Array.isArray(a) && a.length === 3 &&
  a.every(n => Number.isInteger(n) && Math.abs(n) <= 30000000)
const posInt = n => Number.isSafeInteger(n) && n > 0
const duration = n => Number.isFinite(n) && n > 0 && n <= Number.MAX_SAFE_INTEGER
const saving = (base, alt) => alt.range[1] <= Math.min(12, base.range[0] - 5)
function passes(cost) {
  return cost.basis === 'walked' && cost.samples >= 2 && cost.successRate === 1 &&
    !cost.stale && cost.ageMs >= 0 && cost.ageMs <= 3600000 &&
    cost.range[0] > 0 && cost.range[1] <= 1.5 * cost.range[0]
}

function evidence(map, from) {
  if (!map.cells || Array.isArray(map.cells) || typeof map.cells !== 'object' ||
      Object.keys(map.cells).length > CAPS.cells || !Array.isArray(map.legs) ||
      map.legs.length > CAPS.legs) throw Error('invalid map collections')
  const legs = []
  for (const l of map.legs) {
    if (!vector(l.a) || !vector(l.b) || !posInt(l.t) || !posInt(l.n) || !Number.isSafeInteger(l.ok) ||
        l.ok < 0 || l.ok > l.n || typeof l.dim !== 'string' ||
        (l.ok && !(duration(l.min) && duration(l.max) && l.min <= l.max && duration(l.secs)))) {
      throw Error('invalid walk')
    }
    if (l.dim === 'overworld' && dist(from, point(l.a)) <= 8) legs.push(l)
  }
  const logs = []
  for (const [key, c] of Object.entries(map.cells)) {
    const p = parseCell(key)
    if (!vector([p.x, p.y, p.z]) || key !== cellKey(p.dim, p) || typeof c.k !== 'string' ||
        !['p', 'd'].includes(c.st)) throw Error('invalid map cell')
    if (p.dim !== 'overworld' || c.st !== 'p' || classify(c.k)?.r !== 'wood') continue
    const distance = dist(from, p)
    if (distance > 4 && distance <= 40 && Math.abs(from.y - p.y) <= 3) logs.push(p)
    if (logs.length > 512) throw Error('too many candidate logs')
  }
  return { legs, logs: logs.sort((a, b) => dist(from, a) - dist(from, b)) }
}

function snapshot(map, from, { legs, logs }, at) {
  // Only travelCost runs. No persistent store, sweep, observer or terrain lookup.
  const model = rows => createWorldMemory({ store: { data: { cells: {}, legs: rows } }, now: () => at })
  const standard = model(map.legs)
  const walks = legs.map(l => {
    const end = point(l.b)
    const cost = model([l]).travelCost(from, end, { forwardOnly: true })
    return { end, samples: l.ok, failures: l.n - l.ok, ageMs: at - l.t,
      range: cost.range, passes: passes(cost) && l.n === l.ok,
      inReach: dist(from, end) <= 48 && Math.abs(from.y - end.y) <= 11 }
  })
  const eligible = walks.filter(w => w.passes && w.inReach)
  const marginPossible = eligible.some(a => eligible.some(b => saving(a, b)))
  const matches = []
  for (const p of logs) {
    // Preserve insertion order and the model's sample ranking. Restrict the
    // view to matching forward rows even on a pre-forwardOnly checkout.
    const rows = legs.filter(l => dist(point(l.b), p) <= 8)
    const cost = model(rows).travelCost(from, p, { forwardOnly: true })
    if (!cost.known) continue
    const ordinary = standard.travelCost(from, p)
    // The model rounds successRate to hundredths. Check the winning
    // aggregate's exact count too, including failures that round away.
    const winner = rows.find(l => l.ok === cost.samples)
    matches.push({ pos: p, basis: cost.basis, samples: cost.samples, range: cost.range,
      ageMs: cost.ageMs, passes: passes(cost) && winner.n === winner.ok, maskedByReverse: ordinary.basis === 'walked-reverse' })
  }
  const supported = matches.filter(m => m.passes)
  const column = m => m.pos.x + ',' + m.pos.z
  let pair
  for (const base of supported) {
    const alt = supported.find(a => column(a) !== column(base) &&
      dist(from, a.pos) > dist(from, base.pos) && saving(base, a))
    if (alt) {
      pair = { base: base.pos, alternative: alt.pos, marginSeconds: base.range[0] - alt.range[1] }
      break
    }
  }
  return { at, verdict: pair ? 'possible' : marginPossible ? 'unknown' : 'insufficient record',
    qualifyingWalks: eligible.length, marginPossible, rememberedColumns: new Set(logs.map(p => p.x + ',' + p.z)).size,
    supportedColumns: new Set(supported.map(column)).size, pair, walks, matches }
}

function inspect(root, name, now = Date.now()) {
  const { map, ...identity } = checkpoint(root, name)
  const data = evidence(map, identity.from)
  return { ...identity, scope: 'saved walks and remembered logs only; visibility and switch unknown',
    now: snapshot(map, identity.from, data, now), plus15: snapshot(map, identity.from, data, now + 900000) }
}

if (require.main === module) {
  const args = process.argv.slice(2)
  try {
    if (args.length !== 4 || args[0] !== '--root' || args[2] !== '--campaign') {
      throw Error('usage: node tools/offline/wood-preflight.js --root ABSOLUTE_CAMPAIGNS_DIR --campaign NAME')
    }
    console.log(JSON.stringify(inspect(args[1], args[3]), null, 2))
  } catch (e) {
    console.log(JSON.stringify({ verdict: 'unknown', reason: e.code || (e.constructor === Error ? e.message : 'invalid input') }))
    process.exitCode = 2
  }
}

module.exports = { inspect }
