'use strict'
// Independent check of #617's one forward step on the installed movement stack
// (mineflayer physics plugin, prismarine-physics, prismarine-block shapes,
// prismarine-world rays) with the production scheduler, reflex registry and
// brain/board/step.js. The older fixture advanced 0.18 per tick by hand.
// Synthetic terrain only. Results and limits: docs/BOARD-APPROACH-PHYSICS.md.
// Tests marked "characterizes" pin current behaviour that the report lists as a
// finding. A fix should change the expectation on purpose.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const H = require('./board.approach-physics.helpers')
const { eyeOf, blockVisibleFrom } = require('../brain/los')

const WALK = [['forward', true], ['forward', false]]
let n = 0
function tmp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'approach-physics-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return () => path.join(root, String(n++))
}
async function walk(opts, drive = {}) {
  const s = H.setup(opts)
  assert.ok(s.remembered, 'remember() saved the vantage')
  assert.ok(s.route, 'route() admitted the step')
  const ended = H.dispatch(s)
  await H.turn()
  const trace = await H.drive(s, { ticks: 24, ...drive, during: (i) => drive.during?.(i, s) })
  await ended
  return { s, trace, events: s.events(), final: s.local(s.bot.entity.position) }
}
function settledInside(r) {
  const { s, trace, final } = r
  assert.equal(s.bot.getControlState('forward'), false, 'no forward left pressed')
  assert.equal(s.bot.listenerCount('physicsTick'), 0)
  assert.equal(s.reflexes.holder('body'), null)
  assert.ok(trace.every(t => t.y === 64), 'stays on the floor height')
  assert.equal(trace.at(-1).v, 0, 'at rest')
  // The 0.6 wide body never reaches past the far edge of the approved cell.
  assert.ok(Math.max(...trace.map(t => t.along)) + 0.3 < 1.5)
  assert.ok(final.along > -0.5)
}

test('moves from rest, brakes inside the approved cell and looks, in all four directions', async t => {
  const dir = tmp(t)
  for (const d of Object.keys(H.DIRS)) for (const perMacrotask of [1, 4]) {
    const r = await walk({ dir: d, root: dir() }, { perMacrotask })
    const label = d + ' x' + perMacrotask
    assert.equal(r.s.visibleFromStart, false, label)
    assert.deepEqual(r.s.changes, WALK, label)
    assert.deepEqual(r.events, ['dispatched', 'direct-sight'], label)
    settledInside(r)
    // Forward is held for four physics ticks, the look happens on the fifth,
    // short of the centre the publication was made from.
    assert.equal(r.trace.filter(t => t.forward).length, 4, label)
    // With catch-up (several ticks in one event-loop turn) the look runs after
    // the whole batch, so it is taken further along.
    const look = r.s.local(r.s.hooks.looks[0].pos)
    if (perMacrotask === 1) assert.ok(Math.abs(look.along - 0.8323) < 1e-3, label + ' look at ' + look.along)
    else assert.ok(Math.abs(look.along - 1.0390) < 1e-3, label + ' look at ' + look.along)
    // Coasting after release carries it 0.073 past the centre, inside the cell.
    assert.ok(Math.abs(r.final.along - 1.0728) < 1e-3, label)
    assert.ok(Math.abs(r.final.side) < 1e-9, label)
    assert.ok(r.s.bot.entity.position.floored().equals(r.s.L.to), label)
  }
})

test('the plugin\'s own 50 ms loop with catch-up walks and looks before the 750 ms watchdog', async t => {
  const dir = tmp(t)
  for (const d of ['south', 'east']) {
    const s = H.setup({ dir: d, root: dir() })
    assert.ok(s.route)
    const stop = s.realLoop()
    try {
      // The server position packet zeroes velocity and clears onGround; wait
      // for the plugin's ticks to land the body again before dispatching.
      await new Promise(resolve => setTimeout(resolve, 300))
      assert.equal(s.bot.entity.onGround, true)
      const t0 = Date.now()
      await H.dispatch(s)
      const ms = Date.now() - t0
      assert.deepEqual(s.events(), ['dispatched', 'direct-sight'], d)
      assert.ok(ms < 750, 'finished in ' + ms + ' ms')
      await new Promise(resolve => setTimeout(resolve, 600))
    } finally { stop() }
    assert.deepEqual(s.changes, WALK)
    assert.ok(s.bot.entity.position.floored().equals(s.L.to), d)
    assert.ok(s.bot._client.packets.includes('position'), 'the plugin sent movement')
    assert.equal(s.bot.listenerCount('physicsTick'), 0)
    assert.equal(s.reflexes.holder('body'), null)
  }
})

