'use strict'
// Coordinator job selection (brain/coord/engine.js) measured on REAL mineflayer-pathfinder + prismarine-physics (tools/ladderlab/world over
// test/nav.helpers): offline, virtual time, no server. Each scenario runs the real coordination loop (runCoord over the real restock and trade
// order jobs, brain/coord/jobs.js, through the real body skills and makeIo) twice in a fresh copy of the same world:
//   before: the selection as it was up to PR #776: rank by priority then target id, and every pass walks back to read every target it already
//           read saturated (the engine with its "read earlier this run" memo cut out by a one-line mutant, and no io.here);
//   after:  the shipped engine: equal priorities nearest chest first (io.here, as brain/coord/index.js wires it), and a target read saturated
//           is not walked back to in the same run while nothing that could change its chest happened.
// and reports ticks, blocks walked, walks (navigator go-tos), chest opens and, for two bots, opposite-direction ticks in a 1-wide corridor.
//   1. one bot, four equal-priority bays along a hall, two already stocked: the before/after sweep;
//   2. two bots (ozo east, smeo west), four equal-priority bays, two per wing, wings joined by a 1-wide corridor: the before/after split;
//   3. priority still beats proximity: a far priority 1 bay is worked before a near priority 0 bay;
//   4. supply.interrupted on real physics: smeo's trade order is stopped the moment it reserves the warehouse's only free emeralds; ozo at
//      once buys the pickaxe from a real toolsmith behind a counter and stocks the order; with the release cut out (a mutant of jobs.js) ozo's
//      batch finds no free emeralds and the order is paused for every bot.
// Model rules (as test/settlement.trading-and-contention-physics.test.js): a chest open beyond 4.5 blocks or without a clear ray from the eye
// is refused (and hangs); a trade window beyond 3.4 blocks from the eye to the villager's middle or without a clear ray is refused (and
// hangs). Any dig or place fails the fairness check; every physics tick moves under 0.35 blocks.
// NOT modelled (unproven on a live server): players do not collide (two bots pass through each other in the corridor), villagers do not
// wander or restock, no server lag; the numbers are this world's, not a promise for every settlement.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const Module = require('node:module')
const { rig, Vec3, mcData, goals } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSkills = require('../brain/autopilot/skills')
const { makeIo } = require('../brain/charcoal')
const { openBook } = require('../brain/warehouse/book')
const { openPlan } = require('../brain/coord/plan')
const makeMarket = require('../brain/supply/market')
const villagerStore = require('../brain/villagers/state')
const villagerConfig = require('../brain/villagers/config.json')
const makeSafehand = require('../brain/safehand')
const losLib = require('../brain/los')

const REACH = 4.5
const VILLAGER_REACH = 3.4
const CHEST_SLOTS = 27
const key = (p) => `${p.x},${p.y},${p.z}`
const nextTickOf = (bot) => new Promise(resolve => bot.once('physicsTick', resolve))

// a copy of a production module with one piece of text changed: the "before" engine and the mutant controls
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
const ENGINE = {
  after: require('../brain/coord/engine'),
  before: mutant('../brain/coord/engine', 'const m = stillSaturated(t, pending)', 'const m = null'),
  // a control for scenario 2: proximity and this bot's own reads, without the other bot's results of this run
  ownReadsOnly: mutant('../brain/coord/engine', 'seen.get(t.id) || fromResults(t)', 'seen.get(t.id)')
}

// ---------------------------------------------------------------- the lab: virtual time, steps, fairness, chests, villagers ----------------------------------------------------------------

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
  return { walked: +walked(steps).toFixed(1), walks: walks.length, maxPhysicsStep: +biggest.toFixed(3) }
}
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
const stacksOf = (contents) => {
  const out = []
  for (const [name, n] of Object.entries(contents)) for (let left = n; left > 0; left -= mcData.itemsByName[name].stackSize) out.push({ name, count: Math.min(mcData.itemsByName[name].stackSize, left) })
  return out
}

// chests shared by every bot: reach 4.5 and a clear ray from the eye, real stack sizes
function makeChests(contents) {
  const chests = new Map()
  for (const [position, stacks] of contents) {
    const slots = Array(CHEST_SLOTS).fill(null)
    stacksOf(stacks).forEach((stack, index) => { slots[index] = { ...stack } })
    chests.set(position.join(','), slots)
  }
  const opens = [], refusals = []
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
          const name = mcData.items[type].name, carried = bot.inventory.items().find(item => item.name === name), max = mcData.itemsByName[name].stackSize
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
  return { install, opens, refusals, held, positions: [...chests.keys()].map(k => k.split(',').map(Number)) }
}

