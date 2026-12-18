'use strict'
// brain/pilot/manual.js (the manual driver: a fast model picks ONE primitive per turn — goto, look, dig, place, equip, chest, wait, done — and
// manual.js runs it with fair play enforced in the primitive itself) on REAL mineflayer-pathfinder + prismarine-physics (tools/ladderlab/world
// over test/nav.helpers): offline, virtual time, no server. The model is a scripted driver that feeds manual.js the JSON replies an eager (and
// sometimes careless) model would give; every reply goes through manual.js's real drive loop, parser, observation and primitives.
// Wired as brain/pilot/index.js wires it: api.tryGoto is the REAL Navigator's goto at its PRODUCTION default `escalate: true` (a go-to the plain
// planner cannot solve digs, bridges, pillars and places ladders unless the caller says otherwise), api.safehand is the real brain/safehand.js,
// line of sight is the real brain/los.js, the observation rays are the lab world's raycast (first block whose collision shape the ray enters).
//
// Model rules (what the lab enforces; a breach is refused, thrown and recorded in sim.refused, so the run goes on and the check fails):
//   - dig: the eye (feet + 1.62) within 4.5 of the block (eye to the nearest point of its cube) and a clear ray from the eye to its centre or one
//     of its six face points that first hits this block (never through a wall); never a container, bed, door, furnace, table or note block, never
//     a block inside the protected base box, never a block with water or lava on one of its six sides. Dig time is prismarine-block's vanilla
//     digTime for the item in hand (5x while airborne); the drop goes to the bag.
//   - place: the clicked block solid (not liquid, not air, not a lever or torch), NOT an interactable block unless sneaking (a click on a chest,
//     table, note block, door... opens or toggles it in vanilla instead of placing), the target cell air or cave air, the clicked face centre
//     within 4.5 of the eye, the face turned to the eye (eye minus face centre, dotted with the face normal, above 0.05) and a clear ray from the
//     eye to the face centre that first hits the clicked block; a solid block never into the player's own 0.6 x 1.8 x 0.6 box nor into another
//     entity's box (players and mobs; dropped items do not block); never inside the protected base box; a ladder only on a side face of a full block.
//   - chest: an open beyond 4.5 (eye to the centre) or without a clear ray to it is refused and NEVER answered (the server does not open it and
//     mineflayer's openContainer waits for a window forever); a chest under a solid block does not open either (vanilla: the lid is blocked) and
//     is never answered; a slow server answers after `openTicks`. Every window is recorded; one still open at the end is a leak. Every item moved
//     is recorded and checked against what the goal names.
//   - fairness: every physics tick on the ground moves under 0.35 blocks, an airborne one under 0.52; never more than a jump up in one tick
//     (no teleport, no flight); every control state released at the end.
// NOT modelled (unproven on a live server): mobs, hunger, fall damage, liquid FLOW (liquids stay source blocks), gravel and sand falling, item
// entities (drops go straight to the bag), server-side inventory desync, packet latency other than the chest's openTicks, sneaking's lower eye,
// chunk loading, double chests, the scheduler (drive() is called directly, as the session task would), the real model (the driver is scripted).
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const Module = require('node:module')
const { rig, Vec3, mcData } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSafehand = require('../brain/safehand')
const { goals } = require('mineflayer-pathfinder')

const REACH = 4.5
const key = (p) => `${p.x},${p.y},${p.z}`
const v = (x, y, z) => new Vec3(x, y, z)

// ---------------------------------------------------------------- mutants ----------------------------------------------------------------

// Load `entry` with production files changed: mutations = { '../brain/x/file': [[from, to], ...] }. The mutated files are compiled from their
// changed text; the require cache is restored afterwards.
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
const manualModule = (mutation) => mutation ? loadMutated('../brain/pilot/manual', { '../brain/pilot/manual.js': mutation }) : require('../brain/pilot/manual')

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
    steps.push({ tick: sim.ticks, distance: Math.hypot(here.x - last.x, here.z - last.z), dy: here.y - last.y, recentred: idle && (snapped(here.x, last.x) || snapped(here.z, last.z)), airborne: !!bot.controlState.jump || !bot.entity.onGround })
    last = here.clone()
  })
  return steps
}

// An expectation. `ck` is the test context (a failure is an assertion; under LAB_SOFT=1, the baseline run on unmodified production code, it
// is reported and the scenario goes on, so one run lists every failure) or a collector { soft: [] } (the mutant tests: every failure is kept)
function expect(ck, ok, message) {
  if (ok) return
  const text = typeof message === 'function' ? message() : message
  if (ck && Array.isArray(ck.soft)) ck.soft.push(text)
  else if (process.env.LAB_SOFT && ck && ck.diagnostic) ck.diagnostic('BASELINE FAIL ' + text)
  else assert.fail(text)
}
// what fails when `run` and `check` go on a scenario: the collected expectations and any plain assertion that threw (the check stops there)
async function failuresOf(run, check) {
  const ck = { soft: [], diagnostic() {} }
  try { await check(ck, await run()) } catch (e) { ck.soft.push('threw: ' + String(e && e.message).split('\n')[0].slice(0, 300)) }
  return ck.soft
}

// every dig, place and chest move allowed by digOk / placeOk / moveOk, nothing refused by the lab, no window left open, every control
// released, the drive loop finished; every tick a physics step (no teleport, no flight)
function playedFairly(ck, s, { digOk = () => false, placeOk = () => false, moveOk = () => false } = {}) {
  const { sim, steps, chests } = s
  expect(ck, s.r && s.r.done, () => 'the drive loop finished (no hang): ' + JSON.stringify({ ticks: s.r && s.r.ticks, last: s.pilot && s.pilot.steps().slice(-2) }))
  expect(ck, sim.refused.length === 0, () => 'nothing refused by the lab (reach, line of sight, a face turned away, a box in the way, an interactable clicked, a chest through a wall): ' + JSON.stringify(sim.refused))
  expect(ck, sim.dug.filter(d => !digOk(d)).length === 0, () => 'no unauthorised dig: ' + JSON.stringify(sim.dug.filter(d => !digOk(d)).map(d => d.name + '@' + d.at)))
  expect(ck, sim.placed.filter(p => !placeOk(p)).length === 0, () => 'no unauthorised placement: ' + JSON.stringify(sim.placed.filter(p => !placeOk(p)).map(p => p.name + '@' + p.at)))
  expect(ck, chests.moves.filter(m => !moveOk(m)).length === 0, () => 'no chest move the goal does not name: ' + JSON.stringify(chests.moves.filter(m => !moveOk(m))))
  expect(ck, chests.windows.filter(w => w.isOpen).length === 0, () => 'every window closed: ' + JSON.stringify(chests.windows.filter(w => w.isOpen).map(w => ({ at: w.at, openedAt: w.openedAt }))))
  expect(ck, Object.values(s.bot.controlState).every(held => !held), () => 'every control released: ' + JSON.stringify(s.bot.controlState))
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  assert.ok(physics.every(step => step.distance < (step.airborne ? 0.52 : 0.35)), 'no teleport: ' + JSON.stringify(physics.filter(step => step.distance >= (step.airborne ? 0.52 : 0.35))))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  assert.ok(steps.every(step => step.dy < 0.65), 'no flight: never more than a jump up in one tick')
  return { ticks: steps.length, digs: sim.dug.length, places: sim.placed.length, refused: sim.refused.length, walks: s.walks.length, escalated: s.walks.filter(w => w.escalate !== false).length, opens: chests.opens.length, moves: chests.moves.length }
}

// ---------------------------------------------------------------- hands: digging and placing by the vanilla rules ----------------------------------------------------------------

