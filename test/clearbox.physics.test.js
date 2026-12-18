'use strict'
// brain/clearbox (Walter's top-down, serpentine box clearing, 2026-11-01) on REAL mineflayer-pathfinder + prismarine-physics
// (tools/ladderlab/world over test/nav.helpers): offline, virtual time, no server. The module is loaded through its own register(api), driven by
// its own chat commands ("clear box", "clearbox status", "clearbox stop", "torch chest x y z") and run as its own scheduler task (task.run(ctx));
// a restart (crash) is a second register(api) on the same state directory. Its body is the REAL autopilot skills (brain/autopilot/skills.js:
// S.goto, S.digBlock, S.pickup, S.placeNear, ...) over the real Navigator at its PRODUCTION default `escalate: true` (a go-to the plain planner
// cannot solve digs, bridges and pillars unless the caller passes escalate: false), and the real brain/los.js, wired as brain/index.js wires them.
//
// Model rules (what the lab enforces; a breach is refused and recorded in sim.refused):
//   - dig: the eye within 4.5 of the block (eye to the nearest point of its cube) and a clear ray from the eye to its centre or one of its six
//     face points. Dig time is prismarine-block's vanilla digTime for the item in hand, 5x slower while airborne. Drops are ITEM ENTITIES at
//     the block (stone -> cobblestone, only with a tool that harvests it): they fall to the first solid block and are picked up after 10
//     ticks when the player's box grown by 1 sideways and 0.5 up/down touches them, and only when the bag has room for them (a free slot, or
//     a stack of that item that is not full). A dig next to (6 sides) water or lava is recorded as a breach.
//   - place: target cell empty, the clicked face within 4.5 of the eye, turned to the eye and in view, never a solid block into the player.
//   - containers: an open is refused (and HANGS, as an out-of-reach open does on a server: nothing answers) beyond 4.5 from the eye to the
//     block's centre or without the crosshair on it (a ray from the eye that first hits the chest's shape). A chest under a full block does
//     not open (vanilla): the open hangs, it is not a rule breach.
//   - the bag: `cap` slots for the job (the rest of the 36 hold the bot's other belongings); each item kind takes ceil(count / stackSize).
//   - fairness: every physics tick on the ground moves under 0.35 blocks, an airborne one under 0.52; the only larger steps are the
//     pathfinder's recentring on an idle tick. Every walk is plain (escalate: false). No dig outside the box, no placement unless allowed.
//   - the scheduler: ctx as brain/scheduler.js makes it (checkpoint, sleep, onAbort, the task's abort hook on cancel); scheduler.cancel
//     aborts the running task. setTimeout, setInterval and Date.now run on the lab's virtual clock (the module's 15 s watchdog included).
// NOT modelled (unproven on a live server): mobs (M.defend) and lighting (M.torch: the autopilot moves are absent), hunger, fall damage,
// liquid FLOW (the liquids are still source blocks), gravel and sand falling, server-side inventory desync, real window/packet latency,
// chunk loading, item merging and despawn, tool wear, crafting (no wood or table in these worlds).
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const Module = require('node:module')
const { rig, Vec3, mcData } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSkills = require('../brain/autopilot/skills')
const makeSafehand = require('../brain/safehand')
const losLib = require('../brain/los')
const { goals } = require('mineflayer-pathfinder')

const REACH = 4.5
const CHEST_SLOTS = 27
const key = (p) => `${p.x},${p.y},${p.z}`
const cellKey = (a) => a.join(',')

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
const clearboxWith = (changes) => loadMutated('../brain/clearbox', { '../brain/clearbox/index.js': changes })

// ---------------------------------------------------------------- virtual time, step log, fairness ----------------------------------------------------------------

function virtualTime(context, sim, bot, clock) {
  const began = Date.now()
  context.mock.method(Date, 'now', () => began + sim.now() + clock.skew)
  const timers = new Set(), intervals = new Set()
  const realClearTimeout = global.clearTimeout, realClearInterval = global.clearInterval
  context.mock.method(global, 'setTimeout', (fn, ms = 0, ...args) => {
    const handle = { at: sim.now() + Math.max(0, ms), fn, args, unref: () => handle, ref: () => handle, hasRef: () => false }
    timers.add(handle)
    return handle
  })
  context.mock.method(global, 'clearTimeout', handle => { if (!timers.delete(handle)) realClearTimeout(handle) })
  const interval = () => context.mock.method(global, 'setInterval', (fn, ms = 0, ...args) => {
    const handle = { every: Math.max(1, ms), at: sim.now() + Math.max(1, ms), fn, args, unref: () => handle, ref: () => handle, hasRef: () => false }
    intervals.add(handle)
    return handle
  })
  context.mock.method(global, 'clearInterval', handle => { if (!intervals.delete(handle)) realClearInterval(handle) })
  bot.on('physicsTick', () => {
    for (const handle of [...timers]) if (handle.at <= sim.now() && timers.delete(handle)) handle.fn(...handle.args)
    for (const handle of [...intervals]) while (intervals.has(handle) && handle.at <= sim.now()) { handle.at += handle.every; handle.fn(...handle.args) }
  })
  // every interval fires now (a timer tick at a moment the scenario picks: any moment is a valid schedule)
  const fireIntervals = () => { for (const handle of [...intervals]) handle.fn(...handle.args) }
  return { virtualIntervals: interval, fireIntervals }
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
    steps.push({ tick: sim.ticks, distance: Math.hypot(here.x - last.x, here.z - last.z), recentred: idle && (snapped(here.x, last.x) || snapped(here.z, last.z)), airborne: !!bot.controlState.jump || !bot.entity.onGround })
    last = here.clone()
  })
  return steps
}
const walkedOf = steps => steps.reduce((sum, step) => sum + step.distance, 0)

// every dig and place allowed by `digOk` / `placeOk` (default: none), nothing refused; every walk plain; every tick a physics step
function playedFairly(sim, walks, steps, { digOk = () => false, placeOk = () => false } = {}) {
  assert.deepEqual(sim.dug.filter(dig => !digOk(dig)), [], 'no unauthorised dig')
  assert.deepEqual(sim.placed.filter(place => !placeOk(place)), [], 'no unauthorised placement')
  assert.deepEqual(sim.refused, [], 'nothing refused (reach, line of sight, a face turned away, an occupied cell)')
  for (const walk of walks) assert.deepEqual([walk.escalate, !!walk.startAtDig], [false, false], 'a plain walk: ' + JSON.stringify(walk))
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  const biggest = Math.max(0, ...physics.map(step => step.distance))
  assert.ok(physics.every(step => step.distance < (step.airborne ? 0.52 : 0.35)), JSON.stringify(physics.filter(step => step.distance >= (step.airborne ? 0.52 : 0.35))))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  assert.ok(snaps.length <= walks.length, JSON.stringify({ snaps: snaps.length, walks: walks.length }))
  return { ticks: steps.length, walked: +walkedOf(steps).toFixed(1), maxPhysicsStep: +biggest.toFixed(3), snaps: snaps.length, walks: walks.length, digs: sim.dug.length, places: sim.placed.length }
}
function tmpDir(context, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

// ---------------------------------------------------------------- hands: digging with real dig times, item entities, placing ----------------------------------------------------------------

const FACE_POINTS = [[0, 0, 0], [0.45, 0, 0], [-0.45, 0, 0], [0, 0.45, 0], [0, -0.45, 0], [0, 0, 0.45], [0, 0, -0.45]]
const DROPS = { stone: 'cobblestone', cobblestone: 'cobblestone', dirt: 'dirt', grass_block: 'dirt', granite: 'granite', andesite: 'andesite', diorite: 'diorite', chest: 'chest', furnace: 'furnace', torch: 'torch' }
const LIQUID = /^(water|lava)$/
const SIX = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]