// villagers: reach 3.4 and a clear ray to the villager's middle; every item across the counter counted (shared by both bots)
const offer = (input, price, output, max) => ({ inputItem1: { name: input, count: price }, realPrice: price, outputItem: { name: output, count: 1, enchants: [] }, hasItem2: false, inputItem2: null, tradeDisabled: false, nbTradeUses: 0, maximumNbTradeUses: max })
const villager = (id, at, profession, trades) => ({ id, name: 'villager', type: 'mob', position: new Vec3(...at), velocity: new Vec3(0, 0, 0), height: 1.95, width: 0.6, metadata: [{ villagerType: 'plains', villagerProfession: profession, level: 2 }], trades })
function installVillagers(sim, bot, list, flows) {
  for (const entity of list) bot.entities[entity.id] = entity
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const middle = (entity) => entity.position.offset(0, entity.height / 2, 0)
  const clearRay = (entity) => {
    const from = eye(), offset = middle(entity).minus(from), length = offset.norm()
    return !bot.world.raycast(from, offset.scaled(1 / length), length)
  }
  bot.openVillager = async (entity) => {
    const distance = eye().distanceTo(middle(entity))
    if (distance > VILLAGER_REACH || !clearRay(entity)) {
      flows.refusals.push({ who: bot.username, villager: entity.id, distance: +distance.toFixed(2), tick: sim.ticks })
      return new Promise(() => {})
    }
    await nextTickOf(bot)
    flows.opens.push({ who: bot.username, villager: entity.id, distance: +distance.toFixed(2), tick: sim.ticks })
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
          flows.trades.push([bot.username, entity.id, deal.inputItem1.name, deal.realPrice, deal.outputItem.name, sim.ticks])
          if (deal.maximumNbTradeUses <= deal.nbTradeUses) deal.tradeDisabled = true
        }
      }
    }
  }
}
// the villager trader as brain/villagers/index.js wires it: gotoNear is the navigator's, tryGoto join.js's (every option reaches nav.goto)
function makeTrader({ bot, nav, dir, log }) {
  const tryGoto = (goal, label, ms = 45000, opts = {}) => nav.goto(goal, { label, ms, ...opts })
  const file = path.join(dir, 'villagers-state.json')
  const state = villagerStore.load(file)
  const config = { ...villagerConfig, budget: { ...villagerConfig.budget }, sell: { ...villagerConfig.sell } }
  return require('../brain/villagers/trade')({ bot, say: () => {}, gotoNear: (o) => nav.gotoNear(o), tryGoto, goals, safehand: makeSafehand({ bot }), stopNav: () => nav.stop(),
    canSee: (e) => losLib.canSee(bot, e), config, state, save: () => villagerStore.save(file, state, () => Date.now()), now: () => Date.now(), log })
}

