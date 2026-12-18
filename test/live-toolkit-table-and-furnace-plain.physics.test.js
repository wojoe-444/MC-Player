'use strict'
// Three walks to a crafting table or furnace the bot cannot reach, left over after Wave 16B (#823, S.ensureTable) and Wave 17A (#822, think.js):
//   1. brain/autopilot/plan.js tool-kit: live LAN 62616 (Wave 13D) logged "tool-kit: walked to the table at (979, 52, 2624) false" three times
//      in ten minutes. The step walked (plainly) to the same remembered st.tables entry every run and never banned it, and S.knownTable /
//      FS.knownTable could not know it was unreachable. Now a banned table is skipped (in the run and in need()), and a walk that fails or ends
//      with no table in reach and in view bans it for 10 minutes with the same 't' key S.ensureTable uses.
//   2. brain/autopilot/skills.js S.craft: the walk into reach of the table S.ensureTable returned (a table in view, out of reach) was the
//      default ESCALATING go-to, which digs Walter's walls. Now it is plain; still out of reach after it, the table is banned and the bag's own
//      table is set down instead of crafting at a table the server will not open.
//   3. brain/autopilot/skills.js S.ensureFurnace: the walk to a furnace sealed in Walter's smithy escalated and dug two blocks out of the wall
//      (Waves 15C and 17A). Now it is one plain walk; a walk that does not end with a furnace in view bans that furnace for 10 minutes
//      (S.FURNACE_BAN_MS, S.furnaceBanned, key 'f' + x,y,z) and the bag's own furnace is set down. S.furnaceNear and FS.furnaceNear
//      (brain/autopilot/fastscan.js) skip a banned furnace; with no ban each is the one findBlock it always was.
//
// The scenes run on REAL mineflayer-pathfinder + prismarine-physics (tools/ladderlab/world over test/nav.helpers), the real brain/los.js and
// minecraft-data 1.21.6: offline, virtual time, no server. The Navigator is built at its PRODUCTION default `escalate: true`, so a walk that
// does not pass `escalate: false` escalates and digs.
//   TK1  the real plan.js tool-kit step (makeGoals + makePlan over the real skills), a remembered table sealed in Walter's cobblestone room:
//        the first run walks there once, plainly (nothing dug), bans it for 10 minutes, crafts a table and a stone pickaxe at its own table;
//        the second run (moved away, no table in the bag) makes no walk to the banned table; need() no longer counts it
//   TK3  the step's other way to a table (none remembered, the nearest within 48 of home): the same, one walk, banned, none the next run
//   TK2  control: a remembered table in the open: the walk reaches it, no ban, the pickaxe is crafted at that table
//   CR1  S.craft with a table in view at the bottom of Walter's cellar, seen from a nook the bot cannot leave on foot, 4.69 blocks from the
//        eye: one plain walk, nothing dug, that table banned, the bag's table set down, the pickaxe crafted at it; nothing refused
//        (no craft at the far table)
//   FN1  S.ensureFurnace with a furnace sealed in Walter's cobblestone room: one plain walk, nothing dug, banned 10 min, its own furnace set
//        down in view; after taking it back, the second call makes no walk to the banned furnace; after 10 minutes the ban ends
//   FN2  FS.furnaceNear on a stock prismarine world (canFastScan true): skips a banned furnace, finds an unbanned second one, the same answer
//        as S.furnaceNear, null when all are banned, both back after 10 minutes
//   C1   control: the furnace walk escalating digs Walter's wall; C2: the walk into reach of the cellar table escalating digs his cobblestone
//   M*   every fix taken back in turn (a mutated copy of the production file): a scene above fails, for the reason named. Every scene stops
//        at the first dig of Walter's cobblestone (a rule of play broken) instead of letting an escalating go-to dig on.
// On unmodified af3556a TK1, TK3, CR1, FN1 and FN2 fail (TK1: two walks to the sealed table in one run; CR1: the craft fails; FN1: the
// escalating walk digs the smithy wall); TK2, C1 and C2 pass.
// Model (as test/skills-craft-place.physics.test.js and test/live-unreachable-table.test.js have it): a place, dig or craft at a table is
// refused beyond 4.5 blocks or without a clear ray from the eye; a crafting table digs out by hand, a furnace with a pickaxe.
// NOT modelled: item entities, packet latency, mobs, light, hunger, tool wear, the server's own block-update order, the step picker
// (TK1 calls the tool-kit step's run() and need() directly, not G.step()).
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const Module = require('node:module')
const { EventEmitter } = require('node:events')
const { rig, Vec3, mcData, goals, Block } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSkills = require('../brain/autopilot/skills')
const makeGoals = require('../brain/autopilot/goals')
const makePlan = require('../brain/autopilot/plan')
const FS = require('../brain/autopilot/fastscan')
const makeSafehand = require('../brain/safehand')
const { Recipe } = require('prismarine-recipe')('1.21.6')

const REACH = 4.5
const TEN_MIN = 10 * 60000
const key = (p) => `${p.x},${p.y},${p.z}`
const eyeOf = (bot) => bot.entity.position.offset(0, 1.62, 0)
const centre = (b) => b.position.offset(0.5, 0.5, 0.5)

// ---------------------------------------------------------------- mutants ----------------------------------------------------------------

// a copy of a production module with pieces of text changed: pairs [[from, to], ...]; each `from` must be in the file exactly once
function mutant(rel, pairs) {
  const file = require.resolve(rel)
  let source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  for (const [from, to] of pairs) {
    assert.equal(source.split(from).length - 1, 1, `the mutation target is in ${rel} exactly once: ${from}`)
    source = source.split(from).join(to)
  }
  const copy = new Module(file, module)
  copy.filename = file
  copy.paths = Module._nodeModulePaths(path.dirname(file))
  copy._compile(source, file)
  return copy.exports
}

// ---------------------------------------------------------------- virtual time, step log, fairness ----------------------------------------------------------------

