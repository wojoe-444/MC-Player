// brain/ironfarm (issue #735, CIV-20): the kill-and-collect floor of an iron golem farm, built and operated in a mock world. Offline only.
// Fixture assumptions (provisional, not evidence): the declared pod and pit exist as listed; a hopper placed on a top face faces down and one
// placed on a side face faces into the clicked block; two chests side by side make one 54-slot chest; a golem that dies on the campfires
// puts its drops into that chest when every floor block is in place (the mock's `golem()`; it is the only source of new iron here).
// Every figure the loop reports is read back from the mock's chests and bag. The mock keeps its own ledger of what golems dropped, so a test
// compares the loop's measured output with what really arrived, apart from the iron the fixture supplied.
const test = require('node:test')
const assert = require('node:assert/strict')
const P = require('../brain/ironfarm/plan')
const { runIronFarm, normalizeConfig, report, KEEP_OPEN } = require('../brain/ironfarm/cycle')

const F = [10, 60, 10]                              // the 2x2 golem floor (campfire layer)
const POS = { floor: F, pod: [10, 66, 4], materials: [6, 58, 13], output: [7, 58, 13] }
const k = (p) => p.join(',')
const MATS = { chest: 2, hopper: 4, campfire: 4 }
const FACING = (face) => face[1] === 1 ? 'down' : face[2] === 1 ? 'north' : face[2] === -1 ? 'south' : face[0] === 1 ? 'west' : 'east'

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
const of = (b, name) => b.stacks.filter(s => !name || s.name === name).reduce((a, s) => a + s.count, 0)

