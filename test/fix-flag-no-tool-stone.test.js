// Work order flag-no-tool (ozo 12:47Z and 14:52Z, smeo 14:15Z and 16:25Z): with no pickaxe in the bag the no_tool flag counted "stone with bare hand" x9 a run,
// and "cobblestone with wooden_sword" and "snow with stone_sword" in the same windows. The stone step (brain/autopilot/goals.js) runs whenever the bot has no
// pickaxe, and it gathers stone, cobblestone and deepslate with S.gather, which calls S.mine with dig and escalate on. S.mine then starts S.approach,
// whose S.goto passes startAtDig (dig on and escalate on), so the navigator goes straight into its dig mode (brain/nav/reach.js escalate). In that mode the
// pathfinder breaks the stone and snow on the route with whatever is in hand: its bestHarvestTool is S.toolFor (brain/autopilot/skills.js), which finds
// no pickaxe. Only after the walk does S.digBlock refuse the target itself (S.equipFor: no tool in the bag drops it).
// The fix: S.mine asks the same question S.equipFor asks, before it walks anywhere, and a block no tool in the bag drops is not walked to.
// This drives the real S.gather and S.mine (skills.js) on a made-up bot with the stone step's own arguments. Only the navigator is faked: in dig mode it breaks
// the block on the route with what is in hand, then leaves the bot beside the target, as the pathfinder does.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const EE = require('events')
const { Vec3 } = require('vec3')
const data = require('minecraft-data')('1.21.6')
const makeSkills = require('../brain/autopilot/skills')

const key = (p) => `${p.x},${p.y},${p.z}`
const TARGET = new Vec3(2, 64, 0)     // the block the step gathers: five blocks from the bot, out of reach and not in view
const WALL = new Vec3(1, 64, 0)       // a block on the route between them

// bag: item name -> count. target: the block name the test gathers. wall: the block name on the route, or null for an open route
function rig({ bag = {}, target = 'stone', wall = 'stone' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-no-tool-stone-'))
  const bot = new EE(); bot.version = '1.21.6'; bot.username = 'fixer-test'
  bot.entity = { position: new Vec3(-3.5, 64, 0.5) }
  bot.heldItem = null; bot.entities = {}
  bot.inventory = { items: () => Object.entries(bag).filter(([, n]) => n > 0).map(([name, count]) => ({ name, count, type: data.itemsByName[name].id })), slots: [], emptySlotCount: () => 30 }
  bot.registry = data
  bot.pathfinder = { setMovements() {}, setGoal() {} }
  bot.equip = async (it) => { bot.heldItem = it }; bot.unequip = async () => { bot.heldItem = null }; bot.lookAt = async () => {}; bot.clickWindow = async () => {}
  const world = new Map([[key(TARGET), target]]); if (wall) world.set(key(WALL), wall)
  const blk = (p) => {
    const n = world.get(key(p)) || 'air', def = data.blocksByName[n]
    return { name: n, position: new Vec3(p.x, p.y, p.z), boundingBox: n === 'air' ? 'empty' : 'block', harvestTools: def && def.harvestTools ? def.harvestTools : undefined,
      digTime: (tool) => (tool ? 1000 : 5000) }
  }
  const dug = []                                          // every block the bot broke: the block, and what was in hand
  bot.dig = async (b) => { dug.push(`${b.name} with ${bot.heldItem ? bot.heldItem.name : 'bare hand'}`); world.set(key(b.position), 'air') }
  const walks = []                                        // the go-to options S.goto handed the navigator
  const nav = {
    reach: {}, nav: { satisfied: () => true },
    goto: async (goal, opts) => {
      walks.push(opts)
      if (!opts.startAtDig) return { ok: false, err: 'no path' }
      // dig mode: the pathfinder breaks the block on the route with what is in hand, then stands beside the target
      if (world.get(key(WALL)) && world.get(key(WALL)) !== 'air') await bot.dig(blk(WALL), true)
      bot.entity.position = new Vec3(1.5, 64, 0.5)
      return { ok: true }
    },
  }
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) }, log() {}, say() {}, treefarm: null, nav }
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  S.block = blk; S.isAir = (b) => !b || b.name === 'air'
  S.canSee = () => !world.get(key(WALL)) || world.get(key(WALL)) === 'air'
  S.seen = (re) => [TARGET].map(blk).filter(b => re.test(b.name))
  return { S, dug, walks, world }
}

test('the stone step with no pickaxe does not walk to stone: its walk would break the stone on the route by hand, and no tool drops it', async () => {
  const { S, dug, walks } = rig({ bag: { wooden_sword: 1 } })
  const got = await S.gather(/^(stone|cobblestone|deepslate)$/, 24, { radius: 40, ms: 120000 })
  assert.deepStrictEqual(dug, [], `the bot broke ${dug.length} block(s) by hand on the way to the stone: ${dug.join(', ')}`)
  assert.deepStrictEqual(walks, [], 'no walk to the stone is started when the bag holds no tool that drops it')
  assert.strictEqual(got, 0, 'nothing is gathered with no pickaxe')
})

test('control: with a stone pickaxe in the bag the same stone is walked to and mined with the pickaxe', async () => {
  const { S, dug } = rig({ bag: { stone_pickaxe: 1 }, wall: null })
  const got = await S.gather(/^(stone|cobblestone|deepslate)$/, 24, { radius: 40, ms: 120000 })
  assert.strictEqual(got, 1, 'the stone is mined')
  assert.deepStrictEqual(dug, ['stone with stone_pickaxe'], 'the stone is broken with the pickaxe that drops it')
})

test('control: a block that needs no tool (oak log) is still walked to and cut with an empty bag', async () => {
  const { S, dug, walks } = rig({ bag: {}, target: 'oak_log', wall: null })
  const got = await S.gather(/_log$/, 1, { radius: 40, ms: 120000 })
  assert.ok(walks.length > 0, 'the walk to the log is started')
  assert.strictEqual(got, 1, 'the log is cut by hand')
  assert.deepStrictEqual(dug, ['oak_log with bare hand'])
})
