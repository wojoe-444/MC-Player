'use strict'
// The food plot (brain/foodplot, CIV-11/CIV-22) and charcoal processing (brain/charcoal, CIV-12) on REAL mineflayer-pathfinder +
// prismarine-physics (tools/ladderlab/world over test/nav.helpers): offline, virtual time, no server. The navigator runs with the PRODUCTION
// default escalate: true, so a walk that leaves out `escalate: false` really digs (brain/nav/reach.js); built-in mutation checks prove it.
//   F1  a full harvest -> replant -> bank cycle on an irrigated 5-row carrot plot, chest through a 1-wide corridor and past a pillar
//   F2  a plot walled off by a player, and a plot chest walled off by a player: refused, nothing dug or placed (+ mutation controls)
//   F3  a stop between a harvest and the pickup, a restart, then the corridor to the chest shut while the bot carries the harvest, then reopened
//   C1  logs from a log chest (bay A) -> the furnace behind a pillar (bay B) -> charcoal into the output chest (room C, through a 1-wide corridor)
//   C2  the furnace walled off by a player: refused, nothing dug or placed (+ mutation control); the fetched logs go back
//   C3  the doorway to the furnace shut while the bot carries logs; the corridor to the output chest shut while it carries charcoal; both reopen
//   C4  a stop in the middle of a smelt (logs and fuel inside the furnace), then a restart that empties the furnace first and finishes
// Model rules (the world is the lab's, the rest is this file's):
//   - chests and furnaces: an open is refused (and hangs, as an out-of-reach open does on a server: mineflayer's openBlock waits for windowOpen
//     with no timeout) beyond 4.5 blocks from the eye to the block centre or without a clear ray to it. A window stops working out of reach.
//   - the furnace smelts on its own, window open or not: 200 ticks a log, one coal or charcoal burns 1600 ticks (8 items), lit only with input.
//   - crops: a carrot is harvested by digging the crop (reach 4.5 to its centre, clear ray); it drops an item ENTITY (3 carrots when ripe, 1
//     otherwise) with vanilla's 10-tick pickup delay, picked up when the player's box grown by 1 x 0.5 x 1 touches it; an item lies 6000 ticks.
//     A carrot is planted on the top face of farmland only (a player standing in the cell does not block it: crops have no collision box).
//   - trampling (vanilla FarmBlock.fallOn): a landing on farmland after a fall of more than 0.5 blocks may turn it to dirt (chance fall - 0.5);
//     here EVERY such landing tramples (the worst case), the crop on it pops off as an item.
//   - light is not simulated: every block reports light 15 (a lit chamber).
// NOT modelled (unproven on a live server): item motion (drops lie still where they land, at the cell centre), the server's exact window
// protocol and lag, crop growth over time, item merging, the double-chest rules, other players.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const Module = require('node:module')
const { rig, Vec3, mcData, goals } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSkills = require('../brain/autopilot/skills')
const makeSafehand = require('../brain/safehand')
const losLib = require('../brain/los')
const plotStore = require('../brain/foodplot/state')
const plotConfig = require('../brain/foodplot/config.json')
const PLAN = require('../brain/foodplot/plan')

const REACH = 4.5
const CHEST_SLOTS = 27
const key = (p) => `${p.x},${p.y},${p.z}`
const nextTickOf = (bot) => new Promise(resolve => bot.once('physicsTick', resolve))

// a copy of a production module with one piece of text changed: the built-in mutation checks
function mutant(rel, from, to) {
  const file = require.resolve(rel)
  const source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  assert.ok(source.includes(from), `the mutation target is still in ${rel}: ${from}`)
  const copy = new Module(file, module)
  copy.filename = file
  copy.paths = Module._nodeModulePaths(path.dirname(file))
  copy._compile(source.split(from).join(to), file)
  return copy.exports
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
    steps.push({ tick: sim.ticks, distance: Math.hypot(here.x - last.x, here.z - last.z), recentred: idle && (snapped(here.x, last.x) || snapped(here.z, last.z)) })
    last = here.clone()
  })
  return steps
}
const walked = steps => steps.reduce((sum, step) => sum + step.distance, 0)
// the anti-teleport check of test/settlement.chamber-physics.test.js: every walk plain (never an escalation), every physics tick under 0.35
// blocks, at most one pathfinder recentring (< 0.85) per walk. Digs and placements are checked by each scenario (the plot digs ripe carrots).
function movedFairly(sim, walks, steps) {
  assert.deepEqual(sim.refused, [], 'nothing the lab refused (reach, sight, a full cell)')
  for (const walk of walks) assert.deepEqual([walk.escalate, !!walk.startAtDig], [false, false], JSON.stringify(walk))
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  const biggest = Math.max(0, ...physics.map(step => step.distance))
  assert.ok(biggest < 0.35, JSON.stringify(physics.filter(step => step.distance >= 0.35)))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  assert.ok(snaps.length <= walks.length, JSON.stringify({ snaps, walks: walks.length }))
  return { physicsTicks: steps.length, walked: +walked(steps).toFixed(1), maxPhysicsStep: +biggest.toFixed(3), snaps: snaps.length, walks: walks.length }
}
function put(sim, bot, cell, name, props) {
  const at = new Vec3(...cell), old = bot.blockAt(at)
  if (name === 'air') sim.clear(...cell); else sim.set(...cell, name, props)
  bot.emit('blockUpdate', old, bot.blockAt(at))
}
// every nav.goto (the navigator's public go-to: the skills, gotoNear and tryGoto all end here) with its options
function recordWalks(sim, nav, walks = []) {
  const goto = nav.goto.bind(nav)
  nav.goto = async (goal, opts = {}) => {
    const startTick = sim.ticks, res = await goto(goal, opts)
    walks.push({ label: opts.label, ok: res.ok, err: res.err, escalate: opts.escalate, startAtDig: opts.startAtDig, ticks: sim.ticks - startTick, at: nav.bot.entity.position.floored().toArray() })
    return res
  }
  return walks
}
// a scheduler task context as brain/scheduler.js makes it: sleep() and onAbort() reject/fire with AbortError the moment the task is aborted
function taskCtx(bot, sim, { resumed = false } = {}) {
  const waiters = new Set()
  const abortError = () => Object.assign(new Error('owner cancelled'), { name: 'AbortError' })
  const ctx = {
    aborted: false, resumed, state: {},
    checkpoint() { if (ctx.aborted) throw abortError() },
    onAbort(fn) { if (ctx.aborted) { fn(abortError()); return () => {} } waiters.add(fn); return () => waiters.delete(fn) },
    abort() { ctx.aborted = true; for (const fn of [...waiters]) { waiters.delete(fn); try { fn(abortError()) } catch {} } },
    sleep: ms => new Promise((resolve, reject) => {
      if (ctx.aborted) return reject(abortError())
      const end = sim.now() + ms
      const stop = (e) => { bot.off('physicsTick', tick); reject(e) }
      const tick = () => { if (sim.now() >= end) { bot.off('physicsTick', tick); waiters.delete(stop); resolve() } }
      waiters.add(stop)
      bot.on('physicsTick', tick)
    }),
    progress() {}
  }
  return ctx
}
async function drive(sim, fn, maxTicks, logs = []) {
  let done = false, value, error
  const startTick = sim.ticks
  Promise.resolve().then(fn).then(result => { value = result }, err => { error = err }).finally(() => { done = true })
  await sim.run(() => done, maxTicks)
  assert.ok(done, 'the job did not finish within ' + maxTicks + ' ticks: ' + logs.slice(-10).join(' | '))
  return { value, error, ticks: sim.ticks - startTick }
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

// ---------------------------------------------------------------- the world model: light, findBlocks, chests, furnaces, drops, crops, trampling ----------------------------------------------------------------

// a lit chamber, and mineflayer's own findBlocks semantics (distance from the FLOORED position to the block's corner, options.point honoured)
function worldBasics(sim, bot) {
  const blockAt = bot.blockAt
  bot.blockAt = (p, extra) => { const b = blockAt(p, extra); if (b) { b.light = 15; b.skyLight = 0 } return b }
  const labFind = bot.findBlocks
  bot.findBlocks = (options) => {
    const point = (options.point || bot.entity.position).floored(), max = options.maxDistance || 16
    const saved = bot.entity.position
    bot.entity.position = point.offset(0.5, 0, 0.5)
    let found
    try { found = labFind({ ...options, maxDistance: max + 3, count: 100000 }) } finally { bot.entity.position = saved }
    return found.filter(p => p.distanceTo(point) <= max).sort((a, b) => a.distanceTo(point) - b.distanceTo(point)).slice(0, options.count || 1)
  }
  bot.findBlock = (options) => { const p = bot.findBlocks({ ...options, count: 1 })[0]; return p ? bot.blockAt(p) : null }
  bot.inventory.emptySlotCount = () => 20
  bot.clickWindow = async () => {}
  bot.closeWindow = () => {}
  bot.currentWindow = null
}
const eyeOf = (bot) => bot.entity.position.offset(0, 1.62, 0)
// the first collision shape on the ray from the eye to `to` belongs to `cell` (or there is none)
function clearRay(bot, to, cell) {
  const from = eyeOf(bot), d = to.minus(from), len = d.norm()
  if (len < 1e-6) return true
  const hit = bot.world.raycast(from, d.scaled(1 / len), len + 0.01)
  return !hit || key(hit.position) === key(cell)
}
function seenCentre(bot, block) {
  const centre = block.position.offset(0.5, 0.5, 0.5), from = eyeOf(bot), offset = centre.minus(from), length = offset.norm()
  const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.01)
  return !!hit && key(hit.position) === key(block.position)
}

