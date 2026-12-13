// brain/supply (issue #740, CIV-30): a utility equipment order kept in a warehouse chest by trading with villagers, paid from warehouse emeralds.
// Serial, offline, deterministic. Part 1 drives the pure loop (brain/supply/order.js over brain/warehouse/restock.js) in a fixture world with a
// real reservation book file, a fake clock (1 s per walk, chest action and trade window) and fixture villagers whose uses run out and restock.
// Part 2 drives the module by chat over the real autopilot body skills (S.fetch, S.store) and the real villager trader with a mock villager.
// Provisional fixture assumptions: a chest slot holds 64 of anything (tools too, in part 1); a fetch moves items from a chest into the bag and a
// store the other way; a villager trade takes the price from the bag and gives the item at once; a restock is the fixture resetting uses (and,
// for demand, raising the price); the bag never fills.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Vec3 } = require('vec3')
const { openBook } = require('../brain/warehouse/book')
const { runOrder, normalizeOrder, openRequest, unblock, plan, ownsTradeHold } = require('../brain/supply/order')

const W1 = [0, 64, 0], W2 = [1, 64, 0], ORDER = [6, 64, 0]
const k = (p) => p.join(',')
const tmpBook = () => { const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'supply-')), 'book.json'); return { book: openBook(file), file } }

