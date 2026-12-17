// brain/netherroute: an opt-in, protected Nether supply route (issue #741, CIV-31). Walter declares two lit portals, a landing beside each,
// a source chest in the Nether (in reach of the Nether landing) and a store chest at home, and asks for cargo. The bot crosses only through
// the declared portals, checks the dimension and both landings on every crossing, takes only the requested cargo, brings it back and reads
// the store chest before and after. Nothing runs until "supply start".
//   chat: "supply portal home X Y Z" | "supply landing home X Y Z" | "supply portal nether X Y Z" | "supply landing nether X Y Z"
//         "supply source X Y Z" (the Nether chest) | "supply store X Y Z" (the home chest) | "supply want ITEM N" | "supply drop ITEM"
//         "supply start" | "supply home" (come back with what I carry, no fetching; works while blocked) | "supply stop" (cancel; an open
//         trip stays open) | "supply ok" (Walter checked the route: lift a block) | "supply status" | "supply report" (assumed vs earned)
//   state: brain/state/netherroute.json   loop: ./route.js   safety: ./endpoint.js   body: ./io.js (brain/ironfarm io plus portal moves)
// Rules kept: no digging, placing, fighting or building; portals are only walked into, never lit; the pathfinder is never used in the Nether
// (short straight steps only); the lava-in-hand guard runs before every step; reach, line of sight and the work zone for every chest;
// private chests refused by S.fetch; the bot's own items are never stored.
'use strict'
const fs = require('fs')
const { makeRouteIo } = require('./io')
const { runRoute, normalizeConfig, configGap, report, unblock, remaining, listOf } = require('./route')

const SIDE = { home: 'home', overworld: 'home', nether: 'far', far: 'far' }

