'use strict'
// brain/husbandry (animal pens) and brain/ironfarm (the kill-and-collect floor of an iron golem farm, CIV-20) on REAL mineflayer-pathfinder
// + prismarine-physics (tools/ladderlab/world over test/nav.helpers): offline, virtual time, no server. Both modules are driven through
// their own chat commands and their own scheduler task (register(api) -> "tend the pens" / "iron farm start" -> task.run(ctx)), over the
// real Navigator (brain/nav/navigator.js, door tender included), the real autopilot body skills (brain/autopilot/skills.js: S.goto,
// S.fetch, S.store, S.placeAgainst) and the real brain/los.js sight rules, wired as brain/index.js and brain/nav/index.js wire them
// (api.gotoNear = nav.gotoNear, api.tryGoto passes opts through, api.ensureLineOfSight walks with escalate: false).
//
// Model rules (what the lab enforces):
//   - containers: an open is refused (and hangs, as an out-of-reach open does on a server) beyond 4.5 blocks from the eye to the block's
//     centre or without the crosshair on it: a ray from the eye that first hits the container, aimed at its shape's centre or 0.4 in from
//     the middle of a face (the #785 lab took the centre ray only, stricter than a crosshair). A chest the bot places is new and empty.
//   - placing: the target cell must be empty and not hold the player, the clicked face within 4.5 of the eye and in view (a clear ray
//     from the eye to the face centre or to a point 0.4 in from its edges, as a crosshair can click any point of the face) and turned toward the eye (no top face from below). Clicking a
//     container, campfire, gate or door WITHOUT sneaking opens or uses it instead of placing (vanilla): refused. The placed block gets
//     its vanilla state: a hopper faces away from the face clicked (down from a top face), fences connect to fences, gates and solid
//     blocks, a chest and a campfire face the player.
//   - animals: a regular player's client interacts with and hits an entity only within 3.0 blocks of the eye (to the closest point of
//     its hitbox) and only with the crosshair on it (a clear ray from the eye to the hitbox). The server tolerates more (range + 3);
//     Walter's rule 1 is the regular player. Food is eaten only by an adult that is not in love and not on its breeding cooldown; two
//     adults of a species in love within 8 blocks make a baby 3 s later and wait 5 minutes. Shears take 1-3 wool off an adult that has
//     wool. A sword hit does its damage once per 10 ticks (hurt time); a dead animal drops its loot. Sheep wool byte: metadata[17],
//     baby: metadata[16] (the indexes herd.js reads; their live values are a separate, unproven question).
//   - items: drops are ITEM ENTITIES that fall to the ground and are picked up only when the player's box, grown by 1 sideways and 0.5
//     up and down, touches them, after a 10 tick pickup delay (vanilla). An item left on the ground at the end is a pile the rules forbid.
//   - fairness: every physics tick on the ground moves under 0.35 blocks, an airborne one (a sprint-jump up a stair) under 0.52 as in
//     vanilla; the only other larger steps are the pathfinder's recentring on an idle tick.
//   - the navigator runs with the PRODUCTION default `escalate: true` (brain/nav/index.js): a go-to the plain planner cannot solve digs,
//     bridges and pillars unless the job passes `escalate: false`. Built-in mutation checks prove the walled-off scenarios bite.
// NOT modelled (unproven on a live server): animal wandering, panic and tempt-following, animal collision with the player, mobs, hunger,
// fall damage, campfire damage, golems spawning/dying, hoppers moving items, double-chest merging (each chest is its own 27-slot window),
// server-side inventory desync, real window/packet latency, chunk loading.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const Module = require('node:module')
const { rig, Vec3, mcData, goals, Block } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSkills = require('../brain/autopilot/skills')
const makeSafehand = require('../brain/safehand')
const losLib = require('../brain/los')
const bp = require('../brain/husbandry/blueprint')
const herd = require('../brain/husbandry/herd')

const REACH = 4.5
const ENTITY_REACH = 3.0
const CHEST_SLOTS = 27
const key = (p) => `${p.x},${p.y},${p.z}`

// ---------------------------------------------------------------- shared: virtual time, step log, fairness ----------------------------------------------------------------

// a copy of a production module with pieces of its text changed: mutant(rel, from, to) or mutant(rel, [[from, to], ...])
function mutant(rel, from, to) {
  const file = require.resolve(rel)
  let source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  for (const [a, b] of Array.isArray(from) ? from : [[from, to]]) {
    assert.ok(source.includes(a), `the mutation target is still in ${rel}: ${a}`)
    source = source.split(a).join(b)
  }
  const copy = new Module(file, module)
  copy.filename = file
  copy.paths = Module._nodeModulePaths(path.dirname(file))
  copy._compile(source, file)
  return copy.exports
}
// the module with one of its own files swapped for a mutant copy (index.js requires the sibling when it is compiled)
function withSibling(rel, sibling, changes, anchor) {
  const siblingFile = require.resolve(sibling)
  require(sibling)
  const cached = require.cache[siblingFile], real = cached.exports
  cached.exports = mutant(sibling, changes)
  try { return mutant(rel, [[anchor, anchor]]) } finally { cached.exports = real }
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
    steps.push({ tick: sim.ticks, distance: Math.hypot(here.x - last.x, here.z - last.z), recentred: idle && (snapped(here.x, last.x) || snapped(here.z, last.z)), airborne: !!bot.controlState.jump || !bot.entity.onGround, at: here.clone() })
    last = here.clone()
  })
  return steps
}
const walkedOf = steps => steps.reduce((sum, step) => sum + step.distance, 0)

// every dig and place allowed by `digOk` / `placeOk` (default: none), nothing refused; every walk plain; every tick a physics step
function playedFairly(sim, walks, steps, { digOk = () => false, placeOk = () => false, plain = true } = {}) {
  assert.deepEqual(sim.dug.filter(dig => !digOk(dig)), [], 'no unauthorised dig')
  assert.deepEqual(sim.placed.filter(place => !placeOk(place)), [], 'no unauthorised placement')
  assert.deepEqual(sim.refused, [], 'nothing refused (reach, line of sight, occupied cell, entity reach)')
  if (plain) for (const walk of walks) assert.deepEqual([walk.escalate, !!walk.startAtDig], [false, false], JSON.stringify(walk))
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  // a walking tick moves under 0.35; a sprint-jump (up a stair) may carry up to ~0.5 in the air, as in vanilla, never more
  const biggest = Math.max(0, ...physics.map(step => step.distance))
  assert.ok(physics.every(step => step.distance < (step.airborne ? 0.52 : 0.35)), JSON.stringify(physics.filter(step => step.distance >= (step.airborne ? 0.52 : 0.35))))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  assert.ok(snaps.length <= walks.length, JSON.stringify({ snaps, walks: walks.length }))
  return { ticks: steps.length, walked: +walkedOf(steps).toFixed(1), maxPhysicsStep: +biggest.toFixed(3), snaps: snaps.length, walks: walks.length, digs: sim.dug.length, places: sim.placed.length }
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

// ---------------------------------------------------------------- reach and sight ----------------------------------------------------------------

function sightRules(sim, bot) {
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const distance = (block) => eye().distanceTo(block.position.offset(0.5, 0.5, 0.5))
  // the crosshair on any part of the block: a ray from the eye that first hits this block, aimed at the centre of its shape or at a point
  // 0.4 in from the middle of each face of its shape (a chest is 14/16 high, so its top is at 0.875)
  const seen = (block) => {
    const b = bot.blockAt(block.position), sh = (b && b.shapes && b.shapes[0]) || [0, 0, 0, 1, 1, 1]
    const mid = [(sh[0] + sh[3]) / 2, (sh[1] + sh[4]) / 2, (sh[2] + sh[5]) / 2], half = [(sh[3] - sh[0]) / 2, (sh[4] - sh[1]) / 2, (sh[5] - sh[2]) / 2]
    const points = [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].map(([x, y, z]) => block.position.offset(mid[0] + x * half[0] * 0.8, mid[1] + y * half[1] * 0.8, mid[2] + z * half[2] * 0.8))
    const from = eye()
    return points.some(p => { const offset = p.minus(from), length = offset.norm(); const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.01); return !!hit && key(hit.position) === key(block.position) })
  }
  const usable = (block) => distance(block) <= REACH && seen(block)
  const nextTick = () => new Promise(resolve => bot.once('physicsTick', resolve))
  return { eye, distance, seen, usable, nextTick }
}
const bagItem = (bot, name) => bot.inventory.items().find(item => item.name === name)

// ---------------------------------------------------------------- chests: reach, line of sight, real stack sizes; placed chests are new and empty ----------------------------------------------------------------

