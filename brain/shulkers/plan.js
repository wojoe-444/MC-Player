// brain/shulkers/plan: the declared route, the owner's confirmation of the human's victory, and the retrieval plan of the post-dragon shulker
// recovery (issue #743, CIV-33). Pure.
// The bot never learns from the world that the dragon is dead before it enters the End: once in, a living dragon leaves it no way out. So the
// trip needs the owner's explicit word first ("shulker victory"), and the End is then checked by sight: a dragon seen withdraws the word, and
// a main-island gateway (which appears only after the dragon died) must be seen before the bot throws a pearl.
'use strict'

const DEFAULTS = {
  boxes: 2, minHealth: 16, minFood: 10, fightHealth: 12, minPearls: 4, exploreRadius: 160, exploreMs: 10 * 60000, maxKills: 8,
  scanRadius: 24, ringStep: 32, pointsPerRing: 8, maxWalkFails: 4, confirmMaxAgeMs: 7 * 24 * 3600000
}
const SHELLS_PER_BOX = 2
const THROW_REACH = 8
const KEEP_TRIPS = 10
const isPos = (pos) => Array.isArray(pos) && pos.length === 3 && pos.every(Number.isInteger)
const label = (pos) => (isPos(pos) ? pos.join(' ') : 'nowhere')
const distance = (from, to) => Math.hypot(from[0] - to[0], from[1] - to[1], from[2] - to[2])
const flat = (from, to) => Math.hypot(from[0] - to[0], from[2] - to[2])
const PHRASE = {
  chest: 'shulker chest X Y Z', portal: 'shulker portal X Y Z', gateway: 'shulker gateway X Y Z', stance: 'shulker throw X Y Z', exit: 'shulker exit X Y Z'
}

function normalizeConfig(config = {}) {
  const whole = (key, min) => { const number = Math.floor(Number(config[key])); return Number.isFinite(number) && number >= min ? number : DEFAULTS[key] }
  const out = {}
  for (const key of Object.keys(PHRASE)) out[key] = isPos(config[key]) ? [...config[key]] : null
  for (const key of Object.keys(DEFAULTS)) out[key] = whole(key, key === 'boxes' || key === 'minPearls' ? 1 : 0)
  out.minPearls = Math.max(2, out.minPearls)
  return out
}

// what is missing from the declared route itself (nothing walked yet), else null
function configGap(cfg) {
  for (const key of Object.keys(PHRASE)) if (!cfg[key]) return `name it first: "${PHRASE[key]}"`
  if (distance(cfg.stance, cfg.gateway) > THROW_REACH) return `the throwing stance must be within ${THROW_REACH} blocks of the gateway`
  return null
}

// the owner's word that the human won: required, from the owner, not withdrawn, and not older than a week
function confirmation(st, { owner, now, maxAgeMs = DEFAULTS.confirmMaxAgeMs }) {
  const word = st.confirmed
  if (!word) return { ok: false, why: `${owner || 'the owner'} has not confirmed the dragon is dead: "shulker victory"` }
  if (word.withdrawn) return { ok: false, why: `the confirmation was withdrawn (${word.withdrawn})` }
  if (owner && word.by !== owner) return { ok: false, why: `only ${owner} can confirm the dragon is dead` }
  if (now - word.at > maxAgeMs) return { ok: false, why: 'the confirmation is more than a week old: say "shulker victory" again' }
  return { ok: true }
}

// bounded exploration stances around the outer arrival: a known city first, then rings of `pointsPerRing` points every `ringStep` blocks
function explorePoints(cfg, arrival, known = null) {
  const points = []
  if (known && isPos(known) && flat(known, arrival) <= cfg.exploreRadius) points.push({ pos: [...known], why: 'the city seen last trip' })
  for (let radius = cfg.ringStep; radius <= cfg.exploreRadius; radius += cfg.ringStep) {
    for (let index = 0; index < cfg.pointsPerRing; index++) {
      const angle = (2 * Math.PI * index) / cfg.pointsPerRing
      points.push({ pos: [Math.round(arrival[0] + Math.cos(angle) * radius), arrival[1], Math.round(arrival[2] + Math.sin(angle) * radius)], why: `ring ${radius}` })
    }
  }
  return points
}

// the retrieval plan a repeat trip follows: the same gateway leads to the same outer island, so the city is where it was
function retrievalPlan(cfg, st) {
  const plan = st.plan || null
  if (!plan) return { ready: false, why: 'no trip has reached the outer islands yet' }
  const lines = [
    `walk to the End portal ${label(cfg.portal)}`, `on the main island walk to ${label(cfg.stance)} and throw a pearl into the gateway ${label(cfg.gateway)}`,
    `outer arrival ${label(plan.outerArrival)}, return gateway ${label(plan.returnGateway)}`,
    plan.city ? `city at ${label(plan.city.pos)}${plan.city.shulkersLeft ? `, ${plan.city.shulkersLeft} shulkers still seen there` : ', no shulker left in sight'}` : 'no city found yet',
    `back through the return gateway, out by the exit portal ${label(cfg.exit)}, home to ${label(cfg.chest)}`,
    `pearls per trip: ${plan.pearlsPerTrip || 2}`
  ]
  return { ready: !!(plan.returnGateway && plan.city && plan.city.shulkersLeft > 0), why: plan.city ? (plan.city.shulkersLeft > 0 ? 'the city still shows shulkers' : 'the city seen has no shulker left in sight') : 'no city found yet', lines, plan }
}

module.exports = { normalizeConfig, configGap, confirmation, explorePoints, retrievalPlan, isPos, label, distance, flat, DEFAULTS, PHRASE, SHELLS_PER_BOX, THROW_REACH, KEEP_TRIPS }
