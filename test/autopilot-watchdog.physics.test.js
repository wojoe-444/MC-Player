'use strict'
// brain/autopilot/watchdog.js (Wave 20B): the cave reflex, its wd-retreat walk and the watchdog's lifecycle on REAL mineflayer-pathfinder +
// prismarine-physics + minecraft-data 1.21.6 (tools/ladderlab/world over test/nav.helpers), the production Navigator (brain/nav/navigator.js,
// wired to brain/los.js as brain/nav/index.js wires it, its production default `escalate: true`), the real Scheduler (brain/scheduler.js) and
// the real reflex registry (brain/reflexes.js). Offline, virtual time (Date.now, setTimeout and setInterval follow the physics ticks), no server.
// The watchdog is the production module, built as brain/autopilot/index.js builds it: watchdog(ap, api, log), its five intervals running.
//
// Model rules (a breach is refused and recorded in sim.refused, the same hands as test/nav.reach-escalation.physics.test.js):
//   - dig: the eye within 4.5 of the block and a clear ray to it (never through another block); vanilla dig times.
//   - place: a solid clicked block in reach and in view, the target cell empty, never into the player's box.
//   - fairness: every physics tick on the ground moves under 0.35 blocks, an airborne one under 0.52 (no teleport, no flight).
// The world: a stone mass (y30..58) with a 1x2 corridor at y40..41 along x 0..28, z 0: the bot is underground (stone overhead, y < 60).
// A hostile is an entity in bot.entities that does not move (mobs are NOT modelled: no pathing, no attacks, no damage).
// ap.S is a stub (hostilesNear by distance, stopMoving) and the autopilot task is a stub that stands still; the safety module is not loaded
// (brain/safety/runtime.js never reads ap.keepTaskOff, ap.dangerUntil or the 'danger' lease: a stub task at PRIORITY.SAFETY stands in for it).
// NOT modelled (unproven on a live server): mob movement and attacks, damage, real packet latency, chunk loading, a real ap.G/ap.S.
//
// Each fix has a mutant check: the fixed source with that one fix reverted (compiled from the file's text) must fail its scenario for the
// intended reason. LAB_SOFT=1 lists every failure of a scenario instead of stopping at the first (for a baseline run on old code).
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const Module = require('node:module')
const { legacyMovements, Vec3, mcData } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const losLib = require('../brain/los')
const { goals } = require('mineflayer-pathfinder')
const { Navigator } = require('../brain/nav/navigator')
const { Scheduler, PRIORITY } = require('../brain/scheduler')
const { createReflexes } = require('../brain/reflexes')

const REACH = 4.5
const v = (x, y, z) => new Vec3(x, y, z)
const key = (p) => `${p.x},${p.y},${p.z}`

// ---------------------------------------------------------------- the module under test, or a mutant of it ----------------------------------------------------------------

const WD_FILE = require.resolve('../brain/autopilot/watchdog')
// The production watchdog, or one compiled from its text with `changes` ([[from, to], ...]; each `from` must still be in the file)
function loadWatchdog(changes = null) {
  if (!changes) return require(WD_FILE)
  let source = fs.readFileSync(WD_FILE, 'utf8').replace(/\r\n/g, '\n')
  for (const [a, b] of changes) {
    assert.ok(source.includes(a), 'the mutation target is still in brain/autopilot/watchdog.js: ' + a)
    source = source.split(a).join(b)
  }
  const copy = new Module(WD_FILE, module)
  copy.filename = WD_FILE
  copy.paths = Module._nodeModulePaths(path.dirname(WD_FILE))
  copy._compile(source, WD_FILE)
  return copy.exports
}

// ---------------------------------------------------------------- virtual time (as in #817 / #825) ----------------------------------------------------------------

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
  const fire = () => {
    for (const handle of [...timers]) if (handle.at <= sim.now() && timers.delete(handle)) handle.fn(...handle.args)
    for (const handle of [...intervals]) while (intervals.has(handle) && handle.at <= sim.now()) { handle.at += handle.every; handle.fn(...handle.args) }
  }
  bot.on('physicsTick', fire)
  // time without physics (bot.entity is null during a respawn or after a disconnect: no physics tick can run)
  const advance = async (ms) => { const end = sim.ticks + Math.ceil(ms / 50); while (sim.ticks < end) { sim.ticks++; fire(); await new Promise(r => setImmediate(r)) } }
  return { timers, intervals, advance }
}

function stepLog(sim, bot) {
  const steps = []
  let last = bot.entity.position.clone(), wasAirborne = !bot.entity.onGround
  const snapped = (value, before) => value !== before && Math.abs(value - Math.floor(value) - 0.5) < 1e-9
  bot.on('physicsTick', () => {
    if (!bot.entity) return
    const here = bot.entity.position
    steps.push({ tick: sim.ticks, distance: Math.hypot(here.x - last.x, here.z - last.z), dy: here.y - last.y, recentred: snapped(here.x, last.x) || snapped(here.z, last.z), airborne: !!bot.controlState.jump || !bot.entity.onGround || wasAirborne })
    wasAirborne = !!bot.controlState.jump || !bot.entity.onGround
    last = here.clone()
  })
  return steps
}

// ---------------------------------------------------------------- hands: digging with real dig times, placing (as in #825) ----------------------------------------------------------------

