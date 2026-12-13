// brain/ironfarm: opt-in renewable iron (issue #735, CIV-20). Walter declares a villager pod and a walled pit (the spawning half of an iron golem
// farm, human-built); the bot checks both by looking, builds the kill-and-collect floor under the pit (a double chest, four hoppers, four
// campfires) from a stocked materials chest, then collects the drops now and then and stores the iron in an output chest.
//   chat: "iron farm floor X Y Z" (north-west corner of the 2x2 golem floor, the campfire layer) | "iron farm pod X Y Z" (where the villagers are)
//         "iron farm materials X Y Z" (naming it is permission to take its chests, hoppers and campfires) | "iron farm output X Y Z"
//         "iron farm plan" (what it would place, nothing done) | "iron farm start" | "iron farm status" | "iron farm stop" (closes the job)
//   state: brain/state/ironfarm.json   loop: ./cycle.js   geometry: ./plan.js
// Off by default: nothing runs and nothing is placed until "iron farm start". Rules kept: goto with digging off (this job never digs or
// breaks anything: a wrong block stops it), the work zone for every position, reach and line of sight for every chest and placement,
// private chests refused by S.fetch, nothing dropped, the bot never attacks a golem, its own iron and blocks are never used or credited.
'use strict'
const fs = require('fs')
const { Vec3 } = require('vec3')
const { runIronFarm, normalizeConfig, report, KEEP_OPEN } = require('./cycle')
const P = require('./plan')

const CHESTS = /(^|_)(chest|barrel)$/
const INTERVAL_MS = 10 * 60000        // an open, commissioned job collects again after this long (idle only)
const keepsOpen = (status) => KEEP_OPEN.has(status)

function makeIo({ bot, S, ctx, api }) {
  const vec = (p) => new Vec3(p[0], p[1], p[2])
  const near = (pos) => {
    if (!S.inZone(vec(pos))) return null
    const b = S.block(vec(pos)); if (!b) return null
    const d = S.eye().distanceTo(vec(pos).offset(0.5, 0.5, 0.5))
    return d <= 4.5 && S.canSee(b) ? b : null
  }
  const walk = async (pos) => { try { await S.goto(S.lookAtGoal(vec(pos), 3.5), { dig: false, escalate: false, ms: 60000 }) } catch (e) { if (S.isAbort(e)) throw e } }
  const openBox = async (b) => { let t; try { return await Promise.race([bot.openContainer(b), new Promise((_, rej) => { t = setTimeout(() => rej(new Error('open timeout')), 8000) })]) } finally { clearTimeout(t) } }
  const facingOf = (b) => { try { const p = b.getProperties && b.getProperties(); return p && p.facing ? String(p.facing) : undefined } catch { return undefined } }
  return {
    now: () => (api.now ? api.now() : Date.now()),
    checkpoint: () => ctx.checkpoint(),
    count: (name) => S.count(name),
    freeSlots: () => bot.inventory.emptySlotCount(),
    blockAt: (pos) => {
      const block = S.block(vec(pos))
      if (!block) return null
      const fullCube = block.shapes?.some(shape => shape.join(',') === '0,0,0,1,1,1') === true
      return { name: block.name, facing: facingOf(block), fullCube }
    },
    goto: async (pos) => {
      if (!S.inZone(vec(pos))) return false
      if (near(pos)) return true
      await walk(pos)
      return !!near(pos)
    },
    // villagers seen (line of sight) within `radius` of the pod; walks towards the pod first when it is far
    villagers: async (pod, radius) => {
      const at = vec(pod)
      if (!S.inZone(at)) return { seen: 0 }
      if (bot.entity.position.distanceTo(at) > radius) await walk(pod)
      let seen = 0
      for (const e of Object.values(bot.entities || {})) {
        if (!e || e.name !== 'villager' || !e.position || e.position.distanceTo(at) > radius) continue
        let ok = false; try { ok = !!(api.canSee ? api.canSee(e) : S.canSee(e)) } catch {}
        if (ok) seen++
      }
      return { seen }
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
        return { stacks: items.map(i => ({ name: i.name, count: i.count })), free: Math.max(0, w.inventoryStart - items.length), size: w.inventoryStart }
      } catch (e) { return { error: e.message } } finally { try { w && w.close() } catch {} }
    },
    fetch: (pos, name, n) => near(pos) ? S.fetch(pos, [{ name, count: n }], { allowed: true }) : 0,
    store: (pos, name, n) => near(pos) ? S.store(pos, [{ name, count: n }]) : 0,
    // place one plan step against its ref face; hoppers, chests and campfires open a window when clicked, so the bot sneaks
    place: async (step) => {
      const pos = vec(step.pos), refPos = vec(step.ref)
      if (!S.inZone(pos) || !S.inZone(refPos)) return false
      const ref0 = S.block(refPos)
      if (!ref0) return false
      if (!near(step.ref)) await walk(step.ref)
      const ref = near(step.ref)
      if (!ref) return false
      try { S.closeWindows() } catch {}
      if (step.sneak) bot.setControlState('sneak', true)
      try { return await S.placeAgainst(ref, new Vec3(step.face[0], step.face[1], step.face[2]), step.block) } finally {
        if (step.sneak) bot.setControlState('sneak', false)
        await S.wait(250)
      }
    }
  }
}

