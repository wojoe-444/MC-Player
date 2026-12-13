// brain/foodplot/plan.js: geometry, cell needs, seed reserve, net food and expansion rules (pure, no bot).
const test = require('node:test')
const assert = require('node:assert/strict')
const P = require('../brain/foodplot/plan')

const Z = P.normZone({ x1: 8, z1: 0, x2: 0, z2: 8, y: 60 })

test('zone: normalised corners, owns only the soil layer and the crop layer inside it', () => {
  assert.deepEqual(Z, { x0: 0, x1: 8, z0: 0, z1: 8, y: 60 })
  assert.equal(P.normZone({ x1: 'a', z1: 0, x2: 1, z2: 1, y: 3 }), null)
  assert.ok(P.owns(Z, { x: 3.4, y: 60, z: 8.9 }) && P.owns(Z, { x: 0, y: 61.5, z: 0 }))
  assert.ok(!P.owns(Z, { x: 3, y: 59, z: 3 }), 'the floor under the beds is not the plot\'s')
  assert.ok(!P.owns(Z, { x: 3, y: 62, z: 3 }) && !P.owns(Z, { x: 9, y: 60, z: 3 }) && !P.owns(null, { x: 0, y: 60, z: 0 }))
})

test('layout: 80 cells round the water, ring 1 (which walls the water in) first, dry cells only when asked', () => {
  const lay = P.layout(Z, { x: 4, z: 4 })
  assert.equal(lay.length, 80)
  assert.ok(!lay.some(c => c.x === 4 && c.z === 4))
  assert.deepEqual(lay.slice(0, 8).map(c => c.ring), Array(8).fill(1))
  assert.deepEqual(lay.slice(0, 4).map(c => c.k).sort(), ['3,4', '4,3', '4,5', '5,4'], 'the four sides of the water first')
  assert.ok(lay.every((c, i) => i === 0 || lay[i - 1].ring <= c.ring))
  const big = P.normZone({ x1: 0, z1: 0, x2: 10, z2: 4, y: 60 })
  assert.equal(P.layout(big, { x: 2, z: 2 }).length, 7 * 5 - 1, 'cells more than 4 from the water are dry: left out')
  assert.equal(P.layout(big, { x: 2, z: 2 }, { hydratedOnly: false }).length, 54)
})

test('classify: what each cell needs, and what is never touched', () => {
  const c = (o) => P.classify({ ground: 'farmland', above: 'air', below: 'stone', ...o })
  assert.equal(c({ above: 'carrots', age: 7 }), 'ripe')
  assert.equal(c({ above: 'carrots', age: 3 }), 'growing')
  assert.equal(c({}), 'bare')
  assert.equal(c({ ground: 'dirt' }), 'till')
  assert.equal(c({ ground: 'grass_block' }), 'till')
  assert.equal(c({ ground: 'air' }), 'fill')
  assert.equal(c({ ground: 'air', below: 'air' }), 'blocked', 'no floor to put dirt on')
  assert.equal(c({ ground: 'stone' }), 'blocked', 'a stone floor is not dug out')
  assert.equal(c({ ground: 'coarse_dirt' }), 'blocked')
  assert.equal(c({ above: 'wheat', age: 7 }), 'foreign')
  assert.equal(c({ above: 'torch' }), 'blocked')
  assert.equal(c({ light: 4 }), 'dark')
  assert.equal(c({ light: 12 }), 'bare')
  assert.equal(c({ ground: null }), 'unloaded')
})

test('net food excludes the supplied stock; deposits never exceed what the plot made', () => {
  assert.equal(P.produced({ harvested: 0, planted: 8 }), 0)
  assert.equal(P.produced({ harvested: 24, planted: 16 }), 8)
  // 100 supplied carrots in the bag, a plot that only gave back what it was planted with: nothing may be banked as surplus
  assert.equal(P.depositable({ bag: 100, reserveN: 12, ledger: { harvested: 40, planted: 40 } }), 0)
  assert.equal(P.depositable({ bag: 100, reserveN: 12, ledger: { harvested: 60, planted: 40 } }), 20)
  assert.equal(P.depositable({ bag: 100, reserveN: 12, ledger: { harvested: 60, planted: 40, deposited: 15 } }), 5)
  assert.equal(P.depositable({ bag: 20, reserveN: 12, ledger: { harvested: 60, planted: 40 } }), 8, 'the seeds for the next cycle stay in the bag')
  assert.equal(P.depositable({ bag: 100, reserveN: 0, ledger: { harvested: 60, planted: 40, deposited: 10, withdrawn: 10 } }), 20, 'a withdrawal frees banked room again')
  assert.equal(P.reserve({ pending: 2, unplanted: 3, nextStep: 8, keep: 4 }), 17)
})

test('expansion: built, one full harvest at this size, paid for by the plot, seeds in the bag, room left; force skips only the first two', () => {
  const base = { target: 8, active: 8, capacity: 80, step: 8, harvestsAtSize: 8, minCycles: 1, ledger: { harvested: 24, planted: 16 }, seeds: 12, pending: 0 }
  assert.deepEqual(P.expansion(base), { expand: true, to: 16, n: 8 })
  assert.match(P.expansion({ ...base, active: 6 }).why, /not fully built/)
  assert.match(P.expansion({ ...base, harvestsAtSize: 7 }).why, /waiting for a full harvest/)
  assert.match(P.expansion({ ...base, ledger: { harvested: 20, planted: 16 } }).why, /made 4 carrots net/)
  assert.match(P.expansion({ ...base, seeds: 9, pending: 2 }).why, /need 10 carrots/)
  assert.match(P.expansion({ ...base, target: 80, active: 80 }).why, /as big as/)
  assert.deepEqual(P.expansion({ ...base, target: 76, active: 76, harvestsAtSize: 76 }), { expand: true, to: 80, n: 4 })
  assert.equal(P.expansion({ ...base, harvestsAtSize: 0, ledger: {}, force: true }).expand, true)
  assert.equal(P.expansion({ ...base, seeds: 3, force: true }).expand, false)
})

test('agreed zones: noDig circles refuse carrots unless an allow box names them; a plot outside the work zone is refused', () => {
  const rules = { workZone: { x: 0, z: 0, r: 50 }, noDig: [{ x: 0, z: 0, r: 10 }], allow: [{ x0: 0, x1: 4, y0: 60, y1: 61, z0: 0, z1: 8, blocks: '^carrots$' }] }
  assert.equal(P.noDigAt(rules, 2, 61, 2), false)
  assert.equal(P.noDigAt(rules, 6, 61, 2), true)
  assert.equal(P.noDigAt(rules, 30, 61, 2), false)
  assert.equal(P.noDigAt(null, 6, 61, 2), false)
  assert.equal(P.noDigAt({ ...rules, allow: [{ ...rules.allow[0], blocks: '^wheat$' }] }, 2, 61, 2), true)
  assert.equal(P.outsideWorkZone(rules, Z), false)
  assert.equal(P.outsideWorkZone(rules, P.normZone({ x1: 100, z1: 100, x2: 108, z2: 108, y: 60 })), true)
})
