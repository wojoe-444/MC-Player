// Fixtures for the forward model tests (issue #455): synthetic facts, a real skill-learning model on a fake clock, hand-made sites. No server, no Minecraft, no network, no live data.
'use strict'
const { createModel } = require('../brain/skilllearn/model')
const { bucket } = require('../brain/skilllearn/adapt')

const T0 = Date.UTC(2026, 11, 11, 10, 0, 0)
const MIN = 60000
const clock = (t0 = T0) => { const c = { t: t0, now: () => c.t, adv: (ms) => { c.t += ms; return c.t } }; return c }

// what the learner is told: n measured gathers of `units` iron ore at one place (every one a checked measurement)
function teach(model, { pos, n = 8, ok = n, units = 4, msPerUnit = 15000, terrain = 'level', richness = 'rich', subject = 'iron_ore', partial = 0.5 }) {
  const siteId = bucket([pos.x, pos.y, pos.z])
  for (let i = 0; i < n; i++) {
    const success = i < ok
    const gain = success ? units : Math.floor(units * partial)
    model.record({ skill: 'gather', subject, terrain, richness, siteId, dim: 'overworld', units, status: success ? 'success' : gain > 0 ? 'partial' : 'failure', verified: 'checked', ran: true, ms: Math.round(units * msPerUnit), gain, asked: units })
  }
}

const POS = { x: 60, y: 20, z: 0 }
const walked = (secs, o = {}) => ({ known: true, secs, samples: 4, successRate: 1, range: [Math.round(secs * 0.85), Math.round(secs * 1.3)], basis: 'walked', conf: 0.7, ...o })
const mine = (o = {}) => ({ key: '60,20,0', kind: 'mine', pos: POS, status: 'available', conf: 0.9, ageMs: 5 * MIN, lastSeenAt: T0 - 5 * MIN, observed: 8, access: { mode: 'free', reason: 'open-world' }, travel: walked(60), hazard: null, ...o })
const stock = (o = {}) => ({ key: '5,64,5', kind: 'stock', pos: { x: 5, y: 64, z: 5 }, status: 'available', conf: 0.95, ageMs: 3 * MIN, lastSeenAt: T0 - 3 * MIN, count: 4, access: { mode: 'free', reason: 'my-own' }, travel: walked(30), ...o })
const facts = (o = {}) => ({
  now: T0, goal: 'iron_pickaxe', item: 'raw_iron', need: 4, subject: 'iron_ore', here: { x: 0, y: 20, z: 0 }, home: { x: 0, y: 64, z: 0 }, deadlineMs: 10 * MIN,
  reserve: { food: 16, torches: 20, freeSlots: 20 }, branch: { available: true, overheadMs: 0, returnMs: 0, torches: 8, y: 16 }, bias: { branch: { n: 0, ms: 1, yield: 1 } }, sites: [], stocks: [], ...o
})
// a learner with a good record at POS, and the deps forward.decide reads
function wired({ c = clock(), pos = POS, n = 8, ok = n, extra = {} } = {}) {
  const model = createModel({ now: c.now })
  if (n) teach(model, { pos, n, ok })
  const calls = []
  const estimate = (q) => { calls.push(q); return model.estimate(q) }
  return { c, model, calls, deps: { estimate, ...extra } }
}
const deepFreeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const k of Object.keys(o)) deepFreeze(o[k]) } return o }

module.exports = { T0, MIN, clock, teach, walked, mine, stock, facts, wired, deepFreeze, POS }
