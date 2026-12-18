'use strict'
// Live LAN 62616 (9fbe4f5, 2026-12-17): OzoGo444 restarted inside its own 1x2 cobblestone shelter at hp 5 / food 13 with 2 rotten flesh and no
// pickaxe. entomb's `placed` was in memory only, so seal() said {"ok":true,"placed":0,"roof":true}, the wait ran out, "entomb exit: false" and it
// stayed walled in for good. Meanwhile a skeleton 3.5 and a creeper 3.6 blocks off BEHIND the walls made brain/plugins' _eatBlocked (straight-line
// distance) say "a mob in reach", so eat() returned false silently 90 times in 5 minutes and the rotten flesh was never eaten.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Vec3 } = require('vec3')
const { mockBot } = require('./mock-bot')
const { makeEntomb, planEscape, enclosed } = require('../brain/safety/entomb')
const { rig, addMob, until, wait } = require('./safety.combat.helpers')

const tmpFile = (name) => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'shelter-escape-')), name)
const floor = (bot, r = 8) => { for (let x = -r; x <= r; x++) for (let z = -r; z <= r; z++) bot.setBlock(x, 63, z, 'stone') }
// the live shelter: cobblestone on all 4 sides at feet and head level and a roof, the bot standing at 0,64,0
function box(bot, name = 'cobblestone') {
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const dy of [0, 1]) bot.setBlock(dx, 64 + dy, dz, name)
  bot.setBlock(0, 66, 0, name)
}
function digOps(bot) {
  bot.dug = []
  bot.dig = async (b) => { bot.dug.push({ at: [b.position.x, b.position.y, b.position.z], name: b.name, hand: bot.heldItem ? bot.heldItem.name : null }); bot.setBlock(b.position.x, b.position.y, b.position.z, 'air') }
  bot.placeBlock = async (ref, face) => {
    const t = ref.position.plus(face), held = bot.heldItem
    if (!held || !/cobblestone|stone|deepslate|dirt/.test(held.name)) throw new Error('not holding a block')
    if (bot.blockAt(t).name !== 'air') throw new Error('target not empty')
    bot.setBlock(t.x, t.y, t.z, held.name); bot.take(held.name, 1)
  }
}
const NO_PICK = ['wooden_axe', 'stone_axe', 'wooden_sword', 'ladder']

// ------------------------------------------------------------------------------------------------ bug 1: trapped after a restart
test('restart inside the shelter, no record of its blocks, no pickaxe: digOut opens a 1x2 exit through cobblestone, away from the chest, the lava and the mob', async () => {
  const bot = mockBot({ pos: [0.5, 64, 0.5], health: 5, food: 13 })
  for (const n of NO_PICK) bot.give(n); bot.give('cobblestone', 30); bot.give('rotten_flesh', 2)
  floor(bot); box(bot); digOps(bot)
  bot.setBlock(-1, 64, 0, 'chest'); bot.setBlock(-1, 65, 0, 'chest')      // west: a chest (never dug)
  bot.setBlock(0, 64, -2, 'lava')                                          // north: lava behind the wall (opening it lets the lava in)
  // skills.js's dig guard wraps bot.dig as in the live bot: it must not refuse a dig by hand
  bot.clickWindow = async () => {}
  const makeSkills = require('../brain/autopilot/skills')
  makeSkills({ bot, api: {}, log () {} }); clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  assert.ok(bot.dig._harvestGuard, 'the live dig guard is installed')
  const logs = []
  const zombie = new Vec3(4.5, 64, 0.5)                                      // east: a zombie 4 blocks off
  const e = makeEntomb({ bot, log: (m) => logs.push(m), sleep: () => Promise.resolve(), threats: () => [zombie] })
  // the live restart: seal() finds every side solid already and places nothing
  const r = await e.seal()
  assert.equal(r.ok, true); assert.equal(r.placed, 0); assert.equal(r.roof, true)
  assert.equal(await e.digOut(null), true, logs.join(' | '))
  assert.deepEqual(bot.dug.map(d => d.at), [[0, 65, 1], [0, 64, 1]], 'south: the only side with no chest, no lava next to it and no zombie')
  assert.ok(bot.dug.every(d => d.name === 'cobblestone' && !/pickaxe/.test(d.hand || '')), JSON.stringify(bot.dug))
  assert.equal(bot.blockAt(new Vec3(-1, 64, 0)).name, 'chest')
  assert.equal(bot.blockAt(new Vec3(0, 64, -1)).name, 'cobblestone', 'the wall in front of the lava stays')
  assert.equal(bot.blockAt(new Vec3(0, 64, -2)).name, 'lava')
  assert.ok(!enclosed(new Vec3(0, 64, 0), (x, y, z) => bot.blockAt(new Vec3(x, y, z))))
})

