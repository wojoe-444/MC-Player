// brain/shulkers/io: the body of the shulker recovery trip (issue #743, CIV-33). Chests use the iron farm's io (reach, line of sight, the work
// zone, private chests refused by S.store). Walks are plain (`escalate: false`: nothing dug, placed or bridged). Portals are only stepped into;
// gateways are only crossed by a thrown pearl at a gateway block in sight. The only fight is with a shulker in reach and in line of sight: any
// other entity is refused, so there is no way for this io to attack the dragon.
'use strict'
const { Vec3 } = require('vec3')
const { makeIo } = require('../ironfarm')
const { normDim } = require('../memory/world/ids')
const { SegmentWalker, LAVA_LIKE } = require('../nav/nether-walk')
const { STEP_MAX } = require('../netherroute/io')
const los = require('../los')
const HAZARD = new RegExp(`${LAVA_LIKE.source}|^(end_portal|end_gateway|water)$`)

const LONG_WALK = 96
const MELEE_REACH = 3
const SWING_REACH = MELEE_REACH - 0.1
const SWINGS = 12
const SWING_MS = 650
const SWITCH_WAIT_MS = 20000
const POLL_MS = 500
const TELEPORT_MIN = 64
const TABLE_RANGE = 16
const THROW_STEP = 3
// a landed pearl hurts 5 (vanilla); a throw only from 10 health up, so the landing leaves 5 or more
const PEARL_DAMAGE = 5
const PEARL_HEALTH = 10
const HEAL_MS = 120000
const SETTLE_MS = 20000
const SETTLE_POLL_MS = 250
const PURPUR = ['purpur_block', 'purpur_pillar', 'purpur_stairs', 'purpur_slab']
const WEAPON = /_(sword|axe)$/
const blockPos = (pos) => [Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)]
const OPEN_HEAD = /^(air|cave_air|void_air|end_portal)$/

// The nav SegmentWalker checks the floor under the cell ahead: under a stronghold's End portal is the portal room's lava pool (vanilla), so
// the step from the frame into the portal stopped on the frame with "hazard ahead: lava" and every trip ended "portal-dead" (physics lab, S1;
// the module test replaced the step with a teleport). An end_portal cell moves a player at the first touch, so its floor never matters:
// this walker lets a cell through whose feet block is end_portal, or that is open air right above one (the step down from a frame holding
// an eye, a full block high, or from the exit portal's rim), head open, only while the step aims into a portal; every other check (lava or
// fire at the feet, walls, holes, unloaded chunks) stays the walker's own.
class EndPortalStepWalker extends SegmentWalker {
  danger(x, z, y, targetY) {
    if (this.intoPortal) {
      const at = (dy) => this.bot.blockAt(new Vec3(Math.floor(x), Math.floor(y + 1e-3) + dy, Math.floor(z)))
      const head = at(1)
      for (let dy = 0; dy >= -2 && head && OPEN_HEAD.test(head.name); dy--) {
        const cell = at(dy)
        if (!cell) break
        if (cell.name === 'end_portal') return null
        if (!OPEN_HEAD.test(cell.name)) break
      }
    }
    return super.danger(x, z, y, targetY)
  }
}