function chest(contents = {}, slots = 27) {
  const stacks = []
  for (const [name, n] of Object.entries(contents)) for (let left = n; left > 0; left -= 64) stacks.push({ name, count: Math.min(64, left) })
  return { slots, stacks }
}
function world(chests) {
  const w = { chests: {} }
  for (const [p, c] of chests) w.chests[k(p)] = c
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
function botIn(w, { bag = {}, abortAt = null } = {}) {
  const b = { bag: { ...bag }, calls: [], clock: 1e6 }
  const add = (n, c) => { b.bag[n] = (b.bag[n] || 0) + c; if (b.bag[n] <= 0) delete b.bag[n] }
  b.now = () => b.clock
  b.add = add
  b.abortAt = abortAt
  b.io = {
    checkpoint() { if (b.abortAt && b.abortAt(b)) { b.abortAt = null; const e = new Error('aborted: user-stop'); e.name = 'AbortError'; throw e } },
    count: (n) => b.bag[n] || 0,
    freeSlots: () => 30,
    goto: async (pos) => { b.clock += 1000; b.calls.push(['goto', k(pos)]); return !!w.chests[k(pos)] },
    readChest: async (pos) => { b.clock += 1000; b.calls.push(['read', k(pos)]); const box = w.chests[k(pos)]; return { stacks: box.stacks.map(s => ({ ...s })), free: box.slots - box.stacks.length } },
    fetch: async (pos, name, n) => { b.clock += 1000; b.calls.push(['fetch', k(pos), name, n]); const got = w.take(pos, name, n); add(name, got); return got },
    store: async (pos, name, n) => { b.clock += 1000; b.calls.push(['store', k(pos), name, n]); const m = w.put(pos, name, Math.min(n, b.bag[name] || 0)); add(name, -m); return m }
  }
  return b
}
// fixture villagers: { id: { item, price, max, used } }; a trade takes the price from the bag and gives one item
function market(b, sellers, { duringTrade = null } = {}) {
  const m = { received: 0, calls: [], records: [] }
  m.observe = async (item) => {
    b.clock += 1000; m.calls.push(['observe', item])
    return { offers: Object.entries(sellers).filter(([, s]) => s.item === item).map(([id, s]) => ({ villager: id, index: 0, price: s.price, left: Math.max(0, s.max - s.used) })), notes: [] }
  }
  m.buy = async (offer, { times, maxEach, maxSpend }) => {
    b.clock += 1000; m.calls.push(['buy', offer.villager, times])
    const s = sellers[offer.villager], left = s.max - s.used
    if (left <= 0) return { traded: 0, why: 'sold out' }
    if (s.price > maxEach) return { traded: 0, why: 'over the limit' }
    const n = Math.min(times, left, Math.floor(maxSpend / s.price))
    for (let i = 0; i < n; i++) {
      if ((b.bag.emerald || 0) < s.price) throw new Error('Not enough item 1 to trade')
      b.add('emerald', -s.price); m.received += s.price; b.add(s.item, 1); s.used++
      if (duringTrade) await duringTrade(i, b)
    }
    return { traded: n, price: s.price }
  }
  m.record = (d) => m.records.push(d)
  return m
}
const fetched = (b, from = 0) => b.calls.slice(from).filter(c => c[0] === 'fetch').reduce((a, c) => a + c[3], 0)
const paidIn = (st) => st.ledger.reduce((a, d) => a + d.paid, 0)
const settled = (book) => book.holds().filter(h => h.item === 'emerald').reduce((a, h) => a + h.delivered, 0)

test('acceptance: an order is bought and verified; after demand empties the chest a second order waits for the villager to restock, then buys without double spending', async () => {
  const w = world([[W1, chest({ emerald: 64, bread: 10 })], [W2, chest({ cobblestone: 64 })], [ORDER, chest({ shears: 1 })]])
  const { book } = tmpBook()
  const source = { warehouse: [W1, W2], keep: { emerald: 8 } }
  const config = { orderChest: ORDER, item: 'iron_pickaxe', level: 2, maxEach: 12, budget: 32 }
  const b = botIn(w, { bag: { iron_pickaxe: 1, emerald: 3 } })
  const toolsmith = { item: 'iron_pickaxe', price: 8, max: 2, used: 0 }
  const m = market(b, { V1: toolsmith })
  const st = {}
  const run = () => runOrder(b.io, m, config, st, { book, by: 'A', source, now: b.now })

  openRequest(st, 'start', b.now)
  const t0 = b.clock
  const r1 = await run()
  assert.strictEqual(r1.status, 'stocked', r1.why)
  assert.strictEqual(w.count(ORDER, 'iron_pickaxe'), 2)
  assert.deepStrictEqual([r1.record.paid, r1.record.bought, r1.record.delivered, r1.record.orderPaid], [16, 2, 2, 16])
  assert.strictEqual(r1.record.readinessMs, b.clock - t0, 'readiness: request to the verified read of the order chest')
  assert.deepStrictEqual(b.calls.at(-1), ['read', k(ORDER)], 'the last act is the verification read')
  assert.strictEqual(w.count(W1, 'emerald'), 48, 'only the observed cost (2 x 8) left the warehouse')
  assert.deepStrictEqual(b.bag, { iron_pickaxe: 1, emerald: 3 }, 'the bot keeps its own pickaxe and emeralds')
  assert.strictEqual(st.prov, null)

  // demand: Walter takes both pickaxes for a mining trip; the toolsmith has used up its two trades
  w.take(ORDER, 'iron_pickaxe', 2)
  b.clock += 60000
  openRequest(st, 'start', b.now)
  const t1 = b.clock, mark = b.calls.length, buys0 = m.calls.filter(c => c[0] === 'buy').length
  for (let i = 0; i < 3; i++) {
    const r = await run()
    assert.strictEqual(r.status, 'sold-out', r.why)
    assert.match(r.why, /sold out until the villager restocks/)
  }
  assert.strictEqual(fetched(b, mark), 0, 'no emerald leaves the warehouse while every offer is sold out')
  assert.strictEqual(m.calls.filter(c => c[0] === 'buy').length, buys0, 'no trade while sold out')
  assert.deepStrictEqual([st.failures, st.blocked || null], [0, null], 'waiting for a restock is not a failure')

  // the villager restocks at its workstation; demand raised its price to 10
  toolsmith.used = 0; toolsmith.price = 10
  const r2 = await run()
  assert.strictEqual(r2.status, 'stocked', r2.why)
  assert.strictEqual(w.count(ORDER, 'iron_pickaxe'), 2)
  assert.deepStrictEqual([r2.record.paid, r2.record.orderPaid, r2.record.attempt], [20, 20, 4])
  assert.strictEqual(r2.record.readinessMs, b.clock - t1, 'readiness counts the sold-out tries since the request')

  assert.strictEqual(paidIn(st), 36)
  assert.strictEqual(m.received, 36, 'the villager received exactly what the ledger booked')
  assert.strictEqual(64 - w.count(W1, 'emerald'), 36, 'the warehouse lost exactly what was paid')
  assert.strictEqual(settled(book), 36, 'the book settled every paid emerald once')
  assert.ok(book.holds().every(h => h.state === 'closed' && h.why === 'delivered'))
  assert.deepStrictEqual(st.ledger.map(d => [d.order, d.villager, d.paid, d.got]), [[1, 'V1', 16, 2], [2, 'V1', 20, 2]])
  assert.deepStrictEqual(m.records.map(d => [d.kind, d.times, d.emeralds]), [['buy', 2, 16], ['buy', 2, 20]], 'every deal also goes into the villager ledger')
  assert.deepStrictEqual(b.bag, { iron_pickaxe: 1, emerald: 3 })
  assert.deepStrictEqual({ shears: w.count(ORDER, 'shears'), bread: w.count(W1, 'bread') }, { shears: 1, bread: 10 })

  const mark2 = b.calls.length, buys = m.calls.length
  openRequest(st, 'start', b.now)
  const r3 = await run()
  assert.strictEqual(r3.status, 'stocked')
  assert.deepStrictEqual([fetched(b, mark2), m.calls.length], [0, buys], 'a full order reads the chest and buys nothing')
})

for (const lost of [0, 1]) test(`interrupted after the trade${lost ? ', one bought item lost while paused' : ''}: the goods are delivered first, the bot keeps its own, and nothing is paid twice`, async () => {
  const w = world([[W1, chest({ emerald: 40 })], [ORDER, chest()]])
  const { book } = tmpBook()
  let traded = false
  const b = botIn(w, { bag: { shears: 1 }, abortAt: () => traded })
  const m = market(b, { V1: { item: 'shears', price: 3, max: 12, used: 0 } }, { duringTrade: async () => { traded = true } })
  const st = {}
  const run = () => runOrder(b.io, m, { orderChest: ORDER, item: 'shears', level: 2, maxEach: 4, budget: 10 }, st, { book, by: 'A', source: { warehouse: [W1] }, now: b.now })
  openRequest(st, 'start', b.now)
  await assert.rejects(run(), /aborted/)
  assert.deepStrictEqual([st.goods, st.pending, b.bag.shears], [{ item: 'shears', n: 2 }, null, 3], 'the trade was booked before the stop')
  b.add('shears', -lost)
  const mark = b.calls.length, buys = m.calls.length
  const r = await run()
  assert.strictEqual(r.status, 'stocked', r.why)
  assert.strictEqual(r.record.goodsLost, lost, 'a bought item missing from the bag is booked as lost')
  assert.strictEqual(m.calls.length, buys + (lost ? 2 : 0), lost ? 'one look and one trade for the lost item' : 'no second look and no second trade')
  assert.strictEqual(fetched(b, mark), lost ? 3 : 0)
  assert.deepStrictEqual([w.count(ORDER, 'shears'), m.received, paidIn(st), 40 - w.count(W1, 'emerald')], [2, 6 + 3 * lost, 6 + 3 * lost, 6 + 3 * lost])
  assert.deepStrictEqual(b.bag, { shears: 1 }, 'the bot\'s own shears never go into the order chest')
})

test('a crash inside the trade window: the saved pending trade is booked once at the next start and its carried emeralds are spent before new ones', async () => {
  const w = world([[W1, chest({ emerald: 40 })], [ORDER, chest()]])
  const { book, file } = tmpBook()
  const st = {}
  let crash = null
  const b = botIn(w)
  const m = market(b, { V1: { item: 'shield', price: 5, max: 12, used: 0 } }, {
    duringTrade: async (i) => {
      if (i !== 0 || crash) return
      crash = { st: JSON.parse(JSON.stringify(st)), book: fs.readFileSync(file, 'utf8') }
      const e = new Error('process died'); e.name = 'AbortError'; throw e
    }
  })
  const run = (s) => runOrder(b.io, m, { orderChest: ORDER, item: 'shield', level: 2, maxEach: 6, budget: 20 }, s, { book, by: 'A', source: { warehouse: [W1] }, now: b.now })
  openRequest(st, 'start', b.now)
  await assert.rejects(run(st), /process died/)
  fs.writeFileSync(file, crash.book)
  const after = crash.st
  assert.ok(after.pending && after.pending.emerald0 === 10, 'the pending record was on disk before the window traded')
  assert.deepStrictEqual([b.bag.emerald, b.bag.shield, w.count(W1, 'emerald')], [5, 1, 30])
  const mark = b.calls.length
  const r = await run(after)
  assert.strictEqual(r.status, 'stocked', r.why)
  assert.strictEqual(fetched(b, mark), 0, 'the 5 carried emeralds paid for the second shield: none were taken again')
  assert.deepStrictEqual(after.ledger.map(d => [d.paid, d.got]), [[5, 1], [5, 1]], 'the crashed trade is booked exactly once')
  assert.deepStrictEqual([w.count(ORDER, 'shield'), m.received, 40 - w.count(W1, 'emerald'), settled(book)], [2, 10, 10, 10])
  assert.deepStrictEqual(b.bag, {})
})

test('reserves: the warehouse reserve, another consumer\'s hold and the bot\'s own emeralds are never spent', async () => {
  const w = world([[W1, chest({ emerald: 36 })], [ORDER, chest()]])
  const { book } = tmpBook()
  const other = book.reserve({ by: 'B', request: 'emerald@9,64,0', item: 'emerald', want: 20, reads: [{ chest: W1, count: 36, seq: book.seq() }], keep: 8 })
  assert.strictEqual(other.holds[0].count, 20)
  const b = botIn(w, { bag: { emerald: 10 } })
  const m = market(b, { V1: { item: 'iron_axe', price: 8, max: 3, used: 0 } })
  const st = {}
  openRequest(st, 'start', b.now)
  const r = await runOrder(b.io, m, { orderChest: ORDER, item: 'iron_axe', level: 2, maxEach: 8, budget: 64 }, st, { book, by: 'A', source: { warehouse: [W1], keep: { emerald: 8 } }, now: b.now })
  assert.strictEqual(r.status, 'short')
  assert.strictEqual(w.count(ORDER, 'iron_axe'), 1, '36 - 20 held by B - 8 kept = 8 emeralds: one axe')
  assert.deepStrictEqual([b.bag.emerald, w.count(W1, 'emerald'), m.received], [10, 28, 8], 'the bot\'s own 10 emeralds were not spent on the second axe')
  assert.deepStrictEqual(book.active('B').map(h => [h.state, h.count]), [['held', 20]])
})

test('stops: over the price limit blocks after two tries without taking emeralds; a spent budget waits for Walter, not counted as a failure', async () => {
  const w = world([[W1, chest({ emerald: 64 })], [ORDER, chest()]])
  const { book } = tmpBook()
  const b = botIn(w)
  const sellers = { V1: { item: 'bow', price: 9, max: 12, used: 0 } }
  const m = market(b, sellers)
  const config = { orderChest: ORDER, item: 'bow', level: 3, maxEach: 6, budget: 12 }
  const st = {}
  const run = () => runOrder(b.io, m, config, st, { book, by: 'A', source: { warehouse: [W1] }, now: b.now })
  openRequest(st, 'start', b.now)
  const r1 = await run()
  assert.strictEqual(r1.status, 'over-price')
  assert.match(r1.why, /costs 9 emeralds, over my limit of 6/)
  const r2 = await run()
  assert.strictEqual(r2.status, 'blocked')
  const n = b.calls.length
  assert.strictEqual((await run()).status, 'blocked')
  assert.strictEqual(b.calls.length, n, 'a blocked order walks nowhere')
  assert.strictEqual(fetched(b), 0)
  assert.strictEqual(w.count(W1, 'emerald'), 64)

  sellers.V1.price = 5
  unblock(st)
  const r3 = await run()
  assert.strictEqual(r3.status, 'short', 'the budget of 12 buys two bows at 5')
  assert.strictEqual(w.count(ORDER, 'bow'), 2)
  const r4 = await run()
  assert.strictEqual(r4.status, 'over-budget')
  assert.deepStrictEqual([st.failures, st.blocked || null], [0, null])
  config.budget = 15
  const r5 = await run()
  assert.strictEqual(r5.status, 'stocked', r5.why)
  assert.deepStrictEqual([r5.record.orderPaid, m.received, 64 - w.count(W1, 'emerald')], [15, 15, 15])
})

test('a restart releases only the trade order\'s own reservations; the warehouse and kit jobs keep theirs, and the warehouse job keeps the trade order\'s', async () => {
  const setup = () => {
    const w = world([[W1, chest({ emerald: 64, bread: 64 })], [ORDER, chest()], [[9, 64, 0], chest()]])
    const { book } = tmpBook()
    const read = () => [{ chest: W1, count: 64, seq: book.seq() }]
    book.reserve({ by: 'A', request: 'trade:iron_pickaxe', item: 'emerald', want: 5, reads: read() })
    book.reserve({ by: 'A', request: 'kit:bread', item: 'bread', want: 5, reads: read() })
    book.reserve({ by: 'A', request: 'bread@9,64,0', item: 'bread', want: 7, reads: read() })
    return { w, book }
  }
  {
    const { w, book } = setup(), b = botIn(w), st = {}
    openRequest(st, 'start', b.now)
    await runOrder(b.io, market(b, {}), { orderChest: ORDER, item: 'iron_pickaxe', level: 1, maxEach: 9, budget: 9 }, st, { book, by: 'A', source: { warehouse: [W1] }, now: b.now })
    assert.deepStrictEqual(book.holds().filter(h => h.why === 'restart').map(h => h.request), ['trade:iron_pickaxe'])
    assert.deepStrictEqual(book.active('A').map(h => h.request).sort(), ['bread@9,64,0', 'kit:bread'])
  }
  {
    const { runRestock } = require('../brain/warehouse/restock')
    const { w, book } = setup(), b = botIn(w)
    const ours = (h) => !/^(kit|trade):/.test(String(h.request || ''))
    await runRestock(b.io, { warehouse: [W1], requests: [{ chest: [9, 64, 0], item: 'bread', level: 1 }] }, {}, { book, by: 'A', ownsHold: ours })
    assert.deepStrictEqual(book.active('A').map(h => h.request).sort(), ['kit:bread', 'trade:iron_pickaxe'])
    assert.ok(ownsTradeHold({ request: 'trade:x' }) && !ownsTradeHold({ request: 'kit:x' }))
  }
  const src = fs.readFileSync(path.join(__dirname, '..', 'brain', 'warehouse', 'index.js'), 'utf8')
  assert.ok(src.includes("const ours = (h) => !/^(kit|trade):/.test(String(h.request || ''))"), 'the warehouse job uses the same ownership rule as this test')
})

test('order rules: only utility equipment, a price limit and a budget; not configured stops before walking; the plan stays inside the limits', async () => {
  assert.strictEqual(normalizeOrder({ item: 'iron_pickaxe' }).item, 'iron_pickaxe')
  for (const item of ['enchanted_book', 'netherite_pickaxe', 'emerald', 'elytra', 'bread']) assert.ok(normalizeOrder({ item }).refused, item)
  assert.deepStrictEqual(plan([{ villager: 'a', price: 9, left: 5 }, { villager: 'b', price: 4, left: 1 }, { villager: 'c', price: 6, left: 0 }, { villager: 'd', price: 20, left: 9 }], { demand: 3, maxEach: 10, budgetLeft: 15 }),
    { lines: [{ villager: 'b', price: 4, left: 1, times: 1 }, { villager: 'a', price: 9, left: 5, times: 1 }], cost: 13, count: 2 })
  const w = world([[W1, chest({ emerald: 64 })], [ORDER, chest()]])
  const b = botIn(w), { book } = tmpBook(), m = market(b, {})
  const full = { orderChest: ORDER, item: 'iron_pickaxe', level: 1, maxEach: 9, budget: 9 }
  for (const [config, source, re] of [
    [{ ...full, orderChest: null }, { warehouse: [W1] }, /order chest/],
    [{ ...full, item: 'enchanted_book' }, { warehouse: [W1] }, /not utility equipment/],
    [{ ...full, maxEach: 0 }, { warehouse: [W1] }, /most I may pay/],
    [{ ...full, budget: 0 }, { warehouse: [W1] }, /budget/],
    [full, { warehouse: [ORDER] }, /no chests to take emeralds/]
  ]) {
    const st = {}
    const r = await runOrder(b.io, m, config, st, { book, by: 'A', source, now: b.now })
    assert.strictEqual(r.status, 'not-configured')
    assert.match(r.why, re)
    assert.strictEqual(st.failures, 0)
  }
  assert.deepStrictEqual([b.calls, m.calls], [[], []])
})

// ---- part 2: the module by chat, over the real body skills and the real villager trader ----
const { rig, fakeCtx } = require('./treefarm.helpers')
const makeSkills = require('../brain/autopilot/skills')
const los = require('../brain/los')
const { PRIORITY } = require('../brain/scheduler')

function bodySkills(bot, dir) {
  bot.clickWindow = async () => {}
  bot.closeWindow = () => {}
  const api = { statePath: (f) => path.join(dir, f), log() {}, say() {}, safehand: { ensureSafeForMove: async () => {} } }
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  S.wait = async () => {}
  S.resyncInventory = async () => {}
  const air = (c) => bot.blockAt(c).name === 'air'
  const standable = (c) => air(c) && air(c.offset(0, 1, 0)) && bot.blockAt(c.offset(0, -1, 0)).boundingBox === 'block'
  S.goto = async (goal) => {
    const t = goal.pos || goal
    const target = new Vec3(Math.floor(t.x), Math.floor(t.y), Math.floor(t.z))
    const block = bot.blockAt(target)
    const cells = []
    for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) for (let dy = -1; dy <= 1; dy++) {
      const c = target.offset(dx, dy, dz)
      if (!standable(c)) continue
      const feet = c.offset(0.5, 0, 0.5)
      if (los.eyeOf(bot, feet).distanceTo(target.offset(0.5, 0.5, 0.5)) > 4.2) continue
      cells.push({ feet, d: feet.distanceTo(target) })
    }
    cells.sort((a, b) => a.d - b.d)
    const spot = cells.find(c => bot.losFrom(los.eyeOf(bot, c.feet), block))
    if (!spot) return { ok: false, why: 'no standing cell in reach and in view' }
    bot.entity.position = spot.feet
    bot.actions.push(['walk', k([target.x, target.y, target.z])])
    return { ok: true }
  }
  return S
}
// a toolsmith whose trade uses persist across windows (restock resets them), opened only within reach and in view
function addToolsmith(bot, { id, at, trades }) {
  bot.entities[id] = { id, name: 'villager', position: new Vec3(...at), height: 1.95, metadata: [{ villagerType: 'plains', villagerProfession: 13, level: 3 }], trades }
  bot.windows = []
  bot.openVillager = async (e) => {
    const eye = bot.entity.position.offset(0, 1.62, 0), mid = e.position.offset(0, e.height / 2, 0)
    if (eye.distanceTo(mid) > 3.6) throw new Error('too far to open the trade window')
    if (!los.canSee(bot, e)) throw new Error('NO LINE OF SIGHT')
    const win = {
      trades: e.trades,
      close() { this.closed = true },
      async trade(index, count) {
        const t = e.trades[index]
        if (t.tradeDisabled) throw new Error('trade blocked')
        for (let i = 0; i < count; i++) {
          if (bot.count('emerald') < t.realPrice) throw new Error('Not enough item 1 to trade')
          bot.take('emerald', t.realPrice); bot.give(t.outputItem.name, t.outputItem.count); t.nbTradeUses++
          if (t.nbTradeUses >= t.maximumNbTradeUses) t.tradeDisabled = true
        }
        bot.actions.push(['trade', e.id, index, count])
      }
    }
    bot.windows.push(win)
    return win
  }
  return bot.entities[id]
}
const offer = (out, price, max) => ({ inputItem1: { name: 'emerald', count: price }, realPrice: price, outputItem: { name: out, count: 1, enchants: [] }, hasItem2: false, inputItem2: null, tradeDisabled: false, nbTradeUses: 0, maximumNbTradeUses: max })

