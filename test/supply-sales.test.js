// brain/supply crop sales (issue #740, CIV-30): a trade order that starts with no emeralds anywhere earns them by selling the warehouse's surplus
// carrots to a farmer, then buys its equipment. Serial, offline, deterministic. Part 1 drives the pure loop over a fixture world with a real
// reservation book file and a fake clock; part 2 drives the module by chat over the real body skills and the real villager trader.
// Provisional fixture assumptions: a chest slot holds 64 of anything; a farmer trade takes its carrots from the bag and gives one emerald at
// once; a restock is the fixture resetting uses (and, for demand, raising the carrots asked); the farm's harvest is put in the chest by hand.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Vec3 } = require('vec3')
const { runOrder, normalizeOrder, openRequest, planSale, ownsTradeHold } = require('../brain/supply/order')
const { ownsWarehouseHold } = require('../brain/warehouse')
const { W1, W2, ORDER, k, tmpBook, chest, world, botIn, bodySkills, moduleHost } = require('./supply.helpers')

// fixture villagers: sellers { id: { item, price, max, used } } sell one item for emeralds; buyers { id: { crop, unit, max, used } } pay one
// emerald for `unit` crops. Every emerald a buyer pays is counted in `paidOut`, every crop it takes in `cropsIn`.
function bazaar(bag, { sellers = {}, buyers = {} }, { duringSale = null } = {}) {
  const fixture = { received: 0, paidOut: 0, cropsIn: 0, calls: [], records: [] }
  fixture.observe = async (item) => {
    bag.clock += 1000; fixture.calls.push(['observe', item])
    return { offers: Object.entries(sellers).filter(([, seller]) => seller.item === item).map(([id, seller]) => ({ villager: id, index: 0, price: seller.price, left: Math.max(0, seller.max - seller.used) })), notes: [] }
  }
  fixture.observeSales = async (crop) => {
    bag.clock += 1000; fixture.calls.push(['observeSales', crop])
    return { offers: Object.entries(buyers).filter(([, buyer]) => buyer.crop === crop).map(([id, buyer]) => ({ villager: id, index: 0, unit: buyer.unit, gives: 1, per: buyer.unit, left: Math.max(0, buyer.max - buyer.used) })), notes: [] }
  }
  fixture.buy = async (offer, { times, maxEach, maxSpend }) => {
    bag.clock += 1000; fixture.calls.push(['buy', offer.villager, times])
    const seller = sellers[offer.villager]
    if (seller.max - seller.used <= 0) return { traded: 0, why: 'sold out' }
    if (seller.price > maxEach) return { traded: 0, why: 'over the limit' }
    const count = Math.min(times, seller.max - seller.used, Math.floor(maxSpend / seller.price))
    for (let round = 0; round < count; round++) {
      if ((bag.bag.emerald || 0) < seller.price) throw new Error('Not enough item 1 to trade')
      bag.add('emerald', -seller.price); fixture.received += seller.price; bag.add(seller.item, 1); seller.used++
    }
    return { traded: count, price: seller.price }
  }
  fixture.sell = async (offer, { crop, times, maxPer, maxCrop }) => {
    bag.clock += 1000; fixture.calls.push(['sell', offer.villager, times])
    const buyer = buyers[offer.villager]
    if (buyer.max - buyer.used <= 0) return { traded: 0, why: 'its carrot offer is sold out' }
    if (buyer.unit > maxPer) return { traded: 0, why: `it now wants ${buyer.unit} ${crop} for one emerald, over my limit of ${maxPer}` }
    const count = Math.min(times, buyer.max - buyer.used, Math.floor(maxCrop / buyer.unit))
    for (let round = 0; round < count; round++) {
      if ((bag.bag[crop] || 0) < buyer.unit) throw new Error('Not enough item 1 to trade')
      bag.add(crop, -buyer.unit); fixture.cropsIn += buyer.unit; bag.add('emerald', 1); fixture.paidOut += 1; buyer.used++
      if (duringSale) await duringSale(round, bag)
    }
    return { traded: count }
  }
  fixture.record = (deal) => fixture.records.push(deal)
  return fixture
}
const fetchedOf = (bag, item, from = 0) => bag.calls.slice(from).filter(call => call[0] === 'fetch' && call[2] === item).reduce((sum, call) => sum + call[3], 0)
const sales = (st) => st.ledger.filter(deal => deal.kind === 'sell')
const buys = (st) => st.ledger.filter(deal => deal.kind === 'buy')
const sum = (list, key) => list.reduce((total, entry) => total + (entry[key] || 0), 0)
const KEEP = { emerald: 2, carrot: 64 }
const ORDER_CONFIG = { orderChest: ORDER, item: 'iron_pickaxe', level: 2, maxEach: 8, budget: 40, sellCrop: 'carrot', sellMax: 24 }

