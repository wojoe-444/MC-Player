'use strict'
// brain/autopilot/skills.js placing (S.placeNear, S.placeInNiche, S.placeAgainst, S.placeWork, S.reclaim, S.ensureTable, S.ensureFurnace) and
// crafting (S.craft with o.nearbyOnce, the re-resolution before a batch, the missing-ingredient retry) on REAL mineflayer-pathfinder +
// prismarine-physics (tools/ladderlab/world over test/nav.helpers): offline, virtual time, no server. The skills are built by makeSkills
// over the real Navigator at its PRODUCTION default `escalate: true`.
//   P1  the bot stands at x = 5.85: its own box reaches into the cell x = 6. A furnace and a crafting table are set down elsewhere, first time
//   P2  the floor around the bot is a furnace, a crafting table, a barrel, a smoker, a blast furnace, a dropper and a chest, a villager and a cow
//       stand in two cells
//   P3  the nearest floor cells lie behind a 2-high pillar: no click through it
//   P4  a 1-wide tunnel: the furnace goes into a niche dug into the side wall, the corridor stays open, S.reclaim takes it back;
//       a chest under the first wall: that niche is never dug; a dead end lined with planks: nothing is placed, the bot is not walled in
//   P5  S.reclaim without a pickaxe keeps the furnace on its list; with one, the furnace comes back
//   E1  a crafting table in reach but sealed in obsidian: S.craft does not craft through the wall, it sets its own table down
//   E2  a furnace in reach but sealed in obsidian: S.ensureFurnace returns the bot's own visible furnace
//   C1  nearbyOnce planks from stripped_spruce_log, oak_wood, stripped_oak_wood, stripped_bamboo_block, warped_hyphae; refused without the
//       named material in the bag or with the table out of sight
//   C2  the first craft answers "missing ingredient" (the server's view of the bag lags): the retry goes on with stripped_spruce_wood and
//       oak_wood; a bag with one plain spruce_log and five stripped_spruce_wood makes exactly 8 planks from the stripped wood
// Model rules (anything refused is recorded in sim.refused and answered as mineflayer answers it):
//   - place (vanilla 1.21 BlockItem.place / ServerGamePacketListenerImpl.handleUseItemOn): a click on a block with a use (chest, furnace,
//     crafting table, barrel, smoker, bed, door ...) while not sneaking USES it (its window opens, recorded in sim.guiOpens) and places
//     nothing; the cell must be air; the block's collision cube must not overlap the box of the player (0.6 x 1.8) or of any entity that
//     blocks building (villager 0.6 x 1.95, cow 0.9 x 1.4); the clicked face centre within 4.5 of the eye and the first collision shape on
//     the ray from the eye to it the clicked block (a vanilla server does not check sight: that refusal is Walter's fair-play rule 1).
//     A refusal answers "Server refused to place <item> at <cell>: the block is still air", mineflayer's place_block.js message.
//   - dig: eye within 4.5 of the block centre and a clear ray to it; vanilla dig time (prismarine-block digTime) for the tool in hand; the
//     drop goes into the bag (stone -> cobblestone and furnace only with a pickaxe; crafting table always).
//   - craft (mineflayer plugins/craft.js): recipesFor / recipesAll over prismarine-recipe as mineflayer has them (the data lists plain logs
//     only); a 3x3 recipe needs a table; a craft at a table opens it, refused beyond 4.5 or without sight of it; each craft takes 2 ticks
//     and fails with "missing ingredient" when the bag lacks one, or while sim.craftLag > 0 (the server's view of the bag lagging).
// NOT modelled (unproven on a live server): item entities (drops go straight into the bag, so S.pickup finds nothing), placement packet
// latency and the server's block-update order, mob movement (the villager and the cow stand still), light, hunger, tool wear.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { rig, Vec3, mcData, goals, Block } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSkills = require('../brain/autopilot/skills')
const makeSafehand = require('../brain/safehand')
const { Recipe } = require('prismarine-recipe')('1.21.6')

