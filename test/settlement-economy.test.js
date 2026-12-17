// The settlement economy as one closed loop in one offline world (#725; CIV-11 #727, CIV-13 #733, CIV-23 #738, CIV-30 #740). Nothing is put in
// by hand between stages: the carrots a real food plot grows are banked in its chest, moved into the warehouse by the real restock loop, sold
// to a farmer by the real trade order (which starts with no emerald anywhere), and the emeralds buy an iron pickaxe from a toolsmith; the real
// kit loop then packs an expedition kit from the warehouse and the order chest. A lost kit is replaced the same way from the next harvests.
// Real job code throughout: brain/foodplot/engine.js, brain/warehouse/restock.js, brain/supply/order.js over brain/supply/market.js and the
// real villager trader (brain/villagers), brain/kits/kit.js; every chest move goes through the real body skills (S.fetch, S.store and the
// skill contract) via the charcoal io, and every reservation through one real book file (brain/warehouse/book.js openBook).
// Supplied once, before anything runs (a human's preparation, not the settlement's output): the plot chamber with its chest, 12 carrots, 64
// dirt, a hoe and a water bucket (as test/foodplot.test.js); 64 torches and 128 cobblestone in the second warehouse chest; the bot's own
// bread, torches and cobblestone; a farmer and a toolsmith with their offers.
// Provisional fixture assumptions: ripening is grow() (every planted carrot ripe, 3 carrots a plant); walking is a move to a free cell in reach
// and in view (line of sight is enforced for chests, crops and trade windows); a trade window applies a trade at once; a villager restock is
// the fixture resetting uses (and raising the carrots the farmer asks); a lost expedition is the kit chest emptied by the test. The driver
// starts a job when its input is there (the order once the warehouse holds a sale above its reserve, the kit once the order chest holds a
// pickaxe), as a coordinator would; it never moves an item itself.
// What is checked after every cycle: no withdrawal below the protected reserve, no job holding cargo or a reservation, the bot's own bread,
// torches, cobblestone and the plot's seeds untouched by the other jobs, the order's ledger equal to what crossed the villagers' counters,
// and a census of every item (chests + bag = supplied + grown + bought - sold - lost). Then: the chain stopped mid-job while carrying each
// kind of cargo and crashed inside a trade window, and five copies of the production code with one rule weakened, each caught.
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const Module = require('module')
const { Vec3 } = require('vec3')
const H = require('./foodplot.helpers')
const { bodySkills, moduleHost } = require('./supply.helpers')
const los = require('../brain/los')
const { makeIo } = require('../brain/charcoal')
const makeMarket = require('../brain/supply/market')
const { runRestock } = require('../brain/warehouse/restock')
const KITS = require('../brain/kits/kit')

const REAL = { order: require('../brain/supply/order'), book: require('../brain/warehouse/book') }
const PLOT = [-2, 60, 4], W1 = [11, 60, 0], W2 = [11, 60, 2], ORDER = [11, 60, 6], KIT = [11, 60, 8]
const CHESTS = { PLOT, W1, W2, ORDER, KIT }
const KEEP = { carrot: 32, emerald: 2 }
const ORDER_CFG = { orderChest: ORDER, item: 'iron_pickaxe', level: 1, maxEach: 8, budget: 16, sellCrop: 'carrot', sellMax: 24 }
const KIT_CFG = { kitChest: KIT, loadout: [{ item: 'carrot', count: 16 }, { item: 'iron_pickaxe', count: 1 }, { item: 'torch', count: 32 }, { item: 'cobblestone', count: 64 }] }
const OWN = { bread: 5, torch: 4, cobblestone: 10 }
const SUPPLIED = { carrot: 12, emerald: 0, iron_pickaxe: 0, torch: 64 + OWN.torch, cobblestone: 128 + OWN.cobblestone, bread: OWN.bread }
const ITEMS = Object.keys(SUPPLIED)
const FARMER = 900078, TOOLSMITH = 900077                       // far above the ids the mock gives item drops (1, 2, 3...)
const MAX_CYCLES = 14
const key = (p) => p.join(',')
const abortError = (why) => { const error = new Error(`aborted: ${why}`); error.name = 'AbortError'; return error }

