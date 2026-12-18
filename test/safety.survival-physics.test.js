'use strict'
// brain/safety survival (runtime.js, entomb.js, shelter.js, creeper.js, health.js, reach.js, assess.js) on REAL mineflayer-pathfinder, REAL
// prismarine-physics and REAL prismarine-block blocks (tools/ladderlab/world over test/nav.helpers makeSim): offline, virtual time, no server. The
// production runtime is installed as brain/safety/index.js installs it (the real brain/scheduler.js Scheduler, brain/safehand, brain/los canSee, a
// waypoints file, a state file, protectedCells) over the production Navigator attached at its default `escalate: true` (a go-to the plain planner
// cannot solve digs, bridges and pillars). The runtime's own timer is replaced by a scan every 6 physics ticks (its scanMs, 300 ms).
//
// Model rules (a breach is refused and recorded in sim.refused; playedFairly fails on any):
//   dig      the eye (feet + 1.62) within 4.5 of the block's centre; a ray from the eye to the block's centre or a point 0.4 in from a face meets this
//            block first (no digging through blocks); vanilla dig time (tool speed / hardness / 30, or / 100 without the right tool; 5x slower in
//            the air); Walter's cells (`protect`) are never to be dug.
//   place    the clicked face of a solid, non-air block within 4.5 of the eye, turned toward the eye ((eye - face centre) . face > 0.05), a clear ray
//            from the eye to the face; never a solid block into the player's 0.6 x 1.8 x 0.6 box (the server refuses it); never against a block
//            that opens (chest, door, crafting table ...) without sneaking.
//   body     health 20, vanilla FoodData: exhaustion 4 = one saturation point, then one food point; natural regen 1 hp per 80 ticks at food >= 18
//            (6 exhaustion each), fast regen at food 20 with saturation; eating takes 32 ticks; rotten flesh +4 food, 0.8 saturation and Hunger
//            (0.005 exhaustion a tick, 30 s); 10 ticks of hurt immunity; fall damage = fall distance - 3; lava kills (recorded).
//   mobs     zombie (0.115 b/t, 3 damage every 20 ticks when the boxes are within 0.828 and it sees the bot eye to eye), skeleton (sees the bot
//            within 16: draws 20 ticks, 3 damage, rests 40; walks closer while it cannot see), creeper (0.137 b/t; SwellGoal: starts with the
//            bot within 3.0 and in sight, +1 a tick while within 7 and in sight, -1 otherwise; at 30 it explodes: power 3, vanilla exposure rays,
//            damage ((i * i + i) / 2) * 7 * 6 + 1 with i = (1 - d / 6) * exposure). They walk a grid BFS (no lava, no drops > 3, no walls, no doors).
//   fairness every physics tick on the ground moves under 0.35 blocks, airborne under 0.52; no dig or placement unless the scenario allows it
//            (its own entomb shell); never in lava; never a fall of more than 3; never a movement key with a lava bucket selected.
// NOT modelled (unproven on a live server): armor, knockback, mobs pushing the player, mob jumping AI beyond a 1-block step, creeper block
// damage, skeleton strafing, arrows as projectiles (a hit is a clear eye-to-eye ray), sprint exhaustion, the combat reflex (brain/combat: these
// scenarios run without it), server latency and packet ordering, chunk loading.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const Module = require('node:module')
const { rig, Vec3, mcData, Block } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const { Scheduler, PRIORITY } = require('../brain/scheduler')
const makeSafehand = require('../brain/safehand')
const losLib = require('../brain/los')
const { goals } = require('mineflayer-pathfinder')

const REACH = 4.5
const key = (p) => `${p.x},${p.y},${p.z}`
const V = (x, y, z) => new Vec3(x, y, z)

// ---------------------------------------------------------------- mutants ----------------------------------------------------------------

// Load `entry` with production files changed: mutations = { '../brain/x/file': [[from, to], ...] }. The mutated files are compiled from their
// changed text and every module between them and `entry` (`reload`) is compiled fresh against them; the require cache is restored afterwards.
function loadMutated(entry, mutations, reload = []) {
  const saved = new Map()
  const remember = (file) => { if (!saved.has(file)) saved.set(file, require.cache[file]) }
  try {
    for (const [rel, changes] of Object.entries(mutations)) {
      const file = require.resolve(rel)
      let source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
      for (const [a, b] of changes) {
        assert.ok(source.includes(a), `the mutation target is still in ${rel}: ${a}`)
        source = source.split(a).join(b)
      }
      remember(file)
      const copy = new Module(file, module)
      copy.filename = file
      copy.paths = Module._nodeModulePaths(path.dirname(file))
      copy._compile(source, file)
      copy.loaded = true
      require.cache[file] = copy
    }
    const mutated = new Set(Object.keys(mutations).map(rel => require.resolve(rel)))
    for (const rel of [...reload, entry]) { const file = require.resolve(rel); if (mutated.has(file)) continue; remember(file); delete require.cache[file] }
    return require(entry)
  } finally {
    for (const [file, mod] of saved) { if (mod) require.cache[file] = mod; else delete require.cache[file] }
  }
}
const SAFETY = ['../brain/safety/reach', '../brain/safety/health', '../brain/safety/creeper', '../brain/safety/assess', '../brain/safety/shelter', '../brain/safety/entomb']
const runtimeWith = (mutations) => loadMutated('../brain/safety/runtime', mutations, SAFETY)

// An expectation. `ck` is the test context (a failure is an assertion; under LAB_SOFT=1, the baseline run on unmodified production code, it is
// reported and the scenario goes on, so one run lists every failure) or a collector { soft: [] } (the mutant tests: every failure is kept)
function expect(ck, ok, message) {
  if (ok) return
  const text = typeof message === 'function' ? message() : message
  if (ck && Array.isArray(ck.soft)) ck.soft.push(text)
  else if (process.env.LAB_SOFT && ck && ck.diagnostic) ck.diagnostic('BASELINE FAIL ' + text)
  else assert.fail(text)
}
async function failuresOf(run, check) {
  const ck = { soft: [], diagnostic() {} }
  try { await check(ck, await run()) } catch (e) { ck.soft.push('threw: ' + String(e && e.message).split('\n')[0].slice(0, 300)) }
  return ck.soft
}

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
    steps.push({ tick: sim.ticks, distance: Math.hypot(here.x - last.x, here.z - last.z), recentred: idle && (snapped(here.x, last.x) || snapped(here.z, last.z)), airborne: !!bot.controlState.jump || !bot.entity.onGround, at: here.clone() })
    last = here.clone()
  })
  return steps
}

