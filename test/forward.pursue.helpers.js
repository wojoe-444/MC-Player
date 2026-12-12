// Fixtures for the forward model on the REAL pursue.js step (issue #455): the real world memory (brain/memory/world), the real skill-learning model (brain/skilllearn), a real travel network
// (brain/nav/travel) and the real forwards.js / forward.js, over a made-up bag and mine. Skills (walk, gather, fetch, tunnel) are stubs that read a small simulation of the world and advance
// a fake clock; every number is invented. No bot, no server, no network, no live state; every file goes to a temp folder.
'use strict'
const fs = require('fs'), path = require('path')
const { Vec3 } = require('vec3')
const W = require('../brain/memory/world')
const { createLearner } = require('../brain/skilllearn')
const { bucket } = require('../brain/skilllearn/adapt')
const { createTraceRecorder } = require('../brain/runlog/trace')
const P = require('../brain/nav/travel/plan')
const TH = require('./travel.helpers')
const { tmp, clock } = require('./worldmem.helpers')

const MIN = 60000
const posKey = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`

function rig(o = {}) {
  const dir = tmp('forward-pursue-'), c = clock(o.t0 || Date.UTC(2026, 11, 11, 10, 0, 0))
  const realNow = Date.now; Date.now = () => c.t
  const mem = W.open({ dir: path.join(dir, 'memory'), world: { id: 'forward-test-world', source: 'explicit' }, player: 'ozogo444', now: c.now, saveDelayMs: 5 })
  const learner = createLearner({ now: c.now })
  const calls = { recall: 0, estimate: 0, goto: [], gather: [], fetch: [], tunnel: [], kill: 0, siteChanged: [] }
  const worldSpy = new Proxy(mem, { get: (t, k) => (k === 'recall' ? (q) => { calls.recall++; return t.recall(q) } : typeof t[k] === 'function' ? t[k].bind(t) : t[k]) })
  const bag = { raw_iron: 0, torch: 20, stone_pickaxe: 1, iron_pickaxe: 0, bread: 10 }
  const notes = []
  const G = { state: { home: [0, 64, 0], mine: null }, cool: {}, note: (m) => notes.push(m), save() {}, log: [] }
  const pos = o.pos || new Vec3(0.5, 20, 0.5)
  const bot = { entity: { position: pos }, entities: {}, version: '1.21.6', username: 'OzoGo444', inventory: { items: () => [] }, time: { timeOfDay: 4000 }, game: { dimension: 'overworld' }, _memory: { world: worldSpy } }
  if (o.trace) { const tdir = path.join(dir, 'runlog'); fs.mkdirSync(tdir, { recursive: true }); bot._runInfo = { trace: createTraceRecorder({ dir: tdir, now: c.now, botName: 'OzoGo444', pid: 1 }) } }
  // the world as it really is (what the stubs read), which the memory only knows from what it saw
  const sim = {
    sites: new Map(),          // key -> { pos, left }
    chests: new Map(),         // key -> { pos, items }
    privateChests: new Set(),
    walkSecs: (a, b) => Math.hypot(a.x - b.x, a.z - b.z) / 4.3,
    blocked: () => false,
    branch: { gain: 2, ms: 150000 },
    gatherMsPerUnit: 15000
  }
  const count = (n) => bag[n] || 0
  const S = {
    bot, goals: { GoalNear: class { constructor(x, y, z, r) { Object.assign(this, { x, y, z, r }) } } }, v: (x, y, z) => new Vec3(x, y, z),
    dist: (p) => bot.entity.position.distanceTo(p), count, has: (n) => count(n) > 0, toolTier: () => 3, foodPoints: () => o.food == null ? 16 : o.food, freeSlots: () => o.slots == null ? 20 : o.slots,
    check() {}, wait: async () => {}, craft: async () => false, smelt: async () => 0, pickup: async () => 0, stepDeadline: o.stepDeadline || 0,
    kill: async () => { calls.kill++ }, noDigAt: (p) => !!(o.noDig && o.noDig(p)),
    contract: { env: { isPrivate: (p) => sim.privateChests.has(posKey(p)) } },
    learn: { estimate: (q) => { calls.estimate++; return learner.estimate(q) }, siteChanged: (id, x) => { calls.siteChanged.push(id); return learner.siteChanged(id, x) } },
    goto: async (g, opt = {}) => {
      calls.goto.push({ x: g.x, y: g.y, z: g.z, opt })
      const from = bot.entity.position, to = { x: g.x, y: g.y, z: g.z }
      if (sim.blocked(to)) { c.adv(30000); return { ok: false, err: 'no path' } }
      c.adv(sim.walkSecs(from, to) * 1000); bot.entity.position = new Vec3(g.x + 0.5, g.y, g.z + 0.5); return { ok: true }
    },
    gather: async (re, n, opt = {}) => {
      const here = bot.entity.position
      calls.gather.push({ n, opt, at: { x: Math.floor(here.x), y: Math.floor(here.y), z: Math.floor(here.z) } })
      const s = [...sim.sites.values()].find(q => Math.hypot(q.pos.x - here.x, q.pos.z - here.z) <= 12 && Math.abs(q.pos.y - here.y) <= 6)
      const got = s ? Math.min(n, s.left) : 0
      c.adv(Math.max(1, got || 1) * sim.gatherMsPerUnit); if (s) s.left -= got; bag.raw_iron += got
      // what the skill contract would have measured and told the learner (a checked attempt with its gain)
      learner.model.record({ skill: 'gather', subject: 'iron_ore', terrain: 'level', richness: s ? 'rich' : 'depleted', siteId: bucket([here.x, here.y, here.z]), dim: 'overworld', units: n, status: got >= n ? 'success' : got > 0 ? 'partial' : 'failure', verified: 'checked', ran: true, ms: Math.max(1, got || 1) * sim.gatherMsPerUnit, gain: got, asked: n })
      return got
    },
    fetch: async (where, items, opt = {}) => {
      calls.fetch.push({ where, items, opt })
      if (opt.allowed !== true) return 0
      const ch = sim.chests.get(posKey(where)); if (!ch) return 0
      const want = items[0]; const got = Math.min(want.count, ch.items[want.name] || 0); ch.items[want.name] -= got; bag[want.name] = (bag[want.name] || 0) + got; c.adv(8000); return got
    }
  }
  const M = {
    tunnel: async (dir4, len, opt) => { calls.tunnel.push({ dir: dir4, len }); const gain = typeof sim.branch.gain === 'function' ? sim.branch.gain() : sim.branch.gain; c.adv(sim.branch.ms); bag.raw_iron += gain; return { len: 30, reason: gain ? 'target' : 'length' } }
  }
  fs.writeFileSync(path.join(dir, 'goals.json'), JSON.stringify([['raw_iron', o.need || 4]]))
  let travel = null
  const api = { statePath: (f) => path.join(dir, f), now: c.now, worldId: o.noIdentity ? undefined : 'forward-test-world', profile: { get: () => ({ name: 'ozogo444' }) }, nav: { get travel() { return travel } } }
  const make = () => require('../brain/autopilot/pursue')(G, S, M, api, () => {}, { daylightOk: () => true, ...(o.helpers || {}) })
  const r = {
    dir, c, mem, learner, calls, bag, notes, G, bot, sim, S, M, api, make, step: null,
    setTravel: (t) => { travel = t },
    // a remembered iron mine: `n` ore blocks, seen from 3 blocks away, and the world really holds `real` of them
    seeMine(p, n = 8, real = n) {
      const eye = { x: p.x, y: p.y + 1.6, z: p.z - 3 }
      for (let i = 0; i < n; i++) mem.observeBlock({ pos: { x: p.x + (i % 2), y: p.y + (i >> 1) % 2, z: p.z + (i >> 2) }, name: 'iron_ore', via: 'sight', eye })
      sim.sites.set(posKey(p), { pos: p, left: real })
    },
    // the bot walked from here to there in `secs` (the world memory keeps the leg)
    walkedLeg(from, to, secs, times = 3) { for (let i = 0; i < times; i++) mem.observeTravel({ from, to, ms: secs * 1000, ok: true, via: 'walked' }) },
    // n measured gathers at a place, as the contract would have taught the learner
    teach(p, { n = 8, ok = n, units = 4, msPerUnit = 15000 } = {}) {
      for (let i = 0; i < n; i++) { const g = i < ok ? units : 1; learner.model.record({ skill: 'gather', subject: 'iron_ore', terrain: 'level', richness: 'rich', siteId: bucket([p.x, p.y, p.z]), dim: 'overworld', units, status: i < ok ? 'success' : 'partial', verified: 'checked', ran: true, ms: units * msPerUnit, gain: g, asked: units }) }
    },
    put(pos) { bot.entity.position = new Vec3(pos.x + 0.5, pos.y, pos.z + 0.5) },
    mode(m) { process.env.AUTOPILOT_FORWARD = m; c.adv(3000) },
    async run() { r.step = r.step || make(); const t0 = c.t; const out = await r.step.run(); return { out, ms: c.t - t0 } },
    close() { Date.now = realNow; delete process.env.AUTOPILOT_FORWARD; try { r.step && r.step.forward && r.step.forward.dispose && r.step.forward.dispose() } catch { } try { mem.dispose && mem.dispose() } catch { } },
    traceRows: () => { try { return fs.readFileSync(path.join(dir, 'runlog', 'trace.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) } catch { return [] } }
  }
  return r
}

// a travel network over a made-up chain of camps at the mine's depth, every leg walked there and back, so the planner has verified routes
function network(rows, { times = 8 } = {}) {
  const t = TH.open({ world: { id: 'forward-test-world' }, player: 'ozogo444' })
  const names = Object.keys(rows)
  for (let i = 0; i + 1 < names.length; i++) {
    const a = rows[names[i]], b = rows[names[i + 1]], mid = [(a[0] + b[0]) / 2, a[1], (a[2] + b[2]) / 2 + 4]
    for (let k = 0; k < times; k++) {            // each leg walked there and back several times: the network's reliability grows with every verified walk
      t.net.recordJourney(TH.journey([a, mid, b], { from: names[i], to: names[i + 1], foodDrop: 0 })); t.c.adv(60000)
      t.net.recordJourney(TH.journey([b, mid, a], { from: names[i + 1], to: names[i], foodDrop: 0 })); t.c.adv(60000)
    }
  }
  const handle = { route: (to, o = {}) => P.route(t.net, o.from, to, { bag: { items: { bread: 12 } }, supplies: false }) }
  return { ...t, handle }
}

module.exports = { rig, network, MIN, posKey }
