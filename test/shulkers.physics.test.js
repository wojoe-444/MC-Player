'use strict'
// brain/shulkers (CIV-33, the post-dragon shulker recovery trip) on REAL mineflayer-pathfinder + prismarine-physics (tools/ladderlab/world over
// test/nav.helpers): offline, virtual time, no server. The module is driven through its own chat commands and its own scheduler task
// (register(api) -> "shulker start" / "shulker home" -> task.run(ctx)) over the real autopilot body skills (brain/autopilot/skills.js:
// S.goto, S.store, S.craft, S.canSee), the real Navigator at its PRODUCTION default `escalate: true`, the real brain/nav/route.js long-walk
// legs and the real nav SegmentWalker (the step into a portal).
//
// Model rules (what the lab enforces):
//   - dimensions: the overworld and the End are regions of one block map, hundreds of blocks apart (no sight or path between them);
//     bot.game.dimension says which one the bot is in. A dimension change emits 'respawn' and 'forcedMove' as mineflayer does.
//   - End portals: a player whose box touches the vanilla portal shape (y + 0.375 .. y + 0.75 of an end_portal cell) is moved at once (no
//     delay, as in vanilla): from the overworld to the End spawn platform (100.5 49 0.5), from the End to the overworld respawn point.
//   - ender pearls: bot.activateItem with a pearl in hand uses one up and throws it from the eye (0.1 lower) at 1.5 blocks per tick along
//     the look; each tick gravity 0.03 and drag 0.99 (vanilla ThrownEnderpearl), no random spread. A pearl that enters an end_gateway cell
//     takes its thrower through: the thrower lands where vanilla's findExitPosition puts it (on the tallest non-bedrock full block within 5
//     of the linked gateway), 5 damage. A pearl that hits a block lands there and the thrower is moved to it, 5 damage.
//   - end gateways have vanilla's bedrock shell (a cross at y +-1, a cap at y +-2) and are open at their own level.
//   - shulkers: a 1x1x1 box on the block they sit on, 30 health, open while a player is near (no armour), 6 damage a hit with an iron sword
//     once per 10 ticks (hurt time); a dead shulker drops the shells the scenario gives it as item entities. A regular player's client hits
//     an entity only within 3.0 blocks of the eye (to the closest point of its hitbox) and with the crosshair on it (a clear ray from the eye
//     to its centre, head or feet): anything else is refused and recorded.
//   - items: drops are ITEM ENTITIES that fall and are picked up only when the player's box, grown by 1 sideways and 0.5 up and down,
//     touches them, after a 10 tick pickup delay (vanilla). An item still lying at the end is a pile the rules forbid, or a reported loss.
//   - containers and the crafting table: opened or used only within 4.5 blocks of the eye with the crosshair on them; a placement or a dig
//     is recorded (the lab's dig and place enforce reach and sight); none is authorised in this job.
//   - body: levitation (the effect prismarine-physics applies) and fall damage (one point a block beyond 3) are modelled; natural
//     regeneration heals 1 a 80 ticks with full food. Shulker bullets are a scenario event (4 damage and 10 s of levitation), not entities.
//   - fairness: every physics tick on the ground moves under 0.35 blocks, an airborne one under 0.52 (vanilla sprint-jump), plus at most one
//     pathfinder recentring per walk; every other large move is a portal or pearl transfer the lab made (listed in `hops`).
// NOT modelled (unproven on a live server): chunk loading after a dimension change, shulker AI (aim, bullets as entities, peeking and the
// closed-shell armour, teleporting away when hurt), the dragon's flight, endermen, the 1.21 pearl flying on through the gateway (the
// thrower lands at the exit position here), pearl spread, entity collision (the bot can walk through a shulker), hunger, window latency.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const Module = require('node:module')
const { rig, Vec3, mcData, goals } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSkills = require('../brain/autopilot/skills')
const makeSafehand = require('../brain/safehand')
const losLib = require('../brain/los')
const { Recipe } = require('prismarine-recipe')(mcData)

const REACH = 4.5
const ENTITY_REACH = 3.0
const CHEST_SLOTS = 27
const LEVITATION = mcData.effectsByName.Levitation.id
const key = (p) => `${p.x},${p.y},${p.z}`

// ---------------------------------------------------------------- shared: mutants, virtual time, step log, fairness ----------------------------------------------------------------

// a copy of a production module with pieces of its text changed: mutant(rel, from, to) or mutant(rel, [[from, to], ...])
function mutant(rel, from, to) {
  const file = require.resolve(rel)
  let source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  for (const [a, b] of Array.isArray(from) ? from : [[from, to]]) {
    assert.ok(source.includes(a), `the mutation target is still in ${rel}: ${a}`)
    source = source.split(a).join(b)
  }
  const copy = new Module(file, module)
  copy.filename = file
  copy.paths = Module._nodeModulePaths(path.dirname(file))
  copy._compile(source, file)
  return copy.exports
}
// brain/shulkers (index.js) with one of its own files swapped for a mutant copy (index.js requires the sibling when it is compiled)
function withSibling(sibling, from, to) {
  const changes = Array.isArray(from) ? from : [[from, to]]
  const siblingFile = require.resolve(sibling)
  require(sibling)
  const cached = require.cache[siblingFile], real = cached.exports
  cached.exports = mutant(sibling, changes)
  try { return mutant('../brain/shulkers', [["'use strict'", "'use strict'"]]) } finally { cached.exports = real }
}

function virtualTime(context, sim, bot) {
  const began = Date.now()
  context.mock.method(Date, 'now', () => began + sim.now())
  const timers = new Set(), realClear = global.clearTimeout
  context.mock.method(global, 'setTimeout', (fn, ms = 0, ...args) => {
    const handle = { at: sim.now() + Math.max(0, ms), fn, args, unref: () => handle, ref: () => handle, hasRef: () => false }
    timers.add(handle)
    return handle
  })
  context.mock.method(global, 'clearTimeout', handle => { if (!timers.delete(handle)) realClear(handle) })
  bot.on('physicsTick', () => {
    for (const handle of [...timers]) if (handle.at <= sim.now() && timers.delete(handle)) handle.fn(...handle.args)
  })
}
function quietSkills(bot) {
  bot._lastResyncAt = Infinity
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
}
function stepLog(sim, bot) {
  const steps = []
  let last = bot.entity.position.clone()
  const snapped = (value, before) => value !== before && Math.abs(value - Math.floor(value) - 0.5) < 1e-9
  bot.on('physicsTick', () => {
    const here = bot.entity.position
    const idle = Object.values(bot.controlState).every(held => !held)
    steps.push({ tick: sim.ticks, distance: Math.hypot(here.x - last.x, here.z - last.z), recentred: idle && (snapped(here.x, last.x) || snapped(here.z, last.z)), airborne: !!bot.controlState.jump || !bot.entity.onGround, at: here.clone() })
    last = here.clone()
  })
  return steps
}

