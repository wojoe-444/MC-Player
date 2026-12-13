# The one-step approach on real physics at 9be23e0 (#617)

An independent check of [the optional step out of cover](BOARD-APPROACH.md). The earlier fixture moved the bot 0.18 blocks per tick by hand. These tests leave `brain/board/step.js` and every production file unchanged, and drive the step with what is installed: mineflayer 4.39.0's physics plugin (`setControlState`, `getControlState`, the 50 ms loop with catch-up), prismarine-physics 1.11.1, prismarine-block 1.23.0 collision shapes for 1.21.6, the prismarine-world ray, and the production scheduler and reflex registry.

**Verdict.** Ozo can move from rest, stop inside the approved cell and take the look. It does this in all four directions, under manual ticks and the plugin's own timer. Aborts, preemption by the scheduler, a nearby creature and a stalled physics loop all release forward correctly. No integration blocker was found in the movement itself. Four findings follow. None is a safety failure in the current code. Two can spend the one-shot claim without a sight. One is a contract hazard for future body-lease claimants.

## What real physics does

From rest (on the ground, vy −0.0784), forward is held for four ticks. The distances per tick are 0.098, 0.152, 0.180, 0.197 and 0.205 blocks, not 0.18 each. The bot crosses the 0.32 arrival radius on tick 5, at 0.832 blocks along. After release it coasts to rest at 1.073, 0.073 past the centre of the approved cell. Its 0.6-wide body stays inside that cell and the height stays exactly 64. Five runs on the plugin's own loop each took 254 ms from dispatch to the look, well inside the 750 ms watchdog. When the plugin catches up four ticks in one event-loop turn, the look runs after the batch, at 1.039.

| Case | Result | Test |
| --- | --- | --- |
| Four cardinal directions, 1 or 4 ticks per event-loop turn | `dispatched`, `direct-sight`, rests in the approved cell | physics 1 |
| Plugin's own 50 ms interval, south and east | same, 254 ms | physics 2 |
| 27 starts within tolerance (along ±0.075, side ±0.02, yaw ±0.024 rad) | all succeed | physics 3 |
| Side 0.081, along −0.081, yaw 0.0251, facing away or sideways, velocity 0.006 | `route()` refuses, no input | physics 3 |
| User stop or higher-priority task before ticks 2–5 | forward released synchronously, stops within the two checked cells | physics 6 |
| Body lease taken by a claimant that resets the pathfinder first (breath's order) | clean takeover | physics 7 |
| Creature within 6 blocks on tick 2 | stops that tick, lease freed. Combat yields the body only until then | physics 9 |
| Wall appears in the line of sight mid-walk | `unverified`, claim spent, no stuck key | physics 10 |
| Chunk unloads mid-walk (plugin skips ticks) | watchdog releases forward after 750 ms | physics 12 |
| Full teaching module, south and east, fresh process | copper accepted by world memory from the eye at 0.832. A restart stays spent | e2e |
| Full module, observer sample during the walk | `intervening-observation`, no look | e2e |

## Findings

**1. The look is not taken from the approved cell (decision cost, medium).** `walk()` looks as soon as the body is within 0.32 of the centre, at 0.832 with ordinary ticks. The publication's sight was taken from the centre, and the bot comes to rest at 1.073. A wall plane with one opening at (3,65,3), target at (4,65,3), hides the target at 0.832 and shows it from 1.0 and 1.073. The step records `unverified` and spends the claim, both in-process and end to end (physics 11, e2e slit). The plain wall in the original fixture hides nothing between those points, so the 0.18-per-tick test could not show this. A possible fix is to take the look after the body has come to rest inside the approved cell, about six more ticks, or to require the eye to be within a small distance of the saved one.

**2. The admission envelope is wider than the running corridor (decision cost, low).** `route()` accepts a start within 0.08 of the centre and a heading within 0.025 rad (1.4°). `safe()` then requires the body to stay within 0.09 of the line. With the side offset at 0.078 or more, |along| below about 0.017 and outward yaw above about 0.02 rad, drift crosses 0.09 on the arrival tick. The result is `stopped` after the claim is written (physics 4). The sliver is thin: 0 of 400 starts drawn uniformly from the admitted envelope failed. Drift stays small because prismarine-physics zeroes horizontal velocity components below 0.003 each tick. A possible fix is to admit only starts whose side offset plus the worst-case drift fits the corridor, or to widen the corridor to match.

**3. A body-lease preemptor that does not write controls inherits a pressed forward key (contract hazard, not a live blocker).** Once `step.js` loses the lease, `release()` deliberately leaves forward alone ("leave replacement owners alone"). A claimant priority above 1 that only claims `body` keeps the bot walking at 0.216 blocks per tick past the approved cell. In the test it reaches 4.71 blocks after 23 ticks, crossing cells nobody checked, until the claimant acts (physics 8). By reading code: breath resets the pathfinder before claiming, which clears controls (physics 7). Safety's flight and the night guard move through the pathfinder or a scheduler task, and the scheduler abort path releases first (physics 6). That reading was not verified live. A possible fix is to state in `brain/reflexes.js` that a body claimant owns the movement keys and must set them on claim, or to have `step.js` release forward on a lease loss when no navigation owner is visible.

**4. The older fixture's rest state is not a physics rest state (test quality).** `board.approach.worker.js` builds the bot with velocity (0,0,0) and `onGround: true`. Under prismarine-physics the first tick from that state reports airborne, so `valid()` fails and the walk stops at once (physics 5). A real resting bot carries vy −0.0784. A server position packet clears `onGround`, so `route()` refuses for the next two ticks. This is not a production bug. It does mean the older test's success path depends on the hand-advanced motion.

## Not established

- **Field reachability.** `route()` needs Ozo standing still within 0.08 of a cardinal neighbour's centre, facing the saved cell within 1.4°. Nothing in #617 turns or positions the bot. How often ordinary play leaves Ozo there is unmeasured, and it may be rare. A walk that left the vantage typically faces away from it.
- No server, so no server-side movement checks, corrections, lag or rubber-banding. prismarine-physics approximates vanilla 1.21.6.
- At step level the teaching callbacks (consent, claim verification, cell, final look) are thin stand-ins and the pathfinder is a stub. The two end-to-end restarts use the real teaching module, board, world memory and observer.
- Terrain is stone and air only. There are no other surfaces, slabs, mobs or players, and the creature check uses a bare entity record.
- Real-time results come from one Windows machine.

## Lesson for the guides

This lesson transfers to other projects. A fixture that moves the actuator by hand skips its dynamics: acceleration, coasting and the true rest state. Such a test can pass while the real actuator fails on its first tick, or takes its measurement somewhere other than where the precondition was checked. Before trusting a decision that moves something, run it once on the installed actuator model. Check where the measurement actually happens, not only whether it happens.

## Reproduction

From the repository root in PowerShell:

~~~powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-concurrency=1 test/board.approach-physics.test.js
node --test --test-concurrency=1 test/board.approach-physics.e2e.test.js
~~~

The helpers are in `test/board.approach-physics.helpers.js`, and the end-to-end restart is `test/board.approach-physics.worker.js`. The step-level file takes about 4 s and the end-to-end file about 10 s. Everything is synthetic: temporary directories, no live or private state, no network.
