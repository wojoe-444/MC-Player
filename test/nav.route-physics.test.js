'use strict'
// brain/nav/route.js on the REAL mineflayer-pathfinder + prismarine-physics (test/nav.helpers rig, virtual time): the bounded give-up of
// travel() and the flood fill reachableFrontier(). Every scenario reports what the walk cost (ticks, blocks walked, legs, frontier legs)
// as a test diagnostic, so before/after numbers can be read off the same scenarios.
//
// What these pin down (each one failed against the code before the fix; see the PR for the mutation table):
//   1. a target behind a wall, no map: travel() gives up after a few frontier legs instead of walking to and fro up to 41 times
//      (frontier legs did not count as legs, and the search radius made already-searched ground look like a new frontier)
//   2. an "ok" leg that gained nothing (its end snapped to our side of a wall) is no success: before, the same leg repeated until maxLegs
//   3. the flood fill steps up 1 block (before: its headroom test asked for a floor where the bot's own feet are, so it never did)
//   4. the flood fill drops only down an open, loaded, safe column (before: the check was dead code and threw on an unloaded block)
//   5. a planned detour (with a map) still counts as progress, and frontier legs now count against maxLegs
const test = require('node:test')
const assert = require('node:assert/strict')
const { rig, goals } = require('./nav.helpers')
const route = require('../brain/nav/route')

// travel() from the rig's bot to `target`, with a measurement of the walk
async function measure(r, target, { map = null, maxTicks = 12000, opts = {} } = {}) {
  r.bot.pathfinder.thinkTimeout = 300
  const logs = [], navCalls = []
  let walked = 0, last = r.bot.entity.position.clone()
  r.bot.on('physicsTick', () => { const p = r.bot.entity.position; walked += p.distanceTo(last); last = p.clone() })
  const nav = { goto: (goal, o) => { navCalls.push(o && o.label); return r.nav.goto(goal, o) } }
  const lava = r.track(() => r.bot.entity.isInLava)
  let res = null, error = null
  const t0 = r.sim.ticks
  route.travel({ nav, bot: r.bot, goals, map, log: m => logs.push(m), isAborted: opts.isAborted }, target, { maxMs: 600000, ...opts })
    .then(x => { res = x }, e => { error = e })
  await r.sim.run(() => res || error, maxTicks)
  const frontier = logs.filter(l => /^frontier: heading/.test(l)).length
  return {
    res: res || { ok: false, err: error ? 'threw: ' + error.message : 'no result within ' + maxTicks + ' ticks' },
    ticks: r.sim.ticks - t0, walked: +walked.toFixed(1), legs: res ? res.legs : null, frontier, navCalls: navCalls.length,
    inLava: lava.some(Boolean), at: r.sim.at().floored().toArray(), logs
  }
}
const report = (context, name, m) => context.diagnostic(`${name} ${JSON.stringify({ ok: m.res.ok, err: m.res.err, ticks: m.ticks, walked: m.walked, legs: m.legs, frontierLegs: m.frontier, navCalls: m.navCalls, failures: m.res.failures, at: m.at })}`)

// ---------------------------------------------------------------- 1. a sealed hall (the S2a shape), no map
// a stone hall x -10..130, z -6..6 (floor y 63), walls 4 high all round, a wall across it at x 100: the target (200, 0) is out of reach
const hallBounds = { x0: -30, x1: 230, y0: 40, y1: 90, z0: -40, z1: 40 }
function hall(s) {
  s.floor(-10, -6, 130, 6, 63)
  for (const z of [-7, 7]) s.fill(-11, 63, z, 131, 67, z, 'stone')
  for (const x of [-11, 131]) s.fill(x, 63, -7, x, 67, 7, 'stone')
  s.fill(100, 64, -6, 100, 67, 6, 'cobblestone')
}

test('travel, no map: a target behind a wall across a sealed hall gives up after a few frontier legs, not 41 trips to and fro', async context => {
  const r = await rig({ bounds: hallBounds, pos: [0.5, 64, 0.5] }, hall)
  const m = await measure(r, { x: 200.5, z: 0.5 })
  report(context, 'sealed hall', m)
  assert.equal(m.res.ok, false)
  assert.match(m.res.err, /nowhere left to explore/)
  assert.ok(m.frontier <= 4, `${m.frontier} frontier legs`)
  assert.ok(m.walked < 400, `walked ${m.walked} blocks`)
  assert.ok(m.at[0] < 100, 'still on its own side of the wall')
  r.close()
})

test('travel, no map: the same sealed hall with only 48 blocks of loaded chunks around the bot also ends quickly', async context => {
  const r = await rig({ bounds: hallBounds, pos: [0.5, 64, 0.5], viewRadius: 48 }, hall)
  const m = await measure(r, { x: 200.5, z: 0.5 })
  report(context, 'sealed hall, 48 loaded', m)
  assert.equal(m.res.ok, false)
  assert.match(m.res.err, /nowhere left to explore/)
  assert.ok(m.frontier <= 6, `${m.frontier} frontier legs`)
  assert.ok(m.walked < 500, `walked ${m.walked} blocks`)
  r.close()
})

