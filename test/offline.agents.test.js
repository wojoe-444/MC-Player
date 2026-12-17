// tools/offline, two agents in one campaign world (issue #461): the roster and its isolation, the lifecycle of each bot, per-player state, scoring and memory across resumes.
// Synthetic temp folders and fake processes only: no Minecraft, no server, no network, no live data. (The server end of it is the smoke trial recorded in docs/OFFLINE-CAMPAIGN.md.)
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib')
const { spawnSync } = require('child_process')
const Cp = require('../tools/offline/lib/campaign')
const CR = require('../tools/offline/lib/campaign-run')
const Ag = require('../tools/offline/lib/agents')
const { createSupervisor } = require('../tools/offline/lib/supervisor')
const R = require('../tools/offline/lib/runner')
const Fx = require('../tools/offline/lib/fixture')
const Wd = require('../tools/offline/worlds')
const WM = require('../brain/memory/world')
const { scenarios } = require('../tools/offline/scenarios')

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'offline-agents-test-'))
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* os cleans it */ } })
let n = 0
const fresh = (label = 't') => { const d = path.join(TMP, `${label}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d }

// ---- synthetic level.dat and playerdata (gzipped NBT), as in offline.campaign-run.test.js
const N = {
  str: (s) => { const b = Buffer.from(s, 'utf8'), h = Buffer.alloc(2); h.writeUInt16BE(b.length); return Buffer.concat([h, b]) },
  named: (t, name, payload) => Buffer.concat([Buffer.from([t]), N.str(name), payload]),
  i32: (v) => { const b = Buffer.alloc(4); b.writeInt32BE(v); return b }, i64: (v) => { const b = Buffer.alloc(8); b.writeBigInt64BE(BigInt(v)); return b }, f64: (v) => { const b = Buffer.alloc(8); b.writeDoubleBE(v); return b },
  compound: (...kids) => Buffer.concat([...kids, Buffer.from([0])]),
  list: (type, items) => Buffer.concat([Buffer.from([type]), N.i32(items.length), ...items]),
}
const gz = (root) => zlib.gzipSync(Buffer.concat([Buffer.from([10]), N.str(''), root]))
const levelDat = ({ seed = 7, version = '1.21.6', name = 'world', time = 1000, day = 1000 } = {}) => gz(N.compound(N.named(10, 'Data', N.compound(N.named(8, 'LevelName', N.str(name)), N.named(3, 'DataVersion', N.i32(4435)), N.named(4, 'Time', N.i64(time)), N.named(4, 'DayTime', N.i64(day)),
  N.named(10, 'WorldGenSettings', N.compound(N.named(4, 'seed', N.i64(seed)))), N.named(10, 'Version', N.compound(N.named(8, 'Name', N.str(version))))))))
const playerDat = (items, pos = [0.5, 64, 0.5]) => gz(N.compound(N.named(9, 'Inventory', N.list(10, Object.entries(items).map(([id, c], i) => N.compound(N.named(1, 'Slot', Buffer.from([i])), N.named(8, 'id', N.str('minecraft:' + id)), N.named(3, 'count', N.i32(c)))))),
  N.named(9, 'Pos', N.list(6, pos.map(N.f64)))))

const TEAM = Ag.roster(['ozo', 'smeo']), OZO = TEAM[0], SMEO = TEAM[1]
function makeWorld(dir, { seed = 7, time = 1000, bags = { ozo: { oak_log: 5 }, smeo: { wheat: 3 } } } = {}) {
  fs.mkdirSync(path.join(dir, 'region'), { recursive: true }); fs.mkdirSync(path.join(dir, 'playerdata'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'level.dat'), levelDat({ seed, time, day: time }))
  for (const a of TEAM) fs.writeFileSync(path.join(dir, 'playerdata', a.uuid + '.dat'), playerDat(bags[a.id] || {}))
  fs.writeFileSync(path.join(dir, 'region', 'r.0.0.mca'), 'region-0'.repeat(40)); fs.writeFileSync(path.join(dir, 'session.lock'), 'held')
  return dir
}
// the folder of one bot: its configuration (profile, zone) beside its own memory and its own shared files
function makeBotState(dir, { id, profileName, goals = 'seed-goal' }) {
  fs.mkdirSync(path.join(dir, 'campaign-shared'), { recursive: true }); fs.mkdirSync(path.join(dir, 'telemetry'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({ name: profileName })); fs.writeFileSync(path.join(dir, 'zone.json'), '{"z":1}')
  fs.writeFileSync(path.join(dir, 'goals.json'), JSON.stringify({ goals })); fs.writeFileSync(path.join(dir, 'private.json'), JSON.stringify({ secretOf: id }))
  fs.writeFileSync(path.join(dir, 'campaign-shared', 'placed-blocks.json'), JSON.stringify([id]))
  return dir
}
const PROFILE = { ozo: 'OzoGo444', smeo: 'Smeo444' }

const SC = scenarios.find(s => s.name === 'grove-fresh-start'), WORLD = (({ set, ...w }) => w)(Wd.LEGACY_WORLD)
const PLAN = Fx.plan(SC, WORLD), CONFIG2 = CR.configOf({ sc: SC, world: WORLD, plan: PLAN, bot: 'ozo', bots: ['ozo', 'smeo'] })
const SEGMENT_OPTS = { agents: TEAM, config: CONFIG2 }

function setup2(o = {}) {
  const base = fresh('bed')
  const store = Cp.createStore({ root: path.join(base, 'campaigns'), bedDir: base, pollMs: 0, worldUp: o.worldUp || (() => ({ up: false, reasons: [] })), freeBytes: () => 1e12, limits: { minFreeBytes: 0 } })
  const made = CR.create(store, 'duo', { sc: SC, world: WORLD, plan: PLAN, agents: TEAM, bots: ['ozo', 'smeo'] })
  assert.ok(made.ok, JSON.stringify(made))
  return { base, store }
}
const RUN = (o = {}) => ({ id: 'run-1', seconds: 60, startedAtMs: Date.UTC(2026, 11, 11, 12), endedAtMs: Date.UTC(2026, 11, 11, 12, 1), minutes: 1, scale: 1, botRandom: null, scenario: SC.name, world: WORLD, bedVersion: 'v1', code: { commit: 'abc' }, profile: { bots: [] },
  deps: {}, stop: 'time', deaths: {}, inventory: { oak_log: 5 }, inventories: { ozo: { oak_log: 5 }, smeo: { wheat: 3 } }, blocks: { 'minecraft:oak_log': 40 }, manifest: { conditionKey: 'ck', runKey: 'rk' }, ...o })

// ======== the roster
test('roster: one bot keeps the historic account name for either profile; two bots each get an offline name of their own; no live name is ever used', () => {
  assert.deepStrictEqual(Ag.roster('ozo').map(a => a.username), ['OzoOffline'])
  assert.deepStrictEqual(Ag.roster(['smeo']).map(a => [a.id, a.username]), [['smeo', 'OzoOffline']], 'a single-bot run is exactly what it was, whatever the profile')
  assert.deepStrictEqual(TEAM.map(a => [a.id, a.username]), [['ozo', 'OzoOffline'], ['smeo', 'SmeoOffline']])
  assert.notStrictEqual(OZO.uuid, SMEO.uuid)
  assert.strictEqual(OZO.uuid, require('../tools/bench/lib/server').offlineUuid('OzoOffline'))
  for (const a of TEAM) assert.ok(!Ag.LIVE.includes(a.username.toLowerCase()) && /^[A-Za-z0-9_]{3,16}$/.test(a.username))
  assert.deepStrictEqual(Ag.parseBots('ozo,smeo'), ['ozo', 'smeo']); assert.deepStrictEqual(Ag.parseBots(undefined), ['ozo'])
  assert.throws(() => Ag.parseBots('ozo,ozo'), /twice/); assert.throws(() => Ag.parseBots('ozo,nobody'), /unknown bot/); assert.throws(() => Ag.roster(['ozo', 'ozo']), /twice/)
})
test('folders: one bot keeps <run>/bot; two bots get one folder each that never contain each other', () => {
  assert.strictEqual(Ag.botFolders('/r', Ag.roster('ozo')).ozo, path.join('/r', 'bot'))
  const f = Ag.botFolders('/r', TEAM)
  assert.deepStrictEqual(f, { ozo: path.join('/r', 'bots', 'ozo'), smeo: path.join('/r', 'bots', 'smeo') })
  assert.doesNotThrow(() => Ag.assertIsolated({ ozo: {}, smeo: {} }, f))
  assert.throws(() => Ag.assertIsolated({ ozo: {}, smeo: {} }, { ozo: path.join('/r', 'bots'), smeo: path.join('/r', 'bots', 'smeo') }), /share a folder/)
  assert.throws(() => Ag.assertIsolated({ ozo: {}, smeo: {} }, { ozo: '/r/x', smeo: '/r/x' }), /share a folder/)
})

// ======== environments: separate names and files, one port, no credentials
test('botEnv: each bot has its own account name and private files, both use the bed\'s one localhost port, and no credential reaches either', () => {
  const run = fresh('run'), keys = { MC_FRESH_MCA_TOKEN: 'x', GITHUB_TOKEN: 'y', ANTHROPIC_API_KEY: 'z', AWS_SECRET_ACCESS_KEY: 'w', MC_PASSWORD: 'p', GOOGLE_APPLICATION_CREDENTIALS: 'c' }, was = {}
  for (const [k, v] of Object.entries(keys)) { was[k] = process.env[k]; process.env[k] = v }
  try {
    const folders = Ag.botFolders(run, TEAM)
    const envs = Object.fromEntries(TEAM.map(a => [a.id, R.botEnv(run, 25630, { name: a.username, campaign: { id: 'cid', epoch: 1 }, sharedDir: Ag.sharedDirOf(folders[a.id]) })]))
    Ag.assertIsolated(envs, folders)
    assert.strictEqual(envs.ozo.MC_EMAIL, 'OzoOffline'); assert.strictEqual(envs.smeo.MC_EMAIL, 'SmeoOffline'); assert.strictEqual(envs.smeo.BENCH_NAME, 'SmeoOffline')
    for (const k of Ag.PRIVATE_KEYS.filter(k => !/^(MC_EMAIL|BENCH_NAME)$/.test(k))) assert.notStrictEqual(envs.ozo[k], envs.smeo[k], k + ' is private to each bot')
    for (const e of Object.values(envs)) {
      assert.strictEqual(e.MC_PORT, '25630'); assert.strictEqual(e.BENCH_PORT, '25630'); assert.strictEqual(e.BOT_DASHBOARD_PORT, '-1'); assert.strictEqual(e.VIEWER_PORT, '0', 'no fixed viewer or dashboard port to fight over')
      for (const k of Object.keys(keys)) assert.strictEqual(e[k], undefined, k + ' is not passed on')
      assert.strictEqual(e.BOT_WORLD_ID, 'campaign:cid:1', 'both play in one world; their memories differ by player, not by world')
    }
    assert.strictEqual(envs.ozo.BOT_WORLD_ID, envs.smeo.BOT_WORLD_ID)
    // the checks that guard the start refuse the opposite
    assert.throws(() => Ag.assertIsolated({ a: { MC_EMAIL: 'X' }, b: { MC_EMAIL: 'x' } }, {}), /share MC_EMAIL/)
    assert.throws(() => Ag.assertIsolated({ a: { BOT_SHARED: '/s' }, b: { BOT_SHARED: '/s' } }, {}), /share BOT_SHARED/)
    assert.throws(() => Ag.assertIsolated({ a: { GITHUB_TOKEN: 't' } }, {}), /credential-like/)
  } finally { for (const [k, v] of Object.entries(was)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } }
  // the preload that every bot process gets forces localhost, the bed's port and the offline account: a bot cannot reach Walter's LAN world by an env var
  const pre = fs.readFileSync(path.join(__dirname, '..', 'tools', 'bench', 'offline-preload.js'), 'utf8')
  assert.match(pre, /host: '127\.0\.0\.1', port: PORT, username: NAME, auth: 'offline'/)
})
test('secrets: a bot folder with an account, key or LAN-port file is found (and a borrowed node_modules link is never walked)', () => {
  const d = fresh('bot'); fs.mkdirSync(path.join(d, 'brain', 'state'), { recursive: true }); fs.writeFileSync(path.join(d, 'run.js'), '')
  assert.deepStrictEqual(Ag.findSecrets(d), [])
  fs.mkdirSync(path.join(d, 'auth-cache')); fs.writeFileSync(path.join(d, 'brain', 'state', 'lan-port.txt'), '50759'); fs.writeFileSync(path.join(d, 'bot.local.env'), 'MC_EMAIL=x')
  assert.deepStrictEqual(Ag.findSecrets(d).sort(), ['auth-cache', 'bot.local.env', 'brain/state/lan-port.txt'])
  const target = fresh('modules'); fs.writeFileSync(path.join(target, 'id.key'), 'k')
  const d2 = fresh('bot'); fs.symlinkSync(target, path.join(d2, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.deepStrictEqual(Ag.findSecrets(d2), [], 'a link is not followed')
  // a real prepareBot, from this checkout's code, leaves none in
  const C = require('../tools/offline/lib/code'), repo = path.join(__dirname, '..'), out = path.join(fresh('prep'), 'bot')
  C.prepareBot(out, { codeDir: repo, commit: null, modules: target, vendorModules: null, bot: 'smeo' })
  try { assert.deepStrictEqual(Ag.findSecrets(out), []); assert.strictEqual(Ag.playerOf(path.join(out, 'brain', 'state')), 'smeo444', 'the profile is Smeo\'s own') } finally { C.removeTree(out) }
})

// ======== the lifecycle of each bot
function fakeProcs() {
  let next = 100; const live = new Map(), killed = []
  return { live, killed, spawn: (id) => { const c = { id, pid: ++next, exitCode: null }; live.set(id, c); return c }, kill: (c) => { killed.push(c.pid); c.exitCode = 1 } }
}
test('supervisor: restarting one bot on request leaves the other\'s process alone; a crashed bot starts again; one that keeps crashing is given up on', () => {
  const f = fakeProcs(); let req = [], acked = []
  const sup = createSupervisor({ agents: TEAM, spawn: f.spawn, kill: f.kill, requests: () => req, ack: (r, o) => acked.push([r, o]), maxRestarts: 2 })
  sup.startAll()
  const pids0 = sup.pids(); assert.notStrictEqual(pids0.ozo, pids0.smeo)
  assert.deepStrictEqual(sup.tick(), [], 'nothing to do while both run')
  req = [{ agents: ['smeo'], why: 'test' }]
  const ev = sup.tick(); req = []
  assert.deepStrictEqual(ev.map(e => [e.id, e.event]), [['smeo', 'restart-requested']])
  assert.deepStrictEqual(f.killed, [pids0.smeo], 'only Smeo\'s process was killed')
  const pids1 = sup.pids(); assert.strictEqual(pids1.ozo, pids0.ozo, 'Ozo is the same process'); assert.notStrictEqual(pids1.smeo, pids0.smeo); assert.strictEqual(ev[0].from, pids0.smeo)
  assert.deepStrictEqual(acked[0][1], { restarted: ['smeo'], refused: [] })
  // a request for an agent this run does not have is refused, and still acknowledged
  req = [{ agents: ['nobody'] }]; const ev2 = sup.tick(); req = []
  assert.deepStrictEqual(ev2.map(e => e.event), ['restart-refused']); assert.deepStrictEqual(acked[1][1].restarted, []); assert.strictEqual(sup.pids().ozo, pids0.ozo)
  // Ozo crashes: it alone starts again; its crash count is its own
  f.live.get('ozo').exitCode = 3
  const ev3 = sup.tick(); assert.deepStrictEqual(ev3.map(e => [e.id, e.event]), [['ozo', 'exit'], ['ozo', 'restart']]); assert.strictEqual(sup.pids().smeo, pids1.smeo)
  const rep = sup.report(); assert.strictEqual(rep.ozo.restarts, 1); assert.strictEqual(rep.smeo.restarts, 0); assert.strictEqual(rep.smeo.requested, 1); assert.strictEqual(rep.ozo.requested, 0)
  // it keeps crashing: given up after maxRestarts, the other plays on
  for (let i = 0; i < 2; i++) { f.live.get('ozo').exitCode = 3; sup.tick() }
  assert.strictEqual(sup.report().ozo.gone, true); assert.strictEqual(sup.allGone(), false, 'one bot gone is not the end of the run')
  for (let i = 0; i < 3; i++) { f.live.get('smeo').exitCode = 3; sup.tick() }
  assert.strictEqual(sup.allGone(), true)
  sup.stopAll(); assert.ok(f.killed.length > 1)
})
test('supervisor: one agent behaves as the old loop did (five restarts, then the run ends)', () => {
  const f = fakeProcs(), sup = createSupervisor({ agents: [{ id: 'ozo' }], spawn: f.spawn, kill: f.kill })
  sup.startAll()
  for (let i = 1; i <= 5; i++) { f.live.get('ozo').exitCode = 1; sup.tick(); assert.strictEqual(sup.allGone(), false, 'restart ' + i) }
  f.live.get('ozo').exitCode = 1; sup.tick(); assert.strictEqual(sup.allGone(), true); assert.strictEqual(sup.report().ozo.restarts, 6)
})
test('restartEvidence: the bag before and after, and that the other bot kept its process and was sampled throughout', () => {
  const samples = { ozo: [], smeo: [] }
  for (let t = 3; t <= 60; t += 3) {
    samples.ozo.push({ t, pos: [1, 64, 1], inv: { oak_log: 4 + (t > 30 ? 2 : 0) } })
    samples.smeo.push(t >= 30 && t < 36 ? { t, pos: null, inv: {} } : { t, pos: [2, 64, 2], inv: { wheat: 3 } })
  }
  const events = [{ id: 'ozo', event: 'start', pid: 1, at: 0, t: 0 }, { id: 'smeo', event: 'start', pid: 2, at: 0, t: 0 }, { id: 'smeo', event: 'restart-requested', pid: 9, from: 2, at: 30000, t: 30 }]
  const [e] = Ag.restartEvidence(events, samples, 0)
  assert.strictEqual(e.agent, 'smeo'); assert.strictEqual(e.pidBefore, 2); assert.strictEqual(e.pidAfter, 9); assert.strictEqual(e.sameBag, true); assert.deepStrictEqual(e.bagAfter, { wheat: 3 })
  assert.strictEqual(e.others.ozo.untouched, true); assert.strictEqual(e.others.ozo.pid, 1); assert.ok(e.others.ozo.maxGapSec <= 3); assert.ok(e.others.ozo.samplesWithPosition >= 8)
  const lost = Ag.restartEvidence(events, { ...samples, smeo: samples.smeo.map(s => s.t > 30 && s.pos ? { ...s, inv: {} } : s) }, 0)[0]
  assert.strictEqual(lost.sameBag, false, 'a reset bag shows'); assert.strictEqual(lost.nothingLost, false); assert.deepStrictEqual(lost.lost, [{ item: 'wheat', was: 3, now: 0 }])
  const grew = Ag.restartEvidence(events, { ...samples, smeo: samples.smeo.map(s => s.t > 30 && s.pos ? { ...s, inv: { wheat: 5 } } : s) }, 0)[0]
  assert.strictEqual(grew.sameBag, false); assert.strictEqual(grew.nothingLost, true, 'a bot that played on and gained is not a reset')
})

// ======== campaign config and the segment API with two agents
test('configOf: one bot is the config every campaign had (its fingerprint did not change); two bots are a different campaign', () => {
  const one = CR.configOf({ sc: SC, world: WORLD, plan: PLAN, bot: 'ozo' }), same = CR.configOf({ sc: SC, world: WORLD, plan: PLAN, bot: 'ozo', bots: ['ozo'] })
  assert.deepStrictEqual(Object.keys(one), ['kind', 'scenario', 'fixture', 'world', 'bot']); assert.deepStrictEqual(same, one)
  assert.deepStrictEqual(Object.keys(CONFIG2), ['kind', 'scenario', 'fixture', 'world', 'bots']); assert.deepStrictEqual(CONFIG2.bots, ['ozo', 'smeo'])
  assert.deepStrictEqual(CR.botsOf(one), ['ozo']); assert.deepStrictEqual(CR.botsOf(CONFIG2), ['ozo', 'smeo']); assert.deepStrictEqual(CR.botsOf({}), [])
})
test('openSegment: a campaign is for the agents it was created with; one bot cannot open a two-bot campaign (or the other way round)', () => {
  const s = setup2()
  const one = CR.openSegment(s.store, 'duo', { bot: 'ozo', username: 'OzoOffline', uuid: OZO.uuid, config: CONFIG2 }); assert.strictEqual(one.code, 'agent-identity'); assert.match(one.reason, /ozo, smeo/)
  const wrong = CR.openSegment(s.store, 'duo', { agents: [OZO, { ...SMEO, username: 'Smeo444' }], config: CONFIG2 }); assert.strictEqual(wrong.code, 'agent-identity'); assert.match(wrong.reason, /SmeoOffline/)
  const ok = CR.openSegment(s.store, 'duo', SEGMENT_OPTS); assert.ok(ok.ok, JSON.stringify(ok)); ok.seg.close({ outcome: 'aborted' })
  const base = fresh('bed'), store = Cp.createStore({ root: path.join(base, 'campaigns'), bedDir: base, pollMs: 0, worldUp: () => ({ up: false, reasons: [] }), freeBytes: () => 1e12, limits: { minFreeBytes: 0 } })
  assert.ok(CR.create(store, 'solo', { sc: SC, world: WORLD, plan: PLAN, bot: 'ozo', username: 'OzoOffline' }).ok, 'the old single-bot call still works')
  assert.strictEqual(CR.openSegment(store, 'solo', SEGMENT_OPTS).code, 'agent-identity')
  const dup = CR.create(store, 'dup', { sc: SC, world: WORLD, plan: PLAN, agents: [OZO, { id: 'smeo', username: 'ozooffline' }] }); assert.strictEqual(dup.ok, false, 'two agents cannot share an account name')
  const live = CR.create(store, 'live', { sc: SC, world: WORLD, plan: PLAN, agents: [OZO, { id: 'smeo', username: 'Smeo444' }] }); assert.strictEqual(live.code, 'live-account')
})

// one finished two-bot segment (fresh or resumed): -> { seg, w, st: { id: dir }, r }
function segment2(s, { memory = {}, run = {} } = {}) {
  const o = CR.openSegment(s.store, 'duo', SEGMENT_OPTS); assert.ok(o.ok, JSON.stringify(o))
  const seg = o.seg, dir = fresh('seg'), w = path.join(dir, 'world'), st = {}
  const r = seg.restore({ worldDir: w, runDir: dir }); assert.ok(r.ok, JSON.stringify(r))
  if (!r.resumed) makeWorld(w)
  for (const a of TEAM) {
    st[a.id] = path.join(dir, 'bots', a.id, 'brain', 'state'); fs.mkdirSync(st[a.id], { recursive: true })
    makeBotState(st[a.id], { id: a.id, profileName: PROFILE[a.id], goals: r.resumed ? 'seed-goal' : 'evolved-' + a.id })
    if (r.resumed) seg.applyState(st[a.id], a.id)
  }
  return { seg, w, st, dir, r }
}

test('two agents: each one\'s state is saved and restored on its own, a resumed bot reads only its own folder, and the seed does not overwrite either', () => {
  const s = setup2()
  const one = segment2(s)
  assert.strictEqual(one.seg.fresh, true)
  const saved = one.seg.save({ worldDir: one.w, stateDirs: one.st, run: RUN() }); assert.ok(saved.ok, JSON.stringify(saved)); one.seg.close({ outcome: 'saved', seq: saved.seq })
  const m = JSON.parse(fs.readFileSync(path.join(s.store.root, 'duo', 'checkpoints', '000001', 'manifest.json'), 'utf8'))
  assert.deepStrictEqual(Object.keys(m.agents).sort(), ['ozo', 'smeo']); assert.strictEqual(m.agents.ozo.username, 'OzoOffline'); assert.strictEqual(m.agents.smeo.username, 'SmeoOffline')
  assert.ok(m.files['agents/ozo/private.json'] && m.files['agents/smeo/private.json'] && m.files['agents/smeo/campaign-shared/placed-blocks.json'])
  assert.deepStrictEqual(m.provenance.bots, ['ozo', 'smeo']); assert.deepStrictEqual(m.provenance.stop.inventories, { ozo: { oak_log: 5 }, smeo: { wheat: 3 } })

  const two = segment2(s)
  assert.strictEqual(two.r.resumed, true); assert.deepStrictEqual(Object.keys(two.seg.restored.stageDirs).sort(), ['ozo', 'smeo']); assert.notStrictEqual(two.seg.restored.stageDirs.ozo, two.seg.restored.stageDirs.smeo)
  for (const a of TEAM) {
    const st = two.st[a.id], read = (f) => JSON.parse(fs.readFileSync(path.join(st, f), 'utf8'))
    assert.deepStrictEqual(read('private.json'), { secretOf: a.id }, a.id + ' has its own memory, not the other\'s')
    assert.deepStrictEqual(read('goals.json'), { goals: 'evolved-' + a.id }); assert.deepStrictEqual(read('campaign-shared/placed-blocks.json'), [a.id])
    assert.deepStrictEqual(read('profile.json'), { name: PROFILE[a.id] }, 'its own profile stays what the bed wrote')
  }
  // the first moment of the resumed life: each bag against ITS player file
  const good = two.seg.verifyResume({ inventory: { oak_log: 5 }, inventories: { ozo: { oak_log: 5 }, smeo: { wheat: 3 } }, gameTime: 1010, blocks: { 'minecraft:oak_log': 40 } })
  assert.strictEqual(good.ok, true, JSON.stringify(good)); assert.deepStrictEqual(good.checks.map(c => c.id).slice(0, 2), ['bag is the saved bag (ozo)', 'bag is the saved bag (smeo)'])
  const swapped = two.seg.verifyResume({ inventories: { ozo: { wheat: 3 }, smeo: { oak_log: 5 } }, gameTime: 1010, blocks: { 'minecraft:oak_log': 40 } })
  assert.strictEqual(swapped.ok, false); assert.deepStrictEqual(swapped.checks.filter(c => !c.ok).map(c => c.id), ['bag is the saved bag (ozo)', 'bag is the saved bag (smeo)'], 'two bags swapped is two failures, each named')
  const reset = two.seg.verifyResume({ inventories: { ozo: { oak_log: 5 }, smeo: {} }, gameTime: 1010, blocks: { 'minecraft:oak_log': 40 } })
  assert.deepStrictEqual(reset.checks.filter(c => !c.ok).map(c => c.id), ['bag is the saved bag (smeo)'], 'one bot whose bag was reset does not hide behind the other')
  two.seg.close({ outcome: 'aborted' })
})

test('one saved folder cannot be restored over another agent\'s: the restore refuses a stranger\'s folder, and a segment never reads the other agent\'s checkpoint folder for a bot', () => {
  const s = setup2(), one = segment2(s)
  one.seg.save({ worldDir: one.w, stateDirs: one.st, run: RUN() }); one.seg.close({ outcome: 'saved' })
  const o = CR.openSegment(s.store, 'duo', SEGMENT_OPTS), dir = fresh('seg2'), stranger = path.join(dir, 'agent-restore-ozo')
  fs.mkdirSync(stranger, { recursive: true }); fs.writeFileSync(path.join(stranger, 'precious.txt'), 'mine')
  const r = o.seg.restore({ worldDir: path.join(dir, 'world'), runDir: dir })
  assert.strictEqual(r.ok, false); assert.strictEqual(r.code, 'target-not-ours'); assert.strictEqual(fs.readFileSync(path.join(stranger, 'precious.txt'), 'utf8'), 'mine')
  o.seg.close({ outcome: 'aborted' })
})

// ======== per-player world memory (#448) survives a campaign resume (#477)
const WORLD_ID = (seg) => `campaign:${seg.id}:${seg.epoch}`
function remember(stateDir, worldId, player, cells) {
  const mem = WM.open({ dir: path.join(stateDir, 'memory'), world: { id: worldId, source: 'explicit' }, player, saveDelayMs: 1 })
  const eye = { x: 0.5, y: 65.6, z: 0.5 }
  for (const [x, y, z, name] of cells) mem.observeBlock({ pos: { x, y, z }, name, via: 'sight', eye })
  mem.setPlace('home', { x: 1, y: 64, z: 1 }, { via: 'sight' })
  mem.save(); mem.dispose()
}
test('world memory: each player\'s map is checkpointed in its own folder and comes back identical for the same world and player, and for nobody else', () => {
  const s = setup2(), one = segment2(s), wid = WORLD_ID(one.seg)
  remember(one.st.ozo, wid, 'ozogo444', [[3, 65, 0, 'iron_ore'], [3, 65, 1, 'iron_ore'], [-3, 64, 0, 'coal_ore']])
  remember(one.st.smeo, wid, 'smeo444', [[0, 64, 5, 'birch_log']])
  const before = { ozo: Ag.memorySummary(one.st.ozo, wid, 'ozogo444'), smeo: Ag.memorySummary(one.st.smeo, wid, 'smeo444') }
  assert.strictEqual(before.ozo.present, true); assert.strictEqual(before.ozo.worldOk && before.ozo.playerOk, true); assert.strictEqual(before.ozo.cells, 3); assert.strictEqual(before.smeo.cells, 1)
  assert.deepStrictEqual(before.ozo.otherPlayers, [], 'no other player\'s file in a bot\'s folder'); assert.deepStrictEqual(before.smeo.otherPlayers, [])
  assert.notStrictEqual(before.ozo.file, before.smeo.file); assert.match(before.ozo.file, /^memory\/world\//)
  const saved = one.seg.save({ worldDir: one.w, stateDirs: one.st, run: RUN({ memory: before }) }); assert.ok(saved.ok, JSON.stringify(saved)); one.seg.close({ outcome: 'saved' })

  // segment 2: resumed. The folders come back; the summaries are taken before any bot runs
  const two = segment2(s), now = { ozo: Ag.memorySummary(two.st.ozo, wid, 'ozogo444'), smeo: Ag.memorySummary(two.st.smeo, wid, 'smeo444') }
  assert.strictEqual(WORLD_ID(two.seg), wid, 'the world id of a campaign is the same across resumes')
  assert.deepStrictEqual(now, before, 'the memory is byte for byte what it was (same counts, same size, same world and player)')
  assert.strictEqual(two.seg.expect.memory.ozo.cells, 3)
  const common = { inventories: { ozo: { oak_log: 5 }, smeo: { wheat: 3 } }, gameTime: 1005, blocks: { 'minecraft:oak_log': 40 } }
  const ok = two.seg.verifyResume({ ...common, memory: now }); assert.strictEqual(ok.ok, true, JSON.stringify(ok.checks.filter(c => !c.ok)))
  assert.deepStrictEqual(ok.checks.filter(c => /memory/.test(c.id)).map(c => c.id), ['world memory is the saved memory (ozo)', 'world memory is the saved memory (smeo)'])
  // the real memory opens on the restored folder and recalls what that player saw (and only that)
  const open = (dir, player) => WM.open({ dir: path.join(dir, 'memory'), world: { id: wid, source: 'explicit' }, player, saveDelayMs: 1 })
  const ozoMem = open(two.st.ozo, 'ozogo444'), smeoMem = open(two.st.smeo, 'smeo444')
  assert.strictEqual(ozoMem.recall({ resource: 'iron', from: { x: 0, y: 64, z: 0 } }).sites[0].cells, 2, 'Ozo still knows the iron')
  assert.strictEqual(ozoMem.recall({ resource: 'birch_log' }).verdict, 'unseen', 'and not Smeo\'s birch')
  assert.strictEqual(smeoMem.recall({ resource: 'birch_log' }).sites.length, 1); assert.strictEqual(smeoMem.recall({ resource: 'iron' }).verdict, 'unseen', 'Smeo never saw the iron')
  ozoMem.dispose(); smeoMem.dispose()
  // a memory that did not come back whole, or that carries the other player's file, is a failed resume
  const lost = { ...now, ozo: { ...now.ozo, cells: 0, bytes: 10 } }, bad = two.seg.verifyResume({ ...common, memory: lost })
  assert.deepStrictEqual(bad.checks.filter(c => !c.ok).map(c => c.id), ['world memory is the saved memory (ozo)']); assert.strictEqual(bad.ok, false)
  fs.copyFileSync(path.join(two.st.smeo, Ag.memorySummary(two.st.smeo, wid, 'smeo444').file), path.join(two.st.ozo, 'memory', 'world', path.basename(path.dirname(path.join(two.st.ozo, before.ozo.file))), 'smeo444-copy.json'))
  const leak = Ag.memorySummary(two.st.ozo, wid, 'ozogo444'); assert.deepStrictEqual(leak.otherPlayers, ['smeo444'], 'a copy of Smeo\'s map in Ozo\'s folder is seen')
  assert.strictEqual(two.seg.verifyResume({ ...common, memory: { ...now, ozo: leak } }).checks.find(c => /memory.*ozo/.test(c.id)).ok, false)
  two.seg.close({ outcome: 'aborted' })
})
test('world memory: a checkpoint made before the memory was recorded is resumed without that check (and one agent\'s folder is never asked about the other\'s memory)', () => {
  const s = setup2(), one = segment2(s)
  one.seg.save({ worldDir: one.w, stateDirs: one.st, run: RUN() }); one.seg.close({ outcome: 'saved' })       // no run.memory: an older checkpoint
  const two = segment2(s), r = two.seg.verifyResume({ inventories: { ozo: { oak_log: 5 }, smeo: { wheat: 3 } }, gameTime: 1005, blocks: { 'minecraft:oak_log': 40 }, memory: { ozo: { present: true, cells: 9 } } })
  assert.strictEqual(r.ok, true); assert.ok(!r.checks.some(c => /memory/.test(c.id)))
  two.seg.close({ outcome: 'aborted' })
})
test('world memory: another world (a reset campaign is a new epoch) or another player never reads it, and the id of a campaign\'s world is stable', () => {
  const s = setup2(), one = segment2(s), wid = WORLD_ID(one.seg)
  remember(one.st.ozo, wid, 'ozogo444', [[3, 65, 0, 'iron_ore']]); remember(one.st.smeo, wid, 'smeo444', [[0, 64, 5, 'birch_log']])
  one.seg.save({ worldDir: one.w, stateDirs: one.st, run: RUN() }); one.seg.close({ outcome: 'saved' })
  const dir = path.join(one.st.ozo, 'memory')
  const asSmeo = WM.open({ dir, world: { id: wid, source: 'explicit' }, player: 'smeo444', saveDelayMs: 1 })
  assert.strictEqual(asSmeo.recall({ resource: 'iron' }).verdict, 'unseen', 'Smeo opened on Ozo\'s folder starts empty: the file name is a function of both ids')
  const epoch2 = WM.open({ dir, world: { id: `campaign:${one.seg.id}:2`, source: 'explicit' }, player: 'ozogo444', saveDelayMs: 1 })
  assert.strictEqual(epoch2.recall({ resource: 'iron' }).verdict, 'unseen', 'a new timeline does not inherit the old map')
  asSmeo.dispose(); epoch2.dispose()
  assert.throws(() => WM.open({ dir, world: { id: 'unknown' }, player: 'ozogo444' }), /real world id/)
})

// ======== restarts through the campaign
test('requestRestart: needs a running segment, a known agent and one request at a time; the segment hands it to the supervisor and then clears it', () => {
  const s = setup2()
  assert.strictEqual(CR.requestRestart(s.store, 'duo', ['smeo']).running, false, 'no segment, nothing to restart')
  assert.strictEqual(CR.requestRestart(s.store, 'duo', []).code, 'invalid')
  assert.strictEqual(CR.requestRestart(s.store, 'duo', ['nobody']).code, 'unknown-agent')
  const o = CR.openSegment(s.store, 'duo', SEGMENT_OPTS); assert.ok(o.ok)
  assert.deepStrictEqual(o.seg.restartRequests(), [])
  const r = CR.requestRestart(s.store, 'duo', ['smeo'], 'why not'); assert.strictEqual(r.running, true); assert.deepStrictEqual(r.agents, ['smeo'])
  assert.strictEqual(CR.requestRestart(s.store, 'duo', ['ozo']).code, 'pending', 'a second request waits for the first')
  const got = o.seg.restartRequests(); assert.strictEqual(got.length, 1); assert.deepStrictEqual(got[0].agents, ['smeo'])
  const f = fakeProcs(), sup = createSupervisor({ agents: TEAM, spawn: f.spawn, kill: f.kill, requests: () => o.seg.restartRequests(), ack: (q, out) => o.seg.ackRestart(q, out) })
  sup.startAll(); const p0 = sup.pids(); sup.tick()
  assert.notStrictEqual(sup.pids().smeo, p0.smeo); assert.strictEqual(sup.pids().ozo, p0.ozo)
  assert.deepStrictEqual(o.seg.restartRequests(), [], 'handled once, not again on the next tick'); assert.deepStrictEqual(sup.tick(), [])
  const logged = CR.describe(s.store, 'duo').segments.find(x => x.event === 'restart'); assert.deepStrictEqual(logged.requested, ['smeo']); assert.deepStrictEqual(logged.restarted, ['smeo'])
  o.seg.close({ outcome: 'aborted' })
})

// ======== merged scores
test('mergePlayers: the top-level result is the sum of the players; a check id names its player, and one failing player fails the pair', () => {
  const m = Ag.mergePlayers({ ozo: { pass: true, checks: [{ id: 'got a log', ok: true }], failed: [], flags: { weight: 2 } }, smeo: { pass: false, checks: [{ id: 'got a log', ok: false }], failed: ['got a log'], flags: { weight: 1 } } })
  assert.deepStrictEqual(m.checks.map(c => c.id), ['ozo: got a log', 'smeo: got a log']); assert.deepStrictEqual(m.failed, ['smeo: got a log']); assert.strictEqual(m.pass, false); assert.strictEqual(m.flagsWeight, 3)
})

// ======== the command line
test('bed.js: two bots only in a campaign; create records both offline accounts; restart of a campaign with nothing running says so; unknown agents are refused', () => {
  const bed = fresh('cli'), bedJs = path.join(__dirname, '..', 'tools', 'offline', 'bed.js')
  const run = (...a) => spawnSync(process.execPath, [bedJs, ...a, '--dir-bed', bed], { encoding: 'utf8', timeout: 60000 })
  for (const c of ['run', 'baseline', 'compare']) assert.strictEqual(run(c, '--bot', 'ozo,smeo', '--commit', 'HEAD', '--candidate', 'HEAD').status, 2, c)
  assert.match(run('run', '--bot', 'ozo,smeo', '--commit', 'HEAD').stderr + run('run', '--bot', 'ozo,smeo', '--commit', 'HEAD').stdout, /only in a campaign|not now|missing/)
  assert.match(run('campaign', 'create', 'bad', '--scenario', 'grove-fresh-start', '--bot', 'ozo,ozo').stderr, /twice/)
  assert.match(run('campaign', 'create', 'bad', '--scenario', 'grove-fresh-start', '--bot', 'ozo,nobody').stderr, /unknown bot/)
  // creating writes, and a write asks the guard whether Walter's game or a live bot is up (this machine may have one playing): the CLI create is checked only on a quiet machine, the rest does not need it
  const quiet = !require('../tools/offline/lib/guard').worldUp({ bedDir: bed }).up
  if (quiet) {
    const made = run('campaign', 'create', 'duo', '--scenario', 'grove-fresh-start', '--bot', 'ozo,smeo'); assert.strictEqual(made.status, 0, made.stderr)
    const j = JSON.parse(made.stdout); assert.deepStrictEqual(j.bots, ['ozo', 'smeo']); assert.deepStrictEqual(j.agents, [{ id: 'ozo', username: 'OzoOffline' }, { id: 'smeo', username: 'SmeoOffline' }])
    const solo = run('campaign', 'create', 'solo', '--scenario', 'grove-fresh-start', '--bot', 'smeo'); assert.strictEqual(solo.status, 0, solo.stderr)
    assert.deepStrictEqual(JSON.parse(solo.stdout).agents, [{ id: 'smeo', username: 'OzoOffline' }], 'a single-bot campaign is what it was')
  } else {
    const store = Cp.createStore({ bedDir: bed, pollMs: 0, worldUp: () => ({ up: false, reasons: [] }), freeBytes: () => 1e12, limits: { minFreeBytes: 0 } })
    assert.ok(CR.create(store, 'duo', { sc: SC, world: WORLD, plan: PLAN, agents: TEAM, bots: ['ozo', 'smeo'] }).ok)
    const refused = run('campaign', 'create', 'x2', '--scenario', 'grove-fresh-start', '--bot', 'ozo,smeo'); assert.strictEqual(refused.status, 2); assert.match(refused.stdout, /suspended/, 'a live bot is playing: the create is refused, not done')
  }
  const camp = JSON.parse(fs.readFileSync(path.join(bed, 'campaigns', 'duo', 'campaign.json'), 'utf8')); assert.deepStrictEqual(Object.keys(camp.agents), ['ozo', 'smeo']); assert.deepStrictEqual(camp.config.bots, ['ozo', 'smeo'])
  const idle = run('campaign', 'restart', 'duo', '--agent', 'smeo'); assert.strictEqual(idle.status, 0, idle.stderr); assert.match(idle.stdout, /no segment is running/)
  const bad = run('campaign', 'restart', 'duo', '--agent', 'nobody'); assert.strictEqual(bad.status, 2); assert.match(bad.stdout, /unknown-agent/)
  assert.strictEqual(run('campaign', 'restart', 'duo').status, 2, 'an agent must be named')
  assert.ok(!fs.existsSync(path.join(bed, 'run-cache.jsonl')) && !fs.existsSync(path.join(bed, 'runs')), 'nothing else was written')
})

// ======== the live-game guard and teardown, through the runner's seams
test('runner: two bots can only be run by a campaign, and a campaign refuses to run beside Walter\'s game', async () => {
  await assert.rejects(R.runScenario({ sc: SC, bedDir: fresh('bed'), bots: ['ozo', 'smeo'] }), /only in a campaign/)
  const G = require('../tools/offline/lib/guard')
  // the guard the runner calls every 30 s sees Walter's client or a live bot, whoever started the bots under test
  const procs = [{ pid: 1, name: 'javaw.exe', cmd: 'java net.minecraft.client.main.Main --gameDir C:\\Users\\x\\AppData\\Roaming\\.minecraft' }]
  assert.strictEqual(G.classify(procs, { bedDir: fresh('bed') }).up, true)
  const bed = fresh('bed'), ours = [{ pid: 2, name: 'node.exe', cmd: `node ${path.join(bed, 'runs', 'x', 'bots', 'ozo', 'join.js')}`, conn: 1 }, { pid: 3, name: 'node.exe', cmd: `node ${path.join(bed, 'runs', 'x', 'bots', 'smeo', 'join.js')}`, conn: 1 }]
  assert.strictEqual(G.classify(ours, { bedDir: bed }).up, false, 'our own two bots are not mistaken for live ones')
  assert.strictEqual(G.classify([...ours, { pid: 4, name: 'node.exe', cmd: 'node C:\\live\\join.js', conn: 1 }], { bedDir: bed }).up, true, 'a live one beside them is')
})

test('shared changes cannot award a table to the other player and a world failure counts once', () => {
  const ctx = { samples: [], probes: {}, placed: { 'minecraft:crafting_table': 1 }, newPillars: [{}], multiplayer: true }
  const table = c => SC.judge(c).find(x => x.id === 'crafting table').ok
  assert.equal(table(ctx), false)
  assert.equal(table({ ...ctx, samples: [{ inv: { crafting_table: 1 } }] }), true)
  assert.equal(table({ ...ctx, multiplayer: false }), true)
  const shared = SC.judge(ctx).filter(c => c.scope === 'world')
  assert.equal(shared.length, 3)
  const team = Ag.mergePlayers({ ozo: { pass: true }, smeo: { pass: true } }, shared)
  assert.deepEqual(team.failed, ['world: new pillars left standing'])
  assert.equal(team.pass, false)
})

// ---- CIV-04 (#731): multi-player qualification on a shared offline server. Pure records only: no server, no jar, no bed run, no change to a guard.
const QA = [{ ...OZO, player: 'ozogo444' }, { ...SMEO, player: 'smeo444' }]
const honestRecords = () => ({
  ozo: { state: { username: OZO.username, player: 'OzoGo444', stateDir: '/bed/bots/ozo/brain/state' }, memory: { present: true, player: 'ozogo444', otherPlayers: [], file: 'memory/world/w/ozogo444.json' },
    inventory: { owner: OZO.uuid, counts: { bread: 8 } }, score: { username: OZO.username, player: 'ozogo444', checks: [{ id: 'deaths', ok: true }] } },
  smeo: { state: { username: SMEO.username, player: 'Smeo444', stateDir: '/bed/bots/smeo/brain/state' }, memory: { present: true, player: 'smeo444', otherPlayers: [], file: 'memory/world/w/smeo444.json' },
    inventory: { owner: SMEO.username, counts: { bread: 8 } }, score: { username: SMEO.username, player: 'smeo444', checks: [{ id: 'deaths', ok: true }] } }
})
const MEASURED = (bots = 2, o = {}) => ({ freeRamMB: 8192, freeDiskMB: 20000, tick: { meanMspt: 12, p95Mspt: 30, tps: 20, bots }, ...o })

test('CIV-04 regions: work boxes must not overlap (or come within the gap); a malformed box is refused, never skipped', () => {
  const C1 = require('../tools/offline/lib/c1-chamber')
  const a = C1.layout().box, b = C1.layout({ ...C1.AT, x: C1.AT.x + 20 }).box
  assert.equal(Ag.assertDisjointRegions({ ozo: a, smeo: b }).length, 2)
  assert.throws(() => Ag.assertDisjointRegions({ ozo: a, smeo: C1.layout({ ...C1.AT, x: C1.AT.x + 5 }).box }), /work regions of ozo .* and smeo .* overlap/)
  // touching faces are disjoint; a gap asks for air between them
  const left = [0, 0, 0, 9, 9, 9], right = [10, 0, 0, 19, 9, 9]
  assert.doesNotThrow(() => Ag.assertDisjointRegions({ ozo: left, smeo: right }))
  assert.throws(() => Ag.assertDisjointRegions({ ozo: left, smeo: right }, { gap: 1 }), /within 1 blocks/)
  assert.doesNotThrow(() => Ag.assertDisjointRegions({ ozo: left, smeo: [11, 0, 0, 19, 9, 9] }, { gap: 1 }))
  // boxes that share x and z but not y are disjoint (a mine under a field)
  assert.doesNotThrow(() => Ag.assertDisjointRegions({ ozo: [0, 50, 0, 9, 60, 9], smeo: [0, 10, 0, 9, 40, 9] }))
  // several boxes per player: a player's own boxes may overlap, another's may not
  assert.doesNotThrow(() => Ag.assertDisjointRegions({ ozo: [[0, 0, 0, 5, 5, 5], [3, 3, 3, 8, 8, 8]], smeo: right }))
  assert.throws(() => Ag.assertDisjointRegions({ ozo: [[0, 0, 0, 5, 5, 5], [15, 0, 0, 16, 1, 1]], smeo: right }), /overlap/)
  for (const bad of [[0, 0, 0, 9, 9], [0, 0, 0, 9.5, 9, 9], [9, 0, 0, 0, 9, 9], ['0', 0, 0, 9, 9, 9], null, {}])
    assert.throws(() => Ag.assertDisjointRegions({ ozo: bad, smeo: right }), /player ozo: a work region/, JSON.stringify(bad))
  for (const regions of [null, [], {}]) assert.throws(() => Ag.assertDisjointRegions(regions))
  assert.throws(() => Ag.assertDisjointRegions({ ozo: left }, { gap: -1 }), /gap/)
})

test('CIV-04 cross-talk: every state, memory, bag and score record is its own player\'s; each leak is named, all at once', () => {
  assert.deepEqual(Ag.checkCrossTalk(QA, honestRecords()), { ok: true, problems: [] })
  // the per-player results mergePlayers keeps are their own: no check of the other player, no world check
  const players = { ozo: { username: OZO.username, pass: true, checks: [{ id: 'deaths', ok: true }] }, smeo: { username: SMEO.username, pass: true, checks: [{ id: 'deaths', ok: true }] } }
  Ag.mergePlayers(players, [{ id: 'new pillars left standing', ok: true }])
  assert.ok(Ag.checkCrossTalk(QA, { ozo: { score: players.ozo }, smeo: { score: players.smeo } }).ok)
  const leak = (fn) => { const r = honestRecords(); fn(r); return Ag.checkCrossTalk(QA, r) }
  const cases = [
    [r => { r.ozo.memory.player = 'smeo444' }, /ozo: its world memory is filed under smeo444/],
    [r => { r.smeo.memory.otherPlayers = ['ozogo444'] }, /smeo: its memory folder holds another player's file \(ozogo444\)/],
    [r => { r.ozo.inventory.owner = SMEO.uuid }, /ozo: its bag was read from/],
    [r => { r.smeo.inventory.owner = OZO.username }, /smeo: its bag was read from OzoOffline/],
    [r => { r.ozo.inventory.owner = undefined }, /ozo: its bag read names no owner/],
    [r => { r.ozo.inventory.counts = { bread: -1 } }, /ozo: its bag counts are malformed/],
    [r => { r.smeo.score.username = OZO.username }, /smeo: its score names the account OzoOffline/],
    [r => { r.ozo.score.checks.push({ id: 'smeo: deaths', ok: false }) }, /ozo: its score holds the check "smeo: deaths"/],
    [r => { r.ozo.score.checks.push({ id: 'world: new pillars left standing', ok: false }) }, /ozo: its score holds the check "world: /],
    [r => { r.smeo.state.username = OZO.username }, /smeo: its state names the account/],
    [r => { r.smeo.state.player = 'OzoGo444' }, /smeo: its state names the player OzoGo444/],
    [r => { r.smeo.state.stateDir = r.ozo.state.stateDir }, /ozo and smeo share the state folder/],
    [r => { r.ghost = { score: {} } }, /a record for ghost, who is not a player of this run/]
  ]
  for (const [fn, want] of cases) { const out = leak(fn); assert.equal(out.ok, false, String(want)); assert.ok(out.problems.some(p => want.test(p)), `${want}: ${out.problems}`) }
  // two bags read from the same account: both owners are each other's, and the second is named
  const twice = leak(r => { r.smeo.inventory.owner = OZO.uuid })
  assert.ok(twice.problems.some(p => /ozo and smeo share the bag of/.test(p)))
  // the two memory files resolve to one file: a shared memory
  const shared = leak(r => { r.smeo.state.stateDir = '/bed/bots/ozo/brain/state/../state'; r.smeo.memory.file = 'memory/world/w/ozogo444.json'; r.smeo.memory.player = null })
  assert.ok(shared.problems.some(p => /share the memory file/.test(p)), shared.problems.join('; '))
  // a part a stage requires may not be missing; one it does not require is not checked
  const r = honestRecords(); delete r.smeo.memory
  assert.equal(Ag.checkCrossTalk(QA, r).ok, true)
  assert.deepEqual(Ag.checkCrossTalk(QA, r, { require: ['memory'] }).problems, ['smeo: no memory record'])
  assert.equal(Ag.checkCrossTalk(QA, null).ok, false)
  // a real memory summary of an empty folder names no player and no other file: no leak
  const st = fresh('xt'); assert.ok(Ag.checkCrossTalk(QA.slice(0, 1), { ozo: { memory: Ag.memorySummary(st, 'w', 'ozogo444') } }).ok)
})

test('CIV-04 resources: RAM, disk and tick health against the need of that many players; a missing measurement is never a pass', () => {
  assert.deepEqual(Ag.resourceNeed(1), { bots: 1, ramMB: 2560, diskMB: 4608 })
  assert.deepEqual(Ag.resourceNeed(2), { bots: 2, ramMB: 3072, diskMB: 5120 })
  assert.deepEqual(Ag.resourceNeed(4), { bots: 4, ramMB: 4096, diskMB: 6144 })
  for (const bad of [0, -1, 1.5, '2']) assert.throws(() => Ag.resourceNeed(bad), /whole number above zero/)
  assert.deepEqual(Ag.qualifyResources(2, MEASURED()), { ok: true, need: Ag.resourceNeed(2), problems: [], unobserved: [] })
  const low = Ag.qualifyResources(4, MEASURED(4, { freeRamMB: 3500 }))
  assert.equal(low.ok, false); assert.match(low.problems[0], /free RAM 3500 MB is below the 4096 MB 4 players need/)
  assert.equal(Ag.qualifyResources(2, MEASURED(2, { freeDiskMB: 1000 })).ok, false)
  const laggy = Ag.qualifyResources(2, MEASURED(2, { tick: { meanMspt: 45, p95Mspt: 80, tps: 17.5, bots: 2 } }))
  assert.equal(laggy.problems.length, 3)
  // tick health from a quieter run proves nothing about more players
  const quiet = Ag.qualifyResources(4, MEASURED(2))
  assert.equal(quiet.ok, false); assert.ok(quiet.problems.some(p => /measured with 2 players, not 4/.test(p)))
  const blind = Ag.qualifyResources(2, { freeRamMB: 8192 })
  assert.equal(blind.ok, false); assert.deepEqual(blind.unobserved, ['free disk', 'mean tick time', 'p95 tick time', 'ticks per second', 'players during the tick measurement'])
  assert.deepEqual(Ag.qualifyResources(2, MEASURED(2, { freeRamMB: NaN })).unobserved, ['free RAM'])
  assert.deepEqual(Ag.qualifyResources(2, MEASURED(2, { freeRamMB: -5 })).unobserved, ['free RAM'])
  assert.equal(Ag.qualifyResources(2, null).ok, false)
})

test('CIV-04 staging: one or two players need nothing (today\'s runs); four need a passing two-player qualification first', () => {
  for (const n of [1, 2]) assert.equal(Ag.stagingCheck(n).ok, true)
  const four = Ag.stagingCheck(4)
  assert.deepEqual([four.ok, four.requires], [false, 2]); assert.match(four.reason, /4 players need a passing qualification with 2 players first/)
  assert.throws(() => Ag.assertStaging(4, []), /with 2 players first/)
  assert.equal(Ag.stagingCheck(3).requires, 2)
  const pass2 = Ag.qualify({ agents: QA, regions: { ozo: [0, 0, 0, 9, 9, 9], smeo: [20, 0, 0, 29, 9, 9] }, records: honestRecords(), measured: MEASURED() })
  assert.equal(pass2.ok, true, pass2.problems.join('; ')); assert.equal(pass2.bots, 2)
  assert.equal(Ag.assertStaging(4, [pass2]).ok, true)
  assert.equal(Ag.stagingCheck(4, [{ ...pass2, ok: false }]).ok, false, 'a failed two-player record is not a pass')
  assert.equal(Ag.stagingCheck(4, [{ ...pass2, ok: 'true' }]).ok, false, 'only ok === true')
  assert.equal(Ag.stagingCheck(4, [{ ok: true, bots: 1 }]).ok, false, 'one player is not two')
  // past four, the four-player stage must have passed: skipping stages is refused
  assert.equal(Ag.stagingCheck(8, [pass2]).ok, false); assert.equal(Ag.stagingCheck(8, [pass2]).requires, 4)
  assert.equal(Ag.stagingCheck(5, [{ ok: true, bots: 4 }]).ok, true)
  for (const bad of [0, -2, 2.5, '4', null]) assert.equal(Ag.stagingCheck(bad).ok, false)
  // planning only: the roster still knows two profiles and refuses a third, whatever a qualification says
  assert.throws(() => Ag.parseBots('ozo,smeo,bob'), /unknown bot "bob"/)
  assert.deepEqual(Ag.roster(['ozo']).map(a => a.username), [Ag.SINGLE_NAME])
  assert.deepEqual(Ag.roster(['ozo', 'smeo']).map(a => a.username), ['OzoOffline', 'SmeoOffline'])
})

test('CIV-04 qualify: one record of regions, cross-talk and resources; any failure fails the stage and says why', () => {
  const regions = { ozo: [0, 0, 0, 9, 9, 9], smeo: [20, 0, 0, 29, 9, 9] }
  const q = (o) => Ag.qualify({ agents: QA, regions, records: honestRecords(), measured: MEASURED(), ...o })
  assert.equal(q().ok, true)
  const overlap = q({ regions: { ozo: [0, 0, 0, 9, 9, 9], smeo: [5, 0, 0, 29, 9, 9] } })
  assert.equal(overlap.ok, false); assert.equal(overlap.regions, false); assert.ok(overlap.problems.some(p => /overlap/.test(p)))
  const missing = q({ regions: { ozo: [0, 0, 0, 9, 9, 9] } })
  assert.equal(missing.ok, false); assert.ok(missing.problems.includes('smeo: no work region'))
  const r = honestRecords(); delete r.smeo.score
  const partial = q({ records: r })
  assert.equal(partial.ok, false); assert.ok(partial.problems.includes('smeo: no score record'), 'a qualification requires every record by default')
  const leaky = honestRecords(); leaky.ozo.memory.otherPlayers = ['smeo444']
  assert.equal(q({ records: leaky }).ok, false)
  const blind = q({ measured: undefined })
  assert.equal(blind.ok, false); assert.ok(blind.problems.includes('unobserved: free RAM'))
  assert.equal(Ag.qualify({}).ok, false)
})
