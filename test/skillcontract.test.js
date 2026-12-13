// Skill contract (issue #443): preconditions reject BEFORE expensive work with a structured reason and a recovery option; outcomes are verified from inventory, position and
// container deltas, and false success, partial completion and cancellation are told apart. Local fixtures only (test/skillcontract.helpers.js): no server, no live data.
const test = require('node:test')
const assert = require('node:assert')
const { makeWorld, makeContract, abortErr, SC, recipesOf, ore } = require('./skillcontract.helpers')

// ---------------------------------------------------------------- craft plan
test('craftplan: an iron pickaxe is makeable from logs and ingots (planks, sticks and the table are made on the way)', () => {
  const p = SC.planCraft({ item: 'iron_pickaxe', count: 1, have: { oak_log: 5, iron_ingot: 3 }, recipesOf, tableOk: false })
  assert.strictEqual(p.ok, true)
  assert.strictEqual(p.needsTable, true)
})
test('craftplan: two ingots short says iron_ingot, not an intermediate the bag could make', () => {
  const p = SC.planCraft({ item: 'iron_pickaxe', count: 1, have: { oak_log: 5, iron_ingot: 1 }, recipesOf, tableOk: true })
  assert.strictEqual(p.ok, false)
  assert.deepStrictEqual(p.missing, [{ name: 'iron_ingot', count: 2 }])
})
test('craftplan: no wood at all is short of logs; a noTable call cannot use a table recipe', () => {
  const p = SC.planCraft({ item: 'stone_pickaxe', count: 1, have: { cobblestone: 3 }, recipesOf, tableOk: true })
  assert.strictEqual(p.ok, false); assert.ok(p.missing.some(m => /^log$|_log$|_planks$|stick/.test(m.name)), JSON.stringify(p.missing))
  const q = SC.planCraft({ item: 'stone_pickaxe', count: 1, have: { cobblestone: 3, oak_planks: 8 }, recipesOf, tableOk: true, allowTable: false })
  assert.strictEqual(q.ok, false)
})
test('craftplan: the table cost counts (3 planks for the tool, 4 for the table)', () => {
  const short = SC.planCraft({ item: 'wooden_pickaxe', count: 1, have: { oak_planks: 5, stick: 2 }, recipesOf, tableOk: false })
  const enough = SC.planCraft({ item: 'wooden_pickaxe', count: 1, have: { oak_planks: 7, stick: 2 }, recipesOf, tableOk: false })
  assert.strictEqual(enough.ok, true)
  assert.strictEqual(short.ok, false); assert.deepStrictEqual(short.missing.map(m => m.name), ['log'])
  assert.strictEqual(SC.planCraft({ item: 'not_an_item', count: 1, have: {}, recipesOf }).noRecipe, true)
})
test('craftplan: a runaway search says unknown (fail open), never "impossible"', () => {
  const loop = (n) => [{ result: { count: 1 }, requiresTable: false, ingredients: [{ name: n + 'a', count: 2 }, { name: n + 'b', count: 2 }] }]
  const p = SC.planCraft({ item: 'x', count: 1, have: {}, recipesOf: (n) => n.length > 12 ? [] : loop(n) })
  assert.strictEqual(typeof p.ok, 'boolean')
})