test('emergency exit planning refuses water, protected cells, ores and a drop of more than 2; nothing safe means no dig', () => {
  const bot = mockBot({ pos: [0.5, 64, 0.5] })
  floor(bot); box(bot, 'stone')
  const at = (x, y, z) => bot.blockAt(new Vec3(x, y, z))
  const here = new Vec3(0, 64, 0)
  bot.setBlock(1, 64, 0, 'iron_ore')                                       // east: an ore is no shelter block
  bot.setBlock(-1, 64, 1, 'water')                                         // south-west of the west/south cells: water touches both
  for (let y = 61; y <= 63; y++) bot.setBlock(0, y, -1, 'air')            // north: a 3-block drop under the exit
  const plan = planEscape(here, at, { isProtected: (p) => p.x === 0 && p.z === 1 })
  assert.equal(plan, null, JSON.stringify(plan))
  const open = planEscape(here, at, {})
  assert.equal(open, null, 'the water still blocks west and south, east is ore, north is a drop')
  bot.setBlock(0, 61, -1, 'stone')                                         // north: a 2-block drop is fine
  const north = planEscape(here, at, {})
  assert.deepEqual([north.side.x, north.side.z], [0, -1])
  // a side that is open over a void (a bridge) is no way out: still walled in; with a floor 2 below it is an exit
  assert.equal(enclosed(here, at), true)
  bot.setBlock(0, 64, -1, 'air'); bot.setBlock(0, 65, -1, 'air'); bot.setBlock(0, 61, -1, 'air')
  for (let y = 40; y <= 60; y++) bot.setBlock(0, y, -1, 'air')
  assert.equal(enclosed(here, at), true, 'open over a void')
  bot.setBlock(0, 62, -1, 'stone')
  assert.equal(enclosed(here, at), false, 'open with a floor 1 below the floor level')
})

test('the shelter blocks it placed survive a restart (state file) and are the ones dug out; a remembered cell that is now a chest is never dug', async () => {
  const file = tmpFile('safety-entomb.json')
  const bot = mockBot({ pos: [0.5, 64, 0.5], health: 6, food: 10 })
  bot.give('stone_pickaxe'); bot.give('cobblestone', 30)
  floor(bot); digOps(bot)
  const before = makeEntomb({ bot, sleep: () => Promise.resolve(), stateFile: file })
  const r = await before.seal()
  assert.ok(r.ok, JSON.stringify(r)); assert.equal(r.placed, 8)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).placed.length, 8)
  // restart: a new entomb object with nothing in memory
  const logs = []
  const after = makeEntomb({ bot, log: (m) => logs.push(m), sleep: () => Promise.resolve(), stateFile: file })
  assert.equal(after.state.placed.length, 8, 'remembered across the restart')
  assert.ok(logs.some(m => /remembered 8 shelter blocks/.test(m)))
  assert.equal((await after.seal()).placed, 0, 'the live restart: re-sealing places nothing')
  assert.equal(after.state.placed.length, 8, 're-sealing on the same spot keeps the record')
  assert.equal(await after.digOut(new Vec3(10, 64, 0)), true)
  assert.deepEqual(bot.dug.map(d => d.at), [[1, 65, 0], [1, 64, 0]], 'its own blocks on the side toward the target')
  assert.ok(!logs.some(m => /digging an exit/.test(m)), 'its own blocks, not the emergency exit')
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).placed.length, 6, 'the dug cells leave the record')

  // a second shelter whose remembered east column became a chest (Walter built there): that column is never dug, another side opens
  const file2 = tmpFile('safety-entomb.json')
  const bot2 = mockBot({ pos: [0.5, 64, 0.5] }); bot2.give('cobblestone', 30); floor(bot2); digOps(bot2)
  await makeEntomb({ bot: bot2, sleep: () => Promise.resolve(), stateFile: file2 }).seal()
  bot2.setBlock(1, 64, 0, 'chest'); bot2.setBlock(1, 65, 0, 'chest')
  const e2 = makeEntomb({ bot: bot2, sleep: () => Promise.resolve(), stateFile: file2 })
  assert.equal(await e2.digOut(new Vec3(10, 64, 0)), true)
  assert.equal(bot2.blockAt(new Vec3(1, 64, 0)).name, 'chest'); assert.equal(bot2.blockAt(new Vec3(1, 65, 0)).name, 'chest')
  assert.equal(bot2.dug.length, 2); assert.ok(bot2.dug.every(d => d.name === 'cobblestone'), JSON.stringify(bot2.dug))
})

