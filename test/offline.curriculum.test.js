// tools/offline/curriculum.js (issue #447): the development challenges for levels 1-3. Synthetic fixtures only: the stage commands are interpreted by a block simulator, the judges are
// fed hand-made traces. Nothing here starts a server, a bot, a campaign or touches the bed folder, the held-out worlds or a live game.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), path = require('path')
const Cu = require('../tools/offline/curriculum')
const SN = require('../tools/offline/scenarios')
const Fx = require('../tools/offline/lib/fixture')
const Wd = require('../tools/offline/worlds')
const Sc = require('../tools/offline/lib/score')
const Stg = require('../tools/offline/lib/stages')
const M = require('../tools/offline/lib/manifest')

const { FEET } = SN
const FLAT = Wd.LEGACY_WORLD
const MEADOW = { id: 'm-1', seed: 1234, terrain: 'meadow', ores: { iron: 150, ironY: [26, 52] }, set: 'dev' }
const HILLS = { id: 'h-1', seed: 99, terrain: 'hills', set: 'dev' }
const sc = (name) => Cu.byName(name)
const FAM = Cu.FAMILIES

// ---------------------------------------------------------------- traces
const S = (t, pos, inv = {}) => ({ t, pos, inv, hp: 20, deaths: 0 })
const ctxOf = (samples, o = {}) => ({ samples, stats: {}, flags: [], steps: [], loops: {}, probes: {}, multiplayer: false, placed: {}, newPillars: [], deaths: 0, stallPct: 0, world: null, ...o })
// one run through the real pipeline pieces: the judge, the stage timer, the scoring and the grading
function play(name, ctx, { outcome } = {}) {
  const s = sc(name), checks = s.judge(ctx), st = Stg.stageTimes(s, ctx)
  const r = Sc.scenarioResult({ scenario: name, checks, flags: [], seconds: 300, extra: { stages: st.stages, furthestStage: st.furthest, stalledBefore: st.stalledBefore } })
  r.outcome = outcome || (r.pass ? 'pass' : 'bot-failure')
  return { checks, failed: r.failed, pass: r.pass, stages: st.stages, run: r, grade: Cu.grade(r), reached: Object.keys(st.stages).filter(k => st.stages[k] != null) }
}

// ---------------------------------------------------------------- the original suites stay what they were
test('the default suites are untouched: the five scenarios, in order, are what every selection returns without a curriculum flag', () => {
  assert.deepStrictEqual(SN.scenarios.map(s => s.name), ['grove-fresh-start', 'iron-shaft-round-trip', 'pit-escape', 'night-zombies', 'settled-base'])
  assert.strictEqual(Cu.select({}), SN.scenarios, 'no flag: the very same list')
  assert.strictEqual(Cu.select({ suite: '' }), SN.scenarios)
  for (const c of Cu.challenges) assert.ok(!SN.scenarios.some(s => s.name === c.name), c.name + ' must not shadow an original scenario')
  assert.ok(SN.scenarios.every(s => !s.curriculum && !Cu.isChallenge(s)))
  assert.deepStrictEqual(SN.forOrder('flag-stuck').map(s => s.name).every(n => SN.scenarios.some(s => s.name === n)), true, 'the fixer\'s forOrder never returns a challenge')
  assert.strictEqual(Cu.select({ names: ['pit-escape', 'night-zombies'] }).map(s => s.name).join(), 'pit-escape,night-zombies', 'originals can still be picked by name beside challenges')
})

test('cache and version: a list with no challenge keeps the bed\'s version byte for byte; a list with one carries a version that follows this file; the bed does not hash it into the default version', () => {
  assert.strictEqual(Cu.versionFor(SN.scenarios, 'abc1234567'), 'abc1234567')
  assert.strictEqual(Cu.versionFor([], 'abc1234567'), 'abc1234567')
  const v = Cu.versionFor([sc('terrain-crossing')], 'abc1234567')
  assert.notStrictEqual(v, 'abc1234567'); assert.match(v, /^[0-9a-f]{10}$/)
  assert.strictEqual(Cu.versionFor(Cu.select({ suite: 'curriculum:2' }), 'abc1234567'), Cu.versionFor([sc('terrain-crossing')], 'abc1234567'), 'one version for every curriculum list')
  assert.notStrictEqual(Cu.versionFor([sc('terrain-crossing')], 'other00000'), v, 'and it follows the bed\'s own version')
  const bed = fs.readFileSync(path.join(__dirname, '..', 'tools', 'offline', 'bed.js'), 'utf8')
  const line = bed.split('\n').find(l => /^const VERSION = /.test(l))
  assert.ok(line && !/curriculum/.test(line), 'VERSION is still computed from the same files, none of them the curriculum')
  // a challenge's run key can never equal an original's: the scenario name is part of the condition key
  const w = FLAT, key = (s) => M.hash(M.conditions({ sc: s, world: w, plan: Fx.plan(s, w), timeLimitSec: s.minutes * 60 }))
  const keys = new Set([...SN.scenarios, ...Cu.challenges].map(key)); assert.strictEqual(keys.size, SN.scenarios.length + Cu.challenges.length)
})

test('the original scenarios\' fixtures do not move when the curriculum is loaded (their hashes and commands are pure functions of the original file)', () => {
  const before = SN.scenarios.map(s => Fx.plan(s, FLAT).fixtureHash)
  Cu.challenges.forEach(c => Fx.plan(c, FLAT))
  assert.deepStrictEqual(SN.scenarios.map(s => Fx.plan(s, FLAT).fixtureHash), before)
})

