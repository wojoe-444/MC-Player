// brain/netherroute/io: the body of the supply route (issue #741, CIV-31). The iron farm's io (reach, line of sight and the work zone for
// every chest, private chests refused by S.fetch, goto with digging off) plus the dimension, the bot's cell, health, hostile mobs and two
// moves: a short straight step with live checks (brain/nav SegmentWalker, as the Nether network walks; the pathfinder refuses portal cells
// and is never used in the Nether) and walking into a portal until the dimension changes.
'use strict'
const { Vec3 } = require('vec3')
const { makeIo } = require('../ironfarm')
const { SegmentWalker, LAVA_LIKE } = require('../nav/nether-walk')
const { normDim } = require('../memory/world/ids')
const { sameCell, flatDistance } = require('./endpoint')

const STEP_MAX = 3.5
const SWITCH_WAIT_MS = 20000
const SWITCH_POLL_MS = 500
const SETTLE_MS = 3000
const HOSTILE_SCAN = 48
const AIRLIKE = /^(air|cave_air|void_air)$/

// The nav SegmentWalker stops in front of every nether_portal block (its live checks count a portal as a hazard, right for the Nether
// network), so the straight step INTO the declared portal never arrived: on real physics every crossing ended "portal-dead" (found by
// test/nether-and-endprep-physics.test.js; the module test replaced the walk with a teleport). This walker lets exactly one cell through,
// the portal cell the step is aimed at, and only when its feet are portal, its head portal or air, and its floor a solid non-hazard block;
// every other check (lava, fire, holes, walls, unloaded chunks) stays the walker's own.
class PortalStepWalker extends SegmentWalker {
  danger(x, z, y, targetY) {
    const cell = this.portalCell
    if (cell && Math.floor(x) === cell[0] && Math.floor(z) === cell[2] && Math.floor(y + 1e-3) === cell[1]) {
      const at = (dy) => this.bot.blockAt(new Vec3(cell[0], cell[1] + dy, cell[2]))
      const feet = at(0), head = at(1), floor = at(-1)
      if (!feet || !head || !floor) return 'chunk not loaded'
      const headOpen = head.name === 'nether_portal' || AIRLIKE.test(head.name)
      if (feet.name === 'nether_portal' && headOpen && floor.boundingBox === 'block' && !LAVA_LIKE.test(floor.name)) return null
    }
    return super.danger(x, z, y, targetY)
  }
}

function makeRouteIo({ bot, S: skills, ctx, api }) {
  const base = makeIo({ bot, S: skills, ctx, api })
  const vec = (pos) => new Vec3(pos[0], pos[1], pos[2])
  const dimension = () => normDim(bot.game && bot.game.dimension)
  const position = () => { const feet = bot.entity.position; return [Math.floor(feet.x), Math.floor(feet.y), Math.floor(feet.z)] }
  const walker = new PortalStepWalker({ bot, log: (line) => api.log('netherroute', line) })

  // evenIfStopped: the one move a stop still makes (out of a portal, back to where the bot stood), then the stop goes on
  async function step(pos, { intoPortal = false, evenIfStopped = false } = {}) {
    const from = bot.entity.position
    const to = { x: pos[0] + 0.5, y: pos[1], z: pos[2] + 0.5 }
    if (Math.hypot(to.x - from.x, to.z - from.z) > STEP_MAX || Math.abs(to.y - from.y) > 1.2) return false
    if (api.safehand && api.safehand.ensureSafeForMove) await api.safehand.ensureSafeForMove()
    walker.portalCell = intoPortal ? [...pos] : null
    walker.attach()
    try { await walker.walk([{ x: from.x, y: from.y, z: from.z }, to], { isAborted: () => !evenIfStopped && !!ctx.aborted, startIndex: 0 }) } finally { walker.detach(); walker.portalCell = null }
    if (!evenIfStopped) ctx.checkpoint()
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
  // does the body touch a portal block (the game sends a player whose box is inside one, not only the feet cell)?
  const touchingPortal = () => {
    const at = bot.entity.position
    for (const x of [at.x - 0.3, at.x + 0.3]) for (const z of [at.z - 0.3, at.z + 0.3]) for (const y of [at.y + 0.1, at.y + 1.7]) {
      const block = bot.blockAt(new Vec3(Math.floor(x), Math.floor(y), Math.floor(z)))
      if (block && block.name === 'nether_portal') return true
    }
    return false
  }
  async function enterPortal(portal, want) {
    if (!skills.inZone(vec(portal))) return false
    const from = dimension()
    const origin = position()
    try {
      await step(portal, { intoPortal: true })
      if (dimension() === from && !sameCell(position(), portal)) return false
      for (let waited = 0; waited < SWITCH_WAIT_MS && dimension() === from; waited += SWITCH_POLL_MS) await skills.wait(SWITCH_POLL_MS)
    } catch (error) {
      // a stop while the bot waits in the portal: the task ends, but a player left standing in it is sent through by the game a few seconds
      // later, alone (found on real physics: "supply stop" in the overworld portal and the bot crossed into the Nether). Step back out first.
      if (skills.isAbort(error) && dimension() === from && touchingPortal()) {
        try { await step(origin, { evenIfStopped: true }) } catch (stepError) { api.log('netherroute', 'could not step out of the portal after a stop: ' + stepError.message) }
      }
      throw error
    }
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
