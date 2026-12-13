// brain/expansion: the underground room dug in a mock rock world from a stocked C1-shaped chamber: build and verify, hazards, protected things,
// zones, cancellation and restart, budgets, inputs, and loading through brain/index.js. Offline only.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const P = require('../brain/expansion/plan')
const H = require('./expansion.helpers')
const { ROOM, rig, attach, planned, runAll, name, groundItems, digs, places, fakeCtx, waitFor } = H

const inPlan = (r, k) => { const [x, y, z] = k.split(',').map(Number); return P.inVolume(r.state.plan, x, y, z) }
const clean = (r) => {
  assert.deepEqual(r.bot.losViolations, [], 'nothing through walls')
  assert.deepEqual(groundItems(r.bot), [], 'no item piles')
  assert.deepEqual(digs(r.bot).filter(k => !inPlan(r, k)), [], 'nothing dug outside the plan')
  for (const p of places(r.bot)) { assert.equal(p[1], 'torch', 'the only block placed is a torch'); assert.ok(inPlan(r, `${p[2]},${p[3]},${p[4]}`)) }
  assert.equal(new Set(digs(r.bot)).size, digs(r.bot).length, 'no cell dug twice')
}

test('a work zone narrowed while equipping stops the first dig', async () => {
  const rules = {}
  const bench = rig({ rules })
  assert.ok(planned(bench).ok)
  const equip = bench.bot.equip.bind(bench.bot)
  bench.bot.equip = async (...args) => {
    await equip(...args)
    rules.workZone = { x: 0, z: 0, r: 1 }
  }
  await runAll(bench)
  assert.ok(rules.workZone)
  assert.deepEqual(digs(bench.bot), [])
})

test('from the stocked chamber: digs the corridor and a 5x5x3 room, lights it, verifies size, light and the way home, and walks back', async () => {
  const r = rig()
  const d = planned(r)
  assert.ok(d.ok, d.why)
  assert.equal(d.preview.toDig, 3 * 2 + 25 * 3)
  assert.equal(d.preview.hazard, null)
  const res = await runAll(r)
  assert.equal(res.status, 'done')
  const v = r.state.verified
  assert.equal(v.ok, true, JSON.stringify(v))
  assert.deepEqual(v.dims, { width: 5, length: 5, height: 3, corridor: 3 })
  assert.equal(v.open, v.cells); assert.equal(v.floorMissing, 0); assert.equal(v.dark, 0)
  assert.equal(v.walkedHome, true)
  assert.deepEqual([Math.floor(r.bot.entity.position.x), Math.floor(r.bot.entity.position.z)], [2, 2], 'back at the home anchor')
  assert.equal(digs(r.bot).length, 81)
  assert.equal(r.bot.count('cobblestone'), 81, 'every drop picked up')
  assert.equal(r.bot.count('torch'), 15)
  const t = r.state.plan.torches[0]
  assert.equal(name(r.bot, t.x, 60, t.z), 'torch')
  assert.equal(name(r.bot, 5, 62, 2), 'stone', 'the corridor ceiling stays')
  assert.equal(name(r.bot, 12, 63, 4), 'stone', 'the room ceiling stays')
  assert.ok(r.said.some(s => /Underground room done: 5x5, 3 tall, corridor 3 long, 1 torches, every floor cell lit; walked back home \(8 steps\)/.test(s)), r.said.join(' | '))
  clean(r)
  // a second run finds everything done and digs nothing
  const before = digs(r.bot).length
  await runAll(r)
  assert.equal(digs(r.bot).length, before)
})

test('an L corridor to a room off to the side, 4 tall: upper blocks dug from inside the column, all verified and lit', async () => {
  const r = rig()
  const d = planned(r, { x1: 9, y: 60, z1: 8, x2: 11, z2: 10, h: 4 })
  assert.ok(d.ok, d.why)
  assert.equal(d.plan.corridor.length, 8)
  await runAll(r)
  const v = r.state.verified
  assert.equal(v.ok, true, JSON.stringify(v))
  assert.deepEqual(v.dims, { width: 3, length: 3, height: 4, corridor: 8 })
  assert.equal(digs(r.bot).length, 8 * 2 + 9 * 4)
  assert.equal(name(r.bot, 10, 64, 9), 'stone', 'the ceiling stays')
  clean(r)
})