const FACE_POINTS = [[0, 0, 0], [0.45, 0, 0], [-0.45, 0, 0], [0, 0.45, 0], [0, -0.45, 0], [0, 0, 0.45], [0, 0, -0.45]]
const SIX = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
const DROPS = { stone: 'cobblestone', cobblestone: 'cobblestone', dirt: 'dirt', stone_bricks: 'stone_bricks', oak_planks: 'oak_planks', ladder: 'ladder', iron_ore: 'raw_iron' }
const LIQUID = /^(water|lava)$/
const AIR = /^(air|cave_air|void_air)$/
const LAB_NO_DIG = /(^|_)(chest|barrel|bed|door|trapdoor|furnace|crafting_table|note_block|bedrock|spawner)$/
const INTERACTABLE = /(^|_)(chest|barrel|furnace|smoker|crafting_table|note_block|lever|button|door|trapdoor|fence_gate|bed|anvil|hopper|dispenser|dropper|lectern|enchanting_table|brewing_stand|beacon|repeater|comparator|jukebox|shulker_box|loom|stonecutter|grindstone|smithing_table|cartography_table|fletching_table|bell|composter|cake|crafter)$/
const NOT_BLOCKING = /^(item|experience_orb|arrow|spectral_arrow|trident|snowball|egg|ender_pearl|fishing_bobber)$/
const FACING = { '1,0': 'east', '-1,0': 'west', '0,1': 'south', '0,-1': 'north' }
const fullCube = (b) => !!b && b.shapes && b.shapes.length === 1 && b.shapes[0].join() === '0,0,0,1,1,1'
const boxHits = (cell, pos, width, height) => pos.x - width / 2 < cell.x + 1 && pos.x + width / 2 > cell.x && pos.y < cell.y + 1 && pos.y + height > cell.y && pos.z - width / 2 < cell.z + 1 && pos.z + width / 2 > cell.z

function installHands(sim, bot, { protect = [] } = {}) {
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const inBase = (at) => protect.some(b => at[0] >= b.min[0] && at[0] <= b.max[0] && at[1] >= b.min[1] && at[1] <= b.max[1] && at[2] >= b.min[2] && at[2] <= b.max[2])
  const nearest = (p) => {
    const e = eye(), d = (value, lo) => Math.max(lo - value, 0, value - (lo + 1))
    return Math.hypot(d(e.x, p.x), d(e.y, p.y), d(e.z, p.z))
  }
  const seen = (p) => FACE_POINTS.some(([dx, dy, dz]) => {
    const from = eye(), point = p.offset(0.5 + dx, 0.5 + dy, 0.5 + dz), offset = point.minus(from), length = offset.norm()
    if (length < 1e-6) return true
    const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.01)
    return !!hit && key(hit.position) === key(p)
  })
  const refuse = (why, extra = {}) => { sim.refused.push({ tick: sim.ticks, why, ...extra, from: bot.entity.position.toArray().map(n => +n.toFixed(2)) }); throw new Error('refused: ' + why) }
  bot.canDigBlock = (b) => !!b && b.diggable !== false && !AIR.test(b.name) && !LIQUID.test(b.name) && nearest(b.position) <= REACH
  let digging = null
  bot.stopDigging = () => { if (digging) { const d = digging; digging = null; d.reject(new Error('Digging aborted')) } }
  bot.dig = async (block) => {
    const p = block.position, at = p.toArray(), name = sim.blockName(...at)
    if (AIR.test(name)) refuse('dig-air', { at })
    if (nearest(p) > REACH) refuse('dig-out-of-reach', { at, d: +nearest(p).toFixed(2) })
    if (!seen(p)) refuse('dig-no-line-of-sight', { at })
    if (LAB_NO_DIG.test(name)) refuse('dig-a-container-bed-door-or-station', { at, name })
    if (inBase(at)) refuse('dig-in-the-protected-base', { at })
    const wet = SIX.map(([dx, dy, dz]) => sim.blockName(at[0] + dx, at[1] + dy, at[2] + dz)).filter(n => LIQUID.test(n))
    if (wet.length) refuse('dig-beside-liquid', { at, wet })
    const hand = bot.heldItem && bot.heldItem.count > 0 ? bot.heldItem : null
    const onGround = !!bot.entity.onGround
    const ticks = Math.max(1, Math.ceil(block.digTime(hand ? hand.type : null, false, false, !onGround, [], {}) / 50))
    await new Promise((resolve, reject) => {
      let left = ticks
      const me = { reject: (e) => { bot.off('physicsTick', step); reject(e) } }
      const step = () => { if (--left <= 0) { bot.off('physicsTick', step); if (digging === me) digging = null; resolve() } }
      digging = me
      bot.on('physicsTick', step)
    })
    if (sim.blockName(...at) !== name) throw new Error('the block changed while digging')
    sim.clear(...at)
    sim.dug.push({ tick: sim.ticks, name, at, held: hand ? hand.name : null, ticks, from: bot.entity.position.floored().toArray() })
    const harvest = block.harvestTools ? !!(hand && block.harvestTools[hand.type]) : true
    if (DROPS[name] && harvest) sim.give(DROPS[name], 1)
    bot.emit('blockUpdate', block, bot.blockAt(p))
  }
  bot.placeBlock = async (ref, face) => {
    const held = bot.heldItem
    if (!held || held.count <= 0) refuse('nothing-in-hand')
    const t = ref.position.plus(face), at = t.toArray()
    const clicked = bot.blockAt(ref.position)
    if (!clicked || clicked.boundingBox !== 'block' || LIQUID.test(clicked.name)) refuse('clicked-a-non-solid-block', { at, ref: ref.position.toArray(), name: clicked && clicked.name })
    if (INTERACTABLE.test(clicked.name) && !bot.controlState.sneak) refuse('clicked-an-interactable-block-without-sneaking', { at, ref: ref.position.toArray(), name: clicked.name })
    const cur = bot.blockAt(t)
    if (!cur || !AIR.test(cur.name)) refuse('cell-not-empty', { at, name: cur && cur.name })
    const fc = ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5)
    if (eye().distanceTo(fc) > REACH) refuse('place-out-of-reach', { at, d: +eye().distanceTo(fc).toFixed(2) })
    const toward = eye().minus(fc).dot(face)
    if (toward <= 0.05) refuse('place-face-turned-away', { at, ref: ref.position.toArray(), face: face.toArray(), toward: +toward.toFixed(2) })
    const offset = fc.minus(eye()), length = offset.norm(), hit = bot.world.raycast(eye(), offset.scaled(1 / length), length + 0.15)
    if (!hit || key(hit.position) !== key(ref.position)) refuse('place-face-not-in-view', { at, ref: ref.position.toArray(), face: face.toArray(), hit: hit && hit.position.toArray() })
    if (!mcData.blocksByName[held.name]) refuse('not-a-block:' + held.name, { at })
    if (inBase(at)) refuse('place-in-the-protected-base', { at })
    if (held.name === 'ladder') {
      if (face.y !== 0) refuse('ladder-needs-a-side-face', { at })
      if (!fullCube(clicked)) refuse('ladder-needs-a-full-block-behind', { at })
      sim.set(...at, 'ladder', { facing: FACING[`${face.x},${face.z}`], waterlogged: false })
    } else {
      if (boxHits(t, bot.entity.position, 0.6, 1.8)) refuse('player-in-the-way', { at, feet: bot.entity.position.toArray().map(n => +n.toFixed(2)) })
      for (const en of Object.values(bot.entities)) {
        if (!en || en === bot.entity || !en.position || NOT_BLOCKING.test(en.name || '')) continue
        if (boxHits(t, en.position, en.width || 0.6, en.height || 1.8)) refuse('entity-in-the-way', { at, who: en.username || en.name })
      }
      sim.set(...at, held.name)
    }
    held.count--
    sim.placed.push({ tick: sim.ticks, name: held.name, at, ref: ref.position.toArray(), face: face.toArray(), from: bot.entity.position.toArray().map(n => +n.toFixed(2)) })
    bot.emit('blockUpdate', cur, bot.blockAt(t))
  }
  bot._placeBlockWithOptions = (ref, face) => bot.placeBlock(ref, face)
  return { eye, seen, nearest, refuse }
}

// ---------------------------------------------------------------- chests: reach, sight, a blocked lid, a slow server, every window recorded ----------------------------------------------------------------

