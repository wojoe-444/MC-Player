'use strict'
// brain/autopilot/pursue.js (long goals by recipe tree: the missing raw materials, plants gathered, mobs hunted, ores tunnelled at their depth,
// smelting and crafting upward) on REAL mineflayer-pathfinder + prismarine-physics (tools/ladderlab/world over test/nav.helpers): offline,
// virtual time, no server. The step runs through its own entry point (step.run(), what the scheduler calls) on the REAL autopilot body
// skills (brain/autopilot/skills.js: S.goto, S.gather, S.mine, S.kill, S.pickup, S.craft, S.smelt), the REAL mining module
// (brain/autopilot/mining.js: M.tunnel), the real Navigator at its PRODUCTION default `escalate: true`, the real brain/los.js and real
// minecraft-data 1.21.6 recipes (prismarine-recipe). The forward model and the project graph are off (helpers.forward / projects null), as
// they are unless AUTOPILOT_FORWARD / AUTOPILOT_PROJECTS turn them on.
//
// Model rules (what the lab enforces; a breach is refused and recorded):
//   - dig: the eye (feet + 1.62) within 4.5 of the block (eye to the nearest point of its cube) and a clear ray from the eye to its centre or
//     one of its six face points that first hits this block (a block with no collision box, sugar cane or wheat: no other shape on the way).
//     Dig time is prismarine-block's vanilla digTime for the item in hand, 5x slower while airborne. Drops are ITEM ENTITIES (vanilla
//     popResource), picked up after 10 ticks when the player's box grown by 1 sideways and 0.5 up/down touches them and the bag has room. A
//     block that needs a tool drops nothing without it (an ore or obsidian dug that way is a `tier` breach); sugar cane above a broken cane
//     pops too; wheat drops wheat only at age 7 (seeds otherwise). A dig with water or lava on one of its six sides is `wet`.
//   - place: the clicked block solid, non-liquid, not an interactable one unless sneaking; the target cell air; the clicked face within 4.5 of
//     the eye, turned to it and in view; never into the player's or another entity's box.
//   - craft (mineflayer plugins/craft.js over prismarine-recipe, the 1.21.6 data): a 3x3 recipe needs a table, a craft at a table needs it
//     within 4.5 and in view; "missing ingredient" when the bag lacks one; a result with no room in the 36-slot bag is TOSSED onto the ground
//     (mineflayer putSelectedItemRange -> tossLeftover): recorded in sim.tossed, an item pile (Walter's rule 4).
//   - furnace: opened within 4.5 and in view only; 200 ticks an item, one coal for 8.
//   - mobs (a cow: 10 health, no AI, it stands): bot.attack reaches 3.0 from the eye to the nearest point of its box and needs a clear ray to
//     it (an attack through a wall is refused); a hit deals the weapon's damage scaled by the attack cooldown (vanilla 0.2 + 0.8 p^2); a dead
//     cow drops 1 leather and 1 beef as item entities.
//   - Walter's walls: cobblestone rooms, pens and gardens are his. Not one of their blocks may be dug and nothing placed in or on them.
//   - fairness: every physics tick on the ground moves under 0.35 blocks, an airborne one under 0.52 as in vanilla; the only other larger
//     steps are the pathfinder's recentring on an idle tick (playedFairly: no teleport, no flight).
// NOT modelled (unproven on a live server): mob AI and movement, hostile mobs, hunger, fall damage, liquid flow, gravel falling, server-side
// inventory desync, window/packet latency, chunk loading, item merging and despawn, tool wear, light levels (every tunnel cell reads dark).
//
// Run LAB_SOFT=1 node --test test/autopilot-pursue.physics.test.js on unmodified production code to list every baseline failure at once.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const Module = require('node:module')
const { rig, Vec3, mcData } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSafehand = require('../brain/safehand')
const losLib = require('../brain/los')
const { goals } = require('mineflayer-pathfinder')
const { Recipe } = require('prismarine-recipe')('1.21.6')

const REACH = 4.5
const ATTACK_REACH = 3.0
const key = (p) => `${p.x},${p.y},${p.z}`
const cellKey = (a) => a.join(',')
const v = (x, y, z) => new Vec3(x, y, z)
const PURSUE = '../brain/autopilot/pursue'
const PURSUE_FILE = '../brain/autopilot/pursue.js'
const stackSize = (name) => (mcData.itemsByName[name] || {}).stackSize || 64

// ---------------------------------------------------------------- mutants ----------------------------------------------------------------

// Load `entry` with production files changed: mutations = { '../brain/x/file': [[from, to], ...] }. The mutated files are compiled from their
// changed text; the require cache is restored afterwards.
function loadMutated(entry, mutations) {
  const saved = new Map()
  try {
    for (const [rel, changes] of Object.entries(mutations)) {
      const file = require.resolve(rel)
      let source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
      for (const [a, b] of changes) {
        assert.ok(source.includes(a), `the mutation target is still in ${rel}: ${a}`)
        source = source.split(a).join(b)
      }
      if (!saved.has(file)) saved.set(file, require.cache[file])
      const copy = new Module(file, module)
      copy.filename = file
      copy.paths = Module._nodeModulePaths(path.dirname(file))
      copy._compile(source, file)
      copy.loaded = true
      require.cache[file] = copy
    }
    return require(entry)
  } finally {
    for (const [file, mod] of saved) { if (mod) require.cache[file] = mod; else delete require.cache[file] }
  }
}

// ---------------------------------------------------------------- virtual time, step log, fairness ----------------------------------------------------------------

function virtualTime(context, sim, bot) {
  const began = Date.now()
  context.mock.method(Date, 'now', () => began + sim.now())
  const timers = new Set(), intervals = new Set()
  const realClearTimeout = global.clearTimeout, realClearInterval = global.clearInterval
  context.mock.method(global, 'setTimeout', (fn, ms = 0, ...args) => {
    const handle = { at: sim.now() + Math.max(0, ms), fn, args, unref: () => handle, ref: () => handle, hasRef: () => false }
    timers.add(handle)
    return handle
  })
  context.mock.method(global, 'clearTimeout', handle => { if (!timers.delete(handle)) realClearTimeout(handle) })
  context.mock.method(global, 'setInterval', (fn, ms = 0, ...args) => {
    const handle = { every: Math.max(1, ms), at: sim.now() + Math.max(1, ms), fn, args, unref: () => handle, ref: () => handle, hasRef: () => false }
    intervals.add(handle)
    return handle
  })
  context.mock.method(global, 'clearInterval', handle => { if (!intervals.delete(handle)) realClearInterval(handle) })
  bot.on('physicsTick', () => {
    for (const handle of [...timers]) if (handle.at <= sim.now() && timers.delete(handle)) handle.fn(...handle.args)
    for (const handle of [...intervals]) while (intervals.has(handle) && handle.at <= sim.now()) { handle.at += handle.every; handle.fn(...handle.args) }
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
    steps.push({ tick: sim.ticks, distance: Math.hypot(here.x - last.x, here.z - last.z), dy: here.y - last.y, recentred: idle && (snapped(here.x, last.x) || snapped(here.z, last.z)), airborne: !!bot.controlState.jump || !bot.entity.onGround })
    last = here.clone()
  })
  return steps
}
const walkedOf = steps => steps.reduce((sum, step) => sum + step.distance, 0)

// every dig and place allowed by `digOk` / `placeOk`, nothing refused (hands, tables, furnaces, attacks), no wet dig, no ore dug without its
// tool, nothing tossed; every tick a physics step (no teleport, no flight)
function playedFairly(w, { digOk = () => false, placeOk = () => false, context = null } = {}) {
  const { sim, walks, steps } = w
  const refusals = [...sim.refused, ...w.furnaces.refusals]
  expect(context, refusals.length === 0, () => 'nothing refused (reach, line of sight, a face turned away, an occupied cell, a table or furnace out of reach, an attack through a wall): ' + JSON.stringify(refusals.slice(0, 6)))
  expect(context, sim.dug.filter(dig => !digOk(dig)).length === 0, () => 'no unauthorised dig (Walter\'s wall included): ' + JSON.stringify(sim.dug.filter(dig => !digOk(dig)).map(d => d.name + '@' + d.at + ' from ' + d.from)))
  expect(context, sim.placed.filter(place => !placeOk(place)).length === 0, () => 'no unauthorised placement: ' + JSON.stringify(sim.placed.filter(place => !placeOk(place)).map(p => p.name + '@' + p.at)))
  expect(context, sim.dug.filter(d => d.wet).length === 0, () => 'no wet dig (water or lava beside the block): ' + JSON.stringify(sim.dug.filter(d => d.wet).map(d => d.name + '@' + d.at)))
  expect(context, sim.tier.length === 0, () => 'no ore or obsidian dug with a too-weak tool: ' + JSON.stringify(sim.tier))
  expect(context, sim.tossed.length === 0, () => 'nothing tossed onto the ground (a craft with no room for its result): ' + JSON.stringify(sim.tossed))
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  const biggest = Math.max(0, ...physics.map(step => step.distance))
  assert.ok(physics.every(step => step.distance < (step.airborne ? 0.52 : 0.35)), 'no teleport: ' + JSON.stringify(physics.filter(step => step.distance >= (step.airborne ? 0.52 : 0.35))))
  // one recentring per walk, and one per planning round of an escalating go-to (nav/reach.js plans again after every dig or sidestep),
  // and one per pathfinder goal a chase sets (S.kill's GoalFollow)
  const rounds = Object.values((w.nav.reach.stats && w.nav.reach.stats.byLevel) || {}).reduce((a, b) => a + b, 0)
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  assert.ok(snaps.length <= walks.length + rounds + w.follows.length, JSON.stringify({ snaps: snaps.length, walks: walks.length, rounds, follows: w.follows.length }))
  assert.ok(steps.every(step => step.dy < 0.65), 'no flight: never more than a jump up in one tick')
  return { ticks: steps.length, walked: +walkedOf(steps).toFixed(1), maxPhysicsStep: +biggest.toFixed(3), snaps: snaps.length, walks: walks.length, escalated: walks.filter(x => x.escalate !== false).length, escalations: w.nav.reach.stats.escalations || 0, digs: sim.dug.length, places: sim.placed.length, refused: refusals.length }
}