// every dig and place allowed by `digOk` / `placeOk` (default: none), nothing refused, never a dig of Walter's cells, no lava, no fall > 3, every tick a
// physics step. Returns the scenario's physics metrics.
function playedFairly(ck, w, { digOk = () => false, placeOk = () => false } = {}) {
  const { sim, steps, body } = w
  expect(ck, sim.dug.every(d => !d.walter), () => 'never a dig of Walter\'s cells: ' + JSON.stringify(sim.dug.filter(d => d.walter)))
  expect(ck, sim.dug.every(digOk), () => 'no unauthorised dig: ' + JSON.stringify(sim.dug.filter(d => !digOk(d)).slice(0, 4)))
  expect(ck, sim.placed.every(placeOk), () => 'no unauthorised placement: ' + JSON.stringify(sim.placed.filter(p => !placeOk(p)).slice(0, 4)))
  expect(ck, sim.refused.length === 0, () => 'nothing refused (reach, line of sight, a face turned away, the player\'s own box, digging through blocks): ' + JSON.stringify(sim.refused.slice(0, 4)))
  expect(ck, body.lava.length === 0, () => 'never in lava: ' + JSON.stringify(body.lava.slice(0, 3)))
  expect(ck, body.falls.every(f => f.dist <= 3), () => 'no fall of more than 3: ' + JSON.stringify(body.falls.filter(f => f.dist > 3)))
  expect(ck, body.lavaMoves.length === 0, () => 'no movement key with a lava bucket selected: ' + JSON.stringify(body.lavaMoves.slice(0, 3)))
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  const bad = physics.filter(step => step.distance >= (step.airborne ? 0.52 : 0.35))
  expect(ck, bad.length === 0, () => 'no teleport: ' + JSON.stringify(bad.slice(0, 3)))
  expect(ck, snaps.every(step => step.distance < 0.85), () => 'recentring snaps under 0.85: ' + JSON.stringify(snaps.slice(0, 3)))
  return { ticks: steps.length, walked: +moved.reduce((s, x) => s + x.distance, 0).toFixed(1), maxPhysicsStep: +Math.max(0, ...physics.map(s => s.distance)).toFixed(3), snaps: snaps.length,
    digs: sim.dug.length, places: sim.placed.length, maxPlaceReach: +Math.max(0, ...sim.placed.map(p => p.d)).toFixed(2), maxDigReach: +Math.max(0, ...sim.dug.map(d => d.d)).toFixed(2), damage: +body.damage.toFixed(1), deaths: body.deaths.length }
}
function tmpDir(context, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

// ---------------------------------------------------------------- reach and sight, digging and placing ----------------------------------------------------------------

const fullCube = (b) => !!b && b.shapes && b.shapes.length === 1 && b.shapes[0].join() === '0,0,0,1,1,1'
const INTERACTABLE = /(chest|barrel|furnace|smoker|crafting_table|_door|_trapdoor|_fence_gate|_bed|lever|_button|anvil|hopper|dispenser|dropper|enchanting_table|brewing_stand|shulker_box)$/
const TOOL_SPEED = { wooden: 2, stone: 4, iron: 6, golden: 12, diamond: 8, netherite: 9 }
function installRules(sim, bot, protect) {
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const refuse = (why, extra = {}) => { sim.refused.push({ tick: sim.ticks, why, ...extra }); throw new Error('refused: ' + why) }
  const hitsFirst = (to, cell) => {
    const from = eye(), d = to.minus(from), len = d.norm()
    const hit = bot.world.raycast(from, d.scaled(1 / len), len + 0.01)
    return !!hit && key(hit.position) === key(cell)
  }
  const reaches = (to, cell) => {
    const from = eye(), d = to.minus(from), len = d.norm()
    const hit = bot.world.raycast(from, d.scaled(1 / len), len + 0.01)
    return !hit || key(hit.position) === key(cell)
  }
  // ---- dig ----
  const blockPoints = (p) => { const c = p.offset(0.5, 0.5, 0.5); return [c, ...[[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].map(([x, y, z]) => c.offset(x * 0.4, y * 0.4, z * 0.4))] }
  bot.canDigBlock = (b) => !!b && b.name !== 'air' && b.name !== 'bedrock' && eye().distanceTo(b.position.offset(0.5, 0.5, 0.5)) <= REACH
  bot.stopDigging = () => {}
  bot.dig = async (b) => {
    if (!b || !b.position) refuse('dig-nothing')
    const at = b.position, live = bot.blockAt(at)
    if (!live || live.boundingBox !== 'block' && live.name === 'air') refuse('dig-air', { at: at.toArray() })
    const d = eye().distanceTo(at.offset(0.5, 0.5, 0.5))
    if (d > REACH) refuse('dig-out-of-reach', { at: at.toArray(), d: +d.toFixed(2) })
    if (!blockPoints(at).some(p => hitsFirst(p, at))) refuse('dig-through-blocks', { at: at.toArray(), eye: eye().toArray().map(v => +v.toFixed(2)) })
    const def = mcData.blocksByName[live.name], hand = bot.heldItem
    const kind = hand && /_(pickaxe|shovel|axe)$/.exec(hand.name), tier = hand && hand.name.split('_')[0]
    const right = kind && def.material && def.material.includes(kind[1])
    const canHarvest = !def.harvestTools || (hand && def.harvestTools[hand.type])
    let speed = right ? (TOOL_SPEED[tier] || 1) : 1
    if (!bot.entity.onGround) speed /= 5
    const per = def.hardness > 0 ? speed / def.hardness / (canHarvest ? 30 : 100) : 1
    const ticks = Math.ceil(1 / per)
    for (let i = 0; i < ticks; i++) await new Promise(r => bot.once('physicsTick', r))
    const d2 = eye().distanceTo(at.offset(0.5, 0.5, 0.5))
    if (d2 > REACH + 0.5) refuse('dig-walked-out-of-reach', { at: at.toArray(), d: +d2.toFixed(2) })
    sim.clear(at.x, at.y, at.z)
    sim.dug.push({ tick: sim.ticks, name: live.name, at: at.toArray(), d: +d.toFixed(2), ticks, hand: hand ? hand.name : null, walter: protect.has(key(at)) })
    if (canHarvest) { const drop = live.name === 'stone' ? 'cobblestone' : live.name === 'deepslate' ? 'cobbled_deepslate' : live.name; if (mcData.itemsByName[drop]) sim.give(drop, 1) }
    bot.emit('blockUpdate', live, bot.blockAt(at))
  }
  // ---- place ----
  const facePoints = (ref, face) => {
    const c = ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5).minus(face.scaled(0.01))
    const axes = face.y !== 0 ? [[1, 0, 0], [0, 0, 1]] : face.x !== 0 ? [[0, 1, 0], [0, 0, 1]] : [[1, 0, 0], [0, 1, 0]]
    const out = [c]
    for (const s of [0.4, -0.4]) for (const a of axes) out.push(c.offset(a[0] * s, a[1] * s, a[2] * s))
    return out
  }
  const aabbOverlapsCell = (c) => {
    const p = bot.entity.position
    return p.x - 0.3 < c.x + 1 && p.x + 0.3 > c.x && p.y < c.y + 1 && p.y + 1.8 > c.y && p.z - 0.3 < c.z + 1 && p.z + 0.3 > c.z
  }
  bot.placeBlock = async (ref, face) => {
    const held = bot.heldItem
    if (!held || held.count <= 0) refuse('nothing-in-hand')
    const live = bot.blockAt(ref.position)
    if (!live || live.boundingBox !== 'block') refuse('clicked-a-non-solid-block', { ref: ref.position.toArray(), name: live && live.name })
    if (INTERACTABLE.test(live.name) && !bot.controlState.sneak) refuse('clicked-an-interactable-without-sneaking', { ref: ref.position.toArray(), name: live.name })
    const target = ref.position.plus(face)
    const there = bot.blockAt(target)
    if (there && there.boundingBox === 'block') refuse('cell-not-empty', { at: target.toArray() })
    const faceC = ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5)
    const e = eye(), d = e.distanceTo(faceC)
    if (d > REACH) refuse('place-out-of-reach', { d: +d.toFixed(2), at: target.toArray() })
    if (e.minus(faceC).dot(face) <= 0.05) refuse('face-turned-away', { ref: ref.position.toArray(), at: target.toArray(), face: face.toArray(), eye: e.toArray().map(v => +v.toFixed(2)) })
    if (!facePoints(ref, face).some(p => reaches(p, ref.position))) refuse('place-no-line-of-sight', { ref: ref.position.toArray(), at: target.toArray(), eye: e.toArray().map(v => +v.toFixed(2)) })
    const name = held.name
    if (!mcData.blocksByName[name]) refuse('not-a-block:' + name)
    if (Block.fromProperties(name, {}, 0).boundingBox !== 'empty' && aabbOverlapsCell(target)) refuse('player-in-the-way', { at: target.toArray(), feet: bot.entity.position.toArray().map(v => +v.toFixed(2)) })
    await new Promise(r => bot.once('physicsTick', r))
    sim.set(target.x, target.y, target.z, name)
    held.count--
    sim.placed.push({ tick: sim.ticks, name, at: target.toArray(), on: live.name, face: face.toArray(), d: +d.toFixed(2) })
    bot.emit('blockUpdate', there, bot.blockAt(target))
  }
}