// a copy of a production module with one line changed: the mutation checks below prove the census and the guards catch a weakened rule
function mutant(rel, from, to) {
  const file = require.resolve(rel)
  const source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  assert.ok(source.includes(from), `the mutation target is still in ${rel}: ${from}`)
  const copy = new Module(file, module)
  copy.filename = file
  copy.paths = Module._nodeModulePaths(path.dirname(file))
  copy._compile(source.replace(from, to), file)
  return copy.exports
}

// a villager whose trade window applies each trade at once; every item that crosses the counter is counted on the villager's side
function addVillager(bot, flows, { id, at, profession, trades }) {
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
          flows.in[offer.inputItem1.name] = (flows.in[offer.inputItem1.name] || 0) + offer.realPrice
          flows.out[offer.outputItem.name] = (flows.out[offer.outputItem.name] || 0) + offer.outputItem.count
          flows.trades.push([entity.id, offer.inputItem1.name, offer.realPrice, offer.outputItem.name])
          if (offer.maximumNbTradeUses <= offer.nbTradeUses) offer.tradeDisabled = true
          if (flows.onTrade) await flows.onTrade(entity.id, round)
        }
      }
    }
    bot.windows.push(win)
    return win
  }
  return bot.entities[id]
}
const offer = (input, price, output, max) => ({ inputItem1: { name: input, count: price }, realPrice: price, outputItem: { name: output, count: 1, enchants: [] }, hasItem2: false, inputItem2: null, tradeDisabled: false, nbTradeUses: 0, maximumNbTradeUses: max })

