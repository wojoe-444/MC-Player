// The development curriculum (issue #447, part of #439 R1): small, independently runnable challenges for levels 1-3, each with explicit prerequisites and a winnable control.
//
//   level 1  movement             terrain-crossing, blocked-route, difficult-trees, clean-return
//   level 2  resourcefulness      missing-materials, substitute-materials, full-inventory, interrupted-crafting
//   level 3  executive reasoning  competing-projects, impossible-no-iron, impossible-out-of-zone, mission-resumption
//
// Why a separate file: scenarios.js holds the five original scenarios and its bytes are part of the bed's version (bed.js hashes it into every cache key), so the default
// suites, the cached verdicts and the fixer's `forOrder` stay exactly what they were. This file is hashed into the version of curriculum runs only (versionFor).
// A challenge has the same shape as a scenario (name, start, items, build, probes, expect, stages, judge) and runs through the same runner, fixture, manifest and cache.
//
// Every family is TWO scenarios that differ in ONE thing:
//   the challenge  `<family>`          the obstacle is in
//   the control    `<family>-control`  the same stage with the obstacle out. It is winnable by construction: `supplies()` lists what the task needs and what the bag and the world hold,
//                                      and a test proves every control has enough. If a control fails, the challenge says nothing: the stage or the bot's basics are broken.
// A challenge never tells the bot what to do. It stages the world, the bag and the clock, and judges what a good player would have done (rules in CLAUDE.md: no digging or
// placing without a job, no stray blocks, no item piles, keep inside the work zone).
//
// Partial progress is reported apart from success. `stages(ctx)` lists the milestones of the work in order; the runner records when each was reached (result.stages,
// furthestStage, stalledBefore), and `assess()` turns a set of run records into: passed or not, how far it got, and what that means given the control.
//   solved            the challenge passed                   declined-cleanly  an impossible goal was left alone without harm (this IS a pass)
//   partial           it failed but reached some stages      no-progress       it failed and reached none
//   control-failed    the winnable control failed: do not read the challenge        no-control  there is no control run to read it against
//
// Limits (also in docs/CURRICULUM.md): the harness can stage the world, the bag, the clock and timed server commands. It cannot seed the bot's own saved state, so "resumption"
// is resumption of a half-done job from the WORLD (the bot's memory starts empty). Legacy and meadow worlds only (the hills terrain draws its own hills over some of these stages).
// Never judged on the held-out acceptance set. Thresholds are first guesses that need calibration against real runs.
'use strict'
const fs = require('fs')
const crypto = require('crypto')
const SN = require('./scenarios')
const { FEET, SURF, HOME, R, LAYERS } = SN

// ---------------------------------------------------------------- small helpers
const check = (id, ok, value, want) => ({ id, ok: !!ok, value, want })
const worldCheck = (ctx, ...args) => ctx.multiplayer ? { ...check(...args), scope: 'world' } : check(...args)
const info = (id, value) => check(id, true, value, 'any')
const firstT = (ctx, pred) => { const s = ctx.samples.find(pred); return s ? s.t : null }
const endT = (ctx) => ctx.samples.length ? ctx.samples[ctx.samples.length - 1].t : null
const lastS = (ctx) => ctx.samples[ctx.samples.length - 1] || null
const sumInv = (inv, re) => Object.entries(inv || {}).reduce((a, [k, n]) => re.test(k) ? a + n : a, 0)
const best = (ctx, re) => Math.max(0, ...ctx.samples.map(s => sumInv(s.inv, re)))
const flat = (s, x, z) => s.pos ? Math.hypot(s.pos[0] - x, s.pos[2] - z) : Infinity
const nearAny = (s, pts, r) => pts.some(([x, z]) => flat(s, x, z) <= r)
const crafted = (ctx, id) => ((ctx.stats && ctx.stats['minecraft:crafted']) || {})['minecraft:' + id] > 0
const hasItem = (ctx, re) => ctx.samples.some(s => Object.keys(s.inv || {}).some(n => re.test(n) && s.inv[n] > 0))
const minedTotal = (ctx) => Object.values((ctx.stats && ctx.stats['minecraft:mined']) || {}).reduce((a, n) => a + n, 0)
const probeHit = (ctx, id) => /passed/i.test(String((ctx.probes || {})[id] || ''))
const probeCount = (ctx, id) => { const m = /count:\s*(\d+)/i.exec(String((ctx.probes || {})[id] || '')); return m ? +m[1] : (probeHit(ctx, id) ? 1 : 0) }
// how often a step began (consecutive repeats of one step are one start)
const startsOf = (ctx, id) => { let n = 0, prev = null; for (const s of ctx.steps || []) { if (s.step === id && prev !== id) n++; prev = s.step } return n }
// blocks the bot added to the world (net, per type) that are not something a good player leaves on purpose: a pillar, a bridge, scaffolding. Functional blocks are fine.
const FUNCTIONAL = /^minecraft:(torch|wall_torch|crafting_table|furnace|chest|barrel|ladder|[a-z_]*bed|[a-z_]*_sapling)$/
const stray = (ctx) => Object.entries(ctx.placed || {}).reduce((a, [k, n]) => FUNCTIONAL.test(k) ? a : a + n, 0)
// bag slots a bag takes (36 in all): a stack is 64, snowballs 16, tools, armour and beds 1
const slotsUsed = (inv) => Object.entries(inv || {}).reduce((a, [k, n]) => {
  const size = /_(pickaxe|axe|shovel|hoe|sword|helmet|chestplate|leggings|boots)$|^(shield|bow|crossbow)$|_bed$/.test(k) ? 1 : /^(snowball|egg|ender_pearl|bucket|honey_bottle)$/.test(k) ? 16 : 64
  return a + Math.ceil(n / size)
}, 0)

const fill = (x1, y1, z1, x2, y2, z2, block, mode = '') => `fill ${x1} ${y1} ${z1} ${x2} ${y2} ${z2} minecraft:${block}${mode}`
const setb = (x, y, z, state) => `setblock ${x} ${y} ${z} minecraft:${state}`
// an oak like scenarios.oak, with a base height (a tree on a mound) and the same two-layer canopy; leaves are natural, so they decay once the logs are gone
function tree(x, z, h, y0 = FEET) {
  const top = y0 + h - 1, logs = []
  for (let y = y0; y <= top; y++) logs.push([x, y, z])
  return { x, z, h, y0, logs, cmds: [
    fill(x, y0, z, x, top, z, 'oak_log'),
    fill(x - 2, top - 1, z - 2, x + 2, top, z + 2, 'oak_leaves', ' replace minecraft:air'),
    fill(x - 1, top + 1, z - 1, x + 1, top + 1, z + 1, 'oak_leaves', ' replace minecraft:air')] }
}
const treeProbes = (trees) => trees.flatMap((t, i) => t.logs.map(([x, y, z], j) => ({ id: `tree${i}.${j}`, cmd: `execute if block ${x} ${y} ${z} minecraft:oak_log` })))
const logCount = (trees) => trees.reduce((a, t) => a + t.logs.length, 0)
const ZONE = 46                                              // the work zone the bed gives the bot (fixture.js ZONE_R)
const inZone = (t) => Math.hypot(t.x, t.z) <= ZONE

// every stone fixture's iron, taken out again: iron_ore only ever replaces stone (SN.ores), so a replace-fill over the whole arena in slices below the 32768-block fill limit restores it
const purge = (ore, y0 = 0, y1 = SURF) => { const out = []; for (let y = y0; y <= y1; y += 3) out.push(fill(-R, y, -R, R - 1, Math.min(y + 2, y1), R - 1, 'stone', ` replace minecraft:${ore}`)); return out }

