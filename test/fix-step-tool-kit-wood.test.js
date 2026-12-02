// Work order step-tool-kit (reopened after #385): the tool-kit step is picked and fails in about two seconds, again and again, with
// wooden-tools, wood and explore in between (autopilot-stalled:tool-kit, the thrashes). Its need() in brain/autopilot/plan.js is due with no
// pickaxe and three cobblestone, or two logs or planks with no table, or three logs or planks with no pickaxe, and it does not count the planks
// the crafts take. The table takes four planks (a log is four), a wooden pickaxe three planks and two sticks, a stone pickaxe three cobblestone
// and two sticks. With too little wood every craft fails at once, the failure cools the step, and it is due again as soon as the cooldown ends
// (the same fault the wooden-tools and stone-tools steps had: goals.js woodForTools and stoneForTools). The fix: the step is due only when the
// bag holds the wood for the craft it would run.
// This drives the real tool-kit step's need() (plan.js) with the real skills on a made-up bot. Only the navigator and the table lookup are
// faked; the bag is made up by the test.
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-tool-kit-wood-'))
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

test('two planks, no table, no pickaxe: the table takes four planks, so the step is not due (its craft fails at once)', () => {
  const r = toolKitRig({ bag: { oak_planks: 2, wooden_sword: 1 } })
  try {
    assert.ok(r.step, 'the tool-kit step exists')
    assert.equal(r.step.need(), false, 'two planks cannot make the table the step crafts first: the step is still due, runs, and fails in about two seconds')
  } finally { r.dispose() }
})

test('cobblestone and no wood, no pickaxe: the stone pickaxe needs sticks and a table, so the step is not due', () => {
  const r = toolKitRig({ bag: { cobblestone: 8, wooden_sword: 1 } })
  try {
    assert.equal(r.step.need(), false, 'no planks, no sticks, no table: the step is still due on the cobblestone alone, and every craft fails at once')
  } finally { r.dispose() }
})

test('three cobblestone and two planks, no table in the bag and none remembered: the table takes four planks, so the step is not due', () => {
  const r = toolKitRig({ bag: { cobblestone: 3, oak_planks: 2, wooden_sword: 1 } })
  try {
    assert.equal(r.step.need(), false, 'two planks make the sticks but no table: the stone pickaxe craft fails with the table missing, and the step is due again after its cooldown')
  } finally { r.dispose() }
})

test('control: three cobblestone and two planks, no sticks, a table remembered: the sticks go to the stone pickaxe made at that table, so the step is due', () => {
  const r = toolKitRig({ bag: { cobblestone: 3, oak_planks: 2, wooden_sword: 1 }, remembered: true })
  try {
    assert.equal(r.step.need(), true, 'the planks make the sticks and the remembered table is walked to: the step should be due')
  } finally { r.dispose() }
})

test('three planks, a table in the bag, no pickaxe: the wooden pickaxe takes five planks and the ladders seven sticks, so the step is not due', () => {
  const r = toolKitRig({ bag: { oak_planks: 3, crafting_table: 1, wooden_sword: 1 } })
  try {
    assert.equal(r.step.need(), false, 'three planks are short of the pickaxe (three for the head and two for the sticks) and of the ladders: the craft fails, and the step is due again after its cooldown')
  } finally { r.dispose() }
})

test('control: four planks and a table in the bag: the seven sticks for three ladders take the four planks, so the step is due', () => {
  const r = toolKitRig({ bag: { oak_planks: 4, crafting_table: 1, wooden_sword: 1 } })
  try {
    assert.equal(r.step.need(), true, 'the ladders are made from the planks at the table: the step should be due')
  } finally { r.dispose() }
})

test('control: six planks and no table: four make the table and two the sticks, so the step is due', () => {
  const r = toolKitRig({ bag: { oak_planks: 6, wooden_sword: 1 } })
  try {
    assert.equal(r.step.need(), true, 'six planks make the table: the step should be due')
  } finally { r.dispose() }
})

test('control: two logs and no table: eight planks make the table, so the step is due', () => {
  const r = toolKitRig({ bag: { oak_log: 2, wooden_sword: 1 } })
  try {
    assert.equal(r.step.need(), true, 'two logs make the table: the step should be due')
  } finally { r.dispose() }
})

test('control: four planks and two sticks, a table in the bag: the wooden pickaxe takes three planks, so the step is due', () => {
  const r = toolKitRig({ bag: { oak_planks: 4, stick: 2, crafting_table: 1, wooden_sword: 1 } })
  try {
    assert.equal(r.step.need(), true, 'three planks and the two sticks in the bag make the pickaxe: the step should be due')
  } finally { r.dispose() }
})

test('control: three cobblestone, two sticks and a table in the bag: the stone pickaxe needs no wood, so the step is due', () => {
  const r = toolKitRig({ bag: { cobblestone: 3, stick: 2, crafting_table: 1, wooden_sword: 1 } })
  try {
    assert.equal(r.step.need(), true, 'the sticks, the table and the cobblestone make the stone pickaxe: the step should be due')
  } finally { r.dispose() }
})
