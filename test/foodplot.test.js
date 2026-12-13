// brain/foodplot: offline food cycles in a mock chamber (build, harvest, replant, bank, expand), ownership, cancellation and the opt-in routine.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { Vec3 } = require('vec3')
const H = require('./foodplot.helpers')
const { ZONE, rig, attach, carrotsAt, grow, groundItems, chestCarrots, outsideZone, fakeCtx, waitFor } = H

const run = (r, o = { manual: true }, ctx = fakeCtx()) => r.engine.run(ctx, o)
const name = (bot, x, y, z) => bot.blockAt(new Vec3(x, y, z)).name
const clean = (r) => {
  assert.deepEqual(r.bot.losViolations, [], 'nothing through walls')
  assert.deepEqual(groundItems(r.bot), [], 'no item piles')
  assert.deepEqual(outsideZone(r.bot), [], 'no dig, place, hoe or water outside the plot')
}

test('a raised-bed chamber: builds 8 cells and walls the water in, then harvests, replants, banks only what it made and grows ring by ring', async () => {
  const r = rig()
  assert.ok(r.engine.define(ZONE).ok)
  await run(r)
  assert.equal(carrotsAt(r.bot).length, 8)
  assert.equal(name(r.bot, 4, 60, 4), 'water', 'the source went in once ring 1 walled it in')
  assert.equal(r.bot.count('water_bucket'), 0)
  assert.equal(r.state.ledger.planted, 8)
  assert.equal(chestCarrots(r), 0, 'nothing made yet: nothing banked (the 12 supplied carrots are not surplus)')
  assert.equal(r.bot.count('carrot'), 4)
  const sizes = []
  for (let i = 0; i < 3; i++) { grow(r.bot); await run(r); sizes.push(r.state.active.length) }
  assert.deepEqual(sizes, [16, 24, 32], 'one ring segment per full harvest, each paid for by the plot')
  assert.equal(r.state.expansions, 3)
  const l = r.state.ledger
  assert.equal(l.harvested, (8 + 16 + 24) * 3)
  assert.equal(l.planted, 8 + 16 + 24 + 32, 'every replant and every new cell is spent food')
  const made = l.harvested - l.planted
  assert.equal(made, 64)
  assert.equal(chestCarrots(r), l.deposited)
  assert.equal(l.chestLast - l.chestBaseline, 64, 'the chest really holds the 64 the plot made')
  assert.equal(r.bot.count('carrot') + chestCarrots(r), l.suppliedBag + made, 'supplied stock + net made = everything there is')
  assert.ok(r.bot.count('carrot') >= r.cfg.keepSeeds + r.cfg.expandStep, 'the seeds for the next cycle and ring stay in the bag')
  assert.ok(r.said.some(t => /made \d+ carrots net, so I am growing it to 32 cells/.test(t)))
  clean(r)
})

test('a plot that only gives back its seed banks nothing and does not grow, however many supplied carrots are in the bag', async () => {
  const r = rig({ soil: 'dirt', inv: { carrot: 100, iron_hoe: 1, water_bucket: 1 } })
  r.bot.carrotYield = 1
  r.engine.define(ZONE)
  for (let i = 0; i < 4; i++) { await run(r); grow(r.bot) }
  assert.equal(r.state.target, 8)
  assert.equal(chestCarrots(r), 0)
  assert.equal(r.state.ledger.deposited, 0)
  assert.equal(r.engine.snapshot().produced, 0)
  assert.match(r.state.lastResult.expandWhy, /0 carrots net/)
  clean(r)
})

test('a dirt floor: the hoe makes the beds, no dirt is used; without water it farms dry and says so once', async () => {
  const r = rig({ soil: 'dirt', inv: { carrot: 12, iron_hoe: 1 } })
  r.engine.define(ZONE)
  await run(r); await run(r)
  assert.equal(carrotsAt(r.bot).length, 8)
  assert.ok(!r.bot.actions.some(a => a[0] === 'place' && a[1] === 'dirt'))
  assert.equal(r.bot.actions.filter(a => a[0] === 'till').length, 8)
  assert.equal(r.engine.snapshot().water, 'missing')
  assert.equal(r.said.filter(t => /no water/.test(t)).length, 1)
  clean(r)
  r.bot.give('water_bucket', 1)                       // Walter hands over a bucket: the middle cell's dirt is dug out and the source poured in
  await run(r)
  assert.equal(name(r.bot, 4, 60, 4), 'water')
  assert.equal(r.engine.snapshot().water, 'ok')
  assert.equal(r.bot.count('dirt'), 1, 'the dug dirt was picked up')
  clean(r)
})

