// Work order flag-jumping (the step): brain/nav/reach.js walkInto() holds jump for its whole 70-tick budget while a one-block step up gets no
// nearer, because the server has a block over the step that the planner does not see (a ghost block: the planner's view says air). The bot
// hops at the foot of the step for 3.5 s (6 jumps, still at the same spot) and the telemetry flags that as bunny-hopping. Expected: the jumps
// stop after a short spell with no progress and the caller re-plans. Real physics and the real planner's world (test/nav.helpers.js).
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { setup } = require('./reach.helpers')

// one walkInto() onto the cell one block up and one across; `build` lays out the world. Returns what happened.
async function stepUp(build) {
  const r = await setup((sim) => { sim.floor(-10, -10, 10, 10, 63); build(sim) }, { pos: [0.5, 64, 0.5] })
  try {
    let jumps = 0, wasGround = true
    r.bot.on('physicsTick', () => { const e = r.bot.entity; if (wasGround && !e.onGround && e.velocity.y > 0.1) jumps++; wasGround = e.onGround })
    const run = { id: 1 }
    r.nav.reach.run = run
    const move = { type: 'step', hx: 1, hz: 0, dy: 1, cell: { x: 1, y: 65, z: 0 }, dig: [], place: null, doors: [], drop: 0, ok: true }
    let done = null
    const t0 = r.sim.ticks
    r.nav.reach.walkInto(move, run).then((x) => { done = x })
    await r.sim.run(() => done !== null, 400)
    return { done, ticks: r.sim.ticks - t0, jumps, at: r.bot.entity.position.clone() }
  } finally { r.close() }
}

test('control: a plain one-block step is taken with one jump, and the call returns true', async () => {
  const res = await stepUp((sim) => { sim.set(1, 64, 0, 'stone') })
  assert.equal(res.done, true, JSON.stringify(res))
  assert.equal(res.jumps, 1, 'jumps: ' + res.jumps)
})

test('a step the server will not let the bot take (a block over the step it cannot see): the jumps stop after a short spell with no progress and the call gives up', async () => {
  const res = await stepUp((sim) => { sim.set(1, 64, 0, 'stone'); sim.hide(1, 66, 0) })
  assert.equal(res.done, false, 'the step is not taken: ' + JSON.stringify(res))
  assert.ok(res.jumps <= 3, `pressed jump ${res.jumps} times in ${res.ticks} ticks with the bot at ${res.at} (the step gets no nearer); the hold should end after about a second of no progress`)
  assert.ok(res.ticks <= 40, `held the step for ${res.ticks} ticks (budget 70) with no progress`)
})
