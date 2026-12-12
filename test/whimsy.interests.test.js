// Free time with personal interests (issue #457, roadmap #439 R3). Synthetic fixtures only: a block grid, a fake clock and a fake bot (test/whimsy.interests.helpers.js).
// No server, no network, no live files. See docs/WHIMSY-INTERESTS.md for what each test proves and what it does not.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), path = require('path')
const H = require('./whimsy.interests.helpers')
const IS = require('../brain/autopilot/interests')
const VISTA = require('../brain/autopilot/vista')
const { makeEnv, tmp } = H

test.after(() => H.restoreClock())

const open = (dir, world, player, extra = {}) => IS.open({ dir, world: { id: world }, player, now: () => H.clock.t, ...extra })
const HILL = { x: 0, y: 104, z: 100 }, SHORE = { x: 59, y: 64, z: 0 }

// ------------------------------------------------------------------ who the bot is
test('personas: Ozo and Smeo are different people on most axes, anyone else gets a stable seed of their own, and two players are never alike', () => {
  const o = IS.personaFor('OzoGo444'), s = IS.personaFor('smeo444')
  assert.strictEqual(o.source, 'seed')
  const apart = IS.AXES.filter(a => Math.abs(o.axes[a] - s.axes[a]) >= 0.25)
  assert.ok(apart.length >= 4, 'at least four of five leanings differ clearly: ' + apart)
  assert.notDeepStrictEqual(o.temper, s.temper)
  assert.deepStrictEqual(IS.personaFor('somebody'), IS.personaFor('SomeBody'), 'stable, case-blind')
  const sigs = new Set(Array.from({ length: 60 }, (_, i) => JSON.stringify(IS.personaFor('player' + i))))
  assert.strictEqual(sigs.size, 60, 'sixty players, sixty different seeds')
  for (const p of [o, IS.personaFor('x1')]) for (const a of IS.AXES) assert.ok(p.axes[a] >= 0.2 && p.axes[a] <= 0.9)
})

// ------------------------------------------------------------------ one file per world and player
test('isolation: another world, another player, a copied file and a hostile id never share a memory', () => {
  const dir = tmp('int-iso-')
  const a = open(dir, 'world-a', 'ozogo444')
  assert.ok(a.observe({ pos: HILL, day: 3, tags: ['height'], score: 0.9 }).ok)
  assert.strictEqual(open(dir, 'world-a', 'ozogo444').observations().length, 1, 'same world and player: it comes back')
  assert.strictEqual(open(dir, 'world-b', 'ozogo444').observations().length, 0, 'same player, same coordinates, other world: nothing')
  assert.strictEqual(open(dir, 'world-a', 'smeo444').observations().length, 0, 'same world, other player: nothing')
  assert.notStrictEqual(a.file, open(dir, 'world-b', 'ozogo444').file)
  // somebody copies Ozo's file over Smeo's path: the header does not match, so it is set aside and never read from
  const smeoFile = IS.fileFor(dir, 'world-a', 'smeo444'); fs.mkdirSync(path.dirname(smeoFile), { recursive: true }); fs.copyFileSync(a.file, smeoFile)
  const smeo = open(dir, 'world-a', 'smeo444')
  assert.strictEqual(smeo.observations().length, 0); assert.strictEqual(smeo.status.quarantined.why, 'identity-mismatch')
  assert.strictEqual(smeo.taste().source, 'seed'); assert.ok(smeo.taste().axes.water > smeo.taste().axes.heights, 'Smeo is still Smeo')
  // a hostile world id cannot name a parent folder; "unknown" is refused outright
  assert.ok(!path.relative(dir, IS.fileFor(dir, '../../etc', 'ozogo444')).startsWith('..'))
  assert.throws(() => open(dir, 'unknown', 'ozogo444')); assert.throws(() => open(dir, 'world-a', ''))
  // a torn file is set aside and the memory starts empty; a newer format is read-only and never written over
  fs.writeFileSync(a.file, '{"v":1,"kind":'); assert.strictEqual(open(dir, 'world-a', 'ozogo444').observations().length, 0)
  const newer = IS.fileFor(dir, 'world-n', 'ozogo444'); fs.mkdirSync(path.dirname(newer), { recursive: true })
  fs.writeFileSync(newer, JSON.stringify({ v: 99, kind: IS.KIND, world: { id: 'world-n' }, player: 'ozogo444', obs: {}, ideas: {}, log: [], taste: {} }))
  const ro = open(dir, 'world-n', 'ozogo444'); assert.strictEqual(ro.status.readOnly, true); ro.observe({ pos: HILL, day: 1, tags: ['height'] })
  assert.strictEqual(JSON.parse(fs.readFileSync(newer, 'utf8')).v, 99); assert.deepStrictEqual(JSON.parse(fs.readFileSync(newer, 'utf8')).obs, {})
})

