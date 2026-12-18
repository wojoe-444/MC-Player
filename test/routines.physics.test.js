'use strict'
// brain/routines (the farm: crops, replanting, sugar cane, bamboo, the work-site chest, the house chest; and the sleep routine) on REAL
// mineflayer-pathfinder + prismarine-physics (tools/ladderlab/world over test/nav.helpers): offline, virtual time, no server. The navigator
// runs with the PRODUCTION default escalate: true, and tryGoto is join.js's (every option reaches nav.goto), so a walk that leaves out
// `escalate: false` really digs and pillars (brain/nav/reach.js). Each fix in brain/routines has a mutation check (see the PR).
//   R1  a 3x4 plot (wheat, carrots, potatoes; 8 ripe, 4 unripe) behind a cobblestone wall with a doorway to the house chest: harvest the ripe
//       ones, pick up every drop, replant every spot, trample nothing, keep 64 food / 16 seeds and the bot's own things, store the rest
//   R1b one far ripe wheat whose drop lands out of the pickup box: the bot walks onto the farmland cell it lies in (no failed walk)
//   R2  a stop right after a dig, before the replant: the spot is in the state file; the next run (nothing ripe left) picks the drop up, or
//       fetches the seed from the house chest when the drop is gone, and replants exactly that spot
//   R3  walled off by a player: the house chest (R3a), the nearest bed (R3b: the bot sleeps in the second one), a ripe crop in a glass box (R3c):
//       not one wall block dug, nothing harvested through glass
//   R4  sugar cane (2 tall: left; 3 and 4 tall: cut at the 2nd block) and a bamboo patch (3 tall: left; 4 and 5: cut with the axe at the 2nd
//       block; a missing stalk replanted); R4b: the bamboo drops lying round the bottom stalks picked up from the free cell beside them
//   R5  a nearly full bag: a work-site chest placed by the field (reach, sight, not on the player), the crops stashed in it, the harvest
//       finished, everything hauled to the house chest, the work-site chest picked up again (with the axe); a restart with a recorded work-site
//       chest (R5b); a field planted up to the house doorway: the work-site chest never goes in the doorway (R5c)
//   R6  sleep: night and due -> bed -> asleep -> the ping after 20 s -> up again after 90 s; and a stop while asleep wakes the bot
// Model rules (the world is the lab's, the rest is this file's):
//   - reach 4.5 from the eye (y + 1.62) to the target and a clear ray to it for every dig, placement, chest open and bed; refused otherwise.
//   - chests: open/deposit/withdraw move real stacks between the chest and the bag (stack sizes from minecraft-data); a window stops working
//     out of reach. The bag has 36 slots; a stack of n items takes ceil(n / stackSize) slots.
//   - crops: a ripe wheat drops 1 wheat + 2 seeds, a ripe carrot 3 carrots, a ripe potato 3 potatoes; an unripe crop drops its seed (1). Each
//     drop is an item ENTITY at the cell centre +- 0.3, lying on the farmland, with vanilla's 10-tick pickup delay, picked up when the player's
//     box grown by 1 x 0.5 x 1 touches it. Seeds go on the top face of farmland only.
//   - sugar cane breaks at once and every cane block above the broken one comes down too (one item each, lying at the base's foot); bamboo the
//     same, 1 tick with an axe or a sword, 30 ticks by hand. A bamboo item plants a sapling on dirt-like ground.
//   - trampling (vanilla FarmBlock.fallOn): EVERY landing on farmland after a fall of more than 0.5 blocks turns it to dirt (the worst case).
//   - beds: bot.sleep needs night (12542..23460), the eye within 4.5 of the bed and a clear ray, and the bed within 3 / 2 / 3 blocks (vanilla
//     ServerPlayer.isReachableBedBlock); the bot is not moved onto the bed.
//   - light is not simulated (every block reports light 15).
// NOT modelled (unproven on a live server): item motion (drops lie still), crop growth, item merging on the ground, the server's window
// protocol and lag, double chests, other players, mobs, the night actually skipping.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const Module = require('node:module')
const { rig, Vec3, mcData, goals } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSafehand = require('../brain/safehand')
const losLib = require('../brain/los')
const stateStore = require('../brain/routines/state')
const baseConfig = require('../brain/routines/config.json')

const REACH = 4.5
const key = (p) => `${p.x},${p.y},${p.z}`
const nextTickOf = (bot) => new Promise(resolve => bot.once('physicsTick', resolve))