test('missing inputs: no hoe or no carrots stops the build and says what it needs once; supplied carrots in the plot chest are fetched', async () => {
  const r = rig({ soil: 'dirt', inv: { iron_hoe: 1 } })
  r.engine.define(ZONE)
  await run(r)
  assert.equal(carrotsAt(r.bot).length, 0)
  assert.equal(r.said.filter(t => /needs carrots/.test(t)).length, 1)
  await run(r)
  assert.equal(r.said.filter(t => /needs carrots/.test(t)).length, 1, 'not repeated')
  r.bot.addChest(...r.chestAt, 27, { carrot: 10, bread: 5 })       // Walter puts the planting stock in the plot chest
  await run(r)
  assert.equal(carrotsAt(r.bot).length, 8)
  assert.equal(r.state.ledger.withdrawn, 8, 'only the carrots it needed')
  assert.equal(r.bot.count('bread'), 0, 'nothing but carrots is taken')
  const n = rig({ soil: 'dirt', inv: { carrot: 12 } })
  n.engine.define(ZONE)
  await run(n)
  assert.ok(n.said.some(t => /needs a hoe/.test(t)))
  assert.equal(carrotsAt(n.bot).length, 0)
})

test('only its own cells: other crops, torches, a stone floor and dark cells are left alone; cells that grew carrots already are adopted', async () => {
  const r = rig({ soil: 'dirt', inv: { carrot: 100, iron_hoe: 1, water_bucket: 1 }, config: { startCells: 80 } })
  r.bot.setBlock(3, 61, 4, 'wheat', { age: 7 })            // Walter's wheat in the plot zone
  r.bot.setBlock(5, 61, 4, 'torch')
  r.bot.setBlock(4, 60, 3, 'stone')
  r.bot.light.set('4,61,5', 3)                             // a dark corner
  r.bot.setBlock(0, 60, 0, 'farmland'); r.bot.setBlock(0, 61, 0, 'carrots', { age: 2 })
  r.engine.define(ZONE)
  await run(r)
  assert.equal(name(r.bot, 3, 61, 4), 'wheat'); assert.equal(name(r.bot, 5, 61, 4), 'torch'); assert.equal(name(r.bot, 4, 60, 3), 'stone'); assert.equal(name(r.bot, 4, 61, 5), 'air')
  assert.ok(r.state.active.includes('0,0'), 'carrots already in the zone are the plot\'s')
  assert.equal(r.state.active.length, 76)
  const c = r.state.lastResult.counts
  assert.equal(c.foreign, 1); assert.equal(c.dark, 1); assert.equal(c.blocked, 2)
  assert.deepEqual(r.bot.actions.filter(a => a[0] === 'dig' && a[1] !== 'carrots'), [['dig', 'dirt', 4, 60, 4]], 'the only other dig: the plot\'s own dirt in the water cell')
  assert.equal(name(r.bot, 4, 60, 4), 'water')
  clean(r)
})

test('plot corners must fit and carrot permission cannot authorize digging the water hole', async () => {
  const restricted = rig({ rules: { workZone: { x: 4, z: 4, r: 5 } } })
  assert.equal(restricted.engine.define(ZONE).ok, false)
  const rules = { noDig: [{ x: 4, z: 4, r: 0.5 }], allow: [{ x0: 0, x1: 8, y0: 60, y1: 61, z0: 0, z1: 8, blocks: '^carrots$' }] }
  const plot = rig({ soil: 'dirt', inv: { carrot: 100, iron_hoe: 1, water_bucket: 1 }, rules })
  assert.equal(plot.engine.define(ZONE).ok, true)
  await run(plot)
  assert.equal(name(plot.bot, 4, 60, 4), 'dirt')
  assert.equal(plot.bot.count('water_bucket'), 1)
})

