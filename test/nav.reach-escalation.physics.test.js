'use strict'
// brain/nav/reach.js + brain/nav/navigator.js ESCALATION (Wave 17C): the go-to that does not give up (level 1: the pathfinder in dig mode with
// digging, bridging and 1x1 towers; level 2: the hand-driven beeline that digs, bridges, pillars; level 3: sidesteps) on REAL
// mineflayer-pathfinder + prismarine-physics + minecraft-data 1.21.6 + brain/los.js (tools/ladderlab/world over test/nav.helpers): offline,
// virtual time, no server. The Navigator runs at its PRODUCTION default `escalate: true` with the production reach defaults (think times,
// plan budgets), wired as brain/nav/index.js wires it (los: { canSee, ensure } from brain/los.js).
//
// Model rules (what the lab enforces; a breach is refused and recorded in sim.refused, the same hands as #809 / #811 / #812 / #817):
//   - dig: the eye (feet + 1.62) within 4.5 of the block (eye to the nearest point of its cube) and a clear voxel ray from the eye to its
//     centre or one of its six face points that first hits this block: never through an unbroken block. Dig time is prismarine-block's
//     vanilla digTime for the item in hand, 5x slower while not on the ground. A dig with water or lava on one of its six sides is recorded
//     as `wet`. Drops are item entities (vanilla popResource scatter, 10 tick pickup delay, the pickup box).
//   - place: the clicked block must be a solid, non-liquid block; the target cell empty air; the clicked face within 4.5 of the eye, turned
//     to the eye (dot > 0.05) and in view (a clear ray to its centre). A solid block NEVER goes into the player's 0.6 x 1.8 x 0.6 box
//     (`player-in-the-way`): a pillar block goes under the feet only once the jump has lifted the feet to the top of that cell.
//   - fall damage (vanilla): the fall distance accumulates while airborne and resets in water; landing deals fall - 3.
//   - fairness: every physics tick on the ground moves under 0.35 blocks, an airborne one under 0.52 as in vanilla (no teleport, no flight).
//   - clean hand-back: after the go-to (arrival, give-up or abort) no key is held, the pathfinder has no goal, its Movements are the plain
//     ones again (canDig false, allow1by1towers false), dig mode is left and no listener is left behind.
// NOT modelled (unproven on a live server): mobs, hunger, liquid FLOW (liquids stay source blocks), gravel and sand falling, server-side
// inventory desync, real packet latency, chunk loading, item merging and despawn, tool wear.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path')
const Module = require('node:module')
const { legacyMovements, Vec3, mcData, Block } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const losLib = require('../brain/los')
const { goals } = require('mineflayer-pathfinder')

const REACH = 4.5
const key = (p) => `${p.x},${p.y},${p.z}`
const v = (x, y, z) => new Vec3(x, y, z)

// ---------------------------------------------------------------- mutants ----------------------------------------------------------------

// The production Navigator, or one whose brain/nav/reach.js and/or brain/nav/navigator.js are compiled from their text with `changes`
// ({ reach: [[from, to], ...], navigator: [[from, to], ...] }). reach.js goes in first so the navigator's require('./reach') finds the mutant;
// the require cache is put back afterwards.
const NAV_FILES = { reach: require.resolve('../brain/nav/reach'), navigator: require.resolve('../brain/nav/navigator') }
function loadNav(changes = null) {
  if (!changes) return require('../brain/nav/navigator').Navigator
  const saved = new Map(Object.values(NAV_FILES).map(f => [f, require.cache[f]]))
  try {
    for (const name of ['reach', 'navigator']) {
      const file = NAV_FILES[name]
      let source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
      for (const [a, b] of changes[name] || []) {
        assert.ok(source.includes(a), `the mutation target is still in brain/nav/${name}.js: ${a}`)
        source = source.split(a).join(b)
      }
      const copy = new Module(file, module)
      copy.filename = file
      copy.paths = Module._nodeModulePaths(path.dirname(file))
      require.cache[file] = copy
      copy._compile(source, file)
      copy.loaded = true
    }
    return require.cache[NAV_FILES.navigator].exports.Navigator
  } finally {
    for (const [file, mod] of saved) { if (mod) require.cache[file] = mod; else delete require.cache[file] }
  }
}

// ---------------------------------------------------------------- virtual time, step log, falls (as in #817) ----------------------------------------------------------------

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

function stepLog(sim, bot) {
  const steps = []
  let last = bot.entity.position.clone(), wasAirborne = !bot.entity.onGround
  const snapped = (value, before) => value !== before && Math.abs(value - Math.floor(value) - 0.5) < 1e-9
  // `recentred`: mineflayer-pathfinder's fullStop() sets x or z to the exact block centre (it clears the keys, but the executor may press them
  // again in the same tick, so a snap is told by the exact .5, not by idle keys as in #817); playedFairly bounds each snap below 0.85
  bot.on('physicsTick', () => {
    const here = bot.entity.position
    steps.push({ tick: sim.ticks, distance: Math.hypot(here.x - last.x, here.z - last.z), dy: here.y - last.y, recentred: snapped(here.x, last.x) || snapped(here.z, last.z), airborne: !!bot.controlState.jump || !bot.entity.onGround || wasAirborne })
    // the landing tick moves with the momentum of the air (vanilla applies ground friction after the move): it counts as airborne
    wasAirborne = !!bot.controlState.jump || !bot.entity.onGround
    last = here.clone()
  })
  return steps
}
const walkedOf = steps => steps.reduce((sum, step) => sum + step.distance, 0)