test('the live sequence through the safety runtime: restarted in the box, "placed 0", the wait runs out, and "entomb exit: true" (not false)', async () => {
  const r = rig({ pos: [0.5, 64, 0.5], health: 5, food: 13, items: NO_PICK, config: { entombHoldMs: 300 } })
  const { bot, sched, slog, rt } = r
  bot.give('rotten_flesh', 2); bot.give('cobblestone', 30); box(bot); digOps(bot)
  bot.consume = async () => { bot.take(bot.heldItem.name, 1) }                 // eating heals nothing here: the wait times out
  addMob(bot, 7, 'skeleton', 4.0, 0.5)                                        // east, behind the wall
  try {
    assert.ok(await until(() => { rt.scan(); return slog.some(m => /entomb result: .*"ok":true,"placed":0/.test(m)) }, 6000), slog.join(' | '))
    assert.ok(await until(() => { rt.scan(); return slog.some(m => /entomb exit: /.test(m)) }, 8000), slog.join(' | '))
    assert.ok(slog.includes('entomb exit: true'), slog.filter(m => /entomb/.test(m)).join(' | '))
    assert.equal(bot.dug.length, 2, JSON.stringify(bot.dug))
    assert.ok(bot.dug.every(d => d.name === 'cobblestone' && d.at[0] <= 0), 'opened away from the skeleton: ' + JSON.stringify(bot.dug))
  } finally { rt.stop(); bot.health = 20; delete bot.entities[7]; await until(() => { rt.scan(); return !sched.running }, 4000) }
})

// ------------------------------------------------------------------------------------------------ bug 2: eating behind walls
function liveRig({ walled = true } = {}) {
  const r = rig({ pos: [0.5, 64, 0.5], health: 5, food: 13, items: ['wooden_sword', 'wooden_axe', 'ladder'], config: { entombHoldMs: 600000 } })
  r.bot.give('rotten_flesh', 2); r.bot.give('cobblestone', 30)
  if (walled) box(r.bot)
  r.bot.consume = async () => {
    const held = r.bot.heldItem && r.bot.heldItem.name
    r.bot.actions.push(['eat', held]); r.bot.take(held, 1); r.bot.food = Math.min(20, r.bot.food + 4)
  }
  // brain/plugins before this fix: any hostile within 5 blocks straight-line, walls or not
  r.bot._eatBlocked = () => Object.values(r.bot.entities).some(e => e.position.distanceTo(r.bot.entity.position) <= 5)
  return r
}
const ate = (bot) => bot.actions.filter(a => a[0] === 'eat').map(a => a[1])

test('walled in at hp 5 / food 13 with 2 rotten flesh, a skeleton 3.5 and a creeper 3.6 blocks off behind the walls: it eats the rotten flesh', async () => {
  const { bot, sched, slog, rt } = liveRig()
  addMob(bot, 7, 'skeleton', 4.0, 0.5)                                    // 3.5 blocks east, behind the cobblestone
  addMob(bot, 8, 'creeper', 0.5, 4.1)                                     // 3.6 blocks south, behind the cobblestone
  assert.equal(bot._eatBlocked(), true, 'the straight-line check calls them in reach')
  try {
    assert.ok(await until(() => { rt.scan(); return rt.status().entombed }, 6000), 'walls up (the restart: placed 0): ' + slog.join(' | '))
    assert.ok(await until(() => { rt.scan(); return ate(bot).includes('rotten_flesh') }, 6000), 'never ate: ' + slog.join(' | '))
    assert.ok(!slog.some(m => /eating held back/.test(m)), 'walled in, nothing held it back')
  } finally { rt.stop(); bot.health = 20; for (const id of [7, 8]) delete bot.entities[id]; await until(() => { rt.scan(); return !sched.running }, 4000) }
})