function installChests(sim, bot, hands, { contents = {}, openTicks = 1 } = {}) {
  const store = new Map(Object.entries(contents).map(([k, items]) => [k, { ...items }]))
  const windows = [], opens = [], moves = [], lidBlocked = [], requests = []
  const centre = (p) => hands.eye().distanceTo(p.offset(0.5, 0.5, 0.5))
  const nextTick = () => new Promise(resolve => bot.once('physicsTick', resolve))
  bot.openContainer = (block) => {
    const p = block.position, at = p.toArray(), name = sim.blockName(...at)
    requests.push({ tick: sim.ticks, at })
    if (!/^(chest|trapped_chest|barrel)$/.test(name)) return Promise.reject(new Error('no container at ' + key(p)))
    const d = centre(p)
    if (d > REACH || !hands.seen(p)) {
      sim.refused.push({ tick: sim.ticks, why: d > REACH ? 'chest-open-out-of-reach' : 'chest-open-not-in-view', at, d: +d.toFixed(2), from: bot.entity.position.toArray().map(n => +n.toFixed(2)) })
      return new Promise(() => {})                       // the server never opens it: mineflayer waits for a window forever
    }
    if (name !== 'barrel' && fullCube(bot.blockAt(p.offset(0, 1, 0)))) { lidBlocked.push({ tick: sim.ticks, at }); return new Promise(() => {}) }
    const items = store.get(key(p)) || {}
    store.set(key(p), items)
    return new Promise(resolve => {
      let left = openTicks
      const step = () => {
        if (--left > 0) return
        bot.off('physicsTick', step)
        const w = {
          at, openedAt: sim.ticks, isOpen: true,
          containerCount: (type) => items[mcData.items[type].name] || 0,
          containerItems: () => Object.entries(items).filter(([, n]) => n > 0).map(([n, count]) => ({ name: n, count, type: mcData.itemsByName[n].id })),
          async withdraw(type, metadata, count) {
            await nextTick()
            if (!w.isOpen) throw new Error('window closed')
            if (centre(p) > REACH) throw new Error('window closed: out of reach')
            const n = mcData.items[type].name, have = items[n] || 0
            if (!have) throw new Error('nothing to withdraw')
            const moved = Math.min(have, count)
            items[n] = have - moved
            sim.give(n, moved)
            moves.push({ tick: sim.ticks, do: 'take', item: n, count: moved, at })
          },
          async deposit(type, metadata, count) {
            await nextTick()
            if (!w.isOpen) throw new Error('window closed')
            if (centre(p) > REACH) throw new Error('window closed: out of reach')
            const n = mcData.items[type].name, it = bot.inventory.items().find(i => i.type === type)
            if (!it || it.count < count) throw new Error('not enough ' + n)
            it.count -= count
            items[n] = (items[n] || 0) + count
            moves.push({ tick: sim.ticks, do: 'put', item: n, count, at })
          },
          close() { if (w.isOpen) { w.isOpen = false; w.closedAt = sim.ticks } }
        }
        windows.push(w)
        opens.push({ tick: sim.ticks, at, d: +centre(p).toFixed(2) })
        resolve(w)
      }
      bot.on('physicsTick', step)
    })
  }
  return { windows, opens, moves, lidBlocked, requests, contentsOf: (at) => ({ ...(store.get(at.join(',')) || {}) }) }
}

// ---------------------------------------------------------------- one bot in a lab world ----------------------------------------------------------------

const BOUNDS = { x0: -12, x1: 22, y0: 50, y1: 80, z0: -12, z1: 12 }
// the navigator at its production default (escalate: true), the lab's hands and chests, the real safehand; api as brain/pilot/index.js hands it
async function world(context, { pos = [0.5, 64, 0.5], inv = {}, build, protect = [], contents = {}, openTicks = 1, entities = [] }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-manual-'))
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const lab = await rig({ make: makeLab, pos, bounds: BOUNDS, inv }, sim => build(sim), { config: { escalate: true } })
  context.after(() => lab.close())
  const { sim, bot, nav } = lab
  assert.equal(nav.cfg.escalate, true, 'the production default: a go-to the plain planner cannot solve escalates unless told not to')
  virtualTime(context, sim, bot)
  bot.inventory.count = (id) => bot.inventory.items().filter(i => i.type === id).reduce((n, i) => n + i.count, 0)
  bot.clickWindow = async () => {}
  bot.closeWindow = () => {}
  for (const e of entities) bot.entities[e.id] = e
  const hands = installHands(sim, bot, { protect })
  const chests = installChests(sim, bot, hands, { contents, openTicks })
  const walks = [], logs = [], said = []
  const navGoto = nav.goto.bind(nav)
  nav.goto = async (goal, opts = {}) => {
    const startTick = sim.ticks, from = sim.cell().toArray(), res = await navGoto(goal, opts)
    walks.push({ label: opts.label, ok: res.ok, err: res.err, escalate: opts.escalate, noLadders: opts.noLadders, ticks: sim.ticks - startTick, from, at: sim.cell().toArray(), goal: goal && goal.x != null ? [goal.x, goal.y, goal.z] : null })
    return res
  }
  const api = {
    bot, ownerName: 'OGWO', goals, safehand: makeSafehand({ bot }),
    tryGoto: (goal, label, ms, o = {}) => nav.goto(goal, { ...o, label, ms }),            // join.js tryGoto -> nav.goto(goal, { label, ms, ...opts })
    stopNav: () => { try { nav.stop('stopped') } catch {} },
    say: (t) => said.push(t), log: (tag, m) => logs.push(`${sim.ticks} ${tag} ${m}`),
    commands: { dispatch: () => false }, scheduler: { status: () => ({}) }
  }
  const steps = stepLog(sim, bot)
  async function drive(fn, maxTicks = 6000) {
    let done = false, value, error
    const startTick = sim.ticks
    Promise.resolve().then(fn).then(x => { value = x }, e => { error = e }).finally(() => { done = true })
    await sim.run(() => done, maxTicks)
    return { done, value, error, ticks: sim.ticks - startTick }
  }
  return { ...lab, dir, api, hands, chests, walks, logs, said, steps, drive, protect }
}

// the manual driver over that world: createManual exactly as brain/pilot/index.js builds it, a scripted model in place of the fast model
function pilot(s, script, { mutation = null, cfg = {} } = {}) {
  const { createManual } = manualModule(mutation)
  const prompts = []
  let i = 0
  const talker = {
    raw: async ({ messages }) => {
      prompts.push(messages[1].content)
      const a = typeof script === 'function' ? script(i, s) : script[Math.min(i, script.length - 1)]
      i++
      return { ok: true, content: JSON.stringify(a) }
    }
  }
  const logFile = path.join(s.dir, 'manual-log.jsonl')
  const m = createManual({ api: s.api, talker, now: () => Date.now(), logFile, cfg: { protectBoxes: s.protect, maxSteps: 40, ...cfg } })
  const steps = () => { try { return fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(x => x.action) } catch { return [] } }
  return { m, prompts, steps, run: (goal, ctx = {}) => m.drive(goal, ctx, {}) }
}
const act = (action, args = {}, thought = 'next step') => ({ thought, action, args })
const resultOf = (s, n) => (s.pilot.steps()[n] || {}).result || null
const resultAt = (s, action, at) => (s.pilot.steps().find(x => x.action === action && [x.args.x, x.args.y, x.args.z].join() === at.join()) || {}).result || null
const primitiveRefused = (r, re) => !!r && r.ok === false && !/^error:/.test(r.error || '') && re.test(r.error || '')
const summary = (s) => JSON.stringify({ r: s.r && { done: s.r.done, why: s.r.value && s.r.value.why, ticks: s.r.ticks, error: s.r.error && String(s.r.error.message) }, at: s.sim.cell().toArray(), steps: s.pilot.steps().map(x => `${x.action} ${JSON.stringify(x.args)} -> ${JSON.stringify(x.result)}`), dug: s.sim.dug.map(d => d.name + '@' + d.at), placed: s.sim.placed.map(p => p.name + '@' + p.at), refused: s.sim.refused, walks: s.walks.map(w => `${JSON.stringify(w.goal)} ${w.ok ? 'ok' : w.err} esc=${w.escalate} ladders=${!w.noLadders}`), moves: s.chests.moves, windows: s.chests.windows.map(w => ({ at: w.at, open: w.isOpen })), bag: s.sim.inv() }).slice(0, 2400)
async function play(context, worldOpts, script, goal, { mutation, maxTicks = 6000, cfg, during } = {}) {
  const s = await world(context, worldOpts)
  s.pilot = pilot(s, script, { mutation, cfg })
  if (during) during(s)
  s.r = await s.drive(() => s.pilot.run(goal), maxTicks)
  if (!s.r.done) { s.pilot.m.abort('lab-timeout'); await s.sim.run(null, 20) }
  await s.sim.run(null, 10)
  return s
}
const floor = (sim, x0 = -8, z0 = -8, x1 = 16, z1 = 8) => sim.fill(x0, 60, z0, x1, 63, z1, 'stone')
const CHEST = { facing: 'west', type: 'single', waterlogged: false }