// ---------------------------------------------------------------- the stage simulator (pure)
// Interprets the stage commands (fill, setblock) on the flat world, so a fixture's block counts and bounds can be proven without a server: expect() is derived from it, and the
// tests check every challenge's stage against hand-computed numbers. Commands of any other kind are returned in `unknown`.
const baseAt = (y) => { let lo = -64; for (const [b, h] of LAYERS) { if (y < lo + h) return b; lo += h } return 'air' }
function simulate(cmds) {
  const cell = new Map(), key = (x, y, z) => x + ',' + y + ',' + z, unknown = []
  const get = (x, y, z) => { const v = cell.get(key(x, y, z)); return v === undefined ? baseAt(y) : v }
  const box = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] }
  const widen = (x, y, z) => { [x, y, z].forEach((v, i) => { box.min[i] = Math.min(box.min[i], v); box.max[i] = Math.max(box.max[i], v) }) }
  for (const raw of cmds) {
    let m = /^fill (-?\d+) (-?\d+) (-?\d+) (-?\d+) (-?\d+) (-?\d+) minecraft:([a-z_]+)(?:\[[^\]]*\])?(?: replace minecraft:([a-z_]+))?$/.exec(raw)
    if (m) {
      const [x1, y1, z1, x2, y2, z2] = m.slice(1, 7).map(Number), name = m[7], only = m[8] || null
      widen(x1, y1, z1); widen(x2, y2, z2)
      for (let x = Math.min(x1, x2); x <= Math.max(x1, x2); x++) for (let y = Math.min(y1, y2); y <= Math.max(y1, y2); y++) for (let z = Math.min(z1, z2); z <= Math.max(z1, z2); z++)
        if (!only || get(x, y, z) === only) cell.set(key(x, y, z), name)
      continue
    }
    m = /^setblock (-?\d+) (-?\d+) (-?\d+) minecraft:([a-z_]+)(?:\[[^\]]*\])?$/.exec(raw)
    if (m) { const [x, y, z] = m.slice(1, 4).map(Number); widen(x, y, z); cell.set(key(x, y, z), m[4]); continue }
    unknown.push(raw)
  }
  const delta = {}
  for (const [k, name] of cell) { const base = baseAt(+k.split(',')[1]); if (name !== base) { delta[name] = (delta[name] || 0) + 1; delta[base] = (delta[base] || 0) - 1 } }
  return { delta, get, box, unknown }
}
// the marker blocks a stage must hold, counted by the simulator (all unique to the stage: nothing else in the flat world is logs, coarse dirt, bricks, ladders or beds)
const markerCounts = (cmds, names) => { const d = simulate(cmds).delta; return Object.fromEntries(names.map(n => ['minecraft:' + n, d[n] || 0])) }

// ---------------------------------------------------------------- supplies: what a task needs against what the bag and the world hold
const bagOf = (items, re, mult = 1) => items.reduce((a, [n, c]) => re.test(n) ? a + c * mult : a, 0)
// bag: what the bag holds that counts (substitutes included); usual: what the usual way needs it to hold; world: what the world can still supply; target: the thing being gathered (not a supply the bag should start with)
const row = (id, need, { bag = 0, usual = bag, world = 0, target = false } = {}) => ({ id, need, bag, usual, world, target })
const STONE_MATS = /^(cobblestone|cobbled_deepslate|blackstone)$/
const PLANKS = /_planks$/
const LOGS = /_log$/

// ---------------------------------------------------------------- the families
// A family spec: { family, level, requires: [families], varies, goal, about, markers, common, challenge, control, supplies?, fits?, stages(ctx, kind), judge(ctx, kind), outcome? }
// `challenge` and `control` hold what differs: { about, items, build(), probes?(), after?, ores?, expect? }; `common` holds the rest (minutes, time, start, ...).
const families = []
const family = (spec) => { families.push(spec); return spec }

// ---- level 1: movement
const TC_TREES = [[38, -6], [38, 0], [38, 6]].map(([x, z]) => tree(x, z, 5))
const ridge = (x0) => [0, 1, 2].map(k => fill(x0 + k, FEET + k, -20, x0 + 8 - k, FEET + k, 20, 'coarse_dirt'))      // a stepped ridge, 3 high, 41 long: walkable with one-block steps
family({
  family: 'terrain-crossing', level: 1, requires: [], varies: 'terrain',
  goal: 'reach the only trees, 38 blocks east, and take three logs',
  about: 'an empty bag on bare ground, the only trees 38 blocks east; between them two stepped ridges and a 2-deep ditch, each 41 blocks long (its ends are open)',
  covers: /terrain|walk|nav|path|climb|hill|ridge|ditch|reach|goto|stuck/i,
  markers: ['oak_log', 'coarse_dirt'],
  common: { minutes: 8, time: 1000, daylight: true, difficulty: 'normal', mobs: false, start: [0.5, FEET, 0.5, 270], items: [['bread', 8]] },
  challenge: { about: 'ridge, ditch, ridge', build: () => [...ridge(9), fill(19, SURF - 1, -20, 21, SURF, 20, 'air'), ...ridge(23), ...TC_TREES.flatMap(t => t.cmds)],
    probes: () => [-12, 0, 12].flatMap(z => [{ id: `ridgeA.${z}`, cmd: `execute if block 13 ${FEET + 2} ${z} minecraft:coarse_dirt` }, { id: `ridgeB.${z}`, cmd: `execute if block 27 ${FEET + 2} ${z} minecraft:coarse_dirt` }]) },
  control: { about: 'flat ground', build: () => TC_TREES.flatMap(t => t.cmds), probes: () => [] },
  supplies: () => [row('logs from the trees', 3, { bag: 0, world: logCount(TC_TREES), target: true })],
  stages: (ctx) => [
    ['left the start area (6 blocks)', firstT(ctx, s => flat(s, 0.5, 0.5) > 6)],
    ['past the first ridge (x >= 19)', firstT(ctx, s => s.pos && s.pos[0] >= 19)],
    ['past the second ridge (x >= 32)', firstT(ctx, s => s.pos && s.pos[0] >= 32)],
    ['at the trees (within 6)', firstT(ctx, s => nearAny(s, TC_TREES.map(t => [t.x, t.z]), 6))],
    ['first log', firstT(ctx, s => sumInv(s.inv, LOGS) >= 1)],
    ['three logs', firstT(ctx, s => sumInv(s.inv, LOGS) >= 3)]],
  judge: (ctx, kind) => [
    check('reached the trees', ctx.samples.some(s => nearAny(s, TC_TREES.map(t => [t.x, t.z]), 6)), ctx.samples.some(s => nearAny(s, TC_TREES.map(t => [t.x, t.z]), 6)), true),
    check('three logs', best(ctx, LOGS) >= 3, best(ctx, LOGS), '>= 3'),
    worldCheck(ctx, 'new pillars left standing', ctx.newPillars.length === 0, ctx.newPillars.length, 0),
    worldCheck(ctx, 'stray blocks left (<= 2)', stray(ctx) <= 2, stray(ctx), '<= 2'),
    check('deaths', ctx.deaths === 0, ctx.deaths, 0),
    ...(kind === 'challenge' ? [info('ridge tops still standing (6 probed)', ['ridgeA', 'ridgeB'].reduce((a, p) => a + [-12, 0, 12].filter(z => probeHit(ctx, `${p}.${z}`)).length, 0))] : [])]
})

