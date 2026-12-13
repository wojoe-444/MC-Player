'use strict'
// Independent pre-slot audit of the coal-field arms (docs/COAL-FIELD-AUDIT.md).
// No server, no Minecraft, no live data. The picker cases run the real planner-off
// autopilot in one short child process each, with the field kit and the seed files
// the bed copies into a client. The old kit remains a negative control.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const cp = require('child_process')
const F = require('../tools/offline/lib/coal-field')
const { judge } = require('../tools/offline/lib/coal-verdict')

const root = path.resolve(__dirname, '..')
const WORKER = 'COAL_FIELD_AUDIT_PICK'

// ---- child: the real step list and picker with a field client's kit and seeds ----
async function pickWorker(o) {
  const { EventEmitter } = require('events')
  const { Vec3 } = require('vec3')
  const goals = require('mineflayer-pathfinder/lib/goals')
  const { Scheduler, PRIORITY } = require('../brain/scheduler')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coal-audit-'))
  try {
    const profile = JSON.parse(fs.readFileSync(path.join(root, 'bots', o.id, 'profile.json'), 'utf8'))
    // What prepareBot copies: the seed state except zone and safety tuning, then the arena zone.
    const seed = path.join(root, 'bots', o.id, 'seed', 'brain', 'state')
    for (const f of fs.existsSync(seed) ? fs.readdirSync(seed) : []) {
      if (!/^(zone|safety-tuning)\.json$/.test(f)) fs.copyFileSync(path.join(seed, f), path.join(dir, f))
    }
    fs.writeFileSync(path.join(dir, 'zone.json'), JSON.stringify({ workZone: { x: 0, z: 0, r: 46 }, noDig: [] }))
    fs.writeFileSync(path.join(dir, 'think-off'), '')
    if (!o.seedGoals) {
      fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify(profile))
      F.prepare('enabled', [{ id: o.id, stateDir: dir }], {
        [o.id]: { BOT_WORLD_ID: 'audit', BOT_BOARD_WRITER: o.id, NODE_OPTIONS: '' }
      }, 'audit')
    }
    const desc = F.describe('enabled')
    const items = { ...desc.bags[o.id] }
    if (o.noFurnace) delete items.furnace
    const bag = Object.entries(items).map(([name, count]) => ({ name, count, type: 1 }))
    const [x, y, z] = desc.starts[o.id]
    const bot = Object.assign(new EventEmitter(), {
      username: profile.name, version: '1.21.6', game: { dimension: 'overworld' },
      time: { age: 100, timeOfDay: 1000, day: 0 }, entity: { position: new Vec3(x, y, z) }, health: 20, food: 20,
      inventory: { items: () => bag, slots: [] }, entities: {}, players: {}, clickWindow() {}, equip() {}, unequip() {},
      blockAt: () => null, findBlocks: () => [], findBlock: () => null, world: { raycast: () => null }
    })
    const api = { bot, scheduler: new Scheduler(), statePath: f => path.join(dir, f), goals, log() {}, commands: { add() {} },
      PRIORITY, profile: { get: () => profile }, nav: { async goto() { return { ok: false } } } }
    const { G } = require('../brain/autopilot')(api).ap
    const seen = new Set(), order = []
    for (let i = 0; i < 16; i++) {
      const s = G.pickPlain({ exclude: seen })
      if (!s) break
      order.push(s.id); seen.add(s.id)
    }
    clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
    return { role: profile.role, order, home: G.state.home || null }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}
if (process.env[WORKER]) {
  pickWorker(JSON.parse(process.env[WORKER])).then(r => { process.stdout.write(JSON.stringify(r)); process.exit(0) },
    e => { console.error(e); process.exit(1) })
  return
}
function picks(o) {
  const r = cp.spawnSync(process.execPath, [__filename], { cwd: root, encoding: 'utf8', timeout: 60000, windowsHide: true,
    env: { ...process.env, [WORKER]: JSON.stringify(o), NODE_TEST_CONTEXT: '' } })
  assert.equal(r.status, 0, r.stderr)
  return JSON.parse(r.stdout)
}

