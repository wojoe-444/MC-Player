// brain/autopilot/advise.js (issue #454): the bot's side of the proposal interface, on a plain-object world with a FAKE provider and a fake executor.
// No network, no key, no server, no live state: the clock, the timers and the world are the test's. What is shown here: with the switch off nothing changes; with it on the bot
// never waits for the model, a stale / malformed / unauthorized / slow / repeated answer is a recorded fallback and the step list plays as before, and an answer that passes every
// check is used exactly once, through the same executor the planner uses.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const makeAdvisor = require('../brain/autopilot/advise')
const { createProposals } = require('../brain/pilot/proposals')
const BRIEF = require('../brain/memory/brief')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'advise-'))
const lines = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) } catch { return [] } }
const STEPS = ['eat', 'wood', 'stone', 'whimsy', 'shelter'].map(id => ({ id }))

function rig(o = {}) {
  const dir = o.dir || tmp(), clock = { t: Date.now() }, timers = [], calls = []
  const w = { night: false, food: 10, hostiles: 0, underground: false, mission: null, on: o.on !== false }
  const answers = o.answers || {}
  const bot = new EventEmitter()
  Object.assign(bot, { health: 20, food: 20, isSleeping: false, username: 'OzoGo444', game: { dimension: 'overworld' }, time: { day: 3, timeOfDay: o.tod == null ? 7000 : o.tod }, entity: { position: { x: 0, y: 64, z: 0 } } })
  const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' })
  const S = { bot, isNight: () => w.night, skyVisible: () => !w.underground, foodPoints: () => w.food, hostilesNear: () => Array(w.hostiles).fill({}), isAbort: (e) => !!e && e.name === 'AbortError', check() {}, progress() {} }
  const G = { log: [], steps: STEPS.slice(), lastStep: null, inner: 0 }
  G.note = (m) => G.log.push(m)
  G.step = async () => { G.inner++; if (o.innerStep) await o.innerStep(G, w) }
  const provider = { propose: (req) => { calls.push(req); if (o.propose) return o.propose(req); const a = answers[req.kind]; return a === undefined ? { ok: true, content: '' } : { ok: true, content: typeof a === 'function' ? a(req) : JSON.stringify({ id: req.id, ...a }) } } }
  const P = createProposals({
    provider, now: () => clock.t, enabled: () => w.on, config: { minGapMs: { event: 0, dawn: 0, reflection: 0 }, dedupMs: { event: 0, dawn: 0, reflection: 0 }, ...(o.config || {}) },
    setTimer: (fn, ms) => { const h = { fn, at: clock.t + ms, done: false }; timers.push(h); return h }, clearTimer: (h) => { if (h) h.done = true },
    logFile: path.join(dir, 'proposals-log.jsonl'), ledgerFile: path.join(dir, 'proposals-ledger.json'),
  })
  const api = { statePath: (f) => path.join(dir, f), now: () => clock.t, pilot: { proposals: P } }
  const execCalls = []
  const exec = async (name, args) => { execCalls.push([name, args]); if (o.exec) return o.exec(name, args, w, bot); return { ok: true, note: 'did ' + name } }
  const A = makeAdvisor(G, S, api, () => {}, { ...(o.noExec ? {} : { exec }) })
  const fire = (ms) => { clock.t += ms; for (const h of timers.slice()) if (!h.done && h.at <= clock.t) { h.done = true; h.fn() } }
  // one autopilot step, a little later (the advisor's cheap trigger check is throttled to 2 s)
  const step = async (ms = 2500) => { clock.t += ms; return G.step() }
  const log = () => lines(path.join(dir, 'proposals-log.jsonl'))
  const respawn = () => { bot.emit('death'); bot.health = 20 }
  return { dir, clock, w, bot, S, G, A, P, api, calls, execCalls, step, fire, log, respawn, answers, abortErr, files: () => fs.readdirSync(dir) }
}
const reason = (r) => r.log().filter(x => x.ev === 'fallback').map(x => x.reason)
const EAT = { thought: 'hungry after respawn', actions: [{ action: 'eat', args: {} }] }

