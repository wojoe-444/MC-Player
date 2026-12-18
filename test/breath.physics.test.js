'use strict'
// brain/breath/index.js (the drowning, suffocation and ashore reflex) on REAL prismarine-physics, REAL prismarine-block blocks and the REAL
// mineflayer-pathfinder (test/nav.helpers makeSim: virtual time, 50 ms a tick, no server). The production module is loaded as brain/index.js loads
// it ({ bot, reflexes, log }) and runs on every physics tick against a small model of the vanilla 1.21 server:
//
//   air        vanilla LivingEntity.baseTick: while the eye is in water the air supply goes down 1 a tick (no Respiration), at -20 it is set to 0
//              and the player takes 2 drowning damage; out of water it goes up 4 a tick to 300. The eye is at 1.62 standing, 1.27 crouching and
//              0.4 in the swimming pose (vanilla: swimming starts when a sprinting player's eye is under water and lasts while it sprints in
//              water). "In water" is the fluid's height in the eye's cell: water (8 - level) / 9, full when water is above, and any
//              waterlogged block. mineflayer's bot.oxygenLevel is Math.round(air / 15) (lib/plugins/entities.js), as the bot reads it.
//   health     only drowning hurts; no regeneration. 0 is death and the run stops.
//   digging    bot.dig waits the vanilla digTime for the held item, refuses beyond 4.5 blocks, clears the block and records it; gravel and sand
//              above a dug cell fall into it on the next tick. Placing is refused and recorded (no scaffolding in this lab).
//   eating     bot.autoEat.isEating = true while a bite is running; bot._eatCancel ends it (brain/plugins/index.js). An equip while a bite is
//              running is recorded as a hand-lock breach (#820/#821).
//   fairness   no unauthorised dig (Walter's cobblestone, ladders, doors), no placement, every tick a physics step under 1 block (no teleport).
// NOT modelled (unproven on a live server): server latency and packet order, flowing water currents, bubble columns refilling air, Respiration
// and Aqua Affinity, the crawl pose, drowned and guardians, the server's own position checks.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path')
const Module = require('node:module')
const { makeSim, Vec3, mcData, Movements } = require('./nav.helpers')
const { createReflexes } = require('../brain/reflexes')

const BREATH = require.resolve('../brain/breath')
const r2 = (v) => +v.toFixed(2)

// ---------------------------------------------------------------- mutants ----------------------------------------------------------------
// brain/breath compiled from its text with `changes` ([from, to] pairs, each must still be in the file)
function loadBreath(changes = []) {
  let src = fs.readFileSync(BREATH, 'utf8').replace(/\r\n/g, '\n')
  for (const [a, b] of changes) {
    assert.ok(src.includes(a), 'the mutation target is still in brain/breath/index.js: ' + a.slice(0, 120))
    src = src.split(a).join(b)
  }
  const m = new Module(BREATH, module)
  m.filename = BREATH
  m.paths = Module._nodeModulePaths(path.dirname(BREATH))
  m._compile(src, BREATH)
  return m.exports
}

// the pre-20C pieces, verbatim, used by the mutants and as the reference the new scans are measured against
const OLD_IS_WATER = `(b) => !!b && (b.name === 'water' || b.name === 'bubble_column' || b.name === 'kelp' || b.name === 'kelp_plant' || b.name === 'seagrass' || b.name === 'tall_seagrass')`
const OLD_BREATHABLE = `
  function oldBreathable() {
    const me = bot.entity.position.floored()
    let best = null, bd = Infinity
    for (let dy = 6; dy >= -2; dy--) for (let dx = -12; dx <= 12; dx++) for (let dz = -12; dz <= 12; dz++) {
      const d = Math.abs(dx) + Math.abs(dz) + Math.max(0, -dy) * 3 + Math.max(0, dy) * 0.5
      if (d >= bd) continue
      const p = me.offset(dx, dy, dz), feet = blk(p), head = blk(p.offset(0, 1, 0))
      if (!feet || !head || !passable(feet) || isWater(head) || !passable(head)) continue
      best = p; bd = d
    }
    return best
  }
`
const M = {
  // fix 1a: waterlogged blocks are water (the eye check)
  eyeNoWaterlogged: [[`    if (isWater(blk(p.offset(0, 1.62, 0)))) return true`, `    if ((${OLD_IS_WATER})(blk(p.offset(0, 1.62, 0)))) return true`]],
  // fix 1b: a falling air reading counts as under water
  noAirTrend: [[`    const wet = eyeWet() || airFalling || (air <= 0 && now - lastRiseAt > 2000 && lastReading !== null && typeof bot.oxygenLevel === 'number')`, `    const wet = eyeWet()`]],
  // fix 1c: the scans treat waterlogged blocks as water (a waterlogged sign is not air, not dry land)
  scanNoWaterlogged: [[`    if (isWater(b)) c |= WET`, `    if ((${OLD_IS_WATER})(b)) c |= WET`]],
  // fix 2 (and the hand swim along the route): the old straight-line breathable box scan
  oldScan: [
    [`  function breathable() { const r = breathableRoute(); return r ? r.cell : null }`, `  function breathable() { const r = breathableRoute(); return r ? r.cell : null }\n${OLD_BREATHABLE}`],
    [`        const r = breathableRoute()\n`, `        const r = (() => { const c = oldBreathable(); return c ? { cell: c, path: [] } : null })()\n`]
  ],
  // fix 3: raw setGoal on whatever Movements the last task left
  rawSetGoal: [[`    const mv = safeMovements(), cur = bot.pathfinder.movements
    if (cur !== mv) { prevMv = cur || null; bot.pathfinder.setMovements(mv) }`, `    const cur = bot.pathfinder.movements`]],
  // fix 4a: no bite cancel before the tool comes out
  noEatCancel: [[`    try { if (typeof bot._eatCancel === 'function') { bot._eatCancel('breath headClear'); eatCancels++ } } catch {}`, ``]],
  // fix 4b: the old stop()
  oldStop: [[`    stop() {
      stopped = true
      bot.removeListener('physicsTick', tick)
      for (const t of timers) clearTimeout(t)
      timers.clear()
      digGen++; digging = false
      if (active || recovering || ashoreTarget) release()
      try { bot.setControlState('back', false) } catch {}
      giveBack()
      active = false; recovering = 0; ashoreTarget = null; route = []
      if (reflex) reflex.release('body')
      bot._breathBusyUntil = 0; bot._ashoreUntil = 0
    },`, `    stop() { bot.removeListener('physicsTick', tick); if (active) release(); if (reflex) reflex.release('body') },`]],
  // fix 5b: the hand swim holds jump all the time
  jumpAlways: [[`    bot.setControlState('jump', aim.y > p.y + 0.05)`, `    bot.setControlState('jump', true)`]],
  // fix 5c: "on land" on an airborne tick
  ashoreAirborne: [[`    if (!inWater && ashoreTarget && !bot.entity.onGround) return
`, ``]],
  // fix 5d: 8 s of straight hand swim even with no swim route
  handSwim8: [[`const handSwim = now - since < (routed ? 8000 : 3000)`, `const handSwim = now - since < 8000`]]
}
// the pre-20C reflex as far as these scenarios go: no waterlogged water, no air trend, no crouch eye, the old scan
const OLD_DETECTION = [
  [`    return !!(bot.controlState && bot.controlState.sneak) && isWater(blk(p.offset(0, 1.27, 0)))`, `    return false`],
  ...M.eyeNoWaterlogged, ...M.noAirTrend, ...M.scanNoWaterlogged
]

