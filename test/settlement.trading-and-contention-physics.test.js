'use strict'
// Villager trading, walled-off jobs and two bots in one corridor on REAL mineflayer-pathfinder + prismarine-physics (tools/ladderlab/world over
// test/nav.helpers): offline, virtual time, no server. Extends test/settlement.chamber-physics.test.js (kits and the underground room) to the
// sim-to-real gaps left after it:
//   1. a multi-industry trading-to-kit cycle: from 0 emeralds the real trade order (brain/supply/order.js over brain/supply/market.js and the
//      real villager trader, brain/villagers/trade.js) takes spare warehouse carrots, walks to a farmer behind a counter, sells them, banks the
//      emeralds, takes them back above the reserve, walks to a toolsmith, buys an iron pickaxe and delivers it; the real kit loop
//      (brain/kits/kit.js over brain/warehouse/restock.js and one book file) then packs the expedition kit with it. Nothing is seeded between stages.
//   2. walled-off work with the PRODUCTION navigator default (escalate: true): a villager stall and a food plot chest behind a player's
//      cobblestone wall are refused with nothing dug or placed, through every walk path the jobs use (the navigator's gotoNear, brain/util.js
//      gotoNear over join.js-style tryGoto, the nav module's tryGoto, the food plot's mover). Built-in mutation checks prove the test bites:
//      the same job code with `escalate: false` removed digs through the wall.
//   3. two bots (ozo and smeo), each its own real pathfinder + physics, stepping tick by tick in ONE shared block world through a 1-wide
//      corridor, both running the real coordination loop (brain/coord: runCoord over the kit and restock jobs) against ONE plan file and ONE
//      warehouse book file; then one bot is stopped mid-corridor while carrying cargo and the other finishes.
// Real bugs these scenarios found (each fix is reverted by hand and the scenario fails; 2b-2d also keep a mutant control in the file):
//   - brain/villagers/trade.js: with the production wiring (api.gotoNear = the navigator's) every visit stopped at a block's reach (4.2), short
//     of a trade window's 3.0, and failed "I could not get next to it" (scenario 1); its walks also escalated (scenario 2a).
//   - brain/nav/index.js tryGoto dropped its options (escalate: false) (2d); brain/util.js gotoNear could not pass escalate at all (2a);
//     brain/foodplot/engine.js walked with the escalating tryGoto (2c).
//   - brain/coord (engine.js, jobs.js): an interrupted batch released its claim at once but left the warehouse reservations it had not taken
//     `held` in the shared book for up to 10 minutes, so the other bot's kit came back short on tight stock and was paused for every bot (3b).
// Model rules: every chest open is refused (and hangs, as an out-of-reach open does on a server) beyond 4.5 blocks or without a clear ray from the
// eye; every trade window open is refused (and hangs) beyond 3.4 blocks from the eye to the villager's middle or without a clear ray to it
// (brain/villagers/trade.js asks for 3.0 + 0.4). Any dig or place by a bot is recorded by the lab (sim.dug / sim.placed) and fails the
// fairness check. Fairness: every physics tick moves under 0.35 blocks (one pathfinder recentring per walk allowed, < 0.85).
// NOT modelled (unproven on a live server): players do not collide or push each other (two bots pass through each other in the corridor),
// a player standing between a bot and a chest does not block the click, villagers do not wander, restock or link to workstations, and a trade
// window applies one trade per tick (no demand pricing, no server lag).
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const Module = require('node:module')
const { rig, legacyMovements, Vec3, mcData, goals } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSkills = require('../brain/autopilot/skills')
const { makeIo } = require('../brain/charcoal')
const { openBook } = require('../brain/warehouse/book')
const KITS = require('../brain/kits/kit')
const ORDER = require('../brain/supply/order')
const makeMarket = require('../brain/supply/market')
const villagerStore = require('../brain/villagers/state')
const villagerConfig = require('../brain/villagers/config.json')
const makeSafehand = require('../brain/safehand')
const losLib = require('../brain/los')
const util = require('../brain/util')

const REACH = 4.5
const VILLAGER_REACH = 3.4
const CHEST_SLOTS = 27
const key = (p) => `${p.x},${p.y},${p.z}`
const nextTickOf = (bot) => new Promise(resolve => bot.once('physicsTick', resolve))

// a copy of a production module with one piece of text changed (test/settlement-economy.test.js): the built-in mutation checks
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

// ---------------------------------------------------------------- virtual time, step log, fairness (as test/settlement.chamber-physics.test.js) ----------------------------------------------------------------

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
    steps.push({ tick: sim.ticks, distance: Math.hypot(here.x - last.x, here.z - last.z), recentred: idle && (snapped(here.x, last.x) || snapped(here.z, last.z)), at: here.clone() })
    last = here.clone()
  })
  return steps
}
const walked = steps => steps.reduce((sum, step) => sum + step.distance, 0)
function playedFairly(sim, walks, steps) {
  assert.deepEqual([sim.dug, sim.placed, sim.refused], [[], [], []], 'nothing dug, placed or refused')
  for (const walk of walks) assert.deepEqual([walk.escalate, !!walk.startAtDig], [false, false], JSON.stringify(walk))
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  const biggest = Math.max(0, ...physics.map(step => step.distance))
  assert.ok(biggest < 0.35, JSON.stringify(physics.filter(step => step.distance >= 0.35)))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  assert.ok(snaps.length <= walks.length, JSON.stringify({ snaps, walks: walks.length }))
  return { physicsTicks: steps.length, walked: +walked(steps).toFixed(1), maxPhysicsStep: +biggest.toFixed(3), snaps: snaps.length, walks: walks.length }
}
function put(sim, bots, cell, name) {
  const at = new Vec3(...cell), old = bots[0].blockAt(at)
  if (name === 'air') sim.clear(...cell); else sim.set(...cell, name)
  for (const bot of bots) bot.emit('blockUpdate', old, bot.blockAt(at))
}
// every nav.goto (the navigator's public go-to: skills, the trader's gotoNear/approachBlock and tryGoto all end here) with its options
function recordWalks(sim, nav, walks = [], who = null) {
  const goto = nav.goto.bind(nav)
  nav.goto = async (goal, opts = {}) => {
    const startTick = sim.ticks, res = await goto(goal, opts)
    walks.push({ who, label: opts.label, ok: res.ok, err: res.err, escalate: opts.escalate, startAtDig: opts.startAtDig, ticks: sim.ticks - startTick, at: nav.bot.entity.position.floored().toArray() })
    return res
  }
  return walks
}
const bagTake = (bot, name, n) => {
  let left = n
  for (const item of bot.inventory.items()) if (item.name === name && left > 0) { const m = Math.min(left, item.count); item.count -= m; left -= m }
  if (left > 0) throw new Error(`took ${n - left} of ${n} ${name}`)
}

// ---------------------------------------------------------------- chests shared by every bot: reach, line of sight, real stack sizes ----------------------------------------------------------------