const LIQUID = /^(water|lava)$/
const DROPS = { stone: 'cobblestone', cobblestone: 'cobblestone' }
function installHands(sim, bot) {
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const hitDistance = (block) => {
    const e = eye(), p = block.position
    const d = (value, lo) => Math.max(lo - value, 0, value - (lo + 1))
    return Math.hypot(d(e.x, p.x), d(e.y, p.y), d(e.z, p.z))
  }
  const FACE_POINTS = [[0, 0, 0], [0.45, 0, 0], [-0.45, 0, 0], [0, 0.45, 0], [0, -0.45, 0], [0, 0, 0.45], [0, 0, -0.45]]
  const seen = (block) => FACE_POINTS.some(([dx, dy, dz]) => {
    const from = eye(), point = block.position.offset(0.5 + dx, 0.5 + dy, 0.5 + dz), offset = point.minus(from), length = offset.norm()
    if (length < 1e-6) return true
    const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.01)
    return !!hit && key(hit.position) === key(block.position)
  })
  const refuse = (why, at) => { sim.refused.push({ tick: sim.ticks, why, at, from: bot.entity.position.toArray().map(n => +n.toFixed(2)) }); throw new Error('refused: ' + why) }
  bot.canDigBlock = (block) => !!block && block.diggable !== false && block.name !== 'air' && !LIQUID.test(block.name) && hitDistance(block) <= REACH
  let digging = null
  bot.stopDigging = () => { if (digging) { const d = digging; digging = null; d.reject(new Error('Digging aborted')) } }
  bot.dig = async (block) => {
    const at = block.position.toArray(), name = block.name
    if (!bot.canDigBlock(block)) refuse('dig-out-of-reach', at)
    if (!seen(block)) refuse('dig-no-line-of-sight', at)
    const hand = bot.heldItem && bot.heldItem.count > 0 ? bot.heldItem : null
    const ms = block.digTime(hand ? hand.type : null, false, false, !bot.entity.onGround, [], {})
    const ticks = Math.max(1, Math.ceil(ms / 50))
    await new Promise((resolve, reject) => {
      let left = ticks
      const me = { reject: (e) => { bot.off('physicsTick', step); reject(e) } }
      const step = () => { if (--left <= 0) { bot.off('physicsTick', step); if (digging === me) digging = null; resolve() } }
      digging = me
      bot.on('physicsTick', step)
    })
    if (sim.blockName(...at) !== name) throw new Error('the block changed while digging')
    sim.clear(...at)
    sim.dug.push({ tick: sim.ticks, name, at, from: bot.entity.position.floored().toArray() })
    if (DROPS[name]) sim.give(DROPS[name], 1)
    bot.emit('diggingCompleted', block)
    bot.emit('blockUpdate', block, bot.blockAt(block.position))
  }
  const inPlayer = (c) => { const p = bot.entity.position; return p.x - 0.3 < c.x + 1 && p.x + 0.3 > c.x && p.y < c.y + 1 && p.y + 1.8 > c.y && p.z - 0.3 < c.z + 1 && p.z + 0.3 > c.z }
  const faceSeen = (ref, face) => {
    const from = eye(), c = ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5)
    const toward = (from.x - c.x) * face.x + (from.y - c.y) * face.y + (from.z - c.z) * face.z
    if (toward <= 0.05) return false
    const offset = c.minus(from), length = offset.norm()
    const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.15)
    return !!hit && key(hit.position) === key(ref.position)
  }
  bot.placeBlock = async (ref, face) => {
    const held = bot.heldItem
    if (!held || held.count <= 0) refuse('nothing-in-hand')
    const t = ref.position.plus(face), at = [t.x, t.y, t.z]
    const clicked = bot.blockAt(ref.position)
    if (!clicked || clicked.boundingBox !== 'block' || LIQUID.test(clicked.name)) refuse('clicked-a-non-solid-block', at)
    const cur = bot.blockAt(t)
    if (!cur || !/^(air|cave_air)$/.test(cur.name)) refuse('cell-not-empty', at)
    const fc = ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5)
    if (eye().distanceTo(fc) > REACH) refuse('place-out-of-reach', at)
    if (!faceSeen(ref, face)) refuse('place-face-not-in-view', at)
    if (!mcData.blocksByName[held.name]) refuse('not-a-block:' + held.name, at)
    if (inPlayer(t)) refuse('player-in-the-way', at)
    sim.set(...at, held.name)
    held.count--
    sim.placed.push({ tick: sim.ticks, name: held.name, at, ref: ref.position.toArray() })
    bot.emit('blockPlaced', bot.blockAt(t))
    bot.emit('blockUpdate', cur, bot.blockAt(t))
  }
  bot._placeBlockWithOptions = (ref, face) => bot.placeBlock(ref, face)
}

// An expectation. `ck` is the test context (a failure is an assertion; LAB_SOFT=1: reported, the scenario goes on) or a collector
// { soft: [] } (the mutant checks keep every failure)
function expect(ck, ok, message) {
  if (ok) return
  const text = typeof message === 'function' ? message() : message
  if (ck && Array.isArray(ck.soft)) ck.soft.push(text)
  else if (process.env.LAB_SOFT && ck && ck.diagnostic) ck.diagnostic('BASELINE FAIL ' + text)
  else assert.fail(text)
}
async function failuresOf(run, check) {
  const ck = { soft: [], diagnostic() {} }
  try { await check(ck, await run(ck)) } catch (e) { ck.soft.push('threw: ' + String(e && e.message).split('\n')[0].slice(0, 300)) }
  return ck.soft
}

function playedFairly(ck, s, { digOk = () => false, placeOk = () => false, label = '' } = {}) {
  const { sim, steps } = s
  expect(ck, sim.refused.length === 0, () => label + ': nothing refused (reach, line of sight, the player in the way): ' + JSON.stringify(sim.refused.slice(0, 3)))
  expect(ck, sim.dug.filter(d => !digOk(d)).length === 0, () => label + ': no unauthorised dig: ' + JSON.stringify(sim.dug.filter(d => !digOk(d)).map(d => d.name + '@' + d.at)))
  expect(ck, sim.placed.filter(p => !placeOk(p)).length === 0, () => label + ': no unauthorised placement: ' + JSON.stringify(sim.placed.filter(p => !placeOk(p)).map(p => p.name + '@' + p.at)))
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred)
  expect(ck, physics.every(step => step.distance < (step.airborne ? 0.52 : 0.35)), () => label + ': no teleport: ' + JSON.stringify(physics.filter(step => step.distance >= (step.airborne ? 0.52 : 0.35)).slice(0, 5)))
  expect(ck, moved.filter(step => step.recentred).every(step => step.distance < 0.85), () => label + ': no long snap')
  expect(ck, steps.every(step => step.dy < 0.65), () => label + ': no flight: never more than a jump up in one tick')
  return { ticks: steps.length, walked: +steps.reduce((n, step) => n + step.distance, 0).toFixed(1), digs: sim.dug.length, places: sim.placed.length, refused: sim.refused.length }
}

// ---------------------------------------------------------------- the world and the bot's brain around the watchdog ----------------------------------------------------------------

const BOUNDS = { x0: -4, x1: 32, y0: 30, y1: 60, z0: -6, z1: 6 }
const HOSTILE = /^(zombie|skeleton|spider|creeper|husk|drowned|stray|witch|cave_spider|enderman)$/
const OLD_SHELTER = [-1051, 151, 2320]
const WD_EVENTS = ['death', 'diggingCompleted', 'blockPlaced', 'health']

// the corridor world: stone y30..58, a corridor y40..41 along x 0..28 at z 0; `extra(sim)` adds walls, a parallel corridor...
function buildCave(extra) {
  return (sim) => {
    sim.fill(BOUNDS.x0, 30, BOUNDS.z0, BOUNDS.x1, 58, BOUNDS.z1, 'stone')
    for (let x = 0; x <= 28; x++) { sim.clear(x, 40, 0); sim.clear(x, 41, 0) }
    if (extra) extra(sim)
  }
}

