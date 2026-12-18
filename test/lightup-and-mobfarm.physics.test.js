'use strict'
// brain/autopilot/lightup.js (lighting the dark caves that compete with the mob farm, keeping the farm's own platform dark) and
// brain/autopilot/mobfarm.js (the kill routine at the farm's kill spot: hits through the one-block slit, empties the farm chest) on REAL
// mineflayer-pathfinder + prismarine-physics (tools/ladderlab/world over test/nav.helpers): offline, virtual time, no server. The farm is the one
// brain/mobfarm/geometry.js lays out for brain/autopilot/mobfarmbuild.js (its DEFAULTS: diamond radius 9, drop 22), carved into a rock mass, with the
// brain/state/mobfarm.json that mobfarmbuild writes when it is done. Both modules are loaded as the autopilot loads them ((G, S, M, api, log)) over
// the real autopilot body skills (brain/autopilot/skills.js: S.goto, S.placeAgainst, S.canSee, S.hostilesNear), the real brain/los.js, the real
// brain/lightup scan/plan and brain/autopilot/light.js, and the real Navigator at its PRODUCTION default `escalate: true` (a go-to the plain planner
// cannot solve digs, bridges and pillars unless the caller passes escalate: false).
//
// Model rules (what the lab enforces; a breach is refused and recorded in sim.refused / refusals / swings.refused):
//   - placing: the target cell empty and not holding the player (a torch has no collision box), the clicked face within 4.5 of the eye, TURNED TOWARD
//     THE EYE ((eye - face centre) . face > 0: never a top face from below) and in view (a clear ray from the eye to its centre or a point 0.4 in from
//     its edges). A torch stands only on the top face of a full cube (a side face makes a wall torch; a ceiling refuses it).
//   - containers: an open is refused (and hangs, as an out-of-reach open does on a server: mineflayer's openBlock waits for windowOpen with no
//     timeout) beyond 4.5 blocks from the eye or without a clear ray to the chest's shape. A chest under a full block does not open (vanilla).
//   - melee (bot.attack): the crosshair is the bot's yaw and pitch: a ray from the eye in that direction must enter the mob's hit box within 3.0
//     blocks (survival entity reach) before it meets any block's collision shape. Anything else is a blind or through-the-wall swing: refused.
//     A stone sword does 5, a wooden one 4; a mob that falls 22 blocks lands with 2 health. A dead mob's drops go down the hopper into the farm chest.
//   - block light (the lab's own truth, independent of light.js): a flood fill from every torch through every cell that is not a full cube (glass lets
//     light through), one level per block. No sky light: the world is underground.
//   - fairness: every physics tick on the ground moves under 0.35 blocks, an airborne one under 0.52 as in vanilla; the only other larger steps
//     are the pathfinder's recentring on an idle tick. No dig and no placement unless the scenario allows it (torches, for lighting).
//   - the task context is brain/scheduler.js's: abort() wakes every sleeper with an AbortError, checkpoint() throws once aborted.
// Mobs are lab entities that stand where the scenario puts them (no AI, no pathing, no attacks of their own); hurting the bot is scripted.
// NOT modelled (unproven on a live server): mob AI and their damage, the combat reflex (brain/combat), creeper fuses and explosions (the lab only
// measures how close the bot came), arrows through the slit, the fall itself, item entities, hunger, server-side inventory desync, window and
// packet latency, chunk loading, sky light, water flow.
process.env.LIGHTUP_XRAY_OK = '1'           // Walter's approval for the light-up scan (brain/autopilot/lightup.js approved())
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const Module = require('node:module')
const { rig, Vec3, mcData, Block } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSkills = require('../brain/autopilot/skills')
const makeSafehand = require('../brain/safehand')
const losLib = require('../brain/los')
const MF = require('../brain/mobfarm/geometry')

const REACH = 4.5, MELEE = 3.0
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
    steps.push({ tick: sim.ticks, distance: Math.hypot(here.x - last.x, here.z - last.z), recentred: idle && (snapped(here.x, last.x) || snapped(here.z, last.z)), airborne: !!bot.controlState.jump || !bot.entity.onGround, at: here.clone() })
    last = here.clone()
  })
  return steps
}
const walkedOf = steps => steps.reduce((sum, step) => sum + step.distance, 0)

// every dig and place allowed by `digOk` / `placeOk` (default: none), nothing refused (placing, opening, swinging); every walk plain; every tick a physics step
function playedFairly(w, { digOk = () => false, placeOk = () => false, plain = true } = {}) {
  const { sim, walks, steps, refusals, swings } = w
  assert.deepEqual(sim.dug.filter(dig => !digOk(dig)), [], 'no unauthorised dig')
  assert.deepEqual(sim.placed.filter(place => !placeOk(place)), [], 'no unauthorised placement')
  assert.deepEqual(sim.refused, [], 'nothing refused (reach, line of sight, a face turned away, an occupied cell)')
  assert.deepEqual(refusals, [], 'no container opened out of reach or through a wall')
  assert.deepEqual(swings.refused, [], 'no swing out of reach, blind or through a wall')
  if (plain) for (const walk of walks) assert.deepEqual([walk.escalate, !!walk.startAtDig], [false, false], 'a plain walk: ' + JSON.stringify(walk))
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  const biggest = Math.max(0, ...physics.map(step => step.distance))
  assert.ok(physics.every(step => step.distance < (step.airborne ? 0.52 : 0.35)), 'no teleport: ' + JSON.stringify(physics.filter(step => step.distance >= (step.airborne ? 0.52 : 0.35)).slice(0, 3)))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  assert.ok(snaps.length <= walks.length, JSON.stringify({ snaps: snaps.length, walks: walks.length }))
  return { ticks: steps.length, walked: +walkedOf(steps).toFixed(1), maxPhysicsStep: +biggest.toFixed(3), snaps: snaps.length, walks: walks.length, digs: sim.dug.length, places: sim.placed.length,
    maxPlaceReach: +Math.max(0, ...sim.placed.map(p => p.d || 0)).toFixed(2), swings: swings.ok.length, maxSwingReach: +Math.max(0, ...swings.ok.map(s => s.d)).toFixed(2) }
}
function tmpDir(context, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

// ---------------------------------------------------------------- the world as chunk data: state ids, findBlocks around a point ----------------------------------------------------------------

// brain/autopilot/light.js and brain/lightup/world.js read state ids (bot.world.getBlockStateId) and look for light sources with bot.findBlocks around
// the FARM (its `point`), not around the bot. Kept in step with every sim.set / sim.clear.
function installChunkData(sim) {
  const bot = sim.bot
  const sids = new Map(), byProps = new Map()
  const AIR = Block.fromProperties('air', {}, 0).stateId
  const sidOf = (name, props) => { const k = name + JSON.stringify(props || {}); let s = byProps.get(k); if (s === undefined) { s = Block.fromProperties(name, props || {}, 0).stateId; byProps.set(k, s) } return s }
  const set = sim.set, clear = sim.clear
  sim.set = (x, y, z, name, props) => { const old = set(x, y, z, name, props); sids.set(`${x},${y},${z}`, sidOf(name, props)); return old }
  sim.clear = (x, y, z) => { clear(x, y, z); sids.delete(`${x},${y},${z}`) }
  const inBounds = (x, y, z) => { const b = sim.bounds; return x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1 && z >= b.z0 && z <= b.z1 }
  bot.world.getBlockStateId = (p) => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z)
    if (!inBounds(x, y, z)) return null
    const s = sids.get(`${x},${y},${z}`)
    return s === undefined ? AIR : s
  }
  bot.findBlocks = ({ matching, point, maxDistance = 16, count = 1 }) => {
    const ids = typeof matching === 'function' ? null : new Set([].concat(matching))
    const c = point || bot.entity.position, out = []
    for (const [k, s] of sids) {
      const def = mcData.blocksByStateId[s]
      if (ids ? !ids.has(def.id) : !matching(bot.blockAt(new Vec3(...k.split(',').map(Number))))) continue
      const [x, y, z] = k.split(',').map(Number)
      if (c.distanceTo(new Vec3(x + 0.5, y + 0.5, z + 0.5)) <= maxDistance) out.push(new Vec3(x, y, z))
    }
    out.sort((a, b) => a.distanceTo(c) - b.distanceTo(c))
    return out.slice(0, count)
  }
}

// ---------------------------------------------------------------- block light: the lab's own flood fill from the torches ----------------------------------------------------------------

const fullCube = (b) => !!b && b.shapes && b.shapes.length === 1 && b.shapes[0].join() === '0,0,0,1,1,1'
function installLight(sim) {
  const bot = sim.bot
  const SOURCES = { torch: 14, wall_torch: 14, glowstone: 15, lantern: 15 }
  const sources = new Map()
  const set = sim.set, clear = sim.clear
  sim.set = (x, y, z, name, props) => { const old = set(x, y, z, name, props); const k = `${x},${y},${z}`; if (SOURCES[name]) sources.set(k, SOURCES[name]); else sources.delete(k); return old }
  sim.clear = (x, y, z) => { clear(x, y, z); sources.delete(`${x},${y},${z}`) }
  const passes = (x, y, z) => { const b = bot.blockAt(new Vec3(x, y, z)); return !!b && (b.name === 'glass' || !fullCube(b)) }
  function map() {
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
    return out
  }
  return { map, lightAt: (x, y, z) => map().get(`${x},${y},${z}`) || 0 }
}

// ---------------------------------------------------------------- reach and sight ----------------------------------------------------------------