// the whole settlement: one mock world, one bag, one book file, one state file for the jobs
function settlement({ order = REAL.order, bookLib = REAL.book } = {}) {
  const r = H.rig({ inv: { carrot: 12, dirt: 64, iron_hoe: 1, water_bucket: 1, ...OWN } })
  const { bot } = r
  assert.ok(r.engine.define(H.ZONE).ok)
  r.engine.setChest(...PLOT)
  for (const chest of [W1, ORDER]) bot.addChest(...chest, 27, {})
  const kitBox = bot.addChest(...KIT, 27, {})
  bot.addChest(...W2, 27, { torch: 64, cobblestone: 128 })
  const flows = { in: {}, out: {}, trades: [], drops: 0, expedition: {}, lost: {}, onTrade: null }
  const addDrop = bot.addItemEntity
  bot.addItemEntity = (x, y, z, name, count = 1) => { if (name === 'carrot') flows.drops += count; return addDrop(x, y, z, name, count) }

  const S = bodySkills(bot, r.dir)
  const host = moduleHost(bot, r.dir)
  require('../brain/villagers')(host.api)
  const toolsmith = addVillager(bot, flows, { id: TOOLSMITH, at: [9.5, 60, -2.5], profession: 13, trades: [offer('emerald', 6, 'iron_pickaxe', 3)] })
  const farmer = addVillager(bot, flows, { id: FARMER, at: [5.5, 60, -2.5], profession: 5, trades: [offer('carrot', 22, 'emerald', 16)] })
  const bookFile = path.join(r.dir, 'shared', 'warehouse-book.json')
  const book = bookLib.openBook(bookFile)
  const stateFile = path.join(r.dir, 'jobs.json')
  let jobs = { transfer: {}, order: {}, kit: {} }
  const save = () => fs.writeFileSync(stateFile, JSON.stringify(jobs))
  const logs = []
  const log = (line) => logs.push(line)
  let clock = 1e9
  const now = () => clock
  const ctx = { state: {}, resumed: false, aborted: false, progress() {}, onAbort: () => () => {}, sleep: async () => {}, checkpoint() {} }
  const io = () => makeIo({ bot, S, ctx })
  const by = bot.username
  const chest = (pos, item) => bot.chestItems(...pos)[item] || 0
  const warehouse = (item) => chest(W1, item) + chest(W2, item)

  // the protected reserve is never drawn from: every withdrawal from a warehouse chest is checked the moment it happens
  const breaches = []
  const open = bot.openContainer
  bot.openContainer = async (block) => {
    const win = await open(block)
    const at = key([block.position.x, block.position.y, block.position.z])
    if (at !== key(W1) && at !== key(W2)) return win
    const withdraw = win.withdraw
    win.withdraw = async (type, meta, count) => {
      const before = Object.fromEntries(Object.keys(KEEP).map(item => [item, warehouse(item)]))
      await withdraw.call(win, type, meta, count)
      for (const [item, keep] of Object.entries(KEEP)) if (warehouse(item) < before[item] && warehouse(item) < keep) breaches.push(`${item} ${warehouse(item)} < keep ${keep} after a withdrawal from ${at}`)
    }
    return win
  }

  // ---- the jobs, each the real loop over the real io; the driver only decides when each one starts ----
  const sum = (list, field) => list.reduce((total, entry) => total + (entry[field] || 0), 0)
  const deals = (kind) => (jobs.order.ledger || []).filter(deal => deal.kind === kind)
  const runs = { farm: [], transfer: [], order: [], kit: [] }
  const interruptions = []
  // planned stops, in order: { name, when(), crash?, paused?() }. A stop is a user stop at the job's next checkpoint; a crash kills the process
  // inside a villager's trade window, after the trade and before anything is booked or saved
  const triggers = []
  let crashed = null
  ctx.checkpoint = () => {
    const next = triggers[0]
    if (next && !next.crash && next.when()) { triggers.shift(); interruptions.push({ name: next.name, trigger: next }); throw abortError(next.name) }
  }
  flows.onTrade = async (id, round) => {
    const next = triggers[0]
    if (!next || !next.crash || !next.when(id, round)) return
    triggers.shift()
    crashed = { trigger: next, jobs: fs.readFileSync(stateFile, 'utf8'), book: fs.readFileSync(bookFile, 'utf8') }
    throw new Error('process died')
  }
  // an interrupted job is resumed (the next start of the same job); after a crash the job state and the book are what the disk held at the
  // moment the process died
  async function resumable(name, fn) {
    for (let attempt = 0; ; attempt++) {
      try { return await S.withCtx(ctx, fn) } catch (error) {
        if (crashed) {
          jobs = JSON.parse(crashed.jobs); fs.writeFileSync(bookFile, crashed.book)
          interruptions.push({ name: crashed.trigger.name, crash: true, trigger: crashed.trigger }); crashed = null
        } else if (error.name !== 'AbortError') throw error
        const stop = interruptions.at(-1)
        stop.job = name
        if (stop.trigger.paused) await stop.trigger.paused()
        for (const item of Object.keys(OWN)) assert.ok(bot.count(item) >= OWN[item], `${name} was stopped holding fewer of the bot's own ${item}`)
        assert.ok(attempt < 6, `${name} was stopped too often`)
      }
    }
  }
  // no phantom trade: what the order's ledger booked is exactly what crossed the villagers' counters; every earned emerald reached the warehouse
  function checkOrderBooks() {
    assert.strictEqual(sum(deals('sell'), 'sold'), flows.in.carrot || 0, 'carrots booked sold = carrots the farmer took')
    assert.strictEqual(sum(deals('sell'), 'earned'), flows.out.emerald || 0, 'emeralds booked earned = emeralds the farmer paid')
    assert.strictEqual(sum(deals('buy'), 'paid'), flows.in.emerald || 0, 'emeralds booked paid = emeralds the toolsmith took')
    assert.strictEqual(sum(deals('buy'), 'got'), flows.out.iron_pickaxe || 0, 'pickaxes booked bought = pickaxes the toolsmith gave')
    const totals = jobs.order.totals
    assert.deepStrictEqual([totals.deposited, totals.proceedsLost, totals.goodsLost, jobs.order.proceeds], [totals.earned, 0, 0, 0], 'every earned emerald was deposited; nothing earned or bought was lost')
  }
  // the bag apart from cargo: the bot's own belongings, the plot's seeds and its tools
  const ownBag = () => Object.fromEntries([...Object.keys(OWN), 'carrot', 'emerald', 'iron_pickaxe', 'iron_hoe', 'water_bucket', 'bucket', 'dirt'].map(item => [item, bot.count(item)]))
  const idle = () => {
    assert.deepStrictEqual([jobs.transfer.carry || [], jobs.order.carry || [], (jobs.kit.restock && jobs.kit.restock.carry) || [], jobs.order.goods || null, jobs.order.pending || null], [[], [], [], null, null], 'no job holds cargo between cycles')
    assert.deepStrictEqual(book.active(), [], 'every reservation is settled between cycles')
  }

  async function farm() {
    clock += 20 * 60000
    H.grow(bot)                                                           // a night of growth: every planted carrot is ripe
    for (let pass = 0; pass < 4; pass++) {
      await r.engine.run(ctx, { manual: true })
      runs.farm.push(r.state.lastResult)
      if (!r.state.lastResult.capped) break
    }
  }
  async function transfer() {
    const carried = (jobs.transfer.carry || []).reduce((total, entry) => total + entry.n, 0)
    const ownCarrots = bot.count('carrot') - carried                      // the plot's seeds stay in the bag
    const config = { warehouse: [PLOT], requests: [{ id: 'plot:carrot', chest: W1, item: 'carrot', level: 27 * 64 }], maxTrip: 64 }
    for (let pass = 0; pass < 8; pass++) {
      const delivered = (jobs.transfer.totals || {}).delivered || 0
      const result = await resumable('transfer', () => runRestock(io(), config, jobs.transfer, { book, by, save, log, keepBag: () => ownCarrots, ownsHold: (hold) => hold.request === 'plot:carrot' }))
      runs.transfer.push(result.status)
      if (result.status === 'stocked' || ((jobs.transfer.totals || {}).delivered || 0) <= delivered) break
    }
  }
  const market = () => makeMarket({ trader: bot.villagerTrader, ctx, log })
  const runOrderNow = () => order.runOrder(io(), market(), ORDER_CFG, jobs.order, { book, by, source: { warehouse: [W1, W2], keep: KEEP }, save, log, now })
  const runKitNow = () => KITS.runKit(io(), KIT_CFG, jobs.kit, { book, by, source: { warehouse: [W1, W2, ORDER], keep: KEEP }, save, log, now })
  const farmerUnit = () => farmer.trades[0].realPrice
  const orderDue = () => chest(ORDER, 'iron_pickaxe') < ORDER_CFG.level && (warehouse('carrot') - KEEP.carrot >= farmerUnit() || warehouse('emerald') - KEEP.emerald >= toolsmith.trades[0].realPrice)
  const kitDue = () => !!jobs.kit.prov && (chest(ORDER, 'iron_pickaxe') > 0 || chest(KIT, 'iron_pickaxe') > 0)
  let bag = null                                                        // the bag after the plot's run: no other job may change it
  // other work goes on while a job is parked: the plot harvests and the transfer banks the harvest; only the plot's own change is kept
  async function meanwhile() {
    const before = ownBag()
    await farm()
    for (const [item, n] of Object.entries(ownBag())) bag[item] += n - before[item]
    await transfer()
  }
  async function cycle() {
    await farm()
    bag = ownBag()
    await transfer()
    if (orderDue()) {
      clock += 60000
      const result = await resumable('order', runOrderNow)
      runs.order.push(result)
      assert.notStrictEqual(result.status, 'blocked', `the order blocked and now needs Walter: ${result.why}`)
      checkOrderBooks()
    }
    if (kitDue()) {
      clock += 60000
      const result = await resumable('kit', runKitNow)
      runs.kit.push(result)
      assert.notStrictEqual(result.status, 'blocked', `the kit blocked and now needs Walter: ${result.why}`)
    }
    assert.deepStrictEqual(breaches, [], 'no withdrawal ever went below the protected reserve')
    idle()
    assert.deepStrictEqual(ownBag(), bag, 'the warehouse, order and kit jobs left the bot\'s own belongings and the plot\'s seeds in its bag')
    census()
  }
  const kitReady = () => { const last = runs.kit.at(-1); return !!last && last.status === 'ready' && !jobs.kit.prov }
  async function untilKitReady() {
    const first = runs.farm.length
    for (let n = 1; n <= MAX_CYCLES; n++) { await cycle(); if (kitReady()) return n }
    assert.fail(`the kit was not ready after ${MAX_CYCLES} cycles (from farm run ${first}): order ${JSON.stringify(runs.order.map(run => run.status))}, kit ${JSON.stringify(runs.kit.map(run => run.status))}`)
  }
  // a lost expedition: the human carried the kit away and did not come back with it
  function loseKit() {
    for (const [item, n] of Object.entries(bot.chestItems(...KIT))) flows.expedition[item] = (flows.expedition[item] || 0) + n
    kitBox.slots.fill(null)
  }
  // conservation: every item of the economy is in a chest, the bag, a villager's hands or the lost expedition, and nowhere else
  function census() {
    const ground = Object.values(bot.entities).filter(entity => entity.name === 'item')
    assert.deepStrictEqual(ground.map(entity => [entity.itemName, entity.itemCount]), [], 'no item lies on the ground')
    const plantings = bot.actions.filter(action => action[0] === 'place' && action[1] === 'carrot').length
    const out = {}
    for (const item of ITEMS) {
      const inChests = Object.values(CHESTS).reduce((total, pos) => total + chest(pos, item), 0)
      const made = item === 'carrot' ? flows.drops - plantings : 0
      const gone = (flows.in[item] || 0) + (flows.expedition[item] || 0) + (flows.lost[item] || 0)
      const expected = SUPPLIED[item] + made + (flows.out[item] || 0) - gone
      out[item] = inChests + bot.count(item)
      assert.strictEqual(out[item], expected, `${item}: chests ${inChests} + bag ${bot.count(item)} != supplied ${SUPPLIED[item]} + grown ${made} + from villagers ${flows.out[item] || 0} - to villagers, lost or carried off ${gone}`)
    }
    return out
  }
  return { r, bot, flows, farmer, toolsmith, book, runs, logs, breaches, interruptions, triggers, chest, warehouse, deals, sum,
    jobs: () => jobs, cycle, untilKitReady, kitReady, loseKit, census, now, meanwhile }
}

