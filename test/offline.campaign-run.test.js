// tools/offline campaigns, the runner's side (issue #452): segments (resume or start, save), identity, the cache keys, the locks, the refusals, the CLI guards.
// Synthetic temp folders only: no Minecraft, no server, no network. (The server end of it is the smoke trial recorded in docs/OFFLINE-CAMPAIGN.md.)
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib')
const { spawnSync } = require('child_process')
const Cp = require('../tools/offline/lib/campaign')
const CR = require('../tools/offline/lib/campaign-run')
const I = require('../tools/offline/lib/campaign-identity')
const M = require('../tools/offline/lib/manifest')
const St = require('../tools/offline/lib/store')
const Fx = require('../tools/offline/lib/fixture')
const Wd = require('../tools/offline/worlds')
const { scenarios } = require('../tools/offline/scenarios')

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'campaign-run-test-'))
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* os cleans it */ } })
let n = 0
const fresh = (label = 't') => { const d = path.join(TMP, `${label}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d }

// ---- synthetic level.dat and playerdata (gzipped NBT)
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

const UUID = require('../tools/bench/lib/server').offlineUuid('OzoOffline')
function makeWorld(dir, { seed = 7, time = 1000, items = { oak_log: 5 }, fill = 'region-0' } = {}) {
  fs.mkdirSync(path.join(dir, 'region'), { recursive: true }); fs.mkdirSync(path.join(dir, 'playerdata'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'level.dat'), levelDat({ seed, time, day: time })); fs.writeFileSync(path.join(dir, 'playerdata', UUID + '.dat'), playerDat(items))
  fs.writeFileSync(path.join(dir, 'region', 'r.0.0.mca'), fill.repeat(40)); fs.writeFileSync(path.join(dir, 'session.lock'), 'held')
  return dir
}
// the bot folder of a run: its own configuration (profile, zone) beside its memory
function makeBotState(dir, { goals = 'seed-goal', memory = 'm0' } = {}) {
  fs.mkdirSync(path.join(dir, 'campaign-shared'), { recursive: true }); fs.mkdirSync(path.join(dir, 'telemetry'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'profile.json'), '{"p":1}'); fs.writeFileSync(path.join(dir, 'zone.json'), '{"z":1}'); fs.writeFileSync(path.join(dir, 'goals.json'), JSON.stringify({ goals }))
  fs.writeFileSync(path.join(dir, 'memory.json'), JSON.stringify({ memory })); fs.writeFileSync(path.join(dir, 'campaign-shared', 'placed-blocks.json'), '[]')
  return dir
}

const SC = scenarios.find(s => s.name === 'grove-fresh-start'), WORLD = (({ set, ...w }) => w)(Wd.LEGACY_WORLD)
const PLAN = Fx.plan(SC, WORLD), CONFIG = CR.configOf({ sc: SC, world: WORLD, plan: PLAN, bot: 'ozo' })
const BOT = { bot: 'ozo', username: 'OzoOffline', uuid: UUID, config: CONFIG }

function setup(o = {}) {
  const base = fresh('bed')
  const store = Cp.createStore({ root: path.join(base, 'campaigns'), bedDir: base, pollMs: 0, worldUp: o.worldUp || (() => ({ up: false, reasons: [] })), freeBytes: () => 1e12, limits: { minFreeBytes: 0 } })
  assert.ok(CR.create(store, 'camp', { sc: SC, world: WORLD, plan: PLAN, bot: 'ozo', username: 'OzoOffline' }).ok)
  return { base, store }
}
const RUN = (o = {}) => ({ id: 'run-1', seconds: 60, startedAtMs: Date.UTC(2026, 11, 11, 12), endedAtMs: Date.UTC(2026, 11, 11, 12, 1), minutes: 1, scale: 1, botRandom: null, scenario: SC.name, world: WORLD, bedVersion: 'v1', code: { commit: 'abc' }, profile: { bot: 'ozo' },
  deps: { mineflayer: '4.0.0' }, stop: 'time', deaths: { start: 0, end: 0 }, inventory: { oak_log: 5 }, blocks: { 'minecraft:oak_log': 40 }, manifest: { conditionKey: 'ck', runKey: 'rk' }, ...o })
// one finished segment: open, (restore + apply when resuming), save. -> { seg, saved }
function segment(s, { world = {}, state = {}, run = {}, from = null } = {}) {
  const o = CR.openSegment(s.store, 'camp', BOT); assert.ok(o.ok, JSON.stringify(o))
  const seg = o.seg, dir = fresh('seg'), w = path.join(dir, 'world'), st = path.join(dir, 'state')
  const r = seg.restore({ worldDir: w, runDir: dir }); assert.ok(r.ok, JSON.stringify(r))
  if (r.resumed) { fs.mkdirSync(st, { recursive: true }); makeBotState(st, { goals: 'seed-goal', memory: 'seed' }); seg.applyState(st) } else { makeWorld(w, world); makeBotState(st, state) }
  if (from) from({ seg, w, st, r })
  return { seg, w, st, dir, r }
}

// ======== identity
test('readPlayerData: the saved bag and position come from the save itself', () => {
  const w = makeWorld(fresh('w'), { items: { oak_log: 5, iron_ingot: 2 } })
  const r = I.readPlayerData(w, UUID)
  assert.deepStrictEqual(r.inventory, { oak_log: 5, iron_ingot: 2 }); assert.deepStrictEqual(r.pos, [0.5, 64, 0.5])
  assert.strictEqual(I.readPlayerData(w, 'nobody').ok, false)
})

// ======== keys and cache
test('manifest: a campaign segment never shares a key with a fresh run of the same seed; a run without a campaign keeps exactly its old keys', () => {
  const cond = (campaign) => M.conditions({ sc: SC, world: Wd.LEGACY_WORLD, plan: PLAN, timeLimitSec: 480, campaign })
  const plain = cond(undefined)
  assert.deepStrictEqual(Object.keys(plain), ['scenario', 'world', 'fixture', 'timeLimitSec'], 'no campaign: the conditions are the old object')
  const mk = (campaign) => M.runManifest({ cond: cond(campaign), code: { commit: 'abc' }, profile: {}, deps: {}, bedVersion: 'v', world: Wd.LEGACY_WORLD })
  const a = mk(undefined), b = mk({ id: 'x', epoch: 1, from: null }), c = mk({ id: 'x', epoch: 1, from: 1 }), d = mk({ id: 'x', epoch: 2, from: 1 })
  assert.strictEqual(a.campaign, undefined)
  assert.strictEqual(new Set([a.conditionKey, b.conditionKey, c.conditionKey, d.conditionKey]).size, 4, 'a campaign, its checkpoint and its epoch each change the initial conditions')
  assert.strictEqual(new Set([a.runKey, b.runKey, c.runKey, d.runKey]).size, 4)
  assert.deepStrictEqual(c.campaign, { id: 'x', epoch: 1, from: 1 })
})
test('the run cache: a campaign run is never stored, and never answered from the cache, even when an entry with its key exists', async () => {
  const bed = fresh('cache'), man = M.runManifest({ cond: M.conditions({ sc: SC, world: Wd.LEGACY_WORLD, plan: PLAN, timeLimitSec: 480, campaign: { id: 'x', epoch: 1, from: null } }), code: { commit: 'abc' }, profile: {}, deps: {}, bedVersion: 'v', world: Wd.LEGACY_WORLD })
  const result = { scenario: SC.name, pass: true, manifest: man }
  assert.strictEqual(St.CACHEABLE(result), false)
  assert.strictEqual(St.saveRun(bed, result), false); assert.deepStrictEqual(St.readJsonl(path.join(bed, 'run-cache.jsonl')), [])
  St.append(path.join(bed, 'run-cache.jsonl'), { runKey: man.runKey, at: 'earlier', result: { ...result, from: 'cache' } })       // a stale entry under the very same key
  let ran = 0
  const got = await St.cachedOrRun(bed, { manifest: man, run: async () => { ran++; return { ...result, from: 'run' } } })
  assert.strictEqual(ran, 1); assert.strictEqual(got.cached, false); assert.strictEqual(got.result.from, 'run')
  const plain = { ...man, campaign: undefined }
  assert.strictEqual(St.CACHEABLE({ scenario: 'x', manifest: plain }), true, 'an ordinary run is cacheable as before')
})
test('botEnv: a disposable run keeps its shared files in the run folder; a campaign keeps them inside the bot state that is checkpointed', () => {
  const R = require('../tools/offline/lib/runner'), run = fresh('run'), sh = path.join(fresh('state'), 'campaign-shared')
  assert.strictEqual(R.botEnv(run, 25630).BOT_SHARED, path.join(run, 'bot-shared'))
  const e = R.botEnv(run, 25630, { sharedDir: sh })
  assert.strictEqual(e.BOT_SHARED, sh); assert.strictEqual(e.BOT_REGISTRY, path.join(sh, 'registry.json')); assert.ok(fs.existsSync(sh))
})

// ======== a campaign over segments
test('a first segment starts the world; the next resumes the checkpoint: the bag, the memory and the clock come back, the seed does not overwrite them', () => {
  const s = setup()
  const one = segment(s, { world: { items: { oak_log: 5, cobblestone: 9 }, time: 5000 }, state: { goals: 'evolved-goal', memory: 'm1' } })
  assert.strictEqual(one.seg.fresh, true); assert.strictEqual(one.seg.index, 1); assert.strictEqual(one.seg.from, null)
  const saved = one.seg.save({ worldDir: one.w, stateDir: one.st, run: RUN({ inventory: { oak_log: 5, cobblestone: 9 } }) }); assert.ok(saved.ok, JSON.stringify(saved))
  assert.deepStrictEqual(saved.clock, { gameTime: 5000, dayTime: 5000, wallMs: 60000 })
  one.seg.close({ outcome: 'saved', seq: saved.seq })
  const m = JSON.parse(fs.readFileSync(path.join(s.store.root, 'camp', 'checkpoints', '000001', 'manifest.json'), 'utf8'))
  assert.ok(!Object.keys(m.files).some(f => /(^|\/)(profile|zone)\.json$/.test(f)), 'the code\'s own configuration is not the bot\'s memory')
  assert.ok(m.files['agents/ozo/campaign-shared/placed-blocks.json'], 'the shared files travel with the bot')
  assert.strictEqual(m.provenance.segment, 1); assert.strictEqual(m.provenance.runKey, 'rk'); assert.strictEqual(m.provenance.code.commit, 'abc'); assert.strictEqual(m.provenance.stop.reason, 'time')

  const two = segment(s)                                                                        // the second segment: resumed
  assert.strictEqual(two.seg.fresh, false); assert.strictEqual(two.seg.index, 2); assert.deepStrictEqual(two.seg.from, { seq: 1, epoch: 1 })
  assert.strictEqual(two.r.resumed, true); assert.strictEqual(two.r.seq, 1)
  assert.strictEqual(I.readLevelDat(two.w).clock.gameTime, 5000, 'the world is the saved one')
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(two.st, 'goals.json'), 'utf8')), { goals: 'evolved-goal' }, 'the bot\'s own memory replaced the seed')
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(two.st, 'memory.json'), 'utf8')), { memory: 'm1' })
  assert.strictEqual(fs.readFileSync(path.join(two.st, 'profile.json'), 'utf8'), '{"p":1}', 'profile and zone stay what the bed wrote')
  assert.ok(!fs.existsSync(path.join(two.st, '.campaign-target.json')), 'the restore marker is not part of the bot\'s memory')
  assert.ok(fs.existsSync(path.join(two.st, 'campaign-shared', 'placed-blocks.json')))
  // the first moment of the resumed life, checked against the save
  const good = two.seg.verifyResume({ inventory: { oak_log: 5, cobblestone: 9 }, gameTime: 5000 + 300, blocks: { 'minecraft:oak_log': 40 } })
  assert.strictEqual(good.ok, true, JSON.stringify(good))
  const regen = two.seg.verifyResume({ inventory: { oak_log: 5, cobblestone: 9, stone_pickaxe: 1, iron_ingot: 4 }, gameTime: 100, blocks: { 'minecraft:oak_log': 80 } })
  assert.strictEqual(regen.ok, false)
  assert.deepStrictEqual(regen.checks.map(c => c.ok), [false, false, false], 'a bag that was given again, a clock that went back and a rebuilt stage are each caught')
  assert.deepStrictEqual(regen.checks[0].extra.map(x => x.item).sort(), ['iron_ingot', 'stone_pickaxe'])
  // a second save carries the wall clock on
  const next = two.seg.save({ worldDir: two.w, stateDir: two.st, run: RUN({ seconds: 30 }) }); assert.ok(next.ok, JSON.stringify(next))
  assert.strictEqual(next.clock.wallMs, 90000); assert.strictEqual(next.clock.gameTime, 5000, 'the (unchanged) level.dat is the clock; a real server moves it')
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(s.store.root, 'camp', 'checkpoints', '000002', 'manifest.json'), 'utf8')).provenance.resumedFrom.seq, 1)
  two.seg.close({ outcome: 'saved', seq: next.seq })
  assert.deepStrictEqual(CR.describe(s.store, 'camp').segments.map(r => [r.segment, r.outcome]), [[1, 'saved'], [2, 'saved']])
})

test('one segment at a time; a stop request ends it in an orderly way; a segment that died is noticed and its lost progress named', () => {
  const s = setup(), a = CR.openSegment(s.store, 'camp', BOT); assert.ok(a.ok)
  const b = CR.openSegment(s.store, 'camp', BOT); assert.strictEqual(b.code, 'locked')
  assert.strictEqual(CR.exclusive(s.store, 'camp', () => ({ ok: true })).code, 'locked', 'reset, destroy and cleanup do not run under a segment')
  assert.strictEqual(a.seg.stopRequested(), null)
  const req = CR.requestStop(s.store, 'camp'); assert.strictEqual(req.running, true)
  assert.match(a.seg.stopRequested(), /stop requested/)
  a.seg.close({ outcome: 'aborted' })
  assert.ok(!fs.existsSync(CR.pathsOf(s.store, 'camp').stop), 'the request is cleared with the segment')
  assert.strictEqual(CR.requestStop(s.store, 'camp').running, false)
  // a segment that was killed: its lock names a dead process, its marker is still on disk
  const dead = spawnSync(process.execPath, ['-e', '0']), p = CR.pathsOf(s.store, 'camp')
  fs.writeFileSync(p.lock, JSON.stringify({ pid: dead.pid, host: os.hostname(), token: 'dead', purpose: 'segment', at: Date.now() }))
  fs.writeFileSync(p.open, JSON.stringify({ pid: dead.pid, startedAt: '2026-12-11T10:00:00.000Z', index: 1 }))
  fs.writeFileSync(p.stop, JSON.stringify({ why: 'old request' }))
  const c = CR.openSegment(s.store, 'camp', BOT); assert.ok(c.ok, JSON.stringify(c))
  assert.strictEqual(c.seg.interrupted.pid, dead.pid); assert.strictEqual(c.seg.interrupted.interrupted, true)
  assert.strictEqual(c.seg.stopRequested(), null, 'a request left over from an earlier life does not stop this one')
  c.seg.close({ outcome: 'aborted' })
  assert.ok(CR.describe(s.store, 'camp').segments.some(r => r.interrupted), 'the log keeps the interrupted segment')
})

test('a campaign that had checkpoints is never started over silently; a changed stage or world, another bot or account are refused', () => {
  const s = setup(), one = segment(s, {}), saved = one.seg.save({ worldDir: one.w, stateDir: one.st, run: RUN() }); assert.ok(saved.ok); one.seg.close({ outcome: 'saved' })
  // the only checkpoint is damaged beyond a shallow check (a listed file went missing): it is set aside, and there is no valid one
  const cp = path.join(s.store.root, 'camp', 'checkpoints', '000001'); fs.unlinkSync(path.join(cp, 'world', 'level.dat'))
  const o = CR.openSegment(s.store, 'camp', BOT); assert.strictEqual(o.code, 'no-valid-checkpoint'); assert.match(o.reason, /campaign reset/)
  assert.strictEqual(CR.openSegment(s.store, 'camp', BOT).code, 'no-valid-checkpoint', 'still: a quarantined folder is evidence, not an empty campaign')
  // a new timeline on purpose
  assert.strictEqual(CR.exclusive(s.store, 'camp', () => s.store.reset('camp', { confirm: 'camp' })).epoch, 2)
  const again = CR.openSegment(s.store, 'camp', BOT); assert.ok(again.ok); assert.strictEqual(again.seg.fresh, true); assert.strictEqual(again.seg.epoch, 2); again.seg.close({})

  const t = setup()
  const other = CR.configOf({ sc: SC, world: { ...WORLD, seed: 99 }, plan: PLAN, bot: 'ozo' })
  assert.strictEqual(CR.openSegment(t.store, 'camp', { ...BOT, config: other }).code, 'config-changed')
  const allowed = CR.openSegment(t.store, 'camp', { ...BOT, config: other, allowConfigChange: true }); assert.ok(allowed.ok); allowed.seg.close({})
  assert.strictEqual(CR.openSegment(t.store, 'camp', { ...BOT, bot: 'smeo' }).code, 'agent-identity')
  assert.strictEqual(CR.openSegment(t.store, 'camp', { ...BOT, username: 'OzoGo444' }).code, 'agent-identity')
  assert.strictEqual(CR.openSegment(t.store, 'nope', BOT).code, 'no-campaign')
  assert.strictEqual(CR.create(t.store, 'live', { sc: SC, world: WORLD, plan: PLAN, bot: 'ozo', username: 'OzoGo444' }).code, 'live-account')
})

test('a resume is refused when the stage or the world changed since the checkpoint, and does not touch a folder that is not ours', () => {
  const s = setup(), one = segment(s, {}); assert.ok(one.seg.save({ worldDir: one.w, stateDir: one.st, run: RUN() }).ok); one.seg.close({ outcome: 'saved' })
  const other = CR.configOf({ sc: SC, world: WORLD, plan: { ...PLAN, fixtureHash: 'changed' }, bot: 'ozo' })
  const o = CR.openSegment(s.store, 'camp', { ...BOT, config: other }); assert.ok(o.ok)
  const dir = fresh('r'), r = o.seg.restore({ worldDir: path.join(dir, 'world'), runDir: dir })
  assert.strictEqual(r.code, 'config-changed'); assert.ok(!fs.existsSync(path.join(dir, 'world')), 'nothing was restored'); o.seg.close({})
  // a folder somebody else filled is not overwritten
  const p = CR.openSegment(s.store, 'camp', BOT); assert.ok(p.ok)
  const d2 = fresh('r'); fs.mkdirSync(path.join(d2, 'world')); fs.writeFileSync(path.join(d2, 'world', 'precious.txt'), 'x')
  assert.strictEqual(p.seg.restore({ worldDir: path.join(d2, 'world'), runDir: d2 }).code, 'target-not-ours'); assert.ok(fs.existsSync(path.join(d2, 'world', 'precious.txt')))
  p.seg.close({})
})

test('suspension: while the game is open nothing is restored or saved, the checkpoint stays as it was, and the run says "aborted", not "failed"', () => {
  let up = false
  const s = setup({ worldUp: () => ({ up, reasons: up ? ['Minecraft client running (pid 1)'] : [] }) })
  const one = segment(s, {}); assert.ok(one.seg.save({ worldDir: one.w, stateDir: one.st, run: RUN() }).ok); one.seg.close({ outcome: 'saved' })
  const two = segment(s)
  up = true                                                                                   // Walter opens the game during the segment
  const r = two.seg.save({ worldDir: two.w, stateDir: two.st, run: RUN() })
  assert.strictEqual(r.code, 'suspended'); assert.deepStrictEqual(s.store.info('camp').checkpoints.map(c => c.seq), [1]); assert.strictEqual(s.store.info('camp').status.state, 'suspended')
  two.seg.close({ outcome: 'aborted' })
  const three = CR.openSegment(s.store, 'camp', BOT); assert.ok(three.ok)
  const d = fresh('r'); assert.strictEqual(three.seg.restore({ worldDir: path.join(d, 'world'), runDir: d }).code, 'suspended'); assert.ok(!fs.existsSync(path.join(d, 'world')))
  three.seg.close({})
  up = false
  const ok = segment(s); assert.strictEqual(ok.r.seq, 1, 'the game closed: the same checkpoint resumes'); ok.seg.close({})
})

// ======== the command line: the disposable commands refuse the flag; the dangerous campaign commands refuse before any server work
test('bed.js: --campaign is refused by the disposable commands; campaigns never touch the held-out worlds; campaign status reads without a guard', () => {
  const bed = fresh('cli'), bedJs = path.join(__dirname, '..', 'tools', 'offline', 'bed.js')
  const run = (...a) => spawnSync(process.execPath, [bedJs, ...a, '--dir-bed', bed], { encoding: 'utf8', timeout: 60000 })
  for (const c of ['run', 'compare', 'baseline', 'scheduled']) { const r = run(c, '--campaign', 'x'); assert.strictEqual(r.status, 2, c); assert.match(r.stderr, /--campaign is not an option/) }
  const acc = run('campaign', 'create', 'x', '--scenario', 'grove-fresh-start', '--set', 'acceptance'); assert.strictEqual(acc.status, 2); assert.match(acc.stderr, /never used for a campaign/)
  assert.match(run('campaign', 'create', 'x', '--scenario', 'nope').stderr, /--scenario/)
  assert.match(run('campaign', 'create', '--scenario', 'grove-fresh-start').stderr, /name/)
  assert.strictEqual(run('campaign', 'run', 'x', '--ignore-world').status, 2)
  const st = run('campaign', 'status'); assert.strictEqual(st.status, 0, st.stderr); assert.deepStrictEqual(JSON.parse(st.stdout).campaigns, [])
  assert.ok(!fs.existsSync(path.join(bed, 'run-cache.jsonl')) && !fs.existsSync(path.join(bed, 'runs')), 'nothing else was written')
})

test('map identity survives a resume and changes on reset or a new campaign', () => {
  const { botEnv } = require('../tools/offline/lib/runner')
  const id = (name, epoch) => botEnv(fresh(), 25630, { campaign: { id: name, epoch } }).BOT_WORLD_ID
  assert.strictEqual(id('one', 1), id('one', 1))
  assert.notStrictEqual(id('one', 1), id('one', 2))
  assert.notStrictEqual(id('one', 1), id('two', 1))
})