const REACH = 4.5
const UP = new Vec3(0, 1, 0)
const key = (p) => `${p.x},${p.y},${p.z}`
const eyeOf = (bot) => bot.entity.position.offset(0, 1.62, 0)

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
    steps.push({ tick: sim.ticks, distance: Math.hypot(here.x - last.x, here.z - last.z), recentred: idle && (snapped(here.x, last.x) || snapped(here.z, last.z)) })
    last = here.clone()
  })
  return steps
}
// the anti-teleport check of the other labs: nothing refused, every walk plain unless allowed, every physics tick under 0.35 blocks,
// at most one pathfinder recentring (< 0.85) per walk
function movedFairly(sim, walks, steps, { escalateOk = false } = {}) {
  assert.deepEqual(sim.refused, [], 'nothing the lab refused (reach, sight, a box in the way, a block with a use)')
  assert.deepEqual(sim.guiOpens, [], 'no window opened by a click meant to place')
  if (!escalateOk) for (const walk of walks) assert.deepEqual([walk.escalate, !!walk.startAtDig], [false, false], JSON.stringify(walk))
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  const biggest = Math.max(0, ...physics.map(step => step.distance))
  assert.ok(biggest < 0.35, JSON.stringify(physics.filter(step => step.distance >= 0.35)))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  assert.ok(snaps.length <= walks.length, JSON.stringify({ snaps, walks: walks.length }))
  return { physicsTicks: steps.length, maxPhysicsStep: +biggest.toFixed(3), snaps: snaps.length, walks: walks.length }
}
function recordWalks(sim, nav, walks = []) {
  const goto = nav.goto.bind(nav)
  nav.goto = async (goal, opts = {}) => {
    const startTick = sim.ticks, res = await goto(goal, opts)
    walks.push({ label: opts.label, ok: res.ok, err: res.err, escalate: opts.escalate, startAtDig: opts.startAtDig, ticks: sim.ticks - startTick, at: nav.bot.entity.position.floored().toArray() })
    return res
  }
  return walks
}
async function drive(sim, fn, maxTicks, dump = () => '') {
  let done = false, value, error
  const startTick = sim.ticks
  Promise.resolve().then(fn).then(result => { value = result }, err => { error = err }).finally(() => { done = true })
  await sim.run(() => done, maxTicks)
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

// the first collision shape on the ray from the eye to `point` (pushed `past` beyond it) belongs to `cell`
function rayMeets(bot, point, cell, past = 0.15) {
  const from = eyeOf(bot), d = point.minus(from), len = d.norm()
  if (len < 1e-6) return true
  const hit = bot.world.raycast(from, d.scaled(1 / len), len + past)
  return !!hit && key(hit.position) === key(cell)
}
const centre = (b) => b.position.offset(0.5, 0.5, 0.5)
// in view: a clear ray from the eye to the centre or to a point just inside one of its six faces (as brain/los.js and the mining lab ask)
const FACE_POINTS = [[0, 0, 0], [0.45, 0, 0], [-0.45, 0, 0], [0, 0.45, 0], [0, -0.45, 0], [0, 0, 0.45], [0, 0, -0.45]]
const seenBlock = (bot, b) => FACE_POINTS.some(([dx, dy, dz]) => rayMeets(bot, centre(b).offset(dx, dy, dz), b.position, 0.01))

// blocks whose right-click is a use (vanilla useWithoutItem returns SUCCESS): the engine's own list, independent of the production one
const HAS_USE = /^(chest|trapped_chest|barrel|furnace|blast_furnace|smoker|crafting_table|hopper|dispenser|dropper|anvil|enchanting_table|brewing_stand|lectern|loom|cartography_table|grindstone|stonecutter|smithing_table|.*_bed|.*_shulker_box|oak_door|spruce_door|birch_door|.*_trapdoor|.*_fence_gate|lever|.*_button)$/
const BUILDS_THROUGH = /^(item|experience_orb|arrow)$/
const DROPS = { stone: ['cobblestone', true], cobblestone: ['cobblestone', true], furnace: ['furnace', true], crafting_table: ['crafting_table', false], dirt: ['dirt', false], grass_block: ['dirt', false] }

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
    await new Promise(resolve => bot.once('physicsTick', resolve))          // the packet goes out, the server answers next tick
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
    sim.dug.push({ tick: sim.ticks, name, at, held: hand ? hand.name : null, ticks })
    const drop = DROPS[name]
    if (drop && (!drop[1] || (hand && b.harvestTools && b.harvestTools[hand.type]))) sim.give(drop[0], 1)
    bot.emit('blockUpdate', b, bot.blockAt(b.position))
  }
}

