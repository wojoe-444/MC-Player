'use strict'
// Synthetic harness for #617's one forward step (brain/board/step.js) on the
// installed movement stack: mineflayer's own physics plugin (setControlState,
// getControlState, look, the 50 ms tick with catch-up), prismarine-physics,
// real prismarine-block collision shapes and the prismarine-world ray. The
// scheduler, reflex registry and step module are the production ones. Only the
// teaching callbacks (consent, claim verification, cell and final look) are
// thin stand-ins so one process can run many starts. No server, no network.
const fs = require('fs')
const path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')
const { PlayerState } = require('prismarine-physics')
const physicsPlugin = require('mineflayer/lib/plugins/physics')
const conv = require('mineflayer/lib/conversions')
const raycast = require('prismarine-world/src/worldsync').prototype.raycast
const { Scheduler } = require('../brain/scheduler')
const { createReflexes } = require('../brain/reflexes')
const { eyeOf, blockVisibleFrom } = require('../brain/los')
const createStep = require('../brain/board/step')

const VERSION = '1.21.6'
const registry = require('prismarine-registry')(VERSION)
const Block = require('prismarine-block')(registry)

// Canonical layout facing +z: start cell (0,64,0), approved cell (0,64,1),
// target (5,65,1), a wall column at x=1 z=0 that hides the target from the
// start. Rotations by quarter turns about the start cell give the other
// three cardinal approaches with identical geometry.
const DIRS = { south: 0, west: 1, north: 2, east: 3 }
function rot(k, x, z) {
  for (let i = 0; i < k; i++) [x, z] = [-z, x]
  return [x, z]
}
function layout(dir = 'south', target = [5, 65, 1]) {
  const k = DIRS[dir]
  const cell = (x, y, z) => { const [a, b] = rot(k, x, z); return new Vec3(a, y, b) }
  const local = p => { let [x, z] = [p.x, p.z]; for (let i = 0; i < (4 - k) % 4; i++) [x, z] = [-z, x]; return { x, y: p.y, z } }
  const d = cell(0, 0, 1)
  return { k, cell, local, d, from: cell(0, 64, 0), to: cell(0, 64, 1), target: cell(...target),
    yaw: Math.atan2(-d.x, -d.z) }
}

function makeBlock(name, position) {
  if (!name) return null // an unloaded chunk
  const b = Block.fromStateId(registry.blocksByName[name].defaultState, 0)
  b.position = position
  b.skyLight = 15
  b.light = 15
  return b
}

// world(p) -> block name; extra(localCell) may override the canonical layout.
function makeTerrain(L, { wall = true, extra = () => null, targetName = 'copper_ore', unloaded = () => false } = {}) {
  return position => {
    if (unloaded()) return null
    const p = position.floored()
    const c = L.local(p)
    const o = extra(c, p)
    if (o) return o
    if (p.equals(L.target)) return targetName
    if (c.y === 63) return 'stone'
    if (wall && c.x === 1 && c.z === 0 && c.y <= 66) return 'stone'
    return 'air'
  }
}

// A bot whose movement API is mineflayer's physics plugin, driven either by
// manual ticks (deterministic) or by the plugin's own 50 ms interval (real).
function makeBot({ L, terrain, start, yaw, version = VERSION }) {
  const client = Object.assign(new EventEmitter(), { state: 'play', packets: [], write(name, data) { this.packets.push(name) } })
  const bot = Object.assign(new EventEmitter(), {
    version, registry, supportFeature: registry.supportFeature, _client: client,
    username: 'OzoOffline', isAlive: true, game: { dimension: 'overworld', gameMode: 'survival' },
    entity: { position: start.clone(), velocity: new Vec3(0, 0, 0), yaw, pitch: 0, onGround: true, height: 1.8,
      eyeHeight: 1.62, effects: {}, isInWater: false, isInLava: false },
    entities: {}, time: { age: 140, timeOfDay: 600 }, health: 20, food: 20,
    inventory: { slots: [], items: () => [] },
    blockAt(position) { const p = position.floored(); return makeBlock(terrain(p), p) }
  })
  bot.entities.self = bot.entity
  bot.world = { raycast, getBlock: p => bot.blockAt(p) }
  physicsPlugin(bot, {})
  const changes = []
  const set = bot.setControlState
  bot.setControlState = (k, v) => { changes.push([k, v]); set(k, v) }
  const world = { getBlock: p => bot.blockAt(p, false) }
  function tick() {
    if (bot.blockAt(bot.entity.position) == null) return
    bot.physics.simulatePlayer(new PlayerState(bot, bot.controlState), world).apply(bot)
    bot.emit('physicsTick')
  }
  // The plugin's own loop: login starts its interval, a server position packet
  // enables physics, end stops it.
  function realLoop() {
    bot.emit('login')
    const p = bot.entity.position
    client.emit('position', { x: p.x, y: p.y, z: p.z, yaw: conv.toNotchianYaw(bot.entity.yaw), pitch: 0, flags: {}, teleportId: 1 })
    return () => bot.emit('end')
  }
  return { bot, changes, tick, realLoop }
}

