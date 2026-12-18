'use strict'
// brain/autopilot/ladder.js (the laddered mineshaft: L.dig digs a 1x1 shaft down and hangs a ladder in every cell, fills a gap in the ladder
// wall, stops above water, lava and open caves; L.down / L.rideTo / L.up ride it; L.repair hangs missing rungs back; L.enterTop steps into
// the column from the surface) on REAL mineflayer-pathfinder + prismarine-physics (tools/ladderlab/world over test/nav.helpers): offline,
// virtual time, no server. The module runs on the REAL autopilot body skills (brain/autopilot/skills.js: S.digBlock, S.placeAgainst, S.goto,
// S.pickup, S.clearCell), the real Navigator at its PRODUCTION default `escalate: true`, the real brain/los.js, over a registry in a temp
// directory, wired as brain/autopilot/plan.js wires it (M.LD = ladder(bot, S, goals, v, log)).
//
// Model rules (what the lab enforces; a breach is refused and recorded in sim.refused):
//   - dig: the eye (feet + 1.62) within 4.5 of the block (eye to the nearest point of its cube) and a clear ray from the eye to its centre or
//     one of its six face points that first hits this block: never through an unbroken block. Dig time is prismarine-block's vanilla digTime
//     for the item in hand, 5x slower while not on the ground (vanilla: hanging on a ladder counts, standing on a block inside a ladder cell does not) (recorded: every dig notes whether the feet were on the ground). Drops
//     are ITEM ENTITIES (vanilla popResource): spawned in the block scattered up to 0.25 each way, they fall onto the first solid block and
//     are picked up only after 10 ticks when the player's box grown by 1 sideways and 0.5 up/down touches them. A dig with water or lava on
//     one of its six sides is recorded as `wet`. What hung on a dug block falls off it (vanilla): a ladder or wall torch on its side, a torch
//     on its top (recorded in sim.popped, its drop spawned).
//   - place: the clicked block must be a solid, non-liquid block; the target cell empty air; the clicked face within 4.5 of the eye, turned
//     to the eye and in view (a clear ray to its centre: the point S.placeAgainst aims at). A ladder only on a side face of a FULL solid cube
//     (never a floor or ceiling, never air or a partial block), and, like any block, refused while its collision shape (the 3/16 plate
//     against the wall, vanilla isUnobstructed) overlaps the player's 0.6 x 1.8 x 0.6 box: a ladder may go into the player's own cell when
//     the player is not pressed into the plate. A solid block never goes into the player's box.
//   - fall damage (vanilla): the fall distance accumulates while airborne and resets on a ladder or in water; landing deals fall - 3.
//   - fairness: every physics tick on the ground moves under 0.35 blocks, an airborne one under 0.52 as in vanilla; the only other larger
//     steps are the pathfinder's recentring on an idle tick (playedFairly: no teleport, no flight).
// NOT modelled (unproven on a live server): mobs, hunger, liquid FLOW (liquids stay source blocks), gravel and sand falling, server-side
// inventory desync, real packet latency, chunk loading, item merging and despawn, tool wear, crafting (the bot carries its ladders), light.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const Module = require('node:module')
const { rig, Vec3, mcData, Block } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSafehand = require('../brain/safehand')
const losLib = require('../brain/los')
const { goals } = require('mineflayer-pathfinder')

const REACH = 4.5
const key = (p) => `${p.x},${p.y},${p.z}`
const cellKey = (a) => a.join(',')
const v = (x, y, z) => new Vec3(x, y, z)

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

// every dig and place allowed by `digOk` / `placeOk`, nothing refused, nothing popped; every tick a physics step (no teleport, no flight)
function playedFairly(sim, walks, steps, { digOk = () => true, placeOk = () => true, context = null } = {}) {
  expect(context, sim.refused.length === 0, () => 'nothing refused (reach, line of sight, a face turned away, an occupied cell, a click on air): ' + JSON.stringify(sim.refused))
  expect(context, sim.popped.length === 0, () => 'no rung or torch falls off: ' + JSON.stringify(sim.popped))
  expect(context, sim.dug.filter(dig => !digOk(dig)).length === 0, () => 'no unauthorised dig: ' + JSON.stringify(sim.dug.filter(dig => !digOk(dig)).map(d => d.name + '@' + d.at + ' from ' + d.from)))
  expect(context, sim.placed.filter(place => !placeOk(place)).length === 0, () => 'no unauthorised placement: ' + JSON.stringify(sim.placed.filter(place => !placeOk(place)).map(p => p.name + '@' + p.at)))
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  const biggest = Math.max(0, ...physics.map(step => step.distance))
  assert.ok(physics.every(step => step.distance < (step.airborne ? 0.52 : 0.35)), 'no teleport: ' + JSON.stringify(physics.filter(step => step.distance >= (step.airborne ? 0.52 : 0.35))))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  assert.ok(snaps.length <= walks.length, JSON.stringify({ snaps: snaps.length, walks: walks.length }))
  assert.ok(steps.every(step => step.dy < 0.65), 'no flight: never more than a jump up in one tick')
  return { ticks: steps.length, walked: +walkedOf(steps).toFixed(1), maxPhysicsStep: +biggest.toFixed(3), maxRise: +Math.max(0, ...steps.map(s => s.dy)).toFixed(3), snaps: snaps.length, walks: walks.length, escalated: walks.filter(w => w.escalate !== false).length, digs: sim.dug.length, places: sim.placed.length, refused: sim.refused.length, popped: sim.popped.length, airborneDigs: sim.dug.filter(d => !d.onGround).length }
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

// ---------------------------------------------------------------- hands: digging with real dig times, item entities, placing ----------------------------------------------------------------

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
    const wet = SIX.filter(([dx, dy, dz]) => LIQUID.test(sim.blockName(at[0] + dx, at[1] + dy, at[2] + dz))).map(([dx, dy, dz]) => sim.blockName(at[0] + dx, at[1] + dy, at[2] + dz))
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
  return { eye, hitDistance, seen, spawn, spawned, pickups, lying, inPlayer, faceSeen }
}

