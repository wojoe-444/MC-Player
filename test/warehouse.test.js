// brain/warehouse (issue #733, CIV-13): shared warehouse and demand-based restocking against a fixture world (warehouse chests, consumer chests,
// one bag per bot) and a real reservation book file shared by every runner. Serial and deterministic: interleavings are forced with gates.
// Provisional fixture assumptions: a chest slot holds 64, a fetch moves items from the chest into the bag and a store the other way, both
// all-or-nothing per stack slot; the bag never fills up unless a test says so.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { openBook } = require('../brain/warehouse/book')
const { runRestock, normalizeConfig } = require('../brain/warehouse/restock')

const W1 = [0, 64, 0], W2 = [1, 64, 0], FARM = [5, 64, 0], KIT = [6, 64, 0]
const k = (p) => p.join(',')
const tmpBook = (o) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warehouse-')); return openBook(path.join(dir, 'book.json'), o) }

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
function botIn(w, { bag = {}, refuse = [], hooks = {}, abortAt = null } = {}) {
  const b = { bag: { ...bag }, calls: [] }
  const add = (n, c) => { b.bag[n] = (b.bag[n] || 0) + c; if (b.bag[n] <= 0) delete b.bag[n] }
  b.io = {
    checkpoint() { if (abortAt && abortAt(b)) { const e = new Error('aborted: user-stop'); e.name = 'AbortError'; throw e } },
    count: (n) => b.bag[n] || 0,
    freeSlots: () => 30,
    goto: async (pos) => { b.calls.push(['goto', k(pos)]); return !!w.chests[k(pos)] },
    readChest: async (pos) => {
      const box = w.chests[k(pos)]
      const read = { stacks: box.stacks.map(s => ({ ...s })), free: box.slots - box.stacks.length }
      if (hooks.afterRead) await hooks.afterRead(pos, b)
      return read
    },
    fetch: async (pos, name, n) => {
      b.calls.push(['fetch', k(pos), name, n])
      if (hooks.beforeFetch) await hooks.beforeFetch(pos, name, n, b)
      if (refuse.some(p => k(p) === k(pos))) return 0
      const got = w.take(pos, name, n); add(name, got); return got
    },
    store: async (pos, name, n) => {
      b.calls.push(['store', k(pos), name, n])
      const m = w.put(pos, name, Math.min(n, b.bag[name] || 0)); add(name, -m)
      if (hooks.afterStore) await hooks.afterStore(pos, name, m, b)
      return m
    }
  }
  return b
}
const gate = () => { let open; const p = new Promise(r => { open = r }); return { p, open } }
const req = (chest, item, level) => ({ chest, item, level })

test('acceptance: two competing consumers share 32 bread above a reserve of 8; neither double spends nor touches the reserve', async () => {
  const w = world([[W1, chest({ bread: 20 })], [W2, chest({ bread: 12 })], [FARM, chest()], [KIT, chest()]])
  const book = tmpBook()
  const cfg = { warehouse: [W1, W2], keep: { bread: 8 }, requests: [req(FARM, 'bread', 16), req(KIT, 'bread', 16)] }
  const a = botIn(w), st = {}
  const r = await runRestock(a.io, cfg, st, { book, by: 'A' })
  assert.strictEqual(r.status, 'short')
  assert.deepStrictEqual(r.results.map(x => [x.id, x.status, x.delivered, x.after]), [['bread@5,64,0', 'stocked', 16, 16], ['bread@6,64,0', 'short', 8, 8]])
  assert.strictEqual(w.count(W1, 'bread') + w.count(W2, 'bread'), 8, 'the protected reserve of 8 is still in the warehouse')
  assert.strictEqual(a.bag.bread || 0, 0, 'nothing kept in the bag')
  assert.deepStrictEqual({ ...st.totals }, { taken: 24, delivered: 24, returned: 0, lost: 0, shortTaken: 0 })
  assert.strictEqual(st.carry.length, 0)
  assert.ok(book.holds().every(h => h.state === 'closed' && h.why === 'delivered' && h.delivered === h.taken))
  assert.strictEqual(book.active().length, 0)
  // demand met: a second run takes nothing for the farm and still nothing below the reserve
  const n = a.calls.length
  const again = await runRestock(a.io, cfg, st, { book, by: 'A' })
  assert.strictEqual(again.results[0].status, 'stocked')
  assert.ok(!a.calls.slice(n).some(c => c[0] === 'fetch'))
  assert.strictEqual(w.count(W1, 'bread') + w.count(W2, 'bread'), 8)
})

