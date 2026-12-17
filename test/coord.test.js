// brain/coord (issue #739, CIV-24): two interchangeable bots share one settlement plan file and work it through the real brick, charcoal and
// restock loops against one fixture world. Serial and deterministic: interleavings are forced with gates. Every assertion on output reads the
// fixture's chests and bags, never the plan's own records alone.
// Provisional fixture assumptions: a chest slot holds 64; fetch and store move items between a chest and the bag; 4 stone craft into 4 stone
// bricks; one log smelts into one charcoal and one charcoal smelts 8 logs; the bag never fills; walking always arrives.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { openPlan } = require('../brain/coord/plan')
const { runCoord } = require('../brain/coord/engine')
const { makeJobs } = require('../brain/coord/jobs')
const { openBook } = require('../brain/warehouse/book')

const IN = [0, 64, 0], OUT = [4, 64, 0], WH = [8, 64, 0], KIT = [10, 64, 0], LOGS = [12, 64, 0], CHAR = [14, 64, 0], FURN = [13, 64, 1], FAR = [500, 64, 0]
const k = (p) => p.join(',')

function chest(contents = {}, slots = 27) {
  const stacks = []
  for (const [name, n] of Object.entries(contents)) for (let left = n; left > 0; left -= 64) stacks.push({ name, count: Math.min(64, left) })
  return { slots, stacks }
}
function world(spec) {
  const w = { chests: {} }
  for (const [p, c] of spec) w.chests[k(p)] = chest(c)
  w.count = (p, name) => w.chests[k(p)].stacks.filter(s => s.name === name).reduce((a, s) => a + s.count, 0)
  w.put = (p, name, n) => {
    const box = w.chests[k(p)]; let left = n
    for (const s of box.stacks) if (s.name === name && s.count < 64 && left > 0) { const m = Math.min(64 - s.count, left); s.count += m; left -= m }
    while (left > 0 && box.stacks.length < box.slots) { const m = Math.min(64, left); box.stacks.push({ name, count: m }); left -= m }
    return n - left
  }
  w.take = (p, name, n) => {
    const box = w.chests[k(p)]; let got = 0
    for (const s of box.stacks) if (s.name === name && got < n) { const m = Math.min(s.count, n - got); s.count -= m; got += m }
    box.stacks = box.stacks.filter(s => s.count > 0); return got
  }
  return w
}
function botIn(w, name, { bag = {}, hooks = {}, zone = () => true, danger = () => null } = {}) {
  const b = { name, bag: { ...bag }, calls: [], abortAt: null }
  const add = (n, c) => { b.bag[n] = (b.bag[n] || 0) + c; if (b.bag[n] <= 0) delete b.bag[n] }
  b.io = {
    checkpoint() { if (b.abortAt && b.abortAt(b)) { b.abortAt = null; const e = new Error('aborted: preempted'); e.name = 'AbortError'; e.reason = 'preempted'; throw e } },
    count: (n) => b.bag[n] || 0,
    freeSlots: () => 30,
    inZone: (p) => zone(p),
    danger: () => danger(),
    goto: async (pos) => { b.calls.push(['goto', k(pos)]); return !!w.chests[k(pos)] || k(pos) === k(FURN) },
    readChest: async (pos) => {
      const box = w.chests[k(pos)]
      const read = { stacks: box.stacks.map(s => ({ ...s })), free: box.slots - box.stacks.length }
      if (hooks.afterRead) await hooks.afterRead(pos, b)
      return read
    },
    fetch: async (pos, item, n) => { b.calls.push(['fetch', k(pos), item, n]); const got = w.take(pos, item, n); add(item, got); return got },
    store: async (pos, item, n) => { b.calls.push(['store', k(pos), item, n]); const m = w.put(pos, item, Math.min(n, b.bag[item] || 0)); add(item, -m); return m },
    craft: async (item, sets) => {
      b.calls.push(['craft', item, sets])
      if (hooks.beforeCraft) await hooks.beforeCraft(b)
      const s = Math.min(sets, Math.floor((b.bag.stone || 0) / 4)); add('stone', -4 * s); add('stone_bricks', 4 * s); return true
    },
    atFurnace: async () => true,
    smelt: async (item, n) => {
      b.calls.push(['smelt', item, n])
      n = Math.min(n, b.bag[item] || 0)
      add(item, -n); add('charcoal', n - Math.ceil(n / 8)); return n
    }
  }
  return b
}
const gate = () => { let open; const p = new Promise(r => { open = r }); return { p, open } }
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'coord-'))