// Date.now follows the lab's ticks plus `clock.skew` (the 10-minute jumps); timers follow the ticks alone
function virtualTime(context, sim, bot) {
  const began = Date.now(), clock = { skew: 0 }
  context.mock.method(Date, 'now', () => began + sim.now() + clock.skew)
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
  return clock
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
// Walter's rules of play, checked over the whole scene: nothing refused (reach, sight, a box in the way, a craft at a far table), no window
// opened by a click meant to place, every walk plain (no escalation, no dig start) unless allowed, only the allowed digs, no teleport (every
// physics tick under 0.35 blocks, at most one pathfinder recentring under 0.85 per walk) and no flight (never more than a jump up in one tick)
function playedFairly(sim, walks, steps, { escalateOk = false, digOk = () => false } = {}) {
  assert.deepEqual(sim.refused, [], 'nothing the lab refused')
  assert.deepEqual(sim.guiOpens, [], 'no window opened by a click meant to place')
  if (!escalateOk) for (const walk of walks) assert.deepEqual([walk.escalate, !!walk.startAtDig], [false, false], 'a plain walk: ' + JSON.stringify(walk))
  assert.deepEqual(sim.dug.filter(d => !digOk(d)), [], 'no dig but the allowed ones')
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  const biggest = Math.max(0, ...physics.map(step => step.distance))
  assert.ok(biggest < 0.35, 'no teleport: ' + JSON.stringify(physics.filter(step => step.distance >= 0.35)))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  assert.ok(snaps.length <= walks.length, JSON.stringify({ snaps, walks: walks.length }))
  assert.ok(steps.every(step => step.dy < 0.65), 'no flight')
  return { ticks: steps.length, maxPhysicsStep: +biggest.toFixed(3), snaps: snaps.length, walks: walks.length, digs: sim.dug.length, places: sim.placed.length }
}
// every go-to the navigator was asked for, with the cell it was for (a GoalLookAtBlock's block, a GoalNear's centre)
function recordWalks(sim, nav, walks = []) {
  const goto = nav.goto.bind(nav)
  nav.goto = async (goal, opts = {}) => {
    const startTick = sim.ticks, res = await goto(goal, opts)
    const to = goal && goal.pos ? key(goal.pos) : goal && Number.isFinite(goal.x) ? key({ x: Math.floor(goal.x), y: Math.floor(goal.y), z: Math.floor(goal.z) }) : null
    walks.push({ label: opts.label, ok: res.ok, err: res.err, escalate: opts.escalate, startAtDig: opts.startAtDig, ticks: sim.ticks - startTick, to, at: nav.bot.entity.position.floored().toArray() })
    return res
  }
  return walks
}
// stopIf: a rule of play broken (Walter's wall dug) ends the scene there and then: an escalating go-to left running digs on for minutes
async function drive(sim, fn, maxTicks, dump = () => '', stopIf = () => null) {
  let done = false, value, error, broken = null
  const startTick = sim.ticks
  Promise.resolve().then(fn).then(result => { value = result }, err => { error = err }).finally(() => { done = true })
  await sim.run(() => done || !!(broken = stopIf()), maxTicks)
  assert.equal(broken, null, 'a rule of play broken: ' + dump())
  assert.ok(done, 'the job did not finish within ' + maxTicks + ' ticks: ' + dump())
  if (error) throw error
  return { value, ticks: sim.ticks - startTick }
}

// ---------------------------------------------------------------- the world: findBlocks, bag, hands (place, dig), crafting ----------------------------------------------------------------

// mineflayer's findBlocks semantics (distance from the FLOORED position to the block's corner); the bag's count(); quiet windows
function worldBasics(sim, bot) {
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
  bot.inventory.count = (id) => bot.inventory.items().filter(it => it.type === id).reduce((n, it) => n + it.count, 0)
  bot.inventory.emptySlotCount = () => 20
  bot.clickWindow = async () => {}
  bot.closeWindow = () => {}
  bot.currentWindow = null
}
function rayMeets(bot, point, cell, past = 0.15) {
  const from = eyeOf(bot), d = point.minus(from), len = d.norm()
  if (len < 1e-6) return true
  const hit = bot.world.raycast(from, d.scaled(1 / len), len + past)
  return !!hit && key(hit.position) === key(cell)
}
const FACE_POINTS = [[0, 0, 0], [0.45, 0, 0], [-0.45, 0, 0], [0, 0.45, 0], [0, -0.45, 0], [0, 0, 0.45], [0, 0, -0.45]]
const seenBlock = (bot, b) => FACE_POINTS.some(([dx, dy, dz]) => rayMeets(bot, centre(b).offset(dx, dy, dz), b.position, 0.01))
const HAS_USE = /^(chest|barrel|furnace|crafting_table|smoker|blast_furnace|dropper|dispenser|hopper)$/
const DROPS = { stone: ['cobblestone', true], cobblestone: ['cobblestone', true], furnace: ['furnace', true], crafting_table: ['crafting_table', false], dirt: ['dirt', false], grass_block: ['dirt', false] }

function installHands(sim, bot) {
  sim.guiOpens = []
  const refuse = (why, extra) => sim.refused.push({ tick: sim.ticks, why, ...extra })
  const stillAir = (name, dest, cur) => new Error(`Server refused to place ${name} at ${dest}: the block is still ${cur ? cur.name : 'air'}`)
  const overlaps = (e, c) => {
    const p = e.position, w = (e.width || 0.6) / 2, h = e.height || 1.8
    return p.x - w < c.x + 1 && p.x + w > c.x && p.y < c.y + 1 && p.y + h > c.y && p.z - w < c.z + 1 && p.z + w > c.z
  }
  async function place(ref, face) {
    const fc = ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5)
    await bot.lookAt(fc, true)
    await new Promise(resolve => bot.once('physicsTick', resolve))
    const held = bot.heldItem, name = held ? held.name : 'nothing'
    const dest = ref.position.plus(face), cur = bot.blockAt(dest), at = dest.toArray()
    const current = bot.blockAt(ref.position)
    if (!held || held.count <= 0) { refuse('nothing-in-hand', { at }); throw stillAir(name, dest, cur) }
    if (HAS_USE.test(current.name) && !bot.controlState.sneak) { sim.guiOpens.push({ tick: sim.ticks, block: current.name, at: ref.position.toArray() }); refuse('used-the-block-instead', { at }); throw stillAir(name, dest, cur) }
    const d = eyeOf(bot).distanceTo(fc)
    if (d > REACH) { refuse('place-out-of-reach', { at, d: +d.toFixed(2) }); throw stillAir(name, dest, cur) }
    if (!rayMeets(bot, fc, ref.position)) { refuse('place-no-line-of-sight', { at }); throw stillAir(name, dest, cur) }
    if (!cur || cur.name !== 'air') { refuse('cell-not-empty', { at, is: cur && cur.name }); throw stillAir(name, dest, cur) }
    if (Block.fromProperties(name, {}, 0).shapes.length && overlaps(bot.entity, dest)) { refuse('entity-in-the-way', { at }); throw stillAir(name, dest, cur) }
    sim.set(...at, name, {})
    held.count--
    sim.placed.push({ tick: sim.ticks, name, at })
    bot.emit('blockUpdate', cur, bot.blockAt(dest))
  }
  bot._placeBlockWithOptions = (ref, face) => place(ref, face)
  bot.placeBlock = (ref, face) => place(ref, face)
  bot.activateBlock = async (block) => { sim.guiOpens.push({ tick: sim.ticks, block: block.name, at: block.position.toArray() }) }
  bot.canDigBlock = (b) => !!b && b.name !== 'air' && b.name !== 'bedrock' && eyeOf(bot).distanceTo(centre(b)) <= REACH
  bot.dig = async (b) => {
    const at = b.position.toArray(), name = b.name
    if (!bot.canDigBlock(b)) { refuse('dig-out-of-reach', { at }); throw new Error('dig refused') }
    if (!seenBlock(bot, b)) { refuse('dig-no-line-of-sight', { at }); throw new Error('dig refused') }
    const hand = bot.heldItem && bot.heldItem.count > 0 ? bot.heldItem : null
    const ticks = Math.max(1, Math.ceil(b.digTime(hand ? hand.type : null, false, false, !bot.entity.onGround, [], {}) / 50))
    for (let i = 0; i < ticks; i++) await new Promise(resolve => bot.once('physicsTick', resolve))
    if (sim.blockName(...at) !== name) throw new Error('the block changed while digging')
    sim.clear(...at)
    sim.dug.push({ tick: sim.ticks, name, at })
    const drop = DROPS[name]
    if (drop && (!drop[1] || (hand && b.harvestTools && b.harvestTools[hand.type]))) sim.give(drop[0], 1)
    bot.emit('blockUpdate', b, bot.blockAt(b.position))
  }
}

