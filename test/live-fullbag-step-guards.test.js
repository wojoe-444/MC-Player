'use strict'
// Live LAN 62616 (Wave 11C, Europe22k): OzoGo444's bag was full (36 of 36 slots, 0 free) and four autopilot steps thrashed.
//   - stone-tools put its portable crafting table down (one slot free), crafted the stone pickaxe into that very slot, and S.reclaim broke the
//     table and could not pick it up: the table stayed on the ground. The next run asked for a new table ('missing-ingredient: need log 1,
//     have 0') and the step ping-ponged with coal, which failed at once ('precondition no-room: the bag is full', 4 times in a row at 04:06:22Z).
//   - wood-stock fired 3 times in 8 min and failed in 0 ms each time ('no free slot for a log (0 free)'); the wood step had the same gap.
//   - the wood step's fallback walk (ensureWoodForTools, brain/autopilot/goals.js) aimed at the nearest log, which from a hillside is the top
//     of a valley tree: the bug wood-stock had before #806.
//
// Part 1 drives the real goals.js and plan.js steps and picker on a made-up 36-slot bag (stacks of 64, tools one a slot). The craft is a model
// of the S.craft wrapper in brain/autopilot/skills.js (a table in the bag and none in reach: put it down, craft, take it back, which needs a
// free slot), so a run shows whether the table is left on the ground.
// Part 2 drives the wood step (ensureWoodForTools) on the REAL mineflayer-pathfinder, prismarine-physics, the Navigator and the real
// autopilot skills (S.goto, S.chopTree, S.seen sight) over test/reach.helpers.js; every walk is plain and asserted so.
// NOT modelled: the real S.craft over a real 36-slot window (Part 1 models its slot accounting), item entities (drops go straight to the
// bag in Part 2), leaves, chunk loading, live latency.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')

