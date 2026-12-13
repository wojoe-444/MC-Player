// brain/board as a module of a bot (issue #462): off unless the runner switches it on, one door (bot._board), and no way to reach what the bot keeps private.
// A fake bot and temp folders only: no Minecraft, no server, no network, no live data.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto')
const { spawn } = require('child_process')
const Store = require('../brain/board/store')
const R = require('../tools/offline/lib/runner')
const Ag = require('../tools/offline/lib/agents')
const Bd = require('../tools/offline/lib/board')

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'board-module-test-'))
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* os cleans it */ } })
let n = 0
const fresh = (label = 'm') => { const d = path.join(TMP, `${label}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d }
const WORKER = path.join(__dirname, 'board.module.worker.js')
const TEAM = Ag.roster(['ozo', 'smeo'])
const WORLD = 'campaign:cid:1'

// the environment a bot of a two-player campaign with a board gets from the runner (same function the bed calls), run folder and all
function setup() {
  const run = fresh('run'), folders = Ag.botFolders(run, TEAM), dir = Bd.dirOf(run)
  const prep = Bd.prepare({ dir, worldId: WORLD, agents: TEAM }); assert.ok(prep.ok, JSON.stringify(prep))
  const envs = Object.fromEntries(TEAM.map(a => [a.id, R.botEnv(run, 25630, { name: a.username, campaign: { id: 'cid', epoch: 1 }, sharedDir: Ag.sharedDirOf(folders[a.id]), board: { dir, agent: a } })]))
  return { run, folders, dir, envs }
}
// only what a child needs: node, the paths it was given and the two board variables; never the whole environment of the test
const childEnv = (e) => ({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, BOT_WORLD_ID: e.BOT_WORLD_ID, ...(e.BOT_BOARD_DIR ? { BOT_BOARD_DIR: e.BOT_BOARD_DIR, BOT_BOARD_WRITER: e.BOT_BOARD_WRITER } : {}) })
const runBot = (env, spec) => new Promise((resolve, reject) => {
  const p = spawn(process.execPath, [WORKER, JSON.stringify(spec)], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let out = '', err = ''; p.stdout.on('data', d => { out += d }); p.stderr.on('data', d => { err += d })
  p.on('close', code => { try { resolve(JSON.parse(out.trim().split('\n').pop())) } catch { reject(new Error(`bot exited ${code}: ${err || out}`)) } })
})
const treeHash = (dir) => { const h = crypto.createHash('sha256'); const walk = (d) => { for (const e of fs.readdirSync(d).sort()) { const f = path.join(d, e); if (fs.statSync(f).isDirectory()) walk(f); else h.update(e + fs.readFileSync(f)) } }; walk(dir); return h.digest('hex') }

test('off by default: with no board variables nothing is defined, read or written, and a single-player bot is exactly what it was', async () => {
  const folder = fresh('solo'), before = fs.readdirSync(folder).length
  const r = await runBot({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, BOT_WORLD_ID: WORLD }, { age: 5, calls: [{ verb: 'view' }] })
  assert.strictEqual(r.loaded, false); assert.strictEqual(r.hasDoor, false); assert.deepStrictEqual(r.touched.filter(k => k !== '_board'), [], 'off: the module did not look at the bot at all')
  assert.strictEqual(fs.readdirSync(folder).length, before)
  // BOT_BOARD=0 switches it off even where a board exists
  const { envs } = setup()
  const off = await runBot({ ...childEnv(envs.ozo), BOT_BOARD: '0' }, { age: 5, calls: [] }); assert.strictEqual(off.hasDoor, false)
  // a runner without --board gives no board variable at all
  const run = fresh('plain'), env = R.botEnv(run, 25630, { name: 'OzoOffline', campaign: { id: 'cid', epoch: 1 }, sharedDir: path.join(run, 's') })
  assert.deepStrictEqual(Object.keys(env).filter(k => /^BOT_BOARD/.test(k)), [])
  // no world identity: stays off (a board is bound to one world)
  const noWorld = await runBot({ ...childEnv(envs.ozo), BOT_WORLD_ID: '' }, { age: 5, calls: [] }); assert.strictEqual(noWorld.hasDoor, false)
  // a bot of another world, or a name that is not a writer, is refused by the board itself
  const other = await runBot({ ...childEnv(envs.ozo), BOT_WORLD_ID: 'campaign:cid:2' }, { age: 5, calls: [] }); assert.strictEqual(other.hasDoor, false); assert.strictEqual(other.error.code, 'wrong-world')
  const stranger = await runBot({ ...childEnv(envs.ozo), BOT_BOARD_WRITER: 'mallory' }, { age: 5, calls: [] }); assert.strictEqual(stranger.hasDoor, false); assert.strictEqual(stranger.error.code, 'unknown-writer')
})

test('two bot processes, each with the environment the runner built, reach one board: both say hello from their own pid and each sees what the other published', async () => {
  const { dir, envs } = setup()
  const go = path.join(dir, 'GO')
  const ps = [
    runBot(childEnv(envs.ozo), { age: 1200, go, calls: [{ verb: 'offer', args: { lid: 'iron', item: 'iron_ingot', quantity: 3, op: 'o1' } }, { verb: 'fact', args: { lid: 'pond', topic: 'water', body: { x: 4, y: 63, z: 9 }, op: 'f1' } }] }),
    runBot(childEnv(envs.smeo), { age: 1200, go, calls: [{ verb: 'request', args: { lid: 'wool', item: 'white_wool', quantity: 2, op: 'r1' } }] })]
  await new Promise(r => setTimeout(r, 400)); fs.writeFileSync(go, 'go')
  const [o, s] = await Promise.all(ps)
  assert.ok(o.hasDoor && s.hasDoor); assert.strictEqual(o.writer, 'ozo'); assert.strictEqual(s.writer, 'smeo'); assert.notStrictEqual(o.pid, s.pid)
  assert.ok(o.results.every(x => x.ok) && s.results.every(x => x.ok), JSON.stringify([o.results, s.results]))
  // a later pair of processes (restarts) read the whole board and the smeo one reserves ozo's offer; ozo's restart finds its own record under its own id
  const [o2, s2] = await Promise.all([runBot(childEnv(envs.ozo), { age: 1300, calls: [{ verb: 'view' }] }), runBot(childEnv(envs.smeo), { age: 1300, calls: [{ verb: 'view' }, { verb: 'hold', args: { target: 'ozo/iron', lid: 'mine', units: 2, ttl: 600, op: 'h1' } }, { verb: 'view' }] })])
  assert.deepStrictEqual(o2.results[0].records.map(r => r.id).sort(), ['ozo/iron', 'ozo/pond', 'smeo/wool'])
  assert.deepStrictEqual(s2.results[0].records.map(r => r.id).sort(), ['ozo/iron', 'ozo/pond', 'smeo/wool'])
  assert.ok(s2.results[1].ok && s2.results[1].permission === false)
  assert.strictEqual(s2.results[2].records.find(r => r.id === 'ozo/iron').available, 1)
  const sum = Bd.summarize(dir), detail = JSON.stringify({ sum, procs: { o, s, o2, s2 } }); assert.ok(sum.ok, detail)
  // every process says, in its own log, that its hello reached the board (a hello that failed, e.g. on a lock, used to be silent)
  for (const p of [o, s, o2, s2]) assert.ok(p.logs.some(l => l.includes(`as ${p.writer} (pid ${p.pid},`)), `pid ${p.pid} (${p.writer}) said no hello: ${detail}`)
  assert.strictEqual(sum.writers.ozo.hellos, 2, detail); assert.strictEqual(sum.writers.smeo.hellos, 2, 'each process said hello once; a restart says it again: ' + detail)
  // the board lists each writer's distinct pids: both of its processes' pids, which are two unless the OS reused the first pid for the restart (see the test below)
  const distinct = (...ps) => [...new Set(ps)].sort((a, b) => a - b), sorted = (a) => [...a].sort((x, y) => x - y)
  assert.deepStrictEqual(sorted(sum.writers.ozo.pids), distinct(o.pid, o2.pid), detail); assert.deepStrictEqual(sorted(sum.writers.smeo.pids), distinct(s.pid, s2.pid), detail)
  assert.strictEqual(sum.world, WORLD)
})

test('a restart that the OS gives the pid of the process before it still says hello again; reloading the module in one process still says it once', async () => {
  const { dir, envs } = setup()
  const o = await runBot(childEnv(envs.ozo), { age: 100, registers: 2, reload: true, calls: [] })
  const once = Bd.summarize(dir); assert.ok(once.ok, JSON.stringify(once)); assert.strictEqual(once.writers.ozo.hellos, 1, 'a reconnect in the same process is not a new process: ' + JSON.stringify({ once, o }))
  // the controlled interleaving: the restarted process reports the first one's pid, as Windows may hand it out again once the first has exited
  const o2 = await runBot(childEnv(envs.ozo), { age: 200, reusePid: o.pid, calls: [{ verb: 'view' }] })
  assert.strictEqual(o2.pid, o.pid); assert.ok(o2.results[0].ok, JSON.stringify(o2))
  const sum = Bd.summarize(dir), detail = JSON.stringify({ sum, procs: { o, o2 } }); assert.ok(sum.ok, detail)
  assert.ok(o2.logs.some(l => l.includes(`as ozo (pid ${o.pid},`)), detail)
  assert.strictEqual(sum.writers.ozo.hellos, 2, 'the restart said hello again although its pid is the old one: ' + detail)
  assert.deepStrictEqual(sum.writers.ozo.pids, [o.pid], detail); assert.strictEqual(sum.writers.smeo.hellos, 0, detail)
})

test('private stays private: the module reads nothing of the bot but its clock; what the bot does not publish is not on the board; the board lives outside both bots\' folders', async () => {
  const { run, folders, dir, envs } = setup()
  // each bot's folder holds private stock and unshared knowledge, as the real one does (bag, chest index, world memory)
  const SECRET = { ozo: 'PRIVATE-STOCK-OZO-17-iron', smeo: 'UNSHARED-KNOWLEDGE-SMEO-cave-at-1234' }
  for (const a of TEAM) {
    const st = Ag.stateDirOf(folders[a.id]); fs.mkdirSync(path.join(st, 'memory', 'world', WORLD.replace(/:/g, '_')), { recursive: true }); fs.mkdirSync(Ag.sharedDirOf(folders[a.id]), { recursive: true })
    fs.writeFileSync(path.join(st, 'memory', 'world', WORLD.replace(/:/g, '_'), a.id + '.json'), JSON.stringify({ containers: { c1: { items: SECRET[a.id] } } }))
    fs.writeFileSync(path.join(st, 'inventory-notes.json'), JSON.stringify({ bag: SECRET[a.id] })); fs.writeFileSync(path.join(Ag.sharedDirOf(folders[a.id]), 'placed-blocks.json'), JSON.stringify([SECRET[a.id]]))
  }
  const before = Object.fromEntries(TEAM.map(a => [a.id, treeHash(folders[a.id])]))
  const o = await runBot(childEnv(envs.ozo), { age: 50, calls: [{ verb: 'offer', args: { lid: 'ore', item: 'iron_ore', quantity: 2, op: 'o' } }, { verb: 'fact', args: { lid: 'a', topic: 'note', body: { says: 'I may share a pond' }, op: 'f' } }, { verb: 'view' }, { verb: 'status' }] })
  const s = await runBot(childEnv(envs.smeo), { age: 50, calls: [{ verb: 'hold', args: { target: 'ozo/ore', lid: 'h', units: 1, op: 'h' } }, { verb: 'view' }, { verb: 'holds' }] })
  assert.ok(o.results.every(x => x.ok) && s.results.every(x => x.ok))
  // the module touched the bot's clock and, for the hello and its listeners, nothing else: not the bag, the position, a block or a chest
  const allowed = new Set(['time', 'on', 'once', 'removeListener', 'then', 'username']); for (const w of [o, s]) assert.deepStrictEqual(w.touched.filter(k => !allowed.has(k)).filter(k => k !== '_board' && k !== '_boardError'), [], 'only the clock and its listener hooks were looked at')
  for (const a of TEAM) assert.strictEqual(treeHash(folders[a.id]), before[a.id], `${a.id}'s own folder is byte for byte what it was`)
  // the board holds exactly what was published, and none of the private strings
  const journal = fs.readFileSync(path.join(dir, Store.FILE), 'utf8')
  for (const v of Object.values(SECRET)) assert.ok(!journal.includes(v), 'the journal never saw ' + v)
  assert.ok(!journal.includes('diamond') && !journal.includes('"x":1'), 'not the fake bag nor the fake position either')
  assert.deepStrictEqual(s.results[1].records.map(r => r.id).sort(), ['ozo/a', 'ozo/ore'])
  // the board folder is not inside either bot's folder and the isolation check says so
  Bd.assertBoardIsolated(envs, folders, dir)
  assert.throws(() => Bd.assertBoardIsolated(envs, { ...folders, ozo: path.dirname(dir) }, dir), /overlaps the folder/)
  assert.ok(!dir.startsWith(folders.ozo) && !dir.startsWith(folders.smeo))
})

test('a claim is not permission, seen from a bot: every answer through bot._board carries permission false, and permission() is no for owner, holder and a fulfilled hold alike', async () => {
  const { envs } = setup()
  const o = await runBot(childEnv(envs.ozo), { age: 10, calls: [{ verb: 'offer', args: { lid: 'bread', item: 'bread', quantity: 4, op: 'o' } }] })
  const s = await runBot(childEnv(envs.smeo), { age: 20, calls: [{ verb: 'hold', args: { target: 'ozo/bread', lid: 'h', units: 4, op: 'h' } }, { verb: 'permission' }] })
  assert.ok(o.results[0].ok); assert.strictEqual(s.results[0].permission, false); assert.strictEqual(s.results[1].granted, false)
  const o2 = await runBot(childEnv(envs.ozo), { age: 30, calls: [{ verb: 'fulfil', args: { hold: 'smeo/h', op: 'f' } }, { verb: 'permission' }] })
  assert.ok(o2.results[0].ok); assert.strictEqual(o2.results[1].granted, false)
  const s2 = await runBot(childEnv(envs.smeo), { age: 40, calls: [{ verb: 'permission' }, { verb: 'holds', args: { includeDead: true } }] })
  assert.strictEqual(s2.results[0].granted, false); assert.ok(s2.results[1].holds.every(h => h.permission === false))
})