// every dig and place refused by default; every walk plain; every tick a physics step except the lab's own transfers (portals, pearls)
function playedFairly(s, { plain = true } = {}) {
  const { sim, walks, steps, hops } = s
  assert.deepEqual(sim.dug, [], 'nothing dug')
  assert.deepEqual(sim.placed, [], 'nothing placed')
  assert.deepEqual(sim.refused, [], 'nothing refused (reach, line of sight, entity reach, crosshair)')
  if (plain) for (const walk of walks) assert.deepEqual([walk.escalate, !!walk.startAtDig], [false, false], JSON.stringify(walk))
  // a transfer happens inside a tick's listeners: the step log sees it on that tick or the next
  const hopTicks = new Set(hops.flatMap(hop => [hop.tick, hop.tick + 1]))
  const moved = steps.filter(step => step.distance > 1e-6 && !(hopTicks.has(step.tick) && step.distance > 0.5))
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  const biggest = Math.max(0, ...physics.map(step => step.distance))
  assert.ok(physics.every(step => step.distance < (step.airborne ? 0.52 : 0.35)), JSON.stringify(physics.filter(step => step.distance >= (step.airborne ? 0.52 : 0.35))))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  assert.ok(snaps.length <= walks.length + hops.length, JSON.stringify({ snaps, walks: walks.length }))
  return { ticks: steps.length, walked: +steps.reduce((sum, step) => sum + (hopTicks.has(step.tick) && step.distance > 0.5 ? 0 : step.distance), 0).toFixed(1), maxPhysicsStep: +biggest.toFixed(3), snaps: snaps.length, walks: walks.length, hops: hops.length }
}
function put(sim, bot, cell, name, props) {
  const old = bot.blockAt(new Vec3(...cell))
  if (name === 'air') sim.clear(...cell); else sim.set(...cell, name, props)
  bot.emit('blockUpdate', old, bot.blockAt(new Vec3(...cell)))
}
function tmpDir(context, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const registry = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  context.after(() => {
    if (registry === undefined) delete process.env.BOT_REGISTRY
    else process.env.BOT_REGISTRY = registry
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

// ---------------------------------------------------------------- reach and sight (the crosshair on any part of the block) ----------------------------------------------------------------

function sightRules(sim, bot) {
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const distance = (block) => eye().distanceTo(block.position.offset(0.5, 0.5, 0.5))
  const seen = (block) => {
    const b = bot.blockAt(block.position), sh = (b && b.shapes && b.shapes[0]) || [0, 0, 0, 1, 1, 1]
    const mid = [(sh[0] + sh[3]) / 2, (sh[1] + sh[4]) / 2, (sh[2] + sh[5]) / 2], half = [(sh[3] - sh[0]) / 2, (sh[4] - sh[1]) / 2, (sh[5] - sh[2]) / 2]
    const points = [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].map(([x, y, z]) => block.position.offset(mid[0] + x * half[0] * 0.8, mid[1] + y * half[1] * 0.8, mid[2] + z * half[2] * 0.8))
    const from = eye()
    return points.some(p => { const offset = p.minus(from), length = offset.norm(); const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.01); return !!hit && key(hit.position) === key(block.position) })
  }
  const usable = (block) => distance(block) <= REACH && seen(block)
  const nextTick = () => new Promise(resolve => bot.once('physicsTick', resolve))
  return { eye, distance, seen, usable, nextTick }
}
const bagItem = (bot, name) => bot.inventory.items().find(item => item.name === name)
function takeFromBag(bot, name, count) {
  const item = bagItem(bot, name)
  if (!item || item.count < count) throw new Error(`not enough ${name} in the bag`)
  item.count -= count
}

// ---------------------------------------------------------------- chests and the crafting table ----------------------------------------------------------------

function installChests(sim, bot, contents, rules, opens, refusals) {
  const chests = new Map()
  for (const [position, stacks] of contents) {
    const slots = Array(CHEST_SLOTS).fill(null)
    stacks.forEach((stack, index) => { slots[index] = { ...stack } })
    chests.set(position.join(','), slots)
  }
  const stackSize = (name) => mcData.itemsByName[name].stackSize
  bot.openContainer = async (block) => {
    const at = key(block.position), slots = chests.get(at)
    if (!slots) throw new Error('no container at ' + at)
    const distance = rules.distance(block)
    if (!rules.usable(block)) {
      refusals.push({ chest: at, distance: +distance.toFixed(2), seen: rules.seen(block), tick: sim.ticks })
      return new Promise(() => {})
    }
    await rules.nextTick()
    opens.push({ chest: at, distance: +distance.toFixed(2), tick: sim.ticks })
    const stillInReach = () => rules.distance(block) <= REACH
    return {
      inventoryStart: CHEST_SLOTS,
      containerItems: () => slots.filter(Boolean).map(stack => ({ ...stack, type: mcData.itemsByName[stack.name].id })),
      async withdraw() { throw new Error('this job takes nothing out of a chest') },
      async deposit(type, metadata, count) {
        await rules.nextTick()
        if (!stillInReach()) throw new Error('window closed: out of reach')
        const name = mcData.items[type].name, carried = bagItem(bot, name), max = stackSize(name)
        let left = Math.min(count, carried ? carried.count : 0)
        const wanted = left
        for (const stack of slots) {
          if (!stack || stack.name !== name || left <= 0) continue
          const moved = Math.min(left, max - stack.count)
          stack.count += moved; left -= moved
        }
        while (left > 0) {
          const index = slots.findIndex(stack => !stack)
          if (index < 0) break
          slots[index] = { name, count: Math.min(left, max) }
          left -= slots[index].count
        }
        if (left === wanted) throw new Error('nothing deposited')
        carried.count -= wanted - left
      },
      close() {}
    }
  }
  const held = (position, name) => (chests.get(position.join(',')) || []).filter(stack => stack && stack.name === name).reduce((sum, stack) => sum + stack.count, 0)
  const contentsOf = (position) => { const out = {}; for (const stack of chests.get(position.join(',')) || []) if (stack) out[stack.name] = (out[stack.name] || 0) + stack.count; return out }
  return { held, contentsOf }
}

function installCrafting(sim, bot, rules, crafts, refusals) {
  const have = (id) => bot.inventory.items().filter(item => item.type === id).reduce((sum, item) => sum + item.count, 0)
  const enough = (recipe, times) => recipe.delta.every(d => d.count >= 0 || have(d.id) + times * d.count >= 0)
  bot.inventory.count = (id) => have(typeof id === 'string' ? mcData.itemsByName[id].id : id)
  bot.recipesAll = (id, metadata, table) => Recipe.find(id, metadata).filter(recipe => !!table || !recipe.requiresTable)
  bot.recipesFor = (id, metadata, minResultCount, table) => bot.recipesAll(id, metadata, table).filter(recipe => enough(recipe, 1))
  bot.craft = async (recipe, count = 1, table) => {
    if (recipe.requiresTable && !table) throw new Error('recipe requires craftingTable')
    if (table && !rules.usable(table)) { refusals.push({ table: key(table.position), tick: sim.ticks }); throw new Error('crafting table out of reach or out of view') }
    await rules.nextTick()
    if (!enough(recipe, count)) throw new Error('missing ingredient')
    for (const d of recipe.delta) {
      const name = mcData.items[d.id].name
      if (d.count < 0) takeFromBag(bot, name, -d.count * count); else sim.give(name, d.count * count)
    }
    crafts.push({ result: mcData.items[recipe.result.id].name, count: recipe.result.count * count, table: table ? key(table.position) : null, tick: sim.ticks })
  }
}

// mineflayer's findBlocks/findBlock metric (lib/plugins/blocks.js): from the floored point to the block's integer position
function installFindBlocks(bot) {
  const scan = bot.findBlocks
  bot.findBlocks = (options = {}) => {
    const point = (options.point || bot.entity.position).floored(), max = options.maxDistance || 16
    const saved = bot.entity.position
    bot.entity.position = point.offset(0.5, 0, 0.5)
    let found
    try { found = scan({ ...options, maxDistance: max + 2, count: 100000 }) } finally { bot.entity.position = saved }
    return found.filter(p => p.distanceTo(point) <= max).sort((a, b) => a.distanceTo(point) - b.distanceTo(point)).slice(0, options.count || 1)
  }
  bot.findBlock = (options) => { const [p] = bot.findBlocks({ ...options, count: 1 }); return p ? bot.blockAt(p) : null }
}

// ---------------------------------------------------------------- item entities: fall, pickup delay and pickup box ----------------------------------------------------------------

function installItems(sim, bot) {
  let nextId = 5000
  const pickups = [], spawned = []
  const spawn = (name, count, at) => {
    const entity = { id: ++nextId, name: 'item', displayName: 'Item', type: 'object', position: at.clone(), height: 0.25, width: 0.25, age: 0, itemName: name, count, dimension: bot.game.dimension, getDroppedItem: () => ({ name, count }) }
    bot.entities[entity.id] = entity
    spawned.push({ id: entity.id, name, count, at: at.toArray().map(v => +v.toFixed(2)), tick: sim.ticks })
    return entity
  }
  bot.on('physicsTick', () => {
    const p = bot.entity.position
    for (const entity of Object.values(bot.entities)) {
      if (entity.name !== 'item') continue
      const e = entity.position, ny = e.y - 0.4, under = bot.blockAt(new Vec3(e.x, Math.floor(ny), e.z))
      if (under && under.boundingBox !== 'empty' && Math.floor(ny) < Math.floor(e.y) + 1) e.y = Math.max(ny, Math.floor(ny) + 1)
      else if (!under || under.boundingBox === 'empty') e.y = ny
      if (++entity.age < 10 || entity.dimension !== bot.game.dimension) continue
      if (Math.abs(e.x - p.x) <= 1.425 && Math.abs(e.z - p.z) <= 1.425 && e.y + 0.25 >= p.y - 0.5 && e.y <= p.y + 2.3) {
        sim.give(entity.itemName, entity.count)
        delete bot.entities[entity.id]
        pickups.push({ id: entity.id, name: entity.itemName, count: entity.count, tick: sim.ticks })
      }
    }
  })
  const lying = () => Object.values(bot.entities).filter(entity => entity.name === 'item').map(entity => ({ id: entity.id, name: entity.itemName, count: entity.count, at: entity.position.floored().toArray() }))
  const lyingCount = (name) => lying().filter(i => i.name === name).reduce((a, i) => a + i.count, 0)
  return { spawn, pickups, spawned, lying, lyingCount }
}

// ---------------------------------------------------------------- the body: health, regeneration, fall damage, levitation ----------------------------------------------------------------

function installBody(sim, bot) {
  const body = { damage: [], fallStart: null, maxY: -Infinity }
  bot.hurt = (amount, why) => { bot.health = Math.max(0, bot.health - amount); body.damage.push({ tick: sim.ticks, amount, why, health: bot.health }); bot.emit('health') }
  let regenTick = 0
  bot.on('physicsTick', () => {
    const e = bot.entity
    // effects tick down (prismarine-physics reads bot.entity.effects for levitation)
    for (const [id, effect] of Object.entries(e.effects)) if (--effect.duration <= 0) { delete e.effects[id]; bot.emit('entityEffectEnd', e, { id: Number(id) }) }
    // fall damage: one point a block beyond 3, counted from the highest point since the feet left the ground (levitation counts)
    if (!e.onGround) { body.maxY = Math.max(body.maxY, e.position.y); if (body.fallStart === null) body.fallStart = e.position.y }
    else {
      if (body.fallStart !== null) { const fall = body.maxY - e.position.y; if (fall > 3.5) bot.hurt(Math.floor(fall - 3), 'fall ' + fall.toFixed(1)) }
      body.fallStart = null; body.maxY = -Infinity
    }
    if (bot.health > 0 && bot.health < 20 && ++regenTick >= 80) { regenTick = 0; bot.health = Math.min(20, bot.health + 1) }
  })
  body.levitate = (ticks = 200) => { bot.entity.effects[LEVITATION] = { id: LEVITATION, amplifier: 0, duration: ticks } }
  body.resetFall = () => { body.fallStart = null; body.maxY = -Infinity }
  return body
}

// ---------------------------------------------------------------- dimensions: End portals, gateways and pearls ----------------------------------------------------------------

const END_SPAWN = [100.5, 49, 0.5]
// vanilla TheEndGatewayBlockEntity.findExitPosition: the tallest full, non-bedrock block within 5 of the linked gateway (2 above it), the
// first found on ties, the feet one above it
function exitPosition(sim, bot, gateway) {
  let best = null
  for (let i = -5; i <= 5; i++) for (let j = -5; j <= 5; j++) {
    if (i === 0 && j === 0) continue
    for (let y = sim.bounds.y1; y > (best ? best[1] : sim.bounds.y0); y--) {
      const b = bot.blockAt(new Vec3(gateway[0] + i, y, gateway[2] + j))
      if (b && b.name !== 'bedrock' && b.shapes && b.shapes.length === 1 && b.shapes[0].join() === '0,0,0,1,1,1') { best = [gateway[0] + i, y, gateway[2] + j]; break }
    }
  }
  return best ? [best[0] + 0.5, best[1] + 1, best[2] + 0.5] : [gateway[0] + 0.5, gateway[1] + 3, gateway[2] + 0.5]
}

function installDimensions(sim, bot, body, { spawn, gateways }) {
  const hops = [], throws = [], pearls = []
  const move = (to, dimension, why) => {
    const from = bot.entity.position.clone(), changed = dimension !== bot.game.dimension
    bot.game.dimension = dimension
    bot.entity.position = new Vec3(...to)
    bot.entity.velocity = new Vec3(0, 0, 0)
    body.resetFall()
    hops.push({ tick: sim.ticks, why, from: from.floored().toArray(), to: bot.entity.position.floored().toArray(), dimension })
    if (changed) bot.emit('respawn')
    bot.emit('forcedMove')
  }
  // the vanilla end_portal shape (y 0.375 .. 0.75) touched by the player's box
  const touchesPortal = () => {
    const p = bot.entity.position
    for (let x = Math.floor(p.x - 0.3); x <= Math.floor(p.x + 0.3); x++) for (let z = Math.floor(p.z - 0.3); z <= Math.floor(p.z + 0.3); z++) for (let y = Math.floor(p.y) - 1; y <= Math.floor(p.y + 1.8); y++) {
      const b = bot.blockAt(new Vec3(x, y, z))
      if (b && b.name === 'end_portal' && p.y < y + 0.75 && p.y + 1.8 > y + 0.375) return true
    }
    return false
  }
  bot.on('physicsTick', () => {
    if (touchesPortal()) {
      if (bot.game.dimension === 'minecraft:overworld') move(END_SPAWN, 'minecraft:the_end', 'stronghold portal')
      else move(spawn, 'minecraft:overworld', 'exit portal')
    }
    for (const pearl of pearls.splice(0)) {
      if (pearl.dimension !== bot.game.dimension) continue
      pearl.vel = pearl.vel.offset(0, -0.03, 0).scaled(0.99)
      const to = pearl.pos.plus(pearl.vel), d = pearl.vel.norm(), dir = pearl.vel.scaled(1 / d)
      let landed = null, gateway = null, last = pearl.pos
      for (let s = 0.05; s <= d + 1e-9; s += 0.05) {
        const p = pearl.pos.plus(dir.scaled(Math.min(s, d))), b = bot.blockAt(p)
        if (b && b.name === 'end_gateway') { gateway = b.position.toArray(); break }
        if (b && b.shapes && b.shapes.some(sh => { const l = p.minus(b.position); return l.x >= sh[0] && l.x <= sh[3] && l.y >= sh[1] && l.y <= sh[4] && l.z >= sh[2] && l.z <= sh[5] })) { landed = { at: last, block: b.name, cell: b.position.toArray() }; break }
        last = p
      }
      pearl.path.push(to.toArray().map(v => +v.toFixed(2)))
      if (gateway) {
        const link = gateways.find(g => g.at.join() === gateway.join())
        pearl.throw.result = { gateway, tick: sim.ticks }
        if (link) { move(exitPosition(sim, bot, link.to), bot.game.dimension, 'gateway ' + gateway.join(' ')); bot.hurt(5, 'pearl') }
        continue
      }
      if (landed) {
        // vanilla moves the thrower to the pearl; a side hit is backed off the face so the body is not inside the block
        const at = landed.at.minus(new Vec3(dir.x, 0, dir.z).scaled(0.31))
        pearl.throw.result = { landed: landed.cell, block: landed.block, tick: sim.ticks }
        move(at.toArray(), bot.game.dimension, 'pearl landing on ' + landed.block)
        bot.hurt(5, 'pearl')
        continue
      }
      pearl.pos = to
      if (++pearl.age < 200 && to.y > sim.bounds.y0) pearls.push(pearl)
      else pearl.throw.result = { lost: true }
    }
  })
  bot.activateItem = () => {
    const held = bot.heldItem
    if (!held || held.name !== 'ender_pearl' || held.count <= 0) return
    held.count--
    const yaw = bot.entity.yaw, pitch = bot.entity.pitch
    const dir = new Vec3(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch))
    const record = { tick: sim.ticks, from: bot.entity.position.floored().toArray(), yaw: +yaw.toFixed(3), pitch: +pitch.toFixed(3), result: null }
    throws.push(record)
    pearls.push({ pos: bot.entity.position.offset(0, 1.52, 0), vel: dir.scaled(1.5), dimension: bot.game.dimension, age: 0, throw: record, path: [] })
  }
  return { hops, throws, pearls }
}

// ---------------------------------------------------------------- shulkers and the dragon: entity reach 3.0 and crosshair ----------------------------------------------------------------

function installMobs(sim, bot, items, rules) {
  let nextId = 300
  const log = []
  const boxOf = (e) => ({ x0: e.position.x - e.width / 2, x1: e.position.x + e.width / 2, y0: e.position.y, y1: e.position.y + e.height, z0: e.position.z - e.width / 2, z1: e.position.z + e.width / 2 })
  const reachTo = (e) => {
    const b = boxOf(e), eye = rules.eye()
    const cx = Math.max(b.x0, Math.min(eye.x, b.x1)), cy = Math.max(b.y0, Math.min(eye.y, b.y1)), cz = Math.max(b.z0, Math.min(eye.z, b.z1))
    return eye.distanceTo(new Vec3(cx, cy, cz))
  }
  const inView = (e) => {
    const b = boxOf(e), eye = rules.eye()
    return [0.15, 0.5, 0.85].some(f => {
      const p = new Vec3((b.x0 + b.x1) / 2, b.y0 + (b.y1 - b.y0) * f, (b.z0 + b.z1) / 2), d = p.minus(eye), len = d.norm()
      return !bot.world.raycast(eye, d.scaled(1 / len), len)
    })
  }
  const shulker = (cell, drops) => {
    const id = ++nextId
    bot.entities[id] = { id, name: 'shulker', displayName: 'Shulker', type: 'mob', kind: 'Hostile mobs', position: new Vec3(cell[0] + 0.5, cell[1], cell[2] + 0.5), height: 1, width: 1, metadata: [], health: 30, hurt: 0, drops, dimension: 'minecraft:the_end', cell: [...cell] }
    return bot.entities[id]
  }
  const dragon = (at) => {
    const id = ++nextId
    bot.entities[id] = { id, name: 'ender_dragon', displayName: 'Ender Dragon', type: 'mob', position: new Vec3(...at), height: 8, width: 16, metadata: [], health: 200, dimension: 'minecraft:the_end' }
    return bot.entities[id]
  }
  bot.attack = (e) => {
    const live = bot.entities[e.id]
    log.push({ tick: sim.ticks, attack: e.id, name: e.name, d: live ? +reachTo(live).toFixed(2) : null })
    if (!live) return
    const d = reachTo(live)
    if (d > ENTITY_REACH) { sim.refused.push({ tick: sim.ticks, why: 'attack-out-of-entity-reach', mob: live.name, d: +d.toFixed(2) }); return }
    if (!inView(live)) { sim.refused.push({ tick: sim.ticks, why: 'attack-no-line-of-sight', mob: live.name, d: +d.toFixed(2) }); return }
    if (live.hurt > 0) return
    const held = bot.heldItem
    live.health -= held && held.name === 'iron_sword' ? 6 : 1
    live.hurt = 10
    if (live.health > 0) return
    delete bot.entities[live.id]
    log.push({ tick: sim.ticks, killed: live.id, name: live.name, at: live.cell })
    for (let n = 0; n < (live.drops || 0); n++) { const item = items.spawn('shulker_shell', 1, live.position.offset(0, 0.5, 0)); item.dimension = live.dimension }
  }
  bot.on('physicsTick', () => { for (const e of Object.values(bot.entities)) if (e.hurt > 0) e.hurt-- })
  // what a client tracks: entities of the dimension the bot is in
  const all = () => Object.values(bot.entities)
  const alive = (name) => all().filter(e => e.name === name)
  return { shulker, dragon, log, reachTo, inView, alive, boxOf }
}

// ---------------------------------------------------------------- the module host: chat, scheduler, task context ----------------------------------------------------------------

function makeCtx(sim, bot, { hook = () => {} } = {}) {
  const waiters = []
  const abortError = () => Object.assign(new Error('aborted: cancelled'), { name: 'AbortError', reason: 'cancelled' })
  const ctx = {
    aborted: false, state: {},
    abort() {
      if (ctx.aborted) return
      ctx.aborted = true
      for (const waiter of waiters.splice(0)) waiter(abortError())
      try { hook('cancelled') } catch {}
    },
    checkpoint() { if (ctx.aborted) throw abortError() },
    progress() {},
    sleep: ms => new Promise((resolve, reject) => {
      if (ctx.aborted) return reject(abortError())
      const end = sim.now() + ms
      const tick = () => { if (sim.now() >= end) { bot.off('physicsTick', tick); const i = waiters.indexOf(waiter); if (i >= 0) waiters.splice(i, 1); resolve() } }
      const waiter = (error) => { bot.off('physicsTick', tick); reject(error) }
      waiters.push(waiter)
      bot.on('physicsTick', tick)
    }),
    onAbort(cb) {
      if (ctx.aborted) { cb(abortError()); return () => {} }
      waiters.push(cb)
      return () => { const i = waiters.indexOf(cb); if (i >= 0) waiters.splice(i, 1) }
    }
  }
  return ctx
}

async function world(context, { pos, bounds, inv, build, prefix, spawn, gateways }) {
  const dir = tmpDir(context, prefix)
  const lab = await rig({ make: makeLab, pos, bounds, inv }, build, { config: { escalate: true } })
  context.after(() => lab.close())
  const { sim, bot, nav } = lab
  assert.equal(nav.cfg.escalate, true, 'the production default: a go-to the plain planner cannot solve escalates unless told not to')
  virtualTime(context, sim, bot)
  bot.clickWindow = async () => {}
  bot.closeWindow = () => {}
  bot.inventory.emptySlotCount = () => 20
  bot.unequip = async () => { bot.heldItem = null; bot.emit('heldItemChanged', null) }
  bot.registry = mcData
  const rules = sightRules(sim, bot)
  installFindBlocks(bot)
  const items = installItems(sim, bot)
  const body = installBody(sim, bot)
  const dims = installDimensions(sim, bot, body, { spawn, gateways })
  const mobs = installMobs(sim, bot, items, rules)
  // a client only tracks the entities of its own dimension
  const allEntities = bot.entities
  const tracked = new Proxy(allEntities, {
    get: (target, prop) => { const e = target[prop]; if (e && typeof e === 'object' && e.dimension && e.dimension !== bot.game.dimension && e !== bot.entity) return undefined; return e },
    ownKeys: (target) => Reflect.ownKeys(target).filter(k => { const e = target[k]; return !(e && typeof e === 'object' && e.dimension && e.dimension !== bot.game.dimension) }),
    getOwnPropertyDescriptor: (target, prop) => { const e = target[prop]; if (e && typeof e === 'object' && e.dimension && e.dimension !== bot.game.dimension) return undefined; return Reflect.getOwnPropertyDescriptor(target, prop) }
  })
  bot.entities = tracked
  const opens = [], refusals = [], crafts = []
  installCrafting(sim, bot, rules, crafts, refusals)
  const walks = [], logs = [], said = [], submitted = [], cmds = [], cancels = []
  const navGoto = nav.goto.bind(nav)
  nav.goto = async (goal, opts = {}) => {
    const startTick = sim.ticks, res = await navGoto(goal, opts)
    walks.push({ label: opts.label, ok: res.ok, err: res.err, escalate: opts.escalate, startAtDig: opts.startAtDig, ticks: sim.ticks - startTick, at: sim.cell().toArray(), dim: bot.game.dimension })
    return res
  }
  const tryGoto = (goal, label, ms, o = {}) => nav.goto(goal, { ...o, label, ms })
  const navHandle = { nav, reach: nav.reach, goto: (goal, o) => nav.goto(goal, o), gotoNear: (o) => nav.gotoNear(o), tryGoto }
  const api = {
    bot, ownerName: 'OGWO', PRIORITY: { FURNACE: 30, FURNACE_IDLE: 9, CHAT: 50, FARM: 10 }, goals, nav: navHandle, safehand: makeSafehand({ bot }),
    tryGoto, gotoNear: (o) => nav.gotoNear(o), stopNav: () => { try { nav.stop('stopped') } catch {} },
    canSee: (target) => losLib.canSee(bot, target),
    scheduler: { submit: (task) => { submitted.push(task); return task }, cancel: (name, why) => cancels.push([name, why]), routine: () => {}, resumeParked: () => {} },
    say: (text) => said.push(text), log: (tag, msg) => logs.push(`${sim.ticks} ${tag} ${msg}`), statePath: (name) => path.join(dir, name), now: () => Date.now(), dir,
    commands: { add: (command) => cmds.push(command) }
  }
  const skills = makeSkills({ bot, api, log: (tag, msg) => logs.push(`${sim.ticks} ${tag} ${msg}`) })
  quietSkills(bot)
  bot._ap = { S: skills }
  const chat = (text, user = 'OGWO') => {
    const command = cmds.find(entry => entry.match(user, text.toLowerCase()))
    assert.ok(command, `no module answers "${text}"`)
    command.run(user, text, text.toLowerCase())
    return said.at(-1)
  }
  async function runQueued(maxTicks = 30000, { during = null } = {}) {
    const task = submitted.shift()
    assert.ok(task, 'a task was queued')
    const ctx = makeCtx(sim, bot, { hook: task.abort })
    const mark = said.length, startTick = sim.ticks
    let done = false, error, value
    Promise.resolve().then(() => task.run(ctx)).then(v => { value = v }, err => { error = err }).finally(() => { done = true })
    const watcher = during ? () => during(ctx) : null
    if (watcher) bot.on('physicsTick', watcher)
    await sim.run(() => done, maxTicks)
    if (watcher) bot.off('physicsTick', watcher)
    assert.ok(done, 'the task did not finish within ' + maxTicks + ' ticks: ' + JSON.stringify({ logs: logs.slice(-25), refusals, walks: walks.slice(-6), at: sim.cell().toArray(), dim: bot.game.dimension, refused: sim.refused.slice(-5), items: items.lying(), throws: dims.throws }, null, 1))
    return { lines: said.slice(mark), ticks: sim.ticks - startTick, error, value }
  }
  const steps = stepLog(sim, bot)
  const opensInReach = () => {
    for (const open of opens) assert.ok(open.distance <= REACH, JSON.stringify(open))
    assert.deepEqual(refusals, [], 'nothing was opened or used out of reach or through a wall')
  }
  return { ...lab, dir, api, skills, walks, logs, said, submitted, cmds, cancels, chat, runQueued, steps, rules, opens, refusals, crafts, items, body, mobs, hops: dims.hops, throws: dims.throws, opensInReach }
}

// ================================================================ the world ================================================================
// OVERWORLD (stone floor y 63, feet y 64): one open-topped hall x -600..-462, z -6..6, walled at z -7 and z 7 (y 64..67).
//   home: the store chest at -592 64 3, the home crafting table at -592 64 -4 (7 blocks from the chest), the respawn point -588 64 0; the
//   bot starts at -585.5 64 0.5. The stronghold portal room at the east end: a ring of 12 eyed end_portal_frame blocks around the lit 3x3
//   portal x -475..-473, z -1..1 (y 64) over a lava pool (y 63, vanilla's portal room). The declared portal cell is its west edge
//   -475 64 0; the walk to it is 110 blocks (brain/nav/route.js legs).
// THE END (end_stone floor y 48, feet y 49): the main island x -8..104, z -6..6 with the obsidian spawn platform x 98..102, z -2..2 (vanilla
//   puts the player at 100.5 49 0.5). The exit portal bowl around 0 49 0 (bedrock under it, a bedrock rim, the central bedrock pillar, the
//   portal cells lit); the declared exit cell is 2 49 0. The main-island gateway at 70 56 0 (vanilla's bedrock shell) floats 8 above the
//   floor; a player-built cobblestone platform x 75..79, z -1..1 (top y 54) with a 3-wide stair from x 85 up to it; the throwing stance is
//   77 55 0, 7 blocks from the gateway.
//   The outer island x 985..1050, z -10..10 (end_stone y 48): the return gateway at 1000 58 0 (10 above the island, as vanilla places it);
//   vanilla's exit position puts the arrival at 995.5 49 -4.5. An end city east of it (purpur, shulkers), out of sight from the arrival.
const OW = { CHEST: [-592, 64, 3], TABLE: [-592, 64, -4], SPAWN: [-588, 64, 0], start: [-585.5, 64, 0.5], PORTAL: [-475, 64, 0], CENTER: [-474, 64, 0] }
const END = { EXIT: [2, 49, 0], GATEWAY: [70, 56, 0], STANCE: [77, 55, 0], RETURN: [1000, 58, 0] }
const CITY = { PILLAR: [1027, 49, -1], ON_PILLAR: [1027, 51, -1], FLOOR: [[[1031, 49, -4], 1], [[1034, 49, 3], 1], [[1036, 49, -2], 2], [[1038, 49, 4], 1]] }
const OWN = { iron_sword: 1, ender_pearl: 6, bread: 16, chest: 3, shulker_shell: 1, shulker_box: 1, crafting_table: 1, oak_planks: 8 }
const OWN_GEAR = { iron_sword: 1, bread: 16, shulker_shell: 1, shulker_box: 1, crafting_table: 1, oak_planks: 8 }

function gatewayShell(sim, [x, y, z], lit = true) {
  for (let dx = -1; dx <= 1; dx++) for (let dy = -2; dy <= 2; dy++) for (let dz = -1; dz <= 1; dz++) {
    const onX = dx === 0, onY = dy === 0, onZ = dz === 0, cap = Math.abs(dy) === 2
    if (onX && onY && onZ) { if (lit) sim.set(x, y, z, 'end_gateway'); else sim.clear(x, y, z) } else if (onY) sim.clear(x + dx, y + dy, z + dz)
    else if (cap && onX && onZ) sim.set(x, y + dy, z, 'bedrock')
    else if ((onX || onZ) && !cap) sim.set(x + dx, y + dy, z + dz, 'bedrock')
  }
}

function buildWorld(sim, { extra = () => {}, exitLit = true, gateway = true } = {}) {
  // overworld hall
  sim.fill(-600, 63, -6, -462, 63, 6, 'stone')
  for (const z of [-7, 7]) sim.fill(-601, 63, z, -461, 67, z, 'stone')
  for (const x of [-601, -461]) sim.fill(x, 63, -7, x, 67, 7, 'stone')
  sim.set(...OW.CHEST, 'chest', { facing: 'east', type: 'single', waterlogged: false })
  sim.set(...OW.TABLE, 'crafting_table')
  const { ringAround } = require('../brain/endprep/portal')
  ringAround(OW.CENTER).forEach(pos => sim.set(...pos, 'end_portal_frame', { eye: true, facing: 'north' }))
  for (let x = -475; x <= -473; x++) for (let z = -1; z <= 1; z++) { sim.set(x, 63, z, 'lava', { level: 0 }); sim.set(x, 64, z, 'end_portal') }
  // the End: main island
  sim.fill(-8, 48, -6, 104, 48, 6, 'end_stone')
  sim.fill(98, 48, -2, 102, 48, 2, 'obsidian')
  for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) {
    const d = Math.hypot(x, z)
    if (d > 3.5) continue
    sim.set(x, 48, z, 'bedrock')
    if (d <= 2.5) { if (exitLit) sim.set(x, 49, z, 'end_portal'); else sim.clear(x, 49, z) } else sim.set(x, 49, z, 'bedrock')
  }
  for (let y = 49; y <= 52; y++) sim.set(0, y, 0, 'bedrock')
  gatewayShell(sim, END.GATEWAY, gateway)
  sim.fill(75, 49, -1, 79, 54, 1, 'cobblestone')
  for (let step = 0; step < 5; step++) sim.fill(80 + step, 49, -1, 80 + step, 53 - step, 1, 'cobblestone')
  // the outer island and its end city
  sim.fill(985, 48, -10, 1050, 48, 10, 'end_stone')
  gatewayShell(sim, END.RETURN)
  sim.fill(1026, 48, -8, 1042, 48, 8, 'purpur_block')
  sim.fill(...CITY.PILLAR, CITY.PILLAR[0], 50, CITY.PILLAR[2], 'purpur_pillar')
  sim.fill(1041, 49, -8, 1041, 52, -5, 'purpur_block')
  extra(sim)
}