function settlement({ chests, now = () => 1000000 } = {}) {
  const dir = tmpDir()
  const w = world(chests || [[IN, { stone: 64 }], [OUT, {}], [WH, { bread: 40 }], [KIT, {}]])
  const handles = []
  const join = (name, opts = {}) => {
    const b = botIn(w, name, opts)
    b.plan = openPlan(path.join(dir, 'plan.json'), { now })
    b.book = openBook(path.join(dir, 'book.json'), { now })
    b.state = {}
    b.jobs = makeJobs({ ioFor: () => b.io, state: b.state, book: b.book, by: name, busy: opts.busy || (() => false) })
    b.run = (o = {}) => runCoord(b.io, b.plan, { by: name, jobs: o.jobs || b.jobs, now, ...o })
    handles.push(b)
    return b
  }
  return { w, dir, join, handles }
}
const bricks = (level, priority = 0, extra = {}) => ({ job: 'bricks', item: 'stone_bricks', chest: OUT, level, priority, params: { input: IN, ...extra } })
const bread = (level, priority = 0) => ({ job: 'restock', item: 'bread', chest: KIT, level, priority, params: { warehouse: [WH], keep: 8 } })
const fetched = (b, pos) => b.calls.filter(c => c[0] === 'fetch' && (!pos || c[1] === k(pos))).length

test('acceptance: two bots share one plan; each takes different work, nothing is done twice and the joint output is read from the chests', async () => {
  const s = settlement()
  const A = s.join('A'), B = s.join('B')
  A.plan.setTarget(bricks(32, 2), 'Walter')
  A.plan.setTarget(bread(16, 1), 'Walter')
  assert.deepStrictEqual(B.plan.open().map(t => t.id), ['bricks:stone_bricks@4,64,0', 'restock:bread@10,64,0'], 'B reads the plan A wrote')

  const crafting = gate(), go = gate()
  let first = true
  A.io.craft = ((craft) => async (...a) => { if (first) { first = false; crafting.open(); await go.p } return craft(...a) })(A.io.craft)
  const ra = A.run()
  await crafting.p
  const rb = await B.run()
  assert.deepStrictEqual(rb.results.map(r => [r.job, r.status, r.gain]), [['restock', 'stocked', 16]], 'B works the restock while A holds the bricks')
  assert.match(rb.skipped['bricks:stone_bricks@4,64,0'], /A is working it/)
  assert.strictEqual(fetched(B, IN), 0, 'B never touches the brick input')
  go.open()
  const r = await ra
  assert.strictEqual(r.status, 'saturated')
  assert.deepStrictEqual(r.results.map(x => [x.job, x.status, x.before, x.after]), [['bricks', 'target', 0, 32]])

  assert.strictEqual(s.w.count(OUT, 'stone_bricks'), 32, 'exactly the level, not twice')
  assert.strictEqual(s.w.count(KIT, 'bread'), 16)
  assert.strictEqual(s.w.count(IN, 'stone'), 32, 'stone taken for the gap only')
  assert.strictEqual(s.w.count(WH, 'bread'), 24, 'the warehouse reserve stays')
  for (const b of [A, B]) assert.deepStrictEqual(b.bag, {}, `${b.name} keeps nothing`)
  const out = A.plan.output()
  assert.strictEqual(out.total, s.w.count(OUT, 'stone_bricks') + s.w.count(KIT, 'bread'), 'the credited output equals what the chests gained')
  assert.deepStrictEqual(out.byBot, { A: 32, B: 16 })
  assert.deepStrictEqual(A.plan.claims(), [], 'no claim is left open')
})

test('handoff: a bot interrupted mid-batch releases its claim, the other finishes the gap, and the first hands back its inputs later', async () => {
  const s = settlement()
  const A = s.join('A'), B = s.join('B')
  A.plan.setTarget(bricks(32), 'Walter')
  A.abortAt = (b) => (b.bag.stone || 0) >= 16
  await assert.rejects(A.run(), { name: 'AbortError' })
  assert.strictEqual(A.bag.stone, 16, 'A was stopped carrying stone for the job')
  assert.deepStrictEqual(A.plan.claims(), [], 'the interrupted claim is released at once')
  assert.match(A.plan.snapshot().claims[0].why, /interrupted/)

  const rb = await B.run()
  assert.deepStrictEqual(rb.results.map(x => [x.status, x.before, x.after]), [['target', 0, 32]])
  assert.strictEqual(s.w.count(OUT, 'stone_bricks'), 32)

  const ra = await A.run()
  assert.strictEqual(ra.results[0].status, 'target', 'A settles its leftovers on the saturated target')
  assert.strictEqual(A.bag.stone || 0, 0)
  assert.strictEqual(s.w.count(IN, 'stone'), 32, 'A\'s stone went back to the input chest')
  assert.strictEqual(s.w.count(OUT, 'stone_bricks'), 32, 'no extra bricks')
  assert.strictEqual(A.plan.output().total, 32)
})

test('handoff: a crashed bot\'s claim blocks the target only until its lease runs out', async () => {
  let t = 1000000
  const s = settlement({ now: () => t })
  const A = s.join('A'), B = s.join('B')
  A.plan.setTarget(bricks(16), 'Walter')
  const seq = A.plan.seq()
  assert.ok(A.plan.claim({ by: 'A', target: 'bricks:stone_bricks@4,64,0', readSeq: seq, before: 0 }).ok)
  const r1 = await B.run()
  assert.strictEqual(r1.status, 'blocked')
  assert.strictEqual(s.w.count(OUT, 'stone_bricks'), 0)
  t += 10 * 60 * 1000 + 1
  const r2 = await B.run()
  assert.deepStrictEqual(r2.results.map(x => [x.status, x.after]), [['target', 16]])
  assert.strictEqual(B.plan.snapshot().claims.find(c => c.by === 'A').state, 'expired')
})