function installChests(sim, bot, contents) {
  const chests = new Map()
  for (const [position, stacks] of contents) {
    const slots = Array(CHEST_SLOTS).fill(null)
    stacks.forEach((stack, index) => { slots[index] = { ...stack } })
    chests.set(position.join(','), slots)
  }
  const opens = [], refusals = []
  const bagItem = (name) => bot.inventory.items().find(item => item.name === name)
  const stackSize = (name) => mcData.itemsByName[name].stackSize
  const labOpen = bot.openContainer
  bot.openContainer = async (block) => {
    const at = key(block.position), slots = chests.get(at)
    if (!slots) { if (labOpen) return labOpen(block); throw new Error('no container at ' + at) }
    const distance = eyeOf(bot).distanceTo(block.position.offset(0.5, 0.5, 0.5))
    if (distance > REACH || !losLib.canSee(bot, block)) {
      refusals.push({ chest: at, distance: +distance.toFixed(2), tick: sim.ticks })
      return new Promise(() => {})
    }
    await nextTickOf(bot)
    opens.push({ chest: at, distance: +distance.toFixed(2), tick: sim.ticks })
    const stillInReach = () => eyeOf(bot).distanceTo(block.position.offset(0.5, 0.5, 0.5)) <= REACH
    return {
      inventoryStart: CHEST_SLOTS,
      containerItems: () => slots.filter(Boolean).map(stack => ({ ...stack, type: mcData.itemsByName[stack.name].id })),
      async withdraw(type, metadata, count) {
        await nextTickOf(bot)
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
        await nextTickOf(bot)
        if (!stillInReach()) throw new Error('window closed: out of reach')
        const name = mcData.items[type].name, carried = bagItem(name), max = stackSize(name)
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
  const held = (position, name) => (chests.get(position.join(',')) || []).filter(stack => stack && stack.name === name).reduce((sum, stack) => sum + stack.count, 0)
  return { opens, refusals, held }
}

// furnaces that smelt on their own: 200 ticks an item, one coal or charcoal burns 1600 ticks; lit only while there is something to smelt
function installFurnaces(sim, bot, positions) {
  const furnaces = new Map(positions.map(p => [p.join(','), { input: null, fuel: null, output: null, burn: 0, cook: 0, cooked: 0, burnt: 0 }]))
  const RESULT = (name) => (/_log$/.test(name) ? 'charcoal' : null)
  const BURN = { coal: 1600, charcoal: 1600 }
  bot.on('physicsTick', () => {
    for (const f of furnaces.values()) {
      if (f.burn > 0) f.burn--
      const result = f.input && RESULT(f.input.name)
      const can = !!result && (!f.output || (f.output.name === result && f.output.count < 64))
      if (f.burn <= 0 && can && f.fuel) { f.burn = BURN[f.fuel.name] || 0; f.burnt++; if (!--f.fuel.count) f.fuel = null }
      if (f.burn > 0 && can) {
        if (++f.cook >= 200) { f.cook = 0; f.cooked++; if (!--f.input.count) f.input = null; f.output = { name: result, count: (f.output ? f.output.count : 0) + 1 } }
      } else if (f.cook > 0) f.cook = Math.max(0, f.cook - 2)
    }
  })
  const opens = [], refusals = []
  const bagItem = (name) => bot.inventory.items().find(item => item.name === name)
  bot.openFurnace = async (block) => {
    const at = key(block.position), f = furnaces.get(at)
    if (!f) throw new Error('This is not a furnace-like window')
    const distance = eyeOf(bot).distanceTo(block.position.offset(0.5, 0.5, 0.5))
    if (distance > REACH || !losLib.canSee(bot, block)) {
      refusals.push({ furnace: at, distance: +distance.toFixed(2), tick: sim.ticks })
      return new Promise(() => {})
    }
    await nextTickOf(bot)
    opens.push({ furnace: at, distance: +distance.toFixed(2), tick: sim.ticks })
    const stillInReach = () => eyeOf(bot).distanceTo(block.position.offset(0.5, 0.5, 0.5)) <= REACH
    const item = (s) => (s ? { name: s.name, count: s.count, type: mcData.itemsByName[s.name].id } : null)
    const take = async (slot) => {
      await nextTickOf(bot)
      if (!stillInReach()) throw new Error('window closed: out of reach')
      const s = f[slot]
      if (!s) return null
      f[slot] = null
      sim.give(s.name, s.count)
      return item(s)
    }
    const putIn = async (slot, type, count) => {
      await nextTickOf(bot)
      if (!stillInReach()) throw new Error('window closed: out of reach')
      const name = mcData.items[type].name, carried = bagItem(name), cur = f[slot]
      if (!carried || carried.count < count) throw new Error(`not enough ${name}`)
      if (cur && cur.name !== name) throw new Error(`the ${slot} slot holds ${cur.name}`)
      if ((cur ? cur.count : 0) + count > 64) throw new Error(`the ${slot} slot is full`)
      carried.count -= count
      f[slot] = { name, count: (cur ? cur.count : 0) + count }
    }
    return {
      type: 'minecraft:furnace',
      outputItem: () => item(f.output), inputItem: () => item(f.input), fuelItem: () => item(f.fuel),
      takeOutput: () => take('output'), takeInput: () => take('input'), takeFuel: () => take('fuel'),
      putFuel: (type, meta, count) => putIn('fuel', type, count), putInput: (type, meta, count) => putIn('input', type, count),
      close() {}
    }
  }
  const of = (p) => furnaces.get(p.join(','))
  const holds = (p, name) => { const f = of(p); return ['input', 'fuel', 'output'].reduce((s, k) => s + (f[k] && f[k].name === name ? f[k].count : 0), 0) }
  return { opens, refusals, of, holds }
}

// item entities with vanilla's pickup rules (10-tick delay, the player's box grown by 1 x 0.5 x 1, 6000 ticks to despawn)
function installDrops(sim, bot) {
  let nextId = 7000
  const spawned = [], picked = [], despawned = []
  bot.nearestEntity = (filter = () => true) => {
    let best = null, bestD = Infinity
    for (const e of Object.values(bot.entities)) {
      if (!e || e === bot.entity || !filter(e)) continue
      const d = e.position.distanceTo(bot.entity.position)
      if (d < bestD) { bestD = d; best = e }
    }
    return best
  }
  const spawn = (item, count, at) => {
    const e = { id: nextId++, type: 'object', name: 'item', displayName: 'Item', position: at.clone(), velocity: new Vec3(0, 0, 0), width: 0.25, height: 0.25, item, count, born: sim.ticks }
    bot.entities[e.id] = e
    spawned.push({ id: e.id, item, count, at: at.toArray().map(n => +n.toFixed(3)), tick: sim.ticks })
    bot.emit('entitySpawn', e)
    return e
  }
  bot.on('physicsTick', () => {
    const p = bot.entity.position
    for (const e of Object.values(bot.entities)) {
      if (!e || e.name !== 'item') continue
      if (sim.ticks - e.born >= 6000) { delete bot.entities[e.id]; despawned.push({ id: e.id, item: e.item, count: e.count, tick: sim.ticks }); bot.emit('entityGone', e); continue }
      if (sim.ticks - e.born < 10) continue
      const q = e.position
      const touches = q.x + 0.125 >= p.x - 1.3 && q.x - 0.125 <= p.x + 1.3 && q.z + 0.125 >= p.z - 1.3 && q.z - 0.125 <= p.z + 1.3 && q.y + 0.25 >= p.y - 0.5 && q.y <= p.y + 2.3
      if (!touches) continue
      delete bot.entities[e.id]
      sim.give(e.item, e.count)
      picked.push({ id: e.id, item: e.item, count: e.count, tick: sim.ticks })
      bot.emit('entityGone', e)
    }
  })
  const lying = () => Object.values(bot.entities).filter(e => e && e.name === 'item')
  const sum = (list, item = 'carrot') => list.filter(d => d.item === item).reduce((s, d) => s + d.count, 0)
  return { spawn, spawned, picked, despawned, lying, sum }
}

const CROPS = /^(carrots|wheat|potatoes|beetroots)$/
const SCATTER = [[0.3, -0.3], [-0.3, 0.3], [0.3, 0.3], [-0.3, -0.3]]
const TILLABLE = /^(dirt|grass_block|dirt_path)$/
// harvesting, planting and tilling with vanilla's rules; trampling on every landing after a fall of more than half a block
function installFarm(sim, bot, drops, { ripeDrop = 3 } = {}) {
  const farm = { harvested: [], planted: [], tilled: [], trampled: [], landings: [] }
  const labDig = bot.dig, labPlace = bot.placeBlock, labActivate = bot.activateBlock
  const refuse = (why, extra = {}) => { sim.refused.push({ tick: sim.ticks, why, ...extra }); throw new Error('refused: ' + why) }
  const popCrop = (x, y, z) => {
    const b = bot.blockAt(new Vec3(x, y, z))
    if (!b || !CROPS.test(b.name)) return null
    const age = Number(b.getProperties().age)
    put(sim, bot, [x, y, z], 'air')
    // vanilla pops a drop at the centre +-0.25 with a small random push: here a fixed scatter of 0.3 a side, lying on the farmland's top (15/16 high)
    const [ox, oz] = SCATTER[drops.spawned.length % SCATTER.length]
    drops.spawn('carrot', age >= 7 ? ripeDrop : 1, new Vec3(x + 0.5 + ox, y - 0.0625, z + 0.5 + oz))
    return age
  }
  bot.dig = async (b, forceLook) => {
    if (!b || !CROPS.test(b.name)) return labDig(b, forceLook)
    const centre = b.position.offset(0.5, 0.5, 0.5)
    if (eyeOf(bot).distanceTo(centre) > REACH) refuse('cannot-dig', { at: b.position.toString() })
    if (!clearRay(bot, centre, b.position)) refuse('dig-no-line-of-sight', { at: b.position.toString() })
    await bot.lookAt(centre)
    await nextTickOf(bot)                                      // crops break at once
    const { x, y, z } = b.position
    const age = popCrop(x, y, z)
    sim.dug.push({ tick: sim.ticks, name: b.name, at: [x, y, z], age })
    const drop = drops.spawned.at(-1), me = bot.entity.position
    farm.harvested.push({ at: [x, y, z], age, tick: sim.ticks, inPickupReach: !!drop && Math.abs(drop.at[0] - me.x) <= 1.425 && Math.abs(drop.at[2] - me.z) <= 1.425 })
  }
  bot.placeBlock = async (ref, face) => {
    const held = bot.heldItem
    if (!held || held.name !== 'carrot') return labPlace(ref, face)
    if (!held.count) refuse('nothing-in-hand')
    if (ref.name !== 'farmland' || face.y !== 1) refuse('carrots-need-the-top-of-farmland', { ref: ref.name })
    const target = ref.position.plus(face), there = bot.blockAt(target)
    if (!there || !/^(air|cave_air)$/.test(there.name)) refuse('cell-not-empty', { at: target.toString() })
    const top = ref.position.offset(0.5, 0.9375 - 0.001, 0.5)
    if (eyeOf(bot).distanceTo(top) > REACH) refuse('out-of-reach', { d: +eyeOf(bot).distanceTo(top).toFixed(2) })
    if (!clearRay(bot, top, ref.position)) refuse('no-line-of-sight', { at: ref.position.toString() })
    await bot.lookAt(top)
    put(sim, bot, target.toArray(), 'carrots', { age: 0 })
    held.count--
    sim.placed.push({ tick: sim.ticks, name: 'carrots', at: target.toArray() })
    farm.planted.push({ at: target.toArray(), tick: sim.ticks })
  }
  bot.activateBlock = async (block, face) => {
    const held = bot.heldItem
    if (!held || !/_hoe$/.test(held.name) || !TILLABLE.test(block.name)) return labActivate(block, face)
    const above = bot.blockAt(block.position.offset(0, 1, 0))
    if (above && !/^(air|cave_air)$/.test(above.name)) return
    const top = block.position.offset(0.5, 0.999, 0.5)
    if (eyeOf(bot).distanceTo(top) > REACH) refuse('till-out-of-reach')
    if (!clearRay(bot, top, block.position)) refuse('till-no-line-of-sight')
    put(sim, bot, block.position.toArray(), 'farmland', { moisture: 7 })
    farm.tilled.push({ at: block.position.toArray(), tick: sim.ticks })
  }
  // fall distance as vanilla keeps it: downward movement while off the ground, reset in water and on landing
  let airborne = false, fall = 0, lastY = bot.entity.position.y
  const supportOf = (p) => {
    const y = Math.floor(p.y - 1e-3)
    for (const [dx, dz] of [[0, 0], [0.3, 0.3], [0.3, -0.3], [-0.3, 0.3], [-0.3, -0.3]]) {
      const b = bot.blockAt(new Vec3(p.x + dx, y, p.z + dz))
      if (b && b.name === 'farmland') return b
    }
    return bot.blockAt(new Vec3(p.x, y, p.z))
  }
  bot.on('physicsTick', () => {
    const p = bot.entity.position
    if (bot.entity.isInWater) { fall = 0; airborne = false }
    else if (!bot.entity.onGround) { if (p.y < lastY) fall += lastY - p.y; airborne = true }
    else {
      if (airborne || fall > 0) {
        const under = supportOf(p)
        if (under && under.name === 'farmland') {
          farm.landings.push({ at: under.position.toArray(), fall: +fall.toFixed(3), tick: sim.ticks })
          if (fall > 0.5) {
            const { x, y, z } = under.position
            const age = popCrop(x, y + 1, z)
            put(sim, bot, [x, y, z], 'dirt')
            if (bot.entity.position.y < y + 1) bot.entity.position.y = y + 1          // vanilla turnToDirt pushes the entities on it up
            farm.trampled.push({ at: [x, y, z], fall: +fall.toFixed(3), crop: age, tick: sim.ticks })
          }
        }
      }
      airborne = false; fall = 0
    }
    lastY = p.y
  })
  return farm
}

// ---------------------------------------------------------------- the food plot chamber ----------------------------------------------------------------
// Rock from y 58 to 69, feet y 64 (stone floor y 63):
//   room A   x 0..10, z -6..6: the plot, soil layer y 63 (flush with the floor), zone x 3..7, z -2..2, water at 5,63,0; 24 cells of farmland
//            with carrots: ripe (age 7) where x + z is even, age 3 elsewhere
//   rock     x 11..13, a 1-wide, 2-tall corridor at z 4
//   room B   x 14..19, z -2..6: the plot chest at 18,64,2 behind a pillar at x 16, z 1..3 (y 64..66)
const ZONE = { x1: 3, z1: -2, x2: 7, z2: 2, y: 63 }
const WATER = { x: 5, z: 0 }
const PLOT_CHEST = [18, 64, 2]
const PLOT_CORRIDOR = [11, 12, 13].map(x => [x, 64, 4])
const PLOT_OWN = { bread: 6, wheat_seeds: 5, iron_hoe: 1, stone_pickaxe: 1 }
const plotCells = () => { const out = []; for (let x = ZONE.x1; x <= ZONE.x2; x++) for (let z = ZONE.z1; z <= ZONE.z2; z++) if (!(x === WATER.x && z === WATER.z)) out.push({ x, z, ripe: (x + z) % 2 === 0 }); return out }

function buildPlot(sim) {
  sim.fill(-3, 58, -8, 22, 69, 8, 'stone')
  const carve = (x0, x1, z0, z1, y1 = 66) => { for (let x = x0; x <= x1; x++) for (let y = 64; y <= y1; y++) for (let z = z0; z <= z1; z++) sim.clear(x, y, z) }
  carve(0, 10, -6, 6)
  for (const [x, y, z] of PLOT_CORRIDOR) { sim.clear(x, y, z); sim.clear(x, y + 1, z) }
  carve(14, 19, -2, 6)
  sim.fill(16, 64, 1, 16, 66, 3, 'stone')
  for (const c of plotCells()) { sim.set(c.x, 63, c.z, 'farmland', { moisture: 7 }); sim.set(c.x, 64, c.z, 'carrots', { age: c.ripe ? 7 : 3 }) }
  sim.set(WATER.x, 63, WATER.z, 'water', { level: 0 })
  sim.set(...PLOT_CHEST, 'chest', { facing: 'west', type: 'single', waterlogged: false })
}

async function plotRig(context, { start = [8.5, 64, 5.5], build = () => {}, lib = require('../brain/foodplot/engine'), chest = [] } = {}) {
  const dir = tmpDir(context, 'foodplot-physics-')
  const lab = await rig({ make: makeLab, pos: start, bounds: { x0: -3, x1: 22, y0: 58, y1: 70, z0: -8, z1: 8 }, inv: PLOT_OWN }, sim => { buildPlot(sim); build(sim) }, { config: { escalate: true } })
  context.after(() => lab.close())
  const { sim, bot, nav } = lab
  assert.equal(nav.cfg.escalate, true, 'the production default: a go-to the plain planner cannot solve escalates unless told not to')
  virtualTime(context, sim, bot)
  worldBasics(sim, bot)
  const drops = installDrops(sim, bot)
  const farm = installFarm(sim, bot, drops)
  const chests = installChests(sim, bot, [[PLOT_CHEST, chest]])
  const walks = recordWalks(sim, nav)
  const steps = stepLog(sim, bot)
  const logs = [], said = []
  const file = path.join(dir, 'foodplot-state.json')
  // join.js tryGoto as brain/index.js hands it to the modules (api.tryGoto): every option, escalate included, reaches nav.goto
  const tryGoto = (goal, label, ms = 45000, opts = {}) => nav.goto(goal, { label, ms, ...opts })
  const makeEngine = (state, engineLib = lib) => engineLib({ bot, say: t => said.push(t), goals, tryGoto, safehand: makeSafehand({ bot }), stopNav: () => nav.stop(),
    canSee: (t) => losLib.canSee(bot, t), config: { ...plotConfig }, state, save: () => plotStore.save(file, state, () => Date.now()), rulesFn: () => null,
    now: () => Date.now(), log: m => logs.push(sim.ticks + ' plot ' + m) })
  const state = plotStore.load(file)
  const engine = makeEngine(state)
  const defined = engine.define(ZONE, { water: WATER, chest: { x: PLOT_CHEST[0], y: PLOT_CHEST[1], z: PLOT_CHEST[2] } })
  assert.ok(defined.ok, JSON.stringify(defined))
  // the plot has been running: all 24 cells are in production (as the state file would say after earlier runs)
  state.active = plotCells().map(c => `${c.x},${c.z}`); state.target = 24; plotStore.save(file, state)
  // what a failure message shows: the last walks, the farm work, the refusals, where the bot is, the last log lines
  const dump = () => JSON.stringify({ walks: walks.slice(-6), harvested: farm.harvested.map(h => h.at.join()), planted: farm.planted.map(h => h.at.join()), trampled: farm.trampled, refusals: chests.refusals, refused: sim.refused, pos: bot.entity.position, logs: logs.slice(-6), picked: drops.picked.length, lying: drops.lying().map(e => e.position) })
  const run = (eng, ctx, maxTicks = 12000) => drive(sim, () => eng.run(ctx, { manual: true }), maxTicks, { slice: () => [dump()] })
  // carrot conservation: everything that dropped is in the bag or the chest, or was planted back
  const carrots = () => ({ bag: sim.count('carrot'), chest: chests.held(PLOT_CHEST, 'carrot'), dropped: drops.sum(drops.spawned), picked: drops.sum(drops.picked), lying: drops.sum(drops.lying().map(e => ({ item: e.item, count: e.count }))), planted: farm.planted.length })
  const crop = (x, z) => { const b = bot.blockAt(new Vec3(x, 64, z)); return b && b.name === 'carrots' ? Number(b.getProperties().age) : b && b.name }
  return { dir, file, lab, sim, bot, nav, drops, farm, chests, walks, steps, logs, said, state, engine, makeEngine, run, carrots, crop, dump }
}

// every dig was a RIPE carrot of a plot cell, every placement a carrot on the plot's farmland; nothing else was touched
function farmedFairly(p) {
  const inPlot = (x, z) => plotCells().some(c => c.x === x && c.z === z)
  for (const d of p.sim.dug) assert.ok(d.name === 'carrots' && d.age === 7 && d.at[1] === 64 && inPlot(d.at[0], d.at[2]), 'a dig that is not a ripe plot carrot: ' + JSON.stringify(d))
  for (const pl of p.sim.placed) assert.ok(pl.name === 'carrots' && pl.at[1] === 64 && inPlot(pl.at[0], pl.at[2]), 'a placement that is not a plot carrot: ' + JSON.stringify(pl))
  assert.deepEqual(p.farm.trampled, [], 'no farmland trampled')
  for (const c of plotCells()) assert.equal(p.sim.blockName(c.x, 63, c.z), 'farmland', `the soil of ${c.x},${c.z}`)
  assert.equal(p.sim.blockName(WATER.x, 63, WATER.z), 'water')
}
const ownKept = (sim) => { for (const [name, n] of Object.entries(PLOT_OWN)) assert.equal(sim.count(name), n, name + ' (the bot\'s own) untouched') }

test('F1: the food plot harvests every ripe carrot, replants each spot, banks the surplus it made and tramples nothing, on real physics', async context => {
  const p = await plotRig(context)
  const { sim, state, engine, chests, farm, drops, walks, steps, said } = p
  const ripe = plotCells().filter(c => c.ripe), unripe = plotCells().filter(c => !c.ripe)
  assert.equal(ripe.length, 12)
  const r = await p.run(engine, taskCtx(p.bot, sim))
  assert.equal(r.error, undefined, r.error && r.error.stack)
  assert.deepEqual(r.value, { status: 'done' })
  // every ripe carrot was dug once and its spot replanted; no unripe carrot was broken; nothing else was dug or placed
  assert.deepEqual(farm.harvested.map(h => h.at.join()).sort(), ripe.map(c => `${c.x},64,${c.z}`).sort(), p.dump())
  assert.ok(farm.harvested.every(h => h.age === 7))
  assert.deepEqual(farm.planted.map(h => h.at.join()).sort(), ripe.map(c => `${c.x},64,${c.z}`).sort())
  for (const c of ripe) assert.equal(p.crop(c.x, c.z), 0, `${c.x},${c.z} replanted`)
  for (const c of unripe) assert.equal(p.crop(c.x, c.z), 3, `${c.x},${c.z} left to grow`)
  farmedFairly(p)
  // conservation: 12 x 3 carrots dropped, every one picked up (no item pile), 12 planted back, the rest is in the bag or the chest
  const k = p.carrots()
  assert.deepEqual([k.dropped, k.picked, k.lying, k.planted], [36, 36, 0, 12], JSON.stringify(k))
  assert.equal(k.bag + k.chest, k.picked - k.planted, JSON.stringify(k))
  // the ledger is the world: 36 picked, 12 planted, 24 made; the surplus over the 4 seeds kept is banked
  assert.deepEqual([state.ledger.harvested, state.ledger.planted, state.ledger.deposited, state.ledger.withdrawn], [36, 12, 20, 0], JSON.stringify(state.ledger))
  assert.deepEqual([k.chest, k.bag], [20, 4])
  assert.deepEqual(state.pending, [])
  assert.equal(state.lastResult.harvested, 12)
  assert.ok(said.some(t => /^Food plot: picked 12 carrot plant\(s\) \(\+36 carrots\), planted 12, stored 20 in the chest\. 24\/24 cells growing; net food made: 24, chest \+20\./.test(t)), said.join(' | '))
  // the chest was opened in reach and in view only; the bot's own things are untouched
  assert.deepEqual(chests.refusals, [])
  assert.ok(chests.opens.length >= 1 && chests.opens.every(o => o.distance <= REACH), JSON.stringify(chests.opens))
  ownKept(sim)
  assert.equal(p.nav.reach.stats.escalations, 0)
  const fair = movedFairly(sim, walks, steps)
  assert.ok(fair.walked > 2 * (PLOT_CHEST[0] - 7 - REACH), 'walked ' + fair.walked)
  context.diagnostic(`F1 ${JSON.stringify({ ticks: r.ticks, digs: sim.dug.length, places: sim.placed.length, trampled: farm.trampled.length, farmlandLandings: farm.landings.length, maxFarmlandFall: Math.max(0, ...farm.landings.map(l => l.fall)), pickups: drops.picked.length, chestOpens: chests.opens.length, ...fair })}`)
})

// ---------------------------------------------------------------- F2: walled off by a player (production escalate: true) ----------------------------------------------------------------
// F2a: the bot is in room B and a player has shut the corridor with cobblestone: the whole plot lies beyond it.
// F2b: a player has boxed the plot chest in with cobblestone (x 17..19, z 1..3, y 64..65 round the chest, and the block on top of it).
const PLOT_WALL = [[12, 64, 4], [12, 65, 4]]
const CHEST_BOX = (() => { const out = []; for (let x = 17; x <= 19; x++) for (let y = 64; y <= 65; y++) for (let z = 1; z <= 3; z++) if (!(x === 18 && y === 64 && z === 2)) out.push([x, y, z]); return out })()
const intact = (sim, cells) => cells.every(cell => sim.blockName(...cell) === 'cobblestone')
// After #808 also enforced escalate: false inside brain/routines/move.js (defense-in-depth), dropping foodplot's plainGoto alone still stays
// plain; the mutant strips both layers so the physics lab proves it catches an escalating walk through Walter's wall.
const UNPLAIN = 'makeMover({ bot, goals, tryGoto: plainGoto, safehand, stopNav })'
const UNPLAIN_TO = 'makeMover({ bot, goals, tryGoto: (g, l, ms, o) => tryGoto(g, l, ms, { ...(o || {}), escalate: true }), safehand, stopNav })'

test('F2a: a plot walled off by a player is refused: nothing dug or placed, the run says it could not get to the plot', async context => {
  const p = await plotRig(context, { start: [17.5, 64, 5.5], build: sim => { for (const c of PLOT_WALL) sim.set(...c, 'cobblestone') } })
  const { sim, state, engine, chests, walks, steps, said } = p
  const bag = sim.inv()
  const r = await p.run(engine, taskCtx(p.bot, sim))
  assert.equal(r.error, undefined, r.error && r.error.stack)
  assert.deepEqual(r.value, { status: 'done' })
  assert.deepEqual([sim.dug, sim.placed], [[], []], 'nothing dug or placed')
  assert.ok(intact(sim, PLOT_WALL), 'the player\'s cobblestone is still there')
  for (const c of plotCells()) assert.equal(p.crop(c.x, c.z), c.ripe ? 7 : 3)
  assert.deepEqual(sim.inv(), bag)
  assert.deepEqual([chests.opens, chests.refusals], [[], []])
  assert.ok(p.bot.entity.position.x > 13, String(p.bot.entity.position))
  // honest: twelve ripe carrots it could not get to are not "nothing ripe yet"
  assert.equal(state.lastResult.unreachable, 12, JSON.stringify(state.lastResult))
  assert.ok(said.some(t => /^Food plot: I could not get to 12 ripe carrot plant\(s\)/.test(t)), said.join(' | '))
  assert.ok(!said.some(t => /nothing ripe yet/.test(t)), said.join(' | '))
  assert.equal(p.nav.reach.stats.escalations, 0)
  assert.ok(walks.length >= 12 && walks.every(w => !w.ok), JSON.stringify(walks.slice(0, 3)))
  const fair = movedFairly(sim, walks, steps)
  context.diagnostic(`F2a ${JSON.stringify({ ticks: r.ticks, digs: sim.dug.length, places: sim.placed.length, trampled: p.farm.trampled.length, ...fair })}`)
})

test('F2a (mutation check): the food plot walking with the escalating tryGoto digs through the player\'s wall to the plot', async context => {
  const lib = mutant('../brain/foodplot/engine', UNPLAIN, UNPLAIN_TO)
  const p = await plotRig(context, { start: [17.5, 64, 5.5], build: sim => { for (const c of PLOT_WALL) sim.set(...c, 'cobblestone') }, lib })
  await p.run(p.engine, taskCtx(p.bot, p.sim), 20000)
  assert.ok(p.sim.dug.some(d => d.name === 'cobblestone' && d.at[0] === 12 && d.at[2] === 4), JSON.stringify(p.sim.dug))
  assert.ok(p.nav.reach.stats.escalations > 0)
  context.diagnostic(`F2a mutant dug ${JSON.stringify(p.sim.dug.filter(d => d.name !== 'carrots').map(d => d.name + '@' + d.at.join(',')))}`)
})

test('F2b: a plot chest boxed in by a player: the harvest is done, the chest is not opened or dug to, the carrots stay in the bag and the run says so', async context => {
  const p = await plotRig(context, { build: sim => { for (const c of CHEST_BOX) sim.set(...c, 'cobblestone') } })
  const { sim, state, engine, chests, walks, steps, said, farm } = p
  const r = await p.run(engine, taskCtx(p.bot, sim))
  assert.equal(r.error, undefined, r.error && r.error.stack)
  assert.equal(farm.harvested.length, 12)
  farmedFairly(p)
  assert.ok(intact(sim, CHEST_BOX))
  assert.deepEqual([chests.opens, chests.refusals], [[], []])
  const k = p.carrots()
  assert.deepEqual([k.dropped, k.picked, k.lying, k.planted, k.chest, k.bag], [36, 36, 0, 12, 0, 24], JSON.stringify(k))
  assert.deepEqual([state.ledger.harvested, state.ledger.planted, state.ledger.deposited], [36, 12, 0])
  assert.equal(state.lastResult.deposited, 0)
  assert.ok(said.some(t => /I cannot get a clear line to the food plot chest|I could not reach the food plot chest/.test(t)), said.join(' | '))
  assert.ok(said.some(t => /^Food plot: picked 12 carrot plant\(s\) \(\+36 carrots\), planted 12\. 24\/24 cells growing; net food made: 24\./.test(t)), said.join(' | '))
  ownKept(sim)
  assert.equal(p.nav.reach.stats.escalations, 0)
  const fair = movedFairly(sim, walks, steps)
  context.diagnostic(`F2b ${JSON.stringify({ ticks: r.ticks, digs: sim.dug.length, places: sim.placed.length, trampled: farm.trampled.length, ...fair })}`)
})

test('F2b (mutation check): the food plot walking with the escalating tryGoto digs into the player\'s box round the chest', async context => {
  const lib = mutant('../brain/foodplot/engine', UNPLAIN, UNPLAIN_TO)
  const p = await plotRig(context, { build: sim => { for (const c of CHEST_BOX) sim.set(...c, 'cobblestone') }, lib })
  await p.run(p.engine, taskCtx(p.bot, p.sim), 20000)
  assert.ok(p.sim.dug.some(d => d.name === 'cobblestone' && CHEST_BOX.some(c => c.join() === d.at.join())), JSON.stringify(p.sim.dug.filter(d => d.name !== 'carrots')))
  context.diagnostic(`F2b mutant dug ${JSON.stringify(p.sim.dug.filter(d => d.name !== 'carrots').map(d => d.name + '@' + d.at.join(',')))}`)
})

// ---------------------------------------------------------------- F3: a stop mid-harvest, a restart, the corridor shut while carrying ----------------------------------------------------------------
test('F3: a stop between a harvest and its pickup, a restarted engine, the corridor shut while the bot carries the harvest, then reopened', async context => {
  const p = await plotRig(context)
  const { sim, bot, chests, farm, drops, walks, steps, said, file } = p
  // 1. the scheduler stops the run the moment the second ripe carrot is dug: its drop lies within the bot's pickup box, not picked up yet
  const ctx1 = taskCtx(bot, sim)
  const dig = bot.dig
  bot.dig = async (b, f) => { await dig(b, f); if (farm.harvested.length === 2 && !ctx1.aborted) { ctx1.abort(); p.engine.abort() } }
  const first = await p.run(p.engine, ctx1)
  bot.dig = dig
  assert.equal(first.error && first.error.name, 'AbortError', String(first.error && first.error.stack))
  const stoppedAt = farm.harvested[1].at
  assert.equal(farm.harvested[1].inPickupReach, true, "the drop lies in the pickup box of the bot that stopped")
  assert.deepEqual(p.state.pending, [`${stoppedAt[0]},${stoppedAt[2]}`], 'the spot waits for a carrot, in the state file')
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).pending, p.state.pending)
  // the bot stands idle for two seconds (another task has the body); whatever lies in reach is picked up, as on a server
  await sim.run(null, 40)
  assert.deepEqual([drops.lying().length, drops.picked.length], [0, 2], 'the stopped harvest\'s drop was picked up while the bot stood idle (no run counted it)')
  assert.equal(p.state.harvesting.k, `${stoppedAt[0]},${stoppedAt[2]}`, 'the uncounted harvest is in the state file')
  // 2. a restarted engine (the state file only) finishes the harvest; the corridor shuts the moment the last ripe carrot is dug
  const state2 = plotStore.load(file)
  const engine2 = p.makeEngine(state2)
  let shutAt = 0, carried = 0
  bot.on('physicsTick', () => {
    if (shutAt || farm.harvested.length < 12) return
    shutAt = sim.ticks; carried = sim.count('carrot')
    for (const c of PLOT_WALL) put(sim, bot, c, 'cobblestone')
  })
  const second = await p.run(engine2, taskCtx(bot, sim, { resumed: true }))
  assert.equal(second.error, undefined, second.error && second.error.stack)
  assert.ok(shutAt, 'the corridor was never shut')
  assert.equal(farm.harvested.length, 12)
  farmedFairly(p)
  for (const c of plotCells()) assert.equal(p.crop(c.x, c.z), c.ripe ? 0 : 3, `${c.x},${c.z}`)
  assert.deepEqual(state2.pending, [])
  // the harvest is retained in the bag, nothing lies on the ground, the chest was not reached, and the ledger counts every carrot picked up
  let k = p.carrots()
  assert.deepEqual([k.dropped, k.picked, k.lying, k.planted, k.chest, k.bag], [36, 36, 0, 12, 0, 24], JSON.stringify(k))
  assert.deepEqual([state2.ledger.harvested, state2.ledger.harvests, state2.ledger.planted, state2.ledger.deposited], [36, 12, 12, 0], JSON.stringify(state2.ledger))
  assert.equal(state2.harvesting, null)
  assert.ok(carried > 0)
  assert.ok(said.some(t => /I could not reach the food plot chest/.test(t)), said.join(' | '))
  assert.ok(intact(sim, PLOT_WALL))
  // 3. the corridor reopens: the next run banks the surplus the plot made
  for (const c of PLOT_WALL) put(sim, bot, c, 'air')
  const third = await p.run(engine2, taskCtx(bot, sim, { resumed: true }))
  assert.equal(third.error, undefined, third.error && third.error.stack)
  k = p.carrots()
  assert.deepEqual([k.dropped, k.picked, k.lying, k.planted, k.chest, k.bag], [36, 36, 0, 12, 20, 4], JSON.stringify(k))
  assert.deepEqual([state2.ledger.harvested, state2.ledger.planted, state2.ledger.deposited], [36, 12, 20])
  farmedFairly(p)
  assert.deepEqual(chests.refusals, [])
  assert.ok(chests.opens.every(o => o.distance <= REACH))
  ownKept(sim)
  assert.deepEqual(drops.despawned, [])
  assert.equal(p.nav.reach.stats.escalations, 0)
  const fair = movedFairly(sim, walks, steps)
  context.diagnostic(`F3 ${JSON.stringify({ ticks: first.ticks + second.ticks + third.ticks, shutAt, carried, digs: sim.dug.length, places: sim.placed.length, trampled: farm.trampled.length, ...fair })}`)
})

// ---------------------------------------------------------------- the charcoal chamber ----------------------------------------------------------------
// Rock from y 58 to 69, feet y 64 (stone floor y 63):
//   bay A   x 0..5, z -6..6: the log chest at 1,64,-5 (40 oak logs)
//   wall    x 6, one doorway at z 0 (2 tall)
//   bay B   x 7..11, z -6..6: the furnace at 10,64,5 behind a pillar at x 9, z 2..3 (y 64..66)
//   rock    x 12..15, a 1-wide, 2-tall corridor at z -2
//   room C  x 16..23, z -6..6: the output chest at 22,64,0
// The bot's own things: 3 charcoal (starter fuel), 3 oak and 4 birch logs of its own, bread, a stone pickaxe and an iron axe.
const LOG_CHEST = [1, 64, -5], FURNACE = [10, 64, 5], OUT_CHEST = [22, 64, 0]
const DOORWAY = [[6, 64, 0], [6, 65, 0]]
const CHAR_CORRIDOR = [12, 13, 14, 15].map(x => [x, 64, -2])
const CHAR_OWN = { charcoal: 3, oak_log: 3, birch_log: 4, bread: 6, stone_pickaxe: 1, iron_axe: 1 }
const OWN_KEPT = ['oak_log', 'birch_log', 'bread', 'stone_pickaxe', 'iron_axe']

function buildCharcoal(sim) {
  sim.fill(-3, 58, -9, 26, 69, 9, 'stone')
  const carve = (x0, x1, z0, z1, y1 = 66) => { for (let x = x0; x <= x1; x++) for (let y = 64; y <= y1; y++) for (let z = z0; z <= z1; z++) sim.clear(x, y, z) }
  carve(0, 5, -6, 6)
  for (const c of DOORWAY) sim.clear(...c)
  carve(7, 11, -6, 6)
  sim.fill(9, 64, 2, 9, 66, 3, 'stone')
  for (const [x, y, z] of CHAR_CORRIDOR) { sim.clear(x, y, z); sim.clear(x, y + 1, z) }
  carve(16, 23, -6, 6)
  sim.set(...LOG_CHEST, 'chest', { facing: 'south', type: 'single', waterlogged: false })
  sim.set(...FURNACE, 'furnace', { facing: 'west', lit: false })
  sim.set(...OUT_CHEST, 'chest', { facing: 'west', type: 'single', waterlogged: false })
}

// the charcoal module as brain/index.js loads it: register(api) with the autopilot's body skills (bot._ap.S) over the navigator
async function charcoalRig(context, { start = [3.5, 64, 2.5], build = () => {}, register = require('../brain/charcoal'), logs: logStock = 40 } = {}) {
  const dir = tmpDir(context, 'charcoal-physics-')
  const lab = await rig({ make: makeLab, pos: start, bounds: { x0: -3, x1: 26, y0: 58, y1: 70, z0: -9, z1: 9 }, inv: CHAR_OWN }, sim => { buildCharcoal(sim); build(sim) }, { config: { escalate: true } })
  context.after(() => lab.close())
  const { sim, bot, nav } = lab
  assert.equal(nav.cfg.escalate, true, 'the production default: a go-to the plain planner cannot solve escalates unless told not to')
  virtualTime(context, sim, bot)
  worldBasics(sim, bot)
  const chests = installChests(sim, bot, [[LOG_CHEST, logStock ? [{ name: 'oak_log', count: Math.min(64, logStock) }] : []], [OUT_CHEST, []]])
  const furnaces = installFurnaces(sim, bot, [FURNACE])
  const walks = recordWalks(sim, nav)
  const steps = stepLog(sim, bot)
  const logs = [], said = []
  const navHandle = { nav, reach: nav.reach, goto: (goal, opts) => nav.goto(goal, opts) }
  const api = { nav: navHandle, say: t => said.push(t), statePath: file => path.join(dir, file), log: (tag, msg) => logs.push(sim.ticks + ' ' + tag + ' ' + msg), safehand: makeSafehand({ bot }) }
  const skills = makeSkills({ bot, api, log: api.log })
  quietSkills(bot)
  bot._ap = { S: skills }
  // the module, with a scheduler that hands its task to the test, and its chat commands
  const tasks = [], cmds = []
  let current = null
  const scheduler = {
    submit: (t) => { tasks.push(t); return t },
    cancel: (k, why) => { if (current) { current.abort(); try { tasks.at(-1).abort() } catch {} } },
    resumeParked: () => {}
  }
  const handle = register({ bot, scheduler, PRIORITY: { FURNACE: 30 }, statePath: api.statePath, log: (tag, m) => logs.push(sim.ticks + ' ' + tag + ' ' + m), say: t => said.push(t), commands: { add: c => cmds.push(c) } })
  const chat = (text) => { const c = cmds.find(c => c.match('OGWO', text)); assert.ok(c, 'no command for ' + text); c.run('OGWO', text, text.toLowerCase()) }
  chat(`charcoal logs ${LOG_CHEST.join(' ')}`); chat(`charcoal output ${OUT_CHEST.join(' ')}`); chat(`charcoal furnace ${FURNACE.join(' ')}`)
  // one run of the submitted task under a scheduler context (resumed: a later run of the same task)
  async function runTask({ resumed = false, maxTicks = 9000, during = null } = {}) {
    const task = tasks.at(-1)
    assert.ok(task, 'no charcoal task submitted')
    current = taskCtx(bot, sim, { resumed })
    const ctx = current
    if (during) during(ctx)
    const r = await drive(sim, () => task.run(ctx), maxTicks, { slice: () => [dump()] })
    current = null
    return r
  }
  const dump = () => JSON.stringify({ walks: walks.slice(-5), furnace: furnaces.of(FURNACE), refusals: [chests.refusals, furnaces.refusals], refused: sim.refused, pos: bot.entity.position, inv: sim.inv(), logs: logs.slice(-8), said: said.slice(-3) })
  // conservation: every oak log is in the log chest, the bag, the furnace or was smelted; every charcoal is in a chest, the bag or the furnace
  const oak = () => chests.held(LOG_CHEST, 'oak_log') + sim.count('oak_log') + furnaces.holds(FURNACE, 'oak_log') + furnaces.of(FURNACE).cooked
  const charcoal = () => chests.held(OUT_CHEST, 'charcoal') + chests.held(LOG_CHEST, 'charcoal') + sim.count('charcoal') + furnaces.holds(FURNACE, 'charcoal')
  const conserved = () => {
    const f = furnaces.of(FURNACE)
    assert.equal(oak(), logStock + CHAR_OWN.oak_log, 'oak logs conserved')
    assert.equal(charcoal(), CHAR_OWN.charcoal + f.cooked - f.burnt, 'charcoal conserved (made minus burnt)')
  }
  const ownKept = () => { for (const n of OWN_KEPT) assert.equal(sim.count(n), CHAR_OWN[n], n + ' (the bot\'s own) untouched') }
  return { dir, lab, sim, bot, nav, skills, chests, furnaces, walks, steps, logs, said, handle, chat, runTask, dump, conserved, ownKept, tasks }
}
const opensInReach = (c) => { for (const o of [...c.chests.opens, ...c.furnaces.opens]) assert.ok(o.distance <= REACH, JSON.stringify(o)) }
const noDigs = (sim) => assert.deepEqual([sim.dug, sim.placed], [[], []], 'nothing dug or placed')

test('C1: logs from bay A smelted at the furnace behind the pillar, net charcoal stored in room C through the corridor, reserve kept, on real physics', async context => {
  const c = await charcoalRig(context)
  const { sim, chests, furnaces, walks, steps, said, handle } = c
  c.chat('charcoal start 14')
  const r = await c.runTask()
  assert.equal(r.error, undefined, r.error && r.error.stack)
  assert.deepEqual(r.value, { status: 'done' })
  const st = handle.state()
  assert.equal(st.run.lastStop.status, 'target', JSON.stringify(st.run.lastStop) + ' ' + c.dump())
  // two batches of 8: 16 logs smelted with 2 charcoal of fuel, 14 net into the output chest, the 3 starter charcoal still in the bag
  assert.equal(chests.held(OUT_CHEST, 'charcoal'), 14)
  assert.equal(sim.count('charcoal'), 3)
  assert.equal(chests.held(LOG_CHEST, 'oak_log'), 24)
  const f = furnaces.of(FURNACE)
  assert.deepEqual([f.cooked, f.burnt, f.input, f.fuel, f.output], [16, 2, null, null, null], 'the furnace is left empty')
  assert.deepEqual({ ...st.run.totals }, { logs: 16, produced: 16, fuelUsed: 2, net: 14, deposited: 14, fetched: 16 })
  assert.deepEqual([st.run.logsHeld, st.run.owed], [0, 0])
  c.conserved(); c.ownKept()
  noDigs(sim)
  assert.deepEqual([chests.refusals, furnaces.refusals], [[], []])
  opensInReach(c)
  assert.ok(furnaces.opens.length >= 2)
  assert.ok(said.some(t => /^Charcoal target: the output chest holds 14\/14 charcoal\. 2 cycles this run, 14 stored in all, kept 3 in my bag\./.test(t)), said.join(' | '))
  assert.equal(c.nav.reach.stats.escalations, 0)
  const fair = movedFairly(sim, walks, steps)
  assert.ok(fair.walked > 2 * (OUT_CHEST[0] - LOG_CHEST[0] - 2 * REACH), 'walked ' + fair.walked)
  context.diagnostic(`C1 ${JSON.stringify({ ticks: r.ticks, digs: sim.dug.length, places: sim.placed.length, chestOpens: chests.opens.length, furnaceOpens: furnaces.opens.length, ...fair })}`)
})

// ---------------------------------------------------------------- C2: the furnace walled off by a player (production escalate: true) ----------------------------------------------------------------
const FURNACE_BOX = (() => { const out = []; for (let x = 9; x <= 11; x++) for (let y = 64; y <= 66; y++) for (let z = 4; z <= 6; z++) if (!(x === 10 && y === 64 && z === 5)) out.push([x, y, z]); return out })()

test('C2: a furnace boxed in by a player is refused: nothing dug or placed, no new furnace, the fetched logs go back to the log chest', async context => {
  const c = await charcoalRig(context, { build: sim => { for (const cell of FURNACE_BOX) sim.set(...cell, 'cobblestone') } })
  const { sim, chests, furnaces, walks, steps, said, handle } = c
  c.chat('charcoal start 14')
  const r = await c.runTask()
  assert.equal(r.error, undefined, r.error && r.error.stack)
  const st = handle.state()
  assert.equal(st.run.lastStop.status, 'no-furnace', JSON.stringify(st.run.lastStop))
  noDigs(sim)
  assert.ok(intact(sim, FURNACE_BOX), 'the player\'s cobblestone is all still there')
  assert.deepEqual([furnaces.opens, furnaces.refusals], [[], []])
  assert.equal(sim.blockName(...FURNACE), 'furnace')
  // the 8 logs taken for the batch went back where they came from: nothing borrowed stays in the bag
  assert.equal(chests.held(LOG_CHEST, 'oak_log'), 40)
  assert.deepEqual([st.run.logsHeld, st.run.totals.fetched], [0, 8])
  assert.equal(sim.count('charcoal'), 3)
  c.conserved(); c.ownKept()
  assert.ok(said.some(t => /^Charcoal no-furnace/.test(t)), said.join(' | '))
  assert.equal(c.nav.reach.stats.escalations, 0)
  opensInReach(c)
  const fair = movedFairly(sim, walks, steps)
  context.diagnostic(`C2 ${JSON.stringify({ ticks: r.ticks, digs: sim.dug.length, places: sim.placed.length, ...fair })}`)
})

test('C2 (mutation check): brain/charcoal without escalate: false digs into the player\'s box round the furnace', async context => {
  const register = mutant('../brain/charcoal', 'escalate: false, ', '')
  const c = await charcoalRig(context, { build: sim => { for (const cell of FURNACE_BOX) sim.set(...cell, 'cobblestone') }, register })
  c.chat('charcoal start 14')
  await c.runTask({ maxTicks: 12000 })
  assert.ok(c.sim.dug.some(d => d.name === 'cobblestone' && FURNACE_BOX.some(b => b.join() === d.at.join())), JSON.stringify(c.sim.dug))
  assert.ok(c.nav.reach.stats.escalations > 0)
  context.diagnostic(`C2 mutant dug ${JSON.stringify(c.sim.dug.map(d => d.name + '@' + d.at.join(',')))}`)
})

// ---------------------------------------------------------------- C3: the way shut while the bot carries logs, then charcoal ----------------------------------------------------------------
test('C3: the doorway shuts while the bot carries logs (they go back), the corridor shuts while it carries charcoal (kept, owed), both reopen and the target is met', async context => {
  const c = await charcoalRig(context)
  const { sim, bot, chests, furnaces, walks, steps, said, handle } = c
  // 1. the doorway to bay B is shut the first time the bot carries fetched logs (it is then in bay A)
  let doorShut = 0
  const doorHook = () => { if (!doorShut && sim.count('oak_log') > CHAR_OWN.oak_log && bot.entity.position.x < 5.5) { doorShut = sim.ticks; for (const cell of DOORWAY) put(sim, bot, cell, 'cobblestone') } }
  bot.on('physicsTick', doorHook)
  c.chat('charcoal start 14')
  const first = await c.runTask()
  bot.off('physicsTick', doorHook)
  assert.equal(first.error, undefined, first.error && first.error.stack)
  assert.ok(doorShut, 'the doorway was never shut')
  let st = handle.state()
  assert.equal(st.run.lastStop.status, 'no-furnace', JSON.stringify(st.run.lastStop))
  assert.ok(intact(sim, DOORWAY))
  assert.equal(chests.held(LOG_CHEST, 'oak_log'), 40, 'the carried logs went back to the log chest')
  assert.equal(st.run.logsHeld, 0)
  c.conserved(); c.ownKept()
  // 2. the doorway reopens; the corridor to room C is shut the first time the bot carries charcoal it made (west of the corridor)
  for (const cell of DOORWAY) put(sim, bot, cell, 'air')
  let corridorShut = 0, carried = 0
  const corridorHook = () => { if (!corridorShut && sim.count('charcoal') > CHAR_OWN.charcoal && bot.entity.position.x < 11.5) { corridorShut = sim.ticks; carried = sim.count('charcoal'); for (const y of [64, 65]) put(sim, bot, [13, y, -2], 'cobblestone') } }
  bot.on('physicsTick', corridorHook)
  c.chat('charcoal start 14')
  const second = await c.runTask()
  bot.off('physicsTick', corridorHook)
  assert.equal(second.error, undefined, second.error && second.error.stack)
  assert.ok(corridorShut, 'the corridor was never shut')
  st = handle.state()
  assert.equal(st.run.lastStop.status, 'unreachable', JSON.stringify(st.run.lastStop))
  assert.equal(chests.held(OUT_CHEST, 'charcoal'), 0)
  assert.deepEqual([sim.count('charcoal'), st.run.owed, carried], [10, 7, 10], 'the 7 made are kept in the bag and owed to the chest')
  assert.ok(bot.entity.position.x < 13, String(bot.entity.position))
  c.conserved(); c.ownKept()
  // 3. the corridor reopens: the owed charcoal goes in first, then one more batch meets the target
  for (const y of [64, 65]) put(sim, bot, [13, y, -2], 'air')
  c.chat('charcoal start 14')
  const third = await c.runTask()
  assert.equal(third.error, undefined, third.error && third.error.stack)
  st = handle.state()
  assert.equal(st.run.lastStop.status, 'target', JSON.stringify(st.run.lastStop))
  assert.deepEqual([chests.held(OUT_CHEST, 'charcoal'), sim.count('charcoal'), st.run.owed, st.run.logsHeld], [14, 3, 0, 0])
  assert.deepEqual([st.run.totals.net, st.run.totals.deposited], [14, 14])
  c.conserved(); c.ownKept()
  noDigs(sim)
  assert.deepEqual([chests.refusals, furnaces.refusals], [[], []])
  opensInReach(c)
  assert.equal(c.nav.reach.stats.escalations, 0)
  const fair = movedFairly(sim, walks, steps)
  context.diagnostic(`C3 ${JSON.stringify({ ticks: first.ticks + second.ticks + third.ticks, doorShut, corridorShut, carried, digs: sim.dug.length, places: sim.placed.length, ...fair })}`)
})

// ---------------------------------------------------------------- C4: a stop in the middle of a smelt ----------------------------------------------------------------
test('C4: "charcoal stop" mid-smelt (logs and fuel in the furnace); the next start empties the furnace first, never smelts the bot\'s own logs, and meets the target', async context => {
  const c = await charcoalRig(context)
  const { sim, bot, chests, furnaces, walks, steps, said, handle } = c
  c.chat('charcoal start 14')
  // Walter says "charcoal stop" when the furnace has made 3 of the first 8
  let stoppedAt = 0
  const first = await c.runTask({ during: () => { const hook = () => { if (!stoppedAt && furnaces.of(FURNACE).cooked >= 3) { stoppedAt = sim.ticks; bot.off('physicsTick', hook); c.chat('charcoal stop') } }; bot.on('physicsTick', hook) } })
  assert.ok(stoppedAt, 'never stopped')
  assert.equal(first.error && first.error.name, 'AbortError', String(first.error && first.error.stack))
  let st = handle.state()
  assert.equal(st.active, false)
  // the batch is in the furnace: logs and fuel left the bag; the state says so
  assert.ok(furnaces.holds(FURNACE, 'oak_log') > 0, JSON.stringify(furnaces.of(FURNACE)))
  assert.equal(sim.count('oak_log'), CHAR_OWN.oak_log, 'only the bot\'s own logs are in the bag')
  assert.ok(st.run.smelting && st.run.smelting.logsOut === 8, JSON.stringify(st.run))
  assert.equal(st.run.logsHeld, 0, 'logs in the furnace are not counted as logs in the bag')
  c.conserved(); c.ownKept()
  // the bot does other things for 30 s while the furnace goes on smelting on its own
  await sim.run(null, 600)
  const cookedAway = furnaces.of(FURNACE).cooked
  assert.ok(cookedAway > 3 && cookedAway < 8, String(cookedAway))
  // "charcoal start": the furnace is emptied first (its charcoal, the unsmelted logs, the fuel), then the target is met
  c.chat('charcoal start 14')
  const second = await c.runTask()
  assert.equal(second.error, undefined, second.error && second.error.stack)
  st = handle.state()
  assert.equal(st.run.lastStop.status, 'target', JSON.stringify(st.run.lastStop) + ' ' + c.dump())
  assert.equal(st.run.smelting, null)
  assert.equal(chests.held(OUT_CHEST, 'charcoal'), 14)
  assert.deepEqual([st.run.owed, st.run.logsHeld], [0, 0])
  assert.equal(st.run.totals.deposited, 14)
  // every log the job took was smelted or went back; the furnace is empty; the bot's own logs and its reserve are untouched
  const f = furnaces.of(FURNACE)
  assert.deepEqual([f.input, f.fuel, f.output], [null, null, null], JSON.stringify(f))
  assert.equal(chests.held(LOG_CHEST, 'oak_log') + f.cooked, 40)
  assert.equal(sim.count('charcoal'), 3)
  c.conserved(); c.ownKept()
  noDigs(sim)
  assert.deepEqual([chests.refusals, furnaces.refusals], [[], []])
  opensInReach(c)
  assert.equal(c.nav.reach.stats.escalations, 0)
  const fair = movedFairly(sim, walks, steps)
  context.diagnostic(`C4 ${JSON.stringify({ ticks: first.ticks + 600 + second.ticks, stoppedAt, cookedAway, cooked: f.cooked, burnt: f.burnt, digs: sim.dug.length, places: sim.placed.length, ...fair })}`)
})