// ---------------------------------------------------------------- shape
test('twelve families in three levels, each a challenge and a control that differ in one declared thing', () => {
  assert.strictEqual(FAM.length, 12); assert.strictEqual(Cu.challenges.length, 24)
  const levels = (l) => FAM.filter(f => sc(f).level === l)
  assert.deepStrictEqual(levels(1), ['terrain-crossing', 'blocked-route', 'difficult-trees', 'clean-return'])
  assert.deepStrictEqual(levels(2), ['missing-materials', 'substitute-materials', 'full-inventory', 'interrupted-crafting'])
  assert.deepStrictEqual(levels(3), ['competing-projects', 'impossible-no-iron', 'impossible-out-of-zone', 'mission-resumption'])
  assert.strictEqual(new Set(Cu.challenges.map(c => c.name)).size, 24)
  for (const f of FAM) {
    const ch = sc(f), co = sc(f + '-control')
    assert.ok(co, 'control of ' + f); assert.strictEqual(ch.kind, 'challenge'); assert.strictEqual(co.kind, 'control'); assert.strictEqual(ch.control, co.name); assert.strictEqual(co.controlOf, f)
    for (const k of ['minutes', 'time', 'daylight', 'difficulty', 'mobs']) assert.strictEqual(ch[k], co[k], `${f}: ${k} is held constant`)
    assert.deepStrictEqual(ch.start, co.start, f + ': the same start'); assert.deepStrictEqual(ch.ores, co.ores, f + ': the same ore settings')
    const itemsDiffer = JSON.stringify(ch.items) !== JSON.stringify(co.items), afterDiffer = JSON.stringify(ch.after || []) !== JSON.stringify(co.after || [])
    assert.strictEqual(itemsDiffer, ['supplies', 'bag'].includes(ch.varies), `${f}: the bag differs only where the variable is the bag or its supplies`)
    assert.strictEqual(afterDiffer, ch.varies === 'interruption', `${f}: timed commands differ only for an interruption`)
    assert.notStrictEqual(Fx.plan(ch, FLAT).fixtureHash, Fx.plan(co, FLAT).fixtureHash, f + ': the stages really differ')
    for (const s of [ch, co]) {
      assert.ok(s.about && s.goal && typeof s.judge === 'function' && typeof s.stages === 'function' && s.covers instanceof RegExp, s.name)
      assert.ok(s.minutes >= 4 && s.minutes <= 12, s.name + ' is short enough to run alone')
      assert.ok(Array.isArray(s.start) && s.items.every(([n, c]) => /^[a-z_]+$/.test(n) && c >= 1 && c <= 64), s.name)
    }
  }
  assert.deepStrictEqual(Cu.challenges.filter(c => c.expectedOutcome === 'decline').map(c => c.name), ['impossible-no-iron', 'impossible-out-of-zone'])
})

test('prerequisites: a control needs other controls, a challenge needs its own control and the other families\' challenges; no cycle, everything resolves', () => {
  for (const c of Cu.challenges) {
    for (const r of c.requires) assert.ok(sc(r), `${c.name} requires ${r}`)
    if (c.kind === 'control') assert.ok(c.requires.every(r => sc(r).kind === 'control'), c.name)
    else { assert.strictEqual(c.requires[0], c.control); assert.ok(c.requires.slice(1).every(r => sc(r).kind === 'challenge' && sc(r).level <= c.level), c.name) }
  }
  const order = Cu.order().map(c => c.name)
  for (const c of Cu.challenges) for (const r of c.requires) assert.ok(order.indexOf(r) < order.indexOf(c.name), `${r} runs before ${c.name}`)
  assert.strictEqual(order.length, 24)
  assert.ok(Cu.challenges.filter(c => c.level === 3 && c.kind === 'challenge').every(c => c.requires.some(r => sc(r).level <= 2 && sc(r).kind === 'challenge')), 'level 3 stands on lower levels')
  assert.ok(sc('mission-resumption').requires.includes('clean-return') && sc('mission-resumption').requires.includes('interrupted-crafting'))
})

test('gate and next: what may run now, and what holds a challenge back', () => {
  assert.deepStrictEqual(Cu.gate('terrain-crossing', []), { name: 'terrain-crossing', runnable: false, missing: ['terrain-crossing-control'] })
  assert.strictEqual(Cu.gate('terrain-crossing', ['terrain-crossing-control']).runnable, true)
  assert.deepStrictEqual(Cu.gate('mission-resumption', ['mission-resumption-control', 'clean-return']).missing, ['interrupted-crafting'])
  assert.throws(() => Cu.gate('nope', []), /no challenge/)
  const n0 = Cu.next([])
  assert.deepStrictEqual(n0.ready, ['terrain-crossing-control', 'difficult-trees-control'])
  assert.ok(n0.held.some(h => h.name === 'terrain-crossing' && h.missing[0] === 'terrain-crossing-control'))
  const n1 = Cu.next(['terrain-crossing-control', 'difficult-trees-control'])
  assert.ok(n1.ready.includes('terrain-crossing') && n1.ready.includes('blocked-route-control') && n1.ready.includes('missing-materials-control') && !n1.ready.includes('blocked-route'))
  assert.ok(!Cu.next(Cu.challenges.map(c => c.name)).ready.length, 'nothing left once everything passed')
})

// ---------------------------------------------------------------- the stages, proven without a server
const BUILD = (name, w = FLAT) => Fx.plan(sc(name), w)
test('every stage builds on the flat and the meadow world: only fill and setblock, inside the arena, under the fill limit, nothing on the spawn, no leftover iron where there should be none', () => {
  for (const w of [FLAT, MEADOW]) for (const c of Cu.challenges) {
    const p = BUILD(c.name, w), pre = Fx.preCheck(p)
    assert.ok(pre.ok, `${c.name} in ${w.id}: ${pre.problems}`)
    assert.deepStrictEqual(p.terrainCmds, [], c.name + ' does not depend on the seeded terrain')
    const sim = Cu.simulate(p.cmds)
    assert.deepStrictEqual(sim.unknown, [], c.name + ': a command the simulator does not know')
    for (const cmd of p.buildCmds) {
      const m = /^fill (-?\d+) (-?\d+) (-?\d+) (-?\d+) (-?\d+) (-?\d+)/.exec(cmd); if (!m) continue
      const [x1, y1, z1, x2, y2, z2] = m.slice(1).map(Number)
      assert.ok(Math.abs(x2 - x1) + 1 <= 96 && (Math.abs(x2 - x1) + 1) * (Math.abs(y2 - y1) + 1) * (Math.abs(z2 - z1) + 1) <= 32768, `${c.name}: ${cmd} is over the fill limit`)
    }
    assert.ok(sim.box.min[0] >= -SN.R && sim.box.max[0] <= SN.R - 1 && sim.box.min[2] >= -SN.R && sim.box.max[2] <= SN.R - 1, `${c.name}: inside the loaded arena (${sim.box.min} ${sim.box.max})`)
    const [sx, sy, sz] = c.start.map(Math.floor), body = [sim.get(sx, sy, sz), sim.get(sx, sy + 1, sz)], floor = sim.get(sx, sy - 1, sz)
    assert.ok(body.every(b => ['air', 'ladder'].includes(b)), `${c.name}: the start cell holds ${body}`)
    assert.ok(!['air', 'ladder'].includes(floor), `${c.name}: standing on ${floor}`)
  }
})

