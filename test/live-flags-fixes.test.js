// The three live failure modes behind most of the repeated_failure flags in OzoGo444's and Smeo444's telemetry (brain/state/telemetry/flags.jsonl,
// 2026-12-01/02), each driven through the real code with a made-up bot; only the navigator, goSurface and the world are stubs.
//  1. hunt-memory from underground: Smeo444 at 1096,34,2503 logged 17 noPath in 5 min. need() counted the surface sightings (up to 30 of them)
//     as huntable from y34, run() walked toward one, failed, forgot only that one, and the next run walked at the next.
//     On the surface the same one-at-a-time forgetting gave 14 noPath in 5 min at a herd behind a cliff (OzoGo444 at 1085,80,2362).
//  2. explore under a roof: OzoGo444 at 985,34,2557 with 5 HP, 'explore idle 1322s' (7 'standing still for 120s'). goSurface could not get it up,
//     and explore still ran eight escalating surface walks (up to 160 s each) from inside the rock.
//  3. cannot_harvest: stone, cobblestone, sandstone and coal ore dug with a torch, planks, a ladder, a sword or an axe in hand, some of them with a
//     pickaxe in the bag (the equip did not take, or another routine took the hand while it was in flight), others with no pickaxe at all.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')
const data = require('minecraft-data')('1.21.6')

// ------------------------------------------------------------------------------------------------------------------------------------------
// 1. hunt-memory (brain/autopilot/plan.js)
// ------------------------------------------------------------------------------------------------------------------------------------------

// pos: where the bot stands; sky: whether it sees the sky; animals: cows in view as [x, y, z]; remembered: sightings as [x, y, z];
// walk: what each go-to answers
function huntRig({ pos, sky, animals = [], remembered = [], walk = { ok: true } }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-flags-hunt-'))
  // stone up to y63, air above: no water anywhere, so every sighting is 'dry'
  const block = (x, y, z) => { const name = y >= 64 ? 'air' : 'stone'; return { name, boundingBox: name === 'stone' ? 'block' : 'empty', position: new Vec3(x, y, z) } }
  const bot = new EventEmitter()
  bot.entity = { position: pos.clone(), onGround: true, yaw: 0 }
  bot.time = { day: 3, timeOfDay: 2000 }
  bot.health = 20; bot.food = 20; bot.username = 'live-flags-test'
  bot.entities = {}
  animals.forEach(([x, y, z], i) => { bot.entities[i + 1] = { id: i + 1, name: 'cow', position: new Vec3(x + 0.5, y, z + 0.5), height: 1.4, isValid: true } })
  bot.registry = { blocksArray: [], blocksByName: {}, blocksByStateId: {} }
  bot.world = { getBlockStateId: () => null }
  bot.blockAt = (p) => block(p.x, p.y, p.z)
  bot.findBlocks = () => []
  bot.controlState = {}; bot.setControlState = () => {}; bot.clearControlStates = () => {}; bot.lookAt = async () => {}
  const walks = [], kills = []
  const base = {
    bot, _gotoNoShaft: true,
    goals: { GoalNear: class { constructor (x, y, z, r) { Object.assign(this, { x, y, z, r }) } }, GoalNearXZ: class { constructor (x, z, r) { Object.assign(this, { x, z, r }) } }, GoalFollow: class { constructor (e, r) { Object.assign(this, { e, r }) } } },
    v: (x, y, z) => new Vec3(x, y, z), dist: (p) => bot.entity.position.distanceTo(p),
    block: (p) => block(p.x, p.y, p.z), isAir: (b) => !!b && b.name === 'air', isLiquid: () => false, isWaterish: (b) => !!b && b.name === 'water',
    passable: (b) => !!b && b.boundingBox === 'empty', solid: (b) => !!b && b.boundingBox === 'block',
    foodPoints: () => 0, rawFood: () => 0, items: () => [], count: () => 0, freeSlots: () => 20, toolTier: () => 3,
    isNight: () => false, skyVisible: () => sky,
    goto: async (goal) => { walks.push(goal); return walk },
    kill: async (e) => { kills.push(e) },
    pickup: async () => {},
    check () {}, wait: async () => {}, say () {}, aborted: () => false, isAbort: () => false, stepDeadline: 0,
  }
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  const prevReg = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  const G = require('../brain/autopilot/goals')(S, {}, api, () => {})
  G.state.home = [0, 64, 0]
  require('../brain/autopilot/plan')(G, S, {}, api, () => {})
  const step = G.steps.find(s => s.id === 'hunt-memory')
  const remember = (list) => { G.state.animalSeen = list.map(([x, y, z]) => [x, y, z, 'cow', Date.now()]) }
  remember(remembered)
  return {
    G, step, walks, kills, remember,
    dispose: () => { try { G.dispose && G.dispose() } catch {} if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg }
  }
}