// state: ap.G.state ({ home, mine }); mobs: [[name, x, y, z], ...]; gotoNear: replaces the production walk (a stalled walk in WD6)
async function cave(context, { pos = [10.5, 40, 0.5], state = {}, mobs = [], extra = null, inv = {}, changes = null, gotoNear = null, scenario = 'lab' } = {}) {
  const sim = makeLab({ pos, bounds: BOUNDS, inv })
  const bot = sim.bot
  buildCave(extra)(sim)
  legacyMovements(bot)
  bot.game.dimension = 'overworld'       // as mineflayer 1.21.6 sets it (lib/plugins/game.js: packet.dimension without 'minecraft:')
  const clock = virtualTime(context, sim, bot)
  await sim.settle(10)
  installHands(sim, bot)
  if (inv.stone_pickaxe) await bot.equip('stone_pickaxe')
  const logs = []
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-lab-'))
  context.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } })
  // the production Navigator, wired as brain/nav/index.js wires it (los from brain/los.js, escalate: true)
  let nav = null
  const los = { canSee: (b) => losLib.canSee(bot, b), ensure: (o) => losLib.ensureLineOfSight({ bot, goals, tryGoto: (g, label, ms) => nav.goto(g, { label, ms }), ...o }) }
  nav = new Navigator({ bot, goals, log: (m) => logs.push(`${sim.ticks} NAV ${m}`), los, config: { escalate: true } })
  nav.attach()
  const scheduler = new Scheduler({ now: () => Date.now(), graceMs: 15000 })
  const submitted = []
  const realSubmit = scheduler.submit.bind(scheduler)
  scheduler.submit = (def) => { submitted.push({ tick: sim.ticks, name: def.name }); return realSubmit(def) }
  const reflexes = createReflexes({ now: () => Date.now() })
  bot._reflexes = reflexes
  const walks = []
  const api = {
    bot, scheduler, reflexes, PRIORITY,
    statePath: (n) => path.join(dir, n),
    gotoNear: (o) => { walks.push({ tick: sim.ticks, pos: o.pos ? [o.pos.x, o.pos.y, o.pos.z] : null, escalate: o.escalate, label: o.label }); return (gotoNear || ((x) => nav.gotoNear(x)))(o, s) },
    safehand: { ensureSafeForMove: async () => {} }
  }
  // the autopilot task: a stub that stands still (its own goals are not the subject here)
  const autopilotDef = () => ({ name: 'autopilot', key: 'autopilot', priority: PRIORITY.AUTOPILOT, onUserStop: 'park', async run(ctx) { for (;;) { ctx.checkpoint(); await ctx.sleep(500) } } })
  const ap = {
    enabled: true, keepTaskOff: false, dangerUntil: 0,
    G: { state: { home: null, mine: null, ...state }, cool: {}, fails: {}, log: [], lastStep: 'iron-supply', done: 0, failedCount: 0, forceResets: 0, forceReset() { this.forceResets++; return true } },
    S: {
      hostilesNear: (r = 16) => Object.values(bot.entities).filter(e => e && e.position && HOSTILE.test(e.name || '') && bot.entity && e.position.distanceTo(bot.entity.position) <= r),
      count: () => 0, isNight: () => false, nightHold: false,
      stopMoving: () => { try { bot.pathfinder.setGoal(null) } catch { /* ignore */ } try { bot.clearControlStates() } catch { /* ignore */ } }
    },
    reloads: 0, reload() { this.reloads++; return 'reloaded (lab)' },
    ensureCalls: 0
  }
  ap.ensureTask = () => {
    ap.ensureCalls++
    if (ap.keepTaskOff || !ap.enabled) return
    const st = scheduler.status()
    const has = (st.running && st.running.name === 'autopilot') || (st.queue || []).some(t => t.name === 'autopilot') || (st.parked || []).some(t => t.name === 'autopilot')
    if (!has) scheduler.submit(autopilotDef())
  }
  const watchdog = loadWatchdog(changes)
  const listeners = () => Object.fromEntries(WD_EVENTS.map(e => [e, bot.listenerCount(e)]))
  const baseListeners = listeners()
  const { result: W, handles: wdHandles } = ownHandles(clock, () => watchdog(ap, api, (t, m) => logs.push(`${sim.ticks} ${t} ${m}`)))
  const wdTimers = { timers: wdHandles.timers.length, intervals: wdHandles.intervals.length }
  scheduler.submit(autopilotDef())
  for (const [name, x, y, z] of mobs) addMob(bot, name, x, y, z)
  const steps = stepLog(sim, bot)
  // per tick: what the reflex holds
  const trace = { keepTaskOffTicks: 0, caveLeaseTicks: 0, maxKeepRun: 0 }
  let keepRun = 0
  bot.on('physicsTick', () => {
    if (ap.keepTaskOff) { trace.keepTaskOffTicks++; keepRun++; trace.maxKeepRun = Math.max(trace.maxKeepRun, keepRun) } else keepRun = 0
    if (reflexes.holder('danger') === 'cave') trace.caveLeaseTicks++
  })
  const running = () => { const st = scheduler.status(); return st.running ? st.running.name : null }
  const has = (name) => { const st = scheduler.status(); return (st.running && st.running.name === name) || (st.queue || []).some(t => t.name === name) || (st.parked || []).some(t => t.name === name) }
  const s = { sim, bot, nav, ap, api, W, scheduler, reflexes, logs, walks, submitted, steps, trace, clock, dir, listeners, baseListeners, wdHandles, wdTimers, running, has, scenario, disposed: false }
  context.after(() => { try { if (!s.disposed) W.dispose() } catch { /* ignore */ } try { nav.detach() } catch { /* ignore */ } sim.dispose() })
  return s
}
let mobId = 500
// the timeouts and intervals `make()` starts (the watchdog's own), and how many of them are still live
function ownHandles(clock, make) {
  const t0 = new Set(clock.timers), i0 = new Set(clock.intervals)
  const result = make()
  return { result, handles: { timers: [...clock.timers].filter(h => !t0.has(h)), intervals: [...clock.intervals].filter(h => !i0.has(h)) } }
}
const liveOf = (clock, handles) => handles.timers.filter(h => clock.timers.has(h)).length + handles.intervals.filter(h => clock.intervals.has(h)).length
function addMob(bot, name, x, y, z) { const e = { id: ++mobId, name, type: 'hostile', position: v(x, y, z), velocity: v(0, 0, 0), height: 1.95, width: 0.6 }; bot.entities[e.id] = e; return e }
const brief = (s) => ({ at: s.bot.entity ? s.bot.entity.position.toArray().map(n => +n.toFixed(2)) : null, running: s.running(), keepTaskOff: s.ap.keepTaskOff, dangerUntil: s.ap.dangerUntil, lease: s.reflexes.holder('danger'), walks: s.walks, submitted: s.submitted.map(x => x.name + '@' + x.tick), dug: s.sim.dug.map(d => d.name + '@' + d.at), placed: s.sim.placed.map(p => p.name + '@' + p.at), refused: s.sim.refused.length, logs: s.logs.filter(l => /REFLEX|ALARM|IDLE|WD_ERR/.test(l)).slice(-10) })
const near = (bot, [x, y, z], r) => bot.entity.position.distanceTo(v(x + 0.5, y, z + 0.5)) <= r