test('start position and yaw inside the admission tolerance succeed, outside it nothing moves', async t => {
  const dir = tmp(t)
  for (const along of [-0.075, 0, 0.075]) for (const side of [-0.02, 0, 0.02]) for (const yawError of [-0.024, 0, 0.024]) {
    const r = await walk({ dir: 'west', offset: { along, side }, yawError, root: dir() })
    const label = JSON.stringify({ along, side, yawError })
    assert.deepEqual(r.events, ['dispatched', 'direct-sight'], label)
    settledInside(r)
  }
  const outside = [
    { offset: { along: 0, side: 0.081 } }, { offset: { along: -0.081, side: 0 } },
    { yawError: 0.0251 }, { yawError: Math.PI }, { yawError: Math.PI / 2 }
  ]
  for (const o of outside) {
    const s = H.setup({ root: dir(), ...o })
    assert.equal(s.route, undefined, JSON.stringify(o))
    assert.deepEqual(s.changes, [])
  }
  // Still drifting from earlier movement: refused.
  const s = H.setup({ root: dir() })
  s.bot.entity.velocity.z = 0.006
  assert.equal(s.step.route(s.job, () => true), undefined)
})

test('characterizes: a start at the side tolerance with outward yaw is admitted, then stopped and spent', async t => {
  // route() admits a start within 0.08 of the centre and 0.025 of the yaw; the
  // running corridor is 0.09 wide. A 0.079 side offset plus 0.0249 rad drifts
  // past 0.09 on the arrival tick. Safe (forward released, inside the cells)
  // but the one-shot claim is already written.
  const dir = tmp(t)
  for (const sign of [1, -1]) {
    const r = await walk({ dir: 'north', offset: { along: 0, side: 0.079 * sign }, yawError: 0.0249 * sign, root: dir() })
    assert.deepEqual(r.events, ['dispatched', 'stopped'])
    assert.ok(fs.existsSync(r.s.job.file), 'claim spent')
    assert.equal(r.s.hooks.looks.length, 0)
    settledInside(r)
    assert.ok(Math.abs(r.final.side) > 0.09 && Math.abs(r.final.side) < 0.1)
  }
  // A slightly smaller yaw error at the same offset arrives.
  const ok = await walk({ dir: 'north', offset: { along: 0, side: 0.079 }, yawError: 0.015, root: dir() })
  assert.deepEqual(ok.events, ['dispatched', 'direct-sight'])
})

test('characterizes: the older fixture\'s rest state is not a physics rest state', async t => {
  // velocity.y 0 with onGround true (as hand-built in board.approach.worker.js)
  // reads as airborne after the first real tick, which stops the walk. A real
  // bot at rest carries vy -0.0784 and stays on the ground; route() refuses a
  // bot that is still off the ground after a server position packet.
  const r = await walk({ root: tmp(t)(), settle: 0 })
  assert.deepEqual(r.events, ['dispatched', 'stopped'])
  assert.equal(r.trace.filter(t => t.forward).length, 0)
  settledInside(r)
})

test('a user stop or a higher-priority task at any tick releases forward at once and stays within the two cells', async t => {
  const dir = tmp(t)
  for (const how of ['stop', 'preempt']) for (let k = 1; k <= 4; k++) {
    let releasedAt = null
    const r = await walk({ dir: 'south', root: dir() }, {
      during(i, s) {
        if (i !== k + 1) return
        if (how === 'stop') s.scheduler.userStop()
        else {
          s.scheduler.submit({ name: 'other', priority: 90, run: () => new Promise(() => {}) })
          s.scheduler.pump()
        }
        releasedAt = s.bot.getControlState('forward')
      }
    })
    const label = how + '@' + k
    assert.equal(releasedAt, false, label + ': released synchronously on abort')
    assert.deepEqual(r.s.changes, WALK, label)
    assert.deepEqual(r.events, ['dispatched', 'stopped'], label)
    assert.equal(r.trace.filter(t => t.forward).length, k, label)
    settledInside(r)
  }
})

test('a body lease preemptor that resets the pathfinder takes over cleanly', async t => {
  const r = await walk({ root: tmp(t)() }, {
    during(i, s) {
      if (i !== 3) return
      const breath = s.reflexes.register({ name: 'breath', priority: 90, claims: ['body'] })
      s.bot.pathfinder.setGoal(null) // breath's own order: reset the pathfinder (clears controls), then claim
      assert.ok(breath.claim('body', 3000, 'test'))
    }
  })
  assert.deepEqual(r.events, ['dispatched', 'stopped'])
  assert.equal(r.s.bot.getControlState('forward'), false)
  assert.equal(r.s.reflexes.holder('body'), 'breath')
  assert.ok(Math.max(...r.trace.map(t => t.along)) < 1)
})