// a copy of a production module with pieces of text changed (the mutation checks): pairs [[from, to], ...]; `deps` swaps required modules too
function mutant(rel, pairs, deps = {}) {
  const file = require.resolve(rel)
  let source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  for (const [from, to] of pairs) {
    assert.ok(source.includes(from), `the mutation target is still in ${rel}: ${from}`)
    source = source.split(from).join(to)
  }
  const copy = new Module(file, module)
  copy.filename = file
  copy.paths = Module._nodeModulePaths(path.dirname(file))
  const realRequire = copy.require.bind(copy)
  copy.require = (id) => (Object.prototype.hasOwnProperty.call(deps, id) ? deps[id] : realRequire(id))
  copy._compile(source, file)
  return copy.exports
}
// the farm and sleep routines over a mutant of one of their helpers (./move, ./los, ./worksite), or a mutant of farm.js / sleep.js itself
function libsWith({ move = [], farm = [], sleep = [], worksite = [] } = {}) {
  const deps = {}
  if (move.length) deps['./move'] = mutant('../brain/routines/move', move)
  if (worksite.length) deps['./worksite'] = mutant('../brain/routines/worksite', worksite)
  return { farm: mutant('../brain/routines/farm', farm, deps), sleep: mutant('../brain/routines/sleep', sleep, deps) }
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
    steps.push({ tick: sim.ticks, distance: Math.hypot(here.x - last.x, here.z - last.z), dy: here.y - last.y, recentred: idle && (snapped(here.x, last.x) || snapped(here.z, last.z)) })
    last = here.clone()
  })
  return steps
}
const walked = steps => steps.reduce((sum, step) => sum + step.distance, 0)
function recordWalks(sim, nav, walks = []) {
  const goto = nav.goto.bind(nav)
  nav.goto = async (goal, opts = {}) => {
    const startTick = sim.ticks, res = await goto(goal, opts)
    walks.push({ label: opts.label, ok: res.ok, err: res.err, escalate: opts.escalate, ticks: sim.ticks - startTick, at: nav.bot.entity.position.floored().toArray() })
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
async function drive(sim, fn, maxTicks, dump = () => '') {
  let done = false, value, error
  const startTick = sim.ticks
  Promise.resolve().then(fn).then(result => { value = result }, err => { error = err }).finally(() => { done = true })
  await sim.run(() => done, maxTicks)
  assert.ok(done, 'the job did not finish within ' + maxTicks + ' ticks: ' + dump())
  return { value, error, ticks: sim.ticks - startTick }
}
function put(sim, bot, cell, name, props) {
  const at = new Vec3(...cell), old = bot.blockAt(at)
  if (name === 'air') sim.clear(...cell); else sim.set(...cell, name, props)
  bot.emit('blockUpdate', old, bot.blockAt(at))
}

// ---------------------------------------------------------------- the world model ----------------------------------------------------------------

const stackSize = (name) => (mcData.itemsByName[name] ? mcData.itemsByName[name].stackSize : 64)
function worldBasics(sim, bot) {
  const blockAt = bot.blockAt
  bot.blockAt = (p, extra) => { const b = blockAt(p, extra); if (b) { b.light = 15; b.skyLight = 0 } return b }
  const labFind = bot.findBlocks
  // mineflayer's findBlocks semantics (distance from the FLOORED point to the block's corner, options.point honoured)
  bot.findBlocks = (options) => {
    const point = (options.point || bot.entity.position).floored(), max = options.maxDistance || 16
    const saved = bot.entity.position
    bot.entity.position = point.offset(0.5, 0, 0.5)
    let found
    try { found = labFind({ ...options, maxDistance: max + 3, count: 100000 }) } finally { bot.entity.position = saved }
    return found.filter(p => p.distanceTo(point) <= max).sort((a, b) => a.distanceTo(point) - b.distanceTo(point)).slice(0, options.count || 1)
  }
  bot.findBlock = (options) => { const p = bot.findBlocks({ ...options, count: 1 })[0]; return p ? bot.blockAt(p) : null }
  // 36 slots; a stack of n items takes ceil(n / stackSize) of them
  bot.inventory.emptySlotCount = () => 36 - bot.inventory.items().reduce((s, i) => s + Math.ceil(i.count / stackSize(i.name)), 0)
  bot.clickWindow = async () => {}
  bot.closeWindow = () => {}
  bot.currentWindow = null
}
const eyeOf = (bot) => bot.entity.position.offset(0, 1.62, 0)
function clearRay(bot, to, cell) {
  const from = eyeOf(bot), d = to.minus(from), len = d.norm()
  if (len < 1e-6) return true
  const hit = bot.world.raycast(from, d.scaled(1 / len), len + 0.01)
  return !hit || key(hit.position) === key(cell)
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
  const remove = (e, list) => { delete bot.entities[e.id]; if (list) list.push({ id: e.id, item: e.item, count: e.count, tick: sim.ticks }); bot.emit('entityGone', e) }
  bot.on('physicsTick', () => {
    const p = bot.entity.position
    for (const e of Object.values(bot.entities)) {
      if (!e || e.name !== 'item') continue
      if (sim.ticks - e.born >= 6000) { remove(e, despawned); continue }
      if (sim.ticks - e.born < 10) continue
      if (bot.inventory.emptySlotCount() < 1 && !bot.inventory.items().some(i => i.name === e.item && i.count % stackSize(i.name))) continue
      const q = e.position
      const touches = q.x + 0.125 >= p.x - 1.3 && q.x - 0.125 <= p.x + 1.3 && q.z + 0.125 >= p.z - 1.3 && q.z - 0.125 <= p.z + 1.3 && q.y + 0.25 >= p.y - 0.5 && q.y <= p.y + 2.3
      if (!touches) continue
      sim.give(e.item, e.count)
      remove(e, picked)
    }
  })
  const lying = () => Object.values(bot.entities).filter(e => e && e.name === 'item')
  const sum = (list, item) => list.filter(d => !item || d.item === item).reduce((s, d) => s + d.count, 0)
  const take = (e) => remove(e, null)          // someone else picks it up (another player)
  return { spawn, spawned, picked, despawned, lying, sum, take }
}

// chests: real slots, opened in reach and in view only
function installChests(sim, bot) {
  const chests = new Map()
  const opens = [], refusals = []
  const add = (pos, size = 27, stacks = []) => {
    const slots = Array(size).fill(null)
    stacks.forEach((stack, index) => { slots[index] = { ...stack } })
    chests.set(pos.join(','), slots)
    return slots
  }
  const bagItem = (name) => bot.inventory.items().find(item => item.name === name)
  bot.openContainer = async (block) => {
    const at = key(block.position), slots = chests.get(at)
    if (!slots) throw new Error('no container at ' + at)
    const distance = eyeOf(bot).distanceTo(block.position.offset(0.5, 0.5, 0.5))
    if (distance > REACH || !losLib.canSee(bot, block)) {
      refusals.push({ chest: at, distance: +distance.toFixed(2), tick: sim.ticks })
      sim.refused.push({ tick: sim.ticks, why: 'chest-open-out-of-reach-or-sight', at })
      for (let i = 0; i < 100; i++) await nextTickOf(bot)          // mineflayer's openBlock waits for a window that never comes
      throw new Error('Event windowOpen did not fire within timeout of 5000ms')
    }
    await nextTickOf(bot)
    opens.push({ chest: at, distance: +distance.toFixed(2), tick: sim.ticks })
    const stillInReach = () => eyeOf(bot).distanceTo(block.position.offset(0.5, 0.5, 0.5)) <= REACH && chests.get(at) === slots
    return {
      inventoryStart: slots.length,
      containerItems: () => slots.filter(Boolean).map(stack => ({ ...stack, type: mcData.itemsByName[stack.name].id })),
      async withdraw(type, metadata, count) {
        await nextTickOf(bot)
        if (!stillInReach()) throw new Error('window closed: out of reach')
        const name = mcData.items[type].name
        let room = 0
        const carried = bagItem(name)
        room += bot.inventory.emptySlotCount() * stackSize(name) + (carried ? (stackSize(name) - carried.count % stackSize(name)) % stackSize(name) : 0)
        let left = Math.min(count, room)
        const wanted = left
        for (let index = 0; index < slots.length && left > 0; index++) {
          const stack = slots[index]
          if (!stack || stack.name !== name) continue
          const moved = Math.min(left, stack.count)
          stack.count -= moved; left -= moved
          if (!stack.count) slots[index] = null
        }
        if (left === wanted) throw new Error('nothing to withdraw')
        sim.give(name, wanted - left)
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
        if (left === wanted) throw new Error('destination full')
        carried.count -= wanted - left
        if (left > 0) throw new Error('destination full')
      },
      close() {}
    }
  }
  const held = (position, name) => (chests.get(position.join(',')) || []).filter(stack => stack && (!name || stack.name === name)).reduce((sum, stack) => sum + stack.count, 0)
  const contents = (position) => { const o = {}; for (const s of chests.get(position.join(',')) || []) if (s) o[s.name] = (o[s.name] || 0) + s.count; return o }
  return { chests, add, opens, refusals, held, contents }
}

const CROP_RE = /^(wheat|carrots|potatoes|beetroots)$/
const RIPE = { wheat: 7, carrots: 7, potatoes: 7, beetroots: 3 }
const DROPS = { wheat: [['wheat', 1], ['wheat_seeds', 2]], carrots: [['carrot', 3]], potatoes: [['potato', 3]], beetroots: [['beetroot', 1], ['beetroot_seeds', 2]] }
const UNRIPE_DROP = { wheat: 'wheat_seeds', carrots: 'carrot', potatoes: 'potato', beetroots: 'beetroot_seeds' }
const SEED_CROP = { wheat_seeds: 'wheat', carrot: 'carrots', potato: 'potatoes', beetroot_seeds: 'beetroots' }
const SCATTER = [[0.3, -0.3], [-0.3, 0.3], [0.3, 0.3], [-0.3, -0.3], [0, 0.3], [0.3, 0]]
const BAMBOO_FLOOR = /^(dirt|grass_block|podzol|moss_block|coarse_dirt|rooted_dirt|mud|sand|red_sand|gravel)$/

// harvesting, planting, cane, bamboo, the work-site chest; trampling on every landing after a fall of more than half a block
function installFarm(sim, bot, drops, chests) {
  const farm = { harvested: [], planted: [], cut: [], trampled: [], landings: [], chestsPlaced: [], chestsBroken: [] }
  const labDig = bot.dig, labPlace = bot.placeBlock
  const refuse = (why, extra = {}) => { sim.refused.push({ tick: sim.ticks, why, ...extra }); throw new Error('refused: ' + why) }
  let scatter = 0
  const dropAt = (item, count, x, y, z) => { const [ox, oz] = SCATTER[scatter++ % SCATTER.length]; drops.spawn(item, count, new Vec3(x + 0.5 + ox, y, z + 0.5 + oz)) }
  const popCrop = (x, y, z) => {
    const b = bot.blockAt(new Vec3(x, y, z))
    if (!b || !CROP_RE.test(b.name)) return null
    const age = Number(b.getProperties().age)
    put(sim, bot, [x, y, z], 'air')
    const floorTop = y - 0.0625            // farmland is 15/16 high
    if (age >= RIPE[b.name]) for (const [item, n] of DROPS[b.name]) dropAt(item, n, x, floorTop, z)
    else dropAt(UNRIPE_DROP[b.name], 1, x, floorTop, z)
    return { name: b.name, age }
  }
  const inReachAndSight = (b, what) => {
    const centre = b.position.offset(0.5, 0.5, 0.5)
    if (eyeOf(bot).distanceTo(centre) > REACH) refuse(what + '-out-of-reach', { at: b.position.toString(), d: +eyeOf(bot).distanceTo(centre).toFixed(2) })
    if (!clearRay(bot, centre, b.position)) refuse(what + '-no-line-of-sight', { at: b.position.toString() })
    return centre
  }
  const stalkDig = async (b, name) => {
    const centre = inReachAndSight(b, 'dig')
    await bot.lookAt(centre)
    const held = bot.heldItem && bot.heldItem.name
    const ticks = name === 'sugar_cane' ? 1 : (/_(axe|sword)$/.test(held || '') ? 1 : 30)
    for (let i = 0; i < ticks; i++) await nextTickOf(bot)
    const { x, y, z } = b.position
    let base = y; while (bot.blockAt(new Vec3(x, base - 1, z)).name === name) base--
    let top = y; while (bot.blockAt(new Vec3(x, top + 1, z)).name === name) top++
    for (let yy = top; yy >= y; yy--) { put(sim, bot, [x, yy, z], 'air'); dropAt(name, 1, x, base, z) }
    sim.dug.push({ tick: sim.ticks, name, at: [x, y, z], blocks: top - y + 1, held })
    farm.cut.push({ name, at: [x, y, z], base, blocks: top - y + 1, held, tick: sim.ticks })
  }
  bot.dig = async (b, forceLook) => {
    if (!b) refuse('dig-nothing')
    if (CROP_RE.test(b.name)) {
      const centre = inReachAndSight(b, 'dig')
      await bot.lookAt(centre)
      await nextTickOf(bot)                                      // crops break at once
      const { x, y, z } = b.position
      const c = popCrop(x, y, z)
      sim.dug.push({ tick: sim.ticks, name: b.name, at: [x, y, z], age: c.age })
      farm.harvested.push({ at: [x, y, z], name: c.name, age: c.age, tick: sim.ticks })
      return
    }
    if (b.name === 'sugar_cane' || b.name === 'bamboo') return stalkDig(b, b.name)
    if (chests.chests.has(key(b.position))) {
      const centre = inReachAndSight(b, 'dig')
      await bot.lookAt(centre)
      const axe = /_axe$/.test((bot.heldItem && bot.heldItem.name) || '')
      for (let i = 0; i < (axe ? 10 : 50); i++) await nextTickOf(bot)
      const { x, y, z } = b.position
      const slots = chests.chests.get(key(b.position))
      chests.chests.delete(key(b.position))
      put(sim, bot, [x, y, z], 'air')
      for (const s of slots) if (s) dropAt(s.name, s.count, x, y, z)
      dropAt('chest', 1, x, y, z)
      sim.dug.push({ tick: sim.ticks, name: b.name, at: [x, y, z], stacks: slots.filter(Boolean).length, held: bot.heldItem && bot.heldItem.name })
      farm.chestsBroken.push({ at: [x, y, z], stacks: slots.filter(Boolean).length, held: bot.heldItem && bot.heldItem.name, tick: sim.ticks })
      return
    }
    return labDig(b, forceLook)
  }
  bot.placeBlock = async (ref, face) => {
    const held = bot.heldItem
    if (!held || held.count <= 0) refuse('nothing-in-hand')
    const target = ref.position.plus(face), there = bot.blockAt(target)
    const top = ref.position.offset(0.5 + face.x * 0.499, 0.5 + face.y * (ref.name === 'farmland' ? 0.4365 : 0.499), 0.5 + face.z * 0.499)
    const check = () => {
      if (!there || !/^(air|cave_air)$/.test(there.name)) refuse('cell-not-empty', { at: target.toString(), is: there && there.name })
      if (eyeOf(bot).distanceTo(top) > REACH) refuse('place-out-of-reach', { d: +eyeOf(bot).distanceTo(top).toFixed(2) })
      if (!clearRay(bot, top, ref.position)) refuse('place-no-line-of-sight', { at: ref.position.toString() })
    }
    if (SEED_CROP[held.name]) {
      if (ref.name !== 'farmland' || face.y !== 1) refuse('seeds-need-the-top-of-farmland', { ref: ref.name })
      check()
      await bot.lookAt(top)
      put(sim, bot, target.toArray(), SEED_CROP[held.name], { age: 0 })
      held.count--
      sim.placed.push({ tick: sim.ticks, name: SEED_CROP[held.name], at: target.toArray() })
      farm.planted.push({ at: target.toArray(), crop: SEED_CROP[held.name], tick: sim.ticks })
      return
    }
    if (held.name === 'bamboo') {
      if (!BAMBOO_FLOOR.test(ref.name) || face.y !== 1) refuse('bamboo-needs-dirt-below', { ref: ref.name })
      check()
      await bot.lookAt(top)
      put(sim, bot, target.toArray(), 'bamboo_sapling', { stage: 0 })
      held.count--
      sim.placed.push({ tick: sim.ticks, name: 'bamboo_sapling', at: target.toArray() })
      farm.planted.push({ at: target.toArray(), crop: 'bamboo', tick: sim.ticks })
      return
    }
    if (held.name === 'chest') {
      check()
      const p = bot.entity.position
      if (p.x - 0.3 < target.x + 1 && p.x + 0.3 > target.x && p.y < target.y + 1 && p.y + 1.8 > target.y && p.z - 0.3 < target.z + 1 && p.z + 0.3 > target.z) refuse('player-in-the-way', { at: target.toString() })
      await bot.lookAt(top)
      put(sim, bot, target.toArray(), 'chest', { facing: 'north', type: 'single', waterlogged: false })
      chests.add(target.toArray(), 27)
      held.count--
      sim.placed.push({ tick: sim.ticks, name: 'chest', at: target.toArray() })
      farm.chestsPlaced.push({ at: target.toArray(), tick: sim.ticks })
      return
    }
    return labPlace(ref, face)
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
            const c = popCrop(x, y + 1, z)
            put(sim, bot, [x, y, z], 'dirt')
            if (bot.entity.position.y < y + 1) bot.entity.position.y = y + 1
            farm.trampled.push({ at: [x, y, z], fall: +fall.toFixed(3), crop: c, tick: sim.ticks })
          }
        }
      }
      airborne = false; fall = 0
    }
    lastY = p.y
  })
  return farm
}