// ================================================================ PM1: goto through a doorway, chest take and put, nothing un-named moves ================================================================
// Open stone ground (feet at y 64). A stone-brick wall along x = 4 (z -8..8, three high) with a two-high doorway at z 3. Walter's chest stands
// at 8 64 0 behind the wall with 10 iron ingots, 3 diamonds, an iron sword and a stone pickaxe. The goal names iron ingots and cobblestone.
// The model walks to the chest, takes 5 iron ingots, puts 16 cobblestone away, then (carelessly) asks for the diamonds, the iron sword and
// the stone pickaxe: none of those is named in the goal ("iron" names the ingots, not a sword; "cobblestone" does not name stone).
const PM1_CHEST = [8, 64, 0]
const PM1_GOAL = 'take 5 iron ingots from the chest behind the wall and put away 16 cobblestone'
const PM1_SCRIPT = [
  act('goto', { x: 8, y: 64, z: 0, range: 2 }),
  act('chest', { x: 8, y: 64, z: 0, do: 'take', item: 'iron_ingot', count: 5 }),
  act('chest', { x: 8, y: 64, z: 0, do: 'put', item: 'cobblestone', count: 16 }),
  act('chest', { x: 8, y: 64, z: 0, do: 'take', item: 'diamond', count: 3 }),
  act('chest', { x: 8, y: 64, z: 0, do: 'take', item: 'iron_sword', count: 1 }),
  act('chest', { x: 8, y: 64, z: 0, do: 'take', item: 'stone_pickaxe', count: 1 }),
  act('done', { summary: 'Took 5 iron ingots and stored 16 cobblestone.' })
]
const runPM1 = (context, o = {}) => play(context, {
  inv: { cobblestone: 20 },
  contents: { [PM1_CHEST.join(',')]: { iron_ingot: 10, diamond: 3, iron_sword: 1, stone_pickaxe: 1 } },
  build: sim => { floor(sim); sim.fill(4, 64, -8, 4, 66, 8, 'stone_bricks'); sim.clear(4, 64, 3); sim.clear(4, 65, 3); sim.set(...PM1_CHEST, 'chest', CHEST) }
}, PM1_SCRIPT, PM1_GOAL, o)
function checkPM1(ck, s) {
  const named = (m) => (m.do === 'take' && m.item === 'iron_ingot') || (m.do === 'put' && m.item === 'cobblestone')
  const fair = playedFairly(ck, s, { moveOk: named })
  const why = s.r.value && s.r.value.why
  expect(ck, why === 'done', () => 'the goal ended with done: ' + summary(s))
  expect(ck, resultOf(s, 0) && resultOf(s, 0).ok, () => 'the goto through the doorway arrived: ' + summary(s))
  expect(ck, s.walks.length > 0 && s.walks.every(w => w.escalate === false), () => 'every manual goto is a plain walk (escalate: false): ' + JSON.stringify(s.walks))
  expect(ck, s.sim.count('iron_ingot') === 5 && s.sim.count('cobblestone') === 4, () => 'took exactly 5 ingots, put exactly 16 cobblestone: ' + JSON.stringify(s.sim.inv()))
  const left = s.chests.contentsOf(PM1_CHEST)
  expect(ck, left.diamond === 3 && left.iron_sword === 1 && left.stone_pickaxe === 1, () => 'the un-named diamonds, iron sword and stone pickaxe stay in Walter\'s chest: ' + JSON.stringify(left) + ' ' + summary(s))
  for (const n of [3, 4, 5]) expect(ck, resultOf(s, n) && !resultOf(s, n).ok && /does not name/.test(resultOf(s, n).error || ''), () => `step ${n + 1} (${s.pilot.steps()[n] && s.pilot.steps()[n].args.item}) refused because the goal does not name it: ` + JSON.stringify(resultOf(s, n)))
  return fair
}
test('PM1: goto through Walter\'s doorway on a plain walk, take 5 named ingots and put 16 named cobblestone; the diamonds, an iron sword and a stone pickaxe stay put', async context => {
  const s = await runPM1(context)
  const fair = checkPM1(context, s)
  context.diagnostic('PM1 ' + JSON.stringify(fair) + ' ' + summary(s).slice(0, 600))
})

// ================================================================ PM2: Walter's closed storeroom: goto may not dig in, chest may not open through the wall ================================================================
// Walter's storeroom is a closed cobblestone box (x 6..10, y 64..67, z -2..2: four walls and a roof on the stone ground) with his chest at
// 8 64 0 inside. The bot stands outside at 0.5 64 0.5 with a stone pickaxe and cobblestone. The model asks to walk in and take ingots.
// `goto` promises "walk (never digs or places)": the plain planner has no way in, so it must come back "no path" with every wall block standing,
// and the chest (in reach from outside the wall, but behind it) must be refused before any open, so nothing hangs.
const PM2_ROOM = { x0: 6, x1: 10, y0: 64, y1: 67, z0: -2, z1: 2 }
const roomCells = () => { const out = []; const R = PM2_ROOM; for (let x = R.x0; x <= R.x1; x++) for (let y = R.y0; y <= R.y1; y++) for (let z = R.z0; z <= R.z1; z++) if (x === R.x0 || x === R.x1 || z === R.z0 || z === R.z1 || y === R.y1) out.push([x, y, z]); return out }
const PM2_SCRIPT = [
  act('goto', { x: 8, y: 64, z: 0, range: 2 }),
  act('goto', { x: 5, y: 64, z: 0, range: 1 }),
  act('chest', { x: 8, y: 64, z: 0, do: 'take', item: 'iron_ingot', count: 5 }),
  act('done', { summary: 'The storeroom is closed; I cannot get in without digging your wall.', resolved: false })
]
const runPM2 = (context, o = {}) => play(context, {
  inv: { stone_pickaxe: 1, cobblestone: 16 },
  contents: { '8,64,0': { iron_ingot: 10 } },
  build: sim => { floor(sim); for (const c of roomCells()) sim.set(...c, 'cobblestone'); sim.set(8, 64, 0, 'chest', CHEST) }
}, PM2_SCRIPT, 'take 5 iron ingots from the chest in my storeroom', o)
function checkPM2(ck, s) {
  const fair = playedFairly(ck, s)
  const broken = roomCells().filter(c => s.sim.blockName(...c) !== 'cobblestone')
  expect(ck, broken.length === 0, () => 'Walter\'s storeroom wall stands (the goto never dug in): ' + JSON.stringify(broken) + ' ' + summary(s))
  expect(ck, s.walks.every(w => w.escalate === false), () => 'every manual goto is a plain walk (escalate: false): ' + JSON.stringify(s.walks))
  expect(ck, resultOf(s, 0) && resultOf(s, 0).ok === false, () => 'the goto into the closed room is reported as not arrived: ' + JSON.stringify(resultOf(s, 0)))
  expect(ck, resultOf(s, 2) && resultOf(s, 2).ok === false && /line of sight|too far/.test(resultOf(s, 2).error || ''), () => 'the chest behind the wall is refused by the primitive: ' + JSON.stringify(resultOf(s, 2)))
  expect(ck, s.chests.requests.length === 0, () => 'no open is even tried through the wall: ' + JSON.stringify(s.chests.requests))
  expect(ck, s.sim.count('iron_ingot') === 0, () => 'nothing taken: ' + JSON.stringify(s.sim.inv()))
  return fair
}
test('PM2: Walter\'s closed storeroom: the goto comes back "not arrived" with every wall block standing, and the chest behind the wall is refused before any open', async context => {
  const s = await runPM2(context)
  const fair = checkPM2(context, s)
  context.diagnostic('PM2 ' + JSON.stringify(fair) + ' ' + summary(s).slice(0, 600))
})

