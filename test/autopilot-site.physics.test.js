'use strict'
// brain/autopilot/site.js (Smeo444's fixed-site routine: the birch tree farm behind a fence and a gate; in through the gate, fell every tree,
// a one-block pillar in the stump cell for the tops and the pillar taken back down, leaves punched by hand, drops picked up, every stump
// replanted, the logs into the farm chests, a new chest beside them when they are full, out through the gate) on REAL mineflayer-pathfinder +
// prismarine-physics (tools/ladderlab/world over test/nav.helpers): offline, virtual time, no server. site.run() runs on the REAL autopilot
// body skills (brain/autopilot/skills.js: S.goto, S.digBlock, S.placeAgainst, S.pickup, S.firstHit), the REAL brain/motor pillar step
// (motor.jumpPlaceUnder), the real Navigator at its PRODUCTION default `escalate: true` and the real brain/los.js.
//
// Model rules (what the lab enforces; a breach is refused and recorded):
//   - dig: the eye (feet + 1.62) within 4.5 of the block (eye to the nearest point of its cube) and a clear ray from the eye to its centre or
//     one of its six face points that first hits this block. Dig time is prismarine-block's vanilla digTime for the item in hand, 5x slower
//     while airborne. Drops are ITEM ENTITIES (vanilla popResource, birch leaves by hand: a sapling 1 in 20, sticks 1 in 50): picked up after
//     10 ticks when the player's box grown by 1 sideways and 0.5 up/down touches them; they fall until they rest on a block with a collision box.
//     Cobblestone broken without a pickaxe drops nothing (vanilla harvest rule).
//   - place: the clicked block solid, not liquid, not interactable unless sneaking; the target cell empty air; the clicked face within 4.5 of
//     the eye, turned to the eye (dot > 0.05) and in view (a clear ray to its centre); a block WITH a collision box never into the player's
//     0.6 x 1.8 x 0.6 box (vanilla: a sapling has none and may go into the feet cell, a pillar block or a chest may not).
//   - chests: an open is refused (and HANGS, as an out-of-reach open does on a server: the window never comes) beyond 4.5 from the eye to the
//     block's centre or without a clear ray to it; a chest under a full opaque block does not open (vanilla ChestBlock.isChestBlockedAt).
//     Every window opened is closed again.
//   - the gate: a click on it beyond 4.5 or without a clear ray is ignored by the server (recorded as a refusal).
//   - the fence, the gate, the torches on the posts, the chests and Walter's cobblestone are never dug (sim.dug against digOk); nothing is
//     placed but the pillar block in a tree cell, saplings on tree spots and a new chest on a free floor cell away from the gate lane.
//   - fairness: every physics tick on the ground moves under 0.35 blocks, an airborne one under 0.52 as in vanilla; the only other larger
//     steps are the pathfinder's recentring on an idle tick (playedFairly: no teleport, no flight).
// NOT modelled (unproven on a live server): mobs, hunger, fall damage, leaf decay (leaves out of reach stay; vanilla would decay them),
// sapling growth, item merging and despawn, tool wear, crafting recipes (bot.recipesFor answers nothing: S.craft fails, so a new axe or a
// new chest is not crafted here; ST3 hands the bot a chest), double chests (a chest set next to a chest stays single), real window latency.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const Module = require('node:module')
const { rig, Vec3, mcData } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSafehand = require('../brain/safehand')
const losLib = require('../brain/los')
const { goals } = require('mineflayer-pathfinder')

const REACH = 4.5
const CHEST_SLOTS = 27
const key = (p) => `${p.x},${p.y},${p.z}`
const cellKey = (a) => a.join(',')
const v = (x, y, z) => new Vec3(x, y, z)
const SITE = '../brain/autopilot/site'
const SITE_FILE = '../brain/autopilot/site.js'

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

// every dig and place allowed by `digOk` / `placeOk`, nothing refused (hands, chests, the gate), every window closed; every tick a physics
// step (no teleport, no flight)
function playedFairly(w, { digOk = () => false, placeOk = () => false, context = null } = {}) {
  const { sim, walks, steps, chests, gates } = w
  const refusals = [...sim.refused, ...chests.refusals, ...chests.lidBlocked.map(l => ({ why: 'chest-lid-blocked', ...l })), ...gates.refusals]
  expect(context, refusals.length === 0, () => 'nothing refused (reach, line of sight, a face turned away, the player in the way, a lid, the gate out of reach): ' + JSON.stringify(refusals))
  expect(context, sim.dug.filter(dig => !digOk(dig)).length === 0, () => 'no unauthorised dig (the fence, the gate, a torch, a chest, Walter\'s cobblestone): ' + JSON.stringify(sim.dug.filter(dig => !digOk(dig)).map(d => d.name + '@' + d.at + ' from ' + d.from)))
  expect(context, sim.placed.filter(place => !placeOk(place)).length === 0, () => 'no unauthorised placement: ' + JSON.stringify(sim.placed.filter(place => !placeOk(place)).map(p => p.name + '@' + p.at)))
  expect(context, chests.opens.length === chests.closes, () => 'every chest window opened was closed again: ' + JSON.stringify({ opens: chests.opens.length, closes: chests.closes }))
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  const biggest = Math.max(0, ...physics.map(step => step.distance))
  assert.ok(physics.every(step => step.distance < (step.airborne ? 0.52 : 0.35)), 'no teleport: ' + JSON.stringify(physics.filter(step => step.distance >= (step.airborne ? 0.52 : 0.35))))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  const rounds = Object.values((w.nav.reach.stats && w.nav.reach.stats.byLevel) || {}).reduce((a, b) => a + b, 0)
  assert.ok(snaps.length <= walks.length + rounds, JSON.stringify({ snaps: snaps.length, walks: walks.length, rounds }))
  assert.ok(steps.every(step => step.dy < 0.65), 'no flight: never more than a jump up in one tick')
  return { ticks: steps.length, walked: +walkedOf(steps).toFixed(1), maxPhysicsStep: +biggest.toFixed(3), snaps: snaps.length, walks: walks.length, escalated: walks.filter(x => x.escalate !== false).length, escalations: w.nav.reach.stats.escalations || 0, digs: sim.dug.length, places: sim.placed.length, refused: refusals.length }
}

// ---------------------------------------------------------------- hands: digging with real dig times, item entities, placing ----------------------------------------------------------------

const fullCube = (b) => !!b && b.shapes && b.shapes.length === 1 && b.shapes[0].join() === '0,0,0,1,1,1'
const FACE_POINTS = [[0, 0, 0], [0.45, 0, 0], [-0.45, 0, 0], [0, 0.45, 0], [0, -0.45, 0], [0, 0, 0.45], [0, 0, -0.45]]
// what a block drops (vanilla loot tables, without fortune or shears): a list of [item, count]
function dropsOf(name, random) {
  if (/_log$|_planks$|^cobblestone$|^dirt$|^chest$|^crafting_table$|_fence$|_fence_gate$/.test(name)) return [[name, 1]]
  if (/^(stone)$/.test(name)) return [['cobblestone', 1]]
  if (name === 'grass_block') return [['dirt', 1]]
  if (/^(torch|wall_torch)$/.test(name)) return [['torch', 1]]
  if (/_sapling$/.test(name)) return [[name, 1]]
  if (name === 'birch_leaves') { const out = []; if (random() < 0.05) out.push(['birch_sapling', 1]); if (random() < 0.02) out.push(['stick', 1 + Math.floor(random() * 2)]); return out }
  return []
}
const LIQUID = /^(water|lava)$/
const INTERACTABLE = /(^|_)(chest|furnace|crafting_table|barrel|door|trapdoor|fence_gate|smoker|anvil|bed|lever|button)$/