// the world: rock round a walled pit, the floor cells below it open, a materials chest and an output chest
function world({ villagers = 3, materials = MATS, output = {}, bag = {}, edit = null, placeFacing = null, refusePlace = null, abortAt = null } = {}) {
  const blocks = new Map()
  const [x, y, z] = F
  for (let dx = -3; dx <= 4; dx++) for (let dz = -3; dz <= 4; dz++) for (let yy = y - 4; yy <= y + 3; yy++) blocks.set(k([x + dx, yy, z + dz]), { name: 'stone', fullCube: true })
  for (const s of P.steps(F)) blocks.set(k(s.pos), { name: 'air' })
  for (const p of P.pitCells(F).open) blocks.set(k(p), { name: 'air' })
  for (const [dx, dz] of [[0, 1], [1, 1]]) blocks.set(k([x + dx, y - 2, z + dz]), { name: 'air' })   // the access cells in front of the chest
  const w = { blocks, chests: new Map(), bag: { ...bag }, calls: [], dropped: { iron: 0, poppy: 0 }, lost: 0, t: 1000 }
  w.chests.set(k(POS.materials), box(materials)); blocks.set(k(POS.materials), { name: 'chest' })
  w.chests.set(k(POS.output), box(output)); blocks.set(k(POS.output), { name: 'chest' })
  const add = (n, c) => { w.bag[n] = (w.bag[n] || 0) + c; if (w.bag[n] <= 0) delete w.bag[n] }
  // two chests side by side are one double chest: both cells share one 54-slot store
  w.addChest = (pos, contents = {}) => {
    blocks.set(k(pos), { name: 'chest' })
    const nb = [[1, 0, 0], [-1, 0, 0]].map(d => k(P.add(pos, d))).find(n => w.chests.has(n) && blocks.get(n).name === 'chest' && ![k(POS.materials), k(POS.output)].includes(n))
    if (nb) { const b = w.chests.get(nb); b.slots = 54; put(b, 'iron_ingot', contents.iron_ingot || 0); w.chests.set(k(pos), b) } else w.chests.set(k(pos), box(contents))
  }
  if (edit) edit(w)
  w.io = {
    now: () => w.t,
    checkpoint() { if (abortAt && abortAt(w)) { const e = new Error('aborted: user-stop'); e.name = 'AbortError'; throw e } },
    count: (n) => w.bag[n] || 0,
    freeSlots: () => 30,
    blockAt: (pos) => { const b = blocks.get(k(pos)); return b ? { ...b } : null },
    goto: async (pos) => { w.calls.push(['goto', k(pos)]); return true },
    villagers: async () => { w.calls.push(['villagers']); return { seen: villagers } },
    readChest: async (pos) => {
      const b = w.chests.get(k(pos)); if (!b || blocks.get(k(pos)).name !== 'chest') return { error: 'no chest' }
      return { stacks: b.stacks.map(s => ({ ...s })), free: b.slots - b.stacks.length, size: b.slots }
    },
    fetch: async (pos, name, n) => {
      w.calls.push(['fetch', name, n, k(pos)])
      const b = w.chests.get(k(pos)); let got = 0
      for (const s of b.stacks) if (s.name === name && got < n) { const m = Math.min(s.count, n - got); s.count -= m; got += m }
      b.stacks = b.stacks.filter(s => s.count > 0); add(name, got); return got
    },
    store: async (pos, name, n) => { w.calls.push(['store', name, n, k(pos)]); const m = put(w.chests.get(k(pos)), name, Math.min(n, w.bag[name] || 0)); add(name, -m); return m },
    place: async (s) => {
      w.calls.push(['place', s.id])
      if (refusePlace && refusePlace(s)) return false
      if (!w.bag[s.block] || blocks.get(k(s.pos)).name !== 'air') return false
      add(s.block, -1)
      if (s.block === 'chest') w.addChest(s.pos)
      else blocks.set(k(s.pos), { name: s.block, ...(s.block === 'hopper' ? { facing: (placeFacing && placeFacing(s)) || FACING(s.face) } : {}) })
      return true
    }
  }
  // a golem dies on the campfires: its drops reach the chest only through a complete floor (otherwise they are lost)
  w.golem = (iron, poppy = 0) => {
    w.t += 60000
    if (!P.inspect(F, w.io.blockAt).complete) { w.lost += iron; return }
    const b = w.chests.get(k(P.collectors(F)[0]))
    w.dropped.iron += put(b, 'iron_ingot', iron); w.dropped.poppy += put(b, 'poppy', poppy)
  }
  w.n = (op) => w.calls.filter(c => c[0] === op).length
  w.collector = () => w.chests.get(k(P.collectors(F)[0]))
  w.out = () => w.chests.get(k(POS.output))
  w.mats = () => w.chests.get(k(POS.materials))
  return w
}
const cfg = (o = {}) => ({ ...POS, ...o })
const run = (w, st, o = {}, opts = {}) => runIronFarm(w.io, cfg(o), st, opts)

test('plan: a double chest, four hoppers chained into it and four campfires on top, every ref solid ground or an earlier step', () => {
  const steps = P.steps(F)
  assert.deepEqual(P.materials(steps), MATS)
  const seen = new Set()
  for (const s of steps) {
    assert.ok(s.ground || seen.has(k(s.ref)), `${s.id} is placed against ${k(s.ref)}, which is ground or an earlier step`)
    seen.add(k(s.pos))
  }
  // the hopper chain ends in the chest: each hopper faces a chest or another hopper of the plan
  const at = new Map(steps.map(s => [k(s.pos), s]))
  const into = { down: [0, -1, 0], north: [0, 0, -1] }
  for (const s of steps.filter(s => s.block === 'hopper')) {
    const target = at.get(k(P.add(s.pos, into[s.facing])))
    assert.ok(target && ['chest', 'hopper'].includes(target.block), s.id)
  }
  const { open, ring } = P.pitCells(F)
  assert.equal(open.length, 8); assert.equal(ring.length, 16)
  assert.deepEqual(normalizeConfig({ minVillagers: 1, renewAfter: 1 }), { ...normalizeConfig(), minVillagers: 3, renewAfter: 2 })
})