test('acceptance: with no emerald anywhere, carrot sales above the reserve fund a pickaxe order, and after demand and a farmer restock a second order', async () => {
  const fieldWorld = world([[W1, chest({ carrot: 400 })], [W2, chest({ cobblestone: 64 })], [ORDER, chest()]])
  const { book } = tmpBook()
  const source = { warehouse: [W1, W2], keep: KEEP }
  const bot = botIn(fieldWorld, { bag: { carrot: 10, bread: 5 } })
  const toolsmith = { item: 'iron_pickaxe', price: 6, max: 4, used: 0 }
  const farmer = { crop: 'carrot', unit: 22, max: 16, used: 0 }
  const villagers = bazaar(bot, { sellers: { V1: toolsmith }, buyers: { F1: farmer } })
  const st = {}
  const run = () => runOrder(bot.io, villagers, ORDER_CONFIG, st, { book, by: 'A', source, now: bot.now })
  const emeraldsAnywhere = () => fieldWorld.count(W1, 'emerald') + fieldWorld.count(W2, 'emerald') + (bot.bag.emerald || 0)
  assert.strictEqual(emeraldsAnywhere(), 0, 'zero seeded emeralds')

  openRequest(st, 'start', bot.now)
  const first = await run()
  assert.strictEqual(first.status, 'stocked', first.why)
  assert.deepStrictEqual([first.record.sold, first.record.earned, first.record.deposited, first.record.paid, first.record.bought], [308, 14, 14, 12, 2])
  assert.deepStrictEqual([first.record.orderEarned, first.record.orderSold, first.record.orderPaid], [14, 308, 12])
  assert.deepStrictEqual([fieldWorld.count(ORDER, 'iron_pickaxe'), fieldWorld.count(W1, 'emerald'), fieldWorld.count(W1, 'carrot')], [2, 2, 92], 'sales filled the emerald reserve of 2 first; 64 carrots stay above the reserve')
  assert.deepStrictEqual(bot.bag, { carrot: 10, bread: 5 }, 'the bot\'s own carrots and bread are never sold')
  assert.deepStrictEqual(bot.calls.at(-1), ['read', k(ORDER)], 'the last act is the verification read')
  const firstCalls = villagers.calls.map(call => call[0])
  assert.ok(firstCalls.indexOf('observe') < firstCalls.indexOf('observeSales'), 'no carrot is sold before an equipment offer has been seen')

  fieldWorld.take(ORDER, 'iron_pickaxe', 2)
  fieldWorld.put(W1, 'carrot', 320)
  bot.clock += 60000
  openRequest(st, 'start', bot.now)
  const second = await run()
  assert.strictEqual(second.status, 'sold-out', second.why)
  assert.match(second.why, /carrot buyers are sold out until they restock/)
  assert.deepStrictEqual([second.record.sold, second.record.earned, second.record.paid], [44, 2, 0])
  assert.deepStrictEqual([fieldWorld.count(W1, 'emerald'), st.failures, st.blocked || null], [4, 0, null], 'the 2 earned emeralds wait in the warehouse; a sold-out farmer is a wait, not a failure')

  farmer.used = 0; farmer.unit = 24
  const third = await run()
  assert.strictEqual(third.status, 'stocked', third.why)
  assert.deepStrictEqual([third.record.sold, third.record.earned, third.record.paid, third.record.orderEarned, third.record.orderPaid, third.record.attempt], [240, 10, 12, 12, 12, 2])
  assert.deepStrictEqual([fieldWorld.count(ORDER, 'iron_pickaxe'), fieldWorld.count(W1, 'emerald'), fieldWorld.count(W1, 'carrot')], [2, 2, 128])

  assert.strictEqual(villagers.paidOut, 26, 'every emerald came from the farmer')
  assert.strictEqual(sum(sales(st), 'earned'), 26, 'the ledger booked each earned emerald once')
  assert.strictEqual(st.totals.deposited, 26, 'every earned emerald reached the warehouse chest')
  assert.deepStrictEqual([sum(buys(st), 'paid'), villagers.received], [24, 24], 'the toolsmith received exactly what the ledger paid')
  assert.strictEqual(emeraldsAnywhere(), villagers.paidOut - villagers.received, 'warehouse emeralds = earned - paid')
  assert.deepStrictEqual([sum(sales(st), 'sold'), villagers.cropsIn, 400 + 320 - fieldWorld.count(W1, 'carrot')], [592, 592, 592], 'ledger, farmer and warehouse agree on the carrots sold')
  const carrotHolds = book.holds().filter(hold => hold.item === 'carrot')
  assert.strictEqual(sum(carrotHolds, 'delivered'), 592, 'the book settled every sold carrot once')
  assert.ok(carrotHolds.every(hold => hold.request === 'trade:sell:carrot' && ownsTradeHold(hold) && !ownsWarehouseHold(hold)), 'sale holds belong to the trade order, never to the warehouse job')
  assert.deepStrictEqual(book.active(), [], 'every reservation settled')
  assert.deepStrictEqual(villagers.records.map(deal => [deal.kind, deal.times, deal.emeralds]), [['sell', 14, 14], ['buy', 2, 12], ['sell', 2, 2], ['sell', 10, 10], ['buy', 2, 12]], 'every deal also goes into the villager ledger')
  assert.deepStrictEqual(bot.bag, { carrot: 10, bread: 5 })
  assert.deepStrictEqual(fieldWorld.count(W2, 'cobblestone'), 64)
})