test('off: the step list plays exactly as before; no question, no file, no timer, no charge', async () => {
  const r = rig({ on: false, answers: { event: EAT } })
  r.respawn(); for (let i = 0; i < 4; i++) await r.step()
  assert.equal(r.G.inner, 4); assert.equal(r.calls.length, 0); assert.equal(r.execCalls.length, 0)
  assert.deepEqual(r.files(), [], 'nothing is written while it is off')
  assert.equal(r.A.enabled(), false); assert.equal(r.A.onEvent('danger', { why: 'x' }), false)
  assert.equal(r.P.status().stats.fallbacks, 0)
})

test('an event after a death: asked in the background, run through the executor once, and the step it replaced is not lost', async () => {
  const r = rig({ answers: { event: { thought: 'respawned hungry, eat then restock', actions: [{ action: 'eat', args: {} }, { action: 'fetch', args: { item: 'food', count: 12 } }] } } })
  r.respawn()
  await r.step()                                             // asks; the same step runs as always
  assert.equal(r.G.inner, 1, 'asking costs the step nothing'); assert.equal(r.calls.length, 1); assert.equal(r.calls[0].kind, 'event')
  assert.match(r.calls[0].user, /"trigger":"death"/)
  await r.P.idle()
  await r.step()                                             // the answer is fresh, allowed and new: it runs now
  assert.deepEqual(r.execCalls, [['eat', {}], ['fetch', { item: 'food', count: 12 }]])
  assert.equal(r.G.inner, 1, 'the proposal used this step'); assert.match(r.G.lastStep, /^proposal:eat\+fetch/)
  await r.step(); assert.equal(r.G.inner, 2, 'and the routine step is back on the next one')
  assert.equal(r.execCalls.length, 2, 'used once')
  const evs = r.log().map(x => x.ev); assert.deepEqual(evs, ['ready', 'accepted', 'outcome'])
  assert.equal(r.log()[2].ok, true)
})

test('slow: the model never answers; every step still runs, the timeout is the recorded fallback, a late answer is never used', async () => {
  let release
  const r = rig({ propose: () => new Promise(res => { release = res }) })
  r.respawn()
  for (let i = 0; i < 5; i++) await r.step(1000)            // five steps (this is the reflex-and-routine path) while the call is out
  assert.equal(r.G.inner, 5, 'no step waited for the provider'); assert.equal(r.P.status().inflight, 1)
  r.fire(7000); await r.P.idle()
  assert.deepEqual(reason(r), ['timeout'])
  release({ ok: true, content: JSON.stringify({ id: r.calls[0].id, actions: EAT.actions }) }); await new Promise(res => setImmediate(res))
  await r.step(); assert.equal(r.execCalls.length, 0); assert.equal(r.G.inner, 6)
})

test('stale: a hostile shows up between the question and the answer; the plan written for a quiet moment is not run', async () => {
  const r = rig({ answers: { event: EAT } })
  r.respawn(); await r.step(); await r.P.idle()
  r.w.hostiles = 2
  await r.step()
  assert.equal(r.execCalls.length, 0); assert.deepEqual(reason(r), ['stale']); assert.equal(r.log().find(x => x.reason === 'stale').why, 'state-changed:danger')
  assert.equal(r.G.inner, 2, 'the routine step ran')
})

test('missing and malformed: the provider says nothing, or says nonsense; the bot carries on and the reasons are on the record', async () => {
  const cases = [['missing', () => undefined], ['malformed', () => ({ ok: true, content: 'sure, go eat' })], ['empty', () => ({ ok: true, content: JSON.stringify({ id: 'x', actions: [] }) })]]
  const got = []
  for (const [name, fn] of cases) {
    const r = rig({ propose: fn })
    r.respawn(); await r.step(); await r.P.idle(); await r.step()
    assert.equal(r.execCalls.length, 0, name); assert.equal(r.G.inner, 2, name)
    got.push(reason(r)[0])
  }
  assert.deepEqual(got, ['missing', 'malformed', 'mismatched-id'])       // an answer that echoes the wrong id is rejected before its (empty) content is even looked at
})

