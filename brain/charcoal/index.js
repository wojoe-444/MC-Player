// brain/charcoal: opt-in charcoal processing (issue #732, CIV-12). Takes logs from a stocked log chest, smelts them at one furnace with
// starter fuel, stores the net charcoal in an output chest, keeps restart fuel in the bag and stops at a target. Off until Walter starts it.
//   chat: "charcoal logs X Y Z" | "charcoal output X Y Z" | "charcoal furnace X Y Z"  (the log chest named here is permission to take its logs)
//         "charcoal start [N]" (N = charcoal wanted in the output chest) | "charcoal status" | "charcoal stop"
//   state: brain/state/charcoal.json   loop: ./cycle.js   built on S.goto / S.fetch / S.smelt / S.store (their skill contracts verify each step)
// Rules kept: no digging or placing (goto with dig off; never a new furnace), line of sight for every chest and the furnace, private chests are
// refused by S.fetch, the work zone by S.goto, nothing is dropped (what does not fit stays in the bag), the bot's own logs are never smelted.
'use strict'
const fs = require('fs')
const { Vec3 } = require('vec3')
const { runCharcoal, normalizeConfig, DEFAULTS } = require('./cycle')

const CHESTS = /(^|_)(chest|barrel)$/

// io for cycle.js from the autopilot's body skills; ctx = the scheduler task context (cancellation)
function makeIo({ bot, S, ctx }) {
  const vec = (p) => new Vec3(p[0], p[1], p[2])
  const near = (pos) => {
    if (!S.inZone(vec(pos))) return null
    const b = S.block(vec(pos)); if (!b) return null
    const d = S.eye().distanceTo(vec(pos).offset(0.5, 0.5, 0.5))
    return d <= 4.5 && S.canSee(b) ? b : null
  }
  const openWith = async (open) => { let t; try { return await Promise.race([open, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('open timeout')), 8000) })]) } finally { clearTimeout(t) } }
  const openBox = (b) => openWith(bot.openContainer(b))
  return {
    checkpoint: () => ctx.checkpoint(),
    count: (name) => S.count(name),
    freeSlots: () => bot.inventory.emptySlotCount(),
    goto: async (pos) => {
      if (!S.inZone(vec(pos))) return false
      if (near(pos)) return true
      try { await S.goto(S.lookAtGoal(vec(pos), 3.5), { dig: false, escalate: false, ms: 60000 }) } catch (e) { if (S.isAbort(e)) throw e }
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
    fetch: (pos, name, n) => S.inZone(vec(pos)) ? S.fetch(pos, [{ name, count: n }], { allowed: true }) : 0,
    store: (pos, name, n) => S.inZone(vec(pos)) ? S.store(pos, [{ name, count: n }]) : 0,
    smelt: (name, n, o) => S.smelt(name, n, o),
    // a batch a stop left in the configured furnace: take its charcoal, the unsmelted logs of that kind and the coal/charcoal fuel back, each
    // measured from the bag; anything else in the furnace is not the job's and stays
    drainFurnace: async (pos, log) => {
      const b = near(pos)
      if (!b) return { error: 'not in reach or not in view' }
      if (b.name !== 'furnace') return { error: `expected a furnace, found ${b.name}` }
      S.closeWindows()
      let f
      try { f = await openWith(bot.openFurnace(b)) } catch (e) { return { error: e.message } }
      const back = { output: 0, input: 0, fuel: 0, coal: 0 }
      const take = async (peek, takeIt, ok, slot) => {
        let it = null
        try { it = peek() } catch {}
        if (!it || !ok(it.name)) return
        const before = S.count(it.name)
        await takeIt()
        back[slot(it.name)] += Math.max(0, S.count(it.name) - before)
      }
      try {
        await take(() => f.outputItem(), () => f.takeOutput(), n => n === 'charcoal', () => 'output')
        await take(() => f.inputItem(), () => f.takeInput(), n => n === log, () => 'input')
        await take(() => f.fuelItem(), () => f.takeFuel(), n => n === 'charcoal' || n === 'coal', n => (n === 'coal' ? 'coal' : 'fuel'))
      } catch (e) { if (S.isAbort(e)) throw e; back.error = e.message } finally { try { f.close() } catch {} }
      return back
    },
    atFurnace: async (pos) => {
      if (!S.inZone(vec(pos))) return false
      try { await S.goto(S.lookAtGoal(vec(pos), 3.5), { dig: false, escalate: false, ms: 60000 }) } catch (e) { if (S.isAbort(e)) throw e }
      const f = S.furnaceNear(4)          // S.smelt uses the furnace within 4: it must be this one, or S.ensureFurnace could place a new one
      return !!(f && f.position.equals(vec(pos)) && S.inZone(f.position) && S.canSee(f))
    }
  }
}