function makeChests(contents) {
  const chests = new Map()
  for (const [position, stacks] of contents) {
    const slots = Array(CHEST_SLOTS).fill(null)
    stacks.forEach((stack, index) => { slots[index] = { ...stack } })
    chests.set(position.join(','), slots)
  }
  const opens = [], refusals = []
  const stackSize = (name) => mcData.itemsByName[name].stackSize
  // installs bot.openContainer on one bot (its own eye, its own bag via sim.give)
  function install(sim, bot, who = bot.username) {
    const eye = () => bot.entity.position.offset(0, 1.62, 0)
    const seen = (block) => {
      const centre = block.position.offset(0.5, 0.5, 0.5), from = eye(), offset = centre.minus(from), length = offset.norm()
      const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.01)
      return !!hit && key(hit.position) === key(block.position)
    }
    bot.openContainer = async (block) => {
      const at = key(block.position), slots = chests.get(at)
      const distance = eye().distanceTo(block.position.offset(0.5, 0.5, 0.5))
      if (!slots) throw new Error('no container at ' + at)
      if (distance > REACH || !seen(block)) {
        refusals.push({ who, chest: at, distance: +distance.toFixed(2), tick: sim.ticks })
        return new Promise(() => {})
      }
      await nextTickOf(bot)
      opens.push({ who, chest: at, distance: +distance.toFixed(2), tick: sim.ticks })
      const stillInReach = () => eye().distanceTo(block.position.offset(0.5, 0.5, 0.5)) <= REACH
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
    bot.clickWindow = async () => {}
    bot.closeWindow = () => {}
    bot.inventory.emptySlotCount = () => 20
  }
  const held = (position, name) => (chests.get(position.join(',')) || []).filter(stack => stack && stack.name === name).reduce((sum, stack) => sum + stack.count, 0)
  const empty = (position) => { const slots = chests.get(position.join(',')); const gone = {}; slots.forEach((s, i) => { if (s) gone[s.name] = (gone[s.name] || 0) + s.count; slots[i] = null }); return gone }
  return { install, opens, refusals, held, empty }
}
const stacksOf = (contents) => {
  const out = []
  for (const [name, n] of Object.entries(contents)) for (let left = n; left > 0; left -= mcData.itemsByName[name].stackSize) out.push({ name, count: Math.min(mcData.itemsByName[name].stackSize, left) })
  return out
}

// ---------------------------------------------------------------- villagers: reach, line of sight, every item across the counter counted ----------------------------------------------------------------

const offer = (input, price, output, max) => ({ inputItem1: { name: input, count: price }, realPrice: price, outputItem: { name: output, count: 1, enchants: [] }, hasItem2: false, inputItem2: null, tradeDisabled: false, nbTradeUses: 0, maximumNbTradeUses: max })
const villager = (id, at, profession, trades) => ({ id, name: 'villager', type: 'mob', position: new Vec3(...at), velocity: new Vec3(0, 0, 0), height: 1.95, width: 0.6, metadata: [{ villagerType: 'plains', villagerProfession: profession, level: 2 }], trades })

function installVillagers(sim, bot, list) {
  const flows = { in: {}, out: {}, trades: [], opens: [], refusals: [] }
  for (const entity of list) bot.entities[entity.id] = entity
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const middle = (entity) => entity.position.offset(0, entity.height / 2, 0)
  // the eye has a clear ray to the villager's middle (a counter in front of it is fine when the ray passes over it)
  const clearRay = (entity) => {
    const from = eye(), offset = middle(entity).minus(from), length = offset.norm()
    return !bot.world.raycast(from, offset.scaled(1 / length), length)
  }
  bot.openVillager = async (entity) => {
    const distance = eye().distanceTo(middle(entity))
    if (distance > VILLAGER_REACH || !clearRay(entity)) {
      flows.refusals.push({ villager: entity.id, distance: +distance.toFixed(2), clear: clearRay(entity), tick: sim.ticks })
      return new Promise(() => {})                        // a server ignores the click: mineflayer waits for a window that never opens
    }
    await nextTickOf(bot)
    flows.opens.push({ villager: entity.id, distance: +distance.toFixed(2), tick: sim.ticks })
    return {
      trades: entity.trades,
      close() { this.closed = true },
      async trade(index, count) {
        const deal = entity.trades[index]
        for (let round = 0; round < count; round++) {
          await nextTickOf(bot)
          if (eye().distanceTo(middle(entity)) > VILLAGER_REACH) throw new Error('trade window closed: out of reach')
          if (deal.tradeDisabled) throw new Error('trade blocked')
          const have = bot.inventory.items().filter(item => item.name === deal.inputItem1.name).reduce((sum, item) => sum + item.count, 0)
          if (have < deal.realPrice) throw new Error('Not enough item 1 to trade')
          bagTake(bot, deal.inputItem1.name, deal.realPrice); sim.give(deal.outputItem.name, deal.outputItem.count); deal.nbTradeUses++
          flows.in[deal.inputItem1.name] = (flows.in[deal.inputItem1.name] || 0) + deal.realPrice
          flows.out[deal.outputItem.name] = (flows.out[deal.outputItem.name] || 0) + deal.outputItem.count
          flows.trades.push([entity.id, deal.inputItem1.name, deal.realPrice, deal.outputItem.name, sim.ticks])
          if (deal.maximumNbTradeUses <= deal.nbTradeUses) deal.tradeDisabled = true
        }
      }
    }
  }
  return flows
}

