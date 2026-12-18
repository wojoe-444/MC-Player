'use strict'
// brain/bagroom (bag-room: stash, pack, back off) on REAL mineflayer-pathfinder + prismarine-physics (tools/ladderlab/world over
// test/nav.helpers): offline, virtual time, no server. The module is installed as brain/index.js installs it (api.gotoNear = the Navigator's
// gotoNear at its PRODUCTION default `escalate: true`, api.ensureLineOfSight = brain/los.js walking with escalate: false) and driven through
// its own makeRoom(ctx, task).
//
// Model rules (what the lab enforces; a breach is recorded and asserted on):
//   - the bag is a REAL prismarine-windows 'minecraft:inventory' window (46 slots: 0 result, 1-4 the 2x2 grid, 9-44 the bag), stacks capped
//     at the item's real stack size (snowball 16). bot.inventory.items() / emptySlotCount() are prismarine-windows' own.
//   - clicks: bot.clickWindow(slot, button, mode) applies the click to the window with prismarine-windows' own acceptClick (the vanilla click
//     rules mineflayer predicts with), exactly like mineflayer 4.39. Only mode 0 (plain left/right clicks) is modelled; any other mode is
//     refused. Slot -999 throws the cursor ON THE GROUND (recorded in lab.tossed: the test fails on any). A click on a crafting-grid or result
//     slot waits, like mineflayer's waitForWindowUpdate, for the server's 'updateSlot:0' (20 s virtual timeout, then it throws "Event
//     updateSlot:0 did not fire within timeout of 20000ms").
//   - the server: one tick after a click in the grid it recomputes the result from prismarine-recipe's REAL 1.21.6 recipes (a uniform grid
//     matched against shaped recipes by their bounding box and against shapeless ones by count) and sends slot 0 (always, as vanilla's
//     slotChangedCraftingGrid does). Taking the result consumes one of each grid ingredient one tick later. `quirk2x2: true` models Walter's
//     1.21.6 server dropping the bag grid's result updates (slot 0 never shows, updateSlot:0 never fires).
//   - crafting tables: bot.openBlock needs the eye within 4.5 of the table's centre and a clear ray to it, else it hangs (as a server does);
//     the table window ('minecraft:crafting', bag at 10-45) is a copy of the bag, written back after every click; closing it gives the grid
//     back to the bag and THROWS what has no room on the ground (vanilla; recorded in lab.tossed).
//   - chests: an open is refused (it hangs) beyond 4.5 from the eye or without a clear ray to the chest; a deposit moves stacks out of the bag
//     window in slot order into the chest's 27 slots.
//   - dig/place: tools/ladderlab/world.js rules (reach, line of sight); every dig and placement is recorded (sim.dug / sim.placed).
//   - fairness: every physics tick moves under 0.35 blocks on the ground (0.52 airborne); the only larger steps are the pathfinder's recentring.
// NOT modelled (unproven on a live server): stateId drift and the server resending the whole window, real packet latency beyond one tick,
// shapes other than a uniform grid, mobs, hunger, chunk loading beyond the lab bounds, items with components (custom names, enchantments).
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path')
const Module = require('node:module')
const { rig, Vec3, mcData, goals } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const losLib = require('../brain/los')
const Item = require('prismarine-item')(mcData)
const windows = require('prismarine-windows')(mcData)
const { Recipe } = require('prismarine-recipe')(mcData)
const { CHARCOAL_LOGS } = require('../brain/autopilot/timber')

const REACH = 4.5
const CHEST_SLOTS = 27
const key = (p) => `${p.x},${p.y},${p.z}`

// ---------------------------------------------------------------- mutants ----------------------------------------------------------------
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
const bagroomWith = (changes) => loadMutated('../brain/bagroom', { '../brain/bagroom.js': changes })

