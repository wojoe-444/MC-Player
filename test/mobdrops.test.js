// brain/mobdrops (issue #736, CIV-21): collecting, sorting and storing an existing mob farm's drops, in a mock world. Offline only.
// Fixture assumptions (provisional, not evidence): the farm exists as declared (a hopper on a hopper-fed double chest); mobs that die in it put
// their drops into that chest (the mock's `mobs()`, the only source of new drops here). The mock keeps four ledgers of its own: what mobs dropped,
// what the fixture put in before the job started (old stock), what a person put in or took out by hand later. Every figure the loop reports is
// read back from the mock's chests and bag, and each test compares it with the mock's own ledger.
const test = require('node:test')
const assert = require('node:assert/strict')
const { runMobDrops, normalizeConfig, configGap, report, kindOf, KEEP_OPEN } = require('../brain/mobdrops/cycle')
const L = require('../brain/mobdrops/ledger')

const k = (p) => p.join(',')
const C = [10, 58, 10], C2 = [11, 58, 10]
const BONES = [6, 58, 13], ARROWS = [7, 58, 13], OTHER = [8, 58, 13]
const POS = { collectors: [C, C2], routes: { bone: BONES, arrow: ARROWS } }

function box(contents = {}, slots = 27) {
  const stacks = []
  for (const [name, n] of Object.entries(contents)) for (let left = n; left > 0; left -= 64) stacks.push({ name, count: Math.min(64, left) })
  return { slots, stacks }
}
const put = (b, name, n) => {
  let left = n
  for (const s of b.stacks) if (s.name === name && s.count < 64 && left > 0) { const m = Math.min(64 - s.count, left); s.count += m; left -= m }
  while (left > 0 && b.stacks.length < b.slots) { const m = Math.min(64, left); b.stacks.push({ name, count: m }); left -= m }
  return n - left
}
const takeOut = (b, name, n) => { let got = 0; for (const s of b.stacks) if (s.name === name && got < n) { const m = Math.min(s.count, n - got); s.count -= m; got += m } b.stacks = b.stacks.filter(s => s.count > 0); return got }
const of = (b, name) => b.stacks.filter(s => !name || s.name === name).reduce((a, s) => a + s.count, 0)

// the world: a hopper-fed double chest (the farm's collector) and three sorting chests
function world({ collector = {}, outputs = {}, bag = {}, hopper = true, freeSlots = 30, edit = null, abortAt = null } = {}) {
  const blocks = new Map()
  const w = { blocks, chests: new Map(), bag: { ...bag }, calls: [], dropped: {}, handIn: {}, handOut: {}, t: 1000 }
  const dbl = box(collector, 54)
  for (const p of [C, C2]) { blocks.set(k(p), { name: 'chest' }); w.chests.set(k(p), dbl) }
  if (hopper) blocks.set(k([C[0], C[1] + 1, C[2]]), { name: 'hopper', facing: 'down' })
  for (const p of [BONES, ARROWS, OTHER]) { blocks.set(k(p), { name: 'chest' }); w.chests.set(k(p), box(outputs[k(p)] || {})) }
  const add = (n, c) => { w.bag[n] = (w.bag[n] || 0) + c; if (w.bag[n] <= 0) delete w.bag[n] }
  if (edit) edit(w)
  w.io = {
    now: () => w.t,
    checkpoint() { if (abortAt && abortAt(w)) { const e = new Error('aborted: user-stop'); e.name = 'AbortError'; throw e } },
    count: (n) => w.bag[n] || 0,
    freeSlots: () => typeof freeSlots === 'function' ? freeSlots(w) : freeSlots,
    blockAt: (pos) => { const b = blocks.get(k(pos)); return b ? { ...b } : null },
    goto: async (pos) => { w.calls.push(['goto', k(pos)]); return true },
    readChest: async (pos) => {
      w.calls.push(['read', k(pos)])
      if (w.failRead && w.failRead(pos)) return { error: 'not in reach or not in view' }
      const b = w.chests.get(k(pos)); if (!b || blocks.get(k(pos)).name !== 'chest') return { error: 'no chest' }
      return { stacks: b.stacks.map(s => ({ ...s })), free: b.slots - b.stacks.length, size: b.slots }
    },
    fetch: async (pos, name, n) => { w.calls.push(['fetch', name, n, k(pos)]); const got = takeOut(w.chests.get(k(pos)), name, n); add(name, got); return got },
    store: async (pos, name, n) => {
      w.calls.push(['store', name, n, k(pos)])
      const m = put(w.chests.get(k(pos)), name, Math.min(n, w.bag[name] || 0)); add(name, -m)
      if (w.onStore) w.onStore(pos, name)
      return m
    },
    place: async () => { w.calls.push(['place']); return false },
    attack: () => { w.calls.push(['attack']) }
  }
  // mobs die in the farm: their drops go through the hopper into the collector
  w.mobs = (drops) => { w.t += 60000; for (const [n, c] of Object.entries(drops)) w.dropped[n] = (w.dropped[n] || 0) + put(dbl, n, c) }
  // a person at the collector
  w.handPut = (n, c) => { w.handIn[n] = (w.handIn[n] || 0) + put(dbl, n, c) }
  w.handTake = (n, c) => { w.handOut[n] = (w.handOut[n] || 0) + takeOut(dbl, n, c) }
  w.n = (op) => w.calls.filter(c => c[0] === op).length
  w.collector = () => dbl
  w.chest = (p) => w.chests.get(k(p))
  return w
}
const cfg = (o = {}) => ({ ...POS, ...o })
const run = (w, st, o = {}, opts = {}) => runMobDrops(w.io, cfg(o), st, opts)

