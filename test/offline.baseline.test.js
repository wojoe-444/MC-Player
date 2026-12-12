// tools/offline, issue #440: reproducible baselines. Seeded fixtures, run manifests and cache keys, the frozen acceptance worlds, pairing, stage timings and the baseline
// report. Nothing here starts a server or a bot.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto')
const { spawnSync } = require('child_process')
const SN = require('../tools/offline/scenarios')
const Fx = require('../tools/offline/lib/fixture')
const M = require('../tools/offline/lib/manifest')
const Wd = require('../tools/offline/worlds')
const St = require('../tools/offline/lib/store')
const Pr = require('../tools/offline/lib/pairing')
const Stg = require('../tools/offline/lib/stages')
const Bl = require('../tools/offline/lib/baseline')

const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex')
const scen = (n) => SN.scenarios.find(s => s.name === n)
const IRON = scen('iron-shaft-round-trip')
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bed440-'))

test('the legacy world is byte for byte the world the bed always built (cached verdicts and the fixer keep their meaning)', () => {
  // sha1 of the stage commands (ores, then the build) and of the probes, taken before the fixtures were made seedable
  const pinned = {
    'grove-fresh-start': ['af485a0ecfdeb53227d10070577b5fc460b821fd', '034ea1dad3ff28823ed1a2ff007f2992a4701cf5'],
    'iron-shaft-round-trip': ['7f204356f248b43597f28d0a5e122cb8ea4126bf', '97d170e1550eee4afc0af065b78cda302a97674c'],
    'pit-escape': ['a4aefa4388820d41d897bd83846fc6b1bca665fb', '97d170e1550eee4afc0af065b78cda302a97674c'],
    'night-zombies': ['be23c7810ee9ddd1ac5224f495fc41d30d226336', '615192a6c979a16be9c4defcdcf98819c3be468b'],
    'settled-base': ['df1cf576e00e0d9005dfab877390054893d7e3a6', '97d170e1550eee4afc0af065b78cda302a97674c']
  }
  for (const sc of SN.scenarios) {
    const p = Fx.plan(sc, Wd.LEGACY_WORLD)
    assert.strictEqual(sha1(p.cmds.join('\n')), pinned[sc.name][0], sc.name + ' commands')
    assert.strictEqual(sha1(JSON.stringify(p.probes)), pinned[sc.name][1], sc.name + ' probes')
  }
})

test('a fixture is a pure function of (scenario, world): identical on both sides, different for another seed or terrain', () => {
  const w = { id: 'x', seed: 4242, terrain: 'hills', ores: { iron: 150, ironY: [26, 52] } }
  const a = Fx.plan(IRON, w), b = Fx.plan(IRON, { ...w, id: 'renamed' })
  assert.deepStrictEqual(a.cmds, b.cmds); assert.strictEqual(a.fixtureHash, b.fixtureHash, 'the id is a label, not a condition')
  assert.notStrictEqual(Fx.plan(IRON, { ...w, seed: 4243 }).fixtureHash, a.fixtureHash)
  assert.notStrictEqual(Fx.plan(IRON, { ...w, terrain: 'meadow' }).fixtureHash, a.fixtureHash)
  assert.notStrictEqual(Fx.plan(IRON, { ...w, ores: { iron: 151, ironY: [26, 52] } }).fixtureHash, a.fixtureHash)
  assert.throws(() => Fx.plan(IRON, { ...w, terrain: 'moon' }), /unknown terrain/)
  assert.ok(a.terrainCmds.length > 0, 'hills build something'); assert.strictEqual(Fx.plan(IRON, { ...w, terrain: 'meadow' }).terrainCmds.length, 0)
  // world ores apply to a scenario that has ore settings of its own, and only to those
  assert.notStrictEqual(Fx.plan(IRON, w).oresCmds.join(), Fx.plan(IRON, { ...w, ores: undefined }).oresCmds.join())
  assert.deepStrictEqual(Fx.plan(scen('pit-escape'), w).oresCmds, SN.ores(4242, {}))
})