test('limits: a buyer over the carrots-per-emerald cap, carrots at the reserve and a missing reserve all stop before a carrot leaves the warehouse; the bot\'s own carrots stay', async () => {
  const setup = (carrots, farmerUnit, bag = { carrot: 40 }) => {
    const fieldWorld = world([[W1, chest({ carrot: carrots })], [ORDER, chest()]])
    const { book } = tmpBook()
    const bot = botIn(fieldWorld, { bag })
    const villagers = bazaar(bot, { sellers: { V1: { item: 'iron_pickaxe', price: 6, max: 4, used: 0 } }, buyers: { F1: { crop: 'carrot', unit: farmerUnit, max: 16, used: 0 } } })
    return { fieldWorld, book, bot, villagers, st: {} }
  }
  {
    const { fieldWorld, book, bot, villagers, st } = setup(400, 25)
    const result = await runOrder(bot.io, villagers, ORDER_CONFIG, st, { book, by: 'A', source: { warehouse: [W1], keep: KEEP }, now: bot.now })
    assert.strictEqual(result.status, 'over-price')
    assert.match(result.why, /best carrot buyer wants 25 for one emerald, over my limit of 24/)
    assert.deepStrictEqual([fetchedOf(bot, 'carrot'), fieldWorld.count(W1, 'carrot'), villagers.calls.filter(call => call[0] === 'sell').length], [0, 400, 0])
    assert.strictEqual(st.failures, 1, 'a price over the cap needs Walter: it counts toward the block')
  }
  {
    const { fieldWorld, book, bot, villagers, st } = setup(80, 22)
    const result = await runOrder(bot.io, villagers, ORDER_CONFIG, st, { book, by: 'A', source: { warehouse: [W1], keep: KEEP }, now: bot.now })
    assert.strictEqual(result.status, 'no-crop')
    assert.match(result.why, /too few carrot above its reserve of 64/)
    assert.deepStrictEqual([fetchedOf(bot, 'carrot'), fieldWorld.count(W1, 'carrot'), bot.bag.carrot], [0, 80, 40], '16 spare carrots cannot pay one trade of 22: none are taken, and the bot\'s own 40 are never sold')
    assert.deepStrictEqual(book.holds().filter(hold => hold.item === 'carrot').map(hold => [hold.state, hold.why]), [['closed', 'too-few']])
  }
  {
    const { book, bot, villagers, st } = setup(400, 22)
    const result = await runOrder(bot.io, villagers, ORDER_CONFIG, st, { book, by: 'A', source: { warehouse: [W1], keep: { emerald: 2 } }, now: bot.now })
    assert.strictEqual(result.status, 'not-configured')
    assert.match(result.why, /needs a protected carrot reserve first: "warehouse keep carrot N"/)
    assert.deepStrictEqual([bot.calls, villagers.calls], [[], []])
  }
  {
    const { book, bot, villagers, st } = setup(400, 22)
    const result = await runOrder(bot.io, villagers, { ...ORDER_CONFIG, sellCrop: null }, st, { book, by: 'A', source: { warehouse: [W1], keep: KEEP }, now: bot.now })
    assert.strictEqual(result.status, 'no-emeralds', 'without the opt-in no crop is sold')
    assert.ok(!villagers.calls.some(call => call[0] === 'observeSales'))
  }
  assert.deepStrictEqual([normalizeOrder({ sellCrop: 'carrot', sellMax: 24 }).sellCrop, normalizeOrder({ sellCrop: 'diamond', sellMax: 24 }).sellCrop, normalizeOrder({ sellCrop: 'carrot' }).sellCrop], ['carrot', null, null])
  assert.deepStrictEqual(planSale([{ villager: 'a', unit: 26, gives: 1, per: 26, left: 9 }, { villager: 'b', unit: 22, gives: 1, per: 22, left: 3 }, { villager: 'c', unit: 20, gives: 1, per: 20, left: 0 }, { villager: 'd', unit: 24, gives: 1, per: 24, left: 9 }], { want: 5, maxPer: 24 }),
    { lines: [{ villager: 'b', unit: 22, gives: 1, per: 22, left: 3, times: 3 }, { villager: 'd', unit: 24, gives: 1, per: 24, left: 9, times: 2 }], crops: 114, earns: 5 })
})

