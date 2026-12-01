// Work order step-wood: the wood step idles in autopilot while it walks to trunk logs that no path reaches. S.chopTree (brain/autopilot/skills.js)
// passes over the logs of a tree and walks to each one with S.mine. When a walk cannot reach a log, S.approach bans that log for three minutes
// (its own 'b' key), and S.seen then leaves it out of the candidates. The felling loop itself does not look at the ban: it walks to every log
// of the tree that is within six blocks, banned or not. Each later pass of the outer loop starts from another visible log of the same tree
// (the logs too high to walk to are never banned, so they stay candidates), and the pass walks to the same unreachable logs again. Every one
// of those walks is a path search that stands still, and the step runs into its time budget. The fix: the felling loop skips a log that is banned.
// This drives the real S.chopTree, S.mine and S.approach on a made-up bot. Only the navigator is faked: every walk fails (no path).
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const EE = require('events')
const { Vec3 } = require('vec3')
const makeSkills = require('../brain/autopilot/skills')

const key = (p) => `${p.x},${p.y},${p.z}`
// a column of oak logs above the bot (at 0.5, 64, 0.5): the first five are within six blocks of the bot, the last two are too high to walk to
const COLUMN = [66, 67, 68, 69, 70, 71, 72].map(y => new Vec3(4, y, 3))

function chopper() {
  const bot = new EE(); bot.version = '1.21.6'; bot.entity = { position: new Vec3(0.5, 64, 0.5) }
  bot.inventory = { items: () => [], slots: [] }
  bot.pathfinder = { setMovements() {}, setGoal() {} }; bot.clickWindow = async () => {}; bot.equip = async () => {}; bot.unequip = async () => {}
  bot.registry = require('minecraft-data')('1.21.6')
  const world = new Map(COLUMN.map(p => [key(p), 'oak_log']))
  const nav = {
    reach: {}, nav: {},
    goto: async () => ({ ok: false, err: 'no path' }),             // no walk reaches any log of the column
  }
  const api = {
    statePath: (f) => '/tmp/' + f, profile: { get: () => ({ role: 'hillclimber', steps: null }) }, log() {}, say() {}, nav,
    treefarm: { naturalPolicy: () => ({ natural: true, why: '' }) },
  }
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  const blk = (p) => { const n = world.get(key(p)) || 'air'; return { name: n, position: new Vec3(p.x, p.y, p.z), boundingBox: n === 'air' ? 'empty' : 'block' } }
  S.block = blk; S.isAir = (b) => !b || b.name === 'air'
  S.ctx = { checkpoint() {}, sleep: async () => {}, aborted: false }
  S.freeSlots = () => 20; S.pickup = async () => 0
  // what is in sight and not banned, nearest first (the real S.seen also needs a clear view; every log here has one)
  S.seen = () => COLUMN.filter(p => world.get(key(p)) === 'oak_log' && !S.banned('b' + key(p)))
    .sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position)).map(blk)
  S.canSee = () => true
  S.digBlock = async (b) => { world.set(key(b.position), 'air'); return true }
  // count how many walks (S.approach calls, one per log S.mine is asked to reach) each log gets in one chopTree run
  const walks = {}
  const approach = S.approach
  S.approach = async (b, o) => { walks[key(b.position)] = (walks[key(b.position)] || 0) + 1; return approach(b, o) }
  return { S, walks }
}

test('a trunk log that no walk reaches is walked to once in a tree run, not again on every later pass over the same tree', async () => {
  const { S, walks } = chopper()
  const got = await S.chopTree(4, { ms: 60000, escalate: false })
  assert.strictEqual(got, 0, 'no log is reached, so no wood')
  const again = Object.entries(walks).filter(([, n]) => n > 1)
  assert.deepStrictEqual(again, [], 'these logs were walked to again after a walk had banned them as unreachable: ' + JSON.stringify(walks))
})