test('every seeded terrain seats eight trees clear of the spawn, the home and the boulder, for many seeds and every scenario', () => {
  for (let seed = 1; seed <= 60; seed++) for (const terrain of Object.keys(Fx.TERRAINS)) for (const sc of SN.scenarios) {
    const p = Fx.plan(sc, { id: 't', seed, terrain })
    assert.strictEqual(p.grove.length, 8, `${terrain}/${seed}`)
    const pre = Fx.preCheck(p); assert.ok(pre.ok, `${terrain}/${seed}/${sc.name}: ${pre.problems}`)
    if (terrain !== 'flat') for (const t of p.grove) for (const [kx, kz, kr] of Fx.KEEP_OUT) assert.ok(Math.hypot(t.x - kx, t.z - kz) >= kr + 2, `${terrain}/${seed}: a tree on the keep-out area`)
    for (const c of p.cmds) assert.match(c, /^(fill|setblock|summon) /)
  }
})

test('unreachable fixtures are told apart from bot failures: plan check, world check, outcome', () => {
  const sparse = Fx.plan(IRON, { id: 's', seed: 9, terrain: 'flat', ores: { iron: 5, ironY: [26, 52] } })
  const pre = Fx.preCheck(sparse)
  assert.strictEqual(pre.ok, false); assert.match(pre.problems[0], /iron out of reach/)
  assert.strictEqual(Fx.preCheck(Fx.plan(IRON, Wd.LEGACY_WORLD)).ok, true)
  // the world as saved: counts by block name, before the bot starts
  const p = Fx.plan(IRON, Wd.LEGACY_WORLD)
  const good = { 'minecraft:oak_log': 43, 'minecraft:red_bed': 2, 'minecraft:crafting_table': 1, 'minecraft:furnace': 1, 'minecraft:chest': 1, 'minecraft:iron_ore': p.ironCells }
  assert.strictEqual(Fx.verify(p, good).ok, true)
  assert.strictEqual(p.expect.blocks['minecraft:oak_log'], 43, '8 oaks: 5+6+5+6+5+5+6+5 logs')
  const noBed = Fx.verify(p, { ...good, 'minecraft:red_bed': 0 }); assert.strictEqual(noBed.ok, false); assert.match(noBed.problems[0], /red_bed/)
  const lessIron = Fx.verify(p, { ...good, 'minecraft:iron_ore': Math.floor(p.ironCells * 0.5) }); assert.strictEqual(lessIron.ok, false)
  assert.strictEqual(Fx.verify(p, { ...good, 'minecraft:iron_ore': Math.floor(p.ironCells * 0.97) }).ok, true, 'a 5% slack')
  const o = Fx.outcome
  assert.strictEqual(o({ pass: true }), 'pass'); assert.strictEqual(o({ pass: false, failed: ['raw iron'] }), 'bot-failure')
  assert.strictEqual(o({ pass: false, error: 'fixture-invalid: iron out of reach' }), 'fixture-invalid'); assert.strictEqual(o({ fixtureInvalid: true, error: 'x' }), 'fixture-invalid')
  assert.strictEqual(o({ pass: false, error: 'the bot never joined' }), 'infra-error'); assert.strictEqual(o({ aborted: 'game up' }), 'aborted')
  assert.deepStrictEqual(['pass', 'bot-failure', 'fixture-invalid', 'infra-error', 'aborted'].map(Fx.COUNTS), [true, true, false, false, false])
})

