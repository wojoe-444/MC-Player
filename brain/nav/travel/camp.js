// brain/nav/travel/camp: the arrival check of a camp (issue #449; ROADMAP "On arrival the bot checks for hostiles, a missing door or bed, or a crater, then repairs or marks
// the node lost"). verdict() is pure; observe() reads only what the bot is standing next to: the footprint of the camp within 8 blocks of the bot, and only hostile mobs it
// can see (brain/los). It never digs, places or repairs: a repair is the camp builder's job (an agreed job under rule 3), the verdict only says what is wrong.
'use strict'
const { dh } = require('./model')

const HOSTILE = /^(zombie|zombie_villager|husk|drowned|skeleton|stray|bogged|creeper|spider|cave_spider|enderman|witch|slime|phantom|pillager|vindicator|evoker|ravager|blaze|ghast|hoglin|piglin_brute|warden|silverfish|endermite|guardian|wither_skeleton|magma_cube)$/
const SOLID_MIN = 0.6          // fewer than this fraction of the solid blocks the camp was built with: a crater, the camp is gone

// obs = { hostiles: n, door: bool|null, bed: bool|null, solids: n|null }   (null = could not be read: not loaded)
// opts = { canRepair: bool }  -> { ok, lost, wait, repair: [...], problems: [...] }
function verdict(node, obs, { canRepair = false } = {}) {
  const problems = [], repair = []
  const sig = node && node.camp && node.camp.sig
  let lost = false
  if (obs.hostiles > 0) problems.push(`${obs.hostiles} hostile${obs.hostiles > 1 ? 's' : ''} near`)
  if (sig && obs.solids != null && sig.solids > 0 && obs.solids < sig.solids * SOLID_MIN) { problems.push('a crater: the walls are gone'); lost = true }
  if (node && node.camp && node.camp.door && obs.door === false) { problems.push('the door is missing'); repair.push('door') }
  if (node && node.camp && node.camp.bed && obs.bed === false) { problems.push('the bed is missing'); repair.push('bed') }
  if (repair.length && !canRepair) lost = true               // nothing to mend it with: it is not a shelter any more
  return { ok: !problems.length, lost, wait: obs.hostiles > 0, repair, problems }
}

function observe(bot, node, { los = null, Vec3 = null, radius = 3 } = {}) {
  const V = Vec3 || require('vec3').Vec3
  const me = bot.entity.position
  if (dh(me, node) > 8) return { hostiles: 0, door: null, bed: null, solids: null, far: true }
  let door = false, bed = false, solids = 0, unread = 0
  for (let x = -radius; x <= radius; x++) for (let y = -1; y <= 3; y++) for (let z = -radius; z <= radius; z++) {
    const b = bot.blockAt(new V(node.x + x, node.y + y, node.z + z))
    if (!b) { unread++; continue }
    if (/_door$/.test(b.name) && b.name !== 'iron_door') door = true
    else if (/_bed$/.test(b.name)) bed = true
    if (b.boundingBox === 'block') solids++
  }
  let hostiles = 0
  for (const e of Object.values(bot.entities || {})) {
    if (!e || !e.position || e === bot.entity || !HOSTILE.test(String(e.name || ''))) continue
    if (e.position.distanceTo(me) > 16) continue
    if (los && !los.canSee(bot, e)) continue
    hostiles++
  }
  const total = (2 * radius + 1) * (2 * radius + 1) * 5
  return unread > total / 2 ? { hostiles, door: null, bed: null, solids: null, unread } : { hostiles, door, bed, solids, unread }
}

module.exports = { verdict, observe, SOLID_MIN, HOSTILE }