test('priorities: at saturation the bot switches to the next target, and goes back when the owner takes stock out', async () => {
  const s = settlement()
  const A = s.join('A')
  A.plan.setTarget(bricks(16, 5), 'Walter')
  A.plan.setTarget(bread(8, 1), 'Walter')
  const r1 = await A.run()
  assert.deepStrictEqual(r1.results.map(x => [x.job, x.after]), [['bricks', 16], ['restock', 8]], 'the higher priority first, then the next one')
  assert.strictEqual(r1.status, 'saturated')
  const r2 = await A.run()
  assert.deepStrictEqual(r2.results, [], 'nothing to do while both are at level')
  assert.strictEqual(fetched(A), 2, 'no work beyond the two batches')

  s.w.take(OUT, 'stone_bricks', 8)
  const r3 = await A.run()
  assert.deepStrictEqual(r3.results.map(x => [x.job, x.before, x.after]), [['bricks', 8, 16]], 'only the new gap is made')
  assert.strictEqual(s.w.count(IN, 'stone'), 40)
})

test('bounded: one run does at most maxBatches batches of at most `cycles` cycles each', async () => {
  const s = settlement({ chests: [[IN, { stone: 256 }], [OUT, {}]] })
  const A = s.join('A')
  A.plan.setTarget(bricks(128, 0, { batch: 8 }), 'Walter')
  const r = await A.run({ maxBatches: 2, cycles: 1 })
  assert.strictEqual(r.status, 'budget')
  assert.deepStrictEqual(r.results.map(x => [x.status, x.gain]), [['max-cycles', 8], ['max-cycles', 8]])
  assert.strictEqual(s.w.count(OUT, 'stone_bricks'), 16)
  assert.strictEqual(s.w.count(IN, 'stone'), 240, 'input taken batch by batch, never ahead')
})

test('owner cancellation: the working bot stops at its next step, hands back its inputs, and nobody works the target again', async () => {
  const s = settlement()
  const A = s.join('A'), B = s.join('B')
  A.plan.setTarget(bricks(32), 'Walter')
  A.plan.setTarget(bread(8, -1), 'Walter')
  const crafting = gate(), go = gate()
  let first = true
  A.io.craft = ((craft) => async (...a) => { if (first) { first = false; crafting.open(); await go.p } return craft(...a) })(A.io.craft)
  const ra = A.run()
  await crafting.p
  const c = B.plan.cancel('bricks:stone_bricks@4,64,0', 'Walter')
  assert.deepStrictEqual(c.stopped, ['A'])
  go.open()
  const r = await ra
  assert.strictEqual(r.results[0].status, 'revoked')
  assert.strictEqual(r.results[0].after, 16, 'the bricks A had already crafted went into the chest, not left in its bag')
  assert.deepStrictEqual(A.bag, {}, 'nothing kept')
  assert.strictEqual(s.w.count(IN, 'stone'), 48)
  assert.deepStrictEqual(r.results.slice(1).map(x => x.job), ['restock'], 'A moves on to the remaining target')

  const rb = await B.run()
  assert.deepStrictEqual(rb.results, [])
  assert.strictEqual(fetched(B, IN), 0)
  assert.strictEqual(s.w.count(OUT, 'stone_bricks'), 16)
  const ra2 = await A.run()
  assert.deepStrictEqual(ra2.results, [], 'a cancelled target stays cancelled')
  A.plan.setTarget(bricks(32), 'Walter')
  const ra3 = await A.run()
  assert.deepStrictEqual(ra3.results.map(x => [x.before, x.after]), [[16, 32]], 'the owner re-adding it opens it again')
})

test('owner cancellation after an interruption: carried restock items go back to the warehouse chest they came from, never to the cancelled consumer', async () => {
  const s = settlement()
  const A = s.join('A')
  A.plan.setTarget(bread(16), 'Walter')
  A.abortAt = (b) => (b.bag.bread || 0) > 0
  await assert.rejects(A.run(), { name: 'AbortError' })
  assert.strictEqual(A.bag.bread, 16)
  A.plan.cancel('restock:bread@10,64,0', 'Walter')
  const r = await A.run()
  assert.strictEqual(r.status, 'idle')
  assert.deepStrictEqual(A.bag, {})
  assert.strictEqual(s.w.count(WH, 'bread'), 40, 'all bread back in the warehouse')
  assert.strictEqual(s.w.count(KIT, 'bread'), 0, 'nothing delivered to a cancelled target')
  assert.deepStrictEqual(A.book.active(), [], 'the warehouse book is settled')
})

test('a claim the bot no longer holds is never worked: an expired lease stops the batch at the next step', async () => {
  let t = 1000000
  const s = settlement({ now: () => t })
  const A = s.join('A')
  A.plan.setTarget(bricks(16), 'Walter')
  A.io.craft = ((craft) => async (...a) => { t += 11 * 60 * 1000; return craft(...a) })(A.io.craft)
  const r = await A.run({ maxBatches: 1 })
  assert.strictEqual(r.results[0].status, 'revoked')
  assert.strictEqual(r.results[0].after, 16, 'what was already made is stored, never left in the bag')
  assert.deepStrictEqual(A.bag, {})
})