test('acceptance: builds the floor from the stocked chest, then successive golem drops are collected and stored; renewable iron after two refills', async () => {
  // fixture iron the loop must never credit: 10 already in the output chest, 6 of the bot's own in its bag
  const w = world({ output: { iron_ingot: 10 }, bag: { iron_ingot: 6 } })
  const st = {}
  const r = await run(w, st)
  assert.equal(r.status, 'waiting', r.why)
  assert.ok(st.commissioned); assert.equal(st.commissioned.baseline, 0); assert.equal(st.commissioned.villagersSeen, 3)
  assert.equal(st.totals.placed, 10)
  const site = P.inspect(F, w.io.blockAt)
  assert.equal(site.complete, true, JSON.stringify(site.blocked))
  assert.deepEqual(P.steps(F).filter(s => s.facing).map(s => w.blocks.get(k(s.pos)).facing), ['down', 'down', 'north', 'north'])
  assert.equal(of(w.mats()), 0, 'exactly the floor\'s blocks left the materials chest'); assert.deepEqual(st.totals.taken, MATS)
  assert.ok(!w.bag.chest && !w.bag.hopper && !w.bag.campfire, 'nothing supplied left in the bag')
  assert.ok(w.calls.filter(c => c[0] === 'place').every(c => P.steps(F).some(s => s.id === c[1])), 'only plan blocks placed')

  // golems die over time; each idle run collects once
  w.golem(4, 1)
  assert.equal((await run(w, st)).status, 'collected')
  assert.equal((await run(w, st)).status, 'waiting', 'nothing new between golems')
  w.golem(3, 2)
  const r3 = await run(w, st)
  assert.equal(r3.status, 'collected')
  assert.equal(st.renewals.length, 2)
  assert.deepEqual(st.unlocked, { at: st.collections.at(-1).at, renewals: 2, ingots: 7 })

  // measured output = what golems really dropped, and never the fixture's iron
  const m = report(st, cfg()).measured
  assert.equal(w.dropped.iron, 7)
  assert.equal(m.creditedIron, w.dropped.iron); assert.equal(m.storedIron, 7); assert.equal(m.collectedIron, 7); assert.equal(m.poppies, 3)
  assert.equal(of(w.out(), 'iron_ingot'), 10 + 7, 'the output chest gained exactly the new iron')
  assert.equal(w.bag.iron_ingot, 6, 'the bot\'s own iron never stored')
  assert.equal(of(w.collector()), 0, 'the collection chest emptied, poppies too')
  const rep = report(st, cfg())
  assert.equal(rep.fixture.baselineIron, 0); assert.deepEqual(rep.fixture.materialsTaken, MATS); assert.ok(rep.remaining.length >= 3)
  assert.ok(!('creditedIron' in rep.fixture) && !('materialsTaken' in rep.measured), 'supplied and measured kept apart')
  assert.equal(w.n('dig'), 0)
})

test('iron in the collection chest at commissioning is the baseline: moved but never credited, and not a renewal', async () => {
  // Walter built half the floor already and left 5 iron in its chest
  const w = world({ edit: (w) => { w.addChest(P.collectors(F)[0], { iron_ingot: 5 }); w.addChest(P.collectors(F)[1]) } })
  const st = {}
  const r = await run(w, st)
  assert.equal(r.status, 'collected'); assert.match(r.why, /stored 5 iron \(0 new\)/)
  assert.equal(st.commissioned.baseline, 5)
  assert.deepEqual(st.totals.taken, { hopper: 4, campfire: 4 }, 'the chests already there are not taken again')
  assert.equal(of(w.mats(), 'chest'), 2)
  const c0 = st.collections[0]
  assert.deepEqual([c0.taken, c0.credited, c0.stored, c0.storedNew, c0.renewal], [5, 0, 5, 0, false])
  assert.equal(st.totals.credited, 0); assert.equal(of(w.out(), 'iron_ingot'), 5)
  // golems refill the emptied chest: each refill is new iron and a renewal
  w.golem(2)
  await run(w, st)
  const c1 = st.collections.at(-1)
  assert.deepEqual([c1.taken, c1.credited, c1.stored, c1.storedNew, c1.renewal], [2, 2, 2, 2, true])
  assert.equal(st.unlocked, undefined, 'one refill is not renewal yet')
  w.golem(3)
  await run(w, st)
  assert.deepEqual([st.renewals.length, st.unlocked.ingots], [2, 5])
  assert.equal(report(st).measured.creditedIron, w.dropped.iron)
  assert.equal(of(w.out(), 'iron_ingot'), 5 + w.dropped.iron, 'the baseline was stored, and only the dropped iron is credited')
})

