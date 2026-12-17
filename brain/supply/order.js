// brain/supply/order: replenish one utility equipment order (a pickaxe, shears, a shield...) in a warehouse chest by trading with villagers (issue #740, CIV-30).
// Pure logic over the warehouse io (brain/charcoal makeIo: goto, readChest, fetch, store, count) and a market (./market.js over the villager trader).
// One run of an order:
//   deliver bought goods still carried from an interrupted run -> read the order chest (the demand is level minus what it holds) -> observe the
//   sellers' current offers (no emerald leaves the warehouse before an offer is seen) -> reserve and take the emeralds for that plan from the
//   warehouse above its protected reserve, through the shared book -> trade, cheapest first, paid only from carried emeralds -> deliver the goods,
//   measured by the chest -> return unspent emeralds to the chest they came from -> read the order chest again: only that read decides "stocked".
// No double spending: every trade is bracketed by a pending record of the bag (emeralds and goods) saved before the window trades; the result is
// measured from the bag and booked once (ledger, book, order spend), also after a crash. Goods bought but not delivered count toward the demand
// and are delivered before anything new is bought. The order budget counts every emerald paid since the request opened.
// Stops: a sold-out offer waits for the villager's restock and a spent budget waits for Walter; neither counts as a failure. Two runs in a row
// that buy and deliver nothing for any other reason block the order until Walter says "trade order retry".
// Crop sales (opt-in, "trade order earn carrot 24"): when the warehouse has too few free emeralds for the observed plan, the order sells surplus
// crops to earn them. Crops come only from the warehouse above its protected reserve for that crop, through `trade:sell:CROP` reservations, and
// never from the bot's own bag. Each sale is bracketed by a pending record and booked once, like a purchase. The emeralds earned go into the
// warehouse first (measured by the chest), so the emerald reserve fills before anything is spent and purchases still draw through the book.
'use strict'
const { tally, roomFor, put, spread, giveBack } = require('../warehouse/restock')

const MAX_FAILS = 2
const KEEP_HISTORY = 10
const KEEP_LEDGER = 200
const TRADE = 'trade:'
const SALE = 'trade:sell:'
const CROPS = /^(carrot|potato|wheat|beetroot)$/
const ownsTradeHold = (h) => String(h.request || '').startsWith(TRADE)
const EQUIPMENT = /^(wooden|stone|iron|golden|diamond)_(pickaxe|axe|shovel|hoe|sword)$|^(leather|chainmail|iron|golden|diamond)_(helmet|chestplate|leggings|boots)$|^(shears|bow|crossbow|shield|fishing_rod|flint_and_steel|arrow|compass|clock|spyglass|lantern|bell)$/
const WAITS = new Set(['sold-out', 'over-budget', 'danger'])
const isPos = (p) => Array.isArray(p) && p.length === 3 && p.every(Number.isInteger)
const keyOf = (p) => p.join(',')
const posInt = (v) => { const n = Math.floor(Number(v)); return n > 0 ? n : 0 }

function normalizeOrder(c = {}) {
  const item = String(c.item || '').toLowerCase()
  const refused = item && !EQUIPMENT.test(item) ? `${item} is not utility equipment a villager sells` : null
  const crop = String(c.sellCrop || '').toLowerCase()
  const sellMax = posInt(c.sellMax)
  return {
    orderChest: isPos(c.orderChest) ? c.orderChest : null,
    item: item && !refused ? item : null,
    refused,
    level: posInt(c.level),
    maxEach: posInt(c.maxEach),
    budget: posInt(c.budget),
    sellCrop: CROPS.test(crop) && sellMax ? crop : null,
    sellMax
  }
}

function openRequest(st, reason, now = Date.now) {
  if (!st.prov) st.prov = { n: (st.n = (st.n || 0) + 1), reason, requestedAt: now(), attempts: 0, paid: 0, bought: 0, sold: 0, earned: 0 }
  return st.prov
}
function unblock(st) { st.blocked = null; st.failures = 0 }