test('zones: a target with any position outside the work zone is never claimed or walked to', async () => {
  const s = settlement({ chests: [[IN, { stone: 64 }], [OUT, {}], [FAR, { stone: 64 }], [WH, { bread: 40 }], [KIT, {}]] })
  const A = s.join('A', { zone: (p) => k(p) !== k(FAR) })
  A.plan.setTarget({ ...bricks(16, 9), params: { input: FAR } }, 'Walter')
  A.plan.setTarget(bread(8), 'Walter')
  const r = await A.run()
  assert.match(r.skipped['bricks:stone_bricks@4,64,0'], /outside the work zone at 500 64 0/)
  assert.deepStrictEqual(r.results.map(x => x.job), ['restock'])
  assert.ok(!A.calls.some(c => c[1] === k(FAR)), 'never walked to the outside chest')
  assert.ok(!A.calls.some(c => c[1] === k(OUT)), 'never even read the target chest')
  assert.deepStrictEqual(A.plan.snapshot().claims.map(c => c.target), ['restock:bread@10,64,0'])
})

test('safety: danger stops before any claim and releases what the bot held', async () => {
  const s = settlement()
  let danger = 'a zombie is near'
  const A = s.join('A', { danger: () => danger })
  A.plan.setTarget(bricks(16), 'Walter')
  const r = await A.run()
  assert.deepStrictEqual([r.status, r.why, r.batches], ['danger', 'a zombie is near', 0])
  assert.deepStrictEqual(A.calls, [])
  danger = null
  assert.strictEqual((await A.run()).results[0].after, 16)
})

test('observed output, not claims: a job that reports progress without changing the chest gets no credit and is paused for both bots', async () => {
  const s = settlement()
  const A = s.join('A'), B = s.join('B')
  A.plan.setTarget(bricks(16), 'Walter')
  const liar = { bricks: { run: async () => ({ status: 'max-cycles', why: 'I made lots' }), blocked: () => false, pending: () => false } }
  const r = await A.run({ jobs: liar })
  assert.deepStrictEqual(r.results.map(x => [x.status, x.gain, x.cooled]), [['max-cycles', 0, true]])
  assert.strictEqual(A.plan.output().total, 0)
  const rb = await B.run()
  assert.match(rb.skipped['bricks:stone_bricks@4,64,0'], /paused: no observed gain/)
  assert.strictEqual(fetched(B), 0)
})

test('a blocked job (no input) pauses the target for both bots instead of retrying it every pass', async () => {
  const s = settlement({ chests: [[IN, {}], [OUT, {}], [WH, { bread: 40 }], [KIT, {}]] })
  const A = s.join('A'), B = s.join('B')
  A.plan.setTarget(bricks(16, 5), 'Walter')
  A.plan.setTarget(bread(8), 'Walter')
  const r = await A.run()
  assert.deepStrictEqual(r.results.map(x => [x.job, x.status, x.cooled]), [['bricks', 'no-input', true], ['restock', 'stocked', false]])
  const rb = await B.run()
  assert.match(rb.skipped['bricks:stone_bricks@4,64,0'], /paused: no-input/)
})

test('stale read: a bot that read the chest before the other finished re-reads instead of claiming', async () => {
  const s = settlement()
  const A = s.join('A')
  const held = gate(), go = gate()
  let first = true
  const B = s.join('B', { hooks: { afterRead: async (pos) => { if (first && k(pos) === k(OUT)) { first = false; held.open(); await go.p } } } })
  A.plan.setTarget(bricks(16), 'Walter')
  const rb = B.run()
  await held.p
  await A.run()
  go.open()
  const r = await rb
  assert.deepStrictEqual(r.results, [])
  assert.match(r.skipped['bricks:stone_bricks@4,64,0'], /saturated 16\/16/)
  assert.strictEqual(fetched(B), 0, 'B did no work on its stale read')
  assert.strictEqual(B.plan.snapshot().claims.filter(c => c.by === 'B').length, 0)
})

test('the charcoal loop joins the same plan: logs from the log chest, net charcoal credited from the chest', async () => {
  const s = settlement({ chests: [[LOGS, { oak_log: 64 }], [CHAR, {}]] })
  const A = s.join('A', { bag: { charcoal: 2 } })
  A.plan.setTarget({ job: 'charcoal', item: 'charcoal', chest: CHAR, level: 8, params: { logs: LOGS, furnace: FURN } }, 'Walter')
  const r = await A.run()
  assert.strictEqual(r.status, 'saturated')
  assert.ok(s.w.count(CHAR, 'charcoal') >= 8)
  assert.strictEqual(A.plan.output().total, s.w.count(CHAR, 'charcoal'))
  assert.ok((A.bag.charcoal || 0) >= 2, 'the restart fuel stays in the bag')
})