module.exports = function register(api) {
  const { bot, scheduler, PRIORITY } = api
  const file = api.statePath('charcoal.json')
  const log = (m) => api.log('charcoal', m)
  const say = (t) => { try { api.say(String(t).slice(0, 230)) } catch {} }
  let st = { active: false, config: { ...DEFAULTS }, run: {} }
  bot.charcoalReserve = () => st.started || st.active || st.run.totals ? normalizeConfig(st.config).restartFuel : 0
  try { const saved = JSON.parse(fs.readFileSync(file, 'utf8')); st = { ...st, ...saved, config: { ...st.config, ...(saved.config || {}) } } } catch {}
  const save = () => { try { const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(st, null, 1)); fs.renameSync(tmp, file) } catch (e) { log('save failed: ' + e.message) } }

  async function run(ctx) {
    const S = bot._ap && bot._ap.S
    if (!S) { st.active = false; save(); say('Charcoal: my body skills are not loaded, so I cannot run it.'); return { status: 'done' } }
    let r
    try {
      r = await S.withCtx(ctx, () => runCharcoal(makeIo({ bot, S, ctx }), st.config, st.run, { save, log, resumed: !!ctx.resumed }))
    } catch (e) {
      save()
      if (e && e.name === 'AbortError') throw e        // paused or stopped: the state is kept, "charcoal start" resumes
      st.active = false; save(); log('error ' + (e && e.stack || e)); say(`Charcoal stopped: ${e.message}`); return { status: 'done' }
    } finally { try { S.closeWindows(); S.stopMoving() } catch {} }
    st.active = false; save()
    const t = st.run.totals || {}
    say(`Charcoal ${r.status}: ${r.why}. ${r.cycles} cycles this run, ${t.deposited || 0} stored in all, kept ${S.count('charcoal')} in my bag.`)
    return { status: 'done' }
  }
  function submit() {
    scheduler.submit({ name: 'charcoal', key: 'charcoal', priority: PRIORITY.FURNACE, onUserStop: 'park', run, abort: () => { try { bot._ap.S.stopMoving() } catch {} } })
    try { scheduler.resumeParked && scheduler.resumeParked('charcoal') } catch {}      // parked by a general "stop": the start is Walter's go
  }

  const POSRE = /\bcharcoal\s+(logs?|log chest|output|furnace)\s+(?:chest\s+)?(?:at\s+)?(-?\d+)[ ,]+(-?\d+)[ ,]+(-?\d+)/i
  const STARTRE = /^\W*(?:charcoal\s+(?:start|run|resume)|(?:start|run)\s+(?:the\s+)?charcoal)\b(?:\D*(\d+))?/i
  const STOPRE = /^\W*(?:charcoal\s+(?:stop|pause)|stop\s+(?:making\s+)?charcoal)\b/i
  const STATUSRE = /^\W*charcoal\s+status\b/i
  const KEY = { log: 'logs', logs: 'logs', 'log chest': 'logs', output: 'output', furnace: 'furnace' }
  function status() {
    const c = normalizeConfig(st.config), t = st.run.totals || {}, last = st.run.lastStop
    return `Charcoal ${st.active ? 'running' : 'off'}: target ${c.target}, chest ${st.run.stock ?? '?'}, stored ${t.deposited || 0}, net made ${t.net || 0}, reserve ${c.restartFuel}` +
      `${last ? `; last stop ${last.status} (${last.why})` : ''}${['logs', 'output', 'furnace'].filter(k => !st.config[k]).map(k => `; no ${k} position`).join('')}.`
  }
  try {
    api.commands.add({ name: 'charcoal', help: 'charcoal logs|output|furnace X Y Z | charcoal start [N] | charcoal status | charcoal stop', risk: 'low',
      match: (u, t) => POSRE.test(t) || STARTRE.test(t) || STOPRE.test(t) || STATUSRE.test(t),
      run(user, raw, norm) {
        const text = norm || String(raw || '').toLowerCase()
        const pm = POSRE.exec(text)
        if (pm) { const k = KEY[pm[1].toLowerCase()]; st.config[k] = [Number(pm[2]), Number(pm[3]), Number(pm[4])]; save(); return say(`Charcoal ${k} set to ${st.config[k].join(' ')}.`) }
        if (STATUSRE.test(text)) return say(status())
        if (STOPRE.test(text)) { st.active = false; save(); try { scheduler.cancel('charcoal', 'cancelled') } catch {} return say('Charcoal stopped. Say "charcoal start" to go on.') }
        const sm = STARTRE.exec(text)
        if (sm) {
          if (sm[1]) st.config.target = Number(sm[1])
          const gap = ['logs', 'output', 'furnace'].filter(k => !st.config[k])
          if (gap.length) return say(`Charcoal needs positions first: say "charcoal ${gap[0]} X Y Z".`)
          st.started = true; st.active = true; save(); submit()
          return say(`Making charcoal until the output chest holds ${normalizeConfig(st.config).target}.`)
        }
      } })
  } catch (e) { log('command not added: ' + e.message) }

  return {
    name: 'charcoal',
    // a run that was going when the bot restarted goes on (Walter started it); nothing starts on its own otherwise
    start() { if (st.active) submit() },
    status: () => ({ active: st.active, config: st.config, stock: st.run.stock, totals: st.run.totals, lastStop: st.run.lastStop, logsHeld: st.run.logsHeld || 0, cycles: (st.run.cycles || []).slice(-4) }),
    state: () => st
  }
}
module.exports.meta = require('./meta.json')
module.exports.makeIo = makeIo
