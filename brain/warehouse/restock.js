// brain/warehouse/restock: demand-based restocking from a shared warehouse (issue #733, CIV-13). Pure logic over an `io` the module builds from the
// autopilot's body skills (S.goto, S.fetch, S.store; the same io as brain/charcoal) and a reservation book (./book.js) every bot shares.
// One request = a consumer chest that should hold `level` of one item. For each request:
//   read the consumer chest (the demand) -> read the warehouse chests (the actual stock, each read stamped by the book) -> reserve in the book
//   (never another consumer's items, never the protected reserve) -> take each hold, measured by the bag -> store in the consumer chest,
//   measured by the chest -> settle the holds; what the consumer chest did not take goes back to the chest it came from.
// Cancellation keeps the state: holds never taken are released, carried items are delivered or returned first on the next start.
// Requests that share one consumer chest (the lines of an expedition kit) are served as one trip: the consumer chest is read once for every
// line's demand (its free slots shared between the lines), each warehouse chest is walked to and read once for every item, each line is
// reserved in the book, the holds are taken chest by chest (the chest the bot stands at first), and everything is delivered in one visit,
// each deposit verified by reading the chest back. Every hold keeps its own measured take and settlement, so a stop mid-trip leaves the book
// and the bag as exact as one request at a time does. A chest with a single request, or with two requests for one item, is served as before.
'use strict'

const STACK = 64
const DEFAULTS = { maxTrip: 64 }
// stack sizes for the slot budgets of a batched trip, when the io cannot say (io.stackSize): tools, armour, filled buckets, potions and the
// like hold one per slot; pearls, snowballs, eggs, signs, banners and empty buckets sixteen; the rest 64
const ONE = /_(pickaxe|axe|shovel|hoe|sword|helmet|chestplate|leggings|boots|horse_armor|bucket|boat|minecart|bed|shulker_box|stew|soup)$|^(shears|bow|crossbow|shield|fishing_rod|flint_and_steel|trident|elytra|mace|totem_of_undying|saddle|potion|splash_potion|lingering_potion|enchanted_book|writable_book|cake|minecart|spyglass|brush|goat_horn|bundle|shulker_box|carrot_on_a_stick|warped_fungus_on_a_stick)$|^music_disc_/
const SIXTEEN = /^(ender_pearl|snowball|egg|blue_egg|brown_egg|bucket|honey_bottle|armor_stand|written_book)$|_(sign|hanging_sign|banner)$/
function stackOf(io, item) {
  const n = io && typeof io.stackSize === 'function' ? io.stackSize(item) : null
  return Number.isInteger(n) && n > 0 ? n : ONE.test(item) ? 1 : SIXTEEN.test(item) ? 16 : STACK
}
const slotsFor = (n, stack) => Math.ceil(Math.max(0, n) / stack)
const partialRoom = (read, name, stack) => (read.stacks || []).filter(s => s.name === name).reduce((a, s) => a + Math.max(0, stack - s.count), 0)
const keyOf = (p) => p.join(',')
const isPos = (p) => Array.isArray(p) && p.length === 3 && p.every(Number.isInteger)
const tally = (read, name) => (read.stacks || []).filter(s => s.name === name).reduce((a, s) => a + s.count, 0)
function roomFor(read, name) {
  let room = (read.free || 0) * STACK
  for (const s of read.stacks || []) if (s.name === name) room += Math.max(0, STACK - s.count)
  return room
}

function normalizeConfig(c = {}) {
  const warehouse = (c.warehouse || []).filter(isPos)
  const keep = {}
  for (const [k, v] of Object.entries(c.keep || {})) if (Number(v) > 0) keep[k] = Math.floor(Number(v))
  const requests = (c.requests || []).filter(r => r && isPos(r.chest) && typeof r.item === 'string' && Number(r.level) > 0)
    .map(r => ({ id: r.id || `${r.item}@${keyOf(r.chest)}`, chest: r.chest, item: r.item, level: Math.floor(Number(r.level)) }))
  return { maxTrip: Math.max(1, Math.floor(Number(c.maxTrip) || DEFAULTS.maxTrip)), warehouse, keep, requests }
}