test('the frozen acceptance set: 20 worlds, pinned, disjoint from development, varied, valid, and not editable', () => {
  const acc = Wd.loadAcceptance()
  assert.strictEqual(acc.length, 20); assert.ok(acc.every(w => w.set === 'acceptance'))
  assert.strictEqual(new Set(acc.map(w => w.seed)).size, 20)
  const devSeeds = new Set([...Wd.DEV.map(w => w.seed), Wd.LEGACY_WORLD.seed]); assert.ok(acc.every(w => !devSeeds.has(w.seed)), 'no acceptance seed is a development seed')
  assert.deepStrictEqual([...new Set(acc.map(w => w.terrain))].sort(), ['flat', 'hills', 'meadow'])
  assert.ok(new Set(acc.map(w => w.ores.iron)).size >= 10 && new Set(acc.map(w => w.ores.ironY.join())).size >= 8, 'iron density and depth vary')
  assert.strictEqual(Wd.sha(acc), Wd.ACCEPTANCE_V1_SHA)
  // the worlds AND what the fixture code builds from them are frozen: changing a terrain generator changes the held-out set, and fails here
  const h = crypto.createHash('sha1'); for (const sc of SN.scenarios) for (const w of acc) h.update(Fx.plan(sc, w).fixtureHash)
  assert.strictEqual(h.digest('hex'), '5c486d89004f8d5e92f720cdf0610deb5fbd6d09', 'the held-out worlds build differently than when they were frozen: add acceptance-v2, do not change v1')
  for (const w of [...acc, ...Wd.DEV]) { const p = Fx.plan(IRON, w); assert.ok(Fx.preCheck(p).ok, w.id); assert.ok(p.ironReachable >= 40, w.id) }
  // an edited copy is refused
  const d = tmp(), f = path.join(d, 'a.json'), j = JSON.parse(fs.readFileSync(Wd.ACCEPTANCE_FILE, 'utf8')); j.worlds[3].seed += 1; fs.writeFileSync(f, JSON.stringify(j))
  assert.throws(() => Wd.loadAcceptance({ file: f }), /edited/)
  j.worlds.pop(); fs.writeFileSync(f, JSON.stringify(j)); assert.throws(() => Wd.loadAcceptance({ file: f }), /exactly 20/)
})

test('world sets: legacy by default, development free, acceptance only on request and logged', () => {
  assert.deepStrictEqual(Wd.select().map(w => w.id), ['legacy'])
  assert.strictEqual(Wd.select({ set: 'dev' }).length, 10); assert.deepStrictEqual(Wd.select({ set: 'dev', limit: 3 }).map(w => w.id), ['dev-01', 'dev-02', 'dev-03'])
  assert.deepStrictEqual(Wd.select({ set: 'dev', ids: ['dev-05'] }).map(w => w.id), ['dev-05'])
  assert.throws(() => Wd.select({ set: 'dev', ids: ['acc-01'] }), /no world acc-01/)
  assert.throws(() => Wd.select({ set: 'acceptance' }), /held out/)
  assert.strictEqual(Wd.select({ set: 'acceptance', allowAcceptance: true }).length, 20)
  assert.throws(() => Wd.select({ set: 'nope' }), /unknown world set/)
  const d = tmp(); St.noteAcceptanceUse(d, { cmd: 'baseline', args: '--set acceptance' })
  const u = St.readJsonl(path.join(d, 'acceptance-use.jsonl')); assert.strictEqual(u.length, 1); assert.strictEqual(u[0].cmd, 'baseline'); assert.ok(u[0].at)
})