test('plan: unreadable plan stops the run before any work; a target needs a job, item, chest and level', async () => {
  const s = settlement()
  const A = s.join('A')
  assert.throws(() => A.plan.setTarget({ job: 'bricks', item: 'stone_bricks', chest: OUT, level: 0 }), /level/)
  assert.throws(() => A.plan.setTarget({ job: 'bricks', item: 'stone_bricks', level: 4 }), /chest/)
  fs.writeFileSync(A.plan.file, '{"nope":1}')
  await assert.rejects(A.run(), /unreadable/)
  assert.deepStrictEqual(A.calls, [])
})

test('a bot skips a job whose own direct order is running on it, and never claims targets for jobs it does not have', async () => {
  const s = settlement()
  const A = s.join('A', { busy: (job) => job === 'bricks' })
  A.plan.setTarget(bricks(16, 5), 'Walter')
  A.plan.setTarget({ job: 'mobfarm', item: 'string', chest: KIT, level: 4 }, 'Walter')
  const r = await A.run()
  assert.strictEqual(r.status, 'blocked')
  assert.match(r.skipped['bricks:stone_bricks@4,64,0'], /own bricks order is running/)
  assert.ok(!('mobfarm:string@10,64,0' in r.skipped))
  assert.deepStrictEqual(A.plan.snapshot().claims, [])
})

test('coordinated restock preserves other jobs and a raised warehouse reserve', async () => {
  const scene = settlement()
  const worker = scene.join('worker')
  for (const request of ['kit:bread', 'bread@1,2,3', 'coord:other']) {
    worker.book.reserve({ by: 'worker', request, item: 'bread', want: 2, reads: [{ chest: WH, count: 40, seq: worker.book.seq() }] })
  }
  worker.plan.setTarget(bread(40), 'Walter')
  const jobs = makeJobs({ ioFor: () => worker.io, state: worker.state, book: worker.book, by: 'worker', warehouseKeep: () => 24 })
  await worker.run({ jobs })
  assert.strictEqual(scene.w.count(KIT, 'bread'), 10)
  assert.strictEqual(worker.book.active('worker').length, 3)
})

test('coordinated bricks cannot burn the previous charcoal batch restart fuel', async () => {
  const scene = settlement({ chests: [[IN, { cobblestone: 8 }], [OUT, {}], [LOGS, { birch_log: 8 }], [CHAR, {}]] })
  const worker = scene.join('worker', { bag: { charcoal: 2 } })
  worker.plan.setTarget({ job: 'charcoal', item: 'charcoal', chest: CHAR, level: 7, priority: 2, params: { logs: LOGS, furnace: FURN } }, 'Walter')
  worker.plan.setTarget(bricks(8, 1, { furnace: FURN }), 'Walter')
  const report = await worker.run()
  assert.strictEqual(scene.w.count(CHAR, 'charcoal'), 7)
  assert.strictEqual(report.results[1].status, 'no-fuel')
  assert.strictEqual(worker.bag.charcoal, 2)
})

// ---------------- kits and trade orders as coordinated jobs ----------------
const LOADOUT = [{ item: 'bread', count: 16 }, { item: 'iron_pickaxe', count: 1 }, { item: 'torch', count: 32 }, { item: 'cobblestone', count: 64 }]
const kitT = { job: 'kits', item: 'kit', chest: KIT, level: 113, params: { loadout: LOADOUT, warehouse: [WH], keep: { bread: 8, torch: 16 } } }
const kitIn = (w) => Object.fromEntries(LOADOUT.map(l => [l.item, w.count(KIT, l.item)]))
const loseKit = (w) => { for (const l of LOADOUT) w.take(KIT, l.item, 64) }

