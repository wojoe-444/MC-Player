// Work order step-explore (reopened): the idle explore run ends 'still underground after the way up failed', and the journal does not say what the
// bot can cut with. Without a pickaxe in the bag S.equipFor refuses stone, so the climb (M.ascend, clearCell) cannot cut a stone roof or wall and
// goSurface answers 'stuck' at once, while the journal shows the bot holding only dirt and picking the wood step (its need is 'no pickaxe').
// The stuck result has to carry the pickaxe tier, so a pickaxe-less dead end can be told apart from a cave with no wall to climb.
// This drives the real G.step with a made-up bot under a stone roof; only the navigator, goSurface and the block reader are stubs.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')

const AIR = { name: 'air', boundingBox: 'empty' }

// the bot stands at 0.5,60,0.5 with no sky; one stone block 4 above its feet (y64); the bag's best pickaxe tier is `pickaxeTier`
function rig({ pickaxeTier }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-explore-pickaxe-'))
  const bot = new EventEmitter()
  bot.time = { day: 1, timeOfDay: 6000 }; bot.health = 20; bot.food = 20
  bot.entity = { position: new Vec3(0.5, 60, 0.5) }
  const roofBlock = { name: 'stone', boundingBox: 'block' }
  const ends = []
  const base = {
    bot, goals: { GoalNear: function (x, y, z, r) { Object.assign(this, { x, y, z, r }) }, GoalXZ: function (x, z) { Object.assign(this, { x, z }) } },
    v: (x, y, z) => new Vec3(x, y, z), isNight: () => false, nightHold: false, skyVisible: () => false, dist: (p) => bot.entity.position.distanceTo(p),
    block: (p) => (p.x === 0 && p.z === 0 && p.y === 64 ? roofBlock : AIR),
    toolTier: (kind) => (kind === 'pickaxe' ? pickaxeTier : 0),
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

test('the stuck explore result names a bot with no pickaxe, the reason the stone roof could not be cut', async () => {
  const r = rig({ pickaxeTier: 0 })
  await r.G.step()
  assert.equal(r.G.lastStep, 'explore', 'the idle branch did not pick explore')
  const why = String(r.ends[0] && r.ends[0].why)
  assert.match(why, /underground/, 'premise: the run ended as stuck underground: ' + why)
  assert.match(why, /pickaxe tier 0/, `the stuck result does not say the bot has no pickaxe to cut stone with: ${why}`)
})

test('the stuck explore result names a stone pickaxe in the bag, so a bot that can cut stone is told apart', async () => {
  const r = rig({ pickaxeTier: 2 })
  await r.G.step()
  const why = String(r.ends[0] && r.ends[0].why)
  assert.match(why, /underground/, 'premise: the run ended as stuck underground: ' + why)
  assert.match(why, /pickaxe tier 2/, `the stuck result does not say which pickaxe the bot holds: ${why}`)
})
