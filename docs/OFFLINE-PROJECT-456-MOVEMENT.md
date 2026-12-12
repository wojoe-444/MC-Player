# Solo construction movement, 12 December 2026

Both guarded development repeats passed the unchanged judge. The observatory finished 21.642 seconds sooner. The mining base finished 13.451 seconds later despite much less walking. A failed placement check interrupted the second build.

## Where the travel went

In the [previous runs](OFFLINE-PROJECT-456-FIELD-RETEST.md) the high flags measured 71.5 blocks and 20 reversals in 30 seconds for the observatory and 27.1 blocks and seven reversals for the base. Their excerpts show alternating sides while placing blocks. The old builder walked to the square beneath every roof tile in centre, left, right order, then to a clamped interior square for each wall cell. For example, sampled observatory x went 2.18, 1.50, 3.41, 0.50, 2.97, 4.29 from 142.2 to 146.0 seconds. The base repeated the same pattern in a two-by-two interior after restart. Both builders finished. Productive work and unnecessary backtracking coexisted.

The candidate builds the central support column first, then each wing from inner to outer column, far tiles first where possible. Explicit strategy choices retain their roof ordering. The worker tries the current stance, a shared vantage and the original per-cell fallback. It keeps wall work inside, checks floor and body clearance, and rechecks the actual eye ray to the exposed support face within 4.5 blocks after equip. Corners still precede adjacent walls and the chest comes last. No change to supplies, permission checks, waits, detectors, flags, scoring or harness in the fix.

| Trial | On-site interval (seconds) | On-site path / reversals | Whole run path / reversals | Completion (seconds) |
| --- | --- | --- | --- | --- |
| Observatory prior | 133.8–187.8 | 105.98 / 40 | 138.33 / 40 | 197.754 |
| Observatory repeat | 133.6–166.2 | 11.25 / 3 | 43.99 / 3 | 176.112 |
| Base prior | 12.2–38.2 | 21.48 / 13 | 53.12 / 13 | 48.858 |
| Base repeat | 12.2–52.5 | 4.54 / 0 | 36.49 / 0 | 62.309 |

Calculated identically from all four retained samples.jsonl files (253, 227, 63 and 80 rows respectively). Start at first footprint entry, end at the first server use observation rounded to sample precision. Sum horizontal distances between adjacent positions. Ignore moves under 0.15 blocks for heading only, count consecutive retained headings with cosine below −0.5, and break both chains at missing positions (one disconnect sample in each base run). These roughly 0.76-second samples miss some movement. They give a paired estimate, not the detector's higher-frequency rolling windows. No high flag fired in either repeat. On-site travel fell about 89% and 79%. The observatory held x=0.50 from 138.1–142.7 seconds, then x=4.37 from 144.2–148.8, then worked from the centre. The base placed several planks from (2.35,64,0.50) across restart.

## Reproduction

Clean e81c329e93989102f430f3ed63c5bc9b7a5b9437 on 490645a. One run each in order, shared modules, normal preflight, lock and live-game guard. Start times UTC. Directories under ~/.mc-player-offline/runs/.

| Command | Start | Condition | Directory |
| --- | --- | --- | --- |
| node tools/offline/bed.js project observatory stocked | 08:13:43 | 0fac36a0e816219f | project-8b004667-a143-41f9-8ac8-4333df843b00 |
| node tools/offline/bed.js project mining-base restart | 08:16:53 | 64e43865dcb3f03f | project-8083c260-476e-4d25-9bbd-ce454c984927 |

Compared with 38d235a, only code, runKey and bedVersion differed in each manifest. Bed went from 81017d4597-c29cf6b1b672 to e3c6f82de4-c29cf6b1b672 with [#527 diagnostics](OFFLINE-PROJECT-456-FIELD-DIAGNOSTICS.md) collected after shutdown. Same solo-v1 fixtures, disposable legacy flat worlds, seeds 7 for world and bot, 900 s limit each, OzoOffline solo hillclimber with projects and execution on, planner, briefs, proposals and forward model off. Minecraft 1.21.6, Mineflayer 4.39.0, Node 22.23.5, OpenJDK 21.0.7. Budget and spend $0.

## Functional checks and failures

Both exited 0. Both passed exact shell, entry and interior, per-material counts, crafting, checkpoint identity, real picker, server use, eligible receipt within budget, safety and mining checks. No deaths, high flags, unapproved digs, shortages or recorded off-plan placements. Both stall scores were zero. Both kept all 64 torches. Each still had one medium surface_blocks flag ending on required stone, respectively (4,64,0) and (0,65,2).

- **Observatory, 12/12 checks.** All 90 cells correct including air. Server and ledger agree on 40 cobblestone, eight crafted planks and 12 glass. Furnace and backing intact. Viewing glass (2,66,2) clear to y=320, player at (2,64,2), 14 observations from 166.212 to 176.112 s, 9.900 s server span, 10.124 s eligible receipt. Checkpoint done.
- **Mining base, 13/13 checks.** All 48 cells correct including air. Server counted 20 cobblestone, eight planks and one chest. Crafted 16 planks and storage. Table and backing intact. Designated chest (1,64,2) contained one raw iron in slot zero, none elsewhere. One requested restart at 13 s, wrappers 22984 to 18208, two brain lifetimes, no automatic or refused restarts. Both checkpoint percentages were zero despite the server seeing the first roof plank. Seven planks remained before and after disconnect, then six by 19.1 s. The ledger located only seven of eight plank placements and 28 site placements after restart. Do not infer zero earlier work from that incomplete ledger. The partial-build restart check passed. All 13 observations occurred after restart from 52.538 to 62.309 s, 9.771 s server span, 10.099 s eligible receipt. Checkpoint done.

At 24.6 s the base reported a placement delta mismatch. The ledger records cobblestone at (3,64,0) and sampled stone fell from 18 to 17 by 24.5 s. The final layout and counts agree. The failed check combines local block and inventory state, so the evidence cannot isolate which was stale or why. The step log shows 16.056 s in project-wait before project-solo resumed. The next recorded success at 41.6 s was (1,64,3), with no duplicate expenditure. No delay was added. Attempt summaries truncate 39 and eight later entries respectively, so they cannot exclude every transient error.

The bed charged 176 + 62 seconds. No guard stops, skipped runs or harness failures. Staged bots, worlds and lock gone, recorded server and wrapper PIDs absent, bed usable, zero acceptance uses. One pair per project cannot establish repeatability or #456 acceptance.

## Fixtures

110 passed, zero failed or skipped across test/project*.test.js, test/offline.project*.test.js and test/safety.construction.test.js using node --test. Counted all simulated goto legs after first placement through use, including a picker restart. Against the original stand sequence, travel fell from 133.69 to 10.83 blocks and 31.73 to 3.24. Tests check each placement, the open exit, completion, and recovery after losing sight during equip. Initially the stick test assumed five planks consumed by tile eight. It now waits for the same three-plank reserve. An initial fault-injection stub dropped the equip slot and tripped the inventory guard first. Forwarding the real equip arguments isolated the intended sight failure.
