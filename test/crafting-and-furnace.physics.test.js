'use strict'
// brain/crafting (the "craft <item>" chat job, api.crafting.craft / craftMany / toolSet, chest fetching, the portable crafting table) and
// brain/furnace.js (depositSmeltables into the furnace input chest) on REAL mineflayer-pathfinder + prismarine-physics
// (tools/ladderlab/world over test/nav.helpers): offline, virtual time, no server. Both modules are wired as brain/index.js wires them:
// api.gotoNear is the Navigator's gotoNear at its PRODUCTION default `escalate: true` (a walk the plain planner cannot solve digs and
// pillars unless the caller passes `escalate: false`), api.ensureLineOfSight is brain/los.js with plain walks.
//   CF1  "craft stone pickaxe" then "craft chest": ingredients from a double chest behind a doorway and a 2-wide pillar, the crafting table
//        through a second doorway; exact bag and chest ledger, nothing dug or placed. CF1b the stone tool set (five tools, the cobblestone
//        fetched per tool: the table is far away after each chest trip). CF1c a chest of oak_wood (the Earth map's trees): planks from wood.
//        CF1d a chest at the far side of room C, where the navigator stops 4.66 from its centre: one step closer, opened within 4.5
//   CF2  the chest (CF2a) or the table (CF2b, CF2c, CF2d) sealed in a player's cobblestone room: not one wall block dug (+ control mutants
//        that dig when the guard is removed); CF2b and CF2d report it and give the fetched logs back; CF2c sets its own table down instead
//   CF3  the portable table: the bot at x = 5.85 (its box covers x = 6), a chest under the west cell, a 1-wide doorway north, Walter standing
//        south, a note block two cells west: the table goes on plain floor in view, first click, no window opened, no note tuned.
//        CF3b the bot at a cell corner with Walter and a villager beside it: occupied cells spend no try
//   CF4  depositSmeltables: raw iron, logs above the 32 kept and cobblestone above the 48 kept into the input chest behind the doorway and the
//        pillar; CF4b the input chest sealed in a player's room: nothing dug (+ control mutant); CF4c the input chest where the walk
//        stops 4.66 from its centre
//   CF5  aborts: in the middle of the walk to the chest, with the chest window open, in the walk to the input chest: AbortError, every window
//        closed, the ledger exact, the reserves kept
// Every scenario ends with playedFairly(): nothing refused, no escalation, no unauthorised dig or placement, every window closed, no
// teleport-sized step. The mutation table for every fix in brain/crafting and brain/furnace.js is in the PR (Wave 14A).
// Model rules (anything refused is recorded in sim.refused):
//   - containers (chests, the table): opened only within 4.5 blocks of the eye to the block centre and with a clear view of it (brain/los.js
//     canSee); a refused open hangs 100 ticks and fails, as mineflayer's openBlock times out. A window stops working out of reach; every
//     window opened is tracked until closed. A double chest is one 54-slot inventory opened from either half. The 4.5-to-the-centre reach is
//     this lab's strict rule (the wave's brief); a 1.21.6 vanilla server checks the block's box against 4.5 + 1 (canInteractWithBlock), so
//     the 4.66 opens of CF1c, CF1d and CF4c would pass there: those three fixes keep the bot within the stricter rule, not a live bug.
//   - place (vanilla useItemOn): a click on a block with a use while not sneaking USES it (a window opens, a note block is tuned) and places
//     nothing; the cell must be air; a solid block is refused into the box of the player (0.6 x 1.8) or any entity that blocks building; the
//     clicked face centre within 4.5 of the eye and the first shape on the ray from the eye the clicked block.
//   - dig: reach 4.5 to the centre, clear ray, vanilla dig time for the tool in hand; the drop goes into the bag (cobblestone with a pickaxe).
//   - craft (mineflayer plugins/craft.js over prismarine-recipe): a 3x3 recipe needs a table, a craft at a table needs it within 4.5 and in view;
//     each craft takes 2 ticks; "missing ingredient" when the bag lacks one. The bag has 36 slots.
// NOT modelled (unproven on a live server): the server's recipe-book fast path (bot._client is absent, so craft.js takes the slow path), item
// entities (nothing is dropped: no table is reclaimed by brain/crafting), window packet latency, other players moving, mobs, light.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const Module = require('node:module')
const { rig, Vec3, mcData, goals, Block } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSafehand = require('../brain/safehand')
const losLib = require('../brain/los')
const { Recipe } = require('prismarine-recipe')('1.21.6')

const REACH = 4.5
const key = (p) => `${p.x},${p.y},${p.z}`
const eyeOf = (bot) => bot.entity.position.offset(0, 1.62, 0)
const nextTickOf = (bot) => new Promise(resolve => bot.once('physicsTick', resolve))
const stackSize = (name) => (mcData.itemsByName[name] ? mcData.itemsByName[name].stackSize : 64)

