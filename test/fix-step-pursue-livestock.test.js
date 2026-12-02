// Work order step-pursue (livestock): pursue's mob pick takes the nearest chicken, cow or sheep in range, whether it stands in one of our built
// pens or not. The hunting skills leave penned animals alone (skills.js S.animals: they are livestock), and pursue did not: it chased the penned
// one, could not reach it, and the next run picked the same animal again. The tests drive the step's own entry point (the step's run) on a
// made-up world. S.penned says which animals stand in a built pen; S.kill records which animals pursue attacked.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Vec3 } = require('vec3')

function rig({ goals, entities = {}, pos = new Vec3(0.5, 64, 0.5), penned = () => false }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-step-pursue-livestock-'))
  fs.writeFileSync(path.join(dir, 'goals.json'), JSON.stringify(goals))
  const notes = [], attacked = []
  const G = { state: { mine: null }, cool: {}, note: (m) => notes.push(m), save () {}, log: [], stepWhy: null }
  const bot = { entity: { position: pos }, entities, version: '1.21.6', inventory: { items: () => [] } }
  const S = {
    bot, goals: { GoalNear: class { constructor (x, y, z, r) { Object.assign(this, { x, y, z, r }) } }, GoalFollow: class {} }, v: (x, y, z) => new Vec3(x, y, z),
    dist: (p) => bot.entity.position.distanceTo(p), count: () => 0, has: () => false, toolTier: () => 3, foodPoints: () => 20, freeSlots: () => 20,
    check () {}, wait: async () => {}, craft: async () => false, smelt: async () => 0, pickup: async () => 0,
    kill: async (e) => { attacked.push(e.id) },      // the chase returns without a death: the animal stays alive (no path to it)
    gather: async () => 0, goto: async () => ({ ok: false, err: 'timeout' }), penned,
  }
  const api = { statePath: (f) => path.join(dir, f) }
  const step = require('../brain/autopilot/pursue')(G, S, {}, api, () => {}, { daylightOk: () => true })
  return { step, notes, G, attacked }
}

test('pursue does not chase a chicken standing in one of our built pens (the hunting skills leave livestock alone)', async () => {
  const chicken = { id: 7, name: 'chicken', position: new Vec3(3, 64, 0.5), isValid: true }
  const r = rig({ goals: ['feather'], entities: { 7: chicken }, penned: (e) => e.id === 7 })
  assert.equal(await r.step.run(), false, 'no wild chicken, no feather')
  assert.deepEqual(r.attacked, [], `pursue attacked a penned chicken: ${JSON.stringify(r.attacked)}`)
})

test('a wild chicken that a chase leaves alive is dropped for a while, not chased again on the next run', async () => {
  const chicken = { id: 7, name: 'chicken', position: new Vec3(3, 64, 0.5), isValid: true }
  const r = rig({ goals: ['feather'], entities: { 7: chicken } })
  assert.equal(await r.step.run(), false)
  assert.equal(await r.step.run(), false)
  assert.deepEqual(r.attacked, [7], `the second run chased the same chicken again: ${JSON.stringify(r.attacked)}`)
})
