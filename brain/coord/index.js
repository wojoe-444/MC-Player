// brain/coord: opt-in demand-based coordination of settlement work across bots (issue #739, CIV-24). See README.md.
'use strict'
const fs = require('fs')
const path = require('path')
const { Vec3 } = require('vec3')
const { openPlan } = require('./plan')
const { runCoord } = require('./engine')
const { makeJobs } = require('./jobs')
const { openBook } = require('../warehouse/book')
const { normalizeKit } = require('../kits/kit')
const { normalizeOrder } = require('../supply/order')
const common = require('../routines/common')

const PLAN = process.env.BOT_COORD_PLAN || path.join(__dirname, '..', '..', '..', 'bot-shared', 'settlement-plan.json')
const BOOK = process.env.BOT_WAREHOUSE_BOOK || path.join(__dirname, '..', '..', '..', 'bot-shared', 'warehouse-book.json')
const RECHECK_MS = 2 * 60000
const JOBS = ['bricks', 'charcoal', 'restock', 'kits', 'supply']
const STATE_OF = { bricks: 'bricks.json', charcoal: 'charcoal.json', warehouse: 'warehouse.json', kits: 'kits.json', supply: 'supply.json' }
const ALIAS = { kit: 'kits', trade: 'supply' }

// the plan targets for one job, copied from that job's own saved settings; kits and trade orders draw on the warehouse's chests and reserves
function targetsFrom(job, saved, priority, warehouseSaved) {
  const c = (saved && saved.config) || {}
  const wh = (warehouseSaved && warehouseSaved.config) || {}
  if (job === 'kits') {
    const k = normalizeKit(c)
    if (!k.kitChest || !k.loadout.length) return { why: 'set the kit chest and loadout first ("kit chest X Y Z", "kit add ITEM N")' }
    if (!(wh.warehouse || []).length) return { why: 'name the warehouse chests first ("warehouse chest X Y Z")' }
    return { targets: [{ job, item: 'kit', chest: k.kitChest, level: k.loadout.reduce((a, l) => a + l.count, 0), priority, params: { loadout: k.loadout.map(l => ({ item: l.item, count: l.count })), warehouse: wh.warehouse, keep: wh.keep || {} } }] }
  }
  if (job === 'supply') {
    const o = normalizeOrder(c)
    if (!o.orderChest || !o.item || !o.level || !o.maxEach || !o.budget) return { why: 'set the trade order first (chest, item and count, price and budget)' }
    if (!(wh.warehouse || []).length) return { why: 'name the warehouse chests first ("warehouse chest X Y Z")' }
    const sell = o.sellCrop ? { sellCrop: o.sellCrop, sellMax: o.sellMax } : {}
    return { targets: [{ job, item: o.item, chest: o.orderChest, level: o.level, priority, params: { warehouse: wh.warehouse, keep: wh.keep || {}, maxEach: o.maxEach, budget: o.budget, ...sell } }] }
  }
  if (job === 'bricks') {
    if (!c.output || !c.input) return { why: 'set the bricks input and output chests first ("bricks input X Y Z", "bricks output X Y Z")' }
    return { targets: [{ job, item: 'stone_bricks', chest: c.output, level: c.target || 64, priority, params: { input: c.input, furnace: c.furnace, fuel: c.fuel, batch: c.batch } }] }
  }
  if (job === 'charcoal') {
    if (!c.output || !c.logs || !c.furnace) return { why: 'set the charcoal logs, output and furnace first' }
    return { targets: [{ job, item: 'charcoal', chest: c.output, level: c.target || 16, priority, params: { logs: c.logs, furnace: c.furnace, batch: c.batch, restartFuel: c.restartFuel } }] }
  }
  const reqs = c.requests || []
  if (!(c.warehouse || []).length || !reqs.length) return { why: 'name warehouse chests and a restock request first' }
  return { targets: reqs.map(r => ({ job: 'restock', item: r.item, chest: r.chest, level: r.level, priority, params: { warehouse: c.warehouse, keep: (c.keep || {})[r.item], maxTrip: c.maxTrip } })) }
}