test('hazards: lava behind a wall stops the dig before the block next to it; nothing past it is dug; once it is safe, the job finishes', async () => {
  const r = rig()
  r.bot.setBlock(13, 61, 3, 'lava')                        // just outside the room's east wall
  planned(r)
  await runAll(r)
  assert.deepEqual(r.state.halt.at, [13, 61, 3])
  assert.equal(r.state.halt.why, 'lava next to it')
  assert.ok(!digs(r.bot).includes('12,61,3'), 'the block that walls the lava in stays')
  assert.equal(name(r.bot, 12, 61, 3), 'stone')
  assert.equal(r.state.verified, null)
  assert.ok(r.said.some(s => /stopped the underground room before lava next to it at 13 61 3/.test(s)))
  clean(r)
  r.bot.setBlock(13, 61, 3, 'stone')                       // Walter fills it in
  await runAll(r)
  assert.equal(r.state.halt, null)
  assert.equal(r.state.verified.ok, true)
  clean(r)
})

test('caves and falling blocks: an opening to a cave and gravel overhead each stop the dig before the block that would expose them', async () => {
  const cave = rig()
  cave.bot.setBlock(7, 60, 3, 'air'); cave.bot.setBlock(7, 60, 4, 'air')   // a cave touching the corridor's south wall
  planned(cave)
  await runAll(cave)
  assert.equal(cave.state.halt.why, 'open space beyond the wall (a cave)')
  assert.deepEqual(cave.state.halt.at, [7, 60, 3])
  assert.equal(name(cave.bot, 7, 60, 2), 'stone')
  clean(cave)
  const grav = rig()
  grav.bot.setBlock(10, 63, 1, 'gravel')                   // the room ceiling over one cell is gravel
  planned(grav)
  await runAll(grav)
  assert.equal(grav.state.halt.why, 'falling gravel above it')
  assert.equal(name(grav.bot, 10, 62, 1), 'stone')
  assert.equal(name(grav.bot, 10, 63, 1), 'gravel')
  clean(grav)
  const pocket = rig()
  pocket.bot.setBlock(11, 61, 3, 'air'); pocket.bot.setBlock(11, 62, 3, 'air')   // closed in: part of the room already, adopted
  planned(pocket)
  await runAll(pocket)
  assert.equal(pocket.state.verified.ok, true)
  assert.equal(digs(pocket.bot).length, 81 - 2)
  clean(pocket)
})

test('structures: somebody\'s planks inside the room volume stop it (never dug); a built home chamber\'s brick walls are the door, not a stop', async () => {
  const r = rig()
  r.bot.setBlock(10, 60, 2, 'oak_planks')
  planned(r)
  await runAll(r)
  assert.equal(r.state.halt.why, 'a structure (oak_planks)')
  assert.equal(name(r.bot, 10, 60, 2), 'oak_planks')
  assert.ok(!digs(r.bot).includes('10,60,2'))
  clean(r)
  const bricks = rig({ shell: 'stone_bricks' })
  planned(bricks)
  await runAll(bricks)
  assert.equal(bricks.state.halt.why, 'a structure (stone_bricks)', 'the doorway block itself is a build: a human opens the door')
  assert.deepEqual(bricks.state.halt.at, [5, 60, 2])
  bricks.bot.setBlock(5, 60, 2, 'air'); bricks.bot.setBlock(5, 61, 2, 'air')   // Walter breaks the doorway
  await runAll(bricks)
  assert.equal(bricks.state.verified.ok, true, JSON.stringify(bricks.state.halt))
  assert.equal(name(bricks.bot, 5, 60, 1), 'stone_bricks', 'the walls beside the doorway stay')
  clean(bricks)
})