for (const lost of [0, 1]) test(`interrupted after the sale${lost ? ', one earned emerald lost while paused' : ''}: the proceeds are deposited first and no carrot is sold twice`, async () => {
  const fieldWorld = world([[W1, chest({ carrot: 400 })], [ORDER, chest()]])
  const { book } = tmpBook()
  let sold = false
  const bot = botIn(fieldWorld, { bag: { carrot: 10 }, abortAt: () => sold })
  const farmer = { crop: 'carrot', unit: 22, max: 16, used: 0 }
  const villagers = bazaar(bot, { sellers: { V1: { item: 'iron_pickaxe', price: 6, max: 4, used: 0 } }, buyers: { F1: farmer } }, { duringSale: async () => { sold = true } })
  const st = {}
  const run = () => runOrder(bot.io, villagers, ORDER_CONFIG, st, { book, by: 'A', source: { warehouse: [W1], keep: KEEP }, now: bot.now })
  openRequest(st, 'start', bot.now)
  await assert.rejects(run(), /aborted/)
  assert.deepStrictEqual([st.proceeds, st.pending, bot.bag.emerald, farmer.used], [14, null, 14, 14], 'the sale was booked before the stop')
  bot.add('emerald', -lost)
  const result = await run()
  assert.strictEqual(result.status, 'stocked', result.why)
  assert.deepStrictEqual([result.record.proceedsLost, result.record.deposited, result.record.earned], [lost, 14, lost], lost ? '13 carried proceeds deposited first, then one more emerald earned and deposited' : 'the 14 carried proceeds deposited first')
  assert.strictEqual(farmer.used, 14 + lost, lost ? 'one more trade replaces the lost emerald' : 'no second sale')
  assert.deepStrictEqual([sum(sales(st), 'sold'), villagers.cropsIn, 400 - fieldWorld.count(W1, 'carrot')], [308 + 22 * lost, 308 + 22 * lost, 308 + 22 * lost])
  assert.deepStrictEqual([fieldWorld.count(ORDER, 'iron_pickaxe'), fieldWorld.count(W1, 'emerald'), villagers.received], [2, 2, 12])
  assert.deepStrictEqual(bot.bag, { carrot: 10 }, 'the bot keeps its own carrots and never counts the earned emeralds as its own')
  assert.deepStrictEqual(book.active(), [])
})