// ---------------------------------------------------------------- the lab ----------------------------------------------------------------
const WATERISH = /^(water|flowing_water|bubble_column|kelp|kelp_plant|seagrass|tall_seagrass)$/
const FALLS = /^(gravel|sand|red_sand)$/
const REACH = 4.5

function lab(t, { pos, build, air = 300, health = 20, inv = [], held = null, changes = [], stale = false, eating = false, bounds, before } = {}) {
  const sim = makeSim({ pos, bounds })
  const bot = sim.bot
  build(sim)
  const realNow = Date.now, t0 = realNow()
  Date.now = () => t0 + sim.ticks * 50
  t.after(() => { Date.now = realNow; try { L.h.stop() } catch {} sim.dispose() })
  const reflexes = createReflexes({ now: () => Date.now() })
  bot._reflexes = reflexes
  const L = { sim, bot, reflexes, logs: [], digs: [], places: [], refused: [], equips: [], midBite: [], eatCancels: [], steps: [], corrections: [], airTrace: [], drown: [], dead: false, raw: air, minAir: 99, swimTicks: 0, holder: [] }
  bot.health = health
  bot.oxygenLevel = Math.round(air / 15)
  for (const [name, count] of inv) sim.give(name, count)
  if (held) bot.heldItem = bot.inventory.items().find(i => i.name === held) || null
  const nextTick = () => new Promise(resolve => bot.once('physicsTick', resolve))

  // ---- eating ----
  if (eating) {
    bot.autoEat = { isEating: true }
    bot._eatCancel = (reason) => { L.eatCancels.push({ tick: sim.ticks, reason }); bot.autoEat.isEating = false }
  }
  const baseEquip = bot.equip
  bot.equip = async (item, dest) => {
    const name = typeof item === 'string' ? item : item && item.name
    L.equips.push({ tick: sim.ticks, name })
    if (bot.autoEat && bot.autoEat.isEating) L.midBite.push({ tick: sim.ticks, name })
    await nextTick()
    return baseEquip(item, dest)
  }

  // ---- digging, placing ----
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  let digging = null
  bot.canDigBlock = (b) => !!b && b.diggable !== false && !/^(air|cave_air|water|lava)$/.test(b.name) && eye().distanceTo(b.position.offset(0.5, 0.5, 0.5)) <= REACH
  bot.stopDigging = () => { if (digging) { const d = digging; digging = null; d.reject(new Error('Digging aborted')) } }
  bot.dig = async (block) => {
    const at = block.position.toArray(), name = block.name
    if (!bot.canDigBlock(block)) { L.refused.push({ tick: sim.ticks, why: 'dig-out-of-reach', at, name }); throw new Error('refused: dig out of reach') }
    const hand = bot.heldItem
    const ms = block.digTime(hand ? hand.type : null, false, !!bot.entity.isInWater, !bot.entity.onGround, [], {})
    await new Promise((resolve, reject) => {
      let left = Math.max(1, Math.ceil(ms / 50))
      const me = { reject: (e) => { bot.off('physicsTick', step); reject(e) } }
      const step = () => { if (--left <= 0) { bot.off('physicsTick', step); if (digging === me) digging = null; resolve() } }
      digging = me
      bot.on('physicsTick', step)
    })
    if (sim.blockName(...at) !== name) throw new Error('the block changed while digging')
    sim.clear(...at)
    L.digs.push({ tick: sim.ticks, name, at, held: hand ? hand.name : null })
    bot.emit('blockUpdate', block, bot.blockAt(block.position))
  }
  bot.placeBlock = async (ref, face) => { L.places.push({ tick: sim.ticks, at: ref && ref.position && ref.position.plus(face).toArray() }); throw new Error('no placing in the breath lab') }
  bot._placeBlockWithOptions = (ref, face) => bot.placeBlock(ref, face)

  // ---- the server: air, drowning, falling blocks; fairness bookkeeping ----
  const fluidTop = (p) => {
    const b = bot.blockAt(p)
    if (!b) return null
    const logged = b.isWaterlogged === true || b.isWaterlogged === 'true'
    if (!WATERISH.test(b.name) && !logged) return null
    const a = bot.blockAt(p.offset(0, 1, 0))
    if (a && (WATERISH.test(a.name) || a.isWaterlogged === true)) return Math.floor(p.y) + 1
    const level = b.name === 'water' ? Number(b.getProperties().level || 0) : 0
    return Math.floor(p.y) + (level >= 8 ? 1 : (8 - level) / 9)
  }
  const inFluid = (p) => { const top = fluidTop(p); return top !== null && p.y < top }
  // the player's box (shrunk by 1e-3) against the collision shapes around it
  const overlaps = (p) => {
    const x0 = p.x - 0.3 + 1e-3, x1 = p.x + 0.3 - 1e-3, y0 = p.y + 1e-3, y1 = p.y + 1.8 - 1e-3, z0 = p.z - 0.3 + 1e-3, z1 = p.z + 0.3 - 1e-3
    for (let x = Math.floor(x0); x <= Math.floor(x1); x++) for (let y = Math.floor(y0); y <= Math.floor(y1); y++) for (let z = Math.floor(z0); z <= Math.floor(z1); z++) {
      const b = bot.blockAt(new Vec3(x, y, z))
      if (b && (b.shapes || []).some(([a, c, d, e, f, g]) => x + a < x1 && x + e > x0 && y + c < y1 && y + f > y0 && z + d < z1 && z + g > z0)) return true
    }
    return false
  }
  let last = bot.entity.position.clone(), track = true
  const server = () => {
    if (L.dead) return
    // the server's movement check: prismarine-physics lets a box whose edge rounds to 1.9999999999999998 slide into the block at x = 1 (seen
    // here); a vanilla client stops on that axis and slides along the other, and a vanilla server refuses a move into a block ("moved
    // wrongly"). The axis that went into the block is undone (x, then z, then both). Done before anything reads the position.
    if (overlaps(bot.entity.position) && !overlaps(last)) {
      const p0 = bot.entity.position, v = bot.entity.velocity
      L.corrections.push({ tick: sim.ticks, to: last.toArray().map(r2), from: p0.toArray().map(r2) })
      const tries = [[new Vec3(last.x, p0.y, p0.z), 'x'], [new Vec3(p0.x, p0.y, last.z), 'z'], [new Vec3(last.x, p0.y, last.z), 'xz'], [last.clone(), 'xyz']]
      const [fix, axes] = tries.find(([q]) => !overlaps(q)) || tries[3]
      bot.entity.position = fix
      if (axes.includes('x')) v.x = 0
      if (axes.includes('z')) v.z = 0
      if (axes.includes('y')) v.y = 0
    }
    const p = bot.entity.position
    const standing = inFluid(p.offset(0, 1.62, 0))
    // vanilla: swimming starts when a sprinting player's eye is under water and lasts while it sprints with its (0.6 tall) box touching water
    L.swimming = !!(bot.controlState.sprint && inFluid(p) && (L.swimming || standing))
    if (L.swimming) L.swimTicks++
    const eyeAt = L.swimming ? 0.4 : bot.controlState.sneak ? 1.27 : 1.62
    if (inFluid(p.offset(0, eyeAt, 0))) {
      if (--L.raw <= -20) { L.raw = 0; bot.health -= 2; L.drown.push({ tick: sim.ticks, hp: bot.health }); if (bot.health <= 0) { L.dead = true; L.diedAt = sim.ticks } }
    } else L.raw = Math.min(300, L.raw + 4)
    bot.oxygenLevel = Math.round(L.raw / 15)
    L.minAir = Math.min(L.minAir, bot.oxygenLevel)
    L.airTrace.push(bot.oxygenLevel)
    // gravel and sand fall into an empty cell under them
    for (const d of L.digs) {
      const [x, y, z] = d.at, above = bot.blockAt(new Vec3(x, y + 1, z)), here = bot.blockAt(new Vec3(x, y, z))
      if (above && FALLS.test(above.name) && here && here.name === 'air') { sim.set(x, y, z, above.name); sim.clear(x, y + 1, z) }
    }
    if (track) L.steps.push({ tick: sim.ticks, distance: p.distanceTo(last) })
    last = p.clone()
    L.holder.push(reflexes.holder('body'))
  }
  bot.on('physicsTick', server)
  // put the bot somewhere without it counting as a move (scenario setup only)
  L.place = (x, y, z) => { bot.entity.position = new Vec3(x, y, z); bot.entity.velocity = new Vec3(0, 0, 0); last = bot.entity.position.clone() }
  if (stale) {
    // what a mining task or a reach escalation leaves on the pathfinder: digging and 1x1 towers on
    const mv = new Movements(bot)
    mv.canDig = true; mv.allow1by1towers = true
    bot.pathfinder.setMovements(mv)
    L.staleMv = mv
  }
  if (before) before(L)

  const mod = loadBreath(changes)
  L.h = mod({ bot, reflexes, log: (tag, m) => L.logs.push(`${sim.ticks} ${m}`) })
  L.h.start()
  L.run = async (pred, maxTicks) => sim.run(() => L.dead || (pred && pred()), maxTicks)
  L.eyeCell = () => bot.entity.position.offset(0, 1.62, 0).floored()
  L.headInAir = () => !inFluid(bot.entity.position.offset(0, 1.62, 0))
  L.firstLog = (re) => { const l = L.logs.find(s => re.test(s)); return l ? Number(l.split(' ')[0]) : null }
  L.summary = () => ({ ticks: sim.ticks, dead: L.dead, hp: bot.health, minAir: L.minAir, drown: L.drown.length, digs: L.digs.map(d => d.name + '@' + d.at), corrections: L.corrections.length, places: L.places.length, at: bot.entity.position.toArray().map(r2), status: L.h.status(), logs: L.logs.slice(0, 12) })
  return L
}

