// brain/autopilot/advise.js: the bot's side of the bounded proposal interface (issue #454, roadmap #439; docs/PROPOSALS.md).
// brain/pilot/proposals.js asks a strategy model in the BACKGROUND and hands back only what is fresh, allowed and new. This file decides WHEN to ask and what to do with an answer:
//   event       after a death, a danger reflex, a stall or a mission change: a few vetted actions, run through think.js's own runAction (so its gates and reflexes stay in force)
//   dawn        once per in-game day: a brief (intent, focus, holds, free time). Delivered as the answer to the memory module's own pending brief request (its checks and caps apply
//               again), or, where that module is off, as G.brief when no brief is active. Never replaces a brief that is already active.
//   reflection  after a quiet spell (sleeping, free time, idle at home): one lesson, appended to lessons.md as data. It never acts and never edits the strategy.
// Off unless the switch is on (AUTOPILOT_PROPOSALS=1|on or brain/state/proposals-on; AUTOPILOT_PROPOSALS=0|off or proposals-off always wins; the provider and caps are in
// brain/pilot/config.json "proposals"). With it off, or with any answer missing, slow, stale, malformed, unauthorized or a repeat, G.step does exactly what it did before:
// this wrapper only adds work in front of the step when a proposal passed every check, and it never waits for a model. Faults here fail open; three switch it off for the session.
'use strict'
const fs = require('fs')
const path = require('path')
const BRIEF = require('../memory/brief')
const R = require('../pilot/proposal-rules')

// the digging / placing actions an approved job may use (a proposal can never start such a job; it can only continue one that is already approved)
const JOB_ACTIONS = Object.freeze({ 'iron-expedition': ['gather', 'tunnel', 'go_down_mine', 'smelt', 'chop_trees'] })
const CHECK_MS = 2000, IDLE_MS = 45000, FAILED_MS = 10 * 60000, MAX_FAULTS = 3
const IDLE_STEP = /^(whimsy|home|light-home|night-home|idle|wait)$/
const clean = R.clean