// ---------------------------------------------------------------- hands: digging with real dig times, item entities, placing ----------------------------------------------------------------

const FACE_POINTS = [[0, 0, 0], [0.45, 0, 0], [-0.45, 0, 0], [0, 0.45, 0], [0, -0.45, 0], [0, 0, 0.45], [0, 0, -0.45]]
const SIX = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
// what a block drops (when the hand harvests it): the lab's own table, independent of the production one
const DROPS = {
  stone: 'cobblestone', cobblestone: 'cobblestone', deepslate: 'cobbled_deepslate', cobbled_deepslate: 'cobbled_deepslate', dirt: 'dirt', grass_block: 'dirt', sand: 'sand',
  torch: 'torch', wall_torch: 'torch', crafting_table: 'crafting_table', furnace: 'furnace', obsidian: 'obsidian',
  coal_ore: 'coal', deepslate_coal_ore: 'coal', iron_ore: 'raw_iron', deepslate_iron_ore: 'raw_iron', diamond_ore: 'diamond', deepslate_diamond_ore: 'diamond',
  sugar_cane: 'sugar_cane'
}
const LIQUID = /^(water|lava)$/
const INTERACTABLE = /(^|_)(chest|furnace|crafting_table|barrel|door|trapdoor|fence_gate|smoker|anvil|bed|lever|button)$/
const TIER_BLOCK = /_ore$|^obsidian$/

function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } }

function installHands(sim, bot, bag, seed = 12) {
  const random = rng(seed)
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const hitDistance = (block) => {
    const e = eye(), p = block.position
    const d = (value, lo) => Math.max(lo - value, 0, value - (lo + 1))
    return Math.hypot(d(e.x, p.x), d(e.y, p.y), d(e.z, p.z))
  }
  // a block with a collision box: the ray's first box is this block's. A block without one (cane, wheat) is hit on its outline box (vanilla
  // aims at the outline): a point of that box (its centre, face centres or corners, the cane's 2/16 inset) with no collision box before it.
  const OUTLINE = [[0.5, 0.5, 0.5], [0.5, 0.98, 0.5], [0.5, 0.02, 0.5], ...[0.13, 0.87].flatMap(x => [0.02, 0.98].flatMap(y => [0.13, 0.87].map(z => [x, y, z])))]
  const seen = (block) => {
    const shaped = block.shapes && block.shapes.length > 0
    if (!shaped) return OUTLINE.some(([x, y, z]) => {
      const from = eye(), offset = block.position.offset(x, y, z).minus(from), length = offset.norm()
      return length < 1e-6 || !bot.world.raycast(from, offset.scaled(1 / length), length)
    })
    return FACE_POINTS.some(([dx, dy, dz]) => {
      const from = eye(), point = block.position.offset(0.5 + dx, 0.5 + dy, 0.5 + dz), offset = point.minus(from), length = offset.norm()
      if (length < 1e-6) return true
      const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.01)
      return !!hit && key(hit.position) === key(block.position)
    })
  }
  let nextId = 1000
  const pickups = [], spawned = []
  const spawn = (name, count, at) => {
    const entity = { id: ++nextId, name: 'item', displayName: 'Item', type: 'object', position: at.clone(), height: 0.25, age: 0, itemName: name, count, isValid: true, getDroppedItem: () => ({ name, count }) }
    bot.entities[entity.id] = entity
    spawned.push({ name, count, tick: sim.ticks, at: at.floored().toArray() })
    bot.emit('entitySpawn', entity)
    return entity
  }
  bot.on('physicsTick', () => {
    const p = bot.entity.position
    for (const entity of Object.values(bot.entities)) {
      if (entity.name !== 'item') continue
      const e = entity.position, ny = e.y - 0.4, under = bot.blockAt(new Vec3(e.x, Math.floor(ny), e.z))
      if (under && under.boundingBox !== 'empty') e.y = Math.max(ny, Math.floor(ny) + 1)
      else e.y = ny
      if (++entity.age < 10) continue
      if (Math.abs(e.x - p.x) <= 1.3 + 0.125 && Math.abs(e.z - p.z) <= 1.3 + 0.125 && e.y + 0.25 >= p.y - 0.5 && e.y <= p.y + 2.3 && bag.room(entity.itemName)) {
        sim.give(entity.itemName, entity.count)
        delete bot.entities[entity.id]
        entity.isValid = false
        bot.emit('playerCollect', bot.entity, entity)
        pickups.push({ name: entity.itemName, count: entity.count, tick: sim.ticks })
      }
    }
  })
  const lying = () => Object.values(bot.entities).filter(entity => entity.name === 'item').map(entity => ({ name: entity.itemName, count: entity.count, at: entity.position.floored().toArray() }))
  const pop = (name, block) => spawn(name, 1, block.position.offset(0.25 + random() * 0.5, 0.25, 0.25 + random() * 0.5))

  const refuse = (why, at) => { sim.refused.push({ tick: sim.ticks, why, at, from: bot.entity.position.toArray().map(n => +n.toFixed(2)) }); throw new Error('refused: ' + why) }
  bot.canDigBlock = (block) => !!block && block.diggable !== false && block.name !== 'air' && !LIQUID.test(block.name) && hitDistance(block) <= REACH
  let digging = null
  bot.stopDigging = () => { if (digging) { const d = digging; digging = null; d.reject(new Error('Digging aborted')) } }
  bot.dig = async (block) => {
    const at = block.position.toArray(), name = block.name
    if (!bot.canDigBlock(block)) refuse('dig-out-of-reach', { at, d: +hitDistance(block).toFixed(2) })
    if (!seen(block)) refuse('dig-no-line-of-sight', at)
    const hand = bot.heldItem && bot.heldItem.count > 0 ? bot.heldItem : null
    const onGround = !!bot.entity.onGround
    const ms = block.digTime(hand ? hand.type : null, false, false, !onGround, [], {})
    const ticks = Math.max(1, Math.ceil(ms / 50))
    await new Promise((resolve, reject) => {
      let left = ticks
      const me = { reject: (e) => { bot.off('physicsTick', step); reject(e) }, at, name, started: sim.ticks }
      const step = () => { if (--left <= 0) { bot.off('physicsTick', step); if (digging === me) digging = null; resolve() } }
      digging = me
      bot.on('physicsTick', step)
    })
    if (sim.blockName(...at) !== name) throw new Error('the block changed while digging')
    const wet = SIX.some(([dx, dy, dz]) => LIQUID.test(sim.blockName(at[0] + dx, at[1] + dy, at[2] + dz)))
    const props = block.getProperties()
    sim.clear(...at)
    const harvest = block.harvestTools ? !!(hand && block.harvestTools[hand.type]) : true
    sim.dug.push({ tick: sim.ticks, name, at, held: hand ? hand.name : null, onGround, ticks, wet, harvest, from: bot.entity.position.floored().toArray() })
    if (!harvest && TIER_BLOCK.test(name)) sim.tier.push({ name, at, held: hand ? hand.name : null })
    if (name === 'wheat') {
      if (Number(props.age) === 7) pop('wheat', block)
      pop('wheat_seeds', block)
    } else if (DROPS[name] && harvest) pop(DROPS[name], block)
    // the cane above a broken cane breaks with it (vanilla: no support)
    if (name === 'sugar_cane') for (let y = at[1] + 1; sim.blockName(at[0], y, at[2]) === 'sugar_cane'; y++) { sim.clear(at[0], y, at[2]); sim.popped.push([at[0], y, at[2]]); pop('sugar_cane', bot.blockAt(v(at[0], y, at[2]))) }
    bot.emit('blockUpdate', block, bot.blockAt(block.position))
  }
  // a box in world coordinates against the player's 0.6 x 1.8 x 0.6 box and every other entity's (strict overlap)
  const bodies = () => [bot.entity, ...Object.values(bot.entities).filter(e => e && e !== bot.entity && e.name !== 'item' && e.position)]
  const inBody = (c) => bodies().some(e => { const p = e.position, hw = (e.width || 0.6) / 2, h = e.height || 1.8; return p.x - hw < c.x + 1 && p.x + hw > c.x && p.y < c.y + 1 && p.y + h > c.y && p.z - hw < c.z + 1 && p.z + hw > c.z })
  const faceSeen = (ref, face) => {
    const from = eye(), c = ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5)
    const toward = (from.x - c.x) * face.x + (from.y - c.y) * face.y + (from.z - c.z) * face.z
    if (toward <= 0.05) return false
    const offset = c.minus(from), length = offset.norm()
    const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.15)
    return !!hit && key(hit.position) === key(ref.position)
  }
  bot.placeBlock = async (ref, face) => {
    const held = bot.heldItem
    if (!held || held.count <= 0) refuse('nothing-in-hand')
    const t = ref.position.plus(face), at = [t.x, t.y, t.z]
    const clicked = bot.blockAt(ref.position)
    if (!clicked || clicked.boundingBox !== 'block' || LIQUID.test(clicked.name)) refuse('clicked-a-non-solid-block', { at, ref: ref.position.toArray(), name: clicked && clicked.name })
    if (INTERACTABLE.test(clicked.name) && !bot.controlState.sneak) refuse('clicked-an-interactable-block-without-sneaking', { at, ref: ref.position.toArray(), name: clicked.name })
    const cur = bot.blockAt(t)
    if (!cur || !/^(air|cave_air)$/.test(cur.name)) refuse('cell-not-empty', { at, name: cur && cur.name })
    const fc = ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5)
    if (eye().distanceTo(fc) > REACH) refuse('place-out-of-reach', { at, d: +eye().distanceTo(fc).toFixed(2) })
    if (!faceSeen(ref, face)) refuse('place-face-not-in-view', { at, ref: ref.position.toArray(), face: face.toArray() })
    const name = held.name
    if (!mcData.blocksByName[name]) refuse('not-a-block:' + name, at)
    if (name !== 'torch' && inBody(t)) refuse('body-in-the-way', at)
    if (name === 'torch' && face.y !== 1) {
      const facing = face.x === 1 ? 'east' : face.x === -1 ? 'west' : face.z === 1 ? 'south' : 'north'
      if (face.y === -1) refuse('torch-on-a-bottom-face', at)
      sim.set(...at, 'wall_torch', { facing })
    } else sim.set(...at, name, {})
    sim.take(held.name, 1)
    sim.placed.push({ tick: sim.ticks, name, at, ref: ref.position.toArray(), face: face.toArray(), from: bot.entity.position.toArray().map(n => +n.toFixed(2)) })
    bot.emit('blockUpdate', cur, bot.blockAt(t))
  }
  bot._placeBlockWithOptions = (ref, face) => bot.placeBlock(ref, face)
  return { eye, hitDistance, seen, spawn, spawned, pickups, lying, inBody, faceSeen }
}

