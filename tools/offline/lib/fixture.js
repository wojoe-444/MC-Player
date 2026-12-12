// A scenario's fixture: the world a bot is dropped into, as a pure function of (scenario, world spec). Same scenario + same world spec = the same commands, bag,
// clock and stage, byte for byte, on the baseline side and the candidate side. Nothing here starts a server or reads a clock.
//
//   world spec  { id, seed, terrain, ores? }   seed drives the ore blobs (and the grove and hills of the seeded terrains); terrain is one of TERRAINS;
//                                               ores ({ iron, ironY }) overrides a scenario's own ore settings, only for scenarios that set any
//   plan(sc, world)    -> { world, grove, terrainCmds, oresCmds, cmds, probes, expect, hash, ... }       what the runner builds
//   preCheck(plan)     -> { ok, problems[] }   from the plan alone (no server): is the fixture reachable at all?
//   verify(plan, counts) -> { ok, problems[], checks[] }   from the saved world before the bot starts: did the server build what the plan says?
//   outcome(result)    -> 'pass' | 'bot-failure' | 'fixture-invalid' | 'infra-error' | 'aborted'
//
// An "unreachable fixture" is a run that cannot measure the bot: iron outside the work zone the bot is allowed to dig in, a spawn walled in by a hill, blocks the
// server did not place. Those runs never start the bot, and are reported as fixture-invalid, never as a bot failure.
'use strict'
const crypto = require('crypto')
const SN = require('../scenarios')
const { mulberry, oak, FEET, SURF, HOME } = SN

const ZONE_R = 46                    // the work zone the bed gives the bot (lib/code.js prepareBot): it digs and walks only inside this circle
const IRON_REACH_R = 44              // an iron blob whose centre is farther than this from 0,0 does not count as reachable
const KEEP_OUT = [[0, 0, 8], [5, 4, 7], [15, -15, 6]]       // spawn, home (bed, table, furnace, chest), the grove-fresh-start boulder: nothing seeded goes here
const sha = (s) => crypto.createHash('sha1').update(s).digest('hex')
const dist = (ax, az, bx, bz) => Math.hypot(ax - bx, az - bz)

// ---- terrains. Each returns { grove, terrainCmds }. 'flat' is the original world, unchanged for every seed.
function seededGrove(rnd) {
  const int = (a, b) => a + Math.floor(rnd() * (b - a + 1)), out = []
  const base = rnd() * Math.PI * 2
  for (let k = 0, tries = 0, slot = 0; k < 8 && tries < 600; tries++, slot++) {
    // each tree aims for its own eighth of the ring; a slot the home or the boulder blocks falls back to any angle
    const ang = slot < 30 ? base + k * Math.PI / 4 + (rnd() - 0.5) * 0.5 : rnd() * Math.PI * 2, rad = 8 + rnd() * 7
    const x = Math.round(Math.cos(ang) * rad), z = Math.round(Math.sin(ang) * rad), h = int(4, 6)
    if (KEEP_OUT.some(([kx, kz, kr]) => dist(x, z, kx, kz) < kr + 2)) continue
    if (out.some(t => dist(x, z, t.x, t.z) < 6)) continue
    out.push({ x, z, h, ...oak(x, z, h) }); k++; slot = -1
  }
  if (out.length < 8) throw new Error('could not seat 8 trees')
  return out
}
function seededHills(rnd, grove) {
  const cmds = [], hills = []
  for (let tries = 0; hills.length < 4 && tries < 300; tries++) {
    const r = 4 + Math.floor(rnd() * 4), height = 3 + Math.floor(rnd() * 3), x = Math.round((rnd() * 2 - 1) * 36), z = Math.round((rnd() * 2 - 1) * 36)
    if (KEEP_OUT.some(([kx, kz, kr]) => dist(x, z, kx, kz) < kr + r + 3)) continue
    if (grove.some(t => dist(x, z, t.x, t.z) < r + 5)) continue
    if (hills.some(h => dist(x, z, h.x, h.z) < r + h.r + 4)) continue
    hills.push({ x, z, r, height })
    for (let k = 0; k < height; k++) {
      const half = r - k, y = FEET + k
      cmds.push(`fill ${x - half} ${y} ${z - half} ${x + half} ${y} ${z + half} minecraft:${k === height - 1 ? 'grass_block' : 'dirt'} replace minecraft:air`)
    }
  }
  return { cmds, hills }
}
const TERRAINS = {
  flat: { about: 'the original flat world: the same eight oaks in a ring, no hills (only the ores change with the seed)', make: () => ({ grove: SN.GROVE, terrainCmds: [], hills: [] }) },
  meadow: { about: 'flat, but the grove is seeded: eight oaks of 4-6 logs at a seeded spread of angles and distances', make: (seed) => ({ grove: seededGrove(mulberry(seed ^ 0x6d65)), terrainCmds: [], hills: [] }) },
  hills: { about: 'a seeded grove plus four seeded grass-capped dirt hills (3-5 high) away from the spawn, the home and the trees', make: (seed) => { const rnd = mulberry(seed ^ 0x6d65), grove = seededGrove(rnd), h = seededHills(rnd, grove); return { grove, terrainCmds: h.cmds, hills: h.hills } } }
}

