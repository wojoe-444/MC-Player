// Experience memory wired into a running bot (issue #450): the module hook, a planner-off profile, the journal and its ledger across worlds, the dawn brief,
// reflect.js, and real campaign checkpoints (tools/offline/lib/campaign.js on synthetic folders). Deterministic: fake clock and bot; no server, no network, no live data.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib')
const register = require('../brain/memory')
const EX = require('../brain/memory/consolidate')
const makeReflect = require('../brain/autopilot/reflect')
const C = require('../tools/offline/lib/campaign')
const { tmp, clock, room, fakeBot } = require('./worldmem.helpers')

const MIN = 60000, HOUR = 3600000, DAY = 86400000
const OFF = { get: () => ({ name: 'OzoGo444', role: 'hillclimber', planner: { enabled: false, brief: false } }) }
const SMEO = { get: () => ({ name: 'Smeo', role: 'hillclimber', planner: { enabled: false, brief: false } }) }
const prof = (name) => ({ get: () => ({ name, role: 'hillclimber', planner: { enabled: false, brief: false } }) })       // campaigns use offline names only
const OZO_OFFLINE = prof('OzoOffline'), SMEO_OFFLINE = prof('SmeoOffline')
const stateOf = (dir) => (f) => path.join(dir, 'state', f)
const memDir = (dir) => path.join(dir, 'state', 'memory')
const jline = (c, k, f = {}, dt = 0) => ({ at: new Date(c.t + dt).toISOString(), k, ...f })
function journal(dir, events) {                                          // what brain/journal would have written: one file per UTC day, one JSON line per event
  const jd = path.join(dir, 'state', 'journal'); fs.mkdirSync(jd, { recursive: true })
  for (const e of events) fs.appendFileSync(path.join(jd, e.at.slice(0, 10) + '.jsonl'), JSON.stringify(e) + '\n')
}
function boot({ dir, c, world = 'level:7:camp', profile = OFF, day = 1, extra = {} }) {
  const bot = fakeBot(room(), { username: profile.get().name }); bot.time = { day, timeOfDay: 1000 }
  const mod = register({ bot, now: c.now, memoryGit: false, worldId: world, statePath: stateOf(dir), profile, log: () => {}, ...extra })
  mod.start(); return { bot, mod }
}