function installChests(sim, bot, contents, rules, opens, refusals) {
  const chests = new Map()
  const slotsAt = (at, create) => {
    let slots = chests.get(at)
    if (!slots && create) { slots = Array(CHEST_SLOTS).fill(null); chests.set(at, slots) }
    return slots
  }
  for (const [position, stacks] of contents) {
    const slots = slotsAt(position.join(','), true)
    stacks.forEach((stack, index) => { slots[index] = { ...stack } })
  }
  const stackSize = (name) => mcData.itemsByName[name].stackSize
  const previous = bot.openContainer
  bot.openContainer = async (block) => {
    const at = key(block.position)
    // a chest the bot placed itself is a real (empty) container from then on
    const placed = sim.placed.some(p => p.name === 'chest' && p.at.join(',') === at) && sim.blockName(block.position.x, block.position.y, block.position.z) === 'chest'
    const slots = slotsAt(at, placed)
    if (!slots) return previous ? previous(block) : Promise.reject(new Error('no container at ' + at))
    const distance = rules.distance(block)
    if (!rules.usable(block)) {
      refusals.push({ chest: at, distance: +distance.toFixed(2), seen: rules.seen(block), tick: sim.ticks })
      return new Promise(() => {})
    }
    await rules.nextTick()
    opens.push({ chest: at, distance: +distance.toFixed(2), tick: sim.ticks })
    const stillInReach = () => rules.distance(block) <= REACH
    return {
      inventoryStart: CHEST_SLOTS,
      containerItems: () => slots.filter(Boolean).map(stack => ({ ...stack, type: mcData.itemsByName[stack.name].id })),
      async withdraw(type, metadata, count) {
        await rules.nextTick()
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
        await rules.nextTick()
        if (!stillInReach()) throw new Error('window closed: out of reach')
        const name = mcData.items[type].name, carried = bagItem(bot, name), max = stackSize(name)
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
  const contentsOf = (position) => { const out = {}; for (const stack of chests.get(position.join(',')) || []) if (stack) out[stack.name] = (out[stack.name] || 0) + stack.count; return out }
  // what a golem's death would put into a chest (the hoppers are not modelled: the drops are put straight into the chest)
  const add = (position, name, count) => {
    const slots = slotsAt(position.join(','), true)
    let left = count
    for (const stack of slots) if (stack && stack.name === name && left > 0) { const m = Math.min(left, stackSize(name) - stack.count); stack.count += m; left -= m }
    while (left > 0) { const i = slots.findIndex(s => !s); assert.ok(i >= 0, 'chest full'); slots[i] = { name, count: Math.min(left, stackSize(name)) }; left -= slots[i].count }
  }
  return { held, contentsOf, add }
}

// ---------------------------------------------------------------- placing: vanilla states, sneak against interactive blocks, any point of the face ----------------------------------------------------------------

const INTERACTIVE = /(^|_)(chest|barrel|hopper|furnace|crafting_table|campfire|fence_gate|door|trapdoor|anvil|smoker)$/
const FENCE = /_fence$/
const HDIRS = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] }
const OPPOSITE = { north: 'south', south: 'north', east: 'west', west: 'east' }
const fullCube = (b) => !!b && b.shapes && b.shapes.length === 1 && b.shapes[0].join() === '0,0,0,1,1,1'
function fenceProps(sim, x, y, z) {
  const out = { waterlogged: false }
  for (const [side, [dx, dz]] of Object.entries(HDIRS)) {
    const n = sim.bot.blockAt(new Vec3(x + dx, y, z + dz))
    let joins = !!n && (FENCE.test(n.name) || fullCube(n))
    if (n && /_fence_gate$/.test(n.name)) { const f = n.getProperties().facing; joins = (dx !== 0) === (f === 'north' || f === 'south') }
    out[side] = joins
  }
  return out
}
function connectFences(sim, x, y, z) {
  for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const b = sim.bot.blockAt(new Vec3(x + dx, y, z + dz))
    if (b && FENCE.test(b.name)) sim.set(x + dx, y, z + dz, b.name, fenceProps(sim, x + dx, y, z + dz))
  }
}
const facingOfYaw = (yaw) => {
  // mineflayer yaw: 0 = looking north (-z), pi/2 = west (-x)
  const a = ((yaw % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)
  return ['north', 'west', 'south', 'east'][Math.round(a / (Math.PI / 2)) % 4]
}
function installPlacing(sim, bot, rules) {
  const refuse = (why, extra = {}) => { sim.refused.push({ tick: sim.ticks, why, ...extra }); throw new Error('refused: ' + why) }
  const isAir = (b) => !b || b.name === 'air' || b.name === 'cave_air' || b.name === 'short_grass'
  const aabbOverlapsCell = (c) => {
    const p = bot.entity.position
    return p.x - 0.3 < c.x + 1 && p.x + 0.3 > c.x && p.y < c.y + 1 && p.y + 1.8 > c.y && p.z - 0.3 < c.z + 1 && p.z + 0.3 > c.z
  }
  // a point of the clicked face is in view: a clear ray from the eye to it that ends in the ref block (or nowhere)
  const facePoints = (ref, face) => {
    const c = ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5).minus(face.scaled(0.01))
    const axes = face.y !== 0 ? [[1, 0, 0], [0, 0, 1]] : face.x !== 0 ? [[0, 1, 0], [0, 0, 1]] : [[1, 0, 0], [0, 1, 0]]
    const out = [c]
    for (const s of [0.4, -0.4]) for (const a of axes) out.push(c.offset(a[0] * s, a[1] * s, a[2] * s))
    return out
  }
  const reaches = (to, cell) => {
    const from = rules.eye(), d = to.minus(from), len = d.norm()
    const hit = bot.world.raycast(from, d.scaled(1 / len), len + 0.01)
    return !hit || key(hit.position) === key(cell)
  }
  bot.placeBlock = async (ref, face) => {
    const held = bot.heldItem
    if (!held || held.count <= 0) refuse('nothing-in-hand')
    if (INTERACTIVE.test(ref.name) && !bot.controlState.sneak) refuse('clicked-an-interactive-block-without-sneaking', { ref: ref.name, at: ref.position.toArray() })
    const target = ref.position.plus(face)
    if (!isAir(bot.blockAt(target))) refuse('cell-not-empty', { at: target.toArray() })
    const faceC = ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5)
    if (rules.eye().distanceTo(faceC) > REACH) refuse('out-of-reach', { d: +rules.eye().distanceTo(faceC).toFixed(2), at: target.toArray() })
    // a face can be clicked only from its outer side (the crosshair hits the face it enters): never a top face from below
    if (rules.eye().minus(faceC).dot(face) <= 0) refuse('face-turned-away', { ref: ref.position.toArray(), at: target.toArray(), face: face.toArray() })
    if (!facePoints(ref, face).some(p => reaches(p, ref.position))) refuse('no-line-of-sight', { ref: ref.position.toArray(), at: target.toArray() })
    const name = held.name
    if (!mcData.blocksByName[name]) refuse('not-a-block:' + name)
    const player = facingOfYaw(bot.entity.yaw)
    let props = {}
    if (name === 'hopper') props = { enabled: true, facing: face.y !== 0 ? 'down' : facingOfVec(face.scaled(-1)) }
    else if (name === 'campfire') props = { facing: OPPOSITE[player], lit: true, signal_fire: false, waterlogged: false }
    else if (name === 'chest') props = { facing: OPPOSITE[player], type: 'single', waterlogged: false }
    else if (/_fence_gate$/.test(name)) props = { facing: player, open: false, in_wall: false, powered: false }
    else if (FENCE.test(name)) props = fenceProps(sim, target.x, target.y, target.z)
    const probe = Block.fromProperties(name, props, 0)
    if (probe.boundingBox !== 'empty' && aabbOverlapsCell(target)) refuse('player-in-the-way', { at: target.toArray() })
    sim.set(target.x, target.y, target.z, name, props)
    connectFences(sim, target.x, target.y, target.z)
    held.count--
    sim.placed.push({ tick: sim.ticks, name, at: [target.x, target.y, target.z], props })
    bot.emit('blockUpdate', null, bot.blockAt(target))
  }
  // using a block (a gate, a door): within 4.5 of the eye to the nearest point of the block (the vanilla click range) and in view (a
  // clear ray to its centre or a point just inside a face); a click out of reach or through a wall is refused and changes nothing
  const toggles = (n) => /_(door|trapdoor|fence_gate)$/.test(n) && !n.startsWith('iron_')
  bot.activateBlock = async (block) => {
    sim.interactions.push({ tick: sim.ticks, name: block.name, pos: block.position.clone() })
    const p = block.position, eye = rules.eye()
    const cl = (v, lo) => Math.max(lo, Math.min(lo + 1, v))
    const d = Math.hypot(eye.x - cl(eye.x, p.x), eye.y - cl(eye.y, p.y), eye.z - cl(eye.z, p.z))
    if (d > REACH) { sim.refused.push({ tick: sim.ticks, why: 'use-out-of-reach', at: p.toArray(), d: +d.toFixed(2) }); return }
    if (!losLib.blockVisibleFrom(bot, eye, p)) { sim.refused.push({ tick: sim.ticks, why: 'use-no-line-of-sight', at: p.toArray() }); return }
    await bot.lookAt(p.offset(0.5, 0.5, 0.5))
    const now = bot.blockAt(p)
    if (!now || !toggles(now.name)) return
    const pr = now.getProperties(), open = pr.open === true || pr.open === 'true'
    const flip = (x, y, z) => {
      const b = bot.blockAt(new Vec3(x, y, z))
      if (!b || b.name !== now.name) return
      const old = sim.set(x, y, z, b.name, { ...b.getProperties(), open: !open })
      bot.emit('blockUpdate', old, bot.blockAt(new Vec3(x, y, z)))
    }
    flip(p.x, p.y, p.z)
    if (/_door$/.test(now.name)) flip(p.x, p.y + (pr.half === 'upper' ? -1 : 1), p.z)
  }
}
const facingOfVec = (v) => Object.keys(HDIRS).find(k => HDIRS[k][0] === v.x && HDIRS[k][1] === v.z)