test('two bots, one book: B plans while A holds a reservation, and gets only what A did not reserve', async () => {
  const w = world([[W1, chest({ bread: 32 })], [FARM, chest()], [KIT, chest()]])
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warehouse-')), file = path.join(dir, 'book.json')
  const bookA = openBook(file), bookB = openBook(file)
  const keep = { bread: 8 }
  const g = gate(), reserved = gate()
  const a = botIn(w, { hooks: { beforeFetch: async () => { reserved.open(); await g.p } } })
  const b = botIn(w)
  const stA = {}, stB = {}
  const runA = runRestock(a.io, { warehouse: [W1], keep, requests: [req(FARM, 'bread', 20)] }, stA, { book: bookA, by: 'A' })
  await reserved.p
  assert.deepStrictEqual(bookB.active('A').map(h => [h.state, h.count]), [['held', 20]])
  const rB = await runRestock(b.io, { warehouse: [W1], keep, requests: [req(KIT, 'bread', 20)] }, stB, { book: bookB, by: 'B' })
  assert.deepStrictEqual(rB.results.map(x => [x.status, x.delivered]), [['short', 4]], 'B gets 32 - 20 held - 8 kept')
  g.open()
  const rA = await runA
  assert.deepStrictEqual(rA.results.map(x => [x.status, x.delivered]), [['stocked', 20]])
  assert.strictEqual(w.count(W1, 'bread'), 8)
  assert.strictEqual(w.count(FARM, 'bread') + w.count(KIT, 'bread'), 24)
  assert.strictEqual(stA.totals.shortTaken + stB.totals.shortTaken, 0, 'every reservation was there to take')
})

test('two bots, stale read: A takes after B read the chest; the book counts A\'s take so B cannot spend it again or eat the reserve', async () => {
  const w = world([[W1, chest({ bread: 32 })], [FARM, chest()], [KIT, chest()]])
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warehouse-')), file = path.join(dir, 'book.json')
  const bookA = openBook(file), bookB = openBook(file)
  const keep = { bread: 8 }
  const bRead = gate(), aDone = gate()
  const b = botIn(w, { hooks: { afterRead: async (pos) => { if (k(pos) === k(W1)) { bRead.open(); await aDone.p } } } })
  const a = botIn(w)
  const runB = runRestock(b.io, { warehouse: [W1], keep, requests: [req(KIT, 'bread', 20)] }, {}, { book: bookB, by: 'B' })
  await bRead.p
  const rA = await runRestock(a.io, { warehouse: [W1], keep, requests: [req(FARM, 'bread', 20)] }, {}, { book: bookA, by: 'A' })
  assert.strictEqual(rA.results[0].delivered, 20)
  assert.strictEqual(bookA.holds().find(h => h.by === 'A').state, 'closed', 'A delivered and closed its hold before B reserves')
  aDone.open()
  const rB = await runB
  assert.deepStrictEqual(rB.results.map(x => [x.status, x.delivered]), [['short', 4]], 'B read 32, but 20 were taken after its read')
  assert.strictEqual(w.count(W1, 'bread'), 8, 'reserve intact')
  const hB = bookB.holds().find(h => h.by === 'B')
  assert.strictEqual(hB.count, 4)
})