// An expectation: in a test it fails the test; inside failuresOf (the mutants) it is collected, so a mutant lists every failure
function expect(ck, ok, message) {
  if (ok) return
  const text = typeof message === 'function' ? message() : message
  if (ck && Array.isArray(ck.soft)) ck.soft.push(text)
  else assert.fail(text)
}
async function failuresOf(t, scenario, check) {
  const ck = { soft: [] }
  try { await check(ck, await scenario(t)) } catch (e) { ck.soft.push('threw: ' + String(e && e.message).split('\n')[0].slice(0, 300)) }
  return ck.soft
}
function playedFairly(ck, L, { digOk = () => false, label = '' } = {}) {
  expect(ck, L.digs.filter(d => !digOk(d)).length === 0, () => `${label}: no unauthorised dig: ${JSON.stringify(L.digs.filter(d => !digOk(d)))}`)
  expect(ck, L.places.length === 0, () => `${label}: no placement: ${JSON.stringify(L.places)}`)
  expect(ck, L.refused.length === 0, () => `${label}: nothing refused: ${JSON.stringify(L.refused)}`)
  const jumps = L.steps.filter(s => s.distance >= 1)
  expect(ck, jumps.length === 0, () => `${label}: every tick a physics step: ${JSON.stringify(jumps.slice(0, 3))}`)
}

// ---------------------------------------------------------------- scenarios ----------------------------------------------------------------
const water = (sim, x0, y0, z0, x1, y1, z1) => sim.fill(x0, y0, z0, x1, y1, z1, 'water', { level: 0 })
const air = (sim, x0, y0, z0, x1, y1, z1) => { for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) sim.clear(x, y, z) }

// BR1A: an idle bot on the floor of a 8-deep pool (no task, nobody driving), 60 s
const pool = (t, changes = []) => lab(t, {
  pos: [0.5, 56, 0.5], changes,
  build: (sim) => { sim.fill(-7, 55, -7, 7, 63, 7, 'stone'); water(sim, -6, 56, -6, 6, 63, 6) }
})
async function poolRun(t, changes) { const L = pool(t, changes); await L.run(null, 1200); return L }
function poolCheck(ck, L) {
  expect(ck, !L.dead && L.drown.length === 0, () => `BR1A: no drowning damage in 60 s idle in deep water: ${JSON.stringify(L.summary())}`)
  expect(ck, L.h.status().saves >= 1, () => `BR1A: breath swam up at least once: ${JSON.stringify(L.summary())}`)
  expect(ck, L.logs.some(s => /catching breath/.test(s)), () => `BR1A: it caught its breath at the surface: ${JSON.stringify(L.logs.slice(0, 10))}`)
  // catching breath runs to a full bar; it is not cut short by sinking back under
  const st = L.h.status()
  expect(ck, st.recovered >= 1 && st.cutShort === 0, () => `BR1A: caught its breath to 18+ every time, never cut short by sinking (recovered ${st.recovered}, cut short ${st.cutShort}): ${JSON.stringify(L.logs.slice(0, 8))}`)
  const released = L.holder.some((h, i) => i > 0 && L.holder[i - 1] === 'breath' && h === null)
  expect(ck, released, 'BR1A: the body lease was released after the save')
  playedFairly(ck, L, { label: 'BR1A' })
}