test('agreed zones and claimed space: a plan crossing noDig, a protected box, the food plot, another job\'s space or outside the work zone is refused', () => {
  const noDig = rig({ rules: { noDig: [{ x: 10, z: 2, r: 1 }] } })
  noDig.engine.setHome(H.HOME)
  assert.match(noDig.engine.define(ROOM).why, /no-dig zone at/)
  const allowed = rig({ rules: { noDig: [{ x: 10, z: 2, r: 1 }], allow: [{ x0: 9, x1: 11, y0: 60, y1: 62, z0: 1, z1: 3, blocks: '^stone$' }] } })
  allowed.engine.setHome(H.HOME)
  assert.equal(allowed.engine.define(ROOM).ok, true)
  const boxed = rig({ config: { protectedBoxes: [{ x0: 12, x1: 12, y0: 60, y1: 60, z0: 4, z1: 4 }] } })
  boxed.engine.setHome(H.HOME)
  assert.match(boxed.engine.define(ROOM).why, /protected box at 12 60 4/)
  const food = rig()
  food.bot._foodplot = { owns: (p) => p.x === 9 && p.z === 0 }
  food.engine.setHome(H.HOME)
  assert.match(food.engine.define(ROOM).why, /claimed by the food plot/)
  assert.equal(food.state.plan, null)
  const ledger = rig()
  ledger.bot._ledger = { spaceAt: (p) => (p.x === 6 ? 'shaft-2' : null), claims: [], claim(o) { this.claims.push(o) } }
  ledger.engine.setHome(H.HOME)
  assert.match(ledger.engine.define(ROOM).why, /claimed by shaft-2/)
  ledger.bot._ledger.spaceAt = (p) => (p.x >= 5 ? 'room-8.60.0' : null)         // our own space is fine
  const ok = ledger.engine.define(ROOM)
  assert.equal(ok.ok, true)
  assert.ok(ledger.bot._ledger.claims.some(c => c.id === 'room-8.60.0' && c.box.y1 === 62), 'the room box is claimed in the ledger')
  const far = rig({ rules: { workZone: { x: 0, z: 0, r: 8 } } })
  far.engine.setHome(H.HOME)
  assert.match(far.engine.define(ROOM).why, /work zone/)
})

test('cancellation: a stop mid-dig keeps every opened cell in the state file; a restarted engine carries on without redoing a cell', async () => {
  const r = rig()
  planned(r)
  let stop = false
  r.bot.onDig = (n) => { if (n === 20) stop = true }
  const ctx = fakeCtx({ checkpoint() { if (stop) { const e = new Error('preempted'); e.name = 'AbortError'; throw e } } })
  await assert.rejects(r.engine.run(ctx, { manual: true }), { name: 'AbortError' })
  r.bot.onDig = null
  const saved = JSON.parse(fs.readFileSync(r.file, 'utf8'))
  assert.equal(saved.opened.length, 20)
  assert.equal(digs(r.bot).length, 20)
  const again = attach(r.bot, { dir: r.dir })
  await runAll(again)
  assert.equal(again.state.verified.ok, true)
  assert.equal(digs(r.bot).length, 81)
  clean(again)
  // abort() from the scheduler: stops navigation and digging, the run ends with AbortError at the next step
  const s = rig()
  planned(s)
  s.bot.onDig = (n) => { if (n === 5) s.engine.abort() }
  await assert.rejects(s.engine.run(fakeCtx(), { manual: true }), { name: 'AbortError' })
  assert.equal(digs(s.bot).length, 5)
  assert.ok(s.bot.actions.some(a => a[0] === 'stopDigging'))
})

test('bounded: each run stops at its action budget and asks to continue; danger pauses with a retry and digs nothing', async () => {
  const r = rig({ config: { maxActionsPerRun: 10, maxContinues: 3 } })
  planned(r)
  const ctx = fakeCtx()
  const first = await r.engine.run(ctx, { manual: true })
  assert.equal(first.status, 'retry')
  assert.equal(digs(r.bot).length + places(r.bot).length, 10, 'ten world actions: digs and the torch')
  for (let i = 0; i < 3; i++) await r.engine.run(ctx, { manual: true })
  assert.ok(r.said.some(s => /Pausing the underground room: that was a long stretch/.test(s)))
  assert.equal(digs(r.bot).length + places(r.bot).length, 40)
  const z = rig()
  planned(z)
  z.bot.entities[999] = { id: 999, name: 'zombie', position: z.bot.entity.position.offset(2, 0, 0) }
  const res = await z.engine.run(fakeCtx(), { manual: true })
  assert.equal(res.status, 'retry')
  assert.equal(digs(z.bot).length, 0)
})