const cond = (over = {}) => M.conditions({ sc: IRON, world: Wd.LEGACY_WORLD, plan: Fx.plan(IRON, Wd.LEGACY_WORLD), timeLimitSec: 900, ...over })
const base = { cond: cond(), code: { commit: 'a'.repeat(40), label: 'x' }, profile: { bot: 'ozo', profile: 'p1', seed: 's1' }, deps: { node: 'v22', java: 'j21', serverJarSha1: 'jar', resolved: { mineflayer: '4.39.0' } }, repeatIndex: 0, botRandom: null, bedVersion: 'v1', world: Wd.LEGACY_WORLD }
test('manifest: the conditions pair a baseline with a candidate; every other input moves the run key', () => {
  const m = M.runManifest(base)
  assert.strictEqual(m.world.id, 'legacy'); assert.strictEqual(m.timeLimitSec, 900); assert.strictEqual(m.repeatIndex, 0); assert.deepStrictEqual(m.dependencies, base.deps); assert.strictEqual(m.profile.bot, 'ozo')
  const other = M.runManifest({ ...base, code: { commit: 'b'.repeat(40), label: 'y' } })
  assert.strictEqual(other.conditionKey, m.conditionKey, 'another commit, the same initial conditions'); assert.notStrictEqual(other.runKey, m.runKey)
  const keyOf = (o) => M.runManifest({ ...base, ...o }).runKey
  for (const key of ['BOT_ROUTES', 'BOT_TRAVELNET', 'BRAIN_SKILLLEARN', 'AUTOPILOT_FORWARD', 'AUTOPILOT_WOOD_CHOICE', 'AUTOPILOT_PROPOSALS', 'AUTOPILOT_INTERESTS', 'AUTOPILOT_PROJECTS', 'AUTOPILOT_PROJECT_EXECUTE']) {
    const flags = M.experimentFlags({ [key]: '0' })
    assert.deepStrictEqual(flags, { [key]: '0' })
    assert.notStrictEqual(keyOf({ profile: { ...base.profile, flags } }), m.runKey)
  }
  const withMissions = M.experimentFlags({ AUTOPILOT_MISSIONS: '1', UNRELATED: 'ignored' })
  assert.deepStrictEqual(withMissions, { AUTOPILOT_MISSIONS: '1' })
  assert.notStrictEqual(keyOf({ profile: { ...base.profile, flags: withMissions } }), m.runKey)
  for (const [what, o] of Object.entries({ repeat: { repeatIndex: 1 }, profile: { profile: { ...base.profile, profile: 'p2' } }, deps: { deps: { ...base.deps, resolved: { mineflayer: '4.40.0' } } }, java: { deps: { ...base.deps, java: 'j17' } },
    random: { botRandom: 5 }, bed: { bedVersion: 'v2' }, dirty: { code: { ...base.code, dirty: true } } })) assert.notStrictEqual(keyOf(o), m.runKey, what + ' is part of the run key')
  assert.notStrictEqual(M.runManifest({ ...base, cond: cond({ timeLimitSec: 450 }) }).conditionKey, m.conditionKey, 'the time limit is an initial condition')
  assert.notStrictEqual(M.runManifest({ ...base, cond: cond({ plan: Fx.plan(IRON, { ...Wd.LEGACY_WORLD, seed: 8 }), world: { ...Wd.LEGACY_WORLD, seed: 8 } }) }).conditionKey, m.conditionKey, 'the seed is')
  assert.strictEqual(M.hash({ a: 1, b: [1, 2] }), M.hash({ b: [1, 2], a: 1 }), 'key order does not matter')
})

test('manifest.depsInfo and profileInfo read versions and file hashes from disk', () => {
  const d = tmp(), mods = path.join(d, 'nm'), code = path.join(d, 'code')
  fs.mkdirSync(path.join(mods, 'mineflayer'), { recursive: true }); fs.writeFileSync(path.join(mods, 'mineflayer', 'package.json'), '{"version":"4.39.1"}')
  fs.mkdirSync(path.join(code, 'bots', 'ozo', 'seed'), { recursive: true }); fs.writeFileSync(path.join(code, 'package.json'), '{"dependencies":{"mineflayer":"^4.39.0","ghost":"1"}}'); fs.writeFileSync(path.join(code, 'bots', 'ozo', 'profile.json'), '{"a":1}'); fs.writeFileSync(path.join(code, 'bots', 'ozo', 'seed', 'x.json'), '1'); fs.writeFileSync(path.join(code, 'bots', 'ozo', 'bot.local.env'), 'SECRET=1')
  const jar = path.join(d, 'server.jar'); fs.writeFileSync(jar, 'jar')
  const deps = M.depsInfo({ codeDir: code, modules: mods, jar, java: null })
  assert.strictEqual(deps.resolved.mineflayer, '4.39.1'); assert.strictEqual(deps.resolved.ghost, null); assert.strictEqual(deps.serverJarSha1, sha1('jar')); assert.strictEqual(deps.node, process.version); assert.strictEqual(deps.minecraft, '1.21.6')
  const p = M.profileInfo(code, 'ozo'); assert.strictEqual(p.bot, 'ozo'); assert.ok(p.profile); assert.strictEqual(p.seedFiles, 1)
  fs.writeFileSync(path.join(code, 'bots', 'ozo', 'profile.json'), '{"a":2}'); assert.notStrictEqual(M.profileInfo(code, 'ozo').profile, p.profile)
})