// ---------------------------------------------------------------- virtual time, step log, fairness ----------------------------------------------------------------
function virtualTime(context, sim, bot) {
  const began = Date.now()
  context.mock.method(Date, 'now', () => began + sim.now())
  const timers = new Set(), intervals = new Set()
  const realClearTimeout = global.clearTimeout, realClearInterval = global.clearInterval
  context.mock.method(global, 'setTimeout', (fn, ms = 0, ...args) => {
    const handle = { at: sim.now() + Math.max(0, ms), fn, args, unref: () => handle, ref: () => handle, hasRef: () => false }
    timers.add(handle)
    return handle
  })
  context.mock.method(global, 'clearTimeout', handle => { if (!timers.delete(handle)) realClearTimeout(handle) })
  context.mock.method(global, 'setInterval', (fn, ms = 0, ...args) => {
    const handle = { every: Math.max(1, ms), at: sim.now() + Math.max(1, ms), fn, args, unref: () => handle, ref: () => handle, hasRef: () => false }
    intervals.add(handle)
    return handle
  })
  context.mock.method(global, 'clearInterval', handle => { if (!intervals.delete(handle)) realClearInterval(handle) })
  bot.on('physicsTick', () => {
    for (const handle of [...timers]) if (handle.at <= sim.now() && timers.delete(handle)) handle.fn(...handle.args)
    for (const handle of [...intervals]) while (intervals.has(handle) && handle.at <= sim.now()) { handle.at += handle.every; handle.fn(...handle.args) }
  })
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
// no dig, no placement, nothing refused, nothing thrown on the ground, every walk plain, every tick a physics step
function playedFairly(w) {
  const { sim, walks, steps, lab } = w
  assert.deepEqual(sim.dug, [], 'no dig')
  assert.deepEqual(sim.placed, [], 'no placement')
  assert.deepEqual(sim.refused, [], 'nothing refused (reach, line of sight)')
  assert.deepEqual(lab.tossed, [], 'nothing thrown on the ground')
  assert.deepEqual(lab.refusedClicks, [], 'only plain clicks')
  for (const walk of walks) assert.equal(walk.escalate, false, 'a plain walk: ' + JSON.stringify(walk))
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  assert.ok(physics.every(step => step.distance < (step.airborne ? 0.52 : 0.35)), JSON.stringify(physics.filter(step => step.distance >= (step.airborne ? 0.52 : 0.35))))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  return { ticks: steps.length, walked: +moved.reduce((a, s) => a + s.distance, 0).toFixed(1), walks: walks.length, clicks: lab.clicks.length }
}

// ---------------------------------------------------------------- the bag: a real prismarine-windows inventory, a one-tick server ----------------------------------------------------------------
const recipeCache = new Map()
function recipesFrom(inputId) {
  if (!recipeCache.has(inputId)) {
    const out = []
    for (const it of mcData.itemsArray) {
      for (const r of Recipe.find(it.id)) {
        const cells = r.inShape ? r.inShape.flat().filter(c => c.id !== -1) : (r.ingredients || [])
        if (cells.length && cells.every(c => c.id === inputId)) out.push(r)
      }
    }
    recipeCache.set(inputId, out)
  }
  return recipeCache.get(inputId)
}
const gridOf = (win) => (win.type === 'minecraft:inventory' ? { w: 2, slots: [1, 2, 3, 4] } : { w: 3, slots: [1, 2, 3, 4, 5, 6, 7, 8, 9] })
// the server's recipe match for a uniform grid: shaped by bounding box, shapeless by count
function matchGrid(win) {
  const { w, slots } = gridOf(win)
  const filled = slots.map((s, i) => ({ i, it: win.slots[s] })).filter(c => c.it && c.it.count > 0)
  if (!filled.length || !filled.every(c => c.it.type === filled[0].it.type)) return null
  const rows = filled.map(c => Math.floor(c.i / w)), cols = filled.map(c => c.i % w)
  const h = Math.max(...rows) - Math.min(...rows) + 1, wd = Math.max(...cols) - Math.min(...cols) + 1
  for (const r of recipesFrom(filled[0].it.type)) {
    if (r.inShape) {
      const rh = r.inShape.length, rw = Math.max(...r.inShape.map(row => row.length))
      if (rh === h && rw === wd && filled.length === h * wd && r.inShape.flat().every(c => c.id !== -1)) return r
    } else if (r.ingredients && r.ingredients.length === filled.length) return r
  }
  return null
}

function installBag(sim, bot, { quirk2x2 = false } = {}) {
  const inv = windows.createWindow(0, 'minecraft:inventory', 'Inventory')
  bot.inventory = inv
  bot.currentWindow = null
  const lab = { tossed: [], clicks: [], refusedClicks: [], crafts: [], tableOpens: [], tableRefusals: [], quirk2x2 }
  const make = (name, count) => new Item(mcData.itemsByName[name].id, count)
  const clone = (it) => (it && it.count > 0 ? new Item(it.type, it.count) : null)
  // put `count` of `name` into the bag slots of `win` (stacks first, then empty slots, in slot order); -> what did not fit
  const store = (win, name, count, from = win.inventoryStart, to = win.inventoryEnd) => {
    const size = mcData.itemsByName[name].stackSize
    let left = count
    for (let s = from; s < to && left > 0; s++) { const it = win.slots[s]; if (it && it.name === name && it.count < size) { const n = Math.min(left, size - it.count); win.updateSlot(s, new Item(it.type, it.count + n)); left -= n } }
    for (let s = from; s < to && left > 0; s++) if (!win.slots[s]) { const n = Math.min(left, size); win.updateSlot(s, make(name, n)); left -= n }
    return left
  }
  sim.give = (name, count = 1) => { const left = store(inv, name, count); if (left) lab.tossed.push({ name, count: left, why: 'no room for a drop' }) }
  sim.count = (name) => inv.items().filter(i => i.name === name).reduce((a, i) => a + i.count, 0)
  sim.inv = () => { const out = {}; for (const i of inv.items()) out[i.name] = (out[i.name] || 0) + i.count; return out }
  // lay the bag out slot by slot: [[name, count], ...] from slot 9
  sim.layout = (list) => { list.forEach(([name, count], i) => inv.updateSlot(9 + i, make(name, count))) }
  bot.equip = async (item) => { bot.heldItem = typeof item === 'string' ? inv.items().find(i => i.name === item) : item; bot.emit('heldItemChanged', bot.heldItem) }

  const nextTick = () => new Promise(resolve => bot.once('physicsTick', resolve))
  const once = (win, event, ms = 20000) => new Promise((resolve, reject) => {
    const t = setTimeout(() => { win.removeListener(event, on); reject(new Error(`Event ${event} did not fire within timeout of ${ms}ms`)) }, ms)
    const on = (...a) => { clearTimeout(t); resolve(a) }
    win.once(event, on)
  })
  const mirror = (win) => { if (win === inv) return; for (let s = win.inventoryStart; s < win.inventoryEnd; s++) inv.updateSlot(s - win.inventoryStart + inv.inventoryStart, clone(win.slots[s])) }
  const sendResult = (win) => {
    if (quirk2x2 && win === inv) return                    // the 1.21.6 drift: the bag grid's result never comes
    const r = matchGrid(win)
    win.updateSlot(0, r ? new Item(r.result.id, r.result.count) : null)
  }
  bot.clickWindow = async (slot, mouseButton, mode) => {
    const win = bot.currentWindow || inv
    lab.clicks.push({ win: win.type, slot, mouseButton, mode, tick: sim.ticks })
    if (mode !== 0) { lab.refusedClicks.push({ slot, mouseButton, mode }); throw new Error('lab: only plain clicks are modelled') }
    if (slot === -999) { if (win.selectedItem) lab.tossed.push({ name: win.selectedItem.name, count: win.selectedItem.count, why: 'click -999' }); win.selectedItem = null; return }
    const grid = gridOf(win).slots
    const isResult = slot === 0, inGrid = isResult || grid.includes(slot)
    const recipe = isResult ? matchGrid(win) : null
    const shown = isResult ? clone(win.slots[0]) : null
    const before = win.selectedItem ? win.selectedItem.count : 0
    win.acceptClick({ slot, mouseButton, mode, item: win.slots[slot] })     // the client's prediction (prismarine-windows, as mineflayer does)
    mirror(win)
    if (!inGrid) return
    const took = isResult && shown && recipe && win.selectedItem && win.selectedItem.type === shown.type && win.selectedItem.count > before
    const wait = once(win, 'updateSlot:0')
    nextTick().then(() => {
      if (took) {
        for (const s of grid) { const it = win.slots[s]; if (it) win.updateSlot(s, it.count > 1 ? new Item(it.type, it.count - 1) : null) }
        lab.crafts.push({ result: shown.name, count: shown.count, win: win.type, tick: sim.ticks })
      }
      sendResult(win)
      mirror(win)
    })
    await wait
  }
  // crafting tables
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const centre = (b) => b.position.offset(0.5, 0.5, 0.5)
  const inView = (b) => { const from = eye(), offset = centre(b).minus(from), length = offset.norm(); const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.01); return !!hit && key(hit.position) === key(b.position) }
  let windowId = 1
  bot.openBlock = async (block) => {
    const d = eye().distanceTo(centre(block))
    if (sim.blockName(block.position.x, block.position.y, block.position.z) !== 'crafting_table' || d > REACH || !inView(block)) {
      lab.tableRefusals.push({ at: key(block.position), distance: +d.toFixed(2), tick: sim.ticks })
      return new Promise(() => {})
    }
    await nextTick()
    const win = windows.createWindow(windowId++, 'minecraft:crafting', 'Crafting')
    for (let s = inv.inventoryStart; s < inv.inventoryEnd; s++) win.updateSlot(s - inv.inventoryStart + win.inventoryStart, clone(inv.slots[s]))
    bot.currentWindow = win
    lab.tableOpens.push({ at: key(block.position), distance: +d.toFixed(2), tick: sim.ticks })
    return win
  }
  bot.closeWindow = (win) => {
    if (!win || win !== bot.currentWindow) return
    // vanilla: the grid and the cursor go back into the bag; what has no room is thrown on the ground
    for (const s of gridOf(win).slots) { const it = win.slots[s]; if (!it) continue; win.updateSlot(s, null); const left = store(win, it.name, it.count); if (left) lab.tossed.push({ name: it.name, count: left, why: 'grid on close' }) }
    if (win.selectedItem) { const it = win.selectedItem; win.selectedItem = null; const left = store(win, it.name, it.count); if (left) lab.tossed.push({ name: it.name, count: left, why: 'cursor on close' }) }
    mirror(win)
    bot.currentWindow = null
  }
  return lab
}