test('control: not walled in, a zombie 2.5 blocks off in the open: eating is held back (fight first) and that is logged, not silent', async () => {
  const { bot, slog, rt } = liveRig({ walled: false })
  addMob(bot, 9, 'zombie', 3.0, 0.5)
  try {
    assert.equal(await rt.eat(true), false)
    assert.deepEqual(ate(bot), [])
    assert.ok(slog.some(m => /eating held back: a hostile in reach \(fight first\), health 5, food 13/.test(m)), slog.join(' | '))
    // walled in (the walls keep it out) the same call eats
    assert.equal(await rt.eat(true, true), true)
    assert.deepEqual(ate(bot), ['rotten_flesh'])
  } finally { rt.stop() }
})

test('eating that keeps failing ends the recovery hold instead of pausing the tasks for 120 s on food it cannot eat', async () => {
  const { bot, said, slog, rt } = liveRig({ walled: false })
  addMob(bot, 9, 'zombie', 3.0, 0.5)
  try {
    for (let i = 0; i < 3; i++) assert.equal(await rt.eat(true), false)
    assert.ok(slog.some(m => /eating failed 3 times in a row/.test(m)), slog.join(' | '))
    rt.scan()
    assert.ok(said.some(t => /eating keeps failing: not recovering by waiting/.test(t)), said.join(' | '))
    assert.ok(slog.some(m => /recovery hold skipped/.test(m)), slog.join(' | '))
  } finally { rt.stop() }
})

test('brain/plugins _eatBlocked: an exposed zombie 2.5 blocks off blocks eating; a skeleton 3.5 blocks off behind a wall does not; a zombie 2 blocks off at a corner still does', async () => {
  const bot = mockBot({ pos: [0.5, 64, 0.5] })
  floor(bot)
  bot.loadPlugin = () => {}
  bot.autoEat = { setOpts () {}, enableAuto () {}, disableAuto () {}, eat: async () => {}, isEating: false }
  bot._ap = { S: { hostilesNear: (r) => Object.values(bot.entities).filter(e => e.position.distanceTo(bot.entity.position) <= r) } }
  const plugins = require('../brain/plugins')({ bot, log () {} })
  await plugins.start()
  try {
    addMob(bot, 1, 'zombie', 3.0, 0.5)
    assert.equal(bot._eatBlocked(), true, 'exposed zombie in reach')
    assert.equal(bot._eatBlocker().name, 'zombie')
    delete bot.entities[1]
    box(bot)
    addMob(bot, 2, 'skeleton', 4.0, 0.5)
    assert.equal(bot._eatBlocked(), false, 'skeleton behind cobblestone')
    addMob(bot, 3, 'zombie', 1.5, 2.0)
    assert.equal(bot._eatBlocked(), true, 'a melee mob within 2.2 blocks counts without a line (threat.js)')
  } finally { plugins.stop() }
})

// ================================================================================================ live LAN 62616, 7dc2757: the 0.1 s re-entomb loop
// #792 worked (rotten flesh eaten, bare-hand dig-out), then: 02:00:29 "entomb exit reason: waited, health 8, food 17", 18 s of digging stone by hand,
// 02:00:47.391 "entomb exit: true", 02:00:47.500 "entomb wanted" (0.109 s later), 02:00:48 the same two cells sealed again, on a loop. Four causes:
// the cooldown was stamped before the 18 s dig, a skeleton and a creeper in the next pocket behind rock counted as "hostile close", digOut left the
// bot standing in its pocket, and auto-eat's "No food specified" counted as "eating keeps failing".
const { Scheduler, PRIORITY } = require('../brain/scheduler')
const safehand = require('../brain/safehand')
const install = require('../brain/safety/runtime')
const { FAST } = require('./safety.combat.helpers')

