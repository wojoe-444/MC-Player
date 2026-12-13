'use strict'
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')
const { Scheduler } = require('../brain/scheduler')
const { createReflexes } = require('../brain/reflexes')
const WM = require('../brain/memory/world')
const { eyeOf, blockVisibleFrom } = require('../brain/los')
const raycast = require('prismarine-world/src/worldsync').prototype.raycast

async function turn({ root, world, mode, publish }) {
  const statePath = f => path.join(root, 'ozo', f)
  fs.mkdirSync(statePath(''), { recursive: true })
  const policy = approach => fs.writeFileSync(statePath('teaching.json'), JSON.stringify({
    world, writer: 'ozo', choice: 'share', publicCentre: { x: 0, y: 64, z: 0 }, radius: 16, approach
  }))
  policy(mode !== 'denied')
  const target = new Vec3(5, 65, 1)
  const entity = { position: new Vec3(0.5, 64, publish || mode === 'visible' ? 1.5 : 0.5),
    yaw: Math.PI, onGround: true, velocity: new Vec3(0, 0, 0), effects: {} }
  const changes = [], keys = {}
  const bot = Object.assign(new EventEmitter(), {
    username: 'OzoOffline', game: { dimension: 'overworld' }, entity, entities: {},
    time: { age: publish ? 100 : 140, timeOfDay: 600 }, health: 20, food: 20,
    inventory: { items: () => [{ name: 'coal', count: 8 }] },
    _ap: { active: () => true, S: { inZone: () => true, noDigAt: () => false,
      isEstablished: () => false, zoneRefuses: () => false } },
    pathfinder: { movements: { canDig: false }, isMoving: () => false, isMining: () => false, isBuilding: () => false },
    getControlState: k => !!keys[k],
    setControlState(k, v) { changes.push([k, v]); keys[k] = v },
    world: { raycast, getBlock: p => bot.blockAt(p.floored()) },
    blockAt(position) {
      const { x, y, z } = position
      if (x === 0 && z === 1 && y === 63 && mode === 'gap') return null
      if (x === 0 && z === 1 && y === 64 && mode === 'ladder') return { name: 'ladder', position, shapes: [] }
      const wall = !publish && x === 1 && (z === 0 || (mode === 'hidden' && z === 1)) && y <= 66
      const name = position.equals(target) ? (publish ? 'coal_ore' : 'copper_ore') :
        wall || y === 63 ? 'stone' : 'air'
      return { position, name, skyLight: 15, boundingBox: name === 'air' ? 'empty' : 'block',
        shapes: name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]] }
    }
  })
  const scheduler = new Scheduler(), reflexes = createReflexes()
  const nav = { guard: { inDanger: () => false }, stuck: {} }
  const api = { bot, scheduler, statePath, reflexes, nav: { nav }, worldId: world,
    boardDir: path.join(root, 'board'), boardWriter: 'ozo' }
  const { mem, observer } = WM.attach({ bot, api, dir: statePath('memory'), legacy: false })
  bot._memory = { world: mem }
  const cell = () => mem.cellsNear('overworld', target, 0)[0]?.rec
  if (publish) assert.ok(mem.observeBlock({ pos: target, via: 'sight', eye: eyeOf(bot), name: 'coal_ore' }).ok)
  if (mode === 'newer') {
    entity.position.z = 1.5
    observer.sample()
    entity.position.z = 0.5
  }
  assert.equal(blockVisibleFrom(bot, eyeOf(bot), target), !!publish || mode === 'visible')
  assert.ok(require('../brain/board')(api))
  // Let the ordinary first scheduled sample run before any idle offer.
  await new Promise(resolve => setTimeout(resolve, 560))
  assert.ok(observer.status().running && observer.stats.samples > 0)
  const before = cell()?.k
  if (mode === 'unarmed') fs.unlinkSync(statePath('coal-vantage.json'))
  if (mode === 'changed') {
    const file = statePath('coal-vantage.json')
    const saved = JSON.parse(fs.readFileSync(file))
    fs.writeFileSync(file, JSON.stringify({ ...saved, proof: 'mismatch' }))
  }
  if (mode === 'pickup') bot.entities.item = { position: entity.position.offset(0, 0, 2) }
  if (mode === 'stale') scheduler.on('start', () => { bot.time.age = 6101 })
  if (mode === 'claim') reflexes.register({ name: 'other', claims: ['body'] }).claim('body')
  if (mode === 'refused') bot.setControlState = () => {}
  scheduler.tick()
  await new Promise(resolve => setImmediate(resolve))
  for (let i = 0; keys.forward && i < 8; i++) {
    entity.position.z += 0.18
    if (mode === 'revoke') policy(false)
    if (mode === 'abort') scheduler.userStop()
    if (mode === 'private') api.privateZones = () => [target]
    if (mode === 'danger') bot.health = 5
    if (mode === 'leisure') bot.time.timeOfDay = 2000
    if (mode === 'expired') bot.time.age = 6101
    if (mode === 'lost') fs.writeFileSync(statePath(fs.readdirSync(statePath('')).find(
      f => /^coal-feedback-.*\.json$/.test(f))), '{}')
    if (mode === 'passive') observer.sample()
    if (mode === 'handoff') {
      nav.current = { label: 'replacement' }
      bot.emit('physicsTick')
      assert.equal(keys.forward, true)
      break
    }
    bot.emit('physicsTick')
  }
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(observer.stats.errors, 0)
  assert.equal(bot.listenerCount('physicsTick'), 0)
  assert.notEqual(reflexes.holder('body'), 'board.teaching')
  const records = bot._board.view({ kind: 'fact', includeDead: true }).records
  const files = fs.readdirSync(statePath('')).filter(f => /^coal-feedback-.*\.json$/.test(f))
  const events = files.flatMap(f => {
    const log = statePath(f + '.jsonl')
    return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(s => JSON.parse(s).event) : []
  })
  const result = { changes, before, cell: cell(), records, claims: files.length, events }
  observer.stop()
  mem.dispose()
  process.stdout.write(JSON.stringify(result))
}
turn(JSON.parse(process.argv[2])).catch(e => { console.error(e); process.exitCode = 1 })
