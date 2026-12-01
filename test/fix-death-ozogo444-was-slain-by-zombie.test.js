// Work order death-ozogo444-was-slain-by-zombie, the walled-in death (09:01: "walled in", a sword, 1 food, slain by a zombie).
// The seal closes the four side cells only. The combat model counts a melee mob within 2.2 blocks as able to hurt us without a line of sight
// (brain/combat/threat.js: canHurt = ... || d < 2.2), so a zombie on a corner cell is in reach of a walled-in bot, and the walled-in wait
// has no branch that reacts to it. The journal cannot say which of these happened: no record of a melee mob at the corner, and no record of why
// the bot came out (healed, or the hold timed out with a hostile near). These tests check that both facts are recorded (telemetry only: the
// fix itself is a choice for Walter, see the summary).
const test = require('node:test')
const assert = require('node:assert')
const { Vec3 } = require('vec3')
const { rig, addMob, until } = require('./safety.combat.helpers')

// world-aware placeBlock / dig for the mock: placing puts a block into the world and takes one from the inventory
function blockOps(bot) {
  bot.placed = []; bot.dug = []
  bot.placeBlock = async (ref, face) => {
    const t = ref.position.plus(face)
    const held = bot.heldItem
    if (!held || !/cobblestone|stone/.test(held.name)) throw new Error('not holding a block')
    if (bot.blockAt(t).name !== 'air') throw new Error('target not empty')
    bot.setBlock(t.x, t.y, t.z, held.name); bot.take(held.name, 1)
    bot.placed.push(t); bot.actions.push(['place', t.x, t.y, t.z])
  }
  bot.dig = async (block) => { bot.setBlock(block.position.x, block.position.y, block.position.z, 'air'); bot.dug.push(block.position); bot.actions.push(['dig', block.position.x, block.position.y, block.position.z]) }
}

test('walled in with a zombie on a corner cell (inside reach, no side open): the safety log records the melee mob at the corner', async () => {
  const { bot, sched, slog, rt } = rig({ pos: [0.5, 64, 0.5], health: 6, food: 1, items: ['stone_sword', 'stone_pickaxe'] })
  blockOps(bot); bot.give('cobblestone', 24)
  addMob(bot, 7, 'zombie', 1.5, 1.5)                               // the diagonal cell: not one of the four sides the seal closes
  try {
    assert.ok(await until(() => { rt.scan(); return rt.status().entombed }, 9000), `never walled in: ${slog.join(' | ')}`)
    assert.ok(await until(() => { rt.scan(); return slog.some(m => /walled in: zombie [\d.]+ blocks away/.test(m)) }, 3000),
      `no record of the zombie inside reach of the walled-in bot: ${slog.join(' | ')}`)
  } finally {
    rt.stop(); delete bot.entities[7]; bot.health = 20
    await until(() => { rt.scan(); return !sched.running }, 4000)
  }
})

test('the walled-in bot comes out after the hold timed out with a zombie outside: the safety log says why, and how near the hostile was', async () => {
  const { bot, sched, slog, rt } = rig({ pos: [0.5, 64, 0.5], health: 6, food: 1, items: ['stone_sword', 'stone_pickaxe'], config: { entombHoldMs: 300 } })
  blockOps(bot); bot.give('cobblestone', 24)
  addMob(bot, 7, 'zombie', 5.5, 0.5)                               // hurt, a zombie close: the bot walls itself in on the spot
  try {
    assert.ok(await until(() => { rt.scan(); return rt.status().entombed }, 9000), `never walled in: ${slog.join(' | ')}`)
    bot.entities[7].position = new Vec3(2.5, 64, 0.5)              // the zombie waits outside the east wall, 2 blocks off
    const out = await until(() => { rt.scan(); return !rt.status().entombed }, 4000)
    assert.ok(out, `never came out: ${slog.join(' | ')}`)
    const rec = slog.find(m => /entomb exit reason: /.test(m))
    assert.ok(rec, `no record of why it came out: ${slog.join(' | ')}`)
    assert.match(rec, /entomb exit reason: waited, health 6, food 1, nearest threat 2\.\d blocks/, `the record gives the reason and the nearest hostile: ${rec}`)
  } finally {
    rt.stop(); delete bot.entities[7]; bot.health = 20
    await until(() => { rt.scan(); return !sched.running }, 4000)
  }
})