// The safety runtime on a clock the test can move: clock.off is added to Date.now() (bot.dig below adds 9 s a cell, like stone by hand).
function clockRig({ health = 8, food = 17, items = ['wooden_sword', 'wooden_axe', 'ladder'], config = {}, world = null } = {}) {
  const bot = mockBot({ pos: [0.5, 64, 0.5], health, food })
  for (const i of items) bot.give(i)
  for (let x = -12; x <= 12; x++) for (let z = -12; z <= 12; z++) bot.setBlock(x, 63, z, 'stone')
  if (world) world(bot)
  bot.look = (yaw, pitch) => { bot.entity.yaw = yaw; bot.entity.pitch = pitch; return Promise.resolve() }
  bot.entity.effects = {}
  digOps(bot)
  const clock = { off: 0, digMs: 0 }
  const plainDig = bot.dig
  bot.dig = async (b) => { await plainDig(b); clock.off += clock.digMs }
  bot.consume = async () => { const h = bot.heldItem; bot.actions.push(['eat', h && h.name]); if (h) { bot.take(h.name, 1); bot.food = Math.min(20, bot.food + ((bot.registry.foodsByName[h.name] || {}).foodPoints || 0)) } }
  const now = () => Date.now() + clock.off
  const sched = new Scheduler({ graceMs: 100 })
  const said = [], slog = [], logs = []
  const rt = install({ bot, say: (t) => said.push(t), goals: bot.goals, scheduler: sched, PRIORITY, safehand: safehand({ bot }), slog: (m) => slog.push(m), log: (m) => logs.push(m), now, config: { ...FAST, ...config } })
  return { bot, sched, said, slog, logs, rt, clock, now }
}
async function endRig({ bot, sched, rt }) { rt.stop(); for (const k of Object.keys(bot.entities)) delete bot.entities[k]; bot.health = 20; await until(() => { rt.scan(); return !sched.running }, 4000) }
const wanted = (slog) => slog.filter(m => /^entomb wanted/.test(m)).length
// scan for `ms` of real time: the scan timer of the live bot runs every 300 ms, the test one every 25 ms
async function scanFor(rt, ms) { const t = Date.now(); while (Date.now() - t < ms) { rt.scan(); await wait(15) } }

// The live pocket, carved in solid stone (y 64-66, roof at 67): the bot's 1x1 cell at 0,64,0, a west tunnel it walked in by (or dug out to),
// a skeleton pocket east (cell 3,64,0: 3.0 blocks off, stone at x=2 between) and a creeper pocket south (cells 0,64,3-4: 3.6 blocks off, stone at z=2).
function livePocket({ westOpen = true } = {}) {
  return (bot) => {
    for (let x = -6; x <= 6; x++) for (let z = -6; z <= 6; z++) for (let y = 64; y <= 67; y++) bot.setBlock(x, y, z, 'stone')
    for (const y of [64, 65]) {
      bot.setBlock(0, y, 0, 'air')
      for (let x = -5; x <= -1; x++) bot.setBlock(x, y, 0, x === -1 && !westOpen ? 'cobblestone' : 'air')
      bot.setBlock(3, y, 0, 'air')
      bot.setBlock(0, y, 3, 'air'); bot.setBlock(0, y, 4, 'air')
    }
  }
}
const liveMobs = (bot) => { addMob(bot, 7, 'skeleton', 3.5, 0.5); addMob(bot, 8, 'creeper', 0.5, 4.1) }

// ------------------------------------------------------------------------------------------------ A: the cooldown is stamped after the dig
test('A: a dig-out that takes 18 s by hand (stone, no pickaxe): no wall-in 0.1 s or 5 s after "entomb exit: true"; a visible zombie still gets one after the 20 s cooldown', async () => {
  // food in the bag (regen possible): the plain 20 s cooldown, the one an 18 s stale stamp leaves only 2 s of
  const r = clockRig({ health: 8, food: 13, items: ['wooden_sword', 'wooden_axe'], config: { entombHoldMs: 300 } })
  const { bot, slog, rt, clock } = r
  bot.give('cobblestone', 30); bot.give('bread', 4)
  addMob(bot, 9, 'zombie', 6.5, 0.5)                                       // in the open, in sight: a real threat all along
  try {
    assert.ok(await until(() => { rt.scan(); return rt.status().entombed }, 6000), 'walled in: ' + slog.join(' | '))
    clock.digMs = 9000                                                     // from now on every cell dug takes 9 s of game time
    assert.ok(await until(() => { rt.scan(); return slog.includes('entomb exit: true') }, 8000), slog.filter(m => /entomb/.test(m)).join(' | '))
    assert.equal(bot.dug.length, 2, JSON.stringify(bot.dug))
    const before = wanted(slog)
    await scanFor(rt, 250)                                                 // 0.1 s later (and a bit more): the live loop sealed in here
    assert.equal(wanted(slog), before, 'walled in again right after the exit: ' + slog.filter(m => /entomb/.test(m)).join(' | '))
    assert.ok(slog.some(m => /entomb: no new wall-in for 20 s/.test(m)), slog.join(' | '))
    clock.off += 5000                                                      // 5 s after the dig ended (23 s after the tick that started it)
    await scanFor(rt, 150)
    assert.equal(wanted(slog), before, '5 s after the exit the cooldown must still hold (a stamp from before the 18 s dig ran out 2 s after it)')
    clock.off += 16000                                                     // 21 s after the exit: hurt, the zombie in sight, no shelter
    assert.ok(await until(() => { rt.scan(); return wanted(slog) > before }, 2000), 'the cooldown must end: ' + slog.slice(-8).join(' | '))
  } finally { await endRig(r) }
})