test('unauthorized: digging needs an approved job; an unknown action, a slash command and an unapproved tunnel are never run', async () => {
  for (const actions of [[{ action: 'tunnel', args: { dir: 'east' } }], [{ action: 'command', args: { text: '/kill' } }], [{ action: 'say', args: { text: '/tp me' } }]]) {
    const r = rig({ answers: { event: { actions } } })
    r.respawn(); await r.step(); await r.P.idle(); await r.step()
    assert.equal(r.execCalls.length, 0, JSON.stringify(actions)); assert.deepEqual(reason(r), ['unauthorized'])
  }
  // inside an approved job (a mission of a known kind) the same digging action is allowed, and still goes through the executor's own gates
  const r = rig({ answers: { event: { actions: [{ action: 'tunnel', args: { dir: 'east', len: 6 } }] } } })
  r.G.mission = { enabled: () => true, status: () => ({ active: { id: 'iron-1', kind: 'iron-expedition', phase: 'work' } }) }
  r.A.onEvent('mission', { why: 'mission iron-1 now work' }); await r.P.idle(); await r.step()
  assert.deepEqual(r.execCalls, [['tunnel', { dir: 'east', len: 6 }]])
})

test('state is checked again between the actions of one proposal: when the world turns dangerous the rest is not run', async () => {
  const r = rig({ answers: { event: { actions: [{ action: 'fetch', args: { item: 'food' } }, { action: 'craft', args: { item: 'torch', count: 4 } }, { action: 'eat', args: {} }] } },
    exec: (name, args, w) => { if (name === 'fetch') w.hostiles = 3; return { ok: true } } })
  r.respawn(); await r.step(); await r.P.idle(); await r.step()
  assert.deepEqual(r.execCalls.map(c => c[0]), ['fetch'])
  const out = r.log().find(x => x.ev === 'outcome'); assert.equal(out.ok, false); assert.match(out.note, /stopped before craft: state-changed:danger/)
})

test('a failing plan is not tried again at once: the executor failure is remembered', async () => {
  const r = rig({ answers: { event: { actions: [{ action: 'fetch', args: { item: 'food', count: 4 } }] } }, exec: () => ({ ok: false, note: 'no chest' }) })
  r.respawn(); await r.step(); await r.P.idle(); await r.step()
  assert.equal(r.execCalls.length, 1)
  r.A.onEvent('stall', { why: 'again' }); await r.P.idle(); await r.step()
  assert.equal(r.execCalls.length, 1, 'the same failed step is not run again inside ten minutes')
  assert.ok(reason(r).some(x => /retry-held|duplicate-proposal/.test(x)), reason(r).join())
})

test('think.js hooks: a danger reflex and a stall ask for an event decision; survival actions are allowed for danger, never for a mission event', async () => {
  const r = rig({ answers: { event: { actions: [{ action: 'wall_in', args: {} }] } } })
  r.w.hostiles = 2
  assert.equal(r.A.onEvent('danger', { why: 'lost 6 hp in 6 s from something unseen' }), true); await r.P.idle(); await r.step()
  assert.deepEqual(r.execCalls, [['wall_in', {}]])
  const r2 = rig({ answers: { event: { actions: [{ action: 'wall_in', args: {} }] } } })
  r2.A.onEvent('stall', { why: 'four failures' }); await r2.P.idle(); await r2.step()
  assert.equal(r2.execCalls.length, 0); assert.deepEqual(reason(r2), ['unauthorized'])
  assert.equal(r2.A.onEvent('bogus', {}), false)
})

test('no executor (the planner is off): no event is asked, so no money is spent on one; dawn and reflection still work', async () => {
  const r = rig({ noExec: true, answers: { event: EAT } })
  r.respawn(); await r.step(); await r.step()
  assert.equal(r.calls.length, 0); assert.equal(r.A.status().counters.skipped['no-executor'] >= 1, true)
})