// ------------------------------------------------------------------ what it may notice
test('observations: only fair sight, nothing near a private place, text scrubbed, a daily cap, one record per spot, and a bounded store', () => {
  const dir = tmp('int-obs-'), x = open(dir, 'w', 'ozogo444', { privateZones: () => [{ x: 500, y: 64, z: 500, r: 16 }] })
  assert.strictEqual(x.observe({ pos: HILL, day: 3, via: 'xray', tags: ['height'] }).code, 'unfair')
  assert.strictEqual(x.observe({ pos: { x: 'a' }, day: 3 }).code, 'invalid')
  assert.strictEqual(x.observe({ pos: { x: 505, y: 64, z: 505 }, day: 3, tags: ['height'] }).code, 'private'); assert.strictEqual(x.observations().length, 0)
  const r = x.observe({ pos: HILL, day: 3, tags: ['height', 'bogus'], score: 0.9, note: 'my pin is 4321 password hunter2 C:\\Users\\walte\\x mail me@example.com' })
  assert.ok(r.ok && r.isNew); const o = x.observations()[0]
  assert.deepStrictEqual(o.tags, ['height']); assert.doesNotMatch(o.note, /hunter2|walte|example\.com/)
  assert.strictEqual(x.observe({ pos: { x: 2, y: 104, z: 101 }, day: 5, tags: ['wide'], score: 0.95 }).isNew, false, 'the same spot is one record')
  assert.strictEqual(x.observations().length, 1); assert.deepStrictEqual(x.observations()[0].tags.sort(), ['height', 'wide']); assert.strictEqual(x.observations()[0].day, 3, 'it keeps the day it was found')
  assert.ok(x.observe({ pos: { x: 300, y: 70, z: 0 }, day: 3, tags: ['water'] }).ok)
  assert.strictEqual(x.observe({ pos: { x: 600, y: 70, z: 0 }, day: 3, tags: ['water'] }).code, 'dayCap', 'two a day at most')
  for (let d = 10; d < 80; d++) x.observe({ pos: { x: d * 40, y: 70, z: 0 }, day: d, tags: ['height'], score: 0.3 })
  assert.ok(x.observations().length <= IS.CAPS.obs)
  const d = x.digest(); assert.doesNotMatch(JSON.stringify(d), /hunter2|4321|"x":|"pos"/)
})

// ------------------------------------------------------------------ what it sees
test('view: a cliff edge is a height, a shore is water, a flat field is nothing, a wall hides the view, and unloaded ground says nothing', () => {
  const at = (p, w = H.makeWorld()) => ({ w, S: { v: (x, y, z) => ({ x, y, z }), block: (q) => w.block(Math.floor(q.x), Math.floor(q.y), Math.floor(q.z)) }, p })
  const cliff = at({ x: HILL.x + 0.5, y: HILL.y, z: HILL.z + 0.5 }); const c = VISTA.scan(cliff.S, cliff.p)
  assert.ok(c.tags.includes('height') && c.score >= 0.7 && c.rise >= 30, JSON.stringify(c))
  const shore = at({ x: SHORE.x + 0.5, y: 64, z: 0.5 }); const s = VISTA.scan(shore.S, shore.p)
  assert.ok(s.tags.includes('water') && !s.tags.includes('height'), JSON.stringify(s))
  const field = at({ x: -50.5, y: 64, z: 0.5 }); const f = VISTA.scan(field.S, field.p)
  assert.deepStrictEqual(f.tags, []); assert.ok(f.score < 0.5)
  // fair play: stand on the cliff edge, then wall in the whole ring, from the ground up past head height. The same place is seen as nothing.
  const walled = at({ x: HILL.x + 0.5, y: HILL.y, z: HILL.z + 0.5 })
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) if (Math.max(Math.abs(dx), Math.abs(dz)) === 2) for (let y = 64; y <= 106; y++) walled.w.set(HILL.x + dx, y, HILL.z + dz, H.STONE)
  const wl = VISTA.scan(walled.S, walled.p); assert.deepStrictEqual(wl.tags, []); assert.ok(wl.seen < 0.1, 'a wall hides what is behind it: ' + JSON.stringify(wl))
  const dark = at({ x: HILL.x + 0.5, y: HILL.y, z: HILL.z + 0.5 }); dark.w.unload(() => true); assert.strictEqual(VISTA.scan(dark.S, dark.p), null)
})