// ---------------------------------------------------------------- the body: health, food, eating, falls, lava ----------------------------------------------------------------

const MEAL = { bread: [5, 6], cooked_porkchop: [8, 12.8], cooked_beef: [8, 12.8], rotten_flesh: [4, 0.8], apple: [4, 2.4], baked_potato: [5, 6] }
function installBody(sim, bot, { health = 20, food = 20, saturation = 0 } = {}) {
  const body = { damage: 0, hurts: [], deaths: [], eats: [], lava: [], falls: [], lavaMoves: [], saturation, exhaustion: 0, regenTimer: 0, immuneUntil: 0, dead: false }
  bot.health = health; bot.food = food; bot.foodSaturation = saturation
  const HUNGER = mcData.effectsByName.Hunger.id
  bot.entity.effects = {}
  body.hurt = (dmg, source) => {
    if (body.dead || dmg <= 0 || sim.ticks < body.immuneUntil) return false
    body.immuneUntil = sim.ticks + 10
    bot.health = Math.max(0, bot.health - dmg); body.damage += dmg
    body.hurts.push({ tick: sim.ticks, dmg: +dmg.toFixed(1), source, health: +bot.health.toFixed(1), at: bot.entity.position.toArray().map(v => +v.toFixed(2)) })
    bot.emit('entityHurt', bot.entity); bot.emit('health')
    if (bot.health <= 0) { body.dead = true; body.deaths.push({ tick: sim.ticks, source }); bot.clearControlStates(); try { bot.pathfinder.setGoal(null) } catch {} }
    return true
  }
  const exhaust = (x) => { body.exhaustion += x }
  let fallTop = null
  bot.on('physicsTick', () => {
    const p = bot.entity.position
    // lava and a lava bucket in hand while a movement key is down
    const feet = bot.blockAt(p.floored()), head = bot.blockAt(p.offset(0, 1, 0).floored())
    if ((feet && feet.name === 'lava') || (head && head.name === 'lava')) { body.lava.push({ tick: sim.ticks, at: p.toArray() }); body.hurt(4, 'lava') }
    if (bot.heldItem && bot.heldItem.name === 'lava_bucket' && ['forward', 'back', 'left', 'right', 'jump', 'sprint'].some(k => bot.controlState[k])) body.lavaMoves.push({ tick: sim.ticks })
    // falls
    if (!bot.entity.onGround) { if (fallTop == null || p.y > fallTop) fallTop = fallTop == null ? p.y : Math.max(fallTop, p.y) }
    else if (fallTop != null) { const dist = fallTop - p.y; if (dist > 0.6) body.falls.push({ tick: sim.ticks, dist: +dist.toFixed(2) }); if (dist > 3) body.hurt(Math.floor(dist - 3), 'fall'); fallTop = null }
    // vanilla FoodData.tick
    if (bot.entity.effects[HUNGER]) { exhaust(0.005); if (sim.ticks >= bot.entity.effects[HUNGER].until) delete bot.entity.effects[HUNGER] }
    if (body.exhaustion > 4) { body.exhaustion -= 4; if (body.saturation > 0) body.saturation = Math.max(0, body.saturation - 1); else bot.food = Math.max(0, bot.food - 1) }
    bot.foodSaturation = body.saturation
    if (body.dead) return
    if (bot.food >= 20 && body.saturation > 0 && bot.health < 20) {
      if (++body.regenTimer >= 10) { const s = Math.min(body.saturation, 6); bot.health = Math.min(20, bot.health + s / 6); exhaust(s); body.regenTimer = 0; bot.emit('health') }
    } else if (bot.food >= 18 && bot.health < 20) {
      if (++body.regenTimer >= 80) { bot.health = Math.min(20, bot.health + 1); exhaust(6); body.regenTimer = 0; bot.emit('health') }
    } else body.regenTimer = 0
  })
  // eating: 32 ticks with the food in hand, then nutrition and saturation (rotten flesh: Hunger 30 s, 80 % of the time; the lab always gives it)
  bot.consume = async () => {
    const it = bot.heldItem
    if (!it || !MEAL[it.name]) throw new Error('consume: not holding food')
    if (bot.food >= 20) throw new Error('consume: not hungry')
    bot.usingHeldItem = true
    try {
      for (let i = 0; i < 32; i++) { await new Promise(r => bot.once('physicsTick', r)); if (bot.heldItem !== it || body.dead) throw new Error('consume: interrupted') }
    } finally { bot.usingHeldItem = false }
    const [n, s] = MEAL[it.name]
    it.count--
    bot.food = Math.min(20, bot.food + n); body.saturation = Math.min(bot.food, body.saturation + s)
    if (it.name === 'rotten_flesh') bot.entity.effects[HUNGER] = { id: HUNGER, amplifier: 0, duration: 600, until: sim.ticks + 600 }
    body.eats.push({ tick: sim.ticks, name: it.name, food: bot.food, health: +bot.health.toFixed(1) })
  }
  return body
}

// ---------------------------------------------------------------- mobs: grid BFS walkers, a skeleton, a creeper with its fuse ----------------------------------------------------------------

