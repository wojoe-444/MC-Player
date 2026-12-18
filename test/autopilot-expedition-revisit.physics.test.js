'use strict'
// brain/autopilot/expedition.js (the iron shipment route: walkHome, returnHome, exit, pickup and deliver's plank fuel and smelt at home) and
// brain/autopilot/iron-revisit.js (the side trip from a laddered shaft back to a remembered iron vein: ride the ladder up to an old level, step
// off, walk the old corridor, cut a short branch, take the visible iron, walk back, step on and go home) on REAL mineflayer-pathfinder +
// prismarine-physics (tools/ladderlab/world over test/nav.helpers): offline, virtual time, no server.
// Both run on the REAL autopilot body skills (brain/autopilot/skills.js: S.goto, S.digBlock, S.craft's nearbyOnce path over the real
// plank-variant recipes, S.smelt, S.ensureFurnace), the real Navigator at its PRODUCTION default `escalate: true`, the real brain/los.js, the
// real brain/autopilot/ladder.js (rideTo, up, inColumn) over a shaft registry in a temp directory and the real mining module (M.torch), wired
// as brain/autopilot/plan.js wires them (route = expedition.route(G, S, LD, home); iron-revisit.run({ S, G, LD, M, shaft, route, trip, ready,
// badHeading, injured, retreat }) with plan.js's own ready / badHeading / retreat).
//
// Model rules (what the lab enforces; a breach is refused and recorded in sim.refused):
//   - dig: the eye (feet + 1.62) within 4.5 of the block (eye to the nearest point of its cube) and a clear ray from the eye to its centre or
//     one of its six face points that first hits this block: never through an unbroken block. Dig time is prismarine-block's vanilla digTime
//     for the item in hand, 5x slower while airborne. Drops are ITEM ENTITIES (vanilla popResource): spawned in the block scattered up to
//     0.25 each way, they fall onto the first solid block and are picked up only after 10 ticks when the player's box grown by 1 sideways and
//     0.5 up/down touches them, and only while the bag has room for them. A dig with water or lava on one of its six sides is recorded `wet`.
//   - place: the clicked block solid, the target cell empty, the face within 4.5 of the eye, turned to the eye and in view; a torch on a top
//     or side face; never a block into the player's box.
//   - crafting table: bot.craft(recipe, n, table) is refused unless the table block is still there, its centre within 4.5 of the eye and in
//     view; the recipe must be one the 1.21.6 server accepts (a minecraft-data recipe for that item, or planks from a member of the wood's log
//     tag: log, wood, stripped log, stripped wood) and the bag must hold its ingredients. The result goes into the bag.
//   - furnace: an open is refused beyond 4.5 (eye to the centre) or without a clear ray to it; the window then smelts one item per 200 ticks
//     while fuel burns (coal 1600 ticks, planks/logs/wood 300), every click re-checks reach.
//   - fairness: every physics tick on the ground moves under 0.35 blocks, an airborne one under 0.52; no climb of more than a jump per tick
//     (playedFairly: no teleport, no flight).
// NOT modelled (unproven on a live server): mobs, hunger, fall damage, liquid FLOW (liquids stay source blocks), gravel and sand falling,
// server-side inventory desync (S.resyncInventory is a no-op here), real window/packet latency, chunk loading, item merging and despawn, tool
// wear, sky light. Walter's protections (zone.json no-dig circles, established-block memory) are not loaded: the lab's own dig whitelist per
// scenario is the referee for "dug only what it was allowed to".
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const Module = require('node:module')
const { rig, Vec3, mcData } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSafehand = require('../brain/safehand')
const losLib = require('../brain/los')
const { goals } = require('mineflayer-pathfinder')
const { altIngredients } = require('../brain/autopilot/plankvariants')

const REACH = 4.5
const key = (p) => `${p.x},${p.y},${p.z}`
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
// the two modules under test, optionally with one fix reverted
function modules({ revisit = null, expedition = null } = {}) {
  return {
    revisit: revisit ? loadMutated('../brain/autopilot/iron-revisit', { '../brain/autopilot/iron-revisit.js': revisit }) : require('../brain/autopilot/iron-revisit'),
    expedition: expedition ? loadMutated('../brain/autopilot/expedition', { '../brain/autopilot/expedition.js': expedition }) : require('../brain/autopilot/expedition')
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
  try { await check(ck, await run()) } catch (e) { ck.soft.push('threw: ' + String(e && e.message).split('\n')[0].slice(0, 300)) }
  return ck.soft
}

// every dig and place allowed by `digOk` / `placeOk`, nothing refused; every tick a physics step (no teleport, no flight)
function playedFairly(ck, s, { digOk = () => true, placeOk = () => true } = {}) {
  const { sim, walks, steps } = s
  expect(ck, sim.refused.length === 0, () => 'nothing refused (reach, line of sight, a face turned away, a table or furnace out of reach or behind a wall): ' + JSON.stringify(sim.refused))
  expect(ck, sim.dug.filter(dig => !digOk(dig)).length === 0, () => 'no unauthorised dig: ' + JSON.stringify(sim.dug.filter(dig => !digOk(dig)).map(d => d.name + '@' + d.at)))
  expect(ck, sim.placed.filter(place => !placeOk(place)).length === 0, () => 'no unauthorised placement: ' + JSON.stringify(sim.placed.filter(place => !placeOk(place)).map(p => p.name + '@' + p.at)))
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  const biggest = Math.max(0, ...physics.map(step => step.distance))
  assert.ok(physics.every(step => step.distance < (step.airborne ? 0.52 : 0.35)), 'no teleport: ' + JSON.stringify(physics.filter(step => step.distance >= (step.airborne ? 0.52 : 0.35))))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  assert.ok(steps.every(step => step.dy < 0.65), 'no flight: never more than a jump up in one tick')
  return { ticks: steps.length, walked: +walkedOf(steps).toFixed(1), maxPhysicsStep: +biggest.toFixed(3), walks: walks.length, escalated: walks.filter(w => w.escalate !== false).length, digs: sim.dug.length, places: sim.placed.length, refused: sim.refused.length, airborneDigs: sim.dug.filter(d => !d.onGround).length }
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

const FACE_POINTS = [[0, 0, 0], [0.45, 0, 0], [-0.45, 0, 0], [0, 0.45, 0], [0, -0.45, 0], [0, 0, 0.45], [0, 0, -0.45]]
const DROPS = { stone: 'cobblestone', cobblestone: 'cobblestone', dirt: 'dirt', grass_block: 'dirt', granite: 'granite', andesite: 'andesite', diorite: 'diorite', deepslate: 'cobbled_deepslate', coal_ore: 'coal', iron_ore: 'raw_iron', deepslate_iron_ore: 'raw_iron', torch: 'torch', wall_torch: 'torch', ladder: 'ladder', glass: null, oak_planks: 'oak_planks', stone_bricks: 'stone_bricks' }
const LIQUID = /^(water|lava)$/
const INTERACTABLE = /(^|_)(chest|furnace|crafting_table|barrel|door|trapdoor|fence_gate|smoker|anvil|bed|lever|button)$/
const SIX = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
const FACING = { '1,0': 'east', '-1,0': 'west', '0,1': 'south', '0,-1': 'north' }
const fullCube = (b) => !!b && b.shapes && b.shapes.length === 1 && b.shapes[0].join() === '0,0,0,1,1,1'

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
      const hangs = (/^(ladder|wall_torch)$/.test(qb.name) && d && dy === 0 && q[0] - d[0] === at[0] && q[2] - d[1] === at[2]) || (qb.name === 'torch' && dy === 1)
      if (!hangs) continue
      sim.clear(...q)
      sim.popped.push({ tick: sim.ticks, name: qb.name, at: q, by: at })
      spawn(DROPS[qb.name], 1, v(q[0] + 0.5, q[1] + 0.25, q[2] + 0.5))
    }
    sim.dug.push({ tick: sim.ticks, name, at, held: hand ? hand.name : null, onGround, ticks, wet: wet.length ? wet : null, from: bot.entity.position.floored().toArray() })
    const harvest = block.harvestTools ? !!(hand && block.harvestTools[hand.type]) : true
    if (DROPS[name] && harvest) spawn(DROPS[name], 1, block.position.offset(0.25 + random() * 0.5, 0.25, 0.25 + random() * 0.5))
    bot.emit('blockUpdate', block, bot.blockAt(block.position))
  }
  const inPlayer = (c) => { const p = bot.entity.position; return p.x - 0.3 < c.x + 1 && p.x + 0.3 > c.x && p.y < c.y + 1 && p.y + 1.8 > c.y && p.z - 0.3 < c.z + 1 && p.z + 0.3 > c.z }
  const faceSeen = (ref, face) => {
    const from = eye(), c = ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5)
    const toward = (from.x - c.x) * face.x + (from.y - c.y) * face.y + (from.z - c.z) * face.z
    if (toward <= 0) return false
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
    } else if (inPlayer(t)) refuse('player-in-the-way', at)
    sim.set(...at, name, props)
    held.count--
    sim.placed.push({ tick: sim.ticks, name, at, ref: ref.position.toArray(), face: face.toArray(), from: bot.entity.position.toArray().map(n => +n.toFixed(2)) })
    bot.emit('blockUpdate', cur, bot.blockAt(t))
  }
  bot._placeBlockWithOptions = (ref, face) => bot.placeBlock(ref, face)
  return { eye, hitDistance, seen, spawn, spawned, pickups, lying, inPlayer, refuse }
}