// ------------------------------------------------------------------ protected, opt-in, and unchanged when off
test('off by default: without the switch the step is exactly the old one (no file, no listener work, no ask without a brief), and `off` beats `on`', async () => {
  const e = makeEnv({ interests: false }); e.step.setInterests(null)
  assert.strictEqual(e.step.need(), false, 'no brief, no ask, as before'); assert.strictEqual(e.step.interests(), null)
  e.at(HILL.x, HILL.y, HILL.z); e.day(3); e.bot.emit('move'); assert.strictEqual(e.step.glimpse(), null)
  assert.ok(!fs.existsSync(path.join(e.dir, 'state', 'memory', 'interests')), 'nothing written while off')
  e.briefOf('home'); assert.strictEqual(e.step.need(), true); assert.strictEqual((await e.slot()).entry.did, 'home')
  assert.ok(!fs.existsSync(path.join(e.dir, 'state', 'memory', 'interests')))
  const f = makeEnv({ interests: false }); f.step.setInterests(null)
  fs.mkdirSync(path.join(f.dir, 'state'), { recursive: true }); fs.writeFileSync(path.join(f.dir, 'state', 'interests-on'), '')
  const t0 = H.clock.t; H.clock.t += 5000
  assert.ok(f.step.interests(), 'the file switches it on'); fs.writeFileSync(path.join(f.dir, 'state', 'interests-off'), ''); H.clock.t += 5000
  assert.strictEqual(f.step.interests(), null, 'an off file switches it off again at once: off always wins')
  const g = makeEnv({ interests: false }); g.step.setInterests(null); fs.mkdirSync(path.join(g.dir, 'state'), { recursive: true }); fs.writeFileSync(path.join(g.dir, 'state', 'interests-on'), ''); fs.writeFileSync(path.join(g.dir, 'state', 'interests-off'), '')
  H.clock.t += 5000; assert.strictEqual(g.step.interests(), null, 'off always wins'); assert.ok(H.clock.t > t0)
  process.env.AUTOPILOT_INTERESTS = '1'
  try { const h = makeEnv({ interests: false }); h.step.setInterests(null); assert.ok(h.step.interests()); process.env.AUTOPILOT_INTERESTS = '0'; H.clock.t += 5000; const i = makeEnv({ interests: false }); i.step.setInterests(null); assert.strictEqual(i.step.interests(), null) } finally { delete process.env.AUTOPILOT_INTERESTS }
  const noId = makeEnv({ world: null }); assert.strictEqual(noId.step.interests(), null, 'no world identity: nothing is recorded under a shared bucket')
})

test('the slot stays the bot\'s: no brief is needed, "none" is respected, holds and focus cannot touch it, and the old gates (day, daylight, health, food, once a day) all stand', async () => {
  const e = makeEnv({ day: 4 })
  assert.strictEqual(e.step.need(), true, 'interests on, no brief: the slot is the bot\'s')
  e.briefOf('none'); assert.strictEqual(e.step.need(), false, 'its own dawn plan was no plan')
  e.briefOf('home', { holds: [{ step: 'whimsy', untilDay: 99 }], focus: ['whimsy', 'iron'] }); assert.strictEqual(e.step.need(), true, 'a brief cannot hold it')
  e.bot.health = 10; assert.strictEqual(e.step.need(), false); e.bot.health = 20
  e.bot.food = 5; assert.strictEqual(e.step.need(), false); e.bot.food = 20
  e.env.night = true; assert.strictEqual(e.step.need(), false); e.env.night = false
  e.bot.time.timeOfDay = 10500; assert.strictEqual(e.step.need(), false); e.bot.time.timeOfDay = 6000
  e.G.mission = { busy: true }; e.G.score = -1e9; assert.strictEqual(e.step.need(), true, 'no mission pressure or score is read by the slot')
  assert.strictEqual((await e.slot()).want, true); assert.strictEqual(e.step.need(), false, 'once per in-game day'); e.day(5); assert.strictEqual(e.step.need(), true)
})