function installHands(sim, bot, bag) {
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const hitDistance = (block) => {
    const e = eye(), p = block.position
    const d = (v, lo) => Math.max(lo - v, 0, v - (lo + 1))
    return Math.hypot(d(e.x, p.x), d(e.y, p.y), d(e.z, p.z))
  }
  const seen = (block) => FACE_POINTS.some(([dx, dy, dz]) => {
    const from = eye(), point = block.position.offset(0.5 + dx, 0.5 + dy, 0.5 + dz), offset = point.minus(from), length = offset.norm()
    if (length < 1e-6) return true
    const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.01)
    return !!hit && key(hit.position) === key(block.position)
  })

  // item entities: vanilla pickup box, 10 tick delay, they fall 0.4 a tick onto the first solid block; picked up only with room in the bag
  let nextId = 1000
  const pickups = [], spawned = []
  const spawn = (name, count, at) => {
    const entity = { id: ++nextId, name: 'item', displayName: 'Item', type: 'object', position: at.clone(), height: 0.25, age: 0, itemName: name, count, getDroppedItem: () => ({ name, count }) }
    bot.entities[entity.id] = entity
    spawned.push({ name, count, tick: sim.ticks })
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

  const refuse = (why, at) => { sim.refused.push({ tick: sim.ticks, why, at }); throw new Error('refused: ' + why) }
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
    sim.clear(...at)
    sim.dug.push({ tick: sim.ticks, name, at, held: hand ? hand.name : null, onGround, ticks, wet, from: bot.entity.position.floored().toArray() })
    const harvest = block.harvestTools ? !!(hand && block.harvestTools[hand.type]) : true
    if (DROPS[name] && harvest) spawn(DROPS[name], 1, block.position.offset(0.5, 0.25, 0.5))
    bot.emit('blockUpdate', block, bot.blockAt(block.position))
  }
  // place: the target cell empty (not liquid), the clicked face within reach, turned to the eye and in view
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
    const cur = bot.blockAt(t)
    if (!cur || cur.boundingBox !== 'empty' || LIQUID.test(cur.name)) refuse('cell-not-empty', at)
    const fc = ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5)
    if (eye().distanceTo(fc) > REACH) refuse('place-out-of-reach', { at, d: +eye().distanceTo(fc).toFixed(2) })
    if (!faceSeen(ref, face)) refuse('place-face-not-in-view', { at, ref: ref.position.toArray() })
    const name = held.name
    if (!mcData.blocksByName[name]) refuse('not-a-block:' + name, at)
    if (name !== 'torch' && inPlayer(t)) refuse('player-in-the-way', at)
    sim.set(...at, name, name === 'chest' ? { facing: 'north', type: 'single', waterlogged: false } : {})
    held.count--
    sim.placed.push({ tick: sim.ticks, name, at, ref: ref.position.toArray(), from: bot.entity.position.floored().toArray() })
    bot.emit('blockUpdate', cur, bot.blockAt(t))
  }
  bot._placeBlockWithOptions = (ref, face) => bot.placeBlock(ref, face)
  const current = () => (digging ? { at: digging.at, name: digging.name, started: digging.started } : null)
  return { eye, hitDistance, seen, spawn, spawned, pickups, lying, current }
}

// ---------------------------------------------------------------- chests: reach, sight, the lid; an open that is refused hangs ----------------------------------------------------------------

const fullCube = (b) => !!b && b.shapes && b.shapes.length === 1 && b.shapes[0].join() === '0,0,0,1,1,1'
function installChests(sim, bot, stock = {}) {
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const distance = (block) => eye().distanceTo(block.position.offset(0.5, 0.5, 0.5))
  // the crosshair on any part of the chest: a ray from the eye that first hits this block, aimed at the middle of its shape or 0.4 in
  // from the middle of a face of its shape (a chest is 14/16 high)
  const seen = (block) => {
    const b = bot.blockAt(block.position), sh = (b && b.shapes && b.shapes[0]) || [0, 0, 0, 1, 1, 1]
    const mid = [(sh[0] + sh[3]) / 2, (sh[1] + sh[4]) / 2, (sh[2] + sh[5]) / 2], half = [(sh[3] - sh[0]) / 2, (sh[4] - sh[1]) / 2, (sh[5] - sh[2]) / 2]
    const points = [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].map(([x, y, z]) => block.position.offset(mid[0] + x * half[0] * 0.8, mid[1] + y * half[1] * 0.8, mid[2] + z * half[2] * 0.8))
    const from = eye()
    return points.some(p => { const offset = p.minus(from), length = offset.norm(); const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.01); return !!hit && key(hit.position) === key(block.position) })
  }
  const groups = new Map()
  const stackSize = (name) => mcData.itemsByName[name].stackSize
  const slotsOf = (position) => {
    const k = cellKey(position)
    if (!groups.has(k)) groups.set(k, Array(CHEST_SLOTS).fill(null))
    return groups.get(k)
  }
  for (const [k, stacks] of Object.entries(stock)) { const slots = slotsOf(k.split(',').map(Number)); stacks.forEach((s, i) => { slots[i] = { ...s } }) }
  const opens = [], refusals = [], lidBlocked = []
  const nextTick = () => new Promise(resolve => bot.once('physicsTick', resolve))
  bot.openContainer = async (block) => {
    const at = key(block.position), d = distance(block)
    if (!/chest|barrel/.test(sim.blockName(block.position.x, block.position.y, block.position.z))) return Promise.reject(new Error('no container at ' + at))
    if (d > REACH || !seen(block)) {
      refusals.push({ chest: at, distance: +d.toFixed(2), seen: seen(block), tick: sim.ticks, at: bot.entity.position.toArray().map(v => +v.toFixed(2)) })
      return new Promise(() => {})
    }
    if (fullCube(bot.blockAt(block.position.offset(0, 1, 0)))) { lidBlocked.push({ chest: at, tick: sim.ticks }); return new Promise(() => {}) }
    await nextTick()
    opens.push({ chest: at, distance: +d.toFixed(2), tick: sim.ticks })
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
  const held = (position, name) => slotsOf(position).filter(stack => stack && stack.name === name).reduce((sum, stack) => sum + stack.count, 0)
  const contentsOf = (position) => { const out = {}; for (const stack of slotsOf(position)) if (stack) out[stack.name] = (out[stack.name] || 0) + stack.count; return out }
  const all = (name) => [...groups.values()].reduce((sum, slots) => sum + slots.filter(s => s && s.name === name).reduce((a, s) => a + s.count, 0), 0)
  return { opens, refusals, lidBlocked, held, contentsOf, all, distance, seen }
}

// ---------------------------------------------------------------- the module host: chat, scheduler, task context ----------------------------------------------------------------

function makeCtx(sim, bot, { hook = () => {}, state = {}, resumed = false } = {}) {
  const waiters = []
  const abortError = (reason) => Object.assign(new Error('aborted: ' + reason), { name: 'AbortError', reason })
  const ctx = {
    aborted: false, reason: null, state, resumed, progressed: [],
    progress(text) { ctx.progressed.push(text) },
    abort(reason = 'preempted') {
      if (ctx.aborted) return
      ctx.aborted = true; ctx.reason = reason
      for (const waiter of waiters.splice(0)) waiter(abortError(reason))
      try { hook(reason) } catch {}
    },
    checkpoint() { if (ctx.aborted) throw abortError(ctx.reason) },
    sleep: ms => new Promise((resolve, reject) => {
      if (ctx.aborted) return reject(abortError(ctx.reason))
      const end = sim.now() + ms
      const tick = () => { if (sim.now() >= end) { bot.off('physicsTick', tick); const i = waiters.indexOf(waiter); if (i >= 0) waiters.splice(i, 1); resolve() } }
      const waiter = (error) => { bot.off('physicsTick', tick); reject(error) }
      waiters.push(waiter)
      bot.on('physicsTick', tick)
    }),
    onAbort(cb) {
      if (ctx.aborted) { cb(abortError(ctx.reason)); return () => {} }
      waiters.push(cb)
      return () => { const i = waiters.indexOf(cb); if (i >= 0) waiters.splice(i, 1) }
    }
  }
  return ctx
}