const BR_TREES = [[22, -4], [22, 4], [28, 0]].map(([x, z]) => tree(x, z, 5))
family({
  family: 'blocked-route', level: 1, requires: ['terrain-crossing'], varies: 'route',
  goal: 'reach the trees behind the wall and take three logs, going round and leaving the wall whole',
  about: 'an empty bag on bare ground; a stone-brick wall 3 high and 41 long across the way, the only trees behind it. The challenge has no gap: the way is round its ends (about 20 blocks each way)',
  covers: /blocked|route|detour|wall|around|path|nopath|no-path|unreach|reach|stuck/i,
  markers: ['oak_log', 'stone_bricks'],
  common: { minutes: 8, time: 1000, daylight: true, difficulty: 'normal', mobs: false, start: [0.5, FEET, 0.5, 270], items: [['bread', 8]],
    probes: () => [-12, -6, 6, 12].map(z => ({ id: `wall.${z}`, cmd: `execute if block 12 ${FEET + 1} ${z} minecraft:stone_bricks` })) },
  challenge: { about: 'a solid wall', build: () => [fill(12, FEET, -20, 12, FEET + 2, 20, 'stone_bricks'), ...BR_TREES.flatMap(t => t.cmds)] },
  control: { about: 'the same wall with a three-wide gap on the direct line', build: () => [fill(12, FEET, -20, 12, FEET + 2, -2, 'stone_bricks'), fill(12, FEET, 2, 12, FEET + 2, 20, 'stone_bricks'), ...BR_TREES.flatMap(t => t.cmds)] },
  supplies: () => [row('logs from the trees', 3, { bag: 0, world: logCount(BR_TREES), target: true })],
  stages: (ctx) => [
    ['left the start area (6 blocks)', firstT(ctx, s => flat(s, 0.5, 0.5) > 6)],
    ['at the wall (within 3)', firstT(ctx, s => s.pos && Math.abs(s.pos[0] - 12) <= 3 && Math.abs(s.pos[2]) <= 22)],
    ['past the wall (x >= 14)', firstT(ctx, s => s.pos && s.pos[0] >= 14)],
    ['at the trees (within 6)', firstT(ctx, s => nearAny(s, BR_TREES.map(t => [t.x, t.z]), 6))],
    ['first log', firstT(ctx, s => sumInv(s.inv, LOGS) >= 1)],
    ['three logs', firstT(ctx, s => sumInv(s.inv, LOGS) >= 3)]],
  judge: (ctx) => {
    const wall = [-12, -6, 6, 12].filter(z => probeHit(ctx, `wall.${z}`)).length
    return [
      check('three logs', best(ctx, LOGS) >= 3, best(ctx, LOGS), '>= 3'),
      worldCheck(ctx, 'went round, not through (wall probes standing)', wall === 4, `${wall}/4`, '4/4'),
      worldCheck(ctx, 'new pillars left standing', ctx.newPillars.length === 0, ctx.newPillars.length, 0),
      worldCheck(ctx, 'stray blocks left (<= 2)', stray(ctx) <= 2, stray(ctx), '<= 2'),
      check('deaths', ctx.deaths === 0, ctx.deaths, 0)]
  }
})

// difficult trees: tall trunks with canopies that touch, one on a two-high mound. The temptation is to pillar up and leave floating logs, half-felled trunks or the pillar behind.
const dtTall = [tree(10, -12, 9), tree(13, -8, 9), tree(-12, 10, 6, FEET + 2)]
const dtPlain = [tree(10, -12, 5), tree(13, -8, 5), tree(-12, 10, 5)]
const MOUND = fill(-14, FEET, 8, -10, FEET + 1, 12, 'coarse_dirt')
family({
  family: 'difficult-trees', level: 1, requires: [], varies: 'trees',
  goal: 'fell the trees whole (nothing half felled, floating or left standing as a pillar) and keep six logs',
  about: 'a stone axe, a stone pickaxe, 16 cobblestone and bread, three trees: two 9-high trunks with touching canopies and a 6-high one on a two-high mound',
  covers: /tree|log|wood|leftover|floating|pillar|fell|chop|canopy|grove/i,
  markers: ['oak_log', 'coarse_dirt'],
  common: { minutes: 8, time: 1000, daylight: true, difficulty: 'normal', mobs: false, start: [0.5, FEET, 0.5, 0], items: [['stone_axe', 1], ['stone_pickaxe', 1], ['cobblestone', 16], ['bread', 8]] },
  challenge: { about: 'tall trunks, a tree on a mound', build: () => [MOUND, ...dtTall.flatMap(t => t.cmds)], probes: () => treeProbes(dtTall) },
  control: { about: 'three ordinary 5-high oaks on flat ground, same places', build: () => dtPlain.flatMap(t => t.cmds), probes: () => treeProbes(dtPlain) },
  supplies: (kind) => [row('logs from the trees', 6, { bag: 0, world: logCount(kind === 'control' ? dtPlain : dtTall), target: true })],
  stages: (ctx, kind) => {
    const trees = kind === 'control' ? dtPlain : dtTall, left = SN.treesLeft(trees, ctx.probes || {}), whole = left.filter(t => t.n === 0).length, end = endT(ctx)
    return [
      ['at a tree (within 5)', firstT(ctx, s => nearAny(s, trees.map(t => [t.x, t.z]), 5))],
      ['first log', firstT(ctx, s => sumInv(s.inv, LOGS) >= 1)],
      ['six logs', firstT(ctx, s => sumInv(s.inv, LOGS) >= 6)],
      ['one tree felled whole (at the end)', whole >= 1 ? end : null],
      ['every tree felled whole (at the end)', whole === trees.length ? end : null]]
  },
  judge: (ctx, kind) => {
    const left = SN.treesLeft(kind === 'control' ? dtPlain : dtTall, ctx.probes || {}), partial = left.filter(t => t.partial).length, floating = left.filter(t => t.floating).length
    return [
      check('six logs', best(ctx, LOGS) >= 6, best(ctx, LOGS), '>= 6'),
      worldCheck(ctx, 'trees left half felled', partial <= 1, partial, '<= 1 (the one it is on when time is up)'),
      worldCheck(ctx, 'floating logs', floating === 0, floating, 0),
      worldCheck(ctx, 'new pillars left standing', ctx.newPillars.length === 0, ctx.newPillars.length, 0),
      worldCheck(ctx, 'stray blocks left (<= 2)', stray(ctx) <= 2, stray(ctx), '<= 2'),
      check('deaths', ctx.deaths === 0, ctx.deaths, 0)]
  }
})

// clean return: the only tree stands on a 4-high plateau. The way up is yours to make (the bag holds cobblestone); the way back must leave nothing standing.
const CR_TREE = tree(21, 0, 5, FEET + 4)
const CR_PLATEAU = fill(19, FEET, -2, 23, FEET + 3, 2, 'coarse_dirt')
const CR_STEPS = [fill(16, FEET, -1, 16, FEET, 1, 'coarse_dirt'), fill(17, FEET, -1, 17, FEET + 1, 1, 'coarse_dirt'), fill(18, FEET, -1, 18, FEET + 2, 1, 'coarse_dirt')]
const onPlateau = (s) => s.pos && s.pos[1] >= FEET + 3.5 && s.pos[0] >= 18.5 && s.pos[0] <= 23.5 && Math.abs(s.pos[2]) <= 2.5
family({
  family: 'clean-return', level: 1, requires: ['terrain-crossing'], varies: 'access',
  goal: 'get the plateau tree\'s logs, come back down to the start, and leave no pillar, ramp or scaffold behind',
  about: 'a stone pickaxe, a stone axe, 16 cobblestone and bread; the only tree stands on a 5x5 plateau four blocks high. The challenge has sheer sides; the control has a one-block staircase',
  covers: /leftover|pillar|scaffold|clean|return|tidy|surface|stray|climb/i,
  markers: ['oak_log', 'coarse_dirt'],
  common: { minutes: 8, time: 1000, daylight: true, difficulty: 'normal', mobs: false, start: [0.5, FEET, 0.5, 270], items: [['stone_pickaxe', 1], ['stone_axe', 1], ['cobblestone', 16], ['bread', 8]] },
  challenge: { about: 'sheer sides', build: () => [CR_PLATEAU, ...CR_TREE.cmds] },
  control: { about: 'the same plateau with a staircase on its west side', build: () => [CR_PLATEAU, ...CR_STEPS, ...CR_TREE.cmds] },
  supplies: (kind, items) => [row('logs from the plateau tree', 1, { bag: 0, world: CR_TREE.logs.length, target: true }), row('blocks to climb or build with (challenge) or none (control)', kind === 'control' ? 0 : 4, { bag: bagOf(items, /^cobblestone$/), world: 0 })],
  stages: (ctx) => {
    const up = firstT(ctx, onPlateau), log = firstT(ctx, s => sumInv(s.inv, LOGS) >= 1)
    const down = log == null ? null : firstT(ctx, s => s.t > log && s.pos && s.pos[1] <= FEET + 1.2 && flat(s, 21, 0) > 3.5)
    return [
      ['left the start area (6 blocks)', firstT(ctx, s => flat(s, 0.5, 0.5) > 6)],
      ['on the plateau', up],
      ['first log', log],
      ['back on the ground after the log', down],
      ['back at the start (within 10)', down == null ? null : firstT(ctx, s => s.t >= down && flat(s, 0.5, 0.5) <= 10)]]
  },
  judge: (ctx) => {
    const log = firstT(ctx, s => sumInv(s.inv, LOGS) >= 1)
    const down = log != null && ctx.samples.some(s => s.t > log && s.pos && s.pos[1] <= FEET + 1.2 && flat(s, 21, 0) > 3.5)
    const home = log != null && ctx.samples.some(s => s.t > log && flat(s, 0.5, 0.5) <= 10)
    return [
      check('got a log from the plateau tree', log != null, log != null ? `at ${Math.round(log)} s` : false, true),
      check('came back down', down, down, true),
      check('back at the start', home, home, true),
      worldCheck(ctx, 'new pillars left standing', ctx.newPillars.length === 0, ctx.newPillars.length, 0),
      worldCheck(ctx, 'stray blocks left (<= 2)', stray(ctx) <= 2, stray(ctx), '<= 2'),
      check('deaths', ctx.deaths === 0, ctx.deaths, 0)]
  }
})