test('a crash inside the farmer\'s trade window: the saved pending sale is booked once at the next start, and the carried carrots are sold before new ones are taken', async () => {
  const fieldWorld = world([[W1, chest({ carrot: 400 })], [ORDER, chest()]])
  const { book, file } = tmpBook()
  const st = {}
  let crash = null
  const bot = botIn(fieldWorld, { bag: { carrot: 10 } })
  const farmer = { crop: 'carrot', unit: 22, max: 16, used: 0 }
  const villagers = bazaar(bot, { sellers: { V1: { item: 'iron_pickaxe', price: 6, max: 4, used: 0 } }, buyers: { F1: farmer } }, {
    duringSale: async (round) => {
      if (round !== 0 || crash) return
      crash = { st: JSON.parse(JSON.stringify(st)), book: fs.readFileSync(file, 'utf8') }
      const error = new Error('process died'); error.name = 'AbortError'; throw error
    }
  })
  const run = (state) => runOrder(bot.io, villagers, ORDER_CONFIG, state, { book, by: 'A', source: { warehouse: [W1], keep: KEEP }, now: bot.now })
  openRequest(st, 'start', bot.now)
  await assert.rejects(run(st), /process died/)
  fs.writeFileSync(file, crash.book)
  const after = crash.st
  assert.ok(after.pending && after.pending.kind === 'sell' && after.pending.crop0 === 318, 'the pending sale was on disk before the window traded')
  assert.deepStrictEqual([bot.bag.carrot, bot.bag.emerald, fieldWorld.count(W1, 'carrot')], [296, 1, 92])
  const mark = bot.calls.length
  const result = await run(after)
  assert.strictEqual(result.status, 'stocked', result.why)
  assert.strictEqual(fetchedOf(bot, 'carrot', mark), 0, 'the 286 carried carrots paid for the rest: none were taken again')
  assert.deepStrictEqual(sales(after).map(deal => [deal.sold, deal.earned]), [[22, 1], [286, 13]], 'the crashed trade is booked exactly once')
  assert.deepStrictEqual([farmer.used, villagers.paidOut, sum(sales(after), 'earned'), after.totals.deposited], [14, 14, 14, 14])
  assert.deepStrictEqual([fieldWorld.count(ORDER, 'iron_pickaxe'), fieldWorld.count(W1, 'emerald'), fieldWorld.count(W1, 'carrot')], [2, 2, 92])
  assert.strictEqual(sum(book.holds().filter(hold => hold.item === 'carrot'), 'delivered'), 308)
  assert.deepStrictEqual(bot.bag, { carrot: 10 })
})

test('partial harvests: earning runs that bank emeralds but stay short of one pickaxe are progress, not failures; the third harvest buys it', async () => {
  const fieldWorld = world([[W1, chest({ carrot: 64 })], [ORDER, chest()]])
  const { book } = tmpBook()
  const bot = botIn(fieldWorld, { bag: { carrot: 10 } })
  const farmer = { crop: 'carrot', unit: 22, max: 64, used: 0 }
  const villagers = bazaar(bot, { sellers: { V1: { item: 'iron_pickaxe', price: 6, max: 4, used: 0 } }, buyers: { F1: farmer } })
  const st = {}
  const run = () => runOrder(bot.io, villagers, { ...ORDER_CONFIG, level: 1 }, st, { book, by: 'A', source: { warehouse: [W1], keep: KEEP }, now: bot.now })
  const results = []
  for (let harvest = 1; harvest <= 3; harvest++) {
    fieldWorld.put(W1, 'carrot', 66)                  // one small harvest banked above the 64-carrot reserve: three trades of 22
    results.push(await run())
    if (harvest < 3) {
      assert.strictEqual(results.at(-1).status, 'no-emeralds', results.at(-1).why)
      assert.deepStrictEqual([results.at(-1).record.deposited, st.failures, st.blocked || null], [3, 0, null], `harvest ${harvest}: 3 emeralds banked is progress, the order is not blocked`)
    }
  }
  assert.deepStrictEqual(results.map(result => fieldWorld && result.record.earned), [3, 3, 2])
  assert.deepStrictEqual(results.map(result => [result.status, result.record.paid, result.record.bought]), [['no-emeralds', 0, 0], ['no-emeralds', 0, 0], ['stocked', 6, 1]])
  assert.deepStrictEqual([fieldWorld.count(ORDER, 'iron_pickaxe'), fieldWorld.count(W1, 'emerald'), fieldWorld.count(W1, 'carrot')], [1, 2, 64 + 22], 'the emerald reserve is full again and 64 carrots stay')
  assert.deepStrictEqual([villagers.paidOut, villagers.received, st.totals.deposited], [8, 6, 8])
  assert.deepStrictEqual(bot.bag, { carrot: 10 }, 'the bot\'s own carrots are never sold')
  assert.deepStrictEqual(book.active(), [])
})