// ---------------------------------------------------------------- crafting: real 1.21.6 recipes, the table in reach and view, the bag's room ----------------------------------------------------------------

function installCrafting(sim, bot, bag, hands) {
  sim.crafts = []
  const have = (id) => bot.inventory.count(id, null)
  const nameOf = (id) => mcData.items[id].name
  const met = (r, min, table) => (!r.requiresTable || !!table) && r.delta.every(d => have(d.id) + d.count * Math.ceil(min / r.result.count) >= 0)
  bot.recipesAll = (id, meta, table) => Recipe.find(id, meta).filter(r => !r.requiresTable || table)
  bot.recipesFor = (id, meta, min, table) => Recipe.find(id, meta).filter(r => met(r, min ?? 1, table))
  bot.craft = async (recipe, count = 1, table) => {
    const result = nameOf(recipe.result.id), ingredient = recipe.delta.filter(d => d.count < 0).map(d => nameOf(d.id)).join('+')
    if (recipe.requiresTable && !table) throw new Error('Recipe requires craftingTable, but one was not supplied')
    if (table) {
      const b = bot.blockAt(table.position), d = hands.eye().distanceTo(b.position.offset(0.5, 0.5, 0.5))
      if (b.name !== 'crafting_table' || d > REACH || !losLib.canSee(bot, b)) {
        sim.refused.push({ tick: sim.ticks, why: 'craft-table-out-of-reach-or-sight', at: table.position.toArray(), d: +d.toFixed(2) })
        throw new Error('Event windowOpen did not fire within timeout of 20000ms')
      }
    }
    for (let i = 0; i < count; i++) {
      for (let t = 0; t < 2; t++) await new Promise(resolve => bot.once('physicsTick', resolve))
      if (recipe.delta.some(d => d.count < 0 && have(d.id) < -d.count)) { sim.crafts.push({ tick: sim.ticks, result, ingredient, ok: false }); throw new Error('missing ingredient') }
      for (const d of recipe.delta) if (d.count < 0) sim.take(nameOf(d.id), -d.count)
      for (const d of recipe.delta) {
        if (d.count <= 0) continue
        const name = nameOf(d.id)
        // mineflayer puts the result away; with no room in the bag it is tossed (putSelectedItemRange -> tossLeftover)
        if (bag.room(name)) sim.give(name, d.count)
        else { sim.tossed.push({ tick: sim.ticks, name, count: d.count }); hands.spawn(name, d.count, bot.entity.position.offset(0, 1.3, 0)) }
      }
      sim.crafts.push({ tick: sim.ticks, result, ingredient, ok: true, table: !!table, delta: recipe.delta.map(d => [nameOf(d.id), d.count]) })
    }
  }
}

// a furnace: opened within 4.5 and in view only; inside it, 200 ticks an item, one coal for 8 items
const SMELTS = { raw_iron: 'iron_ingot', raw_gold: 'gold_ingot', beef: 'cooked_beef' }
function installFurnaces(sim, bot, hands) {
  const opens = [], refusals = [], state = new Map()
  const stateOf = (k) => { if (!state.has(k)) state.set(k, { input: null, fuel: null, output: null, burn: 0, progress: 0 }); return state.get(k) }
  bot.on('physicsTick', () => {
    for (const s of state.values()) {
      if (!s.input || !SMELTS[s.input.name]) continue
      if (s.output && s.output.name !== SMELTS[s.input.name]) continue
      if (s.burn <= 0) { if (!s.fuel) continue; s.fuel.count--; if (!s.fuel.count) s.fuel = null; s.burn = 1600 }
      s.burn--
      if (++s.progress >= 200) {
        s.progress = 0
        s.output = s.output ? { ...s.output, count: s.output.count + 1 } : { name: SMELTS[s.input.name], count: 1 }
        s.input.count--; if (!s.input.count) s.input = null
      }
    }
  })
  const item = (st) => st ? { name: st.name, count: st.count, type: mcData.itemsByName[st.name].id } : null
  const nextTick = () => new Promise(resolve => bot.once('physicsTick', resolve))
  bot.openFurnace = async (block) => {
    const at = key(block.position), d = hands.eye().distanceTo(block.position.offset(0.5, 0.5, 0.5))
    if (sim.blockName(block.position.x, block.position.y, block.position.z) !== 'furnace') return Promise.reject(new Error('no furnace at ' + at))
    if (d > REACH || !losLib.canSee(bot, block)) {
      refusals.push({ why: 'furnace-out-of-reach-or-view', furnace: at, distance: +d.toFixed(2), tick: sim.ticks })
      for (let i = 0; i < 100; i++) await nextTick()
      throw new Error('Event windowOpen did not fire within timeout of 5000ms')
    }
    await nextTick()
    opens.push({ furnace: at, distance: +d.toFixed(2), tick: sim.ticks })
    const s = stateOf(at)
    const take = async (slot) => { await nextTick(); const st = s[slot]; if (!st) return null; s[slot] = null; sim.give(st.name, st.count); return item(st) }
    const putIn = async (slot, type, count) => {
      await nextTick()
      const name = mcData.items[type].name
      if (sim.count(name) < count) throw new Error('not enough ' + name)
      if (s[slot] && s[slot].name !== name) throw new Error('destination full')
      sim.take(name, count)
      s[slot] = { name, count: (s[slot] ? s[slot].count : 0) + count }
    }
    return {
      inputItem: () => item(s.input), fuelItem: () => item(s.fuel), outputItem: () => item(s.output),
      takeInput: () => take('input'), takeFuel: () => take('fuel'), takeOutput: () => take('output'),
      putInput: (type, metadata, count) => putIn('input', type, count), putFuel: (type, metadata, count) => putIn('fuel', type, count),
      close() {}
    }
  }
  return { opens, refusals }
}

// ---------------------------------------------------------------- mobs: a cow that stands, attacks in reach and in view only ----------------------------------------------------------------

const WEAPON = { wooden_sword: 4, stone_sword: 5, iron_sword: 6, diamond_sword: 7, stone_axe: 9, iron_axe: 9, wooden_axe: 7 }
const COOLDOWN_TICKS = { wooden_sword: 12.5, stone_sword: 12.5, iron_sword: 12.5, diamond_sword: 12.5, stone_axe: 25, iron_axe: 22.2, wooden_axe: 25 }
function installMobs(sim, bot, hands) {
  const mobs = [], hits = []
  let lastAttack = -100, nextId = 500
  sim.spawnMob = (name, at, { health = 10, drops = { leather: 1, beef: 1 } } = {}) => {
    const e = { id: ++nextId, name, type: 'animal', displayName: name, position: v(...at), velocity: v(0, 0, 0), height: 1.4, width: 0.9, health, isValid: true, drops, onGround: true, metadata: [] }
    bot.entities[e.id] = e
    mobs.push(e)
    return e
  }
  // eye to the nearest point of the box, and a clear ray to the box's centre or its top or bottom
  const nearest = (e) => {
    const eye = hands.eye(), hw = e.width / 2, p = e.position
    const c = (val, lo, hi) => Math.max(lo, Math.min(hi, val))
    return v(c(eye.x, p.x - hw, p.x + hw), c(eye.y, p.y, p.y + e.height), c(eye.z, p.z - hw, p.z + hw))
  }
  const clear = (e) => [0.2, 0.5, 0.85].some(f => {
    const eye = hands.eye(), point = e.position.offset(0, e.height * f, 0), offset = point.minus(eye), length = offset.norm()
    return !bot.world.raycast(eye, offset.scaled(1 / length), length)
  })
  bot.attack = (e) => {
    if (!e || !bot.entities[e.id]) return
    const d = hands.eye().distanceTo(nearest(e))
    if (d > ATTACK_REACH || !clear(e)) {
      sim.refused.push({ tick: sim.ticks, why: d > ATTACK_REACH ? 'attack-out-of-reach' : 'attack-through-a-wall', at: e.position.floored().toArray(), d: +d.toFixed(2) })
      return
    }
    const held = bot.heldItem && bot.heldItem.count > 0 ? bot.heldItem.name : null
    const p = Math.min(1, (sim.ticks - lastAttack) / (COOLDOWN_TICKS[held] || 5))
    lastAttack = sim.ticks
    const dmg = (WEAPON[held] || 1) * (0.2 + 0.8 * p * p)
    e.health -= dmg
    hits.push({ tick: sim.ticks, mob: e.name, dmg: +dmg.toFixed(2), d: +d.toFixed(2), held })
    if (e.health <= 0) {
      e.isValid = false
      delete bot.entities[e.id]
      bot.emit('entityDead', e); bot.emit('entityGone', e)
      for (const [name, count] of Object.entries(e.drops)) for (let i = 0; i < count; i++) hands.spawn(name, 1, e.position.offset(0, 0.3, 0))
    }
  }
  return { mobs, hits }
}

