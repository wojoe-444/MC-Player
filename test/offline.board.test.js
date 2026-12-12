// tools/offline, the shared board in a two-player campaign (issue #462): opt-in, one folder for both bots outside both bots' folders, saved and restored with every checkpoint so a
// rollback takes it back with the world, no credential or general writable state shared. Synthetic temp folders, fake processes and child processes only: no Minecraft, no server,
// no network, no live data. (The server end of it is not part of this issue's evidence: docs/SHARED-BOARD.md lists it as a gap.)
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib')
const { spawnSync } = require('child_process')
const Cp = require('../tools/offline/lib/campaign')
const CR = require('../tools/offline/lib/campaign-run')
const Ag = require('../tools/offline/lib/agents')
const Bd = require('../tools/offline/lib/board')
const R = require('../tools/offline/lib/runner')
const Fx = require('../tools/offline/lib/fixture')
const Wd = require('../tools/offline/worlds')
const Store = require('../brain/board/store')
const { scenarios } = require('../tools/offline/scenarios')

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'offline-board-test-'))
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* os cleans it */ } })
let n = 0
const fresh = (label = 't') => { const d = path.join(TMP, `${label}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d }

// ---- a synthetic level.dat and playerdata, as in offline.agents.test.js
const N = {
  str: (s) => { const b = Buffer.from(s, 'utf8'), h = Buffer.alloc(2); h.writeUInt16BE(b.length); return Buffer.concat([h, b]) },
  named: (t, name, payload) => Buffer.concat([Buffer.from([t]), N.str(name), payload]),
  i32: (v) => { const b = Buffer.alloc(4); b.writeInt32BE(v); return b }, i64: (v) => { const b = Buffer.alloc(8); b.writeBigInt64BE(BigInt(v)); return b }, f64: (v) => { const b = Buffer.alloc(8); b.writeDoubleBE(v); return b },
  compound: (...kids) => Buffer.concat([...kids, Buffer.from([0])]),
  list: (type, items) => Buffer.concat([Buffer.from([type]), N.i32(items.length), ...items]),
}
const gz = (root) => zlib.gzipSync(Buffer.concat([Buffer.from([10]), N.str(''), root]))
const levelDat = ({ seed = 7, version = '1.21.6', name = 'world', time = 1000 } = {}) => gz(N.compound(N.named(10, 'Data', N.compound(N.named(8, 'LevelName', N.str(name)), N.named(4, 'Time', N.i64(time)), N.named(4, 'DayTime', N.i64(time)),
  N.named(10, 'WorldGenSettings', N.compound(N.named(4, 'seed', N.i64(seed)))), N.named(10, 'Version', N.compound(N.named(8, 'Name', N.str(version))))))))
const playerDat = (pos = [0.5, 64, 0.5]) => gz(N.compound(N.named(9, 'Inventory', N.list(10, [])), N.named(9, 'Pos', N.list(6, pos.map(N.f64)))))
const TEAM = Ag.roster(['ozo', 'smeo']), PROFILE = { ozo: 'OzoGo444', smeo: 'Smeo444' }
function makeWorld(dir, time = 1000) {
  fs.mkdirSync(path.join(dir, 'region'), { recursive: true }); fs.mkdirSync(path.join(dir, 'playerdata'), { recursive: true })
  for (const a of TEAM) fs.writeFileSync(path.join(dir, 'playerdata', a.uuid + '.dat'), playerDat())
  fs.writeFileSync(path.join(dir, 'level.dat'), levelDat({ time })); fs.writeFileSync(path.join(dir, 'region', 'r.0.0.mca'), 'region-0'.repeat(40))
  return dir
}
const SC = scenarios.find(s => s.name === 'grove-fresh-start'), WORLD = (({ set, ...w }) => w)(Wd.LEGACY_WORLD), PLAN = Fx.plan(SC, WORLD)
const CONFIG_PLAIN = CR.configOf({ sc: SC, world: WORLD, plan: PLAN, bot: 'ozo', bots: ['ozo', 'smeo'] })
const CONFIG_BOARD = CR.configOf({ sc: SC, world: WORLD, plan: PLAN, bot: 'ozo', bots: ['ozo', 'smeo'], board: true })

function setup({ board = true } = {}) {
  const base = fresh('bed')
  const store = Cp.createStore({ root: path.join(base, 'campaigns'), bedDir: base, pollMs: 0, worldUp: () => ({ up: false, reasons: [] }), freeBytes: () => 1e12, limits: { minFreeBytes: 0 } })
  const made = CR.create(store, 'duo', { sc: SC, world: WORLD, plan: PLAN, agents: TEAM, bots: ['ozo', 'smeo'], board }); assert.ok(made.ok, JSON.stringify(made))
  return { base, store, config: board ? CONFIG_BOARD : CONFIG_PLAIN }
}
const RUN = (o = {}) => ({ id: 'run-1', seconds: 60, startedAtMs: Date.UTC(2026, 11, 11, 12), endedAtMs: Date.UTC(2026, 11, 11, 12, 1), minutes: 1, scale: 1, botRandom: null, scenario: SC.name, world: WORLD, bedVersion: 'v1', code: { commit: 'abc' }, profile: {},
  deps: {}, stop: 'time', deaths: {}, inventory: {}, inventories: { ozo: {}, smeo: {} }, blocks: { 'minecraft:oak_log': 40 }, manifest: { conditionKey: 'ck', runKey: 'rk' }, ...o })

// one two-bot segment the way the runner does it: open, restore (world, agents, the board), prepare the board, [play], save. -> { seg, dir, w, st, boardDir, boards: { ozo, smeo } (handles), atResume }
function segment(s, { play = null, save = true, clock = 5000 } = {}) {
  const o = CR.openSegment(s.store, 'duo', { agents: TEAM, config: s.config }); assert.ok(o.ok, JSON.stringify(o))
  const seg = o.seg, dir = fresh('seg'), w = path.join(dir, 'world'), boardDir = Bd.dirOf(dir), st = {}
  const r = seg.restore({ worldDir: w, runDir: dir, boardDir }); assert.ok(r.ok, JSON.stringify(r))
  if (!r.resumed) makeWorld(w, clock)
  for (const a of TEAM) { st[a.id] = path.join(dir, 'bots', a.id, 'brain', 'state'); fs.mkdirSync(st[a.id], { recursive: true }); fs.writeFileSync(path.join(st[a.id], 'profile.json'), JSON.stringify({ name: PROFILE[a.id] })); fs.writeFileSync(path.join(st[a.id], 'private.json'), JSON.stringify({ secretOf: a.id })) }
  const out = { seg, dir, w, st, boardDir, r }
  if (seg.config.board) {
    const worldId = `campaign:${seg.id}:${seg.epoch}`, prep = Bd.prepare({ dir: boardDir, worldId, agents: TEAM }); assert.ok(prep.ok, JSON.stringify(prep))
    out.atResume = prep.summary; out.worldId = worldId; out.created = prep.created
    const t = { v: clock }; out.clock = t
    out.boards = Object.fromEntries(TEAM.map(a => [a.id, Store.open({ dir: boardDir, writer: a.id, world: worldId, now: () => t.v }).board]))
  }
  if (play) play(out)
  if (save) {
    const sum = seg.config.board ? Bd.settle(boardDir) && Bd.summarize(boardDir) : null
    const saved = seg.save({ worldDir: w, stateDirs: st, ...(seg.config.board ? { boardDir } : {}), run: RUN({ ...(sum ? { board: { seq: sum.seq, head: sum.head, world: sum.world } } : {}) }) }); assert.ok(saved.ok, JSON.stringify(saved))
    out.saved = saved; out.stopSummary = sum; seg.close({ outcome: 'saved', seq: saved.seq })
  }
  return out
}

// ======== opt-in: nothing changes for a campaign without the flag
test('opt-in: a campaign without --board has the config it always had (no board key), records nothing about a board and checks nothing; one bot cannot have a board', () => {
  assert.strictEqual('board' in CONFIG_PLAIN, false); assert.deepStrictEqual(Object.keys(CONFIG_PLAIN).sort(), ['bots', 'fixture', 'kind', 'scenario', 'world'])
  assert.strictEqual(CONFIG_BOARD.board, true); assert.notStrictEqual(Cp.fingerprint(CONFIG_PLAIN), Cp.fingerprint(CONFIG_BOARD), 'the board setting is part of the pinned config: it cannot change silently')
  assert.deepStrictEqual(CR.configOf({ sc: SC, world: WORLD, plan: PLAN, bot: 'ozo' }), CR.configOf({ sc: SC, world: WORLD, plan: PLAN, bot: 'ozo', board: false }), 'a single-player config is untouched')
  const base = fresh('solo'), store = Cp.createStore({ root: path.join(base, 'campaigns'), bedDir: base, pollMs: 0, worldUp: () => ({ up: false, reasons: [] }), freeBytes: () => 1e12, limits: { minFreeBytes: 0 } })
  assert.strictEqual(CR.create(store, 'solo', { sc: SC, world: WORLD, plan: PLAN, agents: [TEAM[0]], bots: ['ozo'], board: true }).code, 'invalid')
  const plain = setup({ board: false }), one = segment(plain, { clock: 1000 })
  const m = JSON.parse(fs.readFileSync(path.join(plain.store.root, 'duo', 'checkpoints', '000001', 'manifest.json'), 'utf8'))
  assert.strictEqual(m.shared, undefined); assert.ok(!Object.keys(m.files).some(f => f.startsWith('shared/')), 'no shared folder in a campaign without a board')
  assert.strictEqual(fs.existsSync(one.boardDir), false)
  const two = segment(plain, { save: false }); assert.strictEqual(two.r.resumed, true); assert.strictEqual(fs.existsSync(two.boardDir), false, 'a resume without a board makes none')
  const v = two.seg.verifyResume({ inventories: { ozo: {}, smeo: {} }, gameTime: 1010, blocks: { 'minecraft:oak_log': 40 } })
  assert.ok(!v.checks.some(c => /board/.test(c.id)), 'no board check where there is no board'); two.seg.close({ outcome: 'aborted' })
  // the command line refuses a board for one bot before anything is written
  const bed = fresh('cli'), bedJs = path.join(__dirname, '..', 'tools', 'offline', 'bed.js')
  const refused = spawnSync(process.execPath, [bedJs, 'campaign', 'create', 'x', '--scenario', 'grove-fresh-start', '--bot', 'ozo', '--board', '--dir-bed', bed], { encoding: 'utf8', timeout: 60000 })
  assert.notStrictEqual(refused.status, 0); assert.match(refused.stderr + refused.stdout, /two bots/); assert.ok(!fs.existsSync(path.join(bed, 'campaigns', 'x')))
})

// ======== the environment each bot gets
test('environment: with a board each bot gets its folder and its own writer id and nothing else about it; no credential, no private file path, no general writable state is shared', () => {
  const run = fresh('run'), folders = Ag.botFolders(run, TEAM), dir = Bd.dirOf(run), keys = { GITHUB_TOKEN: 'x', ANTHROPIC_API_KEY: 'y', MC_FRESH_MCA_TOKEN: 'z' }, was = {}
  for (const [k, v] of Object.entries(keys)) { was[k] = process.env[k]; process.env[k] = v }
  try {
    const mk = (a, extra = {}) => R.botEnv(run, 25630, { name: a.username, campaign: { id: 'cid', epoch: 1 }, sharedDir: Ag.sharedDirOf(folders[a.id]), board: { dir, agent: a }, ...extra })
    const envs = Object.fromEntries(TEAM.map(a => [a.id, mk(a)]))
    Ag.assertIsolated(envs, folders); Bd.assertBoardIsolated(envs, folders, dir)
    for (const a of TEAM) {
      assert.strictEqual(envs[a.id].BOT_BOARD_DIR, path.resolve(dir)); assert.strictEqual(envs[a.id].BOT_BOARD_WRITER, a.id)
      assert.deepStrictEqual(Object.keys(envs[a.id]).filter(k => /^BOT_BOARD/.test(k)).sort(), ['BOT_BOARD_DIR', 'BOT_BOARD_WRITER'])
      for (const k of Object.keys(keys)) assert.strictEqual(envs[a.id][k], undefined, k + ' is not passed on')
      for (const k of Ag.PRIVATE_KEYS) { const v = envs[a.id][k]; if (v && /[\\/]/.test(v)) assert.ok(!path.resolve(v).startsWith(path.resolve(dir)), `${k} is not inside the board`) }
    }
    assert.strictEqual(envs.ozo.BOT_BOARD_DIR, envs.smeo.BOT_BOARD_DIR, 'one board for both'); assert.notStrictEqual(envs.ozo.BOT_SHARED, envs.smeo.BOT_SHARED, 'their own shared files stay their own')
    assert.strictEqual(envs.ozo.BOT_WORLD_ID, envs.smeo.BOT_WORLD_ID)
    // what the checks refuse
    assert.throws(() => Bd.assertBoardIsolated({ ozo: envs.ozo }, folders, dir), /two or more/)
    assert.throws(() => Bd.assertBoardIsolated({ ...envs, smeo: { ...envs.smeo, BOT_BOARD_WRITER: 'ozo' } }, folders, dir), /as ozo|write to the board/)
    assert.throws(() => Bd.assertBoardIsolated({ ...envs, smeo: { ...envs.smeo, BOT_BOARD_DIR: path.join(run, 'elsewhere') } }, folders, dir), /does not point/)
    assert.throws(() => Bd.assertBoardIsolated(envs, { ...folders, ozo: run }, dir), /overlaps the folder/)
    assert.throws(() => Bd.assertBoardIsolated(envs, folders, path.join(folders.ozo, 'board')), /overlaps the folder|does not point/)
    assert.throws(() => Bd.assertBoardIsolated({ ...envs, ozo: { ...envs.ozo, BOT_SHARED: path.join(dir, 'mine') } }, folders, dir), /points into the shared board|private BOT_SHARED/)
    assert.throws(() => Bd.assertBoardIsolated({ ...envs, ozo: { ...envs.ozo, SOMETHING: path.join(dir, 'x', 'y') } }, folders, dir), /points into the shared board/)
    fs.mkdirSync(path.join(dir, 'auth-cache'), { recursive: true }); assert.throws(() => Bd.assertBoardIsolated(envs, folders, dir), /secret-looking file/); fs.rmSync(path.join(dir, 'auth-cache'), { recursive: true })
    assert.throws(() => Ag.assertIsolated({ ...envs, smeo: { ...envs.smeo, GITHUB_TOKEN: 't' } }, folders), /credential-like/)
    // without a board in the config the bot env is exactly what it was
    const plain = R.botEnv(run, 25630, { name: 'OzoOffline', campaign: { id: 'cid', epoch: 1 }, sharedDir: Ag.sharedDirOf(folders.ozo) }); assert.deepStrictEqual(Object.keys(plain).filter(k => /^BOT_BOARD/.test(k)), [])
    const strip = (e) => Object.fromEntries(Object.entries(e).filter(([k]) => !/^BOT_BOARD/.test(k))); assert.deepStrictEqual(strip(envs.ozo), plain)
  } finally { for (const [k, v] of Object.entries(was)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } }
  assert.strictEqual(Bd.prepare({ dir: fresh('x'), worldId: 'w:1', agents: [TEAM[0]] }).code, 'invalid', 'a board needs two agents')
})

// ======== checkpoint, resume, rollback
test('checkpoint: the board is saved with the world and each bot, comes back to a fresh run folder identical (same head hash), and the resume check proves it before any bot starts', () => {
  const s = setup()
  const a = segment(s, { play: (x) => {
    assert.ok(x.created && x.atResume.seq === 0)
    x.boards.ozo.hello(); x.boards.smeo.hello()
    x.boards.ozo.offer({ lid: 'coal', item: 'coal', quantity: 6, op: 'o1' }); x.boards.smeo.hold({ target: 'ozo/coal', lid: 'm', units: 2, ttl: 20000, op: 'h1' }); x.boards.smeo.request({ lid: 'wool', item: 'white_wool', quantity: 1, op: 'r1' })
    fs.writeFileSync(path.join(x.boardDir, Store.LOCK), JSON.stringify({ pid: 999999, host: os.hostname(), token: 'left-by-a-killed-bot', at: 1 }))      // a killed bot's lock: never checkpointed, and recovered when its owner is gone
  } })
  assert.ok(a.stopSummary.ok && a.stopSummary.seq === 5, JSON.stringify(a.stopSummary))
  const m = JSON.parse(fs.readFileSync(path.join(s.store.root, 'duo', 'checkpoints', '000001', 'manifest.json'), 'utf8'))
  assert.deepStrictEqual(Object.keys(m.shared), ['board']); assert.ok(m.files['shared/board/board.jsonl']); assert.ok(!Object.keys(m.files).some(f => /board\.lock/.test(f)), 'no lock in a checkpoint')
  assert.ok(!Object.keys(m.files).some(f => /^agents\/[a-z]+\/.*board/.test(f)), 'the board is in neither bot\'s folder in the checkpoint')
  assert.strictEqual(m.provenance.stop.board.head, a.stopSummary.head); assert.strictEqual(Store.inspect(Bd.dirOf(a.dir)).seq, 5)
  const v = s.store.verify('duo', { deep: true }); assert.ok(v.ok, JSON.stringify(v))

  const b = segment(s, { save: false })
  assert.strictEqual(b.r.resumed, true); assert.notStrictEqual(b.boardDir, a.boardDir, 'a new run folder; the board came from the checkpoint, not from the last run\'s folder')
  assert.strictEqual(b.created, false, 'restored, not created'); assert.strictEqual(b.atResume.head, a.stopSummary.head); assert.strictEqual(b.atResume.seq, 5); assert.strictEqual(b.atResume.world, b.worldId)
  const ok = b.seg.verifyResume({ inventories: { ozo: {}, smeo: {} }, gameTime: 5010, blocks: { 'minecraft:oak_log': 40 }, board: b.atResume }); assert.ok(ok.ok, JSON.stringify(ok.checks.filter(c => !c.ok)))
  assert.ok(ok.checks.some(c => c.id === 'board is the saved board' && c.ok))
  // the restored board still holds what the bots had put on it, under its owners' names, and the hold is still the holder's
  assert.deepStrictEqual(b.boards.ozo.view().records.map(r => r.id).sort(), ['ozo/coal', 'smeo/wool']); assert.strictEqual(b.boards.ozo.view().records.find(r => r.id === 'ozo/coal').reserved, 2)
  // a retry of an op from before the checkpoint is the same answer, not a second hold
  assert.ok(b.boards.smeo.hold({ target: 'ozo/coal', lid: 'm', units: 2, ttl: 20000, op: 'h1' }).duplicate)
  // tampering with the restored board, or a board that did not come back, is a failed resume check
  fs.appendFileSync(path.join(b.boardDir, Store.FILE), 'garbage\n')
  assert.strictEqual(b.seg.verifyResume({ inventories: { ozo: {}, smeo: {} }, gameTime: 5010, blocks: { 'minecraft:oak_log': 40 }, board: Bd.summarize(b.boardDir) }).checks.find(c => /board/.test(c.id)).ok, false)
  const empty = { present: true, ok: true, seq: 0, head: null, world: b.worldId }
  assert.strictEqual(b.seg.verifyResume({ inventories: { ozo: {}, smeo: {} }, gameTime: 5010, blocks: { 'minecraft:oak_log': 40 }, board: empty }).checks.find(c => /board/.test(c.id)).ok, false, 'a reset board is not the saved one')
  assert.strictEqual(b.seg.verifyResume({ inventories: { ozo: {}, smeo: {} }, gameTime: 5010, blocks: { 'minecraft:oak_log': 40 }, board: { present: false } }).checks.find(c => /board/.test(c.id)).ok, false)
  b.seg.close({ outcome: 'aborted' })
})
test('rollback: a segment that dies after its checkpoint takes its board writes with it; restoring an older checkpoint puts the board back to that moment, in step with the world and the bots', () => {
  const s = setup()
  const cp1 = segment(s, { play: (x) => { x.boards.ozo.hello(); x.boards.smeo.hello(); x.boards.ozo.offer({ lid: 'iron', item: 'iron_ingot', quantity: 1, op: 'o' }) } })       // checkpoint 1: one offer, nobody holds it
  const cp2 = segment(s, { clock: 9000, play: (x) => { assert.strictEqual(x.boards.smeo.hold({ target: 'ozo/iron', lid: 'mine', ttl: 30000, op: 'claim' }).ok, true); x.boards.ozo.fact({ lid: 'late', topic: 'note', op: 'f' }) } })     // checkpoint 2: smeo holds it
  assert.strictEqual(cp2.saved.seq, 2)
  // a third segment plays, writes, and is killed before it saves: its run folder (and board) is simply never restored
  const dead = segment(s, { save: false, play: (x) => { assert.strictEqual(x.boards.ozo.view().records.find(r => r.id === 'ozo/iron').available, 0, 'resumed from checkpoint 2: held'); x.boards.ozo.fact({ lid: 'lost', topic: 'note', op: 'lost' }) } }); dead.seg.close({ outcome: 'aborted' })
  const next = segment(s, { save: false })
  assert.strictEqual(next.r.seq, 2); assert.strictEqual(next.boards.ozo.view().records.some(r => r.id === 'ozo/lost'), false, 'what the dead segment wrote is gone with it'); assert.ok(next.boards.ozo.view().records.some(r => r.id === 'ozo/late')); next.seg.close({ outcome: 'aborted' })
  // roll back to checkpoint 1 on purpose: the store restores world, both bots and the board of ONE checkpoint
  const dir = fresh('rb'), w = path.join(dir, 'world'), boardDir = Bd.dirOf(dir), agents = Object.fromEntries(TEAM.map(a => [a.id, path.join(dir, 'bots', a.id)]))
  const r = s.store.restore('duo', { seq: 1, worldDir: w, agents, shared: { board: boardDir }, identity: { agents: Object.fromEntries(TEAM.map(a => [a.id, { username: a.username }])) } }); assert.ok(r.ok, JSON.stringify(r)); assert.deepStrictEqual(r.restored.shared, ['board'])
  const back = Store.open({ dir: boardDir, writer: 'smeo', world: cp1.worldId, now: () => 9500 }).board
  const iron = back.view().records.find(x => x.id === 'ozo/iron'); assert.strictEqual(iron.available, 1, 'at checkpoint 1 nobody held the iron: the hold made after it is gone'); assert.strictEqual(back.view().records.some(x => x.id === 'ozo/late'), false)
  assert.strictEqual(Store.inspect(boardDir).head, cp1.stopSummary.head, 'byte for byte the board of checkpoint 1')
  // and the bot that asks again gets it, as it would have in that timeline (the old op was never part of it)
  assert.ok(back.hold({ target: 'ozo/iron', lid: 'mine', ttl: 30000, op: 'claim' }).ok && !back.hold({ target: 'ozo/iron', lid: 'mine', ttl: 30000, op: 'claim' }).code)
  assert.strictEqual(s.store.restore('duo', { seq: 1, shared: { board: boardDir } }).ok, true, 'restoring over a folder that is ours (marked) is allowed: it is how a rollback replaces a board')
  // a stranger's folder is not overwritten, and only fixed names are allowed
  const stranger = fresh('stranger'); fs.writeFileSync(path.join(stranger, 'mine.txt'), 'x')
  assert.strictEqual(s.store.restore('duo', { seq: 1, shared: { board: stranger } }).code, 'target-not-ours'); assert.strictEqual(fs.readFileSync(path.join(stranger, 'mine.txt'), 'utf8'), 'x')
  assert.strictEqual(s.store.restore('duo', { seq: 1, shared: { '../x': fresh('y') } }).code, 'invalid')
})
test('a reset campaign is a new world: its board is bound to the new world id and the old board is refused', () => {
  const s = setup(), a = segment(s, { play: (x) => { x.boards.ozo.offer({ lid: 'old', item: 'dirt', quantity: 1, op: 'o' }) } })
  const reset = s.store.reset('duo', { confirm: 'duo' }); assert.ok(reset.ok, JSON.stringify(reset))
  const b = segment(s, { save: false }); assert.ok(!b.r.resumed, 'a reset campaign has no checkpoint to resume'); assert.strictEqual(b.created, true, 'a new timeline starts an empty board')
  assert.notStrictEqual(b.worldId, a.worldId); assert.deepStrictEqual(b.boards.ozo.view().records, [])
  // the old board folder cannot be opened as the new world
  assert.strictEqual(Store.open({ dir: a.boardDir, writer: 'ozo', world: b.worldId, now: () => 1 }).code, 'wrong-world')
  assert.strictEqual(Bd.prepare({ dir: a.boardDir, worldId: b.worldId, agents: TEAM }).code, 'wrong-world')
  b.seg.close({ outcome: 'aborted' })
})
test('restart of one bot does not touch the board: the others\' records stay, the restarted process says hello again, nothing is reset', async () => {
  const s = setup(), a = segment(s, { save: false })
  a.boards.ozo.hello(); a.boards.smeo.hello(); a.boards.ozo.offer({ lid: 'x', item: 'dirt', quantity: 1, op: 'o' })
  const before = Store.inspect(a.boardDir)
  // smeo's process is replaced by a new one (a new handle, a new pid in real life)
  const again = Store.open({ dir: a.boardDir, writer: 'smeo', world: a.worldId, now: () => 5100 }).board
  assert.ok(again.hello({ op: 'hello-restart' }).ok)
  const after = Bd.summarize(a.boardDir)
  assert.strictEqual(after.seq, before.seq + 1); assert.strictEqual(after.writers.smeo.hellos, 2); assert.strictEqual(after.writers.ozo.hellos, 1, 'ozo was not restarted'); assert.strictEqual(again.view().records.length, 1)
  a.seg.close({ outcome: 'aborted' })
})

test('an ordinary run cannot inherit a shell board or another writer', () => {
  const vars = { BOT_BOARD_DIR: 'elsewhere', BOT_BOARD_WRITER: 'someone', BOT_BOARD: '1' }
  const old = Object.entries(vars).map(([key]) => [key, process.env[key]])
  try {
    Object.assign(process.env, vars)
    const env = R.botEnv(os.tmpdir(), 25630)
    assert.deepStrictEqual(Object.keys(env).filter(k => /^BOT_BOARD/i.test(k)), [])
  } finally {
    for (const [k, v] of old) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
})