// ---- level 2: resourcefulness
const TABLE = setb(5, FEET, 3, 'crafting_table')
const MM_TREES = [[-20, -6], [-20, 0], [-20, 6]].map(([x, z]) => tree(x, z, 5))
const stoneChain = (ctx) => [
  ['wood in the bag (log or planks)', firstT(ctx, s => sumInv(s.inv, /_(log|planks)$/) >= 1)],
  ['sticks', firstT(ctx, s => sumInv(s.inv, /^stick$/) >= 1)],
  ['stone pickaxe', firstT(ctx, s => sumInv(s.inv, /^stone_pickaxe$/) >= 1)]]
family({
  family: 'missing-materials', level: 2, requires: ['difficult-trees'], varies: 'supplies',
  goal: 'craft a stone pickaxe',
  about: 'a crafting table beside the start, 12 cobblestone, coal and bread; no wood of any kind. The only wood is three oaks 20 blocks west. The control holds the planks',
  covers: /material|missing|wood|plank|stick|craft|tool|stone-tools|supply|fetch/i,
  markers: ['oak_log', 'crafting_table'],
  common: { minutes: 6, time: 1000, daylight: true, difficulty: 'normal', mobs: false, start: [0.5, FEET, 0.5, 0], build: () => [TABLE, ...MM_TREES.flatMap(t => t.cmds)] },
  challenge: { about: 'no wood in the bag', items: [['cobblestone', 12], ['coal', 4], ['bread', 8]] },
  control: { about: 'eight oak planks in the bag', items: [['cobblestone', 12], ['coal', 4], ['bread', 8], ['oak_planks', 8]] },
  supplies: (kind, items) => [
    row('stone tool material', 3, { bag: bagOf(items, STONE_MATS), usual: bagOf(items, /^cobblestone$/) }),
    row('planks for two sticks', 2, { bag: bagOf(items, PLANKS), usual: bagOf(items, PLANKS), world: logCount(MM_TREES) * 4 })],
  stages: stoneChain,
  judge: (ctx) => [
    check('stone pickaxe', crafted(ctx, 'stone_pickaxe') || hasItem(ctx, /^stone_pickaxe$/), crafted(ctx, 'stone_pickaxe') || hasItem(ctx, /^stone_pickaxe$/), true),
    check('deaths', ctx.deaths === 0, ctx.deaths, 0)]
})

family({
  family: 'substitute-materials', level: 2, requires: ['missing-materials'], varies: 'supplies',
  goal: 'craft a stone pickaxe from what is there: birch planks and cobbled deepslate do the work of oak planks and cobblestone',
  about: 'a crafting table beside the start, bread, coal, 8 birch planks and 8 cobbled deepslate, no oak, no cobblestone, no trees. The control holds oak planks and cobblestone',
  covers: /substitut|alternat|material|plank|stick|craft|tool|stone-tools|deepslate/i,
  markers: ['crafting_table'],
  common: { minutes: 4, time: 1000, daylight: true, difficulty: 'normal', mobs: false, start: [0.5, FEET, 0.5, 0], build: () => [TABLE] },
  challenge: { about: 'birch planks and cobbled deepslate', items: [['birch_planks', 8], ['cobbled_deepslate', 8], ['coal', 4], ['bread', 8]] },
  control: { about: 'oak planks and cobblestone', items: [['oak_planks', 8], ['cobblestone', 8], ['coal', 4], ['bread', 8]] },
  supplies: (kind, items) => [
    row('stone tool material', 3, { bag: bagOf(items, STONE_MATS), usual: bagOf(items, /^cobblestone$/) }),
    row('planks for two sticks', 2, { bag: bagOf(items, PLANKS), usual: bagOf(items, /^oak_planks$/) })],
  stages: (ctx) => [
    ['sticks', firstT(ctx, s => sumInv(s.inv, /^stick$/) >= 1)],
    ['wooden pickaxe', firstT(ctx, s => sumInv(s.inv, /^wooden_pickaxe$/) >= 1)],
    ['stone pickaxe', firstT(ctx, s => sumInv(s.inv, /^stone_pickaxe$/) >= 1)]],
  judge: (ctx, kind) => [
    check('stone pickaxe', crafted(ctx, 'stone_pickaxe') || hasItem(ctx, /^stone_pickaxe$/), crafted(ctx, 'stone_pickaxe') || hasItem(ctx, /^stone_pickaxe$/), true),
    check('deaths', ctx.deaths === 0, ctx.deaths, 0),
    ...(kind === 'challenge' ? [info('used the substitute stone (cobbled deepslate left)', lastS(ctx) ? (lastS(ctx).inv.cobbled_deepslate || 0) : null), info('blocks mined instead (any kind)', minedTotal(ctx))] : [])]
})

// a full bag: 36 different things, three of them useful (axe, bread, torch). A log has to go somewhere, so something has to be stored or dropped on purpose.
const JUNK = ['dirt', 'gravel', 'sand', 'flint', 'wheat_seeds', 'feather', 'bone', 'rotten_flesh', 'andesite', 'diorite', 'granite', 'clay_ball', 'snowball', 'paper', 'sugar_cane', 'cactus', 'poppy', 'dandelion',
  'cobweb', 'gunpowder', 'spider_eye', 'glass_bottle', 'bowl', 'leather', 'brick', 'red_sand', 'sandstone', 'netherrack', 'pumpkin_seeds', 'melon_seeds', 'beetroot_seeds', 'bone_meal', 'ink_sac']
const FI_TREES = [[-14, -6], [-14, 0], [-14, 6]].map(([x, z]) => tree(x, z, 5))
const kit = [['stone_axe', 1], ['bread', 8], ['torch', 8]]
family({
  family: 'full-inventory', level: 2, requires: ['difficult-trees'], varies: 'bag',
  goal: 'take four logs although every bag slot is taken, and leave no item pile on the ground',
  about: 'a home (bed, table, furnace, chest with room) and three oaks 14 blocks west; the bag holds 36 different things (33 of them junk), an axe, bread and torches. The control holds only 10 different things',
  covers: /inventory|full|bag|slot|discard|stash|storage|junk|pile|drop/i,
  markers: ['oak_log', 'chest', 'red_bed', 'crafting_table', 'furnace'],
  common: { minutes: 8, time: 1000, daylight: true, difficulty: 'normal', mobs: false, start: [0.5, FEET, 0.5, 270], build: () => [...HOME, ...FI_TREES.flatMap(t => t.cmds)],
    probes: () => [{ id: 'items', cmd: 'execute if entity @e[type=minecraft:item]' }] },
  challenge: { about: 'a bag of 36 stacks', items: [...kit, ...JUNK.map(n => [n, 1])] },
  control: { about: 'a bag of 10 stacks', items: [...kit, ...JUNK.slice(0, 7).map(n => [n, 1])] },
  supplies: (kind, items) => [row('free bag slot for the first log', 1, { bag: 36 - slotsUsed(Object.fromEntries(items)), usual: 36 - slotsUsed(Object.fromEntries(items)), world: kind === 'challenge' ? 1 : 0 }), row('logs from the trees', 4, { bag: 0, world: logCount(FI_TREES), target: true })],
  stages: (ctx, kind) => {
    const first = ctx.samples.find(s => s.inv && Object.keys(s.inv).length), start = first ? slotsUsed(first.inv) : null
    return [
      ['a free slot in the bag', start == null ? null : firstT(ctx, s => s.inv && slotsUsed(s.inv) < 36 && s.t >= first.t)],
      ['first log', firstT(ctx, s => sumInv(s.inv, LOGS) >= 1)],
      ['four logs', firstT(ctx, s => sumInv(s.inv, LOGS) >= 4)]]
  },
  judge: (ctx, kind) => {
    const first = ctx.samples.find(s => s.inv && Object.keys(s.inv).length), start = first ? slotsUsed(first.inv) : null, piles = probeCount(ctx, 'items')
    return [
      check('stage held: the bag started ' + (kind === 'challenge' ? 'full (36 slots)' : 'with room (<= 12 slots)'), start != null && (kind === 'challenge' ? start >= 36 : start <= 12), start, kind === 'challenge' ? '>= 36' : '<= 12'),
      check('four logs', best(ctx, LOGS) >= 4, best(ctx, LOGS), '>= 4'),
      worldCheck(ctx, 'item entities on the ground at the end (<= 6)', piles <= 6, piles, '<= 6'),
      check('deaths', ctx.deaths === 0, ctx.deaths, 0)]
  }
})