module.exports = function register(api) {
  const { bot, scheduler, PRIORITY } = api
  const file = api.statePath('coord.json')
  const log = (m) => api.log('coord', m)
  const say = (t) => { try { api.say(String(t).slice(0, 230)) } catch {} }
  const now = () => (api.now ? api.now() : Date.now())
  const by = () => (bot && bot.username) || 'bot'
  const plan = openPlan(api.coordPlan || PLAN, { now })
  const book = openBook(api.warehouseBook || BOOK, { now })
  let st = { active: false, jobs: {}, lastRun: 0, lastStop: null }
  try { st = { ...st, ...JSON.parse(fs.readFileSync(file, 'utf8')) } } catch {}
  if (bot) bot.coordCharcoalReserve = () => st.jobs.restartFuel || 0
  const save = () => { try { const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(st, null, 1)); fs.renameSync(tmp, file) } catch (e) { log('save failed: ' + e.message) } }
  const readState = (name) => { try { return JSON.parse(fs.readFileSync(api.statePath(name), 'utf8')) } catch { return null } }
  const busy = (job) => { const s = readState(STATE_OF[job]); return !!(s && (s.active || s.open)) }
  const release = (why) => { try { return plan.release(by(), why).length } catch (e) { log('release failed: ' + e.message); return 0 } }

  function makeBody(S, ctx) {
    const bricksIo = require('../bricks').makeIo({ bot, S, ctx })
    const charcoalIo = require('../charcoal').makeIo({ bot, S, ctx })
    const vec = (p) => new Vec3(p[0], p[1], p[2])
    const io = { ...bricksIo, inZone: (p) => S.inZone(vec(p)), danger: () => common.danger(bot, { minHealth: 8, radius: 8 }), here: () => bot.entity && bot.entity.position }
    const marketFor = () => bot.villagerTrader ? require('../supply/market')({ trader: bot.villagerTrader, ctx, log }) : null
    return { io, ioFor: (job) => job === 'bricks' ? bricksIo : charcoalIo, marketFor }
  }

  async function run(ctx, { quiet = false } = {}) {
    const S = bot._ap && bot._ap.S
    if (!S) { st.active = false; save(); say('Settlement work: my body skills are not loaded.'); return { status: 'done' } }
    const last = st.lastStop && st.lastStop.status
    let r
    try {
      const { io, ioFor, marketFor } = makeBody(S, ctx)
      const jobs = makeJobs({ ioFor, marketFor, state: st.jobs, save, log, book, by: by(), busy, now, warehouseKeep: item => bot.warehouseConfig?.().keep?.[item] || 0 })
      r = await S.withCtx(ctx, () => runCoord(io, plan, { by: by(), jobs, save, log, now }))
    } catch (e) {
      st.lastRun = now()
      if (e && e.name === 'AbortError') {
        if (['user-stop', 'cancelled', 'replaced'].includes(e.reason)) { st.active = false; release('cancelled') }
        save(); throw e
      }
      release('error'); st.lastStop = { status: 'error', why: e.message }; save(); log('error ' + (e && e.stack || e)); say(`Settlement work stopped: ${e.message}`); return { status: 'done' }
    } finally { try { S.closeWindows(); S.stopMoving() } catch {} try { bot.villagerTrader && bot.villagerTrader.abort() } catch {} }
    st.lastRun = now(); st.lastStop = { status: r.status, why: r.why }; save()
    if (quiet && r.batches === 0 && r.status === last) return { status: 'done' }
    const made = r.results.reduce((a, x) => a + Math.max(0, x.gain || 0), 0)
    say(`Settlement work ${r.status}: ${r.batches} batch${r.batches === 1 ? '' : 'es'}, ${made} more in the chests. ${r.why}`)
    return { status: 'done' }
  }
  const task = (quiet) => ({ name: 'coord', key: 'coord', onUserStop: 'cancel', run: (ctx) => run(ctx, { quiet }), abort: () => { try { bot._ap.S.stopMoving() } catch {} try { bot.villagerTrader && bot.villagerTrader.abort() } catch {} } })
  function submit() { scheduler.submit({ ...task(false), priority: PRIORITY.FURNACE }) }
  const due = () => !!(st.active && now() - (st.lastRun || 0) >= RECHECK_MS)
  try {
    scheduler.routine({ name: 'coord', priority: PRIORITY.FURNACE_IDLE, idleOnly: true, intervalMs: 60000, enabledFn: () => !!st.active, due, make: () => task(true) })
  } catch (e) { log('routine not added: ' + e.message) }

  const ADDRE = /^\W*coord\s+add\s+(bricks|charcoal|restock|kits?|supply|trade)\b(?:\s+priority\s+(-?\d+))?/i
  const DROPRE = /^\W*coord\s+(?:drop|cancel)\s+(\S+)/i
  const STARTRE = /^\W*coord\s+(?:start|resume|run)\b/i
  const STOPRE = /^\W*coord\s+(?:stop|pause|off)\b/i
  const STATUSRE = /^\W*coord\s+(?:status|plan)\b/i
  function status() {
    let open = [], claims = [], out = { total: 0 }
    try { open = plan.open(); claims = plan.claims(); out = plan.output() } catch (e) { return `Settlement plan unreadable: ${e.message}` }
    const line = open.slice(0, 4).map(t => `${t.id} p${t.priority}${claims.find(c => c.target === t.id) ? ` (${claims.find(c => c.target === t.id).by})` : ''}`).join(', ')
    return `Coordination ${st.active ? 'on' : 'off'}: ${open.length} open targets${line ? `: ${line}` : ''}; ${out.total} made in all (read from the chests)${st.lastStop ? `; my last run ${st.lastStop.status}` : ''}.`
  }
  try {
    api.commands.add({ name: 'coord', help: 'coord add bricks|charcoal|restock|kits|supply [priority N] | coord drop ID|JOB|all | coord start|stop|status', risk: 'low',
      match: (u, t) => [ADDRE, DROPRE, STARTRE, STOPRE, STATUSRE].some(re => re.test(t)),
      run(user, raw, norm) {
        const text = norm || String(raw || '').toLowerCase()
        let m
        if ((m = ADDRE.exec(text))) {
          const job = ALIAS[m[1].toLowerCase()] || m[1].toLowerCase(), priority = m[2] ? Number(m[2]) : 0
          const got = targetsFrom(job, readState(STATE_OF[job === 'restock' ? 'warehouse' : job]), priority, readState(STATE_OF.warehouse))
          if (!got.targets) return say(`Cannot add ${job}: ${got.why}.`)
          const ids = got.targets.map(t => plan.setTarget(t, user).id)
          return say(`Shared plan: ${ids.length} ${job} target${ids.length > 1 ? 's' : ''} at priority ${priority}. Each of us works the gap we read in the chest.`)
        }
        if ((m = DROPRE.exec(text))) {
          const w = m[1].toLowerCase()
          const hit = plan.open().filter(t => w === 'all' || t.id.toLowerCase() === w || t.job === w)
          for (const t of hit) plan.cancel(t.id, user)
          return say(hit.length ? `Cancelled ${hit.length} target${hit.length > 1 ? 's' : ''}; nobody works ${hit.length > 1 ? 'them' : 'it'} again until re-added.` : `No open target matches ${w}.`)
        }
        if (STATUSRE.test(text)) return say(status())
        if (STOPRE.test(text)) {
          st.active = false; save()
          try { scheduler.cancel('coord', 'cancelled') } catch {}
          const n = release('cancelled')
          return say(`I stopped settlement work${n ? ` and released ${n} claim${n > 1 ? 's' : ''}` : ''}. The other bot can carry on.`)
        }
        if (STARTRE.test(text)) {
          if (!plan.open().length) return say('The shared plan has no open targets: say "coord add bricks|charcoal|restock|kits|supply".')
          st.active = true; save(); submit()
          return say('I will take the open settlement targets by priority and demand.')
        }
      } })
  } catch (e) { log('command not added: ' + e.message) }

  return {
    name: 'coord',
    start() { if (st.active) submit() },
    status: () => ({ active: st.active, lastStop: st.lastStop, lastRun: st.lastRun }),
    state: () => st,
    plan,
    due
  }
}
module.exports.meta = require('./meta.json')
module.exports.PLAN = PLAN
module.exports.JOBS = JOBS
module.exports.targetsFrom = targetsFrom