// Builds one approach on the production step module and returns hooks for a
// test to drive. `allowed`, `stillValid`, `cellRecord` may be swapped mid-run.
function setup({ dir = 'south', target, offset = { along: 0, side: 0 }, yawError = 0, terrainOpts, root, settle = 3 }) {
  const L = layout(dir, target)
  const terrain = makeTerrain(L, terrainOpts)
  const centre = c => c.offset(0.5, 0, 0.5)
  const side = new Vec3(L.d.z, 0, -L.d.x)
  const vantage = centre(L.to)
  const { bot, changes, tick, realLoop } = makeBot({ L, terrain, start: vantage, yaw: L.yaw })
  fs.mkdirSync(root, { recursive: true })
  const statePath = f => path.join(root, f)
  const scheduler = new Scheduler()
  const reflexes = createReflexes()
  const nav = { current: null, digDepth: 0, guard: { escaping: false, inDanger: () => false }, stuck: { maneuvering: false } }
  bot._ap = { S: { zoneRefuses: () => false, isEstablished: () => false } }
  bot.pathfinder = { goal: null, movements: { canDig: false }, isMoving: () => false, isMining: () => false, isBuilding: () => false,
    setGoal(g) { this.goal = g; bot.clearControlStates() } }
  const api = { bot, scheduler, reflexes, statePath, nav: { nav } }
  const hooks = { allowed: () => true, stillValid: () => true, cellRecord: () => undefined, looks: [] }
  const read = f => JSON.parse(fs.readFileSync(f, 'utf8'))
  const step = createStep({
    api, read,
    cell: p => hooks.cellRecord(p),
    willing: moving => moving ? (p => hooks.allowed(p)) : undefined,
    verify: () => hooks.stillValid(),
    observe(p) {
      const eye = eyeOf(bot)
      const seen = blockVisibleFrom(bot, eye, p)
      hooks.looks.push({ eye, pos: bot.entity.position.clone(), seen })
      return seen ? bot.blockAt(p).name : undefined
    }
  })
  // Publication at the vantage: remember() is the production write path.
  // Idle ticks reach the resting state real physics keeps (vy -0.0784, on
  // ground). settle: 0 keeps the hand-made state used by the older fixture.
  const rest = () => { for (let i = 0; i < settle; i++) tick() }
  rest()
  const saved = { world: 'campaign:approach:1', seq: 1, seenAt: 100, count: 1 }
  fs.writeFileSync(statePath('coal-publication.json'), JSON.stringify(saved))
  step.remember(saved)
  const remembered = fs.existsSync(statePath('coal-vantage.json'))
  // Move to the start cell, rotated start offset and yaw error, at rest.
  bot.entity.position = centre(L.from).plus(L.d.scaled(offset.along)).plus(side.scaled(offset.side))
  bot.entity.velocity = new Vec3(0, 0, 0)
  bot.entity.yaw = L.yaw + yawError
  bot.entity.onGround = true
  rest()
  const p = L.target
  const job = { p, receipt: { seenAt: 100, count: 1 }, file: statePath('coal-feedback-x.json') }
  const route = step.route(job, p2 => hooks.allowed(p2))
  const local = pos => {
    const rel = pos.minus(centre(L.from))
    return { along: rel.dot(L.d), side: rel.dot(side), y: pos.y }
  }
  function events() {
    const f = job.file + '.jsonl'
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').map(s => JSON.parse(s).event) : []
  }
  return { L, bot, changes, tick, realLoop, scheduler, reflexes, nav, api, hooks, step, job, route, remembered, local, events,
    visibleFromStart: blockVisibleFrom(bot, eyeOf(bot), p),
    visibleFromVantage: blockVisibleFrom(bot, eyeOf(bot, vantage), p) }
}

// Dispatch the walk as a real scheduler task. Returns a promise for its end.
function dispatch(s) {
  const job = { ...s.job, route: s.route }
  let done
  const ended = new Promise(resolve => { done = resolve })
  s.scheduler.submit({ name: 'board.teaching', priority: 10, run: async ctx => {
    try { return await s.step.walk(ctx, job) } finally { done() }
  } })
  s.scheduler.pump()
  return ended
}

const turn = () => new Promise(resolve => setImmediate(resolve))

// Manual physics: `perMacrotask` ticks per event-loop turn models mineflayer's
// catch-up (up to 4 ticks in one doPhysics call) before the step's continuation.
async function drive(s, { ticks = 30, perMacrotask = 1, during = () => {} } = {}) {
  const trace = []
  for (let i = 1; i <= ticks; i++) {
    during(i, s)
    s.tick()
    const { along, side, y } = s.local(s.bot.entity.position)
    const v = s.bot.entity.velocity
    trace.push({ i, along, side, y, v: Math.hypot(v.x, v.z), forward: s.bot.getControlState('forward') })
    if (i % perMacrotask === 0) await turn()
  }
  await turn()
  return trace
}

module.exports = { layout, makeTerrain, makeBot, setup, dispatch, drive, turn, registry, DIRS }