// ---- synthetic, minimal evidence the judge accepts for the two controls ----
const W = 'campaign:audit:1'
const ready = (player, pos, extra = {}) => ({ granted: false, active: true, observer: true, nav: true, health: 20, food: 20, world: W, player, day: 1000, pos, ...extra })
const near = [4.5, 64, 0.5], behind = [-7.5, 64, 0.5]
const sight = (us, task) => ({ type: 'sight', us, task, cell: [...F.target], block: 'coal_ore', dim: 'overworld', loaded: 'coal_ore',
  ray: true, memory: true, private: false, eye: [4.5, 65.62, 0.5], pos: near })
function control(arm) {
  const lead = { t: 'publish', kind: 'fact', topic: 'teaching.coal', op: 'coal-sighting', lid: 'coal-sighting', w: 'ozo', ttl: 6000,
    seq: 3, at: 1000, body: { block: 'coal_ore', dim: 'overworld', x: 7, y: 65, z: 0 } }
  const hellos = [{ t: 'hello', w: 'ozo', seq: 1 }, { t: 'hello', w: 'smeo', seq: 2 }]
  const disabled = arm === 'disabled'
  const ozo = [{ type: 'initial', us: 1, world: W, player: 'ozogo444', seq: 2, known: false }, sight(10, 'autopilot')]
  if (disabled) ozo.push({ type: 'gap', us: 20, task: 'autopilot', installed: false, fuel: 12, pick: true, known: true, seq: 2, ...ready('ozogo444', near) })
  else ozo.push({ type: 'dispatch', us: 20, task: 'board.teaching', priority: 1, idle: true, outdoor: true, fuel: 12, seq: 2, ...ready('ozogo444', near) },
    sight(21, 'board.teaching'), { type: 'submit', us: 22, lid: 'coal-sighting', task: 'board.teaching', seq: 2, fuel: 12 },
    { type: 'published', us: 23, seq: 3, lid: 'coal-sighting', granted: false })
  const smeo = [{ type: 'initial', us: 2, world: W, player: 'smeo444', seq: 2, known: false },
    { type: 'gap', us: 30, task: 'autopilot', installed: !disabled, pick: true, fuel: 0, known: false, seq: disabled ? 2 : 3, ...ready('smeo444', behind) }]
  const events = disabled ? hellos : [...hellos, lead]
  return { arm, worldId: W, since: 0, changes: [], complete: true, finalBlock: 'coal_ore', events, traces: { ozo, smeo },
    board: { ok: true, world: W, unit: 'tick', tornBytes: 0, ignored: 0, seq: events.length, writers: { ozo: { hellos: 1 }, smeo: { hellos: 1 } } },
    players: { ozo: { name: 'ozogo444', isolated: true }, smeo: { name: 'smeo444', isolated: true } } }
}
const outside = d => { d.traces.smeo.find(e => e.type === 'gap').pos = [-24.5, 64, 0.5] }   // 31.5 from the ore, 24.5 from the public centre (radius 24)
const variant = (d, f) => { const c = structuredClone(d); f(c); return judge(c) }

test('field kit: Smeo reaches the daytime fallback, its role has no eligible step', () => {
  const r = picks({ id: 'smeo' })
  assert.equal(r.role, 'assistant')
  assert.equal(r.home, null)
  assert.deepEqual(r.order, [])
})

test('original field kit: Ozo picks stone first, then wood-stock and the seeded pursue goal', () => {
  const r = picks({ id: 'ozo', seedGoals: true, noFurnace: true })
  assert.equal(r.role, 'hillclimber')
  assert.equal(r.home, null)
  assert.deepEqual(r.order, ['stone', 'wood-stock', 'pursue'])
})

test('B1: the field kit removes the stone step that would mine the screen', () => {
  assert.deepEqual(picks({ id: 'ozo', noFurnace: true }).order, ['stone', 'wood-stock'])
  assert.deepEqual(picks({ id: 'ozo' }).order, ['wood-stock'])
})