const GATEWAYS = [{ at: END.GATEWAY, to: END.RETURN }, { at: END.RETURN, to: END.GATEWAY }]

// floorShulkers: [[cell, drops]]; the one on the purpur pillar drops `pillarDrops`
async function shulkerWorld(context, { extra, exitLit, gateway, inv = OWN, floorShulkers = CITY.FLOOR, pillarDrops = 1, lib, chest = [{ name: 'cobblestone', count: 12 }] } = {}) {
  const w = await world(context, {
    prefix: 'shulkers-physics-', pos: OW.start, bounds: { x0: -620, x1: 1070, y0: 30, y1: 90, z0: -20, z1: 20 }, inv,
    build: sim => buildWorld(sim, { extra, exitLit, gateway }), spawn: [OW.SPAWN[0] + 0.5, OW.SPAWN[1], OW.SPAWN[2] + 0.5], gateways: GATEWAYS
  })
  const chests = installChests(w.sim, w.bot, [[OW.CHEST, chest]], w.rules, w.opens, w.refusals)
  for (const [cell, drops] of floorShulkers) w.mobs.shulker(cell, drops)
  if (pillarDrops !== null) w.mobs.shulker(CITY.ON_PILLAR, pillarDrops)
  const mod = (lib || require('../brain/shulkers'))(w.api)
  const declare = ({ boxes = 1 } = {}) => {
    w.chat(`shulker chest ${OW.CHEST.join(' ')}`); w.chat(`shulker portal ${OW.PORTAL.join(' ')}`); w.chat(`shulker gateway ${END.GATEWAY.join(' ')}`)
    w.chat(`shulker throw ${END.STANCE.join(' ')}`); w.chat(`shulker exit ${END.EXIT.join(' ')}`); w.chat(`shulker want ${boxes}`)
  }
  const dimension = () => w.bot.game.dimension
  // every shell of the world: the bag, the home chest, lying on the ground (the shulkers still alive drop theirs later)
  const shells = () => w.sim.count('shulker_shell') + chests.held(OW.CHEST, 'shulker_shell') + w.items.lyingCount('shulker_shell')
  const ownKept = (gear = OWN_GEAR) => { for (const [item, count] of Object.entries(gear)) assert.equal(w.sim.count(item), count, `the bot's own ${item}`) }
  return { ...w, chests, mod, declare, dimension, shells, ownKept }
}

