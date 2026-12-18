'use strict'
// Live bug (Wave 13D, LAN 62616, 9a680f9): in ten minutes OzoGo444 walked three times to the same unreachable crafting table at
// (979, 52, 2624) ("walked to the table at (979, 52, 2624) false"), then set down and took back its own table eleven times.
// brain/autopilot/skills.js S.ensureTable now walks to a remembered table ONCE with `escalate: false` (a table walled off behind
// Walter's cobblestone is never dug out) and, when the walk does not end with a table in view, bans that table for 10 minutes;
// S.knownTable and FS.knownTable (brain/autopilot/fastscan.js, which goals.js and plan.js ask when they count wood for a table) skip
// a banned table.
//
// The scenes run on REAL mineflayer-pathfinder + prismarine-physics (tools/ladderlab/world over test/nav.helpers): offline, virtual
// time, no server. The Navigator is built at its PRODUCTION default `escalate: true`, so a walk that does not pass `escalate: false`
// escalates and digs.
//   U1  one table walled off in cobblestone: one plain walk, nothing dug, the table banned, the bag's table set down; after a reclaim the
//       second S.ensureTable makes no walk to the banned table and sets its own table down again
//   U2  the near table walled off, a far one open: the first call bans the near one; the second walks straight to the far one
//   U3  9 minutes later the ban still holds; after 10 minutes (virtual clock) with the wall taken away, S.knownTable finds the table again
//       and S.ensureTable walks to it cleanly
//   U4  control: the same walk with `escalate: true` digs Walter's wall (the lab catches escalation)
//   F1  FS.knownTable on a stock prismarine world (the fast path, canFastScan true): skips a banned nearest table, equals S.knownTable,
//       null when every table is banned, back after the ban ends
//   M*  every fix taken back in turn (a mutated copy of the production file): a scene above fails
// Model (as test/skills-craft-place.physics.test.js has it): a place or dig is refused beyond 4.5 blocks or without a clear ray from the
// eye; a crafting table digs out by hand into the bag. NOT modelled: item entities, packet latency, mobs, light, hunger, tool wear,
// the server's own block-update order. plan.js's tool-kit walk (the source of the live "walked to the table" line) is not covered here.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const Module = require('node:module')
const { EventEmitter } = require('node:events')
const { rig, Vec3, goals, Block } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSkills = require('../brain/autopilot/skills')
const FS = require('../brain/autopilot/fastscan')
const makeSafehand = require('../brain/safehand')

const REACH = 4.5
const TEN_MIN = 10 * 60000
const key = (p) => `${p.x},${p.y},${p.z}`
const eyeOf = (bot) => bot.entity.position.offset(0, 1.62, 0)
const centre = (b) => b.position.offset(0.5, 0.5, 0.5)

// ---------------------------------------------------------------- mutants ----------------------------------------------------------------

// a copy of a production module with pieces of text changed: pairs [[from, to], ...]
function mutant(rel, pairs) {
  const file = require.resolve(rel)
  let source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  for (const [from, to] of pairs) {
    assert.ok(source.includes(from), `the mutation target is still in ${rel}: ${from}`)
    source = source.split(from).join(to)
  }
  const copy = new Module(file, module)
  copy.filename = file
  copy.paths = Module._nodeModulePaths(path.dirname(file))
  copy._compile(source, file)
  return copy.exports
}

// ---------------------------------------------------------------- virtual time, step log, fairness ----------------------------------------------------------------