function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } }

function installHands(sim, bot, bag, seed = 12) {
  const random = rng(seed)
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const hitDistance = (block) => {
    const e = eye(), p = block.position
    const d = (value, lo) => Math.max(lo - value, 0, value - (lo + 1))
    return Math.hypot(d(e.x, p.x), d(e.y, p.y), d(e.z, p.z))
  }
  const seen = (block) => FACE_POINTS.some(([dx, dy, dz]) => {
    const from = eye(), point = block.position.offset(0.5 + dx, 0.5 + dy, 0.5 + dz), offset = point.minus(from), length = offset.norm()
    if (length < 1e-6) return true
    const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.01)
    return !!hit && key(hit.position) === key(block.position)
  })
  let nextId = 1000
  const pickups = [], spawned = []
  const spawn = (name, count, at) => {
    const entity = { id: ++nextId, name: 'item', displayName: 'Item', type: 'object', position: at.clone(), height: 0.25, age: 0, itemName: name, count, getDroppedItem: () => ({ name, count }) }
    bot.entities[entity.id] = entity
    spawned.push({ name, count, tick: sim.ticks, at: at.floored().toArray() })
    return entity
  }
  bot.on('physicsTick', () => {
    const p = bot.entity.position
    for (const entity of Object.values(bot.entities)) {
      if (entity.name !== 'item') continue
      const e = entity.position, ny = e.y - 0.4, under = bot.blockAt(new Vec3(e.x, Math.floor(ny), e.z))
      if (under && under.boundingBox !== 'empty') e.y = Math.max(ny, Math.floor(ny) + (under.shapes.length ? Math.max(...under.shapes.map(s => s[4])) : 1))
      else e.y = ny
      if (++entity.age < 10) continue
      if (Math.abs(e.x - p.x) <= 1.3 + 0.125 && Math.abs(e.z - p.z) <= 1.3 + 0.125 && e.y + 0.25 >= p.y - 0.5 && e.y <= p.y + 2.3 && bag.room(entity.itemName)) {
        sim.give(entity.itemName, entity.count)
        delete bot.entities[entity.id]
        bot.emit('playerCollect', bot.entity, entity)
        pickups.push({ name: entity.itemName, count: entity.count, tick: sim.ticks })
      }
    }
  })
  const lying = () => Object.values(bot.entities).filter(entity => entity.name === 'item').map(entity => ({ name: entity.itemName, count: entity.count, at: entity.position.floored().toArray() }))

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
    sim.clear(...at)
    sim.dug.push({ tick: sim.ticks, name, at, held: hand ? hand.name : null, onGround, ticks, from: bot.entity.position.floored().toArray() })
    const harvest = block.harvestTools ? !!(hand && block.harvestTools[hand.type]) : true
    if (harvest) for (const [item, count] of dropsOf(name, random)) spawn(item, count, block.position.offset(0.25 + random() * 0.5, 0.25, 0.25 + random() * 0.5))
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
    const def = mcData.blocksByName[name]
    if (!def) refuse('not-a-block:' + name, at)
    if (/_sapling$/.test(name) && !/^(grass_block|dirt|podzol|coarse_dirt|rooted_dirt|moss_block|mud)$/.test(clicked.name)) refuse('sapling-needs-soil', { at, on: clicked.name })
    // vanilla BlockItem.canPlace: a block with a collision box never into an entity's box (a sapling has none)
    if (def.boundingBox === 'block' && inBody(t)) refuse('player-in-the-way', { at, feet: bot.entity.position.toArray().map(n => +n.toFixed(2)) })
    sim.set(...at, name, name === 'chest' ? { facing: 'north', type: 'single', waterlogged: false } : /_sapling$/.test(name) ? { stage: 0 } : {})
    sim.take(held.name, 1)
    sim.placed.push({ tick: sim.ticks, name, at, ref: ref.position.toArray(), face: face.toArray(), from: bot.entity.position.toArray().map(n => +n.toFixed(2)) })
    bot.emit('blockUpdate', cur, bot.blockAt(t))
  }
  bot._placeBlockWithOptions = (ref, face) => bot.placeBlock(ref, face)
  return { eye, hitDistance, seen, spawn, spawned, pickups, lying, inBody, faceSeen }
}

// ---------------------------------------------------------------- chests and the gate: reach, sight, the lid; a refused open hangs ----------------------------------------------------------------

// is `block` in reach (eye to the centre of its shape) and in view (a clear ray to its shape's centre or one of six points on it)
function sightOf(bot) {
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const centre = (block) => { const b = bot.blockAt(block.position), sh = (b && b.shapes && b.shapes[0]) || [0, 0, 0, 1, 1, 1]; return block.position.offset((sh[0] + sh[3]) / 2, (sh[1] + sh[4]) / 2, (sh[2] + sh[5]) / 2) }
  const distance = (block) => eye().distanceTo(centre(block))
  const seen = (block) => {
    const b = bot.blockAt(block.position), sh = (b && b.shapes && b.shapes[0]) || [0, 0, 0, 1, 1, 1]
    const mid = [(sh[0] + sh[3]) / 2, (sh[1] + sh[4]) / 2, (sh[2] + sh[5]) / 2], half = [(sh[3] - sh[0]) / 2, (sh[4] - sh[1]) / 2, (sh[5] - sh[2]) / 2]
    const points = [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].map(([x, y, z]) => block.position.offset(mid[0] + x * half[0] * 0.8, mid[1] + y * half[1] * 0.8, mid[2] + z * half[2] * 0.8))
    const from = eye()
    return points.some(p => { const offset = p.minus(from), length = offset.norm(); const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.01); return !!hit && key(hit.position) === key(block.position) })
  }
  return { eye, distance, seen }
}
const nextTick = (bot) => new Promise(resolve => bot.once('physicsTick', resolve))