// ================================================================ S1: the full round trip, then a second trip by the saved plan ================================================================

test('shulkers S1: overworld -> stronghold portal -> main island -> pearl through the gateway -> end city fight -> pearl back -> exit portal -> home: a box crafted from earned shells is verified in the chest; a second trip follows the plan and marks the route repeatable', async context => {
  const s = await shulkerWorld(context)
  const { sim, bot, chests, chat, mod, mobs, items } = s
  s.declare({ boxes: 1 })
  chat('shulker victory')
  assert.match(chat('shulker start'), /Going for 1 shulker boxes/)
  const first = await s.runQueued(60000)
  context.diagnostic(`S1 trip 1 lines ${JSON.stringify(first.lines)} hops ${JSON.stringify(s.hops.map(hop => hop.why))}`)
  assert.equal(first.error, undefined, String(first.error && first.error.stack))
  assert.match(first.lines[0], /^Shulker trip filled: 1 shulker boxes checked in the chest at -592 64 3/, first.lines.join(' | '))
  assert.equal(s.dimension(), 'minecraft:overworld')
  assert.equal(chests.held(OW.CHEST, 'shulker_box'), 1)
  const trip1 = mod.status().trips.at(-1)
  assert.equal(trip1.crossings.filter(c => c.verified).length, 4, JSON.stringify(trip1.crossings))
  assert.equal(trip1.delivered, 1)
  assert.equal(trip1.earned, trip1.picked + trip1.fights.reduce((a, f) => a + f.shells, 0), 'every shell earned was seen arriving in the bag')
  assert.equal(trip1.left, 0, 'no shell left lying')
  assert.deepEqual(items.lying(), [], 'no item left on the ground')
  assert.equal(mobs.log.filter(l => l.attack && l.name !== 'shulker').length, 0)
  assert.equal((trip1.fights.find(f => f.at.join() === CITY.ON_PILLAR.join()) || {}).outcome, 'gone', 'the shulker on the 2-high purpur pillar was in reach from the floor beside it: fought and killed ' + JSON.stringify(trip1.fights))
  assert.equal(trip1.earned, 2)
  assert.deepEqual(s.crafts.map(craft => [craft.result, craft.table]), [['shulker_box', OW.TABLE.join(',')]], 'one box crafted at the home table')
  s.ownKept()
  s.opensInReach()
  const fair1 = playedFairly(s)
  context.diagnostic(`S1 trip 1 ${JSON.stringify({ ticks: first.ticks, earned: trip1.earned, pearls: trip1.pearlsUsed, health: bot.health, ...fair1 })}`)

  // a second trip by the saved plan
  assert.match(chat('shulker plan'), /Retrieval plan \(the city still shows shulkers\)/)
  chat('shulker want 2')
  chat('shulker start')
  const second = await s.runQueued(60000)
  context.diagnostic(`S1 trip 2 lines ${JSON.stringify(second.lines)}`)
  assert.equal(second.error, undefined, String(second.error && second.error.stack))
  assert.match(second.lines[0], /^Shulker trip filled: 1 shulker boxes checked in the chest/, second.lines.join(' | '))
  assert.match(second.lines.join(' '), /The shulker route repeats/)
  assert.equal(chests.held(OW.CHEST, 'shulker_box'), 2)
  assert.equal(mod.status().delivered, 2)
  const trip2 = mod.status().trips.at(-1)
  assert.equal(trip2.left, 0, 'no shell of trip 2 booked as left lying: ' + JSON.stringify({ fights: trip2.fights, picked: trip2.picked }))
  assert.deepEqual(items.lying(), [], 'no item left on the ground after trip 2')
  assert.equal(trip2.earned, trip2.picked + trip2.fights.reduce((a, f) => a + f.shells, 0))
  assert.ok(s.walks.some(walk => walk.label === 'the city seen last trip'), 'the second trip walked straight to the city the plan saved: ' + JSON.stringify(s.walks.map(walk => walk.label)))
  assert.deepEqual(trip2.outerArrival, trip1.outerArrival, 'the same gateway led to the same outer arrival')
  assert.equal(mod.state().run.repeatable, true)
  assert.equal(chests.held(OW.CHEST, 'shulker_shell'), trip2.earned - 2, 'a spare shell of trip 2 is stored with the boxes, none kept')
  assert.equal(chests.held(OW.CHEST, 'cobblestone'), 12, 'what the chest held stays')
  s.ownKept()
  s.opensInReach()
  const fair2 = playedFairly(s)
  context.diagnostic(`S1 trip 2 ${JSON.stringify({ ticks: second.ticks, earned: trip2.earned, fights: trip2.fights, ...fair2 })}`)
})