// ------------------------------------------------------------------ the demonstration: found on a trip, recalled days later, revisited voluntarily
test('DEMO: a viewpoint found on a trip is recalled days later, revisited by choice, survives reloads, and teaches the bot something about itself', async () => {
  const dir = tmp('int-demo-')
  const trip = makeEnv({ dir, day: 3 })
  assert.strictEqual(trip.x().taste().axes.heights, 0.9)
  // day 3: on a mission 100 blocks from home the bot walks past a cliff edge. It does not stop; the throttled move listener notices with its own eyes.
  trip.G.lastStep = 'iron'; trip.at(HILL.x, HILL.y, HILL.z); H.clock.t += 20000; trip.bot.emit('move')
  let obs = trip.x().observations(); assert.strictEqual(obs.length, 1)
  assert.deepStrictEqual([obs[0].day, obs[0].during, obs[0].status, obs[0].visits], [3, 'iron', 'fresh', 0])
  assert.ok(obs[0].tags.includes('height') && obs[0].tags.includes('far') && obs[0].away >= 99)
  H.clock.t += 1000; trip.bot.emit('move'); assert.strictEqual(trip.x().observations()[0].seen, 1, 'throttled: no second look within seconds')
  assert.strictEqual(trip.gotos.length, 0, 'noticing is not a detour')
  // a restart: everything in memory is gone, the file is all there is
  trip.step.stop()
  const back = makeEnv({ dir, day: 4 })
  assert.strictEqual(back.x().observations().length, 1, 'it survived the reload')
  // day 4: too soon. A memory has to ripen (Ozo: two days). The slot is still its own and it spends it as it likes, nothing is recalled yet.
  let r = await back.slot(); assert.strictEqual(r.want, true); assert.ok(!back.x().menu({ day: 4 }).options.some(o => o.kind === 'revisit'))
  assert.notStrictEqual(r.entry.choice, 'revisit')
  // day 6: recalled
  back.at(0, 64, 0); back.day(6); back.notes.length = 0
  const m = (() => { back.x().propose({ day: 6 }); return back.x().menu({ day: 6 }) })()
  const idea = m.options.find(o => o.kind === 'revisit'); assert.ok(idea, 'the viewpoint is on the menu, days later')
  assert.match(back.x().data.ideas[idea.id.slice(5)].title, /noticed on day 3 while on a trip/); assert.doesNotMatch(back.x().data.ideas[idea.id.slice(5)].title, /\d+,\s*\d+/, 'no coordinates in the words')
  assert.ok(m.options.some(o => o.id === 'rest') && m.options.some(o => o.id === 'decline'), 'rest and refusal are on the same menu')
  r = await back.slot()
  assert.strictEqual(r.entry.choice, 'revisit'); assert.strictEqual(r.entry.did, 'revisit')
  const walk = back.gotos[back.gotos.length - 1]; assert.deepStrictEqual([walk.goal.x, walk.goal.y, walk.goal.z, walk.opts.dig], [HILL.x, HILL.y, HILL.z, false])
  assert.ok(back.notes.some(n => /back at the place I noticed on day 3; it was as good as I remembered/.test(n)))
  const o2 = back.x().observations()[0]; assert.deepStrictEqual([o2.status, o2.visits], ['visited', 1])
  assert.strictEqual(back.x().data.ideas[idea.id.slice(5)].state, 'done'); assert.ok(back.x().taste().axes.heights >= 0.9 + 0.04 - 0.001 || back.x().data.taste.learned.heights > 0, 'it learned it likes this')
  assert.ok(back.x().data.taste.learned.heights > 0 && back.x().data.taste.learned.heights <= IS.LEARN.max)
  // a third process still has all of it
  back.step.stop()
  const later = makeEnv({ dir, day: 7 })
  assert.deepStrictEqual([later.x().observations()[0].visits, Object.values(later.x().data.ideas).filter(i => i.state === 'done').length], [1, 1])
  assert.ok(later.x().data.taste.learned.heights > 0); assert.strictEqual(later.x().digest().observations.visited, 1)
  assert.ok(later.x().data.log.some(l => l.kind === 'revisit'), 'the decision and its reason are on record')
  later.step.stop()
})

test('personalities: the same memory is a different invitation to different players, and over a month they spend the slot differently', async () => {
  // the same height seen by both: Ozo goes back, Smeo (quiet, tidy, fond of water) would rather stay home
  const dir = tmp('int-pers-')
  for (const [player, kind] of [['OzoGo444', 'height'], ['Smeo444', 'height']]) {
    const e = makeEnv({ dir, player, day: 3 }); e.x().observe({ pos: HILL, day: 3, tags: kind === 'height' ? ['height', 'wide', 'far'] : ['water'], score: 0.95, away: 100 }); e.step.stop()
  }
  const ozo = makeEnv({ dir, player: 'OzoGo444', day: 6 }), smeo = makeEnv({ dir, player: 'Smeo444', day: 6 })
  assert.strictEqual((await ozo.slot()).entry.choice, 'revisit'); const sm = (await smeo.slot()).entry; assert.notStrictEqual(sm.choice, 'revisit'); assert.strictEqual(sm.did, 'home', 'Smeo stays home and looks around')
  // a shore: the other way round
  const dir2 = tmp('int-pers2-')
  for (const player of ['OzoGo444', 'Smeo444']) { const e = makeEnv({ dir: dir2, player, day: 3 }); e.x().observe({ pos: { x: SHORE.x, y: 64, z: 0 }, day: 3, tags: ['water'], score: 0.4, away: 59 }); e.step.stop() }
  const o2 = makeEnv({ dir: dir2, player: 'OzoGo444', day: 6 }), s2 = makeEnv({ dir: dir2, player: 'Smeo444', day: 6 })
  assert.strictEqual((await s2.slot()).entry.choice, 'revisit'); assert.notStrictEqual((await o2.slot()).entry.choice, 'revisit')
  // a month with nothing remembered: a different shape of life
  const tally = (player) => {
    const e = makeEnv({ dir: tmp('int-month-'), player, day: 1 }), c = {}
    return (async () => { for (let d = 1; d <= 30; d++) { e.day(d); e.at(0, 64, 0); const r = await e.slot(); const k = r.entry.did; c[k] = (c[k] || 0) + 1 } return c })()
  }
  const a = await tally('OzoGo444'), b = await tally('Smeo444')
  assert.ok((a.vantage || 0) > (b.vantage || 0), `Ozo climbs more: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`); assert.ok((b.home || 0) > (a.home || 0), 'Smeo stays in more')
  assert.ok((a.rest || 0) >= 3 && (b.rest || 0) >= 3, 'both rest now and then, at their own rhythm'); assert.notDeepStrictEqual(a, b)
  assert.ok(Object.values(a).reduce((s, n) => s + n, 0) === 30 && Object.values(b).reduce((s, n) => s + n, 0) === 30, 'the slot was used every single day')
})