// vanilla fall damage: the fall distance grows while the body drops through the air, resets on a ladder (climbable) or in water, and a
// landing deals (fall - 3) half-hearts
function fallTracker(sim, bot) {
  const falls = []
  let fall = 0, lastY = bot.entity.position.y
  bot.on('physicsTick', () => {
    const p = bot.entity.position, feet = bot.blockAt(p.floored())
    const climbable = !!feet && /^(ladder|vine|scaffolding)$/.test(feet.name)
    const dy = p.y - lastY
    lastY = p.y
    if (climbable || bot.entity.isInWater) { fall = 0; return }
    if (dy < 0) fall -= dy
    if (bot.entity.onGround) {
      if (fall > 3) falls.push({ tick: sim.ticks, fall: +fall.toFixed(2), damage: Math.ceil(fall - 3), at: p.floored().toArray() })
      fall = 0
    }
  })
  return falls
}

// ---------------------------------------------------------------- hands: digging with real dig times, item entities, placing (as in #817) ----------------------------------------------------------------

const fullCube = (b) => !!b && b.shapes && b.shapes.length === 1 && b.shapes[0].join() === '0,0,0,1,1,1'
const FACE_POINTS = [[0, 0, 0], [0.45, 0, 0], [-0.45, 0, 0], [0, 0.45, 0], [0, -0.45, 0], [0, 0, 0.45], [0, 0, -0.45]]
const DROPS = { stone: 'cobblestone', cobblestone: 'cobblestone', dirt: 'dirt', grass_block: 'dirt', gravel: 'gravel', andesite: 'andesite', deepslate: 'cobbled_deepslate', torch: 'torch', wall_torch: 'torch', ladder: 'ladder' }
const LIQUID = /^(water|lava)$/
const INTERACTABLE = /(^|_)(chest|furnace|crafting_table|barrel|door|trapdoor|fence_gate|smoker|anvil|bed|lever|button)$/
const SIX = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
const FACING = { '1,0': 'east', '-1,0': 'west', '0,1': 'south', '0,-1': 'north' }

// a seeded generator: the drop scatter is the same on every run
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

  // item entities: vanilla popResource scatter, 10 tick pickup delay, the pickup box; they fall 0.4 a tick onto the first solid block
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
      if (under && under.boundingBox !== 'empty' && under.name !== 'ladder') e.y = Math.max(ny, Math.floor(ny) + 1)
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
    // (a neighbour outside the lab's bounds is unloaded: no block, not wet)
    const nameAt = (x, y, z) => { const b = bot.blockAt(v(x, y, z)); return b ? b.name : 'void' }
    const wet = SIX.filter(([dx, dy, dz]) => LIQUID.test(nameAt(at[0] + dx, at[1] + dy, at[2] + dz))).map(([dx, dy, dz]) => nameAt(at[0] + dx, at[1] + dy, at[2] + dz))
    sim.clear(...at)
    // what hung on the dug block falls off it (vanilla): a ladder or wall torch on one of its sides, a torch on its top
    for (const [dx, dy, dz] of SIX) {
      const q = [at[0] + dx, at[1] + dy, at[2] + dz], qb = bot.blockAt(v(...q))
      if (!qb) continue
      const facing = qb.getProperties && qb.getProperties().facing, d = { east: [1, 0], west: [-1, 0], south: [0, 1], north: [0, -1] }[facing]
      const hangs = (/^(ladder|wall_torch)$/.test(qb.name) && d && dy === 0 && q[0] - d[0] === at[0] && q[2] - d[1] === at[2]) || (qb.name === 'torch' && dy === 1)
      if (!hangs) continue
      sim.clear(...q)
      sim.popped.push({ tick: sim.ticks, name: qb.name, at: q, by: at })
      spawn(DROPS[qb.name], 1, v(q[0] + 0.5, q[1] + 0.25, q[2] + 0.5))
    }
    sim.dug.push({ tick: sim.ticks, name, at, held: hand ? hand.name : null, onGround, ticks, wet: wet.length ? wet : null, from: bot.entity.position.floored().toArray(), y: +bot.entity.position.y.toFixed(3), vy: +bot.entity.velocity.y.toFixed(3), keys: Object.keys(bot.controlState).filter(k => bot.controlState[k]).join('+') })
    const harvest = block.harvestTools ? !!(hand && block.harvestTools[hand.type]) : true
    if (DROPS[name] && harvest) spawn(DROPS[name], 1, block.position.offset(0.25 + random() * 0.5, 0.25, 0.25 + random() * 0.5))
    bot.emit('blockUpdate', block, bot.blockAt(block.position))
  }
  // the player's box (0.6 x 1.8 x 0.6) against a box in world coordinates (strict overlap: touching is not overlapping)
  const boxHitsPlayer = (x0, y0, z0, x1, y1, z1) => { const p = bot.entity.position; return p.x - 0.3 < x1 && p.x + 0.3 > x0 && p.y < y1 && p.y + 1.8 > y0 && p.z - 0.3 < z1 && p.z + 0.3 > z0 }
  const inPlayer = (c) => boxHitsPlayer(c.x, c.y, c.z, c.x + 1, c.y + 1, c.z + 1)
  // the collision shapes the placed block would have (prismarine-block, with its properties)
  const shapeHitsPlayer = (c, name, props) => {
    const b = Block.fromProperties(name, props, 0)
    return (b.shapes || []).some(([a, bb, cc, d, e, f]) => boxHitsPlayer(c.x + a, c.y + bb, c.z + cc, c.x + d, c.y + e, c.z + f))
  }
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
    let name = held.name, props = {}
    if (!mcData.blocksByName[name]) refuse('not-a-block:' + name, at)
    if (name === 'torch') {
      if (face.y < 0) refuse('torch-on-a-bottom-face', at)
      if (!fullCube(clicked)) refuse('torch-on-a-partial-face', at)
      if (face.y === 0) { name = 'wall_torch'; props = { facing: FACING[`${face.x},${face.z}`] } }
    } else if (name === 'ladder') {
      if (face.y !== 0) refuse('ladder-on-a-floor-or-ceiling', { at, face: face.toArray() })
      if (!fullCube(clicked)) refuse('ladder-on-a-partial-block', { at, ref: clicked.name })
      props = { facing: FACING[`${face.x},${face.z}`], waterlogged: false }
      if (shapeHitsPlayer(t, name, props)) refuse('player-in-the-way-of-the-ladder-plate', at)
    } else if (inPlayer(t)) refuse('player-in-the-way', at)
    sim.set(...at, name, props)
    held.count--
    sim.placed.push({ tick: sim.ticks, name, at, ref: ref.position.toArray(), face: face.toArray(), from: bot.entity.position.toArray().map(n => +n.toFixed(2)) })
    bot.emit('blockUpdate', cur, bot.blockAt(t))
  }
  bot._placeBlockWithOptions = (ref, face) => bot.placeBlock(ref, face)
  return { eye, hitDistance, seen, spawn, spawned, pickups, lying, inPlayer, faceSeen, digging: () => digging }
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

