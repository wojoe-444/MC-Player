// brain/negotiate: a bot's trading with its teammates over the shared board (issue #463, roadmap #439 R4 Society; docs/NEGOTIATE.md). Opt-in and inert by default.
//
//   On only when: BOT_NEGOTIATE=1 (the offline bed sets it in a campaign created with --board --negotiate) AND the board module is on (bot._board). Otherwise it returns nothing, defines nothing, registers no
//   command and no pilot option: a bot without it, and every live game, is exactly what it was. BOT_NEGOTIATE=0 forces it off.
//
//   What it adds: bot._negotiate = { want, ask, offerTo, cancel, handover, status, tick }, a 2 s tick that answers the board (never a scheduler task: it moves nothing),
//     chat commands for Walter ("trade status", "ask smeo for 20 glass", "offer 8 glass to smeo", "cancel trade", "trade handover"; owner only, like every command),
//     and two pilot options: trade-ask (instant: publish a registered want, one line of chat) and trade-handover (idle only, through the director's own gates: nothing running, Walter quiet).
//   What it never does: speak for the teammate (lines are templates about its own acts, under a budget), take anything, walk, dig, place, or use the free-time slot (the director never runs during the
//   autopilot's whimsy step; a hand-over waits for idle time and only happens with the teammate already in reach and in sight).
//   The negotiation rules are in engine.js, the words in lines.js, the world act in handover.js.
'use strict'
const fs = require('fs')
const path = require('path')
const Engine = require('./engine')
const { createTossAdapter } = require('./handover')