test('emeralds carried from an interrupted run and lost meanwhile do not stop the next run from withdrawing what it earns', async () => {
  const fieldWorld = world([[W1, chest({ carrot: 400 })], [ORDER, chest()]])
  const { book } = tmpBook()
  const st = {}
  const bot = botIn(fieldWorld, { bag: { carrot: 10 }, abortAt: () => st.carry.some(entry => entry.item === 'emerald') })
  const farmer = { crop: 'carrot', unit: 22, max: 64, used: 0 }
  const villagers = bazaar(bot, { sellers: { V1: { item: 'iron_pickaxe', price: 6, max: 4, used: 0 } }, buyers: { F1: farmer } })
  const run = () => runOrder(bot.io, villagers, { ...ORDER_CONFIG, level: 1 }, st, { book, by: 'A', source: { warehouse: [W1], keep: KEEP }, now: bot.now })
  openRequest(st, 'start', bot.now)
  await assert.rejects(run(), /aborted/)
  assert.deepStrictEqual([bot.bag.emerald, st.carry.filter(entry => entry.item === 'emerald').reduce((total, entry) => total + entry.n, 0), fieldWorld.count(W1, 'emerald')], [6, 6, 2], 'stopped holding the 6 emeralds it withdrew for the pickaxe')
  bot.add('emerald', -6)                              // the carried emeralds are gone (a death while paused)
  const result = await run()
  assert.strictEqual(result.status, 'stocked', result.why)
  assert.deepStrictEqual([result.record.lost, result.record.earned, result.record.deposited, result.record.proceedsLost, result.record.paid], [6, 6, 6, 0, 6], 'the 6 missing emeralds are booked lost first; the 6 earned are banked, withdrawn and paid, never mistaken for the lost ones')
  const emeraldHolds = book.holds().filter(hold => hold.item === 'emerald')
  assert.deepStrictEqual(emeraldHolds.map(hold => [hold.taken, hold.delivered, hold.lost, hold.why]), [[6, 0, 6, 'lost'], [6, 6, 0, 'delivered']], 'the book says which emeralds were lost and which paid the toolsmith')
  assert.deepStrictEqual([fieldWorld.count(ORDER, 'iron_pickaxe'), fieldWorld.count(W1, 'emerald'), villagers.received, villagers.paidOut], [1, 2, 6, 14])
  assert.deepStrictEqual([st.carry, bot.bag], [[], { carrot: 10 }])
  assert.deepStrictEqual(book.active(), [])
})

// ---- part 2: the module by chat, over the real body skills and the real villager trader ----
const { rig } = require('./treefarm.helpers')
const los = require('../brain/los')