// every dig and place allowed by `digOk` / `placeOk`, nothing refused, nothing popped, no wet dig, no fall damage, never in lava; every tick
// a physics step (no teleport, no flight)
function playedFairly(ck, s, { digOk = () => true, placeOk = () => true, label = '' } = {}) {
  const { sim, steps, falls, lava } = s
  expect(ck, sim.refused.length === 0, () => label + ': nothing refused (reach, line of sight, a face turned away, the player in the way, a click on air): ' + JSON.stringify(summarizeRefused(sim.refused)))
  expect(ck, sim.popped.length === 0, () => label + ': nothing hanging falls off: ' + JSON.stringify(sim.popped))
  expect(ck, sim.dug.filter(d => d.wet).length === 0, () => label + ': no dig beside water or lava: ' + JSON.stringify(sim.dug.filter(d => d.wet).map(d => d.name + '@' + d.at + ' wet ' + d.wet)))
  expect(ck, sim.dug.filter(d => !digOk(d)).length === 0, () => label + ': no unauthorised dig: ' + JSON.stringify(sim.dug.filter(d => !digOk(d)).map(d => d.name + '@' + d.at + ' from ' + d.from)))
  expect(ck, sim.placed.filter(p => !placeOk(p)).length === 0, () => label + ': no unauthorised placement: ' + JSON.stringify(sim.placed.filter(p => !placeOk(p)).map(p => p.name + '@' + p.at)))
  expect(ck, falls.length === 0, () => label + ': no fall damage: ' + JSON.stringify(falls))
  expect(ck, lava.length === 0, () => label + ': never in lava: ' + JSON.stringify(lava.slice(0, 5)))
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  expect(ck, physics.every(step => step.distance < (step.airborne ? 0.52 : 0.35)), () => label + ': no teleport: ' + JSON.stringify(physics.filter(step => step.distance >= (step.airborne ? 0.52 : 0.35)).slice(0, 5)))
  expect(ck, snaps.every(step => step.distance < 0.85), () => label + ': no long snap: ' + JSON.stringify(snaps.slice(0, 5)))
  expect(ck, steps.every(step => step.dy < 0.65), () => label + ': no flight: never more than a jump up in one tick')
  return { ticks: steps.length, walked: +walkedOf(steps).toFixed(1), maxPhysicsStep: +Math.max(0, ...physics.map(step => step.distance)).toFixed(3), snaps: snaps.length, digs: sim.dug.length, places: sim.placed.length, refused: sim.refused.length, airborneDigs: sim.dug.filter(d => !d.onGround).length, falls: falls.length }
}
function summarizeRefused(list) {
  const by = {}
  for (const r of list) by[r.why] = (by[r.why] || 0) + 1
  return { total: list.length, by, first: list.slice(0, 3) }
}

// ---------------------------------------------------------------- one bot, the production Navigator ----------------------------------------------------------------

const EVENTS = ['physicsTick', 'blockUpdate', 'goal_updated', 'path_update', 'goal_reached', 'path_reset', 'heldItemChanged', 'path_stop']

async function world(context, { pos = [0.5, 64, 0.5], bounds, inv, build, changes = null, reach = {} }) {
  const Navigator = loadNav(changes)
  const sim = makeLab({ pos, bounds, inv })
  const bot = sim.bot
  build(sim)
  legacyMovements(bot)
  virtualTime(context, sim, bot)
  await sim.settle(10)
  bot.quickBarSlot = 0
  sim.popped = []
  const bag = {
    cap: 36,
    used: () => bot.inventory.items().reduce((n, item) => n + Math.ceil(item.count / ((mcData.itemsByName[item.name] || {}).stackSize || 64)), 0),
    room: (name) => { const size = (mcData.itemsByName[name] || {}).stackSize || 64, it = bot.inventory.items().find(i => i.name === name); return bag.used() < bag.cap || (!!it && it.count % size !== 0) }
  }
  bot.inventory.emptySlotCount = () => Math.max(0, bag.cap - bag.used())
  const hands = installHands(sim, bot, bag)
  // using a block (a door) follows the dig rules: in reach and in view (Walter's rule 1: nothing through walls)
  const serverActivate = bot.activateBlock
  bot.activateBlock = async (block) => {
    const at = block.position.toArray()
    const refuse = (why) => { sim.refused.push({ tick: sim.ticks, why, at, from: bot.entity.position.toArray().map(n => +n.toFixed(2)) }); throw new Error('refused: ' + why) }
    if (hands.hitDistance(block) > REACH) refuse('use-out-of-reach')
    if (!hands.seen(block)) refuse('use-no-line-of-sight')
    return serverActivate(block)
  }
  const logs = []
  let nav = null
  const los = {
    canSee: (b) => losLib.canSee(bot, b),
    ensure: (o) => losLib.ensureLineOfSight({ bot, goals, tryGoto: (g, label, ms) => nav.goto(g, { label, ms }), ...o })
  }
  nav = new Navigator({ bot, goals, log: (m) => logs.push(`${sim.ticks} ${m}`), los, config: { escalate: true, reach } })
  nav.attach()
  context.after(() => { try { nav.detach() } catch { /* ignore */ } sim.dispose() })
  assert.equal(nav.cfg.escalate, true, 'the production default: a go-to the plain planner cannot solve escalates unless told not to')
  const falls = fallTracker(sim, bot)
  const steps = stepLog(sim, bot)
  const lava = []
  bot.on('physicsTick', () => { if (bot.entity.isInLava) lava.push(sim.ticks) })
  const listeners = () => Object.fromEntries(EVENTS.map(e => [e, bot.listenerCount(e)]))
  const base = listeners()
  // one production nav.goto to its end in physics ticks; `onTick` runs every tick (an abort is fired from it)
  async function go(goal, opts = {}, { maxTicks = 8000, onTick = null, after = 60 } = {}) {
    let res = null, error = null, done = false
    const t0 = sim.ticks
    nav.goto(goal, { label: 'lab', ...opts }).then(x => { res = x }, e => { error = e }).finally(() => { done = true })
    await sim.run(() => { if (onTick) onTick(); return done }, maxTicks)
    assert.ok(done, 'the go-to did not end within ' + maxTicks + ' ticks: ' + JSON.stringify({ logs: logs.slice(-15), at: bot.entity.position, refused: summarizeRefused(sim.refused) }, null, 1))
    const endTick = sim.ticks
    if (after) await sim.run(null, after)
    return { res, error, ticks: endTick - t0, endTick }
  }
  return { sim, bot, nav, logs, hands, falls, steps, lava, listeners, base, go }
}