module.exports = function register(api) {
  const { bot, scheduler, PRIORITY } = api
  const file = api.statePath('netherroute.json')
  const log = (line) => api.log('netherroute', line)
  const say = (text) => { try { api.say(String(text).slice(0, 230)) } catch {} }
  let st = { active: false, mode: 'supply', config: { home: {}, far: {}, wants: [] }, run: {} }
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    st = { ...st, ...saved, config: { ...st.config, ...(saved.config || {}) } }
  } catch {}
  const save = () => { try { const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(st, null, 1)); fs.renameSync(tmp, file) } catch (error) { log('save failed: ' + error.message) } }
  const openTripNote = () => st.run.trip ? ` A trip is open (${st.run.trip.lastStop ? st.run.trip.lastStop.status : 'paused'}): "supply home" brings me and what I carry back.` : ''
  // a different route is a new situation: its block and its proof of repeat trips start over
  const routeChanged = () => { unblock(st.run); st.run.proof = { roundTrips: 0, earningTrips: 0 }; st.run.repeatable = false }

  function summary(result) {
    const earnedNow = {}
    for (const record of result.records || []) for (const [item, count] of Object.entries(record.earned || {})) earnedNow[item] = (earnedNow[item] || 0) + count
    const earned = listOf(earnedNow)
    if (result.status === 'filled') return `Supply order filled${earned ? `: ${earned} earned this run` : ''}, every unit seen leaving the Nether chest and arriving in the store.`
    const blocked = st.run.blocked ? ' Say "supply ok" once you have checked the route.' : ''
    // a "supply home" trip that only stored cargo has no reason to give: it said "Supply delivered: ." on real physics
    return `Supply ${result.status}${result.why ? `: ${result.why}` : ''}.${earned ? ` Earned this run: ${earned}.` : ''}${blocked}${openTripNote()}`
  }
  async function run(ctx) {
    const skills = bot._ap && bot._ap.S
    if (!skills) { st.active = false; save(); say('Supply route: my body skills are not loaded, so I cannot travel.'); return { status: 'done' } }
    const wasRepeatable = !!st.run.repeatable
    let result
    try {
      result = await skills.withCtx(ctx, () => runRoute(makeRouteIo({ bot, S: skills, ctx, api }), st.config, st.run, { mode: st.mode, save, log }))
    } catch (error) {
      save()
      if (error && error.name === 'AbortError') throw error
      st.active = false; save(); log('error ' + (error && error.stack || error))
      say(`Supply route stopped: ${error.message}.${openTripNote()}`)
      return { status: 'done' }
    } finally { try { skills.closeWindows(); skills.stopMoving() } catch {} }
    st.active = false
    save()
    if (!wasRepeatable && st.run.repeatable) say('The supply route repeats: two round trips through the declared portals each brought cargo I saw arrive in the store.')
    say(summary(result))
    return { status: 'done' }
  }
  function submit(mode) {
    st.mode = mode; st.active = true; save()
    scheduler.submit({ name: 'netherroute', key: 'netherroute', priority: PRIORITY.FURNACE, onUserStop: 'park', run, abort: () => { try { bot._ap.S.stopMoving() } catch {} } })
    try { scheduler.resumeParked && scheduler.resumeParked('netherroute') } catch {}
  }

  const COORDS = '(-?\\d+)[ ,]+(-?\\d+)[ ,]+(-?\\d+)'
  const PORTALRE = new RegExp(`^\\W*supply\\s+portal\\s+(home|overworld|nether|far)\\s+(?:at\\s+)?${COORDS}`, 'i')
  const LANDRE = new RegExp(`^\\W*supply\\s+landing\\s+(home|overworld|nether|far)\\s+(?:at\\s+)?${COORDS}`, 'i')
  const STORERE = new RegExp(`^\\W*supply\\s+store\\s+(?:chest\\s+)?(?:at\\s+)?${COORDS}`, 'i')
  const SOURCERE = new RegExp(`^\\W*supply\\s+source\\s+(?:chest\\s+)?(?:at\\s+)?${COORDS}`, 'i')
  const WANTRE = /^\W*supply\s+want\s+([a-z0-9_]+)\s+(\d+)/i
  const DROPRE = /^\W*supply\s+(?:drop|remove)\s+([a-z0-9_]+)/i
  const STARTRE = /^\W*supply\s+(?:start|run)\b/i
  const HOMERE = /^\W*supply\s+(?:home|return)\b/i
  const OKRE = /^\W*supply\s+(?:ok|okay|checked)\b/i
  const STOPRE = /^\W*supply\s+(?:stop|cancel|pause)\b/i
  const STATUSRE = /^\W*supply\s+status\b/i
  const REPORTRE = /^\W*supply\s+report\b/i
  const ALL = [PORTALRE, LANDRE, STORERE, SOURCERE, WANTRE, DROPRE, STARTRE, HOMERE, OKRE, STOPRE, STATUSRE, REPORTRE]

  function status() {
    const cfg = normalizeConfig(st.config), proof = st.run.proof || { roundTrips: 0, earningTrips: 0 }
    const gap = configGap(cfg)
    return `Supply route ${st.active ? `running (${st.mode})` : st.run.blocked ? 'blocked' : 'idle'}: wanted ${listOf(remaining(cfg, st.run)) || 'nothing'}, earned ${listOf(st.run.earned) || 'nothing'};` +
      ` ${proof.roundTrips} verified round trips, ${proof.earningTrips} with cargo${st.run.repeatable ? ', repeatable' : ''}${gap ? `; ${gap}` : ''}${st.run.blocked ? `; blocked: ${st.run.blocked}` : ''}.${openTripNote()}`
  }
  function reportLine() {
    const book = report(st.config, st.run)
    return `Earned (every step seen): ${listOf(book.earned) || 'nothing'}. Not credited: ${listOf(book.uncredited) || 'nothing'}. Lost: ${listOf(book.lost) || 'nothing'}.` +
      ` Another hand's: ${listOf(book.gained) || 'nothing'}. Assumed, not proven: the portals, landings and Nether stock were declared by you.`
  }
  try {
    api.commands.add({ name: 'netherroute', help: 'supply portal home|nether X Y Z | supply landing home|nether X Y Z | supply source X Y Z | supply store X Y Z | supply want ITEM N | supply drop ITEM | supply start | supply home | supply stop | supply ok | supply status | supply report', risk: 'high',
      match: (user, text) => ALL.some(pattern => pattern.test(text)),
      run(user, raw, norm) {
        const text = norm || String(raw || '').toLowerCase()
        if (api.ownerName && user !== api.ownerName && ![STATUSRE, REPORTRE, STOPRE].some(pattern => pattern.test(text))) return say(`Only ${api.ownerName} can change or run the supply route.`)
        let match
        const at = (found, from) => [Number(found[from]), Number(found[from + 1]), Number(found[from + 2])]
        if ((match = PORTALRE.exec(text))) {
          const side = SIDE[match[1].toLowerCase()]
          st.config[side] = { ...(st.config[side] || {}), portal: at(match, 2) }; routeChanged(); save()
          return say(`The ${side === 'home' ? 'overworld' : 'Nether'} portal of the supply route is at ${at(match, 2).join(' ')}. I only walk into it, never light or build it.`)
        }
        if ((match = LANDRE.exec(text))) {
          const side = SIDE[match[1].toLowerCase()]
          st.config[side] = { ...(st.config[side] || {}), landing: at(match, 2) }; routeChanged(); save()
          return say(`The ${side === 'home' ? 'overworld' : 'Nether'} landing is ${at(match, 2).join(' ')}. I check it is safe on every crossing.`)
        }
        if ((match = STORERE.exec(text))) { st.config.home = { ...(st.config.home || {}), chest: at(match, 1) }; routeChanged(); save(); return say(`Supply cargo goes into the chest at ${at(match, 1).join(' ')}.`) }
        if ((match = SOURCERE.exec(text))) { st.config.far = { ...(st.config.far || {}), chest: at(match, 1) }; routeChanged(); save(); return say(`I take supply cargo from the Nether chest at ${at(match, 1).join(' ')}, only what you ask for.`) }
        if ((match = WANTRE.exec(text))) {
          const item = match[1].toLowerCase(), count = Number(match[2])
          if (!(count > 0)) return say('A supply order needs a count above 0.')
          st.config.wants = (st.config.wants || []).filter(line => line.item !== item).concat([{ item, count }])
          st.run.earned = { ...(st.run.earned || {}), [item]: 0 }
          unblock(st.run); save()
          return say(`Supply order: ${count} ${item} into the store.`)
        }
        if ((match = DROPRE.exec(text))) { const item = match[1].toLowerCase(); st.config.wants = (st.config.wants || []).filter(line => line.item !== item); save(); return say(`${item} is off the supply order.`) }
        if (STATUSRE.test(text)) return say(status())
        if (REPORTRE.test(text)) return say(reportLine())
        if (STOPRE.test(text)) {
          st.active = false; save()
          try { scheduler.cancel('netherroute', 'cancelled') } catch {}
          return say(`Supply route stopped.${openTripNote()}`)
        }
        if (OKRE.test(text)) { unblock(st.run); save(); return say(st.run.trip ? `Route block lifted.${openTripNote()}` : 'Route block lifted. Say "supply start" to run it.') }
        if (HOMERE.test(text)) { submit('home'); return say('Coming home with what I carry for the supply route; no fetching.') }
        if (STARTRE.test(text)) {
          const gap = configGap(normalizeConfig(st.config))
          if (gap) return say(`Supply route not ready: ${gap}.`)
          if (st.run.blocked) return say(`Supply route blocked: ${st.run.blocked}. Say "supply ok" once you have checked it, or "supply home".`)
          submit('supply')
          return say(`Supply route: fetching ${listOf(remaining(normalizeConfig(st.config), st.run)) || 'nothing more'} through the declared portals.`)
        }
      } })
  } catch (error) { log('command not added: ' + error.message) }

  return {
    name: 'netherroute',
    start() { if (st.active) submit(st.mode || 'supply') },
    status: () => ({ active: st.active, mode: st.mode, config: st.config, blocked: st.run.blocked || null, earned: st.run.earned || {}, proof: st.run.proof || null, repeatable: !!st.run.repeatable, openTrip: report(st.config, st.run).openTrip, history: (st.run.history || []).slice(-4) }),
    state: () => st
  }
}
module.exports.meta = require('./meta.json')