function initState(st) {
  st.history = st.history || []
  st.ledger = st.ledger || []
  st.failures = st.failures || 0
  st.carry = st.carry || []
  st.proceeds = st.proceeds || 0
  st.totals = { taken: 0, paid: 0, bought: 0, delivered: 0, returned: 0, lost: 0, goodsLost: 0, sold: 0, earned: 0, deposited: 0, proceedsLost: 0, ...(st.totals || {}) }
}

const carryOf = (st, item) => st.carry.filter(entry => entry.item === item)
const carriedOf = (st, item) => carryOf(st, item).reduce((sum, entry) => sum + entry.n, 0)
const carried = (st) => carriedOf(st, 'emerald')

// book a crop sale from the bag counts saved before it: the crops that left the bag were sold, the emeralds that arrived were earned and are
// carried as proceeds until the warehouse chest takes them
function reconcileSale(io, book, st, pending, { market, save, log, now }) {
  const sold = Math.max(0, pending.crop0 - io.count(pending.crop))
  const earned = Math.max(0, io.count('emerald') - pending.emerald0)
  const cropCarry = carryOf(st, pending.crop)
  const fromCarry = Math.min(sold, cropCarry.reduce((sum, entry) => sum + entry.n, 0))
  spread(cropCarry, fromCarry, (entry, amount) => book.settle(entry.hold, { delivered: amount }))
  st.carry = st.carry.filter(entry => entry.n > 0)
  if (sold > fromCarry) log(`sold ${sold - fromCarry} ${pending.crop} beyond the carried ones`)
  st.proceeds += earned
  const prov = st.prov
  if (prov && prov.n === pending.order) { prov.sold = (prov.sold || 0) + sold; prov.earned = (prov.earned || 0) + earned }
  st.totals.sold += sold; st.totals.earned += earned
  st.pending = null
  if (sold || earned) {
    st.ledger.push({ at: now(), order: pending.order, kind: 'sell', villager: pending.villager, item: pending.crop, sold, earned, rate: earned ? sold / earned : null })
    while (st.ledger.length > KEEP_LEDGER) st.ledger.shift()
    const trades = pending.unit ? Math.round(sold / pending.unit) : 0
    try { market && market.record && market.record({ villager: pending.villager, kind: 'sell', what: pending.crop, times: trades, emeralds: earned }) } catch (error) { log(`villager ledger: ${error.message}`) }
  }
  save()
  return { sold, earned }
}

// book a trade from the bag counts saved before it: what left the bag was paid, what arrived was bought. Called after every trade and once at the
// start of a run (a crash between the trade and its booking). A pending record is booked at most once.
function reconcile(io, book, st, { market, save, log, now }) {
  const p = st.pending
  if (!p) return null
  if (p.kind === 'sell') return reconcileSale(io, book, st, p, { market, save, log, now })
  const paid = Math.max(0, p.emerald0 - io.count('emerald'))
  const got = Math.max(0, io.count(p.item) - p.item0)
  const fromCarry = Math.min(paid, carried(st))
  spread(carryOf(st, 'emerald'), fromCarry, (c, m) => book.settle(c.hold, { delivered: m }))
  st.carry = st.carry.filter(c => c.n > 0)
  if (paid > fromCarry) log(`paid ${paid - fromCarry} emeralds beyond the carried ones`)
  if (got > 0) st.goods = { item: p.item, n: (st.goods && st.goods.item === p.item ? st.goods.n : 0) + got }
  const prov = st.prov
  if (prov && prov.n === p.order) { prov.paid += paid; prov.bought += got }
  st.totals.paid += paid; st.totals.bought += got
  st.pending = null
  if (paid || got) {
    const deal = { at: now(), order: p.order, kind: 'buy', villager: p.villager, item: p.item, paid, got, price: got ? paid / got : null }
    st.ledger.push(deal)
    while (st.ledger.length > KEEP_LEDGER) st.ledger.shift()
    try { market && market.record && market.record({ villager: p.villager, kind: 'buy', what: p.item, times: got, emeralds: paid }) } catch (e) { log(`villager ledger: ${e.message}`) }
  }
  save()
  return { paid, got }
}