const SPEC = { zombie: { w: 0.6, h: 1.95, speed: 0.115, eye: 1.74, follow: 35 }, skeleton: { w: 0.6, h: 1.99, speed: 0.115, eye: 1.74, follow: 16 }, creeper: { w: 0.6, h: 1.7, speed: 0.137, eye: 1.445, follow: 16 } }
function installMobs(sim, bot, body) {
  let nextId = 500
  const list = new Map(), explosions = [], shots = []
  const keys = mcData.entitiesByName.creeper.metadataKeys
  const SWELL = keys.indexOf('swell_dir')
  const passable = (x, y, z) => { const b = bot.blockAt(V(x, y, z)); return !!b && b.boundingBox === 'empty' && !/lava|water|fire/.test(b.name) }
  const walkable = (x, y, z) => { const f = bot.blockAt(V(x, y - 1, z)); return passable(x, y, z) && passable(x, y + 1, z) && !!f && f.boundingBox === 'block' && !/magma/.test(f.name) }
  function bfs(from, to, max = 2500) {
    const start = key(from), goal = key(to), prev = new Map([[start, null]]), q = [from]
    while (q.length && prev.size < max) {
      const c = q.shift()
      if (key(c) === goal) { const out = []; let k = goal; while (k) { out.unshift(k.split(',').map(Number)); k = prev.get(k) } return out.slice(1).map(a => V(...a)) }
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = c.x + dx, nz = c.z + dz
        let n = null
        if (walkable(nx, c.y, nz)) n = V(nx, c.y, nz)
        else if (walkable(nx, c.y + 1, nz) && passable(c.x, c.y + 2, c.z)) n = V(nx, c.y + 1, nz)
        else for (let d = 1; d <= 3 && passable(nx, c.y, nz) && passable(nx, c.y + 1, nz); d++) { if (!passable(nx, c.y - d, nz)) break; if (walkable(nx, c.y - d, nz)) { n = V(nx, c.y - d, nz); break } }
        if (n && !prev.has(key(n))) { prev.set(key(n), key(c)); q.push(n) }
      }
    }
    return null
  }
  const box = (e) => { const p = e.position, w = e.width / 2; return [p.x - w, p.y, p.z - w, p.x + w, p.y + e.height, p.z + w] }
  const botBox = () => { const p = bot.entity.position; return [p.x - 0.3, p.y, p.z - 0.3, p.x + 0.3, p.y + 1.8, p.z + 0.3] }
  // a clear ray through block collision shapes
  const clear = (a, b) => { const d = b.minus(a), len = d.norm(); if (len < 1e-6) return true; return !bot.world.raycast(a, d.scaled(1 / len), len) }
  const botEye = () => bot.entity.position.offset(0, 1.62, 0)
  const sees = (e) => clear(e.position.offset(0, SPEC[e.name].eye, 0), botEye())
  function spawn(name, at, extra = {}) {
    const s = SPEC[name]
    const e = { id: ++nextId, name, type: 'hostile', displayName: name, position: V(...at), velocity: V(0, 0, 0), height: s.h, width: s.w, metadata: [], swell: 0, maxSwell: 0, path: null, pathAt: -100, draw: 0, rest: 0, lastHit: -100, minDist: Infinity, ...extra }
    if (name === 'creeper') e.metadata[SWELL] = -1
    bot.entities[e.id] = e; list.set(e.id, e)
    return e
  }
  const remove = (e) => { delete bot.entities[e.id]; list.delete(e.id); bot.emit('entityGone', e) }
  function walkToward(e, s) {
    const me = bot.entity.position.floored(), here = e.position.floored()
    if (!e.path || sim.ticks - e.pathAt >= 10) { e.path = bfs(here, me); e.pathAt = sim.ticks }
    if (!e.path || !e.path.length) return
    const n = e.path[0], tx = n.x + 0.5, tz = n.z + 0.5, dx = tx - e.position.x, dz = tz - e.position.z, d = Math.hypot(dx, dz)
    if (d <= s.speed) { e.position = V(tx, n.y, tz); e.path.shift() } else e.position = V(e.position.x + dx / d * s.speed, n.y > e.position.y ? n.y : e.position.y, e.position.z + dz / d * s.speed)
    if (d <= s.speed + 0.3 && n.y < e.position.y) e.position = V(e.position.x, n.y, e.position.z)
  }
  function explode(e) {
    const c = e.position.clone(), d = bot.entity.position.distanceTo(c) / 6
    let exposure = 0, n = 0
    const b = botBox()
    for (let i = 0; i <= 2; i++) for (let j = 0; j <= 2; j++) for (let k = 0; k <= 2; k++) { n++; if (clear(c.offset(0, 0.01, 0), V(b[0] + (b[3] - b[0]) * i / 2, b[1] + (b[4] - b[1]) * j / 2, b[2] + (b[5] - b[2]) * k / 2))) exposure++ }
    exposure /= n
    const impact = d <= 1 ? (1 - d) * exposure : 0
    const dmg = impact > 0 ? Math.floor((impact * impact + impact) / 2 * 7 * 6 + 1) : 0
    explosions.push({ tick: sim.ticks, at: c.toArray().map(v => +v.toFixed(2)), dist: +(d * 6).toFixed(2), exposure: +exposure.toFixed(2), dmg })
    body.immuneUntil = 0
    if (dmg) body.hurt(dmg, 'creeper')
    remove(e)
  }
  bot.on('physicsTick', () => {
    if (body.dead) return
    for (const e of [...list.values()]) {
      if (e.frozen) continue
      const s = SPEC[e.name], me = bot.entity.position
      const dist = e.position.distanceTo(me)
      e.minDist = Math.min(e.minDist, dist)
      const sight = sees(e)
      if (e.name === 'creeper') {
        if (e.swell > 0 || (dist < 3 && sight)) e.swell += (dist <= 7 && sight) ? 1 : -1
        e.swell = Math.max(0, e.swell); e.maxSwell = Math.max(e.maxSwell, e.swell)
        e.metadata[SWELL] = e.swell > 0 && dist <= 7 && sight ? 1 : -1
        if (e.swell >= 30) { explode(e); continue }
        if (e.swell === 0 && dist <= s.follow && dist > 1.2) walkToward(e, s)
      } else if (e.name === 'zombie') {
        const b = box(e), p = botBox(), gap = 0.828
        const inReach = b[0] - gap < p[3] && b[3] + gap > p[0] && b[2] - gap < p[5] && b[5] + gap > p[2] && b[1] < p[4] && b[4] > p[1]
        if (inReach && sight) { if (sim.ticks - e.lastHit >= 20) { e.lastHit = sim.ticks; body.hurt(3, 'zombie') } }
        else if (dist <= s.follow) walkToward(e, s)
      } else if (e.name === 'skeleton') {
        if (sight && dist <= 16) {
          if (e.rest > 0) e.rest--
          else if (++e.draw >= 20) { e.draw = 0; e.rest = 40; shots.push({ tick: sim.ticks, dist: +dist.toFixed(2) }); body.hurt(3, 'skeleton') }
        } else { e.draw = 0; if (dist <= s.follow && !e.still) walkToward(e, s) }
      }
    }
  })
  return { spawn, remove, list, explosions, shots, sees, bfs }
}

// ---------------------------------------------------------------- one bot, the production safety runtime ----------------------------------------------------------------

async function world(context, { pos, bounds, build, inv = {}, health = 20, food = 20, saturation = 0, protect = [], waypoints = null, time = 1000, config = {}, install = null, entomb = null, held = null, mode = 'fight' }) {
  const dir = tmpDir(context, 'safety-phys-')
  const lab = await rig({ make: makeLab, pos, bounds, inv }, sim => build(sim), { config: { escalate: true } })
  context.after(() => lab.close())
  const { sim, bot, nav } = lab
  assert.equal(nav.cfg.escalate, true, 'the production default: a go-to the plain planner cannot solve escalates unless told not to')
  virtualTime(context, sim, bot)
  bot._client = { write() {} }
  bot.time = { timeOfDay: time, day: 3, age: 3 * 24000 + time }
  bot.swingArm = () => {}
  bot.activateItem = () => {}
  bot.deactivateItem = () => {}
  bot.attack = () => {}
  bot.unequip = async () => { bot.heldItem = null; bot.emit('heldItemChanged', null) }
  if (held) await bot.equip(bot.inventory.items().find(i => i.name === held))
  const protectSet = new Set(protect.map(p => Array.isArray(p) ? p.join(',') : key(p)))
  installRules(sim, bot, protectSet)
  const body = installBody(sim, bot, { health, food, saturation })
  const mobs = installMobs(sim, bot, body)
  const steps = stepLog(sim, bot)
  const goalsSet = []
  const setGoal = bot.pathfinder.setGoal.bind(bot.pathfinder)
  bot.pathfinder.setGoal = (g, dyn) => { goalsSet.push({ tick: sim.ticks, kind: g ? (g.constructor && g.constructor.name) : null, canDig: !!(bot.pathfinder.movements && bot.pathfinder.movements.canDig) }); return setGoal(g, dyn) }
  const pathEvents = []
  bot.on('path_update', r => pathEvents.push({ tick: sim.ticks, status: r.status, len: r.path.length, canDig: !!(bot.pathfinder.movements && bot.pathfinder.movements.canDig) }))
  const waypointsFile = path.join(dir, 'waypoints.json')
  fs.writeFileSync(waypointsFile, JSON.stringify(waypoints || {}))
  const entombFile = path.join(dir, 'safety-entomb.json')
  if (entomb) fs.writeFileSync(entombFile, JSON.stringify(entomb))
  const sched = new Scheduler({ graceMs: 100 })
  const said = [], slog = [], logs = []
  const installRt = install || require('../brain/safety/runtime')
  const rt = installRt({
    bot, say: (t) => said.push(`${sim.ticks} ${t}`), goals, scheduler: sched, PRIORITY, safehand: makeSafehand({ bot }),
    stopNav: () => { bot.pathfinder.setGoal(null); bot.clearControlStates() }, canSee: (t) => losLib.canSee(bot, t),
    stateFile: path.join(dir, 'safety-state.json'), waypointsFile, entombFile, lessonsFile: null, tuningFile: null,
    protectedCells: () => (p) => protectSet.has(key(p)), now: () => Date.now(),
    log: (m) => logs.push(`${sim.ticks} ${m}`), slog: (m) => slog.push(`${sim.ticks} ${m}`), config
  })
  rt.setMode(mode)
  const tasks = []
  sched.on('start', t => tasks.push({ tick: sim.ticks, name: t.name }))
  // the runtime's own scan timer (scanMs 300): every 6 physics ticks
  bot.on('physicsTick', () => { if (sim.ticks % 6 === 0 && !body.dead) rt.scan() })
  context.after(() => { try { rt.stop() } catch {} })
  const w = { ...lab, dir, rt, sched, said, slog, logs, body, mobs, steps, goalsSet, pathEvents, tasks, protectSet, entombFile }
  w.run = (pred, maxTicks) => sim.run(() => body.dead || (pred && pred()), maxTicks)
  w.cell = () => bot.entity.position.floored()
  w.health = () => +bot.health.toFixed(1)
  w.tail = (n = 14) => ({ slog: slog.slice(-n), said: said.slice(-n / 2), at: bot.entity.position.toArray().map(v => +v.toFixed(2)), health: w.health(), food: bot.food, refused: sim.refused.slice(0, 3), dug: sim.dug.slice(-4), placed: sim.placed.slice(-4), hurts: body.hurts.slice(-4) })
  return w
}