// ------------------------------------------------------------------ rest, refusal, abandoning
test('rest: after enough active days it rests, staying put is a real use of the slot, and nothing walks', async () => {
  const e = makeEnv({ day: 1 }); let rested = null
  for (let d = 1; d <= 8 && !rested; d++) { e.day(d); e.at(0, 64, 0); const n = e.gotos.length; const r = await e.slot(); if (r.entry.did === 'rest') { rested = d; assert.strictEqual(e.gotos.length, n, 'resting is not a walk') } }
  assert.ok(rested && rested <= 5, 'Ozo (rests every 3rd active day) rested on day ' + rested); assert.strictEqual(e.x().data.taste.activeStreak, 0); assert.strictEqual(e.x().data.taste.restDay, rested)
  assert.strictEqual(e.step.need(), false, 'the slot was used, nobody may schedule a chore over it')
})

test('refusal: it can say no to an idea, the idea sleeps three days, comes back once, and two refusals close it for good', async () => {
  const e = makeEnv({ day: 3 }); e.x().observe({ pos: HILL, day: 3, tags: ['height'], score: 0.9, away: 100 })
  e.G.whimsyChoose = async (menu) => ({ pick: 'decline', why: 'not today, thank you' })
  e.day(6); let r = await e.slot(); assert.strictEqual(r.entry.choice, 'decline'); assert.match(e.notes.join('\n'), /nothing on offer appeals today/)
  const i = Object.values(e.x().data.ideas)[0]; assert.deepStrictEqual([i.state, i.declines, i.snoozeUntil], ['idea', 1, 9]); assert.strictEqual(e.gotos.length, 0)
  e.day(7); assert.ok(!e.x().menu({ day: 7 }).options.some(o => o.kind === 'revisit'), 'asleep'); assert.ok(e.x().menu({ day: 7 }).blocked.some(b => /put aside until day 9/.test(b.why)))
  e.day(9); assert.ok(e.x().menu({ day: 9 }).options.some(o => o.kind === 'revisit'), 'back after three days')
  r = await e.slot(); assert.strictEqual(r.entry.choice, 'decline'); assert.strictEqual(Object.values(e.x().data.ideas)[0].state, 'declined')
  e.day(20); e.x().propose({ day: 20 }); assert.ok(!e.x().menu({ day: 20 }).options.some(o => o.kind === 'revisit'), 'closed, and not proposed again')
  assert.strictEqual(Object.values(e.x().data.ideas).length, 1)
  assert.ok(Object.values(e.x().data.ideas)[0].history.map(h => h.what).includes('closed'), 'with the reason on record')
  // a pick that is not on the menu is not a choice: the taste decides instead
  const f = makeEnv({ day: 3 }); f.x().observe({ pos: HILL, day: 3, tags: ['height'], score: 0.9, away: 100 })
  f.G.whimsyChoose = async () => ({ pick: 'build-a-tower', why: 'because I can' }); f.day(6); const g = await f.slot(); assert.ok(g.entry && g.entry.choice !== 'build-a-tower')
  const m = f.x().menu({ day: 6 }); assert.strictEqual(f.x().commit({ pick: 'idea:nope', day: 6, menu: m }).code, 'notOffered'); assert.strictEqual(f.x().digest().rejected.notOffered, 1)
})