test('part of a collection stored: baseline iron counts as stored first, so it is never credited as new', async () => {
  // the output chest has room for 6 more iron only (26 full slots, one stack of 58)
  const w = world({ output: { cobblestone: 26 * 64, iron_ingot: 58 }, edit: (w) => { w.addChest(P.collectors(F)[0], { iron_ingot: 4 }); w.addChest(P.collectors(F)[1]) } })
  const st = {}
  // commissioning sees 4; before the collection a golem adds 3 more
  const realRead = w.io.readChest
  let once = true
  w.io.readChest = async (pos) => { const r = await realRead(pos); if (once && st.commissioned && k(pos) === k(P.collectors(F)[0])) { once = false; w.golem(3); return realRead(pos) } return r }
  const r = await run(w, st)
  assert.equal(r.status, 'output-full')
  const c = st.collections[0]
  assert.deepEqual([c.taken, c.credited, c.stored, c.storedNew], [7, 3, 6, 2], '6 stored: the 4 baseline first, then 2 of the 3 new')
  assert.equal(st.totals.credited, 2)
  assert.deepEqual(st.pool, { base: 0, fresh: 1 })
})

test('declared prerequisites are observed: too few villagers, a gap in the pit wall or a blocked pit stop before anything is taken or placed', async () => {
  for (const [name, w] of [
    ['villagers', world({ villagers: 2 })],
    ['torch', world({ edit: fixture => fixture.blocks.set(k(P.pitCells(F).ring[0]), { name: 'torch', fullCube: false }) })],
    ['gap', world({ edit: (w) => w.blocks.set(k([F[0] - 1, F[1] + 1, F[2]]), { name: 'air' }) })],
    ['blocked', world({ edit: (w) => w.blocks.set(k([F[0], F[1] + 1, F[2]]), { name: 'cobblestone' }) })],
    ['unloaded', world({ edit: (w) => w.blocks.delete(k([F[0] + 2, F[1], F[2]])) })]
  ]) {
    const st = {}
    const r = await run(w, st)
    assert.equal(r.status, 'prerequisite', name)
    assert.ok(KEEP_OPEN.has(r.status), 'the settlement can fix it; the job stays open')
    assert.equal(w.n('fetch') + w.n('place'), 0, name)
    assert.equal(st.commissioned, undefined)
  }
  const r = await run(world({ villagers: 2 }), {})
  assert.match(r.why, /I see 2 villagers near the pod; the farm needs 3/)
})

test('never digs: a block in a floor cell, water, or no ground under the chest stops the build with nothing taken', async () => {
  const [x, y, z] = F
  for (const [name, edit, re] of [
    ['unknown facing', fixture => fixture.blocks.set(k([x, y - 1, z]), { name: 'hopper' }), /hopper-nw faces unknown/],
    ['stone', (w) => w.blocks.set(k([x, y - 1, z + 1]), { name: 'stone' }), /hopper-sw: stone/],
    ['water', (w) => w.blocks.set(k([x + 1, y, z]), { name: 'water' }), /campfire-ne: water/],
    ['ground', (w) => w.blocks.set(k([x + 1, y - 3, z]), { name: 'air' }), /no solid ground/],
    ['facing', (w) => { w.addChest(P.collectors(F)[0]); w.addChest(P.collectors(F)[1]); w.blocks.set(k([x, y - 1, z]), { name: 'hopper', facing: 'east' }) }, /hopper-nw faces east, not down/]
  ]) {
    const w = world({ edit })
    const r = await run(w, {})
    assert.equal(r.status, 'site-blocked', name); assert.match(r.why, re)
    assert.ok(!KEEP_OPEN.has(r.status), 'a person must clear it: the job closes')
    assert.equal(w.n('fetch') + w.n('place'), 0, name)
  }
})