// a copy of a production module with pieces of text changed (the mutation checks): pairs [[from, to], ...]; `deps` swaps required modules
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
// brain/crafting/index.js over a mutant of craft.js (and/or of index.js itself)
const craftingWith = ({ craft = [], index = [] } = {}) => mutant('../brain/crafting/index', index, craft.length ? { './craft': mutant('../brain/crafting/craft', craft) } : {})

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
  const intervals = new Set(), realClearInterval = global.clearInterval
  context.mock.method(global, 'setInterval', (fn, ms = 0, ...args) => {
    const handle = { at: sim.now() + Math.max(50, ms), every: Math.max(50, ms), fn, args, unref: () => handle, ref: () => handle, hasRef: () => false }
    intervals.add(handle)
    return handle
  })
  context.mock.method(global, 'clearInterval', handle => { if (!intervals.delete(handle)) realClearInterval(handle) })
  bot.on('physicsTick', () => {
    for (const handle of [...timers]) if (handle.at <= sim.now() && timers.delete(handle)) handle.fn(...handle.args)
    for (const handle of [...intervals]) if (handle.at <= sim.now() && intervals.has(handle)) { handle.at += handle.every; handle.fn(...handle.args) }
  })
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
function taskCtx(bot, sim) {
  const waiters = new Set()
  const abortError = () => Object.assign(new Error('owner cancelled'), { name: 'AbortError' })
  const ctx = {
    aborted: false, resumed: false, state: {},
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

// ---------------------------------------------------------------- the world model ----------------------------------------------------------------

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
  bot.inventory.count = (id) => bot.inventory.items().filter(it => it.type === id).reduce((n, it) => n + it.count, 0)
  // 36 slots; a stack of n items takes ceil(n / stackSize) of them
  bot.inventory.emptySlotCount = () => 36 - bot.inventory.items().reduce((s, i) => s + Math.ceil(i.count / stackSize(i.name)), 0)
  bot.clickWindow = async () => {}
  bot.currentWindow = null
}
const centre = (p) => p.offset(0.5, 0.5, 0.5)
// the first collision shape on the ray from the eye to `point` (pushed `past` beyond it) belongs to `cell`
function rayMeets(bot, point, cell, past = 0.15) {
  const from = eyeOf(bot), d = point.minus(from), len = d.norm()
  if (len < 1e-6) return true
  const hit = bot.world.raycast(from, d.scaled(1 / len), len + past)
  return !!hit && key(hit.position) === key(cell)
}

// chests (single and double), real slots, opened in reach and in view only; every window tracked until it is closed
function installContainers(sim, bot) {
  const inv = new Map()           // "x,y,z" of either half -> slots (shared by both halves of a double chest)
  const opens = [], refusals = [], windows = new Set()
  const add = (pos, stacks = [], other = null) => {
    const slots = Array(other ? 54 : 27).fill(null)
    stacks.forEach((stack, index) => { slots[index] = { ...stack } })
    inv.set(pos.join(','), slots)
    if (other) inv.set(other.join(','), slots)
    return slots
  }
  const bagItem = (name) => bot.inventory.items().find(item => item.name === name)
  const closeWin = (w) => { if (!w || w.closed) return; w.closed = true; windows.delete(w); if (bot.currentWindow === w) bot.currentWindow = null }
  bot.closeWindow = (w) => closeWin(w)
  bot.openContainer = async (block) => {
    const at = key(block.position), slots = inv.get(at)
    if (!slots) throw new Error('no container at ' + at)
    const distance = eyeOf(bot).distanceTo(centre(block.position))
    if (distance > REACH || !losLib.canSee(bot, block)) {
      refusals.push({ chest: at, distance: +distance.toFixed(2), tick: sim.ticks })
      sim.refused.push({ tick: sim.ticks, why: 'chest-open-out-of-reach-or-sight', at, d: +distance.toFixed(2) })
      for (let i = 0; i < 100; i++) await nextTickOf(bot)          // mineflayer's openBlock waits for a window that never comes
      throw new Error('Event windowOpen did not fire within timeout of 5000ms')
    }
    await nextTickOf(bot)
    const stillInReach = () => !win.closed && eyeOf(bot).distanceTo(centre(block.position)) <= REACH && inv.get(at) === slots
    const win = {
      id: opens.length + 1, type: 'minecraft:generic_9x' + (slots.length / 9), inventoryStart: slots.length, closed: false, at,
      containerItems: () => slots.filter(Boolean).map(stack => ({ ...stack, type: mcData.itemsByName[stack.name].id })),
      async withdraw(type, metadata, count) {
        await nextTickOf(bot)
        if (!stillInReach()) throw new Error('window closed: out of reach')
        const name = mcData.items[type].name, carried = bagItem(name), max = stackSize(name)
        const room = bot.inventory.emptySlotCount() * max + (carried ? (max - carried.count % max) % max : 0)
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
      close() { closeWin(win) }
    }
    if (bot.currentWindow) closeWin(bot.currentWindow)          // the server closes the old window when a new one opens
    windows.add(win)
    bot.currentWindow = win
    opens.push({ chest: at, distance: +distance.toFixed(2), tick: sim.ticks })
    if (containers.onOpen) containers.onOpen(win)
    return win
  }
  const contents = (pos) => { const o = {}; for (const s of inv.get(pos.join(',')) || []) if (s) o[s.name] = (o[s.name] || 0) + s.count; return o }
  const all = () => { const seen = new Set(), o = {}; for (const slots of inv.values()) { if (seen.has(slots)) continue; seen.add(slots); for (const s of slots) if (s) o[s.name] = (o[s.name] || 0) + s.count } return o }
  const containers = { inv, add, opens, refusals, windows, contents, all, onOpen: null }
  return containers
}

// blocks whose right-click is a use (vanilla useWithoutItem): the lab's own list, independent of the production one
const HAS_USE = /^(chest|trapped_chest|ender_chest|barrel|furnace|blast_furnace|smoker|crafting_table|crafter|hopper|dispenser|dropper|anvil|enchanting_table|brewing_stand|beacon|lectern|loom|cartography_table|grindstone|stonecutter|smithing_table|bell|note_block|jukebox|lever|repeater|comparator|daylight_detector|cake|respawn_anchor|.*_bed|.*shulker_box|.*_button|.*_fence_gate|(?!iron_).*_door|(?!iron_).*_trapdoor)$/
const BUILDS_THROUGH = /^(item|experience_orb|arrow)$/
const DROPS = { stone: ['cobblestone', true], cobblestone: ['cobblestone', true], crafting_table: ['crafting_table', false], dirt: ['dirt', false] }

function installHands(sim, bot) {
  sim.guiOpens = []
  const refuse = (why, extra) => sim.refused.push({ tick: sim.ticks, why, ...extra })
  const stillAir = (name, dest, cur) => new Error(`Server refused to place ${name} at ${dest}: the block is still ${cur ? cur.name : 'air'}`)
  const boxes = () => [bot.entity, ...Object.values(bot.entities).filter(e => e && e !== bot.entity && !BUILDS_THROUGH.test(e.name || ''))]
  const overlaps = (e, c) => {
    const p = e.position, w = (e.width || 0.6) / 2, h = e.height || 1.8
    return p.x - w < c.x + 1 && p.x + w > c.x && p.y < c.y + 1 && p.y + h > c.y && p.z - w < c.z + 1 && p.z + w > c.z
  }
  async function place(ref, face) {
    const fc = ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5)
    await bot.lookAt(fc, true)
    await nextTickOf(bot)                                           // the packet goes out, the server answers next tick
    const held = bot.heldItem, name = held ? held.name : 'nothing'
    const dest = ref.position.plus(face), cur = bot.blockAt(dest), at = dest.toArray()
    const current = bot.blockAt(ref.position)
    if (!held || held.count <= 0) { refuse('nothing-in-hand', { at }); throw stillAir(name, dest, cur) }
    if (HAS_USE.test(current.name) && !bot.controlState.sneak) {
      sim.guiOpens.push({ tick: sim.ticks, block: current.name, at: ref.position.toArray(), holding: name })
      refuse('used-the-block-instead', { at, ref: current.name })
      throw stillAir(name, dest, cur)
    }
    const d = eyeOf(bot).distanceTo(fc)
    if (d > REACH) { refuse('place-out-of-reach', { at, d: +d.toFixed(2) }); throw stillAir(name, dest, cur) }
    if (!rayMeets(bot, fc, ref.position)) { refuse('place-no-line-of-sight', { at, ref: ref.position.toArray() }); throw stillAir(name, dest, cur) }
    if (!cur || cur.name !== 'air') { refuse('cell-not-empty', { at, is: cur && cur.name }); throw stillAir(name, dest, cur) }
    if (!mcData.blocksByName[name]) { refuse('not-a-block', { at, name }); throw stillAir(name, dest, cur) }
    if (Block.fromProperties(name, {}, 0).shapes.length) {
      const who = boxes().find(e => overlaps(e, dest))
      if (who) { refuse('entity-in-the-way', { at, who: who === bot.entity ? 'self' : who.name }); throw stillAir(name, dest, cur) }
    }
    sim.set(...at, name, {})
    held.count--
    sim.placed.push({ tick: sim.ticks, name, at, ref: ref.position.toArray(), from: bot.entity.position.clone() })
    bot.emit('blockUpdate', cur, bot.blockAt(dest))
  }
  bot._placeBlockWithOptions = (ref, face) => place(ref, face)
  bot.placeBlock = (ref, face) => place(ref, face)
  bot.activateBlock = async (block) => { sim.guiOpens.push({ tick: sim.ticks, block: block.name, at: block.position.toArray(), holding: 'activate' }) }
  bot.canDigBlock = (b) => !!b && b.name !== 'air' && b.name !== 'bedrock' && eyeOf(bot).distanceTo(centre(b.position)) <= REACH
  bot.dig = async (b) => {
    const at = b.position.toArray(), name = b.name
    if (!bot.canDigBlock(b)) { refuse('dig-out-of-reach', { at }); throw new Error('dig refused') }
    if (!losLib.canSee(bot, b)) { refuse('dig-no-line-of-sight', { at }); throw new Error('dig refused') }
    const hand = bot.heldItem && bot.heldItem.count > 0 ? bot.heldItem : null
    const ticks = Math.max(1, Math.ceil(b.digTime(hand ? hand.type : null, false, false, !bot.entity.onGround, [], {}) / 50))
    for (let i = 0; i < ticks; i++) await nextTickOf(bot)
    if (sim.blockName(...at) !== name) throw new Error('the block changed while digging')
    sim.clear(...at)
    sim.dug.push({ tick: sim.ticks, name, at, held: hand ? hand.name : null, ticks })
    const drop = DROPS[name]
    if (drop && (!drop[1] || (hand && b.harvestTools && b.harvestTools[hand.type]))) sim.give(drop[0], 1)
    bot.emit('blockUpdate', b, bot.blockAt(b.position))
  }
}

function installCrafting(sim, bot) {
  sim.crafts = []
  const have = (id) => bot.inventory.count(id, null)
  const nameOf = (id) => mcData.items[id].name
  const met = (r, min, table) => (!r.requiresTable || !!table) && r.delta.every(d => have(d.id) + d.count * Math.ceil(min / r.result.count) >= 0)
  bot.recipesAll = (id, meta, table) => Recipe.find(id, meta).filter(r => !r.requiresTable || table)
  bot.recipesFor = (id, meta, min, table) => Recipe.find(id, meta).filter(r => met(r, min ?? 1, table))
  bot.craft = async (recipe, count = 1, table) => {
    const result = nameOf(recipe.result.id), ingredient = recipe.delta.filter(d => d.count < 0).map(d => nameOf(d.id)).join('+')
    if (recipe.requiresTable && !table) throw new Error('Recipe requires craftingTable, but one was not supplied')
    if (table) {
      const b = bot.blockAt(table.position), d = eyeOf(bot).distanceTo(centre(b.position))
      if (b.name !== 'crafting_table' || d > REACH || !losLib.canSee(bot, b)) {
        sim.refused.push({ tick: sim.ticks, why: 'craft-table-out-of-reach-or-sight', at: table.position.toArray(), d: +d.toFixed(2) })
        throw new Error('Event windowOpen did not fire within timeout of 20000ms')
      }
    }
    for (let i = 0; i < count; i++) {
      for (let t = 0; t < 2; t++) await nextTickOf(bot)
      if (recipe.delta.some(d => d.count < 0 && have(d.id) < -d.count)) { sim.crafts.push({ tick: sim.ticks, result, ingredient, ok: false }); throw new Error('missing ingredient') }
      for (const d of recipe.delta) {
        if (d.count > 0) sim.give(nameOf(d.id), d.count)
        else bot.inventory.items().find(it => it.type === d.id).count += d.count
      }
      sim.crafts.push({ tick: sim.ticks, result, ingredient, ok: true, table: !!table, delta: recipe.delta.map(d => [nameOf(d.id), d.count]) })
    }
  }
}

// ---------------------------------------------------------------- the base: three rooms, two doorways, a pillar ----------------------------------------------------------------
// Rock y 58..69, feet y 64 (stone floor y 63), rooms 3 high (y 64..66):
//   room A  x 0..6,  z 0..6: the bot starts at 2.5, 64, 2.5
//   doorway x 7 at z 3 (2 high)
//   room B  x 8..14, z 0..6: a 2-wide pillar at x 10, z 2..3 (floor to ceiling); the base double chest at 13,64,3 + 13,64,4; the furnace
//           station's input chest (CF4) at 13,64,3
//   doorway x 15 at z 6
//   room C  x 16..22, z 0..6: the crafting table at 20,64,2
const START = [2.5, 64, 2.5]
const BASE_CHEST = [13, 64, 3], BASE_TWIN = [13, 64, 4]
const TABLE = [20, 64, 2]
const BOUNDS = { x0: -3, x1: 26, y0: 58, y1: 70, z0: -4, z1: 10 }
function carve(sim, x0, x1, z0, z1, y1 = 66) { for (let x = x0; x <= x1; x++) for (let y = 64; y <= y1; y++) for (let z = z0; z <= z1; z++) sim.clear(x, y, z) }
function buildBase(sim, { table = true } = {}) {
  sim.fill(BOUNDS.x0, 58, BOUNDS.z0, BOUNDS.x1, 69, BOUNDS.z1, 'stone')
  carve(sim, 0, 6, 0, 6)
  sim.clear(7, 64, 3); sim.clear(7, 65, 3)
  carve(sim, 8, 14, 0, 6)
  sim.fill(10, 64, 2, 10, 66, 3, 'cobblestone')
  sim.clear(15, 64, 6); sim.clear(15, 65, 6)
  carve(sim, 16, 22, 0, 6)
  if (table) sim.set(...TABLE, 'crafting_table', {})
}
const chestProps = (type = 'single') => ({ facing: 'west', type, waterlogged: false })
// a player's sealed cobblestone room (walls, roof) with air inside: shell x x0..x1, z z0..z1, y 64..66, inside y 64..65
function sealedRoom(sim, x0, x1, z0, z1) {
  for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) for (let y = 64; y <= 66; y++) {
    if (x === x0 || x === x1 || z === z0 || z === z1 || y === 66) sim.set(x, y, z, 'cobblestone')
    else sim.clear(x, y, z)
  }
}
const sealedChestRoom = (sim) => sealedRoom(sim, 11, 14, 1, 5)          // inside x 12..13, z 2..4: the base chest stands in it
const sealedTableRoom = (sim) => sealedRoom(sim, 18, 22, 0, 4)          // inside x 19..21, z 1..3: the table stands in it
const shellCells = (x0, x1, z0, z1) => { const out = new Set(); for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) for (let y = 64; y <= 66; y++) if (x === x0 || x === x1 || z === z0 || z === z1 || y === 66) out.add(`${x},${y},${z}`); return out }