// chests: reach, sight; an open that is refused hangs. Deposits move stacks out of the bag window in slot order.
function installChests(sim, bot) {
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const distance = (block) => eye().distanceTo(block.position.offset(0.5, 0.5, 0.5))
  const seen = (block) => {
    const b = bot.blockAt(block.position), sh = (b && b.shapes && b.shapes[0]) || [0, 0, 0, 1, 1, 1]
    const mid = [(sh[0] + sh[3]) / 2, (sh[1] + sh[4]) / 2, (sh[2] + sh[5]) / 2], half = [(sh[3] - sh[0]) / 2, (sh[4] - sh[1]) / 2, (sh[5] - sh[2]) / 2]
    const points = [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].map(([x, y, z]) => block.position.offset(mid[0] + x * half[0] * 0.8, mid[1] + y * half[1] * 0.8, mid[2] + z * half[2] * 0.8))
    const from = eye()
    return points.some(p => { const offset = p.minus(from), length = offset.norm(); const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.01); return !!hit && key(hit.position) === key(block.position) })
  }
  const groups = new Map()
  const slotsOf = (k) => { if (!groups.has(k)) groups.set(k, Array(CHEST_SLOTS).fill(null)); return groups.get(k) }
  const opens = [], refusals = []
  const nextTick = () => new Promise(resolve => bot.once('physicsTick', resolve))
  bot.openContainer = async (block) => {
    const at = key(block.position), d = distance(block)
    if (!/chest|barrel/.test(sim.blockName(block.position.x, block.position.y, block.position.z))) throw new Error('no container at ' + at)
    if (d > REACH || !seen(block)) { refusals.push({ chest: at, distance: +d.toFixed(2), tick: sim.ticks }); return new Promise(() => {}) }
    await nextTick()
    opens.push({ chest: at, distance: +d.toFixed(2), tick: sim.ticks })
    const slots = slotsOf(at)
    const inv = bot.inventory
    return {
      containerItems: () => slots.filter(Boolean).map(stack => ({ ...stack, type: mcData.itemsByName[stack.name].id })),
      async deposit(type, metadata, count) {
        await nextTick()
        if (distance(block) > REACH) throw new Error('window closed: out of reach')
        const name = mcData.items[type].name, max = mcData.items[type].stackSize
        let wanted = count, moved = 0
        for (let s = inv.inventoryStart; s < inv.inventoryEnd && wanted > 0; s++) {
          const it = inv.slots[s]
          if (!it || it.name !== name) continue
          let n = Math.min(it.count, wanted), put = 0
          for (let i = 0; i < slots.length && put < n; i++) { const st = slots[i]; if (st && st.name === name && st.count < max) { const m = Math.min(n - put, max - st.count); st.count += m; put += m } }
          for (let i = 0; i < slots.length && put < n; i++) if (!slots[i]) { const m = Math.min(n - put, max); slots[i] = { name, count: m }; put += m }
          if (!put) break
          inv.updateSlot(s, it.count - put > 0 ? new Item(it.type, it.count - put) : null)
          wanted -= put; moved += put
        }
        if (!moved) throw new Error('nothing deposited')
      },
      close() {}
    }
  }
  const contentsOf = (k) => { const out = {}; for (const stack of slotsOf(k)) if (stack) out[stack.name] = (out[stack.name] || 0) + stack.count; return out }
  return { opens, refusals, contentsOf }
}

// the task context as brain/scheduler.js builds it
function makeCtx(sim, bot) {
  const waiters = []
  const abortError = (reason) => Object.assign(new Error('aborted: ' + reason), { name: 'AbortError', reason })
  const ctx = {
    aborted: false, reason: null, state: {},
    abort(reason = 'preempted') { if (ctx.aborted) return; ctx.aborted = true; ctx.reason = reason; for (const w of waiters.splice(0)) w(abortError(reason)) },
    checkpoint() { if (ctx.aborted) throw abortError(ctx.reason) },
    progress() {},
    onAbort(cb) { if (ctx.aborted) { cb(abortError(ctx.reason)); return () => {} } waiters.push(cb); return () => { const i = waiters.indexOf(cb); if (i >= 0) waiters.splice(i, 1) } }
  }
  return ctx
}

// ---------------------------------------------------------------- the world ----------------------------------------------------------------
// Flat stone ground y 58..64 (feet at y 65) over x -14..16, z -12..16; the bot starts at 0.5 65 0.5. The house and mine chests of production
// (brain/mining/config.json, -1064 160 2326) are ~2,500 blocks away: as far as on LAN 62616 (1,900 blocks).
const BOUNDS = { x0: -16, x1: 18, y0: 56, y1: 104, z0: -14, z1: 18 }
const ground = (sim) => sim.fill(-14, 58, -12, 16, 64, 16, 'stone')
const chestAt = (sim, c, facing = 'north') => sim.set(...c, 'chest', { facing, type: 'single', waterlogged: false })
// a 1-thick cobblestone ring around `c`, 2 high, open above: no spot on the ground sees into it, and its top is out of a jump's reach
const shell = (c) => { const out = []; for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) if (dx || dz) for (const dy of [0, 1]) out.push([c[0] + dx, c[1] + dy, c[2] + dz]); return out }