test('inputs: no pickaxe, too few torches or a full bag stop it with one line saying what it needs; nothing is dropped', async () => {
  const noPick = rig({ inv: { torch: 16 } })
  planned(noPick)
  await runAll(noPick)
  assert.ok(noPick.said.some(s => /needs a pickaxe/.test(s)))
  assert.equal(digs(noPick.bot).length, 0)
  const dark = rig({ inv: { stone_pickaxe: 1 } })
  planned(dark)
  await runAll(dark)
  assert.ok(dark.said.some(s => /needs 1 torches \(I have 0\)/.test(s)))
  assert.equal(digs(dark.bot).length, 0, 'never dig what cannot be lit')
  const full = rig()
  for (let i = 0; i < 33; i++) full.bot.give('oak_log', 64)            // 35 of 36 slots used
  planned(full)
  await runAll(full)
  assert.ok(full.said.some(s => /needs free bag space/.test(s)))
  assert.deepEqual(groundItems(full.bot), [])
})

test('through brain/index.js: opt-in only (no routine, nothing runs by itself), phrases reach it past the excavation module, stop cancels', async () => {
  const attachBrain = require('../brain')
  const r = rig()
  const brain = attachBrain({
    bot: r.bot, say: (t) => r.said.push(t), goals: r.bot.goals, tryGoto: r.bot.tryGoto, stopNav() {}, navigateRaw() {}, navActive: () => false, handleCommand: () => false,
    farm: { isBusy: () => false, stop() {}, async harvest() {}, async storeCrops() {} }, excavation: { isRunning: () => false, stop() {} }, routines: { farm: false, lastFarmRun: 0 }, saveRoutines() {},
    jobs: { async bedRoutine() {} }, dir: r.dir, stateDir: path.join(r.dir, 'state'), idleAfterMs: 30,
    moduleEntries: ['excavation', 'expansion', 'routines'].map(n => ({ name: n, path: path.join(__dirname, '..', 'brain', n, 'index.js') }))
  })
  const route = (t) => brain.route('OGWO', t, { handleCommand: () => false })
  const cfg = require('../brain/expansion/config.json'), savedCfg = { ...cfg }
  Object.assign(cfg, { dropWaitMs: 0 })             // the module reads the shared config object: no waits for drops in the test
  try {
    assert.ok(!brain.status().logTail.some(l => /BRAIN_MODULE_ERROR/.test(l)))
    assert.ok(!brain.scheduler.status().routines.some(x => x.name === 'expansion'), 'no routine: it never starts by itself')
    route('underground room status')
    assert.ok(r.said.some(t => /No underground home set/.test(t)))
    route('underground home from 0 60 0 to 4 62 4')
    assert.ok(r.said.some(t => /Home chamber set: 0,60,0 to 4,62,4/.test(t)), r.said.join(' | '))
    route('underground room from 8 60 0 to 12 4 height 3')
    assert.ok(r.said.some(t => /Underground room planned: 5x5, 3 tall, corridor 3 from 4 60 2, 1 torches/.test(t)), r.said.join(' | '))
    await new Promise(res => setTimeout(res, 200))
    assert.equal(digs(r.bot).length, 0, 'planning digs nothing')
    route('underground room plan')
    assert.ok(r.said.some(t => /81 blocks to dig/.test(t)))
    route('please dig the underground room')
    try { await waitFor(() => digs(r.bot).length >= 81 && brain.scheduler.idle() && r.said.some(t => /Underground room done/.test(t)), 15000) } catch (e) { throw new Error(e.message + ' digs=' + digs(r.bot).length + ' said=' + r.said.join(' | ') + ' log=' + brain.status().logTail.slice(-8).join(' / ')) }
    const s = brain.status().modules ? brain.status().modules.expansion : null
    assert.ok(fs.existsSync(path.join(r.dir, 'state', 'expansion-state.json')))
    const st = JSON.parse(fs.readFileSync(path.join(r.dir, 'state', 'expansion-state.json'), 'utf8'))
    assert.equal(st.verified && st.verified.ok, true, JSON.stringify(st.lastResult) + ' ' + JSON.stringify(s))
    route('how is the underground room')
    assert.ok(r.said.some(t => /81\/81 cells open, 1\/1 torches.*all good/.test(t)), r.said.slice(-3).join(' | '))
    route('stop the underground room')
    assert.ok(r.said.some(t => /stopped digging the underground room/.test(t)))
    assert.ok(!r.said.some(t => /excavat/i.test(t)), 'the excavation module did not take any of it')
  } finally { Object.assign(cfg, savedCfg); brain.stop() }
})