// Date.now follows the lab's ticks plus `clock.skew` (the 10-minute jump of U3); timers follow the ticks alone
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
// Walter's rules of play, checked over the whole scene: nothing refused (reach, sight, a box in the way), no window opened by a click meant
// to place, every walk plain (no escalation, no dig start) unless allowed, only the allowed digs, no teleport (every physics tick under
// 0.35 blocks, at most one pathfinder recentring under 0.85 per walk) and no flight (never more than a jump up in one tick)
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
function recordWalks(sim, nav, walks = []) {
  const goto = nav.goto.bind(nav)
  nav.goto = async (goal, opts = {}) => {
    const startTick = sim.ticks, res = await goto(goal, opts)
    walks.push({ label: opts.label, ok: res.ok, err: res.err, escalate: opts.escalate, startAtDig: opts.startAtDig, ticks: sim.ticks - startTick, to: goal && goal.pos ? key(goal.pos) : null, at: nav.bot.entity.position.floored().toArray() })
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

// ---------------------------------------------------------------- the world: findBlocks, bag, hands (place, dig) ----------------------------------------------------------------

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
const DROPS = { stone: ['cobblestone', true], cobblestone: ['cobblestone', true], crafting_table: ['crafting_table', false], dirt: ['dirt', false], grass_block: ['dirt', false] }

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

// ---------------------------------------------------------------- the rig ----------------------------------------------------------------

const BOUNDS = { x0: -8, x1: 18, y0: 58, y1: 72, z0: -4, z1: 14 }
async function tableRig(context, { make = makeSkills, pos = [5.5, 64, 5.5], inv = { crafting_table: 1, stone_pickaxe: 1 }, build = () => {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unreachable-table-'))
  const lab = await rig({ make: makeLab, pos, bounds: BOUNDS, inv }, sim => build(sim), { config: { escalate: true } })
  context.after(() => { lab.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const { sim, bot, nav } = lab
  assert.equal(nav.cfg.escalate, true, 'the production default: a go-to the plain planner cannot solve escalates unless told not to')
  const clock = virtualTime(context, sim, bot)
  worldBasics(sim, bot)
  installHands(sim, bot)
  const walks = recordWalks(sim, nav)
  const logs = []
  const navHandle = { nav, reach: nav.reach, goto: (goal, opts) => nav.goto(goal, opts) }
  const api = { nav: navHandle, say: () => {}, statePath: file => path.join(dir, file), log: (tag, msg) => logs.push({ tick: sim.ticks, tag, msg }), safehand: makeSafehand({ bot }) }
  const S = make({ bot, api, log: api.log })
  bot._lastResyncAt = Infinity
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
  const steps = stepLog(sim, bot)
  const dump = () => JSON.stringify({ pos: bot.entity.position, refused: sim.refused, placed: sim.placed, dug: sim.dug, walks, inv: sim.inv(), logs: logs.slice(-8) })
  const run = (fn, maxTicks = 6000) => drive(sim, fn, maxTicks, dump)
  const tagged = (tag) => logs.filter(l => l.tag === tag)
  return { sim, bot, nav, S, walks, logs, steps, clock, dump, run, tagged }
}

const flat = (sim) => { sim.fill(BOUNDS.x0, 58, BOUNDS.z0, BOUNDS.x1, 63, BOUNDS.z1, 'stone'); sim.fill(BOUNDS.x0, 63, BOUNDS.z0, BOUNDS.x1, 63, BOUNDS.z1, 'grass_block') }
// Walter's cobblestone: a 3x3x3 shell around the table (table at the centre of its bottom layer, the cell above it cobblestone too)
const WALLED = new Vec3(11, 64, 5)
function wallIn(sim, t) {
  sim.fill(t.x - 1, t.y, t.z - 1, t.x + 1, t.y + 2, t.z + 1, 'cobblestone')
  sim.set(t.x, t.y, t.z, 'crafting_table', {})
}
function unwall(sim, bot, t) {
  for (let x = t.x - 1; x <= t.x + 1; x++) for (let y = t.y; y <= t.y + 2; y++) for (let z = t.z - 1; z <= t.z + 1; z++) {
    if (x === t.x && y === t.y && z === t.z) continue
    const before = bot.blockAt(new Vec3(x, y, z))
    sim.clear(x, y, z)
    bot.emit('blockUpdate', before, bot.blockAt(new Vec3(x, y, z)))
  }
}
const walledScene = (sim) => { flat(sim); wallIn(sim, WALLED) }
const isWall = (d) => d.name === 'cobblestone'
const walksTo = (walks, t) => walks.filter(w => w.to === key(t))

// ---------------------------------------------------------------- U1..U4: the scenes ----------------------------------------------------------------

async function U1(context, { make } = {}) {
  const r = await tableRig(context, { make, build: walledScene })
  const { sim, bot, S, walks } = r
  const walled = bot.blockAt(WALLED)
  assert.ok(!S.canSee(walled), 'the table is out of sight behind the cobblestone')
  assert.deepEqual(S.knownTable(48).position.toArray(), WALLED.toArray(), 'remembered (found within 48)')
  // first call: one plain walk, it fails, the table is banned, the bag's own table goes down
  const first = (await r.run(() => S.ensureTable())).value
  assert.ok(first && first.name === 'crafting_table' && !first.position.equals(WALLED), 'its own table: ' + r.dump())
  assert.ok(S.canSee(bot.blockAt(first.position)))
  assert.equal(walksTo(walks, WALLED).length, 1, 'one walk to the walled table: ' + r.dump())
  assert.equal(walksTo(walks, WALLED)[0].ok, false)
  assert.equal(walksTo(walks, WALLED)[0].escalate, false, 'the walk passed escalate: false')
  assert.deepEqual(sim.dug.filter(isWall), [], 'Walter\'s wall not dug: ' + r.dump())
  assert.equal(sim.blockName(WALLED.x - 1, WALLED.y, WALLED.z), 'cobblestone')
  assert.ok(S.tableBanned(WALLED), 'the walled table is banned')
  assert.equal(r.tagged('TABLE_BAN').length, 1)
  assert.equal(S.knownTable(48) && key(S.knownTable(48).position), key(first.position), 'the only table knownTable still names is its own')
  // take its own table back (the live loop: place, reclaim, place ...)
  await r.run(() => S.reclaim())
  assert.equal(sim.count('crafting_table'), 1, 'its table is back in the bag')
  assert.equal(S.knownTable(48), null, 'the banned table is not offered')
  const walksBefore = walks.length
  const second = (await r.run(() => S.ensureTable())).value
  assert.ok(second && second.name === 'crafting_table' && !second.position.equals(WALLED), r.dump())
  assert.equal(walks.length, walksBefore, 'the second call makes no walk at all: ' + r.dump())
  assert.equal(walksTo(walks, WALLED).length, 1, 'still one walk to the walled table')
  assert.deepEqual(sim.placed.map(p => p.name), ['crafting_table', 'crafting_table'])
  const fair = playedFairly(sim, walks, r.steps, { digOk: d => d.name === 'crafting_table' })
  context.diagnostic('U1 ' + JSON.stringify({ ...fair, walkLog: walks.map(w => [w.to, w.ok, w.escalate, w.ticks]) }))
  return r
}
test('U1: a table walled off in Walter\'s cobblestone: one plain walk, nothing dug, banned 10 min, the bag\'s table set down; the second call walks nowhere', async context => { await U1(context) })

const FAR = new Vec3(-3, 64, 5)
async function U2(context, { make } = {}) {
  const r = await tableRig(context, { make, build: sim => { walledScene(sim); sim.set(FAR.x, FAR.y, FAR.z, 'crafting_table', {}) } })
  const { sim, bot, S, walks } = r
  assert.ok(bot.entity.position.distanceTo(WALLED) < bot.entity.position.distanceTo(FAR), 'the walled table is the nearer one')
  assert.equal(key(S.knownTable(48).position), key(WALLED))
  const first = (await r.run(() => S.ensureTable())).value
  assert.ok(first && !first.position.equals(WALLED), r.dump())
  assert.ok(S.tableBanned(WALLED) && !S.tableBanned(FAR))
  await r.run(() => S.reclaim())
  assert.equal(key(S.knownTable(48).position), key(FAR), 'knownTable skips the banned near table')
  const placedBefore = sim.placed.length
  const second = (await r.run(() => S.ensureTable())).value
  assert.ok(second && second.position.equals(FAR), 'the far table, walked to: ' + r.dump())
  assert.ok(S.canSee(bot.blockAt(FAR)))
  assert.equal(walksTo(walks, WALLED).length, 1, 'no second walk to the walled table')
  assert.equal(walksTo(walks, FAR).length, 1, 'one walk straight to the far table')
  assert.equal(walksTo(walks, FAR)[0].ok, true)
  assert.equal(sim.placed.length, placedBefore, 'nothing set down for the far table')
  assert.deepEqual(sim.dug.filter(isWall), [])
  const fair = playedFairly(sim, walks, r.steps, { digOk: d => d.name === 'crafting_table' })
  context.diagnostic('U2 ' + JSON.stringify({ ...fair, walkLog: walks.map(w => [w.to, w.ok, w.escalate, w.ticks]) }))
  return r
}
test('U2: the near table walled off, a far one open: the near one is banned, the next call walks straight to the far one', async context => { await U2(context) })

async function U3(context, { make } = {}) {
  const r = await tableRig(context, { make, build: walledScene })
  const { sim, bot, S, walks, clock } = r
  await r.run(() => S.ensureTable())
  await r.run(() => S.reclaim())
  assert.ok(S.tableBanned(WALLED))
  // the bot goes about its business: a plain walk away, out of sight of the table
  assert.equal((await r.run(() => S.goto(new goals.GoalNear(-4, 64, 10, 0.5), { escalate: false }))).value.ok, true, r.dump())
  assert.ok(bot.entity.position.distanceTo(WALLED) > 12)
  clock.skew += 9 * 60000
  assert.ok(S.tableBanned(WALLED), 'banned still after 9 minutes')
  assert.equal(S.knownTable(48), null)
  clock.skew += 60000 + 1000
  unwall(sim, bot, WALLED)                                         // Walter took the wall down
  assert.ok(!S.tableBanned(WALLED), 'the ban ended after 10 minutes')
  assert.equal(key(S.knownTable(48).position), key(WALLED), 'found again')
  const placedBefore = sim.placed.length, walledWalks = walksTo(walks, WALLED).length
  const t = (await r.run(() => S.ensureTable())).value
  assert.ok(t && t.position.equals(WALLED), 'the old table, walked to: ' + r.dump())
  assert.equal(walksTo(walks, WALLED).length, walledWalks + 1)
  assert.equal(walks[walks.length - 1].ok, true, 'a clean walk')
  assert.ok(S.canSee(bot.blockAt(WALLED)))
  assert.equal(sim.placed.length, placedBefore, 'nothing set down')
  assert.ok(!S.tableBanned(WALLED), 'not banned again')
  assert.deepEqual(sim.dug.filter(isWall), [], 'the wall came down by Walter\'s hand, not the bot\'s')
  const fair = playedFairly(sim, walks, r.steps, { digOk: d => d.name === 'crafting_table' })
  context.diagnostic('U3 ' + JSON.stringify({ ...fair, walkLog: walks.map(w => [w.to, w.ok, w.escalate, w.ticks]) }))
  return r
}
test('U3: the ban holds 9 minutes; after 10 (virtual clock) with the wall gone, knownTable finds the table and the walk to it is clean', async context => { await U3(context) })

test('U4 control: the same walk with escalate: true digs Walter\'s wall (the lab catches escalation)', async context => {
  const r = await tableRig(context, { build: walledScene })
  const { sim, S, walks } = r
  const escalating = (goal, o = {}) => S.goto(goal, { ...o, escalate: true })
  await r.run(() => S.ensureTable(escalating), 12000)
  assert.ok(walks.some(w => w.escalate === true), r.dump())
  assert.ok(sim.dug.some(isWall), 'the escalated walk dug the cobblestone: ' + r.dump())
  assert.throws(() => playedFairly(sim, walks, r.steps, { digOk: d => d.name === 'crafting_table' }), 'the fairness check refuses it')
  context.diagnostic('U4 ' + JSON.stringify({ dug: sim.dug.map(d => [d.name, d.at]), walks: walks.map(w => [w.to, w.ok, w.escalate]) }))
})

// ---------------------------------------------------------------- F1: FS.knownTable on a stock prismarine world (the fast path) ----------------------------------------------------------------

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
function F1(context, { fs: FSm = FS, make = makeSkills } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unreachable-table-fs-'))
  const registryEnv = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  context.after(() => { if (registryEnv === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = registryEnv; fs.rmSync(dir, { recursive: true, force: true }) })
  const began = Date.now(), clock = { t: 0 }
  context.mock.method(Date, 'now', () => began + clock.t)
  const { bot, set } = stockBot()
  const near = new Vec3(3, 64, 2), far = new Vec3(9, 64, 2)
  set(near.x, near.y, near.z, 'crafting_table'); set(far.x, far.y, far.z, 'crafting_table')
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) }, say () {}, log () {} }
  const S = make({ bot, api, log () {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  FSm.registerSkills(S)
  assert.equal(FSm.canFastScan(bot), true, 'a stock world: FS.knownTable takes its own fast path, not S.knownTable')
  const at = (b) => (b ? key(b.position) : null)
  let skillCalls = 0
  const realKnown = S.knownTable
  S.knownTable = realKnown                                          // unchanged: the registered skill, so the fast path runs
  const viaSkill = (r) => { skillCalls++; return realKnown(r) }
  assert.equal(at(FSm.knownTable(S, 48)), key(near), 'no ban: the nearest table')
  assert.equal(at(FSm.knownTable(S, 48)), at(viaSkill(48)))
  S.ban('t' + key(near), TEN_MIN)
  assert.equal(at(FSm.knownTable(S, 48)), key(far), 'the banned nearest table skipped on the fast path')
  assert.equal(at(FSm.knownTable(S, 48)), at(viaSkill(48)), 'the same answer as S.knownTable')
  assert.equal(FSm.knownTable(S, 5), null, 'within 5 only the banned table: none (goals.js does not count a table it cannot reach)')
  S.ban('t' + key(far), TEN_MIN)
  assert.equal(FSm.knownTable(S, 48), null, 'every table banned: none')
  assert.equal(at(FSm.knownTable(S, 48)), at(viaSkill(48)))
  clock.t += TEN_MIN + 1000
  assert.equal(at(FSm.knownTable(S, 48)), key(near), 'the bans ended: the nearest table again')
  assert.equal(at(FSm.knownTable(S, 48)), at(viaSkill(48)))
  assert.ok(skillCalls > 0)
}
test('F1: FS.knownTable (the fast path goals.js and plan.js ask) skips a banned table and agrees with S.knownTable', context => { F1(context) })

// ---------------------------------------------------------------- M: every fix taken back, a scene fails ----------------------------------------------------------------

const SK = '../brain/autopilot/skills', FSP = '../brain/autopilot/fastscan'
const skillsWith = (pairs) => ({ make: mutant(SK, pairs) })
const KILLS = [
  ['M1_NO_BAN', () => skillsWith([["      S.ban('t' + key(t.position), S.TABLE_BAN_MS)\n", '']]), U1, 'the failed walk bans nothing: the second call walks to the walled table again'],
  ['M2_KNOWN_IGNORES_BAN', () => skillsWith([['    if (!first || !S.tableBanned(first.position)) return first || null', '    return first || null']]), U2, 'S.knownTable offers the banned near table: the second call walks to it again'],
  ['M2b_KNOWN_IGNORES_BAN', () => skillsWith([['    if (!first || !S.tableBanned(first.position)) return first || null', '    return first || null']]), U1, 'S.knownTable offers the banned table: the second call walks to it again'],
  ['M3_FS_IGNORES_BAN', () => ({ fs: mutant(FSP, [['    if (!first || !banned || !banned(first.position)) return first || null', '    return first || null']]) }), F1, 'FS.knownTable offers the banned table on the fast path'],
  ['M4_ESCALATE', () => skillsWith([['{ dig: false, ms: 30000, escalate: false }', '{ dig: false, ms: 30000 }']]), U1, 'the walk escalates and digs Walter\'s cobblestone'],
]
for (const [k, libs, scene, what] of KILLS) {
  test(`mutation ${k} taken back: ${what}`, async context => {
    let caught = null
    await assert.rejects(async () => scene(context, libs()), e => { caught = e; return true })
    context.diagnostic(`${k} killed by ${scene.name}: ${String(caught && caught.message).split('\n')[0].slice(0, 200)}`)
  })
}