for (const failure of ['abort', 'unreadable']) test(`no second deposit of personal bones after ${failure}`, async () => {
  const fixture = world({ bag: { bone: 6 } })
  const state = {}
  await run(fixture, state)
  fixture.mobs({ bone: 4 })
  fixture.onStore = () => {
    if (failure === 'abort') throw Object.assign(new Error('cancelled'), { name: 'AbortError' })
    fixture.failRead = () => true
  }
  if (failure === 'abort') await assert.rejects(run(fixture, state), /cancelled/)
  else await run(fixture, state)
  fixture.onStore = fixture.failRead = null
  await run(fixture, state)
  assert.equal(fixture.n('store'), 1)
  assert.equal(fixture.bag.bone, 6)
  assert.equal(state.events.unverified.bone, 4)
  assert.equal(state.credited.bone || 0, 0)
})

test('config: needs a collector and one sorting rule; a sorting chest may not be the collector; kinds by plain words', () => {
  assert.match(configGap(normalizeConfig({})), /mob drops collector/)
  assert.match(configGap(normalizeConfig({ collectors: [C] })), /mob drops store bone/)
  assert.match(configGap(normalizeConfig({ collectors: [C], routes: { bone: C } })), /is the collection chest/)
  assert.equal(configGap(normalizeConfig(POS)), null)
  assert.deepEqual(normalizeConfig({ ...POS, routes: { bone: BONES, cobblestone: OTHER } }).routes, { bone: BONES }, 'only mob drops are sorted')
  assert.deepEqual(['bones', 'arrows', 'spider eyes', 'rotten flesh', 'gunpowder', 'other', 'dirt'].map(kindOf), ['bone', 'arrow', 'spider_eye', 'rotten_flesh', 'gunpowder', 'other', null])
  assert.equal(normalizeConfig({ renewAfter: 1 }).renewAfter, 2, 'one arrival is not renewal')
})