// ================================================================ S2: player walls under the production escalate: true ================================================================

// a cobblestone wall across the overworld hall at x -500 (floor to 4 high), between home and the stronghold portal
const PORTAL_WALL = []
for (let y = 64; y <= 67; y++) for (let z = -6; z <= 6; z++) PORTAL_WALL.push([-500, y, z])
// the stair up to the throwing stance filled up by a player: its first three steps become a 5 high block (no way up without building)
const STAIR_FILL = []
for (let x = 82; x <= 84; x++) for (let y = 49; y <= 53; y++) for (let z = -1; z <= 1; z++) if (y > 53 - (x - 80)) STAIR_FILL.push([x, y, z])
// the home chest's corner walled off: x -590 for z 1..6 and z 1 for x -600..-590, 3 high
const CHEST_WALL = []
for (let y = 64; y <= 66; y++) { for (let z = 1; z <= 6; z++) CHEST_WALL.push([-590, y, z]); for (let x = -600; x <= -591; x++) CHEST_WALL.push([x, y, 1]) }
const stands = (s, cells) => cells.every(cell => s.sim.blockName(...cell) === 'cobblestone')

test('shulkers S2a: a player\'s wall between home and the stronghold portal is not dug through (production escalate: true): "unreachable", nothing crossed, no pearl used', async context => {
  const s = await shulkerWorld(context, { extra: sim => { for (const cell of PORTAL_WALL) sim.set(...cell, 'cobblestone') } })
  const { sim, bot, chat, mod } = s
  s.declare(); chat('shulker victory'); chat('shulker start')
  const run = await s.runQueued(30000)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.match(run.lines[0], /^Shulker trip unreachable: I cannot walk to the End portal -475 64 0/, run.lines.join(' | '))
  assert.ok(stands(s, PORTAL_WALL), 'the wall stands')
  assert.ok(bot.entity.position.x < -500, 'still on its own side of the wall')
  assert.equal(s.dimension(), 'minecraft:overworld')
  assert.equal(s.hops.length, 0)
  assert.equal(sim.count('ender_pearl'), OWN.ender_pearl)
  assert.equal(mod.status().blocked, null, 'a wall is no blocking hazard')
  s.ownKept()
  const fair = playedFairly(s)
  context.diagnostic(`S2a ${JSON.stringify({ ticks: run.ticks, ...fair })}`)
})