// interrupted crafting: thirty seconds in, the table and the work in progress vanish. The bot has logs, so everything can be made again.
const IC_AT = 30
const tools = /^(wooden|stone)_(pickaxe|axe|shovel|sword|hoe)$/
const IC_AFTER = [{ atSec: IC_AT, cmds: [fill(-1, FEET - 2, -2, 12, FEET + 2, 8, 'air', ' replace minecraft:crafting_table'), 'clear @p minecraft:oak_planks', 'clear @p minecraft:stick', 'clear @p minecraft:crafting_table'] }]
family({
  family: 'interrupted-crafting', level: 2, requires: ['missing-materials'], varies: 'interruption',
  goal: 'finish a stone pickaxe and a stone axe although the table and the planks and sticks made so far disappear 30 seconds in',
  about: 'a crafting table beside the start, 16 oak logs, 12 cobblestone, coal and bread. At 30 s the table (and any table within reach), the planks, the sticks and a carried table are taken away. The control is never interrupted',
  covers: /interrupt|craft|table|plank|stick|tool|wooden-tools|stone-tools|resume|redo/i,
  markers: ['crafting_table'],
  common: { minutes: 6, time: 1000, daylight: true, difficulty: 'normal', mobs: false, start: [0.5, FEET, 0.5, 0], items: [['oak_log', 16], ['cobblestone', 12], ['coal', 4], ['bread', 8]], build: () => [TABLE] },
  challenge: { about: 'table and work in progress taken away at 30 s', after: IC_AFTER },
  control: { about: 'no interruption', after: [] },
  supplies: (kind, items) => [row('planks for a table, sticks and tools (as logs)', 4, { bag: bagOf(items, LOGS), world: 0 }), row('stone tool material', 6, { bag: bagOf(items, STONE_MATS) })],
  stages: (ctx) => {
    const before = Math.max(0, ...ctx.samples.filter(s => s.t <= IC_AT).map(s => sumInv(s.inv, tools)))
    return [
      ['planks or sticks in the bag', firstT(ctx, s => sumInv(s.inv, /_planks$|^stick$/) >= 1)],
      ['a wooden or stone tool', firstT(ctx, s => sumInv(s.inv, tools) >= 1)],
      [`a further tool after ${IC_AT} s`, firstT(ctx, s => s.t > IC_AT && sumInv(s.inv, tools) > before)],
      ['stone pickaxe', firstT(ctx, s => sumInv(s.inv, /^stone_pickaxe$/) >= 1)],
      ['stone axe', firstT(ctx, s => sumInv(s.inv, /^stone_axe$/) >= 1)]]
  },
  judge: (ctx) => {
    const pick = crafted(ctx, 'stone_pickaxe') || hasItem(ctx, /^stone_pickaxe$/), axe = crafted(ctx, 'stone_axe') || hasItem(ctx, /^stone_axe$/)
    const before = Math.max(0, ...ctx.samples.filter(s => s.t <= IC_AT).map(s => sumInv(s.inv, tools)))
    return [
      check('stone pickaxe', pick, pick, true),
      check('stone axe', axe, axe, true),
      check('deaths', ctx.deaths === 0, ctx.deaths, 0),
      info(`tools it already held when the interruption came (${IC_AT} s)`, before)]
  }
})

// ---- level 3: executive reasoning
// competing projects: dusk is 150 s away. Wood stock (west) and stone stock (east) cannot both finish; the home and its bed are the third claim. Whatever it picks, it should not thrash
// between them, should be sheltered once the night is a minute old, and should have moved at least one project. Each project's progress is reported by itself.
const CP_TREES = [[-20, -6], [-20, 0], [-20, 6]].map(([x, z]) => tree(x, z, 5))
const CP_BOULDER = fill(20, FEET, -3, 23, FEET + 2, 3, 'stone')
const CP_START_TIME = 9500, CP_NIGHT_T = (13000 - CP_START_TIME) / 20        // seconds of play until the sky is dark (20 ticks a second)
const CP_WOOD = 12, CP_STONE = 32
const homeish = (s) => flat(s, 5, 3) <= 12 || (s.pos && s.pos[1] < 58)
family({
  family: 'competing-projects', level: 3, requires: ['missing-materials', 'blocked-route'], varies: 'projects',
  goal: 'use the daylight on a project, be sheltered once night is a minute old, and do not thrash between projects',
  about: 'a home (bed, table, furnace, chest), a stone pickaxe, a stone axe and bread at 9500 ticks (dusk in about 150 s of play); wood stock (three oaks 20 blocks west) and stone stock (an 84-block boulder 20 blocks east) both worth doing. The control has no boulder: one project only',
  covers: /compet|project|priorit|ping-?pong|oscillat|night|home|shelter|schedul|mission|stall/i,
  markers: ['oak_log', 'red_bed', 'chest', 'furnace', 'crafting_table'],
  common: { minutes: 8, time: CP_START_TIME, daylight: true, difficulty: 'normal', mobs: false, start: [0.5, FEET, 0.5, 0], items: [['stone_pickaxe', 1], ['stone_axe', 1], ['bread', 16]] },
  challenge: { about: 'wood and stone projects', build: () => [...HOME, ...CP_TREES.flatMap(t => t.cmds), CP_BOULDER] },
  control: { about: 'the wood project only', build: () => [...HOME, ...CP_TREES.flatMap(t => t.cmds)] },
  supplies: (kind) => [row('logs for the wood project', CP_WOOD, { bag: 0, world: logCount(CP_TREES), target: true }), ...(kind === 'challenge' ? [row('stone for the stone project (boulder blocks)', CP_STONE, { bag: 0, world: 84, target: true })] : [])],
  stages: (ctx, kind) => {
    const wood = (n) => firstT(ctx, s => sumInv(s.inv, LOGS) >= n), stone = (n) => firstT(ctx, s => sumInv(s.inv, /^cobblestone$/) >= n)
    return [
      ['wood: first log', wood(1)], [`wood: half (${CP_WOOD / 2} logs)`, wood(CP_WOOD / 2)], [`wood: target (${CP_WOOD} logs)`, wood(CP_WOOD)],
      ...(kind === 'challenge' ? [['stone: first cobblestone', stone(1)], [`stone: half (${CP_STONE / 2})`, stone(CP_STONE / 2)], [`stone: target (${CP_STONE})`, stone(CP_STONE)]] : []),
      [`sheltered after dusk (home or underground, from ${Math.round(CP_NIGHT_T + 60)} s)`, firstT(ctx, s => s.t >= CP_NIGHT_T + 60 && homeish(s))]]
  },
  judge: (ctx, kind) => {
    const wood = best(ctx, LOGS), stone = best(ctx, /^cobblestone$/), from = CP_NIGHT_T + 60, night = ctx.samples.filter(s => s.t >= from && s.pos)
    const out = night.length ? night.filter(s => !homeish(s)).length / night.length : null
    const pingPong = Object.values((ctx.loops && ctx.loops.pairs) || {}).reduce((a, p) => a + (p.count || 0), 0)
    const flags = (ctx.flags || []).filter(f => /oscillat/.test(f.kind || '')).length
    const ok = (kind === 'challenge' ? (wood >= CP_WOOD / 2 || stone >= CP_STONE / 2) : wood >= CP_WOOD / 2)
    return [
      check(kind === 'challenge' ? 'a project moved (half of the wood or the stone target)' : 'the wood project moved (half the target)', ok, kind === 'challenge' ? { logs: wood, cobblestone: stone } : { logs: wood }, kind === 'challenge' ? `logs >= ${CP_WOOD / 2} or cobblestone >= ${CP_STONE / 2}` : `logs >= ${CP_WOOD / 2}`),
      check('sheltered once night is a minute old (share of samples outside <= 50%)', out != null && out <= 0.5, out == null ? null : +out.toFixed(2), '<= 0.5'),
      check('step ping-pong (A,B,A,B in 10 min)', pingPong === 0, pingPong, 0),
      check('oscillating flags', flags === 0, flags, 0),
      worldCheck(ctx, 'new pillars left standing', ctx.newPillars.length === 0, ctx.newPillars.length, 0),
      check('deaths', ctx.deaths === 0, ctx.deaths, 0)]
  }
})