test('characterizes: a body lease preemptor that does not touch controls inherits a pressed forward key', async t => {
  // step.js leaves forward alone once it no longer holds the lease ("leave
  // replacement owners alone"). A preemptor that only claims keeps walking the
  // bot past the approved cell into cells nobody checked until it acts.
  const r = await walk({ root: tmp(t)() }, {
    ticks: 24,
    during(i, s) {
      if (i === 3) assert.ok(s.reflexes.register({ name: 'safety', priority: 60, claims: ['body'] }).claim('body', 1000, 'test'))
    }
  })
  assert.deepEqual(r.events, ['dispatched', 'stopped'])
  assert.deepEqual(r.s.changes, WALK.slice(0, 1), 'step never released forward')
  assert.equal(r.s.bot.getControlState('forward'), true)
  assert.equal(r.s.bot.listenerCount('physicsTick'), 0)
  assert.ok(r.final.along > 3, 'walked on to ' + r.final.along.toFixed(2))
})

test('a creature coming within six blocks ends the walk on the next tick and frees the body lease', async t => {
  let heldWhileWalking
  const r = await walk({ root: tmp(t)() }, {
    during(i, s) {
      if (i === 2) {
        heldWhileWalking = s.reflexes.heldByOther('body', 'combat') // combat yields to any holder
        s.bot.entities.zombie = { name: 'zombie', position: s.bot.entity.position.offset(4, 0, 2) }
      }
    }
  })
  assert.equal(heldWhileWalking, 'board.teaching')
  assert.deepEqual(r.events, ['dispatched', 'stopped'])
  assert.equal(r.trace.filter(t => t.forward).length, 1)
  settledInside(r)
})

test('sight lost on the way is recorded as unverified and spends the claim', async t => {
  let blocked = false
  const extra = c => blocked && c.x === 3 && c.z === 1 && c.y >= 64 && c.y <= 66 ? 'stone' : null
  const r = await walk({ root: tmp(t)(), terrainOpts: { extra } }, { during: i => { if (i === 3) blocked = true } })
  assert.equal(r.s.visibleFromVantage, true)
  assert.deepEqual(r.events, ['dispatched', 'unverified'])
  assert.equal(r.s.hooks.looks.length, 1)
  assert.equal(r.s.hooks.looks[0].seen, false)
  settledInside(r)
})

test('characterizes: the look is taken at 0.83 blocks, short of the saved vantage, and can miss a target the vantage sees', async t => {
  // A wall plane at x=3 with one opening at (3,65,3) and the target at (4,65,3).
  // Seen from the publication point (along 1.0) and from where the body comes
  // to rest (1.073), hidden at the arrival tick (0.832) where the look is made.
  const extra = c => c.x === 3 && c.y >= 64 && c.y <= 67 && c.z >= -3 && c.z <= 6 && !(c.y === 65 && c.z === 3) ? 'stone' : null
  for (const d of ['south', 'east']) {
    const r = await walk({ dir: d, root: tmp(t)(), target: [4, 65, 3], terrainOpts: { extra, wall: false } })
    assert.equal(r.s.visibleFromStart, false)
    assert.equal(r.s.visibleFromVantage, true)
    assert.deepEqual(r.events, ['dispatched', 'unverified'], d)
    settledInside(r)
    assert.equal(blockVisibleFrom(r.s.bot, eyeOf(r.s.bot), r.s.L.target), true, 'visible once at rest')
  }
})

test('physics that stops ticking (unloaded chunk) is released by the 750 ms watchdog', async t => {
  let unloaded = false
  const s = H.setup({ root: tmp(t)(), terrainOpts: { unloaded: () => unloaded } })
  const ended = H.dispatch(s)
  await H.turn()
  assert.equal(s.bot.getControlState('forward'), true)
  unloaded = true
  const t0 = Date.now()
  for (let i = 0; i < 4; i++) { s.tick(); await H.turn() } // the plugin skips ticks without a block underfoot
  await ended
  assert.ok(Date.now() - t0 >= 700)
  assert.deepEqual(s.events(), ['dispatched', 'stopped'])
  assert.equal(s.bot.getControlState('forward'), false)
  assert.equal(s.reflexes.holder('body'), null)
  assert.equal(s.bot.listenerCount('physicsTick'), 0)
  assert.equal(s.local(s.bot.entity.position).along, 0)
})