// after the go-to, whatever its end: no key held, no goal, the plain Movements back (canDig and 1x1 towers off), dig mode left, no run in
// flight and no listener left behind
function handedBackCleanly(ck, s, label) {
  const { bot, nav } = s
  const mv = bot.pathfinder.movements
  expect(ck, !!mv && mv.canDig === false && mv.allow1by1towers === false && mv === nav.mv, () => label + ': the plain Movements are back (canDig ' + (mv && mv.canDig) + ', allow1by1towers ' + (mv && mv.allow1by1towers) + ', same as nav.mv ' + (mv === nav.mv) + ')')
  expect(ck, nav.digDepth === 0 && !(nav._dig && nav._dig.prev), () => label + ': dig mode left (digDepth ' + nav.digDepth + ')')
  const held = Object.keys(bot.controlState).filter(k => bot.controlState[k])
  expect(ck, held.length === 0, () => label + ': no key left held: ' + held.join('+'))
  expect(ck, !bot.pathfinder.goal, () => label + ': the pathfinder has no goal left')
  expect(ck, !nav.reach.run && !nav.current && !nav.owner, () => label + ': no run in flight: ' + JSON.stringify({ run: !!nav.reach.run, current: !!nav.current, owner: !!nav.owner }))
  // the dig-mode Movements are kept for the next escalation (navigator.enterDigMode builds them once) with their one cache-invalidating
  // blockUpdate listener (brain/nav/movements.js configure); nav.detach() drops them. That one is allowed; any other is a leak.
  const now = s.listeners(), allowed = { ...s.base, blockUpdate: s.base.blockUpdate + (nav._dig ? 1 : 0) }
  const leaked = EVENTS.filter(e => now[e] > allowed[e]).map(e => `${e} ${allowed[e]}->${now[e]}`)
  if (process.env.LAB_DEBUG && leaked.length) for (const e of EVENTS) for (const l of bot.listeners(e)) ck.diagnostic('LISTENER ' + e + ' ' + String(l).slice(0, 160).replace(/\s+/g, ' '))
  expect(ck, leaked.length === 0, () => label + ': no listener left behind: ' + leaked.join(', '))
}
const nearCell = (bot, [x, y, z], h = 0.6) => { const p = bot.entity.position; return Math.hypot(p.x - (x + 0.5), p.z - (z + 0.5)) <= h && Math.floor(p.y + 0.01) === y }
const brief = (s) => ({ dug: s.sim.dug.map(d => d.name + '@' + d.at + (d.onGround ? '' : ' airborne')), placed: s.sim.placed.map(p => p.name + '@' + p.at + ' ref ' + p.ref + ' face ' + p.face + ' from ' + p.from), refused: summarizeRefused(s.sim.refused), falls: s.falls, at: s.bot.entity.position.toArray().map(n => +n.toFixed(2)), logs: s.logs.filter(l => !/nav attached/.test(l)).slice(-14) })
const SCAFFOLD_NAMES = /^(cobblestone|dirt|stone|cobbled_deepslate|netherrack)$/

// ================================================================ N1: pillar up a 3-high cliff ================================================================
// Stone ground at y63; an obsidian cliff x 4..14, y 64..66 (its top is standing level 67) across the whole world (z -4..4): no stairs, no
// way round, and obsidian is on the never-dig list, so the only way up is a pillar. The bot at 0.5 64 0.5 with 32 cobblestone; the target
// is the cliff top 8 67 0.
const N1_BOUNDS = { x0: -6, x1: 14, y0: 56, y1: 80, z0: -4, z1: 4 }
function buildN1(sim) {
  sim.fill(-6, 63, -4, 14, 63, 4, 'stone')
  sim.fill(4, 64, -4, 14, 66, 4, 'obsidian')
}
async function runN1(context, { changes = null, onTick = null, abort = null } = {}) {
  const s = await world(context, { bounds: N1_BOUNDS, inv: { cobblestone: 32 }, build: buildN1, changes })
  s.run = await s.go(new goals.GoalBlock(8, 67, 0), { maxMs: 120000, isAborted: abort ? () => abort.now : undefined }, { maxTicks: 6000, onTick: onTick ? () => onTick(s) : null })
  return s
}
async function checkN1(ck, s) {
  const { sim, bot, run } = s
  ck.diagnostic('N1 ' + JSON.stringify({ res: run.res, error: run.error && run.error.stack, ticks: run.ticks, ...brief(s) }))
  assert.equal(run.error, null, String(run.error && run.error.stack))
  expect(ck, run.res && run.res.ok === true && nearCell(bot, [8, 67, 0], 1.2), () => 'N1: arrives on the cliff top at 8 67 0: ' + JSON.stringify({ res: run.res, at: bot.entity.position }))
  expect(ck, sim.refused.filter(r => r.why === 'player-in-the-way').length === 0, () => 'N1: no pillar click into its own box: ' + JSON.stringify(summarizeRefused(sim.refused.filter(r => r.why === 'player-in-the-way'))))
  expect(ck, sim.refused.filter(r => r.why === 'clicked-a-non-solid-block').length === 0, () => 'N1: no click on air: ' + JSON.stringify(summarizeRefused(sim.refused.filter(r => r.why === 'clicked-a-non-solid-block'))))
  const fair = playedFairly(ck, s, { label: 'N1', digOk: d => d.name !== 'obsidian', placeOk: p => SCAFFOLD_NAMES.test(p.name) && p.at[0] < 4 })
  expect(ck, sim.placed.length <= 6, () => 'N1: a 3-high pillar costs about 3 blocks, not ' + sim.placed.length)
  handedBackCleanly(ck, s, 'N1')
  ck.diagnostic('N1 metrics ' + JSON.stringify({ runTicks: run.ticks, ...fair, cobblestoneLeft: sim.count('cobblestone') }))
}
test('N1: an escalating go-to up a 3-high cliff it cannot dig pillars up with no click into its own box and no click on air, and arrives on top', async context => {
  await checkN1(context, await runN1(context))
})

