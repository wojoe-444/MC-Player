const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { compileFunction } = require('node:vm')
const fs = require('node:fs')

// Isolate both the shared file and debounce timers. Charge virtual synchronous
// time per operation so a busy machine cannot change the result.
const source = fs.readFileSync(require.resolve('../brain/placed'), 'utf8')
function fixture() {
  const file = 'synthetic.json'
  let disk = JSON.stringify({ worlds: { unknown: {}, other: { keep: ['stone', 'Pat', 1] } } })
  let fail = false, denied = false, ms = 0
  const timers = new Set()
  const pending = new Map(), errors = []
  const io = {
    readFileSync(path) {
      assert.equal(path, file); ms += 2
      if (denied) throw Object.assign(new Error('denied'), { code: 'EACCES' })
      if (disk === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      return disk
    },
    mkdirSync() { ms += 1 },
    writeFileSync(path, data) { ms += 10; assert.notEqual(path, file); pending.set(path, data) },
    renameSync(path, dst) {
      ms += 7
      if (fail) throw new Error('injected rename failure')
      assert.equal(dst, file)
      disk = pending.get(path)
      pending.delete(path)
    },
  }
  const mod = {}
  compileFunction(source, ['module', 'require', 'process', 'setTimeout', 'clearTimeout'])(
    mod, id => id === 'fs' ? io : require(id), { env: { BOT_PLACED: file } },
    fn => { timers.add(fn); return fn }, fn => timers.delete(fn))
  function player(username) {
    const bot = Object.assign(new EventEmitter(), { username })
    const log = mod.exports.attach(bot, msg => errors.push(msg))
    return {
      log,
      spawn(x) { bot.spawnPoint = { x, z: 0 }; bot.emit('spawn') },
      end: () => bot.emit('end'),
      place: position => bot.emit('blockPlaced', null, { position, name: 'dirt' }),
      break: position => bot.emit('blockUpdate', { name: 'dirt' }, { position, name: 'air' }),
    }
  }
  return {
    player, errors, timers, elapsed: () => ms, disk: () => JSON.parse(disk),
    fail(value) { fail = value }, deny(value) { denied = value }, replace(raw) { disk = raw },
    tick() { for (const fn of [...timers]) { timers.delete(fn); fn() } },
  }
}

const p = { x: 1, y: 2, z: 3 }, q = { ...p, x: 4 }
test('missing file permits creation and a normal spawn leaves earlier edits under unknown', () => {
  const f = fixture()
  f.replace(undefined)
  const a = f.player('A')
  a.place(p)
  a.spawn(1)
  assert.equal(a.log.at(p), null)
  assert.equal(f.disk().worlds.unknown['1,2,3'][1], 'A')
  assert.deepEqual(f.errors, [])
})

test('invalid shared data stays untouched until repaired, then retry merges peer changes', () => {
  const f = fixture(), a = f.player('A'), b = f.player('B')
  const original = JSON.stringify(f.disk())
  a.place(p)
  for (const raw of ['{', 'null', '{}', '{"worlds":[]}', '{"worlds":{"unknown":[]}}']) {
    f.replace(raw)
    const before = f.elapsed()
    f.tick()
    assert.equal(f.elapsed() - before, 2)
    assert.equal(f.timers.size, 1)
    assert.equal(a.log.at(p).by, 'A')
  }
  f.replace(original)
  b.place(q)
  b.log.save()
  f.tick()
  assert.equal(a.log.at(q).by, 'B')
  assert.equal(f.player('reader').log.at(p).by, 'A')
  assert.equal(f.timers.size, 0)
})

test('read denial on respawn keeps known protections and pending changes until shutdown', () => {
  const f = fixture(), b = f.player('B')
  b.spawn(1)
  b.place(q)
  b.log.save()
  const a = f.player('A')
  a.spawn(1)
  a.place(p)
  f.deny(true)
  a.spawn(1)
  assert.equal(a.log.at(p).by, 'A')
  assert.equal(a.log.at(q).by, 'B')
  assert.equal(f.disk().worlds['spawn 1,0']['4,2,3'][1], 'B')
  f.deny(false)
  a.end()
  assert.equal(f.disk().worlds['spawn 1,0']['1,2,3'][1], 'A')
  assert.equal(f.timers.size, 0)
})

test('shutdown during denial cancels retries and leaves the edits available for explicit save', () => {
  const f = fixture(), a = f.player('A')
  a.place(p)
  f.deny(true)
  f.tick()
  a.end()
  assert.equal(f.timers.size, 0)
  assert.deepEqual(f.disk().worlds.unknown, {})
  assert.equal(a.log.at(p).by, 'A')
  f.deny(false)
  a.log.save()
  assert.equal(f.disk().worlds.unknown['1,2,3'][1], 'A')
})

test('failed saves keep additions and deletions in their original worlds across respawns', () => {
  const f = fixture(), a = f.player('A'), b = f.player('B')
  b.spawn(2)
  b.place(q)
  b.log.save()
  a.place(p)
  f.fail(true)
  a.spawn(1)
  assert.equal(a.log.at(p), null)
  a.place(q)
  a.spawn(1)
  assert.equal(a.log.at(q).by, 'A')
  a.break(q)
  a.place(p)
  a.spawn(2)
  assert.equal(a.log.at(p), null)
  assert.equal(a.log.at(q).by, 'B')
  f.fail(false)
  b.spawn(1)
  b.place(q)
  b.log.save()
  a.log.dispose()
  const worlds = f.disk().worlds
  assert.equal(worlds.unknown['1,2,3'][1], 'A')
  assert.deepEqual(Object.keys(worlds['spawn 1,0']), ['1,2,3'])
  assert.deepEqual(Object.keys(worlds['spawn 2,0']), ['4,2,3'])
  assert.equal(f.timers.size, 0)
})

test('cancelled placement still reads peer ownership but skips redundant publication', () => {
  const f = fixture(), a = f.player('A'), b = f.player('B')
  a.place(p)
  assert.equal(a.log.at(p).by, 'A')
  a.break(p)
  assert.equal(a.log.at(p), null)
  b.place(q)
  const start = f.elapsed()
  b.log.save()
  assert.equal(f.elapsed() - start, 20)
  const before = f.elapsed()
  a.log.save()
  assert.equal(f.elapsed() - before, 2)
  assert.deepEqual(a.log.at(q), b.log.at(q))
  assert.deepEqual(f.errors, [])
})

test('pending deletion still removes a peer write at the same position', () => {
  const f = fixture(), a = f.player('A'), b = f.player('B')
  a.place(p)
  a.break(p)
  b.place(p)
  b.place(q)
  b.log.save()
  a.log.dispose()
  const restarted = f.player('A')
  assert.equal(restarted.log.at(p), null)
  assert.equal(restarted.log.at(q).by, 'B')
  assert.deepEqual(f.disk().worlds.other.keep, ['stone', 'Pat', 1])
  assert.deepEqual(f.errors, [])
})

test('failed publication retains immediate ownership and retries against newer peer data on dispose', () => {
  const f = fixture(), a = f.player('A'), b = f.player('B')
  b.place(p)
  b.log.save()
  a.place(p)
  f.fail(true)
  a.log.save()
  assert.deepEqual(f.errors, ['placed log save: injected rename failure'])
  assert.equal(a.log.at(p).by, 'A')
  assert.equal(f.player('reader').log.at(p).by, 'B')
  f.fail(false)
  b.place(q)
  b.log.save()
  a.log.dispose()
  const restarted = f.player('A')
  assert.deepEqual(restarted.log.at(p), a.log.at(p))
  assert.equal(restarted.log.at(q).by, 'B')
})

test('failed first load and world switch refresh without any local edits or writes', () => {
  const f = fixture(), b = f.player('B')
  b.place(p)
  b.spawn(2)
  b.place(q)
  b.log.save()
  f.deny(true)
  const a = f.player('A')
  assert.equal(f.timers.size, 1)
  f.tick()
  assert.equal(f.timers.size, 1)
  f.deny(false)
  const before = f.elapsed()
  f.tick()
  assert.equal(f.elapsed() - before, 2)
  assert.equal(a.log.at(p).by, 'B')
  f.deny(true)
  a.spawn(2)
  assert.equal(a.log.at(p), null)
  f.deny(false)
  f.tick()
  assert.equal(a.log.at(q).by, 'B')
  assert.equal(f.timers.size, 0)
  f.deny(true)
  a.spawn(3)
  a.end()
  assert.equal(f.timers.size, 0)
})
