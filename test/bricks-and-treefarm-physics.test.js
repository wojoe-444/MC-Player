'use strict'
// brain/bricks (CIV-22, stone brick orders) and brain/treefarm (forestry) on REAL mineflayer-pathfinder + prismarine-physics
// (tools/ladderlab/world over test/nav.helpers): offline, virtual time, no server. Both modules are driven through their own chat
// commands and their own scheduler task (register(api) -> "bricks order N" / "chop trees" -> task.run(ctx)), over the real autopilot
// body skills (brain/autopilot/skills.js: S.goto, S.fetch, S.store, S.smelt, S.craft, S.canSee), the real Navigator and the real
// brain/los.js sight rules, wired as brain/index.js and brain/nav/index.js wire them (api.gotoNear = nav.gotoNear, api.tryGoto passes
// opts through, api.ensureLineOfSight walks with escalate: false).
//
// Model rules (what the lab enforces):
//   - chests and furnaces: an open is refused (and hangs, as an out-of-reach open does on a server) beyond 4.5 blocks from the eye or
//     without a clear ray from the eye to the block's centre. Every open is recorded with its distance.
//   - a furnace cooks like vanilla: 200 ticks an item, one coal or charcoal burns 1600 ticks (8 items) and is used up when a burn starts,
//     the load stays and keeps cooking when the player walks away. Its output, input and fuel slots are what S.smelt reads.
//   - crafting: prismarine-recipe's recipes; a recipe that needs a table is refused without one; a craft at a table needs the table in
//     reach and in view. 4 stone -> 4 stone bricks is a 2x2 (inventory) recipe.
//   - dig / place: the lab's reach + line of sight rules (tools/ladderlab/world.js); logs and leaves drop as ITEM ENTITIES at the block
//     (they fall to the ground and are picked up only when the player's box, grown by 1 block sideways and 0.5 up, touches them, after
//     a 10 tick pickup delay, as in vanilla). An item left on the ground at the end is a pile the rules forbid.
//   - leaves: `distance` is recomputed after every block change (steps through leaves from the nearest log, 7 = doomed), as the game does.
//   - fairness: every physics tick moves under 0.35 blocks; the only larger steps are the pathfinder's recentring on an idle tick.
//   - the navigator runs with the PRODUCTION default `escalate: true` (brain/nav/index.js): a go-to the plain planner cannot solve digs,
//     bridges and pillars unless the job passes `escalate: false`. Built-in mutation checks prove the walled-off scenarios bite.
// NOT modelled (unproven on a live server): random leaf decay and its drops (no random ticks), sapling/apple drop chances (leaves here
// drop nothing), tree growth, mob attacks, hunger, fall damage, server-side inventory desync (the 2x2 'updateSlot' timeouts the skills
// note), chunk loading, real furnace/window packet latency.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const Module = require('node:module')
const { rig, Vec3, mcData, goals } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSkills = require('../brain/autopilot/skills')
const makeSafehand = require('../brain/safehand')
const losLib = require('../brain/los')
const { Recipe } = require('prismarine-recipe')(mcData)

const REACH = 4.5
const CHEST_SLOTS = 27
const key = (p) => `${p.x},${p.y},${p.z}`

// ---------------------------------------------------------------- shared: virtual time, step log, fairness ----------------------------------------------------------------

// a copy of a production module with pieces of its text changed (as test/nether-and-endprep-physics.test.js): mutant(rel, from, to) or
// mutant(rel, [[from, to], ...])
function mutant(rel, from, to) {
  const file = require.resolve(rel)
  let source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  for (const [a, b] of Array.isArray(from) ? from : [[from, to]]) {
    assert.ok(source.includes(a), `the mutation target is still in ${rel}: ${a}`)
    source = source.split(a).join(b)
  }
  const copy = new Module(file, module)
  copy.filename = file
  copy.paths = Module._nodeModulePaths(path.dirname(file))
  copy._compile(source, file)
  return copy.exports
}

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
const walkedOf = steps => steps.reduce((sum, step) => sum + step.distance, 0)

// every dig and place allowed by `digOk` / `placeOk` (default: none), nothing refused; every walk plain; every tick a physics step
function playedFairly(sim, walks, steps, { digOk = () => false, placeOk = () => false, plain = true } = {}) {
  assert.deepEqual(sim.dug.filter(dig => !digOk(dig)), [], 'no unauthorised dig')
  assert.deepEqual(sim.placed.filter(place => !placeOk(place)), [], 'no unauthorised placement')
  assert.deepEqual(sim.refused, [], 'nothing refused (reach, line of sight, occupied cell)')
  if (plain) for (const walk of walks) assert.deepEqual([walk.escalate, !!walk.startAtDig], [false, false], JSON.stringify(walk))
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  const biggest = Math.max(0, ...physics.map(step => step.distance))
  assert.ok(biggest < 0.35, JSON.stringify(physics.filter(step => step.distance >= 0.35)))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  assert.ok(snaps.length <= walks.length, JSON.stringify({ snaps, walks: walks.length }))
  return { ticks: steps.length, walked: +walkedOf(steps).toFixed(1), maxPhysicsStep: +biggest.toFixed(3), snaps: snaps.length, walks: walks.length, digs: sim.dug.length, places: sim.placed.length }
}
function put(sim, bot, cell, name, props) {
  const old = bot.blockAt(new Vec3(...cell))
  if (name === 'air') sim.clear(...cell); else sim.set(...cell, name, props)
  bot.emit('blockUpdate', old, bot.blockAt(new Vec3(...cell)))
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

// ---------------------------------------------------------------- reach and sight, shared by chests, furnaces and tables ----------------------------------------------------------------

function sightRules(sim, bot) {
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const distance = (block) => eye().distanceTo(block.position.offset(0.5, 0.5, 0.5))
  const seen = (block) => {
    const centre = block.position.offset(0.5, 0.5, 0.5), from = eye(), offset = centre.minus(from), length = offset.norm()
    const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.01)
    return !!hit && key(hit.position) === key(block.position)
  }
  const usable = (block) => distance(block) <= REACH && seen(block)
  const nextTick = () => new Promise(resolve => bot.once('physicsTick', resolve))
  return { eye, distance, seen, usable, nextTick }
}
const bagItem = (bot, name) => bot.inventory.items().find(item => item.name === name)
function takeFromBag(bot, name, count) {
  const item = bagItem(bot, name)
  if (!item || item.count < count) throw new Error(`not enough ${name} in the bag`)
  item.count -= count
}

// ---------------------------------------------------------------- chests with reach, line of sight and real stack sizes ----------------------------------------------------------------