test('ledger: units keep their source from collector to chest; a partial store settles uncredited sources first; trimming never grows a pool', () => {
  const st = {}
  L.commission(st, { bone: 2 })
  st.supplied.pending.bone = 1
  const win = L.observe(st, { bone: 6 }, new Set(['bone']))
  assert.deepEqual(win.bone, { arrived: 4, fresh: 3, fixture: 1, fromEmpty: false })
  L.take(st, 'bone', 6)
  assert.deepEqual(st.bag.bone, { old: 2, fixture: 1, fresh: 3 })
  assert.equal(L.settle(st, 'bone', 4), 1, 'old 2, fixture 1, then 1 fresh')
  // the bag holds 9 bones, 7 of them the bot's own: the job's pool stays 2 (the bug this pins grew it to 9 and credited the bot's own bones)
  assert.equal(L.trimBag(st, 'bone', 9), 2)
  assert.equal(L.trimBag(st, 'bone', 1), 1, 'one vanished: the fresh unit goes first')
  assert.deepEqual(st.bag.bone, { old: 0, fixture: 0, fresh: 1 })
})

test('acceptance: old stock sorted but not credited, repeated mob deliveries sorted and credited, each kind renewable only after two refills', async () => {
  // old stock: 5 bones and 2 arrows in the farm chest, 3 cobblestone someone left there, 10 bones already in the bone chest; 6 bones of the bot's own
  const w = world({ collector: { bone: 5, arrow: 2, cobblestone: 3 }, outputs: { [k(BONES)]: { bone: 10 } }, bag: { bone: 6 } })
  const st = {}
  const r0 = await run(w, st)
  assert.equal(r0.status, 'collected', r0.why)
  assert.deepEqual(st.commissioned.collector, { bone: 5, arrow: 2, cobblestone: 3 })
  assert.deepEqual(st.commissioned.outputs[k(BONES)], { bone: 10 })
  assert.deepEqual([of(w.chest(BONES), 'bone'), of(w.chest(ARROWS), 'arrow')], [15, 2], 'old stock sorted into its chests')
  assert.deepEqual(st.credited, {}, 'nothing credited from old stock')
  assert.equal(of(w.collector(), 'cobblestone'), 3, 'not a mob drop: left where it was')

  // mobs die between collections; each idle run collects once
  w.mobs({ bone: 3, arrow: 4, string: 2 })
  assert.equal((await run(w, st)).status, 'collected')
  assert.equal((await run(w, st)).status, 'waiting', 'nothing new between deaths')
  w.mobs({ bone: 2, arrow: 1 })
  assert.equal((await run(w, st)).status, 'collected')
  w.mobs({ bone: 1 })
  await run(w, st)

  const rep = report(st, cfg())
  const m = rep.measured
  // new deliveries equal what mobs really dropped, kind by kind, and never the old stock or the bot's own
  assert.deepEqual(m.newDeliveries.credited, { bone: w.dropped.bone, arrow: w.dropped.arrow })
  assert.deepEqual(m.newDeliveries.arrived, { bone: 6, arrow: 5, string: 2 })
  assert.deepEqual(m.oldStock.stored, { bone: 5, arrow: 2 })
  assert.deepEqual(m.oldStock.outputs[k(BONES)], { bone: 10 })
  assert.deepEqual(m.unattributed.stored, {})
  assert.deepEqual(m.unattributed.foreignInCollector, { cobblestone: 3 })
  assert.equal(w.bag.bone, 6, 'the bot\'s own bones were never stored')
  assert.deepEqual([of(w.chest(BONES), 'bone'), of(w.chest(ARROWS), 'arrow')], [10 + 5 + 6, 2 + 5], 'each chest gained exactly its kind')
  assert.equal(of(w.chest(BONES), 'arrow') + of(w.chest(ARROWS), 'bone') + of(w.chest(OTHER)), 0, 'nothing in a wrong chest')
  // renewal: bone refilled three times after an empty read, arrow twice; string has no chest, so it is never credited or unlocked
  assert.deepEqual(m.newDeliveries.renewals, { bone: 3, arrow: 2 })
  assert.deepEqual(m.newDeliveries.unlocked.sort(), ['arrow', 'bone'])
  assert.equal(of(w.collector(), 'string'), 2, 'string has no sorting rule: left in the farm chest')
  assert.deepEqual(st.collections.at(-1).unrouted, { string: 2 })
  // the job only reads, takes and stores: it never places, digs or attacks
  assert.equal(w.n('place') + w.n('attack') + w.n('dig'), 0)
  assert.ok(rep.remaining.length >= 3)
  assert.ok(!('credited' in rep.fixture) && !('assumptions' in rep.measured), 'fixture and measured kept apart')
})