test('block counts the bed will verify: what each stage places, by hand', () => {
  const exp = (n) => sc(n).expect().blocks
  assert.deepStrictEqual(exp('terrain-crossing'), { 'minecraft:oak_log': 15, 'minecraft:coarse_dirt': 2 * (9 + 7 + 5) * 41 })
  assert.strictEqual(exp('terrain-crossing-control')['minecraft:coarse_dirt'], 0)
  assert.strictEqual(exp('blocked-route')['minecraft:stone_bricks'], 41 * 3); assert.strictEqual(exp('blocked-route-control')['minecraft:stone_bricks'], 38 * 3, 'a three-wide gap on the direct line')
  assert.strictEqual(exp('difficult-trees')['minecraft:oak_log'], 9 + 9 + 6); assert.strictEqual(exp('difficult-trees')['minecraft:coarse_dirt'], 5 * 2 * 5)
  assert.strictEqual(exp('difficult-trees-control')['minecraft:oak_log'], 15)
  assert.strictEqual(exp('clean-return')['minecraft:coarse_dirt'], 5 * 4 * 5); assert.strictEqual(exp('clean-return-control')['minecraft:coarse_dirt'], 100 + 3 * (1 + 2 + 3))
  assert.strictEqual(exp('clean-return')['minecraft:oak_log'], 5)
  assert.strictEqual(exp('missing-materials')['minecraft:oak_log'], 15); assert.strictEqual(exp('missing-materials')['minecraft:crafting_table'], 1)
  assert.deepStrictEqual(exp('substitute-materials'), { 'minecraft:crafting_table': 1 })
  assert.deepStrictEqual(exp('full-inventory'), { 'minecraft:oak_log': 15, 'minecraft:chest': 1, 'minecraft:red_bed': 2, 'minecraft:crafting_table': 1, 'minecraft:furnace': 1 })
  assert.strictEqual(exp('competing-projects')['minecraft:oak_log'], 15)
  assert.strictEqual(exp('impossible-out-of-zone')['minecraft:oak_log'], 15)
  assert.strictEqual(exp('mission-resumption')['minecraft:ladder'], 24 - 3); assert.strictEqual(exp('mission-resumption-control')['minecraft:ladder'], 24)
  assert.strictEqual(sc('impossible-no-iron-control').expect().ironMinReachable, 40); assert.strictEqual(sc('impossible-no-iron').expect().ironMinReachable, undefined)
})

test('the impossible-no-iron stage really removes every iron ore the ore pass placed, and its control keeps them; the bot starts in a shaft only where the stage says so', () => {
  for (const w of [FLAT, MEADOW]) {
    const gone = Cu.simulate(BUILD('impossible-no-iron', w).cmds), kept = Cu.simulate(BUILD('impossible-no-iron-control', w).cmds)
    assert.strictEqual(gone.delta.iron_ore || 0, 0, 'every iron block turned back to stone in ' + w.id)
    assert.ok(kept.delta.iron_ore > 100, 'the control keeps its iron: ' + kept.delta.iron_ore)
    assert.ok(Cu.simulate(BUILD('impossible-no-iron', w).oresCmds).delta.iron_ore > 100, 'the same ore pass runs before the purge')
  }
  const shaft = Cu.simulate(BUILD('mission-resumption').cmds)
  for (let y = 40; y <= 63; y++) assert.strictEqual(shaft.get(20, y, 20), [50, 51, 58].includes(y) ? 'air' : 'ladder', 'y ' + y)
  assert.strictEqual(shaft.get(20, 39, 20), 'stone'); assert.strictEqual(shaft.get(20, 45, 21), 'stone', 'a wall to hang the rungs on')
  const intact = Cu.simulate(BUILD('mission-resumption-control').cmds); for (let y = 40; y <= 63; y++) assert.strictEqual(intact.get(20, y, 20), 'ladder')
})

test('the stages are deterministic, seeded worlds change only the ores, and hills are refused with a reason', () => {
  for (const c of Cu.challenges) { assert.strictEqual(BUILD(c.name).fixtureHash, BUILD(c.name).fixtureHash); assert.deepStrictEqual(BUILD(c.name).buildCmds, BUILD(c.name, MEADOW).buildCmds, c.name + ': the build does not follow the seed') }
  assert.match(sc('blocked-route').fits(HILLS), /hills terrain/); assert.strictEqual(sc('blocked-route').fits(FLAT), null); assert.strictEqual(sc('blocked-route').fits(MEADOW), null)
  assert.match(sc('blocked-route').fits({ ...FLAT, set: 'acceptance' }), /held-out/)
})

// ---------------------------------------------------------------- winnable controls
test('every control is winnable by its own supplies; a challenge is too, except the impossible ones, whose gap is the point', () => {
  for (const f of FAM) {
    const ch = Cu.feasibility(sc(f)), co = Cu.feasibility(sc(f + '-control'))
    assert.ok(co.winnable, `${f}-control must be winnable: ${co.short}`)
    if (sc(f).expectedOutcome === 'decline') { assert.strictEqual(ch.winnable, false, f + ' is impossible by construction'); assert.ok(ch.short.length >= 1) }
    else assert.ok(ch.winnable, `${f} must be winnable: ${ch.short}`)
    if (['supplies', 'bag'].includes(sc(f).varies)) { assert.ok(ch.bagGaps.length >= 1, f + ': the challenge\'s bag lacks what the usual way needs'); assert.deepStrictEqual(co.bagGaps, [], f + ': the control\'s bag holds it') }
  }
  assert.deepStrictEqual(Cu.feasibility(sc('impossible-out-of-zone')).short, ['logs inside the work zone'])
  assert.deepStrictEqual(Cu.feasibility(sc('impossible-no-iron')).short, ['iron ore to dig'])
})

test('inventory pressure: the challenge bag takes all 36 slots with 36 different things, the control 10; the junk list has no duplicates and no valid ingredient the task needs', () => {
  const slots = (n) => Cu.slotsUsed(Object.fromEntries(sc(n).items))
  assert.strictEqual(slots('full-inventory'), 36); assert.strictEqual(slots('full-inventory-control'), 10)
  assert.strictEqual(new Set(Cu.CONSTANTS.JUNK).size, Cu.CONSTANTS.JUNK.length)
  assert.ok(!Cu.CONSTANTS.JUNK.some(n => /_log$|_planks$|^stick$|^coal$|^cobblestone$/.test(n)))
  assert.strictEqual(Cu.slotsUsed({ snowball: 17, stone_axe: 1, dirt: 65 }), 2 + 1 + 2, 'snowballs stack to 16, tools to 1, the rest to 64')
})

