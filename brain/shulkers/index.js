// brain/shulkers: recover shulker boxes after the human beat the dragon (issue #743, CIV-33). Opt-in: nothing runs until the owner confirms the
// victory and asks. The bot goes through the stronghold portal, across the main island to a gateway, throws a pearl into it, searches the outer
// islands within a bound, fights shulkers it can reach and see, comes back through the return gateway and the exit portal, crafts shulker boxes
// from the shells it gained and stores them in a declared chest, which it reads back. The human fights the dragon; this job never does.
//   chat: "shulker chest X Y Z" (the store chest at home) | "shulker portal X Y Z" (a lit End portal cell in the stronghold)
//         "shulker gateway X Y Z" (the main-island gateway block) | "shulker throw X Y Z" (where to stand to throw a pearl into it)
//         "shulker exit X Y Z" (an exit portal cell on the main island) | "shulker want N" (boxes in all)
//         "shulker victory" (the owner's word that the dragon is dead) | "shulker revoke" | "shulker start" | "shulker home"
//         "shulker ok" (lift a block) | "shulker stop" | "shulker status" | "shulker plan" (the retrieval plan)
//   state: brain/state/shulkers.json   loop: ./trip.js   plan: ./plan.js   body: ./io.js
'use strict'
const fs = require('fs')
const { makeShulkerIo } = require('./io')
const { runTrip, unblock, delivered } = require('./trip')
const { normalizeConfig, configGap, confirmation, retrievalPlan, label } = require('./plan')

const PLACES = { chest: 'chest', portal: 'portal', gateway: 'gateway', throw: 'stance', stance: 'stance', exit: 'exit' }