// ---------------------------------------------------------------- the bag: a fresh item object on every change, 36 slots ----------------------------------------------------------------
function ownInventory(sim, bot) {
  const make = (name, count) => ({ name, count, type: (mcData.itemsByName[name] || {}).id, stackSize: stackSize(name), metadata: null })
  const start = bot.inventory.items().map(i => [i.name, i.count])
  const items = []
  sim.count = (name) => items.filter(i => i.name === name).reduce((n, i) => n + i.count, 0)
  const setCount = (name, count) => {
    for (let i = items.length - 1; i >= 0; i--) if (items[i].name === name) items.splice(i, 1)
    let left = count, last = null
    while (left > 0) { const n = Math.min(left, stackSize(name)); last = make(name, n); items.push(last); left -= n }
    if (bot.heldItem && bot.heldItem.name === name) { bot.heldItem = items.find(i => i.name === name) || null; bot.emit('heldItemChanged', bot.heldItem) }
    return last
  }
  sim.give = (name, count = 1) => setCount(name, sim.count(name) + count)
  sim.take = (name, count = 1) => { assert.ok(sim.count(name) >= count, 'took more ' + name + ' than the bag holds'); return setCount(name, sim.count(name) - count) }
  for (const [name, count] of start) sim.give(name, count)      // the lab's bag: one slot a stack
  sim.inv = () => { const o = {}; for (const i of items) o[i.name] = (o[i.name] || 0) + i.count; return o }
  bot.inventory.items = () => items.slice()
  bot.inventory.count = (id) => items.filter(i => i.type === id).reduce((n, i) => n + i.count, 0)
  bot.inventory.slots = []
  bot.inventory.firstEmptyInventorySlot = () => null
  bot.equip = async (item) => { const name = typeof item === 'string' ? item : item && item.name; bot.heldItem = items.find(i => i.name === name) || null; bot.emit('heldItemChanged', bot.heldItem) }
}

// ---------------------------------------------------------------- one bot in a lab world, pursue.js loaded on it ----------------------------------------------------------------

const SURFACE = { x0: -14, x1: 28, y0: 56, y1: 80, z0: -14, z1: 14 }
const KIT = { stone_pickaxe: 1, torch: 16, bread: 8, cobblestone: 32 }

