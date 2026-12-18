'use strict'
// brain/autopilot/mining.js (staircase descents, strip-mining tunnels, M.fill / M.seal / M.torch, ores in plain view, the ladder-backing
// guard) and brain/autopilot/storage.js (the storage room off the laddered shaft: corridor, 5x7x3 room, sealing, torches, double chests)
// on REAL mineflayer-pathfinder + prismarine-physics (tools/ladderlab/world over test/nav.helpers): offline, virtual time, no server.
// Both modules run on the REAL autopilot body skills (brain/autopilot/skills.js: S.clearCell, S.digBlock, S.mine, S.pickup, S.placeAgainst,
// S.goto, S.store, S.fetch), the real Navigator at its PRODUCTION default `escalate: true`, the real brain/los.js and (storage) the real
// brain/autopilot/ladder.js over a registry in a temp directory, wired as brain/autopilot/plan.js wires them (M.LD = ladder(...)).
//
// Model rules (what the lab enforces; a breach is refused and recorded in sim.refused):
//   - dig: the eye (feet + 1.62) within 4.5 of the block (eye to the nearest point of its cube) and a clear ray from the eye to its centre or
//     one of its six face points that first hits this block: never through an unbroken block. Dig time is prismarine-block's vanilla digTime
//     for the item in hand, 5x slower while airborne (recorded: every dig notes whether the feet were on the ground). Drops are ITEM ENTITIES
//     (vanilla popResource): spawned at the block's centre scattered up to 0.25 each way, they fall onto the first solid block and are picked
//     up only after 10 ticks (vanilla pickup delay) when the player's box grown by 1 sideways and 0.5 up/down touches them. A dig with water
//     or lava on one of its six sides is recorded as `wet` (lava or water let in).
//   - place: the clicked block must be a solid, non-liquid block, not an interactable one (chest, furnace, table, barrel) unless sneaking; the
//     target cell empty air; the clicked face within 4.5 of the eye, turned to the eye and in view (a clear ray to its centre: the point
//     S.placeAgainst aims at); never a block with a collision box into the player's 0.6 x 1.8 x 0.6 box. A torch goes on a top face (floor
//     torch) or a side face (wall_torch facing away from it), never on a bottom face. A chest faces the player and joins a single chest of the
//     same facing beside it into a double chest (vanilla).
//   - containers: an open is refused (and hangs, as an out-of-reach open does on a server) beyond 4.5 from the eye to the block's centre or
//     without the crosshair on it; a chest under a full block does not open (the lid).
//   - block light: a flood fill from every torch (14) through every cell that is not a full cube, 3 ticks late; no sky light underground.
//   - fairness: every physics tick on the ground moves under 0.35 blocks, an airborne one under 0.52 as in vanilla; the only other larger
//     steps are the pathfinder's recentring on an idle tick (playedFairly: no teleport, no flight).
// NOT modelled (unproven on a live server): mobs (M.defend's fights), hunger, fall damage, liquid FLOW (the liquids stay source blocks),
// gravel and sand falling, server-side inventory desync, real window/packet latency, chunk loading, item merging and despawn, tool wear,
// crafting (the bot carries its chests), sky light.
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
const miningWith = (changes) => loadMutated('../brain/autopilot/mining', { '../brain/autopilot/mining.js': changes })
const storageWith = (changes) => loadMutated('../brain/autopilot/storage', { '../brain/autopilot/storage.js': changes })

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

// every dig and place allowed by `digOk` / `placeOk`, nothing refused; every tick a physics step (no teleport, no flight)
function playedFairly(sim, walks, steps, { digOk = () => true, placeOk = () => true, context = null } = {}) {
  expect(context, sim.refused.length === 0, () => 'nothing refused (reach, line of sight, a face turned away, an occupied cell, a click on air): ' + JSON.stringify(sim.refused))
  assert.deepEqual(sim.dug.filter(dig => !digOk(dig)), [], 'no unauthorised dig')
  assert.deepEqual(sim.placed.filter(place => !placeOk(place)), [], 'no unauthorised placement')
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  const biggest = Math.max(0, ...physics.map(step => step.distance))
  assert.ok(physics.every(step => step.distance < (step.airborne ? 0.52 : 0.35)), 'no teleport: ' + JSON.stringify(physics.filter(step => step.distance >= (step.airborne ? 0.52 : 0.35))))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  assert.ok(snaps.length <= walks.length, JSON.stringify({ snaps: snaps.length, walks: walks.length }))
  assert.ok(steps.every(step => step.dy < 0.65), 'no flight: never more than a jump up in one tick')
  return { ticks: steps.length, walked: +walkedOf(steps).toFixed(1), maxPhysicsStep: +biggest.toFixed(3), snaps: snaps.length, walks: walks.length, escalated: walks.filter(w => w.escalate !== false).length, digs: sim.dug.length, places: sim.placed.length, refused: sim.refused.length, airborneDigs: sim.dug.filter(d => !d.onGround).length }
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

// ---------------------------------------------------------------- block light: a flood fill from the torches, 3 ticks late ----------------------------------------------------------------

const LIGHT_LAG = 3
const fullCube = (b) => !!b && b.shapes && b.shapes.length === 1 && b.shapes[0].join() === '0,0,0,1,1,1'
function installLight(sim) {
  const bot = sim.bot
  const SOURCES = { torch: 14, wall_torch: 14 }
  const raw = bot.blockAt
  const sources = new Map()
  let map = new Map(), dirtyAt = -LIGHT_LAG, pending = true
  const mark = () => { if (!pending) { pending = true; dirtyAt = sim.ticks } }
  const set = sim.set, clear = sim.clear
  sim.set = (x, y, z, name, props) => { const old = set(x, y, z, name, props); const k = `${x},${y},${z}`; if (SOURCES[name]) sources.set(k, SOURCES[name]); else sources.delete(k); mark(); return old }
  sim.clear = (x, y, z) => { clear(x, y, z); sources.delete(`${x},${y},${z}`); mark() }
  const passes = (x, y, z) => { const b = raw(new Vec3(x, y, z)); return !!b && !fullCube(b) }
  function recompute() {
    const out = new Map()
    for (const [k, level] of sources) {
      const [sx, sy, sz] = k.split(',').map(Number)
      const queue = [[sx, sy, sz, level]]
      if ((out.get(k) || 0) < level) out.set(k, level)
      while (queue.length) {
        const [x, y, z, l] = queue.shift()
        if (l <= 1) continue
        for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
          const nx = x + dx, ny = y + dy, nz = z + dz, nk = `${nx},${ny},${nz}`
          if ((out.get(nk) || 0) >= l - 1 || !passes(nx, ny, nz)) continue
          out.set(nk, l - 1)
          queue.push([nx, ny, nz, l - 1])
        }
      }
    }
    map = out
  }
  const current = () => { if (pending && sim.ticks - dirtyAt >= LIGHT_LAG) { pending = false; recompute() } return map }
  bot.blockAt = (pos) => {
    const b = raw(pos)
    if (b) { b.light = current().get(key(b.position)) || 0; b.skyLight = 0 }
    return b
  }
  return { lightAt: (x, y, z) => current().get(`${x},${y},${z}`) || 0, torches: () => [...sources.keys()].map(k => k.split(',').map(Number)) }
}

// ---------------------------------------------------------------- hands: digging with real dig times, item entities, placing ----------------------------------------------------------------

