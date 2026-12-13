// brain/warehouse: opt-in shared warehouse and demand-based restocking (issue #733, CIV-13). Off until Walter names the warehouse chests, a request and says start.
//   chat: "warehouse chest X Y Z" (naming it is permission to take from it) | "warehouse forget X Y Z" | "warehouse keep ITEM N" (protected reserve)
//         "restock X Y Z ITEM N" (keep N of ITEM in that consumer chest) | "restock drop X Y Z ITEM" | "warehouse start" | "warehouse status" | "warehouse stop"
//   state: brain/state/warehouse.json   book: bot-shared/warehouse-book.json (shared by every bot)   loop: ./restock.js
// Built on the charcoal io over S.goto (no digging, work zone checked for every chest, even adjacent ones), S.fetch (private and reserved chests
// refused) and S.store. Nothing is dropped: what a consumer chest does not take goes back to the warehouse chest it came from.
'use strict'
const fs = require('fs')
const path = require('path')
const { makeIo } = require('../charcoal')
const { openBook } = require('./book')
const { runRestock, normalizeConfig } = require('./restock')

const BOOK = process.env.BOT_WAREHOUSE_BOOK || path.join(__dirname, '..', '..', '..', 'bot-shared', 'warehouse-book.json')

module.exports = function register(api) {
  const { bot, scheduler, PRIORITY } = api
  const file = api.statePath('warehouse.json')
  const log = (m) => api.log('warehouse', m)
  const say = (t) => { try { api.say(String(t).slice(0, 230)) } catch {} }
  const by = () => (bot && bot.username) || 'bot'
  const book = openBook(api.warehouseBook || BOOK, { now: api.now || Date.now })
  let st = { active: false, config: { warehouse: [], keep: {}, requests: [] }, run: {} }
  try { const saved = JSON.parse(fs.readFileSync(file, 'utf8')); st = { ...st, ...saved, config: { ...st.config, ...(saved.config || {}) } } } catch {}
  const save = () => { try { const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(st, null, 1)); fs.renameSync(tmp, file) } catch (e) { log('save failed: ' + e.message) } }
  // the expedition kit job (brain/kits, kit:...), the End expedition kit (brain/endprep, end:...) and coordinated work (coord:...) reserve in
  // the same book; their reservations are their own to release
  const ours = (hold) => !/^(kit|end|coord):/.test(hold.request || '')
  // the named warehouse chests (permission to take from them) and the protected reserve, for jobs that draw on the same warehouse (brain/kits)
  if (bot) bot.warehouseConfig = () => { const c = normalizeConfig(st.config); return { warehouse: c.warehouse, keep: c.keep } }
  const releaseHeld = (why) => { try { return book.release(by(), why, ours).length } catch (e) { log('release failed: ' + e.message); return 0 } }

  async function run(ctx) {
    const S = bot._ap && bot._ap.S
    if (!S) { st.active = false; save(); say('Warehouse: my body skills are not loaded, so I cannot restock.'); return { status: 'done' } }
    let r
    try {
      r = await S.withCtx(ctx, () => runRestock(makeIo({ bot, S, ctx }), st.config, st.run, { book, by: by(), save, log, ownsHold: ours }))
    } catch (e) {
      save()
      if (e && e.name === 'AbortError') throw e
      st.active = false; releaseHeld('error'); save(); log('error ' + (e && e.stack || e)); say(`Restocking stopped: ${e.message}`); return { status: 'done' }
    } finally { try { S.closeWindows(); S.stopMoving() } catch {} }
    st.active = false; st.run.lastStop = { status: r.status, why: r.why }; save()
    const moved = (r.results || []).reduce((a, x) => a + (x.delivered || 0), 0)
    say(`Restock ${r.status}: delivered ${moved}. ${r.status === 'stocked' ? '' : r.why}`)
    return { status: 'done' }
  }
  function submit() {
    scheduler.submit({ name: 'warehouse', key: 'warehouse', priority: PRIORITY.FURNACE, onUserStop: 'park', run, abort: () => { try { bot._ap.S.stopMoving() } catch {} } })
    try { scheduler.resumeParked && scheduler.resumeParked('warehouse') } catch {}
  }

  const P = '(-?\\d+)[ ,]+(-?\\d+)[ ,]+(-?\\d+)'
  const CHESTRE = new RegExp(`^\\W*warehouse\\s+(chest|forget)\\s+(?:at\\s+)?${P}`, 'i')
  const KEEPRE = /^\W*warehouse\s+keep\s+([a-z_]+)\s+(\d+)/i
  const WANTRE = new RegExp(`^\\W*restock\\s+(?:chest\\s+)?(?:at\\s+)?${P}\\s+([a-z_]+)\\s+(\\d+)`, 'i')
  const DROPRE = new RegExp(`^\\W*restock\\s+drop\\s+${P}\\s+([a-z_]+)`, 'i')
  const STARTRE = /^\W*(?:warehouse\s+(?:start|run|restock)|restock\s+(?:start|now))\b/i
  const STOPRE = /^\W*(?:warehouse|restock)\s+(?:stop|pause|cancel)\b/i
  const STATUSRE = /^\W*(?:warehouse|restock)\s+status\b/i
  const same = (a, b) => a.join(',') === b.join(',')
  function status() {
    const c = normalizeConfig(st.config), last = st.run.lastStop, carry = (st.run.carry || []).reduce((a, x) => a + x.n, 0)
    let holds = '?'
    try { holds = book.active(by()).length } catch {}
    return `Warehouse ${st.active ? 'running' : 'off'}: ${c.warehouse.length} chests, ${c.requests.length} requests, keep ${Object.entries(c.keep).map(([k, v]) => `${v} ${k}`).join(', ') || 'none'}` +
      `, my reservations ${holds}, carrying ${carry}${last ? `; last ${last.status} (${last.why})` : ''}.`
  }
  try {
    api.commands.add({ name: 'warehouse', help: 'warehouse chest|forget X Y Z | warehouse keep ITEM N | restock X Y Z ITEM N | restock drop X Y Z ITEM | warehouse start|status|stop', risk: 'low',
      match: (u, t) => [CHESTRE, KEEPRE, WANTRE, DROPRE, STARTRE, STOPRE, STATUSRE].some(re => re.test(t)),
      run(user, raw, norm) {
        const text = norm || String(raw || '').toLowerCase()
        let m
        if ((m = CHESTRE.exec(text))) {
          const p = [Number(m[2]), Number(m[3]), Number(m[4])]
          st.config.warehouse = (st.config.warehouse || []).filter(q => !same(q, p))
          if (m[1].toLowerCase() === 'chest') st.config.warehouse.push(p)
          save(); return say(`Warehouse chests: ${st.config.warehouse.length}.`)
        }
        if ((m = KEEPRE.exec(text))) { st.config.keep = { ...(st.config.keep || {}), [m[1].toLowerCase()]: Number(m[2]) }; save(); return say(`The warehouse keeps ${m[2]} ${m[1].toLowerCase()} that no restock takes.`) }
        if ((m = DROPRE.exec(text))) {
          const p = [Number(m[1]), Number(m[2]), Number(m[3])], item = m[4].toLowerCase()
          st.config.requests = (st.config.requests || []).filter(r => !(same(r.chest, p) && r.item === item)); save()
          return say(`Restock request for ${item} at ${p.join(' ')} dropped.`)
        }
        if ((m = WANTRE.exec(text))) {
          const p = [Number(m[1]), Number(m[2]), Number(m[3])], item = m[4].toLowerCase(), level = Number(m[5])
          st.config.requests = (st.config.requests || []).filter(r => !(same(r.chest, p) && r.item === item))
          st.config.requests.push({ chest: p, item, level }); save()
          return say(`I will keep ${level} ${item} in the chest at ${p.join(' ')} when you say "warehouse start".`)
        }
        if (STATUSRE.test(text)) return say(status())
        if (STOPRE.test(text)) {
          st.active = false; save()
          try { scheduler.cancel('warehouse', 'cancelled') } catch {}
          const n = releaseHeld('cancelled')
          return say(`Restocking stopped${n ? `, ${n} reservations released` : ''}. What I carry goes back or on at the next start.`)
        }
        if (STARTRE.test(text)) {
          const c = normalizeConfig(st.config)
          if (!c.warehouse.length) return say('The warehouse needs chests first: say "warehouse chest X Y Z".')
          if (!c.requests.length) return say('Nothing to restock yet: say "restock X Y Z ITEM N".')
          st.active = true; save(); submit()
          return say(`Restocking ${c.requests.length} chest${c.requests.length > 1 ? 's' : ''} from ${c.warehouse.length} warehouse chest${c.warehouse.length > 1 ? 's' : ''}.`)
        }
      } })
  } catch (e) { log('command not added: ' + e.message) }

  return {
    name: 'warehouse',
    start() { if (st.active) submit() },
    status: () => ({ active: st.active, config: st.config, carry: st.run.carry || [], totals: st.run.totals, lastStop: st.run.lastStop, results: st.run.results || [] }),
    state: () => st,
    book
  }
}
module.exports.meta = require('./meta.json')
module.exports.BOOK = BOOK
