const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const ladder = require('../brain/autopilot/ladder')

function v (x, y, z) {
  return { x, y, z, offset (a, b, c) { return v(this.x + a, this.y + b, this.z + c) },
    floored () { return v(Math.floor(this.x), Math.floor(this.y), Math.floor(this.z)) } }
}

// Scripted motion isolates rideTo's retry policy. Each pulse releases one
// snag. This models neither collision geometry nor how often snags occur.
async function ride (snags, change, budget = 40000) {
  const sh = { entry: [0, 64, 0], bottom: [0, 16, 0], expedition: true }
  const p = v(0.4, 64, 0.5), pulses = []
  let now = 0, terrain = 'ladder', interrupted = false
  const bot = new EventEmitter()
  bot.entity = { position: p }
  bot.controlState = {}
  bot.setControlState = (key, value) => { bot.controlState[key] = value }
  bot.lookAt = async () => {
    if (pulses.length !== 3) return
    if (change === 'cancel') interrupted = true
    if (change === 'ownership') S.ctx = {}
    if (change === 'stone' || change === 'water') terrain = change
  }
  const S = {
    ctx: {}, check () { if (interrupted) throw new Error('cancelled') },
    isLiquid: b => b.name === 'water', isWaterish: () => false,
    block ({ x, y, z }) {
      if (y >= 64) return { name: 'air', boundingBox: 'empty' }
      if (x || z) return { name: terrain === 'water' ? 'water' : 'stone', boundingBox: 'block' }
      return { name: terrain === 'stone' ? 'stone' : 'ladder', boundingBox: 'empty' }
    },
    async wait (ms) {
      now += ms
      if (bot.controlState.forward) pulses.push(p.y)
      const next = snags[pulses.length] ?? 16
      p.y = Math.max(next, p.y - 0.125)
      p.x = p.y === next ? 0.5 : 0.4
      bot.emit('physicsTick')
    }
  }
  const L = ladder(bot, S, {}, v, () => {})
  const saved = Date.now
  Date.now = () => now
  try {
    const ok = await L.rideTo(sh, 16, budget)
    return { ok, y: p.y, pulses }
  } finally {
    Date.now = saved
    assert.ok(!bot.controlState.forward)
    assert.equal(bot.listenerCount('physicsTick'), 0)
  }
}

const separated = [57, 45, 33, 21]
test('four independent snags on a long descent', async () => {
  assert.deepEqual(await ride(separated), { ok: true, y: 16, pulses: separated })
})

test('uninterrupted descent needs no correction', async () => {
  assert.deepEqual(await ride([]), { ok: true, y: 16, pulses: [] })
})

test('three attempts bound stalls, short steps and retraced descent', async () => {
  for (const snags of [[57, 57, 57, 57], [57, 55, 53, 49.125], [57, 58, 54, 54]]) {
    assert.deepEqual(await ride(snags), { ok: false, y: snags[3], pulses: snags.slice(0, 3) })
  }
})

test('exactly four new blocks restore all three attempts', async () => {
  const snags = [57, 57, 57, 53, 53, 53]
  assert.deepEqual(await ride(snags), { ok: true, y: 16, pulses: snags })
})

test('cancellation during renewed aim propagates', async () => {
  await assert.rejects(ride(separated, 'cancel'), /cancelled/)
})

test('ownership loss or changed terrain during renewed aim prevents the pulse', async () => {
  for (const change of ['ownership', 'stone', 'water']) {
    assert.deepEqual(await ride(separated, change), { ok: false, y: 21, pulses: separated.slice(0, 3) })
  }
})

test('renewal keeps the original deadline', async () => {
  assert.deepEqual(await ride(separated, undefined, 19000), { ok: false, y: 21, pulses: separated.slice(0, 3) })
})