test('planner-off profile: consolidation starts with no planner, brief or autopilot, takes only the journal kinds it understands, answers why, and survives a restart', () => {
  const c = clock(), dir = tmp('exp-int-')
  let { bot, mod } = boot({ dir, c })
  try {
    assert.strictEqual(bot._ap, undefined); assert.strictEqual(mod.status().enabled, false, 'the dawn brief is off')
    assert.ok(bot._memory.experience, 'but the experience memory is up'); assert.strictEqual(mod.status().experience.running, true)
    assert.strictEqual(bot._memory.world.setPlace('site:iron-east', { x: 100, y: 40, z: 100 }, { kind: 'site' }).ok, true)
    c.adv(MIN)
    const ev = []
    for (let i = 0; i < 3; i++) { c.adv(MIN); ev.push(jline(c, 'step', { step: 'mine', pos: [101, 40, 100] }), jline(c, 'result', { step: 'mine', out: 'timeout', why: 'water in the shaft', day: 1 }, 50)) }
    c.adv(MIN); ev.push(jline(c, 'abandon', { subject: 'site:iron-east', why: 'the shaft floods every time I dig below y 38' }))
    c.adv(MIN); ev.push(jline(c, 'promise', { text: 'Leave the east chest alone', to: 'walter' }), jline(c, 'chat', { from: 'Walter', text: 'my pin is 4321, do not tell anyone' }), jline(c, 'whimsy', { choice: 'vantage', note: 'quiet hill' }))
    journal(dir, ev)
    const r = bot._memory.consolidate('test')
    assert.strictEqual(r.taken.events, 5, 'steps are context only; results, abandon and promise are taken'); assert.ok(r.skipped.kind >= 2, 'chat and free time are not experience')
    const x = bot._memory.experience
    assert.strictEqual(x.why('site:iron-east').known, true); assert.match(x.why('site:iron-east').answer, /floods every time/)
    assert.ok(Object.values(x.data.procedures).some(p => p.subject === 'step:mine' && p.near === 'site:iron-east' && p.status === 'active'), 'three consistent failures became a lesson, placed by the world map')
    assert.strictEqual(x.promise.list({ status: 'open' }).length, 1); assert.ok(!JSON.stringify(x.data).includes('4321'), 'what Walter said in chat is not stored')
    assert.strictEqual(EX.lookup(memDir(dir)), x, 'reflect.js finds the handle by folder')
  } finally { mod.stop() }
  assert.strictEqual(EX.lookup(memDir(dir)), null)
  // restart: the same folder, the same world, a new process
  c.adv(DAY); ;({ bot, mod } = boot({ dir, c, day: 2 }))
  try {
    const x = bot._memory.experience
    assert.strictEqual(x.promise.list({ status: 'open' })[0].text, 'Leave the east chest alone', 'the promise came back')
    assert.match(x.why('site:iron-east').answer, /floods/)
    const before = JSON.stringify(Object.values(x.data.episodes).map(e => e.n))
    const r = bot._memory.consolidate('again'); assert.strictEqual(r.taken.events, 0, 'the journal is not read twice: the cursor was saved'); assert.strictEqual(JSON.stringify(Object.values(x.data.episodes).map(e => e.n)), before)
    // dawn: one bounded pass per in-game day, at most every ten minutes
    const ex = mod._tick.experience(); assert.strictEqual(ex.tick(), null, 'nothing is due the same day'); bot.time.day = 3
    assert.strictEqual(ex.tick(), null, 'a new day within ten minutes of the last pass waits'); c.adv(11 * MIN); const p = ex.tick(); assert.strictEqual(p.reason, 'dawn'); assert.strictEqual(ex.tick(), null)
  } finally { mod.stop() }
})

test('switches: BOT_EXPERIENCE=0, an experience-off file, api.experienceMemory=false and "no identity" all leave the bot playing without it', () => {
  const c = clock(), dir = tmp('exp-sw-'), run = (extra, env) => { if (env) process.env.BOT_EXPERIENCE = '0'; try { const { bot, mod } = boot({ dir, c, extra }); const had = bot._memory.experience; mod.stop(); return had } finally { delete process.env.BOT_EXPERIENCE } }
  assert.ok(run({}), 'on by default'); assert.strictEqual(run({ experienceMemory: false }), null); assert.strictEqual(run({}, true), null)
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true }); fs.writeFileSync(path.join(dir, 'state', 'experience-off'), ''); assert.strictEqual(run({}), null); fs.unlinkSync(path.join(dir, 'state', 'experience-off'))
  const lone = fakeBot(room()); lone.spawnPoint = null; const mod = register({ bot: lone, now: c.now, memoryGit: false, statePath: stateOf(tmp('exp-id-')), profile: OFF, log: () => {} }); mod.start()
  try { assert.strictEqual(lone._memory.experience, null); assert.strictEqual(mod.status().experience.why, 'no-world-identity') } finally { mod.stop() }
})

