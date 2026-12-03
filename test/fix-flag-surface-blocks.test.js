// Work order flag-surface-blocks: the surface_blocks flag says how many filler blocks were placed in the open air and which task held the body
// ('autopilot' or 'safety'), but not which routine placed them. Several routines do (wall-in, shelter, tunnel plugs, the danger reflex), so the next
// flag could not say which one it was. Each place event now records the autopilot step that was running (the same G.lastStep that fail events
// already record), and the flag names the steps. Driven through brain/telemetry on a mock bot, the way test/telemetry.test.js does.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')
const register = require('../brain/telemetry')
const { mockBot } = require('./mock-bot')

const T0 = 1_700_000_000_000

function rig() {
  const bot = mockBot({ pos: [0, 64, 0] })
  bot.entity.velocity = new Vec3(0, 0, 0)
  bot.inventory.items = () => [{ name: 'dirt' }]
  bot.blockAt = () => null                       // nothing above any placed block: open sky
  bot.targetDigBlock = null
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surface-'))
  let clock = T0
  const api = { bot, events: new EventEmitter(), now: () => clock, log() {}, dir, statePath: (f) => path.join(dir, f) }
  const h = register(api)
  return { bot, h, advance: (ms) => { clock += ms } }
}

function place(bot, x) {
  bot.emit('blockPlaced', { name: 'air' }, { name: 'dirt', position: new Vec3(x, 70, 0) })
}

test('a placement in the open air records the autopilot step that placed it', () => {
  const { bot, h } = rig()
  bot._ap = { G: { lastStep: 'think:wall_in' } }
  h.start()
  try {
    for (let i = 0; i < 4; i++) place(bot, i)
    const ev = h._tick.events().filter(e => e.k === 'place')
    assert.strictEqual(ev.length, 4)
    assert.ok(ev.every(e => e.sky === true && e.step === 'think:wall_in'), JSON.stringify(ev[0]))
  } finally { h.stop() }
})

test('surface_blocks names the steps that placed the blocks, so the flag says which routine it was', () => {
  const { bot, h, advance } = rig()
  bot._ap = { G: { lastStep: 'think:tunnel' } }
  h.start()
  try {
    place(bot, 0); place(bot, 1)
    bot._ap.G.lastStep = 'shelter'
    place(bot, 2); place(bot, 3)
    advance(1000); h._tick.sample(); h._tick.analyze()
    const f = h._tick.summary().flags.find(x => x.kind === 'surface_blocks')
    assert.ok(f, 'surface_blocks flag expected')
    assert.match(f.msg, /placed 4 filler blocks/)
    assert.match(f.msg, /steps: think:tunnel, shelter/, f.msg)
  } finally { h.stop() }
})
