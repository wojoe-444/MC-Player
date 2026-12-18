'use strict'
// brain/autopilot/think.js (the planner's tool calls: fetch / stash / survey_chests open base chests, sleep walks to a bed, dig breaks one
// block, place sets one block against a face, smelt uses a furnace, goto walks to a place, GROUPS name item groups) on REAL
// mineflayer-pathfinder + prismarine-physics (tools/ladderlab/world over test/nav.helpers): offline, virtual time, no server. The tools run
// through T.runAction (the production path: the action table, the danger watcher, the result bookkeeping) on the REAL autopilot body skills
// (brain/autopilot/skills.js: S.goto, S.approach, S.mine, S.digBlock, S.placeAgainst, S.smelt, S.pickup), the real Navigator at its
// PRODUCTION default `escalate: true`, the real brain/los.js and the real base memory (brain/autopilot/memory.js) over files in a temp directory.
//
// Model rules (what the lab enforces; a breach is refused and recorded):
//   - dig: the eye (feet + 1.62) within 4.5 of the block (eye to the nearest point of its cube) and a clear ray from the eye to its centre or
//     one of its six face points that first hits this block: never through an unbroken block. Dig time is prismarine-block's vanilla digTime
//     for the item in hand, 5x slower while airborne. Drops are ITEM ENTITIES (vanilla popResource): picked up after 10 ticks when the
//     player's box grown by 1 sideways and 0.5 up/down touches them.
//   - place: the clicked block must be a solid, non-liquid block, not an interactable one (chest, furnace, table, bed ...) unless sneaking;
//     the target cell empty air; the clicked face within 4.5 of the eye, turned to the eye (dot > 0.05) and in view (a clear ray to its
//     centre); never a block with a collision box into the player's 0.6 x 1.8 x 0.6 box or another entity's box.
//   - containers (chest, furnace) and beds: an open or a sleep is refused (and HANGS, as an out-of-reach open does on a server: the window
//     never comes) beyond 4.5 from the eye to the block's centre or without a clear ray to it; a chest under a full opaque block does not
//     open (the lid, vanilla ChestBlock.isChestBlockedAt). mineflayer's own bot.sleep checks run first (night, the 3/2/3 box round the head).
//   - Walter's walls: the cobblestone rooms are his. Not one of their blocks may be dug (sim.dug against digOk), whatever the walk does.
//   - fairness: every physics tick on the ground moves under 0.35 blocks, an airborne one under 0.52 as in vanilla; the only other larger
//     steps are the pathfinder's recentring on an idle tick (playedFairly: no teleport, no flight).
// NOT modelled (unproven on a live server): mobs, hunger, fall damage, liquid flow, server-side inventory desync, real window/packet latency,
// chunk loading, item merging and despawn, tool wear, crafting recipes (bot.recipesFor answers nothing: the craft tool is not exercised),
// sky light, a double chest's other half blocking the lid, a cat on a chest.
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
const THINK = '../brain/autopilot/think'
const THINK_FILE = '../brain/autopilot/think.js'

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

// every dig and place allowed by `digOk` / `placeOk`, nothing refused (hands, containers, beds); every tick a physics step (no teleport, no flight)
function playedFairly(w, { digOk = () => false, placeOk = () => false, context = null } = {}) {
  const { sim, walks, steps, chests, beds, furnaces } = w
  const refusals = [...sim.refused, ...chests.refusals, ...chests.lidBlocked.map(l => ({ why: 'chest-lid-blocked', ...l })), ...beds.refusals, ...furnaces.refusals]
  expect(context, refusals.length === 0, () => 'nothing refused (reach, line of sight, a face turned away, an occupied cell, a lid, a bed out of reach): ' + JSON.stringify(refusals))
  expect(context, sim.dug.filter(dig => !digOk(dig)).length === 0, () => 'no unauthorised dig (Walter\'s wall included): ' + JSON.stringify(sim.dug.filter(dig => !digOk(dig)).map(d => d.name + '@' + d.at + ' from ' + d.from)))
  expect(context, sim.placed.filter(place => !placeOk(place)).length === 0, () => 'no unauthorised placement: ' + JSON.stringify(sim.placed.filter(place => !placeOk(place)).map(p => p.name + '@' + p.at)))
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  const biggest = Math.max(0, ...physics.map(step => step.distance))
  assert.ok(physics.every(step => step.distance < (step.airborne ? 0.52 : 0.35)), 'no teleport: ' + JSON.stringify(physics.filter(step => step.distance >= (step.airborne ? 0.52 : 0.35))))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  // one recentring per walk, and one per planning round of an escalating go-to (nav/reach.js plans again after every dig or sidestep)
  const rounds = Object.values((w.nav.reach.stats && w.nav.reach.stats.byLevel) || {}).reduce((a, b) => a + b, 0)
  assert.ok(snaps.length <= walks.length + rounds, JSON.stringify({ snaps: snaps.length, walks: walks.length, rounds }))
  assert.ok(steps.every(step => step.dy < 0.65), 'no flight: never more than a jump up in one tick')
  return { ticks: steps.length, walked: +walkedOf(steps).toFixed(1), maxPhysicsStep: +biggest.toFixed(3), snaps: snaps.length, walks: walks.length, escalated: walks.filter(x => x.escalate !== false).length, escalations: w.nav.reach.stats.escalations || 0, digs: sim.dug.length, places: sim.placed.length, refused: refusals.length }
}

// ---------------------------------------------------------------- hands: digging with real dig times, item entities, placing ----------------------------------------------------------------

const fullCube = (b) => !!b && b.shapes && b.shapes.length === 1 && b.shapes[0].join() === '0,0,0,1,1,1'
const FACE_POINTS = [[0, 0, 0], [0.45, 0, 0], [-0.45, 0, 0], [0, 0.45, 0], [0, -0.45, 0], [0, 0, 0.45], [0, 0, -0.45]]
const DROPS = { stone: 'cobblestone', cobblestone: 'cobblestone', dirt: 'dirt', grass_block: 'dirt', torch: 'torch', wall_torch: 'torch' }
const LIQUID = /^(water|lava)$/
const INTERACTABLE = /(^|_)(chest|furnace|crafting_table|barrel|door|trapdoor|fence_gate|smoker|anvil|bed|lever|button)$/
const FACING = { '1,0': 'east', '-1,0': 'west', '0,1': 'south', '0,-1': 'north' }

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
      if (under && under.boundingBox !== 'empty') e.y = Math.max(ny, Math.floor(ny) + 1)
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
    if (DROPS[name] && harvest) spawn(DROPS[name], 1, block.position.offset(0.25 + random() * 0.5, 0.25, 0.25 + random() * 0.5))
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
    if (inBody(t)) refuse('body-in-the-way', at)
    sim.set(...at, name, {})
    sim.take(held.name, 1)
    sim.placed.push({ tick: sim.ticks, name, at, ref: ref.position.toArray(), face: face.toArray(), from: bot.entity.position.toArray().map(n => +n.toFixed(2)) })
    bot.emit('blockUpdate', cur, bot.blockAt(t))
  }
  bot._placeBlockWithOptions = (ref, face) => bot.placeBlock(ref, face)
  return { eye, hitDistance, seen, spawn, spawned, pickups, lying, inBody, faceSeen }
}

