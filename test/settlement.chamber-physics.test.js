'use strict'
// Settlement work on REAL mineflayer-pathfinder + prismarine-physics (tools/ladderlab/world over test/nav.helpers): offline, virtual time,
// no server. Extends test/warehouse.chamber-physics.test.js (one warehouse delivery) to the settlement jobs that move the most:
//   1. an expedition kit packed from warehouse chests in separate bays (brain/kits/kit.js over the real makeIo, runRestock and openBook),
//      lost on an expedition and replaced;
//   2. the corridor to the kit chest closing while the bot carries kit items: cargo goes back, nothing is dug, the kit is packed once it reopens;
//   3. the underground room (brain/expansion/engine.js) dug, lit and verified in a rock chamber, with the walk home through the new 1-wide
//      corridor, and stops before lava and before an open cave.
// Every chest open is refused (and hangs, as an out-of-reach open does on a server) beyond 4.5 blocks or without a clear ray from the eye;
// the lab's dig and placeBlock enforce the same reach and line of sight (dig: the ray to the block's centre, where mineflayer's bot.dig(b, true)
// looks). The world is the lab's: real prismarine-block blocks in a map with a stepping raycast over their collision shapes (not
// prismarine-world itself); drops go straight to the bag (no item entities, so pickup range is not tested); light is not simulated (the
// expansion's verify computes it from where torches stand). Fairness: every physics tick moves under 0.35 blocks; larger steps
// are only the pathfinder's fullStop recentring on an idle tick, at most one per walk.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { rig, Vec3, mcData, goals } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSkills = require('../brain/autopilot/skills')
const { makeIo } = require('../brain/charcoal')
const { openBook } = require('../brain/warehouse/book')
const { runKit, openRequest } = require('../brain/kits/kit')
const createEngine = require('../brain/expansion/engine')
const P = require('../brain/expansion/plan')
const expansionConfig = require('../brain/expansion/config.json')
const expansionState = require('../brain/expansion/state')
const makeSafehand = require('../brain/safehand')
const losLib = require('../brain/los')

const REACH = 4.5
const CHEST_SLOTS = 27
const key = (p) => `${p.x},${p.y},${p.z}`

// ---------------------------------------------------------------- shared: virtual timers, step log, fairness ----------------------------------------------------------------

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
// the body skills start real intervals (resync, hotbar): off, as in test/warehouse.chamber-physics.test.js, so the process can end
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

// the same anti-teleport check as test/warehouse.chamber-physics.test.js; `digging` lets the expansion scenario dig and place (checked elsewhere)
function playedFairly(sim, walks, steps, { digging = false } = {}) {
  if (!digging) assert.deepEqual([sim.dug, sim.placed, sim.refused], [[], [], []])
  else assert.deepEqual(sim.refused, [])
  for (const walk of walks) assert.deepEqual([walk.escalate, !!walk.startAtDig], [false, false], JSON.stringify(walk))
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  assert.ok(Math.max(...physics.map(step => step.distance)) < 0.35, JSON.stringify(physics.filter(step => step.distance >= 0.35)))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  assert.ok(snaps.length <= walks.length, JSON.stringify({ snaps, walks: walks.length }))
  return { physicsTicks: steps.length, moving: moved.length, walked: +walked(steps).toFixed(1), maxPhysicsStep: +Math.max(...physics.map(step => step.distance)).toFixed(3), snaps: snaps.length, largestSnap: +Math.max(0, ...snaps.map(step => step.distance)).toFixed(3), walks: walks.length }
}

function put(sim, bot, cell, name) {
  const old = bot.blockAt(new Vec3(...cell))
  if (name === 'air') sim.clear(...cell); else sim.set(...cell, name)
  bot.emit('blockUpdate', old, bot.blockAt(new Vec3(...cell)))
}

// ---------------------------------------------------------------- chests with reach, line of sight and real stack sizes ----------------------------------------------------------------

