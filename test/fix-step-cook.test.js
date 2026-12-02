// Work order step-cook: the cook step idles in autopilot (autopilot-stalled:cook idle 45s, five times in 24 h on smeo). The cook step smelts its raw meat
// through S.smelt (brain/autopilot/skills.js): the meat goes into a furnace and the step waits, about 10 s an item, while the bag does not change and
// the bot does not move. The watchdog (brain/autopilot/watchdog.js) reads 45 s of that as a stall. Its WAIT_STEPS table gives the other furnace
// steps (iron-smelt, torches) a longer fuse; cook had none, so six raw beef (60 s in the furnace) raised a STALL alarm and a kick in the middle of its wait.
// The test runs the real cook step (G.steps in brain/autopilot/goals.js) and the real watchdog on a made-up bag. Time is a fake clock: the furnace takes
// its time by moving the clock on, and the watchdog's timers run as it passes.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')
const makeGoals = require('../brain/autopilot/goals')
const watchdog = require('../brain/autopilot/watchdog')

const matches = (re, name) => (typeof re === 'string' ? re === name : re.test(name))

function rig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-cook-'))
  const prevReg = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')            // no shared registry here
  // the bag: what the watchdog's inventory signature and the step's counts both read. Six raw beef and one coal.
  const bag = [{ name: 'beef', count: 6 }, { name: 'coal', count: 1 }]
  const items = () => bag.filter(i => i.count > 0)
  const count = (re) => items().filter(i => matches(re, i.name)).reduce((n, i) => n + i.count, 0)
  const take = (name, n) => { bag.find(i => i.name === name).count -= n }
  const give = (name, n) => { const e = bag.find(i => i.name === name); if (e) e.count += n; else bag.push({ name, count: n }) }

  // fake clock: time moves only when the furnace (or a test) advances it; the timers the watchdog starts run as it passes
  const clock = { now: 1794000000000 }
  const timers = []
  const advance = (ms) => {
    const end = clock.now + ms
    for (;;) {
      let due = null
      for (const t of timers) if (!t.dead && t.next <= end && (!due || t.next < due.next)) due = t
      if (!due) break
      clock.now = due.next
      if (due.repeat) due.next += due.ms; else due.dead = true
      try { due.fn() } catch { /* a timer that throws must not stop the clock */ }
    }
    clock.now = end
  }
  const later = (fn, ms, repeat) => { const t = { fn, ms, repeat, next: clock.now + ms, dead: false, unref() { return this }, ref() { return this } }; timers.push(t); return t }

  const bot = new EventEmitter()
  bot.entity = { position: new Vec3(0.5, 64, 0.5) }
  bot.time = { day: 3, timeOfDay: 2000 }
  bot.health = 20; bot.food = 6; bot.isSleeping = false; bot.username = 'fixer-test'
  bot.inventory = { items, emptySlotCount: () => 20, slots: [] }
  bot.registry = { blocksArray: [], blocksByName: {}, blocksByStateId: {}, itemsByName: {} }
  bot.world = {}; bot.blockAt = () => null; bot.findBlock = () => null; bot.findBlocks = () => []

  const base = {
    bot, goals: { GoalNear: class {}, GoalXZ: class {}, GoalBlock: class {}, GoalLookAtBlock: class {} },
    v: (x, y, z) => new Vec3(x, y, z),
    items, count, logs: () => count(/_log$/), has: (re) => count(re) > 0,
    furnaceNear: () => ({}), isNight: () => false, skyVisible: () => true, dist: () => 0, toolTier: () => 3,
    check() {}, progress() {}, say() {}, isAbort: () => false, stepDeadline: 0,
    wait: async (ms) => advance(ms),
    // the furnace, as S.smelt waits for it: the meat goes in (the bag changes then), one cooked item comes out every 10 s, and the bag
    // stands still until the output is taken out
    smelt: async (input, n) => {
      n = Math.min(n, count(input)); if (n <= 0) return 0
      take(input, n)
      for (let i = 0; i < n * 10; i++) advance(1000)
      give('cooked_' + input, n)
      return n
    },
  }
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const scheduler = { status: () => ({ running: { name: 'autopilot' }, queue: [], parked: [] }), cancel() {}, submit() {}, resumeParked() {} }
  const api = { bot, scheduler, reflexes: null, statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  // goals are built with the real timers (before the fake ones below are installed)
  const G = makeGoals(S, {}, api, () => {})
  G.state.home = [0, 64, 0]
  const step = G.steps.find(s => s.id === 'cook')

  // the fake timers from here on: the watchdog's own samples and alarm checks
  const real = { now: Date.now, si: global.setInterval, st: global.setTimeout, ci: global.clearInterval, ct: global.clearTimeout }
  const alarms = []
  const log = (tag, msg) => { if (tag === 'ALARM') alarms.push(String(msg)) }
  Date.now = () => clock.now
  global.setInterval = (fn, ms) => later(fn, ms, true)
  global.setTimeout = (fn, ms) => later(fn, ms, false)
  global.clearInterval = global.clearTimeout = (t) => { if (t) t.dead = true }
  const W = watchdog({ G, S, enabled: true, ensureTask() {} }, api, log)

  return {
    G, step, alarms, count, advance,
    dispose: () => {
      try { W.dispose() } catch {}
      Date.now = real.now; global.setInterval = real.si; global.setTimeout = real.st; global.clearInterval = real.ci; global.clearTimeout = real.ct
      try { G.dispose && G.dispose() } catch {}
      if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg
    },
  }
}

test('six raw beef cooking in the furnace (60 s of waiting, the bag stands still) is not a stall', async () => {
  const r = rig()
  try {
    assert.ok(r.step, 'the cook step exists')
    r.G.lastStep = 'cook'                                    // what goals.js sets before it runs a step
    const ok = await r.step.run()
    assert.equal(ok, true, 'the cook step should finish')
    assert.equal(r.count('cooked_beef'), 6, `the step cooked ${r.count('cooked_beef')} of 6 beef`)
    assert.deepEqual(r.alarms, [], `the furnace wait raised: ${r.alarms.join(' | ')}`)
  } finally { r.dispose() }
})

test('a cook step standing still with nothing to wait for is still raised as a stall, after the longer fuse', () => {
  const r = rig()
  try {
    r.G.lastStep = 'cook'
    r.advance(170000)                                        // nothing in the bag changes for almost three minutes
    assert.ok(r.alarms.some(a => /STALL/.test(a) && /autopilot-stalled:cook/.test(a)), `no stall after 170 s: ${r.alarms.join(' | ') || 'no alarm'}`)
  } finally { r.dispose() }
})