test('kits join the plan: one batch packs the whole kit (measured line by line), the other bot replaces it after a loss, a cancelled kit hands its cargo back', async () => {
  const s = settlement({ chests: [[WH, { bread: 60, torch: 128, cobblestone: 256, iron_pickaxe: 3 }], [KIT, {}]] })
  const A = s.join('A'), B = s.join('B')
  const id = A.plan.setTarget(kitT, 'Walter').id
  assert.strictEqual(id, 'kits:kit@10,64,0')
  const r = await A.run()
  assert.deepStrictEqual(r.results.map(x => [x.job, x.status, x.before, x.after]), [['kits', 'ready', 0, 113]])
  assert.deepStrictEqual(kitIn(s.w), { bread: 16, iron_pickaxe: 1, torch: 32, cobblestone: 64 })
  assert.deepStrictEqual(A.calls.filter(c => c[0] === 'fetch').map(c => c[2]), ['bread', 'iron_pickaxe', 'torch', 'cobblestone'], 'one trip: each line fetched once')
  // a kit chest holding more than a line needs counts that line only up to its level: extra torches never make up for missing bread
  s.w.put(KIT, 'torch', 30); s.w.take(KIT, 'bread', 16)
  const rb = await B.run()
  assert.deepStrictEqual(rb.results.map(x => [x.job, x.status, x.before, x.after]), [['kits', 'ready', 97, 113]], 'B sees the gap of 16 bread despite 30 extra torches')
  assert.strictEqual(s.w.count(KIT, 'bread'), 16)
  assert.strictEqual(s.w.count(KIT, 'torch'), 62, 'the extra torches are left alone')
  s.w.take(KIT, 'torch', 30)

  // the loss: B replaces the whole kit; A, asked at once, finds it saturated
  loseKit(s.w)
  assert.deepStrictEqual((await B.run()).results.map(x => [x.status, x.after]), [['ready', 113]])
  assert.strictEqual((await A.run()).status, 'saturated')
  assert.deepStrictEqual([s.w.count(WH, 'bread'), s.w.count(WH, 'torch'), s.w.count(WH, 'cobblestone'), s.w.count(WH, 'iron_pickaxe')], [60 - 48, 128 - 64, 256 - 128, 3 - 2], 'two kits and one bread line left the warehouse')

  // lost again; A is stopped while it carries part of the kit, and Walter cancels the kit: A hands every line back to the warehouse
  loseKit(s.w)
  s.w.put(WH, 'bread', 16)
  A.abortAt = (b) => (b.bag.torch || 0) > 0
  await assert.rejects(A.run(), { name: 'AbortError' })
  assert.deepStrictEqual(A.bag, { bread: 16, iron_pickaxe: 1, torch: 32 })
  A.plan.cancel(id, 'Walter')
  const settled = await A.run()
  assert.strictEqual(settled.status, 'idle')
  assert.deepStrictEqual(A.bag, {}, 'nothing kept')
  assert.deepStrictEqual(kitIn(s.w), { bread: 0, iron_pickaxe: 0, torch: 0, cobblestone: 0 }, 'nothing delivered to the cancelled kit')
  assert.deepStrictEqual([s.w.count(WH, 'bread'), s.w.count(WH, 'torch'), s.w.count(WH, 'cobblestone'), s.w.count(WH, 'iron_pickaxe')], [28, 64, 128, 1])
  assert.deepStrictEqual(A.book.active(), [], 'its held reservation released, its carried ones returned')
})

// a villager market over the fixture world: what crosses a counter is counted on the villager's side
function marketFor(b, villagers, flows = { in: {}, out: {}, ledger: [] }) {
  const v = (id) => villagers.find(x => x.id === id)
  const add = (n, c) => { b.bag[n] = (b.bag[n] || 0) + c; if (b.bag[n] <= 0) delete b.bag[n] }
  const moved = (side, item, n) => { flows[side][item] = (flows[side][item] || 0) + n }
  return {
    flows,
    observe: async (item) => ({ offers: villagers.filter(x => x.sells && x.sells.item === item).map(x => ({ villager: x.id, index: 0, price: x.sells.price, left: x.sells.left })) }),
    observeSales: async (crop) => ({ offers: villagers.filter(x => x.buys && x.buys.crop === crop).map(x => ({ villager: x.id, index: 1, unit: x.buys.unit, gives: x.buys.gives, per: x.buys.unit / x.buys.gives, left: x.buys.left })) }),
    async buy(offer, { item, times, maxSpend }) {
      b.calls.push(['buy', item, times])
      const s = v(offer.villager).sells
      const n = Math.min(times, s.left, Math.floor(maxSpend / s.price), Math.floor((b.bag.emerald || 0) / s.price))
      add('emerald', -n * s.price); add(item, n); s.left -= n; moved('in', 'emerald', n * s.price); moved('out', item, n)
      return { traded: n, price: s.price }
    },
    async sell(offer, { crop, times, maxCrop }) {
      b.calls.push(['sell', crop, times])
      const x = v(offer.villager).buys
      const n = Math.min(times, x.left, Math.floor(maxCrop / x.unit), Math.floor((b.bag[crop] || 0) / x.unit))
      add(crop, -n * x.unit); add('emerald', n * x.gives); x.left -= n; moved('in', crop, n * x.unit); moved('out', 'emerald', n * x.gives)
      return { traded: n }
    },
    record: (deal) => flows.ledger.push(deal)
  }
}
const ORDER = [16, 64, 0]
const orderT = (level) => ({ job: 'supply', item: 'iron_pickaxe', chest: ORDER, level, params: { warehouse: [WH], keep: { carrot: 32, emerald: 2 }, maxEach: 8, budget: 16, sellCrop: 'carrot', sellMax: 24 } })

