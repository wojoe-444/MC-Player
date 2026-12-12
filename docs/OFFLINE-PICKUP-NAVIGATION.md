# Bounded walks to dropped items

This is an offline mechanism test for the pickup hypothesis in [the dev-01 warning notes](OFFLINE-IRON-DEV01-WARNINGS.md). The journal lacks the entity lifetimes needed to attribute those timeouts. Nothing here identifies the historical callers, changes a score, or measures saved server time.

## What failed

Run `node --test test/pickup-navigation.test.js` with Node 22 and the project dependencies. The tests instantiate production skills and use the offline nav rig with the navigator, Mineflayer pathfinder, Prismarine blocks and player physics. They script item motion, collection, destruction, inventory changes and competing goals. The server does not run. Most tests advance the budget clock by 50 ms per tick. Separate cases stop ticking to test wall time and cancellation.

All seven initial cases failed against 96abcfc.

* The log started four blocks above the floor. The only walk targeted Y68 even though the log landed at Y64.
* Deleting the entity left the player walking beyond the collection area. A collection packet without immediate removal exhausted the test budget. Moving the drop from X12 to X3 left the original X12 goal.
* A Y62 drop under a continuous Y63 floor got a walk before reachable Y64 ore. The exact feet goal required putting the player's head inside stone.
* A 350 ms caller budget allowed a much longer walk. A replacement pathfinder goal was also lost during failure handling.

## Behavior

`S.pickup(radius = 10, ms = 9000)` still resolves to the number of item approach attempts. That number says nothing about inventory gain. Full inventory, existing item bans, task cancellation, work zones and the checked goto path still apply.

An unsupported item gets a short settling interval while other candidates remain eligible. An item changing cells resets that interval. A full collision cube at head height rules out the exact stance. Partial and unknown cells do not prove a seal. For a stationary overhang or a low recess the bot can try a clear, supported neighbor within 1.25 horizontal blocks of the item. A continuous solid ceiling leaves no such neighbor. Hazardous cells are skipped.

Each attempt shares the remaining caller and step budget, with at most six seconds for one item including any shelter exit. It cannot escalate, build a ladder, take a fallback hop or retry after combat. A changed cell, missing or replaced entity, collection packet or interruption ends the old approach. A stationary item gets one attempt per sweep. Only a definite no-path result at a known, supported exact destination can impose the old one-minute item ban.

The skill owns the wall timer. An abort signal releases just its navigator attempt, including an interrupted stuck maneuver. The legacy pathfinder branch clears only its own goal. Both await settlement and remove hooks. The navigator remains tick-driven and other walks keep their existing retry and cleanup behavior.

## Limits

The item packets and collection radius are test inputs. Server lag, stack merges, inventory acceptance and all possible terrain shapes are not modeled. The neighbor check is local and does not search every possible pickup stance. Unloaded terrain may still yield a failed plain walk. The 250 ms settling interval trades response time for fewer stale walks. No approach guarantees collection. Synchronous path search, safe-hand preparation, event-loop delays and movement cleanup can delay return beyond the nominal deadline. The skill never abandons an in-progress movement promise to meet a timer.