// carried goods go into the order chest, measured by reading it back; goods the bag no longer holds above the bot's own are booked as lost
async function deliverGoods(io, st, chest, own, save, log) {
  const g = st.goods
  if (!g || g.n <= 0) return { delivered: 0 }
  const spare = Math.max(0, io.count(g.item) - (own[g.item] || 0))
  const book1 = (delivered, lost) => {
    g.n -= delivered + lost
    st.totals.delivered += delivered; st.totals.goodsLost += lost
    if (g.n <= 0) st.goods = null
    save()
  }
  if (spare < g.n) book1(0, g.n - spare)
  if (!st.goods) return { delivered: 0 }
  io.checkpoint()
  if (!(await io.goto(chest, 'order chest'))) return { delivered: 0, error: 'cannot reach the order chest to deliver' }
  const before = await io.readChest(chest)
  if (!before || before.error) return { delivered: 0, error: `order chest: ${before ? before.error : 'no read'}` }
  const b0 = tally(before, g.item)
  const give = Math.min(g.n, roomFor(before, g.item))
  if (give <= 0) return { delivered: 0, error: 'the order chest has no room for what I bought' }
  const { moved, after } = await put(io, chest, g.item, give, book1)
  if (!after || after.error) { book1(0, moved); return { delivered: 0, error: 'could not verify the order chest after the deposit' } }
  const arrived = Math.max(0, Math.min(moved, tally(after, g.item) - b0))
  book1(arrived, moved - arrived)
  log(`delivered ${arrived} ${g.item} to ${keyOf(chest)} (${b0} -> ${tally(after, g.item)})`)
  return { delivered: arrived }
}

// reserve and take `want` of `item` (emeralds by default) from the warehouse chests in the shared book, never below the protected reserve or
// another consumer's hold. Reservations that together hold fewer than `minimum` are released before anything is taken.
async function withdraw(io, book, by, st, { item = 'emerald', warehouse, keep, want, minimum = 1, request, save, log }) {
  const reads = []
  for (const pos of warehouse) {
    io.checkpoint()
    if (!(await io.goto(pos, 'warehouse chest'))) { log(`warehouse chest ${keyOf(pos)} unreachable`); continue }
    const seq = book.seq()
    const r = await io.readChest(pos)
    if (!r || r.error) { log(`warehouse chest ${keyOf(pos)}: ${r ? r.error : 'no read'}`); continue }
    reads.push({ chest: pos, count: tally(r, item), seq })
  }
  io.checkpoint()
  const got = book.reserve({ by, request, item, want, reads, keep })
  const reserved = got.holds.reduce((sum, hold) => sum + hold.count, 0)
  if (reserved && reserved < minimum) {
    const ids = new Set(got.holds.map(hold => hold.id))
    book.release(by, 'too-few', hold => ids.has(hold.id))
    return { reads: reads.length, stock: got.stock, free: got.free, kept: got.kept, taken: 0 }
  }
  let taken = 0
  for (const h of got.holds) {
    io.checkpoint()
    if (!(await io.goto(h.chest, 'warehouse chest'))) { book.release(by, 'unreachable', x => x.id === h.id); continue }
    const before = io.count(item)
    try {
      await io.fetch(h.chest, item, h.count)
    } finally {
      const n = Math.min(Math.max(0, io.count(item) - before), h.count)
      book.take(h.id, n)
      if (n > 0) { st.carry.push({ hold: h.id, item, from: h.chest, request, n }); st.totals.taken += n; taken += n }
      save()
    }
  }
  return { reads: reads.length, stock: got.stock, free: got.free, kept: got.kept, taken }
}