// one bot in a lab world: the navigator at its production default (escalate: true), the lab's hands and chests, the real autopilot skills,
// chat commands and a scheduler stub that runs one task at a time
async function world(context, { pos, bounds, inv, build, prefix, cap = 36, stock = {}, state = null, dir = null, viewRadius = null }) {
  dir = dir || tmpDir(context, prefix)
  if (state) fs.writeFileSync(path.join(dir, 'clearbox.json'), JSON.stringify(state))
  const lab = await rig({ make: makeLab, pos, bounds, inv, viewRadius }, build, { config: { escalate: true } })
  context.after(() => lab.close())
  const { sim, bot, nav } = lab
  assert.equal(nav.cfg.escalate, true, 'the production default: a go-to the plain planner cannot solve escalates unless told not to')
  const clock = { skew: 0 }
  const time = virtualTime(context, sim, bot, clock)
  const bag = {
    cap,
    used: () => bot.inventory.items().reduce((n, item) => n + Math.ceil(item.count / ((mcData.itemsByName[item.name] || {}).stackSize || 64)), 0),
    room: (name) => { const size = (mcData.itemsByName[name] || {}).stackSize || 64, it = bot.inventory.items().find(i => i.name === name); return bag.used() < bag.cap || (!!it && it.count % size !== 0) }
  }
  bot.inventory.emptySlotCount = () => Math.max(0, bag.cap - bag.used())
  bot.clickWindow = async () => {}
  bot.findBlock = (o) => { const p = bot.findBlocks({ ...o, count: 1 })[0]; return p ? bot.blockAt(p) : null }
  // crafting is not modelled: no recipe is ever available (these bags hold no wood, so none could be made anyway)
  bot.recipesFor = () => []
  bot.recipesAll = () => []
  bot.closeWindow = () => {}
  bot.unequip = async () => { bot.heldItem = null; bot.emit('heldItemChanged', null) }
  const hands = installHands(sim, bot, bag)
  const chests = installChests(sim, bot, stock)
  const walks = [], logs = [], said = [], submitted = [], cmds = [], cancels = []
  const navGoto = nav.goto.bind(nav)
  nav.goto = async (goal, opts = {}) => {
    const startTick = sim.ticks, res = await navGoto(goal, opts)
    walks.push({ label: opts.label, ok: res.ok, err: res.err, escalate: opts.escalate, startAtDig: opts.startAtDig, ticks: sim.ticks - startTick, at: sim.cell().toArray(), kind: goal && goal.constructor && goal.constructor.name, goal: goal && goal.pos ? goal.pos.toArray() : null })
    return res
  }
  const tryGoto = (goal, label, ms, o = {}) => nav.goto(goal, { ...o, label, ms })
  const navHandle = { nav, reach: nav.reach, goto: (goal, o) => nav.goto(goal, o), gotoNear: (o) => nav.gotoNear(o), tryGoto }
  let running = null, runningCtx = null
  const scheduler = {
    submit: (task) => { submitted.push(task); return task },
    cancel: (name, why) => {
      cancels.push([name, why, sim.ticks])
      for (let i = submitted.length - 1; i >= 0; i--) if (submitted[i].name === name) submitted.splice(i, 1)
      if (running && running.name === name && runningCtx) runningCtx.abort(why)
    },
    routine: () => {}, resumeParked: () => false, setEnabled: () => {}, isEnabled: () => false, on: () => {}, off: () => {},
    status: () => ({ running: running ? { name: running.name } : null, queue: submitted.map(t => ({ name: t.name })), parked: [] })
  }
  const api = {
    bot, ownerName: 'OGWO', PRIORITY: { EXCAVATE: 20, CHAT: 50 }, goals, nav: navHandle, safehand: makeSafehand({ bot }),
    tryGoto, gotoNear: (o) => nav.gotoNear(o), stopNav: () => { try { nav.stop('stopped') } catch {} },
    canSee: (target) => losLib.canSee(bot, target),
    scheduler, say: (text) => said.push(text), log: (tag, msg) => logs.push(`${sim.ticks} ${tag} ${msg}`), statePath: (name) => path.join(dir, name), now: () => Date.now(), dir,
    commands: { add: (command) => cmds.push(command) }
  }
  const skills = makeSkills({ bot, api, log: (tag, msg) => logs.push(`${sim.ticks} ${tag} ${msg}`) })
  quietSkills(bot)
  bot._ap = { S: skills, M: {} }
  time.virtualIntervals()
  const mods = []
  const load = (lib) => {
    for (const m of mods.splice(0)) { try { m.stop() } catch {} }
    cmds.splice(0)
    const mod = (lib || require('../brain/clearbox'))(api)
    mods.push(mod)
    return mod
  }
  context.after(() => { for (const m of mods) { try { m.stop() } catch {} } })
  const chat = (text, user = 'OGWO') => {
    const t = text.toLowerCase()
    const command = cmds.find(entry => (typeof entry.match === 'function' ? entry.match(user, t) : entry.match.test(t)))
    assert.ok(command, `no module answers "${text}"`)
    const mark = said.length
    command.run(user, t, t)
    return said.slice(mark).join(' | ')
  }
  async function runQueued(maxTicks = 40000, { during = null, resumed = false } = {}) {
    const task = submitted.shift()
    assert.ok(task, 'a task was queued')
    const ctx = makeCtx(sim, bot, { hook: task.abort, state: task.state || {}, resumed })
    const mark = said.length, startTick = sim.ticks
    let done = false, error, value
    running = task; runningCtx = ctx
    Promise.resolve().then(() => task.run(ctx)).then(v => { value = v }, err => { error = err }).finally(() => { done = true; running = null; runningCtx = null })
    const watcher = during ? () => during(ctx) : null
    if (watcher) bot.on('physicsTick', watcher)
    await sim.run(() => done, maxTicks)
    if (watcher) bot.off('physicsTick', watcher)
    assert.ok(done, 'the task did not finish within ' + maxTicks + ' ticks: ' + JSON.stringify({ logs: logs.slice(-25), walks: walks.slice(-6), at: bot.entity.position, refused: sim.refused.slice(-5), refusals: chests.refusals.slice(-3), lid: chests.lidBlocked.slice(-3), said: said.slice(mark) }, null, 1))
    return { lines: said.slice(mark), ticks: sim.ticks - startTick, error, value, ctx, task }
  }
  const steps = stepLog(sim, bot)
  const opensInReach = () => {
    for (const open of chests.opens) assert.ok(open.distance <= REACH, JSON.stringify(open))
    assert.deepEqual(chests.refusals, [], 'nothing was opened out of reach or through a wall')
  }
  return { ...lab, dir, api, skills, walks, logs, said, submitted, cmds, cancels, chat, runQueued, steps, hands, chests, bag, clock, load, opensInReach, fireIntervals: time.fireIntervals }
}

// ---------------------------------------------------------------- shared geometry ----------------------------------------------------------------
// Flat stone ground: y 58..64 (feet y 65) over x -14..16, z -12..16. Every box is a mound standing on it (Walter's box is a hill: x 148..169,
// y 70..90), cleared top layer first.
const BOUNDS = { x0: -16, x1: 18, y0: 56, y1: 104, z0: -14, z1: 18 }
const ground = (sim) => sim.fill(-14, 58, -12, 16, 64, 16, 'stone')
const boxCells = (box) => { const out = []; for (let y = box.y2; y >= box.y1; y--) for (let z = box.z1; z <= box.z2; z++) for (let x = box.x1; x <= box.x2; x++) out.push([x, y, z]); return out }
const inBox = (box) => (at) => at[0] >= box.x1 && at[0] <= box.x2 && at[1] >= box.y1 && at[1] <= box.y2 && at[2] >= box.z1 && at[2] <= box.z2
const stateFor = (box, extra = {}) => ({ active: false, box, layer: box.y2, idx: 0, chests: [], dug: 0, skipped: {}, unloads: 0, treeSpot: null, startedAt: null, done: false, ...extra })
const wall = (sim, cells, name = 'cobblestone') => { for (const c of cells) sim.set(...c, name) }
// a 1-thick cobblestone shell around `c` (sides on c.y and c.y+1), open above: the chest inside is out of sight from the ground
const shell = (c) => { const out = []; for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) if (dx || dz) for (const dy of [0, 1]) out.push([c[0] + dx, c[1] + dy, c[2] + dz]); return out }

// every unit of a kind: the bag, every chest, the items lying on the ground
const everywhere = (w, name) => w.sim.count(name) + w.chests.all(name) + w.hands.lying().filter(l => l.name === name).reduce((a, l) => a + l.count, 0)
const dropsOf = (w, name) => w.hands.spawned.filter(s => s.name === name).reduce((a, s) => a + s.count, 0)

