const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const vm = require('node:vm')
const source = require('node:fs').readFileSync(require.resolve('../brain/survival'), 'utf8')

// Private clock, timers and files. No global patches or connection to a game.
function fixture(reset = '1', delay = 0) {
  let now = 0
  const intervals = new Set(), deadlines = new Set()
  const bot = Object.assign(new EventEmitter(), {
    username: 'Test', time: { age: 100, timeOfDay: 13000 }, health: 20,
    entity: { position: { x: 1.2, y: 64, z: -2.8 } },
    inventory: { slots: [], items() { f.scans++; return f.items } },
    chat(command) { f.commands.push(command) }
  })
  const f = {
    bot, intervals, deadlines, commands: [], events: [], writes: [], items: [],
    scans: 0, serializations: 0, attempts: 0, blocked: 0, failures: 0,
    summary() { return JSON.parse(f.writes.at(-1)) },
    tick(age = bot.time.age + 100) {
      now += 5000
      bot.time.age = age
      for (const fn of intervals) fn()
    },
    expire() {
      now += 1500
      for (const fn of deadlines) { deadlines.delete(fn); fn() }
    },
    start() {
      const mod = { exports: {} }
      vm.runInNewContext(source, {
        module: mod, require: name => {
          if (name === './meta.json') return {}
          assert.equal(name, 'fs')
          return files
        },
        process: { env: { SURVIVAL_TIME_RESET: reset } },
        Date: class extends Date { constructor() { super(now) } static now() { return now } },
        JSON: { parse: JSON.parse, stringify(value, ...args) {
          if (value.lives) f.serializations++
          return JSON.stringify(value, ...args)
        } },
        setInterval(fn, ms) { assert.equal(ms, 5000); intervals.add(fn); return fn },
        setTimeout(fn, ms) { assert.equal(ms, 1500); deadlines.add(fn); return fn },
        clearInterval: fn => intervals.delete(fn), clearTimeout: fn => deadlines.delete(fn)
      })
      f.handle = mod.exports({ bot, statePath: name => name })
      f.handle.start()
    }
  }
  const files = {
    readFileSync() { return f.writes.at(-1) || '{"lives":[]}' },
    appendFileSync(name, line) { f.events.push([name, line]) },
    writeFileSync(name, body) {
      f.attempts++
      if (delay) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay)
      f.blocked += delay
      if (f.failures) { f.failures--; throw Error('synthetic write failure') }
      f.writes.push(body)
      f.filename = name
    }
  }
  return f
}

test('idle scans still observe inventory and status without serializing history', t => {
  const f = fixture('1', 1)
  f.start()
  for (let i = 0; i < 120; i++) f.tick()
  f.handle.stop()
  assert.equal(f.scans, 120)
  assert.equal(f.handle.status().ticks, 12000)
  assert.equal(f.attempts, 1)
  assert.equal(f.serializations, 1)
  assert.equal(f.blocked, 1)
  t.diagnostic('120 idle scans plus join, 1 ms injected per write, ' + f.attempts + ' write')
})

test('join, observations, delayed death and respawn preserve snapshots and events', () => {
  const f = fixture()
  f.start()
  assert.equal(f.filename, 'survival-summary.json')
  const life = { n: 1, startTimeOfDay: 1000, timeReset: true, valid: true, startAge: 100,
    startReal: 0, why: 'join', milestones: {}, minHp: 20, nights: 0, lastDawnAge: 100 }
  assert.equal(f.writes[0], JSON.stringify({ lives: [{ ...life, open: true }], best: 0 }, null, 1))
  f.items = [{ name: 'oak_log' }]
  f.bot.inventory.slots[5] = { name: 'iron_helmet' }
  f.tick(100)
  f.tick()
  assert.equal(f.writes.length, 2)
  f.bot.health = 13
  f.tick()
  assert.equal(f.writes.length, 3)
  f.bot.health = 19
  f.tick(48001)
  assert.equal(f.writes.length, 4)
  Object.assign(life, { milestones: { log: 0, armor: 0 }, minHp: 13, nights: 2, lastDawnAge: 48001 })
  assert.deepEqual(f.summary(), { lives: [{ ...life, open: true }], best: 0 })
  f.bot.emit('death')
  f.bot.emit('message', '[game] Test fell down')
  assert.equal(f.writes.length, 4)
  f.expire()
  Object.assign(life, { endAge: 48001, survivedTicks: 47901, survivedMin: 0.36, cause: 'Test fell down', deathPos: [1, 64, -3] })
  assert.deepEqual(JSON.parse(f.writes[4]), { lives: [life], best: 47901 })
  assert.equal(f.writes.length, 6)
  assert.equal(f.summary().lives[1].why, 'respawn')
  assert.deepEqual(f.commands, ['/time set 1000', '/time set 1000'])
  assert.deepEqual({ ...f.handle.status() }, { life: 2, ticks: 0, milestones: 0, deaths: 1 })
  assert.deepEqual(f.events.map(([name, line]) => {
    assert.equal(name, 'survival-runs.jsonl')
    assert.ok(line.endsWith('\n'))
    return JSON.parse(line).ev
  }), ['life-start', 'milestone', 'milestone', 'dawn', 'death', 'life-start'])
})

