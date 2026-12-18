// brain/mobdrops: opt-in collection, sorting and storage of an existing mob farm's drops (issue #736, CIV-21). The farm (spawning room, drop,
// whatever kills the mobs) already exists; the bot checks its collection chest is hopper-fed, then now and then takes the drops out, sorts each
// kind into its own chest and reads every chest back. It keeps old stock, declared hand inputs, new deliveries and what it cannot attribute apart.
//   chat: "mob drops collector X Y Z [X Y Z]" (the farm's chest; a second cell for the other half) | "mob drops from farm" (the chest of the bot's
//         own mob farm, brain/state/mobfarm.json) | "mob drops store bone X Y Z" (one chest per kind; "other" for the rest of the drops)
//         "mob drops supplied 4 bone" (Walter put 4 bones in the collector by hand: they are never credited) | "mob drops plan"
//         "mob drops start" | "mob drops status" | "mob drops stop" (closes the job)
//   state: brain/state/mobdrops.json   loop: ./cycle.js   ledger: ./ledger.js   io: brain/ironfarm makeIo (the same reach, zone and sight checks)
// Off by default: nothing runs until "mob drops start". Rules kept: goto with digging off, the work zone for every chest, reach and line of sight
// for every chest, private chests refused by S.fetch, nothing dropped, nothing placed or broken, and no fighting: the job never attacks (the
// mob farm's own kill routine, brain/autopilot/mobfarm.js, is unchanged). The bot's own items are never stored or credited.
'use strict'
const fs = require('fs')
const { Vec3 } = require('vec3')
const { makeIo } = require('../ironfarm')
const { runMobDrops, normalizeConfig, configGap, report, kindOf, KEEP_OPEN } = require('./cycle')
const L = require('./ledger')

const INTERVAL_MS = 10 * 60000        // an open job collects again after this long (idle only)
const keepsOpen = (status) => KEEP_OPEN.has(status)
const isPos = (p) => Array.isArray(p) && p.length === 3 && p.every(Number.isInteger)
// The other half of the double chest at `pos`, read from the half's own state, or null (vanilla ChestBlock: a left half joins the block clockwise
// of its facing, a right half the one counter-clockwise). Walter may name one half while the farm's hopper sits on the other.
const CLOCKWISE = { north: [1, 0], east: [0, 1], south: [-1, 0], west: [0, -1] }
function otherHalf(S, pos) {
  const at = (p) => { try { const b = S.block(new Vec3(p[0], p[1], p[2])); return b ? { name: b.name, ...(b.getProperties ? b.getProperties() : {}) } : null } catch { return null } }
  const b = at(pos)
  if (!b || !/(^|_)chest$/.test(b.name) || !CLOCKWISE[b.facing] || (b.type !== 'left' && b.type !== 'right')) return null
  const [dx, dz] = CLOCKWISE[b.facing], s = b.type === 'left' ? 1 : -1
  const q = [pos[0] + dx * s, pos[1], pos[2] + dz * s], o = at(q)
  return o && o.name === b.name && o.facing === b.facing && o.type === (b.type === 'left' ? 'right' : 'left') ? q : null
}

