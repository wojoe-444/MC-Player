// Work order death-ozogo444-was-shot-by-skeleton: two deaths "walled in" (the bot was sealed in a pocket and a skeleton shot it dead there).
// seal() counts a pocket as sealed when its four sides are closed; the roof is tried once and left open when no face can be clicked. A skeleton
// on higher ground then sees the bot down through the open roof. While walled in, runSafety only runs entombedTick: it eats and waits (up to
// entombHoldMs, 150 s) and never looks at the archer. This test: the bot is walled in with the roof open (a cave with no ceiling), a zombie
// is gone, and a skeleton stands on a 3-block pillar with a clear line down through the open roof. The bot must stop waiting in the pocket and
// dig out through its own side walls.
const test = require('node:test')
const assert = require('node:assert')
const { Vec3 } = require('vec3')
const { rig, addMob, until } = require('./safety.combat.helpers')
const { seenBy } = require('../brain/safety/reach')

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

test('walled in with the roof open: a skeleton that sees the bot through the roof makes it dig out, it does not wait in the line of fire', async () => {
  const { bot, sched, slog, rt } = rig({ pos: [0.5, 64, 0.5], health: 6, food: 10, items: ['stone_sword', 'stone_pickaxe'] })
  blockOps(bot); bot.give('cobblestone', 24)
  addMob(bot, 7, 'zombie', 5.5, 0.5)                                // hurt, a zombie close: the bot walls itself in on the spot (the cave floor is the rig's stone floor, no ceiling)
  try {
    assert.ok(await until(() => { rt.scan(); return rt.status().entombed }, 9000), `never walled in: ${slog.join(' | ')}`)
    assert.ok(await until(() => { rt.scan(); return slog.some(m => /entomb roof/.test(m)) }, 9000), 'the roof attempt ran')
    assert.ok(slog.some(m => /entomb roof: left open/.test(m)), `the roof stays open (premise): ${slog.join(' | ')}`)
    assert.ok(bot.placed.length >= 8, `sealed sides: ${bot.placed.length}`)

    delete bot.entities[7]                                          // the zombie is gone: only the skeleton is left
    // a skeleton on a 3-block pillar 2 blocks east: its line to the bot runs over the east wall and down through the open roof cell
    for (const y of [65, 66, 67]) bot.setBlock(2, y, 0, 'stone')
    addMob(bot, 8, 'skeleton', 2.5, 0.5, 68)
    assert.ok(seenBy(bot, bot.entities[8], bot.entity.position), 'premise: the skeleton can see the walled-in bot through the open roof')

    const out = await until(() => { rt.scan(); return !rt.status().entombed }, 3000)
    assert.ok(out, `still walled in with a skeleton seeing the bot through the roof: dug ${bot.dug.length}; ${slog.join(' | ')}`)
    assert.ok(bot.dug.length >= 1, 'digs out through its own walls')
    assert.ok(bot.dug.every(p => bot.placed.some(q => q.x === p.x && q.y === p.y && q.z === p.z)), 'only its own blocks are dug')
    assert.ok(bot.dug.every(p => p.x < 0), `the exit is on the side away from the skeleton: ${bot.dug.map(p => `${p.x},${p.y},${p.z}`).join(' ')}`)
  } finally {
    rt.stop(); delete bot.entities[7]; delete bot.entities[8]; bot.health = 20
    await until(() => { rt.scan(); return !sched.running }, 4000)
  }
})

test('walled in with the walls all round: a skeleton out in the open that cannot see the bot keeps the wait (no dig-out)', async () => {
  const { bot, sched, slog, rt } = rig({ pos: [0.5, 64, 0.5], health: 6, food: 10, items: ['stone_sword', 'stone_pickaxe'] })
  blockOps(bot); bot.give('cobblestone', 24)
  addMob(bot, 7, 'zombie', 5.5, 0.5)
  try {
    assert.ok(await until(() => { rt.scan(); return rt.status().entombed }, 9000), `never walled in: ${slog.join(' | ')}`)
    delete bot.entities[7]
    addMob(bot, 8, 'skeleton', 8.5, 0.5)                             // on the ground 8 blocks east: the east wall is between us
    assert.ok(!seenBy(bot, bot.entities[8], bot.entity.position), 'premise: the walls hide the bot from the skeleton')
    for (let i = 0; i < 12; i++) { rt.scan(); await new Promise(r => setTimeout(r, 100)) }
    assert.ok(rt.status().entombed, `dug out while no archer could see it: ${slog.join(' | ')}`)
    assert.strictEqual(bot.dug.length, 0)
  } finally {
    rt.stop(); delete bot.entities[7]; delete bot.entities[8]; bot.health = 20
    await until(() => { rt.scan(); return !sched.running }, 9000)
  }
})
