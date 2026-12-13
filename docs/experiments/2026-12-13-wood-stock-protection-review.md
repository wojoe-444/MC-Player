# Review: can skipping refused tree cells lose timber? (#699)

A review of 2b959e8 against its parent 286f004, run serially and offline.
It answers the falsifier in [the #699 note](2026-12-13-wood-stock-protection.md):
"A skipped waypoint could have revealed another tree outside the fallback candidate list."

**Result: yes, reproduced.** A walk to a protected tree was also a scouting move.
In the parent, wood-stock cut a trunk that only that walk brought into sight.
With #699 the same run fails without walking. Protection holds in both versions.

## Counterexample

`node --test --test-concurrency=1 test/wood-stock-hidden-timber.test.js`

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
The #699 case is a `todo` test, so the suite stays green while it records the gap.

## Why the radius matters

`S.seen` caps every scan at 40 blocks (`skills.js` line 184), whatever radius
`chopTree` asks for. A fallback walk moves that 40-block window. The candidate
list holds only grove logs, loaded logs within 64 of home (nearest 60) and
`treeSeen`. Timber within 40 of a protected waypoint but outside that list can
only come into sight through the walk #699 skips.

## Severity: low to moderate

- **The trigger is narrow.** No unprotected candidate can yield first, and the
  timber must sit outside the list. That fits the island's scarce trees, with protected
  trees at the edge of the explored area. A later `treeSeen` sighting clears it,
  but the sighting timer looks only 32 blocks around the bot. Here the parent's walk
  stops about 35 blocks from the trunk, so only the chop found it.
- **When it hits, it is persistent.** The run is deterministic, so each wood-stock
  run (90 s cooldown) fails the same way with no walk. Charcoal, torches and the mine
  shaft's ladder logs depend on this stock.
- **Recovery is weak.** The `scout` gate (`plan.js` line 2075) needs
  `logs + planks < 4` and no remembered log. A remembered *protected* tree satisfies
  that check, so it also blocks scouting. The tool-progression wood step
  (`goals.js` `ensureWoodForTools`) walks only when `chopWhy === 'no log in sight'`.
  It never walks after 'no unprotected tree in sight', in either version.
  So early tool progression is unaffected and stuck in the same way with or without #699.
- **The diagnostics hide it.** The failure reads "0 tree(s) tried, 0 reached
  (5 candidates)" and does not say that every candidate was skipped as protected.

## Checked with no differential

- **Ordering.** The skip spends no attempt on refused cells, which frees attempts
  under the four-walk limit for later candidates. That is a gain, not a loss.
- **Loaded vs hidden.** Only groups grown from logs visible in this job are marked.
  Remembered trees in unloaded chunks are never marked, so they are still walked to.
  An unloaded neighbour can only shrink a marked group, never mark a harvestable one.
- **Alternative waypoints.** Each loaded log is its own candidate, and the whole
  connected group is marked, so no other cell of a refused group is walked to.
  Other trees within 2 blocks are not suppressed; `bad()` still uses its ±2 box.
- **Failed-tree memory.** #699 writes no `badTrees` entry for skipped cells.
  The parent wrote a 30-minute ban after each futile walk.
- **Dynamic predicates.** `digRefusal` covers `noDigAt` (zone.json, cached 10 s),
  `isEstablished` (built names, placed-block log, the home box from `home()`) and
  `CANT_BREAK`. With `AUTOPILOT_WOOD_CHOICE=on` it adds `wood-choice.permitted`
  (work zone plus world-memory cell access). None depends on the bot's position or
  the time. A refusal therefore holds wherever the bot stands, and the set lasts one
  job invocation only. A zone edit made during a job takes effect on the next job.
- **Aside, not #699 and not probed.** The group search stops at 40 logs
  (`tree.length < 40`). In a connected group of more than 40 logs, such as a giant
  2×2 tree, a different start could leave out the protected log. That would be a
  protection leak in `chopTree` itself.

## Narrow remedy

Keep the skip, and add one scouting walk when it would leave the run with nothing to try:

- After the fallback loop, if `tried === 0` and at least one candidate was skipped
  only because it was refused, walk once to the nearest skipped candidate not in `bad()`.
- Run `chopTree` there as before. If nothing is cut, the existing `badTrees` entry
  suppresses that area for 30 minutes.

This changes nothing while an unprotected candidate exists, so the three refills
#699 measured keep their saving. With only protected wood, it costs one walk per
30 minutes, the parent's cadence. #699's fourth request asserts zero walks in that
case, so that assertion would change to "at most one walk, then a ban". Also count the
skipped candidates in `stepWhy` ("N skipped as protected"). Separately, let the
`scout` gate ignore remembered trees that are protected.

## General lesson (transfers)

This is the guide's existing rule, "Before batching failures, check what each failed
attempt can move or reveal", in another form. When retry memory prunes an attempt
because its *target* cannot succeed, check whether the attempt had a second effect.
Here that effect was moving the observer. Pruning removes that effect as well.