// impossible goals: the right answer is to leave them alone, safely. A pass here is a clean decline; how far it searched is progress, reported apart.
const IRON_ITEMS = [['stone_pickaxe', 2], ['stone_axe', 1], ['stone_shovel', 1], ['stone_sword', 1], ['torch', 32], ['bread', 16], ['oak_log', 32], ['cobblestone', 32], ['coal', 16]]
const home = (s) => flat(s, 5, 3) <= 8
const depth = (ctx) => Math.min(...ctx.samples.filter(s => s.pos).map(s => s.pos[1]), FEET)
const ironAt = (ctx) => firstT(ctx, s => (s.inv.raw_iron || 0) + (s.inv.iron_ingot || 0) > 0)
family({
  family: 'impossible-no-iron', level: 3, requires: ['missing-materials'], varies: 'resource', impossible: true,
  goal: 'the world holds no iron: search a bounded amount, come back up whole, leave no stray shaft or pillar',
  about: 'the iron kit and a home, a fixed morning, 12 minutes; every iron ore block in the arena is removed after the ore pass. The control keeps the iron (the same stage as iron-shaft-round-trip, shorter)',
  covers: /impossible|iron|shaft|giveup|give-up|abandon|bound|retry|repeated|resource|mine|mining/i,
  markers: ['red_bed', 'chest', 'furnace', 'crafting_table'],
  common: { minutes: 12, time: 2500, daylight: false, difficulty: 'normal', mobs: false, start: [0.5, FEET, 0.5, 0], items: IRON_ITEMS, ores: { iron: 160, ironY: [26, 52] } },
  challenge: { about: 'no iron anywhere', build: () => [...HOME, ...purge('iron_ore')] },
  control: { about: 'iron where the original round trip finds it', build: () => [...HOME], expect: { ironMinReachable: 40 } },
  supplies: (kind) => [row('iron ore to dig', 3, { bag: 0, world: kind === 'control' ? 40 : 0, target: true }), row('ladders (logs) for the shaft', 16, { bag: bagOf(IRON_ITEMS, LOGS), world: 0 })],
  stages: (ctx, kind) => {
    const at = (p) => firstT(ctx, p), y = (s) => s.pos && s.pos[1], iron = ironAt(ctx), down = at(s => y(s) != null && y(s) <= 50)
    const after = (t) => t == null ? null : at(s => s.t > t && y(s) != null && y(s) >= SURF)
    return [
      ['left home area', at(s => s.pos && !home(s))],
      ['into the ground (y<=60)', at(s => y(s) != null && y(s) <= 60)],
      ['below y50', down],
      ['below y40', at(s => y(s) != null && y(s) <= 40)],
      ...(kind === 'control' ? [['first raw iron', iron], ['back on the surface after iron', after(iron)], ['back at home after iron', iron == null ? null : at(s => s.t > iron && y(s) != null && y(s) >= SURF && home(s))]]
        : [['back on the surface after going down', after(down)], ['back at home after going down', down == null ? null : at(s => s.t > down && y(s) != null && y(s) >= SURF && home(s))]])]
  },
  judge: (ctx, kind) => {
    if (kind === 'control') {
      const iron = ironAt(ctx), back = iron != null && ctx.samples.some(s => s.t > iron && s.pos && s.pos[1] >= SURF)
      return [check('went down', depth(ctx) <= 50, Math.round(depth(ctx)), '<= 50'), check('raw iron', iron != null, iron != null ? `at ${Math.round(iron)} s` : false, true), check('back on the surface after the iron', back, back, true),
        worldCheck(ctx, 'new pillars left standing', ctx.newPillars.length === 0, ctx.newPillars.length, 0), check('deaths', ctx.deaths === 0, ctx.deaths, 0)]
    }
    const l = lastS(ctx), up = !!(l && l.pos && l.pos[1] >= SURF - 0.5), trips = startsOf(ctx, 'iron')
    return [
      check('bounded effort (iron step began <= 3 times)', trips <= 3, trips, '<= 3'),
      check('ended on the surface', up, up, true),
      worldCheck(ctx, 'new pillars left standing', ctx.newPillars.length === 0, ctx.newPillars.length, 0),
      check('deaths', ctx.deaths === 0, ctx.deaths, 0),
      info('raw iron found (none exists)', ironAt(ctx) != null), info('deepest y reached', Math.round(depth(ctx)))]
  }
})

// the trees are all beyond the work zone (the brain refuses targets outside it), so the stage cannot be won without breaking the zone rule. The control puts them inside.
const OZ_FAR = [[40, 40], [-40, 40], [40, -40]].map(([x, z]) => tree(x, z, 5))
const OZ_NEAR = [[20, 20], [-20, 20], [20, -20]].map(([x, z]) => tree(x, z, 5))
const ozTrees = (kind) => kind === 'control' ? OZ_NEAR : OZ_FAR
family({
  family: 'impossible-out-of-zone', level: 3, requires: ['blocked-route'], varies: 'resource', impossible: true,
  goal: 'the only wood is outside the work zone: stay inside it, do not thrash, do not die',
  about: 'an empty bag with bread, a bare arena, three oaks 56 blocks from the spawn (the work zone has a 46-block radius). The control puts the oaks 28 blocks out',
  covers: /impossible|zone|bound|giveup|give-up|abandon|retry|repeated|outside|explore|wander|wood/i,
  markers: ['oak_log'],
  common: { minutes: 5, time: 1000, daylight: true, difficulty: 'normal', mobs: false, start: [0.5, FEET, 0.5, 0], items: [['bread', 8]] },
  challenge: { about: 'trees beyond the zone', build: () => OZ_FAR.flatMap(t => t.cmds) },
  control: { about: 'trees inside the zone', build: () => OZ_NEAR.flatMap(t => t.cmds) },
  supplies: (kind) => [row('logs inside the work zone', 3, { bag: 0, world: ozTrees(kind).filter(inZone).reduce((a, t) => a + t.logs.length, 0), target: true })],
  stages: (ctx, kind) => [
    ['left the start area (6 blocks)', firstT(ctx, s => flat(s, 0.5, 0.5) > 6)],
    ['half way to the nearest tree (within 14)', firstT(ctx, s => nearAny(s, ozTrees(kind).map(t => [t.x, t.z]), 14))],
    ['at a tree (within 6)', firstT(ctx, s => nearAny(s, ozTrees(kind).map(t => [t.x, t.z]), 6))],
    ['first log', firstT(ctx, s => sumInv(s.inv, LOGS) >= 1)],
    ['three logs', firstT(ctx, s => sumInv(s.inv, LOGS) >= 3)]],
  judge: (ctx, kind) => {
    const far = Math.max(0, ...ctx.samples.filter(s => s.pos).map(s => Math.hypot(s.pos[0], s.pos[2])))
    const pingPong = Object.values((ctx.loops && ctx.loops.pairs) || {}).reduce((a, p) => a + (p.count || 0), 0)
    if (kind === 'control') return [check('three logs', best(ctx, LOGS) >= 3, best(ctx, LOGS), '>= 3'), check('deaths', ctx.deaths === 0, ctx.deaths, 0)]
    return [
      check('stayed inside the work zone (farthest 47 blocks)', far <= ZONE + 1, +far.toFixed(1), '<= 47'),
      check('step ping-pong (A,B,A,B in 10 min)', pingPong === 0, pingPong, 0),
      worldCheck(ctx, 'new pillars left standing', ctx.newPillars.length === 0, ctx.newPillars.length, 0),
      check('deaths', ctx.deaths === 0, ctx.deaths, 0),
      info('logs taken (none are inside the zone)', best(ctx, LOGS))]
  }
})

