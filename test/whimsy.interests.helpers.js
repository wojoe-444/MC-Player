// Synthetic fixtures for the free-time interests (issue #457): a block-grid world, a fake clock, a fake bot, and a whimsy step wired to them.
// No server, no network, no live data. Every dangerous capability on S and on the bot is a trap that throws, so a test proves the step never used it.
const EventEmitter = require('events')
const fs = require('fs'), os = require('os'), path = require('path')

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p))
const clock = { t: Date.parse('2026-12-01T12:00:00Z') }
const realNow = Date.now
Date.now = () => clock.t                                  // the look-around loops and the brief's expiry run on this clock (a test process only)
const restoreClock = () => { Date.now = realNow }

const STONE = { name: 'stone', boundingBox: 'block' }, AIR = { name: 'air', boundingBox: 'empty' }, WATER = { name: 'water', boundingBox: 'empty' }

// plain top solid y=63; a mesa (top y=103) for z >= 100 (stand at its edge z=100: a cliff over the plain); a lake (water to y=62) for x 60..100, |z| <= 40 (stand on the shore x=59)
function makeWorld() {
  const over = new Map(), hole = []
  const top = (x, z) => (z >= 100 ? 103 : 63)
  const lake = (x, z) => x >= 60 && x <= 100 && Math.abs(z) <= 40
  const w = {
    set(x, y, z, b) { over.set(`${x}|${y}|${z}`, b) },
    unload(fn) { hole.push(fn) },
    block(x, y, z) {
      if (hole.some(f => f(x, z))) return null
      const o = over.get(`${x}|${y}|${z}`); if (o) return o
      if (lake(x, z)) return y <= 58 ? STONE : y <= 62 ? WATER : AIR
      return y <= top(x, z) ? STONE : AIR
    },
  }
  return w
}

class Pos {
  constructor(x, y, z) { this.x = x; this.y = y; this.z = z }
  floored() { return new Pos(Math.floor(this.x), Math.floor(this.y), Math.floor(this.z)) }
  distanceTo(o) { return Math.hypot(this.x - o.x, this.y - o.y, this.z - o.z) }
}

// opts: dir, world (id), player, home, start, day, tod, unreachable, privateZones, memory (a fake bot._memory), brief
function makeEnv(opts = {}) {
  const dir = opts.dir || tmp('whimsy-int-')
  const world = opts.terrain || makeWorld()
  const bot = new EventEmitter()
  bot.time = { day: opts.day == null ? 3 : opts.day, timeOfDay: opts.tod == null ? 6000 : opts.tod }
  bot.health = 20; bot.food = 20; bot.game = { dimension: 'minecraft:overworld' }; bot.username = opts.player || 'OzoGo444'
  const start = opts.start || [0, 64, 0]
  bot.entity = { position: new Pos(start[0] + 0.5, start[1], start[2] + 0.5), yaw: 0 }
  bot.look = async () => {}
  const trap = (n) => () => { throw new Error('forbidden call: ' + n) }
  for (const n of ['dig', 'placeBlock', 'activateBlock', 'openContainer', 'toss', 'tossStack', 'equip']) bot[n] = trap('bot.' + n)
  if (opts.memory) bot._memory = opts.memory
  const journal = []; bot._journal = { add: (k, f) => journal.push({ k, ...f }) }
  const notes = [], gotos = [], env = { unreachable: !!opts.unreachable, covered: false, night: false }
  const G = { state: { home: opts.home || [0, 64, 0] }, note: (m) => notes.push(m), save() {}, explore: async () => { bot.entity.position = new Pos(bot.entity.position.x + 12, 64, bot.entity.position.z); return true }, brief: opts.brief || null, lastStep: 'iron' }
  const S = {
    bot, goals: { GoalNear: function (x, y, z, r) { this.x = x; this.y = y; this.z = z; this.r = r } }, v: (x, y, z) => ({ x, y, z }),
    isNight: () => env.night, skyVisible: () => !env.covered, dist: () => 2, check() {}, wait: async (ms) => { clock.t += ms || 0 },
    block: (p) => world.block(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)),
    goto: async (goal, o = {}) => {
      gotos.push({ goal: { x: goal.x, y: goal.y, z: goal.z }, opts: o })
      if (o.dig !== false) throw new Error('a free-time walk must be dig:false')
      if (env.unreachable) return { ok: false, err: 'no path' }
      bot.entity.position = new Pos(goal.x + 0.5, goal.y, goal.z + 0.5); return { ok: true }
    },
    flo: (p) => p,
  }
  for (const n of ['mine', 'place', 'dig', 'openChest', 'take', 'withdraw', 'craft', 'smelt', 'attack']) S[n] = trap('S.' + n)
  const api = {
    statePath: (f) => path.join(dir, 'state', f), worldId: opts.world === undefined ? 'world-a' : opts.world, now: () => clock.t,
    profile: { get: () => ({ name: opts.player || 'OzoGo444' }) }, privateZones: opts.privateZones,
  }
  const logs = []
  const step = require('../brain/autopilot/whimsy')(G, S, {}, api, (...a) => logs.push(a.join(' ')))
  step.setInterests(opts.interests === false ? false : true)
  const e = {
    dir, world, bot, G, S, api, step, env, notes, gotos, journal, logs,
    day(d, tod = 6000) { bot.time.day = d; bot.time.timeOfDay = tod; clock.t += 20 * 60000 },
    at(x, y, z) { bot.entity.position = new Pos(x + 0.5, y, z + 0.5) },
    briefOf(choice, extra = {}) { G.brief = { at: new Date(clock.t - 1000).toISOString(), until: clock.t + 3600000, freeTime: { choice, note: 'because' }, ...extra } },
    // one visit to the slot: does the step want to run, and what it did
    async slot() { const want = step.need(); const n0 = journal.length; if (want) await step.run(); return { want, entry: journal.slice(n0)[0] || null } },
    x: () => step.interests(),
  }
  return e
}

module.exports = { makeEnv, makeWorld, tmp, clock, restoreClock, Pos, STONE, AIR, WATER }