// a farmer restocks at its workstation; demand raised its carrot price
function restockFarmer(farmer, unit) {
  const trade = farmer.trades[0]
  trade.nbTradeUses = 0; trade.tradeDisabled = false; trade.realPrice = unit; trade.inputItem1.count = unit
}
const summary = (w) => ({
  order: w.runs.order.map(run => run.status), kit: w.runs.kit.map(run => run.status),
  sold: w.flows.in.carrot || 0, earned: w.flows.out.emerald || 0, paid: w.flows.in.emerald || 0, pickaxes: w.flows.out.iron_pickaxe || 0,
  W1: w.bot.chestItems(...W1), ORDER: w.bot.chestItems(...ORDER), KIT: w.bot.chestItems(...KIT), plot: w.r.state.ledger, interruptions: w.interruptions.map(i => i.name)
})

// the census of one finished chain, read from the world (chests, bag, villagers), not from any job's report
const worldOf = (w) => ({ ...summary(w), kitRecord: w.runs.kit.at(-1).record })
// runs the chain: wave 1 from nothing to a packed kit, then the kit is lost and wave 2 replaces it at a raised carrot price
async function twoWaves(w, { beforeWave2 = () => {} } = {}) {
  assert.deepStrictEqual(w.census(), { carrot: 12, emerald: 0, iron_pickaxe: 0, torch: 68, cobblestone: 138, bread: 5 }, 'no emerald anywhere at the start')
  KITS.openRequest(w.jobs().kit, 'start', w.now)
  const wave1 = await w.untilKitReady()
  const afterWave1 = worldOf(w)
  w.loseKit()
  KITS.openRequest(w.jobs().kit, 'replacement', w.now)
  restockFarmer(w.farmer, 24)
  beforeWave2()
  const wave2 = await w.untilKitReady()
  return { wave1, wave2, afterWave1, afterWave2: worldOf(w) }
}
const LOADOUT = { carrot: 16, iron_pickaxe: 1, torch: 32, cobblestone: 64 }