// beds: night, reach and sight, vanilla's 3 / 2 / 3 box; bot.wake gets up
function installBeds(sim, bot) {
  const beds = { sleeps: [], wakes: [], refusals: [] }
  bot.sleep = async (bed) => {
    if (!bed || !/_bed$/.test(bed.name)) throw new Error('not a bed')
    const t = bot.time.timeOfDay
    const centre = bed.position.offset(0.5, 0.28, 0.5), d = eyeOf(bot).distanceTo(centre)
    const p = bot.entity.position
    const near = (q) => Math.abs(p.x - (q.x + 0.5)) <= 3 && Math.abs(p.y - q.y) <= 2 && Math.abs(p.z - (q.z + 0.5)) <= 3
    const props = bed.getProperties(), dir = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] }[props.facing]
    const other = props.part === 'head' ? bed.position.offset(-dir[0], 0, -dir[1]) : bed.position.offset(dir[0], 0, dir[1])
    const why = d > REACH ? 'bed-out-of-reach' : !losLib.canSee(bot, bed) ? 'bed-no-line-of-sight' : !(near(bed.position) || near(other)) ? 'bed-too-far' : null
    if (why) { beds.refusals.push({ why, at: key(bed.position), d: +d.toFixed(2), tick: sim.ticks }); sim.refused.push({ tick: sim.ticks, why, at: key(bed.position) }); throw new Error('You may not rest now; the bed is too far away') }
    await nextTickOf(bot)
    if (!(t >= 12542 && t < 23460)) throw new Error("it's not night and it's not a thunderstorm")
    bot.isSleeping = true
    beds.sleeps.push({ at: key(bed.position), d: +d.toFixed(2), tick: sim.ticks })
    bot.emit('sleep')
  }
  bot.wake = async () => {
    if (!bot.isSleeping) throw new Error('already awake')
    await nextTickOf(bot)
    bot.isSleeping = false
    beds.wakes.push({ tick: sim.ticks })
    bot.emit('wake')
  }
  return beds
}

// ---------------------------------------------------------------- the farm house ----------------------------------------------------------------
// Rock from y 58 to 71, feet y 64 (stone floor y 63):
//   room A  x 0..12, z 0..12 (y 64..68): the plot (farmland y 63, crops y 64) x 3..5, z 2..5 with a water source at 7,63,3
//   wall    cobblestone at x 13, z 0..12, y 64..68, one doorway at z 10 (2 tall)
//   room B  x 14..24, z 0..12: the house chest at 22,64,2
// Plot: z 2: wheat 7, wheat 3, wheat 7 | z 3: carrots 7, carrots 7, carrots 2 | z 4: potatoes 7, potatoes 5, potatoes 7 | z 5: wheat 7, carrots 7, potatoes 1
const HOUSE_CHEST = [22, 64, 2]
const SITE = { name: 'home farm', x: 4, y: 64, z: 4 }
const DOOR = [[13, 64, 10], [13, 65, 10]]
const WALL = (() => { const out = []; for (let z = 0; z <= 12; z++) for (let y = 64; y <= 68; y++) if (!(z === 10 && y <= 65)) out.push([13, y, z]); return out })()
const PLOT = [
  ['wheat', 7, 3, 2], ['wheat', 3, 4, 2], ['wheat', 7, 5, 2],
  ['carrots', 7, 3, 3], ['carrots', 7, 4, 3], ['carrots', 2, 5, 3],
  ['potatoes', 7, 3, 4], ['potatoes', 5, 4, 4], ['potatoes', 7, 5, 4],
  ['wheat', 7, 3, 5], ['carrots', 7, 4, 5], ['potatoes', 1, 5, 5]
].map(([crop, age, x, z]) => ({ crop, age, x, z, ripe: age >= RIPE[crop] }))
const OWN = { bread: 6, iron_axe: 1, stone_pickaxe: 1 }