// ---------------------------------------------------------------- the rigs ----------------------------------------------------------------

async function baseRig(context, { start = START, inv = {}, build = () => {}, bounds = BOUNDS, prefix = 'craft-furnace-' } = {}) {
  const dir = tmpDir(context, prefix)
  const lab = await rig({ make: makeLab, pos: start, bounds, inv }, sim => build(sim), { config: { escalate: true } })
  context.after(() => lab.close())
  const { sim, bot, nav } = lab
  assert.equal(nav.cfg.escalate, true, 'the production default: a go-to the plain planner cannot solve escalates unless told not to')
  virtualTime(context, sim, bot)
  worldBasics(sim, bot)
  const containers = installContainers(sim, bot)
  installHands(sim, bot)
  installCrafting(sim, bot)
  bot._lastResyncAt = Infinity
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
  const walks = recordWalks(sim, nav)
  const steps = stepLog(sim, bot)
  const logs = [], said = []
  // join.js tryGoto as brain/index.js hands it to the modules (api.tryGoto): every option, escalate included, reaches nav.goto
  const tryGoto = (goal, label, ms = 45000, opts = {}) => nav.goto(goal, { label, ms, ...opts })
  // brain/index.js with the nav module loaded: api.gotoNear -> api.nav.gotoNear -> Navigator.gotoNear (the production escalate default)
  const gotoNear = (o) => nav.gotoNear(o)
  const ensureLineOfSight = (o) => losLib.ensureLineOfSight({ bot, goals, tryGoto: (g, l, ms) => tryGoto(g, l, ms, { escalate: false }), stop: () => nav.stop(), ...o })
  const safehand = makeSafehand({ bot })
  return { dir, lab, sim, bot, nav, containers, walks, steps, logs, said, tryGoto, gotoNear, ensureLineOfSight, safehand }
}

