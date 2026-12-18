'use strict'
// brain/netherroute (CIV-31) and brain/endprep (CIV-32) on REAL mineflayer-pathfinder + prismarine-physics (tools/ladderlab/world over
// test/nav.helpers): offline, virtual time, no server. Both modules are driven through their chat commands and their own scheduler task
// (register(api) -> "supply start" / "end prepare" -> task.run(ctx)), over the real autopilot body skills (brain/autopilot/skills.js: S.goto,
// S.fetch, S.store, S.canSee), the real Navigator, the real nav SegmentWalker (the straight steps the supply route takes next to and into a
// portal, and in the Nether) and one real shared warehouse book file.
//
// Model rules (what the lab enforces):
//   - every chest open is refused (and hangs, as an out-of-reach open does on a server) beyond 4.5 blocks from the eye or without a clear ray
//     from the eye to the chest's centre; the lab's dig and placeBlock enforce the same reach and line of sight, and record every dig and place.
//   - fairness: every physics tick moves under 0.35 blocks; larger steps are only the pathfinder's fullStop recentring on an idle tick (at most
//     one per walk, < 0.85) and the portal's own transfer (a server-side move, listed in `hops`, at most one per portal entry).
//   - portals: a nether_portal cell sends the player to the linked portal after 80 ticks inside it (survival, vanilla's default
//     playersNetherPortalDefaultDelay); a player who arrived is not sent back until they were out of the portal for 10 ticks (the player's
//     portal cooldown). Both dimensions are regions of one block map, far apart with rock between (no line of sight from one to the other).
//   - the navigator runs with the PRODUCTION default `escalate: true` (brain/nav/index.js): a go-to the plain planner cannot solve digs,
//     bridges and pillars unless the job passes `escalate: false`. Built-in mutation checks prove the walled-off scenarios bite.
// Real bugs these scenarios found (each fix reverted by hand on its own makes its scenario fail; bug 1 also keeps a mutant control here):
//   1. brain/netherroute/io.js: the straight step INTO the portal used the nav SegmentWalker, whose live checks count a nether_portal block as a
//      hazard: it stopped one block short every time, so every crossing ended "portal-dead" and blocked the route (netherroute 1). The module
//      test replaced the walk with a teleport and never saw it.
//   2. brain/netherroute/io.js: "supply stop" while the bot waited inside the portal ended the task but left the bot standing in it; the game
//      then sent it into the Nether alone (netherroute 5). It now steps back out to where it stood before a stop ends the task.
//   3. brain/netherroute/index.js: a "supply home" that only stored cargo said "Supply delivered: ." (netherroute 3b).
//   4. brain/endprep/index.js: "end stop" in the middle of packing said only "End prep stopped, N reservations released" while the bag held
//      warehouse cargo (a bow, a bucket, a pickaxe, 8 pearls) that the shared book still marks carried (endprep 5).
// NOT modelled (unproven on a live server): chunk loading after a dimension change (every cell is loaded at once), the client's
// respawn/position packets and their latency, fall damage, mob attacks, hunger, ghasts and piglins, fire spread, lava flowing,
// silverfish, darkness, eye-of-ender entities (endprep's locate is not run here), long walks over 96 blocks (nav/route travel).
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const Module = require('node:module')
const { rig, Vec3, mcData, goals } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSkills = require('../brain/autopilot/skills')
const makeSafehand = require('../brain/safehand')

const REACH = 4.5
const CHEST_SLOTS = 27
const PORTAL_TICKS = 80
const PORTAL_COOLDOWN = 10
const key = (p) => `${p.x},${p.y},${p.z}`

// ---------------------------------------------------------------- shared: virtual time, step log, fairness ----------------------------------------------------------------

// a copy of a production module with one piece of text changed (as test/settlement.trading-and-contention-physics.test.js)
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
const walkedOf = steps => steps.reduce((sum, step) => sum + (step.hop ? 0 : step.distance), 0)

