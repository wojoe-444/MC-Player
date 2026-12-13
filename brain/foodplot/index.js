// brain/foodplot: the underground food plot (CIV-11, #727). See README.md.
// register(api) -> { name:'foodplot', provides:['foodplot'], start, stop, status, onChat, engine, state }
'use strict'
const fs = require('fs')
const stateStore = require('./state')
const createEngine = require('./engine')
const baseConfig = require('./config.json')

const P = {
  ROUTINE_ON: /\bfood plot routine\b.*\b(on|start|enable)\b|\b(start|enable|turn on)\b.*\bfood plot routine\b/,
  ROUTINE_OFF: /\bfood plot routine\b.*\b(off|stop|disable)\b|\b(stop|disable|turn off)\b.*\bfood plot routine\b/,
  STATUS: /\bfood plot (status|report)\b|\bhow (is|are) the food plot\b/,
  CHEST: /\bfood plot chest\b/,
  HERE: /\bfood plot here\b/,
  DEFINE: /\bfood plot\b.*\bfrom\b/,
  FORGET: /\bforget (the |your )?food plot\b/,
  EXPAND: /\b(expand|grow|enlarge|extend)\b.*\bfood plot\b/,
  STOP: /^(stop|cancel|quit)\b.*\bfood plot\b/,
  RUN: /\b(tend|work|run|check|harvest|farm|look after)\b.*\bfood plot\b|\bfood plot (run|now)\b/
}
const NEG = /^(?:please )?(?:don'?t|do not|never|no need to|no more)\b/
const FILLER = /\b(hey|yo|claude|bot|ozogo444|please|pls|plz|can you|could you|would you|will you|go ahead and|just|now|for me)\b/g
const norm = (text) => String(text).toLowerCase().replace(/[^\w\s',.-]/g, ' ').replace(FILLER, ' ').replace(/\s+/g, ' ').trim()
const nums = (text) => (String(text).match(/-?\d+/g) || []).map(Number)

function register(api) {
  const { scheduler, say, PRIORITY } = api
  const log = (m) => api.log('foodplot', m)
  const config = baseConfig
  const file = api.statePath('foodplot-state.json')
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

  const task = (opts = {}) => scheduler.submit({
    name: 'foodplot', key: 'foodplot', replace: true, priority: PRIORITY.CHAT, onUserStop: 'cancel',
    abort: () => engine.abort(), run: (ctx) => engine.run(ctx, { manual: true, ...opts })
  })
  // Opt-in (off until "food plot routine on"): idle-only, a regular routine like the farm. It never takes the free-time slot: it only runs when idle.
  scheduler.routine({
    name: 'foodplot', priority: PRIORITY.FARM, idleOnly: true, intervalMs: 60000, enabledFn: () => !!state.enabled,
    due: () => engine.due(),
    make: () => ({ name: 'foodplot', abort: () => engine.abort(), run: (ctx) => { log('idle food plot run'); return engine.run(ctx, { manual: false }) } })
  })

  const statusLine = () => {
    const s = engine.snapshot()
    if (!s.plot) return 'No food plot yet. Say "food plot from x1 y z1 to x2 z2" (y = the soil layer) or "food plot here".'
    const z = s.plot.zone, r = s.lastResult
    return (`Food plot ${z.x0},${z.y},${z.z0} to ${z.x1},${z.z1}: ${s.active}/${s.target} cells growing${s.pending ? `, ${s.pending} waiting for a carrot` : ''}; water ${s.water || 'not checked'}. ` +
      `Net food made ${s.produced} (picked ${s.ledger.harvested}, planted ${s.ledger.planted}); stored ${s.ledger.deposited}${s.chestGain !== null ? `, chest ${s.chestGain >= 0 ? '+' : ''}${s.chestGain}` : ''}. ` +
      `Routine ${s.enabled ? 'ON' : 'OFF'}.${r && r.needs && r.needs.length ? ` Needs ${r.needs.join(', ')}.` : ''}`).slice(0, 235)
  }
  function defined(r) {
    if (!r.ok) return say(`No food plot: ${r.why}`.slice(0, 230))
    const z = r.plot.zone
    say(`Food plot ${r.kept ? 'kept' : 'set'}: ${z.x0},${z.y},${z.z0} to ${z.x1},${z.z1}, water at ${r.plot.water.join(' ')}, up to ${r.capacity} cells. I start with ${config.startCells} and grow it once it pays for itself.`.slice(0, 230))
  }
  const commands = [
    { name: 'foodplot-routine-on', help: 'food plot routine on', risk: 'high', match: P.ROUTINE_ON, run() { state.enabled = true; save(); say('Food plot routine on: when I am idle I harvest and replant the carrots, store what the plot made and grow it when it has paid for itself.') } },
    { name: 'foodplot-routine-off', help: 'food plot routine off', risk: 'low', match: P.ROUTINE_OFF, run() { state.enabled = false; save(); scheduler.cancel('foodplot', 'routine-off'); say('Food plot routine off.') } },
    { name: 'foodplot-status', help: 'food plot status | how is the food plot', risk: 'low', match: P.STATUS, run() { say(statusLine()) } },
    { name: 'foodplot-chest', help: 'food plot chest at x y z', risk: 'low', match: P.CHEST,
      run(user, text) { const n = nums(text); if (n.length < 3) return say('Tell me where: "food plot chest at x y z".'); say(engine.setChest(n[0], n[1], n[2]) ? `OK, the food plot chest is at ${n[0]} ${n[1]} ${n[2]}.` : 'There is no food plot yet.') } },
    { name: 'foodplot-here', help: 'food plot here', risk: 'high', match: P.HERE,
      run() {
        const p = api.bot.entity.position, x = Math.floor(p.x), y = Math.floor(p.y) - 1, z = Math.floor(p.z)
        defined(engine.define({ x1: x - 4, z1: z - 4, x2: x + 4, z2: z + 4, y }))
      } },
    { name: 'foodplot-define', help: 'food plot from x1 y z1 to x2 z2', risk: 'high', match: P.DEFINE,
      run(user, text) {
        const n = nums(text)
        if (n.length === 5) return defined(engine.define({ x1: n[0], y: n[1], z1: n[2], x2: n[3], z2: n[4] }))
        if (n.length === 6) return defined(engine.define({ x1: n[0], y: Math.min(n[1], n[4]), z1: n[2], x2: n[3], z2: n[5] }))
        say('Tell me the zone: "food plot from x1 y z1 to x2 z2" (y = the soil layer, the blocks that become farmland).')
      } },
    { name: 'foodplot-forget', help: 'forget the food plot', risk: 'low', match: P.FORGET, run() { scheduler.cancel('foodplot', 'forget'); say(engine.forget() ? 'Forgot the food plot (the carrots stay where they are).' : 'I had no food plot.') } },
    { name: 'foodplot-expand', help: 'expand the food plot', risk: 'high', match: P.EXPAND, run() { task({ expand: true }) } },
    { name: 'foodplot-stop', help: 'stop the food plot', risk: 'low', allowNeg: true, match: P.STOP, run() { scheduler.cancel('foodplot', 'user-stop'); say('OK, stopped working the food plot.') } },
    { name: 'foodplot-run', help: 'tend the food plot', risk: 'high', match: P.RUN, run() { task() } }
  ]
  for (const c of commands) {
    try { api.commands.add({ ...c, match: (u, t) => (c.allowNeg || !NEG.test(norm(t))) && c.match.test(norm(t)) }) } catch (e) { log(`command ${c.name} not added: ${e.message}`) }
  }
  // Runs before the routines module's "harvest" / "farm" phrases (it is loaded before it).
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

  // Ownership: other modules ask before they touch a cell (the farm routine leaves the plot's carrots alone, the autopilot does not sow wheat on it).
  const owns = (p) => { try { return engine.owns(p) } catch { return false } }
  api.foodplot = { owns, snapshot: () => engine.snapshot(), define: (z, o) => engine.define(z, o), run: (ctx, o) => engine.run(ctx, o) }
  if (api.bot) api.bot._foodplot = { owns }

  return {
    name: 'foodplot',
    provides: ['foodplot'],
    start() {},
    stop() { engine.abort(); if (api.bot && api.bot._foodplot && api.bot._foodplot.owns === owns) delete api.bot._foodplot },
    status: () => engine.snapshot(),
    onChat, engine, state
  }
}
register.meta = require('./meta.json')

module.exports = register
module.exports.meta = register.meta
module.exports.phrases = P