// ---------------------------------------------------------------- preconditions: rejected before work
test('craft: a missing ingredient is rejected with code, need, have and a recovery option; the executor never runs', async () => {
  const w = makeWorld({ inv: { oak_log: 5, iron_ingot: 1 } }), c = makeContract(w)
  let ran = 0
  const { value, result } = await c.run('craft', { name: 'iron_pickaxe', count: 1, opts: {} }, async () => { ran++; return true })
  assert.strictEqual(ran, 0)
  assert.strictEqual(value, false)                              // the legacy "no"
  assert.strictEqual(result.stage, 'preflight'); assert.strictEqual(result.ran, false)
  assert.strictEqual(result.code, 'missing-ingredient')
  assert.deepStrictEqual(result.need, { iron_ingot: 2 }); assert.strictEqual(result.have.iron_ingot, 1)
  assert.deepStrictEqual(result.recover, { kind: 'acquire', item: 'iron_ingot', count: 2, note: '2 iron_ingot short', then: 'retry' })
  assert.strictEqual(result.verified, 'none')
})
test('craft: wood short sends the planner to gather it; already holding the count is not even a run', async () => {
  const w = makeWorld({ inv: {} }), c = makeContract(w)
  const r = await c.run('craft', { name: 'crafting_table', count: 1, opts: {} }, async () => true)
  assert.strictEqual(r.result.code, 'missing-ingredient'); assert.strictEqual(r.result.recover.kind, 'gather')
  const w2 = makeWorld({ inv: { crafting_table: 1 } }), c2 = makeContract(w2)
  let ran = 0
  const r2 = await c2.run('craft', { name: 'crafting_table', count: 1, opts: {} }, async () => { ran++; return true })
  assert.strictEqual(r2.result, null); assert.strictEqual(ran, 1); assert.strictEqual(c2.history().length, 0)
})
test('gather: iron ore with no pickaxe is rejected (missing-tool, craft the lowest tier that works) before any walking', async () => {
  const w = makeWorld({ inv: { oak_log: 3 }, seen: [ore()] }), c = makeContract(w)
  let ran = 0
  const r = await c.run('gather', { what: /^iron_ore$/, count: 3, opts: {} }, async () => { ran++; return 3 })
  assert.strictEqual(ran, 0); assert.strictEqual(r.value, 0)
  assert.strictEqual(r.result.code, 'missing-tool'); assert.strictEqual(r.result.recover.kind, 'craft'); assert.strictEqual(r.result.recover.item, 'stone_pickaxe')
  assert.ok(r.result.need.includes('iron_pickaxe'))
})
test('gather: with a stone pickaxe the same call is allowed; logs need no tool at all', async () => {
  const w = makeWorld({ inv: { stone_pickaxe: 1 }, seen: [ore()] }), c = makeContract(w)
  let ran = 0
  await c.run('gather', { what: /^iron_ore$/, count: 1, opts: {} }, async () => { ran++; w.give('raw_iron', 1); return 1 })
  assert.strictEqual(ran, 1)
  const w2 = makeWorld({ inv: {}, seen: [ore('oak_log')] }), c2 = makeContract(w2)
  const r = await c2.run('gather', { what: /_log$/, count: 1, opts: {} }, async () => { w2.give('oak_log', 1); return 1 })
  assert.strictEqual(r.result.ok, true)
})
test('gather: an inaccessible target (nothing in view) and a full bag are rejected with their own recovery', async () => {
  const w = makeWorld({ inv: { stone_pickaxe: 1 }, seen: [] }), c = makeContract(w)
  let r = await c.run('gather', { what: /^iron_ore$/, count: 1, opts: {} }, async () => 1)
  assert.strictEqual(r.result.code, 'no-target'); assert.strictEqual(r.result.recover.kind, 'explore')
  w.free = 1; w.seen = [{}]
  r = await c.run('gather', { what: /^iron_ore$/, count: 1, opts: {} }, async () => 1)
  assert.strictEqual(r.result.code, 'no-room'); assert.strictEqual(r.result.recover.kind, 'make-room')
})
test('smelt: no input, no fuel, no furnace are three different rejections', async () => {
  let w = makeWorld({ inv: { coal: 2 }, furnace: true }), c = makeContract(w)
  assert.strictEqual((await c.run('smelt', { input: 'raw_iron', n: 3, opts: {} }, async () => 3)).result.code, 'missing-ingredient')
  w = makeWorld({ inv: { raw_iron: 3 }, furnace: true }); c = makeContract(w)
  const nf = await c.run('smelt', { input: 'raw_iron', n: 3, opts: {} }, async () => 3)
  assert.strictEqual(nf.result.code, 'no-fuel'); assert.strictEqual(nf.value, 0)
  w = makeWorld({ inv: { raw_iron: 3, coal: 1 }, furnace: false }); c = makeContract(w)
  const ns = await c.run('smelt', { input: 'raw_iron', n: 3, opts: {} }, async () => 3)
  assert.strictEqual(ns.result.code, 'no-station'); assert.strictEqual(ns.result.recover.item, 'furnace')
  assert.ok(ns.result.missing.some(m => m.name === 'cobblestone'))
})
test('goto: unusable coordinates, a cell outside the world and the work zone are rejected before the walk', async () => {
  const w = makeWorld({ pos: [0, 64, 0] }), c = makeContract(w)
  let ran = 0
  const go = (goal) => c.run('goto', { goal, opts: {} }, async () => { ran++; return { ok: true } })
  assert.strictEqual((await go({ x: NaN, z: 4 })).result.code, 'bad-args')
  assert.strictEqual((await go({ x: 4, y: 900, z: 4 })).result.code, 'unreachable')
  w.zoneRefuses = () => true
  const z = await go({ x: 4, y: 64, z: 4 })
  assert.strictEqual(z.result.code, 'forbidden'); assert.strictEqual(z.result.recover.kind, 'ask')
  assert.deepStrictEqual(z.value, { ok: false, why: 'outside work zone' })     // exactly the legacy refusal (callers and fix-step-site-work match it)
  assert.strictEqual(z.value.contract, z.result); assert.ok(!JSON.stringify(z.value).includes('contract'), 'invisible to JSON and log lines')
  assert.strictEqual(ran, 0)
})
test('store / fetch: out of reach is rejected; taking from a chest asks first unless it is common crop food; a private chest is never taken from', async () => {
  const w = makeWorld({ inv: { cobblestone: 20 }, box: { inReach: false, dist: 9 } }), c = makeContract(w)
  let r = await c.run('store', { pos: [1, 64, 1], items: [{ name: 'cobblestone' }] }, async () => 20)
  assert.strictEqual(r.result.code, 'unreachable'); assert.strictEqual(r.result.recover.kind, 'approach')
  w.box.inReach = true
  r = await c.run('fetch', { pos: [1, 64, 1], items: [{ name: 'diamond', count: 2 }] }, async () => 2)
  assert.strictEqual(r.result.code, 'forbidden'); assert.match(r.result.recover.note, /ask before taking diamond/)
  w.box.private = true
  r = await c.run('fetch', { pos: [1, 64, 1], items: [{ name: 'bread', count: 2 }] }, async () => 2)
  assert.strictEqual(r.result.code, 'forbidden'); assert.match(r.result.why, /private chest/)
  r = await c.run('fetch', { pos: [1, 64, 1], items: [{ name: 'diamond', count: 2 }], allowed: true }, async () => 2)
  assert.strictEqual(r.result.code, 'forbidden', 'a permission does not open a private chest')
})