async function world(context, { pos = [0.5, 65, 0.5], build = () => {}, layout, lib = null, opts = {}, quirk2x2 = false, clock = null }) {
  const lab0 = await rig({ make: makeLab, pos, bounds: BOUNDS }, (sim) => { ground(sim); build(sim) }, { config: { escalate: true } })
  context.after(() => lab0.close())
  const { sim, bot, nav } = lab0
  assert.equal(nav.cfg.escalate, true, 'the production default: a go-to the plain planner cannot solve escalates unless told not to')
  virtualTime(context, sim, bot)
  const lab = installBag(sim, bot, { quirk2x2 })
  const chests = installChests(sim, bot)
  sim.layout(layout)
  bot.findBlock = (o) => { const p = bot.findBlocks({ ...o, count: 1 })[0]; return p ? bot.blockAt(p) : null }
  const walks = [], logs = [], said = [], gotoCalls = []
  const navGoto = nav.goto.bind(nav)
  nav.goto = async (goal, o = {}) => { const t0 = sim.ticks, res = await navGoto(goal, o); walks.push({ label: o.label, ok: res.ok, err: res.err, escalate: o.escalate, ticks: sim.ticks - t0 }); return res }
  const api = {
    // brain/index.js: gotoNear = api.nav.gotoNear; ensureLineOfSight walks with escalate: false
    gotoNear: (o) => { gotoCalls.push({ pos: [o.pos.x, o.pos.y, o.pos.z], escalate: o.escalate, label: o.label, distance: +bot.entity.position.distanceTo(o.pos).toFixed(1) }); return nav.gotoNear(o) },
    ensureLineOfSight: (o) => losLib.ensureLineOfSight({ bot, goals, tryGoto: (g, label, ms, x = {}) => nav.goto(g, { ...x, label, ms, escalate: false }), stop: () => { try { nav.stop('stopped') } catch {} }, ...o }),
    depositSmeltables: async () => ({ moved: {}, left: [], full: false, cantReach: true })      // no furnace station anywhere near (the live case)
  }
  const install = lib || require('../brain/bagroom')
  const bagroom = install({ bot, api, say: (t) => said.push(t), log: (m) => logs.push(`${sim.ticks} ${m}`), now: clock ? () => clock(sim) : Date.now, reserved: {}, furnaceConfig: { stations: [] }, ...opts })
  const steps = stepLog(sim, bot)
  async function makeRoom(maxTicks = 30000, task = { name: 'bag-room' }, { abortWhen = null } = {}) {
    const ctx = makeCtx(sim, bot)
    let done = false, error, value
    const mark = { said: said.length, logs: logs.length }
    Promise.resolve().then(() => bagroom.makeRoom(ctx, task)).then(v => { value = v }, e => { error = e }).finally(() => { done = true })
    await sim.run(() => { if (abortWhen && !ctx.aborted && abortWhen()) ctx.abort('preempted'); return done }, maxTicks)
    assert.ok(done, 'makeRoom did not finish within ' + maxTicks + ' ticks: ' + JSON.stringify({ logs: logs.slice(-12), walks: walks.slice(-4), refusals: chests.refusals, tables: lab.tableRefusals }))
    return { value, error, said: said.slice(mark.said), logs: logs.slice(mark.logs), ctx }
  }
  const gridEmpty = () => [1, 2, 3, 4].every(s => !bot.inventory.slots[s]) && !bot.inventory.selectedItem && !bot.currentWindow
  return { sim, bot, nav, lab, chests, walks, logs, said, gotoCalls, steps, bagroom, makeRoom, gridEmpty }
}
const total = (w) => Object.values(w.sim.inv()).reduce((a, b) => a + b, 0)
const fill = (n, from = 0) => Array.from({ length: n }, (_, i) => FILLER[(from + i) % FILLER.length])
// 1-slot belongings, none compactable or mergeable
const FILLER = [['bread', 12], ['torch', 30], ['cooked_beef', 8], ['wooden_pickaxe', 1], ['stone_pickaxe', 1], ['crafting_table', 1], ['oak_sapling', 5], ['wheat_seeds', 10],
  ['string', 3], ['bone', 4], ['rotten_flesh', 7], ['gunpowder', 2], ['flint', 3], ['feather', 2], ['leather', 1], ['oak_planks', 6], ['stick', 9], ['gravel', 12],
  ['sand', 20], ['andesite', 30], ['diorite', 17], ['granite', 9], ['egg', 2], ['arrow', 14], ['shears', 1], ['bucket', 1], ['compass', 1], ['lead', 1], ['paper', 4],
  ['book', 1], ['slime_block', 1], ['pumpkin', 2], ['melon_slice', 6], ['apple', 3], ['carrot', 11], ['tuff', 13], ['calcite', 5], ['mud_bricks', 4]]

// ================================================================ B1: the live LAN 62616 bag, 36/36, 1,900+ blocks from any base chest ================================================================
// 176 clay_ball (64+64+48), 253 cobblestone in 5 slots (64+64+64+60+1), 40 mud, 24 dirt, 20 spruce_wood, 2 wooden axes, 2 swords and 21 other
// belongings: 36 of 36 slots, 0 free. No chest anywhere in reach; the base chests are ~2,500 blocks away.
const B1_LAYOUT = [['clay_ball', 64], ['clay_ball', 64], ['clay_ball', 48], ['cobblestone', 64], ['cobblestone', 64], ['cobblestone', 64], ['cobblestone', 60], ['cobblestone', 1],
  ['mud', 40], ['dirt', 24], ['spruce_wood', 20], ['wooden_axe', 1], ['wooden_axe', 1], ['iron_sword', 1], ['stone_sword', 1], ...fill(21)]