test('dawn, memory brief off: a fresh brief is installed once a day; an active brief is never replaced; free time and survival are never held', async () => {
  const r = rig({ tod: 1000, answers: { dawn: { intent: 'Light the home area first, then wood.', focus: ['wood', 'whimsy'], holds: [{ step: 'eat', days: 1 }, { step: 'whimsy', days: 1 }, { step: 'stone', days: 2, why: 'no pickaxe yet' }], freeTime: { choice: 'home' } } } })
  await r.step(); assert.equal(r.calls.length, 1); assert.equal(r.calls[0].kind, 'dawn'); assert.equal(r.G.inner, 1)
  await r.P.idle(); await r.step()
  assert.ok(r.G.brief, 'installed'); assert.match(r.G.brief.id, /^proposal-/)
  const a = BRIEF.active(r.G.brief, { now: Date.now(), day: 3 })
  assert.deepEqual(a.focus, ['wood']); assert.deepEqual([...a.held], ['stone']); assert.equal(a.freeTime.choice, 'home', 'free time is the bot\'s own and is kept')
  const first = r.G.brief
  r.bot.time.day = 4; r.bot.time.timeOfDay = 1000
  await r.step(); await r.P.idle(); await r.step()
  assert.equal(r.G.brief, first, 'a brief that is active is not replaced'); assert.deepEqual(reason(r), ['superseded'])
  await r.step(); assert.equal(r.calls.filter(c => c.kind === 'dawn').length, 2, 'one question per day, however many steps')
})

test('dawn, memory brief on: the proposal answers the memory module\'s own pending request (which checks it again); nobody else\'s answer is overwritten', async () => {
  const r = rig({ tod: 1000, answers: { dawn: { intent: 'Wood first.', focus: ['wood'], holds: [{ step: 'stone', days: 2, why: 'x' }], freeTime: { choice: 'vantage', note: 'the hill' } } } })
  const memDir = path.join(r.dir, 'memory'); fs.mkdirSync(memDir)
  fs.writeFileSync(path.join(memDir, 'brief-request.json'), JSON.stringify({ id: 'ozogo444-b1', day: 3, state: { hp: 20 }, steps: ['wood'] }))
  r.bot._memory = { status: () => ({ enabled: true, waiting: true }) }
  await r.step(); await r.P.idle()
  assert.match(r.calls[0].user, /"briefRequest"/); assert.match(r.calls[0].user, /ozogo444-b1|"state"/)
  await r.step()
  const ans = JSON.parse(fs.readFileSync(path.join(memDir, 'brief-answer.json'), 'utf8'))
  assert.equal(ans.id, 'ozogo444-b1'); assert.equal(ans.ok, true); assert.equal(ans.model, 'proposal')
  assert.deepEqual(ans.data.focus, ['wood']); assert.deepEqual(ans.data.holds, [{ step: 'stone', days: 2, why: 'x' }]); assert.deepEqual(ans.data.freeTime, { choice: 'vantage', note: 'the hill' })
  assert.equal(r.G.brief, undefined, 'the memory module installs it, after its own validation; this file does not touch G.brief')
  // someone (the laptop job) answered first on another day: do not overwrite
  const r2 = rig({ tod: 1000, answers: { dawn: { intent: 'x', focus: ['wood'] } } })
  const m2 = path.join(r2.dir, 'memory'); fs.mkdirSync(m2)
  fs.writeFileSync(path.join(m2, 'brief-request.json'), JSON.stringify({ id: 'b2', day: 3 })); r2.bot._memory = { status: () => ({ enabled: true, waiting: true }) }
  await r2.step(); await r2.P.idle()
  fs.writeFileSync(path.join(m2, 'brief-answer.json'), JSON.stringify({ id: 'b2', ok: true, data: { intent: 'theirs' }, model: 'laptop' }))
  await r2.step()
  assert.equal(JSON.parse(fs.readFileSync(path.join(m2, 'brief-answer.json'), 'utf8')).model, 'laptop')
  // the memory module has no pending request: nothing is asked
  const r3 = rig({ tod: 1000, answers: { dawn: { intent: 'x' } } }); r3.bot._memory = { status: () => ({ enabled: true, waiting: false }) }
  await r3.step(); assert.equal(r3.calls.length, 0); assert.equal(r3.A.status().counters.skipped['no-brief-request'], 1)
})