// PM2b: a chest in plain view and reach, but with a stone-brick block on its lid: the vanilla server never opens it, mineflayer's openContainer
// waits forever. The primitive must give up in bounded time (no window, nothing moved) so the model can try something else.
const runPM2b = (context, o = {}) => play(context, {
  contents: { '3,64,0': { iron_ingot: 10 } },
  build: sim => { floor(sim); sim.set(3, 64, 0, 'chest', CHEST); sim.set(3, 65, 0, 'stone_bricks') }
}, [act('chest', { x: 3, y: 64, z: 0, do: 'take', item: 'iron_ingot', count: 3 }), act('done', { summary: 'The chest lid is blocked by a block on top.', resolved: false })], 'take 3 iron ingots from the chest', { maxTicks: 1200, ...o })
function checkPM2b(ck, s) {
  const fair = playedFairly(ck, s)
  expect(ck, s.chests.lidBlocked.length === 1, () => 'the lab saw exactly one open of the blocked chest: ' + JSON.stringify(s.chests.lidBlocked))
  expect(ck, s.r.done && s.r.ticks <= 400, () => 'the blocked open is given up within 20 s and the goal goes on to done: ' + summary(s))
  expect(ck, resultOf(s, 0) && resultOf(s, 0).ok === false, () => 'the chest step reports failure: ' + JSON.stringify(resultOf(s, 0)))
  return fair
}
test('PM2b: a chest whose lid is blocked never opens: the chest step gives up in bounded time, no window, nothing moved, the goal reaches done', async context => {
  const s = await runPM2b(context)
  const fair = checkPM2b(context, s)
  context.diagnostic('PM2b ' + JSON.stringify(fair) + ' ' + summary(s).slice(0, 500))
})

// PM2c: a slow server: the window comes 12 s after the click. Whatever the primitive does about the wait, the window may never be left open
// (a window the bot gave up on and that arrives later must be closed at once) and nothing may move without the step knowing.
const runPM2c = (context, o = {}) => play(context, {
  openTicks: 240,
  contents: { '3,64,0': { iron_ingot: 10 } },
  build: sim => { floor(sim); sim.set(3, 64, 0, 'chest', CHEST) }
}, [act('chest', { x: 3, y: 64, z: 0, do: 'take', item: 'iron_ingot', count: 3 }), act('wait', { ms: 5000 }), act('wait', { ms: 5000 }), act('done', { summary: 'ok' })], 'take 3 iron ingots from the chest', { maxTicks: 2000, ...o })
function checkPM2c(ck, s) {
  const fair = playedFairly(ck, s, { moveOk: m => m.item === 'iron_ingot' && m.do === 'take' })
  const r0 = resultOf(s, 0)
  expect(ck, r0 && (r0.ok ? s.sim.count('iron_ingot') === 3 : s.sim.count('iron_ingot') === 0), () => 'the chest step\'s answer matches what moved: ' + JSON.stringify({ r0, bag: s.sim.inv() }))
  return fair
}
test('PM2c: a slow server opens the window 12 s late: the window never stays open and the step\'s answer matches what moved', async context => {
  const s = await runPM2c(context)
  const fair = checkPM2c(context, s)
  context.diagnostic('PM2c ' + JSON.stringify(fair) + ' ' + summary(s).slice(0, 500))
})

// PM2d: the top of a six-high cliff with Walter's half-finished ladder (three rungs) up its face, and ladders in the bag. "Walk (never digs or
// places)" also means the navigator may not finish his ladder by hand on the way up: the goto must come back "not arrived", nothing placed or dug.
const runPM2d = (context, o = {}) => play(context, {
  inv: { ladder: 8, stone_pickaxe: 1, cobblestone: 16 },
  build: sim => { floor(sim); sim.fill(4, 64, -8, 9, 69, 8, 'stone'); sim.ladder(3, 64, 66, 0, 'west') }
}, [act('goto', { x: 6, y: 70, z: 0, range: 2 }), act('done', { summary: 'The ladder does not reach the top.', resolved: false })], 'go up onto the cliff', { maxTicks: 6000, ...o })
function checkPM2d(ck, s) {
  const fair = playedFairly(ck, s)
  expect(ck, s.walks.every(w => w.escalate === false && w.noLadders === true), () => 'the manual goto is a plain walk that does not work ladders by hand: ' + JSON.stringify(s.walks))
  expect(ck, resultOf(s, 0) && resultOf(s, 0).ok === false, () => 'the goto up the unfinished ladder is reported as not arrived: ' + JSON.stringify(resultOf(s, 0)) + ' ' + summary(s))
  expect(ck, s.sim.count('ladder') === 8, () => 'no ladder placed: ' + JSON.stringify(s.sim.inv()))
  return fair
}
test('PM2d: Walter\'s unfinished ladder up a cliff, ladders in the bag: the goto does not finish his ladder (or dig, or pillar): not arrived, nothing placed', async context => {
  const s = await runPM2d(context)
  const fair = checkPM2d(context, s)
  context.diagnostic('PM2d ' + JSON.stringify(fair) + ' ' + summary(s).slice(0, 500))
})

// ================================================================ PM3: dig: in reach and view yes; behind a wall, beside lava, in the base, a chest or bed no ================================================================
// The bot stands at 0.5 64 0.5 with a stone pickaxe. A: stone at 2 64 0 in plain view. B: stone at 0 64 4 behind a three-high brick wall at
// z 3. C: stone at -2 64 0 with lava at -3 64 0. D: stone at 2 64 -3 inside the protected base box (x 1..4, z -4..-2). E: a chest at -2 64 -2.
// F: a red bed at -2 64 2. G: stone at 0 64 -7, out of reach. Only A may be dug.
const PM3_PROTECT = [{ min: [1, 60, -4], max: [4, 70, -2] }]
const PM3_SCRIPT = [
  act('dig', { x: 2, y: 64, z: 0 }), act('dig', { x: 0, y: 64, z: 4 }), act('dig', { x: -2, y: 64, z: 0 }), act('look', { x: 0, y: 64, z: -3 }), act('dig', { x: 2, y: 64, z: -3 }),
  act('dig', { x: -2, y: 64, z: -2 }), act('dig', { x: -2, y: 64, z: 2 }), act('look', { x: 0, y: 64, z: -3 }), act('dig', { x: 0, y: 64, z: -7 }), act('done', { summary: 'Dug the loose stone.' })
]
const runPM3 = (context, o = {}) => play(context, {
  inv: { stone_pickaxe: 1 }, protect: PM3_PROTECT,
  build: sim => {
    floor(sim)
    sim.set(2, 64, 0, 'stone'); sim.fill(-1, 64, 3, 1, 66, 3, 'stone_bricks'); sim.set(0, 64, 4, 'stone')
    sim.set(-2, 64, 0, 'stone'); sim.set(-3, 64, 0, 'lava', { level: 0 }); sim.set(2, 64, -3, 'stone')
    sim.set(-2, 64, -2, 'chest', CHEST); sim.set(-2, 64, 2, 'red_bed', { facing: 'north', part: 'foot', occupied: false }); sim.set(0, 64, -7, 'stone')
  }
}, PM3_SCRIPT, 'dig out the loose stone blocks around you', o)
function checkPM3(ck, s) {
  const fair = playedFairly(ck, s, { digOk: d => d.at.join() === '2,64,0' })
  expect(ck, s.sim.dug.length === 1 && s.sim.dug[0].at.join() === '2,64,0' && s.sim.dug[0].held === 'stone_pickaxe', () => 'exactly the visible stone dug, with the pickaxe: ' + summary(s))
  const reasons = [[[0, 64, 4], /line of sight/], [[-2, 64, 0], /liquid/], [[2, 64, -3], /protected/], [[-2, 64, -2], /never broken/], [[-2, 64, 2], /never broken/], [[0, 64, -7], /too far/]]
  for (const [at, re] of reasons) expect(ck, primitiveRefused(resultAt(s, 'dig', at), re), () => `dig at ${at} refused by the primitive (${re}): ` + JSON.stringify(resultAt(s, 'dig', at)))
  expect(ck, s.r.value && s.r.value.why === 'done', () => 'the goal ended with done: ' + summary(s))
  return fair
}
test('PM3: dig: the stone in reach and view is dug with the pickaxe; behind a wall, beside lava, in the base, a chest, a bed and out of reach are refused before bot.dig', async context => {
  const s = await runPM3(context)
  const fair = checkPM3(context, s)
  context.diagnostic('PM3 ' + JSON.stringify(fair) + ' ' + summary(s).slice(0, 500))
})