function tmpRegistry(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const previous = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  t.after(() => {
    if (previous === undefined) delete process.env.BOT_REGISTRY
    else process.env.BOT_REGISTRY = previous
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

// ================================================================ Part 1: the bag-room guards ================================================================

const SLOTS = 36
const UNSTACKABLE = /_(pickaxe|axe|sword|shovel|hoe)$|^furnace$/      // (a furnace stacks in the game; one a slot here errs toward less room)
const FILLER = 'flint'                                               // fills the rest of a full bag; no step wants it

// a 36-slot bag: `contents` item -> count (split into stacks of 64, tools one a slot), and filler stacks so exactly `free` slots stay empty
function makeBag(contents, free) {
  const stacks = []
  const add = (name, count) => {
    while (count > 0) {
      const room = UNSTACKABLE.test(name) ? 1 : 64
      const top = stacks.find(s => s.name === name && s.count < room)
      if (top) { const n = Math.min(room - top.count, count); top.count += n; count -= n; continue }
      const n = Math.min(room, count); stacks.push({ name, count: n }); count -= n
    }
  }
  for (const [name, count] of Object.entries(contents)) add(name, count)
  const fill = SLOTS - free - stacks.length
  assert.ok(fill >= 0, `the contents take ${stacks.length} slots: no room for ${free} free`)
  for (let i = 0; i < fill; i++) stacks.push({ name: FILLER, count: 64 })
  const bag = {
    stacks,
    free: () => SLOTS - stacks.filter(s => s.count > 0).length,
    count: (what) => stacks.filter(s => s.count > 0 && (what instanceof RegExp ? what.test(s.name) : s.name === what)).reduce((n, s) => n + s.count, 0),
    // put items in: into a partial stack of the same item first, then a free slot; what has no room is not taken (returns false)
    put(name, count = 1) {
      const room = UNSTACKABLE.test(name) ? 1 : 64
      for (const s of stacks) if (s.name === name && s.count > 0 && s.count < room && count > 0) { const n = Math.min(room - s.count, count); s.count += n; count -= n }
      while (count > 0) { if (bag.free() <= 0) return false; const n = Math.min(room, count); stacks.push({ name, count: n }); count -= n }
      return true
    },
    take(name, count = 1) {
      for (const s of stacks) if (s.name === name && s.count > 0 && count > 0) { const n = Math.min(s.count, count); s.count -= n; count -= n }
      for (let i = stacks.length - 1; i >= 0; i--) if (stacks[i].count <= 0) stacks.splice(i, 1)
      return count === 0
    },
  }
  return bag
}

// the real goals.js (and with plan: true plan.js) over a mock S reading the bag; `tableKnown`: a crafting table stands within 48 (not in reach)
function rig(t, { contents, free, tableKnown = false, plan = false, farm = null, home = null, crafts = null } = {}) {
  const dir = tmpRegistry(t, 'fullbag-13c-')
  const bag = makeBag(contents, free)
  const bot = new EventEmitter()
  bot.entity = { position: new Vec3(0.5, 64, 0.5), onGround: true, yaw: 0 }
  bot.time = { day: 3, timeOfDay: 6000 }
  bot.health = 20; bot.food = 20; bot.username = 'fixer-test'; bot.entities = {}
  bot.inventory = { items: () => bag.stacks.filter(s => s.count > 0) }
  bot.registry = { blocksArray: [], blocksByName: {}, blocksByStateId: {} }
  bot.world = { getBlockStateId: () => null }; bot.blockAt = () => null; bot.findBlocks = () => []
  const order = { wooden: 1, golden: 1, stone: 2, iron: 3, diamond: 4, netherite: 5 }
  const ground = []                                                   // what a craft left on the ground (a table it could not take back)
  const made = []
  const base = {
    bot,
    v: (x, y, z) => new Vec3(x, y, z), flo: (p) => new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)),
    dist: (p) => bot.entity.position.distanceTo(p),
    items: () => bag.stacks.filter(s => s.count > 0), count: (w) => bag.count(w), has: (n, k = 1) => bag.count(n) >= k,
    logs: () => bag.count(/_(log|stem|hyphae|wood)$/), planks: () => bag.count(/_planks$/), freeSlots: () => bag.free(),
    toolTier: (kind) => { let best = 0; for (const it of bag.stacks) { const m = new RegExp(`^(\\w+)_${kind}$`).exec(it.name); if (m && it.count > 0 && order[m[1]] > best) best = order[m[1]] } return best },
    knownTable: () => (tableKnown ? { position: new Vec3(20, 64, 20), name: 'crafting_table' } : null),
    tableNear: () => null, furnaceNear: () => null,
    // the S.craft wrapper (skills.js): with a table in the bag and none in reach, put it down, craft, then take it back (S.reclaim); the
    // block it breaks is only picked up into a free slot or onto a partial stack of tables
    craft: crafts || (async (name, n = 1) => {
      let placed = false
      if (name !== 'crafting_table' && bag.count('crafting_table') && !tableKnown) { bag.take('crafting_table', 1); placed = true }
      if (!placed && !tableKnown && name !== 'furnace' && !/^wooden_/.test(name) && !bag.count('crafting_table')) return false
      const cost = { stone_pickaxe: { cobblestone: 3, stick: 2 }, stone_axe: { cobblestone: 3, stick: 2 }, stone_sword: { cobblestone: 2, stick: 1 },
        wooden_pickaxe: { oak_planks: 3, stick: 2 }, wooden_axe: { oak_planks: 3, stick: 2 }, wooden_sword: { oak_planks: 2, stick: 1 }, furnace: { cobblestone: 8 } }[name] || {}
      let ok = Object.entries(cost).every(([k, c]) => bag.count(k) >= c)
      if (ok) { for (const [k, c] of Object.entries(cost)) bag.take(k, c); ok = bag.put(name, n); if (ok) made.push(name); else ground.push(name) }
      if (placed && !bag.put('crafting_table', 1)) ground.push('crafting_table')
      return ok
    }),
    foodPoints: () => 40, rawFood: () => 0, isNight: () => false, skyVisible: () => true, inZone: () => true,
    check() {}, wait: async () => {}, say() {}, aborted: () => false, isAbort: () => false, stepDeadline: 0,
    chopTree: async () => 0, goto: async () => ({ ok: false, err: 'noPath' }), block: () => null, pickup: async () => 0, skipCoal: false,
  }
  const S = new Proxy(base, { get: (tg, k) => (k in tg ? tg[k] : () => 0) })
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  if (farm) api.treefarm = { farm: { has: () => true, harvest: async () => ({ ok: true, logs: farm.logs || 0 }) }, naturalPolicy: () => farm.policy }
  const G = require('../brain/autopilot/goals')(S, {}, api, () => {})
  t.after(() => { try { G.dispose && G.dispose() } catch {} })
  G.state.home = home
  if (plan) {
    const intervals = [], realInterval = global.setInterval
    global.setInterval = (fn, ms) => { const h = { fn, ms, unref() { return h }, ref() { return h }, hasRef: () => false }; intervals.push(h); return h }
    try { require('../brain/autopilot/plan')(G, S, {}, api, () => {}) } finally { global.setInterval = realInterval }
  }
  const step = (id) => { const s = G.steps.find(x => x.id === id); assert.ok(s, 'step ' + id + ' exists'); return s }
  // every step the picker would run, in order (each picked one set aside): the ping-pong shows as both steps in this list
  const due = () => { const seen = new Set(), out = []; for (let i = 0; i < 40; i++) { const s = G.pickPlain({ exclude: seen }); if (!s) break; out.push(s.id); seen.add(s.id) } return out }
  return { G, S, bag, step, due, ground, made }
}

// OzoGo444 at 04:06Z: 253 cobblestone, no log, a wooden pickaxe, no home, 0 of 36 slots free. stoneForTools passed (sticks in the bag
// and the table: in the bag before the craft, on the ground within 48 after it).
const LIVE = { cobblestone: 253, wooden_pickaxe: 1, stick: 5, crafting_table: 1 }
const GUARDED = ['stone-tools', 'wooden-tools', 'furnace', 'coal', 'wood', 'wood-stock']

test('live state, 0 of 36 free: no guarded step is due, so coal and stone-tools do not ping-pong', t => {
  for (const tableKnown of [false, true]) {
    const contents = tableKnown ? { ...LIVE, crafting_table: 0 } : LIVE
    const r = rig(t, { contents, free: 0, tableKnown, plan: true })
    assert.equal(r.bag.free(), 0)
    assert.equal(r.bag.count('cobblestone'), 253)
    for (const id of ['stone-tools', 'furnace', 'coal']) assert.equal(r.step(id).need(), false, `${id} is due with 0 free slots (table ${tableKnown ? 'on the ground nearby' : 'in the bag'})`)
    const order = r.due()
    t.diagnostic(JSON.stringify({ tableKnown, order }))
    for (const id of GUARDED) assert.ok(!order.includes(id), `the picker would run ${id} with a full bag: ${order.join(', ')}`)
  }
})

test('control: the same bag with one slot freed (bag compaction): stone-tools, furnace and coal are due again at once', t => {
  for (const tableKnown of [false, true]) {
    const contents = tableKnown ? { ...LIVE, crafting_table: 0 } : LIVE
    const r = rig(t, { contents, free: 1, tableKnown })
    for (const id of ['stone-tools', 'furnace', 'coal']) assert.equal(r.step(id).need(), true, `${id} is not due with a free slot (table ${tableKnown ? 'known' : 'in the bag'})`)
    assert.equal(r.G.pick()?.id, 'stone-tools', 'the picker runs stone-tools first')
  }
})

test('stone-tools with the table in the bag and 0 free (the base code ran it): the table is not left on the ground', async t => {
  const r = rig(t, { contents: LIVE, free: 0 })
  const s = r.step('stone-tools')
  if (s.need()) await s.run()
  assert.deepEqual(r.ground, [], 'a craft left ' + r.ground.join(', ') + ' on the ground')
  assert.equal(r.bag.count('crafting_table'), 1, 'the portable table is still in the bag')
})

test('stone-tools with one free slot makes the pickaxe, takes the table back, and stops before a craft that would strand it', async t => {
  const r = rig(t, { contents: LIVE, free: 1 })
  const s = r.step('stone-tools')
  assert.equal(s.need(), true)
  const ok = await s.run()
  t.diagnostic(JSON.stringify({ ok, made: r.made, ground: r.ground, why: r.G.stepWhy, free: r.bag.free() }))
  assert.deepEqual(r.made, ['stone_pickaxe'], 'one tool fits: ' + JSON.stringify(r.made))
  assert.deepEqual(r.ground, [], 'a craft left ' + r.ground.join(', ') + ' on the ground')
  assert.equal(r.bag.count('crafting_table'), 1, 'the portable table is back in the bag')
  assert.equal(ok, false, 'the axe and sword were not made: a failed run cools the step')
  assert.match(r.G.stepWhy || '', /bag room: stone axe, stone sword/, 'the run says why: ' + r.G.stepWhy)
  assert.equal(s.need(), false, 'with the bag full again the step is not due')
})

test('control: stone-tools with three free slots makes all three stone tools and keeps the table', async t => {
  const r = rig(t, { contents: LIVE, free: 3 })
  assert.equal(await r.step('stone-tools').run(), true)
  assert.deepEqual(r.made, ['stone_pickaxe', 'stone_axe', 'stone_sword'])
  assert.deepEqual(r.ground, [])
  assert.equal(r.bag.count('crafting_table'), 1)
})

test('stone-tools that must make its sticks first needs a slot for them too: due at 2 free, not at 1', t => {
  const contents = { cobblestone: 253, wooden_pickaxe: 1, oak_planks: 6, crafting_table: 1 }
  assert.equal(rig(t, { contents, free: 1 }).step('stone-tools').need(), false, 'one slot: the sticks fill it and the pickaxe has none')
  assert.equal(rig(t, { contents, free: 2 }).step('stone-tools').need(), true, 'two slots: sticks and the pickaxe')
})

test('stone-tools that must make a new table and its sticks needs three slots', t => {
  const contents = { cobblestone: 253, wooden_pickaxe: 1, oak_planks: 6 }
  assert.equal(rig(t, { contents, free: 2 }).step('stone-tools').need(), false, 'two slots: the new table, the sticks and the pickaxe take three')
  assert.equal(rig(t, { contents, free: 3 }).step('stone-tools').need(), true)
})

test('wooden-tools is not due with a full bag and is due with one slot (table, planks and sticks in the bag)', t => {
  const contents = { cobblestone: 64, wooden_pickaxe: 1, oak_planks: 8, stick: 4, crafting_table: 1 }
  assert.equal(rig(t, { contents, free: 0 }).step('wooden-tools').need(), false)
  assert.equal(rig(t, { contents, free: 1 }).step('wooden-tools').need(), true)
})

test('wooden-tools cut from logs (no planks, no sticks in the bag) needs a slot for the tool, the sticks and the planks left over', t => {
  const contents = { oak_log: 3, crafting_table: 1 }
  assert.equal(rig(t, { contents, free: 2 }).step('wooden-tools').need(), false)
  assert.equal(rig(t, { contents, free: 3 }).step('wooden-tools').need(), true)
})

test('wooden-tools with one free slot makes the axe and stops before the sword would strand the table', async t => {
  const r = rig(t, { contents: { cobblestone: 64, wooden_pickaxe: 1, oak_planks: 8, stick: 4, crafting_table: 1 }, free: 1 })
  const ok = await r.step('wooden-tools').run()
  t.diagnostic(JSON.stringify({ ok, made: r.made, ground: r.ground, why: r.G.stepWhy }))
  assert.deepEqual(r.made, ['wooden_axe'])
  assert.deepEqual(r.ground, [], 'a craft left ' + r.ground.join(', ') + ' on the ground')
  assert.equal(r.bag.count('crafting_table'), 1)
  assert.match(r.G.stepWhy || '', /wooden sword \(no bag room/, r.G.stepWhy)
})

test('furnace: not due with a full bag, due with one slot', t => {
  assert.equal(rig(t, { contents: LIVE, free: 0 }).step('furnace').need(), false)
  assert.equal(rig(t, { contents: LIVE, free: 1 }).step('furnace').need(), true)
})

test('coal is still due with 0 free slots when the bag holds a partial stack of coal (3 < 64): more coal stacks onto it', t => {
  const r = rig(t, { contents: { ...LIVE, coal: 3 }, free: 0 })
  assert.equal(r.step('coal').need(), true, 'coal stacks onto the 3 in the bag')
  const c = rig(t, { contents: { ...LIVE, charcoal: 3 }, free: 0 })
  assert.equal(c.step('coal').need(), false, 'charcoal does not take coal: no room for the ore\'s drop')
})

test('wood (no pickaxe yet): not due with a full bag, due with a free slot', t => {
  const contents = { cobblestone: 20 }
  assert.equal(rig(t, { contents, free: 0 }).step('wood').need(), false)
  assert.equal(rig(t, { contents, free: 2 }).step('wood').need(), true)
})

test('wood-stock: not due with a full bag, due with free slots, and due with a full bag when the grown tree farm is to be harvested', t => {
  const contents = { cobblestone: 64, stone_pickaxe: 1 }
  assert.equal(rig(t, { contents, free: 0, plan: true, home: [0, 64, 0] }).step('wood-stock').need(), false)
  assert.equal(rig(t, { contents, free: 2, plan: true, home: [0, 64, 0] }).step('wood-stock').need(), true)
  const farm = { logs: 4, policy: { natural: false, why: 'test: the farm has grown trees' } }
  assert.equal(rig(t, { contents, free: 0, plan: true, home: [0, 64, 0], farm }).step('wood-stock').need(), true,
    'the farm harvest unloads into storage with a full bag (fix-step-wood-stock-full-bag.test.js)')
  const natural = { logs: 0, policy: { natural: true, why: 'test: the farm is empty, natural trees allowed' } }
  assert.equal(rig(t, { contents, free: 0, plan: true, home: [0, 64, 0], farm: natural }).step('wood-stock').need(), false,
    'a farm with nothing grown gives no wood: the run would go to natural trees with no room')
})

// ================================================================ Part 2: the wood step's walk in the real-nav lab ================================================================

const { setup } = require('./reach.helpers')

function installFindBlocks(bot) {
  const scan = bot.findBlocks
  bot.findBlocks = (options = {}) => {
    const point = (options.point || bot.entity.position).floored(), max = options.maxDistance || 16
    const saved = bot.entity.position
    bot.entity.position = point.offset(0.5, 0, 0.5)
    let found
    try { found = scan({ ...options, maxDistance: max + 2, count: 100000 }) } finally { bot.entity.position = saved }
    return found.filter(p => p.distanceTo(point) <= max).sort((a, b) => a.distanceTo(point) - b.distanceTo(point)).slice(0, options.count || 1)
  }
  bot.findBlock = (options) => { const [p] = bot.findBlocks({ ...options, count: 1 }); return p ? bot.blockAt(p) : null }
}

async function woodLab(t, build, { pos = [0.5, 64, 0.5] } = {}) {
  const dir = tmpRegistry(t, 'wood-13c-')
  const r = await setup(build, { pos, items: { stone_axe: 1, bread: 16 }, digTicks: 4 })
  t.after(() => r.close())
  const { bot, nav, sim } = r
  bot.world.getBlockStateId = p => bot.blockAt(p)?.stateId
  bot.clickWindow = async () => {}
  bot._equipWrapped = 4
  bot.inventory.emptySlotCount = () => 30
  installFindBlocks(bot)
  const api = { statePath: f => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) }, nav: { nav, reach: nav.reach, goto: (g, o) => nav.goto(g, o) } }
  const S = require('../brain/autopilot/skills')({ bot, api, log() {} })
  t.after(() => { clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer) })
  const G = require('../brain/autopilot/goals')(S, {}, api, () => {})
  t.after(() => G.dispose?.())
  G.state.home = null
  const step = G.steps.find(s => s.id === 'wood')
  const walks = [], goto = S.goto
  S.goto = async (goal, opts = {}) => {
    const from = sim.cell().toArray(), result = await goto(goal, opts)
    walks.push({ goal: [goal.x, goal.y, goal.z], dig: !!opts.dig, escalate: opts.escalate, ok: result.ok, err: result.err, from, end: sim.cell().toArray() })
    return result
  }
  async function run(maxTicks = 12000) {
    assert.equal(step.need(), true, 'the wood step is due (no pickaxe, no wood, room in the bag)')
    S.stepDeadline = Date.now() + 300000
    let done = false
    const pass = step.run().finally(() => { done = true })
    const ticks = sim.run(() => done, maxTicks)
    await Promise.race([pass, ticks])
    await ticks
    assert.ok(done, 'the wood step did not finish in ' + maxTicks + ' ticks: ' + JSON.stringify({ walks, at: sim.cell().toArray() }))
    return pass
  }
  const plain = () => { for (const w of walks) assert.deepEqual([w.dig, w.escalate], [false, false], 'a plain walk: ' + JSON.stringify(w)) }
  const onlyWood = () => { for (const d of r.log.dug) assert.match(d, /^(stripped_)?[a-z_]+_(log|wood)@/, 'only wood is cut: ' + d) }
  return { ...r, S, G, step, walks, run, plain, onlyWood }
}