// BR1B: a flooded tunnel under a stone ceiling with low air. Straight above, behind 1 block of rock, is a sealed air pocket (the old scan's
// nearest "breathable" cell); the way out is the shaft 6 blocks east.
const ceilingTrap = (t, changes = []) => lab(t, {
  pos: [0.5, 60, 0.5], air: 150, changes, bounds: { x0: -10, x1: 20, y0: 40, y1: 90, z0: -10, z1: 10 },
  build: (sim) => {
    sim.fill(-3, 55, -3, 10, 66, 3, 'stone')
    water(sim, 0, 60, 0, 6, 61, 0)        // the tunnel
    water(sim, 6, 62, 0, 6, 63, 0); air(sim, 6, 64, 0, 6, 66, 0)   // the shaft out, open to the sky
    air(sim, 0, 63, 0, 0, 64, 0)          // the sealed pocket above the ceiling (stone at 62 and 65)
  }
})
async function ceilingRun(t, changes) { const L = ceilingTrap(t, changes); await L.run(() => L.headInAir() && L.bot.entity.position.x > 5, 600); L.reachedAt = L.sim.ticks; await L.run(null, 200); return L }
function ceilingCheck(ck, L) {
  expect(ck, L.bot.entity.position.x > 5 && L.reachedAt < 600, () => `BR1B: into the shaft with the head in air: ${JSON.stringify(L.summary())}`)
  expect(ck, L.bot.oxygenLevel >= 15, () => `BR1B: the air bar refills in the shaft: air ${L.bot.oxygenLevel}: ${JSON.stringify(L.summary())}`)
  expect(ck, L.drown.length === 0 && !L.dead, () => `BR1B: no drowning damage: ${JSON.stringify(L.summary())}`)
  playedFairly(ck, L, { label: 'BR1B' })
}

// BR2A: a flooded ladder shaft (waterlogged ladders all the way up). The eye is in a waterlogged ladder: the old name check called it dry.
const ladderShaft = (t, changes = []) => lab(t, {
  pos: [0.5, 58, 0.5], changes,
  build: (sim) => {
    sim.fill(-3, 55, -3, 3, 64, 3, 'stone')
    for (let y = 58; y <= 64; y++) sim.set(0, y, 0, 'ladder', { facing: 'north', waterlogged: true })
  }
})
async function ladderRun(t, changes) { const L = ladderShaft(t, changes); await L.run(() => L.bot.entity.position.y > 63.4 && L.headInAir() && L.h.status().saves > 0, 1000); await L.run(null, 40); return L }
function ladderCheck(ck, L) {
  const fired = L.firstLog(/heading for air/)
  expect(ck, fired !== null && fired <= 102, () => `BR2A: breath fires at the 5 s eye rule (tick <= 102), fired at ${fired}: ${JSON.stringify(L.summary())}`)
  expect(ck, L.bot.entity.position.y > 63.4 && L.headInAir(), () => `BR2A: up the shaft with the head in air: ${JSON.stringify(L.summary())}`)
  expect(ck, L.drown.length === 0 && !L.dead, () => `BR2A: no drowning damage: ${JSON.stringify(L.summary())}`)
  expect(ck, L.sim.blockName(0, 64, 0) === 'ladder', 'BR2A: the ladders stay')
  playedFairly(ck, L, { label: 'BR2A' })
}

// BR2B: the tunnel of BR1B, but the cell above the tunnel's west end is a niche whose top holds a waterlogged wall sign (an empty-shaped block):
// by name it looks like air, the nearest "breathable" cell. It is water. The way out is the shaft east.
const signTrap = (t, changes = []) => lab(t, {
  pos: [0.5, 60, 0.5], air: 150, changes, bounds: { x0: -10, x1: 20, y0: 40, y1: 90, z0: -10, z1: 10 },
  build: (sim) => {
    sim.fill(-3, 55, -3, 10, 66, 3, 'stone')
    water(sim, 0, 60, 0, 6, 61, 0)
    water(sim, 6, 62, 0, 6, 63, 0); air(sim, 6, 64, 0, 6, 66, 0)
    water(sim, 0, 62, 0, 0, 62, 0); sim.set(0, 63, 0, 'oak_wall_sign', { facing: 'north', waterlogged: true })
  }
})
async function signRun(t, changes) { const L = signTrap(t, changes); await L.run(() => L.headInAir() && L.bot.entity.position.x > 5, 700); L.reachedAt = L.sim.ticks; await L.run(null, 200); return L }
function signCheck(ck, L) {
  expect(ck, L.bot.entity.position.x > 5 && L.reachedAt < 700 && L.bot.oxygenLevel >= 15, () => `BR2B: out through the shaft (not under the waterlogged sign), air refilled: ${JSON.stringify(L.summary())}`)
  expect(ck, L.drown.length === 0 && !L.dead, () => `BR2B: no drowning damage: ${JSON.stringify(L.summary())}`)
  expect(ck, L.sim.blockName(0, 63, 0) === 'oak_wall_sign', 'BR2B: the sign stays')
  playedFairly(ck, L, { label: 'BR2B' })
}

// BR2C: a task sprint-swims the bot across a 60-block lake (forward + sprint + jump, as a goto does). It started 2 blocks down, so the server
// put it in the swimming pose: the eye is 0.4 above the feet, under the surface, while mineflayer's 1.62 eye is in air. Only the air reading
// says it is drowning. The task stands aside while breath holds the body (as every task does).
const sprintSwim = (t, changes = []) => lab(t, {
  pos: [0.5, 58, 0.5], changes, bounds: { x0: -10, x1: 80, y0: 40, y1: 90, z0: -10, z1: 10 },
  build: (sim) => { sim.fill(-5, 55, -5, 72, 63, 5, 'stone'); water(sim, -4, 56, -4, 71, 63, 4) },
  before: (L) => {
    L.taskTicks = 0
    L.bot.on('physicsTick', () => {
      const bot = L.bot
      if (L.reflexes.holder('body') === 'breath' || (bot._breathBusyUntil || 0) > Date.now() || bot.entity.position.x > 66) return
      L.taskTicks++
      bot.lookAt(new Vec3(70, bot.entity.position.y + 1.62, 0.5)).catch(() => {})
      // a swim helper that keeps the head up: jump while the (standing) eye's cell is water. The standing eye rides just above the surface; in
      // the swimming pose the server's eye is 1.2 lower, under it
      const eyeB = bot.blockAt(bot.entity.position.offset(0, 1.62, 0))
      bot.setControlState('forward', true); bot.setControlState('sprint', true); bot.setControlState('jump', !!eyeB && eyeB.name === 'water')
    })
  }
})
async function sprintRun(t, changes) { const L = sprintSwim(t, changes); await L.run(() => L.bot.entity.position.x > 66, 1600); return L }
function sprintCheck(ck, L) {
  expect(ck, L.swimTicks > 20, () => `BR2C: the server had the bot in the swimming pose (${L.swimTicks} ticks)`)
  expect(ck, L.drown.length === 0 && !L.dead, () => `BR2C: no drowning damage while sprint-swimming: ${JSON.stringify(L.summary())}`)
  expect(ck, L.minAir > 10, () => `BR2C: breath acts on the 5 s rule, before the bar is half empty (min air ${L.minAir}): ${JSON.stringify(L.summary())}`)
  expect(ck, L.logs.some(s => /heading for air/.test(s)), () => `BR2C: breath acted on the falling air reading: ${JSON.stringify(L.logs.slice(0, 6))}`)
  playedFairly(ck, L, { label: 'BR2C' })
}

