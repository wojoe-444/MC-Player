// Offline only. Extract the two production writers without running join.js startup.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { rig, goals } = require('./nav.helpers')
const registerTelemetry = require('../brain/telemetry')

function attach(bot, appendFileSync) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'join.js'), 'utf8')
  const say = src.match(/const chatQueue = \[\][\s\S]*?const NARRATION = [^\r\n]+/)
  const listener = src.match(/bot\.on\('path_update',[\s\S]*?\}\s*\}\)\r?\n/)
  assert.ok(say && listener)
  const install = new Function('bot', 'require', say[0] + '\n' + listener[0] + '\nreturn say')
  return install(bot, name => {
    assert.equal(name, 'fs')
    return { appendFileSync }
  })
}

// The rig replaces performance.now with game time. Measure wall time independently.
const now = () => Number(process.hrtime.bigint()) / 1e6
const sleeper = new Int32Array(new SharedArrayBuffer(4))
async function measure(t, delay) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nav-narration-'))

  const r = await rig({ pos: [0.5, 64, 0.5] }, s => s.floor(-1, -1, 1, 1, 63))

  const { bot } = r
  const attempts = [], durations = [], waits = [], sizes = []
  let start, count = 0
  bot.on('path_update', () => { start = now() })
  const say = attach(bot, (file, line) => {
    attempts.push([file, line])
    if (!line.endsWith(' noPath\n')) return
    count++
    if (count % 25 === 0) {
      const before = now()
      if (delay) Atomics.wait(sleeper, 0, 0, count === 125 ? delay : 10)
      waits.push(now() - before)
    }
    if (count === 60) throw new Error('synthetic append failure')
  })
  const telemetry = registerTelemetry({ bot, statePath: name => path.join(dir, name) })
  telemetry.start()
  t.after(() => {
    telemetry.stop()
    r.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  bot.on('path_update', result => {
    if (result.status !== 'noPath') return
    durations.push(now() - start)
    sizes.push(result.path.length)
  })
  for (let i = 0; i < 125; i++) {
    if (i === 50) say('In bed.')
    const result = await r.go(new goals.GoalBlock(10, 64, 0), { after: 0, maxTicks: 20 })
    assert.equal(result.err, 'no path')
    assert.equal(result.ok, false)
    assert.equal(count, i + 1)
  }
  for (const status of ['partial', 'success', 'timeout']) bot.emit('path_update', { status, path: [] })
  say('Awake.')
  const expected = Array(125).fill('noPath')
  expected.splice(50, 0, 'In bed.')
  expected.push('Awake.')
  assert.deepEqual(attempts.map(([file, line]) => {
    assert.equal(file, 'narration.log')
    assert.equal(new Date(line.slice(0, 24)).toISOString(), line.slice(0, 24))
    assert.equal(line[24], ' ')
    assert.ok(line.endsWith('\n'))
    return line.slice(25, -1)
  }), expected)
  assert.deepEqual(telemetry._tick.events().filter(e => e.k === 'fail').map(e => e.what),
    [...Array(125).fill('noPath'), 'timeout'])
  assert.ok(sizes.includes(0) && sizes.some(n => n > 0))
  assert.equal(durations.length, 125)
  assert.equal(waits.length, 5)
  waits.forEach((wait, i) => assert.ok(durations[i * 25 + 24] >= wait))
  const total = values => values.reduce((a, b) => a + b, 0).toFixed(2)
  t.diagnostic('ms, final delay=' + delay + ' waits=' + total(waits) + ' listener interval=' + total(durations) +
    ' max=' + Math.max(...durations).toFixed(2))
}

for (const delay of [0, 550]) {
  test('join narration with synthetic appends up to ' + delay + ' ms', t => measure(t, delay))
}