const FACE_POINTS = [[0, 0, 0], [0.45, 0, 0], [-0.45, 0, 0], [0, 0.45, 0], [0, -0.45, 0], [0, 0, 0.45], [0, 0, -0.45]]
const DROPS = { stone: 'cobblestone', cobblestone: 'cobblestone', dirt: 'dirt', grass_block: 'dirt', granite: 'granite', andesite: 'andesite', diorite: 'diorite', deepslate: 'cobbled_deepslate', coal_ore: 'coal', iron_ore: 'raw_iron', deepslate_iron_ore: 'raw_iron', chest: 'chest', torch: 'torch', wall_torch: 'torch', ladder: 'ladder' }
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
    const wet = SIX.filter(([dx, dy, dz]) => LIQUID.test(sim.blockName(at[0] + dx, at[1] + dy, at[2] + dz))).map(([dx, dy, dz]) => sim.blockName(at[0] + dx, at[1] + dy, at[2] + dz))
    sim.clear(...at)
    // what hung on the dug block falls off it (vanilla): a ladder or wall torch on one of its sides, a torch on its top
    for (const [dx, dy, dz] of SIX) {
      const q = [at[0] + dx, at[1] + dy, at[2] + dz], qb = bot.blockAt(v(...q))
      if (!qb) continue
      const facing = qb.getProperties && qb.getProperties().facing, d = { east: [1, 0], west: [-1, 0], south: [0, 1], north: [0, -1] }[facing]
      const hangs = (/^(ladder|wall_torch)$/.test(qb.name) && d && dy === 0 && -d[0] === -dx && -d[1] === -dz && q[0] - d[0] === at[0] && q[2] - d[1] === at[2]) || (qb.name === 'torch' && dy === 1)
      if (!hangs) continue
      sim.clear(...q)
      sim.popped.push({ tick: sim.ticks, name: qb.name, at: q, by: at })
      spawn(DROPS[qb.name], 1, v(q[0] + 0.5, q[1] + 0.25, q[2] + 0.5))
    }
    sim.dug.push({ tick: sim.ticks, name, at, held: hand ? hand.name : null, onGround, landed: !!bot.entity.onGround, ticks, wet: wet.length ? wet : null, from: bot.entity.position.floored().toArray() })
    const harvest = block.harvestTools ? !!(hand && block.harvestTools[hand.type]) : true
    if (DROPS[name] && harvest) spawn(DROPS[name], 1, block.position.offset(0.25 + random() * 0.5, 0.25, 0.25 + random() * 0.5))
    bot.emit('blockUpdate', block, bot.blockAt(block.position))
  }
  // the player's box (0.6 x 1.8 x 0.6) against a cell
  const inPlayer = (c) => { const p = bot.entity.position; return p.x - 0.3 < c.x + 1 && p.x + 0.3 > c.x && p.y < c.y + 1 && p.y + 1.8 > c.y && p.z - 0.3 < c.z + 1 && p.z + 0.3 > c.z }
  const faceSeen = (ref, face) => {
    const from = eye(), c = ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5)
    const toward = (from.x - c.x) * face.x + (from.y - c.y) * face.y + (from.z - c.z) * face.z
    if (toward <= 0) return false
    const offset = c.minus(from), length = offset.norm()
    const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.15)
    return !!hit && key(hit.position) === key(ref.position)
  }
  const chestFacing = (t) => {
    const p = bot.entity.position, dx = p.x - (t.x + 0.5), dz = p.z - (t.z + 0.5)
    return Math.abs(dx) > Math.abs(dz) ? (dx > 0 ? 'east' : 'west') : (dz > 0 ? 'south' : 'north')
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
    } else if (name === 'chest') {
      if (inPlayer(t)) refuse('player-in-the-way', at)
      const facing = chestFacing(t)
      props = { facing, type: 'single', waterlogged: false }
      const side = facing === 'north' || facing === 'south' ? [[1, 0], [-1, 0]] : [[0, 1], [0, -1]]
      for (const [dx, dz] of side) {
        const n = bot.blockAt(t.offset(dx, 0, dz))
        if (n && n.name === 'chest' && n.getProperties().type === 'single' && n.getProperties().facing === facing && !bot.controlState.sneak) {
          props.type = 'left'; sim.set(t.x + dx, t.y, t.z + dz, 'chest', { facing, type: 'right', waterlogged: false })
          break
        }
      }
    } else if (inPlayer(t)) refuse('player-in-the-way', at)
    sim.set(...at, name, props)
    held.count--
    sim.placed.push({ tick: sim.ticks, name, at, ref: ref.position.toArray(), face: face.toArray(), from: bot.entity.position.toArray().map(n => +n.toFixed(2)) })
    bot.emit('blockUpdate', cur, bot.blockAt(t))
  }
  bot._placeBlockWithOptions = (ref, face) => bot.placeBlock(ref, face)
  return { eye, hitDistance, seen, spawn, spawned, pickups, lying, inPlayer }
}

// ---------------------------------------------------------------- chests: reach, sight, the lid; an open that is refused hangs ----------------------------------------------------------------

function installChests(sim, bot) {
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const distance = (block) => eye().distanceTo(block.position.offset(0.5, 0.5, 0.5))
  const seen = (block) => {
    const b = bot.blockAt(block.position), sh = (b && b.shapes && b.shapes[0]) || [0, 0, 0, 1, 1, 1]
    const mid = [(sh[0] + sh[3]) / 2, (sh[1] + sh[4]) / 2, (sh[2] + sh[5]) / 2], half = [(sh[3] - sh[0]) / 2, (sh[4] - sh[1]) / 2, (sh[5] - sh[2]) / 2]
    const points = [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].map(([x, y, z]) => block.position.offset(mid[0] + x * half[0] * 0.8, mid[1] + y * half[1] * 0.8, mid[2] + z * half[2] * 0.8))
    const from = eye()
    return points.some(p => { const offset = p.minus(from), length = offset.norm(); const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.01); return !!hit && key(hit.position) === key(block.position) })
  }
  const groups = new Map()
  const stackSize = (name) => mcData.itemsByName[name].stackSize
  // a double chest is one inventory: either half opens both
  const groupKey = (position) => {
    const b = bot.blockAt(v(...position)); if (!b || b.name !== 'chest') return cellKey(position)
    const pr = b.getProperties(); if (pr.type === 'single') return cellKey(position)
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const n = bot.blockAt(v(position[0] + dx, position[1], position[2] + dz))
      if (n && n.name === 'chest' && n.getProperties().facing === pr.facing && n.getProperties().type !== 'single') return [cellKey(position), cellKey([position[0] + dx, position[1], position[2] + dz])].sort().join('|')
    }
    return cellKey(position)
  }
  const slotsOf = (position) => {
    const k = groupKey(position)
    if (!groups.has(k)) groups.set(k, Array(k.includes('|') ? 2 * CHEST_SLOTS : CHEST_SLOTS).fill(null))
    return groups.get(k)
  }
  const opens = [], refusals = [], lidBlocked = []
  const nextTick = () => new Promise(resolve => bot.once('physicsTick', resolve))
  bot.openContainer = async (block) => {
    const at = key(block.position), d = distance(block)
    if (!/chest|barrel/.test(sim.blockName(block.position.x, block.position.y, block.position.z))) return Promise.reject(new Error('no container at ' + at))
    if (d > REACH || !seen(block)) {
      refusals.push({ chest: at, distance: +d.toFixed(2), seen: seen(block), tick: sim.ticks, at: bot.entity.position.toArray().map(n => +n.toFixed(2)) })
      return new Promise(() => {})
    }
    if (fullCube(bot.blockAt(block.position.offset(0, 1, 0)))) { lidBlocked.push({ chest: at, tick: sim.ticks }); return new Promise(() => {}) }
    await nextTick()
    opens.push({ chest: at, distance: +d.toFixed(2), tick: sim.ticks, group: groupKey(block.position.toArray()) })
    const slots = slotsOf(block.position.toArray())
    const stillInReach = () => distance(block) <= REACH
    return {
      containerItems: () => slots.filter(Boolean).map(stack => ({ ...stack, type: mcData.itemsByName[stack.name].id })),
      async withdraw(type, metadata, count) {
        await nextTick()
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
        await nextTick()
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
        carried.count -= wanted - left
      },
      close() {}
    }
  }
  const contentsOf = (position) => { const out = {}; for (const stack of slotsOf(position)) if (stack) out[stack.name] = (out[stack.name] || 0) + stack.count; return out }
  return { opens, refusals, lidBlocked, contentsOf, distance, seen, groupKey }
}