test('book: a stale read is reduced by every take recorded after it, even a closed one, so it can never reach the protected reserve', async () => {
  const book = tmpBook()
  const s0 = book.seq()
  const [h] = book.reserve({ by: 'A', request: 'farm', item: 'bread', want: 20, reads: [{ chest: W1, count: 32, seq: s0 }], keep: 8 }).holds
  book.take(h.id, 20); book.settle(h.id, { delivered: 20 })
  const stale = book.reserve({ by: 'B', request: 'kit', item: 'bread', want: 20, reads: [{ chest: W1, count: 32, seq: s0 }], keep: 8 })
  assert.deepStrictEqual(stale.holds.map(x => x.count), [4])
  const fresh = book.reserve({ by: 'C', request: 'x', item: 'bread', want: 20, reads: [{ chest: W1, count: 12, seq: book.seq() }], keep: 8 })
  assert.deepStrictEqual(fresh.holds.map(x => x.count), [], 'B still holds 4 of the 12 left above nothing: 12 - 4 - 8 = 0')
})

test('verified withdrawal: someone empties part of the chest after the reservation; only the measured bag gain is carried and delivered', async () => {
  const w = world([[W1, chest({ bread: 30 })], [FARM, chest()]])
  const book = tmpBook()
  const a = botIn(w, { hooks: { beforeFetch: async (pos) => { w.take(pos, 'bread', 25) } } })
  const st = {}
  const r = await runRestock(a.io, { warehouse: [W1], requests: [req(FARM, 'bread', 20)] }, st, { book, by: 'A' })
  assert.deepStrictEqual(r.results.map(x => [x.status, x.delivered, x.after]), [['short', 5, 5]])
  assert.strictEqual(st.totals.shortTaken, 15)
  const [h] = book.holds()
  assert.deepStrictEqual([h.count, h.taken, h.delivered, h.state], [20, 5, 5, 'closed'])
})

test('a refused fetch (private or reserved chest) takes nothing, releases the hold and delivers nothing', async () => {
  const w = world([[W1, chest({ bread: 30 })], [FARM, chest()]])
  const book = tmpBook()
  const a = botIn(w, { refuse: [W1] })
  const r = await runRestock(a.io, { warehouse: [W1], requests: [req(FARM, 'bread', 10)] }, {}, { book, by: 'A' })
  assert.strictEqual(r.results[0].status, 'short')
  assert.strictEqual(w.count(W1, 'bread'), 30)
  assert.ok(!a.calls.some(c => c[0] === 'store'))
  assert.deepStrictEqual(book.holds().map(h => [h.state, h.why, h.taken]), [['closed', 'nothing-taken', 0]])
})

test('a consumer chest that fills up: what did not fit goes back to the warehouse chest it came from; nothing stays in the bag or on the ground', async () => {
  const w = world([[W1, chest({ bread: 40 })], [FARM, chest({ cobblestone: 26 * 64, bread: 50 })]])
  const book = tmpBook()
  const a = botIn(w, { hooks: { afterRead: async (pos, b) => { if (k(pos) === k(FARM) && b.calls.some(c => c[0] === 'fetch') && !b.filled) { b.filled = true; w.put(FARM, 'bread', 10) } } } })
  const st = {}
  const r = await runRestock(a.io, { warehouse: [W1], requests: [req(FARM, 'bread', 64)] }, st, { book, by: 'A' })
  assert.strictEqual(r.results[0].status, 'stocked')
  assert.strictEqual(w.count(FARM, 'bread'), 64)
  assert.strictEqual(a.bag.bread || 0, 0)
  assert.strictEqual(w.count(W1, 'bread'), 40 - 14 + 10, 'the 10 that no longer fitted went back')
  assert.deepStrictEqual({ ...st.totals }, { taken: 14, delivered: 4, returned: 10, lost: 0, shortTaken: 0 })
  assert.deepStrictEqual(book.holds().map(h => [h.taken, h.delivered, h.returned, h.why]), [[14, 4, 10, 'returned']])
})

