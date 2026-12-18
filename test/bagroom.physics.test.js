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
//   - opens (Wave 20D): bot.openBlock is mineflayer's: activateBlock, then once(bot, 'windowOpen') with its 20 s timeout. A refused open gets
//     no window; its listener stays 20 s and takes the NEXT window that opens, whoever asked for it (a real client does the same).
//   - crafting tables: an open needs the eye within 4.5 of the table's centre and a clear ray to it, else the server never answers;
//     the table window ('minecraft:crafting', bag at 10-45) is a copy of the bag, written back after every click; closing it gives the grid
//     back to the bag and THROWS what has no room on the ground (vanilla; recorded in lab.tossed).
//   - chests: an open is refused (never answered) beyond 4.5 from the eye to the centre, without a clear ray to the chest, under an opaque full
//     block on its lid (vanilla ChestBlock.isChestBlockedAt) or with a cat on it; a deposit moves stacks out of the bag window in slot order
//     into the chest's 27 slots; a deposit into a closed window is recorded (chests.closedDeposits).
//   - bot.toss / bot.tossStack are recorded as thrown on the ground (lab.tossed: the test fails on any).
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
  // throwing anything on the ground is forbidden: recorded, and the test fails on it
  bot.toss = async (type, metadata, count) => { lab.tossed.push({ type, count, why: 'bot.toss' }) }
  bot.tossStack = async (item) => { lab.tossed.push({ name: item && item.name, count: item && item.count, why: 'bot.tossStack' }) }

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
  // mineflayer 4.39 openBlock: activateBlock, then once(bot, 'windowOpen') with its 20 s timeout. An open the server refuses never gets a
  // window: its listener stays for 20 s and takes the NEXT window that opens, whoever asked for it (as on a real client).
  lab.windowId = 1
  lab.activators = []
  lab.windowOpens = []
  lab.lateWindows = []                                       // windows a stale (given-up) open received
  const onceBot = (event, ms = 20000) => new Promise((resolve, reject) => {
    const t = setTimeout(() => { bot.removeListener(event, on); reject(new Error(`Event ${event} did not fire within timeout of ${ms}ms`)) }, ms)
    const on = (...a) => { clearTimeout(t); resolve(a) }
    bot.once(event, on)
  })
  lab.openWindow = (win) => { bot.currentWindow = win; lab.windowOpens.push({ id: win.id, type: win.type, tick: sim.ticks }); bot.emit('windowOpen', win) }
  lab.activators.push((block) => {
    if (sim.blockName(block.position.x, block.position.y, block.position.z) !== 'crafting_table') return false
    const d = eye().distanceTo(centre(block))
    if (d > REACH || !inView(block)) { lab.tableRefusals.push({ at: key(block.position), distance: +d.toFixed(2), tick: sim.ticks }); return true }
    nextTick().then(() => {
      const win = windows.createWindow(lab.windowId++, 'minecraft:crafting', 'Crafting')
      for (let s = inv.inventoryStart; s < inv.inventoryEnd; s++) win.updateSlot(s - inv.inventoryStart + win.inventoryStart, clone(inv.slots[s]))
      lab.tableOpens.push({ at: key(block.position), distance: +d.toFixed(2), tick: sim.ticks })
      lab.openWindow(win)
    })
    return true
  })
  bot.openBlock = async (block) => {
    for (const activate of lab.activators) if (activate(block)) break
    const [win] = await onceBot('windowOpen')
    return win
  }
  bot.closeWindow = (win) => {
    if (win && win.chestLab) { lab.closeChest(win); return }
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
  const opens = [], refusals = [], closes = [], closedDeposits = [], deposits = []
  const cats = new Set()                                     // chests a cat sits on: vanilla refuses the open and no client check can see why
  const nextTick = () => new Promise(resolve => bot.once('physicsTick', resolve))
  // vanilla ChestBlock.isChestBlockedAt: a chest (either half of a double chest) does not open under a redstone-conducting (opaque full) block
  const opaqueFull = (x, y, z) => { const b = bot.blockAt(new Vec3(x, y, z)); return !!b && b.boundingBox === 'block' && !b.transparent && (b.shapes || []).length === 1 && b.shapes[0].join() === '0,0,0,1,1,1' }
  const CW = { north: [1, 0], east: [0, 1], south: [-1, 0], west: [0, -1] }
  const lidBlocked = (block) => {
    const p = block.position, b = bot.blockAt(p)
    if (!/chest/.test(b.name)) return false                 // a barrel opens under anything
    const cells = [[p.x, p.z]], pr = b.getProperties()
    if (pr.type && pr.type !== 'single' && CW[pr.facing]) { const [dx, dz] = CW[pr.facing], s = pr.type === 'left' ? 1 : -1; cells.push([p.x + s * dx, p.z + s * dz]) }
    return cells.some(([x, z]) => opaqueFull(x, p.y + 1, z))
  }
  bot.lab.activators.push((block) => {
    const at = key(block.position), d = distance(block)
    if (!/chest|barrel/.test(sim.blockName(block.position.x, block.position.y, block.position.z))) return false
    const why = d > REACH ? 'reach' : !seen(block) ? 'sight' : lidBlocked(block) ? 'lid' : cats.has(at) ? 'cat' : null
    if (why) { refusals.push({ chest: at, distance: +d.toFixed(2), why, tick: sim.ticks }); return true }
    nextTick().then(() => { opens.push({ chest: at, distance: +d.toFixed(2), tick: sim.ticks }); bot.lab.openWindow(makeWindow(block, at)) })
    return true
  })
  bot.openContainer = async (block) => {
    if (!/chest|barrel/.test(block.name)) throw new Error('containerToOpen is neither a block nor an entity')
    const win = await bot.openBlock(block)
    if (!win.chestLab) throw new Error('Non-container window used as a container: ' + win.type)
    return win
  }
  bot.lab.closeChest = (win) => {
    if (win.closed) return
    win.closed = true
    closes.push({ id: win.id, chest: win.at, tick: sim.ticks, deposits: win.deposits })
    if (bot.currentWindow === win) bot.currentWindow = null
  }
  function makeWindow(block, at) {
    const slots = slotsOf(at)
    const inv = bot.inventory
    const win = {
      chestLab: true, id: bot.lab.windowId++, type: 'minecraft:generic_9x3', at, closed: false, deposits: 0,
      containerItems: () => slots.filter(Boolean).map(stack => ({ ...stack, type: mcData.itemsByName[stack.name].id })),
      async deposit(type, metadata, count) {
        if (win.closed) { closedDeposits.push({ chest: at, name: mcData.items[type].name, tick: sim.ticks }); throw new Error('the window is closed') }
        await nextTick()
        if (win.closed) { closedDeposits.push({ chest: at, name: mcData.items[type].name, tick: sim.ticks }); throw new Error('the window is closed') }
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
        win.deposits++
        deposits.push({ chest: at, name, count: moved, tick: sim.ticks })
      },
      close() { bot.closeWindow(win) }
    }
    return win
  }
  const contentsOf = (k) => { const out = {}; for (const stack of slotsOf(k)) if (stack) out[stack.name] = (out[stack.name] || 0) + stack.count; return out }
  const allStored = () => { const out = {}; for (const k of groups.keys()) for (const [n, c] of Object.entries(contentsOf(k))) out[n] = (out[n] || 0) + c; return out }
  const prefill = (k, list) => { const slots = slotsOf(k); list.forEach(([name, count], i) => { slots[i] = { name, count } }) }
  return { opens, refusals, closes, closedDeposits, deposits, cats, contentsOf, allStored, lidBlocked, prefill }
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
  bot.lab = lab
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
  { name: 'base chests at any distance', changes: [['for (const p of mining) if (dist(p) <= baseChestRange && baseOk(p)) add(p)', 'for (const p of mining) if (baseOk(p)) add(p)'], ['if (housePos && dist(housePos) <= baseChestRange && baseOk(housePos)) add(housePos)', 'if (housePos && baseOk(housePos)) add(housePos)']], scenario: 'B1' },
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

// ================================================================ Wave 20D: BRG1-BRG4 on the stricter lab ================================================================
// The lab above now also models (Wave 20D): mineflayer's openBlock (activateBlock, then once(bot, 'windowOpen') with its 20 s timeout: an open
// the server refuses keeps its listener for 20 s and takes the NEXT window that opens), vanilla's chest lid rule (a chest under an opaque full
// block does not open), a cat sitting on a chest (refused, and nothing a client can check sees why), chest windows that know when they were
// closed (a deposit into a closed window is recorded), bot.toss / bot.tossStack (recorded as thrown on the ground).
const ARMOR_WORN = [[5, 'iron_helmet'], [6, 'iron_chestplate'], [7, 'iron_leggings'], [8, 'iron_boots'], [45, 'shield']]
function wear(w) { for (const [slot, name] of ARMOR_WORN) w.bot.inventory.updateSlot(slot, new Item(mcData.itemsByName[name].id, 1)) }
// everything the bot holds (bag, grid, armour, offhand, cursor) plus everything in every lab chest, by name
function everything(w) {
  const out = {}
  const add = (n, c) => { out[n] = (out[n] || 0) + c }
  const inv = w.bot.inventory
  for (let s = 1; s <= 45; s++) { const it = inv.slots[s]; if (it && it.count > 0) add(it.name, it.count) }
  if (inv.selectedItem) add(inv.selectedItem.name, inv.selectedItem.count)
  if (w.bot.currentWindow && w.bot.currentWindow.selectedItem) add(w.bot.currentWindow.selectedItem.name, w.bot.currentWindow.selectedItem.count)
  for (const [n, c] of Object.entries(w.chests.allStored())) add(n, c)
  return out
}
// as playedFairly, and also: no chest or table open refused (reach, sight, lid, cat), no deposit into a closed window, no window left open
function playedStrictly(w) {
  const fair = playedFairly(w)
  assert.deepEqual(w.chests.refusals, [], 'no chest open refused (reach, sight, lid)')
  assert.deepEqual(w.lab.tableRefusals, [], 'no table open refused (reach, sight)')
  assert.deepEqual(w.chests.closedDeposits, [], 'no deposit into a window that was already closed')
  assert.equal(w.bot.currentWindow, null, 'no window left open')
  return fair
}
const walled = (sim, cells, name = 'cobblestone') => { for (const c of cells) sim.set(...c, name) }
// a 1-thick ring, 2 high, plus a 3x3 roof on top: a box sealed on every side
const sealed = (c) => [...shell(c), ...[-1, 0, 1].flatMap(dx => [-1, 0, 1].map(dz => [c[0] + dx, c[1] + 2, c[2] + dz]))]
// a scenario is a test on the production code, and can be replayed on a mutant (lib) by the mutation checks at the end
const SC = {}
function scenario(name, title, fn) { SC[name] = fn; test(title, context => fn(context, null)) }

// ---------------------------------------------------------------- BRG1: Walter's base room, a doorway and a pillar ----------------------------------------------------------------
// A cobblestone room east of the bot (walls x 6..12, z -4..4, 3 high), its one doorway at (6, 65..66, 0), a pillar right behind the doorway at
// (8, 65..67, 0): no straight look in. The mine storage chest (10 65 -2) and the house chest (10 65 2) stand inside. The bag is full: tools,
// worn armour + shield, food, torches, ladders, Earth-map wood (oak_wood, stripped_oak_wood), ingots, reserved.json items (redstone 30,
// raw_iron 20 of 30) and spare cobblestone, dirt, seeds, mob drops, raw_copper (a smeltable no furnace took), stone. The house chest already
// holds 24 stacks of Walter's stone (3 slots left): the bag needs both chests.
const BRG1_MINE = [10, 65, -2], BRG1_HOUSE = [10, 65, 2]
const BRG1_RESERVED = { redstone: 30, raw_iron: 20 }
const BRG1_LAYOUT = [['iron_pickaxe', 1], ['stone_axe', 1], ['iron_shovel', 1], ['iron_sword', 1], ['bread', 20], ['cooked_beef', 16], ['torch', 40], ['ladder', 20],
  ['oak_wood', 32], ['stripped_oak_wood', 16], ['oak_log', 10], ['iron_ingot', 7], ['redstone', 30], ['raw_iron', 30], ['cobblestone', 64], ['cobblestone', 64], ['cobblestone', 64],
  ['dirt', 64], ['dirt', 30], ['wheat_seeds', 40], ['rotten_flesh', 12], ['string', 6], ['bone', 9], ['raw_copper', 64], ['raw_copper', 20], ['gravel', 20], ['andesite', 30],
  ['diorite', 17], ['granite', 9], ['flint', 3], ['feather', 2], ['oak_sapling', 5], ['shears', 1], ['bucket', 1], ['compass', 1], ['crafting_table', 1]]
// what must stay in the bag, exactly (count) or at least (min)
const BRG1_KEEP = { iron_pickaxe: 1, stone_axe: 1, iron_shovel: 1, iron_sword: 1, bread: 20, cooked_beef: 16, torch: 40, ladder: 20, oak_wood: 32, stripped_oak_wood: 16, oak_log: 10,
  iron_ingot: 7, redstone: 30, oak_sapling: 5, shears: 1, bucket: 1, compass: 1, crafting_table: 1 }
const BRG1_MIN = { raw_iron: 20, cobblestone: 48, wheat_seeds: 16 }
const BRG1_WALL = (() => {
  const out = []
  for (let y = 65; y <= 67; y++) {
    for (let z = -4; z <= 4; z++) { if (!(z === 0 && y < 67)) out.push([6, y, z]); out.push([12, y, z]) }
    for (let x = 7; x <= 11; x++) { out.push([x, y, -4]); out.push([x, y, 4]) }
    out.push([8, y, 0])                                       // the pillar behind the doorway
  }
  return out
})()
const buildBRG1 = (sim) => { walled(sim, BRG1_WALL); chestAt(sim, BRG1_MINE, 'west'); chestAt(sim, BRG1_HOUSE, 'west') }
const brg1Opts = (extra = {}) => ({ layout: BRG1_LAYOUT, build: buildBRG1, opts: { storageChests: [BRG1_MINE], house: BRG1_HOUSE, reserved: BRG1_RESERVED, ...extra } })

scenario('BRG1', 'BRG1: a full bag at Walter\'s base: plain walks through the doorway and round the pillar, both base chests opened within 4.5 in view, the surplus stashed, every tool/armour/food/torch/ladder/wood/ingot/reserve kept, nothing lost or dropped', async (context, lib) => {
  const w = await world(context, { ...brg1Opts(), lib })
  wear(w)
  w.chests.prefill(BRG1_HOUSE.join(','), Array.from({ length: 24 }, () => ['stone', 64]))
  const { sim, bot } = w
  assert.equal(bot.inventory.emptySlotCount(), 0, 'the bag is full')
  const before = everything(w)
  assert.ok(!losLib.canSee(bot, bot.blockAt(new Vec3(...BRG1_MINE))) && !losLib.canSee(bot, bot.blockAt(new Vec3(...BRG1_HOUSE))), 'no chest is in view from the start')
  const r = await w.makeRoom()
  const stored = w.chests.allStored()
  context.diagnostic(`BRG1 ${JSON.stringify({ logs: r.logs, stored, opens: w.chests.opens, refusals: w.chests.refusals, walks: w.walks, free: bot.inventory.emptySlotCount(), fair: playedStrictly(w) })}`)
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  assert.deepEqual(everything(w), before, 'every item is in the bag or in a chest: nothing lost, nothing made up')
  assert.ok(bot.inventory.emptySlotCount() >= 12, 'targetFree reached: ' + bot.inventory.emptySlotCount())
  for (const [n, c] of Object.entries(BRG1_KEEP)) assert.equal(sim.count(n), c, n + ' stays in the bag')
  for (const [n, c] of Object.entries(BRG1_MIN)) assert.ok(sim.count(n) >= c, `${n}: ${sim.count(n)} >= ${c}`)
  for (const [slot, name] of ARMOR_WORN) assert.equal(bot.inventory.slots[slot] && bot.inventory.slots[slot].name, name, name + ' still worn')
  for (const n of [...Object.keys(BRG1_KEEP), 'iron_helmet', 'shield']) assert.equal(stored[n], undefined, n + ' is not in a chest')
  assert.ok(stored.cobblestone > 0 && stored.dirt > 0, JSON.stringify(stored))
  assert.deepEqual(w.chests.opens.map(o => o.chest).sort(), [BRG1_HOUSE.join(','), BRG1_MINE.join(',')].sort(), 'both base chests opened')
  assert.ok(w.chests.opens.every(o => o.distance <= REACH), JSON.stringify(w.chests.opens))
  assert.equal(w.chests.contentsOf(BRG1_HOUSE.join(',')).stone, 24 * 64, 'Walter\'s stone stays in his chest')
  assert.equal(w.chests.closes.length, 2, 'both windows closed')
  assert.ok(w.walks.length >= 1 && w.walks.every(x => x.escalate === false), JSON.stringify(w.walks))
  for (const c of BRG1_WALL) assert.equal(sim.blockName(...c), 'cobblestone', 'Walter\'s wall stands: ' + c)
  assert.ok(r.logs.some(l => /bag-room: \d+ slots freed \(\d+ free; 2 reachable chests of 2 in range/.test(l)), r.logs.join('\n'))
  playedStrictly(w)
})

// ---------------------------------------------------------------- BRG2: walled-off and lid-blocked chests, a sealed crafting table ----------------------------------------------------------------
// Chest A (-6 65 0): a mine storage chest walled in by Walter's cobblestone (a 2-high ring, open above: no spot on the ground sees in; a
// walk that may tower or dig gets in). Chest B (4 65 -3): out in the open, in view and in reach of a short walk, but Walter set a cobblestone
// block on its lid. A crafting table (-3 65 7) walled in the same way. The bag is full (36/36): 128 clay_ball (64+64), 192 coal (3 x 64: at a
// table 19 coal_block + 21 coal would free a slot, so the table is wanted), 64 dirt, 30 belongings.
const BRG2_A = [-6, 65, 0], BRG2_B = [4, 65, -3], BRG2_LID = [4, 66, -3], BRG2_TABLE = [-3, 65, 7]
const BRG2_WALLS = [...shell(BRG2_A), ...shell(BRG2_TABLE)]
const BRG2_LAYOUT = [['clay_ball', 64], ['clay_ball', 64], ['coal', 64], ['coal', 64], ['coal', 64], ['dirt', 64], ...fill(30)]
const buildBRG2 = (sim) => { chestAt(sim, BRG2_A); chestAt(sim, BRG2_B); sim.set(...BRG2_LID, 'cobblestone'); sim.set(...BRG2_TABLE, 'crafting_table'); walled(sim, BRG2_WALLS) }
const brg2Opts = (lib) => ({ layout: BRG2_LAYOUT, build: buildBRG2, lib, opts: { storageChests: [BRG2_A, BRG2_B], house: null } })

scenario('BRG2', 'BRG2: a chest walled in, a chest with a block on its lid, a sealed crafting table: not one block of Walter\'s dug or placed, no open refused, no hang; the bag grid still packs 128 clay_ball -> 32 clay', async (context, lib) => {
  const w = await world(context, brg2Opts(lib))
  const before = everything(w)
  const r = await w.makeRoom()
  context.diagnostic(`BRG2 ${JSON.stringify({ logs: r.logs, gotoCalls: w.gotoCalls, walks: w.walks, refusals: w.chests.refusals, tables: w.lab.tableRefusals, ticks: w.sim.ticks })}`)
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  for (const c of BRG2_WALLS) assert.equal(w.sim.blockName(...c), 'cobblestone', 'Walter\'s wall stands: ' + c)
  assert.equal(w.sim.blockName(...BRG2_LID), 'cobblestone', 'the block on the lid stays')
  assert.equal(w.sim.count('clay'), 32)
  assert.equal(w.sim.count('clay_ball'), 0)
  assert.equal(w.sim.count('coal'), 192, 'no table in reach: the coal stays as it is')
  assert.ok(w.gotoCalls.some(c => c.pos.join() === BRG2_TABLE.join() && c.escalate === false), 'the walled table was tried, plainly: ' + JSON.stringify(w.gotoCalls))
  assert.ok(r.logs.some(l => /no crafting table in reach/.test(l)), r.logs.join('\n'))
  assert.equal(w.bot.inventory.emptySlotCount(), 1)
  const after = everything(w)
  assert.equal((after.clay || 0) * 4 + (after.clay_ball || 0), 128)
  for (const n of Object.keys(before)) if (n !== 'clay_ball') assert.equal(after[n], before[n], n)
  assert.deepEqual(w.chests.opens, [], 'no chest opened')
  assert.ok(!r.logs.some(l => /timed out/.test(l)), 'no open waited out: ' + r.logs.join('\n'))
  assert.ok(w.sim.ticks < 1200, 'no hang: done in ' + w.sim.ticks + ' ticks')
  assert.ok(r.logs.some(l => /bag-room: 1 slot freed \(1 free; 0 reachable chests of 2 in range, .*1 chest with a block on the lid/.test(l)), 'an honest line: ' + r.logs.join('\n'))
  assert.ok(w.gotoCalls.every(c => c.pos.join() !== BRG2_B.join()), 'no walk to the chest with a block on its lid')
  playedStrictly(w)
})

test('BRG2 control: an escalating chest walk (escalate: false removed) digs or towers into Walter\'s walled chest', async context => {
  const lib = bagroomWith([["label: 'a base chest', ms: 60000, escalate: false", "label: 'a base chest', ms: 60000"]])
  const w = await world(context, brg2Opts(lib))
  await w.makeRoom(40000)
  context.diagnostic(`BRG2 chest control ${JSON.stringify({ dug: w.sim.dug.map(d => d.name + '@' + d.at), placed: w.sim.placed.map(p => p.name + '@' + p.at) })}`)
  assert.ok(w.sim.dug.length + w.sim.placed.length > 0, 'the escalating walk breaks in (the test bites)')
})

test('BRG2 control: an escalating table walk (escalate: false removed) digs or towers into Walter\'s sealed crafting table', async context => {
  const lib = bagroomWith([["label: 'a crafting table', ms: 30000, escalate: false", "label: 'a crafting table', ms: 30000"]])
  const w = await world(context, brg2Opts(lib))
  await w.makeRoom(40000)
  context.diagnostic(`BRG2 table control ${JSON.stringify({ dug: w.sim.dug.map(d => d.name + '@' + d.at), placed: w.sim.placed.map(p => p.name + '@' + p.at) })}`)
  assert.ok(w.sim.dug.length + w.sim.placed.length > 0, 'the escalating walk breaks in (the test bites)')
})

// ---------------------------------------------------------------- BRG3: a full bag far from any chest: 2x2 and 3x3 packing ----------------------------------------------------------------
scenario('BRG3a', 'BRG3a: 36/36 far from chests, clay_ball 64+64+30+2: the two partial stacks merge, the bag grid packs 160 -> 40 clay; +3 slots, exact conservation, nothing on the ground', async (context, lib) => {
  const w = await world(context, { lib, layout: [['clay_ball', 64], ['clay_ball', 30], ['clay_ball', 64], ['clay_ball', 2], ...fill(32)] })
  const before = everything(w)
  const r = await w.makeRoom()
  context.diagnostic(`BRG3a ${JSON.stringify({ logs: r.logs, inv: w.sim.inv(), fair: playedStrictly(w) })}`)
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  const after = everything(w)
  assert.equal(after.clay * 4 + (after.clay_ball || 0), 160)
  assert.equal(after.clay, 40)
  for (const n of Object.keys(before)) if (n !== 'clay_ball') assert.equal(after[n], before[n], n)
  assert.equal(w.bot.inventory.emptySlotCount(), 3)
  assert.ok(w.lab.crafts.every(c => c.win === 'minecraft:inventory'))
  assert.ok(w.gridEmpty())
  playedStrictly(w)
})

// a table 7 blocks east in the open, straight ahead: a plain walk brings it into reach
const BRG3_TABLE = [7, 65, 0]
scenario('BRG3b', 'BRG3b: 36/36, coal 64x3 and raw_copper 64+64+8, a crafting table 7 blocks away in the open: one plain walk, the table opened within 4.5 in view, 19 coal_block (21 coal kept >= 16) and 15 raw_copper_block; exact conservation, nothing dropped', async (context, lib) => {
  const w = await world(context, { lib, layout: [['coal', 64], ['coal', 64], ['coal', 64], ['raw_copper', 64], ['raw_copper', 64], ['raw_copper', 8], ['oak_wood', 20], ...fill(29)], build: (sim) => sim.set(...BRG3_TABLE, 'crafting_table') })
  const before = everything(w)
  const r = await w.makeRoom()
  context.diagnostic(`BRG3b ${JSON.stringify({ logs: r.logs, inv: w.sim.inv(), tables: w.lab.tableOpens, walks: w.walks, fair: playedStrictly(w) })}`)
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  const after = everything(w)
  assert.equal(after.coal + 9 * after.coal_block, 192)
  assert.equal(after.raw_copper + 9 * after.raw_copper_block, 136)
  assert.equal(after.coal_block, 19)
  assert.equal(after.coal, 21)
  assert.equal(after.raw_copper_block, 15)
  assert.equal(after.oak_wood, 20, 'no wood used')
  for (const n of Object.keys(before)) if (!/coal|raw_copper/.test(n)) assert.equal(after[n], before[n], n)
  assert.equal(w.lab.tableOpens.length, 1)
  assert.ok(w.lab.tableOpens[0].distance <= REACH)
  assert.ok(w.walks.length >= 1 && w.walks.every(x => x.escalate === false))
  assert.ok(w.gridEmpty())
  playedStrictly(w)
})

// The navigator's "in reach" is 4.4 to the NEAREST point of the block (Navigator.approachBlock: 'already'); the fair-play rule here is 4.5 to
// the block's CENTRE. A table at (4 65 2) from a bot at (0.5 65 0.5): 3.86 to its nearest face, 4.61 to its centre. gotoNear answers "already
// there" without a step; an open from here is refused and hangs.
const BRG3_FAR_TABLE = [4, 65, 2]
scenario('BRG3c', 'BRG3c: a crafting table in view 4.61 from the eye (to its centre, 3.86 to its face): a short plain step brings its centre into reach, the coal is packed there; never an open beyond 4.5, no hang, nothing dropped', async (context, lib) => {
  const w = await world(context, { lib, layout: [['coal', 64], ['coal', 64], ['coal', 64], ...fill(33)], build: (sim) => sim.set(...BRG3_FAR_TABLE, 'crafting_table') })
  const before = everything(w)
  const r = await w.makeRoom()
  context.diagnostic(`BRG3c ${JSON.stringify({ logs: r.logs, tables: w.lab.tableOpens, refusals: w.lab.tableRefusals, ticks: w.sim.ticks })}`)
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  const after = everything(w)
  assert.equal(after.coal + 9 * (after.coal_block || 0), 192)
  assert.equal(after.coal_block, 19)
  for (const n of Object.keys(before)) if (!/coal/.test(n)) assert.equal(after[n], before[n], n)
  assert.equal(w.lab.tableOpens.length, 1)
  assert.ok(w.lab.tableOpens[0].distance <= REACH)
  assert.ok(!r.logs.some(l => /timed out/.test(l)), 'no open waited out: ' + r.logs.join('\n'))
  assert.ok(w.bot.entity.position.distanceTo(new Vec3(0.5, 65, 0.5)) < 1.5, 'a short step, not a walk')
  playedStrictly(w)
})

// the same with a chest: in view, 4.61 to its centre
scenario('BRG3d', 'BRG3d: a chest in view 4.61 from the eye (to its centre): a short plain step, then the open within 4.5; no hang', async (context, lib) => {
  const w = await world(context, { lib, layout: [['dirt', 64], ['dirt', 64], ['cobblestone', 64], ...fill(33)], build: (sim) => chestAt(sim, BRG3_FAR_TABLE) })
  const before = everything(w)
  const r = await w.makeRoom()
  context.diagnostic(`BRG3d ${JSON.stringify({ logs: r.logs, opens: w.chests.opens, refusals: w.chests.refusals, ticks: w.sim.ticks })}`)
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  assert.deepEqual(everything(w), before)
  assert.ok(w.chests.opens.length === 1 && w.chests.opens[0].distance <= REACH)
  assert.ok(w.chests.allStored().dirt === 128, 'the chest took the dirt')
  assert.ok(w.sim.ticks < 150, 'no 10 s wait on a refused open: ' + w.sim.ticks + ' ticks')
  playedStrictly(w)
})

// ---------------------------------------------------------------- BRG4: aborts, a stale open, back-off ----------------------------------------------------------------
scenario('BRG4a', 'BRG4a: preempted while walking to the base chests: the AbortError comes back, the navigator stops, no window open, nothing lost', async (context, lib) => {
  const w = await world(context, { ...brg1Opts(), lib })
  const before = everything(w)
  const start = w.bot.entity.position.clone()
  const r = await w.makeRoom(30000, { name: 'bag-room' }, { abortWhen: () => w.gotoCalls.length > 0 && w.bot.entity.position.distanceTo(start) > 2 })
  await w.sim.run(null, 20)
  const settled = w.bot.entity.position.clone()
  await w.sim.run(null, 40)
  context.diagnostic(`BRG4a ${JSON.stringify({ error: r.error && r.error.name, logs: r.logs, walks: w.walks, moved: +w.bot.entity.position.distanceTo(start).toFixed(2) })}`)
  assert.equal(r.error && r.error.name, 'AbortError')
  assert.ok(Object.values(w.bot.controlState).every(v => !v), 'no key held: ' + JSON.stringify(w.bot.controlState))
  assert.ok(w.bot.entity.position.distanceTo(settled) < 0.05, 'the bot stands still after the abort')
  assert.deepEqual(w.chests.opens, [])
  assert.deepEqual(everything(w), before)
  assert.ok(r.logs.some(l => /bag-room: interrupted \(preempted\)/.test(l)), r.logs.join('\n'))
  playedStrictly(w)
})

scenario('BRG4b', 'BRG4b: preempted while a chest window is open: the run ends at the next deposit (not after all of them), the window is closed, every item is in the bag or the chest', async (context, lib) => {
  const w = await world(context, { ...brg1Opts(), lib })
  const before = everything(w)
  let abortedAt = null
  const r = await w.makeRoom(30000, { name: 'bag-room' }, { abortWhen: () => { if (w.chests.opens.length > 0 && w.chests.deposits.length >= 1) { abortedAt = w.sim.ticks; return true } return false } })
  await w.sim.run(null, 5)
  const late = w.chests.deposits.filter(d => d.tick > abortedAt)
  context.diagnostic(`BRG4b ${JSON.stringify({ error: r.error && r.error.name, abortedAt, deposits: w.chests.deposits, late, closes: w.chests.closes })}`)
  assert.equal(r.error && r.error.name, 'AbortError')
  assert.ok(late.length <= 1, 'at most the deposit in flight finishes after the abort: ' + JSON.stringify(late))
  assert.equal(w.chests.closes.length, w.chests.opens.length, 'every window opened was closed')
  assert.equal(w.bot.currentWindow, null)
  assert.deepEqual(everything(w), before, 'nothing lost or duplicated')
  playedFairly(w)
})

// A cat sits on chest C1 (2 blocks east, in view): the server never answers the open. The bot gives up after 10 s; mineflayer's windowOpen
// listener of that open is still waiting (20 s) when the bot opens chest C2 a few blocks on: that listener takes C2's window.
const BRG4_C1 = [3, 65, 0], BRG4_C2 = [3, 65, 5]
scenario('BRG4c', 'BRG4c: a cat on a chest (an open the server never answers): the given-up open does not close the next chest\'s window; the next chest takes the surplus', async (context, lib) => {
  const w = await world(context, { lib, layout: [['dirt', 64], ['dirt', 64], ['cobblestone', 64], ['cobblestone', 64], ['mud', 40], ...fill(31)], build: (sim) => { chestAt(sim, BRG4_C1); chestAt(sim, BRG4_C2) } })
  w.chests.cats.add(BRG4_C1.join(','))
  const before = everything(w)
  const r = await w.makeRoom()
  const got = w.chests.contentsOf(BRG4_C2.join(','))
  context.diagnostic(`BRG4c ${JSON.stringify({ logs: r.logs, opens: w.chests.opens, refusals: w.chests.refusals, closes: w.chests.closes, closedDeposits: w.chests.closedDeposits, got })}`)
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  assert.deepEqual(w.chests.closedDeposits, [], 'no deposit into a window someone else closed')
  assert.ok(got.dirt === 128 && got.cobblestone === 80, JSON.stringify(got))
  assert.deepEqual(everything(w), before)
  assert.equal(w.bot.currentWindow, null)
  assert.deepEqual(w.chests.refusals.map(x => x.why), ['cat'])
  assert.ok(r.logs.some(l => /1 reachable chests of 2 in range/.test(l)), 'the chest that never opened is not counted as reachable: ' + r.logs.join('\n'))
  playedFairly(w)
})

// an uncompactable full bag, a walled chest in range: one honest 0-freed run, then no repeat (no second walk) until the bag changes or the back-off passes
scenario('BRG4d', 'BRG4d: a stuck full bag next to a walled chest: one honest "0 slots freed", no repeated walk while the bag is unchanged; a changed bag retries at once; so does the end of stuckBackoffMs', async (context, lib) => {
  const w = await world(context, { lib, layout: [['dirt', 64], ['clay_ball', 64], ...fill(34)], build: buildB4, clock: (sim) => sim.now(), opts: { stuckBackoffMs: 90000, cooldownMs: 0 } })
  const r1 = await w.makeRoom()
  assert.equal(r1.error, undefined)
  assert.ok(r1.logs.some(l => /bag-room: 0 slots freed \(0 free; 0 reachable chests of 1 in range/.test(l)), r1.logs.join('\n'))
  const walks1 = w.gotoCalls.length
  assert.ok(walks1 >= 1)
  for (let i = 0; i < 3; i++) { await w.sim.run(null, 400); const again = await w.makeRoom(); assert.equal(again.value.skipped, 'backoff') }
  assert.equal(w.gotoCalls.length, walks1, 'no repeat walk to the walled chest')
  w.bot.inventory.updateSlot(10, new Item(mcData.itemsByName.dirt.id, 3))      // the bag changes (a pickaxe-for-dirt swap)
  const r2 = await w.makeRoom()
  assert.equal(r2.value.skipped, undefined, 'a changed bag retries')
  await w.sim.run(null, 1900)                                                     // 95 s > stuckBackoffMs
  const r3 = await w.makeRoom()
  assert.equal(r3.value.skipped, undefined, 'the back-off passed')
  for (const c of shell(B4_CHEST)) assert.equal(w.sim.blockName(...c), 'cobblestone')
  playedStrictly(w)
})

// a table in view 4.61 from the eye, but the floor between is lava: no step onto it; the table is left (an honest note), the bot stays dry
const BRG3_LAVA = [[1, 64, 0], [1, 64, 1], [0, 64, 1], [1, 64, 2], [2, 64, 1], [2, 64, 2], [2, 64, 0], [0, 64, 2]]
scenario('BRG3e', 'BRG3e: a table in view but 4.61 away across lava: no step into the lava, no open beyond 4.5, an honest note; nothing lost', async (context, lib) => {
  const w = await world(context, { lib, layout: [['coal', 64], ['coal', 64], ['coal', 64], ...fill(33)], build: (sim) => { sim.set(...BRG3_FAR_TABLE, 'crafting_table'); for (const c of BRG3_LAVA) sim.set(...c, 'lava', { level: 0 }) } })
  const wet = []
  w.bot.on('physicsTick', () => { if (w.bot.entity.isInLava) wet.push(w.sim.ticks) })
  const before = everything(w)
  const r = await w.makeRoom()
  context.diagnostic(`BRG3e ${JSON.stringify({ logs: r.logs, wet: wet.length, at: w.bot.entity.position })}`)
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  assert.deepEqual(wet, [], 'never in lava')
  assert.deepEqual(everything(w), before)
  assert.ok(r.logs.some(l => /the crafting table at 4 65 2 is in view but out of reach/.test(l)), r.logs.join('\n'))
  playedStrictly(w)
})

// ---------------------------------------------------------------- BRG5: a base position where no chest stands ----------------------------------------------------------------
// The house chest of the first base (HOUSE = -1064 160 2326) and the mine storage chests are fixed coordinates. Here both point at spots within
// baseChestRange where no chest stands (open ground, the stone floor), both nearer than the real chest 6.5 blocks west: a moved chest, a new world.
const BRG5_CHEST = [-6, 65, 0]
scenario('BRG5', 'BRG5: base positions with no chest standing there (an old-world HOUSE, a moved mine chest) are never walked to; the real chest nearby is used', async (context, lib) => {
  const w = await world(context, { lib, layout: [['dirt', 64], ['dirt', 64], ['cobblestone', 64], ...fill(33)], build: (sim) => chestAt(sim, BRG5_CHEST), opts: { house: [3, 65, 4], storageChests: [[-2, 64, -3]] } })
  assert.equal(w.sim.blockName(3, 65, 4), 'air')
  assert.equal(w.sim.blockName(-2, 64, -3), 'stone')
  const r = await w.makeRoom()
  context.diagnostic(`BRG5 ${JSON.stringify({ logs: r.logs, gotoCalls: w.gotoCalls })}`)
  assert.equal(r.error, undefined, String(r.error && r.error.stack))
  assert.deepEqual(w.gotoCalls.map(c => c.pos.join()), [BRG5_CHEST.join()], 'one walk, to the real chest')
  assert.equal(w.chests.allStored().dirt, 128)
  assert.ok(r.logs.some(l => /1 reachable chests of 1 in range/.test(l)), r.logs.join('\n'))
  playedStrictly(w)
})

// ================================================================ Wave 20D mutation checks ================================================================
// Each mutant puts one Wave 20D fix back the way it was (or breaks one guard of it); the scenario that proves the fix must fail on it.
const MUTANTS_20D = [
  { name: 'no lid check (a chest under Walter\'s block is walked to and opened: refused, a 10 s hang)', scenario: 'BRG2',
    changes: [['      if (lidBlocked(pos)) { lids++; continue }\n', '']] },
  { name: 'no reach step and no centre guard (the navigator\'s 4.4-to-the-face "in reach" trusted: the open is refused)', scenario: 'BRG1',
    changes: [['    if (reachOf(pos) <= REACH) return true\n    if (!bot.entity.onGround', '    return true\n    if (!bot.entity.onGround'], ['      if (reachOf(pos) > REACH) { far++; continue }\n', '']] },
  { name: 'no reach step at a chest (centre guard only: both base chests skipped, nothing stashed)', scenario: 'BRG1',
    changes: [['    if (reachOf(pos) <= REACH) return true\n    if (!bot.entity.onGround', '    if (reachOf(pos) <= REACH) return true\n    return false\n    if (!bot.entity.onGround']] },
  { name: 'no reach step at a table (a table 4.61 away is never used)', scenario: 'BRG3c',
    changes: [['      const near = await stepIntoReach(ctx, pos)\n', '      const near = reachOf(pos) <= REACH\n']] },
  { name: 'no centre guard at a table (an open 4.61 from the centre: refused, a 10 s hang)', scenario: 'BRG3e',
    changes: [['      if (!near || reachOf(pos) > REACH) {', '      if (false) {']] },
  { name: 'the reach step does not look at the floor (walks onto lava)', scenario: 'BRG3e',
    changes: [['if (!safeCell(x, y, z)) safe = false', ''], ['      if (!near || reachOf(pos) > REACH) {', '      if (false) {']] },
  { name: 'a given-up open closes the next window (no claim)', scenario: 'BRG4c',
    changes: [['    on(\'windowOpen\', claim)\n', '']] },
  { name: 'no checkpoint between deposits (a preemption waits for every deposit)', scenario: 'BRG4b',
    changes: [['          ctx && ctx.checkpoint()\n          if (free() >= targetFree || misses >= 3) break', '          if (free() >= targetFree || misses >= 3) break']] },
  { name: 'a base position is walked to whatever stands there (old-world HOUSE)', scenario: 'BRG5',
    changes: [['const baseOk = (p) => { const b = blockAt(p); return !b || CONTAINER.test(b.name) }', 'const baseOk = () => true']] },
  { name: 'a chest counts as reachable before it opened', scenario: 'BRG4c',
    changes: [['        report.opened = (report.opened || 0) + 1\n', ''], ['      visited++\n      let win, misses = 0', '      visited++\n      report.opened = visited\n      let win, misses = 0']] }
]
for (const m of MUTANTS_20D) {
  test(`mutant killed (Wave 20D): ${m.name} (scenario ${m.scenario})`, async context => {
    const lib = bagroomWith(m.changes)
    let failed = null
    try { await SC[m.scenario](context, lib) } catch (e) { failed = e }
    assert.ok(failed, `the mutant "${m.name}" survived scenario ${m.scenario}`)
    context.diagnostic(`${m.name}: ${String(failed.message).split('\n')[0].slice(0, 200)}`)
  })
}
