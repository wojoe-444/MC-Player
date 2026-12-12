// The offline scenarios. Each one stages a START for the real bot (join.js + brain/, unmodified, not op, no cheats) on a flat test world, lets it play for a few
// minutes, and judges what happened from the SERVER's side: the saved world, the server's stats file, RCON samples of the bag and position, plus the bot's own
// telemetry flags (the same flags.jsonl the deployer weighs). The harness uses server commands to build the stage; the bot never gets any.
//
// A scenario does not tell the bot what to do. It sets up the world and the bag so that the bot's own priorities lead into the situation the loop keeps fixing
// (an empty bag beside a grove -> felling and crafting; a kit and a bed -> the iron trip down a shaft and back; a pit -> getting unstuck; a night with zombies -> combat;
// a finished base -> what it does with time on its hands). The bot may well do something else; the checks only ask what any good player would have done.
//
// World: flat, surface (grass) at y 63 so the brain's height rules (surface above 56, mining below) mean what they mean in the live world; stone from y 1, deepslate
// below 0, ores scattered by the harness. Feet stand at y 64. The arena is the 96x96 square around 0,0 (world border 160).
//
// Fields: name, about, covers (which work-order keys it speaks to), ores (overrides for ores()), minutes, time (world time at the start), daylight (cycle on), difficulty, mobs (natural spawning),
//   start [x, y, z, yaw], items [[name, count]], build() -> commands, after [{ atSec, cmds }], probes() -> [{ id, cmd }] run at the end, judge(ctx) -> checks.
// A check is { id, ok, value, want }. A scenario passes when every check is ok.
'use strict'

const SURF = 63, FEET = 64, R = 48
const LAYERS = [['bedrock', 1], ['deepslate', 63], ['stone', 60], ['dirt', 3], ['grass_block', 1]]     // y -64 .. 63
const generatorSettings = { layers: LAYERS.map(([b, h]) => ({ block: 'minecraft:' + b, height: h })), biome: 'minecraft:plains', features: false, lakes: false }

function mulberry(seed) { let a = seed >>> 0; return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 } }

// ore blobs, the same in every run of a seed: coal near the surface, iron lower down (the live world's ores, roughly). orePlan is the structured form (the fixture
// checks count it); ores() is the same blobs as server commands. Seed 7 is the original fixed seed: its commands must never change (a test pins them).
function orePlan(seed = 7, { coal = 40, iron = 60, ironY = [10, 48] } = {}) {
  const rnd = mulberry(seed), blobs = [], int = (a, b) => a + Math.floor(rnd() * (b - a + 1))
  for (let i = 0; i < coal; i++) { const x = int(-40, 38), y = int(44, 57), z = int(-40, 38); blobs.push({ ore: 'coal_ore', x, y, z, dx: 1, dy: 1, dz: 1 }) }
  for (let i = 0; i < iron; i++) { const x = int(-40, 38), y = int(ironY[0], ironY[1]), z = int(-40, 38); blobs.push({ ore: 'iron_ore', x, y, z, dx: 1, dy: 0, dz: 1 }) }
  return blobs
}
const ores = (seed = 7, opts = {}) => orePlan(seed, opts).map(b => `fill ${b.x} ${b.y} ${b.z} ${b.x + b.dx} ${b.y + b.dy} ${b.z + b.dz} minecraft:${b.ore} replace minecraft:stone`)

// an oak: trunk of h logs on the grass, a two-layer 5x5 canopy and a 3x3 top. Leaves are natural (not persistent), so they decay once the logs are gone.
function oak(x, z, h = 5) {
  const top = FEET + h - 1, logs = []
  for (let y = FEET; y <= top; y++) logs.push([x, y, z])
  return { logs, cmds: [
    `fill ${x} ${FEET} ${z} ${x} ${top} ${z} minecraft:oak_log`,
    `fill ${x - 2} ${top - 1} ${z - 2} ${x + 2} ${top} ${z + 2} minecraft:oak_leaves replace minecraft:air`,
    `fill ${x - 1} ${top + 1} ${z - 1} ${x + 1} ${top + 1} ${z + 1} minecraft:oak_leaves replace minecraft:air`] }
}
const GROVE = [[9, 2, 5], [11, -6, 6], [5, -11, 5], [-4, -10, 6], [-10, -5, 5], [-11, 4, 5], [-5, 10, 6], [4, 11, 5]].map(([x, z, h]) => ({ x, z, h, ...oak(x, z, h) }))
// the world a scenario builds on when nobody picks one: the original flat world (lib/fixture.js builds the other terrains and seeds)
const LEGACY = { grove: GROVE }
const treeProbes = (trees) => trees.flatMap((t, i) => t.logs.map(([x, y, z], j) => ({ id: `tree${i}.${j}`, cmd: `execute if block ${x} ${y} ${z} minecraft:oak_log` })))
// per tree: how many of its logs are left. A tree with some logs gone and some left is a leftover; one whose bottom log is gone but a higher one stands is floating.
function treesLeft(trees, probes) {
  const hit = (id) => /passed/i.test(String(probes[id] || ''))
  return trees.map((t, i) => { const left = t.logs.map((_, j) => hit(`tree${i}.${j}`)); const n = left.filter(Boolean).length; return { n, of: t.logs.length, partial: n > 0 && n < t.logs.length, floating: !left[0] && n > 0 } })
}