// ================================================================ WD1: an open retreat up the corridor to the mine entry ================================================================
// The bot at 10.5 40 0.5 underground with the autopilot running; a zombie at 2.5 40 0.5 (8 blocks, clear line down the corridor). The mine
// entry is 26 40 0 (16 blocks the other way, y < 60) and the home is a valid but far anchor (300 70 0): the nearer one is the entry.
// Expect: the reflex cancels the autopilot, takes the 'danger' lease, holds the autopilot off and submits wd-retreat to the entry; the bot
// walks there on real physics (no dig, no place, nothing refused); out of the zombie's range (> 15) it is clear for 10 s and hands back:
// lease released, ap.keepTaskOff false, ap.dangerUntil 0, the autopilot resubmitted.
async function runWD1(context, opts = {}) {
  const s = await cave(context, { state: { home: [300, 70, 0], mine: { entry: [26, 40, 0] } }, mobs: [['zombie', 2.5, 40, 0.5]], ...opts })
  await s.sim.run(() => s.running() === 'wd-retreat', 200)
  s.fired = { tick: s.sim.ticks, running: s.running(), lease: s.reflexes.holder('danger'), keepTaskOff: s.ap.keepTaskOff, dangerUntil: s.ap.dangerUntil > Date.now(), autopilotGone: !s.has('autopilot') }
  await s.sim.run(() => !s.has('wd-retreat'), 3000)
  s.arrived = { tick: s.sim.ticks, at: s.bot.entity.position.clone() }
  await s.sim.run(() => !s.ap.keepTaskOff && !s.reflexes.holder('danger'), 800)
  await s.sim.run(null, 40)
  return s
}
function checkWD1(ck, s) {
  ck.diagnostic && ck.diagnostic('WD1 ' + JSON.stringify({ fired: s.fired, ...brief(s) }))
  expect(ck, s.fired.running === 'wd-retreat' && s.fired.lease === 'cave' && s.fired.keepTaskOff && s.fired.dangerUntil && s.fired.autopilotGone, () => 'WD1: the reflex fires: autopilot cancelled, danger lease taken, autopilot held off, wd-retreat running: ' + JSON.stringify(s.fired))
  expect(ck, s.walks.length >= 1 && s.walks[0].pos.join() === '26,40,0', () => 'WD1: the retreat walks to the nearer real anchor, the mine entry 26 40 0: ' + JSON.stringify(s.walks))
  expect(ck, s.walks.every(w => w.pos.join() !== OLD_SHELTER.join()), () => 'WD1: never a walk to the old world\'s shelter')
  expect(ck, near(s.bot, [26, 40, 0], 5), () => 'WD1: the bot walked to the mine entry: ' + JSON.stringify(s.arrived))
  const fair = playedFairly(ck, s, { label: 'WD1' })
  expect(ck, !s.ap.keepTaskOff && !s.ap.dangerUntil && s.reflexes.holder('danger') === null, () => 'WD1: clear: the autopilot hold and the lease are handed back: ' + JSON.stringify(brief(s)))
  expect(ck, s.has('autopilot'), () => 'WD1: the autopilot runs again after the clear')
  ck.diagnostic && ck.diagnostic('WD1 metrics ' + JSON.stringify({ ...fair, retreatTicks: s.arrived.tick - s.fired.tick, keepTaskOffTicks: s.trace.keepTaskOffTicks }))
}
test('WD1: underground hostile in sight: cancel, lease, hold, retreat to the nearer real anchor on real physics (0 digs, 0 refused), then hand back cleanly', async context => {
  checkWD1(context, await runWD1(context))
})

// ================================================================ WD2: no anchor in this world (OzoGo444 on a fresh world, Wave 17B) ================================================================
// The same zombie in sight, but no retreat anchor in this world: A no home and no mine (st.home == null, as live on LAN 62616), B a home
// 2600 blocks off (an anchor of another world), C a home that is not three numbers (NaN). After 10 s a stand-in safety task (PRIORITY.SAFETY,
// 3 s) is submitted. Expect: no wd-retreat, no walk anywhere (above all not to -1051 151 2320), ap.keepTaskOff never set, the 'danger'
// lease never taken, the autopilot task left running, the safety task runs to its end; a log line says the safety module handles it.
const WD2_CASES = { A: { home: null, mine: null }, B: { home: [2600, 70, 0], mine: null }, C: { home: [NaN, 64, 0], mine: { entry: null } } }
async function runWD2(context, { which = 'A', ...opts } = {}) {
  const s = await cave(context, { state: WD2_CASES[which], mobs: [['zombie', 2.5, 40, 0.5]], ...opts })
  s.which = which
  await s.sim.run(null, 200)
  let safetyRan = false, safetyDone = false
  s.scheduler.submit({ name: 'safety', key: 'safety', priority: PRIORITY.SAFETY, onUserStop: 'cancel', async run(ctx) { safetyRan = true; await ctx.sleep(3000); safetyDone = true; return { status: 'done' } } })
  await s.sim.run(() => safetyDone, 200)
  await s.sim.run(null, 400)
  s.safety = { ran: safetyRan, done: safetyDone }
  return s
}
function checkWD2(ck, s) {
  const label = 'WD2' + s.which
  ck.diagnostic && ck.diagnostic(label + ' ' + JSON.stringify({ safety: s.safety, trace: s.trace, ...brief(s) }))
  expect(ck, s.walks.every(w => w.pos.join() !== OLD_SHELTER.join()), () => label + ': no walk to the old world\'s shelter -1051 151 2320: ' + JSON.stringify(s.walks))
  expect(ck, s.walks.length === 0 && !s.submitted.some(x => x.name === 'wd-retreat'), () => label + ': no retreat with no anchor in this world: ' + JSON.stringify({ walks: s.walks, submitted: s.submitted.map(x => x.name) }))
  expect(ck, s.trace.keepTaskOffTicks === 0, () => label + ': the autopilot is never held off with nowhere to go (keepTaskOff for ' + s.trace.keepTaskOffTicks + ' ticks)')
  expect(ck, s.trace.caveLeaseTicks === 0, () => label + ': the danger lease is never taken for a retreat that cannot happen (' + s.trace.caveLeaseTicks + ' ticks)')
  expect(ck, s.running() === 'autopilot', () => label + ': the autopilot task keeps running: ' + s.running())
  expect(ck, s.safety.ran && s.safety.done, () => label + ': the safety task runs to its end: ' + JSON.stringify(s.safety))
  expect(ck, s.logs.some(l => /no retreat .*safety module handles it/.test(l)), () => label + ': a log line says why there is no retreat')
  playedFairly(ck, s, { label })
}
for (const which of Object.keys(WD2_CASES)) {
  test(`WD2 ${which}: underground hostile in sight with no valid anchor (${JSON.stringify(WD2_CASES[which])}): no walk to -1051 151 2320, no autopilot hold, safety free`, async context => {
    checkWD2(context, await runWD2(context, { which }))
  })
}

