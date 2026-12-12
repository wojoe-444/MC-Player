'use strict'
// Each invocation is a fresh bot process. Only the board directory is shared.
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')
const goals = require('mineflayer-pathfinder/lib/goals')
const { Scheduler } = require('../brain/scheduler')
const WM = require('../brain/memory/world')
const board = require('../brain/board')

async function main(o) {
  const teacher = o.writer === 'ozo'
  const statePath = f => path.join(o.dir, f)
  fs.mkdirSync(o.dir, { recursive: true })
  const target = new Vec3(10, 65, 0)
  const here = new Vec3(8, 64, 0)
  const bag = [{ name: 'stone_pickaxe', count: 1 }]
  if (o.fuel ?? teacher) bag.push({ name: 'coal', count: 8 })
  const walks = [], reads = [], errors = []
  const bot = Object.assign(new EventEmitter(), {
    username: o.writer + 'Offline', game: { dimension: 'overworld' },
    time: { age: o.age ?? 100, timeOfDay: o.tod ?? 600 },
    entity: { position: teacher ? here : new Vec3(0, 64, 0) },
    health: o.health ?? 20, food: 20, inventory: { items: () => bag },
    _ap: { active: () => !o.paused, S: { inZone: () => true, noDigAt: p => o.protected && p.x === 10 } },
    world: { raycast: () => o.wall ? { position: new Vec3(9, 65, 0) } : null },
    blockAt(p) {
      if (p.equals(target)) {
        reads.push(bot.entity.position.x)
        if (o.unloaded) return null
        return { name: o.actual || 'coal_ore', position: p }
      }
      return { name: 'air', skyLight: o.dark ? 0 : 15 }
    }
  })
  function consent(choice) {
    fs.writeFileSync(statePath('teaching.json'), JSON.stringify({
      world: o.world, writer: o.writer, choice, publicCentre: { x: 0, y: 64, z: 0 }, radius: o.radius || 20
    }))
  }
  consent(o.decline ? 'decline' : teacher ? 'share' : 'follow')
  const scheduler = new Scheduler()
  const starts = []
  scheduler.on('start', task => starts.push([task.name, task.priority]))
  scheduler.on('failed', (_, e) => errors.push(e.message))
  const api = { bot, scheduler, statePath, goals, boardDir: o.board, boardWriter: o.writer, worldId: o.world,
    nav: { async goto(goal, opts) {
      if (!(opts.pickupSignal instanceof AbortSignal)) errors.push('missing AbortSignal')
      walks.push({ x: goal.x, y: goal.y, z: goal.z, escalate: opts.escalate, noLadders: opts.noLadders,
        before: mem.digest().cells })
      if (o.refuseDuring) consent('decline')
      if (o.danger) bot.health = 4
      if (o.preempt) scheduler.submit({ name: 'eat', priority: 70, run: () => new Promise(() => {}) })
      if (o.stop) scheduler.userStop()
      if (o.cancel) { bot._ap.enabled = false; scheduler.cancel('autopilot') }
      if (o.chatDuring) scheduler.noteChat()
      if (o.throwWalk) throw Error('no route')
      if (o.autonomy) { scheduler.tick(); bot._ap.ensureTask() }
      if ((o.stop || o.cancel || o.preempt || o.chatDuring) && !opts.pickupSignal.aborted) errors.push('missed abort')
      if (opts.isAborted() || o.unreachable) return { ok: false }
      if (!o.falseArrival) bot.entity.position = here
      return { ok: true }
    } } }
  const { mem } = WM.attach({ bot, api, dir: statePath('memory'), observe: false, legacy: false })
  bot._memory = { world: mem, brief: () => ({ holds: o.hold ? [{ step: 'coal' }] : [] }) }
  if (o.private) assert.ok(mem.setPlace('vault', here, { own: 'self' }).ok)
  if (o.seen) {
    // A past local look, before the current terrain or obstruction.
    const old = o.wall
    o.wall = false
    assert.ok(mem.observeBlock({ pos: target, name: o.seen, via: 'sight', eye: here.offset(0, 1.62, 0), own: o.owner }).ok)
    if (o.depleted) mem.observeBlock({ pos: target, name: 'air', via: 'sight', eye: here.offset(0, 1.62, 0) })
    o.wall = old
    reads.length = 0
  }
  let driver
  if (o.autonomy) {
    Object.assign(bot, {
      version: '1.21.6', entities: {}, clickWindow() {}, equip() {}, unequip() {}
    })
    Object.assign(api, { log() {}, commands: { add() {} }, PRIORITY: require('../brain/scheduler').PRIORITY })
    fs.writeFileSync(statePath('think-off'), '')
    driver = require('../brain/autopilot')(api)
    const { G } = driver.ap
    // The real picker and fallback, with no unmet needs except a selected fixture.
    G.state.home = [4, 64, 0]
    G.steps.length = 0
    if (o.need) G.steps.push({ id: o.need, need: () => true, run: async () => true })
    if (o.chat) scheduler.noteTalk()
    if (o.gate) scheduler.setGate({ names: new Set(), check: () => false })
    if (o.sleeping) bot.isSleeping = true
    if (o.stale) scheduler.on('start', t => { if (t.name === 'board.teaching') bot.time.age += 6100 })
    if (o.queued) scheduler.on('start', t => {
      if (t.name === 'autopilot') scheduler.submit({ name: 'farm', priority: 40, run() {} })
    })
  }
  assert.ok(board(api))
  if (o.digMode) bot.pathfinder = { movements: { canDig: true } }
  if (o.disabled) scheduler.setEnabled('board.teaching', false)
  if (o.original) delete api.offerTeaching
  if (o.busy) bot._board.fact = () => ({ ok: false, code: 'busy' })
  if (o.job) scheduler.submit({ name: 'existing', priority: 35, run: () => new Promise(() => {}) })
  driver?.start()
  scheduler.tick()
  for (let i = 0; driver && i < 5; i++) await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  scheduler.pump()
  assert.deepEqual(errors, [])
  const records = bot._board.view({ kind: 'fact' }).records
  const out = { pid: process.pid, walks, reads, records, enabled: scheduler.routines.has('board.teaching'),
    cell: mem.cellsNear('overworld', target, 0)[0]?.rec, permission: bot._board.permission().granted,
    running: scheduler.running?.name, starts, tasks: scheduler.tasks.map(t => [t.name, t.status]),
    step: driver?.ap.G.lastStep, error: driver?.ap.lastError }
  driver?.stop()
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
  mem.dispose()
  process.stdout.write(JSON.stringify(out))
}
main(JSON.parse(process.argv[2])).catch(e => { console.error(e); process.exit(1) })
