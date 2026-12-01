// Work order step-pursue (stall): pursue sat idle for 45 s+ under the watchdog ('autopilot-stalled:pursue'), and its journal result line
// has no reason for any pursue run, so the next job cannot tell which wait stood still or why a run failed. The tests drive the step's own
// entry point (the step's run) on a made-up bag and world; the walk, tunnel, chase and furnace calls are stubbed, and what the tests read is
// the goal log (G.log notes) and the step reason (G.stepWhy, which the journal's result line carries).
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Vec3 } = require('vec3')

// `goals` is the goal list in goals.json, `inv` the bag, `entities` what the bot sees; `S` replaces stubs of the shared skills
function rig({ goals, inv = {}, entities = {}, pos = new Vec3(0.5, 64, 0.5), kill = null, mine = null, M = {}, S: extra = {} }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-step-pursue-stall-'))
  fs.writeFileSync(path.join(dir, 'goals.json'), JSON.stringify(goals))
  const notes = []
  const G = { state: { mine }, cool: {}, note: (m) => notes.push(m), save () {}, log: [], stepWhy: null }
  const bot = { entity: { position: pos }, entities, version: '1.21.6', inventory: { items: () => [] } }
  const count = (n) => inv[n] || 0
  const S = {
    bot, goals: { GoalNear: class { constructor (x, y, z, r) { Object.assign(this, { x, y, z, r }) } }, GoalFollow: class {} }, v: (x, y, z) => new Vec3(x, y, z),
    dist: (p) => bot.entity.position.distanceTo(p), count, has: (n) => count(n) > 0, toolTier: () => 3, foodPoints: () => 20, freeSlots: () => 20,
    check () {}, wait: async () => {}, craft: async () => false, smelt: async () => 0, pickup: async () => 0,
    kill: kill || (async () => {}), gather: async () => 0, goto: async () => ({ ok: false, err: 'timeout' }),
    ...extra,
  }
  const api = { statePath: (f) => path.join(dir, f) }
  const step = require('../brain/autopilot/pursue')(G, S, M, api, () => {}, { daylightOk: () => true })
  return { step, notes, G, S }
}

test('a tunnel that gets stuck says so in the step reason, which the journal result line carries', async () => {
  const M = { tunnel: async () => ({ len: 0, mined: 0, reason: 'stuck', plugged: 0 }) }
  const r = rig({ goals: ['coal'], pos: new Vec3(0.5, 40, 0.5), M })
  assert.equal(await r.step.run(), false)
  assert.match(String(r.G.stepWhy), /stuck/, `the step reason does not say the tunnel got stuck: ${r.G.stepWhy}`)
  assert.match(String(r.G.stepWhy), /coal/, `the step reason does not name the ore: ${r.G.stepWhy}`)
})

test('before a chase starts, the goal log names it, so a stall shows what pursue was standing in', async () => {
  const chicken = { id: 7, name: 'chicken', position: new Vec3(3, 64, 0.5), isValid: true }
  let logAtChase = null
  const r = rig({ goals: ['feather'], entities: { 7: chicken }, kill: async () => { logAtChase = r.notes.join(' | ') } })
  assert.equal(await r.step.run(), false)
  assert.match(String(logAtChase), /chas/i, `nothing in the log says the chase had started: ${logAtChase}`)
})

test('a walk to the shaft entry that times out is named in the goal log', async () => {
  const sh = { id: 'test-shaft', entry: [0, 65, 0], bottom: [0, 14, 0], wall: [1, 0] }
  const M = {
    LD: { shafts: () => [sh], clearPlug: async () => 0, down: async () => false, dig: async () => null },
    descend: async () => ({ ok: false, y: 70, reason: 'blocked' }),
    tunnel: async () => ({ len: 0, mined: 0, reason: 'stuck', plugged: 0 }),
  }
  const mine = { ladder: false, shaft: 'test-shaft', entry: [0, 65, 0], bottom: [0, 14, 0], wall: [1, 0], path: [] }
  const r = rig({ goals: ['diamond'], pos: new Vec3(0.5, 70, 0.5), mine, M })     // above the entry: the walk to it is the first thing pursue does
  assert.equal(await r.step.run(), false)
  assert.ok(r.notes.some(n => /shaft entry/.test(n) && /timeout/.test(n)), `the log does not say the walk to the shaft entry timed out: ${JSON.stringify(r.notes)}`)
})

test('a furnace wait inside a pursue run (raw iron smelted for a craft) is named in the goal log before it starts', async () => {
  let logAtSmelt = null
  const r = rig({ goals: ['iron_pickaxe'], inv: { raw_iron: 3 }, S: { smelt: async () => { logAtSmelt = r.notes.join(' | '); return 0 } } })
  assert.equal(await r.step.run(), false)
  assert.match(String(logAtSmelt), /smelt/i, `nothing in the log says the bot was waiting on a furnace: ${logAtSmelt}`)
})
