'use strict'

const { Vec3 } = require('vec3')
const { walkGuessMs } = require('../../autopilot/forward')
const { terrain, proposals } = require('./desire')
const { P, d3, dh } = require('./model')

const DAY = 86400000
const tickCost = blocks => Math.ceil(walkGuessMs(blocks) / 50)

// One vote per real journey. Keep only its slowest bump, never raw samples or labels.
function observe(seg, points, times, samples) {
  if (seg.mode !== 'walk') return
  let best
  const line = points.map(P)
  const elapsed = samples.at(-1).tk - samples[0].tk
  const span = dh(samples[0], samples.at(-1))
  if (samples.every((s, i) => s.mode === 'walk' && (!i || i === samples.length - 1 ||
      (s.tk > samples[i - 1].tk && dh(s, samples[i - 1]) >= 0.05)))) {
    for (const { kind, at, index: i } of terrain(line)) {
      if (kind !== 'cut-bump') continue
      const a = line[i - 1], b = line[i], c = line[i + 1]
      const distance = dh(a, b) + dh(b, c)
      const ticks = times[i + 1] - times[i - 1]
      if (!Number.isSafeInteger(ticks) || distance > 10 || dh(a, c) < distance * 0.9) continue
      // A slow walker or a long pause is not evidence against this particular bump.
      if (span - distance < 12 || elapsed <= ticks) continue
      const normal = Math.ceil(distance * (elapsed - ticks) / (span - distance))
      const excess = ticks - Math.max(tickCost(distance), normal)
      if (excess > (best?.excess || 0)) best = { at, excess, t: seg.last, end: points.at(-1) }
    }
  }
  if (!best) { delete seg.crossings; return }
  const previous = Array.isArray(seg.crossings) && seg.crossings.at(-1)
  const repeat = previous?.at && previous.t < best.t && d3(previous.at, best.at) === 0
  seg.crossings = repeat ? [...seg.crossings.slice(-11), best] : [best]
}

// Check only an adjacent, loaded, isolated dirt block with solid ground below.
function clear(bot, at) {
  const p = new Vec3(at.x, at.y, at.z)
  const danger = bot._memory?.world?.hazardsNear?.(p, 8)
  if (!Array.isArray(danger) || danger.length) return false
  for (const [dx, dy, dz] of [[0,0,0], [0,-1,0], [0,1,0], [1,0,0], [-1,0,0], [0,0,1], [0,0,-1],
    [1,-1,0], [-1,-1,0], [0,-1,1], [0,-1,-1]]) {
    const q = p.offset(dx, dy, dz)
    if (bot._ap.S.noDigAt(q) !== false) return false
    const name = bot.blockAt(q)?.name
    if (dy < 0 ? !['stone', 'dirt', 'grass_block'].includes(name) :
      name !== (dx || dy || dz ? 'air' : 'dirt')) return false
  }
  return true
}

function choose({ net, sites, bot, now }) {
  if (!['overworld', 'minecraft:overworld'].includes(bot.game?.dimension) ||
      !bot.inventory.items().some(i => i.name === 'stone_shovel' && i.count > 0)) return null
  let best = null
  for (const s of net.segments()) {
    if (s.mode !== 'walk' || s.dim !== 'overworld' || !s.crossings?.length || net.isStale(s, now)) continue
    const end = net.node(s.b)
    if (!end || end.lost) continue
    const rows = s.crossings.filter(r => r.t <= now && now - r.t <= DAY)
    const trips = Math.floor(rows.length / 2)
    if (rows.length < 4 || rows.length > 12 || rows.at(-1).t !== s.last) continue
    if (!sites.some(pos => rows.every(r => d3(P(pos), P(r.end)) <= 4))) continue
    const at = rows.at(-1).at
    if (!rows.every((r, i) => Number.isSafeInteger(r.excess) && d3(r.at, at) === 0 &&
        (!i || r.t > rows[i - 1].t))) continue
    if (!proposals(s).some(p => p.kind === 'cut-bump' && d3(p.at, at) === 0)) continue
    const distance = d3(bot.entity.position, at)
    if (!(distance <= 4) || net.data.incidents.some(r => now - r.at <= DAY && d3(r, at) <= 8)) continue
    const slowBy = Math.min(...rows.map(r => r.excess))
    const saved = Math.min(10, Math.floor(slowBy / 4)) * trips
    const work = 20, wear = 10, detour = tickCost(2 * distance)
    const netTicks = saved - work - wear - detour
    if (!(netTicks > (best?.netTicks || 0)) || !clear(bot, at)) continue
    best = { kind: 'cut-bump', proposalOnly: true, walks: rows.length, trips, slowBy,
      saved, work, wear, detour, netTicks, why: 'Repeated slow crossings on an approved project approach. Review the nearby dirt bump.' }
  }
  return best
}

module.exports = { observe, choose }