// st: persisted run state { carry: [{ hold, item, from, request, n }], results }; updated in place, `save()` after each change
// keepBag(item): how many of `item` in the bag are the bot's own (a food stack, restart fuel): never delivered or returned as warehouse stock.
// ownsHold(hold): which of this bot's held reservations a restart may release (default all); another job's reservations stay its own.
async function runRestock(io, config, st, { book, by, save = () => {}, log = () => {}, keepBag = () => 0, ownsHold = () => true } = {}) {
  const cfg = normalizeConfig(config)
  if (!cfg.warehouse.length) return { status: 'not-configured', why: 'name at least one warehouse chest', results: [] }
  if (!cfg.requests.length) return { status: 'not-configured', why: 'no restock requests', results: [] }
  st.carry = st.carry || []
  st.totals = st.totals || { taken: 0, delivered: 0, returned: 0, lost: 0, shortTaken: 0 }
  const released = book.release(by, 'restart', ownsHold)
  const spare = (item) => Math.max(0, io.count(item) - Math.max(0, keepBag(item) || 0))
  if (released.length) log(`released ${released.length} reservation(s) left from an earlier run`)

  // the requests grouped by consumer chest, in their order; results come back in the order of the requests
  const groups = new Map()
  cfg.requests.forEach((req, i) => { const k = keyOf(req.chest); if (!groups.has(k)) groups.set(k, []); groups.get(k).push({ req, i }) })
  for (const group of groups.values()) {
    const carrying = group.map(g => g.req).filter(req => st.carry.some(c => c.request === req.id))
    if (carrying.length === 1) await deliver(io, book, st, carrying[0], save, log, spare)
    else if (carrying.length > 1) await deliverAll(io, book, st, carrying[0].chest, carrying, save, log, spare)
  }
  await giveBackAll(io, book, st, [...st.carry], save, log, spare)
  const results = []
  for (const group of groups.values()) {
    io.checkpoint()
    const reqs = group.map(g => g.req)
    if (reqs.length > 1 && new Set(reqs.map(r => r.item)).size === reqs.length) {
      const out = await serveBatch(io, book, by, cfg, st, reqs[0].chest, reqs, save, log, spare)
      group.forEach((g, n) => { results[g.i] = out[n] })
      continue
    }
    for (const g of group) {
      io.checkpoint()
      results[g.i] = await serve(io, book, by, cfg, st, g.req, save, log, spare)
    }
  }
  st.results = results; save()
  const short = results.filter(r => r.status !== 'stocked')
  return short.length
    ? { status: 'short', why: short.map(r => `${r.id}: ${r.why}`).join('; '), results, totals: st.totals }
    : { status: 'stocked', why: 'every consumer chest is at its level', results, totals: st.totals }
}

async function serve(io, book, by, cfg, st, req, save, log, spare) {
  const res = (status, why, extra = {}) => ({ id: req.id, item: req.item, level: req.level, status, why, ...extra })
  if (!(await io.goto(req.chest, 'consumer chest'))) return res('unreachable', 'cannot reach the consumer chest')
  const dest = await io.readChest(req.chest)
  if (!dest || dest.error) return res('unreachable', `consumer chest: ${dest ? dest.error : 'no read'}`)
  const have = tally(dest, req.item)
  if (have >= req.level) return res('stocked', `holds ${have}/${req.level}`, { before: have, after: have, delivered: 0 })
  const want = Math.min(req.level - have, roomFor(dest, req.item), cfg.maxTrip)
  if (want <= 0) return res('consumer-full', 'the consumer chest has no room', { before: have, after: have, delivered: 0 })
  if (io.freeSlots() < 1) return res('bag-full', 'my bag has no room', { before: have, after: have, delivered: 0 })

  const reads = []
  for (const pos of cfg.warehouse.filter(p => keyOf(p) !== keyOf(req.chest))) {
    io.checkpoint()
    if (!(await io.goto(pos, 'warehouse chest'))) { log(`warehouse chest ${keyOf(pos)} unreachable`); continue }
    const seq = book.seq()
    const r = await io.readChest(pos)
    if (!r || r.error) { log(`warehouse chest ${keyOf(pos)}: ${r ? r.error : 'no read'}`); continue }
    reads.push({ chest: pos, count: tally(r, req.item), seq })
  }
  io.checkpoint()
  const got = book.reserve({ by, request: req.id, item: req.item, want, reads, keep: cfg.keep[req.item] || 0 })
  if (!got.holds.length) {
    const why = !reads.length ? 'no warehouse chest could be read' : got.stock <= 0 ? `the warehouse holds no ${req.item}` : `nothing free above the protected reserve and other reservations (stock ${got.stock}, keep ${cfg.keep[req.item] || 0})`
    return res('short', why, { before: have, after: have, delivered: 0 })
  }

  for (const h of got.holds) {
    io.checkpoint()
    if (!(await io.goto(h.chest, 'warehouse chest'))) { book.release(by, 'unreachable', x => x.id === h.id); continue }
    const before = io.count(req.item)
    try {
      await io.fetch(h.chest, req.item, h.count)
    } finally {
      const n = Math.min(Math.max(0, io.count(req.item) - before), h.count)
      book.take(h.id, n)
      if (n < h.count) { st.totals.shortTaken += h.count - n; log(`took ${n} of ${h.count} ${req.item} reserved at ${keyOf(h.chest)}`) }
      if (n > 0) { st.carry.push({ hold: h.id, item: req.item, from: h.chest, request: req.id, n }); st.totals.taken += n }
      save()
    }
  }
  const d = await deliver(io, book, st, req, save, log, spare)
  for (const c of st.carry.filter(c => c.request === req.id)) await giveBack(io, book, st, c, save, log, spare)
  const after = d.after ?? have
  const status = after >= req.level ? 'stocked' : d.error ? 'unreachable' : 'short'
  const why = after >= req.level ? `holds ${after}/${req.level}` : d.error || `holds ${after}/${req.level}; the warehouse had too little free`
  return res(status, why, { before: have, after, delivered: d.delivered })
}