test('the trade order joins the plan: emeralds earned from surplus carrots, one pickaxe bought for the gap, and a cancelled order only hands back', async () => {
  const s = settlement({ chests: [[WH, { carrot: 400 }], [ORDER, {}]] })
  const villagers = [{ id: 'toolsmith', sells: { item: 'iron_pickaxe', price: 6, left: 3 } }, { id: 'farmer', buys: { crop: 'carrot', unit: 22, gives: 1, left: 16 } }]
  const A = s.join('A'), B = s.join('B')
  const mA = marketFor(A, villagers), mB = marketFor(B, villagers, mA.flows)
  const jobsOf = (b, m) => makeJobs({ ioFor: () => b.io, marketFor: () => m, state: b.state, book: b.book, by: b.name })
  const id = A.plan.setTarget(orderT(1), 'Walter').id
  const r = await A.run({ jobs: jobsOf(A, mA) })
  assert.deepStrictEqual(r.results.map(x => [x.job, x.status, x.before, x.after]), [['supply', 'stocked', 0, 1]])
  assert.strictEqual(s.w.count(ORDER, 'iron_pickaxe'), 1)
  assert.deepStrictEqual([mA.flows.in.carrot, mA.flows.out.emerald, mA.flows.in.emerald, mA.flows.out.iron_pickaxe], [176, 8, 6, 1], 'earned 8 (6 to pay, 2 to fill the emerald reserve), paid 6')
  assert.deepStrictEqual([s.w.count(WH, 'emerald'), s.w.count(WH, 'carrot')], [2, 400 - 176])
  assert.deepStrictEqual(A.bag, {})
  assert.strictEqual((await B.run({ jobs: jobsOf(B, mB) })).status, 'saturated', 'B buys nothing for a stocked order')
  assert.strictEqual(mA.flows.out.iron_pickaxe, 1)

  // Walter raises the order; A is stopped while it carries emeralds, before any trade; he cancels it: A trades nothing more and hands back
  A.plan.setTarget(orderT(2), 'Walter')
  const buy = mA.buy
  mA.buy = async () => { const e = new Error('aborted: preempted'); e.name = 'AbortError'; e.reason = 'preempted'; throw e }
  await assert.rejects(A.run({ jobs: jobsOf(A, mA) }), { name: 'AbortError' })
  mA.buy = buy
  assert.strictEqual(A.bag.emerald, 6, 'stopped carrying the emeralds for the second pickaxe')
  const trades = A.calls.filter(c => c[0] === 'buy' || c[0] === 'sell').length
  A.plan.cancel(id, 'Walter')
  assert.strictEqual((await A.run({ jobs: jobsOf(A, mA) })).status, 'idle')
  assert.strictEqual(A.calls.filter(c => c[0] === 'buy' || c[0] === 'sell').length, trades, 'settling never trades')
  assert.deepStrictEqual(A.bag, {})
  assert.strictEqual(s.w.count(WH, 'emerald'), 2 + 6, 'the carried emeralds are back in the warehouse')
  assert.strictEqual(s.w.count(ORDER, 'iron_pickaxe'), 1)
  assert.deepStrictEqual(A.book.active(), [])
  const ledger = A.state[id].ledger
  assert.strictEqual(ledger.filter(d => d.kind === 'buy').reduce((a, d) => a + d.paid, 0), mA.flows.in.emerald, 'the order ledger matches the villagers\' counters')
  assert.strictEqual(ledger.filter(d => d.kind === 'sell').reduce((a, d) => a + d.sold, 0), mA.flows.in.carrot)
})

test('module: kits and trade orders are copied into the plan from their own settings and the warehouse\'s', () => {
  const register = require('../brain/coord')
  const dir = tmpDir()
  const f = fakeApi(dir)
  const h = register(f.api)
  const cmd = f.cmds[0]
  const say = (t) => { assert.ok(cmd.match('Walter', t), t); cmd.run('Walter', t, t) }
  say('coord add kits priority 2')
  assert.match(f.said.at(-1), /Cannot add kits: set the kit chest/)
  fs.writeFileSync(path.join(dir, 'OzoGo444', 'kits.json'), JSON.stringify({ active: false, config: { kitChest: KIT, loadout: [...LOADOUT, { item: 'elytra', count: 1 }] } }))
  say('coord add kit')
  assert.match(f.said.at(-1), /name the warehouse chests first/)
  fs.writeFileSync(path.join(dir, 'OzoGo444', 'warehouse.json'), JSON.stringify({ active: false, config: { warehouse: [WH], keep: { bread: 8, emerald: 2, carrot: 32 }, requests: [] } }))
  fs.writeFileSync(path.join(dir, 'OzoGo444', 'supply.json'), JSON.stringify({ active: false, config: { orderChest: ORDER, item: 'iron_pickaxe', level: 2, maxEach: 8, budget: 20, sellCrop: 'carrot', sellMax: 24 } }))
  say('coord add kits priority 2'); say('coord add supply priority 1')
  assert.deepStrictEqual(h.plan.open().map(t => [t.id, t.level, t.priority]), [['kits:kit@10,64,0', 113, 2], ['supply:iron_pickaxe@16,64,0', 2, 1]])
  assert.deepStrictEqual(h.plan.open()[0].params.loadout, LOADOUT, 'irreplaceable cargo never enters a coordinated kit')
  assert.deepStrictEqual(h.plan.open()[1].params, { warehouse: [WH], keep: { bread: 8, emerald: 2, carrot: 32 }, maxEach: 8, budget: 20, sellCrop: 'carrot', sellMax: 24 })
  say('coord drop kits')
  assert.deepStrictEqual(h.plan.open().map(t => t.job), ['supply'])
})