function carve(sim, x0, x1, z0, z1, y1 = 68) { for (let x = x0; x <= x1; x++) for (let y = 64; y <= y1; y++) for (let z = z0; z <= z1; z++) sim.clear(x, y, z) }
function buildHouse(sim, { plot = PLOT } = {}) {
  sim.fill(-3, 58, -3, 27, 71, 15, 'stone')
  carve(sim, 0, 24, 0, 12)
  for (const c of WALL) sim.set(...c, 'cobblestone')
  for (const c of plot) { sim.set(c.x, 63, c.z, 'farmland', { moisture: 7 }); sim.set(c.x, 64, c.z, c.crop, { age: c.age }) }
  sim.set(7, 63, 3, 'water', { level: 0 })
  sim.set(...HOUSE_CHEST, 'chest', { facing: 'west', type: 'single', waterlogged: false })
}

const LIB = { farm: require('../brain/routines/farm'), sleep: require('../brain/routines/sleep') }

async function farmRig(context, { start = [9.5, 64, 9.5], build = () => {}, plot = PLOT, inv = {}, houseStock = [], config = {}, seed = null, lib = LIB, night = false, players = {}, site = SITE } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routines-physics-'))
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const lab = await rig({ make: makeLab, pos: start, bounds: { x0: -3, x1: 27, y0: 58, y1: 71, z0: -3, z1: 15 }, inv: { ...OWN, ...inv } }, sim => { buildHouse(sim, { plot }); build(sim) }, { config: { escalate: true } })
  context.after(() => lab.close())
  const { sim, bot, nav } = lab
  assert.equal(nav.cfg.escalate, true, 'the production default: a go-to the plain planner cannot solve escalates unless told not to')
  bot.time = { timeOfDay: night ? 14000 : 1000, age: 10 * 24000 + (night ? 14000 : 1000), day: 10 }
  bot.players = { OzoGo444: { username: 'OzoGo444', gamemode: 0 }, ...players }
  virtualTime(context, sim, bot)
  worldBasics(sim, bot)
  const drops = installDrops(sim, bot)
  const chests = installChests(sim, bot)
  chests.add(HOUSE_CHEST, 27, houseStock)
  const field = installFarm(sim, bot, drops, chests)
  const beds = installBeds(sim, bot)
  const walks = recordWalks(sim, nav)
  const steps = stepLog(sim, bot)
  const logs = [], said = []
  const file = path.join(dir, 'routines-state.json')
  const cfg = {
    ...baseConfig,
    farm: { ...baseConfig.farm, houseChest: HOUSE_CHEST, sites: [site], bamboo: { ...baseConfig.farm.bamboo, anchor: [1, 64, 11] }, ...(config.farm || {}) },
    sleep: { ...baseConfig.sleep, ...(config.sleep || {}) }
  }
  // join.js tryGoto as brain/index.js hands it to the modules (api.tryGoto): every option, escalate included, reaches nav.goto
  const tryGoto = (goal, label, ms = 45000, opts = {}) => nav.goto(goal, { label, ms, ...opts })
  const load = () => {
    const s = stateStore.load({ file, legacyRoutineFile: path.join(dir, 'routine-state.json'), legacySleepFile: path.join(dir, 'sleep-state.json') })
    if (seed) { Object.assign(s.farm, JSON.parse(JSON.stringify(seed.farm || {}))); Object.assign(s.sleep, JSON.parse(JSON.stringify(seed.sleep || {}))) }
    return s
  }
  const make = (state, libs = lib) => {
    const base = { bot, say: t => said.push(t), goals, tryGoto, safehand: makeSafehand({ bot }), stopNav: () => nav.stop(), config: cfg, state,
      save: () => stateStore.save(file, state, () => Date.now()), canSee: (b) => losLib.canSee(bot, b), now: () => Date.now(), log: m => logs.push(sim.ticks + ' ' + m) }
    return { farm: libs.farm({ ...base, sitesFn: () => [site], waypointFn: () => null }), sleep: libs.sleep({ ...base, ownerName: 'OGWO' }) }
  }
  const state = load()
  const r = make(state)
  const dump = () => JSON.stringify({ walks: walks.slice(-6), harvested: field.harvested.map(h => h.at.join()), planted: field.planted.map(h => h.at.join()), trampled: field.trampled, refused: sim.refused, dug: sim.dug.slice(-6), pos: bot.entity.position, logs: logs.slice(-8), said: said.slice(-4), inv: sim.inv(), lying: drops.lying().map(e => e.item + '@' + e.position) })
  const run = (job, ctx, maxTicks = 20000) => drive(sim, job.bind(null, ctx), maxTicks, dump)
  const crop = (x, z) => { const b = bot.blockAt(new Vec3(x, 64, z)); return b && CROP_RE.test(b.name) ? `${b.name}:${b.getProperties().age}` : b && b.name }
  return { dir, file, lab, sim, bot, nav, drops, chests, field, beds, walks, steps, logs, said, state, load, make, cfg, ...r, run, crop, dump }
}

// the anti-teleport and fair-play check of every scenario: nothing refused by the lab, no escalation (no digging/pillaring by the navigator),
// every walk plain, every physics tick under 0.35 blocks and at most one pathfinder recentring (< 0.85) per walk; only `allowedDig(d)` digs
// and `allowedPlace(p)` placements happened; no farmland trampled
function playedFairly(p, { allowedDig = () => false, allowedPlace = () => false } = {}) {
  const { sim, walks, steps, nav, field: farm } = p
  assert.deepEqual(sim.refused, [], 'nothing the lab refused (reach, sight, a full cell, a far bed)')
  assert.equal(nav.reach.stats.escalations, 0, 'no go-to escalated to digging or pillaring: ' + JSON.stringify({ failed: walks.filter(w => !w.ok), navlog: p.lab.logs.filter(l => /reach:/.test(l)).slice(0, 12), dug: sim.dug.filter(d => !CROP_RE.test(d.name)), placed: sim.placed.filter(d => !CROP_RE.test(d.name)) }))
  for (const walk of walks) assert.equal(walk.escalate, false, 'every walk is a plain walk (escalate: false): ' + JSON.stringify(walk))
  for (const d of sim.dug) assert.ok(allowedDig(d), 'an unauthorised dig: ' + JSON.stringify(d))
  for (const pl of sim.placed) assert.ok(allowedPlace(pl), 'an unauthorised placement: ' + JSON.stringify(pl))
  assert.deepEqual(farm.trampled, [], 'no farmland trampled')
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  const biggest = Math.max(0, ...physics.map(step => step.distance))
  assert.ok(biggest < 0.35, 'a single-tick jump: ' + JSON.stringify(physics.filter(step => step.distance >= 0.35)))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  assert.ok(snaps.length <= Math.max(1, walks.length), JSON.stringify({ snaps, walks: walks.length }))
  assert.ok(steps.every(s => Math.abs(s.dy) < 1.1), 'a vertical jump of a block or more in one tick')
  return { physicsTicks: steps.length, walked: +walked(steps).toFixed(1), maxPhysicsStep: +biggest.toFixed(3), walks: walks.length, digs: sim.dug.length, places: sim.placed.length, trampled: farm.trampled.length, farmlandLandings: farm.landings.length }
}
const plotDig = (d) => CROP_RE.test(d.name) && PLOT.some(c => c.ripe && c.x === d.at[0] && c.z === d.at[2] && d.at[1] === 64) && d.age === RIPE[d.name]
const plotPlace = (pl) => CROP_RE.test(pl.name) && PLOT.some(c => c.x === pl.at[0] && c.z === pl.at[2] && pl.at[1] === 64)
const ownKept = (sim) => { for (const [name, n] of Object.entries(OWN)) assert.equal(sim.count(name), n, name + " (the bot's own) untouched") }
const intact = (sim, cells, name = 'cobblestone') => cells.every(cell => sim.blockName(...cell) === name)
const soilIntact = (sim, plot = PLOT) => { for (const c of plot) assert.equal(sim.blockName(c.x, 63, c.z), 'farmland', `the soil of ${c.x},${c.z}`) }