// ---------------------------------------------------------------- the crafting table and the furnace: reach, sight, the server's recipe check ----------------------------------------------------------------

function installStations(sim, bot, hands) {
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const centreDistance = (p) => eye().distanceTo(p.offset(0.5, 0.5, 0.5))
  const inView = (p) => [[0, 0, 0], [0.4, 0, 0], [-0.4, 0, 0], [0, 0.4, 0], [0, -0.4, 0], [0, 0, 0.4], [0, 0, -0.4]].some(([dx, dy, dz]) => {
    const from = eye(), point = p.offset(0.5 + dx, 0.5 + dy, 0.5 + dz), offset = point.minus(from), length = offset.norm()
    const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.01)
    return !!hit && key(hit.position) === key(p)
  })
  const refuse = (why, at) => { sim.refused.push({ tick: sim.ticks, why, at, from: bot.entity.position.toArray().map(n => +n.toFixed(2)) }); throw new Error('refused: ' + why) }
  // mineflayer's recipe lookups (lib/plugins/craft.js) over the lab's bag: recipesAll / recipesFor read the same minecraft-data recipes
  require('mineflayer/lib/plugins/craft')(bot)
  bot.inventory.count = (id) => bot.inventory.items().filter(i => i.type === id).reduce((n, i) => n + i.count, 0)
  const Recipe = require('prismarine-recipe')(mcData).Recipe
  const deltaKey = (delta) => delta.map(d => `${d.id}:${d.count}`).sort().join(',')
  // what the server takes: a minecraft-data recipe for that result, or planks from any member of that wood's log tag
  const serverAccepts = (recipe) => {
    const result = recipe.result && recipe.result.id
    if (Recipe.find(result, null).some(r => deltaKey(r.delta) === deltaKey(recipe.delta))) return true
    const item = mcData.items[result]
    if (!item || !/_planks$/.test(item.name) || recipe.result.count !== 4) return false
    const tag = [item.name.replace(/_planks$/, '_log'), ...altIngredients(item.name)]
    const used = recipe.delta.filter(d => d.count < 0)
    return used.length === 1 && used[0].count === -1 && tag.includes(mcData.items[used[0].id].name)
  }
  const crafts = []
  bot.craft = async (recipe, times = 1, table = null) => {
    const what = mcData.items[recipe.result.id].name
    if (recipe.requiresTable && !table) refuse('craft-needs-a-table:' + what)
    if (table) {
      const here = bot.blockAt(table.position)
      if (!here || here.name !== 'crafting_table') refuse('craft-table-gone', table.position.toArray())
      if (centreDistance(table.position) > REACH) refuse('craft-table-out-of-reach', { at: table.position.toArray(), d: +centreDistance(table.position).toFixed(2) })
      if (!inView(table.position)) refuse('craft-table-not-in-view', table.position.toArray())
    }
    if (!serverAccepts(recipe)) refuse('craft-recipe-the-server-rejects:' + what + ' ' + deltaKey(recipe.delta))
    for (let n = 0; n < times; n++) {
      await new Promise(resolve => bot.once('physicsTick', resolve))
      for (const d of recipe.delta) if (d.count < 0 && bot.inventory.count(d.id) < -d.count) refuse('craft-missing-ingredient:' + mcData.items[d.id].name)
      for (const d of recipe.delta) {
        const name = mcData.items[d.id].name
        if (d.count > 0) sim.give(name, d.count)
        else { const it = bot.inventory.items().find(i => i.type === d.id); it.count += d.count }
      }
    }
    crafts.push({ tick: sim.ticks, what, times, at: table && table.position.toArray(), from: bot.entity.position.toArray().map(n => +n.toFixed(2)) })
  }
  // a furnace: one item per 200 ticks while fuel burns; a refused open throws (the server never opens it)
  const BURN = (name) => name === 'coal' || name === 'charcoal' ? 1600 : /_planks$|_log$|_wood$|_stem$|_hyphae$/.test(name) ? 300 : 0
  const SMELTS = { raw_iron: 'iron_ingot' }
  const furnaces = new Map(), opens = []
  bot.openFurnace = async (block) => {
    const p = block.position
    if (sim.blockName(p.x, p.y, p.z) !== 'furnace') throw new Error('no furnace at ' + key(p))
    if (centreDistance(p) > REACH) refuse('furnace-out-of-reach', { at: p.toArray(), d: +centreDistance(p).toFixed(2) })
    if (!inView(p)) refuse('furnace-not-in-view', p.toArray())
    await new Promise(resolve => bot.once('physicsTick', resolve))
    opens.push({ tick: sim.ticks, at: p.toArray(), d: +centreDistance(p).toFixed(2) })
    const f = furnaces.get(key(p)) || { input: null, fuel: null, output: null, burn: 0, progress: 0 }
    furnaces.set(key(p), f)
    const reachCheck = () => { if (centreDistance(p) > REACH) refuse('furnace-click-out-of-reach', p.toArray()) }
    const tick = () => {
      if (!f.input || !SMELTS[f.input.name]) return
      if (f.burn <= 0) { if (!f.fuel || !BURN(f.fuel.name)) return; f.burn += BURN(f.fuel.name); if (--f.fuel.count === 0) f.fuel = null }
      f.burn--
      if (++f.progress >= 200) {
        f.progress = 0
        f.output = f.output ? { ...f.output, count: f.output.count + 1 } : { name: SMELTS[f.input.name], count: 1, type: mcData.itemsByName[SMELTS[f.input.name]].id }
        if (--f.input.count === 0) f.input = null
      }
    }
    bot.on('physicsTick', tick)
    const take = (slot) => async () => { await new Promise(resolve => bot.once('physicsTick', resolve)); reachCheck(); if (f[slot]) { sim.give(f[slot].name, f[slot].count); f[slot] = null } }
    const put = (slot) => async (type, metadata, count) => {
      await new Promise(resolve => bot.once('physicsTick', resolve)); reachCheck()
      const name = mcData.items[type].name, it = bot.inventory.items().find(i => i.type === type)
      if (!it || it.count < count) throw new Error('not enough ' + name)
      it.count -= count
      f[slot] = f[slot] ? { ...f[slot], count: f[slot].count + count } : { name, count, type }
    }
    return {
      fuelItem: () => f.fuel, inputItem: () => f.input, outputItem: () => f.output,
      putFuel: put('fuel'), putInput: put('input'), takeOutput: take('output'), takeInput: take('input'), takeFuel: take('fuel'),
      close() { bot.off('physicsTick', tick) }
    }
  }
  return { crafts, opens, furnaces }
}

// ---------------------------------------------------------------- one bot in a lab world ----------------------------------------------------------------

