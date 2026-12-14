// brain/supply: opt-in trade order for utility equipment (issue #740, CIV-30). Keeps N of one item (a pickaxe, shears, a shield...) in an order
// chest by buying it from villagers with emeralds drawn from the shared warehouse above its protected reserve. Off until Walter sets the order,
// a price limit and a budget and says start. Only Walter (api.ownerName) may set, start or retry an order; anyone may ask its status or stop it.
//   chat: "trade order chest X Y Z" | "trade order ITEM N" | "trade order price N" (most emeralds for one) | "trade order budget N" (per order)
//         "trade order start" | "trade order retry" (after a block) | "trade order status" | "trade order stop"
//         "trade order earn carrot N" (earn missing emeralds by selling warehouse carrots above their reserve, at most N for one emerald) | "trade order earn off"
//   state: brain/state/supply.json   book: the warehouse book   loop: ./order.js   villagers: ./market.js over the villager trader
'use strict'
const fs = require('fs')
const { makeIo } = require('../charcoal')
const { openBook } = require('../warehouse/book')
const WAREHOUSE = require('../warehouse')
const makeMarket = require('./market')
const { runOrder, normalizeOrder, openRequest, unblock, ownsTradeHold, EQUIPMENT, CROPS } = require('./order')

const mmss = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}m ${s % 60}s` }

module.exports = function register(api) {
  const { bot, scheduler, PRIORITY } = api
  const file = api.statePath('supply.json')
  const log = (m) => api.log('supply', m)
  const say = (t) => { try { api.say(String(t).slice(0, 230)) } catch {} }
  const now = () => (api.now ? api.now() : Date.now())
  const by = () => (bot && bot.username) || 'bot'
  const owner = (user) => !api.ownerName || !user || user === api.ownerName
  const book = openBook(api.warehouseBook || WAREHOUSE.BOOK, { now })
  let st = { active: false, config: { orderChest: null, item: null, level: 0, maxEach: 0, budget: 0, sellCrop: null, sellMax: 0 }, run: {} }
  try { const saved = JSON.parse(fs.readFileSync(file, 'utf8')); st = { ...st, ...saved, config: { ...st.config, ...(saved.config || {}) } } } catch {}
  const save = () => { try { const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(st, null, 1)); fs.renameSync(tmp, file) } catch (e) { log('save failed: ' + e.message) } }
  const source = () => { try { return (bot.warehouseConfig && bot.warehouseConfig()) || {} } catch { return {} } }
  const releaseHeld = (why) => { try { return book.release(by(), why, ownsTradeHold).length } catch (e) { log('release failed: ' + e.message); return 0 } }
  const changed = () => unblock(st.run)

  async function run(ctx) {
    const S = bot._ap && bot._ap.S
    const trader = bot.villagerTrader
    if (!S || !trader) { st.active = false; save(); say(`Trade order: my ${S ? 'villager trading' : 'body skills'} module is not loaded, so I cannot trade.`); return { status: 'done' } }
    let r
    try {
      r = await S.withCtx(ctx, () => runOrder(makeIo({ bot, S, ctx }), makeMarket({ trader, ctx, log }), st.config, st.run, { book, by: by(), source: source(), save, log, now }))
    } catch (e) {
      save()
      if (e && e.name === 'AbortError') throw e
      st.active = false; releaseHeld('error'); save(); log('error ' + (e && e.stack || e)); say(`Trade order stopped: ${e.message}`); return { status: 'done' }
    } finally { try { S.closeWindows(); S.stopMoving() } catch {} try { trader.abort() } catch {} }
    st.active = false; save()
    const rec = r.record
    if (!rec) say(`Trade order ${r.status}: ${r.why}`)
    else if (rec.status === 'stocked') say(`Trade order stocked in ${mmss(rec.readinessMs)}: ${rec.after} ${rec.item} in the chest, ${rec.orderPaid} emeralds paid for ${rec.orderBought}${rec.orderEarned ? `; ${rec.orderEarned} earned for ${rec.orderSold} ${rec.crop}` : ''}.`)
    else if (rec.status === 'blocked') say(`Trade order blocked: ${rec.why}. Say "trade order retry" when it can work.`)
    else say(`Trade order ${rec.status}: ${rec.why}${rec.paid ? ` (paid ${rec.paid} for ${rec.bought})` : ''}.`)
    return { status: 'done' }
  }
  function submit() {
    scheduler.submit({ name: 'supply', key: 'supply', priority: PRIORITY.FURNACE, onUserStop: 'park', run, abort: () => { try { bot._ap.S.stopMoving() } catch {} try { bot.villagerTrader && bot.villagerTrader.abort() } catch {} } })
    try { scheduler.resumeParked && scheduler.resumeParked('supply') } catch {}
  }
  function request() {
    const c = normalizeOrder(st.config)
    if (!c.orderChest) return say('The order needs a chest first: say "trade order chest X Y Z".')
    if (!c.item || !c.level) return say('Name the equipment and how many to keep: "trade order iron_pickaxe 2".')
    if (!c.maxEach || !c.budget) return say('I spend emeralds only with a price limit and a budget: "trade order price N" and "trade order budget N".')
    if (st.run.blocked) return say(`Trade order blocked: ${st.run.blocked}. Say "trade order retry" when it can work.`)
    openRequest(st.run, 'start', now)
    st.active = true; save(); submit()
    return say(`Keeping ${c.level} ${c.item} in the order chest: at most ${c.maxEach} emeralds each, ${c.budget} for the order${c.sellCrop ? `; short of emeralds I sell spare ${c.sellCrop}, at most ${c.sellMax} for one` : ''}.`)
  }

  const P = '(-?\\d+)[ ,]+(-?\\d+)[ ,]+(-?\\d+)'
  const CHESTRE = new RegExp(`^\\W*trade\\s+order\\s+chest\\s+(?:at\\s+)?${P}`, 'i')
  const PRICERE = /^\W*trade\s+order\s+price\s+(\d+)/i
  const BUDGETRE = /^\W*trade\s+order\s+budget\s+(\d+)/i
  const STARTRE = /^\W*trade\s+order\s+(?:start|run|now)\b/i
  const RETRYRE = /^\W*trade\s+order\s+retry\b/i
  const STOPRE = /^\W*trade\s+order\s+(?:stop|cancel|pause)\b/i
  const STATUSRE = /^\W*trade\s+order\s+status\b/i
  const SELLRE = /^\W*trade\s+order\s+earn\s+([a-z_]+)(?:\s+(\d+))?\b/i
  const ITEMRE = /^\W*trade\s+order\s+([a-z_]+)\s+(\d+)\b/i
  const RES = [CHESTRE, PRICERE, BUDGETRE, STARTRE, RETRYRE, STOPRE, STATUSRE, SELLRE, ITEMRE]
  function status() {
    const c = normalizeOrder(st.config), r = st.run, last = (r.history || []).at(-1), p = r.prov
    const carryList = r.carry || []
    const carry = carryList.filter(entry => (entry.item || 'emerald') === 'emerald').reduce((sum, entry) => sum + entry.n, 0)
    const crops = carryList.filter(entry => entry.item && entry.item !== 'emerald').map(entry => `${entry.n} ${entry.item}`).join(', ')
    return `Trade order ${st.active ? 'running' : r.blocked ? 'blocked' : 'idle'}: ${c.item ? `${c.level} ${c.item}` : 'no item'} at ${c.orderChest ? c.orderChest.join(' ') : 'no chest'}, ` +
      `max ${c.maxEach || '?'} each, budget ${c.budget || '?'}${c.sellCrop ? `, selling ${c.sellCrop} at most ${c.sellMax} for one` : ''}${p ? `; open order (${p.attempts} tries, paid ${p.paid}${p.earned ? `, earned ${p.earned}` : ''})` : ''}${carry ? `; carrying ${carry} emeralds` : ''}${crops ? `; carrying ${crops} to sell` : ''}${r.proceeds ? `; ${r.proceeds} earned emeralds to deposit` : ''}` +
      `${last ? `; last ${last.status}${last.readinessMs != null ? ` in ${mmss(last.readinessMs)}` : ''}` : ''}.`
  }
  try {
    api.commands.add({ name: 'supply', help: 'trade order chest X Y Z | trade order ITEM N | trade order price N | trade order budget N | trade order earn carrot N | trade order earn off | trade order start | trade order retry | trade order status | trade order stop', risk: 'high',
      match: (u, t) => RES.some(re => re.test(t)),
      run(user, raw, norm) {
        const text = norm || String(raw || '').toLowerCase()
        let m
        if (STATUSRE.test(text)) return say(status())
        if (STOPRE.test(text)) {
          st.active = false; st.run.prov = null; save()
          try { scheduler.cancel('supply', 'cancelled') } catch {}
          try { bot.villagerTrader && bot.villagerTrader.abort() } catch {}
          const n = releaseHeld('cancelled')
          return say(`Trade order stopped${n ? `, ${n} reservations released` : ''}. Carried emeralds and goods go back or on at the next start.`)
        }
        if (!owner(user)) return say(`Only ${api.ownerName} can set or start a trade order: it spends the warehouse's emeralds.`)
        if ((m = CHESTRE.exec(text))) { st.config.orderChest = [Number(m[1]), Number(m[2]), Number(m[3])]; changed(); save(); return say(`Order chest set to ${st.config.orderChest.join(' ')}. I only ever add to it.`) }
        if ((m = PRICERE.exec(text))) { st.config.maxEach = Number(m[1]); changed(); save(); return say(`I pay at most ${st.config.maxEach} emeralds for one.`) }
        if ((m = BUDGETRE.exec(text))) { st.config.budget = Number(m[1]); changed(); save(); return say(`An order may spend at most ${st.config.budget} emeralds.`) }
        if ((m = SELLRE.exec(text))) {
          const crop = m[1].toLowerCase()
          if (crop === 'off' || crop === 'none') { st.config.sellCrop = null; st.config.sellMax = 0; changed(); save(); return say('I will not sell crops for a trade order.') }
          if (!CROPS.test(crop)) return say(`I only sell farm crops for an order (carrot, potato, wheat, beetroot), not ${crop}.`)
          const most = Number(m[2])
          if (!(most > 0)) return say(`Name the most ${crop} I may give for one emerald: "trade order earn ${crop} 24".`)
          st.config.sellCrop = crop; st.config.sellMax = most; changed(); save()
          return say(`When the warehouse is short of emeralds I sell its spare ${crop}, above "warehouse keep ${crop}", at most ${most} for one emerald.`)
        }
        if (RETRYRE.test(text)) { changed(); save(); return request() }
        if (STARTRE.test(text)) return request()
        if ((m = ITEMRE.exec(text))) {
          const item = m[1].toLowerCase(), level = Number(m[2])
          if (!EQUIPMENT.test(item)) return say(`${item} is not utility equipment a villager sells (tools, weapons, armour, shears, bow, shield...).`)
          if (!(level > 0)) return say('An order needs a count above 0.')
          st.config.item = item; st.config.level = level; changed(); save()
          return say(`Order: keep ${level} ${item}.`)
        }
      } })
  } catch (e) { log('command not added: ' + e.message) }

  return {
    name: 'supply',
    start() { if (st.active) submit() },
    status: () => ({ active: st.active, config: st.config, blocked: st.run.blocked || null, prov: st.run.prov || null, carry: st.run.carry || [], goods: st.run.goods || null, proceeds: st.run.proceeds || 0, history: (st.run.history || []).slice(-4) }),
    state: () => st,
    book
  }
}
module.exports.meta = require('./meta.json')