// BR3A: low health in a 1-deep lake. Walter's cobblestone wall (3 high) runs along the east shore with a gap at z = 10; the nearest dry cell is
// right behind the wall. The pathfinder's Movements are what a mining task left: digging and 1x1 towers on, a stone pickaxe and dirt in the bag.
const WALL = (d) => d.name === 'cobblestone'
const ashoreLake = (t, changes = []) => lab(t, {
  pos: [0.5, 62, 0.5], health: 10, stale: true, changes, inv: [['stone_pickaxe', 1], ['dirt', 32]], held: 'stone_pickaxe',
  bounds: { x0: -15, x1: 15, y0: 50, y1: 80, z0: -16, z1: 16 },
  build: (sim) => {
    sim.fill(-11, 58, -13, 8, 62, 13, 'stone')
    water(sim, -10, 62, -12, 1, 62, 12)
    sim.fill(-11, 63, -13, -11, 66, 13, 'stone'); sim.fill(-11, 63, -13, 8, 66, -13, 'stone'); sim.fill(-11, 63, 13, 8, 66, 13, 'stone')
    sim.fill(2, 63, -12, 2, 65, 12, 'cobblestone')
    air(sim, 2, 63, 10, 2, 64, 10)          // the gap
  }
})
const dry = (L) => !L.bot.entity.isInWater && !/water/.test(L.sim.blockName(...L.bot.entity.position.floored().toArray()))
async function ashoreRun(t, changes) { const L = ashoreLake(t, changes); await L.run(() => dry(L) && L.h.status().ashores >= 1, 1400); await L.run(null, 20); return L }
function ashoreCheck(ck, L) {
  expect(ck, L.h.status().ashores >= 1, () => `BR3A: the ashore reflex chose land: ${JSON.stringify(L.summary())}`)
  expect(ck, dry(L), () => `BR3A: out of the water on dry land: ${JSON.stringify(L.summary())}`)
  expect(ck, L.digs.filter(WALL).length === 0, () => `BR3A: Walter's wall intact (0 cobblestone dug): ${JSON.stringify(L.digs)}`)
  expect(ck, L.bot.pathfinder.movements === L.staleMv, 'BR3A: the task gets its own Movements back once ashore')
  playedFairly(ck, L, { label: 'BR3A' })
}

// BR3B: the pathfinder phase of the out-of-air reflex (still under after 8 s). The bot's head was last in air at the top of a shaft (west); it is
// now at the far end of a flooded U: Walter's cobblestone wall between it and the shaft, his cobblestone foundation above. The air is 7 up (out of
// the search's reach), so the target is where the head was last in air; the hand swim pushes into the wall, then the pathfinder takes over.
const uTrap = (t, changes = []) => lab(t, {
  pos: [0.5, 62, 0.5], stale: true, changes, inv: [['stone_pickaxe', 1], ['dirt', 32]], held: 'stone_pickaxe',
  bounds: { x0: -10, x1: 12, y0: 40, y1: 90, z0: -10, z1: 12 },
  build: (sim) => {
    sim.fill(-3, 50, -3, 5, 66, 7, 'stone')
    water(sim, 0, 55, 0, 0, 62, 0); air(sim, 0, 63, 0, 0, 66, 0)    // the shaft, open to the sky
    water(sim, 0, 55, 0, 0, 56, 3); water(sim, 0, 55, 3, 2, 56, 3); water(sim, 2, 55, 0, 2, 56, 3)   // the U
    sim.fill(1, 55, 0, 1, 56, 2, 'cobblestone')                     // Walter's wall between the legs
    sim.fill(1, 57, 0, 2, 62, 2, 'cobblestone')                     // his foundation over the east leg
  },
  before: (L) => { L.sim.tick(); L.sim.tick() }   // two ticks at the top of the shaft: the head was last in air there
})
async function uRun(t, changes) {
  const L = uTrap(t, changes)
  await L.run(null, 3)
  L.place(2.5, 55, 0.5)
  await L.run(() => L.headInAir() && L.bot.entity.position.y > 61, 900)
  await L.run(null, 40)
  return L
}
function uCheck(ck, L) {
  expect(ck, L.h.status().pfGoals >= 1, () => `BR3B: the pathfinder phase ran: ${JSON.stringify(L.summary())}`)
  expect(ck, L.digs.filter(WALL).length === 0, () => `BR3B: Walter's wall and foundation intact (0 cobblestone dug): ${JSON.stringify(L.digs)}`)
  expect(ck, !L.dead && L.headInAir(), () => `BR3B: alive with the head in air: ${JSON.stringify(L.summary())}`)
  expect(ck, L.drown.length === 0, () => `BR3B: no drowning damage (the pathfinder takes over after 3 s when no swim route is known): ${JSON.stringify(L.summary())}`)
  playedFairly(ck, L, { label: 'BR3B' })
}

// BR4: gravel fell on the bot's head (two blocks of it) while it was eating bread. Walter's cobblestone beside the head, his ladder behind it,
// his door in front.
const gravelHead = (t, changes = []) => lab(t, {
  pos: [0.5, 64, 0.5], eating: true, changes, inv: [['bread', 8], ['stone_shovel', 1]], held: 'bread',
  build: (sim) => {
    sim.fill(-3, 63, -3, 3, 63, 3, 'stone')
    sim.set(0, 65, 0, 'gravel'); sim.set(0, 66, 0, 'gravel')
    sim.set(1, 65, 0, 'cobblestone'); sim.set(-1, 65, 0, 'cobblestone')
    sim.fill(-1, 64, -2, 1, 66, -2, 'cobblestone'); sim.ladder(0, 64, 65, -1, 'north')
    sim.door(0, 64, 1, { facing: 'south' })
  }
})
async function gravelRun(t, changes) { const L = gravelHead(t, changes); await L.run(() => L.digs.filter(d => d.name === 'gravel').length >= 2 && L.sim.blockName(0, 65, 0) === 'air', 400); await L.run(null, 20); return L }
function gravelCheck(ck, L) {
  expect(ck, L.digs.filter(d => d.name === 'gravel').length === 2 && L.sim.blockName(0, 65, 0) === 'air', () => `BR4: both gravel blocks broken, head clear: ${JSON.stringify(L.summary())}`)
  expect(ck, L.eatCancels.length >= 1, 'BR4: the bite was cancelled')
  expect(ck, L.midBite.length === 0, () => `BR4: no equip in the middle of a bite (#820/#821): ${JSON.stringify(L.midBite)}`)
  expect(ck, L.digs.every(d => d.held === 'stone_shovel'), () => `BR4: dug with the shovel: ${JSON.stringify(L.digs)}`)
  expect(ck, ['cobblestone', 'ladder', 'oak_door'].every(n => L.sim.blockName(...({ cobblestone: [1, 65, 0], ladder: [0, 65, -1], oak_door: [0, 65, 1] })[n]) === n), 'BR4: Walter\'s cobblestone, ladder and door stay')
  playedFairly(ck, L, { digOk: d => d.name === 'gravel', label: 'BR4' })
}