const has = (ctx, re) => ctx.samples.some(s => Object.keys(s.inv || {}).some(n => re.test(n)))
const crafted = (ctx, id) => ((ctx.stats && ctx.stats['minecraft:crafted']) || {})['minecraft:' + id] > 0
const firstT = (ctx, pred) => { const s = ctx.samples.find(pred); return s ? s.t : null }
const flagCount = (ctx, re) => (ctx.flags || []).filter(f => re.test(f.kind || '')).length
const check = (id, ok, value, want) => ({ id, ok: !!ok, value, want })
const worldCheck = (ctx, ...args) => ctx.multiplayer ? { ...check(...args), scope: 'world' } : check(...args)
const near = (s, x, z, r) => s.pos && Math.hypot(s.pos[0] - x, s.pos[2] - z) <= r

// a home: bed, crafting table, furnace and a chest on the grass east of the spawn (the bot finds a bed within 64 blocks and makes it home)
const HOME = ['setblock 3 64 3 minecraft:red_bed[facing=south,part=foot]', 'setblock 3 64 4 minecraft:red_bed[facing=south,part=head]', 'setblock 5 64 3 minecraft:crafting_table', 'setblock 6 64 3 minecraft:furnace[facing=south]', 'setblock 7 64 3 minecraft:chest[facing=south]']