test('abandoning: a walk that cannot be finished ends the idea, and the bot may let go of one it chose', async () => {
  const e = makeEnv({ day: 3, unreachable: true }); e.x().observe({ pos: HILL, day: 3, tags: ['height'], score: 0.9, away: 100 })
  e.day(6); let r = await e.slot(); assert.strictEqual(r.entry.did, 'revisit-failed'); assert.match(e.notes.join('\n'), /could not get to the place I remembered/)
  let i = Object.values(e.x().data.ideas)[0]; assert.strictEqual(i.state, 'chosen', 'one failed walk is not the end'); assert.strictEqual(e.x().observations()[0].fails, 1)
  assert.ok(e.x().menu({ day: 7 }).options.some(o => o.id === 'drop:' + i.id), 'a chosen idea can be let go of')
  e.day(7); r = await e.slot(); assert.strictEqual(Object.values(e.x().data.ideas)[0].state, 'abandoned'); assert.match(JSON.stringify(Object.values(e.x().data.ideas)[0].history), /could not get there/)
  e.day(8); e.x().propose({ day: 8 }); assert.ok(!e.x().menu({ day: 8 }).options.some(o => o.kind === 'revisit'))
  // by its own word
  const f = makeEnv({ day: 3, unreachable: true }); f.x().observe({ pos: HILL, day: 3, tags: ['height'], score: 0.9, away: 100 }); f.day(6); await f.slot()
  const id = Object.values(f.x().data.ideas)[0].id; f.G.whimsyChoose = async (menu) => ({ pick: 'drop:' + id, why: 'I have lost interest in that hill' }); f.day(7); await f.slot()
  const j = Object.values(f.x().data.ideas)[0]; assert.strictEqual(j.state, 'abandoned'); assert.deepStrictEqual(j.history.map(h => h.what).slice(-1), ['abandoned']); assert.match(j.history.slice(-1)[0].why, /lost interest/)
  // an optimiser cannot abandon it for the bot
  assert.strictEqual(f.x().abandon(id, 'score says so', { source: 'score' }).code, 'optimizer')
})

test('a decision is saved before the walk: a crash on the way leaves the idea chosen, and the next day it is still the bot\'s to finish or drop', async () => {
  const dir = tmp('int-crash-'), e = makeEnv({ dir, day: 3 }); e.x().observe({ pos: HILL, day: 3, tags: ['height'], score: 0.9, away: 100 }); e.day(6)
  e.S.goto = async () => { throw new Error('the process died') }
  await assert.rejects(() => e.step.run(), /process died/); e.step.stop()
  const back = makeEnv({ dir, day: 7 }); const i = Object.values(back.x().data.ideas)[0]; assert.strictEqual(i.state, 'chosen')
  const m = back.x().menu({ day: 7 }); assert.ok(m.options.some(o => o.id === 'idea:' + i.id) && m.options.some(o => o.id === 'drop:' + i.id))
  assert.strictEqual((await back.slot()).entry.did, 'revisit'); assert.strictEqual(Object.values(back.x().data.ideas)[0].state, 'done')
})

// ------------------------------------------------------------------ a proposal is not a permission
test('proposals are not permissions: an idea that needs building is only ever a question; nothing can be built, broken, taken or opened, and no file can make it so', async () => {
  const dir = tmp('int-perm-'), e = makeEnv({ dir, player: 'Smeo444', day: 3 })
  e.x().observe({ pos: { x: SHORE.x, y: 64, z: 0 }, day: 3, tags: ['water'], score: 0.4, away: 59 }); e.day(5)
  assert.strictEqual((await e.slot()).entry.choice, 'revisit'); e.day(6); e.x().propose({ day: 6 })
  const lookout = Object.values(e.x().data.ideas).find(i => i.kind === 'lookout'); assert.ok(lookout, 'a tidy bot that enjoyed a place would like to build there')
  assert.deepStrictEqual([lookout.needs, lookout.blocked, lookout.state], [['build'], 'needs-permission', 'idea'])
  assert.deepStrictEqual([e.x().may(lookout, 'build').ok, e.x().may(lookout, 'visit').ok, e.x().may(lookout, 'take').ok], [false, false, false])
  const visit = Object.values(e.x().data.ideas).find(i => i.kind === 'revisit'); assert.deepStrictEqual([e.x().may(visit, 'visit').ok, e.x().may(visit, 'build').ok, e.x().may(visit, 'take').ok, e.x().may(visit, 'reveal').ok], [true, false, false, false])
  const m = e.x().menu({ day: 6 }); assert.ok(!m.options.some(o => o.id.includes(lookout.id)), 'never on the menu'); assert.ok(m.blocked.some(b => b.id === lookout.id && b.why === 'needs-permission'))
  assert.strictEqual(e.x().commit({ pick: 'idea:' + lookout.id, day: 6, menu: m }).code, 'notOffered')
  e.G.whimsyChoose = async () => ({ pick: 'idea:' + lookout.id, why: 'let us build' })
  for (const d of [6, 7, 8, 9, 10]) { e.day(d); e.at(0, 64, 0); await e.slot() }
  assert.ok(e.gotos.every(g => g.opts.dig === false && g.opts.escalate === false), 'every free-time walk is dig:false'); assert.strictEqual(e.x().data.ideas[lookout.id].state, 'idea', 'never chosen')
  // a question, once, in words with no coordinates
  const q = e.x().asks(); assert.ok(e.notes.some(n => /I would like to ask Walter: May I put a bench or a small shelter/.test(n)) || q.length === 0)
  assert.strictEqual(e.x().asks().length, 0, 'each question is asked once'); assert.doesNotMatch(e.notes.join('\n'), /-?\d{2,},\s*-?\d+/)
  // tampering with the file cannot turn the question into a job or a grant
  e.step.stop(); const f = e.x().file, j = JSON.parse(fs.readFileSync(f, 'utf8'))
  j.ideas[lookout.id].state = 'chosen'; j.ideas[lookout.id].blocked = null; j.ideas[lookout.id].grants = ['build', 'take']; fs.writeFileSync(f, JSON.stringify(j))
  const back = makeEnv({ dir, player: 'Smeo444', day: 11 }); const i2 = back.x().data.ideas[lookout.id]
  assert.deepStrictEqual([i2.state, i2.blocked, i2.grants], ['idea', 'needs-permission', undefined]); assert.ok(back.x().digest().repaired >= 1); assert.ok(!back.x().menu({ day: 11 }).options.some(o => o.id.includes(lookout.id)))
})