test('cancellation after the reservation: stop releases the holds so the other consumer gets the stock; nothing was taken', async () => {
  const w = world([[W1, chest({ bread: 24 })], [FARM, chest()], [KIT, chest()]])
  const book = tmpBook()
  let stopNow = false
  const a = botIn(w, { abortAt: () => stopNow, hooks: { afterRead: async (pos) => { if (k(pos) === k(W1)) stopNow = true } } })
  const stA = {}
  await assert.rejects(runRestock(a.io, { warehouse: [W1], requests: [req(FARM, 'bread', 20)] }, stA, { book, by: 'A' }), { name: 'AbortError' })
  assert.strictEqual(book.active('A').length, 0, 'the checkpoint stopped A before it reserved')
  stopNow = false
  const a2 = botIn(w, { abortAt: () => stopNow })
  a2.io.fetch = async () => { stopNow = true; const e = new Error('aborted: user-stop'); e.name = 'AbortError'; throw e }
  await assert.rejects(runRestock(a2.io, { warehouse: [W1], requests: [req(FARM, 'bread', 20)] }, stA, { book, by: 'A' }), { name: 'AbortError' })
  assert.deepStrictEqual(book.holds().filter(h => h.by === 'A').map(h => [h.state, h.why]), [['closed', 'nothing-taken']], 'an interrupted fetch that moved nothing closes the hold')
  const s = book.seq()
  book.reserve({ by: 'A', request: 'farm', item: 'bread', want: 20, reads: [{ chest: W1, count: 24, seq: s }] })
  const b = botIn(w)
  const blocked = await runRestock(b.io, { warehouse: [W1], requests: [req(KIT, 'bread', 20)] }, {}, { book, by: 'B' })
  assert.strictEqual(blocked.results[0].delivered, 4, 'A\'s held reservation blocks 20')
  assert.strictEqual(book.release('A', 'cancelled').length, 1)
  const rB = await runRestock(b.io, { warehouse: [W1], requests: [req(KIT, 'bread', 20)] }, {}, { book, by: 'B' })
  assert.strictEqual(rB.results[0].status, 'stocked')
  assert.strictEqual(w.count(KIT, 'bread'), 20)
})

test('interrupted after the withdrawal: the take is recorded from the bag, and the next start delivers what is carried first', async () => {
  const w = world([[W1, chest({ bread: 30 })], [FARM, chest()]])
  const book = tmpBook()
  let stopNow = false
  const a = botIn(w, { abortAt: () => stopNow })
  const fetch = a.io.fetch
  a.io.fetch = async (...x) => { const got = await fetch(...x); stopNow = true; const e = new Error('aborted: user-stop'); e.name = 'AbortError'; throw e }
  const st = {}
  const cfg = { warehouse: [W1], requests: [req(FARM, 'bread', 16)] }
  await assert.rejects(runRestock(a.io, cfg, st, { book, by: 'A' }), { name: 'AbortError' })
  assert.strictEqual(a.bag.bread, 16)
  assert.deepStrictEqual(st.carry.map(c => c.n), [16])
  assert.deepStrictEqual(book.active('A').map(h => [h.state, h.taken]), [['carried', 16]])
  assert.strictEqual(book.release('A', 'cancelled').length, 0, 'a stop never releases what is already in the bag')
  stopNow = false; a.io.fetch = fetch
  const n = a.calls.length
  const r = await runRestock(a.io, cfg, st, { book, by: 'A' })
  assert.strictEqual(r.status, 'stocked')
  assert.ok(!a.calls.slice(n).some(c => c[0] === 'fetch'), 'nothing fetched again')
  assert.strictEqual(w.count(FARM, 'bread'), 16); assert.strictEqual(w.count(W1, 'bread'), 14); assert.strictEqual(a.bag.bread || 0, 0)
  assert.strictEqual(book.active().length, 0)
})

test('a missing deposit readback cannot confirm delivery or leave phantom cargo', async () => {
  const scene = world([[W1, chest({ bread: 30 })], [FARM, chest()]])
  const bot = botIn(scene, { bag: { bread: 5 } })
  const read = bot.io.readChest
  bot.io.readChest = async pos => scene.count(FARM, 'bread') ? { error: 'closed' } : read(pos)
  const state = {}
  const result = await runRestock(bot.io, { warehouse: [W1], requests: [req(FARM, 'bread', 10)] }, state, { book: tmpBook(), by: 'A' })
  assert.strictEqual(result.status, 'short')
  assert.strictEqual(state.totals.delivered, 0)
  assert.strictEqual(state.carry.length, 0)
  assert.strictEqual(bot.bag.bread, 5)
})