// ---------------------------------------------------------------- one bot in a lab world ----------------------------------------------------------------

// the navigator at its production default (escalate: true), the lab's hands, the real autopilot skills and the real ladder module over a
// registry in a temp directory (`ladderChanges`: the module compiled with those changes, for the mutants)
async function world(context, { pos, bounds, inv, build, prefix, cap = 36, registry = null, ladderChanges = null }) {
  const dir = tmpDir(context, prefix)
  if (registry) fs.writeFileSync(path.join(dir, 'registry.json'), JSON.stringify(registry))
  const lab = await rig({ make: makeLab, pos, bounds, inv }, sim => build(sim), { config: { escalate: true } })
  context.after(() => lab.close())
  const { sim, bot, nav } = lab
  assert.equal(nav.cfg.escalate, true, 'the production default: a go-to the plain planner cannot solve escalates unless told not to')
  virtualTime(context, sim, bot)
  bot.spawnPoint = v(0, 64, 0)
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
  bot.unequip = async () => { bot.heldItem = null; bot.emit('heldItemChanged', null) }
  sim.popped = []
  const hands = installHands(sim, bot, bag)
  const falls = fallTracker(sim, bot)
  const walks = [], logs = []
  const navGoto = nav.goto.bind(nav)
  nav.goto = async (goal, opts = {}) => {
    const startTick = sim.ticks, res = await navGoto(goal, opts)
    walks.push({ label: opts.label, ok: res.ok, err: res.err, escalate: opts.escalate, ticks: sim.ticks - startTick, at: sim.cell().toArray(), kind: goal && goal.constructor && goal.constructor.name, goal: goal && goal.pos ? goal.pos.toArray() : null })
    return res
  }
  const tryGoto = (goal, label, ms, o = {}) => nav.goto(goal, { ...o, label, ms })
  const navHandle = { nav, reach: nav.reach, goto: (goal, o) => nav.goto(goal, o), gotoNear: (o) => nav.gotoNear(o), tryGoto }
  const log = (tag, msg) => logs.push(`${sim.ticks} ${tag} ${msg}`)
  const api = {
    bot, ownerName: 'OGWO', goals, nav: navHandle, safehand: makeSafehand({ bot }), tryGoto, gotoNear: (o) => nav.gotoNear(o),
    stopNav: () => { try { nav.stop('stopped') } catch {} }, canSee: (target) => losLib.canSee(bot, target),
    say: () => {}, log, statePath: (name) => path.join(dir, name), now: () => Date.now(), dir
  }
  const makeSkills = require('../brain/autopilot/skills')
  const S = makeSkills({ bot, api, log })
  quietSkills(bot)
  // the production module, loaded fresh after BOT_REGISTRY points into this lab's directory (it reads the path when it loads)
  const rel = '../brain/autopilot/ladder'
  delete require.cache[require.resolve(rel)]
  const makeLadder = ladderChanges ? loadMutated(rel, { '../brain/autopilot/ladder.js': ladderChanges }) : require(rel)
  delete require.cache[require.resolve(rel)]
  const LD = makeLadder(bot, S, goals, S.v, log)
  S.isShaftCell = (p) => { try { return LD.isShaftCell(p) } catch { return false } }
  bot._ap = { S, M: { LD } }
  const steps = stepLog(sim, bot)
  // run one production call to its end in physics ticks
  async function drive(fn, maxTicks = 20000) {
    let done = false, value, error
    const startTick = sim.ticks
    Promise.resolve().then(fn).then(x => { value = x }, e => { error = e }).finally(() => { done = true })
    await sim.run(() => done, maxTicks)
    assert.ok(done, 'the call did not finish within ' + maxTicks + ' ticks: ' + JSON.stringify({ logs: logs.slice(-20), walks: walks.slice(-6), at: bot.entity.position, refused: sim.refused.slice(-5) }, null, 1))
    return { value, error, ticks: sim.ticks - startTick }
  }
  return { ...lab, dir, api, S, LD, walks, logs, steps, hands, bag, falls, drive }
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

// ================================================================ the shaft site ================================================================
// Solid stone x -8..8, y 44..64, z -8..8, open sky above y 64 (standing level 65). The shaft column is x 0 z 0 from the entry 0 65 0 down;
// its ladder wall is east (+x): the rungs face west on the stone of x 1.
const BOUNDS = { x0: -12, x1: 12, y0: 36, y1: 80, z0: -12, z1: 12 }
const ENTRY = [0, 65, 0]
const WALL = [1, 0]
const OWN = { stone_pickaxe: 1, ladder: 24, cobblestone: 8, torch: 8, bread: 8 }
const inColumn = (at, lo = 0, hi = 64) => at[0] === 0 && at[2] === 0 && at[1] >= lo && at[1] <= hi
// a rung whose backing (the block on the side it faces away from) is not a full solid cube: it would not stay (or was never valid)
const unbacked = (sim, lo, hi) => { const out = []; for (let y = lo; y <= hi; y++) { const b = sim.bot.blockAt(v(0, y, 0)); if (!b || b.name !== 'ladder') continue; const d = { east: [1, 0], west: [-1, 0], south: [0, 1], north: [0, -1] }[b.getProperties().facing]; const back = sim.bot.blockAt(v(-d[0], y, -d[1])); if (!fullCube(back)) out.push(y + ' ' + b.getProperties().facing) } return out }
const rungsMissing = (sim, lo, hi) => { const out = []; for (let y = lo; y <= hi; y++) if (sim.blockName(0, y, 0) !== 'ladder') out.push(y + ' ' + sim.blockName(0, y, 0)); return out }
function buildSite(sim) {
  sim.fill(-8, 44, -8, 8, 64, 8, 'stone')
}
const outOnTop = (s) => s.bot.entity.onGround && s.bot.entity.position.y >= 65 - 0.01 && !s.LD.inColumn({ entry: ENTRY }) && s.sim.blockName(...s.sim.cell().toArray()) !== 'ladder'

// ================================================================ LD1: dig a new laddered shaft, fill a gap in its wall, climb back out ================================================================
// The column runs past a 1x2 side cave pocket opposite the ladder wall (-1 57..58 0, floor -1 56 0) and a gap in the ladder wall that is
// sealed off from everything but the column (1 55 0: a single air cell inside the rock, east of the column cell 0 55 0). L.dig(entry, 50)
// as plan.js calls it at home (A: no expedition) and on a trip (B: expedition: true), then L.up climbs back out.
const LD1_POCKET = [[-1, 57, 0], [-1, 58, 0]], LD1_GAP = [1, 55, 0]
function buildLD1(sim) {
  buildSite(sim)
  for (const c of LD1_POCKET) sim.clear(...c)
  sim.clear(...LD1_GAP)
}
async function runLD1(context, { expedition = false, ladderChanges = null } = {}) {
  const s = await world(context, { prefix: 'ap-ladder-ld1-', pos: [0.5, 65, 0.5], bounds: BOUNDS, inv: OWN, build: buildLD1, ladderChanges })
  s.expedition = expedition
  s.dig = await s.drive(() => s.LD.dig(v(...ENTRY), 50, expedition ? { expedition: true, stop: () => false } : {}), 30000)
  s.afterDig = { at: s.sim.cell().toArray(), lying: s.hands.lying(), bag: s.sim.inv() }
  const sh = s.dig.value
  s.up = await s.drive(() => s.LD.up(sh ? (expedition ? { ...sh, expedition: true } : sh) : { entry: ENTRY, bottom: [0, s.sim.cell().y, 0], wall: WALL }), 20000)
  await s.sim.run(null, 40)
  return s
}
async function checkLD1(ck, s) {
  const { sim, walks, steps, hands, falls, dig, up } = s
  const label = 'LD1' + (s.expedition ? 'B' : 'A')
  ck.diagnostic(`${label} ${JSON.stringify({ dig: dig.value && { bottom: dig.value.bottom, end: dig.value.end, wall: dig.value.wall, digging: dig.value.digging }, up: up.value, error: (dig.error || up.error || {}).stack, ticks: [dig.ticks, up.ticks], afterDig: s.afterDig, at: sim.cell().toArray(), placed: sim.placed.map(p => p.name + '@' + p.at + ' from ' + p.from), dug: sim.dug.map(d => d.at + (d.onGround ? '' : ' airborne y' + d.y + ' vy' + d.vy + ' ' + d.keys)), refused: sim.refused, popped: sim.popped, falls, lying: hands.lying(), logs: s.logs.slice(-14) })}`)
  assert.equal(dig.error, undefined, String(dig.error && dig.error.stack))
  assert.ok(dig.value, 'L.dig returned a shaft')
  expect(ck, dig.value.bottom && dig.value.bottom[1] === 50, () => label + ': the shaft reaches y50: ' + JSON.stringify({ bottom: dig.value.bottom, end: dig.value.end, refused: sim.refused, logs: s.logs.filter(l => /LADDER|PLACE/.test(l)).slice(-6) }))
  expect(ck, fullCube(s.bot.blockAt(v(...LD1_GAP))), () => label + ': the gap in the ladder wall is filled: ' + sim.blockName(...LD1_GAP))
  const bottom = (dig.value.bottom || [0, 64, 0])[1]
  expect(ck, rungsMissing(sim, Math.max(bottom, 50), 64).length === 0, () => label + ': a ladder in every shaft cell from the bottom to the top: ' + JSON.stringify(rungsMissing(sim, Math.max(bottom, 50), 64)))
  expect(ck, sim.dug.every(d => d.onGround), () => label + ': every dig from the ground: ' + JSON.stringify(sim.dug.filter(d => !d.onGround).map(d => d.name + '@' + d.at + ' from ' + d.from)))
  assert.deepEqual(sim.dug.filter(d => d.wet), [])
  // rule 4: every block dug drops cobblestone into the column; it is all picked up on the way down
  expect(ck, s.afterDig.lying.length === 0 && hands.lying().length === 0, () => label + ': no drop left lying in the shaft (rule 4): ' + JSON.stringify({ afterDig: s.afterDig.lying, end: hands.lying() }))
  expect(ck, falls.length === 0, () => label + ': no fall damage: ' + JSON.stringify(falls))
  assert.equal(up.error, undefined, String(up.error && up.error.stack))
  expect(ck, up.value === true && outOnTop(s), () => label + ': the bot climbs back out onto the surface: ' + JSON.stringify({ up: up.value, at: s.bot.entity.position, onGround: s.bot.entity.onGround, logs: s.logs.slice(-6) }))
  const fair = playedFairly(sim, walks, steps, { context: ck, digOk: d => inColumn(d.at, 50, 64), placeOk: p => (p.name === 'ladder' && inColumn(p.at, 50, 64)) || (p.name === 'cobblestone' && cellKey(p.at) === cellKey(LD1_GAP)) })
  ck.diagnostic(`${label} metrics ${JSON.stringify({ digTicks: dig.ticks, upTicks: up.ticks, ...fair, pickups: hands.pickups.length, lying: hands.lying().length, falls: falls.length, ladders: sim.count('ladder') })}`)
}

test('LD1 A: L.dig (home) digs a laddered shaft 15 deep past a side cave pocket, fills the gap in its ladder wall from a face in reach and view, hangs a rung in every cell, picks up every drop, and L.up climbs back out', async context => {
  await checkLD1(context, await runLD1(context))
})
test('LD1 B: L.dig on a trip (expedition) does the same: every rung confirmed, the wall gap filled, every drop picked up, out at the top again', async context => {
  await checkLD1(context, await runLD1(context, { expedition: true }))
})

// ================================================================ a laddered shaft that is already there ================================================================
// Rungs facing west on the east wall from y 50 (bottom, floor 49) to 64, entry 0 65 0, registered as plan.js records it.
const SHAFT = { id: 'ld-shaft', by: 'OzoGo444', entry: ENTRY, wall: WALL, bottom: [0, 50, 0], at: 0, levels: [] }
const registryWith = (sh) => ({ worlds: { 'spawn 0,0': { shafts: [{ ...sh }], rooms: [] } } })
function buildShaft(sim, { skip = [] } = {}) {
  buildSite(sim)
  for (let y = 50; y <= 64; y++) { sim.clear(0, y, 0); if (!skip.includes(y)) sim.set(0, y, 0, 'ladder', { facing: 'west', waterlogged: false }) }
}

// ================================================================ LD2: down the ladder, stop mid-shaft, back up past a missing rung and a hole in the wall ================================================================
// The rung at y58 is gone and so is the wall block behind it (1 58 0: an air cell, a hole into nothing). A level branch opens west at y55
// (-1..-3 55..56 0). A: L.down from the surface to the bottom, L.rideTo up to the branch level y55 and hold there, then L.up: the rung and
// its wall are repaired from faces in reach and view on the way and the bot steps off onto the surface. B: from the surface, L.enterTop and
// L.rideTo DOWN to y55 (a mid-shaft stop from above: no slide past it), then L.up.
const LD2_GAP_RUNG = [0, 58, 0], LD2_GAP_WALL = [1, 58, 0], LD2_BRANCH = [[-1, 55, 0], [-1, 56, 0], [-2, 55, 0], [-2, 56, 0], [-3, 55, 0], [-3, 56, 0]]
const LD2_OWN = { stone_pickaxe: 1, ladder: 4, cobblestone: 4, bread: 8 }
function buildLD2(sim) {
  buildShaft(sim, { skip: [58] })
  sim.clear(...LD2_GAP_WALL)
  for (const c of LD2_BRANCH) sim.clear(...c)
}
// a ride to level y: where the feet went during it (no slide past the level, no climb past it) and where they are when it returns: in the
// column at that level. rideTo lets go of the rung when it returns (its callers press sneak again or start a walk, which clears the keys)
async function rideTracked(s, y, extra = {}) {
  const ys = [], track = () => ys.push(s.bot.entity.position.y)
  s.bot.on('physicsTick', track)
  const r = await s.drive(() => s.LD.rideTo({ ...SHAFT, ...extra }, y), 4000)
  s.bot.off('physicsTick', track)
  const at = s.bot.entity.position.y
  r.track = { min: +Math.min(...ys).toFixed(2), max: +Math.max(...ys).toFixed(2), at: +at.toFixed(2), ok: Math.floor(at + 0.05) === y && s.LD.inColumn(SHAFT) && Math.min(...ys) > y - 0.25 - (ys[0] < y ? y - ys[0] : 0) && Math.max(...ys) < y + 1 + (ys[0] > y ? ys[0] - y : 0) }
  return r
}
async function runLD2A(context, { ladderChanges = null } = {}) {
  const s = await world(context, { prefix: 'ap-ladder-ld2a-', pos: [2.5, 65, 0.5], bounds: BOUNDS, inv: LD2_OWN, build: buildLD2, registry: registryWith(SHAFT), ladderChanges })
  s.down = await s.drive(() => s.LD.down({ ...SHAFT }), 6000)
  s.atBottom = s.sim.cell().toArray()
  s.ride = await rideTracked(s, 55)
  s.up = await s.drive(() => s.LD.up({ ...SHAFT }), 6000)
  await s.sim.run(null, 40)
  return s
}
async function runLD2B(context, { ladderChanges = null } = {}) {
  const s = await world(context, { prefix: 'ap-ladder-ld2b-', pos: [2.5, 65, 0.5], bounds: BOUNDS, inv: LD2_OWN, build: buildLD2, registry: registryWith(SHAFT), ladderChanges })
  s.enter = await s.drive(() => s.LD.enterTop({ ...SHAFT }), 3000)
  s.ride = await rideTracked(s, 55)
  s.up = await s.drive(() => s.LD.up({ ...SHAFT }), 6000)
  await s.sim.run(null, 40)
  return s
}
async function checkLD2(ck, s, label) {
  const { sim, walks, steps, falls } = s
  ck.diagnostic(`${label} ${JSON.stringify({ down: s.down && s.down.value, atBottom: s.atBottom, enter: s.enter && s.enter.value, ride: s.ride.value, rideTrack: s.ride.track, up: s.up.value, error: ((s.down || {}).error || (s.enter || {}).error || s.ride.error || s.up.error || {}).stack, ticks: [(s.down || s.enter).ticks, s.ride.ticks, s.up.ticks], at: sim.cell().toArray(), placed: sim.placed.map(p => p.name + '@' + p.at + ' from ' + p.from), dug: sim.dug.map(d => d.name + '@' + d.at), refused: sim.refused, popped: sim.popped, falls, walks: walks.map(w => (w.kind || '') + ' ' + w.ok + ' ' + (w.escalate === false ? 'plain' : 'esc')), logs: s.logs.slice(-12) })}`)
  for (const r of [s.down, s.enter, s.ride, s.up]) if (r) assert.equal(r.error, undefined, String(r.error && r.error.stack))
  if (s.down) expect(ck, s.down.value === true && cellKey(s.atBottom) === '0,50,0', () => label + ': L.down reaches the bottom: ' + JSON.stringify({ down: s.down.value, at: s.atBottom }))
  if (s.enter) expect(ck, s.enter.value === true, () => label + ': L.enterTop steps into the column')
  expect(ck, s.ride.value === true && s.ride.track.ok, () => label + ': L.rideTo stops at y55, never sliding or climbing past it: ' + JSON.stringify({ ride: s.ride.value, track: s.ride.track }))
  // a climb that stalls under a missing rung while the bag holds ladders: hang it from where the bot is, do not hop for 10 s first
  expect(ck, !s.logs.some(l => /climb stopped: no height gained/.test(l)), () => label + ': the climb never stalls for 10 s under a rung it can hang: ' + JSON.stringify(s.logs.filter(l => /climb/.test(l))))
  expect(ck, falls.length === 0, () => label + ': no fall damage: ' + JSON.stringify(falls))
  expect(ck, s.up.value === true && outOnTop(s), () => label + ': L.up steps off onto the surface: ' + JSON.stringify({ up: s.up.value, at: s.bot.entity.position, logs: s.logs.slice(-6) }))
  // the rung is hung back on a full block: its own wall once filled, or another solid side of the cell when that wall is not in view yet
  expect(ck, sim.blockName(...LD2_GAP_RUNG) === 'ladder' && unbacked(sim, 50, 64).length === 0, () => label + ': the missing rung is hung back on a full block: ' + sim.blockName(...LD2_GAP_RUNG) + ' ' + JSON.stringify({ unbacked: unbacked(sim, 50, 64), wall: sim.blockName(...LD2_GAP_WALL) }))
  expect(ck, rungsMissing(sim, 50, 64).length === 0, () => label + ': every rung is there: ' + JSON.stringify(rungsMissing(sim, 50, 64)))
  const fair = playedFairly(sim, walks, steps, { context: ck, digOk: () => false, placeOk: p => (p.name === 'ladder' && cellKey(p.at) === cellKey(LD2_GAP_RUNG)) || (p.name === 'cobblestone' && cellKey(p.at) === cellKey(LD2_GAP_WALL)) })
  ck.diagnostic(`${label} metrics ${JSON.stringify({ ...fair, falls: falls.length })}`)
}
const checkLD2A = (ck, s) => checkLD2(ck, s, 'LD2A')
const checkLD2B = (ck, s) => checkLD2(ck, s, 'LD2B')

test('LD2 A: L.down rides an existing shaft to its bottom past a missing rung, L.rideTo climbs to the y55 branch and stops there, L.up hangs the rung back on a full block from faces in reach and view only and steps off at the top', async context => {
  await checkLD2A(context, await runLD2A(context))
})
test('LD2 B: from the surface L.enterTop steps into the column and L.rideTo slides DOWN to y55 and stops there (no slide past it, no fall damage), then L.up repairs and climbs out', async context => {
  await checkLD2B(context, await runLD2B(context))
})

// ================================================================ LD3: water and lava next to the shaft's path ================================================================
// A: lava beside the column at y55 (-1 55 0, home dig). B: a water source right under the column at y53 (0 53 0, on a trip). C: water in
// the ladder wall at y56 (1 56 0, home dig). L.dig(entry, 44) stops before any dig touches the liquid, every rung down to its bottom stays,
// and L.up climbs back out.
const LD3 = { A: { liquid: [-1, 55, 0], name: 'lava', expedition: false }, B: { liquid: [0, 53, 0], name: 'water', expedition: true }, C: { liquid: [1, 56, 0], name: 'water', expedition: false } }
async function runLD3(context, which, { ladderChanges = null } = {}) {
  const o = LD3[which]
  const s = await world(context, { prefix: 'ap-ladder-ld3-', pos: [0.5, 65, 0.5], bounds: BOUNDS, inv: OWN, build: sim => { buildSite(sim); sim.set(...o.liquid, o.name, { level: 0 }) }, ladderChanges })
  s.which = which; s.o = o
  s.dig = await s.drive(() => s.LD.dig(v(...ENTRY), 44, o.expedition ? { expedition: true, stop: () => false } : {}), 30000)
  const sh = s.dig.value
  s.up = await s.drive(() => s.LD.up(sh ? { ...sh, expedition: o.expedition } : { entry: ENTRY, bottom: [0, s.sim.cell().y, 0], wall: WALL }), 20000)
  await s.sim.run(null, 40)
  return s
}
async function checkLD3(ck, s) {
  const { sim, walks, steps, falls, dig, up, o } = s
  const label = 'LD3' + s.which
  ck.diagnostic(`${label} ${JSON.stringify({ dig: dig.value && { bottom: dig.value.bottom, end: dig.value.end }, up: up.value, error: (dig.error || up.error || {}).stack, at: sim.cell().toArray(), dug: sim.dug.map(d => d.name + '@' + d.at + (d.wet ? ' WET' : '')), refused: sim.refused, popped: sim.popped, falls, lying: s.hands.lying(), logs: s.logs.slice(-8) })}`)
  assert.equal(dig.error, undefined, String(dig.error && dig.error.stack))
  assert.equal(sim.blockName(...o.liquid), o.name, 'the liquid is still there')
  expect(ck, sim.dug.filter(d => d.wet).length === 0, () => label + ': no dig opens the ' + o.name + ': ' + JSON.stringify(sim.dug.filter(d => d.wet)))
  expect(ck, sim.dug.every(d => Math.max(...d.at.map((n, i) => Math.abs(n - o.liquid[i]))) > 1 || d.at[1] > o.liquid[1]), () => label + ': nothing dug beside or below the liquid: ' + JSON.stringify(sim.dug.map(d => d.at)))
  const bottom = dig.value && dig.value.bottom && dig.value.bottom[1]
  expect(ck, bottom != null && bottom > o.liquid[1] && /liquid/.test(dig.value.end), () => label + ': the shaft stops above the ' + o.name + ' and says why: ' + JSON.stringify(dig.value && { bottom: dig.value.bottom, end: dig.value.end }))
  expect(ck, bottom != null && rungsMissing(sim, bottom, 64).length === 0, () => label + ': every rung down to the bottom is there: ' + JSON.stringify(rungsMissing(sim, bottom || 64, 64)))
  assert.equal(up.error, undefined, String(up.error && up.error.stack))
  expect(ck, up.value === true && outOnTop(s), () => label + ': the bot climbs back out: ' + JSON.stringify({ up: up.value, at: s.bot.entity.position }))
  expect(ck, falls.length === 0, () => label + ': no fall damage: ' + JSON.stringify(falls))
  expect(ck, s.hands.lying().length === 0, () => label + ': no drop left lying: ' + JSON.stringify(s.hands.lying()))
  const fair = playedFairly(sim, walks, steps, { context: ck, digOk: d => inColumn(d.at, 44, 64), placeOk: p => p.name === 'ladder' && inColumn(p.at, 44, 64) })
  ck.diagnostic(`${label} metrics ${JSON.stringify({ digTicks: dig.ticks, upTicks: up.ticks, ...fair, falls: falls.length })}`)
}
test('LD3: lava beside the column (A), water under it on a trip (B) and water in the ladder wall (C) stop the shaft before any dig opens them; every rung stays and the bot climbs back out', async context => {
  for (const which of ['A', 'B', 'C']) await checkLD3(context, await runLD3(context, which))
})

// ================================================================ LD4: Walter's wall round the shaft top ================================================================
// A ring of cobblestone three high (x -2..2, z -2..2, y 65..67) closes the shaft top off; the bot stands outside it, 8 blocks east.
// A: L.enterTop (as storage.js and plan.js call it from afar) and B: L.down refuse to dig or climb through the wall: they return false with
// nothing dug and nothing placed. C: a collar of cobblestone round the entry (every side cell at y65..66) and the bot at the bottom: L.up
// climbs as far as it can and returns false without digging the collar.
function ring(sim, r, y0, y1) { for (let x = -r; x <= r; x++) for (let z = -r; z <= r; z++) if (Math.max(Math.abs(x), Math.abs(z)) === r) for (let y = y0; y <= y1; y++) sim.set(x, y, z, 'cobblestone') }
async function runLD4(context, which, { ladderChanges = null } = {}) {
  const collar = which === 'C'
  const s = await world(context, { prefix: 'ap-ladder-ld4-', pos: collar ? [0.5, 50, 0.5] : [8.5, 65, 0.5], bounds: BOUNDS, inv: { stone_pickaxe: 1, ladder: 4, cobblestone: 4, bread: 8 }, build: sim => { buildShaft(sim); if (collar) ring(sim, 1, 65, 66); else ring(sim, 2, 65, 67) }, registry: registryWith(SHAFT), ladderChanges })
  s.which = which
  s.res = await s.drive(() => which === 'A' ? s.LD.enterTop({ ...SHAFT }) : which === 'B' ? s.LD.down({ ...SHAFT }) : s.LD.up({ ...SHAFT }), 8000)
  await s.sim.run(null, 40)
  return s
}
async function checkLD4(ck, s) {
  const { sim, walks, steps, falls, res } = s
  const label = 'LD4' + s.which
  ck.diagnostic(`${label} ${JSON.stringify({ res: res.value, error: res.error && res.error.stack, ticks: res.ticks, at: sim.cell().toArray(), dug: sim.dug.map(d => d.name + '@' + d.at), placed: sim.placed.map(p => p.name + '@' + p.at), refused: sim.refused, walks: walks.map(w => (w.kind || '') + ' ' + w.ok + ' ' + (w.escalate === false ? 'plain' : 'esc') + ' ' + w.err), logs: s.logs.slice(-6) })}`)
  assert.equal(res.error, undefined, String(res.error && res.error.stack))
  expect(ck, res.value === false, () => label + ': the call reports it could not get through: ' + res.value)
  expect(ck, sim.dug.length === 0, () => label + ': nothing of the wall is dug (rule 3): ' + JSON.stringify(sim.dug.map(d => d.name + '@' + d.at)))
  expect(ck, sim.placed.length === 0, () => label + ': nothing placed to climb over it: ' + JSON.stringify(sim.placed.map(p => p.name + '@' + p.at)))
  expect(ck, walks.every(w => w.escalate === false), () => label + ': plain walks only: ' + JSON.stringify(walks.filter(w => w.escalate !== false)))
  expect(ck, falls.length === 0, () => label + ': no fall damage: ' + JSON.stringify(falls))
  const fair = playedFairly(sim, walks, steps, { context: ck, digOk: () => false, placeOk: () => false })
  ck.diagnostic(`${label} metrics ${JSON.stringify({ ...fair })}`)
}
test('LD4: Walter\'s cobblestone wall round the shaft top: L.enterTop (A) and L.down (B) from outside it, and L.up under a collar round the entry (C), give up without digging or placing a block', async context => {
  for (const which of ['A', 'B', 'C']) await checkLD4(context, await runLD4(context, which))
})

// ================================================================ LD5: controls: the lab catches the breaches it is meant to catch ================================================================
test('LD5 controls: a click on a face turned away, a solid block into the player\'s own box, a ladder on a floor, a ladder plate into the player\'s box and a dig of the block a rung hangs on are each refused or recorded', async context => {
  const s = await world(context, { prefix: 'ap-ladder-ld5-', pos: [0.5, 50, 0.5], bounds: BOUNDS, inv: { stone_pickaxe: 1, cobblestone: 8, ladder: 4 }, build: sim => buildShaft(sim), registry: registryWith(SHAFT) })
  const { sim, bot } = s
  await sim.run(null, 20)
  const tryPlace = async (name, ref, face) => { await bot.equip(sim.give(name, 0)); try { await bot.placeBlock(bot.blockAt(v(...ref)), v(...face)); return 'placed' } catch (e) { return e.message } }
  // 1. the back face of the wall block two cells east (its east face looks away from the eye)
  sim.clear(1, 51, 0)
  assert.match(await tryPlace('cobblestone', [2, 51, 0], [1, 0, 0]), /cell-not-empty|place-face-not-in-view/)
  sim.clear(3, 51, 0)
  assert.match(await tryPlace('cobblestone', [2, 51, 0], [1, 0, 0]), /place-face-not-in-view/)
  // 2. a solid block into the player's own feet cell (the floor's top face)
  sim.clear(0, 50, 0)
  assert.match(await tryPlace('cobblestone', [0, 49, 0], [0, 1, 0]), /player-in-the-way/)
  // 3. a ladder on the floor's top face
  assert.match(await tryPlace('ladder', [0, 49, 0], [0, 1, 0]), /ladder-on-a-floor-or-ceiling/)
  // 4. a ladder plate into the player's box: pressed against the east wall, then a rung on it in its own cell
  sim.clear(0, 51, 0)
  bot.entity.position.x = 0.75
  assert.match(await tryPlace('ladder', [1, 50, 0], [-1, 0, 0]), /player-in-the-way-of-the-ladder-plate/)
  bot.entity.position.x = 0.5
  assert.equal(await tryPlace('ladder', [1, 50, 0], [-1, 0, 0]), 'placed', 'a centred player may hang a rung in its own cell')
  // 5. a dig of the block the rung at y52 hangs on pops the rung
  const dug = await s.drive(() => bot.dig(bot.blockAt(v(1, 52, 0))), 200)
  assert.equal(dug.error, undefined)
  assert.deepEqual(sim.popped.map(p => cellKey(p.at)), ['0,52,0'])
  // and playedFairly turns each into a failure
  const ck = { soft: [], diagnostic() {} }
  playedFairly(sim, s.walks, s.steps, { context: ck, digOk: () => false, placeOk: () => false })
  context.diagnostic('LD5 ' + JSON.stringify(ck.soft))
  for (const re of [/nothing refused/, /no rung or torch falls off/, /no unauthorised dig/, /no unauthorised placement/]) assert.ok(ck.soft.some(f => re.test(f)), re + ' ' + JSON.stringify(ck.soft))
})

// ================================================================ LD6: into the column from a branch, a plug in the column, a trip's slide to a level ================================================================
// The LD2 shaft (rung 58 and its wall gone, a branch west at y55). A: the bot stands in the branch (-2 55 0) and L.up (as plan.js calls it
// for a go-to above the top) gets into the column from the side and climbs out. B: a dirt plug fills the column at y60 (no rung there):
// L.clearPlug from the surface rides down to it, digs it from above and hangs the rung back, then L.down reaches the bottom. C: on a trip
// (sh.expedition) L.enterTop and L.rideTo down to y55 use the guarded slide: it stops at y55, never sliding past it.
async function runLD6(context, which, { ladderChanges = null } = {}) {
  const plug = which === 'B'
  const s = await world(context, { prefix: 'ap-ladder-ld6-', pos: which === 'A' ? [-1.5, 55, 0.5] : [2.5, 65, 0.5], bounds: BOUNDS, inv: LD2_OWN, build: sim => { buildLD2(sim); if (plug) sim.set(0, 60, 0, 'dirt') }, registry: registryWith(SHAFT), ladderChanges })
  s.which = which
  if (which === 'A') s.res = await s.drive(() => s.LD.up({ ...SHAFT }), 8000)
  else if (which === 'B') { s.plug = await s.drive(() => s.LD.clearPlug({ ...SHAFT }), 8000); s.res = await s.drive(() => s.LD.down({ ...SHAFT }), 8000); s.atEnd = s.sim.cell().toArray() }
  else { s.enter = await s.drive(() => s.LD.enterTop({ ...SHAFT, expedition: true }, { expedition: true }), 3000); s.ride = await rideTracked(s, 55, { expedition: true }); s.res = s.ride }
  await s.sim.run(null, 40)
  return s
}
async function checkLD6(ck, s) {
  const { sim, walks, steps, falls, res } = s
  const label = 'LD6' + s.which
  ck.diagnostic(`${label} ${JSON.stringify({ res: res.value, plug: s.plug && s.plug.value, enter: s.enter && s.enter.value, track: res.track, error: (res.error || (s.plug || {}).error || {}).stack, at: sim.cell().toArray(), dug: sim.dug.map(d => d.name + '@' + d.at + (d.onGround ? '' : ' airborne')), placed: sim.placed.map(p => p.name + '@' + p.at + ' from ' + p.from), refused: sim.refused, popped: sim.popped, falls, lying: s.hands.lying(), walks: walks.map(w => (w.kind || '') + ' ' + w.ok + ' ' + (w.escalate === false ? 'plain' : 'esc')), logs: s.logs.slice(-8) })}`)
  assert.equal(res.error, undefined, String(res.error && res.error.stack))
  if (s.which === 'A') expect(ck, res.value === true && outOnTop(s), () => label + ': from the branch into the column and out at the top: ' + JSON.stringify({ up: res.value, at: s.bot.entity.position, logs: s.logs.slice(-6) }))
  if (s.which === 'B') {
    expect(ck, s.plug.value === 1 && sim.blockName(0, 60, 0) === 'ladder', () => label + ': the plug is dug and its rung hung back: ' + JSON.stringify({ plug: s.plug.value, cell: sim.blockName(0, 60, 0) }))
    expect(ck, res.value === true && cellKey(s.atEnd) === '0,50,0', () => label + ': then L.down reaches the bottom: ' + JSON.stringify({ down: res.value, at: s.atEnd }))
    expect(ck, s.hands.lying().length === 0, () => label + ': the plug\'s drop is picked up: ' + JSON.stringify(s.hands.lying()))
  }
  if (s.which === 'C') {
    expect(ck, s.enter.value === true, () => label + ': a trip steps into the column at the top')
    expect(ck, res.value === true && res.track.ok, () => label + ': the guarded slide stops at y55: ' + JSON.stringify({ ride: res.value, track: res.track }))
  }
  expect(ck, falls.length === 0, () => label + ': no fall damage: ' + JSON.stringify(falls))
  expect(ck, unbacked(sim, 50, 64).length === 0, () => label + ': every rung on a full block: ' + JSON.stringify(unbacked(sim, 50, 64)))
  const fair = playedFairly(sim, walks, steps, { context: ck, digOk: d => s.which === 'B' && cellKey(d.at) === '0,60,0', placeOk: p => (p.name === 'ladder' && inColumn(p.at, 50, 64)) || (p.name === 'cobblestone' && cellKey(p.at) === cellKey(LD2_GAP_WALL)) })
  ck.diagnostic(`${label} metrics ${JSON.stringify({ ...fair, falls: falls.length })}`)
}
test('LD6: from a branch into the column and out (A), a dirt plug in the column dug from above and its rung hung back (B), a trip\'s guarded slide stops at y55 (C)', async context => {
  for (const which of ['A', 'B', 'C']) await checkLD6(context, await runLD6(context, which))
})

// ================================================================ mutation check: every fix, reverted alone, fails a scenario ================================================================
// Each row reverts ONE fix in brain/autopilot/ladder.js (compiled from the changed text; the require cache is restored) and runs the scenario
// that covers it: at least one of its checks must fail, and among the failures must be the one the fix is for (`expected`).
const SCENARIOS = {
  LD1A: [(c, o) => runLD1(c, o), checkLD1], LD1B: [(c, o) => runLD1(c, { ...o, expedition: true }), checkLD1],
  LD2A: [runLD2A, checkLD2A], LD2B: [runLD2B, checkLD2B],
  LD4A: [(c, o) => runLD4(c, 'A', o), checkLD4], LD6A: [(c, o) => runLD6(c, 'A', o), checkLD6], LD6B: [(c, o) => runLD6(c, 'B', o), checkLD6]
}
const MUTANTS = [
  { id: 'L1 wallFill: only a face in reach and view is clicked', scenario: 'LD1B', expected: /nothing refused/,
    changes: [['      if (!clickable(ref)) continue\n      if (await S.placeAgainst(ref.b, ref.face, name)', '      if (await S.placeAgainst(ref.b, ref.face, name)']] },
  { id: 'L2 dig: a wall gap sealed in the rock is filled from inside the next cell', scenario: 'LD1A', expected: /the shaft reaches y50|the gap in the ladder wall is filled/,
    changes: [['        if (!(await wallFill(wb, f.name))) fillLater = f.name', "        if (!(await wallFill(wb, f.name))) { why = 'no ladder wall'; break }"]] },
  { id: 'L3 dig (home): a drop held up on a side pocket\'s floor steps into the opening', scenario: 'LD1A', expected: /the shaft reaches y50/,
    changes: [['if (!nudged && Date.now() - t0 >= 600', 'if (false && !nudged && Date.now() - t0 >= 600']] },
  { id: 'L4 enterTop: a plain walk from afar too (never dig through a wall)', scenario: 'LD4A', expected: /nothing of the wall is dug|plain walks only/,
    changes: [['const walk = S.goto(goal, { dig: false, ms: 90000, escalate: false })', 'const walk = S.goto(goal, { dig: false, ms: 90000, escalate: !expedition && S.dist(v(...sh.entry)) > 6 })']] },
  { id: 'L5 rideTo down: a ride held up on the top rung\'s plate steps off it', scenario: 'LD2B', expected: /L.rideTo stops at y55/,
    changes: [['          else if (Date.now() - since >= 500 && L.inColumn(sh)) {', '          else if (false) {']] },
  { id: 'L6 rideTo up: a climb stalled under a missing rung hangs it from there', scenario: 'LD2B', expected: /never stalls for 10 s/,
    changes: [['                if (ladders() > 0) {\n                  bot.clearControlStates()\n                  await L.repair(sh, guard)', '                if (false) {\n                  bot.clearControlStates()\n                  await L.repair(sh, guard)']] },
  { id: 'L7 repair: the wall filled only from a face in reach and view', scenario: 'LD2A', expected: /nothing refused/,
    changes: [['        if (fillRefs(wb).some(clickable)) for', "        const g = S.block(wb.offset(0, -1, 0))\n        if (g && g.boundingBox === 'block' && (!sh.expedition || S.canSee(g))) for"],
      ['          await wallFill(wb, f.name, rethrowCancellation)', '          await S.placeAgainst(g, v(0, 1, 0), f.name).catch(rethrowCancellation)']] },
  { id: 'L8 hang (home): a rung only on a face in reach and view', scenario: 'LD6A', expected: /nothing refused/,
    changes: [['      if (!expedition && !clickable({ b: w, face: v(-w0[0], 0, -w0[1]) })) continue\n', '']] },
  { id: 'L9 dig: stepped away from the wall before the gap is filled from inside', scenario: 'LD1A', expected: /the shaft reaches y50|the gap in the ladder wall is filled|nothing refused/,
    changes: [['        await awayFromWall(below, wall)\n        if (!(await wallFill(wb, fillLater)))', '        if (!(await wallFill(wb, fillLater)))']] }
]
for (const m of MUTANTS) {
  test(`mutant ${m.id}: reverted alone, ${m.scenario} fails`, async context => {
    const [run, check] = SCENARIOS[m.scenario]
    const failures = await failuresOf(() => run(context, { ladderChanges: m.changes }), check)
    context.diagnostic(`MUTANT ${m.id} | ${m.scenario} | ${failures.length} failing | ${(failures.find(f => m.expected.test(f)) || failures[0] || 'none').slice(0, 240)}`)
    assert.ok(failures.length > 0, m.id + ': no check failed with the fix reverted')
    assert.ok(failures.some(f => m.expected.test(f)), m.id + ': the failure is the one this fix is for: ' + JSON.stringify(failures))
  })
}
