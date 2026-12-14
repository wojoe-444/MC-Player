// brain/supply/market: the trade order's view of the villagers, built on the villager trader (brain/villagers/trade.js). It walks to a known
// villager, needs a clear line of sight before the trade window opens (the trader's approach), reads the current offers and trades.
// It never hits a villager and never places or breaks a block. Only emerald-priced offers of the ordered item count, and for crop sales
// only offers that pay emeralds for that one crop (trades.evaluateSell, the same rule as "sell crops").
'use strict'
const trades = require('../villagers/trades')

const emeraldOnly = (item) => (d) => !!d.out && d.out.name === item && !!d.in1 && d.in1.name === 'emerald' && (!d.in2 || d.in2.name === 'emerald')
const buysCrop = (crop) => (desc) => !!desc.in1 && desc.in1.name === crop && !desc.in2 && !!desc.out && desc.out.name === 'emerald' && desc.out.count > 0
const perEmerald = (desc) => desc.in1.count / desc.out.count

module.exports = function makeMarket({ trader, ctx, maxVisits = 4, log = () => {} }) {
  const danger = () => { try { return trader.danger ? trader.danger() : null } catch { return null } }

  async function look(remembered, matches, toOffer) {
    trader.survey()
    const visits = trader.candidates({ matcher: remembered }).filter(villager => !(villager.offers && villager.offers.length) || villager.offers.some(remembered)).slice(0, maxVisits)
    const offers = [], notes = []
    for (const villager of visits) {
      const threat = danger()
      if (threat) return { offers, notes, danger: threat }
      const seen = await trader.visit(ctx, villager, async (win, descs) => ({ descs }))
      if (!seen.ok) { notes.push(seen.why); continue }
      for (const desc of seen.descs.filter(matches)) offers.push(toOffer(villager, desc))
    }
    return { offers, notes }
  }

  const observe = (item) => look((offer) => !!offer.out && offer.out.name === item, emeraldOnly(item),
    (villager, desc) => ({ villager: villager.id, index: desc.index, price: trades.emeraldCost(desc), left: desc.disabled ? 0 : desc.left, label: trades.label(desc) }))

  const observeSales = (crop) => look(buysCrop(crop), buysCrop(crop),
    (villager, desc) => ({ villager: villager.id, index: desc.index, unit: desc.in1.count, gives: desc.out.count, per: perEmerald(desc), left: desc.disabled ? 0 : desc.left }))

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

  async function sell(offer, { crop, times, maxPer, maxCrop }) {
    const threat = danger()
    if (threat) return { traded: 0, why: `I stopped because ${threat}` }
    const known = trader.known(offer.villager)
    if (!known) return { traded: 0, why: 'I no longer know that villager' }
    const result = await trader.visit(ctx, known, async (win, descs) => {
      const open = descs.filter(buysCrop(crop)).filter(desc => !desc.disabled && desc.left > 0).sort((first, second) => perEmerald(first) - perEmerald(second))
      if (!open.length) return { traded: 0, why: `its ${crop} offer is sold out` }
      const best = open[0]
      if (perEmerald(best) > maxPer) return { traded: 0, why: `it now wants ${perEmerald(best)} ${crop} for one emerald, over my limit of ${maxPer}` }
      const fits = trades.evaluateSell(best, { [crop]: maxCrop }, { items: [crop], keep: {} })
      if (!fits.ok) return { traded: 0, why: `I carry ${maxCrop} ${crop} for this order and it wants ${best.in1.count}` }
      const count = Math.min(times, fits.times)
      await win.trade(best.index, count)
      log(`sold ${count} x ${best.in1.count} ${crop} for ${best.out.count} emerald to ${offer.villager}`)
      return { traded: count }
    })
    return result.ok ? result : { traded: 0, why: result.why }
  }

  return { observe, observeSales, buy, sell, record: (deal) => trader.record(deal) }
}
