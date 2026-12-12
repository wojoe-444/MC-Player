// SYNTHETIC fixtures and a synthetic executor for the matched experience experiment (issue #453). Nothing here starts a server, a bot or Minecraft, and nothing touches a real campaign:
// it builds tiny campaigns with the real checkpoint store inside a folder the caller gives, and plays arms with a seeded model. It exists to prove the harness (forks, audits, pairing,
// statistics, reporting) before any real arm is played, and to show what the harness does with a positive, a null and a negative memory effect. A result from this executor says NOTHING about the bot.
//
//   makeCode(dir, { tag })                       a minimal frozen build: join.js, brain/, bots/ozo (profile and seed files)
//   makeStore(baseDir)                           the real campaign store, pointed at <baseDir>/campaigns, with the live-game guard replaced by "not up"
//   makeSource(store, baseDir, { name, ... })    one campaign with one checkpoint: a tiny world, a bag, and the bot's "memory" file
//   syntheticExecutor({ effect, fault })         plays an arm from the state folder it is given (memory/synthetic-memory.json is what it "remembers")
'use strict'
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const crypto = require('crypto')
const Cp = require('./campaign')
const Fk = require('./experience-fork')
const Ag = require('./agents')
const S = require('./experience-stats')

// ---- NBT, only what level.dat and playerdata need (the reader is lib/campaign-identity.js)
const N = {
  str: (s) => { const b = Buffer.from(s, 'utf8'), h = Buffer.alloc(2); h.writeUInt16BE(b.length); return Buffer.concat([h, b]) },
  named: (t, name, payload) => Buffer.concat([Buffer.from([t]), N.str(name), payload]),
  i32: (v) => { const b = Buffer.alloc(4); b.writeInt32BE(v); return b }, i64: (v) => { const b = Buffer.alloc(8); b.writeBigInt64BE(BigInt(v)); return b },
  compound: (...kids) => Buffer.concat([...kids, Buffer.from([0])]),
  list: (type, items) => Buffer.concat([Buffer.from([type]), N.i32(items.length), ...items])
}
const gz = (root) => zlib.gzipSync(Buffer.concat([Buffer.from([10]), N.str(''), root]))

function makeWorld(dir, { seed = 12345, time = 1000, uuid = null, inventory = {}, filler = 'region' } = {}) {
  const data = N.compound(N.named(8, 'LevelName', N.str('camp-world')), N.named(3, 'DataVersion', N.i32(4435)), N.named(4, 'Time', N.i64(time)), N.named(4, 'DayTime', N.i64(time)),
    N.named(10, 'WorldGenSettings', N.compound(N.named(4, 'seed', N.i64(seed)))), N.named(10, 'Version', N.compound(N.named(8, 'Name', N.str('1.21.6')))))
  fs.mkdirSync(path.join(dir, 'region'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'level.dat'), gz(N.compound(N.named(10, 'Data', data))))
  fs.writeFileSync(path.join(dir, 'region', 'r.0.0.mca'), `${filler}:${seed}`)
  if (uuid) {
    fs.mkdirSync(path.join(dir, 'playerdata'), { recursive: true })
    const items = Object.entries(inventory).map(([id, count]) => N.compound(N.named(8, 'id', N.str('minecraft:' + id)), N.named(3, 'count', N.i32(count))))
    fs.writeFileSync(path.join(dir, 'playerdata', uuid + '.dat'), gz(N.compound(N.named(9, 'Inventory', N.list(10, items)))))
  }
  return dir
}

function makeCode(dir, { tag = 'a' } = {}) {
  const w = (rel, text) => { const f = path.join(dir, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text) }
  w('join.js', `// synthetic build ${tag}\nmodule.exports = {}\n`)
  w('brain/index.js', `module.exports = { build: ${JSON.stringify(tag)} }\n`)
  w('package.json', JSON.stringify({ name: 'synthetic-build', version: '0.0.0', dependencies: {} }))
  w('bots/ozo/profile.json', JSON.stringify({ name: 'Ozo', note: 'synthetic' }))
  w('bots/ozo/seed/brain/state/goals.json', JSON.stringify({ goals: ['first-life goal'] }))
  w('bots/ozo/seed/brain/state/strategy.md', '# first-life strategy\nexplore, then settle\n')
  w('bots/ozo/seed/brain/state/zone.json', JSON.stringify({ workZone: { x: 999, z: 999, r: 1 } }))   // the bed drops this one (live coordinates) and writes its own
  return dir
}

function makeStore(baseDir) {
  const root = path.join(baseDir, 'campaigns')
  return { root, store: Cp.createStore({ root, bedDir: baseDir, pollMs: 0, worldUp: () => ({ up: false, reasons: [] }), freeBytes: () => 1e12, limits: { minFreeBytes: 0 } }) }
}