test('agreed zones: a noDig circle keeps carrots off its cells unless an allow box names carrots; a plot outside the work zone is refused', async () => {
  const rules = { workZone: { x: 0, z: 0, r: 100 }, noDig: [{ x: 0, z: 0, r: 2.5 }] }
  const r = rig({ soil: 'dirt', inv: { carrot: 100, iron_hoe: 1, water_bucket: 1 }, config: { startCells: 80 }, rules })
  r.engine.define(ZONE)
  await run(r)
  const inCircle = carrotsAt(r.bot).filter(c => Math.hypot(c.x, c.z) <= 2.5)
  assert.equal(inCircle.length, 0)
  assert.equal(r.state.lastResult.counts.nodig, 8)
  const ok = rig({ soil: 'dirt', inv: { carrot: 100, iron_hoe: 1, water_bucket: 1 }, config: { startCells: 80 }, rules: { ...rules, allow: [{ x0: 0, x1: 8, y0: 60, y1: 61, z0: 0, z1: 8, blocks: '^carrots$' }] } })
  ok.engine.define(ZONE)
  await run(ok)
  assert.equal(ok.state.lastResult.capped, '160 actions', 'a whole 80-cell plot is more than one run\'s budget')
  await run(ok)
  assert.equal(carrotsAt(ok.bot).length, 80)
  const far = rig({ rules: { workZone: { x: 500, z: 500, r: 50 } } })
  const d = far.engine.define(ZONE)
  assert.equal(d.ok, false); assert.match(d.why, /work zone/)
})

test('stopped between a harvest and the pickup: the spot waits in the state file, a restarted engine picks the carrots up and replants it', async () => {
  const r = rig()
  r.engine.define(ZONE)
  await run(r)
  grow(r.bot)
  let stop = false
  r.bot.onDig = (n) => { if (n === 3) stop = true }
  const ctx = fakeCtx({ checkpoint() { if (stop) { const e = new Error('preempted'); e.name = 'AbortError'; throw e } } })
  await assert.rejects(run(r, { manual: false }, ctx), { name: 'AbortError' })
  r.bot.onDig = null
  const saved = JSON.parse(fs.readFileSync(r.file, 'utf8'))
  assert.equal(saved.pending.length, 1)
  assert.equal(carrotsAt(r.bot).length, 7)
  assert.equal(groundItems(r.bot).length, 1, 'the third plant\'s carrots are still lying there')
  const again = attach(r.bot, { dir: r.dir, chestAt: r.chestAt })           // a restart: new engine, state from the file
  await again.engine.run(fakeCtx(), { manual: false })
  assert.equal(again.state.pending.length, 0)
  assert.equal(carrotsAt(r.bot).length, again.state.active.length)
  assert.ok(again.state.active.length >= 8)
  assert.equal(again.state.ledger.harvested, 8 * 3, 'the carrots picked up late are counted once')
  clean(again)
})

test('bounded: a run stops at its action budget and the next runs carry on; danger pauses it with a retry', async () => {
  const r = rig({ config: { maxActionsPerRun: 10 } })
  r.engine.define(ZONE)
  await run(r)
  assert.ok(r.state.active.length < 8)
  assert.equal(r.state.lastResult.capped, '10 actions')
  assert.ok(r.said.some(t => /More next run/.test(t)))
  for (let i = 0; i < 4 && r.state.active.length < 8; i++) await run(r)
  assert.equal(r.state.active.length, 8)
  assert.equal(carrotsAt(r.bot).length, 8)
  r.bot.entities[999] = { id: 999, name: 'zombie', position: r.bot.entity.position.offset(2, 0, 0) }
  grow(r.bot)
  const res = await run(r)
  assert.equal(res.status, 'retry')
  assert.equal(carrotsAt(r.bot).filter(c => c.age === 7).length, 8, 'nothing harvested with a zombie next to it')
  clean(r)
})

test('unattended: the opt-in routine runs the cycle by itself (quietly), only when there is work, through 6 growth cycles', async () => {
  const { Scheduler, PRIORITY } = require('../brain/scheduler')
  const register = require('../brain/foodplot')
  const r = rig()
  let T = 1e12
  const scheduler = new Scheduler({ graceMs: 300, idleAfterMs: 0, now: () => T })
  const added = []
  const mod = register({ bot: r.bot, scheduler, say: (t) => r.said.push(t), PRIORITY, goals: r.bot.goals, tryGoto: r.bot.tryGoto, safehand: require('../brain/safehand')({ bot: r.bot }), stopNav() {},
    statePath: (f) => path.join(r.dir, f), log() {}, now: () => T, commands: { add: (c) => added.push(c) } })
  const cmd = (n) => added.find(c => c.name === n)
  assert.equal(scheduler.isEnabled('foodplot'), false, 'off by default')
  assert.equal(mod.engine.define(ZONE).ok, true)
  const fast = { dropWaitMs: 0, plantWaitMs: 0, tillWaitMs: 0, waterWaitMs: 0 }
  const cfg = require('../brain/foodplot/config.json'); const savedCfg = { ...cfg }; Object.assign(cfg, fast)   // the module reads the shared config object: fast timings for the test
  try {
    const tick = async () => { scheduler.tick(); await waitFor(() => scheduler.idle(), 8000) }
    await tick()
    assert.equal(mod.state.lastRun, 0, 'enabled off: nothing ran')
    cmd('foodplot-routine-on').run()
    assert.equal(scheduler.isEnabled('foodplot'), true)
    const said0 = r.said.length
    const runs = []
    for (let day = 0; day < 7; day++) {
      T += 11 * 60000
      await tick()
      runs.push(mod.state.lastRun === T)
      T += 11 * 60000
      await tick()                                   // nothing ripe, nothing to build: not due
      assert.notEqual(mod.state.lastRun, T)
      grow(r.bot)
    }
    assert.deepEqual(runs, Array(7).fill(true))
    assert.equal(mod.state.active.length, 56)
    const l = mod.state.ledger
    assert.ok(l.harvested - l.planted > 0)
    assert.equal(r.bot.chestItems(...r.chestAt).carrot, l.deposited)
    assert.ok(l.deposited > 0)
    const talk = r.said.slice(said0)
    assert.ok(talk.every(t => /growing it to/.test(t)), 'idle runs only speak when the plot grows: ' + talk.join(' | '))
    cmd('foodplot-routine-off').run()
    assert.equal(scheduler.isEnabled('foodplot'), false)
  } finally { Object.assign(cfg, savedCfg); mod.stop() }
  clean(r)
})