// ---------------------------------------------------------------- item entities: fall, pickup delay and pickup box ----------------------------------------------------------------

function installItems(sim, bot) {
  let nextId = 5000
  const pickups = [], spawned = []
  const spawn = (name, count, at) => {
    const entity = { id: ++nextId, name: 'item', displayName: 'Item', type: 'object', position: at.clone(), height: 0.25, age: 0, itemName: name, count, getDroppedItem: () => ({ name, count }) }
    bot.entities[entity.id] = entity
    spawned.push({ name, count, at: at.toArray().map(v => +v.toFixed(2)), tick: sim.ticks })
    return entity
  }
  bot.on('physicsTick', () => {
    const p = bot.entity.position
    for (const entity of Object.values(bot.entities)) {
      if (entity.name !== 'item') continue
      const e = entity.position, ny = e.y - 0.4, under = bot.blockAt(new Vec3(e.x, Math.floor(ny), e.z))
      if (under && under.boundingBox !== 'empty' && Math.floor(ny) < Math.floor(e.y) + 1) e.y = Math.max(ny, Math.floor(ny) + 1)
      else if (!under || under.boundingBox === 'empty') e.y = ny
      if (++entity.age < 10) continue
      if (Math.abs(e.x - p.x) <= 1.425 && Math.abs(e.z - p.z) <= 1.425 && e.y + 0.25 >= p.y - 0.5 && e.y <= p.y + 2.3) {
        sim.give(entity.itemName, entity.count)
        delete bot.entities[entity.id]
        pickups.push({ name: entity.itemName, count: entity.count, tick: sim.ticks })
      }
    }
  })
  const lying = () => Object.values(bot.entities).filter(entity => entity.name === 'item').map(entity => ({ name: entity.itemName, count: entity.count, at: entity.position.floored().toArray() }))
  const lyingCount = (name) => lying().filter(i => i.name === name).reduce((a, i) => a + i.count, 0)
  return { spawn, pickups, spawned, lying, lyingCount }
}

// ---------------------------------------------------------------- animals: entity reach 3.0 and crosshair, feeding, love, shears, sword ----------------------------------------------------------------

const ANIMAL = {
  cow: { w: 0.9, h: 1.4, health: 10, loot: [['beef', 2], ['leather', 1]] },
  sheep: { w: 0.9, h: 1.3, health: 8, loot: [['mutton', 1]] },
  pig: { w: 0.9, h: 0.9, health: 10, loot: [['porkchop', 2]] },
  chicken: { w: 0.4, h: 0.7, health: 4, loot: [['chicken', 1], ['feather', 1]] }
}
const DAMAGE = { netherite_sword: 8, diamond_sword: 7, iron_sword: 6, stone_sword: 5, golden_sword: 4, wooden_sword: 4 }
const LOVE_TICKS = 600, BREED_DELAY = 60, PARENT_COOLDOWN = 6000

function installAnimals(sim, bot, items, rules) {
  let nextId = 100
  const log = []
  const boxOf = (e) => { const def = ANIMAL[e.name], s = e.metadata[16] ? 0.5 : 1, w = def.w * s / 2; return { x0: e.position.x - w, x1: e.position.x + w, y0: e.position.y, y1: e.position.y + def.h * s, z0: e.position.z - w, z1: e.position.z + w } }
  const reachTo = (e) => {
    const b = boxOf(e), eye = rules.eye()
    const cx = Math.max(b.x0, Math.min(eye.x, b.x1)), cy = Math.max(b.y0, Math.min(eye.y, b.y1)), cz = Math.max(b.z0, Math.min(eye.z, b.z1))
    return eye.distanceTo(new Vec3(cx, cy, cz))
  }
  // the crosshair on the animal: a clear ray from the eye to its centre, its head or its feet
  const inView = (e) => {
    const b = boxOf(e), eye = rules.eye()
    return [0.15, 0.5, 0.85].some(f => {
      const p = new Vec3((b.x0 + b.x1) / 2, b.y0 + (b.y1 - b.y0) * f, (b.z0 + b.z1) / 2), d = p.minus(eye), len = d.norm()
      return !bot.world.raycast(eye, d.scaled(1 / len), len)
    })
  }
  const add = (name, cell, { baby = false, sheared = false } = {}) => {
    const id = ++nextId, def = ANIMAL[name]
    const e = { id, name, displayName: name, type: 'mob', kind: 'Passive mobs', position: new Vec3(cell[0] + 0.5, cell[1], cell[2] + 0.5), height: def.h * (baby ? 0.5 : 1), width: def.w * (baby ? 0.5 : 1), metadata: [], health: def.health, love: 0, cooldown: 0, hurt: 0 }
    if (baby) e.metadata[16] = true
    if (name === 'sheep') e.metadata[17] = sheared ? 0x10 : 0
    bot.entities[id] = e
    return e
  }
  const refuse = (why, e, extra = {}) => sim.refused.push({ tick: sim.ticks, why, animal: e.name, id: e.id, ...extra })
  const usable = (e, what) => {
    if (!bot.entities[e.id]) return false
    const d = reachTo(e)
    if (d > ENTITY_REACH) { refuse(`${what}-out-of-entity-reach`, e, { d: +d.toFixed(2) }); return false }
    if (!inView(e)) { refuse(`${what}-no-line-of-sight`, e, { d: +d.toFixed(2) }); return false }
    return true
  }
  let woolTurn = 0
  bot.activateEntity = async (e) => {
    await rules.nextTick()
    const live = bot.entities[e.id]
    if (!live || !usable(live, 'use')) return
    const held = bot.heldItem, adult = !live.metadata[16]
    if (held && held.name === 'shears' && live.name === 'sheep' && adult && !(live.metadata[17] & 0x10)) {
      live.metadata[17] |= 0x10
      const n = 1 + (woolTurn++ % 3)
      items.spawn('white_wool', n, live.position.offset(0, 1, 0))
      log.push({ tick: sim.ticks, sheared: live.id, wool: n })
      return
    }
    const foods = herd.SPECIES[live.name] ? herd.SPECIES[live.name].foods : []
    if (held && held.count > 0 && foods.includes(held.name) && adult && !live.love && !live.cooldown) {
      held.count--
      live.love = LOVE_TICKS
      log.push({ tick: sim.ticks, fed: live.id, name: live.name, food: held.name, d: +reachTo(live).toFixed(2) })
    }
  }
  bot.attack = (e) => {
    const live = bot.entities[e.id]
    if (!live || !usable(live, 'attack')) return
    if (live.hurt > 0) return
    const held = bot.heldItem
    live.health -= (held && DAMAGE[held.name]) || 1
    live.hurt = 10
    if (live.health > 0) return
    delete bot.entities[live.id]
    log.push({ tick: sim.ticks, killed: live.id, name: live.name })
    const loot = ANIMAL[live.name].loot.slice()
    if (live.name === 'sheep' && !(live.metadata[17] & 0x10)) loot.push(['white_wool', 1])
    for (const [name, n] of loot) items.spawn(name, n, live.position.offset(0, 0.3, 0))
  }
  const pending = []
  bot.on('physicsTick', () => {
    const all = Object.values(bot.entities).filter(e => ANIMAL[e.name])
    for (const e of all) { if (e.hurt > 0) e.hurt--; if (e.cooldown > 0) e.cooldown--; if (e.love > 0) e.love-- }
    for (const a of all) {
      if (!a.love || a.mated) continue
      const b = all.find(o => o !== a && o.name === a.name && o.love && !o.mated && !o.metadata[16] && o.position.distanceTo(a.position) <= 8)
      if (!b) continue
      a.mated = b.mated = true
      pending.push({ a, b, at: sim.ticks + BREED_DELAY })
    }
    for (const p of pending.splice(0)) {
      if (p.at > sim.ticks) { pending.push(p); continue }
      for (const x of [p.a, p.b]) { x.love = 0; x.mated = false; x.cooldown = PARENT_COOLDOWN }
      const baby = add(p.a.name, p.a.position.floored().toArray(), { baby: true })
      log.push({ tick: sim.ticks, born: baby.id, name: baby.name })
    }
  })
  const animals = (name) => Object.values(bot.entities).filter(e => e.name === name)
  return { add, animals, log, reachTo, inView }
}

// ---------------------------------------------------------------- the module host: chat, scheduler, task context ----------------------------------------------------------------