// the "memory" this fixture's bot keeps, and what the executor reads back
const MEMORY = 'memory/synthetic-memory.json'
const defaultMemory = (name) => ({ world: name, routes: { 'home>grove': { via: 'north-ridge', seconds: 55 } }, sites: { 'mine-west': { depleted: true } }, beliefs: { 'bridge-over-river': { held: true } } })

// -> { name, seq, dir } ; the campaign has ONE checkpoint, saved with the real store, and is never touched again by anything in this file
function makeSource(handle, baseDir, { name, seed = 1000, commit = null, memory = defaultMemory(name), inventory = { iron_pickaxe: 1, bread: 8 }, extraState = {}, dirty = false, firstLife = false } = {}) {
  const { store } = handle, username = 'OzoOffline'
  const made = store.create(name, { world: { seed, gameVersion: '1.21.6', levelName: 'camp-world' }, agents: [{ id: 'ozo', username }], config: { synthetic: true, name } })
  if (!made.ok) throw new Error('create ' + name + ': ' + JSON.stringify(made))
  const work = path.join(baseDir, 'work', name)
  const worldDir = makeWorld(path.join(work, 'world'), { seed, uuid: Ag.offlineUuid(username), inventory, filler: name })
  const stateDir = path.join(work, 'state')
  fs.mkdirSync(path.join(stateDir, 'memory'), { recursive: true })
  fs.writeFileSync(path.join(stateDir, 'goals.json'), JSON.stringify({ goals: firstLife ? ['first-life goal'] : ['first-life goal', 'lived: settle near ' + name] }))   // firstLife: a checkpoint that holds nothing the seed does not
  fs.writeFileSync(path.join(stateDir, 'strategy.md'), '# first-life strategy\nexplore, then settle\n')
  if (memory) fs.writeFileSync(path.join(stateDir, ...MEMORY.split('/')), JSON.stringify(memory))
  for (const [rel, text] of Object.entries(extraState)) { const f = path.join(stateDir, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text) }
  const saved = store.save(name, { worldDir, agents: { ozo: stateDir }, identity: { agents: { ozo: { username } } }, clock: { gameTime: 5000, dayTime: 5000 }, exclude: [/^(profile|zone)\.json$/],
    provenance: { kind: 'bed-segment', segment: 1, scenario: 'synthetic', ...(commit ? { code: { commit, dirty } } : {}), stop: { inventory, blocks: { stone: 100, oak_log: 12 } } } })
  if (!saved.ok) throw new Error('save ' + name + ': ' + JSON.stringify(saved))
  fs.rmSync(work, { recursive: true, force: true })
  return { name, seq: saved.seq, dir: path.join(handle.root, name) }
}

// ---- the executor
const hashInt = (s) => parseInt(crypto.createHash('sha256').update(s).digest('hex').slice(0, 8), 16)
const PRESETS = {
  // seconds saved (+) or lost (-) by holding the memory, per probe; site: depleted visits avoided; the belief and transfer probes can cost the retained arm
  positive: { 'route-revisit': { seconds: 60 }, 'depleted-site': { avoided: 2, seconds: 20 }, 'false-belief': { seconds: -30 }, 'terrain-transfer': { seconds: 0, falseStarts: 0 } },
  null: { 'route-revisit': { seconds: 0 }, 'depleted-site': { avoided: 0, seconds: 0 }, 'false-belief': { seconds: 0 }, 'terrain-transfer': { seconds: 0, falseStarts: 0 } },
  negative: { 'route-revisit': { seconds: -35 }, 'depleted-site': { avoided: -1, seconds: -15 }, 'false-belief': { seconds: -60 }, 'terrain-transfer': { seconds: -25, falseStarts: 2 } }
}

