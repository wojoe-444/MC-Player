# Automatic torch placement during tool equip

The stone sample in [the pickup analysis](OFFLINE-IRON-387C632-PICKUP.md) motivated this test. That sample overlapped a long event-loop stall. It cannot establish who started first, whether a drop was lost, or whether the bot spent extra time digging. The four recorded iron digs had the correct tool throughout sampling.

## Offline result

On 766c26a, a synthetic late torch confirmation cost 350 ms before the second of two iron digs. Both dig packets started with the correct pickaxe. Mineflayer computed each client timer once at dispatch and finished both normally. The measurable waste was another tool equip and inventory resync. Server progress, drops and the frequency of this ordering are unknown.

The test uses the calm scan's synchronous due check and lightHere call from brain/safety/runtime.js, the shared torch placer, S.digBlock and its equip wrapper, and Mineflayer 4.39.0 simple_inventory, place_block and digging plugins. A fake clock, hotbar, world, aim, packet sink and synthetic block updates replace the network and server. The chosen scan phase and 100 ms placement response are inputs.

| Simulated ms | Before | With automatic lighting deferred |
| --- | --- | --- |
| 0 | Bread held, pick equip starts a stale inventory resync | Same |
| 300 | Automatic scan equips and places torch | Scan defers |
| 350 | Pick selected, iron dig starts | Same |
| 400 | Placement completes, restores bread over pick | Pick remains held |
| 4900 | First client dig finishes, second equip starts another stale resync | First finishes, second starts immediately |
| 5250 | Second dig starts | Second already underway |

An early response before pick selection costs no second resync. An explicit request still reproduces the late swap. Stone uses the same equip path, but a shorter dig need not cross the four-second resync threshold. This is a conditional saving on the mining path. A later torch can itself require a resync.

## Scope

The existing targetDigBlock check protects scans after Mineflayer publishes its target. A per-bot count now covers skill attempts from tool selection through completion, including overlapping owners and all exits. Only automatic lighting consults it. Deferral consumes neither the position check nor cooldown. The next eligible scan evaluates the current surroundings, even without movement. Continuous digging must leave a free scan for lighting. No queued placement survives a change in conditions.

A torch request already in flight before the skill starts can still overlap it. Explicit lighting and unrelated hand actions remain independent. No change to mining policy, cancellation checkpoints, safety decisions, navigation, scoring or telemetry.

Run with node --test --test-concurrency=1 test/offline-dig-light.test.js test/offline-ore-hand.test.js test/safety.survival.test.js