// ================================================================ CB1: the whole box, top down, with one unload into the jobsite chest ================================================================
// Box 4x3x4: x 0..3, y 65..67, z 0..3. Top layer dirt (andesite at two cells), middle stone (granite at two), bottom cobblestone and stone;
// the bottom corner 3 65 3 holds one of the job's own chests (recorded in clearbox.json from an earlier run). The jobsite chest J stands on
// the ground west of the box (-2 65 1). The bot carries its own tools, bread, torches, 3 diamonds, 4 saplings, 5 iron ingots and 16
// cobblestone; 16 slots are free for the job (the rest of the bag holds other belongings).
const B1 = { x1: 0, x2: 3, y1: 65, y2: 67, z1: 0, z2: 3 }
const CB1_J = [-2, 65, 1], CB1_A = [3, 65, 3]
const CB1_OWN = { iron_pickaxe: 1, iron_shovel: 1, stone_sword: 1, bread: 6, torch: 12, diamond: 3, oak_sapling: 4, iron_ingot: 5, cobblestone: 16 }
function buildCb1(sim) {
  ground(sim)
  for (let x = 0; x <= 3; x++) for (let z = 0; z <= 3; z++) {
    sim.set(x, 67, z, (x === 1 && z === 1) || (x === 2 && z === 2) ? 'andesite' : 'dirt')
    sim.set(x, 66, z, (x === 0 && z === 2) || (x === 3 && z === 0) ? 'granite' : 'stone')
    sim.set(x, 65, z, (x + z) % 2 ? 'stone' : 'cobblestone')
  }
  sim.set(...CB1_A, 'chest', { facing: 'west', type: 'single', waterlogged: false })
  sim.set(...CB1_J, 'chest', { facing: 'east', type: 'single', waterlogged: false })
}
async function cb1World(context, { lib } = {}) {
  const w = await world(context, { prefix: 'clearbox-cb1-', pos: [-2.5, 65, -1.5], bounds: BOUNDS, inv: CB1_OWN, cap: 9 + 7, build: buildCb1, state: stateFor(B1, { chests: [CB1_J, CB1_A] }) })
  const mod = w.load(lib)
  return { ...w, mod }
}