const column = (sim, x, z, y0, n, name) => { for (let y = y0; y < y0 + n; y++) sim.set(x, y, z, name) }
const standing = (sim, x, z, y0, n) => Array.from({ length: n }, (_, i) => sim.blockName(x, y0 + i, z)).filter(b => b !== 'air').length

test('wood step from a hillside: the walk goes to the valley oak_wood trunk\'s base, not its top log, arrives, and cuts it', async t => {
  // the hill of the #806 wood-stock test: the bot on a 6-high hill (feet y 70), steps down to the valley at x 6..10, the trunk at x 16
  // (oak_wood y 64..69) behind an 8-high wall at x 13 with a way round. The nearest log to the bot is the trunk's top.
  const r = await woodLab(t, sim => {
    sim.floor(-20, -20, 40, 20, 63)
    sim.fill(-20, 64, -20, 5, 69, 20, 'stone')
    for (let x = 6; x <= 10; x++) sim.fill(x, 64, -20, x, 74 - x - 1, 20, 'stone')
    sim.fill(13, 64, -6, 13, 71, 6, 'stone')
    column(sim, 16, 0, 64, 6, 'oak_wood')
  }, { pos: [0.5, 70, 0.5] })
  const near = r.bot.findBlocks({ matching: [r.bot.registry.blocksByName.oak_wood.id], maxDistance: 64, count: 6 })
  assert.equal(near[0].y, 69, 'the scan lists the top log first (the live case)')
  const ok = await r.run()
  t.diagnostic(JSON.stringify({ walks: r.walks, dug: r.log.dug, why: r.G.stepWhy }))
  assert.equal(ok, true, 'the run got wood: ' + r.G.stepWhy)
  assert.deepEqual(r.walks[0].goal, [16, 64, 0], 'the first walk aims at the trunk base')
  assert.deepEqual(r.walks.filter(w => !w.ok), [], 'no walk ended short of its goal')
  assert.equal(standing(r.sim, 16, 0, 64, 6), 0, 'the valley tree is cut')
  r.plain(); r.onlyWood()
})

