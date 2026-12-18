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

test.after(async () => { await wait(10) })