// ================================================================ WD3: the home behind Walter's cobblestone wall ================================================================
// The home is 26 40 0 at the end of the corridor, behind a cobblestone wall Walter built across it at x 18 (y40..41): no way round, the
// stone is solid. The bot has a stone pickaxe and 16 cobblestone (so an escalating go-to COULD dig or tower). Expect: the retreat is a plain
// walk (escalate: false): 0 blocks of the wall dug, 0 digs and 0 placements at all; the walk finds no path, the retreat pauses and the
// autopilot hold is handed back (no freeze with the zombie in sight). Control mutant: the default (escalating) go-to digs through.
const WALL = (sim) => { sim.set(18, 40, 0, 'cobblestone'); sim.set(18, 41, 0, 'cobblestone') }
async function runWD3(context, opts = {}) {
  const s = await cave(context, { state: { home: [26, 40, 0], mine: null }, mobs: [['zombie', 2.5, 40, 0.5]], extra: WALL, inv: { stone_pickaxe: 1, cobblestone: 16 }, ...opts })
  await s.sim.run(() => s.running() === 'wd-retreat', 200)
  s.fired = { tick: s.sim.ticks, running: s.running() }
  await s.sim.run(() => !s.has('wd-retreat'), 3000)
  s.retreatEnded = s.sim.ticks
  // 25 s more with the zombie in sight
  s.keepBefore = s.trace.keepTaskOffTicks
  await s.sim.run(null, 500)
  return s
}
function checkWD3(ck, s) {
  ck.diagnostic && ck.diagnostic('WD3 ' + JSON.stringify({ fired: s.fired, retreatEnded: s.retreatEnded, trace: s.trace, ...brief(s) }))
  expect(ck, s.fired.running === 'wd-retreat' && s.walks.length >= 1 && s.walks[0].pos.join() === '26,40,0', () => 'WD3: the reflex retreats toward the home: ' + JSON.stringify({ fired: s.fired, walks: s.walks }))
  expect(ck, s.walks.every(w => w.escalate === false), () => 'WD3: every retreat walk is plain (escalate: false): ' + JSON.stringify(s.walks))
  const wallDug = s.sim.dug.filter(d => d.at[0] === 18 && d.at[2] === 0)
  expect(ck, wallDug.length === 0, () => 'WD3: no block of Walter\'s wall dug: ' + JSON.stringify(wallDug))
  playedFairly(ck, s, { label: 'WD3' })
  expect(ck, s.sim.blockName(18, 40, 0) === 'cobblestone' && s.sim.blockName(18, 41, 0) === 'cobblestone', () => 'WD3: Walter\'s wall stands')
  expect(ck, !s.ap.keepTaskOff && s.reflexes.holder('danger') === null && s.has('autopilot'), () => 'WD3: after the failed plain retreat the autopilot is released, not frozen while the zombie stays in sight: ' + JSON.stringify(brief(s)))
  expect(ck, s.walks.length <= 2, () => 'WD3: no retreat retried every 15 s against the wall: ' + s.walks.length + ' walks')
}
test('WD3: home behind Walter\'s cobblestone wall: the retreat is a plain walk, 0 wall blocks dug, 0 placed, and the autopilot is released when it finds no path', async context => {
  checkWD3(context, await runWD3(context))
})

// ================================================================ WD4: no line of sight, line-of-sight edge cases, the bot's own shelter ================================================================
// A: a zombie 3 blocks away in a parallel corridor (z 3) behind 2 blocks of solid stone: no line of sight, so no reflex.
// B: the ray throws (a world without the block data, a broken raycast): a ray that proves nothing does not fire the reflex.
// C: a zombie whose head is at the bot's eye (distance 0 to the old single aim point): it is seen (brain/los.js: an adjacent mob counts).
// D: the bot stands in its own (roofed) shelter at the home anchor; a zombie 8 blocks down the corridor in sight: nothing to retreat to:
//    no task cancelled, no autopilot hold (the old reflex cancelled the autopilot every 15 s and held it off while the zombie stood there).
// a retreat walk that hangs: a go-to that never moves and never returns until the task is stopped (a path that loops in place)
const hangingWalk = (o) => new Promise((resolve) => { o.ctx.onAbort(() => resolve(false)) })
const PARALLEL = (sim) => { for (let x = 0; x <= 28; x++) { sim.clear(x, 40, 3); sim.clear(x, 41, 3) } }
async function runWD4(context, { which = 'A', ...opts } = {}) {
  let s
  if (which === 'A') s = await cave(context, { state: { mine: { entry: [26, 40, 0] } }, mobs: [['zombie', 10.5, 40, 3.5]], extra: PARALLEL, ...opts })
  else if (which === 'B') {
    s = await cave(context, { state: { mine: { entry: [26, 40, 0] } }, ...opts })
    const real = s.bot.world.raycast
    s.bot.world.raycast = () => { throw new Error('raycast: no block data') }
    // the pathfinder and the hands do not ray: only line-of-sight checks see the broken world
    context.after(() => { s.bot.world.raycast = real })
    addMob(s.bot, 'zombie', 4.5, 40, 0.5)
  } else if (which === 'C') s = await cave(context, { state: { mine: { entry: [26, 40, 0] } }, mobs: [['zombie', 10.5, 40.62, 0.5]], ...opts })
  else s = await cave(context, { pos: [26.5, 40, 0.5], state: { home: [26, 40, 0], mine: null }, mobs: [['zombie', 18.5, 40, 0.5]], ...opts })
  s.which = which
  await s.sim.run(null, 400)
  return s
}
function checkWD4(ck, s) {
  const label = 'WD4' + s.which
  ck.diagnostic && ck.diagnostic(label + ' ' + JSON.stringify({ trace: s.trace, ...brief(s) }))
  if (s.which === 'C') {
    expect(ck, s.submitted.some(x => x.name === 'wd-retreat') && s.walks.length >= 1, () => label + ': a hostile at the eye is in sight: the reflex fires: ' + JSON.stringify(brief(s)))
    return
  }
  expect(ck, !s.submitted.some(x => x.name === 'wd-retreat') && s.walks.length === 0, () => label + ': no retreat: ' + JSON.stringify({ submitted: s.submitted.map(x => x.name), walks: s.walks }))
  expect(ck, s.trace.keepTaskOffTicks === 0 && s.trace.caveLeaseTicks === 0, () => label + ': no autopilot hold, no lease: ' + JSON.stringify(s.trace))
  expect(ck, s.running() === 'autopilot' && s.submitted.filter(x => x.name === 'autopilot').length === 1, () => label + ': the autopilot task never cancelled: ' + JSON.stringify(s.submitted.map(x => x.name)))
  playedFairly(ck, s, { label })
}
for (const [which, what] of [['A', 'hostile behind a solid stone wall (no line of sight)'], ['B', 'a raycast that throws'], ['C', 'a hostile at the eye (distance 0)'], ['D', 'at its own shelter, hostile seen down the corridor']]) {
  test(`WD4 ${which}: ${what}: ${which === 'C' ? 'the reflex fires' : 'the cave reflex does not fire'}`, async context => {
    checkWD4(context, await runWD4(context, { which }))
  })
}