test('a renewable kind needs two refills after an empty read: one delivery or a delivery on top of a full chest does not unlock it', async () => {
  const w = world({ collector: { bone: 4 } })
  const st = {}
  await run(w, st)                                   // takes the old 4: the collector is now seen empty
  w.mobs({ bone: 2 })
  await run(w, st)
  assert.deepEqual(report(st).measured.newDeliveries.renewals, { bone: 1 })
  assert.deepEqual(report(st).measured.newDeliveries.unlocked, [], 'one refill is not renewal')
  // the bag fills before the chest is empty: the next arrival lands on top of units the bot left, so it is new but not a renewal
  let room = 30
  const w2 = world({ freeSlots: (w) => w.n('fetch') >= 1 ? room : 30 })
  const st2 = {}
  await run(w2, st2)
  w2.mobs({ bone: 3, arrow: 3 })
  room = 1
  const r = await run(w2, st2)
  assert.equal(r.status, 'bag-full'); assert.ok(KEEP_OPEN.has(r.status))
  assert.equal(of(w2.collector(), 'arrow'), 3, 'arrows left behind')
  assert.deepEqual(report(st2).measured.newDeliveries.renewals, { bone: 1 }, 'arrows arrived after an empty read but were not stored: no renewal yet')
  w2.mobs({ arrow: 2 })
  room = 30
  assert.equal((await run(w2, st2)).status, 'collected')
  assert.equal(st2.credited.arrow, 5, 'all five arrows were new and are credited once stored')
  assert.equal(report(st2).measured.newDeliveries.renewals.arrow, undefined, 'arrivals on top of units left behind are new, not a renewal')
})

test('fixture inputs: bones Walter declares as put in by hand are stored but never credited; the rest of the window is new', async () => {
  const w = world()
  const st = {}
  await run(w, st)
  st.supplied = { declared: { bone: 4 }, pending: { bone: 4 }, matched: {} }      // "mob drops supplied 4 bone"
  w.handPut('bone', 4); w.mobs({ bone: 3 })
  await run(w, st)
  const rep = report(st, cfg())
  assert.deepEqual(rep.fixture.suppliedMatched, { bone: 4 }); assert.deepEqual(rep.fixture.suppliedStored, { bone: 4 })
  assert.deepEqual(rep.fixture.suppliedPending, {})
  assert.deepEqual(rep.measured.newDeliveries.credited, { bone: w.dropped.bone })
  assert.equal(of(w.chest(BONES), 'bone'), 7)
  // a declaration larger than what arrived waits for the next arrivals: it can only lower credit
  st.supplied.declared.bone += 5; st.supplied.pending.bone = 5
  w.mobs({ bone: 2 })
  await run(w, st)
  assert.deepEqual(report(st).fixture.suppliedPending, { bone: 3 })
  assert.equal(st.credited.bone, 3, 'nothing new credited while a declaration is pending')
})

test('what cannot be attributed: a failed read and a collector someone took from make the content unattributed, never credited', async () => {
  // someone takes from the collector while units are left in it: what remains is a mix the job cannot split
  let room = 1
  const w = world({ freeSlots: () => room })
  const st = {}
  w.handPut('bone', 6)                               // before commissioning: old stock
  assert.equal((await run(w, st)).status, 'bag-full') // nothing taken, 6 old bones stay
  assert.equal(of(w.collector(), 'bone'), 6)
  room = 30
  w.handTake('bone', 4); w.mobs({ bone: 3 })         // 2 old + 3 new are there, but the job sees only 5 where it left 6
  await run(w, st)
  const m = report(st).measured
  assert.equal(m.unattributed.disturbances, 1); assert.deepEqual(m.unattributed.removedByOthers, { bone: 1 })
  assert.deepEqual(m.unattributed.stored, { bone: 5 }); assert.deepEqual(m.newDeliveries.credited, {}, 'a disturbed window credits nothing')
  assert.deepEqual(m.oldStock.stored, {})

  // a read-back that fails: the next window cannot tell arrivals from anything else
  const w2 = world()
  const st2 = {}
  await run(w2, st2)
  let fail = 0
  w2.failRead = (pos) => k(pos) === k(C) && fail++ === 1   // the second read of the next run (the read-back) fails
  w2.mobs({ arrow: 2 })
  await run(w2, st2)
  assert.equal(st2.credited.arrow, 2, 'read before the failure: new')
  w2.failRead = null
  w2.mobs({ arrow: 4 })
  await run(w2, st2)
  const m2 = report(st2).measured
  assert.equal(m2.unattributed.gaps, 1)
  assert.deepEqual(m2.unattributed.stored, { arrow: 4 }); assert.equal(st2.credited.arrow, 2, 'after a gap: unattributed, not new')
  assert.equal(m2.newDeliveries.renewals.arrow, 1)
})

