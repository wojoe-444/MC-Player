// brain/expansion: opt-in underground expansion (CIV-14, #734). One lit room and a corridor back to the home chamber. See README.md.
// register(api) -> { name:'expansion', provides:['expansion'], start, stop, status, onChat, engine, state }
'use strict'
const fs = require('fs')
const stateStore = require('./state')
const createEngine = require('./engine')
const baseConfig = require('./config.json')

const P = {
  STATUS: /\bunderground room (status|report)\b|\bhow (is|are) the underground room\b/,
  PREVIEW: /\bunderground room (plan|preview)\b/,
  HOME: /\bunderground home\b.*\bfrom\b/,
  DEFINE: /\bunderground room\b.*\bfrom\b/,
  FORGET: /\bforget (the |your )?underground room\b/,
  STOP: /^(stop|cancel|quit|pause|halt)\b.*\bunderground room\b/,
  RUN: /\b(dig|build|make|carve|resume|continue|start)\b.*\bunderground room\b|\bunderground room (start|go|resume|now)\b/
}
const NEG = /^(?:please )?(?:don'?t|do not|never|no need to|no more)\b/
const FILLER = /\b(hey|yo|claude|bot|ozogo444|please|pls|plz|can you|could you|would you|will you|go ahead and|just|now|for me)\b/g
const norm = (text) => String(text).toLowerCase().replace(/[^\w\s',.-]/g, ' ').replace(FILLER, ' ').replace(/\s+/g, ' ').trim()
const nums = (text) => (String(text).match(/-?\d+/g) || []).map(Number)

function register(api) {
  const { scheduler, say, PRIORITY } = api
  const log = (m) => api.log('expansion', m)
  const config = baseConfig
  const file = api.statePath('expansion-state.json')
  const state = stateStore.load(file, log)
  const save = () => stateStore.save(file, state, api.now, log)

  // the agreed zones (workZone, noDig, allow) the autopilot obeys too; read at most every 10 s
  let rules = null, rulesAt = -Infinity
  const rulesFn = () => {
    const t = api.now()
    if (t - rulesAt > 10000) { rulesAt = t; try { rules = JSON.parse(fs.readFileSync(api.statePath('zone.json'), 'utf8')) } catch { rules = null } }
    return rules
  }

  const engine = createEngine({ bot: api.bot, say, goals: api.goals, tryGoto: api.tryGoto, safehand: api.safehand, stopNav: api.stopNav, canSee: api.canSee,
    config, state, save, rulesFn, now: api.now, log })

  // Never by itself: there is no routine. A task exists only after "dig the underground room".
  const task = () => scheduler.submit({
    name: 'expansion', key: 'expansion', replace: true, priority: PRIORITY.CHAT, onUserStop: 'cancel',
    abort: () => engine.abort(), run: (ctx) => engine.run(ctx, { manual: true })
  })

  const statusLine = () => {
    const s = engine.snapshot()
    if (!s.home) return 'No underground home set. Say "underground home from x1 y1 z1 to x2 y2 z2" (the inside of the chamber).'
    if (!s.plan) return 'No underground room planned. Say "underground room from x1 y z1 to x2 z2" (y = the home floor).'
    const r = s.plan.room, v = s.verified
    return (`Underground room ${r.x1 - r.x0 + 1}x${r.z1 - r.z0 + 1}x${r.h} at ${r.x0},${r.y},${r.z0}, corridor ${s.plan.corridor}: ${s.opened}/${s.total} cells open, ${s.torchesPlaced}/${s.plan.torches} torches. ` +
      (s.halt ? `Stopped before ${s.halt.why}${s.halt.at ? ' at ' + s.halt.at.join(' ') : ''}. ` : '') +
      (v ? `Last check: ${v.ok ? 'size, light and the way home all good' : 'failed'}.` : 'Not checked yet.')).slice(0, 235)
  }
  const commands = [
    { name: 'expansion-status', help: 'underground room status', risk: 'low', match: P.STATUS, run() { say(statusLine()) } },
    { name: 'expansion-preview', help: 'underground room plan', risk: 'low', match: P.PREVIEW,
      run() {
        const pv = engine.preview()
        if (!pv) return say(statusLine())
        say(`Underground room plan: ${pv.toDig} blocks to dig, ${pv.open} open already, ${pv.unloaded} not loaded, ${pv.torches} torches.${pv.hazard ? ` I would stop before ${pv.hazard.why} at ${pv.hazard.at.join(' ')}.` : ''}`.slice(0, 230))
      } },
    { name: 'expansion-home', help: 'underground home from x1 y1 z1 to x2 y2 z2', risk: 'low', match: P.HOME,
      run(user, text) {
        const n = nums(text)
        if (n.length < 6) return say('Tell me the inside of the home chamber: "underground home from x1 y1 z1 to x2 y2 z2" (y1 = the floor you stand on).')
        const r = engine.setHome({ x1: n[0], y1: n[1], z1: n[2], x2: n[3], y2: n[4], z2: n[5] }, n.length >= 9 ? [n[6], n[7], n[8]] : null)
        if (!r.ok) return say(`No: ${r.why}`.slice(0, 230))
        const b = r.home.box
        say(`Home chamber set: ${b.x0},${b.y0},${b.z0} to ${b.x1},${b.y1},${b.z1}. Now tell me the room: "underground room from x1 y z1 to x2 z2".`.slice(0, 230))
      } },
    { name: 'expansion-define', help: 'underground room from x1 y z1 to x2 z2 [height h]', risk: 'high', match: P.DEFINE,
      run(user, text) {
        const t = norm(text), hm = /\b(?:height|tall)\s+(\d+)|\b(\d+) (?:high|tall)\b/.exec(t)
        const n = nums(t.replace(/\b(?:height|tall)\s+\d+|\b\d+ (?:high|tall)\b/, ''))
        if (n.length < 5) return say('Tell me the room: "underground room from x1 y z1 to x2 z2" (y = the home floor), and "height 3" if you like.')
        const r = engine.define({ x1: n[0], y: n[1], z1: n[2], x2: n[3], z2: n[4], h: hm ? Number(hm[1] || hm[2]) : undefined })
        if (!r.ok) return say(`No underground room: ${r.why}`.slice(0, 230))
        const pl = r.plan, rm = pl.room, pv = r.preview
        say((`Underground room ${r.kept ? 'kept' : 'planned'}: ${rm.x1 - rm.x0 + 1}x${rm.z1 - rm.z0 + 1}, ${rm.h} tall, corridor ${pl.corridor.length} from ${pl.home.door.x} ${pl.y} ${pl.home.door.z}, ${pl.torches.length} torches.` +
          `${pv.hazard ? ` I would stop before ${pv.hazard.why} at ${pv.hazard.at.join(' ')}.` : ''} Say "dig the underground room" to start.`).slice(0, 235))
      } },
    { name: 'expansion-forget', help: 'forget the underground room', risk: 'low', match: P.FORGET, run() { scheduler.cancel('expansion', 'forget'); say(engine.forget() ? 'Forgot the underground room plan (what is dug stays dug).' : 'I had no underground room planned.') } },
    { name: 'expansion-stop', help: 'stop the underground room', risk: 'low', allowNeg: true, match: P.STOP, run() { scheduler.cancel('expansion', 'user-stop'); say('OK, stopped digging the underground room.') } },
    { name: 'expansion-run', help: 'dig the underground room', risk: 'high', match: P.RUN, run() { task() } }
  ]
  for (const c of commands) {
    try { api.commands.add({ ...c, match: (u, t) => (c.allowNeg || !NEG.test(norm(t))) && c.match.test(norm(t)) }) } catch (e) { log(`command ${c.name} not added: ${e.message}`) }
  }
  function onChat(user, text) {
    const t = norm(text)
    for (const c of commands) {
      if (!c.allowNeg && NEG.test(t)) continue
      let hit = false
      try { hit = c.match.test(t) } catch {}
      if (!hit) continue
      try { c.run(user, text, t) } catch (e) { log(`command ${c.name}: ${e.message}`); say(`That failed: ${e.message}`.slice(0, 150)) }
      return true
    }
    return false
  }

  const owns = (p) => { try { return engine.owns(p) } catch { return false } }
  api.expansion = { owns, snapshot: () => engine.snapshot(), setHome: (b, a) => engine.setHome(b, a), define: (r) => engine.define(r), run: (ctx, o) => engine.run(ctx, o) }
  if (api.bot) api.bot._expansion = { owns }

  return {
    name: 'expansion',
    provides: ['expansion'],
    start() {},
    stop() { engine.abort(); if (api.bot && api.bot._expansion && api.bot._expansion.owns === owns) delete api.bot._expansion },
    status: () => engine.snapshot(),
    onChat, engine, state
  }
}
register.meta = require('./meta.json')

module.exports = register
module.exports.meta = register.meta
module.exports.phrases = P