function makeCtx(sim, bot, { hook = () => {} } = {}) {
  const waiters = []
  const abortError = () => Object.assign(new Error('aborted: cancelled'), { name: 'AbortError', reason: 'cancelled' })
  const ctx = {
    aborted: false, state: {},
    abort() {
      if (ctx.aborted) return
      ctx.aborted = true
      for (const waiter of waiters.splice(0)) waiter(abortError())
      try { hook('cancelled') } catch {}
    },
    checkpoint() { if (ctx.aborted) throw abortError() },
    progress() {},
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
  bot.nearestEntity = (match = () => true) => {
    let best = null, bestD = Infinity
    for (const entity of Object.values(bot.entities)) {
      if (!match(entity)) continue
      const d = entity.position.distanceTo(bot.entity.position)
      if (d < bestD) { best = entity; bestD = d }
    }
    return best
  }
  bot.unequip = async () => { bot.heldItem = null; bot.emit('heldItemChanged', null) }
  const rules = sightRules(sim, bot)
  installPlacing(sim, bot, rules)
  const items = installItems(sim, bot)
  const opens = [], refusals = []
  const walks = [], logs = [], said = [], submitted = [], cmds = [], cancels = []
  const navGoto = nav.goto.bind(nav)
  nav.goto = async (goal, opts = {}) => {
    const startTick = sim.ticks, res = await navGoto(goal, opts)
    walks.push({ label: opts.label, ok: res.ok, err: res.err, escalate: opts.escalate, startAtDig: opts.startAtDig, ticks: sim.ticks - startTick, at: sim.cell().toArray() })
    return res
  }
  const tryGoto = (goal, label, ms, o = {}) => nav.goto(goal, { ...o, label, ms })
  const navHandle = { nav, reach: nav.reach, goto: (goal, o) => nav.goto(goal, o), gotoNear: (o) => nav.gotoNear(o), tryGoto }
  const api = {
    bot, ownerName: 'OGWO', PRIORITY: { FURNACE: 30, FURNACE_IDLE: 9, CHAT: 50, FARM: 10 }, goals, nav: navHandle, safehand: makeSafehand({ bot }),
    tryGoto, gotoNear: (o) => nav.gotoNear(o), stopNav: () => { try { nav.stop('stopped') } catch {} },
    canSee: (target) => losLib.canSee(bot, target),
    ensureLineOfSight: (o) => losLib.ensureLineOfSight({ bot, goals, tryGoto: (g, l, ms) => tryGoto(g, l, ms, { escalate: false }), ...o }),
    scheduler: { submit: (task) => { submitted.push(task); return task }, cancel: (name, why) => cancels.push([name, why]), routine: () => {}, resumeParked: () => {}, setEnabled: () => {}, isEnabled: () => false },
    say: (text) => said.push(text), log: (tag, msg) => logs.push(`${sim.ticks} ${tag} ${msg}`), statePath: (name) => path.join(dir, name), now: () => Date.now(), dir,
    commands: { add: (command) => cmds.push(command) }
  }
  const skills = makeSkills({ bot, api, log: (tag, msg) => logs.push(`${sim.ticks} ${tag} ${msg}`) })
  quietSkills(bot)
  bot._ap = { S: skills }
  const chat = (text, user = 'OGWO') => {
    const command = cmds.find(entry => entry.match(user, text.toLowerCase()))
    assert.ok(command, `no module answers "${text}"`)
    command.run(user, text, text.toLowerCase())
    return said.at(-1)
  }
  async function runQueued(maxTicks = 30000, { during = null } = {}) {
    const task = submitted.shift()
    assert.ok(task, 'a task was queued')
    const ctx = makeCtx(sim, bot, { hook: task.abort })
    const mark = said.length, startTick = sim.ticks
    let done = false, error, value
    Promise.resolve().then(() => task.run(ctx)).then(v => { value = v }, err => { error = err }).finally(() => { done = true })
    const watcher = during ? () => during(ctx) : null
    if (watcher) bot.on('physicsTick', watcher)
    await sim.run(() => done, maxTicks)
    if (watcher) bot.off('physicsTick', watcher)
    assert.ok(done, 'the task did not finish within ' + maxTicks + ' ticks: ' + JSON.stringify({ logs: logs.slice(-25), refusals, walks: walks.slice(-6), at: sim.cell().toArray(), refused: sim.refused.slice(-5), items: items.lying() }, null, 1))
    return { lines: said.slice(mark), ticks: sim.ticks - startTick, error, value }
  }
  const steps = stepLog(sim, bot)
  const opensInReach = () => {
    for (const open of opens) assert.ok(open.distance <= REACH, JSON.stringify(open))
    assert.deepEqual(refusals, [], 'nothing was opened or used out of reach or through a wall')
  }
  return { ...lab, dir, api, skills, walks, logs, said, submitted, cmds, cancels, chat, runQueued, steps, rules, opens, refusals, items, opensInReach }
}

// ================================================================ brain/husbandry ================================================================
// A grass field (grass y 63, feet y 64). From west to east:
//   the barn (storage bay)  cobblestone walls x 0..7, z 8..20, y 64..66, roofed at y 67; one doorway in its east wall at z 18 (2 tall).
//                           Walter's feed chest (wheat and carrots: his) stands in its north-west corner; the bot starts inside.
//   a stone pillar          at x 10, z 18 (y 64..66), on the straight line from the barn door to the pen gate
//   the pen                 7x7 interior x 12..18, z 10..16, a birch fence ring (x 11..19, z 9..17), the gate in the middle of the south
//                           side at 15 64 17, torches on the posts; built from the blueprint the module itself uses.
// In the pen: 2 cows and 9 sheep with wool (winter targets 6 cows and 8 sheep: shear 9, breed one cow pair, cull one sheep).
// The bot carries its tools and food (its own: never used up or put down), wheat for the herd, shears and a stone sword.
const HB = { start: [3.5, 64, 12.5], WALTER_CHEST: [1, 64, 9], DOOR: [[7, 64, 18], [7, 65, 18]], PILLAR: [64, 65, 66].map(y => [10, y, 18]) }
const PEN = { id: 'pen1', ox: 12, oy: 64, oz: 10, w: 7, d: 7, wood: 'birch', built: true, lit: true, createdAt: 0, started: true }
const HB_OWN = { bread: 8, cooked_beef: 4, iron_pickaxe: 1, torch: 12, cobblestone: 16 }
const HB_TOOLS = { shears: 1, stone_sword: 1 }
const HB_WHEAT = 8
const HB_COWS = [[14, 64, 11], [17, 64, 15]]
const HB_SHEEP = [[13, 64, 13], [15, 64, 12], [17, 64, 13], [12, 64, 15], [14, 64, 14], [16, 64, 15], [18, 64, 16], [12, 64, 11], [18, 64, 11]]
const HB_BARN = []
for (let y = 64; y <= 66; y++) {
  for (let z = 8; z <= 20; z++) { HB_BARN.push([0, y, z]); HB_BARN.push([7, y, z]) }
  for (let x = 1; x <= 6; x++) { HB_BARN.push([x, y, 8]); HB_BARN.push([x, y, 20]) }
}
const isBarnDoor = (c) => HB.DOOR.some(d => d.join() === c.join())
const PEN_STEPS = bp.pen({ x: PEN.ox, y: PEN.oy, z: PEN.oz }, { w: PEN.w, d: PEN.d, wood: PEN.wood })
const GATE = bp.gateOf(PEN)

function buildPenWorld(sim, { extra = () => {}, pen = true } = {}) {
  sim.fill(-6, 58, -4, 34, 62, 30, 'stone')
  sim.fill(-6, 63, -4, 34, 63, 30, 'grass_block', { snowy: false })
  for (const cell of HB_BARN) if (!isBarnDoor(cell)) sim.set(...cell, 'cobblestone')
  sim.fill(0, 67, 8, 7, 67, 20, 'cobblestone')
  for (const cell of HB.PILLAR) sim.set(...cell, 'stone')
  sim.set(...HB.WALTER_CHEST, 'chest', { facing: 'south', type: 'single', waterlogged: false })
  if (pen) {
    for (const s of PEN_STEPS) {
      if (s.kind === 'gate') sim.set(s.x, s.y, s.z, s.block, { facing: 'south', open: false, in_wall: false, powered: false })
      else if (s.kind === 'torch') sim.set(s.x, s.y, s.z, 'torch')
      else sim.set(s.x, s.y, s.z, s.block, { north: false, south: false, east: false, west: false, waterlogged: false })
    }
    for (const s of PEN_STEPS) if (s.kind === 'fence') connectFences(sim, s.x, s.y, s.z)
  }
  extra(sim)
}

async function penWorld(context, { extra, lib, cows = HB_COWS, sheep = HB_SHEEP, inv = {}, state = {} } = {}) {
  const w = await world(context, {
    prefix: 'husbandry-physics-', pos: HB.start, bounds: { x0: -6, x1: 34, y0: 56, y1: 76, z0: -4, z1: 30 },
    inv: { ...HB_OWN, ...HB_TOOLS, wheat: HB_WHEAT, ...inv }, build: sim => buildPenWorld(sim, { extra })
  })
  const chests = installChests(w.sim, w.bot, [[HB.WALTER_CHEST, [{ name: 'wheat', count: 32 }, { name: 'carrot', count: 10 }]]], w.rules, w.opens, w.refusals)
  const animals = installAnimals(w.sim, w.bot, w.items, w.rules)
  for (const c of cows) animals.add('cow', c)
  for (const c of sheep) animals.add('sheep', c)
  // the pen the module already knows (a built pen, as `build an animal pen` leaves it)
  fs.writeFileSync(path.join(w.dir, 'husbandry-state.json'), JSON.stringify({ version: 1, pens: [{ ...PEN }], lichen: [], stats: {}, ...state }))
  const mod = (lib || require('../brain/husbandry'))(w.api)
  const fencesStand = () => PEN_STEPS.filter(s => s.kind !== 'torch').every(s => w.sim.blockName(s.x, s.y, s.z) === s.block)
  const gateOpen = () => w.bot.blockAt(new Vec3(GATE.x, GATE.y, GATE.z)).getProperties().open === true
  const penKept = () => {
    assert.ok(fencesStand(), 'every fence and the gate stand')
    assert.equal(PEN_STEPS.filter(s => s.kind === 'torch' && w.sim.blockName(s.x, s.y, s.z) === 'torch').length, PEN_STEPS.filter(s => s.kind === 'torch').length, 'the torches stand')
    assert.equal(HB_BARN.filter(c => !isBarnDoor(c) && w.sim.blockName(...c) === 'cobblestone').length, HB_BARN.filter(c => !isBarnDoor(c)).length, 'the barn walls stand')
    assert.ok(HB.PILLAR.every(c => w.sim.blockName(...c) === 'stone'), 'the pillar stands')
  }
  const ownKept = () => { for (const [item, count] of Object.entries({ ...HB_OWN, ...HB_TOOLS })) assert.equal(w.sim.count(item), count, `the bot's own ${item}`) }
  const walterChestUntouched = () => {
    assert.ok(!w.opens.some(o => o.chest === HB.WALTER_CHEST.join(',')), 'Walter\'s feed chest was never opened')
    assert.deepEqual(chests.contentsOf(HB.WALTER_CHEST), { wheat: 32, carrot: 10 })
  }
  const inPen = (name) => animals.animals(name).filter(e => herd.inBox(e.position, bp.boxOf(PEN)))
  const count = (name, baby) => inPen(name).filter(e => !!e.metadata[16] === baby).length
  const outsidePen = () => !herd.inBox(w.bot.entity.position, bp.boxOf(PEN))
  return { ...w, chests, animals, mod, fencesStand, gateOpen, penKept, ownKept, walterChestUntouched, inPen, count, outsidePen }
}
const woolSheared = (s) => s.animals.log.filter(l => l.sheared).reduce((a, l) => a + l.wool, 0)

test('husbandry 1: "tend the pens" from the barn, past a pillar, through the gate: shears 9 sheep, breeds the cow pair, culls one sheep, picks up every drop and leaves by the gate; entity reach and sight, caps, own items, Walter\'s chest, fences', async context => {
  const s = await penWorld(context)
  const { sim, walks, steps, chat, animals, items } = s
  const plan = herd.decide(herd.census(s.bot.entities, bp.boxOf(PEN)), { cfg: require('../brain/husbandry/config.json').herd, winter: true, capacity: 12 })
  assert.deepEqual({ breed: plan.breed, cull: plan.cull, shear: plan.shear }, { breed: [{ species: 'cow', pairs: 1 }], cull: [{ species: 'sheep', n: 1 }], shear: 9 }, 'the policy this scenario exercises')
  chat('tend the pens')
  const run = await s.runQueued(40000)
  context.diagnostic(`husbandry 1 lines ${JSON.stringify(run.lines)} inv ${JSON.stringify(sim.inv())} lying ${JSON.stringify(items.lying())} log ${JSON.stringify(animals.log)} logs ${JSON.stringify(s.logs.filter(l => /husbandry/.test(l)).slice(-12))}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.match(run.lines.at(-1), /^Pens tended: bred 1 cow; culled 1 sheep; sheared 9\.$/, run.lines.join(' | '))
  assert.equal(s.count('cow', false), 2, 'both cows stay')
  assert.equal(s.count('cow', true), 1, 'one calf')
  assert.equal(s.count('sheep', false), 8, 'one sheep culled, down to the winter target')
  assert.equal(animals.animals('sheep').filter(e => !(e.metadata[17] & 0x10)).length, 0, 'every sheep sheared')
  assert.equal(sim.count('wheat'), HB_WHEAT - 2, 'two wheat for the one cow pair, none wasted')
  assert.deepEqual(items.lying(), [], 'no item left on the ground')
  assert.equal(sim.count('white_wool'), woolSheared(s), 'every sheared wool picked up')
  assert.equal(sim.count('mutton'), 1, 'the cull\'s mutton picked up')
  s.ownKept()
  s.walterChestUntouched()
  s.penKept()
  assert.equal(s.gateOpen(), false, 'the gate is closed behind the bot')
  assert.ok(s.outsidePen(), 'the bot left the pen')
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`husbandry 1 ${JSON.stringify({ runTicks: run.ticks, uses: animals.log.length, ...fair })}`)
})

// a player's paddock wall (cobblestone, y 64..66) all round the pen, two blocks out, with no way through: the pen is walled off
const HB_PADDOCK = []
for (let y = 64; y <= 66; y++) {
  for (let z = 7; z <= 21; z++) { HB_PADDOCK.push([9, y, z]); HB_PADDOCK.push([21, y, z]) }
  for (let x = 10; x <= 20; x++) { HB_PADDOCK.push([x, y, 7]); HB_PADDOCK.push([x, y, 21]) }
}
const paddock = sim => { for (const cell of HB_PADDOCK) sim.set(...cell, 'cobblestone') }
const husbandryWithEngine = (changes) => withSibling('../brain/husbandry', '../brain/husbandry/engine', changes, "require('./engine')")

test('husbandry 2: the pen walled off by a player (production escalate: true): nothing dug or placed, no animal touched, the bot stays outside and says it could not get in', async context => {
  const s = await penWorld(context, { extra: paddock })
  const { sim, walks, steps, chat, animals, items } = s
  chat('tend the pens')
  const run = await s.runQueued(30000)
  context.diagnostic(`husbandry 2 lines ${JSON.stringify(run.lines)} walks ${JSON.stringify(walks.map(w => [w.label, w.ok, w.escalate]))} dug ${JSON.stringify(sim.dug.slice(0, 6))}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.match(run.lines.at(-1), /^Pens: could not (open|get to) the pen gate/, run.lines.join(' | '))
  assert.ok(HB_PADDOCK.every(cell => sim.blockName(...cell) === 'cobblestone'), 'the paddock wall stands')
  s.penKept()
  assert.equal(s.gateOpen(), false)
  assert.ok(s.outsidePen())
  assert.deepEqual(animals.log, [], 'no animal fed, sheared or hit')
  assert.equal(sim.count('wheat'), HB_WHEAT)
  assert.deepEqual(items.lying(), [])
  s.ownKept()
  s.walterChestUntouched()
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`husbandry 2 ${JSON.stringify({ runTicks: run.ticks, ...fair })}`)
})

test('husbandry 2 (mutation check): brain/husbandry/engine.js without escalate: false on its walks digs through the player\'s paddock wall', async context => {
  const lib = husbandryWithEngine([
    ['tryGoto(goal, label, ms, PLAIN))', 'tryGoto(goal, label, ms))'],
    ['gotoNear({ pos, radius, label, ctx, ms, ...PLAIN })', 'gotoNear({ pos, radius, label, ctx, ms })']
  ])
  const s = await penWorld(context, { extra: paddock, lib })
  s.chat('tend the pens')
  const run = await s.runQueued(30000)
  assert.ok(s.sim.dug.length > 0, 'the escalating walk dug: ' + JSON.stringify(s.walks.slice(0, 4)))
  assert.ok(s.sim.dug.some(dig => HB_PADDOCK.some(cell => cell.join() === dig.at.join())), 'through the player\'s wall: ' + JSON.stringify(s.sim.dug.slice(0, 8)))
  context.diagnostic(`husbandry 2 mutant ${JSON.stringify({ lines: run.lines, wallDug: s.sim.dug.filter(dig => HB_PADDOCK.some(cell => cell.join() === dig.at.join())).map(d => d.name + '@' + d.at.join(',')) })}`)
})

// 2 cows and 6 sheep with wool: shear 6, breed one cow pair and two sheep pairs (winter targets 6 and 8), no cull
const HB3_SHEEP = HB_SHEEP.slice(0, 6)
test('husbandry 3: "stop the pen work" the moment the last sheep is sheared, its wool and the others still on the ground: the stop is clean (out by the gate, gate shut, nothing lost); the next "tend the pens" has nothing to shear but picks up that wool and breeds; no pile', async context => {
  const s = await penWorld(context, { sheep: HB3_SHEEP })
  const { sim, walks, steps, chat, animals, items, cancels } = s
  chat('tend the pens')
  let stoppedAt = null
  const stopped = await s.runQueued(30000, {
    during: ctx => {
      if (stoppedAt || animals.log.filter(l => l.sheared).length < HB3_SHEEP.length) return
      stoppedAt = { tick: sim.ticks, sheared: animals.log.filter(l => l.sheared).length, line: chat('stop the pen work'), lying: items.lying().length }
      ctx.abort()
    }
  })
  await sim.run(null, 40)
  context.diagnostic(`husbandry 3 stopped ${JSON.stringify({ stoppedAt, lines: stopped.lines, cancels, lying: items.lying(), inv: sim.inv(), at: sim.cell().toArray() })}`)
  assert.ok(stoppedAt, 'the stop came right after the last sheep was sheared')
  assert.equal(stopped.error && stopped.error.name, 'AbortError', 'a stop ends the task')
  assert.equal(s.gateOpen(), false, 'the gate is shut after the stop')
  assert.ok(s.outsidePen(), 'the bot left the pen after the stop')
  const woolAfterStop = sim.count('white_wool') + items.lyingCount('white_wool')
  assert.equal(woolAfterStop, woolSheared(s), 'every sheared wool is in the bag or on the ground (none lost)')
  const half = playedFairly(sim, walks, steps)

  chat('tend the pens')
  const again = await s.runQueued(40000)
  context.diagnostic(`husbandry 3 again ${JSON.stringify({ lines: again.lines, inv: sim.inv(), lying: items.lying(), log: animals.log })}`)
  assert.equal(again.error, undefined, String(again.error && again.error.stack))
  assert.match(again.lines.at(-1), /^Pens tended: bred (1 cow, 2 sheep|2 sheep, 1 cow)\.$/, again.lines.join(' | '))
  assert.equal(animals.animals('sheep').filter(e => !e.metadata[16] && !(e.metadata[17] & 0x10)).length, 0, 'every adult sheep sheared')
  assert.deepEqual(items.lying(), [], 'no item left on the ground: the wool of the stopped run was picked up too')
  assert.equal(sim.count('white_wool'), woolSheared(s), 'every wool sheared in both runs is in the bag')
  assert.equal(sim.count('wheat'), HB_WHEAT - 6, 'six wheat for three pairs')
  assert.equal(s.count('cow', true) + s.count('sheep', true), 3, 'three babies')
  assert.equal(s.count('sheep', false), 6, 'no sheep culled')
  s.ownKept()
  s.walterChestUntouched()
  s.penKept()
  assert.equal(s.gateOpen(), false)
  assert.ok(s.outsidePen())
  const fair = playedFairly(sim, walks, steps)
  context.diagnostic(`husbandry 3 ${JSON.stringify({ stoppedAt, half, againTicks: again.ticks, ...fair })}`)
})

// ================================================================ brain/ironfarm (CIV-20) ================================================================
// A rock mass (stone to y 67: its top is the deck, feet y 68) with, carved out of it:
//   the collection room   x 5..16, z 2..8, feet y 64 (ceiling y 66); a stone pillar at 13 64 5; the materials chest (Walter's stock of
//                         chests, hoppers and campfires, naming it is permission) at 6 64 8
//   the farm floor        F = 10 66 0: the build cells x 10..11, z 0..1 at y 64 (chests), 65 (hoppers), 66 (campfires) open to the room on
//                         their south side; above them the declared pit: y 67..68 open, a solid ring round the 2x2 at y 66 and 67
//   stairs                x 1..4, z 7..8, from the room (feet 64) up to the deck (feet 68)
//   a 1-wide corridor     x 17..18, z 5, 2 tall, from the room to the output bay x 19..23, z 2..8; the output chest at 22 64 5 holds
//                         Walter's own iron and bread
//   the villager pod      three villagers on the deck round 2 68 -6
// The bot starts on the deck, in sight of the villagers, and carries its own iron, a hopper and a chest of its own, tools and food.
const IF = { FLOOR: [10, 66, 0], POD: [2, 68, -6], MATERIALS: [6, 64, 8], OUTPUT: [22, 64, 5], start: [4.5, 68, -3.5] }
const IF_COLLECTORS = [[10, 64, 0], [11, 64, 0]]
const IF_CORRIDOR = [17, 18].flatMap(x => [[x, 64, 5], [x, 65, 5]])
const IF_PILLAR = [[13, 64, 5], [13, 65, 5]]
const IF_OWN = { iron_ingot: 7, hopper: 1, chest: 1, iron_pickaxe: 1, bread: 6, cobblestone: 16 }
const IF_STOCK = [{ name: 'chest', count: 3 }, { name: 'hopper', count: 5 }, { name: 'campfire', count: 6 }, { name: 'oak_log', count: 12 }]
const IF_OUTPUT = [{ name: 'iron_ingot', count: 10 }, { name: 'bread', count: 4 }]
const IF_RING = []
for (const y of [66, 67]) { for (const x of [10, 11]) { IF_RING.push([x, y, -1]); IF_RING.push([x, y, 2]) } for (const z of [0, 1]) { IF_RING.push([9, y, z]); IF_RING.push([12, y, z]) } }

function buildIronWorld(sim, { extra = () => {} } = {}) {
  sim.fill(-4, 58, -10, 26, 67, 12, 'stone')
  const carve = (x0, x1, y0, y1, z0, z1) => { for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) sim.clear(x, y, z) }
  carve(5, 16, 64, 65, 2, 8)                       // the collection room
  carve(10, 11, 64, 67, 0, 1)                      // the farm floor's cells and the pit's bottom layer (y 68 up is open air)
  for (const c of IF_CORRIDOR) sim.clear(...c)     // the corridor
  carve(19, 23, 64, 65, 2, 8)                      // the output bay
  for (const c of IF_PILLAR) sim.set(...c, 'stone')
  carve(4, 4, 65, 67, 7, 8); carve(3, 3, 66, 67, 7, 8); carve(2, 2, 67, 67, 7, 8); carve(5, 5, 66, 66, 7, 8)   // stairs up to the deck
  sim.set(...IF.MATERIALS, 'chest', { facing: 'north', type: 'single', waterlogged: false })
  sim.set(...IF.OUTPUT, 'chest', { facing: 'west', type: 'single', waterlogged: false })
  extra(sim)
}