test('shulkers S2a (mutation control): brain/shulkers/io.js walking without escalate: false digs through the player\'s wall to the portal', async context => {
  const lib = withSibling('../brain/shulkers/io', "{ label, ms: 60000, isAborted, escalate: false }", '{ label, ms: 60000, isAborted }')
  const s = await shulkerWorld(context, { lib, inv: { ...OWN, iron_pickaxe: 1 }, extra: sim => { for (const cell of PORTAL_WALL) sim.set(...cell, 'cobblestone') } })
  s.declare(); s.chat('shulker victory'); s.chat('shulker start')
  await s.runQueued(30000)
  assert.ok(s.sim.dug.some(dig => PORTAL_WALL.some(cell => cell.join() === dig.at.join())), 'through the player\'s wall: ' + JSON.stringify(s.sim.dug))
  context.diagnostic(`S2a mutant ${JSON.stringify({ dug: s.sim.dug.map(d => d.name + '@' + d.at.join(',')), placed: s.sim.placed.length, hops: s.hops.length })}`)
})

test('shulkers S2b: the stair to the throwing stance filled up by a player: "no-access", nothing dug or built, no pearl thrown, home by the exit portal', async context => {
  const s = await shulkerWorld(context, { extra: sim => { for (const cell of STAIR_FILL) sim.set(...cell, 'cobblestone') } })
  const { sim, chat, mod } = s
  s.declare(); chat('shulker victory'); chat('shulker start')
  const run = await s.runQueued(30000)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.match(run.lines[0], /^Shulker trip no-access: no walkable way across the main island to 77 55 0/, run.lines.join(' | '))
  assert.ok(stands(s, STAIR_FILL), 'the fill stands')
  assert.equal(s.dimension(), 'minecraft:overworld', 'home by the exit portal')
  assert.deepEqual(s.hops.map(hop => hop.why), ['stronghold portal', 'exit portal'])
  assert.equal(s.throws.length, 0)
  assert.equal(sim.count('ender_pearl'), OWN.ender_pearl)
  assert.equal(mod.status().blocked, null)
  s.ownKept()
  const fair = playedFairly(s)
  context.diagnostic(`S2b ${JSON.stringify({ ticks: run.ticks, ...fair })}`)
})

test('shulkers S2b (mutation control): without escalate: false the walk to the stance builds or digs its way up the filled stair', async context => {
  const lib = withSibling('../brain/shulkers/io', "{ label, ms: 60000, isAborted, escalate: false }", '{ label, ms: 60000, isAborted }')
  const s = await shulkerWorld(context, { lib, inv: { ...OWN, iron_pickaxe: 1, cobblestone: 32 }, extra: sim => { for (const cell of STAIR_FILL) sim.set(...cell, 'cobblestone') } })
  s.declare(); s.chat('shulker victory'); s.chat('shulker start')
  await s.runQueued(30000)
  assert.ok(s.sim.dug.length + s.sim.placed.length > 0, 'the escalating walk dug or built: ' + JSON.stringify({ dug: s.sim.dug, placed: s.sim.placed }))
  context.diagnostic(`S2b mutant ${JSON.stringify({ dug: s.sim.dug.map(d => d.name + '@' + d.at.join(',')), placed: s.sim.placed.map(p => p.name + '@' + p.at.join(',')) })}`)
})

