// A proposal at the registered foot, never a new access route. No world
// queries. Pickup is evidence about a level, never a shipment receipt.
'use strict'
const ttl = 30 * 60000

function choose({ shaft, history, headings, ladders, now, remaining }) {
  const [x, y, z] = shaft.bottom
  const level = JSON.stringify([shaft.id, x, y, z])
  const here = history.filter(r => r.level === level)
  const eligible = headings.filter(d => !here.some(r => r.dir === d &&
    (r.floor?.some(e => e.cut) || /^(floor-|lava|water|sculk|ladder-support|nofloor|spawner|stuck|clear-)/.test(r.reason))))
  // Within two disjoint samples, weight evidence by distance and age.
  // Repeated walks and aborted attempts without new faces are not dry samples.
  let support = 0, dry = 0
  for (const r of history) {
    const age = now - r.at, distance = Math.abs(y - r.y)
    if (!(age >= 0 && age < ttl && distance <= 8) ||
        r.level !== JSON.stringify([shaft.id, x, r.y, z])) continue
    const weight = (1 - age / ttl) / (1 + distance / 4)
    if (r.pickup > 0 && r.ores?.length) support += weight * Math.min(2, r.pickup)
    else if (r.reason === 'length' && r.novel > 0) dry += weight
  }
  // Eight ladders plus a supply trip make a local sample more attractive.
  // Long climbs and long prefixes already walked favour a shorter probe.
  const cost = (shaft.entry[1] - y) / 120
  const value = support / (1 + dry / 2) + (ladders < 8 ? 0.4 : 0) - cost
  const length = support > 0 && value > 0.15 && remaining >= 180000 ? 20 : 12
  const reach = d => Math.max(0, ...here.filter(r => r.dir === d).map(r => r.len))
  const available = eligible.filter(d => reach(d) < length)
    .sort((a, b) => reach(a) - reach(b))
  const stay = !!available.length && (value > 0.05 || ladders < 8 || y - 8 < 4)
  return { dir: available[0], length, stay, support, dry, value, ladders }
}

module.exports = { choose }
