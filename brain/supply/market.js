// brain/supply/market: the trade order's view of the villagers, built on the villager trader (brain/villagers/trade.js). It walks to a known
// villager, needs a clear line of sight before the trade window opens (the trader's approach), reads the current offers and trades.
// It never hits a villager and never places or breaks a block. Only emerald-priced offers of the ordered item count.
'use strict'
const trades = require('../villagers/trades')

const emeraldOnly = (item) => (d) => !!d.out && d.out.name === item && !!d.in1 && d.in1.name === 'emerald' && (!d.in2 || d.in2.name === 'emerald')

module.exports = function makeMarket({ trader, ctx, maxVisits = 4, log = () => {} }) {
  const danger = () => { try { return trader.danger ? trader.danger() : null } catch { return null } }

  async function observe(item) {
    trader.survey()
    const sells = (o) => !!o.out && o.out.name === item
    const cands = trader.candidates({ matcher: sells }).filter(v => !(v.offers && v.offers.length) || v.offers.some(sells)).slice(0, maxVisits)
    const offers = [], notes = []
    for (const v of cands) {
      const d = danger()
      if (d) return { offers, notes, danger: d }
      const r = await trader.visit(ctx, v, async (win, descs) => ({ descs }))
      if (!r.ok) { notes.push(r.why); continue }
      for (const dsc of r.descs.filter(emeraldOnly(item))) offers.push({ villager: v.id, index: dsc.index, price: trades.emeraldCost(dsc), left: dsc.disabled ? 0 : dsc.left, label: trades.label(dsc) })
    }
    return { offers, notes }
  }

  async function buy(offer, { item, times, maxEach, maxSpend }) {
    const d = danger()
    if (d) return { traded: 0, why: `I stopped because ${d}` }
    const rec = trader.known(offer.villager)
    if (!rec) return { traded: 0, why: 'I no longer know that villager' }
    const r = await trader.visit(ctx, rec, async (win, descs) => {
      const open = descs.filter(emeraldOnly(item)).filter(x => !x.disabled && x.left > 0).sort((a, b) => trades.emeraldCost(a) - trades.emeraldCost(b))
      if (!open.length) return { traded: 0, why: `its ${item} offer is sold out` }
      const dsc = open[0], price = trades.emeraldCost(dsc)
      if (price > maxEach) return { traded: 0, why: `it now asks ${price} emeralds, over my limit of ${maxEach}` }
      const k = Math.min(times, dsc.left, Math.floor(maxSpend / price))
      if (k <= 0) return { traded: 0, why: `it now asks ${price} emeralds and I carry ${maxSpend} for this order` }
      await win.trade(dsc.index, k)
      log(`traded ${k} x ${trades.label(dsc)} for ${trades.price(dsc)} with ${offer.villager}`)
      return { traded: k, price }
    })
    return r.ok ? r : { traded: 0, why: r.why }
  }

  return { observe, buy, record: (deal) => trader.record(deal) }
}
