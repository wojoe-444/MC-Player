// Work order step-wood: the wood step fails, stalls idle and leaves trees half-felled. S.chopTree (brain/autopilot/skills.js) takes any log-like
// block (LOG_RE ends in _wood, so stripped logs count) and cuts them at the ground. The logs that stand above are handed to the tree farm's
// finisher, engine.finishRemnant, which only knows plain species logs (T.logSpecies): it reports the remnant 'gone' and the stripped logs stay up
// in the canopy. The next wood run then chases them, each unreachable log costing a walk and a retry until the step's budget is used up.
// This test cuts a stripped trunk at the ground, as the wood step does, and calls the finisher on the logs standing above it: they must come down.
const test = require('node:test')
const assert = require('node:assert')
const { Vec3 } = require('vec3')
const { rig, growTree, blockName, fakeCtx } = require('./treefarm.helpers')

const logsOf = (bot, cx, cz, r = 6) => { let n = 0; for (let x = cx - r; x <= cx + r; x++) for (let y = 64; y < 90; y++) for (let z = cz - r; z <= cz + r; z++) if (/_log$/.test(bot.blockAt(new Vec3(x, y, z)).name)) n++; return n }
const leavesAround = (bot, cx, cz, r = 8) => { let n = 0; for (let x = cx - r; x <= cx + r; x++) for (let y = 62; y < 100; y++) for (let z = cz - r; z <= cz + r; z++) if (/_leaves$/.test(bot.blockAt(new Vec3(x, y, z)).name)) n++; return n }

test('a tree whose logs came stripped: the ground pass cut the trunk, and the finisher takes the stripped logs standing above it down too', async () => {
  const r = rig({ inv: { iron_axe: 1, dirt: 30, oak_sapling: 2 } }); const { bot } = r
  growTree(bot, { x: 4, z: 3, h: 11 })
  for (let y = 64; y <= 69; y++) bot.setBlock(4, y, 3, 'air')                          // the ground pass cut the trunk up to 69
  for (let y = 70; y <= 74; y++) bot.setBlock(4, y, 3, 'stripped_oak_log', { axis: 'y' })   // the rest stands on leaves, stripped
  bot.entity.position = new Vec3(0.5, 64, 0.5)
  const res = await r.engine.finishRemnant(fakeCtx(), new Vec3(4, 70, 3))
  assert.strictEqual(res.status, 'done', 'the stripped remnant is taken, not reported gone: ' + JSON.stringify(res))
  assert.strictEqual(logsOf(bot, 4, 3), 0, 'every stripped log is gone')
  assert.strictEqual(leavesAround(bot, 4, 3), 0, 'and the canopy that hung on them')
  assert.ok(Math.abs(bot.entity.position.y - 64) < 0.01, 'back on the ground')
  assert.strictEqual(bot.losViolations.length, 0, bot.losViolations.join(' | '))
  r.stop()
})

test('stripped logs standing on a floor are a build, not a remnant: the finisher leaves them standing', async () => {
  const r = rig({ inv: { iron_axe: 1, dirt: 30 } }); const { bot } = r
  bot.setBlock(10, 63, 10, 'stone')                                                    // a stone floor under a stripped post
  for (let y = 64; y <= 66; y++) bot.setBlock(10, y, 10, 'stripped_oak_log', { axis: 'y' })
  const res = await r.engine.finishRemnant(fakeCtx(), new Vec3(10, 64, 10))
  assert.strictEqual(res.status, 'gone', JSON.stringify(res))
  assert.strictEqual(blockName(bot, 10, 64, 10), 'stripped_oak_log', 'untouched')
  assert.strictEqual(blockName(bot, 10, 66, 10), 'stripped_oak_log', 'untouched')
  r.stop()
})
