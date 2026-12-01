// Work order step-tool-kit: the tool-kit step idles (autopilot-stalled:tool-kit, 125-376 s) and thrashes between goals with no items gained.
// The step's walk to a crafting table it remembers (plan.js, the tool-kit run: S.goto to the table, when the bag holds no table) passes no `escalate`,
// so S.goto defaults it to true. An escalating go-to is nav's digging, bridging and pillaring go-to (brain/nav/reach.js): when the plain path fails it
// digs, bridges and pillars for up to max(120 s, 4 x ms), and its isAborted checks only the task, not the step's 240 s time box. So a table no plain
// path reaches keeps the bot in place for minutes (the snapshots show pillar attempts with no height gained and walks that never leave a 4-block area),
// and the watchdog kicks the step. The wood step (#376) and the wood-stock step (#382) had the same mechanism and their walks now pass escalate: false.
// The fix: the tool-kit table walk is one plain attempt, so a table no plain path reaches fails at once, the step reports it and the picker cools it.
// This drives the real tool-kit step (plan.js) with the real S.goto on a made-up bot. Only the navigator and the crafting are faked; the navigator
// records the escalate flag each go-to got.
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const EE = require('events')
const { Vec3 } = require('vec3')
const makeSkills = require('../brain/autopilot/skills')
const makeGoals = require('../brain/autopilot/goals')
const makePlan = require('../brain/autopilot/plan')

const key = (p) => `${p.x},${p.y},${p.z}`
const TABLE = new Vec3(10, 64, 0)     // a crafting table the bot remembers, 9.5 blocks away; the bag holds two logs and no table

// plainReach: a plain walk (escalate off) gets to the table; otherwise only an escalating go-to digs its way there
function toolKitStep({ plainReach }) {
  const bot = new EE(); bot.version = '1.21.6'; bot.username = 'fixer-test'
  bot.entity = { position: new Vec3(0.5, 64, 0.5) }
  bot.inventory = { items: () => [{ name: 'oak_log', count: 2 }], slots: [], emptySlotCount: () => 30 }
  bot.pathfinder = { setMovements() {}, setGoal() {} }; bot.clickWindow = async () => {}; bot.equip = async () => {}; bot.unequip = async () => {}
  bot.registry = require('minecraft-data')('1.21.6')
  bot.time = { day: 3, timeOfDay: 6000 }; bot.health = 20; bot.food = 20
  const world = new Map([[key(TABLE), 'crafting_table']])
  const blk = (p) => { const n = world.get(key(p)); return n ? { name: n, position: new Vec3(p.x, p.y, p.z), boundingBox: 'block' } : null }
  const navCalls = []                                             // every go-to nav was asked for, and whether it was allowed to escalate
  const crafts = []                                               // every craft the step asked for
  const nav = {
    reach: {}, nav: {},
    goto: async (goal, opts) => {
      navCalls.push({ escalate: opts.escalate !== false })
      if (opts.escalate === false && !plainReach) return { ok: false, err: 'no path' }
      // a plain walk that reaches the table, or an escalating go-to that digs its way there
      bot.entity.position = new Vec3(8.5, 64, 0.5)
      return { ok: true }
    },
  }
  const api = { statePath: (f) => '/tmp/' + f, profile: { get: () => ({ role: 'hillclimber', steps: null }) }, log() {}, say() {}, treefarm: null, nav }
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  S.block = (p) => blk(p)
  S.check = () => {}; S.freeSlots = () => 20; S.pickup = async () => 0; S.skyVisible = () => true
  S.craft = async (name) => { crafts.push(name); return false }   // the crafting is not what this test is about
  bot.findBlock = ({ maxDistance }) => (bot.entity.position.distanceTo(TABLE) <= maxDistance ? blk(TABLE) : null)   // the table within reach of the bot
  const G = makeGoals(S, {}, api, () => {})
  G.state.home = [0, 64, 0]
  G.state.tables = [[TABLE.x, TABLE.y, TABLE.z]]                 // the table the bot remembers
  makePlan(G, S, {}, api, () => {})
  const step = G.steps.find(s => s.id === 'tool-kit')
  return { step, G, navCalls, crafts }
}

test('the tool-kit step: the walk to the remembered table is one plain attempt, so a table no plain path reaches fails at once instead of nav escalating', async () => {
  const { step, G, navCalls } = toolKitStep({ plainReach: false })
  try {
    assert.ok(step, 'the tool-kit step exists')
    const ok = await step.run()
    assert.ok(navCalls.length > 0, 'the step made no walk to the table at all')
    const escalating = navCalls.filter(c => c.escalate)
    assert.strictEqual(escalating.length, 0, `${escalating.length} of ${navCalls.length} go-tos to the table were allowed to escalate (nav digs, bridges and pillars for up to two minutes each, past the step's own time box)`)
    assert.strictEqual(ok, false, 'no pickaxe was made and the step says so')
  } finally { G.dispose && G.dispose() }
})

test('control: a table a plain walk reaches is still walked to, and the step goes on to craft the table', async () => {
  const { step, G, navCalls, crafts } = toolKitStep({ plainReach: true })
  try {
    await step.run()
    assert.strictEqual(navCalls.length, 1, 'one walk to the table')
    assert.ok(crafts.includes('crafting_table'), 'the step went on to craft a crafting table once it stood at the table')
  } finally { G.dispose && G.dispose() }
})