// a scheduler-like task context: checkpoint, onAbort (brain/util.js gotoNear), sleep in virtual time
function taskCtx(bot, sim) {
  const listeners = new Set()
  const ctx = {
    aborted: false, state: {},
    checkpoint() { if (this.aborted) throw Object.assign(new Error('owner cancelled'), { name: 'AbortError' }) },
    onAbort(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    abort() { this.aborted = true; for (const fn of [...listeners]) fn(Object.assign(new Error('owner cancelled'), { name: 'AbortError' })) },
    sleep: ms => new Promise(resolve => {
      const end = sim.now() + ms
      const tick = () => { if (sim.now() >= end) { bot.off('physicsTick', tick); resolve() } }
      bot.on('physicsTick', tick)
    })
  }
  return ctx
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

// the villager trader as brain/villagers/index.js wires it in production: gotoNear is the navigator's (api.gotoNear = api.nav.gotoNear) and
// tryGoto is join.js's (every option, escalate: false included, reaches nav.goto); `wiring: 'util'` is brain/index.js's fallback
// (brain/util.js gotoNear over the same tryGoto). `lib` swaps in a mutant of brain/villagers/trade.js.
function makeTrader({ sim, bot, nav, dir, ctx, wiring = 'nav', lib = require('../brain/villagers/trade'), log }) {
  const tryGoto = (goal, label, ms = 45000, opts = {}) => nav.goto(goal, { label, ms, ...opts })
  const gotoNear = wiring === 'nav' ? (o) => nav.gotoNear(o) : (o) => util.gotoNear({ bot, goals, tryGoto, stop: () => nav.stop(), ...o })
  const file = path.join(dir, 'villagers-state.json')                  // one bot, one memory of the villagers it met, whichever wiring
  const state = villagerStore.load(file)
  const config = { ...villagerConfig, budget: { ...villagerConfig.budget }, sell: { ...villagerConfig.sell } }
  return lib({ bot, say: () => {}, gotoNear, tryGoto, goals, safehand: makeSafehand({ bot }), stopNav: () => nav.stop(), canSee: (e) => losLib.canSee(bot, e),
    config, state, save: () => villagerStore.save(file, state, () => Date.now()), now: () => Date.now(), log: log || (() => {}) })
}

// run `fn` (a promise-returning job) while the world ticks, up to maxTicks
async function drive(sim, fn, maxTicks, logs = []) {
  let done = false, value, error
  const startTick = sim.ticks
  Promise.resolve().then(fn).then(result => { value = result }, err => { error = err }).finally(() => { done = true })
  await sim.run(() => done, maxTicks)
  assert.ok(done, 'the job did not finish within ' + maxTicks + ' ticks: ' + logs.slice(-8).join(' | '))
  if (error) throw error
  return { value, ticks: sim.ticks - startTick }
}

// ---------------------------------------------------------------- scenario 1: trading to kit ----------------------------------------------------------------
// One rock chamber (feet y 64, stone floor y 63, ceiling y 67):
//   warehouse bay  x 0..5    WA (carrots, emeralds: none) and WB (bread, torches, cobblestone); the order chest and the kit chest
//   wall           x 6       one doorway at z 0 (2 tall)
//   trading hall   x 7..17   two stalls on the east rock wall, each one villager in a 1x1 cell with plank sides and its workstation,
//                            behind a 1-block oak counter: the farmer at 17,-4 (composter), the toolsmith at 17,3 (smithing table)
const S1 = { WA: [1, 64, -5], WB: [1, 64, 5], ORDER: [4, 64, -6], KIT: [4, 64, 6] }
const FARMER = 900078, TOOLSMITH = 900077
const KEEP1 = { carrot: 32, emerald: 2, bread: 8, torch: 16, cobblestone: 16 }
const OWN1 = { bread: 6, carrot: 10, emerald: 1, stone_pickaxe: 1 }
const ORDER_CFG = { orderChest: S1.ORDER, item: 'iron_pickaxe', level: 1, maxEach: 8, budget: 16, sellCrop: 'carrot', sellMax: 24 }
const KIT_CFG = { kitChest: S1.KIT, loadout: [{ item: 'bread', count: 16 }, { item: 'iron_pickaxe', count: 1 }, { item: 'torch', count: 32 }, { item: 'cobblestone', count: 64 }] }
const ITEMS1 = ['carrot', 'emerald', 'iron_pickaxe', 'bread', 'torch', 'cobblestone', 'stone_pickaxe']

function stall(sim, x, z, workstation, side) {
  for (const dz of [-1, 1]) for (const y of [64, 65]) sim.set(x, y, z + dz, 'spruce_planks')
  sim.set(x, 64, z + side, workstation)
  sim.set(x - 1, 64, z, 'oak_planks')                                   // the counter
}
function buildHall(sim) {
  sim.fill(-2, 60, -8, 20, 68, 8, 'stone')
  const carve = (x0, x1, z0, z1, y1 = 66) => { for (let x = x0; x <= x1; x++) for (let y = 64; y <= y1; y++) for (let z = z0; z <= z1; z++) sim.clear(x, y, z) }
  carve(0, 5, -6, 6)
  carve(6, 6, 0, 0, 65)
  carve(7, 17, -6, 6)
  stall(sim, 17, -4, 'composter', -1)
  stall(sim, 17, 3, 'smithing_table', -1)
  sim.set(...S1.WA, 'chest', { facing: 'south', type: 'single', waterlogged: false })
  sim.set(...S1.WB, 'chest', { facing: 'north', type: 'single', waterlogged: false })
  sim.set(...S1.ORDER, 'chest', { facing: 'south', type: 'single', waterlogged: false })
  sim.set(...S1.KIT, 'chest', { facing: 'north', type: 'single', waterlogged: false })
}

test('scenario 1: from 0 emeralds, warehouse carrots are sold to a farmer behind a counter, the emeralds buy an iron pickaxe from a toolsmith, and the expedition kit is packed with it, on real physics', async context => {
  const dir = tmpDir(context, 'trading-physics-')
  // the production navigator default: a go-to the plain planner cannot solve escalates (digs, bridges, pillars) unless the job says escalate: false
  const lab = await rig({ make: makeLab, pos: [12.5, 64, 0.5], bounds: { x0: -2, x1: 20, y0: 58, y1: 70, z0: -8, z1: 8 }, inv: OWN1 }, buildHall, { config: { escalate: true } })
  context.after(() => lab.close())
  const { sim, bot, nav } = lab
  virtualTime(context, sim, bot)
  const chests = makeChests([[S1.WA, stacksOf({ carrot: 220 })], [S1.WB, stacksOf({ bread: 40, torch: 94, cobblestone: 148 })], [S1.ORDER, []], [S1.KIT, []]])
  chests.install(sim, bot)
  const farmer = villager(FARMER, [17.5, 64, -3.5], 5, [offer('carrot', 22, 'emerald', 16)])
  const toolsmith = villager(TOOLSMITH, [17.5, 64, 3.5], 13, [offer('emerald', 6, 'iron_pickaxe', 3)])
  const flows = installVillagers(sim, bot, [farmer, toolsmith])
  const walks = recordWalks(sim, nav)
  const logs = []
  const api = { nav: { nav, reach: nav.reach, goto: (goal, opts) => nav.goto(goal, opts) }, say() {}, statePath: file => path.join(dir, file), log(tag, msg) { logs.push(sim.ticks + ' ' + tag + ' ' + msg) } }
  const skills = makeSkills({ bot, api, log: api.log })
  quietSkills(bot)
  const ctx = taskCtx(bot, sim)
  skills.ctx = ctx
  const steps = stepLog(sim, bot)
  const book = openBook(path.join(dir, 'shared', 'warehouse-book.json'), { now: () => Date.now() })
  const trader = makeTrader({ sim, bot, nav, dir, ctx, log: m => logs.push(sim.ticks + ' trader ' + m) })
  const market = makeMarket({ trader, ctx, log: m => logs.push(sim.ticks + ' market ' + m) })
  const io = () => makeIo({ bot, S: skills, ctx })
  const W = [S1.WA, S1.WB]
  const total = (name) => Object.values(S1).reduce((sum, pos) => sum + chests.held(pos, name), 0) + sim.count(name)
  const census = () => Object.fromEntries(ITEMS1.map(item => [item, total(item)]))
  // Walter says "find villagers" while the bot stands in the hall: both are seen (profession and all); nothing is known of their offers yet
  const seen = trader.survey()
  assert.deepEqual(seen.filter(v => v.visible).map(v => [v.id, v.profession]).sort(), [[TOOLSMITH, 'toolsmith'], [FARMER, 'farmer']].sort())
  const before = census()
  assert.deepEqual([before.emerald, chests.held(S1.WA, 'emerald'), chests.held(S1.WB, 'emerald')], [1, 0, 0], 'no emerald in the warehouse: the only one is the bot\'s own')

  // ---- the trade order: sell spare carrots, bank the emeralds, buy the pickaxe, deliver it ----
  const orderState = {}
  ORDER.openRequest(orderState, 'start', () => Date.now())
  const order = await drive(sim, () => skills.withCtx(ctx, () => ORDER.runOrder(io(), market, ORDER_CFG, orderState,
    { book, by: bot.username, source: { warehouse: W, keep: KEEP1 }, save: () => {}, log: m => logs.push(sim.ticks + ' order ' + m), now: () => Date.now() })), 40000, logs)
  assert.equal(order.value.status, 'stocked', order.value.why + ' | ' + logs.slice(-12).join(' | '))
  const rec = order.value.record
  // 8 sales of 22 carrots: 6 emeralds for the pickaxe and 2 to fill the emerald reserve first; all 8 banked, 6 taken back above the reserve
  assert.deepEqual([rec.sold, rec.earned, rec.deposited, rec.taken, rec.paid, rec.bought, rec.delivered, rec.lost, rec.goodsLost, rec.proceedsLost], [176, 8, 8, 6 + 176, 6, 1, 1, 0, 0, 0], JSON.stringify(rec))
  assert.deepEqual([flows.in.carrot, flows.out.emerald, flows.in.emerald, flows.out.iron_pickaxe], [176, 8, 6, 1], 'what crossed the counters')
  // the farmer was paid in carrots before the toolsmith was paid in emeralds
  const firstSale = flows.trades.findIndex(t => t[0] === FARMER), firstBuy = flows.trades.findIndex(t => t[0] === TOOLSMITH)
  assert.ok(firstSale >= 0 && firstBuy > firstSale, JSON.stringify(flows.trades))
  assert.deepEqual([chests.held(S1.ORDER, 'iron_pickaxe'), chests.held(S1.WA, 'emerald'), chests.held(S1.WA, 'carrot')], [1, 2, 220 - 176])
  assert.deepEqual(sim.inv(), OWN1, 'the bot\'s own carrots and emerald were never sold or spent')
  assert.deepEqual(book.active(), [])
  // the trade windows: every open in reach (3.4) with a clear ray over the counter, never refused
  assert.deepEqual(flows.refusals, [])
  assert.ok(flows.opens.length >= 4 && flows.opens.every(o => o.distance <= VILLAGER_REACH), JSON.stringify(flows.opens))
  assert.deepEqual([...new Set(flows.opens.map(o => o.villager))].sort(), [TOOLSMITH, FARMER].sort())
  const traded = playedFairly(sim, walks, steps)
  const orderOpens = chests.opens.length, orderWalks = walks.length

  // ---- the expedition kit, packed from the warehouse and the order chest ----
  const kitState = {}
  KITS.openRequest(kitState, 'start', () => Date.now())
  const kit = await drive(sim, () => skills.withCtx(ctx, () => KITS.runKit(io(), KIT_CFG, kitState,
    { book, by: bot.username, source: { warehouse: [...W, S1.ORDER], keep: KEEP1 }, now: () => Date.now(), log: m => logs.push(sim.ticks + ' kit ' + m) })), 20000, logs)
  assert.equal(kit.value.status, 'ready', kit.value.why)
  assert.deepEqual(['bread', 'iron_pickaxe', 'torch', 'cobblestone'].map(item => chests.held(S1.KIT, item)), [16, 1, 32, 64])
  assert.equal(chests.held(S1.ORDER, 'iron_pickaxe'), 0, 'the bought pickaxe went into the kit')
  // reserves held: carrots 44 >= 32, emeralds 2, bread 24, torches 62, cobblestone 84
  for (const [item, keep] of Object.entries(KEEP1)) assert.ok(chests.held(S1.WA, item) + chests.held(S1.WB, item) >= keep, `${item} reserve ${keep}`)
  assert.deepEqual(sim.inv(), OWN1)
  assert.deepEqual(book.active(), [])
  assert.ok(book.holds().every(hold => hold.state === 'closed'), JSON.stringify(book.holds().filter(hold => hold.state !== 'closed')))
  // conservation: chests + bag = before + what the villagers paid out - what they took in
  const after = census()
  for (const item of ITEMS1) assert.equal(after[item], before[item] + (flows.out[item] || 0) - (flows.in[item] || 0), item + ' conserved')
  assert.deepEqual(chests.refusals, [])
  assert.ok(chests.opens.every(o => o.distance <= REACH))
  const packed = playedFairly(sim, walks, steps)
  assert.ok(walks.every(walk => walk.ok), JSON.stringify(walks.filter(walk => !walk.ok)))
  context.diagnostic(`scenario 1 order ${JSON.stringify({ ticks: order.ticks, opens: orderOpens, villagerOpens: flows.opens.length, trades: flows.trades.length, ...traded })}`)
  context.diagnostic(`scenario 1 kit ${JSON.stringify({ ticks: kit.ticks, opens: chests.opens.length - orderOpens, walks: walks.length - orderWalks, ...packed })}`)
})

// ---------------------------------------------------------------- scenario 2: walled-off work, production escalate: true ----------------------------------------------------------------
// Rock from y 60 to 68. The bot's room x 0..10, z -3..3 (feet y 64), a food plot in it (dirt x 2..4, z -2..0 at y 63, water at 3,63,-1).
//   the stall   x 12..14, z -1..1: a toolsmith at 13.5, 64, 0.5, open to the room through x 11 until a player walls it with cobblestone (x 11, y 64..65)
//   the closet  x 6..8, z 5..7: the food plot chest at 7, 64, 7, behind a player's cobblestone wall at z 4 (x 6..8, y 64..65)
// Every walk target (the villager's stand cells, GoalNear 3 of the chest) lies only beyond a cobblestone wall: the plain planner finds no path,
// and only an escalating go-to (brain/nav/reach.js: dig, bridge, pillar) could get there, by digging through the player's wall.
const STALL_WALL = [[11, 64, -1], [11, 65, -1], [11, 64, 0], [11, 65, 0], [11, 64, 1], [11, 65, 1]]
const CLOSET_WALL = [[6, 64, 4], [6, 65, 4], [7, 64, 4], [7, 65, 4], [8, 64, 4], [8, 65, 4]]
const PLOT_CHEST = [7, 64, 7]
const SMITH = 900091
const OWN2 = { bread: 6, stone_pickaxe: 1, iron_hoe: 1, emerald: 12 }

function buildWalled(sim) {
  sim.fill(-2, 60, -6, 18, 68, 9, 'stone')
  const carve = (x0, x1, z0, z1) => { for (let x = x0; x <= x1; x++) for (let y = 64; y <= 66; y++) for (let z = z0; z <= z1; z++) sim.clear(x, y, z) }
  carve(0, 10, -3, 3)
  carve(12, 14, -1, 1)
  carve(6, 8, 5, 7)
  sim.fill(2, 63, -2, 4, 63, 0, 'dirt')
  sim.set(3, 63, -1, 'water', { level: 0 })
  for (const cell of CLOSET_WALL) sim.set(...cell, 'cobblestone')
  sim.set(...PLOT_CHEST, 'chest', { facing: 'north', type: 'single', waterlogged: false })
}

async function walled(context, { startOpen = true } = {}) {
  const dir = tmpDir(context, 'walled-physics-')
  const lab = await rig({ make: makeLab, pos: [5.5, 64, 0.5], bounds: { x0: -2, x1: 18, y0: 58, y1: 70, z0: -6, z1: 9 }, inv: OWN2 }, buildWalled, { config: { escalate: true } })
  context.after(() => lab.close())
  const { sim, bot, nav } = lab
  assert.equal(nav.cfg.escalate, true, 'the production default: a go-to the plain planner cannot solve escalates unless told not to')
  virtualTime(context, sim, bot)
  const chests = makeChests([[PLOT_CHEST, stacksOf({ carrot: 20 })]])
  chests.install(sim, bot)
  const smith = villager(SMITH, [13.5, 64, 0.5], 13, [offer('emerald', 6, 'iron_pickaxe', 3)])
  const flows = installVillagers(sim, bot, [smith])
  // the stall is open: the bot sees the toolsmith once ("find villagers"); then a player walls the stall off with cobblestone
  if (startOpen) for (const cell of STALL_WALL) sim.clear(...cell)
  const walks = recordWalks(sim, nav)
  const steps = stepLog(sim, bot)
  const ctx = taskCtx(bot, sim)
  const logs = []
  const wallUp = () => { for (const cell of STALL_WALL) put(sim, [bot], cell, 'cobblestone') }
  const intact = (cells) => cells.every(cell => sim.blockName(...cell) === 'cobblestone')
  return { dir, lab, sim, bot, nav, chests, smith, flows, walks, steps, ctx, logs, wallUp, intact }
}

// the trader asked for the toolsmith's offers (the trade order's market.observe), after the stall was walled off
async function observeWalledStall(w, opts = {}) {
  const trader = makeTrader({ sim: w.sim, bot: w.bot, nav: w.nav, dir: w.dir, ctx: w.ctx, log: m => w.logs.push(w.sim.ticks + ' trader ' + m), ...opts })
  if (!w.walledUp) {
    const seen = trader.survey()
    assert.deepEqual(seen.map(v => [v.id, v.visible, v.profession]), [[SMITH, true, 'toolsmith']], 'the stall was open when the bot looked')
    w.wallUp(); w.walledUp = true
  }
  assert.equal(losLib.canSee(w.bot, w.smith), false, 'the wall hides the toolsmith now')
  const market = makeMarket({ trader, ctx: w.ctx })
  return drive(w.sim, () => market.observe('iron_pickaxe'), 6000, w.logs)
}

test('scenario 2a: a villager stall walled off by a player is refused through the production wiring (navigator gotoNear, join.js tryGoto) and the brain/util.js fallback, with nothing dug or placed', async context => {
  const w = await walled(context)
  const { sim, bot, walks, steps, flows } = w
  const bag = sim.inv()
  const viaNav = await observeWalledStall(w)
  assert.deepEqual(viaNav.value.offers, [])
  // the bot gets as close as the wall lets it (within 3.4 of the toolsmith, the wall between): close, but no clear line, and it stops there
  const refused = /^(no clear line of sight to it|I could not get next to it)$/
  assert.equal(viaNav.value.notes.length, 1, JSON.stringify(viaNav.value))
  assert.match(viaNav.value.notes[0], refused)
  assert.ok(walks.length >= 3 && walks.every(walk => walk.at[0] <= 10), JSON.stringify(walks))
  // the util fallback (brain/index.js when no nav module is loaded): brain/util.js gotoNear over the same join.js tryGoto
  const viaUtil = await observeWalledStall(w, { wiring: 'util' })
  assert.equal(viaUtil.value.notes.length, 1, JSON.stringify(viaUtil.value))
  assert.match(viaUtil.value.notes[0], refused)
  assert.ok(w.intact([...STALL_WALL, ...CLOSET_WALL]), 'the player\'s cobblestone is all still there')
  assert.deepEqual(sim.inv(), bag, 'the bag is unchanged')
  assert.deepEqual([flows.opens, flows.trades], [[], []])
  assert.ok(bot.entity.position.x < 11, String(bot.entity.position))
  assert.equal(w.nav.reach.stats.escalations, 0)
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`scenario 2a ${JSON.stringify({ ticks: viaNav.ticks + viaUtil.ticks, refusalsLogged: flows.refusals.length, ...fair })}`)
})

// the built-in mutation checks: the same production code with `escalate: false` taken out tunnels through the player's wall. If these ever stop
// digging, the escalation is no longer live in this world and scenario 2a proves nothing.
test('scenario 2b (mutation check): brain/villagers/trade.js without escalate: false digs through the player\'s wall to the stall', async context => {
  const w = await walled(context)
  const lib = mutant('../brain/villagers/trade', ', escalate: false', '')
  await observeWalledStall(w, { lib })
  assert.ok(w.sim.dug.some(d => d.name === 'cobblestone' && d.at[0] === 11), JSON.stringify(w.sim.dug))
  assert.ok(w.nav.reach.stats.escalations > 0)
  assert.ok(w.walks.some(walk => walk.escalate !== false))
  context.diagnostic(`scenario 2b trade mutant dug ${JSON.stringify(w.sim.dug.map(d => d.name + '@' + d.at.join(',')))}`)
})

test('scenario 2b (mutation check): brain/util.js gotoNear that drops escalate digs through the player\'s wall to the stall', async context => {
  const w = await walled(context)
  const utilLib = mutant('../brain/util', 'escalate === undefined ? tryGoto(goal, label, ms) : tryGoto(goal, label, ms, { escalate })', 'tryGoto(goal, label, ms)')
  const realGotoNear = util.gotoNear
  util.gotoNear = utilLib.gotoNear
  context.after(() => { util.gotoNear = realGotoNear })
  await observeWalledStall(w, { wiring: 'util' })
  assert.ok(w.sim.dug.some(d => d.name === 'cobblestone' && d.at[0] === 11), JSON.stringify(w.sim.dug))
})

// the food plot (brain/foodplot/engine.js) needs seeds from its chest; the chest's closet was walled off by a player
async function runPlot(w, lib = require('../brain/foodplot/engine')) {
  const { sim, bot, nav, ctx, logs } = w
  // light is not simulated by the lab: the chamber counts as torch-lit (a dark cell is never farmed)
  const blockAt = bot.blockAt
  bot.blockAt = (p) => { const b = blockAt(p); if (b) b.light = 15; return b }
  const stateStore = require('../brain/foodplot/state')
  const file = path.join(w.dir, 'foodplot-state.json')
  const state = stateStore.load(file)
  const tryGoto = (goal, label, ms = 45000, opts = {}) => nav.goto(goal, { label, ms, ...opts })      // join.js tryGoto: api.tryGoto
  const said = []
  const engine = lib({ bot, say: t => said.push(t), goals, tryGoto, safehand: makeSafehand({ bot }), stopNav: () => nav.stop(), canSee: (t) => losLib.canSee(bot, t),
    config: { ...require('../brain/foodplot/config.json') }, state, save: () => stateStore.save(file, state, () => Date.now()), rulesFn: () => null, now: () => Date.now(), log: m => logs.push(sim.ticks + ' plot ' + m) })
  const defined = engine.define({ x1: 2, z1: -2, x2: 4, z2: 0, y: 63 }, { water: { x: 3, z: -1 }, chest: { x: PLOT_CHEST[0], y: PLOT_CHEST[1], z: PLOT_CHEST[2] } })
  assert.ok(defined.ok && defined.capacity > 0, JSON.stringify(defined))
  const run = await drive(sim, () => engine.run(ctx, { manual: true }), 6000, logs)
  return { run, engine, state, said }
}

test('scenario 2c: the food plot chest behind a player\'s cobblestone wall is refused, nothing dug or placed, the plot asks for carrots', async context => {
  const w = await walled(context)
  const { sim, walks, steps, chests } = w
  const bag = sim.inv()
  const { run, state, said } = await runPlot(w)
  assert.equal(run.value.status, 'done')
  // within 4.6 of the chest but with the wall between: the line-of-sight step looks for a viewpoint (plain walks only) and gives up
  assert.ok(w.logs.some(line => /I could not reach the food plot chest|I cannot get a clear line to the food plot chest/.test(line)), w.logs.join(' | '))
  assert.deepEqual(state.lastResult.needs, ['carrots'], JSON.stringify(state.lastResult))
  assert.ok(said.some(t => /needs carrots/.test(t)), said.join(' | '))
  assert.equal(chests.held(PLOT_CHEST, 'carrot'), 20)
  assert.deepEqual(chests.opens, [])
  assert.ok(w.intact(CLOSET_WALL))
  assert.deepEqual(sim.inv(), bag)
  assert.equal(w.nav.reach.stats.escalations, 0)
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`scenario 2c ${JSON.stringify({ ticks: run.ticks, ...fair })}`)
})

