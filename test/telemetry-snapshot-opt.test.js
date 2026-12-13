'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Vec3 } = require('vec3')
const { shaft } = require('./snapshot-shaft.helpers')
const { encodeWorld } = require('../brain/snapshot')
const register = require('../brain/telemetry')

function compare(bot, center, radius) {
  bot._disableFastScan = true
  const expected = encodeWorld(bot, center, radius)
  bot._disableFastScan = false
  const actual = encodeWorld(bot, center, radius)
  assert.deepEqual(actual, expected)
  return actual
}

test('stock shaft formats each of six states once per capture', t => {
  const bot = shaft()
  const proto = Object.getPrototypeOf(bot.blockAt(new Vec3(0, 57, 0)))
  const properties = t.mock.method(proto, 'getProperties')
  for (let i = 1; i <= 2; i++) {
    encodeWorld(bot, [-1, 57, 0])
    assert.equal(properties.mock.callCount(), 6 * i)
  }
})

test('snapshot matches stock palette and runs across chunk edges, state changes and missing columns', () => {
  const bot = shaft()
  const center = [-1, 57, 0]
  const before = compare(bot, center)
  assert.ok(before.palette.some(s => s.startsWith('ladder[')))
  const col = bot.world.getColumn(0, 0)
  const names = ['oak_stairs', 'water', 'oak_leaves', 'redstone_wire', 'wall_torch']
  for (let x = 0; x < names.length; x++) {
    const block = bot.registry.blocksByName[names[x]]
    for (let z = 0; z <= 12; z++) {
      const id = block.minStateId + z % (block.maxStateId - block.minStateId + 1)
      col.setBlockStateId(new Vec3(x, 57, z), id)
    }
  }
  const changed = compare(bot, center)
  assert.ok(changed.palette.length > before.palette.length)
  bot.world.unloadColumn(-1, -1)
  const partial = compare(bot, center)
  assert.ok(partial.palette.includes('?') && partial.palette.includes('air'))
  compare(bot, [15, -64, 15], 3)
  compare(bot, [0, 319, 0], 3)
})

test('custom column and bot readers retain per-cell values and errors', () => {
  const bot = shaft()
  const col = bot.world.getColumn(0, 0)
  const stock = col.getBlock.bind(col)
  col.getBlock = p => {
    if (!p.x) throw new Error('unavailable')
    const b = stock(p)
    b.name = 'custom_' + p.z
    return b
  }
  const center = [2, 57, 2]
  const result = compare(bot, center, 2)
  assert.ok(result.palette.includes('?') && result.palette.includes('custom_4'))
  delete col.getBlock
  bot.blockAt = p => ({ name: 'wrapped_' + p.x })
  assert.equal(compare(bot, center, 2).palette.length, 5)
})

test('high-flag pass and repeat produce identical ordered writes including snapshot and summary', t => {
  const bot = shaft()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-order-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const writes = []
  const write = fs.writeFileSync
  t.mock.method(fs, 'writeFileSync', (file, data, options) => {
    writes.push([path.basename(file), data])
    return write(file, data, options)
  })
  function run(reference) {
    bot._disableFastScan = reference
    const root = path.join(dir, reference ? 'stock' : 'fast')
    let now = 1700000000000
    const tick = register({ bot, dir: root, statePath: f => path.join(root, f), now: () => now, log: assert.fail })._tick
    for (let i = 600; i >= 0; i--) tick.samples().push({ t: now - i * 250, x: -1, y: 57, z: 0, act: 1, g: 1 })
    bot._telemetryEvent({ k: 'dig', t: now, block: 'iron_ore', harvestOk: false })
    for (let i = 0; i < 12; i++) bot._telemetryEvent({ k: 'fail', what: 'noPath', t: now - i * 5000 })
    tick.analyze()
    now += 15000
    tick.analyze()
    return writes.splice(0)
  }
  const stock = run(true)
  assert.deepEqual(run(false), stock)
  assert.deepEqual(stock.map(([name]) => name), [
    'flags.jsonl', 'flags.jsonl', 'w1700000000-flagged.json', 's1700000000-cannot_harvest.json',
    'summary.json.tmp', 'REVIEW-ALERTS.md', 'summary.json.tmp', 'REVIEW-ALERTS.md'
  ])
})