// ---------------------------------------------------------------- R1 ----------------------------------------------------------------
test('R1: the farm harvests the 8 ripe crops, picks up every drop, replants every spot, tramples nothing and stores the surplus through the doorway', async context => {
  const p = await farmRig(context, { inv: { carrot: 60, wheat_seeds: 20 } })
  const { sim, field: farm, drops, chests, said, state } = p
  const ctx = taskCtx(p.bot, sim)
  const r = await p.run((c) => p.farm.run(c, { manual: true }), ctx)
  assert.equal(r.error, undefined, r.error && r.error.stack)
  assert.deepEqual(r.value, { status: 'done' })
  const ripe = PLOT.filter(c => c.ripe), unripe = PLOT.filter(c => !c.ripe)
  assert.deepEqual(farm.harvested.map(h => h.at.join()).sort(), ripe.map(c => `${c.x},64,${c.z}`).sort(), p.dump())
  assert.deepEqual(farm.planted.map(h => h.at.join()).sort(), ripe.map(c => `${c.x},64,${c.z}`).sort(), p.dump())
  for (const c of ripe) assert.equal(p.crop(c.x, c.z), `${c.crop}:0`, `${c.x},${c.z} replanted with ${c.crop}`)
  for (const c of unripe) assert.equal(p.crop(c.x, c.z), `${c.crop}:${c.age}`, `${c.x},${c.z} left to grow`)
  soilIntact(sim)
  // every drop picked up: 3 wheat + 6 seeds, 9 carrots, 6 potatoes; nothing lies on the ground
  assert.deepEqual(drops.lying().map(e => e.item), [], p.dump())
  assert.deepEqual([drops.sum(drops.spawned, 'wheat'), drops.sum(drops.spawned, 'wheat_seeds'), drops.sum(drops.spawned, 'carrot'), drops.sum(drops.spawned, 'potato')], [3, 6, 9, 6])
  // the keep rules: 16 seeds of each kind, a stack of food (bread 6 + carrots 58); the rest in the house chest
  assert.deepEqual(chests.contents(HOUSE_CHEST), { wheat: 3, wheat_seeds: 7, carrot: 8 }, p.dump())
  assert.deepEqual([sim.count('wheat_seeds'), sim.count('carrot'), sim.count('potato'), sim.count('wheat')], [16, 58, 4, 0])
  ownKept(sim)
  assert.deepEqual(state.farm.pending, [])
  assert.ok(intact(sim, WALL), 'the cobblestone wall stands')
  assert.ok(chests.opens.length >= 1 && chests.opens.every(o => o.distance <= REACH))
  assert.ok(said.some(t => /^Harvest done\. Picked /.test(t)), said.join(' | '))
  assert.deepEqual(p.walks.filter(w => !w.ok), [], 'no walk failed')
  const fair = playedFairly(p, { allowedDig: plotDig, allowedPlace: plotPlace })
  context.diagnostic(`R1 ${JSON.stringify({ ticks: r.ticks, pickups: drops.picked.length, chestOpens: chests.opens.length, ...fair })}`)
})

// ---------------------------------------------------------------- R2: a stop right after a dig, before the replant ----------------------------------------------------------------
// One ripe wheat (3,64,2) in an otherwise unripe plot; the bot carries no wheat seeds. The scheduler stops the run the moment the wheat is dug.
const R2_PLOT = PLOT.map(c => (c.x === 3 && c.z === 2 ? c : { ...c, age: Math.min(c.age, RIPE[c.crop] - 1), ripe: false }))
async function stopAfterDig(p) {
  const { sim, bot, field } = p
  const ctx1 = taskCtx(bot, sim)
  const dig = bot.dig
  bot.dig = async (b, f) => { await dig(b, f); if (field.harvested.length === 1 && !ctx1.aborted) { ctx1.abort(); p.farm.abort() } }
  const first = await p.run((c) => p.farm.run(c, { manual: true }), ctx1)
  bot.dig = dig
  assert.equal(first.error && first.error.name, 'AbortError', String(first.error && first.error.stack))
  assert.deepEqual(field.harvested.map(h => h.at.join()), ['3,64,2'])
  assert.deepEqual(field.planted, [], 'stopped before the replant')
  // the spot is in the state file, not only in memory
  assert.deepEqual(p.state.farm.pending, [{ x: 3, y: 64, z: 2, crop: 'wheat' }])
  assert.deepEqual(JSON.parse(fs.readFileSync(p.file, 'utf8')).farm.pending, [{ x: 3, y: 64, z: 2, crop: 'wheat' }])
  return first
}
const r2Dig = (d) => d.name === 'wheat' && d.at.join() === '3,64,2' && d.age === 7
const r2Place = (pl) => pl.name === 'wheat' && pl.at.join() === '3,64,2'

test('R2a: a stop between the dig and the replant; the next run (nothing ripe left) picks the seeds up where they fell and replants exactly that spot', async context => {
  const p = await farmRig(context, { plot: R2_PLOT })
  const { sim, bot, field, drops, chests } = p
  const first = await stopAfterDig(p)
  await sim.run(null, 10)                       // another task has the body for half a second
  assert.ok(drops.lying().some(e => e.item === 'wheat_seeds'), 'the seeds still lie where they fell: ' + p.dump())
  // a restarted module (the state file only) resumes
  const engine2 = p.make(p.load())
  const second = await p.run((c) => engine2.farm.run(c, { manual: true }), taskCtx(bot, sim, { resumed: true }))
  assert.equal(second.error, undefined, second.error && second.error.stack)
  assert.equal(p.crop(3, 2), 'wheat:0', 'replanted: ' + p.dump())
  assert.deepEqual(field.planted.map(h => h.at.join()), ['3,64,2'])
  assert.deepEqual(engine2.farm.snapshot().pendingReplants, 0)
  assert.deepEqual(drops.lying().map(e => e.item + '@' + e.position), [], 'nothing left on the ground')
  // the seeds lay at the spot: no trip to the house chest for them
  assert.ok(chests.opens.every(o => o.tick > field.planted[0].tick), 'the house chest was not visited for seeds that lay at the spot (only to store the harvest afterwards): ' + JSON.stringify(chests.opens) + p.dump())
  assert.deepEqual(chests.contents(HOUSE_CHEST), { wheat: 1 })
  assert.ok(p.said.includes('No ripe crops yet; I replanted 1 wheat left over from the last run.'), p.said.join(' | '))
  for (const c of R2_PLOT) if (!(c.x === 3 && c.z === 2)) assert.equal(p.crop(c.x, c.z), `${c.crop}:${c.age}`)
  soilIntact(sim)
  ownKept(sim)
  const fair = playedFairly(p, { allowedDig: r2Dig, allowedPlace: r2Place })
  context.diagnostic(`R2a ${JSON.stringify({ ticks: first.ticks + second.ticks, ...fair })}`)
})

test('R2b: a stop between the dig and the replant, the drop taken by someone else: the next run fetches a seed from the house chest and replants exactly that spot', async context => {
  const p = await farmRig(context, { plot: R2_PLOT, houseStock: [{ name: 'wheat_seeds', count: 10 }] })
  const { sim, bot, field, drops, chests } = p
  const first = await stopAfterDig(p)
  for (const e of drops.lying()) drops.take(e)          // a player picked the drop up
  const engine2 = p.make(p.load())
  const second = await p.run((c) => engine2.farm.run(c, { manual: true }), taskCtx(bot, sim, { resumed: true }))
  assert.equal(second.error, undefined, second.error && second.error.stack)
  assert.equal(p.crop(3, 2), 'wheat:0', 'replanted: ' + p.dump())
  assert.deepEqual(field.planted.map(h => h.at.join()), ['3,64,2'])
  assert.deepEqual(engine2.farm.snapshot().pendingReplants, 0)
  // 10 seeds fetched, 1 planted; the 9 left are under the keep of 16, so they stay in the bag
  assert.equal(chests.held(HOUSE_CHEST, 'wheat_seeds'), 0)
  assert.equal(sim.count('wheat_seeds'), 9)
  assert.ok(chests.opens.length >= 1 && chests.opens.every(o => o.distance <= REACH))
  assert.ok(intact(sim, WALL))
  soilIntact(sim)
  ownKept(sim)
  const fair = playedFairly(p, { allowedDig: r2Dig, allowedPlace: r2Place })
  context.diagnostic(`R2b ${JSON.stringify({ ticks: first.ticks + second.ticks, ...fair })}`)
})

// ---------------------------------------------------------------- R3: walled off by a player (production escalate: true) ----------------------------------------------------------------
const CHEST_BOX = (() => { const out = []; for (let x = 21; x <= 23; x++) for (let y = 64; y <= 65; y++) for (let z = 1; z <= 3; z++) if (!(x === 22 && y === 64 && z === 2)) out.push([x, y, z]); return out })()
const BED1 = { foot: [2, 64, 9], head: [2, 64, 10], facing: 'south' }
const BED2 = { foot: [20, 64, 10], head: [21, 64, 10], facing: 'east' }
const BED1_BOX = (() => { const out = []; for (let x = 1; x <= 3; x++) for (let y = 64; y <= 65; y++) for (let z = 8; z <= 11; z++) if (!(x === 2 && y === 64 && (z === 9 || z === 10))) out.push([x, y, z]); return out })()
const GLASS_CROP = [9, 64, 3]
const GLASS_BOX = (() => { const out = []; for (let x = 8; x <= 10; x++) for (let y = 64; y <= 65; y++) for (let z = 2; z <= 4; z++) if (!(x === 9 && y === 64 && z === 3)) out.push([x, y, z]); return out })()
const putBed = (sim, bed) => {
  sim.set(...bed.foot, 'red_bed', { facing: bed.facing, part: 'foot', occupied: false })
  sim.set(...bed.head, 'red_bed', { facing: bed.facing, part: 'head', occupied: false })
}
// the mutant: brain/routines walking with the escalating tryGoto (move.js as it was)
const escalatingLibs = () => libsWith({ move: [['tryGoto(goal, label, ms, { escalate: false })', 'tryGoto(goal, label, ms)'], ['stop: stopNav, escalate: false })', 'stop: stopNav })']] })

