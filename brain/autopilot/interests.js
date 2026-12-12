// brain/autopilot/interests.js: the bot's own tastes, what it noticed, and the small projects it may choose to do in its free time (issue #457, roadmap #439 R3 Imagination).
// Docs: docs/WHIMSY-INTERESTS.md. Used by brain/autopilot/whimsy.js, which stays the only step that spends the free-time slot.
//
// WHAT IT IS
//   taste          five leanings (heights, water, quiet, roam, tidy) and four habits (how often it wants rest, how long a memory ripens, how far it will go, how readily it says no).
//                  A seed per player (distinct for every player id, fixed for Ozo and Smeo) plus a small amount learned from the bot's OWN visits. Floors and a clamp keep every
//                  leaning alive; nothing outside the bot writes it (see "cannot be optimized away").
//   observations   places the bot noticed with its own eyes (a viewpoint seen on a trip), saved with the day. Never a place seen through a wall, never a place near something private.
//   ideas          a queue of voluntary projects the taste produces from ripe observations. An idea is a PROPOSAL: it can be chosen, declined, snoozed, abandoned or finished,
//                  and the only thing a chosen idea ever lets the bot do is walk there and look (needs: ['visit']). An idea that needs building or taking is stored as a question
//                  (needs-permission) and can never be chosen here; this module has no grant at all.
//   menu / choice  what the slot offers today (an idea, the old vantage/wander/home outings, REST, DECLINE, DROP an idea it chose before), and the bot's pick: a hook for its own
//                  deliberation (G.whimsyChoose), else a deterministic taste-weighted pick. REST and DECLINE are always on the menu.
//
// CANNOT BE OPTIMIZED AWAY (what is enforced here, in data; a person with write access to the code can still change the code)
//   * taste is written only by `reflect` (the bot's own visit) and `setTaste(..., { source: 'self' })`; any other source is refused and counted in rejected.optimizer
//   * a learned shift is clamped to +-LEARN.max around the seed and every leaning has a floor, also on load (a hand-edited or damaged file is repaired, and says so)
//   * no score, brief hold or reviewer finding is an input here; the menu always has rest; caps drop the weakest observation or idea, never the taste
//   * one file per (world, player): the name is a function of both ids, the header repeats them, a file that does not match is set aside (isolation, as in brain/memory/world/store.js)
// Pure apart from its own file: no bot, no world, no clock of its own (time is injected), no randomness (a hash of player, day and option stands in for dice).
'use strict'
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const I = require('../memory/world/ids')
const T = require('../memory/consolidate/text')
const R = require('../memory/world/rules')

const VERSION = 1, KIND = 'whimsy-interests'
const AXES = ['heights', 'water', 'quiet', 'roam', 'tidy']
const TAGS = new Set(['height', 'water', 'wide', 'far', 'quiet', 'tidy'])
const TAG_AXES = { height: ['heights'], water: ['water'], wide: ['heights', 'roam'], far: ['roam'], quiet: ['quiet'], tidy: ['tidy'] }
const CAPS = Object.freeze({ obs: 40, ideas: 24, log: 60, text: 120, openIdeas: 3, perDayObs: 2, menu: 6, maxAgeDays: 45 })
const LEARN = Object.freeze({ step: 0.04, max: 0.2 })
const FLOOR = 0.15
const SNOOZE_DAYS = 3, DECLINES_TO_CLOSE = 2, FAILS_TO_ABANDON = 2
const WORDS = { vantage: 'walk to the highest ground near home, look around, save the spot', wander: 'a short walk somewhere new, close to home', home: 'stay at home and look around', rest: 'rest today: stay put, no plans', decline: 'turn the offers down today: nothing I fancy' }
const NEEDS_OK = new Set(['visit'])                       // the only thing a chosen idea can do

const clamp = (x, a, b) => Math.max(a, Math.min(b, x))
const r2 = (x) => Math.round(x * 100) / 100
const num = (x) => typeof x === 'number' && Number.isFinite(x)
const sha = (s) => crypto.createHash('sha1').update(String(s)).digest()
const hex = (s) => sha(s).toString('hex').slice(0, 10)
const jitter = (key) => sha(key).readUInt16BE(0) / 65535        // 0..1, the same for the same key