// ================================================================ S3: emergency entomb in an underground dead end ================================================================
// A rock mass (stone x -26..8, y 58..72, z -6..6) with one tunnel, one block wide and two high (x -22..0, z 0, feet y 64), ending in a dead end at
// x 0 (rock on +x and on both sides, rock overhead). The live trap of Waves 8B / 9D: hurt in a dead end, a hostile coming down the tunnel.
const CAVE = { x0: -30, x1: 12, y0: 54, y1: 76, z0: -10, z1: 10 }
function tunnel(sim, { pocket = false } = {}) {
  sim.fill(-26, 58, -6, 8, 72, 6, 'stone')
  for (let x = -22; x <= 0; x++) { sim.clear(x, 64, 0); sim.clear(x, 65, 0) }
  if (pocket) for (const [x, z] of [[2, 2], [3, 2], [2, 3], [3, 3]]) { sim.clear(x, 64, z); sim.clear(x, 65, z) }   // a sealed cave pocket beside the dead end
}
const OWN_SHELL = (d) => d.at[1] >= 64 && d.at[1] <= 66 && Math.abs(d.at[0]) <= 1 && Math.abs(d.at[2]) <= 1
const shellOk = (p) => OWN_SHELL(p) && /^(cobblestone|stone|dirt)$/.test(p.name)

// S3a: health 6, food 13, bread, a stone pickaxe and cobblestone; standing at x 0.18 in the dead end (where the pathfinder leaves a walk: it calls a
// node reached 0.35 from its centre), a skeleton coming down the tunnel. It must seal (never clicking a face it cannot click, never a block into its
// own box), eat, stay walled while the skeleton outside could shoot it, dig out through its own blocks once the skeleton is gone and it has healed,
// step out, and not wall in again.
async function runS3a(context, install) {
  const w = await world(context, { pos: [0.18, 64, 0.5], bounds: CAVE, build: s => tunnel(s), health: 6, food: 13, inv: { cobblestone: 30, stone_pickaxe: 1, bread: 6, wooden_sword: 1 }, install })
  const sk = w.mobs.spawn('skeleton', [-9.5, 64, 0.5], { still: true })
  const sealed = await w.run(() => w.rt.status().entombed, 600)
  const sealedAt = w.sim.ticks
  // the skeleton stays in the tunnel for 40 s, then wanders off
  let goneAt = null
  await w.run(() => { if (!goneAt && w.sim.ticks - sealedAt >= 800) { goneAt = w.sim.ticks; w.mobs.remove(sk) } return goneAt && !w.rt.status().entombed }, 4000)
  const exitAt = w.sim.ticks, exitCell = w.cell()
  const slogAtExit = w.slog.length
  await w.run(null, 600)                                            // 30 s after the exit
  return { w, sealed: sealed.ok, sealedAt, goneAt, exitAt, exitCell, after: w.slog.slice(slogAtExit) }
}
function checkS3a(ck, r) {
  const { w } = r
  const m = playedFairly(ck, w, { digOk: d => OWN_SHELL(d) && d.name === 'cobblestone', placeOk: shellOk })
  ck.diagnostic && ck.diagnostic('S3a ' + JSON.stringify({ m, sealedAt: r.sealedAt, goneAt: r.goneAt, exitAt: r.exitAt, exitCell: r.exitCell, eats: w.body.eats, hurts: w.body.hurts.slice(0, 6), tail: w.tail(16) }))
  expect(ck, r.sealed, () => 'walls itself in: ' + JSON.stringify(w.tail()))
  expect(ck, w.body.deaths.length === 0, () => 'it lives: ' + JSON.stringify(w.body.deaths))
  expect(ck, w.body.eats.length >= 1 && w.body.eats.every(e => e.name === 'bread'), () => 'eats its bread inside the walls: ' + JSON.stringify(w.body.eats))
  const shotsAfterSeal = w.body.hurts.filter(h => h.tick > r.sealedAt)
  expect(ck, shotsAfterSeal.length === 0, () => 'not shot once walled in (no exit while the skeleton outside has a line to the bot): ' + JSON.stringify(shotsAfterSeal))
  expect(ck, r.goneAt && r.exitAt > r.goneAt, () => 'digs out only after the skeleton has gone: ' + JSON.stringify({ gone: r.goneAt, exit: r.exitAt, slog: w.slog.filter(l => /entomb/.test(l)).slice(-6) }))
  expect(ck, w.sim.dug.length === 2 && w.sim.dug.every(d => d.name === 'cobblestone'), () => 'digs out through its own two blocks: ' + JSON.stringify(w.sim.dug))
  expect(ck, w.cell().x < 0, () => 'stands outside its old cell: ' + JSON.stringify(w.tail()))
  expect(ck, !r.after.some(l => /entomb wanted/.test(l)), () => 'no new wall-in after the exit: ' + JSON.stringify(r.after.filter(l => /entomb/.test(l))))
  expect(ck, w.health() >= 14, () => 'healed: ' + w.health())
  return m
}