// mineflayer plugins/craft.js over prismarine-recipe: a 3x3 recipe needs a table; a craft at a table opens it, refused beyond 4.5 or
// without sight of it (the window never opens); each craft takes 2 ticks
function installCrafting(sim, bot) {
  sim.crafts = []
  const have = (id) => bot.inventory.count(id, null)
  const met = (r, min, table) => (!r.requiresTable || !!table) && r.delta.every(d => have(d.id) + d.count * Math.ceil(min / r.result.count) >= 0)
  bot.recipesAll = (id, meta, table) => Recipe.find(id, meta).filter(r => !r.requiresTable || table)
  bot.recipesFor = (id, meta, min, table) => Recipe.find(id, meta).filter(r => met(r, min ?? 1, table))
  const nameOf = (id) => mcData.items[id].name
  bot.craft = async (recipe, count = 1, table) => {
    const result = nameOf(recipe.result.id)
    if (recipe.requiresTable && !table) throw new Error('Recipe requires craftingTable, but one was not supplied')
    if (table) {
      const b = bot.blockAt(table.position), d = eyeOf(bot).distanceTo(centre(b))
      if (b.name !== 'crafting_table' || d > REACH || !seenBlock(bot, b)) {
        sim.refused.push({ tick: sim.ticks, why: 'craft-table-out-of-reach-or-sight', at: table.position.toArray(), d: +d.toFixed(2) })
        throw new Error('Error: Event windowOpen did not fire within timeout of 20000ms')
      }
    }
    for (let i = 0; i < count; i++) {
      for (let t = 0; t < 2; t++) await new Promise(resolve => bot.once('physicsTick', resolve))
      if (recipe.delta.some(d => d.count < 0 && have(d.id) < -d.count)) { sim.crafts.push({ tick: sim.ticks, result, ok: false }); throw new Error('Error: missing ingredient') }
      for (const d of recipe.delta) {
        if (d.count > 0) sim.give(nameOf(d.id), d.count)
        else bot.inventory.items().find(it => it.type === d.id).count += d.count
      }
      sim.crafts.push({ tick: sim.ticks, result, ok: true, table: table ? key(table.position) : null })
    }
  }
}

// ---------------------------------------------------------------- the rig ----------------------------------------------------------------