async function ironWorld(context, { extra, lib } = {}) {
  const w = await world(context, { prefix: 'ironfarm-physics-', pos: IF.start, bounds: { x0: -6, x1: 28, y0: 56, y1: 80, z0: -12, z1: 14 }, inv: IF_OWN, build: sim => buildIronWorld(sim, { extra }) })
  const chests = installChests(w.sim, w.bot, [[IF.MATERIALS, IF_STOCK], [IF.OUTPUT, IF_OUTPUT]], w.rules, w.opens, w.refusals)
  let id = 900
  for (const [x, z] of [[1.5, -6.5], [2.5, -5.5], [3.5, -6.5]]) { const e = { id: ++id, name: 'villager', type: 'mob', position: new Vec3(x, 68, z), height: 1.95, width: 0.6, metadata: [] }; w.bot.entities[e.id] = e }
  const mod = (lib || require('../brain/ironfarm'))(w.api)
  const declare = () => {
    w.chat(`iron farm floor ${IF.FLOOR.join(' ')}`); w.chat(`iron farm pod ${IF.POD.join(' ')}`)
    w.chat(`iron farm materials ${IF.MATERIALS.join(' ')}`); w.chat(`iron farm output ${IF.OUTPUT.join(' ')}`)
  }
  const collected = (name) => IF_COLLECTORS.reduce((a, p) => a + chests.held(p, name), 0)
  // every iron ingot of the world: the bot's bag, the output chest, the collection chests (the golems' drops are added by the test)
  const ironTotal = () => w.sim.count('iron_ingot') + chests.held(IF.OUTPUT, 'iron_ingot') + collected('iron_ingot')
  const ownKept = (except = []) => { for (const [item, count] of Object.entries(IF_OWN)) if (!except.includes(item)) assert.equal(w.sim.count(item), count, `the bot's own ${item}`) }
  const builtKept = () => {
    assert.ok(IF_RING.every(c => w.sim.blockName(...c) === 'stone'), 'the pit ring stands')
    assert.ok(IF_PILLAR.every(c => w.sim.blockName(...c) === 'stone'), 'the pillar stands')
  }
  const floorDone = () => {
    const out = {}
    for (const s of require('../brain/ironfarm/plan').steps(IF.FLOOR)) { const b = w.bot.blockAt(new Vec3(...s.pos)); out[s.id] = b.name + (s.facing ? ':' + b.getProperties().facing : '') }
    return out
  }
  // only the farm floor's own cells may receive a block: the job never digs
  const floorOnly = { placeOk: p => require('../brain/ironfarm/plan').steps(IF.FLOOR).some(s => s.pos.join() === p.at.join() && s.block === p.name) }
  return { ...w, chests, mod, declare, collected, ironTotal, ownKept, builtKept, floorDone, floorOnly }
}
const FLOOR_BUILT = { 'chest-w': 'chest', 'chest-e': 'chest', 'hopper-nw': 'hopper:down', 'hopper-ne': 'hopper:down', 'hopper-sw': 'hopper:north', 'hopper-se': 'hopper:north', 'campfire-nw': 'campfire', 'campfire-ne': 'campfire', 'campfire-sw': 'campfire', 'campfire-se': 'campfire' }