function sightRules(sim, bot) {
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const distance = (block) => eye().distanceTo(block.position.offset(0.5, 0.5, 0.5))
  // the crosshair on any part of the block: a ray from the eye that first hits this block, aimed at the middle of its shape or 0.4 in from each face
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

// ---------------------------------------------------------------- chests: reach, sight, the lid, a hopper feeding one ----------------------------------------------------------------

function installChests(sim, bot, rules, opens, refusals, singles = []) {
  const groups = new Map()
  const stackSize = (name) => mcData.itemsByName[name].stackSize
  for (const [position, stacks] of singles) { const g = { slots: Array(27).fill(null), cells: [position] }; stacks.forEach((s, i) => { g.slots[i] = { ...s } }); groups.set(cellKey(position), g) }
  bot.openContainer = async (block) => {
    const at = key(block.position), g = groups.get(at)
    if (!g) throw new Error('no container at ' + at)
    const distance = rules.distance(block)
    if (!rules.usable(block)) {
      refusals.push({ chest: at, distance: +distance.toFixed(2), seen: rules.seen(block), tick: sim.ticks, at: bot.entity.position.toArray().map(v => +v.toFixed(2)) })
      return new Promise(() => {})
    }
    if (g.cells.some(c => fullCube(bot.blockAt(new Vec3(c[0], c[1] + 1, c[2]))))) return new Promise(() => {})
    await rules.nextTick()
    opens.push({ chest: at, distance: +distance.toFixed(2), tick: sim.ticks })
    const stillInReach = () => rules.distance(block) <= REACH
    const slots = g.slots
    return {
      inventoryStart: slots.length,
      containerItems: () => slots.filter(Boolean).map(stack => ({ ...stack, type: mcData.itemsByName[stack.name].id })),
      async withdraw(type, metadata, count) {
        await rules.nextTick()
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
  const slotsOf = (position) => (groups.get(cellKey(position)) || { slots: [] }).slots
  const contentsOf = (position) => { const out = {}; for (const stack of slotsOf(position)) if (stack) out[stack.name] = (out[stack.name] || 0) + stack.count; return out }
  const add = (position, name, count) => {
    const slots = slotsOf(position)
    let left = count
    for (const stack of slots) if (stack && stack.name === name && left > 0) { const m = Math.min(left, stackSize(name) - stack.count); stack.count += m; left -= m }
    while (left > 0) { const i = slots.findIndex(s => !s); if (i < 0) return false; slots[i] = { name, count: Math.min(left, stackSize(name)) }; left -= slots[i].count }
    return true
  }
  return { contentsOf, add, slotsOf }
}

// ---------------------------------------------------------------- placing: the clicked face in reach, turned to the eye and in view ----------------------------------------------------------------

function installPlacing(sim, bot, rules) {
  const refuse = (why, extra = {}) => { sim.refused.push({ tick: sim.ticks, why, ...extra }); throw new Error('refused: ' + why) }
  const isAir = (b) => !b || b.name === 'air' || b.name === 'cave_air'
  const aabbOverlapsCell = (c) => {
    const p = bot.entity.position
    return p.x - 0.3 < c.x + 1 && p.x + 0.3 > c.x && p.y < c.y + 1 && p.y + 1.8 > c.y && p.z - 0.3 < c.z + 1 && p.z + 0.3 > c.z
  }
  const facePoints = (ref, face) => {
    const c = ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5).minus(face.scaled(0.01))
    const axes = face.y !== 0 ? [[1, 0, 0], [0, 0, 1]] : face.x !== 0 ? [[0, 1, 0], [0, 0, 1]] : [[1, 0, 0], [0, 1, 0]]
    const out = [c]
    for (const s of [0.4, -0.4]) for (const a of axes) out.push(c.offset(a[0] * s, a[1] * s, a[2] * s))
    return out
  }
  const reaches = (to, cell) => {
    const from = rules.eye(), d = to.minus(from), len = d.norm()
    const hit = bot.world.raycast(from, d.scaled(1 / len), len + 0.01)
    return !hit || key(hit.position) === key(cell)
  }
  bot.placeBlock = async (ref, face) => {
    const held = bot.heldItem
    if (!held || held.count <= 0) refuse('nothing-in-hand')
    const target = ref.position.plus(face)
    if (!isAir(bot.blockAt(target))) refuse('cell-not-empty', { at: target.toArray() })
    const faceC = ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5)
    const eye = rules.eye()
    if (eye.distanceTo(faceC) > REACH) refuse('out-of-reach', { d: +eye.distanceTo(faceC).toFixed(2), at: target.toArray() })
    // a face can be clicked only from its outer side (the crosshair hits the face it enters): never a top face from below
    if (eye.minus(faceC).dot(face) <= 0) refuse('face-turned-away', { ref: ref.position.toArray(), at: target.toArray(), face: face.toArray(), eye: eye.toArray().map(v => +v.toFixed(2)) })
    if (!facePoints(ref, face).some(p => reaches(p, ref.position))) refuse('no-line-of-sight', { ref: ref.position.toArray(), at: target.toArray(), eye: eye.toArray().map(v => +v.toFixed(2)) })
    let name = held.name, props = {}
    if (name === 'torch') {
      if (face.y === -1) refuse('torch-under-a-ceiling', { at: target.toArray() })
      if (!fullCube(ref)) refuse('torch-needs-a-sturdy-face', { at: target.toArray(), ref: ref.name })
      if (face.y === 0) { name = 'wall_torch'; props = { facing: ['north', 'south', 'west', 'east'][[[0, -1], [0, 1], [-1, 0], [1, 0]].findIndex(f => f[0] === face.x && f[1] === face.z)] } }
    }
    if (!mcData.blocksByName[name]) refuse('not-a-block:' + name)
    const probe = Block.fromProperties(name, props, 0)
    if (probe.boundingBox !== 'empty' && aabbOverlapsCell(target)) refuse('player-in-the-way', { at: target.toArray() })
    sim.set(target.x, target.y, target.z, name, props)
    held.count--
    sim.placed.push({ tick: sim.ticks, name, item: held.name, at: [target.x, target.y, target.z], on: ref.name, face: face.toArray(), eye: eye.toArray().map(v => +v.toFixed(2)), d: +eye.distanceTo(faceC).toFixed(2) })
    bot.emit('blockUpdate', null, bot.blockAt(target))
  }
}

// ---------------------------------------------------------------- mobs and melee: the crosshair ray, survival reach, sword damage ----------------------------------------------------------------

const MOB_SIZE = { zombie: [0.6, 1.95], skeleton: [0.6, 1.99], creeper: [0.6, 1.7], spider: [1.4, 0.9] }
const DROPS = { zombie: [['rotten_flesh', 1]], skeleton: [['bone', 1], ['arrow', 1]], creeper: [['gunpowder', 1]], spider: [['string', 1]] }
const DAMAGE = { stone_sword: 5, wooden_sword: 4, iron_sword: 6 }
function installMobs(sim, bot, rules) {
  let nextId = 500
  const swings = { ok: [], refused: [], deaths: [] }
  const box = (e) => { const [w, h] = MOB_SIZE[e.name] || [0.6, 1.8]; const p = e.position; return { x0: p.x - w / 2, x1: p.x + w / 2, y0: p.y, y1: p.y + h, z0: p.z - w / 2, z1: p.z + w / 2 } }
  // where a ray enters a box (slab method), or null
  const enter = (o, d, b) => {
    let t0 = 0, t1 = Infinity
    for (const [oa, da, lo, hi] of [[o.x, d.x, b.x0, b.x1], [o.y, d.y, b.y0, b.y1], [o.z, d.z, b.z0, b.z1]]) {
      if (Math.abs(da) < 1e-12) { if (oa < lo || oa > hi) return null; continue }
      let a = (lo - oa) / da, c = (hi - oa) / da
      if (a > c) [a, c] = [c, a]
      t0 = Math.max(t0, a); t1 = Math.min(t1, c)
      if (t0 > t1) return null
    }
    return t0
  }
  // the first collision shape along a ray, as a distance (fine steps against real shapes), or Infinity
  const blockAlong = (o, d, max) => {
    for (let s = 0; s <= max; s += 0.01) {
      const p = o.plus(d.scaled(s)), b = bot.blockAt(p)
      if (!b || !b.shapes || !b.shapes.length) continue
      const lx = p.x - b.position.x, ly = p.y - b.position.y, lz = p.z - b.position.z
      if (b.shapes.some(sh => lx >= sh[0] && lx <= sh[3] && ly >= sh[1] && ly <= sh[4] && lz >= sh[2] && lz <= sh[5])) return s
    }
    return Infinity
  }
  const nearestOnBox = (p, b) => new Vec3(Math.max(b.x0, Math.min(p.x, b.x1)), Math.max(b.y0, Math.min(p.y, b.y1)), Math.max(b.z0, Math.min(p.z, b.z1)))
  const spawn = (name, at, { health = 2 } = {}) => {
    const [w, h] = MOB_SIZE[name] || [0.6, 1.8]
    const e = { id: ++nextId, name, type: 'hostile', displayName: name, position: new Vec3(...at), velocity: new Vec3(0, 0, 0), height: h, width: w, health, metadata: [] }
    bot.entities[e.id] = e
    return e
  }
  const onDeath = []
  bot.attack = (e) => {
    const target = bot.entities[e && e.id]
    if (!target) { swings.refused.push({ tick: sim.ticks, why: 'no-such-mob' }); return }
    const o = rules.eye(), yaw = bot.entity.yaw, pitch = bot.entity.pitch
    const d = new Vec3(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch))
    const b = box(target), t = enter(o, d, b), wall = blockAlong(o, d, Math.min(t == null ? MELEE : t, MELEE))
    const reach = o.distanceTo(nearestOnBox(o, b))
    const rec = { tick: sim.ticks, mob: target.name, id: target.id, d: +reach.toFixed(2), crosshairAt: t == null ? null : +t.toFixed(2), wallAt: wall === Infinity ? null : +wall.toFixed(2), eye: o.toArray().map(v => +v.toFixed(2)), mobAt: target.position.toArray().map(v => +v.toFixed(2)) }
    if (t == null) { swings.refused.push({ ...rec, why: 'crosshair-not-on-the-mob' }); return }
    if (t > MELEE) { swings.refused.push({ ...rec, why: 'out-of-reach' }); return }
    if (wall < t) { swings.refused.push({ ...rec, why: 'through-a-wall' }); return }
    swings.ok.push(rec)
    const held = bot.heldItem
    target.health -= DAMAGE[held && held.name] || 1
    if (target.health <= 0) {
      delete bot.entities[target.id]
      swings.deaths.push({ tick: sim.ticks, mob: target.name, id: target.id })
      bot.emit('entityDead', target); bot.emit('entityGone', target)
      for (const f of onDeath) f(target)
    }
  }
  // vanilla LivingEntity.hasLineOfSight: a clear ray (block collision shapes) from one eye to the other
  const eyeToEye = (e) => { const a = e.position.offset(0, (e.height || 1.8) * 0.85, 0), b = rules.eye(), d = b.minus(a), len = d.norm(); return blockAlong(a, d.scaled(1 / len), len) === Infinity }
  return { spawn, swings, box, onDeath, eyeToEye }
}

// ---------------------------------------------------------------- the task context (brain/scheduler.js) ----------------------------------------------------------------

function makeCtx(sim, bot) {
  const waiters = []
  const abortError = () => Object.assign(new Error('aborted: ' + ctx.reason), { name: 'AbortError', reason: ctx.reason })
  const ctx = {
    aborted: false, reason: null, state: {}, progressed: [],
    progress(text) { ctx.progressed.push(text) },
    abort(reason = 'cancelled') { if (ctx.aborted) return; ctx.aborted = true; ctx.reason = reason; for (const waiter of waiters.splice(0)) waiter(abortError()) },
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

// ================================================================ the farm ================================================================
// brain/mobfarm/geometry.js with mobfarmbuild's DEFAULTS (R 9, T 8, drop 22, corridor 2), the shaft cell at x 0, z 0, facing east (d = +x, so the
// lane j = 1 is z - 1). Platform level Yp 62 (feet), kill level Y0 40:
//   the diamond room   centre x 12, z 0, |x-12|+|z| <= 9, y 62..63 on a rock floor (y 61), the trench and the hole dug in the floor row
//   its corridor        x 1..2, y 62..63; the PLUG at x 2 (stone, two cells): a finished farm's room is dark and mob-proof
//   the drop column     x 12, z 0, y 40..61
//   the kill level     the corridor x 1..10, z 0, y 40..41; the kill spot K = 9,40,0; the pocket 12,40..41,0 on a hopper (12,39,0) facing down into
//                      the chest (12,38,0); the slit 11,41,0 with rock below (11,40,0) and above (11,42,0); the stair down at z -1 to the chest spot 12,38,-1
const YP = 62, FARM_R = 9
const L = MF.layout({ ox: 0, oz: 0, d: [1, 0], yPlatform: YP })
const C = L.chamber, PL = L.platform
const Y0 = L.Y0
const REST = L.at(2, 0, Y0)
const farmConfig = (extra = {}) => ({
  builder: 'mobfarmbuild',
  killSpot: C.K, killBox: { x0: C.pocket[0][0], x1: C.pocket[0][0], y0: C.pocket[0][1], y1: C.pocket[1][1], z0: C.pocket[0][2], z1: C.pocket[0][2] },
  chests: [C.chest], chestSpot: C.standAtChest, overflow: [], overflowSpots: [],
  platform: { y: L.Yp, centre: PL.hole, radius: FARM_R }, rest: REST, shaft: 'lab', ...extra
})
const plugSet = new Set(PL.plug.map(cellKey))
function carveFarm(sim, { plug = 'stone' } = {}) {
  for (const c of L.dig) if (!plugSet.has(cellKey(c))) sim.clear(...c)
  for (const c of PL.plug) { if (plug === 'air') sim.clear(...c); else sim.set(...c, plug) }
  sim.set(...C.chest, 'chest', { facing: 'south', type: 'single', waterlogged: false })
  sim.set(...C.hopper, 'hopper', { facing: 'down', enabled: true })
}
const ONHOPPER = C.pocket[0][1] - 1 + 0.6875     // a mob's feet on the hopper's bowl
const POCKET_AT = [C.pocket[0][0] + 0.5, ONHOPPER, C.pocket[0][2] + 0.5]

// ---------------------------------------------------------------- one bot in a lab world ----------------------------------------------------------------

async function world(context, { pos, bounds, inv, build, prefix, cfg = farmConfig(), chests = [], libs = {} }) {
  const dir = tmpDir(context, prefix)
  let lights = null
  const lab = await rig({ make: makeLab, pos, bounds, inv }, sim => { installChunkData(sim); lights = installLight(sim); build(sim) }, { config: { escalate: true } })
  context.after(() => lab.close())
  const { sim, bot, nav } = lab
  assert.equal(nav.cfg.escalate, true, 'the production default: a go-to the plain planner cannot solve escalates unless told not to')
  virtualTime(context, sim, bot)
  bot._client = { write() {} }
  bot.clickWindow = async () => {}
  bot.closeWindow = () => {}
  bot.swingArm = () => {}
  bot.unequip = async () => { bot.heldItem = null; bot.emit('heldItemChanged', null) }
  bot.inventory.emptySlotCount = () => 36 - bot.inventory.items().reduce((n, item) => n + Math.ceil(item.count / ((mcData.itemsByName[item.name] || {}).stackSize || 64)), 0)
  const rules = sightRules(sim, bot)
  installPlacing(sim, bot, rules)
  const opens = [], refusals = []
  const chestApi = installChests(sim, bot, rules, opens, refusals, chests)
  const mobs = installMobs(sim, bot, rules)
  // a dead mob's drops fall onto the hopper, which passes them down into the farm chest
  mobs.onDeath.push(target => { if (bot.entities.__noHopper) return; for (const [name, n] of DROPS[target.name] || []) chestApi.add(C.chest, name, n) })
  const walks = [], logs = [], notes = []
  const navGoto = nav.goto.bind(nav)
  nav.goto = async (goal, opts = {}) => {
    const startTick = sim.ticks, res = await navGoto(goal, opts)
    walks.push({ label: opts.label, ok: res.ok, err: res.err, escalate: opts.escalate, startAtDig: opts.startAtDig, ticks: sim.ticks - startTick, at: sim.cell().toArray(), goal: goal && (goal.x != null ? [goal.x, goal.y, goal.z] : null) })
    return res
  }
  const tryGoto = (goal, label, ms, o = {}) => nav.goto(goal, { ...o, label, ms })
  const navHandle = { nav, reach: nav.reach, goto: (goal, o) => nav.goto(goal, o), gotoNear: (o) => nav.gotoNear(o), tryGoto }
  const log = (tag, msg) => logs.push(`${sim.ticks} ${tag} ${msg}`)
  const api = {
    bot, ownerName: 'OGWO', goals: require('mineflayer-pathfinder').goals, nav: navHandle, safehand: makeSafehand({ bot }),
    tryGoto, gotoNear: (o) => nav.gotoNear(o), stopNav: () => { try { nav.stop('stopped') } catch {} },
    canSee: (target) => losLib.canSee(bot, target),
    scheduler: { submit: (t) => t, cancel: () => {}, routine: () => {}, running: null },
    say: () => {}, log, statePath: (name) => path.join(dir, name), now: () => Date.now(), dir
  }
  if (cfg) fs.writeFileSync(api.statePath('mobfarm.json'), JSON.stringify(cfg, null, 1))
  const S = makeSkills({ bot, api, log })
  bot._lastResyncAt = Infinity; clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  bot._ap = { S }
  const G = { state: {}, note: (m) => notes.push(`${sim.ticks} ${m}`), save: () => {} }
  const M = { LD: { shafts: () => [], rooms: () => [] } }
  const lightupStep = (libs.lightup || require('../brain/autopilot/lightup'))(G, S, M, api, log)
  const mobfarmStep = (libs.mobfarm || require('../brain/autopilot/mobfarm'))(G, S, M, api, log)
  const steps = stepLog(sim, bot)
  // the closest the bot's feet came to each creeper while it lived, and the closest while the creeper could see it (vanilla's SwellGoal lights the fuse
  // with its target within 3.0, feet to feet, and in sight eye to eye)
  const creeperClose = new Map(), creeperSeen = new Map()
  bot.on('physicsTick', () => {
    for (const e of Object.values(bot.entities)) if (e && e.name === 'creeper') {
      const d = e.position.distanceTo(bot.entity.position)
      if (!creeperClose.has(e.id) || d < creeperClose.get(e.id)) creeperClose.set(e.id, +d.toFixed(2))
      if (d < 6 && (!creeperSeen.has(e.id) || d < creeperSeen.get(e.id)) && mobs.eyeToEye(e)) creeperSeen.set(e.id, +d.toFixed(2))
    }
  })
  // run fn() (a step's run, a skill call) under a task context while the world ticks; `during(ctx)` may abort it or change the world
  async function runIt(fn, maxTicks = 40000, { during = null, ctx = makeCtx(sim, bot) } = {}) {
    const startTick = sim.ticks
    let done = false, error, value
    Promise.resolve().then(() => S.withCtx(ctx, fn)).then(v => { value = v }, err => { error = err }).finally(() => { done = true })
    const watcher = during ? () => during(ctx) : null
    if (watcher) bot.on('physicsTick', watcher)
    await sim.run(() => done, maxTicks)
    if (watcher) bot.off('physicsTick', watcher)
    assert.ok(done, 'the step did not finish within ' + maxTicks + ' ticks: ' + JSON.stringify({ notes: notes.slice(-6), logs: logs.slice(-20), walks: walks.slice(-5), at: bot.entity.position, refused: sim.refused.slice(-3), refusals, swings: mobs.swings.refused.slice(-3) }, null, 1))
    return { ticks: sim.ticks - startTick, error, value, ctx }
  }
  return { ...lab, dir, api, S, G, notes, logs, walks, steps, rules, opens, refusals, chestApi, mobs, swings: mobs.swings, lights, lightupStep, mobfarmStep, runIt, creeperClose, creeperSeen }
}

// ================================================================ brain/autopilot/lightup.js ================================================================
// The farm above, carved into a rock mass (stone x -34..26, y 34..68, z -14..14), and a cave network at the PLATFORM level (floor y 61, feet y 62,
// two cells high) that joins the shaft cell x 0 (the room's corridor x 1, the stone plug at x 2):
//   the main tunnel   x -28..0, z -1..1
//   pocket N          x -9..-5, z -6..-2 (open to the tunnel)
//   pocket S          x -20..-16, z 2..6 (open to the tunnel)
//   the sealed pocket x -26..-23, z -9..-6: rock all round (four blocks from the tunnel), dark, reachable only by digging
//   Walter's window   GLASS in the plug's top cell (2,63,0): mob-proof, but light goes through it into the dark room. Any torch whose light would
//                     reach the room through it must not be placed (lightup's keepDark).
// The bot starts in the tunnel at -1.5,62,0.5 with 32 torches and its own things. The lab's light after the run: every cell of the room stays at 0.
const CAVE_BOUNDS = { x0: -36, x1: 28, y0: 32, y1: 70, z0: -16, z1: 16 }
const OWN = { iron_pickaxe: 1, stone_sword: 1, bread: 8, bow: 1, arrow: 16, iron_ingot: 5, iron_shovel: 1, iron_sword: 1 }
const PERSONAL = Object.keys(OWN)
const WINDOW = [2, 63, 0]
const SEALED = { x0: -26, x1: -23, z0: -9, z1: -6 }
const inSealed = ([x, y, z]) => x >= SEALED.x0 && x <= SEALED.x1 && z >= SEALED.z0 && z <= SEALED.z1
function carveCave(sim, { window = 'glass', pockets = true, extra = () => {} } = {}) {
  sim.fill(CAVE_BOUNDS.x0, CAVE_BOUNDS.y0, CAVE_BOUNDS.z0, CAVE_BOUNDS.x1, CAVE_BOUNDS.y1, CAVE_BOUNDS.z1, 'stone')
  carveFarm(sim)
  if (window) sim.set(...WINDOW, window)
  const open = (x0, x1, z0, z1) => { for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) for (let y = YP; y <= YP + 1; y++) sim.clear(x, y, z) }
  open(-28, 0, -1, 1)
  if (pockets) { open(-9, -5, -6, -2); open(-20, -16, 2, 6) }
  open(SEALED.x0, SEALED.x1, SEALED.z0, SEALED.z1)
  extra(sim, open)
}
const roomAir = PL.air.concat(PL.corridor.filter(c => c[0] >= 3))
const darkCellsAt = (w, cells) => cells.filter(c => w.lights.lightAt(...c) > 0)
// the lab's own count of dark spawnable cells (floor a full cube, two cells free, block light 0) in a box
function labDark(w, box) {
  const out = [], m = w.lights.map()
  for (let x = box.x0; x <= box.x1; x++) for (let z = box.z0; z <= box.z1; z++) for (let y = box.y0; y <= box.y1; y++) {
    const f = w.bot.blockAt(new Vec3(x, y - 1, z)), a = w.bot.blockAt(new Vec3(x, y, z)), b = w.bot.blockAt(new Vec3(x, y + 1, z))
    if (!fullCube(f) || !a || a.boundingBox !== 'empty' || !b || b.boundingBox !== 'empty') continue
    if (m.get(`${x},${y},${z}`)) continue
    out.push([x, y, z])
  }
  return out
}
const torchesPlaced = (w) => w.sim.placed.filter(p => p.name === 'torch' || p.name === 'wall_torch')

async function cave(context, o = {}) {
  return world(context, { prefix: 'lightup-', pos: o.pos || [-1.5, YP, 0.5], bounds: CAVE_BOUNDS, inv: { torch: 32, ...OWN, ...(o.inv || {}) }, build: sim => carveCave(sim, o), libs: o.libs, cfg: o.cfg === undefined ? farmConfig() : o.cfg })
}

const LU = '../brain/autopilot/lightup'
const lightupWith = (changes) => ({ lightup: loadMutated(LU, { [LU]: changes }) })
const CAVE_BOX = { x0: -30, x1: 1, y0: YP, y1: YP, z0: -10, z1: 8 }

// ---------------------------------------------------------------- L1: the dance through the cave network ----------------------------------------------------------------
async function L1(context, libs) {
  const w = await cave(context, { libs })
  const { sim } = w
  assert.equal(w.lightupStep.need(), true, 'the step wants to run: a farm, the approval, torches')
  const before = labDark(w, CAVE_BOX)
  const run = await w.runIt(() => w.lightupStep.run(), 60000)
  const last = w.G.state.lightUp && w.G.state.lightUp.last
  const after = labDark(w, CAVE_BOX)
  context.diagnostic(`L1 ${JSON.stringify({ error: run.error && String(run.error.stack).slice(0, 300), value: run.value, last, before: before.length, after: after.length, torches: torchesPlaced(w).map(p => p.at.join(',') + ' d ' + p.d), refused: sim.refused.slice(0, 3), logs: w.logs.filter(l => /LIGHTUP/.test(l)).slice(-8) })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.equal(run.value, true, 'the step reports a run that placed torches')
  assert.ok(last.placed >= 3, 'torches placed: ' + JSON.stringify(last))
  assert.equal(last.failed, 0, 'no spot failed: ' + JSON.stringify(last))
  assert.equal(last.left.dark, 0, 'no reachable dark spot left: ' + JSON.stringify(last))
  // the lab's own light agrees: every dark cell left is in the sealed pocket
  assert.deepEqual(after.filter(c => !inSealed(c)), [], 'the reachable caves are lit')
  // the farm's room stays dark: not one torch's light reaches a cell of it (through the glass or anywhere)
  assert.deepEqual(darkCellsAt(w, roomAir), [], 'the spawning room has block light 0 everywhere')
  // the sealed pocket: never entered, never lit, never dug into
  assert.equal(after.filter(inSealed).length, 16, 'the sealed pocket is still dark')
  assert.deepEqual(torchesPlaced(w).filter(p => inSealed(p.at)), [])
  assert.ok(w.steps.every(s => !inSealed(s.at.floored().toArray())), 'never inside the sealed pocket')
  // every torch stands on a floor's top face (lightup only places upward)
  assert.deepEqual(torchesPlaced(w).filter(p => p.face.join() !== '0,1,0' || p.name !== 'torch'), [])
  for (const item of PERSONAL) assert.equal(sim.count(item), OWN[item], 'its own ' + item)
  assert.equal(sim.count('torch'), 32 - torchesPlaced(w).length)
  const fair = playedFairly(w, { placeOk: p => p.name === 'torch' && !inSealed(p.at) })
  context.diagnostic(`L1 metrics ${JSON.stringify({ runTicks: run.ticks, darkBefore: before.length, darkAfter: after.length, ...fair })}`)
  return w
}
test('L1: lightup lights the cave network from the tunnel: every torch on a floor top face in reach and in view, nothing dug, the sealed pocket left alone, the farm room stays dark through Walter\'s window', async context => {
  await L1(context)
})
test('control: keepDark taken out of the plan (light reaching the farm room allowed), L1 lights the room through Walter\'s window', async context => {
  await assert.rejects(L1(context, lightupWith([['keepDark: zones.keepDark, prefer', 'keepDark: null, prefer']])), /spawning room has block light 0/)
})

// ---------------------------------------------------------------- L1b: a dark shelf over the lit tunnel ----------------------------------------------------------------
// A second pass. Walter's torches already light the tunnel (floor torches at -2,62,0 and -26,62,0; no window, no side pockets this time). The tunnel is
// 4 high at x -24..-8 and along its south wall runs a SHELF one block deep (z 2, x -23..-8): its floor block at y 63 (top 64, two above the tunnel
// floor), open y 64..65, reached by a step at its west end (-24,63,2 on stone). Light from the tunnel torches reaches every tunnel cell but not the
// middle of the shelf (14+ steps): the only dark spots left are shelf cells x -16..-12. From the tunnel below, the shelf floor block's north face is in
// view but its top face is not (the eye at 63.62 is under it): a torch on it has to be placed from the shelf itself.
const SHELF = { x0: -23, x1: -8, z: 2 }
function shelfCave(sim) {
  for (let x = -24; x <= -8; x++) for (let z = -1; z <= 1; z++) for (let y = YP + 2; y <= YP + 3; y++) sim.clear(x, y, z)
  for (let x = SHELF.x0; x <= SHELF.x1; x++) for (let y = YP + 2; y <= YP + 3; y++) sim.clear(x, y, SHELF.z)
  for (let y = YP + 1; y <= YP + 3; y++) sim.clear(-24, y, SHELF.z)
  sim.set(-2, YP, 0, 'torch'); sim.set(-26, YP, 0, 'torch')
}
const onShelf = ([x, y, z]) => z === SHELF.z && y === YP + 2 && x >= SHELF.x0 && x <= SHELF.x1
async function L1b(context, libs) {
  const w = await cave(context, { window: null, pockets: false, extra: shelfCave, pos: [-6.5, YP, 0.5], libs })
  const { sim } = w
  const shelfBox = { x0: SHELF.x0, x1: SHELF.x1, y0: YP + 2, y1: YP + 2, z0: SHELF.z, z1: SHELF.z }
  const darkShelf = labDark(w, shelfBox)
  assert.deepEqual(labDark(w, { x0: -28, x1: 0, y0: YP, y1: YP, z0: -1, z1: 1 }), [], 'the scene: the tunnel is lit')
  assert.ok(darkShelf.length >= 4, 'the scene: dark shelf cells ' + JSON.stringify(darkShelf))
  const run = await w.runIt(() => w.lightupStep.run(), 60000)
  const last = w.G.state.lightUp && w.G.state.lightUp.last
  const after = labDark(w, shelfBox)
  context.diagnostic(`L1b ${JSON.stringify({ error: run.error && String(run.error.stack).slice(0, 300), value: run.value, last, darkShelf: darkShelf.length, after, torches: torchesPlaced(w).map(p => p.at.join(',') + ' d ' + p.d + ' eye ' + p.eye), refused: sim.refused.slice(0, 3), logs: w.logs.filter(l => /LIGHTUP|PLACE/.test(l)).slice(-6) })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.deepEqual(sim.refused, [], 'no torch clicked onto a face turned away from the eye or out of view')
  assert.equal(last.failed, 0, JSON.stringify(last))
  assert.ok(last.placed >= 1, JSON.stringify(last))
  assert.deepEqual(after, [], 'the shelf is lit')
  assert.deepEqual(torchesPlaced(w).filter(p => !onShelf(p.at)), [], 'the torch stands on the shelf')
  for (const p of torchesPlaced(w)) assert.ok(p.eye[1] > p.at[1], 'placed from above the floor top: ' + JSON.stringify(p))
  for (const item of PERSONAL) assert.equal(sim.count(item), OWN[item], 'its own ' + item)
  const fair = playedFairly(w, { placeOk: p => p.name === 'torch' && onShelf(p.at) })
  context.diagnostic(`L1b metrics ${JSON.stringify({ runTicks: run.ticks, darkShelf: darkShelf.length, ...fair })}`)
}
test('L1b: a dark shelf two blocks above the lit tunnel floor: the torch goes onto its top face from the shelf (in view, turned to the eye), never clicked from below', async context => {
  await L1b(context)
})

// ---------------------------------------------------------------- L2: a creeper at a spot, getting hurt, an abort ----------------------------------------------------------------
// L1's caves. L2a: a creeper stands in pocket N (-5.5,62,-5.5), two blocks from the spot the plan puts there (-6,62,-4). The bot postpones that spot,
// lights the others, and does not walk up to the creeper (Walter's rule 2: keep away from creepers; a creeper lights its fuse with a player within 3
// that it can see): the spot waits for a later run. The creeper wanders off; the next run lights it.
const CREEPER_AT = [-5.5, YP, -5.5]
async function L2a(context, libs) {
  const w = await cave(context, { libs })
  const { sim } = w
  const creeper = w.mobs.spawn('creeper', CREEPER_AT, { health: 20 })
  const run = await w.runIt(() => w.lightupStep.run(), 60000)
  const last = w.G.state.lightUp.last
  context.diagnostic(`L2a ${JSON.stringify({ error: run.error && String(run.error.stack).slice(0, 300), last, closest: w.creeperClose.get(creeper.id), torches: torchesPlaced(w).map(p => p.at.join(',')), logs: w.logs.filter(l => /LIGHTUP/.test(l)).slice(-8) })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.ok(w.creeperClose.get(creeper.id) >= 4, 'the bot kept away from the creeper: closest ' + w.creeperClose.get(creeper.id))
  assert.ok(last.postponed >= 1, 'the spot by the creeper was postponed: ' + JSON.stringify(last))
  assert.ok(last.placed >= 2, 'the other spots were lit: ' + JSON.stringify(last))
  assert.equal(last.failed, 0, 'the creeper\'s spot was put off, not marked as failed: ' + JSON.stringify(last))
  assert.deepEqual(torchesPlaced(w).filter(p => Math.hypot(p.at[0] + 0.5 - CREEPER_AT[0], p.at[2] + 0.5 - CREEPER_AT[2]) < 4), [], 'no torch by the creeper')
  playedFairly(w, { placeOk: p => p.name === 'torch' && !inSealed(p.at) })
  // the creeper wanders off; the next run (its cool-down over) lights what is left
  delete w.bot.entities[creeper.id]
  w.G.state.lightUp.nextAt = 0
  assert.equal(w.lightupStep.need(), true)
  const again = await w.runIt(() => w.lightupStep.run(), 60000)
  const last2 = w.G.state.lightUp.last
  context.diagnostic(`L2a resume ${JSON.stringify({ error: again.error && String(again.error.stack).slice(0, 300), last2, torches: torchesPlaced(w).map(p => p.at.join(',')) })}`)
  assert.equal(again.error, undefined)
  assert.equal(last2.left.dark, 0, 'all lit once the creeper had gone: ' + JSON.stringify(last2))
  assert.deepEqual(labDark(w, CAVE_BOX).filter(c => !inSealed(c)), [])
  assert.deepEqual(darkCellsAt(w, roomAir), [], 'the room stays dark')
  const fair = playedFairly(w, { placeOk: p => p.name === 'torch' && !inSealed(p.at) })
  context.diagnostic(`L2a metrics ${JSON.stringify({ closest: w.creeperClose.get(creeper.id), ...fair })}`)
}
test('L2a: a creeper by one cave spot: the spot is postponed, the safe spots are lit first, the bot never walks up to the creeper; once it has gone the next run lights the rest', async context => {
  await L2a(context)
})

// L2b: hurt after the first torch (health 8, under abortHealth 9). Health is looked at between spots, so the spot the bot is already walking to is
// finished; then it falls back to the safe spot (where the run began: the farm's rest spot is on the kill level, not joined to these caves) and the
// run ENDS. It eats at the safe spot (health 12: over abortHealth, under the run's own minHealth 14): it must not go back into the dark caves for the
// next pass, and the run's line names the health that sent it back.
const SAFE = new Vec3(-1.5, YP, 0.5)          // where the run began (the safe spot: the farm's rest spot is not joined to these caves)
async function L2b(context, libs) {
  const w = await cave(context, { libs })
  const { sim, bot } = w
  let hurtAt = null, ate = null
  const run = await w.runIt(() => w.lightupStep.run(), 60000, {
    during: () => {
      if (hurtAt == null && torchesPlaced(w).length >= 1) { hurtAt = { tick: sim.ticks, placed: torchesPlaced(w).length }; bot.health = 8 }
      if (hurtAt && ate == null && w.logs.some(l => /falling back to the safe spot \(health/.test(l)) && !Object.values(bot.controlState).some(Boolean) && bot.entity.position.distanceTo(SAFE) < 3) { ate = sim.ticks; bot.health = 12 }
    }
  })
  const last = w.G.state.lightUp.last
  context.diagnostic(`L2b ${JSON.stringify({ error: run.error && String(run.error.stack).slice(0, 300), value: run.value, last, hurtAt, ate, torches: torchesPlaced(w).map(p => p.at.join(',') + '@' + p.tick), at: bot.entity.position, logs: w.logs.filter(l => /LIGHTUP/.test(l)).slice(-8) })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.ok(hurtAt, 'the scene: hurt after the first torch')
  assert.ok(ate != null, 'the bot fell back to the safe spot')
  const fellBack = +w.logs.find(l => /falling back to the safe spot \(health/.test(l)).split(' ')[0]
  assert.deepEqual(torchesPlaced(w).filter(p => p.tick > fellBack), [], 'no torch placed after the fall-back')
  assert.ok(torchesPlaced(w).length <= hurtAt.placed + 1, 'at most the spot under way finished')
  assert.match(last.why, /^hurt \(health 8\)$/)
  assert.equal(last.retreats, 1, 'one fall-back: ' + JSON.stringify(last))
  assert.ok(bot.entity.position.distanceTo(SAFE) < 3, 'the run ends at the safe spot: ' + bot.entity.position)
  const fair = playedFairly(w, { placeOk: p => p.name === 'torch' && !inSealed(p.at) })
  context.diagnostic(`L2b metrics ${JSON.stringify({ hurtTick: hurtAt.tick, ateTick: ate, ...fair })}`)
}
test('L2b: hurt below abortHealth mid-run: the bot falls back to the safe spot and the run ends there, it does not go back into the caves on the next pass after eating a little', async context => {
  await L2b(context)
})

// L2c: the scheduler aborts the run while the bot walks to its second torch spot; the controls are let go, nothing is left half done, the journal says
// how far it got; the next run (a fresh task) finishes the caves with no torch placed twice or crowded.
async function L2c(context, libs) {
  const w = await cave(context, { libs })
  const { sim, bot } = w
  let aborted = null
  const run = await w.runIt(() => w.lightupStep.run(), 60000, { during: (ctx) => { if (!aborted && torchesPlaced(w).length === 1 && Object.values(bot.controlState).some(Boolean)) { aborted = sim.ticks; ctx.abort() } } })
  await sim.run(null, 10)
  context.diagnostic(`L2c ${JSON.stringify({ error: run.error && String(run.error.stack).slice(0, 200), aborted, notes: w.notes.slice(-2), controls: bot.controlState, goal: bot.pathfinder.goal })}`)
  assert.ok(aborted, 'the scene: aborted mid-walk')
  assert.equal(run.error && run.error.name, 'AbortError')
  assert.match(w.notes.at(-1), /light-up: aborted \(cancelled\) after \d+ s, 1 torches placed/)
  assert.deepEqual(Object.entries(bot.controlState).filter(([, held]) => held), [], 'no key held after the abort')
  assert.equal(bot.pathfinder.goal, null, 'no walk left running')
  const resumed = await w.runIt(() => w.lightupStep.run(), 60000)
  const last = w.G.state.lightUp.last
  context.diagnostic(`L2c resume ${JSON.stringify({ error: resumed.error && String(resumed.error.stack).slice(0, 200), last, torches: torchesPlaced(w).map(p => p.at.join(',')) })}`)
  assert.equal(resumed.error, undefined)
  assert.equal(last.left.dark, 0, JSON.stringify(last))
  const cells = torchesPlaced(w).map(p => cellKey(p.at))
  assert.equal(new Set(cells).size, cells.length, 'no cell twice')
  for (const p of torchesPlaced(w)) for (const q of torchesPlaced(w)) if (p !== q) assert.ok(['0', '1', '2'].some(i => Math.abs(p.at[i] - q.at[i]) >= 3), 'torch spacing: ' + p.at + ' ' + q.at)
  assert.deepEqual(darkCellsAt(w, roomAir), [], 'the room stays dark')
  const fair = playedFairly(w, { placeOk: p => p.name === 'torch' && !inSealed(p.at) })
  context.diagnostic(`L2c metrics ${JSON.stringify({ abortTick: aborted, torches: cells.length, ...fair })}`)
}
test('L2c: an abort mid-walk leaves the bot still and the state clean (the journal line says why); the resumed run lights the rest, every torch once, the room still dark', async context => {
  await L2c(context)
})

// ---------------------------------------------------------------- L3: Walter's wall across the tunnel ----------------------------------------------------------------
// L1's caves (no window), the tunnel 3 high at x -13..-7 (y 62..64) and Walter's cobblestone wall across it at x -10, two blocks high (y 62..63, z -1..1):
// light and the scan's "joined" test go over it through the open row at y 64, the bot cannot (a 2-block step). Everything west of the wall (the
// tunnel to x -28, pocket S) is planned and cannot be walked to. The walks stay plain: not one block of the wall is dug, nothing is placed from the
// wrong side of it, and the spots behind it are reported, not forced. Control: the same run with lightup's go-tos left at the navigator's
// production default (escalate: true) digs through the wall.
const WALL_X = -10
function walledCave(sim) {
  for (let x = -13; x <= -7; x++) for (let z = -1; z <= 1; z++) sim.clear(x, YP + 2, z)
  for (let z = -1; z <= 1; z++) for (let y = YP; y <= YP + 1; y++) sim.set(WALL_X, y, z, 'cobblestone')
}
const westOfWall = ([x]) => x < WALL_X
async function L3(context, libs) {
  const w = await cave(context, { window: null, extra: walledCave, libs })
  const { sim } = w
  const run = await w.runIt(() => w.lightupStep.run(), 60000)
  const last = w.G.state.lightUp.last
  context.diagnostic(`L3 ${JSON.stringify({ error: run.error && String(run.error.stack).slice(0, 300), value: run.value, last, dug: sim.dug.slice(0, 4), torches: torchesPlaced(w).map(p => p.at.join(',')), walks: w.walks.map(x => [x.ok, x.err, x.escalate, x.goal && x.goal.join(',')]).slice(0, 12), logs: w.logs.filter(l => /LIGHTUP/.test(l)).slice(-10) })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.deepEqual(sim.dug, [], 'not one block dug')
  for (let z = -1; z <= 1; z++) for (let y = YP; y <= YP + 1; y++) assert.equal(sim.blockName(WALL_X, y, z), 'cobblestone', 'Walter\'s wall stands')
  assert.ok(w.steps.every(s => s.at.x >= WALL_X + 1), 'never past the wall')
  assert.deepEqual(torchesPlaced(w).filter(p => westOfWall(p.at)), [], 'no torch behind the wall')
  assert.ok(last.placed >= 1, 'the near side is lit: ' + JSON.stringify(last))
  assert.ok(last.left.dark > 0, 'the far side is reported dark: ' + JSON.stringify(last))
  const fair = playedFairly(w, { placeOk: p => p.name === 'torch' && !westOfWall(p.at) })
  context.diagnostic(`L3 metrics ${JSON.stringify({ runTicks: run.ticks, failed: last.failed, leftDark: last.left.dark, ...fair })}`)
}
test('L3: Walter\'s cobblestone wall across the tunnel (the navigator at its production escalate: true): the bot lights the near side, digs nothing, never crosses, and reports the far side', async context => {
  await L3(context)
})
test('control: lightup\'s go-tos left at the navigator\'s default (escalate: true), L3 digs through Walter\'s wall', async context => {
  await assert.rejects(L3(context, lightupWith([['escalate: false', 'escalate: true']])), /not one block dug|wall stands|never past the wall/)
})

// ================================================================ brain/autopilot/mobfarm.js ================================================================
// The farm above (mobfarmbuild's finished farm: the plug in, the chest and its hopper fitted), carved into stone x -4..26, y 30..68, z -14..14. The bot
// waits in the kill corridor at its rest spot (2,40,0) with its stone sword and its own things (a bow and arrows, an iron sword, iron ingots, an iron
// shovel, bread). An OVERFLOW chest stands in a two-high niche in the corridor's north side at 4,40,1. Mobs that fell the 22 blocks land on the hopper
// in the pocket (12,40,0) with 2 health; the bot hits them from the kill spot K (9,40,0) through the slit (11,41,0): 2.7 blocks from the eye to the
// nearest side of a mob's hit box, in reach, and only the part of the mob above the rock under the slit (y 41+) can be seen from there.
const MF_BOUNDS = { x0: -4, x1: 26, y0: 30, y1: 68, z0: -14, z1: 14 }
const OVERFLOW = [4, Y0, 1]
const K = C.K, KV = new Vec3(K[0] + 0.5, K[1], K[2] + 0.5)
function carveKillLevel(sim, extra = () => {}) {
  sim.fill(MF_BOUNDS.x0, MF_BOUNDS.y0, MF_BOUNDS.z0, MF_BOUNDS.x1, MF_BOUNDS.y1, MF_BOUNDS.z1, 'stone')
  carveFarm(sim)
  sim.clear(OVERFLOW[0], OVERFLOW[1] + 1, OVERFLOW[2])
  sim.set(...OVERFLOW, 'chest', { facing: 'south', type: 'single', waterlogged: false })
  extra(sim)
}
const MF_OWN = { stone_sword: 1, bread: 8, bow: 1, arrow: 16, iron_sword: 1, iron_ingot: 5, iron_shovel: 1 }
const FARM_WALLS = new Set([C.wallBelowSlit, C.wallAboveSlit].map(cellKey))
async function farm(context, o = {}) {
  const w = await world(context, { prefix: 'mobfarm-', pos: o.pos || [REST[0] + 0.5, Y0, REST[2] + 0.5], bounds: MF_BOUNDS, inv: { ...MF_OWN, ...(o.inv || {}) }, build: sim => carveKillLevel(sim, o.extra), libs: o.libs,
    cfg: farmConfig({ overflow: [OVERFLOW], ...(o.cfg || {}) }), chests: [[C.chest, o.farmChest || []], [OVERFLOW, o.overflowChest || []]] })
  const ownKept = () => { for (const [item, n] of Object.entries(MF_OWN)) assert.equal(w.sim.count(item), n, 'its own ' + item + ' kept: ' + JSON.stringify(w.sim.inv())) }
  // mobs land in the pocket at the given ticks after the run starts
  const arrivals = (list) => { let t0 = null; return () => { if (t0 == null) t0 = w.sim.ticks; for (const a of list) if (!a.e && w.sim.ticks - t0 >= a.at) a.e = w.mobs.spawn(a.name, POCKET_AT, { health: a.health || 2 }) } }
  return { ...w, ownKept, arrivals }
}
const farmFair = (w) => playedFairly(w)
// the ticks the bot stood still at the kill spot (feet within 0.8 of its centre, moving under 0.02): walking through it on the way to the stair is not standing there
const atKillSpot = (w) => w.steps.filter(s => s.at.distanceTo(KV) < 0.8 && s.distance < 0.02)

// ---------------------------------------------------------------- MF1: the kill through the slit, the farm chest ----------------------------------------------------------------
async function MF1(context, libs) {
  const w = await farm(context, { libs, farmChest: [{ name: 'rotten_flesh', count: 7 }] })
  const { sim } = w
  const mobs = [{ name: 'zombie', at: 0 }, { name: 'skeleton', at: 0 }, { name: 'zombie', at: 60 }]
  const land = w.arrivals(mobs)
  land()
  assert.equal(w.mobfarmStep.need(), true, 'mobs in the pocket: the step wants to run')
  const run = await w.runIt(() => w.mobfarmStep.run(), 20000, { during: land })
  const st = w.G.state
  context.diagnostic(`MF1 ${JSON.stringify({ error: run.error && String(run.error.stack).slice(0, 300), value: run.value, notes: w.notes, swings: w.swings.ok.length, refusedSwings: w.swings.refused.slice(0, 3), deaths: w.swings.deaths.length, opens: w.opens, chest: w.chestApi.contentsOf(C.chest), mobFarm: st.mobFarm, walks: w.walks.map(x => [x.ok, x.goal && x.goal.join(','), x.at.join(',')]) })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.equal(run.value, true)
  assert.deepEqual(w.swings.refused, [], 'every swing in reach, the crosshair on the mob through the slit')
  assert.equal(w.swings.deaths.length, 3, 'all three mobs killed')
  assert.equal(w.swings.ok.length, 3, 'one hit each (2 health, a stone sword)')
  assert.ok(w.swings.ok.every(s => s.d <= MELEE), 'in reach')
  assert.match(w.notes.at(-1), /mob farm: 3 mobs finished \(3 hits\)/)
  // every hit from the kill spot
  for (const s of w.swings.ok) assert.ok(new Vec3(s.eye[0], s.eye[1] - 1.62, s.eye[2]).distanceTo(KV) < 0.8, 'hit from the kill spot: ' + JSON.stringify(s))
  // the drops came down the hopper; the chest was looked into from the chest spot (in reach, in view) and is not full: nothing taken out
  assert.deepEqual(w.chestApi.contentsOf(C.chest), { rotten_flesh: 9, bone: 1, arrow: 1 })
  assert.ok(w.opens.some(o => o.chest === cellKey(C.chest)), 'the farm chest was checked')
  assert.equal(st.mobChestFull, false)
  w.ownKept()
  for (const c of FARM_WALLS) assert.equal(sim.blockName(...c.split(',').map(Number)), 'stone', 'the rock round the slit stands')
  const fair = farmFair(w)
  context.diagnostic(`MF1 metrics ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
}
test('MF1: three mobs in the pocket: the bot walks to the kill spot without digging, kills each with one hit through the slit (in reach, the crosshair on the mob, never through the rock), checks the farm chest from the chest spot, keeps its own things', async context => {
  await MF1(context)
})

// MF1b: the farm chest is full (24 of 27 slots: 20 stacks of rotten flesh, 4 of bones). Its loot goes into the overflow chest; the bot's own bow,
// arrows, iron sword, iron ingots and iron shovel stay in its bag (they look like farm loot by name: arrows, bows, swords, iron ingots and shovels drop
// from mobs too).
async function MF1b(context, libs) {
  const full = [...Array(20)].map(() => ({ name: 'rotten_flesh', count: 64 })).concat([...Array(4)].map(() => ({ name: 'bone', count: 64 })))
  const w = await farm(context, { libs, farmChest: full })
  const { sim } = w
  const land = w.arrivals([{ name: 'zombie', at: 0 }])
  land()
  const run = await w.runIt(() => w.mobfarmStep.run(), 30000, { during: land })
  const overflow = w.chestApi.contentsOf(OVERFLOW), farmChest = w.chestApi.contentsOf(C.chest)
  context.diagnostic(`MF1b ${JSON.stringify({ error: run.error && String(run.error.stack).slice(0, 300), notes: w.notes, overflow, farmChest, bag: sim.inv(), opens: w.opens.map(o => o.chest), logs: w.logs.slice(-6) })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.equal(w.swings.deaths.length, 1)
  w.ownKept()
  assert.deepEqual(overflow, { rotten_flesh: 1281, bone: 256 }, 'the farm loot (and the new kill\'s drop) went into the overflow chest, nothing of the bot\'s')
  assert.deepEqual(farmChest, {}, 'the farm chest is empty again')
  assert.deepEqual(Object.keys(sim.inv()).sort(), Object.keys(MF_OWN).sort(), 'no loot left in the bag')
  const fair = farmFair(w)
  context.diagnostic(`MF1b metrics ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
}
test('MF1b: the farm chest full: its loot is moved into the overflow chest, and only its loot: the bot\'s own bow, arrows, iron sword, iron ingots and shovel stay in the bag', async context => {
  await MF1b(context)
})

// ---------------------------------------------------------------- MF2: a walled corridor, a creeper, getting hurt, an abort ----------------------------------------------------------------
// MF2a: Walter's cobblestone wall across the kill corridor at x 5 (y 40..41): the kill spot, the stair to the chest and the overflow chest's niche side
// are all behind it... the overflow niche (x 4) is in front. Mobs in the pocket. The navigator is at its production default escalate: true. The bot digs
// nothing, opens nothing it cannot reach, and the step ends (it does not hang on a chest out of reach) with a note; the next look waits a minute.
const KWALL_X = 5
const killWall = (sim) => { for (let y = Y0; y <= Y0 + 1; y++) sim.set(KWALL_X, y, 0, 'cobblestone') }
async function MF2a(context, libs) {
  const w = await farm(context, { libs, extra: killWall })
  const { sim } = w
  w.arrivals([{ name: 'zombie', at: 0 }])()
  const run = await w.runIt(() => w.mobfarmStep.run(), 20000)
  context.diagnostic(`MF2a ${JSON.stringify({ error: run.error && String(run.error.stack).slice(0, 300), value: run.value, notes: w.notes, refusals: w.refusals, dug: sim.dug, walks: w.walks.map(x => [x.ok, x.err, x.escalate, x.goal && x.goal.join(',')]), at: w.bot.entity.position })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.deepEqual(sim.dug, [], 'nothing dug')
  for (let y = Y0; y <= Y0 + 1; y++) assert.equal(sim.blockName(KWALL_X, y, 0), 'cobblestone', 'Walter\'s wall stands')
  assert.ok(w.steps.every(s => s.at.x < KWALL_X), 'never past the wall')
  assert.ok(w.notes.some(n => /could not reach the kill spot/.test(n)), JSON.stringify(w.notes))
  assert.deepEqual(w.refusals, [], 'no chest opened out of reach')
  assert.equal(run.value, false, 'nothing done')
  assert.ok(w.G.state.mobIdleUntil > Date.now(), 'the next look waits')
  assert.equal(w.mobfarmStep.need(), false, 'and need() does not ask again at once for the same mob')
  w.ownKept()
  const fair = farmFair(w)
  context.diagnostic(`MF2a metrics ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
}
test('MF2a: Walter\'s wall across the kill corridor (the navigator at escalate: true): nothing dug, no chest opened out of reach, the step ends with a note and waits', async context => {
  await MF2a(context)
})
test('control: mobfarm\'s go-tos left at the navigator\'s default (escalate: true), MF2a digs through Walter\'s wall', async context => {
  await assert.rejects(MF2a(context, { mobfarm: loadMutated('../brain/autopilot/mobfarm', { '../brain/autopilot/mobfarm': [['escalate: false', 'escalate: true']] }) }), /nothing dug|wall stands|never past the wall/)
})

// MF2b: a creeper lands in the pocket (with a zombie). From the kill spot it is 3 blocks away: a creeper lights its fuse when a player it can see is within
// 3 (feet to feet). The bot kills both through the slit; it is never within 3 of the creeper while the creeper can see it (the chest spot down the stair is
// 2 from the pocket, but behind rock).
test('MF2b: a creeper in the pocket: killed through the slit from the kill spot, the bot never within the creeper\'s fuse range (3 blocks)', async context => {
  const w = await farm(context)
  const land = w.arrivals([{ name: 'creeper', at: 0, health: 4 }, { name: 'zombie', at: 0 }])
  land()
  const creeper = Object.values(w.bot.entities).find(e => e.name === 'creeper')
  const run = await w.runIt(() => w.mobfarmStep.run(), 20000, { during: land })
  context.diagnostic(`MF2b ${JSON.stringify({ error: run.error && String(run.error.stack).slice(0, 300), notes: w.notes, closest: w.creeperClose.get(creeper.id), closestInSight: w.creeperSeen.get(creeper.id), swings: w.swings.ok.map(s => s.mob + ' ' + s.d), refused: w.swings.refused.slice(0, 2) })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.equal(w.swings.deaths.length, 2)
  assert.ok(!(w.creeperSeen.get(creeper.id) <= 3), 'never within the fuse range in the creeper\'s sight: ' + w.creeperSeen.get(creeper.id))
  w.ownKept()
  const fair = farmFair(w)
  context.diagnostic(`MF2b metrics ${JSON.stringify({ closest: w.creeperClose.get(creeper.id), closestInSight: w.creeperSeen.get(creeper.id), ...fair })}`)
})

// MF2c: the bot is hurt (health 6) when a skeleton lands in the pocket: skeletons shoot through the slit, and the step's own rule stops a pass under 8.
// It must not go and stand at the slit to find that out; it still looks after the chest (the chest spot is down the stair, out of the slit's line; the
// stair starts in the kill spot's column, so the walk passes through it).
async function MF2c(context, libs) {
  const w = await farm(context, { libs })
  w.bot.health = 6
  w.arrivals([{ name: 'skeleton', at: 0 }])()
  const run = await w.runIt(() => w.mobfarmStep.run(), 20000)
  context.diagnostic(`MF2c ${JSON.stringify({ error: run.error && String(run.error.stack).slice(0, 300), value: run.value, notes: w.notes, atK: atKillSpot(w).length, walks: w.walks.map(x => [x.ok, x.goal && x.goal.join(',')]) })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.deepEqual(atKillSpot(w).map(s => s.tick).slice(0, 3), [], 'never stopped at the slit while hurt')
  assert.equal(w.swings.ok.length, 0)
  assert.ok(w.notes.some(n => /health 6/.test(n)), JSON.stringify(w.notes))
  assert.ok(w.G.state.mobIdleUntil > Date.now(), 'the next look waits')
  w.ownKept()
  farmFair(w)
}
test('MF2c: hurt (health 6) with a skeleton in the pocket: the bot does not go and stand at the slit, says why, and waits', async context => {
  await MF2c(context)
})

// MF2d: the scheduler aborts the step right after the first kill (two more mobs in the pocket). The AbortError reaches the scheduler, the reflexes get
// the shaft's mobs back (bot._mobFarmWork off), no key is held, no chest window open; the next run kills the rest and checks the chest.
test('MF2d: an abort in the middle of the kill pass leaves the bot still and its state clean; the next run kills the rest', async context => {
  const w = await farm(context)
  const { sim, bot } = w
  const land = w.arrivals([{ name: 'zombie', at: 0 }, { name: 'zombie', at: 0 }, { name: 'skeleton', at: 0 }])
  land()
  let aborted = null
  const run = await w.runIt(() => w.mobfarmStep.run(), 20000, { during: (ctx) => { if (!aborted && w.swings.deaths.length === 1) { aborted = sim.ticks; ctx.abort('preempted') } } })
  await sim.run(null, 5)
  context.diagnostic(`MF2d ${JSON.stringify({ error: run.error && String(run.error).slice(0, 200), aborted, work: bot._mobFarmWork, controls: bot.controlState, deaths: w.swings.deaths.length, notes: w.notes })}`)
  assert.ok(aborted)
  assert.equal(run.error && run.error.name, 'AbortError')
  assert.equal(bot._mobFarmWork, false, 'the reflexes have the shaft\'s mobs back')
  assert.deepEqual(Object.entries(bot.controlState).filter(([, held]) => held), [])
  assert.equal(w.swings.deaths.length, 1)
  const again = await w.runIt(() => w.mobfarmStep.run(), 20000)
  context.diagnostic(`MF2d resume ${JSON.stringify({ error: again.error && String(again.error).slice(0, 200), notes: w.notes.slice(-2), deaths: w.swings.deaths.length })}`)
  assert.equal(again.error, undefined)
  assert.equal(w.swings.deaths.length, 3, 'the rest killed')
  assert.match(w.notes.at(-1), /mob farm: 2 mobs finished \(2 hits\)/)
  assert.ok(w.opens.some(o => o.chest === cellKey(C.chest)), 'the chest checked')
  w.ownKept()
  const fair = farmFair(w)
  context.diagnostic(`MF2d metrics ${JSON.stringify({ abortTick: aborted, ...fair })}`)
})

// MF2e: the farm chest is full and the overflow chest stands in a cell walled off from the corridor (Walter has not dug the way to it yet: 6,40,4 behind
// rock). The loot comes out of the farm chest, the overflow chest is not opened through the rock, the step ends and the bot carries the loot (and
// knows which of its things are loot). Walter digs the way (6,40..41,1..3); the next run, the farm chest no longer full, stores the carried loot.
const FAR_OVERFLOW = [6, Y0, 4]
async function MF2e(context, libs) {
  const full = [...Array(20)].map(() => ({ name: 'rotten_flesh', count: 64 })).concat([...Array(4)].map(() => ({ name: 'bone', count: 64 })))
  const w = await farm(context, { libs, farmChest: full, cfg: { overflow: [FAR_OVERFLOW] }, extra: sim => sim.set(...FAR_OVERFLOW, 'chest', { facing: 'north', type: 'single', waterlogged: false }) })
  const { sim } = w
  w.chestApi.slotsOf(OVERFLOW).fill(null)
  // the walled chest is a container of its own
  const far = installFarChest(w)
  w.arrivals([{ name: 'zombie', at: 0 }])()
  const run = await w.runIt(() => w.mobfarmStep.run(), 30000)
  context.diagnostic(`MF2e ${JSON.stringify({ error: run.error && String(run.error.stack).slice(0, 300), notes: w.notes, refusals: w.refusals, carried: w.G.state.mobLoot, bag: sim.inv(), far: far.contents() })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.deepEqual(w.refusals, [], 'the walled-off chest was not opened through the rock')
  assert.deepEqual(w.G.state.mobLoot, { rotten_flesh: 1281, bone: 256 }, 'the loot it carries is known')
  w.ownKept()
  // Walter digs the way to it
  for (let z = 1; z <= 3; z++) for (let y = Y0; y <= Y0 + 1; y++) sim.clear(FAR_OVERFLOW[0], y, z)
  w.arrivals([{ name: 'zombie', at: 0 }])()
  const again = await w.runIt(() => w.mobfarmStep.run(), 30000)
  context.diagnostic(`MF2e again ${JSON.stringify({ error: again.error && String(again.error.stack).slice(0, 300), notes: w.notes.slice(-2), carried: w.G.state.mobLoot, bag: sim.inv(), far: far.contents() })}`)
  assert.equal(again.error, undefined)
  assert.deepEqual(far.contents(), { rotten_flesh: 1281, bone: 256 }, 'the carried loot is stored once the chest can be reached')
  assert.deepEqual(w.G.state.mobLoot, {})
  w.ownKept()
  assert.deepEqual(Object.keys(sim.inv()).sort(), Object.keys(MF_OWN).sort(), 'no loot left in the bag')
  const fair = farmFair(w)
  context.diagnostic(`MF2e metrics ${JSON.stringify(fair)}`)
}
// a single chest at FAR_OVERFLOW with the same reach and sight rules as the others
function installFarChest(w) {
  const slots = Array(27).fill(null), prev = w.bot.openContainer
  w.bot.openContainer = async (block) => {
    if (key(block.position) !== cellKey(FAR_OVERFLOW)) return prev(block)
    if (!w.rules.usable(block)) { w.refusals.push({ chest: cellKey(FAR_OVERFLOW), distance: +w.rules.distance(block).toFixed(2), tick: w.sim.ticks }); return new Promise(() => {}) }
    await w.rules.nextTick()
    w.opens.push({ chest: cellKey(FAR_OVERFLOW), distance: +w.rules.distance(block).toFixed(2), tick: w.sim.ticks })
    return {
      inventoryStart: 27, containerItems: () => slots.filter(Boolean).map(s => ({ ...s, type: mcData.itemsByName[s.name].id })),
      async withdraw() { throw new Error('not in this lab') },
      async deposit(type, metadata, count) {
        await w.rules.nextTick()
        const name = mcData.items[type].name, carried = bagItem(w.bot, name), max = mcData.itemsByName[name].stackSize
        let left = Math.min(count, carried ? carried.count : 0); const wanted = left
        for (const s of slots) if (s && s.name === name && left > 0) { const m = Math.min(left, max - s.count); s.count += m; left -= m }
        while (left > 0) { const i = slots.findIndex(s => !s); if (i < 0) break; slots[i] = { name, count: Math.min(left, max) }; left -= slots[i].count }
        if (left === wanted) throw new Error('nothing deposited')
        carried.count -= wanted - left
      },
      close() {}
    }
  }
  return { contents: () => { const o = {}; for (const s of slots) if (s) o[s.name] = (o[s.name] || 0) + s.count; return o } }
}
test('MF2e: the overflow chest walled off: the farm chest\'s loot is carried, never an open through the rock; once Walter digs the way, the next run stores what it carries', async context => {
  await MF2e(context)
})

// MF2f: the bot has only a wooden sword. It looks for cobblestone for a stone one in the stores site.json lists (Walter's rule for the birch farm's stores);
// the store is in a sealed cell (0,40,3) two blocks from the corridor, behind rock. It is not opened through the rock; the pass is done with the wooden
// sword.
const SEALED_STORE = [0, Y0, 3]
async function MF2f(context, libs) {
  const w = await farm(context, { libs, inv: { stone_sword: 0, wooden_sword: 1 }, extra: sim => sim.set(...SEALED_STORE, 'chest', { facing: 'north', type: 'single', waterlogged: false }) })
  fs.writeFileSync(w.api.statePath('site.json'), JSON.stringify({ stores: [SEALED_STORE] }))
  const prev = w.bot.openContainer
  w.bot.openContainer = async (block) => {
    if (key(block.position) !== cellKey(SEALED_STORE)) return prev(block)
    if (!w.rules.usable(block)) { w.refusals.push({ chest: cellKey(SEALED_STORE), distance: +w.rules.distance(block).toFixed(2), tick: w.sim.ticks }); return new Promise(() => {}) }
    await w.rules.nextTick()
    return { inventoryStart: 27, containerItems: () => [{ name: 'cobblestone', count: 32, type: mcData.itemsByName.cobblestone.id }], async withdraw(type, m, n) { await w.rules.nextTick(); w.sim.give('cobblestone', n) }, async deposit() {}, close() {} }
  }
  w.arrivals([{ name: 'zombie', at: 0 }])()
  const run = await w.runIt(() => w.mobfarmStep.run(), 20000)
  context.diagnostic(`MF2f ${JSON.stringify({ error: run.error && String(run.error.stack).slice(0, 300), notes: w.notes, refusals: w.refusals, bag: w.sim.inv() })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.deepEqual(w.refusals, [], 'the sealed store was not opened through the rock')
  assert.equal(w.swings.deaths.length, 1, 'the pass done with the wooden sword')
  assert.equal(w.swings.ok[0] && w.bot.heldItem && w.bot.heldItem.name, 'wooden_sword')
  const fair = farmFair(w)
  context.diagnostic(`MF2f metrics ${JSON.stringify(fair)}`)
}
test('MF2f: only a wooden sword, the cobblestone store behind rock: the store is not opened through the rock, the pass is done with the wooden sword', async context => {
  await MF2f(context)
})

// ================================================================ Wave 13A: every fix taken back alone ================================================================
// The production file compiled from changed text (the fix reverted, everything else as shipped); the scenario that pins the fix must fail again.
const MFR = '../brain/autopilot/mobfarm'
const mobfarmWith = (changes) => ({ mobfarm: loadMutated(MFR, { [MFR]: changes }) })
const MUTANTS = {
  // lightup.js
  L1_TOP_FACE: [LU, [['&& topInView(F)', '&& S.canSee(S.block(F))']]],
  L2_CREEPER: [LU, [["        if (postponedOnce.has(key) && near(9).some(e => e.name === 'creeper')) { log('LIGHTUP', `${key} left for a later run: a creeper is still by it`); continue }\n", '']]],
  L3_HURT_ENDS_RUN: [LU, [['      if (hurt || !progress) break', '      if (!progress) break']]],
  L4_HURT_HEALTH: [LU, [["res.why = 'hurt (health ' + hp + ')'", "res.why = 'hurt (health ' + Math.round(bot.health) + ')'"]]],
  L5_ABORT_REASON: [LU, [["${e.reason || (S.ctx && S.ctx.reason) || 'no reason'}", "${e.reason || 'no reason'}"]]],
  // mobfarm.js
  M1_REACH: [MFR, [['const vs = victims(c).map(e => ({ e, aim: aimAt(e) })).filter(x => x.aim)', 'const vs = victims(c).filter(e => S.eye().distanceTo(e.position.offset(0, (e.height || 1.8) * 0.4, 0)) <= 3.2).map(e => ({ e, aim: aimAt(e) })).filter(x => x.aim)']]],
  M2_AIM: [MFR, [['await bot.lookAt(aim, true)', 'await bot.lookAt(e.position.offset(0, Math.min(0.6, (e.height || 1.8) * 0.3), 0), true)']]],
  M3_ONLY_LOOT: [MFR, [
    ['    const loot = () => Object.entries(carried()).some(([n, k]) => k > 0 && S.count(n) > 0)\n', "    const LOOT = /rotten_flesh|bone|arrow|string|spider_eye|gunpowder|ender_pearl|glass_bottle|redstone|glowstone|sugar|potato|carrot|iron_ingot|gold_ingot|_helmet|_chestplate|_leggings|_boots|^bow$|_sword|_shovel|emerald|^stick$|poisonous_potato|baked_potato/\n    const loot = () => S.items().some(i => LOOT.test(i.name) && !/stone_sword|^stick$|^baked_potato$/.test(i.name))\n"],
    ['        for (const [name, owed] of Object.entries(carried())) {\n          const it = S.items().find(i => i.name === name), n = Math.min(owed, S.count(name))\n          if (!it || n <= 0) { delete carried()[name]; continue }\n          const had = S.count(name)\n          try { await b2.deposit(it.type, null, n) } catch { /* that chest is full */ }\n          const put = had - S.count(name); stored += put\n          if (owed - put > 0 && S.count(name) > 0) { carried()[name] = Math.min(owed - put, S.count(name)); break } else delete carried()[name]\n        }\n',
      '        for (const it of S.items().filter(i => (LOOT.test(i.name) || /_shovel$/.test(i.name)) && !/stone_sword|^stick$|^baked_potato$/.test(i.name))) { try { await b2.deposit(it.type, null, it.count); stored += it.count } catch { break } }\n']]],
  M3b_CARRIED_ANYTIME: [MFR, [['    if (!moved && !loot()) return 0', '    if (!moved && !(st.mobChestFull && loot())) return 0']]],
  M4a_FARM_CHEST_REACH: [MFR, [["    if (!canOpen(S.block(cp))) { note('mob farm: the farm chest is out of reach from here'); return 0 }\n", '']]],
  M4b_OVERFLOW_REACH: [MFR, [['      if (!canOpen(S.block(v(...q)))) return false\n', '']]],
  M4c_STORE_REACH: [MFR, [['          if (!canOpen(S.block(v(...q)))) continue\n', '']]],
  M5_HURT_NO_SLIT: [MFR, [["    if (bot.health < 8) { note('mob farm: health ' + Math.round(bot.health) + ', not going to the slit'); return { hits: 0, kills: 0 } }\n", '']]],
  M6_KILL_COUNT: [MFR, [['hits++; before.add(e.id) }', 'hits++ }']]],
}
const mutantLibs = (k) => { const [file, changes] = MUTANTS[k]; return file === LU ? lightupWith(changes) : mobfarmWith(changes) }
const KILLS = [
  ['L1_TOP_FACE', L1b, 'L1b: the top face clicked from below (refused), the shelf left dark'],
  ['L2_CREEPER', L2a, 'L2a: a torch placed two blocks from the creeper'],
  ['L3_HURT_ENDS_RUN', L2b, 'L2b: back into the caves on the next pass, a torch after the fall-back'],
  ['L4_HURT_HEALTH', L2b, 'L2b: the run line names the health after eating, not the 8 that sent it back'],
  ['L5_ABORT_REASON', L2c, 'L2c: the journal says "aborted (no reason)"'],
  ['M1_REACH', MF1, 'MF1: no mob in reach by the old measure, 0 hits'],
  ['M2_AIM', MF1, 'MF1: swings aimed behind the rock under the slit'],
  ['M3_ONLY_LOOT', MF1b, 'MF1b: the bot\'s own bow, arrows, iron sword, ingots and shovel go into the overflow chest'],
  ['M3b_CARRIED_ANYTIME', MF2e, 'MF2e: the carried loot stays in the bag once the way is open'],
  ['M4a_FARM_CHEST_REACH', MF2a, 'MF2a: the farm chest opened from behind Walter\'s wall: the step hangs'],
  ['M4b_OVERFLOW_REACH', MF2e, 'MF2e: the walled-off overflow chest opened through the rock: the step hangs'],
  ['M4c_STORE_REACH', MF2f, 'MF2f: the sealed store opened through the rock: the step hangs'],
  ['M5_HURT_NO_SLIT', MF2c, 'MF2c: the hurt bot stands at the slit'],
  ['M6_KILL_COUNT', MF1, 'MF1: "2 mobs finished (3 hits)" with three dead'],
]
for (const [k, scene, what] of KILLS) {
  test(`mutation ${k} taken back: ${what}`, async context => {
    let caught = null
    await assert.rejects(scene(context, mutantLibs(k)), e => { caught = e; return true })
    context.diagnostic(`${k} killed by ${scene.name}: ${String(caught && caught.message).split('\n')[0].slice(0, 200)}`)
  })
}