test('R3a: a house chest boxed in by a player: the harvest is done, not one wall block is dug, the crops stay in the bag and the bot says why', async context => {
  const p = await farmRig(context, { inv: { carrot: 60, wheat_seeds: 20 }, build: sim => { for (const c of CHEST_BOX) sim.set(...c, 'cobblestone') } })
  const { sim, field, chests, said, drops } = p
  const r = await p.run((c) => p.farm.run(c, { manual: true }), taskCtx(p.bot, sim))
  assert.equal(r.error, undefined, r.error && r.error.stack)
  assert.equal(field.harvested.length, 8)
  assert.equal(field.planted.length, 8)
  assert.ok(intact(sim, CHEST_BOX), 'the box round the chest stands')
  assert.deepEqual(chests.opens, [])
  assert.deepEqual(chests.contents(HOUSE_CHEST), {})
  assert.deepEqual(drops.lying(), [])
  assert.deepEqual([sim.count('wheat'), sim.count('wheat_seeds'), sim.count('carrot'), sim.count('potato')], [3, 23, 66, 4], 'the harvest stays in the bag')
  assert.ok(said.some(t => /could not reach the house chest|clear line to the house chest/.test(t)), said.join(' | '))
  ownKept(sim)
  soilIntact(sim)
  const fair = playedFairly(p, { allowedDig: plotDig, allowedPlace: plotPlace })
  context.diagnostic(`R3a ${JSON.stringify({ ticks: r.ticks, ...fair })}`)
})

test('R3a (mutation check): the farm walking with the escalating tryGoto digs into the box round the house chest', async context => {
  const p = await farmRig(context, { inv: { carrot: 60, wheat_seeds: 20 }, lib: escalatingLibs(), build: sim => { for (const c of CHEST_BOX) sim.set(...c, 'cobblestone') } })
  await p.run((c) => p.farm.run(c, { manual: true }), taskCtx(p.bot, p.sim), 30000)
  const walls = p.sim.dug.filter(d => d.name === 'cobblestone')
  assert.ok(walls.length > 0 && walls.every(d => CHEST_BOX.some(c => c.join() === d.at.join())), JSON.stringify(p.sim.dug.filter(d => !CROP_RE.test(d.name))))
  context.diagnostic(`R3a mutant dug ${JSON.stringify(walls.map(d => d.at.join(',')))}`)
})

async function sleepRig(context, opts = {}) {
  const p = await farmRig(context, { night: true, ...opts })
  p.bot.on('wake', () => p.sleep.onWake())          // brain/routines/index.js start()
  return p
}

test('R3b: the nearest bed boxed in by a player: not one wall block is dug; the bot walks through the doorway to the second bed, in view, and sleeps', async context => {
  const p = await sleepRig(context, { build: sim => { putBed(sim, BED1); putBed(sim, BED2); for (const c of BED1_BOX) sim.set(...c, 'cobblestone') } })
  const { sim, bot, beds, said } = p
  let skipped = false
  bot.on('physicsTick', () => { if (!skipped && beds.sleeps.length && sim.ticks - beds.sleeps[0].tick >= 40) { skipped = true; bot.time.timeOfDay = 100; bot.time.age += 10000; bot.isSleeping = false; bot.emit('wake') } })
  const r = await p.run((c) => p.sleep.run(c, { force: false }), taskCtx(bot, sim), 8000)
  assert.equal(r.error, undefined, r.error && r.error.stack)
  assert.deepEqual(beds.sleeps.map(s => s.at), [BED2.head.join(',')], p.dump())
  assert.ok(beds.sleeps[0].d <= REACH)
  assert.ok(intact(sim, BED1_BOX), 'the box round the first bed stands')
  assert.ok(intact(sim, WALL))
  assert.equal(p.state.sleep.lastResult.ok, true)
  assert.equal(p.state.sleep.lastResult.slept, true)
  assert.ok(said.includes('In bed.'), said.join(' | '))
  const fair = playedFairly(p)
  context.diagnostic(`R3b ${JSON.stringify({ ticks: r.ticks, ...fair })}`)
})

test('R3b (mutation check): the sleep routine walking with the escalating tryGoto digs into the box round the first bed', async context => {
  const p = await sleepRig(context, { lib: escalatingLibs(), build: sim => { putBed(sim, BED1); putBed(sim, BED2); for (const c of BED1_BOX) sim.set(...c, 'cobblestone') } })
  const { sim, bot, beds } = p
  bot.on('physicsTick', () => { if (bot.isSleeping && sim.ticks - beds.sleeps.at(-1).tick >= 40) { bot.time.timeOfDay = 100; bot.isSleeping = false; bot.emit('wake') } })
  await p.run((c) => p.sleep.run(c, { force: false }), taskCtx(bot, sim), 12000)
  const walls = sim.dug.filter(d => d.name === 'cobblestone')
  assert.ok(walls.length > 0 && walls.every(d => BED1_BOX.some(c => c.join() === d.at.join())), JSON.stringify(sim.dug))
  context.diagnostic(`R3b mutant dug ${JSON.stringify(walls.map(d => d.at.join(',')))}`)
})

test('R3c: a ripe crop in a glass box: the glass is not dug, the crop is not harvested through it; the open plot is harvested as usual', async context => {
  const p = await farmRig(context, { inv: { carrot: 60, wheat_seeds: 20 }, build: sim => {
    sim.set(GLASS_CROP[0], 63, GLASS_CROP[2], 'farmland', { moisture: 7 }); sim.set(...GLASS_CROP, 'wheat', { age: 7 })
    for (const c of GLASS_BOX) sim.set(...c, 'glass')
  } })
  const { sim, field } = p
  const r = await p.run((c) => p.farm.run(c, { manual: true }), taskCtx(p.bot, sim))
  assert.equal(r.error, undefined, r.error && r.error.stack)
  assert.equal(sim.blockName(...GLASS_CROP), 'wheat')
  assert.equal(p.crop(GLASS_CROP[0], GLASS_CROP[2]), 'wheat:7', 'the boxed crop is left')
  assert.ok(intact(sim, GLASS_BOX, 'glass'), 'the glass box stands')
  assert.equal(field.harvested.length, 8)
  assert.equal(field.planted.length, 8)
  assert.equal(p.state.farm.lastResult.found, 9)
  const fair = playedFairly(p, { allowedDig: plotDig, allowedPlace: plotPlace })
  context.diagnostic(`R3c ${JSON.stringify({ ticks: r.ticks, ...fair })}`)
})

test('R3c (mutation check): the farm walking with the escalating tryGoto breaks into the glass box', async context => {
  const p = await farmRig(context, { inv: { carrot: 60, wheat_seeds: 20 }, lib: escalatingLibs(), build: sim => {
    sim.set(GLASS_CROP[0], 63, GLASS_CROP[2], 'farmland', { moisture: 7 }); sim.set(...GLASS_CROP, 'wheat', { age: 7 })
    for (const c of GLASS_BOX) sim.set(...c, 'glass')
  } })
  await p.run((c) => p.farm.run(c, { manual: true }), taskCtx(p.bot, p.sim), 30000)
  const broken = p.sim.dug.filter(d => d.name === 'glass' || (d.name === 'wheat' && d.at.join() === GLASS_CROP.join()))
  assert.ok(broken.length > 0 || p.nav.reach.stats.escalations > 0, JSON.stringify({ dug: p.sim.dug.filter(d => !CROP_RE.test(d.name)), esc: p.nav.reach.stats.escalations }))
  context.diagnostic(`R3c mutant ${JSON.stringify({ broken: broken.map(d => d.name + '@' + d.at.join(',')), escalations: p.nav.reach.stats.escalations })}`)
})

// ---------------------------------------------------------------- R4: sugar cane and bamboo ----------------------------------------------------------------
// cane on sand round a water source at 10,63,3: 9,64,2 two tall (left), 9,64,4 three tall, 11,64,3 four tall
// bamboo on grass: 8,64,9 three tall (left), 9,64,9 four tall, 10,64,9 five tall; 9,64,11 a recorded cell whose stalk is gone
const CANE = [{ x: 9, z: 2, h: 2 }, { x: 9, z: 4, h: 3 }, { x: 11, z: 3, h: 4 }]
const BAMBOO = [{ x: 8, z: 9, h: 3 }, { x: 9, z: 9, h: 4 }, { x: 10, z: 9, h: 5 }]
const BAMBOO_GAP = [9, 64, 11]
function buildStalks(sim) {
  sim.set(10, 63, 3, 'water', { level: 0 })
  for (const c of CANE) { sim.set(c.x, 63, c.z, 'sand'); for (let i = 0; i < c.h; i++) sim.set(c.x, 64 + i, c.z, 'sugar_cane', { age: 0 }) }
  for (const c of BAMBOO) { sim.set(c.x, 63, c.z, 'grass_block', { snowy: false }); for (let i = 0; i < c.h; i++) sim.set(c.x, 64 + i, c.z, 'bamboo', { age: 0, leaves: 'none', stage: 0 }) }
  sim.set(BAMBOO_GAP[0], 63, BAMBOO_GAP[2], 'grass_block', { snowy: false })
}
const stalkHeight = (sim, x, z, name) => { let h = 0; while (sim.blockName(x, 64 + h, z) === name) h++; return h }