function installChests(sim, bot, contents) {
  const chests = new Map()
  for (const [position, stacks] of contents) {
    const slots = Array(CHEST_SLOTS).fill(null)
    stacks.forEach((stack, index) => { slots[index] = { ...stack } })
    chests.set(position.join(','), slots)
  }
  const opens = [], refusals = []
  const nextTick = () => new Promise(resolve => bot.once('physicsTick', resolve))
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const seen = (block) => {
    const centre = block.position.offset(0.5, 0.5, 0.5), from = eye(), offset = centre.minus(from), length = offset.norm()
    const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.01)
    return !!hit && key(hit.position) === key(block.position)
  }
  const bagItem = (name) => bot.inventory.items().find(item => item.name === name)
  const stackSize = (name) => mcData.itemsByName[name].stackSize
  bot.openContainer = async (block) => {
    const at = key(block.position), slots = chests.get(at)
    const distance = eye().distanceTo(block.position.offset(0.5, 0.5, 0.5))
    if (!slots) throw new Error('no container at ' + at)
    if (distance > REACH || !seen(block)) {
      refusals.push({ chest: at, distance: +distance.toFixed(2), tick: sim.ticks })
      return new Promise(() => {})
    }
    await nextTick()
    opens.push({ chest: at, distance: +distance.toFixed(2), tick: sim.ticks })
    const stillInReach = () => eye().distanceTo(block.position.offset(0.5, 0.5, 0.5)) <= REACH
    return {
      inventoryStart: CHEST_SLOTS,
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
  const empty = (position) => { const slots = chests.get(position.join(',')); const gone = {}; slots.forEach((s, i) => { if (s) gone[s.name] = (gone[s.name] || 0) + s.count; slots[i] = null }); return gone }
  return { opens, refusals, held, empty }
}

// ---------------------------------------------------------------- scenarios 1 and 2: the settlement and its kit ----------------------------------------------------------------
// One rock chamber (feet at y 64, stone floor y 63, ceiling y 67), three spaces:
//   bay A  x 0..5    warehouse chest WA (bread, cobblestone) in its north-west corner
//   wall   x 6       one doorway at z 0 (2 tall)
//   bay B  x 7..11   warehouse chest WB (torches, iron pickaxes) behind a pillar at x 9, z 1..2
//   rock   x 12..15  a 1-wide, 2-tall corridor at z -2
//   room C x 16..23  the kit chest
const WA = [1, 64, -5]
const WB = [9, 64, 5]
const KIT = [22, 64, 0]
const CORRIDOR = [12, 13, 14, 15].map(x => [x, 64, -2])
const OWN = { bread: 6, stone_pickaxe: 1, charcoal: 8 }
const LOADOUT = [{ item: 'bread', count: 16 }, { item: 'iron_pickaxe', count: 1 }, { item: 'torch', count: 32 }, { item: 'cobblestone', count: 64 }]
const KEEP = { bread: 8, torch: 16, cobblestone: 16, iron_pickaxe: 1 }
const STOCK = {
  [WA.join(',')]: [{ name: 'bread', count: 40 }, { name: 'cobblestone', count: 64 }, { name: 'cobblestone', count: 64 }, { name: 'cobblestone', count: 20 }],
  [WB.join(',')]: [{ name: 'torch', count: 64 }, { name: 'torch', count: 30 }, { name: 'iron_pickaxe', count: 1 }, { name: 'iron_pickaxe', count: 1 }, { name: 'iron_pickaxe', count: 1 }]
}
const ITEMS = ['bread', 'iron_pickaxe', 'torch', 'cobblestone', 'stone_pickaxe', 'charcoal']

function buildSettlement(sim) {
  sim.fill(-2, 60, -8, 25, 68, 8, 'stone')
  const carve = (x0, x1, z0, z1, y1 = 66) => { for (let x = x0; x <= x1; x++) for (let y = 64; y <= y1; y++) for (let z = z0; z <= z1; z++) sim.clear(x, y, z) }
  carve(0, 5, -6, 6)                                  // bay A
  carve(6, 6, 0, 0, 65)                               // doorway A|B
  carve(7, 11, -6, 6)                                 // bay B
  sim.fill(9, 64, 1, 9, 66, 2, 'stone')               // a pillar in bay B
  for (const [x, y, z] of CORRIDOR) { sim.clear(x, y, z); sim.clear(x, y + 1, z) }
  carve(16, 23, -6, 6)                                // room C
  sim.set(...WA, 'chest', { facing: 'south', type: 'single', waterlogged: false })
  sim.set(...WB, 'chest', { facing: 'north', type: 'single', waterlogged: false })
  sim.set(...KIT, 'chest', { facing: 'west', type: 'single', waterlogged: false })
}

async function settlement(context, { start = [18.5, 64, 3.5] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settlement-chamber-'))
  const registry = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  context.after(() => {
    if (registry === undefined) delete process.env.BOT_REGISTRY
    else process.env.BOT_REGISTRY = registry
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const lab = await rig({ make: makeLab, pos: start, bounds: { x0: -2, x1: 25, y0: 58, y1: 70, z0: -8, z1: 8 }, inv: OWN }, buildSettlement, { config: { escalate: false } })
  context.after(() => lab.close())
  const { sim, bot, nav } = lab
  virtualTime(context, sim, bot)
  bot.clickWindow = async () => {}
  bot.closeWindow = () => {}
  bot.inventory.emptySlotCount = () => 20
  const chests = installChests(sim, bot, [[WA, STOCK[WA.join(',')]], [WB, STOCK[WB.join(',')]], [KIT, []]])
  const walks = [], logs = []
  const navHandle = {
    nav, reach: nav.reach,
    async goto(goal, opts) {
      const startTick = sim.ticks, res = await nav.goto(goal, opts)
      walks.push({ ok: res.ok, err: res.err, escalate: opts.escalate, startAtDig: opts.startAtDig, ticks: sim.ticks - startTick, at: sim.cell().toArray() })
      return res
    }
  }
  const api = { nav: navHandle, say() {}, statePath: file => path.join(dir, file), log(tag, msg) { logs.push(sim.ticks + ' ' + tag + ' ' + msg) } }
  const skills = makeSkills({ bot, api, log: api.log })
  quietSkills(bot)
  const ctx = {
    aborted: false,
    checkpoint() { if (this.aborted) throw Object.assign(new Error('owner cancelled'), { name: 'AbortError' }) },
    sleep: ms => new Promise(resolve => {
      const end = sim.now() + ms
      const tick = () => { if (sim.now() >= end) { bot.off('physicsTick', tick); resolve() } }
      bot.on('physicsTick', tick)
    })
  }
  skills.ctx = ctx
  const steps = stepLog(sim, bot)
  const book = openBook(path.join(dir, 'shared', 'warehouse-book.json'), { now: () => Date.now() })
  const kitState = {}
  const config = { kitChest: KIT, loadout: LOADOUT }
  const source = { warehouse: [WA, WB], keep: KEEP }
  async function kit(maxTicks = 20000) {
    let done = false, value, error
    const startTick = sim.ticks
    skills.withCtx(ctx, () => runKit(makeIo({ bot, S: skills, ctx }), config, kitState, { book, by: bot.username, source, now: () => Date.now(), log: msg => logs.push(sim.ticks + ' kit ' + msg) }))
      .then(result => { value = result }, err => { error = err }).finally(() => { done = true })
    await sim.run(() => done, maxTicks)
    assert.ok(done, 'kit did not finish within ' + maxTicks + ' ticks: ' + logs.slice(-8).join(' | '))
    if (error) throw error
    return { value, ticks: sim.ticks - startTick }
  }
  // every item in the settlement: chests + bag (conservation)
  const total = (name) => chests.held(WA, name) + chests.held(WB, name) + chests.held(KIT, name) + sim.count(name)
  return { ...lab, skills, chests, walks, logs, steps, book, kitState, kit, total }
}

function opensInReach(chests) {
  for (const open of chests.opens) assert.ok(open.distance <= REACH, JSON.stringify(open))
}

test('scenario 1: an expedition kit packed from two warehouse bays, lost on an expedition and replaced, on real physics', async context => {
  const s = await settlement(context)
  const { sim, bot, chests, walks, steps, book, kitState, kit, total } = s
  assert.equal(bot.pathfinder.movements.canDig, false)
  const before = Object.fromEntries(ITEMS.map(item => [item, total(item)]))

  const first = await kit()
  assert.equal(first.value.status, 'ready', first.value.why)
  const rec = first.value.record
  assert.deepEqual(rec.lines.map(l => [l.item, l.before, l.after, l.want]), [['bread', 0, 16, 16], ['iron_pickaxe', 0, 1, 1], ['torch', 0, 32, 32], ['cobblestone', 0, 64, 64]])
  assert.equal(rec.reason, 'start')
  assert.ok(Math.abs(rec.readinessMs - first.ticks * 50) <= 50, JSON.stringify({ readinessMs: rec.readinessMs, ticks: first.ticks }))
  // the kit chest holds exactly the loadout; the warehouse kept its reserves; the bag is the bot's own, untouched
  assert.deepEqual(ITEMS.map(item => chests.held(KIT, item)), [16, 1, 32, 64, 0, 0])
  assert.deepEqual([chests.held(WA, 'bread'), chests.held(WA, 'cobblestone'), chests.held(WB, 'torch'), chests.held(WB, 'iron_pickaxe')], [24, 84, 62, 2])
  assert.deepEqual(sim.inv(), OWN)
  for (const item of ITEMS) assert.equal(total(item), before[item], item + ' conserved')
  assert.deepEqual(kitState.restock.carry, [])
  assert.deepEqual(book.active(), [])
  assert.ok(book.holds().every(hold => hold.state === 'closed' && hold.why === 'delivered'), JSON.stringify(book.holds()))
  assert.deepEqual(chests.refusals, [])
  opensInReach(chests)
  // every chest was opened; the kit chest is opened first (the read) and last (the verifying read)
  assert.deepEqual([...new Set(chests.opens.map(open => open.chest))].sort(), [WA, WB, KIT].map(p => p.join(',')).sort())
  assert.equal(chests.opens[0].chest, KIT.join(','))
  assert.equal(chests.opens.at(-1).chest, KIT.join(','))
  // the bot really crossed the settlement: at least to bay A's chest and back to the kit chest, each leg less the two chest reaches
  const crossing = 2 * (KIT[0] - WA[0] - 2 * REACH)
  assert.ok(walked(steps) > crossing, 'walked ' + walked(steps))
  const packed = playedFairly(sim, walks, steps)
  // batched logistics (one trip for every kit line into one kit chest): each chest is walked to once per trip, so the whole pack stays within
  // one round of the settlement (kit -> bay A -> bay B -> bay A -> kit), far under the four separate trips it took one line at a time
  // (198.7 blocks, 15 walks, 30 chest opens on the same chamber)
  const packOpens = chests.opens.length
  assert.ok(packed.walked < 100, JSON.stringify(packed))
  assert.ok(packed.walks <= 8, JSON.stringify(packed))
  assert.ok(packOpens <= 18, 'chest opens ' + packOpens)

  // the expedition: Walter's kit is lost far away (the chest is emptied), and he asks for a replacement
  const lost = chests.empty(KIT)
  assert.deepEqual(lost, { bread: 16, iron_pickaxe: 1, torch: 32, cobblestone: 64 })
  openRequest(kitState, 'replacement', () => Date.now())
  const opensBefore = chests.opens.length, walksBefore = walks.length
  const second = await kit()
  assert.equal(second.value.status, 'ready', second.value.why)
  assert.equal(second.value.record.reason, 'replacement')
  assert.ok(second.value.record.readinessMs > 0)
  assert.deepEqual(second.value.record.lines.map(l => [l.item, l.before, l.after]), [['bread', 0, 16], ['iron_pickaxe', 0, 1], ['torch', 0, 32], ['cobblestone', 0, 64]])
  assert.deepEqual(ITEMS.map(item => chests.held(KIT, item)), [16, 1, 32, 64, 0, 0])
  // the warehouse reserve still holds: only what was above it was taken a second time
  assert.deepEqual([chests.held(WA, 'bread'), chests.held(WA, 'cobblestone'), chests.held(WB, 'torch'), chests.held(WB, 'iron_pickaxe')], [8, 20, 30, 1])
  assert.ok(chests.held(WA, 'bread') >= KEEP.bread && chests.held(WA, 'cobblestone') >= KEEP.cobblestone && chests.held(WB, 'torch') >= KEEP.torch && chests.held(WB, 'iron_pickaxe') >= KEEP.iron_pickaxe)
  assert.deepEqual(sim.inv(), OWN)
  for (const item of ITEMS) assert.equal(total(item) + (lost[item] || 0), before[item], item + ' conserved across the loss')
  assert.deepEqual(book.active(), [])
  assert.deepEqual(chests.refusals, [])
  opensInReach(chests)
  assert.ok(chests.opens.length > opensBefore && walks.length > walksBefore)
  const replaced = playedFairly(sim, walks, steps)
  assert.deepEqual(kitState.history.map(h => [h.reason, h.status]), [['start', 'ready'], ['replacement', 'ready']])
  assert.ok(second.ticks < 600 && replaced.walks - packed.walks <= 8 && chests.opens.length - packOpens <= 18, JSON.stringify({ ticks: second.ticks, replaced, opens: chests.opens.length - packOpens }))
  context.diagnostic(`scenario 1 packed ${JSON.stringify({ ticks: first.ticks, opens: packOpens, ...packed })}`)
  context.diagnostic(`scenario 1 replaced ${JSON.stringify({ ticks: second.ticks, readinessMs: second.value.record.readinessMs, opens: chests.opens.length, ...replaced })}`)
})

test('scenario 2: the corridor closes while the bot carries kit items; it digs nothing, walks the cargo back, and packs the kit once it reopens', async context => {
  const s = await settlement(context, { start: [3.5, 64, 2.5] })
  const { sim, bot, chests, walks, steps, book, kitState, kit, total } = s
  assert.equal(bot.pathfinder.movements.canDig, false)
  const before = Object.fromEntries(ITEMS.map(item => [item, total(item)]))
  // close the corridor the first time the bot carries warehouse torches back from bay B (it is then west of the corridor)
  let closedAt = 0, carriedAtClose = 0
  bot.on('physicsTick', () => {
    if (closedAt || sim.count('torch') <= 0 || bot.entity.position.x > 11) return
    closedAt = sim.ticks; carriedAtClose = sim.count('torch')
    for (const y of [64, 65]) put(sim, bot, [14, y, -2], 'stone')
  })
  const blocked = await kit()
  assert.ok(closedAt, 'the corridor was never closed')
  assert.equal(carriedAtClose, 32)
  assert.notEqual(blocked.value.status, 'ready')
  // nothing was dug through: the corridor is still shut, the bot is on the warehouse side
  assert.deepEqual([sim.blockName(14, 64, -2), sim.blockName(14, 65, -2)], ['stone', 'stone'])
  assert.ok(bot.entity.position.x < 14, String(bot.entity.position))
  assert.deepEqual(chests.held(KIT, 'torch'), 0)
  // the carried torches went back to the chest they came from; the holds are settled; the bot's own bag is intact
  assert.equal(chests.held(WB, 'torch'), 94)
  assert.deepEqual(sim.inv(), OWN)
  assert.deepEqual(kitState.restock.carry, [])
  assert.deepEqual(book.active(), [])
  const torchHolds = book.holds().filter(hold => hold.item === 'torch')
  assert.ok(torchHolds.some(hold => hold.state === 'closed' && hold.why === 'returned' && hold.returned === 32 && hold.lost === 0), JSON.stringify(torchHolds))
  assert.ok(walks.some(walk => !walk.ok), JSON.stringify(walks))
  for (const item of ITEMS) assert.equal(total(item), before[item], item + ' conserved')
  assert.deepEqual(chests.refusals, [])
  opensInReach(chests)
  const closed = playedFairly(sim, walks, steps)

  // the corridor reopens: the same open request is packed now, on real physics, and its clock counts the failed try
  for (const y of [64, 65]) put(sim, bot, [14, y, -2], 'air')
  const ready = await kit()
  assert.equal(ready.value.status, 'ready', ready.value.why)
  assert.deepEqual(ITEMS.map(item => chests.held(KIT, item)), [16, 1, 32, 64, 0, 0])
  assert.equal(ready.value.record.attempt, 2)
  assert.ok(ready.value.record.readinessMs >= (blocked.ticks + ready.ticks) * 50 - 50, JSON.stringify(ready.value.record))
  assert.deepEqual(sim.inv(), OWN)
  for (const item of ITEMS) assert.equal(total(item), before[item], item + ' conserved')
  assert.deepEqual(book.active(), [])
  assert.deepEqual(chests.refusals, [])
  opensInReach(chests)
  const reopened = playedFairly(sim, walks, steps)
  context.diagnostic(`scenario 2 blocked ${JSON.stringify({ status: blocked.value.status, ticks: blocked.ticks, closedAt, ...closed })}`)
  context.diagnostic(`scenario 2 reopened ${JSON.stringify({ ticks: ready.ticks, readinessMs: ready.value.record.readinessMs, ...reopened })}`)
})

// ---------------------------------------------------------------- scenario 3: the underground room ----------------------------------------------------------------
// Rock from y 59 to 69. The home chamber a human made: inside x 0..4, y 64..66, z 0..4 (stone floor y 63). The room: x 10..12, z 1..3, 3 tall,
// joined by a 1-wide, 2-tall corridor x 5..9 at z 2 (the plan's own L path).
const HOME = { x1: 0, y1: 64, z1: 0, x2: 4, y2: 66, z2: 4 }
const ROOM = { x1: 10, y: 64, z1: 1, x2: 12, z2: 3, h: 3 }

function buildRock(sim) {
  sim.fill(-3, 59, -4, 16, 69, 8, 'stone')
  for (let x = 0; x <= 4; x++) for (let y = 64; y <= 66; y++) for (let z = 0; z <= 4; z++) sim.clear(x, y, z)
}

async function underground(context, { build = () => {}, inv = { stone_pickaxe: 1, torch: 8, bread: 6 } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'expansion-chamber-'))
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  // the nav module's production default: a go-to that the plain planner cannot solve escalates (digs, bridges, pillars) unless told not to
  const lab = await rig({ make: makeLab, pos: [2.5, 64, 2.5], bounds: { x0: -3, x1: 16, y0: 58, y1: 70, z0: -4, z1: 8 }, inv }, sim => { buildRock(sim); build(sim) }, { config: { escalate: true } })
  context.after(() => lab.close())
  const { sim, bot, nav } = lab
  virtualTime(context, sim, bot)
  bot.inventory.emptySlotCount = () => 20
  const walks = []
  // join.js tryGoto, as brain/index.js hands it to the modules: every go-to is nav's (escalating unless opts.escalate === false)
  const tryGoto = async (goal, label, ms = 45000, opts = {}) => {
    const startTick = sim.ticks, res = await nav.goto(goal, { label, ms, ...opts })
    walks.push({ label, ok: res.ok, err: res.err, escalate: opts.escalate, startAtDig: opts.startAtDig, ticks: sim.ticks - startTick, at: sim.cell().toArray() })
    return res
  }
  const file = path.join(dir, 'expansion-state.json')
  const state = expansionState.load(file)
  const said = [], logs = []
  const engine = createEngine({
    bot, say: t => said.push(t), goals, tryGoto, safehand: makeSafehand({ bot }), stopNav: () => { try { bot.pathfinder.setGoal(null) } catch {} },
    canSee: target => losLib.canSee(bot, target), config: { ...expansionConfig }, state, save: () => expansionState.save(file, state, () => Date.now()),
    rulesFn: () => null, now: () => Date.now(), log: m => logs.push(sim.ticks + ' ' + m)
  })
  const ctx = { state: {}, aborted: false, checkpoint() { if (this.aborted) throw Object.assign(new Error('stopped'), { name: 'AbortError' }) }, onAbort: () => () => {} }
  const steps = stepLog(sim, bot)
  assert.ok(engine.setHome(HOME).ok)
  const plan = engine.define(ROOM)
  assert.ok(plan.ok, plan.why)
  async function dig(maxTicks = 12000) {
    let result
    const startTick = sim.ticks
    for (let i = 0; i < 20; i++) {
      let done = false, value, error
      engine.run(ctx, { manual: true }).then(r => { value = r }, e => { error = e }).finally(() => { done = true })
      await sim.run(() => done, maxTicks)
      assert.ok(done, 'expansion did not finish within ' + maxTicks + ' ticks: ' + logs.slice(-8).join(' | '))
      if (error) throw error
      result = value
      if (value.status !== 'retry') break
    }
    return { value: result, ticks: sim.ticks - startTick }
  }
  const atHome = () => { const a = state.plan.home.anchor, p = bot.entity.position; return Math.hypot(p.x - (a[0] + 0.5), p.z - (a[2] + 0.5)) <= expansionConfig.homeReach && Math.abs(p.y - a[1]) < 1.1 }
  return { ...lab, engine, state, said, logs, walks, steps, dig, plan: plan.plan, preview: plan.preview, atHome }
}

const inPlan = (plan, [x, y, z]) => P.inVolume(plan, x, y, z)

test('scenario 3a: the room is dug, lit and verified, and the bot walks home through its new 1-wide corridor on real physics', async context => {
  const u = await underground(context)
  const { sim, bot, state, said, walks, steps, dig, plan, preview, atHome } = u
  assert.deepEqual(plan.corridor, [5, 6, 7, 8, 9].map(x => ({ x, z: 2 })))
  assert.equal(preview.toDig, 5 * 2 + 9 * 3)
  assert.equal(preview.hazard, null)
  const { value, ticks } = await dig()
  assert.equal(value.status, 'done')
  const v = state.verified
  assert.equal(v.ok, true, JSON.stringify(v) + ' | ' + said.join(' | '))
  assert.deepEqual(v.dims, { width: 3, length: 3, height: 3, corridor: 5 })
  assert.equal(v.walkedHome, true)
  assert.equal(v.dark, 0)
  assert.ok(atHome(), String(bot.entity.position))
  // only the plan was dug, each cell once, every dig and torch within reach and sight (the lab refuses otherwise), the drops are in the bag
  assert.equal(sim.dug.length, 37)
  assert.equal(new Set(sim.dug.map(d => d.at.join())).size, 37)
  for (const d of sim.dug) assert.ok(inPlan(plan, d.at), 'dug outside the plan: ' + d.at)
  assert.equal(sim.count('cobblestone'), 37)
  assert.deepEqual(sim.placed.map(p => p.name), plan.torches.map(() => 'torch'))
  for (const p of sim.placed) { assert.ok(inPlan(plan, p.at) && p.at[1] === 64, 'torch off the floor: ' + p.at); assert.equal(sim.blockName(...p.at), 'torch') }
  assert.equal(sim.count('torch'), 8 - plan.torches.length)
  // the shell stays: corridor ceiling and walls, room ceiling
  assert.deepEqual([sim.blockName(7, 66, 2), sim.blockName(7, 64, 1), sim.blockName(7, 64, 3), sim.blockName(11, 67, 2)], ['stone', 'stone', 'stone', 'stone'])
  // walks: never an escalating (digging) go-to; the last walk came home through the corridor
  assert.ok(walks.length >= 10, JSON.stringify(walks))
  assert.ok(walks.at(-1).ok && walks.at(-1).label === 'home', JSON.stringify(walks.at(-1)))
  assert.ok(said.some(t => /^Underground room done: 3x3, 3 tall, corridor 5 long/.test(t)), said.join(' | '))
  const fairness = playedFairly(sim, walks, steps, { digging: true })
  context.diagnostic(`scenario 3a ${JSON.stringify({ ticks, dug: sim.dug.length, torches: sim.placed.length, ...fairness })}`)
})

// a column is checked whole before its first block (the head block) is opened: lava beside the corridor's feet cell (7, 64, 2) stops the job
// before the column x 7, so its head block (7, 65, 2) stays too
for (const [label, hazard, cells, stopWhy] of [
  ['lava behind the corridor wall', 'lava', [[7, 64, 3]], /lava next to it/],
  ['an open, dark cave pocket beside the corridor', 'cave_air', [[7, 64, 3], [7, 65, 3], [7, 64, 4], [7, 65, 4], [8, 64, 4]], /open space beyond the wall \(a cave\)/]
]) {
  test(`scenario 3b: ${label} stops the dig before the block next to it, nothing past it is dug, and the bot walks home on real physics`, async context => {
    const u = await underground(context, { build: sim => { for (const c of cells) sim.set(...c, hazard) } })
    const { sim, bot, state, said, walks, steps, dig, plan, atHome } = u
    const { value, ticks } = await dig()
    assert.equal(value.status, 'done')
    assert.ok(state.halt, 'no stop: ' + said.join(' | '))
    assert.match(state.halt.why, stopWhy)
    assert.deepEqual(state.halt.at, cells[0])
    // the column beside the hazard is never opened, nor anything after it (columns x 8, 9 and the room); the hazard is untouched
    assert.deepEqual([sim.blockName(7, 64, 2), sim.blockName(7, 65, 2)], ['stone', 'stone'])
    assert.deepEqual(sim.dug.map(d => d.at.join()), ['5,65,2', '5,64,2', '6,65,2', '6,64,2'])
    for (const c of P.allCells(plan)) if (c.x >= 7) assert.equal(sim.blockName(c.x, c.y, c.z), 'stone', c.k + ' opened past the stop')
    for (const c of cells) assert.equal(sim.blockName(...c), hazard)
    assert.equal(state.verified, null)
    assert.ok(said.some(t => t.startsWith('I stopped the underground room before ')), said.join(' | '))
    // the bot does not wait in a dead-end corridor beside lava or a cave mouth: it walks home through what it dug
    assert.ok(atHome(), 'left at ' + bot.entity.position)
    assert.equal(state.halt.walkedHome, true)
    assert.ok(walks.at(-1).ok && walks.at(-1).label === 'home', JSON.stringify(walks.at(-1)))
    const fairness = playedFairly(sim, walks, steps, { digging: true })
    context.diagnostic(`scenario 3b ${hazard} ${JSON.stringify({ ticks, dug: sim.dug.length, halt: state.halt.why, ...fairness })}`)
  })
}

test('scenario 3c: someone walls the corridor shut behind the bot; the walk home fails plainly instead of tunnelling through their blocks', async context => {
  const u = await underground(context)
  const { sim, bot, state, said, walks, steps, dig, plan } = u
  // a player closes the corridor with cobblestone the first time the bot stands in the room
  let closedAt = 0
  bot.on('physicsTick', () => {
    if (closedAt || bot.entity.position.x < 10.2) return
    closedAt = sim.ticks
    for (const y of [64, 65]) put(sim, bot, [6, y, 2], 'cobblestone')
  })
  const { value, ticks } = await dig()
  assert.ok(closedAt, 'the corridor was never closed')
  assert.equal(value.status, 'done')
  // the room itself is finished; the way home is not there, and the job says so instead of digging a way through
  const v = state.verified
  assert.equal(v.walkedHome, false)
  assert.equal(v.ok, false)
  assert.equal(v.route, null)
  assert.ok(said.some(t => /check failed: .*no walkable route home.*I did not get home/.test(t)), said.join(' | '))
  assert.deepEqual([sim.blockName(6, 64, 2), sim.blockName(6, 65, 2)], ['cobblestone', 'cobblestone'])
  assert.ok(bot.entity.position.x > 6.5, String(bot.entity.position))
  // only the plan's natural stone was dug (each cell once, before the wall went up or east of it); nothing was placed but the plan's torches
  assert.equal(sim.dug.length, 37)
  assert.ok(sim.dug.every(d => d.name === 'stone' && inPlan(plan, d.at)), JSON.stringify(sim.dug.filter(d => d.name !== 'stone' || !inPlan(plan, d.at))))
  assert.deepEqual(sim.placed.map(p => p.name), plan.torches.map(() => 'torch'))
  // the failed walks were plain ones: never an escalation (brain/nav/reach.js digging, bridging or pillaring)
  assert.ok(walks.some(walk => walk.label === 'home' && !walk.ok), JSON.stringify(walks))
  assert.equal(u.nav.reach.stats.escalations, 0)
  const fairness = playedFairly(sim, walks, steps, { digging: true })
  context.diagnostic(`scenario 3c ${JSON.stringify({ ticks, closedAt, ...fairness })}`)
})
