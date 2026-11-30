// tools/offline: the offline test bed's pure parts. Nothing here starts a server or a bot.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), os = require('os'), path = require('path')
const G = require('../tools/offline/lib/guard')
const Sc = require('../tools/offline/lib/score')
const St = require('../tools/offline/lib/store')
const W = require('../tools/offline/lib/world')
const C = require('../tools/offline/lib/code')
const SN = require('../tools/offline/scenarios')

const BED = 'C:\\Users\\x\\.mc-player-offline'
test('guard.classify: Walter\'s game and the live bots are "up"; the bed\'s own server and bots, the bench, the reviewer and the test runner are not', () => {
  const ps = (name, cmd) => ({ pid: 1, name, cmd })
  assert.strictEqual(G.classify([ps('javaw.exe', 'C:\\runtime\\javaw.exe -XX:HeapDumpPath=MojangTricksIntelDriversForPerformance_javaw.exe_minecraft.exe.heapdump -cp ... net.fabricmc.loader.impl.launch.knot.KnotClient')]).up, true)
  assert.strictEqual(G.classify([ps('java.exe', 'java -cp x net.minecraft.client.main.Main --gameDir C:\\Users\\x\\AppData\\Roaming\\.minecraft')]).up, true)
  assert.strictEqual(G.classify([ps('node.exe', '"C:\\Program Files\\nodejs\\node.exe" C:\\Users\\x\\Downloads\\MC-Player-live\\join.js')]).up, true)
  assert.strictEqual(G.classify([{ ...ps('node.exe', 'node C:\\live\\join.js'), ageSec: 3600 }]).up, true, 'a join.js connected for an hour is playing')
  // the world closed: the supervisors stay up and retry join.js every 60 s; neither an idle supervisor nor a seconds-old retry is "up"
  const closed = [ps('node.exe', 'node C:\\x\\scripts\\start-bot.js ozo'), ps('node.exe', 'node C:\\Users\\x\\Downloads\\Minecraft-Survival\\run.js'), { ...ps('node.exe', 'node C:\\live\\join.js'), ageSec: 5 }]
  assert.deepStrictEqual(G.classify(closed), { up: false, reasons: [] })
  assert.strictEqual(G.classify([{ ...ps('node.exe', 'node C:\\live\\join.js'), ageSec: 900, conn: 0 }]).up, false, 'alive for 15 minutes with no connection: stuck, not playing')
  assert.strictEqual(G.classify([{ ...ps('node.exe', 'node C:\\live\\join.js'), ageSec: 30, conn: 1 }]).up, true, 'connected: playing, however young')
  const quiet = [
    ps('javaw.exe', `javaw -Xmx1G -DbundlerRepoDir=${BED}\\bundler -jar ${BED}\\server.jar nogui`),
    ps('node.exe', `node ${BED}\\runs\\grove-1\\bot\\run.js`),
    ps('node.exe', 'node C:\\x\\MC-Player\\.bench\\runs\\a\\bot\\run.js'),
    ps('node.exe', 'node C:\\x\\reviewer\\run.js --deploy'),
    ps('node.exe', 'node scripts/run-tests.js'),
    ps('node.exe', 'node server.js'),
    ps('java.exe', 'java -jar some-other-tool.jar')
  ]
  assert.deepStrictEqual(G.classify(quiet, { bedDir: BED }), { up: false, reasons: [] })
})