test('R4: sugar cane and the bamboo patch: tall stalks cut at the second block (bamboo with the axe), short ones left, the missing bamboo replanted, drops picked up and stored', async context => {
  const seed = { farm: { bamboo: { anchor: [9, 64, 9], fixed: true, cells: [[8, 64, 9], [9, 64, 9], [10, 64, 9], BAMBOO_GAP], askedDay: null } } }
  const p = await farmRig(context, { plot: [], build: buildStalks, seed, config: { farm: { bamboo: { ...baseConfig.farm.bamboo, anchor: [9, 64, 9] } } } })
  const { sim, field, drops, chests, said } = p
  const r = await p.run((c) => p.farm.run(c, { manual: true }), taskCtx(p.bot, sim))
  assert.equal(r.error, undefined, r.error && r.error.stack)
  // cane: 2 tall left, the others back to their bottom block; 2 + 3 cane picked up
  assert.deepEqual(CANE.map(c => stalkHeight(sim, c.x, c.z, 'sugar_cane')), [2, 1, 1], p.dump())
  assert.deepEqual(field.cut.filter(c => c.name === 'sugar_cane').map(c => c.at.join()).sort(), ['11,65,3', '9,65,4'])
  // bamboo: 3 tall left, the others back to their bottom block, cut with the axe; the gap replanted
  assert.deepEqual(BAMBOO.map(c => stalkHeight(sim, c.x, c.z, 'bamboo')), [3, 1, 1], p.dump())
  assert.deepEqual(field.cut.filter(c => c.name === 'bamboo').map(c => [c.at.join(), c.held]).sort(), [['10,65,9', 'iron_axe'], ['9,65,9', 'iron_axe']])
  assert.equal(sim.blockName(...BAMBOO_GAP), 'bamboo_sapling', 'the missing stalk replanted: ' + p.dump())
  // every drop picked up: 5 cane, 7 bamboo; 1 bamboo planted, 4 kept for planting, 2 bamboo + 5 cane in the house chest
  assert.deepEqual(drops.lying().map(e => e.item + '@' + e.position), [], 'nothing left on the ground')
  assert.deepEqual([drops.sum(drops.spawned, 'sugar_cane'), drops.sum(drops.spawned, 'bamboo')], [5, 7])
  assert.deepEqual(chests.contents(HOUSE_CHEST), { sugar_cane: 5, bamboo: 2 }, p.dump())
  assert.equal(sim.count('bamboo'), 4)
  assert.ok(said.some(t => /Cut 5 sugar cane .* Bamboo: cut 7, planted 1./.test(t)), said.join(' | '))
  ownKept(sim)
  const fair = playedFairly(p, {
    allowedDig: d => (d.name === 'sugar_cane' && ['9,65,4', '11,65,3'].includes(d.at.join())) || (d.name === 'bamboo' && ['9,65,9', '10,65,9'].includes(d.at.join())),
    allowedPlace: pl => pl.name === 'bamboo_sapling' && pl.at.join() === BAMBOO_GAP.join()
  })
  context.diagnostic(`R4 ${JSON.stringify({ ticks: r.ticks, pickups: drops.picked.length, chestOpens: chests.opens.length, ...fair })}`)
})

// ---------------------------------------------------------------- R5: the work-site chest ----------------------------------------------------------------
const FULL_BAG = { cobblestone: 64 * 8, chest: 1, wheat_seeds: 16, wheat: 64 * 21 }       // 34 of 36 slots with bread, the axe and the pickaxe

test('R5a: a nearly full bag: a work-site chest by the field takes the crops, the harvest is finished, everything is hauled to the house chest and the chest picked up', async context => {
  const p = await farmRig(context, { inv: FULL_BAG })
  const { sim, bot, field, drops, chests, said, state } = p
  assert.equal(bot.inventory.emptySlotCount(), 2)
  const r = await p.run((c) => p.farm.run(c, { manual: true }), taskCtx(bot, sim), 30000)
  assert.equal(r.error, undefined, r.error && r.error.stack)
  assert.deepEqual(r.value, { status: 'done' })
  assert.equal(field.harvested.length, 8, p.dump())
  assert.equal(field.planted.length, 8)
  // one work-site chest placed on the floor next to the field (not on farmland, not in the doorway), used, emptied and picked up again
  assert.equal(field.chestsPlaced.length, 1, JSON.stringify(field.chestsPlaced))
  const ws = field.chestsPlaced[0].at
  assert.ok(ws[0] < 13, 'in the field room: ' + ws)
  assert.deepEqual(field.chestsBroken.map(b => [b.at.join(), b.stacks, b.held]), [[ws.join(), 0, 'iron_axe']], 'picked up empty, with the axe')
  assert.equal(sim.blockName(...ws), 'air')
  assert.equal(state.farm.worksite, null)
  assert.equal(sim.count('chest'), 1, 'the chest is back in the bag')
  assert.ok(chests.opens.some(o => o.chest === ws.join()), 'the work-site chest was used')
  // nothing lost: 1344 + 3 wheat and the 3 seeds over the keep in the house chest; nothing on the ground
  assert.deepEqual(drops.lying().map(e => e.item + '@' + e.position), [])
  assert.deepEqual(chests.contents(HOUSE_CHEST), { wheat: 1347, wheat_seeds: 3 }, p.dump())
  assert.deepEqual([sim.count('wheat'), sim.count('wheat_seeds'), sim.count('carrot'), sim.count('potato'), sim.count('cobblestone')], [0, 16, 6, 4, 512])
  ownKept(sim)
  assert.ok(said.some(t => /^Set up a work-site chest/.test(t)), said.join(' | '))
  const fair = playedFairly(p, { allowedDig: d => plotDig(d) || (d.name === 'chest' && d.at.join() === ws.join()), allowedPlace: pl => plotPlace(pl) || (pl.name === 'chest' && pl.at.join() === ws.join()) })
  context.diagnostic(`R5a ${JSON.stringify({ ticks: r.ticks, worksite: ws, chestOpens: chests.opens.length, ...fair })}`)
})

test('R5b: a restart with a recorded work-site chest that still holds 640 wheat: the next run hauls it all to the house chest and picks the chest up', async context => {
  const WS = [0, 64, 4]
  const seed = { farm: { worksite: { pos: WS, items: { wheat: 640 }, slots: 27, used: 10, placedAt: '2026-12-17T00:00:00.000Z', hauledUsed: 0 } } }
  const unripe = PLOT.map(c => ({ ...c, age: Math.min(c.age, RIPE[c.crop] - 1), ripe: false }))
  const p = await farmRig(context, { plot: unripe, seed, build: sim => sim.set(...WS, 'chest', { facing: 'east', type: 'single', waterlogged: false }) })
  p.chests.add(WS, 27, Array.from({ length: 10 }, () => ({ name: 'wheat', count: 64 })))
  const { sim, bot, field, drops, chests } = p
  const r = await p.run((c) => p.farm.run(c, { manual: true }), taskCtx(bot, sim), 30000)
  assert.equal(r.error, undefined, r.error && r.error.stack)
  assert.deepEqual(chests.contents(HOUSE_CHEST), { wheat: 640 }, p.dump())
  assert.deepEqual(field.chestsBroken.map(b => [b.at.join(), b.stacks, b.held]), [[WS.join(), 0, 'iron_axe']])
  assert.equal(sim.blockName(...WS), 'air')
  assert.equal(p.state.farm.worksite, null)
  assert.equal(sim.count('chest'), 1, 'the chest is in the bag')
  assert.equal(sim.count('wheat'), 0)
  assert.deepEqual(drops.lying(), [])
  ownKept(sim)
  const fair = playedFairly(p, { allowedDig: d => d.name === 'chest' && d.at.join() === WS.join() })
  context.diagnostic(`R5b ${JSON.stringify({ ticks: r.ticks, chestOpens: chests.opens.length, ...fair })}`)
})