// ================================================================ N2: bridge a gap over a deep drop ================================================================
// Stone ground at y63 on both sides of a gap across the whole world (z -3..3); the bottom of the gap is stone at y44 (a 19-block drop).
// A: a 3-wide gap (x 3..5), target 10 64 0. B: a 5-wide gap (x 3..7: no jump crosses it), target 12 64 0. 32 cobblestone in the bag.
const N2_BOUNDS = { x0: -6, x1: 18, y0: 40, y1: 72, z0: -3, z1: 3 }
function buildN2(gap) {
  return (sim) => {
    sim.fill(-6, 63, -3, 2, 63, 3, 'stone')
    sim.fill(3 + gap, 63, -3, 18, 63, 3, 'stone')
    sim.fill(-6, 44, -3, 18, 44, 3, 'stone')
  }
}
async function runN2(context, { gap = 3, changes = null } = {}) {
  const s = await world(context, { bounds: N2_BOUNDS, inv: { cobblestone: 32 }, build: buildN2(gap), changes })
  s.gap = gap
  s.target = [3 + gap + 4, 64, 0]
  s.run = await s.go(new goals.GoalBlock(...s.target), { maxMs: 120000 }, { maxTicks: 6000 })
  return s
}
async function checkN2(ck, s) {
  const { sim, bot, run } = s
  const label = 'N2' + (s.gap === 3 ? 'A' : 'B')
  ck.diagnostic(label + ' ' + JSON.stringify({ res: run.res, error: run.error && run.error.stack, ticks: run.ticks, ...brief(s) }))
  assert.equal(run.error, null, String(run.error && run.error.stack))
  expect(ck, run.res && run.res.ok === true && nearCell(bot, s.target, 1.2), () => label + ': arrives across the gap: ' + JSON.stringify({ res: run.res, at: bot.entity.position }))
  expect(ck, bot.entity.position.y > 62, () => label + ': never fell into the gap: y ' + bot.entity.position.y.toFixed(2))
  const fair = playedFairly(ck, s, { label, digOk: () => false, placeOk: p => SCAFFOLD_NAMES.test(p.name) && p.at[1] === 63 && p.at[0] >= 3 && p.at[0] < 3 + s.gap })
  handedBackCleanly(ck, s, label)
  ck.diagnostic(label + ' metrics ' + JSON.stringify({ runTicks: run.ticks, ...fair, cobblestoneLeft: sim.count('cobblestone') }))
}
test('N2 A: an escalating go-to across a 3-wide gap over a 19-block drop crosses it fairly (bridged from faces in reach and view, or jumped), never falls', async context => {
  await checkN2(context, await runN2(context, { gap: 3 }))
})
test('N2 B: an escalating go-to across a 5-wide gap (too wide to jump) bridges it from faces in reach and view with no refused click, never falls', async context => {
  await checkN2(context, await runN2(context, { gap: 5 }))
})