test('retry failed join and changed scans even without an entity or a successful scan', () => {
  const f = fixture('0')
  f.failures = 1
  f.start()
  const entity = f.bot.entity
  f.bot.entity = null
  f.tick()
  assert.equal(f.summary().lives[0].valid, false)
  assert.deepEqual(f.commands, [])
  f.bot.entity = entity
  f.failures = 1
  f.items = [{ name: 'coal' }]
  f.tick()
  f.bot.inventory.items = () => { throw Error('inventory unavailable') }
  f.tick()
  f.tick()
  assert.equal(f.summary().lives[0].milestones.coal, 200)
  assert.equal(f.events.length, 2)
  assert.equal(f.attempts, 4)
})

test('stop retries dirty data and retires old callbacks before reload', () => {
  const f = fixture()
  f.start()
  f.bot.health = 9
  f.failures = 1
  f.tick()
  f.bot.emit('death')
  f.bot.emit('message', 'Test fell down')
  f.handle.stop()
  assert.equal(f.commands.length, 1)
  assert.deepEqual(f.events.map(([, line]) => JSON.parse(line).ev), ['life-start', 'death'])
  assert.equal(f.summary().lives[0].minHp, 9)
  assert.equal(f.intervals.size + f.deadlines.size, 0)
  assert.equal(f.bot.listenerCount('death') + f.bot.listenerCount('message'), 0)
  f.bot.health = 20
  f.start()
  f.expire()
  f.tick()
  assert.equal(f.writes.length, 3)
  const [old, current] = f.summary().lives
  assert.equal(old.interrupted, undefined)
  assert.equal(old.survivedTicks, 100)
  assert.equal(old.cause, 'Test fell down')
  assert.equal(current.why, 'join')
  assert.equal(current.open, true)
})

test('failed death and respawn saves retry together without replaying events', () => {
  const f = fixture()
  f.start()
  f.tick()
  f.failures = 2
  f.bot.emit('death')
  f.expire()
  assert.equal(f.attempts, 3)
  f.tick()
  f.tick()
  assert.equal(f.attempts, 4)
  assert.equal(f.summary().best, 100)
  assert.equal(f.summary().lives[1].why, 'respawn')
  assert.equal(f.events.length, 3)
})

test('stop during the death delay records a death once even without a chat message', () => {
  const f = fixture()
  f.start()
  f.bot.emit('death')
  f.handle.stop()
  f.handle.stop()
  f.expire()
  assert.equal(f.summary().lives.length, 1)
  assert.equal(f.summary().lives[0].survivedTicks, 0)
  assert.equal(f.summary().lives[0].cause, '')
  assert.equal(f.commands.length, 1)
  assert.equal(f.events.length, 2)
})

test('stop retries a failed summary without inventing a death', () => {
  const f = fixture()
  f.start()
  f.failures = 1
  f.bot.health = 9
  f.tick()
  f.handle.stop()
  f.start()
  assert.equal(f.summary().lives[0].minHp, 9)
  assert.equal(f.summary().lives[0].interrupted, true)
  assert.equal(f.summary().lives[0].survivedTicks, null)
})