test('materials: a short materials chest takes nothing; the bot\'s own hoppers are never used', async () => {
  const w = world({ materials: { chest: 2, hopper: 4, campfire: 2 }, bag: { hopper: 3, campfire: 5 } })
  const st = {}
  const r = await run(w, st)
  assert.equal(r.status, 'no-materials'); assert.match(r.why, /lacks 2 campfire/)
  assert.ok(KEEP_OPEN.has(r.status))
  assert.equal(w.n('fetch') + w.n('place'), 0)
  // stocked later: the build takes all ten from the chest and leaves the bag's own blocks as they were
  put(w.mats(), 'campfire', 2)
  assert.equal((await run(w, st)).status, 'waiting')
  assert.deepEqual(st.totals.taken, MATS)
  assert.deepEqual([w.bag.hopper, w.bag.campfire], [3, 5])
})

test('a hopper that lands facing the wrong way stops the build; leftover supplied blocks go back to the materials chest', async () => {
  const w = world({ placeFacing: (s) => s.id === 'hopper-sw' ? 'east' : null })
  const st = {}
  const r = await run(w, st)
  assert.equal(r.status, 'wrong-facing'); assert.match(r.why, /hopper-sw faces east, not north/)
  assert.ok(!KEEP_OPEN.has(r.status))
  assert.deepEqual([of(w.mats(), 'hopper'), of(w.mats(), 'campfire')], [1, 4], 'one hopper and four campfires returned')
  assert.ok(!w.bag.hopper && !w.bag.campfire)
  assert.deepEqual(st.totals.returned, { hopper: 1, campfire: 4 })
})

test('a placement that fails twice stops; a stop and restart mid-build finishes without taking materials again', async () => {
  const w = world({ refusePlace: (s) => s.id === 'campfire-se' })
  const r = await run(w, {})
  assert.equal(r.status, 'place-failed')
  assert.equal(w.calls.filter(c => c[0] === 'place' && c[1] === 'campfire-se').length, 2)
  assert.equal(of(w.mats(), 'campfire'), 1, 'the unplaced campfire went back')

  let stops = 0
  const w2 = world({ abortAt: (w) => w.calls.filter(c => c[0] === 'place').length === 5 && stops++ === 0 })
  const st = {}
  await assert.rejects(run(w2, st), /aborted/)
  assert.deepEqual(st.held, { chest: 0, hopper: 1, campfire: 4 })
  assert.equal((await run(w2, st, {}, { resumed: true })).status, 'waiting')
  assert.deepEqual(st.totals.taken, MATS, 'nothing taken twice')
  assert.equal(st.totals.placed, 10)
  assert.equal(w2.n('fetch'), 3)
})

test('operation: a broken floor stops collecting; a full output chest keeps the iron uncredited until it is stored', async () => {
  const w = world({ output: { cobblestone: 27 * 64 } })
  const st = {}
  await run(w, st)
  w.golem(4)
  const r = await run(w, st)
  assert.equal(r.status, 'output-full')
  assert.ok(KEEP_OPEN.has(r.status))
  assert.equal(st.totals.credited, 0, 'not stored, not credited'); assert.equal(w.bag.iron_ingot, 4)
  assert.equal(st.renewals.length, 0)
  w.out().stacks.pop()                              // someone empties a slot
  const r2 = await run(w, st)
  assert.equal(r2.status, 'waiting')
  assert.equal(st.totals.credited, 4, 'stored on the next run and credited then'); assert.equal(of(w.out(), 'iron_ingot'), 4)
  assert.ok(!w.bag.iron_ingot)
  // a campfire goes missing
  w.blocks.set(k([F[0], F[1], F[2]]), { name: 'air' })
  w.golem(3)
  assert.equal(w.lost, 3, 'the mock loses drops through a broken floor')
  const r3 = await run(w, st)
  assert.equal(r3.status, 'floor-broken'); assert.ok(!KEEP_OPEN.has(r3.status))
})

