// Work order step-explore (reopened): the idle explore run ends 'still underground after the way up failed; one plain walk from here went nowhere'
// and says nothing about what is overhead. skyVisible() counts any full block as a roof, so a bot under a leaf canopy at y<64 reads as underground
// too (test/fix-step-wood-stock-home.test.js: 'under cover (a mine or a canopy)'). A cave roof and a canopy look the same in the journal, and
// that is the fact that tells the two causes apart. This drives the real G.step with a made-up bot at y60 with one block overhead; only the
// navigator, goSurface, the climb and the block reader are stubs.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')

const AIR = { name: 'air', boundingBox: 'empty' }

// roof: the name of the one full block 4 above the bot's feet (y64), the bot stands at 0.5,60,0.5 with no sky
function rig({ roof }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-explore-roof-'))
  const bot = new EventEmitter()
  bot.time = { day: 1, timeOfDay: 6000 }; bot.health = 20; bot.food = 20
  bot.entity = { position: new Vec3(0.5, 60, 0.5) }
  const roofBlock = { name: roof, boundingBox: 'block' }
  const ends = []
  const base = {
    bot, goals: { GoalNear: function (x, y, z, r) { Object.assign(this, { x, y, z, r }) }, GoalXZ: function (x, z) { Object.assign(this, { x, z }) } },
    v: (x, y, z) => new Vec3(x, y, z), isNight: () => false, nightHold: false, skyVisible: () => false, dist: (p) => bot.entity.position.distanceTo(p),
    block: (p) => (p.x === 0 && p.z === 0 && p.y === 64 ? roofBlock : AIR),
    check() {}, wait: async () => {}, count: () => 0,
    goto: async () => ({ ok: false, err: 'nopath' }),
  }
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const M = { goSurface: async () => 'stuck: false', ascend: async () => ({ ok: false }) }
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  const G = require('../brain/autopilot/goals')(S, M, api, () => {})
  G.steps.length = 0                                  // no routine step is due: the idle branch runs
  G.onStepEnd = (e) => ends.push(e)
  return { G, ends }
}

test('the stuck explore result names a leaf canopy overhead, so a canopy and a cave can be told apart in the journal', async () => {
  const r = rig({ roof: 'oak_leaves' })
  await r.G.step()
  assert.equal(r.G.lastStep, 'explore', 'the idle branch did not pick explore')
  const why = String(r.ends[0] && r.ends[0].why)
  assert.match(why, /underground/, 'premise: the run ended as stuck underground: ' + why)
  assert.match(why, /oak_leaves/, `the stuck result does not say what is overhead (a canopy reads as underground too): ${why}`)
})

test('the stuck explore result names a stone roof overhead, a real cave', async () => {
  const r = rig({ roof: 'stone' })
  await r.G.step()
  const why = String(r.ends[0] && r.ends[0].why)
  assert.match(why, /stone/, `the stuck result does not say what is overhead (a cave roof): ${why}`)
})