// carry the emeralds earned by crop sales into the first warehouse chest with room; the chest read back decides what arrived, and earned
// emeralds the bag no longer holds above the bot's own and the order's carried ones are booked as lost
async function depositProceeds(io, st, warehouse, own, save, log) {
  if (!(st.proceeds > 0)) return { deposited: 0 }
  let deposited = 0
  const record = (arrived, lost) => {
    if (arrived + lost <= 0) return
    st.proceeds = Math.max(0, st.proceeds - arrived - lost)
    st.totals.deposited += arrived; st.totals.proceedsLost += lost
    deposited += arrived
    save()
  }
  const inBag = Math.max(0, io.count('emerald') - (own.emerald || 0) - carried(st))
  record(0, Math.max(0, st.proceeds - inBag))
  for (const pos of warehouse) {
    if (st.proceeds <= 0) break
    io.checkpoint()
    if (!(await io.goto(pos, 'warehouse chest'))) continue
    const before = await io.readChest(pos)
    if (!before || before.error) continue
    const give = Math.min(st.proceeds, roomFor(before, 'emerald'))
    if (give <= 0) continue
    const { moved, after } = await put(io, pos, 'emerald', give, record)
    const arrived = after && !after.error ? Math.max(0, Math.min(moved, tally(after, 'emerald') - tally(before, 'emerald'))) : 0
    record(arrived, moved - arrived)
    log(`deposited ${arrived} earned emeralds in ${keyOf(pos)}${moved > arrived ? `; ${moved - arrived} left my bag and did not arrive` : ''}`)
  }
  return st.proceeds > 0 ? { deposited, error: 'no warehouse chest took the emeralds I earned' } : { deposited }
}

// plan a crop sale from observed buyers: fewest crops per emerald first, within the price cap and each offer's uses left, until `want` is earned
function planSale(offers, { want, maxPer }) {
  const lines = []
  let wanted = want, crops = 0, earns = 0
  for (const offer of offers.filter(entry => entry.left > 0 && entry.gives > 0 && entry.per <= maxPer).sort((first, second) => first.per - second.per)) {
    if (wanted <= 0) break
    const times = Math.min(offer.left, Math.ceil(wanted / offer.gives))
    lines.push({ ...offer, times })
    wanted -= times * offer.gives; crops += times * offer.unit; earns += times * offer.gives
  }
  return { lines, crops, earns }
}

// plan the purchase from observed offers: cheapest first, within the demand, each offer's uses left, the price cap and the budget left
function plan(offers, { demand, maxEach, budgetLeft }) {
  const out = []
  let want = demand, cost = 0
  for (const o of offers.filter(x => x.left > 0 && x.price > 0 && x.price <= maxEach).sort((a, b) => a.price - b.price)) {
    if (want <= 0) break
    const k = Math.min(want, o.left, Math.floor((budgetLeft - cost) / o.price))
    if (k <= 0) continue
    out.push({ ...o, times: k })
    want -= k; cost += k * o.price
  }
  return { lines: out, cost, count: demand - want }
}