test('run cache: a finished run is reused by its run key, --fresh ignores it and replaces it, folders and failed runs are never cached', async () => {
  const d = tmp(), m = M.runManifest(base)
  let runs = 0
  const mk = (extra = {}) => async () => { runs++; return { scenario: 'iron-shaft-round-trip', pass: true, failed: [], checks: [], flags: { weight: 0 }, seconds: 900, manifest: m, n: runs, ...extra } }
  let g = await St.cachedOrRun(d, { manifest: m, run: mk() }); assert.strictEqual(g.cached, false); assert.strictEqual(runs, 1)
  g = await St.cachedOrRun(d, { manifest: m, run: mk() }); assert.strictEqual(g.cached, true); assert.strictEqual(runs, 1, 'the second ask is free'); assert.strictEqual(g.result.cached, true); assert.strictEqual(g.result.n, 1)
  g = await St.cachedOrRun(d, { manifest: m, fresh: true, run: mk() }); assert.strictEqual(g.cached, false); assert.strictEqual(runs, 2)
  g = await St.cachedOrRun(d, { manifest: m, run: mk() }); assert.strictEqual(g.result.n, 2, 'the fresh run replaced the entry'); assert.strictEqual(runs, 2)
  const other = M.runManifest({ ...base, repeatIndex: 1 }); g = await St.cachedOrRun(d, { manifest: other, run: mk({ manifest: other }) }); assert.strictEqual(g.cached, false, 'another repeat index is another run')
  // a working copy is not a commit
  const dirty = M.runManifest({ ...base, code: { ...base.code, dirty: true } }); await St.cachedOrRun(d, { manifest: dirty, dirty: true, run: mk({ manifest: dirty }) }); g = await St.cachedOrRun(d, { manifest: dirty, dirty: true, run: mk({ manifest: dirty }) }); assert.strictEqual(g.cached, false)
  // runs that say nothing about the bot are not kept
  const bad = M.runManifest({ ...base, repeatIndex: 7 })
  for (const extra of [{ error: 'boom' }, { aborted: 'game up' }, { fixtureInvalid: true, error: 'fixture-invalid: x' }]) { await St.cachedOrRun(d, { manifest: bad, run: mk({ manifest: bad, ...extra }) }); assert.strictEqual(St.cachedRun(d, bad.runKey), null, JSON.stringify(extra)) }
  assert.strictEqual(St.cachedRun(d, 'nope'), null)
})

test('pairing: runs of the same world and repeat pair up; every pair that cannot be made is listed with its reason', () => {
  const run = (world, rep, outcome, key = 'K-' + world, extra = {}) => ({ scenario: 'iron-shaft-round-trip', outcome, pass: outcome === 'pass', manifest: { conditionKey: key, runKey: 'r' + Math.random(), world: { id: world }, repeatIndex: rep, profile: { p: 1 }, dependencies: { resolved: { a: 1 } } }, ...extra })
  const baseline = [run('w1', 0, 'pass'), run('w2', 0, 'bot-failure'), run('w3', 0, 'fixture-invalid'), run('w4', 0, 'pass'), run('w5', 0, 'pass'), run('w6', 0, 'infra-error'), run('w1', 1, 'pass')]
  const candidate = [run('w1', 0, 'pass'), run('w2', 0, 'pass'), run('w3', 0, 'pass'), run('w5', 0, 'bot-failure', 'DIFFERENT'), run('w6', 0, 'aborted'), run('w7', 0, 'pass'), run('w1', 1, 'bot-failure', undefined, { manifest: { conditionKey: 'K-w1', runKey: 'x', world: { id: 'w1' }, repeatIndex: 1, profile: { p: 2 }, dependencies: { resolved: { a: 1 } } } })]
  const p = Pr.pair(baseline, candidate)
  assert.strictEqual(p.planned, 8); assert.strictEqual(p.complete, 3)
  assert.deepStrictEqual(p.pairs.map(x => `${x.world}#${x.repeatIndex}:${x.baseline}>${x.candidate}`), ['w1#0:pass>pass', 'w1#1:pass>bot-failure', 'w2#0:bot-failure>pass'])
  assert.strictEqual(p.pairs[1].profileDiffers, true); assert.strictEqual(p.pairs[0].profileDiffers, false)
  const why = Object.fromEntries(p.incomplete.map(i => [i.world, i.reason]))
  assert.deepStrictEqual(why, { w3: 'baseline-fixture-invalid', w4: 'missing-candidate', w5: 'conditions-differ', w6: 'baseline-infra-error+candidate-aborted', w7: 'missing-baseline' })
  assert.deepStrictEqual(p.cells, { passPass: 1, passFail: 1, failPass: 1, failFail: 0 })
  assert.match(Pr.summary(p), /3\/8 pairs complete; 5 incomplete/)
})