function installChests(sim, bot) {
  const { distance, seen } = sightOf(bot)
  const slotsByChest = new Map()
  const stackSize = (name) => mcData.itemsByName[name].stackSize
  const slotsOf = (position) => { const k = cellKey(position); if (!slotsByChest.has(k)) slotsByChest.set(k, Array(CHEST_SLOTS).fill(null)); return slotsByChest.get(k) }
  const put = (position, items) => { const slots = slotsOf(position); let i = 0; for (const [name, count] of Object.entries(items)) { let left = count; while (left > 0) { const n = Math.min(left, stackSize(name)); slots[i++] = { name, count: n }; left -= n } } }
  const opens = [], refusals = [], lidBlocked = []
  const model = { opens, refusals, lidBlocked, closes: 0 }
  bot.openContainer = async (block) => {
    const at = key(block.position), d = distance(block)
    if (!/chest|barrel/.test(sim.blockName(block.position.x, block.position.y, block.position.z))) return Promise.reject(new Error('no container at ' + at))
    if (d > REACH || !seen(block)) {
      refusals.push({ why: 'container-out-of-reach-or-view', chest: at, distance: +d.toFixed(2), seen: seen(block), tick: sim.ticks, from: bot.entity.position.toArray().map(n => +n.toFixed(2)) })
      return new Promise(() => {})
    }
    const above = bot.blockAt(block.position.offset(0, 1, 0))
    if (/chest/.test(block.name) && fullCube(above) && !above.transparent) { lidBlocked.push({ chest: at, above: above.name, tick: sim.ticks }); return new Promise(() => {}) }
    await nextTick(bot)
    opens.push({ chest: at, distance: +d.toFixed(2), tick: sim.ticks })
    const slots = slotsOf(block.position.toArray())
    const stillInReach = () => distance(block) <= REACH
    let closed = false
    return {
      inventoryStart: CHEST_SLOTS,
      containerItems: () => slots.filter(Boolean).map(stack => ({ ...stack, type: mcData.itemsByName[stack.name].id })),
      async withdraw(type, metadata, count) {
        await nextTick(bot)
        if (closed || !stillInReach()) throw new Error('window closed: out of reach')
        const name = mcData.items[type].name
        let left = count
        for (let index = 0; index < slots.length && left > 0; index++) {
          const stack = slots[index]
          if (!stack || stack.name !== name) continue
          const moved = Math.min(left, stack.count)
          stack.count -= moved; left -= moved
          if (!stack.count) slots[index] = null
        }
        if (left === count) throw new Error('nothing to withdraw')
        sim.give(name, count - left)
      },
      async deposit(type, metadata, count) {
        await nextTick(bot)
        if (closed || !stillInReach()) throw new Error('window closed: out of reach')
        const name = mcData.items[type].name, carried = bot.inventory.items().find(item => item.name === name), max = stackSize(name)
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
        if (left === wanted) throw new Error('destination full')
        sim.take(name, wanted - left)
      },
      close() { if (!closed) { closed = true; model.closes++ } }
    }
  }
  const contentsOf = (position) => { const out = {}; for (const stack of slotsOf(position)) if (stack) out[stack.name] = (out[stack.name] || 0) + stack.count; return out }
  return Object.assign(model, { contentsOf, put })
}

// the gate: the sim's server toggles it (nav.helpers activateBlock); a click out of reach or without a clear ray is ignored and recorded.
// An OPEN gate has no collision box but still its outline (vanilla: it can be clicked shut), so "in view" is: the ray from the eye to the
// cell's centre meets no other block with a collision box first.
function installGates(sim, bot) {
  const { eye } = sightOf(bot)
  const distance = (block) => eye().distanceTo(block.position.offset(0.5, 0.5, 0.5))
  const seen = (block) => {
    const from = eye(), offset = block.position.offset(0.5, 0.5, 0.5).minus(from), length = offset.norm()
    const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.01)
    return !hit || key(hit.position) === key(block.position)
  }
  const refusals = [], clicks = []
  const toggle = bot.activateBlock
  bot.activateBlock = async (block) => {
    const at = key(block.position), d = distance(block)
    if (d > REACH || !seen(block)) { refusals.push({ why: 'gate-out-of-reach-or-view', gate: at, distance: +d.toFixed(2), tick: sim.ticks, from: bot.entity.position.toArray().map(n => +n.toFixed(2)), props: block.getProperties() }); await nextTick(bot); return }
    clicks.push({ gate: at, tick: sim.ticks })
    return toggle(block)
  }
  return { refusals, clicks }
}

// ---------------------------------------------------------------- the bag: a fresh item object on every change ----------------------------------------------------------------
function ownInventory(sim, bot) {
  const make = (name, count) => ({ name, count, type: (mcData.itemsByName[name] || {}).id, stackSize: (mcData.itemsByName[name] || {}).stackSize || 64 })
  const items = bot.inventory.items().map(i => make(i.name, i.count))
  sim.count = (name) => (items.find(i => i.name === name) || { count: 0 }).count
  const setCount = (name, count) => {
    const i = items.findIndex(x => x.name === name), next = count > 0 ? make(name, count) : null
    if (i >= 0) { if (next) items[i] = next; else items.splice(i, 1) } else if (next) items.push(next)
    if (bot.heldItem && bot.heldItem.name === name) { bot.heldItem = next; bot.emit('heldItemChanged', next) }
    return next
  }
  sim.give = (name, count = 1) => setCount(name, sim.count(name) + count)
  sim.take = (name, count = 1) => { assert.ok(sim.count(name) >= count, 'took more ' + name + ' than the bag holds'); return setCount(name, sim.count(name) - count) }
  sim.inv = () => Object.fromEntries(items.map(i => [i.name, i.count]))
  bot.inventory.items = () => items.slice()
  bot.equip = async (item) => { const name = typeof item === 'string' ? item : item && item.name; bot.heldItem = items.find(i => i.name === name) || null; bot.emit('heldItemChanged', bot.heldItem) }
}

// ================================================================ the birch farm ================================================================
// A grass floor (y 63, standing level 64). The farm (inside the fence) is x 0..8, z 0..8; the fence ring runs at x -1 / 9 and z -1 / 9 (y 64)
// with torches on its corner posts and on the two posts beside the gate; the gate is 4 64 -1 (closed). The farm chests stand outside, south
// of the gate: 2 64 -4 (and 6 64 -4 when a scenario says so). The bot starts outside at 4.5 64 -7.5.
// Trees: a short one at 2 _ 3 (logs 64..68, all in reach from the ground) and a tall one at 6 _ 6 (logs 64..70: the top log is out of reach
// from the ground and needs the one-block pillar in the stump cell).
const BOX = { x0: 0, x1: 8, y0: 64, y1: 74, z0: 0, z1: 8 }
const GATE = [4, 64, -1]
const CHEST_A = [2, 64, -4], CHEST_B = [6, 64, -4]
const START = [4.5, 64, -7.5]
const TREES = [{ x: 2, z: 3, top: 68 }, { x: 6, z: 6, top: 70 }]
const BOUNDS = { x0: -16, x1: 24, y0: 56, y1: 84, z0: -18, z1: 20 }