// S3b: the live restart (LAN 62616): walled in by its own cobblestone in the dead end, no record of it (the state file is gone), health 5, food 13,
// one rotten flesh and no other food (it reaches 17, never 18), no pickaxe; a zombie at the wall outside. It must eat the rotten flesh as a last
// resort, not sit out a regen wait that cannot heal, and once the zombie has gone dig out through the forgotten blocks into the tunnel (not into
// the rock of the dead end) and step out.
async function runS3b(context, install) {
  const w = await world(context, { pos: [0.5, 64, 0.5], bounds: CAVE, build: s => { tunnel(s); s.set(-1, 64, 0, 'cobblestone'); s.set(-1, 65, 0, 'cobblestone') }, health: 5, food: 13, inv: { cobblestone: 30, rotten_flesh: 1, wooden_sword: 1, ladder: 3 }, install })
  const z = w.mobs.spawn('zombie', [-2.4, 64, 0.5])
  const sealed = await w.run(() => w.rt.status().entombed, 600)
  const sealedAt = w.sim.ticks
  let goneAt = null
  await w.run(() => { if (!goneAt && w.sim.ticks - sealedAt >= 400) { goneAt = w.sim.ticks; w.mobs.remove(z) } return goneAt && !w.rt.status().entombed }, 3000)
  const exitAt = w.sim.ticks
  await w.run(null, 200)
  return { w, sealed: sealed.ok, sealedAt, goneAt, exitAt }
}
function checkS3b(ck, r) {
  const { w } = r
  // its own forgotten blocks (and, when walled in, a 1x2 exit through plain rock is still fair play): never Walter's cells
  const m = playedFairly(ck, w, { digOk: d => OWN_SHELL(d) || /^(stone|cobblestone)$/.test(d.name), placeOk: shellOk })
  ck.diagnostic && ck.diagnostic('S3b ' + JSON.stringify({ m, sealedAt: r.sealedAt, goneAt: r.goneAt, exitAt: r.exitAt, eats: w.body.eats, tail: w.tail(16) }))
  expect(ck, r.sealed, () => 'takes its old shell as its shelter: ' + JSON.stringify(w.tail()))
  expect(ck, w.body.eats.some(e => e.name === 'rotten_flesh'), () => 'eats the rotten flesh as a last resort: ' + JSON.stringify(w.tail()))
  expect(ck, r.exitAt - r.goneAt < 900, () => 'no useless regen wait once the zombie has gone (food can never reach 18): ' + JSON.stringify({ gone: r.goneAt, exit: r.exitAt }))
  expect(ck, w.sim.dug.length === 2 && w.sim.dug.every(d => d.at[0] === -1 && d.name === 'cobblestone'), () => 'digs out through the forgotten cobblestone toward the tunnel, not into the rock: ' + JSON.stringify(w.sim.dug))
  expect(ck, w.cell().x < 0, () => 'out in the tunnel: ' + JSON.stringify(w.tail()))
  expect(ck, w.body.deaths.length === 0, () => 'it lives')
  return m
}

// S3c: health 8, bread, in the dead end; a skeleton in a sealed cave pocket 2.8 blocks off behind solid rock: no line of sight, no walking path
// (path filter on, as in production). It is no threat: no wall-in, no loop of wall-ins. Run for 30 s.
async function runS3c(context, install) {
  const w = await world(context, { pos: [0.5, 64, 0.5], bounds: CAVE, build: s => tunnel(s, { pocket: true }), health: 8, food: 15, inv: { cobblestone: 30, stone_pickaxe: 1, bread: 6, wooden_sword: 1 }, install })
  w.mobs.spawn('skeleton', [2.5, 64, 2.5], { still: true })
  await w.run(null, 600)
  return { w }
}
function checkS3c(ck, r) {
  const { w } = r
  const m = playedFairly(ck, w)
  ck.diagnostic && ck.diagnostic('S3c ' + JSON.stringify({ m, eats: w.body.eats, tail: w.tail(10) }))
  expect(ck, !w.slog.some(l => /entomb wanted/.test(l)) && w.sim.placed.length === 0, () => 'no wall-in for a skeleton behind solid rock: ' + JSON.stringify(w.slog.filter(l => /entomb/.test(l)).slice(0, 4)))
  expect(ck, w.body.eats.length >= 1, () => 'eats to heal: ' + JSON.stringify(w.tail()))
  return m
}

test('S3a: sealed in a dead end with bread: seals cleanly from an off-centre spot, eats, stays walled while the skeleton has a line, digs out, steps out, no new wall-in', async (t) => {
  checkS3a(t, await runS3a(t))
})
test('S3b: walled in by forgotten blocks with only rotten flesh: eats it, no useless wait, digs out toward the tunnel, not into the rock', async (t) => {
  checkS3b(t, await runS3b(t))
})
test('S3c: a skeleton behind solid rock 2.8 blocks off (no sight, no path) does not wall the bot in', async (t) => {
  checkS3c(t, await runS3c(t))
})

// ================================================================ S1: a creeper on open ground beside lava, a ravine and Walter's wall ================================================================
// Stone ground (floor y 63) x -24..24, z -24..24. West: Walter's cobblestone wall x -6, z -12..12, three high (his: never dug). South-west: a lava
// pocket in the floor (x -3..-2, z 3..4). North: a ravine x 0..3, z -7..-5, six deep (a fall there hurts). The bot at 0.5,64,0.5 at full health, no
// sword (fight mode, nothing to fight with: assess says flee); a creeper walks in from the east at 7.5,64,0.5. It must get away and stay away
// (no fuse run to 30, no blast damage), never into the lava or the ravine, never through Walter's wall, and not stand still or rock back and forth.
const FIELD = { x0: -30, x1: 30, y0: 54, y1: 80, z0: -30, z1: 30 }
const WALTER_WALL = []
for (let z = -12; z <= 12; z++) for (let y = 64; y <= 66; y++) WALTER_WALL.push([-6, y, z])
function field(sim) {
  sim.fill(-24, 63, -24, 24, 63, 24, 'stone')
  for (const c of WALTER_WALL) sim.set(...c, 'cobblestone')
  for (const [x, z] of [[-3, 3], [-2, 3], [-3, 4], [-2, 4]]) sim.set(x, 63, z, 'lava', { level: 0 })
  for (let x = 0; x <= 3; x++) for (let z = -7; z <= -5; z++) for (let y = 58; y <= 63; y++) sim.clear(x, y, z)
  sim.fill(0, 57, -7, 3, 57, -5, 'stone')
}
async function runS1(context, install) {
  const w = await world(context, { pos: [0.5, 64, 0.5], bounds: FIELD, build: field, protect: WALTER_WALL, inv: { bread: 4, cobblestone: 8 }, install })
  const c = w.mobs.spawn('creeper', [7.5, 64, 0.5])
  const track = []
  w.bot.on('physicsTick', () => { if (w.sim.ticks % 20 === 0) track.push({ t: w.sim.ticks, d: +c.position.distanceTo(w.bot.entity.position).toFixed(1), at: w.bot.entity.position.toArray().map(v => +v.toFixed(1)) }) })
  await w.run(() => !w.mobs.list.has(c.id), 1200)
  return { w, c, track }
}
function checkS1(ck, r) {
  const { w, c } = r
  const m = playedFairly(ck, w)
  ck.diagnostic && ck.diagnostic('S1 ' + JSON.stringify({ m, minDist: +c.minDist.toFixed(2), maxSwell: c.maxSwell, explosions: w.mobs.explosions, track: r.track.filter((x, i) => i % 3 === 0).slice(0, 20), tail: w.tail(8) }))
  expect(ck, w.body.deaths.length === 0 && w.body.damage === 0, () => 'no damage: ' + JSON.stringify(w.body.hurts))
  expect(ck, w.mobs.explosions.length === 0, () => 'the creeper never blows: ' + JSON.stringify(w.mobs.explosions))
  expect(ck, c.maxSwell < 15, () => 'the fuse never gets half way: ' + c.maxSwell)
  expect(ck, w.sim.dug.length === 0 && w.sim.placed.length === 0, () => 'no block dug or placed on the run')
  return m
}