// ================================================================ WD5: dispose() in the middle of a cave reflex (hot reload, autopilot stop) ================================================================
// The WD1 start (the retreat walk hangs, so the zombie stays in sight across the reload); once the reflex holds the lease and the autopilot hold, W.dispose() (brain/autopilot/index.js: build() with ap.reloadWatchdog,
// or stop()). Expect: the 'danger' lease released, ap.keepTaskOff false, ap.dangerUntil 0, all five intervals and the first-write timeout
// cleared, the four bot listeners (death, diggingCompleted, blockPlaced, health) removed. Then a fresh watchdog (the reload) starts clean
// and, with the zombie still in sight, takes the lease again; its own dispose() leaves nothing behind either.
async function runWD5(context, opts = {}) {
  const s = await cave(context, { state: { home: null, mine: { entry: [26, 40, 0] } }, mobs: [['zombie', 2.5, 40, 0.5]], gotoNear: hangingWalk, ...opts })
  await s.sim.run(() => s.reflexes.holder('danger') === 'cave' && s.ap.keepTaskOff, 200)
  s.before = { lease: s.reflexes.holder('danger'), keepTaskOff: s.ap.keepTaskOff, dangerUntil: s.ap.dangerUntil > Date.now(), timers: s.clock.timers.size, intervals: s.clock.intervals.size }
  s.W.dispose(); s.disposed = true
  s.after = { lease: s.reflexes.holder('danger'), keepTaskOff: s.ap.keepTaskOff, dangerUntil: s.ap.dangerUntil, listeners: s.listeners(), intervalsLeft: liveOf(s.clock, s.wdHandles) }
  // the reload: a new watchdog on the same ap/api
  const { result: W2, handles: w2Handles } = ownHandles(s.clock, () => loadWatchdog(opts.changes || null)(s.ap, s.api, (t, m) => s.logs.push(`${s.sim.ticks} W2 ${t} ${m}`)))
  await s.sim.run(() => s.reflexes.holder('danger') === 'cave', 100)
  s.reload = { lease: s.reflexes.holder('danger'), keepTaskOff: s.ap.keepTaskOff }
  W2.dispose()
  s.after2 = { lease: s.reflexes.holder('danger'), keepTaskOff: s.ap.keepTaskOff, listeners: s.listeners(), intervalsLeft: liveOf(s.clock, w2Handles) }
  return s
}
function checkWD5(ck, s) {
  ck.diagnostic && ck.diagnostic('WD5 ' + JSON.stringify({ wdTimers: s.wdTimers, before: s.before, after: s.after, reload: s.reload, after2: s.after2, base: s.baseListeners }))
  expect(ck, s.wdTimers.intervals === 5 && s.wdTimers.timers === 1, () => 'WD5: the watchdog starts 5 intervals and 1 timeout: ' + JSON.stringify(s.wdTimers))
  expect(ck, s.before.lease === 'cave' && s.before.keepTaskOff && s.before.dangerUntil, () => 'WD5: the reflex holds the lease and the autopilot when dispose() comes: ' + JSON.stringify(s.before))
  expect(ck, s.after.lease === null, () => 'WD5: dispose() releases the danger lease (held by ' + s.after.lease + ')')
  expect(ck, s.after.keepTaskOff === false && !s.after.dangerUntil, () => 'WD5: dispose() hands back the autopilot hold: ' + JSON.stringify(s.after))
  expect(ck, s.after.intervalsLeft === 0, () => 'WD5: all 5 intervals and the first-write timeout stopped (' + s.after.intervalsLeft + ' left)')
  expect(ck, WD_EVENTS.every(e => s.after.listeners[e] === s.baseListeners[e]), () => 'WD5: no bot listener left behind: ' + JSON.stringify({ base: s.baseListeners, after: s.after.listeners }))
  expect(ck, s.reload.lease === 'cave' && s.reload.keepTaskOff, () => 'WD5: the reloaded watchdog takes over the reflex: ' + JSON.stringify(s.reload))
  expect(ck, s.after2.lease === null && s.after2.keepTaskOff === false && s.after2.intervalsLeft === 0 && WD_EVENTS.every(e => s.after2.listeners[e] === s.baseListeners[e]), () => 'WD5: the second dispose() leaves nothing behind either: ' + JSON.stringify(s.after2))
}
test('WD5: dispose() during an active cave reflex releases the danger lease and the autopilot hold, stops all 5 intervals and removes all 4 listeners', async context => {
  checkWD5(context, await runWD5(context))
})