// ================================================================ N3: dig through a 2-thick barrier ================================================================
// Stone ground at y63; a barrier x 5..6 from y64 up to the top of the world (y72) across the whole world (z -3..3): no way over or round.
// The bot at 0.5 64 0.5 with a stone pickaxe and 16 cobblestone; target 10 64 0.
//   A: the barrier is stone: it digs through (each dig in reach and in view, nothing dug through another block) and arrives.
//   B: the barrier is obsidian (on the never-dig list): it gives up cleanly, nothing of the barrier dug.
//   C: stone, with a wall of lava right behind it (x 7): it gives up cleanly, no dig beside the lava, never in lava.
//   D: stone, with a wall of water right behind it (x 7): no dig beside the water (it would flood the tunnel).
//   E: a cobblestone wall of the base (reach.baseCenter 0,0): it digs through, arrives, and puts the wall back from the far side.
const N3_BOUNDS = { x0: -4, x1: 14, y0: 56, y1: 72, z0: -3, z1: 3 }
function buildN3(kind) {
  return (sim) => {
    sim.fill(-4, 63, -3, 14, 63, 3, 'stone')
    sim.fill(5, 64, -3, 6, 72, 3, kind === 'obsidian' ? 'obsidian' : kind === 'base' ? 'cobblestone' : 'stone')
    if (kind === 'lava') sim.fill(7, 64, -3, 7, 72, 3, 'lava', { level: 0 })
    if (kind === 'water') sim.fill(7, 64, -3, 7, 72, 3, 'water', { level: 0 })
  }
}
async function runN3(context, { kind = 'stone', changes = null, maxMs = 120000, onTick = null, abort = null } = {}) {
  const s = await world(context, { bounds: N3_BOUNDS, inv: { stone_pickaxe: 1, cobblestone: 16 }, build: buildN3(kind), changes, reach: kind === 'base' ? { baseCenter: { x: 0, z: 0 }, baseRadius: 40 } : {} })
  s.kind = kind
  s.maxMs = maxMs
  s.run = await s.go(new goals.GoalBlock(10, 64, 0), { maxMs, isAborted: abort ? () => abort.now : undefined }, { maxTicks: 9000, onTick: onTick ? () => onTick(s) : null, after: kind === 'base' ? 600 : 60 })
  return s
}
const inBarrier = (d) => d.at[0] >= 5 && d.at[0] <= 6 && d.at[1] >= 64 && d.at[1] <= 72
async function checkN3(ck, s) {
  const { sim, bot, run, kind } = s
  const label = 'N3 ' + kind
  ck.diagnostic(label + ' ' + JSON.stringify({ res: run.res, error: run.error && run.error.stack, ticks: run.ticks, ...brief(s) }))
  assert.equal(run.error, null, String(run.error && run.error.stack))
  if (kind === 'stone' || kind === 'base') {
    expect(ck, run.res && run.res.ok === true && nearCell(bot, [10, 64, 0], 1.2), () => label + ': digs through and arrives: ' + JSON.stringify({ res: run.res, at: bot.entity.position }))
    expect(ck, sim.dug.filter(inBarrier).length <= 8, () => label + ': a tunnel through a 2-thick wall is about 4 blocks, not ' + sim.dug.filter(inBarrier).length)
  } else {
    expect(ck, run.res && run.res.ok === false, () => label + ': gives up (there is no fair way through): ' + JSON.stringify(run.res))
    // maxMs is "the total time one go-to may spend escalating" (reach.js DEFAULTS): the plain attempt before it and one move in flight on top
    expect(ck, run.ticks <= s.maxMs / 50 + 200, () => label + ': gives up within its time budget (' + s.maxMs + ' ms = ' + s.maxMs / 50 + ' ticks): ' + run.ticks + ' ticks')
  }
  if (kind === 'obsidian') expect(ck, sim.dug.filter(d => d.name === 'obsidian').length === 0, () => label + ': never digs the never-dig wall')
  if (kind === 'base') {
    const holes = []
    for (const d of sim.dug.filter(d => d.name === 'cobblestone')) if (sim.blockName(...d.at) !== 'cobblestone') holes.push(d.at.join(','))
    expect(ck, holes.length === 0, () => label + ': the base wall is put back from the far side: holes ' + holes.join(' | ') + ' ' + JSON.stringify(s.logs.filter(l => /breach/.test(l)).slice(-6)))
  }
  const fair = playedFairly(ck, s, { label, digOk: d => inBarrier(d) && d.name !== 'obsidian', placeOk: p => SCAFFOLD_NAMES.test(p.name) && (kind === 'base' ? inBarrier(p) : true) })
  handedBackCleanly(ck, s, label)
  ck.diagnostic(label + ' metrics ' + JSON.stringify({ runTicks: run.ticks, ...fair }))
}
test('N3 A: an escalating go-to through a 2-thick stone barrier digs a fair tunnel (in reach, in view, nothing through a block) and arrives', async context => {
  await checkN3(context, await runN3(context, { kind: 'stone' }))
})
test('N3 B: an obsidian barrier (never dug) is refused cleanly: no dig of it, it gives up within its budget and hands back cleanly', async context => {
  await checkN3(context, await runN3(context, { kind: 'obsidian', maxMs: 60000 }))
})
test('N3 C: stone with lava right behind it: no dig beside the lava, never in lava, it gives up cleanly', async context => {
  await checkN3(context, await runN3(context, { kind: 'lava', maxMs: 60000 }))
})
test('N3 D: stone with water right behind it: no dig beside the water (a flooded tunnel), it gives up cleanly', async context => {
  await checkN3(context, await runN3(context, { kind: 'water', maxMs: 60000 }))
})
test('N3 E: a cobblestone wall of the base is dug through and put back from the far side, every dig and place fair', async context => {
  await checkN3(context, await runN3(context, { kind: 'base' }))
})

