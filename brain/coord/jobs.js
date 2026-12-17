// brain/coord/jobs: the existing production loops as coordinated jobs (issue #739, CIV-24). See README.md.
'use strict'
const { runBricks } = require('../bricks/cycle')
const { runCharcoal, normalizeConfig: charcoalConfig } = require('../charcoal/cycle')
const { runRestock, tally } = require('../warehouse/restock')
const { runKit, normalizeKit, openRequest: openKit, unblock: unblockKit, ownsHoldWith } = require('../kits/kit')
const { runOrder, unblock: unblockOrder, ownsTradeHold } = require('../supply/order')
const { isPos } = require('./plan')

const defined = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null))
const finished = (ok) => (s) => !ok.includes(s)

async function storeOwed(io, pos, item, st, reserve = 0) {
  const n = Math.min(st.owed || 0, Math.max(0, io.count(item) - reserve))
  if (n <= 0) { st.owed = 0; return 0 }
  if (!(await io.goto(pos, 'output chest'))) return 0
  const before = io.count(item)
  try { await io.store(pos, item, n) } finally { st.owed = Math.max(0, st.owed - Math.max(0, before - io.count(item))) }
  return before - io.count(item)
}

// a kit target's stock: every loadout line counted up to its own count, so the level (the sum of the counts) means "the whole kit"
function kitStock(loadout, read) {
  return normalizeKit({ loadout }).loadout.reduce((a, l) => a + Math.min(l.count, tally(read, l.item)), 0)
}
// the market a settling trade order sees: no offers and no buyers, so it trades nothing and only hands back what it carries (a pending trade
// is still booked through the real market's villager ledger)
function handBackOnly(market) {
  const none = async () => ({ offers: [], danger: 'I am only handing back what I carry for this order' })
  return { observe: none, observeSales: none, buy: async () => ({ traded: 0 }), sell: async () => ({ traded: 0 }), record: (deal) => market && market.record && market.record(deal) }
}