// ---------------------------------------------------------------- tests ----------------------------------------------------------------
test('BR1A: idle on the floor of a deep pool: swims up, catches its breath, releases the body lease, never drowns (60 s)', async (t) => {
  const L = await poolRun(t)
  t.diagnostic(`BR1A ${JSON.stringify({ saves: L.h.status().saves, minAir: L.minAir, drown: L.drown.length, firstFire: L.firstLog(/heading for air/) })}`)
  poolCheck(null, L)
})

test('BR1B: underwater ceiling trap: swims the tunnel to the shaft, not at the sealed pocket above the rock', async (t) => {
  const L = await ceilingRun(t)
  t.diagnostic(`BR1B ${JSON.stringify({ ticks: L.sim.ticks, minAir: L.minAir, target: L.h.status().target })}`)
  ceilingCheck(null, L)
})

test('BR2A: waterlogged ladder shaft: the eye in a waterlogged ladder is under water; fires at 5 s and climbs out', async (t) => {
  const L = await ladderRun(t)
  t.diagnostic(`BR2A ${JSON.stringify({ fired: L.firstLog(/heading for air/), ticks: L.sim.ticks, minAir: L.minAir })}`)
  ladderCheck(null, L)
})

test('BR2B: a waterlogged sign is not air: swims past the niche to the shaft', async (t) => {
  const L = await signRun(t)
  t.diagnostic(`BR2B ${JSON.stringify({ ticks: L.sim.ticks, minAir: L.minAir })}`)
  signCheck(null, L)
})

test('BR2C: sprint-swimming at the surface (swimming pose, eye 0.4): the falling air reading alone makes breath act', async (t) => {
  const L = await sprintRun(t)
  t.diagnostic(`BR2C ${JSON.stringify({ swimTicks: L.swimTicks, minAir: L.minAir, drown: L.drown.length, x: r2(L.bot.entity.position.x), fired: L.firstLog(/heading for air/) })}`)
  sprintCheck(null, L)
})

test('BR3A: ashore with low health and stale canDig movements: around Walter\'s wall through the gap, 0 blocks dug, 0 placed, Movements given back', async (t) => {
  const L = await ashoreRun(t)
  t.diagnostic(`BR3A ${JSON.stringify({ ticks: L.sim.ticks, digs: L.digs.length, at: L.bot.entity.position.toArray().map(r2) })}`)
  ashoreCheck(null, L)
})

test('BR3B: out-of-air pathfinder phase with stale canDig movements: back round the U, 0 blocks of Walter\'s wall dug', async (t) => {
  const L = await uRun(t)
  t.diagnostic(`BR3B ${JSON.stringify({ ticks: L.sim.ticks, hp: L.bot.health, minAir: L.minAir, digs: L.digs.length })}`)
  uCheck(null, L)
})

test('BR4: gravel on the head while eating: cancels the bite, then breaks out with the shovel; Walter\'s blocks untouched', async (t) => {
  const L = await gravelRun(t)
  t.diagnostic(`BR4 ${JSON.stringify({ ticks: L.sim.ticks, digs: L.digs.length, cancels: L.eatCancels.length, equips: L.equips })}`)
  gravelCheck(null, L)
})

// ---------------------------------------------------------------- BR5: the scans ----------------------------------------------------------------
// the pre-20C scans, verbatim, reading through bot.blockAt as before
function oldScans(bot) {
  const blk = (p) => { try { return bot.blockAt(p) } catch { return null } }
  const isWater = (b) => !!b && (b.name === 'water' || b.name === 'bubble_column' || b.name === 'kelp' || b.name === 'kelp_plant' || b.name === 'seagrass' || b.name === 'tall_seagrass')
  const passable = (b) => !!b && (b.boundingBox === 'empty') && b.name !== 'lava'
  function breathable() {
    const me = bot.entity.position.floored()
    let best = null, bd = Infinity
    for (let dy = 6; dy >= -2; dy--) for (let dx = -12; dx <= 12; dx++) for (let dz = -12; dz <= 12; dz++) {
      const d = Math.abs(dx) + Math.abs(dz) + Math.max(0, -dy) * 3 + Math.max(0, dy) * 0.5
      if (d >= bd) continue
      const p = me.offset(dx, dy, dz), feet = blk(p), head = blk(p.offset(0, 1, 0))
      if (!feet || !head || !passable(feet) || isWater(head) || !passable(head)) continue
      best = p; bd = d
    }
    return best
  }
  function landCell() {
    const me = bot.entity.position.floored(); let best = null, bd = Infinity
    for (let dy = 3; dy >= -2; dy--) for (let dx = -16; dx <= 16; dx++) for (let dz = -16; dz <= 16; dz++) {
      const d = Math.abs(dx) + Math.abs(dz) + Math.abs(dy); if (d >= bd) continue
      const p = me.offset(dx, dy, dz), g = blk(p.offset(0, -1, 0)), f = blk(p), h = blk(p.offset(0, 1, 0))
      if (!g || !f || !h || g.boundingBox !== 'block' || isWater(g) || isWater(f) || isWater(h) || !passable(f) || !passable(h)) continue
      best = p; bd = d }
    return best
  }
  return { breathable, landCell }
}
// a bot on a stock prismarine-world (what mineflayer has: bot.world = prismarine-world's sync API, bot.blockAt = world.getBlock + extras),
// counting blockAt calls. `stock: false` hides getBlockStateId (a world that only answers blockAt).
function stockBot({ pos, fill, stock = true }) {
  const World = require('prismarine-world')('1.21.6'), Chunk = require('prismarine-chunk')('1.21.6')
  const { Block } = require('./nav.helpers')
  const w = new World(null)
  const sid = new Map(), idOf = (name, props) => { const k = name + JSON.stringify(props || {}); if (!sid.has(k)) sid.set(k, Block.fromProperties(name, props || {}, 0).stateId); return sid.get(k) }
  for (let cx = -3; cx <= 3; cx++) for (let cz = -3; cz <= 3; cz++) {
    const c = new Chunk({ minY: -64, worldHeight: 384 }), v = new Vec3(0, 0, 0)
    for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) for (let y = 0; y < 100; y++) {
      const b = fill(cx * 16 + x, y, cz * 16 + z); if (!b) continue
      v.x = x; v.y = y; v.z = z; c.setBlockStateId(v, idOf(b[0], b[1]))
    }
    w.sync.setColumn(cx, cz, c)
  }
  const n = { blockAt: 0 }
  const world = stock ? w.sync : { getBlock: (p) => w.sync.getBlock(p) }
  const bot = { registry: mcData, world, entity: { position: new Vec3(...pos), isInWater: true }, controlState: {}, entities: {}, inventory: { items: () => [] }, on() {}, removeListener() {} }
  bot.blockAt = (p) => { n.blockAt++; const b = w.sync.getBlock(p); if (!b) return null; b.painting = undefined; return b }
  return { bot, n }
}
const OCEAN = (x, y) => y < 30 ? ['stone'] : y <= 62 ? ['water', { level: 0 }] : null
function bench(fn, n, runs = 7) {
  const out = []
  for (let i = 0; i < runs; i++) { const before = n.blockAt; const t0 = process.hrtime.bigint(); const r = fn(); out.push({ ms: Number(process.hrtime.bigint() - t0) / 1e6, calls: n.blockAt - before, r }) }
  const ms = out.map(o => o.ms).sort((a, b) => a - b)
  return { median: +ms[Math.floor(ms.length / 2)].toFixed(3), max: +ms[ms.length - 1].toFixed(3), calls: out[0].calls, r: out[0].r }
}