// ---------------------------------------------------------------- 2. an "ok" leg that gains nothing
// floor x 60..112, a wall at x 100 and a lava moat beyond it (x 101..109): the leg end next to the target (104.5, 0.5) snaps to x 99,
// our side of the wall, every time; nav.goto says ok, the bot does not move
function moat(s) {
  s.floor(60, -10, 112, 10, 63)
  s.fill(100, 64, -10, 100, 67, 10, 'cobblestone')
  s.fill(101, 63, -10, 109, 63, 10, 'lava')
}

test('travel: an "ok" leg that gains nothing (snapped to our side of a wall) is a failure, not a success repeated until maxLegs', async context => {
  const r = await rig({ bounds: { x0: 40, x1: 130, y0: 40, y1: 90, z0: -20, z1: 20 }, pos: [70.5, 64, 0.5] }, moat)
  const m = await measure(r, { x: 104.5, z: 0.5 }, { opts: { arriveRadius: 3 } })
  report(context, 'wall snap', m)
  assert.equal(m.res.ok, false)
  assert.notEqual(m.res.err, 'too many legs')
  assert.ok(m.legs <= 12, `${m.legs} legs`)
  assert.ok(!m.inLava)
  r.close()
})

// ---------------------------------------------------------------- 3. reachableFrontier steps up 1 block
// a lower floor x -5..10 (y 63) and a raised floor x 11..45 (y 64): the only way on is one step up
function step(s, { ceiling = false } = {}) {
  s.floor(-5, -5, 10, 5, 63)
  s.fill(11, 63, -5, 45, 64, 5, 'stone')
  if (ceiling) s.fill(-5, 66, -5, 10, 66, 5, 'stone')          // a 2-high room: no room to jump
}

test('reachableFrontier: climbs a 1-block step (its headroom test looked for a floor where the bot\'s feet are)', async context => {
  const r = await rig({ pos: [0.5, 64, 0.5] }, step)
  const f = route.reachableFrontier(r.bot, { x: 44.5, z: 0.5 })
  context.diagnostic(`step up ${JSON.stringify(f)}`)
  assert.ok(f, 'a cell')
  assert.equal(f.y, 65, 'on the raised floor')
  assert.ok(f.x > 40, `got ${JSON.stringify(f)}`)
  r.close()
})

test('reachableFrontier: no step up without headroom over the bot (a 2-high room), as the pathfinder', async () => {
  const r = await rig({ pos: [0.5, 64, 0.5] }, s => step(s, { ceiling: true }))
  const f = route.reachableFrontier(r.bot, { x: 44.5, z: 0.5 })
  assert.ok(f && f.y === 64 && f.x < 11, JSON.stringify(f))
  assert.equal(f.sealed, true)
  r.close()
})

test('travel, no map: up a 1-block step onto the raised floor, real physics', async context => {
  const r = await rig({ pos: [0.5, 64, 0.5] }, step)
  const m = await measure(r, { x: 44.5, z: 0.5 })
  report(context, 'step travel', m)
  assert.ok(m.res.ok, JSON.stringify(m.res))
  r.close()
})

// ---------------------------------------------------------------- 4. reachableFrontier drops only down an open, safe, loaded column
// a ledge x -5..5 (floor y 63, feet 64) above lower ground x 6..40 (floor y 60, feet 61): a 3-block drop at x 6
function ledge(s, lip = null) {
  s.floor(-5, -5, 5, 5, 63)
  s.floor(6, -5, 40, 5, 60)
  if (lip) for (let z = -5; z <= 5; z++) for (const [dy, name] of lip) s.set(6, 63 + dy, z, name)
}
const lowerGround = f => f && f.y === 61 && f.x > 6

test('reachableFrontier: an open 3-block drop is taken', async () => {
  const r = await rig({ pos: [0.5, 64, 0.5] }, s => ledge(s))
  const f = route.reachableFrontier(r.bot, { x: 39.5, z: 0.5 })
  assert.ok(lowerGround(f), JSON.stringify(f))
  r.close()
})

for (const [name, lip] of [
  ['a solid lip (stone with fire on it) over the drop', [[0, 'stone'], [1, 'fire']]],
  ['lava in the drop column', [[0, 'lava']]],
  ['a cobweb in the drop column', [[0, 'cobweb']]]
]) {
  test(`reachableFrontier: no drop through ${name}`, async context => {
    const r = await rig({ pos: [0.5, 64, 0.5] }, s => ledge(s, lip))
    const f = route.reachableFrontier(r.bot, { x: 39.5, z: 0.5 })
    context.diagnostic(`drop ${name} ${JSON.stringify(f)}`)
    assert.ok(!lowerGround(f), 'went down through it: ' + JSON.stringify(f))
    assert.ok(f && f.x <= 6, JSON.stringify(f))
    r.close()
  })
}