// nothing dug, placed or refused; every walk plain; every tick a physics step (portal transfers excepted, one per entry)
function playedFairly(sim, walks, steps, hops = []) {
  assert.deepEqual([sim.dug, sim.placed, sim.refused], [[], [], []], 'nothing dug, placed or refused')
  for (const walk of walks) assert.deepEqual([walk.escalate, !!walk.startAtDig], [false, false], JSON.stringify(walk))
  // the transfer happens inside a tick's listeners; the step log sees it on that tick or the next, at the arrival portal cell
  for (const hop of hops) {
    const step = steps.find(entry => (entry.tick === hop.tick || entry.tick === hop.tick + 1) && entry.at.floored().toArray().join() === hop.to.join())
    if (step) step.hop = true
  }
  const moved = steps.filter(step => step.distance > 1e-6 && !step.hop)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  const biggest = Math.max(0, ...physics.map(step => step.distance))
  assert.ok(biggest < 0.35, JSON.stringify(physics.filter(step => step.distance >= 0.35)))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  assert.ok(snaps.length <= walks.length + hops.length * 2, JSON.stringify({ snaps, walks: walks.length }))
  assert.equal(steps.filter(step => step.hop).length, hops.length, 'every big move is a portal transfer')
  return { ticks: steps.length, walked: +walkedOf(steps).toFixed(1), maxPhysicsStep: +biggest.toFixed(3), snaps: snaps.length, largestSnap: +Math.max(0, ...snaps.map(step => step.distance)).toFixed(3), walks: walks.length, hops: hops.length }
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
function opensInReach(chests) {
  for (const open of chests.opens) assert.ok(open.distance <= REACH, JSON.stringify(open))
  assert.deepEqual(chests.refusals, [], 'no chest was opened out of reach or through a wall')
}

// ---------------------------------------------------------------- the portal: the server's dimension transfer ----------------------------------------------------------------
// links: [[overworld cell, nether cell], ...] (each the portal cell the player arrives in on the other side)
function installPortals(sim, bot, links) {
  const hops = []
  let inside = 0, cooldown = 0
  const linkOf = (cell, dimension) => {
    for (const [overworld, nether] of links) {
      const [from, to] = dimension === 'overworld' ? [overworld, nether] : [nether, overworld]
      if (from.every((value, index) => value === cell[index])) return to
    }
    return null
  }
  bot.on('physicsTick', () => {
    const feet = bot.entity.position.floored()
    const block = bot.blockAt(feet)
    const inPortal = !!block && block.name === 'nether_portal'
    if (!inPortal) { inside = Math.max(0, inside - 4); if (cooldown > 0) cooldown--; return }
    if (cooldown > 0) { cooldown = PORTAL_COOLDOWN; return }
    if (++inside < PORTAL_TICKS) return
    const dimension = bot.game.dimension === 'minecraft:the_nether' ? 'the_nether' : 'overworld'
    const to = linkOf(feet.toArray(), dimension)
    if (!to) return
    const from = bot.entity.position.clone()
    bot.game.dimension = dimension === 'overworld' ? 'minecraft:the_nether' : 'minecraft:overworld'
    bot.entity.position = new Vec3(to[0] + 0.5, to[1], to[2] + 0.5)
    bot.entity.velocity = new Vec3(0, 0, 0)
    inside = 0; cooldown = PORTAL_COOLDOWN
    hops.push({ tick: sim.ticks, from: from.floored().toArray(), to, dimension: bot.game.dimension })
    bot.emit('forcedMove')
  })
  return hops
}
function buildPortal(sim, [x, y, z]) {
  // a 2-wide, 3-tall portal along z at column x: interior z, z+1 (y..y+2), obsidian frame around it
  for (let dy = -1; dy <= 3; dy++) for (const dz of [-1, 2]) sim.set(x, y + dy, z + dz, 'obsidian')
  for (const dz of [0, 1]) { sim.set(x, y - 1, z + dz, 'obsidian'); sim.set(x, y + 3, z + dz, 'obsidian') }
  for (let dy = 0; dy <= 2; dy++) for (const dz of [0, 1]) sim.set(x, y + dy, z + dz, 'nether_portal', { axis: 'z' })
}

// ---------------------------------------------------------------- the module host: chat, scheduler, task context ----------------------------------------------------------------

// the task context as brain/scheduler.js builds it: abort() wakes every sleeper with an AbortError and runs the task's abort hook
// (netherroute and endprep: S.stopMoving), checkpoint() throws once aborted, onAbort(cb) fires once
function makeCtx(sim, bot, { hook = () => {} } = {}) {
  const waiters = []
  const abortError = () => Object.assign(new Error('aborted: cancelled'), { name: 'AbortError', reason: 'cancelled' })
  const ctx = {
    aborted: false,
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
  const walks = [], logs = [], said = [], submitted = [], cmds = []
  const navGoto = nav.goto.bind(nav)
  nav.goto = async (goal, opts = {}) => {
    const startTick = sim.ticks, res = await navGoto(goal, opts)
    walks.push({ label: opts.label, ok: res.ok, err: res.err, escalate: opts.escalate, startAtDig: opts.startAtDig, ticks: sim.ticks - startTick, at: sim.cell().toArray() })
    return res
  }
  // brain/nav/index.js's handle as modules see it (api.nav)
  const navHandle = { nav, reach: nav.reach, goto: (goal, o) => nav.goto(goal, o), gotoNear: (o) => nav.gotoNear(o), tryGoto: (goal, label, ms, o = {}) => nav.goto(goal, { ...o, label, ms }) }
  const api = {
    bot, ownerName: 'OGWO', PRIORITY: { FURNACE: 30, FURNACE_IDLE: 9 }, goals, nav: navHandle, safehand: makeSafehand({ bot }),
    scheduler: { submit: (task) => { submitted.push(task); return task }, cancel: () => {}, routine: () => {}, resumeParked: () => {} },
    say: (text) => said.push(text), log: (tag, msg) => logs.push(`${sim.ticks} ${tag} ${msg}`), statePath: (name) => path.join(dir, name), now: () => Date.now(),
    warehouseBook: path.join(dir, 'shared', 'warehouse-book.json'),
    commands: { add: (command) => cmds.push(command) }
  }
  const skills = makeSkills({ bot, api, log: (tag, msg) => logs.push(`${sim.ticks} ${tag} ${msg}`) })
  quietSkills(bot)
  bot._ap = { S: skills }
  const chat = (text, user = 'OGWO') => {
    const command = cmds.find(entry => entry.match(user, text))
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
    let done = false, error
    Promise.resolve().then(() => task.run(ctx)).catch(err => { error = err }).finally(() => { done = true })
    const watcher = during ? () => during(ctx) : null
    if (watcher) bot.on('physicsTick', watcher)
    await sim.run(() => done, maxTicks)
    if (watcher) bot.off('physicsTick', watcher)
    assert.ok(done, 'the task did not finish within ' + maxTicks + ' ticks: ' + logs.slice(-10).join(' | '))
    return { lines: said.slice(mark), ticks: sim.ticks - startTick, error }
  }
  const steps = stepLog(sim, bot)
  return { ...lab, dir, api, skills, walks, logs, said, submitted, chat, runQueued, steps }
}

// ================================================================ brain/netherroute (CIV-31) ================================================================
// Overworld (feet y 64, stone floor y 63, ceiling y 67): one hall x 0..20, z -6..6. The overworld portal fills x 4, z 0..1 (y 64..66); the
//   landing is 6 64 0; the store chest is in the hall's south-east corner at 16 64 5; the bot starts at 14 64 0.
// Nether (netherrack, feet y 64): a hall x 40..56, z -6..6 with the linked portal at x 44, z 0..1; the landing is 46 64 0 and the source
//   chest is at 47 64 2, in reach of the landing. Rock fills x 21..39 (no line of sight between the two).
const NR = {
  owPortal: [4, 64, 0], owLanding: [6, 64, 0], store: [16, 64, 5],
  nePortal: [44, 64, 0], neLanding: [46, 64, 0], source: [47, 64, 2],
  start: [14.5, 64, 0.5]
}
const NR_OWN = { bread: 8, quartz: 5, cobblestone: 10 }
const NR_ITEMS = ['quartz', 'gold_nugget', 'bread', 'cobblestone']

function buildNether(sim, { extra = () => {} } = {}) {
  sim.fill(-2, 60, -8, 22, 68, 8, 'stone')
  for (let x = 0; x <= 20; x++) for (let y = 64; y <= 66; y++) for (let z = -6; z <= 6; z++) sim.clear(x, y, z)
  buildPortal(sim, NR.owPortal)
  sim.fill(23, 60, -8, 38, 68, 8, 'stone')
  sim.fill(38, 60, -8, 58, 68, 8, 'netherrack')
  for (let x = 40; x <= 56; x++) for (let y = 64; y <= 66; y++) for (let z = -6; z <= 6; z++) sim.clear(x, y, z)
  buildPortal(sim, NR.nePortal)
  sim.set(...NR.store, 'chest', { facing: 'west', type: 'single', waterlogged: false })
  sim.set(...NR.source, 'chest', { facing: 'west', type: 'single', waterlogged: false })
  extra(sim)
}

async function netherWorld(context, { extra, source = [{ name: 'quartz', count: 64 }, { name: 'quartz', count: 64 }, { name: 'quartz', count: 22 }, { name: 'gold_nugget', count: 30 }], store = [{ name: 'quartz', count: 10 }] } = {}) {
  const w = await world(context, { prefix: 'netherroute-physics-', pos: NR.start, bounds: { x0: -4, x1: 60, y0: 56, y1: 72, z0: -10, z1: 10 }, inv: NR_OWN, build: sim => buildNether(sim, { extra }) })
  const hops = installPortals(w.sim, w.bot, [[[4, 64, 0], [44, 64, 0]], [[4, 64, 1], [44, 64, 1]]])
  const chests = installChests(w.sim, w.bot, [[NR.source, source], [NR.store, store]])
  const mod = require('../brain/netherroute')(w.api)
  const total = (name) => chests.held(NR.source, name) + chests.held(NR.store, name) + w.sim.count(name)
  const declare = () => {
    w.chat(`supply portal home ${NR.owPortal.join(' ')}`); w.chat(`supply landing home ${NR.owLanding.join(' ')}`)
    w.chat(`supply portal nether ${NR.nePortal.join(' ')}`); w.chat(`supply landing nether ${NR.neLanding.join(' ')}`)
    w.chat(`supply source ${NR.source.join(' ')}`); w.chat(`supply store ${NR.store.join(' ')}`)
  }
  return { ...w, hops, chests, mod, total, declare, dimension: () => w.bot.game.dimension }
}

test('netherroute 1: two real round trips through the portals fill a 96 quartz order; own items, old stock and other cargo untouched', async context => {
  const s = await netherWorld(context)
  const { sim, bot, chests, walks, steps, hops, mod, total, chat } = s
  const before = Object.fromEntries(NR_ITEMS.map(item => [item, total(item)]))
  s.declare()
  chat('supply want quartz 96')
  assert.match(chat('supply start'), /fetching 96 quartz/)
  const run = await s.runQueued(40000)
  context.diagnostic(`netherroute 1 lines ${JSON.stringify(run.lines)} logs ${JSON.stringify(s.logs.filter(l => /netherroute/.test(l)).slice(-12))}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.match(run.lines.at(-1), /^Supply order filled: 96 quartz earned/, run.lines.join(' | '))
  assert.equal(s.dimension(), 'minecraft:overworld')
  assert.equal(chests.held(NR.store, 'quartz'), 10 + 96)
  assert.equal(chests.held(NR.source, 'quartz'), 150 - 96)
  assert.equal(chests.held(NR.source, 'gold_nugget'), 30, 'unrequested cargo stays')
  assert.deepEqual(sim.inv(), NR_OWN, 'the bot keeps its own quartz, bread and cobblestone')
  for (const item of NR_ITEMS) assert.equal(total(item), before[item], item + ' conserved')
  const status = mod.status()
  assert.equal(status.repeatable, true)
  assert.deepEqual(status.proof, { roundTrips: 2, earningTrips: 2 })
  assert.equal(status.openTrip, null)
  opensInReach(chests)
  assert.equal(hops.length, 4, JSON.stringify(hops))
  const fair = playedFairly(sim, walks, steps, hops)
  context.diagnostic(`netherroute 1 ${JSON.stringify({ runTicks: run.ticks, opens: chests.opens.length, ...fair })}`)
})

// every tick: the lowest the feet went, whether the bot stood in lava, and its closest approach to a set of cells
function watchBody(sim, bot, cells = []) {
  const seen = { minY: Infinity, inLava: 0, closest: Infinity, stoodOn: new Set() }
  bot.on('physicsTick', () => {
    const at = bot.entity.position
    seen.minY = Math.min(seen.minY, at.y)
    if (bot.entity.isInLava) seen.inLava++
    for (const cell of cells) seen.closest = Math.min(seen.closest, Math.hypot(at.x - (cell[0] + 0.5), at.y - cell[1], at.z - (cell[2] + 0.5)))
    seen.stoodOn.add(at.floored().toArray().join(','))
  })
  return seen
}

test('netherroute 2a: lava beside the Nether landing is refused on arrival: the bot never steps onto it, leaves through the same portal and blocks the route', async context => {
  const LAVA = [[47, 64, -2], [48, 64, -2], [47, 63, -2]]
  const s = await netherWorld(context, { extra: sim => { for (const cell of LAVA) sim.set(...cell, 'lava', { level: 0 }) } })
  const { sim, bot, chests, walks, steps, hops, mod, total, chat } = s
  const body = watchBody(sim, bot, LAVA)
  const before = Object.fromEntries(NR_ITEMS.map(item => [item, total(item)]))
  s.declare(); chat('supply want quartz 96'); chat('supply start')
  const run = await s.runQueued(20000)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.match(run.lines.at(-1), /^Supply unsafe-landing: lava at 47 6[34] -2, 2 blocks from the landing; I went straight back through it to the overworld landing\. Say "supply ok"/, run.lines.join(' | '))
  assert.equal(s.dimension(), 'minecraft:overworld')
  assert.deepEqual(sim.cell().toArray(), NR.owLanding, 'back on the overworld landing')
  assert.ok(!body.stoodOn.has(NR.neLanding.join(',')), 'never stood on the unsafe Nether landing')
  assert.equal(body.inLava, 0)
  assert.ok(body.closest > 2, 'closest approach to the lava ' + body.closest)
  assert.ok(body.minY > 63.9, 'never fell')
  assert.equal(chests.opens.length, 0, 'the source chest was not touched')
  for (const item of NR_ITEMS) assert.equal(total(item), before[item], item + ' conserved')
  assert.deepEqual(sim.inv(), NR_OWN)
  assert.match(mod.status().blocked, /^unsafe-landing/)
  assert.equal(mod.status().openTrip, null)
  assert.match(chat('supply start'), /Supply route blocked: unsafe-landing/)
  assert.equal(s.submitted.length, 0, 'a blocked route queues nothing')
  assert.equal(hops.length, 2, JSON.stringify(hops))
  const fair = playedFairly(sim, walks, steps, hops)
  context.diagnostic(`netherroute 2a ${JSON.stringify({ runTicks: run.ticks, closestLava: +body.closest.toFixed(2), ...fair })}`)
})

test('netherroute 2b: an open chasm under the Nether landing (a drop into lava) is refused; the step out of the portal does not fall in', async context => {
  const CHASM = []
  const s = await netherWorld(context, {
    extra: sim => {
      sim.fill(38, 56, -8, 58, 59, 8, 'netherrack')
      for (let x = 46; x <= 48; x++) for (let z = -1; z <= 1; z++) { for (let y = 60; y <= 63; y++) sim.clear(x, y, z); sim.set(x, 59, z, 'lava', { level: 0 }); CHASM.push([x, 59, z]) }
    }
  })
  const { sim, bot, chests, walks, steps, hops, mod, chat } = s
  const body = watchBody(sim, bot, CHASM)
  s.declare(); chat('supply want quartz 64'); chat('supply start')
  const run = await s.runQueued(20000)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.match(run.lines.at(-1), /^Supply unsafe-landing: no safe floor under the landing 46 64 0 \(air\); I went straight back/, run.lines.join(' | '))
  assert.equal(s.dimension(), 'minecraft:overworld')
  assert.deepEqual(sim.cell().toArray(), NR.owLanding)
  assert.equal(body.inLava, 0)
  assert.ok(body.minY > 63.9, 'never fell into the chasm: lowest feet ' + body.minY)
  assert.equal(chests.opens.length, 0)
  assert.deepEqual(sim.inv(), NR_OWN)
  assert.match(mod.status().blocked, /^unsafe-landing/)
  const fair = playedFairly(sim, walks, steps, hops)
  context.diagnostic(`netherroute 2b ${JSON.stringify({ runTicks: run.ticks, stoodNextToChasm: body.stoodOn.has('45,64,0'), ...fair })}`)
})

test('netherroute 2c: lava beside the overworld landing stops the route before the portal; nothing crosses', async context => {
  const s = await netherWorld(context, { extra: sim => sim.set(7, 63, 2, 'lava', { level: 0 }) })
  const { sim, bot, chests, walks, steps, hops, mod, chat } = s
  const body = watchBody(sim, bot, [[7, 63, 2]])
  s.declare(); chat('supply want quartz 64'); chat('supply start')
  const run = await s.runQueued(10000)
  assert.match(run.lines.at(-1), /^Supply unsafe-landing: lava at 7 63 2/, run.lines.join(' | '))
  assert.equal(s.dimension(), 'minecraft:overworld')
  assert.equal(hops.length, 0, 'never entered the portal')
  assert.equal(body.inLava, 0)
  assert.equal(chests.opens.length, 0)
  assert.deepEqual(sim.inv(), NR_OWN)
  assert.match(mod.status().blocked, /^unsafe-landing/)
  const fair = playedFairly(sim, walks, steps, hops)
  context.diagnostic(`netherroute 2c ${JSON.stringify({ runTicks: run.ticks, closestLava: +body.closest.toFixed(2), ...fair })}`)
})

// a player's cobblestone wall across the overworld hall at x 10 (floor to ceiling), between the bot (x 14) and the portal (x 4)
const NR_WALL = []
for (let y = 64; y <= 66; y++) for (let z = -6; z <= 6; z++) NR_WALL.push([10, y, z])

test('netherroute 3a: a player\'s wall between the bot and the portal is not dug through (production escalate: true); the route reports it cannot reach the landing', async context => {
  const s = await netherWorld(context, { extra: sim => { for (const cell of NR_WALL) sim.set(...cell, 'cobblestone') } })
  const { sim, bot, chests, walks, steps, hops, mod, chat } = s
  s.declare(); chat('supply want quartz 64'); chat('supply start')
  const run = await s.runQueued(20000)
  assert.match(run.lines.at(-1), /^Supply unreachable: I cannot reach the overworld landing 6 64 0/, run.lines.join(' | '))
  assert.ok(NR_WALL.every(cell => sim.blockName(...cell) === 'cobblestone'), 'the wall stands')
  assert.ok(bot.entity.position.x > 10, 'still on its own side of the wall')
  assert.equal(hops.length, 0)
  assert.equal(chests.opens.length, 0)
  assert.deepEqual(sim.inv(), NR_OWN)
  assert.ok(walks.some(walk => !walk.ok && walk.err === 'no path'), JSON.stringify(walks))
  assert.equal(mod.status().blocked, null, 'an unreachable landing is not a blocking hazard: one empty trip')
  const fair = playedFairly(sim, walks, steps, hops)
  context.diagnostic(`netherroute 3a ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
})

test('netherroute 3a (mutation check): brain/netherroute/io.js without escalate: false breaches or pillars over the player\'s wall to the portal', async context => {
  const s = await netherWorld(context, { extra: sim => { for (const cell of NR_WALL) sim.set(...cell, 'cobblestone') } })
  const io = mutant('../brain/netherroute/io', "{ dig: false, escalate: false, ms: 60000 }", '{ dig: false, ms: 60000 }')
  const ctx = makeCtx(s.sim, s.bot)
  const routeIo = io.makeRouteIo({ bot: s.bot, S: s.skills, ctx, api: s.api })
  let done = false, reached
  s.skills.withCtx(ctx, () => routeIo.walkTo(NR.owLanding)).then(value => { reached = value }, () => {}).finally(() => { done = true })
  await s.sim.run(() => done, 20000)
  // After #825 fixed dig-mode 1x1 tower clicks, an escalating walk may pillar over Walter's wall instead of digging through it; either breaches the plain-walk contract.
  const wallDug = s.sim.dug.filter(dig => NR_WALL.some(cell => cell.join() === dig.at.join()))
  const placed = s.sim.placed || []
  assert.ok(wallDug.length > 0 || placed.length > 0, 'the escalating walk breached or pillared over the player\'s wall: ' + JSON.stringify({ dug: s.sim.dug, placed }))
  context.diagnostic(`netherroute 3a mutant ${JSON.stringify({ reached, dug: s.sim.dug.map(d => d.name + '@' + d.at.join(',')), placed: placed.map(p => p.name + '@' + p.at.join(',')) })}`)
})

// a player walls the store chest's corner off (x 14 and z 3, floor to ceiling) while the bot is in the Nether
const STORE_WALL = []
for (let y = 64; y <= 66; y++) { for (let z = 3; z <= 6; z++) STORE_WALL.push([14, y, z]); for (let x = 15; x <= 20; x++) STORE_WALL.push([x, y, 3]) }

test('netherroute 3b: the store chest walled off while the bot carries Nether cargo: nothing dug, the trip stays open with the cargo; once reopened "supply home" stores and credits it', async context => {
  const s = await netherWorld(context)
  const { sim, bot, chests, walks, steps, hops, mod, total, chat } = s
  const before = Object.fromEntries(NR_ITEMS.map(item => [item, total(item)]))
  bot.on('physicsTick', () => { if (hops.length === 1 && sim.blockName(14, 64, 4) !== 'cobblestone') for (const cell of STORE_WALL) put(sim, bot, cell, 'cobblestone') })
  s.declare(); chat('supply want quartz 64'); chat('supply start')
  const blocked = await s.runQueued(20000)
  assert.equal(blocked.error, undefined, String(blocked.error && blocked.error.stack))
  assert.match(blocked.lines.at(-1), /^Supply unreachable: I cannot reach the store chest 16 64 5\. A trip is open \(unreachable\): "supply home" brings me and what I carry back\./, blocked.lines.join(' | '))
  assert.ok(STORE_WALL.every(cell => sim.blockName(...cell) === 'cobblestone'), 'the wall stands')
  assert.equal(s.dimension(), 'minecraft:overworld')
  assert.equal(sim.count('quartz'), NR_OWN.quartz + 64, 'the cargo is still in the bag')
  assert.equal(chests.held(NR.store, 'quartz'), 10)
  for (const item of NR_ITEMS) assert.equal(total(item), before[item], item + ' conserved')
  const open = mod.status().openTrip
  assert.deepEqual(open.carry, { quartz: 64 })
  const closed = playedFairly(sim, walks, steps, hops)

  for (const cell of STORE_WALL) put(sim, bot, cell, 'air')
  assert.match(chat('supply home'), /Coming home with what I carry/)
  const home = await s.runQueued(10000)
  assert.equal(home.error, undefined, String(home.error && home.error.stack))
  assert.equal(chests.held(NR.store, 'quartz'), 10 + 64)
  assert.deepEqual(sim.inv(), NR_OWN)
  assert.deepEqual(home.lines, ['Supply delivered. Earned this run: 64 quartz.'])
  assert.deepEqual(mod.status().earned, { quartz: 64 }, 'every step of the cargo was seen: it is earned')
  assert.equal(mod.status().openTrip, null)
  for (const item of NR_ITEMS) assert.equal(total(item), before[item], item + ' conserved')
  opensInReach(chests)
  const reopened = playedFairly(sim, walks, steps, hops)
  context.diagnostic(`netherroute 3b blocked ${JSON.stringify({ ticks: blocked.ticks, ...closed })} reopened ${JSON.stringify({ ticks: home.ticks, lines: home.lines, ...reopened })}`)
})

test('netherroute 4: "supply stop" in the Nether with cargo in the bag: the trip stays open; "supply home" verifies the source, comes back through the portal and credits the cargo', async context => {
  const s = await netherWorld(context)
  const { sim, bot, chests, walks, steps, hops, mod, total, chat } = s
  const before = Object.fromEntries(NR_ITEMS.map(item => [item, total(item)]))
  s.declare(); chat('supply want quartz 64'); chat('supply start')
  let stoppedAt = null
  const stopped = await s.runQueued(20000, {
    during: ctx => {
      if (stoppedAt || s.dimension() !== 'minecraft:the_nether' || sim.count('quartz') <= NR_OWN.quartz) return
      stoppedAt = { tick: sim.ticks, quartz: sim.count('quartz') }
      chat('supply stop'); ctx.abort()
    }
  })
  assert.ok(stoppedAt, 'the stop came in the Nether with cargo')
  assert.equal(stopped.error && stopped.error.name, 'AbortError', 'a stop parks the task')
  assert.equal(s.dimension(), 'minecraft:the_nether')
  const open = mod.status().openTrip
  assert.ok(open && open.carry.quartz > 0, JSON.stringify(mod.status()))
  const carried = sim.count('quartz') - NR_OWN.quartz
  assert.equal(open.carry.quartz, carried, 'the bag gain was booked when the fetch stopped')

  assert.match(chat('supply home'), /Coming home with what I carry/)
  const home = await s.runQueued(10000)
  assert.equal(home.error, undefined, String(home.error && home.error.stack))
  assert.equal(s.dimension(), 'minecraft:overworld')
  assert.equal(chests.held(NR.store, 'quartz'), 10 + carried)
  assert.equal(chests.held(NR.source, 'quartz'), 150 - carried)
  assert.deepEqual(sim.inv(), NR_OWN)
  assert.deepEqual(home.lines, [`Supply delivered: stopped before loading was done: came home with what I had taken. Earned this run: ${carried} quartz.`])
  assert.deepEqual(mod.status().earned, { quartz: carried }, 'the source chest was read again: the carried cargo is earned')
  assert.equal(mod.status().openTrip, null)
  for (const item of NR_ITEMS) assert.equal(total(item), before[item], item + ' conserved')
  opensInReach(chests)
  const fair = playedFairly(sim, walks, steps, hops)
  context.diagnostic(`netherroute 4 ${JSON.stringify({ stoppedAt, carried, homeTicks: home.ticks, lines: home.lines, ...fair })}`)
})

// ================================================================ brain/endprep (CIV-32) ================================================================
// One rock chamber (feet y 64, stone floor y 63, ceiling y 67), from west to east:
//   bay A    x 0..5     warehouse chest WA (bread, cobblestone, torches, arrows, a sword, a shield) in its north-west corner
//   wall     x 6        one doorway at z 0 (2 tall)
//   bay B    x 7..11    warehouse chest WB (bow, water bucket, iron pickaxes, ender pearls, ender eyes) behind a pillar at x 9, z 1..2
//   rock     x 12..15   a 1-wide, 2-tall corridor at z -2
//   room C   x 16..23   the pickup chest (the human collects the kit here; the route starts here); the bot starts here
//   rock     x 24..25   a 1-wide, 2-tall corridor at z 4
//   portal room x 26..37, z -5..5: a ring of 12 end_portal_frame blocks around 32 64 0 over a lava pool (the 3 by 3 hole at y 63);
//            4 frames hold an eye. One more frame (with an eye) is buried in the rock wall at 32 64 -6 behind a stone pillar: only x-ray could read it.
const EP = { WA: [1, 64, -5], WB: [9, 64, 5], PICKUP: [22, 64, -5], CENTER: [32, 64, 0], HIDDEN: [32, 64, -6], start: [18.5, 64, 0.5] }
const EP_CORRIDOR = [12, 13, 14, 15].map(x => [x, 64, -2])
const EP_DOOR = [[24, 64, 4], [25, 64, 4]]
const EP_OWN = { bread: 12, ender_eye: 3, stone_pickaxe: 1 }
const EP_KEEP = { bread: 8, ender_eye: 2, ender_pearl: 4, torch: 8 }
const EP_STOCK = {
  WA: [{ name: 'bread', count: 64 }, { name: 'cobblestone', count: 64 }, { name: 'cobblestone', count: 30 }, { name: 'torch', count: 40 }, { name: 'arrow', count: 64 }, { name: 'arrow', count: 20 }, { name: 'iron_sword', count: 1 }, { name: 'iron_sword', count: 1 }, { name: 'shield', count: 1 }],
  WB: [{ name: 'bow', count: 1 }, { name: 'bow', count: 1 }, { name: 'water_bucket', count: 1 }, { name: 'iron_pickaxe', count: 1 }, { name: 'iron_pickaxe', count: 1 }, { name: 'ender_pearl', count: 16 }, { name: 'ender_eye', count: 16 }]
}
const EP_ITEMS = ['bread', 'iron_sword', 'shield', 'bow', 'arrow', 'water_bucket', 'iron_pickaxe', 'cobblestone', 'torch', 'ender_pearl', 'ender_eye', 'stone_pickaxe']
const RING_EYES = new Set([0, 4, 7, 10])

function buildEnd(sim, { extra = () => {} } = {}) {
  sim.fill(-2, 60, -8, 39, 68, 8, 'stone')
  const carve = (x0, x1, z0, z1, y1 = 66) => { for (let x = x0; x <= x1; x++) for (let y = 64; y <= y1; y++) for (let z = z0; z <= z1; z++) sim.clear(x, y, z) }
  carve(0, 5, -6, 6)                                  // bay A
  carve(6, 6, 0, 0, 65)                               // doorway A|B
  carve(7, 11, -6, 6)                                 // bay B
  sim.fill(9, 64, 1, 9, 66, 2, 'stone')               // a pillar in bay B
  for (const [x, y, z] of EP_CORRIDOR) { sim.clear(x, y, z); sim.clear(x, y + 1, z) }
  carve(16, 23, -6, 6)                                // room C
  for (const [x, y, z] of EP_DOOR) { sim.clear(x, y, z); sim.clear(x, y + 1, z) }
  carve(26, 37, -5, 5)                                // the portal room
  const { ringAround } = require('../brain/endprep/portal')
  ringAround(EP.CENTER).forEach((pos, index) => sim.set(...pos, 'end_portal_frame', { eye: RING_EYES.has(index), facing: 'north' }))
  for (let x = 31; x <= 33; x++) for (let z = -1; z <= 1; z++) sim.set(x, 63, z, 'lava', { level: 0 })
  sim.set(...EP.HIDDEN, 'end_portal_frame', { eye: true, facing: 'south' })
  for (const y of [64, 65, 66]) sim.set(EP.HIDDEN[0], y, EP.HIDDEN[2] + 1, 'stone')   // a stone pillar against the wall covers its only open face
  sim.set(...EP.WA, 'chest', { facing: 'south', type: 'single', waterlogged: false })
  sim.set(...EP.WB, 'chest', { facing: 'north', type: 'single', waterlogged: false })
  sim.set(...EP.PICKUP, 'chest', { facing: 'south', type: 'single', waterlogged: false })
  extra(sim)
}

async function endWorld(context, { extra, stock = EP_STOCK, lib } = {}) {
  const w = await world(context, { prefix: 'endprep-physics-', pos: EP.start, bounds: { x0: -4, x1: 41, y0: 56, y1: 72, z0: -10, z1: 10 }, inv: EP_OWN, build: sim => buildEnd(sim, { extra }) })
  const chests = installChests(w.sim, w.bot, [[EP.WA, stock.WA], [EP.WB, stock.WB], [EP.PICKUP, []]])
  // every frame the body skills accepted as seen, re-checked with the lab's shape raycast from the eye at that moment (no x-ray): a block
  // is in sight when the ray to one of its six face centres reaches it, or reaches that point with nothing in between (a frame is 13/16
  // tall: the point over its top face is in the air just above it, and a clear ray there shows the top of the frame)
  const sightings = []
  const canSee = w.skills.canSee
  const FACES = [[0, 0.5, 0], [0, -0.5, 0], [0.5, 0, 0], [-0.5, 0, 0], [0, 0, 0.5], [0, 0, -0.5]]
  w.skills.canSee = (target) => {
    const ok = canSee(target)
    if (ok && target && target.name === 'end_portal_frame') {
      const from = w.bot.entity.position.offset(0, 1.62, 0)
      const clear = FACES.some(([dx, dy, dz]) => {
        const point = target.position.offset(0.5 + dx, 0.5 + dy, 0.5 + dz), offset = point.minus(from), length = offset.norm()
        const hit = w.bot.world.raycast(from, offset.scaled(1 / length), length - 0.02)
        return !hit || key(hit.position) === key(target.position)
      })
      sightings.push({ at: target.position.toArray(), clear, from: from.floored().toArray() })
    }
    return ok
  }
  const warehouse = require('../brain/warehouse')(w.api)
  const mod = (lib || require('../brain/endprep'))(w.api)
  w.chat(`warehouse chest ${EP.WA.join(' ')}`); w.chat(`warehouse chest ${EP.WB.join(' ')}`)
  for (const [item, count] of Object.entries(EP_KEEP)) w.chat(`warehouse keep ${item} ${count}`)
  const total = (name) => chests.held(EP.WA, name) + chests.held(EP.WB, name) + chests.held(EP.PICKUP, name) + w.sim.count(name)
  const reserveHeld = () => Object.entries(EP_KEEP).every(([item, keep]) => chests.held(EP.WA, item) + chests.held(EP.WB, item) >= Math.min(keep, (stock.WA.concat(stock.WB)).filter(s => s.name === item).reduce((a, s) => a + s.count, 0)))
  const endHolds = () => mod.book.holds().filter(hold => String(hold.request || '').startsWith('end:'))
  return { ...w, chests, sightings, warehouse, mod, total, reserveHeld, endHolds }
}

function noXray(s) {
  assert.ok(s.sightings.every(sighting => sighting.clear), 'every frame read had a clear ray: ' + JSON.stringify(s.sightings.filter(x => !x.clear)))
  assert.ok(!s.sightings.some(sighting => sighting.at.join() === EP.HIDDEN.join()), 'the frame buried in the rock was never read')
}

test('endprep 1: "end prepare" walks pickup chest -> portal room -> back on real physics, reads only the frames in sight, and stages the preset End kit from two warehouse bays above the reserve', async context => {
  const s = await endWorld(context)
  const { sim, bot, chests, walks, steps, mod, total, chat } = s
  const body = watchBody(sim, bot, [[31, 63, -1], [32, 63, 0], [33, 63, 1]])
  const before = Object.fromEntries(EP_ITEMS.map(item => [item, total(item)]))
  chat(`end chest ${EP.PICKUP.join(' ')}`)
  chat('end portal 30 64 0')
  assert.match(chat('end prepare'), /Walking the route to the portal, then packing the End kit/)
  const run = await s.runQueued(60000)
  context.diagnostic(`endprep 1 lines ${JSON.stringify(run.lines)}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  const route = mod.status().route
  assert.equal(route.status, 'verified', run.lines.join(' | '))
  assert.deepEqual(route.portal.center, EP.CENTER)
  assert.equal(route.portal.seen, 12, JSON.stringify(route.portal))
  assert.equal(route.portal.eyes, RING_EYES.size)
  assert.equal(route.portal.missing, 12 - RING_EYES.size)
  noXray(s)
  assert.equal(body.inLava, 0)
  assert.ok(body.minY > 63.9, 'never stepped into the lava pool: lowest feet ' + body.minY)
  assert.match(run.lines.at(-1), /^Ready for pickup at 22 64 -5/, run.lines.join(' | '))
  const eyes = 12 - RING_EYES.size + 2
  const want = { bread: 32, iron_sword: 1, shield: 1, bow: 1, arrow: 64, water_bucket: 1, iron_pickaxe: 1, cobblestone: 64, torch: 16, ender_pearl: 8, ender_eye: eyes }
  for (const [item, count] of Object.entries(want)) assert.equal(chests.held(EP.PICKUP, item), count, item)
  assert.deepEqual(sim.inv(), EP_OWN, 'the bot keeps its own bread, eyes and pickaxe')
  assert.ok(s.reserveHeld(), 'the protected reserve holds')
  for (const item of EP_ITEMS) assert.equal(total(item), before[item], item + ' conserved')
  assert.deepEqual(mod.book.active(), [], 'every reservation settled')
  assert.ok(s.endHolds().length > 0 && s.endHolds().every(hold => hold.state === 'closed' && hold.why === 'delivered'), JSON.stringify(s.endHolds()))
  assert.ok(mod.status().readiness.ready)
  for (const [index, pos] of require('../brain/endprep/portal').ringAround(EP.CENTER).entries()) {
    assert.equal(sim.blockName(...pos), 'end_portal_frame')
    assert.equal(String(sim.blockProps(...pos).eye), String(RING_EYES.has(index)), 'no frame filled or emptied')
  }
  opensInReach(chests)
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`endprep 1 ${JSON.stringify({ runTicks: run.ticks, opens: chests.opens.length, sightings: s.sightings.length, ...fair })}`)
})

const wallDoor = sim => { for (const [x, y, z] of EP_DOOR) { sim.set(x, y, z, 'cobblestone'); sim.set(x, y + 1, z, 'cobblestone') } }
const doorStands = s => EP_DOOR.every(([x, y, z]) => s.sim.blockName(x, y, z) === 'cobblestone' && s.sim.blockName(x, y + 1, z) === 'cobblestone')

test('endprep 2: the portal room walled off by a player (production escalate: true): "end route" is no access, nothing dug, and the bot walks back to the pickup chest', async context => {
  const s = await endWorld(context, { extra: wallDoor })
  const { sim, bot, chests, walks, steps, mod, chat } = s
  chat(`end chest ${EP.PICKUP.join(' ')}`); chat('end portal 30 64 0'); chat('end route')
  const run = await s.runQueued(20000)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.match(run.lines[0], /^End route no-access: no walkable way to the portal: stopped \d+ blocks short at .* it needs an agreed way in\.$/, run.lines.join(' | '))
  assert.ok(doorStands(s), 'the wall stands')
  const route = mod.status().route
  assert.equal(route.status, 'no-access')
  assert.equal(route.back, true, 'walked back to the pickup chest')
  assert.ok(bot.entity.position.distanceTo(new Vec3(EP.PICKUP[0] + 0.5, 64, EP.PICKUP[2] + 0.5)) <= 3.5, 'home by the pickup chest: ' + bot.entity.position)
  assert.equal(s.sightings.length, 0, 'no frame read through the wall')
  assert.equal(chests.opens.length, 0)
  assert.deepEqual(sim.inv(), EP_OWN)
  assert.match(chat('end status'), /not ready: the last route check was no-access/)
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`endprep 2 ${JSON.stringify({ runTicks: run.ticks, stoppedAt: route.stoppedAt, remaining: route.remaining, ...fair })}`)
})

test('endprep 2 (mutation check): brain/endprep without escalate: false on its walk digs through the player\'s wall into the portal room', async context => {
  const lib = mutant('../brain/endprep', '{ label, ms: 60000, isAborted, escalate: false }', '{ label, ms: 60000, isAborted }')
  const s = await endWorld(context, { extra: wallDoor, lib })
  s.chat(`end chest ${EP.PICKUP.join(' ')}`); s.chat('end portal 30 64 0'); s.chat('end route')
  const run = await s.runQueued(30000)
  assert.ok(s.sim.dug.length > 0, 'the escalating walk dug: ' + JSON.stringify(s.walks))
  assert.ok(s.sim.dug.some(dig => dig.at[0] >= 24 && dig.at[0] <= 25), 'it tunnelled into the walled-off portal room: ' + JSON.stringify(s.sim.dug))
  context.diagnostic(`endprep 2 mutant ${JSON.stringify({ lines: run.lines, dug: s.sim.dug.map(d => d.name + '@' + d.at.join(',')) })}`)
})

test('endprep 3: the corridor to the pickup chest closes while the bot carries End kit items: nothing dug, the cargo goes back to the chests it came from, no reservation leaks, and the kit is staged once it reopens', async context => {
  const s = await endWorld(context)
  const { sim, bot, chests, walks, steps, mod, total, chat } = s
  const before = Object.fromEntries(EP_ITEMS.map(item => [item, total(item)]))
  let closedAt = null
  bot.on('physicsTick', () => {
    if (closedAt || sim.count('ender_pearl') <= 0 || bot.entity.position.x > 11) return
    closedAt = { tick: sim.ticks, carried: Object.fromEntries(EP_ITEMS.map(item => [item, sim.count(item) - (EP_OWN[item] || 0)]).filter(([, n]) => n > 0)) }
    for (const y of [64, 65]) put(sim, bot, [14, y, -2], 'stone')
  })
  chat(`end chest ${EP.PICKUP.join(' ')}`)
  assert.match(chat('end stage'), /Packing the End kit/)
  const blocked = await s.runQueued(30000)
  assert.equal(blocked.error, undefined, String(blocked.error && blocked.error.stack))
  assert.ok(closedAt, 'the corridor was closed while the bot carried kit items')
  assert.match(blocked.lines[0], /^End kit (short|interrupted|unreachable|blocked)/, blocked.lines.join(' | '))
  assert.deepEqual([sim.blockName(14, 64, -2), sim.blockName(14, 65, -2)], ['stone', 'stone'], 'nothing dug through')
  assert.ok(bot.entity.position.x < 14)
  assert.deepEqual(sim.inv(), EP_OWN, 'the carried cargo went back; the bot\'s own items stay')
  for (const [chest, stacks] of [[EP.WA, EP_STOCK.WA], [EP.WB, EP_STOCK.WB]]) {
    for (const item of new Set(stacks.map(stack => stack.name))) assert.equal(chests.held(chest, item) + chests.held(EP.PICKUP, item), stacks.filter(stack => stack.name === item).reduce((a, x) => a + x.count, 0), `${item} back in its own chest (or delivered)`)
  }
  for (const item of EP_ITEMS) assert.equal(total(item), before[item], item + ' conserved')
  assert.deepEqual(mod.book.active(), [], 'no reservation leaked')
  assert.ok(s.endHolds().some(hold => hold.why === 'returned'), JSON.stringify(s.endHolds()))
  assert.ok(s.reserveHeld())
  assert.equal(mod.status().readiness.ready, false)
  opensInReach(chests)
  const closed = playedFairly(sim, walks, steps)

  for (const y of [64, 65]) put(sim, bot, [14, y, -2], 'air')
  assert.match(chat('end stage'), /Packing the End kit/)
  const ready = await s.runQueued(40000)
  assert.equal(ready.error, undefined, String(ready.error && ready.error.stack))
  assert.match(ready.lines[0], /^End kit staged in .*14 ender_eye\.$/, ready.lines.join(' | '))
  assert.equal(chests.held(EP.PICKUP, 'ender_eye'), 14, 'before a route check: all 12 eyes and 2 spares')
  assert.equal(chests.held(EP.PICKUP, 'ender_pearl'), 8)
  assert.deepEqual(sim.inv(), EP_OWN)
  assert.ok(s.reserveHeld())
  for (const item of EP_ITEMS) assert.equal(total(item), before[item], item + ' conserved')
  assert.deepEqual(mod.book.active(), [])
  opensInReach(chests)
  const reopened = playedFairly(sim, walks, steps)
  context.diagnostic(`endprep 3 blocked ${JSON.stringify({ lines: blocked.lines, closedAt, ticks: blocked.ticks, ...closed })} reopened ${JSON.stringify({ ticks: ready.ticks, ...reopened })}`)
})

test('endprep 4: the warehouse is short of pearls and eyes above its reserve: an honest short kit, the reserve and the bot\'s own eyes untouched, then a block after two packings that deliver nothing', async context => {
  const stock = { WA: EP_STOCK.WA, WB: EP_STOCK.WB.map(stack => stack.name === 'ender_pearl' ? { ...stack, count: 6 } : stack.name === 'ender_eye' ? { ...stack, count: 4 } : stack) }
  const s = await endWorld(context, { stock })
  const { sim, chests, walks, steps, mod, total, chat } = s
  const before = Object.fromEntries(EP_ITEMS.map(item => [item, total(item)]))
  chat(`end chest ${EP.PICKUP.join(' ')}`)
  chat('end stage')
  const first = await s.runQueued(40000)
  assert.equal(first.error, undefined, String(first.error && first.error.stack))
  assert.match(first.lines[0], /^End kit short/, first.lines.join(' | '))
  assert.equal(chests.held(EP.PICKUP, 'ender_pearl'), 2, 'only what was above the reserve of 4')
  assert.equal(chests.held(EP.PICKUP, 'ender_eye'), 2, 'only what was above the reserve of 2')
  assert.equal(chests.held(EP.WB, 'ender_pearl'), 4)
  assert.equal(chests.held(EP.WB, 'ender_eye'), 2)
  assert.deepEqual(sim.inv(), EP_OWN, 'the bot\'s own 3 eyes and its food are not spent on the kit')
  assert.equal(mod.status().readiness.ready, false)
  assert.match(chat('end status'), /not ready: .*the last packing was short/)
  assert.deepEqual(mod.book.active(), [])
  // the second packing finds nothing more above the reserve (a short run that delivers nothing); the third such run blocks the kit
  const second = await (chat('end stage'), s.runQueued(40000))
  assert.match(second.lines[0], /^End kit short: ender_pearl 2\/8 .*ender_eye 2\/14/, second.lines.join(' | '))
  assert.deepEqual([chests.held(EP.PICKUP, 'ender_pearl'), chests.held(EP.PICKUP, 'ender_eye')], [2, 2], 'nothing fetched twice')
  const third = await (chat('end stage'), s.runQueued(40000))
  assert.match(third.lines.join(' | '), /End kit blocked/)
  assert.match(chat('end stage'), /End kit blocked/)
  assert.equal(s.submitted.length, 0)
  assert.deepEqual(sim.inv(), EP_OWN)
  assert.ok(s.reserveHeld())
  for (const item of EP_ITEMS) assert.equal(total(item), before[item], item + ' conserved')
  assert.deepEqual(mod.book.active(), [])
  opensInReach(chests)
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`endprep 4 ${JSON.stringify({ first: first.lines, second: second.lines, third: third.lines, ...fair })}`)
})

test('endprep 5: "end stop" while the bot carries End kit items from the warehouse: the stop says so, nothing is lost, and the next "end stage" settles the carried items and stages the kit', async context => {
  const s = await endWorld(context)
  const { sim, bot, chests, walks, steps, mod, total, chat } = s
  const before = Object.fromEntries(EP_ITEMS.map(item => [item, total(item)]))
  chat(`end chest ${EP.PICKUP.join(' ')}`)
  chat('end stage')
  let stopped = null
  const first = await s.runQueued(30000, {
    during: ctx => {
      // once the pearls are in the bag and the book records them as carried (a stop during the very withdrawal, a few ticks, is not reported:
      // the book records the take after the window closes, and the next packing settles it)
      if (stopped || sim.count('ender_pearl') <= 0 || !mod.book.active().some(hold => hold.item === 'ender_pearl' && hold.state === 'carried')) return
      stopped = { tick: sim.ticks, at: bot.entity.position.floored().toArray(), carried: Object.fromEntries(EP_ITEMS.map(item => [item, sim.count(item) - (EP_OWN[item] || 0)]).filter(([, n]) => n > 0)), said: chat('end stop') }
      ctx.abort()
    }
  })
  assert.ok(stopped, 'the stop came while carrying')
  assert.equal(first.error && first.error.name, 'AbortError')
  context.diagnostic(`endprep 5 stop ${JSON.stringify(stopped)} active ${JSON.stringify(mod.book.active().map(h => [h.request, h.item, h.state, h.count]))}`)
  for (const item of EP_ITEMS) assert.equal(total(item), before[item], item + ' conserved at the stop')
  assert.match(stopped.said, /End prep stopped/)
  assert.match(stopped.said, /I carry .*ender_pearl/, 'the stop says what warehouse cargo is still in the bag')

  chat('end stage')
  const ready = await s.runQueued(40000)
  assert.equal(ready.error, undefined, String(ready.error && ready.error.stack))
  assert.match(ready.lines[0], /^End kit staged/, ready.lines.join(' | '))
  assert.equal(chests.held(EP.PICKUP, 'ender_pearl'), 8)
  assert.equal(chests.held(EP.PICKUP, 'ender_eye'), 14)
  assert.deepEqual(sim.inv(), EP_OWN)
  assert.ok(s.reserveHeld())
  for (const item of EP_ITEMS) assert.equal(total(item), before[item], item + ' conserved')
  assert.deepEqual(mod.book.active(), [], 'no reservation left open')
  opensInReach(chests)
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`endprep 5 ${JSON.stringify({ lines: ready.lines, ticks: ready.ticks, ...fair })}`)
})

test('netherroute 5: "supply stop" while the bot stands in the overworld portal waiting for the transfer: it steps back out and does not cross into the Nether alone', async context => {
  const s = await netherWorld(context)
  const { sim, bot, chests, walks, steps, hops, mod, chat } = s
  s.declare(); chat('supply want quartz 64'); chat('supply start')
  let stoppedAt = null
  const stopped = await s.runQueued(20000, {
    during: ctx => {
      if (stoppedAt || hops.length || sim.blockName(...bot.entity.position.floored().toArray()) !== 'nether_portal') return
      stoppedAt = { tick: sim.ticks, at: bot.entity.position.floored().toArray() }
      chat('supply stop'); ctx.abort()
    }
  })
  assert.ok(stoppedAt, 'the stop came while the bot stood in the portal')
  assert.equal(stopped.error && stopped.error.name, 'AbortError')
  // the task is over; the world goes on ticking (the server would transfer a player who stays in the portal)
  await sim.run(null, 200)
  assert.equal(s.dimension(), 'minecraft:overworld', 'a stop is not a crossing: the bot did not go to the Nether on its own')
  assert.equal(hops.length, 0, JSON.stringify(hops))
  assert.notEqual(sim.blockName(...bot.entity.position.floored().toArray()), 'nether_portal', 'it stepped back out of the portal')
  assert.equal(chests.opens.length, 0)
  assert.deepEqual(sim.inv(), NR_OWN)
  // "supply home" from here: nothing to bring, the open trip closes without a crossing
  chat('supply home')
  const home = await s.runQueued(5000)
  assert.equal(home.error, undefined, String(home.error && home.error.stack))
  assert.equal(mod.status().openTrip, null)
  assert.equal(hops.length, 0)
  const fair = playedFairly(sim, walks, steps, hops)
  context.diagnostic(`netherroute 5 ${JSON.stringify({ stoppedAt, homeLines: home.lines, ...fair })}`)
})

test('netherroute 1 (mutation check): with the stock nav SegmentWalker (a portal block counts as a hazard) the step into the portal stops short and never crosses', async context => {
  const s = await netherWorld(context)
  const io = mutant('../brain/netherroute/io', "const walker = new PortalStepWalker({", "const walker = new SegmentWalker({")
  const ctx = makeCtx(s.sim, s.bot)
  const routeIo = io.makeRouteIo({ bot: s.bot, S: s.skills, ctx, api: s.api })
  let done = false, result
  s.skills.withCtx(ctx, async () => (await routeIo.walkTo(NR.owLanding)) && routeIo.enterPortal(NR.owPortal, 'the_nether')).then(value => { result = value }, error => { result = error }).finally(() => { done = true })
  await s.sim.run(() => done, 3000)
  assert.equal(result, false, String(result))
  assert.equal(s.dimension(), 'minecraft:overworld')
  assert.equal(s.hops.length, 0)
  assert.notEqual(s.sim.blockName(...s.bot.entity.position.floored().toArray()), 'nether_portal')
  context.diagnostic(`netherroute 1 mutant stopped at ${s.bot.entity.position}`)
})

test('endprep 6: the way back is walled off while the bot is in the portal room: "one-way", it says where it stopped, nothing is dug and the kit is not staged', async context => {
  const s = await endWorld(context)
  const { sim, bot, chests, walks, steps, mod, chat } = s
  let closedAt = null
  bot.on('physicsTick', () => { if (!closedAt && bot.entity.position.x > 27) { closedAt = sim.ticks; for (const [x, y, z] of EP_DOOR) for (const dy of [0, 1]) put(sim, bot, [x, y + dy, z], 'cobblestone') } })
  chat(`end chest ${EP.PICKUP.join(' ')}`); chat('end portal 30 64 0'); chat('end prepare')
  const run = await s.runQueued(20000)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.ok(closedAt, 'the wall went up behind the bot')
  assert.match(run.lines[0], /^End route one-way: I reached the portal but could not walk back \(.*\), stopped at \d+ 64 -?\d+\.$/, run.lines.join(' | '))
  assert.equal(run.lines.length, 1, 'no kit staged on a one-way route')
  assert.ok(doorStands(s), 'nothing dug')
  assert.ok(bot.entity.position.x > 25, 'still in the portal room')
  const route = mod.status().route
  assert.equal(route.status, 'one-way')
  assert.equal(route.portal.seen, 12)
  assert.deepEqual(route.stoppedAt, bot.entity.position.floored().toArray())
  assert.equal(chests.opens.length, 0)
  assert.deepEqual(sim.inv(), EP_OWN)
  noXray(s)
  assert.match(chat('end status'), /not ready: the last route check was one-way/)
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`endprep 6 ${JSON.stringify({ runTicks: run.ticks, closedAt, stoppedAt: route.stoppedAt, ...fair })}`)
})