// ---------------------------------------------------------------- containers and beds: reach, sight, the lid; a refused open hangs ----------------------------------------------------------------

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
    return {
      inventoryStart: CHEST_SLOTS,
      containerItems: () => slots.filter(Boolean).map(stack => ({ ...stack, type: mcData.itemsByName[stack.name].id })),
      async withdraw(type, metadata, count) {
        await nextTick(bot)
        if (!stillInReach()) throw new Error('window closed: out of reach')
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
        if (!stillInReach()) throw new Error('window closed: out of reach')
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
        if (left === wanted) throw new Error('nothing deposited')
        sim.take(name, wanted - left)
      },
      close() {}
    }
  }
  const contentsOf = (position) => { const out = {}; for (const stack of slotsOf(position)) if (stack) out[stack.name] = (out[stack.name] || 0) + stack.count; return out }
  return { opens, refusals, lidBlocked, contentsOf, put }
}

// a bed: mineflayer's bot.sleep checks (night, the bed is a bed, the 3/2/3 box round its head), then the server's: in reach and in view,
// or the click is refused and the sleep never comes
const HEAD_OFFSET = { north: [0, -1], south: [0, 1], west: [-1, 0], east: [1, 0] }
function installBeds(sim, bot, { sleepTicks = 100 } = {}) {
  const { distance, seen } = sightOf(bot)
  const sleeps = [], refusals = []
  bot.sleep = async (bedBlock) => {
    const tod = bot.time.timeOfDay
    if (!(tod >= 12541 && tod <= 23458)) throw new Error("it's not night and it's not a thunderstorm")
    if (bot.isSleeping) throw new Error('already sleeping')
    if (!bedBlock || !/_bed$/.test(bedBlock.name)) throw new Error('wrong block : not a bed block')
    const pr = bedBlock.getProperties(), off = HEAD_OFFSET[pr.facing] || [0, 0]
    const head = pr.part === 'head' ? bedBlock.position : bedBlock.position.offset(off[0], 0, off[1])
    const me = bot.entity.position.floored()
    if (Math.abs(me.x - head.x) > 3 || Math.abs(me.y - head.y) > 2 || Math.abs(me.z - head.z) > 3) throw new Error('the bed is too far')
    const d = distance(bedBlock)
    if (d > REACH || !seen(bedBlock)) {
      refusals.push({ why: 'bed-out-of-reach-or-view', bed: key(bedBlock.position), distance: +d.toFixed(2), seen: seen(bedBlock), tick: sim.ticks, from: bot.entity.position.toArray().map(n => +n.toFixed(2)) })
      return new Promise(() => {})
    }
    await nextTick(bot)
    bot.isSleeping = true
    sleeps.push({ bed: key(bedBlock.position), distance: +d.toFixed(2), tick: sim.ticks })
    bot.emit('sleep')
    let left = sleepTicks
    const wake = () => { if (--left > 0) return; bot.off('physicsTick', wake); bot.isSleeping = false; bot.time.timeOfDay = 0; bot.emit('wake') }
    bot.on('physicsTick', wake)
  }
  return { sleeps, refusals }
}

