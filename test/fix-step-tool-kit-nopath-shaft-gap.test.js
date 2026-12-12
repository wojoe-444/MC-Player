// Work order step-tool-kit-nopath (#445/#446 follow-up). Evidence: ~/.mc-player-offline/runs/iron-shaft-round-trip-20261212-032913 (commit f98788f, AUTOPILOT_MISSIONS=1
// AUTOPILOT_RETRY=on; summary in docs/experiments/2026-12-11-iron-shaft-flags-f98788f.md, diagnosis in docs/experiments/2026-12-12-tool-kit-noPath-shaft-gap.md).
// The tool-kit step was picked at the bottom of the iron shaft. goals.js walks a surface step up the shaft first (M.goSurface). The shaft's ladder at 8,53,3 had been
// knocked out at 398 s (the iron tunnel dug the wall block 9,53,3, the ladder popped), the climb stopped under the gap at y53, and for 273 s (494-767 s) the bot hopped on one
// spot with nothing dug or placed: repeated_failure noPath (high), oscillating (high), idle (med), step tool-kit. goSurface then ran two 120 s go-tos (the second one the
// escalating one, whose own limit is up to 8 minutes) and S.goto checks the step's 240 s time box only before and after a go-to, so the box did not stop it. When the way up failed,
// the step went on to run its own work underground (a walk to a table with no path).
// This drives the real G.step() with the real tool-kit step, the real M.goSurface (plan.js), the real ladder module and the real S.goto/S.check; only the navigator (every go-to
// is recorded and advances a fake clock by what the real navigator would take), the ladder ride (fails: the gap) and the world are made up. Date.now is the fake clock.
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const EE = require('events')
const fs = require('fs'), os = require('os'), path = require('path')
const { Vec3 } = require('vec3')
const makeSkills = require('../brain/autopilot/skills')
const makeGoals = require('../brain/autopilot/goals')
const makePlan = require('../brain/autopilot/plan')

const BUDGET = 240000          // the tool-kit step's time box

function rig({ climbs = false, y = 53 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-tool-kit-gap-'))
  const clock = { now: 1794000000000 }
  const realNow = Date.now
  Date.now = () => clock.now
  const prevReg = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  const bot = new EE(); bot.version = '1.21.6'; bot.username = 'fixer-test'
  bot.entity = { position: new Vec3(8.5, y, 3.5), onGround: true, yaw: 0 }
  bot.inventory = { items: () => [{ name: 'oak_log', count: 2 }, { name: 'ladder', count: 13 }, { name: 'dirt', count: 100 }, { name: 'cobblestone', count: 100 }], slots: [], emptySlotCount: () => 30 }
  bot.pathfinder = { setMovements() {}, setGoal() {} }; bot.clickWindow = async () => {}; bot.equip = async () => {}; bot.unequip = async () => {}
  bot.registry = require('minecraft-data')('1.21.6')
  bot.time = { day: 3, timeOfDay: 6000 }; bot.health = 20; bot.food = 20
  bot.controlState = {}; bot.setControlState = () => {}; bot.clearControlStates = () => {}; bot.lookAt = async () => {}
  const navCalls = []                                             // every go-to nav was asked for: what it was allowed to do and how long it ran
  const nav = {
    reach: {}, nav: {},
    goto: async (goal, opts) => {
      const t0 = clock.now
      // the real navigator: one plain attempt takes ~1.5 s to say no path; an escalating go-to that finds nothing to dig or pillar runs to its own limit (opts.maxMs)
      const took = opts.escalate === false ? 1500 : opts.maxMs
      clock.now += took
      navCalls.push({ at: t0 - 0, escalate: opts.escalate !== false, dig: !!opts.startAtDig, ms: opts.ms, maxMs: opts.maxMs, took, goal: [goal.x, goal.y, goal.z] })
      return { ok: false, err: 'nopath' }
    },
  }
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) }, log() {}, say() {}, treefarm: null, nav }
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  const crafts = []
  let sky = false
  S.skyVisible = () => sky; S.freeSlots = () => 20; S.pickup = async () => 0
  S.block = () => null; bot.findBlock = () => null
  S.craft = async (name) => { crafts.push(name); return false }
  S.wait = async (ms) => { clock.now += ms }
  const notes = []
  const M = { surface: async () => { M.surfaceCalls++; return S.skyVisible() }, surfaceCalls: 0 }
  const G = makeGoals(S, M, api, (tag, msg) => { notes.push(tag + ' ' + msg); if (process.env.DBG) console.log(tag, msg) })
  G.state.home = [0, 64, 0]
  G.state.mine = { entry: [8, 64, 3], bottom: [8, 49, 3], wall: [1, 0], ladder: true, shaft: 'test-shaft', path: [] }
  makePlan(G, S, M, api, (tag, msg) => { notes.push(tag + ' ' + msg); if (process.env.DBG) console.log(tag, msg) })
  // the ladder ride: from the gap it fails after the 45 s ride plus the repair (60 s here); in the control it gets out
  const rides = { n: 0 }
  M.LD.up = async () => { rides.n++; clock.now += 60000; if (climbs) { sky = true; bot.entity.position = new Vec3(8.5, 64, 4.5); return true } return false }
  const step = G.steps.find(s => s.id === 'tool-kit')
  G.pick = () => step                                             // the real step runner (G.step) runs the real tool-kit step
  return {
    G, S, M, step, navCalls, crafts, rides, clock, bot, notes, setSky: (v) => { sky = v },
    elapsed: () => clock.now - 1794000000000,
    dispose: () => { try { G.dispose && G.dispose() } catch {} ; Date.now = realNow; if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg },
  }
}

