# Pending pathfinder edits after a stop

The idle iron recovery experiment stays on hold. On main 6473403 the installed mineflayer-pathfinder 2.4.5 still calls dig or placeBlock after nav.stop when equipment selection completes late. The controls in #666 cover manual Reach actions. The failing callbacks here belong to the library planner.

Run `node --test test/nav.plan-cancel.test.js`. The installed cases characterize the current defect. After a library fix, change their expected sequences to exclude the edit. The test records requests using a simulated bot and never sends a packet. It cannot show whether a server would accept the request.

## Why cancellation misses the edit

The pathfinder queues digging after an equipment promise even when equipment selection rejects. During reset, stopDigging can only interrupt an action that has begun. Placement also continues in a promise callback and uses mutable placement state. A new walk can be using that state by the time the earlier callback runs.

## Isolated experiment

The test loads a separate copy of the installed source in memory and gives each pending equipment operation an identity. A path reset discards both identities and clears the pending dig flag before the normal reset logic. An obsolete callback exits before dispatch or touching the current placement lock. The installed files and production module cache stay untouched.

For each of digging and bridging, the installed version requests an edit after cancellation. The experimental version emits no such request, allows uninterrupted work, and lets a new request use the same item. The replacement test restores the starting pose so both walks approach the same site. Releasing the older equipment promise while the new one is pending must produce zero requests. Releasing the new promise must produce exactly one.

This validates a potential upstream change only. Never load the experimental source transform in the bot. It does not cancel equipment interactions already underway, stop an already dispatched edit, handle every failure of the placement lock or enforce a wall-clock deadline before a path reset. Production adoption requires a reviewed library change and tests for those boundaries.
