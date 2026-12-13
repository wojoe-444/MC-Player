// brain/netherroute/io: the body of the supply route (issue #741, CIV-31). The iron farm's io (reach, line of sight and the work zone for
// every chest, private chests refused by S.fetch, goto with digging off) plus the dimension, the bot's cell, health, hostile mobs and two
// moves: a short straight step with live checks (brain/nav SegmentWalker, as the Nether network walks; the pathfinder refuses portal cells
// and is never used in the Nether) and walking into a portal until the dimension changes.
'use strict'
const { Vec3 } = require('vec3')
const { makeIo } = require('../ironfarm')
const { SegmentWalker } = require('../nav/nether-walk')
const { normDim } = require('../memory/world/ids')
const { sameCell, flatDistance } = require('./endpoint')

const STEP_MAX = 3.5
const SWITCH_WAIT_MS = 20000
const SWITCH_POLL_MS = 500
const SETTLE_MS = 3000
const HOSTILE_SCAN = 48

function makeRouteIo({ bot, S: skills, ctx, api }) {
  const base = makeIo({ bot, S: skills, ctx, api })
  const vec = (pos) => new Vec3(pos[0], pos[1], pos[2])
  const dimension = () => normDim(bot.game && bot.game.dimension)
  const position = () => { const feet = bot.entity.position; return [Math.floor(feet.x), Math.floor(feet.y), Math.floor(feet.z)] }
  const walker = new SegmentWalker({ bot, log: (line) => api.log('netherroute', line) })

  async function step(pos) {
    const from = bot.entity.position
    const to = { x: pos[0] + 0.5, y: pos[1], z: pos[2] + 0.5 }
    if (Math.hypot(to.x - from.x, to.z - from.z) > STEP_MAX || Math.abs(to.y - from.y) > 1.2) return false
    if (api.safehand && api.safehand.ensureSafeForMove) await api.safehand.ensureSafeForMove()
    walker.attach()
    try { await walker.walk([{ x: from.x, y: from.y, z: from.z }, to], { isAborted: () => !!ctx.aborted, startIndex: 0 }) } finally { walker.detach() }
    ctx.checkpoint()
    return true
  }
  async function walkTo(pos) {
    if (!skills.inZone(vec(pos))) return false
    if (sameCell(position(), pos)) return true
    const close = flatDistance(position(), pos) <= STEP_MAX && Math.abs(position()[1] - pos[1]) <= 1
    if (!close && dimension() !== 'overworld') return false
    if (!close) {
      try { await skills.goto(new api.goals.GoalBlock(pos[0], pos[1], pos[2]), { dig: false, escalate: false, ms: 60000 }) } catch (error) { if (skills.isAbort(error)) throw error }
    }
    if (!sameCell(position(), pos)) await step(pos)
    return sameCell(position(), pos)
  }
  async function enterPortal(portal, want) {
    if (!skills.inZone(vec(portal))) return false
    const from = dimension()
    await step(portal)
    if (dimension() === from && !sameCell(position(), portal)) return false
    for (let waited = 0; waited < SWITCH_WAIT_MS && dimension() === from; waited += SWITCH_POLL_MS) await skills.wait(SWITCH_POLL_MS)
    if (dimension() !== want) return false
    await skills.wait(SETTLE_MS)
    return true
  }
  const hostilesNear = (pos, radius) => {
    const center = vec(pos).offset(0.5, 0, 0.5)
    return skills.hostilesNear(HOSTILE_SCAN).filter(entity => entity.position.distanceTo(center) <= radius).length
  }

  return {
    ...base,
    look: (pos) => base.blockAt(pos),
    dimension, position, walkTo, enterPortal, hostilesNear,
    health: () => bot.health,
    food: () => bot.food
  }
}

module.exports = { makeRouteIo, STEP_MAX }