test('guard.preflight: world up, low memory, low disk and a taken port each stop the bed, with the reason; an unreadable process list counts as up', async () => {
  const ok = { bedDir: BED, list: () => [], freemem: () => 8e9, disk: () => 50000, free: async () => true }
  assert.deepStrictEqual(await G.preflight(ok), { ok: true })
  assert.match((await G.preflight({ ...ok, list: () => [{ pid: 9, name: 'javaw.exe', cmd: 'KnotClient' }] })).reason, /world is up/)
  assert.match((await G.preflight({ ...ok, list: () => null })).reason, /process list/)
  assert.strictEqual((await G.preflight({ ...ok, list: () => [{ pid: 9, name: 'javaw.exe', cmd: 'KnotClient' }], ignoreWorld: true })).ok, true)
  assert.match((await G.preflight({ ...ok, freemem: () => 1e9 })).reason, /memory/)
  assert.match((await G.preflight({ ...ok, disk: () => 361 })).reason, /disk/)
  assert.match((await G.preflight({ ...ok, free: async (p) => p !== 25631 })).reason, /port 25631/)
  assert.ok(G.PORTS.game !== 25599 && G.PORTS.game !== 25620 && G.PORTS.game !== 25612)
})

const res = (scenario, pass, weight, seconds = 600, extra = {}) => ({ scenario, pass, failed: pass ? [] : ['x'], flags: { weight, count: weight, byKind: {} }, seconds, ...extra })
test('score.suite and compare: the deployer\'s rule on weighted flags, two net regressions are worse, one flip alone is not, aborted runs make it incomplete', () => {
  const names = ['a', 'b', 'c', 'd']
  const mk = (passes, weights) => Sc.suite(names.map((n, i) => res(n, passes[i], weights[i])))
  const base = mk([true, true, true, false], [1, 1, 1, 1])
  assert.strictEqual(Sc.compare(mk([true, true, true, false], [1, 1, 1, 1]), base).verdict, 'ok')
  assert.strictEqual(Sc.compare(mk([true, true, false, false], [1, 1, 1, 1]), base).verdict, 'ok', 'one scenario flipping is a noisy sample')
  assert.strictEqual(Sc.compare(mk([true, false, false, false], [1, 1, 1, 1]), base).verdict, 'worse')
  assert.strictEqual(Sc.compare(mk([true, false, false, true], [1, 1, 1, 1]), base).verdict, 'ok', 'two down, one up: net one')
  assert.strictEqual(Sc.compare(mk([true, true, true, false], [3, 3, 2, 2]), base).verdict, 'worse', '4 -> 10 weighted flags is 2.5x and 6 more')
  assert.strictEqual(Sc.compare(mk([true, true, true, false], [2, 2, 2, 2]), base).verdict, 'ok', '4 -> 8 is only 4 more')
  assert.strictEqual(Sc.compare(mk([true, true, true, true], [1, 1, 1, 1]), base).verdict, 'better')
  const half = Sc.suite(names.map((n, i) => res(n, true, 1, 300)))           // same flags in half the time: per hour, twice as many
  assert.strictEqual(Sc.compare(half, Sc.suite(names.map(n => res(n, true, 1, 600)))).weight.candidate, 8)
  const ab = Sc.suite([res('a', true, 0), { ...res('b', false, 0), aborted: 'world up' }, res('c', true, 0), res('d', true, 0)])
  assert.strictEqual(ab.complete, false); assert.strictEqual(Sc.compare(ab, base).verdict, 'incomplete')
  const rep = Sc.suite([res('a', true, 0), res('a', false, 0), res('a', true, 0)]); assert.strictEqual(rep.scenarios[0].pass, true)
  const tie = Sc.suite([res('a', true, 0), res('a', false, 0)]); assert.strictEqual(tie.scenarios[0].pass, false)
})

test('score.stall: standing still counts, except while the step is the bot\'s free time', () => {
  const samples = []; for (let t = 0; t <= 120; t += 3) samples.push({ t, pos: [0, 64, 0], inv: { dirt: 1 } })
  const all = Sc.stall(samples, [], 0)
  assert.ok(all.stillSec >= 85 && all.pct > 70, JSON.stringify(all))
  const free = Sc.stall(samples, [{ t: 0, step: 'whimsy' }], 0)
  assert.strictEqual(free.stillSec, 0); assert.ok(free.freeStillSec >= 85)
  const moving = samples.map(s => ({ ...s, pos: [s.t, 64, 0] }))
  assert.strictEqual(Sc.stall(moving, [], 0).stillSec, 0)
  assert.deepStrictEqual(Sc.weighFlags([{ sev: 'high', kind: 'stuck' }, { sev: 'med', kind: 'idle' }, { sev: 'low', kind: 'x' }]), { weight: 4, count: 3, byKind: { stuck: 1, idle: 1, x: 1 } })
})

