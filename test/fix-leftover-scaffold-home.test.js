// Work order flag-leftover-scaffold: "10 raises, 0 min lost", the scaffolding stands for hours. The tidy step (brain/autopilot/plan.js, the step's need())
// runs only from a home: `!!home()`. A bot with no home (no bed in reach, so st.home is never set) never takes its scaffolding down, and the alarm
// `leftover_scaffold` said nothing about that. The digests of the two bots show it: at the snapshot times smeo was in its `coal` step (that step needs !st.home)
// and ozo in the `explore` fallback (that needs !st.home), with the pillars 45 minutes standing. The observer's telemetry knows the bot has no home (fromHome null),
// but the flag the alarm and the digest carry did not. This test runs the real observer on a made-up world, feeds its events to the real flag builder, and checks
// that the flag says the bot has no home. The control is the same scaffold with a home.
// Whether a homeless bot should take its scaffolding down is a question for the bot's owner (the tidy step is home-centred on purpose), so only the fact is recorded here.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Vec3 } = require('vec3')
const leftovers = require('../brain/leftovers')
const D = require('../brain/telemetry/detectors')

const T0 = 1_700_000_000_000, MIN = 60000

// one 2-high scaffold stray 8 blocks from the bot, placed by OzoGo444 eleven minutes before the first scan. `home` is the bot's home ([x,y,z]) or null (no bed known).
function flagFor(home) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-leftover-scaffold-home-'))
  const blocks = new Map()
  const key = (x, y, z) => `${x},${y},${z}`
  const read = (x, y, z) => blocks.get(key(x, y, z)) || 'air'
  const cells = []
  for (const y of [64, 65]) { blocks.set(key(6, y, 6), 'cobblestone'); cells.push({ x: 6, y, z: 6, op: 'p', block: 'cobblestone', by: 'OzoGo444', t: T0, space: null, via: 'safety' }) }
  let clock = T0 + 11 * MIN
  const events = []
  const bot = {
    entity: { position: new Vec3(8.5, 64, 6.5) },
    _ap: home ? { G: { state: { home } } } : undefined,
    blockAt: (p) => { const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z), n = read(x, y, z); return { name: n, position: new Vec3(x, y, z), boundingBox: n === 'air' ? 'empty' : 'block' } },
    findBlocks: () => [],
    _ledger: { near: (c, r) => cells.filter(q => Math.hypot(q.x - c.x, q.z - c.z) <= r), at: () => null, _store: { isOurs: (n) => n === 'OzoGo444' } },
    _telemetryEvent: (e) => events.push(e),
  }
  const mod = leftovers({ bot, now: () => clock, log() {}, statePath: (f) => path.join(dir, f) })
  mod._tick.scan()                                    // first seen
  clock += 6 * MIN
  assert.strictEqual(mod._tick.scan().scaffold.length, 1, 'the stray is standing and reported')
  const flags = D.analyze([], events, clock, undefined, { worn: [], carried: [] })
  return { flag: flags.find(f => f.kind === 'leftover_scaffold'), events: events.filter(e => e.k === 'leftover') }
}

test('a scaffold the bot cannot tidy because it has no home says so in the leftover_scaffold flag', () => {
  const { flag: f, events } = flagFor(null)
  assert.ok(events.length && events.every(e => e.fromHome === null), 'the observer knows the bot has no home: ' + JSON.stringify(events))
  assert.ok(f, 'a leftover_scaffold flag is raised')
  assert.match(f.msg, /no home/, 'the flag names the missing home: ' + f.msg)
  assert.strictEqual(f.data.noHome, true, 'the flag data carries it too: ' + JSON.stringify(f.data))
})

test('control: the same scaffold with a home does not say the bot has no home', () => {
  const { flag: f } = flagFor([0, 64, 0])
  assert.ok(f, 'a leftover_scaffold flag is raised')
  assert.doesNotMatch(f.msg, /no home/, f.msg)
  assert.strictEqual(f.data.noHome, false, JSON.stringify(f.data))
})