test('A2: no food (waiting cannot heal): 90 s without a wall-in after the exit, unless a hit lands after it (then 10 s)', async () => {
  const r = clockRig({ health: 8, food: 17, config: { entombHoldMs: 300 } })
  const { bot, slog, rt, clock } = r
  bot.give('cobblestone', 30)
  addMob(bot, 9, 'zombie', 6.5, 0.5)                                       // in sight: it can hurt us, so the wall-in is still allowed without food
  try {
    assert.ok(await until(() => { rt.scan(); return rt.status().entombed }, 6000), 'walled in: ' + slog.join(' | '))
    assert.ok(slog.some(m => /entomb wanted: .*no food to heal with but a hostile can hurt us/.test(m)), slog.join(' | '))
    clock.digMs = 9000
    assert.ok(await until(() => { rt.scan(); return slog.includes('entomb exit: true') }, 8000), slog.filter(m => /entomb/.test(m)).join(' | '))
    assert.ok(slog.some(m => /entomb exit reason: waited, health 8, food 17/.test(m)), 'the zombie in sight kept it in until the wait ran out: ' + slog.join(' | '))
    assert.ok(slog.some(m => /entomb: no new wall-in for 90 s \(10 s if hit\)/.test(m)), slog.join(' | '))
    const before = wanted(slog)
    clock.off += 60000
    await scanFor(rt, 150)
    assert.equal(wanted(slog), before, '60 s after a no-food exit: still no wall-in')
    bot.emit('entityHurt', bot.entity)                                     // the zombie lands a hit
    assert.ok(await until(() => { rt.scan(); return wanted(slog) > before }, 2000), 'hit after the exit: a wall-in is allowed again: ' + slog.slice(-6).join(' | '))
  } finally { await endRig(r) }
})