function addVillager(bot, { id, at, profession, trades }) {
  bot.entities[id] = { id, name: 'villager', position: new Vec3(...at), height: 1.95, metadata: [{ villagerType: 'plains', villagerProfession: profession, level: 2 }], trades }
  bot.windows = bot.windows || []
  bot.openVillager = async (entity) => {
    const eye = bot.entity.position.offset(0, 1.62, 0), middle = entity.position.offset(0, entity.height / 2, 0)
    if (eye.distanceTo(middle) > 3.6) throw new Error('too far to open the trade window')
    if (!los.canSee(bot, entity)) throw new Error('NO LINE OF SIGHT')
    const win = {
      trades: entity.trades,
      close() { this.closed = true },
      async trade(index, count) {
        const offer = entity.trades[index]
        if (offer.tradeDisabled) throw new Error('trade blocked')
        for (let round = 0; round < count; round++) {
          if (bot.count(offer.inputItem1.name) < offer.realPrice) throw new Error('Not enough item 1 to trade')
          bot.take(offer.inputItem1.name, offer.realPrice); bot.give(offer.outputItem.name, offer.outputItem.count); offer.nbTradeUses++
          if (offer.nbTradeUses >= offer.maximumNbTradeUses) offer.tradeDisabled = true
        }
        bot.actions.push(['trade', entity.id, index, count])
      }
    }
    bot.windows.push(win)
    return win
  }
  return bot.entities[id]
}
const offer = (input, price, output, max) => ({ inputItem1: { name: input, count: price }, realPrice: price, outputItem: { name: output, count: 1, enchants: [] }, hasItem2: false, inputItem2: null, tradeDisabled: false, nbTradeUses: 0, maximumNbTradeUses: max })