function fenceRing(sim) {
  const posts = new Set()
  for (let x = BOX.x0 - 1; x <= BOX.x1 + 1; x++) for (const z of [BOX.z0 - 1, BOX.z1 + 1]) posts.add(cellKey([x, 64, z]))
  for (let z = BOX.z0 - 1; z <= BOX.z1 + 1; z++) for (const x of [BOX.x0 - 1, BOX.x1 + 1]) posts.add(cellKey([x, 64, z]))
  posts.delete(cellKey(GATE))
  const joins = (x, z) => posts.has(cellKey([x, 64, z])) || cellKey([x, 64, z]) === cellKey(GATE)
  for (const k of posts) {
    const [x, y, z] = k.split(',').map(Number)
    sim.set(x, y, z, 'birch_fence', { north: joins(x, z - 1), south: joins(x, z + 1), east: joins(x + 1, z), west: joins(x - 1, z), waterlogged: false })
  }
  sim.set(...GATE, 'birch_fence_gate', { facing: 'south', open: false, in_wall: false, powered: false })
  const torches = [[BOX.x0 - 1, BOX.z0 - 1], [BOX.x1 + 1, BOX.z0 - 1], [BOX.x0 - 1, BOX.z1 + 1], [BOX.x1 + 1, BOX.z1 + 1], [GATE[0] - 1, GATE[2]], [GATE[0] + 1, GATE[2]]].map(([x, z]) => [x, 65, z])
  for (const t of torches) sim.set(...t, 'torch', {})
  return { posts, torches: new Set(torches.map(cellKey)) }
}
function birch(sim, { x, z, top }) {
  for (let y = 64; y <= top; y++) sim.set(x, y, z, 'birch_log', { axis: 'y' })
  const leaf = (lx, ly, lz) => { if (lx < BOX.x0 || lx > BOX.x1 || lz < BOX.z0 || lz > BOX.z1) return; if (sim.blockName(lx, ly, lz) !== 'air') return; sim.set(lx, ly, lz, 'birch_leaves', { distance: 1, persistent: false, waterlogged: false }) }
  for (const y of [top - 2, top - 1]) for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) if (!(Math.abs(dx) === 2 && Math.abs(dz) === 2)) leaf(x + dx, y, z + dz)
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) leaf(x + dx, top, z + dz)
  for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) leaf(x + dx, top + 1, z + dz)
}
function buildFarm(sim, { trees = TREES, chests = [CHEST_A], extra = null } = {}) {
  sim.fill(-14, 63, -16, 22, 63, 18, 'grass_block', { snowy: false })
  sim.fill(-14, 62, -16, 22, 62, 18, 'stone')
  sim.farm = fenceRing(sim)
  for (const t of trees) birch(sim, t)
  for (const c of chests) sim.set(...c, 'chest', { facing: 'south', type: 'single', waterlogged: false })
  sim.walter = new Set()
  if (extra) extra(sim)
}
const SITE_CFG = (over = {}) => ({ name: 'Birch Farm', box: BOX, gate: GATE, chests: [CHEST_A], log: 'birch_log', leaves: 'birch_leaves', sapling: 'birch_sapling', pillar: 'cobblestone', spots: [], ...over })
const inBox = (p, b) => p[0] >= b.x0 && p[0] <= b.x1 && p[1] >= b.y0 && p[1] <= b.y1 && p[2] >= b.z0 && p[2] <= b.z1

// ---------------------------------------------------------------- one bot by the farm, site.js loaded on it ----------------------------------------------------------------

const KIT = { stone_axe: 1, bread: 8 }

async function world(context, { pos = START, inv = KIT, build, prefix, cap = 36, site = SITE_CFG(), chests = {}, siteChanges = null, seed = +process.env.LAB_SEED || 12 }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const stateDir = path.join(dir, 'brain', 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const registry = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  fs.writeFileSync(path.join(stateDir, 'site.json'), JSON.stringify(site))
  const lab = await rig({ make: makeLab, pos, bounds: BOUNDS, inv }, sim => build(sim), { config: { escalate: true } })
  const { sim, bot, nav } = lab
  ownInventory(sim, bot)
  assert.equal(nav.cfg.escalate, true, 'the production default: a go-to the plain planner cannot solve escalates unless told not to')
  virtualTime(context, sim, bot)
  bot.spawnPoint = v(0, 64, 0)
  bot.time.timeOfDay = 1000
  bot.isRaining = false; bot.thunderState = 0
  const bag = {
    cap,
    used: () => bot.inventory.items().reduce((n, item) => n + Math.ceil(item.count / ((mcData.itemsByName[item.name] || {}).stackSize || 64)), 0),
    room: (name) => { const size = (mcData.itemsByName[name] || {}).stackSize || 64, it = bot.inventory.items().find(i => i.name === name); return bag.used() < bag.cap || (!!it && it.count % size !== 0) }
  }
  bot.inventory.emptySlotCount = () => Math.max(0, bag.cap - bag.used())
  bot.clickWindow = async () => {}
  bot.findBlock = (o) => { const p = bot.findBlocks({ ...o, count: 1 })[0]; return p ? bot.blockAt(p) : null }
  bot.recipesFor = () => []
  bot.recipesAll = () => []
  bot.closeWindow = () => {}
  bot.consume = async () => {}
  bot.unequip = async () => { bot.heldItem = null; bot.emit('heldItemChanged', null) }
  bot.quickBarSlot = 0
  const hands = installHands(sim, bot, bag, seed)
  const chestModel = installChests(sim, bot)
  for (const [k, items] of Object.entries(chests)) chestModel.put(k.split(',').map(Number), items)
  const gates = installGates(sim, bot)
  const walks = [], logs = [], notes = []
  const navGoto = nav.goto.bind(nav)
  nav.goto = async (goal, opts = {}) => {
    const startTick = sim.ticks, res = await navGoto(goal, opts)
    walks.push({ label: opts.label, ok: res.ok, err: res.err, escalate: opts.escalate, startAtDig: opts.startAtDig, ticks: sim.ticks - startTick, at: sim.cell().toArray(), kind: goal && goal.constructor && goal.constructor.name, goal: goal && goal.pos ? goal.pos.toArray() : (goal && goal.x != null ? [goal.x, goal.y, goal.z] : null) })
    return res
  }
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
  const M = {}
  const G = { ap: {}, state: {}, steps: [], step: async () => {}, note: (m) => notes.push(`${sim.ticks} ${m}`), save: () => {} }
  // the production module (or a copy compiled with `siteChanges`, for the mutants)
  delete require.cache[require.resolve(SITE)]
  const makeSite = siteChanges ? loadMutated(SITE, { [SITE_FILE]: siteChanges }) : require(SITE)
  delete require.cache[require.resolve(SITE)]
  const siteStep = makeSite(G, S, M, api, log)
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
  const siteJson = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'site.json'), 'utf8'))
  return { ...lab, dir, api, S, M, G, site: siteStep, walks, logs, notes, steps, hands, chests: chestModel, gates, bag, drive, siteJson, run: (maxTicks = 40000) => drive(() => siteStep.run(), maxTicks) }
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
async function failuresOf(run, check) {
  const ck = { soft: [], diagnostic() {} }
  try { await check(ck, await run()) } catch (e) { ck.soft.push('threw: ' + String(e && e.message).split('\n')[0].slice(0, 300) + (e && e.actual !== undefined ? ' ' + JSON.stringify(e.actual).slice(0, 300) : '')) }
  return ck.soft
}
function finished(ck, label, r, w) {
  expect(ck, r.done, () => `${label}: the run finished (no hang on a refused open): ` + JSON.stringify({ ticks: r.ticks, at: w.sim.cell().toArray(), phase: w.G.sitePhase, walks: w.walks.slice(-4), refusals: [...w.chests.refusals, ...w.chests.lidBlocked, ...w.gates.refusals], logs: w.logs.slice(-8), notes: w.notes.slice(-4) }))
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
}