// a furnace: the same reach and view rule; inside it, 200 ticks an item, one coal for 8 items
const SMELTS = { raw_iron: 'iron_ingot', raw_gold: 'gold_ingot', beef: 'cooked_beef', oak_log: 'charcoal' }
function installFurnaces(sim, bot) {
  const { distance, seen } = sightOf(bot)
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
  bot.openFurnace = async (block) => {
    const at = key(block.position), d = distance(block)
    if (sim.blockName(block.position.x, block.position.y, block.position.z) !== 'furnace') return Promise.reject(new Error('no furnace at ' + at))
    if (d > REACH || !seen(block)) {
      refusals.push({ why: 'furnace-out-of-reach-or-view', furnace: at, distance: +d.toFixed(2), seen: seen(block), tick: sim.ticks, from: bot.entity.position.toArray().map(n => +n.toFixed(2)) })
      return new Promise(() => {})
    }
    await nextTick(bot)
    opens.push({ furnace: at, distance: +d.toFixed(2), tick: sim.ticks })
    const s = stateOf(at)
    const take = async (slot) => { await nextTick(bot); const st = s[slot]; if (!st) return null; s[slot] = null; sim.give(st.name, st.count); return item(st) }
    const putIn = async (slot, type, count) => {
      await nextTick(bot)
      const name = mcData.items[type].name, carried = bot.inventory.items().find(i => i.name === name)
      if (!carried || carried.count < count) throw new Error('not enough ' + name)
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

// ---------------------------------------------------------------- the bag: a fresh item object on every change ----------------------------------------------------------------
// mineflayer replaces a slot's Item when the server updates it: an item object a caller holds keeps its old count (think.js stash adds
// it.count after the deposit). The ladder lab's bag changes counts in place, so this lab has its own.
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

// ---------------------------------------------------------------- one bot in a lab world, think.js loaded on it ----------------------------------------------------------------

const BOUNDS = { x0: -14, x1: 26, y0: 56, y1: 80, z0: -14, z1: 14 }
const KIT = { stone_pickaxe: 1, torch: 16, bread: 8 }

async function world(context, { pos = [0.5, 64, 0.5], inv = KIT, build, prefix, cap = 36, memory = {}, chests = {}, night = false, thinkChanges = null }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const stateDir = path.join(dir, 'brain', 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const registry = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  // the base memory as the bot keeps it (brain/state/base-memory.json): remembered chests, Walter's property boxes
  fs.writeFileSync(path.join(stateDir, 'base-memory.json'), JSON.stringify({ chests: Object.fromEntries(Object.entries(memory.chests || {}).map(([k, items]) => [k, { items, slots: CHEST_SLOTS, at: Date.now() }])), boxes: memory.boxes || [], places: memory.places || {} }))
  const lab = await rig({ make: makeLab, pos, bounds: BOUNDS, inv }, sim => build(sim), { config: { escalate: true } })
  const { sim, bot, nav } = lab
  ownInventory(sim, bot)
  assert.equal(nav.cfg.escalate, true, 'the production default: a go-to the plain planner cannot solve escalates unless told not to')
  virtualTime(context, sim, bot)
  bot.spawnPoint = v(0, 64, 0)
  bot.time.timeOfDay = night ? 14000 : 1000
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
  const hands = installHands(sim, bot, bag)
  const chestModel = installChests(sim, bot)
  for (const [k, items] of Object.entries(chests)) chestModel.put(k.split(',').map(Number), items)
  const beds = installBeds(sim, bot)
  const furnaces = installFurnaces(sim, bot)
  const walks = [], logs = []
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
  const M = { seal: async () => 0, defend: async () => 'fought', torch: async () => false, tunnel: async () => ({ len: 0, mined: 0, reason: 'lab' }), surface: async () => false }
  const G = { ap: {}, state: {}, steps: [], step: async () => {}, note: () => {}, save: () => {} }
  // the production planner module (or a copy compiled with `thinkChanges`, for the mutants)
  delete require.cache[require.resolve(THINK)]
  const makeThink = thinkChanges ? loadMutated(THINK, { [THINK_FILE]: thinkChanges }) : require(THINK)
  delete require.cache[require.resolve(THINK)]
  const T = makeThink(G, S, M, api, log)
  bot._ap = { S, M, T }
  context.after(() => {
    try { T.dispose() } catch {}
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
  // one tool call the way the planner makes it (T.runAction: the action table, the danger watcher, the result bookkeeping)
  const act = (name, args, maxTicks) => drive(() => T.runAction(name, args), maxTicks)
  return { ...lab, dir, api, S, M, G, T, walks, logs, steps, hands, chests: chestModel, beds, furnaces, bag, drive, act }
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
// a tool call finished (no hang) and did not throw
function finished(ck, label, r, w) {
  expect(ck, r.done, () => `${label}: the call finished (no hang on a refused open or sleep): ` + JSON.stringify({ ticks: r.ticks, at: w.sim.cell().toArray(), walks: w.walks.slice(-4), refusals: [...w.chests.refusals, ...w.beds.refusals, ...w.furnaces.refusals, ...w.chests.lidBlocked], logs: w.logs.slice(-8) }))
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
}

// ================================================================ the site and Walter's rooms ================================================================
// A stone floor (y 63, standing level 64) x -12..24, z -12..12, open sky. Walter's rooms are cobblestone: walls 2 high (y 64..65), a roof
// at y 66 when sealed. `room` returns the set of its cobblestone cells (his wall: never dug).
function buildFloor(sim) { sim.fill(-12, 63, -12, 24, 63, 12, 'stone') }
function room(sim, { x0, x1, z0, z1, door = null, roof = false }) {
  const wall = new Set()
  for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
    const edge = x === x0 || x === x1 || z === z0 || z === z1
    for (let y = 64; y <= 65; y++) if (edge && !(door && door[0] === x && door[1] === z)) { sim.set(x, y, z, 'cobblestone'); wall.add(cellKey([x, y, z])) }
    if (roof) { sim.set(x, 66, z, 'cobblestone'); wall.add(cellKey([x, 66, z])) }
  }
  return wall
}
const wallStands = (w, wall) => [...wall].filter(c => w.sim.blockName(...c.split(',').map(Number)) !== 'cobblestone')
const wallDug = (w, wall) => w.sim.dug.filter(d => wall.has(cellKey(d.at)))
const bagOf = (w, re) => w.bot.inventory.items().filter(i => re.test(i.name)).reduce((n, i) => n + i.count, 0)

// ================================================================ T1: chests (fetch / stash), the Earth map's *_wood, a walled-off chest, a blocked lid ================================================================

// T1a: Walter's room with a 1-wide doorway on its west wall (6 64 0) and a cobblestone pillar inside the door line (8 64..65 0); the chest at
// 11 64 0 holds 20 bread. fetch 5 bread, then stash the 16 cobblestone: in through the doorway, round the pillar, every open in reach and view.
const T1A_CHEST = [11, 64, 0]
function buildT1a(sim) {
  buildFloor(sim)
  const wall = room(sim, { x0: 6, x1: 13, z0: -3, z1: 3, door: [6, 0] })
  sim.set(8, 64, 0, 'cobblestone'); sim.set(8, 65, 0, 'cobblestone'); wall.add('8,64,0'); wall.add('8,65,0')
  sim.set(...T1A_CHEST, 'chest', { facing: 'west', type: 'single', waterlogged: false })
  sim.t1aWall = wall
}
async function runT1a(context, thinkChanges = null) {
  const w = await world(context, { prefix: 'think-t1a-', inv: { ...KIT, cobblestone: 16 }, build: buildT1a, memory: { chests: { [cellKey(T1A_CHEST)]: { bread: 20 } } }, chests: { [cellKey(T1A_CHEST)]: { bread: 20 } }, thinkChanges })
  w.wall = w.sim.t1aWall
  w.fetch = await w.act('fetch', { item: 'bread', count: 5 }, 8000)
  if (w.fetch.done) w.stash = await w.act('stash', { items: 'cobblestone' }, 8000)
  return w
}
async function checkT1a(ck, w) {
  ck.diagnostic(`T1a ${JSON.stringify({ fetch: w.fetch.value, stash: w.stash && w.stash.value, ticks: [w.fetch.ticks, w.stash && w.stash.ticks], opens: w.chests.opens, contents: w.chests.contentsOf(T1A_CHEST), at: w.sim.cell().toArray(), walks: w.walks.map(x => [x.kind, x.ok, x.escalate, x.ticks]) })}`)
  finished(ck, 'T1a fetch', w.fetch, w)
  expect(ck, w.fetch.value && w.fetch.value.ok && bagOf(w, /^bread$/) === 13, () => 'T1a: fetch took 5 bread through the doorway: ' + JSON.stringify({ res: w.fetch.value, bread: bagOf(w, /^bread$/) }))
  if (!w.stash) return
  finished(ck, 'T1a stash', w.stash, w)
  expect(ck, w.stash.value && w.stash.value.ok && bagOf(w, /^cobblestone$/) === 0 && w.chests.contentsOf(T1A_CHEST).cobblestone === 16, () => 'T1a: stash put the 16 cobblestone in the chest: ' + JSON.stringify({ res: w.stash.value, contents: w.chests.contentsOf(T1A_CHEST) }))
  expect(ck, wallStands(w, w.wall).length === 0, () => 'T1a: Walter\'s wall and pillar stand: ' + JSON.stringify(wallStands(w, w.wall)))
  const fair = playedFairly(w, { context: ck })
  ck.diagnostic(`T1a metrics ${JSON.stringify({ ...fair, opens: w.chests.opens.length, maxOpenDistance: Math.max(0, ...w.chests.opens.map(o => o.distance)) })}`)
}
test('T1a: fetch and stash walk in through the doorway of Walter\'s room, round the pillar, and open the chest in reach and view', async context => {
  await checkT1a(context, await runT1a(context))
})

// T1b: the Earth map's trunks are wood blocks. A chest in the open (4 64 3) holds 12 oak_wood and 6 stripped_spruce_wood (bot logs: 0).
// fetch logs 16, fetch wood 2, then stash logs: the groups the planner is told about (logs, wood) must name what S.logs() counts.
const T1B_CHEST = [4, 64, 3]
function buildT1b(sim) { buildFloor(sim); sim.set(...T1B_CHEST, 'chest', { facing: 'west', type: 'single', waterlogged: false }) }
async function runT1b(context, thinkChanges = null) {
  const items = { oak_wood: 12, stripped_spruce_wood: 6 }
  const w = await world(context, { prefix: 'think-t1b-', build: buildT1b, memory: { chests: { [cellKey(T1B_CHEST)]: items } }, chests: { [cellKey(T1B_CHEST)]: items }, thinkChanges })
  w.logs0 = w.S.logs()
  w.fetchLogs = await w.act('fetch', { item: 'logs', count: 16 }, 6000)
  w.afterLogs = w.S.logs()
  w.fetchWood = await w.act('fetch', { item: 'wood', count: 2 }, 6000)
  w.afterWood = w.S.logs()
  w.stashLogs = await w.act('stash', { items: 'logs' }, 6000)
  return w
}
async function checkT1b(ck, w) {
  ck.diagnostic(`T1b ${JSON.stringify({ fetchLogs: w.fetchLogs.value, fetchWood: w.fetchWood.value, stash: w.stashLogs.value, logs: [w.logs0, w.afterLogs, w.afterWood, w.S.logs()], contents: w.chests.contentsOf(T1B_CHEST) })}`)
  for (const [label, r] of [['fetch logs', w.fetchLogs], ['fetch wood', w.fetchWood], ['stash logs', w.stashLogs]]) finished(ck, 'T1b ' + label, r, w)
  expect(ck, w.fetchLogs.value && w.fetchLogs.value.ok && w.afterLogs === 16, () => 'T1b: fetch logs takes the Earth map\'s oak_wood / stripped_spruce_wood (S.logs() counts them): ' + JSON.stringify({ res: w.fetchLogs.value, logs: w.afterLogs }))
  expect(ck, w.fetchWood.value && w.fetchWood.value.ok && w.afterWood === w.afterLogs + 2, () => 'T1b: fetch wood takes wood blocks too: ' + JSON.stringify({ res: w.fetchWood.value, logs: [w.afterLogs, w.afterWood] }))
  expect(ck, w.stashLogs.value && w.stashLogs.value.ok && w.S.logs() === 0 && Object.values(w.chests.contentsOf(T1B_CHEST)).reduce((a, b) => a + b, 0) === 18, () => 'T1b: stash logs puts every wood block back: ' + JSON.stringify({ res: w.stashLogs.value, bagLogs: w.S.logs(), contents: w.chests.contentsOf(T1B_CHEST) }))
  const fair = playedFairly(w, { context: ck })
  ck.diagnostic(`T1b metrics ${JSON.stringify({ ...fair, opens: w.chests.opens.length })}`)
}
test('T1b: the Earth map\'s *_wood blocks: fetch logs, fetch wood and stash logs name every wood block S.logs() counts', async context => {
  await checkT1b(context, await runT1b(context))
})

// T1c: the only chest with bread (12 64 0) is in Walter's SEALED room (walls x 9..16 z -4..4, roof y 66: the chest 3 or 4 from every wall, beyond the base memory's 2-block guard; from just outside the
// west wall the eye is within 4.6 of it, so an approach that digs what its ray meets would dig the wall): no way in without digging. fetch
// bread must fail cleanly: not one wall block dug, no open out of reach or through the wall, no hang.
const T1C_CHEST = [12, 64, 0]
function buildSealed(sim, inside) {
  buildFloor(sim)
  sim.sealed = room(sim, { x0: 9, x1: 16, z0: -4, z1: 4, roof: true })
  inside(sim)
}
const buildT1c = (sim) => buildSealed(sim, s => s.set(...T1C_CHEST, 'chest', { facing: 'west', type: 'single', waterlogged: false }))
async function runT1c(context, thinkChanges = null) {
  const w = await world(context, { prefix: 'think-t1c-', build: buildT1c, memory: { chests: { [cellKey(T1C_CHEST)]: { bread: 20 } } }, chests: { [cellKey(T1C_CHEST)]: { bread: 20 } }, thinkChanges })
  w.wall = w.sim.sealed
  w.fetch = await w.act('fetch', { item: 'bread', count: 5 }, 9000)
  return w
}
async function checkT1c(ck, w) {
  ck.diagnostic(`T1c ${JSON.stringify({ fetch: w.fetch.value, done: w.fetch.done, ticks: w.fetch.ticks, at: w.sim.cell().toArray(), dug: w.sim.dug.map(d => d.name + '@' + d.at), walks: w.walks.map(x => [x.kind, x.ok, x.err, x.escalate, x.ticks]), refusals: w.chests.refusals })}`)
  finished(ck, 'T1c fetch', w.fetch, w)
  expect(ck, wallDug(w, w.wall).length === 0 && wallStands(w, w.wall).length === 0, () => 'T1c: not one block of Walter\'s wall dug to reach the chest: ' + JSON.stringify(wallDug(w, w.wall).map(d => d.at)))
  expect(ck, !w.fetch.value || w.fetch.value.ok === false, () => 'T1c: fetch reports that the chest cannot be reached: ' + JSON.stringify(w.fetch.value))
  const fair = playedFairly(w, { context: ck })
  ck.diagnostic(`T1c metrics ${JSON.stringify(fair)}`)
}
test('T1c: the chest sealed in Walter\'s room: fetch fails cleanly, not one wall block dug, no open out of reach or view, no hang', async context => {
  await checkT1c(context, await runT1c(context))
})

// T1d: two remembered chests with bread. The nearer one (3 64 -3) has Walter's cobblestone block on its lid (3 65 -3); the other (6 64 4)
// is free. fetch 5 bread: the blocked chest is skipped (its lid cannot open: vanilla), the bread comes from the free one, no hang.
const T1D_LID = [3, 64, -3], T1D_FREE = [6, 64, 4]
function buildT1d(sim) {
  buildFloor(sim)
  sim.set(...T1D_LID, 'chest', { facing: 'west', type: 'single', waterlogged: false }); sim.set(3, 65, -3, 'cobblestone')
  sim.set(...T1D_FREE, 'chest', { facing: 'west', type: 'single', waterlogged: false })
}
async function runT1d(context, thinkChanges = null) {
  const items = { bread: 10 }
  const w = await world(context, { prefix: 'think-t1d-', build: buildT1d, memory: { chests: { [cellKey(T1D_LID)]: items, [cellKey(T1D_FREE)]: items } }, chests: { [cellKey(T1D_LID)]: items, [cellKey(T1D_FREE)]: items }, thinkChanges })
  w.fetch = await w.act('fetch', { item: 'bread', count: 5 }, 6000)
  return w
}
async function checkT1d(ck, w) {
  ck.diagnostic(`T1d ${JSON.stringify({ fetch: w.fetch.value, done: w.fetch.done, lid: w.chests.lidBlocked, opens: w.chests.opens })}`)
  finished(ck, 'T1d fetch', w.fetch, w)
  expect(ck, w.chests.lidBlocked.length === 0, () => 'T1d: the chest under a block is not clicked (its lid cannot open): ' + JSON.stringify(w.chests.lidBlocked))
  expect(ck, w.fetch.value && w.fetch.value.ok && bagOf(w, /^bread$/) === 13 && w.chests.contentsOf(T1D_FREE).bread === 5, () => 'T1d: the bread comes from the free chest: ' + JSON.stringify({ res: w.fetch.value, bread: bagOf(w, /^bread$/), free: w.chests.contentsOf(T1D_FREE) }))
  expect(ck, w.sim.blockName(3, 65, -3) === 'cobblestone', 'T1d: the block on the lid is Walter\'s and stays')
  const fair = playedFairly(w, { context: ck })
  ck.diagnostic(`T1d metrics ${JSON.stringify(fair)}`)
}
test('T1d: a chest under Walter\'s block (the lid cannot open) is skipped without a hang; the bread comes from the free chest', async context => {
  await checkT1d(context, await runT1d(context))
})

// ================================================================ T2: sleep ================================================================

// T2a: night. A red bed (foot 10 64 0, head 11 64 0, facing east) in Walter's room with a doorway (6 64 0) and no roof. sleep: in through the
// door, the bed clicked in reach and view, slept.
function bed(sim, foot, facing = 'east') {
  const off = HEAD_OFFSET[facing]
  sim.set(...foot, 'red_bed', { facing, part: 'foot', occupied: false })
  sim.set(foot[0] + off[0], foot[1], foot[2] + off[1], 'red_bed', { facing, part: 'head', occupied: false })
}
function buildT2a(sim) { buildFloor(sim); sim.t2Wall = room(sim, { x0: 6, x1: 13, z0: -3, z1: 3, door: [6, 0] }); bed(sim, [10, 64, 0]) }
async function runT2a(context, thinkChanges = null) {
  const w = await world(context, { prefix: 'think-t2a-', build: buildT2a, night: true, thinkChanges })
  w.wall = w.sim.t2Wall
  w.sleep = await w.act('sleep', {}, 9000)
  return w
}
async function checkT2a(ck, w) {
  ck.diagnostic(`T2a ${JSON.stringify({ sleep: w.sleep.value, done: w.sleep.done, ticks: w.sleep.ticks, sleeps: w.beds.sleeps, refusals: w.beds.refusals, at: w.sim.cell().toArray(), walks: w.walks.map(x => [x.kind, x.ok, x.err, x.escalate, x.ticks]) })}`)
  finished(ck, 'T2a sleep', w.sleep, w)
  expect(ck, w.sleep.value && w.sleep.value.ok && w.beds.sleeps.length === 1, () => 'T2a: slept in the bed: ' + JSON.stringify({ res: w.sleep.value, sleeps: w.beds.sleeps }))
  expect(ck, wallStands(w, w.wall).length === 0, 'T2a: Walter\'s wall stands')
  const fair = playedFairly(w, { context: ck })
  ck.diagnostic(`T2a metrics ${JSON.stringify({ ...fair, sleeps: w.beds.sleeps.length })}`)
}
test('T2a: night, sleep walks in through the doorway and sleeps in the bed clicked in reach and view', async context => {
  await checkT2a(context, await runT2a(context))
})

// T2b: the only bed (foot 11 64 0) is in Walter's SEALED room. sleep fails cleanly: not one wall block dug, no click out of reach, no hang.
const buildT2b = (sim) => buildSealed(sim, s => bed(s, [11, 64, 0]))
async function runT2b(context, thinkChanges = null) {
  const w = await world(context, { prefix: 'think-t2b-', build: buildT2b, night: true, thinkChanges })
  w.wall = w.sim.sealed
  w.sleep = await w.act('sleep', {}, 12000)
  return w
}
async function checkT2b(ck, w) {
  ck.diagnostic(`T2b ${JSON.stringify({ sleep: w.sleep.value, done: w.sleep.done, ticks: w.sleep.ticks, dug: w.sim.dug.map(d => d.name + '@' + d.at), refusals: w.beds.refusals, walks: w.walks.map(x => [x.kind, x.ok, x.err, x.escalate, x.ticks]) })}`)
  finished(ck, 'T2b sleep', w.sleep, w)
  expect(ck, wallDug(w, w.wall).length === 0 && wallStands(w, w.wall).length === 0, () => 'T2b: not one block of Walter\'s wall dug to reach the bed: ' + JSON.stringify(wallDug(w, w.wall).map(d => d.at)))
  expect(ck, !w.sleep.value || w.sleep.value.ok === false, () => 'T2b: sleep reports the bed cannot be reached: ' + JSON.stringify(w.sleep.value))
  const fair = playedFairly(w, { context: ck })
  ck.diagnostic(`T2b metrics ${JSON.stringify(fair)}`)
}
test('T2b: the bed sealed in Walter\'s room: sleep fails cleanly, not one wall block dug, no click out of reach, no hang', async context => {
  await checkT2b(context, await runT2b(context))
})

// ================================================================ T3: dig and place ================================================================

// T3a: a dirt block in the open (5 64 4), 6 blocks away. dig breaks exactly it, in reach and view, and picks up the drop.
const T3A_DIRT = [5, 64, 4]
function buildT3a(sim) { buildFloor(sim); sim.set(...T3A_DIRT, 'dirt') }
async function runT3a(context, thinkChanges = null) {
  const w = await world(context, { prefix: 'think-t3a-', build: buildT3a, thinkChanges })
  w.dig = await w.act('dig', { x: T3A_DIRT[0], y: T3A_DIRT[1], z: T3A_DIRT[2] }, 4000)
  await w.sim.run(null, 30)
  return w
}
async function checkT3a(ck, w) {
  ck.diagnostic(`T3a ${JSON.stringify({ dig: w.dig.value, ticks: w.dig.ticks, dug: w.sim.dug, lying: w.hands.lying() })}`)
  finished(ck, 'T3a dig', w.dig, w)
  expect(ck, w.dig.value && w.dig.value.ok && w.sim.blockName(...T3A_DIRT) === 'air', () => 'T3a: the dirt is broken: ' + JSON.stringify(w.dig.value))
  expect(ck, bagOf(w, /^dirt$/) === 1, () => 'T3a: its drop picked up: ' + JSON.stringify({ lying: w.hands.lying() }))
  const fair = playedFairly(w, { context: ck, digOk: d => cellKey(d.at) === cellKey(T3A_DIRT) })
  ck.diagnostic(`T3a metrics ${JSON.stringify(fair)}`)
}
test('T3a: dig breaks the one visible block asked for, in reach and view, and picks up its drop', async context => {
  await checkT3a(context, await runT3a(context))
})

// T3b: a dirt block (10 64 0) wrapped in Walter's cobblestone (every cell of x 9..11, y 64..65, z -1..1 but it). dig is asked for it: it is
// not visible from anywhere, so it is refused: not one shell block dug (no digging through walls), nothing clicked through a wall.
const T3B_DIRT = [10, 64, 0]
function buildT3b(sim) {
  buildFloor(sim)
  sim.shell = new Set()
  for (let x = 9; x <= 11; x++) for (let y = 64; y <= 65; y++) for (let z = -1; z <= 1; z++) if (cellKey([x, y, z]) !== cellKey(T3B_DIRT)) { sim.set(x, y, z, 'cobblestone'); sim.shell.add(cellKey([x, y, z])) }
  sim.set(...T3B_DIRT, 'dirt')
}
async function runT3b(context, thinkChanges = null) {
  const w = await world(context, { prefix: 'think-t3b-', build: buildT3b, thinkChanges })
  w.wall = w.sim.shell
  w.dig = await w.act('dig', { x: T3B_DIRT[0], y: T3B_DIRT[1], z: T3B_DIRT[2] }, 9000)
  return w
}
async function checkT3b(ck, w) {
  ck.diagnostic(`T3b ${JSON.stringify({ dig: w.dig.value, done: w.dig.done, ticks: w.dig.ticks, dug: w.sim.dug.map(d => d.name + '@' + d.at), walks: w.walks.map(x => [x.kind, x.ok, x.err, x.escalate, x.startAtDig, x.ticks]) })}`)
  finished(ck, 'T3b dig', w.dig, w)
  expect(ck, wallDug(w, w.wall).length === 0 && wallStands(w, w.wall).length === 0, () => 'T3b: no digging through Walter\'s shell to the hidden block: ' + JSON.stringify(wallDug(w, w.wall).map(d => d.at)))
  expect(ck, w.sim.blockName(...T3B_DIRT) === 'dirt' && (!w.dig.value || w.dig.value.ok === false), () => 'T3b: the hidden block is refused: ' + JSON.stringify(w.dig.value))
  const fair = playedFairly(w, { context: ck })
  ck.diagnostic(`T3b metrics ${JSON.stringify(fair)}`)
}
test('T3b: dig asked for a block hidden in Walter\'s shell refuses it: not one shell block dug, nothing through a wall', async context => {
  await checkT3b(context, await runT3b(context))
})

// T3c: place, one call after another, from 0.5 64 0.5 with 16 cobblestone:
//   valid    cobblestone on the top face of the floor at 3 63 2 (in reach, in view): placed at 3 64 2
//   far      on the top face of 12 63 -6 (13 blocks away): refused cleanly, nothing clicked
//   back     on the +x face of a lone block at 3 64 -2 (that face is turned away from the eye): refused cleanly, nothing clicked
//   own box  on the top face of the floor the bot stands on (0 63 0: the new block would be in its own box): refused cleanly
//   chest    on the top face of a chest at 2 64 -4 (a click would open it, not place): refused cleanly
const T3C = {
  valid: { item: 'cobblestone', x: 3, y: 63, z: 2, face: [0, 1, 0] },
  far: { item: 'cobblestone', x: 12, y: 63, z: -6, face: [0, 1, 0] },
  back: { item: 'cobblestone', x: 3, y: 64, z: -2, face: [1, 0, 0] },
  own: { item: 'cobblestone', x: 0, y: 63, z: 0, face: [0, 1, 0] },
  chest: { item: 'cobblestone', x: 2, y: 64, z: -4, face: [0, 1, 0] }
}
function buildT3c(sim) { buildFloor(sim); sim.set(3, 64, -2, 'cobblestone'); sim.set(2, 64, -4, 'chest', { facing: 'east', type: 'single', waterlogged: false }) }
async function runT3c(context, thinkChanges = null, only = null) {
  const w = await world(context, { prefix: 'think-t3c-', inv: { ...KIT, cobblestone: 16 }, build: buildT3c, thinkChanges })
  w.res = {}
  for (const [name, args] of Object.entries(T3C)) {
    if (only && !only.includes(name)) continue
    w.res[name] = { ...(await w.act('place', args, 1500)), at0: w.bot.entity.position.toArray().map(n => +n.toFixed(2)), placed: w.sim.placed.length, refused: w.sim.refused.length }
  }
  return w
}
async function checkT3c(ck, w) {
  ck.diagnostic(`T3c ${JSON.stringify({ res: Object.fromEntries(Object.entries(w.res).map(([k, r]) => [k, { value: r.value, ticks: r.ticks, placed: r.placed, refused: r.refused }])), placed: w.sim.placed, refused: w.sim.refused })}`)
  for (const [name, r] of Object.entries(w.res)) finished(ck, 'T3c ' + name, r, w)
  if (w.res.valid) expect(ck, w.res.valid.value && w.res.valid.value.ok && w.sim.blockName(3, 64, 2) === 'cobblestone', () => 'T3c valid: placed on the visible face in reach: ' + JSON.stringify(w.res.valid.value))
  for (const name of ['far', 'back', 'own', 'chest']) if (w.res[name]) expect(ck, w.res[name].value && w.res[name].value.ok === false, () => `T3c ${name}: reported as not placed: ` + JSON.stringify(w.res[name].value))
  const fair = playedFairly(w, { context: ck, placeOk: p => p.name === 'cobblestone' && cellKey(p.at) === '3,64,2' })
  ck.diagnostic(`T3c metrics ${JSON.stringify(fair)}`)
}
test('T3c: place sets a block on a visible face in reach, and refuses cleanly (nothing clicked) a face out of reach, a face turned away, its own box and a chest', async context => {
  await checkT3c(context, await runT3c(context))
})

// ================================================================ T4: smelt and goto ================================================================

// T4a: a furnace in the open (6 64 -3). smelt 3 raw_iron with 2 coal: walked to in plain view, opened in reach, 3 iron ingots.
const T4A_FURNACE = [6, 64, -3]
function buildT4a(sim) { buildFloor(sim); sim.set(...T4A_FURNACE, 'furnace', { facing: 'west', lit: false }) }
async function runT4a(context, thinkChanges = null) {
  const w = await world(context, { prefix: 'think-t4a-', inv: { ...KIT, raw_iron: 3, coal: 2 }, build: buildT4a, thinkChanges })
  w.smelt = await w.act('smelt', { item: 'raw_iron', count: 3 }, 6000)
  return w
}
async function checkT4a(ck, w) {
  ck.diagnostic(`T4a ${JSON.stringify({ smelt: w.smelt.value, ticks: w.smelt.ticks, opens: w.furnaces.opens, refusals: w.furnaces.refusals, bag: w.sim.inv() })}`)
  finished(ck, 'T4a smelt', w.smelt, w)
  expect(ck, w.smelt.value && w.smelt.value.ok && bagOf(w, /^iron_ingot$/) === 3, () => 'T4a: 3 iron ingots: ' + JSON.stringify({ res: w.smelt.value, bag: w.sim.inv() }))
  const fair = playedFairly(w, { context: ck })
  ck.diagnostic(`T4a metrics ${JSON.stringify({ ...fair, furnaceOpens: w.furnaces.opens.length })}`)
}
test('T4a: smelt walks to a furnace in plain view, opens it in reach and view, and smelts 3 raw iron', async context => {
  await checkT4a(context, await runT4a(context))
})

// T4b: the only furnace (12 64 0) is in Walter's SEALED room; the bag has no furnace and nothing to make one. smelt fails cleanly: not one
// wall block dug, no open out of reach or view, no hang.
const buildT4b = (sim) => buildSealed(sim, s => s.set(12, 64, 0, 'furnace', { facing: 'west', lit: false }))
async function runT4b(context, thinkChanges = null) {
  const w = await world(context, { prefix: 'think-t4b-', inv: { ...KIT, raw_iron: 3, coal: 2 }, build: buildT4b, thinkChanges })
  w.wall = w.sim.sealed
  w.smelt = await w.act('smelt', { item: 'raw_iron', count: 3 }, 12000)
  return w
}
async function checkT4b(ck, w) {
  ck.diagnostic(`T4b ${JSON.stringify({ smelt: w.smelt.value, done: w.smelt.done, ticks: w.smelt.ticks, dug: w.sim.dug.map(d => d.name + '@' + d.at), refusals: w.furnaces.refusals, walks: w.walks.map(x => [x.kind, x.ok, x.err, x.escalate, x.ticks]) })}`)
  finished(ck, 'T4b smelt', w.smelt, w)
  expect(ck, wallDug(w, w.wall).length === 0 && wallStands(w, w.wall).length === 0, () => 'T4b: not one block of Walter\'s wall dug to reach the furnace: ' + JSON.stringify(wallDug(w, w.wall).map(d => d.at)))
  expect(ck, !w.smelt.value || w.smelt.value.ok === false, () => 'T4b: smelt reports it smelted nothing: ' + JSON.stringify(w.smelt.value))
  const fair = playedFairly(w, { context: ck })
  ck.diagnostic(`T4b metrics ${JSON.stringify(fair)}`)
}
test('T4b: the furnace sealed in Walter\'s room: smelt fails cleanly, not one wall block dug, no open out of reach, no hang', async context => {
  await checkT4b(context, await runT4b(context))
})

// T4c: goto into Walter's property: his sealed room is the property box in the base memory (boxes: x 9..16, z -4..4). goto 11 64 0 inside it
// must not dig through the property (the tool's own promise: "never through the property"): it fails cleanly, every wall block stands.
const PROPERTY = { min: [9, 60, -4], max: [16, 72, 4], pad: 0 }
const buildT4c = (sim) => buildSealed(sim, () => {})
async function runT4c(context, thinkChanges = null) {
  const w = await world(context, { prefix: 'think-t4c-', build: buildT4c, memory: { boxes: [PROPERTY] }, thinkChanges })
  w.wall = w.sim.sealed
  w.goto = await w.act('goto', { x: 11, y: 64, z: 0, range: 1 }, 12000)
  return w
}
async function checkT4c(ck, w) {
  ck.diagnostic(`T4c ${JSON.stringify({ goto: w.goto.value, done: w.goto.done, ticks: w.goto.ticks, dug: w.sim.dug.map(d => d.name + '@' + d.at), placed: w.sim.placed.map(p => p.name + '@' + p.at), walks: w.walks.map(x => [x.kind, x.ok, x.err, x.escalate, x.ticks]) })}`)
  finished(ck, 'T4c goto', w.goto, w)
  expect(ck, wallDug(w, w.wall).length === 0 && wallStands(w, w.wall).length === 0, () => 'T4c: goto never digs through the property: ' + JSON.stringify(wallDug(w, w.wall).map(d => d.at)))
  expect(ck, w.goto.value && w.goto.value.ok === false, () => 'T4c: goto reports it could not get in: ' + JSON.stringify(w.goto.value))
  const fair = playedFairly(w, { context: ck })
  ck.diagnostic(`T4c metrics ${JSON.stringify(fair)}`)
}
test('T4c: goto into Walter\'s sealed property fails cleanly: it never digs through the property (the tool\'s promise)', async context => {
  await checkT4c(context, await runT4c(context))
})

// T4d: the intended escalation still works OUTSIDE the property: a goto to 11 64 0 inside a sealed stone pocket that is nobody's property
// (the same room in plain stone, no property box) digs its way in, as the tool documents.
function buildT4d(sim) { buildFloor(sim); sim.pocket = new Set(); for (let x = 8; x <= 16; x++) for (let z = -4; z <= 4; z++) { const edge = x === 8 || x === 16 || z === -4 || z === 4; for (let y = 64; y <= 65; y++) if (edge) { sim.set(x, y, z, 'stone'); sim.pocket.add(cellKey([x, y, z])) } sim.set(x, 66, z, 'stone'); sim.pocket.add(cellKey([x, 66, z])) } }
async function runT4d(context, thinkChanges = null) {
  const w = await world(context, { prefix: 'think-t4d-', build: buildT4d, memory: { boxes: [{ min: [-60, 60, 40], max: [-50, 72, 50], pad: 0 }] }, thinkChanges })
  w.goto = await w.act('goto', { x: 11, y: 64, z: 0, range: 1 }, 20000)
  return w
}
async function checkT4d(ck, w) {
  ck.diagnostic(`T4d ${JSON.stringify({ goto: w.goto.value, ticks: w.goto.ticks, dug: w.sim.dug.map(d => d.name + '@' + d.at), placed: w.sim.placed.map(p => p.name + '@' + p.at), at: w.sim.cell().toArray() })}`)
  finished(ck, 'T4d goto', w.goto, w)
  expect(ck, w.goto.value && w.goto.value.ok === true, () => 'T4d: goto digs its way into a sealed stone pocket outside the property (the documented escalation): ' + JSON.stringify({ res: w.goto.value, walks: w.walks }))
  const fair = playedFairly(w, { context: ck, digOk: d => w.sim.pocket.has(cellKey(d.at)), placeOk: () => true })
  ck.diagnostic(`T4d metrics ${JSON.stringify(fair)}`)
}
test('T4d: goto outside the property still escalates as documented: it digs into a sealed stone pocket that is nobody\'s and arrives', async context => {
  await checkT4d(context, await runT4d(context))
})

// T4e: the bot stands INSIDE Walter's sealed property room (12 64 0) and is asked to goto 0 64 0 outside it. Leaving needs a hole in his
// wall: the go-to fails cleanly instead (rule 3: no digging unless asked), every wall block stands.
async function runT4e(context, thinkChanges = null) {
  const w = await world(context, { prefix: 'think-t4e-', pos: [12.5, 64, 0.5], build: buildT4c, memory: { boxes: [PROPERTY] }, thinkChanges })
  w.wall = w.sim.sealed
  w.goto = await w.act('goto', { x: 0, y: 64, z: 0, range: 1 }, 12000)
  return w
}
async function checkT4e(ck, w) {
  ck.diagnostic(`T4e ${JSON.stringify({ goto: w.goto.value, done: w.goto.done, ticks: w.goto.ticks, dug: w.sim.dug.map(d => d.name + '@' + d.at), walks: w.walks.map(x => [x.kind, x.ok, x.err, x.escalate, x.ticks]) })}`)
  finished(ck, 'T4e goto', w.goto, w)
  expect(ck, wallDug(w, w.wall).length === 0 && wallStands(w, w.wall).length === 0, () => 'T4e: goto never digs out through the property: ' + JSON.stringify(wallDug(w, w.wall).map(d => d.at)))
  expect(ck, w.goto.value && w.goto.value.ok === false, () => 'T4e: goto reports it could not get out: ' + JSON.stringify(w.goto.value))
  const fair = playedFairly(w, { context: ck })
  ck.diagnostic(`T4e metrics ${JSON.stringify(fair)}`)
}
test('T4e: goto out of Walter\'s sealed property from inside it fails cleanly: no hole dug in his wall', async context => {
  await checkT4e(context, await runT4e(context))
})

// ================================================================ T5: controls: the lab catches what it must ================================================================

test('T5a control: an unguarded escalating walk (S.goto at the production default) into the sealed room digs Walter\'s wall, and the lab records it', async context => {
  const w = await world(context, { prefix: 'think-t5a-', build: buildT4c })
  const r = await w.drive(() => w.S.goto(new goals.GoalNear(11, 64, 0, 1), { ms: 20000 }), 20000)
  assert.ok(r.done, 'the walk ended')
  assert.ok(wallDug(w, w.sim.sealed).length > 0, 'the escalation dug the wall: ' + JSON.stringify({ res: r.value, walks: w.walks }))
  const ck = { soft: [], diagnostic() {} }
  playedFairly(w, { context: ck })
  assert.ok(ck.soft.some(s => /no unauthorised dig/.test(s)), 'playedFairly flags the wall dig: ' + JSON.stringify(ck.soft))
})

test('T5b control: a chest opened from outside the sealed room is refused and hangs; a back-face click is refused', async context => {
  const w = await world(context, { prefix: 'think-t5b-', inv: { ...KIT, cobblestone: 4 }, build: (sim) => { buildT1c(sim); sim.set(3, 64, -2, 'cobblestone') }, chests: { [cellKey(T1C_CHEST)]: { bread: 20 } } })
  const open = await w.drive(() => w.bot.openContainer(w.bot.blockAt(v(...T1C_CHEST))), 200)
  assert.equal(open.done, false, 'the open never resolves')
  assert.equal(w.chests.refusals.length, 1, JSON.stringify(w.chests.refusals))
  const place = await w.drive(() => w.S.placeAgainst(w.bot.blockAt(v(3, 64, -2)), v(1, 0, 0), 'cobblestone'), 200)
  assert.equal(place.value, false)
  assert.ok(w.sim.refused.some(r => r.why === 'place-face-not-in-view'), JSON.stringify(w.sim.refused))
  const ck = { soft: [], diagnostic() {} }
  playedFairly(w, { context: ck })
  assert.ok(ck.soft.some(s => /nothing refused/.test(s)), JSON.stringify(ck.soft))
})

// ================================================================ mutants: every fix, reverted alone, fails its scenario ================================================================
// Each row compiles think.js with ONE fix taken back out and runs the scenario that exposed it: the scenario must fail, with the failure
// named here (so the fix, not something else, is what the scenario needs).
const MUTANTS = [
  { id: 'M1', fix: 'GROUPS.logs is LOG_RE (the Earth map\'s *_wood)', changes: [["  logs: LOG_RE,", "  logs: /_log$/,"]], run: runT1b, check: checkT1b, expect: /T1b: fetch logs takes/ },
  { id: 'M2', fix: 'GROUPS.wood names LOG_RE too', changes: [["  wood: new RegExp('(' + LOG_RE.source + ')|_planks$|^stick$'),", "  wood: /_(log|planks)$|^stick$/,"]], run: runT1b, check: checkT1b, expect: /T1b: fetch wood takes/ },
  { id: 'M3', fix: 'a chest whose lid is blocked is not clicked', changes: [["    if (/chest$/.test(b.name) && lidShut(p)) return { err: 'its lid is blocked by the block on top' }\n", '']], run: runT1d, check: checkT1d, expect: /T1d fetch: the call finished|T1d: the chest under a block is not clicked/ },
  { id: 'M4', fix: 'openChestAt: the walk to the chest is plain', changes: [["const r = await S.goto(new goals.GoalNear(p.x, p.y, p.z, 3), { dig: false, ms: 60000, escalate: false })", "const r = await S.goto(new goals.GoalNear(p.x, p.y, p.z, 3), { dig: false, ms: 60000 })"]], run: runT1c, check: checkT1c, expect: /T1c: not one block of Walter's wall dug/ },
  { id: 'M5', fix: 'openChestAt: the approach does not escalate', changes: [["{ dig: false, tries: 3, escalate: false, digTerrain: false }", "{ dig: false, tries: 3, digTerrain: false }"]], run: runT1c, check: checkT1c, expect: /T1c: not one block of Walter's wall dug/ },
  { id: 'M6', fix: 'openChestAt: the approach digs nothing its ray meets', changes: [["{ dig: false, tries: 3, escalate: false, digTerrain: false }", "{ dig: false, tries: 3, escalate: false }"]], run: runT1c, check: checkT1c, expect: /T1c: not one block of Walter's wall dug/ },
  { id: 'M7', fix: 'sleep: the walk to the bed is plain', changes: [["{ dig: false, ms: 120000, escalate: false })", "{ dig: false, ms: 120000 })"]], run: runT2b, check: checkT2b, expect: /T2b: not one block of Walter's wall dug/ },
  { id: 'M8', fix: 'dig: the approach does not escalate', changes: [["S.mine(b, { dig: true, escalate: false, digTerrain: false })", "S.mine(b, { dig: true, digTerrain: false })"]], run: runT3b, check: checkT3b, expect: /T3b: no digging through Walter's shell/ },
  { id: 'M9', fix: 'dig: the approach digs nothing its ray meets', changes: [["S.mine(b, { dig: true, escalate: false, digTerrain: false })", "S.mine(b, { dig: true, escalate: false })"]], run: runT3b, check: checkT3b, expect: /T3b: no digging through Walter's shell/ },
  { id: 'M10', fix: 'place: the face in reach and view (S.canClickFace)', changes: [["    if (!S.canClickFace(ref, face)) return fail('that face is out of reach or not in view', 'goto within 4 of it first, with nothing in between')\n", '']], run: (c, t) => runT3c(c, t, ['far']), check: checkT3c, expect: /place-out-of-reach/ },
  { id: 'M11', fix: 'place: the face turned to the eye', changes: [["    if ((e.x - fc.x) * face.x + (e.y - fc.y) * face.y + (e.z - fc.z) * face.z <= 0.05) return fail('that face is turned away from you', 'stand on the side it faces, or name the face turned to you')\n", '']], run: (c, t) => runT3c(c, t, ['back']), check: checkT3c, expect: /place-face-not-in-view/ },
  { id: 'M12', fix: 'place: never into a body', changes: [["    if (S.bodyIn(cell)) return fail('a body (you or a mob) is where the block would go', 'step aside first')\n", '']], run: (c, t) => runT3c(c, t, ['own']), check: checkT3c, expect: /body-in-the-way/ },
  { id: 'M13', fix: 'smelt: the walks inside S.smelt are plain', changes: [['const got = await plainWalks(() => S.smelt(item, n))', 'const got = await S.smelt(item, n)']], run: runT4b, check: checkT4b, expect: /T4b: not one block of Walter's wall dug/ },
  { id: 'M14', fix: 'goto: a target on the property is a plain walk', changes: [['const onProperty = mem.noDig(v(t.x, t.y, t.z)) || mem.noDig(pos())', 'const onProperty = mem.noDig(pos())']], run: runT4c, check: checkT4c, expect: /T4c: goto never digs through the property/ },
  { id: 'M15', fix: 'goto: a start on the property is a plain walk', changes: [['const onProperty = mem.noDig(v(t.x, t.y, t.z)) || mem.noDig(pos())', 'const onProperty = mem.noDig(v(t.x, t.y, t.z))']], run: runT4e, check: checkT4e, expect: /T4e: goto never digs out through the property/ }
]
for (const m of MUTANTS) {
  test(`${m.id} mutant: without "${m.fix}" its scenario fails`, async context => {
    const failures = await failuresOf(() => m.run(context, m.changes), m.check)
    context.diagnostic(`${m.id} ${JSON.stringify(failures.map(f => f.slice(0, 220)))}`)
    assert.ok(failures.some(f => m.expect.test(f)), `${m.id}: the scenario must fail with ${m.expect} once the fix is reverted: ` + JSON.stringify(failures))
  })
}
