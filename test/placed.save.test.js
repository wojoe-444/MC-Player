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
  let fail = false, ms = 0
  const pending = new Map(), errors = []
  const io = {
    readFileSync(path) { assert.equal(path, file); ms += 2; return disk },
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
  compileFunction(source, ['module', 'require', 'process', 'setTimeout'])(
    mod, id => id === 'fs' ? io : require(id), { env: { BOT_PLACED: file } }, fn => fn)
  function player(username) {
    const bot = Object.assign(new EventEmitter(), { username })
    const log = mod.exports.attach(bot, msg => errors.push(msg))
    return {
      log,
      place: position => bot.emit('blockPlaced', null, { position, name: 'dirt' }),
      break: position => bot.emit('blockUpdate', { name: 'dirt' }, { position, name: 'air' }),
    }
  }
  return { player, errors, elapsed: () => ms, disk: () => JSON.parse(disk), fail: value => { fail = value } }
}

const p = { x: 1, y: 2, z: 3 }, q = { ...p, x: 4 }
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