test('closed loop: carrots the plot grows fund a pickaxe from zero emeralds, a kit is packed from them, lost on an expedition and replaced from the next harvest', { timeout: 300000 }, async () => {
  const w = settlement()
  const { wave1, wave2, afterWave1, afterWave2 } = await twoWaves(w)

  // wave 1: four plot harvests before the warehouse holds a sale above its 32-carrot reserve, then three partial earning runs that bank
  // 1, 3 and 3 emeralds (progress, not failures), then the order is funded and stocked and the kit packed and read back
  assert.strictEqual(wave1, 7)
  assert.deepStrictEqual(afterWave1.order, ['no-emeralds', 'no-emeralds', 'no-emeralds', 'stocked'])
  assert.deepStrictEqual([afterWave1.sold, afterWave1.earned, afterWave1.paid, afterWave1.pickaxes], [176, 8, 6, 1], '8 trades of 22 carrots: the pickaxe and the emerald reserve')
  assert.deepStrictEqual(afterWave1.KIT, LOADOUT, 'the kit chest read back holds the whole loadout')
  assert.deepStrictEqual([afterWave1.kit, afterWave1.kitRecord.reason, afterWave1.W1.emerald, afterWave1.ORDER], [['ready'], 'start', KEEP.emerald, {}], 'the emerald reserve is full; the kit took the bought pickaxe from the order chest')
  // wave 2: the replanted carrots ripen once, and that one harvest replaces the whole kit at the farmer's raised price of 24
  assert.strictEqual(wave2, 1)
  assert.deepStrictEqual(afterWave2.KIT, LOADOUT, 'the lost kit was replaced and read back full')
  assert.deepStrictEqual([afterWave2.kitRecord.reason, afterWave2.kitRecord.readinessMs], ['replacement', 22 * 60000], 'readiness runs from the reported loss to the verified read: one growth night and two jobs')
  assert.deepStrictEqual([afterWave2.sold - afterWave1.sold, afterWave2.earned - afterWave1.earned, afterWave2.paid - afterWave1.paid, afterWave2.pickaxes], [144, 6, 6, 2], '6 trades of 24 carrots paid for the second pickaxe')
  assert.deepStrictEqual(w.deals('sell').map(deal => [deal.sold, deal.earned]), [[22, 1], [66, 3], [66, 3], [22, 1], [144, 6]])
  assert.deepStrictEqual(afterWave2.W1, { carrot: KEEP.carrot, emerald: KEEP.emerald }, 'the warehouse ends exactly at both protected reserves')

  // conservation, read from the world: every carrot outside the bag came out of the plot's chest, and every emerald from the farmer
  const plot = w.r.state.ledger
  const carrotsOut = Object.values(CHESTS).reduce((total, pos) => total + w.chest(pos, 'carrot'), 0) + w.flows.in.carrot + w.flows.expedition.carrot
  assert.strictEqual(carrotsOut, plot.deposited - plot.withdrawn, 'the carrots sold, packed, lost and stored are exactly the carrots the plot banked')
  assert.ok(plot.deposited <= plot.harvested - plot.planted, 'the plot banked only carrots it made (net of replanting)')
  assert.deepStrictEqual([w.flows.out.emerald - w.flows.in.emerald, w.warehouse('emerald') + w.bot.count('emerald')], [2, 2], 'emeralds earned - paid = the reserve left')
  assert.deepStrictEqual([w.flows.expedition.iron_pickaxe, w.chest(KIT, 'iron_pickaxe'), w.flows.out.iron_pickaxe], [1, 1, 2], 'one pickaxe went with the lost expedition, one is in the new kit, both were bought')
  assert.deepStrictEqual(Object.fromEntries(Object.keys(OWN).map(item => [item, w.bot.count(item)])), OWN, 'the bot\'s own bread, torches and cobblestone never left its bag')
  assert.strictEqual(w.chest(W2, 'torch') + w.chest(W2, 'cobblestone'), 0, 'the supplied torches and cobblestone filled exactly two kits')
  assert.deepStrictEqual(w.book.active(), [])
  assert.deepStrictEqual(w.breaches, [])
  w.census()
})

