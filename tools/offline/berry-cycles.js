'use strict'
// Apply the rejected stop checks only in memory to the same plan as the control.
const test = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { compileFunction } = require('node:vm')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')
const version = '1.21.6'
const registry = require('minecraft-data')(version)
const Item = require('prismarine-item')(version)
const windows = require('prismarine-windows')(version)

function load(code) {
  const filename = require.resolve('../../brain/autopilot/plan')
  const mod = { exports: {} }
  compileFunction(code, ['module', 'require', '__filename', '__dirname'], { filename })(
    mod, createRequire(filename), filename, require('node:path').dirname(filename))
  return mod.exports
}
const baseline = readFileSync(require.resolve('../../brain/autopilot/plan'), 'utf8')
const start = baseline.indexOf("    for (const p of ripe.slice(0, 12)) {", baseline.indexOf("id: 'berries'"))
const end = baseline.indexOf("      const b = S.block(p); if (!b || b.metadata < 2) continue", start)
assert.ok(start >= 0 && end > start, 'berry loop changed, review the experiment')
const stop = baseline.slice(0, start) + `    for (const p of ripe.slice(0, 12)) {
      // Drops can enter the bag between bushes or during a walk. Count only confirmed inventory.
      if (picked && cnt('sweet_berries') >= 24) break
      // GoalNear, not GoalLookAtBlock: the look-at goal's raycasts timed the path search out among the bushes and nothing was ever picked
      // (18 bushes stood ripe while the bot starved, 16:00). From 2 blocks away the bush is within reach.
      // a row of bushes cannot be walked through (the pathfinder avoids their thorns): stand within arm's reach, not next to it
      const center = p.offset(0.5, 0.5, 0.5)
      if (S.dist(center) > 4.2) {
        const r = await S.goto(new goals.GoalNear(p.x, p.y, p.z, 3), { dig: false, ms: 20000 })
        if (picked && cnt('sweet_berries') >= 24) break
        if (!r.ok && S.dist(center) > 4.2) {
          await S.goto(new goals.GoalNear(p.x, p.y, p.z, 4), { dig: false, ms: 15000 })
          if (picked && cnt('sweet_berries') >= 24) break
        }
        if (S.dist(center) > 4.4) continue
      }
` + baseline.slice(end)
const guard = "if (picked && cnt('sweet_berries') >= 24) break"
assert.equal(stop.split(guard).length, 4)
// Try finishing the reachable group, without starting another approach when stocked.
const group = stop.replace(guard, "if (picked && cnt('sweet_berries') >= 24 && S.dist(p.offset(0.5, 0.5, 0.5)) > 4.2) break")
const plans = [load(baseline), load(stop), load(group)]

