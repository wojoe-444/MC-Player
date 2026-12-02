// Work order step-stone-tools (reopened after #398): the stone-tools step is picked and fails in one to three seconds, again and again, and the
// picker switches to tool-kit and wooden-tools in between (the thrash, autopilot-stalled:stone-tools). #398 made the step due only with sticks and a
// table, and a table counts when it is known within 48 blocks (S.knownTable, which only asks for the nearest loaded table in a straight line). A table
// the bot cannot walk to still counts: the craft's own walk (S.ensureTable in brain/autopilot/skills.js) gets nowhere, the craft fails, and the step is
// due again as soon as its cooldown ends. The same gate (S.knownTable) is in wooden-tools (goals.js woodForTools) and tool-kit (plan.js).
// The fix: a table whose walk got nowhere is not known for ten minutes, so no gate counts it for that long.
// This drives the real skills and the real goals picker on a made-up bot. Only the navigator (it finds no path) and the table lookup are faked.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const EE = require('events')
const { Vec3 } = require('vec3')
const makeSkills = require('../brain/autopilot/skills')
const makeGoals = require('../brain/autopilot/goals')

const TABLE = new Vec3(10, 64, 0)     // a crafting table 9.5 blocks from the bot, that no walk reaches

// bag: item name -> count; table: a crafting table is loaded at TABLE (not in the bag)
function rig({ bag = {}, table = true }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-stone-walk-'))
  const bot = new EE(); bot.version = '1.21.6'; bot.username = 'fixer-test'
  bot.entity = { position: new Vec3(0.5, 64, 0.5), onGround: true, yaw: 0 }
  const items = () => Object.entries(bag).filter(([, n]) => n > 0).map(([name, count]) => ({ name, count }))
  bot.inventory = { items, slots: [], emptySlotCount: () => 30 }
  bot.pathfinder = { setMovements() {}, setGoal() {} }; bot.clickWindow = async () => {}; bot.equip = async () => {}; bot.unequip = async () => {}
  bot.registry = require('minecraft-data')('1.21.6')
  bot.time = { day: 3, timeOfDay: 6000 }; bot.health = 20; bot.food = 20
  // the nearest loaded table within maxDistance (the craft asks for 4 blocks, the gates for 48)
  bot.findBlock = ({ maxDistance = 16 } = {}) => (table && bot.entity.position.distanceTo(TABLE) <= maxDistance ? { name: 'crafting_table', position: TABLE } : null)
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) }, log() {}, say() {}, treefarm: null,
    nav: { reach: {}, nav: {}, goto: async () => ({ ok: false, err: 'no path' }) } }
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  const G = makeGoals(S, {}, api, () => {})
  return { S, G, dispose: () => { try { G.dispose && G.dispose() } catch {} } }
}

test('a known table no walk reaches: once the craft walked there and got nowhere, the stone-tools step is not due again', async () => {
  const r = rig({ bag: { wooden_pickaxe: 1, cobblestone: 8, stick: 2 } })
  try {
    const step = r.G.steps.find(s => s.id === 'stone-tools')
    assert.equal(step.need(), true, 'precondition: two sticks, cobblestone and a table known within 48 blocks: the step is due')
    const table = await r.S.ensureTable()      // the walk the stone craft makes: the navigator finds no path, and no planks make a new table
    assert.equal(table, null, 'the walk got nowhere and the bag has no planks for a new table')
    assert.equal(step.need(), false, 'the walk got nowhere, so the table is not known: the step is not due again (it failed in about a second and the picker ran it again)')
  } finally { r.dispose() }
})

test('the same walk: once it got nowhere, a known table does not make the wooden-tools step due again', async () => {
  const r = rig({ bag: { oak_planks: 5 } })
  try {
    const wooden = r.G.steps.find(s => s.id === 'wooden-tools')
    assert.equal(wooden.need(), true, 'precondition: five planks and a table known within 48 blocks: the step is due')
    assert.equal(await r.S.ensureTable(), null, 'the walk got nowhere and five planks cannot make a new table')
    assert.equal(wooden.need(), false, 'the walk got nowhere, so the table is not known: the step is not due again at once')
  } finally { r.dispose() }
})

test('control: a table in the bag makes the stone-tools step due whatever the walks did', () => {
  const r = rig({ bag: { wooden_pickaxe: 1, cobblestone: 3, stick: 2, crafting_table: 1 }, table: false })
  try {
    const step = r.G.steps.find(s => s.id === 'stone-tools')
    assert.equal(step.need(), true, 'the table is in the bag and the sticks and cobblestone are there: the step should be due')
  } finally { r.dispose() }
})