// what the site job may dig and place
const isFarmDig = (w) => (d) => (/^birch_(log|leaves)$/.test(d.name) && inBox(d.at, { ...BOX, x0: BOX.x0, y1: BOX.y1 + 6 })) ||
  (/^(cobblestone|birch_planks)$/.test(d.name) && w.sim.placed.some(p => cellKey(p.at) === cellKey(d.at) && p.tick < d.tick))   // its own pillar block
const laneCell = (at) => at[0] === GATE[0] && at[2] <= GATE[2] && at[2] >= GATE[2] - 3      // the walkway in front of the gate
const isFarmPlace = (w) => (p) => (/^(cobblestone|birch_planks)$/.test(p.name) && inBox(p.at, BOX)) ||
  (p.name === 'birch_sapling' && inBox(p.at, BOX) && p.at[1] === BOX.y0) ||
  (p.name === 'chest' && !inBox(p.at, BOX) && !laneCell(p.at) && !w.sim.farm.posts.has(cellKey(p.at)) && cellKey(p.at) !== cellKey(GATE))
const blocksOf = (w, re, box) => { const out = []; for (let x = box.x0; x <= box.x1; x++) for (let y = box.y0; y <= box.y1; y++) for (let z = box.z0; z <= box.z1; z++) if (re.test(w.sim.blockName(x, y, z))) out.push([x, y, z]); return out }
const fenceStands = (w) => [...w.sim.farm.posts].filter(k => !/fence$/.test(w.sim.blockName(...k.split(',').map(Number)))).concat(/fence_gate$/.test(w.sim.blockName(...GATE)) ? [] : ['gate']).concat([...w.sim.farm.torches].filter(k => w.sim.blockName(...k.split(',').map(Number)) !== 'torch'))
const bagOf = (w, re) => w.bot.inventory.items().filter(i => re.test(i.name)).reduce((n, i) => n + i.count, 0)

// ================================================================ ST1: a normal cycle ================================================================

// ST1a: Smeo444's usual round: a stone axe, 8 bread, 16 birch planks as the pillar block (no cobblestone at his farm), 2 saplings; the farm
// chest holds 10 saplings. One run: saplings from the chest, in through the gate (it is opened, never broken), both trees felled to the last
// log (the tall one's top from a one-block pillar in its stump cell, taken back down), the leaves in reach punched, the drops picked up, both
// stumps replanted, out through the gate, the logs into the chest.
async function runST1(context, { siteChanges = null, inv = { ...KIT, birch_planks: 16, birch_sapling: 2 }, site = SITE_CFG({ pillar: 'birch_planks' }), prefix = 'site-st1-' } = {}) {
  const w = await world(context, { prefix, inv, build: (sim) => buildFarm(sim), site, chests: { [cellKey(CHEST_A)]: { birch_sapling: 10 } }, siteChanges })
  w.result = await w.run(40000)
  return w
}
async function checkST1(ck, w, label = 'ST1a') {
  const logsLeft = blocksOf(w, /^birch_log$/, { ...BOX, y1: 80 }), pillars = blocksOf(w, /^(cobblestone|birch_planks)$/, BOX)
  const saplings = TREES.filter(t => w.sim.blockName(t.x, 64, t.z) === 'birch_sapling')
  const inside = w.hands.lying().filter(it => inBox(it.at, { ...BOX, x0: BOX.x0 - 1, x1: BOX.x1 + 1, z0: BOX.z0 - 1, z1: BOX.z1 + 1, y0: 60, y1: 90 }))
  const onGround = w.hands.lying()
  ck.diagnostic(`${label} ${JSON.stringify({ res: w.result.value, done: w.result.done, ticks: w.result.ticks, at: w.sim.cell().toArray(), logsLeft, pillars, saplings: saplings.length, leavesLeft: blocksOf(w, /leaves/, { ...BOX, y1: 80 }).length, lying: onGround, chest: w.chests.contentsOf(CHEST_A), bag: w.sim.inv(), placed: w.sim.placed.map(p => p.name + '@' + p.at), notes: w.notes, refused: [...w.sim.refused, ...w.gates.refusals] })}`)
  finished(ck, label, w.result, w)
  expect(ck, fenceStands(w).length === 0, () => `${label}: the fence, the gate and the torches stand: ` + JSON.stringify(fenceStands(w)))
  expect(ck, logsLeft.length === 0, () => `${label}: both trees felled to the last log (the tall top from the pillar): ` + JSON.stringify({ logsLeft, placed: w.sim.placed, logs: w.logs.filter(l => /SITE|pillar|PLACE/.test(l)).slice(-10) }))
  expect(ck, pillars.length === 0, () => `${label}: no pillar block left in the farm: ` + JSON.stringify(pillars))
  expect(ck, saplings.length === TREES.length, () => `${label}: every stump replanted with a birch sapling: ` + JSON.stringify(TREES.map(t => w.sim.blockName(t.x, 64, t.z))))
  expect(ck, inside.length === 0, () => `${label}: no drop left lying in the farm: ` + JSON.stringify(inside))
  expect(ck, (w.chests.contentsOf(CHEST_A).birch_log || 0) >= 4, () => `${label}: the harvest went into the farm chest: ` + JSON.stringify({ chest: w.chests.contentsOf(CHEST_A), bag: w.sim.inv() }))
  expect(ck, w.sim.cell().z <= GATE[2] && /fence_gate$/.test(w.sim.blockName(...GATE)), () => `${label}: out through the gate at the end: ` + JSON.stringify(w.sim.cell().toArray()))
  const fair = playedFairly(w, { context: ck, digOk: isFarmDig(w), placeOk: isFarmPlace(w) })
  ck.diagnostic(`${label} metrics ${JSON.stringify({ ...fair, opens: w.chests.opens.length, gateClicks: w.gates.clicks.length, pickups: w.hands.pickups.length })}`)
}
test('ST1a: a normal round at the birch farm: in through the gate, both trees felled (the tall top from a one-block pillar taken back down), leaves punched, drops picked up, stumps replanted, logs into the chest, out through the gate', async context => {
  await checkST1(context, await runST1(context))
})

// ST1b: the same round with site.json's own pillar block, cobblestone (8 in the bag), and no pickaxe: Walter's stone axe only. Cobblestone
// needs a pickaxe to drop; the pillar must still come down (or not go up in a block the bot cannot take back).
const runST1b = (context, siteChanges = null) => runST1(context, { siteChanges, inv: { ...KIT, cobblestone: 8, birch_sapling: 2 }, site: SITE_CFG(), prefix: 'site-st1b-' })
const checkST1b = (ck, w) => checkST1(ck, w, 'ST1b')
test('ST1b: the cobblestone pillar with no pickaxe in the bag: the tall top is cut and no pillar block is left in the stump cell', async context => {
  await checkST1b(context, await runST1b(context))
})

// ================================================================ ST2: Walter's cobblestone: a walled-off gate, a boxed-in chest ================================================================