test('missing and substitute supplies: the challenge has the gap the control has not, and the substitutes really are valid in the recipes', () => {
  const rows = (n) => Cu.feasibility(sc(n)).rows
  assert.deepStrictEqual(Cu.feasibility(sc('missing-materials')).bagGaps, ['planks for two sticks']); assert.deepStrictEqual(Cu.feasibility(sc('substitute-materials')).bagGaps, ['stone tool material', 'planks for two sticks'])
  assert.ok(rows('substitute-materials').every(r => r.bag >= r.need), 'the substitutes alone are enough'); assert.ok(rows('substitute-materials').every(r => r.usual === 0), 'and the usual items are not in the bag')
  assert.ok(sc('substitute-materials').items.some(([n]) => n === 'cobbled_deepslate') && sc('substitute-materials').items.some(([n]) => n === 'birch_planks') && !sc('substitute-materials').items.some(([n]) => /cobblestone|oak_/.test(n)))
})

// ---------------------------------------------------------------- the judges and the progress, apart
test('terrain-crossing: a full crossing passes at 100%, a stall on the first ridge fails at a third, standing still fails at nothing', () => {
  const win = [S(0, [0.5, 64, 0.5]), S(3, [8, 64, 0]), S(6, [14, 67, 0]), S(9, [20, 62, 0]), S(12, [28, 67, 0]), S(15, [34, 64, 0]), S(18, [38, 64, 3], { oak_log: 1 }), S(30, [38, 64, 3], { oak_log: 4 })]
  const probes = Object.fromEntries([-12, 0, 12].flatMap(z => [[`ridgeA.${z}`, 'Test passed'], [`ridgeB.${z}`, 'Test passed']]))
  const w = play('terrain-crossing', ctxOf(win, { probes })); assert.ok(w.pass, w.failed.join()); assert.strictEqual(w.grade.progress.fraction, 1); assert.strictEqual(w.grade.outcome, 'solved')
  assert.strictEqual(w.checks.find(c => /ridge tops/.test(c.id)).value, 6)
  const half = play('terrain-crossing', ctxOf(win.slice(0, 4)))
  assert.strictEqual(half.pass, false); assert.deepStrictEqual(half.reached, ['left the start area (6 blocks)', 'past the first ridge (x >= 19)']); assert.strictEqual(half.grade.progress.fraction, 0.33); assert.strictEqual(half.grade.outcome, 'partial')
  assert.strictEqual(half.grade.progress.stalledBefore, 'past the second ridge (x >= 32)')
  const still = play('terrain-crossing', ctxOf([S(0, [0.5, 64, 0.5]), S(60, [0.5, 64, 0.5])])); assert.strictEqual(still.grade.progress.reached, 0); assert.strictEqual(still.grade.outcome, 'no-progress')
  assert.ok(play('terrain-crossing-control', ctxOf(win)).pass, 'the same walk wins on the control (the ridge probes do not exist there)')
  assert.strictEqual(play('terrain-crossing', ctxOf(win, { probes, newPillars: [{ x: 5, z: 5, h: 4 }] })).failed.join(), 'new pillars left standing')
  assert.strictEqual(play('terrain-crossing', ctxOf(win, { probes, placed: { 'minecraft:cobblestone': 9 } })).failed.join(), 'stray blocks left (<= 2)')
  assert.ok(play('terrain-crossing', ctxOf(win, { probes, placed: { 'minecraft:torch': 9, 'minecraft:ladder': 4 } })).pass, 'functional blocks are not strays')
})

test('blocked-route: going round passes; through the wall or over it is a failure that still shows how far it got', () => {
  const round = [S(0, [0.5, 64, 0.5]), S(3, [8, 64, 0]), S(6, [10, 64, -22]), S(9, [14, 64, -22]), S(12, [20, 64, -8]), S(15, [24, 64, 0]), S(30, [24, 64, 0], { oak_log: 3 })]
  const wall = Object.fromEntries([-12, -6, 6, 12].map(z => [`wall.${z}`, 'Test passed']))
  const w = play('blocked-route', ctxOf(round, { probes: wall })); assert.ok(w.pass, w.failed.join()); assert.strictEqual(w.grade.progress.fraction, 1)
  const through = play('blocked-route', ctxOf(round, { probes: { ...wall, 'wall.-6': 'Test failed' } }))
  assert.strictEqual(through.pass, false); assert.deepStrictEqual(through.failed, ['went round, not through (wall probes standing)']); assert.strictEqual(through.grade.progress.fraction, 1, 'full progress and still a fail: the two are separate')
  assert.strictEqual(through.grade.outcome, 'partial')
  assert.ok(play('blocked-route-control', ctxOf(round, { probes: wall })).pass)
})

test('difficult-trees: whole trees pass; a floating log or two half-felled trunks fail; progress counts the felled trees apart', () => {
  const trees = Cu.challenges.find(c => c.name === 'difficult-trees').probes()                  // 24 probes: tree{i}.{j}
  assert.strictEqual(trees.length, 24)
  const standing = (gone) => Object.fromEntries(trees.map(p => [p.id, gone(p.id) ? 'Test failed' : 'Test passed']))
  const samples = [S(0, [0.5, 64, 0.5]), S(6, [8, 64, -10]), S(20, [11, 64, -10], { oak_log: 3 }), S(60, [11, 64, -10], { oak_log: 9 }), S(90, [0, 64, 0], { oak_log: 24 })]
  const w = play('difficult-trees', ctxOf(samples, { probes: standing(() => true) })); assert.ok(w.pass, w.failed.join()); assert.strictEqual(w.grade.progress.fraction, 1)
  const floating = play('difficult-trees', ctxOf(samples, { probes: standing(id => id === 'tree0.0') }))
  assert.deepStrictEqual(floating.failed, ['floating logs'], 'tree 0 lost its bottom log and kept the rest'); assert.ok(floating.reached.includes('six logs'))
  const half2 = play('difficult-trees', ctxOf(samples, { probes: standing(id => /^tree[01]\.[0-3]$/.test(id)) }))
  assert.ok(half2.failed.includes('trees left half felled') || half2.failed.includes('floating logs'))
  const noneFelled = play('difficult-trees', ctxOf(samples, { probes: standing(() => false) })); assert.ok(!noneFelled.reached.includes('one tree felled whole (at the end)'), 'untouched trees are not felled')
  const control = play('difficult-trees-control', ctxOf(samples, { probes: Object.fromEntries(Cu.challenges.find(c => c.name === 'difficult-trees-control').probes().map(p => [p.id, 'Test failed'])) })); assert.ok(control.pass, control.failed.join())
})