// A thrown pearl falls: vanilla ThrownEnderpearl leaves the eye 0.1 lower at 1.5 blocks a tick, and each tick loses 0.03 to gravity and 1% to
// drag. Aimed straight at the gateway's centre from the declared stance (7 blocks; the plan allows 8) it fell 0.6 blocks, hit the bedrock
// under the gateway and pulled the bot onto the gateway's shell, 8 blocks over the island, with no way down (physics lab, S1). The aim now
// follows that flight through the blocks the bot knows: the flattest pitch whose path enters the gateway cell before it touches anything.
const PEARL = { speed: 1.5, gravity: 0.03, drag: 0.99, below: 0.1, ticks: 80, sample: 0.05 }
const solidAt = (block, cell, point) => {
  if (!block || block.boundingBox === 'empty') return false
  if (!Array.isArray(block.shapes) || !block.shapes.length) return block.boundingBox === 'block'
  const lx = point.x - cell.x, ly = point.y - cell.y, lz = point.z - cell.z
  return block.shapes.some(shape => lx >= shape[0] && lx <= shape[3] && ly >= shape[1] && ly <= shape[4] && lz >= shape[2] && lz <= shape[5])
}
// -> 'gateway' when the pearl thrown from `eye` at (yaw, pitch) enters the gateway cell first, else what stopped it
function pearlFlight(bot, eye, yaw, pitch, gateway) {
  let at = eye.offset(0, -PEARL.below, 0)
  let velocity = new Vec3(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)).scaled(PEARL.speed)
  const reach = Math.hypot(gateway[0] + 0.5 - at.x, gateway[2] + 0.5 - at.z) + 1.5
  for (let tick = 0; tick < PEARL.ticks; tick++) {
    if (Math.hypot(at.x - eye.x, at.z - eye.z) > reach) return 'overshoots'
    if (velocity.y < 0 && at.y < gateway[1] - 2) return 'falls short'
    velocity = new Vec3(velocity.x, velocity.y - PEARL.gravity, velocity.z).scaled(PEARL.drag)
    const length = velocity.norm(), steps = Math.max(1, Math.ceil(length / PEARL.sample))
    for (let step = 1; step <= steps; step++) {
      const point = at.plus(velocity.scaled(step / steps)), cell = point.floored()
      const block = bot.blockAt(cell)
      if (!block) return 'unloaded'
      if (cell.x === gateway[0] && cell.y === gateway[1] && cell.z === gateway[2]) return block.name === 'end_gateway' ? 'gateway' : 'no gateway'
      if (block.name === 'end_gateway') return 'another gateway'
      if (solidAt(block, cell, point)) return 'blocked'
    }
    at = at.plus(velocity)
  }
  return 'falls short'
}
function pearlAim(bot, eye, gateway) {
  const centre = new Vec3(gateway[0] + 0.5, gateway[1] + 0.5, gateway[2] + 0.5), offset = centre.minus(eye)
  const yaw = Math.atan2(-offset.x, -offset.z), straight = Math.atan2(offset.y, Math.hypot(offset.x, offset.z))
  for (let turn = 0; turn <= 1.2; turn += 0.01) {
    for (const pitch of [straight + turn, straight - turn]) {
      if (turn === 0 && pitch !== straight + turn) continue
      if (pitch > 1.5 || pitch < -1.5) continue
      if (pearlFlight(bot, eye, yaw, pitch, gateway) === 'gateway') return { yaw, pitch }
    }
  }
  return null
}