test('a farm that stops producing goes dry and closes; idle runs collect once each', async () => {
  const w = world()
  const st = {}
  await run(w, st)
  const seen = []
  for (let i = 0; i < 5; i++) seen.push((await run(w, st)).status)
  assert.deepEqual(seen, ['waiting', 'waiting', 'waiting', 'waiting', 'dry'], 'the commissioning run was the first empty collection')
  assert.ok(!KEEP_OPEN.has('dry'))
  assert.equal(st.collections.length, 6)
})

// ---------------- the module: off by default, commands, routine ----------------
function fakeApi() {
  const os = require('os'), path = require('path'), fs = require('fs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ironfarm-'))
  const said = [], submitted = [], cancelled = [], cmds = [], routines = []
  let t = 1000000
  const api = {
    bot: { inventory: { emptySlotCount: () => 30 } }, PRIORITY: { FURNACE: 30, FURNACE_IDLE: 9 },
    scheduler: { submit: (x) => { submitted.push(x); return x }, cancel: (key, why) => cancelled.push([key, why]), routine: (r) => routines.push(r) },
    say: (x) => said.push(x), log: () => {}, statePath: (f) => path.join(dir, f), now: () => t,
    commands: { add: (c) => cmds.push(c) }
  }
  return { api, said, submitted, cancelled, cmds, routines, advance: (ms) => { t += ms } }
}

test('module: off by default; positions by chat; start needs all four; plan says what it would place; stop closes', () => {
  const register = require('../brain/ironfarm')
  const f = fakeApi()
  const h = register(f.api)
  h.start()
  assert.equal(f.submitted.length, 0, 'nothing starts on its own')
  assert.equal(f.routines[0].enabledFn(), false, 'no idle collection until Walter starts the job')
  assert.equal(f.routines[0].idleOnly, true)
  const cmd = f.cmds[0]
  const say = (t) => { assert.ok(cmd.match('W', t), t); cmd.run('W', t, t) }
  assert.ok(!cmd.match('W', 'mine some iron'), 'other iron talk is not this job\'s')
  say('iron farm start')
  assert.match(f.said.at(-1), /needs positions first: say "iron farm floor X Y Z"/)
  say('iron farm floor 10 60 10'); say('iron farm pod 10, 66, 4'); say('iron farm materials chest at 6 58 13'); say('iron farm output 7 58 13')
  assert.deepEqual(h.state().config, POS)
  say('iron farm plan')
  assert.match(f.said.at(-1), /2 chest, 4 hopper, 4 campfire/)
  assert.equal(f.submitted.length, 0, 'a plan changes nothing')
  say('iron farm start')
  assert.equal(f.submitted.length, 1); assert.equal(f.submitted[0].name, 'ironfarm'); assert.equal(f.submitted[0].onUserStop, 'park')
  assert.equal(h.state().open, true); assert.equal(f.routines[0].enabledFn(), true)
  say('iron farm status')
  assert.match(f.said.at(-1), /Iron farm open, running: not built, 0 collections, 0 new iron stored, 0 renewals/)
  say('iron farm stop')
  assert.equal(h.state().open, false); assert.deepEqual(f.cancelled.at(-1), ['ironfarm', 'cancelled'])
})