// the crafting module as brain/index.js loads it: register(api), its chat commands, a scheduler that hands the task to the test
async function craftRig(context, { chests = [], lib = require('../brain/crafting'), entities = [], ...opts } = {}) {
  const b = await baseRig(context, { prefix: 'crafting-physics-', ...opts })
  const { sim, bot, nav, containers, logs, said } = b
  const index = {}
  for (const c of chests) {
    containers.add(c.pos, c.stacks, c.twin || null)
    const items = {}; for (const s of c.stacks) items[s.name] = (items[s.name] || 0) + s.count
    index[c.pos.join(',')] = { items, at: 1 }
    if (c.twin) index[c.twin.join(',')] = { items: { ...items }, at: 1 }         // the legacy indexer lists both halves of a double chest
  }
  fs.writeFileSync(path.join(b.dir, 'chest-index.json'), JSON.stringify(index))
  for (const e of entities) bot.entities[e.id] = e
  const tasks = [], cmds = []
  const api = {
    bot, say: t => said.push(t), log: (tag, m) => logs.push(`${sim.ticks} ${tag} ${m}`), now: () => Date.now(), dir: b.dir, statePath: f => path.join(b.dir, f),
    commands: { add: c => cmds.push(c), list: () => cmds }, scheduler: { submit: (def) => { tasks.push(def); return { def } } }, PRIORITY: { CHAT: 50 },
    goals, tryGoto: b.tryGoto, stopNav: () => nav.stop(), safehand: b.safehand, gotoNear: b.gotoNear, ensureLineOfSight: b.ensureLineOfSight,
    canSee: (blk) => losLib.canSee(bot, blk), ownerName: 'OGWO'
  }
  const mod = lib(api)
  mod.start()
  const normalize = require('../brain/crafting').normalize
  const chat = (text) => { const t = normalize(text); const c = cmds.find(c => c.match('OGWO', t)); assert.ok(c, 'no command for ' + text); c.run('OGWO', text, t) }
  const dump = () => JSON.stringify({ pos: bot.entity.position, refused: sim.refused, gui: sim.guiOpens, placed: sim.placed, dug: sim.dug.slice(-6), crafts: sim.crafts.slice(-6).map(c => [c.result, c.ok, c.table]), walks: b.walks.slice(-6), inv: sim.inv(), logs: logs.slice(-10), said: said.slice(-3) })
  // one run of the last submitted task (the chat job) under a scheduler context
  async function runTask({ maxTicks = 12000, during = null } = {}) {
    const task = tasks.at(-1)
    assert.ok(task, 'no craft task submitted')
    const ctx = taskCtx(bot, sim)
    ctx.state = task.state                      // brain/scheduler.js hands the task's own state to its run()
    if (during) during(ctx, task)
    const r = await drive(sim, () => task.run(ctx), maxTicks, dump)
    return { ...r, ctx }
  }
  // a module call inside a caller's own task (api.crafting.craft / craftMany / toolSet)
  async function call(fn, { maxTicks = 12000, during = null } = {}) {
    const ctx = taskCtx(bot, sim)
    if (during) during(ctx)
    const r = await drive(sim, () => fn(ctx), maxTicks, dump)
    return { ...r, ctx }
  }
  // the ledger: everything in the bag, the chests and placed in the world now, minus what the crafts made, equals what was there at the start
  const snapshot = () => { const o = { ...containers.all() }; for (const [n, c] of Object.entries(sim.inv())) o[n] = (o[n] || 0) + c; return o }
  const start = snapshot()
  const ledger = () => {
    const now = snapshot(), net = {}
    for (const c of sim.crafts) if (c.ok) for (const [n, d] of c.delta) net[n] = (net[n] || 0) + d
    for (const p of sim.placed) now[p.name] = (now[p.name] || 0) + 1          // a placed block left the bag for the world
    for (const n of new Set([...Object.keys(start), ...Object.keys(now), ...Object.keys(net)])) assert.equal((now[n] || 0) - (net[n] || 0), start[n] || 0, `ledger of ${n}: now ${now[n] || 0}, crafted ${net[n] || 0}, at the start ${start[n] || 0}`)
  }
  return { ...b, api, mod, tasks, cmds, chat, runTask, call, dump, ledger, snapshot }
}

// the furnace upkeep as brain/index.js makes it (gotoNear and ensureLos from the integrator) with one station
const STATION = { furnace: [9, 64, 0], hopper: [9, 65, 0], fuel: [9, 66, 0], output: [8, 64, 0], input: BASE_CHEST }
async function furnaceRig(context, { lib = require('../brain/furnace'), inputStacks = [], station = STATION, ...opts } = {}) {
  const b = await baseRig(context, { prefix: 'furnace-physics-', ...opts })
  const { sim, bot, nav, containers, logs, said } = b
  containers.add(station.input, inputStacks)
  containers.add(station.output, [])
  const furnace = lib({ bot, say: t => said.push(t), goals, tryGoto: b.tryGoto, safehand: b.safehand, stopNav: () => nav.stop(), gotoNear: b.gotoNear, ensureLos: b.ensureLineOfSight,
    config: { stations: [{ id: 'S1', units: [station] }], depots: [] }, stateFile: path.join(b.dir, 'furnace-state.json'), now: () => Date.now(), log: m => logs.push(`${sim.ticks} ${m}`) })
  const dump = () => JSON.stringify({ pos: bot.entity.position, refused: sim.refused, dug: sim.dug.slice(-6), walks: b.walks.slice(-6), inv: sim.inv(), input: containers.contents(station.input), logs: logs.slice(-10), said: said.slice(-3) })
  async function deposit({ maxTicks = 9000, during = null, force = true } = {}) {
    const ctx = taskCtx(bot, sim)
    if (during) during(ctx)
    const r = await drive(sim, () => furnace.depositSmeltables(ctx, { force, quiet: true }), maxTicks, dump)
    return { ...r, ctx }
  }
  const snapshot = () => { const o = { ...containers.all() }; for (const [n, c] of Object.entries(sim.inv())) o[n] = (o[n] || 0) + c; return o }
  const start = snapshot()
  const ledger = () => assert.deepEqual(snapshot(), start, 'nothing lost or made: every item is in the bag or a chest')
  return { ...b, furnace, deposit, dump, ledger }
}