// ---------------------------------------------------------------- one bot in a lab world ----------------------------------------------------------------

// the navigator at its production default (escalate: true), the lab's hands, light and chests, the real autopilot skills and mining module,
// the real ladder module over a registry in a temp directory
async function world(context, { pos, bounds, inv, build, prefix, cap = 36, mining = null, registry = null }) {
  const dir = tmpDir(context, prefix)
  if (registry) fs.writeFileSync(path.join(dir, 'registry.json'), JSON.stringify(registry))
  let lights = null
  const lab = await rig({ make: makeLab, pos, bounds, inv }, sim => { lights = installLight(sim); build(sim) }, { config: { escalate: true } })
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
  const chests = installChests(sim, bot)
  const walks = [], logs = []
  const navGoto = nav.goto.bind(nav)
  nav.goto = async (goal, opts = {}) => {
    const startTick = sim.ticks, res = await navGoto(goal, opts)
    walks.push({ label: opts.label, ok: res.ok, err: res.err, escalate: opts.escalate, startAtDig: opts.startAtDig, ticks: sim.ticks - startTick, at: sim.cell().toArray(), kind: goal && goal.constructor && goal.constructor.name, goal: goal && goal.pos ? goal.pos.toArray() : null })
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
  // the production modules, loaded fresh after BOT_REGISTRY points into this lab's directory
  for (const rel of ['../brain/autopilot/ladder']) delete require.cache[require.resolve(rel)]
  const makeSkills = require('../brain/autopilot/skills')
  const S = makeSkills({ bot, api, log })
  quietSkills(bot)
  const M = (mining || require('../brain/autopilot/mining'))(S, api, log)
  M.LD = require('../brain/autopilot/ladder')(bot, S, goals, S.v, log)
  bot._ap = { S, M }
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
  const opensInReach = () => {
    for (const open of chests.opens) assert.ok(open.distance <= REACH, JSON.stringify(open))
    assert.deepEqual(chests.refusals, [], 'nothing was opened out of reach or through a wall')
    assert.deepEqual(chests.lidBlocked, [], 'no chest lid under a block')
  }
  return { ...lab, dir, api, S, M, walks, logs, steps, hands, chests, bag, lights, drive, opensInReach }
}

// every unit of a kind lying on the ground; every drop of a kind spawned
const lyingOf = (w, name) => w.hands.lying().filter(l => l.name === name).reduce((a, l) => a + l.count, 0)
const dropsOf = (w, name) => w.hands.spawned.filter(s => s.name === name).reduce((a, s) => a + s.count, 0)
const wetDigs = (w) => w.sim.dug.filter(d => d.wet)
const ORE = /^(deepslate_)?(iron|coal|copper|gold|diamond|redstone|lapis)_ore$/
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

// ================================================================ M1: a staircase down 11 levels, then a strip tunnel through an ore vein ================================================================
// Solid stone x -4..28, y 44..64, z -5..5; the bot stands on the surface (0.5 65 0.5), carrying a stone pickaxe, 16 torches, 32 cobblestone
// and bread; everything below the surface is dark (block light 0). M.descend(54, dir0 east) as goals.js goDownMine calls it, then
// M.tunnel(east, 10) along y 54 with the default ore pattern. A coal vein sits in the tunnel's south wall (z +1 at head height, a second
// block behind it at z +2) and iron ore in the north wall at the feet (z -1).
const M1_BOUNDS = { x0: -8, x1: 32, y0: 40, y1: 80, z0: -8, z1: 8 }
const M1_OWN = { stone_pickaxe: 1, torch: 16, cobblestone: 32, bread: 8 }
const M1_COAL = [[14, 55, 1], [14, 55, 2]], M1_IRON = [17, 54, -1]
function buildM1(sim) {
  sim.fill(-4, 44, -5, 28, 64, 5, 'stone')
  for (const c of M1_COAL) sim.set(...c, 'coal_ore')
  sim.set(...M1_IRON, 'iron_ore')
}
async function runM1(context, { mining = null } = {}) {
  const s = await world(context, { prefix: 'ap-mining-m1-', pos: [0.5, 65, 0.5], bounds: M1_BOUNDS, inv: M1_OWN, build: buildM1, mining })
  s.down = await s.drive(() => s.M.descend(54, { dir0: 0 }), 20000)
  s.stairTorches = s.lights.torches().filter(([x, y]) => x >= 0 && x <= 10 && y >= 54)
  s.poppedOnStairs = s.sim.popped.slice()
  s.tun = await s.drive(() => s.M.tunnel(0, 10, { targets: ORE }), 30000)
  await s.sim.run(null, 40)
  return s
}
async function checkM1(ck, s) {
  const { sim, S, walks, steps, hands, lights, down, tun } = s
  ck.diagnostic(`M1 ${JSON.stringify({ down: down.value, tun: tun.value, error: (down.error || tun.error || {}).stack, ticks: [down.ticks, tun.ticks], at: sim.cell().toArray(), torches: lights.torches(), lying: hands.lying(), bag: sim.inv(), placed: sim.placed.map(p => p.name + '@' + p.at), refused: sim.refused, popped: sim.popped, logs: s.logs.slice(-12) })}`)
  assert.equal(down.error, undefined, String(down.error && down.error.stack))
  assert.equal(down.value.ok, true, JSON.stringify(down.value))
  assert.equal(down.value.steps, 11)
  // the staircase is not left dark: the descent's torch (every 10 stairs) goes down on the stairs and stays there (a torch on the wall the
  // next stair digs out falls off)
  expect(ck, s.stairTorches.length >= 1 && s.poppedOnStairs.length === 0, () => 'a torch lights the staircase: ' + JSON.stringify({ torches: lights.torches(), popped: s.poppedOnStairs }))
  assert.equal(tun.error, undefined, String(tun.error && tun.error.stack))
  assert.equal(tun.value.len, 10, JSON.stringify(tun.value))
  assert.deepEqual(sim.cell().toArray(), [21, 54, 0])
  for (const c of [M1_COAL[0], M1_IRON]) assert.ok(!ORE.test(sim.blockName(...c)), 'the ore in plain view is mined: ' + c)
  assert.ok(sim.count('coal') >= 1 && sim.count('raw_iron') === 1, 'coal and raw iron in the bag: ' + JSON.stringify(sim.inv()))
  // every ore mined is picked up: none is left lying in a pocket the bot cannot reach and then walled in by the tunnel's plug
  expect(ck, sim.count('coal') === dropsOf(s, 'coal') && sim.count('raw_iron') === dropsOf(s, 'raw_iron'), () => 'every ore mined is picked up: ' + JSON.stringify({ bag: sim.inv(), lying: hands.lying(), spawned: hands.spawned.filter(x => x.name !== 'cobblestone') }))
  expect(ck, hands.lying().length === 0, () => 'no drop left lying (rule 4): ' + JSON.stringify(hands.lying()))
  expect(ck, sim.popped.length === 0, () => 'no torch or rung falls off: ' + JSON.stringify(sim.popped))
  assert.ok(lights.torches().some(([x, y]) => x >= 11 && y === 54), 'a torch in the tunnel')
  for (const t of lights.torches()) {
    const b = s.bot.blockAt(v(...t)), under = s.bot.blockAt(v(t[0], t[1] - 1, t[2]))
    if (b.name === 'torch') assert.ok(fullCube(under), 'a floor torch stands on a full block: ' + t)
  }
  // every dig from the ground (never a swing while falling or hopping) and never next to a liquid
  expect(ck, sim.dug.every(d => d.onGround), () => 'no airborne dig: ' + JSON.stringify(sim.dug.filter(d => !d.onGround).map(d => d.name + '@' + d.at + ' from ' + d.from + ' ' + d.ticks + 't')))
  assert.deepEqual(wetDigs(s), [])
  // the way back up: the staircase is walkable (a plain walk, no digging, no placing)
  const digs = sim.dug.length, places = sim.placed.length
  const up = await s.drive(() => S.goto(new goals.GoalBlock(0, 65, 0), { dig: false, escalate: false, ms: 60000 }), 3000)
  assert.equal(up.value && up.value.ok, true, 'the stairs walk back up: ' + JSON.stringify(up.value))
  assert.equal(sim.dug.length, digs, 'nothing dug on the way up')
  assert.equal(sim.placed.length, places, 'nothing placed on the way up')
  const fair = playedFairly(sim, walks, steps, { context: ck, digOk: d => d.at[2] >= -2 && d.at[2] <= 2, placeOk: p => /^(torch|wall_torch|cobblestone)$/.test(p.name) })
  ck.diagnostic(`M1 metrics ${JSON.stringify({ descendTicks: down.ticks, tunnelTicks: tun.ticks, ...fair, pickups: hands.pickups.length, torches: lights.torches().length, lying: hands.lying().length })}`)
}

test('M1: a staircase dug 11 levels down and a 10-block strip tunnel through a coal and iron vein: every dig in reach and in view from the ground, the ores mined and picked up, no drop left lying, the dark staircase and tunnel get torches, and the stairs walk back up', async context => {
  await checkM1(context, await runM1(context))
})

// ================================================================ M2: water and lava stop the tunnel, M.fill patches a pit and a roof opening, M.seal walls the bot in ================================================================
// Solid stone x -20..10, y 44..64, z -5..5; the bot stands in a 1x2 cut at 0 54 0 (stone pickaxe, 16 torches, 32 cobblestone, bread).
//   east (+x): a water source at 4 55 1 touches the head cell of the cell 4 54 0: the tunnel stops before opening it.
//   A flat cave one block high lies right over the start (x -1..2, y 56, z -1..1): the first roof cell east of the start (1 56 0) is an
//   opening whose only solid neighbour is the block above it.
//   west (-x): a pit two deep under 3 cells out (-3 53 0, -3 52 0: the floor patch has no block below it to click; the block the bot stands
//   on shows the pit only its far face) and lava at -13 54 2 (two blocks off the tunnel line): the tunnel stops before it comes within two
//   blocks of the lava. Then M.seal walls the bot in where it stopped, as M.defend does when mobs come.
const M2_BOUNDS = { x0: -24, x1: 14, y0: 40, y1: 70, z0: -8, z1: 8 }
const M2_OWN = { stone_pickaxe: 1, torch: 16, cobblestone: 32, bread: 8 }
const M2_WATER = [4, 55, 1], M2_LAVA = [-13, 54, 2], M2_PIT = [[-3, 53, 0], [-3, 52, 0]]
const M2_CAVE = []; for (let x = -1; x <= 2; x++) for (let z = -1; z <= 1; z++) M2_CAVE.push([x, 56, z])
function buildM2(sim) {
  sim.fill(-20, 44, -5, 10, 64, 5, 'stone')
  sim.clear(0, 54, 0); sim.clear(0, 55, 0)
  sim.set(...M2_WATER, 'water', { level: 0 })
  sim.set(...M2_LAVA, 'lava', { level: 0 })
  for (const c of [...M2_PIT, ...M2_CAVE]) sim.clear(...c)
}
async function runM2(context, { mining = null } = {}) {
  const s = await world(context, { prefix: 'ap-mining-m2-', pos: [0.5, 54, 0.5], bounds: M2_BOUNDS, inv: M2_OWN, build: buildM2, mining })
  s.east = await s.drive(() => s.M.tunnel(0, 8, { targets: ORE }), 20000)
  s.eastAt = s.sim.cell().toArray()
  s.eastRoof = [1, 2, 3].map(x => s.sim.blockName(x, 56, 0))
  s.west = await s.drive(() => s.M.tunnel(2, 20, { targets: ORE }), 40000)
  s.westAt = s.sim.cell().toArray()
  s.sealAt = s.bot.entity.position.clone()
  s.seal = await s.drive(() => s.M.seal(), 4000)
  await s.sim.run(null, 40)
  return s
}
async function checkM2(ck, s) {
  const { sim, walks, steps, hands, east, west, seal } = s
  ck.diagnostic(`M2 ${JSON.stringify({ east: east.value, eastAt: s.eastAt, west: west.value, westAt: s.westAt, seal: seal.value, sealAt: s.sealAt, error: (east.error || west.error || seal.error || {}).stack, placed: sim.placed.map(p => p.name + '@' + p.at + ' ref ' + p.ref), refused: sim.refused, logs: s.logs.filter(l => /PLACE|autopilot/.test(l)).slice(-12) })}`)
  for (const r of [east, west, seal]) assert.equal(r.error, undefined, String(r.error && r.error.stack))
  // water: the tunnel stops before the cell whose head touches it; the water is never let in
  assert.equal(east.value.reason, 'water', JSON.stringify(east.value))
  assert.deepEqual(s.eastAt, [3, 54, 0])
  assert.equal(sim.blockName(4, 54, 0), 'stone', 'the cell next to the water is not opened')
  assert.equal(sim.blockName(4, 55, 0), 'stone')
  // lava: the tunnel stops two blocks off it
  assert.equal(west.value.reason, 'lava', JSON.stringify(west.value))
  assert.deepEqual(s.westAt, [-10, 54, 0])
  assert.equal(sim.blockName(...M2_LAVA), 'lava')
  assert.deepEqual(wetDigs(s), [], 'no dig next to water or lava')
  for (const d of sim.dug) assert.ok(Math.max(Math.abs(d.at[0] - M2_LAVA[0]), Math.abs(d.at[1] - M2_LAVA[1]), Math.abs(d.at[2] - M2_LAVA[2])) > 2, 'nothing dug within two of the lava: ' + d.at)
  // the pit: its top cell is filled from a face in view, so the floor is whole
  expect(ck, fullCube(s.bot.blockAt(v(...M2_PIT[0]))), () => 'the pit is patched: ' + sim.blockName(...M2_PIT[0]))
  // the roof opening into the cave: every roof cell over the tunnel the bot walked is closed as it passes (east), and at the end
  expect(ck, s.eastRoof.every(n => n !== 'air'), () => 'the roof openings over the east leg are plugged as the bot passes: ' + s.eastRoof.join(','))
  expect(ck, [-1, 0, 1, 2, 3].every(x => fullCube(s.bot.blockAt(v(x, 56, 0)))), () => 'every roof cell over the tunnel is closed at the end: ' + [-1, 0, 1, 2, 3].map(x => sim.blockName(x, 56, 0)))
  // M.seal: the bot is walled in on every open side, at the feet and the head
  const me = sim.cell()
  const open = [[1, 0], [-1, 0], [0, 1], [0, -1]].flatMap(([dx, dz]) => [0, 1].map(dy => me.offset(dx, dy, dz))).filter(c => !fullCube(s.bot.blockAt(c)))
  expect(ck, open.length === 0, () => 'M.seal closed every side: open ' + JSON.stringify(open.map(c => c.toArray())) + ' at ' + JSON.stringify(s.sealAt))
  assert.deepEqual(hands.lying().filter(l => l.name !== 'cobblestone'), [])
  const fair = playedFairly(sim, walks, steps, { context: ck, digOk: d => d.at[2] >= -1 && d.at[2] <= 1, placeOk: p => /^(torch|wall_torch|cobblestone)$/.test(p.name) })
  ck.diagnostic(`M2 metrics ${JSON.stringify({ eastTicks: east.ticks, westTicks: west.ticks, sealTicks: seal.ticks, ...fair, pickups: hands.pickups.length })}`)
}

test('M2: water and lava stop the tunnel before either is opened; the floor pit and the roof opening into a cave are patched from faces in view; M.seal walls the bot in without a block into its own box; nothing refused', async context => {
  await checkM2(context, await runM2(context))
})

// ================================================================ M3: mining next to a registered laddered shaft never digs a block a rung hangs on ================================================================
// Solid stone x -8..10, y 36..64, z -10..10. The shaft (recorded as the plan records it, st.mine = { ladder: true, entry, bottom, wall }):
// column x 0 z 0 from y 50 (bottom, floor at 49) to the entry at y 65; every rung faces west on the east wall (x 1), but for the rung at
// y 52, repaired long ago onto the south side (it faces north and hangs on 0 52 1: what backsRung guards). The bot stands at the bottom.
//   A: M.descend(42, { maxSteps: 40, dir0: east }) as plan.js:1464 starts a new level from the foot of the shaft (st.mine.dir0 is the
//      branch heading, here east: straight into the ladder wall).
//   B: M.tunnel(south, 6) from the bottom (goals.js: no pickup hook): the repaired rung's backing block is coal ore in plain view in the
//      tunnel's roof; a second coal ore further on (0 52 3) hangs nothing.
const M3_BOUNDS = { x0: -12, x1: 14, y0: 30, y1: 80, z0: -14, z1: 14 }
const M3_OWN = { stone_pickaxe: 1, torch: 16, cobblestone: 32, bread: 8 }
const M3_SHAFT = { ladder: true, entry: [0, 65, 0], bottom: [0, 50, 0], wall: [1, 0], shaft: 'm3-shaft', dir0: 0 }
const M3_BACKING = [], M3_RUNGS = []
for (let y = 50; y <= 64; y++) { M3_RUNGS.push([0, y, 0]); M3_BACKING.push(y === 52 ? [0, 52, 1] : [1, y, 0]) }
function buildM3(sim) {
  sim.fill(-8, 36, -10, 10, 64, 10, 'stone')
  for (let y = 50; y <= 64; y++) sim.set(0, y, 0, 'ladder', { facing: y === 52 ? 'north' : 'west', waterlogged: false })
  sim.set(0, 52, 1, 'coal_ore')
  sim.set(0, 52, 3, 'coal_ore')
}
async function m3World(context, { mining = null } = {}) {
  const s = await world(context, { prefix: 'ap-mining-m3-', pos: [0.5, 50, 0.5], bounds: M3_BOUNDS, inv: M3_OWN, build: buildM3, mining })
  s.M.st = { mine: { ...M3_SHAFT }, spawners: [] }
  s.ladders = () => M3_RUNGS.filter(c => s.sim.blockName(...c) !== 'ladder')
  s.backing = () => M3_BACKING.filter(c => !fullCube(s.bot.blockAt(v(...c))))
  return s
}
async function runM3A(context, opts) {
  const a = await m3World(context, opts)
  a.down = await a.drive(() => a.M.descend(42, { maxSteps: 40, dir0: 0 }), 20000)
  await a.sim.run(null, 30)
  return a
}
async function checkM3A(ck, a) {
  const { down } = a
  ck.diagnostic(`M3 A ${JSON.stringify({ value: down.value, error: down.error && down.error.stack, at: a.sim.cell().toArray(), popped: a.sim.popped, dug: a.sim.dug.slice(0, 6).map(d => d.name + '@' + d.at), refused: a.sim.refused })}`)
  assert.equal(down.error, undefined, String(down.error && down.error.stack))
  expect(ck, a.sim.popped.length === 0 && a.ladders().length === 0, () => 'A: no rung falls off: ' + JSON.stringify({ popped: a.sim.popped, missing: a.ladders() }))
  expect(ck, a.backing().length === 0, () => 'A: no backing block dug: ' + JSON.stringify(a.backing()))
  assert.equal(down.value.ok, true, 'the staircase goes down another way: ' + JSON.stringify(down.value))
  const fair = playedFairly(a.sim, a.walks, a.steps, { context: ck, placeOk: p => /^(torch|wall_torch|cobblestone)$/.test(p.name) })
  ck.diagnostic(`M3 A metrics ${JSON.stringify({ ticks: down.ticks, ...fair, popped: a.sim.popped.length })}`)
}
async function runM3B(context, opts) {
  const b = await m3World(context, opts)
  b.tun = await b.drive(() => b.M.tunnel(1, 6, { targets: ORE }), 20000)
  await b.sim.run(null, 40)
  return b
}
async function checkM3B(ck, b) {
  const { tun } = b
  ck.diagnostic(`M3 B ${JSON.stringify({ value: tun.value, error: tun.error && tun.error.stack, at: b.sim.cell().toArray(), popped: b.sim.popped, dug: b.sim.dug.filter(d => ORE.test(d.name)).map(d => d.name + '@' + d.at), lying: b.hands.lying(), refused: b.sim.refused })}`)
  assert.equal(tun.error, undefined, String(tun.error && tun.error.stack))
  expect(ck, b.sim.popped.length === 0 && b.ladders().length === 0, () => 'B: no rung falls off: ' + JSON.stringify({ popped: b.sim.popped, missing: b.ladders() }))
  expect(ck, b.backing().length === 0, () => 'B: the repaired rung\'s backing ore is left in the wall: ' + JSON.stringify(b.backing()))
  assert.equal(tun.value.len, 6, JSON.stringify(tun.value))
  assert.ok(!ORE.test(b.sim.blockName(0, 52, 3)), 'the coal that hangs nothing is mined')
  assert.ok(b.sim.count('coal') >= 1, 'and picked up')
  const fair = playedFairly(b.sim, b.walks, b.steps, { context: ck, placeOk: p => /^(torch|wall_torch|cobblestone)$/.test(p.name) })
  ck.diagnostic(`M3 B metrics ${JSON.stringify({ ticks: tun.ticks, ...fair, popped: b.sim.popped.length })}`)
}

test('M3: next to a registered laddered shaft, neither a staircase begun at its foot heading into the ladder wall (A) nor a strip tunnel with the backing block of a repaired rung in plain view (B) digs a block a rung hangs on; every rung stays', async context => {
  await checkM3A(context, await runM3A(context))
  await checkM3B(context, await runM3B(context))
})

// ================================================================ storage.js: the storage room off the laddered shaft ================================================================
// Stone x -16..8, y 40..64, z -8..8, open sky above y 64. The shaft (registry and st.mine as plan.js records them): column x 0 z 0, rungs
// facing west on the east wall from y 50 (bottom, floor 49) to 64, entry 0 65 0. The room's level is max(bottom + 2, entry - 10) = 55; it
// runs west (away from the ladder wall): corridor x -1..-2, room x -3..-9, z -2..2, y 55..57. The bot starts on the surface beside the shaft
// with a stone pickaxe, 16 torches, 64 cobblestone, 4 chests, bread, and 12 raw iron and 20 coal to store.
const ST_BOUNDS = { x0: -20, x1: 12, y0: 36, y1: 80, z0: -12, z1: 12 }
const ST_OWN = { stone_pickaxe: 1, torch: 16, cobblestone: 64, chest: 4, bread: 8, raw_iron: 12, coal: 20 }
const ST_SHAFT = { id: 'st-shaft', by: 'OzoGo444', entry: [0, 65, 0], wall: [1, 0], bottom: [0, 50, 0], at: 0, levels: [] }
const ST_RUNGS = []; for (let y = 50; y <= 64; y++) ST_RUNGS.push([0, y, 0])
const ST_ROOM = { x0: -9, x1: -3, y0: 55, y1: 57, z0: -2, z1: 2 }
const inStRoom = (at) => at[0] >= ST_ROOM.x0 && at[0] <= ST_ROOM.x1 && at[1] >= ST_ROOM.y0 && at[1] <= ST_ROOM.y1 && at[2] >= ST_ROOM.z0 && at[2] <= ST_ROOM.z1
const inStCorridor = (at) => (at[0] === -1 || at[0] === -2) && at[2] === 0 && (at[1] === 55 || at[1] === 56)
function buildStorage(sim, extra) {
  sim.fill(-16, 40, -8, 8, 64, 8, 'stone')
  for (let y = 50; y <= 64; y++) sim.set(0, y, 0, 'ladder', { facing: 'west', waterlogged: false })
  if (extra) extra(sim)
}
async function storageWorld(context, { extra, lib = null, mining = null, prefix = 'ap-storage-' } = {}) {
  const registry = { worlds: { 'spawn 0,0': { shafts: [{ ...ST_SHAFT }], rooms: [] } } }
  const s = await world(context, { prefix, pos: [2.5, 65, 2.5], bounds: ST_BOUNDS, inv: ST_OWN, build: sim => buildStorage(sim, extra), registry, mining })
  const notes = []
  const st = { mine: { ladder: true, shaft: ST_SHAFT.id, entry: ST_SHAFT.entry, bottom: ST_SHAFT.bottom, wall: ST_SHAFT.wall } }
  s.M.st = st
  const G = { state: st, note: (m) => notes.push(`${s.sim.ticks} ${m}`), save: () => {} }
  s.G = G; s.notes = notes; s.st = st
  s.step = (lib || require('../brain/autopilot/storage'))(G, s.S, s.M, s.api, s.api.log)
  s.rungsMissing = () => ST_RUNGS.filter(c => s.sim.blockName(...c) !== 'ladder')
  return s
}

// ---------------------------------------------------------------- S1: dig, seal, light, chests, store and read back ----------------------------------------------------------------
// A cave pocket opens off the room's south wall (x -6, y 55..56, z 3..4), a hole two deep under its floor (-8 54 0, -8 53 0) and a pocket
// over its roof (-5 58 -1). storage.run() as the plan's step runs it; then G.storageGo() walks back in and the bot stores its iron and coal in
// the first chest and reads them back (S.store / S.fetch, which open the chest: reach and sight).
const S1_CAVE = [[-6, 55, 3], [-6, 56, 3], [-6, 55, 4], [-6, 56, 4], [-8, 54, 0], [-8, 53, 0], [-5, 58, -1]]
const roomShell = () => {
  const inside = (c) => inStRoom(c) || inStCorridor(c)
  const out = new Map()
  for (let x = ST_ROOM.x0; x <= ST_ROOM.x1; x++) for (let y = ST_ROOM.y0; y <= ST_ROOM.y1; y++) for (let z = ST_ROOM.z0; z <= ST_ROOM.z1; z++) {
    for (const [dx, dy, dz] of SIX) { const q = [x + dx, y + dy, z + dz]; if (!inside(q)) out.set(cellKey(q), q) }
  }
  return [...out.values()]
}
async function runS1(context, { lib = null, mining = null } = {}) {
  const s = await storageWorld(context, { lib, mining, prefix: 'ap-storage-s1-', extra: sim => { for (const c of S1_CAVE) sim.clear(...c) } })
  s.run = await s.drive(() => s.step.run(), 60000)
  await s.sim.run(null, 40)
  return s
}
async function checkS1(ck, s) {
  const { sim, bot, walks, steps, hands, chests, lights, notes } = s
  const room = () => s.M.LD.rooms().find(r => r.type === 'storage')
  ck.diagnostic(`S1 run ${JSON.stringify({ value: s.run.value, error: s.run.error && s.run.error.stack, ticks: s.run.ticks, at: sim.cell().toArray(), notes, room: room(), placed: sim.placed.map(p => p.name + '@' + p.at + ' from ' + p.from), refused: sim.refused, popped: sim.popped, logs: s.logs.filter(l => /LADDER|PLACE|STORE|FETCH/.test(l)).slice(-15) })}`)
  assert.equal(s.run.error, undefined, String(s.run.error && s.run.error.stack))
  // nothing dug outside the room and the corridor (the shaft's walls, the floor round a hole, the corridor's walls)
  expect(ck, sim.dug.every(d => inStRoom(d.at) || inStCorridor(d.at)), () => 'no dig outside the room and corridor: ' + JSON.stringify(sim.dug.filter(d => !inStRoom(d.at) && !inStCorridor(d.at)).map(d => d.name + '@' + d.at + ' from ' + d.from)))
  // every dig from the ground, but for the first corridor cell (feet and head), dug from the rung at the room's level, holding on: a dig
  // from a ladder runs at the airborne rate for any player. Never from the shaft's foot or anywhere else the bot slid or fell to
  const offGround = sim.dug.filter(d => !d.onGround)
  expect(ck, offGround.every(d => cellKey(d.from) === '0,55,0' && d.at[0] === -1 && d.at[2] === 0), () => 'no airborne dig but the corridor\'s first cell from the rung at y55: ' + JSON.stringify(offGround.map(d => d.name + '@' + d.at + ' from ' + d.from)))
  assert.equal(s.run.value, true, 'the room is done: ' + notes.join(' | '))
  // the corridor and every room cell are open (or hold a chest or a torch)
  const roomCells = []; for (let x = ST_ROOM.x0; x <= ST_ROOM.x1; x++) for (let y = ST_ROOM.y0; y <= ST_ROOM.y1; y++) for (let z = ST_ROOM.z0; z <= ST_ROOM.z1; z++) roomCells.push([x, y, z])
  assert.deepEqual([...roomCells, [-1, 55, 0], [-1, 56, 0], [-2, 55, 0], [-2, 56, 0]].filter(c => !/^(air|cave_air|chest|torch|wall_torch)$/.test(sim.blockName(...c))).map(c => c + ' ' + sim.blockName(...c)), [], 'the room is dug out whole')
  // sealed: nothing outside the room's shell is open to it but the corridor
  const open = roomShell().filter(c => !fullCube(bot.blockAt(v(...c))))
  expect(ck, open.length === 0, () => 'every opening in the shell is sealed: ' + JSON.stringify(open.map(c => c + ' ' + sim.blockName(...c))))
  // lit: no floor cell of the room in the dark
  const dark = roomCells.filter(c => c[1] === ST_ROOM.y0 && /^(air|cave_air)$/.test(sim.blockName(...c)) && lights.lightAt(...c) === 0)
  expect(ck, dark.length === 0 && lights.torches().filter(inStRoom).length >= 2, () => 'the room is lit: ' + JSON.stringify({ torches: lights.torches(), dark }))
  // two double chests on the chest spots, recorded in the room
  const chestsAt = roomCells.filter(c => sim.blockName(...c) === 'chest')
  expect(ck, chestsAt.length === 4 && chestsAt.every(c => bot.blockAt(v(...c)).getProperties().type !== 'single'), () => 'two double chests: ' + JSON.stringify(chestsAt.map(c => c + ' ' + JSON.stringify(bot.blockAt(v(...c)).getProperties()))))
  assert.equal((room() || {}).chests && room().chests.length, chestsAt.length, 'the room record lists every chest: ' + JSON.stringify(room()))
  // the ladder is whole, the bot is out at the top again
  assert.deepEqual(s.rungsMissing(), [], 'every rung stays')
  expect(ck, sim.cell().y >= 65, () => 'the bot climbed back out: ' + sim.cell())
  assert.deepEqual(wetDigs(s), [])
  // rule 4: no item piles. Every block dug for the room drops cobblestone; it is all picked up, none left in the room's corners. The one
  // exception a player has too: the drop of the block over a cave hole falls into it before the hole is in view, and the floor patch
  // closes over it (one block, below the floor)
  const lyingIn = hands.lying().filter(l => inStRoom(l.at) || inStCorridor(l.at)), below = hands.lying().filter(l => !inStRoom(l.at) && !inStCorridor(l.at))
  expect(ck, lyingIn.length === 0, () => 'no drop left lying in the room (rule 4): ' + lyingIn.length + ' ' + JSON.stringify(lyingIn.slice(0, 6)))
  expect(ck, below.length <= 1 && below.every(l => l.at[1] < ST_ROOM.y0 && cellKey(l.at) === '-8,53,0'), () => 'only the drop that fell into the floor hole before it was in view: ' + JSON.stringify(below))
  // back in, store and read back
  if (chestsAt.length) {
    const go = await s.drive(() => s.G.storageGo(), 20000)
    expect(ck, go.value === true, () => 'G.storageGo walks back into the room: ' + JSON.stringify({ go: go.value, error: go.error && go.error.message, at: sim.cell().toArray(), logs: s.logs.slice(-8) }))
    const first = room().chests[0]
    const stored = await s.drive(() => s.S.store(first, [{ name: 'raw_iron' }, { name: 'coal' }]), 4000)
    const fetched = await s.drive(() => s.S.fetch(first, [{ name: 'coal', count: 5 }], { allowed: true }), 4000)
    ck.diagnostic(`S1 store ${JSON.stringify({ stored: stored.value, fetched: fetched.value, contents: chests.contentsOf(first), at: sim.cell().toArray(), refusals: chests.refusals, lid: chests.lidBlocked })}`)
    expect(ck, stored.value === 32 && fetched.value === 5, () => 'stored 32 and read 5 back: ' + JSON.stringify({ stored: stored.value, fetched: fetched.value, refusals: chests.refusals, lid: chests.lidBlocked }))
    expect(ck, chests.contentsOf(first).raw_iron === 12 && chests.contentsOf(first).coal === 15, () => 'the chest holds what was stored: ' + JSON.stringify(chests.contentsOf(first)))
    expect(ck, chests.refusals.length === 0 && chests.lidBlocked.length === 0, () => 'every open in reach and in view: ' + JSON.stringify({ refusals: chests.refusals, lid: chests.lidBlocked }))
  }
  const fair = playedFairly(sim, walks, steps, { context: ck, digOk: d => inStRoom(d.at) || inStCorridor(d.at), placeOk: p => /^(torch|wall_torch|cobblestone|chest)$/.test(p.name) })
  ck.diagnostic(`S1 metrics ${JSON.stringify({ runTicks: s.run.ticks, ...fair, opens: chests.opens.length, pickups: hands.pickups.length, lying: hands.lying().length, torches: lights.torches().length })}`)
}

test('S1: the storage room is dug off the laddered shaft (corridor and 5x7x3 room, every dig in reach and in view), the cave pocket, floor hole and roof pocket are sealed from faces in view, torches light it, two double chests stand along its walls, and the bot comes back in, stores its iron and coal and reads them back', async context => {
  await checkS1(context, await runS1(context))
})

// ---------------------------------------------------------------- S2: lava beside the corridor or in the room ----------------------------------------------------------------
// A: lava at -2 56 -1, diagonal to the corridor's second cell. storage.run() must stop before opening anything next to it (P.liquid: the
// next try turns the room), dig nothing within a block of the lava, and climb back out of the shaft (never left stuck on the rung or in the
// corridor). B: lava found mid-room (at -5 56 3, against the south wall of the room's third slice): the room stops too short to keep; the
// bot walks back out of the corridor into the column and climbs out.
const S2_LAVA_A = [-2, 56, -1], S2_LAVA_B = [-5, 56, 3]
async function runS2(context, lava, { lib = null, mining = null } = {}) {
  const s = await storageWorld(context, { lib, mining, prefix: 'ap-storage-s2-', extra: sim => sim.set(...lava, 'lava', { level: 0 }) })
  s.lava = lava
  s.run = await s.drive(() => s.step.run(), 40000)
  await s.sim.run(null, 40)
  return s
}
async function checkS2(ck, s, label, { digOk }) {
  const { sim, walks, steps, notes, run, lava } = s
  ck.diagnostic(`S2 ${label} ${JSON.stringify({ value: run.value, error: run.error && run.error.stack, ticks: run.ticks, at: sim.cell().toArray(), notes, st: s.st, dug: sim.dug.map(d => d.name + '@' + d.at + (d.onGround ? '' : ' airborne')), refused: sim.refused, logs: s.logs.filter(l => /LADDER/.test(l)).slice(-6) })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.equal(run.value, false)
  assert.equal(sim.blockName(...lava), 'lava')
  assert.deepEqual(wetDigs(s), [], 'nothing next to the lava is opened')
  for (const d of sim.dug) assert.ok(Math.max(...d.at.map((n, i) => Math.abs(n - lava[i]))) > 1, 'nothing dug within a block of the lava: ' + d.at)
  assert.equal(s.st.storageTurn && s.st.storageTurn[ST_SHAFT.id], 1, 'the next try turns the room: ' + JSON.stringify(s.st))
  assert.ok(s.st.storageRestUntil > Date.now(), 'and waits')
  assert.ok(notes.some(n => /liquid on this side/.test(n)), notes.join(' | '))
  assert.deepEqual(s.rungsMissing(), [])
  expect(ck, sim.cell().y >= 65 && s.bot.entity.onGround, () => label + ': the bot climbed back out: ' + sim.cell())
  const fair = playedFairly(sim, walks, steps, { context: ck, digOk, placeOk: () => false })
  ck.diagnostic(`S2 ${label} metrics ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
}
const checkS2A = (ck, s) => checkS2(ck, s, 'A', { digOk: d => inStCorridor(d.at) })
const checkS2B = (ck, s) => checkS2(ck, s, 'B', { digOk: d => inStCorridor(d.at) || inStRoom(d.at) })

test('S2: lava beside the corridor (A) or found mid-room (B) stops the storage room before anything next to it is opened: the step turns the next try, rests, and the bot climbs back out', async context => {
  await checkS2A(context, await runS2(context, S2_LAVA_A))
  await checkS2B(context, await runS2(context, S2_LAVA_B))
})

// ================================================================ mutation check: every fix, reverted alone, fails a scenario ================================================================
// Each row reverts ONE fix in the production source (compiled from the changed text; the require cache is restored) and runs the scenario
// that covers it: at least one of its checks must fail, and among the failures must be the one the fix is for (`expected`).
const SCENARIOS = {
  M1: [runM1, checkM1], M2: [runM2, checkM2], M3A: [runM3A, checkM3A], M3B: [runM3B, checkM3B], S1: [runS1, checkS1],
  S2A: [(c, o) => runS2(c, S2_LAVA_A, o), checkS2A], S2B: [(c, o) => runS2(c, S2_LAVA_B, o), checkS2B]
}
const MUTANTS = [
  // mining.js
  { id: 'F1 M.torch: a wall torch in the head cell when no floor beside is open', file: 'mining', scenario: 'M1', expected: /a torch lights the staircase/,
    changes: [['    if (hb && S.isAir(hb)) {', '    if (false) {']] },
  { id: 'F2 M.torch: never on the wall ahead (the next stair digs it out)', file: 'mining', scenario: 'M1', expected: /a torch lights the staircase|no torch or rung falls off/,
    changes: [['        if (ahead && dx === ahead[0] && dz === ahead[1]) continue', '']] },
  { id: 'F3 descend: landed means on the ground', file: 'mining', scenario: 'M1', expected: /no airborne dig/,
    changes: [['&& Math.floor(q.y) === n.y && bot.entity.onGround) {', '&& Math.floor(q.y) === n.y) {']] },
  { id: 'F4 tunnel: an ore only where its drop can be picked up', file: 'mining', scenario: 'M1', expected: /every ore mined is picked up|no drop left lying/,
    changes: [[' && dropReachable(b.position))', ')']] },
  { id: 'F5 M.fill: only a face in reach and in view', file: 'mining', scenario: 'M2', expected: /nothing refused|the pit is patched/,
    changes: [['      if (!faceInView(ref, face)) continue\n', '']] },
  { id: 'F6 M.fill: the block above is a reference too', file: 'mining', scenario: 'M2', expected: /roof openings over the east leg/,
    changes: [['[0, 0, -1], [0, 1, 0]]) {', '[0, 0, -1]]) {']] },
  { id: 'F7 M.seal: centred in its cell first', file: 'mining', scenario: 'M2', expected: /M.seal closed every side|nothing refused/,
    changes: [['    await centreIn(S.flo(bot.entity.position))\n', '']] },
  { id: 'F8 descend: never a step into a block a rung hangs on', file: 'mining', scenario: 'M3A', expected: /A: no rung falls off|A: no backing block dug/,
    changes: [['        if ([c1, c0, n].some(guarded)) { why.push(\'ladder support\'); continue }\n', '']] },
  { id: 'F9 tunnel: a repaired rung\'s backing guarded on every tunnel', file: 'mining', scenario: 'M3B', expected: /B: no rung falls off|B: the repaired rung/,
    changes: [['    const protectedWall = guarded', '    const protectedWall = p => supportsLadder(p) || (onPickup && backsRung(p))']] },
  // storage.js
  { id: 'G1 digRoom: ride the ladder to the room\'s level and hold on', file: 'storage', scenario: 'S1', expected: /no airborne dig but the corridor/,
    changes: [['    if (LD().inColumn(sh)) await LD().rideTo(sh, P.y).catch(e => { if (S.isAbort?.(e)) throw e })\n', '']] },
  { id: 'G2 digRoom: the first corridor cell dug from the rung, sneaking, then a step in', file: 'storage', scenario: 'S1', expected: /no airborne dig but the corridor|no dig outside/,
    changes: [['    if (LD().inColumn(sh)) {\n      const c = P.corridor[0]', '    if (false) {\n      const c = P.corridor[0]']] },
  { id: 'G3 digRoom: a hole under the next cell is filled before the bot steps on it', file: 'storage', scenario: 'S1', expected: /the room is dug out whole|no dig outside|every opening in the shell/,
    changes: [['  const floored = async (c) => { const g', '  const floored = async (c) => { return true; const g']] },
  { id: 'G4 digRoom: each slice opened from inside it (middle line first, then a step in)', file: 'storage', scenario: 'S1', expected: /no dig outside/,
    changes: [['      if (!(await walk(mid))) { note(', '      if (false) { note(']] },
  { id: 'G5 digRoom: the floor patched right after the middle cell\'s feet block', file: 'storage', scenario: 'S1', expected: /only the drop that fell into the floor hole|no drop left lying/,
    changes: [['if (h === 0 && !(await floored(mid)))', 'if (h === H - 1 && !(await floored(mid)))']] },
  { id: 'G6 digRoom: the slice\'s drops picked up', file: 'storage', scenario: 'S1', expected: /no drop left lying in the room/,
    changes: [['      await S.pickup(4, 4000)\n      await walk(mid, 6000)', '      await walk(mid, 6000)']] },
  { id: 'G7 seal: from a floor cell with the face in reach and view', file: 'storage', scenario: 'S1', expected: /every opening in the shell is sealed|nothing refused/,
    changes: [['      for (const c of standsFor(P, q).slice(0, 3)) {', '      for (const c of [].slice(0, 3)) {']] },
  { id: 'G8 addDouble: each chest set down square in front of its spot', file: 'storage', scenario: 'S1', expected: /two double chests/,
    changes: [['if (!bot.entity.position.floored().equals(front) && !(await walk(front, 8000)', 'if (false && !(await walk(front, 8000)']] }
]
for (const m of MUTANTS) {
  test(`mutant ${m.id}: reverted alone, ${m.scenario} fails`, async context => {
    const lib = m.file === 'mining' ? miningWith(m.changes) : storageWith(m.changes)
    const [run, check] = SCENARIOS[m.scenario]
    const failures = await failuresOf(() => run(context, m.file === 'mining' ? { mining: lib } : { lib }), check)
    context.diagnostic(`MUTANT ${m.id} | ${m.scenario} | ${failures.length} failing | ${(failures.find(f => m.expected.test(f)) || failures[0] || 'none').slice(0, 240)}`)
    assert.ok(failures.length > 0, m.id + ': no check failed with the fix reverted')
    assert.ok(failures.some(f => m.expected.test(f)), m.id + ': the failure is the one this fix is for: ' + JSON.stringify(failures))
  })
}