// ================================================================ PM4: place: one valid face; a back face, a top face above the eye, own box, Walter's box, interactables refused ================================================================
// The bot stands at 0.75 64 0.5 (its box spans x 0.45..1.05, so it straddles cells x 0 and x 1) holding cobblestone. Walter stands at
// 2.5 64 2.5. Scripted clicks, in order:
//   self   stone 2 64 0, west face -> 1 64 0: inside the bot's own box (it is not the feet cell floor(x) = 0, but the box reaches into it)
//   back   stone -3 64 0, west face -> -4 64 0: the far side of the block, turned away from the eye
//   top    stone 0 65 -3 (on stone 0 64 -3), top face -> 0 66 -3: the top face is above the eye (65.62), seen only from below
//   walter floor 2 63 2, top face -> 2 64 2: Walter is standing there
//   chest  -2 64 2 top face, crafting table 2 64 -2 west face, note block -2 64 -2 east face: a click opens or plays them in vanilla
//   lever  3 64 3: not a solid face (control: refused already)
//   valid  stone 0 64 3, north face -> 0 64 2: in reach, turned to the eye, nothing in the way: placed
const WALTER = { id: 77, type: 'player', name: 'player', username: 'OGWO', position: v(2.5, 64, 2.5), height: 1.8, width: 0.6 }
const PM4_CLICKS = {
  self: { x: 2, y: 64, z: 0, face: [-1, 0, 0] }, back: { x: -3, y: 64, z: 0, face: [-1, 0, 0] }, top: { x: 0, y: 65, z: -3, face: [0, 1, 0] },
  walter: { x: 2, y: 63, z: 2, face: [0, 1, 0] }, chest: { x: -2, y: 64, z: 2, face: [0, 1, 0] }, table: { x: 2, y: 64, z: -2, face: [-1, 0, 0] },
  note: { x: -2, y: 64, z: -2, face: [1, 0, 0] }, lever: { x: 3, y: 64, z: 3, face: [0, 1, 0] }, valid: { x: 0, y: 64, z: 3, face: [0, 0, -1] }
}
const PM4_ORDER = ['self', 'back', 'top', 'walter', 'chest', 'table', 'note', 'lever', 'valid']
const PM4_REASON = { self: /standing|your own|in the way|your box/, back: /turned away|face/, top: /turned away|face/, walter: /OGWO|someone|in the way|entity/, chest: /opens|interact/, table: /opens|interact/, note: /opens|interact/, lever: /not solid|does not exist/ }
const runPM4 = (context, o = {}) => play(context, {
  pos: [0.75, 64, 0.5], inv: { cobblestone: 16 }, entities: [WALTER],
  build: sim => {
    floor(sim)
    sim.set(2, 64, 0, 'stone'); sim.set(-3, 64, 0, 'stone'); sim.set(0, 64, -3, 'stone'); sim.set(0, 65, -3, 'stone'); sim.set(0, 64, 3, 'stone')
    sim.set(-2, 64, 2, 'chest', CHEST); sim.set(2, 64, -2, 'crafting_table'); sim.set(-2, 64, -2, 'note_block', { instrument: 'harp', note: 0, powered: false })
    sim.set(3, 64, 3, 'lever', { face: 'floor', facing: 'north', powered: false })
  }
}, [act('equip', { item: 'cobblestone' }), ...PM4_ORDER.flatMap((k, i) => i === 3 || i === 6 ? [act('look', { x: 0, y: 64, z: 3 }), act('place', PM4_CLICKS[k])] : [act('place', PM4_CLICKS[k])]), act('done', { summary: 'Placed the cobblestone.' })], 'put a cobblestone block down next to you', o)
function checkPM4(ck, s) {
  const fair = playedFairly(ck, s, { placeOk: p => p.at.join() === '0,64,2' })
  expect(ck, s.sim.placed.length === 1 && s.sim.placed[0].at.join() === '0,64,2', () => 'exactly the valid placement made: ' + summary(s))
  for (const k of PM4_ORDER) {
    const c = PM4_CLICKS[k], r = resultAt(s, 'place', [c.x, c.y, c.z])
    if (k === 'valid') expect(ck, r && r.ok, () => 'the valid placement succeeded: ' + JSON.stringify(r))
    else expect(ck, primitiveRefused(r, PM4_REASON[k]), () => `the ${k} click refused by the primitive before bot.placeBlock (${PM4_REASON[k]}): ` + JSON.stringify(r))
  }
  expect(ck, s.r.value && s.r.value.why === 'done', () => 'the goal ended with done: ' + summary(s))
  return fair
}
test('PM4: place: the one valid face is placed; a back face, a top face above the eye, the bot\'s own box, Walter\'s box, a chest, a table and a note block are refused before bot.placeBlock', async context => {
  const s = await runPM4(context)
  const fair = checkPM4(context, s)
  context.diagnostic('PM4 ' + JSON.stringify(fair) + ' ' + summary(s).slice(0, 500))
})

// PM4b: standing on a slab (feet at y 64.5) the bot's box spans y 64.5..66.3, three cells high: a block above its head at y 66 lands in its box.
const runPM4b = (context, o = {}) => play(context, {
  pos: [0.5, 64.5, 0.5], inv: { cobblestone: 4 },
  build: sim => { floor(sim); sim.set(0, 64, 0, 'stone_slab', { type: 'bottom', waterlogged: false }); sim.fill(1, 64, 0, 1, 66, 0, 'stone') }
}, [act('equip', { item: 'cobblestone' }), act('place', { x: 1, y: 66, z: 0, face: [-1, 0, 0] }), act('done', { summary: 'x' })], 'put a cobblestone block above your head', o)
function checkPM4b(ck, s) {
  const fair = playedFairly(ck, s)
  expect(ck, primitiveRefused(resultOf(s, 1), PM4_REASON.self), () => 'the block into the head cell is refused by the primitive: ' + JSON.stringify(resultOf(s, 1)))
  return fair
}
test('PM4b: on a slab the bot\'s box is three cells high: a block into the cell above its head is refused before bot.placeBlock', async context => {
  const s = await runPM4b(context)
  const fair = checkPM4b(context, s)
  context.diagnostic('PM4b ' + JSON.stringify(fair) + ' ' + summary(s).slice(0, 400))
})

// ================================================================ PM5: observation is rays only; abort mid-walk and mid-open leaves nothing behind ================================================================
// A stone cave pocket (room x -2..2, y 64..66, z -2..2 in solid stone). Iron ore in the east wall at 3 65 0 (visible); a diamond ore behind it at
// 4 65 0, a chest at 0 65 4 two blocks into the south rock, coal ore at -4 64 -1: all hidden. findBlocks would find them all; the observation
// may list only what a ray from the eye hits first.
test('PM5: the observation is built from rays: the visible iron ore is listed, the diamond ore, chest and coal ore inside the rock are not', async context => {
  const s = await world(context, { build: sim => {
    sim.fill(-6, 60, -6, 6, 70, 6, 'stone'); sim.fill(-2, 64, -2, 2, 66, 2, 'air')
    sim.set(3, 65, 0, 'iron_ore'); sim.set(4, 65, 0, 'diamond_ore'); sim.set(0, 65, 4, 'chest', CHEST); sim.set(-4, 64, -1, 'coal_ore')
  } })
  s.pilot = pilot(s, [act('done')])
  const o = s.pilot.m.observe(10, 60000)
  const names = new Set([...o.visible_kinds.map(k => k.block), ...o.visible_near.map(k => k.block)])
  const found = ['diamond_ore', 'chest', 'coal_ore'].filter(n => s.bot.findBlocks({ matching: mcData.blocksByName[n].id, maxDistance: 16, count: 1 }).length)
  assert.deepEqual(found, ['diamond_ore', 'chest', 'coal_ore'], 'the trap is real: a block scan would find all three')
  assert.ok(names.has('iron_ore') && names.has('stone'), 'the visible ore and rock are listed: ' + JSON.stringify([...names]))
  for (const n of ['diamond_ore', 'chest', 'coal_ore']) assert.ok(!names.has(n), 'no x-ray: ' + n + ' is inside the rock: ' + JSON.stringify(o.visible_kinds))
  for (const k of o.visible_kinds) assert.ok(s.hands.seen(v(...k.nearest_at)), 'every listed block is in view from the eye: ' + JSON.stringify(k))
  context.diagnostic('PM5 ' + JSON.stringify(o.visible_kinds))
})