// ---------------------------------------------------------------- who the bot is: a seed per player
// Ozo (the hillclimber) leans to high ground; Smeo (the assistant) to water, quiet and tidying. These are seeds, not scripts: lived experience moves them a little (LEARN),
// and anyone else gets a seed derived from the player id, so two players are never the same person.
const KNOWN = {
  ozogo444: { axes: { heights: 0.9, water: 0.4, quiet: 0.35, roam: 0.6, tidy: 0.45 }, temper: { restEvery: 3, ripen: 2, reach: 220, stubborn: 0.35 } },
  smeo444: { axes: { heights: 0.3, water: 0.85, quiet: 0.75, roam: 0.3, tidy: 0.85 }, temper: { restEvery: 2, ripen: 1, reach: 120, stubborn: 0.7 } },
}
function personaFor(player) {
  const p = String(player == null ? '' : player).trim().toLowerCase()
  if (KNOWN[p]) return { source: 'seed', axes: { ...KNOWN[p].axes }, temper: { ...KNOWN[p].temper } }
  const b = sha('persona|' + p)
  const axes = {}; AXES.forEach((a, i) => { axes[a] = r2(0.2 + 0.7 * b[i] / 255) })
  return { source: 'derived', axes, temper: { restEvery: 2 + b[5] % 3, ripen: 1 + b[6] % 3, reach: 100 + (b[7] % 5) * 40, stubborn: r2(0.2 + 0.6 * b[8] / 255) } }
}

const safeRename = (tmp, dst) => { try { fs.renameSync(tmp, dst) } catch (e) { if (!/EPERM|EBUSY|EACCES/.test(String(e.code || e.message))) throw e; fs.writeFileSync(dst, fs.readFileSync(tmp)); fs.unlinkSync(tmp) } }
const fileFor = (dir, worldId, player) => path.join(dir, 'interests', I.safeName(worldId), I.safeName(player) + '.json')
const blank = (world, player, t) => ({
  v: VERSION, kind: KIND, world: { id: world.id }, player, created: t, updated: t,
  taste: { learned: {}, activeStreak: 0, restDay: null, lastDay: null, visits: 0 },
  obs: {}, ideas: {}, log: [],
  rejected: { optimizer: 0, unfair: 0, private: 0, invalid: 0, dayCap: 0, notOffered: 0, needsPermission: 0, repaired: 0, last: null },
})