// the anti-teleport and fair-play check of every scenario: nothing refused by the lab (reach, sight, a box in the way, a block with a use, a
// chest out of reach), no escalation (no digging or pillaring by the navigator), only `allowedDig(d)` digs and `allowedPlace(p)` placements,
// every window closed, every physics tick under 0.35 blocks and at most one pathfinder recentring (< 0.85) per walk
function playedFairly(r, { allowedDig = () => false, allowedPlace = () => false } = {}) {
  const { sim, walks, steps, nav, containers } = r
  assert.deepEqual(sim.refused, [], 'nothing the lab refused: ' + r.dump())
  assert.deepEqual(sim.guiOpens, [], 'no window opened or block used by a click meant to place')
  assert.equal(nav.reach.stats.escalations, 0, 'no go-to escalated to digging or pillaring: ' + JSON.stringify({ failed: walks.filter(w => !w.ok), dug: sim.dug.slice(0, 6) }))
  for (const d of sim.dug) assert.ok(allowedDig(d), 'an unauthorised dig: ' + JSON.stringify(d))
  for (const p of sim.placed) assert.ok(allowedPlace(p), 'an unauthorised placement: ' + JSON.stringify(p))
  assert.equal(containers.windows.size, 0, 'every window closed')
  assert.equal(r.bot.currentWindow, null, 'no window left open')
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  const biggest = Math.max(0, ...physics.map(step => step.distance))
  assert.ok(biggest < 0.35, 'a teleport-sized step: ' + JSON.stringify(physics.filter(step => step.distance >= 0.35)))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  assert.ok(snaps.length <= Math.max(1, walks.length), JSON.stringify({ snaps, walks: walks.length }))
  for (const o of containers.opens) assert.ok(o.distance <= REACH, 'opened within reach: ' + JSON.stringify(o))
  return { physicsTicks: steps.length, walked: +moved.reduce((s, st) => s + st.distance, 0).toFixed(1), maxPhysicsStep: +biggest.toFixed(3), snaps: snaps.length, walks: walks.length, opens: containers.opens.length }
}
const crafted = (sim) => sim.crafts.filter(c => c.ok).map(c => [c.result, c.table])

// ---------------------------------------------------------------- CF1: fetch, walk, craft ----------------------------------------------------------------

const BASE_STOCK = [{ name: 'oak_log', count: 10 }, { name: 'cobblestone', count: 20 }, { name: 'bread', count: 5 }]

test('CF1: "craft stone pickaxe" then "craft chest": logs and cobblestone from the double chest behind the doorway and the pillar, crafted at the table through the second doorway', async context => {
  const r = await craftRig(context, { inv: { bread: 6 }, build: sim => { buildBase(sim); sim.set(...BASE_CHEST, 'chest', chestProps('right')); sim.set(...BASE_TWIN, 'chest', chestProps('left')) },
    chests: [{ pos: BASE_CHEST, twin: BASE_TWIN, stacks: BASE_STOCK }] })
  const { sim, containers, said } = r
  r.chat('craft stone pickaxe')
  const one = await r.runTask()
  assert.equal(one.error, undefined, one.error && one.error.stack)
  r.chat('craft chest')
  const two = await r.runTask()
  assert.equal(two.error, undefined, two.error && two.error.stack)
  assert.ok(said.some(t => /^Crafted 1 stone pickaxe\. Took 3 cobblestone, 1 oak log from chests\.$/i.test(t)), said.join(' | ') + r.dump())
  assert.ok(said.some(t => /^Crafted 1 chest\. Took 2 oak log from chests\.$/i.test(t)), said.join(' | ') + r.dump())
  // the double chest is counted once (both halves are indexed with the same items) and only what the plans needed came out of it
  assert.deepEqual(containers.contents(BASE_CHEST), { oak_log: 7, cobblestone: 17, bread: 5 })
  assert.deepEqual(sim.inv(), { bread: 6, stone_pickaxe: 1, chest: 1, oak_planks: 2, stick: 2 })
  // each craft of a batch is one entry; the planks and the sticks are made at the table too (it is in reach by then)
  assert.deepEqual(crafted(sim), [['oak_planks', true], ['stick', true], ['stone_pickaxe', true], ['oak_planks', true], ['oak_planks', true], ['chest', true]])
  r.ledger()
  const fair = playedFairly(r)
  assert.ok(fair.walked > 15, 'walked ' + fair.walked)
  context.diagnostic('CF1 ' + JSON.stringify({ ticks: one.ticks + two.ticks, crafts: sim.crafts.length, ...fair }))
})

test('CF1b: the stone tool set from the chest: the table is out of reach after every chest trip, the bot walks back to it each time', async context => {
  const r = await craftRig(context, { inv: { bread: 6 }, build: sim => { buildBase(sim); sim.set(...BASE_CHEST, 'chest', chestProps('right')); sim.set(...BASE_TWIN, 'chest', chestProps('left')) },
    chests: [{ pos: BASE_CHEST, twin: BASE_TWIN, stacks: BASE_STOCK }] })
  const { sim, containers } = r
  const res = await r.call(ctx => r.api.crafting.toolSet(ctx, { chests: true }), { maxTicks: 30000 })
  assert.equal(res.error, undefined, res.error && res.error.stack)
  assert.equal(res.value.ok, true, res.value.text + ' ' + r.dump())
  for (const t of ['pickaxe', 'axe', 'shovel', 'sword', 'hoe']) assert.equal(sim.count('stone_' + t), 1, t)
  assert.equal(containers.contents(BASE_CHEST).cobblestone, 20 - 11, 'exactly 11 cobblestone for the kit')
  assert.deepEqual(crafted(sim).filter(([n]) => /^stone_/.test(n)).map(([, t]) => t), [true, true, true, true, true], 'every tool at the table')
  r.ledger()
  const fair = playedFairly(r)
  context.diagnostic('CF1b ' + JSON.stringify({ ticks: res.ticks, ...fair }))
})

test('CF1c: "craft chest" from a chest of oak_wood (the Earth map\'s *_wood trunks): planks from the wood, no "missing oak planks"', async context => {
  const r = await craftRig(context, { inv: { bread: 6 }, build: sim => { buildBase(sim); sim.set(...BASE_CHEST, 'chest', chestProps()) },
    chests: [{ pos: BASE_CHEST, stacks: [{ name: 'oak_wood', count: 5 }, { name: 'stripped_spruce_log', count: 1 }] }] })
  const { sim, containers, said } = r
  r.chat('craft chest')
  assert.ok(r.tasks.length === 1, 'the job started: ' + said.join(' | '))
  const one = await r.runTask()
  assert.equal(one.error, undefined, one.error && one.error.stack)
  assert.equal(sim.count('chest'), 1, said.join(' | ') + r.dump())
  assert.deepEqual(containers.contents(BASE_CHEST), { oak_wood: 3, stripped_spruce_log: 1 })
  assert.deepEqual(crafted(sim), [['oak_planks', true], ['oak_planks', true], ['chest', true]], 'two crafts of 4 planks from the wood, the chest at the table')
  assert.ok(r.walks.some(w => w.label === 'the crafting table' && w.escalate === false), 'walked to the table')
  r.ledger()
  playedFairly(r)
})