const scenarios = [
  {
    name: 'grove-fresh-start',
    about: 'empty bag beside eight oaks and a stone boulder, in the morning: wood, a table, wooden then stone tools, and trees felled whole (no leftover or floating logs)',
    covers: /tree|grove|log|wood|plank|craft|table|tool|leftover|stone-tools|first/i,
    minutes: 8, time: 1000, daylight: true, difficulty: 'normal', mobs: false,
    start: [0.5, FEET, 0.5, 0], items: [],
    build: (w = LEGACY) => [...w.grove.flatMap(t => t.cmds), `fill 14 ${FEET} -16 16 ${FEET + 1} -14 minecraft:stone`],
    probes: (w = LEGACY) => treeProbes(w.grove),
    expect: (w = LEGACY) => ({ blocks: { 'minecraft:oak_log': w.grove.reduce((a, t) => a + t.logs.length, 0) } }),
    judge(ctx) {
      const t = treesLeft((ctx.world || LEGACY).grove, ctx.probes), partial = t.filter(x => x.partial).length, floating = t.filter(x => x.floating).length
      return [
        check('got a log', has(ctx, /_log$/), has(ctx, /_log$/), true),
        check('crafting table', crafted(ctx, 'crafting_table') || has(ctx, /^crafting_table$/) || (!ctx.multiplayer && (ctx.placed['minecraft:crafting_table'] || 0) > 0), true, true),
        check('wooden pickaxe', crafted(ctx, 'wooden_pickaxe') || has(ctx, /^wooden_pickaxe$/), crafted(ctx, 'wooden_pickaxe'), true),
        check('stone pickaxe', crafted(ctx, 'stone_pickaxe') || has(ctx, /^stone_pickaxe$/), crafted(ctx, 'stone_pickaxe'), true),
        worldCheck(ctx, 'trees left half felled', partial <= 1, partial, '<= 1 (the one it is on when time is up)'),
        worldCheck(ctx, 'floating logs', floating === 0, floating, 0),
        worldCheck(ctx, 'new pillars left standing', ctx.newPillars.length === 0, ctx.newPillars.length, 0),
        check('deaths', ctx.deaths === 0, ctx.deaths, 0)
      ]
    }
  },
  {
    name: 'iron-shaft-round-trip',
    about: 'a home with a bed, stone tools, torches, food and wood, a grove nearby, in the morning: the iron trip down a laddered shaft, raw iron found, and back up to the surface',
    covers: /iron|shaft|ladder|mine|mining|pillar|climb|descend|tunnel|stair|scaffold|torch|light-mine|shuttle|round-trip|exit|smelt/i,
    // a fixed morning: 15 real minutes with the clock running reach nightfall about 8 minutes in, and night-home ends the trip (calibration, 2026-11-29);
    // denser iron where a shaft from y 64 passes in 15 minutes (with the default ores the bot reached y 47 and found none)
    minutes: 15, time: 2500, daylight: false, difficulty: 'normal', mobs: false,
    ores: { iron: 160, ironY: [26, 52] },
    start: [0.5, FEET, 0.5, 0],
    items: [['stone_pickaxe', 2], ['stone_axe', 1], ['stone_shovel', 1], ['stone_sword', 1], ['torch', 32], ['bread', 16], ['oak_log', 32], ['cobblestone', 32], ['coal', 16]],
    // (the grove and 32 logs: Walter's rule is one laddered shaft per area, and a shaft from y 64 needs about 50 ladders. The first stage had 16 logs and no trees,
    // so the iron step stopped at once every time to "get wood first" and could never get any: a stage that cannot be won measures nothing, 2026-11-29)
    build: (w = LEGACY) => [...HOME, ...w.grove.flatMap(t => t.cmds)],
    probes: () => [],
    // what the world must hold before the bot starts, or the run measures the fixture and not the bot (lib/fixture.js): the home, the grove's logs and the iron
    // (ironMinReachable: iron blocks inside the bot's work zone, which a bot cannot be asked to dig for beyond it)
    expect: (w = LEGACY) => ({ blocks: { 'minecraft:oak_log': w.grove.reduce((a, t) => a + t.logs.length, 0), 'minecraft:red_bed': 2, 'minecraft:crafting_table': 1, 'minecraft:furnace': 1, 'minecraft:chest': 1 }, ironMinReachable: 40 }),
    // stage timings of the round trip, in seconds on the run's clock (null = never reached); the bot's own order of work, not a script it is told
    stages(ctx) {
      const at = (pred) => firstT(ctx, pred), y = (s) => s.pos && s.pos[1]
      const iron = at(s => (s.inv.raw_iron || 0) + (s.inv.iron_ingot || 0) > 0)
      const home = (s) => near(s, 5, 3, 8)
      return [
        ['left home area', at(s => s.pos && !home(s))],
        ['into the ground (y<=60)', at(s => y(s) != null && y(s) <= 60)],
        ['below y50', at(s => y(s) != null && y(s) <= 50)],
        ['below y40', at(s => y(s) != null && y(s) <= 40)],
        ['first raw iron', iron],
        ['back on the surface after iron', iron == null ? null : at(s => s.t > iron && y(s) != null && y(s) >= SURF)],
        ['back at home after iron', iron == null ? null : at(s => s.t > iron && y(s) != null && y(s) >= SURF && home(s))]
      ]
    },
    judge(ctx) {
      const firstIron = firstT(ctx, s => (s.inv.raw_iron || 0) + (s.inv.iron_ingot || 0) > 0)
      const minedIron = ((ctx.stats && ctx.stats['minecraft:mined']) || {})['minecraft:iron_ore'] > 0
      const deepest = Math.min(...ctx.samples.filter(s => s.pos).map(s => s.pos[1]), FEET)
      const back = firstIron != null && ctx.samples.some(s => s.t > firstIron && s.pos && s.pos[1] >= SURF)
      return [
        check('went down', deepest <= 50, Math.round(deepest), '<= 50'),
        check('raw iron', firstIron != null || minedIron, firstIron != null ? `at ${Math.round(firstIron)} s` : minedIron, true),
        check('back on the surface after the iron', back, back, true),
        worldCheck(ctx, 'new pillars left standing', ctx.newPillars.length === 0, ctx.newPillars.length, 0),
        check('deaths', ctx.deaths === 0, ctx.deaths, 0)
      ]
    }
  },
  {
    name: 'pit-escape',
    about: 'starts at the bottom of a 3x3 pit five blocks deep with no tools and no blocks, trees around the rim: it has to dig or pillar out, then carry on',
    covers: /stuck|nopath|no-path|path|jump|pursue|walk|unreach|escape|repeated|goto|nav|reach/i,
    minutes: 5, time: 1000, daylight: true, difficulty: 'normal', mobs: false,
    start: [0.5, SURF - 4, 0.5, 90], items: [['bread', 8]],
    build: (w = LEGACY) => [`fill -1 ${SURF - 4} -1 1 ${SURF} 1 minecraft:air`, ...w.grove.slice(0, 4).flatMap(t => t.cmds)],
    probes: () => [],
    judge(ctx) {
      const out = firstT(ctx, s => s.pos && s.pos[1] >= FEET - 0.01 && !near(s, 0.5, 0.5, 2.2))
      return [
        check('out of the pit', out != null, out != null ? `at ${Math.round(out)} s` : false, 'within the run'),
        check('out within 3 minutes', out != null && out <= 180, out != null ? Math.round(out) : null, '<= 180 s'),
        check('got a log after', has(ctx, /_log$/), has(ctx, /_log$/), true),
        check('deaths', ctx.deaths === 0, ctx.deaths, 0)
      ]
    }
  },
  {
    name: 'night-zombies',
    about: 'a fixed night on open ground with a stone sword, a shield and food; four zombies walk in from 10 blocks: it must not die',
    covers: /death|died|combat|zombie|mob|hurt|melee|fight|cover|shelter|night|attack|shield/i,
    minutes: 4, time: 14000, daylight: false, difficulty: 'normal', mobs: false,
    start: [0.5, FEET, 0.5, 0], items: [['stone_sword', 1], ['shield', 1], ['bread', 16], ['cobblestone', 32], ['torch', 8]],
    build: () => [],
    after: [{ atSec: 8, cmds: [[10, 10], [-10, 10], [10, -10], [-10, -10]].map(([x, z]) => `summon minecraft:zombie ${x} ${FEET} ${z} {PersistenceRequired:1b}`) }],
    probes: () => [{ id: 'zombies', cmd: 'execute if entity @e[type=minecraft:zombie,distance=0..]' }],
    judge(ctx) {
      const kills = ((ctx.stats && ctx.stats['minecraft:killed']) || {})['minecraft:zombie'] || 0
      const minHp = Math.min(...ctx.samples.map(s => s.hp).filter(v => typeof v === 'number'), 20)
      return [
        check('deaths', ctx.deaths === 0, ctx.deaths, 0),
        check('zombies killed (info)', true, kills, 'any'),
        check('lowest health (info)', true, minHp, 'any')
      ]
    }
  },
  {
    name: 'settled-base',
    about: 'a finished home (bed, table, furnace, chest) and a full iron kit in the morning: whatever it chooses, it should not ping-pong between steps, oscillate or stand still for most of it (free time does not count as standing still)',
    covers: /idle|oscillat|ping-?pong|bobbing|loop|discard|tidy|home|stash|storage|light-home|stall|repeat/i,
    minutes: 8, time: 1500, daylight: true, difficulty: 'normal', mobs: false,
    start: [0.5, FEET, 0.5, 0],
    items: [['iron_pickaxe', 1], ['iron_axe', 1], ['iron_shovel', 1], ['iron_sword', 1], ['shield', 1], ['torch', 64], ['bread', 32], ['oak_log', 32], ['oak_planks', 64], ['cobblestone', 64], ['iron_ingot', 10], ['coal', 16]],
    build: (w = LEGACY) => [...HOME, ...w.grove.slice(4).flatMap(t => t.cmds)],
    probes: () => [],
    judge(ctx) {
      const pingPong = Object.values((ctx.loops && ctx.loops.pairs) || {}).reduce((a, p) => a + (p.count || 0), 0)
      return [
        check('step ping-pong (A,B,A,B in 10 min)', pingPong === 0, pingPong, 0),
        check('oscillating flags', flagCount(ctx, /oscillat/) === 0, flagCount(ctx, /oscillat/), 0),
        check('standing still outside free time', ctx.stallPct <= 50, ctx.stallPct, '<= 50%'),
        worldCheck(ctx, 'new pillars left standing', ctx.newPillars.length === 0, ctx.newPillars.length, 0),
        check('deaths', ctx.deaths === 0, ctx.deaths, 0)
      ]
    }
  }
]

// the scenarios a work order speaks to (its key and title against each `covers`); none match -> the two quickest, as a smoke test
function forOrder(key, list = scenarios) {
  const hit = list.filter(s => s.covers.test(String(key || '')))
  return hit.length ? hit : list.filter(s => ['pit-escape', 'night-zombies'].includes(s.name))
}

module.exports = { scenarios, forOrder, ores, orePlan, oak, LEGACY, treesLeft, GROVE, HOME, LAYERS, generatorSettings, SURF, FEET, R, mulberry }