test('interrupted during the delivery: the bag loss is recorded, so the bot never gives its own items away later', async () => {
  const w = world([[W1, chest({ bread: 30 })], [FARM, chest()]])
  const book = tmpBook()
  let stopNow = false
  const a = botIn(w, { bag: { bread: 5 }, abortAt: () => stopNow, hooks: { afterStore: async (pos) => { if (k(pos) === k(FARM)) { stopNow = true; const e = new Error('aborted: user-stop'); e.name = 'AbortError'; throw e } } } })
  const st = {}
  const cfg = { warehouse: [W1], requests: [req(FARM, 'bread', 10)] }
  await assert.rejects(runRestock(a.io, cfg, st, { book, by: 'A' }), { name: 'AbortError' })
  assert.strictEqual(w.count(FARM, 'bread'), 10)
  assert.strictEqual(st.carry.length, 0)
  assert.deepStrictEqual(book.holds().map(h => [h.taken, h.delivered, h.state]), [[10, 0, 'closed']])
  stopNow = false
  const r = await runRestock(a.io, cfg, st, { book, by: 'A' })
  assert.strictEqual(r.status, 'stocked')
  assert.strictEqual(a.bag.bread, 5, 'own bread kept')
  assert.strictEqual(w.count(W1, 'bread'), 20)
})

test('carried items that left the bag some other way (eaten) are recorded as lost, not invented', async () => {
  const w = world([[W1, chest({ bread: 30 })], [FARM, chest()]])
  const book = tmpBook()
  const [h] = book.reserve({ by: 'A', request: 'gone', item: 'bread', want: 6, reads: [{ chest: W1, count: 30, seq: book.seq() }] }).holds
  w.take(W1, 'bread', 6); book.take(h.id, 6)
  const a = botIn(w, { bag: { bread: 2 } })
  const st = { carry: [{ hold: h.id, item: 'bread', from: W1, request: 'gone', n: 6 }] }
  const r = await runRestock(a.io, { warehouse: [W1], requests: [req(FARM, 'bread', 1)] }, st, { book, by: 'A' })
  assert.strictEqual(r.status, 'stocked')
  const hh = book.holds().find(x => x.id === h.id)
  assert.deepStrictEqual([hh.returned, hh.lost, hh.state], [2, 4, 'closed'])
  assert.strictEqual(st.totals.lost, 4)
})

test('a crashed bot\'s reservation expires; a restarted bot releases its own; closed holds are pruned without losing stale-read protection', async () => {
  let t = 0
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warehouse-')), file = path.join(dir, 'book.json')
  const book = openBook(file, { now: () => t, ttl: 1000 })
  book.reserve({ by: 'A', request: 'x', item: 'bread', want: 10, reads: [{ chest: W1, count: 10, seq: book.seq() }] })
  assert.strictEqual(book.reserve({ by: 'B', request: 'y', item: 'bread', want: 10, reads: [{ chest: W1, count: 10, seq: book.seq() }] }).holds.length, 0)
  t = 1500
  assert.deepStrictEqual(book.holds().map(h => h.state), ['held'], 'expiry is applied by the next change')
  const r = book.reserve({ by: 'B', request: 'y', item: 'bread', want: 10, reads: [{ chest: W1, count: 10, seq: book.seq() }] })
  assert.deepStrictEqual(r.holds.map(h => h.count), [10])
  assert.strictEqual(book.holds().find(h => h.by === 'A').why, 'expired')
  const old = book.seq()
  book.take(r.holds[0].id, 10); book.settle(r.holds[0].id, { delivered: 10 })
  assert.strictEqual(book.release('B').length, 0)
  t = 10000
  const prune = openBook(file, { now: () => t, ttl: 1000, keepClosed: 5 })
  for (let i = 0; i < 12; i++) { const s = prune.seq(); const [x] = prune.reserve({ by: 'C', request: 'z', item: 'dirt', want: 1, reads: [{ chest: W2, count: 1000, seq: s }] }).holds; prune.take(x.id, 1); prune.settle(x.id, { delivered: 1 }); t += 2000 }
  assert.ok(prune.holds().length <= 7, 'old closed holds are pruned')
  assert.ok(!prune.holds().some(h => h.item === 'bread' && h.by === 'B'))
  const stale = prune.reserve({ by: 'D', request: 'w', item: 'bread', want: 5, reads: [{ chest: W1, count: 10, seq: old }] })
  assert.strictEqual(stale.holds.length, 0, 'a read older than the pruned takes counts as nothing')
})