// ================================================================ WD6: a stalled wd-retreat, the alarm ladder, watchdog-pause, no bot.entity ================================================================
// A: the retreat's walk hangs (a go-to that never moves and never returns: a path that loops in place) with the zombie in sight. Expect a
//    STALL alarm once it has stood 60 s: the stalled wd-retreat cancelled, no retreat for 60 s, the autopilot hold and the lease handed back.
// B: the alarm ladder on a stalled autopilot (no hostile): L1 kick at 45 s idle, then every 60 s L2 (cooldowns cleared), L3 (hot reload),
//    L4 (reset); a THRASH alarm (3 goal switches in 2 min, no item gain, < 12 blocks moved) cools the switching steps.
// C: brain/state/watchdog-pause: no alarm and no kick however long the bot idles; removed: the STALL alarm comes.
// D: bot.entity null (before the spawn, after a disconnect) for 60 s: no watchdog error, the STALL alarm still starts and its L1 kick runs.
async function runWD6(context, { which = 'A', ...opts } = {}) {
  let s
  if (which === 'A') {
    s = await cave(context, { state: { mine: { entry: [26, 40, 0] } }, mobs: [['zombie', 2.5, 40, 0.5]], gotoNear: hangingWalk, ...opts })
    await s.sim.run(() => s.running() === 'wd-retreat', 200)
    s.fired = s.sim.ticks
    await s.sim.run(() => s.W.alarm, 75 * 20)
    s.alarm = s.W.alarm && { ...s.W.alarm, at: s.sim.ticks }
    await s.sim.run(null, 60)
    s.afterAlarm = { running: s.running(), keepTaskOff: s.ap.keepTaskOff, lease: s.reflexes.holder('danger'), retreatBlocked: s.W.retreatBlockedUntil > Date.now() }
    const walksBefore = s.walks.length
    await s.sim.run(null, 40 * 20)
    s.noNewRetreat = s.walks.length === walksBefore
  } else if (which === 'B') {
    s = await cave(context, { state: { mine: { entry: [26, 40, 0] } }, inv: { torch: 40 }, ...opts })
    const levels = []
    await s.sim.run(() => { if (s.W.alarm && levels[levels.length - 1] !== s.W.alarm.level) levels.push(s.W.alarm.level); return s.W.alarm && s.W.alarm.level === 4 }, 300 * 20)
    s.levels = levels
    s.alarmB = s.W.alarm && { type: s.W.alarm.type, fixes: s.W.alarm.fixes.slice() }
    // THRASH: active (a dropping count changes the bag) but no gain, no movement, 3 step switches
    s.W.alarm = null
    const torches = s.bot.inventory.items().find(i => i.name === 'torch')
    let n = 0
    const steps = ['wood', 'stone', 'coal', 'iron-supply']
    await s.sim.run(() => { if (s.sim.ticks % 100 === 0) { torches.count--; s.ap.G.lastStep = steps[n++ % steps.length] } return s.W.alarm && s.W.alarm.type === 'THRASH' }, 150 * 20)
    s.thrash = s.W.alarm && { type: s.W.alarm.type, fixes: s.W.alarm.fixes.slice(), cool: Object.keys(s.ap.G.cool) }
  } else if (which === 'C') {
    s = await cave(context, { state: { mine: { entry: [26, 40, 0] } }, ...opts })
    fs.writeFileSync(path.join(s.dir, 'watchdog-pause'), '')
    await s.sim.run(() => s.W.alarm, 120 * 20)
    s.paused = { alarm: !!s.W.alarm, kicks: s.W.kicks }
    fs.rmSync(path.join(s.dir, 'watchdog-pause'))
    await s.sim.run(() => s.W.alarm, 60 * 20)
    s.resumed = { alarm: s.W.alarm && s.W.alarm.type }
  } else {
    s = await cave(context, { state: { mine: { entry: [26, 40, 0] } }, ...opts })
    await s.sim.run(null, 20)
    const entity = s.bot.entity
    s.bot.entity = null
    await s.clock.advance(60000)
    s.noEntity = { alarm: s.W.alarm && { type: s.W.alarm.type, fixes: s.W.alarm.fixes.slice(), situation: s.W.alarm.situation }, kicks: s.W.kicks, errors: s.logs.filter(l => /WD_ERR|KICK_ERR/.test(l)) }
    let status = null
    try { status = s.W.monitorStatus() } catch (e) { status = 'threw ' + e.message }
    s.noEntity.status = status && status.pos
    s.bot.entity = entity
  }
  s.which = which
  return s
}
function checkWD6(ck, s) {
  const label = 'WD6' + s.which
  if (s.which === 'A') {
    ck.diagnostic && ck.diagnostic(label + ' ' + JSON.stringify({ fired: s.fired, alarm: s.alarm && { type: s.alarm.type, cause: s.alarm.cause, at: s.alarm.at, fixes: s.alarm.fixes }, afterAlarm: s.afterAlarm, noNewRetreat: s.noNewRetreat, ...brief(s) }))
    expect(ck, s.alarm && s.alarm.type === 'STALL' && /wd-retreat stalled/.test(s.alarm.cause), () => label + ': a stalled wd-retreat raises a STALL alarm: ' + JSON.stringify(s.alarm && { type: s.alarm.type, cause: s.alarm.cause }))
    expect(ck, s.alarm && s.alarm.at - s.fired <= 70 * 20, () => label + ': within 70 s of the retreat start')
    expect(ck, s.alarm && s.alarm.fixes.some(f => /stalled wd-retreat cancelled/.test(f)), () => label + ': the fix cancels the stalled retreat: ' + JSON.stringify(s.alarm && s.alarm.fixes))
    expect(ck, s.afterAlarm.running !== 'wd-retreat' && !s.afterAlarm.keepTaskOff && s.afterAlarm.lease === null && s.afterAlarm.retreatBlocked, () => label + ': the retreat is gone and the autopilot hold handed back: ' + JSON.stringify(s.afterAlarm))
    expect(ck, s.noNewRetreat, () => label + ': no new retreat into the same stall for the next 40 s')
  } else if (s.which === 'B') {
    ck.diagnostic && ck.diagnostic(label + ' ' + JSON.stringify({ levels: s.levels, alarm: s.alarmB, thrash: s.thrash, reloads: s.ap.reloads, resets: s.ap.G.forceResets }))
    expect(ck, s.levels.join() === '1,2,3,4', () => label + ': the alarm climbs L1..L4: ' + s.levels.join())
    expect(ck, s.alarmB && s.alarmB.type === 'STALL' && /kick/.test(s.alarmB.fixes[0]) && /cooldowns/.test(s.alarmB.fixes[1]) && /hot-reloaded/.test(s.alarmB.fixes[2]) && /reset/.test(s.alarmB.fixes[3]), () => label + ': each level applies its fix: ' + JSON.stringify(s.alarmB))
    expect(ck, s.ap.reloads === 1 && s.ap.G.forceResets === 1, () => label + ': L3 reloads once, L4 resets once')
    expect(ck, s.thrash && s.thrash.type === 'THRASH' && s.thrash.cool.length >= 1, () => label + ': a THRASH alarm cools the switching steps: ' + JSON.stringify(s.thrash))
  } else if (s.which === 'C') {
    ck.diagnostic && ck.diagnostic(label + ' ' + JSON.stringify({ paused: s.paused, resumed: s.resumed }))
    expect(ck, !s.paused.alarm && s.paused.kicks === 0, () => label + ': paused: no alarm, no kick in 120 s of idling: ' + JSON.stringify(s.paused))
    expect(ck, s.resumed.alarm === 'STALL', () => label + ': unpaused: the STALL alarm comes: ' + JSON.stringify(s.resumed))
  } else {
    ck.diagnostic && ck.diagnostic(label + ' ' + JSON.stringify(s.noEntity))
    expect(ck, s.noEntity.errors.length === 0, () => label + ': no watchdog error with bot.entity null: ' + JSON.stringify(s.noEntity.errors.slice(0, 3)))
    expect(ck, s.noEntity.alarm && s.noEntity.alarm.type === 'STALL' && /pos=no-entity/.test(s.noEntity.alarm.situation), () => label + ': the STALL alarm starts without an entity: ' + JSON.stringify(s.noEntity.alarm))
    expect(ck, s.noEntity.alarm && /^L1: kick/.test(s.noEntity.alarm.fixes[0]) && s.noEntity.kicks >= 1, () => label + ': its L1 kick runs (not "fix error"): ' + JSON.stringify(s.noEntity.alarm && s.noEntity.alarm.fixes))
    expect(ck, s.noEntity.status === null, () => label + ': monitorStatus works: ' + JSON.stringify(s.noEntity.status))
  }
}
for (const [which, what] of [['A', 'a stalled wd-retreat raises a STALL alarm, is cancelled and the autopilot hold handed back'], ['B', 'the STALL ladder L1..L4 and a THRASH alarm'], ['C', 'watchdog-pause holds alarms and kicks off'], ['D', 'bot.entity null: no watchdog error, the alarm and its kick still run']]) {
  test(`WD6 ${which}: ${what}`, async context => {
    checkWD6(context, await runWD6(context, { which }))
  })
}

