// Work order death-smeo444-was-shot-by-skeleton: the flee step at 2-4 hp, cornered after a long flight under fire, turned into a fight with the archer.
// assess.js: "cornered at low health by a single melee mob -> last stand" (its comment says a melee mob), but the check takes any single fighter within
// 3 blocks, so a skeleton that has shot the bot while it fled qualifies. The journal's 22:56 death: "fight skeleton (cornered, last stand)".
// Walking up to an archer at 3 hp is walking into its fire: the flight must go on. This test: a lone skeleton 2 blocks off, bot at 3 hp, cornered.
const test = require('node:test')
const assert = require('node:assert')
const { Vec3 } = require('vec3')
const { assess } = require('../brain/safety/assess')

const snap = (o = {}) => ({
  now: 1e6, me: { pos: new Vec3(0, 64, 0) }, health: 20, mode: 'fight', hasWeapon: true, owner: null, mobs: [], hurtBy: null, hurtRecently: false,
  recentHits: 0, recovering: false, giveUp: new Set(), fleeingSinceMs: null, night: false, outdoors: false, shelter: null, ...o
})
const mob = (name, x, z, id = 1, extra = {}) => ({ id, name, pos: new Vec3(x, 64, z), ...extra })

test('3 hp, cornered after 12 s of flight under fire, a lone skeleton 2 blocks off: the bot keeps fleeing, no last-stand fight with the archer', () => {
  const d = assess(snap({ health: 3, recentHits: 2, hurtRecently: true, fleeingSinceMs: 12000, mobs: [mob('skeleton', 2, 0, 7)] }))
  assert.notStrictEqual(d.action, 'fight', `action ${d.action} (${d.reason}): the bot walks up to the archer to fight it`)
  assert.strictEqual(d.action, 'flee')
})

test('3 hp, cornered, two skeletons (one 3 blocks off): still a flight, not a fight', () => {
  const d = assess(snap({ health: 3, recentHits: 2, hurtRecently: true, fleeingSinceMs: 12000, mobs: [mob('skeleton', 3, 0, 7), mob('skeleton', 12, 4, 8)] }))
  assert.strictEqual(d.action, 'flee')
})

test('3 hp, cornered by a lone zombie 2 blocks off: the last stand is kept (melee, as the rule says)', () => {
  const d = assess(snap({ health: 3, recentHits: 2, hurtRecently: true, fleeingSinceMs: 12000, mobs: [mob('zombie', 2, 0, 7)] }))
  assert.strictEqual(d.action, 'fight')
  assert.match(d.reason, /last stand/)
})
