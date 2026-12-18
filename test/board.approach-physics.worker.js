'use strict'
// One restart of Ozo's full teaching module (board, world memory, observer,
// scheduler, reflexes, step.js) on mineflayer's physics plugin with real
// prismarine blocks. Driven by board.approach-physics.e2e.test.js.
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { Scheduler } = require('../brain/scheduler')
const { createReflexes } = require('../brain/reflexes')
const WM = require('../brain/memory/world')
const { eyeOf, blockVisibleFrom } = require('../brain/los')
const H = require('./board.approach-physics.helpers')

const SLIT = c => c.x === 3 && c.y >= 64 && c.y <= 67 && c.z >= -3 && c.z <= 6 && !(c.y === 65 && c.z === 3) ? 'stone' : null

async function turn({ root, world, mode, publish, dir }) {
  const statePath = f => path.join(root, 'ozo', f)
  fs.mkdirSync(statePath(''), { recursive: true })
  fs.writeFileSync(statePath('teaching.json'), JSON.stringify({
    world, writer: 'ozo', choice: 'share', publicCentre: { x: 0, y: 64, z: 0 }, radius: 16, approach: true
  }))
  const slit = mode === 'slit'
  const L = H.layout(dir, slit ? [4, 65, 3] : undefined)
  const terrain = H.makeTerrain(L, { wall: !publish && !slit, extra: slit ? SLIT : undefined,
    targetName: publish ? 'coal_ore' : 'copper_ore' })
  const start = (publish ? L.to : L.from).offset(0.5, 0, 0.5)
  const { bot, changes, tick } = H.makeBot({ L, terrain, start, yaw: L.yaw })
  for (let i = 0; i < 3; i++) tick() // resting state: on ground, vy -0.0784
  Object.assign(bot, {
    time: { age: publish ? 100 : 140, timeOfDay: 600 },
    inventory: { slots: [], items: () => [{ name: 'coal', count: 8 }] },
    _ap: { active: () => true, S: { inZone: () => true, noDigAt: () => false, isEstablished: () => false, zoneRefuses: () => false } },
    pathfinder: { movements: { canDig: false }, isMoving: () => false, isMining: () => false, isBuilding: () => false }
  })
  const target = L.target
  const scheduler = new Scheduler(), reflexes = createReflexes()
  const nav = { guard: { inDanger: () => false }, stuck: {} }
  const api = { bot, scheduler, statePath, reflexes, nav: { nav }, worldId: world,
    boardDir: path.join(root, 'board'), boardWriter: 'ozo' }
  // Only the observer's first scheduled sample (500 ms, awaited below) belongs to a turn. Its 2 s repeat is wall-clock: on a loaded machine a turn
  // outlived it, the publishing turn re-sighted the coal after publication (the cell's t and n moved), and the next turn rightly refused to walk
  // (teaching.js recheck: the cell no longer matches coal-publication.json). Push the repeat past any turn so load cannot add samples.
  const { mem, observer } = WM.attach({ bot, api, dir: statePath('memory'), legacy: false, cfg: { observer: { everyMs: 3600000 } } })
  bot._memory = { world: mem }
  const cell = () => mem.cellsNear('overworld', target, 0)[0]?.rec
  // Which eye made an accepted sight of the target, outside observer.sample().
  const looks = []
  const observeBlock = mem.observeBlock.bind(mem)
  let sampling = false
  const sample = observer.sample.bind(observer)
  observer.sample = (...a) => { sampling = true; try { return sample(...a) } finally { sampling = false } }
  mem.observeBlock = o => {
    const r = observeBlock(o)
    if (!sampling && o.pos && target.equals(o.pos)) {
      const e = o.eye || {}, c = L.from.offset(0.5, 0, 0.5)
      looks.push({ along: (e.x - c.x) * L.d.x + (e.z - c.z) * L.d.z, ok: !!r.ok && !r.rejected })
    }
    return r
  }
  if (publish) assert.ok(mem.observeBlock({ pos: target, via: 'sight', eye: eyeOf(bot), name: 'coal_ore' }).ok)
  looks.length = 0
  assert.equal(blockVisibleFrom(bot, eyeOf(bot), target), !!publish)
  assert.ok(require('../brain/board')(api))
  await new Promise(resolve => setTimeout(resolve, 560)) // the observer's first scheduled sample
  assert.ok(observer.status().running && observer.stats.samples > 0)
  const before = cell()?.k
  scheduler.tick()
  await new Promise(resolve => setImmediate(resolve))
  const trace = []
  for (let i = 1; i <= 20; i++) {
    if (mode === 'passive' && bot.getControlState('forward')) observer.sample()
    tick()
    const rel = bot.entity.position.minus(L.from.offset(0.5, 0, 0.5))
    trace.push({ along: rel.dot(L.d), forward: bot.getControlState('forward') })
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(observer.stats.errors, 0, observer.stats.lastError)
  assert.equal(bot.listenerCount('physicsTick'), 0)
  assert.notEqual(reflexes.holder('body'), 'board.teaching')
  const records = bot._board.view({ kind: 'fact', includeDead: true }).records
  const files = fs.readdirSync(statePath('')).filter(f => /^coal-feedback-.*\.json$/.test(f))
  const events = files.flatMap(f => {
    const log = statePath(f + '.jsonl')
    return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(s => JSON.parse(s).event) : []
  })
  const vantage = fs.existsSync(statePath('coal-vantage.json')) ? JSON.parse(fs.readFileSync(statePath('coal-vantage.json'))).at : null
  const result = { changes, before, cell: cell(), records, claims: files.length, events, looks, vantage,
    finalCell: bot.entity.position.floored(), to: L.to, forward: bot.getControlState('forward'),
    pressedTicks: trace.filter(t => t.forward).length, maxAlong: Math.max(...trace.map(t => t.along)),
    visibleAtRest: blockVisibleFrom(bot, eyeOf(bot), target) }
  observer.stop()
  mem.dispose()
  process.stdout.write(JSON.stringify(result))
}
turn(JSON.parse(process.argv[2])).catch(e => { console.error(e); process.exitCode = 1 })