module.exports = function register(api) {
  const { bot, scheduler, PRIORITY } = api
  const file = api.statePath('shulkers.json')
  const log = (message) => api.log('shulkers', message)
  const say = (text) => { try { api.say(String(text).slice(0, 230)) } catch {} }
  const now = () => (api.now ? api.now() : Date.now())
  let st = { active: false, mode: null, config: {}, run: {} }
  try { const saved = JSON.parse(fs.readFileSync(file, 'utf8')); st = { ...st, ...saved, config: { ...(saved.config || {}) }, run: { ...(saved.run || {}) } } } catch {}
  const save = () => { try { const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(st, null, 1)); fs.renameSync(tmp, file) } catch (error) { log('save failed: ' + error.message) } }
  const openNote = () => (st.run.trip ? ` A trip is open (${st.run.trip.phase}): "shulker home" brings me and what I carry back.` : '')

  async function run(ctx) {
    const skills = bot._ap && bot._ap.S
    if (!skills) { st.active = false; save(); say('Shulker trip: my body skills are not loaded.'); return { status: 'done' } }
    let result
    try {
      result = await skills.withCtx(ctx, () => runTrip(makeShulkerIo({ api, bot, S: skills, ctx, log }), st.config, st.run, { mode: st.mode, owner: api.ownerName, save, log }))
    } catch (error) {
      save()
      if (error && error.name === 'AbortError') throw error
      st.active = false; save(); log('error ' + (error && error.stack || error))
      say(`Shulker trip stopped: ${error.message}.${openNote()}`)
      return { status: 'done' }
    } finally { try { skills.closeWindows(); skills.stopMoving() } catch {} }
    st.active = false; st.mode = null; save()
    const block = st.run.blocked ? ' Say "shulker ok" once you have looked.' : ''
    say(`Shulker trip ${result.status}: ${result.why}.${block}${openNote()}`)
    if (st.run.repeatable && result.record && result.record.delivered) say('The shulker route repeats: two trips crossed both gateways and delivered boxes I saw in the chest. "shulker plan" has the way.')
    return { status: 'done' }
  }
  function submit() {
    scheduler.submit({ name: 'shulkers', key: 'shulkers', priority: PRIORITY.FURNACE, onUserStop: 'park', run, abort: () => { try { bot._ap.S.stopMoving() } catch {} } })
    try { scheduler.resumeParked && scheduler.resumeParked('shulkers') } catch {}
  }
  function start(mode) {
    if (st.active) return say(`The shulker trip is already running (${st.mode}). Say "shulker stop" first.`)
    const cfg = normalizeConfig(st.config)
    const gap = configGap(cfg)
    if (gap) return say(`Shulker trip: ${gap}.`)
    if (mode === 'home' && !st.run.trip) return say('No shulker trip is open.')
    if (mode === 'trip' && !st.run.trip) {
      if (st.run.blocked) return say(`Shulker trip blocked: ${st.run.blocked}. Say "shulker ok" once you have looked.`)
      const word = confirmation(st.run, { owner: api.ownerName, now: now(), maxAgeMs: cfg.confirmMaxAgeMs })
      if (!word.ok) return say(`Not going to the End: ${word.why}.`)
    }
    st.active = true; st.mode = mode; save(); submit()
    return say(mode === 'home' ? 'Coming home with what I carry.' : `Going for ${cfg.boxes - delivered(st.run)} shulker boxes: portal ${label(cfg.portal)}, gateway ${label(cfg.gateway)}, home to ${label(cfg.chest)}.`)
  }
  function status() {
    const cfg = normalizeConfig(st.config), word = confirmation(st.run, { owner: api.ownerName, now: now(), maxAgeMs: cfg.confirmMaxAgeMs })
    const last = (st.run.trips || []).at(-1)
    return `Shulker trip ${st.active ? `running (${st.mode})` : 'idle'}: ${delivered(st.run)}/${cfg.boxes} boxes delivered; victory ${word.ok ? 'confirmed' : 'not confirmed'}` +
      `${last ? `; last trip ${last.status}` : ''}${st.run.blocked ? `; blocked: ${st.run.blocked}` : ''}${configGap(cfg) ? `; ${configGap(cfg)}` : ''}.`
  }

  const POS = '(-?\\d+)[ ,]+(-?\\d+)[ ,]+(-?\\d+)'
  const PLACERE = new RegExp(`^\\W*shulker\\s+(chest|portal|gateway|throw|stance|exit)\\s+(?:at\\s+)?${POS}`, 'i')
  const WANTRE = /^\W*shulker\s+want\s+(\d+)/i
  const VICTORYRE = /^\W*shulker\s+victory\b/i
  const REVOKERE = /^\W*shulker\s+revoke\b/i
  const STARTRE = /^\W*shulker\s+(start|home)\b/i
  const OKRE = /^\W*shulker\s+ok\b/i
  const STOPRE = /^\W*shulker\s+(?:stop|cancel|pause)\b/i
  const STATUSRE = /^\W*shulker\s+status\b/i
  const PLANRE = /^\W*shulker\s+plan\b/i
  const OPEN = [STATUSRE, PLANRE, STOPRE]
  try {
    api.commands.add({ name: 'shulkers', help: 'shulker chest|portal|gateway|throw|exit X Y Z | shulker want N | shulker victory | shulker revoke | shulker ok | shulker stop | shulker status | shulker plan', risk: 'low',
      match: (user, text) => [PLACERE, WANTRE, VICTORYRE, REVOKERE, OKRE, STOPRE, STATUSRE, PLANRE].some(pattern => pattern.test(text)),
      run(user, raw, norm) {
        const text = norm || String(raw || '').toLowerCase()
        if (api.ownerName && user !== api.ownerName && !OPEN.some(pattern => pattern.test(text))) return say(`Only ${api.ownerName} can change the shulker trip.`)
        let match
        if ((match = PLACERE.exec(text))) {
          const key = PLACES[match[1].toLowerCase()]
          st.config[key] = [Number(match[2]), Number(match[3]), Number(match[4])]; save()
          const gap = configGap(normalizeConfig(st.config))
          return say(`Shulker ${key} set to ${st.config[key].join(' ')}.${gap ? ` Next: ${gap}.` : ' The route is declared.'}`)
        }
        if ((match = WANTRE.exec(text))) { st.config.boxes = Math.max(1, Number(match[1])); save(); return say(`Shulker order: ${st.config.boxes} boxes in all, ${delivered(st.run)} delivered.`) }
        if (VICTORYRE.test(text)) { st.run.confirmed = { by: user, at: now() }; save(); return say('Noted: you beat the dragon. I check the End by sight when I get there, and turn back if I see a dragon.') }
        if (REVOKERE.test(text)) { if (st.run.confirmed) st.run.confirmed.withdrawn = `withdrawn by ${user}`; save(); return say('Victory confirmation withdrawn; I stay out of the End.') }
        if (OKRE.test(text)) { unblock(st.run); save(); return say('Shulker trip unblocked.') }
        if (STATUSRE.test(text)) return say(status())
        if (PLANRE.test(text)) { const plan = retrievalPlan(normalizeConfig(st.config), st.run); return say(plan.lines ? `Retrieval plan (${plan.why}): ${plan.lines.join('; ')}.` : `No retrieval plan: ${plan.why}.`) }
        if (STOPRE.test(text)) {
          st.active = false; st.mode = null; save()
          try { scheduler.cancel('shulkers', 'cancelled') } catch {}
          return say(`Shulker trip stopped.${openNote()}`)
        }
      } })
    api.commands.add({ name: 'shulkers-trip', help: 'shulker start | shulker home', risk: 'high',
      match: (user, text) => STARTRE.test(text),
      run(user, raw, norm) {
        const match = STARTRE.exec(norm || String(raw || '').toLowerCase())
        if (api.ownerName && user !== api.ownerName) return say(`Only ${api.ownerName} can send me to the End.`)
        return start(match[1].toLowerCase() === 'home' ? 'home' : 'trip')
      } })
  } catch (error) { log('command not added: ' + error.message) }

  return {
    name: 'shulkers',
    start() { if (st.active) submit() },
    status: () => ({ active: st.active, mode: st.mode, config: st.config, delivered: delivered(st.run), blocked: st.run.blocked || null, plan: retrievalPlan(normalizeConfig(st.config), st.run), trips: st.run.trips || [] }),
    state: () => st
  }
}
module.exports.meta = require('./meta.json')
module.exports.makeShulkerIo = makeShulkerIo