test('stage timings: the iron round trip reads off the samples; the furthest stage and the stall point name where a failed run stopped', () => {
  const at = (t, y, x = 0, inv = {}) => ({ t, pos: [x, y, 3], inv })
  const ok = { samples: [at(0, 64, 5), at(30, 64, 30), at(60, 58, 30), at(90, 48, 30), at(120, 38, 30), at(150, 30, 30, { raw_iron: 1 }), at(200, 50, 30, { raw_iron: 3 }), at(260, 64, 30, { raw_iron: 3 }), at(300, 64, 5, { raw_iron: 3 })] }
  const r = Stg.stageTimes(IRON, ok)
  assert.deepStrictEqual(r.stages, { 'left home area': 30, 'into the ground (y<=60)': 60, 'below y50': 90, 'below y40': 120, 'first raw iron': 150, 'back on the surface after iron': 260, 'back at home after iron': 300 })
  assert.strictEqual(r.furthest, 'back at home after iron'); assert.strictEqual(r.stalledBefore, null)
  const stuck = Stg.stageTimes(IRON, { samples: [at(0, 64, 5), at(30, 64, 30), at(60, 58, 30), at(90, 48, 30), at(300, 47, 30)] })
  assert.strictEqual(stuck.furthest, 'below y50'); assert.strictEqual(stuck.stalledBefore, 'below y40'); assert.strictEqual(stuck.stages['first raw iron'], null)
  assert.deepStrictEqual(Stg.stageTimes(scen('pit-escape'), { samples: [] }), { stages: {}, furthest: null, stalledBefore: null })
  const t0 = 1000000
  assert.deepStrictEqual(Stg.stepSeconds([{ t: t0, step: 'a' }, { t: t0 + 10000, step: 'b' }, { t: t0 + 40000, step: 'a' }], t0, t0 + 100000), { a: 70, b: 30 })
  const s = Stg.summarize([{ stages: { x: 10, y: null } }, { stages: { x: 30, y: 5 } }, { stages: { x: 20, y: null } }])
  assert.deepStrictEqual(s[0], { stage: 'x', reached: 3, of: 3, min: 10, median: 20, max: 30 }); assert.deepStrictEqual(s[1], { stage: 'y', reached: 1, of: 3, min: 5, median: 5, max: 5 })
})

