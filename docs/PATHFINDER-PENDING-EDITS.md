# Pending pathfinder edits after a stop

The idle iron recovery experiment stays on hold. The installed mineflayer-pathfinder 2.4.5 still calls dig or placeBlock after nav.stop when equipment selection completes late. The controls in #666 cover manual Reach actions. The failing callbacks here belong to the library planner.

Run `node --test --test-concurrency=1 test/nav.plan-cancel.test.js test/nav.movement.test.js test/nav.reach.test.js` with the existing dependencies. The installed cancellation cases deliberately expect late requests until the upstream fix lands. The simulated bot sends no packets.

## Offline prototype

The #669 cases now load a static copy of the package entry point from `test/fixtures/pathfinder-2.4.5/index.js` through the simulation's injection hook. The adjacent LICENSE is the original MIT notice, Copyright (c) 2020 Karang. No production loader selects the fixture. Its package-relative require reuses the installed lib modules and dependencies. The fixture checks version 2.4.5 and raw upstream index.js SHA-256 `bfb62da3111470fa3f515ed89a95bc5018843d89b883ebafa97410d2f14d4fae` before injection.

Stock queues a dig even after equip rejection. Stopping a dig cannot interrupt one still waiting for equipment. Stock placement callbacks also read mutable placement state and release shared locks. A replacement walk can own that state by the time a callback runs.

Each dig, placement or gate activation gets a fresh object. Reset and internal stop retire the objects before interrupting an active dig. Promise handlers check ownership before dispatch, error recovery, control changes and cleanup. Untagged digging events no longer clear flags or remove other listeners. Placement retains the equip lock through dispatch and completion. Current dig equip rejection retains the stock fallback. Current scaffold equip rejection resets the path instead of stranding the lock. Successful gate use ends that action and resumes waypoint processing, which originally stopped at the gate. Without centering the remaining waypoints the simulated bot stopped one block short. The gate test models an open state visible before the activation promise resolves. Delayed server updates remain untested.

The Navigator cases stop during equip. Raw planner cases detach Navigator to keep movement settings fixed across replacements. They pause equip and edit promises separately, reuse the same item, vary completion order across three dispatched edits, and check stale success and failure while another attempt owns the path. Flat walking, mining and bridging compare stock and candidate using real planner and physics code with simulated inventory and block changes.

## Scope and maintenance

This tests requests and planner state only. Reset cannot undo an equip or edit already sent, prevent resulting world updates, guarantee server acceptance or enforce a deadline before reset. The public graceful stop still waits for a path boundary. Gate tests opt into the normally disabled useOne branch. They do not cover every door or server interaction. Keep idle recovery on hold.

The copied entry point will miss upstream fixes. The pin covers the entry bytes and package version only, not individual lib files. On upgrade, compare the old stock entry with the fixture, review the new entry, internal APIs and license, reapply only necessary changes to a fresh copy, update the pin and rerun serial comparisons. Prefer retiring the copy once stock passes the cancellation cases. Production use requires a separate review.

## Reset and bridge regressions

The first fixture took 83 ticks to bridge a gap where stock needed 42. It held sneak for 77 ticks instead of 17. A placement can update its own target before the placement promise settles. The first repair kept a dispatched placement alive only for a reset at that target. [Delayed bridge tests](PATHFINDER-BRIDGE-CONFIRMATION.md) later showed the same problem with unrelated updates. The fixture now keeps the dispatched placement through both block and chunk resets until its promise settles. A new goal or movement reset still cancels it. Both bridge courses now match stock for ticks, sneak duration, final cell and edits. A block update alone does not establish placement success.

Ten nearby floor changes previously allowed eleven pending dig equips. The fixture now permits one outstanding planner equip across resets. Replacement attempts select again after that promise settles. Tests cover rejection, mixed tools and repeated updates during both dig and scaffold selection. An equip that never settles can still stall later planner edits. Other modules may independently change the hand. The graceful stop API still waits for a path boundary. This remains an offline fixture.

## When a request can still change the hand or world

Run `node --test test/nav.hand-settlement.test.js` for two offline checks using the installed Mineflayer plugins and an in-memory packet sink. With a full hotbar on 1.21.6, a stock pickaxe swap wrote three inventory clicks before its promise settled, without a server response. The autopilot wrapper adds its own waits and retries. This one stock path gives no general time bound.

The placement check pauses aim, lets the caller reach a simulated cutoff, then resumes aim. The first placement packet is written **after** the cutoff. Calling placeBlock and sending the packet are distinct events. The five-second block confirmation wait starts only after general placement returns. Abandoning the promise cannot prevent a later write. A planner timeout must preserve hand ownership through settlement, and a cancelled planner cannot promise that an already invoked placement will stay unsent. Neither test contacts a server.