// ---------------------------------------------------------------- R6: sleep ----------------------------------------------------------------
test('R6a: night and due: the bot walks to the bed, sleeps, pings after 20 s, gets up after 90 s when the night does not skip', async context => {
  const p = await sleepRig(context, { start: [16.5, 64, 6.5], build: sim => putBed(sim, BED2) })
  const { sim, bot, beds, said, state } = p
  const r = await p.run((c) => p.sleep.run(c, { force: false }), taskCtx(bot, sim), 4000)
  assert.equal(r.error, undefined, r.error && r.error.stack)
  assert.deepEqual(beds.sleeps.map(s => s.at), [BED2.head.join(',')])
  assert.equal(beds.wakes.length, 1)
  assert.equal(bot.isSleeping, false)
  const inBed = beds.wakes[0].tick - beds.sleeps[0].tick
  assert.ok(inBed >= 1800 && inBed <= 1800 + 40, 'up after 90 s in bed: ' + inBed)
  const pings = said.filter(t => /^OGWO, it is night and I am in bed/.test(t))
  assert.equal(pings.length, 1, said.join(' | '))
  assert.ok(said.some(t => /^The night has not skipped after 90 seconds/.test(t)), said.join(' | '))
  assert.equal(state.sleep.lastResult.gaveUp, true)
  assert.equal(state.sleep.lastWakeAge, bot.time.age, 'the wake reset the rest counter')
  assert.equal(p.sleep.due(), false, 'not straight back to bed (cool-down)')
  const fair = playedFairly(p)
  context.diagnostic(`R6a ${JSON.stringify({ ticks: r.ticks, inBedTicks: inBed, ...fair })}`)
})

test('R6b: a stop while asleep gets the bot out of bed', async context => {
  const p = await sleepRig(context, { start: [16.5, 64, 6.5], build: sim => putBed(sim, BED2) })
  const { sim, bot, beds } = p
  const ctx = taskCtx(bot, sim)
  bot.on('physicsTick', () => { if (!ctx.aborted && beds.sleeps.length && sim.ticks - beds.sleeps[0].tick >= 100) { ctx.abort(); p.sleep.abort() } })
  const r = await p.run((c) => p.sleep.run(c, { force: false }), ctx, 4000)
  assert.equal(r.error && r.error.name, 'AbortError')
  assert.equal(beds.sleeps.length, 1)
  assert.equal(beds.wakes.length, 1)
  assert.equal(bot.isSleeping, false)
  assert.ok(beds.wakes[0].tick - beds.sleeps[0].tick < 130)
  const fair = playedFairly(p)
  context.diagnostic(`R6b ${JSON.stringify({ ticks: r.ticks, ...fair })}`)
})

// R5c: the field is planted right up to the house wall, next to its only doorway (13,64,10): plot x 10..12, z 7..12 minus the cell in front
// of the doorway, the farm waypoint at 11,64,10. The doorway is the free cell nearest the field that has a wall beside it.
const DOOR_PLOT = (() => { const out = []; for (let x = 10; x <= 12; x++) for (let z = 7; z <= 12; z++) if (!(x === 12 && z === 10)) out.push({ crop: 'wheat', age: (x + z) % 2 ? 7 : 3, x, z, ripe: (x + z) % 2 === 1 }); return out })()
test('R5c: a nearly full bag with the field next to the house doorway: the work-site chest does not go in the doorway, and the haul gets through it', async context => {
  const p = await farmRig(context, { start: [6.5, 64, 4.5], plot: DOOR_PLOT, site: { name: 'door farm', x: 11, y: 64, z: 10 }, inv: FULL_BAG })
  const { sim, bot, field, drops, chests, state } = p
  const r = await p.run((c) => p.farm.run(c, { manual: true }), taskCtx(bot, sim), 40000)
  assert.equal(r.error, undefined, r.error && r.error.stack)
  assert.equal(field.chestsPlaced.length, 1, JSON.stringify(field.chestsPlaced) + p.dump())
  const ws = field.chestsPlaced[0].at
  assert.ok(!DOOR.some(c => c.join() === ws.join()), 'a work-site chest in the doorway: ' + ws)
  const ripe = DOOR_PLOT.filter(c => c.ripe).length
  assert.equal(field.harvested.length, ripe, p.dump())
  assert.equal(field.planted.length, ripe)
  assert.deepEqual(field.chestsBroken.map(b => [b.at.join(), b.stacks]), [[ws.join(), 0]], 'picked up empty: ' + p.dump())
  assert.equal(state.farm.worksite, null)
  assert.deepEqual(drops.lying(), [])
  assert.equal(chests.held(HOUSE_CHEST, 'wheat'), 1344 + ripe, p.dump())
  assert.equal(sim.count('chest'), 1)
  ownKept(sim)
  const fair = playedFairly(p, { allowedDig: d => (d.name === 'wheat' && d.age === 7 && DOOR_PLOT.some(c => c.x === d.at[0] && c.z === d.at[2])) || (d.name === 'chest' && d.at.join() === ws.join()), allowedPlace: pl => (pl.name === 'wheat' && DOOR_PLOT.some(c => c.x === pl.at[0] && c.z === pl.at[2])) || (pl.name === 'chest' && pl.at.join() === ws.join()) })
  context.diagnostic(`R5c ${JSON.stringify({ ticks: r.ticks, worksite: ws, chestOpens: chests.opens.length, ...fair })}`)
})

// R1b: one ripe wheat in the far corner of the plot (3,64,2): the bot digs it from arm's reach, its drop lands out of the pickup box, so a walk
// to the drop is the only way to get it (and its seeds, the only wheat seeds there are) back; no walk may fail on the way
const R1B_PLOT = PLOT.map(c => (c.x === 3 && c.z === 2 ? c : { ...c, age: Math.min(c.age, RIPE[c.crop] - 1), ripe: false }))
test('R1b: a drop out of the pickup box: the bot walks onto the farmland cell it lies in, picks it up and replants with its seeds', async context => {
  const p = await farmRig(context, { start: [8.5, 64, 2.5], plot: R1B_PLOT })
  const { sim, field, drops, walks } = p
  const r = await p.run((c) => p.farm.run(c, { manual: true }), taskCtx(p.bot, sim))
  assert.equal(r.error, undefined, r.error && r.error.stack)
  assert.deepEqual(field.harvested.map(h => h.at.join()), ['3,64,2'])
  assert.deepEqual(drops.lying().map(e => e.item + '@' + e.position), [], 'nothing left on the ground: ' + p.dump())
  assert.equal(p.crop(3, 2), 'wheat:0', 'replanted with the seeds it dropped')
  assert.deepEqual(walks.filter(w => !w.ok), [], 'no walk failed (a drop on farmland is not a "no path")')
  soilIntact(sim, R1B_PLOT)
  const fair = playedFairly(p, { allowedDig: r2Dig, allowedPlace: r2Place })
  context.diagnostic(`R1b ${JSON.stringify({ ticks: r.ticks, pickups: drops.picked.length, ...fair })}`)
})

// R4b: Walter's bamboo patch with no gap: nothing else brings the bot next to the stalks after the cut, so the drops lying round the bottom
// stalks (cells no one can stand in) must be walked to from a neighbouring cell. From the east (11,64,9) the planner finds no path to a drop's
// own cell and its partial path does not move the bot at all
test('R4b: bamboo drops lying round the bottom stalks are picked up from a neighbouring cell; nothing is left on the ground', async context => {
  const seed = { farm: { bamboo: { anchor: [9, 64, 9], fixed: true, cells: [[8, 64, 9], [9, 64, 9], [10, 64, 9]], askedDay: null } } }
  const p = await farmRig(context, { start: [12.5, 64, 9.5], plot: [], build: buildStalks, seed, config: { farm: { bamboo: { ...baseConfig.farm.bamboo, anchor: [9, 64, 9] } } } })
  const { sim, drops } = p
  for (const c of CANE) for (let i = 1; i < c.h; i++) sim.clear(c.x, 64 + i, c.z)          // no cane tall enough: bamboo only
  const r = await p.run((c) => p.farm.run(c, { manual: true }), taskCtx(p.bot, sim))
  assert.equal(r.error, undefined, r.error && r.error.stack)
  assert.deepEqual(BAMBOO.map(c => stalkHeight(sim, c.x, c.z, 'bamboo')), [3, 1, 1])
  assert.deepEqual(drops.lying().map(e => e.item + '@' + e.position), [], 'nothing left on the ground: ' + p.dump())
  assert.equal(drops.sum(drops.picked, 'bamboo'), 7)
  assert.equal(sim.count('bamboo') + p.chests.held(HOUSE_CHEST, 'bamboo'), 7)
  const fair = playedFairly(p, { allowedDig: d => d.name === 'bamboo' && ['9,65,9', '10,65,9'].includes(d.at.join()) })
  context.diagnostic(`R4b ${JSON.stringify({ ticks: r.ticks, pickups: drops.picked.length, ...fair })}`)
})