// stops while each job carries something, a loss while paused, and a crash inside the farmer's trade window
function interruptions(w) {
  const jobs = () => w.jobs()
  const carried = (list, item) => (list || []).filter(entry => !item || entry.item === item).reduce((total, entry) => total + entry.n, 0)
  w.triggers.push(
    { name: 'order carrying sale proceeds', when: () => jobs().order.proceeds > 0 },
    { name: 'order carrying the bought pickaxe', when: () => !!jobs().order.goods && jobs().order.goods.n > 0 },
    { name: 'kit carrying items', when: () => carried(jobs().kit.restock && jobs().kit.restock.carry) > 0 })
  // wave 2: emeralds the order carries are lost while it is parked, and meanwhile the plot harvests and the transfer banks it, so the
  // resumed order sells again while the lost emeralds are still on its books
  return () => w.triggers.push(
    { name: 'transfer carrying carrots', when: () => carried(jobs().transfer.carry) > 0 },
    { name: 'order carrying withdrawn emeralds, lost while paused', when: () => carried(jobs().order.carry, 'emerald') > 0,
      paused: async () => { const n = carried(jobs().order.carry, 'emerald'); w.bot.take('emerald', n); w.flows.lost.emerald = (w.flows.lost.emerald || 0) + n; await w.meanwhile() } },
    { name: 'crash inside the farmer\'s trade window', crash: true, when: (id, round) => id === FARMER && round === 0 })
}