function makeShulkerIo({ api, bot, S: skills, ctx, log = () => {} }) {
  const base = makeIo({ bot, S: skills, ctx, api })
  const isAborted = () => !!(ctx && ctx.aborted)
  const vec = (pos) => new Vec3(pos[0], pos[1], pos[2])
  const navOf = () => (api.nav && api.nav.goto ? api.nav : null)
  const safeHands = async () => { try { await api.safehand.ensureSafeForMove() } catch {} }
  const dimension = () => normDim(bot.game && bot.game.dimension)
  const position = () => blockPos(bot.entity.position)
  const sees = (target) => { try { return !!skills.canSee(target) } catch { return false } }
  const levitationId = (() => { const byName = (bot.registry && bot.registry.effectsByName) || {}; const effect = byName.Levitation || byName.levitation; return effect ? effect.id : null })()

  async function walkTo(pos, { label = 'there', near = 3 } = {}) {
    const nav = navOf()
    if (!nav) return { ok: false, err: 'navigation is not loaded' }
    await safeHands()
    const me = bot.entity.position
    if (dimension() === 'overworld' && Math.hypot(pos[0] + 0.5 - me.x, pos[2] + 0.5 - me.z) > LONG_WALK && nav.nav) {
      const route = require('../nav/route')
      const legs = await route.travel({ nav: nav.nav, bot, goals: api.goals, map: null, log, isAborted }, { x: pos[0] + 0.5, y: pos[1], z: pos[2] + 0.5 }, {})
      ctx.checkpoint()
      if (!legs.ok) log(`long walk to ${label} ended (${legs.err}); trying the last stretch`)
    }
    const arrived = await nav.goto(new api.goals.GoalNear(pos[0], pos[1], pos[2], near), { label, ms: 60000, isAborted, escalate: false })
    ctx.checkpoint()
    return { ok: !!arrived.ok, err: arrived.err }
  }
  // one short straight step into a lit portal cell beside the bot (the Nether network's walker: the pathfinder avoids portal cells), then wait
  // for the dimension to change
  async function enterPortal(pos, want) {
    const from = dimension()
    const me = bot.entity.position
    const to = { x: pos[0] + 0.5, y: pos[1], z: pos[2] + 0.5 }
    if (Math.hypot(to.x - me.x, to.z - me.z) > STEP_MAX || Math.abs(to.y - me.y) > 1.2) return false
    await safeHands()
    const walker = new EndPortalStepWalker({ bot, log })
    walker.intoPortal = true
    walker.attach()
    try { await walker.walk([{ x: me.x, y: me.y, z: me.z }, to], { isAborted, startIndex: 0 }) } finally { walker.detach() }
    ctx.checkpoint()
    for (let waited = 0; waited < SWITCH_WAIT_MS && dimension() === from; waited += POLL_MS) await skills.wait(POLL_MS)
    if (dimension() !== want) return false
    await skills.wait(3000)
    return true
  }
  // standable cells (a full floor, two open cells, no portal or hazard) within `radius` blocks of `around` (the bot), nearest the bot first
  function standable(radius, rise = 3, around = null) {
    const me = bot.entity.position, here = around || me.floored(), out = []
    const open = (block) => !!block && block.boundingBox === 'empty' && !HAZARD.test(block.name)
    for (let dx = -radius; dx <= radius; dx++) for (let dz = -radius; dz <= radius; dz++) for (let dy = -rise; dy <= rise; dy++) {
      const feet = here.offset(dx, dy, dz)
      const floor = bot.blockAt(feet.offset(0, -1, 0))
      if (!floor || floor.boundingBox !== 'block' || HAZARD.test(floor.name) || !open(bot.blockAt(feet)) || !open(bot.blockAt(feet.offset(0, 1, 0)))) continue
      out.push({ feet, d: feet.offset(0.5, 0, 0.5).distanceTo(me) })
    }
    return out.sort((one, other) => one.d - other.d).map(entry => entry.feet)
  }
  // The return gateway hangs about 10 blocks over the outer arrival (vanilla puts it 10 above the island and the player on the island), and
  // its bedrock shell hides it from most of the cells below: the walk back to the arrival (`near: 1`) ended a cell off it, out of sight, and
  // the trip was stranded in the End with the shells (physics lab, S1). From a spot without sight or without a clear arc the bot steps
  // (plainly) to the nearest standable cell within 3 blocks from which the gateway is in view and a pearl arc enters it: a step to regain
  // the view, never a hunt round a wall.
  async function throwingSpot(pos, gateway) {
    const spots = []
    let tried = 0
    for (const feet of standable(THROW_STEP)) {
      const centre = feet.offset(0.5, 0, 0.5)
      if (!los.canSee(bot, gateway, centre)) continue
      if (++tried > 8) break
      if (!pearlAim(bot, los.eyeOf(bot, centre), pos)) continue
      spots.push(feet)
      if (spots.length >= 3) break
    }
    return walkToSpots(spots, 'a throwing spot')
  }
  // throw one pearl at a gateway block in line of sight, along an arc that enters it; teleported when the bot moved far within the wait
  // A landed pearl hurts 5. Home from a fight that ended on low health (7 after two bullets) the pearl back left the bot on 2-4 health in the
  // End (physics lab, S3d); a pearl at 5 or less kills. The bot waits (natural regeneration, eating when it can) until 10 health before a throw
  // and never throws when the landing could kill it.
  async function heal(want) {
    for (let waited = 0; waited < HEAL_MS && bot.health < want; waited += 1000) {
      ctx.checkpoint()
      try { if (skills.eat && bot.food < 18) await skills.eat() } catch (error) { if (skills.isAbort(error)) throw error }
      await skills.wait(1000)
    }
    return bot.health
  }
  async function throwPearl(pos) {
    const pearl = bot.inventory.items().find(stack => stack.name === 'ender_pearl')
    const gateway = skills.block(vec(pos))
    if (!pearl) return { thrown: false }
    if (!gateway || gateway.name !== 'end_gateway') return { thrown: false }
    if (bot.health < PEARL_HEALTH) {
      log(`health ${bot.health}: healing to ${PEARL_HEALTH} before a pearl throw (a landing hurts ${PEARL_DAMAGE})`)
      if ((await heal(PEARL_HEALTH)) <= PEARL_DAMAGE + 1) { log(`health ${bot.health}: a pearl landing could kill me, no throw`); return { thrown: false } }
    }
    let aim = sees(gateway) ? pearlAim(bot, skills.eye(), pos) : null
    if (!aim && (await throwingSpot(pos, gateway))) aim = sees(gateway) ? pearlAim(bot, skills.eye(), pos) : null
    if (!aim) { log(`no clear pearl arc into the gateway at ${pos.join(' ')} from here or a spot near`); return { thrown: false } }
    const before = skills.count('ender_pearl')
    const start = bot.entity.position.clone()
    await safeHands()
    await bot.equip(pearl, 'hand')
    await bot.look(aim.yaw, aim.pitch, true)
    try { bot.activateItem() } catch (error) { log('pearl throw failed: ' + error.message); return { thrown: false } }
    await skills.wait(200)
    if (skills.count('ender_pearl') >= before) return { thrown: false }
    for (let waited = 0; waited < 8000; waited += POLL_MS) {
      if (bot.entity.position.distanceTo(start) > TELEPORT_MIN) break
      await skills.wait(POLL_MS)
    }
    ctx.checkpoint()
    const teleported = bot.entity.position.distanceTo(start) > TELEPORT_MIN
    if (teleported) await skills.wait(2000)
    return { thrown: true, teleported, at: position() }
  }
  // only what a player standing here could see; a dragon counts when it is anywhere in the loaded world
  function scan(radius) {
    const me = bot.entity.position
    const entities = Object.values(bot.entities || {}).filter(entity => entity && entity.position && entity !== bot.entity)
    const near = (entity) => entity.position.distanceTo(me) <= radius
    const dropName = (entity) => { try { const dropped = entity.getDroppedItem && entity.getDroppedItem(); return dropped ? dropped.name : entity.itemName } catch { return entity.itemName } }
    const blocks = (names, count) => {
      let found = []
      try { found = bot.findBlocks({ matching: skills.blockIds(names), maxDistance: radius, count }) } catch {}
      return found.map(at => skills.block(at)).filter(block => block && sees(block)).map(block => blockPos(block.position))
    }
    return {
      dragon: entities.some(entity => entity.name === 'ender_dragon'),
      shulkers: entities.filter(entity => entity.name === 'shulker' && near(entity) && sees(entity)).map(entity => ({ id: entity.id, pos: blockPos(entity.position) })),
      shells: entities.filter(entity => entity.name === 'item' && dropName(entity) === 'shulker_shell' && near(entity)).map(entity => ({ id: entity.id, pos: blockPos(entity.position) })),
      purpur: blocks(PURPUR, 16),
      gateways: blocks(['end_gateway'], 4)
    }
  }
  // melee one shulker: walk into reach (plain walking), swing only with a clear line of sight, stop on low health or levitation
  async function fight(id) {
    const target = () => (bot.entities || {})[id]
    const first = target()
    if (!first || first.name !== 'shulker') return { outcome: 'refused' }
    // only a shulker in sight from here is engaged: the walk into reach keeps it in view, it never goes round a wall to hunt one
    if (!sees(first)) return { outcome: 'no-sight' }
    const weapon = bot.inventory.items().find(stack => WEAPON.test(stack.name))
    for (let swing = 0; swing < SWINGS; swing++) {
      ctx.checkpoint()
      const entity = target()
      if (!entity) return { outcome: 'gone' }
      if (levitating()) return { outcome: 'levitating' }
      if (bot.health < 8) return { outcome: 'low-health' }
      if (hitboxReach(entity) > SWING_REACH) {
        const spots = spotsNear(entity.position.floored(), (feet, eye) => hitboxReach(entity, eye) <= SWING_REACH - 0.2 && los.canSee(bot, entity, eye.offset(0, -los.EYE, 0)), { radius: 4 })
        if (spots.length) await walkToSpots(spots, 'a shulker')
        if (!target()) continue
        if (hitboxReach(entity) > SWING_REACH) return { outcome: 'unreachable' }
      }
      if (!sees(entity)) return { outcome: 'no-sight' }
      if (weapon && (!bot.heldItem || bot.heldItem.name !== weapon.name)) await bot.equip(weapon, 'hand')
      await bot.lookAt(entity.position.offset(0, (entity.height || 1) / 2, 0), true)
      bot.attack(entity)
      await skills.wait(SWING_MS)
    }
    return { outcome: target() ? 'alive' : 'gone' }
  }
  // -> true when the shell no longer lies on the ground. Two shells dropped together are both picked up by the walk to the first, so the
  // second was already gone and pickup said false: the trip booked a shell "left lying" that was in the bag (physics lab, S1). Whether the
  // bag gained is the trip's count (before and after); this only says whether the drop still lies there.
  // A shell is picked up by the player's box grown by 1 sideways and 0.5 up and down, so the walk ends where that box holds it, not on the
  // shell's own cell: a shell on a 2-high purpur block (where a shulker on top died) could never be walked onto, the walk failed and the
  // shell was left lying although one step beside the block picks it up (physics lab, S4).
  async function pickup(id) {
    const lying = () => !!(bot.entities || {})[id]
    const entity = (bot.entities || {})[id]
    if (!entity) return true
    const holds = (feet) => { const at = entity.position; return Math.abs(at.x - feet.x - 0.5) <= 1.2 && Math.abs(at.z - feet.z - 0.5) <= 1.2 && at.y >= feet.y - 0.6 && at.y <= feet.y + 2.1 }
    if (!holds(bot.entity.position.floored())) {
      const spots = spotsNear(entity.position.floored(), (feet) => holds(feet), { radius: 2, rise: 3, offsets: false })
      if (spots.length) await walkToSpots(spots, 'a shulker shell')
    }
    for (let waited = 0; waited < 1500 && lying(); waited += 300) await skills.wait(300)
    return !lying()
  }
  // the eye's distance to the closest point of an entity's box: what a client's 3.0 entity reach measures (the centre is up to 0.87 further
  // for a shulker). With the centre and a walk that had to end within 2 blocks of the shulker's own cell, a shulker on a 2-high purpur
  // pillar (in reach from the floor beside it) was "unreachable" and skipped (physics lab, S1).
  function hitboxReach(entity, eye = skills.eye()) {
    const half = (entity.width || 1) / 2, height = entity.height || 1, at = entity.position
    const x = Math.max(at.x - half, Math.min(eye.x, at.x + half)), y = Math.max(at.y, Math.min(eye.y, at.y + height)), z = Math.max(at.z - half, Math.min(eye.z, at.z + half))
    return eye.distanceTo(new Vec3(x, y, z))
  }
  // standable cells near `around` from which test(feet, eye) holds wherever in the cell the walk stops (its centre and 0.2 off it each way),
  // never a cell a shulker sits in, nearest the bot first
  function spotsNear(around, test, { radius = 4, rise = 3, max = 6, offsets = true } = {}) {
    const me = bot.entity.position
    const taken = new Set(Object.values(bot.entities || {}).filter(entity => entity && entity.name === 'shulker' && entity.position).map(entity => entity.position.floored().toString()))
    const out = []
    for (const feet of standable(radius, rise, around)) {
      if (taken.has(feet.toString()) || taken.has(feet.offset(0, 1, 0).toString())) continue
      const points = offsets ? [[0.5, 0.5], [0.3, 0.3], [0.7, 0.3], [0.3, 0.7], [0.7, 0.7]] : [[0.5, 0.5]]
      if (!points.every(([dx, dz]) => test(feet, feet.offset(dx, 1.62, dz)))) continue
      out.push({ feet, d: feet.offset(0.5, 0, 0.5).distanceTo(me) })
    }
    return out.sort((one, other) => one.d - other.d).slice(0, max).map(entry => entry.feet)
  }
  async function walkToSpots(spots, label) {
    const nav = navOf()
    if (!nav || !spots.length) return false
    await safeHands()
    const goal = spots.length === 1 ? new api.goals.GoalBlock(spots[0].x, spots[0].y, spots[0].z) : new api.goals.GoalCompositeAny(spots.map(feet => new api.goals.GoalBlock(feet.x, feet.y, feet.z)))
    const walked = await nav.goto(goal, { label, ms: 30000, isAborted, escalate: false })
    ctx.checkpoint()
    return !!walked.ok
  }
  function levitating() { const effects = bot.entity.effects || {}; return levitationId !== null && !!effects[levitationId] }
  // S.craft puts the crafting table from the bag down beside the bot when no table is within 4.5 blocks (and digs it back after), crafts a
  // new one from the bot's own planks when it has none, walks to a known table with the escalating go-to, and crafts a missing chest from
  // the bot's own planks. At home that placed and dug a table beside the chest, 7 blocks from the home table (physics lab, S1), against
  // this job's rule (nothing placed or dug). So the box is crafted only at a table that already stands near the chest, reached by a plain
  // walk, and only from what the bag holds.
  const plainWalk = (goal, options = {}) => skills.goto(goal, { ...options, dig: false, escalate: false })
  async function standingTable() {
    const ready = () => { const table = skills.tableNear(4); return table && sees(table) ? table : null }
    if (ready()) return ready()
    const known = skills.knownTable(TABLE_RANGE)
    if (!known) return null
    await base.goto(blockPos(known.position))
    return ready()
  }
  return {
    ...base,
    dimension, position, walkTo, enterPortal, throwPearl, scan, fight, pickup, levitating,
    // A shulker bullet levitates for 10 s and the fall after it hurts. One settle was a 1.5 s wait: six of them (9 s) ended the fights with "I
    // kept floating" while the bot still floated, and the walk home began in the air; the shell lying on the purpur pillar was left behind
    // (physics lab, S3c). A settle now waits until the levitation is over and the feet are on the ground (bounded).
    settle: async () => {
      for (let waited = 0; waited < SETTLE_MS && (levitating() || !bot.entity.onGround); waited += SETTLE_POLL_MS) await skills.wait(SETTLE_POLL_MS)
    },
    blockName: (pos) => { const block = skills.block(vec(pos)); return block ? block.name : null },
    health: () => bot.health,
    food: () => bot.inventory.items().filter(stack => skills.consts.FOOD_VALUE && skills.consts.FOOD_VALUE[stack.name]).reduce((sum, stack) => sum + stack.count, 0),
    hasWeapon: () => bot.inventory.items().some(stack => WEAPON.test(stack.name)),
    craft: async (item, count) => {
      try {
        const table = await standingTable()
        if (!table) { log(`no crafting table stands within ${TABLE_RANGE} blocks of the chest: nothing crafted`); return false }
        return !!(await skills.craft(item, count, { onHandOnly: true, tableWalk: plainWalk }))
      } catch (error) { if (skills.isAbort(error)) throw error; log('craft failed: ' + error.message); return false }
    }
  }
}

module.exports = { makeShulkerIo, EndPortalStepWalker, pearlAim, pearlFlight, MELEE_REACH, PURPUR }