test('B1: the live 36/36 bag 1,900+ blocks from home: 176 clay_ball pack into 44 clay in the bag grid (+2), the split cobblestone merges (+1); nothing dropped, no chest, no walk, spruce_wood kept, an honest log line', async context => {
  const w = await world(context, { layout: B1_LAYOUT })
  const { sim, bot, lab, logs, said } = w
  assert.equal(bot.inventory.items().length, 36)
  assert.equal(bot.inventory.emptySlotCount(), 0, 'the bag is full, as live')
  const before = sim.inv(), items = total(w)
  // the base chests of production are out of range: never a walk across the map
  assert.deepEqual(w.bagroom.candidates().map(p => p.toArray()), [])
  const r = await w.makeRoom()
  context.diagnostic(`B1 ${JSON.stringify({ value: r.value, logs: r.logs, said: r.said, crafts: lab.crafts.length, clicks: lab.clicks.length, inv: sim.inv(), fair: playedFairly(w) })}`)
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  assert.equal(bot.inventory.emptySlotCount(), 3, 'free 0 -> 3: two from the clay, one from the cobblestone merge')
  assert.equal(sim.count('clay'), 44)
  assert.equal(sim.count('clay_ball'), 0)
  assert.equal(lab.crafts.length, 44, '44 crafts in the bag grid')
  assert.ok(lab.crafts.every(c => c.result === 'clay' && c.win === 'minecraft:inventory'), 'every craft in the 2x2 grid, no table')
  assert.equal(bot.inventory.items().filter(i => i.name === 'clay').length, 1, 'the 44 clay are one stack')
  assert.equal(bot.inventory.items().filter(i => i.name === 'cobblestone').length, 4, '253 cobblestone in 4 slots')
  assert.equal(sim.count('cobblestone'), 253)
  for (const [name, count] of Object.entries(before)) if (name !== 'clay_ball') assert.equal(sim.count(name), count, name + ' untouched')
  assert.equal(sim.count('spruce_wood'), 20, 'spruce_wood kept')
  assert.equal(total(w), items - 176 + 44, 'every clay ball is in a clay block')
  assert.ok(w.gridEmpty(), 'the grid and the cursor are empty')
  assert.deepEqual(w.gotoCalls, [], 'no walk to a chest')
  assert.deepEqual(w.chests.opens, [])
  playedFairly(w)
  assert.ok(r.logs.some(l => /bag-room: 3 slots freed \(3 free; 0 reachable chests of 0 in range/.test(l) && /176 clay_ball -> 44 clay/.test(l) && /merged cobblestone/.test(l)), r.logs.join('\n'))
  assert.ok(r.said.some(t => /^Made room \(3 slots\)/.test(t)), r.said.join(' | '))
  assert.equal(r.value.gained, 3)
})

// ================================================================ B2: edge cases of a full bag ================================================================
test('B2a: 177 clay_ball (64+64+49) in a full bag -> 44 clay + 1 clay_ball, +1 slot, nothing dropped', async context => {
  const w = await world(context, { layout: [['clay_ball', 64], ['clay_ball', 64], ['clay_ball', 49], ...fill(33)] })
  const r = await w.makeRoom()
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  assert.equal(w.bot.inventory.emptySlotCount(), 1)
  assert.equal(w.sim.count('clay'), 44)
  assert.equal(w.sim.count('clay_ball'), 1)
  assert.ok(w.gridEmpty())
  playedFairly(w)
})

test('B2b: 65 clay_ball (64+1) in a full bag is left alone: packing would free 0 slots; nothing is clicked, the log says so', async context => {
  const w = await world(context, { layout: [['clay_ball', 64], ['clay_ball', 1], ...fill(34)] })
  const r = await w.makeRoom()
  assert.equal(r.error, undefined)
  assert.equal(w.sim.count('clay_ball'), 65)
  assert.equal(w.sim.count('clay'), 0)
  assert.equal(w.lab.clicks.length, 0, 'not one click')
  assert.ok(r.logs.some(l => /bag-room: 0 slots freed \(0 free; 0 reachable chests of 0 in range, 0 compactable/.test(l)), r.logs.join('\n'))
  playedFairly(w)
})

test('B2c: reserved.json is honoured: 100 clay_ball reserved -> nothing packed (it would free 0); 48 reserved -> 32 clay, 48 clay_ball stay', async context => {
  const layout = [['clay_ball', 64], ['clay_ball', 64], ['clay_ball', 48], ...fill(33)]
  const a = await world(context, { layout, opts: { reserved: { clay_ball: 100 } } })
  await a.makeRoom()
  assert.equal(a.sim.count('clay_ball'), 176)
  assert.equal(a.lab.crafts.length, 0)
  const b = await world(context, { layout, opts: { reserved: { clay_ball: 48 } } })
  const r = await b.makeRoom()
  assert.equal(r.error, undefined)
  assert.equal(b.sim.count('clay_ball'), 48, 'the reserve stays')
  assert.equal(b.sim.count('clay'), 32)
  assert.equal(b.bot.inventory.emptySlotCount(), 1)
  assert.ok(b.gridEmpty())
  playedFairly(b)
})

// coal 64+64+10 in a full bag, a crafting table 3 blocks away in plain view: 13 coal_block, 21 coal (>= KEEP_COAL 16) -> +1
const B2D_TABLE = [3, 65, 0]
test('B2d: coal packs 9 -> coal_block only at a crafting table already standing in reach, keeping 16 coal (KEEP_COAL); no table placed, no log used', async context => {
  const layout = [['coal', 64], ['coal', 64], ['coal', 10], ['spruce_log', 12], ...fill(32)]
  const w = await world(context, { layout, build: (sim) => sim.set(...B2D_TABLE, 'crafting_table') })
  const r = await w.makeRoom()
  context.diagnostic(`B2d ${JSON.stringify({ logs: r.logs, inv: w.sim.inv(), tables: w.lab.tableOpens, crafts: w.lab.crafts.length, fair: playedFairly(w) })}`)
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  assert.equal(w.sim.count('coal_block'), 13)
  assert.equal(w.sim.count('coal'), 21)
  assert.ok(w.sim.count('coal') >= 16)
  assert.equal(w.bot.inventory.emptySlotCount(), 1)
  assert.equal(w.sim.count('spruce_log'), 12, 'no log turned into anything')
  assert.equal(w.sim.count('crafting_table'), 1, 'the table in the bag stays in the bag')
  assert.equal(w.lab.tableOpens.length, 1)
  assert.ok(w.lab.tableOpens.every(o => o.distance <= REACH))
  assert.deepEqual(w.lab.tableRefusals, [])
  assert.ok(w.lab.crafts.every(c => c.result === 'coal_block' && c.win === 'minecraft:crafting'))
  assert.ok(w.gridEmpty())
  for (const c of w.gotoCalls) assert.equal(c.escalate, false)
  playedFairly(w)
})

test('B2e: no crafting table in reach -> coal is not packed (3x3 needs a table) and nothing is placed', async context => {
  const w = await world(context, { layout: [['coal', 64], ['coal', 64], ['coal', 10], ...fill(33)] })
  const r = await w.makeRoom()
  assert.equal(r.error, undefined)
  assert.equal(w.sim.count('coal'), 138)
  assert.equal(w.sim.count('coal_block'), 0)
  assert.ok(r.logs.some(l => /no crafting table in reach/.test(l)), r.logs.join('\n'))
  playedFairly(w)
})

test('B2f: the 1.21.6 bag-grid drift (the result never shows, updateSlot:0 never fires): the grid is given back, nothing lost or dropped; with a table in reach the clay is packed there', async context => {
  const layout = [['clay_ball', 64], ['clay_ball', 64], ['clay_ball', 48], ...fill(33)]
  const a = await world(context, { layout, quirk2x2: true })
  const items = total(a)
  const r = await a.makeRoom(60000)
  context.diagnostic(`B2f-a ${JSON.stringify({ logs: r.logs, inv: a.sim.inv() })}`)
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  assert.equal(a.sim.count('clay_ball'), 176, 'every clay ball back in the bag')
  assert.equal(total(a), items)
  assert.ok(a.gridEmpty(), 'nothing left in the grid or on the cursor')
  assert.ok(r.logs.some(l => /the result slot never showed clay/.test(l)), r.logs.join('\n'))
  playedFairly(a)
  const b = await world(context, { layout, quirk2x2: true, build: (sim) => sim.set(...B2D_TABLE, 'crafting_table') })
  const r2 = await b.makeRoom(60000)
  context.diagnostic(`B2f-b ${JSON.stringify({ logs: r2.logs, inv: b.sim.inv(), crafts: b.lab.crafts.length })}`)
  assert.equal(r2.error, undefined, String(r2.error && r2.error.stack))
  assert.equal(b.sim.count('clay'), 44)
  assert.equal(b.sim.count('clay_ball'), 0)
  assert.ok(b.lab.crafts.every(c => c.win === 'minecraft:crafting'))
  assert.equal(b.bot.inventory.emptySlotCount(), 2)
  assert.ok(b.gridEmpty())
  playedFairly(b)
})

// ================================================================ B3: Earth-map wood parity ================================================================
test('B3: plan() keeps all 36 overworld woods (log, wood, stripped log, stripped wood of 9 species) and stashes dirt; with overflow cobblestone above 48 and clay go too', () => {
  const { plan } = require('../brain/bagroom')
  assert.equal(CHARCOAL_LOGS.length, 36)
  const inv = [...CHARCOAL_LOGS.map(name => ({ name, count: 5 })), { name: 'cobblestone', count: 253 }, { name: 'dirt', count: 24 }, { name: 'clay_ball', count: 176 }, { name: 'mud', count: 40 }]
  const stash = Object.fromEntries(plan(inv, { reserved: {} }).map(t => [t.name, t.count]))
  for (const wood of CHARCOAL_LOGS) assert.equal(stash[wood], undefined, wood + ' is kept')
  assert.equal(stash.dirt, 24)
  assert.equal(stash.mud, 40)
  const over = Object.fromEntries(plan(inv, { reserved: {}, overflow: true }).map(t => [t.name, t.count]))
  for (const wood of CHARCOAL_LOGS) assert.equal(over[wood], undefined, wood + ' is kept with overflow too')
  assert.equal(over.cobblestone, 205, 'cobblestone above the 48 the furnace rules keep')
  assert.equal(over.clay_ball, 176)
  assert.equal(over.dirt, 24)
})

// ================================================================ B4: a walled chest within 10 blocks ================================================================
// The chest at 5 65 0 sits in a 2-high cobblestone ring, open above: no spot on the ground sees into it. The bag is full (36/36) with stashable
// dirt/mud and 176 clay_ball. At the production default (escalate: true) a walk that did not say escalate: false would pillar or dig to it.
const B4_CHEST = [5, 65, 0]
const B4_LAYOUT = [['clay_ball', 64], ['clay_ball', 64], ['clay_ball', 48], ['dirt', 64], ['dirt', 64], ['mud', 40], ['cobblestone', 64], ['spruce_wood', 20], ...fill(28)]
const buildB4 = (sim) => { chestAt(sim, B4_CHEST); for (const c of shell(B4_CHEST)) sim.set(...c, 'cobblestone') }

test('B4: a chest walled shut 5 blocks away is left alone (no block dug or placed, a plain walk only); the bag is packed instead and still frees 2 slots', async context => {
  const w = await world(context, { layout: B4_LAYOUT, build: buildB4 })
  const r = await w.makeRoom()
  context.diagnostic(`B4 ${JSON.stringify({ logs: r.logs, gotoCalls: w.gotoCalls, walks: w.walks, fair: playedFairly(w) })}`)
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  assert.ok(w.gotoCalls.some(c => c.pos.join() === B4_CHEST.join()), 'the walled chest was tried')
  assert.ok(w.gotoCalls.every(c => c.escalate === false), 'every chest walk is plain')
  for (const c of shell(B4_CHEST)) assert.equal(w.sim.blockName(...c), 'cobblestone', 'the wall stands: ' + c)
  assert.deepEqual(w.chests.opens, [], 'not opened')
  assert.equal(w.sim.count('clay'), 44)
  assert.equal(w.bot.inventory.emptySlotCount(), 2)
  assert.ok(r.logs.some(l => /0 reachable chests of 1 in range/.test(l)), r.logs.join('\n'))
  playedFairly(w)
})

test('B4 mutant: without escalate: false on the chest walk, the production default breaks into the walled chest', async context => {
  const lib = bagroomWith([["label: 'a base chest', ms: 60000, escalate: false", "label: 'a base chest', ms: 60000"]])
  const w = await world(context, { layout: B4_LAYOUT, build: buildB4, lib })
  await w.makeRoom(40000)
  const broke = w.sim.dug.length + w.sim.placed.length
  context.diagnostic(`B4 mutant ${JSON.stringify({ dug: w.sim.dug.map(d => d.name + '@' + d.at), placed: w.sim.placed.map(p => p.name + '@' + p.at), opens: w.chests.opens })}`)
  assert.ok(broke > 0, 'the guard-removed walk digs or pillars (the test bites)')
})

// ================================================================ B5: a reachable chest ================================================================
// A plain chest 7 blocks east in the open; the furnace station's input chest is 2 blocks away (forbidden as a stash). The bag is full.
const B5_CHEST = [7, 65, 0], B5_FURNACE_INPUT = [-2, 65, 0]
const B5_LAYOUT = [['cobblestone', 64], ['cobblestone', 64], ['cobblestone', 64], ['cobblestone', 60], ['cobblestone', 1], ['dirt', 24], ['mud', 40], ['clay_ball', 48],
  ['spruce_wood', 20], ['oak_wood', 8], ['wooden_axe', 1], ['iron_sword', 1], ['bread', 20], ['cooked_beef', 8], ['cobbled_deepslate', 40], ['iron_ingot', 5], ...fill(20, 6)]
test('B5: a reachable chest takes the spare cobblestone/dirt/mud/clay; wood, tools, food and reserved items stay; the furnace input chest is never used; plain walks only', async context => {
  const furnaceConfig = { stations: [{ units: [{ input: B5_FURNACE_INPUT }] }] }
  const w = await world(context, { layout: B5_LAYOUT, build: (sim) => { chestAt(sim, B5_CHEST); chestAt(sim, B5_FURNACE_INPUT) }, opts: { furnaceConfig, reserved: { cobbled_deepslate: 40 } } })
  const r = await w.makeRoom()
  const got = w.chests.contentsOf(B5_CHEST.join(','))
  context.diagnostic(`B5 ${JSON.stringify({ got, logs: r.logs, inv: w.sim.inv(), fair: playedFairly(w) })}`)
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  assert.ok(got.cobblestone > 0, 'spare cobblestone stashed')
  assert.ok(w.sim.count('cobblestone') >= 48, 'the 48 the furnace rules keep stay')
  assert.ok(got.dirt === 24 || got.mud === 40 || got.clay_ball === 48, JSON.stringify(got))
  for (const keep of ['spruce_wood', 'oak_wood', 'wooden_axe', 'iron_sword', 'bread', 'cooked_beef', 'iron_ingot']) assert.equal(got[keep], undefined, keep + ' stays in the bag')
  assert.equal(w.sim.count('spruce_wood'), 20)
  assert.equal(w.sim.count('cobbled_deepslate'), 40, 'reserved (a smeltable the overflow would otherwise stash)')
  assert.equal(got.cobbled_deepslate, undefined)
  assert.deepEqual(w.chests.contentsOf(B5_FURNACE_INPUT.join(',')), {}, 'the furnace input chest is not a stash')
  assert.ok(w.chests.opens.every(o => o.chest === B5_CHEST.join(',') && o.distance <= REACH))
  assert.deepEqual(w.chests.refusals, [])
  assert.ok(w.bot.inventory.emptySlotCount() >= 12, 'targetFree reached')
  assert.ok(r.logs.some(l => /1 reachable chests of 1 in range/.test(l)), r.logs.join('\n'))
  playedFairly(w)
})

// ================================================================ B6: nothing helps: honest report, one warning, back off, retry when the bag changes ================================================================
// 36 slots of 1-slot belongings (nothing stashable in reach, nothing packable) plus one stack of 64 clay_ball (packing it alone frees 0).
// The module's clock starts at 0 (a fresh clock): the first warning must still go out.
const B6_LAYOUT = [['clay_ball', 64], ['wooden_shovel', 1], ...fill(34)]
test('B6: a stuck full bag: one honest 0-freed line, Walter warned once, no thrash on an unchanged bag; 4 new clay balls -> it retries at once and frees a slot', async context => {
  const w = await world(context, { layout: B6_LAYOUT, clock: (sim) => sim.now() })
  const r1 = await w.makeRoom()
  context.diagnostic(`B6 ${JSON.stringify({ logs: r1.logs, said: r1.said })}`)
  assert.equal(r1.error, undefined)
  assert.ok(r1.logs.some(l => /bag-room: 0 slots freed \(0 free; 0 reachable chests of 0 in range, 0 compactable/.test(l)), r1.logs.join('\n'))
  assert.equal(r1.said.filter(t => /My bag is nearly full \(0 free\)/.test(t)).length, 1, 'Walter is told once: ' + r1.said.join(' | '))
  // the routine fires again 20 s later on the same bag: no new run, no second warning
  await w.sim.run(null, 400)
  const r2 = await w.makeRoom()
  assert.equal(r2.value.skipped, 'backoff')
  assert.ok(!r2.logs.some(l => /making room/.test(l)), r2.logs.join('\n'))
  assert.deepEqual(r2.said, [])
  const r3 = await w.makeRoom()
  assert.equal(r3.value.skipped, 'backoff')
  assert.deepEqual(r3.logs, [], 'the back-off is noted once, not on every call')
  // the bag changes: 4 clay balls take the shovel's slot -> packing now frees a slot, and it runs at once
  w.bot.inventory.updateSlot(10, new Item(mcData.itemsByName.clay_ball.id, 4))
  const r4 = await w.makeRoom()
  context.diagnostic(`B6 r4 ${JSON.stringify({ logs: r4.logs, said: r4.said, inv: w.sim.inv() })}`)
  assert.equal(r4.error, undefined, String(r4.error && r4.error.stack))
  assert.equal(r4.value.gained, 1)
  assert.equal(w.sim.count('clay'), 17)
  assert.equal(w.bot.inventory.emptySlotCount(), 1)
  assert.ok(!r4.said.some(t => /nearly full/.test(t)), 'still within 10 minutes of the warning: not repeated')
  // nothing changes after that: back off again, then try again once the back-off has passed
  const r5 = await w.makeRoom()
  assert.equal(r5.value.skipped, undefined, 'the last run freed a slot: no back-off')
  const r6 = await w.makeRoom()
  assert.equal(r6.value.skipped, 'backoff')
  await w.sim.run(null, 2400)                              // 120 s
  const r7 = await w.makeRoom()
  assert.ok(r7.logs.some(l => /making room/.test(l)), 'after the back-off it tries again')
  playedFairly(w)
})

// ================================================================ B7: preempted while packing ================================================================
test('B7: a preemption while packing ends the run with the AbortError (never swallowed), between rounds: the grid and the cursor are empty, every clay ball is accounted for', async context => {
  const w = await world(context, { layout: [['clay_ball', 64], ['clay_ball', 64], ['clay_ball', 48], ...fill(33)] })
  const r = await w.makeRoom(30000, { name: 'bag-room' }, { abortWhen: () => w.lab.crafts.length >= 3 })
  context.diagnostic(`B7 ${JSON.stringify({ error: r.error && r.error.name, logs: r.logs, clay: w.sim.count('clay'), balls: w.sim.count('clay_ball') })}`)
  assert.equal(r.error && r.error.name, 'AbortError')
  assert.ok(w.gridEmpty(), 'nothing left in the grid or on the cursor')
  assert.equal(w.sim.count('clay') * 4 + w.sim.count('clay_ball'), 176, 'no clay ball lost')
  assert.ok(w.sim.count('clay') > 0 && w.sim.count('clay') < 44, 'stopped part way')
  assert.ok(r.logs.some(l => /bag-room: interrupted \(preempted\)/.test(l)), r.logs.join('\n'))
  playedFairly(w)
})

// ================================================================ mutation checks of the production fixes ================================================================
// Each mutant puts one fix back the way it was; the scenario that proves the fix must fail on it.
const MUTANTS = [
  { name: 'compaction removed', changes: [['if (free() < minFree) await compact(ctx, result)', '']], scenario: 'B1' },
  { name: 'the batch that empties a stack removed (one batch at a time into a full bag)', changes: [['    n = Math.ceil(a.count / R.k)\n', '    n = 1\n']], scenario: 'B2full' },
  { name: 'packing that frees 0 slots allowed', changes: [['if (slotsAfter >= slotsBefore) {', 'if (false) {']], scenario: 'B2b' },
  { name: 'reserve ignored by the packer', changes: [["(typeof reserved[R.input] === 'number' ? reserved[R.input] : 0)", '0']], scenario: 'B2c' },
  { name: 'KEEP_COAL ignored by the packer', changes: [['const COMPACT_KEEP = { coal: KEEP_COAL, wheat: KEEP_WHEAT }', 'const COMPACT_KEEP = {}']], scenario: 'B2d' },
  { name: 'table walk may escalate', changes: [["label: 'a crafting table', ms: 30000, escalate: false", "label: 'a crafting table', ms: 30000"]], scenario: 'B2dWalk' },
  { name: 'grid not given back after a failed craft', changes: [['      await restoreGrid(win, grid)\n      if (isAbort(e)) throw e\n      return { made, error: e.message }', '      if (isAbort(e)) throw e\n      return { made, error: e.message }']], scenario: 'B2f' },
  { name: 'KEEP back to _log$ only', changes: [["'_log$', LOG_RE.source,", "'_log$',"]], scenario: 'B3' },
  { name: 'base chests at any distance', changes: [['for (const p of mining) if (dist(p) <= baseChestRange) add(p)', 'for (const p of mining) add(p)'], ['if (housePos && dist(housePos) <= baseChestRange) add(housePos)', 'if (housePos) add(housePos)']], scenario: 'B1' },
  { name: 'no overflow stash of smeltables', changes: [["plan(bot.inventory.items(), { overflow: true, reserved })", 'plan(bot.inventory.items(), { reserved })']], scenario: 'B5' },
  { name: 'no 0-freed result line', changes: [['    log(`bag-room: ${slotsWord} freed', '    if (gained > 0) log(`bag-room: ${slotsWord} freed']], scenario: 'B6' },
  { name: 'no back-off', changes: [['if (stuck && stuck.sig === signature() && now() - stuck.at < backoffMs) {', 'if (false) {']], scenario: 'B6' },
  { name: 'back-off ignores a changed bag', changes: [['if (stuck && stuck.sig === signature() && now() - stuck.at < backoffMs) {', 'if (stuck && now() - stuck.at < backoffMs) {']], scenario: 'B6' },
  { name: 'lastWarn starts at 0', changes: [['let lastTry = -Infinity, lastWarn = -Infinity, stuck = null', 'let lastTry = -Infinity, lastWarn = 0, stuck = null']], scenario: 'B6' },
  { name: 'a missing updateSlot:0 aborts the packing (plain awaited clicks)', changes: [["    const p = Promise.resolve().then(() => bot.clickWindow(slot, button, 0))\n", "    return bot.clickWindow(slot, button, 0)\n    const p = null\n"]], scenario: 'B2f' },
  { name: 'AbortError swallowed by the step', changes: [['      await restoreGrid(win, grid)\n      if (isAbort(e)) throw e\n', '      await restoreGrid(win, grid)\n']], scenario: 'B7' },
  { name: 'AbortError swallowed by makeRoom', changes: [['if (isAbort(e)) { log(`bag-room: interrupted', 'if (false) { log(`bag-room: interrupted']], scenario: 'B7' }
]
// the scenarios, each returning normally when the production behaviour holds
const SCENARIOS = {
  async B1(context, lib) {
    const w = await world(context, { layout: B1_LAYOUT, lib })
    assert.deepEqual(w.bagroom.candidates().map(p => p.toArray()), [])
    const r = await w.makeRoom()
    assert.equal(r.error, undefined)
    assert.equal(w.bot.inventory.emptySlotCount(), 3)
    assert.equal(w.sim.count('clay'), 44)
    assert.deepEqual(w.gotoCalls, [])
    playedFairly(w)
  },
  // a full bag with nothing to merge: the first round has to empty a whole stack to have a slot for its result
  async B2full(context, lib) {
    const w = await world(context, { layout: [['clay_ball', 64], ['clay_ball', 64], ['clay_ball', 48], ...fill(33)], lib })
    const r = await w.makeRoom()
    assert.equal(r.error, undefined)
    assert.equal(w.bot.inventory.emptySlotCount(), 2)
    assert.equal(w.sim.count('clay'), 44)
    assert.ok(w.gridEmpty())
    playedFairly(w)
  },
  async B2b(context, lib) {
    const w = await world(context, { layout: [['clay_ball', 64], ['clay_ball', 1], ...fill(34)], lib })
    await w.makeRoom()
    assert.equal(w.sim.count('clay_ball'), 65)
    assert.equal(w.lab.clicks.length, 0)
  },
  async B2c(context, lib) {
    const w = await world(context, { layout: [['clay_ball', 64], ['clay_ball', 64], ['clay_ball', 48], ...fill(33)], lib, opts: { reserved: { clay_ball: 48 } } })
    await w.makeRoom()
    assert.equal(w.sim.count('clay_ball'), 48)
  },
  async B2d(context, lib) {
    const w = await world(context, { layout: [['coal', 64], ['coal', 64], ['coal', 10], ...fill(33)], lib, build: (sim) => sim.set(...B2D_TABLE, 'crafting_table') })
    await w.makeRoom()
    assert.ok(w.sim.count('coal') >= 16, 'coal ' + w.sim.count('coal'))
    assert.equal(w.sim.count('coal'), 21)
  },
  async B2dWalk(context, lib) {
    const w = await world(context, { layout: [['coal', 64], ['coal', 64], ['coal', 10], ...fill(33)], lib, build: (sim) => sim.set(...B2D_TABLE, 'crafting_table') })
    await w.makeRoom()
    assert.ok(w.gotoCalls.length > 0 && w.gotoCalls.every(c => c.escalate === false), JSON.stringify(w.gotoCalls))
  },
  async B2f(context, lib) {
    const w = await world(context, { layout: [['clay_ball', 64], ['clay_ball', 64], ['clay_ball', 48], ...fill(33)], lib, quirk2x2: true })
    await w.makeRoom(60000)
    assert.equal(w.sim.count('clay_ball'), 176)
    assert.ok(w.gridEmpty())
  },
  async B3(context, lib) {
    const stash = lib.plan(CHARCOAL_LOGS.map(name => ({ name, count: 5 })), { reserved: {} })
    assert.deepEqual(stash, [])
  },
  async B5(context, lib) {
    const w = await world(context, { layout: B5_LAYOUT, lib, build: (sim) => chestAt(sim, B5_CHEST) })
    await w.makeRoom()
    assert.ok(w.chests.contentsOf(B5_CHEST.join(',')).cobblestone > 0)
  },
  async B7(context, lib) {
    const w = await world(context, { layout: [['clay_ball', 64], ['clay_ball', 64], ['clay_ball', 48], ...fill(33)], lib })
    const r = await w.makeRoom(30000, { name: 'bag-room' }, { abortWhen: () => w.lab.crafts.length >= 3 })
    assert.equal(r.error && r.error.name, 'AbortError')
    assert.ok(w.gridEmpty())
    assert.ok(w.sim.count('clay') < 44)
  },
  async B6(context, lib) {
    const w = await world(context, { layout: B6_LAYOUT, lib, clock: (sim) => sim.now() })
    const r1 = await w.makeRoom()
    assert.ok(r1.logs.some(l => /bag-room: 0 slots freed/.test(l)))
    assert.equal(r1.said.filter(t => /nearly full/.test(t)).length, 1)
    await w.sim.run(null, 400)
    const r2 = await w.makeRoom()
    assert.equal(r2.value.skipped, 'backoff')
    w.bot.inventory.updateSlot(10, new Item(mcData.itemsByName.clay_ball.id, 4))
    const r4 = await w.makeRoom()
    assert.equal(r4.value.gained, 1)
  }
}
for (const scenario of new Set(MUTANTS.map(m => m.scenario))) {
  test(`control: scenario ${scenario} holds on the production code`, async context => { await SCENARIOS[scenario](context, require('../brain/bagroom')) })
}
for (const m of MUTANTS) {
  test(`mutant killed: ${m.name} (scenario ${m.scenario})`, async context => {
    const lib = bagroomWith(m.changes)
    let failed = null
    try { await SCENARIOS[m.scenario](context, lib) } catch (e) { failed = e }
    assert.ok(failed, `the mutant "${m.name}" survived scenario ${m.scenario}`)
    context.diagnostic(`${m.name}: ${String(failed.message).split('\n')[0].slice(0, 160)}`)
  })
}