test('store: verdicts by commit prefix (the deployer keeps 9 characters), the deployer\'s request once, skip streaks, a dead lock is stale', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bed-'))
  const A = 'a'.repeat(40), B = 'b'.repeat(40), X = 'c'.repeat(40)
  St.saveVerdict(dir, { candidate: A, baseline: X, verdict: 'ok' }); St.saveVerdict(dir, { candidate: A, baseline: B, verdict: 'worse' }); St.saveVerdict(dir, { candidate: B, baseline: X, verdict: 'incomplete' })
  assert.strictEqual(St.verdictFor(dir, A.slice(0, 9), X.slice(0, 9)).verdict, 'ok')
  assert.strictEqual(St.verdictFor(dir, A.slice(0, 9)).verdict, 'worse', 'the latest when no baseline matches')
  assert.strictEqual(St.verdictFor(dir, B.slice(0, 9)), null, 'incomplete is no verdict')
  assert.strictEqual(St.verdictFor(dir, 'aaaa'), null, 'too short a prefix never matches')
  assert.strictEqual(St.request(dir, { to: A.slice(0, 9), from: B.slice(0, 9) }), true); assert.strictEqual(St.request(dir, { to: A, from: B }), false)
  St.noteSkip(dir, 'world up'); St.noteSkip(dir, 'world up'); const s = St.noteSkip(dir, 'world up'); assert.strictEqual(s.count, 3)
  assert.strictEqual(St.noteSkip(dir, 'low disk').count, 1)
  fs.writeFileSync(path.join(dir, 'bed.lock'), JSON.stringify({ pid: 2147483646, at: Date.now() }))
  const rel = St.lock(dir); assert.ok(rel, 'a lock of a dead process is stale'); assert.strictEqual(St.lock(dir), null, 'our own live lock holds'); rel(); assert.ok(St.lock(dir))
  St.saveSuite(dir, { commit: A, version: 'v1', complete: true, scenarios: [{ scenario: 'b' }, { scenario: 'a' }], at: 'x' })
  assert.ok(St.cachedSuite(dir, { commit: A.slice(0, 9), scenarios: ['a', 'b'], version: 'v1' }))
  assert.strictEqual(St.cachedSuite(dir, { commit: A, scenarios: ['a'], version: 'v1' }), null)
  assert.strictEqual(St.cachedSuite(dir, { commit: A, scenarios: ['a', 'b'], version: 'v2' }), null, 'a scenario change invalidates the cache')
})

test('world.pillars: a freestanding column of scaffold on the ground is a pillar; a wall, a single block and a tree are not', () => {
  const m = new Map(), put = (x, y, z, b) => m.set(`${x},${y},${z}`, 'minecraft:' + b)
  for (let y = 64; y <= 66; y++) put(0, y, 0, 'dirt')                     // pillar 3 high
  put(5, 64, 5, 'cobblestone')                                             // one block
  for (let y = 64; y <= 65; y++) { put(10, y, 0, 'cobblestone'); put(11, y, 0, 'cobblestone') }   // a wall: not open on all sides
  for (let y = 64; y <= 68; y++) put(-5, y, -5, 'oak_log')                 // a tree trunk is not scaffold
  const at = (x, y, z) => m.get(`${x},${y},${z}`) || 'minecraft:air'
  assert.deepStrictEqual(W.pillars(at, [-8, -8, 12, 8], { ground: 63 }), [{ x: 0, z: 0, h: 3 }])
})

