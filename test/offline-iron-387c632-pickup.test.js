'use strict'
// Offline reproducer for docs/OFFLINE-IRON-387C632-PICKUP.md (run iron-shaft-round-trip-20261213-091858 on 387c632).
// Four iron ore were dug from one spot and no raw iron reached the bag. This rebuilds the recorded cells around the
// bot, shifted by (-9, +16, -23), and runs the production S.pickup(6, 4000) that S.mine calls after each block.
// Cells the run did not record (the rock above and around the ore) are ASSUMED to be stone. The item positions are
// test inputs (block centres); the run did not record item entities. No server runs.
const test = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const { rig } = require('./nav.helpers')
const makeSkills = require('../brain/autopilot/skills')

// recorded: the bot stood still at (9.62, 48, 23.49); iron ore dug at (10|11, 48, 25|26); torch placed at (10, 48, 24)
// 250 ms before the first ore; coal dug at (9, 48|49, 24) and (10, 49, 24); cobblestone placed at (8|10, 48|49, 23)
const BOT = [0.62, 64, 0.49]
const ORE = [[1, 64, 2], [2, 64, 2], [1, 64, 3], [2, 64, 3]]
const ENTRANCE = [1, 64, 1]

async function setup(t, entrance) {
  const r = await rig({ pos: BOT }, s => {
    s.floor(-8, -8, 24, 8, 63)
    s.fill(-3, 64, -3, 5, 65, 6, 'stone')                  // assumed rock
    for (const [x, y, z] of [[0, 64, 0], [0, 65, 0], [0, 64, 1], [0, 65, 1], [1, 65, 1], ...ORE]) s.clear(x, y, z)
    for (const [x, y, z] of [[1, 64, 0], [1, 65, 0], [-1, 64, 0], [-1, 65, 0]]) s.set(x, y, z, 'cobblestone')
    if (entrance !== 'air') s.set(...ENTRANCE, entrance)
    else s.clear(...ENTRANCE)
  })
  const { sim, bot, nav } = r
  t.after(() => r.close())
  const start = Date.now()
  t.mock.method(Date, 'now', () => start + sim.now())
  bot.clickWindow = async () => {}
  bot.inventory.emptySlotCount = () => 15
  const walks = []
  const api = { nav: { nav, reach: nav.reach, goto(g, opts) { walks.push({ g, opts }); return nav.goto(g, opts) } }, say() {}, log() {} }
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
  S.ctx = { checkpoint() {}, sleep(ms) { return new Promise(resolve => {
    const end = Date.now() + ms
    function tick() { if (Date.now() >= end) { bot.off('physicsTick', tick); resolve() } }
    bot.on('physicsTick', tick)
  }) } }
  const drops = ORE.map(([x, y, z], i) => (bot.entities[10 + i] = { id: 10 + i, name: 'item', position: new Vec3(x + 0.5, y, z + 0.5), isValid: true }))
  // approximate vanilla collection: player box (0.6 wide) grown by 1 horizontally, item box 0.25 wide
  const inReach = e => Math.abs(e.position.x - sim.at().x) < 1.425 && Math.abs(e.position.z - sim.at().z) < 1.425
  function collectInReach() {
    for (const e of drops) if (bot.entities[e.id] && inReach(e)) { bot.emit('playerCollect', bot.entity, e); sim.give('raw_iron'); delete bot.entities[e.id] }
  }
  async function pickup() {
    let done = false, n, error
    S.pickup(6, 4000).then(v => { n = v }, e => { error = e }).finally(() => { done = true })
    await sim.run(() => { collectInReach(); return done }, 120)
    assert.ok(done, 'pickup still running')
    if (error) throw error
    return n
  }
  return { sim, bot, S, walks, drops, inReach, pickup }
}

test('387c632 run: the mining spot is outside collection reach of every ore cell', async t => {
  const { drops, inReach } = await setup(t, 'torch')
  assert.deepEqual(drops.map(inReach), [false, false, false, false])
})

test('a floor torch leaves the entrance open for pickup without digging or removing the light', async t => {
  const { pickup, walks, S, bot } = await setup(t, 'torch')
  assert.equal(await pickup(), 1)
  assert.deepEqual(walks.map(w => [w.g.x, w.g.y, w.g.z]), [ENTRANCE])
  assert.equal(walks[0].opts.escalate, false)
  assert.equal(walks[0].opts.noLadders, true)
  assert.equal(bot.blockAt(new Vec3(...ENTRANCE)).name, 'torch')
  assert.ok(S.count('raw_iron') >= 1)
})

for (const kind of ['stone', 'fire', 'water', 'zone', 'unsupported', 'head']) {
  test('reject entrance with ' + kind, async t => {
    const { pickup, walks, S, sim } = await setup(t, ['stone', 'fire', 'water'].includes(kind) ? kind : 'torch')
    if (kind === 'zone') S.zoneRefuses = p => p.equals(new Vec3(...ENTRANCE))
    if (kind === 'unsupported') sim.clear(1, 63, 1)
    if (kind === 'head') sim.set(1, 65, 1, 'stone')
    assert.equal(await pickup(), 0)
    assert.deepEqual(walks, [])
    assert.equal(S.count('raw_iron'), 0)
  })
}

test('control: the same pocket with air at the entrance gets one walk there and a collection', async t => {
  const { pickup, walks, S } = await setup(t, 'air')
  assert.equal(await pickup(), 1)
  assert.deepEqual(walks.map(w => [w.g.x, w.g.y, w.g.z]), [ENTRANCE])
  assert.ok(S.count('raw_iron') >= 1)
})

test('pinned libraries: iron ore with a stone pickaxe digs in 4.55 s client-side, coal ore in 1.15 s', () => {
  // the run's dig gaps (sampled start to ledger completion) were 4.33 to 4.42 s for iron and about 1 s for coal
  const data = require('minecraft-data')('1.21.6')
  const Block = require('prismarine-block')('1.21.6')
  const time = name => Block.fromStateId(data.blocksByName[name].defaultState, 0).digTime(data.itemsByName.stone_pickaxe.id, false, false, false, [], {})
  assert.equal(data.blocksByName.iron_ore.material, 'incorrect_for_wooden_tool')
  assert.equal(time('iron_ore'), 4550)
  assert.equal(time('coal_ore'), 1150)
})