module.exports = function register(api) {
  const { bot, scheduler, PRIORITY } = api
  const file = api.statePath('ironfarm.json')
  const log = (m) => api.log('ironfarm', m)
  const say = (t) => { try { api.say(String(t).slice(0, 230)) } catch {} }
  const now = () => (api.now ? api.now() : Date.now())
  // open: Walter started the job; active: a run is queued or going
  let st = { open: false, active: false, config: {}, run: {}, checkedAt: 0 }
  try { const saved = JSON.parse(fs.readFileSync(file, 'utf8')); st = { ...st, ...saved, config: { ...(saved.config || {}) } } } catch {}
  const save = () => { try { const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(st, null, 1)); fs.renameSync(tmp, file) } catch (e) { log('save failed: ' + e.message) } }

  async function run(ctx, { quiet = false } = {}) {
    const S = bot._ap && bot._ap.S
    if (!S) { st.active = false; save(); say('Iron farm: my body skills are not loaded, so I cannot run it.'); return { status: 'done' } }
    const unlocked0 = !!st.run.unlocked, last0 = st.run.lastStop && st.run.lastStop.status
    let r
    try {
      r = await S.withCtx(ctx, () => runIronFarm(makeIo({ bot, S, ctx, api }), st.config, st.run, { save, log, resumed: !!ctx.resumed }))
    } catch (e) {
      save()
      if (e && e.name === 'AbortError') throw e
      st.active = false; st.open = false; st.checkedAt = now(); save(); log('error ' + (e && e.stack || e)); say(`Iron farm stopped: ${e.message}. Job closed.`); return { status: 'done' }
    } finally { try { S.closeWindows(); S.stopMoving() } catch {} }
    st.active = false; st.checkedAt = now()
    if (!keepsOpen(r.status)) st.open = false
    save()
    if (!unlocked0 && st.run.unlocked) say(`Renewable iron: the farm refilled ${st.run.unlocked.renewals} times after I emptied it, ${st.run.unlocked.ingots} new ingots stored.`)
    // the idle collections speak only when something changes; Walter's own runs always answer
    if (quiet && st.open && r.status === last0 && r.status !== 'collected') return { status: 'done' }
    if (quiet && r.status === 'collected') return { status: 'done' }
    const t = st.run.totals || {}
    say(`Iron farm ${r.status}: ${r.why}. ${t.credited || 0} new iron stored in all.${st.open ? '' : ' Job closed.'}`)
    return { status: 'done' }
  }
  function submit(opts = {}) {
    scheduler.submit({ name: 'ironfarm', key: 'ironfarm', priority: PRIORITY.FURNACE, onUserStop: 'park', run: (ctx) => run(ctx, opts), abort: () => { try { bot._ap.S.stopMoving() } catch {} } })
    try { scheduler.resumeParked && scheduler.resumeParked('ironfarm') } catch {}
  }
  const due = () => !!(st.open && !st.active && st.run.lastStop && keepsOpen(st.run.lastStop.status) && now() - (st.checkedAt || 0) >= INTERVAL_MS)
  try {
    scheduler.routine({
      name: 'ironfarm', priority: PRIORITY.FURNACE_IDLE, idleOnly: true, intervalMs: 60000, enabledFn: () => !!st.open, due,
      make: () => ({ name: 'ironfarm', key: 'ironfarm', abort: () => { try { bot._ap.S.stopMoving() } catch {} }, run: (ctx) => run(ctx, { quiet: true }) })
    })
  } catch (e) { log('routine not added: ' + e.message) }

  const POSRE = /\biron\s+farm\s+(floor|pod|materials|output)\s+(?:chest\s+)?(?:at\s+)?(-?\d+)[ ,]+(-?\d+)[ ,]+(-?\d+)/i
  const STARTRE = /^\W*iron\s+farm\s+(?:start|run|resume|build)\b/i
  const STOPRE = /^\W*iron\s+farm\s+(?:stop|cancel|pause)\b/i
  const STATUSRE = /^\W*iron\s+farm\s+status\b/i
  const PLANRE = /^\W*iron\s+farm\s+plan\b/i
  const KEYS = ['floor', 'pod', 'materials', 'output']
  function status() {
    const rep = report(st.run, st.config), m = rep.measured, last = st.run.lastStop
    return `Iron farm ${st.open ? 'open' : 'closed'}${st.active ? ', running' : ''}: ${m.commissioned ? 'built' : 'not built'}, ${m.collections} collections, ` +
      `${m.creditedIron} new iron stored, ${m.renewals} renewals${m.unlocked ? ' (renewable)' : ''}${last ? `; last stop ${last.status} (${last.why})` : ''}` +
      `${KEYS.filter(k => !P.isPos(st.config[k])).map(k => `; no ${k}`).join('')}.`
  }
  function planText() {
    if (!P.isPos(st.config.floor)) return 'Iron farm: say "iron farm floor X Y Z" first (the north-west corner of the 2x2 golem floor).'
    const steps = P.steps(st.config.floor), m = P.materials(steps)
    return `Iron farm floor at ${st.config.floor.join(' ')}: ${Object.entries(m).map(([k, n]) => `${n} ${k}`).join(', ')}; chest two below, hoppers one below, campfires on the floor. I never dig.`
  }
  try {
    api.commands.add({ name: 'ironfarm', help: 'iron farm floor|pod|materials|output X Y Z | iron farm plan | iron farm start | iron farm status | iron farm stop', risk: 'low',
      match: (u, t) => POSRE.test(t) || STARTRE.test(t) || STOPRE.test(t) || STATUSRE.test(t) || PLANRE.test(t),
      run(user, raw, norm) {
        const text = norm || String(raw || '').toLowerCase()
        const pm = POSRE.exec(text)
        if (pm) { const k = pm[1].toLowerCase(); st.config[k] = [Number(pm[2]), Number(pm[3]), Number(pm[4])]; save(); return say(`Iron farm ${k} set to ${st.config[k].join(' ')}.`) }
        if (STATUSRE.test(text)) return say(status())
        if (PLANRE.test(text)) return say(planText())
        if (STOPRE.test(text)) { st.open = false; st.active = false; save(); try { scheduler.cancel('ironfarm', 'cancelled') } catch {} return say('Iron farm job closed. Say "iron farm start" to open it again.') }
        if (STARTRE.test(text)) {
          const gap = KEYS.filter(k => !P.isPos(st.config[k]))
          if (gap.length) return say(`Iron farm needs positions first: say "iron farm ${gap[0]} X Y Z".`)
          st.open = true; st.active = true; save(); submit()
          return say(st.run.commissioned ? 'Iron farm open: I collect the drops now and then and store the iron.' : 'Iron farm: checking the villagers and the pit, then building the collection floor.')
        }
      } })
  } catch (e) { log('command not added: ' + e.message) }

  return {
    name: 'ironfarm',
    start() { if (st.open && st.active) submit() },
    status: () => ({ open: st.open, active: st.active, config: st.config, ...report(st.run, st.config), lastStop: st.run.lastStop }),
    state: () => st,
    due
  }
}
module.exports.meta = require('./meta.json')
module.exports.makeIo = makeIo
module.exports.INTERVAL_MS = INTERVAL_MS
module.exports.normalizeConfig = normalizeConfig