test('reachableFrontier: an unloaded block in the drop column is frontier, never a TypeError', async () => {
  // mineflayer's bot.blockAt returns null for anything it has no data for. A ledge x 0..15 (floor y 62, feet 63) over lower ground
  // x 16..40 (floor y 59, feet 60); past x 15 nothing from y 64 up is known: the top of the drop column at x 16 is null (before, the drop
  // check read .boundingBox of it and threw)
  const r = await rig({ pos: [8.5, 63, 0.5] }, s => { s.floor(0, -5, 15, 5, 62); s.floor(16, -5, 40, 5, 59) })
  const blockAt = r.bot.blockAt
  r.bot.blockAt = p => (Math.floor(p.x) >= 16 && Math.floor(p.y) >= 64 ? null : blockAt(p))
  let f
  assert.doesNotThrow(() => { f = route.reachableFrontier(r.bot, { x: 39.5, z: 0.5 }) })
  assert.ok(f && f.y === 63 && f.x === 15.5, 'stays on the ledge: ' + JSON.stringify(f))
  assert.equal(f.atEdge, true, 'the unknown column is frontier')
  r.bot.blockAt = blockAt
  r.close()
})

// ---------------------------------------------------------------- 5. detours and limits that must keep working
const big = { x0: -40, x1: 420, y0: 0, y1: 120, z0: -120, z1: 120 }
const uTrap = s => {
  s.floor(-30, -100, 400, 100, 63, 'grass_block')
  s.fill(150, 63, -40, 160, 63, 40, 'lava'); s.fill(100, 63, -40, 160, 63, -35, 'lava'); s.fill(100, 63, 35, 160, 63, 40, 'lava')
}

test('remainingAlong(): the distance left along the route, plus how far off it the bot stands', () => {
  const pts = [{ x: 0, z: 0 }, { x: 100, z: 0 }, { x: 100, z: 100 }]
  assert.equal(route.remainingAlong(pts, { x: 0, z: 0 }), 200)
  assert.equal(route.remainingAlong(pts, { x: 50, z: 10 }), 160)
  assert.equal(route.remainingAlong(pts, { x: 100, z: 100 }), 0)
})

test('travel with a map: the U-trap detour (legs that take the bot further from the target) counts as progress, no failed legs', async context => {
  const r = await rig({ viewRadius: 64, bounds: big, pos: [120.5, 64, 0.5] }, uTrap)
  const m = await measure(r, { x: 300, z: 0 }, { map: r.sim.fakeMap() })
  report(context, 'U-trap, map', m)
  assert.ok(m.res.ok, JSON.stringify(m.res))
  assert.ok(!m.inLava)
  assert.equal(m.res.failures, 0, 'a leg along the planned detour is no failure')
  r.close()
})

test('travel without a map: from inside the U-trap it finds the way out and round, never into the lava', async context => {
  const r = await rig({ viewRadius: 64, bounds: big, pos: [120.5, 64, 0.5] }, uTrap)
  const m = await measure(r, { x: 300, z: 0 })
  report(context, 'U-trap, no map', m)
  assert.ok(!m.inLava)
  assert.ok(m.res.ok, JSON.stringify(m.res))
  r.close()
})

test('travel: frontier legs count against maxLegs', async context => {
  // the winding Nether-like corridor of test/nav.route.test.js: it takes several frontier legs
  const big2 = { x0: -40, x1: 300, y0: 0, y1: 120, z0: -120, z1: 120 }
  const r = await rig({ viewRadius: 48, bounds: big2, pos: [0.5, 64, 0.5] }, s => {
    const seg = (x0, z0, x1, z1) => { for (let x = Math.min(x0, x1); x <= Math.max(x0, x1); x++) for (let z = Math.min(z0, z1); z <= Math.max(z0, z1); z++) s.set(x, 63, z, 'netherrack') }
    s.fill(-30, 63, -100, 280, 63, 100, 'lava')
    seg(-5, -1, 90, 1); seg(88, -1, 90, 70); seg(88, 68, 180, 70); seg(178, 0, 180, 70); seg(178, -1, 240, 1)
    s.fill(-30, 68, -100, 280, 68, 100, 'netherrack')
    for (const [x0, z0, x1, z1] of [[-5, -1, 90, 1], [88, -1, 90, 70], [88, 68, 180, 70], [178, 0, 180, 70], [178, -1, 240, 1]]) s.fill(x0, 64, z0, x1, 67, z1, 'air')
  })
  const m = await measure(r, { x: 238, z: 0 }, { opts: { legLen: 40, maxLegs: 6 } })
  report(context, 'corridor, maxLegs 6', m)
  assert.equal(m.res.ok, false)
  assert.equal(m.res.err, 'too many legs')
  assert.ok(m.navCalls <= 6, `${m.navCalls} legs walked`)
  assert.ok(!m.inLava)
  r.close()
})