module.exports = function register(api) {
  const { bot, scheduler, PRIORITY } = api
  const file = api.statePath('mobdrops.json')
  const log = (m) => api.log('mobdrops', m)
  const say = (t) => { try { api.say(String(t).slice(0, 230)) } catch {} }
  const now = () => (api.now ? api.now() : Date.now())
  // open: Walter started the job; active: a run is queued or going
  let st = { open: false, active: false, config: { collectors: [], routes: {} }, run: {}, checkedAt: 0 }
  try { const saved = JSON.parse(fs.readFileSync(file, 'utf8')); st = { ...st, ...saved, config: { collectors: [], routes: {}, ...(saved.config || {}) } } } catch {}
  const save = () => { try { const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(st, null, 1)); fs.renameSync(tmp, file) } catch (e) { log('save failed: ' + e.message) } }
  // the farm's drops still in the bag (booked in st.run.bag, capped by what the bag really holds): a closed job says so, so Walter knows where
  // they are and that "mob drops start" stores them (physics lab, mobdrops 3: a walled sorting chest closed the job with them unmentioned)
  function carried() {
    const S = bot._ap && bot._ap.S, parts = []
    for (const kind of Object.keys((st.run && st.run.bag) || {})) {
      let n = L.held(st.run, kind)
      try { if (S) n = Math.min(n, S.count(kind)) } catch {}
      if (n > 0) parts.push(`${n} ${kind}`)
    }
    if (!parts.length) return ''
    const one = parts.length === 1 && /^1 /.test(parts[0])
    return ` ${parts.join(', ')} from the farm ${one ? 'is' : 'are'} in my bag; "mob drops start" stores ${one ? 'it' : 'them'}.`
  }

  async function run(ctx, { quiet = false } = {}) {
    const S = bot._ap && bot._ap.S
    if (!S) { st.active = false; save(); say('Mob drops: my body skills are not loaded, so I cannot run it.'); return { status: 'done' } }
    const unlocked0 = Object.keys(st.run.unlocked || {}), last0 = st.run.lastStop && st.run.lastStop.status
    let r
    try {
      const io = makeIo({ bot, S, ctx, api })
      io.otherHalf = (pos) => otherHalf(S, pos)
      r = await S.withCtx(ctx, () => runMobDrops(io, st.config, st.run, { save, log, resumed: !!ctx.resumed }))
    } catch (e) {
      save()
      // a stopped run is no longer active: a paused task is resumed by the scheduler itself (same key), a cancelled one comes back with the
      // idle routine. Left active, due() stayed false for good and the open job never collected again (physics lab, mobdrops 5).
      if (e && e.name === 'AbortError') { st.active = false; save(); throw e }
      st.active = false; st.open = false; st.checkedAt = now(); save(); log('error ' + (e && e.stack || e)); say(`Mob drops stopped: ${e.message}. Job closed.${carried()}`); return { status: 'done' }
    } finally { try { S.closeWindows(); S.stopMoving() } catch {} }
    st.active = false; st.checkedAt = now()
    if (!keepsOpen(r.status)) st.open = false
    save()
    const fresh = Object.keys(st.run.unlocked || {}).filter(k => !unlocked0.includes(k))
    if (fresh.length) say(`Renewable from the mob farm: ${fresh.join(', ')} refilled after I emptied it, more than once.`)
    if (quiet && (r.status === 'collected' || (st.open && r.status === last0))) return { status: 'done' }
    say(`Mob drops ${r.status}: ${r.why}.${st.open ? '' : ' Job closed.' + carried()}`)
    return { status: 'done' }
  }
  function submit(opts = {}) {
    scheduler.submit({ name: 'mobdrops', key: 'mobdrops', priority: PRIORITY.FURNACE, onUserStop: 'park', run: (ctx) => run(ctx, opts), abort: () => { try { bot._ap.S.stopMoving() } catch {} } })
    try { scheduler.resumeParked && scheduler.resumeParked('mobdrops') } catch {}
  }
  // an open job whose run was cancelled before its first stop has no lastStop: it is due too (physics lab, mobdrops 5: never due again)
  const due = () => !!(st.open && !st.active && (!st.run.lastStop || keepsOpen(st.run.lastStop.status)) && now() - (st.checkedAt || 0) >= INTERVAL_MS)
  try {
    scheduler.routine({
      name: 'mobdrops', priority: PRIORITY.FURNACE_IDLE, idleOnly: true, intervalMs: 60000, enabledFn: () => !!st.open, due,
      make: () => ({ name: 'mobdrops', key: 'mobdrops', abort: () => { try { bot._ap.S.stopMoving() } catch {} }, run: (ctx) => run(ctx, { quiet: true }) })
    })
  } catch (e) { log('routine not added: ' + e.message) }

  const N = '(-?\\d+)[ ,]+(-?\\d+)[ ,]+(-?\\d+)'
  const COLLRE = new RegExp(`\\bmob\\s+drops\\s+collector\\s+(?:chest\\s+)?(?:at\\s+)?${N}(?:[ ,]+(?:and\\s+)?${N})?`, 'i')
  const STORERE = new RegExp(`\\bmob\\s+drops\\s+store\\s+([a-z_ ]+?)\\s+(?:in\\s+|at\\s+)?${N}`, 'i')
  const SUPPLYRE = /\bmob\s+drops\s+supplied\s+(\d+)\s+([a-z_ ]+?)\s*$/i
  const FARMRE = /^\W*mob\s+drops\s+from\s+(?:the\s+)?farm\b/i
  const STARTRE = /^\W*mob\s+drops\s+(?:start|run|resume|collect)\b/i
  const STOPRE = /^\W*mob\s+drops\s+(?:stop|cancel|pause)\b/i
  const STATUSRE = /^\W*mob\s+drops\s+(?:status|report)\b/i
  const PLANRE = /^\W*mob\s+drops\s+plan\b/i
  // a changed collector is a new source: its content is read again as old stock
  const recommission = () => { if (st.run.commissioned) { st.run.commissioned = null; st.run.collObserved = false } }

  function status() {
    const rep = report(st.run, st.config), m = rep.measured, last = st.run.lastStop
    const f = (o) => Object.entries(o || {}).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`).join(', ') || 'none'
    return `Mob drops ${st.open ? 'open' : 'closed'}${st.active ? ', running' : ''}: ${m.collections} collections; new ${f(m.newDeliveries.credited)}; ` +
      `old ${f(m.oldStock.stored)}; unattributed ${f(m.unattributed.stored)}${m.newDeliveries.unlocked.length ? `; renewable ${m.newDeliveries.unlocked.join(', ')}` : ''}` +
      `${last ? `; last stop ${last.status} (${last.why})` : ''}${configGap(normalizeConfig(st.config)) ? '; not set up' : ''}.`
  }
  function planText() {
    const cfg = normalizeConfig(st.config), gap = configGap(cfg)
    if (gap) return `Mob drops: ${gap}.`
    return `Mob drops: from ${cfg.collectors.map(p => p.join(' ')).join(' and ')}; ${Object.entries(cfg.routes).map(([k, p]) => `${k} to ${p.join(' ')}`).join(', ')}. Other kinds stay in the farm's chest. I only move items.`
  }
  try {
    api.commands.add({ name: 'mobdrops', help: 'mob drops collector X Y Z | mob drops from farm | mob drops store <kind|other> X Y Z | mob drops supplied N <kind> | mob drops plan | start | status | stop', risk: 'low',
      match: (u, t) => [COLLRE, STORERE, SUPPLYRE, FARMRE, STARTRE, STOPRE, STATUSRE, PLANRE].some(re => re.test(t)),
      run(user, raw, norm) {
        const text = norm || String(raw || '').toLowerCase()
        let m
        if (STATUSRE.test(text)) return say(status())
        if (PLANRE.test(text)) return say(planText())
        if (STOPRE.test(text)) { st.open = false; st.active = false; save(); try { scheduler.cancel('mobdrops', 'cancelled') } catch {} return say('Mob drops job closed. Say "mob drops start" to open it again.') }
        if ((m = COLLRE.exec(text))) {
          const list = [[+m[1], +m[2], +m[3]]]; if (m[4] != null) list.push([+m[4], +m[5], +m[6]])
          st.config.collectors = list; recommission(); save()
          return say(`Mob drops collector set to ${list.map(p => p.join(' ')).join(' and ')}.`)
        }
        if (FARMRE.test(text)) {
          let c = null; try { c = JSON.parse(fs.readFileSync(api.statePath('mobfarm.json'), 'utf8')) } catch {}
          const list = (c && Array.isArray(c.chests) ? c.chests : []).filter(isPos).slice(0, 2)
          if (!list.length) return say('Mob drops: I have no mob farm chest on record; say "mob drops collector X Y Z".')
          st.config.collectors = list; recommission(); save()
          return say(`Mob drops collector set to the mob farm's chest at ${list.map(p => p.join(' ')).join(' and ')}.`)
        }
        if ((m = STORERE.exec(text))) {
          const kind = kindOf(m[1])
          if (!kind) return say(`Mob drops: I do not sort "${m[1].trim()}"; I sort mob drops such as bone, arrow, string, gunpowder, or "other".`)
          const pos = [+m[2], +m[3], +m[4]]
          if ((st.config.collectors || []).some(p => p.join() === pos.join())) return say('Mob drops: that is the collection chest; sorting needs another chest.')
          st.config.routes = { ...(st.config.routes || {}), [kind]: pos }; save()
          return say(`Mob drops: ${kind} goes to ${pos.join(' ')}.`)
        }
        if ((m = SUPPLYRE.exec(text))) {
          const kind = kindOf(m[2]), n = Math.min(64 * 54, Number(m[1]))
          if (!kind || kind === 'other' || !(n > 0)) return say('Mob drops: say "mob drops supplied 4 bone".')
          const sup = st.run.supplied = st.run.supplied || { declared: {}, pending: {}, matched: {} }
          sup.declared[kind] = (sup.declared[kind] || 0) + n; sup.pending[kind] = (sup.pending[kind] || 0) + n; save()
          return say(`Mob drops: the next ${n} ${kind} that arrive are yours, not the farm's; I will not count them.`)
        }
        if (STARTRE.test(text)) {
          const gap = configGap(normalizeConfig(st.config))
          if (gap) return say(`Mob drops needs setting up first: ${gap}.`)
          st.open = true; st.active = true; save(); submit()
          return say(st.run.commissioned ? 'Mob drops open: I empty the farm\'s chest now and then and sort what it made.' : 'Mob drops: reading the farm\'s chest and the sorting chests first; what is there now is old stock.')
        }
      } })
  } catch (e) { log('command not added: ' + e.message) }

  return {
    name: 'mobdrops',
    start() { if (st.open && st.active) submit() },
    status: () => ({ open: st.open, active: st.active, config: st.config, ...report(st.run, st.config), lastStop: st.run.lastStop }),
    state: () => st,
    due
  }
}
module.exports.meta = require('./meta.json')
module.exports.INTERVAL_MS = INTERVAL_MS
