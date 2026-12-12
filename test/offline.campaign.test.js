// tools/offline campaigns (issue #452): checkpoint save/restore, isolation, retention, interrupted saves, identity and version checks, safe cleanup.
// Synthetic temp folders only: no Minecraft, no server, no network, nothing outside os.tmpdir().
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib')
const { spawnSync } = require('child_process')
const C = require('../tools/offline/lib/campaign')
const L = require('../tools/offline/lib/campaign-lock')
const F = require('../tools/offline/lib/campaign-fs')
const I = require('../tools/offline/lib/campaign-identity')

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'campaign-test-'))
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* os cleans it */ } })
let n = 0
const fresh = (label = 't') => { const d = path.join(TMP, `${label}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d }

// ---- a synthetic level.dat (gzipped NBT) and world/agent folders
const nbt = {
  str: (s) => { const b = Buffer.from(s, 'utf8'), h = Buffer.alloc(2); h.writeUInt16BE(b.length); return Buffer.concat([h, b]) },
  named: (t, name, payload) => Buffer.concat([Buffer.from([t]), nbt.str(name), payload]),
  i32: (v) => { const b = Buffer.alloc(4); b.writeInt32BE(v); return b }, i64: (v) => { const b = Buffer.alloc(8); b.writeBigInt64BE(BigInt(v)); return b },
  compound: (...kids) => Buffer.concat([...kids, Buffer.from([0])]),
}
function levelDat({ seed = 12345, version = '1.21.6', name = 'camp-world', time = 1000, day = 1000 } = {}) {
  const N = nbt
  const data = N.compound(N.named(8, 'LevelName', N.str(name)), N.named(3, 'DataVersion', N.i32(4435)), N.named(4, 'Time', N.i64(time)), N.named(4, 'DayTime', N.i64(day)),
    N.named(10, 'WorldGenSettings', N.compound(N.named(4, 'seed', N.i64(seed)))), N.named(10, 'Version', N.compound(N.named(8, 'Name', N.str(version)))))
  return zlib.gzipSync(Buffer.concat([Buffer.from([10]), N.str(''), N.compound(N.named(10, 'Data', data))]))
}
function makeWorld(dir, o = {}) {
  fs.mkdirSync(path.join(dir, 'region'), { recursive: true }); fs.mkdirSync(path.join(dir, 'data'), { recursive: true }); fs.mkdirSync(path.join(dir, 'playerdata'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'level.dat'), levelDat(o))
  fs.writeFileSync(path.join(dir, 'region', 'r.0.0.mca'), Buffer.from(o.fill || 'region-data-0'.repeat(50)))
  fs.writeFileSync(path.join(dir, 'region', 'r.0.1.mca'), Buffer.from('region-data-1'.repeat(30)))
  fs.writeFileSync(path.join(dir, 'session.lock'), 'held')
  return dir
}
function makeAgent(dir, tag = 'a') {
  fs.mkdirSync(path.join(dir, 'memory'), { recursive: true }); fs.writeFileSync(path.join(dir, 'memory', 'facts.json'), JSON.stringify({ tag })); fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify({ goal: tag }))
  return dir
}
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8')
const SPEC = { world: { seed: 12345, gameVersion: '1.21.6', levelName: 'camp-world' }, agents: [{ id: 'ozo', username: 'OzoOffline' }, { id: 'smeo', username: 'SmeoOffline' }], config: { flags: { a: 1 } } }
const IDN = { agents: { ozo: { username: 'OzoOffline' }, smeo: { username: 'SmeoOffline' } } }
const LIM = { minFreeBytes: 0 }

function setup(o = {}) {
  const base = fresh('store')
  const store = C.createStore({ root: path.join(base, 'campaigns'), bedDir: base, pollMs: 0, worldUp: () => ({ up: false, reasons: [] }), freeBytes: () => 1e12, limits: { ...LIM, ...(o.limits || {}) }, ...(o.store || {}) })
  const src = fresh('src'), world = makeWorld(path.join(src, 'world'), o.world), ozo = makeAgent(path.join(src, 'ozo'), 'ozo'), smeo = makeAgent(path.join(src, 'smeo'), 'smeo')
  if (o.create !== false) assert.ok(store.create('camp', { ...SPEC, ...(o.spec || {}) }).ok)
  let t = 1000
  const save = (extra = {}) => store.save('camp', { worldDir: world, agents: { ozo }, identity: IDN, clock: { gameTime: (t += 1000), dayTime: t % 24000 }, ...extra })
  return { base, store, src, world, ozo, smeo, save, out: () => fresh('out') }
}

// ======== identity reader
test('level.dat: seed, version, name and clock are read from the save itself', () => {
  const d = makeWorld(fresh('w'), { seed: -987654321, version: '1.21.6', name: 'My World', time: 5000, day: 6000 })
  const r = I.readLevelDat(d)
  assert.deepStrictEqual(r.identity, { levelName: 'My World', seed: '-987654321', gameVersion: '1.21.6', dataVersion: 4435 })
  assert.deepStrictEqual(r.clock, { gameTime: 5000, dayTime: 6000 })
  assert.strictEqual(I.readLevelDat(fresh('empty')).ok, false)
  fs.writeFileSync(path.join(d, 'level.dat'), 'not nbt'); assert.strictEqual(I.readLevelDat(d).ok, false)
})

// ======== creating campaigns, store roots
test('create: names, accounts and roots are validated; a live account or a live folder is refused', () => {
  const s = setup({ create: false })
  for (const bad of ['', 'Upper', '../x', 'a/b', 'con', 'x'.repeat(60)]) assert.strictEqual(s.store.create(bad, SPEC).code, 'invalid-name', bad)
  assert.strictEqual(s.store.create('c1', { ...SPEC, agents: [{ id: 'x', username: 'OzoGo444' }] }).code, 'live-account')
  assert.strictEqual(s.store.create('c1', { ...SPEC, agents: [{ id: 'x', username: 'sMeO444' }] }).code, 'live-account')
  assert.strictEqual(s.store.create('c1', { ...SPEC, agents: [{ id: 'x', username: 'ab' }] }).code, 'invalid')
  assert.strictEqual(s.store.create('c1', { ...SPEC, agents: [{ id: 'x', username: 'Same' }, { id: 'y', username: 'same' }] }).code, 'invalid')
  assert.strictEqual(s.store.create('c1', { ...SPEC, world: { seed: 1 } }).code, 'invalid')
  assert.ok(s.store.create('c1', SPEC).ok)
  assert.strictEqual(s.store.create('c1', SPEC).code, 'exists')
  assert.throws(() => C.createStore({ root: path.join(TMP, '.minecraft', 'saves', 'campaigns'), worldUp: () => ({ up: false }) }), /live game folder/)
  assert.throws(() => C.createStore({ root: 'C:\\Users\\x\\MC-Player-live\\campaigns' }), /live game folder/)
  // a folder somebody else filled is never adopted
  const foreign = fresh('foreign'); fs.writeFileSync(path.join(foreign, 'precious.txt'), 'x')
  const st = C.createStore({ root: foreign, bedDir: foreign, worldUp: () => ({ up: false }) })
  assert.strictEqual(st.create('c1', SPEC).code, 'unsafe-root'); assert.ok(fs.existsSync(path.join(foreign, 'precious.txt')))
  assert.strictEqual(C.campaignFromArgs(['run', '--campaign', 'long-1'], {}), 'long-1')
  assert.strictEqual(C.campaignFromArgs(['run'], {}), null, 'no flag: disposable as before')
  assert.strictEqual(C.campaignFromArgs([], { MC_OFFLINE_CAMPAIGN: 'from-env' }), 'from-env')
  assert.strictEqual(C.campaignFromArgs(['--campaign', '../evil'], {}), null)
})

// ======== save and restore
test('orderly shutdown: save then restore into empty folders gives back the same bytes, clock, config and provenance', () => {
  const s = setup()
  const r = s.save({ config: { flags: { a: 2 } }, provenance: { seed: 7, commit: 'abc' }, label: 'night 1', clock: { gameTime: 24000, dayTime: 100 } })
  assert.ok(r.ok, JSON.stringify(r)); assert.strictEqual(r.seq, 1)
  const w = path.join(s.out(), 'world'), a = path.join(s.out(), 'ozo')
  const q = s.store.restore('camp', { worldDir: w, agents: { ozo: a }, identity: IDN, config: { flags: { a: 2 } } })
  assert.ok(q.ok, JSON.stringify(q))
  assert.deepStrictEqual(q.clock, { gameTime: 24000, dayTime: 100, wallMs: null }); assert.deepStrictEqual(q.config, { flags: { a: 2 } }); assert.deepStrictEqual(q.provenance, { seed: 7, commit: 'abc' })
  assert.strictEqual(read(w, 'region', 'r.0.0.mca'), read(s.world, 'region', 'r.0.0.mca')); assert.ok(fs.existsSync(path.join(w, 'level.dat')))
  assert.ok(fs.existsSync(path.join(w, 'data')) && fs.existsSync(path.join(w, 'playerdata')), 'empty folders come back')
  assert.ok(!fs.existsSync(path.join(w, 'session.lock')), 'the running server\'s lock is never saved')
  assert.strictEqual(read(a, 'memory', 'facts.json'), read(s.ozo, 'memory', 'facts.json'))
  assert.deepStrictEqual(fs.readdirSync(path.dirname(w)).filter(x => x.includes('campaign-')), [], 'no stage or old folders left behind')
  assert.ok(F.readJson(path.join(w, C.TARGET_MARKER)).campaign)
  assert.strictEqual(s.store.verify('camp').ok, true)
})

test('restore overwrites only what it made itself: a re-saved restored world carries no marker, a stranger\'s folder is never touched', () => {
  const s = setup(), o = s.out()
  assert.ok(s.save().ok)
  const w = path.join(o, 'world')
  assert.ok(s.store.restore('camp', { worldDir: w, identity: IDN }).ok)
  fs.writeFileSync(path.join(w, 'region', 'r.0.0.mca'), 'played on')                    // the world moves on
  assert.ok(s.store.restore('camp', { worldDir: w, identity: IDN }).ok, 'our own earlier restore may be replaced')
  assert.notStrictEqual(read(w, 'region', 'r.0.0.mca'), 'played on')
  const stranger = fresh('stranger'); fs.writeFileSync(path.join(stranger, 'mine.txt'), 'keep me')
  const r = s.store.restore('camp', { worldDir: stranger, identity: IDN })
  assert.strictEqual(r.code, 'target-not-ours'); assert.strictEqual(read(stranger, 'mine.txt'), 'keep me')
  // saving a restored folder does not save the marker
  assert.ok(s.store.save('camp', { worldDir: w, identity: IDN, clock: { gameTime: 99999, dayTime: 1 } }).ok)
  const cp = s.store.info('camp').checkpoints[0].seq, man = F.readJson(path.join(s.store.root, 'camp', 'checkpoints', String(cp).padStart(6, '0'), 'manifest.json'))
  assert.ok(!Object.keys(man.files).some(k => k.includes('campaign-target')))
})

test('world and agent isolation: each agent gets only its own state, one campaign never restores into another\'s folders', () => {
  const s = setup()
  assert.ok(s.store.save('camp', { worldDir: s.world, agents: { ozo: s.ozo, smeo: s.smeo }, identity: IDN, clock: { gameTime: 5000, dayTime: 5000 } }).ok)
  const o = s.out(), a = path.join(o, 'ozo'), b = path.join(o, 'smeo')
  assert.ok(s.store.restore('camp', { agents: { ozo: a, smeo: b }, identity: IDN }).ok)
  assert.strictEqual(JSON.parse(read(a, 'memory', 'facts.json')).tag, 'ozo'); assert.strictEqual(JSON.parse(read(b, 'memory', 'facts.json')).tag, 'smeo')
  assert.ok(!fs.existsSync(path.join(a, 'smeo')))
  assert.strictEqual(s.store.restore('camp', { agents: { smeo: a }, identity: IDN }).code, 'target-not-ours', 'ozo\'s folder is not smeo\'s to overwrite')
  assert.strictEqual(s.store.restore('camp', { agents: { ghost: path.join(o, 'g') }, identity: IDN }).code, 'unknown-agent')
  assert.strictEqual(s.store.save('camp', { worldDir: s.world, agents: { ghost: s.ozo }, identity: IDN, clock: { gameTime: 6000, dayTime: 0 } }).code, 'unknown-agent')
  // a second campaign is a separate timeline: the first one's checkpoint does not belong to it
  const other = setup({ world: { seed: 999 }, spec: { world: { seed: 999, gameVersion: '1.21.6', levelName: 'camp-world' } } })
  assert.ok(other.save().ok)
  const dst = path.join(s.out(), 'w'); assert.ok(s.store.restore('camp', { worldDir: dst, identity: IDN }).ok)
  assert.strictEqual(other.store.restore('camp', { worldDir: dst, identity: IDN }).code, 'target-not-ours', 'another campaign\'s restore marker does not match')
})

test('identity: a world with another seed, version or name, and an agent saved as another account, are rejected', () => {
  const s = setup()
  const wrong = makeWorld(path.join(fresh('x'), 'w'), { seed: 54321 })
  assert.strictEqual(s.store.save('camp', { worldDir: wrong, identity: IDN, clock: { gameTime: 1, dayTime: 1 } }).code, 'world-identity')
  assert.strictEqual(s.store.save('camp', { worldDir: makeWorld(path.join(fresh('x'), 'w'), { version: '1.21.7' }), identity: IDN, clock: { gameTime: 1, dayTime: 1 } }).code, 'world-identity')
  assert.strictEqual(s.store.save('camp', { worldDir: makeWorld(path.join(fresh('x'), 'w'), { name: 'other' }), identity: IDN, clock: { gameTime: 1, dayTime: 1 } }).code, 'world-identity')
  assert.strictEqual(s.store.save('camp', { worldDir: s.world, agents: { ozo: s.ozo }, identity: { agents: { ozo: { username: 'SmeoOffline' } } }, clock: { gameTime: 1, dayTime: 1 } }).code, 'agent-identity')
  assert.strictEqual(s.store.save('camp', { worldDir: s.world, agents: { ozo: s.ozo }, clock: { gameTime: 1, dayTime: 1 } }).code, 'agent-identity', 'identity must be stated')
  const noLevel = fresh('nolevel'); fs.writeFileSync(path.join(noLevel, 'x'), '1')
  assert.strictEqual(s.store.save('camp', { worldDir: noLevel, identity: IDN, clock: { gameTime: 1, dayTime: 1 } }).code, 'identity-unreadable')
  // 'caller' mode trusts the caller's identity: allowed, but only when stated and recorded as such, and still needs a level.dat file to be a world
  const plain = fresh('plain'); fs.writeFileSync(path.join(plain, 'level.dat'), 'fake'); fs.writeFileSync(path.join(plain, 'r'), 'x')
  assert.strictEqual(s.store.save('camp', { worldDir: plain, identityCheck: 'caller', identity: IDN, clock: { gameTime: 1, dayTime: 1 } }).code, 'invalid')
  const ok = s.store.save('camp', { worldDir: plain, identityCheck: 'caller', identity: { ...IDN, world: SPEC.world }, clock: { gameTime: 1, dayTime: 1 } })
  assert.ok(ok.ok, JSON.stringify(ok))
  assert.strictEqual(F.readJson(path.join(s.store.root, 'camp', 'checkpoints', '000001', 'manifest.json')).world.trust, 'caller')
  // restoring as the wrong account
  const r = s.store.restore('camp', { agents: { ozo: path.join(s.out(), 'o') }, identity: { agents: { ozo: { username: 'Mallory' } } } })
  assert.ok(r.code === 'agent-missing' || r.code === 'agent-identity')
})

test('clock: it must be sane, and may not run backwards without saying so', () => {
  const s = setup()
  for (const bad of [{ gameTime: -1, dayTime: 0 }, { gameTime: NaN, dayTime: 0 }, { gameTime: 5, dayTime: -3 }, { gameTime: 'x', dayTime: 0 }]) assert.strictEqual(s.save({ clock: bad }).code, 'invalid-clock', JSON.stringify(bad))
  assert.ok(s.save({ clock: { gameTime: 50000, dayTime: 0 } }).ok)
  assert.strictEqual(s.save({ clock: { gameTime: 49999, dayTime: 0 } }).code, 'clock-regress')
  assert.ok(s.save({ clock: { gameTime: 49999, dayTime: 0 }, allowRewind: true }).ok)
  // with no clock given, the save's own level.dat clock is used
  const t = setup({ world: { time: 777, day: 888 } })
  assert.deepStrictEqual(t.store.save('camp', { worldDir: t.world, identity: IDN }).clock, { gameTime: 777, dayTime: 888, wallMs: null })
})

// ======== version and compatibility
test('compatibility: newer formats, other agent-state versions, other configs and pre-reset checkpoints are rejected', () => {
  const s = setup()
  assert.ok(s.save().ok)
  const cdir = path.join(s.store.root, 'camp'), mf = path.join(cdir, 'checkpoints', '000001', 'manifest.json'), cf = path.join(cdir, 'campaign.json')
  const dst = () => path.join(s.out(), 'w')
  // config
  assert.strictEqual(s.store.restore('camp', { worldDir: dst(), identity: IDN, config: { flags: { a: 99 } } }).code, 'config-changed')
  const ok = s.store.restore('camp', { worldDir: dst(), identity: IDN, config: { flags: { a: 99 } }, allowConfigChange: true }); assert.ok(ok.ok); assert.strictEqual(ok.configChanged, true)
  // a checkpoint from a newer format
  const orig = fs.readFileSync(mf, 'utf8'), m = JSON.parse(orig); m.schema = C.SCHEMA + 1; fs.writeFileSync(mf, JSON.stringify(m))
  assert.strictEqual(s.store.restore('camp', { worldDir: dst(), identity: IDN }).code, 'schema-newer'); fs.writeFileSync(mf, orig)
  // a campaign from a newer format cannot be written at all
  const corig = fs.readFileSync(cf, 'utf8'), c = JSON.parse(corig); c.schema = C.SCHEMA + 1; fs.writeFileSync(cf, JSON.stringify(c))
  assert.strictEqual(s.save().code, 'schema-newer'); assert.strictEqual(s.store.info('camp').code, 'schema-newer'); fs.writeFileSync(cf, corig)
  // the agent state format moved on
  const c2 = JSON.parse(corig); c2.agentStateVersion = 2; fs.writeFileSync(cf, JSON.stringify(c2))
  assert.strictEqual(s.store.restore('camp', { worldDir: dst(), identity: IDN }).code, 'agent-state-version'); fs.writeFileSync(cf, corig)
  // a checkpoint of another world dropped into this campaign's folder
  const c3 = JSON.parse(corig); c3.world.seed = '1'; fs.writeFileSync(cf, JSON.stringify(c3))
  assert.strictEqual(s.store.restore('camp', { worldDir: dst(), identity: IDN }).code, 'world-identity'); fs.writeFileSync(cf, corig)
  assert.strictEqual(s.store.restore('camp', { worldDir: dst(), identity: { world: { seed: '5', gameVersion: '1.21.6' } } }).code, 'world-identity')
  // after a reset, old checkpoints are another timeline
  assert.strictEqual(s.store.reset('camp', {}).code, 'confirm')
  assert.deepStrictEqual(s.store.reset('camp', { confirm: 'camp' }), { ok: true, epoch: 2 })
  assert.strictEqual(s.store.restore('camp', { worldDir: dst(), identity: IDN }).code, 'no-valid-checkpoint')
})

// ======== interrupted saves
for (const at of ['start', 'copied:world', 'manifest', 'before-rename']) {
  test(`interrupted save (crash at "${at}"): the last good checkpoint is still resumed and the leftovers are cleaned`, () => {
    let boom = false
    const s = setup({ store: { onStage: (st) => { if (boom && st === at) throw Object.assign(new Error('crash'), { crash: true }) } } })
    assert.ok(s.save({ clock: { gameTime: 10000, dayTime: 0 } }).ok)
    fs.writeFileSync(path.join(s.world, 'region', 'r.0.0.mca'), 'progress that never got saved')
    boom = true
    assert.strictEqual(s.save({ clock: { gameTime: 20000, dayTime: 0 } }).code, 'error')
    boom = false
    const cps = path.join(s.store.root, 'camp', 'checkpoints')
    assert.ok(fs.readdirSync(cps).some(x => x.startsWith('.tmp-')), 'a killed save leaves its folder behind')
    assert.deepStrictEqual(s.store.info('camp').checkpoints.map(c => c.seq), [1])
    const q = s.store.restore('camp', { worldDir: path.join(s.out(), 'w'), identity: IDN })
    assert.ok(q.ok); assert.strictEqual(q.seq, 1); assert.strictEqual(q.clock.gameTime, 10000)
    assert.ok(!fs.readdirSync(cps).some(x => x.startsWith('.tmp-')), 'restore finished the clean-up')
    assert.ok(s.save({ clock: { gameTime: 30000, dayTime: 0 } }).ok, 'the next save works')
  })
}

test('interrupted save after the rename but before campaign.json: the new checkpoint is valid and numbering does not clash', () => {
  let boom = false
  const s = setup({ store: { onStage: (st) => { if (boom && st === 'renamed') throw Object.assign(new Error('crash'), { crash: true }) } } })
  assert.ok(s.save({ clock: { gameTime: 1000, dayTime: 0 } }).ok); boom = true
  assert.strictEqual(s.save({ clock: { gameTime: 2000, dayTime: 0 } }).code, 'error'); boom = false
  assert.deepStrictEqual(s.store.info('camp').checkpoints.map(c => c.seq), [2, 1])
  const r = s.save({ clock: { gameTime: 3000, dayTime: 0 } }); assert.strictEqual(r.seq, 3)
})

test('a really killed process: the dead writer\'s lock is stale at once, its half-written folder is removed by the next save', () => {
  const s = setup()
  assert.ok(s.save({ clock: { gameTime: 1000, dayTime: 0 } }).ok)
  const script = `
    const C = require(${JSON.stringify(path.join(__dirname, '..', 'tools', 'offline', 'lib', 'campaign.js'))})
    const e = JSON.parse(process.env.CASE)
    const st = C.createStore({ root: e.root, bedDir: e.bed, pollMs: 0, worldUp: () => ({ up: false }), freeBytes: () => 1e12, limits: { minFreeBytes: 0 }, onStage: (s) => { if (s === 'copied:world') process.exit(42) } })
    st.save('camp', { worldDir: e.world, identity: e.idn, clock: { gameTime: 9000, dayTime: 0 } })
    process.exit(0)`
  const r = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, CASE: JSON.stringify({ root: s.store.root, bed: s.base, world: s.world, idn: IDN }) }, encoding: 'utf8' })
  assert.strictEqual(r.status, 42, r.stderr)
  const cdir = path.join(s.store.root, 'camp')
  assert.ok(fs.existsSync(path.join(cdir, 'campaign.lock')), 'the killed process never released its lock')
  assert.ok(fs.readdirSync(path.join(cdir, 'checkpoints')).some(x => x.startsWith('.tmp-')))
  const ok = s.save({ clock: { gameTime: 2000, dayTime: 0 } })
  assert.ok(ok.ok, JSON.stringify(ok)); assert.strictEqual(ok.recovered.tmpRemoved.length, 1)
  assert.deepStrictEqual(s.store.info('camp').checkpoints.map(c => c.seq), [2, 1])
})

test('an unfinished restore is undone: the old folder comes back, the half-new one goes', () => {
  let boom = null
  const s = setup({ store: { onStage: (st) => { if (st === boom) throw Object.assign(new Error('crash'), { crash: true }) } } })
  assert.ok(s.save().ok)
  for (const at of ['restore-intent', 'restore-moved-old', 'restore-swapped']) {
    const w = path.join(s.out(), 'w')
    assert.ok(s.store.restore('camp', { worldDir: w, identity: IDN }).ok)
    fs.writeFileSync(path.join(w, 'mine.txt'), 'before ' + at)
    boom = at
    assert.strictEqual(s.store.restore('camp', { worldDir: w, identity: IDN }).code, 'error')
    boom = null
    const rec = s.store.recover('camp'); assert.ok(rec.ok)
    assert.strictEqual(read(w, 'mine.txt'), 'before ' + at, `old folder is back after a crash at ${at}`)
    assert.deepStrictEqual(fs.readdirSync(path.dirname(w)).filter(x => x.includes('campaign-')), [], `no leftovers at ${at}`)
  }
})

test('corrupt checkpoints: a flipped byte or a short file is found; restore falls back to the older good one and sets the bad one aside', () => {
  const s = setup()
  assert.ok(s.save({ clock: { gameTime: 1000, dayTime: 0 } }).ok); assert.ok(s.save({ clock: { gameTime: 2000, dayTime: 0 } }).ok); assert.ok(s.save({ clock: { gameTime: 3000, dayTime: 0 } }).ok)
  const cps = path.join(s.store.root, 'camp', 'checkpoints')
  const f3 = path.join(cps, '000003', 'world', 'region', 'r.0.0.mca'), data = fs.readFileSync(f3); data[3] ^= 0xff; fs.writeFileSync(f3, data)      // same size, one byte off
  const v = s.store.verify('camp'); assert.strictEqual(v.ok, false); assert.match(v.results.find(x => x.seq === 3).error, /hash mismatch/)
  fs.truncateSync(path.join(cps, '000002', 'world', 'level.dat'), 4)                                                                                     // shorter: shallow check sees it
  const q = s.store.restore('camp', { worldDir: path.join(s.out(), 'w'), identity: IDN })
  assert.ok(q.ok, JSON.stringify(q)); assert.strictEqual(q.seq, 1)
  assert.deepStrictEqual(q.recovered.quarantined.map(x => x.seq), [2]); assert.deepStrictEqual(q.skipped.map(x => x.seq), [3])
  assert.deepStrictEqual(fs.readdirSync(cps).filter(x => x.startsWith('.corrupt-')).sort(), ['.corrupt-000002', '.corrupt-000003'], 'kept for a person to look at, not deleted')
  assert.strictEqual(s.store.restore('camp', { worldDir: path.join(s.out(), 'w'), identity: IDN, seq: 3 }).code, 'no-such-checkpoint')
  const c = s.store.cleanup('camp'); assert.deepStrictEqual(c.quarantinedRemoved.sort(), ['.corrupt-000002', '.corrupt-000003'])
  assert.ok(s.save({ clock: { gameTime: 4000, dayTime: 0 } }).ok); assert.strictEqual(s.store.latest('camp').seq, 4, 'numbers are not reused')
  // nothing good at all
  const t = setup(); assert.ok(t.save().ok); fs.writeFileSync(path.join(t.store.root, 'camp', 'checkpoints', '000001', 'world', 'level.dat'), 'rot!')
  assert.strictEqual(t.store.restore('camp', { worldDir: path.join(t.out(), 'w'), identity: IDN }).code, 'no-valid-checkpoint')
})

test('a world still being written is not checkpointed', () => {
  let touch = true
  const s = setup({ store: { onStage: (st, ctx) => { if (touch && st === 'copied:world') fs.appendFileSync(path.join(s.world, 'region', 'r.0.0.mca'), 'more') } } })
  const r = s.save(); assert.strictEqual(r.code, 'changed-during-save'); touch = false
  assert.deepStrictEqual(fs.readdirSync(path.join(s.store.root, 'camp', 'checkpoints')), [], 'the half copy was removed')
  assert.ok(s.save().ok)
})

// ======== unsafe sources
test('unsafe sources: links, account files, live folders and the store itself are refused, and nothing is written', () => {
  const s = setup()
  const out = fresh('outside'); fs.writeFileSync(path.join(out, 'secret-world.txt'), 'outside')
  fs.symlinkSync(out, path.join(s.world, 'linked'), 'junction')
  const r = s.save(); assert.strictEqual(r.code, 'unsafe-source'); assert.match(r.reason, /linked \(symlink\)/)
  fs.unlinkSync(path.join(s.world, 'linked'))
  for (const name of ['bot.local.env', 'lan-port.txt', 'wallet.key', 'launcher_accounts.json']) {
    fs.writeFileSync(path.join(s.ozo, name), 'x')
    assert.strictEqual(s.save().code, 'unsafe-source', name); fs.unlinkSync(path.join(s.ozo, name))
  }
  fs.mkdirSync(path.join(s.ozo, 'auth-cache')); fs.writeFileSync(path.join(s.ozo, 'auth-cache', 'a'), 'x'); assert.strictEqual(s.save().code, 'unsafe-source'); fs.rmSync(path.join(s.ozo, 'auth-cache'), { recursive: true })
  const live = path.join(fresh('home'), '.minecraft', 'saves', 'World'); makeWorld(live)
  assert.strictEqual(s.store.save('camp', { worldDir: live, identity: IDN, clock: { gameTime: 1, dayTime: 1 } }).code, 'live-path')
  assert.strictEqual(s.store.restore('camp', { worldDir: live, identity: IDN }).code, 'live-path')
  assert.strictEqual(s.store.save('camp', { worldDir: s.store.root, identity: IDN, clock: { gameTime: 1, dayTime: 1 } }).code, 'invalid')
  assert.strictEqual(s.store.save('camp', { worldDir: path.join(s.src, 'missing'), identity: IDN, clock: { gameTime: 1, dayTime: 1 } }).code, 'missing-source')
  assert.deepStrictEqual(fs.readdirSync(path.join(s.store.root, 'camp', 'checkpoints')), [])
  assert.ok(s.save().ok, 'clean again: saves')
  assert.ok(fs.existsSync(path.join(out, 'secret-world.txt')))
})

// ======== retention and disk limits
test('retention: only the newest N survive, pins stay, the newest is never dropped, pins are bounded', () => {
  const s = setup({ limits: { keep: 2, maxPins: 1 } })
  assert.ok(s.save({ pin: true, label: 'milestone' }).ok)                 // seq 1, pinned
  for (let i = 0; i < 4; i++) assert.ok(s.save().ok)                      // 2..5
  assert.deepStrictEqual(s.store.info('camp').checkpoints.map(c => c.seq), [5, 4, 1])
  assert.strictEqual(s.save({ pin: true }).code, 'too-many-pins')
  assert.strictEqual(s.store.pin('camp', 4).code, 'too-many-pins')
  assert.ok(s.store.unpin('camp', 1).ok); assert.ok(s.store.pin('camp', 4).ok)
  assert.ok(s.save().ok)
  assert.deepStrictEqual(s.store.info('camp').checkpoints.map(c => c.seq), [6, 5, 4]); assert.strictEqual(s.store.pin('camp', 1).code, 'no-such-checkpoint')
  assert.deepStrictEqual(s.store.prune('camp', { dryRun: true }).dropped, [])
})

test('disk limits: too large, over the campaign budget, over the total, too little free disk, unknown free disk; a refused save changes nothing', () => {
  const size = setup().save().bytes                                   // one checkpoint: world + the ozo folder
  const tiny = setup({ limits: { maxCheckpointBytes: size - 1 } }); assert.strictEqual(tiny.save().code, 'too-large')
  // budget for exactly two checkpoints: the third evicts the oldest first, never the newest
  const probe = setup({ limits: { keep: 10 } }); probe.save(); probe.save(); const b2 = probe.store.info('camp').bytes        // what two checkpoints weigh on disk
  const two = setup({ limits: { keep: 10, maxCampaignBytes: b2 + 500 } })
  assert.ok(two.save().ok); assert.ok(two.save().ok); const r3 = two.save(); assert.ok(r3.ok, JSON.stringify(r3)); assert.deepStrictEqual(r3.pruned, [1])
  assert.deepStrictEqual(two.store.info('camp').checkpoints.map(c => c.seq), [3, 2])
  // pins that already fill the budget: refused, nothing deleted
  const pinned = setup({ limits: { keep: 10, maxPins: 3, maxCampaignBytes: b2 + 500 } })
  assert.ok(pinned.save({ pin: true }).ok); assert.ok(pinned.save({ pin: true }).ok)
  assert.strictEqual(pinned.save().code, 'campaign-budget'); assert.deepStrictEqual(pinned.store.info('camp').checkpoints.map(c => c.seq), [2, 1])
  // total across campaigns
  const tot = setup({ limits: { maxTotalBytes: size * 2 - 10 } })
  assert.ok(tot.save().ok)
  assert.ok(tot.store.create('other', { ...SPEC }).ok)
  assert.strictEqual(tot.store.save('other', { worldDir: tot.world, identity: IDN, clock: { gameTime: 5, dayTime: 5 } }).code, 'total-budget')
  assert.strictEqual(tot.store.usage().campaigns.length, 2)
  // free disk
  const low = setup({ limits: { minFreeBytes: 5000 * 1048576 }, store: { freeBytes: () => 5000 * 1048576 + size - 1 } }); assert.strictEqual(low.save().code, 'disk-low')
  const unk = setup({ store: { freeBytes: () => null } }); assert.strictEqual(unk.save().code, 'disk-unknown')
  for (const x of [tiny, pinned, low, unk]) assert.ok(!fs.readdirSync(path.join(x.store.root, 'camp', 'checkpoints')).some(n => n.startsWith('.tmp')))
})

// ======== locking
test('locking: a live holder blocks a second writer, only a dead one can be reclaimed, only the owner releases', () => {
  const s = setup()
  const f = path.join(s.store.root, 'camp', 'campaign.lock')
  const a = L.acquire(f, { purpose: 'someone' }); assert.ok(a.ok)
  const r = s.save(); assert.strictEqual(r.code, 'locked'); assert.strictEqual(r.holder.pid, process.pid)
  assert.strictEqual(s.store.restore('camp', { worldDir: path.join(s.out(), 'w'), identity: IDN }).code, 'locked')
  assert.strictEqual(s.store.reset('camp', { confirm: 'camp' }).code, 'locked'); assert.strictEqual(s.store.destroy('camp', { confirm: 'camp' }).code, 'locked')
  assert.strictEqual(L.acquire(f, {}).ok, false)
  assert.ok(s.store.info('camp').ok, 'reading never needs the lock'); assert.strictEqual(s.store.info('camp').lock.purpose, 'someone')
  a.release(); assert.ok(s.save().ok); assert.ok(!fs.existsSync(f), 'released')
  // expired
  fs.writeFileSync(f, JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'old', purpose: 'x', at: Date.now() - 10 * 3600000 }))
  assert.strictEqual(s.save().code, 'locked')
  // dead pid (a process that has exited)
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout
  fs.writeFileSync(f, JSON.stringify({ pid: +dead, host: os.hostname(), token: 'ghost', purpose: 'x', at: Date.now() }))
  fs.writeFileSync(f + '.recovery', 'another recovery in progress')
  assert.strictEqual(s.save().code, 'locked')
  fs.unlinkSync(f + '.recovery')
  assert.ok(s.save().ok)
  // somebody else's release cannot free ours
  const b = L.acquire(f, {}); fs.writeFileSync(f, JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'other', purpose: 'y', at: Date.now() })); b.release()
  assert.ok(fs.existsSync(f)); assert.strictEqual(b.held(), false); fs.unlinkSync(f)
  // two real processes race for one lock: exactly one wins
  const code = `const L=require(${JSON.stringify(path.join(__dirname, '..', 'tools', 'offline', 'lib', 'campaign-lock.js'))});const r=L.acquire(process.env.LF,{});process.stdout.write(r.ok?'won':'lost');if(r.ok){const t=Date.now();while(Date.now()-t<700);}`
  const lf = path.join(fresh('race2'), 'x.lock')
  fs.writeFileSync(lf, JSON.stringify({ pid: +dead, host: os.hostname(), token: 'ghost', at: Date.now() }))
  const spawnOne = () => new Promise(res => { const c = require('child_process').spawn(process.execPath, ['-e', code], { env: { ...process.env, LF: lf } }); let o = ''; c.stdout.on('data', d => { o += d }); c.on('close', () => res(o)) })
  return Promise.all([spawnOne(), spawnOne(), spawnOne()]).then(res => { assert.strictEqual(res.filter(x => x === 'won').length, 1, res.join(',')) })
})

// ======== suspension when Minecraft opens
test('safe suspension: with Walter\'s game up nothing is written; if it opens mid-copy the save stops, cleans up and the last checkpoint stays', () => {
  let up = false
  const s = setup({ store: { worldUp: () => up ? { up: true, reasons: ['Minecraft client running (pid 1)'] } : { up: false, reasons: [] } } })
  assert.ok(s.save({ clock: { gameTime: 1000, dayTime: 0 } }).ok)
  up = true
  for (const r of [s.save(), s.store.restore('camp', { worldDir: path.join(s.out(), 'w'), identity: IDN }), s.store.cleanup('camp'), s.store.reset('camp', { confirm: 'camp' }), s.store.prune('camp'), s.store.recover('camp')]) { assert.strictEqual(r.code, 'suspended'); assert.match(r.reason, /Minecraft client/) }
  assert.strictEqual(s.store.info('camp').status.state, 'suspended'); assert.deepStrictEqual(s.store.info('camp').checkpoints.map(c => c.seq), [1])
  assert.strictEqual(s.store.create('another', SPEC).code, 'suspended'); assert.ok(!fs.existsSync(path.join(s.store.root, 'another')))
  assert.ok(s.store.verify('camp').ok, 'reading what is already on disk is still fine')
  up = false
  // opens during the copy, after the first file
  let calls = 0
  const t = setup({ store: { worldUp: () => (++calls > 3 ? { up: true, reasons: ['live bot playing'] } : { up: false, reasons: [] }) } })
  const r = t.save(); assert.strictEqual(r.code, 'suspended'); assert.match(r.reason, /live bot/)
  assert.deepStrictEqual(fs.readdirSync(path.join(t.store.root, 'camp', 'checkpoints')), [], 'no half checkpoint')
  assert.strictEqual(t.store.info('camp').status.state, 'suspended')
  calls = -1000
  assert.ok(t.save().ok); assert.strictEqual(t.store.info('camp').status.state, 'ready', 'resumes once the game closes')
  // a restore that is stopped puts nothing in the target
  let calls2 = 0
  const u = setup({ store: { worldUp: () => (calls2 > 0 && --calls2 === 0) ? { up: true, reasons: ['x'] } : { up: false, reasons: [] } } })
  assert.ok(u.save().ok); calls2 = 3
  const w = path.join(u.out(), 'w'); const rr = u.store.restore('camp', { worldDir: w, identity: IDN })
  assert.strictEqual(rr.code, 'suspended'); assert.ok(!fs.existsSync(w)); assert.deepStrictEqual(fs.readdirSync(path.dirname(w)).filter(x => x.includes('campaign')), [])
})

// ======== clean resets and safe cleanup
test('reset and destroy: confirmation needed, only the campaign\'s own folders go, links are not followed, strangers are kept', () => {
  const s = setup()
  assert.ok(s.save().ok); assert.ok(s.save().ok)
  const cdir = path.join(s.store.root, 'camp'), cps = path.join(cdir, 'checkpoints')
  const outside = fresh('outside'); fs.writeFileSync(path.join(outside, 'sentinel.txt'), 'still here')
  fs.writeFileSync(path.join(cps, 'notes-from-a-person.txt'), 'hi')                          // not ours: never removed
  fs.symlinkSync(outside, path.join(cps, '.corrupt-000009'), 'junction')                    // a trap named like our leftovers
  assert.strictEqual(s.store.reset('camp', {}).code, 'confirm'); assert.strictEqual(s.store.reset('camp', { confirm: 'nope' }).code, 'confirm')
  const r = s.store.reset('camp', { confirm: 'camp', world: { seed: 777, gameVersion: '1.21.6', levelName: 'camp-world' } })
  assert.deepStrictEqual(r, { ok: true, epoch: 2 })
  assert.ok(fs.existsSync(path.join(outside, 'sentinel.txt')), 'the link was dropped, not followed')
  assert.ok(fs.existsSync(path.join(cps, 'notes-from-a-person.txt')))
  assert.deepStrictEqual(s.store.info('camp').checkpoints, []); assert.strictEqual(s.store.info('camp').world.seed, '777')
  assert.strictEqual(s.save().code, 'world-identity', 'the new timeline is a different seed: the old world cannot be saved into it')
  // cleanup reports strangers and does not touch them
  const c = s.store.cleanup('camp'); assert.ok(c.ok); assert.ok(c.unknown.includes('notes-from-a-person.txt'))
  // destroy
  assert.strictEqual(s.store.destroy('camp', {}).code, 'confirm')
  fs.mkdirSync(path.join(cdir, 'extra')); fs.symlinkSync(outside, path.join(cdir, 'extra', 'link'), 'junction')
  assert.ok(s.store.destroy('camp', { confirm: 'camp' }).ok)
  assert.ok(!fs.existsSync(cdir)); assert.ok(fs.existsSync(path.join(outside, 'sentinel.txt'))); assert.ok(fs.existsSync(s.src), 'sources untouched')
  assert.strictEqual(s.store.destroy('camp', { confirm: 'camp' }).code, 'no-campaign')
  // a root without our marker is never cleaned
  const t = setup(); assert.ok(t.save().ok); fs.unlinkSync(path.join(t.store.root, C.ROOT_MARKER))
  assert.strictEqual(t.store.destroy('camp', { confirm: 'camp' }).code, 'unsafe-root'); assert.ok(fs.existsSync(path.join(t.store.root, 'camp', 'campaign.json')))
})

test('removeInside refuses anything outside its root, links included; walk never follows links', () => {
  const root = fresh('root'), outside = fresh('outside'); fs.writeFileSync(path.join(outside, 'f'), 'x')
  assert.throws(() => F.removeInside(root, outside), /not inside/); assert.throws(() => F.removeInside(root, root), /not inside/); assert.throws(() => F.removeInside(root, path.join(root, '..', 'x')), /not inside/)
  fs.symlinkSync(outside, path.join(root, 'l'), 'junction')
  assert.ok(F.removeInside(root, path.join(root, 'l'))); assert.ok(fs.existsSync(path.join(outside, 'f')))
  fs.mkdirSync(path.join(root, 'd', 'e'), { recursive: true }); fs.symlinkSync(outside, path.join(root, 'd', 'e', 'l2'), 'junction')
  assert.ok(F.removeInside(root, path.join(root, 'd'))); assert.ok(fs.existsSync(path.join(outside, 'f')))
  assert.strictEqual(F.isLivePath('C:\\Users\\x\\AppData\\Roaming\\.minecraft\\saves\\W'), true); assert.strictEqual(F.isLivePath('C:\\Users\\x\\.mc-player-offline\\campaigns'), false)
})

test('the disposable default is untouched: nothing in this module runs unless a store is created, and no state appears in a bed dir without a campaign', () => {
  const base = fresh('bed'), before = fs.readdirSync(base)
  const store = C.createStore({ root: path.join(base, 'campaigns'), bedDir: base, worldUp: () => ({ up: false }) })
  assert.deepStrictEqual(store.list().campaigns, []); assert.strictEqual(store.latest('nothing').code, 'no-campaign'); assert.strictEqual(store.info('nothing').code, 'no-campaign')
  assert.deepStrictEqual(fs.readdirSync(base), before, 'reading creates nothing')
})