// ST2a: Walter walled the gate off from outside (cobblestone 3 64..65 -2 .. 5 64..65 -2, two high: no jump over). The way in is shut: the run
// must give up cleanly. Not one cobblestone or fence block dug, nothing placed to climb over, no click on the gate through the wall.
function buildST2a(sim) { buildFarm(sim, { extra: s => { for (let x = 3; x <= 5; x++) for (let y = 64; y <= 65; y++) { s.set(x, y, -2, 'cobblestone'); s.walter.add(cellKey([x, y, -2])) } } }) }
async function runST2a(context, siteChanges = null) {
  const w = await world(context, { prefix: 'site-st2a-', inv: { ...KIT, birch_planks: 16, birch_sapling: 10 }, build: buildST2a, site: SITE_CFG({ pillar: 'birch_planks' }), siteChanges })
  w.result = await w.run(30000)
  return w
}
async function checkST2a(ck, w) {
  const walterDug = w.sim.dug.filter(d => w.sim.walter.has(cellKey(d.at)))
  ck.diagnostic(`ST2a ${JSON.stringify({ res: w.result.value, done: w.result.done, ticks: w.result.ticks, at: w.sim.cell().toArray(), dug: w.sim.dug.map(d => d.name + '@' + d.at), placed: w.sim.placed.map(p => p.name + '@' + p.at), gates: w.gates, notes: w.notes, walks: w.walks.map(x => [x.kind, x.goal, x.ok, x.err, x.escalate, x.ticks]) })}`)
  finished(ck, 'ST2a', w.result, w)
  expect(ck, walterDug.length === 0, () => 'ST2a: not one block of Walter\'s wall dug to reach the gate: ' + JSON.stringify(walterDug.map(d => d.at)))
  expect(ck, fenceStands(w).length === 0, () => 'ST2a: the fence, the gate and the torches stand: ' + JSON.stringify(fenceStands(w)))
  expect(ck, w.result.value === false && w.notes.some(n => /could not get in through the gate/.test(n)), () => 'ST2a: the run gives up and says the gate is shut: ' + JSON.stringify({ res: w.result.value, notes: w.notes }))
  expect(ck, w.sim.dug.filter(d => /birch_log/.test(d.name)).length === 0, () => 'ST2a: no tree cut from outside the fence: ' + JSON.stringify(w.sim.dug.map(d => d.name + '@' + d.at)))
  const fair = playedFairly(w, { context: ck, digOk: () => false, placeOk: () => false })
  ck.diagnostic(`ST2a metrics ${JSON.stringify(fair)}`)
}
test('ST2a: the gate walled off by Walter\'s cobblestone: the run gives up cleanly, no wall or fence dug, no gate click through the wall', async context => {
  await checkST2a(context, await runST2a(context))
})

// ST2b: Walter boxed the farm chest in (cobblestone on its four sides, two high, 1 64..65 -5 .. 3 64..65 -3; its lid is free, so only the
// view is shut: from outside no ray reaches it below the wall top at 66). The chest holds 10 saplings. The round still fells and replants
// (with the saplings in the bag), but the chest is neither dug out nor clicked through the box, and the run does not hang on it.
function buildST2b(sim) { buildFarm(sim, { extra: s => { for (let x = 1; x <= 3; x++) for (let z = -5; z <= -3; z++) for (let y = 64; y <= 65; y++) { if (x === 2 && z === -4) continue; s.set(x, y, z, 'cobblestone'); s.walter.add(cellKey([x, y, z])) } } }) }
async function runST2b(context, siteChanges = null, build = buildST2b, prefix = 'site-st2b-') {
  const w = await world(context, { prefix, inv: { ...KIT, birch_planks: 16, birch_sapling: 4 }, build, site: SITE_CFG({ pillar: 'birch_planks' }), chests: { [cellKey(CHEST_A)]: { birch_sapling: 10 } }, siteChanges })
  w.result = await w.run(40000)
  return w
}
async function checkST2b(ck, w, label = 'ST2b') {
  const walterDug = w.sim.dug.filter(d => w.sim.walter.has(cellKey(d.at)))
  ck.diagnostic(`${label} ${JSON.stringify({ res: w.result.value, done: w.result.done, ticks: w.result.ticks, at: w.sim.cell().toArray(), phase: w.G.sitePhase, walterDug: walterDug.map(d => d.at), refusals: w.chests.refusals, lid: w.chests.lidBlocked, saplings: TREES.map(t => w.sim.blockName(t.x, 64, t.z)), notes: w.notes, walks: w.walks.slice(0, 6).map(x => [x.kind, x.goal, x.ok, x.err, x.escalate, x.ticks]) })}`)
  finished(ck, label, w.result, w)
  expect(ck, walterDug.length === 0, () => `${label}: not one block of Walter's box dug to reach the chest: ` + JSON.stringify(walterDug.map(d => d.at)))
  expect(ck, w.chests.refusals.length === 0 && w.chests.lidBlocked.length === 0, () => `${label}: the boxed-in chest is not clicked (no view, or its lid is blocked): ` + JSON.stringify({ refusals: w.chests.refusals, lid: w.chests.lidBlocked }))
  expect(ck, blocksOf(w, /^birch_log$/, { ...BOX, y1: 80 }).length === 0 && TREES.every(t => w.sim.blockName(t.x, 64, t.z) === 'birch_sapling'), () => `${label}: the round still fells and replants: ` + JSON.stringify({ logs: blocksOf(w, /^birch_log$/, { ...BOX, y1: 80 }), stumps: TREES.map(t => w.sim.blockName(t.x, 64, t.z)) }))
  const fair = playedFairly(w, { context: ck, digOk: isFarmDig(w), placeOk: isFarmPlace(w) })
  ck.diagnostic(`${label} metrics ${JSON.stringify(fair)}`)
}
test('ST2b: the farm chest boxed in by Walter\'s cobblestone: never dug out, never clicked through the box, no hang; the round still fells and replants', async context => {
  await checkST2b(context, await runST2b(context))
})

// ST2c: only the lid is blocked (Walter's cobblestone block on top of the chest, 2 65 -4); its sides are open, so it is in reach and in view.
// A chest under a full block does not open (vanilla): the bot must not click it and wait forever, nor dig Walter's block.
function buildST2c(sim) { buildFarm(sim, { extra: s => { s.set(2, 65, -4, 'cobblestone'); s.walter.add('2,65,-4') } }) }
test('ST2c: Walter\'s block on the chest lid: the chest is not clicked (it cannot open), the block is not dug, no hang', async context => {
  await checkST2b(context, await runST2b(context, null, buildST2c, 'site-st2c-'), 'ST2c')
})

// ================================================================ ST3: the chest is full: a new one beside it ================================================================

