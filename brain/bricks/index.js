// brain/bricks: opt-in stone brick orders (issue #737, CIV-22). From a stocked input chest (stone or cobblestone) and supplied fuel it smelts
// cobblestone at one furnace, crafts stone bricks in the bag's 2x2 grid and stores them in an output chest until that chest holds the order's
// target. The order stays open: while it is open an idle check reads the output chest now and then and makes only the new gap (bricks taken out).
//   chat: "bricks input X Y Z" | "bricks output X Y Z" | "bricks furnace X Y Z" | "bricks fuel X Y Z"  (the input and fuel chests named here
//         are permission to take their stone, cobblestone and fuel)
//         "bricks order N" (open the order, N bricks in the output chest) | "bricks status" | "bricks stop" (closes the order)
//   state: brain/state/bricks.json   loop: ./cycle.js   built on S.goto / S.fetch / S.smelt / S.craft / S.store (their skill contracts verify each step)
// Rules kept: no digging or placing (goto with dig off; inventory crafting only, so never a crafting table; never a new furnace), line of sight
// and reach for every chest and the furnace, the work zone for every position, private chests refused by S.fetch, nothing dropped, the bot's
// own stone, cobblestone and bricks are never used or counted.
'use strict'
const fs = require('fs')
const { Vec3 } = require('vec3')
const { runBricks, normalizeConfig, DEFAULTS } = require('./cycle')

const CHESTS = /(^|_)(chest|barrel)$/
const RECHECK_MS = 20 * 60000          // an open, met order looks at the output chest again after this long (idle only)
const RECHECK = new Set(['target', 'output-full', 'no-input', 'no-fuel', 'max-cycles'])   // stops that new demand or new supply can lift
const keepsOpen = (status) => RECHECK.has(status)
// an idle check that made nothing and stopped as before says nothing (no repeated "no input" every 20 minutes); Walter's own runs always answer
const silent = ({ quiet, cycles, status, last, open }) => !!(quiet && open && cycles === 0 && status === last)

// io for cycle.js from the autopilot's body skills; ctx = the scheduler task context (cancellation)
function makeIo({ bot, S, ctx }) {
  const vec = (p) => new Vec3(p[0], p[1], p[2])
  const near = (pos) => {
    if (!S.inZone(vec(pos))) return null
    const b = S.block(vec(pos)); if (!b) return null
    const d = S.eye().distanceTo(vec(pos).offset(0.5, 0.5, 0.5))
    return d <= 4.5 && S.canSee(b) ? b : null
  }
  const walk = async (pos) => { try { await S.goto(S.lookAtGoal(vec(pos), 3.5), { dig: false, escalate: false, ms: 60000 }) } catch (e) { if (S.isAbort(e)) throw e } }
  const timed = async (opening) => { let t; try { return await Promise.race([opening, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('open timeout')), 8000) })]) } finally { clearTimeout(t) } }
  const openBox = (b) => timed(bot.openContainer(b))
  return {
    checkpoint: () => ctx.checkpoint(),
    count: (name) => S.count(name),
    charcoalReserve: () => Math.max(bot.charcoalReserve?.() || 0, bot.coordCharcoalReserve?.() || 0),
    freeSlots: () => bot.inventory.emptySlotCount(),
    goto: async (pos) => {
      if (!S.inZone(vec(pos))) return false
      if (near(pos)) return true
      await walk(pos)
      return !!near(pos)
    },
    readChest: async (pos) => {
      const b = near(pos)
      if (!b) return { error: 'not in reach or not in view' }
      if (!CHESTS.test(b.name)) return { error: `expected a chest, found ${b.name}` }
      S.closeWindows()
      let w
      try {
        w = await openBox(b)
        const items = w.containerItems()
        return { stacks: items.map(i => ({ name: i.name, count: i.count })), free: Math.max(0, w.inventoryStart - items.length) }
      } catch (e) { return { error: e.message } } finally { try { w && w.close() } catch {} }
    },
    fetch: (pos, name, n) => near(pos) ? S.fetch(pos, [{ name, count: n }], { allowed: true }) : 0,
    store: (pos, name, n) => near(pos) ? S.store(pos, [{ name, count: n }]) : 0,
    smelt: (name, n, opts) => S.smelt(name, n, opts),
    // 4 stone -> 4 stone bricks fits the bag's 2x2 grid: noTable means no table is ever placed; onHandOnly means no ingredient is crafted
    craft: (name, sets) => S.craft(name, S.count(name) + sets * 4, { noTable: true, onHandOnly: true }),
    // an earlier load the order left in the job furnace (a stop while it cooked): take its stone, its unsmelted cobblestone and the fuel left
    // in it back into the bag. The caller credits only up to the load it booked; nothing else is taken out of the furnace.
    collectFurnace: async (pos) => {
      const b = near(pos)
      if (!b) return { error: 'not in reach or not in view' }
      if (b.name !== 'furnace') return { error: `expected a furnace, found ${b.name}` }
      S.closeWindows()
      let f
      try {
        f = await timed(bot.openFurnace(b))
        const out = f.outputItem(); if (out && out.name === 'stone') await f.takeOutput()
        const inp = f.inputItem(); if (inp && inp.name === 'cobblestone') await f.takeInput()
        const fuel = f.fuelItem(); if (fuel && (fuel.name === 'coal' || fuel.name === 'charcoal')) await f.takeFuel()
        return { ok: true }
      } catch (e) { if (S.isAbort(e)) throw e; return { error: e.message } } finally { try { f && f.close() } catch {} }
    },
    atFurnace: async (pos) => {
      if (!S.inZone(vec(pos))) return false
      await walk(pos)
      const f = S.furnaceNear(4)          // S.smelt uses the furnace within 4: it must be this one, or S.ensureFurnace could place a new one
      return !!(f && f.position.equals(vec(pos)) && S.inZone(f.position) && S.canSee(f))
    }
  }
}

