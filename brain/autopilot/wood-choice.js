'use strict'

const { cellKey, normDim } = require('../memory/world/ids')
const { cellAccess } = require('../memory/world/rules')
const { bucket, classifyTerrain } = require('../skilllearn/adapt')

// The passive observer sees completed walks. Contract outcomes can also
// reveal failed approaches. Only use site-specific evidence to veto a move.
function unreliable(S, from, p, seconds) {
  const distance = Math.hypot(p.x - from.x, p.z - from.z)
  const e = S.learn.estimate({ skill: 'goto', subject: 'any', siteId: bucket([p.x, p.y, p.z]),
    dim: normDim(S.bot.game?.dimension), units: distance,
    terrain: classifyTerrain({ slope: Math.abs(p.y - from.y) / Math.max(1, distance) }) })
  return e?.samples?.site?.nEff >= 3 && (e.successProb < 0.6 || e.expectedMsHigh > seconds * 1000)
}

// A cluster's best access can hide a restricted cell. Check the exact
// coordinates, including the rest of the connected tree before cutting.
function permitted(S, block) {
  const { bot } = S
  const pos = block.position
  const rec = bot._memory?.world?.data?.cells?.[cellKey(bot.game?.dimension, pos)]
  return S.inZone(pos) && (!rec || (['world', 'self', undefined].includes(rec.o) &&
    cellAccess({ ...rec, pos }, { cat: 'resource' }, 'dig').mode === 'free'))
}

// Only choose the first stop. After movement, sight and remaining demand
// change. Never add a destination, probe a path or infer hidden timber.
function choose(S, logs, want, budgetMs, refused) {
  const { bot } = S
  const world = bot._memory?.world
  const tick = bot.time?.timeOfDay
  if (!world || !(tick >= 1800 && tick < 11500 && bot.health >= 14 && bot.food >= 12)) return
  const from = bot.entity.position
  if (S.dist(logs[0].position) <= 4) return
  const seconds = Math.min(budgetMs / 1000, (11500 - tick) / 20)
  const columns = new Map()
  for (const b of logs.slice(0, 24)) {
    const { x, z } = b.position
    const id = x + ',' + z
    if (!columns.has(id) && columns.size < 4) columns.set(id, [])
    columns.get(id)?.push(b)
  }
  if (columns.size < 2) return
  const plans = []
  for (const blocks of columns.values()) {
    const start = blocks[0], p = start.position
    const leg = world.travelCost(from, p, { forwardOnly: true })
    // Nearby endpoints are coalesced within eight blocks by world memory.
    // Require repeated, consistent forward walks. A fresh failure vetoes
    // even a good historical mean. Guesses never displace the plain choice.
    if (leg.known && leg.basis === 'walked' && leg.samples >= 2 && leg.successRate === 1 &&
        !leg.stale && leg.ageMs >= 0 && leg.ageMs <= 3600000 &&
        leg.range[0] > 0 && leg.range[1] <= 1.5 * leg.range[0] &&
        leg.range[1] + 15 <= seconds && Math.abs(p.y - from.y) <= 3 &&
        blocks.every(b => !refused(b) && permitted(S, b)) &&
        !world.hazardsNear(p, 5).length && !S.hazardNear(p).lava) {
      const units = Math.min(want, blocks.filter(b => b.position.y <= Math.floor(from.y) + 6).length)
      plans.push({ start, units, low: leg.range[0], high: leg.range[1] })
    } else if (start === logs[0]) return
  }
  if (plans.length < 2) return
  const base = plans[0]
  const learned = S.learn?.status()?.enabled
  // Time left for other work after obtaining at least the same visible
  // supply. Demand a five-second saving even across the observed extremes.
  let best = base
  // S.approach and compact trunks both allow 12 s per plain walk.
  const limit = Math.min(12, base.low - 5)
  for (const plan of plans.slice(1)) {
    if (plan.units >= base.units && plan.high <= limit && plan.high < best.high &&
        !(learned && unreliable(S, from, plan.start.position, limit))) best = plan
  }
  if (best !== base) return { base, best }
}

module.exports = { choose, permitted }