function installCrafting(sim, bot) {
  sim.crafts = []
  sim.craftLag = 0
  const have = (id) => bot.inventory.count(id, null)
  const met = (r, min, table) => (!r.requiresTable || !!table) && r.delta.every(d => have(d.id) + d.count * Math.ceil(min / r.result.count) >= 0)
  bot.recipesAll = (id, meta, table) => Recipe.find(id, meta).filter(r => !r.requiresTable || table)
  bot.recipesFor = (id, meta, min, table) => Recipe.find(id, meta).filter(r => met(r, min ?? 1, table))
  const nameOf = (id) => mcData.items[id].name
  bot.craft = async (recipe, count = 1, table) => {
    const result = nameOf(recipe.result.id), ingredient = recipe.delta.filter(d => d.count < 0).map(d => nameOf(d.id)).join('+')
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
      if (sim.craftLag > 0) { sim.craftLag--; sim.crafts.push({ tick: sim.ticks, result, ingredient, ok: false, why: 'lag' }); throw new Error('Error: missing ingredient') }
      if (recipe.delta.some(d => d.count < 0 && have(d.id) < -d.count)) { sim.crafts.push({ tick: sim.ticks, result, ingredient, ok: false, why: 'bag' }); throw new Error('Error: missing ingredient') }
      for (const d of recipe.delta) {
        if (d.count > 0) sim.give(nameOf(d.id), d.count)
        else bot.inventory.items().find(it => it.type === d.id).count += d.count
      }
      sim.crafts.push({ tick: sim.ticks, result, ingredient, ok: true, table: !!table })
    }
  }
}

// ---------------------------------------------------------------- the rig ----------------------------------------------------------------