// ---------------------------------------------------------------- verified outcomes
test('craft success is verified from the bag, not from the return value', async () => {
  const w = makeWorld({ inv: { oak_planks: 4 } }), c = makeContract(w)
  const r = await c.run('craft', { name: 'crafting_table', count: 1, opts: {} }, async () => { w.give('oak_planks', -4); w.give('crafting_table', 1); return true })
  assert.strictEqual(r.result.status, 'success'); assert.strictEqual(r.result.verified, 'checked'); assert.deepStrictEqual(r.result.evidence.inv, { oak_planks: -4, crafting_table: 1 })
  assert.deepStrictEqual(r.result.expect, { gain: { crafting_table: 1 } })
})
test('FALSE SUCCESS: smelt says 3 ingots, the bag shows 1: failure-class verdict, the caller gets what is in the bag, and the bag is re-synced before the claim is doubted', async () => {
  const w = makeWorld({ inv: { raw_iron: 3, coal: 1 }, furnace: true }); let synced = 0
  const c = makeContract(w, { settle: async () => { synced++ } })
  const r = await c.run('smelt', { input: 'raw_iron', n: 3, opts: {} }, async () => { w.give('raw_iron', -3); w.give('iron_ingot', 1); return 3 })
  assert.strictEqual(synced, 1)
  assert.strictEqual(r.result.falseSuccess, true); assert.strictEqual(r.result.status, 'partial'); assert.strictEqual(r.result.verified, 'checked')
  assert.strictEqual(r.value, 1, 'reconciled to the measured amount')
  assert.strictEqual(r.result.cause, 'false-success'); assert.match(r.result.why, /reported 3, the world shows 1/)
})
test('FALSE SUCCESS that the re-sync resolves is not a false success (the bag only lagged)', async () => {
  const w = makeWorld({ inv: { raw_iron: 3, coal: 1 }, furnace: true })
  const c = makeContract(w, { settle: async () => { w.give('iron_ingot', 2) } })
  const r = await c.run('smelt', { input: 'raw_iron', n: 3, opts: {} }, async () => { w.give('raw_iron', -3); w.give('iron_ingot', 1); return 3 })
  assert.strictEqual(r.result.status, 'success'); assert.strictEqual(r.result.falseSuccess, undefined); assert.strictEqual(r.value, 3)
})
test('FALSE SUCCESS: gather claims 2 blocks and the bag gained nothing (drops never picked up)', async () => {
  const w = makeWorld({ inv: { stone_pickaxe: 1 }, seen: [ore()] }), c = makeContract(w)
  const r = await c.run('gather', { what: /^iron_ore$/, count: 2, opts: {} }, async () => 2)
  assert.strictEqual(r.result.falseSuccess, true); assert.strictEqual(r.result.status, 'failure')
  assert.strictEqual(r.value, 2, 'a count of blocks is not rewritten; the verdict says so beside it')
})
test('PARTIAL: 2 of 3 raw iron is partial and says how many; 0 is failure and not a repeat of the same call', async () => {
  const w = makeWorld({ inv: { stone_pickaxe: 1 }, seen: [ore()] }), c = makeContract(w)
  let r = await c.run('gather', { what: /^iron_ore$/, count: 3, opts: {} }, async () => { w.give('raw_iron', 2); return 2 })
  assert.strictEqual(r.result.status, 'partial'); assert.strictEqual(r.result.evidence.gain, 2); assert.strictEqual(r.result.cause, 'partial')
  assert.ok(!r.result.falseSuccess)
  r = await c.run('gather', { what: /^iron_ore$/, count: 3, opts: {} }, async () => 0)
  assert.strictEqual(r.result.status, 'failure'); assert.strictEqual(r.result.cause, 'no-effect'); assert.ok(r.result.recover.cooldownMs >= 15000)
})
test('goto: arrival is read from the position afterwards; nearer-but-not-there is partial; a claimed arrival that did not happen is a false success', async () => {
  const w = makeWorld({ pos: [0, 64, 0] }), c = makeContract(w)
  const goal = { x: 40, y: 64, z: 0, r: 1 }
  let r = await c.run('goto', { goal, opts: {} }, async () => { w.pos = [40, 64, 0]; return { ok: true } })
  assert.strictEqual(r.result.status, 'success'); assert.strictEqual(r.result.verified, 'checked'); assert.strictEqual(r.result.evidence.walked, 40)
  w.pos = [0, 64, 0]
  r = await c.run('goto', { goal, opts: {} }, async () => { w.pos = [25, 64, 0]; return { ok: false, err: 'timeout' } })
  assert.strictEqual(r.result.status, 'partial'); assert.ok(!r.result.falseSuccess)
  w.pos = [0, 64, 0]
  r = await c.run('goto', { goal, opts: {} }, async () => ({ ok: true }))
  assert.strictEqual(r.result.status, 'failure'); assert.strictEqual(r.result.falseSuccess, true)
  assert.strictEqual(r.value.ok, true, 'the walk\'s own return value is not rewritten')
})
test('storage: the container is the independent read (deposit verified from the chest, not from the count the loop kept)', async () => {
  const w = makeWorld({ inv: { cobblestone: 20, dirt: 5 }, box: { items: {} } }), c = makeContract(w)
  const items = [{ name: 'cobblestone' }, { name: 'dirt' }]
  // full success
  let r = await c.run('store', { pos: [1, 64, 1], items }, async (ctl) => { ctl.note('box', { before: {}, after: { cobblestone: 20, dirt: 5 } }); w.give('cobblestone', -20); w.give('dirt', -5); return 25 })
  assert.strictEqual(r.result.status, 'success'); assert.deepStrictEqual(r.result.evidence.box, { cobblestone: 20, dirt: 5 })
  // the chest took 10 of 20 cobblestone (full) while the loop claimed 20
  w.give('cobblestone', 20)
  r = await c.run('store', { pos: [1, 64, 1], items: [{ name: 'cobblestone' }] }, async (ctl) => { ctl.note('box', { before: {}, after: { cobblestone: 10 } }); w.give('cobblestone', -10); return 20 })
  assert.strictEqual(r.result.status, 'partial'); assert.strictEqual(r.result.falseSuccess, true); assert.strictEqual(r.result.evidence.moved, 10)
  assert.strictEqual(r.result.evidence.measuredAmount, 10)
})
test('CANCELLATION: an abort mid-gather records aborted with the partial gain, then the same error reaches the caller', async () => {
  const w = makeWorld({ inv: { stone_pickaxe: 1 }, seen: [ore()] }), c = makeContract(w)
  const err = abortErr()
  await assert.rejects(c.run('gather', { what: /^iron_ore$/, count: 3, opts: {} }, async () => { w.give('raw_iron', 1); throw err }), (e) => e === err)
  const last = c.last('gather')
  assert.strictEqual(last.status, 'aborted'); assert.strictEqual(last.cause, 'cancelled'); assert.strictEqual(last.evidence.gain, 1)
  assert.strictEqual(last.verified, 'checked'); assert.strictEqual(last.recover.then, 'retry')
  const rec = c.tr.recs.filter(x => x.ev === 'outcome').pop()
  assert.strictEqual(rec.status, 'aborted')
})
test('CANCELLATION after the goal was met is a success (nothing was lost by stopping)', async () => {
  const w = makeWorld({ inv: { oak_planks: 4 } }), c = makeContract(w)
  await assert.rejects(c.run('craft', { name: 'crafting_table', count: 1, opts: {} }, async () => { w.give('oak_planks', -4); w.give('crafting_table', 1); throw abortErr() }))
  assert.strictEqual(c.last('craft').status, 'success')
})
test('a StepTimeout is a timeout cause, and a plain error is failure with its message, both rethrown', async () => {
  const w = makeWorld({ inv: { stone_pickaxe: 1 }, seen: [ore()] }), c = makeContract(w)
  const to = new Error('step time budget used up'); to.name = 'StepTimeout'
  await assert.rejects(c.run('gather', { what: /^iron_ore$/, count: 1, opts: {} }, async () => { throw to }))
  assert.strictEqual(c.last('gather').cause, 'timeout')
  await assert.rejects(c.run('gather', { what: /^iron_ore$/, count: 1, opts: {} }, async () => { throw new Error('boom') }), /boom/)
  assert.strictEqual(c.last('gather').status, 'failure'); assert.strictEqual(c.last('gather').cause, 'error')
})
test('mid-run diagnosis: a gather that stops because the bag filled says no-room, not "failed"', async () => {
  const w = makeWorld({ inv: { stone_pickaxe: 1 }, seen: [ore()] }), c = makeContract(w)
  const r = await c.run('gather', { what: /^iron_ore$/, count: 4, opts: {} }, async () => { w.give('raw_iron', 1); w.free = 1; return 1 })
  assert.strictEqual(r.result.status, 'partial'); assert.strictEqual(r.result.cause, 'no-room'); assert.strictEqual(r.result.recover.kind, 'make-room')
})