test('ironfarm 1: "iron farm start" checks the villagers and the pit, builds the floor from Walter\'s materials chest (sneaking against containers, hoppers facing right) across the room, the deck and the stairs; then two golem drops are collected through the 1-wide corridor into the output chest: two renewals, renewable; reach, sight, reserves, own items', async context => {
  const s = await ironWorld(context)
  const { sim, chests, walks, steps, mod, chat } = s
  s.declare()
  assert.match(chat('iron farm start'), /^Iron farm: checking the villagers and the pit, then building the collection floor\./)
  const built = await s.runQueued(40000)
  context.diagnostic(`ironfarm 1 build ${JSON.stringify({ lines: built.lines, floor: s.floorDone(), inv: sim.inv(), materials: chests.contentsOf(IF.MATERIALS), held: mod.state().run.held })}`)
  assert.equal(built.error, undefined, String(built.error && built.error.stack))
  assert.match(built.lines.at(-1), /^Iron farm waiting: no new iron in the collection chest yet\. 0 new iron stored in all\.$/, built.lines.join(' | '))
  assert.deepEqual(s.floorDone(), FLOOR_BUILT, 'the floor stands as planned, hoppers facing into the chests')
  assert.deepEqual(chests.contentsOf(IF.MATERIALS), { chest: 1, hopper: 1, campfire: 2, oak_log: 12 }, 'exactly the floor\'s blocks were taken from the materials chest')
  assert.equal(mod.state().run.commissioned.baseline, 0)
  s.ownKept()
  const ironBefore = s.ironTotal()

  // two golems die over the floor: their iron and poppies are in the collection chests
  chests.add(IF_COLLECTORS[0], 'iron_ingot', 3); chests.add(IF_COLLECTORS[1], 'iron_ingot', 2); chests.add(IF_COLLECTORS[0], 'poppy', 2)
  chat('iron farm start')
  const first = await s.runQueued(30000)
  context.diagnostic(`ironfarm 1 first ${JSON.stringify({ lines: first.lines, output: chests.contentsOf(IF.OUTPUT) })}`)
  assert.equal(first.error, undefined, String(first.error && first.error.stack))
  assert.match(first.lines.at(-1), /^Iron farm collected: stored 5 iron \(5 new\)\. 5 new iron stored in all\.$/, first.lines.join(' | '))
  chests.add(IF_COLLECTORS[1], 'iron_ingot', 4); chests.add(IF_COLLECTORS[1], 'poppy', 1)
  chat('iron farm start')
  const second = await s.runQueued(30000)
  assert.equal(second.error, undefined, String(second.error && second.error.stack))
  assert.ok(second.lines.some(l => /^Renewable iron: the farm refilled 2 times after I emptied it, 9 new ingots stored\./.test(l)), second.lines.join(' | '))
  assert.deepEqual(chests.contentsOf(IF.OUTPUT), { iron_ingot: 10 + 9, bread: 4, poppy: 3 }, 'Walter\'s iron and bread stay, the farm\'s 9 iron and 3 poppies are added')
  assert.equal(s.collected('iron_ingot') + s.collected('poppy'), 0, 'the collection chests are emptied')
  assert.equal(s.ironTotal(), ironBefore + 9, 'iron conserved: the bag, the output and the collection chests')
  s.ownKept()
  const st = mod.state().run
  assert.deepEqual({ credited: st.totals.credited, stored: st.totals.stored, renewals: st.renewals.length, unlocked: !!st.unlocked }, { credited: 9, stored: 9, renewals: 2, unlocked: true })
  s.builtKept()
  s.opensInReach()
  const fair = playedFairly(sim, walks, steps, s.floorOnly)
  context.diagnostic(`ironfarm 1 ${JSON.stringify({ buildTicks: built.ticks, firstTicks: first.ticks, secondTicks: second.ticks, opens: s.opens.length, ...fair })}`)
})

