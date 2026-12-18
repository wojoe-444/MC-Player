'use strict'
// brain/schematic (the job, the world-judged progress, the work list, its order and the placement recipes) on REAL mineflayer-pathfinder +
// prismarine-physics (tools/ladderlab/world over test/nav.helpers): offline, virtual time, no server. The module is loaded through its own
// register(api) (bot._schematic), the job is started with bot._schematic.startJob, and the build is done by the production hands that follow
// it: brain/autopilot/schematicbuild.js (the `schematic-build` step) over the real autopilot body skills (brain/autopilot/skills.js: S.goto,
// S.placeAgainst, S.digBlock, S.canSee), the real dig routine it borrows (brain/autopilot/mobfarmbuild.js mine()), the real provenance
// ledger (brain/ledger: who made a block decides what the job may dig), the real Navigator at its PRODUCTION default `escalate: true` and the
// real brain/los.js sight rules.
//
// Model rules (what the lab enforces; anything else is refused and recorded in sim.refused):
//   - dig: the eye within 4.5 of the block's centre and a clear ray from the eye to the block (its centre or a face point, against real
//     collision shapes: slabs, stairs, trapdoors). Vanilla dig time for the tool in hand (prismarine-block digTime), 5x while airborne.
//     Drops are ITEM ENTITIES (stone -> cobblestone, a slab, a trapdoor, a torch ...): they fall onto the first block below and are picked up
//     after 10 ticks when the player's box grown by 1 sideways touches them. An item left lying at the end is a pile (rule 4).
//   - place (bot.placeBlock and mineflayer's _placeBlockWithOptions with its `half` cursor): the target cell air (or a plant), the clicked
//     point (the face centre mineflayer aims at) within 4.5 of the eye, the clicked face turned TOWARD the eye and a clear ray to it (never a
//     top face from below, never a hidden back face), never into the player's box. The block state is vanilla 1.21's: a slab's half from the
//     face and the click height, stairs face where the player looks, a trapdoor clicked on a side faces that side (half from the click
//     height) and clicked on a top/bottom face faces back at the player, a torch on a side face is a wall torch, a chest faces the player.
//     Clicking an interactive block (a trapdoor, a chest) without sneaking USES it instead of placing (vanilla).
//   - use (bot.activateBlock): a trapdoor or door within 4.5 of the eye (block centre) with a clear ray to it toggles; else refused.
//   - fairness: every physics tick moves under 0.35 blocks; the only larger steps are the pathfinder's recentring on an idle tick.
//   - the task context is brain/scheduler.js's: abort() wakes every sleeper with an AbortError, checkpoint() throws once aborted.
// NOT modelled (unproven on a live server): mobs, hunger, fall damage, lava and water FLOW (fluids are static blocks here), gravel physics,
// server-side inventory desync and placement packet latency, chunk loading, item merging and despawn, tool wear, stair shapes that join a
// neighbouring stair (every stair here stands alone: shape straight), double chests.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const Module = require('node:module')

// the ledger, the placed-block log and the claim files read their paths when they load: point them at a scratch folder before anything loads
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'schematic-physics-'))
process.env.BOT_LEDGER_DIR = path.join(SCRATCH, 'ledger')
process.env.BOT_REGISTRY = path.join(SCRATCH, 'registry.json')
process.env.BOT_PLACED = path.join(SCRATCH, 'placed-blocks.json')
process.env.BOT_SCHEMATIC_CLAIM = path.join(SCRATCH, 'schematic-claim.json')
process.env.BOT_MOBFARM_CLAIM = path.join(SCRATCH, 'mobfarm-claim.json')
process.on('exit', () => { try { fs.rmSync(SCRATCH, { recursive: true, force: true }) } catch {} })

const { rig, Vec3, mcData, goals, Block } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSkills = require('../brain/autopilot/skills')
const makeSafehand = require('../brain/safehand')
const losLib = require('../brain/los')

const REACH = 4.5
const key = (p) => `${p.x},${p.y},${p.z}`
const cellKey = (a) => a.join(',')

// ---------------------------------------------------------------- mutants ----------------------------------------------------------------

// Load `entry` with production files changed: mutations = { '../brain/x/file': [[from, to], ...] }. The mutated files are compiled from their
// changed text and every module between them and `entry` (`reload`) is compiled fresh against them; the require cache is restored afterwards.
function loadMutated(entry, mutations, reload = []) {
  const saved = new Map()
  const remember = (file) => { if (!saved.has(file)) saved.set(file, require.cache[file]) }
  try {
    for (const [rel, changes] of Object.entries(mutations)) {
      const file = require.resolve(rel)
      let source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
      for (const [a, b] of changes) {
        assert.ok(source.includes(a), `the mutation target is still in ${rel}: ${a}`)
        source = source.split(a).join(b)
      }
      remember(file)
      const copy = new Module(file, module)
      copy.filename = file
      copy.paths = Module._nodeModulePaths(path.dirname(file))
      copy._compile(source, file)
      copy.loaded = true
      require.cache[file] = copy
    }
    const mutated = new Set(Object.keys(mutations).map(rel => require.resolve(rel)))
    for (const rel of [...reload, entry]) { const file = require.resolve(rel); if (mutated.has(file)) continue; remember(file); delete require.cache[file] }
    return require(entry)
  } finally {
    for (const [file, mod] of saved) { if (mod) require.cache[file] = mod; else delete require.cache[file] }
  }
}

// ---------------------------------------------------------------- virtual time, step log, fairness ----------------------------------------------------------------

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
function stepLog(sim, bot) {
  const steps = []
  let last = bot.entity.position.clone()
  const snapped = (value, before) => value !== before && Math.abs(value - Math.floor(value) - 0.5) < 1e-9
  bot.on('physicsTick', () => {
    const here = bot.entity.position
    const idle = Object.values(bot.controlState).every(held => !held)
    steps.push({ tick: sim.ticks, distance: Math.hypot(here.x - last.x, here.z - last.z), recentred: idle && (snapped(here.x, last.x) || snapped(here.z, last.z)), at: here.clone() })
    last = here.clone()
  })
  return steps
}
const walkedOf = steps => steps.reduce((sum, step) => sum + step.distance, 0)