test('reflection: after a quiet spell one lesson is kept as data; the same lesson is not kept twice; it never acts', async () => {
  const lesson = 'Dusk found me far from the bed twice; start walking home when the light drops.'
  const r = rig({ answers: { reflection: { lesson } } })
  r.G.lastStep = 'whimsy'
  await r.step(46000)                                        // the first check starts the quiet spell
  assert.equal(r.calls.length, 0)
  await r.step(46000); assert.equal(r.calls.length, 1); assert.equal(r.calls[0].kind, 'reflection')
  await r.P.idle(); await r.step()
  const text = fs.readFileSync(path.join(r.dir, 'lessons.md'), 'utf8')
  assert.match(text, /\[proposal\] Dusk found me far from the bed twice/)
  assert.equal(r.execCalls.length, 0, 'a reflection never runs an action')
  r.clock.t += 31 * 60000; await r.step(46000); await r.step(46000); await r.P.idle(); await r.step()
  assert.equal(fs.readFileSync(path.join(r.dir, 'lessons.md'), 'utf8').split('\n').filter(l => /Dusk found me/.test(l)).length, 1, 'the repeat was refused as a duplicate')
  assert.ok(reason(r).includes('duplicate-proposal'))
})

test('reflection is not asked while busy, hurt or in danger', async () => {
  const r = rig({ answers: { reflection: { lesson: 'x' } } })
  r.G.lastStep = 'stone'; for (let i = 0; i < 3; i++) await r.step(46000)
  r.G.lastStep = 'whimsy'; r.bot.health = 8; for (let i = 0; i < 3; i++) await r.step(46000)
  r.bot.health = 20; r.w.hostiles = 1; for (let i = 0; i < 3; i++) await r.step(46000)
  assert.equal(r.calls.length, 0)
})

test('a mission that changes phase is an event; an ended mission too', async () => {
  const r = rig({ answers: { event: EAT } })
  let m = { id: 'iron-1', kind: 'iron-expedition', phase: 'prepare' }
  r.G.mission = { enabled: () => true, status: () => ({ active: m }) }
  await r.step(); await r.P.idle(); assert.match(r.calls[0].user, /"trigger":"mission"/); assert.match(r.calls[0].user, /mission iron-1 now prepare/)
  await r.step()                                              // the answer was written for 'prepare'; the world is still in 'prepare', so it is used
  assert.equal(r.execCalls.length, 1)
  m = { ...m, phase: 'work' }; await r.step(); await r.P.idle()
  m = null; await r.step()                                    // the mission ended before the answer was used
  assert.ok(reason(r).includes('stale'), reason(r).join())
})

test('an interrupt (the scheduler aborts the step) passes straight through and is recorded; it is not a fault', async () => {
  const r = rig({ answers: { event: EAT }, exec: () => { throw r.abortErr } })
  r.respawn(); await r.step(); await r.P.idle()
  await assert.rejects(() => r.step(), (e) => e.name === 'AbortError')
  assert.equal(r.A.status().faults, 0); assert.equal(r.log().find(x => x.ev === 'outcome').note, 'interrupted')
})

test('fail open: errors inside the proposal layer never stop the step; three of them switch it off for the session', async () => {
  const r = rig({ answers: { event: EAT } })
  r.P.peek = () => { throw new Error('boom') }
  for (let i = 0; i < 4; i++) await r.step()
  assert.equal(r.G.inner, 4, 'every step still ran'); assert.equal(r.A.status().tripped, true); assert.equal(r.A.enabled(), false)
  const faults = r.A.status().faults; await r.step(); assert.equal(r.A.status().faults, faults, 'once off it stays quiet')
})