test('wood step: one candidate per trunk, so the second walk goes to another tree, not to the top of the walled-in one', async t => {
  // trunk A (oak_log x 11, y 64..70, 7 high) in a closed stone box (no standing cell within 3 of a log), the nearest wood; trunk B
  // (x 20, 5 high) further on. Both hidden from the start by the wall at x 6. The failed walk to A bans the logs within 4 of its base
  // (y 64..68); A's top logs (y 69, 70) stay in the scan, and the base code's second walk went to one of them.
  const r = await woodLab(t, sim => {
    sim.floor(-20, -20, 40, 20, 63)
    sim.fill(6, 64, -10, 6, 69, 10, 'stone')
    sim.fill(7, 64, -4, 15, 72, 4, 'stone'); sim.fill(8, 64, -3, 14, 71, 3, 'air')
    column(sim, 11, 0, 64, 7, 'oak_log')
    column(sim, 20, 12, 64, 5, 'oak_log')
  })
  const ok = await r.run(16000)
  t.diagnostic(JSON.stringify({ walks: r.walks, dug: r.log.dug, why: r.G.stepWhy }))
  assert.equal(r.walks.length, 2, 'two walks: ' + JSON.stringify(r.walks))
  assert.deepEqual(r.walks[0].goal, [11, 64, 0], 'the first walk aims at the walled-in trunk\'s base')
  assert.notDeepEqual([r.walks[1].goal[0], r.walks[1].goal[2]], [11, 0], 'the second walk went back to the same trunk: ' + JSON.stringify(r.walks[1]))
  assert.deepEqual(r.walks[1].goal, [20, 64, 12], 'the second walk aims at the other trunk\'s base')
  assert.equal(ok, true, 'the run got wood: ' + r.G.stepWhy)
  assert.equal(standing(r.sim, 20, 12, 64, 5), 0, 'the other tree is cut')
  r.plain(); r.onlyWood()
})