// a player boxes the output chest in (every cell round it in the bay, y 64..65, and the cell above it): no way to reach or see it
const IF_OUTPUT_BOX = []
for (let x = 21; x <= 23; x++) for (let y = 64; y <= 65; y++) for (let z = 4; z <= 6; z++) if (!(x === 22 && y === 64 && z === 5)) IF_OUTPUT_BOX.push([x, y, z])
const boxOutput = sim => { for (const cell of IF_OUTPUT_BOX) sim.set(...cell, 'cobblestone') }

test('ironfarm 2: the output chest boxed in by a player (production escalate: true): the floor is built and commissioned (no needless trip to the output chest), the golem iron is collected, nothing is dug, and the stop says the farm\'s iron is in the bag', async context => {
  const s = await ironWorld(context, { extra: boxOutput })
  const { sim, chests, walks, steps, mod, chat } = s
  s.declare(); chat('iron farm start')
  const built = await s.runQueued(40000)
  context.diagnostic(`ironfarm 2 build ${JSON.stringify({ lines: built.lines, floor: s.floorDone() })}`)
  assert.equal(built.error, undefined, String(built.error && built.error.stack))
  assert.match(built.lines.at(-1), /^Iron farm waiting: no new iron in the collection chest yet\. 0 new iron stored in all\.$/, 'nothing to store is no reason to walk to the output chest: ' + built.lines.join(' | '))
  assert.equal(mod.state().open, true)
  chests.add(IF_COLLECTORS[0], 'iron_ingot', 5)
  const ironBefore = s.ironTotal()
  chat('iron farm start')
  const run = await s.runQueued(30000)
  context.diagnostic(`ironfarm 2 lines ${JSON.stringify(run.lines)} held ${JSON.stringify(mod.state().run.held)} walks ${JSON.stringify(walks.slice(-3))}`)
  assert.equal(run.error, undefined, String(run.error && run.error.stack))
  assert.match(run.lines.at(-1), /^Iron farm unreachable: cannot reach the output chest\. 0 new iron stored in all\. Job closed\. 5 iron from the farm are in my bag; "iron farm start" stores them\.$/, run.lines.join(' | '))
  assert.ok(IF_OUTPUT_BOX.every(cell => sim.blockName(...cell) === 'cobblestone'), 'the box stands')
  assert.equal(sim.count('iron_ingot'), IF_OWN.iron_ingot + 5, 'the farm\'s iron is carried, nothing dropped')
  assert.equal(mod.state().run.held.iron_ingot, 5, 'and booked as the farm\'s')
  assert.deepEqual(chests.contentsOf(IF.OUTPUT), { iron_ingot: 10, bread: 4 }, 'the output chest is untouched')
  assert.equal(s.ironTotal(), ironBefore, 'iron conserved')
  assert.ok(!s.opens.some(o => o.chest === IF.OUTPUT.join(',')), 'the output chest was never opened through the box')
  s.ownKept(['iron_ingot'])
  s.builtKept()
  s.opensInReach()
  const fair = playedFairly(sim, walks, steps, s.floorOnly)
  context.diagnostic(`ironfarm 2 ${JSON.stringify({ buildTicks: built.ticks, runTicks: run.ticks, ...fair })}`)
})

test('ironfarm 2 (mutation check): brain/ironfarm without escalate: false on its walk digs through the player\'s box to the output chest', async context => {
  const s = await ironWorld(context, { extra: boxOutput })
  const { makeIo } = mutant('../brain/ironfarm', '{ dig: false, escalate: false, ms: 60000 }', '{ dig: false, ms: 60000 }')
  const ctx = makeCtx(s.sim, s.bot)
  const io = makeIo({ bot: s.bot, S: s.skills, ctx, api: s.api, floor: IF.FLOOR })
  let done = false, reached
  s.skills.withCtx(ctx, () => io.goto(IF.OUTPUT)).then(value => { reached = value }, () => {}).finally(() => { done = true })
  await s.sim.run(() => done, 30000)
  assert.ok(s.sim.dug.length > 0, 'the escalating walk dug: ' + JSON.stringify(s.walks))
  assert.ok(s.sim.dug.some(dig => IF_OUTPUT_BOX.some(cell => cell.join() === dig.at.join())), 'through the player\'s box: ' + JSON.stringify(s.sim.dug))
  context.diagnostic(`ironfarm 2 mutant ${JSON.stringify({ reached, dug: s.sim.dug.map(d => d.name + '@' + d.at.join(',')) })}`)
})

// build and commission the floor (run 1), then a golem's drop in the collection chests
async function commissioned(s, iron = 5, poppies = 1) {
  s.declare(); s.chat('iron farm start')
  const built = await s.runQueued(40000)
  assert.equal(built.error, undefined, String(built.error && built.error.stack))
  assert.ok(s.mod.state().run.commissioned, built.lines.join(' | '))
  s.chests.add(IF_COLLECTORS[0], 'iron_ingot', iron); s.chests.add(IF_COLLECTORS[1], 'poppy', poppies)
  return built
}