test('the executor is the planner\'s own runAction when no test one is given (its gates and danger reflex stay in force)', async () => {
  const calls = []
  const r = rig({ noExec: true, answers: { event: EAT } })
  r.bot._ap = { T: { hist: [], runAction: async (n, a) => { calls.push([n, a]); return { ok: true } } } }
  r.respawn(); await r.step(); await r.P.idle(); await r.step()
  assert.deepEqual(calls, [['eat', {}]]); assert.match(r.bot._ap.T.hist[0], /PROPOSAL event-1 eat:ok -> OK/, 'the planner\'s recent list shows it')
})

test('status() reports the switches, caps, usage and fallback counters in one place', async () => {
  const r = rig({ answers: { event: EAT } })
  r.respawn(); await r.step(); await r.P.idle(); await r.step()
  const s = r.A.status()
  assert.equal(s.enabled, true); assert.equal(s.proposals.usage.callsToday, 1); assert.equal(s.proposals.stats.used, 1); assert.ok(s.proposals.caps.maxCostUsdPerDay > 0)
  assert.equal(s.counters.events, 1)
})

test('dispose removes the death listener, and G.dispose (called by a hot reload) chains to it and to the old dispose', () => {
  const r = rig({})
  assert.equal(r.bot.listenerCount('death'), 1); r.A.dispose(); assert.equal(r.bot.listenerCount('death'), 0)
  const r2 = rig({}); let old = 0
  const G2 = { step: async () => {}, note() {}, steps: [], dispose: () => { old++ } }
  const A2 = makeAdvisor(G2, r2.S, r2.api, () => {}, {})
  assert.equal(r2.bot.listenerCount('death'), 2); G2.dispose(); assert.equal(old, 1); assert.equal(r2.bot.listenerCount('death'), 1); A2.status()
})

// ---------------------------------------------------------------------------------------------------------------- the REAL step picker underneath (goals.js on the retry-test world)
const H = require('./autopilot.retry.helpers')
test('with the real step picker: a model that never answers changes nothing about what the bot does; survival and free time keep their turns', async () => {
  const play = async (withAdvisor) => {
    const h = H.rig(); const timers = []
    h.w.food = 2; h.w.free = true; h.w.light = true
    let adv = null, P = null
    if (withAdvisor) {
      P = createProposals({ provider: { propose: () => new Promise(() => {}) }, now: () => h.clock.t, enabled: () => true, config: { minGapMs: { event: 0, dawn: 0, reflection: 0 } }, setTimer: (fn, ms) => { const x = { fn, at: h.clock.t + ms, done: false }; timers.push(x); return x }, clearTimer: (x) => { if (x) x.done = true } })
      adv = makeAdvisor(h.G, h.S, { ...h.api, pilot: { proposals: P } }, () => {}, { exec: async () => ({ ok: true }) })
      h.bot.emit('death'); h.bot.health = 20; adv.onEvent('danger', { why: 'test' })
    }
    await h.play(h.clock.t + 20 * 60000)
    const out = { runs: h.runs.slice(), inflight: P ? P.status().inflight : 0, called: P ? P.status().usage.callsToday : 0 }
    if (adv) adv.dispose(); h.close()
    return out
  }
  const plain = await play(false), withAdv = await play(true)
  assert.deepEqual(withAdv.runs, plain.runs, 'the same steps ran in the same order')
  assert.ok(plain.runs.includes('eat') && plain.runs.includes('whimsy'), 'survival and free time ran: ' + plain.runs.slice(0, 8).join())
  assert.equal(withAdv.called >= 1, true); assert.equal(withAdv.inflight, 1, 'the call was still out, and the bot never waited for it')
})

test('a disabled planner left over from a reload cannot request an event', async () => {
  const r = rig({ noExec: true, answers: { event: EAT } })
  r.bot._ap = { thinkOff: true, T: { runAction: async () => assert.fail('disabled planner ran') } }
  r.respawn(); await r.step(); await r.P.idle()
  assert.equal(r.P.status().stats.byKind.event?.requested || 0, 0)
})