module.exports = function register(api) {
  const { bot, scheduler, PRIORITY } = api
  const file = api.statePath('bricks.json')
  const log = (m) => api.log('bricks', m)
  const say = (t) => { try { api.say(String(t).slice(0, 230)) } catch {} }
  const now = () => (api.now ? api.now() : Date.now())
  // open: Walter's standing order; active: a run is queued or going
  let st = { open: false, active: false, config: { ...DEFAULTS }, run: {}, checkedAt: 0 }
  try { const saved = JSON.parse(fs.readFileSync(file, 'utf8')); st = { ...st, ...saved, config: { ...st.config, ...(saved.config || {}) } } } catch {}
  const save = () => { try { const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(st, null, 1)); fs.renameSync(tmp, file) } catch (e) { log('save failed: ' + e.message) } }

  // what of the order is not where it belongs when a run stops or the order closes: said with the stop, so Walter knows (real-physics lab,
  // bricks 3: a corridor shut while the bot carried 16 fresh bricks and the line said only "Order closed.")
  function carrying() {
    const r = st.run || {}, parts = []
    const inBag = (name) => { try { return bot.inventory.items().filter(i => i.name === name).reduce((a, i) => a + i.count, 0) } catch { return Infinity } }     // no bag yet (not spawned): the booked figures
    const owed = Math.min(r.owed || 0, inBag('stone_bricks'))
    if (owed > 0) parts.push(`${owed} stone bricks made for the order are in my bag; "bricks order" stores them first`)
    for (const name of ['stone', 'cobblestone']) { const n = Math.min((r.held || {})[name] || 0, inBag(name)); if (n > 0) parts.push(`${n} ${name} of the order ${n === 1 ? 'is' : 'are'} in my bag`) }
    const load = r.furnace && r.furnace.cobblestone
    if (load > 0) parts.push(`${load} cobblestone of the order went into the furnace at ${(st.config.furnace || []).join(' ')} and wait there; "bricks order" collects them`)
    return parts.length ? ' ' + parts.join('; ') + '.' : ''
  }

  async function run(ctx, { quiet = false } = {}) {
    const S = bot._ap && bot._ap.S
    if (!S) { st.active = false; save(); say('Bricks: my body skills are not loaded, so I cannot run the order.'); return { status: 'done' } }
    const last0 = st.run.lastStop && st.run.lastStop.status
    let r
    try {
      r = await S.withCtx(ctx, () => runBricks(makeIo({ bot, S, ctx }), st.config, st.run, { save, log, resumed: !!ctx.resumed }))
    } catch (e) {
      save()
      if (e && e.name === 'AbortError') throw e        // paused or stopped: the state is kept
      st.active = false; st.open = false; st.checkedAt = now(); save(); log('error ' + (e && e.stack || e)); say(`Bricks stopped: ${e.message}. Order closed.`); return { status: 'done' }
    } finally { try { S.closeWindows(); S.stopMoving() } catch {} }
    st.active = false; st.checkedAt = now()
    if (!keepsOpen(r.status)) st.open = false       // needs Walter (unreachable, refused, no furnace, stalled, ...): the order closes
    save()
    if (silent({ quiet, cycles: r.cycles, status: r.status, last: last0, open: st.open })) return { status: 'done' }
    const t = st.run.totals || {}
    say(`Bricks ${r.status}: ${r.why}. ${r.cycles} cycles this run, ${t.deposited || 0} stored in all.${st.open ? '' : ' Order closed.'}${carrying()}`)
    return { status: 'done' }
  }
  function submit(opts = {}) {
    scheduler.submit({ name: 'bricks', key: 'bricks', priority: PRIORITY.FURNACE, onUserStop: 'park', run: (ctx) => run(ctx, opts), abort: () => { try { bot._ap.S.stopMoving() } catch {} } })
    try { scheduler.resumeParked && scheduler.resumeParked('bricks') } catch {}
  }
  // new demand: an open order whose last run ended on a stop new demand or supply can lift looks again, idle only, every RECHECK_MS
  const due = () => !!(st.open && !st.active && st.run.lastStop && keepsOpen(st.run.lastStop.status) && now() - (st.checkedAt || 0) >= RECHECK_MS)
  try {
    scheduler.routine({
      name: 'bricks', priority: PRIORITY.FURNACE_IDLE, idleOnly: true, intervalMs: 60000, enabledFn: () => !!st.open, due,
      make: () => ({ name: 'bricks', key: 'bricks', abort: () => { try { bot._ap.S.stopMoving() } catch {} }, run: (ctx) => run(ctx, { quiet: true }) })
    })
  } catch (e) { log('routine not added: ' + e.message) }

  const POSRE = /\bbricks?\s+(input|output|furnace|fuel)\s+(?:chest\s+)?(?:at\s+)?(-?\d+)[ ,]+(-?\d+)[ ,]+(-?\d+)/i
  // "make N stone bricks" stays the crafting module's (a one-off craft from the bag); an order is always "bricks order N"
  const ORDERRE = /^\W*(?:stone\s+)?bricks?\s+(?:order|start|run|resume)\b(?:\D*(\d+))?/i
  const STOPRE = /^\W*(?:(?:stone\s+)?bricks?\s+(?:stop|cancel|pause)|stop\s+(?:making\s+)?(?:stone\s+)?bricks)\b/i
  const STATUSRE = /^\W*(?:stone\s+)?bricks?\s+status\b/i
  function status() {
    const c = normalizeConfig(st.config), t = st.run.totals || {}, last = st.run.lastStop
    return `Bricks order ${st.open ? 'open' : 'closed'}${st.active ? ', running' : ''}: target ${c.target}, chest ${st.run.stock ?? '?'}, crafted ${t.crafted || 0}, stored ${t.deposited || 0}` +
      `${last ? `; last stop ${last.status} (${last.why})` : ''}${['input', 'output'].filter(k => !st.config[k]).map(k => `; no ${k} chest`).join('')}.`
  }
  try {
    api.commands.add({ name: 'bricks', help: 'bricks input|output|furnace|fuel X Y Z | bricks order N | bricks status | bricks stop', risk: 'low',
      match: (u, t) => POSRE.test(t) || ORDERRE.test(t) || STOPRE.test(t) || STATUSRE.test(t),
      run(user, raw, norm) {
        const text = norm || String(raw || '').toLowerCase()
        const pm = POSRE.exec(text)
        if (pm) { const k = pm[1].toLowerCase(); st.config[k] = [Number(pm[2]), Number(pm[3]), Number(pm[4])]; save(); return say(`Bricks ${k} set to ${st.config[k].join(' ')}.`) }
        if (STATUSRE.test(text)) return say(status())
        if (STOPRE.test(text)) { st.open = false; st.active = false; save(); try { scheduler.cancel('bricks', 'cancelled') } catch {} return say(`Brick order closed. Say "bricks order N" to open one.${carrying()}`) }
        const om = ORDERRE.exec(text)
        if (om) {
          if (om[1]) st.config.target = Number(om[1])
          const gap = ['input', 'output'].filter(k => !st.config[k])
          if (gap.length) return say(`Bricks need chests first: say "bricks ${gap[0]} X Y Z".`)
          st.open = true; st.active = true; save(); submit()
          return say(`Brick order open: I keep the output chest at ${normalizeConfig(st.config).target} stone bricks and make only what is missing.`)
        }
      } })
  } catch (e) { log('command not added: ' + e.message) }

  return {
    name: 'bricks',
    // a run that was going when the bot restarted goes on (Walter opened the order); nothing starts on its own otherwise
    start() { if (st.open && st.active) submit() },
    status: () => ({ open: st.open, active: st.active, config: st.config, stock: st.run.stock, totals: st.run.totals, held: st.run.held, lastStop: st.run.lastStop, cycles: (st.run.cycles || []).slice(-4) }),
    state: () => st,
    due
  }
}
module.exports.meta = require('./meta.json')
module.exports.makeIo = makeIo
module.exports.RECHECK_MS = RECHECK_MS
module.exports.silent = silent
module.exports.keepsOpen = keepsOpen