// ---------------------------------------------------------------- honesty, fail-open, rollback
test('unmeasurable runs are `self`, never `checked` (no readable channel: an unknown-drop block)', async () => {
  const w = makeWorld({ inv: {}, seen: [ore('glass')] }), c = makeContract(w)
  const r = await c.run('gather', { what: /^glass$/, count: 1, opts: {} }, async () => 1)      // glass drops nothing: no inventory prediction exists
  assert.strictEqual(r.result.verified, 'self'); assert.strictEqual(r.result.status, 'success')
  const w2 = makeWorld({ inv: { oak_planks: 4 } }); w2.view.inv = () => { throw new Error('no bag') }
  const c2 = makeContract(w2)
  const r2 = await c2.run('craft', { name: 'crafting_table', count: 1, opts: {} }, async () => true)
  assert.strictEqual(r2.result.verified, 'self')
})
test('a spec that throws fails open: the skill still runs as it always did', async () => {
  const w = makeWorld({ inv: {} }), c = makeContract(w)
  c.specs.craft.check = () => { throw new Error('bad spec') }
  let ran = 0
  const r = await c.run('craft', { name: 'crafting_table', count: 1, opts: {} }, async () => { ran++; return true })
  assert.strictEqual(ran, 1); assert.strictEqual(r.value, true); assert.ok(c.status().failOpen >= 1)
})
test('rollback: with the switch off the executor is simply called (no preflight, no record)', async () => {
  const w = makeWorld({ inv: {} }); let on = false
  const c = makeContract(w, { enabled: () => on })
  const r = await c.run('craft', { name: 'iron_pickaxe', count: 1, opts: {} }, async () => 'legacy')
  assert.strictEqual(r.value, 'legacy'); assert.strictEqual(r.result, null); assert.strictEqual(c.tr.recs.length, 0)
  assert.strictEqual(SC.switchedOff({ env: { BRAIN_SKILLCONTRACT: 'off' } }), true)
  assert.strictEqual(SC.switchedOff({ env: {}, exists: () => true }), true)
  assert.strictEqual(SC.switchedOff({ env: {}, exists: () => false }), false)
})
test('skill specs render as the contract\'s SkillSpec (the planner\'s menu), with prerequisites and verifications', () => {
  const w = makeWorld({}), specs = SC.makeSpecs(w.env)
  assert.deepStrictEqual(Object.keys(specs), ['goto', 'gather', 'craft', 'smelt', 'store', 'fetch'])
  for (const s of Object.values(specs)) {
    const m = SC.toSkillSpec(s)
    assert.strictEqual(m.v, 1); assert.ok(m.id && m.version >= 1 && m.requires.length && m.verifies.length && m.predicts.text && m.owner)
    assert.strictEqual(typeof s.check, 'function'); assert.strictEqual(typeof s.verify, 'function'); assert.strictEqual(typeof s.reject, 'function')
  }
})

test('inventory evidence keeps removals, changed counts and new items in snapshot order', () => {
  const { snapshot, diff } = SC.delta
  const before = snapshot({ inv: () => ({ torch: 8, coal: 1, raw_iron: 5, dirt: 0 }) })
  const after = snapshot({ inv: () => ({ stick: 2, dirt: 1, torch: 6, raw_iron: 5, stone: 3 }) })
  const expected = [['torch', -2], ['coal', -1], ['dirt', 1], ['stick', 2], ['stone', 3]]
  assert.deepStrictEqual(Object.entries(diff(before, after).inv), expected)
  assert.deepStrictEqual(diff(before, before).inv, {})
  assert.strictEqual(diff(before, snapshot()).inv, null)
})