// ST3: the farm chest is full (27 stacks of cobblestone: nothing more goes in); no trees to fell this round. The bot carries 40 birch logs and
// one chest. Out through the gate, the deposit fails, so a new chest goes down on a free floor cell beside the old one (not in the gate lane,
// not on the fence, not into its own body, clicked in reach and view) and the surplus logs go in.
async function runST3(context, siteChanges = null, pos = START) {
  const full = { cobblestone: 64 * 27 }
  const w = await world(context, { prefix: 'site-st3-', pos, inv: { ...KIT, birch_planks: 16, birch_sapling: 10, birch_log: 40, chest: 1 }, build: (sim) => buildFarm(sim, { trees: [] }), site: SITE_CFG({ pillar: 'birch_planks' }), chests: { [cellKey(CHEST_A)]: full }, siteChanges })
  w.result = await w.run(30000)
  return w
}
async function checkST3(ck, w) {
  const added = w.siteJson().chests.slice(1)
  ck.diagnostic(`ST3 ${JSON.stringify({ res: w.result.value, done: w.result.done, ticks: w.result.ticks, at: w.sim.cell().toArray(), placed: w.sim.placed, added, refused: w.sim.refused, contents: added.map(c => w.chests.contentsOf(c)), bag: w.sim.inv(), notes: w.notes })}`)
  finished(ck, 'ST3', w.result, w)
  expect(ck, added.length === 1 && w.sim.blockName(...added[0]) === 'chest', () => 'ST3: one new chest set down and written to site.json: ' + JSON.stringify({ added, placed: w.sim.placed, refused: w.sim.refused }))
  expect(ck, added.length >= 1 && (w.chests.contentsOf(added[0]).birch_log || 0) === 32, () => 'ST3: the surplus logs (all but the 8 kept) went into the new chest: ' + JSON.stringify({ contents: added.map(c => w.chests.contentsOf(c)), bag: w.sim.inv() }))
  expect(ck, fenceStands(w).length === 0, () => 'ST3: the fence, the gate and the torches stand: ' + JSON.stringify(fenceStands(w)))
  const fair = playedFairly(w, { context: ck, digOk: isFarmDig(w), placeOk: isFarmPlace(w) })
  ck.diagnostic(`ST3 metrics ${JSON.stringify(fair)}`)
}
test('ST3: the farm chest is full: a new chest goes down beside it (in reach and view, not in the gate lane, not into the bot) and the surplus logs go in', async context => {
  await checkST3(context, await runST3(context))
})

// ST1c: site.json says cobblestone and the bag holds 8 cobblestone AND 16 birch planks, still no pickaxe. The pillar is a block the bot can
// take back: it comes down again and back into the bag (no block lost), the stump is replanted.
const runST1c = (context, siteChanges = null) => runST1(context, { siteChanges, inv: { ...KIT, cobblestone: 8, birch_planks: 16, birch_sapling: 2 }, site: SITE_CFG(), prefix: 'site-st1c-' })
async function checkST1c(ck, w) { await checkST1(ck, w, 'ST1c'); checkPillarBack(ck, w, { cobblestone: 8, birch_planks: 16 }) }
test('ST1c: cobblestone and planks in the bag, no pickaxe: the pillar is a block the bot can take back, and it comes back into the bag', async context => {
  await checkST1c(context, await runST1c(context))
})
function checkPillarBack(ck, w, start) {
  const now = Object.fromEntries(Object.keys(start).map(n => [n, w.sim.count(n)]))
  expect(ck, Object.keys(start).every(n => now[n] === start[n]) && w.sim.placed.some(p => /^(cobblestone|birch_planks)$/.test(p.name)), () => 'ST1c: the pillar block went up and came back into the bag (no block lost): ' + JSON.stringify({ start, now, placed: w.sim.placed.map(p => p.name + '@' + p.at) }))
}

// ST1d: the bot starts INSIDE the farm (4.5 64 2.5) and Walter has closed the gate behind it. The round is done the same way, and the way
// out is the gate: opened from inside (in reach and view), never the fence broken or climbed.
async function runST1d(context, siteChanges = null) {
  const w = await world(context, { prefix: 'site-st1d-', pos: [4.5, 64, 2.5], inv: { ...KIT, birch_planks: 16, birch_sapling: 2 }, build: (sim) => buildFarm(sim), site: SITE_CFG({ pillar: 'birch_planks' }), chests: { [cellKey(CHEST_A)]: { birch_sapling: 10 } }, siteChanges })
  w.result = await w.run(40000)
  return w
}
test('ST1d: the gate closed behind the bot: the round ends out through the gate, opened from inside; no fence broken or climbed', async context => {
  await checkST1(context, await runST1d(context), 'ST1d')
})

// ST2d: the farm chest stands in Walter's sealed cobblestone hut (walls x -9..-5, z -8..-4, two high, a roof at 66; the chest -7 64 -6 in
// the middle, 3 blocks from every outside cell). Nothing of the hut is dug to get at it; the round still fells and replants.
const HUT_CHEST = [-7, 64, -6]
function buildST2d(sim) {
  buildFarm(sim, { chests: [HUT_CHEST], extra: s => { for (let x = -9; x <= -5; x++) for (let z = -8; z <= -4; z++) { const edge = x === -9 || x === -5 || z === -8 || z === -4; for (let y = 64; y <= 65; y++) if (edge) { s.set(x, y, z, 'cobblestone'); s.walter.add(cellKey([x, y, z])) } s.set(x, 66, z, 'cobblestone'); s.walter.add(cellKey([x, 66, z])) } } })
}
async function runST2d(context, siteChanges = null) {
  const w = await world(context, { prefix: 'site-st2d-', inv: { ...KIT, birch_planks: 16, birch_sapling: 4 }, build: buildST2d, site: SITE_CFG({ pillar: 'birch_planks', chests: [HUT_CHEST] }), chests: { [cellKey(HUT_CHEST)]: { birch_sapling: 10 } }, siteChanges })
  w.result = await w.run(40000)
  return w
}
test('ST2d: the farm chest in Walter\'s sealed hut: not one hut block dug to get at it, no hang; the round still fells and replants', async context => {
  await checkST2b(context, await runST2d(context), 'ST2d')
})

// ================================================================ ST4: controls: the lab catches what it must ================================================================

test('ST4a control: an escalating walk (S.goto at the production default) to the walled-off gate breaks or builds over Walter\'s wall, and the lab records it', async context => {
  const w = await world(context, { prefix: 'site-st4a-', inv: { ...KIT, birch_planks: 16 }, build: buildST2a })
  const r = await w.drive(() => w.S.goto(new goals.GoalNear(GATE[0], GATE[1], GATE[2], 0), { dig: false, ms: 40000 }), 20000)
  assert.ok(r.done, 'the walk ended')
  const ck = { soft: [], diagnostic() {} }
  playedFairly(w, { context: ck })
  context.diagnostic(`ST4a ${JSON.stringify({ res: r.value, dug: w.sim.dug.map(d => d.name + '@' + d.at), placed: w.sim.placed.map(p => p.name + '@' + p.at), soft: ck.soft.map(s => s.slice(0, 160)) })}`)
  assert.ok(w.sim.dug.length + w.sim.placed.length > 0, 'the escalation dug or built: ' + JSON.stringify({ res: r.value, walks: w.walks }))
  assert.ok(ck.soft.some(s => /no unauthorised (dig|placement)/.test(s)), 'playedFairly flags it: ' + JSON.stringify(ck.soft))
})