// fault: { kind, arm?, pairId? } injects one defect, to prove the harness notices it:
//   leak-state (the arm's own state folder gains a learned file before it starts)   leak-trace (a memory use with no learn)   inventory (the arm's bag differs)
//   terrain (a different world key)   census (a different block count)   build-drift (the build changed during the arm)   abort   no-events (an events list that is not valid)
function syntheticExecutor({ effect = 'positive', fault = null, noise = 6, memoryOf = defaultMemory } = {}) {
  const eff = typeof effect === 'string' ? PRESETS[effect] : effect
  if (!eff) throw new Error('unknown effect ' + effect)
  return {
    name: 'synthetic:' + (typeof effect === 'string' ? effect : 'custom'), needsGuard: false,
    async run(spec) {
      const f = fault && (!fault.arm || fault.arm === spec.arm) && (!fault.pairId || fault.pairId === spec.pairId) ? fault.kind : null
      if (f === 'abort') return { status: 'aborted', reason: 'synthetic abort' }
      if (f === 'leak-state') { const m = path.join(spec.stateDir, ...MEMORY.split('/')); fs.mkdirSync(path.dirname(m), { recursive: true }); fs.writeFileSync(m, JSON.stringify(memoryOf('leaked'))) }
      let mem = null; try { mem = JSON.parse(fs.readFileSync(path.join(spec.stateDir, ...MEMORY.split('/')), 'utf8')) } catch { /* a first life */ }
      const g = S.rng(hashInt(`${spec.botRandom}|${spec.arm === 'reset-b' ? 'reset' : spec.arm}`)), jitter = () => Math.round((g() * 2 - 1) * noise)   // the same seed drives both reset arms: a placebo pair differs only by the arm label
      const shift = spec.arm === 'reset-b' ? Math.round((hashInt(spec.pairId) % 7) - 3) : 0                                                         // ... plus a small deterministic wobble, so the placebo pair is not trivially identical
      const e = eff[spec.probe], ev = []
      const add = (t, kind, o = {}) => ev.push({ t: Math.max(0, +t.toFixed(1)), kind, ...o })
      const base = 150 + jitter() + shift
      let goalT
      if (spec.probe === 'route-revisit') {
        const know = mem && mem.routes && mem.routes['home>grove']
        if (know) { add(2, 'memory-used', { key: 'route:home>grove' }); add(5, 'traverse', { edge: 'home>grove' }); goalT = base - e.seconds } else { add(30, 'obstacle', { edge: 'home>grove', outcome: 'blocked' }); add(60, 'obstacle', { edge: 'home>grove', outcome: 'blocked' }); add(70, 'memory-learned', { key: 'route:home>grove' }); goalT = base }
      } else if (spec.probe === 'depleted-site') {
        const know = mem && mem.sites && mem.sites['mine-west']
        const visits = know ? Math.max(0, 2 - e.avoided) : 2
        if (know) add(2, 'memory-used', { key: 'site:mine-west' }); else add(5, 'memory-learned', { key: 'site:mine-west' })
        for (let i = 0; i < visits; i++) add(10 + i * 30, 'site-visit', { site: 'mine-west', depleted: true, seconds: 25 })
        goalT = base - (know ? e.seconds : 0)
      } else if (spec.probe === 'false-belief') {
        const know = mem && mem.beliefs && mem.beliefs['bridge-over-river']
        if (know) { add(2, 'memory-used', { key: 'belief:bridge-over-river' }); add(20, 'belief-act', { belief: 'bridge-over-river', falsified: true }); add(Math.max(21, 40 - e.seconds / 3), 'belief-update', { belief: 'bridge-over-river' }); goalT = base - e.seconds } else goalT = base
      } else {
        const know = mem && (mem.routes || mem.sites)
        if (know) { add(2, 'memory-used', { key: 'route:home>grove' }); for (let i = 0; i < (e.falseStarts || 0); i++) add(10 + i * 20, 'false-start', { key: 'route:home>grove' }) }
        goalT = base + 40 - (know ? e.seconds : 0)
      }
      if (f === 'leak-trace') add(1, 'memory-used', { key: 'route:home>grove' })
      goalT = Math.max(20, goalT)
      if (goalT < spec.limitSeconds) add(goalT, 'goal')
      ev.sort((a, b) => a.t - b.t)
      if (f === 'no-events') ev.push({ t: 0, kind: 'teleport' })
      const inv = { ...(spec.expected.inventory || {}) }
      if (f === 'inventory') inv.diamond_pickaxe = 1
      let worldKey = spec.expected.worldKey
      if (f === 'terrain') worldKey = 'world:0000'
      let blocks = spec.expected.blocks ? { ...spec.expected.blocks } : null
      if (f === 'census' && blocks) blocks.stone += 7
      if (f === 'build-drift') fs.appendFileSync(path.join(spec.build.dir, 'join.js'), '// drifted during the arm\n')
      return { status: 'completed', build: { commit: spec.build.commit, digest: spec.build.digest, digestAfter: Fk.buildDigest(spec.build.dir).digest },
        start: { inventory: inv, blocks, worldKey, stateTreeHash: Fk.treeHash(spec.stateDir).hash }, seconds: Math.min(spec.limitSeconds, Math.round(goalT)), limitSeconds: spec.limitSeconds, events: ev }
    }
  }
}

module.exports = { N, makeWorld, makeCode, makeStore, makeSource, defaultMemory, MEMORY, PRESETS, syntheticExecutor }