test('shulkers S2c: the home chest walled off while the bot is in the End: nothing dug, the trip stays open with the earned shells; once reopened "shulker home" crafts and stores them', async context => {
  const s = await shulkerWorld(context)
  const { sim, bot, chests, chat, mod } = s
  bot.on('physicsTick', () => { if (s.hops.length === 1 && sim.blockName(-590, 64, 2) !== 'cobblestone') for (const cell of CHEST_WALL) put(sim, bot, cell, 'cobblestone') })
  s.declare(); chat('shulker victory'); chat('shulker start')
  const run = await s.runQueued(40000)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  context.diagnostic(`S2c lines ${JSON.stringify(run.lines)}`)
  assert.match(run.lines[0], /^Shulker trip unreachable: (back in the overworld but I cannot walk to the chest -592 64 3|the chest -592 64 3 is not in reach or in sight)/, run.lines.join(' | '))
  assert.match(run.lines[0], /A trip is open \(home\): "shulker home" brings me and what I carry back\./, run.lines.join(' | '))
  assert.ok(stands(s, CHEST_WALL), 'the wall stands')
  assert.equal(s.dimension(), 'minecraft:overworld')
  const carried = sim.count('shulker_shell') - OWN.shulker_shell
  assert.equal(carried, 2, 'the earned shells are in the bag')
  assert.equal(mod.state().run.trip.earned, 2, 'and booked on the open trip')
  assert.equal(chests.held(OW.CHEST, 'shulker_box'), 0)
  const closed = playedFairly(s)

  for (const cell of CHEST_WALL) put(sim, bot, cell, 'air')
  assert.match(chat('shulker home'), /Coming home with what I carry/)
  const home = await s.runQueued(20000)
  assert.equal(home.error, undefined, String(home.error && home.error.stack))
  assert.match(home.lines[0], /^Shulker trip filled: 1 shulker boxes checked in the chest/, home.lines.join(' | '))
  assert.equal(chests.held(OW.CHEST, 'shulker_box'), 1)
  assert.equal(mod.state().run.trip, null)
  s.ownKept()
  s.opensInReach()
  const reopened = playedFairly(s)
  context.diagnostic(`S2c ${JSON.stringify({ closed, reopened })}`)
})

// ================================================================ S3: a dragon, a hidden gateway, a bullet's levitation, low health ================================================================

test('shulkers S3a: a dragon in the End when the bot steps out of the portal: "dragon-seen", the owner\'s word withdrawn, the job blocked, nothing attacked, no pearl thrown', async context => {
  const s = await shulkerWorld(context)
  const { sim, chat, mod, mobs } = s
  mobs.dragon([50, 70, 0])
  s.declare(); chat('shulker victory'); chat('shulker start')
  const run = await s.runQueued(30000)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  context.diagnostic(`S3a lines ${JSON.stringify(run.lines)}`)
  assert.match(run.lines[0], /^Shulker trip dragon-seen: a dragon is in the End/, run.lines.join(' | '))
  assert.match(run.lines[0], /Say "shulker ok" once you have looked\./)
  const st = mod.state().run
  assert.match(st.confirmed.withdrawn, /a dragon was seen/)
  assert.match(st.blocked, /^dragon-seen/)
  assert.equal(st.trip, null)
  assert.equal(mobs.log.filter(entry => entry.attack).length, 0, 'nothing attacked, least of all the dragon')
  assert.equal(mobs.alive('ender_dragon').length, 1)
  assert.equal(s.throws.length, 0)
  assert.equal(sim.count('ender_pearl'), OWN.ender_pearl)
  assert.deepEqual(s.hops.map(hop => hop.why), ['stronghold portal'])
  assert.match(chat('shulker start'), /^Shulker trip blocked: dragon-seen/, 'no second try until a person has looked')
  s.ownKept()
  const fair = playedFairly(s)
  context.diagnostic(`S3a ${JSON.stringify({ ticks: run.ticks, ...fair })}`)
})

// a player's cobblestone wall between the throwing stance and the gateway (x 73, 5 wide, 4 high): the gateway is out of sight
const GATEWAY_WALL = []
for (let y = 55; y <= 58; y++) for (let z = -2; z <= 2; z++) GATEWAY_WALL.push([73, y, z])

test('shulkers S3b: the gateway hidden behind a player\'s wall: "no-gateway", no pearl thrown, nothing dug, home by the exit portal', async context => {
  const s = await shulkerWorld(context, { extra: sim => { for (const cell of GATEWAY_WALL) sim.set(...cell, 'cobblestone') } })
  const { sim, chat, mod } = s
  s.declare(); chat('shulker victory'); chat('shulker start')
  const run = await s.runQueued(30000)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  context.diagnostic(`S3b lines ${JSON.stringify(run.lines)}`)
  assert.match(run.lines[0], /^Shulker trip no-gateway: no gateway in sight at 70 56 0 \(end_gateway\)/, run.lines.join(' | '))
  assert.ok(stands(s, GATEWAY_WALL), 'the wall stands')
  assert.equal(s.throws.length, 0, 'no pearl thrown at a gateway out of sight')
  assert.equal(sim.count('ender_pearl'), OWN.ender_pearl)
  assert.equal(s.dimension(), 'minecraft:overworld')
  assert.deepEqual(s.hops.map(hop => hop.why), ['stronghold portal', 'exit portal'])
  assert.equal(mod.status().blocked, null)
  s.ownKept()
  const fair = playedFairly(s)
  context.diagnostic(`S3b ${JSON.stringify({ ticks: run.ticks, ...fair })}`)
})

// on the first kill a shulker bullet hits: `effect` runs once
function onFirstKill(s, effect) {
  let done = false
  s.bot.on('physicsTick', () => { if (!done && s.mobs.log.some(entry => entry.killed)) { done = true; effect() } })
}

test('shulkers S3c: a bullet\'s levitation right after the first kill: no swing while floating, the bot lands, picks up the drop in sight and comes home; every shell accounted for', async context => {
  const s = await shulkerWorld(context)
  const { sim, bot, chests, chat, mod, mobs, body, items } = s
  let floatTicks = []
  onFirstKill(s, () => { body.levitate(200); bot.hurt(4, 'shulker bullet') })
  bot.on('physicsTick', () => { if (bot.entity.effects[LEVITATION]) floatTicks.push(sim.ticks) })
  const lowest = { health: 20 }
  bot.on('health', () => { lowest.health = Math.min(lowest.health, bot.health) })
  s.declare({ boxes: 2 }); chat('shulker victory'); chat('shulker start')
  const shellsBefore = s.shells()
  const run = await s.runQueued(60000)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  const trip = mod.status().trips.at(-1)
  context.diagnostic(`S3c lines ${JSON.stringify(run.lines)} trip ${JSON.stringify({ ended: trip.ended, earned: trip.earned, fights: trip.fights, left: trip.left })} damage ${JSON.stringify(body.damage)} logs ${JSON.stringify(s.logs.slice(-25))}`)
  const floating = new Set(floatTicks)
  assert.deepEqual(mobs.log.filter(entry => entry.attack && floating.has(entry.tick)), [], 'no swing while floating')
  assert.ok(floatTicks.length > 0)
  assert.doesNotMatch(String(trip.ended), /floating/, 'the fights did not end while the bot still floated')
  assert.equal(trip.earned, 1, 'the shell of the shulker killed on the purpur pillar was picked up after the landing')
  assert.equal(s.dimension(), 'minecraft:overworld', 'home')
  assert.ok(bot.health > 0)
  assert.deepEqual(items.lying(), [], 'no shell left lying')
  assert.equal(trip.left, 0)
  assert.equal(sim.count('shulker_shell') - OWN.shulker_shell + chests.held(OW.CHEST, 'shulker_shell') + 2 * chests.held(OW.CHEST, 'shulker_box'), trip.earned, 'every shell earned is in the chest (as a box or a shell) or the bag')
  assert.ok(s.shells() >= shellsBefore)
  s.ownKept()
  const fair = playedFairly(s)
  context.diagnostic(`S3c ${JSON.stringify({ ticks: run.ticks, lowest: lowest.health, ...fair })}`)
})

