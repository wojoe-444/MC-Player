// The skill contract writes through the real trace recorder (brain/runlog/trace.js, issue #441/#458): which records, which `verified` level, and what is NOT written.
// Temp directory only; no bot, no server.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { createTraceRecorder } = require('../brain/runlog/trace')
const contracts = require('../brain/contracts')
const { makeWorld, makeContract, ore } = require('./skillcontract.helpers')

function recorder(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skilltrace-'))
  const tr = createTraceRecorder({ dir, ...opts })
  const read = () => { try { return fs.readFileSync(path.join(dir, 'trace.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => contracts.read(l)) } catch { return [] } }
  return { tr, dir, read, recs: () => read().map(x => x.rec) }
}

test('a verified gather is one chain: observation, decision, skill with its prediction, outcome `checked`; every line reads back ok', async () => {
  const { tr, read, recs } = recorder()
  const w = makeWorld({ inv: { stone_pickaxe: 1 }, seen: [ore()] }), c = makeContract(w, { trace: tr })
  await c.run('gather', { what: /^iron_ore$/, count: 2, opts: {} }, async () => { w.give('raw_iron', 2); return 2 })
  assert.ok(read().every(x => x.status === 'ok'), JSON.stringify(read().map(x => x.status)))
  const r = recs(); assert.deepStrictEqual(r.map(x => x.ev), ['observation', 'decision', 'skill', 'outcome'])
  assert.strictEqual(new Set(r.map(x => x.cid)).size, 1)
  assert.strictEqual(r[1].by, 'skills'); assert.strictEqual(r[1].action, 'gather'); assert.strictEqual(r[1].planner, 'deterministic')
  assert.strictEqual(r[2].skill, 'gather'); assert.strictEqual(r[2].skillV, 1); assert.deepStrictEqual(r[2].expect, { gain: { raw_iron: 2 } })
  assert.strictEqual(r[3].status, 'success'); assert.strictEqual(r[3].verified, 'checked'); assert.strictEqual(r[3].evidence.gain, 2)
  const chain = contracts.reconstruct(r, { cid: r[0].cid })
  assert.ok(!JSON.stringify(chain).includes('no-outcome'))
  assert.strictEqual(tr.open().length, 0, 'the chain is closed')
})
test('a rejection is on the record as a failure that never ran, `verified: none`, with its reason code (so it cannot pass for a measured failure of the skill)', async () => {
  const t = recorder(), w = makeWorld({ inv: { oak_log: 4, iron_ingot: 1 } }), c = makeContract(w, { trace: t.tr })
  await c.run('craft', { name: 'iron_pickaxe', count: 1, opts: {} }, async () => { throw new Error('must not run') })
  const r = t.recs(); assert.deepStrictEqual(r.map(x => x.ev), ['observation', 'decision', 'outcome'])
  assert.strictEqual(r[2].status, 'failure'); assert.strictEqual(r[2].verified, 'none')
  assert.match(r[2].why, /precondition missing-ingredient/); assert.strictEqual(r[2].evidence.ran, false); assert.strictEqual(r[2].evidence.stage, 'preflight'); assert.deepStrictEqual(r[2].evidence.need, { iron_ingot: 2 })
})
test('only what was measured is `checked`: an unreadable drop (glass) is `self`, an unreadable bag is `self`', async () => {
  const t = recorder(), w = makeWorld({ inv: {}, seen: [ore('glass')] }), c = makeContract(w, { trace: t.tr })
  await c.run('gather', { what: /^glass$/, count: 1, opts: {} }, async () => 1)
  assert.strictEqual(t.recs().pop().verified, 'self')
})
test('aborted: the interrupted chain is closed by an `aborted` outcome with the measured part, not left open', async () => {
  const t = recorder(), w = makeWorld({ inv: { stone_pickaxe: 1 }, seen: [ore()] }), c = makeContract(w, { trace: t.tr })
  const e = new Error('aborted'); e.name = 'AbortError'
  await assert.rejects(c.run('gather', { what: /^iron_ore$/, count: 3, opts: {} }, async () => { w.give('raw_iron', 1); throw e }))
  const o = t.recs().pop(); assert.strictEqual(o.ev, 'outcome'); assert.strictEqual(o.status, 'aborted'); assert.strictEqual(o.evidence.gain, 1)
  assert.strictEqual(t.tr.open().length, 0)
})
test('the step chain is untouched: skill chains are by `skills`, the runlog step stays open until its own end, and the skill names its step', async () => {
  const t = recorder(), w = makeWorld({ inv: { stone_pickaxe: 1 }, seen: [ore()] })
  const step = t.tr.observe({ source: 'runlog', facts: {} }); t.tr.decide(step, { by: 'runlog', action: 'iron', planner: 'deterministic' })
  const c = makeContract(w, { trace: t.tr, parent: () => t.tr.findOpen({ by: 'runlog' }) })
  await c.run('gather', { what: /^iron_ore$/, count: 1, opts: {} }, async () => { w.give('raw_iron', 1); return 1 })
  assert.strictEqual(t.tr.findOpen({ action: 'iron', by: 'runlog' }), step)
  const d = t.recs().find(x => x.ev === 'decision' && x.by === 'skills'); assert.strictEqual(d.args.step, step)
  assert.strictEqual(t.tr.findOpen({ action: 'gather', by: 'runlog' }), null)
})
test('a skill inside a skill is checked but not traced a second time; a run of many is capped so it cannot starve the step chains', async () => {
  const t = recorder(), w = makeWorld({ inv: { oak_log: 8 } }), c = makeContract(w, { trace: t.tr })
  await c.run('craft', { name: 'oak_planks', count: 4, opts: {} }, async () => {
    await c.run('craft', { name: 'oak_planks', count: 4, opts: {} }, async () => { w.give('oak_log', -1); w.give('oak_planks', 4); return true })
    return true
  })
  assert.strictEqual(t.recs().filter(x => x.ev === 'decision').length, 1)
  assert.strictEqual(c.history().length, 2, 'the inner call is still verified and remembered')
  const cap = recorder(), w2 = makeWorld({ inv: { oak_planks: 4 } }), c2 = makeContract(w2, { trace: cap.tr, maxTracedPerMin: 3 })
  for (let i = 0; i < 6; i++) { w2.inv = { oak_planks: 4 }; await c2.run('craft', { name: 'crafting_table', count: 1, opts: {} }, async () => { w2.give('oak_planks', -4); w2.give('crafting_table', 1); return true }) }
  assert.strictEqual(cap.recs().filter(x => x.ev === 'decision').length, 3); assert.strictEqual(c2.status().traceSkipped, 3)
  assert.strictEqual(c2.history().length, 6)
})
test('goto is traced only when it mattered: a short walk that arrived leaves nothing, a long one, a failed one and a refused one do', async () => {
  const t = recorder(), w = makeWorld({ pos: [0, 64, 0] }), c = makeContract(w, { trace: t.tr })
  await c.run('goto', { goal: { x: 3, y: 64, z: 0, r: 1 }, opts: {} }, async () => { w.pos = [3, 64, 0]; return { ok: true } })
  assert.strictEqual(t.recs().length, 0)
  await c.run('goto', { goal: { x: 60, y: 64, z: 0, r: 1 }, opts: {} }, async () => { w.pos = [60, 64, 0]; return { ok: true } })
  assert.strictEqual(t.recs().filter(x => x.ev === 'outcome').length, 1)
  await c.run('goto', { goal: { x: 100, y: 64, z: 0, r: 1 }, opts: {} }, async () => ({ ok: false, err: 'nopath' }))
  const outs = t.recs().filter(x => x.ev === 'outcome'); assert.strictEqual(outs.length, 2); assert.strictEqual(outs[1].status, 'failure'); assert.strictEqual(outs[1].verified, 'checked')
  assert.ok(t.recs().filter(x => x.ev === 'skill').every(x => x.skill === 'goto' && x.expect && x.expect.arrive))
})
test('recorder off, or absent: nothing is written, nothing throws, the skill still runs and is verified in memory', async () => {
  const off = recorder({ enabled: () => false }), w = makeWorld({ inv: { oak_planks: 4 } }), c = makeContract(w, { trace: off.tr })
  const r = await c.run('craft', { name: 'crafting_table', count: 1, opts: {} }, async () => { w.give('oak_planks', -4); w.give('crafting_table', 1); return true })
  assert.strictEqual(r.result.verified, 'checked'); assert.strictEqual(off.recs().length, 0)
  const w2 = makeWorld({ inv: { oak_planks: 4 } }), c2 = makeContract(w2, { trace: null })
  assert.strictEqual((await c2.run('craft', { name: 'crafting_table', count: 1, opts: {} }, async () => { w2.give('oak_planks', -4); w2.give('crafting_table', 1); return true })).result.status, 'success')
})
test('privacy: only declared, small fields reach the file (no chat, no free text from the caller)', async () => {
  const t = recorder(), w = makeWorld({ inv: { cobblestone: 5 }, box: { items: {} } }), c = makeContract(w, { trace: t.tr })
  await c.run('store', { pos: [1, 64, 1], items: [{ name: 'cobblestone' }], chat: 'hello Walter, my password=hunter2' }, async (ctl) => { ctl.note('box', { before: {}, after: { cobblestone: 5 } }); w.give('cobblestone', -5); return 5 })
  const raw = fs.readFileSync(path.join(t.dir, 'trace.jsonl'), 'utf8')
  assert.ok(!/hunter2|Walter/.test(raw)); assert.ok(raw.length < 2500)
})

test('two scheduler tasks interleaving at an await are not "nested" in each other, and a scope that changes under a running skill leaves no stuck depth', async () => {
  const t = recorder(), w = makeWorld({ inv: { stone_pickaxe: 1, oak_planks: 4 }, seen: [ore()] })
  let cur = 'autopilot'
  const c = makeContract(w, { trace: t.tr, scope: () => cur })
  let release; const gate = new Promise(r => { release = r })
  const a = c.run('gather', { what: /^iron_ore$/, count: 1, opts: {} }, async () => { await gate; w.give('raw_iron', 1); return 1 })
  cur = 'husbandry'                                           // another task takes the body while the first awaits (S.withCtx swaps the context)
  await c.run('craft', { name: 'crafting_table', count: 1, opts: {} }, async () => { w.give('oak_planks', -4); w.give('crafting_table', 1); return true })
  release(); await a
  assert.strictEqual(t.recs().filter(x => x.ev === 'decision').length, 2, 'both chains traced')
  cur = 'autopilot'
  assert.strictEqual(c.status().depth, 0)
  await c.run('gather', { what: /^iron_ore$/, count: 1, opts: {} }, async () => { w.give('raw_iron', 1); return 1 })
  assert.strictEqual(t.recs().filter(x => x.ev === 'decision').length, 3, 'a later run is still traced')
})