test('interrupted and crashed mid-chain: every job resumes from its carried cargo; nothing is sold, bought or delivered twice and nothing personal is spent', { timeout: 300000 }, async () => {
  const w = settlement()
  const { wave1, wave2, afterWave2 } = await twoWaves(w, { beforeWave2: interruptions(w) })
  assert.deepStrictEqual(w.interruptions.map(stop => [stop.job, stop.name, !!stop.crash]), [
    ['order', 'order carrying sale proceeds', false],
    ['order', 'order carrying the bought pickaxe', false],
    ['kit', 'kit carrying items', false],
    ['transfer', 'transfer carrying carrots', false],
    ['order', 'order carrying withdrawn emeralds, lost while paused', false],
    ['order', 'crash inside the farmer\'s trade window', true]
  ], 'every planned stop happened, in order')
  assert.deepStrictEqual(w.triggers, [])
  assert.deepStrictEqual([wave1, wave2, afterWave2.kit, afterWave2.KIT], [7, 2, ['ready', 'ready'], LOADOUT], 'both kits packed and read back full')
  // the clean chain sold 320 carrots for 14 emeralds; the only extra sales are the six trades of 24 that replaced the 6 emeralds lost while paused
  assert.deepStrictEqual([afterWave2.sold, afterWave2.earned, afterWave2.paid, afterWave2.pickaxes, w.flows.lost.emerald], [320 + 6 * 24, 14 + 6, 12, 2, 6])
  const totals = w.jobs().order.totals
  assert.deepStrictEqual([totals.lost, totals.earned, totals.deposited, totals.proceedsLost, totals.paid, totals.bought, totals.delivered, totals.goodsLost], [6, 20, 20, 0, 12, 2, 2, 0],
    'the 6 missing emeralds are booked lost once; every earned emerald was deposited before it was spent; both pickaxes delivered once')
  assert.deepStrictEqual(w.book.holds().filter(hold => hold.item === 'emerald' && hold.lost).map(hold => [hold.taken, hold.lost, hold.why]), [[6, 6, 'lost']], 'the book says which emeralds were lost')
  assert.deepStrictEqual(w.deals('sell').slice(5).map(deal => [deal.sold, deal.earned]), [[24, 1], [96, 4], [24, 1]], 'wave 2 after the loss: the trade made inside the crashed window is booked once, from the pending record saved before it')
  assert.deepStrictEqual([w.sum(w.deals('sell'), 'sold'), w.flows.trades.filter(trade => trade[0] === FARMER).reduce((total, trade) => total + trade[2], 0)], [464, 464], 'no carrot sold twice')
  assert.deepStrictEqual([w.flows.trades.filter(trade => trade[0] === TOOLSMITH).length, w.flows.out.iron_pickaxe], [2, 2], 'no pickaxe bought twice')
  assert.deepStrictEqual(Object.fromEntries(Object.keys(OWN).map(item => [item, w.bot.count(item)])), OWN)
  assert.deepStrictEqual(afterWave2.W1.emerald, KEEP.emerald)
  assert.deepStrictEqual(w.book.active(), [])
  assert.deepStrictEqual(w.breaches, [])
  w.census()
})