test('shulkers S3d: low health right after the first kill: the fight ends, the drop in sight is picked up, the bot heals before a pearl throw could kill it and comes home', async context => {
  const s = await shulkerWorld(context)
  const { sim, bot, chests, chat, mod, body, items } = s
  onFirstKill(s, () => bot.hurt(bot.health - 7, 'shulker bullets'))
  const lowest = { health: 20 }
  bot.on('health', () => { lowest.health = Math.min(lowest.health, bot.health) })
  s.declare({ boxes: 2 }); chat('shulker victory'); chat('shulker start')
  const run = await s.runQueued(60000)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  const trip = mod.status().trips.at(-1)
  context.diagnostic(`S3d lines ${JSON.stringify(run.lines)} trip ${JSON.stringify({ ended: trip.ended, earned: trip.earned, fights: trip.fights, left: trip.left })} damage ${JSON.stringify(body.damage)} throws ${JSON.stringify(s.throws)}`)
  assert.equal(s.dimension(), 'minecraft:overworld', 'home')
  assert.match(trip.ended, /^my health is 7/)
  const landings = body.damage.filter(hit => hit.why === 'pearl')
  assert.equal(landings.length, 2)
  assert.ok(landings.every(hit => hit.health >= 5), 'every pearl was thrown from 10 health up: ' + JSON.stringify(landings))
  assert.deepEqual(items.lying(), [], 'no shell left lying')
  assert.equal(trip.left, 0)
  assert.equal(trip.earned, 1)
  assert.equal(sim.count('shulker_shell') - OWN.shulker_shell + chests.held(OW.CHEST, 'shulker_shell') + 2 * chests.held(OW.CHEST, 'shulker_box'), trip.earned)
  s.ownKept()
  const fair = playedFairly(s)
  context.diagnostic(`S3d ${JSON.stringify({ ticks: run.ticks, lowest: lowest.health, ...fair })}`)
})

// ================================================================ S4: "shulker stop" in the middle of the fights, then "shulker home" ================================================================

test('shulkers S4: "shulker stop" on the second kill (a shell in the bag, a fresh drop on the ground): the trip stays open; "shulker home" picks the drop up, goes back through the return gateway and the exit portal and stores every earned shell; the bot\'s own shells and box untouched', async context => {
  const s = await shulkerWorld(context)
  const { sim, bot, chests, chat, mod, mobs, items } = s
  s.declare({ boxes: 3 }); chat('shulker victory'); chat('shulker start')
  let stoppedAt = null
  const stop = await s.runQueued(60000, {
    during: ctx => {
      if (stoppedAt || mobs.log.filter(entry => entry.killed).length < 2) return
      stoppedAt = { tick: sim.ticks, bag: sim.count('shulker_shell') - OWN.shulker_shell, lying: items.lyingCount('shulker_shell') }
      assert.match(chat('shulker stop'), /^Shulker trip stopped\. A trip is open \(collect\)/)
      ctx.abort()
    }
  })
  context.diagnostic(`S4 stop ${JSON.stringify({ stoppedAt, error: stop.error && stop.error.message, lines: stop.lines, trip: mod.state().run.trip && { phase: mod.state().run.trip.phase, earned: mod.state().run.trip.earned, fights: mod.state().run.trip.fights } })}`)
  assert.ok(stoppedAt, 'two shulkers were killed')
  assert.ok(stoppedAt.lying > 0, 'a fresh drop lay on the ground when the stop came')
  assert.equal(stop.error && stop.error.name, 'AbortError')
  const open = mod.state().run.trip
  assert.ok(open, 'the trip stays open')
  assert.equal(s.dimension(), 'minecraft:the_end')

  assert.match(chat('shulker home'), /Coming home with what I carry/)
  const home = await s.runQueued(40000)
  assert.equal(home.error, undefined, String(home.error && home.error.stack))
  const trip = mod.status().trips.at(-1)
  const dropped = items.spawned.filter(item => item.name === 'shulker_shell').reduce((sum, item) => sum + item.count, 0)
  context.diagnostic(`S4 home ${JSON.stringify({ lines: home.lines, earned: trip.earned, picked: trip.picked, left: trip.left, notes: trip.notes, dropped, chest: chests.contentsOf(OW.CHEST), bag: sim.count('shulker_shell') })}`)
  assert.match(home.lines[0], /^Shulker trip (delivered|filled|short): /, home.lines.join(' | '))
  assert.equal(s.dimension(), 'minecraft:overworld')
  assert.deepEqual(s.hops.map(hop => hop.why).slice(-2), ['gateway 1000 58 0', 'exit portal'])
  assert.deepEqual(items.lying(), [], 'the drop on the ground was picked up')
  assert.equal(trip.left, 0)
  assert.equal(trip.earned, dropped, 'every shell dropped was booked as earned')
  assert.equal(chests.held(OW.CHEST, 'shulker_shell') + 2 * chests.held(OW.CHEST, 'shulker_box'), dropped, 'every shell dropped is in the chest, as a box or a shell')
  assert.equal(mod.state().run.trip, null)
  s.ownKept()
  s.opensInReach()
  const fair = playedFairly(s)
  context.diagnostic(`S4 ${JSON.stringify({ ticks: home.ticks, ...fair })}`)
})

test('shulkers S4b: "shulker stop" on the very tick a shell enters the bag (the pickup still running, the shell not yet booked): "shulker home" books and stores it; nothing is taken for the bot\'s own', async context => {
  const s = await shulkerWorld(context)
  const { sim, chests, chat, mod, items } = s
  s.declare({ boxes: 3 }); chat('shulker victory'); chat('shulker start')
  let stoppedAt = null
  const stop = await s.runQueued(60000, {
    during: ctx => {
      const trip = mod.state().run.trip
      if (stoppedAt || !trip || sim.count('shulker_shell') - OWN.shulker_shell <= trip.earned) return
      stoppedAt = { tick: sim.ticks, bag: sim.count('shulker_shell') - OWN.shulker_shell, booked: trip.earned, phase: trip.phase }
      chat('shulker stop')
      ctx.abort()
    }
  })
  context.diagnostic(`S4b stop ${JSON.stringify({ stoppedAt, error: stop.error && stop.error.message })}`)
  assert.ok(stoppedAt, 'a shell entered the bag before it was booked')
  assert.equal(stop.error && stop.error.name, 'AbortError')
  assert.match(chat('shulker home'), /Coming home with what I carry/)
  const home = await s.runQueued(40000)
  assert.equal(home.error, undefined, String(home.error && home.error.stack))
  const trip = mod.status().trips.at(-1)
  const dropped = items.spawned.filter(item => item.name === 'shulker_shell').reduce((sum, item) => sum + item.count, 0)
  context.diagnostic(`S4b home ${JSON.stringify({ lines: home.lines, earned: trip.earned, picked: trip.picked, notes: trip.notes, dropped, chest: chests.contentsOf(OW.CHEST), bag: sim.count('shulker_shell') })}`)
  assert.equal(s.dimension(), 'minecraft:overworld')
  assert.deepEqual(items.lying(), [], 'no shell left lying')
  assert.equal(trip.earned, dropped, 'the shell that entered the bag during the stopped pickup was booked')
  assert.equal(chests.held(OW.CHEST, 'shulker_shell') + 2 * chests.held(OW.CHEST, 'shulker_box'), dropped, 'every shell dropped is in the chest')
  s.ownKept()
  s.opensInReach()
  playedFairly(s)
})

// ================================================================ S1b: a shulker hanging from a ceiling ================================================================

// a purpur bridge 5 above the city floor (y 53, x 1028..1032, z 2); the shulker hangs under it at 1030 52 2 (its box y 52..53)
const CEILING = { BRIDGE: [[1028, 53, 2], [1032, 53, 2]], SHULKER: [1030, 52, 2] }
test('shulkers S1b: a shulker hanging under a purpur bridge 4 over the floor (its box 2.4 from an eye beneath it, no standable cell within 2 of it) is fought from the floor, its shells picked up and stored', async context => {
  const s = await shulkerWorld(context, { floorShulkers: [], pillarDrops: null, extra: sim => sim.fill(...CEILING.BRIDGE[0], ...CEILING.BRIDGE[1], 'purpur_block') })
  const { sim, chests, chat, mod, mobs, items } = s
  mobs.shulker(CEILING.SHULKER, 2)
  s.declare({ boxes: 1 }); chat('shulker victory'); chat('shulker start')
  const run = await s.runQueued(60000)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  const trip = mod.status().trips.at(-1)
  context.diagnostic(`S1b ${JSON.stringify({ lines: run.lines, fights: trip.fights, attacks: mobs.log.filter(entry => entry.attack).map(entry => entry.d) })}`)
  assert.deepEqual(trip.fights.map(fight => fight.outcome), ['gone'], 'the hanging shulker was in reach from the floor under it: ' + JSON.stringify(trip.fights))
  assert.match(run.lines[0], /^Shulker trip filled: 1 shulker boxes checked in the chest/, run.lines.join(' | '))
  assert.equal(chests.held(OW.CHEST, 'shulker_box'), 1)
  assert.deepEqual(items.lying(), [])
  s.ownKept()
  s.opensInReach()
  playedFairly(s)
})