// ------------------------------------------------------------------------------------------------ B: mobs behind solid rock, no food
test('B: just out of the pocket, hp 8 / food 17, nothing to eat, a skeleton 3.0 and a creeper 3.6 blocks off behind solid rock: no wall-in', async () => {
  const r = clockRig({ world: livePocket({ westOpen: true }) })
  const { bot, slog, rt } = r
  bot.give('cobblestone', 30)
  liveMobs(bot)
  try {
    await scanFor(rt, 700)
    assert.equal(wanted(slog), 0, 'walled in against mobs that cannot see or reach it: ' + slog.join(' | '))
    assert.ok(slog.some(m => /entomb not wanted: no food to heal with and no hostile can hurt us \(skeleton 3\.0, creeper 3\.6/.test(m)), slog.join(' | '))
    assert.equal(rt.status().entombed, false)
  } finally { await endRig(r) }
})

test('B2: walled in with nothing to eat and only those two behind the rock (the zombie that sent it in is gone): the no-food exit comes, not the 150 s wait', async () => {
  const r = clockRig({ world: livePocket({ westOpen: true }), config: { entombHoldMs: 600000 } })
  const { bot, slog, rt } = r
  bot.give('cobblestone', 30)
  addMob(bot, 9, 'zombie', -3.5, 0.5)                                      // down the west tunnel, in sight: walls up
  liveMobs(bot)
  try {
    assert.ok(await until(() => { rt.scan(); return rt.status().entombed }, 6000), 'walled in: ' + slog.join(' | '))
    delete bot.entities[9]
    assert.ok(await until(() => { rt.scan(); return slog.some(m => /entomb exit: /.test(m)) }, 9000), 'stayed in behind walls with no food: ' + slog.filter(m => /entomb/.test(m)).join(' | '))
    assert.ok(slog.some(m => /entomb exit reason: no-regen, health 8, food 17/.test(m)), slog.join(' | '))
    assert.ok(slog.includes('entomb exit: true'), slog.join(' | '))
    const before = wanted(slog)
    await scanFor(rt, 300)
    assert.equal(wanted(slog), before, 'and it does not wall in again')
  } finally { await endRig(r) }
})

// ------------------------------------------------------------------------------------------------ C: real threats still get the wall-in
test('C: control, same pocket, same hp 8 and no food: a skeleton in sight down the tunnel, or a hit from behind the rock, still seals it in', async () => {
  const r = clockRig({ world: livePocket({ westOpen: true }) })
  const { bot, slog, rt } = r
  bot.give('cobblestone', 30)
  addMob(bot, 7, 'skeleton', -4.5, 0.5)                                    // west tunnel: a clear line
  try {
    assert.ok(await until(() => { rt.scan(); return wanted(slog) > 0 }, 2000), 'an archer in sight must still get the wall-in: ' + slog.join(' | '))
  } finally { await endRig(r) }
  const r2 = clockRig({ world: livePocket({ westOpen: true }) })
  r2.bot.give('cobblestone', 30)
  liveMobs(r2.bot)
  try {
    await scanFor(r2.rt, 200)
    assert.equal(wanted(r2.slog), 0)
    r2.bot.emit('entityHurt', r2.bot.entity)                               // something hit us (a hidden archer, a mob round the corner): hitWindowMs
    assert.ok(await until(() => { r2.rt.scan(); return wanted(r2.slog) > 0 }, 2000), 'a fresh hit must still get the wall-in: ' + r2.slog.join(' | '))
  } finally { await endRig(r2) }
  const r3 = clockRig({ world: (bot) => { livePocket({ westOpen: true })(bot); bot.setBlock(1, 64, 1, 'air'); bot.setBlock(1, 65, 1, 'air') } })
  r3.bot.give('cobblestone', 30)
  addMob(r3.bot, 9, 'zombie', 1.5, 1.5)                                    // the corner cell, 1.4 blocks off: melee reach without a side open
  try {
    assert.ok(await until(() => { r3.rt.scan(); return wanted(r3.slog) > 0 }, 2000), 'a zombie at the corner must still count: ' + r3.slog.join(' | '))
  } finally { await endRig(r3) }
})

// ------------------------------------------------------------------------------------------------ D: no food is not "eating keeps failing"
test('D: auto-eat loaded, nothing to eat in the bag at hp 8 / food 17: auto-eat is not asked, no "No food specified" spam, no "eating keeps failing"', async () => {
  const r = clockRig()
  const { bot, said, slog, logs, rt } = r
  let asked = 0
  bot.autoEat = { opts: { bannedFood: ['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish', 'chorus_fruit', 'suspicious_stew', 'golden_apple', 'enchanted_golden_apple'] }, eat: async () => { asked++; throw new Error("No food specified and couldn't find a choice in inventory!") } }
  try {
    for (let i = 0; i < 5; i++) assert.equal(await rt.eat(true), false)
    await scanFor(rt, 400)                                                 // the safety task's own maybeEat, every scan (eatGapMs 0)
    assert.equal(asked, 0, 'auto-eat asked with nothing it may eat')
    assert.ok(!logs.some(m => /auto-eat: No food specified/.test(m)), logs.join(' | '))
    assert.ok(!slog.some(m => /eating failed \d+ times in a row/.test(m)), slog.join(' | '))
    assert.ok(said.some(t => /no food on me: not recovering by waiting/.test(t)), said.join(' | '))
    assert.ok(!said.some(t => /eating keeps failing/.test(t)), said.join(' | '))
    assert.equal(said.filter(t => /no food on me\.$/i.test(t)).length <= 1, true, 'said once: ' + said.join(' | '))
    // only banned food (a spider eye) and no opts on the plugin: the fallback list keeps auto-eat out too
    delete bot.autoEat.opts
    bot.give('spider_eye')
    assert.equal(await rt.eat(true), false)
    assert.equal(asked, 0)
    // bread in the bag: auto-eat is the eater again
    bot.autoEat.eat = async () => { asked++ }
    bot.give('bread')
    assert.equal(await rt.eat(true), true)
    assert.equal(asked, 1)
  } finally { await endRig(r) }
})

test('D2: auto-eat that still throws "No food" (its list disagrees with ours) is logged once a minute and is not counted as a failed eat', async () => {
  const r = clockRig()
  const { bot, slog, logs, rt } = r
  bot.give('bread')
  bot.autoEat = { opts: { bannedFood: [] }, eat: async () => { throw new Error("No food specified and couldn't find a choice in inventory!") } }
  try {
    for (let i = 0; i < 4; i++) assert.equal(await rt.eat(true), false)
    assert.ok(!slog.some(m => /eating failed/.test(m)), slog.join(' | '))
    assert.equal(slog.filter(m => /auto-eat found nothing to eat/.test(m)).length, 1, slog.join(' | '))
    assert.ok(!logs.some(m => /^auto-eat: /.test(m)), logs.join(' | '))
    // any other auto-eat error is still a failed eat (the eatStuck path of #792 stays)
    bot.autoEat.eat = async () => { throw new Error('Eating timed out with a time of 3000 milliseconds!') }
    for (let i = 0; i < 3; i++) assert.equal(await rt.eat(true), false)
    assert.ok(slog.some(m => /eating failed 3 times in a row/.test(m)), slog.join(' | '))
  } finally { await endRig(r) }
})

// ------------------------------------------------------------------------------------------------ E: digOut steps out of the pocket
test('E: real prismarine-physics: digOut opens the 1x2 exit and the bot walks into it (out of its 1x1 pocket), every tick under 0.35 blocks', async () => {
  const { makeSim } = require('./nav.helpers')
  const sim = makeSim({ pos: [0.5, 64, 0.5] })
  try {
    sim.floor(-8, -8, 8, 8, 63)
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const dy of [0, 1]) sim.set(dx, 64 + dy, dz, 'cobblestone')
    sim.set(0, 66, 0, 'cobblestone')
    sim.set(-1, 64, 0, 'chest'); sim.set(-1, 65, 0, 'chest'); sim.set(0, 64, -1, 'chest'); sim.set(0, 65, -1, 'chest'); sim.set(1, 64, 0, 'chest'); sim.set(1, 65, 0, 'chest')
    await sim.settle(20)
    assert.deepEqual([sim.cell().x, sim.cell().y, sim.cell().z], [0, 64, 0])
    const dug = []
    sim.bot.dig = async (b) => { dug.push([b.position.x, b.position.y, b.position.z]); sim.clear(b.position.x, b.position.y, b.position.z); await sim.run(null, 3) }
    const logs = []
    const e = makeEntomb({ bot: sim.bot, log: (m) => logs.push(m), sleep: (ms) => sim.run(null, Math.max(1, Math.round(ms / 50))) })
    sim.maxStep = 0
    assert.equal(await e.digOut(null), true, logs.join(' | '))
    assert.deepEqual(dug, [[0, 65, 1], [0, 64, 1]], 'south: the only side without a chest')
    await sim.settle(10)
    const c = sim.cell()
    assert.deepEqual([c.x, c.y, c.z], [0, 64, 1], 'stepped into the exit: ' + logs.join(' | '))
    assert.ok(logs.some(m => /entomb: stepped out to 0,64,1/.test(m)), logs.join(' | '))
    assert.equal(sim.bot.controlState.forward, false, 'the forward key is released')
    assert.ok(sim.maxStep < 0.35, `largest step ${sim.maxStep.toFixed(3)}`)
  } finally { sim.dispose() }
})