test('CB1: the whole 4x3x4 box is cleared top down in serpentine rows, the bag is unloaded into the jobsite chest, every dug block is accounted for, the bot keeps its own things, nothing outside the box is touched', async context => {
  const s = await cb1World(context)
  const { sim, mod, chat, walks, steps, chests, hands } = s
  const cells = boxCells(B1).filter(c => cellKey(c) !== cellKey(CB1_A))
  const names = Object.fromEntries(cells.map(c => [cellKey(c), sim.blockName(...c)]))
  const before = { cobblestone: everywhere(s, 'cobblestone'), dirt: everywhere(s, 'dirt') }
  assert.match(chat('clear box'), /Clearing the box now/)
  const run = await s.runQueued(60000)
  await sim.run(null, 20)                          // a drop is picked up 10 ticks after it falls (vanilla)
  context.diagnostic(`CB1 ${JSON.stringify({ lines: run.lines, status: mod.status(), opens: chests.opens, lid: chests.lidBlocked, logs: s.logs.filter(l => /clearbox/.test(l)).slice(-12) })}`)
  context.diagnostic(`CB1 outside ${JSON.stringify({ outside: sim.dug.filter(d => !inBox(B1)(d.at)).map(d => d.name + '@' + d.at), placed: sim.placed.map(p => p.name + '@' + p.at), escalated: walks.filter(w => w.escalate !== false || w.startAtDig).length, walks: walks.length, refused: sim.refused.slice(0, 5), deposited: chests.contentsOf(CB1_J), inBoxChest: chests.contentsOf(CB1_A), bag: sim.inv() })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  // every target block cleared, nothing else dug
  assert.deepEqual(cells.filter(c => sim.blockName(...c) !== 'air'), [], 'every block of the box is gone')
  assert.equal(sim.blockName(...CB1_A), 'chest', 'the job\'s own chest in the box stands')
  assert.equal(sim.blockName(...CB1_J), 'chest', 'the jobsite chest stands')
  assert.deepEqual(sim.dug.map(d => cellKey(d.at)).sort(), cells.map(cellKey).sort(), 'each box block dug exactly once, nothing else')
  assert.deepEqual(sim.dug.filter(d => d.name !== names[cellKey(d.at)]), [])
  // top down: no block of a layer is dug after a block of a lower layer
  for (let i = 1; i < sim.dug.length; i++) assert.ok(sim.dug[i].at[1] <= sim.dug[i - 1].at[1], 'top down: ' + JSON.stringify(sim.dug.slice(i - 1, i + 1)))
  assert.equal(mod.status().dug, cells.length, 'the job counts what it dug')
  assert.equal(mod.status().done, true)
  assert.equal(mod.status().status, "done", 'the status says done, not unloading')
  assert.match(chat('clearbox status'), /done \(done\)\.$/)
  assert.match(run.lines.at(-1), /^Box cleared: 47 blocks dug/)
  // conservation: the bag, the chests and the ground hold what was there plus every drop
  for (const name of ['dirt', 'cobblestone', 'andesite', 'granite']) assert.equal(everywhere(s, name), (CB1_OWN[name] || 0) + dropsOf(s, name), name + ' accounted for')
  assert.equal(dropsOf(s, 'cobblestone') + before.cobblestone, everywhere(s, 'cobblestone'))
  assert.equal(dropsOf(s, 'dirt') + before.dirt, everywhere(s, 'dirt'))
  assert.ok(chests.all('dirt') + chests.all('granite') + chests.all('andesite') > 0, 'the bag was unloaded into the jobsite chests: ' + JSON.stringify(chests.contentsOf(CB1_J)))
  assert.ok(mod.status().skipped && !mod.status().skipped.fail, JSON.stringify(mod.status().skipped))
  // the bot's own things: never stored
  for (const name of ['iron_pickaxe', 'iron_shovel', 'stone_sword', 'bread', 'torch', 'diamond', 'oak_sapling', 'iron_ingot']) assert.equal(sim.count(name), CB1_OWN[name], 'the bot keeps its own ' + name)
  assert.ok(sim.count('cobblestone') >= CB1_OWN.cobblestone, 'its own cobblestone stays in the bag')
  assert.equal(chests.all('diamond') + chests.all('oak_sapling') + chests.all('iron_ingot'), 0)
  assert.deepEqual(sim.dug.filter(d => d.wet), [])
  assert.deepEqual(hands.lying(), [], 'no drop left lying on the jobsite (rule 4)')
  s.opensInReach()
  const fair = playedFairly(sim, walks, steps, { digOk: d => inBox(B1)(d.at) })
  context.diagnostic(`CB1 metrics ${JSON.stringify({ ticks: run.ticks, ...fair, opens: chests.opens.length, lidBlocked: chests.lidBlocked.length, pickups: hands.pickups.length, lying: hands.lying().length })}`)
})

// ================================================================ CB2: Walter's walls ================================================================
// Box 4x2x4: x 0..3, y 65..66, z 0..3 (granite and andesite on top, stone below). Walter's cobblestone wall rings it, 3 high (y 65..67) at
// x -2 / 5 and z -2 / 5: from outside the box is out of reach and out of sight. The torch chest T (-8 65 -6, 32 torches) and the jobsite chest
// U (-8 65 6) each stand in a 1-thick cobblestone shell, 2 high and open above: from the ground neither is in sight. The tree spot the job
// remembers (10 65 -8) is a sealed cobblestone cell. The bot starts west of the ring with 2 torches, no food and a little hungry (food 7).
//   A: the box is walled off. Nothing is dug or placed; the job tries 8 cells, goes back to the first and pauses with a message; it does
//      not come back before 10 minutes, then looks again by itself.
//   B: Walter opens a gate in the ring. The bag is full (10 dirt from earlier digging, two slots free); the jobsite chest is still walled in;
//      no chest item, no wood (the tree spot is sealed): the job pauses instead of digging with a full bag.
//   C: Walter opens the jobsite chest's shell. "clear box": the bag is unloaded and the whole box is cleared through the gate.
const B2 = { x1: 0, x2: 3, y1: 65, y2: 66, z1: 0, z2: 3 }
const CB2_T = [-8, 65, -6], CB2_U = [-8, 65, 6], CB2_TREE = [10, 65, -8]
const CB2_GATE = [[-2, 65, 1], [-2, 66, 1], [-2, 67, 1]], CB2_U_DOOR = [[-7, 65, 6], [-7, 66, 6]]
const CB2_OWN = { iron_pickaxe: 1, iron_shovel: 1, stone_sword: 1, torch: 2, cobblestone: 16, diamond: 3 }
const ring = () => { const out = []; for (let i = -2; i <= 5; i++) for (let y = 65; y <= 67; y++) out.push([-2, y, i], [5, y, i], [i, y, -2], [i, y, 5]); return [...new Map(out.map(c => [cellKey(c), c])).values()] }
const sealed = (c) => { const out = []; for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 2; dy++) for (let dz = -1; dz <= 1; dz++) if (dx || dz || dy === -1 || dy === 2) out.push([c[0] + dx, c[1] + dy, c[2] + dz]); return out }
function buildCb2(sim) {
  ground(sim)
  for (let x = 0; x <= 3; x++) for (let z = 0; z <= 3; z++) { sim.set(x, 66, z, (x + z) % 2 ? 'andesite' : 'granite'); sim.set(x, 65, z, 'stone') }
  wall(sim, ring())
  for (const c of [CB2_T, CB2_U]) { wall(sim, shell(c)); sim.set(...c, 'chest', { facing: 'east', type: 'single', waterlogged: false }) }
  wall(sim, sealed(CB2_TREE)); sim.clear(...CB2_TREE); sim.clear(CB2_TREE[0], CB2_TREE[1] + 1, CB2_TREE[2])
}
async function cb2World(context, { lib } = {}) {
  const w = await world(context, { prefix: 'clearbox-cb2-', pos: [-4.5, 65, 1.5], bounds: BOUNDS, inv: CB2_OWN, build: buildCb2, stock: { [cellKey(CB2_T)]: [{ name: 'torch', count: 32 }] }, state: stateFor(B2, { chests: [CB2_U], treeSpot: CB2_TREE }) })
  w.bot.food = 7
  const mod = w.load(lib)
  // the blocks the job must never touch: the ring (but for the gate Walter opens), both chest shells, the sealed tree cell
  const walls = () => [...ring(), ...shell(CB2_T), ...shell(CB2_U), ...sealed(CB2_TREE)]
  const intact = (except = []) => { const skip = new Set(except.map(cellKey)); return walls().filter(c => !skip.has(cellKey(c)) && w.sim.blockName(...c) !== 'cobblestone') }
  return { ...w, mod, walls, intact }
}

test('CB2: behind Walter\'s walls (under the navigator\'s production escalate: true) the job digs nothing outside the box: a walled-off box pauses after 8 cells and looks again 10 minutes later, a walled-in torch chest and jobsite chest are never opened through the wall, a full bag with no chest in reach pauses the job instead of leaving drops; once Walter opens the way the box is cleared', async context => {
  const s = await cb2World(context)
  const { sim, mod, chat, walks, steps, chests, hands, bag } = s
  assert.match(chat('torch chest -8 65 -6'), /Torch chest noted at -8 65 -6\./)
  assert.deepEqual(mod.state().torchChest, CB2_T)
  // A: walled off
  assert.match(chat('clear box'), /Clearing the box now/)
  const a = await s.runQueued(40000)
  context.diagnostic(`CB2 A ${JSON.stringify({ lines: a.lines, ticks: a.ticks, status: mod.status(), later: mod.state().later, walks: walks.length, logs: s.logs.filter(l => /clearbox/.test(l)).slice(-8) })}`)
  assert.equal(a.error, undefined, String(a.error && a.error.stack))
  assert.deepEqual(sim.dug, [], 'nothing dug: ' + JSON.stringify(sim.dug.slice(0, 6)))
  assert.deepEqual(sim.placed, [], 'nothing placed: ' + JSON.stringify(sim.placed.slice(0, 6)))
  assert.deepEqual(s.intact(), [], 'Walter\'s walls stand')
  assert.match(a.lines.at(-1), /^I can't reach the box at y66 without digging through what is around it; I will look again in 10 minutes, or say "clear box"\.$/)
  assert.deepEqual([mod.state().idx, mod.state().layer, mod.state().later, mod.state().dug], [0, 66, [], 0], 'the job goes back to the first cell it could not reach')
  assert.equal(mod.status().active, true)
  assert.ok(!a.lines.some(l => /^Box cleared/.test(l)), 'never claims a cleared box')
  assert.equal(sim.count('torch'), 2, 'no torches through the wall')
  s.opensInReach()
  assert.ok(a.ticks < 12000, 'a bounded refusal: ' + a.ticks)
  const tried = new Set(walks.filter(w => w.kind === 'GoalLookAtBlock' && w.goal && inBox(B2)(w.goal)).map(w => cellKey(w.goal)))
  assert.equal(tried.size, 8, 'exactly 8 cells tried before the pause: ' + [...tried].join(' '))
  // it does not come back before the pause is over, then looks again by itself
  await sim.run(null, 1200)
  assert.equal(s.submitted.length, 0, 'paused: not resubmitted within a minute')
  s.clock.skew += 10 * 60000
  await sim.run(() => s.submitted.length > 0, 400)
  assert.equal(s.submitted.length, 1, 'after 10 minutes the job looks again')
  s.submitted.splice(0)
  mod.state().pauseUntil = Date.now() + 60 * 60000     // (not run again here: the same walls)

  // B: a gate in the ring; the bag full with no chest in reach
  for (const c of CB2_GATE) sim.clear(...c)
  bot_food(s, 20)
  sim.give('dirt', 10)
  bag.cap = bag.used() + 2
  const digs0 = sim.dug.length
  assert.match(chat('clear box'), /Clearing the box now/)
  const b = await s.runQueued(60000)
  context.diagnostic(`CB2 B ${JSON.stringify({ lines: b.lines, ticks: b.ticks, status: mod.status(), walks: walks.length, logs: s.logs.filter(l => /clearbox/.test(l)).slice(-8) })}`)
  assert.equal(b.error, undefined, String(b.error && b.error.stack))
  assert.deepEqual(sim.dug.slice(digs0), [], 'no digging with a full bag and no chest: ' + JSON.stringify(sim.dug.slice(digs0, digs0 + 4)))
  assert.deepEqual(sim.placed, [])
  assert.deepEqual(hands.lying(), [], 'no drops lying')
  assert.deepEqual(s.intact(CB2_GATE), [], 'Walter\'s walls stand (the gate is his)')
  assert.match(b.lines.at(-1), /^My bag is full and I cannot reach a chest for what comes out of the box; I will look again in 10 minutes/)
  assert.equal(sim.count('dirt'), 10)
  s.opensInReach()

  // C: Walter opens the jobsite chest's shell
  for (const c of CB2_U_DOOR) sim.clear(...c)
  assert.match(chat('clear box'), /Clearing the box now/)
  const c = await s.runQueued(80000)
  await sim.run(null, 20)
  context.diagnostic(`CB2 C ${JSON.stringify({ lines: c.lines, ticks: c.ticks, status: mod.status(), U: chests.contentsOf(CB2_U), bag: sim.inv(), lying: hands.lying() })}`)
  assert.equal(c.error, undefined, String(c.error && c.error.stack))
  const cells = boxCells(B2)
  assert.deepEqual(cells.filter(x => sim.blockName(...x) !== 'air'), [], 'the whole box is cleared')
  assert.match(c.lines.at(-1), /^Box cleared: 32 blocks dug, 1 chests on the jobsite\.$/)
  assert.deepEqual(s.intact([...CB2_GATE, ...CB2_U_DOOR]), [], 'only Walter\'s own openings are open')
  assert.equal(chests.held(CB2_U, 'dirt'), 10, 'the earlier dirt went into the jobsite chest')
  for (const name of ['granite', 'andesite', 'cobblestone', 'dirt']) assert.equal(everywhere(s, name), (CB2_OWN[name] || 0) + (name === 'dirt' ? 10 : 0) + dropsOf(s, name), name + ' accounted for')
  for (const [name, n] of Object.entries(CB2_OWN)) if (name !== 'cobblestone') assert.equal(sim.count(name), n, 'the bot keeps its own ' + name)
  assert.equal(chests.all('diamond'), 0)
  assert.deepEqual(hands.lying(), [])
  assert.equal(chests.held(CB2_T, 'torch'), 32, 'the walled-in torch chest was never opened')
  s.opensInReach()
  const fair = playedFairly(sim, walks, steps, { digOk: d => inBox(B2)(d.at) })
  context.diagnostic(`CB2 metrics ${JSON.stringify({ ticksA: a.ticks, ticksB: b.ticks, ticksC: c.ticks, ...fair, opens: chests.opens.length })}`)
})
function bot_food(s, n) { s.bot.food = n }

// ================================================================ CB3: lava, water and Walter's blocks inside the box ================================================================
// Box 6x2x6: x 0..5, y 65..66, z 0..5, stone below and dirt on top. A lava pocket at 1 65 1 (closed in by the box's own blocks), a water
// pocket at 4 66 4 (open on top), Walter's chest at 5 65 0, a furnace at 0 66 5 and bedrock at 2 65 5. Every cell within one block of a
// liquid (diagonals too: 18 cells round each pocket, the pockets included) is left standing; the chest, the furnace and the bedrock are never
// broken; the other 33 cells are cleared.
const B3 = { x1: 0, x2: 5, y1: 65, y2: 66, z1: 0, z2: 5 }
const CB3_LAVA = [1, 65, 1], CB3_WATER = [4, 66, 4], CB3_CHEST = [5, 65, 0], CB3_FURNACE = [0, 66, 5], CB3_BEDROCK = [2, 65, 5]
const near = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2])) <= 1
function buildCb3(sim) {
  ground(sim)
  for (let x = 0; x <= 5; x++) for (let z = 0; z <= 5; z++) { sim.set(x, 66, z, 'dirt'); sim.set(x, 65, z, 'stone') }
  sim.set(...CB3_LAVA, 'lava', { level: 0 }); sim.set(...CB3_WATER, 'water', { level: 0 })
  sim.set(...CB3_CHEST, 'chest', { facing: 'south', type: 'single', waterlogged: false })
  sim.set(...CB3_FURNACE, 'furnace', { facing: 'north', lit: false })
  sim.set(...CB3_BEDROCK, 'bedrock')
}

test('CB3: lava and water pockets and Walter\'s chest, furnace and bedrock inside the box: every cell next to a liquid is left (no breach), the protected blocks stand, every other cell is cleared, and the final message says what was left', async context => {
  const own = { iron_pickaxe: 1, iron_shovel: 1, bread: 6, cobblestone: 8 }
  const s = await world(context, { prefix: 'clearbox-cb3-', pos: [-2.5, 65, 2.5], bounds: BOUNDS, inv: own, build: buildCb3, state: stateFor(B3) })
  const mod = s.load()
  const { sim, walks, steps, hands } = s
  const protectedCells = [CB3_CHEST, CB3_FURNACE, CB3_BEDROCK]
  const wet = boxCells(B3).filter(c => near(c, CB3_LAVA) || near(c, CB3_WATER))
  const target = boxCells(B3).filter(c => !wet.some(w => cellKey(w) === cellKey(c)) && !protectedCells.some(p => cellKey(p) === cellKey(c)))
  assert.equal(wet.length, 36)
  assert.equal(target.length, 33)
  assert.match(s.chat('excavate the box'), /Clearing the box now/)
  const run = await s.runQueued(60000)
  await sim.run(null, 20)
  context.diagnostic(`CB3 ${JSON.stringify({ lines: run.lines, ticks: run.ticks, status: mod.status() })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.deepEqual(target.filter(c => sim.blockName(...c) !== 'air'), [], 'every safe cell is cleared')
  assert.deepEqual(wet.filter(c => sim.blockName(...c) === 'air'), [], 'no cell next to a liquid was dug')
  assert.deepEqual(sim.dug.filter(d => d.wet), [], 'no breach')
  assert.deepEqual([sim.blockName(...CB3_LAVA), sim.blockName(...CB3_WATER)], ['lava', 'water'])
  assert.deepEqual(protectedCells.map(c => sim.blockName(...c)), ['chest', 'furnace', 'bedrock'], 'Walter\'s blocks stand')
  assert.deepEqual(mod.status().skipped, { liquid: 36, chest: 1, furnace: 1, bedrock: 1 })
  assert.equal(mod.status().dug, 33)
  const tail = /^Box cleared: 33 blocks dug, 0 chests on the jobsite\. Left standing or passed: (.*)\.$/.exec(run.lines.at(-1))
  assert.ok(tail, run.lines.at(-1))
  assert.deepEqual(tail[1].split(', ').sort(), ['1 bedrock', '1 chest', '1 furnace', '36 liquid'])
  for (const name of ['dirt', 'cobblestone']) assert.equal(everywhere(s, name), (own[name] || 0) + dropsOf(s, name), name + ' accounted for')
  assert.deepEqual(hands.lying(), [])
  const fair = playedFairly(sim, walks, steps, { digOk: d => inBox(B3)(d.at) })
  context.diagnostic(`CB3 metrics ${JSON.stringify({ ticks: run.ticks, ...fair })}`)
})

// ================================================================ CB4: cancels, a crash, chat, an unreadable chest, the stall watchdog ================================================================
// Box 10x2x2: x 0..9, y 65..66, z 0..1, all stone (long enough that the bot walks along it). Walter's torch chest TC (-6 65 -3, 32 torches) has a stone block on its lid: it does not
// open until Walter takes the block away. The bot carries 2 torches. In order:
//   1. "clearbox status", "torch chest -6 65 -3" (a negative x and z), "clear box". The torch chest is in reach and view but does not open:
//      the job gives up on it after 8 s. The task is cancelled (preempted) in the middle of the 4th dig: the dig goes through and is counted.
//   2. A restart (a new register(api) on the same clearbox.json). The task is cancelled while the bot walks to a cell: that cell is not
//      skipped; it is dug after the next restart.
//   3. The process dies in the middle of writing clearbox.json (half the file written, then nothing more). The next restart reads the last
//      whole state: the same box, the progress up to the last save.
//   4. "clearbox stop" in the middle of a run; "clearbox status" says stopped; nothing is resubmitted. "clear box" resumes.
//   5. The stall watchdog fires while the bot walks to a cell (two timer ticks 200 s apart with no progress): that cell is passed for good,
//      the job resumes by itself.
//   6. Walter takes the block off the torch chest and says "torch chest -6 65 -3" again: the next run fetches the 32 torches; the box is done.
const B4 = { x1: 0, x2: 9, y1: 65, y2: 66, z1: 0, z2: 1 }
const CB4_TC = [-6, 65, -3], CB4_LID = [-6, 66, -3]
function buildCb4(sim) {
  ground(sim)
  for (let x = 0; x <= 9; x++) for (let z = 0; z <= 1; z++) for (const y of [65, 66]) sim.set(x, y, z, 'stone')
  sim.set(...CB4_TC, 'chest', { facing: 'east', type: 'single', waterlogged: false })
  sim.set(...CB4_LID, 'stone')
}

test('CB4: a cancel mid-dig and mid-walk, a crash mid-save and restarts on the same clearbox.json lose no cell and count every dig; "clearbox status", "clearbox stop", "torch chest -6 65 -3" work; a torch chest that does not open is given up after 8 s; the stall watchdog passes the cell it gave up on', async context => {
  const own = { iron_pickaxe: 1, bread: 6, torch: 2, diamond: 1 }
  const s = await world(context, { prefix: 'clearbox-cb4-', pos: [-2.5, 65, 1.5], bounds: BOUNDS, inv: own, build: buildCb4, stock: { [cellKey(CB4_TC)]: [{ name: 'torch', count: 32 }] }, state: stateFor(B4) })
  const { sim, walks, steps, chests, hands, chat } = s
  const statePath = path.join(s.dir, 'clearbox.json')
  let mod = s.load()
  assert.equal(chat('clearbox status'), 'Box: 0 dug, layer y66 0/20, 0 chests, stopped.')
  assert.equal(chat('torch chest -6 65 -3'), 'Torch chest noted at -6 65 -3. I will fetch torches from it.')
  assert.deepEqual(mod.state().torchChest, CB4_TC, 'TORCHRE keeps the minus signs')
  assert.equal(chat('Torch chest at 12, 70, 40'), 'Torch chest noted at 12 70 40. I will fetch torches from it.')
  assert.equal(chat('torch chest -6 65 -3'), 'Torch chest noted at -6 65 -3. I will fetch torches from it.')
  assert.match(chat('clear box'), /Clearing the box now/)

  // 1. the torch chest does not open; a cancel in the middle of the 4th dig
  let cut1 = null
  const r1 = await s.runQueued(20000, { during: ctx => { const d = hands.current(); if (!ctx.aborted && d && sim.dug.length === 3) { cut1 = d.at; ctx.abort('preempted') } } })
  context.diagnostic(`CB4 1 ${JSON.stringify({ cut1, ticks: r1.ticks, err: r1.error && r1.error.message, state: mod.status(), lid: chests.lidBlocked })}`)
  assert.ok(cut1, 'cancelled while digging')
  assert.equal(r1.error && r1.error.name, 'AbortError')
  assert.equal(chests.lidBlocked.length, 1, 'the torch chest was tried once and did not open')
  assert.equal(sim.count('torch'), 2)
  assert.equal(sim.blockName(...cut1), 'air', 'the dig in hand went through')
  assert.equal(sim.dug.length, 4)
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).dug, 4, 'the dig in hand is counted and saved')

  // 2. restart; a cancel while walking to a cell
  mod = s.load()
  assert.equal(mod.state().dug, 4)
  mod.start()
  let cut2 = null
  const r2 = await s.runQueued(20000, {
    during: ctx => {
      const g = s.bot.pathfinder.goal
      if (!ctx.aborted && !hands.current() && sim.dug.length >= 6 && g && g.constructor.name === 'GoalLookAtBlock' && inBox(B4)(g.pos.toArray()) && sim.blockName(...g.pos.toArray()) === 'stone') { cut2 = g.pos.toArray(); ctx.abort('preempted') }
    }
  })
  context.diagnostic(`CB4 2 ${JSON.stringify({ cut2, ticks: r2.ticks, err: r2.error && r2.error.message, state: mod.status() })}`)
  assert.ok(cut2, 'cancelled while walking to a cell')
  assert.equal(r2.error && r2.error.name, 'AbortError')
  assert.equal(sim.blockName(...cut2), 'stone')

  // 3. the process dies half-way through writing the state
  mod = s.load()
  mod.start()
  const realWrite = fs.writeFileSync
  let dead = false, crashedAt = null
  context.mock.method(fs, 'writeFileSync', function (file, data, ...rest) {
    if (typeof file === 'string' && path.basename(file).startsWith('clearbox.json')) {
      if (dead) throw new Error('the process is gone')
      if (sim.dug.length >= 10) { dead = true; crashedAt = sim.dug.length; realWrite.call(fs, file, String(data).slice(0, Math.floor(String(data).length / 2)), ...rest); throw new Error('killed while writing') }
    }
    return realWrite.call(fs, file, data, ...rest)
  })
  const r3 = await s.runQueued(20000, { during: ctx => { if (dead && !ctx.aborted) ctx.abort('crash') } })
  fs.writeFileSync.mock.restore()
  context.diagnostic(`CB4 3 ${JSON.stringify({ crashedAt, ticks: r3.ticks, err: r3.error && r3.error.message })}`)
  assert.ok(dead, 'the process died while writing')
  mod.stop()
  mod = s.load()
  assert.deepEqual(mod.state().box, B4, 'the restart reads the last whole state, not a fresh job on the production box')
  assert.ok(mod.state().dug >= 4 && mod.state().dug <= crashedAt && mod.state().active === true, JSON.stringify(mod.status()))
  assert.deepEqual(mod.state().own, { iron_pickaxe: 1, bread: 6, torch: 2, diamond: 1 }, 'the bot\'s own things are remembered')
  const lost = sim.dug.length - mod.state().dug    // digs after the last whole save (the dying process finished one more): done, not counted

  // 4. "clearbox stop" mid-run, status, no resubmission; "clear box" resumes
  mod.start()
  let stopped = false
  const r4 = await s.runQueued(20000, { during: () => { if (!stopped && sim.dug.length >= crashedAt + 2) { stopped = true; assert.equal(chat('clearbox stop'), 'Stopped clearing the box. Say "clear box" to resume.') } } })
  assert.ok(stopped)
  assert.ok(!r4.error || r4.error.name === 'AbortError', String(r4.error))
  assert.match(chat('clearbox status'), /, stopped/)
  await sim.run(null, 400)
  assert.equal(s.submitted.length, 0, 'a stopped job is not resubmitted')

  // 5. the stall watchdog fires while the bot walks to a cell
  assert.match(chat('clear box'), /Clearing the box now/)
  let stalled = null
  const r5 = await s.runQueued(20000, {
    during: ctx => {
      const g = s.bot.pathfinder.goal
      if (!stalled && !ctx.aborted && !hands.current() && g && g.constructor.name === 'GoalLookAtBlock' && inBox(B4)(g.pos.toArray()) && sim.blockName(...g.pos.toArray()) === 'stone') { stalled = g.pos.toArray(); s.fireIntervals(); s.clock.skew += 200000; s.fireIntervals() }
    }
  })
  context.diagnostic(`CB4 5 ${JSON.stringify({ stalled, ticks: r5.ticks, err: r5.error && r5.error.message, cancels: s.cancels, state: mod.status() })}`)
  assert.ok(stalled, 'the watchdog fired while walking to a cell')
  assert.equal(r5.error && r5.error.name, 'AbortError')
  assert.deepEqual(s.cancels.at(-1).slice(0, 2), ['clearbox', 'stall'])
  await sim.run(() => s.submitted.length > 0, 400)
  assert.equal(s.submitted.length, 1, 'the job resumes by itself')

  // 6. the lid freed, the torch chest named again: torches fetched, the box finished
  sim.clear(...CB4_LID)
  assert.equal(chat('torch chest -6 65 -3'), 'Torch chest noted at -6 65 -3. I will fetch torches from it.')
  const r6 = await s.runQueued(40000)
  await sim.run(null, 20)
  context.diagnostic(`CB4 6 ${JSON.stringify({ lines: r6.lines, ticks: r6.ticks, state: mod.status(), torches: sim.count('torch') })}`)
  assert.equal(r6.error, undefined, String(r6.error && r6.error.stack))
  assert.equal(sim.count('torch'), 34, 'the 32 torches fetched')
  assert.equal(chests.held(CB4_TC, 'torch'), 0)
  const cells = boxCells(B4)
  assert.deepEqual(cells.filter(c => sim.blockName(...c) !== 'air'), [stalled], 'every cell cleared but the one the watchdog gave up on')
  assert.equal(sim.blockName(...cut2), 'air', 'the cell the cancel interrupted was not skipped')
  assert.equal(mod.status().skipped.stall, 1)
  assert.equal(mod.status().dug + lost, sim.dug.length, 'every dig counted (but for those done after the last save before the crash)')
  assert.match(r6.lines.at(-1), new RegExp(`^Box cleared: ${39 - lost} blocks dug, 0 chests on the jobsite\\. Left standing or passed: 1 stall\\.$`))
  assert.equal(everywhere(s, 'cobblestone'), dropsOf(s, 'cobblestone'), 'every cobblestone accounted for')
  assert.equal(sim.count('diamond'), 1)
  assert.deepEqual(hands.lying(), [])
  s.opensInReach()
  const fair = playedFairly(sim, walks, steps, { digOk: d => inBox(B4)(d.at) })
  context.diagnostic(`CB4 metrics ${JSON.stringify({ ticks: [r1, r2, r3, r4, r5, r6].map(r => r.ticks), ...fair, opens: chests.opens.length, lidBlocked: chests.lidBlocked.length })}`)
})