test('stores: a part-stored batch settles old stock first; extra units in the output chest are nobody\'s credit; old output stock never moves', async () => {
  // the bone chest has room for 5 more bones only (26 full slots, one stack of 59)
  const w = world({ collector: { bone: 4 }, outputs: { [k(BONES)]: { cobblestone: 26 * 64, bone: 59 } } })
  const st = {}
  // commissioning sees 4 old; before the collection mobs add 3
  const realRead = w.io.readChest
  let once = true
  w.io.readChest = async (pos) => { if (once && st.commissioned && k(pos) === k(C)) { once = false; w.mobs({ bone: 3 }) } return realRead(pos) }
  const r = await run(w, st)
  assert.equal(r.status, 'output-full')
  assert.deepEqual([st.stored.old.bone, st.stored.fresh.bone, L.held(st, 'bone')], [4, 1, 2], '5 stored: the 4 old first, then 1 of the 3 new')
  assert.equal(st.credited.bone, 1)
  assert.equal(of(w.chest(BONES), 'cobblestone'), 26 * 64, 'old output stock untouched')

  // someone drops 2 arrows into the arrow chest while the bot stores there
  const w2 = world()
  const st2 = {}
  await run(w2, st2)
  w2.onStore = (pos, name) => { if (name === 'arrow') { put(w2.chest(ARROWS), 'arrow', 2); w2.onStore = null } }
  w2.mobs({ arrow: 3 })
  await run(w2, st2)
  assert.equal(st2.credited.arrow, 3, 'only what the bot moved is credited')
  assert.deepEqual(report(st2).measured.unattributed.outputExtra, { arrow: 2 })
})

test('an "other" chest takes every drop kind without its own rule; foreign items never leave the collector', async () => {
  const w = world({ collector: { dirt: 2 } })
  const st = {}
  await run(w, st, { routes: { bone: BONES, other: OTHER } })
  w.mobs({ string: 2, gunpowder: 1, bone: 1, rotten_flesh: 3 })
  await run(w, st, { routes: { bone: BONES, other: OTHER } })
  assert.deepEqual([of(w.chest(OTHER), 'string'), of(w.chest(OTHER), 'gunpowder'), of(w.chest(OTHER), 'rotten_flesh'), of(w.chest(OTHER), 'bone')], [2, 1, 3, 0])
  assert.equal(of(w.chest(BONES), 'bone'), 1)
  assert.equal(of(w.collector(), 'dirt'), 2)
  assert.deepEqual(st.credited, { string: 2, gunpowder: 1, bone: 1, rotten_flesh: 3 })
})

test('prerequisites are observed: no hopper on the collector, or no chest there, stops before anything is taken; a farm changed later closes the job', async () => {
  for (const [name, w] of [['no hopper', world({ hopper: false })], ['not a chest', world({ edit: (w) => w.blocks.set(k(C), { name: 'stone' }) })], ['unloaded', world({ edit: (w) => w.blocks.delete(k(C2)) })]]) {
    const st = {}
    const r = await run(w, st)
    assert.equal(r.status, 'prerequisite', name); assert.ok(KEEP_OPEN.has(r.status))
    assert.equal(w.n('fetch') + w.n('store'), 0, name); assert.equal(st.commissioned, undefined)
  }
  const w = world()
  const st = {}
  await run(w, st)
  w.blocks.set(k([C[0], C[1] + 1, C[2]]), { name: 'air' })
  const r = await run(w, st)
  assert.equal(r.status, 'farm-changed'); assert.ok(!KEEP_OPEN.has(r.status))
})

