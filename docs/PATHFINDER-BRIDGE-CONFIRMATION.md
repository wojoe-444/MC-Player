# Bridge confirmation during terrain changes

This experiment covers the offline mineflayer-pathfinder 2.4.5 fixture only. Run the synthetic courses with existing dependencies from the repository root.

```sh
node --test --test-concurrency=1 test/nav.plan-cancel.test.js test/nav.movement.test.js test/nav.reach.test.js
```

## Reproduction

Walk to (13, 64, 0) on a one-block-wide floor with a gap at x=2. Disable digging and parkour. One physics tick after dispatching placement, change the floor at x=12 or load the adjacent chunk at (16, 0, 0). Then let the simulated placement update its target and settle. Both events produced the same one-gap results.

| Planner | Travel ticks | Sneak ticks | Forward ticks while sneaking |
| --- | ---: | ---: | ---: |
| Installed | 66 | 18 | 2 |
| Fixture at #678 | 146 | 140 | 124 |
| Revised fixture | 65 | 18 | 0 |

Without interference both the installed and revised planners took 65 ticks and sneaked for 18. Adding gaps at x=3 and x=9 and injecting the reset on every placement took the revised fixture 90 ticks, 48 sneaking, with three placements. The installed planner reached the 600-tick limit on both interrupted three-gap runs.

## Ownership and waiting

The first reset used to discard the placement unless the updated position matched the target. That left the success callback unable to release sneak. Terrain changes now discard the route immediately. Once placement has been dispatched, the planner waits for its promise before computing a new route or choosing another edit. A block update alone cannot establish success. Delaying settlement by six ticks adds six crouched ticks without another equip or placement.

The edge approach records which of back and sneak it switched on. Cancellation releases those controls. Goal and movement replacement still retire the attempt, so late success or failure cannot affect a successor. Boolean controls cannot identify another module reasserting an already-held key. Normal full stops still clear all controls.

Only one planner equip may be outstanding across resets. A never-settling equip can stall later edits indefinitely. A timeout that simply unlocks the hand would allow a late inventory swap to overwrite the replacement tool. Safe recovery would require actual cancellation or evidence that the old swap can no longer take effect. A hung placement also stalls its current route until cancellation or replacement. Neither reset nor replacement can retract a request already sent. These tests make no claims about live server behavior.
