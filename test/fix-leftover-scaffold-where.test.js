// Work order leftover-scaffold: a standing scaffold cluster is reported without where it stands against home and the work zone. The tidy step's
// rules read exactly those facts (brain/autopilot/plan.js tidyList0: 40 blocks from home, 64 for a cluster the detector sees, 12 below home; and the
// work zone refuses walks out of it, skills.js S.zoneRefuses). The digest could not say which rule held a cluster, because home was not recorded.
// The detector's telemetry event and journal entry now carry fromHome, homeDy and inZone. This test runs the real observer on a made-up world.
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Vec3 } = require('vec3')
const leftovers = require('../brain/leftovers')

const T0 = 1_700_000_000_000, MIN = 60000

test('a standing scaffold cluster is reported with its distance from home, its height against home and whether the work zone holds it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-leftover-scaffold-where-'))
  fs.writeFileSync(path.join(dir, 'zone.json'), JSON.stringify({ workZone: { x: 0, z: 0, r: 60 } }))
  const blocks = new Map()
  const read = (x, y, z) => blocks.get(`${x},${y},${z}`) || 'air'
  const cells = []
  // placed by a bot (the ledger says so) 11 minutes before the first scan, so it is old enough to count
  const put = (x, y, z) => { blocks.set(`${x},${y},${z}`, 'cobblestone'); cells.push({ x, y, z, op: 'p', block: 'cobblestone', by: 'OzoGo444', t: T0, space: null, via: 'safety' }) }
  put(95, 64, 0); put(95, 65, 0)                  // a 2-high stray 95 blocks from home, outside the work zone
  put(6, 64, 6); put(6, 65, 6)                    // a 2-high stray by home, inside the work zone (the control)
  let clock = T0 + 11 * MIN
  const journal = [], events = []
  const bot = {
    entity: { position: new Vec3(70.5, 64, 0.5) },
    _ap: { G: { state: { home: [0, 64, 0] } } },
    blockAt: (p) => { const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z), n = read(x, y, z); return { name: n, position: new Vec3(x, y, z), boundingBox: n === 'air' ? 'empty' : 'block' } },
    findBlocks: () => [],
    _ledger: { near: (c, r) => cells.filter(q => Math.hypot(q.x - c.x, q.z - c.z) <= r), at: () => null, _store: { isOurs: (n) => n === 'OzoGo444' } },
    _journal: { add: (k, f, o) => journal.push({ k, ...f, sal: !!(o && o.sal) }) },
    _telemetryEvent: (e) => events.push(e),
  }
  const mod = leftovers({ bot, now: () => clock, log() {}, statePath: (f) => path.join(dir, f) })
  mod._tick.scan()                                // first seen
  clock += 6 * MIN
  const s = mod._tick.scan()                      // standing for 6 minutes: reported
  assert.strictEqual(s.scaffold.length, 2, 'both clusters are standing and reported')

  const ev = events.filter(e => e.k === 'leftover' && e.what === 'scaffold')
  const far = ev.find(e => e.x === 95), near = ev.find(e => e.x === 6)
  assert.ok(far && near, JSON.stringify(ev))
  assert.strictEqual(far.fromHome, 95, 'distance from home of its nearest cell')
  assert.strictEqual(far.homeDy, 0, 'lowest cell minus the height of home')
  assert.strictEqual(far.inZone, false, 'outside the work zone')
  assert.strictEqual(near.fromHome, 8, 'the control, by home: 8.5 blocks off')
  assert.strictEqual(near.inZone, true, 'inside the work zone')

  const j = journal.filter(e => e.k === 'leftover' && e.what === 'scaffold')
  const jFar = j.find(e => e.pos[0] === 95)
  assert.ok(jFar && jFar.fromHome === 95 && jFar.homeDy === 0 && jFar.inZone === false, 'the journal entry carries the same facts: ' + JSON.stringify(jFar))
})