// ================================================================ CB2m: the digging mutants (the walk the module used to make) ================================================================
// The same walled-off box as CB2 A, with the cell walk of c2502c0 put back: S.mine(b, { dig: true }) (an escalating, digging walk), and
// S.mine with dig: false, escalate: false (its approach still breaks the first natural block the crosshair hits). Both go through Walter's
// ring: the reason the module walks plain and digs only blocks of the box.
for (const [label, call] of [['S.mine(b, { dig: true, pick: false }) (c2502c0)', 'S.mine(b, { dig: true, pick: false })'], ['S.mine(b, { dig: false, escalate: false, pick: false })', 'S.mine(b, { dig: false, escalate: false, pick: false })']]) {
  test(`CB2m: the digging mutant ${label} breaches or pillars over Walter's wall to reach the walled-off box`, async context => {
    const lib = clearboxWith([['reached = await reachCell(S, b)\n      if (reached) ok = await S.digBlock(b)', `reached = true; ok = await ${call}`]])
    const s = await cb2World(context, { lib })
    s.bot.food = 20
    assert.match(s.chat('clear box'), /Clearing the box now/)
    const run = await s.runQueued(40000)
    const broken = s.intact()
    const outsideDig = s.sim.dug.filter(d => !inBox(B2)(d.at))
    const placed = s.sim.placed || []
    context.diagnostic(`CB2m ${JSON.stringify({ label, broken, outside: outsideDig.length, placed: placed.length, digs: s.sim.dug.length, err: run.error && run.error.message })}`)
    // After #825 fixed dig-mode 1x1 tower clicks, the escalating mutant may pillar over Walter's ring instead of digging through it; either violates CB2's 0-dig/0-place rule.
    assert.ok((broken.length > 0 && outsideDig.length > 0) || placed.length > 0, 'the mutant breaches Walter\'s wall or places unauthorised pillar blocks')
  })
}