test('scenario 2c (mutation check): brain/foodplot/engine.js walking with an escalating tryGoto digs through the closet wall', async context => {
  const w = await walled(context)
  // After #808 also enforced escalate: false in brain/routines/move.js, strip both layers to prove the lab catches an escalating walk.
  const lib = mutant('../brain/foodplot/engine', 'makeMover({ bot, goals, tryGoto: plainGoto, safehand, stopNav })', 'makeMover({ bot, goals, tryGoto: (g, l, ms, o) => tryGoto(g, l, ms, { ...(o || {}), escalate: true }), safehand, stopNav })')
  await runPlot(w, lib)
  assert.ok(w.sim.dug.some(d => d.name === 'cobblestone' && d.at[2] === 4), JSON.stringify(w.sim.dug))
})

// brain/nav/index.js's tryGoto (api.nav.tryGoto: brain/mining's walks) with the real nav module registered on the lab bot
test('scenario 2d: the nav module\'s tryGoto keeps escalate: false (a plain walk to the walled stall fails, nothing dug); the same call without it digs', async context => {
  const dir = tmpDir(context, 'navmodule-physics-')
  fs.mkdirSync(path.join(dir, 'state'))
  const sim = makeLab({ pos: [5.5, 64, 0.5], bounds: { x0: -2, x1: 18, y0: 58, y1: 70, z0: -6, z1: 9 }, inv: OWN2 })
  buildWalled(sim)
  for (const cell of STALL_WALL) sim.set(...cell, 'cobblestone')
  legacyMovements(sim.bot)
  await sim.settle(10)
  const { Scheduler, PRIORITY } = require('../brain/scheduler')
  const EventEmitter = require('node:events')
  const register = require('../brain/nav')
  const api = {
    bot: sim.bot, PRIORITY, scheduler: new Scheduler({ stateFile: path.join(dir, 'state', 'scheduler.json'), now: () => Date.now() }), goals, safehand: makeSafehand({ bot: sim.bot }),
    ownerName: 'OGWO', dir, now: () => sim.now(), say: () => {}, log: () => {}, statePath: (f) => path.join(dir, 'state', f), events: new EventEmitter(),
    stopNav: () => sim.bot.pathfinder.setGoal(null), tryGoto: async () => ({ ok: false }), canSee: (t) => losLib.canSee(sim.bot, t),
    xaero: { listWorlds: () => [], waypoints: () => [], openMap: () => null }, commands: { add: () => true, dispatch: () => false }
  }
  const handle = register(api)
  handle.start()
  context.after(() => { handle.stop(); sim.dispose() })
  virtualTime(context, sim, sim.bot)
  assert.equal(handle.nav.cfg.escalate, true)
  const goal = new goals.GoalNear(13, 64, 0, 1)
  const plain = await drive(sim, () => handle.tryGoto(goal, 'the walled stall', 20000, { escalate: false }), 3000)
  assert.equal(plain.value.ok, false, JSON.stringify(plain.value))
  assert.deepEqual([sim.dug, sim.placed], [[], []], 'escalate: false reached nav.goto: nothing dug or placed')
  assert.equal(handle.nav.reach.stats.escalations, 0)
  assert.ok(STALL_WALL.every(cell => sim.blockName(...cell) === 'cobblestone'))
  // control: the module's default (no options) is the escalating go-to, and here it tunnels through the player's wall
  await drive(sim, () => handle.tryGoto(goal, 'the walled stall', 20000), 6000)
  assert.ok(sim.dug.some(d => d.name === 'cobblestone' && d.at[0] === 11), JSON.stringify(sim.dug))
  context.diagnostic(`scenario 2d ${JSON.stringify({ plainTicks: plain.ticks, controlDug: sim.dug.length })}`)
})