test('baseline report: counts every outcome, keeps non-bot runs apart, gives the rate with its interval', () => {
  const row = (world, outcome, extra = {}) => ({ scenario: 'iron-shaft-round-trip', world: { id: world }, outcome, pass: outcome === 'pass', failed: outcome === 'bot-failure' ? ['raw iron'] : [], seconds: 900, manifest: { conditionKey: 'c', runKey: 'r', repeatIndex: 0 }, stages: { 'below y50': 100 }, stepSeconds: { shaft: 400 }, ...extra })
  const runs = [row('a', 'pass'), row('b', 'pass', { stages: { 'below y50': 140 } }), row('c', 'bot-failure', { stalledBefore: 'first raw iron', stages: { 'below y50': 120 } }), row('d', 'fixture-invalid', { error: 'fixture-invalid: iron out of reach' }), row('e', 'infra-error', { error: 'the bot never joined' })]
  const rep = Bl.report({ sha: 'f'.repeat(40), ref: 'main', scenarios: [IRON], worlds: ['a', 'b', 'c', 'd', 'e'].map(id => ({ id, set: 'dev', seed: 1, terrain: 'flat' })), repeat: 1, fresh: true, runs, startedAt: 's', finishedAt: 'e', bedVersion: 'v', guard: {} })
  assert.deepStrictEqual([rep.counts.pass, rep.counts['bot-failure'], rep.counts['fixture-invalid'], rep.counts['infra-error'], rep.counts.planned], [2, 1, 1, 1, 5])
  const p = rep.perScenario[0]; assert.strictEqual(p.counted, 3); assert.strictEqual(p.successRate, 0.667); assert.deepStrictEqual(p.wilson95, [0.208, 0.939]); assert.deepStrictEqual(p.stalledBeforeStage, { 'first raw iron': 1 })
  assert.deepStrictEqual(p.stageTimings[0], { stage: 'below y50', reached: 3, of: 3, min: 100, median: 120, max: 140 }); assert.strictEqual(p.brainStepSeconds.shaft, 1200)
  assert.deepStrictEqual(rep.notBotRuns.map(r => r.outcome), ['fixture-invalid', 'infra-error'])
  const md = Bl.markdown(rep); assert.match(md, /pass 2, bot-failure 1/); assert.match(md, /fixture-invalid 1, infra-error 1/); assert.match(md, /Runs that say nothing about the bot/); assert.match(md, /fresh/)
  assert.strictEqual(Bl.wilson(0, 0), null)
})

test('the bot random seed preload makes Math.random repeatable, and is inert without the env var', () => {
  const pre = path.join(__dirname, '..', 'tools', 'offline', 'lib', 'seed-random.js'), run = (env) => spawnSync(process.execPath, ['-r', pre, '-e', 'console.log(Math.random(), Math.random())'], { encoding: 'utf8', env: { ...process.env, ...env } }).stdout
  assert.strictEqual(run({ OFFLINE_BOT_RANDOM_SEED: '12' }), run({ OFFLINE_BOT_RANDOM_SEED: '12' })); assert.notStrictEqual(run({ OFFLINE_BOT_RANDOM_SEED: '12' }), run({ OFFLINE_BOT_RANDOM_SEED: '13' }))
  assert.notStrictEqual(run({ OFFLINE_BOT_RANDOM_SEED: '' }), run({ OFFLINE_BOT_RANDOM_SEED: '' }))
  const R = require('../tools/offline/lib/runner'), env = R.botEnv(tmp(), 25630, { botRandom: 5 })
  assert.match(env.NODE_OPTIONS, /seed-random\.js/); assert.strictEqual(env.OFFLINE_BOT_RANDOM_SEED, '5'); assert.doesNotMatch(R.botEnv(tmp(), 25630).NODE_OPTIONS, /seed-random/)
})

test('bed.js baseline refuses a folder, a moving game guard and a missing commit before it touches anything', () => {
  const bed = path.join(__dirname, '..', 'tools', 'offline', 'bed.js'), d = tmp()
  const run = (...a) => spawnSync(process.execPath, [bed, 'baseline', '--dir-bed', d, ...a], { encoding: 'utf8', timeout: 60000 })
  let r = run('--dir', '.'); assert.strictEqual(r.status, 2); assert.match(r.stderr, /immutable commit/)
  r = run('--commit', 'HEAD', '--ignore-world'); assert.strictEqual(r.status, 2); assert.match(r.stderr, /game closed/)
  r = run(); assert.match(r.stderr, /needs --commit/)
  r = run('--commit', 'HEAD', '--set', 'acceptance'); assert.match(r.stderr, /held out/)
  assert.deepStrictEqual(fs.readdirSync(d).filter(f => !/^acceptance/.test(f)), [], 'nothing written to the bed folder')
})

test('manual run respects the scheduled bed lock before loading a server', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bed-manual-'))
  const release = St.lock(dir)
  try {
    const r = spawnSync(process.execPath, [path.resolve(__dirname, '../tools/offline/bed.js'), 'run', '--dir-bed', dir], { encoding: 'utf8' })
    assert.strictEqual(r.status, 2, r.stderr)
    assert.match(r.stdout, /another offline bed run holds the lock/)
    assert.strictEqual(St.lock(dir), null)
  } finally { release(); fs.rmdirSync(dir) }
})
