// brain/kits: opt-in expedition kits from the shared warehouse, and replacement of a kit lost on an expedition (issue #738, CIV-23).
// Off until Walter names a kit chest, a loadout and says start (or reports a loss). The kit is drawn only from the warehouse's named chests
// ("warehouse chest X Y Z" in brain/warehouse is the permission) above its protected reserve, through the warehouse's shared book.
//   chat: "kit chest X Y Z" | "kit add ITEM N" | "kit drop ITEM" | "kit preset" (bread, iron pickaxe, torches, cobblestone) | "kit clear"
//         "kit start" (provision now) | "kit lost" (the kit was lost on an expedition: replace it) | "kit retry" (after a block)
//         "kit status" | "kit stop"
//   state: brain/state/kits.json   book: the warehouse book (bot-shared/warehouse-book.json)   loop: ./kit.js over brain/warehouse/restock.js
'use strict'
const fs = require('fs')
const { makeIo } = require('../charcoal')
const { openBook } = require('../warehouse/book')
const WAREHOUSE = require('../warehouse')
const { runKit, normalizeKit, openRequest, unblock, PRESET, IRREPLACEABLE, ownsKitHold } = require('./kit')

const mmss = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}m ${s % 60}s` }

module.exports = function register(api) {
  const { bot, scheduler, PRIORITY } = api
  const file = api.statePath('kits.json')
  const log = (m) => api.log('kits', m)
  const say = (t) => { try { api.say(String(t).slice(0, 230)) } catch {} }
  const now = () => (api.now ? api.now() : Date.now())
  const by = () => (bot && bot.username) || 'bot'
  const book = openBook(api.warehouseBook || WAREHOUSE.BOOK, { now })
  let st = { active: false, config: { kitChest: null, loadout: [] }, run: {} }
  try { const saved = JSON.parse(fs.readFileSync(file, 'utf8')); st = { ...st, ...saved, config: { ...st.config, ...(saved.config || {}) } } } catch {}
  const save = () => { try { const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(st, null, 1)); fs.renameSync(tmp, file) } catch (e) { log('save failed: ' + e.message) } }
  const source = () => { try { return (bot.warehouseConfig && bot.warehouseConfig()) || {} } catch { return {} } }
  const releaseHeld = (why) => { try { return book.release(by(), why, ownsKitHold).length } catch (e) { log('release failed: ' + e.message); return 0 } }
  // a changed kit, kit chest or warehouse is a new situation: a block from repeated failures is lifted
  const changed = () => unblock(st.run)

  async function run(ctx) {
    const S = bot._ap && bot._ap.S
    if (!S) { st.active = false; save(); say('Kits: my body skills are not loaded, so I cannot pack a kit.'); return { status: 'done' } }
    let r
    try {
      r = await S.withCtx(ctx, () => runKit(makeIo({ bot, S, ctx }), st.config, st.run, { book, by: by(), source: source(), save, log, now }))
    } catch (e) {
      save()
      if (e && e.name === 'AbortError') throw e          // paused or stopped: the state is kept, carried items go on at the next start
      st.active = false; releaseHeld('error'); save(); log('error ' + (e && e.stack || e)); say(`Kit stopped: ${e.message}`); return { status: 'done' }
    } finally { try { S.closeWindows(); S.stopMoving() } catch {} }
    st.active = false; save()
    const rec = r.record
    if (r.status === 'ready') say(`Kit ${rec.reason === 'replacement' ? 'replaced' : 'ready'} in ${mmss(rec.readinessMs)}, checked in the chest: ${rec.lines.map(l => `${l.after} ${l.item}`).join(', ')}.`)
    else if (r.status === 'blocked') say(`Kit blocked: ${r.why}. Say "kit retry" once the warehouse has it.`)
    else say(`Kit ${r.status}: ${r.why}`)
    return { status: 'done' }
  }
  function submit() {
    scheduler.submit({ name: 'kits', key: 'kits', priority: PRIORITY.FURNACE, onUserStop: 'park', run, abort: () => { try { bot._ap.S.stopMoving() } catch {} } })
    try { scheduler.resumeParked && scheduler.resumeParked('kits') } catch {}
  }
  // a provisioning request: the readiness clock starts now and runs until the kit chest is read back full
  function request(reason) {
    const c = normalizeKit(st.config)
    if (!c.kitChest) return say('The kit needs a chest first: say "kit chest X Y Z".')
    if (!c.loadout.length) return say('The kit is empty: say "kit add ITEM N" or "kit preset".')
    if (st.run.blocked) return say(`Kit blocked: ${st.run.blocked}. Say "kit retry" once the warehouse has it.`)
    openRequest(st.run, reason, now)
    st.active = true; save(); submit()
    return say(reason === 'replacement' ? 'Replacing the lost kit from the warehouse.' : `Packing the kit: ${c.loadout.map(l => `${l.count} ${l.item}`).join(', ')}.`)
  }

  const P = '(-?\\d+)[ ,]+(-?\\d+)[ ,]+(-?\\d+)'
  const CHESTRE = new RegExp(`^\\W*kit\\s+chest\\s+(?:at\\s+)?${P}`, 'i')
  const ADDRE = /^\W*kit\s+add\s+([a-z0-9_]+)\s+(\d+)/i
  const DROPRE = /^\W*kit\s+(?:drop|remove)\s+([a-z0-9_]+)/i
  const PRESETRE = /^\W*kit\s+preset\b/i
  const CLEARRE = /^\W*kit\s+clear\b/i
  const STARTRE = /^\W*kit\s+(?:start|pack|provision|prepare)\b/i
  const LOSTRE = /^\W*kit\s+(?:lost|replace)\b/i
  const RETRYRE = /^\W*kit\s+retry\b/i
  const STOPRE = /^\W*kit\s+(?:stop|cancel|pause)\b/i
  const STATUSRE = /^\W*kit\s+status\b/i
  function status() {
    const c = normalizeKit(st.config), last = (st.run.history || []).at(-1), p = st.run.prov
    return `Kit ${st.active ? 'packing' : st.run.blocked ? 'blocked' : 'idle'}: chest ${c.kitChest ? c.kitChest.join(' ') : 'none'}, ${c.loadout.map(l => `${l.count} ${l.item}`).join(', ') || 'no loadout'}` +
      `${p ? `; open request (${p.reason}, ${p.attempts} tries)` : ''}${last ? `; last ${last.status}${last.readinessMs != null ? ` in ${mmss(last.readinessMs)}` : ''}` : ''}.`
  }
  try {
    api.commands.add({ name: 'kits', help: 'kit chest X Y Z | kit add ITEM N | kit drop ITEM | kit preset | kit clear | kit start | kit lost | kit retry | kit status | kit stop', risk: 'low',
      match: (u, t) => [CHESTRE, ADDRE, DROPRE, PRESETRE, CLEARRE, STARTRE, LOSTRE, RETRYRE, STOPRE, STATUSRE].some(re => re.test(t)),
      run(user, raw, norm) {
        const text = norm || String(raw || '').toLowerCase()
        let m
        if ((m = CHESTRE.exec(text))) { st.config.kitChest = [Number(m[1]), Number(m[2]), Number(m[3])]; changed(); save(); return say(`Kit chest set to ${st.config.kitChest.join(' ')}. I only ever add to it.`) }
        if ((m = ADDRE.exec(text))) {
          const item = m[1].toLowerCase(), count = Number(m[2])
          if (IRREPLACEABLE.test(item)) return say(`No ${item} in a kit: it cannot be replaced if the kit is lost.`)
          if (!(count > 0)) return say('A kit line needs a count above 0.')
          st.config.loadout = (st.config.loadout || []).filter(l => l.item !== item).concat([{ item, count }]); changed(); save()
          return say(`Kit: ${count} ${item}.`)
        }
        if ((m = DROPRE.exec(text))) { const item = m[1].toLowerCase(); st.config.loadout = (st.config.loadout || []).filter(l => l.item !== item); changed(); save(); return say(`${item} is out of the kit.`) }
        if (PRESETRE.test(text)) { st.config.loadout = PRESET.map(l => ({ ...l })); changed(); save(); return say(`Kit: ${PRESET.map(l => `${l.count} ${l.item}`).join(', ')}.`) }
        if (CLEARRE.test(text)) { st.config.loadout = []; changed(); save(); return say('The kit is empty.') }
        if (STATUSRE.test(text)) return say(status())
        if (STOPRE.test(text)) {
          st.active = false; st.run.prov = null; save()
          try { scheduler.cancel('kits', 'cancelled') } catch {}
          const n = releaseHeld('cancelled')
          return say(`Kit packing stopped${n ? `, ${n} reservations released` : ''}. What I carry goes back or on at the next start.`)
        }
        if (RETRYRE.test(text)) { changed(); save(); return request(st.run.prov ? st.run.prov.reason : 'start') }
        if (LOSTRE.test(text)) return request('replacement')
        if (STARTRE.test(text)) return request('start')
      } })
  } catch (e) { log('command not added: ' + e.message) }

  return {
    name: 'kits',
    start() { if (st.active) submit() },
    status: () => ({ active: st.active, config: st.config, blocked: st.run.blocked || null, prov: st.run.prov || null, carry: (st.run.restock && st.run.restock.carry) || [], history: (st.run.history || []).slice(-4) }),
    state: () => st,
    book
  }
}
module.exports.meta = require('./meta.json')