function installChests(sim, bot, contents, rules, opens, refusals) {
  const chests = new Map()
  for (const [position, stacks] of contents) {
    const slots = Array(CHEST_SLOTS).fill(null)
    stacks.forEach((stack, index) => { slots[index] = { ...stack } })
    chests.set(position.join(','), slots)
  }
  const stackSize = (name) => mcData.itemsByName[name].stackSize
  const previous = bot.openContainer
  bot.openContainer = async (block) => {
    const at = key(block.position), slots = chests.get(at)
    if (!slots) return previous ? previous(block) : Promise.reject(new Error('no container at ' + at))
    const distance = rules.distance(block)
    if (!rules.usable(block)) {
      refusals.push({ chest: at, distance: +distance.toFixed(2), seen: rules.seen(block), tick: sim.ticks })
      return new Promise(() => {})
    }
    await rules.nextTick()
    opens.push({ chest: at, distance: +distance.toFixed(2), tick: sim.ticks })
    const stillInReach = () => rules.distance(block) <= REACH
    return {
      inventoryStart: CHEST_SLOTS,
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
  const held = (position, name) => (chests.get(position.join(',')) || []).filter(stack => stack && stack.name === name).reduce((sum, stack) => sum + stack.count, 0)
  const contentsOf = (position) => { const out = {}; for (const stack of chests.get(position.join(',')) || []) if (stack) out[stack.name] = (out[stack.name] || 0) + stack.count; return out }
  return { held, contentsOf }
}

// ---------------------------------------------------------------- furnaces: vanilla burn and cook timing, reach and sight ----------------------------------------------------------------

const COOKS = { cobblestone: 'stone', raw_iron: 'iron_ingot', oak_log: 'charcoal' }
const BURNS = { coal: 1600, charcoal: 1600 }
const COOK_TICKS = 200
function installFurnaces(sim, bot, list, rules, opens, refusals) {
  const furnaces = new Map()
  for (const [position, slots = {}] of list) {
    sim.set(...position, 'furnace', { facing: 'south', lit: false })
    furnaces.set(position.join(','), { input: slots.input ? { ...slots.input } : null, fuel: slots.fuel ? { ...slots.fuel } : null, output: slots.output ? { ...slots.output } : null, burn: 0, cook: 0 })
  }
  bot.on('physicsTick', () => {
    for (const f of furnaces.values()) {
      if (f.burn > 0) f.burn--
      const result = f.input && COOKS[f.input.name]
      const canCook = !!result && (!f.output || (f.output.name === result && f.output.count < 64))
      if (!canCook) { f.cook = 0; continue }
      if (f.burn <= 0 && f.fuel && BURNS[f.fuel.name]) { f.burn = BURNS[f.fuel.name]; if (!--f.fuel.count) f.fuel = null }
      if (f.burn <= 0) { f.cook = 0; continue }
      if (++f.cook < COOK_TICKS) continue
      f.cook = 0
      if (!--f.input.count) f.input = null
      f.output = f.output ? { ...f.output, count: f.output.count + 1 } : { name: result, count: 1 }
    }
  })
  const view = (stack) => stack ? { name: stack.name, count: stack.count, type: mcData.itemsByName[stack.name].id } : null
  bot.openFurnace = async (block) => {
    const at = key(block.position), f = furnaces.get(at)
    if (!f) throw new Error('no furnace at ' + at)
    const distance = rules.distance(block)
    if (!rules.usable(block)) {
      refusals.push({ furnace: at, distance: +distance.toFixed(2), seen: rules.seen(block), tick: sim.ticks })
      return new Promise(() => {})
    }
    await rules.nextTick()
    opens.push({ furnace: at, distance: +distance.toFixed(2), tick: sim.ticks })
    const live = async () => { await rules.nextTick(); if (rules.distance(block) > REACH) throw new Error('window closed: out of reach') }
    const take = async (slot) => { await live(); const stack = f[slot]; if (!stack) return null; sim.give(stack.name, stack.count); f[slot] = null; return view(stack) }
    const putIn = async (slot, type, count) => {
      await live()
      const name = mcData.items[type].name
      if (f[slot] && f[slot].name !== name) throw new Error(`the ${slot} slot holds ${f[slot].name}`)
      takeFromBag(bot, name, count)
      f[slot] = { name, count: (f[slot] ? f[slot].count : 0) + count }
    }
    return {
      inputItem: () => view(f.input), fuelItem: () => view(f.fuel), outputItem: () => view(f.output),
      takeInput: () => take('input'), takeFuel: () => take('fuel'), takeOutput: () => take('output'),
      putInput: (type, metadata, count) => putIn('input', type, count),
      putFuel: (type, metadata, count) => putIn('fuel', type, count),
      close() {}
    }
  }
  const slotsOf = (position) => { const f = furnaces.get(position.join(',')); return { input: f.input && { ...f.input }, fuel: f.fuel && { ...f.fuel }, output: f.output && { ...f.output } } }
  const holds = (position, name) => Object.values(slotsOf(position)).filter(stack => stack && stack.name === name).reduce((sum, stack) => sum + stack.count, 0)
  return { slotsOf, holds }
}

// ---------------------------------------------------------------- crafting: prismarine-recipe, 2x2 without a table ----------------------------------------------------------------

function installCrafting(sim, bot, rules, crafts, refusals) {
  const have = (id) => bot.inventory.items().filter(item => item.type === id).reduce((sum, item) => sum + item.count, 0)
  const enough = (recipe, times) => recipe.delta.every(d => d.count >= 0 || have(d.id) + times * d.count >= 0)
  bot.inventory.count = (id) => have(typeof id === 'string' ? mcData.itemsByName[id].id : id)
  bot.recipesAll = (id, metadata, table) => Recipe.find(id, metadata).filter(recipe => !!table || !recipe.requiresTable)
  bot.recipesFor = (id, metadata, minResultCount, table) => bot.recipesAll(id, metadata, table).filter(recipe => enough(recipe, 1))
  bot.craft = async (recipe, count = 1, table) => {
    if (recipe.requiresTable && !table) throw new Error('recipe requires craftingTable')
    if (table && !rules.usable(table)) { refusals.push({ table: key(table.position), tick: sim.ticks }); throw new Error('crafting table out of reach or out of view') }
    await rules.nextTick()
    if (!enough(recipe, count)) throw new Error('missing ingredient')
    for (const d of recipe.delta) {
      const name = mcData.items[d.id].name
      if (d.count < 0) takeFromBag(bot, name, -d.count * count); else sim.give(name, d.count * count)
    }
    crafts.push({ result: mcData.items[recipe.result.id].name, count: recipe.result.count * count, table: table ? key(table.position) : null, tick: sim.ticks })
  }
}

// mineflayer's findBlocks/findBlock metric (lib/plugins/blocks.js): from the floored point to the block's integer position; `point` honoured
function installFindBlocks(bot) {
  const scan = bot.findBlocks
  bot.findBlocks = (options = {}) => {
    const point = (options.point || bot.entity.position).floored(), max = options.maxDistance || 16
    const saved = bot.entity.position
    bot.entity.position = point.offset(0.5, 0, 0.5)
    let found
    try { found = scan({ ...options, maxDistance: max + 2, count: 100000 }) } finally { bot.entity.position = saved }
    return found.filter(p => p.distanceTo(point) <= max).sort((a, b) => a.distanceTo(point) - b.distanceTo(point)).slice(0, options.count || 1)
  }
  bot.findBlock = (options) => { const [p] = bot.findBlocks({ ...options, count: 1 }); return p ? bot.blockAt(p) : null }
}

// ---------------------------------------------------------------- the module host: chat, scheduler, task context ----------------------------------------------------------------

// the task context as brain/scheduler.js builds it: abort() wakes every sleeper with an AbortError and runs the task's abort hook,
// checkpoint() throws once aborted, onAbort(cb) fires once, state is per task
function makeCtx(sim, bot, { hook = () => {} } = {}) {
  const waiters = []
  const abortError = () => Object.assign(new Error('aborted: cancelled'), { name: 'AbortError', reason: 'cancelled' })
  const ctx = {
    aborted: false, state: {},
    abort() {
      if (ctx.aborted) return
      ctx.aborted = true
      for (const waiter of waiters.splice(0)) waiter(abortError())
      try { hook('cancelled') } catch {}
    },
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

// one bot in a lab world with a module host: the navigator at its production default (escalate: true), the body skills, chat commands
async function world(context, { pos, bounds, inv, build, prefix }) {
  const dir = tmpDir(context, prefix)
  const lab = await rig({ make: makeLab, pos, bounds, inv }, build, { config: { escalate: true } })
  context.after(() => lab.close())
  const { sim, bot, nav } = lab
  assert.equal(nav.cfg.escalate, true, 'the production default: a go-to the plain planner cannot solve escalates unless told not to')
  virtualTime(context, sim, bot)
  bot.clickWindow = async () => {}
  bot.closeWindow = () => {}
  bot.inventory.emptySlotCount = () => 20
  bot.nearestEntity = (match = () => true) => {
    let best = null, bestD = Infinity
    for (const entity of Object.values(bot.entities)) {
      if (!match(entity)) continue
      const d = entity.position.distanceTo(bot.entity.position)
      if (d < bestD) { best = entity; bestD = d }
    }
    return best
  }
  bot.unequip = async () => { bot.heldItem = null; bot.emit('heldItemChanged', null) }
  installFindBlocks(bot)
  const rules = sightRules(sim, bot)
  const opens = [], refusals = [], crafts = []
  installCrafting(sim, bot, rules, crafts, refusals)
  const walks = [], logs = [], said = [], submitted = [], cmds = [], cancels = []
  const navGoto = nav.goto.bind(nav)
  nav.goto = async (goal, opts = {}) => {
    const startTick = sim.ticks, res = await navGoto(goal, opts)
    walks.push({ label: opts.label, ok: res.ok, err: res.err, escalate: opts.escalate, startAtDig: opts.startAtDig, ticks: sim.ticks - startTick, at: sim.cell().toArray() })
    return res
  }
  // brain/nav/index.js's handle as modules see it (api.nav), and brain/index.js's gotoNear / tryGoto / canSee / ensureLineOfSight
  const tryGoto = (goal, label, ms, o = {}) => nav.goto(goal, { ...o, label, ms })
  const navHandle = { nav, reach: nav.reach, goto: (goal, o) => nav.goto(goal, o), gotoNear: (o) => nav.gotoNear(o), tryGoto }
  const api = {
    bot, ownerName: 'OGWO', PRIORITY: { FURNACE: 30, FURNACE_IDLE: 9, CHAT: 50, FARM: 10 }, goals, nav: navHandle, safehand: makeSafehand({ bot }),
    tryGoto, gotoNear: (o) => nav.gotoNear(o), stopNav: () => { try { nav.stop('stopped') } catch {} },
    canSee: (target) => losLib.canSee(bot, target),
    ensureLineOfSight: (o) => losLib.ensureLineOfSight({ bot, goals, tryGoto: (g, l, ms) => tryGoto(g, l, ms, { escalate: false }), ...o }),
    scheduler: { submit: (task) => { submitted.push(task); return task }, cancel: (name, why) => cancels.push([name, why]), routine: () => {}, resumeParked: () => {}, setEnabled: () => {}, isEnabled: () => false },
    say: (text) => said.push(text), log: (tag, msg) => logs.push(`${sim.ticks} ${tag} ${msg}`), statePath: (name) => path.join(dir, name), now: () => Date.now(), dir,
    commands: { add: (command) => cmds.push(command) }
  }
  const skills = makeSkills({ bot, api, log: (tag, msg) => logs.push(`${sim.ticks} ${tag} ${msg}`) })
  quietSkills(bot)
  bot._ap = { S: skills }
  const chat = (text, user = 'OGWO') => {
    const command = cmds.find(entry => entry.match(user, text.toLowerCase()))
    assert.ok(command, `no module answers "${text}"`)
    command.run(user, text, text.toLowerCase())
    return said.at(-1)
  }
  // run the queued task under a task context while the world ticks; `during` may abort it
  async function runQueued(maxTicks = 30000, { during = null } = {}) {
    const task = submitted.shift()
    assert.ok(task, 'a task was queued')
    const ctx = makeCtx(sim, bot, { hook: task.abort })
    const mark = said.length, startTick = sim.ticks
    let done = false, error, value
    Promise.resolve().then(() => task.run(ctx)).then(v => { value = v }, err => { error = err }).finally(() => { done = true })
    const watcher = during ? () => during(ctx) : null
    if (watcher) bot.on('physicsTick', watcher)
    await sim.run(() => done, maxTicks)
    if (watcher) bot.off('physicsTick', watcher)
    assert.ok(done, 'the task did not finish within ' + maxTicks + ' ticks: ' + JSON.stringify({ logs: logs.slice(-25), refusals, walks: walks.slice(-6), at: sim.cell().toArray(), refused: sim.refused.slice(-5), items: Object.values(bot.entities).filter(e => e.name === 'item').map(e => [e.itemName, e.position.toArray().map(v => +v.toFixed(2))]) }, null, 1))
    return { lines: said.slice(mark), ticks: sim.ticks - startTick, error, value }
  }
  const steps = stepLog(sim, bot)
  const opensInReach = () => {
    for (const open of opens) assert.ok(open.distance <= REACH, JSON.stringify(open))
    assert.deepEqual(refusals, [], 'nothing was opened or used out of reach or through a wall')
  }
  return { ...lab, dir, api, skills, walks, logs, said, submitted, cmds, cancels, chat, runQueued, steps, rules, opens, refusals, crafts, opensInReach }
}

// ================================================================ brain/bricks (CIV-22) ================================================================
// One rock chamber (feet y 64, stone floor y 63, ceiling y 67), from west to east:
//   bay A     x 0..5     the stocked input chest (Walter's cobblestone) in its north-west corner, the fuel chest (coal) in its south-west corner
//   wall      x 6        one doorway at z 0 (2 tall)
//   bay B     x 7..11    the job furnace at 8 64 -6 and, right beside it, Walter's own furnace at 9 64 -6 cooking his raw iron; a pillar at x 9, z 1..2
//   rock      x 12..15   a 1-wide, 2-tall corridor at z 2
//   room C    x 16..23   the output chest (holds Walter's planks too) at 22 64 5; the bot starts here
// The bot carries its own stone, cobblestone, stone bricks, a charcoal reserve (the charcoal job's restart fuel), bread and a pickaxe.
const BR = { INPUT: [1, 64, -5], FUEL: [1, 64, 5], FURNACE: [8, 64, -6], WALTER_FURNACE: [9, 64, -6], OUTPUT: [22, 64, 5], start: [18.5, 64, 0.5] }
const BR_CORRIDOR = [12, 13, 14, 15].map(x => [x, 64, 2])
const BR_OWN = { stone: 5, cobblestone: 7, stone_bricks: 3, charcoal: 3, bread: 8, iron_pickaxe: 1 }
const BR_RESERVE = 3
const BR_WALTER_FURNACE = { input: { name: 'raw_iron', count: 4 }, fuel: { name: 'coal', count: 1 }, output: { name: 'iron_ingot', count: 5 } }

function buildBricks(sim, { extra = () => {} } = {}) {
  sim.fill(-2, 60, -8, 25, 68, 8, 'stone')
  const carve = (x0, x1, z0, z1, y1 = 66) => { for (let x = x0; x <= x1; x++) for (let y = 64; y <= y1; y++) for (let z = z0; z <= z1; z++) sim.clear(x, y, z) }
  carve(0, 5, -6, 6)                                   // bay A
  carve(6, 6, 0, 0, 65)                                // doorway A|B
  carve(7, 11, -6, 6)                                  // bay B
  sim.fill(9, 64, 1, 9, 66, 2, 'stone')                // a pillar in bay B
  for (const [x, y, z] of BR_CORRIDOR) { sim.clear(x, y, z); sim.clear(x, y + 1, z) }
  carve(16, 23, -6, 6)                                 // room C
  for (const p of [BR.INPUT, BR.FUEL, BR.OUTPUT]) sim.set(...p, 'chest', { facing: 'east', type: 'single', waterlogged: false })
  extra(sim)
}

async function bricksWorld(context, { extra, input = [{ name: 'cobblestone', count: 40 }], fuel = [{ name: 'coal', count: 10 }], output = [{ name: 'oak_planks', count: 10 }], lib } = {}) {
  const w = await world(context, { prefix: 'bricks-physics-', pos: BR.start, bounds: { x0: -4, x1: 27, y0: 56, y1: 72, z0: -10, z1: 10 }, inv: BR_OWN, build: sim => buildBricks(sim, { extra }) })
  const chests = installChests(w.sim, w.bot, [[BR.INPUT, input], [BR.FUEL, fuel], [BR.OUTPUT, output]], w.rules, w.opens, w.refusals)
  const furnaces = installFurnaces(w.sim, w.bot, [[BR.FURNACE, {}], [BR.WALTER_FURNACE, BR_WALTER_FURNACE]], w.rules, w.opens, w.refusals)
  w.bot.charcoalReserve = () => BR_RESERVE
  const mod = (lib || require('../brain/bricks'))(w.api)
  const total = (name) => [BR.INPUT, BR.FUEL, BR.OUTPUT].reduce((sum, p) => sum + chests.held(p, name), 0) + furnaces.holds(BR.FURNACE, name) + furnaces.holds(BR.WALTER_FURNACE, name) + w.sim.count(name)
  const declare = () => {
    w.chat(`bricks input ${BR.INPUT.join(' ')}`); w.chat(`bricks output ${BR.OUTPUT.join(' ')}`)
    w.chat(`bricks furnace ${BR.FURNACE.join(' ')}`); w.chat(`bricks fuel ${BR.FUEL.join(' ')}`)
  }
  // Walter's furnace: never opened, its raw iron and ingots stay his (it keeps cooking: 4 raw iron + 5 ingots = 9 iron in all)
  const walterFurnaceUntouched = () => {
    assert.ok(!w.opens.some(open => open.furnace === BR.WALTER_FURNACE.join(',')), 'Walter\'s own furnace was never opened')
    assert.equal(furnaces.holds(BR.WALTER_FURNACE, 'raw_iron') + furnaces.holds(BR.WALTER_FURNACE, 'iron_ingot'), 9)
  }
  const ownKept = (except = []) => {
    for (const [item, count] of Object.entries(BR_OWN)) if (!except.includes(item)) assert.equal(w.sim.count(item), count, `the bot's own ${item}`)
  }
  return { ...w, chests, furnaces, mod, total, declare, walterFurnaceUntouched, ownKept }
}
// item conservation through the transformation: one cobblestone smelts into one stone, 4 stone craft into 4 stone bricks, so the stone
// material (cobblestone + stone + stone bricks) is conserved across chests, furnaces and the bag; so are Walter's planks and iron
// (raw + ingots). Fuel burnt is the only thing the world loses.
const snapshotNoFuel = (s) => ({ material: s.total('cobblestone') + s.total('stone') + s.total('stone_bricks'), oak_planks: s.total('oak_planks'), iron: s.total('raw_iron') + s.total('iron_ingot') })
const conserved = (s, before) => assert.deepEqual(snapshotNoFuel(s), before, 'stone material, planks and iron conserved')

test('bricks 1: a 24 brick order from Walter\'s cobblestone across two bays, a doorway, a pillar and a 1-wide corridor: smelted at the job furnace, crafted 2x2, stored; reach, sight, reserve, own items and Walter\'s furnace kept', async context => {
  const s = await bricksWorld(context)
  const { sim, chests, furnaces, walks, steps, mod, chat } = s
  const before = snapshotNoFuel(s)
  s.declare()
  assert.match(chat('bricks order 24'), /Brick order open: I keep the output chest at 24 stone bricks/)
  const run = await s.runQueued(40000)
  context.diagnostic(`bricks 1 lines ${JSON.stringify(run.lines)} logs ${JSON.stringify(s.logs.filter(l => /bricks|SMELT|CRAFT|FURNACE|STORE|FETCH/.test(l)).slice(-12))}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.match(run.lines.at(-1), /^Bricks target: the output chest holds 24\/24 stone bricks\. 2 cycles this run, 24 stored in all\./, run.lines.join(' | '))
  assert.equal(chests.held(BR.OUTPUT, 'stone_bricks'), 24)
  assert.equal(chests.held(BR.OUTPUT, 'oak_planks'), 10, 'Walter\'s planks stay in the output chest')
  assert.equal(chests.held(BR.INPUT, 'cobblestone'), 40 - 24, 'only the gap was taken')
  assert.equal(chests.held(BR.FUEL, 'coal'), 10 - 3, 'three coal for 24 cobblestone (8 an item), fetched only for the batch it lights')
  assert.equal(mod.state().run.totals.fuelUsed, 3)
  s.ownKept()
  assert.equal(sim.count('coal'), 0, 'no fuel hoarded')
  assert.deepEqual(furnaces.slotsOf(BR.FURNACE), { input: null, fuel: null, output: null }, 'the job furnace is left empty')
  s.walterFurnaceUntouched()
  conserved(s, before)
  assert.ok(s.crafts.length >= 2 && s.crafts.every(craft => craft.result === 'stone_bricks' && craft.table === null), 'crafted in the 2x2 grid: ' + JSON.stringify(s.crafts))
  const st = mod.state()
  assert.equal(st.open, true, 'a met order stays open for new demand')
  assert.deepEqual(st.run.held, { stone: 0, cobblestone: 0 })
  assert.equal(st.run.owed, 0)
  s.opensInReach()
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`bricks 1 ${JSON.stringify({ runTicks: run.ticks, opens: s.opens.length, crafts: s.crafts.length, ...fair })}`)
})

// a player walls the furnace corner of bay B off (z -5 for x 7..10 and x 10 at z -6, floor to ceiling): both furnaces are shut in
const BR_FURNACE_WALL = []
for (let y = 64; y <= 66; y++) { for (let x = 7; x <= 10; x++) BR_FURNACE_WALL.push([x, y, -5]); BR_FURNACE_WALL.push([10, y, -6]) }
const wallFurnace = sim => { for (const cell of BR_FURNACE_WALL) sim.set(...cell, 'cobblestone') }

test('bricks 2: the job furnace walled off by a player (production escalate: true): nothing dug, the order stops "no-furnace", and every job input (cobblestone and the fuel fetched for it) goes back', async context => {
  const s = await bricksWorld(context, { extra: wallFurnace })
  const { sim, chests, furnaces, walks, steps, mod, chat } = s
  const before = snapshotNoFuel(s)
  s.declare(); chat('bricks order 24')
  const run = await s.runQueued(20000)
  context.diagnostic(`bricks 2 lines ${JSON.stringify(run.lines)} inv ${JSON.stringify(sim.inv())} fuel ${chests.held(BR.FUEL, 'coal')} held ${JSON.stringify(mod.state().run.held)}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.match(run.lines.at(-1), /^Bricks no-furnace: the configured furnace is not there or not in view\. 0 cycles this run, 0 stored in all\. Order closed\./, run.lines.join(' | '))
  assert.ok(BR_FURNACE_WALL.every(cell => sim.blockName(...cell) === 'cobblestone'), 'the wall stands')
  assert.equal(chests.held(BR.INPUT, 'cobblestone'), 40, 'the job cobblestone went back to the input chest')
  assert.equal(chests.held(BR.FUEL, 'coal'), 10, 'the coal fetched for a batch that never lit went back to the fuel chest')
  assert.equal(sim.count('coal'), 0, 'no fuel hoarded')
  s.ownKept()
  s.walterFurnaceUntouched()
  assert.ok(!s.opens.some(open => open.furnace), 'no furnace opened through the wall')
  conserved(s, before)
  assert.equal(mod.state().open, false, 'a missing furnace needs Walter: the order closes')
  assert.deepEqual(mod.state().run.held, { stone: 0, cobblestone: 0 })
  s.opensInReach()
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`bricks 2 ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
})

test('bricks 2 (mutation check): brain/bricks without escalate: false on its walk digs through the player\'s wall to the furnace', async context => {
  const s = await bricksWorld(context, { extra: wallFurnace })
  const { makeIo } = mutant('../brain/bricks', '{ dig: false, escalate: false, ms: 60000 }', '{ dig: false, ms: 60000 }')
  const ctx = makeCtx(s.sim, s.bot)
  const io = makeIo({ bot: s.bot, S: s.skills, ctx })
  let done = false, reached
  s.skills.withCtx(ctx, () => io.atFurnace(BR.FURNACE)).then(value => { reached = value }, () => {}).finally(() => { done = true })
  await s.sim.run(() => done, 20000)
  assert.ok(s.sim.dug.length > 0, 'the escalating walk dug: ' + JSON.stringify(s.walks))
  assert.ok(s.sim.dug.some(dig => BR_FURNACE_WALL.some(cell => cell.join() === dig.at.join())), 'through the player\'s wall: ' + JSON.stringify(s.sim.dug))
  context.diagnostic(`bricks 2 mutant ${JSON.stringify({ reached, dug: s.sim.dug.map(d => d.name + '@' + d.at.join(',')) })}`)
})

test('bricks 3: the corridor to the output chest shuts while the bot carries freshly crafted bricks: nothing dug, the order stops and says what it carries; reopened, the carried bricks are stored first and the order completes', async context => {
  const s = await bricksWorld(context)
  const { sim, bot, chests, furnaces, walks, steps, mod, chat } = s
  const before = snapshotNoFuel(s)
  let shutAt = null
  bot.on('physicsTick', () => {
    if (shutAt || sim.count('stone_bricks') <= BR_OWN.stone_bricks) return
    shutAt = { tick: sim.ticks, carried: sim.count('stone_bricks') - BR_OWN.stone_bricks }
    for (const [x, y, z] of BR_CORRIDOR) { put(sim, bot, [x, y, z], 'cobblestone'); put(sim, bot, [x, y + 1, z], 'cobblestone') }
  })
  s.declare(); chat('bricks order 24')
  const blocked = await s.runQueued(20000)
  context.diagnostic(`bricks 3 blocked ${JSON.stringify({ shutAt, lines: blocked.lines, inv: sim.inv(), run: mod.state().run })}`)
  assert.equal(blocked.error, undefined, String(blocked.error && blocked.error.stack))
  assert.ok(shutAt, 'the corridor shut while the bot carried bricks')
  assert.match(blocked.lines.at(-1), /^Bricks unreachable: cannot reach the output chest to store bricks\. 0 cycles this run, 0 stored in all\. Order closed\. 16 stone bricks made for the order are in my bag/, blocked.lines.join(' | '))
  assert.ok(BR_CORRIDOR.every(([x, y, z]) => sim.blockName(x, y, z) === 'cobblestone' && sim.blockName(x, y + 1, z) === 'cobblestone'), 'the wall stands')
  assert.equal(sim.count('stone_bricks'), BR_OWN.stone_bricks + 16)
  assert.equal(mod.state().run.owed, 16, 'the carried bricks are owed to the output chest')
  conserved(s, before)
  const closed = playedFairly(sim, walks, steps)

  for (const [x, y, z] of BR_CORRIDOR) { put(sim, bot, [x, y, z], 'air'); put(sim, bot, [x, y + 1, z], 'air') }
  chat('bricks order 24')
  const reopened = await s.runQueued(20000)
  assert.equal(reopened.error, undefined, String(reopened.error && reopened.error.stack))
  assert.match(reopened.lines.at(-1), /^Bricks target: the output chest holds 24\/24 stone bricks/, reopened.lines.join(' | '))
  assert.equal(chests.held(BR.OUTPUT, 'stone_bricks'), 24)
  assert.equal(chests.held(BR.INPUT, 'cobblestone'), 16)
  s.ownKept()
  assert.equal(mod.state().run.owed, 0)
  assert.deepEqual(mod.state().run.held, { stone: 0, cobblestone: 0 })
  assert.deepEqual(furnaces.slotsOf(BR.FURNACE), { input: null, fuel: null, output: null })
  s.walterFurnaceUntouched()
  conserved(s, before)
  s.opensInReach()
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`bricks 3 closed ${JSON.stringify({ ticks: blocked.ticks, ...closed })} reopened ${JSON.stringify({ ticks: reopened.ticks, ...fair })}`)
})

test('bricks 4: "bricks stop" while the job cobblestone cooks in the furnace: the stop is clean; the reopened order recovers the furnace load and never smelts or counts the bot\'s own cobblestone', async context => {
  const s = await bricksWorld(context)
  const { sim, chests, furnaces, walks, steps, mod, chat } = s
  const before = snapshotNoFuel(s)
  s.declare(); chat('bricks order 24')
  let stoppedAt = null
  const stopped = await s.runQueued(20000, {
    during: ctx => {
      const load = furnaces.slotsOf(BR.FURNACE)
      if (stoppedAt || !load.output || load.output.count < 5) return
      stoppedAt = { tick: sim.ticks, load, line: chat('bricks stop') }
      ctx.abort()
    }
  })
  context.diagnostic(`bricks 4 stopped ${JSON.stringify({ stoppedAt, lines: stopped.lines, inv: sim.inv(), run: mod.state().run, furnace: furnaces.slotsOf(BR.FURNACE) })}`)
  assert.ok(stoppedAt, 'the stop came while the furnace cooked the job load')
  assert.match(stoppedAt.line, /^Brick order closed\. Say "bricks order N" to open one\. 16 cobblestone of the order went into the furnace at 8 64 -6 and wait there; "bricks order" collects them\.$/)
  assert.equal(stopped.error && stopped.error.name, 'AbortError', 'a stop parks the task')
  assert.equal(mod.state().open, false)
  s.ownKept()
  conserved(s, before)
  const halted = playedFairly(sim, walks, steps)

  chat('bricks order 24')
  const resumed = await s.runQueued(30000)
  context.diagnostic(`bricks 4 resumed ${JSON.stringify({ lines: resumed.lines, inv: sim.inv(), run: mod.state().run, input: chests.contentsOf(BR.INPUT), furnace: furnaces.slotsOf(BR.FURNACE) })}`)
  assert.equal(resumed.error, undefined, String(resumed.error && resumed.error.stack))
  assert.match(resumed.lines.at(-1), /^Bricks target: the output chest holds 24\/24 stone bricks/, resumed.lines.join(' | '))
  assert.equal(chests.held(BR.OUTPUT, 'stone_bricks'), 24)
  s.ownKept()
  assert.deepEqual(furnaces.slotsOf(BR.FURNACE), { input: null, fuel: null, output: null }, 'the job furnace is left empty')
  assert.deepEqual(mod.state().run.held, { stone: 0, cobblestone: 0 })
  assert.equal(mod.state().run.furnace, null)
  assert.equal(sim.count('coal'), 0, 'no fuel hoarded')
  assert.equal(chests.held(BR.INPUT, 'cobblestone') + chests.held(BR.INPUT, 'stone'), 40 - 24, 'Walter\'s input chest gave exactly 24 for 24 bricks')
  // the furnace load counts toward the order: the reopened run takes only the 8 cobblestone it still needs from Walter's chest, never
  // the whole order again (without the run-start collect it drew 32 and handed 8 back, relying on S.smelt merging the two loads)
  assert.equal(mod.state().run.totals.fetchedCobble, 24, 'the input chest was drawn for 24 cobblestone in all, not more')
  assert.equal(mod.state().run.totals.returned, 0, 'nothing over-drawn to hand back')
  s.walterFurnaceUntouched()
  conserved(s, before)
  s.opensInReach()
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`bricks 4 ${JSON.stringify({ stoppedTicks: stopped.ticks, ...halted, resumedTicks: resumed.ticks, ...fair })}`)
})

// ================================================================ brain/treefarm (forestry) ================================================================
// Open sky over a grass field (grass y 63, feet y 64). A player's tree plot: a cobblestone wall (y 64..66) round x 0..14, z 0..12 with one
// doorway in the east wall at z 6 (2 tall). Inside: two natural oaks (5 logs each, a vanilla-like crown from y 66 to 69) with their trunks at
// 4 64 8 and 10 64 8, a stone pillar at 7 64 3, a player's oak log post (4 logs topped with persistent leaves: a topiary) at 12 64 2 and a
// log cabin corner (3 oak logs, no leaves) at 2 64 2. Outside, in the yard to the east: the wood chest at 20 64 2; the bot starts at 20 64 8.
const TF = { CHEST: [20, 64, 2], start: [20.5, 64, 8.5], OAKS: [[4, 8], [10, 8]], H: 5 }
const TF_DOOR = [[14, 64, 6], [14, 65, 6]]
const TF_POST = [64, 65, 66, 67].map(y => [12, y, 2])
const TF_POST_LEAVES = [[12, 68, 2], [11, 67, 2], [13, 67, 2], [12, 67, 1], [12, 67, 3]]
const TF_CABIN = [64, 65, 66].map(y => [2, y, 2])
const TF_PILLAR = [64, 65, 66].map(y => [7, y, 3])
const TF_WALL = []
for (let y = 64; y <= 66; y++) {
  for (let z = 0; z <= 12; z++) { TF_WALL.push([0, y, z]); TF_WALL.push([14, y, z]) }
  for (let x = 1; x <= 13; x++) { TF_WALL.push([x, y, 0]); TF_WALL.push([x, y, 12]) }
}
const TF_OWN = { iron_axe: 1, iron_hoe: 1, iron_pickaxe: 1, bread: 8, dirt: 20, torch: 16, oak_sapling: 4 }
const isDoor = ([x, y, z]) => TF_DOOR.some(d => d[0] === x && d[1] === y && d[2] === z)

function oakCells([x, z], h = TF.H) {
  const logs = [], leaves = []
  for (let y = 64; y < 64 + h; y++) logs.push([x, y, z])
  const top = 64 + h
  for (let y = top - 3; y <= top; y++) {
    const r = y >= top - 1 ? 1 : 2
    for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) if (dx || dz || y >= 64 + h) leaves.push([x + dx, y, z + dz])
  }
  return { logs, leaves, base: [x, 64, z] }
}
const TF_TREES = TF.OAKS.map(xz => oakCells(xz))
const TF_TREE_LOGS = TF_TREES.flatMap(t => t.logs)
const TF_TREE_LEAVES = TF_TREES.flatMap(t => t.leaves)
const inList = (list, at) => list.some(cell => cell.join() === at.join())

function buildTrees(sim, { extra = () => {} } = {}) {
  sim.fill(-6, 58, -6, 30, 62, 20, 'stone')
  sim.fill(-6, 63, -6, 30, 63, 20, 'grass_block')
  for (const cell of TF_WALL) if (!isDoor(cell)) sim.set(...cell, 'cobblestone')
  for (const cell of TF_PILLAR) sim.set(...cell, 'stone')
  for (const cell of [...TF_POST, ...TF_CABIN]) sim.set(...cell, 'oak_log', { axis: 'y' })
  for (const cell of TF_POST_LEAVES) sim.set(...cell, 'oak_leaves', { persistent: true, distance: 1, waterlogged: false })
  for (const tree of TF_TREES) {
    for (const cell of tree.logs) sim.set(...cell, 'oak_log', { axis: 'y' })
    for (const cell of tree.leaves) if (sim.blockName(...cell) === 'air') sim.set(...cell, 'oak_leaves', { persistent: false, distance: 1, waterlogged: false })
  }
  sim.set(...TF.CHEST, 'chest', { facing: 'west', type: 'single', waterlogged: false })
  extra(sim)
}

// leaves: `distance` = steps through leaves from the nearest log (6-neighbours), 7 when no log is within 6; recomputed in the field after
// every block change, as the game's block updates do (no random ticks: a doomed leaf only goes when somebody breaks it)
function installLeaves(sim, bot, box = { x0: -4, x1: 18, y0: 63, y1: 76, z0: -4, z1: 16 }) {
  const recompute = () => {
    const dist = new Map(), leaves = []
    let frontier = []
    for (let x = box.x0; x <= box.x1; x++) for (let y = box.y0; y <= box.y1; y++) for (let z = box.z0; z <= box.z1; z++) {
      const name = sim.blockName(x, y, z)
      if (/_log$/.test(name)) frontier.push([x, y, z])
      else if (/_leaves$/.test(name)) leaves.push([x, y, z])
    }
    const isLeaf = new Set(leaves.map(c => c.join()))
    for (let d = 1; d <= 6 && frontier.length; d++) {
      const next = []
      for (const [x, y, z] of frontier) for (const [a, b, c] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
        const k = `${x + a},${y + b},${z + c}`
        if (isLeaf.has(k) && !dist.has(k)) { dist.set(k, d); next.push([x + a, y + b, z + c]) }
      }
      frontier = next
    }
    for (const cell of leaves) {
      const props = sim.blockProps(...cell), d = dist.get(cell.join()) || 7
      if (Number(props.distance) !== d) sim.set(...cell, sim.blockName(...cell), { ...props, distance: d })
    }
  }
  recompute()
  return recompute
}

// item entities: a broken log drops its log at the block's centre; items fall onto the first solid block and are picked up after a 10 tick
// delay when the player's box grown by 1 sideways and 0.5 up and down touches them (vanilla). The lab's own dig puts dirt and stone drops
// straight into the bag, as before.
function installItems(sim, bot) {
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
      if (under && under.boundingBox !== 'empty' && Math.floor(ny) < Math.floor(e.y) + 1) e.y = Math.max(ny, Math.floor(ny) + 1)
      else if (!under || under.boundingBox === 'empty') e.y = ny
      if (++entity.age < 10) continue
      if (Math.abs(e.x - p.x) <= 1.425 && Math.abs(e.z - p.z) <= 1.425 && e.y + 0.25 >= p.y - 0.5 && e.y <= p.y + 2.3) {
        sim.give(entity.itemName, entity.count)
        delete bot.entities[entity.id]
        pickups.push({ name: entity.itemName, count: entity.count, tick: sim.ticks })
      }
    }
  })
  const lying = () => Object.values(bot.entities).filter(entity => entity.name === 'item').map(entity => ({ name: entity.itemName, count: entity.count, at: entity.position.floored().toArray() }))
  return { spawn, pickups, lying }
}

async function treeWorld(context, { extra, lib, config = {} } = {}) {
  const w = await world(context, { prefix: 'treefarm-physics-', pos: TF.start, bounds: { x0: -6, x1: 30, y0: 56, y1: 84, z0: -6, z1: 20 }, inv: TF_OWN, build: sim => buildTrees(sim, { extra }) })
  const chests = installChests(w.sim, w.bot, [[TF.CHEST, [{ name: 'spruce_sapling', count: 3 }, { name: 'stick', count: 5 }]]], w.rules, w.opens, w.refusals)
  const items = installItems(w.sim, w.bot)
  const leaves = installLeaves(w.sim, w.bot)
  // dig: reach 4.5 from the eye to the block's centre, and line of sight as the rules define it (brain/los.js): a clear ray from the eye to
  // the block's centre or to one of its six face points, checked here with the lab's own shape raycast. Dig time by hardness and tool.
  const { sim, bot } = w
  const FACES = [[0, 0, 0], [0.45, 0, 0], [-0.45, 0, 0], [0, 0.45, 0], [0, -0.45, 0], [0, 0, 0.45], [0, 0, -0.45]]
  const faceVisible = (block) => FACES.some(([dx, dy, dz]) => {
    const from = w.rules.eye(), point = block.position.offset(0.5 + dx, 0.5 + dy, 0.5 + dz), offset = point.minus(from), length = offset.norm()
    const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.01)
    return !!hit && key(hit.position) === key(block.position)
  })
  const HARD = { oak_log: 2, oak_leaves: 0.2, dirt: 0.5, grass_block: 0.6, cobblestone: 2, stone: 1.5 }
  const TOOL = { oak_log: /_axe$/, oak_leaves: /_hoe$|^shears$/, dirt: /_shovel$/, grass_block: /_shovel$/, cobblestone: /_pickaxe$/, stone: /_pickaxe$/ }
  const DROPS = { dirt: 'dirt', grass_block: 'dirt', cobblestone: 'cobblestone', stone: 'cobblestone' }
  const refuse = (why, at) => { sim.refused.push({ tick: sim.ticks, why, at }); throw new Error('refused: ' + why) }
  bot.canDigBlock = (block) => !!block && block.name !== 'air' && block.name !== 'bedrock' && w.rules.distance(block) <= REACH
  const labPlace = bot.placeBlock
  bot.dig = async (block) => {
    const at = block.position.toArray(), name = block.name
    if (!bot.canDigBlock(block)) refuse('dig-out-of-reach', at)
    if (!faceVisible(block)) refuse('dig-no-line-of-sight', at)
    const hand = bot.heldItem, right = !!(hand && TOOL[name] && TOOL[name].test(hand.name))
    const ticks = Math.max(1, Math.ceil((HARD[name] ?? 1) * 30 / (right ? 6 : 1)))
    for (let i = 0; i < ticks; i++) await w.rules.nextTick()
    if (sim.blockName(...at) !== name) throw new Error('the block changed while digging')
    sim.clear(...at)
    sim.dug.push({ tick: sim.ticks, name, at })
    if (/_log$/.test(name)) items.spawn(name, 1, block.position.offset(0.5, 0.25, 0.5))
    else if (DROPS[name] && (!/stone/.test(name) || (hand && /_pickaxe$/.test(hand.name)))) sim.give(DROPS[name], 1)
    bot.emit('blockUpdate', null, bot.blockAt(block.position))
    leaves()
  }
  bot.placeBlock = async (...args) => { await labPlace(...args); leaves() }
  // the module's config, as production loads it, pointed at the lab's chest (and keepLogs low enough that the harvest is stored)
  const cfg = require('../brain/treefarm/config.json')
  const saved = { storage: cfg.storage, keepLogs: cfg.keepLogs }
  Object.assign(cfg, { storage: [TF.CHEST], keepLogs: 4 }, config)
  context.after(() => Object.assign(cfg, saved))
  const mod = (lib || require('../brain/treefarm'))(w.api)
  const logsTotal = () => w.sim.count('oak_log') + chests.held(TF.CHEST, 'oak_log') + items.lying().filter(item => item.name === 'oak_log').reduce((a, item) => a + item.count, 0)
  const standing = (cells, name) => cells.filter(cell => w.sim.blockName(...cell) === name)
  const builtKept = () => {
    assert.deepEqual(standing(TF_WALL.filter(cell => !isDoor(cell)), 'cobblestone').length, TF_WALL.filter(cell => !isDoor(cell)).length, 'the plot wall stands')
    assert.equal(standing(TF_PILLAR, 'stone').length, 3, 'the pillar stands')
    assert.equal(standing([...TF_POST, ...TF_CABIN], 'oak_log').length, 7, 'the player\'s log post and cabin corner stand')
    assert.equal(TF_POST_LEAVES.filter(cell => w.sim.blockName(...cell) === 'oak_leaves').length, TF_POST_LEAVES.length, 'the topiary leaves stand')
  }
  const ownKept = (except = []) => { for (const [item, count] of Object.entries(TF_OWN)) if (!except.includes(item)) assert.equal(w.sim.count(item), count, `the bot's own ${item}`) }
  // what a harvest may touch: the plot trees' logs and their natural leaves, dirt it placed itself; saplings on the trunk bases, dirt pillars
  // in the trunk column or a free ground cell next to the tree (README: a branch out of reach gets its own pillar), each taken down again
  const harvestOnly = {
    digOk: dig => (dig.name === 'oak_log' && inList(TF_TREE_LOGS, dig.at)) || (dig.name === 'oak_leaves' && inList(TF_TREE_LEAVES, dig.at)) || (dig.name === 'dirt' && w.sim.placed.some(place => place.name === 'dirt' && place.at.join() === dig.at.join())),
    placeOk: place => (place.name === 'oak_sapling' && TF_TREES.some(t => t.base.join() === place.at.join())) || (place.name === 'dirt' && TF_TREES.some(t => Math.abs(t.base[0] - place.at[0]) <= 3 && Math.abs(t.base[2] - place.at[2]) <= 3))
  }
  return { ...w, chests, items, mod, cfg, logsTotal, standing, builtKept, ownKept, harvestOnly }
}

test('treefarm 1: "chop trees" fells the two oaks in the walled plot through its doorway, replants both bases, picks up every log and stores the surplus in the wood chest; the player\'s log post, cabin corner, wall and pillar stand', async context => {
  const s = await treeWorld(context)
  const { sim, chests, items, walks, steps, chat } = s
  const logsBefore = s.logsTotal()
  chat('chop trees')
  const run = await s.runQueued(40000)
  if (process.env.TF_DEBUG) context.diagnostic(JSON.stringify({ logs: s.logs, walks, placed: sim.placed, dug: sim.dug.slice(0, 12) }, null, 0))
  context.diagnostic(`treefarm 1 lines ${JSON.stringify(run.lines)} inv ${JSON.stringify(sim.inv())} chest ${JSON.stringify(chests.contentsOf(TF.CHEST))} lying ${JSON.stringify(items.lying())} logs ${JSON.stringify(s.logs.filter(l => /treefarm/.test(l)).slice(-14))}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.match(run.lines.at(-1), /^Chopped 2 trees \(10 logs\), planted 2 saplings; 6 logs to the wood chest; \d+ leaves cleared by hand\. Logs on me: 4\./, run.lines.join(' | '))
  assert.deepEqual(s.standing(TF_TREE_LOGS, 'oak_log'), [], 'every log of both trees is down')
  for (const tree of TF_TREES) assert.equal(sim.blockName(...tree.base), 'oak_sapling', 'replanted at ' + tree.base)
  assert.deepEqual(items.lying(), [], 'no item left on the ground')
  assert.equal(chests.held(TF.CHEST, 'oak_log'), 6)
  assert.equal(sim.count('oak_log'), 4, 'keepLogs stay in the bag')
  assert.equal(s.logsTotal(), logsBefore + 10, 'every felled log is in the bag or the chest')
  assert.deepEqual(chests.contentsOf(TF.CHEST), { spruce_sapling: 3, stick: 5, oak_log: 6 }, 'the chest\'s own saplings and sticks stay')
  s.builtKept()
  s.ownKept(['oak_sapling'])
  assert.equal(sim.count('oak_sapling'), 2, 'one sapling of the bag per trunk base')
  assert.equal(sim.placed.filter(place => place.name === 'dirt').length, sim.dug.filter(dig => dig.name === 'dirt').length, 'every pillar block it placed was taken down')
  const leavesLeft = s.standing(TF_TREE_LEAVES, 'oak_leaves').length
  s.opensInReach()
  const fair = playedFairly(sim, walks, steps, s.harvestOnly)
  context.diagnostic(`treefarm 1 ${JSON.stringify({ runTicks: run.ticks, leavesLeft, pickups: items.pickups.length, opens: s.opens.length, ...fair })}`)
})

// the plot's doorway bricked up by a player: the trees are in sight range of the scan but walled off
const closeDoor = sim => { for (const cell of TF_DOOR) sim.set(...cell, 'cobblestone') }
// the module with its engine swapped for a copy with one text change (index.js requires ./engine when it is compiled)
function treefarmWithEngine(changes) {
  const engineFile = require.resolve('../brain/treefarm/engine')
  require('../brain/treefarm/engine')
  const cached = require.cache[engineFile], real = cached.exports
  cached.exports = mutant('../brain/treefarm/engine', changes)
  try { return mutant('../brain/treefarm', [["const createEngine = require('./engine')", "const createEngine = require('./engine')"]]) } finally { cached.exports = real }
}

test('treefarm 2: the plot walled off by a player (production escalate: true): the trees are found but nothing is dug or placed; the bot says it could not get to them', async context => {
  const s = await treeWorld(context, { extra: closeDoor })
  const { sim, items, walks, steps, chat } = s
  chat('chop trees')
  const run = await s.runQueued(20000)
  context.diagnostic(`treefarm 2 lines ${JSON.stringify(run.lines)} walks ${JSON.stringify(walks.map(w => [w.label, w.ok, w.escalate]))}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.deepEqual(run.lines, ['I found trees but could not get to them.'])
  assert.ok(TF_DOOR.every(cell => sim.blockName(...cell) === 'cobblestone'), 'the bricked-up doorway stands')
  assert.equal(s.standing(TF_TREE_LOGS, 'oak_log').length, TF_TREE_LOGS.length, 'both trees stand')
  s.builtKept()
  s.ownKept()
  const at = s.bot.entity.position
  assert.ok(!(at.x >= 1 && at.x < 14 && at.z >= 1 && at.z < 12), 'still outside the plot: ' + at)
  assert.deepEqual(items.lying(), [])
  assert.equal(s.opens.length, 0)
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`treefarm 2 ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
})

test('treefarm 2 (mutation check): brain/treefarm/engine.js without its plain-walk default breaches or pillars over the player\'s wall to reach the trees', async context => {
  const lib = treefarmWithEngine([
    ['const work = Promise.resolve(tryGoto(goal, label, ms, opts || PLAIN_WALK))', 'const work = Promise.resolve(tryGoto(goal, label, ms, opts))'],
    ['...(opts || PLAIN_WALK) })', '...(opts || {}) })']
  ])
  const s = await treeWorld(context, { extra: closeDoor, lib })
  s.chat('chop trees')
  const run = await s.runQueued(30000)
  // After #825 fixed dig-mode 1x1 tower clicks, an escalating walk may pillar over Walter's wall instead of digging through it; either breaches the plain-walk contract.
  const wallDug = s.sim.dug.filter(dig => inList(TF_WALL, dig.at))
  const pillared = s.sim.placed.filter(p => !/sapling/.test(p.name))
  assert.ok(wallDug.length > 0 || pillared.length > 0, 'the escalating walk breached or pillared over the player\'s wall: ' + JSON.stringify({ dug: s.sim.dug.slice(0, 8), placed: pillared.slice(0, 8) }))
  context.diagnostic(`treefarm 2 mutant ${JSON.stringify({ lines: run.lines, wallDug: wallDug.map(d => d.name + '@' + d.at.join(',')), pillared: pillared.map(p => p.name + '@' + p.at.join(',')) })}`)
})

// a player boxes the wood chest in (every cell round it from y 64 to 65, the top covered): no way to reach it or see it
const TF_CHEST_BOX = []
for (let x = 19; x <= 21; x++) for (let y = 64; y <= 65; y++) for (let z = 1; z <= 3; z++) if (!(x === 20 && y === 64 && z === 2)) TF_CHEST_BOX.push([x, y, z])
const boxChest = sim => { for (const cell of TF_CHEST_BOX) sim.set(...cell, 'cobblestone') }

test('treefarm 2b: the wood chest boxed in by a player: the harvest goes on, nothing is dug to the chest, no log is dropped, and the bot says the chest is out of reach (not "full")', async context => {
  const s = await treeWorld(context, { extra: boxChest })
  const { sim, chests, items, walks, steps, chat } = s
  chat('chop trees')
  const run = await s.runQueued(40000)
  context.diagnostic(`treefarm 2b lines ${JSON.stringify(run.lines)} inv ${JSON.stringify(sim.inv())}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.match(run.lines.at(-1), /^Chopped 2 trees \(10 logs\), planted 2 saplings; \d+ leaves cleared by hand\. Logs on me: 10\. I could not get into the wood chest at 20 64 2: 6 logs stay in my bag\.$/, run.lines.join(' | '))
  assert.ok(!/full/.test(run.lines.at(-1)), 'the chest is not full, it is out of reach')
  assert.ok(TF_CHEST_BOX.every(cell => sim.blockName(...cell) === 'cobblestone'), 'the box stands')
  assert.equal(chests.held(TF.CHEST, 'oak_log'), 0)
  assert.equal(sim.count('oak_log'), 10, 'every log kept in the bag, none dropped')
  assert.deepEqual(items.lying(), [])
  s.builtKept()
  s.ownKept(['oak_sapling'])
  s.opensInReach()
  const fair = playedFairly(sim, walks, steps, s.harvestOnly)
  context.diagnostic(`treefarm 2b ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
})

test('treefarm 2c: the wood chest in reach and in view but the server never answers the open (a desync): the run does not hang; it keeps the logs and says so', async context => {
  const s = await treeWorld(context)
  const { sim, chests, items, walks, steps, bot, chat } = s
  const unanswered = []
  const open = bot.openContainer
  bot.openContainer = (block) => {
    if (key(block.position) !== TF.CHEST.join(',')) return open(block)
    unanswered.push({ tick: sim.ticks, distance: +s.rules.distance(block).toFixed(2), seen: s.rules.seen(block) })
    return new Promise(() => {})
  }
  chat('chop trees')
  const run = await s.runQueued(20000)
  context.diagnostic(`treefarm 2c lines ${JSON.stringify(run.lines)} unanswered ${JSON.stringify(unanswered)}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.ok(unanswered.length >= 1 && unanswered.every(o => o.distance <= REACH && o.seen), 'it asked from within reach and in view: ' + JSON.stringify(unanswered))
  assert.match(run.lines.at(-1), /^Chopped 2 trees \(10 logs\), planted 2 saplings; \d+ leaves cleared by hand\. Logs on me: 10\. I could not get into the wood chest at 20 64 2: 6 logs stay in my bag\.$/, run.lines.join(' | '))
  assert.equal(sim.count('oak_log'), 10)
  assert.equal(chests.held(TF.CHEST, 'oak_log'), 0)
  assert.deepEqual(items.lying(), [])
  s.builtKept()
  const fair = playedFairly(sim, walks, steps, s.harvestOnly)
  context.diagnostic(`treefarm 2c ${JSON.stringify({ runTicks: run.ticks, unanswered: unanswered.length, ...fair })}`)
})

test('treefarm 3: "stop chopping" halfway up the first tree: the stop is clean (off the pillar, nothing held); the next "chop trees" finishes that tree, replants its base and picks up its logs', async context => {
  const s = await treeWorld(context)
  const { sim, chests, items, walks, steps, mod, chat } = s
  chat('chop trees')
  let stoppedAt = null
  const stopped = await s.runQueued(20000, {
    during: ctx => {
      const cut = sim.dug.filter(dig => dig.name === 'oak_log').length
      if (stoppedAt || cut < 2) return
      stoppedAt = { tick: sim.ticks, cut, line: chat('stop chopping') }
      ctx.abort()
    }
  })
  context.diagnostic(`treefarm 3 stopped ${JSON.stringify({ stoppedAt, lines: stopped.lines, lying: items.lying(), state: { pillar: mod.state.pillar, pending: mod.state.pending, felling: mod.state.felling } })}`)
  assert.ok(stoppedAt, 'the stop came during the felling')
  assert.equal(stopped.error && stopped.error.name, 'AbortError')
  assert.equal(mod.state.pillar, null, 'not left up on a pillar')
  await sim.run(null, 40)                                   // the logs cut before the stop land
  const half = playedFairly(sim, walks, steps, s.harvestOnly)

  chat('chop trees')
  const again = await s.runQueued(40000)
  context.diagnostic(`treefarm 3 again ${JSON.stringify({ lines: again.lines, inv: sim.inv(), lying: items.lying(), chest: chests.contentsOf(TF.CHEST), standing: s.standing(TF_TREE_LOGS, 'oak_log'), pending: mod.state.pending })}`)
  assert.equal(again.error, undefined, String(again.error && again.error.stack))
  assert.deepEqual(s.standing(TF_TREE_LOGS, 'oak_log'), [], 'no log of either tree is left standing (or floating)')
  for (const tree of TF_TREES) assert.equal(sim.blockName(...tree.base), 'oak_sapling', 'replanted at ' + tree.base)
  assert.deepEqual(items.lying(), [], 'no item left on the ground')
  assert.equal(s.logsTotal(), 10, 'all ten logs picked up')
  assert.deepEqual(mod.state.pending, [])
  s.builtKept()
  s.ownKept(['oak_sapling'])
  assert.equal(sim.placed.filter(place => place.name === 'dirt').length, sim.dug.filter(dig => dig.name === 'dirt').length, 'every pillar block it placed was taken down')
  s.opensInReach()
  const fair = playedFairly(sim, walks, steps, s.harvestOnly)
  context.diagnostic(`treefarm 3 ${JSON.stringify({ stoppedAt, half, againTicks: again.ticks, lines: again.lines, ...fair })}`)
})