// marketFor(job, checkpoint): the villager market the supply job trades through (brain/supply/market.js), or null where trading is not loaded
function makeJobs({ ioFor, marketFor = () => null, state, save = () => {}, log = () => {}, book, by, busy = () => false, warehouseKeep = () => 0, now = Date.now }) {
  const slot = (t) => (state[t.id] = state[t.id] || {})
  const io = (job, checkpoint) => {
    const body = ioFor(job)
    return { ...body, checkpoint, charcoalReserve: () => Math.max(body.charcoalReserve?.() || 0, state.restartFuel || 0) }
  }
  const p = (t) => t.params || {}
  // the protected reserves of a kit or trade order target: its own, raised to the warehouse's where that is higher
  const keepOf = (t, items) => {
    const own = typeof p(t).keep === 'object' && p(t).keep ? p(t).keep : {}
    const out = {}
    for (const item of new Set([...Object.keys(own), ...items])) { const n = Math.max(Number(own[item]) || 0, warehouseKeep(item) || 0); if (n > 0) out[item] = n }
    return out
  }
  const kitHolds = (t) => `coord:${t.id}:`
  // a batch stopped mid-way (the claim is released at once): give back this target's warehouse reservations that were never taken
  const giveBack = (ownsHold) => (book ? book.release(by, 'interrupted', ownsHold).length : 0)
  const kitSource = (t) => ({ warehouse: p(t).warehouse || [], keep: keepOf(t, normalizeKit({ loadout: p(t).loadout }).loadout.map(l => l.item)) })
  const orderOf = (t) => defined({ orderChest: t.chest, item: t.item, level: t.level, maxEach: p(t).maxEach, budget: p(t).budget, sellCrop: p(t).sellCrop, sellMax: p(t).sellMax })
  const orderSource = (t) => ({ warehouse: p(t).warehouse || [], keep: keepOf(t, ['emerald', ...(p(t).sellCrop ? [p(t).sellCrop] : [])]) })
  return {
    bricks: {
      item: 'stone_bricks',
      positions: (t) => [p(t).input, p(t).furnace, p(t).fuel].filter(isPos),
      pending: (t) => { const s = state[t.id]; return !!s && ((s.owed || 0) > 0 || Object.values(s.held || {}).some(n => n > 0)) },
      blocked: finished(['target', 'max-cycles']),
      busy: () => busy('bricks'),
      run: (t, { checkpoint, cycles, level = t.level }) => runBricks(io('bricks', checkpoint),
        defined({ input: p(t).input, output: t.chest, furnace: p(t).furnace, fuel: p(t).fuel, batch: p(t).batch, target: level, maxCycles: Math.max(1, cycles) }),
        slot(t), { save, log: (m) => log(`bricks ${m}`) }),
      async settle(t, { checkpoint, cycles }) {
        await storeOwed(io('bricks', checkpoint), t.chest, 'stone_bricks', slot(t)); save()
        return this.run(t, { checkpoint, cycles, level: 0 })
      }
    },
    charcoal: {
      item: 'charcoal',
      positions: (t) => [p(t).logs, p(t).furnace].filter(isPos),
      pending: (t) => { const s = state[t.id]; return !!s && ((s.owed || 0) > 0 || (s.logsHeld || 0) > 0) },
      blocked: finished(['target', 'max-cycles']),
      busy: () => busy('charcoal'),
      config: (t, level, cycles) => defined({ logs: p(t).logs, output: t.chest, furnace: p(t).furnace, batch: p(t).batch, restartFuel: p(t).restartFuel, target: level, maxCycles: Math.max(1, cycles) }),
      run(t, { checkpoint, cycles, level = t.level }) {
        const config = this.config(t, level, cycles)
        state.restartFuel = charcoalConfig(config).restartFuel
        return runCharcoal(io('charcoal', checkpoint), config, slot(t), { save, log: (m) => log(`charcoal ${m}`) })
      },
      async settle(t, { checkpoint, cycles }) {
        await storeOwed(io('charcoal', checkpoint), t.chest, 'charcoal', slot(t), charcoalConfig(this.config(t, 0, cycles)).restartFuel); save()
        return this.run(t, { checkpoint, cycles, level: 0 })
      }
    },
    restock: {
      positions: (t) => (p(t).warehouse || []).filter(isPos),
      pending: (t) => { const s = state[t.id]; return !!s && (s.carry || []).some(c => c.n > 0) },
      blocked: finished(['stocked']),
      busy: () => busy('warehouse'),
      interrupted: (t) => giveBack(hold => hold.request === `coord:${t.id}`),
      run: (t, { checkpoint, level = t.level }) => runRestock(io('restock', checkpoint),
        { warehouse: p(t).warehouse || [], keep: { [t.item]: Math.max(p(t).keep || 0, warehouseKeep(t.item)) }, maxTrip: p(t).maxTrip, requests: [{ id: `coord:${t.id}`, chest: t.chest, item: t.item, level: level > 0 ? level : Number.EPSILON }] },
        slot(t), { book, by, save, ownsHold: hold => hold.request === `coord:${t.id}`, log: (m) => log(`restock ${m}`) }),
      settle(t, { checkpoint, cycles }) { return this.run(t, { checkpoint, cycles, level: 0 }) }
    },
    // an expedition kit (brain/kits/kit.js): the target chest is the kit chest, the level the whole loadout; a kit that was ready once and is
    // short again is a replacement. Repeated failures pause the target for every bot (the plan's cool-down) instead of blocking one bot's state.
    kits: {
      positions: (t) => (p(t).warehouse || []).filter(isPos),
      measure: (t, read) => kitStock(p(t).loadout, read),
      pending: (t) => { const s = state[t.id]; return !!s && ((s.restock && s.restock.carry) || []).some(c => c.n > 0) },
      blocked: finished(['ready', 'stocked']),             // stocked: a settle found nothing left to hand back
      busy: () => busy('kits'),
      interrupted: (t) => giveBack(ownsHoldWith(kitHolds(t))),
      run(t, { checkpoint }) {
        const st = slot(t)
        unblockKit(st)
        if (!st.prov && (st.history || []).some(h => h.status === 'ready')) openKit(st, 'replacement', now)
        return runKit(io('kits', checkpoint), { kitChest: t.chest, loadout: p(t).loadout, maxPasses: p(t).maxPasses }, st,
          { book, by, source: kitSource(t), save, log: (m) => log(`kits ${m}`), now, holdPrefix: kitHolds(t) })
      },
      // hand back what is carried for the kit: every line at level 0 delivers nothing new, so carried items go back to their chests
      settle(t, { checkpoint }) {
        const st = slot(t)
        st.restock = st.restock || {}
        const lines = normalizeKit({ loadout: p(t).loadout }).loadout
        const items = new Set([...lines.map(l => l.item), ...(st.restock.carry || []).map(c => c.item)])
        return runRestock(io('kits', checkpoint), { warehouse: kitSource(t).warehouse, keep: kitSource(t).keep, requests: [...items].map(item => ({ id: kitHolds(t) + item, chest: t.chest, item, level: Number.EPSILON })) },
          st.restock, { book, by, save, log: (m) => log(`kits ${m}`), keepBag: (item) => (st.restock.own && st.restock.own[item]) || 0, ownsHold: ownsHoldWith(kitHolds(t)) })
      }
    },
    // a villager trade order (brain/supply/order.js): keeps `level` of one piece of equipment in the target chest, paid with warehouse
    // emeralds, earned from surplus warehouse crops when the order allows it
    supply: {
      positions: (t) => (p(t).warehouse || []).filter(isPos),
      pending: (t) => { const s = state[t.id]; return !!s && (!!s.pending || (s.proceeds || 0) > 0 || ((s.goods && s.goods.n) || 0) > 0 || (s.carry || []).some(c => c.n > 0)) },
      blocked: finished(['stocked']),
      busy: () => busy('supply'),
      interrupted: () => giveBack(ownsTradeHold),
      run(t, { checkpoint }) {
        const market = marketFor('supply', checkpoint)
        if (!market) return { status: 'not-configured', why: 'villager trading is not loaded on this bot' }
        const st = slot(t)
        unblockOrder(st)
        return runOrder(io('supply', checkpoint), market, orderOf(t), st, { book, by, source: orderSource(t), save, log: (m) => log(`supply ${m}`), now })
      },
      // book a pending trade, deliver bought goods, bank earned emeralds and return carried ones; never a new trade
      settle(t, { checkpoint }) {
        const st = slot(t)
        unblockOrder(st)
        return runOrder(io('supply', checkpoint), handBackOnly(marketFor('supply', checkpoint)), orderOf(t), st, { book, by, source: orderSource(t), save, log: (m) => log(`supply ${m}`), now })
      }
    }
  }
}

module.exports = { makeJobs, kitStock }