test('an unreadable book stops the restock before anything is taken', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warehouse-')), file = path.join(dir, 'book.json')
  fs.writeFileSync(file, '{"holds": [')
  const w = world([[W1, chest({ bread: 30 })], [FARM, chest()]])
  const a = botIn(w)
  await assert.rejects(runRestock(a.io, { warehouse: [W1], requests: [req(FARM, 'bread', 10)] }, {}, { book: openBook(file), by: 'A' }))
  assert.strictEqual(w.count(W1, 'bread'), 30)
  assert.ok(!a.calls.some(c => c[0] === 'fetch'))
})

test('config: chests and requests are required; the consumer chest is never read as warehouse stock', async () => {
  const book = tmpBook()
  const w = world([[W1, chest({ bread: 30 })], [FARM, chest({ bread: 30 })]])
  assert.strictEqual((await runRestock(botIn(w).io, { requests: [req(FARM, 'bread', 5)] }, {}, { book, by: 'A' })).status, 'not-configured')
  assert.strictEqual((await runRestock(botIn(w).io, { warehouse: [W1] }, {}, { book, by: 'A' })).status, 'not-configured')
  const a = botIn(w)
  const r = await runRestock(a.io, { warehouse: [W1, FARM], requests: [req(FARM, 'bread', 50)] }, {}, { book, by: 'A' })
  assert.strictEqual(r.results[0].delivered, 20)
  assert.ok(!a.calls.some(c => c[0] === 'fetch' && c[1] === k(FARM)))
  assert.deepStrictEqual(normalizeConfig({ warehouse: [[1, 2]], keep: { bread: -1 }, requests: [{ chest: W1, item: 'bread', level: 0 }] }), { maxTrip: 64, warehouse: [], keep: {}, requests: [] })
})

// ---------------- the module: opt-in, commands, stop releases reservations ----------------
function fakeApi() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warehouse-mod-'))
  const said = [], submitted = [], cancelled = [], cmds = []
  const api = {
    bot: { username: 'OzoGo444', inventory: { emptySlotCount: () => 30 } }, PRIORITY: { FURNACE: 30 },
    scheduler: { submit: (t) => { submitted.push(t); return t }, cancel: (key, why) => cancelled.push([key, why]) },
    say: (t) => said.push(t), log: () => {}, statePath: (f) => path.join(dir, f), now: Date.now,
    commands: { add: (c) => cmds.push(c) }, warehouseBook: path.join(dir, 'book.json')
  }
  return { api, said, submitted, cancelled, cmds, dir }
}