test('BR5: breathable() and landCell() on a stock prismarine-world: blockAt calls and wall-clock, old vs new (17 deep in open ocean, worst case)', (t) => {
  const old = stockBot({ pos: [8.5, 45, 8.5], fill: OCEAN }), neu = stockBot({ pos: [8.5, 45, 8.5], fill: OCEAN }), slow = stockBot({ pos: [8.5, 45, 8.5], fill: OCEAN, stock: false })
  const O = oldScans(old.bot)
  const N = loadBreath()({ bot: neu.bot, log() {} })._scan, S = loadBreath()({ bot: slow.bot, log() {} })._scan
  const rows = {
    oldBreathable: bench(O.breathable, old.n), newBreathable: bench(N.breathable, neu.n), newBreathableNoStateIds: bench(S.breathable, slow.n),
    oldLandCell: bench(O.landCell, old.n), newLandCell: bench(N.landCell, neu.n), newLandCellNoStateIds: bench(S.landCell, slow.n)
  }
  for (const [k, v] of Object.entries(rows)) t.diagnostic(`BR5 ${k}: median ${v.median} ms (max ${v.max}), blockAt ${v.calls}, result ${v.r}`)
  assert.equal(rows.oldBreathable.calls, 11250, 'the old breathable scan: 9 x 25 x 25 x 2 blockAt calls in one physics tick')
  assert.equal(rows.oldLandCell.calls, 19602, 'the old land scan: 6 x 33 x 33 x 3 blockAt calls in one physics tick')
  for (const k of ['oldBreathable', 'newBreathable', 'newBreathableNoStateIds', 'oldLandCell', 'newLandCell', 'newLandCellNoStateIds']) assert.equal(rows[k].r, null, k + ': nothing in reach in open ocean')
  assert.ok(rows.newBreathable.calls <= 4 && rows.newLandCell.calls <= 4, `with state ids, blockAt only once per distinct state: ${rows.newBreathable.calls}, ${rows.newLandCell.calls}`)
  assert.ok(rows.newBreathableNoStateIds.calls <= 25 * 25 * 10 && rows.newLandCellNoStateIds.calls <= 33 * 33 * 8, 'without state ids, each cell read once')
  assert.ok(rows.newBreathable.median < rows.oldBreathable.median && rows.newLandCell.median < rows.oldLandCell.median, `faster: ${JSON.stringify(rows)}`)
  // near the surface the flood fill stops at once
  const near = stockBot({ pos: [8.5, 60, 8.5], fill: OCEAN }), NN = loadBreath()({ bot: near.bot, log() {} })._scan
  const b = bench(NN.breathable, near.n), o = bench(oldScans(near.bot).breathable, near.n)
  t.diagnostic(`BR5 3 deep: old breathable ${o.median} ms, ${o.calls} blockAt -> ${o.r}; new ${b.median} ms, ${b.calls} blockAt -> ${b.r}`)
  assert.ok(b.r && b.r.equals(new Vec3(8, 62, 8)) && o.r.equals(b.r), 'straight up, the same cell as the old scan')
})

// random worlds: landCell is the old answer exactly (no waterlogged blocks here); breathable is a breathable cell the bot can swim to, and when
// it finds none there is none within the search box
function randomBot(seed) {
  let a = seed >>> 0
  const rnd = () => { a |= 0; a = a + 0x6D2B79F5 | 0; let x = Math.imul(a ^ a >>> 15, 1 | a); x = x + Math.imul(x ^ x >>> 7, 61 | x) ^ x; return ((x ^ x >>> 14) >>> 0) / 4294967296 }
  const { Block } = require('./nav.helpers')
  const names = ['stone', 'water', 'air', 'air', 'water', 'sand', 'glass', 'oak_slab', 'kelp', 'lava', 'ladder']
  const cells = new Map(), cache = new Map()
  const water = rnd() * 6 - 1
  for (let x = -18; x <= 18; x++) for (let z = -18; z <= 18; z++) for (let y = -4; y <= 9; y++) {
    const r = rnd(), n = y <= water ? (r < 0.25 ? 'stone' : r < 0.9 ? 'water' : names[Math.floor(rnd() * names.length)]) : (r < 0.3 ? 'stone' : r < 0.8 ? 'air' : names[Math.floor(rnd() * names.length)])
    if (n !== 'air') cells.set(`${x},${y},${z}`, n)
  }
  const blockAt = (p) => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z)
    if (Math.abs(x) > 18 || Math.abs(z) > 18 || y < -4 || y > 9) return null
    const n = cells.get(`${x},${y},${z}`) || 'air'
    if (!cache.has(n)) cache.set(n, Block.fromProperties(n, n === 'water' ? { level: 0 } : n === 'ladder' ? { facing: 'north', waterlogged: false } : n === 'oak_slab' ? { type: 'bottom', waterlogged: false } : {}, 0).stateId)
    const b = Block.fromStateId(cache.get(n), 0); b.position = new Vec3(x, y, z); return b
  }
  return { registry: mcData, entity: { position: new Vec3(0.5, 0, 0.5) }, controlState: {}, entities: {}, inventory: { items: () => [] }, blockAt, on() {}, removeListener() {} }
}
test('BR5b: on 300 random worlds landCell() equals the old full-box answer; breathable() is reachable, breathable and complete', () => {
  let found = 0, none = 0, oldUnreachable = 0
  for (let seed = 1; seed <= 300; seed++) {
    const bot = randomBot(seed), O = oldScans(bot), N = loadBreath()({ bot, log() {} })._scan
    const o = O.landCell(), n = N.landCell()
    assert.ok((o === null && n === null) || (o && n && o.equals(n)), `seed ${seed}: landCell old ${o} new ${n}`)
    // an independent breadth-first reach (a 2-tall bot through open or climbable cells, the box of the search)
    const pass = (b) => !!b && ((b.boundingBox === 'empty' && b.name !== 'lava') || /^(ladder|scaffolding)$/.test(b.name))
    const air = (b) => !!b && b.boundingBox === 'empty' && b.name !== 'lava' && !/^(water|kelp|kelp_plant|seagrass|tall_seagrass|bubble_column)$/.test(b.name)
    const at = (x, y, z) => bot.blockAt(new Vec3(x, y, z))
    const seen = new Set(['0,0,0']), q = [[0, 0, 0]], breathables = []
    while (q.length) {
      const [x, y, z] = q.shift()
      if (pass(at(x, y, z)) && air(at(x, y + 1, z))) breathables.push(`${x},${y},${z}`)
      for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]]) {
        const nx = x + dx, ny = y + dy, nz = z + dz, k = `${nx},${ny},${nz}`
        if (seen.has(k) || Math.abs(nx) > 12 || Math.abs(nz) > 12 || ny < -2 || ny > 6) continue
        if (!pass(at(nx, ny, nz)) || !pass(at(nx, ny + 1, nz))) continue
        seen.add(k); q.push([nx, ny, nz])
      }
    }
    const b = N.breathable(), ob = O.breathable()
    if (b) { found++; assert.ok(breathables.includes(`${b.x},${b.y},${b.z}`), `seed ${seed}: ${b} is breathable and reachable`) }
    else { none++; assert.equal(breathables.length, 0, `seed ${seed}: none found, none reachable`) }
    if (ob && !breathables.includes(`${ob.x},${ob.y},${ob.z}`)) oldUnreachable++
  }
  console.log(`# BR5b found ${found}, none ${none}, old scan picked an unreachable or non-breathable cell on ${oldUnreachable} of 300 worlds`)
  assert.ok(found > 50 && oldUnreachable > 0, 'the worlds exercise both cases')
})