test('ironfarm 3: the corridor to the output bay shuts while the bot carries the golem iron: nothing dug, the stop names the farm\'s iron in the bag; reopened, "iron farm start" stores exactly that iron and credits it once', async context => {
  const s = await ironWorld(context)
  const { sim, bot, chests, walks, steps, mod, chat } = s
  await commissioned(s, 5, 1)
  const ironBefore = s.ironTotal()
  let shutAt = null
  bot.on('physicsTick', () => {
    if (shutAt || sim.count('iron_ingot') <= IF_OWN.iron_ingot) return
    shutAt = { tick: sim.ticks, carried: sim.count('iron_ingot') - IF_OWN.iron_ingot }
    for (const c of IF_CORRIDOR) put(sim, bot, c, 'cobblestone')
  })
  chat('iron farm start')
  const blocked = await s.runQueued(30000)
  context.diagnostic(`ironfarm 3 blocked ${JSON.stringify({ shutAt, lines: blocked.lines, held: mod.state().run.held, inv: sim.inv() })}`)
  assert.equal(blocked.error, undefined, String(blocked.error && blocked.error.stack))
  assert.ok(shutAt, 'the corridor shut while the bot carried the farm\'s iron')
  assert.match(blocked.lines.at(-1), /^Iron farm unreachable: cannot reach the output chest\. 0 new iron stored in all\. Job closed\. 5 iron and 1 poppy from the farm are in my bag; "iron farm start" stores them\.$/, blocked.lines.join(' | '))
  assert.ok(IF_CORRIDOR.every(c => sim.blockName(...c) === 'cobblestone'), 'the shut corridor stands')
  assert.equal(sim.count('iron_ingot'), IF_OWN.iron_ingot + 5)
  assert.deepEqual(mod.state().run.held, { iron_ingot: 5, poppy: 1 })
  assert.equal(s.ironTotal(), ironBefore, 'iron conserved')
  const closed = playedFairly(sim, walks, steps, s.floorOnly)

  for (const c of IF_CORRIDOR) put(sim, bot, c, 'air')
  chat('iron farm start')
  const reopened = await s.runQueued(30000)
  context.diagnostic(`ironfarm 3 reopened ${JSON.stringify({ lines: reopened.lines, held: mod.state().run.held, output: chests.contentsOf(IF.OUTPUT), totals: mod.state().run.totals })}`)
  assert.equal(reopened.error, undefined, String(reopened.error && reopened.error.stack))
  assert.match(reopened.lines.at(-1), /5 new iron stored in all\.$/, reopened.lines.join(' | '))
  assert.deepEqual(chests.contentsOf(IF.OUTPUT), { iron_ingot: 15, bread: 4, poppy: 1 })
  assert.equal(sim.count('iron_ingot'), IF_OWN.iron_ingot, 'the bot\'s own iron stays, the farm\'s is stored')
  assert.deepEqual(mod.state().run.held, { iron_ingot: 0, poppy: 0 })
  assert.deepEqual({ credited: mod.state().run.totals.credited, stored: mod.state().run.totals.stored, collected: mod.state().run.totals.collected }, { credited: 5, stored: 5, collected: 5 }, 'credited once')
  assert.equal(s.ironTotal(), ironBefore)
  s.ownKept()
  s.builtKept()
  s.opensInReach()
  const fair = playedFairly(sim, walks, steps, s.floorOnly)
  context.diagnostic(`ironfarm 3 ${JSON.stringify({ shutAt, closed, reopenedTicks: reopened.ticks, ...fair })}`)
})

test('ironfarm 4: "iron farm stop" while the bot walks the golem iron to the output chest: the stop is clean and names the farm\'s iron in the bag; "iron farm start" stores it; nothing lost or credited twice', async context => {
  const s = await ironWorld(context)
  const { sim, chests, walks, steps, mod, chat } = s
  await commissioned(s, 4, 0)
  const ironBefore = s.ironTotal()
  chat('iron farm start')
  let stoppedAt = null
  const stopped = await s.runQueued(30000, {
    during: ctx => {
      if (stoppedAt || sim.count('iron_ingot') <= IF_OWN.iron_ingot || s.bot.entity.position.x < 14) return
      stoppedAt = { tick: sim.ticks, at: sim.cell().toArray(), line: chat('iron farm stop') }
      ctx.abort()
    }
  })
  context.diagnostic(`ironfarm 4 stopped ${JSON.stringify({ stoppedAt, lines: stopped.lines, held: mod.state().run.held, inv: sim.inv() })}`)
  assert.ok(stoppedAt, 'the stop came on the way to the output chest')
  assert.equal(stopped.error && stopped.error.name, 'AbortError')
  assert.match(stoppedAt.line, /^Iron farm job closed\. Say "iron farm start" to open it again\. 4 iron from the farm are in my bag; "iron farm start" stores them\.$/)
  assert.equal(mod.state().open, false)
  assert.equal(sim.count('iron_ingot'), IF_OWN.iron_ingot + 4)
  assert.equal(s.ironTotal(), ironBefore)
  const halted = playedFairly(sim, walks, steps, s.floorOnly)

  chat('iron farm start')
  const again = await s.runQueued(30000)
  context.diagnostic(`ironfarm 4 again ${JSON.stringify({ lines: again.lines, held: mod.state().run.held, output: chests.contentsOf(IF.OUTPUT) })}`)
  assert.equal(again.error, undefined, String(again.error && again.error.stack))
  assert.deepEqual(chests.contentsOf(IF.OUTPUT), { iron_ingot: 14, bread: 4 })
  assert.equal(sim.count('iron_ingot'), IF_OWN.iron_ingot)
  assert.equal(mod.state().run.totals.credited, 4, 'credited once')
  assert.equal(s.ironTotal(), ironBefore)
  s.ownKept()
  s.opensInReach()
  const fair = playedFairly(sim, walks, steps, s.floorOnly)
  context.diagnostic(`ironfarm 4 ${JSON.stringify({ stoppedAt, halted, againTicks: again.ticks, ...fair })}`)
})

// Off the centre of a cell next to the floor, brain/los.js and a real crosshair disagree: from (12,64,2), 0.2 south of its centre, chest-e
// (11,64,0) is hidden (no ray from the eye reaches any part of its shape first), yet los.js passes it (its aim points 0.45 from the cell centre lie in the
// air beside a 14/16-high chest). The bot once opened a collection chest that way (ironfarm 1 before the fix: refused by the lab, the job
// hung on "open timeout"). The stand-spot walk no longer ends there, so this pins the sight check itself: the bot walks to the cell, steps
// 0.2 south (real physics, sneaking), and io.readChest is asked from there.
async function readHidden(context, lib) {
  const s = await ironWorld(context)
  await commissioned(s, 3, 0)
  const ctx = makeCtx(s.sim, s.bot)
  const io = lib.makeIo({ bot: s.bot, S: s.skills, ctx, api: s.api, floor: IF.FLOOR })
  const { goals } = require('mineflayer-pathfinder')
  const { Vec3 } = require('vec3')
  const los = require('../brain/los')
  const target = IF_COLLECTORS[1], pos = new Vec3(...target)
  let done = false, read, view
  s.skills.withCtx(ctx, async () => {
    await s.skills.goto(new goals.GoalBlock(12, 64, 2), { dig: false, escalate: false, ms: 60000 })
    // sneak towards (12.5, 2.7), steering every tick, and stop on it
    const spot = new Vec3(12.5, 64, 2.7), flat = () => Math.hypot(s.bot.entity.position.x - spot.x, s.bot.entity.position.z - spot.z)
    s.bot.setControlState('sneak', true)
    for (let i = 0; i < 120 && flat() > 0.04; i++) {
      await s.bot.lookAt(new Vec3(spot.x, s.bot.entity.position.y + 1.62, spot.z), true)
      s.bot.setControlState('forward', true)
      await s.sim.run(() => true, 1)
      s.bot.setControlState('forward', false)
      await s.sim.run(() => true, 1)
    }
    await s.skills.wait(500)
    s.bot.setControlState('sneak', false)
    const eye = s.skills.eye()
    view = { feet: s.bot.entity.position.toArray().map(v => +v.toFixed(2)), lenient: los.blockVisibleFrom(s.bot, eye, pos), crosshair: s.rules.seen(s.bot.blockAt(pos)) }
    return io.readChest(target)
  }).then(value => { read = value }, e => { read = { thrown: e.message } }).finally(() => { done = true })
  await s.sim.run(() => done, 30000)
  return { s, read, view, at: s.sim.cell().toArray() }
}

test('ironfarm 5: a collection chest hidden from a spot 0.2 off a cell centre is not opened (crosshair on its shape, not the lenient los points)', async context => {
  const { s, read, view, at } = await readHidden(context, require('../brain/ironfarm'))
  context.diagnostic(`ironfarm 5 ${JSON.stringify({ at, view, read, refusals: s.refusals })}`)
  assert.deepEqual(at, [12, 64, 2])
  assert.deepEqual([view.lenient, view.crosshair], [true, false], 'the spot where los.js and a crosshair disagree')
  assert.deepEqual(read, { error: 'not in reach or not in view' })
  assert.deepEqual(s.refusals, [], 'no open through the blocks was tried')
})

test('ironfarm 5 (mutation check): with brain/los.js canSee as the sight check, the bot tries to open the hidden collection chest through the blocks in front of it', async context => {
  const lib = mutant('../brain/ironfarm', 'return d <= 4.5 && sees(S.eye(), vec(pos)) ? b : null', 'return d <= 4.5 && S.canSee(b) ? b : null')
  const { s, read, view, at } = await readHidden(context, lib)
  context.diagnostic(`ironfarm 5 mutant ${JSON.stringify({ at, view, read, refusals: s.refusals })}`)
  assert.deepEqual(at, [12, 64, 2])
  assert.deepEqual([view.lenient, view.crosshair], [true, false])
  assert.notDeepEqual(read, { error: 'not in reach or not in view' })
  assert.ok(s.refusals.some(r => r.chest === IF_COLLECTORS[1].join(',')), 'the lab refused an open through the blocks: ' + JSON.stringify(s.refusals))
})
