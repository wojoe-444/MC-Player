// brain/treefarm: chop trees (tall ones too), replant, collect drops, put logs and saplings away. See README.md and brain/INTERFACE.md.
// A command ("chop trees") and an idle routine ('treefarm', on by default) that only works known tree farm sites.
const fs = require('fs')
const path = require('path')
const stateStore = require('./state')
const createEngine = require('./engine')
const createChamber = require('./chamber')
const baseConfig = require('./config.json')

const NEG = /^(?:please )?(?:don'?t|do not|never|no need to|no more|stop|cancel|quit)\b/
const QUESTION = /^(?:how|what|where|why|when|which|who|do you|did you|are you|is there|is it)\b/
const WOOD = '(?:trees?|wood|logs?|lumber|timber)'
const P = {
  STOP: /^(?:stop|cancel|quit|enough)\b.*\b(?:chopping|trees?|lumber|woodcutting|logging)\b/,
  ROUTINE_ON: /\b(?:tree|wood|lumber)(?: ?farm)? ?(?:routine|duty|upkeep|farming)\b.*\b(?:on|start|enable)\b|\b(?:start|enable|turn on)\b.*\b(?:tree|wood|lumber)(?: ?farm)? ?(?:routine|duty|upkeep|farming)\b/,
  ROUTINE_OFF: /\b(?:tree|wood|lumber)(?: ?farm)? ?(?:routine|duty|upkeep|farming)\b.*\b(?:off|stop|disable|pause)\b|\b(?:stop|disable|turn off|pause)\b.*\b(?:tree|wood|lumber)(?: ?farm)? ?(?:routine|duty|upkeep|farming)\b/,
  STATUS: /\b(?:tree|wood|lumber)(?: ?farm)?\b.*\b(?:status|report|progress)\b|\bhow (?:is|are) the (?:trees?|tree ?farm|grove|woodcutting|wood)\b/,
  HERE: /\btree ?farm here\b|\b(?:this|here) is (?:a |the |my )?(?:tree ?farm|grove)\b|\bmark (?:this|here)\b.*\b(?:tree ?farm|grove)\b/,
  FORGET: /\b(?:forget|remove|clear|unmark)\b.*\b(?:tree ?farms?|groves?)\b/,
  FARM: /\b(?:start|make|build|set up|create|grow|begin|tend|fix|restart)\b.*\b(?:lit |birch |sapling )?tree ?farm\b|\b(?:lit|birch|sapling) (?:tree )?farm\b.*\b(?:start|build|tend)\b/,
  GROVE: /\bplant\b.*\b(?:grove|forest|saplings?|trees?)\b|\b(?:start|make|grow|begin)\b.*\b(?:a |the )?(?:grove|forest|tree ?farm)\b/,
  // the birch chamber (chamber.js, CIV-10): opt-in production in a human-built underground chamber. Matched before the phrases above.
  CH_STOP: /^(?:stop|cancel|quit|enough)\b.*\b(?:birch )?chamber\b/,
  CH_ROUTINE_ON: /\b(?:chamber|forestry)\b.*\broutine\b.*\b(?:on|start|enable)\b|\b(?:start|enable|turn on)\b.*\b(?:chamber|forestry)\b.*\broutine\b/,
  CH_ROUTINE_OFF: /\b(?:chamber|forestry)\b.*\broutine\b.*\b(?:off|stop|disable|pause)\b|\b(?:stop|disable|turn off|pause)\b.*\b(?:chamber|forestry)\b.*\broutine\b/,
  CH_STATUS: /\b(?:birch )?chamber\b.*\b(?:status|report|progress|ledger)\b|\bhow (?:is|are) the (?:birch )?chamber\b/,
  CH_FORGET: /\b(?:forget|unmark)\b.*\bchamber\b/,
  CH_HERE: /\b(?:birch |tree |wood )?chamber here\b|\b(?:this|here) is (?:the |my |a |our )?(?:birch |tree |wood )?chamber\b|\bmark (?:this|here)\b.*\bchamber\b/,
  CH_BUILD: /\b(?:build|set up|start|make|lay out|plant)\b.*\b(?:birch |tree |wood )?(?:farm in the )?chamber\b/,
  CH_WORK: /\b(?:work|run|tend|harvest|cycle|operate|farm)\b.*\b(?:birch |tree |wood )?chamber\b|\bchamber cycle\b/,
  CHOP: new RegExp(`\\b(?:chop|cut|fell|cut down|harvest|farm|gather|collect|fetch|get|bring)\\b.*\\b${WOOD}\\b|\\b(?:wood ?cutting|lumber ?jack)\\b`)
}
const FILLER = /\b(hey|yo|claude|bot|ozogo444|please|pls|plz|can you|could you|would you|will you|can u|go ahead and|just|now|for me)\b/g
const norm = (text) => String(text).toLowerCase().replace(/[^\w\s',.-]/g, ' ').replace(FILLER, ' ').replace(/\s+/g, ' ').trim()

// "chop 5 trees" -> { count: 5 }, "get 40 logs" -> { wantLogs: 40, count: 12 }
function parseAmount(t) {
  const trees = /\b(\d+)\s*(?:more\s+)?trees?\b/.exec(t), logs = /\b(\d+)\s*(?:more\s+)?(?:logs?|wood|lumber)\b/.exec(t)
  if (trees) return { count: Math.min(30, Math.max(1, +trees[1])) }
  if (logs) return { wantLogs: Math.min(512, Math.max(1, +logs[1])), count: 12 }
  return {}
}

function register(api) {
  const { scheduler, say, PRIORITY } = api
  const log = (m) => api.log('treefarm', m)
  const config = baseConfig

  const file = api.statePath('treefarm-state.json')
  const state = stateStore.load({ file, log })
  const save = () => stateStore.save(file, state, api.now, log)

  const waypoints = () => { try { return JSON.parse(fs.readFileSync(path.join(api.dir, 'waypoints.json'), 'utf8').replace(/^﻿/, '')) } catch { return {} } }
  // sites: configured ones, the ones Walter marked ("tree farm here", a planted grove) and every waypoint named like a tree farm
  function sitesFn() {
    const re = new RegExp(config.sitePattern, 'i'), by = new Map()
    for (const s of config.sites || []) by.set(s.name, s)
    for (const s of state.sites) by.set(`${s.name}@${s.x},${s.z}`, s)
    for (const [name, w] of Object.entries(waypoints())) {
      if (re.test(name) && w && Number.isFinite(w.x) && Number.isFinite(w.z)) by.set(name, { name, x: w.x, y: Number.isFinite(w.y) ? w.y : 64, z: w.z })
    }
    return [...by.values()]
  }

  const engine = createEngine({
    bot: api.bot, say, goals: api.goals, tryGoto: (goal, label, ms, opts) => (opts && api.nav ? api.nav.goto(goal, { label, ms, ...opts }) : api.tryGoto(goal, label, ms)), safehand: api.safehand, stopNav: api.stopNav, gotoNear: api.gotoNear,
    canSee: api.canSee, ensureLineOfSight: api.ensureLineOfSight, depositSmeltables: api.depositSmeltables,
    requestChest: () => !!(api.commands && api.commands.dispatch && api.commands.dispatch(api.ownerName, 'make a chest')),      // the crafting module makes it (own scheduler task)
    config, state, save, sitesFn, now: api.now, log
  })

  // the birch chamber: its own state section, its own chests, its own opt-in routine (see chamber.js)
  function readRules() {
    try { return JSON.parse(fs.readFileSync(api.statePath('zone.json'), 'utf8')) }
    catch (error) { if (error.code === 'ENOENT') return {}; throw error }
  }
  const chamber = createChamber({ bot: api.bot, goals: api.goals, say, config, state, save, now: api.now, log, engine, readRules, privateZones: () => (typeof api.privateZones === 'function' ? api.privateZones() : []) })

  // ---------- tasks ----------
  const manualTask = (opts) => scheduler.submit({
    name: 'treefarm', key: 'treefarm', replace: true, priority: PRIORITY.CHAT, onUserStop: 'cancel',
    abort: () => engine.abort(), run: (ctx) => engine.run(ctx, { manual: true, ...opts })
  })
  // The lit lattice farm (farm.js): "build a tree farm" starts it near home (or where I stand), "tend the tree farm" replants and relights.
  const farmTask = (opts = {}) => scheduler.submit({
    name: 'treefarm', key: 'treefarm', replace: true, priority: PRIORITY.CHAT, onUserStop: 'cancel',
    abort: () => engine.abort(),
    run: async (ctx) => {
      try {
        const r = await engine.farm.build(ctx, { quiet: false, ...opts })
        if (!r.ok && r.why) say(`I could not start the tree farm: ${r.why}`.slice(0, 230))
        else if (r.needs && r.needs.length) say(`Tree farm needs: ${r.needs.join('; ')}`.slice(0, 230))
        return r.more ? { status: 'retry', afterMs: 5000 } : { status: 'done' }
      } catch (e) {
        if (e && e.name === 'AbortError') throw e
        say(`Tree farm stopped: ${e && (e.why || e.message)}`.slice(0, 200)); return { status: 'done' }
      }
    }
  })
  const groveTask = () => scheduler.submit({
    name: 'treefarm', key: 'treefarm', replace: true, priority: PRIORITY.CHAT, onUserStop: 'cancel',
    abort: () => engine.abort(), run: (ctx) => engine.plantGrove(ctx)
  })
  // Idle routine: on by default (Walter wants it in the rotation), only after quiet time, and it only works the tree farm sites.
  scheduler.routine({
    name: 'treefarm', priority: PRIORITY.FARM, idleOnly: true, defaultEnabled: false, intervalMs: 60000,   // off by default (Walter 2026-11-10: natural trees are kept; the autopilot's grove step builds the lit farm and wood-stock supplies wood). 'tree routine on' turns it back on
    due: () => engine.due(),
    make: () => { const followUp = engine.dueKind() === 'followup'; return { name: 'treefarm', abort: () => engine.abort(), run: (ctx) => { log(followUp ? 'idle tree follow-up' : 'idle tree run'); return engine.run(ctx, { manual: false, followUp }) } } }
  })

  // The birch chamber: "build the birch chamber" (one bounded build) and "work the birch chamber" (one cycle) as chat tasks; the routine
  // 'forestry' runs a cycle every chamber.cycleMinutes while idle. OFF by default: "chamber routine on" is Walter's opt-in.
  const chamberTask = (kind) => scheduler.submit({
    name: 'forestry', key: 'forestry', replace: true, priority: PRIORITY.CHAT, onUserStop: 'cancel',
    abort: () => engine.abort(),
    run: async (ctx) => {
      if (kind === 'build') { const r = await chamber.build(ctx); return r.busy ? { status: 'retry', afterMs: 20000 } : { status: 'done' } }
      return chamber.cycle(ctx, { manual: true })
    }
  })
  scheduler.routine({
    name: 'forestry', priority: PRIORITY.FARM, idleOnly: true, defaultEnabled: false, intervalMs: 60000,
    due: () => chamber.due(),
    make: () => ({ name: 'forestry', key: 'forestry', abort: () => engine.abort(), run: (ctx) => { log('idle birch chamber cycle'); return chamber.cycle(ctx) } })
  })

  // ---------- chat ----------
  const statusLine = () => {
    const s = engine.snapshot()
    const age = s.lastRunAgoS === null ? 'no run yet' : `last run ${Math.round(s.lastRunAgoS / 60)} min ago`
    const r = s.lastResult
    const res = r ? ` Last: ${r.trees} tree(s), ${r.logs} logs, ${r.planted} planted.` : ''
    return `Tree routine is ${scheduler.isEnabled('treefarm') ? 'ON' : 'OFF (say "tree routine on")'}, ${age}.${res} On me: ${s.logsInBag} logs, ${s.saplingsInBag} saplings. ${s.pendingReplants ? s.pendingReplants + ' spot(s) waiting for a sapling. ' : ''}Tree farms: ${s.sites.join(', ') || 'none known (say "build a tree farm" or "tree farm here")'}.${engine.farm.has() ? ' ' + engine.farm.farms().map(engine.farm.line).join(' ') : ''}`.slice(0, 235)
  }
  const markLine = (r) => {
    if (!r.ok) return `I cannot use this as the birch chamber: ${r.why}.`
    const c = r.chamber, b = c.box
    return `Birch chamber marked: ${b.x1 - b.x0 + 1} x ${b.z1 - b.z0 + 1} at ${b.x0}, ${b.y}, ${b.z0} (${c.floor} floor blocks), ${c.storage.length} chest(s), ${c.protect.length} build block(s) I keep clear of. ${r.fit.ok ? `A ${r.fit.rect.cols} x ${r.fit.rect.rows} lattice fits. Say "build the birch chamber".` : r.fit.why + '.'}`
  }
  const commands = [
    { name: 'chamber-routine-off', help: 'chamber routine off', risk: 'low', allowNeg: true, match: P.CH_ROUTINE_OFF, run() { scheduler.setEnabled('forestry', false); scheduler.cancel('forestry', 'routine-off'); say('Chamber routine off.') } },
    { name: 'chamber-routine-on', help: 'chamber routine on', risk: 'high', allowNeg: true, match: P.CH_ROUTINE_ON, run() { scheduler.setEnabled('forestry', true); say(state.chamber ? 'Chamber routine on: when I am idle I tend, harvest, deposit and grow the birch chamber.' : `Chamber routine on, but ${chamber.line().replace(/^Birch chamber: /, '')}`) } },
    { name: 'chamber-stop', help: 'stop the chamber', risk: 'low', allowNeg: true, match: P.CH_STOP, run() { scheduler.cancel('forestry', 'user-stop'); engine.abort(); say('OK, stopped working the birch chamber.') } },
    { name: 'chamber-status', help: 'chamber status', risk: 'low', allowNeg: true, match: P.CH_STATUS, run() { say(`${chamber.line()} Routine ${scheduler.isEnabled('forestry') ? 'ON' : 'OFF'}.`.slice(0, 235)) } },
    { name: 'chamber-forget', help: 'forget the chamber', risk: 'low', match: P.CH_FORGET, run() { say(chamber.forget() ? 'Forgot the birch chamber (the farm in it stays as it is).' : 'I had no birch chamber saved.') } },
    { name: 'chamber-here', help: 'birch chamber here', risk: 'high', match: P.CH_HERE, run() { say(markLine(chamber.mark()).slice(0, 235)) } },
    { name: 'chamber-build', help: 'build the birch chamber', risk: 'high', match: P.CH_BUILD, run() { chamberTask('build') } },
    { name: 'chamber-work', help: 'work the birch chamber', risk: 'high', match: P.CH_WORK, run() { chamberTask('cycle') } },
    { name: 'tree-stop', help: 'stop chopping', risk: 'low', allowNeg: true, match: P.STOP, run() { scheduler.cancel('treefarm', 'user-stop'); say('OK, stopped chopping.') } },
    { name: 'tree-routine-on', help: 'tree routine on', risk: 'high', allowNeg: true, match: P.ROUTINE_ON, run() { scheduler.setEnabled('treefarm', true); say('Tree routine on: when I am idle in daytime I chop the grown trees at the tree farm, replant, and put the wood away.') } },
    { name: 'tree-routine-off', help: 'tree routine off', risk: 'low', allowNeg: true, match: P.ROUTINE_OFF, run() { scheduler.setEnabled('treefarm', false); scheduler.cancel('treefarm', 'routine-off'); say('Tree routine off.') } },
    { name: 'tree-status', help: 'tree status | how is the tree farm', risk: 'low', allowNeg: true, match: P.STATUS, run() { say(statusLine()) } },
    { name: 'build-tree-farm', help: 'build a tree farm | tend the tree farm', risk: 'high', match: P.FARM, run() { farmTask() } },
    { name: 'tree-farm-here', help: 'tree farm here', risk: 'high', match: P.HERE, run() { const p = engine.markSite(); say(`OK, ${p.x}, ${p.y}, ${p.z} is a tree farm now. I will chop the grown trees around it.`) } },
    { name: 'tree-farm-forget', help: 'forget tree farm', risk: 'low', match: P.FORGET, run() { const n = engine.forgetSites(); say(n ? 'Forgot the tree farm sites I had saved (waypoints stay).' : 'I had no saved tree farm sites.') } },
    { name: 'plant-grove', help: 'plant a grove', risk: 'high', match: P.GROVE, run() { groveTask() } },
    { name: 'chop-trees', help: 'chop trees | cut down trees | get wood', risk: 'high', match: P.CHOP,
      run(user, text, t) { manualTask(parseAmount(t || norm(text))) } }
  ]
  for (const c of commands) { try { api.commands.add({ ...c, match: (u, t) => !(!c.allowNeg && (NEG.test(t) || QUESTION.test(t))) && c.match.test(t) }) } catch (e) { log(`command ${c.name} not added: ${e.message}`) } }

  // Runs before the brain commands of the same wording ("farm" / "get" phrases of the routines and crafting modules).
  function onChat(user, text) {
    const t = norm(text)
    for (const c of commands) {
      if (!c.allowNeg && (NEG.test(t) || QUESTION.test(t))) continue
      let hit = false
      try { hit = c.match.test(t) } catch { /* bad pattern: skip */ }
      if (!hit) continue
      try { c.run(user, text, t) } catch (e) { log(`command ${c.name}: ${e.message}`); say(`That failed: ${e.message}`.slice(0, 150)) }
      return true
    }
    return false
  }

  // for the think-brain skill (autopilot/think.js) and the legacy grove step: primitives only, the caller decides when
  api.treefarm = { engine, farm: engine.farm, chamber, naturalPolicy: (o) => engine.farm.naturalPolicy(o), sitesFn }
  return {
    name: 'treefarm',
    provides: ['treefarm'],
    start() { /* nothing to start: the routine is registered with the scheduler */ },
    stop() { engine.abort() },
    status: () => engine.snapshot(),
    onChat, engine, state, sitesFn, chamber
  }
}
register.meta = require('./meta.json')

module.exports = register
module.exports.meta = register.meta
module.exports.phrases = P
module.exports.parseAmount = parseAmount
