'use strict'
// The detour walker's lifecycle evidence (docs/DETOUR-TIMEOUT-2026-12-12.md): its physicsTick listeners stay bounded across
// repeated encounter, survey and return walks (the MaxListenersExceededWarning in every walker.log is the standing set, not a leak),
// and the stall watch writes bounded, timestamped lines that say how late the loop was and how much CPU the process used meanwhile.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { makeSim, legacyMovements, goals } = require('./nav.helpers')
const { createStallWatch } = require('../tools/offline/lib/loop-stall')

test('stall watch: silent on time, one timestamped line per late tick with the CPU share, capped, fatal notes always written', () => {
  let t = 0, cpuUs = 0
  const out = []
  const w = createStallWatch({ write: s => out.push(s), now: () => t, cpu: () => ({ user: cpuUs, system: 0 }), wall: () => 'W', everyMs: 250, thresholdMs: 2000, maxLines: 3 })
  for (let i = 0; i < 8; i++) { t += 250; w.check() }
  assert.deepEqual(out, [])
  t += 250 + 3000; cpuUs += 3250 * 1000; w.check()   // busy: the whole stall on CPU
  t += 250 + 10000; w.check()                         // blocked: no CPU at all
  assert.deepEqual(out, ['[loop-stall] W late=3.000s cpu=3.250s share=1.00', '[loop-stall] W late=10.000s cpu=0.000s share=0.00'])
  t += 5000; w.check(); t += 5000; w.check()
  assert.equal(out.length, 3)
  assert.match(out[2], /\(line cap reached\)$/)
  w.note('fatal: ECONNABORTED')
  assert.equal(out.at(-1), '[loop-stall] W fatal: ECONNABORTED')
})

test('stall watch: a real synchronous block of the event loop is reported with its wall time', async () => {
  const out = []
  const w = createStallWatch({ write: s => out.push(s), everyMs: 20, thresholdMs: 150 }).start()
  try {
    await new Promise(r => setTimeout(r, 60))
    const until = performance.now() + 400
    while (performance.now() < until) { /* hold the loop */ }
    await new Promise(r => setTimeout(r, 80))
  } finally { w.stop() }
  assert.match(out[0], /^\[loop-stall\] \d{4}-\d\d-\d\dT[\d:.]+Z watching every 20ms/)
  const late = out.slice(1).map(s => /late=([\d.]+)s cpu=([\d.]+)s share=([\d.]+)/.exec(s))
  assert.ok(late.length >= 1 && late.every(Boolean), out.join('\n'))     // a loaded host may add a line of its own
  assert.ok(Math.max(...late.map(m => +m[1])) >= 0.15, out.join('\n'))
})

test('walker wiring: physicsTick listeners stay constant over failed encounters, survey legs and returns, and stop() and detach() remove them', async (t) => {
  const { Navigator } = require('../brain/nav/navigator')
  const travel = require('../brain/nav/travel')
  const D = require('../tools/offline/lib/detour')
  const sim = makeSim({ pos: [-27.5, 64, 0.5] })
  sim.floor(-40, -20, 40, 20, 63)
  sim.fill(-22, 64, -20, -22, 66, 20, 'stone')         // the pocket's east wall spans the whole floor: B is unreachable
  legacyMovements(sim.bot)
  await sim.settle(10)
  const bot = sim.bot
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'walker-stall-'))
  try {
    const baseline = bot.listenerCount('physicsTick')
    // As experience-walker.js main() wires it (frozen Navigator, travel recorder, escalation forbidden).
    const nav = new Navigator({ bot, goals, log: () => {}, config: { escalate: false } })
    const tr = nav.travel = travel.attach({ bot, nav, goals, dir: path.join(dir, 'travel'), env: { BOT_ROUTES: 'on' }, log: () => {},
      api: { worldId: 'walker-stall-world', statePath: n => path.join(dir, n), profile: { get: () => ({ name: 'walker' }) } } })
    assert.ok(tr.net, tr.reason)
    nav.attach()
    tr.start()
    nav.reach.escalate = async () => { throw new Error('terrain escalation forbidden') }
    const standing = bot.listenerCount('physicsTick')
    t.diagnostic(`physicsTick listeners: ${baseline} before the walker wiring, ${standing} standing after nav.attach() and travel start()`)
    const run = async p => { let res = null; p.then(x => { res = x }, e => { res = { ok: false, err: e.message } }); await sim.run(() => res, 2000); assert.ok(res, 'no result'); return res }
    const seen = []
    for (let i = 0; i < 3; i++) {
      const hit = await run(D.attempt(nav, new goals.GoalNear(28, 64, 0, 1), () => {}))
      assert.equal(hit.ok, false, 'the wall must stop the encounter')
      seen.push(bot.listenerCount('physicsTick'))
      assert.equal((await run(nav.goto(new goals.GoalNear(-30, 64, 14, 1), { label: 'train', escalate: false }))).ok, true)
      seen.push(bot.listenerCount('physicsTick'))
      assert.equal((await run(nav.goto(new goals.GoalNear(-28, 64, 0, 1), { label: 'return', escalate: false }))).ok, true)
      seen.push(bot.listenerCount('physicsTick'))
    }
    assert.deepEqual(seen, seen.map(() => standing), 'listener count after each walk')
    tr.stop()
    nav.detach()
    assert.ok(bot.listenerCount('physicsTick') < baseline + 1, 'stop() and detach() leave no walker listener')
  } finally { sim.dispose(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('stall diagnostics tolerate a failed log sink and keep the full stall allowance', () => {
  let t = 0
  const w = createStallWatch({ write() { throw Error('sink unavailable') }, now: () => t, maxLines: 1 })
  try {
    w.start()
    assert.equal(w.lines, 0)
    t += 3000
    w.check()
    assert.equal(w.lines, 1)
    w.note('fatal')
  } finally { w.stop() }
})