test('tool-kit picked below a ladder gap: the way up is bounded by the step time box, the step hands control back and does not start its work underground', async () => {
  const r = rig()
  try {
    assert.ok(r.step.need(), 'the tool-kit step is due with two logs and no table in the bag (setup)')
    let threw = null
    try { await r.G.step() } catch (e) { threw = e }
    assert.strictEqual(threw, null, 'the step ended by throwing: ' + (threw && threw.name))
    assert.ok(r.elapsed() <= BUDGET, `the tool-kit step held the bot for ${Math.round(r.elapsed() / 1000)} s, past its ${BUDGET / 1000} s time box`)
    const longest = Math.max(...r.navCalls.map(c => c.took))
    assert.ok(longest <= 120000, `one go-to ran ${Math.round(longest / 1000)} s`)
    assert.strictEqual(r.crafts.length, 0, 'the step went on to craft underground after the way up failed: ' + r.crafts)
    const esc = r.navCalls.filter(c => c.escalate && c.dig)
    assert.ok(esc.every(c => c.took <= 40000), 'the escalating go-to from inside the shaft column ran ' + esc.map(c => c.took / 1000 + ' s'))
    assert.strictEqual(r.G.fails['tool-kit'], 1, 'the step is a failed run, so the picker cools it')
    assert.ok((r.G.cool['tool-kit'] || 0) > Date.now(), 'the step is cooling')
    assert.ok(r.M.surfaceCalls >= 1, 'the staircase dig (M.surface) is still tried: the way out is not weakened')
  } finally { r.dispose() }
})

test('picked again a minute later under the same gap: the failed climb and the failed in-column go-to are not repeated, the bot goes straight to the staircase dig', async () => {
  const r = rig()
  try {
    const surface = r.M.surface
    r.M.surface = async () => { throw Object.assign(new Error('interrupted ascent'), { name: 'StepTimeout' }) }
    await r.G.step()
    assert.ok(r.M.st.mine?.upFail?.esc, 'the failed climb and escalation are still registered')
    r.M.surface = surface
    const ridesAfterFirst = r.rides.n, callsAfterFirst = r.navCalls.length, surfAfterFirst = r.M.surfaceCalls
    r.clock.now += 65000                                          // the step's own cooldown (60 s) is over
    r.G.cool['tool-kit'] = 0
    const t1 = r.elapsed()
    await r.G.step()
    assert.strictEqual(r.rides.n, ridesAfterFirst, 'the 60 s ladder climb was repeated at once under the same gap')
    const esc = r.navCalls.slice(callsAfterFirst).filter(c => c.escalate && c.dig)
    assert.strictEqual(esc.length, 0, 'the escalating go-to from inside the column was repeated')
    assert.ok(r.M.surfaceCalls > surfAfterFirst, 'the staircase dig was tried again')
    assert.ok(r.elapsed() - t1 <= 125000 + 65000, `the second pick still held the bot for ${Math.round((r.elapsed() - t1) / 1000)} s`)
    assert.strictEqual(r.crafts.length, 0)
  } finally { r.dispose() }
})

test('control: a climb that gets out (no gap) still lets the step run its own work: the table walk and the crafting', async () => {
  const r = rig({ climbs: true })
  try {
    await r.G.step()
    assert.strictEqual(r.rides.n, 1, 'the ladder climb was tried once')
    assert.ok(r.crafts.includes('crafting_table'), 'the step crafted its table after coming up: ' + r.crafts)
    assert.ok(r.navCalls.every(c => c.took <= 120000))
  } finally { r.dispose() }
})

for (const id of ['night-home', 'food', 'cook']) test('a failed climb still lets survival work start: ' + id, async () => {
  const r = rig()
  try {
    let ran = 0
    const nh = { id, budget: 240000, need: () => true, cool: 1000, run: async () => { ran++; return true } }
    r.G.pick = () => nh
    await r.G.step()
    assert.strictEqual(ran, 1, 'a survival step did not run because the way up failed')
  } finally { r.dispose() }
})

test('a tunnel approaching from the side preserves the ladder wall at foot or head height', async () => {
  const bot = { entity: { position: new Vec3(9, 53, 2) }, health: 20 }
  const S = { bot, check() {}, noteSpawners() {}, nearSpawner: () => false, freeSlots: () => 8,
    hostilesNear: () => [], flo: p => p.floored(), block: () => null, pickup: async () => {} }
  const M = require('../brain/autopilot/mining')(S, {}, () => {})
  M.st = { mine: { ladder: true, entry: [8, 64, 3], bottom: [8, 53, 3], wall: [1, 0] } }
  for (const y of [53, 52]) {
    bot.entity.position.y = y
    const result = await M.tunnel(1, 1)
    assert.equal(result.reason, 'ladder-support')
    assert.equal(result.len, 0)
  }
  bot.entity.position.y = 51
  assert.equal((await M.tunnel(1, 1)).reason, 'unloaded', 'below the wall the ordinary checks run')
})