test('E2: a mock bot without physics: digOut returns true at once, the forward key released; an exit over a void is never walked into', async () => {
  const bot = mockBot({ pos: [0.5, 64, 0.5] })
  for (const n of NO_PICK) bot.give(n)
  floor(bot); box(bot); digOps(bot)
  const keys = []
  bot.setControlState = (k, v) => { keys.push([k, v]); bot.controlStates[k] = v }
  const e = makeEntomb({ bot, log () {} })                                 // the real 50 ms sleeps
  const t0 = Date.now()
  assert.equal(await e.digOut(null), true)
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`)
  assert.deepEqual(keys.filter(k => k[0] === 'forward'), [['forward', true], ['forward', false]])
  assert.equal(bot.controlStates.forward, false)
  // its own blocks on the east side, but the floor there is gone (a void under the exit): dug open, never walked into
  const bot2 = mockBot({ pos: [0.5, 64, 0.5] }); bot2.give('cobblestone', 30); floor(bot2); digOps(bot2)
  const keys2 = []
  bot2.setControlState = (k, v) => { keys2.push([k, v]) }
  const e2 = makeEntomb({ bot: bot2, sleep: () => Promise.resolve() })
  assert.ok((await e2.seal()).ok)
  for (let y = 55; y <= 63; y++) bot2.setBlock(1, y, 0, 'air')
  assert.equal(await e2.digOut(new Vec3(10, 64, 0)), true)
  assert.deepEqual(keys2.filter(k => k[0] === 'forward'), [], 'walked toward a void')
})

test.after(async () => { await wait(10) })