test('scenarios: trees left whole, half felled or floating; work orders map to the scenarios that cover them; every scenario judges a quiet run without throwing', () => {
  const trees = [SN.oak(0, 0, 5), SN.oak(9, 0, 5), SN.oak(18, 0, 5)]
  const probes = {}
  trees[0].logs.forEach((_, j) => { probes[`tree0.${j}`] = 'Test passed' })                         // whole
  trees[1].logs.forEach((_, j) => { probes[`tree1.${j}`] = j >= 3 ? 'Test passed' : 'Test failed' }) // bottom cut, top floating
  const t = SN.treesLeft(trees, probes)
  assert.deepStrictEqual(t.map(x => [x.n, x.partial, x.floating]), [[5, false, false], [2, true, true], [0, false, false]])
  const names = (k) => SN.forOrder(k).map(s => s.name)
  assert.ok(names('finding-ozo-iron-goal-shaft-shuttle').includes('iron-shaft-round-trip'))
  assert.ok(names('fix-leftover-trees').includes('grove-fresh-start'))
  assert.ok(names('flag-stuck').includes('pit-escape'))
  assert.ok(names('flag-oscillating').includes('settled-base'))
  assert.ok(names('death-zombie').includes('night-zombies'))
  assert.deepStrictEqual(names('zzz-nothing-matches'), ['pit-escape', 'night-zombies'])
  const ctx = { samples: [{ t: 0, pos: [0.5, 64, 0.5], inv: {}, hp: 20 }], stats: {}, flags: [], steps: [], loops: {}, probes: {}, placed: {}, newPillars: [], deaths: 0, stallPct: 0 }
  for (const s of SN.scenarios) {
    const checks = s.judge(ctx)
    assert.ok(checks.length >= 2 && checks.every(c => typeof c.id === 'string' && typeof c.ok === 'boolean'), s.name)
    for (const c of s.build()) assert.match(c, /^(fill|setblock|summon) /, `${s.name}: the stage is built with plain world commands: ${c}`)
    assert.ok(s.minutes > 0 && s.minutes <= 15 && s.start.length === 4)
  }
  assert.strictEqual(SN.ores().length, 100); assert.deepStrictEqual(SN.ores(), SN.ores(), 'the same ores every run')
  assert.strictEqual(SN.LAYERS.reduce((a, [, h]) => a + h, 0) - 64 - 1, SN.SURF, 'the layers end with the grass at the surface height')
})

test('code: secrets and the live world\'s files never reach a run\'s bot folder', () => {
  for (const p of ['brain/router/openrouter.key', 'brain/fastlane/openrouter.key', 'bots/ozo/bot.local.env', 'auth-cache/x.json', 'brain/state/lessons.md', 'lan-port.txt', 'node_modules/a', 'vendor/node_modules/b', 'app/main.js', '.git/HEAD'])
    assert.strictEqual(C.skipRel(p), true, p)
  for (const p of ['join.js', 'brain/autopilot/plan.js', 'bots/ozo/profile.json', 'dashboard/worldcast.js', 'test/chat.phrases.js', 'xaero.js'])
    assert.strictEqual(C.skipRel(p), false, p)
})

test('code.removeTree takes a borrowed node_modules link off first and never empties the folder it points to', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bedlink-')), real = path.join(root, 'real'), bot = path.join(root, 'bot')
  fs.mkdirSync(path.join(real, 'pkg'), { recursive: true }); fs.writeFileSync(path.join(real, 'pkg', 'index.js'), '1')
  fs.mkdirSync(path.join(bot, 'vendor'), { recursive: true })
  fs.symlinkSync(real, path.join(bot, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
  fs.symlinkSync(real, path.join(bot, 'vendor', 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.strictEqual(C.removeTree(bot), true)
  assert.strictEqual(fs.existsSync(bot), false)
  assert.strictEqual(fs.readFileSync(path.join(real, 'pkg', 'index.js'), 'utf8'), '1')
})