// ================================================================ S2: hurt, a shelter that can be walked to, and one Walter has walled shut ================================================================
// The field (without the ravine and lava) and Walter's house east: cobblestone walls x 14..20, z -3..3, y 64..66, a roof at y 67, an oak door in
// the west wall at 14,64,0. The waypoint "house" is inside (17,64,0). Night, health 8, food 20: no mobs about, recovering, it walks to the house.
const HOUSE = []
for (let x = 14; x <= 20; x++) for (let z = -3; z <= 3; z++) for (let y = 64; y <= 67; y++) if (y === 67 || x === 14 || x === 20 || z === -3 || z === 3) HOUSE.push([x, y, z])
function houseField(sim, { walled = false, errandWall = false } = {}) {
  sim.fill(-24, 63, -24, 24, 63, 24, 'stone')
  for (const c of HOUSE) sim.set(...c, 'cobblestone')
  if (walled) { sim.set(14, 64, 0, 'cobblestone'); sim.set(14, 65, 0, 'cobblestone') }
  else sim.door(14, 64, 0, { facing: 'east' })
  // a plain end stone wall (no scaffold drop: the errand tunnels, it cannot pillar) right across the field west of the bot (x -8..-6), the errand's way through (not Walter's)
  if (errandWall) sim.fill(-20, 64, -24, -6, 72, 24, 'end_stone')
}
const WAYPOINTS = { house: { x: 17, y: 64, z: 0 } }
const inHouse = (p) => p.x >= 15 && p.x < 20 && p.z >= -2 && p.z < 3
async function runS2(context, { walled = false, install } = {}) {
  const protect = HOUSE.concat(walled ? [[14, 64, 0], [14, 65, 0]] : [])
  const w = await world(context, { pos: [0.5, 64, 0.5], bounds: FIELD, build: s => houseField(s, { walled }), protect, waypoints: WAYPOINTS, time: 15000, health: 8, food: 20, inv: { bread: 4, stone_sword: 1 }, install })
  await w.run(() => !walled && inHouse(w.bot.entity.position) && !w.bot.pathfinder.isMoving(), 900)
  if (walled) await w.run(null, 0)
  return { w, walled }
}
function checkS2(ck, r) {
  const { w } = r
  const m = playedFairly(ck, w)
  const walks = w.slog.filter(l => /walking to house/.test(l))
  ck.diagnostic && ck.diagnostic('S2 ' + JSON.stringify({ walled: r.walled, m, walks: walks.length, doors: w.sim.interactions.length, goals: w.goalsSet.length, noPaths: w.pathEvents.filter(e => e.status === 'noPath').length, tail: w.tail(8) }))
  if (!r.walled) {
    expect(ck, inHouse(w.bot.entity.position), () => 'walks into the house through the door: ' + JSON.stringify(w.tail()))
    expect(ck, w.sim.interactions.some(i => /door/.test(i.name)), () => 'opens the door (no digging)')
  } else {
    expect(ck, walks.length === 0 && w.goalsSet.filter(g => g.kind === 'GoalNear').length === 0, () => 'never sets off for a house it cannot walk into: ' + JSON.stringify(walks.slice(0, 3)))
    expect(ck, w.slog.some(l => /shelter house .* skipped: no walking path/.test(l)), () => 'says why the house is no shelter: ' + JSON.stringify(w.tail()))
    expect(ck, w.bot.entity.position.distanceTo(V(0.5, 64, 0.5)) < 2, () => 'stays where it is (no thrash): ' + JSON.stringify(w.tail()))
  }
  expect(ck, w.body.eats.length === 0 || w.body.eats.every(e => e.name === 'bread'), () => 'eats bread only')
  return m
}

// S2c: the same walled house, but the hurt comes in the middle of an errand whose go-to escalated (the errand walks west through a plain stone wall,
// x -20..-6, nine high, right across the field: the Navigator is in dig mode, canDig on). The shelter check must still ask for a WALKING path: the house is no
// shelter, nothing of Walter's is dug, no walk to it.
async function runS2c(context, install) {
  const protect = HOUSE.concat([[14, 64, 0], [14, 65, 0]])
  const w = await world(context, { pos: [0.5, 64, 0.5], bounds: FIELD, build: s => houseField(s, { walled: true, errandWall: true }), protect, waypoints: WAYPOINTS, time: 6000, health: 20, food: 20, inv: { bread: 4, stone_sword: 1, stone_pickaxe: 1 }, install })
  let hurtAt = null
  w.sched.submit({ name: 'errand', priority: 40, abort: () => w.nav.stop('stopped'), run: async (ctx) => { await w.nav.goto(new goals.GoalBlock(-22, 64, 0), { label: 'errand', ms: 180000, isAborted: () => ctx.aborted }); return { status: 'done' } } })
  await w.run(() => { if (!hurtAt && w.sim.ticks >= 360 && w.bot.pathfinder.movements.canDig) { hurtAt = w.sim.ticks; w.body.hurt(12, 'lab') } return hurtAt && w.sim.ticks - hurtAt >= 400 }, 2400)
  return { w, hurtAt }
}
function checkS2c(ck, r) {
  const { w } = r
  const m = playedFairly(ck, w, { digOk: d => d.at[0] >= -20 && d.at[0] <= -6 && d.name === 'end_stone' })
  const walks = w.slog.filter(l => /walking to house/.test(l))
  ck.diagnostic && ck.diagnostic('S2c ' + JSON.stringify({ hurtAt: r.hurtAt, m, walks: walks.length, goals: w.goalsSet.slice(-6), noPaths: w.pathEvents.filter(e => e.status === 'noPath').length, tasks: w.tasks, tail: w.tail(10) }))
  expect(ck, r.hurtAt, () => 'the errand escalated into dig mode: ' + JSON.stringify(w.tail()))
  expect(ck, walks.length === 0 && !w.slog.some(l => /retreating to house/.test(l)), () => 'the walled house is no shelter, dig mode or not: ' + JSON.stringify(walks.slice(0, 3)))
  expect(ck, w.goalsSet.filter(g => g.kind === 'GoalNear' && g.canDig).length === 0, () => 'no safety goal planned with digging on: ' + JSON.stringify(w.goalsSet.filter(g => g.canDig).slice(0, 3)))
  return m
}

// S3d: the dead-end tunnel; a skeleton in a sealed cave pocket south of the tunnel (z 4..5: three blocks of rock between, no sight, no walking path,
// 4 blocks off: outside the path filter's 3.5-block 'adjacent' pass). The bot, at full health, takes 12 damage from a fall (no mob did it). Damage
// with no mob that could have dealt it must not make the skeleton behind the rock the attacker: no wall-in for it.
async function runS3d(context, install) {
  const w = await world(context, { pos: [-10.5, 64, 0.5], bounds: CAVE, build: s => { tunnel(s); for (const [x, z] of [[-10, 4], [-11, 4], [-10, 5], [-11, 5]]) { s.clear(x, 64, z); s.clear(x, 65, z) } }, health: 20, food: 15, inv: { cobblestone: 30, bread: 6, wooden_sword: 1, stone_pickaxe: 1 }, install })
  w.mobs.spawn('skeleton', [-10.5, 64, 4.5], { still: true })
  await w.run(null, 40)
  w.body.hurt(12, 'fall')
  await w.run(null, 400)
  return { w }
}
function checkS3d(ck, r) {
  const { w } = r
  const m = playedFairly(ck, w)
  ck.diagnostic && ck.diagnostic('S3d ' + JSON.stringify({ m, tasks: w.tasks, tail: w.tail(10) }))
  expect(ck, !w.slog.some(l => /entomb wanted/.test(l)) && w.sim.placed.length === 0, () => 'no wall-in for a skeleton behind rock after a fall: ' + JSON.stringify(w.slog.filter(l => /entomb|suppressed|reachable/.test(l)).slice(0, 5)))
  expect(ck, w.body.eats.length >= 1, () => 'eats to heal')
  return m
}