// one trip for several requests into the same consumer chest (each for a different item) -> results in the order of `reqs`
async function serveBatch(io, book, by, cfg, st, chest, reqs, save, log, spare) {
  const out = new Map()
  const res = (req, status, why, extra = {}) => out.set(req.id, { id: req.id, item: req.item, level: req.level, status, why, ...extra })
  const results = () => reqs.map(req => out.get(req.id))
  const all = (status, why) => { for (const req of reqs) res(req, status, why); return results() }
  if (!(await io.goto(chest, 'consumer chest'))) return all('unreachable', 'cannot reach the consumer chest')
  const dest = await io.readChest(chest)
  if (!dest || dest.error) return all('unreachable', `consumer chest: ${dest ? dest.error : 'no read'}`)

  // the demand of each line from the one read; the chest's free slots are shared between the lines, in their order
  let freeLeft = dest.free || 0
  const needs = []
  for (const req of reqs) {
    const have = tally(dest, req.item)
    if (have >= req.level) { res(req, 'stocked', `holds ${have}/${req.level}`, { before: have, after: have, delivered: 0 }); continue }
    const stack = stackOf(io, req.item), part = partialRoom(dest, req.item, stack)
    const want = Math.min(req.level - have, part + freeLeft * stack, cfg.maxTrip)
    if (want <= 0) { res(req, 'consumer-full', 'the consumer chest has no room', { before: have, after: have, delivered: 0 }); continue }
    freeLeft = Math.max(0, freeLeft - slotsFor(want - part, stack))
    needs.push({ req, have, want, stack })
  }
  if (!needs.length) return results()
  let bagLeft = io.freeSlots()
  if (bagLeft < 1) { for (const n of needs) res(n.req, 'bag-full', 'my bag has no room', { before: n.have, after: n.have, delivered: 0 }); return results() }

  // every warehouse chest walked to and read once, for every item of the trip
  const reads = []
  for (const pos of cfg.warehouse.filter(p => keyOf(p) !== keyOf(chest))) {
    io.checkpoint()
    if (!(await io.goto(pos, 'warehouse chest'))) { log(`warehouse chest ${keyOf(pos)} unreachable`); continue }
    const seq = book.seq()
    const r = await io.readChest(pos)
    if (!r || r.error) { log(`warehouse chest ${keyOf(pos)}: ${r ? r.error : 'no read'}`); continue }
    reads.push({ chest: pos, read: r, seq })
  }

  // reserve each line in the book, never more than the bag's free slots can carry in all
  io.checkpoint()
  const holds = []
  for (const n of needs) {
    const cap = Math.min(n.want, bagLeft * n.stack)
    if (cap <= 0) { res(n.req, 'bag-full', 'my bag is full with the rest of this trip', { before: n.have, after: n.have, delivered: 0 }); continue }
    const keep = cfg.keep[n.req.item] || 0
    const got = book.reserve({ by, request: n.req.id, item: n.req.item, want: cap, reads: reads.map(x => ({ chest: x.chest, count: tally(x.read, n.req.item), seq: x.seq })), keep })
    if (!got.holds.length) {
      const why = !reads.length ? 'no warehouse chest could be read' : got.stock <= 0 ? `the warehouse holds no ${n.req.item}` : `nothing free above the protected reserve and other reservations (stock ${got.stock}, keep ${keep})`
      res(n.req, 'short', why, { before: n.have, after: n.have, delivered: 0 })
      continue
    }
    bagLeft -= slotsFor(got.holds.reduce((a, h) => a + h.count, 0), n.stack)
    for (const h of got.holds) holds.push({ h, req: n.req })
  }

  // take the holds chest by chest: the chest the bot stands at (the last one read) first, then back the way it came
  const order = [...new Set(reads.map(x => keyOf(x.chest)))].reverse()
  for (const key of order) {
    const here = holds.filter(x => keyOf(x.h.chest) === key)
    if (!here.length) continue
    io.checkpoint()
    if (!(await io.goto(here[0].h.chest, 'warehouse chest'))) {
      const ids = new Set(here.map(x => x.h.id))
      book.release(by, 'unreachable', x => ids.has(x.id))
      continue
    }
    for (const { h, req } of here) {
      io.checkpoint()
      const before = io.count(req.item)
      try {
        await io.fetch(h.chest, req.item, h.count)
      } finally {
        const n = Math.min(Math.max(0, io.count(req.item) - before), h.count)
        book.take(h.id, n)
        if (n < h.count) { st.totals.shortTaken += h.count - n; log(`took ${n} of ${h.count} ${req.item} reserved at ${keyOf(h.chest)}`) }
        if (n > 0) { st.carry.push({ hold: h.id, item: req.item, from: h.chest, request: req.id, n }); st.totals.taken += n }
        save()
      }
    }
  }

  // one visit to deliver every line; what the chest did not take goes back to where it came from
  const pending = needs.filter(n => !out.has(n.req.id))
  const carrying = new Set(pending.filter(n => st.carry.some(c => c.request === n.req.id)).map(n => n.req.id))
  const d = await deliverAll(io, book, st, chest, pending.map(n => n.req), save, log, spare)
  const ids = new Set(reqs.map(r => r.id))
  await giveBackAll(io, book, st, st.carry.filter(c => ids.has(c.request)), save, log, spare)
  for (const n of pending) {
    const after = d.after[n.req.id] ?? n.have
    const failed = d.error && carrying.has(n.req.id)
    const status = after >= n.req.level ? 'stocked' : failed ? 'unreachable' : 'short'
    const why = after >= n.req.level ? `holds ${after}/${n.req.level}` : failed ? d.error : `holds ${after}/${n.req.level}; the warehouse had too little free`
    res(n.req, status, why, { before: n.have, after, delivered: d.delivered[n.req.id] || 0 })
  }
  return results()
}

