'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { rig, Vec3 } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSkills = require('../brain/autopilot/skills')

const v = (...a) => new Vec3(...a)
const STAIR = 25

function build(s, { cap, route, branch: BRANCH }) {
  s.fill(-90, 30, -6, 6, 64, 6, 'stone')
  s.ladder(0, 40, 64, 0, 'west')
  for (let x = -1; x >= -BRANCH; x--) { s.clear(x, 40, 0); s.clear(x, 41, 0) }
  s.set(0, 42, 0, cap)
  if (route !== 'sealed') {
    s.clear(-BRANCH, 42, 0) // headroom for the first step up
    for (let k = 1; k <= STAIR; k++) for (let dy = 0; dy < 3; dy++) s.clear(-BRANCH - k, 40 + k + dy, 0)
    if (route === 'plugged') s.fill(-BRANCH - 12, 52, 0, -BRANCH - 12, 54, 0, 'stone')
    if (route === 'magma') s.set(-BRANCH - 12, 51, 0, 'magma_block')
  }
}

async function setup(t, { cap = 'bedrock', route = 'walkable', branch = 3, inv = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capped-shaft-'))
  const registry = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  t.after(() => {
    if (registry === undefined) delete process.env.BOT_REGISTRY
    else process.env.BOT_REGISTRY = registry
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const r = await rig({
    make: makeLab, pos: [0.5, 40, 0.5], bounds: { x0: -90, x1: 6, y0: 30, y1: 90, z0: -6, z1: 6 },
    inv: { ladder: 6, cobblestone: 8, stone_pickaxe: 1, raw_iron: 2, bread: 8, ...inv }
  }, s => build(s, { cap, route, branch }), { config: { escalate: true } })
  t.after(() => r.close())
  const { sim, bot, nav } = r
  const start = Date.now()
  t.mock.method(Date, 'now', () => start + sim.now())
  const timers = new Set(), clear = global.clearTimeout
  t.mock.method(global, 'setTimeout', (fn, ms = 0, ...args) => {
    const h = { at: sim.now() + Math.max(0, ms), fn, args, unref: () => h, ref: () => h, hasRef: () => false }
    timers.add(h)
    return h
  })
  t.mock.method(global, 'clearTimeout', h => { if (!timers.delete(h)) clear(h) })
  bot.on('physicsTick', () => {
    for (const h of [...timers]) if (h.at <= sim.now() && timers.delete(h)) h.fn(...h.args)
  })
  bot.clickWindow = async () => {}
  bot.inventory.emptySlotCount = () => 20
  const walks = [], logs = [], navLogs = r.logs
  const handle = {
    nav, reach: nav.reach,
    async goto(goal, opts) {
      const t0 = sim.ticks, res = await nav.goto(goal, opts)
      walks.push({ to: [goal.x, goal.y, goal.z], ok: res.ok, err: res.err, ms: opts.ms, escalate: opts.escalate, startAtDig: opts.startAtDig, ticks: sim.ticks - t0 })
      return res
    }
  }
  const api = { nav: handle, say() {}, statePath: f => path.join(dir, f), log(tag, msg) { logs.push(sim.ticks + ' ' + tag + ' ' + msg) } }
  const S = makeSkills({ bot, api, log: api.log })
  bot._lastResyncAt = Infinity
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
  S.ctx = {
    aborted: false,
    checkpoint() { if (this.aborted) throw Object.assign(new Error('owner cancelled'), { name: 'AbortError' }) },
    sleep: ms => new Promise(resolve => {
      const end = sim.now() + ms
      const tick = () => { if (sim.now() >= end) { bot.off('physicsTick', tick); resolve() } }
      bot.on('physicsTick', tick)
    })
  }
  Object.assign(api, { pid: 101, now: () => Date.now(), profile: { get: () => ({ role: 'hillclimber', steps: null }) } })
  const M = require('../brain/autopilot/mining')(S, api, () => {})
  const G = require('../brain/autopilot/goals')(S, M, api, (tag, msg) => { if (tag === 'GOAL_ERR') throw Error(msg) })
  t.after(() => G.dispose())
  G.state.home = [4, 65, 0]
  const join = path.join
  const paths = t.mock.method(path, 'join', (...parts) => parts.at(-1) === 'bots-sleep.json' ? join(dir, 'bots-sleep.json') : join(...parts))
  try { require('../brain/autopilot/plan')(G, S, M, api, api.log) } finally { paths.mock.restore() }
  const L = M.LD
  const record = { id: 'OzoGo444-0,0', by: bot.username, entry: [0, 65, 0], wall: [1, 0], bottom: [0, 40, 0], at: 0, levels: [], digging: false, end: 'target' }
  L.putShaft(record)
  const shaft = { ...record, expedition: true }
  let forward = 0
  bot.on('physicsTick', () => { if (bot.controlState.forward) forward++ })
  async function drive(fn, maxTicks = 6000) {
    let done = false, val, err
    const t0 = sim.ticks, f0 = forward
    fn().then(x => { val = x }, e => { err = e }).finally(() => { done = true })
    await sim.run(() => done, maxTicks)
    assert.ok(done, 'did not finish within ' + maxTicks + ' ticks: ' + logs.slice(-8).join(' | '))
    if (err) throw err
    return { val, ticks: sim.ticks - t0, forward: forward - f0, at: sim.cell().toArray() }
  }
  return { ...r, S, L, G, M, record, shaft, walks, logs, navLogs, drive }
}

function put(sim, bot, x, y, z, name) {
  const old = bot.blockAt(v(x, y, z))
  if (name === 'air') sim.clear(x, y, z)
  else sim.set(x, y, z, name)
  bot.emit('blockUpdate', old, bot.blockAt(v(x, y, z)))
}
const climbs = logs => logs.filter(l => /climb stopped/.test(l)).length
const nested = logs => logs.filter(l => /PLAN up the laddered shaft/.test(l)).length
const out = (L, shaft, bot) => bot.entity.onGround && bot.entity.position.y >= 65 && !L.inColumn(shaft)
function untouched(sim, walks) {
  assert.deepEqual([sim.dug, sim.placed, sim.refused], [[], [], []])
  for (const w of walks) assert.deepEqual([w.escalate, w.startAtDig], [false, false])
}

for (const branch of [3, 35]) test('capped climb leaves by a walkable alternate route, branch ' + branch, async t => {
  const { L, shaft, walks, logs, drive, sim, bot } = await setup(t, { branch })
  const res = await drive(() => L.up(shaft))
  assert.equal(res.val, true)
  assert.ok(out(L, shaft, bot))
  assert.deepEqual(res.at, [1, 65, 0])
  assert.deepEqual([climbs(logs), nested(logs)], [1, 0])
  assert.ok(bot._shaftFail[shaft.id] > 0)
  assert.deepEqual(walks[0].to, [1, 65, 0])
  assert.equal(walks[0].ms, 20000)
  assert.equal(walks[0].err, 'timeout')
  assert.ok(walks.at(-1).ok)
  assert.ok(res.ticks < (branch === 3 ? 850 : 1100), String(res.ticks))
  untouched(sim, walks)
})

for (const route of ['sealed', 'plugged', 'magma']) test('capped climb with a ' + route + ' route stays in the column', async t => {
  const { L, shaft, walks, logs, navLogs, drive, sim, bot } = await setup(t, { route })
  for (let i = 1; i <= 2; i++) {
    const res = await drive(() => L.up(shaft))
    assert.equal(res.val, false)
    assert.deepEqual(res.at, [0, 40, 0])
    assert.ok(L.inColumn(shaft))
    assert.ok(res.forward <= 205, String(res.forward))
    assert.deepEqual([climbs(logs), nested(logs)], [i, 0])
  }
  assert.ok(walks.length >= 2 && walks.every(w => !w.ok && w.err === 'no path'))
  assert.ok(navLogs.some(l => /something solid is in the column at y42/.test(l)))
  untouched(sim, walks)
})

test('a route that closes mid-walk ends the return without digging', async t => {
  const { L, shaft, walks, drive, sim, bot } = await setup(t, { branch: 10 })
  let closed = 0
  bot.on('physicsTick', () => {
    if (!closed && bot.entity.position.x < -15) { closed = sim.ticks; for (let y = 52; y <= 54; y++) put(sim, bot, -22, y, 0, 'stone') }
  })
  const first = await drive(() => L.up(shaft))
  assert.ok(closed)
  assert.equal(first.val, false)
  assert.ok(first.at[1] <= 41, String(first.at))
  const second = await drive(() => L.up(shaft))
  assert.equal(second.val, false)
  assert.deepEqual(second.at, [0, 40, 0])
  untouched(sim, walks)
})

test('a route that opens between returns is taken on the retry', async t => {
  const { L, shaft, walks, logs, drive, sim, bot } = await setup(t, { route: 'plugged', branch: 10 })
  assert.equal((await drive(() => L.up(shaft))).val, false)
  for (let y = 52; y <= 54; y++) put(sim, bot, -22, y, 0, 'air')
  const res = await drive(() => L.up(shaft))
  assert.equal(res.val, true)
  assert.ok(out(L, shaft, bot))
  assert.deepEqual([climbs(logs), nested(logs)], [2, 0])
  untouched(sim, walks)
})

test('a cap cleared between returns is laddered and climbed', async t => {
  const { L, shaft, walks, drive, sim, bot } = await setup(t, { route: 'sealed' })
  assert.equal((await drive(() => L.up(shaft))).val, false)
  const before = walks.length
  put(sim, bot, 0, 42, 0, 'air')
  const res = await drive(() => L.up(shaft))
  assert.equal(res.val, true)
  assert.deepEqual(res.at, [1, 65, 0])
  assert.equal(walks.length, before)
  assert.deepEqual(sim.placed.map(p => [p.name, p.at]), [['ladder', [0, 42, 0]]])
  assert.deepEqual([sim.dug, sim.refused], [[], []])
})

test('a plain shaft climb under a cap places no ladder into the block', async t => {
  const { L, record, drive, sim } = await setup(t, { route: 'sealed' })
  assert.equal((await drive(() => L.up(record))).val, false)
  assert.deepEqual([sim.dug, sim.placed, sim.refused], [[], [], []])
})

test('the next trip tries the same capped shaft once from the top, then holds', async t => {
  const { L, G, shaft, record, walks, logs, drive, sim, bot } = await setup(t, { inv: { torch: 32 } })
  assert.equal((await drive(() => L.up(shaft))).val, true)
  G.mission.optIn(true)
  assert.ok(G.mission.begin('iron-expedition').ok)
  const iron = G.steps.find(s => s.id === 'iron')
  const w0 = walks.length, c0 = climbs(logs)
  const trip = await drive(() => iron.run(), 8000)
  assert.equal(trip.val, false)
  assert.equal(G.stepWhy, 'no path to registered shaft bottom')
  assert.equal(G.state.mine.shaft, record.id)
  assert.ok(trip.ticks < 450, String(trip.ticks))
  assert.ok(out(L, shaft, bot))
  assert.equal(climbs(logs), c0)
  assert.deepEqual(walks.slice(w0).map(w => w.to), [[1, 65, 0]])
  for (let i = 0; i < 2; i++) {
    assert.equal((await drive(() => iron.run())).ticks, 1)
    assert.equal(G.stepWhy, 'waiting for shaft entry to change')
  }
  untouched(sim, walks)
})

test('owner cancellation during the alternate walk stops the return', async t => {
  const { L, S, shaft, walks, drive, sim, bot } = await setup(t, { branch: 10 })
  bot.on('physicsTick', () => { if (bot.entity.position.x < -12) S.ctx.aborted = true })
  await assert.rejects(drive(() => L.up(shaft)), { name: 'AbortError' })
  const at = sim.cell()
  assert.equal(walks.length, 1)
  assert.equal(walks[0].err, 'aborted')
  assert.equal(bot.pathfinder.goal, null)
  await sim.settle(20)
  assert.ok(sim.cell().distanceTo(at) < 2)
  untouched(sim, walks)
})

test('the step deadline ends the alternate walk', async t => {
  const { L, S, shaft, walks, drive, sim } = await setup(t, { branch: 10 })
  S.stepDeadline = Date.now() + 20000
  await assert.rejects(drive(() => L.up(shaft)), { name: 'StepTimeout' })
  assert.equal(S.stepDeadline, 0)
  assert.equal(walks.length, 1)
  untouched(sim, walks)
})