module.exports = function register(api) {
  const { bot } = api
  const env = process.env
  const log = (m) => { try { if (api.log) api.log('negotiate', m) } catch { /* logging never matters */ } }
  const on = env.BOT_NEGOTIATE !== '0' && (api.negotiateOn === true || env.BOT_NEGOTIATE === '1')
  if (!on) return undefined
  if (!bot._board) { log('no shared board: negotiation stays off (it needs a two-player campaign with a board)'); return undefined }
  const board = bot._board, me = board.writer

  const statePath = api.statePath ? api.statePath('negotiate.json') : null
  const read = () => { try { return statePath ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : null } catch { return null } }
  const persist = (s) => { if (!statePath) return; fs.mkdirSync(path.dirname(statePath), { recursive: true }); const tmp = statePath + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(s)); fs.renameSync(tmp, statePath) }
  const cfg = api.negotiateCfg || (() => { try { const p = api.profile && api.profile.get(); return (p && p.trade) || {} } catch { return {} } })()

  const bag = () => { const out = {}; try { for (const i of bot.inventory.items()) out[i.name] = (out[i.name] || 0) + i.count } catch { /* no inventory yet */ } return out }
  const names = (w) => (cfg.names && cfg.names[w]) || (w.charAt(0).toUpperCase() + w.slice(1))
  const accounts = (w) => (cfg.names && cfg.names[w]) || ({ ozo: 'OzoOffline', smeo: 'SmeoOffline' })[w]
  const say = (t) => { if (api.say) api.say(t) }
  const now = api.now || Date.now

  const engine = Engine.createNegotiator({ me, board, memory: () => (bot._memory && bot._memory.experience) || null, bag, now, say, state: read(), persist, cfg, log: (m) => log(m), names })
  const adapter = api.negotiateAdapter || createTossAdapter({ bot, api, names: accounts })
  const door = {
    me, want: engine.want, ask: engine.ask, offerTo: engine.offerTo, cancel: engine.cancel, tick: engine.tick, status: engine.status, nextHandover: engine.nextHandover,
    handover: () => engine.handover(adapter),
    permission: () => board.permission(),                  // a hold is never permission, here as on the board
  }
  bot._negotiate = door

  // ---- chat: Walter's words only (the dispatcher already restricts commands to the owner). A teammate's chat line changes nothing: acts are board records, chat is a courtesy.
  const mateOf = (word) => { const s = board.summary(); const ws = s && s.ok ? Object.keys(s.writers).filter(w => w !== me) : []; const w = String(word).toLowerCase(); return ws.find(m => w === m || w.startsWith(m) || m.startsWith(w)) || null }
  const item = (s) => String(s).trim().replace(/\s+/g, '_')
  const WHY = { 'nothing-spare': "I can't spare any of that right now.", 'never-traded': "I don't trade that away.", 'unknown-teammate': "I don't know who that is on the board.", 'too-many-offers': 'I already have enough offers open.', 'no-memory': "I can't keep promises yet, so I won't make any.", off: 'Trading is off for me.' }
  const reply = (t) => say(String(t).slice(0, 200))
  // Walter's words only: a command run for anybody else does nothing (the chat dispatcher already routes only the owner's lines; this is the second lock)
  const ownerOnly = (fn) => function (user, ...rest) { if (api.ownerName && user !== api.ownerName) return; return fn.call(this, user, ...rest) }
  function addCommands() {
    if (!api.commands || typeof api.commands.add !== 'function') return
    api.commands.add({ name: 'trade-status', help: 'trade status', match: /^trades?(?: status)?$/, run: ownerOnly(function () { reply('Trades: ' + engine.summaryLines().join('; ') + '.') }) })
    api.commands.add({
      name: 'trade-ask', help: 'ask <teammate> for <n> <item>', match: /^ask (\w+) for (\d+) ([a-z_ ]+)$/,
      run: ownerOnly(function (user, text, t) {
        const m = /^ask (\w+) for (\d+) ([a-z_ ]+)$/.exec(String(t || '').toLowerCase()); if (!m) return
        const mate = mateOf(m[1]); if (!mate) return reply("I don't see that teammate on the board.")
        const w = engine.want(item(m[3]), Number(m[2])); if (!w.ok) return reply(`I can't ask for that: ${w.reason}.`)
        const r = engine.ask({ item: item(m[3]), force: true }); if (!r.ok && r.why !== 'nothing-to-ask') reply(`I couldn't ask just now (${r.why}).`)
      })
    })
    api.commands.add({
      name: 'trade-offer', help: 'offer <n> <item> to <teammate>', match: /^offer (\d+) ([a-z_ ]+) to (\w+)$/,
      run: ownerOnly(function (user, text, t) {
        const m = /^offer (\d+) ([a-z_ ]+) to (\w+)$/.exec(String(t || '').toLowerCase()); if (!m) return
        const mate = mateOf(m[3]); if (!mate) return reply("I don't see that teammate on the board.")
        const r = engine.offerTo(mate, item(m[2]), Number(m[1])); if (!r.ok) reply(WHY[r.why] || `I couldn't offer that (${r.why}).`)
        else if (r.partial) reply(`I could only offer ${r.quantity} of the ${m[1]}.`)
      })
    })
    api.commands.add({ name: 'trade-cancel', help: 'cancel trade', risk: 'high', match: /^cancel (?:the |my )?trades?$/, run: ownerOnly(function () { const r = engine.cancel({ ref: 'all', why: 'Walter asked me to call it off' }); if (r.kept && r.kept.length) reply('Some trades are already handed over; those I can only confirm or dispute.'); else if (!r.cancelled.length) reply('No trades to cancel.') }) })
    api.commands.add({ name: 'trade-handover', help: 'trade handover', risk: 'high', match: /^(?:trade handover|hand over the trade)$/, run: ownerOnly(function () { door.handover().then(r => { if (!r.ok && r.why !== 'nothing-to-hand-over') reply(`Not handed over yet: ${r.why}.`) }).catch(e => log('handover: ' + e.message)) }) })
  }
  addCommands()

  // ---- pilot: two options, added when the pilot has started. Eligibility is code; the director's own gates (idle, quiet, rate) apply to the hand-over.
  let optionsAdded = false
  function addOptions() {
    if (optionsAdded || !api.pilot || typeof api.pilot.addOption !== 'function') return
    api.pilot.addOption({
      id: 'trade-ask', desc: 'ask the teammate for something I decided I need (one short line, one board request)', instant: true, auto: true, risk: 'low', cooldownMs: 60000, weight: 1,
      eligible: ({ st, snap } = {}) => engine.hasWantToAsk() ||
        (st && !st.running && !st.queue?.length && snap?.health >= 12 && engine.paneShortage() > 0) || 'nothing wanted',
      async run() { const r = engine.ask({ pilot: true }); return { ok: !!r.ok, note: r.ok ? `asked for ${r.quantity} ${r.item}` : String(r.why) } }
    })
    api.pilot.addOption({
      id: 'trade-handover', desc: 'hand the agreed items to the teammate who is standing right here', auto: true, risk: 'low', cooldownMs: 20000, weight: 3,
      eligible: () => { const n = engine.nextHandover(); if (!n) return 'no agreed hand-over'; const c = adapter.canGive({ to: n.to, item: n.item, units: n.units }); return c.ok ? true : c.reason },
      async run() { const r = await door.handover(); return { ok: !!r.ok, note: r.ok ? `handed over (${r.delivered})` : String(r.why) } }
    })
    optionsAdded = true
  }

  let timer = null, bakery
  // Registration precedes every module's start(), including the autopilot.
  const settlement = env.BOT_SETTLEMENT && require('../joint/settlement').install(api, engine)
  return {
    name: 'negotiate',
    start() {
      addOptions()
      try { bakery = require('../joint/bakery').install(api, engine, settlement) } catch (e) { log('bakery disabled: ' + e.message) }
      timer = setInterval(() => { try { engine.tick() } catch (e) { log('tick: ' + e.message) } }, 2000); if (timer.unref) timer.unref()
      log(`trading on the board as ${me}`)
    },
    stop() {
      bakery?.stop()
      if (timer) clearInterval(timer); timer = null
      try { if (api.pilot && api.pilot.removeOption) { api.pilot.removeOption('trade-ask'); api.pilot.removeOption('trade-handover') } } catch { /* pilot gone */ }
      if (bot._negotiate === door) delete bot._negotiate
    },
    status() { return bakery ? { ...engine.status(), bakery: bakery.status() } : engine.status() },
    // the chat line of a teammate is never an act: nothing here reads it
    onChat() { return false },
    _engine: engine, _adapter: adapter,
  }
}
module.exports.meta = require('./meta.json')