const BOUNDS = { x0: -8, x1: 20, y0: 56, y1: 72, z0: -4, z1: 14 }
async function labRig(context, { make = makeSkills, pos = [2.5, 64, 5.5], inv = {}, build = () => {}, plan = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolkit-furnace-plain-'))
  const registryEnv = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  const lab = await rig({ make: makeLab, pos, bounds: BOUNDS, inv }, sim => build(sim), { config: { escalate: true } })
  const disposers = []
  context.after(() => {
    for (const f of disposers) { try { f() } catch {} }
    lab.close()
    if (registryEnv === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = registryEnv
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const { sim, bot, nav } = lab
  assert.equal(nav.cfg.escalate, true, 'the production default: a go-to the plain planner cannot solve escalates unless told not to')
  const clock = virtualTime(context, sim, bot)
  worldBasics(sim, bot)
  installHands(sim, bot)
  installCrafting(sim, bot)
  const walks = recordWalks(sim, nav)
  const logs = []
  const navHandle = { nav, reach: nav.reach, goto: (goal, opts) => nav.goto(goal, opts) }
  const api = { nav: navHandle, say: () => {}, statePath: file => path.join(dir, file), profile: { get: () => ({ role: 'hillclimber', steps: null }) }, treefarm: null,
    log: (tag, msg) => logs.push({ tick: sim.ticks, tag, msg }), safehand: makeSafehand({ bot }) }
  const S = make({ bot, api, log: api.log })
  bot._lastResyncAt = Infinity
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
  let G = null
  if (plan) {
    const M = { surface: async () => true }
    G = makeGoals(S, M, api, api.log)
    disposers.push(() => G.dispose && G.dispose())
    plan(G, S, M, api, api.log)
  }
  const steps = stepLog(sim, bot)
  const dump = () => JSON.stringify({ pos: bot.entity.position, refused: sim.refused, placed: sim.placed, dug: sim.dug, crafts: sim.crafts, walks, inv: sim.inv(), logs: logs.slice(-10) })
  const wallDug = () => (sim.dug.some(isWall) ? 'Walter\'s cobblestone dug' : null)
  const run = (fn, maxTicks = 6000) => drive(sim, fn, maxTicks, dump, wallDug)
  const runOn = (fn, maxTicks = 6000) => drive(sim, fn, maxTicks, dump)     // controls: let the escalation dig
  const tagged = (tag) => logs.filter(l => l.tag === tag || (l.msg && String(l.msg).includes(tag)))
  return { sim, bot, nav, S, G, walks, logs, steps, clock, dump, run, runOn, tagged, api }
}

const flat = (sim) => { sim.fill(BOUNDS.x0, 56, BOUNDS.z0, BOUNDS.x1, 63, BOUNDS.z1, 'stone'); sim.fill(BOUNDS.x0, 63, BOUNDS.z0, BOUNDS.x1, 63, BOUNDS.z1, 'grass_block') }
// Walter's closed cobblestone room (his smithy): walls, roof and a 3x3x2 room inside, the station at its centre; no door
const ROOM = new Vec3(13, 64, 5)
function sealedRoom(sim, t, station) {
  sim.fill(t.x - 2, t.y, t.z - 2, t.x + 2, t.y + 2, t.z + 2, 'cobblestone')
  sim.fill(t.x - 1, t.y, t.z - 1, t.x + 1, t.y + 1, t.z + 1, 'air')
  sim.set(t.x, t.y, t.z, station, station === 'furnace' ? { facing: 'west', lit: false } : {})
}
function openRoom(sim, bot, t) {             // Walter takes the room down (all but the station)
  for (let x = t.x - 2; x <= t.x + 2; x++) for (let y = t.y; y <= t.y + 2; y++) for (let z = t.z - 2; z <= t.z + 2; z++) {
    if (x === t.x && y === t.y && z === t.z) continue
    const before = bot.blockAt(new Vec3(x, y, z))
    if (!before || before.name === 'air') continue
    sim.clear(x, y, z)
    bot.emit('blockUpdate', before, bot.blockAt(new Vec3(x, y, z)))
  }
}
const isWall = (d) => d.name === 'cobblestone'
const walksTo = (walks, t) => walks.filter(w => w.to === key(t))
const OPEN = new Vec3(-4, 64, 5)

// ---------------------------------------------------------------- TK: the plan.js tool-kit step ----------------------------------------------------------------

// the bag: no table, no pickaxe; wood for a table and sticks, cobblestone for a stone pickaxe
const KIT_BAG = { oak_log: 3, stick: 4, cobblestone: 3 }
async function TK1(context, { make, plan = makePlan, bag = KIT_BAG } = {}) {
  const r = await labRig(context, { make, plan, inv: bag, build: sim => { flat(sim); sealedRoom(sim, ROOM, 'crafting_table') } })
  const { sim, bot, S, G, walks } = r
  const st = G.state, step = G.steps.find(s => s.id === 'tool-kit')
  st.tables = [[ROOM.x, ROOM.y, ROOM.z]]                           // the bot remembers the table it once used in Walter's smithy
  assert.ok(!S.canSee(bot.blockAt(ROOM)) && !S.tableNear(4.5), 'the remembered table is out of sight and out of reach')
  assert.equal(step.need(), true, 'tool-kit is due: no pickaxe, cobblestone, a remembered table')
  // run 1: one plain walk to the remembered table, it fails, the table is banned, a table is crafted and set down, the pickaxe made at it
  const first = (await r.run(() => step.run(), 12000)).value
  assert.equal(first, true, 'the kit run succeeds: ' + r.dump())
  assert.equal(sim.count('stone_pickaxe'), 1, r.dump())
  assert.equal(walksTo(walks, ROOM).length, 1, 'one walk to the sealed table: ' + r.dump())
  assert.equal(walksTo(walks, ROOM)[0].ok, false)
  assert.equal(walksTo(walks, ROOM)[0].escalate, false, 'the walk passed escalate: false')
  assert.deepEqual(sim.dug.filter(isWall), [], 'Walter\'s wall not dug: ' + r.dump())
  assert.ok(S.tableBanned(ROOM), 'the sealed table is banned (the key S.ensureTable uses)')
  assert.equal(r.tagged('out of reach or sight: skipped for 10 min').length, 1, 'tool-kit noted the ban once')
  const pick = sim.crafts.find(c => c.result === 'stone_pickaxe' && c.ok)
  assert.ok(pick && pick.table && pick.table !== key(ROOM), 'the pickaxe crafted at its own table: ' + r.dump())
  assert.deepEqual(sim.placed.map(p => p.name), ['crafting_table'])
  assert.equal(S.knownTable(48) && key(S.knownTable(48).position), pick.table, 'knownTable names only its own table')
  assert.equal(FS.knownTable(S, 48) && key(FS.knownTable(S, 48).position), pick.table, 'FS.knownTable too')
  // run 2: the bot took its table back and used it up elsewhere, walked off; the kit is due again with fresh cobblestone and wood
  await r.run(() => S.reclaim())
  sim.give('crafting_table', -sim.count('crafting_table'))
  assert.equal((await r.run(() => S.goto(new goals.GoalNear(OPEN.x, OPEN.y, OPEN.z, 0.5), { escalate: false }))).value.ok, true, r.dump())
  sim.give('cobblestone', 3); sim.give('oak_log', 1)
  assert.ok(!S.tableNear(4.5) && !S.has('crafting_table'))
  assert.equal(S.knownTable(48), null, 'no table but the banned one around')
  const walksBefore = walks.length
  await r.run(() => step.run(), 12000)                             // (its answer also weighs the iron kit's ladders, not the point here)
  assert.equal(walksTo(walks, ROOM).length, 1, 'no second walk to the banned table: ' + r.dump())
  assert.equal(walks.length, walksBefore, 'no walk at all in the second run')
  assert.equal(sim.count('stone_pickaxe'), 2, 'the second pickaxe made at its own table: ' + r.dump())
  // need(): with nothing but the banned table remembered and no wood for a table (sticks and cobblestone in the bag), tool-kit is not due:
  // counting the banned table, it was due and failed at once every minute
  sim.give('oak_log', -sim.count('oak_log')); sim.give('oak_planks', -sim.count('oak_planks')); sim.give('cobblestone', 3); sim.give('stick', 2)
  await r.run(() => S.reclaim())                                    // its own table (if one still stands) back, and out of the bag
  sim.give('crafting_table', -sim.count('crafting_table'))
  st.tables = [[ROOM.x, ROOM.y, ROOM.z]]
  for (const it of bot.inventory.items()) if (/_pickaxe$/.test(it.name)) it.count = 0
  assert.equal(S.knownTable(48), null)
  assert.equal(step.need(), false, 'not due: the only remembered table is banned and the bag holds no wood for a table')
  const fair = playedFairly(sim, walks, r.steps, { digOk: d => d.name === 'crafting_table' })
  context.diagnostic('TK1 ' + JSON.stringify({ ...fair, walkLog: walks.map(w => [w.to, w.ok, w.escalate, w.ticks]) }))
  return r
}
test('TK1: tool-kit with a remembered table sealed in Walter\'s room: one plain walk, nothing dug, banned 10 min, crafts at its own table; the next run walks nowhere', async context => { await TK1(context) })

// the second way tool-kit picks a table: none remembered, the nearest one within 48 of home (its bed)
const BED = new Vec3(0, 64, 9)
async function TK3(context, { make, plan = makePlan } = {}) {
  const r = await labRig(context, { make, plan, inv: KIT_BAG, build: sim => { flat(sim); sealedRoom(sim, ROOM, 'crafting_table'); sim.set(BED.x, BED.y, BED.z, 'red_bed', { facing: 'north', part: 'head', occupied: false }) } })
  const { sim, S, G, walks } = r
  const st = G.state, step = G.steps.find(s => s.id === 'tool-kit')
  st.home = [BED.x, BED.y, BED.z]; st.tables = []
  const first = (await r.run(() => step.run(), 12000)).value
  assert.equal(first, true, r.dump())
  assert.equal(walksTo(walks, ROOM).length, 1, 'one walk to the table found near home: ' + r.dump())
  assert.deepEqual(sim.dug.filter(isWall), [], r.dump())
  assert.ok(S.tableBanned(ROOM), 'banned')
  await r.run(() => S.reclaim())
  sim.give('crafting_table', -sim.count('crafting_table'))
  assert.equal((await r.run(() => S.goto(new goals.GoalNear(OPEN.x, OPEN.y, OPEN.z, 0.5), { escalate: false }))).value.ok, true, r.dump())
  sim.give('cobblestone', 3); sim.give('oak_log', 1)
  st.tables = []                                                   // (its own table, remembered by run 1, is gone)
  await r.run(() => step.run(), 12000)
  assert.equal(walksTo(walks, ROOM).length, 1, 'no second walk to the banned table near home: ' + r.dump())
  assert.equal(sim.count('stone_pickaxe'), 2, r.dump())
  playedFairly(sim, walks, r.steps, { digOk: d => d.name === 'crafting_table' })
  return r
}
test('TK3: tool-kit with no remembered table, the one near home sealed in Walter\'s room: walked to once, banned, the next run walks nowhere', async context => { await TK3(context) })

test('TK2 control: tool-kit with a remembered table in the open: the walk reaches it, no ban, the pickaxe is crafted at that table', async context => {
  const r = await labRig(context, { plan: makePlan, inv: { ...KIT_BAG, crafting_table: 0 }, build: sim => { flat(sim); sim.set(ROOM.x, ROOM.y, ROOM.z, 'crafting_table', {}) } })
  const { sim, S, G, walks } = r
  const step = G.steps.find(s => s.id === 'tool-kit')
  G.state.tables = [[ROOM.x, ROOM.y, ROOM.z]]
  const ok = (await r.run(() => step.run(), 12000)).value
  assert.equal(ok, true, r.dump())
  assert.equal(walksTo(walks, ROOM).length, 1)
  assert.equal(walksTo(walks, ROOM)[0].ok, true)
  assert.ok(!S.tableBanned(ROOM), 'a table it reached is not banned')
  assert.deepEqual(sim.crafts.filter(c => c.result === 'stone_pickaxe').map(c => [c.ok, c.table]), [[true, key(ROOM)]])
  assert.deepEqual(sim.placed, [], 'nothing set down: the remembered table did')
  playedFairly(sim, walks, r.steps)
})

// ---------------------------------------------------------------- CR: S.craft's walk into reach ----------------------------------------------------------------

// Walter's cellar: a 3x3 hole 5 deep (a 5 block fall: no plain way down), walls of cobblestone; the table stands on a cobblestone pillar in
// it, 3 below the bot's feet. The bot stands in a 3x2 nook in Walter's cobblestone (walls 3 high, open to the sky, no way out) whose one open side looks
// down into the cellar (room on its floor for a table): the table is in view, 3.74 from the floored feet (S.tableNear(4) finds it) and 4.69 from the eye (out of reach), and
// no plain walk leaves the nook. An escalating walk digs its way out (the corridor walls or stairs into the cellar wall).
const CELLAR_TABLE = new Vec3(6, 61, 7)
function cellar(sim) {
  flat(sim)
  sim.fill(2, 58, 2, 8, 66, 9, 'cobblestone')
  sim.fill(5, 59, 6, 7, 66, 8, 'air')                               // the cellar, open to the sky
  sim.fill(6, 59, 7, 6, 60, 7, 'cobblestone')                       // the pillar under the table
  sim.set(CELLAR_TABLE.x, CELLAR_TABLE.y, CELLAR_TABLE.z, 'crafting_table', {})
  sim.fill(3, 64, 4, 5, 66, 5, 'air')                               // the nook: cells (3..5, 64..66, 4..5), open to the sky and toward the cellar at (5, 64..66, 6)
}
async function CR1(context, { make } = {}) {
  const r = await labRig(context, { make, pos: [5.5, 64, 5.5], inv: { oak_planks: 3, stick: 2, crafting_table: 1, stone_pickaxe: 1 }, build: cellar })
  context.diagnostic('CR1 start eye-to-table ' + r.bot.entity.position.offset(0, 1.62, 0).distanceTo(CELLAR_TABLE.offset(0.5, 0.5, 0.5)).toFixed(2))
  const { sim, bot, S, walks } = r
  const t = bot.blockAt(CELLAR_TABLE)
  assert.ok(S.canSee(t) && S.tableNear(4) && !S.inReach(t), 'the cellar table is in view, found within 4, out of reach')
  const made = (await r.run(() => S.craft('wooden_pickaxe', 1), 12000)).value
  assert.equal(made, true, r.dump())
  assert.equal(sim.count('wooden_pickaxe'), 1)
  assert.equal(walksTo(walks, CELLAR_TABLE).length, 1, 'one walk toward the cellar table: ' + r.dump())
  assert.equal(walksTo(walks, CELLAR_TABLE)[0].escalate, false, 'the walk into reach passed escalate: false')
  assert.deepEqual(sim.dug.filter(isWall), [], 'Walter\'s cellar not dug: ' + r.dump())
  assert.ok(S.tableBanned(CELLAR_TABLE), 'the cellar table is banned')
  assert.deepEqual(sim.placed.map(p => p.name), ['crafting_table'], 'the bag\'s table set down')
  assert.deepEqual(sim.crafts.filter(c => c.ok).map(c => [c.result, c.table]), [['wooden_pickaxe', key(new Vec3(...sim.placed[0].at))]], 'crafted at its own table')
  const fair = playedFairly(sim, walks, r.steps)
  context.diagnostic('CR1 ' + JSON.stringify({ ...fair, walkLog: walks.map(w => [w.to, w.ok, w.escalate, w.ticks]) }))
  return r
}
test('CR1: S.craft with a table in view down Walter\'s cellar, out of reach: one plain walk, nothing dug, the table banned, crafted at its own table', async context => { await CR1(context) })

// ---------------------------------------------------------------- FN: S.ensureFurnace ----------------------------------------------------------------

async function FN1(context, { make } = {}) {
  const r = await labRig(context, { make, inv: { furnace: 1, stone_pickaxe: 1 }, build: sim => { flat(sim); sealedRoom(sim, ROOM, 'furnace') } })
  const { sim, bot, S, walks, clock } = r
  const sealed = bot.blockAt(ROOM)
  assert.ok(!S.canSee(sealed), 'the furnace is out of sight in Walter\'s room')
  assert.equal(key(S.furnaceNear(40).position), key(ROOM), 'found within 40')
  // first call: one plain walk, it fails, the furnace is banned, the bag's furnace goes down in view
  const f = (await r.run(() => S.ensureFurnace(), 12000)).value
  assert.ok(f && f.name === 'furnace' && !f.position.equals(ROOM), 'its own furnace: ' + r.dump())
  assert.ok(S.canSee(bot.blockAt(f.position)) && S.inReach(bot.blockAt(f.position)), 'in view and in reach')
  assert.equal(walksTo(walks, ROOM).length, 1, 'one walk to the sealed furnace: ' + r.dump())
  assert.equal(walksTo(walks, ROOM)[0].ok, false)
  assert.equal(walksTo(walks, ROOM)[0].escalate, false, 'the walk passed escalate: false')
  assert.deepEqual(sim.dug.filter(isWall), [], 'Walter\'s wall not dug: ' + r.dump())
  assert.equal(sim.blockName(ROOM.x - 2, ROOM.y, ROOM.z), 'cobblestone')
  assert.ok(S.furnaceBanned(ROOM), 'the sealed furnace is banned')
  assert.equal(S.FURNACE_BAN_MS, TEN_MIN)
  assert.equal(r.tagged('FURNACE_BAN').length, 1)
  assert.equal(key(S.furnaceNear(40).position), key(f.position), 'furnaceNear names only its own furnace')
  // take its own furnace back; the second call makes no walk to the banned furnace and sets its own down again
  await r.run(() => S.reclaim())
  assert.equal(sim.count('furnace'), 1, 'its furnace is back in the bag: ' + r.dump())
  assert.equal(S.furnaceNear(40), null, 'the banned furnace is not offered')
  const walksBefore = walks.length
  const g = (await r.run(() => S.ensureFurnace(), 12000)).value
  assert.ok(g && g.name === 'furnace' && !g.position.equals(ROOM), r.dump())
  assert.equal(walks.length, walksBefore, 'the second call makes no walk at all: ' + r.dump())
  assert.deepEqual(sim.placed.map(p => p.name), ['furnace', 'furnace'])
  // 9 minutes on the ban holds; after 10, with Walter's room opened up, the old furnace is found and walked to cleanly
  await r.run(() => S.reclaim())
  clock.skew += 9 * 60000
  assert.ok(S.furnaceBanned(ROOM), 'banned still after 9 minutes')
  clock.skew += 60000 + 1000
  openRoom(sim, bot, ROOM)
  assert.ok(!S.furnaceBanned(ROOM), 'the ban ended after 10 minutes')
  const walksOpen = walks.length
  const h = (await r.run(() => S.ensureFurnace(), 12000)).value
  assert.ok(h && h.position.equals(ROOM), 'the old furnace, in view now: ' + r.dump())
  assert.ok(S.canSee(h) && S.inReach(h))
  assert.ok(walks.slice(walksOpen).every(w => w.ok), 'any walk to it now is clean: ' + r.dump())
  assert.ok(!S.furnaceBanned(ROOM), 'not banned again')
  assert.deepEqual(sim.dug.filter(isWall), [], 'the room came down by Walter\'s hand, not the bot\'s')
  const fair = playedFairly(sim, walks, r.steps, { digOk: d => d.name === 'furnace' })
  context.diagnostic('FN1 ' + JSON.stringify({ ...fair, walkLog: walks.map(w => [w.to, w.ok, w.escalate, w.ticks]) }))
  return r
}
test('FN1: S.ensureFurnace with a furnace sealed in Walter\'s room: one plain walk, nothing dug, banned 10 min, its own furnace set down; the next call walks nowhere', async context => { await FN1(context) })

// ---------------------------------------------------------------- C: controls (the lab catches escalation) ----------------------------------------------------------------

test('C1 control: the furnace walk escalating digs Walter\'s wall', async context => {
  const r = await labRig(context, { inv: { furnace: 1, stone_pickaxe: 1 }, build: sim => { flat(sim); sealedRoom(sim, ROOM, 'furnace') } })
  const { sim, S, walks } = r
  await r.runOn(() => S.goto(S.lookAtGoal(ROOM, 3.5), { ms: 30000 }), 20000)
  assert.ok(walks.some(w => w.escalate === true), r.dump())
  assert.ok(sim.dug.some(isWall), 'the escalated walk dug the cobblestone: ' + r.dump())
  assert.throws(() => playedFairly(sim, walks, r.steps), 'the fairness check refuses it')
})

test('C2 control: the walk into reach of the cellar table, escalating, digs Walter\'s cobblestone', async context => {
  const r = await labRig(context, { pos: [5.5, 64, 5.5], inv: { stone_pickaxe: 1 }, build: cellar })
  const { sim, S, walks } = r
  await r.runOn(() => S.goto(S.lookAtGoal(CELLAR_TABLE, 3.5), { ms: 20000 }), 20000)
  assert.ok(walks.some(w => w.escalate === true), r.dump())
  assert.ok(sim.dug.some(isWall), 'the escalated walk dug the cobblestone: ' + r.dump())
  assert.throws(() => playedFairly(sim, walks, r.steps), 'the fairness check refuses it')
  context.diagnostic('C2 ' + JSON.stringify({ dug: sim.dug.map(d => [d.name, d.at]) }))
})

// ---------------------------------------------------------------- FN2: FS.furnaceNear on a stock prismarine world (the fast path) ----------------------------------------------------------------

const VERSION = '1.21.6'
function stockBot() {
  const registry = require('prismarine-registry')(VERSION)
  const Chunk = require('prismarine-chunk')(registry)
  const World = require('prismarine-world')(registry)
  const mineflayerBlocks = require('mineflayer/lib/plugins/blocks')
  const bot = new EventEmitter()
  Object.assign(bot, { version: VERSION, registry, game: { minY: -64, height: 384 }, _client: new EventEmitter(), username: 'TestBot', health: 20, food: 20, isSleeping: false })
  bot.entity = { position: new Vec3(0.5, 64, 2.5), onGround: true, yaw: 0, pitch: 0, eyeHeight: 1.62, height: 1.8, velocity: new Vec3(0, 0, 0) }
  bot.entities = { 1: bot.entity }
  bot.time = { day: 5, timeOfDay: 4000 }
  bot.inventory = { slots: new Array(46).fill(null), emptySlotCount: () => 20, items: () => [], count: () => 0 }
  bot.getEquipmentDestSlot = (s) => ({ head: 5, torso: 6, legs: 7, feet: 8, 'off-hand': 45 }[s])
  bot.pathfinder = { setMovements () {}, setGoal () {} }
  Object.assign(bot, { clickWindow: async () => {}, equip: async () => {}, unequip: async () => {}, controlState: {}, setControlState () {}, clearControlStates () {}, lookAt: async () => {} })
  const world = new World(null, null, 0).sync
  bot.world = world
  mineflayerBlocks(bot, { version: VERSION })
  bot.world = world
  const stone = registry.blocksByName.stone.defaultState, tmp = new Vec3(0, 0, 0)
  for (let cx = -1; cx <= 1; cx++) for (let cz = -1; cz <= 1; cz++) {
    const col = new Chunk({ minY: -64, worldHeight: 384 })
    for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) for (let y = 56; y <= 63; y++) { tmp.x = x; tmp.y = y; tmp.z = z; col.setBlockStateId(tmp, stone) }
    world.setColumn(cx, cz, col, false)
  }
  const set = (x, y, z, name) => world.getColumn(x >> 4, z >> 4).setBlockStateId(new Vec3(x & 15, y, z & 15), registry.blocksByName[name].defaultState)
  return { bot, set }
}
function FN2(context, { fs: FSm = FS, make = makeSkills } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'furnace-ban-fs-'))
  const registryEnv = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  context.after(() => { if (registryEnv === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = registryEnv; fs.rmSync(dir, { recursive: true, force: true }) })
  const began = Date.now(), clock = { t: 0 }
  context.mock.method(Date, 'now', () => began + clock.t)
  const { bot, set } = stockBot()
  const near = new Vec3(3, 64, 2), far = new Vec3(9, 64, 2)
  set(near.x, near.y, near.z, 'furnace'); set(far.x, far.y, far.z, 'furnace')
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) }, say () {}, log () {} }
  const S = make({ bot, api, log () {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  FSm.registerSkills(S)
  assert.equal(FSm.canFastScan(bot), true, 'a stock world: FS.furnaceNear takes its own fast path, not S.furnaceNear')
  const at = (b) => (b ? key(b.position) : null)
  const viaSkill = (r) => S.furnaceNear(r)                          // the skill itself, for the comparison
  assert.equal(at(FSm.furnaceNear(S, 48)), key(near), 'no ban: the nearest furnace')
  assert.equal(at(FSm.furnaceNear(S, 48)), at(viaSkill(48)))
  S.ban('f' + key(near), TEN_MIN)
  assert.ok(S.furnaceBanned(near) && !S.furnaceBanned(far))
  assert.equal(at(FSm.furnaceNear(S, 48)), key(far), 'the banned nearest furnace skipped on the fast path: the unbanned second one')
  assert.equal(at(FSm.furnaceNear(S, 48)), at(viaSkill(48)), 'the same answer as S.furnaceNear')
  assert.equal(FSm.furnaceNear(S, 5), null, 'within 5 only the banned furnace: none (goals.js cook does not count a furnace it cannot reach)')
  S.ban('f' + key(far), TEN_MIN)
  assert.equal(FSm.furnaceNear(S, 48), null, 'every furnace banned: none')
  assert.equal(at(FSm.furnaceNear(S, 48)), at(viaSkill(48)))
  clock.t += 9 * 60000
  assert.equal(FSm.furnaceNear(S, 48), null, 'banned still after 9 minutes')
  clock.t += 60000 + 1000
  assert.equal(at(FSm.furnaceNear(S, 48)), key(near), 'the bans ended: the nearest furnace again')
  assert.equal(at(FSm.furnaceNear(S, 48)), at(viaSkill(48)))
}
test('FN2: FS.furnaceNear (the fast path goals.js and plan.js ask) skips a banned furnace, finds the second, agrees with S.furnaceNear, restores after 10 min', context => { FN2(context) })

// ---------------------------------------------------------------- M: every fix taken back, a scene fails ----------------------------------------------------------------

const SK = '../brain/autopilot/skills', FSP = '../brain/autopilot/fastscan', PL = '../brain/autopilot/plan'
const skillsWith = (pairs) => ({ make: mutant(SK, pairs) })
const planWith = (pairs) => ({ plan: mutant(PL, pairs) })
const KILLS = [
  // 1. tool-kit (plan.js)
  ['M1_TK_NO_BAN', () => planWith([["{ S.ban('t' + S.key(target), S.TABLE_BAN_MS); note(", '{ note(']]), TK1, 'the failed walk bans nothing: S.craft\'s S.ensureTable walks to the sealed table a second time in the same run'],
  ['M2_TK_NO_SKIP', () => planWith([['return !tableBanned(q) && (!b ||', 'return (!b ||']]), TK1, 'the run walks to the banned remembered table again'],
  // (with a pickaxe in the bag, as the live bot carried one: with none, and plan.js loaded, the lab's escalation planner searches on until the
  // heap runs out before its first hand dig, a cost of the lab's clock, not a finding about the bot)
  ['M3_TK_ESCALATE', () => ({ ...planWith([["{ dig: false, escalate: false, ms: 150000 }", '{ dig: false, ms: 150000 }']]), bag: { ...KIT_BAG, stone_pickaxe: 1 } }), TK1, 'the walk escalates and digs Walter\'s wall'],
  ['M11_TK_HOME_IGNORES_BAN', () => planWith([['target = first && tableBanned(first) ? findBlocks({ matching, maxDistance: 48, point: home(), count: 32 }).find(p => !tableBanned(p)) : first', 'target = first']]), TK3, 'the table near home is picked again although banned: the second run walks to it'],
  ['M4_TK_NEED_COUNTS_BANNED', () => planWith([['(kitUnits >= kitSticks && (rememberedTable() ||', '(kitUnits >= kitSticks && ((st.tables || []).length > 0 ||']]), TK1, 'need() stays due on a banned remembered table alone (no wood for a table, no table near)'],
  // 2. S.craft (skills.js)
  ['M5_CRAFT_ESCALATE', () => skillsWith([['{ dig: false, ms: 20000, escalate: false })\n          if (!reachOk(table)', '{ ms: 20000 })\n          if (!reachOk(table)']]), CR1, 'the walk into reach escalates: it bridges into Walter\'s cellar with the planks the craft needed (placements without sight) and the craft fails'],
  ['M6_CRAFT_NO_FALLBACK', () => skillsWith([['          if (!reachOk(table) || !S.canSee(table)) {\n            S.ban(', '          if (false) {\n            S.ban(']]), CR1, 'still out of reach after the walk, S.craft crafts at the far table: the server never opens it (refused), nothing made'],
  // 3. S.ensureFurnace / S.furnaceNear (skills.js) and FS.furnaceNear (fastscan.js)
  ['M7_FURNACE_ESCALATE', () => skillsWith([['{ ms: 30000, dig: false, escalate: false }', '{ ms: 30000 }']]), FN1, 'the furnace walk escalates and digs Walter\'s wall'],
  ['M8_FURNACE_NO_BAN', () => skillsWith([["      S.ban('f' + key(f.position), S.FURNACE_BAN_MS)\n", '']]), FN1, 'the failed walk bans nothing (the next call would walk to the sealed furnace again)'],
  ['M9_FURNACENEAR_IGNORES_BAN', () => skillsWith([['    if (!first || !S.furnaceBanned(first.position)) return first || null\n    for (const p of bot.findBlocks({ matching: ids, maxDistance: r, count: 32 })) if (!S.furnaceBanned(p)) return bot.blockAt(p) || null\n    return null', '    return first || null']]), FN1, 'S.furnaceNear offers the banned furnace (the next call would walk to it again)'],
  ['M10_FS_FURNACE_IGNORES_BAN', () => ({ fs: mutant(FSP, [['    const banned = typeof S.furnaceBanned === \'function\' ? S.furnaceBanned : null\n', '    const banned = null\n']]) }), FN2, 'FS.furnaceNear offers the banned furnace on the fast path'],
]
for (const [k, libs, scene, what] of KILLS) {
  test(`mutation ${k} taken back: ${what}`, async context => {
    let caught = null
    await assert.rejects(async () => scene(context, libs()), e => { caught = e; return true })
    context.diagnostic(`${k} killed by ${scene.name}: ${String(caught && caught.message).split('\n')[0].slice(0, 200)}`)
  })
}
