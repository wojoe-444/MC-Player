# Suspended scaffold aim in the offline planner (#685 and #687)

The pinned mineflayer-pathfinder 2.4.5 fixture now drops an unsent scaffold when its route loses ownership during aim. Production still uses the installed planner. Keep idle recovery on hold.

## Why the check moved

In Mineflayer 4.39.0, place_block calls generic_place and waits for a block update. The default generic placement checks the hand, awaits lookAt at the center of the selected face, swings the right arm and writes block_place. A timeout outside that call cannot retract the write. The stock hand-settlement test reproduces this with an in-memory packet sink.

The fixture aims once at the same face center. It forces the turn when the production wrapper has set `_placeForced` and keeps the default turn speed otherwise. It checks the selected scaffold type and positive count before aiming, then checks attempt ownership, held stack identity, type and positive count after aiming. A replacement stack of the same type also cancels the attempt. It calls _placeBlockWithOptions with swingArm set to right and forceLook set to ignore. The inspected plugins reach the write synchronously and keep their own confirmation, refusal and listener cleanup logic.

A goal change, movement replacement, terrain reset or route timeout during aim retires the attempt. Late aim success and rejection leave successor controls alone. After dispatch, terrain resets discard waypoints while preserving confirmation. Both phases share 120 physics ticks. A timeout fails a blocked route and never releases a pending swap, aim or confirmation. A walk can proceed. Only settlement frees the planner hand.

## Offline verification

Run from the repository root in PowerShell with the existing dependencies.

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-concurrency=1 test/nav.plan-placement.test.js test/nav.plan-cancel.test.js test/nav.hand-settlement.test.js test/nav.movement.test.js test/nav.reach.test.js
```

## Production wrapper comparison (#694)

The harness evaluates only the `forcePlaceLook` declaration from join.js against a synthetic bot. Both planners use the installed Mineflayer placement plugins. The clock starts with ten settling ticks. Travel excludes those ten ticks, while the table gives absolute ticks for every `block_place` write.

| Course | Stock travel | Fixture travel | Stock writes | Fixture writes |
| --- | ---: | ---: | --- | --- |
| Bridge, two-tick reply | 43 | 42 | 30, 32 | 30 |
| Same bridge, competing look on tick 31 | 43 | 42 | 30, 32 | 30 |
| Bridge, twelve-tick reply | 53 | 52 | 30, 42 | 30 |
| One-block tower, two-tick equip | 7 | 7 | 14, 17 | 14 |

The first packets match in full. The fixture holds the hand until settlement and suppresses the duplicate. Replacing the hand or cancelling in a microtask after aim yields one stock write and zero fixture writes. Releasing suspended aim after 120 ticks and cancellation gives the same split.

With immediate equip, both planners fail the three-block tower at initial yaw 0 and π/2. Both make 185 attempts in 600 ticks, starting at ticks 12, 15, 18 and 21. The first write occurs at feet Y 64.420, inside the destination. The synthetic collision check refuses every attempt. This case verifies parity and leaves the upstream jump timing problem open.

The look model advances yaw and pitch by at most 0.15 radians each per ordinary tick. A later look finishes the previous task, and yaw alone gates movement completion. With the wrapper, both modeled angle errors at dispatch stay below 1e-9 radians. Without it, a competing look on tick 31 leaves the first write 0.403 radians off in yaw and 1.416 in pitch. These are internal angle estimates. A placement packet carries no rotation, and the harness cannot establish what rotation a server sees or exclude another look in the same microtask window.

The separate unwrapped one-gap test manually releases aim. Both planners aim once at (2, 63.5, 0.5), swing once, write the same packet and finish in the same cell with equal travel and sneak ticks. The simulator supplies a block update two ticks after dispatch. Separate tests inject an acknowledged refusal and delay aim for 115 ticks to verify that confirmation gets only five remaining ticks.

## Limits

The package pin covers the pathfinder entry, not Mineflayer internals. Recheck the face calculation, no-look option and synchronous write on upgrade. The fixture samples the destination when dispatch starts, later than stock does. It does not protect against unreported world changes, other inventory users, or synchronous overrides inside the plugins. It cannot undo a turn, swap or packet. A never-settling operation can block future planner edits indefinitely. The clock requires physics ticks. No live server, network transport or production recovery was exercised.

## Three-block tower timing sweep

Keep the candidate offline. With the same forced aim and two-tick reply, varying only the equip delay flips which planner completes the course. These are travel ticks until the simulator reports arrival. A dash marks failure at the 600-tick cutoff.

| Equip delay in ticks | Stock | Fixture |
| ---: | ---: | ---: |
| 0 | — | — |
| 1 | — | — |
| 2 | — | 29 |
| 3 | 30 | — |
| 4 | 37 | 38 |
| 8 | 35 | — |

The jump check runs before equip. At zero delay the feet are still inside the intended block on the way up. At eight ticks the first write occurs at Y64.797 on the way down. With three ticks the fixture clears the first placement, then 99 of its 100 writes overlap the bot. Different retry timing changes the result even when the first aim matches. Each failed run had at most one write clear of the player. These controls use a modeled collision check and fixed equip delays. They do not establish server acceptance or the distribution of real equip times.