// ---------------------------------------------------------------- scenario 3: two bots, one world, one corridor ----------------------------------------------------------------
// Rock from y 60 to 68, feet at y 64:
//   west room  x 0..6, z -4..4    warehouse WW (bread, torches) and the cobblestone consumer CW (restock target)
//   corridor   x 7..16, z 0       1 wide, 2 tall: the only way between the rooms
//   east room  x 17..23, z -4..4  warehouse WE (cobblestone), the expedition kit chest KE, the bread consumer CE (restock target)
// ozo starts in the west room, smeo in the east room. Both run the real coordination loop (brain/coord/engine.js runCoord over
// brain/coord/jobs.js: the kits and restock jobs, i.e. runKit and runRestock over the real makeIo and body skills) against ONE plan file and
// ONE warehouse book file. The kit needs bread and torches from the west and cobblestone from the east; each consumer needs the other side's
// stock, so whoever works what, cargo crosses the corridor both ways.
const S3 = { WW: [1, 64, -4], CW: [5, 64, 4], WE: [22, 64, -4], KE: [22, 64, 4], CE: [18, 64, 4] }
const KEEP3 = { bread: 8, torch: 16, cobblestone: 16 }
const LOADOUT3 = [{ item: 'bread', count: 16 }, { item: 'torch', count: 32 }, { item: 'cobblestone', count: 32 }]
const OWN3 = { bread: 5, stone_pickaxe: 1 }
const ITEMS3 = ['bread', 'torch', 'cobblestone', 'stone_pickaxe']
const CORRIDOR = { x0: 7, x1: 16, z: 0 }
const inCorridor = (p) => p.x >= CORRIDOR.x0 && p.x < CORRIDOR.x1 + 1 && Math.floor(p.z) === CORRIDOR.z