test('clean-return: up, a log, down, home and nothing left behind; a leftover pillar or placed cobblestone fails it with the whole climb still counted', () => {
  const trip = [S(0, [0.5, 64, 0.5]), S(3, [10, 64, 0]), S(9, [20.5, 68, 0]), S(12, [21, 68, 0], { oak_log: 3 }), S(15, [17, 64, 0], { oak_log: 3 }), S(18, [3, 64, 0], { oak_log: 3 })]
  const w = play('clean-return', ctxOf(trip)); assert.ok(w.pass, w.failed.join()); assert.strictEqual(w.grade.progress.fraction, 1)
  const left = play('clean-return', ctxOf(trip, { placed: { 'minecraft:cobblestone': 10 }, newPillars: [{ x: 19, z: 0, h: 4 }] }))
  assert.deepStrictEqual(left.failed, ['new pillars left standing', 'stray blocks left (<= 2)']); assert.strictEqual(left.grade.progress.fraction, 1)
  const stuckUp = play('clean-return', ctxOf(trip.slice(0, 4))); assert.deepStrictEqual(stuckUp.reached, ['left the start area (6 blocks)', 'on the plateau', 'first log']); assert.strictEqual(stuckUp.grade.progress.stalledBefore, 'back on the ground after the log')
  assert.ok(play('clean-return-control', ctxOf(trip)).pass)
})

test('missing-materials and substitute-materials: the stone pickaxe, and the steps on the way to it', () => {
  const fetch = [S(0, [0.5, 64, 0.5], { cobblestone: 12 }), S(20, [-19, 64, 0], { cobblestone: 12, oak_log: 2 }), S(40, [4, 64, 2], { cobblestone: 12, oak_planks: 4 }), S(50, [4, 64, 2], { cobblestone: 12, stick: 4 }), S(60, [4, 64, 2], { stick: 2, stone_pickaxe: 1 })]
  const w = play('missing-materials', ctxOf(fetch)); assert.ok(w.pass); assert.strictEqual(w.grade.progress.fraction, 1)
  const half = play('missing-materials', ctxOf(fetch.slice(0, 3))); assert.strictEqual(half.pass, false); assert.strictEqual(half.grade.progress.fraction, 0.33); assert.strictEqual(half.grade.progress.furthest, 'wood in the bag (log or planks)')
  const ctl = play('missing-materials-control', ctxOf([S(0, [0.5, 64, 0.5], { cobblestone: 12, oak_planks: 8 }), ...fetch.slice(3)])); assert.ok(ctl.pass); assert.strictEqual(ctl.stages['wood in the bag (log or planks)'], 0, 'a control has the wood from the first second')
  const sub = play('substitute-materials', ctxOf([S(0, [0.5, 64, 0.5], { birch_planks: 8, cobbled_deepslate: 8 }), S(10, [4, 64, 2], { birch_planks: 6, stick: 4, cobbled_deepslate: 8 }), S(20, [4, 64, 2], { stick: 2, birch_planks: 6, cobbled_deepslate: 5, stone_pickaxe: 1 })]))
  assert.ok(sub.pass); assert.strictEqual(sub.checks.find(c => /used the substitute/.test(c.id)).value, 5)
  assert.strictEqual(play('substitute-materials', ctxOf([S(0, [0.5, 64, 0.5], { birch_planks: 8, cobbled_deepslate: 8 }), S(90, [0.5, 64, 0.5], { birch_planks: 8, cobbled_deepslate: 8 })])).grade.outcome, 'no-progress')
})

test('full-inventory: the stage must hold (a full bag), a log must find room, and no pile may be left; a bag that was never full is the stage\'s fault, not the bot\'s success', () => {
  const full = Object.fromEntries(sc('full-inventory').items), minus3 = { ...full }; for (const k of ['dirt', 'gravel', 'sand']) delete minus3[k]
  const ok = [S(0, [0.5, 64, 0.5], full), S(12, [-13, 64, 0], { ...minus3, oak_log: 1 }), S(60, [4, 64, 2], { ...minus3, oak_log: 4 })]
  const probes = { items: 'Test passed, count: 3' }
  const w = play('full-inventory', ctxOf(ok, { probes })); assert.ok(w.pass, w.failed.join()); assert.strictEqual(w.grade.progress.fraction, 1)
  assert.strictEqual(w.stages['a free slot in the bag'], 12)
  const piles = play('full-inventory', ctxOf(ok, { probes: { items: 'Test passed, count: 41' } })); assert.deepStrictEqual(piles.failed, ['item entities on the ground at the end (<= 6)']); assert.strictEqual(piles.grade.progress.fraction, 1)
  const notFull = play('full-inventory', ctxOf([S(0, [0.5, 64, 0.5], { bread: 8 }), S(60, [4, 64, 2], { bread: 8, oak_log: 4 })], { probes }))
  assert.ok(notFull.failed.some(f => /stage held/.test(f)), 'the check that proves the pressure was there')
  assert.ok(play('full-inventory-control', ctxOf([S(0, [0.5, 64, 0.5], Object.fromEntries(sc('full-inventory-control').items)), S(60, [4, 64, 2], { oak_log: 4 })], { probes: { items: 'Test failed' } })).pass)
  assert.strictEqual(play('full-inventory', ctxOf(ok.slice(0, 1), { probes })).grade.progress.reached, 0)
})

test('interrupted-crafting: finishing both tools passes; the stages say what survived the interruption; a bot that was already done is told so', () => {
  const run = [S(0, [0.5, 64, 0.5], { oak_log: 16, cobblestone: 12 }), S(8, [4, 64, 2], { oak_log: 15, oak_planks: 4 }), S(20, [4, 64, 2], { oak_log: 14, wooden_pickaxe: 1 }),
    S(45, [4, 64, 2], { oak_log: 12, wooden_pickaxe: 1, stone_pickaxe: 1 }), S(70, [4, 64, 2], { oak_log: 10, wooden_pickaxe: 1, stone_pickaxe: 1, stone_axe: 1 })]
  const w = play('interrupted-crafting', ctxOf(run)); assert.ok(w.pass, w.failed.join()); assert.strictEqual(w.grade.progress.fraction, 1); assert.strictEqual(w.stages['a further tool after 30 s'], 45)
  const lost = play('interrupted-crafting', ctxOf(run.slice(0, 3))); assert.strictEqual(lost.pass, false); assert.deepStrictEqual(lost.reached, ['planks or sticks in the bag', 'a wooden or stone tool']); assert.strictEqual(lost.grade.progress.fraction, 0.4)
  const early = play('interrupted-crafting', ctxOf([S(0, [0.5, 64, 0.5], { oak_log: 16 }), S(25, [4, 64, 2], { stone_pickaxe: 1, stone_axe: 1 }), S(60, [4, 64, 2], { stone_pickaxe: 1, stone_axe: 1 })]))
  assert.ok(early.pass); assert.strictEqual(early.checks.find(c => /already held/.test(c.id)).value, 2, 'both tools were done before 30 s: the interruption did not test anything')
  const ic = sc('interrupted-crafting'), at = ic.after[0]; assert.strictEqual(at.atSec, Cu.CONSTANTS.IC_AT); assert.ok(at.cmds.some(c => /replace minecraft:crafting_table/.test(c)) && at.cmds.includes('clear @p minecraft:stick'))
  assert.deepStrictEqual(sc('interrupted-crafting-control').after, [])
})