function moduleHost(bot, dir) {
  const said = [], submitted = [], cmds = []
  let clock = 1e9
  const api = {
    bot, PRIORITY, ownerName: 'OGWO',
    scheduler: { submit: (t) => { submitted.push(t); return t }, cancel: () => {}, routine: () => {}, setEnabled: () => {} },
    say: (t) => said.push(t), log: () => {}, statePath: (f) => path.join(dir, f), now: () => clock,
    warehouseBook: path.join(dir, 'shared', 'warehouse-book.json'),
    commands: { add: (c) => cmds.push(c) },
    goals: { GoalNear: function () {} }, tryGoto: async () => false, stopNav() {}, safehand: { ensureSafeForMove: async () => {} },
    canSee: (t) => los.canSee(bot, t),
    gotoNear: async ({ pos }) => { bot.entity.position = new Vec3(pos.x - 1.5, pos.y, pos.z + 0.5); bot.actions.push(['gotoNear', pos.x, pos.y, pos.z]); return true }
  }
  const chat = (text, user = 'OGWO') => {
    const c = cmds.find(x => (typeof x.match === 'function' ? x.match(user, text) : x.match.test(text)))
    assert.ok(c, `no module answers "${text}"`)
    c.run(user, text, text)
    return said.at(-1)
  }
  const runQueued = async () => {
    const t = submitted.shift()
    assert.ok(t, 'a task was queued')
    clock += 90000
    await t.run(fakeCtx())
    assert.strictEqual(submitted.length, 0)
    return said.at(-1)
  }
  return { api, said, chat, runQueued, submitted }
}

