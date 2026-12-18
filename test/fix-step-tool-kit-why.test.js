// Work order step-tool-kit: a failed tool-kit run left no reason for the journal's result line (it said only "fail"), so the digest could not
// say which craft failed or what the bag held when it did. wooden-tools and the wood steps record why they failed (G.stepWhy). This drives the
// real tool-kit run (plan.js) with the real skills on a made-up bot: no pickaxe, no table in the bag or in sight, two logs. Every craft is faked to
// fail, as it does on a bag with too little wood for the table and the pickaxe. The run must leave the bag and table facts in G.stepWhy.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const EE = require('events')
const { Vec3 } = require('vec3')
const makeSkills = require('../brain/autopilot/skills')
const makeGoals = require('../brain/autopilot/goals')
const makePlan = require('../brain/autopilot/plan')

// bag: item name -> count; nothing else in the world (no table in sight, none remembered)
function toolKitRun(bag) {
  const bot = new EE(); bot.version = '1.21.6'; bot.username = 'fixer-test'
  bot.entity = { position: new Vec3(0.5, 64, 0.5) }
  const items = () => Object.entries(bag).filter(([, n]) => n > 0).map(([name, count]) => ({ name, count }))
  bot.inventory = { items, slots: [], emptySlotCount: () => 30 }
  bot.pathfinder = { setMovements() {}, setGoal() {} }; bot.clickWindow = async () => {}; bot.equip = async () => {}; bot.unequip = async () => {}
  bot.registry = require('minecraft-data')('1.21.6')
  bot.time = { day: 3, timeOfDay: 6000 }; bot.health = 20; bot.food = 20
  bot.findBlock = () => null
  const api = { statePath: (f) => '/tmp/' + f, profile: { get: () => ({ role: 'hillclimber', steps: null }) }, log() {}, say() {}, treefarm: null,
    nav: { reach: {}, nav: {}, goto: async () => ({ ok: false, err: 'no path' }) } }
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  S.check = () => {}; S.freeSlots = () => 20; S.pickup = async () => 0; S.skyVisible = () => true
  S.craft = async () => false     // every craft fails: the bag holds too little wood for the table and the pickaxe
  const G = makeGoals(S, {}, api, () => {})
  G.state.home = [0, 64, 0]
  makePlan(G, S, {}, api, () => {})
  return { step: G.steps.find(s => s.id === 'tool-kit'), G, dispose: () => { try { G.dispose && G.dispose() } catch {} } }
}

test('two logs, no table, no pickaxe: a failed tool-kit run records why (the logs, the table, the picks) for the journal', async () => {
  const r = toolKitRun({ oak_log: 2, wooden_sword: 1 })
  try {
    assert.ok(r.step, 'the tool-kit step exists')
    const ok = await r.step.run()
    assert.equal(ok, false, 'no pickaxe was made, so the run fails')
    assert.equal(typeof r.G.stepWhy, 'string', 'the failed run left no reason: the journal said only "fail", so the digest cannot tell which craft failed')
    assert.match(r.G.stepWhy, /table in bag false/, 'the reason says the bag held no table')
    assert.match(r.G.stepWhy, /2 logs/, 'the reason says what wood the bag held')
  } finally { r.dispose() }
})