// move `want` from the bag into the chest at `pos`; the bag loss is recorded even when the store is interrupted, the chest read back decides
// how much arrived (a bag loss the chest did not gain is lost). -> { moved }
async function put(io, pos, item, want, settle) {
  const bag0 = io.count(item)
  let moved = 0, done = false
  try {
    await io.store(pos, item, want)
    done = true
  } finally {
    moved = Math.max(0, Math.min(want, bag0 - io.count(item)))
    if (!done) settle(0, moved)
  }
  try {
    return { moved, after: await io.readChest(pos) }
  } catch (error) {
    settle(0, moved)
    throw error
  }
}

function spread(entries, n, fn) {
  for (const c of entries) {
    if (n <= 0) break
    const m = Math.min(c.n, n); n -= m; c.n -= m
    fn(c, m)
  }
}

// store the carried items of `req` in its chest (the chest read back is the truth), at most what the chest still needs and never the bot's own
async function deliver(io, book, st, req, save, log, spare = (item) => io.count(item)) {
  const mine = st.carry.filter(c => c.request === req.id)
  const total = mine.reduce((a, c) => a + c.n, 0)
  if (!total) return { delivered: 0 }
  io.checkpoint()
  if (!(await io.goto(req.chest, 'consumer chest'))) return { delivered: 0, error: 'cannot reach the consumer chest to deliver' }
  const before = await io.readChest(req.chest)
  if (!before || before.error) return { delivered: 0, error: `consumer chest: ${before ? before.error : 'no read'}` }
  const b0 = tally(before, req.item)
  const give = Math.min(total, Math.max(0, req.level - b0), roomFor(before, req.item), spare(req.item))
  if (give <= 0) return { delivered: 0, after: b0 }
  const book1 = (delivered, lost) => {
    spread(mine, delivered, (c, m) => book.settle(c.hold, { delivered: m }))
    spread(mine, lost, (c, m) => book.settle(c.hold, { lost: m }))
    st.carry = st.carry.filter(c => c.n > 0)
    st.totals.delivered += delivered; st.totals.lost += lost
    save()
  }
  const { moved, after } = await put(io, req.chest, req.item, give, book1)
  if (!after || after.error) {
    book1(0, moved)
    return { delivered: 0, error: 'could not verify consumer chest after deposit' }
  }
  const arrived = Math.max(0, Math.min(moved, tally(after, req.item) - b0))
  book1(arrived, moved - arrived)
  const now = tally(after, req.item)
  log(`delivered ${arrived} ${req.item} to ${keyOf(req.chest)} (${b0} -> ${now})${moved > arrived ? `; ${moved - arrived} left my bag and did not arrive` : ''}`)
  return { delivered: arrived, after: now }
}