// ================================================================ N4: escalate: false, and an abort in the middle ================================================================
// A: a 2-high stone wall (x 5, y 64..65) across the N3 world, `escalate: false`: one plain attempt, no dig, no place, { ok: false }.
// B: N1's cliff, nav.stop() as soon as the pillar has started (a jump held in dig mode): every key let go at once, the plain Movements back,
//    nothing dug or placed after the stop, no listener left behind.
// C: N3 A's barrier, the caller's isAborted() turns true while a dig is in progress: the same clean hand-back.
test('N4 A: escalate: false against a 2-high stone wall makes one plain attempt: no dig, no place, { ok: false }, clean hand-back', async context => {
  const s = await world(context, { bounds: N3_BOUNDS, inv: { stone_pickaxe: 1, cobblestone: 16 }, build: (sim) => { sim.fill(-4, 63, -3, 14, 63, 3, 'stone'); sim.fill(5, 64, -3, 5, 65, 3, 'stone') } })
  const run = s.run = await s.go(new goals.GoalBlock(10, 64, 0), { escalate: false, ms: 20000 }, { maxTicks: 1200 })
  context.diagnostic('N4A ' + JSON.stringify({ res: run.res, ticks: run.ticks, ...brief(s) }))
  assert.equal(run.error, null)
  expect(context, run.res && run.res.ok === false, () => 'N4A: { ok: false }: ' + JSON.stringify(run.res))
  expect(context, s.sim.dug.length === 0 && s.sim.placed.length === 0, () => 'N4A: no dig, no place: ' + JSON.stringify(brief(s)))
  expect(context, s.nav.reach.stats.escalations === 0, () => 'N4A: no escalation: ' + JSON.stringify(s.nav.reach.stats))
  playedFairly(context, s, { label: 'N4A', digOk: () => false, placeOk: () => false })
  handedBackCleanly(context, s, 'N4A')
})
function midPillar(s) { return s.nav.digDepth > 0 && (s.bot.controlState.jump || s.sim.placed.length > 0 || s.sim.refused.length > 0) }
async function runN4B(context, { changes = null } = {}) {
  let stopAt = null
  const s = await runN1(context, { changes, onTick: (w) => { if (stopAt === null && midPillar(w)) { stopAt = w.sim.ticks; w.nav.stop('stopped') } } })
  s.stopAt = stopAt
  return s
}
async function checkN4B(ck, s) {
  const { sim, run, stopAt } = s
  ck.diagnostic('N4B ' + JSON.stringify({ res: run.res, stopAt, ticks: run.ticks, ...brief(s) }))
  assert.ok(stopAt !== null, 'the pillar started (a jump held in dig mode): ' + JSON.stringify(brief(s)))
  expect(ck, run.res && run.res.ok === false && run.endTick - stopAt <= 3, () => 'N4B: the go-to ends at once on stop: ' + JSON.stringify({ res: run.res, stopAt, endTick: run.endTick }))
  const late = [...sim.dug.filter(d => d.tick > stopAt + 1), ...sim.placed.filter(p => p.tick > stopAt + 1)]
  expect(ck, late.length === 0, () => 'N4B: nothing dug or placed after the stop: ' + JSON.stringify(late))
  handedBackCleanly(ck, s, 'N4B')
}
test('N4 B: nav.stop() mid-pillar ends the go-to at once: keys released, plain Movements back (canDig, towers off), nothing placed after, no leaked listener', async context => {
  await checkN4B(context, await runN4B(context))
})
async function runN4C(context, { changes = null } = {}) {
  const abort = { now: false, at: null }
  const s = await runN3(context, { kind: 'stone', changes, abort, onTick: (w) => { if (!abort.now && w.hands.digging()) { abort.now = true; abort.at = w.sim.ticks } } })
  s.abort = abort
  return s
}
async function checkN4C(ck, s) {
  const { sim, run, abort } = s
  ck.diagnostic('N4C ' + JSON.stringify({ res: run.res, abortAt: abort.at, ticks: run.ticks, ...brief(s) }))
  assert.ok(abort.at !== null, 'a dig started: ' + JSON.stringify(brief(s)))
  expect(ck, run.res && run.res.ok === false && run.res.err === 'aborted' && run.endTick - abort.at <= 3, () => 'N4C: the go-to ends at once as aborted: ' + JSON.stringify({ res: run.res, abortAt: abort.at, endTick: run.endTick }))
  const late = [...sim.dug.filter(d => d.tick > abort.at + 1), ...sim.placed.filter(p => p.tick > abort.at + 1)]
  expect(ck, late.length === 0, () => 'N4C: nothing dug or placed after the abort: ' + JSON.stringify(late))
  expect(ck, !s.hands.digging(), () => 'N4C: the dig in progress is stopped')
  handedBackCleanly(ck, s, 'N4C')
}
test('N4 C: isAborted() mid-dig ends the go-to at once as aborted: the dig stopped, keys released, plain Movements back, no leaked listener', async context => {
  await checkN4C(context, await runN4C(context))
})

// ================================================================ N6: a door the server will not open ================================================================
// A stone wall x 5 from y64 to the top of the world across it (z -3..3) with an oak door in it at 5 64 0 that the server refuses to open
// (sim.locked). Target 10 64 0, a stone pickaxe and 16 cobblestone. Every use of the door in reach and in view, every dig and place fair,
// and it arrives (through the doorway or the wall).
test('N6: a door the server will not open: every use of it in reach and in view, then a fair way through (dig or doorway), arrival, clean hand-back', async context => {
  const s = await world(context, {
    bounds: N3_BOUNDS, inv: { stone_pickaxe: 1, cobblestone: 16 },
    build: (sim) => { sim.fill(-4, 63, -3, 14, 63, 3, 'stone'); sim.fill(5, 64, -3, 5, 72, 3, 'stone'); sim.door(5, 64, 0, { facing: 'east' }); sim.locked.add('5,64,0') }
  })
  const run = s.run = await s.go(new goals.GoalBlock(10, 64, 0), { maxMs: 120000 }, { maxTicks: 6000 })
  context.diagnostic('N6 ' + JSON.stringify({ res: run.res, ticks: run.ticks, uses: s.sim.interactions.length, ...brief(s) }))
  assert.equal(run.error, null)
  expect(context, run.res && run.res.ok === true && nearCell(s.bot, [10, 64, 0], 1.2), () => 'N6: arrives: ' + JSON.stringify({ res: run.res, at: s.bot.entity.position }))
  const fair = playedFairly(context, s, { label: 'N6', digOk: d => d.at[0] === 5, placeOk: p => SCAFFOLD_NAMES.test(p.name) })
  handedBackCleanly(context, s, 'N6')
  context.diagnostic('N6 metrics ' + JSON.stringify({ runTicks: run.ticks, uses: s.sim.interactions.length, ...fair }))
})

// ================================================================ N4 D: escalation after escalation ================================================================
// Three escalating go-tos in a row (N3 A's barrier and back, then through again): the hand-back stays clean each time and nothing
// accumulates (listeners, dig-mode depth, the tower guard on bot.placeBlock).
test('N4 D: three escalations in a row leave nothing behind: listeners, dig depth and bot.placeBlock are what they were', async context => {
  const s = await runN3(context, { kind: 'stone' })
  const place0 = s.nav._towerGuard ? s.nav._towerGuard.orig : s.bot.placeBlock
  for (const [i, g] of [[0, 64, 0], [10, 64, 1]].entries()) {
    s.sim.fill(5, 64, -3, 6, 72, 3, 'stone')
    const r = await s.go(new goals.GoalBlock(...g), { maxMs: 120000 }, { maxTicks: 6000 })
    expect(context, r.res && r.res.ok === true, () => 'N4D: escalation ' + (i + 2) + ' arrives: ' + JSON.stringify(r.res))
    handedBackCleanly(context, s, 'N4D ' + (i + 2))
  }
  expect(context, s.bot.placeBlock === place0, () => 'N4D: bot.placeBlock is the hands\' own again after dig mode')
  playedFairly(context, s, { label: 'N4D', digOk: inBarrier })
})