// ---------------------------------------------------------------- the module
function open({ dir, world, player, now = Date.now, log = () => {}, privateZones = () => [], dimension = null }) {
  if (!dir) throw new Error('interests need a folder')
  if (!world || !I.validId(world.id)) throw new Error('interests need a real world id (never "unknown")')
  if (!I.validId(player)) throw new Error('interests need a real player id')
  const file = fileFor(dir, world.id, player)
  const status = { file, loaded: 'new', readOnly: false, quarantined: null, saveErrors: 0, repaired: 0 }
  let D = null
  const aside = (why) => {
    const dst = `${file}.${why}-${now()}`
    try { fs.renameSync(file, dst); status.quarantined = { why, to: dst } } catch { status.quarantined = { why, to: null } }
    log(`interests file set aside (${why})`)
  }
  let raw = null
  try { raw = fs.readFileSync(file, 'utf8') } catch { /* first run */ }
  if (raw != null) {
    let j = null
    try { j = JSON.parse(raw.replace(/^﻿/, '')) } catch { /* torn */ }
    if (!j || typeof j !== 'object' || j.kind !== KIND) aside('unreadable')
    else if (!j.world || j.world.id !== world.id || j.player !== player) aside('identity-mismatch')
    else if (!Number.isFinite(j.v) || j.v > VERSION) { D = j; status.readOnly = true; status.loaded = 'newer-format' }
    else { D = Object.assign(blank(world, player, now()), j); D.taste = Object.assign(blank(world, player, now()).taste, j.taste || {}); D.rejected = Object.assign(blank(world, player, now()).rejected, j.rejected || {}); status.loaded = 'ok' }
  }
  if (!D) D = blank(world, player, now())

  const seed = personaFor(player)
  const reject = (code, why) => { D.rejected[code] = (D.rejected[code] || 0) + 1; D.rejected.last = { code, why: String(why).slice(0, 100), t: now() }; save(); return { ok: false, code, why } }
  function save() {
    if (status.readOnly) return false
    try {
      D.updated = now()
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = file + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify(D)); safeRename(tmp, file)
      return true
    } catch (e) { status.saveErrors++; log('interests save failed: ' + e.message); return false }
  }

  // repair on load: a hand-edited or damaged file can never zero a leaning, invent a permission or keep a malformed record
  function repair() {
    let fixed = 0
    const L = D.taste.learned && typeof D.taste.learned === 'object' ? D.taste.learned : (fixed++, {})
    for (const a of Object.keys(L)) { if (!AXES.includes(a)) { delete L[a]; fixed++; continue } const v = clamp(num(L[a]) ? L[a] : 0, -LEARN.max, LEARN.max); if (v !== L[a]) fixed++; L[a] = v }
    D.taste.learned = L
    for (const k of ['activeStreak', 'visits']) if (!num(D.taste[k]) || D.taste[k] < 0) { D.taste[k] = 0; fixed++ }
    for (const [id, o] of Object.entries(D.obs || {})) {
      if (!o || o.id !== id || !I.isPos(o.pos) || !num(o.day) || !Array.isArray(o.tags)) { delete D.obs[id]; fixed++; continue }
      o.tags = o.tags.filter(t => TAGS.has(t)); o.score = clamp(num(o.score) ? o.score : 0, 0, 1)
    }
    for (const [id, i] of Object.entries(D.ideas || {})) {
      if (!i || i.id !== id || typeof i.kind !== 'string' || !Array.isArray(i.needs) || !num(i.born)) { delete D.ideas[id]; fixed++; continue }
      const exec = i.needs.length > 0 && i.needs.every(n => NEEDS_OK.has(n))
      if (!exec && i.state === 'chosen') { i.state = 'idea'; fixed++ }            // a file cannot turn a proposal that needs permission into a chosen job
      i.blocked = exec ? null : 'needs-permission'; delete i.grants
    }
    if (!Array.isArray(D.log)) { D.log = []; fixed++ }
    if (fixed) { D.rejected.repaired += fixed; status.repaired = fixed; log(`interests file repaired (${fixed})`) }
    return fixed
  }
  if (status.loaded === 'ok' && repair()) save()

  // ---------------------------------------------------------------- taste
  const floorOf = (a) => Math.max(FLOOR, r2(seed.axes[a] * 0.5))
  const weight = (a) => r2(clamp(seed.axes[a] + (D.taste.learned[a] || 0), floorOf(a), 1))
  const taste = () => ({ axes: Object.fromEntries(AXES.map(a => [a, weight(a)])), temper: { ...seed.temper }, source: seed.source })
  function nudge(a, d) { if (!AXES.includes(a)) return; D.taste.learned[a] = clamp((D.taste.learned[a] || 0) + d, -LEARN.max, LEARN.max) }
  // The only door for writing taste from outside. Anything but the bot's own word is refused, and a self-set shift still stops at the clamp and the floor.
  function setTaste(patch, { source = null } = {}) {
    if (source !== 'self') return reject('optimizer', `taste is not set by "${source}"`)
    for (const [a, v] of Object.entries(patch || {})) if (AXES.includes(a) && num(v)) D.taste.learned[a] = clamp(v - seed.axes[a], -LEARN.max, LEARN.max)
    save(); return { ok: true, taste: taste() }
  }
  const affinity = (tags, score = 0) => {
    const w = taste().axes; let best = 0
    for (const t of tags || []) for (const a of TAG_AXES[t] || []) best = Math.max(best, w[a])
    return r2(clamp(best * 0.85 + clamp(score, 0, 1) * 0.15, 0, 1))
  }

  // ---------------------------------------------------------------- observations: only what the bot saw, away from anything private
  const priv = (pos) => { try { return (privateZones() || []).some(z => I.isPos(z) && Math.hypot(z.x - pos.x, z.z - pos.z) <= (num(z.r) ? z.r : 16)) } catch { return true } }
  function observe({ pos, dim = 'overworld', day, via = 'sight', tags = [], score = 0, rise = 0, away = 0, during = null, note = '' }) {
    if (R.UNFAIR_VIA.test(String(via))) return reject('unfair', `via ${via}`)
    if (!I.isPos(pos) || !num(day)) return reject('invalid', 'observation needs a position and a day')
    if (priv(pos)) return reject('private', 'near a private place: not saved')
    const p = I.flo(pos), d = I.normDim(dim)
    const id = 'ob-' + hex(`${d}|${p.x >> 3}|${Math.floor(p.y / 6)}|${p.z >> 3}`)
    const tg = [...new Set((Array.isArray(tags) ? tags : []).filter(t => TAGS.has(t)))]
    let o = D.obs[id]
    if (o) { o.score = Math.max(o.score, clamp(score, 0, 1)); o.tags = [...new Set([...o.tags, ...tg])]; o.seen = (o.seen || 1) + 1; o.lastSeenDay = day; save(); return { ok: true, id, isNew: false } }
    if (Object.values(D.obs).filter(x => x.day === day).length >= CAPS.perDayObs) return reject('dayCap', 'enough noticed today')
    D.obs[id] = { id, kind: 'viewpoint', pos: p, dim: d, day, lastSeenDay: day, at: now(), tags: tg, score: r2(clamp(score, 0, 1)), rise: Math.round(rise) || 0, away: Math.round(away) || 0, during: during ? String(during).slice(0, 30) : null, note: T.redact(note, CAPS.text), status: 'fresh', recalls: 0, visits: 0, fails: 0, seen: 1, lastRecallDay: null }
    sweep(); save()
    return { ok: true, id, isNew: true }
  }
  const obsList = () => Object.values(D.obs)

  // ---------------------------------------------------------------- ideas: proposals the taste makes from ripe memories
  const ideaId = (kind, ob) => 'id-' + hex(kind + '|' + ob)
  const dayWord = (d) => `day ${d}`
  const executable = (i) => i.needs.length > 0 && i.needs.every(n => NEEDS_OK.has(n))
  function propose({ day }) {
    if (!num(day)) return []
    const t = taste(), made = []
    const open = () => Object.values(D.ideas).filter(i => (i.state === 'idea' || i.state === 'chosen') && !i.blocked).length
    // at most one new revisit idea a day, and only for a memory that has ripened (a viewpoint "recalled days later", not on the way home)
    const ripe = obsList().filter(o => (o.status === 'fresh' || o.status === 'recalled') && day - o.day >= t.temper.ripen && day - o.day <= CAPS.maxAgeDays && !D.ideas[ideaId('revisit', o.id)])
      .map(o => ({ o, a: affinity(o.tags, o.score) })).filter(x => x.a >= 0.4).sort((a, b) => b.a - a.a || a.o.day - b.o.day)
    if (ripe.length && open() < CAPS.openIdeas) {
      const { o, a } = ripe[0], id = ideaId('revisit', o.id)
      D.ideas[id] = { id, kind: 'revisit', obs: o.id, title: `go back to the ${o.tags.includes('water') && !o.tags.includes('height') ? 'water' : 'viewpoint'} I noticed on ${dayWord(o.day)}${o.during ? ' while on a trip' : ''}`, needs: ['visit'], blocked: null, state: 'idea', born: day, aff: a, declines: 0, snoozeUntil: null, history: [{ day, what: 'proposed', why: 'it has stayed with me' }] }
      o.status = 'recalled'; o.recalls++; o.lastRecallDay = day; made.push(D.ideas[id])
    }
    // a tidy bot, after a visit it enjoyed, would like to build something there. That is a QUESTION, not a plan: stored needs-permission, never offered as a choice.
    if (t.axes.tidy >= 0.6) {
      for (const o of obsList().filter(x => x.visits > 0 && !D.ideas[ideaId('lookout', x.id)]).slice(0, 1)) {
        const id = ideaId('lookout', o.id)
        D.ideas[id] = { id, kind: 'lookout', obs: o.id, title: `put a bench or a small shelter at the place I visited on ${dayWord(o.lastVisitDay != null ? o.lastVisitDay : o.day)}`, needs: ['build'], blocked: 'needs-permission', state: 'idea', born: day, aff: affinity(o.tags, o.score), declines: 0, snoozeUntil: null, asked: false, history: [{ day, what: 'proposed', why: 'it would make the place nicer; I need Walter\'s yes first' }] }
        made.push(D.ideas[id])
      }
    }
    if (made.length) { sweep(); save() }
    return made
  }
  // what the bot would like to ask Walter (each question once; no coordinates, nothing private). A driver may relay it; nothing here sends or grants anything.
  function asks() {
    const out = []
    for (const i of Object.values(D.ideas)) if (i.blocked === 'needs-permission' && i.state === 'idea' && !i.asked) { i.asked = true; out.push({ idea: i.id, text: `May I ${i.title}? It needs building, so I will not do it unless you say yes.` }) }
    if (out.length) save()
    return out
  }
  // the one place that answers "may it?". There is no grant to give: an idea only ever allows a visit.
  function may(idea, action) {
    if (action !== 'visit' || !idea || !executable(idea) || idea.blocked) return { ok: false, why: 'needs-permission' }
    const o = D.obs[idea.obs]
    if (!o || !I.isPos(o.pos) || priv(o.pos)) return { ok: false, why: 'private or unknown' }
    if (dimension && I.normDim(dimension()) !== o.dim) return { ok: false, why: 'different dimension' }
    return { ok: true, why: 'ok' }
  }

  // ---------------------------------------------------------------- the slot's menu and the bot's pick
  function menu({ day, briefChoice = null, outings = true } = {}) {
    const t = taste(), options = [], blocked = []
    for (const i of Object.values(D.ideas)) {
      if (!['idea', 'chosen'].includes(i.state)) continue
      const o = D.obs[i.obs]
      if (i.blocked || !executable(i)) { blocked.push({ id: i.id, why: 'needs-permission' }); continue }
      if (!o || o.status === 'faded') { blocked.push({ id: i.id, why: 'memory faded' }); continue }
      const permission = may(i, 'visit')
      if (!permission.ok) { blocked.push({ id: i.id, why: permission.why }); continue }
      if (i.state === 'idea' && num(i.snoozeUntil) && day < i.snoozeUntil) { blocked.push({ id: i.id, why: `put aside until day ${i.snoozeUntil}` }); continue }
      if (o.away > t.temper.reach) { blocked.push({ id: i.id, why: 'too far for me' }); continue }
      options.push({ id: 'idea:' + i.id, kind: 'revisit', label: i.title, obs: o.id, aff: affinity(o.tags, o.score), chosenBefore: i.state === 'chosen' })
      if (i.state === 'chosen') options.push({ id: 'drop:' + i.id, kind: 'abandon', label: `let go of the idea to ${i.title}`, idea: i.id, aff: affinity(o.tags, o.score) })
    }
    if (outings) for (const k of ['vantage', 'wander', 'home']) options.push({ id: k, kind: 'outing', label: WORDS[k], brief: briefChoice === k })
    options.push({ id: 'rest', kind: 'rest', label: WORDS.rest })
    if (options.some(x => x.kind === 'revisit')) options.push({ id: 'decline', kind: 'decline', label: WORDS.decline })
    // the menu is capped, but never by dropping rest or decline
    const keep = options.filter(x => x.kind === 'rest' || x.kind === 'decline')
    const rest = options.filter(x => !(x.kind === 'rest' || x.kind === 'decline')).slice(0, Math.max(0, CAPS.menu - keep.length))
    return { day, options: [...rest, ...keep].map(x => x), blocked }
  }
  function choose(m, { day, health = 20, food = 20 } = {}) {
    const t = taste(), w = t.axes, T0 = t.temper
    const offered = m.options.filter(x => x.kind === 'revisit')
    const bestIdea = offered.reduce((a, x) => Math.max(a, x.aff), 0)
    const tired = clamp(D.taste.activeStreak / T0.restEvery, 0, 1.5)
    const score = (x) => {
      switch (x.kind) {
        case 'revisit': return 0.25 + 0.7 * x.aff + (x.chosenBefore ? 0.1 : 0)
        case 'abandon': return (1 - x.aff) * (0.35 + 0.45 * (1 - T0.stubborn)) + (D.ideas[x.idea] && day - (D.ideas[x.idea].chosenDay != null ? D.ideas[x.idea].chosenDay : day) >= 2 ? 0.1 : 0)
        case 'outing': return 0.2 + 0.6 * (x.id === 'vantage' ? w.heights : x.id === 'wander' ? w.roam : w.quiet) + (x.brief ? 0.15 : 0)
        case 'rest': return 0.12 + 0.55 * tired + 0.25 * ((20 - health) / 20 + (20 - food) / 40) + 0.15 * w.quiet
        case 'decline': return 0.08 + 0.8 * (1 - bestIdea) * T0.stubborn
        default: return 0
      }
    }
    const scored = m.options.map(x => ({ id: x.id, s: r2(score(x) + 0.06 * jitter(`${seed.axes.heights}|${I.safeName(player)}|${day}|${x.id}`)) })).sort((a, b) => b.s - a.s || (a.id < b.id ? -1 : 1))
    const pick = scored[0] ? scored[0].id : 'rest'
    return { pick, scored, why: `my taste (${Object.entries(w).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([k]) => k).join(', ')}) and ${tired >= 1 ? 'a need to rest' : 'how I feel today'}` }
  }
  // Records the bot's decision BEFORE it acts, so a restart in the middle of a walk still knows what it had chosen. Refuses anything the menu did not offer.
  function commit({ pick, why = '', day, menu: m, source = 'self' }) {
    if (!m || !m.options.some(x => x.id === pick)) return reject('notOffered', `"${String(pick).slice(0, 40)}" was not on the menu`)
    const opt = m.options.find(x => x.id === pick)
    const offered = m.options.filter(x => x.kind === 'revisit').map(x => x.id.slice(5))
    if (opt.kind === 'revisit') {
      const i = D.ideas[opt.id.slice(5)]
      if (!i || !may(i, 'visit').ok) return reject('needsPermission', 'that idea cannot be chosen')
      if (i.state !== 'chosen') { i.state = 'chosen'; i.chosenDay = day; i.history.push({ day, what: 'chosen', why: T.redact(why, CAPS.text) }) }
    } else if (opt.kind === 'decline') {
      for (const id of offered) { const i = D.ideas[id]; if (!i || i.state !== 'idea') continue; i.declines++; i.snoozeUntil = day + SNOOZE_DAYS; i.history.push({ day, what: 'declined', why: T.redact(why, CAPS.text) }); if (i.declines >= DECLINES_TO_CLOSE) { i.state = 'declined'; i.history.push({ day, what: 'closed', why: 'declined twice' }) } }
    } else if (opt.kind === 'abandon') {
      const r = abandonIdea(opt.idea, why, { source: 'self', day }); if (!r.ok) return r
    }
    if (opt.kind === 'rest') { D.taste.activeStreak = 0; D.taste.restDay = day } else if (opt.kind !== 'decline') D.taste.activeStreak = (D.taste.activeStreak || 0) + 1
    D.taste.lastDay = day
    D.log.push({ day, at: now(), pick, kind: opt.kind, why: T.redact(why, CAPS.text), offered: m.options.map(x => x.id) }); if (D.log.length > CAPS.log) D.log.splice(0, D.log.length - CAPS.log)
    save(); return { ok: true, kind: opt.kind }
  }
  function abandonIdea(id, why, { source = 'self', day = null } = {}) {
    if (source !== 'self' && source !== 'circumstance') return reject('optimizer', `an idea is not abandoned by "${source}"`)
    const i = D.ideas[id]; if (!i || !['idea', 'chosen'].includes(i.state)) return { ok: false, code: 'no-such-open-idea' }
    i.state = 'abandoned'; i.history.push({ day, what: source === 'self' ? 'abandoned' : 'abandoned (circumstance)', why: T.redact(why, CAPS.text) })
    save(); return { ok: true }
  }

  // ---------------------------------------------------------------- outcomes: what the bot's own visit teaches it
  function visited(obsId, { day, view = null } = {}) {
    const o = D.obs[obsId]; if (!o) return { ok: false, code: 'no-such-observation' }
    o.visits++; o.status = 'visited'; o.lastVisitDay = day
    // it looked again with its own eyes: the view is as good as it was (it liked it), or it is not (it did not)
    const good = view ? view.score >= 0.35 : true
    for (const t of o.tags) for (const a of TAG_AXES[t] || []) nudge(a, good ? LEARN.step : -LEARN.step / 2)
    D.taste.visits++
    for (const i of Object.values(D.ideas)) if (i.obs === obsId && i.kind === 'revisit' && i.state === 'chosen') { i.state = 'done'; i.history.push({ day, what: 'done', why: good ? 'it was as good as I remembered' : 'it was not what I remembered' }) }
    save(); return { ok: true, enjoyed: good }
  }
  function failed(obsId, why, { day = null } = {}) {
    const o = D.obs[obsId]; if (!o) return { ok: false, code: 'no-such-observation' }
    o.fails++
    let abandoned = false
    if (o.fails >= FAILS_TO_ABANDON) for (const i of Object.values(D.ideas)) if (i.obs === obsId && ['idea', 'chosen'].includes(i.state)) { abandonIdea(i.id, 'could not get there: ' + why, { source: 'circumstance', day }); abandoned = true }
    if (o.fails >= FAILS_TO_ABANDON + 1) o.status = 'faded'
    save(); return { ok: true, abandoned }
  }

  // ---------------------------------------------------------------- caps: the weakest memory or idea goes first, never the taste, never a chosen idea's place
  function sweep() {
    const chosen = new Set(Object.values(D.ideas).filter(i => i.state === 'chosen').map(i => i.obs))
    const ids = Object.keys(D.obs)
    if (ids.length > CAPS.obs) {
      const rank = (o) => (chosen.has(o.id) ? 99 : 0) + (o.status === 'faded' ? -2 : 0) + o.visits + o.score
      ids.sort((a, b) => rank(D.obs[a]) - rank(D.obs[b]) || D.obs[a].day - D.obs[b].day)
      for (const id of ids.slice(0, ids.length - CAPS.obs)) delete D.obs[id]
    }
    const iids = Object.keys(D.ideas)
    if (iids.length > CAPS.ideas) {
      const rank = (i) => (['idea', 'chosen'].includes(i.state) ? 10 : 0) + i.born / 1e6
      iids.sort((a, b) => rank(D.ideas[a]) - rank(D.ideas[b]))
      for (const id of iids.slice(0, iids.length - CAPS.ideas)) delete D.ideas[id]
    }
  }

  // a summary with no coordinates, no notes and nothing private: what a dashboard or a brief may be shown
  function digest() {
    const cnt = (st) => Object.values(D.ideas).filter(i => i.state === st).length
    const last = D.log[D.log.length - 1]
    return {
      world: world.id, player, taste: taste().axes, temper: taste().temper,
      observations: { total: obsList().length, fresh: obsList().filter(o => o.status === 'fresh').length, recalled: obsList().filter(o => o.status === 'recalled').length, visited: obsList().filter(o => o.status === 'visited').length },
      ideas: { open: cnt('idea') - Object.values(D.ideas).filter(i => i.state === 'idea' && i.blocked).length, chosen: cnt('chosen'), done: cnt('done'), declined: cnt('declined'), abandoned: cnt('abandoned'), needsPermission: Object.values(D.ideas).filter(i => i.state === 'idea' && i.blocked).length },
      activeStreak: D.taste.activeStreak, lastPick: last ? { day: last.day, kind: last.kind } : null,
      rejected: { ...D.rejected }, loaded: status.loaded, readOnly: status.readOnly, repaired: status.repaired,
    }
  }

  return { file, data: D, status, save, taste, setTaste, affinity, observe, observations: obsList, propose, asks, may, menu, choose, commit, abandon: abandonIdea, visited, failed, digest, identity: { world: world.id, player }, seed }
}

module.exports = { open, personaFor, fileFor, AXES, TAGS, CAPS, LEARN, FLOOR, KIND, VERSION, WORDS }