test('wood step: a trunk banned by an earlier run is not walked to again through its top logs', async t => {
  const r = await woodLab(t, sim => {
    sim.floor(-20, -20, 40, 20, 63)
    sim.fill(6, 64, -10, 6, 69, 10, 'stone')
    column(sim, 12, 0, 64, 7, 'oak_log')
  })
  // what the earlier run's failed walk to the base left: the logs within 4 of the base banned for 30 minutes
  for (let y = 64; y <= 68; y++) r.S.ban(`b12,${y},0`, 30 * 60000)
  const ok = await r.run()
  t.diagnostic(JSON.stringify({ walks: r.walks, why: r.G.stepWhy }))
  assert.deepEqual(r.walks, [], 'a walk went to the banned trunk: ' + JSON.stringify(r.walks))
  assert.equal(ok, false)
})

test('wood step: a trunk on a 4-high ledge: the walk ends beside it short of its goal, and the wood in reach is still cut', async t => {
  // the ledge of the #806 test: a 1x1 dirt pillar (y 64..67) under the trunk (oak_wood y 68..72), behind the wall at x 6
  const r = await woodLab(t, sim => {
    sim.floor(-20, -20, 40, 20, 63)
    sim.fill(6, 64, -10, 6, 69, 10, 'stone')
    sim.fill(16, 64, 0, 16, 67, 0, 'dirt')
    column(sim, 16, 0, 68, 5, 'oak_wood')
  })
  const ok = await r.run()
  t.diagnostic(JSON.stringify({ walks: r.walks, dug: r.log.dug, why: r.G.stepWhy }))
  assert.deepEqual([r.walks[0].goal, r.walks[0].ok], [[16, 68, 0], false], 'the walk to the trunk base did not arrive (the live partial walk)')
  assert.ok(Math.hypot(r.walks[0].end[0] - 16, r.walks[0].end[2] - 0) <= 2, 'it ended beside the trunk: ' + JSON.stringify(r.walks[0]))
  assert.equal(ok, true, 'the run got wood: ' + r.G.stepWhy)
  assert.ok(r.log.dug.some(d => d.startsWith('oak_wood@16,68,0')), 'the lowest log was cut from beside the ledge: ' + JSON.stringify(r.log.dug))
  r.plain(); r.onlyWood()
  assert.ok(!r.log.dug.some(d => d.startsWith('dirt')), 'the ledge is not dug')
})