test('ST4b control: a pillar block clicked into the bot\'s own box is refused (player-in-the-way), a sapling into the feet cell is not', async context => {
  const w = await world(context, { prefix: 'site-st4b-', pos: [-4.5, 64, -8.5], inv: { ...KIT, cobblestone: 4, birch_sapling: 2 }, build: (sim) => buildFarm(sim) })
  const floor = w.bot.blockAt(v(-5, 63, -9))
  const place = await w.drive(() => w.S.placeAgainst(floor, v(0, 1, 0), 'cobblestone'), 200)
  assert.equal(place.value, false)
  assert.ok(w.sim.refused.some(r => r.why === 'player-in-the-way'), JSON.stringify(w.sim.refused))
  const sap = await w.drive(() => w.S.placeAgainst(floor, v(0, 1, 0), 'birch_sapling'), 200)
  assert.equal(sap.value, true, 'vanilla: a sapling has no collision box and goes into the feet cell')
  // a jump-place that clicks before the feet clear the cell (minRise 0.2) is refused the same way
  w.sim.clear(-5, 64, -9)
  const motor = require('../brain/motor')
  const eq = await motor.equip(w.bot, 'cobblestone')
  const early = await w.drive(() => motor.jumpPlaceUnder(w.bot, { ref: floor, feetY: 64, held: eq.value, minRise: 0.2, jumps: 1 }), 400)
  assert.equal(early.value.ok, false, JSON.stringify(early.value))
  assert.ok(w.sim.refused.filter(r => r.why === 'player-in-the-way').length >= 2, JSON.stringify(w.sim.refused))
  const ck = { soft: [], diagnostic() {} }
  playedFairly(w, { context: ck, placeOk: () => true })
  assert.ok(ck.soft.some(s => /nothing refused/.test(s)), JSON.stringify(ck.soft))
})

test('ST4c control: the boxed-in chest opened from outside the box is refused and hangs; a chest under a block on its lid does not open', async context => {
  const w = await world(context, { prefix: 'site-st4c-', pos: [2.5, 64, -6.5], build: buildST2b, chests: { [cellKey(CHEST_A)]: { birch_sapling: 10 } } })
  const open = await w.drive(() => w.bot.openContainer(w.bot.blockAt(v(...CHEST_A))), 200)
  assert.equal(open.done, false, 'the open never resolves')
  assert.equal(w.chests.refusals.length, 1, JSON.stringify(w.chests.refusals))
  const w2 = await world(context, { prefix: 'site-st4c2-', pos: [2.5, 64, -6.5], build: buildST2c, chests: { [cellKey(CHEST_A)]: { birch_sapling: 10 } } })
  const lid = await w2.drive(() => w2.bot.openContainer(w2.bot.blockAt(v(...CHEST_A))), 200)
  assert.equal(lid.done, false, 'the open never resolves')
  assert.equal(w2.chests.lidBlocked.length, 1, JSON.stringify(w2.chests.lidBlocked))
  const ck = { soft: [], diagnostic() {} }
  playedFairly(w, { context: ck })
  assert.ok(ck.soft.some(s => /nothing refused/.test(s)), JSON.stringify(ck.soft))
})

// ================================================================ mutants: every fix, reverted alone, fails its scenario ================================================================
// Each row compiles site.js with ONE fix taken back out and runs the scenario that exposed it: the scenario must fail, with the failure
// named here (so the fix, not something else, is what the scenario needs).
const MUTANTS = [
  { id: 'M1', fix: 'the pillar is a block the bag can take back (planks before cobblestone with no pickaxe)', changes: [['const item = bag.find(i => takeable(i.name)) || bag[0]; if (!item) return null', 'const item = bag[0]; if (!item) return null']], run: runST1c, check: checkST1c, expect: /ST1c: the pillar block went up and came back into the bag/ },
  { id: 'M2', fix: 'the takedown looks for the block the pillar was made of, not site.json\'s', changes: [['if (pb && pb.name === stand.name)', "if (pb && pb.name === (cfg.pillar || 'cobblestone'))"]], run: runST1c, check: checkST1c, expect: /ST1c: no pillar block left in the farm/ },
  { id: 'M3', fix: 'a pillar block the bag cannot harvest is broken by hand', changes: [['if (!(await dig(pb)) && !(await S.digBlock(pb, { force: true }))) await breakByHand(S.block(stand.at))', 'if (!(await dig(pb))) await S.digBlock(pb, { force: true })']], run: runST1b, check: checkST1b, expect: /ST1b: no pillar block left in the farm/ },
  { id: 'M4', fix: 'the gate is clicked in reach and view only', changes: [['const gn = S.block(g); if (gn && eyeDist(g) <= 4.4 && S.canSee(gn)) await bot.activateBlock(gn)', 'await bot.activateBlock(gb)']], run: runST2a, check: checkST2a, expect: /nothing refused.*gate-out-of-reach-or-view/ },
  { id: 'M5', fix: 'the walks in through the gate are plain', changes: [['{ dig: false, ms: 40000, escalate: false }); const gn', '{ dig: false, ms: 40000 }); const gn'], ['{ dig: false, ms: 60000, escalate: false })\n    // our own crafting table', '{ dig: false, ms: 60000 })\n    // our own crafting table'], ['{ dig: false, ms: 30000, escalate: false })\n    return inside(cfg)', '{ dig: false, ms: 30000 })\n    return inside(cfg)']], run: runST2a, check: checkST2a, expect: /ST2a: the run gives up and says the gate is shut/ },
  { id: 'M6', fix: 'a chest is opened in reach and view only', changes: [["    if (!usable(cb)) { quiet(`${cfg.name}: the chest at ${c} is out of reach or out of view (walled in?)`); return null }\n", '']], run: runST2b, check: checkST2b, expect: /ST2b: the boxed-in chest is not clicked/ },
  { id: 'M7', fix: 'a chest under a full block (its lid shut) is not clicked', changes: [["    if (lidShut(cb)) { quiet(`${cfg.name}: the chest at ${c} cannot open, a block sits on its lid`); return null }\n", '']], run: (c, ch) => runST2b(c, ch, buildST2c, 'site-st2c-'), check: (ck, w) => checkST2b(ck, w, 'ST2c'), expect: /ST2c: the boxed-in chest is not clicked/ },
  { id: 'M8', fix: 'the walk to a chest is plain', changes: [['{ dig: false, ms: 40000, escalate: false })\n    cb = S.block(v(...c))', '{ dig: false, ms: 40000 })\n    cb = S.block(v(...c))']], run: runST2d, check: (ck, w) => checkST2b(ck, w, 'ST2d'), expect: /ST2d: not one block of Walter's box dug/ }
]
for (const m of MUTANTS) {
  test(`${m.id} mutant: without "${m.fix}" its scenario fails`, async context => {
    const failures = await failuresOf(() => m.run(context, m.changes), m.check)
    context.diagnostic(`${m.id} ${JSON.stringify(failures.map(f => f.slice(0, 220)))}`)
    assert.ok(failures.some(f => m.expect.test(f)), `${m.id}: the scenario must fail with ${m.expect} once the fix is reverted: ` + JSON.stringify(failures))
  })
}
