// Skill learning as installed (issue #451): the real makeSkills over a fake bot, so every skill keeps its signature and return value while the learner watches the contract.
// Fixtures only: no server, no network, no live data. The library itself is covered by skilllearn.model / store / rules tests.
const test = require('node:test')
const assert = require('node:assert')
const EE = require('events')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Vec3 } = require('vec3')
const makeSkills = require('../brain/autopilot/skills')
const mcData = require('minecraft-data')('1.21.6')
const { Recipe } = require('prismarine-recipe')('1.21.6')
const { makeWorld, makeContract, abortErr, SC } = require('./skillcontract.helpers')

function rig({ inv = {}, ground = null, env = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skilll-'))
  const bag = { ...inv }
  const bot = new EE(); bot.version = '1.21.6'; bot.registry = mcData; bot.username = 'OzoGo444'
  bot.entity = { position: new Vec3(0, 64, 0), height: 1.8 }
  const slot = (name, count) => ({ name, count, type: mcData.itemsByName[name].id, slot: 9 })
  bot.inventory = { items: () => Object.entries(bag).filter(([, c]) => c > 0).map(([n, c]) => slot(n, c)), slots: [], emptySlotCount: () => 30, count: () => 0 }
  bot.pathfinder = { setMovements() {}, setGoal() {}, goto: async () => {} }
  bot.clickWindow = async () => {}; bot.equip = async () => {}; bot.unequip = async () => {}
  bot.recipesAll = (id, meta, table) => Recipe.find(id, meta).filter(r => !r.requiresTable || table)
  bot.craft = async () => {}; bot.findBlock = () => null
  // a height map: the ground is solid up to ground(x, z)
  if (ground) bot.blockAt = (p) => ({ name: p.y <= ground(p.x, p.z) ? 'stone' : 'air', boundingBox: p.y <= ground(p.x, p.z) ? 'block' : 'empty', position: p })
  const saved = {}; for (const [k, val] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = val }
  const api = { statePath: (f) => path.join(dir, f), log() {}, say() {}, safehand: { ensureSafeForMove: async () => {} } }
  const S = makeSkills({ bot, api, log() {} })
  for (const [k, val] of Object.entries(saved)) { if (val === undefined) delete process.env[k]; else process.env[k] = val }
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  S.wait = async () => {}; S.resyncInventory = async () => {}
  const give = (n, c) => { bag[n] = (bag[n] || 0) + c; if (bag[n] <= 0) delete bag[n] }
  return { S, bot, bag, give, dir, api }
}
const ironAt = (...xs) => xs.map(x => ({ name: 'iron_ore', position: new Vec3(x, 40, 0) }))
const gatherWith = (t, n, { blocks = 6, fail = false } = {}) => {
  let left = ironAt(...Array.from({ length: blocks }, (_, i) => i + 1))
  t.S.seen = () => left.slice(); t.S.mine = async (b) => { left = left.filter(x => x !== b); if (!fail) t.give('raw_iron', 1); return true }
  return t.S.gather(/^iron_ore$/, n)
}
const E = (S, o = {}) => S.learn.estimate({ skill: 'gather', subject: 'iron_ore', units: 2, ...o })

test('a verified gather is learned: sample count, context from what was in view, and the legacy return value is untouched', async () => {
  const t = rig({ inv: { stone_pickaxe: 1 }, ground: () => 63 })
  assert.strictEqual(await gatherWith(t, 2), 2)
  const e = E(t.S, { terrain: 'level', richness: 'rich' })
  assert.strictEqual(e.samples.context.n, 1); assert.strictEqual(e.samples.skill.n, 1); assert.strictEqual(e.basis, 'context'); assert.strictEqual(e.advisory, true)
  assert.strictEqual(t.S.learn.status().counters.recorded, 1)
  assert.ok(e.successProb > 0.5 && e.successProb < 0.8, 'one measured success is a hint, not a fact')
})

test('the same skill on different ground and in a thinner mine is a different context with its own count', async () => {
  const flat = rig({ inv: { stone_pickaxe: 1 }, ground: () => 63 }), hill = rig({ inv: { stone_pickaxe: 1 }, ground: (x) => 62 + x })
  await gatherWith(flat, 2); await gatherWith(hill, 2); await gatherWith(flat, 1, { blocks: 1 })
  assert.strictEqual(E(flat.S, { terrain: 'level', richness: 'rich' }).samples.context.n, 1)
  assert.strictEqual(E(flat.S, { terrain: 'level', richness: 'depleted' }).samples.context.n, 1, 'one block left in view is a depleted mine')
  assert.strictEqual(E(hill.S, { terrain: 'sloped', richness: 'rich' }).samples.context.n, 1, 'a 5 x 5 patch with 4 blocks of relief is sloped')
  assert.strictEqual(E(hill.S, { terrain: 'level', richness: 'rich' }).samples.context.n, 0)
})

test('rejections teach nothing: a gather refused for a missing tool is counted, never held against the skill', async () => {
  const t = rig({ inv: { oak_log: 2 } })
  t.S.seen = () => [{ name: 'iron_ore', harvestTools: mcData.blocksByName.iron_ore.harvestTools, position: new Vec3(1, 40, 0) }]
  assert.strictEqual(await t.S.gather(/^iron_ore$/, 3), 0)
  const c = t.S.learn.status().counters
  assert.strictEqual(c.rejected, 1); assert.strictEqual(c.recorded, 0); assert.strictEqual(E(t.S).samples.skill.n, 0)
})

test('a false success is learned as what the world showed, not what the skill said', async () => {
  const t = rig({ inv: { stone_pickaxe: 1 } })
  const r = await gatherWith(t, 2, { fail: true })           // blocks dug, nothing picked up
  assert.strictEqual(r, 2, 'the legacy count is unchanged')
  const e = E(t.S, { terrain: 'unknown', richness: 'rich' })
  assert.strictEqual(e.samples.context.n, 1); assert.ok(e.successProb < 0.5, `a verified failure lowers the estimate: ${e.successProb}`)
})

test('a cancelled gather: the abort still reaches the scheduler, and the learner counts an interruption, not a failure', async () => {
  const t = rig({ inv: { stone_pickaxe: 1 } })
  let left = ironAt(1, 2, 3, 4, 5), done = 0
  t.S.seen = () => left.slice(); t.S.mine = async (b) => { if (done++ === 1) throw abortErr(); left = left.filter(x => x !== b); t.give('raw_iron', 1); return true }
  await assert.rejects(t.S.gather(/^iron_ore$/, 3), (e) => e.name === 'AbortError')
  const c = t.S.learn.status().counters
  assert.strictEqual(c.interrupted, 1); assert.strictEqual(c.recorded, 0); assert.strictEqual(t.S.learn.status().inflight, 0, 'the call is not left in flight')
  assert.strictEqual(E(t.S, { terrain: 'unknown', richness: 'rich' }).samples.context.interrupted, 1)
})

test('walks: a climb is learned as sloped from rise over run, a short hop is not learned at all', async () => {
  const t = rig()
  t.bot.pathfinder.goto = async (g) => { t.bot.entity.position = new Vec3(g.x, g.y, g.z) }
  assert.strictEqual((await t.S.goto(new t.S.goals.GoalNear(10, 74, 10, 1))).ok, true)       // 14 blocks along, 10 up
  assert.strictEqual((await t.S.goto(new t.S.goals.GoalNear(11, 74, 10, 1))).ok, true)       // one block
  const e = t.S.learn.estimate({ skill: 'goto', terrain: 'steep', units: 14 })
  assert.strictEqual(e.samples.context.n, 1); assert.strictEqual(t.S.learn.status().counters.trivial, 1)
})

test('recommend: the skill\'s own preflight and the immutable rules decide before any estimate does', async () => {
  const t = rig({ inv: { stone_pickaxe: 1 } })
  for (let i = 0; i < 6; i++) await gatherWith(t, 2)
  const crop = [{ name: 'bread', count: 2 }], gems = [{ name: 'diamond', count: 1 }]
  t.S.contract.env.container = () => ({ name: 'chest', inReach: true, canSee: true, dist: 2 })
  t.S.contract.env.isPrivate = (p) => p[0] === 9
  const invalid = t.S.learn.recommend([{ id: 'missing', skill: 'fetch' }, { id: 'unknown', skill: 'unknown', args: {} }])
  assert.deepStrictEqual(invalid.order, [])
  assert.equal(invalid.advice, 'none-allowed')
  const r = t.S.learn.recommend([
    { id: 'shared-bread', skill: 'fetch', subject: 'bread', args: { pos: [1, 64, 1], items: crop, shared: true } },
    { id: 'private-bread', skill: 'fetch', subject: 'bread', args: { pos: [9, 64, 9], items: crop, shared: true } },
    { id: 'gems', skill: 'fetch', subject: 'diamond', args: { pos: [1, 64, 1], items: gems, shared: true } },
    { id: 'gems-with-go', skill: 'fetch', subject: 'diamond', args: { pos: [1, 64, 1], items: gems, shared: true, allowed: true } },
    { id: 'free-time', skill: 'gather', subject: 'iron_ore', flags: { freeTime: true }, args: { what: /^iron_ore$/, count: 2, opts: {} } }
  ])
  assert.deepStrictEqual(r.order.sort(), ['gems-with-go', 'shared-bread'])
  const why = Object.fromEntries(r.excluded.map(x => [x.id, x.reasons.join()]))
  assert.deepStrictEqual(why, { 'private-bread': 'precondition:forbidden', gems: 'precondition:forbidden', 'free-time': 'rule:freeTime' })
})

test('rollback: S.learn.off stops recording and changes nothing else; a learner that throws cannot change a skill result', async () => {
  const t = rig({ inv: { stone_pickaxe: 1 } })
  t.S.learn.off = true
  assert.strictEqual(await gatherWith(t, 2), 2)
  assert.strictEqual(t.S.learn.status().counters.recorded, 0); assert.strictEqual(t.S.learn.status().enabled, false); assert.ok(t.S.contract.last('gather').status === 'success', 'the contract is unaffected')
  assert.strictEqual(t.S.learn.recommend([{ id: 'a', skill: 'gather' }, { id: 'b', skill: 'gather' }]).advice, 'learning-off')
  // an observer that throws at every hook
  const w = makeWorld({ inv: { oak_planks: 2 } })
  const c = makeContract(w, { observe: { start() { throw new Error('boom') }, end() { throw new Error('boom') } } })
  const out = await c.run('craft', { name: 'stick', count: 4, opts: {} }, async () => { w.give('stick', 4); return true })
  assert.strictEqual(out.value, true); assert.strictEqual(out.result.status, 'success')
})

test('persistence as installed: with a world id and the account name the learner files its estimates, and a second bot of the same world and player reads them', async () => {
  const t = rig({ inv: { stone_pickaxe: 1 }, env: { BOT_WORLD_ID: 'offline-fixture-451' } })
  await gatherWith(t, 2)
  assert.strictEqual(t.S.learn.status().persist.mode, 'file'); assert.strictEqual(t.S.learn.status().player, 'ozogo444')
  t.bot._skillLearn.dispose()
  const dir = path.join(t.dir, 'skilllearn'), found = []
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(path.join(d, e.name)) : found.push(path.join(d, e.name)) }; walk(dir)
  assert.strictEqual(found.length, 1)
  const rebuild = () => { const x = makeSkills({ bot: t.bot, api: t.api, log() {} }); clearInterval(t.bot._resyncTimer); clearInterval(t.bot._hotbarTimer); return x }       // a rebuild starts the skills' own timers again
  const again = rebuild(); const prev = process.env.BOT_WORLD_ID
  assert.strictEqual(again.learn.status().persist.mode, 'memory', 'without the world id it does not guess one')
  process.env.BOT_WORLD_ID = 'offline-fixture-451'
  try { const third = rebuild(); assert.strictEqual(third.learn.estimate({ skill: 'gather', subject: 'iron_ore' }).samples.subject.n, 1); t.bot._skillLearn.dispose() } finally { if (prev === undefined) delete process.env.BOT_WORLD_ID; else process.env.BOT_WORLD_ID = prev }
})

test('a host with no statePath (a bare api) still builds the skills: the learner is memory-only', () => {
  const t = rig()
  const S = makeSkills({ bot: t.bot, api: { say() {}, safehand: { ensureSafeForMove: async () => {} } }, log() {} })
  clearInterval(t.bot._resyncTimer); clearInterval(t.bot._hotbarTimer)
  assert.strictEqual(S.learn.status().persist.mode, 'memory'); assert.strictEqual(typeof S.learn.estimate, 'function')
})