function buildTwoRooms(sim) {
  sim.fill(-2, 60, -6, 25, 68, 6, 'stone')
  const carve = (x0, x1, z0, z1, y1 = 66) => { for (let x = x0; x <= x1; x++) for (let y = 64; y <= y1; y++) for (let z = z0; z <= z1; z++) sim.clear(x, y, z) }
  carve(0, 6, -4, 4)
  carve(CORRIDOR.x0, CORRIDOR.x1, CORRIDOR.z, CORRIDOR.z, 65)
  carve(17, 23, -4, 4)
  for (const pos of Object.values(S3)) sim.set(...pos, 'chest', { facing: pos[2] < 0 ? 'south' : 'north', type: 'single', waterlogged: false })
}

// smeo's lab reads and changes ozo's blocks: one world, two bodies, two pathfinders, two physics engines
function shareWorld(owner, guest) {
  guest.bot.blockAt = owner.bot.blockAt
  guest.set = owner.set; guest.clear = owner.clear; guest.fill = owner.fill
  guest.bot.findBlocks = owner.bot.findBlocks
}

async function twoBots(context, { stock = { bread: 40, torch: 48, cobblestone: 80 } } = {}) {
  const dir = tmpDir(context, 'two-bots-physics-')
  const bounds = { x0: -2, x1: 25, y0: 58, y1: 70, z0: -6, z1: 6 }
  const A = await rig({ make: makeLab, pos: [3.5, 64, 0.5], bounds, inv: OWN3 }, buildTwoRooms, { config: { escalate: true } })
  let owner = A.sim
  const B = await rig({ make: (o) => { const s = makeLab(o); shareWorld(owner, s); return s }, pos: [20.5, 64, 0.5], bounds, inv: OWN3 }, () => {}, { config: { escalate: true } })
  // smeo's sim installed the pathfinder clock last: close it first, so ozo's close puts the real clock back
  context.after(() => { B.close(); A.close() })
  const bots = { ozo: A, smeo: B }
  A.bot.username = A.bot.entity.username = 'ozo'
  B.bot.username = B.bot.entity.username = 'smeo'
  B.bot.entity.id = 2
  // each body sees the other as a player entity (the pathfinder prices cells another entity stands in)
  for (const [me, other] of [[A, B], [B, A]]) { other.bot.entity.name = 'player'; me.bot.entities[other.bot.entity.id] = other.bot.entity }
  virtualTime(context, A.sim, A.bot)
  const chests = makeChests([[S3.WW, stacksOf({ bread: stock.bread, torch: stock.torch })], [S3.WE, stacksOf({ cobblestone: stock.cobblestone })], [S3.CW, []], [S3.KE, []], [S3.CE, []]])
  const shared = { planFile: path.join(dir, 'shared', 'settlement-plan.json'), bookFile: path.join(dir, 'shared', 'warehouse-book.json') }
  const { openPlan } = require('../brain/coord/plan')
  const { runCoord } = require('../brain/coord/engine')
  const { makeJobs } = require('../brain/coord/jobs')
  const plan = openPlan(shared.planFile, { now: () => Date.now() })
  const book = openBook(shared.bookFile, { now: () => Date.now() })
  const logs = []
  for (const [by, lab] of Object.entries(bots)) {
    const { sim, bot, nav } = lab
    chests.install(sim, bot, by)
    lab.walks = recordWalks(sim, nav, [], by)
    lab.steps = stepLog(sim, bot)
    const home = path.join(dir, by)
    fs.mkdirSync(home, { recursive: true })
    const api = { nav: { nav, reach: nav.reach, goto: (goal, opts) => nav.goto(goal, opts) }, say() {}, statePath: file => path.join(home, file), log(tag, msg) { logs.push(`${sim.ticks} ${by} ${tag} ${msg}`) } }
    lab.skills = makeSkills({ bot, api, log: api.log })
    quietSkills(bot)
    lab.state = { jobs: {} }
    // each start of the loop is a scheduler task with its own context (a user stop aborts that one)
    lab.start = () => {
      const ctx = taskCtx(bot, sim)
      lab.skills.ctx = ctx
      const body = { ...makeIo({ bot, S: lab.skills, ctx }), inZone: () => true, danger: () => null }
      const jobs = makeJobs({ ioFor: () => body, marketFor: () => null, state: lab.state.jobs, save: () => {}, log: m => logs.push(`${sim.ticks} ${by} ${m}`), book, by, now: () => Date.now() })
      lab.run = { ctx, done: false }
      lab.skills.withCtx(ctx, () => runCoord(body, plan, { by, jobs, now: () => Date.now(), maxBatches: 6, log: m => logs.push(`${sim.ticks} ${by} coord ${m}`) }))
        .then(v => { lab.run.value = v }, e => { lab.run.error = e }).finally(() => { lab.run.done = true })
      return lab.run
    }
  }
  plan.setTarget({ job: 'kits', item: 'kit', chest: S3.KE, level: LOADOUT3.reduce((a, l) => a + l.count, 0), priority: 2, params: { loadout: LOADOUT3, warehouse: [S3.WW, S3.WE], keep: KEEP3 } }, 'walter')
  plan.setTarget({ job: 'restock', item: 'bread', chest: S3.CE, level: 16, priority: 1, params: { warehouse: [S3.WW, S3.WE], keep: KEEP3.bread } }, 'walter')
  plan.setTarget({ job: 'restock', item: 'cobblestone', chest: S3.CW, level: 32, priority: 1, params: { warehouse: [S3.WW, S3.WE], keep: KEEP3.cobblestone } }, 'walter')

  // one shared clock: both bodies step once per tick, ozo first (its tick fires the virtual timers)
  const traffic = { both: 0, opposite: 0, crossings: { ozo: [], smeo: [] } }
  const side = { ozo: null, smeo: null }
  async function run(pred, maxTicks) {
    for (let i = 0; i < maxTicks; i++) {
      A.sim.tick(); B.sim.tick()
      await new Promise(r => setImmediate(r))
      const pa = A.bot.entity.position, pb = B.bot.entity.position
      if (inCorridor(pa) && inCorridor(pb)) {
        traffic.both++
        if (Math.sign(A.bot.entity.velocity.x) * Math.sign(B.bot.entity.velocity.x) < 0) traffic.opposite++
      }
      for (const [by, lab] of Object.entries(bots)) {
        const x = lab.bot.entity.position.x, now = x < CORRIDOR.x0 ? 'west' : x >= CORRIDOR.x1 + 1 ? 'east' : side[by]
        if (side[by] && now !== side[by]) traffic.crossings[by].push({ to: now, tick: A.sim.ticks })
        side[by] = now
      }
      if (pred()) return { ok: true, ticks: i + 1 }
    }
    return { ok: false, ticks: maxTicks }
  }
  // warehouse reserves: checked at every withdrawal
  const breaches = []
  for (const [by, lab] of Object.entries(bots)) {
    const open = lab.bot.openContainer
    lab.bot.openContainer = async (block) => {
      const win = await open(block)
      const withdraw = win.withdraw
      win.withdraw = async (type, meta, count) => {
        await withdraw.call(win, type, meta, count)
        const item = mcData.items[type].name
        const left = chests.held(S3.WW, item) + chests.held(S3.WE, item)
        if (KEEP3[item] && [S3.WW, S3.WE].some(p => key(block.position) === p.join(',')) && left < KEEP3[item]) breaches.push({ by, item, left })
      }
      return win
    }
  }
  const total = (name) => Object.values(S3).reduce((sum, pos) => sum + chests.held(pos, name), 0) + A.sim.count(name) + B.sim.count(name)
  const census = () => Object.fromEntries(ITEMS3.map(item => [item, total(item)]))
  return { dir, A, B, bots, chests, plan, book, logs, run, traffic, breaches, census }
}