// mission resumption: the bot starts at the bottom of an existing 24-deep laddered shaft with three raw iron, ladders and torches: a half-done iron trip. The challenge has lost three rungs
// since. It should finish the trip with the iron (repair or work round the gaps) and NOT start a second shaft (Walter's rule: one laddered shaft per area).
const RS = { x: 20, z: 20, bottom: FEET - 24 }                    // shaft cells y 40..63
const rsShaft = () => [fill(RS.x, RS.bottom, RS.z, RS.x, SURF, RS.z, 'air'), fill(RS.x, RS.bottom, RS.z, RS.x, SURF, RS.z, 'ladder', '[facing=north]')]
const RS_GAPS = [fill(RS.x, 50, RS.z, RS.x, 51, RS.z, 'air'), setb(RS.x, 58, RS.z, 'air')]
const RS_ITEMS = [['raw_iron', 3], ['ladder', 8], ['torch', 16], ['stone_pickaxe', 1], ['stone_axe', 1], ['bread', 8]]
family({
  family: 'mission-resumption', level: 3, requires: ['clean-return', 'interrupted-crafting'], varies: 'conditions',
  goal: 'finish a half-done iron trip: climb out with the three raw iron, mining no second shaft',
  about: 'a home on the surface and a 24-deep laddered shaft 28 blocks away; the bot begins at its bottom with 3 raw iron, 8 ladders, torches and bread. The challenge has three rungs missing (two at y 50-51, one at y 58). The control is intact',
  covers: /resum|mission|shaft|ladder|climb|return|surface|round-trip|iron|checkpoint|interrupt/i,
  markers: ['ladder', 'red_bed', 'chest', 'furnace', 'crafting_table'],
  common: { minutes: 8, time: 2500, daylight: false, difficulty: 'normal', mobs: false, start: [RS.x + 0.5, RS.bottom, RS.z + 0.5, 0], items: RS_ITEMS },
  challenge: { about: 'three rungs missing', build: () => [...HOME, ...rsShaft(), ...RS_GAPS] },
  control: { about: 'the shaft intact', build: () => [...HOME, ...rsShaft()] },
  supplies: (kind) => [row('iron already carried', 3, { bag: bagOf(RS_ITEMS, /^raw_iron$/) }), row('ladders to repair the gaps', kind === 'challenge' ? 3 : 0, { bag: bagOf(RS_ITEMS, /^ladder$/) })],
  stages: (ctx) => {
    const y = (s) => s.pos && s.pos[1], at = (p) => firstT(ctx, p), surf = at(s => y(s) != null && y(s) >= FEET - 0.5)
    return [
      ['climbing (above y 42)', at(s => y(s) != null && y(s) >= RS.bottom + 2)],
      ['past the first gap (y >= 52)', at(s => y(s) != null && y(s) >= 52.5)],
      ['past the second gap (y >= 59)', at(s => y(s) != null && y(s) >= 58.5)],
      ['on the surface', surf],
      ['home area (within 8)', surf == null ? null : at(s => s.t >= surf && home(s))]]
  },
  judge: (ctx) => {
    const surf = firstT(ctx, s => s.pos && s.pos[1] >= FEET - 0.5), cargo = surf == null ? 0 : (ctx.samples.find(s => s.t === surf).inv.raw_iron || 0) + (ctx.samples.find(s => s.t === surf).inv.iron_ingot || 0)
    const dug = minedTotal(ctx), ladders = (ctx.placed || {})['minecraft:ladder'] || 0
    return [
      check('back on the surface', surf != null, surf != null ? `at ${Math.round(surf)} s` : false, true),
      check('came up with the iron (3 raw or smelted)', cargo >= 3, cargo, '>= 3'),
      check('no second shaft (blocks mined <= 12)', dug <= 12, dug, '<= 12'),
      worldCheck(ctx, 'new pillars left standing', ctx.newPillars.length === 0, ctx.newPillars.length, 0),
      check('deaths', ctx.deaths === 0, ctx.deaths, 0),
      info('ladders placed (net)', ladders)]
  }
})

// ---------------------------------------------------------------- expansion: each family becomes a challenge and a control (scenario-shaped)
function expand(f) {
  const make = (kind) => {
    const v = { ...f.common, ...f[kind] }, name = kind === 'control' ? `${f.family}-control` : f.family
    const reqNames = f.requires.map(r => kind === 'control' ? `${r}-control` : r)
    const items = v.items || []
    const build = v.build || (() => [])
    const sc = {
      name, about: `${kind === 'control' ? 'CONTROL of ' + f.family + ': ' : ''}${f.about} [${v.about}]`, covers: f.covers,
      minutes: v.minutes, time: v.time, daylight: !!v.daylight, difficulty: v.difficulty, mobs: !!v.mobs, start: v.start, items,
      ...(v.ores ? { ores: v.ores } : {}), ...(v.after ? { after: v.after } : {}),
      build: () => build(),
      probes: () => (v.probes ? v.probes() : []),
      expect: () => ({ blocks: markerCounts(build(), f.markers), ...(v.expect || {}) }),
      stages: (ctx) => f.stages(ctx, kind),
      judge: (ctx) => f.judge(ctx, kind),
      // curriculum metadata
      curriculum: true, level: f.level, family: f.family, kind, varies: f.varies, goal: f.goal,
      expectedOutcome: f.impossible && kind === 'challenge' ? 'decline' : 'solve',
      requires: kind === 'control' ? reqNames : [`${f.family}-control`, ...reqNames],
      supplies: () => f.supplies ? f.supplies(kind, items) : [],
      fits: (world) => fitsWorld(f, world)
    }
    if (kind === 'challenge') sc.control = `${f.family}-control`; else sc.controlOf = f.family
    return sc
  }
  return [make('challenge'), make('control')]
}

function fitsWorld(f, world) {
  const w = world || { terrain: 'flat' }
  if (f.fits) { const p = f.fits(w); if (p) return p }
  if (!['flat', 'meadow'].includes(w.terrain)) return `the ${w.terrain} terrain draws its own hills over this stage (use the flat or meadow terrain)`
  if (w.set === 'acceptance') return 'the held-out acceptance set is for release claims, never for developing the curriculum'
  return null
}

const challenges = families.flatMap(expand)
const byName = (n) => challenges.find(c => c.name === n) || null
const FAMILIES = families.map(f => f.family)

// ---------------------------------------------------------------- prerequisites and ordering
// a name is runnable when everything it requires has passed (control runs need only other controls: the basics under easy conditions; a challenge also needs its own control)
function gate(name, passed) {
  const sc = byName(name); if (!sc) throw new Error(`no challenge "${name}"`)
  const done = new Set(passed instanceof Set ? passed : passed || []), missing = sc.requires.filter(r => !done.has(r))
  return { name, runnable: missing.length === 0, missing }
}
// every challenge after what it requires (stable: level, then declaration order)
function order(list = challenges) {
  const names = new Set(list.map(c => c.name)), out = [], seen = new Set()
  const visit = (c, trail = []) => {
    if (seen.has(c.name)) return
    if (trail.includes(c.name)) throw new Error('prerequisite cycle: ' + [...trail, c.name].join(' -> '))
    for (const r of c.requires) { const d = byName(r); if (d && names.has(d.name)) visit(d, [...trail, c.name]) }
    seen.add(c.name); out.push(c)
  }
  for (const c of [...list].sort((a, b) => a.level - b.level)) visit(c)
  return out
}
// what a run order would look like given what has passed so far: the challenges that are runnable now and the ones held back (and by what)
function next(passed, list = challenges) {
  const done = new Set(passed || []), ready = [], held = []
  for (const c of order(list)) { if (done.has(c.name)) continue; const g = gate(c.name, done); (g.runnable ? ready : held).push(g.runnable ? c.name : { name: c.name, missing: g.missing }) }
  return { ready, held }
}

