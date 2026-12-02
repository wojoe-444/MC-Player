// Work order flag-leftover-trees: the wood step fells a tree but leaves logs hanging in the air. Here the trunk's bottom log (the stump) stands on dirt and no
// spot has a view of it, so the ground pass skips it; the log above it is cut; the two logs above that cut stand on air. S.chopTree (brain/autopilot/skills.js)
// then hands the finisher (engine.finishRemnant) the LOWEST log still standing, which is the stump. The finisher refuses a group with a log on soil (a
// living trunk), so the two logs above the cut are never taken down and hang for good.
// The fix: the hand-off picks the lowest standing log that does not stand on soil, so the logs above the cut are handed to the finisher.
// This drives the real wood step (G.steps) with the real S.chopTree and S.mine on a made-up bot. Only the navigator, sight, the digging of a
// block and the finisher are faked; the finisher takes down a group of logs the way the engine does, and refuses one with a log on soil.
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const EE = require('events')
const { Vec3 } = require('vec3')
const makeSkills = require('../brain/autopilot/skills')
const makeGoals = require('../brain/autopilot/goals')

const key = (p) => `${p.x},${p.y},${p.z}`
const LOGS = [new Vec3(4, 66, 3), new Vec3(4, 67, 3), new Vec3(4, 68, 3), new Vec3(4, 69, 3)]   // the trunk: the stump at 66 stands on dirt at 65
const HIDDEN = new Set([key(LOGS[0]), key(LOGS[2]), key(LOGS[3])])                             // the stump and the two logs above the cut: no spot has a view of them

// the logs joined to pos through their 26 neighbours (the same flood the engine uses to find one tree)
function oakGroup(world, pos) {
  const seen = new Set([key(pos)]), q = [pos], out = []
  while (q.length) {
    const p = q.shift(); out.push(p)
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      const np = p.offset(dx, dy, dz), k = key(np)
      if (seen.has(k) || world.get(k) !== 'oak_log') continue
      seen.add(k); q.push(np)
    }
  }
  return out
}

// the logs that stand on nothing: a group of logs with no log on dirt under any of them
function hangingLogs(world) {
  const out = [], done = new Set()
  for (const [k, n] of world) {
    if (n !== 'oak_log' || done.has(k)) continue
    const [x, y, z] = k.split(',').map(Number)
    const group = oakGroup(world, new Vec3(x, y, z))
    group.forEach(p => done.add(key(p)))
    if (!group.some(p => world.get(key(p.offset(0, -1, 0))) === 'dirt')) out.push(...group.map(key))
  }
  return out
}

function woodStep() {
  const bot = new EE(); bot.version = '1.21.6'; bot.entity = { position: new Vec3(3.5, 66, 2.5) }
  bot.inventory = { items: () => [], slots: [] }
  bot.pathfinder = { setMovements() {}, setGoal() {} }; bot.clickWindow = async () => {}; bot.equip = async () => {}; bot.unequip = async () => {}
  bot.registry = require('minecraft-data')('1.21.6')
  const world = new Map(LOGS.map(p => [key(p), 'oak_log']))
  world.set('4,65,3', 'dirt')
  const finished = []                                             // the positions the finisher was asked about
  const nav = {
    reach: {}, nav: {},
    goto: async () => ({ ok: false, err: 'no path' }),            // no walk to a hidden log: its approach ends without a view
  }
  const api = {
    statePath: (f) => '/tmp/' + f, profile: { get: () => ({ role: 'hillclimber', steps: null }) }, log() {}, say() {}, nav,
    treefarm: {
      naturalPolicy: () => ({ natural: true, why: '' }),
      engine: { finishRemnant: async (ctx, pos) => {
        finished.push([pos.x, pos.y, pos.z])
        const group = oakGroup(world, new Vec3(pos.x, pos.y, pos.z))
        if (group.some(p => world.get(key(p.offset(0, -1, 0))) === 'dirt')) return { status: 'gone', logs: 0, left: 0 }   // a living trunk: refused, as the engine does
        for (const p of group) world.set(key(p), 'air')
        return { status: 'done', logs: group.length, left: 0 }
      } },
    },
  }
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  const blk = (p) => { const n = world.get(key(p)) || 'air'; return { name: n, position: new Vec3(p.x, p.y, p.z), boundingBox: n === 'air' ? 'empty' : 'block' } }
  S.block = blk; S.isAir = (b) => !b || b.name === 'air'
  S.check = () => {}                                              // no time box in this test: the hand-off is the whole question
  S.ctx = { checkpoint() {}, sleep: async () => {}, aborted: false }   // the autopilot's task context: the finisher is only asked under one
  S.freeSlots = () => 20; S.pickup = async () => 0
  S.canSee = (b) => !HIDDEN.has(key(b.position))                  // the stump and the logs above the cut are hidden from every spot
  // the logs in sight that are not banned, nearest first (as S.seen with needSight: a log no spot can see is not a start)
  S.seen = () => LOGS.map(blk).filter(b => b.name === 'oak_log' && !S.banned('b' + key(b.position)) && S.canSee(b))
    .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))
  S.digBlock = async (b) => { world.set(key(b.position), 'air'); return true }   // a visible log is cut
  const G = makeGoals(S, {}, api, () => {})
  const wood = G.steps.find(s => s.id === 'wood')
  return { wood, world, finished }
}

test('a tree whose stump was skipped: the logs above the cut are handed to the finisher and taken down, not left hanging in the air', async () => {
  const { wood, world, finished } = woodStep()
  await wood.run()
  const hanging = hangingLogs(world)
  assert.deepStrictEqual(hanging, [], `logs still stand on nothing: ${hanging.join(' ')}. The finisher was asked about ${JSON.stringify(finished)}: the stump on the dirt, which it refuses, so the logs above the cut were never handed over`)
})