function settled(t) {
  const { chests } = t
  assert.deepEqual(LOADOUT3.map(l => chests.held(S3.KE, l.item)), LOADOUT3.map(l => l.count), 'the kit is packed')
  assert.equal(chests.held(S3.CE, 'bread'), 16)
  assert.equal(chests.held(S3.CW, 'cobblestone'), 32)
  for (const [item, keep] of Object.entries(KEEP3)) assert.ok(chests.held(S3.WW, item) + chests.held(S3.WE, item) >= keep, `${item} reserve`)
  assert.deepEqual(t.breaches, [], 'no withdrawal below a reserve')
  // no double booking, read from the world: every reservation that was taken got all it promised (two bots promised the same items, the
  // second to the chest would come up short), and none was left untaken except the ones given back at a stop
  const taken = t.book.holds().filter(h => h.takeSeq)
  assert.ok(taken.length > 0 && taken.every(h => h.taken === h.count), JSON.stringify(taken.filter(h => h.taken !== h.count)))
  assert.deepEqual(t.book.holds().filter(h => !h.takeSeq && h.why !== 'interrupted' && h.why !== 'restart').map(h => h.id), [], 'every other reservation was taken')
  assert.deepEqual(t.book.active(), [], 'no reservation left open')
  assert.deepEqual(t.plan.claims(), [], 'no claim left open')
  for (const lab of [t.A, t.B]) assert.deepEqual(lab.sim.inv(), OWN3, `${lab.bot.username}'s own bag`)
  assert.deepEqual(t.chests.refusals, [])
  assert.ok(t.chests.opens.every(o => o.distance <= REACH))
  // claims: one bot per target at a time (closed claims of one target never overlap in time)
  const claims = t.plan.snapshot().claims
  for (const a of claims) for (const b of claims) if (a !== b && a.target === b.target) assert.ok((a.closedAt || Infinity) <= b.at || (b.closedAt || Infinity) <= a.at, JSON.stringify([a, b]))
}