// ================================================================ N5: controls (the lab catches what it should) ================================================================
test('N5: controls: the lab refuses a block into the player\'s own box, a click on air, a dig through a block, and records a dig beside water as wet', async context => {
  const s = await world(context, { bounds: N3_BOUNDS, inv: { stone_pickaxe: 1, cobblestone: 16 }, build: (sim) => { sim.fill(-4, 63, -3, 14, 63, 3, 'stone'); sim.fill(3, 64, 0, 4, 65, 0, 'stone'); sim.set(2, 64, 2, 'stone'); sim.set(2, 64, 3, 'water', { level: 0 }) } })
  const { sim, bot } = s
  await bot.equip(bot.inventory.items().find(i => i.name === 'cobblestone'))
  // a pillar click while the feet are still in the cell (on the ground): refused, the player is in the way
  await assert.rejects(bot.placeBlock(bot.blockAt(v(0, 63, 0)), v(0, 1, 0)), /player-in-the-way/)
  // a click on an air block
  await assert.rejects(bot.placeBlock(bot.blockAt(v(1, 64, 1)), v(0, 1, 0)), /clicked-a-non-solid-block/)
  // a dig of the stone behind the stone at 3 64 0 (4 64 0): the ray hits 3 64 0 first
  await bot.equip(bot.inventory.items().find(i => i.name === 'stone_pickaxe'))
  bot.entity.position = v(1.5, 64, 0.5)
  await assert.rejects(bot.dig(bot.blockAt(v(4, 64, 0))), /dig-no-line-of-sight/)
  assert.deepEqual(sim.refused.map(r => r.why), ['player-in-the-way', 'clicked-a-non-solid-block', 'dig-no-line-of-sight'])
  // a dig beside water is done but recorded as wet, and playedFairly reports it
  bot.entity.position = v(1.5, 64, 1.5)
  let done = false
  bot.dig(bot.blockAt(v(2, 64, 2))).finally(() => { done = true })
  await sim.run(() => done, 400)
  assert.deepEqual(sim.dug.map(d => [d.at.join(','), d.wet]), [['2,64,2', ['water']]])
  const ck = { soft: [], diagnostic() {} }
  playedFairly(ck, s, { label: 'N5' })
  assert.ok(ck.soft.some(m => /player in the way/.test(m)) && ck.soft.some(m => /no dig beside water or lava/.test(m)), JSON.stringify(ck.soft))
})

// ================================================================ mutants: every fix, put back alone, fails its scenario for its own reason ================================================================
const MUTANTS = {
  towerGuard: { navigator: [['    bot.pathfinder.setMovements(this.mv)\n    this.guardTowerClicks()\n', '    bot.pathfinder.setMovements(this.mv)\n']] },
  waterFlood: { reach: [["if (b.name === 'lava' || (dy !== -1 && b.name === 'water')) return true", "if (b.name === 'lava') return true"]] },
  sealSide: { reach: [['const u = Math.max(ax, az) >= 0.5 ? (ax >= az ? [Math.sign(fx), 0, 0] : [0, 0, Math.sign(fz)]) : [0, Math.sign(fy) || 1, 0]', 'const ay = Math.abs(fy); const u = ax >= ay && ax >= az ? [Math.sign(fx), 0, 0] : az >= ay ? [0, 0, Math.sign(fz)] : [0, Math.sign(fy), 0]']] },
  walkBack: { reach: [['      if (res.ok && !this.satisfied(goal)) {\n        const back', '      if (false && res.ok && !this.satisfied(goal)) {\n        const back']] },
  budget: { reach: [['    run.deadline = start + budget\n', '    run.deadline = Infinity\n']] },
}
// each mutant must fail its scenario with this expectation (its own reason), not merely fail
const MUTANT_CASES = [
  ['towerGuard', 'navigator.js: dig mode without the tower-click guard (the pathfinder clicks the tower block one tick into the jump)', (ck, changes) => runN1(ck, { changes }), checkN1, /N1: no pillar click into its own box/],
  ['waterFlood', 'reach.js floodRisk: lava only (a hand dig beside water is allowed)', (ck, changes) => runN3(ck, { kind: 'water', maxMs: 60000, changes }), checkN3, /N3 water: no dig beside water or lava/],
  ['sealSide', 'reach.js Breaches.sealOne: the far side from the feet to the block centre (a head-high block reads as dug from below)', (ck, changes) => runN3(ck, { kind: 'base', changes }), checkN3, /N3 base: the base wall is put back from the far side/],
  ['walkBack', 'reach.js goto: no walk back to the goal after closing the wall', (ck, changes) => runN3(ck, { kind: 'base', changes }), checkN3, /N3 base: digs through and arrives/],
  ['budget', 'reach.js escalate/manual: no deadline for the hand-driven level', (ck, changes) => runN3(ck, { kind: 'obsidian', maxMs: 60000, changes }), checkN3, /N3 obsidian: gives up within its time budget/]
]
for (const [name, what, run, check, reason] of MUTANT_CASES) {
  test(`mutant ${name}: ${what} -> its scenario fails for that reason`, async context => {
    const failures = await failuresOf(() => run(context, MUTANTS[name]), check)
    context.diagnostic(`mutant ${name}: ${JSON.stringify(failures).slice(0, 600)}`)
    assert.ok(failures.some(f => reason.test(f)), `the mutant ${name} must fail with ${reason}: ` + JSON.stringify(failures).slice(0, 1200))
  })
}