// 30 surface sightings in three herds of ten (the memory holds at most 30), 20-60 blocks from the bot
const HERDS = [[20, 0], [-25, 30], [10, -45]]
const thirty = (y = 64) => HERDS.flatMap(([hx, hz]) => Array.from({ length: 10 }, (_, i) => [hx + (i % 5), y, hz + Math.floor(i / 5) * 2]))

test('hunt-memory underground: 30 remembered surface animals are not walked to from y34 under the rock (no noPath spam)', async () => {
  const r = huntRig({ pos: new Vec3(0.5, 34, 0.5), sky: false, remembered: thirty() })
  try {
    assert.equal(r.step.need(), false, 'the step is due underground with only surface sightings: each run walks at one with no path (17 noPath in 5 min, Smeo444 y34)')
    // even run straight away, again and again (a brief or a stale pick), no walk toward the surface is started
    for (let i = 0; i < 30; i++) await r.step.run()
    assert.equal(r.walks.length, 0, `${r.walks.length} walks toward surface sightings from y34 under the rock`)
    assert.equal(r.G.state.animalSeen.length, 30, 'the surface sightings are kept for when the bot is back up')
  } finally { r.dispose() }
})

test('hunt-memory underground: a cave animal at the bot\'s own level is still hunted', async () => {
  const r = huntRig({ pos: new Vec3(0.5, 34, 0.5), sky: false, animals: [[6, 34, 2]], remembered: [...thirty(), [6, 34, 2]].slice(-30) })
  try {
    assert.equal(r.step.need(), true, 'a cow in the cave at y34 is in reach of a walk: the step should be due')
    assert.equal(await r.step.run(), true)
    assert.equal(r.walks.length, 1)
    assert.equal(r.walks[0].y, 34, 'the walk went to a surface sighting, not the cave cow')
    assert.deepEqual(r.kills.map(e => e.id), [1])
  } finally { r.dispose() }
})

test('hunt-memory on the surface: a reachable remembered cow is still walked to and hunted', async () => {
  const r = huntRig({ pos: new Vec3(0.5, 64, 0.5), sky: true, animals: [[20, 64, 0]], remembered: thirty() })
  try {
    assert.equal(r.step.need(), true, 'surface hunting is due with surface sightings')
    assert.equal(await r.step.run(), true, 'the walk arrived: the cow in view should be hunted')
    assert.equal(r.walks.length, 1)
    assert.deepEqual(r.kills.map(e => e.id), [1])
  } finally { r.dispose() }
})

test('hunt-memory on the surface with no path: one failed walk per herd, not one per sighting, and re-sightings of that herd wait', async () => {
  const r = huntRig({ pos: new Vec3(0.5, 64, 0.5), sky: true, remembered: thirty(), walk: { ok: false, err: 'nopath' } })
  try {
    for (let i = 0; i < 30 && r.step.need(); i++) assert.equal(await r.step.run(), false, 'a walk with no path is a failed run')
    assert.ok(r.walks.length <= HERDS.length, `${r.walks.length} failed walks for ${HERDS.length} herds: the sightings are dropped one at a time (14 noPath in 5 min)`)
    assert.equal(r.step.need(), false, 'every herd had no path: the step should not be due')
    // the sighting timer sees the same herds again 10 s later: they are not walked at again straight away
    r.remember(thirty())
    assert.equal(r.step.need(), false, 'the herds whose walks just found no path are due again as soon as they are seen again')
  } finally { r.dispose() }
})

// ------------------------------------------------------------------------------------------------------------------------------------------
// 2. explore under a roof (brain/autopilot/goals.js)
// ------------------------------------------------------------------------------------------------------------------------------------------