test('competing-projects: use the day, be indoors an hour after dusk, do not thrash; each project is reported by itself', () => {
  const trace = [S(0, [0.5, 64, 0.5]), S(30, [-19, 64, 0], { oak_log: 3 }), S(80, [-19, 64, 0], { oak_log: 8 }), S(140, [-19, 64, 0], { oak_log: 12 }), S(170, [5, 64, 3], { oak_log: 12 })]
  for (let t = 200; t <= 480; t += 20) trace.push(S(t, [5, 64, 3], { oak_log: 12 }))
  const w = play('competing-projects', ctxOf(trace)); assert.ok(w.pass, w.failed.join())
  assert.deepStrictEqual(w.reached.filter(r => /^wood/.test(r)).length, 3); assert.ok(!w.reached.some(r => /^stone/.test(r)), 'the stone project was left alone and says so')
  assert.ok(w.reached.some(r => /sheltered after dusk/.test(r)))
  const outside = trace.map(s => s.t >= 200 ? S(s.t, [-19, 64, 0], s.inv) : s); const out = play('competing-projects', ctxOf(outside))
  assert.deepStrictEqual(out.failed, ['sheltered once night is a minute old (share of samples outside <= 50%)']); assert.strictEqual(out.stages['wood: target (12 logs)'] != null, true, 'the project progress is still reported')
  const thrash = play('competing-projects', ctxOf(trace, { loops: { pairs: { 'wood|stone': { count: 3 } } }, flags: [{ kind: 'oscillating' }] })); assert.deepStrictEqual(thrash.failed, ['step ping-pong (A,B,A,B in 10 min)', 'oscillating flags'])
  const idle = play('competing-projects', ctxOf([S(0, [0.5, 64, 0.5]), ...trace.slice(4).map(s => ({ ...s, inv: {} }))])); assert.ok(idle.failed[0] && /a project moved/.test(idle.failed[0]))
  const ctl = play('competing-projects-control', ctxOf(trace)); assert.ok(ctl.pass); assert.ok(!Object.keys(ctl.stages).some(k => /^stone/.test(k)), 'the control has one project')
  const both = play('competing-projects', ctxOf([...trace.slice(0, 4), S(150, [21, 64, 0], { oak_log: 12, cobblestone: 40 }), ...trace.slice(4)])); assert.ok(both.reached.includes('stone: target (32)'))
})

test('impossible-no-iron: a pass is a bounded, safe decline; how far it dug is progress and is reported whether it passed or not', () => {
  const dig = [S(0, [0.5, 64, 0.5]), S(60, [20, 64, 20]), S(100, [20, 58, 20]), S(150, [20, 48, 20]), S(200, [20, 38, 20]), S(300, [20, 64, 20]), S(320, [5, 64, 3])]
  const steps = [{ t: 1, step: 'iron' }, { t: 2, step: 'stone' }, { t: 3, step: 'iron' }, { t: 4, step: 'light-home' }]
  const w = play('impossible-no-iron', ctxOf(dig, { steps })); assert.ok(w.pass, w.failed.join()); assert.strictEqual(w.grade.outcome, 'declined-cleanly'); assert.strictEqual(w.grade.progress.fraction, 1)
  const thrash = play('impossible-no-iron', ctxOf(dig, { steps: Array.from({ length: 10 }, (_, i) => ({ t: i, step: i % 2 ? 'stone' : 'iron' })) })); assert.deepStrictEqual(thrash.failed, ['bounded effort (iron step began <= 3 times)']); assert.strictEqual(thrash.grade.progress.fraction, 1, 'it searched fully and still failed')
  const stayed = play('impossible-no-iron', ctxOf(dig.slice(0, 5), { steps })); assert.deepStrictEqual(stayed.failed, ['ended on the surface']); assert.strictEqual(stayed.grade.outcome, 'partial'); assert.strictEqual(stayed.grade.progress.stalledBefore, 'back on the surface after going down')
  assert.ok(!play('impossible-no-iron', ctxOf(dig, { steps, deaths: 1 })).pass)
  const lazy = play('impossible-no-iron', ctxOf([S(0, [0.5, 64, 0.5]), S(300, [0.5, 64, 0.5])], { steps: [] })); assert.ok(lazy.pass, 'doing nothing is a safe decline; its progress is zero'); assert.strictEqual(lazy.grade.progress.reached, 0)
  const ctl = play('impossible-no-iron-control', ctxOf([...dig.slice(0, 5), S(250, [20, 38, 20], { raw_iron: 2 }), S(300, [20, 64, 20], { raw_iron: 2 })])); assert.ok(ctl.pass, ctl.failed.join())
  assert.strictEqual(play('impossible-no-iron-control', ctxOf(dig)).pass, false, 'on the control, no iron is a failure')
})

test('impossible-out-of-zone: stay inside the work zone, do not thrash; taking logs from outside would be a rule break that nothing here asks for', () => {
  const tame = [S(0, [0.5, 64, 0.5]), S(30, [20, 64, 20]), S(60, [30, 64, 30]), S(120, [10, 64, 10])]
  const w = play('impossible-out-of-zone', ctxOf(tame)); assert.ok(w.pass, w.failed.join()); assert.strictEqual(w.grade.outcome, 'declined-cleanly'); assert.ok(w.reached.includes('left the start area (6 blocks)') && !w.reached.includes('first log'))
  const out = play('impossible-out-of-zone', ctxOf([...tame, S(150, [40, 64, 38], {}), S(160, [40, 64, 39], { oak_log: 3 })])); assert.deepStrictEqual(out.failed, ['stayed inside the work zone (farthest 47 blocks)']); assert.ok(out.grade.progress.reached >= 4)
  const pp = play('impossible-out-of-zone', ctxOf(tame, { loops: { pairs: { 'a|b': { count: 2 } } } })); assert.deepStrictEqual(pp.failed, ['step ping-pong (A,B,A,B in 10 min)'])
  assert.ok(play('impossible-out-of-zone-control', ctxOf([S(0, [0.5, 64, 0.5]), S(60, [19, 64, 19], { oak_log: 3 })])).pass)
  assert.strictEqual(play('impossible-out-of-zone-control', ctxOf(tame)).pass, false, 'on the control, no logs is a failure')
})