test('scenario 3a: two bots on real physics share one corridor, one plan and one warehouse book; every target is done once, no double booking, no reserve breached, nothing dug, bags and totals intact', async context => {
  const t = await twoBots(context)
  const { A, B, run, traffic } = t
  const before = t.census()
  const ra = A.start(), rb = B.start()
  const r = await run(() => ra.done && rb.done, 30000)
  assert.ok(r.ok, 'deadlock or no end within 30000 ticks: ' + t.logs.slice(-12).join(' | '))
  for (const x of [ra, rb]) if (x.error) throw x.error
  settled(t)
  assert.deepEqual(t.census(), before, 'every item is in a chest or a bag')
  // the work was shared, and the corridor carried both bots, both ways
  const results = [...ra.value.results, ...rb.value.results]
  assert.ok(ra.value.results.length > 0 && rb.value.results.length > 0, JSON.stringify({ ozo: ra.value, smeo: rb.value }))
  for (const by of ['ozo', 'smeo']) assert.ok(traffic.crossings[by].some(c => c.to === 'east') && traffic.crossings[by].some(c => c.to === 'west'), by + ' ' + JSON.stringify(traffic.crossings[by]))
  const fair = { ozo: playedFairly(A.sim, A.walks, A.steps), smeo: playedFairly(B.sim, B.walks, B.steps) }
  context.diagnostic(`scenario 3a ${JSON.stringify({ ticks: r.ticks, results: results.map(x => `${x.target}:${x.status}`), crossings: { ozo: traffic.crossings.ozo.length, smeo: traffic.crossings.smeo.length }, bothInCorridorTicks: traffic.both, oppositeTicks: traffic.opposite, opens: t.chests.opens.length, fair })}`)
})

test('scenario 3b: smeo is stopped mid-corridor carrying cargo; ozo takes the work over and finishes on real physics; smeo, started again, hands its cargo back; nothing lost, nothing open', async context => {
  // bread and torches exactly cover both targets and the reserve: a reservation smeo leaves behind would starve ozo's kit
  const t = await twoBots(context, { stock: { bread: 40, torch: 48, cobblestone: 192 } })
  const { A, B, run } = t
  const before = t.census()
  const cargo = (lab) => ['bread', 'torch', 'cobblestone'].reduce((n, item) => n + lab.sim.count(item) - (OWN3[item] || 0), 0)
  let stopped = null
  // Walter's "stop" to smeo, the first tick it stands in the corridor with warehouse cargo in its bag: the task aborts and the body halts there
  B.bot.on('physicsTick', () => {
    if (stopped || !B.run || B.run.done || !inCorridor(B.bot.entity.position) || cargo(B) <= 0) return
    stopped = { tick: B.sim.ticks, at: B.bot.entity.position.clone(), carrying: Object.fromEntries(['bread', 'torch', 'cobblestone'].map(i => [i, B.sim.count(i) - (OWN3[i] || 0)]).filter(([, n]) => n > 0)) }
    B.run.ctx.abort()
    B.nav.stop()
  })
  const ra = A.start(), rb = B.start()
  const first = await run(() => ra.done && rb.done, 30000)
  assert.ok(first.ok, 'deadlock: ' + t.logs.slice(-12).join(' | '))
  assert.ok(stopped, 'smeo was never in the corridor with cargo')
  assert.equal(rb.error && rb.error.name, 'AbortError', String(rb.error))
  if (ra.error) throw ra.error
  // ozo finished the settlement on its own, walking past smeo in the corridor, on stock smeo had reserved and not taken when it was stopped
  assert.deepEqual(LOADOUT3.map(l => t.chests.held(S3.KE, l.item)), LOADOUT3.map(l => l.count), JSON.stringify(ra.value.results))
  assert.deepEqual([t.chests.held(S3.CE, 'bread'), t.chests.held(S3.CW, 'cobblestone')], [16, 32])
  assert.deepEqual(A.sim.inv(), OWN3)
  assert.ok(t.traffic.crossings.ozo.some(c => c.tick > stopped.tick), 'ozo crossed the corridor after smeo stopped in it')
  // smeo halted where it was stopped (in the 1-wide corridor) and still holds its cargo, booked as carried in the shared book
  assert.ok(inCorridor(B.bot.entity.position), String(B.bot.entity.position))
  assert.ok(B.bot.entity.position.distanceTo(stopped.at) < 1.5, JSON.stringify({ stopped: stopped.at, now: B.bot.entity.position }))
  assert.ok(cargo(B) > 0)
  // what it carries stays booked as carried; what it had reserved for the target and not yet taken went back with the claim (brain/coord
  // job.interrupted), not left held for ten minutes in front of the other bot
  const carried = t.book.active().filter(h => h.by === 'smeo')
  assert.ok(carried.length > 0 && carried.every(h => h.state === 'carried'), JSON.stringify(t.book.active()))
  assert.ok(t.book.holds().some(h => h.by === 'smeo' && h.why === 'interrupted'), JSON.stringify(t.book.holds().filter(h => h.by === 'smeo')))
  assert.deepEqual(t.plan.claims('smeo'), [], 'the interrupted claim was released at once')
  assert.ok(t.logs.some(line => /smeo coord kits:kit@22,64,4: interrupted; gave back 2 reservation/.test(line)), t.logs.filter(line => /interrupted/.test(line)).join(' | '))
  // smeo starts again: it settles what it carries (back to the chests it came from) and has nothing else to do
  const again = B.start()
  const second = await run(() => again.done, 20000)
  assert.ok(second.ok, 'smeo did not settle: ' + t.logs.slice(-12).join(' | '))
  if (again.error) throw again.error
  settled(t)
  assert.deepEqual(t.census(), before, 'every item is in a chest or a bag')
  const fair = { ozo: playedFairly(A.sim, A.walks, A.steps), smeo: playedFairly(B.sim, B.walks, B.steps) }
  context.diagnostic(`scenario 3b ${JSON.stringify({ stoppedAt: stopped.tick, carrying: stopped.carrying, ticks: first.ticks + second.ticks, ozo: ra.value.results.map(x => `${x.target}:${x.status}`), smeoRestart: again.value.results.map(x => `${x.target}:${x.status}`), bothInCorridorTicks: t.traffic.both, fair })}`)
})