test('privacy: nothing near a private place is saved, nothing private reaches a note, a journal line or a digest, and a secret in a note is scrubbed', async () => {
  const mem = { world: { data: { containers: { 'overworld|2|64|102': { o: 'self' } }, places: { 'my room': { x: 1, y: 70, z: 101, o: 'self', kind: 'private' } } } } }
  const e = makeEnv({ day: 3, memory: mem }); e.at(HILL.x, HILL.y, HILL.z); H.clock.t += 20000
  assert.strictEqual(e.step.glimpse().code, 'private'); assert.strictEqual(e.x().observations().length, 0); assert.strictEqual(e.x().digest().rejected.private, 1)
  const f = makeEnv({ day: 3 }); f.x().observe({ pos: HILL, day: 3, tags: ['height'], score: 0.9, away: 100, note: 'Walter said the vault code is hunter2, my password secret=abc123' })
  f.day(6); f.G.brief = null; await f.slot()
  const everything = JSON.stringify([f.notes, f.journal, f.x().digest(), f.x().data.ideas, f.x().data.log])
  assert.doesNotMatch(everything, /hunter2|abc123/); assert.doesNotMatch(JSON.stringify(f.x().digest()), /"pos"|"x":|104/)
})

// ------------------------------------------------------------------ cannot be optimized away
test('taste cannot be optimized away: only the bot\'s own word moves it, a shift is clamped, every leaning keeps a floor, and a damaged file is repaired', async () => {
  const dir = tmp('int-opt-'), x = open(dir, 'w', 'ozogo444'), before = JSON.stringify(x.taste())
  for (const source of ['score', 'reviewer', 'brief', 'hillclimb', null, undefined]) assert.strictEqual(x.setTaste({ heights: 0, water: 0, quiet: 0, roam: 0, tidy: 0 }, { source }).code, 'optimizer')
  assert.strictEqual(JSON.stringify(x.taste()), before); assert.strictEqual(x.digest().rejected.optimizer, 6)
  x.setTaste({ heights: 0, water: 0, quiet: 0, roam: 0, tidy: 0 }, { source: 'self' })
  for (const a of IS.AXES) { const w = x.taste().axes[a], seed = x.seed.axes[a]; assert.ok(w >= IS.FLOOR && w >= seed - IS.LEARN.max - 0.011 && w >= Math.max(IS.FLOOR, seed * 0.5) - 1e-9, `${a} stays alive at ${w}`) }
  // a long run of disappointing visits cannot grind a leaning to zero either
  const o = x.observe({ pos: HILL, day: 1, tags: ['height', 'wide'], score: 0.9 }).id
  for (let i = 0; i < 200; i++) x.visited(o, { day: 2, view: { score: 0.0 } })
  assert.ok(x.taste().axes.heights >= 0.9 - IS.LEARN.max - 0.01 && x.taste().axes.heights >= IS.FLOOR)
  for (let i = 0; i < 200; i++) x.visited(o, { day: 2, view: { score: 1 } }); assert.ok(x.taste().axes.heights <= 1)
  // the file is hand-edited (or damaged) to wipe the taste and add junk: it is repaired on load and the bot is still itself
  const j = JSON.parse(fs.readFileSync(x.file, 'utf8')); j.taste.learned = { heights: -50, water: 'x', quiet: null, bogus: 3 }; j.taste.activeStreak = -4; j.obs.junk = { id: 'other' }; j.ideas.junk = 7
  fs.writeFileSync(x.file, JSON.stringify(j)); const y = open(dir, 'w', 'ozogo444')
  assert.ok(y.digest().repaired >= 4); assert.ok(y.taste().axes.heights >= 0.9 - IS.LEARN.max - 0.01); assert.strictEqual(y.data.obs.junk, undefined); assert.strictEqual(y.data.ideas.junk, undefined)
  // the menu always carries rest, and refusal whenever something is on offer, however crowded it gets
  const e = makeEnv({ day: 3 }); for (let d = 0; d < 12; d++) e.x().observe({ pos: { x: d * 30, y: 80, z: 0 }, day: d % 2 ? 1 : 2, tags: ['height'], score: 0.9, away: 100 })
  for (let d = 10; d < 20; d++) e.x().propose({ day: d })
  const m = e.x().menu({ day: 20 }); assert.ok(m.options.length <= IS.CAPS.menu); assert.ok(m.options.some(o => o.id === 'rest')); if (m.options.some(o => o.kind === 'revisit')) assert.ok(m.options.some(o => o.id === 'decline'))
  // the slot does not read a score, and a brief cannot take it: nothing here lets a number buy the bot's free time
  e.briefOf('none', { focus: ['whimsy'], holds: [{ step: 'whimsy', untilDay: 99 }] }); assert.strictEqual(e.step.need(), false, 'only the bot\'s own "none" closes it')
  e.briefOf('home', { holds: [{ step: 'whimsy', untilDay: 99 }] }); assert.strictEqual(e.step.need(), true)
})

