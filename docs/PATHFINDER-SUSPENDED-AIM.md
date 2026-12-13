# Suspended scaffold aim in the offline planner (#685 and #687)

The pinned mineflayer-pathfinder 2.4.5 fixture now drops an unsent scaffold when its route loses ownership during aim. Production still uses the installed planner. Keep idle recovery on hold.

## Why the check moved

In Mineflayer 4.39.0, place_block calls generic_place and waits for a block update. The default generic placement checks the hand, awaits lookAt at the center of the selected face, swings the right arm and writes block_place. A timeout outside that call cannot retract the write. The stock hand-settlement test reproduces this with an in-memory packet sink.

The fixture aims once at the same face center with the default turn speed. It checks the selected scaffold type and positive count before aiming, then checks attempt ownership, held stack identity, type and positive count after aiming. A replacement stack of the same type also cancels the attempt. It calls _placeBlockWithOptions with swingArm set to right and forceLook set to ignore. The inspected plugins reach the write synchronously and keep their own confirmation, refusal and listener cleanup logic.

A goal change, movement replacement, terrain reset or route timeout during aim retires the attempt. Late aim success and rejection leave successor controls alone. After dispatch, terrain resets discard waypoints while preserving confirmation. Both phases share 120 physics ticks. A timeout fails a blocked route and never releases a pending swap, aim or confirmation. A walk can proceed. Only settlement frees the planner hand.

## Offline verification

Run from the repository root in PowerShell with the existing dependencies.

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-concurrency=1 test/nav.plan-cancel.test.js test/nav.hand-settlement.test.js test/nav.movement.test.js test/nav.reach.test.js
```

All 100 tests passed with Node 22.23.5, including 68 planner cancellation and parity cases. No tests were skipped or cancelled.

The ordinary one-gap course compares installed and fixture planners with the real placement plugins. Both aim once at (2, 63.5, 0.5), swing once, write the same packet and finish in the same cell with equal travel and sneak ticks. The simulator supplies a block update two ticks after dispatch. Separate tests inject an acknowledged refusal and delay aim for 115 ticks to verify that confirmation gets only five remaining ticks.

## Limits

The package pin covers the pathfinder entry, not Mineflayer internals. Recheck the face calculation, no-look option and synchronous write on upgrade. The fixture samples the destination when dispatch starts, later than stock does. It does not protect against unreported world changes, other inventory users, or synchronous overrides inside the plugins. It cannot undo a turn, swap or packet. A never-settling operation can block future planner edits indefinitely. The clock requires physics ticks. No live server, network transport or production recovery was exercised.
