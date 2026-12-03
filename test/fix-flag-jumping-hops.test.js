// Work order flag-jumping (the pathfinder's hops): mineflayer-pathfinder asks for a jump on every landing at a one-block step that the planner
// sees as clear, while a block the bot cannot see (a ghost, hidden from its view) is over the step. Each hop comes down on the foot cell at the
// same height: nothing is cleared, and the bot hops about every 0.7 s until the stuck monitor moves it (88 jumps a minute, the telemetry flag
// "bunny-hopping"). Expected: after two such hops from one cell the hops stop there, and the stuck monitor re-routes the bot.
// Real physics and the real navigator (test/reach.helpers.js); the step is the one in test/fix-flag-jumping-step.test.js.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { setup } = require('./reach.helpers')
const { goals } = require('./nav.helpers')

// a plain navigator walk (no escalation, so no digging) to the cell on top of the step, for `ticks` ticks; counts jumps (leaving the ground upwards)
// and, per cell, the jumps taken off it
async function walkUp(build, ticks) {
  const r = await setup(build, { pos: [0.5, 64, 0.5] })
  try {
    let jumps = 0, wasGround = true, ground = null
    const from = {}
    r.bot.on('physicsTick', () => {
      const e = r.bot.entity
      if (wasGround && !e.onGround && e.velocity.y > 0.1) { jumps++; const c = ground.join(','); from[c] = (from[c] || 0) + 1 }
      if (e.onGround) ground = [Math.floor(e.position.x), Math.floor(e.position.y + 1e-3), Math.floor(e.position.z)]
      wasGround = e.onGround
    })
    let res = null
    r.nav.goto(new goals.GoalBlock(1, 65, 0), { label: 'hop', ms: 60000, escalate: false }).then((x) => { res = x })
    await r.sim.run(() => res !== null, ticks)
    return { res, jumps, from, ticks: r.sim.ticks, at: r.bot.entity.position.clone(), log: r.logs.slice(-6) }
  } finally { r.close() }
}

test('a step with a block over it that the bot cannot see: two hops from one foot cell, then no more from it (instead of one every 0.7 s for the whole walk)', async () => {
  const res = await walkUp((sim) => { sim.floor(-10, -10, 10, 10, 63); sim.set(1, 64, 0, 'stone'); sim.hide(1, 66, 0) }, 400)
  const worst = Math.max(0, ...Object.values(res.from))
  assert.ok(worst <= 2, `pressed jump ${worst} times from one cell (${JSON.stringify(res.from)}): the bot is at ${res.at}, hops from a cell that clears nothing should stop after two. Log: ${JSON.stringify(res.log)}`)
  assert.ok(res.jumps <= 10, `pressed jump ${res.jumps} times in ${res.ticks} ticks at the foot of the step (two per foot cell is the most)`)
})

// the navigator's guard, driven by hand on the sim's bot (no physics ticks): two forward hops that come down where they went up block the jump
// request from that cell, facing the way they went; a cell beside it, a turn away, and looking straight down (pillaring) are left alone
test('the guard drops a jump request from a cell where two forward hops came down at the same height, facing the way they went, but not while pillaring, turning away or from another cell', async () => {
  const r = await setup((sim) => { sim.floor(-10, -10, 10, 10, 63) }, { pos: [0.5, 64, 0.5] })
  try {
    const guard = r.nav.jumpGuard
    assert.ok(guard, 'the navigator has a jump guard')
    const e = r.bot.entity
    const land = (x, y, z) => { e.onGround = true; e.velocity.y = 0; e.position.set(x, y, z); guard.tick() }
    const takeOff = (x, y, z) => { e.onGround = false; e.velocity.y = 0.42; e.position.set(x, y + 0.42, z); guard.tick() }
    r.bot.controlState.forward = true
    e.yaw = 0; e.pitch = 0
    land(0.5, 64, 0.5)
    for (let i = 0; i < 2; i++) { takeOff(0.5, 64, 0.5); land(0.5, 64, 0.5) }
    r.bot.setControlState('jump', true)
    assert.equal(r.bot.controlState.jump, false, 'the third hop from the cell, facing the way they went, is dropped')
    e.pitch = -Math.PI / 2
    r.bot.setControlState('jump', true)
    assert.equal(r.bot.controlState.jump, true, 'looking straight down (pillaring) is not dropped')
    e.pitch = 0; e.yaw = Math.PI
    r.bot.setControlState('jump', true)
    assert.equal(r.bot.controlState.jump, true, 'a turn away from the obstacle is not dropped')
    e.yaw = 0; e.position.set(1.5, 64, 0.5)
    r.bot.setControlState('jump', false)
    r.bot.setControlState('jump', true)
    assert.equal(r.bot.controlState.jump, true, 'a cell beside it is not dropped')
  } finally { r.close() }
})

test('control: a one-block step the bot can see is climbed with one jump and the walk arrives', async () => {
  const res = await walkUp((sim) => { sim.floor(-10, -10, 10, 10, 63); sim.set(1, 64, 0, 'stone') }, 400)
  assert.equal(res.res.ok, true, 'the step is climbed: ' + JSON.stringify(res.res))
  assert.equal(res.jumps, 1, 'one jump for the step: ' + res.jumps)
})
