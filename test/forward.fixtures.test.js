// Deterministic claims from test/forward.fixtures.js (issue #455). The worlds are invented: these assert what the mechanism does, not that it plays better on a real map.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const X = require('./forward.fixtures')

const rows = X.scenarios(), by = (frag) => rows.find(r => r.label.includes(frag))
const cmp = X.compare(), world = (frag, warm) => cmp.find(r => r.world.startsWith(frag) && r.world.includes(warm ? 'warm' : 'cold'))

test('table 1: depletion, low confidence, a deadline and travel cost each change the choice recorded by the model, and the rules veto before any score', () => {
  assert.equal(by('baseline').advice, 'change'); assert.match(by('baseline').choice, /^revisit/)
  assert.equal(by('depleted').choice, 'branch'); assert.equal(by('low confidence').choice, 'branch')
  assert.equal(by('4 minutes').choice, 'branch'); assert.equal(by('3 minutes').advice, 'defer')
  assert.equal(by('7 minutes').choice, 'branch'); assert.match(by('56 s').choice, /^revisit/)
  assert.equal(by('10 torches').advice, 'default-unfit')
  for (const k of ['no-dig', 'lava', 'not ours']) assert.equal(by(k).choice, 'branch', k)
  for (const r of rows) assert.ok(r.why && r.why.length > 10, 'every row says why: ' + r.label)
})

test('table 2: with nothing measured the model plays exactly like the default; with measurements it helps when the memory is right or stale and is honestly worse where tunnels are rich', () => {
  for (const w of ['memory is right', 'memory is stale', 'tunnels are rich']) {
    const c = world(w, false)
    assert.equal(c.legs.revisit, 0, w + ': cold never revisits'); assert.equal(c.forwardMinPerOre, c.defaultMinPerOre); assert.equal(c.forwardOre, c.defaultOre)
  }
  assert.ok(world('memory is right', true).forwardMinPerOre < world('memory is right', true).defaultMinPerOre * 0.9)
  assert.ok(world('memory is stale', true).forwardMinPerOre < world('memory is stale', true).defaultMinPerOre)
  const rich = world('tunnels are rich', true)
  assert.ok(rich.forwardMinPerOre > rich.defaultMinPerOre, 'a recorded negative result: cautious scoring loses where the default is already good')
  assert.ok(rich.forwardMinPerOre < rich.defaultMinPerOre * 1.4, 'but the regret is bounded')
})

test('table 2: forecasts are compared with outcomes and the error does not grow with experience', () => {
  for (const c of cmp.filter(r => r.world.includes('warm'))) {
    assert.ok(c.closed > 40, 'outcomes were recorded: ' + c.world)
    assert.ok(c.errLate <= c.errEarly + 0.05, `error ${c.errEarly} -> ${c.errLate}: ${c.world}`)
    assert.ok(c.belowLow / c.closed < 0.25, 'the cautious forecast holds most of the time: ' + c.world)
  }
})

test('the computation is bounded: a crowded fact set is cut down and priced within the evaluation budget', () => {
  const F = require('../brain/autopilot/forward'), H = require('./forward.helpers')
  const w = H.wired(), many = Array.from({ length: 40 }, (_, i) => H.mine({ key: 'k' + i, pos: { x: 60 + i, y: 20, z: 0 } }))
  const t0 = process.hrtime.bigint(), d = F.decide(H.facts({ sites: many, stocks: many.map((m, i) => H.stock({ key: 's' + i })) }), w.deps)
  assert.ok(Number(process.hrtime.bigint() - t0) / 1e6 < 250, 'decide stays cheap')
  assert.ok(d.budget.evals <= F.LIMITS.maxEvals); assert.ok(d.budget.plans <= F.LIMITS.maxPlans); assert.ok(w.calls.length <= F.LIMITS.maxEvals)
})