function plan(sc, world = { id: 'legacy', seed: 7, terrain: 'flat' }) {
  const terrain = TERRAINS[world.terrain]
  if (!terrain) throw new Error(`unknown terrain "${world.terrain}" (have ${Object.keys(TERRAINS).join(', ')})`)
  const t = terrain.make(world.seed)
  const oreOpts = sc.ores ? { ...sc.ores, ...(world.ores || {}) } : {}
  const blobs = SN.orePlan(world.seed, oreOpts), oresCmds = SN.ores(world.seed, oreOpts)
  const w = { grove: t.grove, hills: t.hills }
  const buildCmds = sc.build(w), probes = sc.probes(w)
  const cmds = [...oresCmds, ...t.terrainCmds, ...buildCmds]
  const expect = sc.expect ? sc.expect(w) : {}
  // the exact iron the commands leave: iron only replaces stone, so a blob cell already turned to coal stays coal
  const coal = new Set(), iron = new Set()
  for (const b of blobs) for (let x = b.x; x <= b.x + b.dx; x++) for (let y = b.y; y <= b.y + b.dy; y++) for (let z = b.z; z <= b.z + b.dz; z++) (b.ore === 'coal_ore' ? coal : iron).add(`${x},${y},${z}`)
  const ironCells = [...iron].filter(c => !coal.has(c)).map(c => c.split(',').map(Number))
  const reachable = ironCells.filter(([x, , z]) => dist(x, z, 0, 0) <= IRON_REACH_R).length
  const fixtureHash = sha(JSON.stringify({ cmds, probes, ...(sc.settlement ? { settlement: sc.settlement } : {}), items: sc.items || [], start: sc.start, time: sc.time, daylight: !!sc.daylight, difficulty: sc.difficulty || 'normal', mobs: !!sc.mobs, after: sc.after || [], minutes: sc.minutes }))
  return { world, scenario: sc.name, ...w, terrainCmds: t.terrainCmds, oresCmds, buildCmds, cmds, probes, expect, ironCells: ironCells.length, ironReachable: reachable, fixtureHash }
}

// the pure checks: could any bot do this fixture at all?
function preCheck(p) {
  const problems = []
  const need = p.expect && p.expect.ironMinReachable
  if (need && p.ironReachable < need) problems.push(`iron out of reach: ${p.ironReachable} iron blocks within ${IRON_REACH_R} blocks of the spawn (the work zone is ${ZONE_R}), the stage needs ${need}`)
  for (const h of p.hills || []) if (KEEP_OUT.some(([kx, kz, kr]) => dist(h.x, h.z, kx, kz) < kr + h.r)) problems.push(`a hill at ${h.x},${h.z} sits on the spawn or the home`)
  for (const t of p.grove) if (Math.abs(t.x) > 40 || Math.abs(t.z) > 40) problems.push(`a tree at ${t.x},${t.z} is outside the arena`)
  return { ok: !problems.length, problems }
}

// after the server built the stage and saved it, before the bot is started: the world's block counts against what the plan says must be there
function verify(p, counts) {
  const checks = [], problems = []
  const add = (id, have, want, slack = 0) => { const ok = have >= Math.floor(want * (1 - slack)); checks.push({ id, have, want, ok }); if (!ok) problems.push(`${id}: the world has ${have}, the plan needs ${want}`) }
  for (const [name, n] of Object.entries((p.expect && p.expect.blocks) || {})) add(name.replace('minecraft:', ''), counts[name] || 0, n)
  if (p.expect && p.expect.ironMinReachable) add('iron_ore', counts['minecraft:iron_ore'] || 0, p.ironCells, 0.05)      // 5% slack: commands the server refused one by one show as a shortfall, not as a failure of the check
  return { ok: !problems.length, problems, checks }
}

function outcome(r) {
  if (!r) return 'infra-error'
  if (r.aborted) return 'aborted'
  if (r.fixtureInvalid || /^fixture-invalid/.test(r.error || '')) return 'fixture-invalid'
  if (r.error) return 'infra-error'
  return r.pass ? 'pass' : 'bot-failure'
}
// the outcomes that say something about the bot
const COUNTS = (o) => o === 'pass' || o === 'bot-failure'

module.exports = { TERRAINS, KEEP_OUT, ZONE_R, IRON_REACH_R, plan, preCheck, verify, outcome, COUNTS, SURF, HOME }