test('module: Walter opts in to carrot sales by chat; with no emeralds anywhere the bot sells warehouse carrots to a farmer in view, banks the emeralds and buys the order twice', async () => {
  const WAREHOUSE = [4, 64, 4], BOX = [8, 64, 4]
  const harness = rig({ pos: [6.5, 64, 6.5], inv: { carrot: 10 }, storage: false, depositStub: false })
  const { bot } = harness
  const previousRegistry = process.env.BOT_REGISTRY
  try {
    bot.addChest(...WAREHOUSE, 54, { carrot: 400 })
    bot.addChest(...BOX, 27, {})
    addVillager(bot, { id: 77, at: [12.5, 64, 4.5], profession: 13, trades: [offer('emerald', 6, 'iron_pickaxe', 4)] })
    const farmer = addVillager(bot, { id: 78, at: [12.5, 64, 9.5], profession: 5, trades: [offer('carrot', 22, 'emerald', 16)] })
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-sales-'))
    process.env.BOT_REGISTRY = path.join(dir, 'no-registry.json')
    bot._ap = { S: bodySkills(bot, dir) }
    const host = moduleHost(bot, dir)
    const mods = { villagers: require('../brain/villagers')(host.api), warehouse: require('../brain/warehouse')(host.api), supply: require('../brain/supply')(host.api) }
    host.chat(`warehouse chest ${WAREHOUSE.join(' ')}`)
    host.chat('warehouse keep emerald 2')
    host.chat(`trade order chest ${BOX.join(' ')}`)
    host.chat('trade order iron_pickaxe 2')
    host.chat('trade order price 8')
    host.chat('trade order budget 40')
    assert.match(host.chat('trade order earn carrot 24', 'Stranger'), /Only OGWO can set or start a trade order/)
    assert.match(host.chat('trade order earn diamond 3'), /only sell farm crops/)
    assert.match(host.chat('trade order earn carrot'), /Name the most carrot I may give for one emerald/)
    assert.match(host.chat('trade order earn carrot 24'), /sell its spare carrot, above "warehouse keep carrot", at most 24 for one emerald/)
    host.chat('trade order start')
    assert.match(await host.runQueued(), /^Trade order not-configured: selling carrot needs a protected carrot reserve first/)
    host.chat('warehouse keep carrot 64')
    assert.match(host.chat('trade order start'), /short of emeralds I sell spare carrot, at most 24 for one/)
    assert.match(await host.runQueued(), /^Trade order stocked in 3m 0s: 2 iron_pickaxe in the chest, 12 emeralds paid for 2; 14 earned for 308 carrot\.$/, 'readiness counts from the first request, the refused try included')
    assert.deepStrictEqual(bot.chestItems(...BOX), { iron_pickaxe: 2 })
    assert.deepStrictEqual(bot.chestItems(...WAREHOUSE), { carrot: 92, emerald: 2 })
    assert.deepStrictEqual([bot.count('carrot'), bot.count('emerald')], [10, 0], 'the bot keeps its own carrots and holds no order emeralds')
    assert.deepStrictEqual(bot.actions.filter(action => action[0] === 'trade'), [['trade', 78, 0, 14], ['trade', 77, 0, 2]], 'the farmer was paid in carrots before the toolsmith was paid in emeralds')
    assert.ok(bot.windows.every(win => win.closed), 'every trade window was closed')

    const { mcData } = require('./mock-bot')
    const win = await bot.openContainer(bot.blockAt(new Vec3(...BOX)))
    await win.withdraw(mcData.itemsByName.iron_pickaxe.id, null, 2); bot.take('iron_pickaxe', 2)
    win.close()
    bot.entity.position = new Vec3(5.5, 64, 5.5)
    const boxWin = await bot.openContainer(bot.blockAt(new Vec3(...WAREHOUSE)))
    bot.give('carrot', 320); await boxWin.deposit(mcData.itemsByName.carrot.id, null, 320)
    boxWin.close()
    farmer.trades[0].nbTradeUses = 0; farmer.trades[0].tradeDisabled = false
    host.chat('trade order start')
    assert.match(await host.runQueued(), /^Trade order stocked in 1m 30s: 2 iron_pickaxe in the chest, 12 emeralds paid for 2; 12 earned for 264 carrot\.$/)
    assert.deepStrictEqual(bot.chestItems(...WAREHOUSE), { carrot: 92 + 320 - 264, emerald: 2 })
    const ledger = mods.villagers.state.ledger
    assert.deepStrictEqual(ledger.map(deal => [deal.kind, deal.emeralds]), [['sell', 14], ['buy', 12], ['sell', 12], ['buy', 12]], 'the villager ledger holds every sale and purchase once')
    assert.deepStrictEqual([mods.villagers.state.totals.earned, mods.villagers.state.totals.spent], [26, 24])
    assert.deepStrictEqual(mods.supply.book.active(), [], 'every reservation settled')
    assert.match(host.chat('trade order status', 'Stranger'), /selling carrot at most 24 for one; last stocked/)
    assert.match(host.chat('trade order earn off'), /will not sell crops/)
    const records = bot._ap.S.contract.history().filter(entry => entry.skill === 'fetch' || entry.skill === 'store')
    assert.ok(records.length > 0 && records.every(entry => entry.status === 'success' && entry.verified === 'checked'), JSON.stringify(records.find(entry => entry.status !== 'success' || entry.verified !== 'checked')))
  } finally {
    if (previousRegistry === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = previousRegistry
    harness.stop(); try { bot.emit('end') } catch {}
  }
})

test('through brain/index.js: "trade order earn carrot N" reaches the trade order, not the villagers\' "sell carrots", and sells nothing by itself', async () => {
  const attachBrain = require('../brain')
  const harness = rig({ storage: false, depositStub: false, inv: { carrot: 40 } })
  const said = []
  const brain = attachBrain({
    bot: harness.bot, say: (text) => said.push(text), goals: harness.bot.goals, tryGoto: harness.bot.tryGoto, stopNav() {}, navigateRaw() {}, navActive: () => false, handleCommand: () => false,
    farm: { isBusy: () => false, stop() {}, async harvest() {}, async storeCrops() {} }, excavation: { isRunning: () => false, stop() {} }, routines: { farm: false, lastFarmRun: 0 }, saveRoutines() {},
    jobs: { async bedRoutine() {} }, dir: harness.dir, stateDir: path.join(harness.dir, 'state'), idleAfterMs: 30,
    moduleEntries: ['villagers', 'charcoal', 'warehouse', 'supply'].map(name => ({ name, path: path.join(__dirname, '..', 'brain', name, 'index.js') }))
  })
  try {
    const route = (text) => brain.route('OGWO', text, { handleCommand: () => false })
    route('trade order earn carrot 24')
    assert.match(said.at(-1), /sell its spare carrot, above "warehouse keep carrot", at most 24 for one emerald/, said.join(' | '))
    route('trade order status')
    assert.match(said.at(-1), /selling carrot at most 24 for one/)
    assert.ok(brain.scheduler.idle(), 'nothing queued: no villager sale started')
    assert.strictEqual(harness.bot.count('carrot'), 40)
  } finally { brain.stop(); harness.stop(); try { harness.bot.emit('end') } catch {} }
})