// every dig and place allowed by `digOk` / `placeOk` (default: none), nothing refused; every walk plain; every tick a physics step
function playedFairly(sim, walks, steps, { digOk = () => false, placeOk = () => false, plain = true } = {}) {
  assert.deepEqual(sim.dug.filter(dig => !digOk(dig)), [], 'no unauthorised dig')
  assert.deepEqual(sim.placed.filter(place => !placeOk(place)), [], 'no unauthorised placement')
  assert.deepEqual(sim.refused, [], 'nothing refused (reach, line of sight, a face turned away, an occupied cell)')
  assert.deepEqual(sim.dug.filter(dig => !dig.onGround), [], 'every dig with the feet on the ground')
  if (plain) for (const walk of walks) assert.deepEqual([walk.escalate, !!walk.startAtDig], [false, false], 'a plain walk: ' + JSON.stringify(walk))
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  const biggest = Math.max(0, ...physics.map(step => step.distance))
  assert.ok(biggest < 0.35, JSON.stringify(physics.filter(step => step.distance >= 0.35)))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  return { ticks: steps.length, refused: sim.refused.length, walked: +walkedOf(steps).toFixed(1), maxPhysicsStep: +biggest.toFixed(3), snaps: snaps.length, walks: walks.length, digs: sim.dug.length, places: sim.placed.length, uses: sim.used.length,
    maxDigReach: +Math.max(0, ...sim.dug.map(d => d.d)).toFixed(2), maxPlaceReach: +Math.max(0, ...sim.placed.map(p => p.d)).toFixed(2), maxUseReach: +Math.max(0, ...sim.used.map(u => u.d)).toFixed(2) }
}
function tmpDir(context, prefix) {
  const dir = fs.mkdtempSync(path.join(SCRATCH, prefix))
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

// ---------------------------------------------------------------- hands: digging, placing with vanilla block states, using ----------------------------------------------------------------

const FACE_POINTS = [[0, 0, 0], [0.45, 0, 0], [-0.45, 0, 0], [0, 0.45, 0], [0, -0.45, 0], [0, 0, 0.45], [0, 0, -0.45]]
const DROPS = { stone: 'cobblestone', cobblestone: 'cobblestone', andesite: 'andesite', dirt: 'dirt', oak_planks: 'oak_planks', stone_slab: 'stone_slab', oak_trapdoor: 'oak_trapdoor', oak_stairs: 'oak_stairs', torch: 'torch', wall_torch: 'torch' }
const DIRS = { north: [0, 0, -1], south: [0, 0, 1], west: [-1, 0, 0], east: [1, 0, 0] }
const OPP = { north: 'south', south: 'north', west: 'east', east: 'west' }
const dirOf = (x, z) => Object.keys(DIRS).find(k => DIRS[k][0] === x && DIRS[k][2] === z)
const INTERACTIVE = /(_trapdoor|_door|_fence_gate|chest|barrel|furnace|crafting_table|hopper)$/
const OPENABLE = /^(?!iron_).*(_door|_trapdoor|_fence_gate)$/
// the direction a player looks horizontally (Direction.fromYRot): mineflayer's yaw 0 looks north (-z), +pi/2 west
const lookDir = (yaw) => { const x = -Math.sin(yaw), z = -Math.cos(yaw); return Math.abs(x) > Math.abs(z) ? (x > 0 ? 'east' : 'west') : (z > 0 ? 'south' : 'north') }

function installHands(sim, bot) {
  sim.used = []
  sim.usedInstead = []
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const centreDistance = (block) => eye().distanceTo(block.position.offset(0.5, 0.5, 0.5))
  // a clear ray from the eye to the block's centre or one of its face points that meets this block first (brain/los.js's question)
  const seen = (block) => FACE_POINTS.some(([dx, dy, dz]) => {
    const from = eye(), point = block.position.offset(0.5 + dx, 0.5 + dy, 0.5 + dz), offset = point.minus(from), length = offset.norm()
    if (length < 1e-6) return true
    const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.01)
    return !!hit && key(hit.position) === key(block.position)
  })
  const refuse = (why, at) => { sim.refused.push({ tick: sim.ticks, why, at }); throw new Error('refused: ' + why) }
  const wire = (name, params) => { try { bot._client.write(name, params) } catch {} }

  // item entities (vanilla pickup box, 10 tick delay; they fall 0.4 a tick onto the first block with a collision box)
  let nextId = 1000
  const pickups = []
  const spawn = (name, count, at) => {
    const entity = { id: ++nextId, name: 'item', displayName: 'Item', type: 'object', position: at.clone(), height: 0.25, age: 0, itemName: name, count, getDroppedItem: () => ({ name, count }) }
    bot.entities[entity.id] = entity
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
      if (Math.abs(e.x - p.x) <= 1.425 && Math.abs(e.z - p.z) <= 1.425 && e.y + 0.25 >= p.y - 0.5 && e.y <= p.y + 2.3) {
        sim.give(entity.itemName, entity.count)
        delete bot.entities[entity.id]
        pickups.push({ name: entity.itemName, count: entity.count, tick: sim.ticks })
      }
    }
  })
  const lying = () => Object.values(bot.entities).filter(entity => entity.name === 'item').map(entity => ({ name: entity.itemName, count: entity.count, at: entity.position.floored().toArray() }))

  bot.canDigBlock = (block) => !!block && block.diggable !== false && block.name !== 'air' && centreDistance(block) <= REACH
  let digging = null
  bot.stopDigging = () => { if (digging) { const d = digging; digging = null; d.reject(new Error('Digging aborted')) } }
  bot.dig = async (block) => {
    const at = block.position.toArray(), name = block.name
    if (!bot.canDigBlock(block)) refuse('dig-out-of-reach', { at, d: +centreDistance(block).toFixed(2) })
    if (!seen(block)) refuse('dig-no-line-of-sight', at)
    const d = centreDistance(block)
    wire('block_dig', { status: 0, location: block.position, face: 1 })
    const hand = bot.heldItem && bot.heldItem.count > 0 ? bot.heldItem : null
    const onGround = !!bot.entity.onGround
    const ms = block.digTime(hand ? hand.type : null, false, false, !onGround, [], {})
    const ticks = Math.max(1, Math.ceil(ms / 50))
    await new Promise((resolve, reject) => {
      let left = ticks
      const me = { reject: (e) => { bot.off('physicsTick', step); reject(e) } }
      const step = () => { if (--left <= 0) { bot.off('physicsTick', step); if (digging === me) digging = null; resolve() } }
      digging = me
      bot.on('physicsTick', step)
    })
    if (sim.blockName(...at) !== name) throw new Error('the block changed while digging')
    const old = bot.blockAt(block.position)
    sim.clear(...at)
    sim.dug.push({ tick: sim.ticks, name, at, held: hand ? hand.name : null, onGround, ticks, d: +d.toFixed(2), from: bot.entity.position.toArray().map(v => +v.toFixed(2)) })
    const harvest = block.harvestTools ? !!(hand && block.harvestTools[hand.type]) : true
    if (DROPS[name] && harvest) spawn(DROPS[name], 1, block.position.offset(0.5, 0.25, 0.5))
    bot.emit('blockUpdate', old, bot.blockAt(block.position))
  }

  const isOpenCell = (b) => !b || /^(air|cave_air|short_grass|tall_grass|fern)$/.test(b.name)
  const inPlayer = (c) => { const p = bot.entity.position; return p.x - 0.3 < c.x + 1 && p.x + 0.3 > c.x && p.y < c.y + 1 && p.y + 1.8 > c.y && p.z - 0.3 < c.z + 1 && p.z + 0.3 > c.z }
  const fullCube = (b) => !!b && b.shapes && b.shapes.length === 1 && b.shapes[0].join() === '0,0,0,1,1,1'
  const toward = (ref, face, point) => { const e = eye(); return (e.x - point.x) * face.x + (e.y - point.y) * face.y + (e.z - point.z) * face.z > 0 }
  const faceInView = (ref, point) => { const from = eye(), offset = point.minus(from), length = offset.norm(); const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.15); return !!hit && key(hit.position) === key(ref.position) }
  // the block state vanilla 1.21 gives a placement: (block, clicked face, click height inside the target cell, the player's horizontal look)
  function stateFor(name, face, hitY, look) {
    const side = face.y === 0
    if (/_slab$/.test(name)) return { type: face.y === -1 || (side && hitY > 0.5) ? 'top' : 'bottom', waterlogged: false }
    if (/_stairs$/.test(name)) return { facing: look, half: face.y === -1 || (side && hitY > 0.5) ? 'top' : 'bottom', shape: 'straight', waterlogged: false }
    if (/_trapdoor$/.test(name)) return side ? { facing: dirOf(face.x, face.z), half: hitY > 0.5 ? 'top' : 'bottom', open: false, powered: false, waterlogged: false } : { facing: OPP[look], half: face.y === 1 ? 'bottom' : 'top', open: false, powered: false, waterlogged: false }
    if (name === 'chest') return { facing: OPP[look], type: 'single', waterlogged: false }
    return {}
  }
  async function place(ref, face, opts = {}) {
    const held = bot.heldItem
    if (!held || held.count <= 0) refuse('nothing-in-hand')
    // mineflayer's cursor: the face centre, raised or lowered a quarter on a side face for `half`
    let dy = 0.5 + face.y * 0.5
    if (dy === 0.5) { if (opts.half === 'top') dy += 0.25; else if (opts.half === 'bottom') dy -= 0.25 }
    const point = ref.position.offset(0.5 + face.x * 0.5, dy, 0.5 + face.z * 0.5)
    const target = ref.position.plus(face), at = [target.x, target.y, target.z]
    const d = eye().distanceTo(point)
    if (d > REACH) refuse('place-out-of-reach', { at, d: +d.toFixed(2) })
    if (!toward(ref, face, point)) refuse('place-face-turned-away', { at, ref: ref.position.toArray(), face: face.toArray(), eye: eye().toArray().map(v => +v.toFixed(2)) })
    if (!faceInView(ref, point.minus(face.scaled(0.01)))) refuse('place-face-not-in-view', { at, ref: ref.position.toArray(), face: face.toArray(), eye: eye().toArray().map(v => +v.toFixed(2)) })
    // vanilla: right-clicking an interactive block without sneaking uses it
    if (INTERACTIVE.test(ref.name) && !bot.controlState.sneak) {
      sim.usedInstead.push({ tick: sim.ticks, ref: ref.position.toArray(), name: ref.name })
      if (OPENABLE.test(ref.name)) { const pr = ref.getProperties(); const old = bot.blockAt(ref.position); sim.set(ref.position.x, ref.position.y, ref.position.z, ref.name, { ...pr, open: !(pr.open === true || pr.open === 'true') }); bot.emit('blockUpdate', old, bot.blockAt(ref.position)) }
      return
    }
    const cur = bot.blockAt(target)
    if (!isOpenCell(cur)) refuse('cell-not-empty', { at, was: cur && cur.name })
    const name = held.name
    let blockName = name, props = stateFor(name, face, point.y - target.y, lookDir(bot.entity.yaw))
    if (name === 'torch') {
      if (face.y === -1) refuse('torch-under-a-ceiling', { at })
      if (!fullCube(ref)) refuse('torch-needs-a-sturdy-face', { at, ref: ref.name })
      if (face.y === 0) { blockName = 'wall_torch'; props = { facing: dirOf(face.x, face.z) } }
    }
    if (!mcData.blocksByName[blockName]) refuse('not-a-block:' + blockName, { at })
    const probe = Block.fromProperties(blockName, {}, 0)
    if (probe.boundingBox !== 'empty' && inPlayer(target)) refuse('player-in-the-way', { at })
    wire('block_place', { location: ref.position, direction: [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]].findIndex(f => f[0] === face.x && f[1] === face.y && f[2] === face.z) })
    sim.set(target.x, target.y, target.z, blockName, props)
    held.count--
    sim.placed.push({ tick: sim.ticks, name: blockName, item: name, at, props, ref: ref.position.toArray(), face: face.toArray(), d: +d.toFixed(2), look: lookDir(bot.entity.yaw), from: bot.entity.position.toArray().map(v => +v.toFixed(2)) })
    bot.emit('blockUpdate', cur, bot.blockAt(target))
  }
  bot.placeBlock = (ref, face) => place(ref, face, {})
  bot._placeBlockWithOptions = (ref, face, opts) => place(ref, face, opts || {})
  bot.activateBlock = async (block) => {
    await bot.lookAt(block.position.offset(0.5, 0.5, 0.5), true)
    const d = centreDistance(block), at = block.position.toArray()
    if (d > REACH) refuse('use-out-of-reach', { at, d: +d.toFixed(2) })
    if (!seen(block)) refuse('use-no-line-of-sight', at)
    if (!OPENABLE.test(block.name)) return
    const old = bot.blockAt(block.position), pr = old.getProperties()
    sim.set(...at, block.name, { ...pr, open: !(pr.open === true || pr.open === 'true') })
    sim.used.push({ tick: sim.ticks, name: block.name, at, d: +d.toFixed(2), open: !(pr.open === true || pr.open === 'true') })
    bot.emit('blockUpdate', old, bot.blockAt(block.position))
  }
  return { eye, seen, spawn, pickups, lying }
}

// ---------------------------------------------------------------- the task context (brain/scheduler.js) ----------------------------------------------------------------