// ================================================================ mutant checks: each fix reverted on its own fails its scenario for its reason ================================================================
const MUTANTS = [
  {
    name: 'M1 the old fallback (-1051 151 2320) when there is no anchor',
    changes: [
      ["if (!R) return deferToSafety(now, 'no home or mine entry in this world within ' + MAX_RETREAT + ' blocks')", "const R1 = R || { pos: new Vec3(-1051, 151, 2320), kind: 'old shelter' }"],
      ["if (bot.entity.position.distanceTo(R.pos) < 4) return deferToSafety(now, 'already at the ' + R.kind)", "if (bot.entity.position.distanceTo(R1.pos) < 4) return deferToSafety(now, 'already at the ' + R1.kind)"],
      ["const R2 = bot.entity ? retreatTarget(bot.entity.position) : null", "const R2 = (bot.entity ? retreatTarget(bot.entity.position) : null) || { pos: new Vec3(-1051, 151, 2320), kind: 'old shelter' }"],
      ['retreating to the ${R.kind} ${R.pos}', 'retreating to the ${R1.kind} ${R1.pos}']
    ],
    run: (ck) => runWD2(ck, { which: 'A', changes: MUTANTS[0].changes }), check: checkWD2, reason: /old world's shelter|no retreat with no anchor|never held off/
  },
  { name: 'M1b no distance cap on an anchor', changes: [['const MAX_RETREAT = 400 ', 'const MAX_RETREAT = Infinity ']], run: (ck) => runWD2(ck, { which: 'B', changes: MUTANTS[1].changes }), check: checkWD2, reason: /no retreat with no anchor|never held off/ },
  { name: 'M2 the escalating retreat walk (escalate: false dropped)', changes: [["ms: 120000, escalate: false })", 'ms: 120000 })']], run: (ck) => runWD3(ck, { changes: MUTANTS[2].changes }), check: checkWD3, reason: /escalate: false|wall dug|unauthorised (dig|placement)|wall stands/ },
  { name: 'M3 the line-of-sight check that fails open', changes: [['try { return canSee(bot, e) } catch { return false } }', 'try { return canSee(bot, e) } catch { return true } }']], run: (ck) => runWD4(ck, { which: 'B', changes: MUTANTS[3].changes }), check: checkWD4, reason: /no retreat|no autopilot hold|never cancelled/ },
  { name: 'M4 dispose() without releasing the cave reflex', changes: [['bot.removeListener(\'death\', onDeath)\n', 'bot.removeListener(\'death\', onDeath); return\n']], run: (ck) => runWD5(ck, { changes: MUTANTS[4].changes }), check: checkWD5, reason: /releases the danger lease|hands back the autopilot hold/ },
  { name: 'M5 the stalled-retreat alarm check removed', changes: [["if (!bot.isSleeping && taskName() === 'wd-retreat' && now - W.lastActiveAt >= RETREAT_STALL_MS)", 'if (false)']], run: (ck) => runWD6(ck, { which: 'A', changes: MUTANTS[5].changes }), check: checkWD6, reason: /STALL alarm|cancels the stalled retreat|handed back/ },
  { name: 'M6 no at-the-shelter check', changes: [["if (bot.entity.position.distanceTo(R.pos) < 4) return deferToSafety(now, 'already at the ' + R.kind)", '']], run: (ck) => runWD4(ck, { which: 'D', changes: MUTANTS[6].changes }), check: checkWD4, reason: /no autopilot hold|never cancelled|no retreat/ },
  { name: 'M7 no pause after a failed retreat', changes: [["if (W.retreatBlockedUntil > now) return deferToSafety(now, 'the last retreat failed or stalled')", '']], run: (ck) => runWD3(ck, { changes: MUTANTS[7].changes }), check: checkWD3, reason: /autopilot is released|retried every 15 s/ },
  { name: 'M8 log lines that read bot.entity.position', changes: [["const posStr = () => { try { return bot.entity ? bot.entity.position.floored().toString() : 'no-entity' } catch { return 'no-entity' } }", 'const posStr = () => bot.entity.position.floored().toString()']], run: (ck) => runWD6(ck, { which: 'D', changes: MUTANTS[8].changes }), check: checkWD6, reason: /no watchdog error|alarm starts without an entity|kick runs/ }
]
for (const m of MUTANTS) {
  test('mutant ' + m.name + ': its scenario fails for that reason', async context => {
    // the mutant's scenario runs in this test's context (virtual time, cleanup); its expectations are collected, not asserted
    const failures = await failuresOf(() => m.run(context), (ck, s) => m.check(ck, s))
    context.diagnostic(m.name + ' -> ' + JSON.stringify(failures.map(f => f.slice(0, 200))))
    assert.ok(failures.length > 0, m.name + ': the mutant passes its scenario, so the scenario does not guard the fix')
    assert.ok(failures.some(f => m.reason.test(f)), m.name + ': it fails, but not for the intended reason: ' + JSON.stringify(failures))
  })
}