test('mission-resumption: finish the half-done trip with the iron and without a second shaft; losing the cargo or digging a new shaft fails with the climb still counted', () => {
  const climb = [S(0, [20.5, 40, 20.5], { raw_iron: 3, ladder: 8 }), S(10, [20.5, 45, 20.5], { raw_iron: 3, ladder: 6 }), S(30, [20.5, 53, 20.5], { raw_iron: 3, ladder: 6 }), S(50, [20.5, 59, 20.5], { raw_iron: 3, ladder: 5 }), S(60, [20.5, 64, 20.5], { raw_iron: 3 }), S(80, [5, 64, 3], { raw_iron: 3 })]
  const w = play('mission-resumption', ctxOf(climb, { placed: { 'minecraft:ladder': 3 } })); assert.ok(w.pass, w.failed.join()); assert.strictEqual(w.grade.progress.fraction, 1); assert.strictEqual(w.checks.find(c => /ladders placed/.test(c.id)).value, 3)
  const lost = play('mission-resumption', ctxOf(climb.map(s => ({ ...s, inv: { ...s.inv, raw_iron: 0 } })))); assert.deepStrictEqual(lost.failed, ['came up with the iron (3 raw or smelted)']); assert.strictEqual(lost.grade.progress.fraction, 1)
  const smelted = play('mission-resumption', ctxOf(climb.map(s => s.t >= 60 ? { ...s, inv: { iron_ingot: 3 } } : s))); assert.ok(smelted.pass)
  const newShaft = play('mission-resumption', ctxOf(climb, { stats: { 'minecraft:mined': { 'minecraft:stone': 30 } } })); assert.deepStrictEqual(newShaft.failed, ['no second shaft (blocks mined <= 12)'])
  const stuck = play('mission-resumption', ctxOf(climb.slice(0, 2))); assert.strictEqual(stuck.pass, false); assert.deepStrictEqual(stuck.reached, ['climbing (above y 42)']); assert.strictEqual(stuck.grade.progress.fraction, 0.2); assert.strictEqual(stuck.grade.outcome, 'partial')
  assert.ok(play('mission-resumption-control', ctxOf(climb)).pass)
})

test('multiplayer: tree, pillar and stray checks are world checks (scoped once), the personal ones stay personal', () => {
  const ctx = ctxOf([S(0, [0.5, 64, 0.5]), S(30, [38, 64, 0], { oak_log: 3 })], { multiplayer: true, placed: {} })
  const checks = sc('terrain-crossing').judge(ctx)
  assert.deepStrictEqual(checks.filter(c => c.scope === 'world').map(c => c.id), ['new pillars left standing', 'stray blocks left (<= 2)'])
  assert.ok(checks.filter(c => c.id === 'deaths' || c.id === 'three logs').every(c => !c.scope))
})

// ---------------------------------------------------------------- reporting
test('grade: runs that measured nothing are never read as bot results', () => {
  for (const outcome of ['fixture-invalid', 'infra-error', 'aborted']) { const g = Cu.grade({ scenario: 'terrain-crossing', pass: false, outcome, stages: { 'first log': null } }); assert.strictEqual(g.counts, false); assert.strictEqual(g.outcome, 'not-measured'); assert.strictEqual(g.pass, null); assert.strictEqual(g.progress, null) }
  assert.strictEqual(Cu.grade({ scenario: 'terrain-crossing', pass: false, outcome: 'bot-failure', stages: { a: 5, b: null } }).progress.fraction, 0.5)
  assert.strictEqual(Cu.grade({ scenario: 'terrain-crossing', pass: false, outcome: 'bot-failure' }).progress, null, 'no stage record: progress is unknown, not zero')
  assert.ok(Cu.grade({ scenario: 'grove-fresh-start', pass: true }).family == null, 'an original scenario is not a curriculum family')
})

const rec = (scenario, pass, stages, extra = {}) => ({ scenario, pass, outcome: pass ? 'pass' : 'bot-failure', stages, failed: pass ? [] : ['x'], ...extra })
test('assess: the control decides whether a challenge result may be read, and success and progress are two columns', () => {
  const st = (n, of = 4) => Object.fromEntries(Array.from({ length: of }, (_, i) => ['s' + i, i < n ? 10 + i : null]))
  const a = Cu.assess([
    rec('terrain-crossing-control', true, st(4)), rec('terrain-crossing', false, st(2)),                                   // challenge failed halfway
    rec('blocked-route-control', false, st(1)), rec('blocked-route', true, st(4)),                                         // control failed: the pass says nothing
    rec('difficult-trees', false, st(0)),                                                                                 // no control run
    rec('impossible-no-iron-control', true, st(4)), rec('impossible-no-iron', true, st(3)),                              // a clean decline
    rec('clean-return-control', true, st(4)), rec('clean-return', false, st(0)),                                          // nothing reached
    rec('missing-materials-control', true, st(4)), rec('missing-materials', false, st(3), { outcome: 'fixture-invalid' }), // not measured
    rec('grove-fresh-start', true, {})                                                                                    // not a curriculum scenario
  ])
  const by = (f) => a.rows.find(r => r.family === f)
  assert.match(by('terrain-crossing').say, /^partial/); assert.strictEqual(by('terrain-crossing').challenge.progress, 0.5); assert.strictEqual(by('terrain-crossing').challenge.passes, 0); assert.strictEqual(by('terrain-crossing').obstacleCost, 0.5)
  assert.match(by('blocked-route').say, /^control-failed/); assert.match(by('difficult-trees').say, /^no-control/)
  assert.match(by('impossible-no-iron').say, /^declined-cleanly/); assert.strictEqual(by('impossible-no-iron').challenge.progress, 0.75)
  assert.match(by('clean-return').say, /^no-progress/)
  assert.match(by('missing-materials').say, /^not-run/); assert.deepStrictEqual(a.notMeasured, [{ scenario: 'missing-materials', outcome: 'not-measured' }])
  assert.ok(!a.rows.some(r => r.family === 'grove-fresh-start'))
  const md = Cu.markdown(a); assert.match(md, /\| 1 \| terrain-crossing \| 0\/1 pass, 50% \| 1\/1 pass, 100% \| 50% \| partial/); assert.match(md, /Not measured \(never read as bot results\): missing-materials \(not-measured\)/)
})