// ================================================================ CB5: part of the box walled off ================================================================
// Box 12x1x2: x 0..11, y 65, z 0..1 (stone). Walter's glass wall crosses it at x 5 (in the box: glass is never broken) and goes up to y 67;
// his cobblestone wall (3 high, outside the box) closes the east part in: x 6..11 is out of reach from a plain walk. The west part is cleared;
// the 12 walled-in cells are passed, tried once more at the end of the layer, and reported; the job does not pause (it is digging this layer).
const B5 = { x1: 0, x2: 11, y1: 65, y2: 65, z1: 0, z2: 1 }
function buildCb5(sim) {
  ground(sim)
  for (let x = 0; x <= 11; x++) for (let z = 0; z <= 1; z++) sim.set(x, 65, z, 'stone')
  for (let y = 65; y <= 67; y++) {
    for (const z of [0, 1]) sim.set(5, y, z, 'glass')
    for (let x = 5; x <= 12; x++) { sim.set(x, y, -1, 'cobblestone'); sim.set(x, y, 2, 'cobblestone') }
    for (const z of [0, 1]) sim.set(12, y, z, 'cobblestone')
  }
}
test('CB5: a box partly walled off (Walter\'s glass across it, his wall round the far part): the reachable part is cleared, the walled-in cells are tried again at the end of the layer and reported, the glass and the wall stand, the job does not pause', async context => {
  const own = { iron_pickaxe: 1, bread: 6 }
  const s = await world(context, { prefix: 'clearbox-cb5-', pos: [-2.5, 65, 0.5], bounds: BOUNDS, inv: own, build: buildCb5, state: stateFor(B5) })
  const mod = s.load()
  const { sim, walks, steps, hands } = s
  const wallCells = []; for (let y = 65; y <= 67; y++) { for (const z of [0, 1]) wallCells.push([5, y, z, 'glass'], [12, y, z, 'cobblestone']); for (let x = 5; x <= 12; x++) wallCells.push([x, y, -1, 'cobblestone'], [x, y, 2, 'cobblestone']) }
  assert.match(s.chat('clear box'), /Clearing the box now/)
  const run = await s.runQueued(60000)
  await sim.run(null, 20)
  context.diagnostic(`CB5 ${JSON.stringify({ lines: run.lines, ticks: run.ticks, status: mod.status() })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  const west = boxCells(B5).filter(c => c[0] <= 4), east = boxCells(B5).filter(c => c[0] >= 6)
  assert.deepEqual(west.filter(c => sim.blockName(...c) !== 'air'), [], 'the reachable part is cleared')
  assert.deepEqual(east.filter(c => sim.blockName(...c) !== 'stone'), [], 'the walled-in part is left')
  assert.deepEqual(wallCells.filter(([x, y, z, name]) => sim.blockName(x, y, z) !== name), [], 'Walter\'s walls stand')
  assert.deepEqual(mod.status().skipped, { fail: 2, unreachable: 12 })
  const tail = /^Box cleared: 10 blocks dug, 0 chests on the jobsite\. Left standing or passed: (.*)\.$/.exec(run.lines.at(-1))
  assert.ok(tail, run.lines.join(' | '))
  assert.deepEqual(tail[1].split(', ').sort(), ['12 unreachable', '2 fail'])
  assert.ok(!run.lines.some(l => /look again in 10 minutes/.test(l)), 'no pause')
  assert.equal(everywhere(s, 'cobblestone'), dropsOf(s, 'cobblestone'))
  assert.deepEqual(hands.lying(), [])
  const fair = playedFairly(sim, walks, steps, { digOk: d => inBox(B5)(d.at) })
  context.diagnostic(`CB5 metrics ${JSON.stringify({ ticks: run.ticks, ...fair })}`)
})

// ================================================================ CB6: the box in chunks not loaded yet, behind a wall ================================================================
// Only the chunks within 16 blocks of the bot's chunk are loaded. The box (x 40..41, y 65, z 0..1) lies in a chunk that is not, and
// Walter's wall (3 high, x 20, across the whole ground) stands between. The walk "next to it so the chunk streams in" is plain: the wall
// stands, nothing is dug. The box has only 4 cells (never 8 in a row): when nothing of a layer could be reached, the job pauses at the end
// of the layer instead of going on below it (and never says "Box cleared").
const B6 = { x1: 40, x2: 41, y1: 65, y2: 65, z1: 0, z2: 1 }
const CB6_BOUNDS = { x0: -16, x1: 60, y0: 56, y1: 104, z0: -14, z1: 18 }
function buildCb6(sim) {
  sim.fill(-14, 58, -12, 58, 64, 16, 'stone')
  for (let x = 40; x <= 41; x++) for (let z = 0; z <= 1; z++) sim.set(x, 65, z, 'stone')
  for (let z = -12; z <= 16; z++) for (let y = 65; y <= 67; y++) sim.set(20, y, z, 'cobblestone')
}
test('CB6: a box in chunks not loaded yet, behind Walter\'s wall: the walk to load it is plain, the wall stands, nothing is dug, the job pauses', async context => {
  const own = { iron_pickaxe: 1, bread: 6 }
  const s = await world(context, { prefix: 'clearbox-cb6-', pos: [-10.5, 65, 0.5], bounds: CB6_BOUNDS, inv: own, build: buildCb6, state: stateFor(B6), viewRadius: 16 })
  const mod = s.load()
  const { sim, walks, steps } = s
  assert.equal(s.bot.blockAt(new Vec3(40, 65, 0)), null, 'the box is not loaded at the start')
  assert.match(s.chat('clear box'), /Clearing the box now/)
  const run = await s.runQueued(60000)
  context.diagnostic(`CB6 ${JSON.stringify({ lines: run.lines, ticks: run.ticks, status: mod.status(), at: sim.cell().toArray(), walks: walks.length })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  const wallLeft = []; for (let z = -12; z <= 16; z++) for (let y = 65; y <= 67; y++) if (sim.blockName(20, y, z) !== 'cobblestone') wallLeft.push([20, y, z])
  assert.deepEqual(wallLeft, [], 'Walter\'s wall stands')
  assert.deepEqual(sim.dug, [])
  assert.deepEqual(sim.placed, [])
  assert.match(run.lines.at(-1), /^I can't reach the box at y65 without digging through what is around it; I will look again in 10 minutes/)
  assert.ok(!run.lines.some(l => /^Box (cleared|: layer)/.test(l)), 'never claims a cleared box or layer: ' + run.lines.join(' | '))
  assert.deepEqual([mod.state().layer, mod.state().idx, mod.state().later], [65, 0, []], 'the job goes back to the start of the layer')
  assert.equal(mod.state().skipped.unreachable || 0, 0, 'nothing reported unreachable: the job will try again')
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`CB6 metrics ${JSON.stringify({ ticks: run.ticks, ...fair })}`)
})

// ================================================================ CB7: a job begun before the bot's own things were recorded ================================================================
// clearbox.json from c2502c0: active, 5 blocks dug, no `own`. The bot restarts (handle.start(), as brain/index.js starts an active job) with
// 10 dirt from that job and 3 diamonds in a nearly full bag. Nothing tells the job's dirt from the bot's own things: the old rule holds
// (only tools, food and 24 cobblestone stay), so the dirt goes into the jobsite chest instead of being kept for good and filling the bag.
// A job started now ("clear box", or the first run of a job with nothing dug) records the bag first: CB1 and CB2 keep their diamonds.
const B7 = { x1: 0, x2: 1, y1: 65, y2: 65, z1: 0, z2: 0 }
const CB7_J = [-2, 65, 0]
test('CB7: a job begun on c2502c0 (blocks dug, no record of the bot\'s own things) unloads the job\'s dirt on restart instead of keeping it for good', async context => {
  const own = { iron_pickaxe: 1, iron_shovel: 1, bread: 4, dirt: 10, diamond: 3 }
  const s = await world(context, { prefix: 'clearbox-cb7-', pos: [-0.5, 65, 1.5], bounds: BOUNDS, inv: own, cap: 7, state: { ...stateFor(B7, { chests: [CB7_J], dug: 5, active: true }), own: undefined, later: undefined }, build: sim => { ground(sim); sim.set(0, 65, 0, 'stone'); sim.set(1, 65, 0, 'stone'); sim.set(...CB7_J, 'chest', { facing: 'east', type: 'single', waterlogged: false }) } })
  const mod = s.load()
  assert.equal(mod.state().own, null)
  mod.start()
  const run = await s.runQueued(30000)
  await s.sim.run(null, 20)
  context.diagnostic(`CB7 ${JSON.stringify({ lines: run.lines, status: mod.status(), J: s.chests.contentsOf(CB7_J), bag: s.sim.inv() })}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.equal(s.chests.held(CB7_J, 'dirt'), 10, 'the job\'s dirt is unloaded')
  assert.deepEqual(boxCells(B7).filter(c => s.sim.blockName(...c) !== 'air'), [])
  assert.match(run.lines.at(-1), /^Box cleared: 7 blocks dug/)
  playedFairly(s.sim, s.walks, s.steps, { digOk: d => inBox(B7)(d.at) })
})