// Mutation checks: each weakens one rule in a copy of a production module and runs the same chain; the chain's own checks must fail. The
// real modules pass the same chain above, so each failure is the weakened rule being caught. Not covered here: two consumers reserving the
// same items in the book needs two bots at once (test/warehouse.test.js and test/coord.test.js); one bot's sequential chain cannot show it.
const MUTANTS = [
  { name: 'the protected reserve is ignored by the book', expect: /protected reserve/,
    make: () => ({ bookLib: mutant('../brain/warehouse/book', 'const free = Math.max(0, stock - committed - Math.max(0, keep))', 'const free = Math.max(0, stock - committed)') }) },
  { name: 'a crop sale may spend the whole bag, the bot\'s own carrots included', expect: /own belongings and the plot's seeds/,
    make: () => ({ order: mutant('../brain/supply/order', 'const spareCrop = () => Math.min(carriedOf(st, crop), Math.max(0, io.count(crop) - (own[crop] || 0)))', 'const spareCrop = () => io.count(crop)') }) },
  { name: 'a booked sale stays pending and is booked again at the next start', expect: /no job holds cargo between cycles|carrots booked sold = carrots the farmer took/,
    make: () => ({ order: mutant('../brain/supply/order', '  st.totals.sold += sold; st.totals.earned += earned\n  st.pending = null\n', '  st.totals.sold += sold; st.totals.earned += earned\n') }) },
  { name: 'emeralds banked by a partial harvest do not count as progress', expect: /the order blocked and now needs Walter/,
    make: () => ({ order: mutant('../brain/supply/order', 'moved.bought > 0 || moved.delivered > 0 || moved.deposited > 0', 'moved.bought > 0 || moved.delivered > 0') }) },
  { name: 'carried emeralds lost while paused are not booked as lost at the next start', expect: /every earned emerald was deposited/, interrupted: true,
    make: () => ({ order: mutant('../brain/supply/order', 'const missing = carriedOf(st, item) - ', 'const missing = 0 * carriedOf(st, item) - ') }) }
]
for (const weak of MUTANTS) {
  test(`mutation caught: ${weak.name}`, { timeout: 300000 }, async () => {
    const w = settlement(weak.make())
    const beforeWave2 = weak.interrupted ? interruptions(w) : undefined
    await assert.rejects(twoWaves(w, { beforeWave2 }), (error) => { assert.match(error.message, weak.expect); return true })
  })
}