// ---------------------------------------------------------------- BR6: stop() ----------------------------------------------------------------
async function stopRun(t, changes) {
  const L = uTrap(t, changes)
  await L.run(null, 3)
  L.place(2.5, 55, 0.5)
  await L.run(() => L.h.status().pfGoals >= 1, 400)
  const swapped = L.bot.pathfinder.movements !== L.staleMv
  L.h.stop()
  const after = { holder: L.reflexes.holder('body'), keys: Object.keys(L.bot.controlState).filter(k => L.bot.controlState[k]), busy: L.bot._breathBusyUntil, ashore: L.bot._ashoreUntil, goal: L.bot.pathfinder.goal, mvBack: L.bot.pathfinder.movements === L.staleMv, swapped }
  const before = JSON.stringify(L.h.status())
  await L.run(null, 40)           // under water, stopped: the reflex must not act any more
  after.quiet = JSON.stringify(L.h.status()) === before && L.reflexes.holder('body') === null
  // a berry bush: thorns() steps out and schedules the key release; stop() right away, then another owner drives
  const B = lab(t, { pos: [0.5, 64, 0.5], changes, build: (sim) => { sim.fill(-3, 63, -3, 3, 63, 3, 'stone'); sim.set(0, 64, 0, 'sweet_berry_bush', { age: 3 }) } })
  await B.run(() => B.h.status().thornOuts >= 1, 5)
  B.h.stop()
  B.bot.setControlState('forward', true)
  await new Promise(r => setTimeout(r, 450))
  after.thornTimerCleared = B.bot.controlState.forward === true
  L.after = after
  return L
}
function stopCheck(ck, L) {
  const a = L.after
  expect(ck, a.swapped, 'BR6: breath had the pathfinder on its own Movements before stop()')
  expect(ck, a.holder === null, () => `BR6: the body lease released: ${a.holder}`)
  expect(ck, a.keys.length === 0, () => `BR6: every movement key released: ${a.keys}`)
  expect(ck, a.busy === 0 && a.ashore === 0, () => `BR6: _breathBusyUntil and _ashoreUntil reset: ${a.busy}, ${a.ashore}`)
  expect(ck, !a.goal, 'BR6: breath\'s pathfinder goal dropped')
  expect(ck, a.mvBack, 'BR6: the task\'s Movements given back')
  expect(ck, a.quiet, 'BR6: no physicsTick work after stop()')
  expect(ck, a.thornTimerCleared, 'BR6: the thorns key-release timer was cleared (it did not release a key someone else now holds)')
}
test('BR6: stop() removes the tick, clears its timers, drops its goal, gives the Movements back, releases keys, lease and flags', async (t) => {
  const L = await stopRun(t)
  t.diagnostic(`BR6 ${JSON.stringify(L.after, (k, v) => k === 'goal' ? !!v : v)}`)
  stopCheck(null, L)
})

// ---------------------------------------------------------------- mutants ----------------------------------------------------------------
// each fix reverted on its own: its scenario fails, for the reason the fix is about
const MUTANTS = [
  ['pre-20C detection (no waterlogged, no crouch eye, no air trend)', OLD_DETECTION, ladderRun, ladderCheck, /BR2A: no drowning damage/],
  ['eye check without waterlogged blocks', M.eyeNoWaterlogged, ladderRun, ladderCheck, /BR2A: breath fires at the 5 s eye rule/],
  ['no falling-air signal', M.noAirTrend, sprintRun, sprintCheck, /BR2C: (no drowning damage|breath acts on the 5 s rule)/],
  ['scans without waterlogged blocks', M.scanNoWaterlogged, signRun, signCheck, /BR2B: out through the shaft/],
  ['the old straight-line breathable scan', M.oldScan, ceilingRun, ceilingCheck, /BR1B: (into the shaft|no drowning damage)/],
  ['raw setGoal on stale Movements (ashore)', M.rawSetGoal, ashoreRun, ashoreCheck, /BR3A: (Walter's wall intact|no placement)/],
  ['no bite cancel before the tool', M.noEatCancel, gravelRun, gravelCheck, /BR4: no equip in the middle of a bite/],
  ['the old stop()', M.oldStop, stopRun, stopCheck, /BR6: (the task's Movements given back|the thorns key-release timer)/],
  ['jump held all through the hand swim', M.jumpAlways, signRun, signCheck, /BR2B: (out through the shaft|no drowning damage)/],
  ['"on land" on an airborne tick', M.ashoreAirborne, ashoreRun, ashoreCheck, /BR3A: out of the water on dry land/],
  ['8 s of straight hand swim with no route', M.handSwim8, uRun, uCheck, /BR3B: no drowning damage/]
]
for (const [name, changes, run, check, want] of MUTANTS) {
  test(`mutant: ${name} -> fails`, async (t) => {
    const fails = await failuresOf(t, (tt) => run(tt, changes), check)
    t.diagnostic(`mutant "${name}": ${fails.length} failure(s): ${fails.map(f => f.slice(0, 160)).join(' | ')}`)
    assert.ok(fails.some(f => want.test(f)), `expected a failure matching ${want}, got: ${JSON.stringify(fails.map(f => f.slice(0, 300)))}`)
  })
}
