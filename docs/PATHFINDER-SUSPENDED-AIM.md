# Suspended scaffold aim in the offline planner (#685 and #687)

The pinned mineflayer-pathfinder 2.4.5 fixture now drops an unsent scaffold when its route loses ownership during aim. Production still uses the installed planner. Keep idle recovery on hold.

## Why the check moved

In Mineflayer 4.39.0, place_block calls generic_place and waits for a block update. The default generic placement checks the hand, awaits lookAt at the center of the selected face, swings the right arm and writes block_place. A timeout outside that call cannot retract the write. The stock hand-settlement test reproduces this with an in-memory packet sink.

The fixture aims once at the same face center. It forces the turn when the production wrapper has set `_placeForced` and keeps the default turn speed otherwise. It checks the selected scaffold type and positive count before aiming, then checks attempt ownership, held stack identity, type and positive count after aiming. A replacement stack of the same type also cancels the attempt. It calls _placeBlockWithOptions with swingArm set to right and forceLook set to ignore. The inspected plugins reach the write synchronously and keep their own confirmation, refusal and listener cleanup logic.

A goal change, movement replacement, terrain reset or route timeout during aim retires the attempt. Late aim success and rejection leave successor controls alone. After dispatch, terrain resets discard waypoints while preserving confirmation. Clearance, aim and confirmation share 120 physics ticks after equip. A timeout fails a blocked route and never releases a pending swap, aim or confirmation. A walk can proceed. Only settlement frees the planner hand.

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

With immediate equip, stock and the #698 fixture without clearance waiting fail the three-block tower at initial yaw 0 and π/2. Both make 185 attempts in 600 ticks, starting at ticks 12, 15, 18 and 21. The first write occurs at feet Y 64.420, inside the destination. The synthetic collision check refuses every attempt. The clearance experiment below keeps both refusal controls.

The look model advances yaw and pitch by at most 0.15 radians each per ordinary tick. A later look finishes the previous task, and yaw alone gates movement completion. With the wrapper, both modeled angle errors at dispatch stay below 1e-9 radians. Without it, a competing look on tick 31 leaves the first write 0.403 radians off in yaw and 1.416 in pitch. These are internal angle estimates. A placement packet carries no rotation, and the harness cannot establish what rotation a server sees or exclude another look in the same microtask window.

The separate unwrapped one-gap test manually releases aim. Both planners aim once at (2, 63.5, 0.5), swing once, write the same packet and finish in the same cell with equal travel and sneak ticks. The simulator supplies a block update two ticks after dispatch. Separate tests inject an acknowledged refusal and delay aim for 115 ticks to verify that confirmation gets only five remaining ticks.

## Limits

The package pin covers the pathfinder entry, not Mineflayer internals. Recheck the face calculation, no-look option and synchronous write on upgrade. The fixture samples the destination when dispatch starts, later than stock does. It does not protect against unreported world changes, other inventory users, or synchronous overrides inside the plugins. It cannot undo a turn, swap or packet. A never-settling operation can block future planner edits indefinitely. The clock requires physics ticks. No live server, network transport or production recovery was exercised.

## Three-block tower timing sweep

The offline fixture now waits for the feet to reach the top of the destination while vertical velocity is positive. It starts equipping at the original point. A late equip can miss the ascent and wait for the next jump. Height alone allowed descending writes that put the player below the new block by confirmation. The fixture releases its jump on settlement or cancellation. It checks the support state, replaceable destination, hand and ascent before and after aim. A reset wakes the waiter so it can retire without writing. A low ceiling after planning exercises the shared 120-tick deadline.

Each cell gives travel ticks / placement packets through arrival or the 600-tick cutoff (dash). The earlier fixture runs with `waitForClearance: false`. All runs use forced aim, a two-tick reply and the installed movement physics. The stock and earlier columns count goal events even when the bot subsequently falls or a late equip sends another packet.

| Equip ticks | Stock | #698 fixture | Clearance |
| ---: | ---: | ---: | ---: |
| 0 | — / 185 | — / 185 | 25 / 3 |
| 1 | — / 138 | — / 138 | 25 / 3 |
| 2 | — / 199 | 29 / 5 | 25 / 3 |
| 3 | 30 / 5 | — / 100 | 25 / 3 |
| 4 | 37 / 6 | 38 / 5 | 25 / 3 |
| 5 | — / 196 | 30 / 3 | 37 / 3 |
| 6 | — / 9 | 81 / 6 | 37 / 3 |
| 7 | — / 5 | 72 / 4 | 39 / 3 |
| 8 | 35 / 5 | — / 50 | 49 / 3 |
| 9 | 134 / 12 | — / 46 | 61 / 3 |
| 10 | — / 50 | 354 / 23 | 61 / 3 |
| 11 | — / 49 | 200 / 12 | 61 / 3 |
| 12 | 280 / 24 | — / 39 | 61 / 3 |

All 13 clearance runs placed three blocks, consumed three items and settled on the tower at Y67. At immediate equip the writes moved to absolute ticks 14, 23 and 32 at both initial yaws. Waiting costs 14 travel ticks against stock at equip delay eight and seven against the earlier fixture at delay five.

Keep this experiment offline. The sink decides collision at dispatch and applies the update later. With immediate equip and five-tick replies the tower takes 28 ticks. With eight-tick equip and twelve-tick replies it takes 71. Both settle with three writes. But with four-tick equip and five-tick replies, the first write clears at tick 16 and the feet are back below Y65 by tick 21. The update can add a block inside the player. No dispatch check guarantees clearance at arbitrary reply times. These fixed delays do not establish real inventory timing, server acceptance or live safety.