// surface: what goSurface answers (it moves nothing); walk: what each go-to answers; pos and sky: where the bot is
function exploreRig({ surface = 'stuck: false', walk = { ok: false, err: 'nopath' }, pos = new Vec3(985.5, 34, 2557.5), sky = false }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-flags-explore-'))
  const bot = new EventEmitter()
  bot.time = { day: 1, timeOfDay: 6000 }; bot.health = 5; bot.food = 13
  bot.entity = { position: pos.clone() }
  const walks = [], climbs = [], ends = []
  const base = {
    bot, goals: { GoalNear: function (x, y, z, r) { Object.assign(this, { x, y, z, r }) }, GoalXZ: function (x, z) { Object.assign(this, { x, z }) } },
    v: (x, y, z) => new Vec3(x, y, z), isNight: () => false, nightHold: false, skyVisible: () => sky, dist: (p) => bot.entity.position.distanceTo(p),
    check () {}, wait: async () => {}, count: () => 0,
    goto: async (goal, o) => { walks.push({ x: goal.x, z: goal.z, o }); return walk },
  }
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const M = { goSurface: async () => { climbs.push(surface); return surface } }
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  const G = require('../brain/autopilot/goals')(S, M, api, () => {})
  G.steps.length = 0                                  // no routine step is due: the idle branch runs explore
  G.onStepEnd = (e) => ends.push(e)
  return { G, walks, climbs, ends }
}

for (const surface of ['stuck: false', 'already up (at the shaft entry)']) {
  test(`explore underground after goSurface says '${surface}': one plain walk, not eight escalating surface walks, then a clean fail`, async () => {
    const r = exploreRig({ surface })
    await r.G.step()
    assert.equal(r.G.lastStep, 'explore')
    assert.equal(r.walks.length, 1, `${r.walks.length} walks from under the rock after the way up failed (8 escalating walks of up to 160 s each: 'explore idle 1322s')`)
    assert.equal(r.walks[0].o.escalate, false, 'the walk from under the rock escalates: nav digs through the rock toward a surface point')
    assert.equal(r.climbs.length, 1, 'goSurface ran again right after explore had just found no way up')
    assert.deepEqual(r.ends.map(e => e.out), ['fail'], 'the run should end as a fail (so it is not counted as progress)')
    assert.match(r.ends[0].why || '', /underground/, 'the result line should say the bot is stuck underground')
    // the next pass, moments later at the same spot: neither the climb nor the walk is repeated yet
    await r.G.step()
    assert.equal(r.walks.length, 1, 'the next pass walked again from the same spot')
    assert.equal(r.climbs.length, 1, 'the next pass climbed again from the same spot')
    assert.deepEqual(r.ends.map(e => e.out), ['fail', 'fail'])
  })
}

test('explore underground: once the hold-off is over the way up is tried again (no permanent give-up)', async () => {
  const r = exploreRig({})
  await r.G.step()
  r.G.exploreStuck.at -= 4 * 60000
  await r.G.step()
  assert.equal(r.climbs.length, 2, 'the way up was not tried again after the hold-off')
  assert.equal(r.walks.length, 2)
})

test('explore underground: a plain walk that does find a way through the cave still counts', async () => {
  const r = exploreRig({ walk: { ok: true } })
  await r.G.step()
  assert.equal(r.walks.length, 1)
  assert.deepEqual(r.ends.map(e => e.out), ['ok'])
})

test('control: explore on the surface still tries all eight headings, escalating, when none walks', async () => {
  const r = exploreRig({ pos: new Vec3(0.5, 70, 0.5), sky: true })
  await r.G.step()
  assert.equal(r.climbs.length, 0)
  assert.equal(r.walks.length, 8, 'surface explore lost its headings')
  assert.ok(r.walks.every(w => w.o.escalate === true), 'surface explore should still escalate')
})

test('control: explore on the surface stops at the first heading that walks', async () => {
  const r = exploreRig({ pos: new Vec3(0.5, 70, 0.5), sky: true, walk: { ok: true } })
  await r.G.step()
  assert.equal(r.walks.length, 1)
  assert.deepEqual(r.ends.map(e => e.out), ['ok'])
})

// ------------------------------------------------------------------------------------------------------------------------------------------
// 3. cannot_harvest (brain/autopilot/skills.js, brain/mining/tools.js)
// ------------------------------------------------------------------------------------------------------------------------------------------

const makeSkills = require('../brain/autopilot/skills')
const item = (name, count = 1) => ({ name, count, type: data.itemsByName[name].id })
// a block as the registry has it: its harvest list, and a dig time that is quicker with a tool on that list
const realBlock = (name, at = new Vec3(1, 64, 0)) => {
  const def = data.blocksByName[name]
  return { name, type: def.id, position: at, boundingBox: 'block', harvestTools: def.harvestTools || undefined, digTime: (t) => (t != null && def.harvestTools && def.harvestTools[t] ? 600 : 7500) }
}