const lane = x => new Vec3(x + 0.5, 64, 0.5)
async function simulate(plan, { xs, start = 22, work = 0, meals = 4, miss = [], blocked = false,
  approach = 1, grow = false, hungry = false, late = false }) {
  const bushes = xs.map(x => new Vec3(x, 64, 1))
  const ripe = new Set(xs), drops = new Set()
  const bot = Object.assign(new EventEmitter(), {
    version, registry, username: 'Synthetic', health: 20, food: hungry ? 14 : 20, time: { timeOfDay: 6000 },
    entity: { position: lane(work) }, entities: {}, pathfinder: { setMovements() {}, setGoal() {} },
    inventory: windows.createWindow(0, 'minecraft:inventory', 'Inventory'),
    clickWindow() {}, equip() {}, unequip() {}, lookAt() {},
    findBlocks: ({ matching }) => matching.includes(registry.blocksByName.sweet_berry_bush.id) ? bushes : [],
    blockAt: position => bushes.some(p => p.equals(position))
      ? { position, name: 'sweet_berry_bush', metadata: ripe.has(position.x) ? 3 : 1 } : null
  })
  const bag = { sweet_berries: start, stone_pickaxe: 1, iron_pickaxe: 1, stone_axe: 1, stone_sword: 1,
    cobblestone: 48, torch: 48, oak_log: 24, stick: 12, furnace: 1, crafting_table: 1, ladder: 64 }
  Object.entries(bag).forEach(([name, count], i) => bot.inventory.updateSlot(9 + i, new Item(registry.itemsByName[name].id, count)))
  const api = { statePath: f => __filename + '/' + f, profile: { get: () => ({}) }, log() {} }
  const S = require('../../brain/autopilot/skills')({ bot, api, log() {} })
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
  // This lane models item consumption, not network inventory synchronization.
  // Stub after skills installs its timed equip wrapper so meals use the lane clock.
  bot.equip = async item => { bot.heldItem = item }
  bot.unequip = async () => { bot.heldItem = null }
  const G = require('../../brain/autopilot/goals')(S, {}, api, () => {})
  G.state.home = [0, 64, 0]
  for (const id of ['seeds', 'farm', 'tend', 'storage', 'shelter']) G.cool[id] = Infinity
  G.save = () => {}
  plan(G, S, {}, api, () => {})
  G.dispose()

  const m = { visits: 0, picks: 0, walks: 0, pickup: 0, returns: 0, distance: 0, eaten: 0, collected: 0 }
  const count = () => S.count('sweet_berries')
  const change = n => bot.inventory.updateSlot(9, new Item(registry.itemsByName.sweet_berries.id, count() + n))
  const x = () => bot.entity.position.floored().x
  function collect() {
    for (const drop of drops) if (Math.abs(x() - drop) <= 1) {
      drops.delete(drop)
      change(2)
      m.collected += 2
    }
  }
  function walk(to, kind) {
    if (to === x()) return
    m.walks++
    if (kind) m[kind]++
    while (x() !== to) {
      bot.entity.position = lane(x() + Math.sign(to - x()))
      m.distance++
      collect()
    }
  }
  bot.consume = async () => {
    assert.equal(bot.heldItem.name, 'sweet_berries')
    change(-1)
    bot.heldItem = bot.inventory.slots[9]
    bot.food += 2
    m.eaten++
  }
  bot.activateBlock = b => {
    const target = b.position.x
    ripe.delete(target)
    m.picks++
    if (!miss.includes(target)) drops.add(target)
    if (!late) collect()
  }
  S.wait = async () => {}
  S.goto = async goal => {
    if (blocked) { m.walks++; return { ok: false } }
    walk(goal.x - Math.sign(goal.x - x()) * approach)
    return { ok: true }
  }
  S.pickup = async radius => {
    collect()
    let budget = 10
    while (drops.size) {
      const nearest = [...drops].sort((a, b) => Math.abs(a - x()) - Math.abs(b - x()))[0]
      const d = Math.abs(nearest - x())
      if (Math.hypot(d, 1) > radius || d > budget) break
      budget -= d
      walk(nearest, 'pickup')
    }
  }

  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  try {
    for (let round = 0; round <= meals; round++) {
      if (round) {
        now += 120000
        bot.food = 14
        if (grow) for (const target of xs) ripe.add(target)
      }
      if (bot.food === 14) {
        assert.equal(G.pick().id, 'eat')
        await G.step()
        assert.equal(bot.food, 18)
      }
      if (G.pick().id === 'berries') {
        m.visits++
        await G.step()
        assert.equal(G.cool.berries - now, blocked ? 90000 * m.visits : 1000)
        assert.equal(G.pick().id, 'iron')
        now += blocked ? 89999 : 1000
        if (blocked) {
          assert.equal(G.pick().id, 'iron')
          now++
          assert.equal(G.pick().id, 'berries')
          break
        }
      }
      assert.equal(G.pick().id, 'iron')
      walk(work, 'returns')
      if (!round) m.first = [m.walks, m.distance]
    }
    assert.equal(count(), start + m.collected - m.eaten)
    return { ...m, end: count() }
  } finally { Date.now = realNow }
}

const row = [1, 7, 13, 19, 25]
const cases = {
  row: { xs: row },
  cluster: { xs: [12, 13, 14, 15, 16] },
  split: { xs: [-20, -12, 1, 12, 20] },
  distant: { xs: row, work: -16 },
  scarce: { xs: [12] },
  missed: { xs: row, miss: [1, 13] },
  lost: { xs: row, miss: row },
  pickup: { xs: row, approach: 2 },
  delayed: { xs: row, late: true },
  urgent: { xs: row, hungry: true, start: 24 },
  regrown: { xs: row, grow: true },
  blocked: { xs: [12], blocked: true, meals: 0 }
}
for (const [name, options] of Object.entries(cases)) {
  test(name, async () => {
    const results = []
    for (const plan of plans) results.push(await simulate(plan, options))
    const [base, stop, group] = results
    console.log(name, JSON.stringify(results))
    for (const r of results) {
      assert.equal(r.eaten, 2 * ((options.meals ?? 4) + Number(!!options.hungry)))
      assert.equal(r.end, base.end)
      assert.equal(r.picks, base.picks)
    }
    if (name === 'row' || name === 'urgent') {
      assert.deepEqual(base.first, [5, 48])
      assert.deepEqual(stop.first, [0, 0])
      assert.deepEqual([stop.visits, stop.walks, stop.distance, stop.end], [5, 8, 120, 24])
    }
    if (name === 'cluster') {
      assert.deepEqual([base.distance, stop.distance, group.distance], [30, 130, 60])
      assert.deepEqual([group.visits, group.pickup, group.walks], [2, 2, 6])
    }
    if (name === 'missed') assert.deepEqual([base.distance, stop.distance, stop.collected], [48, 96, 6])
    if (name === 'pickup') assert.deepEqual([base.distance, stop.distance, stop.pickup], [50, 152, 1])
    if (name === 'delayed') assert.deepEqual([base.distance, stop.distance], [48, 168])
    if (name === 'split') assert.equal(stop.distance, base.distance)
    if (name === 'distant') assert.deepEqual([base.distance, stop.distance], [80, 280])
    if (name === 'regrown') assert.deepEqual([base.distance, stop.distance], [48, 0])
    if (name === 'blocked') assert.deepEqual([stop.walks, stop.distance, stop.picks], [2, 0, 0])
    if (['scarce', 'lost', 'blocked'].includes(name)) assert.deepEqual(stop, base)
    if (name !== 'cluster') assert.deepEqual(group, stop)
  })
}