async function skillsRig(context, { pos = [5.5, 64, 5.5], inv = {}, build = () => {}, bounds = { x0: -4, x1: 16, y0: 58, y1: 72, z0: -6, z1: 16 } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-place-'))
  const lab = await rig({ make: makeLab, pos, bounds, inv }, sim => build(sim), { config: { escalate: true } })
  context.after(() => { lab.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const { sim, bot, nav } = lab
  assert.equal(nav.cfg.escalate, true, 'the production default: a go-to the plain planner cannot solve escalates unless told not to')
  virtualTime(context, sim, bot)
  worldBasics(sim, bot)
  installHands(sim, bot)
  installCrafting(sim, bot)
  const walks = recordWalks(sim, nav)
  const logs = []
  const navHandle = { nav, reach: nav.reach, goto: (goal, opts) => nav.goto(goal, opts) }
  const api = { nav: navHandle, say: () => {}, statePath: file => path.join(dir, file), log: (tag, msg) => logs.push({ tick: sim.ticks, tag, msg }), safehand: makeSafehand({ bot }) }
  const S = makeSkills({ bot, api, log: api.log })
  bot._lastResyncAt = Infinity
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
  const steps = stepLog(sim, bot)
  const tagged = (tag) => logs.filter(l => l.tag === tag)
  const dump = () => JSON.stringify({ pos: bot.entity.position, refused: sim.refused, gui: sim.guiOpens, placed: sim.placed, dug: sim.dug, crafts: sim.crafts.slice(-6), walks: walks.slice(-4), inv: sim.inv(), logs: logs.slice(-8) })
  const run = (fn, maxTicks = 1200) => drive(sim, fn, maxTicks, dump)
  // a walk that never escalates, as brain/shulkers/io.js passes it to S.craft
  const plainWalk = (goal, options = {}) => S.goto(goal, { ...options, dig: false, escalate: false })
  return { sim, bot, nav, S, walks, logs, steps, tagged, dump, run, plainWalk }
}

const flat = (sim) => { sim.fill(-4, 58, -6, 16, 63, 16, 'stone'); sim.fill(-4, 63, -6, 16, 63, 16, 'grass_block') }
const noFails = (r) => {
  assert.deepEqual(r.tagged('PLACE_FAIL'), [], 'no PLACE_FAIL: ' + r.dump())
  assert.deepEqual(r.tagged('CRAFT_FAIL'), [], 'no CRAFT_FAIL: ' + r.dump())
}
const stood = (r, start) => assert.ok(r.bot.entity.position.distanceTo(new Vec3(...start)) < 1e-9, 'the bot did not move: ' + r.bot.entity.position)

// ---------------------------------------------------------------- P: placing ----------------------------------------------------------------

test('P1: standing at x = 5.85 the bot\'s own box covers the cell x = 6: the furnace and the table go elsewhere, first time', async context => {
  const start = [5.85, 64, 5.5]
  const r = await skillsRig(context, { pos: start, inv: { furnace: 1, crafting_table: 1 }, build: sim => {
    flat(sim)
    for (const c of [[4, 64, 5], [5, 64, 4], [5, 64, 6]]) sim.set(...c, 'short_grass')      // the other three nearest cells are not free
  } })
  const { sim, bot, S } = r
  assert.ok(S.bodyIn(new Vec3(6, 64, 5)) === bot.entity, 'the bot\'s box reaches into x = 6')
  const furnace = (await r.run(() => S.placeNear('furnace'))).value
  assert.ok(furnace && furnace.name === 'furnace', r.dump())
  assert.deepEqual(furnace.position.toArray(), [3, 64, 5], 'the first free cell the bot is not standing in')
  const table = (await r.run(() => S.placeWork('crafting_table'))).value
  assert.ok(table && table.name === 'crafting_table', r.dump())
  assert.deepEqual(sim.placed.map(p => [p.name, p.at]), [['furnace', [3, 64, 5]], ['crafting_table', table.position.toArray()]])
  for (const p of sim.placed) assert.ok(!S.bodyIn(new Vec3(...p.at)), 'nothing placed into the bot\'s box')
  assert.deepEqual(S.placed.map(p => p.name), ['crafting_table'])
  assert.equal(sim.blockName(6, 64, 5), 'air')
  noFails(r)
  stood(r, start)
  const fair = movedFairly(sim, r.walks, r.steps)
  context.diagnostic('P1 ' + JSON.stringify({ placed: sim.placed.map(p => p.at), ...fair }))
})

test('P2: a furnace, a table, a barrel, a smoker, a blast furnace, a dropper and a chest underfoot, a villager and a cow in two cells: skipped, no window opened, placed on plain floor', async context => {
  const start = [5.5, 64, 5.5]
  const r = await skillsRig(context, { pos: start, inv: { furnace: 2 }, build: sim => {
    flat(sim)
    // the floor under the six nearest cells (in the order S.placeNear tries them) are blocks with a use
    // (full cubes for the six nearest: each one a click S.placeNear could spend; the chest's lid is lower than its face centre)
    const uses = { '4,5': 'furnace', '5,4': 'crafting_table', '5,6': 'barrel', '6,5': 'smoker', '3,5': 'blast_furnace', '4,4': 'dropper', '5,7': 'chest' }
    for (const [xz, name] of Object.entries(uses)) { const [x, z] = xz.split(',').map(Number); sim.set(x, 63, z, name, name === 'chest' ? { facing: 'north', type: 'single', waterlogged: false } : {}) }
  } })
  const { sim, bot, S } = r
  bot.entities[50] = { id: 50, name: 'villager', type: 'passive', position: new Vec3(4.5, 64, 6.5), width: 0.6, height: 1.95, isValid: true }
  bot.entities[51] = { id: 51, name: 'cow', type: 'animal', position: new Vec3(5.5, 64, 3.5), width: 0.9, height: 1.4, isValid: true }
  const placed = (await r.run(() => S.placeNear('furnace'))).value
  assert.ok(placed && placed.name === 'furnace', r.dump())
  assert.deepEqual(placed.position.toArray(), [6, 64, 4], 'the first cell on plain floor with nobody in it')
  // S.placeAgainst itself never clicks a block with a use: the click would open its window and place nothing
  const chest = bot.blockAt(new Vec3(5, 63, 7))
  assert.equal(chest.name, 'chest')
  assert.equal((await r.run(() => S.placeAgainst(chest, UP, 'furnace'))).value, false)
  assert.deepEqual(sim.placed.map(p => p.at), [[6, 64, 4]])
  assert.equal(sim.count('furnace'), 1)
  assert.deepEqual([sim.blockName(4, 64, 6), sim.blockName(5, 64, 3)], ['air', 'air'], 'nothing placed on the villager or the cow')
  noFails(r)
  stood(r, start)
  const fair = movedFairly(sim, r.walks, r.steps)
  context.diagnostic('P2 ' + JSON.stringify({ placed: placed.position, skipped: r.tagged('PLACE_SKIP').length, ...fair }))
})

test('P3: the nearest free floor lies behind a 2-high pillar: no click through it, the furnace goes on a floor in view', async context => {
  const start = [5.5, 64, 5.5]
  const r = await skillsRig(context, { pos: start, inv: { furnace: 1 }, build: sim => {
    flat(sim)
    sim.fill(4, 64, 5, 4, 65, 5, 'cobblestone')                               // the pillar west of the bot
    for (const c of [[5, 64, 4], [5, 64, 6], [6, 64, 5]]) sim.set(...c, 'short_grass')
  } })
  const { sim, bot, S } = r
  assert.equal(S.canClickFace(bot.blockAt(new Vec3(3, 63, 5)), UP), false, 'the floor behind the pillar is out of sight')
  const placed = (await r.run(() => S.placeWork('furnace'))).value
  assert.ok(placed && placed.name === 'furnace', r.dump())
  assert.notDeepEqual(placed.position.toArray(), [3, 64, 5])
  assert.deepEqual(sim.placed.map(p => p.ref), [placed.position.offset(0, -1, 0).toArray()], "clicked on the floor in view (the lab checks the ray at the click)")
  assert.equal(sim.blockName(3, 64, 5), 'air')
  noFails(r)
  stood(r, start)
  const fair = movedFairly(sim, r.walks, r.steps)
  context.diagnostic('P3 ' + JSON.stringify({ placed: placed.position, ...fair }))
})

// a 1-wide tunnel along x at z = 0 (floor 63, air 64..65, x 0..10) in solid stone
const tunnel = (sim, x1 = 10) => { sim.fill(-4, 58, -6, 16, 72, 6, 'stone'); for (let x = 0; x <= x1; x++) { sim.clear(x, 64, 0); sim.clear(x, 65, 0) } }
const corridorOpen = (sim, x1 = 10) => { for (let x = 0; x <= x1; x++) for (const y of [64, 65]) assert.equal(sim.blockName(x, y, 0), 'air', `corridor cell ${x},${y},0 stays open`) }

test('P4: a 1-wide tunnel: the furnace goes into a niche in the side wall, the corridor stays open, S.reclaim takes it back', async context => {
  const start = [5.5, 64, 0.5]
  const r = await skillsRig(context, { pos: start, inv: { furnace: 1, stone_pickaxe: 1 }, build: tunnel, bounds: { x0: -4, x1: 16, y0: 58, y1: 72, z0: -6, z1: 6 } })
  const { sim, S } = r
  assert.equal(S.skyVisible(), false)
  const placed = (await r.run(() => S.placeWork('furnace'))).value
  assert.ok(placed && placed.name === 'furnace', r.dump())
  assert.deepEqual(placed.position.toArray(), [5, 64, 1], 'in the side wall')
  assert.deepEqual(sim.dug.map(d => [d.name, d.at]), [['stone', [5, 64, 1]]], 'one niche dug, nothing else')
  corridorOpen(sim)
  await r.run(() => S.reclaim())
  assert.equal(sim.blockName(5, 64, 1), 'air')
  assert.equal(sim.count('furnace'), 1, 'the furnace is back in the bag')
  assert.deepEqual(S.placed, [])
  corridorOpen(sim)
  noFails(r)
  const fair = movedFairly(sim, r.walks, r.steps)
  context.diagnostic('P4 ' + JSON.stringify({ dug: sim.dug.map(d => d.at), ...fair }))
})

test('P4: a chest buried under the first side wall: that niche is never dug, the furnace goes into the other wall', async context => {
  const start = [5.5, 64, 0.5]
  const r = await skillsRig(context, { pos: start, inv: { furnace: 1, stone_pickaxe: 1 }, bounds: { x0: -4, x1: 16, y0: 58, y1: 72, z0: -6, z1: 6 }, build: sim => {
    tunnel(sim)
    sim.set(5, 63, 1, 'chest', { facing: 'north', type: 'single', waterlogged: false })
  } })
  const { sim, S } = r
  const placed = (await r.run(() => S.placeWork('furnace'))).value
  assert.ok(placed && placed.name === 'furnace', r.dump())
  assert.deepEqual(placed.position.toArray(), [5, 64, -1])
  assert.deepEqual(sim.dug.map(d => d.at), [[5, 64, -1]], 'only the niche that took the furnace was dug')
  assert.equal(sim.blockName(5, 64, 1), 'stone')
  corridorOpen(sim)
  noFails(r)
  movedFairly(sim, r.walks, r.steps)
})

test('P4: a dead end lined with planks (no niche can be dug): nothing is placed and the bot is not walled in', async context => {
  const start = [5.5, 64, 0.5]
  const r = await skillsRig(context, { pos: start, inv: { furnace: 1, stone_pickaxe: 1 }, bounds: { x0: -4, x1: 16, y0: 58, y1: 72, z0: -6, z1: 6 }, build: sim => {
    tunnel(sim, 5)
    for (let x = 0; x <= 6; x++) for (const y of [64, 65]) { sim.set(x, y, 1, 'oak_planks'); sim.set(x, y, -1, 'oak_planks') }
    sim.fill(6, 64, 0, 6, 65, 0, 'oak_planks')
  } })
  const { sim, S } = r
  const placed = (await r.run(() => S.placeWork('furnace'))).value
  assert.equal(placed, null, r.dump())
  assert.deepEqual([sim.placed, sim.dug], [[], []])
  corridorOpen(sim, 5)
  assert.equal(sim.count('furnace'), 1)
  noFails(r)
  movedFairly(sim, r.walks, r.steps)
})

test('P5: S.reclaim without a pickaxe keeps the furnace on its list; with one the furnace comes back', async context => {
  const start = [5.5, 64, 5.5]
  const r = await skillsRig(context, { pos: start, inv: { furnace: 1 }, build: flat })
  const { sim, S } = r
  const placed = (await r.run(() => S.placeWork('furnace'))).value
  assert.ok(placed, r.dump())
  await r.run(() => S.reclaim())
  assert.equal(sim.blockName(...placed.position.toArray()), 'furnace', 'a furnace is not dug by hand (it would drop nothing)')
  assert.deepEqual(S.placed.map(p => p.name), ['furnace'], 'still remembered')
  sim.give('stone_pickaxe', 1)
  await r.run(() => S.reclaim())
  assert.equal(sim.blockName(...placed.position.toArray()), 'air')
  assert.equal(sim.count('furnace'), 1)
  assert.deepEqual(S.placed, [])
  noFails(r)
  movedFairly(sim, r.walks, r.steps)
})

// ---------------------------------------------------------------- E: a station in reach behind a wall ----------------------------------------------------------------

// a closed obsidian room (inside x 4..6, z 4..6, y 64..65) with a station sealed in obsidian just east of its wall
function sealedRoom(station) {
  return sim => {
    sim.fill(-4, 58, -6, 16, 72, 16, 'obsidian')
    for (let x = 4; x <= 6; x++) for (let z = 4; z <= 6; z++) for (const y of [64, 65]) sim.clear(x, y, z)
    sim.set(8, 64, 5, station, {})
  }
}

// start 5.5: the table is 3.2 blocks from the eye (the walk that fails comes first); start 6.5: 2.3 blocks, closer than the 3 blocks the old
// check let through without sight
for (const startX of [5.5, 6.5]) {
  test(`E1: a crafting table in reach but sealed in obsidian (bot at x = ${startX}): S.craft never crafts through the wall, it sets its own table down`, async context => {
    const start = [startX, 64, 5.5]
    const r = await skillsRig(context, { pos: start, inv: { oak_planks: 3, stick: 2, crafting_table: 1 }, build: sealedRoom('crafting_table') })
    const { sim, bot, S } = r
    const walled = bot.blockAt(new Vec3(8, 64, 5))
    assert.ok(S.tableNear(4.4) && !S.canSee(walled), 'in reach, out of sight')
    const made = (await r.run(() => S.craft('wooden_pickaxe', 1, { tableWalk: r.plainWalk }), 6000)).value
    assert.equal(made, true, r.dump())
    assert.equal(sim.count('wooden_pickaxe'), 1)
    assert.deepEqual(sim.placed.map(p => p.name), ['crafting_table'])
    const own = bot.blockAt(new Vec3(...sim.placed[0].at))
    assert.ok(S.canSee(own))
    assert.deepEqual(sim.crafts.map(c => [c.result, c.ok, c.table]), [['wooden_pickaxe', true, true]])
    assert.deepEqual(sim.dug, [])
    noFails(r)
    movedFairly(sim, r.walks, r.steps)
  })
}

test('E1: planks (a 2x2 craft) with a table in reach behind the obsidian: crafted in the bag\'s own grid, not at the table through the wall', async context => {
  const start = [5.5, 64, 5.5]
  const r = await skillsRig(context, { pos: start, inv: { oak_log: 1 }, build: sealedRoom('crafting_table') })
  const { sim, S } = r
  const made = (await r.run(() => S.craft('oak_planks', 4), 2000)).value
  assert.equal(made, true, r.dump())
  assert.deepEqual([sim.count('oak_planks'), sim.count('oak_log')], [4, 0])
  assert.deepEqual(sim.crafts.map(c => [c.result, c.ok, c.table]), [['oak_planks', true, false]])
  assert.deepEqual([sim.placed, sim.dug, r.walks], [[], [], []])
  noFails(r)
  stood(r, start)
  movedFairly(sim, r.walks, r.steps)
})

test('E2: a furnace in reach but sealed in obsidian: S.ensureFurnace returns the bot\'s own furnace in view', async context => {
  const start = [5.5, 64, 5.5]
  const r = await skillsRig(context, { pos: start, inv: { furnace: 1, stone_pickaxe: 1 }, build: sealedRoom('furnace') })
  const { sim, bot, S } = r
  const f = (await r.run(() => S.ensureFurnace(), 20000)).value
  assert.ok(f && f.name === 'furnace', r.dump())
  assert.notDeepEqual(f.position.toArray(), [8, 64, 5], 'not the furnace behind the wall')
  assert.ok(S.canSee(bot.blockAt(f.position)))
  assert.equal(sim.blockName(8, 64, 5), 'furnace')
  assert.deepEqual(sim.dug, [], 'the obsidian was not dug')
  noFails(r)
  movedFairly(sim, r.walks, r.steps, { escalateOk: true })     // ensureFurnace's own walk escalates (production); here it has nothing to dig
})

// ---------------------------------------------------------------- C: crafting planks from stripped logs and woods ----------------------------------------------------------------

const tableRoom = (sim) => { flat(sim); sim.set(7, 64, 5, 'crafting_table', {}) }

test('C1: nearbyOnce makes planks at the table in view from stripped_spruce_log, oak_wood, stripped_oak_wood, stripped_bamboo_block, warped_hyphae', async context => {
  const start = [5.5, 64, 5.5]
  const cases = [['stripped_spruce_log', 'spruce_planks'], ['oak_wood', 'oak_planks'], ['stripped_oak_wood', 'oak_planks'], ['stripped_bamboo_block', 'bamboo_planks'], ['warped_hyphae', 'warped_planks']]
  const inv = Object.fromEntries(cases.map(([m]) => [m, 1]))
  const r = await skillsRig(context, { pos: start, inv, build: tableRoom })
  const { sim, S } = r
  for (const [material, planks] of cases) {
    const before = sim.count(planks)
    const made = (await r.run(() => S.craft(planks, before + 4, { nearbyOnce: () => material }))).value
    assert.equal(made, true, material + ' ' + r.dump())
    assert.equal(sim.count(planks), before + 4, material)
    assert.equal(sim.count(material), 0, material + ' used')
  }
  assert.deepEqual(sim.crafts.map(c => [c.ingredient, c.ok, c.table]), cases.map(([m]) => [m, true, true]), 'one craft each, at the table')
  assert.deepEqual([sim.placed, sim.dug, r.walks], [[], [], []], 'no placement, no dig, no walk')
  noFails(r)
  stood(r, start)
  movedFairly(sim, r.walks, r.steps)
})

test('C1: nearbyOnce refuses without the named material in the bag, and with the table out of sight', async context => {
  const start = [5.5, 64, 5.5]
  const r = await skillsRig(context, { pos: start, inv: { spruce_wood: 2 }, build: tableRoom })
  const { sim, S } = r
  // the bag holds spruce_wood, the caller names stripped_spruce_log: no other recipe is taken
  assert.equal((await r.run(() => S.craft('spruce_planks', 4, { nearbyOnce: () => 'stripped_spruce_log' }))).value, false)
  assert.equal((await r.run(() => S.craft('spruce_planks', 4, { nearbyOnce: () => null }))).value, false)
  assert.equal((await r.run(() => S.craft('spruce_planks', 8, { nearbyOnce: () => 'spruce_wood' }))).value, false, 'one batch only')
  // the table behind a 2-high wall (3.1 blocks from the eye: in reach, out of sight)
  sim.fill(6, 64, 4, 6, 65, 6, 'cobblestone')
  r.bot.emit('blockUpdate', null, r.bot.blockAt(new Vec3(6, 64, 5)))
  assert.equal(r.S.canSee(r.bot.blockAt(new Vec3(7, 64, 5))), false)
  assert.equal((await r.run(() => S.craft('spruce_planks', 4, { nearbyOnce: () => 'spruce_wood' }))).value, false)
  assert.deepEqual([sim.crafts, sim.placed, sim.dug, r.walks], [[], [], [], []], 'nothing crafted, placed, dug or walked')
  assert.equal(sim.count('spruce_wood'), 2)
  sim.clear(6, 64, 5); sim.clear(6, 65, 5)                              // the wall opened in front of the table: now it works
  r.bot.emit('blockUpdate', null, r.bot.blockAt(new Vec3(6, 64, 5)))
  assert.equal((await r.run(() => S.craft('spruce_planks', 4, { nearbyOnce: () => 'spruce_wood' }))).value, true, r.dump())
  assert.deepEqual([sim.count('spruce_planks'), sim.count('spruce_wood')], [4, 1])
  noFails(r)
  stood(r, start)
  movedFairly(sim, r.walks, r.steps)
})

for (const [wood, planks] of [['stripped_spruce_wood', 'spruce_planks'], ['oak_wood', 'oak_planks']]) {
  test(`C2: the first craft answers "missing ingredient" (a lagging bag): the retry goes on, 8 ${planks} from ${wood}`, async context => {
    const start = [5.5, 64, 5.5]
    const r = await skillsRig(context, { pos: start, inv: { [wood]: 2 }, build: flat })
    const { sim, S } = r
    sim.craftLag = 1
    const made = (await r.run(() => S.craft(planks, 8), 2000)).value
    assert.equal(made, true, wood + ' ' + r.dump())
    assert.deepEqual([sim.count(planks), sim.count(wood)], [8, 0], wood)
    assert.deepEqual(sim.crafts.map(c => [c.ingredient, c.ok]), [[wood, false], [wood, true], [wood, true]], 'one lagging answer, then one batch at a time')
    noFails(r)
    stood(r, start)
    movedFairly(sim, r.walks, r.steps)
  })
}

test('C2: one plain spruce_log and five stripped_spruce_wood: 8 planks come from the stripped wood the bag covers in full', async context => {
  const start = [5.5, 64, 5.5]
  const r = await skillsRig(context, { pos: start, inv: { spruce_log: 1, stripped_spruce_wood: 5 }, build: flat })
  const { sim, S } = r
  const made = (await r.run(() => S.craft('spruce_planks', 8), 2000)).value
  assert.equal(made, true, r.dump())
  assert.deepEqual([sim.count('spruce_planks'), sim.count('spruce_log'), sim.count('stripped_spruce_wood')], [8, 1, 3], 'exactly 8 planks, the plain log kept')
  assert.deepEqual(sim.crafts.map(c => [c.ingredient, c.ok]), [['stripped_spruce_wood', true], ['stripped_spruce_wood', true]])
  noFails(r)
  stood(r, start)
  movedFairly(sim, r.walks, r.steps)
})