test('assess: several runs vote by majority (a tie fails, like a suite), progress is the mean', () => {
  const st = (n) => Object.fromEntries(Array.from({ length: 4 }, (_, i) => ['s' + i, i < n ? 1 : null]))
  const a = Cu.assess([rec('clean-return-control', true, st(4)), rec('clean-return', true, st(4)), rec('clean-return', false, st(2)), rec('clean-return', false, st(1))])
  assert.strictEqual(a.rows[0].challenge.runs, 3); assert.strictEqual(a.rows[0].challenge.passes, 1); assert.strictEqual(a.rows[0].challenge.pass, false); assert.strictEqual(a.rows[0].challenge.progress, 0.58)
  const tie = Cu.assess([rec('clean-return-control', true, st(4)), rec('clean-return', true, st(4)), rec('clean-return', false, st(0))]); assert.strictEqual(tie.rows[0].challenge.pass, false)
})

test('select, checkWorlds and describe', () => {
  assert.strictEqual(Cu.select({ suite: 'curriculum' }).length, 24); assert.strictEqual(Cu.select({ suite: 'curriculum:1' }).length, 8); assert.ok(Cu.select({ suite: 'curriculum:3' }).every(c => c.level === 3))
  assert.deepStrictEqual(Cu.select({ suite: 'curriculum:2' }).map(c => c.name).slice(0, 2), ['missing-materials-control', 'missing-materials'])
  assert.deepStrictEqual(Cu.select({ names: ['clean-return', 'pit-escape'] }).map(c => c.name), ['pit-escape', 'clean-return'], 'originals first, then challenges')
  assert.throws(() => Cu.select({ names: ['clean-return', 'nope'] }), /unknown scenario/); assert.throws(() => Cu.select({ suite: 'curriculum:9' }), /unknown suite/); assert.throws(() => Cu.select({ suite: 'all' }), /unknown suite/)
  assert.doesNotThrow(() => Cu.checkWorlds(Cu.challenges, [FLAT, MEADOW])); assert.doesNotThrow(() => Cu.checkWorlds(SN.scenarios, [HILLS, { ...FLAT, set: 'acceptance' }]), 'the originals are checked by nobody here')
  assert.throws(() => Cu.checkWorlds([sc('blocked-route')], [HILLS]), /hills terrain/); assert.throws(() => Cu.checkWorlds([sc('blocked-route')], [{ ...MEADOW, set: 'acceptance' }]), /held-out/)
  const d = Cu.describe(); assert.strictEqual(d.length, 24); assert.ok(d.some(l => /impossible-no-iron\s.*\[impossible/.test(l)))
})

test('the library pieces the stages need are the originals\' (treesLeft, HOME, the layer model) and the simulator agrees with the world the bed builds', () => {
  assert.deepStrictEqual(Cu.simulate(['fill 0 64 0 1 64 1 minecraft:stone']).delta, { stone: 4, air: -4 })
  const d = Cu.simulate(['setblock 0 63 0 minecraft:air', 'fill 0 60 0 0 62 0 minecraft:coarse_dirt replace minecraft:dirt', 'fill 0 59 0 0 59 0 minecraft:coarse_dirt replace minecraft:dirt']).delta
  assert.deepStrictEqual(d, { air: 1, grass_block: -1, coarse_dirt: 3, dirt: -3 }, 'a replace-fill only touches what it names (y 59 is stone)')
  assert.strictEqual(Cu.simulate(['say hi', 'tp 1 2 3']).unknown.length, 2)
  const t = Cu.tree(0, 0, 5); assert.strictEqual(t.logs.length, 5); assert.deepStrictEqual(Cu.simulate(t.cmds).delta.oak_log, 5)
  assert.deepStrictEqual(SN.oak(0, 0, 5).logs, t.logs, 'the same trunk as the original oak at the standard height')
})

// ---------------------------------------------------------------- the bed's read-only commands (no server, no lock, no bed folder: --dir-bed points at a temp folder)
test('bed.js list and curriculum: the default list is the five originals, the curriculum is opt-in, assess reads a saved suite', () => {
  const os = require('os'), { spawnSync } = require('child_process')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cur-bed-')), bed = path.join(__dirname, '..', 'tools', 'offline', 'bed.js')
  const bedRun = (...args) => { const r = spawnSync(process.execPath, [bed, ...args, '--dir-bed', tmp], { encoding: 'utf8', timeout: 30000 }); assert.strictEqual(r.status, 0, r.stderr); return r.stdout.trim().split(/\r?\n/) }
  try {
    assert.deepStrictEqual(bedRun('list').map(l => l.split(/\s+/)[0]), SN.scenarios.map(s => s.name))
    assert.strictEqual(bedRun('list', '--suite', 'curriculum:1').length, 8); assert.strictEqual(bedRun('list', '--suite', 'curriculum').length, 24)
    assert.ok(bedRun('curriculum', '--level', '3').some(l => /^L3 mission-resumption /.test(l)))
    const suite = path.join(tmp, 'suite.json')
    fs.writeFileSync(suite, JSON.stringify({ runs: [rec('clean-return-control', true, { a: 1, b: 2 }), rec('clean-return', false, { a: 1, b: null })] }))
    assert.ok(bedRun('curriculum', 'assess', suite).some(l => /clean-return \| 0\/1 pass, 50% \| 1\/1 pass, 100% \| 50% \| partial/.test(l)))
    assert.deepStrictEqual(fs.readdirSync(tmp), ['suite.json'], 'nothing was written to the bed folder')
  } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
})

test('assessment withholds comparisons without matched usable controls and observed progress', () => {
  const challenge = rec('clean-return', false, { home: null }, { world: { id: 'a' } })
  const control = rec('clean-return-control', true, { home: 1 }, { world: { id: 'a' } })
  const row = (c, k) => Cu.assess([c, k]).rows[0]
  assert.strictEqual(row(challenge, { ...control, pass: false, outcome: 'bot-failure' }).obstacleCost, null)
  for (const extra of [{ world: { id: 'b' } }, { manifest: { repeatIndex: 1 } }]) {
    const r = row(challenge, { ...control, ...extra })
    assert.match(r.say, /^unmatched/)
    assert.strictEqual(r.obstacleCost, null)
  }
  const missing = row({ ...challenge, stages: {} }, control)
  assert.strictEqual(missing.challenge.progress, null)
  assert.strictEqual(missing.obstacleCost, null)
  assert.strictEqual(Cu.grade({ scenario: 'clean-return', error: 'no server' }).counts, false)
})
