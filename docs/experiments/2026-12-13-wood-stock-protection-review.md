# Review: can skipping refused tree cells lose timber? (#699)

A review of 2b959e8 against its parent 286f004, run serially and offline.
It answers the falsifier in [the #699 note](2026-12-13-wood-stock-protection.md):
"A skipped waypoint could have revealed another tree outside the fallback candidate list."

**Result: yes, reproduced.** A walk to a protected tree was also a scouting move.
In the parent, wood-stock cut a trunk that only that walk brought into sight.
With #699 the same run fails without walking. Protection holds in both versions.

## Counterexample

`node --test --test-concurrency=1 test/autopilot-movement-waste.test.js`

- Home is at (0, 64, 0), and the bot stands 20 blocks west of it with open sky.
- A 5-log oak stands at x = -55, inside a `zone.json` no-dig circle of radius 4.
  It is visible, loaded and within 64 of home, so it is the only fallback candidate.
- A harvestable 5-log oak stands at (-85, 10). That is 85 blocks from home, so
  `findBlocks(64)` misses it. It is 65 blocks from the bot, beyond the sight cap.
  `st.treeSeen` is empty, so nothing remembers it.

| One wood-stock run | Parent behaviour | #699 |
| --- | ---: | ---: |
| Walks | 2 (protected tree, then the hidden trunk) | 0 |
| Horizontal blocks | 66.8 | 0 |
| Logs | 5 | 0 |
| Protected tree intact | yes | yes |

The parent behaviour is #699's code with `onProtected` removed. That is its only difference.
An extracted copy of 286f004 gave the same walks, distance and yield.
The regression now requires both runs to recover five logs and leave the protected oak intact.

## Why the radius matters

`S.seen` caps every scan at 40 blocks (`skills.js` line 184), whatever radius
`chopTree` asks for. A fallback walk moves that 40-block window. The candidate
list holds only grove logs, loaded logs within 64 of home (nearest 60) and
`treeSeen`. Timber within 40 of a protected waypoint but outside that list can
only come into sight through the walk #699 skips.

## Bounded fallback

When all remaining candidates were refused, the stock job chooses the nearest
one as a viewpoint. The ordinary walk still prohibits digging and escalation.
The chopper scans again with fresh protection checks. The repaired replay
matches the parent on both walks, distance and logs. If the scan yields nothing,
the usual 30-minute failed-tree record suppresses that area. A second request
100 seconds later made no further walk. Failure diagnostics identify the
all-protected list.

With another candidate available the three-refill replay still takes 98.8
blocks and nine walks for 44 planks. This does not guarantee discovery if
several distant viewpoints exist or a different candidate proves unreachable.
The separate early tool and scout steps are unchanged. The measurements use
offline movement physics with simulated drops and no live server.

A failed harvest can still be useful when moving changes what the bot sees.