// st: persisted, updated in place: { prov, carry (emerald holds carried), goods: { item, n }, own (the bot's own items at the start), pending, ledger,
// totals, failures, blocked, history, n }. The bag above `own` is cargo; cargo the bag no longer holds is booked as lost, never made up from `own`.
// source: the warehouse's named chests and protected reserve ({ warehouse, keep }); market: { observe(item), buy(offer, opts), record(deal) }
async function runOrder(io, market, config, st, { book, by, source = {}, save = () => {}, log = () => {}, now = Date.now } = {}) {
  const cfg = normalizeOrder(config)
  initState(st)
  if (st.blocked) return { status: 'blocked', why: st.blocked }
  const prov = openRequest(st, 'start', now)
  const quit = (status, why) => { save(); return { status, why, prov: { ...prov } } }
  if (!cfg.orderChest) return quit('not-configured', 'name the order chest first: "trade order chest X Y Z"')
  if (!cfg.item) return quit('not-configured', cfg.refused || 'name the equipment: "trade order iron_pickaxe 2"')
  if (!cfg.level) return quit('not-configured', 'the order needs a count above 0: "trade order iron_pickaxe 2"')
  if (!cfg.maxEach) return quit('not-configured', 'name the most I may pay for one: "trade order price 10"')
  if (!cfg.budget) return quit('not-configured', 'name the emerald budget for an order: "trade order budget 32"')
  const warehouse = (source.warehouse || []).filter(isPos).filter(p => keyOf(p) !== keyOf(cfg.orderChest))
  if (!warehouse.length) return quit('not-configured', 'the warehouse has no chests to take emeralds from: "warehouse chest X Y Z"')
  const keeps = source.keep || {}
  const crop = cfg.sellCrop
  if (crop && !(keeps[crop] > 0)) return quit('not-configured', `selling ${crop} needs a protected ${crop} reserve first: "warehouse keep ${crop} N"`)
  prov.attempts++
  const request = TRADE + cfg.item
  const t0 = { ...st.totals }
  const ctx = { market, save, log, now }

  const released = book.release(by, 'restart', ownsTradeHold)
  if (released.length) log(`released ${released.length} reservation(s) left from an earlier run`)
  reconcile(io, book, st, ctx)
  const cargo = { emerald: carried(st) + st.proceeds, [cfg.item]: 0 }
  if (st.goods && st.goods.n > 0) cargo[st.goods.item] = (cargo[st.goods.item] || 0) + st.goods.n
  for (const entry of st.carry) if (entry.item !== 'emerald') cargo[entry.item] = (cargo[entry.item] || 0) + entry.n
  if (crop) cargo[crop] = cargo[crop] || 0
  const own = {}
  for (const [item, n] of Object.entries(cargo)) own[item] = Math.max(n ? (st.own && st.own[item]) || 0 : 0, io.count(item) - n)
  st.own = own
  // carried items of an interrupted run that the bag no longer holds above the bot's own are lost: booked now, before anything is earned or
  // taken, so emeralds earned later are never mistaken for them (nor booked as lost proceeds in their place)
  for (const item of new Set(st.carry.map(entry => entry.item))) {
    const missing = carriedOf(st, item) - Math.max(0, io.count(item) - (own[item] || 0))
    if (missing <= 0) continue
    spread(carryOf(st, item), missing, (entry, amount) => book.settle(entry.hold, { lost: amount }))
    st.carry = st.carry.filter(entry => entry.n > 0)
    st.totals.lost += missing
    log(`${missing} carried ${item} are no longer in my bag: booked as lost`)
  }
  save()
  const spareEmeralds = () => Math.min(carried(st), Math.max(0, io.count('emerald') - own.emerald))
  const spareCrop = () => Math.min(carriedOf(st, crop), Math.max(0, io.count(crop) - (own[crop] || 0)))

  const sellCrops = async (want) => {
    io.checkpoint()
    const seen = await market.observeSales(crop)
    if (seen.danger) return { earned: 0, status: 'danger', why: `I stopped because ${seen.danger}` }
    const buyers = seen.offers || []
    const sale = planSale(buyers, { want, maxPer: cfg.sellMax })
    if (!sale.lines.length) {
      const inCap = buyers.filter(offer => offer.per <= cfg.sellMax)
      if (!buyers.length) return { earned: 0, status: 'no-buyer', why: `no villager I can reach buys ${crop} for emeralds${seen.notes && seen.notes.length ? ` (${seen.notes[0]})` : ''}` }
      if (inCap.length) return { earned: 0, status: 'sold-out', why: `every ${crop} buyer is sold out until it restocks at its workstation` }
      return { earned: 0, status: 'over-price', why: `the best ${crop} buyer wants ${Math.min(...buyers.map(offer => offer.per))} for one emerald, over my limit of ${cfg.sellMax}` }
    }
    const smallest = Math.min(...sale.lines.map(line => line.unit))
    const needCrop = Math.max(0, sale.crops - carriedOf(st, crop))
    if (needCrop > 0) await withdraw(io, book, by, st, { item: crop, warehouse, keep: keeps[crop], want: needCrop, minimum: Math.max(1, smallest - carriedOf(st, crop)), request: SALE + crop, save, log })
    if (spareCrop() < smallest) return { earned: 0, status: 'no-crop', why: `the warehouse has too few ${crop} above its reserve of ${keeps[crop]} to sell` }
    let earned = 0, refusal = null
    for (const line of sale.lines) {
      io.checkpoint()
      const maxCrop = spareCrop()
      const times = Math.min(line.times, Math.floor(maxCrop / line.unit))
      if (times <= 0) continue
      st.pending = { kind: 'sell', order: prov.n, villager: line.villager, crop, unit: line.unit, emerald0: io.count('emerald'), crop0: io.count(crop), at: now() }
      save()
      let result = null, booked = null
      try {
        result = await market.sell(line, { crop, times, maxPer: cfg.sellMax, maxCrop })
      } finally {
        booked = reconcile(io, book, st, ctx)
      }
      const gained = booked ? booked.earned : 0
      earned += gained
      if (!gained && result && result.why) refusal = result.why
    }
    const deposit = await depositProceeds(io, st, warehouse, own, save, log)
    if (deposit.error) return { earned, status: 'unreachable', why: deposit.error }
    if (earned >= want) return { earned, status: 'funded', why: `sold ${crop} for ${earned} emeralds` }
    if (sale.earns < want && !refusal) return { earned, status: 'sold-out', why: `sold ${crop} for ${earned} of ${want} emeralds; the ${crop} buyers are sold out until they restock` }
    return { earned, status: 'short', why: `sold ${crop} for ${earned} of ${want} emeralds${refusal ? `: ${refusal}` : ''}` }
  }

  const returnCarry = async () => {
    for (const c of [...st.carry]) await giveBack(io, book, st, c, save, log, (item) => Math.max(0, io.count(item) - (own[item] || 0)))
  }
  const finish = async (status, why, extra = {}) => {
    await returnCarry()
    const t1 = st.totals
    const moved = Object.fromEntries(['taken', 'paid', 'bought', 'delivered', 'returned', 'lost', 'goodsLost', 'sold', 'earned', 'deposited', 'proceedsLost'].map(k => [k, (t1[k] || 0) - (t0[k] || 0)]))
    const at = now()
    const rec = { n: prov.n, reason: prov.reason, attempt: prov.attempts, item: cfg.item, level: cfg.level, requestedAt: prov.requestedAt, finishedAt: at, status, why, ...moved, ...extra }
    if (crop) rec.crop = crop
    if (status === 'stocked') {
      rec.readinessMs = at - prov.requestedAt
      rec.orderPaid = prov.paid; rec.orderBought = prov.bought
      rec.orderSold = prov.sold || 0; rec.orderEarned = prov.earned || 0
      st.failures = 0; st.prov = null
    } else if (moved.bought > 0 || moved.delivered > 0 || moved.deposited > 0) st.failures = 0
    else if (!WAITS.has(status) && ++st.failures >= MAX_FAILS) {
      st.blocked = `${st.failures} runs in a row bought nothing: ${why}`
      rec.status = status = 'blocked'; rec.why = why = st.blocked
    }
    st.history.push(rec); while (st.history.length > KEEP_HISTORY) st.history.shift()
    save()
    return { status, why, record: rec, own }
  }
  const verify = async (fallback) => {
    await returnCarry()
    io.checkpoint()
    if (!(await io.goto(cfg.orderChest, 'order chest'))) return finish('unreachable', 'cannot reach the order chest to verify it')
    const read = await io.readChest(cfg.orderChest)
    if (!read || read.error) return finish('unreachable', `order chest: ${read ? read.error : 'no read'}`)
    const after = tally(read, cfg.item)
    if (after >= cfg.level) return finish('stocked', `the order chest holds ${after}/${cfg.level} ${cfg.item}`, { after })
    return finish(fallback.status, `${cfg.item} ${after}/${cfg.level}: ${fallback.why}`, { after })
  }

  io.checkpoint()
  const d0 = await deliverGoods(io, st, cfg.orderChest, own, save, log)
  if (d0.error) return finish('unreachable', d0.error)
  const early = await depositProceeds(io, st, warehouse, own, save, log)
  if (early.error) return finish('unreachable', early.error)

  io.checkpoint()
  if (!(await io.goto(cfg.orderChest, 'order chest'))) return finish('unreachable', 'cannot reach the order chest')
  const first = await io.readChest(cfg.orderChest)
  if (!first || first.error) return finish('unreachable', `order chest: ${first ? first.error : 'no read'}`)
  const have = tally(first, cfg.item)
  if (have >= cfg.level) return finish('stocked', `the order chest holds ${have}/${cfg.level} ${cfg.item}`, { after: have })
  const demand = Math.min(cfg.level - have, roomFor(first, cfg.item))
  if (demand <= 0) return finish('order-full', 'the order chest has no room')
  const budgetLeft = cfg.budget - prov.paid
  if (budgetLeft < 1) return finish('over-budget', `the order's budget of ${cfg.budget} emeralds is spent; raise it with "trade order budget N"`)

  io.checkpoint()
  const seen = await market.observe(cfg.item)
  if (seen.danger) return finish('danger', `I stopped because ${seen.danger}`)
  const offers = seen.offers || []
  const p = plan(offers, { demand, maxEach: cfg.maxEach, budgetLeft })
  if (!p.lines.length) {
    const inCap = offers.filter(o => o.price <= cfg.maxEach)
    if (!offers.length) return finish('no-seller', `no villager I can reach offers ${cfg.item} for emeralds${seen.notes && seen.notes.length ? ` (${seen.notes[0]})` : ''}`)
    if (inCap.length && inCap.every(o => o.left <= 0)) return finish('sold-out', `every ${cfg.item} offer is sold out until the villager restocks at its workstation`)
    if (inCap.length) return finish('over-budget', `one costs ${Math.min(...inCap.map(o => o.price))} emeralds and ${budgetLeft} of the order's budget is left`)
    return finish('over-price', `the cheapest ${cfg.item} costs ${Math.min(...offers.map(o => o.price))} emeralds, over my limit of ${cfg.maxEach}`)
  }

  const emeraldKeep = keeps.emerald || 0
  const cheapest = Math.min(...p.lines.map(line => line.price))
  const need = Math.max(0, p.cost - spareEmeralds())
  const drawn = need > 0 ? await withdraw(io, book, by, st, { warehouse, keep: emeraldKeep, want: need, request, save, log }) : null
  let sale = null
  if (crop && spareEmeralds() < p.cost) {
    const reserveGap = drawn ? Math.max(0, emeraldKeep - (drawn.kept || 0)) : 0
    sale = await sellCrops(p.cost - spareEmeralds() + reserveGap)
    if (sale.status === 'danger' || sale.status === 'unreachable') return finish(sale.status, sale.why)
    const more = Math.max(0, p.cost - spareEmeralds())
    if (sale.earned > 0 && more > 0) await withdraw(io, book, by, st, { warehouse, keep: emeraldKeep, want: more, request, save, log })
  }
  if (spareEmeralds() < cheapest) {
    const short = `the warehouse has too few free emeralds above its reserve (needed ${p.cost})`
    if (sale && sale.status !== 'funded') return finish(sale.status === 'short' ? 'no-emeralds' : sale.status, `${sale.why}; ${short}`)
    return finish('no-emeralds', short)
  }

  let left = demand, why = null
  for (const line of p.lines) {
    if (left <= 0) break
    io.checkpoint()
    const maxSpend = Math.min(spareEmeralds(), cfg.budget - prov.paid)
    const times = Math.min(left, line.times, Math.floor(maxSpend / line.price))
    if (times <= 0) continue
    st.pending = { order: prov.n, villager: line.villager, item: cfg.item, emerald0: io.count('emerald'), item0: io.count(cfg.item), at: now() }
    save()
    let r = null, got = 0
    try {
      r = await market.buy(line, { item: cfg.item, times, maxEach: cfg.maxEach, maxSpend })
    } finally {
      const b = reconcile(io, book, st, ctx)
      got = b ? b.got : 0
    }
    left -= got
    if (!got && r && r.why) why = r.why
  }

  const d1 = await deliverGoods(io, st, cfg.orderChest, own, save, log)
  if (d1.error) return finish('unreachable', d1.error)
  return verify({ status: 'short', why: why || (sale && sale.status !== 'funded' ? sale.why : 'not every offer went through') })
}

module.exports = { runOrder, normalizeOrder, openRequest, unblock, reconcile, plan, planSale, ownsTradeHold, EQUIPMENT, CROPS, MAX_FAILS, TRADE, SALE }