test('bounded: the idea queue and the notes stay small, and a chosen idea\'s memory is never the one that is dropped', () => {
  const x = open(tmp('int-cap-'), 'w', 'ozogo444')
  const keep = x.observe({ pos: HILL, day: 1, tags: ['height'], score: 1, away: 100 }).id
  for (let d = 2; d <= 9; d++) x.observe({ pos: { x: d * 30, y: 80, z: 0 }, day: d, tags: ['height'], score: 0.5, away: 100 })
  x.propose({ day: 10 }); const i = Object.values(x.data.ideas).find(q => q.obs === keep); assert.ok(i, 'the best memory ripened into the first idea')
  x.commit({ pick: 'idea:' + i.id, day: 10, menu: x.menu({ day: 10 }) })
  for (let d = 11; d < 400; d += 1) x.observe({ pos: { x: d * 30, y: 80, z: 0 }, day: d, tags: ['height'], score: 0.9, away: 100 })
  assert.ok(x.observations().length <= IS.CAPS.obs); assert.ok(x.data.obs[keep], 'the chosen idea\'s place is not swept away'); assert.ok(Object.keys(x.data.ideas).length <= IS.CAPS.ideas)
  for (let k = 0; k < 120; k++) x.commit({ pick: 'rest', day: 20 + k, menu: x.menu({ day: 20 + k }) }); assert.ok(x.data.log.length <= IS.CAPS.log)
})

test('hot reload: a second copy of the step on the same bot takes over, and the old copy stops noticing (two copies would overwrite one file)', () => {
  const a = makeEnv({ day: 3 }), bot = a.bot
  assert.strictEqual(bot.listenerCount('move'), 1)
  const again = require('../brain/autopilot/whimsy')(a.G, a.S, {}, a.api, () => {})
  assert.strictEqual(bot.listenerCount('move'), 1, 'one listener, the new one'); again.stop(); assert.strictEqual(bot.listenerCount('move'), 0)
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'brain', 'autopilot', 'plan.js'), 'utf8'), /\['\.\/whimsy', '\.\/interests', '\.\/vista'\]\)\s*delete require\.cache/, 'plan.js reloads all three files together')
})

test('recheck privacy, dimension and daylight after an asynchronous choice', async () => {
  for (const change of ['private', 'dimension', 'night']) {
    const zones = []
    const e = makeEnv({ day: 3, privateZones: () => zones })
    e.x().observe({ pos: HILL, day: 3, tags: ['height'], score: 0.9, away: 100 })
    e.day(6)
    let offered
    e.G.whimsyChoose = async m => {
      offered = m.options.find(o => o.kind === 'revisit')
      if (change === 'private') zones.push(HILL)
      if (change === 'dimension') e.bot.game.dimension = 'minecraft:the_nether'
      if (change === 'night') e.env.night = true
      return { pick: offered.id }
    }
    assert.equal((await e.slot()).entry.did, 'rest', change)
    assert.ok(offered)
    assert.equal(e.gotos.length, 0)
    if (change !== 'night') assert.ok(!e.x().menu({ day: 7 }).options.some(o => o.kind === 'revisit'))
  }
})
