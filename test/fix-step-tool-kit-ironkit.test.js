// Work order step-tool-kit (reopened after #404): the tool-kit step is due and fails in about two seconds, again and again, with no pickaxe
// and no table in the bag. #404 made the step's own clauses wait for the wood their craft takes, but its need() still ends with
// `|| IRONKIT.wants(S)` (brain/autopilot/plan.js). ironkit.js counts a log as eight sticks and a plank as two, and asks for seven sticks
// for the three ladders, whether or not the bag can make them: the ladders need a crafting table (four planks when none is in the bag or
// known) and a stick craft takes two planks for four sticks. So with seven sticks and no wood, or five sticks and one plank, the step stays
// due, its run cannot craft anything, it fails, and the cooldown makes it due again. The iron pickaxe has the same table need.
// The fix: the iron-kit clause of need() is due only when the bag holds the planks for the table and for the sticks the craft takes.
// This drives the real tool-kit step's need() (plan.js) with the real skills on a made-up bot, as fix-step-tool-kit-wood.test.js does.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const EE = require('events')
const { Vec3 } = require('vec3')
const makeSkills = require('../brain/autopilot/skills')
const makeGoals = require('../brain/autopilot/goals')
const makePlan = require('../brain/autopilot/plan')

const TABLE = new Vec3(10, 64, 0)     // the crafting table the bot may know of, 9.5 blocks away (not in the bag)

// bag: item name -> count; table: a crafting table is known within 48 blocks (not in the bag); remembered: the bot has a table in its memory (st.tables)
function toolKitRig({ bag = {}, table = false, remembered = false }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-tool-kit-ironkit-'))
  const bot = new EE(); bot.version = '1.21.6'; bot.username = 'fixer-test'
  bot.entity = { position: new Vec3(0.5, 64, 0.5) }
  const items = () => Object.entries(bag).filter(([, n]) => n > 0).map(([name, count]) => ({ name, count }))
  bot.inventory = { items, slots: [], emptySlotCount: () => 30 }
  bot.pathfinder = { setMovements() {}, setGoal() {} }; bot.clickWindow = async () => {}; bot.equip = async () => {}; bot.unequip = async () => {}
  bot.registry = require('minecraft-data')('1.21.6')
  bot.time = { day: 3, timeOfDay: 6000 }; bot.health = 20; bot.food = 20
  bot.findBlock = () => (table ? { name: 'crafting_table', position: TABLE } : null)
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) }, log() {}, say() {}, treefarm: null,
    nav: { reach: {}, nav: {}, goto: async () => ({ ok: false, err: 'no path' }) } }
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  const G = makeGoals(S, {}, api, () => {})
  if (remembered) G.state.tables = [[TABLE.x, TABLE.y, TABLE.z]]
  makePlan(G, S, {}, api, () => {})
  const step = G.steps.find(s => s.id === 'tool-kit')
  return { step, G, dispose: () => { try { G.dispose && G.dispose() } catch {} } }
}

test('five sticks and one plank, a table in the bag, no pickaxe: the ladders need seven sticks and the plank cannot make the two more, so the step is not due', () => {
  const r = toolKitRig({ bag: { stick: 5, oak_planks: 1, crafting_table: 1, wooden_sword: 1 } })
  try {
    assert.ok(r.step, 'the tool-kit step exists')
    assert.equal(r.step.need(), false, 'a stick craft takes two planks for four sticks: one plank cannot make the two sticks the ladders lack, so the craft fails and the step is due again after its cooldown')
  } finally { r.dispose() }
})

test('seven sticks and nothing else, no table and none remembered: the ladders need a table the bag cannot make, so the step is not due', () => {
  const r = toolKitRig({ bag: { stick: 7, wooden_sword: 1 } })
  try {
    assert.equal(r.step.need(), false, 'no planks make the table the ladders need, and no table is known: every craft fails at once and the step is due again after its cooldown')
  } finally { r.dispose() }
})

test('three iron ingots and two sticks, no table and no wood: the iron pickaxe needs a table the bag cannot make, so the step is not due', () => {
  const r = toolKitRig({ bag: { iron_ingot: 3, stick: 2, wooden_sword: 1 } })
  try {
    assert.equal(r.step.need(), false, 'the iron pickaxe is a table craft: with no table, no planks and none known, the step fails at once and is due again after its cooldown')
  } finally { r.dispose() }
})

test('one log, no table: the table takes four planks and the ladders eight more, so the step is not due', () => {
  const r = toolKitRig({ bag: { oak_log: 1, wooden_sword: 1 } })
  try {
    assert.equal(r.step.need(), false, 'one log makes four planks: the table takes them, and the sticks for the ladders need eight more planks')
  } finally { r.dispose() }
})

test('control: seven sticks and a table in the bag: the ladders need only the sticks, so the step is due', () => {
  const r = toolKitRig({ bag: { stick: 7, crafting_table: 1, wooden_sword: 1 } })
  try {
    assert.equal(r.step.need(), true, 'the table is in the bag and the seven sticks make the three ladders: the step should be due')
  } finally { r.dispose() }
})

test('control: seven sticks and a remembered table: the ladders are made at that table, so the step is due', () => {
  const r = toolKitRig({ bag: { stick: 7, wooden_sword: 1 }, remembered: true })
  try {
    assert.equal(r.step.need(), true, 'the remembered table is walked to and the ladders made there: the step should be due')
  } finally { r.dispose() }
})

test('control: five logs and no table: the table and the ladders take the planks the logs make, so the step is due', () => {
  const r = toolKitRig({ bag: { oak_log: 5, wooden_sword: 1 } })
  try {
    assert.equal(r.step.need(), true, 'twenty planks make the table and the sticks for the ladders: the step should be due')
  } finally { r.dispose() }
})