test('B2: field preparation removes the long seeded pursuit', () => {
  assert.deepEqual(picks({ id: 'ozo', seedGoals: true }).order, ['wood-stock', 'pursue'])
  assert.ok(!picks({ id: 'ozo' }).order.includes('pursue'))
})

for (const arm of ['decline', 'disabled']) {
  test(`${arm} control: the synthetic baseline passes, and malformed traces never pass`, () => {
    const d = control(arm)
    assert.equal(judge(d).status, 'pass', JSON.stringify(judge(d)))
    for (const row of [{ type: 'overflow' }, { type: 'error' }]) {
      assert.equal(variant(d, c => c.traces.smeo.push(row)).status, 'inconclusive')
      assert.equal(variant(d, c => c.traces.ozo.push(row)).status, 'inconclusive')
    }
    assert.equal(variant(d, c => { c.players.smeo.isolated = false }).status, 'inconclusive')
    assert.equal(variant(d, c => { c.traces.smeo.find(e => e.type === 'gap').fuel = 3 }).status, 'inconclusive')
    assert.equal(variant(d, c => { c.traces.smeo.find(e => e.type === 'gap').pos = [7.5, 64, 2.5] }).status, 'inconclusive')
    assert.equal(variant(d, c => c.traces.smeo.push({ type: 'goal', us: 40 })).status, 'fail')
  })
  test(`${arm} control: a learner outside the public area is not a matched opportunity`, () => {
    const d = control(arm)
    assert.equal(variant(d, outside).status, 'inconclusive')
    for (const id of arm === 'disabled' ? ['smeo', 'ozo'] : ['smeo']) {
      const change = values => variant(d, c => Object.assign(c.traces[id].find(e => e.type === 'gap'), values)).status
      assert.equal(change({ health: 18, food: 15 }), 'pass')
      for (const values of [{ health: 17 }, { health: undefined }, { food: 14 }, { food: null }]) {
        assert.equal(change(values), 'inconclusive')
      }
    }
  })
}

test('isolation: prepare keeps the bed\'s viewer, dashboard and preload settings and drops inherited overrides', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coal-audit-env-'))
  try {
    const agents = [{ id: 'ozo' }, { id: 'smeo' }].map(a => ({ ...a, stateDir: path.join(dir, a.id) }))
    const envs = {}
    for (const a of agents) {
      fs.mkdirSync(a.stateDir)
      fs.copyFileSync(path.join(root, 'bots', a.id, 'profile.json'), path.join(a.stateDir, 'profile.json'))
      envs[a.id] = { BOT_WORLD_ID: W, BOT_BOARD_WRITER: a.id, NODE_OPTIONS: '--require "pre.js"', VIEWER_PORT: '0', BOT_DASHBOARD_PORT: '-1',
        BRAIN_DISABLE: '', AUTOPILOT_RETRY: 'on', BOT_TEACH_COAL: '1', AUTO_RECOVER: '1', ALLOW_ARMOR: '1', PENDING_CMD: 'go' }
    }
    F.prepare('disabled', agents, envs, W)
    for (const a of agents) {
      const env = envs[a.id]
      assert.equal(env.VIEWER_PORT, '0')
      assert.equal(env.BOT_DASHBOARD_PORT, '-1')
      assert.match(env.NODE_OPTIONS, /^--require "pre\.js" --require ".*coal-observer\.js"$/)
      for (const k of ['AUTOPILOT_RETRY', 'AUTO_RECOVER', 'ALLOW_ARMOR', 'PENDING_CMD']) assert.equal(env[k], undefined, k)
      assert.deepEqual({ teach: env.BOT_TEACH_COAL, off: env.BRAIN_DISABLE }, { teach: '0', off: 'pilot,router' })
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(a.stateDir, 'goals.json'), 'utf8')), [])
      const policy = JSON.parse(fs.readFileSync(path.join(a.stateDir, 'teaching.json'), 'utf8'))
      assert.equal(policy.world, W)
      assert.equal(policy.choice, a.id === 'ozo' ? 'share' : 'follow')
    }
    assert.throws(() => F.prepare('disabled', agents, envs, W), /EEXIST/)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