module.exports = function makeAdvisor(G, S, api, log, deps = {}) {
  const bot = S.bot
  const now = () => (deps.now ? deps.now() : api.now ? api.now() : Date.now())
  const X = { tripped: false, faults: 0, counters: { asked: 0, skipped: {}, events: 0, dawn: 0, reflections: 0, aborted: 0 } }
  const P = () => deps.proposals || (api.pilot && api.pilot.proposals) || null
  const note = (m) => { try { G.note(m) } catch { log('PROPOSAL', m) } }
  const timers = [], failed = new Map()
  let lastCheck = 0, dawnDay = null, idleSince = null, deaths = 0, lastDeathAt = null, lastDeathDim = null, pendingDeath = false, lastMission = null, busy = false

  const skip = (why) => { X.counters.skipped[why] = (X.counters.skipped[why] || 0) + 1; return false }
  X.enabled = () => { if (X.tripped) return false; try { const p = P(); return !!(p && p.enabled()) } catch { return false } }
  X.fault = (e) => { X.faults++; log('PROPOSAL_ERR', (e && (e.stack || e.message)) || String(e)); if (X.faults >= MAX_FAULTS && !X.tripped) { X.tripped = true; note('proposals switched off for this session after repeated errors') } }

  // ---------------------------------------------------------------- the facts a question is based on, and checked against again at the moment of use
  const dimOf = () => String((bot.game && bot.game.dimension) || '').replace('minecraft:', '')
  const missionNow = () => {
    try {
      if (!G.mission || !G.mission.enabled || !G.mission.enabled()) return null
      const a = G.mission.status().active; return a ? { id: a.id, kind: a.kind, phase: a.phase } : null
    } catch { return null }
  }
  const memoryHandle = () => { try { return bot._memory && bot._memory.status ? bot._memory.status() : null } catch { return null } }
  const briefFiles = () => ({ req: api.statePath('memory/brief-request.json'), ans: api.statePath('memory/brief-answer.json') })
  const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, '')) } catch { return null } }
  const pendingBriefReq = () => { const m = memoryHandle(); if (!m || !m.enabled || !m.waiting) return null; const r = readJson(briefFiles().req); return r && r.id ? r : null }
  X.facts = () => {
    const e = bot.entity, p = e && e.position, t = bot.time || {}
    const tod = Number.isFinite(t.timeOfDay) ? t.timeOfDay : null
    let night = false; try { night = !!S.isNight() } catch { /* clock unknown */ }
    const phase = night ? 'night' : (tod != null && tod >= 11500 ? 'dusk' : 'day')
    let hostilesNear = 0; try { hostilesNear = S.hostilesNear(16).length } catch { /* no scan */ }
    let foodPoints = 0; try { foodPoints = S.foodPoints() } catch { /* no inventory */ }
    let underground = false; try { underground = !S.skyVisible() } catch { /* unknown */ }
    const req = pendingBriefReq()
    return {
      day: Number.isFinite(t.day) ? t.day : null, tod, phase, dim: dimOf(), hp: Math.round(bot.health || 0), food: Math.round(bot.food || 0), foodPoints,
      pos: p ? [Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)] : null, underground, hostilesNear, sleeping: !!bot.isSleeping,
      deaths, lastDeathAgeMs: lastDeathAt == null ? null : now() - lastDeathAt, sameDimAsDeath: lastDeathDim == null ? undefined : lastDeathDim === dimOf(),
      mission: (() => { const m = missionNow(); return m ? { id: m.id, phase: m.phase } : null })(), step: G.lastStep || null, briefReq: req ? req.id : null,
    }
  }
  X.approved = () => { const m = missionNow(); return new Set([...(m && JOB_ACTIONS[m.kind] ? JOB_ACTIONS[m.kind] : []), ...((deps.approved && deps.approved()) || [])]) }
  const blocked = (action, args) => {
    const sig = action + JSON.stringify(args || {}), at = failed.get(sig)
    if (at != null && now() - at < FAILED_MS) return `it failed ${Math.round((now() - at) / 1000)} s ago and nothing was changed since`
    if (action === 'routine' && G.retry && G.retry.blocks) { try { const h = G.retry.blocks(args && args.id); if (h) return `the retry policy holds it (${clean(h.why || h.reason || 'unchanged failure')})` } catch { /* fail open */ } }
    return null
  }
  const stepIds = () => { try { return typeof G.stepIds === 'function' ? G.stepIds() : (G.steps || []).map(s => s.id) } catch { return [] } }
  const recentLog = () => { try { return ((bot._ap && bot._ap.T && bot._ap.T.hist) || G.log || []).slice(-6).map(l => clean(l).slice(0, 160)) } catch { return [] } }
  const lessonsFile = () => api.statePath('lessons.md')
  const readLessons = (n) => { try { return fs.readFileSync(lessonsFile(), 'utf8').split(/\r?\n/).filter(l => l.trim() && !/^# /.test(l)).slice(-n).map(l => l.slice(0, 300)) } catch { return [] } }
  // who can run an event proposal: think.js's runAction (its gates, kit rules and danger reflex stay in force), or a test's own. No executor = no question asked (nothing to spend money on).
  const executor = () => deps.exec || (bot._ap && !bot._ap.thinkOff && bot._ap.T && bot._ap.T.enabled !== false && bot._ap.T.runAction) || null

  // ---------------------------------------------------------------- asking
  function ask(kind, trigger, key, extra = {}) {
    const p = P(); if (!p) return false
    X.counters.asked++
    const r = p.request(kind, { trigger, key, facts: X.facts(), steps: stepIds(), ...extra })
    if (!r.ok && r.reason !== 'disabled') skip(r.reason)
    return r.ok
  }
  X.onEvent = (trigger, info = {}) => {            // think.js and the listeners below report here; this only asks, never acts, never waits
    try {
      if (!X.enabled()) return false
      if (!executor()) return skip('no-executor')
      if (!R.TRIGGERS.event.includes(trigger)) return skip('bad-trigger')
      const why = clean(info.why).slice(0, 120)
      return ask('event', trigger, trigger === 'death' ? deaths : why.slice(0, 40), { context: { why, recent: recentLog(), jobs: [...X.approved()], lessons: readLessons(3) } })
    } catch (e) { X.fault(e); return false }
  }

  // the cheap, throttled check for the clock-driven questions (dawn, downtime) and for a mission change; runs on the step thread, touches no model
  function triggers(t) {
    const f = X.facts()
    if (pendingDeath && bot.health > 0 && bot.entity) { pendingDeath = false; X.onEvent('death', { why: `died ${deaths} time(s); respawned at hp ${f.hp}` }) }
    const m = f.mission, lm = lastMission
    if ((m && m.id) !== (lm && lm.id) || (m && m.phase) !== (lm && lm.phase)) { if (lm !== null || m) X.onEvent('mission', { why: m ? `mission ${m.id} now ${m.phase}` : 'the mission ended' }); lastMission = m }
    if (f.phase === 'day' && f.day != null && f.day !== dawnDay && f.tod != null && f.tod < 6000 && f.hp >= 10 && !f.hostilesNear) {
      const memOn = memoryHandle() && memoryHandle().enabled
      if (memOn && !f.briefReq) { dawnDay = f.day; skip('no-brief-request') }                     // the memory module owns the brief here: answer its request or nothing
      else {
        dawnDay = f.day
        const req = f.briefReq ? pendingBriefReq() : null
        ask('dawn', 'dawn', f.day, { day: f.day, context: { briefRequest: req ? trimRequest(req) : null, recent: recentLog(), lessons: readLessons(4) } })
      }
    }
    const idleNow = f.sleeping || IDLE_STEP.test(String(f.step || ''))
    if (idleNow) { if (idleSince == null) idleSince = t } else idleSince = null
    if (idleSince != null && t - idleSince >= IDLE_MS && f.hp >= 14 && !f.hostilesNear) {
      idleSince = t                                                                                // one question per quiet spell; the manager's gap and caps decide the rest
      ask('reflection', 'downtime', Math.floor(t / (30 * 60000)), { context: { recent: recentLog(), lessons: readLessons(5), stats: deathLine() } })
    }
  }
  const trimRequest = (r) => ({ day: r.day, clock: r.clock, state: r.state, lastBrief: r.lastBrief, refusedLastTime: (r.refusedLastTime || []).slice(0, 3), findings: (r.reviewerFindings || []).slice(0, 3), freeTimeChoices: Object.keys(BRIEF.WHIMSY) })
  const deathLine = () => ({ deaths, lastDeathMinutesAgo: lastDeathAt == null ? null : Math.round((now() - lastDeathAt) / 60000) })

  // ---------------------------------------------------------------- using an answer
  async function applyEvent(res) {
    const ex = executor(), f0 = X.facts(); const done = []
    if (!ex) { P().complete(res.id, { ok: false, note: 'no executor' }); return false }
    note(`proposal ${res.id}: ${res.proposal.thought || res.proposal.actions.map(a => a.action).join(' + ')}`)
    G.lastStep = 'proposal:' + res.proposal.actions.map(a => a.action).join('+')
    try { S.progress(G.lastStep) } catch { /* progress is a nicety */ }
    let ok = true, why = ''
    for (let i = 0; i < res.proposal.actions.length; i++) {
      const a = res.proposal.actions[i]
      S.check()
      if (i > 0) {                                                  // the world moves while an action runs: ask again before each further one
        const f = X.facts(), d = R.drift('event', f0, f, 0)
        if (d) { ok = false; why = 'stopped before ' + a.action + ': ' + d; break }
        const den = R.permit({ kind: 'event', actions: [a] }, { trigger: res.trigger, facts: f, approved: X.approved(), blocked })
        if (den) { ok = false; why = 'stopped before ' + a.action + ': ' + den.why; break }
      }
      let r
      try { r = await ex(a.action, a.args) } catch (e) { if (S.isAbort(e) || (e && (e.name === 'AbortError' || e.name === 'Interrupt'))) { X.counters.aborted++; P().complete(res.id, { ok: false, note: 'interrupted' }); throw e } r = { ok: false, note: clean(e && e.message) } }
      done.push(`${a.action}:${r && r.ok ? 'ok' : 'no'}`)
      if (!r || !r.ok) { ok = false; why = `${a.action} failed: ${clean(r && r.note).slice(0, 80)}`; failed.set(a.action + JSON.stringify(a.args || {}), now()); break }
    }
    P().complete(res.id, { ok, note: ok ? done.join(' ') : why + ' [' + done.join(' ') + ']' })
    try { const T = bot._ap && bot._ap.T; if (T && T.hist) { T.hist.push(`${new Date(now()).toISOString().slice(11, 19)} PROPOSAL ${res.id} ${done.join(' ')} -> ${ok ? 'OK' : 'FAILED ' + why}`); if (T.hist.length > 30) T.hist.shift() } } catch { /* the planner's recent list is a nicety */ }
    X.counters.events++
    return true
  }
  function applyDawn(res) {
    const b = res.proposal.brief, files = briefFiles(), f = X.facts()
    const m = memoryHandle()
    if (m && m.enabled) {                                           // the memory module owns the brief: answer its pending request, once, if nobody has
      const req = pendingBriefReq()
      if (!req || req.id !== f.briefReq) { P().complete(res.id, { ok: false, note: 'the brief request is gone' }); return false }
      const have = readJson(files.ans); if (have && have.id === req.id) { P().complete(res.id, { ok: false, note: 'someone answered first' }); return false }
      const day = f.day || 0
      const data = { intent: b.intent, focus: b.focus, holds: b.holds.map(h => ({ step: h.step, days: Math.max(1, h.untilDay - day), why: h.why })), freeTime: b.freeTime }
      try { fs.mkdirSync(path.dirname(files.ans), { recursive: true }); fs.writeFileSync(files.ans + '.tmp', JSON.stringify({ id: req.id, ok: true, data, model: 'proposal' })); fs.renameSync(files.ans + '.tmp', files.ans) } catch (e) { P().complete(res.id, { ok: false, note: 'could not write the answer: ' + e.message }); return false }
    } else {
      const act = BRIEF.active(G.brief, { now: Date.now(), day: f.day })
      if (act) { P().complete(res.id, { ok: false, note: 'a brief is already active' }); return false }
      G.brief = b
    }
    note(`proposal ${res.id} (dawn): ${b.intent} | focus ${b.focus.join(',') || '-'} | hold ${b.holds.map(h => h.step).join(',') || '-'} | free time ${b.freeTime.choice}`)
    P().complete(res.id, { ok: true, note: 'brief delivered' }); X.counters.dawn++
    return true
  }
  function applyReflection(res) {
    const text = [res.proposal.lesson, res.proposal.note].filter(Boolean).join(' | ').slice(0, 400)
    try { fs.appendFileSync(lessonsFile(), `- ${new Date(now()).toISOString().slice(0, 16).replace('T', ' ')} [proposal] ${text}\n`) } catch (e) { P().complete(res.id, { ok: false, note: 'could not write the lesson' }); return false }
    P().complete(res.id, { ok: true, note: 'lesson kept' }); X.counters.reflections++
    return true
  }

  // the wrapper's one entry point, called at the start of every autopilot step. true = it ran an event proposal and the step is spent; anything else = carry on as always.
  X.beforeStep = async () => {
    if (busy || !X.enabled()) return false
    busy = true
    try {
      const t = now()
      if (t - lastCheck >= CHECK_MS) { lastCheck = t; triggers(t) }
      const p = P()
      if (p.peek('event')) {
        const res = p.take('event', { facts: X.facts(), approved: X.approved(), blocked })
        if (res && res.ok) return await applyEvent(res)
      }
      if (p.peek('dawn')) {
        const f = X.facts(), mem = memoryHandle()
        if (!(mem && mem.enabled) && BRIEF.active(G.brief, { now: Date.now(), day: f.day })) p.discard('dawn', 'superseded', 'a brief is already active')
        else { const res = p.take('dawn', { facts: f }); if (res && res.ok) applyDawn(res) }
      }
      if (p.peek('reflection')) { const res = p.take('reflection', { facts: X.facts(), recentLessons: readLessons(20) }); if (res && res.ok) applyReflection(res) }
      return false
    } catch (e) {
      if (S.isAbort(e) || (e && e.name === 'AbortError')) throw e
      X.fault(e); return false
    } finally { busy = false }
  }

  // ---------------------------------------------------------------- wiring
  const inner = G.step
  G.step = async (...args) => {
    let spent = false
    try { spent = await X.beforeStep() } catch (e) { if (S.isAbort(e) || (e && e.name === 'AbortError')) throw e; X.fault(e) }
    if (spent) return
    return inner.apply(G, args)
  }
  const onDeath = () => { deaths++; lastDeathAt = now(); lastDeathDim = dimOf(); pendingDeath = true }
  bot.on('death', onDeath)
  X.dispose = () => { try { bot.removeListener('death', onDeath) } catch { /* gone */ } for (const t of timers) clearInterval(t) }
  X.status = () => ({ enabled: X.enabled(), tripped: X.tripped, faults: X.faults, counters: { ...X.counters, skipped: { ...X.counters.skipped } }, proposals: P() ? P().status() : null })
  const gd = G.dispose
  G.dispose = (...a) => { try { X.dispose() } catch { /* already gone */ } return typeof gd === 'function' ? gd.apply(G, a) : undefined }     // a hot reload (ap.reload) disposes the old G: the listener goes with it
  G.advisor = X
  return X
}
module.exports.JOB_ACTIONS = JOB_ACTIONS