test('CF1d: cobblestone in the base chest, logs in a chest at the far side of room C (reached from room B, as the table in CF1c): both opened from within 4.5, crafted at the table in room A', async context => {
  const FAR_CHEST = TABLE
  const r = await craftRig(context, { inv: { bread: 6 }, build: sim => { buildBase(sim, { table: false }); sim.set(4, 64, 5, 'crafting_table', {}); sim.set(...BASE_CHEST, 'chest', chestProps()); sim.set(...FAR_CHEST, 'chest', chestProps()) },
    chests: [{ pos: BASE_CHEST, stacks: [{ name: 'cobblestone', count: 20 }] }, { pos: FAR_CHEST, stacks: [{ name: 'oak_log', count: 4 }] }] })
  const { sim, containers, said } = r
  r.chat('craft stone pickaxe')
  const one = await r.runTask()
  assert.equal(one.error, undefined, one.error && one.error.stack)
  assert.equal(sim.count('stone_pickaxe'), 1, said.join(' | ') + r.dump())
  assert.deepEqual([containers.contents(BASE_CHEST), containers.contents(FAR_CHEST)], [{ cobblestone: 17 }, { oak_log: 3 }])
  assert.deepEqual(containers.opens.map(o => o.chest), [BASE_CHEST.join(','), FAR_CHEST.join(',')])
  r.ledger()
  const fair = playedFairly(r)
  context.diagnostic('CF1d ' + JSON.stringify({ ticks: one.ticks, at: containers.opens.map(o => o.distance), ...fair }))
})

// ---------------------------------------------------------------- CF2: sealed by a player ----------------------------------------------------------------

const CHEST_SHELL = shellCells(11, 14, 1, 5), TABLE_SHELL = shellCells(18, 22, 0, 4)
const CRAFT_GOTO = "const near = await api.gotoNear({ pos, radius: 3, label: 'a chest', ctx, ms: 60000, escalate: false })"
const CRAFT_GOTO_OLD = "const near = await api.gotoNear({ pos, radius: 3, label: 'a chest', ctx, ms: 60000 })"
const TABLE_GOTO = "const ok = await api.gotoNear({ pos, radius: 2, label: 'the crafting table', ctx, ms: 60000, escalate: false })"
const TABLE_GOTO_OLD = "const ok = await api.gotoNear({ pos, radius: 2, label: 'the crafting table', ctx, ms: 60000 })"

async function sealedChest(context, lib) {
  return craftRig(context, { lib, inv: { bread: 6, stone_pickaxe: 1 }, build: sim => { buildBase(sim); sealedChestRoom(sim); sim.set(...BASE_CHEST, 'chest', chestProps('right')); sim.set(...BASE_TWIN, 'chest', chestProps('left')) },
    chests: [{ pos: BASE_CHEST, twin: BASE_TWIN, stacks: BASE_STOCK }] })
}