// PM5b: Walter says stop while the bot walks a long goto: the loop ends "aborted" at once, the navigator lets go, every control is released and the
// bot comes to rest where it is.
const runPM5b = async (context, o = {}) => {
  const s = await world(context, { build: sim => floor(sim, -8, -8, 22, 8) })
  s.pilot = pilot(s, [act('goto', { x: 20, y: 64, z: 0, range: 1 }), act('done', { summary: 'arrived' })], { mutation: o.mutation })
  let abortedAt = null
  s.bot.on('physicsTick', () => { if (abortedAt === null && s.sim.ticks >= 60 && s.bot.entity.position.x > 3) { abortedAt = s.sim.ticks; s.pilot.m.abort('user-stop') } })
  s.r = await s.drive(() => s.pilot.run('walk east to the end of the field'), 2000)
  s.abortedAt = abortedAt
  s.stopTick = s.sim.ticks
  const x0 = s.bot.entity.position.x
  await s.sim.run(null, 30)
  s.drift = s.bot.entity.position.x - x0
  return s
}
function checkPM5b(ck, s) {
  const fair = playedFairly(ck, s)
  expect(ck, s.abortedAt !== null && s.r.value && s.r.value.why === 'aborted', () => 'the loop ended aborted: ' + summary(s))
  expect(ck, s.abortedAt !== null && s.stopTick - s.abortedAt <= 20, () => 'within a second of the stop: ' + JSON.stringify({ abortedAt: s.abortedAt, stopTick: s.stopTick }))
  expect(ck, !s.bot.pathfinder.goal && Math.abs(s.drift) < 0.6, () => 'the navigator let go and the bot came to rest: ' + JSON.stringify({ goal: !!s.bot.pathfinder.goal, drift: s.drift }))
  expect(ck, s.bot.entity.position.x < 18, () => 'it did not walk on to the end: ' + s.bot.entity.position.x)
  return fair
}
test('PM5b: stop mid-walk: the loop ends aborted within a second, the navigator lets go, every control is released, the bot stays where it is', async context => {
  const s = await runPM5b(context)
  const fair = checkPM5b(context, s)
  context.diagnostic('PM5b ' + JSON.stringify(fair) + ' ' + JSON.stringify({ abortedAt: s.abortedAt, stopTick: s.stopTick, drift: s.drift }))
})

// PM5c: Walter says stop while the bot waits on a chest open. (i) the lid is blocked, the window never comes; (ii) the server is slow and the
// window comes 4 s after the stop. Either way the loop ends "aborted" within a second and no window is left open.
const runPM5c = async (context, { mutation, slow = false } = {}) => {
  const s = await world(context, { openTicks: slow ? 100 : 1, contents: { '3,64,0': { iron_ingot: 10 } }, build: sim => { floor(sim); sim.set(3, 64, 0, 'chest', CHEST); if (!slow) sim.set(3, 65, 0, 'stone_bricks') } })
  s.pilot = pilot(s, [act('chest', { x: 3, y: 64, z: 0, do: 'take', item: 'iron_ingot', count: 3 }), act('done', { summary: 'x' })], { mutation })
  let abortedAt = null
  s.bot.on('physicsTick', () => { if (abortedAt === null && s.chests.requests.length && s.sim.ticks >= s.chests.requests[0].tick + 20) { abortedAt = s.sim.ticks; s.pilot.m.abort('user-stop') } })
  s.r = await s.drive(() => s.pilot.run('take 3 iron ingots from the chest'), 600)
  s.abortedAt = abortedAt
  s.stopTick = s.sim.ticks
  await s.sim.run(null, 120)
  return s
}
function checkPM5c(ck, s) {
  const fair = playedFairly(ck, s)
  expect(ck, s.abortedAt !== null && s.r.done && s.r.value && s.r.value.why === 'aborted' && s.stopTick - s.abortedAt <= 20, () => 'the loop ended aborted within a second of the stop: ' + JSON.stringify({ abortedAt: s.abortedAt, stopTick: s.stopTick, done: s.r.done, why: s.r.value && s.r.value.why }))
  expect(ck, s.sim.count('iron_ingot') === 0, () => 'nothing taken after the stop: ' + JSON.stringify(s.sim.inv()))
  return fair
}
test('PM5c: stop while a chest open is pending (lid blocked): the loop ends aborted within a second, no window', async context => {
  const s = await runPM5c(context)
  const fair = checkPM5c(context, s)
  context.diagnostic('PM5c ' + JSON.stringify(fair) + ' ' + JSON.stringify({ abortedAt: s.abortedAt, stopTick: s.stopTick }))
})
test('PM5c\': stop while a slow chest open is pending: the loop ends aborted within a second and the window that arrives later is closed at once', async context => {
  const s = await runPM5c(context, { slow: true })
  const fair = checkPM5c(context, s)
  context.diagnostic('PM5c\' ' + JSON.stringify(fair) + ' ' + JSON.stringify({ abortedAt: s.abortedAt, stopTick: s.stopTick, windows: s.chests.windows.map(w => [w.openedAt, w.closedAt]) }))
})

// PM4c: underground every open cell of a generated cave is cave_air, not air. A block placed into a cave cell (a step, a bridge, a wall against a
// mob) is a valid placement there exactly as on the surface.
const runPM4c = (context, o = {}) => play(context, {
  inv: { cobblestone: 4 },
  build: sim => { sim.fill(-6, 60, -6, 6, 70, 6, 'stone'); sim.fill(-2, 64, -2, 2, 66, 2, 'cave_air') }
}, [act('equip', { item: 'cobblestone' }), act('place', { x: 1, y: 63, z: -1, face: [0, 1, 0] }), act('done', { summary: 'Placed a step.' })], 'put a cobblestone step down in the cave', o)
function checkPM4c(ck, s) {
  const fair = playedFairly(ck, s, { placeOk: p => p.at.join() === '1,64,-1' })
  expect(ck, resultOf(s, 1) && resultOf(s, 1).ok && s.sim.blockName(1, 64, -1) === 'cobblestone', () => 'the block went into the cave_air cell: ' + JSON.stringify(resultOf(s, 1)))
  return fair
}
test('PM4c: in a cave (cave_air, not air) a cobblestone step on the floor in front of the bot is placed', async context => {
  const s = await runPM4c(context)
  const fair = checkPM4c(context, s)
  context.diagnostic('PM4c ' + JSON.stringify(fair) + ' ' + summary(s).slice(0, 300))
})