function taskCtx(bot, sim) {
  const listeners = new Set()
  return {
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
// the second bot's lab reads and changes the first one's blocks: one world, two bodies, two pathfinders, two physics engines
function shareWorld(owner, guest) {
  guest.bot.blockAt = owner.bot.blockAt
  guest.set = owner.set; guest.clear = owner.clear; guest.fill = owner.fill
  guest.bot.findBlocks = owner.bot.findBlocks
}
const carve = (sim, x0, x1, z0, z1, y1 = 66) => { for (let x = x0; x <= x1; x++) for (let y = 64; y <= y1; y++) for (let z = z0; z <= z1; z++) sim.clear(x, y, z) }
const chestAt = (sim, pos) => sim.set(...pos, 'chest', { facing: pos[2] < 0 ? 'south' : 'north', type: 'single', waterlogged: false })

// One world with one or two bots (each its own real pathfinder + physics, stepping once per shared tick), one plan file, one book file.
// spec: { build(sim), bounds, chests: [[pos, contents]], bots: { name: [x, y, z] }, own, corridor?: { x0, x1, z }, villagers? }
async function world(context, spec) {
  const dir = tmpDir(context, 'coord-select-')
  const names = Object.keys(spec.bots)
  const labs = {}
  let owner = null
  for (const [i, by] of names.entries()) {
    const lab = await rig({ make: (o) => { const s = makeLab(o); if (owner) shareWorld(owner, s); return s }, pos: spec.bots[by], bounds: spec.bounds, inv: spec.own },
      i === 0 ? (sim) => { spec.build(sim); for (const [pos] of spec.chests) chestAt(sim, pos) } : () => {}, { config: { escalate: true } })
    if (!owner) owner = lab.sim
    lab.bot.username = lab.bot.entity.username = by
    lab.bot.entity.id = i + 1
    labs[by] = lab
  }
  // the later lab installed the pathfinder clock last: close it first, so the first one's close puts the real clock back
  context.after(() => { for (const by of [...names].reverse()) labs[by].close() })
  for (const a of names) for (const b of names) if (a !== b) { labs[b].bot.entity.name = 'player'; labs[a].bot.entities[labs[b].bot.entity.id] = labs[b].bot.entity }
  const first = labs[names[0]]
  virtualTime(context, first.sim, first.bot)
  const chests = makeChests(spec.chests)
  const planFile = path.join(dir, 'shared', 'settlement-plan.json'), bookFile = path.join(dir, 'shared', 'warehouse-book.json')
  const plan = openPlan(planFile, { now: () => Date.now() })
  const book = openBook(bookFile, { now: () => Date.now() })
  const logs = []
  const flows = { in: {}, out: {}, trades: [], opens: [], refusals: [] }
  for (const by of names) {
    const lab = labs[by]
    const { sim, bot, nav } = lab
    chests.install(sim, bot, by)
    if (spec.villagers) installVillagers(sim, bot, spec.villagers, flows)
    lab.walks = recordWalks(sim, nav, [], by)
    lab.steps = stepLog(sim, bot)
    const home = path.join(dir, by)
    fs.mkdirSync(home, { recursive: true })
    const api = { nav: { nav, reach: nav.reach, goto: (goal, opts) => nav.goto(goal, opts) }, say() {}, statePath: file => path.join(home, file), log(tag, msg) { logs.push(`${sim.ticks} ${by} ${tag} ${msg}`) } }
    lab.skills = makeSkills({ bot, api, log: api.log })
    quietSkills(bot)
    lab.state = { jobs: {} }
    lab.trader = spec.villagers ? makeTrader({ bot, nav, dir: home, log: m => logs.push(`${sim.ticks} ${by} trader ${m}`) }) : null
    // Walter says "find villagers" while the bot stands in the hall: it learns who is there (not their offers)
    if (lab.trader) assert.ok(lab.trader.survey().some(v => v.visible), `${by} sees the villagers`)
    // one start of the loop is one scheduler task with its own context. opts: { mode: 'before' | 'after', jobsLib, book, onReserve }
    lab.start = ({ mode = 'after', jobsLib = require('../brain/coord/jobs'), maxBatches = 6, bookOf = book } = {}) => {
      const ctx = taskCtx(bot, sim)
      lab.skills.ctx = ctx
      const body = { ...makeIo({ bot, S: lab.skills, ctx }), inZone: () => true, danger: () => null }
      if (mode !== 'before') body.here = () => bot.entity && bot.entity.position          // as brain/coord/index.js wires it
      const market = lab.trader ? makeMarket({ trader: lab.trader, ctx, log: m => logs.push(`${sim.ticks} ${by} market ${m}`) }) : null
      const jobs = jobsLib.makeJobs({ ioFor: () => body, marketFor: () => market, state: lab.state.jobs, save: () => {}, log: m => logs.push(`${sim.ticks} ${by} ${m}`), book: bookOf, by, now: () => Date.now() })
      lab.run = { ctx, done: false }
      lab.skills.withCtx(ctx, () => ENGINE[mode].runCoord(body, plan, { by, jobs, now: () => Date.now(), maxBatches, log: m => logs.push(`${sim.ticks} ${by} coord ${m}`) }))
        .then(v => { lab.run.value = v }, e => { lab.run.error = e }).finally(() => { lab.run.done = true })
      return lab.run
    }
  }
  // the shared clock: every body steps once per tick, the first one first (its tick fires the virtual timers)
  const traffic = { both: 0, opposite: 0, crossings: Object.fromEntries(names.map(n => [n, []])) }
  const side = {}
  const inCorridor = (p) => spec.corridor && p.x >= spec.corridor.x0 && p.x < spec.corridor.x1 + 1 && Math.floor(p.z) === spec.corridor.z
  async function run(pred, maxTicks) {
    for (let i = 0; i < maxTicks; i++) {
      for (const by of names) labs[by].sim.tick()
      await new Promise(r => setImmediate(r))
      if (spec.corridor && names.length === 2) {
        const [a, b] = names.map(n => labs[n].bot.entity)
        if (inCorridor(a.position) && inCorridor(b.position)) {
          traffic.both++
          if (Math.sign(a.velocity.x) * Math.sign(b.velocity.x) < 0) traffic.opposite++
        }
        for (const by of names) {
          const x = labs[by].bot.entity.position.x, now = x < spec.corridor.x0 ? 'west' : x >= spec.corridor.x1 + 1 ? 'east' : side[by]
          if (side[by] && now !== side[by]) traffic.crossings[by].push({ to: now, tick: first.sim.ticks })
          side[by] = now
        }
      }
      if (pred()) return { ok: true, ticks: i + 1 }
    }
    return { ok: false, ticks: maxTicks }
  }
  const items = [...new Set([...spec.chests.flatMap(([, c]) => Object.keys(c)), ...Object.keys(spec.own), ...(spec.extraItems || [])])]
  const total = (name) => chests.positions.reduce((sum, pos) => sum + chests.held(pos, name), 0) + names.reduce((sum, by) => sum + labs[by].sim.count(name), 0)
  const census = () => Object.fromEntries(items.map(item => [item, total(item)]))
  return { dir, labs, names, chests, plan, planFile, book, bookFile, logs, run, traffic, census, flows, inCorridor }
}

// run every named bot's loop at once (mode, options), until all are done
async function together(w, opts = {}, maxTicks = 40000) {
  const runs = Object.fromEntries(w.names.map(by => [by, w.labs[by].start(opts)]))
  const r = await w.run(() => Object.values(runs).every(x => x.done), maxTicks)
  assert.ok(r.ok, 'deadlock or no end within ' + maxTicks + ' ticks: ' + w.logs.slice(-12).join(' | '))
  for (const x of Object.values(runs)) if (x.error) throw x.error
  return { runs, ticks: r.ticks }
}
// the measured cost of one run, per bot and summed
function costOf(w, ticks) {
  const per = {}
  for (const by of w.names) {
    const lab = w.labs[by]
    per[by] = { ...playedFairly(lab.sim, lab.walks, lab.steps), opens: w.chests.opens.filter(o => o.who === by).length }
    assert.ok(lab.walks.every(walk => walk.ok), JSON.stringify(lab.walks.filter(walk => !walk.ok)))
  }
  const sum = (k) => +w.names.reduce((a, by) => a + per[by][k], 0).toFixed(1)
  assert.deepEqual(w.chests.refusals, [], 'no chest open refused')
  assert.ok(w.chests.opens.every(o => o.distance <= REACH))
  return { ticks, walked: sum('walked'), walks: sum('walks'), opens: sum('opens'), per }
}
const restock = (item, chest, warehouse, priority = 0) => ({ job: 'restock', item, chest, level: 8, priority, params: { warehouse } })

// ---------------------------------------------------------------- 1. one bot, four bays along a hall ----------------------------------------------------------------
// Rock y 60..68, feet y 64; the hall x 0..44, z -3..3. The warehouse chest H at x 22 on the north wall; four bays on the south wall: a (x 2,
// apples, stocked), c (x 12, carrots, stocked), d (x 32, cobblestone, empty), b (x 42, bread, empty). The bot starts at x 40.5 (east). Every
// bay is a restock target of level 8 and priority 0 from H. By id the order is a, b, c, d: a west, b east, c west, d east.
const H1 = { H: [22, 64, -3], a: [2, 64, 3], b: [42, 64, 3], c: [12, 64, 3], d: [32, 64, 3] }
const OWN = { bread: 5, stone_pickaxe: 1 }
const hall = () => ({
  build: (sim) => { sim.fill(-2, 60, -5, 46, 68, 5, 'stone'); carve(sim, 0, 44, -3, 3) },
  bounds: { x0: -2, x1: 46, y0: 58, y1: 70, z0: -5, z1: 5 },
  chests: [[H1.H, { apple: 32, bread: 32, carrot: 32, cobblestone: 64 }], [H1.a, { apple: 8 }], [H1.b, {}], [H1.c, { carrot: 8 }], [H1.d, {}]],
  own: OWN
})
const hallTargets = (plan) => {
  for (const [item, bay] of [['apple', 'a'], ['bread', 'b'], ['carrot', 'c'], ['cobblestone', 'd']]) plan.setTarget(restock(item, H1[bay], [H1.H]), 'walter')
}

async function sweep(context, mode) {
  const w = await world(context, { ...hall(), bots: { ozo: [40.5, 64, 0.5] } })
  hallTargets(w.plan)
  const before = w.census()
  const { runs, ticks } = await together(w, { mode })
  const v = runs.ozo.value
  assert.equal(v.status, 'saturated', JSON.stringify(v))
  for (const [item, bay] of [['apple', 'a'], ['bread', 'b'], ['carrot', 'c'], ['cobblestone', 'd']]) assert.equal(w.chests.held(H1[bay], item), 8, `${item} bay`)
  assert.deepEqual(w.census(), before, 'every item is in a chest or a bag')
  assert.deepEqual(w.labs.ozo.sim.inv(), OWN, 'the bot\'s own bag')
  assert.deepEqual([w.book.active(), w.plan.claims()], [[], []])
  return { results: v.results.map(x => x.target), opensByChest: Object.fromEntries(w.chests.positions.map(p => [p.join(','), w.chests.opens.filter(o => o.chest === p.join(',')).length])), ...costOf(w, ticks) }
}

test('1. one bot, four equal-priority bays: nearest open bay first and no walk back to a bay read saturated, against the old id order with re-walks', async context => {
  const before = await sweep(context, 'before')
  const after = await sweep(context, 'after')
  // both do the same work: the two empty bays, one batch each
  assert.deepEqual(before.results.slice().sort(), after.results.slice().sort())
  assert.deepEqual(after.results, ['restock:bread@42,64,3', 'restock:cobblestone@32,64,3'], 'the nearest open bay first')
  // the old loop read the stocked bay a at every pass (three passes); the new one reads each stocked bay once
  assert.ok(before.opensByChest['2,64,3'] >= 3, JSON.stringify(before.opensByChest))
  assert.equal(after.opensByChest['2,64,3'], 1, JSON.stringify(after.opensByChest))
  assert.equal(after.opensByChest['12,64,3'], 1, JSON.stringify(after.opensByChest))
  for (const k of ['ticks', 'walked', 'walks', 'opens']) assert.ok(after[k] < before[k], `${k}: ${before[k]} -> ${after[k]}`)
  context.diagnostic(`1 sweep before ${JSON.stringify({ ticks: before.ticks, walked: before.walked, walks: before.walks, opens: before.opens, results: before.results })}`)
  context.diagnostic(`1 sweep after  ${JSON.stringify({ ticks: after.ticks, walked: after.walked, walks: after.walks, opens: after.opens, results: after.results })}`)
})

// ---------------------------------------------------------------- 2. two bots, two wings, one corridor ----------------------------------------------------------------
// Rock y 60..68, feet y 64. West wing x 0..8, z -4..4: warehouse WW (apples, carrots), bays W1 (apples) and W2 (carrots). Corridor x 9..18,
// z 0, 1 wide and 2 tall: the only way across. East wing x 19..27: warehouse WE (bread, cobblestone), bays E1 (bread) and E2 (cobblestone).
// Each bay is a restock target of level 8 and priority 0 from its own wing's warehouse. smeo starts in the west wing, ozo in the east. By id
// the order is apple (west), bread (east), carrot (west), cobblestone (east): the old order sends ozo west first and both bots back and forth.
const S2 = { WW: [1, 64, -4], W1: [4, 64, 4], W2: [7, 64, -4], WE: [26, 64, -4], E1: [20, 64, 4], E2: [23, 64, -4] }
const CORRIDOR = { x0: 9, x1: 18, z: 0 }
const wings = () => ({
  build: (sim) => { sim.fill(-2, 60, -6, 29, 68, 6, 'stone'); carve(sim, 0, 8, -4, 4); carve(sim, CORRIDOR.x0, CORRIDOR.x1, CORRIDOR.z, CORRIDOR.z, 65); carve(sim, 19, 27, -4, 4) },
  bounds: { x0: -2, x1: 29, y0: 58, y1: 70, z0: -6, z1: 6 },
  chests: [[S2.WW, { apple: 32, carrot: 32 }], [S2.W1, {}], [S2.W2, {}], [S2.WE, { bread: 32, cobblestone: 64 }], [S2.E1, {}], [S2.E2, {}]],
  corridor: CORRIDOR,
  own: OWN
})
const WING_TARGETS = [['apple', S2.W1, S2.WW], ['bread', S2.E1, S2.WE], ['carrot', S2.W2, S2.WW], ['cobblestone', S2.E2, S2.WE]]

async function split(context, mode) {
  const w = await world(context, { ...wings(), bots: { ozo: [24.5, 64, 0.5], smeo: [3.5, 64, 0.5] } })
  for (const [item, bay, wh] of WING_TARGETS) w.plan.setTarget(restock(item, bay, [wh]), 'walter')
  const before = w.census()
  const { runs, ticks } = await together(w, { mode })
  for (const [item, bay] of WING_TARGETS) assert.equal(w.chests.held(bay, item), 8, `${item} bay`)
  assert.deepEqual(w.census(), before, 'every item is in a chest or a bag')
  for (const by of w.names) assert.deepEqual(w.labs[by].sim.inv(), OWN, `${by}'s own bag`)
  assert.deepEqual([w.book.active(), w.plan.claims()], [[], []])
  // one bot per target at a time; every target worked once (four batches in all, each to the level)
  const claims = w.plan.snapshot().claims
  for (const a of claims) for (const b of claims) if (a !== b && a.target === b.target) assert.ok((a.closedAt || Infinity) <= b.at || (b.closedAt || Infinity) <= a.at, JSON.stringify([a, b]))
  const results = Object.fromEntries(w.names.map(by => [by, runs[by].value.results.map(x => x.target.split(':')[1].split('@')[0])]))
  assert.equal(Object.values(results).flat().length, 4, JSON.stringify(results))
  const crossings = Object.fromEntries(w.names.map(by => [by, w.traffic.crossings[by].length]))
  return { results, crossings, crossingsTotal: crossings.ozo + crossings.smeo, bothInCorridor: w.traffic.both, oppositeTicks: w.traffic.opposite, ...costOf(w, ticks) }
}

test('2. two bots, two wings, one 1-wide corridor: each bot works its own wing and never enters the corridor; the old id order sends both across and back', async context => {
  const before = await split(context, 'before')
  const own = await split(context, 'ownReadsOnly')
  const after = await split(context, 'after')
  for (const [label, x] of [['before', before], ['own reads only', own], ['after', after]]) {
    context.diagnostic(`2 split ${label}: ${JSON.stringify({ ticks: x.ticks, walked: x.walked, walks: x.walks, opens: x.opens, crossings: x.crossings, bothInCorridor: x.bothInCorridor, oppositeTicks: x.oppositeTicks, results: x.results })}`)
  }
  for (const x of [own, after]) assert.deepEqual({ ozo: x.results.ozo.slice().sort(), smeo: x.results.smeo.slice().sort() }, { ozo: ['bread', 'cobblestone'], smeo: ['apple', 'carrot'] }, 'each bot its own wing')
  // the old order: work and reads across the corridor, both bots in it at once
  assert.ok(before.crossingsTotal >= 4 && before.bothInCorridor > 0, JSON.stringify(before))
  // proximity with only its own reads: each bot works its own wing, then both walk across at the same moment to read the other wing's bays
  // the other bot has just stocked: they meet head-on in the 1-wide corridor
  assert.deepEqual(own.crossings, { ozo: 1, smeo: 1 })
  assert.ok(own.oppositeTicks > 0, JSON.stringify(own))
  // with the other bot's results of this run: nobody crosses at all
  assert.deepEqual([after.crossings, after.bothInCorridor, after.oppositeTicks], [{ ozo: 0, smeo: 0 }, 0, 0])
  for (const k of ['ticks', 'walked', 'walks', 'opens']) assert.ok(after[k] < own[k] && own[k] < before[k], `${k}: ${before[k]} -> ${own[k]} -> ${after[k]}`)
})

// ---------------------------------------------------------------- 3. priority beats proximity ----------------------------------------------------------------

test('3. priority before proximity: the far priority 1 bays are read before the near priority 0 bays; then those go nearest first from where the bot stands, ranked again after every walk', async context => {
  const w = await world(context, { ...hall(), bots: { ozo: [40.5, 64, 0.5] } })
  w.plan.setTarget(restock('bread', H1.b, [H1.H], 0), 'walter')            // 2 blocks from the bot
  w.plan.setTarget(restock('cobblestone', H1.d, [H1.H], 0), 'walter')      // 8 blocks from the bot
  w.plan.setTarget(restock('apple', H1.a, [H1.H], 1), 'walter')            // 38 blocks away, stocked
  w.plan.setTarget(restock('carrot', H1.c, [H1.H], 1), 'walter')           // 28 blocks away, stocked
  const { runs, ticks } = await together(w, { mode: 'after' })
  const v = runs.ozo.value
  // a and c (priority 1, stocked) are read first, though far; from bay a at the west end d is nearer than b: ranked once from the start, the
  // bot would have walked back to b first
  const reads = w.chests.opens.map(o => o.chest)
  assert.deepEqual(reads.slice(0, 2), ['12,64,3', '2,64,3'], 'the priority 1 bays are read first (nearest of them first), though both are far: ' + reads.join(' '))
  assert.deepEqual(v.results.map(x => x.target), ['restock:cobblestone@32,64,3', 'restock:bread@42,64,3'], 'then the priority 0 bays, nearest first from where the bot then stands')
  const cost = costOf(w, ticks)
  context.diagnostic(`3 priority ${JSON.stringify({ reads, ticks, walked: cost.walked, opens: cost.opens })}`)
})

test('3b. a far priority 1 bay that needs work is worked before the near priority 0 bay', async context => {
  const spec = hall()
  spec.chests = spec.chests.map(([pos, c]) => [pos, pos === H1.a ? {} : c])               // bay a (apples, 38 blocks away) is empty
  const w = await world(context, { ...spec, bots: { ozo: [40.5, 64, 0.5] } })
  w.plan.setTarget(restock('bread', H1.b, [H1.H], 0), 'walter')
  w.plan.setTarget(restock('apple', H1.a, [H1.H], 1), 'walter')
  const { runs, ticks } = await together(w, { mode: 'after' })
  assert.deepEqual(runs.ozo.value.results.map(x => [x.target, x.after]), [['restock:apple@2,64,3', 8], ['restock:bread@42,64,3', 8]])
  assert.equal(w.chests.opens[0].chest, '2,64,3', 'the first chest the bot walks to is the far priority 1 bay')
  const cost = costOf(w, ticks)
  context.diagnostic(`3b priority ${JSON.stringify({ ticks, walked: cost.walked, opens: cost.opens })}`)
})

// ---------------------------------------------------------------- 4. supply.interrupted on real physics ----------------------------------------------------------------
// The trading hall of test/settlement.trading-and-contention-physics.test.js scenario 1: rock y 60..68; the warehouse bay x 0..5 (WA holds
// exactly 8 emeralds: a reserve of 2 and the 6 one pickaxe costs; the order chest), a doorway at x 6 z 0, the trading hall x 7..17 with a
// toolsmith behind a 1-block oak counter at 17.5, 64, 3.5 (smithing table). Both bots start in the hall.
const S4 = { WA: [1, 64, -5], ORDER: [4, 64, -6] }
const TOOLSMITH = 900077
const OWN4 = { bread: 5, emerald: 1, stone_pickaxe: 1 }
function buildHall(sim) {
  sim.fill(-2, 60, -8, 20, 68, 8, 'stone')
  carve(sim, 0, 5, -6, 6)
  carve(sim, 6, 6, 0, 0, 65)
  carve(sim, 7, 17, -6, 6)
  for (const dz of [-1, 1]) for (const y of [64, 65]) sim.set(17, y, 3 + dz, 'spruce_planks')
  sim.set(17, 64, 2, 'smithing_table')
  sim.set(16, 64, 3, 'oak_planks')                                        // the counter
}
async function tradeHall(context, jobsLib) {
  const w = await world(context, {
    build: buildHall, bounds: { x0: -2, x1: 20, y0: 58, y1: 70, z0: -8, z1: 8 },
    chests: [[S4.WA, { emerald: 8 }], [S4.ORDER, {}]], own: OWN4, extraItems: ['iron_pickaxe'],
    bots: { ozo: [12.5, 64, 2.5], smeo: [12.5, 64, 0.5] },
    villagers: [villager(TOOLSMITH, [17.5, 64, 3.5], 13, [offer('emerald', 6, 'iron_pickaxe', 3)])]
  })
  const id = w.plan.setTarget({ job: 'supply', item: 'iron_pickaxe', chest: S4.ORDER, level: 1, priority: 0, params: { warehouse: [S4.WA], keep: { emerald: 2 }, maxEach: 8, budget: 16 } }, 'walter').id
  const before = w.census()
  // smeo has its own book handle on the shared file (as its own process would): Walter's stop reaches it the moment its trade reservation is booked
  const smeoBook = openBook(w.bookFile, { now: () => Date.now() })
  const reserve = smeoBook.reserve
  smeoBook.reserve = (args) => {
    const got = reserve.call(smeoBook, args)
    if (String(args.request).startsWith('trade:') && got.holds.length && !w.stopped) { w.stopped = { tick: w.labs.smeo.sim.ticks, holds: got.holds.map(h => h.count) }; w.labs.smeo.run.ctx.abort(); w.labs.smeo.nav.stop() }
    return got
  }
  const s1 = w.labs.smeo.start({ jobsLib, bookOf: smeoBook })
  const r1 = await w.run(() => s1.done, 20000)
  assert.ok(r1.ok && w.stopped, 'smeo was not stopped at its reservation: ' + w.logs.slice(-10).join(' | '))
  assert.equal(s1.error && s1.error.name, 'AbortError', String(s1.error))
  assert.equal(w.labs.smeo.sim.count('emerald'), OWN4.emerald, 'smeo took no warehouse emerald')
  const o = w.labs.ozo.start({ jobsLib })
  const r2 = await w.run(() => o.done, 30000)
  assert.ok(r2.ok, 'ozo did not finish: ' + w.logs.slice(-10).join(' | '))
  if (o.error) throw o.error
  return { w, id, before, ozo: o.value, ticks: r1.ticks + r2.ticks }
}

test('4. supply.interrupted on real physics: smeo, stopped the moment it reserves the only free emeralds, gives them back at once; ozo buys from the toolsmith and stocks the order', async context => {
  const { w, id, before, ozo, ticks } = await tradeHall(context)
  const smeoHolds = w.book.holds().filter(h => h.by === 'smeo')
  assert.deepEqual(smeoHolds.map(h => [h.count, h.state, h.why, h.taken]), [[6, 'closed', 'interrupted', 0]], 'smeo\'s untaken reservation went back with its claim')
  assert.deepEqual(w.plan.snapshot().claims.filter(c => c.by === 'smeo').map(c => [c.state, c.why]), [['released', 'interrupted']])
  assert.ok(w.logs.some(l => /smeo coord supply:iron_pickaxe@4,64,-6: interrupted; gave back 1 reservation/.test(l)), w.logs.filter(l => /interrupted/.test(l)).join(' | '))
  assert.deepEqual(ozo.results.map(x => [x.target, x.status, x.before, x.after, x.cooled]), [[id, 'stocked', 0, 1, false]], JSON.stringify(ozo))
  assert.equal(w.plan.open()[0].coolUntil, 0, 'the order is not paused for anyone')
  // smeo again: nothing carried, the order stocked
  const s2 = w.labs.smeo.start()
  const r3 = await w.run(() => s2.done, 20000)
  assert.ok(r3.ok); if (s2.error) throw s2.error
  assert.equal(s2.value.status, 'saturated')
  // conservation: chests + bags = before + what the toolsmith handed over - what it took; the reserve of 2 kept; the bots' own items untouched
  const after = w.census()
  for (const item of Object.keys(after)) assert.equal(after[item], before[item] + (w.flows.out[item] || 0) - (w.flows.in[item] || 0), item + ' conserved')
  assert.deepEqual([w.chests.held(S4.ORDER, 'iron_pickaxe'), w.chests.held(S4.WA, 'emerald'), w.flows.in.emerald, w.flows.out.iron_pickaxe], [1, 2, 6, 1])
  for (const by of w.names) assert.deepEqual(w.labs[by].sim.inv(), OWN4, `${by}'s own bag`)
  assert.deepEqual([w.book.active(), w.plan.claims()], [[], []])
  assert.deepEqual(w.flows.refusals, [])
  assert.ok(w.flows.opens.length >= 1 && w.flows.opens.every(x => x.distance <= VILLAGER_REACH), JSON.stringify(w.flows.opens))
  const cost = costOf(w, ticks + r3.ticks)
  context.diagnostic(`4 supply.interrupted ${JSON.stringify({ stopped: w.stopped, ticks: cost.ticks, ozo: ozo.results.map(x => `${x.status} ${x.before}->${x.after}`), trades: w.flows.trades.length, walked: cost.walked, opens: cost.opens })}`)
})

test('4 (mutation check): without supply.interrupted the stopped bot\'s reservation stays held; ozo finds no free emeralds and the order is paused for every bot', async context => {
  const jobsLib = mutant('../brain/coord/jobs', '      interrupted: () => giveBack(ownsTradeHold),\n', '')
  const { w, id, ozo } = await tradeHall(context, jobsLib)
  assert.deepEqual(w.book.active().filter(h => h.by === 'smeo').map(h => [h.count, h.state]), [[6, 'held']], 'smeo\'s reservation still stands in front of the stock')
  assert.deepEqual(ozo.results.map(x => [x.target, x.status, x.after, x.cooled]), [[id, 'no-emeralds', 0, true]], JSON.stringify(ozo))
  assert.ok(w.plan.open()[0].coolUntil > Date.now(), 'the order is paused for every bot')
  assert.deepEqual([w.chests.held(S4.ORDER, 'iron_pickaxe'), w.flows.trades.length], [0, 0])
})
