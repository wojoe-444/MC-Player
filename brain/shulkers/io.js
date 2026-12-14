// brain/shulkers/io: the body of the shulker recovery trip (issue #743, CIV-33). Chests use the iron farm's io (reach, line of sight, the work
// zone, private chests refused by S.store). Walks are plain (`escalate: false`: nothing dug, placed or bridged). Portals are only stepped into;
// gateways are only crossed by a thrown pearl at a gateway block in sight. The only fight is with a shulker in reach and in line of sight: any
// other entity is refused, so there is no way for this io to attack the dragon.
'use strict'
const { Vec3 } = require('vec3')
const { makeIo } = require('../ironfarm')
const { normDim } = require('../memory/world/ids')
const { SegmentWalker } = require('../nav/nether-walk')
const { STEP_MAX } = require('../netherroute/io')

const LONG_WALK = 96
const MELEE_REACH = 3
const SWINGS = 12
const SWING_MS = 650
const SWITCH_WAIT_MS = 20000
const POLL_MS = 500
const TELEPORT_MIN = 64
const PURPUR = ['purpur_block', 'purpur_pillar', 'purpur_stairs', 'purpur_slab']
const WEAPON = /_(sword|axe)$/
const blockPos = (pos) => [Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)]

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
    const walker = new SegmentWalker({ bot, log })
    walker.attach()
    try { await walker.walk([{ x: me.x, y: me.y, z: me.z }, to], { isAborted, startIndex: 0 }) } finally { walker.detach() }
    ctx.checkpoint()
    for (let waited = 0; waited < SWITCH_WAIT_MS && dimension() === from; waited += POLL_MS) await skills.wait(POLL_MS)
    if (dimension() !== want) return false
    await skills.wait(3000)
    return true
  }
  // throw one pearl at a gateway block in line of sight; teleported when the bot moved far within the wait
  async function throwPearl(pos) {
    const pearl = bot.inventory.items().find(stack => stack.name === 'ender_pearl')
    const gateway = skills.block(vec(pos))
    if (!pearl) return { thrown: false }
    if (!gateway || gateway.name !== 'end_gateway' || !sees(gateway)) return { thrown: false }
    const before = skills.count('ender_pearl')
    const start = bot.entity.position.clone()
    await safeHands()
    await bot.equip(pearl, 'hand')
    await bot.lookAt(vec(pos).offset(0.5, 0.5, 0.5), true)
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
    const weapon = bot.inventory.items().find(stack => WEAPON.test(stack.name))
    for (let swing = 0; swing < SWINGS; swing++) {
      ctx.checkpoint()
      const entity = target()
      if (!entity) return { outcome: 'gone' }
      if (levitating()) return { outcome: 'levitating' }
      if (bot.health < 8) return { outcome: 'low-health' }
      if (skills.eye().distanceTo(entity.position.offset(0, 0.5, 0)) > MELEE_REACH) {
        const walked = await walkTo(blockPos(entity.position), { label: 'a shulker', near: 2 })
        if (!walked.ok || skills.eye().distanceTo(entity.position.offset(0, 0.5, 0)) > MELEE_REACH) return { outcome: 'unreachable' }
      }
      if (!sees(entity)) return { outcome: 'no-sight' }
      if (weapon && (!bot.heldItem || bot.heldItem.name !== weapon.name)) await bot.equip(weapon, 'hand')
      await bot.lookAt(entity.position.offset(0, 0.5, 0), true)
      bot.attack(entity)
      await skills.wait(SWING_MS)
    }
    return { outcome: target() ? 'alive' : 'gone' }
  }
  async function pickup(id) {
    const entity = (bot.entities || {})[id]
    if (!entity) return false
    const walked = await walkTo(blockPos(entity.position), { label: 'a shulker shell', near: 0 })
    await skills.wait(600)
    return walked.ok && !(bot.entities || {})[id]
  }
  function levitating() { const effects = bot.entity.effects || {}; return levitationId !== null && !!effects[levitationId] }
  return {
    ...base,
    dimension, position, walkTo, enterPortal, throwPearl, scan, fight, pickup, levitating,
    settle: () => skills.wait(1500),
    blockName: (pos) => { const block = skills.block(vec(pos)); return block ? block.name : null },
    health: () => bot.health,
    food: () => bot.inventory.items().filter(stack => skills.consts.FOOD_VALUE && skills.consts.FOOD_VALUE[stack.name]).reduce((sum, stack) => sum + stack.count, 0),
    hasWeapon: () => bot.inventory.items().some(stack => WEAPON.test(stack.name)),
    craft: async (item, count) => { try { return !!(await skills.craft(item, count)) } catch (error) { if (skills.isAbort(error)) throw error; log('craft failed: ' + error.message); return false } }
  }
}

module.exports = { makeShulkerIo, MELEE_REACH, PURPUR }