test('module: off by default, chests, reserve and requests by chat, stop cancels and releases held reservations', () => {
  const register = require('../brain/warehouse')
  const f = fakeApi()
  const h = register(f.api)
  h.start()
  assert.strictEqual(f.submitted.length, 0, 'nothing starts on its own')
  const cmd = f.cmds.find(c => c.name === 'warehouse')
  const say = (t) => { assert.ok(cmd.match('OGWO', t), t); cmd.run('OGWO', t, t) }
  say('warehouse start')
  assert.match(f.said.at(-1), /needs chests/)
  say('warehouse chest 0 64 0'); say('warehouse chest at 1, 64, 0'); say('warehouse chest 1 64 0')
  assert.deepStrictEqual(h.state().config.warehouse, [[0, 64, 0], [1, 64, 0]])
  say('warehouse start')
  assert.match(f.said.at(-1), /Nothing to restock/)
  say('warehouse keep bread 8')
  say('restock 5 64 0 bread 16'); say('restock 6 64 0 bread 16'); say('restock 6 64 0 bread 12')
  assert.deepStrictEqual(h.state().config.requests, [{ chest: [5, 64, 0], item: 'bread', level: 16 }, { chest: [6, 64, 0], item: 'bread', level: 12 }])
  assert.deepStrictEqual(h.state().config.keep, { bread: 8 })
  say('restock drop 6 64 0 bread')
  assert.strictEqual(h.state().config.requests.length, 1)
  say('warehouse forget 1 64 0')
  assert.deepStrictEqual(h.state().config.warehouse, [[0, 64, 0]])
  say('warehouse start')
  assert.strictEqual(f.submitted.length, 1)
  assert.deepStrictEqual([f.submitted[0].name, f.submitted[0].priority, f.submitted[0].onUserStop], ['warehouse', 30, 'park'])
  h.book.reserve({ by: 'OzoGo444', request: 'r', item: 'bread', want: 4, reads: [{ chest: [0, 64, 0], count: 20, seq: h.book.seq() }] })
  h.book.reserve({ by: 'Other', request: 'r', item: 'bread', want: 4, reads: [{ chest: [0, 64, 0], count: 20, seq: h.book.seq() }] })
  say('warehouse stop')
  assert.deepStrictEqual(f.cancelled.at(-1), ['warehouse', 'cancelled'])
  assert.match(f.said.at(-1), /1 reservations released/)
  assert.deepStrictEqual(h.book.active().map(x => x.by), ['Other'], 'another bot\'s reservation is not ours to release')
  say('warehouse status')
  assert.match(f.said.at(-1), /Warehouse off: 1 chests, 1 requests, keep 8 bread/)
  assert.ok(!cmd.match('OGWO', 'charcoal start'))
  h.state().active = true
  h.start()
  assert.strictEqual(f.submitted.length, 2, 'a run Walter started goes on after a restart')
})

test('module io: the charcoal io keeps the work zone for adjacent chests, never digs and passes the warehouse permission to S.fetch', async () => {
  const { makeIo } = require('../brain/charcoal')
  assert.strictEqual(require('fs').readFileSync(require.resolve('../brain/warehouse'), 'utf8').includes("require('../charcoal')"), true)
  const { Vec3 } = require('vec3')
  const calls = []
  const S = {
    block: (p) => ({ name: 'chest', position: p }), inZone: () => false, eye: () => new Vec3(0.5, 64.5, 1.5), canSee: () => true,
    isAbort: () => false, closeWindows: () => {}, lookAtGoal: (p, r) => ({ pos: p, r }),
    goto: async (g, o) => { calls.push(['goto', o]); return { ok: true } },
    fetch: async (...a) => { calls.push(['fetch', ...a]); return 4 }, store: async (...a) => { calls.push(['store', ...a]); return 4 }, count: () => 0
  }
  const io = makeIo({ bot: { inventory: { emptySlotCount: () => 30 } }, S, ctx: { checkpoint() {} } })
  assert.strictEqual(await io.goto(W1), false)
  assert.strictEqual(await io.fetch(W1, 'bread', 4), 0)
  assert.strictEqual(await io.store(W1, 'bread', 4), 0)
  assert.deepStrictEqual(await io.readChest(W1), { error: 'not in reach or not in view' })
  assert.strictEqual(calls.length, 0, 'an adjacent chest outside the work zone is never touched')
  S.inZone = () => true
  S.eye = () => new Vec3(10, 64, 0)
  await io.goto(W1)
  assert.deepStrictEqual(calls.at(-1)[1], { dig: false, escalate: false, ms: 60000 })
  await io.fetch(W1, 'bread', 4)
  assert.deepStrictEqual(calls.at(-1), ['fetch', W1, [{ name: 'bread', count: 4 }], { allowed: true }])
})
