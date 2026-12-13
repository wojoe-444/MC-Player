'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { rig, fakeCtx, growTree, blockName } = require('./treefarm.helpers')
const makeSkills = require('../brain/autopilot/skills')

function setup(t, inv = {}, afterReport) {
  const r = rig({ pos: [0.5, 64, 0.5], inv: { iron_axe: 1, ...inv }, storage: false })
  t.after(r.stop)
  const { bot, engine } = r
  bot.clickWindow = async () => {}
  const reports = []
  const api = { statePath: f => path.join(r.dir, f), log() {}, say() {}, treefarm: { engine } }
  const S = makeSkills({ bot, api, log(tag, msg) {
    if (tag === 'CHOP') { reports.push(msg); if (reports.length === 1) afterReport?.(bot, S) }
  } })
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
  S.ctx = fakeCtx()
  S.pickup = async () => bot.pickup()
  for (let y = 72; y <= 75; y++) bot.setBlock(4, y, 0, 'oak_log')
  return { ...r, S, reports }
}

const chop = S => S.chopTree(4, { escalate: false, ms: 10000 })

test('four visible starts in one high column need one failed scaffold search', async t => {
  const { bot, S, reports } = setup(t)
  assert.equal(S.seen(/_log$/).length, 4)
  assert.equal(await chop(S), 0)
  assert.equal(reports.length, 1)
  assert.match(reports[0], /done, cut 0, left 4/)
  assert.deepEqual(bot.actions, [])
  assert.equal(bot.count('oak_log'), 0)
  for (let y = 72; y <= 75; y++) assert.equal(blockName(bot, 4, y, 0), 'oak_log')
})

test('new supplies allow another start to finish the column and descend', async t => {
  const { bot, S, reports, state } = setup(t, {}, bot => bot.give('dirt', 20))
  assert.equal(await chop(S), 4)
  assert.equal(reports.length, 2)
  assert.equal(bot.count('oak_log'), 4)
  assert.equal(bot.count('dirt'), 20)
  assert.equal(state.pillar, null)
  assert.deepEqual(bot.losViolations, [])
})

test('a new obstruction below the column invalidates the previous result', async t => {
  const { S, reports } = setup(t, {}, bot => bot.setBlock(4, 71, 0, 'grass_block'))
  assert.equal(await chop(S), 0)
  assert.match(reports[1], /finishing: gone/)
})

test('protection is checked again before a second start', async t => {
  const { bot, S, reports } = setup(t, {}, (bot, S) => {
    bot.give('dirt', 20)
    S.isEstablished = b => b.position.y === 75
  })
  assert.equal(await chop(S), 0)
  assert.equal(reports.length, 1)
  assert.deepEqual(bot.actions, [])
})

test('cancellation after a failed handoff ends the pass', async t => {
  const abort = Object.assign(new Error('cancelled'), { name: 'AbortError' })
  const { S, reports } = setup(t, {}, (bot, S) => { S.ctx.checkpoint = () => { throw abort } })
  await assert.rejects(chop(S), e => e === abort)
  assert.equal(reports.length, 1)
})

for (const missing of [false, true]) {
  test('a failed ground dig still hands reachable wood to cleanup, missing drop ' + missing, async t => {
    const { bot, S, reports } = setup(t)
    for (let y = 72; y <= 75; y++) bot.setBlock(4, y, 0, 'air')
    bot.setBlock(1, 66, 0, 'oak_log')
    let attempts = 0
    bot.failDig = () => ++attempts === 1
    if (missing) bot.addItemEntity = () => {}
    assert.equal(await chop(S), 1)
    assert.equal(attempts, 2)
    assert.match(reports[0], /done, cut 1, left 0/)
    assert.equal(bot.count('oak_log'), missing ? 0 : 1)
    assert.equal(blockName(bot, 1, 66, 0), 'air')
    assert.deepEqual(bot.losViolations, [])
  })
}

test('ordinary timber and replanting still finish before the stalled high column', async t => {
  const { bot, S, reports } = setup(t, { oak_sapling: 1 })
  growTree(bot, { x: -1, z: 0, h: 3, natural: false })
  assert.equal(await chop(S), 3)
  assert.equal(bot.count('oak_log'), 3)
  assert.equal(bot.count('oak_sapling'), 0)
  assert.equal(blockName(bot, -1, 64, 0), 'oak_sapling')
  assert.deepEqual(bot.losViolations, [])
  assert.equal(reports.length, 1)
})

test('a new dropped log restores cleanup even when the column and bag are unchanged', async t => {
  const { bot, S, reports } = setup(t, {}, bot => bot.addItemEntity(5.5, 64, 0.5, 'oak_log', 1))
  assert.equal(await chop(S), 0)
  assert.ok(reports.length >= 2)
  assert.equal(bot.count('oak_log'), 1)
  for (let y = 72; y <= 75; y++) assert.equal(blockName(bot, 4, y, 0), 'oak_log')
})