test('a farm that stops delivering goes dry and closes; a stop mid-collection resumes without counting anything twice', async () => {
  const w = world()
  const st = {}
  const seen = []
  for (let i = 0; i < 6; i++) seen.push((await run(w, st)).status)
  assert.deepEqual(seen, ['waiting', 'waiting', 'waiting', 'waiting', 'waiting', 'dry'])
  assert.ok(!KEEP_OPEN.has('dry'))

  // stopped after taking, before storing: the bag's units keep their source and are stored once on resume
  let stops = 0
  const w2 = world({ abortAt: (w) => w.n('fetch') === 2 && w.n('store') === 0 && stops++ === 0 })
  const st2 = {}
  await run(w2, st2)
  w2.mobs({ bone: 2, arrow: 3 })
  await assert.rejects(run(w2, st2), /aborted/)
  assert.deepEqual([L.held(st2, 'bone'), L.held(st2, 'arrow')], [2, 3])
  assert.equal((await run(w2, st2, {}, { resumed: true })).status, 'collected', 'the held units are stored on resume')
  assert.deepEqual(st2.credited, { bone: 2, arrow: 3 })
  assert.deepEqual([of(w2.chest(BONES), 'bone'), of(w2.chest(ARROWS), 'arrow')], [2, 3])
  await run(w2, st2)
  assert.deepEqual(st2.credited, { bone: 2, arrow: 3 }, 'nothing credited twice')
})

// ---------------- the module: off by default, commands, routine ----------------
function fakeApi(files = {}) {
  const os = require('os'), path = require('path'), fs = require('fs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mobdrops-'))
  for (const [f, v] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), JSON.stringify(v))
  const said = [], submitted = [], cancelled = [], cmds = [], routines = []
  const api = {
    bot: { inventory: { emptySlotCount: () => 30 } }, PRIORITY: { FURNACE: 30, FURNACE_IDLE: 9 },
    scheduler: { submit: (x) => { submitted.push(x); return x }, cancel: (key, why) => cancelled.push([key, why]), routine: (r) => routines.push(r) },
    say: (x) => said.push(x), log: () => {}, statePath: (f) => path.join(dir, f), now: () => 1e6,
    commands: { add: (c) => cmds.push(c) }
  }
  return { api, said, submitted, cancelled, cmds, routines }
}

test('module: off by default; set up by chat, reusing the mob farm\'s chest; supplied items declared; stop closes', () => {
  const register = require('../brain/mobdrops')
  const f = fakeApi({ 'mobfarm.json': { chests: [[10, 58, 10]], killSpot: [7, 59, 10] } })
  const h = register(f.api)
  h.start()
  assert.equal(f.submitted.length, 0, 'nothing starts on its own')
  assert.equal(f.routines[0].enabledFn(), false); assert.equal(f.routines[0].idleOnly, true)
  const cmd = f.cmds[0]
  const say = (t) => { assert.ok(cmd.match('W', t), t); cmd.run('W', t, t) }
  assert.ok(!cmd.match('W', 'kill the mobs'), 'other mob talk is not this job\'s')
  say('mob drops start')
  assert.match(f.said.at(-1), /needs setting up first: say "mob drops collector X Y Z"/)
  say('mob drops from farm')
  assert.deepEqual(h.state().config.collectors, [[10, 58, 10]])
  say('mob drops collector 10 58 10 and 11 58 10')
  assert.deepEqual(h.state().config.collectors, [C, C2])
  say('mob drops store bones 6 58 13'); say('mob drops store spider eyes in 8 58 13')
  assert.deepEqual(h.state().config.routes, { bone: BONES, spider_eye: OTHER })
  say('mob drops store dirt 8 58 13')
  assert.match(f.said.at(-1), /I do not sort "dirt"/)
  say('mob drops store bone 10 58 10')
  assert.match(f.said.at(-1), /that is the collection chest/)
  say('mob drops supplied 4 bones')
  assert.deepEqual(h.state().run.supplied, { declared: { bone: 4 }, pending: { bone: 4 }, matched: {} })
  say('mob drops plan')
  assert.match(f.said.at(-1), /bone to 6 58 13, spider_eye to 8 58 13/)
  assert.equal(f.submitted.length, 0, 'a plan changes nothing')
  say('mob drops start')
  assert.equal(f.submitted.length, 1); assert.equal(f.submitted[0].name, 'mobdrops'); assert.equal(f.submitted[0].onUserStop, 'park')
  assert.equal(f.routines[0].enabledFn(), true)
  say('mob drops status')
  assert.match(f.said.at(-1), /^Mob drops open, running: 0 collections; new none; old none; unattributed none/)
  say('mob drops stop')
  assert.equal(h.state().open, false); assert.deepEqual(f.cancelled.at(-1), ['mobdrops', 'cancelled'])
})