// the navigator at its production default (escalate: true), the lab's hands and stations, the real autopilot skills, mining and ladder
// modules over a shaft registry in a temp directory
async function world(context, { pos, bounds, inv, build, prefix, cap = 36, shafts = [] }) {
  const dir = tmpDir(context, prefix)
  fs.writeFileSync(path.join(dir, 'registry.json'), JSON.stringify({ worlds: { 'spawn 0,0': { shafts, rooms: [] } } }))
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
  bot.closeWindow = () => {}
  bot.unequip = async () => { bot.heldItem = null; bot.emit('heldItemChanged', null) }
  sim.popped = []
  const hands = installHands(sim, bot, bag)
  const stations = installStations(sim, bot, hands)
  const walks = [], logs = []
  const navGoto = nav.goto.bind(nav)
  nav.goto = async (goal, opts = {}) => {
    const startTick = sim.ticks, from = sim.cell().toArray(), res = await navGoto(goal, opts)
    walks.push({ label: opts.label, ok: res.ok, err: res.err, escalate: opts.escalate, ticks: sim.ticks - startTick, from, at: sim.cell().toArray(), kind: goal && goal.constructor && goal.constructor.name, goal: goal && goal.pos ? goal.pos.toArray() : goal && goal.x != null ? [goal.x, goal.y, goal.z] : null })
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
  for (const rel of ['../brain/autopilot/ladder']) delete require.cache[require.resolve(rel)]
  const S = require('../brain/autopilot/skills')({ bot, api, log })
  bot._lastResyncAt = Infinity
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
  S.resyncInventory = async () => {}            // no server-side inventory desync in the lab (NOT modelled)
  // plan.js's established-block test, reduced to the lab's record of Walter's own blocks (sim.walter: what he built in this scenario)
  sim.walter = new Set()
  S.isEstablished = (b) => !!b && !!b.position && sim.walter.has(key(b.position))
  S.placedLog = null
  const M = require('../brain/autopilot/mining')(S, api, log)
  const LD = M.LD = require('../brain/autopilot/ladder')(bot, S, goals, S.v, log)
  const steps = stepLog(sim, bot)
  async function drive(fn, maxTicks = 20000) {
    let done = false, value, error
    const startTick = sim.ticks
    Promise.resolve().then(fn).then(x => { value = x }, e => { error = e }).finally(() => { done = true })
    await sim.run(() => done, maxTicks)
    assert.ok(done, 'the call did not finish within ' + maxTicks + ' ticks: ' + JSON.stringify({ logs: logs.slice(-20), walks: walks.slice(-6), at: bot.entity.position, refused: sim.refused.slice(-5) }, null, 1))
    return { value, error, ticks: sim.ticks - startTick }
  }
  return { ...lab, dir, api, S, M, LD, walks, logs, steps, hands, stations, bag, drive }
}

// plan.js's iron step around the route (brain/autopilot/plan.js 'iron'): the shipment, the mission, ready / badHeading / injured / retreat
function ironStep(s, { modules: mods, home, trip: tripInit = {}, state = {}, shaft = null }) {
  const { S, bot, LD } = s
  const marks = [], notes = [], counts = {}
  const trip = { stage: 'extract', at: Date.now(), baseline: S.count('raw_iron'), cargo: 0, delivered: 0, ...tripInit }
  const G = {
    state: { spawners: [], ...state }, fails: {}, stepWhy: null, saves: 0,
    note: (m) => notes.push(m), save: () => { G.saves++ }, survivalDue: () => false, dayCount: (k, n) => { counts[k] = (counts[k] || 0) + n },
    mission: { shipment: () => trip, recordShipment: (t, stage, why) => { t.stage = stage; marks.push([stage, why]) }, status: () => ({ active: { id: 'iron-root' } }) }
  }
  const route = mods.expedition.route(G, S, LD, () => home)
  const st = G.state
  const D = [[1, 0], [0, 1], [-1, 0], [0, -1]]
  const badHeading = (d, here = S.flo(bot.entity.position), lateral = false) => {
    const wall = st.mine?.ladder && st.mine.wall
    return (!lateral && wall && D[d][0] === wall[0] && D[d][1] === wall[1]) ||
      (st.avoidMines || []).some(q => Math.hypot(here.x + D[d][0] * 40 - q[0], here.z + D[d][1] * 40 - q[2]) < (q[3] || 48))
  }
  const spareTools = () => S.count(/^(stone|iron|diamond)_pickaxe$/) >= 2
  const ready = () => S.stepDeadline - Date.now() >= 180000 && S.toolTier('pickaxe') >= 2 && spareTools() && S.freeSlots() > 6 &&
    S.count('torch') >= 12 && bot.food > 8 && bot.health >= 14 && !S.hostilesNear(8).length
  const { cannotHeal } = require('../brain/autopilot/skills')
  const injured = () => cannotHeal(S)
  const ladderShaft = () => shaft
  const retreat = async () => {
    S.check()
    route.pickup(trip)
    if (trip.cargo) return route.exit(trip, ladderShaft())
    if (!await route.returnHome(ladderShaft())) return false
    route.mark(trip, 'prepare', 'back for food')
    G.stepWhy = 'injured without usable food'
    return 'retreated'
  }
  return { G, trip, route, marks, notes, counts, ready, badHeading, injured, retreat }
}

const lyingOf = (s, name) => s.hands.lying().filter(l => !name || l.name === name).reduce((a, l) => a + l.count, 0)
const dropsOf = (s, name) => s.hands.spawned.filter(x => x.name === name).reduce((a, x) => a + x.count, 0)
const wetDigs = (s) => s.sim.dug.filter(d => d.wet)
const plainWalks = (s) => s.walks.filter(w => w.escalate !== false)

// ================================================================ the shaft world ================================================================
// Solid stone x -8..18, y 44..63, z -8..16; the surface is the stone's top (feet at y 64). A registered laddered shaft (OzoGo444's, as
// ladder.js records it) at x 0 z 0: every rung from the bottom (y 50, stone floor at 49) to y 63 faces west on the east wall (x 1). An old
// branch corridor from an earlier trip runs south off the column at level y 56: cells (0, 56..57, 1..6) are open. Home is at 6 64 3.
// The bot remembers (st.ironViews, as plan.js records a finished branch) that the corridor ended in a stop with one raw iron picked up at
// -1 56 3 and saw the rock face 1 56 5 on its east side: iron-revisit.choose proposes the turn east at n = 5.
const BOUNDS = { x0: -12, x1: 22, y0: 40, y1: 80, z0: -12, z1: 20 }
const SHAFT = { expedition: true, id: 'east', entry: [0, 64, 0], bottom: [0, 50, 0], wall: [1, 0] }
const REGISTRY_SHAFT = { id: 'east', by: 'OzoGo444', entry: [0, 64, 0], bottom: [0, 50, 0], wall: [1, 0], at: 1, levels: [] }
const HOME = v(6, 64, 3), LEVEL = 56
const KIT = { stone_pickaxe: 2, torch: 16, bread: 16 }
function buildShaft(sim, extra = () => {}) {
  sim.fill(-8, 44, -8, 18, 63, 16, 'stone')
  for (let y = 50; y <= 63; y++) sim.set(0, y, 0, 'ladder', { facing: 'west', waterlogged: false })
  for (let z = 1; z <= 6; z++) { sim.clear(0, LEVEL, z); sim.clear(0, LEVEL + 1, z) }
  extra(sim)
}
const history = () => [{ level: JSON.stringify(['east', 0, LEVEL, 0]), dir: 1, y: LEVEL, len: 6, at: Date.now() - 60000, reason: 'stop', pickup: 1, ores: ['-1,56,3'], views: ['1,56,5'] }]
// the branch the revisit may cut (east from the fork, feet and head) and the side, roof and face blocks of each of its cells
const inBranch = (at) => at[0] >= 1 && at[0] <= 13 && at[2] >= 4 && at[2] <= 6 && at[1] >= LEVEL && at[1] <= LEVEL + 2
async function revisitWorld(context, { extra, inv = KIT, mods = modules(), prefix = 'exp-revisit-', cap = 36 } = {}) {
  const s = await world(context, { prefix, pos: [0.5, 50, 0.5], bounds: BOUNDS, inv, cap, build: sim => buildShaft(sim, extra), shafts: [REGISTRY_SHAFT] })
  s.mods = mods
  s.step = ironStep(s, { modules: mods, home: HOME, shaft: SHAFT, state: { ironViews: history(), mine: { ladder: true, wall: [1, 0], shaft: 'east', entry: SHAFT.entry, bottom: SHAFT.bottom } } })
  s.S.stepDeadline = Date.now() + 600000
  s.revisit = (o = {}) => { const { G, route, trip, ready, badHeading, injured, retreat } = s.step; return mods.revisit.run({ S: s.S, G, LD: s.LD, M: s.M, shaft: SHAFT, route, trip, ready, badHeading, injured, retreat, ...o }) }
  return s
}
const summary = (s, r) => JSON.stringify({ value: r && r.value, error: r && r.error && String(r.error.stack).split('\n').slice(0, 4).join(' | '), ticks: r && r.ticks, at: s.sim.cell().toArray(), attempt: s.step.G.state.ironRevisits?.at(-1), why: s.step.G.stepWhy, trip: s.step.trip, marks: s.step.marks, bag: s.sim.inv(), lying: s.hands.lying(), dug: s.sim.dug.map(d => d.name + '@' + d.at + (d.wet ? ' WET' : '')), placed: s.sim.placed.map(p => p.name + '@' + p.at), refused: s.sim.refused, walks: s.walks.map(w => `${w.kind}${JSON.stringify(w.goal)} ${w.ok ? 'ok' : w.err} esc=${w.escalate} ${w.from}->${w.at}`), logs: s.logs.slice(-15) })

// ================================================================ R1: the happy revisit ================================================================
const R1_ORE = [3, LEVEL, 6]
async function runR1(context, opts = {}) {
  const s = await revisitWorld(context, { extra: sim => sim.set(...R1_ORE, 'iron_ore'), ...opts })
  s.r = await s.drive(() => s.revisit(), 40000)
  await s.sim.run(null, 40)
  return s
}
async function checkR1(ck, s) {
  const { sim, step, r } = s
  ck.diagnostic('R1 ' + summary(s, r))
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  const a = step.G.state.ironRevisits[0]
  expect(ck, r.value === true && a.stage === 'home', () => 'the revisit finishes at home: ' + JSON.stringify({ value: r.value, stage: a.stage, reason: a.reason, why: step.G.stepWhy }))
  expect(ck, sim.blockName(...R1_ORE) === 'air', 'the visible iron ore in the branch wall is mined')
  expect(ck, sim.count('raw_iron') === dropsOf(s, 'raw_iron') && sim.count('raw_iron') >= 1, () => 'every raw iron mined is picked up: ' + JSON.stringify({ bag: sim.count('raw_iron'), drops: dropsOf(s, 'raw_iron'), lying: s.hands.lying() }))
  expect(ck, step.trip.cargo >= 1 && step.trip.stage === 'deliver', () => 'the cargo is home for delivery: ' + JSON.stringify(step.trip))
  expect(ck, lyingOf(s) === 0, () => 'no drop left lying (rule 4): ' + JSON.stringify(s.hands.lying()))
  assert.deepEqual(wetDigs(s), [])
  expect(ck, plainWalks(s).length === 0, () => 'every walk is plain: ' + JSON.stringify(plainWalks(s)))
  expect(ck, step.route.atHome(), () => 'home: ' + sim.cell())
  const fair = playedFairly(ck, s, { digOk: d => inBranch(d.at), placeOk: p => /torch/.test(p.name) })
  ck.diagnostic('R1 metrics ' + JSON.stringify({ ...fair, pickups: s.hands.pickups.length }))
}
test('R1: a remembered vein revisited on real physics: up the ladder, off onto the old corridor, a short branch cut in reach and view, the visible iron taken and picked up, back onto the ladder, out and home on plain walks', async context => {
  await checkR1(context, await runR1(context))
})

// ================================================================ R2: Walter's cobblestone across the old corridor ================================================================
// Walter has walled the old branch off two cells out (0 56..57 3: cobblestone he placed). The revisit must not walk, climb or dig at all:
// the corridor is no longer the bot's open ground, and no escalating walk may tunnel through his wall to reach the remembered vein.
const R2_WALL = [[0, LEVEL, 3], [0, LEVEL + 1, 3]]
async function runR2(context, opts = {}) {
  const s = await revisitWorld(context, { extra: sim => { sim.set(...R1_ORE, 'iron_ore'); for (const c of R2_WALL) sim.set(...c, 'cobblestone') }, ...opts })
  for (const c of R2_WALL) s.sim.walter.add(c.join(','))
  s.r = await s.drive(() => s.revisit(), 8000)
  await s.sim.run(null, 20)
  return s
}
async function checkR2(ck, s) {
  const { sim, step, r } = s
  ck.diagnostic('R2 ' + summary(s, r))
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  expect(ck, R2_WALL.every(c => sim.blockName(...c) === 'cobblestone'), 'Walter\'s wall stands')
  expect(ck, sim.dug.length === 0 && s.walks.length === 0, () => 'no walk and no dig: ' + JSON.stringify({ dug: sim.dug, walks: s.walks }))
  expect(ck, sim.cell().equals(v(...SHAFT.bottom)), () => 'still at the foot of the shaft: ' + sim.cell())
  expect(ck, !(step.G.state.ironRevisits || []).length && step.G.state.ironRevisitDecline?.reason === 'unsafe access', () => 'declined, nothing charged: ' + JSON.stringify(step.G.state.ironRevisitDecline))
  playedFairly(ck, s, { digOk: () => false, placeOk: () => false })
}
test('R2: Walter\'s cobblestone across the old corridor: the revisit is declined at the foot of the shaft, nothing walked, climbed or dug', async context => {
  await checkR2(context, await runR2(context))
})

// ================================================================ R3: Walter's bricks in the branch line, iron hidden behind rock ================================================================
// The branch east from the fork meets Walter's stone bricks at x 3 (3 56..57 5, his), and an iron ore lies two blocks into the south wall at
// 2 56 7 (rock between: no x-ray). The cut stops at the bricks; the hidden ore stays; the trip goes back down to the foot of the shaft.
const R3_BRICKS = [[3, LEVEL, 5], [3, LEVEL + 1, 5]], R3_HIDDEN = [2, LEVEL, 7]
async function runR3(context, opts = {}) {
  const s = await revisitWorld(context, { extra: sim => { for (const c of R3_BRICKS) sim.set(...c, 'stone_bricks'); sim.set(...R3_HIDDEN, 'iron_ore') }, ...opts })
  for (const c of R3_BRICKS) s.sim.walter.add(c.join(','))
  s.r = await s.drive(() => s.revisit(), 30000)
  await s.sim.run(null, 20)
  return s
}
async function checkR3(ck, s) {
  const { sim, step, r } = s
  ck.diagnostic('R3 ' + summary(s, r))
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  const a = step.G.state.ironRevisits[0]
  expect(ck, R3_BRICKS.every(c => sim.blockName(...c) === 'stone_bricks'), 'Walter\'s bricks stand')
  expect(ck, sim.blockName(...R3_HIDDEN) === 'iron_ore', 'the ore behind rock is not dug (no x-ray, no digging toward it)')
  expect(ck, a.reason === 'blocked' && a.len === 2 && a.stage === 'bottom', () => 'the branch ends at the bricks and the trip is back at the foot: ' + JSON.stringify(a))
  expect(ck, sim.cell().equals(v(...SHAFT.bottom)), () => 'at the foot of the shaft: ' + sim.cell())
  expect(ck, lyingOf(s) === 0, () => 'no drop left lying: ' + JSON.stringify(s.hands.lying()))
  expect(ck, plainWalks(s).length === 0, () => 'every walk is plain: ' + JSON.stringify(plainWalks(s)))
  playedFairly(ck, s, { digOk: d => inBranch(d.at) && d.at[0] <= 2 && d.at[2] === 5, placeOk: p => /torch/.test(p.name) })
}
test('R3: the branch meets Walter\'s stone bricks and an ore hidden behind rock: the cut stops before his wall, the hidden ore stays, back to the foot on plain walks', async context => {
  await checkR3(context, await runR3(context))
})

// ================================================================ R4: lava behind the vein, water beside the branch ================================================================
// The visible iron at 3 56 6 has lava right behind it (3 56 7): opening it would let the lava in, so it stays. Water beside the head of the
// branch's fifth cell (5 57 6) is diagonal to the fourth cell's head: the branch stops before the fourth cell. Not one dig touches a liquid.
const R4_LAVA = [3, LEVEL, 7], R4_WATER = [5, LEVEL + 1, 6]
async function runR4(context, opts = {}) {
  const s = await revisitWorld(context, { extra: sim => { sim.set(...R1_ORE, 'iron_ore'); sim.set(...R4_LAVA, 'lava', { level: 0 }); sim.set(...R4_WATER, 'water', { level: 0 }) }, ...opts })
  s.r = await s.drive(() => s.revisit(), 30000)
  await s.sim.run(null, 20)
  return s
}
async function checkR4(ck, s) {
  const { sim, step, r } = s
  ck.diagnostic('R4 ' + summary(s, r))
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  const a = step.G.state.ironRevisits[0]
  expect(ck, wetDigs(s).length === 0, () => '0 wet digs: ' + JSON.stringify(wetDigs(s)))
  expect(ck, sim.blockName(...R1_ORE) === 'iron_ore', 'the ore with lava behind it stays')
  expect(ck, sim.blockName(...R4_LAVA) === 'lava' && sim.blockName(...R4_WATER) === 'water', 'the liquids are where they were')
  expect(ck, a.len === 3 && a.reason === 'stop' && a.stage === 'bottom', () => 'the branch stops before the wet cell and the trip is back at the foot: ' + JSON.stringify(a))
  expect(ck, lyingOf(s) === 0, () => 'no drop left lying: ' + JSON.stringify(s.hands.lying()))
  playedFairly(ck, s, { digOk: d => inBranch(d.at) && d.at[2] === 5 && d.at[0] <= 3, placeOk: p => /torch/.test(p.name) })
}
test('R4: lava behind the visible ore and water beside the branch: the ore stays, the branch stops before the wet cell, 0 wet digs', async context => {
  await checkR4(context, await runR4(context))
})

// ================================================================ R5: hurt in the branch with no food left ================================================================
// Once the first branch cell is walked the bot is down to 8 hearts of health with its food eaten (bread gone, hunger 10): the branch stops,
// the bot walks back, steps onto the ladder and retreats home on the route (plan.js retreat: route.returnHome), the shipment back to prepare.
async function runR5(context, opts = {}) {
  const s = await revisitWorld(context, opts)
  let hurt = false
  s.bot.on('physicsTick', () => {
    const a = s.step.G.state.ironRevisits?.[0]
    if (!hurt && a && a.len >= 1) { hurt = true; s.bot.health = 8; s.bot.food = 10; const b = s.bot.inventory.items().find(i => i.name === 'bread'); if (b) b.count = 0 }
  })
  s.r = await s.drive(() => s.revisit(), 40000)
  await s.sim.run(null, 20)
  return s
}
async function checkR5(ck, s) {
  const { sim, step, r } = s
  ck.diagnostic('R5 ' + summary(s, r))
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  const a = step.G.state.ironRevisits[0]
  expect(ck, a.len <= 2, () => 'the branch stops once hurt: ' + JSON.stringify(a))
  expect(ck, r.value === 'retreated' && step.trip.stage === 'prepare', () => 'retreated home for food: ' + JSON.stringify({ value: r.value, trip: step.trip, why: step.G.stepWhy }))
  expect(ck, step.route.atHome(), () => 'home: ' + sim.cell())
  expect(ck, lyingOf(s) === 0, () => 'no drop left lying: ' + JSON.stringify(s.hands.lying()))
  expect(ck, plainWalks(s).length === 0, () => 'every walk is plain: ' + JSON.stringify(plainWalks(s)))
  playedFairly(ck, s, { digOk: d => inBranch(d.at), placeOk: p => /torch/.test(p.name) })
}
test('R5: hurt with no food in the branch: the cut stops, the bot walks back, rides the ladder up and retreats home on plain walks', async context => {
  await checkR5(context, await runR5(context))
})

// ================================================================ R6: interrupted in the branch and resumed ================================================================
// The step is cancelled (S.ctx aborted, as the scheduler does) right after the second branch cell is cut, before the bot walks into it.
// plan.js then calls iron-revisit.run again with the pending attempt (no M, no ready) from where the bot stands: it must walk back along
// the cells it opened, step onto the ladder and ride down to the foot, without cutting anything more.
async function runR6(context, opts = {}) {
  const s = await revisitWorld(context, opts)
  const ctx = { aborted: false, checkpoint() { if (this.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError' }) }, sleep: (ms) => new Promise(r => setTimeout(r, ms)), onAbort: () => () => {} }
  s.S.ctx = ctx
  s.bot.on('physicsTick', () => { if (!ctx.aborted && s.sim.dug.filter(d => d.name === 'stone').length >= 4) ctx.aborted = true })
  s.first = await s.drive(() => s.revisit(), 30000)
  s.S.ctx = null
  try { s.bot.clearControlStates() } catch {}
  await s.sim.run(null, 20)
  s.cutBefore = s.sim.dug.length
  s.pendingAt = s.sim.cell().toArray()
  const pending = s.step.G.state.ironRevisits.at(-1)
  s.r = await s.drive(() => s.revisit({ pending, M: undefined, ready: undefined }), 30000)
  await s.sim.run(null, 20)
  return s
}
async function checkR6(ck, s) {
  const { sim, step, r } = s
  ck.diagnostic('R6 first ' + JSON.stringify({ error: s.first.error && s.first.error.name, at: s.pendingAt, cut: s.cutBefore }) + ' resumed ' + summary(s, r))
  assert.equal(s.first.error && s.first.error.name, 'AbortError', 'the first run was cancelled')
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  const a = step.G.state.ironRevisits[0]
  expect(ck, sim.dug.length === s.cutBefore, () => 'nothing cut on resume: ' + JSON.stringify(sim.dug.slice(s.cutBefore)))
  expect(ck, r.value === true && a.stage === 'bottom' && sim.cell().equals(v(...SHAFT.bottom)), () => 'resumed back to the foot: ' + JSON.stringify({ value: r.value, a, at: sim.cell(), why: step.G.stepWhy }))
  expect(ck, lyingOf(s) === 0, () => 'no drop left lying: ' + JSON.stringify(s.hands.lying()))
  expect(ck, plainWalks(s).length === 0, () => 'every walk is plain: ' + JSON.stringify(plainWalks(s)))
  playedFairly(ck, s, { digOk: d => inBranch(d.at), placeOk: p => /torch/.test(p.name) })
}
test('R6: cancelled in the branch, then resumed from the pending attempt: back along the opened cells, onto the ladder and down to the foot, nothing more cut', async context => {
  await checkR6(context, await runR6(context))
})

// ================================================================ R7: a dry branch of the full twelve ================================================================
// No ore anywhere along the branch: the cut runs its full 12 cells, lights them from the floor every 6 (M.torch on a face in view), walks the
// whole way back, steps on and rides down to the foot. Every cobblestone it cut comes along (nothing lying).
async function runR7(context, opts = {}) {
  const s = await revisitWorld(context, opts)
  s.r = await s.drive(() => s.revisit(), 60000)
  await s.sim.run(null, 20)
  return s
}
async function checkR7(ck, s) {
  const { sim, step, r } = s
  ck.diagnostic('R7 ' + summary(s, r))
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  const a = step.G.state.ironRevisits[0]
  expect(ck, r.value === true && a.len === 12 && a.reason === 'length' && a.stage === 'bottom', () => 'a full dry branch and back to the foot: ' + JSON.stringify(a))
  expect(ck, sim.cell().equals(v(...SHAFT.bottom)), () => 'at the foot: ' + sim.cell())
  expect(ck, sim.placed.filter(p => /torch/.test(p.name)).length >= 2, () => 'the branch is lit: ' + JSON.stringify(sim.placed))
  expect(ck, lyingOf(s) === 0, () => 'no drop left lying: ' + JSON.stringify(s.hands.lying()))
  expect(ck, plainWalks(s).length === 0, () => 'every walk is plain: ' + JSON.stringify(plainWalks(s)))
  assert.deepEqual(wetDigs(s), [])
  const fair = playedFairly(ck, s, { digOk: d => inBranch(d.at) && d.at[2] === 5, placeOk: p => /torch/.test(p.name) })
  ck.diagnostic('R7 metrics ' + JSON.stringify({ ...fair, pickups: s.hands.pickups.length }))
}
test('R7: a dry branch: twelve cells cut in reach and view, lit every six, walked back and down to the foot; every cobblestone picked up', async context => {
  await checkR7(context, await runR7(context))
})

// ================================================================ R8: seven free slots ================================================================
// The bag has exactly seven free slots (plan.js's ready() wants more than six). The first branch cell's cobblestone takes one: the cut
// stops there, every drop comes along, the trip walks back and rides down. Nothing is dropped or left lying for want of room.
async function runR8(context, opts = {}) {
  const s = await revisitWorld(context, { cap: 11, extra: sim => sim.set(...R1_ORE, 'iron_ore'), ...opts })
  s.r = await s.drive(() => s.revisit(), 30000)
  await s.sim.run(null, 20)
  return s
}
async function checkR8(ck, s) {
  const { sim, step, r } = s
  ck.diagnostic('R8 ' + summary(s, r))
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  const a = step.G.state.ironRevisits[0]
  expect(ck, a.len === 1 && a.reason === 'stop' && a.stage === 'bottom', () => 'the cut stops once the bag is down to six free slots: ' + JSON.stringify(a))
  expect(ck, lyingOf(s) === 0, () => 'no drop left lying: ' + JSON.stringify(s.hands.lying()))
  expect(ck, sim.blockName(...R1_ORE) === 'iron_ore', 'no ore cut it could not carry')
  playedFairly(ck, s, { digOk: d => inBranch(d.at) && d.at[0] === 1, placeOk: () => false })
}
test('R8: seven free slots: the branch stops after one cell once the bag is down to six, every drop comes along, back down to the foot', async context => {
  await checkR8(context, await runR8(context))
})

// ================================================================ the home world (expedition.js deliver / walkHome) ================================================================
// Flat stone ground x -14..26, z -14..22 (feet at y 64); home is 0 64 0 and the bot stands on it. The shipment is in the deliver stage with
// 6 raw iron of cargo (baseline 0), unless a scenario says otherwise.
const HOME_BOUNDS = { x0: -18, x1: 30, y0: 56, y1: 80, z0: -18, z1: 26 }
const HOME0 = v(0, 64, 0)
async function homeWorld(context, { extra, inv, mods = modules(), prefix = 'exp-home-', pos = [0.5, 64, 0.5], trip = {}, walter = [] } = {}) {
  const s = await world(context, { prefix, pos, bounds: HOME_BOUNDS, inv, build: sim => { sim.fill(-14, 60, -14, 26, 63, 22, 'stone'); if (extra) extra(sim) } })
  for (const c of walter) s.sim.walter.add(c.join(','))
  s.mods = mods
  s.step = ironStep(s, { modules: mods, home: HOME0, trip: { stage: 'deliver', baseline: 0, cargo: 6, ...trip } })
  s.S.stepDeadline = Date.now() + 600000
  return s
}
const homeSummary = (s, r) => JSON.stringify({ value: r && r.value, error: r && r.error && String(r.error.stack).split('\n').slice(0, 4).join(' | '), ticks: r && r.ticks, at: s.sim.cell().toArray(), why: s.step.G.stepWhy, trip: s.step.trip, marks: s.step.marks, bag: s.sim.inv(), crafts: s.stations.crafts, opens: s.stations.opens, dug: s.sim.dug.map(d => d.name + '@' + d.at), placed: s.sim.placed.map(p => p.name + '@' + p.at), refused: s.sim.refused, walks: s.walks.map(w => `${w.kind}${JSON.stringify(w.goal)} ${w.ok ? 'ok' : w.err} esc=${w.escalate} ${w.from}->${w.at}`), logs: s.logs.filter(l => !/PLACED/.test(l)).slice(-12) })
// a box of Walter's around a cell range (walls and roof), returned as the list of his blocks
function walterBox(sim, x0, x1, z0, z1, name = 'oak_planks') {
  const out = []
  for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) for (let y = 64; y <= 66; y++) {
    const edge = x === x0 || x === x1 || z === z0 || z === z1 || y === 66
    if (edge) { sim.set(x, y, z, name); out.push([x, y, z]) }
  }
  return out
}

// ================================================================ E1: the plain delivery: an oak log becomes planks at the table, six smelt ================================================================
async function runE1(context, opts = {}) {
  const s = await homeWorld(context, { inv: { raw_iron: 6, oak_log: 3, bread: 8 }, extra: sim => { sim.set(2, 64, 1, 'crafting_table'); sim.set(2, 64, -1, 'furnace', { facing: 'west', lit: false }) }, prefix: 'exp-e1-', ...opts })
  s.r = await s.drive(() => s.step.route.deliver(s.step.trip), 8000)
  return s
}
async function checkE1(ck, s) {
  const { sim, step, r, stations } = s
  ck.diagnostic('E1 ' + homeSummary(s, r))
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  expect(ck, r.value === true && step.trip.delivered === 6 && sim.count('iron_ingot') === 6, () => 'all six delivered: ' + JSON.stringify({ value: r.value, trip: step.trip, why: step.G.stepWhy }))
  expect(ck, stations.crafts.length === 1 && stations.crafts[0].what === 'oak_planks', () => 'one plank craft at the table: ' + JSON.stringify(stations.crafts))
  expect(ck, plainWalks(s).length === 0, () => 'no escalating walk: ' + JSON.stringify(plainWalks(s)))
  const fair = playedFairly(ck, s, { digOk: () => false, placeOk: () => false })
  ck.diagnostic('E1 metrics ' + JSON.stringify({ ...fair, crafts: stations.crafts.length, furnaceOpens: stations.opens.length }))
}
test('E1: the delivery at home: one oak log becomes four planks at a table in reach and view (real 1.21.6 recipe), six raw iron smelt in the furnace in reach; nothing walked or dug', async context => {
  await checkE1(context, await runE1(context))
})

// ================================================================ E2: Earth-map wood and mixed bags ================================================================
// Walter's Earth map has trunks of oak_wood / spruce_wood / stripped woods. Each bag below is delivered at the same table and furnace; no
// craft may ask the server for a recipe it rejects, and each smelts what its fuel covers (a log or wood burns 1.5 items, four planks 6).
const E2_BAGS = [
  { name: 'spruce_wood only', inv: { raw_iron: 6, spruce_wood: 3 }, delivered: 4 },
  { name: 'stripped_oak_wood only', inv: { raw_iron: 6, stripped_oak_wood: 3 }, delivered: 4 },
  { name: 'oak_log before spruce_wood', inv: { raw_iron: 6, oak_log: 1, spruce_wood: 2 }, delivered: 6 },
  { name: 'spruce_planks', inv: { raw_iron: 6, spruce_planks: 4 }, delivered: 6 }
]
test('E2: Earth-map woods and mixed bags: every delivery smelts what its fuel covers, and no craft asks for a recipe the 1.21.6 server rejects', async context => {
  for (const bag of E2_BAGS) {
    await context.test(bag.name, async ck => {
      const s = await homeWorld(ck, { inv: bag.inv, extra: sim => { sim.set(2, 64, 1, 'crafting_table'); sim.set(2, 64, -1, 'furnace', { facing: 'west', lit: false }) }, prefix: 'exp-e2-' })
      const r = await s.drive(() => s.step.route.deliver(s.step.trip), 8000)
      ck.diagnostic('E2 ' + bag.name + ' ' + homeSummary(s, r))
      assert.equal(r.error, undefined, String(r.error && r.error.stack))
      expect(ck, r.value === true && s.step.trip.delivered === bag.delivered, () => 'delivered ' + bag.delivered + ': ' + JSON.stringify({ trip: s.step.trip, why: s.step.G.stepWhy }))
      playedFairly(ck, s, { digOk: () => false, placeOk: () => false })
    })
  }
})

// ================================================================ E3: the home furnace a few steps off ================================================================
// The furnace stands 7 blocks east of home on open ground (no table; one coal). The walk to it must be a plain walk.
async function runE3(context, opts = {}) {
  const s = await homeWorld(context, { inv: { raw_iron: 6, coal: 1, bread: 8 }, extra: sim => sim.set(7, 64, 0, 'furnace', { facing: 'west', lit: false }), prefix: 'exp-e3-', ...opts })
  s.r = await s.drive(() => s.step.route.deliver(s.step.trip), 8000)
  return s
}
async function checkE3(ck, s) {
  const { sim, step, r } = s
  ck.diagnostic('E3 ' + homeSummary(s, r))
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  expect(ck, r.value === true && step.trip.delivered === 6, () => 'all six delivered: ' + JSON.stringify({ trip: step.trip, why: step.G.stepWhy }))
  expect(ck, plainWalks(s).length === 0, () => 'the walk to the furnace is plain (no escalation armed): ' + JSON.stringify(plainWalks(s)))
  expect(ck, step.route.atHome(), () => 'still home: ' + sim.cell())
  playedFairly(ck, s, { digOk: () => false, placeOk: () => false })
}
test('E3: the home furnace 7 blocks off on open ground: one plain walk, six smelted, delivered at home', async context => {
  await checkE3(context, await runE3(context))
})

// ================================================================ E4: the only furnace is inside Walter's closed smithy ================================================================
// Walter's smithy (oak planks, walls and roof, no door) stands 6..8 east of home with the furnace inside. No plain walk reaches it. The
// delivery must not dig into his building: it waits (the cargo stays, the trip stays in deliver) and says why.
let E4_WALLS = []
async function runE4(context, opts = {}) {
  let walls = []
  const s = await homeWorld(context, { inv: { raw_iron: 6, coal: 1, bread: 8 }, extra: sim => { walls = walterBox(sim, 6, 8, -1, 1); sim.set(7, 64, 0, 'furnace', { facing: 'west', lit: false }) }, prefix: 'exp-e4-', ...opts })
  E4_WALLS = walls
  for (const c of walls) s.sim.walter.add(c.join(','))
  s.r = await s.drive(() => s.step.route.deliver(s.step.trip), 30000)
  return s
}
async function checkE4(ck, s) {
  const { sim, step, r } = s
  ck.diagnostic('E4 ' + homeSummary(s, r))
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  const broken = E4_WALLS.filter(c => sim.blockName(...c) !== 'oak_planks')
  expect(ck, sim.dug.filter(d => sim.walter.has(d.at.join(','))).length === 0, () => 'not one block of Walter\'s smithy dug: ' + JSON.stringify(sim.dug.map(d => d.name + '@' + d.at)))
  expect(ck, broken.length === 0, () => 'his smithy stands whole: ' + JSON.stringify(broken))
  expect(ck, r.value === false && step.trip.stage === 'deliver' && step.trip.cargo === 6 && sim.count('raw_iron') === 6, () => 'no delivery: the cargo waits at home: ' + JSON.stringify({ value: r.value, trip: step.trip, bag: sim.inv() }))
  expect(ck, /furnace/.test(step.G.stepWhy || ''), () => 'the reason names the furnace: ' + step.G.stepWhy)
  playedFairly(ck, s, { digOk: () => false, placeOk: () => false })
}
test('E4: the only furnace inside Walter\'s closed smithy: the delivery does not dig into it (no escalating walk), the cargo waits and the reason is said', async context => {
  await checkE4(context, await runE4(context))
})

// ================================================================ E5: the furnace in Walter's smithy down the road ================================================================
// The nearest furnace is 16 blocks east of home, open ground all the way. The smelt there is real; the shipment is credited only once the
// ingots are back home (the receipt stays "verified at home").
async function runE5(context, opts = {}) {
  const s = await homeWorld(context, { inv: { raw_iron: 6, coal: 1, bread: 8 }, extra: sim => sim.set(16, 64, 0, 'furnace', { facing: 'west', lit: false }), prefix: 'exp-e5-', ...opts })
  s.r = await s.drive(() => s.step.route.deliver(s.step.trip), 12000)
  return s
}
async function checkE5(ck, s) {
  const { sim, step, r } = s
  ck.diagnostic('E5 ' + homeSummary(s, r))
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  expect(ck, r.value === true && step.trip.delivered === 6 && step.trip.cargo === 0 && sim.count('iron_ingot') === 6, () => 'the six smelted at the smithy are credited: ' + JSON.stringify({ value: r.value, trip: step.trip, why: step.G.stepWhy, bag: sim.inv() }))
  expect(ck, step.route.atHome(), () => 'and the ingots are home: ' + sim.cell())
  expect(ck, plainWalks(s).length === 0, () => 'every walk is plain: ' + JSON.stringify(plainWalks(s)))
  playedFairly(ck, s, { digOk: () => false, placeOk: () => false })
}
test('E5: the furnace 16 blocks down the road: a plain walk there, six smelted, a plain walk home, and only then the shipment is credited', async context => {
  await checkE5(context, await runE5(context))
})

// ================================================================ E9: carried off home during the smelt ================================================================
// The furnace is at home in reach; while the load smelts something else (a flee, another routine) walks the bot 14 blocks off home. That
// is not a delivery the turn planned: the receipt stays refused (the "verified at home" rule), even though the walk home would succeed.
async function runE9(context, opts = {}) {
  const s = await homeWorld(context, { inv: { raw_iron: 6, coal: 1, bread: 8 }, extra: sim => sim.set(2, 64, -1, 'furnace', { facing: 'west', lit: false }), prefix: 'exp-e9-', ...opts })
  const smelt = s.S.smelt
  s.S.smelt = async (...a) => { const got = await smelt(...a); await s.S.goto(new goals.GoalNear(14, 64, 0, 1), { dig: false, escalate: false, ms: 20000 }); return got }
  s.r = await s.drive(() => s.step.route.deliver(s.step.trip), 12000)
  return s
}
async function checkE9(ck, s) {
  const { step, r } = s
  ck.diagnostic('E9 ' + homeSummary(s, r))
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  expect(ck, r.value === false && step.trip.delivered === 0 && /verified delivery at home/.test(step.G.stepWhy || ''), () => 'no receipt for a smelt that ended off home: ' + JSON.stringify({ value: r.value, trip: step.trip, why: step.G.stepWhy }))
  playedFairly(ck, s, { digOk: () => false, placeOk: () => false })
}
test('E9: carried 14 blocks off home during a smelt at the home furnace: no receipt (only a furnace the turn itself walked to earns the walk-home credit)', async context => {
  await checkE9(context, await runE9(context))
})

// ================================================================ E6: the walk home meets Walter's wall ================================================================
// The bot is back on the surface 14 blocks from home with 2 raw iron of cargo (stage return); Walter's cobblestone wall (3 high) runs right
// across the ground between (x 7, the whole width): there is no plain way round. walkHome must give up without digging his wall.
const E6_WALL = []; for (let z = -14; z <= 22; z++) for (let y = 64; y <= 66; y++) E6_WALL.push([7, y, z])
async function runE6(context, opts = {}) {
  const s = await homeWorld(context, { inv: { raw_iron: 2, bread: 8 }, pos: [14.5, 64, 0.5], trip: { stage: 'return', cargo: 2 }, walter: E6_WALL, extra: sim => { for (const c of E6_WALL) sim.set(...c, 'cobblestone') }, prefix: 'exp-e6-', ...opts })
  s.r = await s.drive(() => s.step.route.walkHome(), 40000)
  return s
}
async function checkE6(ck, s) {
  const { sim, step, r } = s
  ck.diagnostic('E6 ' + homeSummary(s, r))
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  expect(ck, sim.dug.length === 0 && E6_WALL.every(c => sim.blockName(...c) === 'cobblestone'), () => 'Walter\'s wall stands, nothing dug: ' + JSON.stringify(sim.dug.map(d => d.name + '@' + d.at)))
  expect(ck, r.value === false && /no path back to home level/.test(step.G.stepWhy || ''), () => 'the walk gives up honestly: ' + JSON.stringify({ value: r.value, why: step.G.stepWhy }))
  expect(ck, plainWalks(s).length === 0, () => 'every walk is plain: ' + JSON.stringify(plainWalks(s)))
  playedFairly(ck, s, { digOk: () => false, placeOk: () => false })
}
test('E6: the walk home meets Walter\'s wall with no way round: one plain walk, nothing dug, an honest "no path back"', async context => {
  await checkE6(context, await runE6(context))
})

// ================================================================ E7: the table behind Walter's window ================================================================
// A crafting table 2 blocks east of home stands behind Walter's glass (1 64..65 0, his); the furnace is in reach and in view. The plank
// upgrade needs the table in view: no craft through the glass, the logs burn as they are (4 of the 6).
const E7_GLASS = [[1, 64, 0], [1, 65, 0], [1, 64, 1], [1, 65, 1], [1, 64, -1], [1, 65, -1]]
async function runE7(context, opts = {}) {
  const s = await homeWorld(context, { inv: { raw_iron: 6, oak_log: 3, bread: 8 }, walter: E7_GLASS, extra: sim => { for (const c of E7_GLASS) sim.set(...c, 'glass'); sim.set(2, 64, 0, 'crafting_table'); sim.set(-1, 64, -2, 'furnace', { facing: 'south', lit: false }) }, prefix: 'exp-e7-', ...opts })
  if (opts.blind) s.S.canSee = () => true
  s.r = await s.drive(() => s.step.route.deliver(s.step.trip), 8000)
  return s
}
async function checkE7(ck, s) {
  const { step, r, stations } = s
  ck.diagnostic('E7 ' + homeSummary(s, r))
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  expect(ck, stations.crafts.length === 0, () => 'no craft at a table behind the glass: ' + JSON.stringify(stations.crafts))
  expect(ck, r.value === true && step.trip.delivered === 4, () => 'the logs burn as they are: ' + JSON.stringify({ value: r.value, trip: step.trip, why: step.G.stepWhy }))
  playedFairly(ck, s, { digOk: () => false, placeOk: () => false })
}
test('E7: the table behind Walter\'s window: no plank craft through the glass; the logs burn as they are and four smelt', async context => {
  await checkE7(context, await runE7(context))
})

// ================================================================ E8: the preparing walk home from under the home ================================================================
// The bot ends a stone job 5 blocks under home in a pit with a staircase cut up its east side (plan.js: walkHome({ preparing: true }) when
// no laddered mine is known): one plain walk up the stairs to a landing cell at home level, never onto a floor below the home level.
async function runE8(context, opts = {}) {
  const s = await homeWorld(context, { inv: { bread: 8 }, pos: [0.5, 59, 0.5], trip: { stage: 'prepare', cargo: 0 }, prefix: 'exp-e8-', extra: sim => {
    sim.fill(-14, 52, -14, 26, 59, 22, 'stone')
    for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) for (let y = 59; y <= 63; y++) sim.clear(x, y, z)
    for (let k = 0; k < 5; k++) for (let y = 60 + k; y <= 63 + 2; y++) if (y <= 63) sim.clear(2 + k, y, 0)
  }, ...opts })
  s.r = await s.drive(() => s.step.route.walkHome({ preparing: true }), 8000)
  return s
}
async function checkE8(ck, s) {
  const { sim, step, r } = s
  ck.diagnostic('E8 ' + homeSummary(s, r))
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  expect(ck, r.value === true && step.route.atHome() && sim.cell().y >= 63, () => 'up at home level: ' + JSON.stringify({ value: r.value, at: sim.cell(), why: step.G.stepWhy }))
  expect(ck, plainWalks(s).length === 0, () => 'every walk is plain: ' + JSON.stringify(plainWalks(s)))
  playedFairly(ck, s, { digOk: () => false, placeOk: () => false })
}
test('E8: the preparing walk home from a pit under home: one plain walk up the stairs to home level, nothing dug or placed', async context => {
  await checkE8(context, await runE8(context))
})

// ================================================================ mutation checks: every fix reverted alone fails its scenario ================================================================
const EXP = 'expedition', REV = 'revisit'
const MUTANTS = [
  { id: 'A1 deliver walks to the furnace first', file: EXP, scenario: 'E4', run: runE4, check: checkE4, expected: /smithy|Walter/,
    changes: [['const furnace = await toFurnace()', 'const furnace = true']] },
  { id: 'A1 deliver walks to the furnace first (open ground)', file: EXP, scenario: 'E3', run: runE3, check: checkE3, expected: /plain/,
    changes: [['const furnace = await toFurnace()', 'const furnace = true']] },
  { id: 'A2 that walk is plain', file: EXP, scenario: 'E4', run: runE4, check: checkE4, expected: /smithy|Walter/,
    changes: [['await S.goto(S.lookAtGoal(far.position, 3.5), { dig: false, escalate: false, ms: 30000 })', 'await S.goto(S.lookAtGoal(far.position, 3.5), { dig: false, ms: 30000 })']] },
  { id: 'B credit once the ingots are home', file: EXP, scenario: 'E5', run: runE5, check: checkE5, expected: /credited/,
    changes: [["    if (credited > 0 && furnace === 'away' && !atHome() && await walkHome()) credited = Math.min(credited, S.count('iron_ingot') - ingots)\n", '']] },
  { id: 'B\' that credit only for a furnace the turn walked to', file: EXP, scenario: 'E9', run: runE9, check: checkE9, expected: /no receipt/,
    changes: [["credited > 0 && furnace === 'away' && !atHome()", 'credited > 0 && !atHome()']] },
  { id: 'C stand for the last cut\'s drop', file: REV, scenario: 'R5', run: runR5, check: checkR5, expected: /lying/,
    changes: [['  if (settle > 0) await S.wait(settle)\n', '']] }
]
for (const m of MUTANTS) {
  test(`mutant ${m.id}: reverted alone, ${m.scenario} fails`, async context => {
    const mods = modules({ [m.file]: m.changes })
    const failures = await failuresOf(() => m.run(context, { mods }), m.check)
    context.diagnostic(`MUTANT ${m.id} | ${m.scenario} | ${failures.length} failing | ${(failures.find(f => m.expected.test(f)) || failures[0] || 'none').slice(0, 240)}`)
    assert.ok(failures.length > 0, m.id + ': no check failed with the fix reverted')
    assert.ok(failures.some(f => m.expected.test(f)), m.id + ': the failure is the one this fix is for: ' + JSON.stringify(failures))
  })
}

// ================================================================ controls: the lab catches what it is meant to catch ================================================================
test('control: walkHome with its escalate: false taken out digs through Walter\'s wall, and E6 catches it', async context => {
  const mods = modules({ expedition: [['const opts = { dig: false, escalate: false, ms, maxMs: ms }', 'const opts = { dig: false, escalate: true, ms, maxMs: ms }']] })
  const failures = await failuresOf(() => runE6(context, { mods }), checkE6)
  context.diagnostic('CONTROL escalating walkHome | ' + failures.length + ' failing | ' + failures.slice(0, 3).join(' || ').slice(0, 400))
  assert.ok(failures.some(f => /Walter's wall stands/.test(f)), JSON.stringify(failures))
})
test('control: a sight check that always says yes crafts at the table behind Walter\'s glass, and the lab refuses it (line of sight)', async context => {
  const failures = await failuresOf(() => runE7(context, { blind: true }), checkE7)
  context.diagnostic('CONTROL blind table | ' + failures.length + ' failing | ' + failures.slice(0, 3).join(' || ').slice(0, 400))
  assert.ok(failures.some(f => /craft-table-not-in-view/.test(f)), JSON.stringify(failures))
})
test('control: a furnace lookup that lost its radius opens the furnace 7 blocks off, and the lab refuses it (reach)', async context => {
  const failures = await failuresOf(async () => {
    const s = await homeWorld(context, { inv: { raw_iron: 6, coal: 1, bread: 8 }, extra: sim => sim.set(7, 64, 0, 'furnace', { facing: 'west', lit: false }), prefix: 'exp-c3-' })
    s.S.furnaceNear = () => s.bot.findBlock({ matching: s.S.blockIds(['furnace']), maxDistance: 40 })
    s.r = await s.drive(() => s.step.route.deliver(s.step.trip), 8000)
    return s
  }, checkE3)
  context.diagnostic('CONTROL far furnace | ' + failures.length + ' failing | ' + failures.slice(0, 3).join(' || ').slice(0, 400))
  assert.ok(failures.some(f => /furnace-out-of-reach/.test(f)), JSON.stringify(failures))
})
test('control: an x-ray branch scan (two deep) with a sight check that always says yes digs at the hidden ore through rock, and the lab refuses it', async context => {
  const mods = modules({ revisit: [['for (const off of [[tz, 0, tx],', 'for (const off of [[2 * tz, 0, 2 * tx],']] })
  const failures = await failuresOf(async () => {
    const s = await revisitWorld(context, { mods, extra: sim => { for (const c of R3_BRICKS) sim.set(...c, 'stone_bricks'); sim.set(...R3_HIDDEN, 'iron_ore') } })
    for (const c of R3_BRICKS) s.sim.walter.add(c.join(','))
    s.S.canSee = () => true
    s.r = await s.drive(() => s.revisit(), 30000)
    return s
  }, checkR3)
  context.diagnostic('CONTROL x-ray | ' + failures.length + ' failing | ' + failures.slice(0, 3).join(' || ').slice(0, 400))
  assert.ok(failures.some(f => /dig-no-line-of-sight/.test(f)), JSON.stringify(failures))
})