test('module: Walter sets a pickaxe order by chat; the bot pays from the warehouse, trades in view, delivers; after demand and a restock a second order pays once more', async () => {
  const WH = [4, 64, 4], BOX = [8, 64, 4]
  const r = rig({ pos: [6.5, 64, 6.5], inv: { iron_pickaxe: 1, emerald: 2 }, storage: false, depositStub: false })
  const { bot } = r
  const prevRegistry = process.env.BOT_REGISTRY
  try {
    bot.addChest(...WH, 54, { emerald: 44, bread: 20 })
    bot.addChest(...BOX, 27, {})
    const smith = addToolsmith(bot, { id: 77, at: [12.5, 64, 4.5], trades: [offer('stone_pickaxe', 1, 12), offer('iron_pickaxe', 7, 2)] })
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-mod-'))
    process.env.BOT_REGISTRY = path.join(dir, 'no-registry.json')
    bot._ap = { S: bodySkills(bot, dir) }
    const host = moduleHost(bot, dir)
    const mods = { villagers: require('../brain/villagers')(host.api), warehouse: require('../brain/warehouse')(host.api), supply: require('../brain/supply')(host.api) }
    assert.strictEqual(bot.villagerTrader, mods.villagers.trader)
    host.chat(`warehouse chest ${WH.join(' ')}`)
    host.chat('warehouse keep emerald 10')
    assert.match(host.chat('trade order start'), /needs a chest first/)
    assert.match(host.chat(`trade order chest ${BOX.join(' ')}`, 'Stranger'), /Only OGWO can set or start a trade order/)
    host.chat(`trade order chest ${BOX.join(' ')}`)
    assert.match(host.chat('trade order enchanted_book 1'), /not utility equipment/)
    assert.match(host.chat('trade order iron_pickaxe 2'), /keep 2 iron_pickaxe/)
    assert.match(host.chat('trade order start'), /price limit and a budget/)
    host.chat('trade order price 8')
    host.chat('trade order budget 20')
    assert.match(host.chat('trade order start', 'Stranger'), /Only OGWO/)
    assert.strictEqual(host.submitted.length, 0)
    assert.match(host.chat('trade order start'), /Keeping 2 iron_pickaxe/)
    assert.match(await host.runQueued(), /^Trade order stocked in 1m 30s: 2 iron_pickaxe in the chest, 14 emeralds paid for 2\.$/)
    assert.deepStrictEqual(bot.chestItems(...BOX), { iron_pickaxe: 2 })
    assert.deepStrictEqual(bot.chestItems(...WH), { emerald: 30, bread: 20 })
    assert.deepStrictEqual([bot.count('iron_pickaxe'), bot.count('emerald')], [1, 2], 'the bot keeps its own pickaxe and emeralds')
    assert.deepStrictEqual(bot.actions.filter(a => a[0] === 'trade'), [['trade', 77, 1, 2]])
    assert.ok(bot.windows.every(w => w.closed), 'every trade window was closed')

    const take = async () => {
      const { mcData } = require('./mock-bot')
      const win = await bot.openContainer(bot.blockAt(new Vec3(...BOX)))
      const n = bot.chestItems(...BOX).iron_pickaxe || 0
      await win.withdraw(mcData.itemsByName.iron_pickaxe.id, null, n); bot.take('iron_pickaxe', n)
      win.close()
    }
    await take()
    host.chat('trade order start')
    assert.match(await host.runQueued(), /^Trade order sold-out: every iron_pickaxe offer is sold out until the villager restocks/)
    assert.deepStrictEqual(bot.chestItems(...WH), { emerald: 30, bread: 20 }, 'nothing taken while sold out')
    smith.trades[1].nbTradeUses = 0; smith.trades[1].tradeDisabled = false; smith.trades[1].realPrice = 9; smith.trades[1].inputItem1.count = 9
    host.chat('trade order start')
    assert.match(await host.runQueued(), /^Trade order over-price: the cheapest iron_pickaxe costs 9 emeralds, over my limit of 8\.$/)
    host.chat('trade order price 9')
    host.chat('trade order budget 18')
    host.chat('trade order start')
    assert.match(await host.runQueued(), /^Trade order stocked in 4m 30s: 2 iron_pickaxe in the chest, 18 emeralds paid for 2\.$/)
    assert.deepStrictEqual(bot.chestItems(...BOX), { iron_pickaxe: 2 })
    assert.deepStrictEqual(bot.chestItems(...WH), { emerald: 12, bread: 20 }, 'the reserve of 10 was never touched')
    const vl = mods.villagers.state.ledger.filter(d => d.kind === 'buy')
    assert.deepStrictEqual(vl.map(d => d.emeralds), [14, 18], 'the villager ledger holds both orders, once each')
    assert.strictEqual(44 - bot.chestItems(...WH).emerald, 32, 'the warehouse lost exactly the 32 emeralds paid')
    assert.deepStrictEqual(mods.supply.book.active(), [], 'every reservation settled')
    assert.match(host.chat('trade order status', 'Stranger'), /^Trade order idle: 2 iron_pickaxe at 8 64 4, max 9 each, budget 18; last stocked/)
    const records = bot._ap.S.contract.history().filter(x => x.skill === 'fetch' || x.skill === 'store')
    assert.ok(records.length > 0 && records.every(x => x.status === 'success' && x.verified === 'checked'), JSON.stringify(records.find(x => x.status !== 'success' || x.verified !== 'checked')))
  } finally {
    if (prevRegistry === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevRegistry
    r.stop(); try { bot.emit('end') } catch {}
  }
})

test('through brain/index.js: the module loads after the villagers and the warehouse, answers "trade order" phrases, adds no routine and starts nothing by itself', async () => {
  const attachBrain = require('../brain')
  const r = rig({ storage: false, depositStub: false })
  const said = []
  const brain = attachBrain({
    bot: r.bot, say: (t) => said.push(t), goals: r.bot.goals, tryGoto: r.bot.tryGoto, stopNav() {}, navigateRaw() {}, navActive: () => false, handleCommand: () => false,
    farm: { isBusy: () => false, stop() {}, async harvest() {}, async storeCrops() {} }, excavation: { isRunning: () => false, stop() {} }, routines: { farm: false, lastFarmRun: 0 }, saveRoutines() {},
    jobs: { async bedRoutine() {} }, dir: r.dir, stateDir: path.join(r.dir, 'state'), idleAfterMs: 30,
    moduleEntries: ['villagers', 'charcoal', 'warehouse', 'supply'].map(n => ({ name: n, path: path.join(__dirname, '..', 'brain', n, 'index.js') }))
  })
  try {
    assert.ok(!brain.status().logTail.some(l => /BRAIN_MODULE_ERROR/.test(l)), brain.status().logTail.join(' / '))
    assert.ok(!brain.scheduler.status().routines.some(x => /supply|trade/.test(x.name)), 'no routine: an order runs only on request')
    const route = (t) => brain.route('OGWO', t, { handleCommand: () => false })
    route('trade order chest 1 64 1'); route('trade order iron_pickaxe 2'); route('trade order status')
    assert.match(said.at(-1), /^Trade order idle: 2 iron_pickaxe at 1 64 1, max \? each, budget \?\.$/, said.join(' | '))
    assert.ok(brain.scheduler.idle(), 'nothing queued')
  } finally { brain.stop(); r.stop(); try { r.bot.emit('end') } catch {} }
})