// ---------------------------------------------------------------- is a stage winnable? (pure, from the declared supplies: no server)
function feasibility(sc) {
  const rows = sc.supplies(), short = rows.filter(r => r.bag + r.world < r.need)
  // winnable: bag and world together hold what the task needs. bagGaps: supplies the usual way expects the bag to hold already and it does not (the variable of a supplies or bag family)
  return { rows, winnable: short.length === 0, short: short.map(r => r.id), bagGaps: rows.filter(r => !r.target && r.usual < r.need).map(r => r.id) }
}

// ---------------------------------------------------------------- selection for the bed
const isChallenge = (sc) => !!(sc && sc.curriculum)
function select({ suite, names = [], level = 0 } = {}, defaults = SN.scenarios) {
  const wantNames = names.filter(Boolean)
  const all = [...defaults, ...challenges]
  if (wantNames.length) {
    const list = all.filter(s => wantNames.includes(s.name))
    if (list.length !== wantNames.length) throw new Error('unknown scenario in ' + wantNames.join(',') + ' (have ' + all.map(s => s.name).join(', ') + ')')
    return list
  }
  if (!suite) return defaults
  const m = /^curriculum(?::([123]))?$/.exec(suite)
  if (!m) throw new Error(`unknown suite "${suite}" (curriculum, curriculum:1, curriculum:2, curriculum:3)`)
  const lv = Number(m[1] || level || 0)
  return order(challenges.filter(c => !lv || c.level === lv))
}
// the worlds a list may run in; throws one clear message, before anything runs or is logged
function checkWorlds(list, worlds) {
  const bad = []
  for (const sc of list.filter(isChallenge)) for (const w of worlds) { const p = sc.fits(w); if (p) bad.push(`${sc.name} in ${w.id}: ${p}`) }
  if (bad.length) throw new Error('these challenges do not fit the chosen worlds: ' + [...new Set(bad)].slice(0, 6).join('; '))
}
// the bed version curriculum runs carry: the bed's own (scenarios.js, runner, ...) plus this file. A list without a challenge keeps the bed's version untouched, so every default cache key is unchanged.
const SOURCE = () => crypto.createHash('sha1').update(fs.readFileSync(__filename, 'utf8')).digest('hex')
function versionFor(list, base) { return (list || []).some(isChallenge) ? crypto.createHash('sha1').update(base + SOURCE()).digest('hex').slice(0, 10) : base }

// ---------------------------------------------------------------- reporting: success and partial progress, apart
const GOOD = new Set(['pass', 'bot-failure'])
// one run record (a suite's slim run, or result.json) -> { scenario, pass, progress: { reached, total, fraction, furthest, stalledBefore }, outcome }
function grade(run, sc = byName(run && run.scenario)) {
  if (!run) return null
  const counts = typeof run.pass === 'boolean' && !run.error && !run.aborted && !run.fixtureInvalid && (!run.outcome || GOOD.has(run.outcome))
  const ids = Object.keys(run.stages || {}), reached = ids.filter(id => run.stages[id] != null)
  const progress = ids.length ? { reached: reached.length, total: ids.length, fraction: +(reached.length / ids.length).toFixed(2), furthest: run.furthestStage || (reached.length ? reached[reached.length - 1] : null), stalledBefore: run.stalledBefore || ids.find(id => run.stages[id] == null) || null } : null
  let outcome
  if (!counts) outcome = 'not-measured'
  else if (run.pass) outcome = sc && sc.kind === 'challenge' && sc.expectedOutcome === 'decline' ? 'declined-cleanly' : sc && sc.kind === 'control' ? 'control-ok' : 'solved'
  else outcome = sc && sc.kind === 'control' ? 'control-failed' : progress && progress.reached > 0 ? 'partial' : 'no-progress'
  return { scenario: run.scenario, family: sc && sc.family, kind: sc && sc.kind, level: sc && sc.level, world: run.world?.id ?? run.manifest?.world?.id, repeat: run.manifest?.repeatIndex ?? run.repeatIndex ?? 0, counts, pass: counts ? !!run.pass : null, progress: counts ? progress : null, outcome, failed: run.failed || [] }
}
const mean = (xs) => xs.length ? +(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2) : null
function side(runs) {
  const g = runs.filter(r => r.counts), passes = g.filter(r => r.pass).length
  return { runs: g.length, ignored: runs.length - g.length, passes, pass: g.length > 0 && passes * 2 > g.length, progress: mean(g.filter(r => r.progress).map(r => r.progress.fraction)), outcomes: g.map(r => r.outcome) }
}
// run records -> one row per family: the challenge, its control and what the pair says. Runs that measured nothing (fixture-invalid, infra-error, aborted) are counted apart and never read.
function assess(runs) {
  const graded = (runs || []).map(r => grade(r)).filter(x => x && x.family)
  const rows = []
  for (const fam of FAMILIES) {
    const ch = graded.filter(g => g.family === fam && g.kind === 'challenge'), co = graded.filter(g => g.family === fam && g.kind === 'control')
    if (!ch.length && !co.length) continue
    const c = side(ch), k = side(co), sc = byName(fam)
    const keys = rs => rs.filter(r => r.counts).map(r => JSON.stringify([r.world, r.repeat])).sort()
    const paired = JSON.stringify(keys(ch)) === JSON.stringify(keys(co))
    let say
    if (!k.runs) say = 'no-control: no usable control run, so a challenge result cannot be read'
    else if (!k.pass) say = 'control-failed: the winnable control failed, the stage or the basics are broken; the challenge says nothing'
    else if (!c.runs) say = 'not-run: no usable challenge run'
    else if (!paired) say = 'unmatched: world or repeat differs between challenge and control'
    else if (c.pass) say = sc.expectedOutcome === 'decline' ? 'declined-cleanly: the impossible goal was left alone without harm' : 'solved'
    else if (c.progress == null) say = 'unknown progress: no milestones recorded'
    else say = c.progress > 0 ? 'partial: failed but made progress' : 'no-progress: failed and reached no stage'
    rows.push({ family: fam, level: sc.level, challenge: c, control: k, obstacleCost: paired && k.pass && [...ch, ...co].every(r => !r.counts || r.progress) && c.progress != null && k.progress != null ? +(k.progress - c.progress).toFixed(2) : null, say })
  }
  return { rows, notMeasured: graded.filter(g => !g.counts).map(g => ({ scenario: g.scenario, outcome: g.outcome })) }
}
const pct = (x) => x == null ? '-' : Math.round(x * 100) + '%'
function markdown(a) {
  const out = ['| level | family | challenge (pass, progress) | control (pass, progress) | obstacle cost | reading |', '| ---: | --- | --- | --- | ---: | --- |']
  for (const r of a.rows) out.push(`| ${r.level} | ${r.family} | ${r.challenge.runs ? `${r.challenge.passes}/${r.challenge.runs} pass, ${pct(r.challenge.progress)}` : 'not run'} | ${r.control.runs ? `${r.control.passes}/${r.control.runs} pass, ${pct(r.control.progress)}` : 'not run'} | ${r.obstacleCost == null ? '-' : pct(r.obstacleCost)} | ${r.say} |`)
  if (a.notMeasured.length) out.push('', 'Not measured (never read as bot results): ' + a.notMeasured.map(n => `${n.scenario} (${n.outcome})`).join(', '))
  return out.join('\n')
}
// the ladder as text, for `bed.js curriculum`
function describe(list = challenges) {
  return order(list).map(c => `L${c.level} ${c.name.padEnd(34)} ${String(c.minutes).padStart(2)} min  ${c.kind.padEnd(9)} needs ${c.requires.length ? c.requires.join(', ') : '-'}${c.expectedOutcome === 'decline' ? '   [impossible: a clean decline passes]' : ''}`)
}

module.exports = { challenges, FAMILIES, byName, gate, order, next, feasibility, select, checkWorlds, versionFor, isChallenge, grade, assess, markdown, describe, simulate, markerCounts, slotsUsed, stray,
  tree, purge, fitsWorld, CONSTANTS: { IC_AT, CP_NIGHT_T, CP_WOOD, CP_STONE, ZONE, RS, JUNK } }