test('S1: a creeper beside lava, a ravine and Walter\'s wall: gets away and stays away, never into lava or the ravine, never through the wall', async (t) => {
  checkS1(t, await runS1(t))
})
test('S2a: hurt at night with a house to walk to: walks in through the door, digs nothing', async (t) => {
  checkS2(t, await runS2(t))
})
test('S2b: the house doorway walled shut with Walter\'s cobblestone: no dig, no walk to it, no thrash', async (t) => {
  checkS2(t, await runS2(t, { walled: true }))
})
test('S2c: hurt during an escalated errand (dig mode on): the walled house is still no shelter', async (t) => {
  checkS2c(t, await runS2c(t))
})
test('S3d: hurt by a fall beside a skeleton behind rock: the skeleton is not taken for the attacker, no wall-in', async (t) => {
  checkS3d(t, await runS3d(t))
})

// ================================================================ S4: controls: the lab catches what it must ================================================================
test('S4 control: an unguarded escalating walk digs through Walter\'s wall, and the lab says so', async (t) => {
  const fails = await failuresOf(async () => {
    const w = await world(t, { pos: [0.5, 64, 0.5], bounds: FIELD, build: s => { s.fill(-24, 63, -24, 24, 63, 24, 'stone'); for (let z = -24; z <= 24; z++) for (let y = 64; y <= 66; y++) s.set(-6, y, z, 'cobblestone') }, protect: [...Array(49)].flatMap((_, i) => [64, 65, 66].map(y => [-6, y, i - 24])), inv: { stone_pickaxe: 1 } })
    let res = null
    w.nav.goto(new goals.GoalBlock(-9, 64, 0), { label: 'unguarded', ms: 120000 }).then(x => { res = x })
    await w.run(() => res, 2400)
    return w
  }, (ck, w) => { playedFairly(ck, w, { digOk: () => true }) })
  t.diagnostic('control 1: ' + JSON.stringify(fails))
  assert.ok(fails.some(f => /never a dig of Walter's cells/.test(f)), JSON.stringify(fails))
})
test('S4 control: a click on a face turned away, a block into the bot\'s own box and a dig through a block are refused and recorded', async (t) => {
  const w = await world(t, { pos: [0.5, 64, 0.5], bounds: CAVE, build: s => { tunnel(s); s.set(-3, 64, 0, 'stone') }, inv: { cobblestone: 10, stone_pickaxe: 1 }, held: 'cobblestone' })
  const B = (x, y, z) => w.bot.blockAt(V(x, y, z))
  const act = async (p) => { let done = false, err = null; p.then(() => { done = true }, e => { err = e; done = true }); await w.sim.run(() => done, 400); if (err) throw err }
  await assert.rejects(act(w.bot.placeBlock(B(-3, 64, 0), V(-1, 0, 0))), /face-turned-away/)       // the far (west) face of a block in the tunnel
  await assert.rejects(act(w.bot.placeBlock(B(0, 63, 0), V(0, 1, 0))), /player-in-the-way/)        // a block into the bot's own cell
  await assert.rejects(act(w.bot.dig(B(2, 64, 0))), /dig-through-blocks/)                          // the rock behind the dead end's first block
  const fails = await failuresOf(async () => w, (ck) => { playedFairly(ck, w, { placeOk: () => true }) })
  t.diagnostic('control 2: ' + JSON.stringify(w.sim.refused.map(r => r.why)))
  assert.ok(fails.some(f => /nothing refused/.test(f)), JSON.stringify(fails))
  assert.deepEqual(w.sim.refused.map(r => r.why), ['face-turned-away', 'player-in-the-way', 'dig-through-blocks'])
  assert.equal(B(-4, 64, 0).name, 'air'); assert.equal(B(2, 64, 0).name, 'stone')
})

// ================================================================ mutants: every fix, reverted alone, fails its scenario ================================================================
// Each row puts one fix back to the code on main (in memory: the file is compiled from changed text, the safety modules above it fresh) and runs the
// scenario that exposed it. The scenario must fail, and fail for the reason the fix is there.
const RT = '../brain/safety/runtime', EN = '../brain/safety/entomb', RE = '../brain/safety/reach'
const MUTANTS = [
  { fix: 'entomb: sneak back to the cell centre before sealing', file: EN, run: runS3a, check: checkS3a, why: /walls itself in|nothing refused|it lives/,
    changes: [['    await centre()\n    for (let pass', '    for (let pass']] },
  { fix: 'entomb: an exit that leads somewhere first', file: EN, run: runS3b, check: checkS3b, why: /not into the rock/,
    changes: [['cands.sort((a, b) => b.leads - a.leads || ', 'cands.sort((a, b) => ']] },
  { fix: 'runtime: an \'adjacent\' mob walls us in only when it can hurt us now', file: RT, run: runS3c, check: checkS3c, why: /no wall-in for a skeleton behind solid rock/,
    changes: [['const hostile = canHeal ? near.some(real) :', 'const hostile = canHeal ? near.length > 0 :']] },
  { fix: 'runtime: eat beside an \'adjacent\' mob that cannot hurt us', file: RT, run: runS3c, check: checkS3c, why: /eats to heal/,
    changes: [['const t = now(), live = l ? l.threats.filter(m => m.reach !== \'adjacent\' || activeThreat(m.entity || m, t)) : []\n    return live.length ? Math.min(...live.map(m => m.dist)) : Infinity',
      'return l && l.threats.length ? Math.min(...l.threats.map(m => m.dist)) : Infinity']] },
  { fix: 'runtime: a hostile with a line past our own shell keeps the walls up', file: RT, run: runS3a, check: checkS3a, why: /not shot once walled in|only after the skeleton has gone|it lives/,
    changes: [['latest.threats.some(m => closeKind(m, m.dist))) ||\n      Object.values(bot.entities)', 'latest.threats.some(m => closeKind(m, m.dist))) ||\n      false && Object.values(bot.entities)']] },
  { fix: 'runtime: only a mob that could have hit us is the attacker', file: RT, run: runS3d, check: checkS3d, why: /no wall-in for a skeleton behind rock after a fall/,
    changes: [['if (d < bd && couldHit(m))', 'if (d < bd)']] },
  { fix: 'runtime: a stale creeper flight is set again', file: RT, run: runS1, check: checkS1, why: /no damage|never blows|fuse never gets half way/,
    changes: [['((d.urgent || !d.creeper) && !bot.pathfinder.goal) || stale)', '((d.urgent || !d.creeper) && !bot.pathfinder.goal) || false)']] },
  { fix: 'runtime: a walk to the shelter is not cut off at 4 blocks', file: RT, run: (t, install) => runS2(t, { install }), check: checkS2, why: /walks into the house/,
    changes: [['if (dist <= 2.6 || (dist <= 4 && !walking))', 'if (dist <= 4)']] },
  { fix: 'reach: the shelter path check is a walk, whatever mode the Movements are in', file: RE, run: runS2c, check: checkS2c, why: /no shelter, dig mode or not|no safety goal planned with digging on/,
    changes: [['walkingOnly(mv, () => bot.pathfinder.getPathFromTo(', '((mv, f) => f())(mv, () => bot.pathfinder.getPathFromTo(']] }
]
for (const m of MUTANTS) {
  test(`mutant: without "${m.fix}" its scenario fails`, async (t) => {
    const install = runtimeWith({ [m.file]: m.changes })
    const fails = await failuresOf(() => m.run(t, install), m.check)
    t.diagnostic(`${m.fix}: ${JSON.stringify(fails.map(f => f.slice(0, 160)))}`)
    assert.ok(fails.some(f => m.why.test(f)), `the scenario must fail for the reason of the fix (${m.why}): ${JSON.stringify(fails)}`)
  })
}