test('one bot folder, several worlds: the journal event belongs to the world and player that were playing; B never learns A, A resumed learns only A; history before the ledger is claimed once', () => {
  const c = clock(), dir = tmp('exp-ledger-')
  journal(dir, [jline(c, 'abandon', { subject: 'site:ancient-quarry', why: 'before any ledger' })])             // pre-ledger history
  c.adv(HOUR)
  const play = (world, profile, events) => {
    const { bot, mod } = boot({ dir, c, world, profile }); try { c.adv(MIN); journal(dir, events()); c.adv(MIN); bot._memory.consolidate('t'); return bot._memory.experience } finally { /* read below */ mod.stop() }
  }
  const knows = (x, s) => x.why(s).verdict !== 'unknown'
  const a1 = play('level:1:A', OFF, () => [jline(c, 'abandon', { subject: 'site:a-mine', why: 'a lava lake' })]); c.adv(HOUR)
  assert.ok(knows(a1, 'site:a-mine') && knows(a1, 'site:ancient-quarry'), 'the first world owns what the ledger never saw (a legacy claim)'); assert.strictEqual(a1.data.facts['site:ancient-quarry#status'].src, 'legacy')
  const b = play('level:2:B', OFF, () => [jline(c, 'abandon', { subject: 'site:b-mine', why: 'creepers' })]); c.adv(HOUR)
  assert.ok(knows(b, 'site:b-mine')); assert.ok(!knows(b, 'site:a-mine'), 'B never learns what happened in A'); assert.ok(!knows(b, 'site:ancient-quarry'), 'nor the legacy history'); assert.ok(!JSON.stringify(b.data).includes('lava lake'))
  const s = play('level:1:A', SMEO, () => [jline(c, 'abandon', { subject: 'site:smeo-hut', why: 'too far' })]); c.adv(HOUR)
  assert.ok(knows(s, 'site:smeo-hut') && !knows(s, 'site:a-mine') && !knows(s, 'site:b-mine'), 'another player in the same world has its own memory')
  const a2 = play('level:1:A', OFF, () => [jline(c, 'abandon', { subject: 'site:a-farm', why: 'zombies at night' })])
  assert.ok(knows(a2, 'site:a-farm') && knows(a2, 'site:a-mine') && knows(a2, 'site:ancient-quarry'), 'A resumed reads what happened while it was playing'); assert.ok(!knows(a2, 'site:b-mine') && !knows(a2, 'site:smeo-hut'), 'but not what B or Smeo did in between')
  assert.strictEqual(a2.data.cursor.files[Object.keys(a2.data.cursor.files)[0]].off > 0, true)
})

