# Large connected trees in S.chopTree

Baseline 00bed43. Run with NODE_PATH=C:/Users/walte/Downloads/MC-Player/node_modules and
`node --test --test-concurrency=1 test/chop-large-group.test.js`.
The same fixtures ran before and after the change. The offline navigation rig uses real
skills, zone predicates, movement, physics and sight unless a start or route failure is
specified. Synthetic digs immediately credit inventory. The finisher is a counting stub.

A 2 by 2 spruce trunk ten blocks tall connects diagonally to a single branch in a
no-dig column. From the base the branch is log 41 in breadth-first order. The old
check missed it, cutting permitted cells of a group that should stay intact. Neither
version directly dug the restricted cell. The work-zone case uses compareWood and
a radius that excludes only the branch.

Each pair gives baseline / fixed. Walks count navigator calls including retries.
Reads count bot.blockAt calls across the entire attempt, including sight and navigation.

| Fixture | Logs credited | Walks | Finisher calls | Reads |
|---|---:|---:|---:|---:|
| Normal sight | 24 / 0 | 15 / 0 | 1 / 0 | 109928 / 27740 |
| Same world, second attempt | 0 / 0 | 0 / 0 | 0 / 0 | 8072 / 27740 |
| Base only | 24 / 0 | 15 / 0 | 1 / 0 | 96193 / 270 |
| Upper trunk or branch only, each | 0 / 0 | 0 / 0 | 0 / 0 | 268 / 270 |
| Work-zone boundary | 24 / 0 | 15 / 0 | 1 / 0 | 109952 / 27740 |
| Separate oak available | 24 spruce / 5 oak | 15 / 1 | 1 / 0 | 107982 / 27303 |
| Failed routes, base only | 0 / 0 | 140 / 0 | 1 / 0 | 3023 / 270 |
| Branch explicitly allowed | 24 / 24 | 15 / 15 | 1 / 1 | 109928 / 109948 |
| Healthy 400, base only | 24 / 24 | 15 / 15 | 1 / 1 | 96193 / 97993 |
| Allowed 401, base only | 24 / 0 | 15 / 0 | 1 / 0 | 96193 / 2050 |

The original second attempt saw only 17 remaining logs from a different position.
Both fixed attempts reported all 41 through onProtected. Upper starts previously
reported only 40. No refusal persists between calls. The disconnected oak remains
eligible. Healthy controls retain the original first 40 candidates sorted bottom-up.

Discovery examines at most 400 queued positions per start, matching the current
treefarm maxTreeLogs setting, with at most 26 new neighbor reads each. A pending
frontier or missing queued log disqualifies that group for cutting. Healthy groups
above 400 are conservatively skipped. Only inspected logs are reported, so another
visible start outside that subset may require another bounded scan. The bound is
per start, excluding sight, navigation and callbacks. Unloaded neighbors and world
changes after discovery remain limitations. These measurements establish ground
pass behavior and finisher dispatch only, without live pickup, full canopy removal
or server timing evidence.

Serial regression run passed 32 tests across chop-large-group, autopilot-movement-waste,
fix-step-wood-reapproach and treefarm.remnant.