test('the farm routine leaves the food plot\'s carrots to it; the plot owns only its soil and crop layers', async () => {
  const R = require('./routines.helpers')
  const r = R.rig()
  R.plantCrops(r.bot, R.row('carrots', 7, 4, -1070, 2358))
  r.bot._foodplot = { owns: (p) => p.x <= -1069 && p.z === 2358 }
  r.submitFarm({ manual: true })
  await waitFor(() => r.scheduler.idle() && r.said.some(t => /Harvest done/.test(t)), 8000)
  assert.deepEqual(r.bot.dugAt().sort(), ['-1067,160,2358', '-1068,160,2358'])
  const f = rig()
  f.engine.define(ZONE)
  assert.equal(f.engine.owns({ x: 2, y: 61, z: 2 }), true)
  assert.equal(f.engine.owns({ x: 2, y: 59, z: 2 }), false)
  assert.equal(f.engine.owns({ x: -2, y: 60, z: 4 }), false, 'the chest is not the plot\'s')
})

test('through brain/index.js: loaded before the routines module, its phrases reach it, routine off by default, status in chat', async () => {
  const attachBrain = require('../brain')
  const r = rig()
  const brain = attachBrain({
    bot: r.bot, say: (t) => r.said.push(t), goals: r.bot.goals, tryGoto: r.bot.tryGoto, stopNav() {}, navigateRaw() {}, navActive: () => false, handleCommand: () => false,
    farm: { isBusy: () => false, stop() {}, async harvest() {}, async storeCrops() {} }, excavation: { isRunning: () => false, stop() {} }, routines: { farm: false, lastFarmRun: 0 }, saveRoutines() {},
    jobs: { async bedRoutine() {} }, dir: r.dir, stateDir: path.join(r.dir, 'state'), idleAfterMs: 30,
    moduleEntries: ['foodplot', 'routines'].map(n => ({ name: n, path: path.join(__dirname, '..', 'brain', n, 'index.js') }))
  })
  try {
    assert.equal(brain.scheduler.status().routines.find(x => x.name === 'foodplot').enabled, false)
    assert.ok(!brain.status().logTail.some(l => /BRAIN_MODULE_ERROR/.test(l)))
    brain.route('OGWO', 'food plot status', { handleCommand: () => false })
    assert.ok(r.said.some(t => /No food plot yet/.test(t)))
    brain.route('OGWO', 'food plot from 0 60 0 to 8 8', { handleCommand: () => false })
    assert.ok(r.said.some(t => /Food plot set: 0,60,0 to 8,8/.test(t)), r.said.join(' | '))
    brain.route('OGWO', 'please harvest the food plot', { handleCommand: () => false })
    await waitFor(() => carrotsAt(r.bot).length === 8 && brain.scheduler.idle(), 8000)
    assert.ok(!r.said.some(t => /Harvest done|do not see any ripe crops/.test(t)), 'the farm routine did not take it')
    brain.route('OGWO', 'how is the food plot', { handleCommand: () => false })
    assert.ok(r.said.some(t => /8\/8 cells growing/.test(t)))
    assert.ok(fs.existsSync(path.join(r.dir, 'state', 'foodplot-state.json')))
  } finally { brain.stop() }
})