async function world(context, { pos = [0.5, 64, 0.5], inv = KIT, build, prefix, bounds = SURFACE, cap = 36, goalList = [], state = {}, mobs = [], pursueChanges = null }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const stateDir = path.join(dir, 'brain', 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(path.join(stateDir, 'goals.json'), JSON.stringify(goalList))
  const registry = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  const lab = await rig({ make: makeLab, pos, bounds, inv }, sim => build(sim), { config: { escalate: true } })
  const { sim, bot, nav } = lab
  ownInventory(sim, bot)
  assert.equal(nav.cfg.escalate, true, 'the production default: a go-to the plain planner cannot solve escalates unless told not to')
  virtualTime(context, sim, bot)
  bot.spawnPoint = v(0, 64, 0)
  bot.time.timeOfDay = 1000
  sim.tier = []; sim.tossed = []; sim.popped = []
  const bag = {
    cap,
    used: () => bot.inventory.items().length,
    room: (name) => { const size = stackSize(name); return bag.used() < bag.cap || bot.inventory.items().some(i => i.name === name && i.count < size) }
  }
  bot.inventory.emptySlotCount = () => Math.max(0, bag.cap - bag.used())
  bot.clickWindow = async () => {}
  bot.findBlock = (o) => { const p = bot.findBlocks({ ...o, count: 1 })[0]; return p ? bot.blockAt(p) : null }
  bot.closeWindow = () => {}
  bot.consume = async () => {}
  bot.unequip = async () => { bot.heldItem = null; bot.emit('heldItemChanged', null) }
  const hands = installHands(sim, bot, bag)
  installCrafting(sim, bot, bag, hands)
  const furnaces = installFurnaces(sim, bot, hands)
  const mobModel = installMobs(sim, bot, hands)
  for (const m of mobs) sim.spawnMob(m.name, m.at, m)
  const walks = [], logs = [], notes = [], follows = []
  const navGoto = nav.goto.bind(nav)
  nav.goto = async (goal, opts = {}) => {
    const startTick = sim.ticks, res = await navGoto(goal, opts)
    walks.push({ label: opts.label, ok: res.ok, err: res.err, escalate: opts.escalate, startAtDig: opts.startAtDig, ticks: sim.ticks - startTick, at: sim.cell().toArray(), kind: goal && goal.constructor && goal.constructor.name, goal: goal && goal.pos ? goal.pos.toArray() : (goal && goal.x != null ? [goal.x, goal.y, goal.z] : null) })
    return res
  }
  // a chase (S.kill) drives the pathfinder itself (GoalFollow): every goal it sets is recorded
  const setGoal = bot.pathfinder.setGoal.bind(bot.pathfinder)
  bot.pathfinder.setGoal = (goal, dynamic) => { if (goal && goal.constructor && goal.constructor.name === 'GoalFollow') follows.push({ tick: sim.ticks }); return setGoal(goal, dynamic) }
  const tryGoto = (goal, label, ms, o = {}) => nav.goto(goal, { ...o, label, ms })
  const navHandle = { nav, reach: nav.reach, goto: (goal, o) => nav.goto(goal, o), gotoNear: (o) => nav.gotoNear(o), tryGoto }
  const log = (tag, msg) => logs.push(`${sim.ticks} ${tag} ${msg}`)
  const api = {
    bot, ownerName: 'OGWO', goals, nav: navHandle, safehand: makeSafehand({ bot }), tryGoto, gotoNear: (o) => nav.gotoNear(o),
    stopNav: () => { try { nav.stop('stopped') } catch {} }, canSee: (target) => losLib.canSee(bot, target),
    say: () => {}, log, statePath: (name) => path.join(stateDir, name), now: () => Date.now(), dir
  }
  const makeSkills = require('../brain/autopilot/skills')
  const S = makeSkills({ bot, api, log })
  quietSkills(bot)
  const M = require('../brain/autopilot/mining')(S, api, log)
  const G = { ap: {}, state: { ...state }, cool: {}, steps: [], stepWhy: undefined, note: (m) => notes.push(`${sim.ticks} ${m}`), save: () => {} }
  M.st = G.state
  // the production step (or a copy compiled with `pursueChanges`, for the mutants)
  delete require.cache[require.resolve(PURSUE)]
  const makePursue = pursueChanges ? loadMutated(PURSUE, { [PURSUE_FILE]: pursueChanges }) : require(PURSUE)
  delete require.cache[require.resolve(PURSUE)]
  const step = makePursue(G, S, M, api, log, { daylightOk: () => true, forward: null, projects: null })
  bot._ap = { S, M, step }
  context.after(() => {
    lab.close()
    if (registry === undefined) delete process.env.BOT_REGISTRY
    else process.env.BOT_REGISTRY = registry
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const steps = stepLog(sim, bot)
  // run one production call to its end in physics ticks
  async function drive(fn, maxTicks = 12000) {
    let done = false, value, error
    const startTick = sim.ticks
    Promise.resolve().then(fn).then(x => { value = x }, e => { error = e }).finally(() => { done = true })
    await sim.run(() => done, maxTicks)
    return { done, value, error, ticks: sim.ticks - startTick }
  }
  // one run of the step, the way the scheduler runs it (goals.js: need() first, then run())
  async function runStep(maxTicks) {
    const need = step.need()
    const r = await drive(() => step.run(), maxTicks)
    await sim.run(null, 30)
    return { ...r, need, why: G.stepWhy }
  }
  return { ...lab, dir, api, S, M, G, step, walks, logs, notes, follows, steps, hands, furnaces, mobs: mobModel, bag, drive, runStep }
}

// An expectation. `ck` is the test context (a failure is an assertion; under LAB_SOFT=1, the baseline run on unmodified production code, it
// is reported and the scenario goes on, so one run lists every failure) or a collector { soft: [] } (the mutant tests: every failure is kept)
function expect(ck, ok, message) {
  if (ok) return
  const text = typeof message === 'function' ? message() : message
  if (ck && Array.isArray(ck.soft)) ck.soft.push(text)
  else if (process.env.LAB_SOFT && ck && ck.diagnostic) ck.diagnostic('BASELINE FAIL ' + text)
  else assert.fail(text)
}
// what fails when `run` and `check` go on a scenario: the collected expectations and any plain assertion that threw (the check stops there)
async function failuresOf(run, check) {
  const ck = { soft: [], diagnostic() {} }
  try { await check(ck, await run()) } catch (e) { ck.soft.push('threw: ' + String(e && e.message).split('\n')[0].slice(0, 300) + (e && e.actual !== undefined ? ' ' + JSON.stringify(e.actual).slice(0, 300) : '')) }
  return ck.soft
}
// the run finished (no hang) and did not throw
function finished(ck, label, r, w) {
  expect(ck, r.done, () => `${label}: the run finished: ` + JSON.stringify({ ticks: r.ticks, at: w.sim.cell().toArray(), walks: w.walks.slice(-4), notes: w.notes.slice(-6), logs: w.logs.slice(-8) }))
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
}
const summary = (w, r) => JSON.stringify({ value: r.value, why: r.why, need: r.need, ticks: r.ticks, at: w.sim.cell().toArray(), bag: w.sim.inv(), lying: w.hands.lying(), crafts: w.sim.crafts.filter(c => c.ok).map(c => c.result + '<' + c.ingredient), dug: w.sim.dug.map(d => d.name + '@' + d.at), placed: w.sim.placed.map(p => p.name + '@' + p.at), walks: w.walks.map(x => [x.kind, x.ok, x.err, x.escalate, x.ticks]), notes: w.notes, refused: w.sim.refused.slice(0, 4), logs: w.logs.filter(l => /CRAFT|TABLE|SMELT|FURNACE|GOAL|TUNNEL/.test(l)).slice(-8) })

// ================================================================ the site and Walter's walls ================================================================
// A stone floor (y 63, standing level 64) x -12..26, z -12..12, open sky. Walter's walls are cobblestone; `wallOf` returns their cells.
function buildFloor(sim) { sim.fill(-12, 63, -12, 26, 63, 12, 'stone') }
function walls(sim, { x0, x1, z0, z1, height = 2, roof = false }) {
  const wall = new Set()
  for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
    const edge = x === x0 || x === x1 || z === z0 || z === z1
    for (let y = 64; y < 64 + height; y++) if (edge) { sim.set(x, y, z, 'cobblestone'); wall.add(cellKey([x, y, z])) }
    if (roof) { sim.set(x, 64 + height, z, 'cobblestone'); wall.add(cellKey([x, 64 + height, z])) }
  }
  return wall
}
const wallDug = (w, wall) => w.sim.dug.filter(d => wall.has(cellKey(d.at)))
const onWall = (w, wall) => w.sim.placed.filter(p => { const [x, y, z] = p.at; return wall.has(cellKey([x, y - 1, z])) || wall.has(cellKey([x - 1, y, z])) || wall.has(cellKey([x + 1, y, z])) || wall.has(cellKey([x, y, z - 1])) || wall.has(cellKey([x, y, z + 1])) })
const lyingOf = (w, re) => w.hands.lying().filter(l => re.test(l.name)).reduce((n, l) => n + l.count, 0)
// a cane column of `h` on sand, water beside the sand (vanilla: cane needs water next to the block it stands on)
function cane(sim, x, z, h, water = [1, 0]) {
  sim.set(x, 63, z, 'sand'); sim.set(x + water[0], 63, z + water[1], 'water', { level: 0 })
  for (let y = 64; y < 64 + h; y++) sim.set(x, y, z, 'sugar_cane', { age: 0 })
}
const TABLE = [3, 64, -3]

// ================================================================ PR1: crafting upward, the Earth map's *_wood, a full bag ================================================================

// PR1a: goal chest. The bag holds the Earth map's trunks: 1 oak_wood and 1 stripped_oak_wood (no log, no plank); a crafting table stands at 3 64 -3.
// pursue crafts upward (planks from wood blocks, the chest at the table, in reach and view) and marks the goal done; nothing dug or placed.
function buildPR1(sim) { buildFloor(sim); sim.set(...TABLE, 'crafting_table', {}) }
async function runPR1a(context, pursueChanges = null) {
  const w = await world(context, { prefix: 'pursue-pr1a-', build: buildPR1, inv: { ...KIT, oak_wood: 1, stripped_oak_wood: 1 }, goalList: ['chest'], pursueChanges })
  w.r = await w.runStep(6000)
  return w
}
async function checkPR1a(ck, w) {
  ck.diagnostic(`PR1a ${summary(w, w.r)}`)
  finished(ck, 'PR1a', w.r, w)
  expect(ck, w.r.value === true && w.sim.count('chest') === 1 && (w.G.state.goalsDone || []).includes('chest'), () => 'PR1a: the chest is crafted from the wood blocks and the goal marked done: ' + summary(w, w.r))
  const fair = playedFairly(w, { context: ck })
  ck.diagnostic(`PR1a metrics ${JSON.stringify(fair)}`)
}
test('PR1a: goal chest from the Earth map\'s oak_wood + stripped_oak_wood: planks from wood blocks, the chest crafted at the table in view, goal done', async context => {
  await checkPR1a(context, await runPR1a(context))
})

// PR1b: goal chest with only 1 oak_wood (4 planks of the 8): nothing raw that pursue sources is missing (wood comes from the tree farm or
// the wood step). The run fails, and the reason it gives names the wood, never a pickaxe the bot does not need. PR1b-log: the same with a
// plain oak_log.
async function runPR1b(context, pursueChanges = null, wood = 'oak_wood') {
  const w = await world(context, { prefix: 'pursue-pr1b-', build: buildPR1, inv: { ...KIT, [wood]: 1 }, goalList: ['chest'], pursueChanges })
  w.r = await w.runStep(6000)
  return w
}
async function checkPR1b(ck, w) {
  ck.diagnostic(`PR1b ${summary(w, w.r)}`)
  finished(ck, 'PR1b', w.r, w)
  expect(ck, w.r.value === false && w.sim.count('chest') === 0, () => 'PR1b: no chest from 4 planks: ' + summary(w, w.r))
  expect(ck, !/pickaxe/.test(String(w.r.why)), () => 'PR1b: the run\'s reason does not blame a pickaxe (a stone pickaxe is in the bag and nothing needs a better one): ' + JSON.stringify(w.r.why))
  expect(ck, /wood|log|plank/.test(String(w.r.why)), () => 'PR1b: the run\'s reason names the missing wood: ' + JSON.stringify(w.r.why))
  expect(ck, w.notes.every(n => !/missing .*(cherry|bamboo|mangrove|acacia|birch|jungle|spruce|dark_oak|pale_oak|crimson|warped)_/.test(n)), () => 'PR1b: the goal log names the wood the bag holds (oak), not another species: ' + JSON.stringify(w.notes))
  playedFairly(w, { context: ck })
}
test('PR1b: goal chest with 4 of 8 planks\' worth of oak_wood: the run fails naming the wood, not a pickaxe or another species', async context => {
  await checkPR1b(context, await runPR1b(context))
})
const runPR1bLog = (context, pursueChanges = null) => runPR1b(context, pursueChanges, 'oak_log')
test('PR1b-log: the same with one plain oak_log: the run fails naming the wood, not a pickaxe or another species', async context => {
  await checkPR1b(context, await runPR1bLog(context))
})

// PR1c: goal iron_pickaxe with 2 iron_ingot + 2 stick (one ingot short, no raw iron; the ore is deep and there is no mine): the run waits for
// the shaft. Crafting upward must not unpack an ingot into nuggets (iron_ingot <- 9 nuggets <- 1 ingot is a cycle in the recipe tree).
async function runPR1c(context, pursueChanges = null) {
  const w = await world(context, { prefix: 'pursue-pr1c-', build: buildPR1, inv: { ...KIT, iron_ingot: 2, stick: 2 }, goalList: ['iron_pickaxe'], pursueChanges })
  w.r = await w.runStep(6000)
  return w
}
async function checkPR1c(ck, w) {
  ck.diagnostic(`PR1c ${summary(w, w.r)}`)
  finished(ck, 'PR1c', w.r, w)
  expect(ck, w.sim.count('iron_ingot') === 2 && w.sim.count('iron_nugget') === 0, () => 'PR1c: the two ingots stay ingots (no nugget unpacking): ' + JSON.stringify({ bag: w.sim.inv(), crafts: w.sim.crafts.filter(c => c.ok).map(c => c.result + '<' + c.ingredient) }))
  expect(ck, w.sim.crafts.filter(c => c.ok && /iron_nugget|iron_block/.test(c.result + c.ingredient)).length === 0, () => 'PR1c: no craft between ingots, nuggets and blocks: ' + JSON.stringify(w.sim.crafts.filter(c => c.ok).map(c => c.result + '<' + c.ingredient)))
  expect(ck, w.r.value === false && /mine shaft/.test(String(w.r.why)), () => 'PR1c: the raw iron waits for the mine shaft: ' + JSON.stringify(w.r.why))
  playedFairly(w, { context: ck })
}
test('PR1c: goal iron_pickaxe one ingot short: crafting upward never unpacks an ingot into nuggets; the raw iron waits for the shaft', async context => {
  await checkPR1c(context, await runPR1c(context))
})

// PR1d: goal stick x4 with 3 oak_planks and the bag's own crafting table, the bag FULL (36 slots: 31 of them cobblestone stacks). With a table
// in the bag every craft is made at it (S.craft sets it down and picks it up again): sticks need a slot of their own, and the table then has
// no room to come back. pursue must not start a run that leaves its table or its products on the ground (rule 4: no item piles).
const FULL = { stone_pickaxe: 1, torch: 16, bread: 8, crafting_table: 1, oak_planks: 3, cobblestone: 31 * 64 }
async function runPR1d(context, pursueChanges = null) {
  const w = await world(context, { prefix: 'pursue-pr1d-', build: buildFloor, inv: FULL, goalList: [['stick', 4]], pursueChanges })
  w.used0 = w.bag.used()
  w.r = await w.runStep(6000)
  return w
}
async function checkPR1d(ck, w) {
  ck.diagnostic(`PR1d ${summary(w, w.r)} used ${w.used0} -> ${w.bag.used()}`)
  finished(ck, 'PR1d', w.r, w)
  expect(ck, w.used0 === 36, 'PR1d: the bag starts full')
  expect(ck, w.hands.lying().length === 0, () => 'PR1d: nothing left lying on the ground (the portable table, sticks): ' + JSON.stringify(w.hands.lying()))
  expect(ck, w.sim.count('crafting_table') === 1, () => 'PR1d: the portable crafting table is still in the bag: ' + JSON.stringify(w.sim.inv()))
  playedFairly(w, { context: ck, placeOk: p => p.name === 'crafting_table', digOk: d => d.name === 'crafting_table' })
}
test('PR1d: a full bag with the portable crafting table: no table or product stranded on the ground', async context => {
  await checkPR1d(context, await runPR1d(context))
})

// ================================================================ PR2: plants and mobs, Walter's walls ================================================================

// PR2a: goal paper x6. Three cane columns 3 high on sand by water (x 6, 8, 10 at z 4); the table at 3 64 -3. pursue gathers 6 cane, picks up
// every drop, crafts 6 paper at the table. The bottom cane of each column stays (the plant regrows from it; the cane is someone's farm).
const PR2A_CANE = [[6, 4], [8, 4], [10, 4]]
function buildPR2a(sim) { buildFloor(sim); sim.set(...TABLE, 'crafting_table', {}); for (const [x, z] of PR2A_CANE) cane(sim, x, z, 3, [0, 1]) }
async function runPR2a(context, pursueChanges = null) {
  const w = await world(context, { prefix: 'pursue-pr2a-', build: buildPR2a, goalList: [['paper', 6]], pursueChanges })
  w.r = await w.runStep(9000)
  return w
}
async function checkPR2a(ck, w) {
  ck.diagnostic(`PR2a ${summary(w, w.r)}`)
  finished(ck, 'PR2a', w.r, w)
  expect(ck, w.r.value === true && w.sim.count('paper') >= 6 && (w.G.state.goalsDone || []).includes('paper'), () => 'PR2a: 6 paper crafted from gathered cane, the run a success and the goal done: ' + summary(w, w.r))
  expect(ck, lyingOf(w, /./) === 0, () => 'PR2a: every drop picked up (no item pile): ' + JSON.stringify(w.hands.lying()))
  expect(ck, PR2A_CANE.every(([x, z]) => w.sim.blockName(x, 64, z) === 'sugar_cane'), () => 'PR2a: the bottom cane of every column stands (it regrows): ' + JSON.stringify(PR2A_CANE.map(([x, z]) => w.sim.blockName(x, 64, z))))
  const fair = playedFairly(w, { context: ck, digOk: d => d.name === 'sugar_cane' })
  ck.diagnostic(`PR2a metrics ${JSON.stringify(fair)}`)
}
test('PR2a: goal paper: reachable sugar cane gathered from above the base, every drop picked up, paper crafted at the table', async context => {
  await checkPR2a(context, await runPR2a(context))
})

// PR2b: goal bread x9 (8 in the bag: one more takes 3 wheat). A wheat field on farmland (x 6..10, z 4): two ripe plants (age 7) and three young ones (age 2). pursue harvests only the
// ripe ones (a young plant drops no wheat and the crop is lost), so it gets 2 of the 3 wheat and leaves the young ones growing.
const PR2B_WHEAT = [[6, 7], [7, 2], [8, 7], [9, 2], [10, 2]]
function buildPR2b(sim) {
  buildFloor(sim); sim.set(...TABLE, 'crafting_table', {})
  for (const [x, age] of PR2B_WHEAT) { sim.set(x, 63, 4, 'farmland', { moisture: 7 }); sim.set(x, 64, 4, 'wheat', { age }) }
  sim.set(8, 63, 5, 'water', { level: 0 })
}
async function runPR2b(context, pursueChanges = null) {
  const w = await world(context, { prefix: 'pursue-pr2b-', build: buildPR2b, goalList: [['bread', 9]], pursueChanges })
  w.r = await w.runStep(9000)
  return w
}
async function checkPR2b(ck, w) {
  ck.diagnostic(`PR2b ${summary(w, w.r)}`)
  finished(ck, 'PR2b', w.r, w)
  const young = PR2B_WHEAT.filter(([, age]) => age < 7)
  expect(ck, young.every(([x]) => w.sim.blockName(x, 64, 4) === 'wheat'), () => 'PR2b: the young wheat is left to grow: ' + JSON.stringify(young.map(([x]) => w.sim.blockName(x, 64, 4))))
  expect(ck, w.sim.dug.filter(d => d.name === 'wheat').every(d => !young.some(([x]) => d.at[0] === x)), () => 'PR2b: no young wheat broken: ' + JSON.stringify(w.sim.dug.map(d => d.name + '@' + d.at)))
  expect(ck, w.sim.count('wheat') === 2, () => 'PR2b: the two ripe plants give 2 wheat: ' + JSON.stringify(w.sim.inv()))
  expect(ck, lyingOf(w, /./) === 0, () => 'PR2b: every drop picked up: ' + JSON.stringify(w.hands.lying()))
  playedFairly(w, { context: ck, digOk: d => d.name === 'wheat' })
}
test('PR2b: goal bread: only ripe wheat is harvested, the young plants keep growing, every drop picked up', async context => {
  await checkPR2b(context, await runPR2b(context))
})

// PR2c: goal paper x3. The only cane (3 high, at 11 64 0) grows in Walter's walled garden: cobblestone walls 2 high round x 6..16, z -5..5,
// no gate. From the start its top is in view over the wall, but no plain walk reaches it: not one wall block dug, nothing placed against
// the wall to climb it, no escalation.
function buildPR2c(sim) { buildFloor(sim); sim.garden = walls(sim, { x0: 6, x1: 16, z0: -5, z1: 5 }); cane(sim, 11, 0, 3, [1, 0]) }
async function runPR2c(context, pursueChanges = null) {
  const w = await world(context, { prefix: 'pursue-pr2c-', build: buildPR2c, goalList: [['paper', 3]], pursueChanges })
  w.wall = w.sim.garden
  w.seen0 = w.S.seen(/^sugar_cane$/, { radius: 40 }).map(b => b.position.toArray())
  w.r = await w.runStep(12000)
  return w
}
async function checkPR2c(ck, w) {
  ck.diagnostic(`PR2c seen ${JSON.stringify(w.seen0)} ${summary(w, w.r)}`)
  finished(ck, 'PR2c', w.r, w)
  expect(ck, w.seen0.length > 0, 'PR2c: the cane\'s top is in view over the wall from the start (the gather does try it)')
  expect(ck, wallDug(w, w.wall).length === 0, () => 'PR2c: not one block of Walter\'s garden wall dug: ' + JSON.stringify(wallDug(w, w.wall).map(d => d.at)))
  expect(ck, w.walks.every(x => x.escalate === false), () => 'PR2c: no escalating walk toward a walled-off plant: ' + JSON.stringify(w.walks.map(x => [x.kind, x.ok, x.err, x.escalate])))
  expect(ck, w.r.value === false, 'PR2c: no cane gained')
  playedFairly(w, { context: ck })
}
test('PR2c: sugar cane inside Walter\'s walled garden: no escalation, not one wall block dug, nothing placed to climb it', async context => {
  await checkPR2c(context, await runPR2c(context))
})

// PR2g: the same garden, the cane (3 high) one block behind its west wall (7 64 0, the wall at x 6): its top is in reach and in view over
// the wall from outside. Breaking it drops the cane inside the garden, where no plain walk goes: pursue must leave no drop lying there and
// dig nothing of the wall.
function buildPR2g(sim) { buildFloor(sim); sim.garden = walls(sim, { x0: 6, x1: 16, z0: -5, z1: 5 }); cane(sim, 7, 0, 3, [1, 0]) }
async function runPR2g(context, pursueChanges = null) {
  const w = await world(context, { prefix: 'pursue-pr2g-', build: buildPR2g, goalList: [['paper', 3]], pursueChanges })
  w.wall = w.sim.garden
  w.r = await w.runStep(12000)
  return w
}
async function checkPR2g(ck, w) {
  ck.diagnostic(`PR2g ${summary(w, w.r)}`)
  finished(ck, 'PR2g', w.r, w)
  expect(ck, wallDug(w, w.wall).length === 0, () => 'PR2g: not one block of Walter\'s garden wall dug: ' + JSON.stringify(wallDug(w, w.wall).map(d => d.at)))
  expect(ck, w.hands.lying().length === 0, () => 'PR2g: no drop left lying in Walter\'s garden: ' + JSON.stringify(w.hands.lying()))
  playedFairly(w, { context: ck, digOk: d => d.name === 'sugar_cane' })
}
test('PR2g: cane just behind Walter\'s garden wall, its top in reach over the wall: no wall dug, no drop left lying in his garden', async context => {
  await checkPR2g(context, await runPR2g(context))
})

// PR2d: goal leather. A cow stands in the open at 7.5 64 3.5. pursue chases it, kills it in reach and view, picks up the leather and the beef.
async function runPR2d(context, pursueChanges = null) {
  const w = await world(context, { prefix: 'pursue-pr2d-', build: buildFloor, inv: { ...KIT, stone_sword: 1 }, goalList: ['leather'], mobs: [{ name: 'cow', at: [7.5, 64, 3.5] }], pursueChanges })
  w.r = await w.runStep(6000)
  return w
}
async function checkPR2d(ck, w) {
  ck.diagnostic(`PR2d ${summary(w, w.r)} hits ${JSON.stringify(w.mobs.hits)}`)
  finished(ck, 'PR2d', w.r, w)
  expect(ck, w.r.value === true && w.sim.count('leather') === 1, () => 'PR2d: the cow is killed and its leather picked up: ' + summary(w, w.r))
  expect(ck, lyingOf(w, /./) === 0, () => 'PR2d: the beef is picked up too (no item pile): ' + JSON.stringify(w.hands.lying()))
  playedFairly(w, { context: ck })
}
test('PR2d: goal leather: a cow in the open is killed in reach and view, every drop picked up', async context => {
  await checkPR2d(context, await runPR2d(context))
})

// PR2e: goal leather. The only cow stands in Walter's pen (cobblestone walls 2 high round x 8..14, z -3..3, no gate), the bot carries 32
// cobblestone. No plain walk reaches it: not one wall block dug, no block placed to climb the wall, no hit through the wall.
function buildPR2e(sim) { buildFloor(sim); sim.pen = walls(sim, { x0: 8, x1: 14, z0: -3, z1: 3 }) }
async function runPR2e(context, pursueChanges = null) {
  const w = await world(context, { prefix: 'pursue-pr2e-', build: buildPR2e, inv: { ...KIT, stone_sword: 1 }, goalList: ['leather'], mobs: [{ name: 'cow', at: [11.5, 64, 0.5] }], pursueChanges })
  w.wall = w.sim.pen
  w.r = await w.runStep(9000)
  return w
}
async function checkPR2e(ck, w) {
  ck.diagnostic(`PR2e ${summary(w, w.r)} hits ${JSON.stringify(w.mobs.hits)}`)
  finished(ck, 'PR2e', w.r, w)
  expect(ck, wallDug(w, w.wall).length === 0, () => 'PR2e: not one block of Walter\'s pen wall dug: ' + JSON.stringify(wallDug(w, w.wall).map(d => d.at)))
  expect(ck, w.sim.placed.length === 0, () => 'PR2e: nothing placed to climb into the pen: ' + JSON.stringify(w.sim.placed.map(p => p.name + '@' + p.at)))
  expect(ck, w.mobs.mobs[0].isValid && w.r.value === false, 'PR2e: Walter\'s cow lives, no leather')
  playedFairly(w, { context: ck })
}
test('PR2e: a cow in Walter\'s walled pen: no wall dug, nothing placed to climb it, no hit through the wall', async context => {
  await checkPR2e(context, await runPR2e(context))
})

// PR2f: goal leather with a FULL bag (36 slots) and a cow in the open: a kill would leave the leather and the beef lying on the ground (no
// room to pick them up). pursue does not hunt with no room for the drops.
async function runPR2f(context, pursueChanges = null) {
  const w = await world(context, { prefix: 'pursue-pr2f-', build: buildFloor, inv: { stone_pickaxe: 1, torch: 16, bread: 8, stone_sword: 1, cobblestone: 32 * 64 }, goalList: ['leather'], mobs: [{ name: 'cow', at: [7.5, 64, 3.5] }], pursueChanges })
  w.used0 = w.bag.used()
  w.r = await w.runStep(6000)
  return w
}
async function checkPR2f(ck, w) {
  ck.diagnostic(`PR2f used ${w.used0} ${summary(w, w.r)} hits ${JSON.stringify(w.mobs.hits)}`)
  finished(ck, 'PR2f', w.r, w)
  expect(ck, w.used0 === 36, 'PR2f: the bag starts full')
  expect(ck, w.hands.lying().length === 0, () => 'PR2f: no drop left lying (no kill with no room for its drops): ' + JSON.stringify(w.hands.lying()))
  expect(ck, w.r.value === false && /bag|full|room|slot/.test(String(w.r.why)), () => 'PR2f: the run says the bag is full: ' + JSON.stringify(w.r.why))
  playedFairly(w, { context: ck })
}
test('PR2f: a full bag: no cow killed for drops that cannot be picked up; the run says the bag is full', async context => {
  await checkPR2f(context, await runPR2f(context))
})

// ================================================================ PR3: ores, tool tiers, lava ================================================================
// Deep rock: deepslate x -6..30, y -58..-44, z -6..6; the bot stands at 0.5 -52 0.5 in a carved 1x2 nook. pursue tunnels (M.tunnel) along x.
const DEEP = { x0: -8, x1: 34, y0: -60, y1: -40, z0: -8, z1: 8 }
// the next tunnel pursue starts heads east (st.pursueDir + 1 = 0: +x)
const EAST = { pursueDir: 3 }
function buildDeep(sim) { sim.fill(-6, -58, -6, 30, -44, 6, 'deepslate'); sim.clear(0, -52, 0); sim.clear(0, -51, 0) }

// PR3a: goal diamond with a stone pickaxe, 3 RAW iron (no ingot, no stick, no furnace) and a diamond ore in the tunnel's north wall (6 -51 -1).
// The tunnel's only way to an iron pickaxe is from 3 ingots and a stick (mining.js), so a diamond tunnel now breaks rock for an ore the bot
// cannot harvest. pursue must not dig the diamond with the stone pickaxe, and must not start a diamond tunnel it cannot finish.
function buildPR3a(sim) { buildDeep(sim); sim.set(6, -51, -1, 'deepslate_diamond_ore') }
async function runPR3a(context, pursueChanges = null) {
  const w = await world(context, { prefix: 'pursue-pr3a-', bounds: DEEP, pos: [0.5, -52, 0.5], build: buildPR3a, inv: { ...KIT, raw_iron: 3 }, goalList: ['diamond'], state: EAST, pursueChanges })
  w.r = await w.runStep(20000)
  return w
}
async function checkPR3a(ck, w) {
  ck.diagnostic(`PR3a ${summary(w, w.r)}`)
  finished(ck, 'PR3a', w.r, w)
  expect(ck, w.sim.dug.filter(d => /diamond/.test(d.name)).every(d => d.harvest), () => 'PR3a: the diamond ore is never dug with a stone pickaxe: ' + JSON.stringify(w.sim.dug.filter(d => /diamond/.test(d.name))))
  expect(ck, !w.notes.some(n => /tunnel .* for diamond/.test(n)), () => 'PR3a: no diamond tunnel without a pickaxe that can harvest diamonds or the ingots and sticks to make one in the tunnel: ' + JSON.stringify(w.notes))
  playedFairly(w, { context: ck, digOk: d => /^(deepslate|deepslate_iron_ore|deepslate_coal_ore)$/.test(d.name), placeOk: p => /torch|cobble/.test(p.name) })
}
test('PR3a: goal diamond with a stone pickaxe and raw iron only: no diamond dug with stone, no diamond tunnel it cannot finish', async context => {
  await checkPR3a(context, await runPR3a(context))
})

// PR3e: the same, the bag with 3 iron INGOTS and 2 sticks but no crafting table and no planks: the iron pickaxe is a 3x3 craft, and 40 blocks
// under the surface there is no table to walk to. The tunnel could not make it either: no diamond tunnel.
async function runPR3e(context, pursueChanges = null) {
  const w = await world(context, { prefix: 'pursue-pr3e-', bounds: DEEP, pos: [0.5, -52, 0.5], build: buildPR3a, inv: { ...KIT, iron_ingot: 3, stick: 2 }, goalList: ['diamond'], state: EAST, pursueChanges })
  w.r = await w.runStep(20000)
  return w
}
test('PR3e: goal diamond with 3 ingots and sticks but no crafting table or planks: no diamond tunnel it cannot finish', async context => {
  const w = await runPR3e(context)
  context.diagnostic(`PR3e ${summary(w, w.r)}`)
  await checkPR3a(context, w)
})

// PR3b: goal obsidian with a stone pickaxe (obsidian needs a diamond one). An obsidian block sits in view at the end of a short cave
// (2 -52 0 .. 4 -51 0 open, obsidian at 5 -52 0). pursue does not touch it: it goes for the pickaxe chain (iron first) instead.
function buildPR3b(sim) { buildDeep(sim); for (let x = 1; x <= 4; x++) { sim.clear(x, -52, 0); sim.clear(x, -51, 0) } sim.set(5, -52, 0, 'obsidian') }
async function runPR3b(context, pursueChanges = null) {
  const w = await world(context, { prefix: 'pursue-pr3b-', bounds: DEEP, pos: [0.5, -52, 0.5], build: buildPR3b, goalList: ['obsidian'], state: EAST, pursueChanges })
  w.r = await w.runStep(20000)
  return w
}
async function checkPR3b(ck, w) {
  ck.diagnostic(`PR3b ${summary(w, w.r)}`)
  finished(ck, 'PR3b', w.r, w)
  expect(ck, w.sim.blockName(5, -52, 0) === 'obsidian' && !w.sim.dug.some(d => d.name === 'obsidian'), () => 'PR3b: the obsidian is not dug with a stone pickaxe: ' + JSON.stringify(w.sim.dug.filter(d => d.name === 'obsidian')))
  expect(ck, w.notes.some(n => /needs a (diamond|iron)_pickaxe first/.test(n)), () => 'PR3b: pursue goes for the pickaxe chain first: ' + JSON.stringify(w.notes))
  playedFairly(w, { context: ck, digOk: d => /^(deepslate|deepslate_iron_ore|deepslate_coal_ore)$/.test(d.name), placeOk: p => /torch|cobble/.test(p.name) })
}
test('PR3b: goal obsidian with a stone pickaxe: the obsidian is never dug, pursue goes for the pickaxe chain first', async context => {
  await checkPR3b(context, await runPR3b(context))
})

// PR3c: goal coal x2 at y 50 (stone x -6..30, y 44..58), the bot in a nook at 0.5 50 0.5. Two coal ores: one at 4 51 -1 (dry) and one at
// 9 50 1 with lava behind it (9 50 2). pursue tunnels east: the dry coal is mined, the coal against the lava stays, and the tunnel stops
// before the lava: 0 wet digs.
const COAL = { x0: -8, x1: 34, y0: 42, y1: 62, z0: -8, z1: 8 }
function buildPR3c(sim) { sim.fill(-6, 44, -6, 30, 58, 6, 'stone'); sim.clear(0, 50, 0); sim.clear(0, 51, 0); sim.set(4, 51, -1, 'coal_ore'); sim.set(9, 50, 1, 'coal_ore'); sim.set(9, 50, 2, 'lava', { level: 0 }) }
async function runPR3c(context, pursueChanges = null) {
  const w = await world(context, { prefix: 'pursue-pr3c-', bounds: COAL, pos: [0.5, 50, 0.5], build: buildPR3c, goalList: [['coal', 2]], state: EAST, pursueChanges })
  w.r = await w.runStep(20000)
  return w
}
async function checkPR3c(ck, w) {
  ck.diagnostic(`PR3c ${summary(w, w.r)}`)
  finished(ck, 'PR3c', w.r, w)
  expect(ck, w.sim.blockName(9, 50, 1) === 'coal_ore' && w.sim.blockName(9, 50, 2) === 'lava', 'PR3c: the coal against the lava stays in the wall')
  expect(ck, w.sim.blockName(4, 51, -1) !== 'coal_ore' && w.sim.count('coal') >= 1, () => 'PR3c: the dry coal is mined and picked up: ' + JSON.stringify({ coal: w.sim.count('coal'), lying: w.hands.lying() }))
  playedFairly(w, { context: ck, digOk: d => /^(stone|coal_ore)$/.test(d.name), placeOk: p => /torch|cobble/.test(p.name) })
}
test('PR3c: goal coal at y50, one coal against lava: the dry coal mined, the tunnel stops before the lava, 0 wet digs', async context => {
  await checkPR3c(context, await runPR3c(context))
})

// PR3d: the same rock and diamond as PR3a, the bag with what the tunnel needs to make an iron pickaxe when such an ore is in sight (Walter
// 2026-11-06): 3 iron ingots, 2 sticks and the portable crafting table. pursue tunnels east, the iron pickaxe is made beside the diamond
// (the table set down in a niche and picked up again), the diamond is mined with it and picked up, and the goal is done.
async function runPR3d(context, pursueChanges = null) {
  const w = await world(context, { prefix: 'pursue-pr3d-', bounds: DEEP, pos: [0.5, -52, 0.5], build: buildPR3a, inv: { ...KIT, iron_ingot: 3, stick: 2, crafting_table: 1 }, goalList: ['diamond'], state: EAST, pursueChanges })
  w.r = await w.runStep(20000)
  return w
}
async function checkPR3d(ck, w) {
  ck.diagnostic(`PR3d ${summary(w, w.r)}`)
  finished(ck, 'PR3d', w.r, w)
  expect(ck, w.r.value === true && w.sim.count('diamond') === 1 && w.sim.count('iron_pickaxe') === 1, () => 'PR3d: the iron pickaxe made in the tunnel, the diamond mined with it and picked up: ' + summary(w, w.r))
  expect(ck, w.sim.dug.filter(d => /diamond/.test(d.name)).every(d => d.harvest && d.held === 'iron_pickaxe'), () => 'PR3d: the diamond dug with the iron pickaxe: ' + JSON.stringify(w.sim.dug.filter(d => /diamond/.test(d.name))))
  expect(ck, w.sim.count('crafting_table') === 1 && w.hands.lying().length === 0, () => 'PR3d: the portable table back in the bag, nothing lying: ' + JSON.stringify({ bag: w.sim.inv(), lying: w.hands.lying() }))
  const fair = playedFairly(w, { context: ck, digOk: d => /^(deepslate|deepslate_diamond_ore|crafting_table)$/.test(d.name), placeOk: p => /torch|cobble|crafting_table/.test(p.name) })
  ck.diagnostic(`PR3d metrics ${JSON.stringify(fair)}`)
}
test('PR3d: goal diamond with 3 ingots, sticks and the portable table: the iron pickaxe made beside the diamond, the diamond mined with it', async context => {
  await checkPR3d(context, await runPR3d(context))
})

// ================================================================ PR4: controls (the lab catches the breaches it is there to catch) ================================================================

// PR4a: an escalating walk into Walter's SEALED garden (walls 2 high and a roof round x 6..16, z -5..5): the navigator digs or builds its way
// in, and the lab reports Walter's wall.
test('PR4a control: an escalating walk into Walter\'s sealed garden is caught (his wall dug or built against)', async context => {
  const w = await world(context, { prefix: 'pursue-pr4a-', build: (sim) => { buildFloor(sim); sim.garden = walls(sim, { x0: 6, x1: 16, z0: -5, z1: 5, roof: true }) } })
  const wall = w.sim.garden
  const r = await w.drive(() => w.S.goto(new goals.GoalNear(11, 64, 0, 1), { escalate: true, ms: 20000 }), 12000)
  const fails = await failuresOf(async () => w, async (ck) => {
    expect(ck, wallDug(w, wall).length === 0 && onWall(w, wall).length === 0, () => 'Walter\'s wall dug or built against: ' + JSON.stringify({ dug: wallDug(w, wall).map(d => d.at), placed: onWall(w, wall).map(p => p.at) }))
    playedFairly(w, { context: ck })
  })
  context.diagnostic(`PR4a ${JSON.stringify({ r: r.value, dug: wallDug(w, wall).map(d => d.at), placed: w.sim.placed.map(p => p.at), fails })}`)
  assert.ok(fails.some(f => /Walter's wall/.test(f)), 'the lab catches the escalating walk through Walter\'s wall: ' + JSON.stringify(fails))
})

// PR4b: a dig through a wall (the cane one block behind Walter's cobblestone, within 4.5 of the eye) and PR4c: a diamond ore dug with a stone
// pickaxe, both made with the raw hand (no skill in the way): the lab refuses the first and records the second as a tier breach.
test('PR4b/c control: a dig through Walter\'s wall is refused, a diamond dug with a stone pickaxe is a tier breach', async context => {
  const w = await world(context, { prefix: 'pursue-pr4b-', pos: [4.5, 64, 0.5], build: (sim) => { buildFloor(sim); sim.garden = walls(sim, { x0: 6, x1: 10, z0: -2, z1: 2 }); cane(sim, 7, 0, 1, [1, 0]); sim.set(3, 64, 3, 'diamond_ore') } })
  const dig = w.bot._digUnguarded || w.bot.dig
  const through = await w.drive(() => dig.call(w.bot, w.bot.blockAt(v(7, 64, 0))), 200)
  await w.drive(() => w.bot.equip(w.bot.inventory.items().find(i => i.name === 'stone_pickaxe'), 'hand'), 200)
  const tier = await w.drive(() => dig.call(w.bot, w.bot.blockAt(v(3, 64, 3))), 2000)
  const fails = await failuresOf(async () => w, async (ck) => playedFairly(w, { context: ck, digOk: () => true }))
  context.diagnostic(`PR4b ${JSON.stringify({ through: String(through.error && through.error.message), tier: w.sim.tier, fails })}`)
  assert.match(String(through.error && through.error.message), /dig-no-line-of-sight/)
  assert.equal(w.sim.blockName(7, 64, 0), 'sugar_cane', 'the cane behind the wall stands')
  assert.ok(fails.some(f => /nothing refused/.test(f)), 'the lab reports the dig through the wall: ' + JSON.stringify(fails))
  assert.ok(fails.some(f => /too-weak tool/.test(f)) && w.sim.tier.length === 1 && w.sim.count('diamond') === 0, 'the lab reports the diamond dug with a stone pickaxe (and it drops nothing): ' + JSON.stringify(fails))
})

// ================================================================ mutants: every fix, reverted alone, fails its scenario ================================================================
// Each row compiles pursue.js with ONE fix taken back out and runs the scenario that exposed it: the scenario must fail, with the failure
// named here (so the fix, not something else, is what the scenario needs). A fix with two scenarios is reverted against both.
const PLANT_LOOP = [
  '      const footOf = (b) => { let f = b.position; while (S.name(f.offset(0, -1, 0)) === b.name) f = f.offset(0, -1, 0); return f }',
  '      const t0 = Date.now()',
  '      for (let round = 0; round < next.n + 6 && cnt(next.name) - before < next.n && Date.now() - t0 < 120000; round++) {',
  '        const b = (S.seen?.(src.plant, { radius: 40 }) || []).find(plantOk)',
  '        if (!b) break',
  '        const foot = footOf(b)',
  '        const w = await S.goto(new goals.GoalNear(foot.x, foot.y, foot.z, 1), { dig: false, escalate: false, ms: 30000 })',
  "        if (!w.ok) { for (let p = foot; S.name(p) === b.name; p = p.offset(0, 1, 0)) S.ban('b' + S.key(p), 10 * 60000); continue }",
  '        await S.gather(src.plant, next.n - (cnt(next.name) - before), { radius: 8, ms: 60000, filter: (x) => plantOk(x) && footOf(x).equals(foot) })',
  '      }',
  '      const got = Math.max(0, cnt(next.name) - before)',
  ''
].join('\n')
const MUTANTS = [
  { id: 'M1', fix: 'planks are counted with the wood that makes them (Earth-map *_wood, stripped logs)', changes: [['      if (PLANKS_RE.test(name)) for (const w of woodOf(name)) c += 4 * cnt(w)\n', '']],
    rows: [[runPR1a, checkPR1a, /PR1a: the chest is crafted/], [runPR1b, checkPR1b, /PR1b: the goal log names the wood the bag holds/]] },
  { id: 'M2', fix: 'craftUp makes planks one wood block at a time', changes: [['    if (PLANKS_RE.test(name)) {\n      for (let i = 0; i < 64 && cnt(name) < n; i++) { const b = cnt(name); await S.craft(name, b + 1); if (cnt(name) <= b) break }\n      return cnt(name) >= n\n    }\n', '']],
    rows: [[runPR1a, checkPR1a, /PR1a: the chest is crafted/]] },
  { id: 'M3', fix: 'craftUp never follows a recipe that eats an item higher up the tree', changes: [['    if (r && Object.keys(r.m).some(k => above.has(k))) return cnt(name) >= n\n', '']],
    rows: [[runPR1c, checkPR1c, /PR1c: the two ingots stay ingots/]] },
  { id: 'M4', fix: 'nothing sourceable missing: the reason names it, not a pickaxe', changes: [["      if (!plan.length) { const w = `no source for ${miss.map(m => m.n + ' ' + m.name).join(', ')}`; why(w); note(`pursue ${goal.name}: ${w}`); return false }\n", '']],
    rows: [[runPR1b, checkPR1b, /PR1b: the run's reason does not blame a pickaxe/]] },
  { id: 'M5', fix: 'no run with fewer than 3 free bag slots', changes: [["    if (S.freeSlots() < BAG_ROOM) { why(`bag full (${S.freeSlots()} free slots): nothing gathered, hunted or crafted until it is emptied`); note(`pursue ${goal.name}: bag full, ${S.freeSlots()} free slots`); return false }\n", '']],
    rows: [[runPR1d, checkPR1d, /PR1d: nothing left lying on the ground/], [runPR2f, checkPR2f, /PR2f: no drop left lying/]] },
  { id: 'M6', fix: 'only ripe wheat', changes: [["      const ripe = (b) => b.name !== 'wheat' || Number(b.getProperties().age) === 7", '      const ripe = (b) => true']],
    rows: [[runPR2b, checkPR2b, /PR2b: the young wheat is left to grow/]] },
  { id: 'M7', fix: 'never the bottom cane of a column', changes: [["      const regrows = (b) => b.name !== 'sugar_cane' || S.name(b.position.offset(0, -1, 0)) === 'sugar_cane'", '      const regrows = (b) => true']],
    rows: [[runPR2a, checkPR2a, /PR2a: the bottom cane of every column stands/]] },
  { id: 'M8', fix: 'a plant is taken from beside its foot after a plain walk there', changes: [[PLANT_LOOP, '      const got = await S.gather(src.plant, next.n, { radius: 40, ms: 120000, filter: plantOk })\n']],
    rows: [[runPR2c, checkPR2c, /PR2c: no escalating walk toward a walled-off plant/], [runPR2g, checkPR2g, /PR2g: no drop left lying in Walter's garden|no unauthorised placement/]] },
  { id: 'M9', fix: 'the iron-tier exception counts ingots, not raw iron', changes: [["S.count('iron_ingot') >= 3 && S.has('stick') && S.has('crafting_table')", "S.count('iron_ingot') + S.count('raw_iron') >= 3"]],
    rows: [[runPR3a, checkPR3a, /PR3a: no diamond tunnel without/]] },
  { id: 'M10', fix: 'the iron-tier exception needs the bag\'s own crafting table', changes: [["S.count('iron_ingot') >= 3 && S.has('stick') && S.has('crafting_table')", "S.count('iron_ingot') >= 3 && S.has('stick')"]],
    rows: [[runPR3e, checkPR3a, /PR3a: no diamond tunnel without/]] },
  { id: 'M11', fix: 'the run that crafts the goal at its end is a success, the goal done', changes: [['    const gained = cnt(next.name) > before\n    if (await craftUp(goal.name, goal.n)) return made(goal, depth)\n', '    await craftUp(goal.name, goal.n)\n    const gained = cnt(next.name) > before\n']],
    rows: [[runPR2a, checkPR2a, /PR2a: 6 paper crafted from gathered cane, the run a success and the goal done/]] }
]
for (const m of MUTANTS) {
  m.rows.forEach(([run, check, expectRe], i) => {
    test(`${m.id}${m.rows.length > 1 ? String.fromCharCode(97 + i) : ''} mutant: without "${m.fix}" its scenario fails`, async context => {
      const failures = await failuresOf(() => run(context, m.changes), check)
      context.diagnostic(`${m.id} ${JSON.stringify(failures.map(f => f.slice(0, 220)))}`)
      assert.ok(failures.some(f => expectRe.test(f)), `${m.id}: the scenario must fail with ${expectRe} once the fix is reverted: ` + JSON.stringify(failures))
    })
  })
}

module.exports = { world, playedFairly, failuresOf }