function fakeApi(dir, name = 'OzoGo444') {
  const said = [], submitted = [], cancelled = [], cmds = [], routines = []
  const api = {
    bot: { username: name, inventory: { emptySlotCount: () => 30 } }, PRIORITY: { FURNACE: 30, FURNACE_IDLE: 9 },
    scheduler: { submit: (x) => { submitted.push(x); return x }, cancel: (key, why) => cancelled.push([key, why]), routine: (r) => routines.push(r) },
    say: (x) => said.push(x), log: () => {}, statePath: (f) => path.join(dir, name, f), now: () => 1000000,
    commands: { add: (c) => cmds.push(c) }, coordPlan: path.join(dir, 'plan.json'), warehouseBook: path.join(dir, 'book.json')
  }
  fs.mkdirSync(path.join(dir, name), { recursive: true })
  return { api, said, submitted, cancelled, cmds, routines }
}

test('module: opt-in per bot; targets come from the existing job settings; drop cancels for both bots; stop releases only my claims', () => {
  const register = require('../brain/coord')
  const dir = tmpDir()
  const f = fakeApi(dir), g = fakeApi(dir, 'Other')
  const h = register(f.api), h2 = register(g.api)
  h.start()
  assert.strictEqual(f.submitted.length, 0, 'nothing starts on its own')
  assert.strictEqual(f.routines[0].enabledFn(), false)
  const cmd = f.cmds[0]
  const say = (t) => { assert.ok(cmd.match('Walter', t), t); cmd.run('Walter', t, t) }
  say('coord start')
  assert.match(f.said.at(-1), /no open targets/)
  say('coord add bricks priority 3')
  assert.match(f.said.at(-1), /Cannot add bricks: set the bricks input/)
  fs.writeFileSync(path.join(dir, 'OzoGo444', 'bricks.json'), JSON.stringify({ open: false, config: { input: IN, output: OUT, target: 48 } }))
  fs.writeFileSync(path.join(dir, 'OzoGo444', 'warehouse.json'), JSON.stringify({ active: false, config: { warehouse: [WH], keep: { bread: 8 }, requests: [{ chest: KIT, item: 'bread', level: 16 }] } }))
  say('coord add bricks priority 3'); say('coord add restock')
  assert.deepStrictEqual(h2.plan.open().map(t => [t.id, t.level, t.priority, t.owner]), [['bricks:stone_bricks@4,64,0', 48, 3, 'Walter'], ['restock:bread@10,64,0', 16, 0, 'Walter']])
  assert.deepStrictEqual(h2.plan.open()[1].params, { warehouse: [WH], keep: 8 })
  say('coord start')
  assert.deepStrictEqual([f.submitted[0].name, f.submitted[0].priority, f.submitted[0].onUserStop], ['coord', 30, 'cancel'])
  assert.strictEqual(f.routines[0].idleOnly, true)
  assert.strictEqual(g.submitted.length, 0, 'the other bot opts in for itself')
  h.plan.claim({ by: 'OzoGo444', target: 'restock:bread@10,64,0', readSeq: h.plan.seq(), before: 0 })
  h2.plan.claim({ by: 'Other', target: 'bricks:stone_bricks@4,64,0', readSeq: h2.plan.seq(), before: 0 })
  say('coord stop')
  assert.deepStrictEqual(f.cancelled.at(-1), ['coord', 'cancelled'])
  assert.match(f.said.at(-1), /released 1 claim/)
  assert.deepStrictEqual(h.plan.claims().map(c => c.by), ['Other'])
  assert.strictEqual(h.state().active, false)
  say('coord drop bricks')
  assert.match(f.said.at(-1), /Cancelled 1 target/)
  assert.deepStrictEqual(h2.plan.open().map(t => t.job), ['restock'])
  assert.deepStrictEqual(h2.plan.claims(), [], 'the other bot\'s claim on the cancelled target is closed too')
  say('coord status')
  assert.match(f.said.at(-1), /Coordination off: 1 open targets/)
  assert.ok(!cmd.match('Walter', 'bricks order 4') && !cmd.match('Walter', 'warehouse start'))
})

test('module: a scheduler user stop turns coordination off and releases claims; a preemption keeps it on for later', async () => {
  const register = require('../brain/coord')
  const dir = tmpDir()
  const f = fakeApi(dir)
  const h = register(f.api)
  h.state().active = true
  const abortErr = (reason) => { const e = new Error('aborted: ' + reason); e.name = 'AbortError'; e.reason = reason; return e }
  let reason = 'preempted'
  f.api.bot._ap = { S: { withCtx: async () => { throw abortErr(reason) }, closeWindows: () => {}, stopMoving: () => {}, inZone: () => true } }
  const def = f.routines[0].make()
  await assert.rejects(def.run({ checkpoint() {} }), { name: 'AbortError' })
  assert.strictEqual(h.state().active, true, 'a preemption (eating, danger) keeps the bot in the plan')
  h.plan.setTarget(bricks(16), 'Walter')
  assert.ok(h.plan.claim({ by: 'OzoGo444', target: 'bricks:stone_bricks@4,64,0', readSeq: h.plan.seq(), before: 0 }).ok)
  reason = 'user-stop'
  await assert.rejects(def.run({ checkpoint() {} }), { name: 'AbortError' })
  assert.strictEqual(h.state().active, false, 'the owner\'s stop is respected until "coord start"')
  assert.deepStrictEqual(h.plan.claims(), [], 'and the other bot can take over at once')
})