test('module: with no mob farm on record "from farm" changes nothing; a new collector is read again as old stock', () => {
  const register = require('../brain/mobdrops')
  const f = fakeApi()
  const h = register(f.api)
  const cmd = f.cmds[0]
  cmd.run('W', 'mob drops from farm', 'mob drops from farm')
  assert.match(f.said.at(-1), /no mob farm chest on record/)
  assert.deepEqual(h.state().config.collectors, [])
  h.state().run.commissioned = { at: 1, collector: {}, outputs: {} }; h.state().run.collObserved = true
  cmd.run('W', 'mob drops collector 1 2 3', 'mob drops collector 1 2 3')
  assert.equal(h.state().run.commissioned, null); assert.equal(h.state().run.collObserved, false)
})

test('through brain/index.js: loads with no routine running and "mob drops status" reaches it', () => {
  const path = require('path'), fs = require('fs'), os = require('os')
  const H = require('./expansion.helpers')
  const attachBrain = require('../brain')
  const r = H.rig()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mobdrops-brain-'))
  const brain = attachBrain({
    bot: r.bot, say: (t) => r.said.push(t), goals: r.bot.goals, tryGoto: r.bot.tryGoto, stopNav() {}, navigateRaw() {}, navActive: () => false, handleCommand: () => false,
    farm: { isBusy: () => false, stop() {}, async harvest() {}, async storeCrops() {} }, excavation: { isRunning: () => false, stop() {} }, routines: { farm: false, lastFarmRun: 0 }, saveRoutines() {},
    jobs: { async bedRoutine() {} }, dir, stateDir: path.join(dir, 'state'), idleAfterMs: 1e9,
    moduleEntries: ['routines', 'ironfarm', 'mobdrops'].map(n => ({ name: n, path: path.join(__dirname, '..', 'brain', n, 'index.js') }))
  })
  try {
    assert.ok(!brain.status().logTail.some(l => /BRAIN_MODULE_ERROR/.test(l)), brain.status().logTail.join(' / '))
    const rt = brain.scheduler.status().routines.find(x => x.name === 'mobdrops')
    assert.equal(rt.enabled, false, 'off by default')
    const route = (t) => { const n = r.said.length; brain.route('OGWO', t, { handleCommand: () => false }); return r.said.slice(n).join(' | ') }
    assert.match(route('mob drops status'), /^Mob drops closed: 0 collections/)
    assert.match(route('mob drops store bone 6 58 13'), /bone goes to 6 58 13/)
    assert.match(route('mob drops from farm'), /no mob farm chest on record/)
    assert.doesNotMatch(route('mob drops store bone 6 58 13'), /crop|harvest/i, 'not the crop farm\'s store phrase')
    assert.doesNotMatch(route('iron farm status'), /Mob drops/)
  } finally { brain.stop() }
})