test('CF2a: the base chest sealed in a player\'s cobblestone room: not one wall block dug, the job reports the missing logs', async context => {
  const r = await sealedChest(context)
  const { sim, containers, said } = r
  r.chat('craft chest')
  const one = await r.runTask({ maxTicks: 20000 })
  assert.equal(one.error, undefined, one.error && one.error.stack)
  for (const c of CHEST_SHELL) assert.equal(sim.blockName(...c.split(',').map(Number)), 'cobblestone', 'wall block ' + c + ' still there')
  assert.ok(said.some(t => /^Can't craft 1 chest: missing/i.test(t)), said.join(' | ') + r.dump())
  assert.deepEqual(containers.contents(BASE_CHEST), { oak_log: 10, cobblestone: 20, bread: 5 })
  assert.deepEqual(containers.opens, [])
  r.ledger()
  playedFairly(r)
})

test('CF2a (control mutant): with the chest walk left at the escalating default the bot digs into the player\'s room', async context => {
  const r = await sealedChest(context, craftingWith({ craft: [[CRAFT_GOTO, CRAFT_GOTO_OLD]] }))
  r.chat('craft chest')
  await r.runTask({ maxTicks: 20000 })
  assert.ok(r.nav.reach.stats.escalations > 0 && r.sim.dug.some(d => CHEST_SHELL.has(d.at.join(','))), 'the guard is what keeps the wall: ' + r.dump())
})

async function sealedTable(context, lib, inv = {}) {
  return craftRig(context, { lib, inv: { bread: 6, stone_pickaxe: 1, ...inv }, build: sim => { buildBase(sim); sealedTableRoom(sim); sim.set(...TABLE, 'crafting_table', {}); sim.set(...BASE_CHEST, 'chest', chestProps('right')); sim.set(...BASE_TWIN, 'chest', chestProps('left')) },
    chests: [{ pos: BASE_CHEST, twin: BASE_TWIN, stacks: BASE_STOCK }] })
}

test('CF2b: the crafting table sealed in a player\'s room: not one wall block dug, the job says so and the fetched logs go back to the chest', async context => {
  const r = await sealedTable(context)
  const { sim, containers, said } = r
  r.chat('craft chest')
  const one = await r.runTask({ maxTicks: 20000 })
  assert.equal(one.error, undefined, one.error && one.error.stack)
  for (const c of TABLE_SHELL) assert.equal(sim.blockName(...c.split(',').map(Number)), 'cobblestone', 'wall block ' + c + ' still there')
  assert.ok(said.some(t => /can't reach a crafting table/i.test(t)), said.join(' | ') + r.dump())
  assert.deepEqual(crafted(sim), [])
  assert.deepEqual(containers.contents(BASE_CHEST), { oak_log: 10, cobblestone: 20, bread: 5 }, 'what was taken for the craft is back in the chest')
  assert.deepEqual(sim.inv(), { bread: 6, stone_pickaxe: 1 })
  r.ledger()
  playedFairly(r)
})

test('CF2b (control mutant): with the table walk left at the escalating default the bot digs into the player\'s room', async context => {
  const r = await sealedTable(context, craftingWith({ craft: [[TABLE_GOTO, TABLE_GOTO_OLD]] }))
  r.chat('craft chest')
  await r.runTask({ maxTicks: 20000 })
  assert.ok(r.nav.reach.stats.escalations > 0 && r.sim.dug.some(d => TABLE_SHELL.has(d.at.join(','))), 'the guard is what keeps the wall: ' + r.dump())
})

test('CF2c: the table sealed, a caller that allows placing: the bot sets its own table down in view and crafts there, the wall untouched', async context => {
  const r = await sealedTable(context, undefined, { oak_planks: 4, cobblestone: 3, stick: 2 })
  const { sim } = r
  const res = await r.call(ctx => r.api.crafting.craft(ctx, 'stone_pickaxe', 1, { chests: false, placeTable: true }), { maxTicks: 20000 })
  assert.equal(res.error, undefined, res.error && res.error.stack)
  assert.equal(res.value.ok, true, res.value.text + ' ' + r.dump())
  assert.equal(sim.count('stone_pickaxe'), 2)
  for (const c of TABLE_SHELL) assert.equal(sim.blockName(...c.split(',').map(Number)), 'cobblestone')
  assert.deepEqual(sim.placed.map(p => p.name), ['crafting_table'])
  assert.deepEqual(crafted(sim), [['crafting_table', false], ['stone_pickaxe', true]])
  r.ledger()
  playedFairly(r, { allowedPlace: p => p.name === 'crafting_table' })
})

test('CF2d: logs from a chest at the far side of room C, the only table sealed in a player\'s room in room B: nothing dug, the logs go back into the far chest (opened from within 4.5)', async context => {
  const FAR_CHEST = TABLE
  const r = await craftRig(context, { inv: { bread: 6, stone_pickaxe: 1 }, build: sim => { buildBase(sim, { table: false }); sealedChestRoom(sim); sim.set(...BASE_CHEST, 'crafting_table', {}); sim.set(...FAR_CHEST, 'chest', chestProps()) },
    chests: [{ pos: FAR_CHEST, stacks: [{ name: 'oak_log', count: 4 }] }] })
  const { sim, containers, said } = r
  r.chat('craft chest')
  const one = await r.runTask({ maxTicks: 20000 })
  assert.equal(one.error, undefined, one.error && one.error.stack)
  for (const c of CHEST_SHELL) assert.equal(sim.blockName(...c.split(',').map(Number)), 'cobblestone', 'wall block ' + c + ' still there')
  assert.ok(said.some(t => /can't reach a crafting table.*I put back 2 oak log\.$/i.test(t)), said.join(' | ') + r.dump())
  assert.deepEqual(containers.contents(FAR_CHEST), { oak_log: 4 })
  assert.equal(containers.opens.length, 2)
  r.ledger()
  const fair = playedFairly(r)
  context.diagnostic('CF2d ' + JSON.stringify({ ticks: one.ticks, at: containers.opens.map(o => o.distance), ...fair }))
})

// ---------------------------------------------------------------- CF3: the portable table under vanilla rules ----------------------------------------------------------------
// A flat floor (stone, y 63), open sky. The bot at 5.85, 64, 5.5: its box spans x 5.55..6.15, so it stands in the cells x = 5 and x = 6.
//   west  (4, 5): the floor is a chest (a click opens it)
//   north (5, 4): a 1-wide doorway through a 2-thick cobblestone wall (z 3..4, x 0..10, y 64..66)
//   south (5, 6): Walter stands there
//   east  (6, 5): the bot's own box
//   (3, 5): the floor is a note block (a click tunes it)
const CF3_START = [5.85, 64, 5.5]
function buildCF3(sim) {
  sim.fill(-4, 58, -6, 16, 63, 16, 'stone')
  sim.set(4, 63, 5, 'chest', { facing: 'north', type: 'single', waterlogged: false })
  sim.fill(0, 64, 3, 10, 66, 4, 'cobblestone')
  for (const z of [3, 4]) { sim.clear(5, 64, z); sim.clear(5, 65, z) }
  sim.set(3, 63, 5, 'note_block', {})
}
const WALTER = { id: 60, type: 'player', name: 'player', username: 'OGWO', position: new Vec3(5.5, 64, 6.5), width: 0.6, height: 1.8, isValid: true }
const doorwayOpen = (sim) => { for (const z of [3, 4]) for (const y of [64, 65]) assert.equal(sim.blockName(5, y, z), 'air', `doorway cell 5,${y},${z} stays open`) }

test('CF3: the portable table next to the bot\'s own box, a chest floor, a doorway, Walter and a note block: plain floor in view, first click', async context => {
  const r = await craftRig(context, { start: CF3_START, bounds: { x0: -4, x1: 16, y0: 58, y1: 72, z0: -6, z1: 16 }, inv: { crafting_table: 1, cobblestone: 3, stick: 2 }, build: buildCF3, entities: [WALTER] })
  const { sim, bot } = r
  const res = await r.call(ctx => r.api.crafting.craft(ctx, 'stone_pickaxe', 1, { chests: false, placeTable: true }), { maxTicks: 4000 })
  assert.equal(res.error, undefined, res.error && res.error.stack)
  assert.equal(res.value.ok, true, res.value.text + ' ' + r.dump())
  assert.equal(sim.count('stone_pickaxe'), 1)
  assert.equal(sim.placed.length, 1, 'one click, one table: ' + r.dump())
  const at = sim.placed[0].at
  assert.deepEqual(at, [4, 64, 6], 'the first cell on plain floor in view, out of everybody\'s box and out of the doorway')
  assert.ok(losLib.canSee(bot, bot.blockAt(new Vec3(...at))))
  doorwayOpen(sim)
  assert.equal(sim.blockName(4, 63, 5), 'chest')
  assert.deepEqual(crafted(sim), [['stone_pickaxe', true]])
  r.ledger()
  const fair = playedFairly(r, { allowedPlace: p => p.name === 'crafting_table' })
  assert.ok(bot.entity.position.distanceTo(new Vec3(...CF3_START)) < 1e-9, 'the bot did not move')
  context.diagnostic('CF3 ' + JSON.stringify({ placed: at, ...fair }))
})

test('CF3b: the bot at a cell corner (x = z = 5.85: its box in four cells), Walter and a villager in the next two: no try is spent on a cell a box stands in, the table goes on the next free floor', async context => {
  const start = [5.85, 64, 5.85]
  const villager = { id: 61, type: 'passive', name: 'villager', position: new Vec3(5.5, 64, 7.5), width: 0.6, height: 1.95, isValid: true }
  const walter = { ...WALTER, position: new Vec3(4.5, 64, 6.5) }
  const r = await craftRig(context, { start, bounds: { x0: -4, x1: 16, y0: 58, y1: 72, z0: -6, z1: 16 }, inv: { crafting_table: 1, cobblestone: 3, stick: 2 }, build: buildCF3, entities: [walter, villager] })
  const { sim, bot } = r
  const res = await r.call(ctx => r.api.crafting.craft(ctx, 'stone_pickaxe', 1, { chests: false, placeTable: true }), { maxTicks: 4000 })
  assert.equal(res.error, undefined, res.error && res.error.stack)
  assert.equal(res.value.ok, true, res.value.text + ' ' + r.dump())
  assert.deepEqual(sim.placed.map(p => p.at), [[7, 64, 5]], 'one click, on the first cell nobody stands in')
  doorwayOpen(sim)
  r.ledger()
  playedFairly(r, { allowedPlace: p => p.name === 'crafting_table' })
  assert.ok(bot.entity.position.distanceTo(new Vec3(...start)) < 1e-9, 'the bot did not move')
})

// ---------------------------------------------------------------- CF4: depositSmeltables ----------------------------------------------------------------

const SMELT_BAG = { raw_iron: 20, cobblestone: 100, oak_log: 40, bread: 6, stone_pickaxe: 1, coal: 5 }

test('CF4: depositSmeltables: raw iron, logs above 32 and cobblestone above 48 into the input chest behind the doorway and the pillar', async context => {
  const r = await furnaceRig(context, { inv: SMELT_BAG, inputStacks: [{ name: 'raw_iron', count: 3 }], build: sim => { buildBase(sim); sim.set(...STATION.input, 'chest', chestProps()) } })
  const { sim, containers } = r
  const res = await r.deposit()
  assert.equal(res.error, undefined, res.error && res.error.stack)
  assert.deepEqual(res.value.moved, { raw_iron: 20, cobblestone: 52, oak_log: 8 }, r.dump())
  assert.deepEqual([res.value.full, res.value.left], [false, []])
  assert.deepEqual(containers.contents(STATION.input), { raw_iron: 23, cobblestone: 52, oak_log: 8 })
  assert.deepEqual(sim.inv(), { cobblestone: 48, oak_log: 32, bread: 6, stone_pickaxe: 1, coal: 5 }, 'the reserves and the fuel stay in the bag')
  r.ledger()
  const fair = playedFairly(r)
  assert.ok(fair.walked > 6, 'walked ' + fair.walked)
  context.diagnostic('CF4 ' + JSON.stringify({ ticks: res.ticks, ...fair }))
})

test('CF4c: an input chest at the far side of room C, the bot coming from room A (the walk stops 4.66 from its centre): opened from within 4.5 of its centre, the smeltables deposited', async context => {
  const FAR_INPUT = TABLE
  const r = await furnaceRig(context, { inv: SMELT_BAG, station: { ...STATION, input: FAR_INPUT }, build: sim => { buildBase(sim, { table: false }); sim.set(...FAR_INPUT, 'chest', chestProps()) } })
  const { sim, containers } = r
  const res = await r.deposit()
  assert.equal(res.error, undefined, res.error && res.error.stack)
  assert.deepEqual(res.value.moved, { raw_iron: 20, cobblestone: 52, oak_log: 8 }, r.dump())
  assert.deepEqual(containers.contents(FAR_INPUT), { raw_iron: 20, cobblestone: 52, oak_log: 8 })
  r.ledger()
  const fair = playedFairly(r)
  context.diagnostic('CF4c ' + JSON.stringify({ ticks: res.ticks, at: containers.opens.map(o => o.distance), ...fair }))
})

const FURNACE_MOVE = "const ok = await (gotoNearDep || gotoNear)({ bot, goals, tryGoto, ctx, pos, radius, label, ms: 60000, stop: stopNav, escalate: false })"
const FURNACE_MOVE_OLD = "const ok = await (gotoNearDep || gotoNear)({ bot, goals, tryGoto, ctx, pos, radius, label, ms: 60000, stop: stopNav })"
const sealedInput = (sim) => { buildBase(sim); sealedChestRoom(sim); sim.set(...STATION.input, 'chest', chestProps()) }

test('CF4b: the input chest sealed in a player\'s cobblestone room: nothing dug, nothing deposited, the bag kept, reported as out of reach', async context => {
  const r = await furnaceRig(context, { inv: SMELT_BAG, build: sealedInput })
  const { sim, containers } = r
  const res = await r.deposit({ maxTicks: 20000 })
  assert.equal(res.error, undefined, res.error && res.error.stack)
  for (const c of CHEST_SHELL) assert.equal(sim.blockName(...c.split(',').map(Number)), 'cobblestone', 'wall block ' + c + ' still there')
  assert.deepEqual(res.value.moved, {})
  assert.equal(res.value.full, true)
  assert.deepEqual(containers.contents(STATION.input), {})
  assert.deepEqual(sim.inv(), SMELT_BAG)
  r.ledger()
  playedFairly(r)
})

test('CF4b (control mutant): with the furnace walk left at the escalating default the bot digs into the player\'s room', async context => {
  const r = await furnaceRig(context, { lib: mutant('../brain/furnace', [[FURNACE_MOVE, FURNACE_MOVE_OLD]]), inv: SMELT_BAG, build: sealedInput })
  await r.deposit({ maxTicks: 20000 })
  assert.ok(r.nav.reach.stats.escalations > 0 && r.sim.dug.some(d => CHEST_SHELL.has(d.at.join(','))), 'the guard is what keeps the wall: ' + r.dump())
})

// ---------------------------------------------------------------- CF5: aborts ----------------------------------------------------------------

const baseWithChest = (sim) => { buildBase(sim); sim.set(...BASE_CHEST, 'chest', chestProps('right')); sim.set(...BASE_TWIN, 'chest', chestProps('left')) }

test('CF5a: "stop" in the middle of the walk to the chest: AbortError, nothing taken, no window open, the navigator stopped', async context => {
  const r = await craftRig(context, { inv: { bread: 6 }, build: baseWithChest, chests: [{ pos: BASE_CHEST, twin: BASE_TWIN, stacks: BASE_STOCK }] })
  const { sim, bot, containers } = r
  r.chat('craft stone pickaxe')
  const one = await r.runTask({ during: (ctx, task) => { const on = () => { if (bot.entity.position.x > 7.6) { bot.off('physicsTick', on); ctx.abort(); task.abort() } }; bot.on('physicsTick', on) } })
  assert.equal(one.error && one.error.name, 'AbortError', r.dump())
  assert.ok(bot.entity.position.x < 10, 'stopped in the doorway, not at the chest: ' + bot.entity.position)
  await sim.run(null, 40)
  assert.ok(Object.values(bot.controlState).every(v => !v), 'no key held after the stop')
  assert.deepEqual(containers.opens, [])
  assert.deepEqual(containers.contents(BASE_CHEST), { oak_log: 10, cobblestone: 20, bread: 5 })
  assert.deepEqual(sim.inv(), { bread: 6 })
  r.ledger()
  playedFairly(r)
})

test('CF5b: "stop" while the chest window is open: the window is closed, every item is in the chest or the bag, nothing crafted after the stop', async context => {
  const r = await craftRig(context, { inv: { bread: 6 }, build: baseWithChest, chests: [{ pos: BASE_CHEST, twin: BASE_TWIN, stacks: BASE_STOCK }] })
  const { sim, containers } = r
  r.chat('craft stone pickaxe')
  const one = await r.runTask({ during: (ctx, task) => { containers.onOpen = () => { containers.onOpen = null; ctx.abort(); task.abort() } } })
  assert.equal(one.error && one.error.name, 'AbortError', r.dump())
  assert.equal(containers.opens.length, 1)
  assert.deepEqual(crafted(sim), [])
  r.ledger()
  playedFairly(r)
})

test('CF5c: "stop" in the walk to the input chest: AbortError, the bag and the chest untouched, the reserve kept', async context => {
  const r = await furnaceRig(context, { inv: SMELT_BAG, build: sim => { buildBase(sim); sim.set(...STATION.input, 'chest', chestProps()) } })
  const { sim, bot, containers } = r
  const res = await r.deposit({ during: (ctx) => { const on = () => { if (bot.entity.position.x > 7.6) { bot.off('physicsTick', on); ctx.abort() } }; bot.on('physicsTick', on) } })
  assert.equal(res.error && res.error.name, 'AbortError', r.dump())
  assert.deepEqual(containers.opens, [])
  assert.deepEqual(sim.inv(), SMELT_BAG)
  r.ledger()
  playedFairly(r)
})

test('CF5d: "stop" while the input chest window is open: the window is closed, the reserves stay in the bag, every item accounted for', async context => {
  const r = await furnaceRig(context, { inv: SMELT_BAG, build: sim => { buildBase(sim); sim.set(...STATION.input, 'chest', chestProps()) } })
  const { sim, containers } = r
  let aborted = null
  const res = await r.deposit({ during: (ctx) => { aborted = ctx; containers.onOpen = () => { containers.onOpen = null; ctx.abort() } } })
  assert.ok(!res.error || res.error.name === 'AbortError', res.error && res.error.stack)
  assert.ok(aborted.aborted)
  assert.ok(sim.count('cobblestone') >= 48 && sim.count('oak_log') >= 32 && sim.count('coal') === 5, 'reserves kept: ' + JSON.stringify(sim.inv()))
  r.ledger()
  playedFairly(r)
})