test('live io: placing sneaks against containers, stays in the work zone and needs the ref in reach and view; facing is read from the block', async () => {
  const { Vec3 } = require('vec3')
  const { makeIo } = require('../brain/ironfarm')
  const sneak = [], placed = []
  const blocks = { '10,58,10': { name: 'chest', position: new Vec3(10, 58, 10) }, '10,59,10': { name: 'hopper', position: new Vec3(10, 59, 10), getProperties: () => ({ facing: 'down' }) } }
  let zoneOk = true, visible = true
  const S = {
    inZone: () => zoneOk, block: (v) => blocks[`${v.x},${v.y},${v.z}`] || null, eye: () => new Vec3(11.5, 59.6, 12.5), canSee: () => visible,
    goto: async () => {}, lookAtGoal: () => ({}), isAbort: () => false, closeWindows: () => {}, wait: async () => {},
    placeAgainst: async (ref, face, item) => { placed.push([ref.name, face.y, item, sneak.at(-1)]); return true }
  }
  const bot = { setControlState: (c, on) => { if (c === 'sneak') sneak.push(on) }, inventory: { emptySlotCount: () => 30 }, entities: {} }
  const io = makeIo({ bot, S, ctx: { checkpoint() {} }, api: {} })
  const step = P.steps(F).find(s => s.id === 'hopper-nw')
  assert.equal(await io.place({ ...step, ref: [10, 58, 10], pos: [10, 59, 10] }), true)
  assert.deepEqual(placed[0], ['chest', 1, 'hopper', true]); assert.deepEqual(sneak, [true, false])
  assert.deepEqual(io.blockAt([10, 59, 10]), { name: 'hopper', facing: 'down', fullCube: false })
  visible = false
  assert.equal(await io.place({ ...step, ref: [10, 58, 10], pos: [10, 59, 10] }), false, 'no placing through walls')
  visible = true; zoneOk = false
  assert.equal(await io.place({ ...step, ref: [10, 58, 10], pos: [10, 59, 10] }), false, 'outside the work zone')
  assert.equal(placed.length, 1)
  assert.deepEqual(await io.villagers([0, 0, 0], 16), { seen: 0 })
})

test('through brain/index.js: loads with no routine running, "iron farm status" reaches it past the crop farm, "farm status" stays the crop farm\'s', () => {
  const path = require('path'), fs = require('fs'), os = require('os')
  const H = require('./expansion.helpers')
  const attachBrain = require('../brain')
  const r = H.rig()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ironfarm-brain-'))
  const brain = attachBrain({
    bot: r.bot, say: (t) => r.said.push(t), goals: r.bot.goals, tryGoto: r.bot.tryGoto, stopNav() {}, navigateRaw() {}, navActive: () => false, handleCommand: () => false,
    farm: { isBusy: () => false, stop() {}, async harvest() {}, async storeCrops() {} }, excavation: { isRunning: () => false, stop() {} }, routines: { farm: false, lastFarmRun: 0 }, saveRoutines() {},
    jobs: { async bedRoutine() {} }, dir, stateDir: path.join(dir, 'state'), idleAfterMs: 1e9,
    moduleEntries: ['routines', 'treefarm', 'ironfarm'].map(n => ({ name: n, path: path.join(__dirname, '..', 'brain', n, 'index.js') }))
  })
  try {
    assert.ok(!brain.status().logTail.some(l => /BRAIN_MODULE_ERROR/.test(l)), brain.status().logTail.join(' / '))
    const rt = brain.scheduler.status().routines.find(x => x.name === 'ironfarm')
    assert.equal(rt.enabled, false, 'off by default')
    const route = (t) => { const n = r.said.length; brain.route('OGWO', t, { handleCommand: () => false }); return r.said.slice(n).join(' | ') }
    assert.match(route('iron farm status'), /^Iron farm closed: not built/)
    assert.match(route('iron farm floor 10 60 10'), /Iron farm floor set to 10 60 10/)
    assert.match(route('iron farm plan'), /2 chest, 4 hopper, 4 campfire/)
    assert.doesNotMatch(route('farm status'), /Iron farm/)
  } finally { brain.stop() }
})