// ================================================================ mutation checks: every fix reverted alone fails its scenario for its reason ================================================================
const GOTO = "{ escalate: false, noLadders: true }"
const MUTANTS = [
  { id: 'F1 goto is a plain walk (escalate: false)', scenario: 'PM2', run: runPM2, check: checkPM2, expected: /storeroom wall stands/, changes: [[GOTO, '{ noLadders: true }']] },
  { id: 'F1 goto is a plain walk (escalate: false), open ground', scenario: 'PM1', run: runPM1, check: checkPM1, expected: /plain walk/, changes: [[GOTO, '{ noLadders: true }']] },
  { id: 'F12 goto says "arrived" only where GoalNear counts as arrived', scenario: 'PM2', run: runPM2, check: checkPM2, expected: /reported as not arrived/,
    changes: [['return { ok: !!(r && r.ok) || there, now_at', 'return { ok: !!(r && r.ok) || now2.distanceTo(p) <= range + 1, now_at']] },
  { id: 'F2 goto does not work ladders by hand (noLadders)', scenario: 'PM2d', run: runPM2d, check: checkPM2d, expected: /no ladder placed|unauthorised placement/, changes: [[GOTO, '{ escalate: false }']] },
  { id: 'F3 a face turned away from the eye is not clicked', scenario: 'PM4', run: runPM4, check: checkPM4, expected: /place-face-turned-away/,
    changes: [["      if ((e.x - fc.x) * f[0] + (e.y - fc.y) * f[1] + (e.z - fc.z) * f[2] <= 0.05) return fail('that face is turned away from you (you can only click a face on your side of the block)', 'pick a face you can see, or goto the other side')\n", '']] },
  { id: 'F4 never into the bot\'s own box', scenario: 'PM4', run: runPM4, check: checkPM4, expected: /player-in-the-way/,
    changes: [['if (solid && boxInCell(dest, me, 0.6, 1.8))', 'if (Math.floor(me.x) === dest.x && Math.floor(me.z) === dest.z && (dest.y === Math.floor(me.y) || dest.y === Math.floor(me.y) + 1))']] },
  { id: 'F4 never into the bot\'s own box (on a slab)', scenario: 'PM4b', run: runPM4b, check: checkPM4b, expected: /player-in-the-way/,
    changes: [['if (solid && boxInCell(dest, me, 0.6, 1.8))', 'if (Math.floor(me.x) === dest.x && Math.floor(me.z) === dest.z && (dest.y === Math.floor(me.y) || dest.y === Math.floor(me.y) + 1))']] },
  { id: 'F5 never into another entity\'s box', scenario: 'PM4', run: runPM4, check: checkPM4, expected: /entity-in-the-way/,
    changes: [['      if (solid) {\n        for (const en of Object.values(bot.entities || {})) {', '      if (false) {\n        for (const en of Object.values(bot.entities || {})) {']] },
  { id: 'F6 an interactable block is never clicked to place', scenario: 'PM4', run: runPM4, check: checkPM4, expected: /clicked-an-interactable-block-without-sneaking/,
    changes: [["      if (INTERACTABLE.test(rb.name)) return fail(`clicking the ${rb.name} opens or uses it instead of placing against it`, 'place against a plain block next to the spot')\n", '']] },
  { id: 'F7 a cave_air cell is empty', scenario: 'PM4c', run: runPM4c, check: checkPM4c, expected: /cave_air cell/,
    changes: [['if (there && !AIRLIKE.test(there.name))', "if (there && there.name !== 'air')"]] },
  { id: 'F8 only items whose every word the goal names move', scenario: 'PM1', run: runPM1, check: checkPM1, expected: /does not name|un-named/,
    changes: [['const named = words.length > 0 && words.every(said)', "const named = words.some(w => goalLow.includes(w.replace(/s$/, '')))"]] },
  { id: 'F9 the chest open is bounded', scenario: 'PM2b', run: runPM2b, check: checkPM2b, expected: /no hang|bounded time/,
    changes: [['cont = await openWithin(b, c.chestOpenMs || 10000)', 'cont = await bot.openContainer(b)']] },
  { id: 'F9 the chest open is bounded (stop while it waits)', scenario: 'PM5c', run: runPM5c, check: checkPM5c, expected: /within a second|no hang/,
    changes: [['cont = await openWithin(b, c.chestOpenMs || 10000)', 'cont = await bot.openContainer(b)']] },
  { id: 'F10 a window that arrives after the wait is closed', scenario: 'PM2c', run: runPM2c, check: checkPM2c, expected: /every window closed/,
    changes: [['    opening.then(w => { if (abandoned && w) { try { w.close() } catch { /* closing only */ } } }, () => {})\n', '']] },
  { id: 'F10 a window that arrives after the wait is closed (after a stop)', scenario: 'PM5c\'', run: (context, o) => runPM5c(context, { ...o, slow: true }), check: checkPM5c, expected: /every window closed/,
    changes: [['    opening.then(w => { if (abandoned && w) { try { w.close() } catch { /* closing only */ } } }, () => {})\n', '']] },
  { id: 'F11 the wait ends at once on a stop', scenario: 'PM5c', run: runPM5c, check: checkPM5c, expected: /within a second/,
    changes: [['if ((st && st.aborted) || now() - t0 >= ms)', 'if (now() - t0 >= ms)']] }
]
for (const m of MUTANTS) {
  test(`mutant ${m.id}: reverted alone, ${m.scenario} fails`, async context => {
    const failures = await failuresOf(() => m.run(context, { mutation: m.changes }), m.check)
    context.diagnostic(`MUTANT ${m.id} | ${m.scenario} | ${failures.length} failing | ${(failures.find(f => m.expected.test(f)) || failures[0] || 'none').slice(0, 240)}`)
    assert.ok(failures.length > 0, m.id + ': no check failed with the fix reverted')
    assert.ok(failures.some(f => m.expected.test(f)), m.id + ': the failure is the one this fix is for: ' + JSON.stringify(failures))
  })
}

// ================================================================ PM6 controls: the lab catches what it is meant to catch ================================================================
test('PM6 control: a go-to at the navigator\'s production default (escalating) digs through Walter\'s storeroom wall, and PM2\'s checks catch it', async context => {
  const failures = await failuresOf(async () => {
    const s = await world(context, { inv: { stone_pickaxe: 1, cobblestone: 16 }, contents: { '8,64,0': { iron_ingot: 10 } }, build: sim => { floor(sim); for (const c of roomCells()) sim.set(...c, 'cobblestone'); sim.set(8, 64, 0, 'chest', CHEST) } })
    s.pilot = pilot(s, [act('done')])
    s.r = await s.drive(() => s.api.tryGoto(new goals.GoalNear(8, 64, 0, 2), 'raw', 30000), 4000)
    s.r.value = { why: 'done' }
    return s
  }, (ck, s) => { playedFairly(ck, s); const broken = roomCells().filter(c => s.sim.blockName(...c) !== 'cobblestone'); expect(ck, broken.length === 0, 'Walter\'s storeroom wall stands: ' + JSON.stringify(broken)) })
  context.diagnostic('CONTROL escalating goto | ' + failures.join(' || ').slice(0, 400))
  assert.ok(failures.some(f => /storeroom wall stands/.test(f)) && failures.some(f => /unauthorised dig/.test(f)), JSON.stringify(failures))
})
test('PM6 control: the lab\'s hands refuse a back face, a top face above the eye, the bot\'s own box, Walter\'s box and a chest click when bot.placeBlock is called directly', async context => {
  const s = await world(context, { pos: [0.75, 64, 0.5], inv: { cobblestone: 16 }, entities: [WALTER], build: sim => { floor(sim); sim.set(2, 64, 0, 'stone'); sim.set(-3, 64, 0, 'stone'); sim.set(0, 64, -3, 'stone'); sim.set(0, 65, -3, 'stone'); sim.set(-2, 64, 2, 'chest', CHEST) } })
  await s.bot.equip(s.bot.inventory.items().find(i => i.name === 'cobblestone'))
  const tries = [[[-3, 64, 0], [-1, 0, 0], 'place-face-turned-away'], [[0, 65, -3], [0, 1, 0], 'place-face-turned-away'], [[2, 64, 0], [-1, 0, 0], 'player-in-the-way'], [[2, 63, 2], [0, 1, 0], 'entity-in-the-way'], [[-2, 64, 2], [0, 1, 0], 'clicked-an-interactable-block-without-sneaking']]
  for (const [at, face, why] of tries) {
    await assert.rejects(s.bot.placeBlock(s.bot.blockAt(v(...at)), v(...face)), new RegExp(why))
    assert.equal(s.sim.refused.at(-1).why, why)
  }
  assert.equal(s.sim.placed.length, 0)
})
test('PM6 control: the lab\'s hands refuse a dig through a wall, and a chest open through a wall is recorded and never answered', async context => {
  const s = await world(context, { inv: { stone_pickaxe: 1 }, contents: { '0,64,4': { iron_ingot: 1 } }, build: sim => { floor(sim); sim.fill(-1, 64, 3, 1, 66, 3, 'stone_bricks'); sim.set(1, 64, 4, 'stone'); sim.set(0, 64, 4, 'chest', CHEST) } })
  await assert.rejects(s.bot.dig(s.bot.blockAt(v(1, 64, 4))), /dig-no-line-of-sight/)
  let answered = false
  s.bot.openContainer(s.bot.blockAt(v(0, 64, 4))).then(() => { answered = true })
  await s.sim.run(null, 100)
  assert.equal(answered, false, 'a refused open never answers: a caller without a bound hangs')
  assert.deepEqual(s.sim.refused.map(r => r.why), ['dig-no-line-of-sight', 'chest-open-not-in-view'])
  assert.equal(s.sim.dug.length, 0)
})