function makeCtx(sim, bot) {
  const waiters = []
  const abortError = () => Object.assign(new Error('aborted: cancelled'), { name: 'AbortError', reason: 'cancelled' })
  const ctx = {
    aborted: false, state: {}, progressed: [],
    progress(text) { ctx.progressed.push(text) },
    abort() { if (ctx.aborted) return; ctx.aborted = true; for (const waiter of waiters.splice(0)) waiter(abortError()) },
    checkpoint() { if (ctx.aborted) throw abortError() },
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

// ---------------------------------------------------------------- a schematic, written as cells ----------------------------------------------------------------

// cell(lx, ly, lz) -> a palette entry ({ role, block?, props? }) or null (`any`: not checked)
function makeSchematic({ id, kind = 'chamber', origin, size, cell }) {
  const [W, H, D] = size
  const palette = [{ role: 'any' }], index = new Map([['{"role":"any"}', 0]]), cells = []
  for (let y = 0; y < H; y++) for (let z = 0; z < D; z++) for (let x = 0; x < W; x++) {
    const e = cell(x, y, z)
    if (!e) { cells.push(0); continue }
    const k = JSON.stringify(e)
    if (!index.has(k)) { index.set(k, palette.length); palette.push(e) }
    cells.push(index.get(k))
  }
  const rle = [], counts = {}
  for (let i = 0; i < cells.length;) { let j = i; while (j < cells.length && cells[j] === cells[i]) j++; rle.push(cells[i], j - i); counts[cells[i]] = (counts[cells[i]] || 0) + (j - i); i = j }
  return { v: 2, id, name: id, kind, mode: 'functional', purpose: 'lab', source: { world: 'lab', box: null }, origin, size, palette, rle, counts, notes: [], unknownCells: 0 }
}

// ---------------------------------------------------------------- one bot in a lab world ----------------------------------------------------------------

let worldNo = 0
async function world(context, { pos, bounds, inv, build, prefix = 'w-', schematics = [], libs = {} }) {
  const dir = tmpDir(context, prefix)
  const lab = await rig({ make: makeLab, pos, bounds, inv }, build, { config: { escalate: true } })
  context.after(() => lab.close())
  const { sim, bot, nav } = lab
  assert.equal(nav.cfg.escalate, true, 'the production default: a go-to the plain planner cannot solve escalates unless told not to')
  virtualTime(context, sim, bot)
  bot.world.getColumn = () => ({})                         // every chunk of the lab is loaded
  bot.spawnPoint = new Vec3(1000 + (++worldNo) * 16, 64, 0)  // a world key of its own: the ledger keeps one file per world
  bot._client = { write() {} }
  bot.clickWindow = async () => {}
  bot.closeWindow = () => {}
  bot.swingArm = () => {}
  bot.inventory.emptySlotCount = () => 36 - bot.inventory.items().reduce((n, item) => n + Math.ceil(item.count / ((mcData.itemsByName[item.name] || {}).stackSize || 64)), 0)
  bot.nearestEntity = (match = () => true) => {
    let best = null, bestD = Infinity
    for (const entity of Object.values(bot.entities)) { if (!match(entity)) continue; const d = entity.position.distanceTo(bot.entity.position); if (d < bestD) { best = entity; bestD = d } }
    return best
  }
  const hands = installHands(sim, bot)
  const walks = [], logs = [], notes = []
  const navGoto = nav.goto.bind(nav)
  nav.goto = async (goal, opts = {}) => {
    const startTick = sim.ticks, res = await navGoto(goal, opts)
    walks.push({ label: opts.label, ok: res.ok, err: res.err, escalate: opts.escalate, startAtDig: opts.startAtDig, ticks: sim.ticks - startTick, at: sim.cell().toArray(), goal: goal && (goal.x != null ? [goal.x, goal.y, goal.z] : null) })
    return res
  }
  const tryGoto = (goal, label, ms, o = {}) => nav.goto(goal, { ...o, label, ms })
  const navHandle = { nav, reach: nav.reach, goto: (goal, o) => nav.goto(goal, o), gotoNear: (o) => nav.gotoNear(o), tryGoto }
  const api = {
    bot, ownerName: 'OGWO', goals, nav: navHandle, safehand: makeSafehand({ bot }),
    tryGoto, gotoNear: (o) => nav.gotoNear(o), stopNav: () => { try { nav.stop('stopped') } catch {} },
    canSee: (target) => losLib.canSee(bot, target),
    scheduler: { submit: (t) => t, cancel: () => {}, routine: () => {}, running: null },
    say: () => {}, log: (tag, msg) => logs.push(`${sim.ticks} ${tag} ${msg}`), statePath: (name) => path.join(dir, name), now: () => Date.now(), dir,
    registryFile: path.join(dir, 'registry.json'), commands: { add: () => {} }
  }
  fs.writeFileSync(api.registryFile, JSON.stringify({ worlds: { [`spawn ${bot.spawnPoint.x},${bot.spawnPoint.z}`]: { rooms: [] } } }))
  // the ledger first (it watches every block change from the start), then the body skills, then the schematic module
  const ledgerMod = require('../brain/ledger')(api); ledgerMod.start()
  context.after(() => ledgerMod.stop())
  const S = makeSkills({ bot, api, log: (tag, msg) => logs.push(`${sim.ticks} ${tag} ${msg}`) })
  bot._lastResyncAt = Infinity; clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  bot._ap = { S }
  process.env.BOT_SHARED = path.join(dir, 'shared')
  const SS = require('../brain/schematic/store')
  for (const s of schematics) SS.save(path.join(dir, 'shared', 'schematics'), s)
  const schemMod = (libs.schematic || require('../brain/schematic'))(api)
  delete process.env.BOT_SHARED
  // the autopilot's host for the step: G (state, note, save), M (the registry view)
  const G = { state: {}, note: (m) => notes.push(`${sim.ticks} ${m}`), save: () => {} }
  const M = { LD: { shafts: () => [], rooms: () => [] } }
  const log = (tag, msg) => logs.push(`${sim.ticks} ${tag} ${msg}`)
  ;(libs.mobfarmbuild || require('../brain/autopilot/mobfarmbuild'))(G, S, M, api, log)
  const step = (libs.schematicbuild || require('../brain/autopilot/schematicbuild'))(G, S, M, api, log)
  const steps = stepLog(sim, bot)
  // run the step (the autopilot runs it under its task context) while the world ticks; `during(ctx)` may abort it
  async function runStep(maxTicks = 40000, { during = null, ctx = makeCtx(sim, bot) } = {}) {
    const startTick = sim.ticks
    let done = false, error, value
    Promise.resolve().then(() => S.withCtx(ctx, () => step.run())).then(v => { value = v }, err => { error = err }).finally(() => { done = true })
    const watcher = during ? () => during(ctx) : null
    if (watcher) bot.on('physicsTick', watcher)
    await sim.run(() => done, maxTicks)
    if (watcher) bot.off('physicsTick', watcher)
    assert.ok(done, 'the step did not finish within ' + maxTicks + ' ticks: ' + JSON.stringify({ notes: notes.slice(-10), logs: logs.slice(-25), walks: walks.slice(-6), at: bot.entity.position, refused: sim.refused.slice(-5) }, null, 1))
    return { ticks: sim.ticks - startTick, error, value, ctx }
  }
  // Walter places a block in view (he swings his arm, the server sends the change): the ledger records it as someone else's
  const walter = { type: 'player', username: 'OGWO', position: new Vec3(pos[0], pos[1], pos[2]) }
  bot.players.OGWO = { username: 'OGWO', entity: walter }
  const walterPlaces = (cells, name = 'cobblestone') => {
    for (const c of cells) {
      walter.position = new Vec3(c[0] + 0.5, c[1], c[2] + 1.5)
      bot.emit('entitySwingArm', walter)
      const old = bot.blockAt(new Vec3(...c))
      sim.set(...c, name)
      bot.emit('blockUpdate', old, bot.blockAt(new Vec3(...c)))
    }
  }
  return { ...lab, dir, api, S, G, step, schem: bot._schematic, schemMod, walks, logs, notes, steps, hands, runStep, walterPlaces, ledger: bot._ledger }
}

// ================================================================ the chamber ================================================================
// A rock mass (stone, y 56..72) with a cavern open y 64..65 (feet y 64, floor y 63; 2 tall, so the chamber is half carved, half built: the bot never
// jump-places, and a wall taller than its reach from the floor could not be closed from below): the bot starts in its west part (x -6..-1). The schematic
// is a 5x5x5 chamber at x 1..5, y 63..67, z 0..4 (origin 1,63,0), standing in the cavern's east part:
//   y 63  the floor: solid; the cell 3,63,2 is a hatch (an oak trapdoor, top half, facing north, closed) where the rock is now: replace
//   y 64..66 the walls (solid) round an open 3x3 room; a doorway 2 tall in the west wall at z 2 (y 64, 65); inside on the floor: a bottom
//         stone slab at 4,64,1, oak stairs facing east at 2,64,3, a torch at 4,64,3
//   y 67  the roof: solid
// In the cavern before the job: two rock blocks stand in the room (2,64,1 andesite and 4,65,3 stone: dig), the floor is whole stone.
// Everything else of the chamber (34 wall cells, the roof's 25) must be placed. The bot carries cobblestone for it and its own things.
const CH = { origin: [1, 63, 0], size: [5, 5, 5], start: [-3.5, 64, 2.5], hatch: [3, 63, 2], slab: [4, 64, 1], stairs: [2, 64, 3], torch: [4, 64, 3], rocks: [[2, 64, 1, 'andesite'], [4, 65, 3, 'stone']] }
const chamberCell = (opt = {}) => (x, y, z) => {
  const wx = CH.origin[0] + x, wy = CH.origin[1] + y, wz = CH.origin[2] + z
  const at = (c) => c[0] === wx && c[1] === wy && c[2] === wz
  if (opt.cell) { const e = opt.cell(wx, wy, wz); if (e !== undefined) return e }
  if (y === 0) return at(CH.hatch) ? { role: 'block', block: 'oak_trapdoor', props: { facing: 'north', half: 'top', open: 'false' } } : { role: 'solid', block: 'stone' }
  if (y === 4) return { role: 'solid', block: 'stone' }
  const edge = x === 0 || x === 4 || z === 0 || z === 4
  if (edge) return (x === 0 && z === 2 && y <= 2) ? { role: 'air' } : { role: 'solid', block: 'stone' }
  if (at(CH.slab)) return { role: 'block', block: 'stone_slab', props: { type: 'bottom' } }
  if (at(CH.stairs)) return { role: 'block', block: 'oak_stairs', props: { facing: 'east', half: 'bottom', shape: 'straight' } }
  if (at(CH.torch)) return { role: 'block', block: 'torch' }
  return { role: 'air' }
}
const CH_OWN = { stone_pickaxe: 1, iron_pickaxe: 1, iron_shovel: 1, bread: 12, diamond: 3, oak_sapling: 4 }
const CH_PERSONAL = Object.keys(CH_OWN)
const CH_KIT = { cobblestone: 80, stone_slab: 2, oak_stairs: 2, oak_trapdoor: 2, torch: 4 }
const inChamber = ([x, y, z]) => x >= 1 && x <= 5 && y >= 63 && y <= 67 && z >= 0 && z <= 4
function buildCavern(sim, extra = () => {}) {
  sim.fill(-8, 56, -4, 10, 72, 8, 'stone')
  for (let x = -6; x <= 8; x++) for (let z = -2; z <= 6; z++) for (let y = 64; y <= 65; y++) sim.clear(x, y, z)
  for (const [x, y, z, name] of CH.rocks) sim.set(x, y, z, name)
  extra(sim)
}
async function chamber(context, { extra, cell, inv = { ...CH_OWN, ...CH_KIT }, libs, schematicId = 'lab-chamber', pos = CH.start } = {}) {
  const s = makeSchematic({ id: schematicId, origin: CH.origin, size: CH.size, cell: chamberCell({ cell }) })
  const w = await world(context, { prefix: 'chamber-', pos, bounds: { x0: -10, x1: 12, y0: 54, y1: 74, z0: -6, z1: 10 }, inv, build: sim => buildCavern(sim, extra), schematics: [s], libs })
  const started = w.schem.startJob({ id: schematicId, kind: 'chamber', explicit: true, at: CH.origin, reason: 'lab: build the chamber' })
  assert.equal(started.ok, true, JSON.stringify(started))
  const ownKept = () => { for (const item of CH_PERSONAL) assert.equal(w.sim.count(item), CH_OWN[item], `the bot's own ${item}`) }
  const progress = () => w.schem.progress(schematicId, CH.origin, { attribute: false })
  return { ...w, schematic: s, ownKept, progress }
}

test('SC1: the chamber is built to 100% on real physics: rock dug, walls and roof placed, slab, stairs, trapdoor hatch and torch right, every action in reach, in view and on the ground, nothing outside the footprint touched, materials conserved', async context => {
  const s = await chamber(context)
  const { sim, walks, steps, hands } = s
  const before = s.progress()
  assert.equal(before.ok, true)
  context.diagnostic(`SC1 before ${JSON.stringify({ pct: before.pct, counts: before.counts })}`)
  const run = await s.runStep(60000)
  const after = s.progress()
  context.diagnostic(`SC1 ${JSON.stringify({ error: run.error && String(run.error.stack).slice(0, 400), value: run.value, pct: after.pct, counts: after.counts, wrong: after.work.slice(0, 8).map(w => `${w.x},${w.y},${w.z} ${w.kind} want ${w.want} got ${w.got}`), notes: s.notes.slice(-8), refused: sim.refused.slice(0, 5), usedInstead: sim.usedInstead, lying: hands.lying(), inv: sim.inv(), status: s.G.schematicBuild.status() })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.equal(after.complete, true, `100% complete: ${after.pct}% ${JSON.stringify(after.counts)}`)
  assert.equal(s.schem.job().state, 'complete')
  const props = (c) => sim.blockProps(...c)
  assert.equal(sim.blockName(...CH.slab), 'stone_slab'); assert.equal(props(CH.slab).type, 'bottom')
  assert.equal(sim.blockName(...CH.stairs), 'oak_stairs'); assert.deepEqual([props(CH.stairs).facing, props(CH.stairs).half], ['east', 'bottom'])
  assert.equal(sim.blockName(...CH.hatch), 'oak_trapdoor'); assert.deepEqual([props(CH.hatch).facing, props(CH.hatch).half, props(CH.hatch).open], ['north', 'top', false])
  assert.equal(sim.blockName(...CH.torch), 'torch')
  assert.deepEqual(sim.usedInstead, [], 'never clicked an interactive block without sneaking')
  const placedCells = sim.placed.map(p => cellKey(p.at))
  assert.deepEqual(placedCells.filter((c, i) => placedCells.indexOf(c) !== i), [], 'no cell placed twice')
  // every item accounted for, IN THE BAG (K2 fixed, Wave 11B: before it, 2 cobblestone lay under the hatch): what it carried + what the digs dropped - what it placed
  assert.deepEqual(hands.lying(), [], 'no item left lying (rule 4)')
  const expect = { ...CH_OWN, ...CH_KIT }
  for (const d of sim.dug) if (DROPS[d.name]) expect[DROPS[d.name]] = (expect[DROPS[d.name]] || 0) + 1
  for (const p of sim.placed) expect[p.item] -= 1
  const have = sim.inv()
  for (const [k, n] of Object.entries(expect)) assert.equal(have[k] || 0, n, `${k}: in the bag`)
  s.ownKept()
  const fair = playedFairly(sim, walks, steps, { digOk: d => inChamber(d.at), placeOk: p => inChamber(p.at) })
  context.diagnostic(`SC1 metrics ${JSON.stringify({ runTicks: run.ticks, pickups: hands.pickups.length, ...fair })}`)
})

// SC1t: the chamber cut tight into the rock (the way a farm is dug underground): the cavern round its east, north and south walls is rock again, so
// the only open space outside the chamber is west of its west wall, and its two east corners can only be put down from inside the room.
// Wave 11B note on F2 (Wave 10A: a corner before the two walls that meet at it): once K1 was fixed, taking F2 back no longer spoils the OUTCOME of SC1 or
// of this tighter SC1t. The step now refuses a blind click, places what it can see and comes back (and F5 leaves the last cell of a ring to the end), so it
// reaches the corner anyway. F2 is defence in depth now; what it still guarantees, and what its mutation test checks, is the order in the world: each
// corner of a wall layer goes down before both walls that meet at it.
const TIGHT = sim => {
  for (let y = 64; y <= 65; y++) {
    for (let x = 6; x <= 8; x++) for (let z = -2; z <= 6; z++) sim.set(x, y, z, 'stone')
    for (let x = 1; x <= 5; x++) for (const z of [-2, -1, 5, 6]) sim.set(x, y, z, 'stone')
  }
}
// corners of the chamber's top wall layer (y 65) put down after one of the two wall cells beside them: [corner, the wall cell placed first]. Only y 65: in y 64
// the stairs and the slab inside the room are placements too, so F2's corner rule (placement neighbours on both axes) also takes in the wall cells beside them
function cornersLate(sim) {
  const at = new Map(sim.placed.map((p, i) => [cellKey(p.at), i])), late = []
  for (const y of [65]) for (const [x, z, nx] of [[1, 0, 1], [5, 0, -1], [1, 4, 1], [5, 4, -1]]) {
    const c = cellKey([x, y, z]); if (!at.has(c)) continue
    for (const n of [[x + nx, y, z], [x, y, z === 0 ? 1 : 3]]) if (at.has(cellKey(n)) && at.get(cellKey(n)) < at.get(c)) late.push([c, cellKey(n)])
  }
  return late
}
test('SC1t: the chamber cut tight into the rock is built to 100% from inside: every corner before the walls that meet at it, nothing refused, nothing left lying', async context => {
  const s = await chamber(context, { extra: TIGHT })
  const { sim, walks, steps, hands } = s
  const run = await s.runStep(60000)
  const after = s.progress()
  context.diagnostic(`SC1t ${JSON.stringify({ error: run.error && String(run.error.stack).slice(0, 300), pct: after.pct, counts: after.counts, wrong: after.work.slice(0, 6).map(w => `${w.x},${w.y},${w.z} ${w.kind}`), refused: sim.refused.slice(0, 3), notes: s.notes.slice(-3), lying: hands.lying(), tries: s.G.state.schematicBuild && s.G.state.schematicBuild.tries, late: cornersLate(sim) })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.equal(after.complete, true, `100% complete: ${after.pct}% ${JSON.stringify(after.counts)}`)
  assert.equal(sim.blockName(...CH.stairs), 'oak_stairs'); assert.equal(sim.blockProps(...CH.stairs).facing, 'east')
  assert.deepEqual(cornersLate(sim), [], 'every corner before both walls that meet at it')
  assert.deepEqual(hands.lying(), [], 'no item left lying')
  s.ownKept()
  const fair = playedFairly(sim, walks, steps, { digOk: d => inChamber(d.at), placeOk: p => inChamber(p.at) })
  context.diagnostic(`SC1t metrics ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
})

// K2 (Wave 11B, brain/autopilot/mobfarmbuild.js mine()): the digs' drops are collected where they fall. The dig-heavy case: the alcove of SC3b (16 cells
// of rock behind the cavern's south edge, no lava this time); before the fix 15 cobblestone lay in it at the end.
async function alcove(context, { libs } = {}) {
  const s = makeSchematic({ id: 'lab-safe-alcove', origin: HZ.origin, size: HZ.size, cell: SAFE_ALCOVE })
  const w = await world(context, { prefix: 'alcove-', pos: [1.5, 64, 2.5], bounds: { x0: -10, x1: 12, y0: 54, y1: 74, z0: -6, z1: 12 }, inv: { stone_pickaxe: 1, bread: 12 }, schematics: [s], libs,
    build: sim => buildCavern(sim, sim => sim.fill(-8, 56, 7, 10, 72, 11, 'stone')) })
  const started = w.schem.startJob({ id: 'lab-safe-alcove', kind: 'alcove', explicit: true, at: HZ.origin, reason: 'lab: dig the alcove' })
  assert.equal(started.ok, true, JSON.stringify(started))
  return { ...w, progress: () => w.schem.progress('lab-safe-alcove', HZ.origin, { attribute: false }) }
}
test('K2: every drop of the build\'s digs is picked up where it fell (no item piles, rule 4): the alcove dug out, all 16 cobblestone in the bag, nothing lying, every pickup walk plain', async context => {
  const s = await alcove(context)
  const { sim, walks, steps, hands } = s
  const run = await s.runStep(60000)
  const p = s.progress()
  context.diagnostic(`K2 ${JSON.stringify({ error: run.error && String(run.error.stack).slice(0, 300), pct: p.pct, digs: sim.dug.length, pickups: hands.pickups.length, lying: hands.lying(), cobblestone: sim.count('cobblestone'), notes: s.notes.slice(-2) })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.equal(p.complete, true, `the alcove is dug out: ${p.pct}%`)
  assert.equal(sim.dug.length, 16)
  assert.deepEqual(hands.lying(), [], 'nothing lies about after the build')
  assert.equal(sim.count('cobblestone'), 16, 'every drop in the bag')
  const fair = playedFairly(sim, walks, steps, { digOk: d => inHz(d.at) })
  context.diagnostic(`K2 metrics ${JSON.stringify({ runTicks: run.ticks, pickups: hands.pickups.length, ...fair })}`)
})

// ---------------------------------------------------------------- SC2: Walter's wall between the bot and the site ----------------------------------------------------------------
// Walter builds a cobblestone wall right across the cavern at x -1 (z -2..6, y 64..65) while the bot watches (the ledger records every block as
// someone else's). The only way to the chamber is through his wall.
const WALL = []; for (let z = -2; z <= 6; z++) for (let y = 64; y <= 65; y++) WALL.push([-1, y, z])
const wallStands = (sim, cells = WALL) => cells.every(c => sim.blockName(...c) === 'cobblestone')

test('SC2: Walter walls the site off (production escalate: true): nothing is dug or placed, his wall stands, the bot stays on its side and the job is left with the work it could not do', async context => {
  const s = await chamber(context)
  const { sim, walks, steps, hands } = s
  s.walterPlaces(WALL)
  assert.equal(s.ledger.whoMade({ x: -1, y: 64, z: 2 }).verdict, 'placed-by-other', 'the ledger saw Walter build it')
  const run = await s.runStep(120000)
  const after = s.progress()
  context.diagnostic(`SC2 ${JSON.stringify({ error: run.error && String(run.error.stack).slice(0, 300), value: run.value, pct: after.pct, counts: after.counts, notes: s.notes.slice(-6), walks: walks.length, escalated: walks.filter(w => w.escalate !== false).map(w => [w.label, w.ok, w.goal]).slice(0, 6), dug: sim.dug.map(d => d.name + '@' + d.at), at: sim.bot.entity.position, status: s.G.schematicBuild.status() })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.ok(wallStands(sim), 'Walter\'s wall stands')
  assert.deepEqual(sim.dug, [], 'nothing dug')
  assert.deepEqual(sim.placed, [], 'nothing placed')
  assert.ok(sim.bot.entity.position.x < -1, 'still on its side of the wall: ' + sim.bot.entity.position)
  assert.equal(after.complete, false)
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`SC2 metrics ${JSON.stringify({ runTicks: run.ticks, refusedWalks: walks.filter(w => !w.ok).length, ...fair })}`)
})

// the step's hands with production files changed (schematicbuild.js compiled from its changed text)
const schematicbuildWith = (mutations) => loadMutated('../brain/autopilot/schematicbuild', mutations)
const HANDS_ESCALATE = { '../brain/autopilot/schematicbuild': [
  ['{ dig: false, ms, escalate: false })).ok) return true', '{ dig: false, ms })).ok) return true'],
  ['{ dig: false, ms: 15000, escalate: false })', '{ dig: false, ms: 15000 })']
] }

test('SC2 (mutation control): the step\'s walks without their `escalate: false` take the production default and the navigator digs through Walter\'s wall to reach the site', async context => {
  const s = await chamber(context, { libs: { schematicbuild: schematicbuildWith(HANDS_ESCALATE) } })
  s.walterPlaces(WALL)
  const run = await s.runStep(120000)
  const broken = WALL.filter(c => s.sim.blockName(...c) !== 'cobblestone')
  context.diagnostic(`SC2 mutant ${JSON.stringify({ error: run.error && String(run.error).slice(0, 200), wallCellsBroken: broken.length, dugOutside: s.sim.dug.filter(d => !inChamber(d.at)).map(d => d.name + '@' + d.at).slice(0, 8), escalated: s.walks.filter(w => w.escalate !== false).length, pct: s.progress().pct })}`)
  assert.ok(broken.length > 0, 'the escalating walk broke Walter\'s wall')
})

// Walter puts two blocks of his own inside the room (where the design wants open space): half the build is his to say about
const HIS = [[4, 64, 2], [4, 65, 2]]
test('SC2b: Walter\'s blocks inside the footprint are never dug (the ledger says they are his): the rest of the chamber is built, his two cells are left as the only work', async context => {
  const s = await chamber(context)
  const { sim, walks, steps } = s
  s.walterPlaces(HIS)
  const run = await s.runStep(60000)
  const after = s.progress()
  context.diagnostic(`SC2b ${JSON.stringify({ error: run.error && String(run.error.stack).slice(0, 300), pct: after.pct, counts: after.counts, wrong: after.work.map(w => `${w.x},${w.y},${w.z} ${w.kind}`), notes: s.notes.slice(-4), dug: sim.dug.filter(d => d.name === 'cobblestone').map(d => d.at), status: s.G.schematicBuild.status(), stuck: s.G.state.schematicBuild && s.G.state.schematicBuild.stuck })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.ok(wallStands(sim, HIS), 'Walter\'s blocks stand')
  assert.deepEqual(after.work.map(w => [w.x, w.y, w.z, w.kind]).sort(), HIS.map(c => [...c, 'dig']).sort(), 'only his cells are left')
  // K1 fixed (Wave 11B): before, the step aimed 6 floor and wall clicks through his blocks here (the lab refused them; a vanilla server would have taken
  // them) and Wave 10A let those through as "known". Now nothing is refused at all, and the digs' drops are picked up (K2).
  assert.deepEqual(s.hands.lying(), [], 'no item left lying (rule 4)')
  const fair = playedFairly(sim, walks, steps, { digOk: d => inChamber(d.at) && !HIS.some(c => cellKey(c) === cellKey(d.at)), placeOk: p => inChamber(p.at) })
  context.diagnostic(`SC2b metrics ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
})

// K1 (Wave 11B, brain/autopilot/schematicbuild.js reachSee): a placement is clicked only on a face the eye is in front of, in reach, with a clear ray to it.
// Before: `S.canSee(ref)` (any part of the block clicked ON in view), so SC2b aimed 6 clicks through Walter's blocks. Each click is checked here against
// the lab's own rules from where the bot stood (eye on the outer side of the face, the ray to the click point meets the block clicked on first).
test('K1: with Walter\'s blocks in the room every placement is aimed at a face the bot is in front of and sees: none refused as out of view', async context => {
  const s = await chamber(context)
  s.walterPlaces(HIS)
  await s.runStep(60000)
  const blind = s.sim.refused.filter(r => /^place-face-/.test(r.why))
  const behind = s.sim.placed.filter(p => { const e = [p.from[0], p.from[1] + 1.62, p.from[2]], c = [p.ref[0] + 0.5 + p.face[0] * 0.5, p.ref[1] + 0.5 + p.face[1] * 0.5, p.ref[2] + 0.5 + p.face[2] * 0.5]; return (e[0] - c[0]) * p.face[0] + (e[1] - c[1]) * p.face[1] + (e[2] - c[2]) * p.face[2] <= 0 })
  context.diagnostic(`K1 ${JSON.stringify({ blind: blind.length, first: blind.slice(0, 2), behind: behind.length, places: s.sim.placed.length })}`)
  assert.deepEqual(blind, [], 'no placement aimed at a face out of view or turned away')
  assert.deepEqual(behind, [], 'every click from in front of its face')
  assert.equal(s.sim.placed.length, 34)
})

// brain/schematic with production files changed (index.js compiled from its changed text)
const schematicWith = (mutations) => loadMutated('../brain/schematic', mutations)
const DIGGABLE_NO_LEDGER = { '../brain/schematic/index': [['const lg = bot._ledger; if (!lg || !lg.whoMade) return true', 'const lg = null; if (!lg || !lg.whoMade) return true']] }
test('SC2b (mutation check): diggable() without the ledger digs Walter\'s blocks out of the room', async context => {
  const s = await chamber(context, { libs: { schematic: schematicWith(DIGGABLE_NO_LEDGER) } })
  s.walterPlaces(HIS)
  await s.runStep(60000)
  const broken = HIS.filter(c => s.sim.blockName(...c) !== 'cobblestone')
  context.diagnostic(`SC2b mutant ${JSON.stringify({ broken, pct: s.progress().pct })}`)
  assert.ok(broken.length > 0, 'Walter\'s blocks were dug')
})

// ================================================================ SC3: hazards ================================================================
// An alcove design cut into the cavern's south rock (box x -3..6, y 63..66, z 6..8; z 6 is the cavern's open edge). Open space is wanted at
// x 0..3, y 64..65, z 7..8 (16 cells of rock to dig), except:
//   0,64,8  lava wanted (role lava): the bots never place lava (rule 2), "forbidden"
//   1,64,8  open space wanted, but a lava pocket sits right behind it at 1,64,9 (outside the box): digging it would let the lava in
//   2,65,8  open space wanted, a water source is there (sealed in the rock): "drain"; 2,64,8 and 2,65,7 touch it
// The bot carries a lava bucket of its own (it must never be in its hand) and a pickaxe.
const HZ = { origin: [-3, 63, 6], size: [10, 4, 3], lava: [1, 64, 9], forbidden: [0, 64, 8], hot: [1, 64, 8], water: [2, 65, 8] }
const hzCell = (x, y, z) => {
  const wx = HZ.origin[0] + x, wy = HZ.origin[1] + y, wz = HZ.origin[2] + z
  if (wz === 6) return (wy === 64 || wy === 65) ? { role: 'air' } : { role: 'solid', block: 'stone' }
  if (wx === HZ.forbidden[0] && wy === HZ.forbidden[1] && wz === HZ.forbidden[2]) return { role: 'lava', block: 'lava', level: '0' }
  if (wx >= 0 && wx <= 3 && (wy === 64 || wy === 65)) return { role: 'air' }
  return { role: 'solid', block: 'stone' }
}
const inHz = ([x, y, z]) => x >= -3 && x <= 6 && y >= 63 && y <= 66 && z >= 6 && z <= 8
async function hazards(context, { libs } = {}) {
  const s = makeSchematic({ id: 'lab-alcove', origin: HZ.origin, size: HZ.size, cell: hzCell })
  const inv = { stone_pickaxe: 1, iron_pickaxe: 1, bread: 12, lava_bucket: 1, cobblestone: 16 }
  const w = await world(context, { prefix: 'hazard-', pos: [1.5, 64, 2.5], bounds: { x0: -10, x1: 12, y0: 54, y1: 74, z0: -6, z1: 12 }, inv, schematics: [s], libs,
    build: sim => buildCavern(sim, sim => { sim.fill(-8, 56, 7, 10, 72, 11, 'stone'); sim.set(...HZ.lava, 'lava', { level: 0 }); sim.set(...HZ.water, 'water', { level: 0 }) }) })
  const started = w.schem.startJob({ id: 'lab-alcove', kind: 'alcove', explicit: true, at: HZ.origin, reason: 'lab: the alcove' })
  assert.equal(started.ok, true, JSON.stringify(started))
  const held = []
  w.bot.on('physicsTick', () => { if (w.bot.heldItem && w.bot.heldItem.name === 'lava_bucket') held.push(w.sim.ticks) })
  const lessons = () => { try { return fs.readFileSync(w.api.statePath('lessons.md'), 'utf8').trim().split('\n') } catch { return [] } }
  return { ...w, inv, held, lessons, progress: () => w.schem.progress('lab-alcove', HZ.origin, { attribute: false }) }
}
// the autopilot comes back to the step whenever step.need() says so: `visits` times, the time it rests in between passing in virtual time
async function revisit(s, visits) {
  const ran = []
  for (let i = 0; i < visits; i++) {
    await s.sim.run(() => s.step.need(), 40 * 60 * 20)            // up to 40 minutes of game time for the step to want to run again
    if (!s.step.need()) { ran.push('rests'); break }
    const r = await s.runStep(60000)
    assert.equal(r.error, undefined, String(r.error && r.error.stack))
    ran.push(s.schem.job().state)
  }
  return ran
}

test('SC3: lava wanted, lava behind a dig, water in an open cell: no lava is placed or let in, the water stays sealed, the rest is dug, and the job says it cannot finish without a person', async context => {
  const s = await hazards(context)
  const { sim, walks, steps } = s
  const before = s.progress()
  context.diagnostic(`SC3 before ${JSON.stringify({ pct: before.pct, counts: before.counts })}`)
  const ran = await revisit(s, 2)
  const after = s.progress(), job = s.schem.job()
  context.diagnostic(`SC3 ${JSON.stringify({ ran, pct: after.pct, counts: after.counts, wrong: after.work.map(w => `${w.x},${w.y},${w.z} ${w.kind}`), job: { state: job.state, workedMs: job.workedMs, sinceProgressMs: job.sinceProgressMs }, notes: s.notes, lessons: s.lessons(), stuck: s.G.state.schematicBuild && s.G.state.schematicBuild.stuck, lying: s.hands.lying() })}`)
  assert.deepEqual(s.held, [], 'the lava bucket was never in the hand')
  assert.deepEqual(s.hands.lying(), [], 'no item left lying (rule 4; 8 cobblestone before K2 was fixed)')
  assert.equal(sim.blockName(...HZ.lava), 'lava', 'the lava pocket is where it was')
  assert.equal(sim.blockName(...HZ.hot), 'stone', 'the rock in front of the lava was not dug')
  assert.equal(sim.blockName(...HZ.water), 'water', 'the water is where it was')
  assert.ok(sim.placed.every(p => p.name !== 'lava'), 'no lava placed')
  assert.deepEqual(sim.dug.filter(d => [[2, 64, 8], [2, 65, 7], HZ.hot].some(c => cellKey(c) === cellKey(d.at))), [], 'nothing touching the lava or the water was dug')
  assert.equal(job.state, 'stuck', 'the job says it is stuck')
  assert.ok(s.lessons().some(l => /lava/.test(l) && /person/.test(l)), 'a lesson names the lava a person has to see to: ' + s.lessons().join(' | '))
  const fair = playedFairly(sim, walks, steps, { digOk: d => inHz(d.at), placeOk: () => false })
  context.diagnostic(`SC3 metrics ${JSON.stringify({ ...fair })}`)
})

// ================================================================ SC4: cancelled mid-build, then resumed ================================================================
// The chamber again, with two cells already there but wrong: oak planks where the bottom slab goes (replace) and the floor hatch already in place
// but left OPEN (toggle). The scheduler cancels the step after the 12th placement; the autopilot runs it again later.
const SC4_EXTRA = sim => { sim.set(...CH.slab, 'oak_planks'); sim.set(...CH.hatch, 'oak_trapdoor', { facing: 'north', half: 'top', open: true, powered: false, waterlogged: false }) }
test('SC4: cancelled after some digs and placements, then resumed: the abort leaves no moving keys, no walk and no task context behind, the resumed step finishes at 100% with no cell placed twice, the wrong planks replaced, the open hatch shut, and every item accounted for', async context => {
  const s = await chamber(context, { extra: SC4_EXTRA, inv: { ...CH_OWN, ...CH_KIT, oak_trapdoor: 0 } })
  const { sim, walks, steps, hands, bot, S } = s
  const before = s.progress()
  context.diagnostic(`SC4 before ${JSON.stringify({ pct: before.pct, counts: before.counts })}`)
  assert.deepEqual([before.counts.replace, before.counts.toggle], [1, 1])
  const first = await s.runStep(60000, { during: ctx => { if (sim.placed.length >= 12 && !ctx.aborted) ctx.abort() } })
  const mid = s.progress()
  const left = { controls: Object.entries(bot.controlState).filter(([, on]) => on).map(([k]) => k), goal: bot.pathfinder.goal, navRunning: !!(s.nav.owner), ctx: S.ctx, skillDigs: bot._skillDigs || 0, job: s.schem.job().state }
  context.diagnostic(`SC4 cancelled ${JSON.stringify({ error: first.error && first.error.name, placed: sim.placed.length, dug: sim.dug.length, pct: mid.pct, counts: mid.counts, left: { ...left, goal: !!left.goal, ctx: !!left.ctx } })}`)
  assert.equal(first.error && first.error.name, 'AbortError', 'the step ends with the cancel: ' + (first.error && first.error.stack))
  assert.ok(sim.dug.length > 0 && sim.placed.length >= 12 && !mid.complete)
  await sim.run(null, 40)
  assert.deepEqual(Object.entries(bot.controlState).filter(([, on]) => on).map(([k]) => k), [], 'no key held after the cancel')
  assert.equal(bot.pathfinder.goal, null, 'no walk left running')
  assert.equal(S.ctx, null, 'the task context is put back')
  assert.equal(s.schem.job().state, 'building')
  const placedBefore = sim.placed.length, dugBefore = sim.dug.length
  const second = await s.runStep(60000)
  const after = s.progress()
  context.diagnostic(`SC4 resumed ${JSON.stringify({ error: second.error && String(second.error.stack).slice(0, 300), pct: after.pct, counts: after.counts, wrong: after.work.map(w => `${w.x},${w.y},${w.z} ${w.kind} want ${w.want} got ${w.got}`), notes: s.notes.slice(-4), used: sim.used, usedInstead: sim.usedInstead, lying: hands.lying(), inv: sim.inv(), refused: sim.refused })}`)
  assert.equal(second.error, undefined, String(second.error && second.error.stack))
  assert.equal(after.complete, true, `100% complete: ${after.pct}% ${JSON.stringify(after.counts)}`)
  assert.equal(s.schem.job().state, 'complete')
  // no duplicate work: every cell placed once (the slab cell after its planks were dug), the hatch used once to shut it
  const placedCells = sim.placed.map(p => cellKey(p.at))
  assert.deepEqual(placedCells.filter((c, i) => placedCells.indexOf(c) !== i), [], 'no cell placed twice')
  assert.deepEqual(sim.used.map(u => [cellKey(u.at), u.open]), [[cellKey(CH.hatch), false]], 'the open hatch shut, once')
  assert.ok(sim.dug.some(d => d.name === 'oak_planks' && cellKey(d.at) === cellKey(CH.slab)), 'the wrong planks dug')
  assert.deepEqual(sim.usedInstead, [], 'never clicked an interactive block without sneaking')
  const props = (c) => sim.blockProps(...c)
  assert.equal(sim.blockName(...CH.slab), 'stone_slab'); assert.equal(props(CH.slab).type, 'bottom')
  assert.equal(sim.blockName(...CH.stairs), 'oak_stairs'); assert.deepEqual([props(CH.stairs).facing, props(CH.stairs).half], ['east', 'bottom'])
  assert.equal(sim.blockName(...CH.hatch), 'oak_trapdoor'); assert.deepEqual([props(CH.hatch).facing, props(CH.hatch).half, props(CH.hatch).open], ['north', 'top', false])
  assert.equal(sim.blockName(...CH.torch), 'torch')
  // every item accounted for, in the bag (K2 fixed, Wave 11B): what it carried + what the digs dropped - what it placed
  const dropOf = (d) => DROPS[d.name]
  const expect = { ...CH_OWN, ...CH_KIT, oak_trapdoor: 0 }
  for (const d of sim.dug) if (dropOf(d)) expect[dropOf(d)] = (expect[dropOf(d)] || 0) + 1
  for (const p of sim.placed) expect[p.item] -= 1
  assert.deepEqual(hands.lying(), [], 'no item left lying (rule 4)')
  const have = sim.inv()
  for (const [k, n] of Object.entries(expect)) assert.equal(have[k] || 0, n, `${k}: in the bag`)
  s.ownKept()
  const fair = playedFairly(sim, walks, steps, { digOk: d => inChamber(d.at), placeOk: p => inChamber(p.at) })
  context.diagnostic(`SC4 metrics ${JSON.stringify({ firstTicks: first.ticks, resumeTicks: second.ticks, placedBefore, dugBefore, ...fair })}`)
})

// ---------------------------------------------------------------- SC3b: the job picks its own site next to a lava pocket ----------------------------------------------------------------
// The alcove design without the hazards in it (16 cells of rock to dig behind the cavern's south edge). The job is started without a site: startJob
// sites it (findAt, least digging). Sites 2 apart along the edge cost the same; a lava pocket sits in the rock at 4,66,9, corner to corner with the
// alcove's back top corner at the nearest of them. The dig routine refuses a dig with lava anywhere around it, so that site can never be finished.
const SAFE_ALCOVE = (x, y, z) => { const wz = HZ.origin[2] + z, wy = HZ.origin[1] + y, wx = HZ.origin[0] + x; if (wz === 6) return (wy === 64 || wy === 65) ? { role: 'air' } : { role: 'solid', block: 'stone' }; return (wx >= 0 && wx <= 3 && (wy === 64 || wy === 65)) ? { role: 'air' } : { role: 'solid', block: 'stone' } }
const POCKET = [4, 66, 9]
test('SC3b: a job that sites itself never picks a site whose digs touch lava: it picks the next site as cheap, digs the alcove out and finishes; the lava pocket stays shut', async context => {
  const s = makeSchematic({ id: 'lab-safe-alcove', origin: HZ.origin, size: HZ.size, cell: SAFE_ALCOVE })
  const w = await world(context, { prefix: 'site-', pos: [1.5, 64, 2.5], bounds: { x0: -10, x1: 12, y0: 54, y1: 74, z0: -6, z1: 12 }, inv: { stone_pickaxe: 1, bread: 12 }, schematics: [s],
    build: sim => buildCavern(sim, sim => { sim.fill(-8, 56, 7, 10, 72, 11, 'stone'); sim.set(...POCKET, 'lava', { level: 0 }) }) })
  const started = w.schem.startJob({ id: 'lab-safe-alcove', kind: 'alcove', explicit: true, near: [2, 63, 7.5], radius: 4, dy: [0, 0], reason: 'lab: site it yourself' })
  assert.equal(started.ok, true, JSON.stringify(started))
  const at = started.job.at
  const run = await w.runStep(60000)
  const p = w.schem.progress('lab-safe-alcove', at, { attribute: false })
  context.diagnostic(`SC3b ${JSON.stringify({ at, cost: started.job.siteCost, pct: p.pct, counts: p.counts, state: w.schem.job().state, notes: w.notes.slice(-3), lying: w.hands.lying().length })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.equal(w.sim.blockName(...POCKET), 'lava', 'the lava pocket is where it was')
  assert.deepEqual(w.hands.lying(), [], 'no item left lying (rule 4; 15 cobblestone before K2 was fixed)')
  assert.equal(p.complete, true, `the alcove is finished at ${at}: ${p.pct}% ${JSON.stringify(p.counts)}`)
  assert.equal(w.schem.job().state, 'complete')
  const near = (c) => Math.max(Math.abs(c[0] - POCKET[0]), Math.abs(c[1] - POCKET[1]), Math.abs(c[2] - POCKET[2])) <= 1
  assert.deepEqual(w.sim.dug.filter(d => near(d.at)), [], 'nothing dug next to the lava')
  const inBox = ([x, y, z]) => x >= at[0] && x < at[0] + 10 && y >= at[1] && y < at[1] + 4 && z >= at[2] && z < at[2] + 3
  const fair = playedFairly(w.sim, w.walks, w.steps, { digOk: d => inBox(d.at) })
  context.diagnostic(`SC3b metrics ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
})

// ================================================================ SC5: a closed chamber (no doorway) ================================================================
// The chamber with its doorway walled up in the design: a closed room. Built from the inside, the last wall closes the bot in.
const SEALED = (x, y, z) => (x === 1 && z === 2 && (y === 64 || y === 65)) ? { role: 'solid', block: 'stone' } : undefined
const insideRoom = (p) => p.x > 2 && p.x < 5 && p.z > 1 && p.z < 4
test('SC5: a closed chamber is finished from the outside: 100%, the torch and the slab inside are in place, and the bot ends outside its walls (never walled in)', async context => {
  const s = await chamber(context, { cell: SEALED })
  const { sim, walks, steps } = s
  const run = await s.runStep(60000)
  const p = s.progress(), at = sim.bot.entity.position
  context.diagnostic(`SC5 ${JSON.stringify({ error: run.error && String(run.error.stack).slice(0, 300), pct: p.pct, counts: p.counts, at, last: sim.placed.slice(-3).map(q => ({ at: q.at, from: q.from })), notes: s.notes.slice(-3) })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.equal(p.complete, true, `100% complete: ${p.pct}% ${JSON.stringify(p.counts)}`)
  assert.equal(sim.blockName(...CH.torch), 'torch'); assert.equal(sim.blockName(...CH.slab), 'stone_slab')
  assert.deepEqual(s.hands.lying(), [], 'no item left lying (rule 4)')
  assert.ok(!(at.x >= 1 && at.x < 6 && at.z >= 0 && at.z < 5), 'the bot is outside the chamber: ' + at)
  const fair = playedFairly(sim, walks, steps, { digOk: d => inChamber(d.at), placeOk: q => inChamber(q.at) })
  context.diagnostic(`SC5 metrics ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
})

// ================================================================ SC6: a free-standing wall two blocks high ================================================================
// Open air over a stone floor (y 63). The design (a yard, 12x3x4 = 144 checked cells: over the loop's 120-cell bar; "wall" alone is an everyday job
// the loop never follows a schematic for) is a straight wall, one thick and two high, along x at z 1 (x 0..11, y 64..65), with open space wanted on
// both sides of it (z 0, 2 and 3). The bot starts in line with the wall, west of its end. Every top-row block is placed on the TOP face of the block
// under it (y 65.0): a face an eye on the floor (y 65.62) sees only from close by, at a shallow angle, past the top-row blocks already placed.
// Nothing to dig.
const WL = { origin: [0, 63, 0], size: [12, 3, 4], start: [-3.5, 64, 1.5] }
const wallCell = (x, y, z) => y === 0 ? { role: 'solid', block: 'stone' } : z === 1 ? { role: 'solid', block: 'stone' } : { role: 'air' }
const inWall = ([x, y, z]) => x >= 0 && x <= 11 && y >= 63 && y <= 65 && z >= 0 && z <= 3
async function tallWall(context, { libs } = {}) {
  const s = makeSchematic({ id: 'lab-wall', kind: 'yard', origin: WL.origin, size: WL.size, cell: wallCell })
  const w = await world(context, { prefix: 'wall-', pos: WL.start, bounds: { x0: -10, x1: 16, y0: 54, y1: 74, z0: -8, z1: 10 }, inv: { ...CH_OWN, cobblestone: 32 }, schematics: [s], libs,
    build: sim => sim.fill(-8, 56, -6, 14, 63, 8, 'stone') })
  const started = w.schem.startJob({ id: 'lab-wall', kind: 'yard', explicit: true, at: WL.origin, reason: 'lab: a wall two high' })
  assert.equal(started.ok, true, JSON.stringify(started))
  return { ...w, progress: () => w.schem.progress('lab-wall', WL.origin, { attribute: false }) }
}
test('SC6: a free-standing wall two blocks high is built to 100%: every top-row block clicked on a top face the eye is above and sees, nothing refused, no item left lying', async context => {
  const s = await tallWall(context)
  const { sim, walks, steps, hands } = s
  const before = s.progress()
  context.diagnostic(`SC6 before ${JSON.stringify({ pct: before.pct, counts: before.counts })}`)
  const run = await s.runStep(60000)
  const after = s.progress()
  const blind = sim.refused.filter(r => r.why === 'place-face-not-in-view' || r.why === 'place-face-turned-away')
  context.diagnostic(`SC6 ${JSON.stringify({ error: run.error && String(run.error.stack).slice(0, 300), pct: after.pct, counts: after.counts, wrong: after.work.slice(0, 6).map(w => `${w.x},${w.y},${w.z} ${w.kind}`), blind: blind.length, refused: sim.refused.slice(0, 3), notes: s.notes.slice(-4), stuck: s.G.state.schematicBuild && s.G.state.schematicBuild.stuck, lying: hands.lying() })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.equal(after.complete, true, `100% complete: ${after.pct}% ${JSON.stringify(after.counts)}`)
  assert.deepEqual(blind, [], 'no click on a face turned away or out of view')
  for (const p of sim.placed.filter(q => q.at[1] === 65)) assert.ok(p.from[1] + 1.62 > 65, 'a top face clicked from above: ' + JSON.stringify(p))
  assert.deepEqual(hands.lying(), [], 'no item left lying')
  const fair = playedFairly(sim, walks, steps, { placeOk: p => inWall(p.at) })
  context.diagnostic(`SC6 metrics ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
})

// ================================================================ SC7: eaves on the far side of a wall ================================================================
// Open air over a stone floor (y 63). A wall two high already stands along x at z 1 (x 0..9, y 64..65). The design (10x3x4 = 120 checked cells) keeps it
// and wants a row of eaves on its SOUTH side (x 2..7, y 65, z 2) with open space under them: no block below an eave to put it on, so each is clicked on
// the south face of the wall block beside it. The bot starts NORTH of the wall. From there the wall block is in plain view, its south face never: the
// stand spot has to be picked by the face (round the end of the wall), not by the block.
const EV = { origin: [0, 63, 0], size: [10, 3, 4], start: [4.5, 64, -2.5] }
const eaveCell = (x, y, z) => y === 0 ? { role: 'solid', block: 'stone' } : z === 1 ? { role: 'solid', block: 'stone' } : (z === 2 && y === 2 && x >= 2 && x <= 7) ? { role: 'solid', block: 'stone' } : { role: 'air' }
async function eaves(context, { libs } = {}) {
  const s = makeSchematic({ id: 'lab-eaves', kind: 'yard', origin: EV.origin, size: EV.size, cell: eaveCell })
  const w = await world(context, { prefix: 'eaves-', pos: EV.start, bounds: { x0: -10, x1: 20, y0: 54, y1: 74, z0: -10, z1: 12 }, inv: { ...CH_OWN, cobblestone: 16 }, schematics: [s], libs,
    build: sim => { sim.fill(-8, 56, -8, 18, 63, 10, 'stone'); for (let x = 0; x <= 9; x++) for (let y = 64; y <= 65; y++) sim.set(x, y, 1, 'stone') } })
  const started = w.schem.startJob({ id: 'lab-eaves', kind: 'yard', explicit: true, at: EV.origin, reason: 'lab: eaves on the far side' })
  assert.equal(started.ok, true, JSON.stringify(started))
  return { ...w, progress: () => w.schem.progress('lab-eaves', EV.origin, { attribute: false }) }
}
test('SC7: eaves hung on the far face of a wall are put up from the side that face looks to: 100%, every click from in front of its face, nothing refused', async context => {
  const s = await eaves(context)
  const { sim, walks, steps } = s
  const before = s.progress()
  const run = await s.runStep(60000)
  const after = s.progress()
  context.diagnostic(`SC7 ${JSON.stringify({ error: run.error && String(run.error.stack).slice(0, 300), before: before.pct, pct: after.pct, counts: after.counts, refused: sim.refused.slice(0, 3), stuck: s.G.state.schematicBuild && s.G.state.schematicBuild.stuck, from: sim.placed.map(p => p.from), notes: s.notes.slice(-3) })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.equal(after.complete, true, `100% complete: ${after.pct}% ${JSON.stringify(after.counts)}`)
  assert.equal(sim.placed.length, 6)
  for (const p of sim.placed) { assert.deepEqual([p.ref[2], p.face.join()], [1, '0,0,1'], 'clicked on the wall\'s south face'); assert.ok(p.from[2] > 2, 'from south of the face: ' + JSON.stringify(p)) }
  // the cost a wrong stand spot adds is walking: before the spots were picked by the face it took ~100 walks (976 ticks) to stumble round the wall
  assert.ok(walks.length <= 12, 'at most two walks a click: ' + walks.length)
  const fair = playedFairly(sim, walks, steps, { placeOk: p => p.at[1] === 65 && p.at[2] === 2 })
  context.diagnostic(`SC7 metrics ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
})

// ---------------------------------------------------------------- SC2c: the job left with only Walter's blocks ----------------------------------------------------------------
test('SC2c: with only Walter\'s blocks left (never ours to dig), the job is stuck at the first look and says a person has to decide, instead of "building" for ever', async context => {
  const s = await chamber(context)
  s.walterPlaces(HIS)
  const ran = await revisit(s, 2)
  const job = s.schem.job()
  const lessons = (() => { try { return fs.readFileSync(s.api.statePath('lessons.md'), 'utf8').trim().split('\n') } catch { return [] } })()
  context.diagnostic(`SC2c ${JSON.stringify({ ran, state: job.state, pct: job.pct, sinceProgressMs: job.sinceProgressMs, blocked: job.blocked, lessons: lessons.slice(-2) })}`)
  assert.ok(wallStands(s.sim, HIS), 'Walter\'s blocks stand')
  assert.equal(job.state, 'stuck')
  assert.ok(lessons.some(l => /person/.test(l) && /4,64,2/.test(l)), 'a lesson names his cells: ' + lessons.join(' | '))
})

// ================================================================ the mutation table: each fix of this wave taken back alone ================================================================
// Every production fix kept in brain/schematic is reverted by itself on the final code (follow.js and index.js compiled from changed text; the step's
// hands get the same changed follow.js, since schematicbuild.js requires it too) and the scenario that found the bug must fail again.
const FOLLOW = '../brain/schematic/follow', INDEX = '../brain/schematic/index'
const fixReverted = (mutations) => ({ schematic: loadMutated('../brain/schematic', mutations), schematicbuild: loadMutated('../brain/autopilot/schematicbuild', mutations) })
const SORTED = 'let pending = places.sort((a, b) => rank(a) - rank(b) || a.y - b.y || looksFirst(b) - looksFirst(a) || corner(b) - corner(a) || a.x - b.x || a.z - b.z)'
const MUTANTS = {
  F1: { [FOLLOW]: [[SORTED, SORTED.replace(' || looksFirst(b) - looksFirst(a)', '')]] },
  F2: { [FOLLOW]: [[SORTED, SORTED.replace(' || corner(b) - corner(a)', '')]] },
  F3: { [INDEX]: [['const why = r.work.map(w => FO.hazard(w, g) || notOurs(w))', 'const why = r.work.map(w => notOurs(w))']] },
  F4: { [FOLLOW]: [["if ((k === 'dig' || k === 'replace') && hazard({ kind: k, x: wx, y: wy, z: wz }, get)) { bad = 'lava'; break }", '']] },
  F5: { [FOLLOW]: [['...lastFromOutside(steps, outPlaces, get)]', '...outPlaces]']] },
  F6: { [INDEX]: [['const why = r.work.map(w => FO.hazard(w, g) || notOurs(w))', 'const why = r.work.map(w => FO.hazard(w, g))']] }
}
// the chamber built by the step with one fix taken back: is it all right? (100%, stairs east, nothing refused)
async function chamberWith(context, mutant, opt = {}) {
  const s = await chamber(context, { ...opt, libs: fixReverted(mutant) })
  const run = await s.runStep(60000)
  const p = s.progress(), st = s.sim.blockProps(...CH.stairs)
  return { s, run, p, stairs: s.sim.blockName(...CH.stairs) === 'oak_stairs' ? st.facing : s.sim.blockName(...CH.stairs), refused: s.sim.refused, at: s.sim.bot.entity.position }
}
test('mutation F1 (stairs and chests before the walls of their layer, looksFirst): taken back, SC1 is not built right', async context => {
  const r = await chamberWith(context, MUTANTS.F1)
  context.diagnostic(`F1 mutant ${JSON.stringify({ pct: r.p.pct, stairs: r.stairs, wrong: r.p.work.slice(0, 3).map(w => `${w.x},${w.y},${w.z} ${w.kind}`), refused: r.refused.length })}`)
  assert.ok(!(r.p.complete && r.stairs === 'east' && !r.refused.length), 'the F1 mutant must fail SC1')
})
// Wave 11B: with K1 fixed the F2 mutant builds SC1 and SC1t to 100% (see SC1t's note): the outcome is reported, the order in the world is what fails
test('mutation F2 (a corner before the two walls that meet at it): taken back, SC1t puts corners down after their walls', async context => {
  const r = await chamberWith(context, MUTANTS.F2, { extra: TIGHT })
  const late = cornersLate(r.s.sim)
  context.diagnostic(`F2 mutant ${JSON.stringify({ pct: r.p.pct, stairs: r.stairs, refused: r.refused.length, late: late.length, first: late.slice(0, 3) })}`)
  assert.ok(late.length > 0 || !(r.p.complete && r.stairs === 'east' && !r.refused.length), 'the F2 mutant must fail SC1t')
})
test('mutation F3 (only hazard work left: stuck now, a lesson for a person): taken back, SC3 stays "building"', async context => {
  const s = await hazards(context, { libs: fixReverted(MUTANTS.F3) })
  const ran = await revisit(s, 2)
  context.diagnostic(`F3 mutant ${JSON.stringify({ ran, state: s.schem.job().state, lessons: s.lessons().slice(-2) })}`)
  assert.ok(!(s.schem.job().state === 'stuck' && s.lessons().some(l => /lava/.test(l) && /person/.test(l))), 'the F3 mutant must fail SC3')
})
test('mutation F4 (findAt refuses a site whose digs touch lava): taken back, SC3b picks the site by the lava and never finishes', async context => {
  const s = makeSchematic({ id: 'lab-safe-alcove', origin: HZ.origin, size: HZ.size, cell: SAFE_ALCOVE })
  const w = await world(context, { prefix: 'site-', pos: [1.5, 64, 2.5], bounds: { x0: -10, x1: 12, y0: 54, y1: 74, z0: -6, z1: 12 }, inv: { stone_pickaxe: 1, bread: 12 }, schematics: [s], libs: fixReverted(MUTANTS.F4),
    build: sim => buildCavern(sim, sim => { sim.fill(-8, 56, 7, 10, 72, 11, 'stone'); sim.set(...POCKET, 'lava', { level: 0 }) }) })
  const started = w.schem.startJob({ id: 'lab-safe-alcove', kind: 'alcove', explicit: true, near: [2, 63, 7.5], radius: 4, dy: [0, 0], reason: 'lab: site it yourself' })
  assert.equal(started.ok, true, JSON.stringify(started))
  await w.runStep(60000)
  const p = w.schem.progress('lab-safe-alcove', started.job.at, { attribute: false })
  context.diagnostic(`F4 mutant ${JSON.stringify({ at: started.job.at, pct: p.pct })}`)
  assert.ok(!p.complete, 'the F4 mutant must fail SC3b')
})
test('mutation F5 (placements that close the room go last, from outside): taken back, SC5 walls the bot in', async context => {
  const r = await chamberWith(context, MUTANTS.F5, { cell: SEALED })
  context.diagnostic(`F5 mutant ${JSON.stringify({ pct: r.p.pct, at: r.at })}`)
  assert.ok(r.at.x >= 1 && r.at.x < 6 && r.at.z >= 0 && r.at.z < 5, 'the F5 mutant must fail SC5 (the bot ends inside the chamber)')
})
test('mutation F6 (only cells never ours to dig left: stuck now): taken back, SC2c stays "building"', async context => {
  const s = await chamber(context, { libs: fixReverted(MUTANTS.F6) })
  s.walterPlaces(HIS)
  const ran = await revisit(s, 2)
  context.diagnostic(`F6 mutant ${JSON.stringify({ ran, state: s.schem.job().state })}`)
  assert.notEqual(s.schem.job().state, 'stuck', 'the F6 mutant must fail SC2c')
})

// ================================================================ Wave 11B: the K1 and K2 fixes, each taken back alone ================================================================
// The step's hands (schematicbuild.js) and the dig routine they borrow (mobfarmbuild.js mine()) compiled from changed text on the final code; the
// scenario that pins each fix must fail again.
const SB = '../brain/autopilot/schematicbuild', MFB = '../brain/autopilot/mobfarmbuild'
const MUTANTS_11B = {
  // the click check back to "some part of the block clicked on is in view" (the stand spots are still picked by the face)
  K1_CHECK: { [SB]: [[': faceSeen(ref, face, half))', ': S.eye().distanceTo(clickPoint(ref, face, half)) <= REACH && S.canSee(refB))']] },
  // the stand spots back to los.viewpoints (spots that see the BLOCK), the face check kept
  K1_STAND: { [SB]: [[': faceViewpoints(cell, ref, face, half)', ': los.viewpoints(bot, cellV(ref), { reach: 4.9, max: 10 })']] },
  // mine() without collecting its drops
  K2: { [MFB]: [['    await collectDrops(p, before)                   // a failed gravel dig dropped things too\n', '']] }
}
const libs11B = (k) => k === 'K2' ? { mobfarmbuild: loadMutated(MFB, MUTANTS_11B.K2) } : { schematicbuild: loadMutated(SB, MUTANTS_11B[k]) }
// SC6 (the wall two high) built by a mutant: is it all right? (100%, no blind click, no top face clicked from below)
async function wallWith(context, k) {
  const s = await tallWall(context, { libs: libs11B(k) })
  const run = await s.runStep(60000)
  const p = s.progress(), blind = s.sim.refused.filter(r => /^place-face-/.test(r.why))
  return { s, run, p, blind, ok: !run.error && p.complete && !blind.length && !s.sim.refused.length }
}
test('mutation K1 check (the clicked face in view, not the block): taken back, SC6 clicks faces it cannot see', async context => {
  const r = await wallWith(context, 'K1_CHECK')
  context.diagnostic(`K1 check mutant SC6 ${JSON.stringify({ pct: r.p.pct, blind: r.blind.length, first: r.blind.slice(0, 2), stuck: Object.keys((r.s.G.state.schematicBuild || {}).stuck || {}).length })}`)
  assert.ok(!r.ok, 'the K1 check mutant must fail SC6')
  // and the K1 test's own scenario (Walter's blocks in the room)
  const s = await chamber(context, { libs: libs11B('K1_CHECK') })
  s.walterPlaces(HIS)
  await s.runStep(60000)
  const blind = s.sim.refused.filter(q => /^place-face-/.test(q.why))
  context.diagnostic(`K1 check mutant SC2b ${JSON.stringify({ blind: blind.length })}`)
  assert.ok(blind.length > 0, 'the K1 check mutant must fail the K1 test')
})
// (SC1, SC1t, SC2b, SC4, SC5 and SC6 all still build cleanly with this mutant: there the nearest spots that see the block include one that sees the face.
// Only a face turned away from the bot, as in SC7, needs the spots picked by the face; there the mutant still gets there, by ~100 walks of trial.)
test('mutation K1 stand spots (spots that see the clicked face): taken back, SC7 hops between spots that see only the near side of the wall', async context => {
  const s = await eaves(context, { libs: libs11B('K1_STAND') })
  const run = await s.runStep(60000)
  const p = s.progress()
  context.diagnostic(`K1 stand mutant SC7 ${JSON.stringify({ error: run.error && String(run.error).slice(0, 200), pct: p.pct, counts: p.counts, refused: s.sim.refused.length, stuck: Object.values((s.G.state.schematicBuild || {}).stuck || {}).slice(0, 2), placed: s.sim.placed.length, walks: s.walks.length, ticks: run.ticks })}`)
  assert.ok(!(p.complete && !s.sim.refused.length && s.walks.length <= 12), 'the K1 stand-spot mutant must fail SC7')
})
test('mutation K2 (mine() collects its drops): taken back, the alcove and the chamber leave item piles', async context => {
  const s = await alcove(context, { libs: libs11B('K2') })
  await s.runStep(60000)
  const lying = s.hands.lying()
  const c = await chamber(context, { libs: libs11B('K2') })
  await c.runStep(60000)
  context.diagnostic(`K2 mutant ${JSON.stringify({ alcoveLying: lying.length, alcovePct: s.progress().pct, chamberLying: c.hands.lying() })}`)
  assert.ok(lying.length > 0, 'the K2 mutant must fail the K2 test (items lie in the alcove)')
  assert.ok(c.hands.lying().length > 0, 'the K2 mutant must fail SC1 (items lie in the chamber)')
})