// bag: item names; held: the item in hand at the start; steal: how many raw equips another routine undoes (it puts `held` back in hand: the
// torch placer, the ladder, a scaffold block). skills.js wraps bot.equip with one checked retry of its own, so steal 2 is a hand lost through
// one whole S-level equip. lookSteal: how many times the hand is taken during the look at the block, after the equip took
function skillsRig({ bag, held = null, steal = 0, lookSteal = 0 }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-flags-dig-'))
  const items = bag.map(n => item(n))
  const bot = new EventEmitter(); bot.version = '1.21.6'; bot.username = 'live-flags-test'
  bot.entity = { position: new Vec3(0.5, 64, 0.5) }
  bot.entities = {}
  bot.heldItem = held ? items.find(i => i.name === held) : null
  const heldAtStart = bot.heldItem
  bot.inventory = { items: () => items, slots: [], emptySlotCount: () => 30 }
  bot.registry = data
  bot.pathfinder = { setMovements () {}, setGoal () {} }
  let stolen = steal
  bot.equip = async (it) => { bot.heldItem = it; if (stolen > 0) { stolen--; bot.heldItem = heldAtStart } }
  let lookStolen = lookSteal
  bot.unequip = async () => { bot.heldItem = null }; bot.clickWindow = async () => {}
  bot.lookAt = async () => { if (lookStolen > 0) { lookStolen--; bot.heldItem = heldAtStart } }
  const dug = []
  bot.dig = async (b) => { dug.push(`${b.name} with ${bot.heldItem ? bot.heldItem.name : 'bare hand'}`) }
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) }, log () {}, say () {}, treefarm: null }
  const S = makeSkills({ bot, api, log () {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  S.isAir = (b) => !b || b.name === 'air'
  S.block = (p) => ({ name: 'air', position: p, boundingBox: 'empty' })      // the block is gone after the dig
  S.canSee = () => true
  S.isEstablished = () => false
  return { S, bot, dug }
}

const NEEDS_PICK = ['stone', 'cobblestone', 'sandstone', 'coal_ore']

for (const name of NEEDS_PICK) {
  for (const held of ['torch', 'oak_planks', 'ladder']) {
    test(`S.digBlock: ${name} with a stone pickaxe in the bag and a ${held} put back in hand through the equip is dug with the pickaxe`, async () => {
      const r = skillsRig({ bag: ['stone_pickaxe', held, 'wooden_sword'], held, steal: 2 })
      const ok = await r.S.digBlock(realBlock(name))
      assert.deepEqual(r.dug, [`${name} with stone_pickaxe`], `dug: ${r.dug.join(', ') || 'nothing'} (cannot_harvest: ${name} with ${held}, pickaxe in the bag)`)
      assert.equal(ok, true)
    })
  }
  // (an ore keeps its older rule: a hand that changed during the look refuses the dig, as the ore task's owner may have changed; never the torch)
  const ore = /_ore$/.test(name)
  test(`S.digBlock: ${name} whose pickaxe is swapped for a torch while the bot looks at it is ${ore ? 'refused' : 'dug with the pickaxe'}, never dug with the torch`, async () => {
    const r = skillsRig({ bag: ['stone_pickaxe', 'torch'], held: 'torch', lookSteal: 1 })
    const ok = await r.S.digBlock(realBlock(name))
    assert.deepEqual(r.dug, ore ? [] : [`${name} with stone_pickaxe`], `dug: ${r.dug.join(', ') || 'nothing'} (cannot_harvest: ${name} with torch, pickaxe in the bag)`)
    assert.equal(ok, !ore)
  })
}

test('S.digBlock: a hand that never takes the pickaxe refuses the dig rather than breaking stone for nothing', async () => {
  const r = skillsRig({ bag: ['stone_pickaxe', 'torch'], held: 'torch', steal: 99 })
  assert.equal(await r.S.digBlock(realBlock('stone')), false)
  assert.deepEqual(r.dug, [], `stone dug with ${r.dug.join(', ')}`)
})

for (const name of NEEDS_PICK) {
  test(`no pickaxe in the bag: ${name} is not dug for nothing by S.digBlock or S.mine (sword, axe, planks, torch only)`, async () => {
    const r = skillsRig({ bag: ['wooden_sword', 'wooden_axe', 'oak_planks', 'torch'], held: 'wooden_sword' })
    assert.equal(await r.S.digBlock(realBlock(name), { force: true }), false, `S.digBlock dug ${name} with no pickaxe`)
    assert.equal(await r.S.mine(realBlock(name)), false, `S.mine took on ${name} with no pickaxe`)
    assert.deepEqual(r.dug, [], `dug ${r.dug.join(', ')}`)
  })
}

test('control: a block that needs no tool (dirt, oak log) is still dug with no tool in the bag', async () => {
  const r = skillsRig({ bag: ['torch'], held: 'torch' })
  assert.equal(await r.S.digBlock(realBlock('dirt')), true)
  assert.equal(await r.S.digBlock(realBlock('oak_log')), true)
  assert.equal(r.dug.length, 2)
})

for (const name of NEEDS_PICK) {
  test(`any dig (the pathfinder's, nav's escalation): ${name} with a torch in hand and a pickaxe in the bag gets the pickaxe first`, async () => {
    const r = skillsRig({ bag: ['torch', 'wooden_pickaxe', 'stone_pickaxe'], held: 'torch' })
    await r.bot.dig(realBlock(name), true)
    assert.deepEqual(r.dug, [`${name} with stone_pickaxe`], `the raw dig broke ${r.dug.join(', ')} (cannot_harvest with a pickaxe in the bag)`)
  })
}

test('the raw dig guard never refuses: an escape dig with no pickaxe still runs (entomb, breath, a dig out)', async () => {
  const r = skillsRig({ bag: ['torch'], held: 'torch' })
  await r.bot.dig(realBlock('stone'), true)
  assert.deepEqual(r.dug, ['stone with torch'])
})

test('the raw dig guard is installed once: a second skills load (hot reload) does not stack guards or lose the real dig', async () => {
  const r = skillsRig({ bag: ['torch', 'stone_pickaxe'], held: 'torch' })
  const api = { statePath: (f) => path.join(os.tmpdir(), f), profile: { get: () => ({ role: 'hillclimber', steps: null }) }, log () {}, say () {}, treefarm: null }
  makeSkills({ bot: r.bot, api, log () {} }); clearInterval(r.bot._resyncTimer); clearInterval(r.bot._hotbarTimer)
  await r.bot.dig(realBlock('stone'), true)
  assert.deepEqual(r.dug, ['stone with stone_pickaxe'])
})

const makeMiningTools = require('../brain/mining/tools')
function miningRig({ bag, held = null, steal = 0 }) {
  const items = bag.map(n => item(n))
  const bot = { registry: data, inventory: { items: () => items }, heldItem: held ? items.find(i => i.name === held) : null }
  const heldAtStart = bot.heldItem
  let stolen = steal
  bot.equip = async (it) => { bot.heldItem = it; if (stolen > 0) { stolen--; bot.heldItem = heldAtStart } }
  return { bot, tools: makeMiningTools({ bot, limits: {} }) }
}

for (const name of NEEDS_PICK) {
  test(`mining tools: ${name} with a torch put back in hand during the equip ends with the pickaxe in hand`, async () => {
    const m = miningRig({ bag: ['torch', 'stone_pickaxe'], held: 'torch', steal: 1 })
    assert.equal(await m.tools.equipFor(realBlock(name)), true)
    assert.equal(m.bot.heldItem.name, 'stone_pickaxe', `the mining engine digs ${name} with ${m.bot.heldItem.name}`)
  })
}

test('mining tools: an equip that never takes reports no tool (the engine leaves the block), not a dig with the torch', async () => {
  const m = miningRig({ bag: ['torch', 'stone_pickaxe'], held: 'torch', steal: 99 })
  assert.equal(await m.tools.equipFor(realBlock('stone')), false)
})

test('mining tools: no pickaxe, no tool for stone; a pickaxe is not chosen for a snow layer (only a shovel drops it)', async () => {
  const none = miningRig({ bag: ['torch', 'wooden_sword'], held: 'torch' })
  assert.equal(none.tools.choose(realBlock('stone')), null)
  assert.equal(await none.tools.equipFor(realBlock('stone')), false)
  const pick = miningRig({ bag: ['stone_pickaxe'] })
  assert.equal(pick.tools.choose(realBlock('snow')), null, 'a pickaxe was chosen for snow: it drops nothing (cannot_harvest snow)')
  const shovel = miningRig({ bag: ['stone_pickaxe', 'wooden_shovel'] })
  assert.equal(shovel.tools.choose(realBlock('snow')).name, 'wooden_shovel')
  assert.equal(pick.tools.choose(realBlock('stone')).name, 'stone_pickaxe', 'control: stone still gets the pickaxe')
})