// store the carried items of several requests into their one chest in one visit: one read, then each deposit verified by reading the chest
// back (that read is the next line's before); the first deposit that cannot be verified ends the visit -> { delivered, after, error }
async function deliverAll(io, book, st, chest, reqs, save, log, spare = (item) => io.count(item)) {
  const out = { delivered: {}, after: {} }
  const lines = reqs.filter(req => st.carry.some(c => c.request === req.id && c.n > 0))
  if (!lines.length) return out
  io.checkpoint()
  if (!(await io.goto(chest, 'consumer chest'))) return { ...out, error: 'cannot reach the consumer chest to deliver' }
  let cur = await io.readChest(chest)
  if (!cur || cur.error) return { ...out, error: `consumer chest: ${cur ? cur.error : 'no read'}` }
  for (const req of lines) {
    const mine = st.carry.filter(c => c.request === req.id)
    const total = mine.reduce((a, c) => a + c.n, 0)
    const b0 = tally(cur, req.item)
    out.after[req.id] = b0; out.delivered[req.id] = 0
    const give = Math.min(total, Math.max(0, req.level - b0), roomFor(cur, req.item), spare(req.item))
    if (give <= 0) continue
    const book1 = (delivered, lost) => {
      spread(mine, delivered, (c, m) => book.settle(c.hold, { delivered: m }))
      spread(mine, lost, (c, m) => book.settle(c.hold, { lost: m }))
      st.carry = st.carry.filter(c => c.n > 0)
      st.totals.delivered += delivered; st.totals.lost += lost
      save()
    }
    const { moved, after } = await put(io, chest, req.item, give, book1)
    if (!after || after.error) {
      book1(0, moved)
      delete out.after[req.id]
      return { ...out, error: 'could not verify consumer chest after deposit' }
    }
    const arrived = Math.max(0, Math.min(moved, tally(after, req.item) - b0))
    book1(arrived, moved - arrived)
    const now = tally(after, req.item)
    out.delivered[req.id] = arrived; out.after[req.id] = now
    log(`delivered ${arrived} ${req.item} to ${keyOf(chest)} (${b0} -> ${now})${moved > arrived ? `; ${moved - arrived} left my bag and did not arrive` : ''}`)
    cur = after
  }
  return out
}

// carried items that were not delivered go back to the chest they came from; what the bag no longer holds above the bot's own is recorded as lost
async function giveBack(io, book, st, c, save, log, spare = (item) => io.count(item)) {
  io.checkpoint()
  const record = (returned, lost) => {
    if (returned + lost <= 0) return
    book.settle(c.hold, { returned, lost })
    c.n -= returned + lost
    st.carry = st.carry.filter(x => x.n > 0)
    st.totals.returned += returned; st.totals.lost += lost
    save()
    log(`returned ${returned} ${c.item} to ${keyOf(c.from)}${lost ? `, ${lost} lost` : ''}`)
  }
  const inBag = Math.min(c.n, spare(c.item))
  record(0, c.n - inBag)
  if (inBag <= 0 || !(await io.goto(c.from, 'warehouse chest'))) return
  const before = await io.readChest(c.from)
  if (!before || before.error) return
  const { moved, after } = await put(io, c.from, c.item, inBag, record)
  const arrived = after && !after.error ? Math.max(0, Math.min(moved, tally(after, c.item) - tally(before, c.item))) : 0
  record(arrived, moved - arrived)
}

// give back several carried entries, grouped by their source chest so each chest is walked to once: the chest taken from last (the nearest
// on the way back) first
async function giveBackAll(io, book, st, entries, save, log, spare) {
  const order = [...new Set(entries.map(c => keyOf(c.from)).reverse())]
  for (const key of order) for (const c of entries.filter(x => keyOf(x.from) === key)) await giveBack(io, book, st, c, save, log, spare)
}

module.exports = { runRestock, normalizeConfig, roomFor, tally, put, spread, giveBack, stackOf, DEFAULTS }