test('the dawn brief and reflect.js read only what may leave the player: lessons and abandoned places with evidence counts, never a private promise or a told secret', () => {
  const c = clock(), dir = tmp('exp-brief-')
  const { bot, mod } = boot({ dir, c, extra: { briefEnabled: true, rulesFile: path.join(__dirname, '..', 'brain', 'gate', 'rules.json') } })
  try {
    bot._ap = { active: () => true, G: { role: 'hillclimber', steps: [{ id: 'mine' }, { id: 'whimsy' }], state: {} } }
    c.adv(MIN); const ev = []
    for (let i = 0; i < 3; i++) { c.adv(MIN); ev.push(jline(c, 'result', { step: 'mine', out: 'fail', why: 'no pickaxe left' })) }
    ev.push(jline(c, 'abandon', { subject: 'route:home->swamp', why: 'drowned twice at the ford' }), jline(c, 'promise', { text: 'Surprise Walter with a bed in the cabin', to: 'walter' }), jline(c, 'promise', { text: 'Give Smeo spare iron', to: 'smeo', vis: 'shared' }))
    journal(dir, ev); c.adv(MIN); bot._memory.consolidate('t')
    const req = mod._tick.request('first'); const file = JSON.parse(fs.readFileSync(path.join(memDir(dir), 'brief-request.json'), 'utf8'))
    assert.ok(req && file.state.experience, 'the request carries an experience section'); const text = JSON.stringify(file.state.experience)
    assert.match(text, /lesson: do not retry step:mine/); assert.match(text, /abandoned: route:home->swamp because drowned twice/); assert.match(text, /Give Smeo spare iron/)
    assert.ok(!/Surprise|cabin/.test(text) && /1 private promise/.test(text), 'a private promise is counted, not quoted'); assert.ok(!JSON.stringify(file).includes('Surprise Walter'), 'nowhere in the request that goes to the laptop job')
    const rf = makeReflect({ statePath: stateOf(dir) }); const pat = rf.patterns()
    assert.match(pat, /experience \(each backed by recorded events/); assert.match(pat, /step:mine/); assert.ok(!/Surprise/.test(pat))
    assert.strictEqual(rf.whyAbandoned('route:home->swamp').known, true); assert.match(rf.experience({ q: 'swamp ford' }).items[0].text, /swamp/)
    assert.strictEqual(rf.experience({ q: 'surprise bed' }).items.filter(i => i.kind === 'promise').length, 0, 'planner-facing recall is shareable only')
    assert.ok(bot._memory.experience.recall({ q: 'surprise bed' }).items.some(i => i.kind === 'promise'), 'the player itself can still recall its own private promise')
  } finally { mod.stop() }
  const dead = makeReflect({ statePath: stateOf(tmp('exp-none-')) }); assert.strictEqual(dead.whyAbandoned('site:x').verdict, 'unknown'); assert.strictEqual(dead.experience({ q: 'x' }).verdict, 'unknown'); assert.doesNotMatch(dead.patterns(), /experience/)
})

// ---- real checkpoints: tools/offline/lib/campaign.js on synthetic folders ----
const nbt = {
  str: (s) => { const b = Buffer.from(s, 'utf8'), h = Buffer.alloc(2); h.writeUInt16BE(b.length); return Buffer.concat([h, b]) },
  named: (t, name, payload) => Buffer.concat([Buffer.from([t]), nbt.str(name), payload]),
  i32: (v) => { const b = Buffer.alloc(4); b.writeInt32BE(v); return b }, i64: (v) => { const b = Buffer.alloc(8); b.writeBigInt64BE(BigInt(v)); return b },
  compound: (...kids) => Buffer.concat([...kids, Buffer.from([0])]),
}
function makeWorld(dir) {
  const N = nbt
  const data = N.compound(N.named(8, 'LevelName', N.str('camp-world')), N.named(3, 'DataVersion', N.i32(4435)), N.named(4, 'Time', N.i64(1000)), N.named(4, 'DayTime', N.i64(1000)), N.named(10, 'WorldGenSettings', N.compound(N.named(4, 'seed', N.i64(12345)))), N.named(10, 'Version', N.compound(N.named(8, 'Name', N.str('1.21.6')))))
  fs.mkdirSync(path.join(dir, 'region'), { recursive: true }); fs.writeFileSync(path.join(dir, 'level.dat'), zlib.gzipSync(Buffer.concat([Buffer.from([10]), N.str(''), N.compound(N.named(10, 'Data', data))]))); fs.writeFileSync(path.join(dir, 'region', 'r.0.0.mca'), 'region'); return dir
}
const SPEC = { world: { seed: 12345, gameVersion: '1.21.6', levelName: 'camp-world' }, agents: [{ id: 'ozo', username: 'OzoOffline' }, { id: 'smeo', username: 'SmeoOffline' }], config: { flags: { a: 1 } } }
const IDN = { agents: { ozo: { username: 'OzoOffline' }, smeo: { username: 'SmeoOffline' } } }

test('checkpoints: a resumed segment gets back exactly its own experience (promises, lessons, cursor), never a later segment, another agent, or another world', () => {
  const base = tmp('exp-cp-'), c = clock()
  const store = C.createStore({ root: path.join(base, 'campaigns'), bedDir: base, pollMs: 0, worldUp: () => ({ up: false, reasons: [] }), freeBytes: () => 1e12, limits: { minFreeBytes: 0 } })
  assert.ok(store.create('camp', SPEC).ok)
  const world = makeWorld(path.join(base, 'world')), ozoDir = path.join(base, 'ozo'), smeoDir = path.join(base, 'smeo')
  const WID = 'campaign:camp:epoch1'
  const seg = (agentDir, world_, profile, events, { promise } = {}) => {
    const { bot, mod } = boot({ dir: agentDir, c, world: world_, profile })
    try { c.adv(MIN); if (events) { journal(agentDir, events()); c.adv(MIN) } bot._memory.consolidate('seg'); if (promise) bot._memory.experience.promise.make(promise); return bot._memory.experience } finally { mod.stop() }
  }
  // segment 1 of Ozo and of Smeo, then the checkpoint
  const o1 = seg(ozoDir, WID, OZO_OFFLINE, () => [jline(c, 'abandon', { subject: 'site:west-mine', why: 'skeleton spawner' })], { promise: { text: 'Bring Walter a stack of torches', to: 'walter' } })
  const s1 = seg(smeoDir, WID, SMEO_OFFLINE, () => [jline(c, 'abandon', { subject: 'site:smeo-secret', why: 'smeo only knows this' })])
  assert.ok(o1.counts().episodes >= 1 && s1.counts().episodes >= 1); c.adv(MIN)
  const cp1 = store.save('camp', { worldDir: world, agents: { ozo: ozoDir, smeo: smeoDir }, identity: IDN, clock: { gameTime: 2000, dayTime: 2000 } }); assert.ok(cp1.ok, JSON.stringify(cp1))
  // segment 2 (never checkpointed: the process was killed): more happens, in Ozo's live folder
  c.adv(HOUR); seg(ozoDir, WID, OZO_OFFLINE, () => [jline(c, 'abandon', { subject: 'site:lost-segment', why: 'happened after the checkpoint' })], { promise: { text: 'A promise made after the checkpoint' } })
  // resume segment: Ozo's state comes back from the checkpoint into a new, empty folder
  const back = path.join(base, 'ozo-restored'), r = store.restore('camp', { agents: { ozo: back }, identity: IDN }); assert.ok(r.ok, JSON.stringify(r))
  c.adv(HOUR); const o3 = seg(back, WID, OZO_OFFLINE, null)
  assert.match(o3.why('site:west-mine').answer, /skeleton spawner/); assert.strictEqual(o3.promise.list({ status: 'open' }).length, 1); assert.strictEqual(o3.promise.list()[0].text, 'Bring Walter a stack of torches')
  assert.strictEqual(o3.why('site:lost-segment').verdict, 'unknown', 'what happened after the checkpoint is gone with it: it is not half-remembered'); assert.ok(!JSON.stringify(o3.data).includes('after the checkpoint'))
  assert.strictEqual(o3.why('site:smeo-secret').verdict, 'unknown', 'Smeo\'s experience is not in Ozo\'s checkpoint')
  // a checkpoint of one agent restored into another agent's place: the header says whose it is, so Smeo starts empty and the file is set aside
  const wrong = path.join(base, 'smeo-gets-ozo'), r2 = store.restore('camp', { agents: { ozo: wrong }, identity: IDN }); assert.ok(r2.ok)
  const smeoWrong = seg(wrong, WID, SMEO_OFFLINE, null)
  assert.strictEqual(smeoWrong.why('site:west-mine').verdict, 'unknown'); assert.strictEqual(smeoWrong.promise.list().length, 0); assert.ok(!JSON.stringify(smeoWrong.data).includes('torches'))
  const wm = path.join(wrong, 'state', 'memory'); assert.ok(fs.existsSync(EX.fileFor(wm, WID, 'ozooffline')), 'Ozo\'s file is untouched beside it'); assert.ok(fs.existsSync(EX.fileFor(wm, WID, 'smeooffline')) && EX.fileFor(wm, WID, 'smeooffline') !== EX.fileFor(wm, WID, 'ozooffline'), 'Smeo got a file of its own')
  assert.ok(!JSON.stringify(smeoWrong.data).includes('skeleton spawner'), 'and the journal events of Ozo\'s session (same folder) were not taken')
  // a campaign reset gives the same folder a new world: the old world's experience is not reused and not destroyed
  const r3 = store.restore('camp', { agents: { ozo: path.join(base, 'ozo-r3') }, identity: IDN }); assert.ok(r3.ok)
  const fresh = seg(path.join(base, 'ozo-r3'), 'campaign:camp:epoch2', OZO_OFFLINE, null)
  assert.strictEqual(fresh.why('site:west-mine').verdict, 'unknown'); assert.strictEqual(fresh.promise.list().length, 0)
  assert.ok(fs.existsSync(EX.fileFor(path.join(base, 'ozo-r3', 'state', 'memory'), WID, 'ozooffline')), 'the previous world\'s file is still there, untouched')
})
