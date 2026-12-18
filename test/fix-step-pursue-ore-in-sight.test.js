// Work order step-pursue (back after PR #418, which changed only the mob choice): a raw-iron run above the ore's depth with no
// established mine waits for the shaft before it looks at the ore. An iron ore in sight within reach is mined from where the bot
// stands (no shaft, no descent, no tunnel). With no ore in sight the run still waits for the shaft (physics lab PR1c).
// Driven through the step's own run on a made-up bag and world: the mining calls are stubs that record what pursue asked for.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Vec3 } = require('vec3')

// `seen` is the blocks the bot sees within reach; `pos` is 44 blocks up, above the iron depth (16) plus 6, with no mine on record
function rig({ goals, inv = {}, seen = [], pos = new Vec3(0.5, 44, 0.5), mine = null }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-step-pursue-ore-'))
  fs.writeFileSync(path.join(dir, 'goals.json'), JSON.stringify(goals))
  const notes = []
  const G = { state: { mine }, cool: {}, note: (m) => notes.push(m), save () {}, log: [], stepWhy: null }
  const bot = { entity: { position: pos }, entities: {}, version: '1.21.6', inventory: { items: () => [] } }
  const count = (n) => inv[n] || 0
  const calls = { gather: [], tunnel: 0, descend: 0 }
  const S = {
    bot, goals: { GoalNear: class { constructor (x, y, z, r) { Object.assign(this, { x, y, z, r }) } }, GoalFollow: class {} }, v: (x, y, z) => new Vec3(x, y, z),
    dist: (p) => bot.entity.position.distanceTo(p), count, has: (n) => count(n) > 0, toolTier: () => 3, foodPoints: () => 20, freeSlots: () => 20,
    check () {}, wait: async () => {}, craft: async () => false, smelt: async () => 0, pickup: async () => 0, kill: async () => {},
    seen: () => seen,
    // a gather that mines the one ore in sight puts it in the bag
    gather: async (what, n, opts) => { calls.gather.push({ what, opts }); inv.raw_iron = (inv.raw_iron || 0) + 1; return 1 },
  }
  const M = {
    tunnel: async () => { calls.tunnel++; return { len: 0, mined: 0, reason: 'stuck', plugged: 0 } },
    descend: async () => { calls.descend++; return {} },
  }
  const api = { statePath: (f) => path.join(dir, f) }
  const step = require('../brain/autopilot/pursue')(G, S, M, api, () => {}, { daylightOk: () => true }).run
  return { run: step, notes, G, calls }
}

test('an iron ore in sight within reach, above its depth with no mine: the run mines it and succeeds (no shaft wait, no descent, no tunnel)', async () => {
  const ore = { name: 'iron_ore', position: new Vec3(4, 43, 0) }
  const r = rig({ goals: ['raw_iron'], seen: [ore] })
  const ok = await r.run()
  assert.equal(ok, true, `the run fails with iron in reach: ${JSON.stringify(r.G.stepWhy)} ${JSON.stringify(r.notes)}`)
  assert.equal(r.calls.gather.length, 1, 'the ore is mined with one gather')
  assert.ok(r.calls.gather[0].what.test('iron_ore'), 'the gather asks for iron ore')
  assert.equal(r.calls.descend, 0, 'no stairs are dug down for an ore already in reach')
  assert.equal(r.calls.tunnel, 0, 'no tunnel is dug for an ore already in reach')
})

test('with no iron ore in sight, above its depth with no mine: the run still waits for the mine shaft and mines nothing', async () => {
  const r = rig({ goals: ['raw_iron'], seen: [] })
  assert.equal(await r.run(), false, 'no ore in reach and no shaft: the run waits')
  assert.match(String(r.G.stepWhy), /mine shaft/, `the reason does not name the shaft wait: ${r.G.stepWhy}`)
  assert.equal(r.calls.gather.length, 0, 'nothing is gathered while the shaft is awaited')
})
