// Work order flag-stuck (reopened): "pathfinder/controls active 94-100% of 20 s but did not leave a 0.0-block spot". Each raise is a stall of about
// 36 s at one spot, which one navigator walk cannot make: the stuck monitor gives up after about 18 s (brain/nav/stuck.js, five escalation levels).
// The second 18 s comes from S.goto (brain/autopilot/skills.js). When a walk fails, S.goto first walks a "hop" to a point 4 blocks short of the goal
// (meant for "no path": get roughly close first). A bot stuck 5 to 7 blocks from its goal is already within reach of that point, so the hop reports
// ok without moving, S.goto then walks the exact goal again from the same spot, and the monitor pushes at the same wall for another 18 s.
// Expected: a walk that the monitor gave up on as "stuck" is not walked again from the same spot; the step gets the failure and replans.
// The test drives the real S.goto over the real navigator, pathfinder and physics (test/nav.helpers.js) in a made-up world: a floor with an invisible
// wall at x 5 (the planner sees the way, the physics does not), the bot at x 4.5, and the goal (10, 64, 0) beyond the wall.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const os = require('os')
const path = require('path')
const { rig, goals } = require('./nav.helpers.js')
const makeSkills = require('../brain/autopilot/skills')

const wall = (s) => { s.floor(-5, -5, 40, 20, 63); for (let z = -5; z <= 20; z++) { s.hide(5, 64, z); s.hide(5, 65, z) } }

test('a walk the monitor gave up on as stuck is not walked again from the same spot: one walk to the goal, then the failure', async () => {
  const r = await rig({ pos: [4.5, 64, 0.5] }, wall)
  const bot = r.bot, sim = r.sim
  try {
    const calls = []                                                                   // every walk nav was asked for: the goal's x and z, and how it ended
    const handle = {
      nav: r.nav, reach: r.nav.reach,
      goto: async (g, o) => { const res = await r.nav.goto(g, o); calls.push({ x: g.x, z: g.z, ok: res.ok, err: res.err, secs: res.secs }); return res },
    }
    bot.clickWindow = async () => {}
    const S = makeSkills({ bot, api: { nav: handle, statePath: (f) => path.join(os.tmpdir(), f), log() {}, say() {} }, log: () => {} })
    clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)                  // makeSkills starts two timers that would keep the test process alive
    let done = null
    S.goto(new goals.GoalNear(10, 64, 0, 2), { dig: false, ms: 150000, escalate: false }).then(x => { done = x })
    await sim.run(() => done, 4000)
    const goalWalks = calls.filter(c => c.x === 10 && c.z === 0)
    assert.ok(done, 'the walk did not end within 200 s of virtual time')
    assert.equal(done.ok, false)
    assert.equal(done.err, 'stuck', `the walk ended with "${done.err}"`)
    assert.equal(goalWalks.length, 1, `the goal was walked ${goalWalks.length} times from the same spot, each one stuck at the wall: ${JSON.stringify(calls)}`)
    assert.ok(Math.abs(bot.entity.position.x - 4.5) < 1.5, `the bot moved to x ${bot.entity.position.x.toFixed(1)}: it never got past the wall`)
  } finally { r.close() }
})
